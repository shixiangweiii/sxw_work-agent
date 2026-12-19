/** 在 SQLite 真正写边界时中止事务，以及收到退避事件后立刻关闭执行段。 */
import { join, resolve } from "node:path";
import { CollectingTraceSink, loadProfileFromFile, readRunFacts } from "@workagent/harness-runtime";
import { listDirSnapshot } from "@workagent/tools-common";
import { compose } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { fact, ScriptedModelPort, section, tempWorkspace, verdict } from "./harness.js";

const profile = loadProfileFromFile(resolve(REPO_ROOT, "adapters/endpoint-profiles/deepseek-anthropic-flash.json"));

function fixture(root: string, dbPath: string, startTurn = 0) {
  const trace = new CollectingTraceSink();
  const script = Array.from({ length: 8 }, (_, i) => ({
    reasoning: "检查目录",
    toolCalls: [{ toolCallId: "check_" + i, name: "list_dir", input: { path: ".", cursor: i } }],
  }));
  // 普通帧在第三批之后越线。换段后没有旧模型回合，计数回到 10k。
  const model = new ScriptedModelPort([...script, { text: "核对完毕", toolCalls: [] }], (body) =>
    (body as { messages: Array<{ role: string }> }).messages.filter((m) => m.role === "assistant").length >= 3
      ? 600_000 : 10_000, startTurn);
  const c = compose({
    workspaceRoot: root, dbPath, endpoint: "deepseek", profileOverride: profile,
    modelPortOverride: model, trace, tools: [listDirSnapshot], approvalDecider: async () => ({ approved: true }),
  });
  return { c, model, trace };
}

async function boundaryRollback(root: string) {
  const { c, model, trace } = fixture(root, ":memory:");
  try {
    // 已提交的资源不能随候选清理。触发器只拒绝边界，保留写入失败终态的通道。
    const saved = await c.ports.resources!.put({
      kind: "text", content: "原有材料", mediaType: "text/plain", label: "保留", redactionDisposition: "TEXT_REDACTED",
    });
    c.db.exec(`CREATE TEMP TRIGGER reject_boundary BEFORE INSERT ON transcript_entries
      WHEN NEW.kind = 'COMPACT_BOUNDARY' BEGIN SELECT RAISE(ABORT, 'boundary rejected'); END`);
    for await (const _ of c.runtime.start(c.makeRunSpec("模拟边界提交失败"))) { /* 消费到终态 */ }
    const id = trace.events[0]!.runId;
    const status = await c.ports.runs.getStatus(id);
    const terminal = trace.byType("LoopTerminated")[0]?.payload;
    const failure = trace.byType("ContextCompactionCompleted")[0]?.payload;
    const entries = await c.ports.transcript.readAll(id);
    const refs = c.db.prepare("SELECT COUNT(*) AS n FROM resource_refs").get()!.n;
    const boundaries = entries.filter((e) => e.kind === "COMPACT_BOUNDARY").length;
    let refused = false;
    try {
      for await (const _ of c.runtime.resume(id)) break;
    } catch (error) { refused = String(error).includes("终态"); }
    fact("边界写失败的终态 / 边界数 / 剩余资源 / 拒绝重启", [status, boundaries, refs, refused]);
    // F1 注入：run-loop 写入失败分支不清理 staged 引用，剩余资源从 1 增至 5。
    verdict(status === "FAILED" && terminal?.terminal.reason === "MODEL_ERROR" && terminal.outcome.kind === "FAILED" &&
      failure?.reason === "BOUNDARY_WRITE_FAILED" && failure.status === "FAILED" &&
      failure.beforeTokens === failure.afterTokens && failure.candidateCount?.tokens === 10_000 &&
      !failure.recoveryIndexCreated && failure.freedTokens === 0 && !trace.byType("ContextCompacted").length &&
      !boundaries && refs === 1 && (await c.ports.resources!.getTextPage(saved.ref))?.content === "原有材料" &&
      refused && model.turnsConsumed === 3 && trace.byType("AttemptCompleted").length === 3,
    "F1 边界回滚只清理未提交资源，保留旧证据，失败终态不再重放");
  } finally { c.db.close(); }
}

async function interruptedBackoff(root: string) {
  const path = join(root, "backoff.db");
  const first = fixture(root, path);
  // 第 4、5、6 轮原帧与候选等大，第三次无收益即退避。
  first.model.countTokens = async () => first.model.turnsConsumed >= 3 ? 600_000 : 10_000;
  try {
    for await (const event of first.c.runtime.start(first.c.makeRunSpec("模拟退避事件后中断"))) {
      if (event.type === "ContextCompactionCompleted" && event.payload.escalated) break;
    }
  } finally { first.c.db.close(); }

  const id = first.trace.events[0]!.runId;
  const next = fixture(root, path, first.model.turnsConsumed);
  try {
    const persisted = readRunFacts(await next.c.ports.transcript.readAll(id));
    for await (const _ of next.c.runtime.resume(id)) { /* 从同一轮恢复 */ }
    const decisions = next.trace.byType("ContextCompactionCompleted").map((e) => e.payload);
    const attempts = first.trace.byType("AttemptCompleted").length + next.trace.byType("AttemptCompleted").length;
    fact("中断时模型调用 / 无收益次数 / 重试轮", [first.model.turnsConsumed,
      persisted?.consecutiveNoGain, persisted?.compactionRetryTurn]);
    fact("重启后逐轮结果", decisions.map((p) => p.turn + " " + p.reason));
    // F2 注入：run-loop 不在完成事件前保存退避状态，重启第 6 轮会直接采纳小候选。
    verdict(first.model.turnsConsumed === 5 && persisted?.consecutiveNoGain === 3 && persisted.compactionRetryTurn === 9 &&
      decisions.map((p) => p.turn + "/" + p.reason).join() === "6/BACKOFF,7/BACKOFF,8/BACKOFF,9/REDUCED" &&
      decisions.at(-1)?.consecutiveNoGain === 0 && attempts === 8 && await next.c.ports.runs.getStatus(id) === "COMPLETED",
    "F2 无收益完成事件后的中断保留退避，同一轮恢复不提前重复压缩或重做工具");
  } finally { next.c.db.close(); }
}

async function lostAcknowledgement(root: string) {
  const { c, trace } = fixture(root, ":memory:");
  try {
    // 对照回滚分支：SQLite 已经提交，只丢第一次边界写入的返回值。
    const persist = c.ports.transcript.append.bind(c.ports.transcript);
    let lost = false;
    c.ports.transcript.append = async (entry) => {
      const seq = await persist(entry);
      if (!lost && entry.kind === "COMPACT_BOUNDARY") {
        lost = true;
        throw new Error("ack lost");
      }
      return seq;
    };
    for await (const _ of c.runtime.start(c.makeRunSpec("模拟边界回执丢失"))) { /* 消费到终态 */ }
    const id = trace.events[0]!.runId;
    const ref = trace.byType("ContextCompacted")[0]?.payload.recoveryIndexRef;
    const index = ref && await c.ports.resources!.getTextPage(ref);
    const entries = index && !index.truncated ? JSON.parse(index.content).entries as { resultRef: string }[] : [];
    const readable = await Promise.all(entries.map((e) => c.ports.resources!.getTextPage(e.resultRef)));
    fact("回执丢失 / 已提交的首份索引可读回执", [lost, readable.filter(Boolean).length]);
    // F3 注入：将 run-loop 的 if (!committed) 改为 if (true)，已提交索引会被误删。
    verdict(lost && entries.length === 3 && readable.every(Boolean) &&
      await c.ports.runs.getStatus(id) === "COMPLETED" && trace.byType("AttemptCompleted").length === 8,
    "F3 丢回执后按索引确认提交，继续执行且不删除已生效的引用");
  } finally { c.db.close(); }
}

export async function verifyContextBoundaryFailure(): Promise<void> {
  section("F. 边界事务失败与退避重启");
  const ws = tempWorkspace();
  try {
    await boundaryRollback(ws.root);
    await interruptedBackoff(ws.root);
    await lostAcknowledgement(ws.root);
  } finally { ws.cleanup(); }
}

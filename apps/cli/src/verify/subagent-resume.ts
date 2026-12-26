/** 真 SQLite、脚本模型与定点强杀。检验父暂停、子工具重放和检查点资源的权限。 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  asId, CollectingTraceSink, findUnpairedToolUses, readRunFacts,
  type ModelPort, type ResumableRunFacts, type RunEvent, type RunId, type RunSpecId, type StartResult,
} from "@workagent/harness-runtime";
import { SqliteResourceStore } from "@workagent/store-sqlite";
import { compose } from "../compose.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

type Block = { type: string; content?: string; tool_use_id?: string; is_error?: boolean; text?: string };
type Body = { messages: { content: Block[] }[]; tools: { name: string }[] };
const results = (b: Body) => b.messages.flatMap((m) => m.content).filter((p) => p.type === "tool_result");
const result = (b: Body, id: string) => results(b).find((p) => p.tool_use_id === id);
const receipt = (b: Body, id: string) => JSON.parse(result(b, id)?.content ?? "{}") as {
  status?: string; agentId?: string; queryOnly?: boolean; summary?: string; content?: string; needsResolution?: boolean;
  diagnostic?: string;
  incompleteItems?: { what: string; why: string }[];
};
const child = (b: Body) => !b.tools.some((t) => t.name === "agenttool");
const call = (toolCallId: string, input: object, name = "agenttool") => ({ toolCallId, name, input });
const spawn = call("spawn", { action: "spawn", task: "核对附件", file: "evidence.txt" });
const wait = (agentId: string, query = false) => call(query ? "query" : "join", {
  action: "wait", agentId, timeoutMs: query ? 0 : 3_000,
});
const tools = (...toolCalls: ScriptedTurn["toolCalls"]): ScriptedTurn => ({ toolCalls, reasoning: "核对" });
const answer = (text: string): ScriptedTurn => ({ text, toolCalls: [] });
type Decide = (body: Body, signal: AbortSignal) => ScriptedTurn | Promise<ScriptedTurn>;

function open(root: string, decide: Decide, opts: {
  count?: (body: Body) => number; event?: (e: RunEvent) => void; close?: (result?: StartResult) => void;
} = {}) {
  mkdirSync(root, { recursive: true });
  const url = "http://127.0.0.1:1";
  const model: ModelPort = {
    async countTokens(req) { return opts.count?.(req.body as Body) ?? 100; },
    async *invoke(req, signal, observer) {
      const turn = await decide(req.body as Body, signal);
      return yield* new ScriptedModelPort([turn]).invoke(req, signal, observer);
    },
  };
  const env = compose({
    workspaceRoot: root, trace: new CollectingTraceSink(), modelPortOverride: model,
    preparedEndpoint: loopbackModelCatalog(root, "deepseek", { deepseek: url, bailian: url }).get("deepseek"),
    approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }),
    childTrace: () => ({ trace: { emit: (e) => opts.event?.(e) }, close: (result) => opts.close?.(result) }),
  });
  const facts = async (id: RunId) => readRunFacts(await env.ports.transcript.readAll(id))!;
  return { ...env, facts };
}

async function drive(events: AsyncGenerator<RunEvent, StartResult>) {
  for await (const _e of events) { /* 由 SQLite 复查终态与用量 */ }
}

async function barrier(signal: AbortSignal) {
  try { await sleep(3_000, undefined, { signal }); } catch { return; }
  throw new Error("未到达设定的中断窗口。");
}

/** 人为推高第二轮的输入计数。父任务进入预算或核实暂停时，子任务已经从检查点开始新请求。 */
async function pause(root: string, mode: "budget" | "calls" | "recovery" | "stop") {
  const entered = new AbortController();
  let childCalls = 0;
  let compactRef = "";
  let pausedWithoutOutcome = false;
  let falseTerminal = false;
  const c = open(root, async (b, signal) => {
    if (!child(b)) {
      if (!result(b, "spawn")) return tools(spawn);
      // 只登记未配对调用，在规划事件即退出。审批拒绝兜底，不允许执行命令。
      return tools(call("pending", { command: "echo pending" }, "run_shell"));
    }
    if (++childCalls === 1) return tools(call("page", {}, "read_attachment"));
    entered.abort();
    await barrier(signal);
    return { ...answer("中断内容"), interrupted: true };
  }, {
    count(b) {
      if (!child(b) || childCalls !== 1) return 100;
      compactRef = JSON.stringify(b).match(/恢复索引：(res_\w+)/u)?.[1] ?? "";
      return compactRef ? 100 : 810_000;
    },
    event(e) { if (e.type === "LoopTerminated") falseTerminal = true; },
    close(result) {
      pausedWithoutOutcome = result?.terminal.reason === "PAUSED" && !result.outcome;
      if (mode === "calls") entered.abort();
    },
  });
  writeFileSync(join(root, "evidence.txt"), "派发时原证据");
  const budgetOverrides = mode === "calls" ? { modelCalls: 2 } : { turns: mode === "recovery" ? 12 : 1 };
  const spec = c.makeRunSpec("独立核对", { budgetOverrides });
  spec.budgetPolicy.onExhausted = "ASK_USER";
  const pending = c.runtime.start(spec);
  let batches = 0;
  for await (const e of pending) {
    if (e.type === "ActionBatchSettled") await barrier(entered.signal);
    if (e.type === "ActionBatchPlanned" && ++batches === 2) break;
  }
  const id = (await c.runtime.list())[0]!.runId;
  if (mode === "recovery") await drive(c.runtime.resume(id));
  const before = (await c.runtime.inspect(id))!;
  const row = (await c.runtime.children(id))[0]!;
  const paused = await c.facts(row.runId);
  fact("父暂停原因 / 子状态 / 子调用 / 自有索引", [before.status, row.status, childCalls, !!compactRef]);
  // P4 去掉 run-loop.finish 的 paused 早退，Trace 会错误地写入取消结算。
  verdict(pausedWithoutOutcome && !falseTerminal, "P4 " + mode + " 子执行段只写 PAUSED，不广播虚假的取消终态");
  c.db.close();
  writeFileSync(join(root, "evidence.txt"), "原件已修改");

  let atPoll = -1;
  let own = false, denied = false, gotSummary = false;
  let other = "", sibling = "";
  const next = open(root, (b) => {
    if (!child(b)) {
      if (!result(b, "query")) return tools(wait(row.runId, true));
      const query = receipt(b, "query");
      if (!result(b, "join")) {
        if (query.status === "PAUSED" && query.queryOnly && !query.summary) atPoll = childCalls;
        return tools(wait(row.runId));
      }
      gotSummary = receipt(b, "join").summary === "子核对完成";
      return answer("汇总");
    }
    childCalls++;
    if (!result(b, "index")) return tools(call("index", { ref: compactRef }, "read_resource"));
    if (!result(b, "read")) {
      const index = JSON.parse(receipt(b, "index").content ?? "{}");
      return tools(call("read", { ref: index.entries?.[0]?.resultRef ?? "missing" }, "read_resource"),
        call("parent", { ref: other }, "read_resource"), call("sibling", { ref: sibling }, "read_resource"));
    }
    own = !!receipt(b, "read").content?.includes("派发时原证据");
    denied = !!result(b, "parent")?.is_error && !!result(b, "sibling")?.is_error && !JSON.stringify(b).includes("禁止交付");
    return answer("子核对完成");
  });
  try {
    const payload = { kind: "text", mediaType: "text/plain", label: "test", content: "禁止交付", redactionDisposition: "TEXT_REDACTED" } as const;
    other = (await next.ports.resources.put(payload)).ref;
    sibling = (await new SqliteResourceStore(next.db, asId<RunSpecId>("other")).put(payload)).ref;
    const parentDenied = !(await next.ports.resources.readForMaterialization(compactRef));
    await drive(next.runtime.resume(id, mode === "recovery"
      ? { recoveryCheckpointId: before.recoveryCheckpointId, recoveryDecision: "CONTINUE" }
      : { budgetDecision: { checkpointId: before.budget.checkpoint!.checkpointId, decision: mode === "stop" ? "STOP" : "UNLIMITED" } }));
    const after = await next.runtime.children(id);
    const facts = await next.facts(row.runId);
    fact("决策 / 查询时子调用 / 子终态 / 最终调用", [mode, atPoll, after[0]?.status, childCalls]);
    if (mode === "stop") {
      // P3 去掉 SqliteTranscriptStore.writeEntry 中 this.cancelChildren。
      verdict(row.status === "PAUSED" && after[0]?.status === "CANCELLED" && childCalls === 2 &&
        facts.finalOutcome?.kind === "CANCELLED", "P3 父预算明确停止，原子结束暂停子任务且未重调子模型");
      return;
    }
    // P1 把 Family.result 的 timeoutMs === 0 分支去掉，零等待有可能误领或重启任务。
    const initialCalls = mode === "calls" ? 1 : 2;
    verdict(row.status === "PAUSED" && !paused.finalOutcome && before.status === (mode === "recovery" ? "RECOVERY_REQUIRED" : "BUDGET_REQUIRED") &&
      after.length === 1 && after[0]?.runId === row.runId && after[0]?.status === "COMPLETED" && gotSummary &&
      atPoll === initialCalls && childCalls === initialCalls + 3 && facts.budgetUsage.modelCalls === childCalls,
    "P1 " + mode + " 暂停与重开后只查不发，正等待接续同一子任务及其累计用量");
    // P2 把 SqliteResourceStore.owns 固定为 true，父子或兄弟能读到不属于自己的资源。
    verdict(!!compactRef && own && denied && parentDenied,
      "P2 " + mode + " 子任务能读回已换段的自有证据，父子和兄弟的引用不能越界");
  } finally { next.db.close(); }
}

/** 从 PAUSED 接续要读取历史并取得执行权。模拟该过程耗尽父余额，下一次事件循环检查取消信号。 */
async function resumeDeadline(root: string) {
  let now = Date.now();
  let resumed = false, late = false;
  const c = open(root, async (b, signal) => {
    if (child(b)) {
      await barrier(signal);
      return { ...answer("中断内容"), interrupted: true };
    }
    if (!result(b, "spawn")) return tools(spawn);
    return tools(wait(receipt(b, "spawn").agentId!));
  }, { event(e) {
    if (e.type === "ResumeStarted") {
      resumed = true;
      now += 4_000;
    }
  } });
  try {
    c.ports.clock.now = () => now;
    c.ports.model.countTokens = async (request, signal) => {
      if (resumed && child(request.body as Body)) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        late = !signal?.aborted;
      }
      return 100;
    };
    writeFileSync(join(root, "evidence.txt"), "证据");
    const spec = c.makeRunSpec("接续耗尽父墙钟", { budgetOverrides: { turns: 1, activeWallClockMs: 4_000 } });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    await drive(c.runtime.start(spec));
    const id = (await c.runtime.list())[0]!.runId;
    const checkpointId = (await c.runtime.inspect(id))!.budget.checkpoint!.checkpointId;
    await drive(c.runtime.resume(id, { budgetDecision: { checkpointId, decision: "EXTEND" } }));
    const blocked = (await c.runtime.inspect(id))!.budget.checkpoint?.blocked;
    fact("子任务已接续 / 触顶项 / 余额耗尽后仍在等待子计数", [resumed, blocked, late]);
    // P5 删除 Family.result 在 launch 后扣除接续耗时的一行，子计数会在取消前完成。
    verdict(resumed && blocked?.join() === "activeWallClockMs" && !late,
      "P5 接续原子任务用完父余额后，不再按旧余额等待");
  } finally { c.db.close(); }
}

async function disposition(root: string, mode: "query" | "limited" | "truncated" | "resolve") {
  const done = new AbortController();
  let needs = false;
  let reported = false;
  const note = "父任务已根据原始附件第 1 行补做核对";
  const decide = async (b: Body) => {
    if (child(b)) {
      if (mode === "truncated") return answer("字".repeat(4_010));
      if (!results(b).length) return tools(call("unmet", {
        requirement: "核对附件", status: "NOT_DONE", why: "测试缺口",
      }, "declare_unmet"));
      return answer("子报告");
    }
    if (!result(b, "spawn")) return tools(spawn);
    const id = receipt(b, "spawn").agentId!;
    await barrier(done.signal);
    if (!result(b, "query") && !result(b, "join")) return tools(wait(id, mode === "query"));
    needs = !!receipt(b, "join").needsResolution;
    reported = !!receipt(b, "join").incompleteItems?.some(({ what, why }) =>
      what.includes("核对附件") && why.includes("测试缺口"));
    if (mode === "resolve" && !result(b, "fix")) return tools(call("fix", { action: "resolve", agentId: id, resolution: note }));
    return answer("父总结");
  };
  const c = open(root, decide, { close: () => done.abort() });
  writeFileSync(join(root, "evidence.txt"), "测试");
  const spec = c.makeRunSpec("核对附件", { budgetOverrides: { turns: mode === "resolve" ? 2 : 8 } });
  spec.budgetPolicy.onExhausted = "ASK_USER";
  await drive(c.runtime.start(spec));
  const id = (await c.runtime.list())[0]!.runId;
  const cp = (await c.runtime.inspect(id))!.budget.checkpoint;
  c.db.close();
  const next = open(root, decide);
  try {
    if (cp) await drive(next.runtime.resume(id, { budgetDecision: { checkpointId: cp.checkpointId, decision: "UNLIMITED" } }));
    const facts = await next.facts(id);
    const entry = facts.delegation?.collected[0];
    const outcome = facts.finalOutcome;
    fact("处理方式 / 子结果 / 是否截断 / 是否有说明 / 父结果", [mode, entry?.outcome, entry?.truncated, !!entry?.resolution, outcome?.kind]);
    if (mode === "query") {
      // Q1 把仅查状态条件改成 child.active && timeoutMs === 0，终态会被误领取。
      verdict(!entry && !!outcome?.incompleteItems.some((item) => item.what.includes("未收取")),
        "Q1 已完成也只能零等待查状态，不自动视为领取结果");
    } else if (mode === "resolve") {
      // Q2 删除 Family.resolve 中写回 resolution 的一行。
      verdict(!!cp && entry?.resolution === note && outcome?.kind === "SUCCESS",
        "Q2 重开后能给已领取的受限结论补写处置说明");
    } else {
      // Q5 删除 Family.result 的 incompleteItems 字段，只剩受限状态，模型收不到缺口原因。
      if (mode === "limited") verdict(reported, "Q5 父模型收到子任务声明的具体要求和未满足原因");
      // Q3 去掉 settleOutcome 中的 delegatedGaps 会让父任务静默成功。
      verdict(needs && !!entry && entry.truncated === (mode === "truncated") &&
        outcome?.kind === "COMPLETED_WITH_LIMITS" && !!outcome.incompleteItems.some((i) => i.what.includes(entry.agentId)),
      "Q3 " + mode + " 未处置的受限或截断结论不能被领取动作抹掉");
    }
  } finally { next.db.close(); }
}

/** 父任务耗完一轮或正常收尾时，子模型已开始并在回收信号后才交回一个闭合工具块。 */
async function closingBoundary(root: string, mode: "cancel" | "clock" | "summary" | "wait" | "stop" | "finish-cancel" | "finish-clock") {
  const finishing = mode === "finish-cancel" || mode === "finish-clock";
  let now = Date.now();
  let parent!: RunId;
  let closed = 0, calls = 0;
  let prompt = "", rejected = false;
  let repeated = false, repeatReads = 0, repeatedSummary: string | undefined;
  const entered = new AbortController();
  const c = open(root, async (b, signal) => {
    if (!b.tools) {
      prompt = JSON.stringify(b);
      return answer("仅总结");
    }
    if (child(b)) {
      if (++calls > 1) return answer("接续完成");
      entered.abort();
      await barrier(signal);
      return tools(call("not-dispatched", {}, "read_attachment"));
    }
    if (!result(b, "spawn")) return tools(spawn);
    if (finishing) return answer("父任务收尾");
    const action = mode === "stop" ? "cancel" : "wait";
    const agentId = receipt(b, "spawn").agentId!;
    if (!result(b, "first")) return tools(call("first", { action, agentId }));
    rejected = !!result(b, "first")?.is_error && !!result(b, "first")?.content?.includes("AGENT_REQUEST_REJECTED");
    if (!result(b, "retry")) return tools(call("retry", { action, agentId }));
    if (mode === "wait" && !result(b, "again")) {
      repeated = true;
      return tools(call("again", { action, agentId }));
    }
    if (mode === "wait") repeatedSummary = receipt(b, "again").summary;
    return answer("结束");
  }, { close() {
    if (closed++ > 0) return;
    if (mode === "clock" || finishing) now += 5_000;
    if (mode === "cancel" || mode === "finish-cancel") c.runtime.cancel(parent);
  } });
  try {
    c.ports.clock.now = () => now;
    writeFileSync(join(root, "evidence.txt"), "证据");
    const spec = c.makeRunSpec("回收子任务", { budgetOverrides: mode === "clock"
      ? { turns: 1, activeWallClockMs: 5_000, outputTokens: 30 } : { turns: finishing ? 3 : 1 } });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    let blocked: string[] = [];
    for await (const e of c.runtime.start(spec)) {
      parent = e.runId;
      if (e.type === "ActionBatchSettled") await barrier(entered.signal);
      if (e.type === "BudgetCheckpointSaved") blocked = e.payload.blocked;
    }
    const before = (await c.runtime.inspect(parent))!;
    const row = (await c.runtime.children(parent))[0]!;
    const messages = await c.ports.transcript.rebuildMessages(row.runId);
    fact("回收路径 / 父状态 / 子状态 / 触顶轴", [mode, before.status, row.status, ...blocked]);
    if (finishing) {
      const cancelled = mode === "finish-cancel";
      const accepted = JSON.stringify(await c.ports.transcript.rebuildMessages(parent)).includes("父任务收尾");
      if (before.status === "CANCELLED") await drive(c.runtime.resume(parent));
      const after = (await c.runtime.inspect(parent))!;
      fact("收尾耗时 / 采纳末句 / 续跑后调用", [before.budgetUsage.activeWallClockMs, accepted, after.budgetUsage.modelCalls]);
      // P11 去掉 interrupted 对回收后取消的检查会误提交终态。删除 batchCheckpoint 的活跃时间刷新会漏掉收尾耗时。
      verdict(row.status === "CANCELLED" && closed === 1 && before.budgetUsage.activeWallClockMs === 5_000 &&
        before.status === (cancelled ? "CANCELLED" : "COMPLETED") && before.turnCount === (cancelled ? 1 : 2) &&
        before.budgetUsage.modelCalls === 3 && accepted === !cancelled &&
        after.status === "COMPLETED" && after.budgetUsage.modelCalls === 3 + Number(cancelled),
      "P11 " + mode + " 末轮回收计入活跃时长，提交前取消仍可恢复");
      return;
    }
    if (mode === "cancel") {
      // P6 去掉 Family.close 对 PAUSE → STOP 的升级，子任务会停在 PAUSED。
      verdict(before.status === "CANCELLED" && row.status === "CANCELLED" && !blocked.length,
        "P6 回收期间取消仍能终止父子任务，不产生预算检查点");
      return;
    }
    if (mode === "clock") {
      // P7 去掉 onHardLimit 回收后合并 hits 的一行，落盘检查点只剩 turns。
      verdict(blocked.join() === "turns,activeWallClockMs,outputTokens" && before.budgetUsage.activeWallClockMs === 5_000 &&
        before.budgetUsage.outputTokens === 40, "P7 检查点包含回收耗时和子请求交回的实际用量");
      return;
    }
    const checkpointId = before.budget.checkpoint!.checkpointId;
    if (mode === "summary") {
      await drive(c.runtime.resume(parent, { budgetDecision: { checkpointId, decision: "SUMMARY" } }));
      // P8 删除 run-loop 中 interrupted && interrupts.paused 的返回行，暂停子段会留下合成配对。
      verdict(row.status === "PAUSED" && !JSON.stringify(messages).includes("not-dispatched") &&
        !!prompt && !prompt.includes("用 wait 接续") && calls === 1,
      "P8 暂停子段不写入虚构工具回执，无工具总结不提示接续");
      return;
    }
    const { transcript } = c.ports;
    const read = transcript.readRunSummary.bind(transcript);
    transcript.readRunSummary = async (id) => {
      if (repeated && id === row.runId) repeatReads++;
      return read(id);
    };
    const begin = transcript.beginBudgetSegment.bind(transcript);
    const append = transcript.append.bind(transcript);
    transcript.beginBudgetSegment = async (entry) => {
      if (mode === "wait" && entry.runId === row.runId) {
        transcript.beginBudgetSegment = begin;
        throw new Error("模拟接续前认领失败");
      }
      return begin(entry);
    };
    transcript.append = async (entry) => {
      if (mode === "stop" && entry.runId === row.runId && entry.budgetTransition?.to === "CANCELLED") {
        transcript.append = append;
        throw new Error("模拟取消提交前失败");
      }
      return append(entry);
    };
    await drive(c.runtime.resume(parent, { budgetDecision: { checkpointId, decision: "EXTEND" } }));
    const facts = await c.facts(parent);
    fact("首次拒绝 / 子 trace 关闭次数 / 父恢复项 / 父结算", [rejected, closed, facts.recoveryItems.length, facts.finalOutcome?.kind]);
    // P9 将 Family.result 的异常分支改为直接 throw，会把本地失败写成父任务永久待核实项。
    verdict(rejected && !facts.recoveryItems.length && facts.finalOutcome?.kind === "SUCCESS" &&
      facts.delegation?.collected[0]?.outcome === (mode === "wait" ? "SUCCESS" : "CANCELLED") &&
      closed === (mode === "wait" ? 3 : 1), "P9 " + mode + " 管理异常不留下未知副作用，原编号可重试");
    if (mode === "wait") {
      fact("重复领取时读取子任务最新用量的次数", repeatReads);
      // P10 把 Family.result 的 if (!child.settled) 改为无条件读取，每次 wait 都会重读。
      verdict(repeatedSummary === "接续完成" && repeatReads === 0, "P10 重复领取子任务终态不重读结算");
    }
  } finally { c.db.close(); }
}

/** 一项已领取但被截断，另一项未领取。异常收尾也须逐项交接，不能只看父任务的停止原因。 */
async function wallHandoff(root: string, mode: "HARD" | "STOP" | "ABORT" | "SUMMARY") {
  const done = new AbortController();
  let finished = 0;
  const c = open(root, (b) => {
    if (child(b)) return answer("字".repeat(4_010));
    if (!result(b, "spawn")) return tools(spawn, call("other", { action: "spawn", task: "核对另一项" }));
    const join = wait(receipt(b, "spawn").agentId!);
    return mode === "ABORT" ? tools(join, call("pending", { command: "echo pending" }, "run_shell")) : tools(join);
  }, { close() { if (++finished === 2) done.abort(); } });
  try {
    writeFileSync(join(root, "evidence.txt"), "证据");
    const spec = c.makeRunSpec("并行核对", { budgetOverrides: { turns: 2 } });
    spec.budgetPolicy.onExhausted = mode === "HARD" ? "STOP" : "ASK_USER";
    let batches = 0;
    for await (const e of c.runtime.start(spec)) {
      if (e.type === "ActionBatchSettled") await barrier(done.signal);
      // 在第二批开始前退出。恢复时先领取首项，再因尚无回执的命令暂停核实。
      if (mode === "ABORT" && e.type === "ActionBatchPlanned" && ++batches === 2) break;
    }
    const id = (await c.runtime.list())[0]!.runId;
    if (mode === "ABORT") {
      await drive(c.runtime.resume(id));
      const { recoveryCheckpointId } = await c.facts(id);
      await drive(c.runtime.resume(id, { recoveryCheckpointId, recoveryDecision: "ABORT" }));
    } else if (mode !== "HARD") {
      const checkpointId = (await c.runtime.inspect(id))!.budget.checkpoint!.checkpointId;
      const segment = c.runtime.resume(id, { budgetDecision: { checkpointId, decision: mode } });
      if (mode === "SUMMARY") {
        // 总结授权已提交、尚未发请求时中断，重开只生成本地交接。
        for await (const _ of segment) break;
        await drive(c.runtime.resume(id));
      } else await drive(segment);
    }
    const facts = await c.facts(id);
    const received = facts.delegation?.collected[0];
    const other = (await c.runtime.children(id)).find((row) => row.runId !== received?.agentId)!;
    const outcome = facts.finalOutcome!;
    const items = outcome.incompleteItems.map((item) => item.what);
    fact("停止方式 / 父结算 / 委派缺口", [mode, outcome.kind, ...items.filter((item) => item.includes("子任务"))]);
    // Q4 去掉对应收尾入口的 delegatedGaps 一行，摘要和未完成项都会漏掉子任务。
    verdict(received?.truncated === true && outcome.kind === (mode === "ABORT" ? "CANCELLED" : "BUDGET_EXHAUSTED") &&
      items.filter((s) => s.includes(received.agentId) && s.includes("截断")).length === 1 &&
      items.filter((s) => s.includes(other.runId) && s.includes("未收取")).length === 1 &&
      !!outcome.summary?.includes(received.agentId) && outcome.summary.includes(other.runId),
    "Q4 " + mode + " 交接和未完成项同时保留已领取未处置与未领取的子任务");
  } finally { c.db.close(); }
}

/** 建子事务已提交，首个启动事件或后续推理准备失败，都要能按编号收取失败结果。 */
async function childFailure(root: string, stage: "start" | "prepare") {
  const c = open(root, (b) => {
    if (!result(b, "spawn")) return tools(spawn);
    if (!result(b, "join")) return tools(wait(receipt(b, "spawn").agentId!));
    return answer("收取子任务失败");
  });
  try {
    writeFileSync(join(root, "evidence.txt"), "证据");
    let parent: RunId | undefined;
    const transcript = c.ports.transcript;
    if (stage === "start") {
      const next = transcript.nextSequence.bind(transcript);
      transcript.nextSequence = async (id, atLeast) => {
        if (parent && id !== parent) throw new Error("模拟子任务首个事件取号失败");
        return next(id, atLeast);
      };
    } else {
      const append = transcript.append.bind(transcript);
      transcript.append = async (entry) => {
        if (parent && entry.runId !== parent && entry.meta?.metaKind === "MODEL_PREPARED") throw new Error("模拟本地准备失败");
        return append(entry);
      };
    }
    for await (const e of c.runtime.start(c.makeRunSpec("核对附件"))) parent = e.runId;
    const row = (await c.runtime.children(parent!))[0]!;
    const facts = await c.facts(row.runId);
    const rootFacts = await c.facts(parent!);
    const received = rootFacts.delegation?.collected[0];
    fact("异常位置 / 子状态 / 子结算 / 父已领取 / 父结算",
      [stage, row.status, facts.finalOutcome?.kind, !!received, rootFacts.finalOutcome?.kind]);
    // R4 start 在首事件异常时直接抛错会留下 RUNNING 孤儿。prepare 删除 closeInactive 的 FAILED 结算。
    verdict(row.status === "FAILED" && facts.finalOutcome?.kind === "FAILED" && facts.budgetUsage.modelCalls === 0 &&
      received?.agentId === row.runId && received.outcome === "FAILED" && rootFacts.finalOutcome?.kind === "COMPLETED_WITH_LIMITS",
    "R4 " + stage + " 子循环异常终止也有可回读结算，父任务收取失败并保留缺口");
  } finally { c.db.close(); }
}

/** 子任务已创建，首事件和随后的登记回读都失败。此时必须先停住父任务，避免按不完整的结果继续推理。 */
async function uncertainLaunch(root: string) {
  let calls = 0;
  const c = open(root, (b) => {
    calls++;
    if (child(b)) return answer("已核对");
    if (!result(b, "spawn")) return tools(spawn);
    if (!result(b, "spawn")?.is_error && !result(b, "join")) return tools(wait(receipt(b, "spawn").agentId!));
    return answer("结束");
  });
  try {
    writeFileSync(join(root, "evidence.txt"), "证据");
    let parent: RunId | undefined;
    const { transcript, runs } = c.ports;
    const next = transcript.nextSequence.bind(transcript);
    const children = runs.children.bind(runs);
    transcript.nextSequence = async (id, atLeast) => {
      if (parent && id !== parent) {
        transcript.nextSequence = next;
        runs.children = async () => { runs.children = children; throw new Error("首次回读失败"); };
        throw new Error("首事件失败");
      }
      return next(id, atLeast);
    };
    let stopped = false;
    try {
      for await (const e of c.runtime.start(c.makeRunSpec("派生结果未确认"))) parent = e.runId;
    } catch (err) { stopped = String(err).includes("无法确认子任务"); }
    const before = calls;
    const original = (await c.runtime.children(parent!))[0]!;
    if (stopped) await drive(c.runtime.resume(parent!));
    const rows = await c.runtime.children(parent!);
    const facts = await c.facts(parent!);
    fact("回读失败时已发请求 / 恢复后子任务数 / 子状态 / 父结算", [before, rows.length, rows[0]?.status, facts.finalOutcome?.kind]);
    // R6 删去 outstanding 中的未确认检查，父任务会在恢复前多发一次请求并配对错误回执。
    verdict(stopped && before === 1 && rows.length === 1 && rows[0]?.status === "COMPLETED" &&
      facts.delegation?.collected[0]?.agentId === original.runId && facts.finalOutcome?.kind === "SUCCESS",
    "R6 首事件和回读同时失败，父任务停止派发，重启后按原编号接续并领取一次");
  } finally { c.db.close(); }
}

/** 只有派发登记已经提交才占次数。即使写入方没有收到回执，也必须从库中确认结果。 */
async function dispatchFailure(root: string, committed: boolean, overlap = false) {
  const done = new AbortController();
  const entered = new AbortController(), release = new AbortController();
  let invoked = 0;
  let early = false;
  const c = open(root, (b) => {
    if (child(b)) invoked++;
    else if (overlap && result(b, "spawn") && !release.signal.aborted) early = true;
    return result(b, "spawn") ? answer("结束") : tools(spawn);
  }, { close: () => done.abort() });
  try {
    writeFileSync(join(root, "evidence.txt"), "证据");
    const append = c.ports.transcript.append.bind(c.ports.transcript);
    let parent: RunId | undefined;
    c.ports.transcript.append = async (entry) => {
      const facts = entry.meta?.facts as ResumableRunFacts | undefined;
      if (parent && entry.runId !== parent && facts?.modelAttempt?.phase === "DISPATCHED") {
        if (committed) await append(entry);
        if (overlap) {
          entered.abort();
          await barrier(release.signal);
        }
        throw new Error("模拟派发登记故障");
      }
      return append(entry);
    };
    const spec = c.makeRunSpec("核对附件", { budgetOverrides: { modelCalls: 2 } });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    for await (const e of c.runtime.start(spec)) {
      parent = e.runId;
      if (e.type === "ActionBatchSettled") await barrier(overlap ? entered.signal : done.signal);
      // 让父第二次编帧结束并进入额度竞争，子派发仍未收到事务结果。
      if (overlap && e.type === "ContextFrameCompiled" && e.payload.turn === 2) setImmediate(() => release.abort());
    }
    const snapshot = (await c.runtime.inspect(parent!))!;
    const facts = await c.facts(parent!);
    const childUsage = facts.delegation?.usage;
    fact("并发 / 已提交 / 父状态 / 子计次 / 合计 / 触顶项", [overlap, committed, snapshot.status, childUsage?.modelCalls,
      facts.budgetUsage.modelCalls, snapshot.budget.checkpoint?.blocked]);
    // R5 删除 reconcile 的 pool.record 会漏记已提交用量。把 reserve 中 WAIT 改成 [] 则并发组父请求提前出网。
    verdict((!overlap || (release.signal.aborted && !early)) && invoked === 0 &&
      childUsage?.modelCalls === Number(committed) && facts.budgetUsage.modelCalls === 2 &&
      (facts.budgetUsage.unconfirmedModelCalls ?? 0) === Number(committed) &&
      (committed ? snapshot.status === "BUDGET_REQUIRED" && snapshot.budget.checkpoint?.blocked.join() === "modelCalls"
        : snapshot.status === "COMPLETED" && !snapshot.budget.checkpoint),
    "R5 " + (overlap ? "父子并发" : "回读后") + (committed ? "已提交但回执丢失，保留调用次数及未知用量" : "未提交，归还子任务预占的父额度"));
  } finally { c.db.close(); }
}

async function uncertainDispatch(root: string) {
  let parent!: RunId, failed = false, rejected = false;
  let calls = 0;
  const done = new AbortController();
  const c = open(root, (body) => {
    calls++;
    return result(body, "spawn") ? answer("结束") : tools(spawn);
  }, { close: () => done.abort() });
  try {
    writeFileSync(join(root, "evidence.txt"), "证据");
    const { runs, transcript } = c.ports;
    const append = transcript.append.bind(transcript);
    const status = runs.getStatus.bind(runs);
    transcript.append = async (entry) => {
      const facts = entry.meta?.facts as ResumableRunFacts | undefined;
      if (entry.runId !== parent && facts?.modelAttempt?.phase === "DISPATCHED") {
        runs.getStatus = async (id) => {
          if (id !== parent) {
            runs.getStatus = status;
            failed = true;
            throw new Error("模拟回读失败");
          }
          return status(id);
        };
        throw new Error("模拟提交前故障");
      }
      return append(entry);
    };
    // 留有充裕调用次数，不能靠另一个硬限偶然阻止父请求。
    try {
      for await (const e of c.runtime.start(c.makeRunSpec("派发与回读同时失败"))) {
        parent = e.runId;
        if (e.type === "ActionBatchSettled") await barrier(done.signal);
      }
    } catch (error) {
      rejected = String(error).includes("子任务") && String(error).includes("确认");
    }
    const before = calls;
    const entries = await transcript.readAll(parent);
    if (rejected) await drive(c.runtime.resume(parent));
    const facts = await c.facts(parent);
    fact("双重故障 / 中止派发 / 重启前后请求 / 计次", [failed, rejected, before, calls, facts.budgetUsage.modelCalls]);
    // R7 删除 Family.launch 的 finally 中 pool.release 行，无法区分无法确认和正在提交，将继续派发。
    verdict(failed && rejected && before === 1 && calls === 2 && facts.budgetUsage.modelCalls === 2 &&
      !entries.some((e) => e.meta?.metaKind === "BUDGET_CHECKPOINT") && facts.finalOutcome?.kind === "COMPLETED_WITH_LIMITS",
    "R7 子派发与回读同时失败时暂停派发，恢复后按数据库实际用量继续");
  } finally { c.db.close(); }
}

async function recoveredDiagnostic(root: string) {
  const entered = new AbortController();
  let parent!: RunId, failures = 0, recovered: ReturnType<typeof receipt> | undefined;
  const c = open(root, async (body, signal) => {
    if (child(body)) {
      entered.abort();
      await barrier(signal);
      return { ...answer("已取消"), interrupted: true };
    }
    if (!result(body, "spawn")) return tools(spawn);
    if (!result(body, "cancel")) {
      await barrier(entered.signal);
      return tools(call("cancel", { action: "cancel", agentId: receipt(body, "spawn").agentId }));
    }
    recovered = receipt(body, "cancel");
    return answer("结束");
  });
  try {
    writeFileSync(join(root, "evidence.txt"), "证据");
    const status = c.ports.runs.getStatus.bind(c.ports.runs);
    c.ports.runs.getStatus = async (id) => {
      if (entered.signal.aborted && id !== parent && failures < 2) {
        failures++;
        throw new Error("子循环及首次回读均不可用");
      }
      return status(id);
    };
    for await (const e of c.runtime.start(c.makeRunSpec("取消时回读重试"))) parent = e.runId;
    fact("回读故障次数 / 取消回执 / 诊断", [failures, recovered?.status, recovered?.diagnostic]);
    // R8 在 reconcile 的 catch 给 child.diagnostic 赋值，后续回读成功仍会带回过期故障。
    verdict(failures === 2 && recovered?.status === "CANCELLED" && !recovered.diagnostic,
      "R8 取消在途子任务时重读确认终态，回执不再残留存储异常");
  } finally { c.db.close(); }
}

type Guard = "failures" | "repeat" | "unknown";
async function guarded(root: string, mode: Guard, stage: "baseline" | "kill" | "resume") {
  let childCalls = 0;
  let stopped = false;
  let rejected = false;
  const waiting = new AbortController();
  const c = open(root, async (b) => {
    if (!child(b)) {
      if (!result(b, "spawn")) return tools(spawn);
      if (!result(b, "join")) {
        waiting.abort();
        return tools(wait(receipt(b, "spawn").agentId!));
      }
      return answer("收取结果");
    }
    childCalls++;
    if (stage !== "resume") await barrier(waiting.signal);
    const n = results(b).length;
    if (mode === "unknown" && n === 2) return tools(call("foreign", { path: "evidence.txt" }, "read_file"));
    if (mode === "unknown" && n === 3) {
      const block = result(b, "foreign");
      rejected = !!block?.is_error && !!block.content?.includes("TOOL_NOT_FOUND");
      return answer("已收到工具拒绝");
    }
    if (n === 3) return answer("不应该有第四次调用");
    return tools(call("page" + n, { offset: mode === "failures" ? -n - 1 : 0 }, "read_attachment"));
  }, { event(e) {
    if (stage === "kill" && e.type === "ActionBatchPlanned" && childCalls === 3) process.kill(process.pid, "SIGKILL");
    if (e.type === "NoProgressDetected" || e.type === "BudgetHardLimitReached") stopped = true;
  } });
  try {
    let unpaired = 0;
    if (stage === "resume") {
      const id = (await c.runtime.list())[0]!.runId;
      const row = (await c.runtime.children(id))[0]!;
      unpaired = findUnpairedToolUses(await c.ports.transcript.rebuildMessages(row.runId)).length;
      const inspected = await c.runtime.inspect(id);
      fact("恢复前父任务累计模型调用（父 2 + 子 3）", inspected?.budgetUsage.modelCalls);
      // R2 删除 facade.inspect 中的 projectFamilyUsage，子在父等待期间提交的三次调用不可见。
      verdict(inspected?.budgetUsage.modelCalls === 5, "R2 " + mode + " 尚未接续时就能看到上次父落盘后的三次子调用");
      await drive(c.runtime.resume(id));
    } else {
      writeFileSync(join(root, "evidence.txt"), "证据");
      await drive(c.runtime.start(c.makeRunSpec("核对附件")));
    }
    const id = (await c.runtime.list())[0]!.runId;
    const row = (await c.runtime.children(id))[0]!;
    const f = await c.facts(row.runId);
    return { unpaired, rejected, branch: f.resumeBranchCounts?.REJECTED_UNKNOWN_TOOL,
      signature: [row.status, f.finalOutcome?.kind, stopped, f.budgetUsage.modelCalls, f.consecutiveFailures].join() };
  } finally { c.db.close(); }
}

if (process.argv[2] === "--child-guard") {
  await guarded(process.argv[3]!, process.argv[4] as Guard, "kill");
} else {
  const ws = tempWorkspace();
  await runVerify(async () => {
    banner("父子检查点", "父子任务中断后，证据、额度、结果、执行保护能否一起恢复？");
    section("P. 父暂停、查询与子索引隔离");
    for (const mode of ["budget", "calls", "recovery", "stop"] as const) await pause(join(ws.root, mode), mode);
    await resumeDeadline(join(ws.root, "deadline"));
    for (const mode of ["cancel", "clock", "summary", "wait", "stop", "finish-cancel", "finish-clock"] as const) {
      await closingBoundary(join(ws.root, "close-" + mode), mode);
    }
    section("Q. 领取与处置");
    for (const mode of ["query", "limited", "truncated", "resolve"] as const) await disposition(join(ws.root, mode), mode);
    for (const mode of ["HARD", "STOP", "ABORT", "SUMMARY"] as const) await wallHandoff(join(ws.root, "wall-" + mode), mode);
    for (const stage of ["start", "prepare"] as const) await childFailure(join(ws.root, "child-" + stage), stage);
    await uncertainLaunch(join(ws.root, "uncertain-launch"));
    for (const committed of [false, true]) {
      await dispatchFailure(join(ws.root, "dispatch-" + committed), committed);
      await dispatchFailure(join(ws.root, "overlap-" + committed), committed, true);
    }
    await uncertainDispatch(join(ws.root, "dispatch-undetermined"));
    await recoveredDiagnostic(join(ws.root, "recovered-diagnostic"));
    section("R. 子任务第三批已规划未配对时强杀，比较正常执行");
    for (const mode of ["failures", "repeat", "unknown"] as const) {
      const { signature } = await guarded(join(ws.root, "baseline-" + mode), mode, "baseline");
      const root = join(ws.root, "crash-" + mode);
      const worker = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, "--child-guard", root, mode],
        { encoding: "utf8", timeout: 20_000 });
      if (worker.signal !== "SIGKILL") throw new Error("故障注入失败 " + worker.stderr);
      const resumed = await guarded(root, mode, "resume");
      fact("保护 / 正常 / 恢复", [mode, signature, resumed.signature]);
      if (mode === "unknown") {
        // R3 将 recoveryBranch 未登记工具分支改回统一返回 UNKNOWN_TOOL，子任务会永久等待人工处理。
        verdict(resumed.unpaired === 1 && resumed.signature === signature && resumed.branch === 1 && resumed.rejected &&
          signature === "COMPLETED,SUCCESS,false,4,1", "R3 子任务白名单外调用恢复后明确拒绝，不越权也不留下无法核实的孤儿");
        continue;
      }
      // R1 恢复时不结算最后一批的失败和进展，两组都会多一次模型调用。
      verdict(resumed.unpaired === 1 && resumed.signature === signature &&
        signature === "FAILED,BUDGET_EXHAUSTED,true,3," + (mode === "failures" ? 3 : 0),
      "R1 " + mode + " 强杀恢复与正常执行同一批触发保护，均无第四次子模型请求");
    }
  }, ws.cleanup);
}

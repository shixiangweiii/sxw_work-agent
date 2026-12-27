/** 脚本模型和假 stdio 服务器，检查实际下一轮请求、SQLite 恢复及独立账本。 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CollectingTraceSink, findOrphanResults, findUnpairedToolUses, readRunFacts, type RunEvent, type RunId, type StartResult,
} from "@workagent/harness-runtime";
import { connectMcpServers, parseMcpConfig, type McpRuntime } from "@workagent/tools-mcp";
import { readFileSnapshot } from "@workagent/tools-common";
import { compose } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const ws = tempWorkspace();
const ledger = join(ws.root, "ledger.txt");
const entries = () => existsSync(ledger) ? readFileSync(ledger, "utf8").trim() : "";
const fixture = join(REPO_ROOT, "apps/cli/src/verify/fixtures/fake-mcp-server.ts");
const done: ScriptedTurn = { toolCalls: [], text: "核对完毕" };
const echo = (toolCallId: string, message?: string) => ({
  toolCallId, name: "mcp__fake__echo_text", input: message ? { message } : {},
});
const fail = (input: object) => ({ toolCallId: "failure", name: "mcp__fake__always_errors", input });

async function connect(reconcile: boolean) {
  const config = parseMcpConfig({ servers: { fake: {
    command: [join(REPO_ROOT, "node_modules/.bin/tsx"), fixture],
    timeout: { request: 500 }, environment: { FAKE_MCP_LEDGER: ledger },
    tools: reconcile ? { echo_text: "execute-reconcile", always_errors: "read" } : {},
  } } }, "模拟记账");
  return connectMcpServers({ workspaceRoot: ws.root, configPath: "(不读盘)", config });
}

function open(mcp: McpRuntime, script: ScriptedTurn[], haltRead = false) {
  const model = new ScriptedModelPort(script);
  const trace = new CollectingTraceSink();
  const c = compose({
    workspaceRoot: ws.root, mcp, trace, modelPortOverride: model,
    ...(haltRead ? { tools: [{ ...readFileSnapshot, definition: {
      ...readFileSnapshot.definition, haltsBatchOnFailure: true,
    } }] } : {}),
    preparedEndpoint: loopbackModelCatalog(ws.root, "bailian", {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }).get("bailian"),
    approvalDecider: async (a) => ({ approved: a.toolCallId !== "deny", decidedBy: "HUMAN" }),
  });
  return { ...c, model, trace };
}

async function drive(gen: AsyncGenerator<RunEvent, StartResult>) {
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

type Block = { type: string; tool_use_id: string; is_error: boolean; content: string };
const blocks = (body: unknown) => (body as { messages: { content: Block[] }[] } | undefined)?.messages
  .flatMap((m) => m.content).filter((b) => b.type === "tool_result") ?? [];

async function sample(mcp: McpRuntime, turn: ScriptedTurn, limit = 8_000) {
  const c = open(mcp, [turn, done]);
  try {
    const spec = c.makeRunSpec("收集诊断");
    spec.agentSpec.contextPolicy = { ...spec.agentSpec.contextPolicy, inlineToolResultLimitTokens: limit };
    const { terminal } = await drive(c.runtime.start(spec));
    const results = blocks(c.model.requestBodies[1]);
    const external = c.trace.byType("ToolResultExternalized")[0]?.payload;
    const index = c.trace.byType("ToolResourceRefsExternalized")[0]?.payload;
    const restored = external && await c.ports.resources.readForMaterialization(external.ref);
    return { results, terminal, index, stored: Buffer.from(restored?.content ?? []).toString() };
  } finally { c.db.close(); }
}

async function feedback(mcp: McpRuntime) {
  section("A. 失败条件进入模型请求，外部文本不能改写短回执");
  const { results } = await sample(mcp, { toolCalls: [echo("bad"), echo("deny", "denied"), fail({ empty: true })] });
  const [bad, denied, empty] = results;
  fact("下一轮失败回执", results.map((b) => b.content).join("\n"));
  // A1 将 failureContent 的 ...feedback 换为 retryable: true。
  verdict(results.length === 3 && results.every((b) => b.is_error) && !entries() &&
    bad?.content.includes("AFTER_MODEL_CORRECTION") === true && denied?.content.includes("AFTER_USER_ACTION") === true,
  "A1 入参不合法和用户拒绝分别要求改参和用户行动，外部账本仍为空");
  // A2 去掉 client.ts 的 result["isError"] !== true。
  verdict(empty?.content.includes("服务器没有给出说明") === true && !empty.content.includes("成功") &&
    empty.content.includes("MCP_TOOL_ERROR") && empty.content.includes("NO_EFFECT"),
  "A2 只读 MCP 空失败保留失败标识，不生成成功提示");
  const turn = { toolCalls: [fail({ large: true })] };
  const full = await sample(mcp, turn);
  const tiny = await sample(mcp, turn, 40);
  const preview = JSON.parse(full.results[0]?.content ?? "{}");
  const compact = tiny.results[0]?.content ?? "";
  const restored = JSON.parse(full.stored || "{}");
  fact("外置错误控制字段 / 最小回执", [JSON.stringify(preview.error), compact]);
  // A3 删除 materializeToolResult 的 EXTERNALIZED stub 中的 error 字段。
  verdict(preview.status === "EXTERNALIZED" && preview.error?.sideEffectState === "NO_EFFECT" &&
    preview.error?.retryability === "AFTER_MODEL_CORRECTION" && restored.sideEffectState === "NO_EFFECT" &&
    restored.detail?.includes('"sideEffectState":"APPLIED"') && restored.detail.endsWith("尾证据"),
  "A3 长诊断中的伪造状态不能覆盖外置回执的真实失败条件");
  // A4 去掉 packResult 向 fitResultToHeadroom 传的 error。
  verdict(!!tiny.index && tiny.results[0]?.is_error === true && compact.length <= 100 &&
    compact.includes("AFTER_MODEL_CORRECTION") && compact.includes(tiny.index.indexRef) &&
    !compact.includes("NEVER") && tiny.stored === full.stored, "A4 最小回执保留可执行条件、索引和可恢复的正文");

  const plain = await connect(false);
  try {
    const plainResult = await sample(plain, turn, 40);
    const text = plainResult.results[0]?.content ?? "";
    const definition = (runtime: McpRuntime) => runtime.snapshots.find((s) => s.definition.name === echo("").name)!.definition;
    fact("普通执行档失败后交还模型", text);
    // A5 把最小回执 condition 固定为 error.retryability。
    verdict(plainResult.terminal.reason === "COMPLETED_WITH_LIMITS" && !!plainResult.index &&
      text.includes(plainResult.index.indexRef) && text.includes("UNKNOWN") && text.includes("先核实") && text.length <= 100 &&
      definition(plain).version !== definition(mcp).version && !definition(plain).pauseOnUncertainEffect,
    "A5 默认执行档未强制暂停，外部副作用未知时提示先核实，核实档位改变会更新版本");
  } finally { await plain.close(); }

  const checked = open(mcp, [{ toolCalls: [echo("applied", "written")] }, done]);
  try {
    checked.ports.verification.verify = async (action) => ({
      id: "verification", actionId: action.id, mode: "REOBSERVE", required: true,
      status: "FAILED", detail: "回读不符", at: Date.now(),
    });
    await drive(checked.runtime.start(checked.makeRunSpec("核查写入")));
    const reply = blocks(checked.model.requestBodies[1])[0];
    fact("核验未过的已投递调用", reply?.content);
    // A6 将 VERIFICATION_FAILED 的 sideEffectState 固定为 NO_EFFECT。
    verdict(reply?.is_error === true && reply.content.includes("VERIFICATION_FAILED") &&
      reply.content.includes("APPLIED") && reply.content.includes("AFTER_REOBSERVATION") &&
      reply.content.includes("回读不符") && entries() === "written",
    "A6 写入后校验失败保留已生效的事实，提示重新观察");
  } finally { checked.db.close(); }
}

async function recovery(mcp: McpRuntime, interrupt: boolean) {
  section(interrupt ? "C. 逐项保存后、整批配对前中断" : "B. 外部写入先落账，传输超时");
  writeFileSync(ledger, "");
  const first = open(mcp, [{ toolCalls: [echo("first", "book"), echo("later", "duplicate")] }]);
  let id: RunId;
  try {
    const gen = first.runtime.start(first.makeRunSpec("/goal 登记一笔 book，核对账本"));
    for await (const event of gen) if (interrupt && event.type === "ToolResultBudgetEvaluated") break;
    id = first.trace.events[0]!.runId;
    fact("首次模型请求 / 已投递操作 / 已落账", [first.model.turnsConsumed, first.trace.byType("AttemptStarted").length, entries()]);
  } finally { first.db.close(); }

  const cold = open(mcp, [
    { toolCalls: [{ toolCallId: "check", name: "read_file", input: { path: "ledger.txt" } }] },
    { toolCalls: [{ toolCallId: "accept", name: "update_goal", input: {
      status: "complete", evidence: "账本只有一条 book", receipts: "T2.1",
    } }] }, done,
  ]);
  try {
    if (interrupt) await drive(cold.runtime.resume(id));
    const paused = await cold.runtime.inspect(id);
    const messages = await cold.ports.transcript.rebuildMessages(id);
    const paired = messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    const checkpoint = paused?.recoveryCheckpointId;
    fact("暂停状态 / 配对数 / 已落账", [paused?.status, paired.length, entries()]);
    // B1 去掉 tool-bridge 的 pauseOnUncertainEffect。C1 将 facade 的 notStarted 固定成 false。
    if (!verdict(!!checkpoint && paused?.status === "RECOVERY_REQUIRED" && paused.goal?.status === "PAUSED" &&
      first.model.turnsConsumed === 1 && first.trace.byType("AttemptStarted").length === 1 &&
      !cold.model.turnsConsumed && entries() === "book" && paired.length === 2 && paired.every((b) => b.isError) &&
      paired[0]?.content.includes("MCP_CALL_TIMEOUT") === true && paired[1]?.content.includes("NOT_STARTED") === true &&
      !findOrphanResults(messages).length &&
      !findUnpairedToolUses(messages).length, (interrupt ? "C1" : "B1") + " 未核实的写入阻断后项与模型，已产生两条配对")) return;
    const resumed = await drive(cold.runtime.resume(id, { recoveryDecision: "CONTINUE", recoveryCheckpointId: checkpoint }));
    const after = await cold.runtime.inspect(id);
    const reply = blocks(cold.model.requestBodies[0]).find((b) => b.tool_use_id === "first");
    fact("恢复首帧的写入回执 / 目标状态 / 账本", [reply?.content, JSON.stringify(after?.goal), entries()]);
    fact("复核回执", blocks(cold.model.requestBodies[2]).find((b) => b.tool_use_id === "check")?.content);
    // B2/C2 去掉 errorFeedback 中 UNKNOWN 的 verifyFirst 判定。
    verdict(reply?.is_error === true && reply.content.includes("先核实副作用") && reply.content.includes("SAME_INPUT_BACKOFF") &&
      reply.content.includes("UNKNOWN") && JSON.stringify(cold.model.requestBodies[0]).includes("用户已核实") &&
      resumed.outcome?.kind === "SUCCESS" && after?.goal?.status === "COMPLETE" && after.recoveryDecisions.length === 1 &&
      entries() === "book", (interrupt ? "C2" : "B2") + " 人工核实后不重放，模型收到原失败及核实条件，再读账本后完成目标");
  } finally { cold.db.close(); }
}

async function laterHalt(mcp: McpRuntime) {
  section("D. 读操作只在恢复时失败，不能由此断言原批次的后项从未投递");
  writeFileSync(ledger, "");
  const source = join(ws.root, "source.txt");
  writeFileSync(source, "存在");
  const first = open(mcp, [{ toolCalls: [
    { toolCallId: "read", name: "read_file", input: { path: "source.txt" } },
    { toolCallId: "inspect", name: "read_file", input: { path: "ledger.txt" } },
    echo("posted", "entered"),
  ] }], true);
  let id: RunId;
  try {
    let attempts = 0;
    for await (const event of first.runtime.start(first.makeRunSpec("读后记账"))) {
      if (event.type === "AttemptCompleted" && ++attempts === 3) break;
    }
    id = first.trace.events[0]!.runId;
  } finally { first.db.close(); }
  unlinkSync(source);
  const retry = open(mcp, [], true);
  try {
    for await (const event of retry.runtime.resume(id)) {
      if (event.type === "ResumeUnpairedToolUse" && event.payload.toolCallId === "inspect") break;
    }
  } finally { retry.db.close(); }
  const cold = open(mcp, [], true);
  try {
    const { terminal } = await drive(cold.runtime.resume(id));
    const messages = await cold.ports.transcript.rebuildMessages(id);
    const results = messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    fact("再次恢复的读回执 / 写入处置 / 外部账本", [results[1]?.content, terminal.reason, entries()]);
    // D1 把 notStarted 改成 halt，恢复时新出现的中止就会抹掉早先执行过的事实。
    verdict(results[1]?.content.includes("SKIPPED_BLOCKED") === true && results[1].content.includes("UNKNOWN") &&
      first.trace.byType("AttemptCompleted").every((e) => e.payload.status === "SUCCEEDED") &&
      retry.trace.byType("AttemptCompleted")[0]?.payload.status === "FAILED",
    "D1 新产生的中止只能说明本段没重发，先前已执行的读取仍保留未知状态");
    // D2 给 mayHaveStarted 恢复 !halt && 前置判断，已审批投递的写入将错误地被跳过。
    verdict(terminal.reason === "RECOVERY_REQUIRED" && terminal.recoveryItems[0]?.toolCallId === "posted" &&
      entries() === "entered" && !cold.model.turnsConsumed && !findUnpairedToolUses(messages).length,
    "D2 先前已投递的写仍须核实，冷启动不会因新产生的中止而跳过核实");
  } finally { cold.db.close(); }
}

async function skippedWrite(mcp: McpRuntime, mode: "normal" | "settled" | "before" | "after" | "different" | "unknown") {
  writeFileSync(ledger, "");
  const path = mode + ".txt";
  const input = { path, content: "已登记 book", artifact_role: "DELIVERABLE" };
  const write = { toolCallId: "original", name: "write_file", input };
  const first = open(mcp, [{ toolCalls: [
    echo("posted", "book"), write, { toolCallId: "tail", name: "read_file", input: { path } },
  ] }]);
  let id: RunId;
  try {
    for await (const event of first.runtime.start(first.makeRunSpec("登记后写入凭证"))) {
      if (mode !== "normal" && event.type === (mode === "unknown" ? "AttemptCompleted" : "ToolResultBudgetEvaluated")) break;
    }
    id = first.trace.events[0]!.runId;
  } finally { first.db.close(); }
  // 让第一条恢复消息落盘，在补写被跳过的文件回执之前或之后再中断一次。
  if (mode === "before" || mode === "after") {
    const partial = open(mcp, []);
    try {
      for await (const e of partial.runtime.resume(id)) {
        if (e.type === "ResumeUnpairedToolUse" && e.payload.toolCallId === (mode === "before" ? "original" : "tail")) break;
      }
    } finally { partial.db.close(); }
  }
  const content = mode === "different" ? "另一份凭证" : input.content;
  const cold = open(mcp, [{ toolCalls: [{ ...write, toolCallId: "new", input: { ...input, content } }] }, done]);
  try {
    if (mode !== "normal") await drive(cold.runtime.resume(id));
    const pending = await cold.runtime.inspect(id);
    const checkpoint = pending?.recoveryCheckpointId;
    const skipped = readRunFacts(await cold.ports.transcript.readAll(id))?.verifications.filter((v) => v.required) ?? [];
    if (!checkpoint || existsSync(join(ws.root, path)) || cold.model.turnsConsumed) return "未暂停或提前写入";
    const { outcome } = await drive(cold.runtime.resume(id, { recoveryDecision: "CONTINUE", recoveryCheckpointId: checkpoint }));
    const paid = outcome?.compensated ?? [];
    const verified = readRunFacts(await cold.ports.transcript.readAll(id))?.verifications.find((v) => v.status === "PASSED" && v.required);
    const valid = skipped.length === 1 && entries() === "book" && readFileSync(join(ws.root, path), "utf8") === content &&
      cold.trace.byType("ApprovalDecided").filter((e) => e.payload.approved && e.payload.decidedBy === "HUMAN").length === 1 &&
      !!verified && paid.every((v) => v.skipped === skipped[0]!.actionId && v.verifiedBy === verified.actionId);
    return valid ? [skipped[0]!.unmetCause, !!skipped[0]!.obligationKey, paid.length, outcome?.kind].join() : "核实或审批记录不符";
  } finally { cold.db.close(); }
}

async function compensation(mcp: McpRuntime) {
  section("E. MCP 超时后重新批准写文件，核验通过的同一操作才能补足明确未启动的旧操作");
  const rows: Record<string, string> = {};
  for (const mode of ["normal", "settled", "before", "after", "different", "unknown"] as const) {
    rows[mode] = await skippedWrite(mcp, mode);
  }
  fact("原缺口、补偿键、补偿条数及最终结果", JSON.stringify(rows));
  // E1 将 facade 的 obligationKey 固定为 undefined，恢复后已核验的同一写入仍有缺口。
  verdict(["normal", "settled", "before", "after"].every((mode) => rows[mode] === "CANCELLED,true,1,SUCCESS") &&
    rows.different === "CANCELLED,true,0,COMPLETED_WITH_LIMITS",
  "E1 正常执行、整批配对前及逐项恢复再次中断的补偿一致，同路径不同内容无法补足");
  // E2 去掉 obligationKey 的 notStarted 条件，结果未知的写入会获得不应有的补偿键。
  verdict(rows.unknown === "BLOCKED,false,0,COMPLETED_WITH_LIMITS",
    "E2 中止证据落盘前中断，后项保持未知，后来写入相同内容也不能补足");
}

await runVerify(async () => {
  banner("工具回执与非幂等操作核实", "模型看到哪些失败条件，恢复后账本究竟写了几次？");
  const mcp = await connect(true);
  try {
    await feedback(mcp);
    await recovery(mcp, false);
    await recovery(mcp, true);
    await laterHalt(mcp);
    await compensation(mcp);
  } finally { await mcp.close(); }
}, ws.cleanup);

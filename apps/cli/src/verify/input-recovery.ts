/** 本地模型在真实消息协议下拒绝整帧输入。逐次查看调度、计量、交接与 SQLite 重开后的请求。 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CollectingTraceSink, DEFAULT_BUDGETS, readRunFacts, type RunEvent, type RunId,
} from "@workagent/harness-runtime";
import { compose, DEFAULT_TOOLS } from "../compose.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import {
  banner, estimateFromBody, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict, type ScriptedTurn,
} from "./harness.js";

const ws = tempWorkspace();
const opened = new Set<ReturnType<typeof compose>>();
const problem = "核对输入预算";
const draft = "不可复制到新请求的历史推理".repeat(1_200);
const write = {
  reasoning: draft, text: "样本已选定",
  toolCalls: [{ name: "write_file", toolCallId: "save", input: {
    path: "result.txt", content: "原始依据", artifact_role: "DELIVERABLE",
  } }],
};
const inspect = (id: string) => ({ toolCalls: [{ name: "stat", toolCallId: id, input: { path: "result.txt" } }] });
const rejected = { toolCalls: [], throwError: { status: 400, message: "prompt is too long: 201000 tokens > 200000 maximum" } };
const done = { text: "核实完成", toolCalls: [] };

function open(name: string, script: ScriptedTurn[], count = estimateFromBody, choice: "deepseek" | "bailian" = "deepseek") {
  const workspaceRoot = join(ws.root, name);
  mkdirSync(workspaceRoot, { recursive: true });
  const trace = new CollectingTraceSink();
  const model = new ScriptedModelPort(script, count);
  const endpoint = loopbackModelCatalog(ws.root, choice, {
    bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
  }, { textOnly: true }).get(choice);
  const c = compose({
    workspaceRoot, preparedEndpoint: endpoint, trace, modelPortOverride: model,
    tools: DEFAULT_TOOLS.filter((t) => ["write_file", "stat"].includes(t.definition.name)),
    approvalDecider: async () => ({ approved: true }),
  });
  opened.add(c);
  const start = (limits: Partial<typeof DEFAULT_BUDGETS> = {}) => c.runtime.start({
    ...c.makeRunSpec(problem), budgets: { ...DEFAULT_BUDGETS, ...limits },
    budgetPolicy: { mode: "STANDARD", onExhausted: "ASK_USER", defaultExtraTurns: 1, guardFailures: true },
  });
  const run = async (limits?: Partial<typeof DEFAULT_BUDGETS>) => {
    for await (const _ of start(limits)) { /* 直到暂停或终止 */ }
    return trace.events[0]!.runId;
  };
  return {
    start, run, trace, model, workspaceRoot, runtime: c.runtime, protocol: c.ports.protocol,
    records: (id: RunId) => c.ports.transcript.readAll(id),
    close() { opened.delete(c); c.db.close(); },
  };
}

async function recovery() {
  section("A. 本地未越线，供应商提前拒绝");
  const a = open("checkpoint", [write, rejected, done]);
  const id = await a.run();
  const entries = await a.records(id);
  const final = readRunFacts(entries);
  const before = JSON.stringify(a.model.requestBodies[1]);
  const after = JSON.stringify(a.model.requestBodies[2] ?? {});
  const decision = a.trace.byType("ContextCompactionEvaluated")[0]?.payload;
  fact("策略 / 拒绝时计数 / 软限 / 恢复后计数", [decision?.strategy, decision?.inputTokens, decision?.softLimit,
    a.trace.byType("ContextFrameCompiled")[2]?.payload.totalTokens]);
  fact("模型请求 / 未确认用量 / 有效轮次 / 工具次数", [final?.budgetUsage.modelCalls,
    final?.budgetUsage.unconfirmedModelCalls, final?.turnCount, final?.budgetUsage.toolCalls]);
  // 注入 A1：compile.ts 的 urgent 移除 rejected 判断，只有一轮历史时无法换段。
  verdict(decision?.reason === "PROVIDER_INPUT_LIMIT" && decision.strategy === "CHECKPOINT" &&
    decision.inputTokens < decision.softLimit && before.length > after.length && after.includes(problem) &&
    after.includes("样本已选定") && after.includes("恢复索引") && !after.includes(draft) &&
    !after.includes('"tool_use"') && final?.finalOutcome?.kind === "SUCCESS" && final.budgetUsage.modelCalls === 3 &&
    final.budgetUsage.unconfirmedModelCalls === 1 && final.budgetUsage.billedInputTokens === 200 &&
    final.turnCount === 2 && final.budgetUsage.toolCalls === 1 && a.trace.byType("AttemptCompleted").length === 1 &&
    readFileSync(join(a.workspaceRoot, "result.txt"), "utf8") === "原始依据",
  "A1 软限内也可按完整配对换段，计入拒绝请求，不复制旧推理、不重写文件");
  a.close();

  const old = { toolCalls: [{ ...write.toolCalls[0]!, input: { ...write.toolCalls[0]!.input, content: "旧材料".repeat(5_000) } }] };
  const b = open("normal", [old, inspect("recent1"), inspect("recent2"), rejected, done], estimateFromBody, "bailian");
  await b.run();
  const body = JSON.stringify(b.model.requestBodies.at(-1));
  const completion = b.trace.byType("ContextCompactionCompleted")[0]?.payload;
  fact("普通路径 / 移出回执 / 节省量", [completion?.strategy, completion?.removedToolResults, completion?.freedTokens]);
  // 注入 A2：compile.ts 收紧目标的 Math.floor(rejected / 2) 改为 Infinity。
  verdict(completion?.strategy === "COMPACT" && completion.removedToolResults === 1 &&
    b.model.turnsConsumed === 5 && body.includes("recent1") && body.includes("recent2") && !body.includes("旧材料".repeat(100)),
  "A2 不含推理的普通路径收紧本次目标，移出旧调用并保留最近两轮");
  b.close();

  const c = open("constant", [write, rejected, done], () => 5_000);
  const noGain = await c.records(await c.run());
  const result = readRunFacts(noGain);
  fact("等大候选 / 交接索引", [c.trace.byType("ContextCompactionCompleted")[0]?.payload.reason, result?.contextStopIndexRef]);
  // 注入 A3：run-loop.ts 删除派发前 EXHAUSTED 的终止判断。
  verdict(c.model.turnsConsumed === 2 && !!result?.contextStopIndexRef && !noGain.some((e) => e.kind === "COMPACT_BOUNDARY") &&
    result.finalOutcome?.kind === "CONTEXT_EXHAUSTED" && c.trace.byType("ContextCompactionCompleted")[0]?.payload.status === "NO_GAIN",
  "A3 没有实际收益不提交边界，不重发，原回执仍有交接索引");
  c.close();

  const d = open("twice", [write, rejected, { ...inspect("after"), reasoning: draft }, rejected, done]);
  const twice = readRunFacts(await d.records(await d.run()));
  fact("已换段后再次超窗 / 有效轮次 / 请求数", [twice?.finalOutcome?.kind, twice?.turnCount, twice?.budgetUsage.modelCalls]);
  // 注入 A4：run-loop.ts 的 eligible 去掉 !inputRecovery，恢复后新工具轮会再获一次额度。
  verdict(d.trace.byType("ContextCompactionEvaluated").length === 1 && d.model.turnsConsumed === 4 &&
    twice?.turnCount === 2 && twice.finalOutcome?.kind === "CONTEXT_EXHAUSTED" && !!twice.contextStopIndexRef,
  "A4 同一 Run 即使又完成一轮工具也不能重复领取输入超窗恢复");
  d.close();
}

async function classification() {
  section("B. 形状适配器和已开始的流");
  const c = open("errors", [write, { ...rejected, throwError: { status: 413, message: "request body too large" } }, done]);
  await c.run();
  const errors = [
    { status: 400, message: "context settings: invalid length" },
    { status: 400, message: "max_tokens exceeds the allowed output length" },
    { status: 400, message: "tool name too long" },
    { status: 400, message: "tool input too long" },
    { status: 413, message: "input too long: 12000000 bytes" },
    { status: 413, message: "request body too large" },
    { status: 400, message: "context too long" },
    { status: 413, message: "rejected", error: { error: { message: "prompt is too long" } } },
    { status: 400, message: "输入长度超过模型上下文限制" },
    { status: 400, message: "This model's maximum context length is 900 tokens. However, you requested 1000 tokens." },
  ].map((e) => c.protocol.classifyError(e).code);
  fact("错误分类 / 普通 413 总请求数", [errors.join("、"), c.model.turnsConsumed]);
  // 注入 B1：protocol.ts 去掉 status === 413，体积拒绝就会同参重发。
  verdict(errors.slice(0, 4).every((e) => e === "MODEL_BAD_REQUEST") &&
    errors.slice(4, 6).every((e) => e === "MODEL_BODY_TOO_LARGE") && errors.slice(6).every((e) => e === "MODEL_CONTEXT_TOO_LONG") &&
    c.model.turnsConsumed === 2 && c.trace.byType("ContextCompactionEvaluated").length === 0,
  "B1 参数长度、输出超限、请求体过大不触发输入重试，明确的上下文拒绝才进入恢复");
  c.close();

  const stream = open("stream", [write, rejected, done]);
  const invoke = stream.model.invoke.bind(stream.model);
  stream.model.invoke = async function* (...args) {
    if (stream.model.turnsConsumed === 1) yield { type: "text_delta", text: "未完成" };
    return yield* invoke(...args);
  };
  const entries = await stream.records(await stream.run());
  fact("流中报错 / 压缩次数", [stream.model.turnsConsumed, stream.trace.byType("ContextCompactionEvaluated").length]);
  // 注入 B2：eligible 去掉 modelAttempt.phase === "DISPATCHED" 的判断。
  verdict(stream.model.turnsConsumed === 2 && !entries.some((e) => e.kind === "COMPACT_BOUNDARY") &&
    readRunFacts(entries)?.finalOutcome?.kind === "CONTEXT_EXHAUSTED",
  "B2 已见流事件的请求即使随后报同样的错误也不得自动重发");
  stream.close();

  const summary = open("summary", [write, rejected, done]);
  const id = await summary.run({ maxTurns: 1 });
  const checkpointId = summary.trace.byType("BudgetCheckpointSaved")[0]!.payload.checkpointId;
  for await (const _ of summary.runtime.resume(id, { budgetDecision: { checkpointId, decision: "SUMMARY" } })) { /* 仅总结 */ }
  const stop = readRunFacts(await summary.records(id));
  fact("仅总结时被拒 / 额外请求数", [stop?.inputRecovery?.phase, summary.model.turnsConsumed - 2]);
  // 注入 B3：eligible 去掉 !summaryOnly，终态会留下不可兑现的待恢复标记。
  verdict(stop?.inputRecovery?.phase === "EXHAUSTED" && stop.finalOutcome?.kind === "CONTEXT_EXHAUSTED" &&
    summary.model.turnsConsumed === 2 && !summary.trace.byType("ContextCompactionEvaluated").length,
  "B3 仅总结授权不因超窗获得第二次投递或待恢复标记");
  summary.close();
}

async function durability() {
  section("C. 同一任务跨段恢复");
  const a = open("budget", [write, rejected, done]);
  const id = await a.run({ maxModelCalls: 2 });
  const checkpoint = a.trace.byType("BudgetCheckpointSaved")[0]?.payload;
  const before = readRunFacts(await a.records(id));
  a.close();
  const b = open("budget", [done]);
  if (checkpoint) {
    for await (const _ of b.runtime.resume(id, {
      budgetDecision: { checkpointId: checkpoint.checkpointId, decision: "EXTEND", increments: { modelCalls: 2 } },
    })) { /* 直到结束 */ }
  }
  const after = readRunFacts(await b.records(id));
  fact("暂停前状态 / 追加后状态 / 调用总数", [before?.inputRecovery?.phase, after?.inputRecovery?.phase, after?.budgetUsage.modelCalls]);
  // 注入 C1：run-loop.ts 初始化 inputRecovery 时改为 undefined，追加后原帧会被重新发送。
  verdict(!!checkpoint && before?.inputRecovery?.phase === "PENDING" && before.budgetUsage.modelCalls === 2 &&
    after?.inputRecovery?.phase === "USED" && after.budgetUsage.modelCalls === 3 && after.finalOutcome?.kind === "SUCCESS" &&
    !!before.modelAttempt && after.modelAttempt?.retryOf === before.modelAttempt.invocationId &&
    b.trace.byType("ContextCompacted").length === 1 && !JSON.stringify(b.model.requestBodies).includes(draft),
  "C1 先扣调用数再遇预算暂停，追加后按同一任务待压缩状态继续");
  b.close();

  const crash = async (name: string, at: (e: RunEvent) => boolean) => {
    const first = open(name, [write, rejected, done]);
    for await (const e of first.start()) if (at(e)) break;
    const runId = first.trace.events[0]!.runId;
    const prior = readRunFacts(await first.records(runId));
    first.close();
    const next = open(name, [done]);
    if (!prior?.finalOutcome) for await (const _ of next.runtime.resume(runId)) { /* SQLite 重开 */ }
    const entries = await next.records(runId);
    const saved = readRunFacts(entries);
    const calls = next.model.turnsConsumed;
    const boundaries = entries.filter((e) => e.kind === "COMPACT_BOUNDARY").length;
    next.close();
    fact("断点 / 重启后请求 / 累计边界 / 终态", [prior?.inputRecovery?.phase, calls, boundaries, saved?.finalOutcome?.kind]);
    return { prior, calls, boundaries, saved };
  };
  const error = await crash("error", (e) => e.type === "RuntimeErrorOccurred");
  const compact = await crash("prepared", (e) => e.type === "ContextCompacted");
  // 注入 C2：run-loop.ts 的 PREPARED 写回 PENDING，重开后会尝试在已换段的空历史上再压缩。
  verdict(error.prior?.inputRecovery?.phase === "PENDING" && compact.prior?.inputRecovery?.phase === "PREPARED" &&
    [error, compact].every((x) => x.calls === 1 && x.boundaries === 1 && x.saved?.finalOutcome?.kind === "SUCCESS" &&
      x.saved.budgetUsage.modelCalls === 3 && x.saved.budgetUsage.toolCalls === 1),
  "C2 拒绝事件、压缩边界后分别中止并重开，均只有一次有效换段和一次重发");
  const dispatched = await crash("dispatched", (e) => e.type === "ModelStreamDelta" && e.payload.text === done.text);
  // 注入 C3：去掉 run-loop.ts 入口处对 DISPATCHED 的恢复保护。
  verdict(dispatched.prior?.inputRecovery?.phase === "DISPATCHED" && dispatched.calls === 0 &&
    dispatched.saved?.budgetUsage.modelCalls === 3 && dispatched.saved.finalOutcome?.kind === "CONTEXT_EXHAUSTED" &&
    !!dispatched.saved.finalOutcome.summary?.includes("未确认完整回复和用量"),
  "C3 重发途中退出保留已扣用量，重开后不再投递未确认的请求");

  const changed = open("interjection", [write, rejected, done]);
  for await (const event of changed.start()) {
    if (event.type === "RuntimeErrorOccurred") changed.runtime.interject(event.runId, "用户新指示".repeat(5_000));
  }
  const count = changed.trace.byType("ContextCompactionCompleted")[0]?.payload;
  const records = await changed.records(changed.trace.events[0]!.runId);
  fact("原拒绝帧 / 加入插话 / 候选", [readRunFacts(records)?.inputRecovery?.rejectedTokens, count?.beforeTokens,
    count?.candidateCount?.tokens]);
  // 注入 C4：compile.ts 的无收益判断去掉与 rejected 的比较，将错误提交比拒绝帧更大的边界。
  verdict(count?.status === "NO_GAIN" && !!count.candidateCount && count.beforeTokens > count.candidateCount.tokens &&
    !records.some((entry) => entry.kind === "COMPACT_BOUNDARY") && changed.model.turnsConsumed === 2,
  "C4 插话后即使相对新帧有收益，超过原拒绝量也不得替换历史和重发");
  changed.close();

  // 只剥离可丢推理，没有整条协议组需要移出。重发成功拿到第二批工具，随即暂停。
  const strip = open("strip", [write, rejected, inspect("follow")], estimateFromBody, "bailian");
  const key = await strip.run({ maxTurns: 2 });
  const budget = strip.trace.byType("BudgetCheckpointSaved")[0]?.payload;
  const reduced = strip.trace.byType("ContextCompactionCompleted")[0]?.payload;
  const retry = JSON.stringify(strip.model.requestBodies[2] ?? {});
  strip.close();
  const reopened = open("strip", [done], estimateFromBody, "bailian");
  if (budget) {
    for await (const _ of reopened.runtime.resume(key, {
      budgetDecision: { checkpointId: budget.checkpointId, decision: "EXTEND", increments: { turns: 2 } },
    })) { /* 按已提交的可见消息续跑 */ }
  }
  const log = await reopened.records(key);
  const body = JSON.stringify(reopened.model.requestBodies[0] ?? {});
  const saved = readRunFacts(log);
  fact("仅去推理后暂停 / 重发与恢复后仍含旧推理 / 累计工具次数",
    [!!budget, retry.includes(draft), body.includes(draft), saved?.budgetUsage.toolCalls]);
  // 注入 C5：run-loop.ts 将持久化保留集的条件退回到只有 compactSummary。
  verdict(!!budget && reduced?.status === "APPLIED" && reduced.removedMessages === 0 &&
    !reduced.recoveryIndexCreated && log.some((e) => e.message?.content.some((c) => c.type === "reasoning" && c.text === draft)) &&
    !retry.includes(draft) && !body.includes(draft) && ["样本已选定", "save", "follow"].every((s) => body.includes(s)) &&
    saved?.finalOutcome?.kind === "SUCCESS" && saved.budgetUsage.modelCalls === 4 && saved.budgetUsage.toolCalls === 2,
  "C5 仅剥离推理的恢复保留原审计历史，重开后仍有两批工具与阶段正文，不重新送入旧推理");
  reopened.close();
}

await runVerify(async () => {
  banner("输入超窗", "端点拒绝时是否仅在明确、安全、有收益的条件下重建一次？");
  await recovery();
  await classification();
  await durability();
}, () => {
  for (const c of opened) c.db.close();
  ws.cleanup();
});

/** 固定本地替身。检查换段前后真正的请求、可读回的证据，以及无法换段时的停止。 */
import { resolve } from "node:path";
import {
  asId, CollectingTraceSink, compactMessages, compileFrame, DEFAULT_CONTEXT_POLICY, loadProfileFromFile, readRunFacts,
  type CompileDeps, type ContextMessage, type RunId,
} from "@workagent/harness-runtime";
import { createAnthropicProtocol } from "@workagent/shape-anthropic-messages";
import { openDb, SqliteResourceStore } from "@workagent/store-sqlite";
import { listDirSnapshot } from "@workagent/tools-common";
import { compose } from "../compose.js";
import { solidPng } from "./fixtures/fake-gui-driver.js";
import { verifyContextBoundaryFailure } from "./context-boundary-failure.js";
import { REPO_ROOT } from "../paths.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict } from "./harness.js";

const ws = tempWorkspace();
const profile = loadProfileFromFile(resolve(REPO_ROOT, "adapters/endpoint-profiles/deepseek-anthropic-flash.json"));
const policy = { ...DEFAULT_CONTEXT_POLICY, softInputLimitTokens: 4_000, compactTargetTokens: 2_000 };
const db = openDb({ path: ":memory:" });
const resources = new SqliteResourceStore(db);
const protocol = createAnthropicProtocol({ profile });
const deps: CompileDeps = {
  protocol, resources, policy, toolSnapshots: [], ids: { next: (prefix) => prefix }, fixedOverheadTokens: 0,
  timezone: "Asia/Shanghai", now: 0, timeFactAt: 0, runId: asId<RunId>("checkpoint"),
  systemPrompt: "检查点测试", executionPrivilege: "SANDBOXED",
  skillSnapshots: [{ name: "offline", description: "样例", digest: "test" }],
};

function history(): ContextMessage[] {
  const messages: ContextMessage[] = [{
    role: "user", turn: 0, origin: "USER", content: [{ type: "text", text: "原始目标" }],
  }];
  for (let turn = 1; turn <= 5; turn++) {
    const ids = turn === 2 ? ["2a", "2b"] : [String(turn)];
    const model: ContextMessage = {
      role: "assistant", turn, origin: "MODEL",
      content: [{ type: "reasoning", text: "PROTECTED_DRAFT".repeat(160), signature: "sig_" + turn }],
    };
    if (turn === 2) model.content.push({ type: "text", text: "阶段记录，仍需核实" });
    const tool: ContextMessage = { role: "user", origin: "TOOL", turn, content: [] };
    for (const toolCallId of ids) {
      model.content.push({ type: "tool_call", toolCallId, name: "read_file", input: {} });
      tool.content.push({
        type: "tool_result", toolCallId, isError: toolCallId === "2b", content: "结果" + toolCallId,
        ...(toolCallId === "2b" ? { deniedByHuman: true } : {}),
        ...(turn === 1 ? { skillActivation: { name: "offline", digest: "test", text: "样例指导" } } : {}),
        ...(turn === 3 ? { planCheckpoint: "核实下一步" } : {}),
      });
    }
    messages.push(model, tool);
  }
  messages.push({ role: "user", turn: 5, origin: "USER", content: [{ type: "text", text: "用户补充" }] });
  return messages;
}

async function rotation() {
  section("A. 原样推理、并行配对和旧证据");
  const messages = history();
  const before = JSON.stringify(messages);
  const o = await compileFrame(messages, { ...deps, pendingJobIds: ["active-job"] });
  const body = o.frame && JSON.stringify(protocol.buildRequest(o.frame).body);
  const indexRef = o.compactSummary?.recoveryIndexRefs?.[0];
  const index = indexRef && await resources.getTextPage(indexRef);
  const refs = index ? JSON.parse(index.content).entries as Array<{
    toolCallId: string; resultRef: string; deniedByHuman?: boolean;
  }> : [];
  const recovered = await Promise.all(refs.map(async (r) =>
    (await resources.getTextPage(r.resultRef))?.content === "结果" + r.toolCallId));
  fact("换段状态、回收、索引数、保留消息", [o.status, o.compactionApplied[0]?.freedTokens, refs.length, o.compactKept?.length]);
  // 注入 A1：checkpointEvidence 去掉 checkpointNote。
  verdict(!!body && o.status === "COMPACTED_READY" && JSON.stringify(messages) === before &&
    !/PROTECTED_DRAFT|sig_|"tool_use"|"tool_result"/.test(body) &&
    ["原始目标", "用户补充", "核实下一步", "样例指导", "阶段记录", "结果5", "active-job"].every((s) => body.includes(s)) &&
    o.frame!.items.some((i) => i.trust === "EXTERNAL_UNTRUSTED" &&
      i.content?.type === "text" && i.content.text.includes("结果5")),
  "A1 新请求不重放任何旧推理，保留用户、计划、技能、阶段正文和低信任观察");
  // 注入 A2：索引 entries 不记录 deniedByHuman。
  verdict(refs.length === 6 && recovered.every(Boolean) && refs.find((r) => r.toolCallId === "2b")?.deniedByHuman === true,
    "A2 同批多调用的全部结果可逐字读回，拒批仍可识别");

  const early = createAnthropicProtocol({ profile, countTokensFn: async (raw) =>
    JSON.stringify(raw).includes("简短正文记录") ? 3_500 : 3_300 });
  const first = await compileFrame(messages.slice(0, 3), { ...deps, protocol: early });
  const notice = first.pressure?.notice;
  const again = await compileFrame([...messages.slice(0, 3), ...(notice ? [notice] : [])], { ...deps, protocol: early });
  fact("带提醒前 / 后 / 再次编译", [3_300, first.count.tokens, again.count.tokens]);
  // 注入 A3：contextPressure 将 0.8 预警比例改为 0.9。
  verdict(first.pressure?.reason === "APPROACHING" && first.count.tokens === 3_500 &&
    !again.pressure && again.count.tokens === 3_500 && !!first.frame &&
    JSON.stringify(early.buildRequest(first.frame).body).includes("未核实假设"),
  "A3 提醒进入实际请求和计数，恢复同一段时不会重复附加");

  section("B. 不用换段掩盖坏配对，也不提交等大替代帧");
  const broken = await compileFrame(messages.slice(0, -2), deps);
  const constant = createAnthropicProtocol({ profile, countTokensFn: async () => 6_000 });
  const size = () => db.prepare("SELECT COUNT(*) AS n FROM resource_refs").get()!.n;
  const start = size();
  const stalled = await compileFrame(messages, { ...deps, protocol: constant });
  fact("缺回执 / 等大候选 / 引用数量", [broken.status, stalled.pressure?.reason, start, size()]);
  // 注入 B1：compileFrame 把无收益判断 >= 改为 >。
  verdict(broken.status === "PROTOCOL_INVALID" && stalled.pressure?.reason === "STALLED" &&
    !stalled.compactedMessages && size() === start && !!stalled.frame &&
    JSON.stringify(constant.buildRequest(stalled.frame).body).includes("sig_5"),
  "B1 孤立调用被拒，零收益保留原签名，清理未提交资源并提醒");

  const total = createAnthropicProtocol({
    profile: { ...profile, limits: { quotaBeforeContextLimit: false, maxContextTokens: 24_000 } },
    countTokensFn: async () => 10_000,
  });
  const retry = await compileFrame(messages.slice(0, 1), {
    ...deps, protocol: total, reservedOutputTokensOverride: 16_000,
  });
  fact("放大输出后的可用输入", retry.inputLimit);
  // 注入 B2：compileFrame 用默认 8192 替代本次 frame.reservedOutputTokens。
  verdict(retry.inputLimit === 8_000 && retry.status === "COMPACTION_INSUFFICIENT" && !retry.frame,
    "B2 放大输出预留时再次扣减总窗口，不向端点提交超限请求");
}

async function strictHistory() {
  section("C. 无换段能力时先提醒，超硬限保留进展，不允许追加绕过");
  const strict = structuredClone(profile);
  delete strict.context.historyRotation;
  const script = Array.from({ length: 60 }, (_, i) => ({
    reasoning: "PRIVATE_" + i, toolCalls: [{ toolCallId: "call_" + i, name: "list_dir", input: { path: ".", cursor: i } }],
  }));
  const model = new ScriptedModelPort(script, (body) =>
    10_000 + (body as { messages: Array<{ role: string }> }).messages.filter((m) => m.role === "assistant").length * 1_600);
  const trace = new CollectingTraceSink();
  const c = compose({
    workspaceRoot: ws.root, dbPath: ":memory:", endpoint: "deepseek", profileOverride: strict,
    modelPortOverride: model, contextPolicy: { ...DEFAULT_CONTEXT_POLICY, compactTargetTokens: 1 }, trace, tools: [listDirSnapshot],
    approvalDecider: async () => ({ approved: true }),
  });
  try {
    const spec = c.makeRunSpec("验证保守历史");
    spec.budgetPolicy = { ...spec.budgetPolicy, mode: "UNLIMITED", onExhausted: "ASK_USER" };
    for await (const event of c.runtime.start(spec)) {
      if (event.type === "LoopContinued" && model.turnsConsumed === 34) c.runtime.cancel(event.runId);
    }
    const id = trace.events[0]!.runId;
    const persisted = readRunFacts(await c.ports.transcript.readAll(id))?.consecutiveNoGain;
    for await (const _event of c.runtime.resume(id)) { /* 跨段继续按真实顺序审计 */ }
    const entries = await c.ports.transcript.readAll(id);
    const outcome = readRunFacts(entries)?.finalOutcome;
    const notices = trace.byType("ContextPressure");
    const hard = trace.byType("BudgetHardLimitReached").at(-1);
    fact("模型调用 / 提醒 / 终态 / 轴", [model.turnsConsumed, notices.length, outcome?.kind, hard?.payload.axis]);
    // 注入 C1：run-loop 去掉发送 ContextPressure 事件。
    verdict(notices.map((e) => e.payload.reason).join() === "STALLED,ESCALATED" &&
      notices.every((e) => e.payload.notifiedModel) &&
      JSON.stringify(model.requestBodies.at(-1)).includes("压缩没有释放") &&
      trace.byType("ContextCompacted").length === 0 && model.turnsConsumed === 57 &&
      hard?.payload.axis === "contextTokens" && hard.payload.used === 101_200 &&
      await c.ports.runs.getStatus(id) === "FAILED" && !trace.byType("BudgetCheckpointSaved").length,
    "C1 首次与升级各提醒一次，硬限前仍在正常调用，第 58 次推理被拦截");
    const decisions = trace.byType("ContextCompactionEvaluated");
    const completed = trace.byType("ContextCompactionCompleted");
    const constrained = trace.byType("ToolResultBudgetEvaluated").find((e) => e.payload.turn === 35);
    fact("越线决策 / 结果 / 取消前累计 / 恢复后上限", [decisions.length, completed.length, persisted, constrained?.payload.singleLimitTokens]);
    // 注入 C3：snapshotFacts 不保存 consecutiveNoGain，恢复后第 35 轮无法接着升级。
    verdict(decisions.length === 26 && completed.length === decisions.length && persisted === 2 &&
      constrained?.payload.singleLimitTokens === 1_024 && completed.every(({ payload: v }, i) =>
        v.turn === i + 33 && v.status === "SKIPPED" && v.reason === "PROTECTED_HISTORY" &&
        v.consecutiveNoGain === i + 1 && v.escalated === (i >= 2) && !v.recoveryIndexCreated &&
        decisions[i]?.payload.consecutiveNoGain === i && !decisions[i]?.payload.eligible),
    "C3 提醒限频不吞逐轮诊断，取消恢复后累计无收益并收紧工具回执");
    const ref = readRunFacts(entries)?.contextStopIndexRef;
    const tail = ref && await c.ports.resources?.getTextPage(ref);
    const restored = tail && !tail.truncated ? JSON.parse(tail.content).entries.length : 0;
    fact("未发生压缩时仍能读回的尾段索引条数", restored);
    // 注入 C2：finish 不拼接 contextProgress，或不提交 contextStopIndexRef。
    verdict(outcome?.kind === "CONTEXT_EXHAUSTED" && !!outcome.summary?.includes("list_dir") &&
      !!ref && outcome.summary.includes(ref) && restored === 57 && !outcome.summary.includes("PRIVATE_"), "C2 全程无正文仍有持久化的工具进展，不暴露推理");
  } finally { c.db.close(); }
}

async function capacityAndDiagnostics() {
  section("D. 默认大窗口临界值、长期纯工具进展、诊断分项");
  const trace = new CollectingTraceSink();
  const script = Array.from({ length: 14 }, (_, i) => ({
    reasoning: "PRIVATE_REASONING", toolCalls: [{ toolCallId: "step_" + i, name: "list_dir", input: { path: ".", cursor: i } }],
  }));
  const model = new ScriptedModelPort([...script, { text: "明确收尾", toolCalls: [] }], (body) => {
    const n = (body as { messages: Array<{ role: string }> }).messages.filter((m) => m.role === "assistant").length;
    if (!n) return 12_000;
    return n === 14 ? 500_000 : n === 13 ? 400_000 : n * 30_000;
  });
  const c = compose({
    workspaceRoot: ws.root, dbPath: ":memory:", endpoint: "deepseek", profileOverride: profile,
    modelPortOverride: model, trace, tools: [listDirSnapshot], approvalDecider: async () => ({ approved: true }),
  });
  try {
    const spec = c.makeRunSpec("核对容量");
    spec.budgetPolicy.mode = "UNLIMITED";
    for await (const _event of c.runtime.start(spec)) { /* 收完 Trace */ }
    const decisions = trace.byType("ContextCompactionEvaluated");
    const done = trace.byType("ContextCompactionCompleted");
    const alerts = trace.byType("ContextPressure");
    const frames = trace.byType("ContextFrameCompiled");
    const last = frames.at(-1)?.payload;
    const d = decisions[0]?.payload;
    const end = done[0]?.payload;
    fact("进度与容量提醒轮次", alerts.map((e) => [e.payload.turn, e.payload.reason]));
    fact("换段前 / 换段后 / 释放 / 原因", [d?.inputTokens, last?.totalTokens, end?.freedTokens, end?.reason]);
    // 注入 D1：把 500k 触发的 >= 改成 >，恰好到达阈值不换段。
    verdict(decisions.length === 1 && done.length === 1 && d?.inputTokens === 500_000 && d.turn === 15 &&
      d.eligible && d.strategy === "CHECKPOINT" && d.hardLimit === 900_000 && d.targetTokens === 200_000 &&
      end?.status === "APPLIED" && end.recoveryIndexCreated && end.removedToolResults === 14 &&
      end.freedTokens === 488_000 && end.targetReached && last?.totalTokens === end.afterTokens &&
      last.compacted && last.source === "REMOTE" && trace.byType("LoopTerminated")[0]?.payload.outcome.kind === "SUCCESS",
    "D1 默认策略在 500k 真换段，先写索引再提交事件，下一次请求减到 12k");
    // 注入 D2：needsProgress 的 12 改为 13，会漏掉第 13 帧的正文请求。
    verdict(alerts.map((e) => e.payload.reason).join() === "PROGRESS,APPROACHING" &&
      alerts[0]?.payload.turn === 13 && alerts[0].payload.progress?.includes("12 对工具调用") === true &&
      alerts[1]?.payload.used === 400_000 && JSON.stringify(model.requestBodies[12]).includes("调查摘要") &&
      model.turnsConsumed === 15, "D2 静默进展提醒独立于容量，未另发隐藏模型请求");
    // 注入 D3：contextComposition 将 MODEL_REASONING 项归到 assistant，分项即丢失。
    const comp = d?.composition;
    verdict(!!comp && comp.reasoning > 0 && comp.toolResults > 0 && comp.toolCalls > 0 &&
      comp.toolDefinitions > 0 && comp.system > 0 && comp.notices > 0 && comp.user > 0 &&
      last?.composition.reasoning === 0 && last.composition.toolResults === 0 &&
      !JSON.stringify([decisions, done, alerts, frames]).includes("PRIVATE_REASONING"),
    "D3 逐帧可区分推理、工具和固定内容，事件不含推理正文");
  } finally { c.db.close(); }
}

async function retryAndFallback() {
  section("E. 候选增大、退避和再次尝试");
  const messages = history();
  let now = 100;
  const timed = createAnthropicProtocol({ profile, countTokensFn: async (body) => {
    now += 5;
    return JSON.stringify(body).includes("从检查点继续") ? 7_000 : 6_000;
  } });
  const third = await compileFrame(messages, {
    ...deps, turn: 6, protocol: timed, clockNow: () => now, consecutiveNoGain: 2,
  });
  const completion = third.compaction?.completed;
  const next = await compileFrame(messages, {
    ...deps, turn: 7, protocol: timed, consecutiveNoGain: 3, retryTurn: completion?.retryAfterTurn,
  });
  const retry = await compileFrame(messages, {
    ...deps, turn: 9, consecutiveNoGain: 3, retryTurn: completion?.retryAfterTurn,
  });
  fact("计数 / 候选 / 耗时 / 下一轮 / 重试", [completion?.afterTokens, completion?.candidateCount?.tokens,
    completion?.durationMs, next.compaction?.completed.reason, retry.compaction?.completed.status]);
  // 注入 E1：compactionCompletion 无收益时仍把 candidateCount 当作 afterTokens。
  verdict(completion?.status === "NO_GAIN" && completion.candidateCount?.tokens === 7_000 &&
    completion.afterTokens === 6_000 && completion.freedTokens === 0 && completion.durationMs >= 5 &&
    completion.retryAfterTurn === 9 && next.compaction?.completed.reason === "BACKOFF" &&
    retry.compaction?.completed.status === "APPLIED" && retry.compaction.completed.consecutiveNoGain === 0,
  "E1 未采纳的候选不算收益，两轮退避后重新尝试，真正压缩后清零");

  const near = createAnthropicProtocol({ profile, countTokensFn: async (body) =>
    JSON.stringify(body).includes("简短正文记录") ? 4_001 : 3_999 });
  const skipped = await compileFrame(messages, { ...deps, protocol: near });
  fact("不带提醒和带提醒候选", [skipped.count.tokens, skipped.noticeCount?.tokens]);
  // 注入 E2：去掉提醒候选对软限的检查，出现未经评估的 4001 帧。
  verdict(!skipped.pressure?.notice && skipped.noticeCount?.tokens === 4_001 &&
    skipped.count.tokens === 3_999 && !skipped.compaction, "E2 提醒本身不能让输入悄悄越过整理阈值");

  const final = messages.findLast((m) => m.origin === "TOOL")!.content[0]!;
  if (final.type !== "tool_result") throw new Error("缺少末条回执");
  final.content = "Z".repeat(10_000);
  const over = createAnthropicProtocol({ profile, countTokensFn: async (body) => {
    const data = JSON.stringify(body);
    if (data.includes("sig_5")) return 510_000;
    return data.includes("Z".repeat(2_000)) ? 230_000 : 12_345;
  } });
  const shrunk = await compileFrame(messages, {
    ...deps, protocol: over,
    policy: { ...policy, softInputLimitTokens: 500_000, compactTargetTokens: 200_000, hardInputLimitTokens: 900_000 },
  });
  const candidates = shrunk.compaction?.completed.candidateCounts;
  fact("过大候选与收紧候选", candidates?.map((item) => item.tokens));
  // 注入 E3：去掉小摘要重计，候选停在 230k，达不到 200k 目标。
  verdict(candidates?.map((item) => item.tokens).join() === "230000,12345" &&
    shrunk.compaction?.completed.targetReached === true && shrunk.count.tokens === 12_345 &&
    !!shrunk.compactSummary?.recoveryIndexRefs?.length && !shrunk.compactSummary.checkpointObservations?.includes("Z".repeat(2_000)),
  "E3 目标约束已进入换段路径，首次候选仍超目标时缩短观察并复用同一索引");
}

async function oversizedHistory() {
  section("G. 大窗口真实长度，远端计数失败时仍可整理与取回");
  const messages: ContextMessage[] = [history()[0]!];
  const answer = (turn: number) => `证据-${turn} ` + "甲乙丙丁".repeat(3_500) + ` 结尾-${turn}`;
  for (let turn = 1; turn <= 100; turn++) {
    const toolCallId = "sample_" + turn;
    messages.push({
      origin: "MODEL", role: "assistant", turn, content: [
        { type: "reasoning", text: "private-sentinel", signature: "sig-" + turn },
        { type: "tool_call", toolCallId, name: "read_file", input: { path: "sample", start_line: turn } },
      ],
    }, {
      origin: "TOOL", role: "user", turn,
      content: [{ type: "tool_result", toolCallId, content: answer(turn), isError: false }],
    });
  }
  const limited = createAnthropicProtocol({ profile, countTokensFn: async () => { throw new Error("private-error"); } });
  const compiled = await compileFrame(messages, {
    ...deps, protocol: limited, turn: 101,
    policy: { ...policy, hardInputLimitTokens: 900_000, softInputLimitTokens: 500_000, compactTargetTokens: 200_000 },
  });
  const result = compiled.compaction?.completed;
  const ref = compiled.compactSummary?.recoveryIndexRefs?.[0];
  const index = ref && await resources.readForMaterialization(ref);
  const saved = index ? JSON.parse(Buffer.from(index.content).toString()).entries as Array<{
    resultRef: string; turn: number;
  }> : [];
  let matches = 0;
  for (const row of saved) {
    const raw = await resources.readForMaterialization(row.resultRef);
    if (raw && Buffer.from(raw.content).toString() === answer(row.turn)) matches++;
  }
  const wire = compiled.frame && JSON.stringify(limited.buildRequest(compiled.frame).body);
  fact("原帧 / 新帧 / 已逐字核验的回执", [result?.beforeTokens, result?.afterTokens, matches]);
  // 注入 G1：去掉本地计数对工具回执的计量，长度无法越过 500k。
  verdict(!!result && result.beforeTokens > 500_000 && result.afterTokens < 200_000 &&
    compiled.compaction?.evaluated.fallbackReason === "REMOTE_ERROR" &&
    result.candidateCount?.source === "LOCAL" && result.candidateCount.fallbackReason === "REMOTE_ERROR" &&
    result.targetReached && matches === 100 && !!wire && wire.includes("结尾-100") &&
    !wire.includes("private-sentinel") && !JSON.stringify(compiled.compaction).includes("private-error"),
  "G1 实际长度触发换段，回退有据可查，原始证据完整，内部推理和异常正文均不进入诊断");
}

async function checkpointRegressions() {
  section("H. 主动延后、二次换段、计数取消和输出扩限");
  const fixed = createAnthropicProtocol({ profile, countTokensFn: async () => 6_000 });
  const delayed = await compileFrame(history().slice(0, 3), { ...deps, protocol: fixed });
  const noGain = await compileFrame(history().slice(0, 1), {
    ...deps, protocol: createAnthropicProtocol({
      profile: { ...profile, context: { ...profile.context, reasoningBlockRule: "DROPPABLE" } },
      countTokensFn: async () => 6_000,
    }),
  });
  fact("暂缓和无收益时的提醒", [delayed.pressure?.reason, noGain.pressure?.reason]);
  // 注入 H1：把 attempted && !deferred 改为 attempted。
  verdict(delayed.compaction?.completed.reason === "TOO_FEW_TURNS" &&
    delayed.pressure?.reason === "APPROACHING" && noGain.pressure?.reason === "STALLED",
    "H1 暂缓换段不会误报停滞，可丢推理的端点首次无收益也会提醒");

  const aborter = new AbortController();
  const countRefs = () => db.prepare("SELECT COUNT(*) AS n FROM resource_refs").get()!.n;
  const before = countRefs();
  let counts = 0;
  const aborting = createAnthropicProtocol({ profile, countTokensFn: async () => {
    if (++counts === 2) aborter.abort();
    return 6_000;
  } });
  const aborted = await compileFrame(history(), { ...deps, protocol: aborting, signal: aborter.signal })
    .then(() => false, (error) => error === aborter.signal.reason);
  fact("候选帧计数取消前后的 Resource 数", [before, countRefs()]);
  // 注入 H2：将候选帧计数异常分支的 discardPreparedCompaction 参数改为空数组。
  verdict(aborted && counts === 2 && countRefs() === before, "H2 重计中取消，清理全部候选引用并透传取消");

  const messages = history();
  const result = messages.findLast((m) => m.origin === "TOOL")!.content[0]!;
  if (result.type !== "tool_result") throw new Error("缺少末条回执");
  result.content = "回执".repeat(3_000);
  const previous: ContextMessage = {
    origin: "RUNTIME", role: "user", turn: 0, content: [{ type: "text", text: "上段" }],
    checkpointNote: "旧摘要".repeat(2_000), checkpointObservations: "旧观察".repeat(2_000),
    recoveryIndexRefs: ["prior"],
  };
  const rotated = await compileFrame([previous, ...messages], {
    ...deps, summaryOnly: true, pendingAgentIds: [asId("child_pending")],
    pendingAgentGaps: [{ what: "待核验事项", why: "子任务未完成" }],
  });
  const observations = rotated.compactSummary?.checkpointObservations;
  const summary = JSON.stringify(rotated.compactSummary?.content);
  fact("换段后观察字符数", observations?.length);
  // 注入 H3：固定开销重新计入旧 checkpointEvidence。
  verdict(!!observations && observations.length > 900 && !observations.includes("resourceRefs") &&
    summary.includes("child_pending") && summary.includes("待核验事项") && !/agenttool|read_resource|原编号查询/.test(summary),
    "H3 旧观察不重复扣减，不展开索引元数据，仅总结时保留缺口且不建议调用工具");

  result.content = "\t".repeat(3_000);
  let measures = 0;
  const tight = await compileFrame(messages, {
    ...deps, consecutiveNoGain: 2, protocol: createAnthropicProtocol({ profile, countTokensFn: async () =>
      ++measures === 1 ? 6_000 : 3_000 }),
  });
  fact("收紧候选字符数 / 计数次数", [tight.compactSummary?.checkpointObservations?.length, measures]);
  // 注入 H4：删除 evidenceBudget > 1_200 判断，JSON 转义后超过 1500 字的候选会重计两次。
  verdict((tight.compactSummary?.checkpointObservations?.length ?? 0) > 1_500 && measures === 2,
    "H4 已使用最小证据预算时，跳过完全相同的重计");

  const exact = createAnthropicProtocol({
    profile: { ...profile, limits: { maxContextTokens: 17_000, quotaBeforeContextLimit: false },
      tokens: { ...profile.tokens, countTokensAccuracy: "EXACT" } },
    countTokensFn: async () => 2_500,
  });
  const limited = await compileFrame(history().slice(0, 1), {
    ...deps, protocol: exact, fixedOverheadTokens: 1_900, reservedOutputTokensOverride: 16_000,
  });
  fact("扩限后整理目标和不可压缩估算", [limited.compaction?.evaluated.targetTokens, limited.irreducibleTokens]);
  // 注入 H5：computeIrreducible 从 0 起算，缺少工具固定开销。
  verdict(limited.count.accuracy === "EXACT" && limited.compaction?.evaluated.targetTokens === 1_000 &&
    (limited.irreducibleTokens ?? 0) >= 1_900, "H5 扩限后的目标不超过输入上限，独立估算包含工具定义");

  const imageStore = new SqliteResourceStore(db);
  let imageReads = 0;
  const readImage = imageStore.readImageForModel.bind(imageStore);
  imageStore.readImageForModel = (ref) => { imageReads++; return readImage(ref); };
  const image = await imageStore.put({
    kind: "image", label: "计数夹具", mediaType: "image/png", content: solidPng(32, 32, 9),
    redactionDisposition: "IMAGE_NOT_REDACTED_SENT_TO_MODEL",
  });
  const withImage: ContextMessage[] = [
    history()[0]!,
    { turn: 1, role: "assistant", origin: "MODEL", content: [
      { type: "reasoning", text: "查看", signature: "sig" },
      { type: "tool_call", name: "capture", input: {}, toolCallId: "image" },
    ] },
    { turn: 1, role: "user", origin: "TOOL", content: [
      { type: "tool_result", isError: false, toolCallId: "image", content: "已截图", resourceRefs: [image] },
    ] },
  ];
  const warned = await compileFrame(withImage, {
    ...deps, resources: imageStore, protocol: createAnthropicProtocol({ profile, countTokensFn: async () => 3_500 }),
  });
  const eligible = [...withImage, ...history().slice(3, 7)];
  const compactProtocol = createAnthropicProtocol({
    profile: { ...profile, context: { ...profile.context, reasoningBlockRule: "DROPPABLE" } },
  });
  const compact = (liveImages = {}) => compactMessages(eligible, {
    protocol: compactProtocol, liveImages, targetTokens: 220, now: 0,
  }).dropped.length;
  const visible = compact(warned.frame?.liveImages);
  const hidden = compact();
  fact("提醒重计时读图次数 / 计图、未计图时移出消息数", [imageReads, visible, hidden]);
  // 注入 H6：删除 attachLiveImages 中 cache.set，提醒重计时读图两次。
  verdict(!!warned.noticeCount && imageReads === 1 && visible === 2 && hidden === 0,
    "H6 同次编译的两次计数只读图一次，压缩仅在图像仍可见时扣除图像成本");
}

await runVerify(async () => {
  banner("上下文接续", "受保护推理如何安全换段，何时必须停止？");
  await rotation();
  await strictHistory();
  await capacityAndDiagnostics();
  await retryAndFallback();
  await verifyContextBoundaryFailure();
  await oversizedHistory();
  await checkpointRegressions();
}, () => { db.close(); ws.cleanup(); });

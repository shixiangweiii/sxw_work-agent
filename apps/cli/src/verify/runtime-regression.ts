/** 用内存 SQLite、脚本化模型及 SDK 进程内 SSE 重放评审反例，全程不连接真实服务。 */
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCloudSandboxConfig } from "@workagent/tools-cloud-sandbox";
import { RunHistory } from "../../../workagent-service/src/run-history.js";
import { makeFakePool } from "./fixtures/fake-sandbox-pool.js";
import {
  CollectingTraceSink, DEFAULT_CONTEXT_POLICY, asId, findUnpairedToolUses, makeError, readRunFacts, settleOutcome,
  type ActionId, type ApprovalDecider, type ArtifactCheckFact, type DelegationBudget, type ResumableRunFacts,
  type RunEvent, type RunId, type StartResult,
  type ToolSnapshot, type VerificationResult,
} from "@workagent/harness-runtime";
import { fakeProfile } from "@workagent/testkit";
import { createAnthropicModelPort } from "@workagent/shape-anthropic-messages";
import { compose, DEFAULT_TOOLS, ResumeToolsetMismatchError, type ComposeOptions } from "../compose.js";
import { ScriptedModelPort, banner, fact, makeUsage, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";
import { solidPng } from "./fixtures/fake-gui-driver.js";

const ws = tempWorkspace();
const databases = new Set<ReturnType<typeof compose>["db"]>();
const done = { text: "收尾", toolCalls: [] };
const write = { name: "write_file", input: { path: "out.txt", content: "x" }, toolCallId: "write" };
const list = { name: "list_dir", input: { path: "." }, toolCallId: "list" };
const selected = (...names: string[]) => DEFAULT_TOOLS.filter((t) => names.includes(t.definition.name));
const profile = fakeProfile();
const cfg = {
  choice: "bailian" as const, baseUrl: "http://127.0.0.1:1", apiKey: "local-fixture", modelId: profile.modelId,
  profilePath: "", supportedModelIds: [profile.modelId],
};

function fixture(turns: ScriptedTurn[] = [done], options: Partial<ComposeOptions> = {}) {
  const model = new ScriptedModelPort(turns);
  const trace = new CollectingTraceSink();
  const c = compose({
    dbPath: ":memory:", workspaceRoot: ws.root, tools: selected("write_file", "list_dir"),
    preparedEndpoint: { cfg, contextPolicy: DEFAULT_CONTEXT_POLICY, profile, notices: [] },
    modelPortOverride: model, trace, approvalDecider: async () => ({ approved: false }),
    ...options,
  });
  databases.add(c.db);
  return { ...c, model, trace };
}

type Segment = AsyncGenerator<RunEvent, StartResult>;

async function drive(gen: Segment) {
  const events: RunEvent[] = [];
  let step = await gen.next();
  while (!step.done) {
    events.push(step.value);
    step = await gen.next();
  }
  return { ...step.value, events, id: events[0]!.runId };
}

async function stopAt(gen: Segment, type: RunEvent["type"]) {
  for await (const event of gen) if (event.type === type) return event.runId;
  throw new Error("未到达指定事件 " + type);
}

async function streams() {
  section("A01 · 使用真实 SDK，注入不同的 SSE 结束位置");
  const start = { type: "message_start", message: { usage: { input_tokens: 10 } } };
  const prefix = [start, { type: "content_block_start", index: 0, content_block: { type: "text" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "前缀" } }];
  const complete = (stop_reason: string) => [...prefix, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 7 } }, { type: "message_stop" }];
  const noStop = complete("end_turn").slice(0, -1);
  const partial = [start, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "list_dir" } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(list.input) } },
    { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "tool_use" } }];
  const original = globalThis.fetch;
  try {
    async function replay(events: Array<{ type: string; [key: string]: unknown }>, exact = false) {
      let requests = 0;
      globalThis.fetch = async () => new Response((requests++ ? complete("end_turn") : events).map((e) =>
        "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
      { headers: { "Content-Type": "text/event-stream" } });
      const local = fakeProfile({ tokens: exact
        ? { hasCountTokensEndpoint: true, countTokensAccuracy: "EXACT" } : { hasCountTokensEndpoint: false } });
      const port = createAnthropicModelPort({ ...cfg, profile: local });
      if (exact) port.countTokens = async () => 5_000;
      const c = fixture([], {
        preparedEndpoint: { cfg, contextPolicy: DEFAULT_CONTEXT_POLICY, profile: local, notices: [] },
        modelPortOverride: port,
      });
      const result = await drive(c.runtime.start(c.makeRunSpec("完整回复")));
      const usage = (await c.runtime.inspect(result.id))!.budgetUsage;
      return {
        kind: result.outcome?.kind, attempts: c.trace.byType("AttemptStarted").length,
        prefix: result.outcome?.summary?.includes("前缀") ?? false, gaps: result.outcome?.incompleteItems.length,
        input: usage.inputTokens, output: usage.outputTokens, unconfirmed: usage.unconfirmedModelCalls,
        drift: c.trace.byType("EndpointBehaviorDrift").length,
        recoveries: c.trace.byType("LoopContinued").filter((e) => e.payload.transition.reason === "OUTPUT_LIMIT_RECOVERY").length,
        requests,
      };
    }
    type Result = Awaited<ReturnType<typeof replay>>;
    const rejected = (r: Result) => r.kind === "FAILED" && r.attempts === 0;
    const toolEnd = (reason: string) => [...partial.slice(0, -1), ...complete(reason).slice(-2)];
    const broken = [await replay([]), await replay(prefix), await replay(noStop), await replay(partial)];
    fact("空流 / 文本 EOF / 缺停止 / 工具 EOF", broken.map((r) => r.kind));
    // 注入 A01a：client.ts 中将 incomplete 改为 false。
    verdict(broken.every(rejected) && broken[1]!.prefix, "A01a 未完整结束的流保留已见前缀，禁止成功及工具投递");

    const limited = await replay(complete("max_tokens"));
    const finished = await replay(complete("end_turn"));
    // 注入 A01b：run-loop.ts 的 replyTruncated 改为 false。
    verdict(limited.kind === "COMPLETED_WITH_LIMITS" && limited.gaps === 1 && finished.kind === "SUCCESS",
      "A01b 已有正文的输出截断记录缺口，完整回复正常结束");

    const noOutput = [...complete("end_turn").slice(0, -2),
      { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }];
    const noInput = [{ type: "message_start", message: {} }, ...complete("end_turn").slice(1)];
    const noOutputUsage = await replay(noOutput);
    const noInputUsage = await replay(noInput);
    fact("缺输出 / 缺输入 / 用量完整的未确认次数", [noOutputUsage.unconfirmed, noInputUsage.unconfirmed, finished.unconfirmed]);
    // A01f 去掉适配器对 usageIncomplete 的标记，缺失用量会被当作已确认的零值。
    verdict(noOutputUsage.kind === "SUCCESS" && noOutputUsage.unconfirmed === 1 && noOutputUsage.input === 10 &&
      noInputUsage.kind === "SUCCESS" && noInputUsage.unconfirmed === 1 && noInputUsage.output === 7 &&
      finished.unconfirmed === 0 && finished.input === 10 && finished.output === 7,
    "A01f 正文完整也可能缺失最终用量，保留已知字段，正常用量只计一次");

    const known = await replay(noOutput, true);
    const missing = await replay(noInput, true);
    fact("精确计数 5000，实际输入为 10 / 缺失时的漂移数", [known.drift, missing.drift]);
    // A01g 把输入漂移条件改为 !unknownUsage，仅缺输出用量就会绕过精确计数校验。
    verdict(rejected(known) && known.drift === 1 && known.unconfirmed === 1 &&
      missing.kind === "SUCCESS" && missing.drift === 0 && missing.unconfirmed === 1,
    "A01g 缺失输出时仍核对已知输入，缺失输入时不能用零值判定漂移");

    const empty = await replay([start, ...complete("end_turn").slice(-2)]);
    const abnormal = [];
    for (const reason of ["refusal", "pause_turn", "unrecognized"]) abnormal.push(await replay(complete(reason)));
    const paused = await replay(toolEnd("pause_turn"));
    const stopped = await replay(complete("stop_sequence"));
    verdict(rejected(empty) && abnormal.every((r) => rejected(r) && r.prefix) && rejected(paused) && stopped.kind === "SUCCESS",
      "A01c 传输闭合不能替代正文或完成原因，拒答和暂停保留原文，停止序列仍可正常收尾");

    const conflict = await replay(toolEnd("end_turn"));
    const cut = await replay(toolEnd("max_tokens"));
    const partialBatch = await replay([...partial.slice(0, -1),
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t2", name: "list_dir" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{" } },
      ...complete("max_tokens").slice(-2)]);
    const valid = await replay(toolEnd("tool_use"));
    fact("结束 / 闭合后截断 / 第二项截断 / 合法工具的投递次数", [conflict, cut, partialBatch, valid].map((r) => r.attempts));
    // A01d 删除 run-loop 的 max_tokens && !complete，已闭合的单项会被错误投递。
    verdict(rejected(conflict) && [cut, partialBatch].every((r) =>
      r.kind === "SUCCESS" && r.attempts === 0 && r.recoveries === 1 && r.requests === 2) &&
      valid.kind === "SUCCESS" && valid.attempts === 1, "A01d 截断工具批整批丢弃、扩限一次，只有 tool_use 投递工具");

    const misplaced = [start, ...complete("end_turn").slice(-2), ...prefix.slice(1), { type: "content_block_stop", index: 0 }];
    const invalidId = [start, { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "list_dir" } },
      ...toolEnd("tool_use").slice(2)];
    // 迟到的用量不含任何块，不能依靠块关闭检查拦截它。
    const lateUsage = [...complete("end_turn"), { type: "message_delta", usage: { output_tokens: 1 } }];
    const late = await replay(lateUsage);
    fact("结束时 / 结束后再次上报 / 实际计入", [finished.output, 1, late.output]);
    const malformed = [await replay(misplaced), late, await replay(invalidId),
      await replay([start, ...complete("end_turn")]),
      await replay([start, prefix[1]!, prefix[1]!, ...complete("end_turn").slice(2)])];
    // 去掉 stopped 检查，message_stop 之后追加用量仍会判成功。
    verdict(late.output === finished.output && malformed.every(rejected), "A01e 终止后的内容、缺少身份的工具及重复开始事件不能通过");

    const wrongUsage = [];
    for (const output_tokens of [-1, "broken", 0.5]) {
      wrongUsage.push(await replay([...partial.slice(0, -1),
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens } },
        { type: "message_stop" }]));
    }
    fact("负数、非数字、小数用量的预算和投递", JSON.stringify(wrongUsage));
    // 取消 usage 校验会让负值抵扣预算、NaN 序列化为 null，并继续投递工具。
    verdict(wrongUsage.every((r) => rejected(r) && r.input === 10 && r.output === 0),
      "A09d 非法用量不能污染累计预算，保留已知有效字段且不执行本批工具");
  } finally {
    globalThis.fetch = original;
  }
}

async function interrupts() {
  section("A11 · 计数、审计、流结束边界的取消与超时");
  const counting = fixture();
  let clock = 10_000;
  counting.ports.clock.now = () => clock;
  counting.ports.protocol.countTokens = async (frame, signal) => {
    clock += 250;
    counting.runtime.cancel(frame.runId);
    signal?.throwIfAborted();
    throw new Error("未传播取消信号");
  };
  const stopped = await drive(counting.runtime.start(counting.makeRunSpec("取消计数"))).catch((error) => {
    if (error?.name !== "AbortError") throw error;
    return undefined;
  });
  const entries = await counting.ports.transcript.readAll(counting.trace.events[0]!.runId);
  const elapsed = readRunFacts(entries)?.budgetUsage.activeWallClockMs;
  fact("计数中断后的终态 / 帧 / 请求数 / 活跃毫秒", [stopped?.outcome?.kind, counting.trace.byType("ContextFrameCompiled").length,
    counting.model.turnsConsumed, elapsed]);
  // A11a 去掉 compileFrame 的 catch 分流，取消结算丢失。finish 不刷新 activeNow 则活跃时长变成 0。
  verdict(stopped?.outcome?.kind === "CANCELLED" && !counting.model.turnsConsumed && elapsed === 250 &&
    !entries.some((e) => e.meta?.metaKind === "MODEL_PREPARED" || e.kind === "COMPACT_BOUNDARY"),
  "A11a 计数取消时保留取消结算，不提交编帧或压缩边界");

  const cancelled = fixture();
  cancelled.ports.model.invoke = async function* () {
    yield { type: "text_delta", text: "前缀" };
    throw new DOMException("aborted", "AbortError");
  };
  cancelled.ports.modelAudit.open = () => ({
    responseMetadata() {}, providerEvent() {}, providerFailure() {}, closeIncomplete() {},
    finish() { throw new Error("模拟审计尾写失败"); },
  });
  let id!: RunId;
  for await (const e of cancelled.runtime.start(cancelled.makeRunSpec("流式取消"))) {
    id = e.runId;
    if (e.type === "ModelStreamDelta") cancelled.runtime.cancel(id);
  }
  const snapshot = (await cancelled.runtime.inspect(id))!;
  const warnings = cancelled.trace.byType("ModelInvocationAuditFailed");
  fact("抛 AbortError 后的终态 / 审计失败", [snapshot.status, ...warnings.map((e) => e.payload.stage)]);
  // A11b 把 expired || interrupts.aborted 改回仅检查 expired，父请求取消会误入模型错误。
  verdict(snapshot.status === "CANCELLED" && snapshot.budgetUsage.modelCalls === 1 && warnings.length === 1 &&
    warnings[0]?.payload.stage === "END" && !cancelled.trace.byType("RuntimeErrorOccurred").length,
  "A11b 父模型抛取消异常不重试，同时保留尾写失败通知");

  for (const phase of ["count", "solo", "stream", "missing-usage"]) {
    let now = 10_000;
    let opened = 0;
    const duringCall = phase === "stream" || phase === "missing-usage";
    const c = fixture([{ toolCalls: [list] }, done], phase === "solo" ? {} : { tools: selected("list_dir", "agenttool") });
    c.ports.clock.now = () => now;
    const count = c.ports.protocol.countTokens.bind(c.ports.protocol);
    const invoke = c.ports.model.invoke.bind(c.ports.model);
    const open = c.ports.modelAudit.open.bind(c.ports.modelAudit);
    c.ports.modelAudit.open = (args) => { opened++; return open(args); };
    c.ports.protocol.countTokens = (frame, signal) => {
      if (!duringCall) now += 5_000;
      return count(frame, signal);
    };
    c.ports.model.invoke = async function* (request, signal, observer) {
      if (!c.model.turnsConsumed) now += 5_000;
      const result = yield* invoke(request, signal, observer);
      if (phase === "missing-usage" && c.model.turnsConsumed === 1) {
        result.usageIncomplete = { input: false, output: true };
        result.usage = makeUsage(100, 0);
      }
      return result;
    };
    const spec = c.makeRunSpec("墙钟触顶", { budgetOverrides: { activeWallClockMs: 5_000 } });
    spec.budgetPolicy.onExhausted = duringCall ? "ASK_USER" : "STOP";
    const r = await drive(c.runtime.start(spec));
    const before = (await c.runtime.inspect(r.id))!;
    const usage = before.budgetUsage;
    fact("触顶窗口 / 审计打开 / 模型 / 工具", [phase, opened, usage.modelCalls, usage.toolCalls]);
    // A11c 删除预占前 window.remainingMs 检查，solo 会打开空审计。去掉回复采纳条件中的 expired 会提交工具批次。
    const history = await c.ports.transcript.rebuildMessages(r.id);
    const safe = verdict(r.terminal.reason === (duringCall ? "BUDGET_REQUIRED" : "BUDGET_EXHAUSTED") &&
      !c.trace.byType("AttemptStarted").length &&
      !history.some((m) => m.origin === "MODEL") &&
      !usage.toolCalls && usage.modelCalls === Number(duringCall) && opened === usage.modelCalls,
    "A11c " + phase + " 预算耗尽后不派发新请求、不执行工具");
    if (!duringCall || !safe) continue;
    if (before.budget.checkpoint) await drive(c.runtime.resume(r.id, { budgetDecision: {
      checkpointId: before.budget.checkpoint.checkpointId, decision: "EXTEND", increments: { activeWallClockMs: 5_000 },
    } }));
    const after = (await c.runtime.inspect(r.id))!;
    const missing = phase === "missing-usage";
    fact("触顶时派发阶段 / 未确认 / 恢复关联原请求", [before.modelAttempt?.phase, usage.unconfirmedModelCalls, !!after.modelAttempt?.retryOf]);
    // A11e 流尾把 expired 强制视为 interrupted 会虚增未确认。移除阶段选择中的 expired 则缺用量时丢失 retryOf。
    verdict(before.modelAttempt?.phase === (missing ? "INTERRUPTED_UNKNOWN_USAGE" : "COMPLETED") &&
      usage.unconfirmedModelCalls === Number(missing) && usage.inputTokens === 100 && usage.outputTokens === (missing ? 0 : 20) &&
      after.status === "COMPLETED" && after.modelAttempt?.retryOf === (missing ? before.modelAttempt.invocationId : undefined) &&
      !c.trace.byType("AttemptStarted").length && c.model.turnsConsumed === 2,
    "A11e " + phase + " 墙钟阻止执行，按最终用量决定是否关联重试");
  }

  for (const issue of ["MODEL_STREAM_INCOMPLETE", "MODEL_INVALID_USAGE", "duplicate", "summary"] as const) {
    const summary = issue === "summary";
    const damaged = { text: "不应入账的残句", toolCalls: issue === "duplicate" ? [list, list] : [list] };
    const c = fixture([...(summary ? [{ toolCalls: [{ ...list, toolCallId: "first" }] }] : []), damaged, done]);
    const invoke = c.ports.model.invoke.bind(c.ports.model);
    c.ports.model.invoke = async function* (request, signal, observer) {
      const result = yield* invoke(request, signal, observer);
      if (issue === "MODEL_STREAM_INCOMPLETE" || issue === "MODEL_INVALID_USAGE") result.replyIssue = issue;
      return result;
    };
    const spec = c.makeRunSpec("取消与无效回复同时到达", { budgetOverrides: summary ? { turns: 1 } : {} });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    let events = c.runtime.start(spec);
    if (summary) {
      const first = await drive(events);
      const { checkpointId } = (await c.runtime.inspect(first.id))!.budget.checkpoint!;
      events = c.runtime.resume(first.id, { budgetDecision: { checkpointId, decision: "SUMMARY" } });
    }
    let run!: RunId;
    for await (const event of events) {
      run = event.runId;
      if (event.type === "ModelStreamDelta") c.runtime.cancel(run);
    }
    const stopped = (await c.runtime.inspect(run))!;
    const parts = (await c.ports.transcript.rebuildMessages(run)).flatMap((m) => m.content);
    const paired = parts.some((p) => (p.type === "tool_call" || p.type === "tool_result") && p.toolCallId === list.toolCallId);
    fact("取消冲突 / 状态 / 无效配对", [issue, stopped.status, paired]);
    // A11f 删除取消优先分支的 invalidReply，协议错误、重复 ID 或总结越权会覆盖用户取消。
    verdict(stopped.status === "CANCELLED" && !paired && !JSON.stringify(parts).includes(damaged.text) &&
      stopped.budgetUsage.modelCalls === 1 + Number(summary) && !c.trace.byType("RuntimeErrorOccurred").length &&
      c.trace.byType("AttemptStarted").length === Number(summary),
    "A11f " + issue + " 用户取消保留结算，不写无效调用和回执");
  }

  const partial = fixture([{ toolCalls: [list], interrupted: true }, done]);
  const first = await drive(partial.runtime.start(partial.makeRunSpec("中断后继续")));
  await drive(partial.runtime.resume(first.id));
  const turns = (await partial.ports.transcript.rebuildMessages(first.id)).filter((m) => m.origin === "MODEL").map((m) => m.turn);
  const usage = (await partial.runtime.inspect(first.id))!.budgetUsage;
  fact("保留取消配对后续跑的轮次 / 工具计数", [turns, usage.toolCalls]);
  // A11d 删除合成配对前的 state.turnCount 更新，恢复会再次使用第 1 轮。
  verdict(turns.join() === "1,2" && usage.turns === 2 && !usage.toolCalls && !partial.trace.byType("AttemptStarted").length,
    "A11d 取消后保留的工具配对独占一轮，不消耗工具次数");
}

/** 固定时钟，手持最后一笔预占。等待必须能被真实定时器或用户取消打断。 */
async function reservationGate() {
  section("A12 · 预占等待与释放");
  for (const mode of ["cancel", "deadline", "total", "build"]) {
    const c = fixture([done], { tools: selected("agenttool") });
    let now = 10_000;
    c.ports.clock.now = () => now;
    let pool!: DelegationBudget;
    const holder = asId<RunId>("run_holder");
    const delegation = c.ports.delegation!;
    const open = delegation.open.bind(delegation);
    delegation.open = async (input) => {
      const family = await open(input);
      pool = family.pool;
      if (!input.resume && mode !== "build") pool.reserve(holder, now);
      return family;
    };
    const spec = c.makeRunSpec("争用最后一次调用", { budgetOverrides: {
      modelCalls: 1, ...(mode === "total" ? { totalWallClockMs: 100 } : { activeWallClockMs: 100 }),
    } });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    if (mode === "build") {
      c.ports.protocol.buildRequest = () => { throw new Error("模拟请求构造失败"); };
      const failed = await drive(c.runtime.start(spec)).then(() => false, (e) => String(e).includes("模拟请求构造失败"));
      const next = pool.reserve(holder, now);
      fact("请求构造失败 / 后续预占结果", [failed, JSON.stringify(next)]);
      // A12a 删除 run-loop 的 finally 释放行，未送出的请求将占住最后一次额度。
      verdict(failed && Array.isArray(next) && !next.length && !c.model.turnsConsumed, "A12a 请求构造异常也归还预占");
      continue;
    }
    let fallback = false;
    const timer = setTimeout(() => { fallback = true; pool.release(holder); }, 1_500);
    try {
      let id!: RunId;
      for await (const event of c.runtime.start(spec)) {
        id = event.runId;
        if (mode === "cancel" && event.type === "ContextFrameCompiled") setImmediate(() => c.runtime.cancel(id));
      }
      const snap = (await c.runtime.inspect(id))!;
      fact("打断方式 / 等待兜底 / 状态 / 触顶轴", [mode, fallback, snap.status, snap.budget.checkpoint?.blocked]);
      if (mode === "total") {
        // 定时器已触发，墙钟仍停在起点。追加前再回拨，授权不能把新上限也算成已用。
        const checkpoint = snap.budget.checkpoint;
        now -= 500;
        if (checkpoint) await drive(c.runtime.resume(id, { budgetDecision: {
          checkpointId: checkpoint.checkpointId, decision: "EXTEND", increments: { totalWallClockMs: 5_000 },
        } }));
        const after = (await c.runtime.inspect(id))!;
        const decision = after.budget.decisions[0];
        const axis = (axes = snap.budget.axes) => axes.find((a) => a.axis === "totalWallClockMs");
        fact("总时长 暂停 / 授权前 / 授权后 / 新限额 / 续跑", [axis()?.used, axis(decision?.before)?.used,
          axis(decision?.after)?.used, axis(after.budget.axes)?.limit, after.status]);
        // A12c 删除 readBudgetState 中按检查点当期限额设置下限的一行，回读即丢失触顶轴。
        verdict(!fallback && checkpoint?.blocked.join() === "totalWallClockMs" && !snap.modelAttempt &&
          axis()?.used === 100 && !!decision && axis(decision.before)?.used === 100 && axis(decision.after)?.used === 100 &&
          axis(after.budget.axes)?.used === 100 && axis(after.budget.axes)?.limit === 5_100 &&
          after.status === "COMPLETED" && c.model.turnsConsumed === 1,
        "A12c 总墙钟触发后回读保留触顶量，回拨时追加只解除原上限");
        continue;
      }
      // A12b 删除 waitForRelease 的 abort 监听，必须等到兜底释放才会退出。
      verdict(!fallback && c.model.turnsConsumed === 0 && !snap.modelAttempt &&
        (mode === "cancel" ? snap.status === "CANCELLED" :
          snap.status === "BUDGET_REQUIRED" && snap.budget.checkpoint?.blocked.join() === "activeWallClockMs"),
      "A12b " + mode + " 可打断额度等待，不把预占写成调用次数硬限");
    } finally { clearTimeout(timer); }
  }
}

/** 真实 SQLite 已提交 DISPATCHED，但写回执交还主循环之前，墙钟耗尽或用户取消。 */
async function dispatchBoundary() {
  section("A13 · 派发登记与实际请求之间的中断");
  for (const mode of ["deadline", "cancel", "reject", "lost"] as const) {
    // 取消组先留一笔真实中断，检查未发出的第二次登记不会抹掉首笔挂账或重试归属。
    const retry = mode === "cancel";
    const c = fixture(retry ? [{ ...done, interrupted: true }, done] : [done], { tools: selected("agenttool") });
    let now = 10_000;
    c.ports.clock.now = () => now;
    const delegation = c.ports.delegation!;
    const open = delegation.open.bind(delegation);
    let pool!: DelegationBudget;
    delegation.open = async (input) => {
      const family = await open(input);
      pool = family.pool;
      return family;
    };
    const spec = c.makeRunSpec("登记后中断", { budgetOverrides: { modelCalls: retry ? 2 : 1, activeWallClockMs: 5_000 } });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    const prior = retry ? await drive(c.runtime.start(spec)) : undefined;
    const previous = prior && (await c.runtime.inspect(prior.id))!.modelAttempt;
    const transcript = c.ports.transcript;
    const append = transcript.append.bind(transcript);
    let id!: RunId, dispatch = "", held = false, failed = false;
    transcript.append = async (entry) => {
      if (entry.meta?.undispatchedInvocationId) {
        if (mode === "reject") throw new Error("模拟更正失败");
        const seq = await append(entry);
        if (mode === "lost") throw new Error("模拟更正失败");
        if (retry) held = pool.reserve(asId<RunId>("run_competitor"), now) === "WAIT";
        return seq;
      }
      const seq = await append(entry);
      const attempt = (entry.meta?.facts as ResumableRunFacts | undefined)?.modelAttempt;
      if (!dispatch && attempt?.phase === "DISPATCHED") {
        id = entry.runId;
        dispatch = attempt.invocationId;
        if (mode === "deadline") now += 5_000;
        else c.runtime.cancel(id);
      }
      return seq;
    };
    try {
      await drive(prior ? c.runtime.resume(prior.id) : c.runtime.start(spec));
    } catch (error) {
      if (!String(error).includes("模拟更正失败")) throw error;
      failed = true;
    }
    transcript.append = append;
    const entries = await transcript.readAll(id);
    const original = entries.some(({ meta }) => {
      const attempt = (meta?.facts as ResumableRunFacts | undefined)?.modelAttempt;
      return attempt?.phase === "DISPATCHED" && attempt.invocationId === dispatch;
    });
    const corrected = entries.some(({ meta }) => meta?.undispatchedInvocationId === dispatch);
    const before = (await c.runtime.inspect(id))!;
    const sent = c.model.turnsConsumed;
    const cp = before.budget.checkpoint;
    if (cp?.blocked.join() === "activeWallClockMs") {
      await drive(c.runtime.resume(id, { budgetDecision: {
        checkpointId: cp.checkpointId, decision: "EXTEND", increments: { activeWallClockMs: 5_000 },
      } }));
    } else if (before.status === "RUNNING" || before.status === "CANCELLED") await drive(c.runtime.resume(id));
    const after = (await c.runtime.inspect(id))!;
    fact("中断 / 原登记 / 更正 / 预占等待 / 已发 / 已计 / 续跑", [mode, original, corrected, held, sent,
      before.budgetUsage.modelCalls, after.status]);
    // A13 删掉派发登记后的中断检查，四组都会发出请求。把 pool.record 提前到更正写入前则取消组丢失预占。
    const rejected = mode === "reject";
    const kept = Number(rejected || retry);
    verdict(original && corrected === !rejected && failed === (rejected || mode === "lost") && sent === Number(retry) &&
      before.budgetUsage.modelCalls === kept && (before.budgetUsage.unconfirmedModelCalls ?? 0) === kept &&
      before.modelAttempt?.invocationId === (rejected ? dispatch : previous?.invocationId) &&
      (retry ? held && before.status === "CANCELLED" && after.modelAttempt?.retryOf === previous?.invocationId : true) &&
      (mode !== "deadline" || cp?.blocked.join() === "activeWallClockMs") &&
      (rejected ? after.budget.checkpoint?.blocked.join() === "modelCalls" : after.status === "COMPLETED") &&
      c.model.turnsConsumed === Number(retry) + Number(!rejected),
    "A13 " + mode + " 登记后未投递的请求按更正是否提交恢复额度，保留原登记和重试关系");
  }
}

async function frozen() {
  section("A02–A03 · 恢复前检查工具契约，初始事实与任务同事务");
  const original = fixture([done], { systemPrompt: "OLD" });
  const id = await stopAt(original.runtime.start(original.makeRunSpec("原任务")), "RunStarted");
  const { db: sharedDb, tools } = original;
  const listTool = tools.find((t) => t.definition.name === list.name)!;
  const variants: ToolSnapshot[][] = [
    selected(write.name), [...tools, ...selected("stat")],
    tools.map((t) => t === listTool ? { ...t, version: "changed" } : t),
    tools.map((t) => t === listTool ? { ...t, definition: { ...t.definition, description: "changed" } } : t),
  ];
  const refused = [];
  for (const variant of variants) {
    const runId = await stopAt(original.runtime.start(original.makeRunSpec("工具契约")), "RunStarted");
    const before = (await original.ports.transcript.readAll(runId)).length;
    const c = fixture([done], { sharedDb, tools: variant });
    const reason = await drive(c.runtime.resume(runId)).then(() => "", (e) =>
      e instanceof ResumeToolsetMismatchError ? e.message : "");
    refused.push(Boolean(reason && !c.model.turnsConsumed && !c.trace.events.length && (await c.ports.transcript.readAll(runId)).length === before));
  }
  fact("缺工具 / 新增 / 改版 / 同版异义", refused);
  // 注入 A02a：assertToolContracts 将同名工具的比较条件改为 false。
  verdict(refused.every(Boolean), "A02a 契约漂移拒绝恢复，事件、模型、记录均无新增");
  const next = fixture([done], { sharedDb, tools: [...tools].reverse(), systemPrompt: "NEW" });
  await drive(next.runtime.resume(id));
  const request = next.model.requestBodies[0] as { system: unknown; tools: Array<{ name: string }> };
  fact("实际提示与工具顺序", JSON.stringify([request.system, request.tools.map((t) => t.name)]));
  // 注入 A02b：protocol.ts 发工具声明时反转 frame.toolSnapshots。
  verdict(JSON.stringify(request.system).includes("OLD") && !JSON.stringify(request.system).includes("NEW") &&
    request.tools.map((t) => t.name).join() === tools.map((t) => t.definition.name).join(),
  "A02b 仅提示和工具顺序变化时仍按冻结帧发请求");

  const observations = [];
  for (const ask of [false, true]) {
    const c = fixture();
    let clock = 1000;
    c.ports.clock.now = () => clock;
    const spec = c.makeRunSpec("跨段任务", { entry: "EVAL", budgetOverrides: { totalWallClockMs: 5000 } });
    if (ask) spec.budgetPolicy.onExhausted = "ASK_USER";
    const run = await stopAt(c.runtime.start(spec), "RunStarted");
    const initial = readRunFacts(await c.ports.transcript.readAll(run));
    clock += 4000;
    await stopAt(c.runtime.resume(run), "ResumeStarted");
    clock += 6000;
    const result = await drive(c.runtime.resume(run));
    const tasks = (await c.ports.transcript.rebuildMessages(run)).filter((m) => m.origin === "USER");
    observations.push([result.terminal.reason, initial?.budgetUsage.startedAt, tasks.length, c.model.turnsConsumed]);
  }
  fact("STOP 与 ASK_USER 的终态、起点、任务数、请求数", JSON.stringify(observations));
  // 注入 A03：把 run-repository.ts 初始 pairedFacts 的 startedAt 改为 0。
  verdict(JSON.stringify(observations) === JSON.stringify([
    ["BUDGET_EXHAUSTED", 1000, 1, 0], ["BUDGET_REQUIRED", 1000, 1, 0],
  ]), "A03 首事件与二次中断后，预算起点一致，超限时不调用模型");
}

async function invocationBoundary() {
  section("A03、A09 · 消费完模型完成事件后立即退出");
  const c = fixture([done, done]);
  const id = await stopAt(c.runtime.start(c.makeRunSpec("一次请求", {
    entry: "EVAL", budgetOverrides: { modelCalls: 1 },
  })), "ModelInvocationCompleted");
  const before = (await c.runtime.inspect(id))!;
  const resumed = await drive(c.runtime.resume(id)).then((r) => r.terminal.reason, (err: unknown) => {
    if (!(err instanceof Error) || !err.message.includes("已处于终态 COMPLETED")) throw err;
    return "REFUSED";
  });
  const answer = (await c.ports.transcript.rebuildMessages(id)).at(-1);
  fact("纯文本的状态、已用调用、恢复结果、实际调用", [before.status, before.budgetUsage.modelCalls, resumed, c.model.turnsConsumed]);
  // 反例：把 ModelInvocationCompleted 提前到末条消息提交前，恢复会多调一次。
  verdict(before.status === "COMPLETED" && before.budgetUsage.modelCalls === 1 &&
    answer?.origin === "MODEL" && answer.content.some((part) => part.type === "text" && part.text === done.text) &&
    resumed === "REFUSED" && c.model.turnsConsumed === 1,
    "A03b 完成事件对外可见时，末条文本及用量已提交，拒绝再次调用");

  const history = new RunHistory(c, { workspaceRoot: ws.root, traceDir: ws.root, modelAuditDir: ws.root }, new Map());
  const settled = await history.detail(id);
  fact("完成事件后没有 Trace 尾行时重读", settled?.outcome?.kind ?? "缺少结算");
  // 删除配套事实里的终态结算，冷启动后只剩 COMPLETED，无法还原交付结果。
  verdict(settled?.outcome?.kind === "SUCCESS" && settled.outcome.summary === done.text,
    "A03e 运行已结束但进程未写 Trace 尾行时，仍能读出结算和摘要");

  let calls = 0;
  const tool = fixture([{ toolCalls: [list] }, done], {
    portOverrides: { tools: { execute: async () => {
      calls++;
      return { ok: true, output: "fixture", sideEffectState: "NO_EFFECT" };
    } } },
  });
  const run = await stopAt(tool.runtime.start(tool.makeRunSpec("恢复只读工具")), "ModelInvocationCompleted");
  const usage = (await tool.runtime.inspect(run))!.budgetUsage;
  const first = calls;
  const end = await drive(tool.runtime.resume(run));
  const messages = await tool.ports.transcript.rebuildMessages(run);
  fact("工具轮调用、工具数、恢复前后执行数、未配对数", [usage.modelCalls, usage.toolCalls, first, calls,
    findUnpairedToolUses(messages).length]);
  // 反例：完成事件提前到 assistant 写入前，恢复取不到待配对工具。
  verdict(usage.modelCalls === 1 && usage.toolCalls === 1 && first === 0 && calls === 1 &&
    !findUnpairedToolUses(messages).length && end.terminal.reason === "COMPLETED",
    "A03c 已受理的工具批保留预算和调用 ID，恢复只执行一次");

  const exact = fakeProfile({ tokens: { countTokensAccuracy: "EXACT" } });
  const model = new ScriptedModelPort([done, done], () => 5000, 0, makeUsage(10, 7));
  const bad = fixture([], {
    preparedEndpoint: { cfg, contextPolicy: DEFAULT_CONTEXT_POLICY, profile: exact, notices: [] },
    modelPortOverride: model,
  });
  const failed = await stopAt(bad.runtime.start(bad.makeRunSpec("漂移", {
    entry: "EVAL", budgetOverrides: { modelCalls: 1 },
  })), "ModelInvocationCompleted");
  const persisted = (await bad.runtime.inspect(failed))!.budgetUsage;
  const after = await drive(bad.runtime.resume(failed));
  fact("漂移用量与恢复", [persisted.modelCalls, persisted.inputTokens, persisted.outputTokens, after.terminal.reason]);
  // 反例：异常响应未提交用量，恢复后模型次数变为 2。
  verdict(persisted.modelCalls === 1 && persisted.inputTokens === 10 && persisted.outputTokens === 7 &&
    after.terminal.reason === "BUDGET_EXHAUSTED" && model.turnsConsumed === 1,
    "A09c 不可采纳的回复也消耗真实预算，恢复不能绕过调用上限");
}

async function crashWindows() {
  section("二次复查 · 从 SQLite 写入故障和部分文件恢复");
  const interrupted = fixture([{ toolCalls: [list], interrupted: true }, done]);
  // 模拟第二条配对消息无法写入。单独提交第一条会让 resume 投递已取消的工具。
  interrupted.db.exec(`CREATE TEMP TRIGGER reject_result BEFORE INSERT ON transcript_entries
    WHEN NEW.kind = 'MESSAGE' AND json_extract(NEW.payload_json, '$.message.origin') = 'TOOL'
    BEGIN SELECT RAISE(ABORT, 'fixture tool result'); END`);
  const rejected = await drive(interrupted.runtime.start(interrupted.makeRunSpec("中断"))).then(
    () => false, (e: unknown) => e instanceof Error && e.message.includes("fixture tool result"));
  interrupted.db.exec("DROP TRIGGER reject_result");
  const run = interrupted.trace.events[0]!.runId;
  const orphans = findUnpairedToolUses(await interrupted.ports.transcript.rebuildMessages(run));
  const after = await drive(interrupted.runtime.resume(run));
  fact("写入失败 / 残留调用 / 恢复投递", [rejected, orphans.length, interrupted.trace.byType("AttemptStarted").length]);
  verdict(rejected && !orphans.length && !interrupted.trace.byType("AttemptStarted").length &&
    after.outcome?.kind === "SUCCESS", "A04b 流中断时工具调用及其未执行回执必须同事务提交");

  const rows = [];
  for (const declared of [true, false]) {
    const first = "resume-" + declared + ".txt";
    const input = { command: "fixture", outputs: first + "\nremaining.txt", ...(declared ? { artifact_path: first } : {}) };
    const pool = makeFakePool();
    const c = fixture([{ toolCalls: [{ name: "cloud_shell", input, toolCallId: "cloud" }, list] }, done], {
      approvalDecider: async () => ({ approved: true }),
      cloudSandbox: {
        config: { storage: "ephemeral", baseUrl: "http://pool.invalid", requestTimeoutMs: 1000, waitTimeoutMs: 1000, trustUploadsToPool: false },
        fetchImpl: pool.fetchImpl,
      },
    });
    const id = await stopAt(c.runtime.start(c.makeRunSpec("部分写回")), "AttemptStarted");
    writeFileSync(join(ws.root, first), "partial");
    const next = await drive(c.runtime.resume(id));
    rows.push([next.terminal.reason, next.events.filter((e) => e.type === "AttemptStarted").length,
      findUnpairedToolUses(await c.ports.transcript.rebuildMessages(id)).length, pool.calls.length]);
  }
  fact("有无交付声明的恢复结果、后续执行、未配对、池请求", JSON.stringify(rows));
  // observePost 返回 undefined 后改用普通 verify 会把“未知”错当成“未执行”。
  verdict(rows.every((row) => row.join() === "RECOVERY_REQUIRED,0,0,0"),
    "X04b 云命令只写回一部分时保持未知，补齐结果并阻止后续操作");

  const results = [];
  for (const mode of ["verified", "changed", "offline", "touch", "missing"]) {
    const name = "proof-" + mode + ".json";
    const path = join(ws.root, name);
    const input = { command: "fixture", outputs: name, artifact_path: name };
    const pool = makeFakePool();
    if (mode === "touch") writeFileSync(path, "{}");
    pool.files.set("/home/user/workspace/" + name, Buffer.from('{"n":1}'));
    const c = fixture([{ toolCalls: [{ name: "cloud_shell", input, toolCallId: "proof" }] }, done], {
      approvalDecider: async () => ({ approved: true }),
      cloudSandbox: {
        config: { storage: "ephemeral", baseUrl: "http://pool.invalid", requestTimeoutMs: 1000, waitTimeoutMs: 1000, trustUploadsToPool: false },
        fetchImpl: pool.fetchImpl,
      },
    });
    const completed = mode === "verified" || mode === "changed";
    const id = await stopAt(c.runtime.start(c.makeRunSpec("断网输出核验")), completed ? "AttemptCompleted" : "AttemptStarted");
    if (mode === "offline" || mode === "changed") writeFileSync(path, '{"n":2}');
    if (mode === "touch") utimesSync(path, 0, 0);
    const requests = pool.calls.length;
    const resumed = await drive(c.runtime.resume(id));
    const registered = await c.ports.artifacts.listByRun(id);
    results.push([mode, resumed.outcome?.kind ?? resumed.terminal.reason, registered.length, pool.calls.length - requests].join());
  }
  fact("云恢复 / 结算 / 登记数 / 重放请求", results);
  // X04c 去掉写回回执的持久化，真实写回将无法认领。仅按文件时间或大小认领则会接收离线改动。
  verdict(results[0] === "verified,SUCCESS,1,0" && results.slice(1, 4).every((r) => r.endsWith(",RECOVERY_REQUIRED,0,0")),
    "X04c 只认领有完整回执且内容相符的输出，不重放，不把离线新建或仅改时间当成交付");
  // X04d observe 忽略按调用增加的核验义务会得到 SUCCESS。
  verdict(results[4] === "missing,COMPLETED_WITH_LIMITS,0,0", "X04d 声明交付却没有写回时，恢复保留必需缺口");

  const requests: string[] = [];
  const nas = fixture([{ toolCalls: [
    { name: "cloud_shell", input: { command: "touch persisted" }, toolCallId: "persist" }, list,
  ] }, done], {
    approvalDecider: async () => ({ approved: true }),
    cloudSandbox: {
      config: parseCloudSandboxConfig({ baseUrl: "http://pool.invalid", userId: "demo", apiKey: "fixture" }, "fixture"),
      fetchImpl: async (_url, init) => {
        const workspace_id = "00000000-0000-4000-8000-000000000001";
        requests.push(init!.method!);
        if (init?.method === "DELETE") return Response.json({ workspace_id, destroyed: true });
        const body = JSON.parse(String(init?.body));
        if (body.cmd) throw new Error("模拟命令已送达后断连");
        return Response.json({
          workspace_id, state: "WORKSPACE", storage_backend: "agenticfs", persistent_directory: "/mnt/agenticfs",
          cwd: "/mnt/agenticfs/atlas/" + body.workspace, network: "storage-only", expires_at: Date.now() / 1000 + 420,
        });
      },
    },
  });
  const spec = nas.makeRunSpec("持久化云命令中断");
  const lost = await drive(nas.runtime.start(spec));
  fact("NAS 断连 / 请求 / 尝试", [lost.terminal.reason, requests.join("/"), nas.trace.byType("AttemptStarted").length]);
  // 注入 X04e：去掉 NAS 工具定义的 pauseOnUncertainEffect，下一项会继续运行。
  verdict(spec.agentSpec.systemPrompt.includes("NAS AgenticFS") && lost.terminal.reason === "RECOVERY_REQUIRED" &&
    requests.join() === "POST,POST,DELETE" && nas.trace.byType("AttemptStarted").length === 1,
  "X04e 持久写回执丢失后回收实例，暂停整批，不重发命令");
}

async function recovery() {
  section("A04–A05 · 未知副作用和审批异常");
  const rows = [];
  for (const twice of [false, true]) {
    const script = [{ toolCalls: [{ name: "run_shell", input: { command: "fake" }, toolCallId: "shell" }, write] }, done];
    let calls = 0;
    const c = fixture(script, {
      tools: selected("run_shell", "write_file"), approvalDecider: async () => ({ approved: true }),
      portOverrides: { tools: { execute: async () => {
        calls++;
        return { ok: true, output: "", sideEffectState: "NO_EFFECT" };
      } } },
    });
    const id = await stopAt(c.runtime.start(c.makeRunSpec("中断")), "ActionBatchPlanned");
    if (twice) {
      for await (const event of c.runtime.resume(id)) {
        if (event.type === "ResumeUnpairedToolUse" && event.payload.toolName === write.name) break;
      }
    }
    const paused = await drive(c.runtime.resume(id));
    const recoveryCheckpointId = (await c.runtime.inspect(id))?.recoveryCheckpointId;
    const result = await drive(c.runtime.resume(id, { recoveryCheckpointId, recoveryDecision: "CONTINUE" }));
    const messages = await c.ports.transcript.rebuildMessages(id);
    rows.push([calls, paused.terminal.reason, result.outcome?.kind, findUnpairedToolUses(messages).length,
      (await c.runtime.inspect(id))!.unmetCauseCounts["BLOCKED"]]);
  }
  fact("恢复一次与二次的投递、暂停、结果、未配对、缺口", JSON.stringify(rows));
  // 注入 A04：facade/index.ts 的 SKIPPED_BLOCKED 分支不再写入必需验证。
  verdict(rows.every((row) => row.join() === "0,RECOVERY_REQUIRED,COMPLETED_WITH_LIMITS,0,1"),
    "A04 后项始终不投递，人工继续后仍保留跳过必需操作的事实");

  const conflicts = [];
  for (const both of [false, true]) {
    const a = { ...write, input: { path: "a.txt", content: "A" } };
    const b = { ...write, toolCallId: "second", input: { path: "b.txt", content: "B" } };
    const c = fixture([{ toolCalls: [a, b] }, done], { approvalDecider: async () => ({ approved: true }) });
    const id = await stopAt(c.runtime.start(c.makeRunSpec("同批两个文件")), "ActionBatchSettled");
    writeFileSync(join(ws.root, "a.txt"), "离线修改 A");
    if (both) writeFileSync(join(ws.root, "b.txt"), "离线修改 B");
    const paused = await drive(c.runtime.resume(id));
    const facts = readRunFacts(await c.ports.transcript.readAll(id))!;
    const calls = facts.recoveryItems.filter((i) => i.blocksRun).map((i) => i.toolCallId);
    conflicts.push([paused.terminal.reason, calls.join("+"), facts.verifications.at(-1)?.status,
      paused.events.filter((e) => e.type === "AttemptStarted").length, c.model.turnsConsumed]);
  }
  fact("同批已写两份文件，改动一份 / 两份后的待核实项和末项核验", JSON.stringify(conflicts));
  // A04b 让 recoveryBranch 在 blocked 时一律跳过，已投递的第二笔写入就会被漏掉。
  verdict(conflicts[0]!.join() === "RECOVERY_REQUIRED,write,PASSED,0,1" &&
    conflicts[1]!.join() === "RECOVERY_REQUIRED,write+second,SKIPPED,0,1",
  "A04b 首项冲突时仍核对已投递的后项，全部冲突一起交给用户，不重新执行");

  const closed = [];
  for (const mode of ["error", "deny", "timeout", "cancel"]) {
    let clock = 1000;
    const approvalDecider: ApprovalDecider = async () => {
      clock += 700;
      if (mode === "error") throw new Error("通道异常");
      if (mode === "deny") return { approved: false, decidedBy: "HUMAN" };
      return new Promise(() => {});
    };
    const c = fixture([{ toolCalls: [write] }, done], { approvalDecider });
    c.ports.clock.now = () => clock;
    const spec = c.makeRunSpec("审批等待", { budgetOverrides: { turns: 1 } });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    spec.agentSpec.approvalPolicy = { ...spec.agentSpec.approvalPolicy, approvalTimeoutMs: 20 };
    const gen = c.runtime.start(spec);
    let step = await gen.next();
    while (!step.done) {
      if (mode === "cancel" && step.value.type === "ApprovalRequested") c.runtime.cancel(step.value.runId);
      step = await gen.next();
    }
    const id = c.trace.events[0]!.runId;
    const state = (await c.runtime.inspect(id))!;
    const next = state.budget.checkpoint && await drive(c.runtime.resume(id, {
      budgetDecision: { decision: "EXTEND", checkpointId: state.budget.checkpoint.checkpointId },
    }));
    closed.push([state.status, c.trace.byType("ApprovalDecided").length, c.trace.byType("AttemptStarted").length,
      state.budgetUsage.activeWallClockMs, Object.keys(state.unmetCauseCounts).join(), next?.outcome?.kind]);
  }
  fact("通道异常 / 拒绝 / 超时 / 取消", JSON.stringify(closed));
  // 注入 A05：requestApproval 将通道异常的 category 改为 CANCELLED。
  verdict(closed.every(([status, answers, attempts, active, cause, outcome], i) =>
    status === (i === 3 ? "CANCELLED" : "BUDGET_REQUIRED") && answers === 1 && !attempts && active === 0 &&
    cause === ["NO_APPROVAL", "USER_REJECTED", "NO_APPROVAL", "CANCELLED"][i] &&
    outcome === ["COMPLETED_WITH_LIMITS", "USER_REJECTED", "COMPLETED_WITH_LIMITS", undefined][i]),
  "A05 审批只收口一次，等待不扣时，错误和取消不归责于人");
}

async function repeated() {
  section("A06 · 连续错误和更正后的请求");
  const rows = [];
  for (const which of ["unknown", "missing", "correction"]) {
    const turns = Array.from({ length: 10 }, (_, i) => ({
      toolCalls: [{ name: which === "missing" ? write.name : "unknown",
        input: i % 2 ? { path: ".", n: 1 } : { n: 1, path: "." }, toolCallId: "id-" + i }],
    }));
    const c = fixture(which === "correction" ? [turns[0]!, { toolCalls: [list] }, done] : [...turns, done]);
    const spec = c.makeRunSpec("长任务");
    spec.budgetPolicy.mode = "UNLIMITED";
    const r = await drive(c.runtime.start(spec));
    const state = (await c.runtime.inspect(r.id))!;
    rows.push([r.terminal.reason, state.consecutiveFailures, c.trace.byType("ProgressWarning").length,
      c.trace.byType("AttemptStarted").length, c.model.turnsConsumed]);
  }
  fact("未知工具 / 缺参数 / 先错后改", JSON.stringify(rows));
  // 注入 A06：从 anyFailed 中删除 rejectedInputs.length > 0。
  verdict(rows.slice(0, 2).every((r) => r.join() === "NO_PROGRESS,3,1,0,3") &&
    rows[2]![0] === "COMPLETED" && rows[2]![3] === 1,
  "A06 变化的调用 ID、键序不影响判定，重复三次即停，更正后允许执行");
}

async function outcomes() {
  section("A08–A10 · 缺口、真实计数和不可变快照");
  const rejected: VerificationResult = {
    id: "v", actionId: asId<ActionId>("a"), mode: "REOBSERVE", required: true,
    status: "FAILED", detail: "拒绝", at: 0, unmetCause: "USER_REJECTED",
  };
  const broken: ArtifactCheckFact = {
    artifactId: "art", logicalId: "out", role: "INTERMEDIATE", ok: false, checksRun: ["hash"], detail: "坏文件", at: 0,
  };
  const mixed = [[], [broken], [{ ...broken, role: "DELIVERABLE" as const }]].map((artifactChecks, i) =>
    settleOutcome({
      verifications: [rejected], artifactChecks, recoveryItems: i === 1 ? [] : [{ what: "外部操作", sideEffectState: "UNKNOWN" }],
    }));
  fact("拒+未知 / 拒+坏中间文件 / 三项含坏交付物", mixed.map((o) => o.kind + "/" + o.incompleteItems.length));
  // 注入 A08：onlyRefused 删除 other.length === 0。
  verdict(mixed.map((o) => o.kind + "/" + o.incompleteItems.length).join() ===
    "COMPLETED_WITH_LIMITS/2,COMPLETED_WITH_LIMITS/2,FAILED/3", "A08 缺口不被总状态吞掉，不把其他失败归责于人");

  const exact = fakeProfile({ tokens: { countTokensAccuracy: "EXACT" } });
  const preparedEndpoint = { cfg, contextPolicy: DEFAULT_CONTEXT_POLICY, profile: exact, notices: [] };
  const hard = fixture([], { preparedEndpoint, modelPortOverride: new ScriptedModelPort([done], () => 5000) });
  const spec = hard.makeRunSpec("硬限");
  spec.agentSpec.contextPolicy = {
    ...DEFAULT_CONTEXT_POLICY, hardInputLimitTokens: 1000, softInputLimitTokens: 800, compactTargetTokens: 600,
  };
  const exhausted = await drive(hard.runtime.start(spec));
  const event = hard.trace.byType("BudgetHardLimitReached")[0]?.payload;
  fact("硬限事件", JSON.stringify(event));
  // 注入 A09a：将硬限 used 改回 compiled.irreducibleTokens。
  verdict(exhausted.terminal.reason === "CONTEXT_EXHAUSTED" && event?.used === 5000 && event.limit === 1000 &&
    event.context?.source === "REMOTE" && event.context.baseTokens === 0 &&
    event.context.reservedOutputTokens === DEFAULT_CONTEXT_POLICY.reservedOutputTokens,
  "A09a 事件报告触发硬限的原始值、来源、底数与输出预留");
  const usage = [];
  for (const fallback of [false, true]) {
    const modelPortOverride = new ScriptedModelPort([done], () => 5000, 0, makeUsage(10, 7));
    if (fallback) modelPortOverride.countTokens = async () => undefined;
    const c = fixture([], { preparedEndpoint, modelPortOverride });
    const r = await drive(c.runtime.start(c.makeRunSpec("漂移")));
    const v = (await c.runtime.inspect(r.id))!.budgetUsage;
    usage.push([r.terminal.reason, v.modelCalls, v.inputTokens, v.outputTokens]);
  }
  fact("真实漂移与计数不可用", JSON.stringify(usage));
  // 注入 A09b：移除 run-loop 漂移判定前的 state.budgetUsage 更新。
  verdict(usage[0]!.join() === "MODEL_ERROR,1,10,7" && usage[1]!.join() === "COMPLETED,1,10,7",
    "A09b 漂移退出保留调用与用量，本地估算不冒充远程计数");

  const store = hard.ports.runs;
  const duplicate = async (runId: RunId, changedId: boolean) => {
    try {
      const owner = await store.createRun({
        runId, status: "RUNNING", now: Date.now(),
        spec: { ...spec, id: changedId ? asId("second") : spec.id, input: { task: "另一个任务" } },
      });
      await owner.release(Date.now());
      return false;
    } catch (error) {
      return /UNIQUE/.test(String(error));
    }
  };
  const ids = [await duplicate(asId<RunId>("second"), false), await duplicate(exhausted.id, true)];
  const original = await store.getRunSpec(exhausted.id);
  const runs = await store.list();
  fact("冲突被拒 / 原任务 / 任务数", [...ids, original?.input.task, runs.length]);
  // 注入 A10：run_specs 插入改为 INSERT OR REPLACE。
  verdict(ids.every(Boolean) && original?.input.task === spec.input.task && runs.length === 1 && runs[0]?.task === spec.input.task,
    "A10 重复 Run 与 RunSpec 标识不覆盖原始记录");
}

async function boundaries() {
  section("X03、T04 · 工具异常与图片元数据");
  const marker = "Bearer SYNTHETIC_MARKER_ALPHA";
  const observations = [];
  for (const mode of ["returned", "thrown", "reported"]) {
    const c = fixture([{ toolCalls: [list] }, done], {
      portOverrides: { tools: { async execute() {
        if (mode === "thrown") throw new Error(marker);
        if (mode === "returned") return { ok: true, output: marker, sideEffectState: "NO_EFFECT" };
        return { ok: false, output: "", sideEffectState: "NO_EFFECT", error: makeError({
          code: "FAKE_TOOL_ERROR", category: "INTERNAL", source: "TOOL_HANDLER", safeMessage: marker,
          retryability: "NEVER", sideEffectState: "NO_EFFECT",
        }) };
      } } },
    });
    const result = await drive(c.runtime.start(c.makeRunSpec("脱敏")));
    const all = JSON.stringify([result, await c.ports.transcript.readAll(result.id), c.model.requestBodies, c.trace.events]);
    observations.push([mode, !all.includes(marker), c.model.turnsConsumed, all.includes("TOOL_THREW")]);
  }
  fact("路径、无原文、调用数、是否保留抛错代码", JSON.stringify(observations));
  // 注入 X03：错误分支中用 outcome.error.safeMessage 原文替代 safeDetail。
  verdict(observations.every(([, safe, calls]) => safe && calls === 2) && observations[1]![3] === true,
    "X03 工具正文、抛错与返回错误均不把原文送入记录和下一次请求");

  const c = fixture();
  const png = solidPng(4, 3, 1);
  const zero = png.slice();
  zero.fill(0, 16, 20);
  const malformed = new Uint8Array(24);
  malformed.set(png.slice(0, 4));
  const accept = async (content: Uint8Array, mediaType: string) => c.ports.resources.put({
    kind: "image", content, mediaType, label: "fixture", redactionDisposition: "IMAGE_NOT_REDACTED_SENT_TO_MODEL",
  }).then(() => true, () => false);
  const rows = [await accept(malformed, "image/jpeg"), await accept(png, "image/jpeg"),
    await accept(zero, "image/png"), await accept(png, "image/png")];
  fact("伪头 / 声明不符 / 零宽 / 正常 PNG", rows);
  // 注入 T04：imageDimensions 去除正尺寸条件。
  verdict(rows.join() === "false,false,false,true", "T04 入库核对签名、媒体类型与非零尺寸");
}

await runVerify(async () => {
  banner("Runtime 回归", "首轮、恢复和失败的可见事实是否一致");
  await streams();
  await interrupts();
  await reservationGate();
  await dispatchBoundary();
  await frozen();
  await invocationBoundary();
  await crashWindows();
  await recovery();
  await repeated();
  await outcomes();
  await boundaries();
}, () => {
  for (const db of databases) if (db.isOpen) db.close();
  ws.cleanup();
});

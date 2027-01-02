/**
 * 主循环（V05 §8.2）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 循环纪律五条，读这个文件时请对照：
 *
 * 1. 每个 continue 站点必须构造完整的 LoopState —— 由 nextState() 强制；
 * 2. 每个 continue 必须带具名 transition.reason；每个 return 必须是具名 Terminal；
 * 3. 消息先落盘再进 messages 数组 —— 由 appendAndPush() 强制；
 * 4. 流式 delta、进度、心跳不进 LoopState，直接 yield；
 * 5. 循环不读取端点能力声明。
 *
 * 第 5 条是原则十四在执行层的落点。本文件不得出现 profile.protocol.*、
 * profile.context.* 这类读取 —— 端点差异必须在形状适配器与 Context 层消化完毕。
 * 判据：grep -n "profile\." 本文件应无结果。
 * ══════════════════════════════════════════════════════════════════════
 */

import type { ProgressSignal, RunEvent } from "../types/event.js";
import type { Continue, LoopState, Terminal } from "../types/loop.js";
import { nextState } from "../types/loop.js";
import { executionPrivilegeOf } from "../types/run.js";
import type { GoalCheckpoint, ModelUsage, RunSpec } from "../types/run.js";
import type { ContextMessage } from "../types/transcript.js";
import type { ModelContent } from "../types/context.js";
import type { RunId } from "../types/ids.js";
import type { ModelRequest, RuntimePorts } from "../ports/index.js";
import { compileFrame, persistStopIndex } from "../context/compile.js";
import { contextComposition } from "../context/diagnostics.js";
import { lastVisibleNote, NO_GAIN_LIMIT } from "../context/checkpoint.js";
import { contextProgress } from "../context/progress.js";
import { activeClock, copyEvidence, executeRunBatch } from "./run-batch.js";
import { recheckDeliverables } from "../verification/recheck-deliverables.js";
import { settleOutcome, settleWallOutcome, unresolvedVerifications } from "../verification/settle-outcome.js";
import { ToolRegistry } from "../tool-runtime/index.js";
import type { ApprovalDecider } from "../types/tool.js";
import type { ResumableRunFacts } from "../types/run.js";
import { initialRunFacts, taskMessage, makeRunFactsEntry } from "../transcript/index.js";
import { delegationFacts, delegationGaps } from "../budget/delegation.js";
import { budgetVerdicts, hardLimitIsTurns, type BudgetVerdict } from "../budget/index.js";
import type { BudgetCheckpoint, BudgetState } from "../budget/policy.js";
import { DriftDetector, EndpointDriftError } from "../model/capability/drift-detector.js";
import { RunInterrupts } from "./interrupt/index.js";
import { DecisionNotices } from "./decision.js";
import { WorkReceipts, goalAfterResults, goalFeedback, hasMissingDelivery, reviewGoal } from "./goal.js";
import { NO_PROGRESS_THRESHOLD, ProgressGuard, summarizeBatch, type ProgressCheckpoint } from "./progress-guard.js";
import { makeError } from "../types/error.js";
import { FailOpenModelInvocationAudit, omitLiveImageBytes } from "./model-audit.js";

export interface RunLoopDeps {
  runId: RunId;
  spec: RunSpec;
  ports: RuntimePorts;
  interrupts: RunInterrupts;
  approvalDecider: ApprovalDecider;
  workspaceRoot: string;
  /** resume() 时传入已重建的 messages；start() 时为空。 */
  initialMessages?: ContextMessage[];
  initialNote?: string;
  /** 恢复时按完整历史初始化。Compact 只影响模型可见上下文，不改变回执归属。 */
  usedToolCallIds?: Set<string>;
  initialProgress?: ProgressCheckpoint;
  budget: BudgetState;
  /**
   * resume() 时传入上次跑到哪了（V05 §18.4【定】保留预算使用）。
   * 【定】不传就是从零开始 —— 那正是「反复 crash + resume 绕过预算」的成因，
   * 所以 resume 路径必须传，由 facade 从 transcript 的 RUN_META 读回。
   */
  resumeFrom?: ResumableRunFacts | undefined;
}

export interface RunLoopResult {
  terminal: Terminal;
  outcome?: ReturnType<typeof settleOutcome>;
}

export async function* runLoop(
  deps: RunLoopDeps,
): AsyncGenerator<RunEvent, RunLoopResult> {
  const { ports, spec, runId, interrupts } = deps;
  const budget = deps.budget;
  const delegation = interrupts.delegation;
  const finalAgentGaps = () => delegationGaps(delegation?.collected(), delegation?.outstanding());
  const pool = delegation?.pool ?? ports.parentBudget;
  const { budgets, policy, summaryOnly } = budget;
  const registry = new ToolRegistry(spec.agentSpec.toolSnapshots);
  const usedToolCallIds = deps.usedToolCallIds ?? new Set<string>();
  const now = (): number => ports.clock.now();
  const totalNow = () => Math.max(now(), budget.totalClockFloorAt);

  /**
   * D-2：事件号一律向 transcript store 要，不再维护本地计数器。
   *
   * 本地计数器的问题不是「会不会重号」，是 resume 之后它从 0 重计 ——
   * 于是第二段的事件 1..n 与第一段的事件 1..m 在 Trace 里无法定序。
   * 取号点收敛到 store 之后，两段自然接得上（见 ports 里 nextSequence 的说明）。
   *
   * 【定】lastSequence 要跟着更新 —— snapshotFacts() 靠它落高水位。
   */
  let lastSequence = deps.resumeFrom?.lastSequence ?? 0;
  const emit = async <T extends RunEvent["type"]>(
    type: T,
    payload: Extract<RunEvent, { type: T }>["payload"],
  ): Promise<RunEvent> => {
    lastSequence = await ports.transcript.nextSequence(runId, lastSequence, type === "ModelStreamDelta");
    const e = { runId, sequence: lastSequence, occurredAt: now(), type, payload } as RunEvent;
    ports.trace.emit(e);
    return e;
  };

  /**
   * 循环纪律第 3 条的强制点。
   * 先 await 落盘，再更新内存数组 —— 崩溃后 transcript 只可能与内存一致或领先。
   */
  const appendAndPush = async (
    messages: ContextMessage[],
    message: ContextMessage,
    checkpoint?: ProgressCheckpoint,
    pairedFacts?: ResumableRunFacts,
  ): Promise<ContextMessage[]> => {
    const pause = pairedFacts?.goal?.pending;
    const next = pairedFacts?.finalOutcome ? "COMPLETED"
      : pairedFacts?.recoveryCheckpointId ? "RECOVERY_REQUIRED"
      : pause === "PAUSED" || pause === "BLOCKED" ? "PAUSED" : undefined;
    lastSequence = await ports.transcript.append({
      runId,
      kind: "MESSAGE",
      message,
      ...(checkpoint ? { meta: { progress: checkpoint } } : {}),
      pairedFacts,
      ...(next && { budgetTransition: { from: "RUNNING", to: next } }),
      createdAt: now(),
    });
    return [...messages, message];
  };

  const initial = deps.resumeFrom ?? initialRunFacts(spec.createdAt);
  // 重新认领后只复用记录和笔记，验收可引用集合从空开始。
  const receipts = spec.input.goal ? new WorkReceipts() : undefined;
  const decisionNotices = new DecisionNotices(!!deps.resumeFrom);
  let goal: GoalCheckpoint | undefined = spec.input.goal
    ? initial.goal ?? { continuations: 0, misses: 0 } : undefined;
  let consecutiveNoGain = initial.consecutiveNoGain ?? 0;
  let compactionRetryTurn = initial.compactionRetryTurn;
  let inputRecovery = initial.inputRecovery;
  const evidence = copyEvidence(initial);
  let modelAttempt = initial.modelAttempt;
  const { verifications, recoveryItems, artifactChecks, completionSignals } = evidence;
  // 自然语言仅供交接，结算使用结构化事实。
  let lastAssistantText = deps.initialNote ?? lastVisibleNote(deps.initialMessages ?? []);

  const segmentStartedAt = now();
  const active = activeClock(now, initial.budgetUsage.activeWallClockMs, segmentStartedAt);
  const activeNow = active.read;
  // 同批前项也会消耗时间。后续等待与子请求必须查询父循环的实时余额。
  delegation?.pool.setActiveClock(activeNow);

  /** U-5：软限每条轴只报一次，见下面消费点的说明。 */
  const softLimitAnnounced = new Set(initial.budgetWarnings);

  const drift = new DriftDetector(ports.protocol.profile);

  // 只在批结算后比较观察内容。恢复窗口来自原始 transcript，不受 Compact 影响。
  const progress = new ProgressGuard(deps.initialProgress, spec.input.goal);
  /**
   * 每个字段只报一次。
   *
   * 与 U-5 的软限同一条理由：一个持续存在的偏差会**每轮**重发同一条事件，
   * 而刷屏的信号等于没有信号。FAIL_FAST 那一档不受影响 —— 它只会发生一次。
   */
  const driftAnnounced = new Set<string>();

  let state: LoopState = {
    messages: deps.initialMessages ?? [],
    turnCount: initial.turnCount,
    consecutiveFailures: initial.consecutiveFailures,
    budgetUsage: delegation?.pool.ownUsage() ?? initial.budgetUsage,
    maxOutputTokensOverride: summaryOnly ? undefined : initial.retries?.maxOutputTokensOverride,
    modelErrorRetries: initial.retries?.model ?? 0,
    outputLimitRecoveries: initial.retries?.output ?? 0,
    transition: undefined,
  };

  // 主循环、取消、阻塞和终态都保留同一组累计事实，包括恢复分支计数。
  const snapshotFacts = (
    checkpoint: Pick<LoopState, "turnCount" | "budgetUsage" | "consecutiveFailures"> = state,
  ): ResumableRunFacts => ({
    ...(goal && { goal }),
    pendingJobs: interrupts.jobs.pending(), modelAttempt,
    consecutiveNoGain, compactionRetryTurn, inputRecovery,
    turnCount: checkpoint.turnCount,
    consecutiveFailures: checkpoint.consecutiveFailures,
    ...delegationFacts(delegation, checkpoint.budgetUsage),
    ...(softLimitAnnounced.size ? { budgetWarnings: [...softLimitAnnounced] } : {}),
    ...(checkpoint.turnCount === state.turnCount && (state.modelErrorRetries || state.outputLimitRecoveries) ? {
      retries: {
        model: state.modelErrorRetries, output: state.outputLimitRecoveries,
        maxOutputTokensOverride: state.maxOutputTokensOverride,
      },
    } : {}),
    verifications,
    recoveryItems,
    artifactChecks,
    completionSignals,
    lastSequence,
    ...(deps.resumeFrom?.resumeBranchCounts ? { resumeBranchCounts: deps.resumeFrom.resumeBranchCounts } : {}),
  });

  // 创建事务已写入首条任务。恢复使用重建消息，禁止重复追加。
  if (!deps.initialMessages) {
    yield await emit("RunStarted", {
      task: spec.input.task,
      endpointId: String(spec.agentSpec.model.endpointId),
      modelId: spec.agentSpec.model.modelId,
      // 【定】读**冻结的那一份**（ADR-0012 二次评审 P2-5）。事件流是 trace 的
      // 唯一内容，少了它，拿到一份 JSONL 的人答不出「这个 Run 当时有没有沙箱」。
      executionPrivilege: executionPrivilegeOf(spec.agentSpec),
      readScope: spec.agentSpec.readScope,
    });
    state = {
      ...state,
      messages: [taskMessage(spec.input.task)],
    };
  }

  async function closeJobs(mode: "PAUSE" | "STOP" = "STOP") {
    interrupts.interjections.accepting = false;
    await delegation?.close(mode);
    recoveryItems.push(...interrupts.jobs.pending());
    for (const job of await interrupts.jobs.close()) {
      lastSequence = await ports.transcript.append({
        runId, kind: "ACTION_FACT", createdAt: now(),
        meta: { metaKind: "JOB_CLOSED", ...job },
      });
    }
  }

  // 计数、子任务回收也消耗活跃时间。保留定时器触发时校正过的下限。
  function refreshActiveTime() {
    const activeWallClockMs = Math.max(activeNow(), state.budgetUsage.activeWallClockMs);
    state = { ...state, budgetUsage: { ...state.budgetUsage, activeWallClockMs } };
  }

  // 正常收尾可能在回收子任务或复检文件时被取消。转入取消结算时不再重复回收、复检。
  let closedForFinish = false;
  async function closeForFinish() {
    if (closedForFinish) return;
    await closeJobs();
    if (!interrupts.paused) await recheckDeliverables(runId, ports, artifactChecks);
    closedForFinish = true;
  }

  // 正常回复已与终态一起提交。其他出口保存最后累计事实，暂停段不广播终态。
  async function* finish(
    terminal: Terminal,
    completed?: ReturnType<typeof settleOutcome>,
  ): AsyncGenerator<RunEvent, RunLoopResult> {
    if (!completed) await closeForFinish();
    const contextStop = terminal.reason === "CONTEXT_EXHAUSTED";
    const stopIndex = contextStop ? await persistStopIndex(state.messages, ports.resources) : undefined;
    const unconfirmedRetry = inputRecovery?.phase === "DISPATCHED"
      ? "输入超窗后的重发已登记，未确认完整回复和用量。恢复时未再次投递。" : undefined;
    const summary = contextStop
      ? [lastAssistantText, unconfirmedRetry, contextProgress(state.messages, stopIndex?.ref), stopIndex?.warning]
        .filter(Boolean).join("\n\n")
      : lastAssistantText;
    const outcome = completed ?? settleWallOutcome(wallKind(terminal), {
      verifications, recoveryItems, artifactChecks, completionSignals, summary, delegatedGaps: finalAgentGaps(),
    });
    // 所有出口先确认 SQLite 中有同一份结算和状态。终止通知之后调用者可能立刻退出。
    if (!completed) {
      const cancelled = outcome.kind === "CANCELLED";
      const paused = cancelled && interrupts.paused;
      refreshActiveTime();
      const facts = snapshotFacts();
      if (!paused) facts.finalOutcome = outcome;
      if (stopIndex?.ref) facts.contextStopIndexRef = stopIndex.ref;
      lastSequence = await ports.transcript.append({
        ...makeRunFactsEntry(runId, facts, now()),
        budgetTransition: { from: "RUNNING", to: paused ? "PAUSED" : cancelled ? "CANCELLED" : "FAILED" },
      });
      // 子段暂停没有终态。Trace footer 只记录暂停原因，不得把临时中断广播成已取消。
      if (paused) return { terminal: { reason: "PAUSED" } };
    }
    yield await emit("LoopTerminated", { terminal, outcome });
    return { terminal, outcome };
  }

  /**
   * 预算 deadline 打断**在途模型调用**时的统一出口（C1/C2）。
   *
   * 【定】必须与轮间撞墙走同一条路：同一个 `BudgetHardLimitReached` 事件、
   * 同一个 `BUDGET_EXHAUSTED` Terminal。
   *
   * 不这么做的后果不是形式问题：在途调用被 abort 之后，
   * `invocation.interrupted` 那条既有分支会一律结算成 `ABORTED_STREAMING`，
   * 也就是「用户取消了」。于是一次**预算撞墙**会在 trace 与 outcome 上
   * 伪装成一次**人为取消** —— 而这两件事在事后归因时的处置完全相反
   * （一个说明任务太重或模型绕远路，另一个说明有人按了取消）。
   *
   * 这正是阶段 3 那条教训的同族：`USER_REJECTED` 结算出来了，
   * 而全程没有任何人拒绝过任何东西。
   */
  type Hard = Extract<BudgetVerdict, { kind: "HARD" }>;
  async function* onHardLimit(hits: Hard[]): AsyncGenerator<RunEvent, RunLoopResult> {
    // 连续失败是独立保护。资源和失败同时触顶时，不能让一次预算追加绕过保护。
    const failure = hits.find((hit) => hit.axis === "consecutiveFailures");
    const first = failure ?? hits[0]!;
    let checkpoint: BudgetCheckpoint | undefined;
    if (policy.onExhausted === "ASK_USER" && !failure && !summaryOnly) {
      await closeJobs("PAUSE");
      if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });
      // 等待回收也消耗活跃时间。子模型此时才可能交回最后一笔用量。
      const createdAt = now();
      refreshActiveTime();
      const settled = budgetVerdicts({
        usage: delegation?.pool.total(state.budgetUsage) ?? state.budgetUsage,
        consecutiveFailures: state.consecutiveFailures, budgets, policy, now: Math.max(createdAt, budget.totalClockFloorAt),
      }).filter((v) => v.kind === "HARD");
      // 定时器可能先于时钟读数达到限值，保留刚触发的 deadline。
      hits = [...settled, ...hits.filter((hit) =>
        (hit.axis === "activeWallClockMs" || hit.axis === "totalWallClockMs") &&
        !settled.some((v) => v.axis === hit.axis))];
      if (!hits.length) throw new Error("回收后已无触顶资源，拒绝写入空预算检查点。");
      checkpoint = {
        checkpointId: ports.ids.next("budget"),
        blocked: hits.flatMap(({ axis }) => axis === "consecutiveFailures" ? [] : [axis]),
        createdAt, revision: budget.revision,
      };
      // 同事务提交后才向外发通知。退出生成器，释放前台，等待期间不持有活的审批 Promise。
      lastSequence = await ports.transcript.append({
        runId, kind: "RUN_META", createdAt: checkpoint.createdAt,
        meta: { metaKind: "BUDGET_CHECKPOINT", checkpoint },
        pairedFacts: snapshotFacts(),
        budgetTransition: { from: "RUNNING", to: "BUDGET_REQUIRED" },
      });
    }
    for (const { axis, used, limit } of hits) yield await emit("BudgetHardLimitReached", { axis, used, limit });
    if (checkpoint) {
      yield await emit("BudgetCheckpointSaved", checkpoint);
      yield await emit("BudgetExtensionRequested", checkpoint);
      return { terminal: { reason: "BUDGET_REQUIRED", checkpoint } };
    }
    return yield* finish(hardLimitIsTurns(first)
      ? { reason: "MAX_TURNS", turnCount: state.turnCount } : { reason: "BUDGET_EXHAUSTED" });
  }

  async function* finishOnCallDeadline(total: boolean): AsyncGenerator<RunEvent, RunLoopResult> {
    // 定时器与系统时钟精度可能不同，事件必须反映实际触发 deadline 的那条轴。
    const activeWallClockMs = total ? activeNow() : Math.max(activeNow(), budgets.maxActiveWallClockMs);
    state = { ...state, budgetUsage: { ...state.budgetUsage, activeWallClockMs } };
    const verdicts = budgetVerdicts({
      usage: delegation?.pool.total(state.budgetUsage) ?? state.budgetUsage,
      consecutiveFailures: state.consecutiveFailures, budgets, policy,
      now: total ? Math.max(totalNow(), state.budgetUsage.startedAt + budgets.maxTotalWallClockMs!) : totalNow(),
    });
    return yield* onHardLimit(verdicts.filter((v) => v.kind === "HARD"));
  }

  // 调用前、等待预占及审计通知后都需重新取余额。只在轮间检查无法打断单次耗尽全部预算的请求。
  function callWindow() {
    const activeMs = budgets.maxActiveWallClockMs - activeNow();
    const totalMs = (budgets.maxTotalWallClockMs ?? Infinity) - (totalNow() - state.budgetUsage.startedAt);
    const familyMs = ports.parentBudget?.remainingMs(now()) ?? Infinity;
    const remainingMs = policy.mode === "UNLIMITED" ? Infinity : Math.min(activeMs, totalMs, familyMs);
    return {
      remainingMs,
      // Node 会把超出有符号 32 位范围的延迟当作 1ms。长任务只继承用户取消。
      signal: () => remainingMs > 2_147_483_647 ? interrupts.signal : interrupts.stepSignal(remainingMs),
      onDeadline: () => {
        if (familyMs >= Math.min(activeMs, totalMs)) return finishOnCallDeadline(totalMs < activeMs);
        if (!ports.parentBudget?.pauseOnLimit) return finish({ reason: "BUDGET_EXHAUSTED" });
        interrupts.paused = true;
        return finish({ reason: "ABORTED_STREAMING" });
      },
    };
  }

  // ════════════════════════════════════════════════════════ while(true)

  async function* stopForNoProgress(alert: ProgressSignal): AsyncGenerator<RunEvent, RunLoopResult> {
    yield await emit("NoProgressDetected", alert);
    return yield* finish({ reason: "NO_PROGRESS", toolName: alert.toolName, repeats: alert.repeats });
  }

  // 重发已登记但未收到结算时，端点可能已计费。恢复只做停止交接，不再发第二次。
  if (inputRecovery?.phase === "DISPATCHED" || inputRecovery?.phase === "EXHAUSTED") {
    return yield* finish({ reason: "CONTEXT_EXHAUSTED" });
  }

  while (true) {
    const reviewedGoal = !!goal?.pending;
    if (goal?.pending && !summaryOnly) {
      // 候选回复可能已提交而进程来不及投递提示。消费标记与提示一起落盘，恢复不漏发、不重发。
      const text = goalFeedback(goal);
      const resumed = goal.pending !== "CONTINUE";
      goal = {
        ...goal, pending: undefined, report: undefined,
        ...(resumed && { misses: 0, automaticChecks: 0, reason: undefined }),
      };
      state = { ...state, messages: await appendAndPush(state.messages, {
        role: "user", origin: "RUNTIME", turn: state.turnCount, content: [{ type: "text", text }],
      }, progress.afterGoalReview(resumed, goal.steps?.some((s) => s.status !== "completed")), snapshotFacts()) };
    }
    const pendingProgress = progress.checkpoint.pending;
    if (pendingProgress) {
      // 配对已提交、状态投影还没写完时崩溃，恢复也不能绕过硬停。
      if (pendingProgress.repeats >= NO_PROGRESS_THRESHOLD) return yield* stopForNoProgress(pendingProgress);
      const message: ContextMessage = {
        role: "user",
        origin: "RUNTIME",
        turn: state.turnCount,
        content: [{
          type: "text",
          text: `[系统提示] 最近每 ${pendingProgress.cycleLength} 批工具操作构成一个循环，已重复两次，` +
            "没有观察到新的结果。请换一种策略，核对已有产物或向用户说明阻塞原因。" +
            "不要重复提交已经执行的写入。再重复一次相同循环将停止本次任务。",
        }],
      };
      // 提示和已送达标记一起提交。崩在这个 append 前则补发，崩在之后从原消息继续。
      state = { ...state, messages: await appendAndPush(state.messages, message, progress.consumeWarning()) };
      yield await emit("ProgressWarning", pendingProgress);
    }
    // ── ⓪ 排空 Interject 队列
    const pending = interrupts.interjections.drain();
    if (pending.length > 0) {
      receipts?.clear();
      for (const { content, id } of pending) {
        if (goal) goal = {
          ...goal, report: undefined, observationTurn: undefined, reason: undefined, misses: 0, automaticChecks: 0,
        };
        // 【定】插话不得创建 Grant、改变 Policy、批准 Action。
        // 它只是一条 USER_PROVIDED 的消息。
        state = {
          ...state,
          messages: await appendAndPush(state.messages, {
            role: "user",
            origin: "USER",
            interjectionId: id,
            turn: state.turnCount,
            content: [{ type: "text", text: `[执行中插话] ${content}` }],
          }, goal && progress.afterGoalReview(true), goal && snapshotFacts()),
        };
        yield await emit("InterjectionAccepted", { content });
      }
    }

    if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });

    /**
     * ── 预算判定。【定】不得由模型决定忽略（不变量 11）。
     *
     * R-1：判定收进 `budgetVerdicts()` 纯函数，八条轴一次全查。在此之前
     * 这里只比三个数，另外五条轴有声明、无读取点 —— 模型绕不过 turns，
     * 却可以在一轮里发起任意多次工具调用、烧任意多 token。
     *
     * R-2：`activeWallClockMs` 现在是**累计值**（见下面的 `activeNow()`），
     * 不再是 `now() - startedAt`。后者会把等审批的时间、以及跨进程 resume
     * 之间关机的那一整夜都算进来 —— 隔夜 resume 会在第一次迭代就撞墙。
     */
    const budgetState = { ...state.budgetUsage, activeWallClockMs: activeNow() };
    const charged = delegation?.pool.total(budgetState) ?? budgetState;
    const verdicts = budgetVerdicts({
      usage: charged,
      consecutiveFailures: state.consecutiveFailures,
      budgets, policy,
      now: totalNow(),
    });

    state = { ...state, budgetUsage: budgetState };
    const hard = verdicts.filter((verdict) => verdict.kind === "HARD");
    if (hard.length) return yield* onHardLimit(hard);
    // 读取通知会标为已投递。仅在接下来允许继续执行工具时消费。
    if (!summaryOnly) {
      const notices = [...interrupts.jobs.notifications(), ...(delegation?.notifications() ?? [])];
      if (notices.length) {
        state = { ...state, messages: await appendAndPush(state.messages, {
          role: "user", origin: "RUNTIME", turn: state.turnCount,
          content: [{ type: "text", text: "[系统事件] " + notices.join("\n") }],
        }) };
      }
    }
    for (const verdict of verdicts) {
      const warningKey = verdict.axis + ":" + verdict.limit;
      if (summaryOnly || verdict.kind !== "SOFT" || softLimitAnnounced.has(warningKey)) continue;
      /**
       * U-5：每条轴只报一次。
       *
       * 不去重的话，越过 0.8 之后**每一轮**都会重发同一条事件 ——
       * 一个本该提示「快到头了，收一收」的信号会退化成刷屏，
       * 而刷屏的信号等于没有信号。
       */
      softLimitAnnounced.add(warningKey);

      /**
       * ── C3：软限必须进模型上下文，只 emit 到 trace 等于没有信号 ────────────
       *
       * 【定】这条事件此前只发给 trace，`context/` 里没有任何消费者 ——
       * 也就是说**模型从头到尾不知道自己快撞墙了**，自然无从「收一收」。
       * 一个提醒只有被提醒的对象收到才叫提醒。
       *
       * 2026-08-28 办公任务实跑的题 1：三次 trial 全部撞硬墙，
       * 其中一次在 600 秒预算里跑了 645 秒**一个交付物都没写出来** ——
       * 模型当时正打算「进一步确认」，它并不知道没有下一轮了。
       *
       * 【定】沿用上面那条 `softLimitAnnounced` 去重：每条轴只注入一次。
       * 每轮都插一条会把提醒变成刷屏，而刷屏的信号等于没有信号（U-5 原话）。
       *
       * 【定】追加在**末尾**，不是插在中间 —— 前缀不变，
       * 形状适配器打在 messages 末尾的缓存断点因此仍然有效。
       */
      state = {
        ...state,
        messages: await appendAndPush(state.messages, {
          role: "user",
          origin: "RUNTIME",
          turn: state.turnCount,
          content: [
            {
              type: "text",
              text:
                `[系统提示] 预算 ${verdict.axis} 已用 ${verdict.used}／${verdict.limit}，` +
                `越过了 ${Math.round(verdict.ratio * 100)}% 提醒线。请开始收尾：` +
                `先把现在就能交付的产物写出来，再用一段话说明还差什么。` +
                (policy.onExhausted === "ASK_USER"
                  ? "额度耗尽时本次运行会暂停，由用户决定是否追加。"
                  : "额度耗尽时本次运行会被直接中断，没落盘的东西不会保留。"),
            },
          ],
        }, undefined, snapshotFacts()),
      };
      yield await emit("BudgetSoftLimitReached", {
        axis: verdict.axis,
        used: verdict.used,
        limit: verdict.limit,
        ratio: verdict.ratio,
      });
    }

    const jobs = interrupts.jobs.list();
    const agents = delegation?.outstanding() ?? [];
    const decision = decisionNotices.snapshot({
      usage: charged, budgets: policy.mode === "UNLIMITED" ? undefined : budgets,
      steps: goal?.steps, jobs, agents: agents.length, failed: state.consecutiveFailures,
      recovery: recoveryItems.length, checked: artifactChecks.length,
      deliveryGap: hasMissingDelivery(completionSignals, artifactChecks),
      outsideReads: spec.agentSpec.readScope === "host" && progress.remindOutsideReads,
    }, pending.length > 0, reviewedGoal);
    yield await emit("TurnStarted", { turn: state.turnCount + 1 });
    if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });

    // ── ① 上下文治理
    // 总结只额外授权一轮，不能借此提高累计输出限额。
    const outputReserve = summaryOnly && budgets.maxOutputTokens !== undefined
      ? Math.min(spec.agentSpec.contextPolicy.reservedOutputTokens, budgets.maxOutputTokens - charged.outputTokens)
      : state.maxOutputTokensOverride;
    // 先向独立 Trace 写入决策。索引 IO 若中断，能区分未尝试与开始后未返回。
    let evaluation: RunEvent | undefined;
    const inputRetry = !summaryOnly && (inputRecovery?.phase === "PENDING" || inputRecovery?.phase === "PREPARED")
      ? inputRecovery : undefined;
    const compiled = await compileFrame(state.messages, {
      rejectedInputTokens: inputRetry?.phase === "PENDING" ? inputRetry.rejectedTokens : undefined,
      turn: state.turnCount + 1, consecutiveNoGain, retryTurn: compactionRetryTurn, clockNow: now,
      onEvaluation: async (payload) => { evaluation = await emit("ContextCompactionEvaluated", payload); },
      protocol: ports.protocol, signal: interrupts.signal,
      ids: ports.ids,
      policy: spec.agentSpec.contextPolicy,
      systemPrompt: spec.agentSpec.systemPrompt,
      modelParameters: spec.agentSpec.model.parameters,
      toolSnapshots: spec.agentSpec.toolSnapshots,
      skillSnapshots: spec.agentSpec.skillSnapshots,
      explicitSkills: spec.input.explicitSkills,
      memory: spec.input.memory,
      pendingJobIds: jobs.map((job) => job.id),
      pendingAgentIds: agents,
      decisionNotice: inputRetry ? undefined : decision.notice,
      decisionBrief: !summaryOnly && !inputRetry && !decision.notice ? decision.brief : undefined,
      recentReceipts: receipts?.labels(),
      pendingAgentGaps: delegationGaps(delegation?.collected()),
      history: spec.input.history,
      historyOmitted: spec.input.historyOmitted,
      timezone: spec.agentSpec.timezone,
      // ADR-0012：UNRESTRICTED 档要在受信事实里如实告诉模型（见 compile.ts）。
      executionPrivilege: executionPrivilegeOf(spec.agentSpec),
      fixedOverheadTokens: summaryOnly ? 0 : registry.fixedOverheadTokens(),
      summaryOnly,
      resources: ports.resources,
      reservedOutputTokensOverride: outputReserve,
      runId,
      now: now(),
      /**
       * 决 3：模型看到的「当前时间」冻结在本执行段的起始时刻。
       *
       * 跨进程 resume 时 segmentStartedAt 会重新取，所以隔夜恢复看到的是
       * 恢复当天 —— 冻到 Run 级会让产物写上启动那天的日期。
       */
      timeFactAt: segmentStartedAt,
    }).catch((error: unknown) => {
      if (!interrupts.aborted) throw error;
      return undefined;
    });
    if (!compiled || interrupts.aborted) {
      if (compiled?.stagedCompactionRefs) await ports.resources.discardUncommitted(compiled.stagedCompactionRefs);
      return yield* finish({ reason: "ABORTED_TOOLS" });
    }

    // 常规剥离会在本地越线时重算。端点拒绝触发的一次性剥离即使没有摘要也要持久化，
    // 否则恢复额度用完后再重开，低于本地软限的旧推理会再次出现在请求里。
    const boundary = (compiled.compactSummary || inputRetry?.phase === "PENDING") ? compiled.compactKept : undefined;
    if (compiled.decisionNotice && !boundary) {
      // 保留集已经包含本轮采用的状态消息，不重复追加。
      state = { ...state, messages: await appendAndPush(state.messages, compiled.decisionNotice) };
    }
    const completion = compiled.compaction?.completed;
    const previousNoGain = consecutiveNoGain;
    const previousRetry = compactionRetryTurn;
    consecutiveNoGain = completion?.consecutiveNoGain ?? 0;
    compactionRetryTurn = completion?.retryAfterTurn;
    if (inputRetry && compiled.frame) {
      if (compiled.count.tokens >= inputRetry.rejectedTokens ||
          (inputRetry.phase === "PENDING" && !compiled.compactedMessages)) {
        inputRecovery = { ...inputRetry, phase: "EXHAUSTED" };
      } else if (boundary) {
        inputRecovery = { ...inputRetry, phase: "PREPARED" };
      }
    }
    if (compiled.compactedMessages) {
      // 保留集、恢复阶段和停滞计数同事务。旧的 MESSAGE 原文仍供审计与历史分支使用。
      if (boundary) {
        const frameId = compiled.frame!.id;
        try {
          lastSequence = await ports.transcript.append({
            runId, kind: "COMPACT_BOUNDARY", compactSummary: compiled.compactSummary,
            compactKept: boundary, meta: { frameId }, createdAt: now(), pairedFacts: snapshotFacts(),
          });
        } catch {
          // append 抛错也可能只是丢了提交回执。按唯一帧编号查证无摘要的边界。
          const ref = compiled.compactSummary?.recoveryIndexRefs?.[0];
          const entries = await ports.transcript.readAll(runId).catch(() => undefined);
          const committed = entries?.some((e) => e.kind === "COMPACT_BOUNDARY" &&
            (ref ? e.compactSummary?.recoveryIndexRefs?.includes(ref) : e.meta?.frameId === frameId));
          if (!committed) {
            let detail = ref ? "未能确认边界提交，保留临时索引以便核对。" : "未能确认输入恢复边界提交。";
            if (entries && ref && compiled.stagedCompactionRefs && ports.resources) {
              try {
                await ports.resources.discardUncommitted(compiled.stagedCompactionRefs);
                detail = "边界未提交，原历史不变，已回收候选资源。";
              } catch {
                detail = "边界未提交，原历史不变，候选资源清理失败。";
              }
            }
            consecutiveNoGain = previousNoGain + 1;
            compactionRetryTurn = previousRetry;
            if (evaluation) yield evaluation;
            if (completion) yield await emit("ContextCompactionCompleted", {
              ...completion, status: "FAILED", reason: "BOUNDARY_WRITE_FAILED", afterTokens: completion.beforeTokens,
              consecutiveNoGain, escalated: consecutiveNoGain >= NO_GAIN_LIMIT, freedTokens: 0,
              removedMessages: 0, removedToolResults: 0, recoveryIndexCreated: false, targetReached: false,
            });
            const error = makeError({
              code: "CONTEXT_MATERIALIZATION_FAILED", source: "CONTEXT", category: "INTERNAL",
              retryability: "AFTER_USER_ACTION", sideEffectState: "NO_EFFECT", safeMessage: detail,
            });
            yield await emit("RuntimeErrorOccurred", { error });
            return yield* finish({ reason: "MODEL_ERROR", error });
          }
        }
      }
      state = { ...state, messages: compiled.compactedMessages };
    }
    // 停滞与退避也是恢复事实。先持久化再开放 generator 的中断点，不依赖下一次模型回复。
    if (!boundary &&
        (previousNoGain !== consecutiveNoGain || previousRetry !== compactionRetryTurn ||
          inputRecovery?.phase === "EXHAUSTED")) {
      lastSequence = await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), now()));
    }
    if (evaluation) yield evaluation;
    if (completion) yield await emit("ContextCompactionCompleted", completion);
    // 只有恢复索引、boundary 与内存状态都成功后，才宣告 Compact 已提交。
    for (const rec of compiled.compactionApplied) {
      yield await emit("ContextCompacted", {
        freedTokens: rec.freedTokens, reason: rec.reason,
        removedMessageCount: rec.removedMessageCount ?? 0,
        removedToolResultCount: rec.removedToolResultCount ?? 0,
        ...(rec.recoveryIndexRef === undefined ? {} : { recoveryIndexRef: rec.recoveryIndexRef }),
      });
    }

    const inputLimit = compiled.inputLimit ?? spec.agentSpec.contextPolicy.hardInputLimitTokens;
    if (compiled.pressure) {
      const { reason, notice } = compiled.pressure;
      if (notice) state = { ...state, messages: await appendAndPush(state.messages, notice, undefined, snapshotFacts()) };
      yield await emit("ContextPressure", {
        turn: state.turnCount + 1, noticeCount: compiled.noticeCount,
        progress: contextProgress(state.messages),
        reason, used: compiled.count.tokens, soft: spec.agentSpec.contextPolicy.softInputLimitTokens,
        limit: inputLimit, notifiedModel: !!notice,
      });
    }

    if (compiled.status === "COMPACTION_INSUFFICIENT") {
      // 用同一笔计数判定和解释硬限。不可压缩估计只用于诊断，不能冒充实际用量。
      const { source, accuracy, baseTokens, fallbackReason } = compiled.count;
      yield await emit("BudgetHardLimitReached", {
        axis: "contextTokens", used: compiled.count.tokens, limit: inputLimit,
        context: {
          source, accuracy, baseTokens, fallbackReason, irreducibleTokens: compiled.irreducibleTokens,
          reservedOutputTokens: outputReserve ?? spec.agentSpec.contextPolicy.reservedOutputTokens,
        },
      });
      return yield* finish({ reason: "CONTEXT_EXHAUSTED" });
    }

    if (compiled.status === "CONTEXT_MATERIALIZATION_FAILED") {
      const err = makeError({
        code: "CONTEXT_MATERIALIZATION_FAILED",
        source: "CONTEXT",
        category: "INTERNAL",
        retryability: "AFTER_USER_ACTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: compiled.protocolError ?? "Compact 恢复索引持久化失败，原上下文未改变。",
      });
      yield await emit("RuntimeErrorOccurred", { error: err });
      return yield* finish({ reason: "MODEL_ERROR", error: err });
    }

    if (compiled.status === "PROTOCOL_INVALID" || !compiled.frame) {
      // 【定】协议校验失败不得发起模型调用（V05 §11.5 不变量 7）。
      const err = makeError({
        code: "CONTEXT_PROTOCOL_INVALID",
        source: "CONTEXT",
        category: "PROTOCOL",
        retryability: "NEVER",
        sideEffectState: "NO_EFFECT",
        safeMessage: `ContextFrame 未通过协议校验：${compiled.protocolError ?? "未知"}`,
      });
      yield await emit("RuntimeErrorOccurred", { error: err });
      return yield* finish({ reason: "MODEL_ERROR", error: err });
    }

    if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });
    if (inputRecovery?.phase === "EXHAUSTED") return yield* finish({ reason: "CONTEXT_EXHAUSTED" });
    const frame = compiled.frame;
    lastSequence = await ports.transcript.append({
      runId, kind: "RUN_META", createdAt: now(),
      meta: { metaKind: "MODEL_PREPARED", invocationId: frame.invocationId, turn: state.turnCount + 1 },
      ...(!ports.parentBudget && !summaryOnly && !interrupts.jobs.pending().length && !recoveryItems.length
        ? { decisionPoint: { hasChildren: !!(delegation?.outstanding().length || delegation?.collected().length) } }
        : {}),
    });
    yield await emit("ContextFrameCompiled", {
      frameId: frame.id,
      invocationId: frame.invocationId,
      items: frame.items.length,
      totalTokens: compiled.count.tokens,
      turn: state.turnCount + 1,
      source: compiled.count.source, accuracy: compiled.count.accuracy,
      baseTokens: compiled.count.baseTokens, fallbackReason: compiled.count.fallbackReason,
      softLimit: spec.agentSpec.contextPolicy.softInputLimitTokens, hardLimit: inputLimit,
      targetTokens: Math.min(spec.agentSpec.contextPolicy.compactTargetTokens, inputLimit),
      reservedOutputTokens: frame.reservedOutputTokens,
      composition: contextComposition(frame),
      fixedOverheadTokens: frame.fixedOverheadTokens,
      compacted: compiled.compactionApplied.length > 0,
      ...(frame.history ? { history: frame.history } : {}),
      ...(frame.memoryDigests && { memoryDigests: frame.memoryDigests }),
      ...(frame.skills ? { skills: frame.skills } : {}),
      // 【定】不可信内容流入是**审计事实**，必须落在 Trace 上（见事件类型的注释）。
      // 这里只是把 compile 已经算好的摘要转述出去 —— 循环不做任何 trust 判定。
      trust: {
        hasExternalUntrusted: frame.trustSummary.hasExternalUntrusted,
        untrustedItems: frame.trustSummary.counts.EXTERNAL_UNTRUSTED,
      },
    });

    // ── ② 调模型
    // 即使没有装配委派工具，编帧也可能耗尽墙钟。先检查再打开模型审计。
    if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });
    let window = callWindow();
    if (window.remainingMs <= 0) return yield* window.onDeadline();
    if (pool) {
      let denied = pool.reserve(runId, now());
      // 预占期间仅等待派发登记，不关闭子任务、插话或后台作业。醒来同时重查时钟和共享预算。
      while (denied === "WAIT") {
        const signal = window.signal();
        await pool.waitForRelease(signal);
        if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });
        if (signal.aborted) return yield* window.onDeadline();
        window = callWindow();
        if (window.remainingMs <= 0) return yield* window.onDeadline();
        denied = pool.reserve(runId, now());
      }
      if (denied.length) {
        if (ports.parentBudget?.pauseOnLimit) {
          interrupts.paused = true;
          return yield* finish({ reason: "ABORTED_TOOLS" });
        }
        refreshActiveTime();
        return yield* onHardLimit(denied);
      }
    }

    let request: ModelRequest;
    let startedAt: number;
    let audit: FailOpenModelInvocationAudit;
    let callSignal: AbortSignal;
    const auditFailureEvent = async (): Promise<RunEvent | undefined> => {
      const failure = audit.takeFailure();
      if (!failure) return undefined;
      return emit("ModelInvocationAuditFailed", {
        invocationId: frame.invocationId, stage: failure.stage, message: failure.message,
      });
    };
    // 同步落盘和消费尾帧都可能抢在定时器回调之前结束，必须按实际时钟复核。
    const deadlineHit = () => !interrupts.aborted && policy.mode !== "UNLIMITED" &&
      (callSignal.aborted || activeNow() >= budgets.maxActiveWallClockMs ||
        totalNow() - state.budgetUsage.startedAt >= (budgets.maxTotalWallClockMs ?? Infinity) ||
        ports.parentBudget?.remainingMs(now()) === 0);
    const stopBeforeDispatch = async function* (): AsyncGenerator<RunEvent, RunLoopResult> {
      pool?.release(runId);
      const finishedAt = now();
      audit.finish({ outcome: "INTERRUPTED", finishedAt, durationMs: finishedAt - startedAt,
        interruptionReason: interrupts.aborted ? "USER_ABORT" : "DEADLINE" });
      const warning = await auditFailureEvent();
      if (warning) yield warning;
      if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });
      return yield* window.onDeadline();
    };
    let pendingCommit = false;
    try {
      request = ports.protocol.buildRequest(frame);
      startedAt = now();
      audit = new FailOpenModelInvocationAudit(ports.modelAudit, {
        runId, invocationId: frame.invocationId, frameId: frame.id, turn: state.turnCount + 1,
        endpointProfileVersion: frame.endpointProfileVersion, modelId: request.modelId, startedAt,
        // 图像字节不进审计（CU-8，见 omitLiveImageBytes）；其余逐字是实际请求。
        requestBody: omitLiveImageBytes(request.body, frame.liveImages),
      }, now, spec.origin.kind !== "EVAL");
      const openWarning = await auditFailureEvent();
      if (openWarning) yield openWarning;

      window = callWindow();
      if (interrupts.aborted || window.remainingMs <= 0) return yield* stopBeforeDispatch();
      callSignal = window.signal();
      // 请求可能已出网而进程未收到任何字节。先扣次数，只有拿到用量或确知未投递才解除待确认。
      const priorAttempt = modelAttempt;
      const priorUsage = state.budgetUsage;
      const priorRecovery = inputRecovery;
      if (inputRetry) inputRecovery = { ...inputRetry, phase: "DISPATCHED" };
      const retryOf = inputRetry || modelAttempt?.phase === "INTERRUPTED_UNKNOWN_USAGE" ? modelAttempt?.invocationId : undefined;
      modelAttempt = { invocationId: frame.invocationId, turn: state.turnCount + 1, startedAt, phase: "DISPATCHED", retryOf };
      state = { ...state, budgetUsage: {
        ...state.budgetUsage, modelCalls: state.budgetUsage.modelCalls + 1,
        unconfirmedModelCalls: (state.budgetUsage.unconfirmedModelCalls ?? 0) + 1, activeWallClockMs: activeNow(),
      } };
      const entry = makeRunFactsEntry(runId, snapshotFacts(), now());
      pendingCommit = true;
      lastSequence = await ports.transcript.append(entry);
      if (interrupts.aborted || deadlineHit()) {
        // 尚未调用 ModelPort。原派发登记保留，追加更正恢复上次请求及其重试关系。
        // 更正回执到达前仍占用名额。若写入抛错，由恢复或子任务协调器按实际提交结果重建。
        const usage = { ...priorUsage, activeWallClockMs: Math.max(activeNow(), state.budgetUsage.activeWallClockMs) };
        inputRecovery = priorRecovery;
        const facts = { ...snapshotFacts({ ...state, budgetUsage: usage }), modelAttempt: priorAttempt };
        const correction = makeRunFactsEntry(runId, facts, now());
        lastSequence = await ports.transcript.append({
          ...correction, meta: { ...correction.meta, undispatchedInvocationId: frame.invocationId },
        });
        modelAttempt = priorAttempt;
        state = { ...state, budgetUsage: usage };
        pool?.record(runId, usage);
        pendingCommit = false;
        return yield* stopBeforeDispatch();
      }
      pool?.record(runId, state.budgetUsage);
      pendingCommit = false;
    } finally {
      // 子任务提交抛错时可能只丢了回执。协调器回读后才可替换或释放这笔预占。
      if (!pendingCommit || !ports.parentBudget) pool?.release(runId, pendingCommit);
      if (pendingCommit) audit!.closeIncomplete();
    }
    const { onDeadline } = window;
    // 首帧、后续用量和最终回复都是同一笔请求的累计值。始终从派发时的余额算，避免重复扣费。
    const dispatched = state.budgetUsage;
    const withUsage = (usage: ModelUsage) => ({
      ...dispatched,
      inputTokens: dispatched.inputTokens + usage.inputTokens,
      outputTokens: dispatched.outputTokens + usage.outputTokens,
      billedInputTokens: dispatched.billedInputTokens + usage.billedInputTokens,
      activeWallClockMs: activeNow(),
    });
    // 只有模型迭代器自身抛出的错误才能按供应商策略重试。消费时的 SQLite 异常必须原样上抛，
    // 否则本地的写超时会触发第二笔模型请求。for await 在消费失败时还会关闭底层流。
    const invoke = async function* () {
      try {
        const result = yield* ports.model.invoke(request, callSignal, audit.observer);
        yield { type: "result", result } as const;
      } catch (error) {
        yield { type: "failure", error } as const;
      }
    };
    let invocation;
    let failure;
    try {
      for await (const sev of invoke()) {
        if (sev.type === "result") { invocation = sev.result; break; }
        if (sev.type === "failure") { failure = sev; break; }
        if (modelAttempt.phase === "DISPATCHED" || sev.type === "usage") {
          modelAttempt = { ...modelAttempt, phase: "STREAMING" };
          if (sev.type === "usage") state = { ...state, budgetUsage: withUsage(sev.usage) };
          lastSequence = await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), now()));
          pool?.record(runId, state.budgetUsage);
        }
        const streamWarning = await auditFailureEvent();
        if (streamWarning) yield streamWarning;
        // 循环纪律第 4 条：delta 直接 yield，不进 LoopState。
        if (sev.type === "text_delta") yield await emit("ModelStreamDelta", { text: sev.text });
      }
    } finally {
      if (!invocation && !failure) audit.finish({ outcome: "INTERRUPTED", finishedAt: now(), durationMs: now() - startedAt });
    }
    if (inputRetry) inputRecovery = { ...inputRetry, phase: "USED" };
    if (!invocation) {
      const err = failure?.error;
      const expired = deadlineHit();
      // 先排除中断。超窗决定与失败请求一次写入，避免读取报错事件后重启又发原帧。
      const classified = interrupts.aborted || expired ? undefined : ports.protocol.classifyError(err);
      if (classified?.code === "MODEL_CONTEXT_TOO_LONG" && classified.category === "CAPACITY") {
        const eligible = !summaryOnly && !inputRecovery && modelAttempt.phase === "DISPATCHED" &&
          classified.source === "MODEL_PROVIDER" && classified.sideEffectState === "NO_EFFECT";
        inputRecovery = { phase: eligible ? "PENDING" : "EXHAUSTED", rejectedTokens: compiled.count.tokens };
        if (eligible) state = nextState(state, { consecutiveFailures: state.consecutiveFailures + 1 },
          { reason: "INPUT_LIMIT_RECOVERY", rejectedTokens: compiled.count.tokens });
      }
      modelAttempt = { ...modelAttempt, phase: interrupts.aborted || expired ? "INTERRUPTED_UNKNOWN_USAGE" : "FAILED" };
      // 未拿到 usage 的异常保留先前扣除的次数，不估算未知的 Token 用量。
      state = {
        ...state, budgetUsage: {
          ...state.budgetUsage, activeWallClockMs: activeNow(),
        },
      };
      pool?.record(runId, state.budgetUsage);
      lastSequence = await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), now()));
      /**
       * 【定】deadline 要在 classifyError 之前分流。
       *
       * 选定端点的客户端把 abort 当预期路径处理（返回 `interrupted: true`
       * 而不是抛），所以正常情况下走不到这里。但 `ModelPort` 是一个接口，
       * 别的实现完全可以抛 AbortError —— 那时若直接 classifyError，
       * 一次预算撞墙会被记成 `MODEL_ERROR`，成因线索当场丢失。
       */
      if (!classified || interrupts.aborted) {
        const finishedAt = now();
        audit.finish({
          outcome: "INTERRUPTED",
          finishedAt,
          durationMs: finishedAt - startedAt,
          interruptionReason: interrupts.aborted ? "USER_ABORT" : "DEADLINE",
        });
        const auditWarning = await auditFailureEvent();
        if (auditWarning) yield auditWarning;
        if (!interrupts.aborted) return yield* onDeadline();
        return yield* finish({ reason: "ABORTED_STREAMING" });
      }
      const e = classified;
      const finishedAt = now();
      audit.finish({
        outcome: "FAILED",
        finishedAt,
        durationMs: finishedAt - startedAt,
        error: e,
      });
      const auditWarning = await auditFailureEvent();
      if (auditWarning) yield auditWarning;
      yield await emit("RuntimeErrorOccurred", { error: e, invocationId: frame.invocationId });

      /**
       * ── U-1 的第三个观测点：配对漂移（本批决 2 接线）────────────────────
       *
       * 【定】它必须在这里，因为**只有失败的模型调用才带得出这条证据**。
       * 三条漂移规则里只有这一条是 FAIL_FAST，而它此前**生产路径零调用** ——
       * 一条声称「端点开始校验配对就立刻停下」的规则，只在验收脚本里跑得到。
       *
       * 循环纪律第 5 条仍然成立：这里读的是 detector 返回的 observation，
       * 端点声明的比对发生在 detector 内部。
       */
      const pairingDrift = drift.observePairingError(e);
      if (pairingDrift) {
        yield await emit("EndpointBehaviorDrift", {
          field: pairingDrift.field,
          declared: pairingDrift.declared,
          observed: pairingDrift.observed,
          disposition: pairingDrift.disposition,
        });
        const err2 = makeError({
          code: "ENDPOINT_BEHAVIOR_DRIFT",
          source: "MODEL_PROVIDER",
          category: "PROTOCOL",
          retryability: "NEVER",
          sideEffectState: "NO_EFFECT",
          safeMessage: new EndpointDriftError(pairingDrift).message,
        });
        yield await emit("RuntimeErrorOccurred", { error: err2, invocationId: frame.invocationId });
        return yield* finish({ reason: "MODEL_ERROR", error: err2 });
      }

      if (e.category === "QUOTA") return yield* finish({ reason: "QUOTA_EXHAUSTED" });
      if (inputRecovery?.phase === "PENDING" && !summaryOnly) {
        yield await emit("LoopContinued", { transition: state.transition as Continue });
        continue;
      }
      if (e.category === "CAPACITY") return yield* finish({ reason: "CONTEXT_EXHAUSTED" });

      if (
        !summaryOnly && e.retryability === "SAME_INPUT_BACKOFF" &&
        state.modelErrorRetries < spec.agentSpec.loopPolicy.maxModelErrorRetries
      ) {
        const attempt = state.modelErrorRetries + 1;
        state = nextState(
          state,
          { modelErrorRetries: attempt, consecutiveFailures: state.consecutiveFailures + 1 },
          { reason: "MODEL_ERROR_RETRY", attempt },
        );
        // 同一轮的重试没有新的 assistant 消息。先记账，避免重启或追加额度重新领取重试次数。
        lastSequence = await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), now()));
        await ports.clock.sleep(500 * attempt, interrupts.signal);
        yield await emit("LoopContinued", { transition: state.transition as Continue });
        continue;
      }
      return yield* finish({ reason: "MODEL_ERROR", error: e });
    }

    // 完整尾帧与用户取消、执行段截止可以同时到达。是否采纳回复与模型是否完整交回用量分别判断。
    const expired = deadlineHit();
    const invocationFinishedAt = now();
    audit.finish({
      outcome: invocation.interrupted ? "INTERRUPTED" : "COMPLETED",
      finishedAt: invocationFinishedAt,
      durationMs: invocationFinishedAt - startedAt,
      result: invocation,
      ...(invocation.interrupted
        ? {
            interruptionReason: expired
              ? "DEADLINE" as const
              : interrupts.aborted
                ? "USER_ABORT" as const
                : "PROVIDER_ABORT" as const,
          }
        : {}),
    });
    const usage = invocation.usage;
    // 供应商可能在 message_start 给出非零用量，输出用量仍在增长。保留已知下限，不能视为完整结算。
    const incomplete = invocation.interrupted || invocation.replyIssue === "MODEL_INVALID_USAGE" ||
      invocation.replyIssue === "MODEL_STREAM_INCOMPLETE";
    const unknownUsage = incomplete || !!invocation.usageIncomplete;
    const usageAfter = {
      ...withUsage(usage),
      unconfirmedModelCalls: (dispatched.unconfirmedModelCalls ?? 1) - (unknownUsage ? 0 : 1),
    };

    // 先判定这一轮能否进入会话，再对外发完成事件。消费者可以在任意一次 yield 后退出。
    // 不可采纳的回复只记用量；正常回复和预算同事务，工具轮由原有未配对分支接管。
    state = { ...state, budgetUsage: usageAfter };
    const observations = [
      drift.observeToolCallCount(invocation.toolCalls.length),
      compiled.count.source === "REMOTE" && !incomplete && !invocation.usageIncomplete?.input
        ? drift.observeTokenAccuracy(compiled.count.tokens, usage.billedInputTokens) : null,
    ];
    const callIds = new Set(invocation.toolCalls.map((c) => c.toolCallId));
    const duplicateId = callIds.size !== invocation.toolCalls.length ||
      invocation.toolCalls.some((c) => usedToolCallIds.has(c.toolCallId));
    const summaryViolation = summaryOnly &&
      (invocation.toolCalls.length > 0 || invocation.content.some((c) => c.type === "tool_call"));
    const invalidReply = invocation.replyIssue || summaryViolation || duplicateId ||
      observations.some((o) => o?.disposition === "FAIL_FAST");
    const complete = invocation.toolCalls.length === 0;
    const emptyOutput = invocation.stopReason === "max_tokens" && complete &&
      !invocation.content.some((part) => part.type === "text" && part.text.trim());
    const truncatedToolCall = (invocation.droppedToolCalls ?? 0) > 0 ||
      (invocation.stopReason === "max_tokens" && !complete) ||
      (invocation.stopReason === "tool_use" && complete);
    const batchCheckpoint = {
      turnCount: state.turnCount + 1,
      consecutiveFailures: state.consecutiveFailures,
      budgetUsage: { ...usageAfter, turns: state.turnCount + 1, toolCalls: usageAfter.toolCalls + invocation.toolCalls.length },
    };
    let messages = state.messages;
    let outcome: ReturnType<typeof settleOutcome> | undefined;
    const discard = expired || invalidReply || invocation.interrupted || emptyOutput || truncatedToolCall;
    // 生成期间收到的新指示尚未送达模型。保留本轮回复，下一轮先投递插话再继续。
    const candidate = !discard && !interrupts.aborted && complete && (!interrupts.interjections.pending || summaryOnly);
    // 先检查目标再关闭执行段。过早回收会把还可以领取的结果变成未知副作用。
    // 已经拒批或明确声明未满足时沿用既有非成功结算，不能让续跑变成反复索要授权。
    let reviewed = goal;
    if (candidate && goal && !summaryOnly && !goal.denied && !recoveryItems.length &&
        !completionSignals.some((signal) => signal.kind === "MODEL_DECLARED_UNMET") &&
        !unresolvedVerifications(verifications).failed.some((v) => v.unmetCause === "USER_REJECTED")) {
      reviewed = reviewGoal(goal, {
        truncated: invocation.stopReason === "max_tokens" || !textOf(invocation.content),
        jobs: interrupts.jobs.pending().length,
        pendingAgents: delegation?.outstanding().length ?? 0,
        delegationGaps: finalAgentGaps().length,
        missingDelivery: hasMissingDelivery(completionSignals, artifactChecks),
      });
    }
    const conclude = candidate && !reviewed?.pending;
    const pauseGoal = candidate && (reviewed?.pending === "PAUSED" || reviewed?.pending === "BLOCKED");
    if (conclude || pauseGoal) {
      // 回收会让出执行权，其他并行请求在此期间也要看到完整的累计用量。
      pool?.record(runId, usageAfter);
      if (pauseGoal) await closeJobs("PAUSE");
      else await closeForFinish();
      batchCheckpoint.budgetUsage.activeWallClockMs = Math.max(activeNow(), usageAfter.activeWallClockMs);
    }
    const interrupted = invocation.interrupted || interrupts.aborted;
    modelAttempt = { ...modelAttempt, phase: incomplete || ((expired || interrupted) && unknownUsage) ? "INTERRUPTED_UNKNOWN_USAGE"
      : invocation.replyIssue ? "FAILED" : "COMPLETED" };
    if (discard || interrupted) {
      pool?.record(runId, usageAfter);
      lastSequence = await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), now()));
    } else {
      pool?.record(runId, batchCheckpoint.budgetUsage);
      lastAssistantText = textOf(invocation.content) ?? lastAssistantText;
      // 新调用落盘后，即使在工具配对前崩溃也不能套用上一次的申请。
      if (goal) goal = complete ? reviewed : { ...goal, report: undefined };
      const facts = snapshotFacts(batchCheckpoint);
      if (conclude) {
        outcome = settleOutcome({
          verifications, recoveryItems, artifactChecks, completionSignals, summary: lastAssistantText,
          replyTruncated: invocation.stopReason === "max_tokens",
          delegatedGaps: finalAgentGaps(),
        });
        if (goal?.denied && outcome.kind === "SUCCESS") {
          outcome.kind = goal.denied.byHuman ? "USER_REJECTED" : "COMPLETED_WITH_LIMITS";
          outcome.incompleteItems.push({
            what: goal.denied.byHuman ? "用户拒绝了目标中的操作" : "目标中的操作未获授权",
            why: "此后没有新的工作回执可以支持验收。",
          });
        }
        if (summaryOnly && outcome.kind === "SUCCESS") outcome.kind = "COMPLETED_WITH_LIMITS";
        facts.finalOutcome = outcome;
      }
      messages = await appendAndPush(messages, {
        role: "assistant", origin: "MODEL", turn: batchCheckpoint.turnCount, content: invocation.content,
      }, undefined, facts);
      for (const id of callIds) usedToolCallIds.add(id);
    }
    const finishWarning = await auditFailureEvent();
    if (finishWarning) yield finishWarning;
    yield await emit("ModelInvocationCompleted", {
      invocationId: frame.invocationId,
      toolCallCount: invocation.toolCalls.length,
      usage,
      stopReason: invocation.stopReason,
      durationMs: invocationFinishedAt - startedAt,
    });

    // 截止或父任务暂停时只保留用量。允许接续的子任务不能看到一轮虚构的取消回执。
    if (expired && !interrupts.aborted) return yield* onDeadline();
    // 取消优先于协议报错。异常、越权和重号调用都不能进入恢复历史，也不能合成取消配对。
    if (interrupted && interrupts.paused) return yield* finish({ reason: "ABORTED_STREAMING" });
    if (interrupts.aborted && (expired || invalidReply)) {
      return yield* finish({ reason: "ABORTED_STREAMING" });
    }
    if (invocation.replyIssue) {
      const safeMessage = {
        MODEL_STREAM_INCOMPLETE: "模型响应未完整结束，保留已收到的内容，未执行本轮工具。",
        MODEL_EMPTY_REPLY: "模型结束了响应，但没有提供正文或工具调用。",
        MODEL_INVALID_USAGE: "模型返回的用量无效，仅记录已确认的用量，未执行本轮工具。",
        MODEL_UNEXPECTED_STOP: "模型没有给出可继续执行或正常结束的停止原因，未执行本轮工具。",
      }[invocation.replyIssue];
      const error = makeError({
        code: invocation.replyIssue, source: "MODEL_PROVIDER", category: "PROTOCOL",
        retryability: "AFTER_USER_ACTION", sideEffectState: "NO_EFFECT", safeMessage,
      });
      // 纯文本异常仍可在失败说明中展示已见前缀。工具轮缺尾时正文可能声称未投递的操作已经完成。
      if (invocation.replyIssue !== "MODEL_STREAM_INCOMPLETE" || complete) {
        lastAssistantText = textOf(invocation.content) ?? lastAssistantText;
      }
      yield await emit("RuntimeErrorOccurred", { error, invocationId: frame.invocationId });
      return yield* finish({ reason: "MODEL_ERROR", error });
    }

    // 本地兜底估算无法检验端点的精确计数承诺。真实计费比较必须包含缓存用量。
    for (const o of observations) {
      if (!o) continue;
      if (o.disposition === "RECORD" && driftAnnounced.has(o.field)) continue;
      driftAnnounced.add(o.field);
      yield await emit("EndpointBehaviorDrift", {
        field: o.field,
        declared: o.declared,
        observed: o.observed,
        disposition: o.disposition,
      });
      if (o.disposition === "FAIL_FAST") {
        /**
         * 【定】不得静默继续（§8.6 不变量 4）。
         *
         * FAIL_FAST 的两条规则都有同一个性质：**继续跑会让后续失败
         * 离成因很远**。配对校验开始生效时，每一次疏漏都变成硬失败；
         * token 口径失准时，D-05 的激进 Compact 失去可靠触发点。
         */
        const err = makeError({
          code: "ENDPOINT_BEHAVIOR_DRIFT",
          source: "MODEL_PROVIDER",
          category: "PROTOCOL",
          retryability: "NEVER",
          sideEffectState: "NO_EFFECT",
          safeMessage: new EndpointDriftError(o).message,
        });
        yield await emit("RuntimeErrorOccurred", { error: err, invocationId: frame.invocationId });
        return yield* finish({ reason: "MODEL_ERROR", error: err });
      }
    }

    // 形状适配器已省略工具声明，仍须拦住不遵守约束的返回，不能让工具块进入恢复路径。
    if (summaryViolation) {
      return yield* finish({ reason: "BUDGET_EXHAUSTED" });
    }
    if (duplicateId) {
      const error = makeError({
        code: "MODEL_DUPLICATE_TOOL_CALL_ID", source: "MODEL_PROVIDER", category: "PROTOCOL",
        retryability: "NEVER", sideEffectState: "NO_EFFECT",
        safeMessage: "模型重复使用了本次运行中的工具调用 ID，无法可靠配对，本批未执行。",
      });
      yield await emit("RuntimeErrorOccurred", { error, invocationId: frame.invocationId });
      return yield* finish({ reason: "MODEL_ERROR", error });
    }

    // 流式中断：半截内容不进入后续 Context，未闭合的 call 已被适配器丢弃。
    if (interrupted) {
      // 已发出但无 result 的 tool_use 在此合成 —— 三条中断路径之一。
      if (invocation.toolCalls.length > 0) {
        const synthesized = invocation.toolCalls.map(
          (c): ModelContent => ({
            type: "tool_result",
            toolCallId: c.toolCallId,
            content: JSON.stringify({
              status: "INTERRUPTED",
              reason: "模型响应流被中断，该工具未执行",
              sideEffectState: "NOT_STARTED",
            }),
            isError: true,
          }),
        );
        // 保留协议要求的原始推理和已闭合调用。流式正文仅供诊断，不能覆盖上次完整交接或进入下次请求。
        const content = invocation.content.filter((part) => part.type === "reasoning" || part.type === "tool_call");
        // 不分两次提交，否则崩在中间会把已取消的调用变成恢复时待投递的调用。
        const turn = state.turnCount + 1;
        // 用户仍可恢复 CANCELLED。保留配对就占一个轮号，但未执行工具不计工具次数。
        state = { ...state, turnCount: turn, budgetUsage: { ...state.budgetUsage, turns: turn },
          modelErrorRetries: 0, outputLimitRecoveries: 0, maxOutputTokensOverride: undefined };
        lastSequence = await ports.transcript.append({
          runId, kind: "MESSAGE", createdAt: now(),
          message: { role: "assistant", origin: "MODEL", turn, content },
          pairedToolResult: { role: "user", origin: "TOOL", turn, content: synthesized },
          pairedFacts: snapshotFacts(),
        });
      }
      return yield* finish({ reason: "ABORTED_STREAMING" });
    }

    // 没有正文且耗尽输出，或存在截断的工具块，都不把这一轮交给执行器。
    if (emptyOutput || truncatedToolCall) {
      if (!summaryOnly && state.outputLimitRecoveries < spec.agentSpec.loopPolicy.maxOutputLimitRecoveries) {
        const attempt = state.outputLimitRecoveries + 1;
        yield await emit("RuntimeErrorOccurred", {
          invocationId: frame.invocationId,
          error: makeError({
            code: truncatedToolCall ? "MODEL_TOOL_CALL_TRUNCATED" : "MODEL_OUTPUT_EATEN_BY_REASONING",
            source: "MODEL_PROVIDER",
            category: "CAPACITY",
            retryability: "AFTER_ENVIRONMENT_CHANGE",
            sideEffectState: "NO_EFFECT",
            safeMessage: truncatedToolCall
              ? `工具调用批次不完整（stop_reason=${invocation.stopReason}，丢弃 ${invocation.droppedToolCalls ?? 0} 个未闭合调用），` +
                `没有执行，也不按「完成」结算；第 ${attempt} 次抬高输出上限重试`
              : `输出预算被推理吃光（stop_reason=max_tokens 且正文为空），第 ${attempt} 次抬高上限重试`,
          }),
        });
        state = nextState(
          state,
          {
            budgetUsage: usageAfter,
            outputLimitRecoveries: attempt,
            maxOutputTokensOverride: (state.maxOutputTokensOverride ?? frame.reservedOutputTokens) * 4,
          },
          { reason: "OUTPUT_LIMIT_RECOVERY", attempt },
        );
        lastSequence = await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), now()));
        yield await emit("LoopContinued", { transition: state.transition as Continue });
        continue;
      }
      return yield* finish({ reason: "CONTEXT_EXHAUSTED" });
    }

    // 工具轮可能只有调用块，不清空上一轮的交接说明。
    if (outcome) {
      return yield* finish(
        outcome.kind === "SUCCESS" ? { reason: "COMPLETED" } : { reason: "COMPLETED_WITH_LIMITS" },
        outcome,
      );
    }

    if (pauseGoal) return { terminal: { reason: "PAUSED" } };
    if (complete) {
      state = nextState(state, { messages, ...batchCheckpoint, modelErrorRetries: 0, outputLimitRecoveries: 0,
        maxOutputTokensOverride: undefined }, goal?.pending === "CONTINUE"
        ? { reason: "GOAL_CONTINUATION", detail: goal.reason!, count: goal.continuations }
        : { reason: "NEXT_TURN" });
      yield await emit("LoopContinued", { transition: state.transition as Continue });
      continue;
    }

    // ── ④ 执行 ActionBatch。等人不计入 active，进度事件仅供展示。
    // 余量扣除当前模型响应。换段前逐渐缩小回执，同时保证软限附近仍能取回有效的分页。
    // 额外两倍单条预算让临近软限时仍有约四分之一单条额度，真正的硬限始终优先。
    const untilRotation = compiled.untilRotation === undefined ? Infinity
      : compiled.untilRotation + 2 * spec.agentSpec.contextPolicy.inlineToolResultLimitTokens;
    // 连续无收益时限制新增回执，优先让出空间给阶段交接及后续真实测量。
    const headroom = Math.max(0, Math.min(untilRotation, inputLimit - compiled.count.tokens) - usage.outputTokens);
    const batchOutcome = yield* executeRunBatch(invocation.toolCalls, frame.invocationId, {
      turn: batchCheckpoint.turnCount,
      remainingTokens: Math.max(0, inputLimit - compiled.count.tokens),
      modelOutputTokens: usage.outputTokens,
      contextHeadroomTokens: consecutiveNoGain >= NO_GAIN_LIMIT ? Math.min(headroom, 8_192) : headroom,
      runId, spec, ports, registry, evidence, lastSequence, messages: state.messages,
      signal: interrupts.signal, jobs: interrupts.jobs, approvalDecider: deps.approvalDecider, workspaceRoot: deps.workspaceRoot,
      onEvent(event) {
        lastSequence = event.sequence;
        active.observe(event);
      },
    });

    // 工具结果一旦配对，恢复就不会再次执行这一批。此时拒批、验证、预算和
    // 阻塞必须已经与结果一起持久化，避免丢失事实后把未完成任务结算为成功。
    const mustRecover = batchOutcome.recoveryItems.some((item) => item.blocksRun);
    if (mustRecover) {
      // 人工决定会覆盖这一组全部未知副作用，不能让需要核实的后台任务隐藏在段内。
      await closeJobs("PAUSE");
    }
    const part = summarizeBatch(batchOutcome, registry);
    const { checkpoint, consecutiveFailures } = progress.settle([part], state.consecutiveFailures, mustRecover);
    const settled = {
      turnCount: batchCheckpoint.turnCount,
      consecutiveFailures,
      budgetUsage: { ...batchCheckpoint.budgetUsage, activeWallClockMs: activeNow() },
    };
    if (goal) {
      goal = goalAfterResults(goal, batchOutcome.results, settled.turnCount, invocation.toolCalls, registry, receipts);
    }
    const paired = snapshotFacts(settled);
    if (mustRecover) paired.recoveryCheckpointId = ports.ids.next("recovery");
    messages = await appendAndPush(messages, {
      role: "user",
      origin: "TOOL",
      turn: settled.turnCount,
      receiptLabels: receipts?.labels(settled.turnCount),
      content: batchOutcome.results,
    }, checkpoint, paired);

    if (paired.recoveryCheckpointId) {
      const { recoveryCheckpointId } = paired;
      yield await emit("RecoveryRequired", { items: recoveryItems.length, recoveryCheckpointId });
      return { terminal: { reason: "RECOVERY_REQUIRED", recoveryItems, recoveryCheckpointId } };
    }
    if (batchOutcome.aborted) {
      state = { ...state, messages, ...settled };
      return yield* finish({ reason: "ABORTED_TOOLS" });
    }

    if (checkpoint?.pending && checkpoint.pending.repeats >= NO_PROGRESS_THRESHOLD) {
      state = { ...state, messages, ...settled };
      return yield* stopForNoProgress(checkpoint.pending);
    }

    // ── ⑤ 构造下一轮完整状态，显式写明原因（循环纪律第 1、2 条）
    state = nextState(
      state,
      {
        messages,
        ...settled,
        modelErrorRetries: 0,
        outputLimitRecoveries: 0,
        maxOutputTokensOverride: undefined,
      },
      { reason: "NEXT_TURN" },
    );
    yield await emit("LoopContinued", { transition: state.transition as Continue });
  }
}

/**
 * 助手回合里的可见正文。
 *
 * 【定】只取 text 块，不取 reasoning。推理块是模型的草稿，不是它对用户的交代 ——
 * 把草稿当成 summary 呈现，既泄露了不该呈现的中间态，也往往答非所问。
 *
 * 返回 undefined 表示这一回合没有正文（纯 tool_call），调用方据此保留上一轮的值。
 */
function textOf(content: ModelContent[]): string | undefined {
  const text = content
    .filter((c): c is Extract<ModelContent, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : undefined;
}

function wallKind(
  t: Terminal,
): "BUDGET_EXHAUSTED" | "CONTEXT_EXHAUSTED" | "QUOTA_EXHAUSTED" | "CANCELLED" | "FAILED" {
  switch (t.reason) {
    case "BUDGET_EXHAUSTED":
    case "MAX_TURNS":
      return "BUDGET_EXHAUSTED";
    case "CONTEXT_EXHAUSTED":
      return "CONTEXT_EXHAUSTED";
    case "QUOTA_EXHAUSTED":
      return "QUOTA_EXHAUSTED";
    case "ABORTED_STREAMING":
    case "ABORTED_TOOLS":
      return "CANCELLED";
    /**
     * 【定】无进展归 BUDGET_EXHAUSTED，不归 FAILED。
     *
     * 「模型在原地打转，我们把它停了」是一次**主动的资源保护**，
     * 与「工具挂了 / 端点报错」不是同一类事。判成 FAILED 会让
     * 用户以为出了故障去排查，而实际上该做的是换个说法重来。
     */
    case "NO_PROGRESS":
      return "BUDGET_EXHAUSTED";
    default:
      return "FAILED";
  }
}

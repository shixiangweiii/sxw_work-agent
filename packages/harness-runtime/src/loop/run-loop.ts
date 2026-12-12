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
import type { RunSpec } from "../types/run.js";
import type { ContextMessage } from "../types/transcript.js";
import type { ModelContent } from "../types/context.js";
import type { RunId } from "../types/ids.js";
import type { RuntimePorts } from "../ports/index.js";
import { compileFrame } from "../context/compile.js";
import { executeBatch, type BatchOutcome } from "../action/settle-batch.js";
import { settleOutcome, settleWallOutcome } from "../verification/settle-outcome.js";
import { ToolRegistry } from "../tool-runtime/index.js";
import type { ApprovalDecider, VerificationResult } from "../types/tool.js";
import type { ArtifactCheckFact, CompletionSignalFact, RecoveryItem, ResumableRunFacts } from "../types/run.js";
import { makeActionFactEntry, makeReceiptEntry, makeRunFactsEntry } from "../transcript/index.js";
import { budgetVerdicts, hardLimitIsTurns, type BudgetVerdict } from "../budget/index.js";
import { readBudgetState, type BudgetCheckpoint, type BudgetState } from "../budget/policy.js";
import { DriftDetector, EndpointDriftError } from "../model/capability/drift-detector.js";
import { RunInterrupts } from "./interrupt/index.js";
import { NO_PROGRESS_THRESHOLD, ProgressGuard, type ProgressCheckpoint } from "./progress-guard.js";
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
  /** 首段创建事务已持久化的用户任务，不能在 RunStarted 后再次追加。 */
  initialTask?: ContextMessage;
  /** 恢复时按完整历史初始化。Compact 只影响模型可见上下文，不改变回执归属。 */
  usedToolCallIds?: Set<string>;
  initialProgress?: ProgressCheckpoint;
  budget?: BudgetState;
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
  statusCommitted?: boolean;
}

export function taskMessage(task: string): ContextMessage {
  return { role: "user", origin: "USER", turn: 0, content: [{ type: "text", text: task }] };
}

export async function* runLoop(
  deps: RunLoopDeps,
): AsyncGenerator<RunEvent, RunLoopResult> {
  const { ports, spec, runId, interrupts } = deps;
  const budget = deps.budget ?? readBudgetState(spec);
  const { budgets, policy, summaryOnly } = budget;
  const registry = new ToolRegistry(spec.agentSpec.toolSnapshots);
  const usedToolCallIds = deps.usedToolCallIds ?? new Set<string>();
  const now = (): number => ports.clock.now();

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
    lastSequence = await ports.transcript.nextSequence(runId, lastSequence);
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
    complete = false,
  ): Promise<ContextMessage[]> => {
    lastSequence = await ports.transcript.append({
      runId,
      kind: "MESSAGE",
      message,
      ...(checkpoint ? { meta: { progress: checkpoint } } : {}),
      pairedFacts,
      ...(complete ? { budgetTransition: { from: "RUNNING", to: "COMPLETED" } as const } : {}),
      createdAt: now(),
    });
    return [...messages, message];
  };

  // ── 累积的事实。它们不进 LoopState（D-20：大对象外置），
  //    但 outcome 结算要用，所以随循环持有。
  // 【定】resume 时必须从上次的事实接着累计，不能从空数组重新开始 ——
  //    否则上一段跑出来的 Verification 与未销账的 RecoveryItem 全部蒸发。
  const verifications: VerificationResult[] = [...(deps.resumeFrom?.verifications ?? [])];
  const recoveryItems: RecoveryItem[] = [...(deps.resumeFrom?.recoveryItems ?? [])];
  // 阶段 3 S8：第二层 Verification 的事实。与 verifications 分开累计，
  // 理由见 ResumableRunFacts.artifactChecks 的注释（结算映射按 role 分流）。
  const artifactChecks: ArtifactCheckFact[] = [...(deps.resumeFrom?.artifactChecks ?? [])];
  // ADR-0019 B：工具陈述的完成信号。同样从上一段接着累计 —— 它决定结算拿不拿得到 SUCCESS。
  const completionSignals: CompletionSignalFact[] = [...(deps.resumeFrom?.completionSignals ?? [])];

  /**
   * 模型最后说的那段话，用来填 `RunOutcome.summary`。
   *
   * 在此之前 `SettleInput.summary` 字段在、三个调用点一个都没传，于是模型那段
   * 「我做了什么」或「我做不了，原因如下」既不进 outcome，CLI 也就打不出来 ——
   * 用户看到的只有一个孤零零的 `SUCCESS`。2026-08-24 的实跑里模型正确地
   * 拒绝了一个无工具可用的任务，终端照样打 `COMPLETED / SUCCESS`。
   *
   * 【定】这里只补 summary，**不动 `outcome.kind` 的值域**。
   * 「模型明确声明做不了」该不该有独立的 kind，是 R-7 与 U-8 的合并设计题
   * （`outcome.kind` 要不要区分「是谁没做成」），拍板前不得在代码里固化任一候选。
   * 但即便 kind 判不准，人也应该能从 outcome 里读到究竟发生了什么 —— 这就是这一行的价值。
   */
  let lastAssistantText: string | undefined;

  /**
   * ── R-2：墙钟拆分 ────────────────────────────────────────────────────
   *
   * V05 §16.1【定】`maxActiveWallClockMs` 只累计「RUNNING 且有在途步骤」的
   * 时间，`WAITING_*` 不累计 —— 等审批一小时不该把预算耗光。
   *
   * 阶段 1 用 `now() - startedAt` 顶替，在单进程、无人值守的验收脚本里
   * 看不出差别。跨进程之后它 100% 出问题：`startedAt` 由 RUN_META 原样继承，
   * 于是「今晚关机、明早 resume」的那一整夜全被算成 active，
   * 默认 10 分钟的墙一撞就穿。
   *
   * 算法：active = 上一段继承来的累计值 ＋ 本段已跑的时间 − 本段等待的时间。
   *   · 段边界天然把关机时间排除在外（新段的 segmentStartedAt 是 now()）；
   *   · 段内的等待由 Approval 事件对夹出来。
   */
  const segmentStartedAt = now();
  const inheritedActiveMs = deps.resumeFrom?.budgetUsage.activeWallClockMs ?? 0;
  let waitedMs = 0;
  let waitingSince: number | undefined;

  /**
   * 【定】末项判的是 `waitingSince !== undefined`，**不是真值**。
   *
   * 它此前写的是 `waitingSince ? …… : 0` —— 与十几行外那两处
   * `waitingSince !== undefined` 的判定不同构。时间戳恒为正数所以今天等价，
   * 但「等价」靠的是 `Date.now()` 不会返回 0 这个外部事实，
   * 而这个表达式的语义是「现在有没有一段没闭合的等待」——
   * 那是一个 `undefined` 检查，不是一个真值检查。
   */
  const activeNow = (): number =>
    inheritedActiveMs +
    (now() - segmentStartedAt) -
    waitedMs -
    (waitingSince !== undefined ? now() - waitingSince : 0);

  /** U-5：软限每条轴只报一次，见下面消费点的说明。 */
  const softLimitAnnounced = new Set(deps.resumeFrom?.budgetWarnings);

  /**
   * ── U-1：漂移检测接线 ────────────────────────────────────────────────
   *
   * 在此之前 `DriftDetector` 只被 export、从未实例化，`EndpointBehaviorDrift`
   * 事件从未发出 —— §8.6 不变量 4「实际行为与声明不符时不得静默继续」
   * 在运行时**没有任何载体**。
   *
   * 它是 §24.6「端点能力回归 ＋ DeepSeek 对照」的前置：对照测试的全部意义
   * 建立在能观测到漂移上，不接线的话对照跑了也读不出东西。
   *
   * 【定】主循环持有它，但**不读 profile** —— 它读的是 detector 返回的
   * observation，端点声明的比对发生在 detector 内部。循环纪律第 5 条
   * （本文件不得出现 `profile.`）因此仍然成立。
   */
  const drift = new DriftDetector(ports.protocol.profile);

  // 只在批结算后比较观察内容。恢复窗口来自原始 transcript，不受 Compact 影响。
  const progress = new ProgressGuard(deps.initialProgress);
  /**
   * 每个字段只报一次。
   *
   * 与 U-5 的软限同一条理由：一个持续存在的偏差会**每轮**重发同一条事件，
   * 而刷屏的信号等于没有信号。FAIL_FAST 那一档不受影响 —— 它只会发生一次。
   */
  const driftAnnounced = new Set<string>();

  let state: LoopState = {
    messages: deps.initialMessages ?? [],
    turnCount: deps.resumeFrom?.turnCount ?? 0,
    consecutiveFailures: deps.resumeFrom?.consecutiveFailures ?? 0,
    // 【定】V05 §18.4：resume 保留预算使用。startedAt 也必须继承 ——
    // 重置它等于把墙钟清零，一次 crash + resume 就能白拿一整个预算周期。
    budgetUsage: deps.resumeFrom?.budgetUsage ?? {
      turns: 0,
      modelCalls: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      billedInputTokens: 0,
      activeWallClockMs: 0,
      startedAt: now(),
    },
    maxOutputTokensOverride: summaryOnly ? undefined : deps.resumeFrom?.retries?.maxOutputTokensOverride,
    modelErrorRetries: deps.resumeFrom?.retries?.model ?? 0,
    outputLimitRecoveries: deps.resumeFrom?.retries?.output ?? 0,
    transition: undefined,
  };

  // 主循环、取消、阻塞和终态都保留同一组累计事实，包括恢复分支计数。
  const snapshotFacts = (
    checkpoint: Pick<LoopState, "turnCount" | "budgetUsage" | "consecutiveFailures"> = state,
  ): ResumableRunFacts => ({
    turnCount: checkpoint.turnCount,
    consecutiveFailures: checkpoint.consecutiveFailures,
    budgetUsage: checkpoint.budgetUsage,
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

  // 首次启动才写入任务消息；resume() 时它已经在 transcript 里。
  if (!deps.initialMessages) {
    yield await emit("RunStarted", {
      task: spec.input.task,
      endpointId: String(spec.agentSpec.model.endpointId),
      modelId: spec.agentSpec.model.modelId,
      // 【定】读**冻结的那一份**（ADR-0012 二次评审 P2-5）。事件流是 trace 的
      // 唯一内容，少了它，拿到一份 JSONL 的人答不出「这个 Run 当时有没有沙箱」。
      executionPrivilege: executionPrivilegeOf(spec.agentSpec),
    });
    state = {
      ...state,
      messages: deps.initialTask ? [deps.initialTask] : await appendAndPush(state.messages, taskMessage(spec.input.task)),
    };
  }

  /**
   * 【定】所有出口都经过这里 —— 事实落盘与 outcome 结算是同一个动作的两半。
   *
   * 它是 generator 而不是普通 async 函数，唯一原因是要 yield `LoopTerminated`（U-4）。
   * 调用点因此是 `return yield* finish(...)`，不是普通的 await 调用。
   *
   * ── 为什么非得发这条事件 ─────────────────────────────────────
   *
   * §19.2 说「Trace 里能直接读出走了哪条路径」。在此之前这句话对 continue 成立
   * （LoopContinued 带具名 reason），对**终止**不成立 —— 终止原因只存在于
   * generator 的返回值里，只有直接 await 这个 generator 的调用方看得到。
   * Trace sink 看不到，于是一份落盘的 trace 恰好缺最重要的那一行。
   *
   * 循环纪律第 2 条要求「每个 return 是具名 Terminal」；这条事件是那条纪律
   * 在可观测侧的落点，不是可选的装饰。
   */
  async function* finish(terminal: Terminal, committed = false): AsyncGenerator<RunEvent, RunLoopResult> {
    const settleInput = {
      verifications,
      recoveryItems,
      artifactChecks,
      completionSignals,
      summary: lastAssistantText,
    };
    const outcome =
      terminal.reason === "COMPLETED" || terminal.reason === "COMPLETED_WITH_LIMITS"
        ? settleOutcome(settleInput)
        : settleWallOutcome(wallKind(terminal), settleInput);

    if (summaryOnly && outcome.kind === "SUCCESS") outcome.kind = "COMPLETED_WITH_LIMITS";
    yield await emit("LoopTerminated", { terminal, outcome });
    if (!committed) await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), now()));
    return { terminal, outcome, ...(committed ? { statusCommitted: true } : {}) };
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
      checkpoint = {
        checkpointId: ports.ids.next("budget"),
        blocked: hits.flatMap(({ axis }) => axis === "consecutiveFailures" ? [] : [axis]),
        createdAt: now(), revision: budget.revision,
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
      return { terminal: { reason: "BUDGET_REQUIRED", checkpoint }, statusCommitted: true };
    }
    return yield* finish(hardLimitIsTurns(first)
      ? { reason: "MAX_TURNS", turnCount: state.turnCount } : { reason: "BUDGET_EXHAUSTED" });
  }

  async function* finishOnCallDeadline(total: boolean): AsyncGenerator<RunEvent, RunLoopResult> {
    // 定时器与系统时钟精度可能不同，事件必须反映实际触发 deadline 的那条轴。
    const activeWallClockMs = total ? activeNow() : Math.max(activeNow(), budgets.maxActiveWallClockMs);
    state = { ...state, budgetUsage: { ...state.budgetUsage, activeWallClockMs } };
    const verdicts = budgetVerdicts({
      usage: state.budgetUsage, consecutiveFailures: state.consecutiveFailures, budgets, policy,
      now: total ? Math.max(now(), state.budgetUsage.startedAt + budgets.maxTotalWallClockMs!) : now(),
    });
    return yield* onHardLimit(verdicts.filter((v) => v.kind === "HARD"));
  }

  // ════════════════════════════════════════════════════════ while(true)

  async function* stopForNoProgress(alert: ProgressSignal): AsyncGenerator<RunEvent, RunLoopResult> {
    yield await emit("NoProgressDetected", alert);
    return yield* finish({ reason: "NO_PROGRESS", toolName: alert.toolName, repeats: alert.repeats });
  }

  while (true) {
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
      for (const content of pending) {
        // 【定】插话不得创建 Grant、改变 Policy、批准 Action。
        // 它只是一条 USER_PROVIDED 的消息。
        state = {
          ...state,
          messages: await appendAndPush(state.messages, {
            role: "user",
            origin: "USER",
            turn: state.turnCount,
            content: [{ type: "text", text: `[执行中插话] ${content}` }],
          }),
        };
        yield await emit("InterjectionAccepted", { content });
      }
    }

    if (interrupts.aborted) return yield* finish({ reason: "ABORTED_TOOLS" });

    /**
     * ── 预算判定。【定】不得由模型决定忽略（不变量 11）。
     *
     * R-1：判定收进 `checkBudgets()` 纯函数，八条轴一次全查。在此之前
     * 这里只比三个数，另外五条轴有声明、无读取点 —— 模型绕不过 turns，
     * 却可以在一轮里发起任意多次工具调用、烧任意多 token。
     *
     * R-2：`activeWallClockMs` 现在是**累计值**（见下面的 `activeNow()`），
     * 不再是 `now() - startedAt`。后者会把等审批的时间、以及跨进程 resume
     * 之间关机的那一整夜都算进来 —— 隔夜 resume 会在第一次迭代就撞墙。
     */
    const budgetState = { ...state.budgetUsage, activeWallClockMs: activeNow() };
    const verdicts = budgetVerdicts({
      usage: budgetState,
      consecutiveFailures: state.consecutiveFailures,
      budgets, policy,
      now: now(),
    });

    state = { ...state, budgetUsage: budgetState };
    const hard = verdicts.filter((verdict) => verdict.kind === "HARD");
    if (hard.length) return yield* onHardLimit(hard);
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

    yield await emit("TurnStarted", { turn: state.turnCount + 1 });

    // ── ① 上下文治理
    const compiled = await compileFrame(state.messages, {
      protocol: ports.protocol,
      ids: ports.ids,
      policy: spec.agentSpec.contextPolicy,
      systemPrompt: spec.agentSpec.systemPrompt,
      history: spec.input.history,
      historyOmitted: spec.input.historyOmitted,
      timezone: spec.agentSpec.timezone,
      // ADR-0012：UNRESTRICTED 档要在受信事实里如实告诉模型（见 compile.ts）。
      executionPrivilege: executionPrivilegeOf(spec.agentSpec),
      fixedOverheadTokens: summaryOnly ? 0 : registry.fixedOverheadTokens(),
      summaryOnly,
      resources: ports.resources,
      // 输出预算恢复的落点：抬高的上限必须真的进到这一次请求里，
      // 否则「抬高上限重试」就是拿同样的 max_tokens 再撞一次同一堵墙。
      // 总结只额外授权一轮，不能借此提高累计输出限额。
      reservedOutputTokensOverride: summaryOnly && budgets.maxOutputTokens !== undefined
        ? Math.min(spec.agentSpec.contextPolicy.reservedOutputTokens, budgets.maxOutputTokens - state.budgetUsage.outputTokens)
        : state.maxOutputTokensOverride,
      runId,
      now: now(),
      /**
       * 决 3：模型看到的「当前时间」冻结在本执行段的起始时刻。
       *
       * 跨进程 resume 时 segmentStartedAt 会重新取，所以隔夜恢复看到的是
       * 恢复当天 —— 冻到 Run 级会让产物写上启动那天的日期。
       */
      timeFactAt: segmentStartedAt,
    });

    if (compiled.compactionApplied.length > 0) {
      /**
       * R-6 的落地点：把压缩结果真的写进 transcript 与 state.messages。
       *
       * 修复前这两件事都没做 —— ContextCompacted 事件照发，但 state.messages
       * 原封不动，下一轮又从完整历史开始。事件流上看压缩生效了，实际没有。
       *
       * ── 顺序：原子落 boundary snapshot，再改内存 ─────────────────
       *
       * 与循环纪律第 3 条同构。崩在中间时，transcript 只可能与内存一致或领先，
       * 反过来则会丢掉一段只存在于内存里的压缩结果。
       *
       * 【定】summary 与 kept 必须住在**同一条** COMPACT_BOUNDARY payload。
       * 拆成「先 boundary、再逐条 append kept」会产生一个真实崩溃窗口：最新
       * boundary 已经遮蔽旧历史，而 kept 只写了一部分。单条 SQLite INSERT
       * 要么完整出现、要么完全不出现，resume 才只会看到旧世界或完整新世界。
       */
      if (compiled.compactedMessages) {
        /**
         * 【定】只有**真的丢了消息**（compactSummary 存在）才写 boundary。
         *
         * boundary 的语义是「它之前的内容已被摘要取代」。没丢任何消息时
         * 没有东西被取代，写它是错的。
         *
         * 那「只剥了推理块」这种情况怎么办？答案是**什么都不用做**：
         * transcript 保留完整原文（§18.5「boundary 之前的原文保留供 Trace 与
         * Replay 使用」本来就是这个意思），而剥离是一个纯粹的预算决定，
         * resume 之后 compileFrame 会按当时的阈值重新算一遍。
         * 把它记进 transcript 反而是把一次临时决定固化成了历史事实。
         */
        if (compiled.compactSummary && compiled.compactKept) {
          lastSequence = await ports.transcript.append({
            runId,
            kind: "COMPACT_BOUNDARY",
            compactSummary: compiled.compactSummary,
            compactKept: compiled.compactKept,
            createdAt: now(),
          });
        }
        state = { ...state, messages: compiled.compactedMessages };
        // 只有恢复索引、boundary 与内存状态都成功后，才宣告 Compact 已提交。
        for (const rec of compiled.compactionApplied) {
          yield await emit("ContextCompacted", {
            freedTokens: rec.freedTokens,
            reason: rec.reason,
            removedMessageCount: rec.removedMessageCount ?? 0,
            removedToolResultCount: rec.removedToolResultCount ?? 0,
            ...(rec.recoveryIndexRef === undefined
              ? {}
              : { recoveryIndexRef: rec.recoveryIndexRef }),
          });
        }
      }
    }

    if (compiled.status === "COMPACTION_INSUFFICIENT") {
      /**
       * D-05：超硬限一律不发（R-3）。
       *
       * 修复前这个分支只在「irreducible 也超限」时才走到，其余情况**照常发出** ——
       * 一个超长用户输入压不掉、帧仍然超硬限，却被当成正常帧发给 Provider。
       * 现在超硬限就是超硬限，`irreducibleExceedsHardLimit` 只决定
       * 「还能不能靠压缩救」，不决定发不发。
       *
       * `used` 直接用 irreducibleTokens：**不再叠加 fixedOverheadTokens**。
       * 那是 R-3 的第二层错误 —— computeIrreducible 内部已经按计数路径
       * 决定过要不要含工具开销了，外面再加一次就是同一笔算两遍。
       */
      yield await emit("BudgetHardLimitReached", {
        axis: "contextTokens",
        used: compiled.irreducibleTokens,
        limit: spec.agentSpec.contextPolicy.hardInputLimitTokens,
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

    const frame = compiled.frame;
    yield await emit("ContextFrameCompiled", {
      frameId: frame.id,
      invocationId: frame.invocationId,
      items: frame.items.length,
      totalTokens: compiled.totalTokens,
      fixedOverheadTokens: compiled.fixedOverheadTokens,
      compacted: compiled.compactionApplied.length > 0,
      ...(frame.history ? { history: frame.history } : {}),
      // 【定】不可信内容流入是**审计事实**，必须落在 Trace 上（见事件类型的注释）。
      // 这里只是把 compile 已经算好的摘要转述出去 —— 循环不做任何 trust 判定。
      trust: {
        hasExternalUntrusted: frame.trustSummary.hasExternalUntrusted,
        untrustedItems: frame.trustSummary.counts.EXTERNAL_UNTRUSTED,
      },
    });

    // ── ② 调模型
    const request = ports.protocol.buildRequest(frame);
    const startedAt = now();
    const audit = new FailOpenModelInvocationAudit(
      ports.modelAudit,
      {
        runId,
        invocationId: frame.invocationId,
        frameId: frame.id,
        turn: state.turnCount + 1,
        endpointProfileVersion: frame.endpointProfileVersion,
        modelId: request.modelId,
        startedAt,
        // 图像字节不进审计（CU-8，见 omitLiveImageBytes）；其余逐字是实际请求。
        requestBody: omitLiveImageBytes(request.body, frame.liveImages),
      },
      now,
      spec.origin.kind !== "EVAL",
    );
    const auditFailureEvent = async (): Promise<RunEvent | undefined> => {
      const failure = audit.takeFailure();
      if (!failure) return undefined;
      return emit("ModelInvocationAuditFailed", {
        invocationId: frame.invocationId,
        stage: failure.stage,
        message: failure.message,
      });
    };
    const openWarning = await auditFailureEvent();
    if (openWarning) yield openWarning;

    /**
     * ── C1：给在途模型调用挂预算 deadline ────────────────────────────────
     *
     * 【定】不挂的话，`maxActiveWallClockMs` 的真实语义是
     * **「至少 N 毫秒、上不封顶」** —— 预算只在循环顶部查一次，
     * 而两次检查之间的那一个模型调用可以跑任意久。
     *
     * 2026-08-28 办公任务实跑：三次 trial 分别在 645 / 809 / 1,011 秒才结算，
     * 限额是 600 秒；其中 trial3 的**最后一次调用单独跑了 613 秒**，
     * 一次调用就超过了整个预算。循环入口的 active 从 404,093ms
     * 一步跳到 806,406ms —— 480s 软限带和 600s 硬限带被同一次调用一起跨过，
     * 所以连软限提醒都没发出过。
     *
     * `stepSignal()` 早就写好了（`loop/interrupt/index.ts`），
     * 它此前属于「已声明未接线」，这里接上其中一处。
     *
     * 下限取 1ms 而不是 0：额度已经耗尽时也要真的发起再立刻中断，
     * 这样走的仍然是同一条 deadline 分支。若在这里直接返回，
     * 「额度恰好为 0」会变成一条没有判据覆盖的独立路径。
     */
    const remainingActiveMs = budgets.maxActiveWallClockMs - activeNow();
    const remainingTotalMs = budgets.maxTotalWallClockMs === undefined
      ? Infinity : budgets.maxTotalWallClockMs - (now() - state.budgetUsage.startedAt);
    const totalDeadline = remainingTotalMs < remainingActiveMs;
    const remainingMs = Math.min(remainingActiveMs, remainingTotalMs);
    // 不向 Node 定时器传 Infinity 或超过有符号 32 位范围的数。长任务只继承用户取消。
    const callSignal = policy.mode === "UNLIMITED" || remainingMs > 2_147_483_647
      ? interrupts.signal : interrupts.stepSignal(Math.max(1, remainingMs));

    /**
     * 【定】判别式是「用户没取消，但这次调用的 signal 断了」。
     *
     * `interrupts.aborted` 读的是**用户那个 controller**，
     * `callSignal` 是它与 deadline 的 `AbortSignal.any()`。
     * 两者一比就能分清是谁 abort 的 —— 不需要去解析 DOMException 的 name。
     */
    const deadlineHit = (): boolean => !interrupts.aborted && callSignal.aborted;

    let invocation;
    try {
      const stream = ports.model.invoke(request, callSignal, audit.observer);
      while (true) {
        const r = await stream.next();
        const streamWarning = await auditFailureEvent();
        if (streamWarning) yield streamWarning;
        if (r.done) {
          invocation = r.value;
          break;
        }
        const sev = r.value;
        // 循环纪律第 4 条：delta 直接 yield，不进 LoopState。
        if (sev.type === "text_delta") yield await emit("ModelStreamDelta", { text: sev.text });
      }
    } catch (err) {
      // 未拿到 usage 的异常仍消耗一次模型调用；不估算未知的 Token 用量。
      state = { ...state, budgetUsage: { ...state.budgetUsage, modelCalls: state.budgetUsage.modelCalls + 1 } };
      /**
       * 【定】deadline 要在 classifyError 之前分流。
       *
       * 选定端点的客户端把 abort 当预期路径处理（返回 `interrupted: true`
       * 而不是抛），所以正常情况下走不到这里。但 `ModelPort` 是一个接口，
       * 别的实现完全可以抛 AbortError —— 那时若直接 classifyError，
       * 一次预算撞墙会被记成 `MODEL_ERROR`，成因线索当场丢失。
       */
      if (deadlineHit()) {
        const finishedAt = now();
        audit.finish({
          outcome: "INTERRUPTED",
          finishedAt,
          durationMs: finishedAt - startedAt,
          interruptionReason: "DEADLINE",
        });
        const auditWarning = await auditFailureEvent();
        if (auditWarning) yield auditWarning;
        return yield* finishOnCallDeadline(totalDeadline);
      }

      const e = ports.protocol.classifyError(err);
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

    const invocationFinishedAt = now();
    audit.finish({
      outcome: invocation.interrupted ? "INTERRUPTED" : "COMPLETED",
      finishedAt: invocationFinishedAt,
      durationMs: invocationFinishedAt - startedAt,
      result: invocation,
      ...(invocation.interrupted
        ? {
            interruptionReason: deadlineHit()
              ? "DEADLINE" as const
              : interrupts.aborted
                ? "USER_ABORT" as const
                : "PROVIDER_ABORT" as const,
          }
        : {}),
    });
    const finishWarning = await auditFailureEvent();
    if (finishWarning) yield finishWarning;

    const usage = invocation.usage;
    yield await emit("ModelInvocationCompleted", {
      invocationId: frame.invocationId,
      toolCallCount: invocation.toolCalls.length,
      usage,
      stopReason: invocation.stopReason,
      durationMs: invocationFinishedAt - startedAt,
    });

    /**
     * U-1 的两个观测点。
     *
     * 规则 3（token 口径）用的是「编译帧时声明的 totalTokens」与
     * 「端点实际计费的输入量」之差 —— 这正是 2026-08-24 那两次实跑
     * 手工比对出 D-3 的方式。现在它是自动的：同样的偏差再次出现时，
     * 不需要有人恰好去翻日志。
     *
     * ── 【定】第二个参数必须是 `billedInputTokens`，不是 `inputTokens` ──────
     *
     * 这里此前传的是 `usage.inputTokens`，而那是**未命中缓存的增量**，
     * 不是这一帧的输入总量。profile 里就写着该比哪个数：
     * `billedInputFormula: "INPUT_PLUS_CACHE"`；下面 `usageAfter` 那段的【定】
     * 也写着「计费输入含缓存两项。只读 inputTokens 在命中时低估达 85%」——
     * 这一行做的正是它隔了几十行明令禁止的事。
     *
     * 2026-08-28 办公任务实跑 14/14 个 run 都因此打出一条红色的假漂移
     * （预估 3640 vs 实际 230，偏差 1482%），而对 billed 比是 0.14% ——
     * 声明的 EXACT 一直是准的。两个后果都要记：
     *   · 唯一的端点漂移告警变成永久假阳性，**真漂移淹没在噪声里**；
     *   · `countTokensExcludesReasoning: false` 的 profile 走另一条分支，
     *     `deviation > 0.02` 直接 FAIL_FAST —— 任何带前缀缓存的端点接上来
     *     会在第一轮就被打死。这是一颗还没引爆的雷，不只是噪声。
     *
     * 它能躲过 86 条判据，是因为 `verify` 的 `makeUsage()` 把
     * `billedInputTokens` 直接赋成 `inputTokens`、cache 计数恒 0 ——
     * **夹具里这两个数永远相等，选错哪个都测不出来**。判据补在
     * `verify:drift` 的新段，那里的 usage 让两者显式不等。
     */
    for (const o of [
      drift.observeToolCallCount(invocation.toolCalls.length),
      drift.observeTokenAccuracy(frame.totalTokens, usage.billedInputTokens),
    ]) {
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

    /**
     * 【定】它装的是**用量**（`BudgetUsage`），不是限额。
     * 全仓约定 `budgets` = 限额、`usage` = 消耗，而这个变量此前就叫 `budget`
     * —— 几十行外的 `spec.budgets` 正好是它的反面。
     */
    const usageAfter = {
      ...state.budgetUsage,
      modelCalls: state.budgetUsage.modelCalls + 1,
      inputTokens: state.budgetUsage.inputTokens + usage.inputTokens,
      outputTokens: state.budgetUsage.outputTokens + usage.outputTokens,
      // 【定】计费输入含缓存两项。只读 inputTokens 在命中时低估达 85%。
      billedInputTokens: state.budgetUsage.billedInputTokens + usage.billedInputTokens,
      // R-2：累计值，不是 now() - startedAt。等审批的时间与跨段关机的时间
      // 都不算 active（V05 §16.1【定】）。
      activeWallClockMs: activeNow(),
    };

    // 形状适配器已省略工具声明，仍须拦住不遵守约束的返回，不能让工具块进入恢复路径。
    if (summaryOnly && (invocation.toolCalls.length || invocation.content.some((c) => c.type === "tool_call"))) {
      state = { ...state, budgetUsage: usageAfter };
      return yield* finish({ reason: "BUDGET_EXHAUSTED" });
    }
    if (deadlineHit() && policy.onExhausted === "ASK_USER") {
      // 尚未执行任何工具。丢弃截断调用，避免崩在助手消息与合成结果之间时被当成待重试操作。
      state = { ...state, budgetUsage: usageAfter };
      return yield* finishOnCallDeadline(totalDeadline);
    }
    // 在写 assistant 消息和执行任何操作前检查整批。等到下一帧再检查配对时，第二次写入可能已发生。
    for (const { toolCallId } of invocation.toolCalls) {
      if (usedToolCallIds.has(toolCallId)) {
        const error = makeError({
          code: "MODEL_DUPLICATE_TOOL_CALL_ID",
          source: "MODEL_PROVIDER",
          category: "PROTOCOL",
          retryability: "NEVER",
          sideEffectState: "NO_EFFECT",
          safeMessage: "模型重复使用了本次运行中的工具调用 ID，无法可靠配对，本批未执行。",
        });
        state = { ...state, budgetUsage: usageAfter };
        yield await emit("RuntimeErrorOccurred", { error, invocationId: frame.invocationId });
        return yield* finish({ reason: "MODEL_ERROR", error });
      }
      usedToolCallIds.add(toolCallId);
    }

    // 流式中断：半截内容不进入后续 Context，未闭合的 call 已被适配器丢弃。
    if (invocation.interrupted) {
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
        lastAssistantText = textOf(invocation.content) ?? lastAssistantText;
        let msgs = await appendAndPush(state.messages, {
          role: "assistant",
          origin: "MODEL",
          turn: state.turnCount + 1,
          content: invocation.content,
        });
        msgs = await appendAndPush(msgs, {
          role: "user",
          origin: "TOOL",
          turn: state.turnCount + 1,
          content: synthesized,
        });
        state = { ...state, messages: msgs, budgetUsage: usageAfter };
      } else {
        // 这次模型调用已经发生并计费了，中断不改变这个事实。
        state = { ...state, budgetUsage: usageAfter };
      }
      /**
       * 【定】按 abort 的**来源**分流，不要一律记成 ABORTED_STREAMING。
       *
       * 上面合成未配对 tool_result 的逻辑两条路都要走（不变量 8 与谁 abort 无关），
       * 分流只发生在出口这一行。
       */
      if (deadlineHit()) return yield* finishOnCallDeadline(totalDeadline);
      return yield* finish({ reason: "ABORTED_STREAMING" });
    }

    // 推理吃光输出预算：接口成功、无错误码、内容为空。
    // 【定】识别为明确错误条件，而不是正常完成 —— 否则会把空回复
    // 当成模型的正常回答继续推进，产生一次静默的错误决策。
    const emptyOutput =
      invocation.stopReason === "max_tokens" &&
      invocation.toolCalls.length === 0 &&
      invocation.content.every((c) => c.type !== "text" || c.text.trim() === "");
    /**
     * 【定】「0 个 tool call」有两种来源，只有一种是「模型说完了」。
     *
     * 另一种是模型**正在**发起工具调用、而那个块被截断（单次输出上限、参数 JSON 没写完），
     * 适配器按 §8.4 把它丢了。照「不再请求工具即完成」结算，等于把一句被掐断的话当成结论 ——
     * 2026-10-16 live `run_9862d3f92cf9` 就这样结算了一个没有交付物、没有总结的 SUCCESS。
     * 处置与「推理吃光输出预算」同一条路：半截内容不进 Context，抬高上限重试；
     * 重试用完仍然截断 → 具名的撞墙出口，**不是** SUCCESS。
     */
    const truncatedToolCall =
      invocation.toolCalls.length === 0 && (invocation.droppedToolCalls ?? 0) > 0;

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
              ? `模型发起的 ${invocation.droppedToolCalls} 个工具调用不完整（未闭合或参数 JSON 不完整，stop_reason=${invocation.stopReason}），` +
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
      state = { ...state, budgetUsage: usageAfter };
      return yield* finish({ reason: "CONTEXT_EXHAUSTED" });
    }

    // 助手消息落盘
    // 空文本不覆盖上一轮 —— 纯 tool_call 的回合没有正文，但那一轮之前说过的话
    // 仍然是目前对「发生了什么」最好的描述。
    lastAssistantText = textOf(invocation.content) ?? lastAssistantText;
    const batchCheckpoint = {
      turnCount: state.turnCount + 1,
      consecutiveFailures: state.consecutiveFailures,
      budgetUsage: { ...usageAfter, turns: state.turnCount + 1, toolCalls: usageAfter.toolCalls + invocation.toolCalls.length },
    };
    // 有工具时先记账，避免恢复时多领一轮。无工具时必须在通知消费者之前把
    // 末条回复、累计用量和终态一并提交，防止消费完最后一个事件就关机导致重复调用。
    const complete = !!spec.budgetPolicy && invocation.toolCalls.length === 0;
    let messages = await appendAndPush(state.messages, {
      role: "assistant",
      origin: "MODEL",
      turn: batchCheckpoint.turnCount,
      content: invocation.content,
    }, undefined, invocation.toolCalls.length || complete ? snapshotFacts(batchCheckpoint) : undefined, complete);

    // ── ③ 模型不再请求工具 → 结算 outcome，退出
    if (invocation.toolCalls.length === 0) {
      state = {
        ...state,
        messages,
        budgetUsage: { ...usageAfter, turns: state.turnCount + 1 },
        turnCount: state.turnCount + 1,
      };
      /**
       * 【定】这里**只判 kind**，未完成项不经 Terminal 走 —— 见 `Terminal` 的注释。
       *
       * `finish()` 会用同一份输入算出权威 outcome；Terminal 只负责说
       * 「走的是哪条出口」。两者同时装进 `LoopTerminated`，谁多说一句
       * 都会变成第二个可以与另一个矛盾的事实。
       */
      const kind = settleOutcome({ verifications, recoveryItems, artifactChecks, completionSignals }).kind;
      return yield* finish(
        kind === "SUCCESS" && !summaryOnly ? { reason: "COMPLETED" } : { reason: "COMPLETED_WITH_LIMITS" },
        complete,
      );
    }

    // ── ④ 执行 ActionBatch
    let batchOutcome: BatchOutcome;
    const batchGen = executeBatch(
      invocation.toolCalls.map((c) => ({ toolCallId: c.toolCallId, name: c.name, input: c.input })),
      {
        runId,
        invocationId: frame.invocationId,
        registry,
        tools: ports.tools,
        effects: ports.effects,
        redaction: ports.redaction,
        verification: ports.verification,
        approvalDecider: deps.approvalDecider,
        approvalPolicy: spec.agentSpec.approvalPolicy,
        timezone: spec.agentSpec.timezone,
        // 【定】读冻结的那一份，不读「当前设置」。见 ExecutionPrivilege。
        executionPrivilege: executionPrivilegeOf(spec.agentSpec),
        // 决 6：逐 Action 的执行前指纹落 transcript。它是 §18.2 分支二的真正判据。
        recordReceipt: async (receipt) => {
          lastSequence = await ports.transcript.append(makeReceiptEntry(runId, receipt, now()));
        },
        recordActionFact: async (fact) => {
          lastSequence = await ports.transcript.append(makeActionFactEntry(runId, fact));
        },
        ids: ports.ids,
        now,
        signal: interrupts.signal,
        workspaceRoot: deps.workspaceRoot,
        // §11.4：大结果外置。阈值来自**上下文预算**，不是端点协议上限 ——
        // 循环只是把它透传下去，不读端点声明（纪律第 5 条不变）。
        resources: ports.resources,
        inlineResultLimitTokens: spec.agentSpec.contextPolicy.inlineToolResultLimitTokens,
        inlineResultsPerBatchLimitTokens:
          spec.agentSpec.contextPolicy.inlineToolResultsPerBatchLimitTokens,
        // §17 / §10.4：Artifact 登记与第二层 Verification。
        artifacts: ports.artifacts,
        artifactChecks: ports.artifactChecks,
      },
    );

    {
      let r = await batchGen.next();
      while (!r.done) {
        const bev = r.value;
        /**
         * R-2：等审批的那段时间在这里被夹出来。
         *
         * 为什么在主循环测而不是在 settle-batch 里：`ApprovalRequested` 与
         * `ApprovalDecided` 本来就都流经这里，主循环拿得到完整的事件对，
         * 而 settle-batch 不认识「预算」这个概念。让它去报时会把预算语义
         * 泄进批执行逻辑里。
         */
        if (bev.type === "ApprovalRequested") waitingSince = now();
        else if (bev.type === "ApprovalDecided" && waitingSince !== undefined) {
          waitedMs += now() - waitingSince;
          waitingSince = undefined;
        }
        /**
         * ── S10 ③：人工接管的等待同样不计入 active ─────────────────────
         *
         * 【定】`waitingSince` 此前**只在 Approval 那一对上设置**。
         * 于是接管的等待会全额计入 active：用户去外部系统操作 10 分钟回来，
         * 下一轮可能直接 BUDGET_EXHAUSTED —— 而那 10 分钟里 Agent 什么都没干。
         * 这是评审 pi 维度 6 指出的**后果**（它的成因判断有误，但后果成立）。
         *
         * 形态与 Approval 完全一致，不是巧合：两者都是「循环阻塞在一个
         * 等人的 await 上」，而 §16.1【定】说的就是 WAITING_* 不累计。
         */
        else if (bev.type === "InteractionRequested") waitingSince = now();
        else if (bev.type === "InteractionCompleted" && waitingSince !== undefined) {
          waitedMs += now() - waitingSince;
          waitingSince = undefined;
        }
        /**
         * `ToolProgress` 在这里**没有消费者**，这是刻意的（阶段 3 收口批）。
         *
         * 它照常取号、进 Trace、yield 给上层 —— 那是给人看的可观测信号。
         * 但 Guard 不再消费它：进展事件是工具**执行完之后**才被排空的
         * （见 settle-batch 的注释），时间戳是批结算时刻而不是进展发生的
         * 时刻，拿它做「还活着吗」的判定会得到一个自信的错误答案。
         * 见 progress-guard.ts 的文件头。
         */
        // executeBatch 产出的事件带的是占位号 0 —— 它没有 store 也不该有。
        // 取号在这里统一做，与 emit() 走同一个分配器（D-2）。
        lastSequence = await ports.transcript.nextSequence(runId, lastSequence);
        const withSeq = { ...bev, sequence: lastSequence } as RunEvent;
        ports.trace.emit(withSeq);
        yield withSeq;
        r = await batchGen.next();
      }
      batchOutcome = r.value;
    }

    verifications.push(...batchOutcome.verifications);
    recoveryItems.push(...batchOutcome.recoveryItems);
    artifactChecks.push(...batchOutcome.artifactChecks);
    completionSignals.push(...batchOutcome.completionSignals);

    /**
     * 【定】「观察已过期」的拒绝不算失败（ADR-0014）。
     *
     * 判据是 `AFTER_REOBSERVATION` **且** `NOT_STARTED` 两个同时成立 —— 只有工具
     * 自己保证「什么都没做」时才豁免。副作用状态说不清（UNKNOWN / 部分执行）的，
     * 哪怕带着这个 retryability 也照常计数：豁免的前提是这一下确实没发生过。
     *
     * 它只影响「要不要 +1」，不影响清零条件 —— 清零仍然只认必需验证通过。
     */
    const anyFailed = batchOutcome.attempts.some(
      (a) =>
        a.status === "FAILED" &&
        !(a.error?.retryability === "AFTER_REOBSERVATION" && a.sideEffectState === "NOT_STARTED"),
    );
    /**
     * 【定】判据是「**必需**验证通过」，名字也要这么叫。
     *
     * 它此前叫 `anyVerified`、判的是 `v.status === "PASSED"`，而紧挨着的注释
     * 写的是「任一 Action 成功**且其 required Verification 通过**」——
     * 声明比实现严一档。
     *
     * ⚠️ 两者**今天给出同一个答案**，这正是它能活到现在的原因：批执行路径上
     * 唯一产出 `PASSED` 的是 `CommonVerifier` / `MicroCaseVerifier`，
     * 而它们对 OBSERVED_TOOLS 一律 `required: true`，其余工具落 `SKIPPED`。
     * 也就是说这两个写法在当前夹具与当前工具面下**不可区分** ——
     * 办公任务实跑那条教训的形状（「这条判据要区分的两个值，在夹具里相等吗」）。
     *
     * 按声明收紧而不是按实现放宽：`maxConsecutiveFailures` 是一条**保护性**
     * 预算轴，归零条件宽一格意味着连续失败更难撞墙。失败方向定在保守侧。
     * （`required: false` 的 PASSED 确实存在，但只出现在 facade 的崩溃后
     * 观察路径上 —— 那不是「这一轮干成了一件事」，见 `observe()` 里那段【定】。）
     */
    const anyRequiredPassed = batchOutcome.verifications.some(
      (v) => v.required && v.status === "PASSED",
    );

    // 工具结果一旦配对，恢复就不会再次执行这一批。此时拒批、验证、预算和
    // 阻塞必须已经与结果一起持久化，避免丢失事实后把未完成任务结算为成功。
    const mustRecover = batchOutcome.recoveryItems.some((item) => item.blocksRun);
    const checkpoint = mustRecover || batchOutcome.aborted ? undefined : progress.observeBatch(batchOutcome, registry);
    const settled = {
      turnCount: batchCheckpoint.turnCount,
      consecutiveFailures: anyRequiredPassed ? 0 : anyFailed ? state.consecutiveFailures + 1 : state.consecutiveFailures,
      budgetUsage: { ...batchCheckpoint.budgetUsage, activeWallClockMs: activeNow() },
    };
    messages = await appendAndPush(messages, {
      role: "user",
      origin: "TOOL",
      turn: settled.turnCount,
      content: batchOutcome.results,
    }, checkpoint, snapshotFacts(settled));

    if (mustRecover) {
      yield await emit("RecoveryRequired", { items: recoveryItems.length });
      return { terminal: { reason: "RECOVERY_REQUIRED", recoveryItems } };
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

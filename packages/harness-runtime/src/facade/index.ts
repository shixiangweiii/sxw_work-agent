/**
 * Runtime Facade（V05 §8.1）。
 *
 * 事件通过 generator 直接 yield，没有独立的 subscribe 通道。
 * 调用方 for await 消费，UI 投影与 Trace 落盘都在这一条流上。
 */

import {
  checkRecoveryOptions, isLocalStop, readRecoveryDecisions, recoveryDecisionFor, RecoveryDecisionConflict, stopPausedRun,
} from "./recovery.js";
export { isLocalStop, readRecoveryDecisions, RecoveryDecisionConflict, stopPausedRun } from "./recovery.js";
import type { RunEvent } from "../types/event.js";
import type { Terminal } from "../types/loop.js";
import { assertReadScopeMatches, executionPrivilegeOf, type ReadScope } from "../types/run.js";
import type {
  ExecutionPrivilege,
  ResumableRunFacts,
  RunOutcome,
  RunSnapshot,
  RunSpec,
  RunStatus,
} from "../types/run.js";
import type { ActionBatchId, ActionId, JsonValue, ModelInvocationId, RunId } from "../types/ids.js";
import { asId, digest } from "../types/ids.js";
import type { ObservedEffect, RunListItem, RunSegment, RuntimePorts, ToolExecutionContext } from "../ports/index.js";
import { obligationKey, settleDelivery } from "../action/settle-batch.js";
import { assertResumeEndpointMatches, freezeRunSpec } from "../model/capability/profile-loader.js";
import {
  assertResumeExecutionPrivilegeMatches,
  assertResumeWorkspaceMatches,
} from "../workspace/index.js";
import type {
  ApprovalDecider,
  PreparedAction,
  ToolSnapshot,
  ToolReceipt,
  VerificationResult,
} from "../types/tool.js";
import type { ContextMessage, TranscriptEntry } from "../types/transcript.js";
import { applyDecision, budgetNotice, budgetSnapshot, BudgetDecisionConflict, readBudgetState, type BudgetDecision } from "../budget/policy.js";
import type { EndpointCapabilityProfile } from "../types/endpoint.js";
import type { ModelContent } from "../types/context.js";
import { lastVisibleNote } from "../context/checkpoint.js";
import { ProgressGuard, readProgressCheckpoint, summarizeBatch, type BatchPart } from "../loop/progress-guard.js";
import { runLoop } from "../loop/run-loop.js";
import { assertGoalMode, goalAfterResults, goalSnapshot } from "../loop/goal.js";
import { invalidateArtifact, prepareDeliveryWithdrawals } from "../verification/recheck-deliverables.js";
import { settleWallOutcome, unresolvedVerifications } from "../verification/settle-outcome.js";
import { delegationFacts, delegationGaps, projectFamilyUsage } from "../budget/delegation.js";
import { RunInterrupts } from "../loop/interrupt/index.js";
import {
  findUnpairedToolUses,
  initialRunFacts,
  makeRunFactsEntry,
  priorToolCallIds,
  readActionPreFingerprints,
  readReceipts,
  readRunFacts,
  rebuildFromEntries,
  type UnpairedToolUse,
} from "../transcript/index.js";
import { activeClock, addEvidence, copyEvidence, executeRunBatch, settledActions } from "../loop/run-batch.js";
import { ToolRegistry, validateAndNormalize } from "../tool-runtime/index.js";

export interface HarnessRuntimeDeps {
  ports: RuntimePorts;
  approvalDecider: ApprovalDecider;
  workspaceRoot: string;
  /**
   * 当前进程 compose 出来的端点能力声明。
   *
   * 【定】它只在 `resume()` 里被用来**比对**冻结的那一份（§18.3），
   * 绝不用来顶替它。放在 deps 里而不是从 Port 里挖，是因为「当前端点是谁」
   * 是 Composition Root 的知识 —— Runtime 不该有办法自己去查。
   */
  currentEndpointProfile: EndpointCapabilityProfile;
  /** 装配层检查本地工具能否按冻结契约恢复，必须在事件或状态落盘前完成。 */
  assertResumeTools: (agent: RunSpec["agentSpec"]) => void | Promise<void>;
  /** 新建时的外部依赖复核。异步 I/O 结束之前不占用数据库执行段。 */
  assertStartTools?: () => Promise<void>;
  /**
   * 当前进程装配出来的执行特权档位（ADR-0012）。
   *
   * 【定】与 `currentEndpointProfile` 同一条纪律：
   * **只用来比对冻结的那一份，绝不用来顶替它**。执行期读的永远是
   * `executionPrivilegeOf(spec.agentSpec)`；缺失或非法的盘上值会 fail-fast。
   */
  currentExecutionPrivilege: ExecutionPrivilege;
  currentReadScope: ReadScope;
}

export interface StartResult {
  terminal: Terminal;
  /**
   * 【定】RECOVERY_REQUIRED 是 V05 §10.4 明确的**非终态** —— Run 没有结束，
   * 因此没有 outcome 可结算。这里用 undefined 表达「还没到结算的时候」，
   * 而不是硬塞一个 FAILED 或 COMPLETED_WITH_LIMITS 去糊弄类型。
   */
  outcome?: RunOutcome;
}

type ResumeBranch =
  | "SETTLED"
  | "REAPPROVE"
  | "SKIPPED_BLOCKED"
  | "REJECTED_UNKNOWN_TOOL"
  | "IDEMPOTENT_RETRY"
  | "OBSERVE_FIRST"
  | "RECOVERY_REQUIRED"
  | "UNKNOWN_TOOL";

/** 同一份已提交证据必须得到同样的选择。上一项待核实时，不得重试任何后续调用。 */
function recoveryBranch(def: ToolSnapshot["definition"] | undefined, facts: {
  blocked: boolean;
  mayHaveStarted: boolean;
  isolatedChild: boolean;
  canObserve: boolean;
  hasFingerprint: boolean;
  hasReceipt: boolean;
}): ResumeBranch {
  const { blocked, canObserve, hasFingerprint, hasReceipt } = facts;
  // 前项可能在离线期间才失效，此时后项早已投递。仍要核对其副作用，但禁止重发或补做。
  if (blocked && !facts.mayHaveStarted) return "SKIPPED_BLOCKED";
  // 隔离子任务的白名单由父协调器逐项核验，未登记的调用不可能进入执行器，且子任务没有人工核实入口。
  if (!def) return facts.isolatedChild ? "REJECTED_UNKNOWN_TOOL" : "UNKNOWN_TOOL";
  if (def.pauseOnUncertainEffect) return hasReceipt && canObserve ? "OBSERVE_FIRST" : "RECOVERY_REQUIRED";
  if (!def.recoveryObservation.observeBeforeRetry && (def.idempotency.isReadOnly || def.idempotency.isIdempotent)) {
    return blocked ? "SKIPPED_BLOCKED" : "IDEMPOTENT_RETRY";
  }
  if (canObserve && (!def.recoveryObservation.requiresPreFingerprint || hasFingerprint)) return "OBSERVE_FIRST";
  return "RECOVERY_REQUIRED";
}

export interface ResumeOptions {
  /** 仅约束认领前的预检。提交之后使用运行中的 cancel / pause 协议。 */
  signal?: AbortSignal;
  /** 预算同意只授权额度；与工具审批及未知副作用核实完全分离。 */
  budgetDecision?: BudgetDecision;
  /**
   * 对 RECOVERY_REQUIRED 的显式决策。
   *
   * 【定】Run 停在 RECOVERY_REQUIRED 时，**必须**带着它再调 resume()。
   * 不带就抛错 —— 否则「交用户决定」会退化成「停一次，下次自动放行」，
   * 那和不停是一回事。
   *
   *   CONTINUE：我已经人工确认过那些副作用的实际状态，销账并继续；
   *   ABORT   ：不继续了，把 Run 收在 CANCELLED，未销账项写进 outcome。
   */
  recoveryDecision?: "CONTINUE" | "ABORT";
  recoveryCheckpointId?: string;
  /** 核实说明保存在本地决策与 Trace 中，不作为模型指令。 */
  recoveryNote?: string;
}

export class HarnessRuntime {
  /**
   * 进程内中断句柄。
   *
   * 【定】这两个**不能**落库，也不该落库：`AbortController` 不可跨进程，
   * 「谁在跑」这件事的作用域天然就是进程。跨进程的并发保护由
   * `runs.status` 与「一个 Run 一个循环」（不变量 4）共同承担。
   */
  private readonly interruptsByRun = new Map<string, RunInterrupts>();
  /** 【定】一个 Run 同时只允许有一个循环在跑（本进程内）。 */
  private readonly running = new Set<string>();

  constructor(private readonly deps: HarnessRuntimeDeps) {}

  async *start(spec: RunSpec): AsyncGenerator<RunEvent, StartResult> {
    const runId = asId<RunId>(this.deps.ports.ids.next("run"));
    const interrupts = new RunInterrupts();

    // 工具解析器和执行器都须匹配冻结的执行特权。校验失败不创建任何记录。
    assertResumeExecutionPrivilegeMatches(
      executionPrivilegeOf(spec.agentSpec),
      this.deps.currentExecutionPrivilege,
    );
    assertReadScopeMatches(spec.agentSpec.readScope, this.deps.currentReadScope);
    const frozen = freezeRunSpec(spec);
    assertGoalMode(frozen);
    const budget = readBudgetState(frozen);
    if (this.deps.assertStartTools) await this.deps.assertStartTools();
    const segment = await this.deps.ports.runs.createRun({
      runId,
      spec: frozen,
      status: "RUNNING",
      now: this.deps.ports.clock.now(),
    });

    this.interruptsByRun.set(String(runId), interrupts);
    this.running.add(String(runId));
    try {
      interrupts.delegation = await this.deps.ports.delegation?.open({
        runId, spec: frozen, budget, initial: initialRunFacts(frozen.createdAt), resume: false,
        signal: interrupts.signal, pausing: () => interrupts.paused, steering: () => interrupts.interjections.signal,
      });
      const gen = runLoop({
        runId,
        spec: frozen,
        budget,
        ports: this.deps.ports,
        interrupts,
        approvalDecider: this.deps.approvalDecider,
        workspaceRoot: this.deps.workspaceRoot,
      });

      return yield* this.driveLoop(runId, gen);
    } finally {
      await this.release(runId, interrupts, segment);
    }
  }

  /** 启动与恢复共享等待投影。循环已随末条回复或检查点提交的状态不可二次写入。 */
  private async *driveLoop(runId: RunId, gen: ReturnType<typeof runLoop>): AsyncGenerator<RunEvent, StartResult> {
    let step = await gen.next();
    while (!step.done) {
      await this.trackWaitStatus(runId, step.value);
      yield step.value;
      step = await gen.next();
    }
    return step.value;
  }

  private async trackWaitStatus(runId: RunId, e: RunEvent): Promise<void> {
    const next: RunStatus | undefined =
      e.type === "InteractionRequested"
        ? "WAITING_FOR_INTERACTION"
        : e.type === "ApprovalRequested"
          ? "WAITING_FOR_APPROVAL"
          : e.type === "InteractionCompleted" || e.type === "ApprovalDecided"
            ? "RUNNING"
            : undefined;
    if (!next) return;
    // 预算与终态事务从 RUNNING 做 CAS。状态投影失败时须立即停下，不能带着旧状态执行工具。
    await this.deps.ports.runs.setStatus(runId, next, this.deps.ports.clock.now());
  }

  /** 所有恢复校验都在取得执行权、写事件及发起外部操作前完成。 */
  private async checkResume(runId: RunId, opts: ResumeOptions) {
    const spec = await this.deps.ports.runs.getRunSpec(runId);
    if (!spec) {
      throw new Error(
        `未知 Run：${runId}。\n` +
          `RunSpec 读不到，无法恢复 —— 恢复必须使用启动时冻结的那一份（§18.4【定】），` +
          `不能用当前配置顶替。\n` +
          `用 --list-runs 看看有哪些 Run，或确认 --db 指向的是同一个库。`,
      );
    }

    assertGoalMode(spec);
    assertResumeEndpointMatches(
      { model: spec.agentSpec.model, profile: spec.endpointProfile },
      this.deps.currentEndpointProfile,
    );

    assertResumeWorkspaceMatches(spec.workspace, this.deps.workspaceRoot);

    assertResumeExecutionPrivilegeMatches(
      executionPrivilegeOf(spec.agentSpec),
      this.deps.currentExecutionPrivilege,
    );

    assertReadScopeMatches(spec.agentSpec.readScope, this.deps.currentReadScope);
    // 可恢复的取消和等待仍需服从原权限。已成功或失败的任务不可重复投递。
    const current = await this.deps.ports.runs.getStatus(runId);
    if (!current) {
      throw new Error(
        `Run ${runId} 有 RunSpec 却读不到状态行 —— 库不一致（两者本应在同一个事务里写下）。` +
          `这个 Run 无法安全恢复。`,
      );
    }
    if ((current === "BUDGET_REQUIRED") !== (opts.budgetDecision !== undefined) ||
        (opts.budgetDecision !== undefined && opts.recoveryDecision !== undefined)) {
      throw new BudgetDecisionConflict(current === "BUDGET_REQUIRED"
        ? "请对当前预算检查点给出独立的处理决定" : "该预算检查点已处理或不属于当前执行");
    }
    checkRecoveryOptions(current, opts);
    if (current === "COMPLETED" || current === "FAILED") {
      throw new Error(
        `Run ${runId} 已处于终态 ${current}，拒绝 resume。` +
          `重跑终态 Run 会重复已经结算过的副作用。`,
      );
    }
    await this.deps.assertResumeTools(spec.agentSpec);
    return { spec, current };
  }

  async *resume(runId: RunId, opts: ResumeOptions = {}): AsyncGenerator<RunEvent, StartResult> {
    if (opts.signal?.aborted) return { terminal: { reason: "ABORTED_TOOLS" } };
    if (isLocalStop(opts)) return yield* stopPausedRun(this.deps, runId, opts);
    const { spec, current } = await this.checkResume(runId, opts);
    const key = String(runId);
    // 本地检查和占用之间不能有 await。另一进程的并发恢复由存储事务仲裁。
    if (this.running.has(key)) {
      throw new Error(`Run ${runId} 已有一个循环在执行，拒绝并发 resume（一个 Run 只有一个循环）。`);
    }
    const ports = this.deps.ports;
    const interrupts = new RunInterrupts();
    // 读取和认领之间不接受新插话，否则会让本次 CAS 的末序号过时。
    interrupts.interjections.accepting = false;
    this.interruptsByRun.set(key, interrupts);
    this.running.add(key);
    let segment: RunSegment | undefined;

    try {
      const entries = await ports.transcript.readAll(runId);
      // 从这里到普通认领、预算追加或人工核实的事务入口之间没有 await。
      if (opts.signal?.aborted || interrupts.aborted) return { terminal: { reason: "ABORTED_TOOLS" } };
      const usedToolCallIds = priorToolCallIds(entries);
      const messages = rebuildFromEntries(entries);
      // 压缩后的消息窗口不一定包含上一次可见正文。交接从追加日志读取，避免工具轮冲掉它。
      const lastNote = lastVisibleNote(entries.flatMap((e) =>
        e.kind === "MESSAGE" && e.message?.origin === "MODEL" ? [e.message] : []));
      const lastSeq = entries.at(-1)?.sequence ?? 0;
      let budget = readBudgetState(spec, entries);
      if (!!budget.checkpoint !== (current === "BUDGET_REQUIRED")) {
        throw new BudgetDecisionConflict("检查点与当前状态不一致，请重新读取任务");
      }

      const priorFacts = readRunFacts(entries);
      if (!priorFacts) throw new Error("缺少初始运行事实，无法确认已用预算");
      // 即使状态仍是 RUNNING，上段退出后材料也可能变化。认领事务一并使旧证据失效，
      // 但接续不清空无进展和预算计数，防止反复重开绕过保护。
      if (priorFacts.goal) {
        priorFacts.goal = { ...priorFacts.goal, report: undefined, observationTurn: undefined };
      }
      const previous = priorFacts.modelAttempt;
      const interrupted = previous?.phase === "DISPATCHED" || previous?.phase === "STREAMING";
      if (interrupted) priorFacts.modelAttempt = { ...previous, phase: "INTERRUPTED_UNKNOWN_USAGE" };
      const evidence = copyEvidence(priorFacts);
      // 已交还句柄的请求已经有结果，不会触发未配对恢复。原进程失联必须独立核对。
      for (const pending of priorFacts.pendingJobs ?? []) {
        evidence.recoveryItems.push({ ...pending, blocksRun: true });
      }
      const { verifications, recoveryItems, artifactChecks, completionSignals } = evidence;
      const expired = recoveryItems.flatMap((item) => item.jobId ? [item.jobId] : []);
      const branchCounts = { ...priorFacts.resumeBranchCounts };
      let lastSequence = Math.max(lastSeq, priorFacts.lastSequence);
      let failures = priorFacts.consecutiveFailures;
      const snapshotFacts = (): ResumableRunFacts => ({
        ...priorFacts, ...evidence, pendingJobs: [], resumeBranchCounts: branchCounts, lastSequence,
        finalOutcome: undefined, recoveryCheckpointId: undefined, consecutiveFailures: failures,
        ...delegationFacts(interrupts.delegation, interrupts.delegation?.pool.ownUsage() ?? priorFacts.budgetUsage),
      });
      const emit = async <T extends RunEvent["type"]>(
        type: T,
        payload: Extract<RunEvent, { type: T }>["payload"],
      ): Promise<RunEvent> => {
        lastSequence = await ports.transcript.nextSequence(runId, lastSequence);
        const e = {
          runId,
          sequence: lastSequence,
          occurredAt: ports.clock.now(),
          type,
          payload,
        } as RunEvent;
        ports.trace.emit(e);
        return e;
      };

      const resolution = current === "RECOVERY_REQUIRED"
        ? recoveryDecisionFor(priorFacts, opts, ports.clock.now()) : undefined;
      if (resolution) {
        if (resolution.decision !== "CONTINUE" || findUnpairedToolUses(messages).length) {
          throw new RecoveryDecisionConflict("核实检查点的工具配对不完整，无法继续。");
        }
        // 先验证用户看过的那一批，再用序号保护读写间隙。说明只写本地审计，不会作为指令发送。
        recoveryItems.length = 0;
        const notice: ContextMessage = {
          role: "user", origin: "RUNTIME", turn: priorFacts.turnCount,
          content: [{ type: "text", text: "[系统事件] 用户已核实上一批未知操作并选择继续。请勿自动重放，核实决定不授权新操作。" +
            (expired.length ? "上一段的作业句柄已失效：" + expired.join("、") + "。" : "") }],
        };
        segment = await ports.transcript.beginBudgetSegment({
          runId, kind: "MESSAGE", message: notice, createdAt: resolution.at,
          meta: { metaKind: "RECOVERY_DECISION", decision: resolution },
          pairedFacts: { ...priorFacts, recoveryCheckpointId: undefined, recoveryItems: [], finalOutcome: undefined },
          budgetTransition: { from: "RECOVERY_REQUIRED", to: "RUNNING", expectedSequence: lastSeq },
        });
        lastSequence = segment.sequence;
        messages.push(notice);
      } else if (current === "BUDGET_REQUIRED") {
        if (!opts.budgetDecision || findUnpairedToolUses(messages).length ||
            recoveryItems.some((item) => item.blocksRun)) {
          throw new BudgetDecisionConflict("预算暂停缺少已配对的安全检查点，拒绝继续");
        }
        const decision = applyDecision(budget, opts.budgetDecision, priorFacts, ports.clock.now());
        if (decision.decision === "STOP") throw new BudgetDecisionConflict("结束决定必须通过本地收尾。");
        const continueTask = decision.decision === "EXTEND" || decision.decision === "UNLIMITED";
        const entry: Omit<TranscriptEntry, "sequence"> = {
          runId, kind: continueTask ? "MESSAGE" : "RUN_META", createdAt: decision.at,
          meta: { metaKind: "BUDGET_DECISION", decision },
          message: continueTask ? {
            role: "user", origin: "RUNTIME", turn: priorFacts.turnCount,
            content: [{ type: "text", text: budgetNotice(decision) }],
          } : undefined,
        };
        // 任何事件和调用都要晚于授权事务。旧标签页即使碰上下一次 BUDGET_REQUIRED，
        // 也不能消费较新的检查点。已提交的 SUMMARY 同时消耗唯一一次总结授权。
        segment = await ports.transcript.beginBudgetSegment({
          ...entry,
          // 追加额度与旧申请失效必须是同一事务。授权通知处崩溃也不能直接沿用暂停前的申请。
          ...(priorFacts.goal && { pairedFacts: priorFacts }),
          budgetTransition: { from: "BUDGET_REQUIRED", to: "RUNNING", expectedSequence: lastSeq },
        });
        lastSequence = segment.sequence;
        budget = readBudgetState(spec, [...entries, { ...entry, sequence: lastSequence }]);
        if (entry.message) messages.push(entry.message);
        yield await emit("BudgetExtensionGranted", decision);
        if (decision.decision === "UNLIMITED") yield await emit("BudgetModeChanged", decision);
        yield await emit("BudgetExecutionResumed", { checkpointId: decision.checkpointId, revision: decision.revision });
      } else if (budget.summaryOnly) {
        // SUMMARY 授权已被消费。无法证明旧请求未发出，直接提交终态与交接，不重复调用。
        const withdrawals = await prepareDeliveryWithdrawals(runId, ports, artifactChecks);
        for (const check of withdrawals) artifactChecks.push(check);
        const terminal: Terminal = { reason: "BUDGET_EXHAUSTED" };
        const outcome = settleWallOutcome("BUDGET_EXHAUSTED", {
          verifications, recoveryItems, artifactChecks, completionSignals,
          delegatedGaps: delegationGaps(priorFacts.delegation?.collected, (await ports.runs.children(runId)).map((row) => row.runId)),
          summary: ["一次性总结已中断，不重复提交。", lastNote].filter(Boolean).join("\n"),
        });
        if (opts.signal?.aborted || interrupts.aborted) return { terminal: { reason: "ABORTED_TOOLS" } };
        segment = await ports.transcript.beginBudgetSegment({
          runId, kind: "RUN_META", createdAt: ports.clock.now(), meta: { metaKind: "SUMMARY_INTERRUPTED" },
          pairedFacts: { ...snapshotFacts(), finalOutcome: outcome },
          withdrawArtifacts: withdrawals,
          budgetTransition: { from: current, to: "FAILED", expectedSequence: lastSeq },
          cancelPendingChildren: true,
        });
        lastSequence = segment.sequence;
        yield await emit("LoopTerminated", { terminal, outcome });
        return { terminal, outcome };
      } else {
        // 首次执行和未追加过额度的普通恢复也可能仍在另一个进程中运行。
        segment = await ports.transcript.beginBudgetSegment({
          runId, kind: "RUN_META", createdAt: ports.clock.now(), meta: { metaKind: "BUDGET_SEGMENT_RESUMED" },
          // 被取消的上一段仍可回看。新段认领时同时清除当前结算，首个模型决策点不能沿用 CANCELLED。
          ...(interrupted || priorFacts.finalOutcome || priorFacts.goal
            ? { pairedFacts: { ...priorFacts, finalOutcome: undefined } } : {}),
          budgetTransition: { from: current, to: "RUNNING", expectedSequence: lastSeq },
        });
        lastSequence = segment.sequence;
      }

      interrupts.interjections.restore(entries);
      // 一次性总结无权再调用下一轮，请求发出后不能向用户承诺仍可收取新插话。
      interrupts.interjections.accepting = !budget.summaryOnly;
      interrupts.delegation = await ports.delegation?.open({
        runId, spec, budget, initial: priorFacts, resume: true,
        signal: interrupts.signal, pausing: () => interrupts.paused, steering: () => interrupts.interjections.signal,
      });
      yield await emit("ResumeStarted", {
        fromSequence: lastSeq,
        rebuiltMessages: messages.length,
      });

      // 本地工具契约一致也不能保证外部世界仍在同一状态。
      const external = spec.agentSpec.toolSnapshots
        .filter(({ definition }) => definition.stateOutsideTranscript)
        .map(({ definition }) => definition.name);
      if (external.length) yield await emit("ResumeExternalToolsUnverifiable", { toolNames: external });

      // 等待中退出，按原来的幂等声明重发接管请求。
      if (current === "WAITING_FOR_INTERACTION") {
        yield await emit("InteractionResumed", {
          pendingToolUses: findUnpairedToolUses(messages).map((u) => u.toolName),
        });
      }

      if (resolution) {
        yield await emit("RecoveryResolved", {
          recoveryCheckpointId: resolution.recoveryCheckpointId, decision: resolution.decision,
          items: resolution.items.length, note: resolution.note,
        });
      }

      // ── §18.2 的三条分支
      // 正常暂停也会回收未领取的作业。目标要继续验收时，让用户核实这些失效句柄，
      // 否则它们会永久留在 recoveryItems 中，既没有核实入口，也永远无法通过验收。
      if (spec.input.goal && !budget.summaryOnly) {
        recoveryItems.forEach((item, i) => {
          if (item.jobId) recoveryItems[i] = { ...item, blocksRun: true };
        });
      }
      const unpaired = findUnpairedToolUses(messages);
      // 未配对的委派可能先于主循环恢复并等待子任务。把耗时随配对写回，下一段接着计时。
      const replayClock = activeClock(() => ports.clock.now(), priorFacts.budgetUsage.activeWallClockMs);
      if (unpaired.length) interrupts.delegation?.pool.setActiveClock(replayClock.read);
      const registry = new ToolRegistry(spec.agentSpec.toolSnapshots);
      const turn = messages[messages.length - 1]?.turn ?? 0;

      const blocked = () => recoveryItems.some((item) => item.blocksRun);
      // 工具回执可以逐条补，但一批只推进一次保护窗口。二次崩溃时继承同批已配对项。
      const progress = new ProgressGuard(readProgressCheckpoint(entries), spec.input.goal);
      const batchStart = entries.findLastIndex((e) => e.message?.origin === "MODEL");
      const batchEntries = entries.slice(batchStart + 1);
      const partial = batchEntries.filter((e) => e.meta?.replayedPart);
      const parts = partial.map((e) => e.meta!.replayedPart as BatchPart);
      let priorArtifactCount = artifactChecks.length;
      const settled = settledActions(batchEntries);
      // 重读在恢复时才失败，也会写入 halt 并阻止本次重发。只有原批次已中止，才能据此
      // 断言后面的调用从未投递。再次重启时仍以首次认领恢复段为界。
      const firstReplay = batchEntries.findIndex((e) => e.meta?.metaKind === "BUDGET_SEGMENT_RESUMED");
      const original = firstReplay < 0 ? settled : settledActions(batchEntries.slice(0, firstReplay));
      let remaining = unpaired.length;
      let halt = entries.findLast((e) => e.message?.origin === "TOOL")?.meta?.haltBatch === true &&
        parts.length > 0;
      const appendAndPush = async (branch: ResumeBranch, content: ModelContent[], turn: number, part?: BatchPart): Promise<void> => {
        branchCounts[branch] = (branchCounts[branch] ?? 0) + 1;
        const message: ContextMessage = { role: "user", origin: "TOOL", turn, content };
        parts.push(part ?? {
          samples: [], waiting: false, waited: false, aborted: false, workReceipt: false,
          cleanRead: false, readFailure: false, outsideReads: false,
          failed: content.some((c) => c.type === "tool_result" && c.isError),
          requiredPassed: false,
        });
        if (--remaining === 0) failures = progress.settle(parts, failures, blocked()).consecutiveFailures;
        if (spec.input.goal) {
          priorFacts.goal = goalAfterResults(
            priorFacts.goal ?? { continuations: 0, misses: 0 }, content, turn, calls, registry,
          );
          // 补配对可能复用旧回执。验收仍须在当前执行段由模型重新观察。
          priorFacts.goal.observationTurn = undefined;
        }
        const pairedFacts = snapshotFacts();
        if (!interrupts.delegation) pairedFacts.budgetUsage = { ...pairedFacts.budgetUsage, activeWallClockMs: replayClock.read() };
        lastSequence = await ports.transcript.append({
          runId, kind: "MESSAGE", message, pairedFacts, createdAt: ports.clock.now(),
          meta: remaining ? {
            replayedPart: parts.at(-1), haltBatch: halt,
            checkedArtifacts: artifactChecks.slice(priorArtifactCount).map((a) => a.artifactId),
          } : { progress: progress.checkpoint },
        });
        priorArtifactCount = artifactChecks.length;
        messages.push(message);
      };
      const preFingerprints = readActionPreFingerprints(entries);
      const receipts = readReceipts(entries);
      const latestByTarget = new Map<string, string>();
      const supersededArtifacts = new Set<string>();
      const calls = entries[batchStart]?.message?.content.filter((c) => c.type === "tool_call") ?? [];
      const stopIndex = calls.findIndex((c) => original.get(c.toolCallId)?.halt);
      const skipped = new Set(stopIndex < 0 ? [] : calls.slice(stopIndex + 1).map((c) => c.toolCallId));
      const paired = new Map(partial.flatMap((entry) => entry.message?.content.flatMap((c) =>
        c.type === "tool_result" ? [[c.toolCallId, c] as const] : []) ?? []));
      for (const call of unpaired.length ? calls : []) {
        const { toolCallId } = call;
        const pre = preFingerprints.get(toolCallId);
        if (!pre?.targetId) continue;
        const result = paired.get(toolCallId) ?? settled.get(toolCallId)?.result;
        if (result?.isError) continue;
        // 只有后项确已覆盖才能跳过前项。未结算的后项光有指纹不够，须先确认已达目标态。
        if (!result && latestByTarget.has(pre.targetId)) {
          const def = registry.get(call.name)?.definition;
          if (!def?.recoveryObservation.observeBeforeRetry || interrupts.aborted) continue;
          const observed = await this.observe(runId, def, { toolCallId, toolName: call.name, input: call.input },
            interrupts.signal, spec.agentSpec.timezone, executionPrivilegeOf(spec.agentSpec), pre.fingerprint);
          if (!observed?.effect.applied) continue;
        }
        latestByTarget.set(pre.targetId, toolCallId);
      }
      // 逐项配对期间可能多次重启。只复核目标的最后一次写入，已被同批后项取代的前态不能复写。
      const verifyCommittedWrite = async (u: UnpairedToolUse, oldArtifacts: string[] = []) => {
        if (settled.get(u.toolCallId)?.result.unchanged) return true;
        const def = registry.get(u.toolName)?.definition;
        if (!def?.recoveryObservation.observeBeforeRetry) return true;
        const pre = preFingerprints.get(u.toolCallId);
        const savedChecks = settled.get(u.toolCallId)?.artifactChecks ?? [];
        const lastWrite = pre?.targetId && latestByTarget.get(pre.targetId);
        if (lastWrite && lastWrite !== u.toolCallId) {
          // 已确认被同批后项取代。若在补齐后项前取消，旧版不能交付，也不能算成离线损坏。
          for (const id of oldArtifacts) supersededArtifacts.add(id);
          for (const check of savedChecks) supersededArtifacts.add(check.artifactId);
          return true;
        }
        const check = await this.observe(runId, def, u, interrupts.signal, spec.agentSpec.timezone,
          executionPrivilegeOf(spec.agentSpec), pre?.fingerprint);
        if (interrupts.aborted || check?.effect.applied) return true;
        const actionId = check?.verification.actionId ?? asId<ActionId>(ports.ids.next("act"));
        const what = `${u.toolName} 已有执行记录，但目前无法确认目标仍与该版本一致`;
        recoveryItems.push({ what, actionId, blocksRun: true, sideEffectState: "UNKNOWN", toolCallId: u.toolCallId });
        // 人工销账并不证明已交付。旧记录保留，当前确认失败必须单独入账。
        verifications.push({
          id: "ver_" + actionId, actionId, mode: def.verification.mode, required: def.verification.requiredForSuccess,
          status: "SKIPPED", detail: what, at: ports.clock.now(),
        });
        // 中间配对的核验在累计事实中，尚未配对的核验只在 ACTION_SETTLED 中。
        const ids = new Set([...oldArtifacts, ...savedChecks.map((item) => item.artifactId)]);
        for (const id of ids) {
          const prior = artifactChecks.findLast((item) => item.artifactId === id) ??
            savedChecks.findLast((item) => item.artifactId === id);
          if (prior?.ok) await invalidateArtifact(ports, artifactChecks, prior, what, "recovery-observation");
        }
        return false;
      };
      if (unpaired.length) {
        for (const entry of partial) {
          if (interrupts.aborted) break;
          for (const c of entry.message?.content ?? []) {
            if (interrupts.aborted) break;
            if (c.type !== "tool_result" || c.isError || recoveryItems.some((i) => i.toolCallId === c.toolCallId)) continue;
            const call = calls.find((item) => item.toolCallId === c.toolCallId);
            if (!call) throw new Error("恢复中间回执缺少原调用。");
            await verifyCommittedWrite({ toolCallId: c.toolCallId, toolName: call.name, input: call.input },
              entry.meta?.checkedArtifacts as string[] | undefined);
          }
        }
      }
      priorArtifactCount = artifactChecks.length;
      const approvals = new Map<string, string>();
      for (const { kind, meta } of entries) {
        if (kind === "ACTION_FACT" && meta?.metaKind === "ACTION_APPROVAL") {
          approvals.set(String(meta.toolCallId), String(meta.phase));
        }
      }
      for (const u of unpaired) {
        if (interrupts.aborted) break;
        const def = registry.get(u.toolName)?.definition;
        const pre = preFingerprints.get(u.toolCallId);
        const recorded = receipts.get(u.toolCallId);
        const receipt = recorded && "externalId" in recorded ? recorded : undefined;
        const saved = settled.get(u.toolCallId);
        const phase = approvals.get(u.toolCallId);
        const beforeExecution = phase === "ApprovalRequested" || phase === "ApprovalDecided";
        const branch = saved ? "SETTLED" : beforeExecution && def && !blocked() && !halt ? "REAPPROVE" : recoveryBranch(def, {
          isolatedChild: spec.origin.kind === "SUBAGENT" && !!ports.parentBudget,
          mayHaveStarted: !beforeExecution && (phase === "AttemptStarted" || !!pre || !!receipt),
          blocked: blocked() || halt, canObserve: typeof ports.verification.observePost === "function",
          hasFingerprint: pre !== undefined, hasReceipt: receipt !== undefined,
        });
        yield await emit("ResumeUnpairedToolUse", {
          toolCallId: u.toolCallId, toolName: u.toolName, branch, hasPreFingerprint: pre !== undefined,
        });

        if (interrupts.aborted) break;
        if (saved) {
          const verified = saved.result.isError || await verifyCommittedWrite(u);
          if (interrupts.aborted) break;
          if (!verified) {
            await appendAndPush(branch, [recoveryResult(u, "RECOVERY_REQUIRED")], turn);
            continue;
          }
          addEvidence(evidence, saved);
          halt ||= saved.halt;
          await appendAndPush(branch, [saved.result], turn, saved.part);
          continue;
        }
        if (branch === "SKIPPED_BLOCKED") {
          const notStarted = beforeExecution || skipped.has(u.toolCallId);
          const reason = notStarted ? "本批已中止，该操作未执行" :
            `本批已中止，本段未重新投递 ${u.toolName}，上次执行结果未知`;
          if (def?.verification.requiredForSuccess) {
            const actionId = asId<ActionId>(ports.ids.next("act"));
            verifications.push({
              id: "ver_" + actionId, actionId, mode: def.verification.mode, required: true,
              // 与正常批次的跳过项一致。只有证明未启动，才能由之后独立核验通过的同一操作补足。
              status: "SKIPPED", unmetCause: notStarted ? "CANCELLED" : "BLOCKED", detail: reason, at: ports.clock.now(),
              obligationKey: notStarted ? obligationKey(def, u.input) : undefined,
            });
          }
          await appendAndPush(branch, [{
            type: "tool_result", toolCallId: u.toolCallId, isError: true,
            content: JSON.stringify({ status: branch, reason, sideEffectState: notStarted ? "NOT_STARTED" : "UNKNOWN" }),
          }], turn);
          continue;
        }

        // 审批记录能证明尚未开始时重新征求授权。可能已经投递的外部写只能按原回执核验。
        if (def?.pauseOnUncertainEffect && branch !== "REAPPROVE") {
          const observed = branch === "OBSERVE_FIRST" && receipt ? await this.observe(
            runId, def, u, interrupts.signal, spec.agentSpec.timezone,
            executionPrivilegeOf(spec.agentSpec), receipt,
          ) : undefined;
          if (interrupts.aborted) break;
          let result: ModelContent;
          if (receipt && observed?.verification.status === "PASSED") {
            verifications.push({ ...observed.verification, required: def.verification.requiredForSuccess });
            result = {
              type: "tool_result", toolCallId: u.toolCallId, isError: false,
              content: JSON.stringify({
                status: "RESUMED_OBSERVED_APPLIED", externalId: receipt.externalId, verified: true,
              }),
            };
          } else {
            const what = observed?.verification.detail ||
              (receipt ? "待核实的外部回执 " + receipt.externalId : u.toolName + " 缺少可核实的回执");
            const actionId = observed?.verification.actionId ?? asId<ActionId>(ports.ids.next("act"));
            recoveryItems.push({ what, sideEffectState: "UNKNOWN", blocksRun: true, toolCallId: u.toolCallId, actionId });
            verifications.push({
              id: "ver_" + actionId, actionId, required: def.verification.requiredForSuccess,
              mode: def.verification.mode, status: "SKIPPED", detail: what, at: ports.clock.now(),
            });
            result = recoveryResult(u, "RECOVERY_REQUIRED");
          }
          await appendAndPush(branch, [result], turn, observed?.part);
          continue;
        }
        // 未登记的子工具只进入拒绝分支。与正常批次一样，不读取外部状态，也不调工具执行器。
        if (branch === "IDEMPOTENT_RETRY" || branch === "REJECTED_UNKNOWN_TOOL" || branch === "REAPPROVE") {
          const batch = yield* executeRunBatch(
            [{ toolCallId: u.toolCallId, name: u.toolName, input: u.input }],
            asId<ModelInvocationId>(ports.ids.next("inv")), {
              turn, runId, spec, ports, registry, evidence, lastSequence, messages,
              reapprove: branch === "REAPPROVE",
              signal: interrupts.signal, approvalDecider: this.deps.approvalDecider, workspaceRoot: this.deps.workspaceRoot,
              onEvent: async (event) => {
                lastSequence = event.sequence;
                replayClock.observe(event);
                await this.trackWaitStatus(runId, event);
              },
            },
          );
          halt ||= !!def?.haltsBatchOnFailure && batch.results.some((c) => c.type === "tool_result" && c.isError);
          await appendAndPush(branch, batch.results, turn, summarizeBatch(batch, registry));
          continue;
        }

        // ── 分支二：有 Observation → 先观察外部世界，据结果决定
        if (branch === "OBSERVE_FIRST" && def) {
          const observed = await this.observe(
            runId,
            def,
            u,
            interrupts.signal,
            spec.agentSpec.timezone,
            executionPrivilegeOf(spec.agentSpec),
            pre?.fingerprint,
            recorded,
          );
          if (interrupts.aborted) break;
          if (observed && observed.verification.status !== "SKIPPED") {
            verifications.push(observed.verification);
            const applied = observed.verification.status === "PASSED";
            // 目标已达成时只补交付核验和工具声明，不再写入外部目标。产物内容不得进入模型回执。
            let note = "";
            if (applied) {
              const registration = settleDelivery({
                artifacts: ports.artifacts, artifactChecks: ports.artifactChecks,
                workspaceRoot: this.deps.workspaceRoot, runId, now: () => ports.clock.now(),
              }, evidence, { toolCallId: u.toolCallId, name: u.toolName }, observed.verification, observed.effect);
              let step = await registration.next();
              while (!step.done) {
                yield await emit(step.value.type, step.value.payload);
                step = await registration.next();
              }
              note = step.value;
            }
            await appendAndPush(branch,
              [
                {
                  type: "tool_result",
                  toolCallId: u.toolCallId,
                  content: JSON.stringify({
                    status: applied ? "RESUMED_OBSERVED_APPLIED" : "RESUMED_OBSERVED_NOT_APPLIED",
                    reason: observed.verification.detail + note,
                    // 观察是可信的：确认达成就是 APPLIED，确认未达成就是 NOT_STARTED。
                    // 这正是分支二相对分支三的全部价值 —— 把 UNKNOWN 变成已知。
                    sideEffectState: applied ? "APPLIED" : "NOT_STARTED",
                  }),
                  isError: !applied,
                },
              ],
              turn, observed.part,
            );
            continue;
          }
          // 无法观察和发现第三种状态均需核实，保留具体冲突原因供人工决策。
          const what = observed?.verification.detail ?? `${u.toolName} → 无法观察`;
          const actionId = observed?.verification.actionId ?? asId<ActionId>(ports.ids.next("act"));
          verifications.push(observed?.verification ?? {
            id: "ver_" + actionId, actionId, mode: def.verification.mode, required: def.verification.requiredForSuccess,
            status: "SKIPPED", detail: what, at: ports.clock.now(),
          });
          recoveryItems.push({
            what, actionId,
            blocksRun: true,
            sideEffectState: "UNKNOWN",
            toolCallId: u.toolCallId,
          });
          await appendAndPush(branch, [recoveryResult(u, "RECOVERY_REQUIRED")], turn);
          continue;
        }

        // ── 分支三：缺少可核实证据 → 交用户决定
        const what = `${u.toolName} → ${branch === "UNKNOWN_TOOL" ? "冻结工具表未声明该工具" :
          def?.recoveryObservation.observeBeforeRetry ? "缺少执行前指纹或恢复观察器，未重放写入" : "非幂等且不可观察"}`;
        const actionId = asId<ActionId>(ports.ids.next("act"));
        if (def?.verification.requiredForSuccess) {
          verifications.push({
            id: "ver_" + actionId, actionId, mode: def.verification.mode, required: def.verification.requiredForSuccess,
            status: "SKIPPED", detail: what, at: ports.clock.now(),
          });
        }
        recoveryItems.push({
          blocksRun: true,
          what, actionId,
          sideEffectState: "UNKNOWN",
          toolCallId: u.toolCallId,
        });
        // 配对仍然要补齐：transcript 里留一个无 result 的 tool_use，
        // 下次再 resume 就是一个失真的世界（不变量 8 不因阻塞而豁免）。
        await appendAndPush(branch, [recoveryResult(u, branch)], turn);
      }

      // 取消只结束本段。保留尚未配对的调用，下一次恢复仍可观察，不能凭取消写入未知副作用。
      if (remaining && interrupts.aborted) {
        interrupts.interjections.accepting = false;
        await interrupts.delegation?.close(interrupts.paused ? "PAUSE" : "STOP");
        // 取消只投影仍可用的最终版本，不能在等待补配对时重新暴露同名的更早版本。
        const latestChecks = new Map(artifactChecks.map((check) => [check.logicalId, check]));
        const available = artifactChecks.filter((check) =>
          !supersededArtifacts.has(latestChecks.get(check.logicalId)!.artifactId));
        const withdrawals = interrupts.paused ? [] : await prepareDeliveryWithdrawals(runId, ports, available);
        artifactChecks.push(...withdrawals);
        const facts = snapshotFacts();
        if (!interrupts.delegation) facts.budgetUsage = { ...facts.budgetUsage, activeWallClockMs: replayClock.read() };
        const terminal: Terminal = { reason: "ABORTED_TOOLS" };
        const outcome = settleWallOutcome("CANCELLED", {
          ...evidence, artifactChecks: [...available, ...withdrawals], summary: lastNote,
          delegatedGaps: delegationGaps(facts.delegation?.collected, (await ports.runs.children(runId)).map((r) => r.runId)),
        });
        if (!interrupts.paused) facts.finalOutcome = outcome;
        lastSequence = await ports.transcript.append({
          ...makeRunFactsEntry(runId, facts, ports.clock.now()),
          withdrawArtifacts: withdrawals,
          budgetTransition: { from: "RUNNING", to: interrupts.paused ? "PAUSED" : "CANCELLED" },
        });
        if (interrupts.paused) return { terminal: { reason: "PAUSED" } };
        yield await emit("LoopTerminated", { terminal, outcome });
        return { terminal, outcome };
      }
      if (blocked()) await interrupts.delegation?.close("PAUSE");
      const facts = snapshotFacts();
      if (blocked()) interrupts.interjections.accepting = false;
      if (!interrupts.delegation && unpaired.length) {
        facts.budgetUsage = { ...facts.budgetUsage, activeWallClockMs: replayClock.read() };
      }

      if (blocked()) {
        /**
         * 【定】RECOVERY_REQUIRED 必须真的停住。
         *
         * 副作用状态未知时继续调模型 = 让模型在一个它以为已知、实际未知的世界里
         * 做下一步决策，而后续操作可能依赖那个未确认的外部状态。
         * 不变量 10（未知副作用不得自动重试）在消息级恢复下的落点就是这里。
         *
         * ── 这里**故意不发** `LoopTerminated`（U-4 的边界）─────────────
         *
         * `RECOVERY_REQUIRED` 是 V05 §10.4 明确的**非终态** —— Run 没有结束，
         * 所以 `StartResult.outcome` 是 undefined，也没有 outcome 可以塞进
         * `LoopTerminated` 的载荷。发一条「已终止」会在 Trace 上制造一个
         * 与生命周期相反的事实：下一次带决策 resume 还会继续往下跑。
         *
         * 这条路径在 Trace 上由 `RecoveryRequired` 表达，它已经带了 items 数。
         * 【定】不要因为「看起来和 ABORT 那条对称」就把这里也补上。
         */
        const recoveryCheckpointId = ports.ids.next("recovery");
        const status = await ports.runs.getStatus(runId);
        if (!status) throw new Error("恢复时缺少任务状态");
        lastSequence = await ports.transcript.append({
          ...makeRunFactsEntry(runId, { ...facts, recoveryCheckpointId }, ports.clock.now()),
          budgetTransition: { from: status, to: "RECOVERY_REQUIRED" },
        });
        yield await emit("RecoveryRequired", { recoveryCheckpointId, items: recoveryItems.length });
        return { terminal: { reason: "RECOVERY_REQUIRED", recoveryCheckpointId, recoveryItems } };
      }

      if (!resolution && expired.length) {
        const notice: ContextMessage = {
          role: "user", origin: "RUNTIME", turn: priorFacts.turnCount,
          content: [{ type: "text", text: `[系统事件] 上一段的作业句柄已失效：${expired.join("、")}。请核实外部状态，不要自动重放。` }],
        };
        lastSequence = await ports.transcript.append({ runId, kind: "MESSAGE", message: notice, createdAt: ports.clock.now() });
        messages.push(notice);
      }
      const gen = runLoop({
        runId,
        spec,
        budget,
        ports,
        interrupts,
        approvalDecider: this.deps.approvalDecider,
        workspaceRoot: this.deps.workspaceRoot,
        initialMessages: messages,
        initialNote: lastNote,
        usedToolCallIds,
        initialProgress: progress.checkpoint,
        resumeFrom: facts,
      });

      return yield* this.driveLoop(runId, gen);
    } finally {
      await this.release(runId, interrupts, segment);
    }
  }

  private async release(runId: RunId, interrupts: RunInterrupts, segment?: RunSegment) {
    try {
      try {
        await interrupts.delegation?.close();
      } finally {
        interrupts.cancel("执行段结束");
        await interrupts.jobs.close();
      }
    } finally {
      this.running.delete(String(runId));
      this.interruptsByRun.delete(String(runId));
      await segment?.release(this.deps.ports.clock.now());
    }
  }

  /** 只依赖工具对外部状态的独立观察。观察失败或没有结论时暂停核实。 */
  private async observe(
    runId: RunId,
    def: ToolSnapshot["definition"],
    u: UnpairedToolUse,
    signal: AbortSignal,
    timezone: string,
    /** 冻结的执行特权档位（ADR-0012）。观察路径也必须用**当时那一档**。 */
    executionPrivilege: ExecutionPrivilege,
    /** 执行前的指纹（决 6）。相对操作（如 append）没有它就判不出发生没发生。 */
    preFingerprint?: unknown,
    recoveryReceipt?: ToolReceipt,
  ): Promise<{ verification: VerificationResult; effect: ObservedEffect; part: BatchPart } | undefined> {
    try {
      const validation = validateAndNormalize(u.input, def.inputSchema, def.name);
      if (!validation.ok || validation.normalized === undefined) return undefined;

      const resolvedEffect = this.deps.ports.effects.resolve(
        def.effectResolution,
        validation.normalized,
        this.deps.workspaceRoot,
      );
      const now = this.deps.ports.clock.now();
      const actionId = asId<ActionId>(this.deps.ports.ids.next("act"));
      const action: PreparedAction = {
        id: actionId,
        runId,
        batchId: asId<ActionBatchId>(this.deps.ports.ids.next("batch")),
        batchIndex: 0,
        toolCallId: u.toolCallId,
        toolName: u.toolName,
        normalizedInput: validation.normalized,
        inputDigest: digest(JSON.stringify(validation.normalized)),
        resolvedEffect,
      };
      // 恢复回读同样可能遇到进程卡住或网络超时，沿用冻结的工具时限。
      const stepMs = def.timeoutPolicy.timeoutMs;
      const ctx: ToolExecutionContext = {
        recoveryReceipt,
        signal: stepMs > 0 ? AbortSignal.any([signal, AbortSignal.timeout(stepMs)]) : signal,
        workspaceRoot: this.deps.workspaceRoot,
        onProgress: () => {},
        timezone,
        executionPrivilege,
        readScope: this.deps.currentReadScope,
      };
      // 崩溃后没有正常工具结果。观察不出结论时必须保持未知，不能拿空结果跑普通核验。
      const observed = await this.deps.ports.verification.observePost?.(action, ctx, (preFingerprint ?? null) as JsonValue);
      if (!observed || ctx.signal.aborted) return undefined;
      const required = def.verification.requiredForSuccess || !!observed.requiredForSuccess;
      return {
        effect: observed,
        part: {
          waiting: false, waited: false, workReceipt: !!observed.applied, aborted: false, failed: !observed.applied,
          cleanRead: false, readFailure: false, outsideReads: false,
          requiredPassed: required && def.verification.mode === "REOBSERVE" && !!observed.applied,
          samples: [{ name: def.name, batchIndex: 0, input: action.inputDigest, effect: resolvedEffect.digest,
            ok: !!observed.applied, observation: undefined, external: false, plan: false }],
        },
        verification: {
          id: `ver_${actionId}`, actionId, at: now, mode: "REOBSERVE",
          required,
          status: observed.applied === null ? "SKIPPED" : observed.applied ? "PASSED" : "FAILED", detail: observed.detail,
          obligationKey: observed.applied ? obligationKey(def, u.input) : undefined,
        },
      };
    } catch {
      // 观察本身失败时不得假装观察过。调用方会把它降级到第三条分支。
      return undefined;
    }
  }

  interject(runId: RunId, content: string): string | undefined {
    const run = this.interruptsByRun.get(String(runId));
    if (!run || run.aborted || !run.interjections.accepting) return;
    const id = this.deps.ports.ids.next("interjection");
    this.deps.ports.transcript.enqueueInterjection(runId, id, content, this.deps.ports.clock.now());
    run.interjections.push({ id, content });
    return id;
  }

  stopJob(runId: RunId, id: string): boolean {
    return this.interruptsByRun.get(String(runId))?.jobs.stop(id) ?? false;
  }

  /** 仅子任务协调器使用。保留子段上下文，父段获得新预算后可以继续。 */
  pause(runId: RunId): void {
    const run = this.interruptsByRun.get(String(runId));
    if (!this.deps.ports.parentBudget || !run || run.aborted) return;
    run.paused = true;
    run.cancel("父任务暂停");
  }

  cancel(runId: RunId, reason?: string): void {
    this.interruptsByRun.get(String(runId))?.cancel(reason);
  }

  /**
   * 只读投影（M-1）。**不是恢复来源** —— 恢复走 transcript。
   *
   * 阶段 1 这里返回的 turnCount / budgetUsage / messageCount 全是硬编码 0，
   * 也就是「只读投影」返回假数据。A-7 之后 transcript 的 `RUN_META` 里
   * 已经有真实的累计事实可读，跨进程之后它更是「看一眼这个 Run 现在
   * 怎么样了」的唯一入口，所以这次读真的。
   *
   * 改成 async 是必然的：事实在库里。没有外部调用者依赖它的同步性。
   */
  async inspect(runId: RunId, existingEntries?: TranscriptEntry[]): Promise<RunSnapshot | undefined> {
    const ports = this.deps.ports;
    const spec = await ports.runs.getRunSpec(runId);
    if (!spec) return undefined;

    const entries = existingEntries ?? await ports.transcript.readAll(runId);
    const facts = readRunFacts(entries);
    const messages = rebuildFromEntries(entries);
    const status = (await ports.runs.getStatus(runId))!;
    let budgetUsage = facts?.budgetUsage ?? initialRunFacts(spec.createdAt).budgetUsage;
    if (facts && spec.origin.kind !== "SUBAGENT" && (facts.delegation || status === "RUNNING" ||
        status === "WAITING_FOR_APPROVAL" || status === "WAITING_FOR_INTERACTION")) {
      // 子调用可能比最近一次父段写入更新。先减去已汇总部分，再按各子最新提交重算。
      const children = await ports.runs.children(runId);
      if (children.length) {
        const usage = await Promise.all(children.map(async (row) => {
          const child = await ports.transcript.readRunSummary(row.runId);
          if (!child) throw new Error("缺少子任务的初始用量");
          return child.budgetUsage;
        }));
        budgetUsage = projectFamilyUsage(facts, usage);
      }
    }
    const consecutiveFailures = facts?.consecutiveFailures ?? 0;
    const inspectedAt = ports.clock.now();
    const budgetAt = status === "COMPLETED" || status === "FAILED" || status === "CANCELLED" || status === "PAUSED"
      ? entries.at(-1)?.createdAt ?? spec.createdAt : inspectedAt;

    return {
      runId,
      ...(spec.input.goal && { goal: goalSnapshot(spec.input.task, status, facts) }),
      recoveryCheckpointId: status === "RECOVERY_REQUIRED" ? facts?.recoveryCheckpointId : undefined,
      recoveryDecisions: readRecoveryDecisions(entries),
      jobs: this.interruptsByRun.get(String(runId))?.jobs.list() ?? [],
      ...(facts?.modelAttempt ? { modelAttempt: facts.modelAttempt } : {}),
      // 同 resume()：spec 在就意味着状态行在（同一个事务写下的）。
      status,
      turnCount: facts?.turnCount ?? 0,
      consecutiveFailures,
      budgetUsage,
      budget: budgetSnapshot(readBudgetState(spec, entries), { budgetUsage, consecutiveFailures }, budgetAt),
      messageCount: messages.length,
      // 阶段 2 测量装置的对外出口（P1-2）。见 RunSnapshot 上的注释。
      resumeBranchCounts: { ...(facts?.resumeBranchCounts ?? {}) },
      unmetCauseCounts: tallyUnmetCauses(facts?.verifications ?? []),
    };
  }

  children(parentRunId: RunId): Promise<RunListItem[]> {
    return this.deps.ports.runs.children(parentRunId);
  }

  /** 列出父任务，供运行时调用方检查。 */
  async list(limit?: number): Promise<RunListItem[]> {
    return this.deps.ports.runs.list(limit);
  }
}

/** 停在 RECOVERY_REQUIRED 时补的配对 result。副作用状态如实写 UNKNOWN。 */
function recoveryResult(u: UnpairedToolUse, branch: ResumeBranch): ModelContent {
  return {
    type: "tool_result",
    toolCallId: u.toolCallId,
    content: JSON.stringify({
      status: "RECOVERY_REQUIRED",
      reason:
        `上次运行在此工具执行期间结束，副作用状态无法从 transcript 判定（分支 ${branch}）。` +
        `已暂停，等待人工确认后再继续。`,
      sideEffectState: "UNKNOWN",
    }),
    isError: true,
  };
}

/**
 * 未达成的**必需**项按成因聚合。
 *
 * 不重复计算已经核验补做的目标。与 `settle-outcome.ts` 判
 * `COMPLETED_WITH_LIMITS` / `USER_REJECTED` 用的是同一个筛子，
 * 两处口径必须一致，否则报告里的数字和 outcome 会互相打架。
 *
 * 没写 `unmetCause` 的记成 `UNSPECIFIED`，不悄悄丢掉：一条「没做成但说不出
 * 为什么」的记录本身就是要暴露的东西（P3-9 记的三种口径不统一就是这么来的）。
 */
function tallyUnmetCauses(verifications: VerificationResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of unresolvedVerifications(verifications).failed) {
    const key = v.unmetCause ?? "UNSPECIFIED";
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/**
 * Runtime Facade（V05 §8.1）。
 *
 * 事件通过 generator 直接 yield，没有独立的 subscribe 通道。
 * 调用方 for await 消费，UI 投影与 Trace 落盘都在这一条流上。
 */

import type { RunEvent } from "../types/event.js";
import type { Terminal } from "../types/loop.js";
import { executionPrivilegeOf } from "../types/run.js";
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
import type { RunListItem, RunSegment, RuntimePorts, ToolExecutionContext } from "../ports/index.js";
import { assertResumeEndpointMatches, freezeRunSpec } from "../model/capability/profile-loader.js";
import {
  assertResumeExecutionPrivilegeMatches,
  assertResumeWorkspaceMatches,
} from "../workspace/index.js";
import type {
  ApprovalDecider,
  PreparedAction,
  ToolSnapshot,
  VerificationResult,
} from "../types/tool.js";
import type { ContextMessage, TranscriptEntry } from "../types/transcript.js";
import { applyDecision, budgetNotice, budgetSnapshot, BudgetDecisionConflict, readBudgetState, type BudgetDecision } from "../budget/policy.js";
import type { EndpointCapabilityProfile } from "../types/endpoint.js";
import type { ModelContent } from "../types/context.js";
import { lastVisibleNote } from "../context/checkpoint.js";
import { readProgressCheckpoint } from "../loop/progress-guard.js";
import { runLoop } from "../loop/run-loop.js";
import { settleWallOutcome } from "../verification/settle-outcome.js";
import { delegationFacts } from "../budget/delegation.js";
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
import { activeClock, copyEvidence, executeRunBatch } from "../loop/run-batch.js";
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
  assertResumeTools: (agent: RunSpec["agentSpec"]) => void;
  /**
   * 当前进程装配出来的执行特权档位（ADR-0012）。
   *
   * 【定】与 `currentEndpointProfile` 同一条纪律：
   * **只用来比对冻结的那一份，绝不用来顶替它**。执行期读的永远是
   * `executionPrivilegeOf(spec.agentSpec)`；缺失或非法的盘上值会 fail-fast。
   */
  currentExecutionPrivilege: ExecutionPrivilege;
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
  | "SKIPPED_BLOCKED"
  | "IDEMPOTENT_RETRY"
  | "OBSERVE_FIRST"
  | "RECOVERY_REQUIRED"
  | "UNKNOWN_TOOL";

/** 同一份已提交证据必须得到同样的选择。上一项待核实时，不得重试任何后续调用。 */
function recoveryBranch(def: ToolSnapshot["definition"] | undefined, facts: {
  blocked: boolean;
  canObserve: boolean;
  hasFingerprint: boolean;
  hasReceipt: boolean;
}): ResumeBranch {
  const { blocked, canObserve, hasFingerprint, hasReceipt } = facts;
  if (blocked) return "SKIPPED_BLOCKED";
  if (!def) return "UNKNOWN_TOOL";
  if (def.pauseOnUncertainEffect) return hasReceipt && canObserve ? "OBSERVE_FIRST" : "RECOVERY_REQUIRED";
  if (def.idempotency.isReadOnly || def.idempotency.isIdempotent) return "IDEMPOTENT_RETRY";
  if (canObserve && (!def.recoveryObservation.requiresPreFingerprint || hasFingerprint)) return "OBSERVE_FIRST";
  return "RECOVERY_REQUIRED";
}

export interface ResumeOptions {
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
  /** 决策理由。会进事件流与 Trace，供事后复盘。 */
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
    const frozen = freezeRunSpec(spec);
    const budget = readBudgetState(frozen);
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
        signal: interrupts.signal, steering: () => interrupts.interjections.signal,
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
      interrupts.cancel("执行段结束");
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
    if (!step.value.statusCommitted) await this.setStatus(runId, terminalToStatus(step.value.terminal));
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
    try {
      await this.setStatus(runId, next);
    } catch {
      /* 等待事件仍写入 Trace，审批结果与后续预算提交继续按实际状态校验。 */
    }
  }

  private async setStatus(runId: RunId, status: RunStatus): Promise<void> {
    await this.deps.ports.runs.setStatus(runId, status, this.deps.ports.clock.now());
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

    assertResumeEndpointMatches(
      { model: spec.agentSpec.model, profile: spec.endpointProfile },
      this.deps.currentEndpointProfile,
    );

    assertResumeWorkspaceMatches(spec.workspace, this.deps.workspaceRoot);

    assertResumeExecutionPrivilegeMatches(
      executionPrivilegeOf(spec.agentSpec),
      this.deps.currentExecutionPrivilege,
    );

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
    if (current === "COMPLETED" || current === "FAILED") {
      throw new Error(
        `Run ${runId} 已处于终态 ${current}，拒绝 resume。` +
          `重跑终态 Run 会重复已经结算过的副作用。`,
      );
    }
    this.deps.assertResumeTools(spec.agentSpec);
    /**
     * 【定】RECOVERY_REQUIRED 必须拿到一个显式决策才能离开。
     *
     * 少了这道闸门，「停下来交用户决定」就只是停一次 —— 再调一次 resume()
     * 就会因为配对已补齐而径直进主循环，副作用状态仍然没人确认过。
     */
    if (current === "RECOVERY_REQUIRED" && opts.recoveryDecision !== "ABORT" && opts.recoveryDecision !== "CONTINUE") {
      throw new Error(
        `Run ${runId} 停在 RECOVERY_REQUIRED：上次崩溃时有工具的副作用状态无法判定，` +
          `且它既不幂等也无法观察。\n` +
          `请人工确认外部状态后，带着决策重新调用：\n` +
          `  resume(runId, { recoveryDecision: "CONTINUE" })  // 已确认，销账并继续\n` +
          `  resume(runId, { recoveryDecision: "ABORT" })     // 不继续，收在 CANCELLED`,
      );
    }

    return { spec, current };
  }

  async *resume(runId: RunId, opts: ResumeOptions = {}): AsyncGenerator<RunEvent, StartResult> {
    const { spec, current } = await this.checkResume(runId, opts);
    const key = String(runId);
    // 本地检查和占用之间不能有 await。另一进程的并发恢复由存储事务仲裁。
    if (this.running.has(key)) {
      throw new Error(`Run ${runId} 已有一个循环在执行，拒绝并发 resume（一个 Run 只有一个循环）。`);
    }
    const ports = this.deps.ports;
    const interrupts = new RunInterrupts();
    this.interruptsByRun.set(key, interrupts);
    this.running.add(key);
    let segment: RunSegment | undefined;

    try {
      const entries = await ports.transcript.readAll(runId);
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
      const evidence = copyEvidence(priorFacts);
      // 已交还句柄的请求已经有结果，不会触发未配对恢复。原进程失联必须独立核对。
      for (const pending of priorFacts.pendingJobs ?? []) {
        evidence.recoveryItems.push({ ...pending, blocksRun: true });
      }
      const { verifications, recoveryItems, artifactChecks, completionSignals } = evidence;
      const expired = recoveryItems.flatMap((item) => item.jobId ? [item.jobId] : []);
      const branchCounts = { ...priorFacts.resumeBranchCounts };
      let lastSequence = Math.max(lastSeq, priorFacts.lastSequence);
      const snapshotFacts = (): ResumableRunFacts => ({
        ...priorFacts, ...evidence, pendingJobs: [], resumeBranchCounts: branchCounts, lastSequence,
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

      /** 循环纪律第 3 条：先落盘，再更新内存数组。resume 路径同样适用。 */
      const appendAndPush = async (content: ModelContent[], turn: number): Promise<void> => {
        const message: ContextMessage = { role: "user", origin: "TOOL", turn, content };
        lastSequence = await ports.transcript.append({
          runId,
          kind: "MESSAGE",
          message,
          pairedFacts: snapshotFacts(),
          createdAt: ports.clock.now(),
        });
        messages.push(message);
      };

      if (current === "BUDGET_REQUIRED") {
        if (!opts.budgetDecision || findUnpairedToolUses(messages).length ||
            recoveryItems.some((item) => item.blocksRun)) {
          throw new BudgetDecisionConflict("预算暂停缺少已配对的安全检查点，拒绝继续");
        }
        const decision = applyDecision(budget, opts.budgetDecision, priorFacts, ports.clock.now());
        const stop = decision.decision === "STOP";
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
          budgetTransition: { from: "BUDGET_REQUIRED", to: stop ? "FAILED" : "RUNNING", expectedSequence: lastSeq },
        });
        lastSequence = segment.sequence;
        budget = readBudgetState(spec, [...entries, { ...entry, sequence: lastSequence }]);
        if (entry.message) messages.push(entry.message);
        if (stop) yield await emit("BudgetExtensionDeclined", decision);
        else {
          yield await emit("BudgetExtensionGranted", decision);
          if (decision.decision === "UNLIMITED") yield await emit("BudgetModeChanged", decision);
          yield await emit("BudgetExecutionResumed", { checkpointId: decision.checkpointId, revision: decision.revision });
        }
      } else {
        // 首次执行和未追加过额度的普通恢复也可能仍在另一个进程中运行。
        segment = await ports.transcript.beginBudgetSegment({
          runId, kind: "RUN_META", createdAt: ports.clock.now(), meta: { metaKind: "BUDGET_SEGMENT_RESUMED" },
          budgetTransition: { from: current, to: current, expectedSequence: lastSeq },
        });
        lastSequence = segment.sequence;
      }
      // SUMMARY 的授权只消费一次。提交后进程崩溃时无法证明旧请求未发出，不能再次调用。
      const stopped = budget.decisions.at(-1)?.decision === "STOP";
      if (stopped || (budget.summaryOnly && !opts.budgetDecision)) {
        const terminal: Terminal = { reason: "BUDGET_EXHAUSTED" };
        const outcome = settleWallOutcome("BUDGET_EXHAUSTED", {
          verifications, recoveryItems, artifactChecks, completionSignals,
          summary: [stopped ? "用户选择结束本次执行。" : "一次性总结已中断，不重复提交。", lastNote].filter(Boolean).join("\n"),
        });
        if (!stopped) await this.setStatus(runId, "FAILED");
        yield await emit("LoopTerminated", { terminal, outcome });
        return { terminal, outcome };
      }

      interrupts.delegation = await ports.delegation?.open({
        runId, spec, budget, initial: priorFacts, resume: true,
        signal: interrupts.signal, steering: () => interrupts.interjections.signal,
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

      // ── 处理上一次停在 RECOVERY_REQUIRED 时用户给出的决策
      if (current === "RECOVERY_REQUIRED" && opts.recoveryDecision) {
        yield await emit("RecoveryResolved", {
          decision: opts.recoveryDecision,
          items: recoveryItems.length,
          note: opts.recoveryNote,
        });

        if (opts.recoveryDecision === "ABORT") {
          const terminal: Terminal = { reason: "ABORTED_TOOLS" };
          const outcome = settleWallOutcome("CANCELLED", {
            verifications,
            recoveryItems,
            artifactChecks,
            completionSignals,
            // R-7：outcome 必须能读出发生了什么。这条路径上「发生了什么」
            // 不是模型说的话，而是用户的恢复决策本身 —— 如实写它。
            summary:
              `用户对上次崩溃时状态未知的副作用给出 ABORT 决策，Run 收在 CANCELLED。` +
              (opts.recoveryNote ? `理由：${opts.recoveryNote}` : "未附理由。"),
          });

          yield await emit("LoopTerminated", { terminal, outcome });
          await ports.transcript.append(makeRunFactsEntry(runId, snapshotFacts(), ports.clock.now()));
          await this.setStatus(runId, "CANCELLED");
          return { terminal, outcome };
        }

        // CONTINUE：用户说他已经人工确认过外部状态了，这些项就此销账。
        // 【定】只有显式决策能销账 —— Runtime 自己不得判定「大概没事」。
        recoveryItems.length = 0;
      }

      // ── §18.2 的三条分支
      const unpaired = findUnpairedToolUses(messages);
      // 未配对的委派可能先于主循环恢复并等待子任务。把耗时随配对写回，下一段接着计时。
      const replayClock = activeClock(() => ports.clock.now(), priorFacts.budgetUsage.activeWallClockMs);
      if (unpaired.length) interrupts.delegation?.pool.setActiveClock(replayClock.read);
      const registry = new ToolRegistry(spec.agentSpec.toolSnapshots);
      const turn = messages[messages.length - 1]?.turn ?? 0;

      const blocked = () => recoveryItems.some((item) => item.blocksRun);
      const preFingerprints = readActionPreFingerprints(entries);
      const receipts = readReceipts(entries);
      for (const u of unpaired) {
        const def = registry.get(u.toolName)?.definition;
        const pre = preFingerprints.get(u.toolCallId);
        const receipt = receipts.get(u.toolCallId);
        const branch = recoveryBranch(def, {
          blocked: blocked(), canObserve: typeof ports.verification.observePost === "function",
          hasFingerprint: pre !== undefined, hasReceipt: receipt !== undefined,
        });
        branchCounts[branch] = (branchCounts[branch] ?? 0) + 1;
        yield await emit("ResumeUnpairedToolUse", {
          toolCallId: u.toolCallId, toolName: u.toolName, branch, hasPreFingerprint: pre !== undefined,
        });

        if (branch === "SKIPPED_BLOCKED") {
          const reason = `前项副作用待核实，本段未重新投递 ${u.toolName}，上次执行结果未知`;
          if (def?.verification.requiredForSuccess) {
            const actionId = asId<ActionId>(ports.ids.next("act"));
            verifications.push({
              id: "ver_" + actionId, actionId, mode: def.verification.mode, required: true,
              status: "SKIPPED", unmetCause: "BLOCKED", detail: reason, at: ports.clock.now(),
            });
          }
          await appendAndPush([{
            type: "tool_result", toolCallId: u.toolCallId, isError: true,
            content: JSON.stringify({ status: branch, reason, sideEffectState: "UNKNOWN" }),
          }], turn);
          continue;
        }

        // 已提交的外部写只能按原回执核验。没有回执时，消息本身无法证明请求是否已发出。
        if (def?.pauseOnUncertainEffect) {
          const observed = branch === "OBSERVE_FIRST" && receipt ? await this.observe(
            runId, def, u, interrupts.signal, spec.agentSpec.timezone,
            executionPrivilegeOf(spec.agentSpec), receipt,
          ) : undefined;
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
          await appendAndPush([result], turn);
          continue;
        }
        // ── 分支一：幂等或只读 → 真的重新执行一遍
        if (branch === "IDEMPOTENT_RETRY") {
          const batch = yield* executeRunBatch(
            [{ toolCallId: u.toolCallId, name: u.toolName, input: u.input }],
            asId<ModelInvocationId>(ports.ids.next("inv")), {
              turn, runId, spec, ports, registry, evidence, lastSequence, messages,
              signal: interrupts.signal, approvalDecider: this.deps.approvalDecider, workspaceRoot: this.deps.workspaceRoot,
              onEvent: async (event) => {
                lastSequence = event.sequence;
                replayClock.observe(event);
                await this.trackWaitStatus(runId, event);
              },
            },
          );
          await appendAndPush(batch.results, turn);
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
          );
          if (observed) {
            verifications.push(observed.verification);
            const applied = observed.verification.status === "PASSED";
            await appendAndPush(
              [
                {
                  type: "tool_result",
                  toolCallId: u.toolCallId,
                  content: JSON.stringify({
                    status: applied ? "RESUMED_OBSERVED_APPLIED" : "RESUMED_OBSERVED_NOT_APPLIED",
                    reason: observed.verification.detail,
                    // 观察是可信的：确认达成就是 APPLIED，确认未达成就是 NOT_STARTED。
                    // 这正是分支二相对分支三的全部价值 —— 把 UNKNOWN 变成已知。
                    sideEffectState: applied ? "APPLIED" : "NOT_STARTED",
                  }),
                  isError: !applied,
                },
              ],
              turn,
            );
            continue;
          }
          // 观察本身失败（抛异常 / 入参已不合 schema）→ 落第三条分支
          recoveryItems.push({
            what: `${u.toolName} → 无法观察`,
            blocksRun: true,
            sideEffectState: "UNKNOWN",
            toolCallId: u.toolCallId,
          });
          await appendAndPush([recoveryResult(u, "RECOVERY_REQUIRED")], turn);
          continue;
        }

        // ── 分支三：非幂等且不可观察 → 交用户决定
        recoveryItems.push({
          blocksRun: true,
          what: `${u.toolName} → ${branch === "UNKNOWN_TOOL" ? "冻结工具表未声明该工具" : "非幂等且不可观察"}`,
          sideEffectState: "UNKNOWN",
          toolCallId: u.toolCallId,
        });
        // 配对仍然要补齐：transcript 里留一个无 result 的 tool_use，
        // 下次再 resume 就是一个失真的世界（不变量 8 不因阻塞而豁免）。
        await appendAndPush([recoveryResult(u, branch)], turn);
      }

      const facts = snapshotFacts();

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
        yield await emit("RecoveryRequired", { items: recoveryItems.length });
        await ports.transcript.append(makeRunFactsEntry(runId, facts, ports.clock.now()));
        await this.setStatus(runId, "RECOVERY_REQUIRED");
        return { terminal: { reason: "RECOVERY_REQUIRED", recoveryItems } };
      }

      if (current === "RECOVERY_REQUIRED" && opts.recoveryDecision === "CONTINUE") {
        // 先持久化人工销账。状态改为 RUNNING 后崩溃也不会复活已处理的阻塞项。
        await ports.transcript.append(makeRunFactsEntry(runId, facts, ports.clock.now()));
      }
      if (expired.length) {
        const notice: ContextMessage = {
          role: "user", origin: "RUNTIME", turn: priorFacts.turnCount,
          content: [{ type: "text", text: `[系统事件] 上一段的作业句柄已失效：${expired.join("、")}。请核实外部状态，不要自动重放。` }],
        };
        lastSequence = await ports.transcript.append({ runId, kind: "MESSAGE", message: notice, createdAt: ports.clock.now() });
        messages.push(notice);
      }
      if (current !== "BUDGET_REQUIRED") await this.setStatus(runId, "RUNNING");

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
        initialProgress: readProgressCheckpoint(entries),
        resumeFrom: facts,
      });

      return yield* this.driveLoop(runId, gen);
    } finally {
      interrupts.cancel("执行段结束");
      await this.release(runId, interrupts, segment);
    }
  }

  private async release(runId: RunId, interrupts: RunInterrupts, segment?: RunSegment) {
    try {
      await interrupts.jobs.close();
      await interrupts.delegation?.close();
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
  ): Promise<{ verification: VerificationResult } | undefined> {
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
        signal: stepMs > 0 ? AbortSignal.any([signal, AbortSignal.timeout(stepMs)]) : signal,
        workspaceRoot: this.deps.workspaceRoot,
        onProgress: () => {},
        timezone,
        executionPrivilege,
      };
      // 崩溃后没有正常工具结果。观察不出结论时必须保持未知，不能拿空结果跑普通核验。
      const observed = await this.deps.ports.verification.observePost?.(action, ctx, (preFingerprint ?? null) as JsonValue);
      if (!observed) return undefined;
      return {
        verification: {
          id: `ver_${actionId}`, actionId, at: now, mode: "REOBSERVE",
          required: def.verification.requiredForSuccess,
          status: observed.applied ? "PASSED" : "FAILED", detail: observed.detail,
        },
      };
    } catch {
      // 观察本身失败时不得假装观察过。调用方会把它降级到第三条分支。
      return undefined;
    }
  }

  interject(runId: RunId, content: string): string | undefined {
    const run = this.interruptsByRun.get(String(runId));
    if (!run || run.aborted) return;
    const id = this.deps.ports.ids.next("interjection");
    run.interjections.push({ id, content });
    return id;
  }

  stopJob(runId: RunId, id: string): boolean {
    return this.interruptsByRun.get(String(runId))?.jobs.stop(id) ?? false;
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
    const budgetUsage = facts?.budgetUsage ?? initialRunFacts(spec.createdAt).budgetUsage;
    const consecutiveFailures = facts?.consecutiveFailures ?? 0;
    const inspectedAt = ports.clock.now();
    const budgetAt = status === "COMPLETED" || status === "FAILED" || status === "CANCELLED"
      ? entries.at(-1)?.createdAt ?? spec.createdAt : inspectedAt;

    return {
      runId,
      runSpecId: spec.id,
      jobs: this.interruptsByRun.get(String(runId))?.jobs.list() ?? [],
      // 同 resume()：spec 在就意味着状态行在（同一个事务写下的）。
      status,
      turnCount: facts?.turnCount ?? 0,
      consecutiveFailures,
      budgetUsage,
      budget: budgetSnapshot(readBudgetState(spec, entries), { budgetUsage, consecutiveFailures }, budgetAt),
      messageCount: messages.length,
      inspectedAt,
      // 阶段 2 测量装置的对外出口（P1-2）。见 RunSnapshot 上的注释。
      resumeBranchCounts: { ...(facts?.resumeBranchCounts ?? {}) },
      unmetCauseCounts: tallyUnmetCauses(facts?.verifications ?? []),
    };
  }

  children(parentRunId: RunId): Promise<RunListItem[]> {
    return this.deps.ports.runs.children(parentRunId);
  }

  /** 供 CLI 的 `--list-runs`。 */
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
 * 只数 `required && status !== "PASSED"` —— 与 `settle-outcome.ts` 判
 * `COMPLETED_WITH_LIMITS` / `USER_REJECTED` 用的是同一个筛子，
 * 两处口径必须一致，否则报告里的数字和 outcome 会互相打架。
 *
 * 没写 `unmetCause` 的记成 `UNSPECIFIED`，不悄悄丢掉：一条「没做成但说不出
 * 为什么」的记录本身就是要暴露的东西（P3-9 记的三种口径不统一就是这么来的）。
 */
function tallyUnmetCauses(verifications: VerificationResult[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of verifications) {
    if (!v.required || v.status === "PASSED") continue;
    const key = v.unmetCause ?? "UNSPECIFIED";
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

function terminalToStatus(t: Terminal): RunStatus {
  switch (t.reason) {
    case "COMPLETED":
    case "COMPLETED_WITH_LIMITS":
      return "COMPLETED";
    case "ABORTED_STREAMING":
    case "ABORTED_TOOLS":
      return "CANCELLED";
    // 【定】非终态。Run 还活着，等用户的恢复决策。
    case "RECOVERY_REQUIRED":
      return "RECOVERY_REQUIRED";
    case "BUDGET_REQUIRED":
      return "BUDGET_REQUIRED";
    default:
      return "FAILED";
  }
}

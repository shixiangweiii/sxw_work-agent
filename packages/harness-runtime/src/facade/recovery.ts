/** 只有暂停检查点可被消费。终止操作只需本地存储和冻结的执行身份，不必启动旧工具。 */
import { delegationGaps } from "../budget/delegation.js";
import { applyDecision, BudgetDecisionConflict, readBudgetState } from "../budget/policy.js";
import { lastVisibleNote } from "../context/checkpoint.js";
import type { RuntimePorts } from "../ports/index.js";
import { findUnpairedToolUses, readRunFacts, rebuildFromEntries } from "../transcript/index.js";
import type { RunEvent } from "../types/event.js";
import type { RunId } from "../types/ids.js";
import type { Terminal } from "../types/loop.js";
import { assertReadScopeMatches, executionPrivilegeOf, type AppliedRecoveryDecision, type ExecutionPrivilege, type ReadScope,
  type ResumableRunFacts, type RunStatus } from "../types/run.js";
import type { TranscriptEntry } from "../types/transcript.js";
import { prepareDeliveryWithdrawals } from "../verification/recheck-deliverables.js";
import { settleWallOutcome } from "../verification/settle-outcome.js";
import { assertResumeExecutionPrivilegeMatches, assertResumeWorkspaceMatches } from "../workspace/index.js";
import type { ResumeOptions, StartResult } from "./index.js";

export class RecoveryDecisionConflict extends Error {}

export function checkRecoveryOptions(status: RunStatus, opts: ResumeOptions): void {
  const { recoveryCheckpointId, recoveryDecision, recoveryNote } = opts;
  const supplied = recoveryDecision !== undefined || recoveryCheckpointId !== undefined || recoveryNote !== undefined;
  if (status !== "RECOVERY_REQUIRED") {
    if (supplied) throw new RecoveryDecisionConflict("本次执行没有等待人工核实的检查点，请刷新后确认。");
    return;
  }
  if (!recoveryCheckpointId || (recoveryDecision !== "CONTINUE" && recoveryDecision !== "ABORT") ||
      (recoveryNote !== undefined && typeof recoveryNote !== "string") || opts.budgetDecision !== undefined) {
    throw new RecoveryDecisionConflict("RECOVERY_REQUIRED 需要当前核实检查点及 CONTINUE 或 ABORT 决策。");
  }
}

export function recoveryDecisionFor(
  facts: ResumableRunFacts, opts: ResumeOptions, at: number,
): AppliedRecoveryDecision {
  checkRecoveryOptions("RECOVERY_REQUIRED", opts);
  const { recoveryCheckpointId, recoveryDecision, recoveryNote } = opts;
  if (!recoveryCheckpointId || !recoveryDecision || recoveryCheckpointId !== facts.recoveryCheckpointId ||
      !facts.recoveryItems.some((item) => item.blocksRun) || facts.pendingJobs?.length) {
    throw new RecoveryDecisionConflict("人工核实检查点已失效，请刷新并核对当前操作。");
  }
  return {
    recoveryCheckpointId, decision: recoveryDecision, items: [...facts.recoveryItems], at,
    ...(recoveryNote ? { note: recoveryNote } : {}),
  };
}

export function readRecoveryDecisions(entries: TranscriptEntry[]): AppliedRecoveryDecision[] {
  return entries.flatMap(({ meta }) =>
    meta?.metaKind === "RECOVERY_DECISION" ? [meta.decision as AppliedRecoveryDecision] : []);
}

export function isLocalStop(opts: ResumeOptions): boolean {
  return opts.recoveryDecision === "ABORT" || opts.budgetDecision?.decision === "STOP";
}

interface LocalStopDeps {
  workspaceRoot: string;
  currentExecutionPrivilege: ExecutionPrivilege;
  currentReadScope: ReadScope;
  ports: Pick<RuntimePorts, "runs" | "transcript" | "trace" | "artifacts" | "deliveryCheck"> & { clock: { now(): number } };
}

/** 结束决定、可读交接、子任务收尾和状态一起提交。即使首个诊断事件后退出，也无需再次处理。 */
export async function* stopPausedRun(
  deps: LocalStopDeps, runId: RunId, opts: ResumeOptions,
): AsyncGenerator<RunEvent, StartResult> {
  if (opts.signal?.aborted) return { terminal: { reason: "ABORTED_TOOLS" } };
  const { runs, transcript, trace, clock } = deps.ports;
  const spec = await runs.getRunSpec(runId);
  const current = await runs.getStatus(runId);
  if (!spec || !current || spec.origin.kind === "SUBAGENT") throw new Error("找不到可结束的父任务。");
  assertResumeWorkspaceMatches(spec.workspace, deps.workspaceRoot);
  assertResumeExecutionPrivilegeMatches(executionPrivilegeOf(spec.agentSpec), deps.currentExecutionPrivilege);
  assertReadScopeMatches(spec.agentSpec.readScope, deps.currentReadScope);
  checkRecoveryOptions(current, opts);
  if (!isLocalStop(opts) || (current === "BUDGET_REQUIRED") !== !!opts.budgetDecision) {
    throw new BudgetDecisionConflict("该检查点已处理或不属于当前执行。");
  }
  const entries = await transcript.readAll(runId);
  const facts = readRunFacts(entries);
  const budget = readBudgetState(spec, entries);
  if (!facts || !!budget.checkpoint !== !!opts.budgetDecision || facts.pendingJobs?.length ||
      findUnpairedToolUses(rebuildFromEntries(entries)).length) {
    throw new BudgetDecisionConflict("本次执行缺少安全检查点，无法就地结束。");
  }
  const at = clock.now();
  const stop = opts.budgetDecision && applyDecision(budget, opts.budgetDecision, facts, at);
  if (stop && (stop.decision !== "STOP" || facts.recoveryItems.some((item) => item.blocksRun))) {
    throw new BudgetDecisionConflict("请先核实未确认的外部操作。");
  }
  const abort = !stop ? recoveryDecisionFor(facts, opts, at) : undefined;
  if (opts.signal?.aborted) return { terminal: { reason: "ABORTED_TOOLS" } };
  const priorChecks = facts.artifactChecks ?? [];
  const withdrawals = await prepareDeliveryWithdrawals(runId, deps.ports, priorChecks);
  const artifactChecks = priorChecks.concat(withdrawals);
  const terminal: Terminal = stop ? { reason: "BUDGET_EXHAUSTED" } : { reason: "ABORTED_TOOLS" };
  const lastNote = lastVisibleNote(entries.flatMap((e) =>
    e.kind === "MESSAGE" && e.message?.origin === "MODEL" ? [e.message] : []));
  // 后续会话可能引用 outcome.summary。核实说明仅存本地决策和 Trace，不进入摘要或模型消息。
  const outcome = settleWallOutcome(stop ? "BUDGET_EXHAUSTED" : "CANCELLED", {
    delegatedGaps: delegationGaps(facts.delegation?.collected, (await runs.children(runId)).map((row) => row.runId)),
    ...facts, artifactChecks, summary: stop ? ["用户选择结束本次执行。", lastNote].filter(Boolean).join("\n")
      : "用户选择 ABORT，外部副作用仍待核实。",
  });
  // 回读文件或子任务期间取消，原检查点及其决定权仍归用户。
  if (opts.signal?.aborted) return { terminal: { reason: "ABORTED_TOOLS" } };
  const segment = await transcript.beginBudgetSegment({
    runId, kind: "RUN_META", createdAt: at,
    meta: { metaKind: stop ? "BUDGET_DECISION" : "RECOVERY_DECISION", decision: stop ?? abort },
    pairedFacts: { ...facts, artifactChecks, recoveryCheckpointId: undefined, finalOutcome: outcome },
    withdrawArtifacts: withdrawals,
    budgetTransition: { from: current, to: stop ? "FAILED" : "CANCELLED", expectedSequence: entries.at(-1)!.sequence },
    cancelPendingChildren: true,
  });
  try {
    const stamp = async () => ({ runId, sequence: await transcript.nextSequence(runId), occurredAt: clock.now() });
    const resolved: RunEvent = stop
      ? { ...await stamp(), type: "BudgetExtensionDeclined", payload: stop }
      : { ...await stamp(), type: "RecoveryResolved", payload: {
          recoveryCheckpointId: abort!.recoveryCheckpointId, decision: "ABORT", items: abort!.items.length, note: abort!.note,
        } };
    trace.emit(resolved);
    yield resolved;
    const ended: RunEvent = { ...await stamp(), type: "LoopTerminated", payload: { terminal, outcome } };
    trace.emit(ended);
    yield ended;
    return { terminal, outcome };
  } finally {
    await segment.release(clock.now());
  }
}

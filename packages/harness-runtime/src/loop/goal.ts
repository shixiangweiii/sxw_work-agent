/** 目标只约束自然收尾。永远不解析模型正文来获得操作权限或完成信号。 */
import type { ModelContent } from "../types/context.js";
import type { ToolRegistry } from "../tool-runtime/index.js";
import type {
  ArtifactCheckFact, CompletionSignalFact, GoalCheckpoint, GoalReceipt, GoalSnapshot, GoalStep, ResumableRunFacts, RunSpec, RunStatus,
} from "../types/run.js";

const STOP_LIMIT = 3;
// 观察成功只能证明调用有结果。即使模型不断换文件或网址，也不能无限忽略收尾反馈。
const MAX_AUTOMATIC_CONTINUATIONS = 8;

/** 入口冻结的开关和工具契约要同时存在，避免恢复时悄悄失去停止检查。 */
export function assertGoalMode(spec: RunSpec) {
  const tools = spec.agentSpec.toolSnapshots.filter((tool) => tool.definition.contextCheckpoint === "GOAL");
  if (tools.length !== (spec.input.goal === true ? 1 : 0) ||
      (spec.input.goal !== undefined && spec.input.goal !== true)) {
    throw new Error("目标模式与冻结的验收工具不一致，请检查执行规格。");
  }
}

/** 只接受本段已配对的真实工作观察。模型只能引用编号，工具名取自实际调用。
 * 不写整份索引到每轮 RunFacts。恢复一律要求新观察，只持久化已解析的申请。 */
export class WorkReceipts {
  private readonly work = new Map<string, { tool: string; turn: number }>();
  private readonly tail: string[] = [];
  private current: string[] = [];
  private turn = -1;

  add(turn: number, index: number, tool: string) {
    const ref = `T${turn}.${index + 1}`;
    this.work.set(ref, { tool, turn });
    if (this.turn !== turn) {
      this.turn = turn;
      this.current = [];
    }
    this.current.push(ref);
    this.tail.push(ref);
    if (this.tail.length > 12) this.tail.shift();
  }

  clear() { this.work.clear(); this.tail.length = 0; this.current = []; }

  labels(turn?: number): string | undefined {
    // 压缩摘要仅提示最近 12 项，整批首次回传时每项必须有编号。
    if (turn !== undefined && turn !== this.turn) return;
    const refs = turn === undefined ? this.tail : this.current;
    return refs.map((ref) => ref + "=" + this.work.get(ref)!.tool.slice(0, 64)).join(" ") || undefined;
  }

  resolve(requested: string[][], count: number, failedTurn?: number) {
    if (requested.length !== count) {
      return { issue: `需要 ${count} 行工作回执编号，实际收到 ${requested.length} 行，请按最新计划逐项列出` };
    }
    const sources: GoalReceipt[][] = [];
    let fresh = !failedTurn;
    for (const [index, refs] of requested.entries()) {
      const row: GoalReceipt[] = [];
      for (const ref of refs) {
        const match = this.work.get(ref);
        if (!match) return { issue: `第 ${index + 1} 项引用的 ${ref} 不是当前有效工作回执，请核实后重新提交` };
        if (match.turn > (failedTurn ?? 0)) fresh = true;
        row.push({ ref, tool: match.tool });
      }
      sources.push(row);
    }
    return fresh ? { sources } : { issue: "请引用最近失败之后重新核实的工作回执" };
  }
}

function planSteps(json: string): GoalStep[] {
  const { steps } = JSON.parse(json);
  if (!Array.isArray(steps) || !steps.length || !steps.every((item) =>
    typeof item?.step === "string" && ["completed", "pending", "blocked", "in_progress"].includes(item.status))) {
    throw new Error("计划回执缺少步骤或状态");
  }
  return steps;
}

/** 正常批次和恢复时逐条补配对共用。只读显式标记、脱敏后且外置前的检查点。 */
export function goalAfterResults(
  prior: GoalCheckpoint, results: ModelContent[], turn: number,
  calls: readonly { name: string; toolCallId: string }[], registry: ToolRegistry,
  receipts?: WorkReceipts,
): GoalCheckpoint {
  const goal: GoalCheckpoint = { ...prior, report: undefined };
  for (const [index, result] of results.entries()) {
    if (result.type !== "tool_result") continue;
    if (result.deniedByHuman || result.approvalMissing) {
      goal.denied = { turn, byHuman: !!result.deniedByHuman || (goal.denied?.turn === turn && goal.denied.byHuman) };
    }
    if (result.isError || result.goalEvidence === "NEGATIVE") {
      // 无效的计划或申请只需修正参数。工作失败之后，至少要有更新一轮的成功观察。
      const call = calls.find((c) => c.toolCallId === result.toolCallId);
      if (!call || !registry.get(call.name)?.definition.contextCheckpoint) goal.failedTurn = turn;
      continue;
    }
    if (result.planCheckpoint !== undefined) {
      goal.steps = planSteps(result.planCheckpoint);
    } else if (result.goalCheckpoint !== undefined) {
      // 同批的其他操作尚未向模型反馈，不能提前替它们签收。
      if (calls.length !== 1) continue;
      const { status, evidence, receipts: requested } = JSON.parse(result.goalCheckpoint);
      if ((status === "complete" || status === "blocked") && typeof evidence === "string" && evidence.trim()) {
        // 补配对时没有当前段的工作依据。保留申请事实，继续由收尾检查反馈缺口。
        goal.report = { status, evidence, ...(status === "complete" && receipts
          ? receipts.resolve(requested, goal.steps?.length ?? 1, goal.failedTurn) : {}) };
      }
    } else if (result.goalEvidence) {
      // 人工接管改变的外部状态需要事后核实。辅助查询不能洗掉失败或代替一次实际工作。
      const call = calls.find((c) => c.toolCallId === result.toolCallId);
      if (call && registry.get(call.name)?.definition.waitsForHumanInteraction) {
        goal.observationTurn = undefined;
        receipts?.clear();
      }
    } else if (!result.stillWaiting && !result.skillActivation && !result.notesCheckpoint) {
      const call = calls[index];
      if (call?.toolCallId === result.toolCallId) receipts?.add(turn, index, call.name);
      goal.observationTurn = turn;
      if (goal.denied && turn > goal.denied.turn) goal.denied = undefined;
      goal.misses = 0;
    }
  }
  return goal;
}

export function hasMissingDelivery(signals: CompletionSignalFact[], checks: ArtifactCheckFact[]): boolean {
  if (!signals.length) return false;
  const delivered = new Map(checks.filter((check) => check.role === "DELIVERABLE" && check.ok)
    .map((check) => [check.logicalId, check.at]));
  return signals.some((signal) => (signal.kind === "UNDECLARED_FILE_WRITE" && !delivered.size) ||
    (signal.kind === "MISSING_DELIVERY" && (delivered.get(signal.detail) ?? -Infinity) < signal.at));
}

interface StopCheck {
  truncated: boolean;
  jobs: number;
  pendingAgents: number;
  delegationGaps: number;
  missingDelivery: boolean;
}

/** 拦下的总结也算一轮。直到新的工作回执到达，单改计划和重提申请都不能刷新止损次数。 */
export function reviewGoal(goal: GoalCheckpoint, check: StopCheck): GoalCheckpoint {
  // 已领取的子任务可能因上游缺件而无法补救，此时允许交还用户，但不能报达成。
  if (goal.report?.status === "blocked" && !check.jobs && !check.pendingAgents) {
    return { ...goal, reason: "模型报告外部阻碍，请核对解除条件后恢复", pending: "BLOCKED" };
  }
  const gaps: string[] = [];
  if (check.jobs) gaps.push(`有 ${check.jobs} 个后台作业未收取，请检查并收取结果`);
  if (check.delegationGaps) gaps.push("有子任务未收取或有待处理的缺口，请核实并处理");
  if (check.missingDelivery) gaps.push("仍有交付物未登记，请逐项核实文件并补交缺失的版本");
  const open = goal.steps?.filter(({ status }) => status !== "completed").length;
  if (open) gaps.push(`计划还有 ${open} 项未完成，请执行或根据事实调整计划`);
  if (goal.failedTurn && goal.failedTurn >= (goal.observationTurn ?? 0)) {
    gaps.push("最近的工作有失败项，请检查错误并用新的成功回执核实结果");
  } else if (!goal.observationTurn) gaps.push("缺少成功的工作回执，请实际执行并核实结果");
  if (!goal.report) gaps.push("尚未单独提交有效的目标验收申请");
  if (goal.report?.issue) gaps.push(goal.report.issue);
  if (goal.report?.status === "complete" && !goal.report.sources && !goal.report.issue && goal.observationTurn) {
    gaps.push("缺少可核对的回执编号，请按当前计划重新申请");
  }
  if (check.truncated) gaps.push("最后回复不完整，请提供完整且简洁的总结");
  if (!gaps.length) return { ...goal, reason: undefined };

  const misses = goal.misses + 1;
  const checks = goal.automaticChecks ?? 0;
  const pause = misses >= STOP_LIMIT || checks >= MAX_AUTOMATIC_CONTINUATIONS;
  const why = misses >= STOP_LIMIT ? `连续 ${misses} 次收尾未通过，已暂停。`
    : pause ? `已自动续跑 ${checks} 次仍未通过验收，已暂停。` : "";
  return {
    ...goal, misses, report: undefined, pending: pause ? "PAUSED" : "CONTINUE",
    automaticChecks: checks + (pause ? 0 : 1),
    reason: why + gaps.join("。"),
    continuations: goal.continuations + (pause ? 0 : 1),
  };
}

export function goalFeedback(goal: GoalCheckpoint): string {
  const prefix = goal.pending === "CONTINUE" ? `目标尚未达成。${goal.reason}。`
    : `用户已恢复目标。上次暂停时的记录为「${goal.reason}」。请重新核实当前状态，已失效的作业句柄不可复用。`;
  return `[目标检查] ${prefix}` +
    "按原始目标和用户补充继续，不要缩小范围、重复已执行的写入或绕过审批。" +
    "全部达成后，单独调用目标工具提交逐项核实证据，再给出总结。确实无法继续时提交阻塞依据和解除条件。";
}

export function goalSnapshot(objective: string, status: RunStatus, facts?: ResumableRunFacts): GoalSnapshot {
  const goal = facts?.goal;
  const outcome = facts?.finalOutcome;
  const completed = status === "COMPLETED" && outcome?.kind === "SUCCESS" && goal?.report?.status === "complete";
  const state = completed ? "COMPLETE"
    : status === "COMPLETED" || status === "FAILED" ? "UNMET"
    : status === "PAUSED" && goal?.pending === "BLOCKED" ? "BLOCKED"
    : ["PAUSED", "CANCELLED", "BUDGET_REQUIRED", "RECOVERY_REQUIRED"].includes(status) ? "PAUSED"
    : "ACTIVE";
  const reason = state === "UNMET" ? outcome?.incompleteItems[0]?.what ?? "执行结束，目标未通过验收。"
    : status === "BUDGET_REQUIRED" ? "等待预算决定。" : status === "RECOVERY_REQUIRED" ? "等待人工核实。"
    : status === "CANCELLED" ? "执行已取消，可恢复原目标。" : goal?.reason;
  return {
    objective, status: state, continuations: goal?.continuations ?? 0,
    reason, steps: goal?.steps, evidence: goal?.report?.evidence, sources: goal?.report?.sources,
  };
}

/** 原始 RunSpec 冻结不变。有效额度由同一份 transcript 的检查点和授权顺序重建。 */
import { readBudgetAxes, type BudgetAxis, type BudgetAxisReading } from "./index.js";
import type { BudgetUsage, RunBudgets, RunSpec } from "../types/run.js";
import type { TranscriptEntry } from "../types/transcript.js";

export type BudgetResourceAxis = Exclude<BudgetAxis, "consecutiveFailures">;

export interface RunBudgetPolicy {
  mode: "STANDARD" | "UNLIMITED";
  onExhausted: "ASK_USER" | "STOP";
  defaultExtraTurns: number;
  guardFailures: boolean;
}

export interface BudgetDecision {
  checkpointId: string;
  decision: "EXTEND" | "UNLIMITED" | "STOP" | "SUMMARY";
  increments?: Record<string, number>;
  guardFailures?: boolean;
}

export interface BudgetCheckpoint {
  checkpointId: string;
  blocked: BudgetResourceAxis[];
  createdAt: number;
  revision: number;
}

export interface AppliedBudgetDecision extends BudgetDecision {
  at: number;
  revision: number;
  before: BudgetAxisReading[];
  after: BudgetAxisReading[];
}

export interface RunBudgetSnapshot {
  policy: RunBudgetPolicy;
  revision: number;
  axes: BudgetAxisReading[];
  checkpoint?: BudgetCheckpoint;
  decisions: AppliedBudgetDecision[];
  summaryOnly: boolean;
}

export class BudgetDecisionConflict extends Error {}

export function validateBudgetPolicy(input: unknown): RunBudgetPolicy {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("预算策略必须是对象");
  const { mode, onExhausted, defaultExtraTurns, guardFailures } = input as RunBudgetPolicy;
  if (mode !== "STANDARD" && mode !== "UNLIMITED") throw new Error("无效的预算模式");
  if (onExhausted !== "STOP" && onExhausted !== "ASK_USER") throw new Error("无效的预算耗尽策略");
  if (!Number.isSafeInteger(defaultExtraTurns) || defaultExtraTurns <= 0) throw new Error("默认追加轮次必须是正整数");
  if (typeof guardFailures !== "boolean" || (!guardFailures && mode !== "UNLIMITED")) {
    throw new Error("只有长任务模式可以明确关闭连续失败保护");
  }
  return { mode, onExhausted, defaultExtraTurns, guardFailures };
}

export interface BudgetState extends Omit<RunBudgetSnapshot, "axes"> {
  budgets: RunBudgets;
  /** 已登记的总墙钟下限。仅用于预算读数，不改写事件时间和活跃时长。 */
  totalClockFloorAt: number;
}

/** 只从落盘授权恢复，不能拿新部署的启动参数给旧 Run 增加额度。 */
export function readBudgetState(spec: RunSpec, entries: TranscriptEntry[] = []): BudgetState {
  const state: BudgetState = {
    policy: validateBudgetPolicy(spec.budgetPolicy),
    budgets: { ...spec.budgets },
    totalClockFloorAt: spec.createdAt,
    revision: 0,
    decisions: [],
    summaryOnly: false,
  };
  for (const { kind, meta, message } of entries) {
    if (kind !== "RUN_META" && !(kind === "MESSAGE" && message?.origin === "RUNTIME")) continue;
    if (meta?.metaKind === "BUDGET_CHECKPOINT") {
      const item = meta.checkpoint as BudgetCheckpoint;
      if (state.checkpoint || !item?.checkpointId || item.revision !== state.revision) {
        throw new BudgetDecisionConflict("预算检查点版本不连续，无法恢复");
      }
      state.checkpoint = item;
      // 定时器可能先于系统时钟触顶。按当时的限额固定下限，避免把后续追加的额度也算作已用。
      const elapsed = item.blocked.includes("totalWallClockMs") ? state.budgets.maxTotalWallClockMs ?? 0 : 0;
      state.totalClockFloorAt = Math.max(state.totalClockFloorAt, item.createdAt, spec.createdAt + elapsed);
    }
    if (meta?.metaKind === "BUDGET_DECISION") {
      const decision = meta.decision as AppliedBudgetDecision;
      if (!state.checkpoint || decision?.revision !== state.revision + 1 ||
          decision.checkpointId !== state.checkpoint.checkpointId) {
        throw new BudgetDecisionConflict("预算授权缺少对应检查点，无法恢复");
      }
      state.decisions.push(decision);
      state.totalClockFloorAt = Math.max(state.totalClockFloorAt, decision.at);
      state.revision = decision.revision;
      state.summaryOnly = decision.decision === "SUMMARY";
      if (decision.decision === "UNLIMITED") {
        state.policy = { ...state.policy, mode: "UNLIMITED", guardFailures: decision.guardFailures ?? true };
      }
      for (const { field, limit } of decision.after) {
        if (limit !== undefined) state.budgets[field] = limit;
      }
      delete state.checkpoint;
    }
  }
  return state;
}

/** 仅转述额度事实，避免模型继续遵循上一个执行段的旧收尾提醒。 */
export function budgetNotice(decision: AppliedBudgetDecision): string {
  const text = decision.decision === "UNLIMITED"
    ? "本次执行的累计资源不再设上限"
    : "当前额度（已用/上限）" + decision.after
      .filter(({ axis }) => decision.increments?.[axis] !== undefined)
      .map(({ axis, used, limit }) => axis + " " + used + "/" + limit).join("、");
  return "[系统提示] 用户已更新预算，" + text + "。请继续原任务，保留已有成果。预算决定不授权任何工具操作。";
}

interface Reading {
  budgetUsage: BudgetUsage;
  consecutiveFailures: number;
}

export function blockedResources(axes: BudgetAxisReading[]): BudgetResourceAxis[] {
  return axes.flatMap(({ axis, limit, used }) =>
    axis !== "consecutiveFailures" && limit !== undefined && used >= limit ? [axis] : []);
}

export function budgetSnapshot(state: BudgetState, facts: Reading, now: number): RunBudgetSnapshot {
  const { budgets, checkpoint, totalClockFloorAt, ...rest } = state;
  const axes = readBudgetAxes({
    usage: facts.budgetUsage, consecutiveFailures: facts.consecutiveFailures, budgets, policy: state.policy,
    now: Math.max(now, totalClockFloorAt),
  });
  // 等候追加暂停 active 计时，total 仍可能在用户决定之前触顶。
  return { ...rest, axes, ...(checkpoint ? { checkpoint: { ...checkpoint, blocked: blockedResources(axes) } } : {}) };
}

/** 交互预检和实际授权共用相同的轴、溢出和充足性判据。提交时仍须按最新读数重验。 */
export function validateIncrements(before: BudgetAxisReading[], changes?: Record<string, number>) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes) || !Object.keys(changes).length) {
    throw new BudgetDecisionConflict("请逐项填写要追加的额度");
  }
  const increments: Record<string, number> = {};
  for (const [key, value] of Object.entries(changes)) {
    const axis = before.find((a) => a.axis === key);
    if (!axis || axis.axis === "consecutiveFailures" || axis.limit === undefined ||
        !Number.isSafeInteger(value) || value <= 0 || !Number.isSafeInteger(axis.limit + value)) {
      throw new BudgetDecisionConflict("预算增量必须为可追加资源的正整数且不得溢出");
    }
    increments[key] = value;
  }
  const remaining = before.filter(({ axis, used, limit }) => axis !== "consecutiveFailures" &&
    limit !== undefined && used >= limit + (increments[axis] ?? 0));
  if (remaining.length) throw new BudgetDecisionConflict("追加后的上限仍未超过累计用量，请继续增加：" +
    remaining.map((item) => item.axis).join("、"));
  return increments;
}

/** 校验本次增量，不能部分解除阻塞后立即在另一轴再次撞墙。 */
export function applyDecision(
  state: BudgetState, input: BudgetDecision, facts: Reading, now: number,
): AppliedBudgetDecision {
  const { checkpoint, axes: before } = budgetSnapshot(state, facts, now);
  if (!checkpoint || input?.checkpointId !== checkpoint.checkpointId) {
    throw new BudgetDecisionConflict("预算检查点已失效，请刷新确认");
  }
  const { decision, guardFailures } = input;
  if (!["EXTEND", "SUMMARY", "STOP", "UNLIMITED"].includes(decision) ||
      (guardFailures !== undefined && (decision !== "UNLIMITED" || typeof guardFailures !== "boolean")) ||
      (input.increments !== undefined && decision !== "EXTEND")) {
    throw new BudgetDecisionConflict("无效的预算决策或额外参数");
  }
  const onlyTurns = checkpoint.blocked.length === 1 && checkpoint.blocked[0] === "turns";
  if (decision === "SUMMARY" && !onlyTurns) {
    throw new BudgetDecisionConflict("仅轮次用尽且其他资源有余额时可以申请一次无工具总结");
  }
  const budgets = { ...state.budgets };
  const policy = { ...state.policy };
  let increments: Record<string, number> | undefined;
  if (decision === "EXTEND" || decision === "SUMMARY") {
    const changes = decision === "SUMMARY" ? { turns: 1 }
      : input.increments === undefined && onlyTurns ? { turns: policy.defaultExtraTurns } : input.increments;
    increments = validateIncrements(before, changes);
    for (const axis of before) {
      const extra = increments[axis.axis];
      if (extra !== undefined) budgets[axis.field] = axis.limit! + extra;
    }
  } else if (decision === "UNLIMITED") {
    policy.mode = "UNLIMITED";
    policy.guardFailures = guardFailures ?? true;
  }
  const after = budgetSnapshot({ ...state, budgets, policy }, facts, now).axes;
  const blocked = blockedResources(after);
  if (decision !== "STOP" && blocked.length) {
    throw new BudgetDecisionConflict("追加后的上限仍未超过累计用量，请继续增加：" + blocked.join("、"));
  }
  return {
    checkpointId: checkpoint.checkpointId, decision, at: now, revision: state.revision + 1, before, after,
    ...(increments ? { increments } : {}), ...(guardFailures !== undefined ? { guardFailures } : {}),
  };
}

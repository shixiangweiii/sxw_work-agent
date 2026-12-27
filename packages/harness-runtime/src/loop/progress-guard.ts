/**
 * 批结算后判断是否在重复。只使用工具结果，不把心跳或模型自述当作进展。
 * 这里只判断可观测的短循环。任务是否完成仍由独立的验证与交付物事实决定。
 */
import type { BatchOutcome } from "../action/settle-batch.js";
import type { ToolRegistry } from "../tool-runtime/index.js";
import { digest } from "../types/ids.js";
import type { ProgressSignal } from "../types/event.js";
import type { TranscriptEntry } from "../types/transcript.js";

export const NO_PROGRESS_THRESHOLD = 3;
const MAX_CYCLE = 3;
const GOAL_MAX_CYCLE = 12;
const MAX_IDLE_BATCHES = 12;
const GOAL_STAMP = digest(JSON.stringify(["GOAL"]));

/** 随工具结果整批提交。只保存有界的摘要，不保留原始参数、正文或图像。 */
export interface ProgressCheckpoint {
  recent: string[];
  idleBatches?: number;
  pending?: ProgressSignal;
}

export function readProgressCheckpoint(entries: TranscriptEntry[]): ProgressCheckpoint | undefined {
  // 压缩前的最后一次判断可能已不在重建的消息窗口里，故从原始条目读取。
  const entry = entries.findLast((e) => e.kind === "MESSAGE" && e.meta?.["progress"] !== undefined);
  return entry?.meta?.["progress"] as ProgressCheckpoint | undefined;
}

/** 只比较等长完整周期，ABAB 给一次提示，ABABA 不因相位旋转重复提示。 */
function repeatedTail(history: string[], period: number, repeats: number): boolean {
  const start = history.length - period * repeats;
  if (start < 0) return false;
  for (let i = start + period; i < history.length; i++) {
    if (history[i] !== history[i - period]) return false;
  }
  return true;
}

export class ProgressGuard {
  constructor(private state: ProgressCheckpoint = { recent: [] }, private readonly goal = false) {}

  get checkpoint(): ProgressCheckpoint {
    return this.state;
  }

  consumeWarning(): ProgressCheckpoint {
    this.state = { ...this.state, pending: undefined };
    return this.state;
  }

  /** 已取得验收反馈的申请不再算连续空调。真正的工具重复及无工作计数仍跨自动续跑保留。 */
  afterGoalReview(userAction: boolean): ProgressCheckpoint {
    if (userAction) this.state = { recent: [] };
    else if (this.state.recent.at(-1) === GOAL_STAMP) {
      this.state = { ...this.state, recent: this.state.recent.slice(0, -1) };
    }
    return this.state;
  }

  settle(parts: BatchPart[], failures: number, blocked: boolean) {
    // 同一模型批可能分多次恢复。合并本批全部结果后才计一次失败和进展。
    const passed = parts.some((part) => part.requiredPassed);
    const failed = parts.some((part) => part.failed);
    const consecutiveFailures = passed ? 0 : failures + Number(failed);
    const checkpoint = blocked || parts.some((part) => part.aborted) ? undefined : this.observe(parts);
    return { consecutiveFailures, checkpoint };
  }

  private observe(parts: BatchPart[]): ProgressCheckpoint {
    const all = parts.flatMap((part) => part.samples);
    const idle = this.state.idleBatches ?? 0;
    const result = this.observeCycle(parts, all);
    if (!this.goal || parts.some((p) => p.workReceipt)) return result;
    // 错误入参、只改计划或控制查询，即使每次换参数和排列，也有独立于预算的止损。
    // 实际在等待同一作业时不增加计数，零等待的忙轮询不享受此豁免。
    const idleBatches = idle + Number(!parts.some((p) => p.waited));
    this.state = { ...result, idleBatches };
    if (idleBatches >= MAX_IDLE_BATCHES) {
      this.state.pending = {
        toolName: all.map((s) => s.name).join("+") || "等待查询",
        inputDigest: digest(JSON.stringify(all.map((s) => s.input))),
        cycleLength: 1, repeats: idleBatches, idle: true,
      };
    }
    return this.state;
  }

  private observeCycle(parts: BatchPart[], all: BatchPart["samples"]): ProgressCheckpoint {
    if (!all.length && parts.some((part) => part.waiting)) return this.state;
    const business = all.filter((s) => !s.plan && !("goal" in s)).map(({ batchIndex: _, ...sample }) => sample);
    // 只读外部状态可能在等页面加载，沿用纯观察重置规则。只改计划则计作同一种动作。
    if (!all.length || (business.length > 0 && business.every((s) => s.external))) {
      this.state = { recent: [] };
      return this.state;
    }
    // 只换验收措辞不算新工作。计划和申请使用不同指纹，正常的「更新计划 → 提交申请」不会误报。
    const control = all.some((s) => "goal" in s) ? "GOAL" : "PLAN";
    const fingerprint = digest(JSON.stringify(business.length ? business : [control]));
    const limit = this.goal ? GOAL_MAX_CYCLE : MAX_CYCLE;
    const recent = [...this.state.recent, fingerprint].slice(-limit * NO_PROGRESS_THRESHOLD);
    this.state = { recent };
    for (let period = 1; period <= limit; period++) {
      const stop = repeatedTail(recent, period, NO_PROGRESS_THRESHOLD);
      if (!stop && !repeatedTail(recent, period, NO_PROGRESS_THRESHOLD - 1)) continue;
      if (!stop && repeatedTail(recent.slice(0, -1), period, NO_PROGRESS_THRESHOLD - 1)) break;
      this.state.pending = {
        toolName: all.map((s) => s.name).join("+"),
        inputDigest: digest(JSON.stringify(all.map((s) => s.input))),
        cycleLength: period,
        repeats: stop ? NO_PROGRESS_THRESHOLD : NO_PROGRESS_THRESHOLD - 1,
      };
      break;
    }
    return this.state;
  }
}

/** 重放中间态只保存进展摘要。入参、Effect 及正文已在各自的执行记录里。 */
export type BatchPart = ReturnType<typeof summarizeBatch>;

export function summarizeBatch(outcome: BatchOutcome, registry: ToolRegistry) {
  // 等待同一作业时，相同入参和静默输出是正常的。仅豁免确实仍在等待的操作。
  const waiting = new Set(outcome.attempts.filter((a) => a.status === "YIELDED" || a.stillWaiting).map((a) => a.actionId));
  const observed = outcome.batch.actions.filter((a) =>
    !waiting.has(a.id) || registry.get(a.toolName)?.definition.backgroundControl);
  const samples = observed.map((action) => {
    const def = registry.get(action.toolName)!.definition;
    const result = outcome.results[action.batchIndex];
    const ok = result?.type === "tool_result" && !result.isError;
    const read = def.idempotency.isReadOnly;
    // 引用 ID 每次外置都会变。对实际资源比字节哈希，对内联观察比脱敏后的工具正文。
    // 写操作的回执和耗时也可能每次不同，不把回执变化当作前进。
    const observation = read && ok
      ? result.resourceRefs?.length
        ? result.resourceRefs.map((ref) => ref.contentHash)
        : digest(result.content)
      : undefined;
    return {
      batchIndex: action.batchIndex,
      name: action.toolName,
      input: action.inputDigest,
      effect: action.resolvedEffect.digest,
      ok,
      observation,
      external: read && def.stateOutsideTranscript,
      plan: def.contextCheckpoint === "PLAN" || def.contextCheckpoint === "NOTES",
      ...(ok && def.contextCheckpoint === "GOAL" && { goal: true }),
    };
  });
  const all = [
    ...samples,
    ...outcome.rejectedInputs.map((r) => ({ ...r, external: false, plan: false })),
  ].sort((a, b) => a.batchIndex - b.batchIndex);
  return {
    samples: all, waiting: waiting.size > 0, aborted: outcome.aborted,
    workReceipt: outcome.results.some((r) => r.type === "tool_result" && !r.isError &&
      (!r.goalEvidence || r.goalEvidence === "HISTORICAL") &&
      !r.stillWaiting && !r.skillActivation && !r.planCheckpoint && !r.goalCheckpoint),
    waited: outcome.attempts.some((a) => waiting.has(a.actionId) && (a.finishedAt ?? a.startedAt) - a.startedAt >= 1_000),
    requiredPassed: outcome.verifications.some((v) => v.required && v.status === "PASSED"),
    // 观察已过期且明确未投递时不算一次工具失败。
    failed: outcome.rejectedInputs.length > 0 || outcome.attempts.some((a) =>
      a.status === "FAILED" && !(a.error?.retryability === "AFTER_REOBSERVATION" && a.sideEffectState === "NOT_STARTED")),
  };
}

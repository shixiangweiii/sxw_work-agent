import type {
  CompactionCompletion, CompactionEvaluation, ContextComposition, ContextFrame,
  ContextFrameOutcome, TokenCount,
} from "../types/context.js";
import { NO_GAIN_LIMIT } from "./checkpoint.js";

/** 不重新分词，也不记录实际文本。图像已经计入其工具结果，在此拆出来单列。 */
export function contextComposition(frame: ContextFrame): ContextComposition {
  const sum: ContextComposition = {
    system: 0, notices: 0, user: 0, assistant: 0, reasoning: 0,
    toolCalls: 0, toolResults: 0, images: 0, toolDefinitions: frame.fixedOverheadTokens,
  };
  for (const { kind, source, estimatedTokens: n } of frame.items) {
    switch (kind) {
      case "SYSTEM_INSTRUCTION": sum.system += n; break;
      case "SYSTEM_NOTICE": sum.notices += n; break;
      case "USER_MESSAGE":
        if (source.kind === "USER") sum.user += n;
        else sum.notices += n;
        break;
      case "ASSISTANT_MESSAGE": sum.assistant += n; break;
      case "MODEL_REASONING": sum.reasoning += n; break;
      case "MODEL_TOOL_CALL": sum.toolCalls += n; break;
      case "TOOL_RESULT": sum.toolResults += n; break;
    }
  }
  sum.images = Object.values(frame.liveImages).reduce((n, image) => n + image.estimatedTokens, 0);
  sum.toolResults = Math.max(0, sum.toolResults - sum.images);
  return sum;
}

/** 每次越线均报告结果。只累计实际无收益或没有可移出历史，暂缓最新截图不算失败。 */
export function compactionCompletion(
  evaluated: CompactionEvaluation, outcome: ContextFrameOutcome, candidateCount: TokenCount | undefined,
  durationMs: number, retryTurn?: number,
): CompactionCompletion {
  const { turn, strategy, inputTokens, targetTokens } = evaluated;
  const record = outcome.compactionApplied[0];
  const afterTokens = record ? outcome.count.tokens : inputTokens;
  let status: CompactionCompletion["status"];
  let reason: CompactionCompletion["reason"];
  if (outcome.status === "PROTOCOL_INVALID") {
    status = "FAILED";
    reason = evaluated.reason === "INVALID_PAIRING" ? evaluated.reason : "INVALID_PROTOCOL";
  } else if (outcome.status === "CONTEXT_MATERIALIZATION_FAILED") {
    status = "FAILED";
    reason = "MATERIALIZATION_FAILED";
  } else if (!evaluated.eligible && evaluated.reason !== "SOFT_LIMIT_EXCEEDED" &&
      evaluated.reason !== "HARD_LIMIT_EXCEEDED" && evaluated.reason !== "PROVIDER_INPUT_LIMIT") {
    status = "SKIPPED";
    reason = evaluated.reason;
  } else if (outcome.status === "COMPACTION_INSUFFICIENT") {
    status = "FAILED";
    reason = "OVER_HARD_LIMIT";
  } else if (record) {
    status = "APPLIED";
    reason = "REDUCED";
  } else {
    status = "NO_GAIN";
    reason = "NOT_SMALLER";
  }
  const deferred = reason === "TOO_FEW_TURNS" || reason === "RECENT_IMAGE" || reason === "BACKOFF";
  const consecutiveNoGain = record ? 0 : evaluated.consecutiveNoGain + (deferred ? 0 : 1);
  const escalated = consecutiveNoGain >= NO_GAIN_LIMIT;
  // 无效候选会写大量临时资源。让后续两轮先收集新信息，接近硬限时由编译器提前重试。
  const retryAfterTurn = reason === "BACKOFF" ? retryTurn :
    escalated && status === "NO_GAIN" ? turn + 3 : undefined;
  return {
    turn, strategy, status, reason, beforeTokens: inputTokens, afterTokens, candidateCount,
    freedTokens: record?.freedTokens ?? 0, removedMessages: record?.removedMessageCount ?? 0,
    removedToolResults: record?.removedToolResultCount ?? 0, recoveryIndexCreated: !!record?.recoveryIndexRef,
    durationMs: Math.max(0, durationMs), consecutiveNoGain, escalated, retryAfterTurn,
    targetReached: !!record && afterTokens <= targetTokens,
  };
}

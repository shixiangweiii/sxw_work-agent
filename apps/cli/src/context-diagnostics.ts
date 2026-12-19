/** CLI 和白盒按同一口径读事件。只转述当时的数字，不把本地分项相加当作整帧计数。 */
import type { RunEvent, TokenCount } from "@workagent/harness-runtime";

type ContextEvent = Extract<RunEvent, { type:
  "ContextPressure" | "ContextCompactionEvaluated" | "ContextCompactionCompleted" | "ToolResultBudgetEvaluated"
}>;

function source(n: Omit<TokenCount, "tokens">): string {
  return `${n.source} / ${n.accuracy}` + (n.fallbackReason ? `（回退原因 ${n.fallbackReason}）` : "");
}

export function contextDiagnostic(event: ContextEvent): string {
  switch (event.type) {
    case "ContextPressure": {
      const { reason, used, soft, limit, notifiedModel, progress } = event.payload;
      const text = {
        PROGRESS: "连续多轮只有工具调用。",
        APPROACHING: "上下文接近整理阈值。",
        STALLED: "本轮压缩未释放空间。",
        ESCALATED: "连续多次压缩未释放空间，需优先交接。",
      }[reason];
      return text +
        (reason === "PROGRESS" ? "" : `提醒时输入为 ${used} token，整理阈值为 ${soft}，输入上限为 ${limit}。`) +
        (notifiedModel ? "已提示模型记录阶段进展。" : "本轮未加入额外提示。") +
        (progress ? "\n" + progress : "");
    }
    case "ContextCompactionEvaluated": {
      const p = event.payload;
      return `压缩评估 · ${p.strategy} · ${p.eligible ? "可尝试" : "跳过"}（${p.reason}） · ` +
        `输入 ${p.inputTokens} · 软限 ${p.softLimit} · 硬限 ${p.hardLimit} · 目标 ${p.targetTokens} · ` +
        `${source(p)} · 连续未释放 ${p.consecutiveNoGain} 次`;
    }
    case "ContextCompactionCompleted": {
      const p = event.payload;
      return `压缩结果 · ${p.strategy} · ${p.status}（${p.reason}） · ${p.beforeTokens} → ${p.afterTokens} token · ` +
        `释放 ${p.freedTokens} · 移出 ${p.removedMessages} 条消息和 ${p.removedToolResults} 个回执 · ` +
        (p.candidateCount ? `候选帧 ${p.candidateCount.tokens}（${source(p.candidateCount)}） · ` : "") +
        (p.recoveryIndexCreated ? "已建索引" : "未建索引") + (p.targetReached ? " · 达到目标" : " · 未达目标") +
        ` · 连续未释放 ${p.consecutiveNoGain} 次` + (p.escalated ? " · 已升级保护" : "") +
        (p.retryAfterTurn === undefined ? "" : ` · 第 ${p.retryAfterTurn} 轮可重试`) + ` · ${p.durationMs}ms`;
    }
    case "ToolResultBudgetEvaluated": {
      const p = event.payload;
      return `回执预算 · ${p.toolName} · ${p.reason} · 本地估算 ${p.originalTokens} → ${p.visibleTokens} token · ` +
        `单条上限 ${p.singleLimitTokens ?? "—"} · 批内已用 ${p.batchUsedBeforeTokens} / ${p.batchLimitTokens ?? "—"}` +
        (p.remainingTokens === undefined ? "" : ` · 输入余量 ${p.remainingTokens}`) +
        (p.modelOutputTokens === undefined ? "" : ` · 模型输出 ${p.modelOutputTokens}`) +
        (p.reservedSkillTokens === undefined ? "" : ` · 技能预留 ${p.reservedSkillTokens}`) +
        (p.headroomTokens === undefined ? "" : ` · 可用额度 ${p.headroomTokens}`) +
        (p.externalized ? " · 已外置" : "") + (p.indexed ? " · 已建索引" : "") +
        (p.failure ? ` · 保存异常 ${p.failure}` : "");
    }
  }
}

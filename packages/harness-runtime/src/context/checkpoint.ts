import type { ContextMessage } from "../types/transcript.js";
import type { CompactionSkipReason, ContextBudgetPolicy, ContextFrameOutcome } from "../types/context.js";
import { latestPlan, type CompactResult } from "./compact.js";

function excerpt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return text.slice(0, half).replace(/[\uD800-\uDBFF]$/, "") + "…[节选]…" +
    text.slice(-half).replace(/^[\uDC00-\uDFFF]/, "");
}

/** 只从模型可见正文取进度。恢复时也可以从原始 transcript 读取，不能把草稿当结论。 */
export function lastVisibleNote(messages: ContextMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.origin === "MODEL") {
      const note = message.content.flatMap((c) => c.type === "text" ? [c.text] : []).join("\n").trim();
      if (note) return note;
    }
    if (message.origin === "RUNTIME" && message.checkpointNote) return message.checkpointNote;
  }
  return undefined;
}

/**
 * 完全结束旧请求历史。不要把旧前缀产生的任何 thinking 块缝到新前缀后面。
 * 只在已配对且有新工具回合时换段。固定内容大于软限时防止每轮都写新索引。
 */
export function checkpointSelection(
  messages: ContextMessage[], now: number, urgent: boolean,
): CompactResult | CompactionSkipReason {
  const calls = new Set<string>();
  const results = new Set<string>();
  let turns = 0;
  for (const message of messages) {
    if (message.origin === "MODEL") turns++;
    for (const c of message.content) {
      if (c.type === "tool_call") {
        if (message.origin !== "MODEL" || calls.has(c.toolCallId)) return "INVALID_PAIRING";
        calls.add(c.toolCallId);
      }
      if (c.type === "tool_result") {
        if (message.origin !== "TOOL" || !calls.has(c.toolCallId) || results.has(c.toolCallId)) return "INVALID_PAIRING";
        results.add(c.toolCallId);
      }
    }
  }
  if (calls.size !== results.size) return "INVALID_PAIRING";
  if (!calls.size) return "NO_TOOL_HISTORY";
  if (!urgent && turns < 3) return "TOO_FEW_TURNS";
  // 新截图还没随工具回执发出，换段只会留下元数据。即使后面又来了插话或通知，
  // 也先让模型看到最后一批图像。连续截图时仍须为硬限让路。
  const latestTool = messages.findLast((m) => m.origin === "TOOL");
  if (!urgent && latestTool?.content.some((c) =>
    c.type === "tool_result" && c.resourceRefs?.some((r) => r.kind === "image"))) return "RECENT_IMAGE";

  const plan = latestPlan(messages);
  const kept: ContextMessage[] = [];
  const dropped: ContextMessage[] = [];
  const turn = messages.at(-1)!.turn;
  for (const [i, m] of messages.entries()) {
    if (m.origin === "USER" || (i === plan?.index && !plan.replacement) ||
        (m.origin === "RUNTIME" && m.turn === turn &&
        !m.recoveryIndexRefs && !m.contextWarning)) {
      kept.push(m);
    } else {
      dropped.push(m);
      if (i === plan?.index && plan.replacement) kept.push(plan.replacement);
    }
  }
  // 这里只选择历史。节省量必须包括索引提示和观察摘录，交给完整新帧重计。
  return { messages: kept, kept, dropped, freedTokens: 0, record: { reason: "工具历史换段", freedTokens: 0, at: now } };
}

export interface CheckpointEntry {
  turn: number;
  toolCallId: string;
  toolName: string;
  resultRef: string;
  isError: boolean;
  deniedByHuman?: true;
}

/** 优先保留阶段正文、最近回执与查找旧证据的入口。不得复制 reasoning 或递归拼接整个旧摘要。 */
export function checkpointEvidence(
  dropped: ContextMessage[], entries: CheckpointEntry[], target: number,
): Pick<ContextMessage, "checkpointNote" | "checkpointObservations"> {
  const notes = dropped.flatMap((m) => {
    if (m.origin !== "MODEL") return [];
    const visible = lastVisibleNote([m]);
    return visible ? [`第 ${m.turn} 轮\n${excerpt(visible, 1_500)}`] : [];
  });
  // 保护最新进展。上个窗口只有在本段没有正文时才原样接续。
  const note = notes.slice(-4).join("\n") || lastVisibleNote(dropped);
  const labels = new Map<string, string>();
  const contents = new Map<string, string>();
  for (const m of dropped) {
    for (const c of m.content) {
      if (c.type === "tool_call" && c.input && typeof c.input === "object" &&
          "description" in c.input && typeof c.input.description === "string") {
        labels.set(c.toolCallId, excerpt(c.input.description, 100));
      }
      if (c.type === "tool_result") contents.set(c.toolCallId, c.content);
    }
  }
  // 笔记由独立的最新版本承接。仍可查原回执，避免把已撤回结论作为近期观察再提示。
  const notesIds = new Set(dropped.flatMap((m) => m.content.flatMap((c) =>
    c.type === "tool_result" && c.notesCheckpoint ? [c.toolCallId] : [])));
  const previews: string[] = [];
  // 留一半目标给摘要、协议和估算差异。字符预算只做选择，完整候选帧还要重计。
  let left = Math.max(400, Math.floor(target * 1.25));
  const tail = entries.at(-1)!.turn;
  for (let i = entries.length - 1; i >= 0 && left > 100; i--) {
    const e = entries[i]!;
    if (notesIds.has(e.toolCallId)) continue;
    const { toolCallId, turn, toolName, resultRef, isError, deniedByHuman } = e;
    const label = labels.get(toolCallId);
    const recent = e.turn >= tail - 1;
    const limit = recent ? 20_000 : 2_000;
    const preview = recent || left > 3_000
      ? excerpt(contents.get(toolCallId)!, Math.min(limit, Math.floor(left / 2))) : undefined;
    const line = JSON.stringify({ turn, toolName, resultRef, isError, deniedByHuman, label, preview });
    if (line.length > left && previews.length) break;
    previews.push(line);
    left -= line.length;
  }
  return {
    ...(note ? { checkpointNote: excerpt(note, Math.min(6_000, Math.max(300, Math.floor(target / 3)))) } : {}),
    checkpointObservations: previews.reverse().join("\n"),
  };
}

/** 只在本窗口连续十二轮没有可见进展时提示一次。预警和压缩决策各自独立。 */
function needsProgress(messages: ContextMessage[]): boolean {
  let silent = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.contextWarning) return false;
    if (m.origin !== "MODEL") continue;
    if (m.content.some((c) => c.type === "text" && c.text.trim())) return false;
    if (m.content.some((c) => c.type === "tool_call")) silent++;
    if (silent >= 12) return true;
  }
  return false;
}

export const NO_GAIN_LIMIT = 3;

export function contextPressure(
  messages: ContextMessage[], tokens: number, limit: number, policy: ContextBudgetPolicy,
  rotation: boolean, stalled: boolean, noGain: number,
): ContextFrameOutcome["pressure"] {
  const approaching = rotation && tokens >= policy.softInputLimitTokens * 0.8;
  const tight = tokens >= limit * 0.8;
  const reason = noGain >= NO_GAIN_LIMIT ? "ESCALATED" : stalled ? "STALLED" :
    approaching || tight ? "APPROACHING" : rotation && needsProgress(messages) ? "PROGRESS" : undefined;
  if (!reason) return;
  // 限频只针对提示。无论是否发送都必须留完整的决策和结果事件。
  if (reason !== "PROGRESS" && messages.some((m) => m.contextWarning === reason ||
      m.contextWarning === "ESCALATED" || (m.contextWarning === "STALLED" && reason === "APPROACHING"))) return;
  const text = {
    STALLED: "压缩没有释放可用空间。",
    APPROACHING: "上下文即将到达整理阈值。",
    ESCALATED: "连续多次压缩无收益，已收紧工具回执。优先交付可验证的部分结果，注明缺口。",
    PROGRESS: "已连续多轮仅调用工具。请在本轮先给出可供续做的调查摘要，再继续必要操作。",
  }[reason] + `提醒时输入为 ${tokens}，输入上限 ${limit}。` +
    "请现在用简短正文记录已确认的事实、证据位置、排除项、未核实假设和下一步。不得披露内部推理。" +
    (tight ? "优先交付当前结果，说明缺口，避免继续扩大输入。" :
      "需要继续时随正文调用工具，只返回有区分力的小样本或统计。");
  return {
    reason,
    notice: {
      role: "user", origin: "RUNTIME", turn: messages.at(-1)?.turn ?? 0,
      contextWarning: reason, content: [{ type: "text", text }],
    },
  };
}

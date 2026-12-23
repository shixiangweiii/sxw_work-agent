/**
 * agenttool 【机制工具】
 * 服务的机制是将独立任务交给隔离的子 Run，按派生时返回的标识等待结果或取消。
 * 不做它会怎样？并行工作只能复用父对话，或者把启动回执误认为任务完成。
 */
import {
  asId, makeError, type PreparedAction, type ToolDefinition, type ToolExecutionContext,
  type ToolExecutionOutcome, type ToolSnapshot,
} from "@workagent/harness-runtime";

const MAX_TASK_CHARS = 16_000;
const DEFAULT_WAIT_MS = 30_000;
const MAX_WAIT_MS = 120_000;

/** 调度方必须按父 Run 与 toolCallId 去重，并在等待和取消时校验父子关系。 */
export interface SubagentChannel {
  spawn(action: PreparedAction, ctx: ToolExecutionContext, input: { task: string; file?: string }): Promise<ToolExecutionOutcome>;
  wait(action: PreparedAction, ctx: ToolExecutionContext, input: { agentId: string; timeoutMs?: number }): Promise<ToolExecutionOutcome>;
  cancel(action: PreparedAction, ctx: ToolExecutionContext, input: { agentId: string }): Promise<ToolExecutionOutcome>;
}

export const agentToolDefinition: ToolDefinition = {
  id: asId("tool_agenttool"),
  version: "1.0.0",
  name: "agenttool",
  description:
    "管理本次任务的独立子 Agent。spawn 只传自包含的 task 和可选的一份文件快照 file，子 Agent 看不到父对话，不能访问其他文件或外部工具。" +
    "互不依赖的任务可同批多次 spawn 并行执行。每个子任务消耗模型额度，简单工作直接完成。" +
    "拿到 agentId 后用 wait 取回结果。RUNNING 表示仍在执行，可以继续等，不能假定任务已完成。cancel 取消指定子任务。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", description: "spawn、wait 或 cancel" },
      task: { type: "string", description: `仅 spawn 必填。写全目标、必要背景、约束和期望的结果，最多 ${MAX_TASK_CHARS} 个 UTF-16 字符` },
      file: { type: "string", description: "仅 spawn 可选。工作区相对路径，一份普通 UTF-8 文本，最多 128 KiB，禁止链接、凭证与内部状态文件" },
      agentId: { type: "string", description: "仅 wait、cancel 必填。传入本次 spawn 返回的 agentId" },
      timeoutMs: { type: "number", description: `仅 wait 可选。等待毫秒数，整数 0～${MAX_WAIT_MS}，默认 ${DEFAULT_WAIT_MS}，0 立即查询` },
    },
    required: ["action"],
  },
  // 子任务的权限和数据来源在派生时收窄。等待、取消只能作用于当前父 Run 已派生的任务。
  effectResolution: {
    kind: "DECLARATIVE",
    rule: {
      pointer: "/action", effectType: "NONE", scopeKind: "NONE", reversibility: "PARTIALLY_REVERSIBLE",
      operation: "agenttool",
    },
  },
  redaction: { profile: "STANDARD" },
  idempotency: { isIdempotent: true, isReadOnly: false },
  // 等待窗口由调度方控制。到期后仍可通过同一 agentId 继续等待。
  timeoutPolicy: { timeoutMs: 0 },
  progressReporting: { mode: "NONE" },
  verification: { mode: "NONE", requiredForSuccess: false },
  recoveryObservation: { requiresPreFingerprint: false },
};

export const agentToolSnapshot: ToolSnapshot = {
  toolId: agentToolDefinition.id, version: agentToolDefinition.version, definition: agentToolDefinition,
};

function rejected(reason?: string): ToolExecutionOutcome {
  return {
    ok: false, output: "", sideEffectState: "NOT_STARTED",
    error: makeError({
      code: reason ? "TOOL_SUBAGENT_INVALID" : "TOOL_SUBAGENT_UNAVAILABLE",
      source: reason ? "TOOL_INPUT" : "RUNTIME",
      category: reason ? "VALIDATION" : "UNAVAILABLE",
      retryability: reason ? "AFTER_MODEL_CORRECTION" : "NEVER",
      sideEffectState: "NOT_STARTED",
      safeMessage: reason ?? "本次运行未装配子 Agent 调度器。",
    }),
  };
}

export async function executeAgentTool(
  input: Record<string, unknown>, action: PreparedAction, ctx: ToolExecutionContext, channel?: SubagentChannel,
): Promise<ToolExecutionOutcome> {
  const { action: op, task, file, agentId, timeoutMs } = input;
  if (op === "spawn") {
    if (agentId !== undefined || timeoutMs !== undefined) return rejected("spawn 仅接受 task 和可选的 file。");
    if (typeof task !== "string" || !task.trim() || task.length > MAX_TASK_CHARS) {
      return rejected(`task 不能为空，且不能超过 ${MAX_TASK_CHARS} 个 UTF-16 字符。`);
    }
    if (file !== undefined && (typeof file !== "string" || !file.trim())) {
      return rejected("提供附件时 file 须为非空的工作区相对路径。");
    }
    if (!channel) return rejected();
    return channel.spawn(action, ctx, file === undefined ? { task } : { task, file });
  }
  if (op !== "wait" && op !== "cancel") return rejected("action 须为 spawn、wait 或 cancel。");
  if (typeof agentId !== "string" || !agentId.trim()) return rejected("请提供 spawn 返回的 agentId。");
  if (task !== undefined || file !== undefined) return rejected("只有 spawn 可以传入 task 或 file。");
  if (op === "cancel") {
    if (timeoutMs !== undefined) return rejected("cancel 仅接受 agentId。");
    if (!channel) return rejected();
    return channel.cancel(action, ctx, { agentId });
  }
  const ms = timeoutMs === undefined ? DEFAULT_WAIT_MS : timeoutMs;
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0 || ms > MAX_WAIT_MS) {
    return rejected(`timeoutMs 须为 0～${MAX_WAIT_MS} 的整数。`);
  }
  if (!channel) return rejected();
  return channel.wait(action, ctx, { agentId, timeoutMs: ms });
}

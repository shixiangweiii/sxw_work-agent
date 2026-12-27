/**
 * manage_process 【机制工具】
 * 服务的机制是前台让出后继续观察或中止同一执行段内的作业。
 * 不做它会怎样？模型拿到启动回执后无法收集终态，可能重复发起有副作用的命令。
 */
import {
  asId, makeError, type ToolDefinition, type ToolExecutionContext, type ToolExecutionOutcome, type ToolSnapshot,
} from "@workagent/harness-runtime";

const DEFAULT_WAIT_MS = 60_000;
const MAX_WAIT_MS = 300_000;

export const manageProcessDefinition: ToolDefinition = {
  id: asId("tool_manage_process"),
  version: "1.0.0",
  name: "manage_process",
  description:
    "管理本次执行段的本地命令。list 查看作业，wait 等待指定作业并读取输出，stop 停止并收集结果。" +
    "RUNNING 时命令仍在继续，若没有独立工作可做可长等，用户插话会提前唤醒。收集终态后再下结论。" +
    "不能传入系统 PID 或向命令写入数据。结束或暂停本次执行时会清理作业，之后无法复用句柄。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", description: "list、wait 或 stop" },
      process_id: { type: "string", description: "wait 和 stop 需要 run_shell 返回的作业 ID" },
      yield_time_ms: {
        type: "number", description: `仅 wait。等待毫秒数，整数 0～${MAX_WAIT_MS}，默认 ${DEFAULT_WAIT_MS}，0 立即查询`,
      },
    },
    required: ["action"],
  },
  // 仅能收回执行段已拥有的作业，不能新增外部操作或扩展原命令权限。
  effectResolution: {
    kind: "DECLARATIVE",
    rule: {
      pointer: "", effectType: "NONE", scopeKind: "NONE", reversibility: "PARTIALLY_REVERSIBLE",
      operation: "manage_process",
    },
  },
  redaction: { profile: "STANDARD" },
  // 重复 stop 不会启动新命令，恢复时旧句柄已失效。
  idempotency: { isIdempotent: true, isReadOnly: false },
  timeoutPolicy: { timeoutMs: MAX_WAIT_MS + 30_000 },
  progressReporting: { mode: "NONE" },
  verification: { mode: "NONE", requiredForSuccess: false },
  recoveryObservation: { requiresPreFingerprint: false },
};

export const manageProcessSnapshot: ToolSnapshot = {
  toolId: manageProcessDefinition.id,
  version: manageProcessDefinition.version,
  definition: manageProcessDefinition,
};

function invalid(safeMessage: string): ToolExecutionOutcome {
  return {
    ok: false, output: "", sideEffectState: "NO_EFFECT",
    error: makeError({
      code: "TOOL_PROCESS_INPUT_INVALID", source: "TOOL_INPUT", category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT", safeMessage,
    }),
  };
}

export async function executeManageProcess(
  input: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionOutcome> {
  const { action, process_id: id, yield_time_ms: yieldMs = DEFAULT_WAIT_MS } = input;
  if (!ctx.jobs) return invalid("当前执行段不支持管理作业。");
  if (action === "list") {
    return { ok: true, goalEvidence: "AUXILIARY", output: JSON.stringify({ jobs: ctx.jobs.list() }), sideEffectState: "NO_EFFECT" };
  }
  if (action !== "wait" && action !== "stop") return invalid("action 须为 list、wait 或 stop。");
  if (typeof id !== "string" || !id.trim() || /^\s*[+-]?\d+\s*$/.test(id)) {
    return invalid("请用本次执行的作业句柄 process_id，可通过 list 查找。");
  }
  if (action === "stop") return ctx.jobs.stop(id);
  if (typeof yieldMs !== "number" || !Number.isSafeInteger(yieldMs) || yieldMs < 0 || yieldMs > MAX_WAIT_MS) {
    return invalid(`yield_time_ms 须为 0～${MAX_WAIT_MS} 的整数。`);
  }
  return ctx.jobs.wait(id, yieldMs);
}

/**
 * update_goal 【机制工具】
 * 服务的机制是目标任务在自然收尾前的验收与阻塞交接。
 * 不做它会怎样？一次停调工具可能只是汇报进度，无法区分申请验收和求助。
 * 回执仅保存模型的声明，不授予权限，不产生核验通过或目标达成事实。
 */
import { asId, makeError, type ToolDefinition, type ToolExecutionOutcome, type ToolSnapshot } from "@workagent/harness-runtime";

const updateGoalDefinition: ToolDefinition = {
  id: asId("tool_update_goal"),
  version: "1.0.0",
  name: "update_goal",
  description:
    "对照用户原目标和后续要求，单独调用本工具提交验收申请。complete 需逐项给出已核实的证据，" +
    "blocked 仅用于确实无法继续时请求暂停，写清尝试、缺口和解除条件。收到回执后下一轮给出总结。" +
    "这条回执仅确认收到申请，系统会在收尾时检查。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      status: { type: "string", enum: ["complete", "blocked"] },
      evidence: { type: "string", description: "验证结果与证据位置，或阻塞依据及所需帮助，限 1500 字" },
    },
    required: ["status", "evidence"],
  },
  effectResolution: {
    kind: "DECLARATIVE",
    rule: {
      pointer: "",
      effectType: "NONE",
      scopeKind: "NONE",
      reversibility: "REVERSIBLE",
      operation: "update_goal",
    },
  },
  redaction: { profile: "STANDARD" },
  idempotency: { isIdempotent: true, isReadOnly: true },
  timeoutPolicy: { timeoutMs: 5_000 },
  progressReporting: { mode: "NONE" },
  verification: { mode: "NONE", requiredForSuccess: false },
  recoveryObservation: { requiresPreFingerprint: false },
  contextCheckpoint: "GOAL",
};

export const updateGoalSnapshot: ToolSnapshot = {
  toolId: updateGoalDefinition.id,
  version: updateGoalDefinition.version,
  definition: updateGoalDefinition,
};

export function executeUpdateGoal(input: Record<string, unknown>): ToolExecutionOutcome {
  // 通用校验只核对字段类型，枚举和实际长度仍须在执行端验证。
  const status = input.status;
  const evidence = typeof input.evidence === "string" ? input.evidence.trim() : "";
  if ((status !== "complete" && status !== "blocked") || !evidence || [...evidence].length > 1_500) {
    return {
      ok: false,
      output: "",
      sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_GOAL_INVALID",
        source: "TOOL_INPUT",
        category: "VALIDATION",
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: "status 只能是 complete 或 blocked，evidence 需填写 1 至 1500 字的核验或阻塞依据。",
      }),
    };
  }
  return { ok: true, output: JSON.stringify({ status, evidence }), sideEffectState: "NO_EFFECT" };
}

/**
 * update_plan 【机制工具】
 * 服务的机制是长任务计划的跨轮保留和崩溃恢复。
 * 不做它会怎样？当前步骤随旧消息一起被压缩，模型恢复后只能重新猜测下一步。
 * 计划仅供继续工作，不能产生批准、验证结果或完成信号。
 */
import { asId, makeError, type ToolDefinition, type ToolExecutionOutcome, type ToolSnapshot } from "@workagent/harness-runtime";

export const updatePlanDefinition: ToolDefinition = {
  id: asId("tool_update_plan"),
  version: "1.0.0",
  name: "update_plan",
  description:
    "多步任务开始或步骤、约束发生变化时，保存一份完整计划。每次替换上一份，压缩与续跑后仍可读取。" +
    "按状态分组，每行一个步骤，至少一项，空组省略。记录实际进展，无变化时不要重复提交。" +
    "计划不代替批准和结果核验。用户要求未满足时仍须调 declare_unmet。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      goal: { type: "string", description: "当前任务目标" },
      constraints: { type: "string", description: "需要遵守的约束，无特殊约束时写无" },
      reason: { type: "string", description: "初始安排或此次调整的理由" },
      completed: { type: "string", description: "已完成的步骤，每行一项" },
      in_progress: { type: "string", description: "当前正在做的一步，最多一项" },
      pending: { type: "string", description: "尚未开始的步骤，按顺序每行一项" },
      blocked: { type: "string", description: "受阻的步骤及其原因，每行一项" },
    },
    required: ["goal", "constraints", "reason"],
  },
  effectResolution: {
    kind: "DECLARATIVE",
    rule: {
      pointer: "",
      effectType: "NONE",
      scopeKind: "NONE",
      reversibility: "REVERSIBLE",
      operation: "update_plan",
    },
  },
  redaction: { profile: "STANDARD" },
  idempotency: { isIdempotent: true, isReadOnly: true },
  timeoutPolicy: { timeoutMs: 5_000 },
  progressReporting: { mode: "NONE" },
  verification: { mode: "NONE", requiredForSuccess: false },
  recoveryObservation: { requiresPreFingerprint: false },
  contextCheckpoint: "PLAN",
};

export const updatePlanSnapshot: ToolSnapshot = {
  toolId: updatePlanDefinition.id,
  version: updatePlanDefinition.version,
  definition: updatePlanDefinition,
};

type PlanInput = {
  goal: string;
  constraints: string;
  reason: string;
  completed: string;
  in_progress: string;
  pending: string;
  blocked: string;
};

function badPlan(safeMessage: string): ToolExecutionOutcome {
  return {
    ok: false,
    output: "",
    sideEffectState: "NO_EFFECT",
    error: makeError({
      code: "TOOL_PLAN_INVALID",
      source: "TOOL_INPUT",
      category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION",
      sideEffectState: "NO_EFFECT",
      safeMessage,
    }),
  };
}

export function executeUpdatePlan(input: PlanInput): ToolExecutionOutcome {
  const goal = input.goal.trim();
  const constraints = input.constraints.trim();
  const reason = input.reason.trim();
  if (!goal || !constraints || !reason) {
    return badPlan("请填写非空的目标、约束和本次安排的理由。");
  }
  const seen = new Set<string>();
  const steps = [];
  for (const status of ["completed", "in_progress", "pending", "blocked"] as const) {
    const lines = input[status].split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);
    if (status === "in_progress" && lines.length > 1) {
      return badPlan("进行中的步骤最多一个，其余请放到 pending。");
    }
    for (const step of lines) {
      if (seen.has(step)) return badPlan("同一步骤只能出现一次，请保留其最新状态。");
      seen.add(step);
      steps.push({ step, status });
    }
  }
  if (!steps.length || steps.length > 20) return badPlan("请保留 1 至 20 个关键步骤。");
  const output = JSON.stringify({ goal, constraints, steps, reason });
  // 计划会在压缩时保留。过长就要求模型重写，截断会悄悄丢失末尾约束和步骤。
  if (output.length > 3_000) return badPlan("计划超过 3000 字符，请精简步骤，长篇材料单独保存。");
  return { ok: true, output, sideEffectState: "NO_EFFECT" };
}

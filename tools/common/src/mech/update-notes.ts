/**
 * update_notes 【机制工具】
 * 服务的机制是长任务换段和恢复时的工作交接。不做它会怎样？
 * 原始观察可从索引取回，但跨阶段的反证和待核实问题会随最近正文滚动消失。
 */
import { asId, makeError, type ToolExecutionOutcome, type ToolSnapshot } from "@workagent/harness-runtime";

const toolId: ToolSnapshot["toolId"] = asId("tool_update_notes");
export const updateNotesSnapshot: ToolSnapshot = {
  toolId, version: "1.0.0",
  definition: {
    id: toolId, name: "update_notes", version: "1.0.0",
    description: "长调查中有关键发现或更正时保存本次执行的完整工作笔记，覆盖上版，压缩或恢复后保留。" +
      "重要事实和反证附出处，未验证想法放 open。只记可公开的结论，不写推理草稿或凭据。" +
      "至少填一项，总长含 JSON 不超过 2400 字符。无变化不调用。笔记不产生批准、进展证据或完成信号。",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        findings: { type: "string", description: "已有发现及依据，如文件版本与行号、工具回执编号或资源引用" },
        ruled_out: { type: "string", description: "已排除的解释、失败路径及对应反证" },
        open: { type: "string", description: "尚缺的证据、矛盾、需要重新核实的问题" },
        next: { type: "string", description: "下一步建议，不能替代原始目标" },
      },
    },
    effectResolution: { kind: "DECLARATIVE", rule: {
      pointer: "", effectType: "NONE", scopeKind: "NONE", reversibility: "REVERSIBLE", operation: "update_notes",
    } },
    redaction: { profile: "STANDARD" },
    idempotency: { isIdempotent: true, isReadOnly: true },
    timeoutPolicy: { timeoutMs: 5_000 },
    progressReporting: { mode: "NONE" },
    verification: { mode: "NONE", requiredForSuccess: false },
    recoveryObservation: { requiresPreFingerprint: false },
    contextCheckpoint: "NOTES",
  },
};

export function executeUpdateNotes(input: Record<string, unknown>): ToolExecutionOutcome {
  const notes: Record<string, string> = {};
  for (const key of ["findings", "ruled_out", "open", "next"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) notes[key] = value.trim();
  }
  const output = JSON.stringify(notes);
  if (!Object.keys(notes).length || output.length > 2_400) {
    return {
      ok: false, output: "", sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_NOTES_INVALID", source: "TOOL_INPUT", category: "VALIDATION",
        retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
        safeMessage: "请提交非空的完整工作笔记，含 JSON 不超过 2400 字符。长材料仅保留出处。",
      }),
    };
  }
  return { ok: true, output, goalEvidence: "AUXILIARY", sideEffectState: "NO_EFFECT" };
}

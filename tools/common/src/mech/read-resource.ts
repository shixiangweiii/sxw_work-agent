/**
 * read_resource —— 恢复被外置文本或查看二进制元数据。【机制工具】
 *
 * 服务的机制：ResourceRef 的模型可恢复读取。
 * 不做它会怎样：大结果与 Compact 索引虽然持久化成功，模型却无法恢复；
 * 二进制则刻意只暴露元数据，绝不返回 base64。
 */

import type {
  ResourceStorePort,
  ResourceTextPage,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionOutcome,
  ToolSnapshot,
} from "@workagent/harness-runtime";
import { asId, makeError } from "@workagent/harness-runtime";

export const readResourceDefinition: ToolDefinition = {
  id: asId("tool_read_resource"),
  version: "1.0.0",
  name: "read_resource",
  description:
    "读取 ResourceRef。文本按行和字符偏移分页；二进制只返回元数据，绝不返回 base64 或原始字节。" +
    "二进制要原样写入 workspace 时用 materialize_resource。" +
    '文本返回 JSON：{"ref","startLine","lineOffset","endLine","totalLines","truncated","content"}；' +
    "有后续时把 nextStartLine 和 nextLineOffset 原样传回来。",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      ref: { type: "string", description: 'Runtime 返回的引用，形如 "res_xxx"' },
      start_line: { type: "number", description: "从第几行开始，1 起。默认 1" },
      limit: { type: "number", description: "最多返回多少行。默认 2000" },
      line_offset: { type: "number", description: "起始行内字符偏移，0 起" },
    },
    required: ["ref"],
  },
  effectResolution: {
    kind: "DECLARATIVE",
    rule: {
      pointer: "/ref",
      effectType: "READ",
      scopeKind: "NONE",
      reversibility: "REVERSIBLE",
      operation: "read_resource",
    },
  },
  redaction: { profile: "STANDARD" },
  idempotency: { isIdempotent: true, isReadOnly: true },
  timeoutPolicy: { timeoutMs: 10_000 },
  progressReporting: { mode: "NONE" },
  verification: { mode: "NONE", requiredForSuccess: false },
  recoveryObservation: { requiresPreFingerprint: false },
};

export async function executeReadResource(
  input: { ref: string; start_line?: number; limit?: number; line_offset?: number },
  ctx: ToolExecutionContext,
  resources: ResourceStorePort | undefined,
): Promise<ToolExecutionOutcome> {
  if (!resources) return storeAbsent();
  let metadata;
  try {
    metadata = await resources.getMetadata(input.ref);
  } catch (err) {
    return storeReadFailure(input.ref, err);
  }
  if (!metadata) {
    return {
      ok: false,
      output: "",
      sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_RESOURCE_NOT_FOUND",
        source: "TOOL_INPUT",
        category: "NOT_FOUND",
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `没有 ref 为 "${input.ref}" 的 Resource。请从工具结果的 resourceRefs 原样复制。`,
      }),
    };
  }

  if (metadata.kind === "binary") {
    return {
      ok: true,
      goalEvidence: "AUXILIARY",
      output: JSON.stringify({
        ...metadata,
        content: null,
        note: "二进制 Resource 不进入模型。要原样写入 workspace，请调用 materialize_resource。",
      }),
      sideEffectState: "NO_EFFECT",
    };
  }
  /**
   * 图像（ADR-0013）不按文本分页 —— 它要么还在上下文的活跃窗口里（模型直接看得见），
   * 要么已经过期移出。【定】这里不把过期的图重新塞回上下文：那会绕过活跃窗口的
   * 上限，一次 read_resource 就能把十张旧截图全部拉回请求里。要看当前屏幕就重新截图。
   */
  if (metadata.kind === "image") {
    return {
      ok: true,
      goalEvidence: "AUXILIARY",
      output: JSON.stringify({
        ...metadata,
        content: null,
        note:
          "这是一张截图。较早的截图不会重新放回上下文；要看当前屏幕请重新截图，" +
          "要把它存成文件请调用 materialize_resource。",
      }),
      sideEffectState: "NO_EFFECT",
    };
  }

  let page;
  try {
    page = await resources.getTextPage(input.ref, {
      ...(input.start_line === undefined ? {} : { startLine: input.start_line }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.line_offset === undefined ? {} : { lineOffset: input.line_offset }),
    });
  } catch (err) {
    return storeReadFailure(input.ref, err);
  }
  if (!page) {
    return {
      ok: false,
      output: "",
      sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_RESOURCE_UNREADABLE",
        source: "RUNTIME",
        category: "INTERNAL",
        retryability: "AFTER_USER_ACTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `Resource ${input.ref} 的元数据存在，但文本内容无法读取。`,
      }),
    };
  }
  return {
    ok: true,
    // 长结果可以持续分页，但读回外置计划或历史快照不能代替对当前工作区的核实。
    goalEvidence: "HISTORICAL",
    output: renderPage(page, ctx.inlineResultLimitTokens),
    sideEffectState: "NO_EFFECT",
  };
}

/** 外置结果的分页若再被外置，下一轮可能永远拿不到正文。按最终 JSON 缩小页，
 * 优先保留完整行；行内偏移以原文为准，不能拿转义后的字符数当游标。
 */
function renderPage(page: ResourceTextPage, tokens?: number): string {
  const full = JSON.stringify(page);
  if (tokens === undefined || full.length <= tokens * 2.5) return full;
  const { ref, startLine, lineOffset, endLine, totalLines, truncated, nextStartLine, nextLineOffset, content } = page;
  // 极小额度先让出行数统计，避免行号变长后连一个转义字符和续读游标都挤不下。
  const fields = tokens < 100 ? { ref, lineOffset } : { ref, startLine, lineOffset, totalLines };
  const minimal = JSON.stringify({ ...fields, endLine, truncated, nextStartLine, nextLineOffset, content });
  if (minimal.length <= tokens * 2.5) return minimal;

  for (let size = content.length; size > 1;) {
    size = Math.floor(size / 2);
    const newline = content.lastIndexOf("\n", size);
    const piece = newline >= 0 ? content.slice(0, newline) : content.slice(0, size).replace(/[\uD800-\uDBFF]$/, "");
    if (!piece && newline < 0) break;
    const last = startLine + piece.split("\n").length - 1;
    const partial = JSON.stringify({
      ...fields, endLine: last, truncated: true,
      nextStartLine: newline >= 0 ? last + 1 : startLine,
      nextLineOffset: newline >= 0 ? 0 : lineOffset + piece.length,
      content: piece,
    });
    if (partial.length <= tokens * 2.5) return partial;
  }
  // 已无法容纳一次分页的最小元数据。保留原引用，不能返回虚假的末页或不前进的游标。
  return JSON.stringify({ ref, truncated: true, note: "上下文不足，保留原引用后续读取。" });
}

function storeReadFailure(ref: string, err: unknown): ToolExecutionOutcome {
  return {
    ok: false,
    output: "",
    sideEffectState: "NO_EFFECT",
    error: makeError({
      code: "TOOL_RESOURCE_STORE_READ_FAILED",
      source: "RUNTIME",
      category: "INTERNAL",
      retryability: "AFTER_USER_ACTION",
      sideEffectState: "NO_EFFECT",
      safeMessage:
        `读取 Resource ${ref} 的存储失败，未产生文件副作用：` +
        String((err as Error)?.message ?? err).slice(0, 180),
    }),
  };
}

function storeAbsent(): ToolExecutionOutcome {
  return {
    ok: false,
    output: "",
    sideEffectState: "NO_EFFECT",
    error: makeError({
      code: "TOOL_RESOURCE_STORE_ABSENT",
      source: "RUNTIME",
      category: "INTERNAL",
      retryability: "AFTER_USER_ACTION",
      sideEffectState: "NO_EFFECT",
      safeMessage: "本次装配没有注入 ResourceStorePort，资源恢复工具无法工作。",
    }),
  };
}

export const readResourceSnapshot: ToolSnapshot = {
  toolId: readResourceDefinition.id,
  version: readResourceDefinition.version,
  definition: readResourceDefinition,
};

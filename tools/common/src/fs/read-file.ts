/**
 * read_file —— 读取文件内容。【场景工具】
 *
 * 三场景：
 *   办公：读 Word/Excel 导出的文本、读会议纪要
 *   代码：读源文件、读配置
 *   聊天：读消息导出、读附件正文
 *
 * 普通多行页可以整体外置。超长行按可见正文的行内位置续取，不能截掉尾部：
 * 外置和恢复只能找回工具实际返回的内容。
 */

import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type {
  ToolDefinition,
  ToolExecutionOutcome,
  ToolSnapshot,
} from "@workagent/harness-runtime";
import { asId, DEFAULT_CONTEXT_POLICY, makeError, MAX_RESOURCE_BYTES } from "@workagent/harness-runtime";
import { cancelledError, classifyFsError, openTextSource, type FileToolContext } from "./fs-common.js";

/** 单次返回的行数上限。超出走分页，不截断。 */
const DEFAULT_LIMIT = 2_000;
const MAX_LIMIT = 20_000;

// 最坏时每个 UTF-16 单元转义成六个 ASCII 字节。再为元数据留余量，
// 防止多条宽行合计超出单个资源限制，导致外置时只剩预览。
const MAX_PAGE_CHARS = Math.floor(MAX_RESOURCE_BYTES / 8);

export const readFileDefinition: ToolDefinition = {
  id: asId("tool_read_file"),
  version: "2.0.0",
  name: "read_file",
  description:
    "只读文本。start_line 从 1 起，limit 是最多行数。content 不加行号、保留换行，连续页可直接拼接。" +
    "返回 startLine、lineOffset、endLine、totalLines、bytes、sourceHash、truncated。" +
    "若 truncated=true，将 nextStartLine、nextLineOffset、sourceHash 原样传给 start_line、line_offset、source_hash。" +
    "长行可能仍在同一行。版本变化须从头重读。跨文件定位请先用 search。",
  inputSchema: {
    type: "object",
    // 【定】显式严格：未声明的键丢弃。见 validateAndNormalize 的标准语义那段。
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "相对 workspace 根的文件路径，也接受绝对路径" },
      start_line: { type: "number", description: "从第几行开始读，1 起。默认 1" },
      line_offset: { type: "number", description: "行内续页位置，首读 0，续页照抄 nextLineOffset" },
      source_hash: { type: "string", description: "续页时照抄原始字节版本 sourceHash，行内续页必填" },
      limit: { type: "number", description: `最多返回多少行。默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}` },
    },
    required: ["path"],
  },
  effectResolution: {
    kind: "DECLARATIVE",
    rule: {
      pointer: "/path",
      effectType: "READ",
      scopeKind: "FILE",
      reversibility: "REVERSIBLE",
      operation: "read",
    },
  },
  redaction: { profile: "STANDARD" },
  idempotency: { isIdempotent: true, isReadOnly: true },
  timeoutPolicy: { timeoutMs: 30_000 },
  progressReporting: { mode: "NONE" },
  verification: { mode: "NONE", requiredForSuccess: false },
  recoveryObservation: { requiresPreFingerprint: false },
};

function invalidCursor(message: string): ToolExecutionOutcome {
  return {
    ok: false, output: "", sideEffectState: "NO_EFFECT",
    error: makeError({
      code: "TOOL_FILE_CURSOR_INVALID", source: "TOOL_INPUT", category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT", safeMessage: message,
    }),
  };
}

export async function executeReadFile(
  input: { path: string; start_line?: number; line_offset?: number; source_hash?: string; limit?: number },
  ctx: FileToolContext,
): Promise<ToolExecutionOutcome> {
  const startLine = input.start_line ?? 1;
  const lineOffset = input.line_offset ?? 0;
  const limit = Math.min(MAX_LIMIT, input.limit ?? DEFAULT_LIMIT);
  if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(limit) || limit < 1 ||
      !Number.isSafeInteger(lineOffset) || lineOffset < 0 || (lineOffset > 0 && !input.source_hash)) {
    return invalidCursor("start_line、limit 须为正整数，line_offset 为非负整数。行内续读须同时传入 source_hash。");
  }

  let handle;
  try {
    const opened = await openTextSource(input.path, ctx, "read");
    if ("error" in opened) return { ok: false, output: "", sideEffectState: "NO_EFFECT", error: opened.error };
    handle = opened.handle;
    const buf = opened.bytes;
    const sourceHash = createHash("sha256").update(buf).digest("hex");
    if (input.source_hash !== undefined && input.source_hash !== sourceHash) {
      return {
        ok: false, output: "", sideEffectState: "NOT_STARTED",
        error: makeError({
          code: "TOOL_FILE_VERSION_CHANGED", source: "TOOL_HANDLER", category: "CONFLICT",
          retryability: "AFTER_REOBSERVATION", sideEffectState: "NOT_STARTED",
          safeMessage: "文件版本已改变，请丢弃旧游标，从第一行重新读取，勿混用两次结果。",
        }),
      };
    }

    // 必须先在完整文本上脱敏，否则跨分页边界的敏感片段会被分别放行。
    // 游标使用脱敏后的 UTF-16 位置，版本始终对应实际读到的原始字节。
    const raw = buf.toString("utf8");
    const text = ctx.redactText ? ctx.redactText(raw) : raw;
    // 诊断占位文案没有覆盖任何源字节，不能带上真实版本进入材料完整性检查。
    if (text === undefined) return {
      ok: false, sideEffectState: "NO_EFFECT", output: "",
      error: makeError({
        code: "REDACTION_FAILED", source: "TOOL_HANDLER", category: "REDACTION",
        retryability: "NEVER", sideEffectState: "NO_EFFECT", safeMessage: "原文脱敏失败，未生成可读页面。",
      }),
    };
    const warning = !isUtf8(buf) || raw.includes("\u0000") ? "非有效 UTF-8 文本或含 NUL，结果不可信" : undefined;
    const budget = Math.floor((ctx.inlineResultLimitTokens ?? DEFAULT_CONTEXT_POLICY.inlineToolResultLimitTokens) * 2.5);
    // 总行数沿用末尾换行不额外计一行的约定，只保存选中页的行尾，避免拆分数千万空行。
    let totalLines = 0;
    let offset = 0;
    let start = text.length;
    const ends: number[] = [];
    let wide = lineOffset > 0;
    do {
      const newline = text.indexOf("\n", offset);
      const end = newline < 0 ? text.length : newline + 1;
      totalLines++;
      if (totalLines === startLine) start = offset + lineOffset;
      if (totalLines >= startLine && ends.length < limit && (end - start <= MAX_PAGE_CHARS || !ends.length)) {
        ends.push(end);
        // 保留普通多行页整页外置的语义。原先会丢尾部的宽行及单行编码已超额的页才提前收紧。
        const length = end - offset;
        if (length > 4_000 || (length * 6 > budget && JSON.stringify(text.slice(offset, end)).length > budget)) wide = true;
      }
      offset = end;
    } while (offset < text.length);

    if (lineOffset && (!ends.length || start >= ends[0]! || /[\uDC00-\uDFFF]/.test(text[start]!))) {
      return invalidCursor("行内位置超出范围或拆开了字符，请使用上一页返回的完整游标。");
    }

    const render = (lines: number, partial = 0): string => {
      const endLine = Math.min(startLine - 1, totalLines) + lines;
      const truncated = partial > 0 || endLine < totalLines;
      return JSON.stringify({
        path: input.path, startLine, lineOffset, endLine, totalLines, bytes: buf.byteLength, sourceHash, warning,
        truncated,
        ...(truncated && {
          nextStartLine: partial ? startLine : endLine + 1,
          nextLineOffset: partial ? lineOffset + partial : 0,
        }),
        content: text.slice(start, partial ? start + partial : (ends[lines - 1] ?? start)),
      });
    };
    const ok = (output: string): ToolExecutionOutcome => ({ ok: true, output, sideEffectState: "NO_EFFECT" });
    // 普通整行页继续走原有批量外置。宽行和续页先尝试在本次回执里放下完整行。
    if (!wide && ends.length !== 1) return ok(render(ends.length));
    let count = ends.length;
    while (count > 0) {
      if (ends[count - 1]! - start <= Math.min(MAX_PAGE_CHARS, budget)) {
        const whole = render(count);
        if (whole.length <= budget) return ok(whole);
      }
      count = Math.floor(count / 2);
    }

    // 第一行也放不下。计入 JSON 转义和游标本身，不切开代理对。
    // 极窄预算连一字和元数据都放不下时，由 Runtime 外置一份有界的可续读页。
    const remaining = ends[0]! - start;
    let low = 1;
    let high = Math.min(remaining - 1, budget, MAX_PAGE_CHARS);
    let best: string | undefined;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const size = mid - Number(/[\uD800-\uDBFF]/.test(text[start + mid - 1]!));
      if (!size) { low = mid + 1; continue; }
      const part = render(1, size);
      if (part.length <= budget) {
        best = part;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (best) return ok(best);
    // 既然必须外置，就保留这一页原有的完整行范围，勿把普通多行页降成第一行。
    if (remaining <= MAX_PAGE_CHARS) return ok(render(ends.length));
    const bounded = MAX_PAGE_CHARS - Number(/[\uD800-\uDBFF]/.test(text[start + MAX_PAGE_CHARS - 1]!));
    return ok(render(1, bounded));
  } catch (err) {
    if (ctx.signal.aborted) {
      return { ok: false, output: "", sideEffectState: "NOT_STARTED", error: cancelledError("read_file") };
    }
    return {
      ok: false,
      output: "",
      sideEffectState: "NO_EFFECT",
      error: classifyFsError(err, `读取 "${input.path}"`),
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

export const readFileSnapshot: ToolSnapshot = {
  toolId: readFileDefinition.id,
  version: readFileDefinition.version,
  definition: readFileDefinition,
};

/**
 * edit_file —— 精确字符串替换。【场景工具】
 *
 * 三场景：
 *   办公：改文档里的一段措辞、更新一个日期，而不重写整份文件
 *   代码：改一个函数、改一行配置
 *   聊天：在纪要里补一条待办
 *
 * 形态：非幂等，执行前计算原文和预期结果的字节摘要。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 为什么是「唯一匹配的字符串替换」而不是「行范围替换」——
 * 理由是形态，不是偏好：
 *
 * · **可验证**：Verification 能读回文件确认替换真的发生了；
 * · **非幂等 ＋ 可观察**：目标状态取决于起始状态，所以需要前置指纹；
 *   比较原文与目标两个摘要才能排除其他无关编辑；
 * · 行范围在文件被并发改动后语义会**悄悄漂**（第 40 行还是不是那一行？），
 *   而唯一匹配失败是一个**显式错误**。
 *
 * 【定】失败必须给结构化诊断。
 *
 * 模型输出的 old_string 极易因空格 / CRLF vs LF 的微小差异匹配失败；
 * 没有诊断线索它只能反复重试同一个错误 —— 那正是 S9 的 Progress Guard
 * 要检测的「无进展」形态。与其让守卫去收尸，不如一开始就把线索给够。
 */

import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { artifactKindOf } from "../artifact-checks/index.js";
import type { FileHandle } from "node:fs/promises";
import type {
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionOutcome,
  ToolSnapshot,
} from "@workagent/harness-runtime";
import { asId, makeError } from "@workagent/harness-runtime";
import {
  cancelledError, classifyFsError, openTextSource, resolveToolPath, textFileInputRefusal, textSizeRefusal, writeBoundaryRefusal,
} from "./fs-common.js";

export const editFileDefinition: ToolDefinition = {
  id: asId("tool_edit_file"),
  version: "1.4.0",
  name: "edit_file",
  description:
    "把文件里的一段文本替换成另一段。old_string 必须在文件中**恰好出现一次**，" +
    "否则不做任何修改并返回诊断（零匹配给出最接近的候选行，多重匹配给出全部命中行号）。" +
    "路径须同时满足读取与写入范围。源文件必须是有效的 UTF-8 文本，编辑前后均不超过 32 MiB。" +
    "多带几行上下文让 old_string 唯一，比反复重试同一个短串有效得多；" +
    "编辑前版本同时匹配最近核验和交付登记时自动续签。未声明覆盖写后请显式声明或用 register_artifact 补登记。",
  inputSchema: {
    type: "object",
    // 【定】显式严格：未声明的键丢弃。见 validateAndNormalize 的标准语义那段。
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "相对 workspace 根的文件路径" },
      old_string: { type: "string", description: "要被替换的原文，必须在文件中唯一出现" },
      new_string: { type: "string", description: "替换成的新文本。传空串表示删除那一段" },
      artifact_role: { type: "string", description: "可显式声明 DELIVERABLE 或 INTERMEDIATE。仅补登记用 register_artifact。" },
    },
    required: ["path", "old_string", "new_string"],
  },
  effectResolution: {
    kind: "DECLARATIVE",
    rule: {
      pointer: "/path",
      readsTarget: true,
      effectType: "WRITE",
      scopeKind: "FILE",
      // 旧内容被新内容盖掉，找不回来 —— 与覆盖写同档。
      reversibility: "PARTIALLY_REVERSIBLE",
      operation: "edit",
    },
  },
  redaction: { profile: "STANDARD" },
  /**
   * 【定】真的非幂等，不是为了测试才这么标（对比 write_file 的说明）。
   *
   * 例如在锚点后插入一行时，原串仍在，盲目重试会重复插入。恢复时必须比对整份文件。
   */
  idempotency: { isIdempotent: false, isReadOnly: false },
  timeoutPolicy: { timeoutMs: 30_000 },
  progressReporting: { mode: "NONE" },
  verification: {
    mode: "REOBSERVE",
    requiredForSuccess: true,
  },
  recoveryObservation: { requiresPreFingerprint: true, observeBeforeRetry: true },
};

/** 执行前观察和真正替换复用同一匹配与拼接逻辑，保留原始换行和替换文本中的 $ 等字符。 */
export function planEdit(bytes: Buffer, oldText: string, newText: string) {
  // 有损解码会连带改写未匹配的字节。执行前计算摘要和真正动手必须在同一处拒绝。
  if (!isUtf8(bytes)) return undefined;
  const original = bytes.toString("utf8");
  const hits = oldText ? allIndexesOf(original, oldText) : [];
  if (hits.length !== 1) return { original, hits };
  const at = hits[0]!;
  return { original, hits, updated: original.slice(0, at) + newText + original.slice(at + oldText.length) };
}

type EditInput = { path: string; old_string: string; new_string: string; artifact_role?: string };

/** 正常编辑与恢复观察共用。相同字节的空操作不能把旧文件变成本次交付物。 */
export function editEvidence(path: string, content: string | Buffer, beforeHash: string, role?: string) {
  if (role !== undefined && role !== "DELIVERABLE" && role !== "INTERMEDIATE") return {};
  if (role && beforeHash === createHash("sha256").update(content).digest("hex")) return {};
  return { fileRevision: { path, kind: artifactKindOf(path), content, beforeHash, role } } satisfies Pick<ToolExecutionOutcome, "fileRevision">;
}

export async function executeEditFile(
  input: EditInput,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionOutcome> {
  const target = resolveToolPath(ctx.workspaceRoot, input.path);
  const role = input.artifact_role;
  if (role !== undefined && (role !== "DELIVERABLE" && role !== "INTERMEDIATE" || input.old_string === input.new_string)) {
    return { ok: false, output: "", sideEffectState: "NO_EFFECT", error: makeError({
      code: "TOOL_EDIT_ARTIFACT_INVALID", source: "TOOL_INPUT", category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
      safeMessage: "artifact_role 仅允许 DELIVERABLE 或 INTERMEDIATE，且须实际修改内容。只需补登记请用 register_artifact。",
    }) };
  }

  // 【定】与另外三个写工具共用同一份判定（见 `writeBoundaryRefusal`）。
  const refusal = textFileInputRefusal(input) ?? writeBoundaryRefusal(ctx, target, "编辑", input.path);
  if (refusal) {
    return { ok: false, output: "", sideEffectState: "NO_EFFECT", error: refusal };
  }

  if (input.old_string === "") {
    return {
      ok: false,
      output: "",
      sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_EDIT_EMPTY_OLD",
        source: "TOOL_INPUT",
        category: "VALIDATION",
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: "edit_file 的 old_string 不能为空 —— 空串在任何文件里都有无数个匹配点。",
      }),
    };
  }

  let opened;
  try {
    opened = await openTextSource(input.path, ctx, "edit");
  } catch (err) {
    if (ctx.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { ok: false, output: "", sideEffectState: "NOT_STARTED", error: cancelledError("edit_file") };
    }
    return { ok: false, output: "", sideEffectState: "NO_EFFECT", error: classifyFsError(err, `编辑 "${input.path}"`) };
  }
  if ("error" in opened) return { ok: false, output: "", sideEffectState: "NO_EFFECT", error: opened.error };
  try {
    return await applyEdit(input, ctx, opened.handle, opened.bytes);
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function applyEdit(
  input: EditInput, ctx: ToolExecutionContext, handle: FileHandle, bytes: Buffer,
): Promise<ToolExecutionOutcome> {
  const plan = planEdit(bytes, input.old_string, input.new_string);
  if (!plan) {
    return {
      ok: false, output: "", sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_EDIT_INVALID_UTF8", source: "TOOL_INPUT", category: "VALIDATION",
        retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
        safeMessage: `${input.path} 包含无效的 UTF-8 字节，无法无损编辑，原文件未修改。`,
      }),
    };
  }
  const { original, hits, updated } = plan;

  // ── 零匹配：给出最接近的候选行（诊断，不是失败信息的装饰）
  if (hits.length === 0) {
    return {
      ok: false,
      output: "",
      sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_EDIT_NO_MATCH",
        source: "TOOL_INPUT",
        category: "NOT_FOUND",
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: diagnoseNoMatch(original, input.old_string, input.path),
      }),
    };
  }

  // ── 多重匹配：给出**全部**命中行号，提示扩大上下文
  if (updated === undefined) {
    const lineNos = hits.map((i) => lineOf(original, i));
    return {
      ok: false,
      output: "",
      sideEffectState: "NO_EFFECT",
      error: makeError({
        code: "TOOL_EDIT_AMBIGUOUS",
        source: "TOOL_INPUT",
        category: "CONFLICT",
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage:
          `old_string 在 ${input.path} 里出现了 ${hits.length} 次（行 ${lineNos.join(", ")}），` +
          `不唯一，未做任何修改。请把 old_string 往前后各扩几行，直到它只匹配你想改的那一处。`,
      }),
    };
  }

  // 【定】走 `cancelledError`（唯一一份），见 fs-common.ts 那段。
  if (ctx.signal.aborted) {
    return { ok: false, output: "", sideEffectState: "NOT_STARTED", error: cancelledError("edit_file") };
  }

  const at = hits[0]!;
  const bytesAfter = Buffer.byteLength(updated, "utf8");
  const large = textSizeRefusal(input.path, bytesAfter);
  if (large) return { ok: false, output: "", sideEffectState: "NO_EFFECT", error: large };
  try {
    await handle.writeFile(updated, "utf8");
    if (bytesAfter < bytes.length) await handle.truncate(bytesAfter);
    return {
      ok: true,
      output: JSON.stringify({
        path: input.path,
        replacedAtLine: lineOf(original, at),
        bytesBefore: bytes.length,
        bytesAfter,
      }),
      sideEffectState: "APPLIED",
      ...editEvidence(input.path, updated, createHash("sha256").update(bytes).digest("hex"), input.artifact_role),
    };
  } catch (err) {
    return {
      ok: false,
      output: "",
      // 写到一半失败：盘上是旧内容还是半截新内容，这里判不出来。
      sideEffectState: "UNKNOWN",
      error: { ...classifyFsError(err, `编辑 "${input.path}"`), sideEffectState: "UNKNOWN" },
    };
  }
}

// ══════════════════════════════════════════════════════════ 诊断

function allIndexesOf(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    // 也要计算重叠的匹配，如在 AAA 中替换 AA 有两个可选位置。
    i = haystack.indexOf(needle, i + 1);
    // 上限：一个短串在大文件里可以有几万个匹配点，列全了没有意义。
    if (out.length > 50) break;
  }
  return out;
}

function lineOf(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n += 1;
  return n;
}

/**
 * 零匹配时的候选行。
 *
 * 判据：拿 old_string 的第一行去做**去空白**的近似匹配。
 * 之所以按「去掉所有空白后比较」，是因为匹配失败最常见的成因恰恰是
 * 缩进、行尾空格、CRDLF 与 LF 的差异 —— 而这些在原样比较下完全看不出来。
 */
function diagnoseNoMatch(text: string, oldString: string, path: string): string {
  const head = (oldString.split("\n")[0] ?? "").trim();
  const norm = (s: string): string => s.replace(/\s+/g, "");
  const target = norm(head);

  const lines = text.split("\n");
  const candidates: Array<{ line: number; text: string }> = [];
  if (target.length > 0) {
    for (let i = 0; i < lines.length && candidates.length < 3; i++) {
      const l = norm(lines[i]!);
      if (l.includes(target) || (target.length > 8 && l.includes(target.slice(0, 8)))) {
        candidates.push({ line: i + 1, text: lines[i]!.slice(0, 200) });
      }
    }
  }

  const crlf = text.includes("\r\n");
  return (
    `old_string 在 ${path} 里一次都没匹配上，未做任何修改。` +
    (candidates.length > 0
      ? `\n最接近的候选（去掉空白后比较）：\n` +
        candidates.map((c) => `  第 ${c.line} 行：${c.text}`).join("\n") +
        `\n请按文件里的**原样**（含缩进与行尾）重新给出 old_string。`
      : `\n文件里没有形状接近的行 —— 确认一下路径与内容是否对得上，必要时先 read_file 看一眼。`) +
    (crlf ? `\n注意：这个文件用的是 CRLF 行尾，old_string 里的换行必须与之一致。` : "")
  );
}

export const editFileSnapshot: ToolSnapshot = {
  toolId: editFileDefinition.id,
  version: editFileDefinition.version,
  definition: editFileDefinition,
};

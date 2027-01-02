/**
 * 文件工具共用的路径判定与错误分类。
 *
 * ── 为什么它住在 tools/common 而不是继续留在 cases/micro-cases ──────────
 *
 * 阶段 3 之前这份代码在 `cases/micro-cases/src/tools/fs-common.ts`，
 * 而阶段 3 的通用工具（read_file / write_file / search / edit_file）要用同一道判定。
 * 复制一份的代价在原文件头里已经写过一次了：R-5（realpath 边界）当年之所以
 * 能同时存在于三个工具里，就是因为有三份逐字相同的拷贝。
 *
 * 【定】所以这里是**唯一**一份实现；`cases/micro-cases` 反过来 import 它。
 * 方向是 cases → tools，不违反边界 6b（那条禁的是 tools → cases）。
 */

import { constants, statSync } from "node:fs";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import {
  isPathInsideWorkspace,
  safeRealpath,
  makeError,
  type RuntimeErrorRecord,
  type ToolExecutionContext,
} from "@workagent/harness-runtime";
import { resolveReadTarget } from "./read-guard.js";

/** 由装配方按任务收窄，模型入参无法改变此选项。 */
export interface FileToolContext extends ToolExecutionContext {
  singleLinkFiles?: true;
}

/** JSON 允许孤立的代理项，Node 编码路径和正文时会将其替换成 U+FFFD。必须在读写和计算预期摘要前拒绝。
 * 正则的 u 标志使完整的代理对按单个码点匹配，合法的 emoji 和真正的 U+FFFD 不受影响。 */
export function textFileInputRefusal(input: {
  path: string; content?: string; old_string?: string; new_string?: string;
}): RuntimeErrorRecord | undefined {
  const fields = [input.path, input.content, input.old_string, input.new_string];
  if (!fields.some((s) => s !== undefined && /[\uD800-\uDFFF]/u.test(s))) return undefined;
  return makeError({
    code: "TOOL_FILE_INVALID_UNICODE", source: "TOOL_INPUT", category: "VALIDATION",
    retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
    safeMessage: "文件路径或文本含孤立的 UTF-16 代理项，无法无损编码，请使用完整字符。",
  });
}

/** 检查打开后的描述符。仅检查路径再打开会在两次系统调用之间留下换链窗口。 */
export async function openSingleLinkFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("目标必须为单链接普通文件");
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** 调用方先按各自的字节上限检查 stat.size，再对同一描述符定长读取。
 * 只多读一个字节检测增长，避免并发追加导致不受限的内存分配。 */
export async function readStableBytes(handle: FileHandle, size: number, signal: AbortSignal): Promise<Buffer | undefined> {
  signal.throwIfAborted();
  const bytes = Buffer.alloc(size + 1);
  let length = 0;
  while (length < bytes.length) {
    signal.throwIfAborted();
    // 用显式偏移读取，保持描述符的当前位置在开头，供编辑时原地写回。
    const { bytesRead } = await handle.read(bytes, length, Math.min(256 * 1024, bytes.length - length), length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  signal.throwIfAborted();
  return length === size ? bytes.subarray(0, length) : undefined;
}

/** read_file、edit_file 及编辑前后的观察都需完整读取文本，统一限制字节数。 */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

export function textSizeRefusal(path: string, size: number): RuntimeErrorRecord | undefined {
  if (size <= MAX_FILE_BYTES) return undefined;
  return makeError({
    code: "TOOL_FILE_TOO_LARGE", source: "TOOL_HANDLER", category: "CAPACITY",
    retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
    safeMessage: `文件 ${path} 有 ${size} 字节，超过文本文件上限 ${MAX_FILE_BYTES}。请先提取所需片段或拆分文件。`,
  });
}

/** 返回的描述符由调用者关闭。编辑在同一描述符上完成，不再按路径重新打开或截断。 */
export async function openTextSource(
  path: string, ctx: FileToolContext, mode: "read" | "edit",
): Promise<{ handle: FileHandle; bytes: Buffer } | { error: RuntimeErrorRecord }> {
  ctx.signal.throwIfAborted();
  const target = resolveToolPath(ctx.workspaceRoot, path);
  // 编辑也会使用旧内容并在未匹配时展示候选行，执行与前后观察必须服从相同的读取范围。
  const refusal = readScopeRefusal(ctx, target);
  if (refusal) return { error: refusal };
  const actual = await resolveReadTarget(target);
  if (typeof actual !== "string") return { error: actual };
  const changed = readScopeRefusal(ctx, actual);
  if (changed) return { error: changed };
  const before = await stat(actual);
  if (before.isDirectory()) {
    return { error: classifyFsError(Object.assign(new Error("目标是目录"), { code: "EISDIR" }), `读取 "${path}"`) };
  }
  if (!before.isFile()) {
    return { error: makeError({
      code: "TOOL_FILE_NOT_REGULAR", source: "TOOL_INPUT", category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
      safeMessage: "只能处理普通文件，不能读取设备、管道或套接字。",
    }) };
  }
  const large = textSizeRefusal(path, before.size);
  if (large) return { error: large };

  // 受限工作流拒绝末级链接。打开和读取后核对身份及版本，定长读取不会跟随并发追加。
  const access = mode === "edit" ? constants.O_RDWR : constants.O_RDONLY;
  const handle = await open(ctx.singleLinkFiles ? target : actual, access | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || (ctx.singleLinkFiles && opened.nlink !== 1) ||
        opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("读取期间目标已改变");
    const bytes = await readStableBytes(handle, before.size, ctx.signal);
    if (!bytes || (await handle.stat()).ctimeMs !== before.ctimeMs) throw new Error("读取期间文件已改变，请重新读取");
    ctx.signal.throwIfAborted();
    return { handle, bytes };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/** 验证与执行前后指纹都必须遵守与读取工具相同的限制。 */
export async function readFileForVerification(path: string, ctx: FileToolContext): Promise<Buffer> {
  if (!ctx.singleLinkFiles) return readFile(path);
  const handle = await openSingleLinkFile(path);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * target 是否落在 workspace 根之内。
 *
 * 【定】这是执行边界的第二道 —— EffectResolver 已经算过一次，两者都不能省（V05 §22.1）。
 * 两道的意义不同：EffectResolver 决定「要不要审批」，这里决定「允不允许真的动手」。
 *
 * ── R-5 已于阶段 2 修复，判定是两道 ───────────────────────────────────
 *
 * ① 词法前缀（快，挡 `..`）；② `realpath` 之后再比一次（挡符号链接）。
 * 目标不存在时对**最近的已存在祖先**做 realpath —— 写一个新文件时目标本身
 * 还没有，但它的父目录有，而链接就藏在父目录那一段路径上。
 *
 * 工作区读取档使用相同的双重判定。host 档仍受内容黑名单限制。
 */
export function isInsideWorkspace(root: string, target: string): boolean {
  const r = resolve(root);
  const abs = resolve(root, target);
  if (abs !== r && !abs.startsWith(r.endsWith(sep) ? r : r + sep)) return false;
  return isPathInsideWorkspace(r, abs);
}

/** Policy 判定后路径可能已经换链，文件工具读前必须再次核对。 */
export function readScopeRefusal(ctx: ToolExecutionContext, target: string): RuntimeErrorRecord | undefined {
  // macOS /var 与 /private/var 可能指向同一个工作区，沿用 Policy 的真实路径口径。
  if (ctx.readScope !== "workspace" || isPathInsideWorkspace(ctx.workspaceRoot, target)) return;
  return makeError({
    code: "TOOL_READ_SCOPE", source: "POLICY", category: "AUTHORIZATION",
    sideEffectState: "NO_EFFECT", retryability: "AFTER_MODEL_CORRECTION",
    safeMessage: "文件工具仅可读取工作区内路径，请检查路径及符号链接。",
  });
}

/**
 * 把模型给的路径解析成绝对路径。
 *
 * 【定】相对路径一律相对 workspace 根，绝对路径原样接受 —— 后者只对**读**
 * 工具有意义（决 3 读放开）。写工具随后还要过 `isInsideWorkspace`。
 */
export function resolveToolPath(workspaceRoot: string, p: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(workspaceRoot, p || ".");
}

// ══════════════════════════════════════════ N-8：文件系统错误分类

/**
 * 把 Node 的 errno 映射成**有判别力**的 RuntimeErrorRecord。
 *
 * ── N-8：修之前所有异常都折叠成 NOT_FOUND / AFTER_MODEL_CORRECTION ──────
 *
 * 那个映射有两处真实伤害：
 *
 *   · **EACCES 被报成「目录不存在」** —— 模型无从纠正。它会去换一个路径、
 *     或者认定那个目录不存在，而真相是「它存在，只是你没权限」。
 *     retryability 也错了：换个路径重试不会变好，这需要人去改权限。
 *   · **ELOOP / 断链符号链接能让整页列举失败** —— 一个坏链接把
 *     `list_dir` 的整次调用变成 NOT_FOUND。
 *
 * 【定】它必须在写五个新工具**之前**修好：新工具会照抄第一个工具的形状，
 * 抄错的形状在五个地方复现之后就不是「一处 bug」而是「一种风格」了。
 */
export function classifyFsError(err: unknown, what: string): RuntimeErrorRecord {
  const e = err as NodeJS.ErrnoException;
  const code = e?.code ?? "";
  const detail = String(e?.message ?? err).slice(0, 200);

  switch (code) {
    case "ENOENT":
      return makeError({
        code: "TOOL_FS_NOT_FOUND",
        source: "TOOL_HANDLER",
        category: "NOT_FOUND",
        // 模型可以自己换一个存在的路径 —— 这是它纠正得了的。
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `${what}：路径不存在（ENOENT）。${detail}`,
      });
    case "EACCES":
    case "EPERM":
      return makeError({
        code: "TOOL_FS_PERMISSION",
        source: "TOOL_HANDLER",
        category: "AUTHORIZATION",
        // 【定】不是 AFTER_MODEL_CORRECTION：换路径、重试都不会变好，要人去改权限。
        retryability: "AFTER_USER_ACTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `${what}：没有权限访问（${code}）。路径存在，但当前进程读不了它。${detail}`,
      });
    case "ENOTDIR":
      return makeError({
        code: "TOOL_FS_NOT_A_DIRECTORY",
        source: "TOOL_INPUT",
        category: "VALIDATION",
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `${what}：路径中有一段不是目录（ENOTDIR）。若目标是文件，请用 read_file 或 stat。${detail}`,
      });
    case "EISDIR":
      return makeError({
        code: "TOOL_FS_IS_A_DIRECTORY",
        source: "TOOL_INPUT",
        category: "VALIDATION",
        retryability: "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `${what}：目标是一个目录（EISDIR）。列目录请用 list_dir。${detail}`,
      });
    case "ELOOP":
      return makeError({
        code: "TOOL_FS_SYMLINK_LOOP",
        source: "TOOL_HANDLER",
        category: "INTERNAL",
        // 符号链接成环是外部世界的状态问题，模型改参数没用。
        retryability: "AFTER_USER_ACTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `${what}：符号链接成环或层级过深（ELOOP）。${detail}`,
      });
    case "EMFILE":
    case "ENFILE":
    case "EBUSY":
      return makeError({
        code: "TOOL_FS_TEMPORARY",
        source: "TOOL_HANDLER",
        category: "UNAVAILABLE",
        retryability: "SAME_INPUT_BACKOFF",
        sideEffectState: "NO_EFFECT",
        safeMessage: `${what}：系统资源暂时不可用（${code}），稍后重试。${detail}`,
      });
    default:
      return makeError({
        code: "TOOL_FS_INTERNAL",
        source: "TOOL_HANDLER",
        category: "INTERNAL",
        retryability: "AFTER_USER_ACTION",
        sideEffectState: "NO_EFFECT",
        // 【定】不认识的 errno 如实说「不认识」，不要塞进 NOT_FOUND ——
        // 那正是 N-8 的成因：一个包罗万象的分类等于没有分类。
        safeMessage: `${what}：文件系统错误${code ? `（${code}）` : ""}。${detail}`,
      });
  }
}

/** 越界写的统一拒绝（决 3：写保留 workspace 边界）。 */
/**
 * 写工具的 workspace 边界判定 —— **唯一一份**（ADR-0012）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】四个写工具（`write_file` / `edit_file` / `append_log` / `slow_write`）
 * 必须调它，**不要各自写一遍 `if (!isInsideWorkspace(...)) return ...`**。
 *
 * 各写一遍的后果不是重复，是**分叉**：ADR-0012 加了 `executionPrivilege`
 * 这一维之后，四处里漏改任何一处，就会出现「同一个越界写，`write_file`
 * 放行而 `edit_file` 拒绝」—— 而两边都不会报错，只是行为不同。
 * 这个文件头已经因为「边界判定的唯一事实源」写过一次同样的话。
 *
 * ── 【定】UNRESTRICTED 下放行，而这一条是被一次探针逼出来的 ──────────────
 *
 * ADR-0012 把 `policy.ts` 那条越界写 DENY 改成了 REQUIRE_APPROVAL，
 * 而这里的判定当时**没跟着改**。实测那条路径的原始输出：
 *
 *     policy(SANDBOXED   ) : DENY
 *     policy(UNRESTRICTED) : REQUIRE_APPROVAL
 *     UNRESTRICTED 下工具执行 : 失败 → TOOL_PATH_ESCAPE
 *     文件真的写出来了吗       : 否
 *
 * 也就是说：**停下来问了人，人批准了，然后照样失败。**
 * 那比原来的 DENY 更糟 —— DENY 至少是快速失败、理由明确、
 * `retryability: AFTER_MODEL_CORRECTION` 告诉模型换个路径；
 * 而「问了再失败」既浪费了人的一次决定，又把那次决定变成了空的。
 *
 * 【定】`SANDBOXED` 那一档的语义**一个字没改**：越界写由 Policy 直接拒绝，
 * 这里是第二道（V05 §22.1 要求两道都在）。变的只是「有没有第三种档位」。
 * ══════════════════════════════════════════════════════════════════════
 */
/** 记忆写回由受限存储执行，通用工具即使在放开写范围后也不能取代人工审批。 */
export function isProtectedFile(files: readonly string[] | undefined, target: string): boolean {
  if (!files?.length) return false;
  const key = (s: string) => s.normalize("NFKC").toLowerCase();
  const actual = safeRealpath(target);
  if (!actual) return true;
  const info = statSync(actual, { throwIfNoEntry: false });
  const candidates = [key(actual), key(resolve(target))];
  return files.some((file) => {
    // 父目录不能被普通文件占位，未建的专管文件也不能被递归 mkdir 变成目录。
    const protectedPath = key(file);
    if (candidates.some((path) => protectedPath === path || protectedPath.startsWith(path + sep) ||
        path.startsWith(protectedPath + sep))) return true;
    if (!info || info.nlink < 2) return false;
    const other = statSync(file, { throwIfNoEntry: false });
    return info.dev === other?.dev && info.ino === other?.ino;
  });
}

export function writeBoundaryRefusal(
  ctx: Pick<ToolExecutionContext, "workspaceRoot" | "executionPrivilege" | "protectedFiles">,
  target: string,
  op: string,
  shownPath: string,
): RuntimeErrorRecord | undefined {
  if (isProtectedFile(ctx.protectedFiles, target)) return makeError({
    code: "PROTECTED_FILE", source: "POLICY", category: "AUTHORIZATION", sideEffectState: "NO_EFFECT",
    retryability: "NEVER", safeMessage: "此文件受专门的写入审批保护，不能通过普通文件工具修改。",
  });
  if (ctx.executionPrivilege === "UNRESTRICTED") return undefined;
  if (isInsideWorkspace(ctx.workspaceRoot, target)) return undefined;
  return outsideWorkspaceError(shownPath, op);
}

function outsideWorkspaceError(path: string, op: string): RuntimeErrorRecord {
  return makeError({
    code: "TOOL_PATH_ESCAPE",
    source: "TOOL_INPUT",
    category: "AUTHORIZATION",
    retryability: "AFTER_MODEL_CORRECTION",
    sideEffectState: "NO_EFFECT",
    safeMessage: `路径 "${path}" 落在 workspace 之外，拒绝${op}。`,
  });
}

/**
 * 取消的统一形态 —— **唯一一份**。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】四个写工具（`write_file` / `edit_file` / `append_log` / `slow_write`）
 * 必须调它，不要各自内联一个 `makeError({ code: "TOOL_CANCELLED", … })`。
 *
 * 它此前**零消费者**，而那四处各自抄了一份逐字相同的六行 —— 也就是说
 * 这个函数存在的全部理由（防分叉）从来没有兑现过。同一个文件里
 * `writeBoundaryRefusal` 的【定】刚写完「各写一遍的后果不是重复，是分叉」，
 * 而隔壁就躺着那句话的一个反例。
 *
 * ── 三个字段为什么是这几个值，改之前先读 ───────────────────────────────
 *
 * · `NOT_STARTED` 而不是 `UNKNOWN`：中断点落在副作用**之前**，我们真的知道
 *   什么都没发生。`UNKNOWN` 会造出一个 RecoveryItem 并在 resume 时把 Run 停在
 *   `RECOVERY_REQUIRED` —— 谎报的方向恰好是最贵的那边。
 * · `SAME_INPUT_IMMEDIATE`：取消不是故障，同样的输入重来一次是对的。
 * · `source: "RUNTIME"`：取消来自 Runtime 的 signal，不是工具自己的判断。
 *
 * `detail` 用来带那些**逐次不同**的补充（`slow_write` 要说自己等了多久）——
 * 有了它，四处才真的能共用一份，而不是"三处共用、第四处因为要多说一句
 * 所以又抄了一遍"。
 * ══════════════════════════════════════════════════════════════════════
 */
export function cancelledError(toolName: string, detail?: string): RuntimeErrorRecord {
  return makeError({
    code: "TOOL_CANCELLED",
    source: "RUNTIME",
    category: "CANCELLED",
    retryability: "SAME_INPUT_IMMEDIATE",
    sideEffectState: "NOT_STARTED",
    safeMessage: `${toolName} 在产生副作用之前被取消${detail ? `（${detail}）` : ""}`,
  });
}

export { safeRealpath };

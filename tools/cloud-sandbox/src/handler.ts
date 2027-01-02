/** 【场景工具】用 NAS 工作区或显式临时沙箱处理办公材料、执行代码和文件转换。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix } from "node:path";
import {
  makeError, type PreparedAction, type ProducedArtifact, type ToolExecutionContext,
  type ToolExecutionOutcome, type ToolHandlerPort,
} from "@workagent/harness-runtime";
import { checkReadAllowed, isInsideWorkspace, isProtectedFile, openSingleLinkFile, readStableBytes, resolveToolPath, safeRealpath } from "@workagent/tools-common";
import { PoolClient, PoolError, type CloudSession, type EgressEcho, type EgressRequest } from "./client.js";
import { DEFAULT_TIMEOUT_MS, isNasAction, MAX_DOWNLOAD_BYTES, MAX_TIMEOUT_MS, nasWorkdir, SANDBOX_WORKDIR } from "./definitions.js";
import type { CloudShellEffectResolver } from "./resolver.js";
import { outputArtifact, parseInput, validArtifactRole, type CloudShellInput, type NetworkSpec } from "./input.js";

const MiB = 1024 * 1024;
const MAX_UPLOAD_BYTES = 48 * MiB;
const MAX_TOTAL_UPLOAD = 96 * MiB;
const cleanupNote = {
  DESTROYED: "租约已结束，实例已销毁。",
  RELEASED: "租约已结束，实例销毁待确认。",
  UNCONFIRMED: "未确认租约已归还，请检查池中实例。不要因此重跑命令。",
};
const nasCleanupNote = {
  DESTROYED: "计算实例已销毁，NAS 卷内更改已保留。",
  RELEASED: "已请求回收，实例销毁待确认。NAS 更改不会回滚。",
  UNCONFIRMED: "未确认工作区实例已回收，请检查网关。NAS 更改不会回滚，不要因此重跑命令。",
};

function refused(code: string, safeMessage: string): ToolExecutionOutcome {
  return {
    ok: false, output: "", sideEffectState: "NO_EFFECT",
    error: makeError({
      code, safeMessage, source: "TOOL_INPUT", category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
    }),
  };
}

function failed(code: string, message: string, state: ToolExecutionOutcome["sideEffectState"]): ToolExecutionOutcome {
  const retry = code === "TOOL_CLOUD_NO_SANDBOX";
  return {
    ok: false, output: "", sideEffectState: state,
    error: makeError({
      code, source: "TOOL_HANDLER", safeMessage: message, sideEffectState: state,
      category: code === "TOOL_CANCELLED" ? "CANCELLED" : code === "TOOL_CLOUD_TIMEOUT" ? "TIMEOUT" : "UNAVAILABLE",
      retryability: retry ? "SAME_INPUT_BACKOFF" : "NEVER",
    }),
  };
}

// 只接收相对路径。云上按原路径拼接，不能把本地绝对路径当作云端目录。
function target(root: string, path: string): string | undefined {
  const absolute = resolveToolPath(root, path);
  return !isAbsolute(path) && isInsideWorkspace(root, absolute) ? absolute : undefined;
}

// 本地目录名和云端项目摘要不同。../同名目录 在本机可能仍落回原项目，拼到 NAS 上却会越界。
function validNasFile(path: string): boolean {
  const rel = posix.normalize(path);
  return !posix.isAbsolute(rel) && rel !== "." && rel !== ".." && !rel.startsWith("../") &&
    !rel.endsWith("/") && !/[\\\x00-\x1f]/.test(path);
}

type Upload = [string, Uint8Array];

async function prepare(input: CloudShellInput, ctx: ToolExecutionContext): Promise<Upload[] | ToolExecutionOutcome> {
  if (!input.command.trim()) return refused("TOOL_CLOUD_EMPTY_COMMAND", "command 不能为空。");
  for (const path of input.outputs) {
    if (!target(ctx.workspaceRoot, path)) return refused("TOOL_PATH_ESCAPE", "输出必须是工作区内的相对路径。");
    if (isProtectedFile(ctx.protectedFiles, resolveToolPath(ctx.workspaceRoot, path)))
      return refused("PROTECTED_FILE", "云端输出不能替换专管文件。");
  }
  if (!validArtifactRole(input)) {
    return refused("TOOL_CLOUD_INVALID_ARTIFACT", "artifact_role 只能是 DELIVERABLE 或 INTERMEDIATE。");
  }
  if (input.artifactPath && !input.outputs.includes(input.artifactPath)) {
    return refused("TOOL_CLOUD_INVALID_ARTIFACT", "声明的交付物必须在 outputs 中。");
  }
  const files: Upload[] = [];
  let remaining = MAX_TOTAL_UPLOAD;
  for (const path of input.inputs) {
    ctx.signal.throwIfAborted();
    const absolute = target(ctx.workspaceRoot, path);
    if (!absolute) return refused("TOOL_PATH_ESCAPE", "输入必须是工作区内的相对路径。");
    const real = safeRealpath(absolute);
    if (!real || checkReadAllowed(absolute) || checkReadAllowed(real)) {
      return refused("TOOL_READ_DENIED", "禁止上传受保护文件。");
    }
    try {
      const handle = await openSingleLinkFile(absolute);
      try {
        const info = await handle.stat();
        if (info.size > Math.min(remaining, MAX_UPLOAD_BYTES)) {
          return refused("TOOL_CLOUD_UPLOAD_TOO_LARGE", "上传上限为单文件 48 MiB、每批 96 MiB。");
        }
        const data = await readStableBytes(handle, info.size, ctx.signal);
        if (!data) return refused("TOOL_CLOUD_INPUT_CHANGED", "读取期间文件大小改变，请重新核对。");
        remaining -= data.length;
        files.push([path, data]);
      } finally {
        await handle.close();
      }
    } catch (err) {
      ctx.signal.throwIfAborted();
      return (err as NodeJS.ErrnoException).code === "ENOENT"
        ? refused("TOOL_CLOUD_INPUT_NOT_FOUND", "输入文件不存在，请先生成或核对路径。")
        : refused("TOOL_CLOUD_INPUT_UNREADABLE", "无法读取输入文件，请使用单链接普通文件。");
    }
  }
  return files;
}

async function saveOutput(ctx: ToolExecutionContext, rel: string, data: Uint8Array, artifactPath?: string): Promise<void> {
  // 命令可能运行数分钟，写回前重新检查路径。仅在下载完整且未取消时替换旧文件。
  ctx.signal.throwIfAborted();
  const path = target(ctx.workspaceRoot, rel);
  if (!path) throw new Error("输出目录已改变");
  await mkdir(dirname(path), { recursive: true });
  ctx.signal.throwIfAborted();
  const temp = join(dirname(path), ".atlas-" + randomUUID());
  try {
    await writeFile(temp, data, { flag: "wx", signal: ctx.signal });
    ctx.signal.throwIfAborted();
    // 词法不同的目录链接也可能指向同一目标。只允许声明的输出本身替换交付物。
    if (artifactPath && rel !== artifactPath) {
      const diskKey = (file: string) => safeRealpath(file)?.normalize("NFC").toLowerCase();
      const declared = diskKey(resolveToolPath(ctx.workspaceRoot, artifactPath));
      const destination = diskKey(path);
      if (!declared || !destination || declared === destination) throw new Error("输出与声明的交付物路径冲突");
    }
    if (isProtectedFile(ctx.protectedFiles, path)) throw new Error("云端输出不能替换专管文件");
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export class CloudShellHandler implements ToolHandlerPort {
  constructor(private readonly opts: { client: PoolClient; resolver?: CloudShellEffectResolver }) {}

  handles(name: string): boolean {
    return name === "cloud_shell";
  }

  async execute(action: PreparedAction, ctx: ToolExecutionContext): Promise<ToolExecutionOutcome> {
    const input = parseInput((action.normalizedInput ?? {}) as Record<string, unknown>,
      { defaultTimeoutMs: DEFAULT_TIMEOUT_MS, maxTimeoutMs: MAX_TIMEOUT_MS });
    const { client, resolver } = this.opts;
    const nas = client.userId !== undefined;
    if (nas !== isNasAction(action) || (nas &&
        resolver?.resolve(action.normalizedInput, ctx.workspaceRoot).digest !== action.resolvedEffect.digest)) {
      return refused("TOOL_CLOUD_SCOPE_CHANGED", "云沙箱身份、工作区或执行模式已变更，请重新确认。");
    }
    if (nas && input.network.kind !== "none") {
      return refused("TOOL_CLOUD_NETWORK_DENIED", "NAS 工作区只放行存储域名，不能申请额外出网。");
    }
    if (nas && (!input.inputs.every(validNasFile) || !input.outputs.every(validNasFile))) {
      return refused("TOOL_PATH_ESCAPE", "inputs 和 outputs 必须是 NAS 工作目录内的相对文件路径。");
    }
    const cwd = nas ? nasWorkdir(ctx.workspaceRoot) : SANDBOX_WORKDIR;
    const started = Date.now();
    const seconds = () => Math.round((Date.now() - started) / 1000);
    let session: CloudSession | undefined;
    let outcome: ToolExecutionOutcome;
    let cleanup: keyof typeof cleanupNote | undefined;
    // NAS 上传本身就是持久写，不能等到调用 commands 才把结果视为可能生效。
    let sent: "upload" | "command" | undefined;
    const heartbeat = setInterval(() => ctx.onProgress("云沙箱仍在执行，已 " + seconds() + " 秒", "heartbeat"), 5_000);
    try {
      ctx.signal.throwIfAborted();
      const uploads = await prepare(input, ctx);
      if (!Array.isArray(uploads)) return uploads;
      ctx.onProgress((nas ? "按需创建 NAS 工作区" : "借用云沙箱") + "，已准备 " + uploads.length + " 个文件");
      session = await client.acquire(cwd, egressRequest(input.network), input.timeoutMs + 300_000, ctx.signal);
      const ready = () => {
        ctx.signal.throwIfAborted();
        if (!session?.active || !Number.isFinite(session.expiresAt) || session.expiresAt - Date.now() < input.timeoutMs) {
          throw new PoolError("SANDBOX_ERROR", "沙箱状态、存储、网络或剩余执行时间未通过校验。");
        }
      };
      ready();
      const mismatch = nas ? undefined : verifyEgress(input.network, session.egressPlatform);
      if (mismatch) {
        outcome = refused("TOOL_CLOUD_EGRESS_UNVERIFIED", "无法确认出网策略。" + mismatch);
      } else {
        for (const [path, bytes] of uploads) {
          ready();
          if (nas) sent = "upload";
          await client.upload(session.id, posix.join(cwd, path), bytes, ctx.signal);
        }
        ready();
        sent = "command";
        outcome = await this.runCommand(session.id, cwd, input, ctx, started);
      }
    } catch (err) {
      const state = sent ? "UNKNOWN" : "NOT_STARTED";
      if (sent === "upload") {
        outcome = failed(ctx.signal.aborted ? "TOOL_CANCELLED" : "TOOL_CLOUD_UPLOAD_UNCERTAIN",
          "尚未投递命令，NAS 输入可能已写入，请先核对卷内文件。", state);
      } else if (ctx.signal.aborted) {
        outcome = failed("TOOL_CANCELLED", sent ? "云命令已投递，取消后结果未知。" : "云命令投递前已取消。", state);
      } else if (err instanceof PoolError && err.kind === "NOT_ACQUIRED") {
        outcome = failed("TOOL_CLOUD_NO_SANDBOX", "未借到沙箱，可稍后重试。", state);
      } else {
        outcome = failed("TOOL_CLOUD_POOL_ERROR", err instanceof PoolError ? err.message : "未取得有效的沙箱响应。", state);
      }
    } finally {
      clearInterval(heartbeat);
      if (session) cleanup = await client.release(session.id).catch(() => "UNCONFIRMED" as const);
    }
    if (cleanup) {
      const body = outcome.output ? JSON.parse(outcome.output) : {};
      const message = (nas ? nasCleanupNote : cleanupNote)[cleanup];
      outcome.output = JSON.stringify({
        ...body, ...(nas && session?.active ? { storage: "agenticfs", cwd } : {}),
        cleanup, note: [body.note, message].filter(Boolean).join(" "),
      });
      if (cleanup !== "DESTROYED") ctx.onProgress(message);
    }
    return outcome;
  }

  private async runCommand(id: string, cwd: string, input: CloudShellInput, ctx: ToolExecutionContext, started: number) {
    const { client } = this.opts;
    const exec = await client.command(id, input.command, cwd, input.timeoutMs, ctx.signal);
    const timedOut = exec.error?.startsWith("TimeoutError") ?? false;
    const outputs: string[] = [];
    const outputHashes: string[] = [];
    const saveReceipt = client.userId === undefined && input.network.kind === "none" ? ctx.recordReceipt : undefined;
    const missing: string[] = [];
    let artifact: ProducedArtifact | undefined;
    const succeeded = !timedOut && exec.exitCode === 0 && !exec.error;
    for (const rel of input.outputs) {
      // 非零退出可带回诊断文件，但不能覆盖已声明的交付物，否则恢复时会误认其为成功写回。
      if (ctx.signal.aborted || (!succeeded && input.artifactPath === rel)) {
        missing.push(rel);
        continue;
      }
      try {
        const bytes = await client.download(id, cwd + "/" + rel, MAX_DOWNLOAD_BYTES, ctx.signal);
        await saveOutput(ctx, rel, bytes, input.artifactPath);
        outputs.push(rel);
        if (saveReceipt && succeeded) {
          outputHashes.push(createHash("sha256").update(bytes).digest("hex"));
        }
        artifact ??= outputArtifact(input, rel, bytes);
      } catch {
        missing.push(rel);
      }
    }
    // 只有断网命令所有输出已原子写回，才具备整体核验的依据。不记录租约、文件内容或命令正文。
    if (saveReceipt && outputHashes.length && outputHashes.length === input.outputs.length && !ctx.signal.aborted) {
      await saveReceipt({ outputHashes });
    }
    const note = [
      client.userId !== undefined && outputs.length > 0 && "已取回 NAS 当前文件，可能包含本次命令之前的内容。",
      timedOut && "命令超时，仅保留已收到的输出。",
      !succeeded && input.artifactPath && "命令未成功，未写回声明的交付物。",
      exec.truncated && `输出被截断，stdout 实际 ${exec.stdoutBytes} 字节、stderr 实际 ${exec.stderrBytes} 字节。`,
      missing.length > 0 && "这些 outputs 没能取回（单文件上限 256 MiB）：" + missing.join("、"),
    ].filter(Boolean).join(" ");
    const output = JSON.stringify({
      exitCode: exec.exitCode, stdout: exec.stdout, stderr: exec.stderr, truncated: exec.truncated,
      durationMs: Date.now() - started, outputs, missing, note,
    });
    const status: ToolExecutionOutcome = timedOut
      ? failed("TOOL_CLOUD_TIMEOUT", "云命令已超时，副作用未知。", "UNKNOWN")
      : ctx.signal.aborted
        ? failed("TOOL_CANCELLED", "命令已返回，后续写回已停止。", missing.length ? "PARTIALLY_APPLIED" : "APPLIED")
        : input.artifactPath && !artifact
          ? failed("TOOL_CLOUD_ARTIFACT_MISSING", "命令已返回，声明的交付物未取回。", "APPLIED")
          : { ok: true, output: "", sideEffectState: "APPLIED" };
    return {
      ...status, output,
      ...((!succeeded || missing.length > 0) && { goalEvidence: "NEGATIVE" as const }),
      ...(status.ok && artifact ? { artifact } : {}),
    };
  }
}

/** 本次要向池子请求的出网策略。`none` 档**不传** —— 让池子的默认（断网）生效。 */
export function egressRequest(net: NetworkSpec): EgressRequest | undefined {
  if (net.kind === "none") return undefined;
  if (net.kind === "open") return { mode: "open", allow_out: [], deny_out: [] };
  return { mode: "allowlist", allow_out: [...net.allow], deny_out: [] };
}

export function verifyEgress(net: NetworkSpec, platform: EgressEcho | undefined): string | undefined {
  if (!Array.isArray(platform?.deny_out) || !platform.deny_out.every((entry) => typeof entry === "string") ||
      (platform.allow_out != null && !Array.isArray(platform.allow_out))) {
    return "未取得完整的平台出网回显。";
  }
  const deny = new Set(platform.deny_out ?? []);
  const allow = new Set(platform.allow_out ?? []);
  if (net.kind === "none") {
    if (!deny.has("0.0.0.0/0") || allow.size > 0) {
      return `要求彻底断网，而平台回显 allow_out=${[...allow].join(",") || "[]"}、deny_out=${[...deny].join(",") || "[]"}。`;
    }
    return undefined;
  }
  if (net.kind === "allowlist") {
    if (!deny.has("0.0.0.0/0")) return `要求只放行白名单，而平台回显的 deny_out 里没有 0.0.0.0/0。`;
    const missing = net.allow.filter((d) => !allow.has(d));
    const extra = [...allow].filter((d) => !net.allow.includes(d));
    if (missing.length || extra.length) {
      return `白名单对不上：少了 [${missing.join(",")}]，多了 [${extra.join(",")}]。`;
    }
    return undefined;
  }
  // open 只放开公网。平台回显需要覆盖 FC 的强制内网和元数据限制。
  const mandatory = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.100.100.200/32"];
  if (allow.size > 0 || mandatory.some((entry) => !deny.has(entry))) return "平台未确认公网模式的完整限制。";
  if (deny.has("0.0.0.0/0")) return "要求放开公网，而平台回显仍然是 deny_out=0.0.0.0/0。";
  return undefined;
}

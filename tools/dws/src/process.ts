/**
 * 【场景工具】办公查询与创建待办的宿主 DWS 进程。代码场景可整理项目待办，聊天可查询今日安排。
 * stdout 与 stderr 可能含企业数据。只把契约中选出的业务字段传给模型。
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";

export interface DwsProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class DwsError extends Error {
  constructor(
    message: string,
    readonly started = false,
  ) {
    super(message);
  }
}

const STDOUT_LIMIT = 4 * 1024 * 1024;
const STDERR_LIMIT = 64 * 1024;

export function dwsEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "DWS_CONFIG_DIR",
    "DWS_KEYCHAIN_DIR",
    "DWS_DISABLE_KEYCHAIN",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

export function invoke(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<DwsProcessResult> {
  if (signal.aborted) return Promise.reject(new DwsError("DWS 调用已取消"));
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { shell: false, cwd: homedir(), env, stdio: ["ignore", "pipe", "pipe"] });
    let started = false;
    let failure: string | undefined;
    const stop = (message: string) => {
      failure ??= message;
      child.kill("SIGKILL");
    };
    const abort = () => stop("DWS 调用已超时或取消");
    signal.addEventListener("abort", abort, { once: true });
    child.once("spawn", () => {
      started = true;
    });
    const collect = (stream: NodeJS.ReadableStream, limit: number): Buffer[] => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > limit) stop("DWS 输出超限，无法核实完整结果");
        else chunks.push(chunk);
      });
      return chunks;
    };
    const stdout = collect(child.stdout, STDOUT_LIMIT);
    const stderr = collect(child.stderr, STDERR_LIMIT);
    child.once("error", () => {
      failure ??= "启动或执行 DWS 进程失败";
    });
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (failure) return reject(new DwsError(failure, started));
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return object(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// 只接受已核对的统一信封。错误里不拼原始响应、命令参数或子进程日志。
export function businessData(result: DwsProcessResult): Record<string, unknown> {
  const stdout = parseObject(result.stdout);
  if (
    result.code === 0 &&
    stdout?.ok === true &&
    stdout.outcome === "success" &&
    stdout.dry_run !== true &&
    object(stdout.data)
  )
    return stdout.data;
  if (stdout?.dry_run === true && object(stdout.data) && stdout.data.executed === false) {
    throw new DwsError("DWS 返回了未执行的预览");
  }
  const failure = [stdout, parseObject(result.stderr)].find((r) => r && object(r.error));
  const error = failure?.error as Record<string, unknown> | undefined;
  const reason = error?.subtype ?? error?.reason;
  const safeReasons = [
    "confirmation_required",
    "pagination_limit_reached",
    "missing_stable_id",
    "verification_mismatch",
    "permission_denied",
    "unauthorized",
    "not_authenticated",
    "verification_failed",
  ];
  const message = typeof reason === "string" && safeReasons.includes(reason) ? reason : "回执未证明成功";
  // 错误类别不能证明请求没有发出。只有明确的未执行标记才能让本批继续。
  throw new DwsError("DWS " + message, error?.execution_started !== false);
}

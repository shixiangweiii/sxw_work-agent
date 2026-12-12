/** 【场景工具】办公、开发、聊天中的云命令及文件传输。错误信息不得含租约和服务器原文。 */
export interface Lease {
  leaseId: string;
  active: boolean;
  expiresAt: number;
  egressPlatform?: EgressEcho;
}

export interface EgressEcho {
  mode?: string;
  allow_out?: string[];
  deny_out?: string[];
  [k: string]: unknown;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
  truncated: boolean;
  stdoutBytes: number;
  stderrBytes: number;
}

/** 池子给出的、可以直接映射成 Atlas 事实的失败分类。 */
export type PoolFailureKind =
  /** 没借到沙箱（队列满 / 排空中 / 等待超时）—— 命令**根本没跑** */
  | "NOT_ACQUIRED"
  /** 沙箱侧出错 —— 跑没跑说不清 */
  | "SANDBOX_ERROR"
  /** 池子不可达 / 协议对不上 */
  | "UNREACHABLE";

export class PoolError extends Error {
  constructor(
    readonly kind: PoolFailureKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface PoolClientOptions {
  baseUrl: string;
  apiKey?: string;
  /** 借用等待上限（池子那边还有自己的上限，取小）。 */
  waitTimeoutMs: number;
  /** 单次 HTTP 请求超时。执行类请求另按命令超时放宽。 */
  requestTimeoutMs: number;
  fetchImpl?: typeof fetch;
}

/** 借用时要的出网策略。`undefined` = 不传 = 池子按**彻底断网**处理。 */
export interface EgressRequest {
  mode: "allowlist" | "open";
  allow_out: string[];
  deny_out: string[];
}

export class PoolClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: PoolClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async acquire(egress: EgressRequest | undefined, ttlMs: number, signal: AbortSignal): Promise<Lease> {
    const r = await this.call("POST", "/v1/leases", {
      wait_timeout_s: this.opts.waitTimeoutMs / 1000,
      lease_ttl_s: ttlMs / 1000,
      ...(egress ? { egress } : {}),
    }, this.opts.waitTimeoutMs + 10_000, signal);
    const row = await r.json() as Record<string, unknown>;
    if (typeof row.lease_id !== "string" || !row.lease_id.trim()) {
      throw new PoolError("SANDBOX_ERROR", "借用响应缺少有效租约。");
    }
    // 其余字段无效时仍保留 ID，交由执行器在 finally 归还。
    return {
      leaseId: row.lease_id,
      active: row.state === "ACTIVE" && typeof row.sandbox_id === "string" && !!row.sandbox_id,
      expiresAt: typeof row.expires_at === "number" && typeof row.hard_deadline === "number"
        ? Math.min(row.expires_at, row.hard_deadline) * 1000 : NaN,
      egressPlatform: row.egress_platform as EgressEcho | undefined,
    };
  }

  async release(id: string): Promise<"DESTROYED" | "RELEASED" | "UNCONFIRMED"> {
    // 取消执行后仍需归还，清理拥有独立的短超时。
    const r = await this.call("DELETE", this.path(id), undefined, Math.min(this.opts.requestTimeoutMs, 25_000));
    const reply = await r.json() as Record<string, unknown>;
    if (reply.lease_id !== id || typeof reply.state !== "string" || typeof reply.destroyed !== "boolean" ||
        !["RELEASED", "EXPIRED", "FAILED"].includes(reply.state)) {
      return "UNCONFIRMED";
    }
    return reply.destroyed === true ? "DESTROYED" : "RELEASED";
  }

  async upload(id: string, path: string, data: Uint8Array, signal: AbortSignal): Promise<void> {
    const r = await this.call("PUT", this.path(id, path), data, this.opts.requestTimeoutMs, signal);
    const reply = await r.json() as Record<string, unknown>;
    if (reply.size !== data.byteLength || reply.path !== path) {
      throw new PoolError("SANDBOX_ERROR", "上传回执与请求不一致。");
    }
  }

  async download(id: string, path: string, limit: number, signal: AbortSignal): Promise<Uint8Array> {
    const r = await this.call("GET", this.path(id, path), undefined, this.opts.requestTimeoutMs, signal);
    const tooLarge = new PoolError("SANDBOX_ERROR", "下载大小超过上限。");
    if (Number(r.headers.get("content-length")) > limit) {
      await r.body?.cancel();
      throw tooLarge;
    }
    if (!r.body) throw new PoolError("SANDBOX_ERROR", "文件响应缺少内容。");
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = r.body.getReader();
    try {
      while (true) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) return Buffer.concat(chunks, size);
        // 即使服务器省略长度或传输时解压，也按实际接收字节限制内存。
        size += value.byteLength;
        if (size > limit) throw tooLarge;
        chunks.push(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async command(id: string, cmd: string, cwd: string, timeoutMs: number, signal: AbortSignal): Promise<ExecResult> {
    const r = await this.call("POST", this.path(id) + "/commands",
      { cmd, cwd, timeout_s: timeoutMs / 1000 }, timeoutMs + 30_000, signal);
    const j = await r.json() as Record<string, unknown>;
    if (typeof j.exit_code !== "number" || !Number.isInteger(j.exit_code) ||
        typeof j.stdout !== "string" || typeof j.stderr !== "string") {
      throw new PoolError("SANDBOX_ERROR", "命令响应不完整。");
    }
    return {
      exitCode: j.exit_code,
      stdout: j.stdout,
      stderr: j.stderr,
      error: typeof j.error === "string" ? j.error : undefined,
      truncated: j.truncated === true,
      stdoutBytes: Number(j.stdout_bytes ?? 0),
      stderrBytes: Number(j.stderr_bytes ?? 0),
    };
  }

  private path(id: string, file?: string): string {
    return "/v1/leases/" + encodeURIComponent(id) + (file ? "/files?path=" + encodeURIComponent(file) : "");
  }

  private async call(
    method: string, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal,
  ): Promise<Response> {
    signal?.throwIfAborted();
    const headers: Record<string, string> = {};
    if (this.opts.apiKey) headers.authorization = "Bearer " + this.opts.apiKey;
    const binary = body instanceof Uint8Array;
    if (body !== undefined) headers["content-type"] = binary ? "application/octet-stream" : "application/json";
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.opts.baseUrl + path, {
        method, headers,
        body: binary ? Buffer.from(body.buffer, body.byteOffset, body.byteLength) : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw new PoolError("UNREACHABLE", "沙箱池请求未取得响应。");
    }
    if (res.ok) return res;
    await res.body?.cancel().catch(() => {});
    // 同一 HTTP 状态出现在命令阶段时不能证明命令未投递。
    const refused = path === "/v1/leases" && [429, 503, 504].includes(res.status);
    throw new PoolError(refused ? "NOT_ACQUIRED" : "SANDBOX_ERROR", "沙箱池 HTTP " + res.status, res.status);
  }
}

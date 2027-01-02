/**
 * 【场景工具】办公、开发和聊天共用的云沙箱部署配置。
 *
 * ── 【定】放 `.workagent-state/`，跨 workspace ──────────────────────────
 *
 * 与 `mcp.json` 同一个位置，但**理由不同**，别抄错：
 *   mcp.json 放那里是因为 MCP 进程绑 Atlas 会话、跨 Run 存活（登录态在浏览器里），
 *            切一次 workspace 等于关掉浏览器；
 *   这里放那里是因为它是**部署配置** —— 池子地址与调用方 Key 属于这台机器
 *            怎么接那个服务，与「正在做哪个项目」无关。
 *
 * 配置内容无效时启动失败。连接推迟到首次执行，以免启动就占用沙箱。
 */

import { readFileSync } from "node:fs";

interface GatewayConfig {
  /** 池子的基地址，例如 http://127.0.0.1:8000 */
  baseUrl: string;
  /** 借用等待上限（毫秒）。池子那边也有上限，取小。 */
  waitTimeoutMs: number;
  /** 普通 HTTP 请求超时（毫秒）。执行类请求另按命令超时放宽。 */
  requestTimeoutMs: number;
  /**
   * 部署者显式声明「我信任我自己的池子」（ADR-0018）。默认 false。
   *
   * 仅对无卷临时租约生效。为 true 时，断网命令即使带 inputs 也可自动放行。
   * 事实表不变：DATA_LEAVES_HOST 与 dataMovement 照记 —— 放行了不等于没发生。
   */
  trustUploadsToPool: boolean;
}

// 短租约不能挂卷。缺少具名身份时不能悄悄换成临时文件系统。
export type CloudSandboxConfig = GatewayConfig & (
  | { storage: "agenticfs"; userId: string; apiKey: string }
  | { storage: "ephemeral"; userId?: never; apiKey?: string }
);

export const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** 配置文件的默认位置（相对 `.workagent-state/`）。 */
export const CONFIG_FILENAME = "cloud-sandbox.json";

export class CloudSandboxConfigError extends Error {}

/**
 * 读配置。**文件不存在不是错误** —— 那表示这台机器没接池子，工具就不装。
 * 文件存在但内容不对**是**错误：一个被静默忽略的配置与一个生效的配置，
 * 在用户那里完全不可区分（M-5 那条教训的形态）。
 */
export function loadCloudSandboxConfig(path: string): CloudSandboxConfig | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CloudSandboxConfigError(`读不了云沙箱配置 ${path}：${(e as Error).message}`);
  }
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    // JSON.parse 的错误可能带有配置片段，不能把调用方 Key 带到启动日志里。
    throw new CloudSandboxConfigError(`云沙箱配置 ${path} 不是合法 JSON`);
  }
  return parseCloudSandboxConfig(obj, path);
}

export function parseCloudSandboxConfig(obj: unknown, source: string): CloudSandboxConfig {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
    throw new CloudSandboxConfigError(`云沙箱配置 ${source} 必须是一个对象`);
  }
  const o = obj as Record<string, unknown>;
  const known = new Set(["baseUrl", "apiKey", "userId", "storage", "waitTimeoutMs", "requestTimeoutMs", "trustUploadsToPool"]);
  const unknownKeys = Object.keys(o).filter((k) => !known.has(k));
  if (unknownKeys.length > 0) {
    // 【定】未知键报错而不是忽略：拼错的键看起来生效了、实际什么都没变
    throw new CloudSandboxConfigError(
      `云沙箱配置 ${source} 有不认识的字段：${unknownKeys.join("、")}。合法字段只有 ${[...known].join("、")}`,
    );
  }
  const baseUrl = typeof o.baseUrl === "string" ? o.baseUrl.trim().replace(/\/+$/, "") : "";
  if (!baseUrl) throw new CloudSandboxConfigError(`云沙箱配置 ${source} 缺少 baseUrl`);
  const url = URL.parse(baseUrl);
  if (!url || !/^https?:\/\//.test(baseUrl) || url.username || url.password || /[?#\x00-\x1f]/.test(baseUrl)) {
    throw new CloudSandboxConfigError(`云沙箱配置 ${source} 的 baseUrl 应为不含凭据、查询串和片段的 HTTP(S) 网关地址`);
  }
  if (o.apiKey !== undefined && typeof o.apiKey !== "string") {
    throw new CloudSandboxConfigError(`云沙箱配置 ${source} 的 apiKey 必须是字符串`);
  }
  const gateway = {
    baseUrl,
    waitTimeoutMs: positive(o.waitTimeoutMs, DEFAULT_WAIT_TIMEOUT_MS, "waitTimeoutMs", source),
    requestTimeoutMs: positive(o.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs", source),
    trustUploadsToPool: strictBool(o.trustUploadsToPool, "trustUploadsToPool", source),
  };
  const apiKey = o.apiKey?.trim();
  // fetch 遇到非法请求头可能在异常中回显整个 Bearer 值。先做本地校验，报错不带原文。
  if (apiKey && /[^\x21-\x7e]/.test(apiKey)) {
    throw new CloudSandboxConfigError(`云沙箱配置 ${source} 的 apiKey 必须是无空白的可打印 ASCII 字符串`);
  }
  if (o.storage === "ephemeral") {
    if (o.userId !== undefined) throw new CloudSandboxConfigError(`云沙箱配置 ${source} 的临时租约不能指定 userId`);
    return { ...gateway, storage: "ephemeral", apiKey };
  }
  if (o.storage !== undefined && o.storage !== "agenticfs") {
    throw new CloudSandboxConfigError(`云沙箱配置 ${source} 的 storage 只支持 agenticfs 或 ephemeral`);
  }
  const userId = o.userId;
  if (typeof userId !== "string" || userId !== userId.trim() || !userId || userId.length > 128 ||
      userId === "." || userId === ".." || /[\\/\x00-\x1f\x7f]/.test(userId) || !apiKey) {
    throw new CloudSandboxConfigError(`云沙箱配置 ${source} 默认使用 NAS AgenticFS，需要有效的 userId 和网关 apiKey`);
  }
  return { ...gateway, storage: "agenticfs", userId, apiKey };
}

/**
 * 【定】只接受真正的布尔，不做宽松解析（`"true"` / `1` 一律拒）。
 *
 * 宽松解析的失败方向是「以为关着，其实开着」—— 而这个字段打开之后，
 * workspace 里的文件会在无人过问下上传到云上。这一侧必须严。
 */
function strictBool(v: unknown, name: string, source: string): boolean {
  if (v === undefined) return false;
  if (typeof v !== "boolean") {
    throw new CloudSandboxConfigError(
      `云沙箱配置 ${source} 的 ${name} 必须是布尔 true / false（收到 ${JSON.stringify(v)}）。` +
        `不做宽松解析：把 "true" 当真的失败方向是「以为关着，其实开着」。`,
    );
  }
  return v;
}

function positive(v: unknown, dflt: number, name: string, source: string): number {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || !Number.isInteger(v)) {
    throw new CloudSandboxConfigError(`云沙箱配置 ${source} 的 ${name} 必须是正整数毫秒数`);
  }
  return v;
}

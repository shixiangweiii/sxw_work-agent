/** 仓库级配置与工作空间级运行数据分开定位，切换项目不移动部署配置。 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_FILENAME as CLOUD_SANDBOX_CONFIG_FILE } from "@workagent/tools-cloud-sandbox";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
export const REPO_ROOT = resolve(HERE, "../../..");

/**
 * 跨 workspace 的产品状态目录：放 workspace 注册表与 MCP 配置，不放 Run 数据。
 *
 * 【定】它不再放库。见 `workspaceStorage()`。
 */
export const DEFAULT_STATE_DIR = ".workagent-state";

const MCP_CONFIG_FILE = "mcp.json";
export function defaultMcpConfigPath(): string {
  return resolve(REPO_ROOT, DEFAULT_STATE_DIR, MCP_CONFIG_FILE);
}

/**
 * `cloud-sandbox.json` 的默认位置（ADR-0016）。
 *
 * 【定】与 `mcp.json` 同一个目录，但理由不同 —— 它是**部署配置**
 * （这台机器怎么接那个池子），与「正在做哪个项目」无关。见 config.ts。
 */
export function defaultCloudSandboxConfigPath(): string {
  return resolve(REPO_ROOT, DEFAULT_STATE_DIR, CLOUD_SANDBOX_CONFIG_FILE);
}

export function workspaceStorage(workspaceRoot: string): {
  dbPath: string;
  traceDir: string;
  modelAuditDir: string;
} {
  const dir = resolve(workspaceRoot, ".workagent");
  return {
    dbPath: resolve(dir, "runs.db"),
    traceDir: resolve(dir, "runs"),
    modelAuditDir: resolve(dir, "model-invocations"),
  };
}

export function resolveDbPath(workspaceRoot: string, explicit?: string): string {
  if (explicit === ":memory:") return explicit;
  return explicit ? resolve(explicit) : workspaceStorage(workspaceRoot).dbPath;
}

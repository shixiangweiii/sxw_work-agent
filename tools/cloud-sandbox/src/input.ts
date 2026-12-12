/** 【场景工具】办公文件转换、代码执行、聊天分析共用输入，审批、判定和投递必须读取同一规则。 */
import type { JsonValue } from "@workagent/harness-runtime";

/** 出网档位。`label` 进 digest 与审批面，必须是规范化后的。 */
export type NetworkSpec =
  | { kind: "none"; allow: []; label: "none" }
  | { kind: "open"; allow: []; label: "open" }
  | { kind: "allowlist"; allow: string[]; label: string };

/** 按行分隔的路径清单（B4 把自家工具锁在标量上，所以列表只能这么传）。 */
export function parseLines(raw: JsonValue | undefined): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 未传网络参数时断网。除显式档位外，字符串按以逗号分隔的白名单交池端校验。 */
export function parseNetwork(raw: JsonValue | undefined): NetworkSpec {
  if (typeof raw !== "string") return { kind: "none", allow: [], label: "none" };
  const v = raw.trim().toLowerCase();
  if (v === "" || v === "none" || v === "off" || v === "false") {
    return { kind: "none", allow: [], label: "none" };
  }
  if (v === "open" || v === "all") return { kind: "open", allow: [], label: "open" };
  const allow = Array.from(
    new Set(
      v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  ).sort();
  if (allow.length === 0) return { kind: "none", allow: [], label: "none" };
  return { kind: "allowlist", allow, label: allow.join(",") };
}

/** 一条命令要用到的、已经规范化的入参。 */
export interface CloudShellInput {
  command: string;
  description?: string;
  inputs: string[];
  outputs: string[];
  network: NetworkSpec;
  timeoutMs: number;
  artifactPath?: string;
  artifactRole?: string;
}

export function parseInput(
  raw: Record<string, unknown>,
  { defaultTimeoutMs, maxTimeoutMs }: { defaultTimeoutMs: number; maxTimeoutMs: number },
): CloudShellInput {
  const t = typeof raw.timeout_ms === "number" && Number.isFinite(raw.timeout_ms) ? raw.timeout_ms : defaultTimeoutMs;
  return {
    command: typeof raw.command === "string" ? raw.command : "",
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    inputs: parseLines(raw.inputs as JsonValue),
    outputs: parseLines(raw.outputs as JsonValue),
    network: parseNetwork(raw.network as JsonValue),
    timeoutMs: Math.min(Math.max(1_000, Math.trunc(t)), maxTimeoutMs),
    ...(typeof raw.artifact_path === "string" && raw.artifact_path.trim()
      ? { artifactPath: raw.artifact_path.trim() }
      : {}),
    ...(typeof raw.artifact_role === "string" ? { artifactRole: raw.artifact_role } : {}),
  };
}

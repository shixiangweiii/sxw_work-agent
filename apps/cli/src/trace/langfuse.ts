/** 本机诊断导出只投影类型化事实。跟踪失败不能改变任务的审批、交付或恢复。 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";
import type { RunEvent } from "@workagent/harness-runtime";

const configFile = fileURLToPath(new URL("../../../../.workagent-state/langfuse.local.env", import.meta.url));

export function localLangfuse(file = configFile) {
  // 不写入 process.env，避免传给 Shell、MCP 服务器或其他模型进程。
  const cfg = parse(readFileSync(file));
  const url = new URL(cfg.LANGFUSE_BASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !cfg.LANGFUSE_PUBLIC_KEY || !cfg.LANGFUSE_SECRET_KEY) throw Error("需要本机 Langfuse 测试项目配置");
  const authorization = "Basic " + Buffer.from(cfg.LANGFUSE_PUBLIC_KEY + ":" + cfg.LANGFUSE_SECRET_KEY).toString("base64");
  return (path: string, body?: unknown) => fetch(url.origin + "/api/public/" + path, {
    redirect: "error", signal: AbortSignal.timeout(4_000),
    headers: { authorization, "x-langfuse-ingestion-version": "4", "content-type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
}

const key = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 32);
const nanos = (ms: number) => String(Math.round(ms * 1e3)) + "000";
const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const safeName = (s: string) => /^[a-z0-9_.-]{1,96}$/i.test(s) ? s : "other";

export function langfuseBatch(events: readonly RunEvent[], modelId: string) {
  const first = events[0]!;
  const traceId = key(String(first.runId));
  const root = key(traceId + "/" + first.sequence).slice(0, 16);
  const span = (spanId: string, name: string, start: number, end: number,
    metadata: Record<string, unknown>, usage?: Record<string, number>) => ({
    name, traceId, spanId, kind: 1, startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(end),
    ...(spanId === root ? {} : { parentSpanId: root }),
    attributes: [
      attr("langfuse.trace.name", "Atlas"),
      attr("langfuse.trace.metadata.runId", String(first.runId)),
      attr("langfuse.observation.type", usage ? "generation" : name.startsWith("tool.") ? "tool" : "span"),
      attr("langfuse.observation.metadata", JSON.stringify(metadata)),
      ...(usage ? [
        attr("langfuse.observation.model.name", safeName(modelId)),
        attr("langfuse.observation.usage_details", JSON.stringify(usage)),
      ] : []),
    ],
  });
  const attempts = new Map<string, string>();
  const last = events.at(-1)!;
  const batch = [span(root, first.type === "ResumeStarted" ? "resume" : "run",
    first.occurredAt, last.occurredAt, { firstSequence: first.sequence,
      result: last.type === "LoopTerminated" ? last.payload.outcome.kind : last.type })];
  for (const event of events) {
    const id = key(root + "/" + event.sequence).slice(0, 16);
    const at = event.occurredAt;
    if (event.type === "ModelInvocationCompleted") {
      const { durationMs, usage } = event.payload;
      batch.push(span(id, "model", at - durationMs, at, { cached: usage.cacheReadInputTokens ?? 0 },
        { input: usage.billedInputTokens, output: usage.outputTokens, total: usage.billedInputTokens + usage.outputTokens }));
    } else if (event.type === "AttemptStarted") {
      attempts.set(event.payload.actionId, safeName(event.payload.toolName));
    } else if (event.type === "AttemptCompleted") {
      const { actionId, durationMs, status, sideEffectState } = event.payload;
      batch.push(span(id, "tool." + (attempts.get(actionId) ?? "unknown"), at - durationMs, at, { status, sideEffectState }));
    } else if (event.type === "ApprovalDecided" || event.type === "ContextCompacted" ||
      event.type === "RecoveryRequired" || event.type === "RecoveryResolved" ||
      event.type === "ProgressWarning" || event.type === "NoProgressDetected" || event.type === "RuntimeErrorOccurred") {
      const metadata = event.type === "ApprovalDecided"
        ? { approved: event.payload.approved, decidedBy: event.payload.decidedBy }
        : event.type === "RecoveryResolved" ? { decision: event.payload.decision } : {};
      batch.push(span(id, event.type, at, at, metadata));
    }
  }
  return { traceId, batch };
}

export async function publishSegment(events: readonly RunEvent[], modelId: string, file?: string) {
  try {
    const { traceId, batch } = langfuseBatch(events, modelId);
    const send = localLangfuse(file);
    for (let i = 0; i < batch.length; i += 100) {
      const page = batch.slice(i, i + 100);
      const response = await send("otel/v1/traces", {
        resourceSpans: [{ resource: { attributes: [attr("service.name", "workagent")] },
          scopeSpans: [{ scope: { name: "workagent" }, spans: page }] }],
      });
      if (response.status !== 200) throw Error();
      const result = await response.json() as { partialSuccess?: { rejectedSpans?: number | string } };
      if (Number(result.partialSuccess?.rejectedSpans ?? 0) !== 0) throw Error();
    }
    return traceId;
  } catch {
    console.warn("Langfuse 本机导出失败，保留本地执行结果。");
    return undefined;
  }
}

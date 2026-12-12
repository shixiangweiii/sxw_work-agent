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

// 从第一条事件起只保留允许的字段。大段任务、模型总结与工具输出不会驻留在导出队列中。
export function createSegment({ runId, sequence, occurredAt, type }: RunEvent, modelId: string, source = "Atlas") {
  const traceId = key(String(runId));
  const root = key(traceId + "/" + sequence).slice(0, 16);
  const span = (spanId: string, name: string, start: number, end: number,
    metadata: Record<string, unknown>, usage?: Record<string, number>) => ({
    name, traceId, spanId, kind: 1, startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(end),
    ...(spanId === root ? {} : { parentSpanId: root }),
    attributes: [
      attr("langfuse.trace.name", source),
      attr("langfuse.trace.metadata.runId", String(runId)),
      attr("langfuse.observation.type", usage ? "generation" : name.startsWith("tool.") ? "tool" : "span"),
      attr("langfuse.observation.metadata", JSON.stringify(metadata)),
      ...(usage ? [
        attr("langfuse.observation.model.name", safeName(modelId)),
        attr("langfuse.observation.usage_details", JSON.stringify(usage)),
      ] : []),
    ],
  });
  const attempts = new Map<string, string>();
  const children: ReturnType<typeof span>[] = [];
  let end = occurredAt;
  let result = "INCOMPLETE";

  function record(event: RunEvent) {
    if (event.runId !== runId) throw Error("执行段混合了不同的 Run");
    if (event.type === "ModelStreamDelta") return;
    end = event.occurredAt;
    const id = key(root + "/" + event.sequence).slice(0, 16);
    const at = event.occurredAt;
    if (event.type === "LoopTerminated") {
      result = event.payload.outcome.kind;
    } else if (event.type === "BudgetCheckpointSaved") {
      // 达到硬限后可能被直接终止，只有已持久化的检查点表示等待追加。
      result = "BUDGET_REQUIRED";
    } else if (event.type === "RecoveryRequired") {
      result = "RECOVERY_REQUIRED";
      children.push(span(id, event.type, at, at, { items: event.payload.items }));
    } else if (event.type === "ModelInvocationCompleted") {
      const { durationMs, usage } = event.payload;
      children.push(span(id, "model", at - durationMs, at, { cached: usage.cacheReadInputTokens ?? 0 },
        { input: usage.billedInputTokens, output: usage.outputTokens, total: usage.billedInputTokens + usage.outputTokens }));
    } else if (event.type === "AttemptStarted") {
      attempts.set(event.payload.actionId, safeName(event.payload.toolName));
    } else if (event.type === "AttemptCompleted") {
      const { actionId, durationMs, status, sideEffectState } = event.payload;
      children.push(span(id, "tool." + (attempts.get(actionId) ?? "unknown"), at - durationMs, at, { status, sideEffectState }));
      attempts.delete(actionId);
    } else if (event.type === "ApprovalDecided") {
      const { approved, decidedBy } = event.payload;
      children.push(span(id, event.type, at, at, { approved, decidedBy }));
    } else if (event.type === "ContextCompacted") {
      const { freedTokens, removedMessageCount, removedToolResultCount } = event.payload;
      children.push(span(id, event.type, at, at, { freedTokens, removedMessageCount, removedToolResultCount }));
    } else if (event.type === "RecoveryResolved") {
      const { decision, items } = event.payload;
      children.push(span(id, event.type, at, at, { decision, items }));
    } else if (event.type === "ProgressWarning" || event.type === "NoProgressDetected") {
      const { cycleLength, repeats } = event.payload;
      children.push(span(id, event.type, at, at, { cycleLength, repeats }));
    } else if (event.type === "RuntimeErrorOccurred") {
      const { category, source, retryability, sideEffectState } = event.payload.error;
      children.push(span(id, event.type, at, at, { category, source, retryability, sideEffectState }));
    }
  }

  function snapshot() {
    const parent = span(root, type === "ResumeStarted" ? "resume" : "run",
      occurredAt, end, { firstSequence: sequence, result });
    return { traceId, batch: [parent, ...children] };
  }
  return { record, snapshot, publish: () => sendBatch(snapshot) };
}

export function langfuseBatch(events: readonly RunEvent[], modelId: string, source?: string) {
  const segment = createSegment(events[0]!, modelId, source);
  for (const event of events) segment.record(event);
  return segment.snapshot();
}

export async function publishSegment(events: readonly RunEvent[], modelId: string, file?: string,
  source?: "Atlas / simulated account" | "Atlas / scripted") {
  return sendBatch(() => langfuseBatch(events, modelId, source), file);
}

async function sendBatch(build: () => ReturnType<typeof langfuseBatch>, file?: string) {
  try {
    const { traceId, batch } = build();
    const send = localLangfuse(file);
    for (let i = 0; i < batch.length; i += 100) {
      const page = batch.slice(i, i + 100);
      const response = await send("otel/v1/traces", {
        resourceSpans: [{ resource: { attributes: [attr("service.name", "workagent")] },
          scopeSpans: [{ scope: { name: "workagent" }, spans: page }] }],
      });
      if (response.status !== 200) throw Error();
      const result = await response.json() as { partialSuccess?: { rejectedSpans?: number | string } };
      if (!result || typeof result !== "object" || Array.isArray(result) || "error" in result ||
        Number(result.partialSuccess?.rejectedSpans ?? 0) !== 0) throw Error();
    }
    return traceId;
  } catch {
    console.warn("Langfuse 本机导出失败，保留本地执行结果。");
    return undefined;
  }
}

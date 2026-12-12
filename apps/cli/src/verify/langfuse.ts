import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { RunEvent } from "@workagent/harness-runtime";
import { langfuseBatch, localLangfuse, publishSegment } from "../trace/langfuse.js";
import { banner, fact, runVerify, tempWorkspace, verdict } from "./harness.js";

const ws = tempWorkspace();

async function verify() {
  banner("Langfuse", "只导出本机允许字段，区分执行段并识别部分失败");
  const canary = "PRIVATE_CANARY";
  const id = "run_" + randomUUID().replaceAll("-", "").slice(0, 12);
  const at = Date.now() - 500;
  const events = [
    ["RunStarted", { task: canary }],
    ["ModelInvocationCompleted", { usage: { billedInputTokens: 120, inputTokens: 20, outputTokens: 8 }, durationMs: 45 }],
    ["ApprovalDecided", { approved: true, decidedBy: "HUMAN", reason: canary }],
    ["AttemptStarted", { actionId: "a", toolName: "read_file" }],
    ["AttemptCompleted", { actionId: "a", status: "SUCCESS", sideEffectState: "NO_EFFECT", durationMs: 10 }],
    ["LoopTerminated", { outcome: { kind: "SUCCESS", summary: canary } }],
  ].map(([type, payload], i) => ({ runId: id, sequence: i + 1, occurredAt: at + i * 60, type, payload })) as RunEvent[];
  const { batch, traceId } = langfuseBatch(events, "local-test");
  const more = langfuseBatch(events.slice(1), "local-test");
  fact("本次导出事件数", batch.length);
  verdict(!JSON.stringify(batch).includes(canary) && batch.length === 4 &&
    batch.some((e) => e.name === "tool.read_file") &&
    !!batch.find((e) => e.name === "model")?.attributes.some((a) => a.value.stringValue.includes('"input":120')) &&
    more.traceId === traceId && more.batch[0]?.spanId !== batch[0]?.spanId &&
    JSON.stringify(batch) === JSON.stringify(langfuseBatch(events, "local-test").batch),
    "任务、审批原因和总结不外发，计费用量与工具可核对，重传 ID 稳定且不同段不相互覆盖");
  const file = join(ws.root, "project.env");
  const config = (host: string) => writeFileSync(file,
    "LANGFUSE_PUBLIC_KEY=pk\nLANGFUSE_SECRET_KEY=sk\nLANGFUSE_BASE_URL=http://" + host);
  config("example.org");
  let refused = false;
  try { localLangfuse(file); } catch { refused = true; }
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200);
    res.end(JSON.stringify({ partialSuccess: { rejectedSpans: "1" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error();
    config("127.0.0.1:" + addr.port);
    verdict(refused && await publishSegment(events, "local-test", file) === undefined,
      "远端地址在请求前拒绝，OTLP 部分失败不冒充成功且不抛给 Runtime");
  } finally { server.close(); }
  if (process.argv.includes("--live")) {
    const result = await publishSegment(events, "local-test");
    fact("本机测试项目 Trace ID", result);
    let ok = false;
    for (let n = 0; result && n < 25; n++) {
      await delay(1200);
      const resp = await localLangfuse()("v2/observations?fields=core,basic,usage,metadata,io&traceId=" + traceId);
      if (!resp.ok) continue;
      const t = await resp.json() as { data: { traceId: string; name: string; inputUsage: number }[] };
      ok = t.data.every((o) => o.traceId === traceId) && t.data.some((o) => o.name === "tool.read_file") &&
        t.data.some((o) => o.name === "model" && o.inputUsage === 120) && !JSON.stringify(t).includes(canary);
      if (ok) break;
    }
    verdict(ok, "实际 Langfuse 回读模型用量与工具，未发现正文");
  }
}

void runVerify(verify, ws.cleanup);

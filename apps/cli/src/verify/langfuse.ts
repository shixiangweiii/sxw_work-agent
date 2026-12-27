import { join } from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { startFakeProvider } from "./fixtures/fake-provider.js";
import { chmodSync, cpSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
  const diagnostics = [
    ["ContextCompacted", { freedTokens: 138, removedMessageCount: 7, removedToolResultCount: 3, reason: canary }],
    ["ProgressWarning", { toolName: canary, cycleLength: 2, repeats: 2, inputDigest: canary }],
    ["RuntimeErrorOccurred", { error: { source: "TOOL_HANDLER", category: "TIMEOUT", safeMessage: canary } }],
  ].map(([type, payload], i) => ({ runId: id, sequence: 100 + i, occurredAt: at, type, payload })) as RunEvent[];
  const projected = langfuseBatch([events[0]!, ...diagnostics], "local-test").batch;
  // 单行反例：将短循环的 cycleLength 导出成 0。
  verdict(metadata(projected[0]).result === "INCOMPLETE" && metadata(projected[1]).freedTokens === 138 &&
    metadata(projected[2]).cycleLength === 2 && metadata(projected[3]).category === "TIMEOUT" &&
    !JSON.stringify(projected).includes(canary),
    "无结算的中断段标为未完成，压缩和短循环带数值，错误仅带分类，三者都不传原文");
  const segmentResult = (types: string[]) => metadata(langfuseBatch(types.map((type, i) => ({
    ...events[0], type, sequence: i + 1, payload: { outcome: { kind: "SUCCESS" } },
  })) as RunEvent[], "fixture").batch[0]).result;
  const endings = [
    segmentResult(["RunStarted", "BudgetHardLimitReached", "BudgetCheckpointSaved", "BudgetExtensionRequested"]),
    segmentResult(["ResumeStarted", "BudgetExtensionGranted", "LoopTerminated"]),
    segmentResult(["RunStarted", "BudgetHardLimitReached"]),
  ];
  fact("暂停 / 追加后结束 / 异常中断", endings);
  // 去掉 BudgetCheckpointSaved 对结果的赋值，正常暂停就会混入缺尾中断。
  verdict(endings.join() === "BUDGET_REQUIRED,SUCCESS,INCOMPLETE", "检查点暂停与正常终态、缺尾中断有不同归因");
  const file = join(ws.root, "project.env");
  const config = (host: string) => writeFileSync(file,
    "LANGFUSE_PUBLIC_KEY=pk\nLANGFUSE_SECRET_KEY=sk\nLANGFUSE_BASE_URL=http://" + host);
  config("example.org");
  let refused = false;
  try { localLangfuse(file); } catch { refused = true; }
  let postCount = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200);
    res.end(JSON.stringify(++postCount === 1 ? { partialSuccess: { rejectedSpans: "1" } } : { error: canary }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error();
    config("127.0.0.1:" + addr.port);
    const partial = await publishSegment(events, "local-test", file);
    const malformed = await publishSegment(events, "local-test", file);
    // 单行反例：删去 HTTP 200 响应中的 "error" in result 检查。
    verdict(refused && postCount === 2 && partial === undefined && malformed === undefined,
      "远端地址在请求前拒绝，HTTP 200 的部分失败或错误信封都不会冒充成功");
  } finally { server.close(); }
  await verifyEntrypoints(canary);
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

type Span = ReturnType<typeof langfuseBatch>["batch"][number];

function metadata(span?: Span): Record<string, unknown> {
  const value = span?.attributes.find((a) => a.key === "langfuse.observation.metadata");
  return JSON.parse(value?.value.stringValue ?? "{}");
}

async function until<T>(check: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 600; i++) {
    const value = await check();
    if (value !== undefined) return value;
    await delay(50);
  }
  throw new Error("本机入口未在时限内完成");
}

// 在临时根目录内运行原始入口。两个子进程只看到假端点、假 DWS、假项目凭证，不改用户的配置。
async function verifyEntrypoints(canary: string) {
  const root = ws.root;
  const repo = fileURLToPath(new URL("../../../../", import.meta.url));
  for (const dir of ["apps/cli/src", "apps/skill-commands.ts", "apps/workagent-service/src", "cases/meeting-actions/src"]) {
    cpSync(join(repo, dir), join(root, dir), { recursive: true });
  }
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  const workspace = join(root, "workspace");
  const config = join(root, ".workagent-state");
  const profiles = join(root, "adapters/endpoint-profiles");
  for (const dir of [workspace, config, profiles]) mkdirSync(dir, { recursive: true });
  const binary = join(root, "fake-dws.mjs");
  cpSync(join(repo, "apps/cli/src/verify/fixtures/fake-dws.mjs"), binary);
  chmodSync(binary, 0o700);
  writeFileSync(join(config, "dws.json"), JSON.stringify({ profile: "corp:me", mode: "read-write", binaryPath: binary }));
  writeFileSync(join(root, "state"), '{"writes":0,"todos":[]}');
  writeFileSync(join(root, "control"), '{"mode":"lost"}');
  const provider = await startFakeProvider({ name: "dws_todo_create_self", input: { title: canary } });
  const requests: Span[][] = [];
  let reject = false;
  const collector = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url !== "/api/public/otel/v1/traces" || req.method !== "POST" ||
      req.headers.authorization !== "Basic " + Buffer.from("pk:sk").toString("base64") ||
      req.headers["x-langfuse-ingestion-version"] !== "4") {
      res.writeHead(400).end();
      return;
    }
    requests.push(JSON.parse(raw).resourceSpans[0].scopeSpans[0].spans);
    res.writeHead(reject ? 503 : 200, { "content-type": "application/json" });
    res.end("{}");
  });
  try {
    collector.listen(0, "127.0.0.1");
    await once(collector, "listening");
    const addr = collector.address();
    if (!addr || typeof addr === "string") throw Error("回环采集器没有端口");
    writeFileSync(join(config, "langfuse.local.env"),
      "LANGFUSE_PUBLIC_KEY=pk\nLANGFUSE_SECRET_KEY=sk\nLANGFUSE_BASE_URL=http://127.0.0.1:" + addr.port);
    const profile = "bailian-anthropic-qwen38flash.json";
    const template = JSON.parse(readFileSync(join(repo, "adapters/endpoint-profiles", profile), "utf8"));
    template.expectedBaseUrlHost = new URL(provider.baseUrl).host;
    writeFileSync(join(profiles, profile), JSON.stringify(template));
    writeFileSync(join(root, ".env"), "dashscope_model=" + template.modelId +
      "\ndashscope_api_key=fake-only\ndashscope_base_url_Anthropic=" + provider.baseUrl);
    const opts = { cwd: root, env: { PATH: process.env.PATH, HOME: root, WORKAGENT_LANGFUSE: "1" } };
    // 该夹具只提供百炼声明和回环地址，显式选用维护它的协议基线。
    const args = (app: string, ...rest: string[]) =>
      ["--import", "tsx", "apps/" + app + "/src/main.ts", "--workspace", workspace, "--endpoint", "bailian", "--approval", "auto", ...rest];
    const web = spawn(process.execPath, args("workagent-service"), { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(web, "close");
    let output = "";
    web.stdout.on("data", (data) => { output += data; });
    web.stderr.resume();
    let id: string;
    let recoveryCheckpointId: string;
    try {
      const url = await until(async () => {
        if (web.exitCode !== null) throw Error("隔离 Web 服务提前退出");
        return output.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]{64}/)?.[0];
      });
      const { origin, searchParams } = new URL(url);
      const api = async (path: string, payload?: object) => {
        const response = await fetch(origin + "/api/" + path, {
          method: payload ? "POST" : "GET",
          headers: { authorization: "Bearer " + searchParams.get("t"), "content-type": "application/json" },
          body: payload && JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw Error("回环服务返回 HTTP " + response.status);
        return await response.json() as {
          runId: string; pending: { pendingId: string }[]; status: string; recovery: { checkpointId?: string };
        };
      };
      const state = await api("state") as unknown as import("../../../web-api.js").UiStateResponse;
      const scope = { activeWorkspaceId: state.activeWorkspaceId, expectedApprovalMode: state.service.approvalModeId };
      id = (await api("runs", { ...scope, expectedBudgetVersion: state.service.budgetVersion, task: canary })).runId;
      const card = await until(async () => (await api("state")).pending[0]);
      await api("pending/" + card.pendingId, { ...scope, runId: id, kind: "APPROVAL", approved: true });
      recoveryCheckpointId = await until(async () => (await api("runs/" + id)).recovery.checkpointId);
    } finally {
      web.kill("SIGTERM");
      const timer = setTimeout(() => web.kill("SIGKILL"), 5000);
      try { await closed; } finally { clearTimeout(timer); }
    }
    const cli = (...rest: string[]) => promisify(execFile)(process.execPath, args("cli", ...rest),
      { ...opts, timeout: 30000, encoding: "utf8" });
    const resumed = await cli("--resume", id, "--recovery-checkpoint", recoveryCheckpointId,
      "--recovery-decision", "CONTINUE", "--recovery-note", canary);
    const [run = [], resume = []] = requests;
    const traceId = run[0]?.traceId ?? "";
    const jsonl = readFileSync(join(workspace, ".workagent/runs", id + ".jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    const writes = JSON.parse(readFileSync(join(root, "state"), "utf8")).writes;
    const result = [metadata(run[0]).result, metadata(resume[0]).result];
    fact("Web 暂停 → CLI 恢复，执行段和模拟写入数", JSON.stringify([result, requests.length, writes]));
    // 单行反例：将首段的 RECOVERY_REQUIRED 换回事件名 RecoveryRequired。
    verdict(requests.length === 2 && run[0]?.name === "run" && resume[0]?.name === "resume" &&
      run[0]?.spanId !== resume[0]?.spanId && traceId.length === 32 && resumed.stdout.includes(traceId) &&
      [run, resume].every((segment) => segment.some((s) => s.name === "model") &&
        segment.every((s, i) => s.traceId === traceId && (!i || s.parentSpanId === segment[0]?.spanId))) &&
      result[0] === "RECOVERY_REQUIRED" && result[1] === "COMPLETED_WITH_LIMITS" &&
      run.some((s) => s.name === "tool.dws_todo_create_self" && metadata(s).sideEffectState === "UNKNOWN") &&
      run.some((s) => s.name === "ApprovalDecided" && metadata(s).decidedBy === "HUMAN") &&
      resume.some((s) => s.name === "RecoveryResolved" && metadata(s).decision === "CONTINUE") &&
      !JSON.stringify(requests).includes(canary) && !JSON.stringify(requests).includes("reasoning-canary") &&
      jsonl.filter((l) => l.kind === "header").map((l) => l.entry).join(",") === "web,cli" && writes === 1,
      "真实 Web 与 CLI 共用 Trace，段独立且子级归属正确，未知写入手工处置后仍只有一笔，正文和恢复说明未导出");
    // 真实入口收尾。DWS 配置失败时没有任何 trace 可发，进程仍须归还交互式 stdin。
    const meeting = join(root, "team's notes");
    mkdirSync(meeting);
    const minutes = join(meeting, "minutes.md");
    const corrections = join(meeting, "corrections.md");
    writeFileSync(minutes, "本人负责测试跟进");
    const tty = join(root, "tty.mjs");
    writeFileSync(tty, 'Object.defineProperty(process.stdin,"isTTY",{value:true});');
    const meetingArgs = ["--import", tty, ...args("cli", "--meeting")];
    meetingArgs[meetingArgs.indexOf("--workspace") + 1] = meeting;
    async function missingConfig() {
      try {
        await promisify(execFile)(process.execPath, [...meetingArgs, "--dws-config", join(root, "missing")],
          { ...opts, timeout: 8000, encoding: "utf8" });
      } catch (e) {
        const err = e as { code?: number; stderr: string };
        return err.code === 1 ? err.stderr : "未正常退出";
      }
      return "错误地启动";
    }
    linkSync(minutes, corrections);
    const linkError = await missingConfig();
    unlinkSync(corrections);
    writeFileSync(corrections, "无更正");
    const configError = await missingConfig();
    fact("交互 CLI 预检", JSON.stringify([linkError.trim().slice(-100), configError.trim().slice(-100)]));
    // 单行反例：去掉 nlink 约束时第一项误入配置加载，删除 finally 中的 stdin.close() 时第二项超时。
    verdict(linkError.includes("corrections.md") || linkError.includes("minutes.md"),
      "会后跟进预检在调用外部配置前拒绝多链接输入");
    verdict(configError.includes("无法读取 DWS 配置"), "交互式启动配置错误时立即以失败退出，避免 readline 挂住终端");
    reject = true;
    const failed = await cli("--task", canary);
    const file = failed.stdout.match(/trace\s+: (.+\.jsonl)/)?.[1];
    const footer = file && JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
    fact("采集失败后本地结算", footer?.outcome?.kind);
    // 单行反例：移除 response.status !== 200 检查。503 特意和正常返回使用相同的空 JSON。
    verdict(requests.length === 3 && failed.stderr.includes("Langfuse 本机导出失败") &&
      !/Langfuse  [a-f0-9]{32}/.test(failed.stdout) && footer?.outcome?.kind === "SUCCESS",
      "采集器返回 503 时 CLI 不输出成功 Trace ID，JSONL 仍保留本地成功结算");
    reject = false;
    const agenda = await startFakeProvider(
      { name: "read_file", input: { path: "minutes.md" } },
      { name: "read_file", input: { path: "corrections.md" } },
      { name: "update_plan", input: { goal: "交接", constraints: "本人", reason: "试验", pending: "跟进" } },
      { name: "dws_todo_open", input: {} },
      { name: "write_file", input: { path: "plan.md", artifact_role: "DELIVERABLE", content: "- [ ] 测试跟进 | 无" } },
      { name: "dws_todo_create_self", input: { title: "测试跟进" } },
    );
    try {
      template.expectedBaseUrlHost = new URL(agenda.baseUrl).host;
      writeFileSync(join(profiles, profile), JSON.stringify(template));
      writeFileSync(join(root, ".env"), "dashscope_model=" + template.modelId +
        "\ndashscope_api_key=fake-only\ndashscope_base_url_Anthropic=" + agenda.baseUrl);
      const configPath = join(root, "meeting-account.json");
      cpSync(join(config, "dws.json"), configPath);
      unlinkSync(join(config, "dws.json"));
      const prompt = spawn(process.execPath, [...meetingArgs, "--dws-config", configPath], { ...opts, timeout: 30000 });
      let text = "";
      let replied = false;
      prompt.stdout.on("data", (data) => {
        text += data;
        if (!replied && text.includes("[y/N]")) {
          replied = true;
          prompt.stdin.write("y\n");
        }
      });
      prompt.stderr.resume();
      const [code] = await once(prompt, "close");
      const hint = text.split("\n").find((line) => line.includes("--recovery-decision CONTINUE")) ?? "";
      const expected = "npm run meeting -- --workspace '" + meeting.replaceAll("'", "'\\''") + "'";
      fact("会后跟进恢复指令", hint);
      // 单行反例：恢复指令固定为 dev 时缺少预设，省略 --dws-config 则恢复装配不一致。
      verdict(code === 0 && replied && hint.includes(expected) && hint.includes("--dws-config " + configPath) &&
        hint.includes("--resume run_") && requests.at(-1)?.[0]?.name === "run" &&
        metadata(requests.at(-1)?.[0]).result === "RECOVERY_REQUIRED",
        "会后跟进丢回执时，CLI 给出保留预设、带引号工作区及指定账号的续跑指令，观测段标记为待恢复");
    } finally { agenda.server.close(); }
  } finally {
    provider.server.close();
    collector.close();
  }
}

void runVerify(verify, ws.cleanup);

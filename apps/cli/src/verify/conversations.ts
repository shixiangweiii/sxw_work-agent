/** 使用临时项目、真实 HTTP 和 SQLite。模型替身记录发送给 Provider 的最终协议体。 */
import { webCommand } from "./fixtures/web-command.js";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { asId, readRunFacts, freezeWorkspace, type AgentSpecId, type RunEvent, type RunId, type RunSpecId } from "@workagent/harness-runtime";
import { openDb, SqliteRunStore } from "@workagent/store-sqlite";
import { startService, type RunningService } from "../../../workagent-service/src/server.js";
import type { UiRunDetail, UiStateResponse, UiWorkspace } from "../../../web-api.js";
import { compose, DEFAULT_TOOLS, MEETING_AGENT } from "../compose.js";
import { workspaceStorage } from "../paths.js";
import { FileTraceSink, type TraceHeader } from "../trace/file-sink.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { closeServer, startFakeProvider } from "./fixtures/fake-provider.js";

const temp = tempWorkspace();
const workspaceRoot = join(temp.root, "A");
const firstTask = "整理春季项目";
const followTask = "把刚才的结论压缩成三条";
const firstAnswer = "确认结论是青梅计划";
const unrelated = "另一个对话的内容";
const supplement = "还要包括华东区";
// 第 40 个字符占两个 UTF-16 码元，按码元截断会在编号中留下替换字符。
const summary = "会议行动项" + "甲".repeat(34) + "𠮷";
const write = (id: string) => ({
  toolCalls: [{
    name: "write_file",
    toolCallId: "call_" + id,
    input: { path: id + ".md", content: "工具参数仅本次可见", artifact_role: "DELIVERABLE" },
  }],
});
const model = new ScriptedModelPort([
  write("draft"),
  { text: firstAnswer, toolCalls: [] },
  { text: "收到独立话题", toolCalls: [] },
  write(summary),
  { text: "三条结论", toolCalls: [] },
  ...Array.from({ length: 6 }, (_, i) => ({ text: "回复" + i + "长".repeat(2200), toolCalls: [] })),
]);

let service: RunningService;
let activeWorkspaceId: string;
const boot = (modelPortOverride = model, project = workspaceRoot) => startService({
  workspaceRoot: project,
  ...(project === workspaceRoot ? {} : { storageOverride: workspaceStorage(workspaceRoot) }),
  endpoint: "bailian",
  modelCatalog: loopbackModelCatalog(temp.root, "bailian", {
    bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
  }),
  approvalMode: "CONFIRM",
  composeOverrides: {
    modelPortOverride,
    tools: DEFAULT_TOOLS.filter((tool) => tool.definition.name === "write_file"),
  },
});

async function http<T = unknown>(path: string, body?: unknown, method = body ? "POST" : "GET") {
  const res = await fetch(new URL("/api" + path, service.url), {
    method,
    headers: { Authorization: "Bearer " + service.token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(webCommand(service, "/api" + path, body)) : undefined,
  });
  return { status: res.status, data: await res.json() as T };
}

const state = async () => (await http<UiStateResponse>("/state")).data;
const submit = (task: string, conversationId?: string) =>
  http<{ runId: string; conversationId: string }>("/runs", { task, conversationId, activeWorkspaceId });
const patch = (id: string, fields: Record<string, unknown>) =>
  http("/conversations/" + id, { activeWorkspaceId, ...fields }, "PATCH");

async function waitForRun(id: string, allowPending = false) {
  for (let i = 0; i < 250; i++) {
    const data = (await http<UiRunDetail & Pick<UiStateResponse, "pending">>("/runs/" + id)).data;
    if (!data.liveInThisProcess || (allowPending && data.pending.length)) return data;
    await delay(10);
  }
  throw new Error("未观察到预期等待或结算状态 " + id);
}

async function approve(pendingId: string | undefined, alwaysForRun = false) {
  if (pendingId) await http("/pending/" + pendingId, { kind: "APPROVAL", approved: true, alwaysForRun });
}

/** 模拟同库中较早的 CLI、待核实及受限任务，使“只看最近 50 条”真的漏掉对话。 */
async function seedOlderCases(runId: string) {
  const db = openDb({ path: workspaceStorage(workspaceRoot).dbPath });
  try {
    const store = new SqliteRunStore(db);
    const spec = (await store.getRunSpec(asId<RunId>(runId)))!;
    for (const id of ["meeting", "recovery", "foreign", ...Array.from({ length: 51 }, (_, i) => "cli" + i)]) {
      const segment = await store.createRun({
        runId: asId<RunId>("run_" + id),
        now: Date.now(),
        status: id === "recovery" ? "RECOVERY_REQUIRED" : "COMPLETED",
        spec: {
          ...spec,
          id: asId<RunSpecId>("rs_" + id),
          origin: { kind: "CLI", invokedAt: spec.createdAt },
          workspace: id === "foreign" ? freezeWorkspace(join(temp.root, "B")) : spec.workspace,
          agentSpec: id === "meeting" ? { ...spec.agentSpec, agentSpecId: asId<AgentSpecId>(MEETING_AGENT) } : spec.agentSpec,
        },
      });
      await segment.release(Date.now());
    }
  } finally {
    db.close();
  }
}

/** 用真实 SDK 和本机回环端点核对发出的每一个消息与计数请求。 */
async function verifyCompiledHistory(id: string) {
  const provider = await startFakeProvider(
    { name: "stat", input: { path: "draft.md" } },
    { name: "now", input: {} },
    { name: "stat", input: { path: summary + ".md" } },
    { name: "write_file", input: { path: "stop.md", content: "等待取消" } },
  );
  const alternate = await startFakeProvider({ name: "stat", input: { path: summary + ".md" } });
  try {
    const catalog = loopbackModelCatalog(temp.root, "bailian", {
      bailian: provider.baseUrl, deepseek: alternate.baseUrl,
    }, { textOnly: true });
    const endpoint = catalog.get("bailian");
    endpoint.contextPolicy = { ...endpoint.contextPolicy, softInputLimitTokens: 1, compactTargetTokens: 1 };
    const restart = async () => {
      await service.close();
      service = await startService({
        workspaceRoot, endpoint: "bailian", modelCatalog: catalog, approvalMode: "CONFIRM",
        composeOverrides: {
          tools: DEFAULT_TOOLS.filter((tool) => ["stat", "now", "write_file"].includes(tool.definition.name)),
        },
      });
    };
    await restart();
    const task = "核对之前的摘要";
    const rid = (await submit(task, id)).data.runId;
    const held = await waitForRun(rid, true);
    await http("/runs/" + rid + "/cancel", {});
    const cancelled = await waitForRun(rid);
    await restart();
    const resumed = await http("/runs/" + rid + "/resume", { activeWorkspaceId });
    const completed = await waitForRun(rid);
    const events = (await http<{ lines: RunEvent[] }>("/runs/" + rid + "/trace")).data.lines;
    const frames = events.filter((e) => e.type === "ContextFrameCompiled").map((e) => e.payload);
    const sources = held.history?.map((h) => h.runId) ?? [];
    const entries = await service.host.history.transcriptEntries(rid);
    const boundaries = entries.filter((e) => e.kind === "COMPACT_BOUNDARY").length;
    fact("压缩边界 / 执行状态", [boundaries, held.status, cancelled.status, completed.status]);
    fact("各帧不可信项 / 历史来源", [frames.map((f) => f.trust.untrustedItems).join("→"), sources.length]);
    type Wire = { system: unknown; messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> };
    // 注入 D1：run-loop.ts 删除 ContextFrameCompiled 里的 history 转述。
    verdict(boundaries > 0 && held.pending[0]?.approval?.toolName === "write_file" &&
      cancelled.status === "CANCELLED" && resumed.status === 200 && completed.status === "COMPLETED" &&
      JSON.stringify(held.history) === JSON.stringify(completed.history) &&
      frames.length === 5 && frames.filter((f) => f.compacted).length > 0 &&
      sources.length === 6 && frames.every((f, i) => {
        const wire = provider.messageBodies[i] as Wire;
        const results = wire.messages.flatMap((msg) => msg.content).filter((b) => b.type === "tool_result");
        return f.trust.hasExternalUntrusted && f.trust.untrustedItems === 1 + results.length &&
          f.history?.runIds.join() === sources.join() && f.history.omitted === 2 && f.history.truncatedRuns === 6;
      }) &&
      !JSON.stringify(frames).includes("回复4"),
    "D1 压缩、取消、重启恢复后，Trace 的每帧仍可核对冻结历史的来源和截断量，不复制历史正文");

    const valid = (raw: unknown) => {
      const { system, messages } = raw as Wire;
      const first = messages[0]?.content ?? [];
      const historyBlock = first.findIndex((b) => b.type === "text" && b.text?.includes("回复4"));
      const taskBlock = first.findIndex((b) => b.text === task);
      return !JSON.stringify(system).includes("回复4") && historyBlock >= 0 && taskBlock > historyBlock &&
        messages.every((m, i) => m.role === (i % 2 ? "assistant" : "user")) &&
        JSON.stringify(messages).split("回复4").length === 2;
    };
    const counts = provider.countBodies;
    const calls = provider.messageBodies;
    const audit = await service.host.history.modelInvocationAudit(rid, frames.at(-1)!.invocationId);
    fact("计数请求 / 模型请求 / 恢复后审计", [counts.length, calls.length, audit?.state]);
    // 注入 D2：protocol.ts 在远端计数上再叠加本地估算底数，回环端点的 13 会被多算。
    verdict(calls.length === 5 && counts.length >= calls.length && [...counts, ...calls].every(valid) &&
      audit?.state === "COMPLETE" && valid(audit.request?.body) &&
      frames.at(-1)?.totalTokens === 13,
    "D2 计数、调用和恢复后的审计都只有一份历史，位于用户原文之前，角色交替且没有进入系统指令");

    const modelId = catalog.get("deepseek").profile.modelId;
    const switched = await http<{ runId: string }>("/runs", {
      activeWorkspaceId, conversationId: id, task, modelSelection: { endpoint: "deepseek", modelId },
    });
    const reply = await waitForRun(switched.data.runId);
    const wire = alternate.messageBodies as Wire[];
    fact("切换模型 / 末次请求角色", [reply.spec?.modelId, wire.at(-1)?.messages.map((m) => m.role).join("→")]);
    // 注入 D3：RunHost.startRun 固定使用默认端点，DeepSeek 不会收到请求。
    verdict(reply.spec?.modelId === modelId && reply.status === "COMPLETED" &&
      wire.length === 2 && wire.every(valid) && wire[0]?.messages.length === 1 &&
      wire[1]?.messages.length === 3 && wire[1].messages[1]?.content.some((b) => b.type === "thinking") === true &&
      wire[1]?.messages[2]?.content[0]?.type === "tool_result",
    "D3 换到要求原样保留推理块的模型，旧执行不带入协议块，新工具轮仍然完整配对");
  } finally {
    await closeServer(provider.server);
    await closeServer(alternate.server);
  }
}

/** 保持 Web 进程不变，另开 CLI 装配和 SQLite 连接，续写同一条 Trace。 */
async function appendCliSegment(rid: string) {
  const history = service.host.history;
  const header = history.traceLines(rid)[0] as TraceHeader;
  const trace = new FileTraceSink(() => history.traceFileFor(rid),
    () => ({ ...header, entry: "cli", startedAt: new Date().toISOString() }));
  const cli = compose({
    workspaceRoot, dbPath: workspaceStorage(workspaceRoot).dbPath, trace,
    preparedEndpoint: loopbackModelCatalog(temp.root, "bailian", {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }).get("bailian"),
    tools: DEFAULT_TOOLS.filter((tool) => tool.definition.name === "write_file"),
    approvalDecider: async () => ({ approved: false }), modelPortOverride: new ScriptedModelPort([]),
  });
  try {
    const id = asId<RunId>(rid);
    const gen = cli.runtime.resume(id);
    let result = await gen.next();
    cli.runtime.cancel(id, "返回 Web 继续");
    while (!result.done) result = await gen.next();
    trace.finish({ ...result.value, finishedAt: new Date().toISOString() });
  } finally {
    cli.db.close();
  }
}

async function verifyTabConflicts(id: string) {
  await service.close();
  service = await boot();
  const mode = (expectedApprovalMode: string, mode: string) =>
    http("/approval-mode", { activeWorkspaceId, expectedApprovalMode, mode });
  const before = await state();
  const old = { activeWorkspaceId, expectedApprovalMode: before.service.approvalModeId };
  const turns = model.turnsConsumed;
  const changed = await mode("CONFIRM", "AUTO");
  const stale = await http("/runs", { ...old, task: "旧标签页的请求" });
  const staleToggle = await mode("CONFIRM", "DEFAULT");
  const invalid = await mode("AUTOO", "DEFAULT");
  const after = await state();
  fact("切换 / 过期提交 / 过期改档 / 错误枚举", [changed.status, stale.status, staleToggle.status, invalid.status]);
  // 注入 E1：删掉 checkCommand 的 host().checkApprovalMode(expected)。
  verdict(changed.status === 200 && stale.status === 409 && staleToggle.status === 409 &&
    invalid.status === 400 && after.service.approvalModeId === "AUTO" &&
    after.conversations.length === before.conversations.length && model.turnsConsumed === turns,
  "E1 跨标签页变更审批方式后，过期提交不启动任务、不改档，非法期望值另报参数错误");

  await service.close();
  const fixture = new ScriptedModelPort([write("原审批"), write("再次审批"), { toolCalls: [], text: "结束" }]);
  service = await boot(fixture);
  const run = await http<{ runId: string }>("/runs", { ...old, conversationId: id, task: "追加一次确认" });
  const rid = run.data.runId;
  const first = (await waitForRun(rid, true)).pending[0];
  const answerPath = "/pending/" + first?.pendingId;
  const decide = { kind: "APPROVAL", approved: true, alwaysForRun: true };
  await mode("CONFIRM", "AUTO");
  const staleApproval = await http(answerPath, { ...old, ...decide, runId: rid });
  const wrong = await http(answerPath, { ...decide, runId: id, expectedApprovalMode: "AUTO" });
  const pending = await state();
  fact("过期审批 / 错误执行 / 卡片仍在", [staleApproval.status, wrong.status, pending.pending.length]);
  // 注入 E2：删掉 /pending 的 checkCommand(body)，过期的批准将消耗卡片并提权。
  verdict(run.status === 200 && rid !== id && staleApproval.status === 409 && wrong.status === 409 &&
    !!first && pending.pending[0]?.pendingId === first.pendingId && !service.host.isRunElevated(rid),
  "E2 过期审批或执行身份不符时，原卡片仍可处理，未留下逐次免审批授权");

  const path = "/runs/" + rid;
  await http(path + "/cancel", {});
  const cancelled = await waitForRun(rid);
  const staleResume = await http(path + "/resume", old);
  const ignored = await waitForRun(rid, true);
  fact("过期恢复 / 状态 / 模型请求数", [staleResume.status, ignored.status, fixture.turnsConsumed]);
  // 注入 E3：删掉 /resume 的 checkCommand(body)。
  verdict(cancelled.status === "CANCELLED" && staleResume.status === 409 && ignored.status === "CANCELLED" &&
    !ignored.liveInThisProcess && fixture.turnsConsumed === 1,
  "E3 过期恢复保持原取消状态，不触发后续调用");

  const resuming = service.host.resumeRun(rid);
  service.host.cancel(rid);
  const rejected = await resuming.then(() => false, (e) => e.message.includes("已取消恢复"));
  const stopped = await waitForRun(rid, true);
  // W01 将 cancel 中的 foreground.aborter.abort() 去掉，首个 await 期间的取消便无效。
  verdict(rejected && !stopped.liveInThisProcess && stopped.status === "CANCELLED" &&
    stopped.cursor === cancelled.cursor && fixture.turnsConsumed === 1 && !stopped.serviceError,
    "W01 恢复预检期间取消，无额外事件、执行错误或模型请求");
  await mode("AUTO", "CONFIRM");
  await patch(id, { archived: true });
  const archived = await http(path + "/resume", {});
  const visibility = (await state()).conversations.find((c) => c.id === id);
  await patch(id, { archived: false });
  const unarchived = await waitForRun(rid);
  // R2-07 在 resumeRun 的 catch 中给旧记录设置 error，会污染已取消归档的详情。
  verdict(archived.status === 409 && !unarchived.serviceError && !unarchived.liveInThisProcess &&
    unarchived.cursor === stopped.cursor, "R2-07 归档拦截只拒绝本次请求，原记录不带服务错误");
  await appendCliSegment(rid);
  const middle = service.host.history.eventsFor(rid, stopped.cursor);
  const accepted = await http(path + "/resume", old);
  const resumed = await waitForRun(rid, true);
  const replayed: number[] = [];
  service.host.subscribe(rid, stopped.cursor, (event) => replayed.push(event.sequence))();
  fact("CLI 续段 / Web 再恢复时回放", [middle.length, replayed.length]);
  // R2-02 将 beginSegment 的 events 初值换成 this.runs.get(runId)?.events ?? []，中间段从快路径消失。
  verdict(resumed.liveInThisProcess && middle.some((e) => e.type === "ResumeStarted") &&
    replayed.length > middle.length && middle.every((e, i) => replayed[i] === e.sequence) &&
    new Set(replayed).size === replayed.length, "R2-02 Web → CLI → Web 仍在执行时，旧游标回放包含完整中间段且无重号");
  const replay = await http(answerPath, decide);
  const second = resumed.pending[0];
  let failedListener = 0;
  let traced = false;
  const unsubscribe = service.host.subscribe(rid, resumed.cursor, (event) => {
    failedListener++;
    traced = service.host.history.traceLines(rid).some((line) =>
      (line as { sequence?: number }).sequence === event.sequence);
    throw new Error("模拟订阅断开");
  });
  await approve(second?.pendingId);
  const final = await waitForRun(rid);
  unsubscribe();
  // W02 将 Trace 写入挪到扇出后，监听回调看不到已提交事件。
  verdict(failedListener === 1 && traced && final.status === "COMPLETED",
    "W02 先写轨迹再通知订阅者，失败的监听器立即移除且不影响结算");
  fact("已归档恢复 / 取消归档后恢复 / 重放旧卡", [archived.status, accepted.status, replay.status]);
  // 注入 E4：删掉 RunHost.resumeRun 的 requireOpen。这里刻意用一条追问，执行 id 不等于对话 id。
  verdict(archived.status === 409 && visibility?.archived === true && visibility.status === "CANCELLED" &&
    accepted.status === 200 && replay.status === 409 && second?.runId === rid && second.pendingId !== first?.pendingId &&
    !service.host.isRunElevated(rid) && final.status === "COMPLETED",
  "E4 归档对话必须先取消归档，恢复后旧卡片不能批准新操作");
}

/** 模拟 CLI 显式共用数据库。连 Trace 与审计目录也指向原项目，避免“恰好没有文件”的假绿。 */
async function verifySharedStorage(runId: string) {
  const detail = await waitForRun(runId);
  const invocation = detail.turns[0]!.modelCalls[0]!.invocationId;
  const artifact = detail.artifacts[0]!;
  const path = "/api/runs/" + runId;
  const reads = [path, path + "/events", path + "/trace", path + "/model-invocations/" + invocation,
    "/api/artifact?" + new URLSearchParams({ runId, artifactId: artifact.artifactId })];
  async function statuses() {
    return Promise.all(reads.map(async (url) => {
      const res = await fetch(new URL(url, service.url), {
        headers: { Authorization: "Bearer " + service.token },
        signal: AbortSignal.timeout(5_000),
      });
      // SSE 不会主动结束；这里需要验证在发送流的响应头之前就已校验工作区。
      await res.body?.cancel();
      return res.status;
    }));
  }
  const own = await statuses();
  await service.close();
  const other = join(temp.root, "B");
  // 即使另一个目录有同名文件，也不能根据旧登记读取当前项目的内容。
  writeFileSync(join(other, artifact.path!), "另一项目独立内容");
  service = await boot(model, other);
  const foreign = await statuses();
  const command = { activeWorkspaceId: (await state()).activeWorkspaceId, expectedApprovalMode: "CONFIRM" };
  const actions = await Promise.all(["resume", "cancel", "interject", "budget"].map(async (suffix) =>
    (await http("/runs/" + runId + "/" + suffix, {
      ...command,
      ...(suffix === "interject" ? { text: "这句不能进旧任务" } : {}),
      ...(suffix === "budget" ? { decision: "STOP", checkpointId: "budget_foreign" } : {}),
    })).status));
  fact("详情 / 订阅 / Trace / 审计 / 预览，本项目", own);
  fact("同库异目录，同样的五个查询", foreign);
  fact("同库异目录，恢复 / 取消 / 插话 / 预算", actions);
  // 注入 F1：去掉单条 Run 的 workspaceId 比较，ID 仍在库中，五个查询都会泄漏。
  verdict(own.every((code) => code === 200) && [...foreign, ...actions].every((code) => code === 404),
    "F1 同一执行只在原项目可见，同库异项目的单条查询、订阅与命令均按不存在处理");
}

/** 停止时保留的是可定位的调查记录。重启后追问时仅在模型主动读取后返回工具原文。 */
async function verifyFailedFollowUp() {
  await service.close();
  const catalog = loopbackModelCatalog(temp.root, "bailian", {
    bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
  }, { textOnly: true });
  const endpoint = catalog.get("bailian");
  endpoint.contextPolicy = {
    ...endpoint.contextPolicy, softInputLimitTokens: 1, compactTargetTokens: 1, inlineToolResultLimitTokens: 1_000,
  };
  const local = (modelPortOverride: ScriptedModelPort) => startService({
    workspaceRoot, endpoint: "bailian", modelCatalog: catalog, approvalMode: "DEFAULT",
    composeOverrides: {
      modelPortOverride,
      tools: DEFAULT_TOOLS.filter((t) => ["now", "stat", "read_file", "read_resource", "declare_unmet"].includes(t.definition.name)),
    },
  });
  const path = "旧调用参数.txt";
  const note = "第一段仅确认了样本时间，仍需核实范围。";
  const secret = "工具原文仅按需恢复";
  const scratch = "不应继承的推理";
  writeFileSync(join(workspaceRoot, path), (secret + "\n").repeat(800));
  service = await local(new ScriptedModelPort([
    { text: note, toolCalls: [{ toolCallId: "start", name: "now", input: {} }] },
    { toolCalls: [{ toolCallId: "check", name: "stat", input: { path } }] },
    { reasoning: scratch, toolCalls: [{ toolCallId: "read", name: "read_file", input: { path } }] },
    { toolCalls: [], throwError: { status: 400, message: "context too long" } },
  ]));
  activeWorkspaceId = (await state()).activeWorkspaceId;
  const run = (await submit("核对现场样本")).data;
  const stopped = await waitForRun(run.runId);
  const entries = await service.host.history.transcriptEntries(run.runId);
  const index = entries.findLast((e) => e.compactSummary?.recoveryIndexRefs?.length)?.compactSummary?.recoveryIndexRefs?.[0];
  const stopIndex = readRunFacts(entries)?.contextStopIndexRef;
  const result = entries.findLast((e) => e.message?.origin === "TOOL")?.message?.content[0];
  const ref = result?.type === "tool_result" && result.resourceRefs?.[0]?.ref;
  if (!ref || !index) throw new Error("失败样本缺少外置回执或压缩索引");
  fact("终态 / 回执 / 索引", [stopped.status, ref, index]);
  await service.close();
  // 移走临时项目的诊断副本。若 SQLite 未与终态一起提交交接，重启后便无从取回。
  renameSync(join(workspaceStorage(workspaceRoot).traceDir, run.runId + ".jsonl"), join(temp.root, "held.jsonl"));
  const next = new ScriptedModelPort([
    { toolCalls: [{ toolCallId: "recover", name: "read_resource", input: { ref, limit: 1 } }] },
    { text: "已复核", toolCalls: [] },
  ]);
  service = await local(next);
  activeWorkspaceId = (await state()).activeWorkspaceId;
  const reopened = await waitForRun(run.runId);
  const follow = (await submit("继续核对", run.conversationId)).data;
  const reply = await waitForRun(follow.runId);
  const prior = reply.history?.at(-1);
  const firstRequest = JSON.stringify(next.requestBodies[0]);
  fact("实际继承的正文 / 进展", [prior?.reply, prior?.progress]);
  // 注入 G1：Conversations.excerpt 只向 lastVisibleNote 传最后一个 MODEL，丢失先前正文。
  verdict(stopped.status === "FAILED" && stopped.outcome?.kind === "CONTEXT_EXHAUSTED" &&
    stopped.outcome.summary?.includes("3 项操作无需单独验证") === true &&
    follow.runId !== run.runId && prior?.runId === run.runId && prior.reply === note &&
    firstRequest.includes(note) && reply.turns[0]?.frame?.hasExternalUntrusted === true,
  "G1 失败后的新执行继承最后一份非空阶段正文，标记为不可信历史，交接区分跳过验证与失败");
  // 注入 G2：Conversations.excerpt 只向 contextProgress 传原始消息，不附加恢复索引。
  verdict(!!stopIndex && firstRequest.includes(stopIndex) &&
    prior?.progress?.includes("3 对工具调用与回执") === true &&
    [ref, index, "第 3 轮 read_file", "仍需核实"].every((s) => firstRequest.includes(s)) &&
    ![path, secret, scratch].some((s) => firstRequest.includes(s)) &&
    JSON.stringify(next.requestBodies[1]).includes(secret),
  "G2 配对记录和恢复索引在压缩、失败、重启后仍可用。旧命令和推理不传，回执正文仅在主动读取后返回");
  const handoff = reopened.outcome?.summary ?? "";
  fact("无 Trace 时从已保存的停止记录读取的交接", handoff);
  // 注入 G3：run-loop.finish 保存上下文停止事实时去掉 finalOutcome 字段。
  verdict(reopened.status === "FAILED" && reopened.outcome?.kind === "CONTEXT_EXHAUSTED" &&
    handoff === stopped.outcome?.summary && [note, ref, index].every((s) => handoff.includes(s)) &&
    ![path, secret, scratch].some((s) => handoff.includes(s)),
  "G3 上下文停止交接随失败终态保存，重启无 Trace 仍可查到阶段正文和证据引用");

  // G4 删除 excerpt 中的 outcomeKind，状态仍是 FAILED，追问会丢失真实原因。
  verdict(prior?.status === "FAILED" && prior.outcomeKind === "CONTEXT_EXHAUSTED" &&
    firstRequest.includes("CONTEXT_EXHAUSTED"), "G4 失败状态和具体结算原因分别带入追问");
  await service.close();
  const partial = new ScriptedModelPort([
    { toolCalls: ["第一项" + "甲".repeat(200), "第二项", "第三项", "第四项"].map((requirement, i) => ({
      name: "declare_unmet", toolCallId: "gap" + i, input: { requirement, status: "NOT_DONE", why: "缺少附件" },
    })) },
    { toolCalls: [], text: "我已全部完成。" },
    { toolCalls: [], text: "收到" },
  ]);
  service = await local(partial);
  const attempt = (await submit("核对四项材料")).data;
  const settled = await waitForRun(attempt.runId);
  const current = await waitForRun((await submit("上轮都做完了吗？", attempt.conversationId)).data.runId);
  const excerpt = current.history?.[0];
  const request = JSON.stringify(partial.requestBodies.at(-1));
  fact("运行状态 / 结算 / 缺口长度", [excerpt?.status, excerpt?.outcomeKind, excerpt?.incompleteItems?.map((s) => s.length)]);
  // G5 把 gaps.slice(0, 3) 改为 gaps，第四条会进入追问。
  verdict(settled.outcome?.incompleteItems.length === 4 && excerpt?.status === "COMPLETED" &&
    excerpt.outcomeKind === "COMPLETED_WITH_LIMITS" && excerpt.reply === "我已全部完成。" &&
    excerpt.truncated && excerpt.incompleteItems?.length === 3 && excerpt.incompleteItems[0]?.length === 160 &&
    request.includes("COMPLETED_WITH_LIMITS") && request.includes("第三项") && !request.includes("第四项"),
  "G5 正常收尾仍带入有界缺口，区分模型自述与结算，逐项和总条数均有截断标记");
}

await runVerify(async () => {
  banner("Web 对话", "追问能否带入正确的历史，同时保留每次执行独立的权限与结算？");
  service = await boot();
  activeWorkspaceId = (await state()).activeWorkspaceId;
  section("A. 一条任务两次执行，中间穿插一条无关对话");
  const first = (await submit(firstTask)).data;
  const pending = (await waitForRun(first.runId, true)).pending[0];
  const busy = await submit("不应并行启动");
  const queued = await http("/runs/" + first.runId + "/interject", { text: supplement });
  await approve(pending?.pendingId, true);
  const done = await waitForRun(first.runId);
  const late = await http("/runs/" + first.runId + "/interject", { text: "已结束" });
  fact("占用 / 插话 / 结束后插话", [busy.status, queued.status, late.status].join(" / "));
  // 注入 A1：RunHost.interject 的冲突异常改为 return，结束后也会返回 200。
  verdict(busy.status === 409 && queued.status === 200 && late.status === 409 &&
    done.timeline.some((m) => m.kind === "USER_MESSAGE" && m.origin === "INTERJECTION" && m.text.includes(supplement)),
  "A1 只接受当前执行的插话，另一条任务不能并发启动");

  const independent = (await submit(unrelated)).data;
  await waitForRun(independent.runId);
  const follow = (await submit(followTask, first.conversationId)).data;
  const approval = (await waitForRun(follow.runId, true)).pending[0];
  await approve(approval?.pendingId);
  const detail = await waitForRun(follow.runId);
  const request = JSON.stringify(model.requestBodies[3]);
  const source = detail.history?.[0];
  fact("首条执行 → 追问", first.runId + " → " + follow.runId);
  fact("追问实际使用的历史", JSON.stringify(source));
  // 注入 A2：run-loop.ts 将传给 compileFrame 的 history 改为 undefined。
  verdict(first.runId !== follow.runId && follow.conversationId === first.conversationId &&
    detail.task === followTask && detail.history?.length === 1 && source?.runId === first.runId &&
    detail.turns[0]?.frame?.hasExternalUntrusted === true &&
    done.turns[0]?.frame?.hasExternalUntrusted === false &&
    detail.turns[0].frame.totalTokens > done.turns[0].frame.totalTokens + 30 &&
    source.reply === firstAnswer && source.artifacts.includes("draft.md") &&
    [firstTask, firstAnswer, supplement, "draft.md", followTask].every((word) => request.includes(word)) &&
    !request.includes("工具参数仅本次可见") && !request.includes(unrelated) &&
    !JSON.stringify(model.requestBodies[2]).includes(firstAnswer) &&
    detail.timeline.some((m) => m.kind === "USER_MESSAGE" && m.origin === "TASK" && m.text === followTask),
  "A2 新执行包含同一对话的用户、插话、回复和产物引用，原文保持独立，未携带无关对话和旧工具参数");
  fact("首轮单次提权 / 追问仍待审批", service.host.isRunElevated(first.runId) + " / " + approval?.runId);
  // 注入 A3：RunHost 将 isElevated(runId) 改为任一 Run 提权即放行。
  verdict(!!pending && !service.host.isRunElevated(first.runId) &&
    approval?.runId === follow.runId && approval.kind === "APPROVAL" &&
    !service.host.isRunElevated(follow.runId) && detail.status === "COMPLETED",
  "A3 上次执行批准的本次免打扰不延续到追问");

  const artifactId = detail.artifacts[0]?.artifactId ?? "";
  const preview = (runId: string, artifactId: string) =>
    http<{ content: string }>("/artifact?" + new URLSearchParams({ runId, artifactId }));
  const correct = await preview(follow.runId, artifactId);
  const otherRun = await preview(first.runId, artifactId);
  const path = await preview(follow.runId, "../" + artifactId);
  fact("中文产物 / 其他执行 / 路径", [correct.status, otherRun.status, path.status]);
  // 注入 A4：server.ts 将 artifactId 校验恢复成仅接受 ASCII 的 isSafeId。
  verdict(artifactId.includes(summary) && correct.status === 200 && correct.data.content === "工具参数仅本次可见" &&
    otherRun.status === 404 && path.status === 400,
  "A4 中文产物可按登记编号预览，拒绝其他执行和路径参数");

  section("B. 重启后仍能找到归档对话和旧执行");
  const id = first.conversationId;
  const projectRoot = join(temp.root, "资料文件夹");
  await http("/preferences", { theme: "dark", projectRoot }, "PUT");
  const invalidRoot = await http("/preferences", { theme: "light", projectRoot: "./private" }, "PUT");
  const edits = service.host.conversations;
  await Promise.all([edits.patch(id, { title: "待归档简报" }), edits.patch(id, { archived: true })]);
  const merged = (await state()).conversations.find((c) => c.id === id);
  // W05 去掉 patch 对最新 edits 的合并，归档会覆盖同一轮的改名。
  verdict(merged?.title === "待归档简报" && merged.archived, "W05 并发改名和归档均生效");
  const changed = await patch(id, { title: "春季简报", archived: true });
  await service.close();
  await seedOlderCases(first.runId);
  service = await boot();
  const afterRestart = await state();
  fact("重启后的工作台偏好", JSON.stringify(afterRestart.preferences));
  // 注入：删去 WorkspaceRegistry.savePreferences 的 save，当前进程会正确，重启会丢失主题和目录。
  verdict(invalidRoot.status === 400 && afterRestart.preferences.theme === "dark" &&
    afterRestart.preferences.projectRoot === projectRoot,
  "项目目录和主题跨端口重启后保持，拒绝相对路径覆盖偏好");
  const item = afterRestart.conversations.find((c) => c.id === id);
  const reopened = await waitForRun(follow.runId);
  const archived = await submit("归档中不能追问", id);
  fact("执行窗口 / 所有对话 / 归档追问", [afterRestart.runs.length, afterRestart.conversations.length, archived.status]);
  // 注入 B1：Conversations 构造时跳过读取 edits 文件。
  verdict(changed.status === 200 && item?.archived === true && item.title === "春季简报" &&
    item.runIds.join() === [first.runId, follow.runId].join() && archived.status === 409 &&
    reopened.history?.[0]?.reply === firstAnswer &&
    !afterRestart.runs.some((r) => r.runId === first.runId) &&
    afterRestart.conversations.some((c) => c.id === "run_cli0" && c.runIds.length === 1),
  "B1 重启后归档、标题、顺序及旧单条对话完整，超过运行面板的窗口仍可见");
  await patch(id, { archived: false });
  const meeting = await submit("擅自解除预设", "run_meeting");
  const recovery = await submit("绕过未知副作用核实", "run_recovery");
  const foreign = await submit("同库异目录", "run_foreign");
  const invalid = await patch(id, { title: "  " });
  fact("受限 / 待核实 / 同库异目录 / 空标题", [meeting.status, recovery.status, foreign.status, invalid.status]);
  // 注入 B2：删除 Conversations.followUp 中对 item.meeting 的检查。
  verdict(meeting.status === 409 && recovery.status === 409 && foreign.status === 409 && invalid.status === 400 &&
    !afterRestart.conversations.some((c) => c.id === "run_foreign") &&
    afterRestart.conversations.some((c) => c.id === "run_meeting" && c.meeting) &&
    model.turnsConsumed === 5,
  "B2 会后跟进、待核实和同库异目录的任务不能追问，非法请求不触发模型");

  section("C. 项目隔离与历史上限");
  const created = await http<{ workspace: UiWorkspace }>("/workspaces", { path: join(temp.root, "B") });
  const other = created.data.workspace.id;
  const activate = (ws: string) => http("/workspaces/" + ws + "/activate", {});
  await activate(other);
  const stale = await submit("旧标签页提交");
  const wrong = await http("/runs", { task: "跨目录追问", activeWorkspaceId: other, conversationId: id });
  const staleEdit = await patch(id, { title: "错目录改名" });
  const staleMode = await http("/approval-mode", { mode: "AUTO", activeWorkspaceId });
  const otherState = await state();
  fact("旧标签页 / 跨项目 / 过时编辑 / 审批切换", [stale.status, wrong.status, staleEdit.status, staleMode.status]);
  // 注入 C1：server.ts 中 checkCommand 不再比较 activeWorkspaceId。
  verdict(stale.status === 409 && wrong.status === 409 && staleEdit.status === 409 &&
    staleMode.status === 409 && otherState.service.approvalModeId === "CONFIRM" &&
    otherState.activeWorkspaceId === other && otherState.conversations.length === 0,
  "C1 切换项目后拒绝旧标签页和跨项目对话，没有误建任务");
  await activate(activeWorkspaceId);
  let last = detail;
  for (let i = 0; i < 6; i++) {
    const next = await submit("继续" + i + "文".repeat(530), id);
    last = await waitForRun(next.data.runId);
  }
  const history = last.history ?? [];
  const finalRequest = JSON.stringify(model.requestBodies.at(-1));
  fact("最终带入 / 整次省略 / 末条回复字符", [history.length, last.historyOmitted, history.at(-1)?.reply.length]);
  // 注入 C2：把 HISTORY_LIMIT 从 6 改成 7。
  verdict(last.historyOmitted === 1 && history.length === 6 && history[0]?.runId === follow.runId &&
    history.at(-1)?.truncated === true && history.at(-1)?.reply.length === 2048 &&
    history.at(-1)?.user[0]?.length === 512 && !finalRequest.includes(firstAnswer) &&
    finalRequest.includes("三条结论") && finalRequest.includes("回复4"),
  "C2 恢复归档后可追问，按执行次数和文本长度截断，不递归携带旧摘录");
  section("D. 强制压缩、取消、重启恢复后的真实请求");
  await verifyCompiledHistory(id);
  section("E. 多标签页审批与归档任务恢复");
  await verifyTabConflicts(id);
  section("F. 同库不同项目的单条执行访问");
  await verifySharedStorage(first.runId);
  section("G. 有阶段正文、后续只调工具的失败调查");
  await verifyFailedFollowUp();
}, async () => {
  await service?.close();
  temp.cleanup();
});

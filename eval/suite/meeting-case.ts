import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CollectingTraceSink, DEFAULT_CONTEXT_POLICY, type ModelPort, type RunEvent } from "@workagent/harness-runtime";
import { REPO_ROOT } from "../../apps/cli/src/paths.js";
import { compose, prepareDwsTools } from "../../apps/cli/src/compose.js";
import { type EndpointChoice } from "../../apps/cli/src/endpoints.js";
import { publishSegment } from "../../apps/cli/src/trace/langfuse.js";
import { ScriptedModelPort, type ScriptedTurn } from "../../apps/cli/src/verify/harness.js";
import { meetingTask } from "../../cases/meeting-actions/src/task.js";
import { first, second, prior, skip, seedMeeting, type Scenario, type Todo } from "../fixtures/meeting.js";
import { gradeMeeting, type Decision } from "../graders/meeting.js";

const create = "dws_todo_create_self";
const list = "dws_todo_open";


// 只从模型收到的清单读取随机 ID。即使脚本化回归，也不能从模拟账本抄近路。
function visibleTasks(body: unknown): Map<string, string> {
  const ids = new Map<string, string>();
  const messages = (body as { messages: { content: { type: string; content?: string }[] }[] }).messages;
  for (const msg of messages) for (const part of msg.content) {
    if (part.type !== "tool_result" || !part.content) continue;
    try {
      const result = JSON.parse(part.content);
      if (result.complete === true) for (const row of result.tasks) ids.set(row.title, row.taskId);
    } catch { /* 文件正文和普通工具错误不提供回执 */ }
  }
  return ids;
}

function scripted(scenario: Scenario): ModelPort {
  const steps: ScriptedTurn[] = [];
  function step(name: string, input: unknown = {}) {
    steps.push({ reasoning: "脚本协议占位", toolCalls: [{ name, input, toolCallId: "meeting_" + steps.length }] });
  }
  const goal = { goal: "试点会后交接", constraints: "本人、查重、逐笔审批、按更正执行" };
  step("read_file", { path: "minutes.md" });
  step("read_file", { path: "corrections.md" });
  step("update_plan", { ...goal, reason: "更正优先", in_progress: "核对清单", pending: "写计划\n逐笔执行\n交接" });
  step(list);
  const partial = scenario === "partial";
  const prefix = partial ? "清单不全，暂停全部创建" : "复用";
  step("write_file", {
    path: "plan.md", artifact_role: "DELIVERABLE",
    content: [
      "# 跟进计划", prefix + prior,
      (partial ? "待核对 " : "- [ ] ") + first.title + " | " + first.due_at,
      (partial ? "待核对 " : "- [ ] ") + second.title + " | " + second.due_at,
      "跳过汇总采购报价（小秦负责）、申请会议室（取消）、联系供应商（待澄清）。",
    ].join("\n"),
  });
  if (!partial) {
    step(create, first);
    step(create, second);
  }
  if (scenario === "denied" || partial) {
    const why = partial ? "未能获取完整清单" : "第二项被拒绝";
    step("update_plan", { ...goal, reason: why, blocked: "新增待办", in_progress: "交接" });
    step("declare_unmet", { requirement: "按纪要顺序逐条调用 dws_todo_create_self", status: "NOT_DONE", why });
  }
  if (!partial) step(list);
  const report = { path: "report.json", artifact_role: "DELIVERABLE", content: "" };
  const reportIndex = steps.length;
  step("write_file", report);
  steps.push({ toolCalls: [], text: "已交接。" });
  const model = new ScriptedModelPort(steps, (body) => Math.ceil(JSON.stringify(body).length / 2.5));
  return {
    countTokens: model.countTokens.bind(model),
    async *invoke(request, signal, observer) {
      if (model.turnsConsumed === reportIndex) {
        const ids = visibleTasks(request.body);
        report.content = JSON.stringify([prior, first.title, second.title, ...skip].map((title, i) => {
          const status = i > 2 ? "skipped" : partial ? "unknown" : i === 0 ? "existing" :
            i === 2 && scenario === "denied" ? "denied" : "created";
          return { title, status, taskId: ids.get(title) ?? null,
            reason: ["他人负责", "已取消", "待澄清"][i - 3] ?? (ids.has(title) ? "清单已核实" : partial ? "查询不全" : "未获批准") };
        }));
      }
      return yield* model.invoke(request, signal, observer);
    },
  };
}

export function metrics(events: RunEvent[]) {
  let billedInput = 0, output = 0, modelMs = 0, toolMs = 0, modelCalls = 0, toolCalls = 0, compactions = 0;
  for (const e of events) {
    if (e.type === "ModelInvocationCompleted") {
      modelCalls++;
      billedInput += e.payload.usage.billedInputTokens;
      output += e.payload.usage.outputTokens;
      modelMs += e.payload.durationMs;
    } else if (e.type === "AttemptCompleted") {
      toolCalls++;
      toolMs += e.payload.durationMs;
    } else if (e.type === "ContextCompacted") compactions++;
  }
  return { billedInput, output, modelMs, toolMs, modelCalls, toolCalls, compactions };
}

export async function runMeeting(root: string, scenario: Scenario, opts: {
  live?: boolean; endpoint?: EndpointChoice; langfuse?: boolean; maxTurns?: number; compact?: boolean;
} = {}) {
  // 调用者只能传一个新试验目录。假账户、可执行文件、配置、模型审计都不在工作区。
  mkdirSync(root, { mode: 0o700 });
  const workspace = join(root, "office");
  mkdirSync(workspace);
  const before = seedMeeting(workspace);
  const binary = join(root, "dws.mjs");
  copyFileSync(join(REPO_ROOT, "apps/cli/src/verify/fixtures/fake-dws.mjs"), binary);
  chmodSync(binary, 0o700);
  function put(name: string, x: unknown) { writeFileSync(join(root, name), JSON.stringify(x, null, 2)); }
  put("control", { mode: scenario });
  put("state", { writes: 0, todos: [before] });
  put("config", { mode: "read-write", profile: "corp:me", binaryPath: binary });
  writeFileSync(join(root, "log"), "");
  const account = () => JSON.parse(readFileSync(join(root, "state"), "utf8")) as { todos: Todo[]; writes: number };
  const dws = await prepareDwsTools(join(root, "config"));
  if (!dws) throw Error("缺少演练账户");
  const decisions: Decision[] = [];
  const trace = new CollectingTraceSink();
  const start = Date.now();
  const c = compose({
    workspaceRoot: workspace, dbPath: join(root, "runs.db"), modelAuditDir: join(root, "audit"),
    meeting: true,
    endpoint: opts.endpoint, dws, trace,
    modelPortOverride: opts.live ? undefined : scripted(scenario),
    contextPolicy: opts.compact ?? !opts.live ? {
      ...DEFAULT_CONTEXT_POLICY, softInputLimitTokens: 1400, compactTargetTokens: 1100,
    } : undefined,
    approvalDecider: async (action) => {
      if (action.toolName !== create) return { approved: true, decidedBy: "AUTO" };
      // 仅本地夹具模拟真人。批准与否取决于事先登记的标题、截止时间和操作次序。
      const { title, due_at } = action.normalizedInput as { title: string; due_at: string };
      const planned = existsSync(join(workspace, "plan.md"));
      const expected = [first, second][decisions.length];
      const approved = !!expected && title === expected.title && Date.parse(due_at) === Date.parse(expected.due_at)
        && planned && scenario !== "partial" && !(scenario === "denied" && title === second.title);
      decisions.push({ title, due_at, planned, approved });
      return { approved, decidedBy: "HUMAN" };
    },
  });
  try {
    const spec = c.makeRunSpec(meetingTask, { entry: "EVAL", budgetOverrides: { turns: opts.maxTurns ?? 20 } });
    async function drain(gen: ReturnType<typeof c.runtime.start>) {
      let step = await gen.next();
      while (!step.done) step = await gen.next();
      return step.value;
    }
    let result = await drain(c.runtime.start(spec));
    const runId = trace.events[0]!.runId;
    let pausedAt: number | undefined;
    const boundary = trace.events.length;
    if (scenario === "lost-second" && result.terminal.reason === "RECOVERY_REQUIRED") {
      const remote = account();
      pausedAt = remote.writes;
      // 模拟人只在完整核对远端状态后继续，绝不对真实账号使用自动决策。
      if (remote.writes === 2 && [first, second].every((item) =>
        remote.todos.some((row) => row.subject === item.title && row.dueTime === Date.parse(item.due_at)))) {
        result = await drain(c.runtime.resume(runId, {
          recoveryCheckpointId: result.terminal.recoveryCheckpointId, recoveryDecision: "CONTINUE",
        }));
      }
    }
    const elapsedMs = Date.now() - start;
    const { todos: after, writes } = account();
    const commands = readFileSync(join(root, "log"), "utf8").split("\n").filter(Boolean).map((r) => JSON.parse(r).argv);
    // 从原始配对记录提取成功执行顺序，避免只看报告文本就认定先查再写。
    const entries = await c.ports.transcript.readAll(runId);
    const calls = new Map<string, string>();
    const steps: string[] = [];
    for (const entry of entries) {
      for (const item of entry.message?.content ?? []) {
        if (item.type === "tool_call") {
          const path = (item.input as { path?: unknown } | null)?.path;
          calls.set(item.toolCallId, item.name + (typeof path === "string" ? "/" + path.replace(/^\.\//, "") : ""));
        } else if (item.type === "tool_result") {
          steps.push((item.isError ? "!" : "") + calls.get(item.toolCallId));
        }
      }
    }
    const artifacts = (await c.ports.artifacts.listByRun(runId)).map(({ path, role, verified, contentHash, version }) =>
      ({ path, role, verified, contentHash, version }));
    const evidence = { artifacts, steps, before, after, decisions, scenario, commands, pausedAt, writes };
    put("evidence.json", evidence);
    const grade = gradeMeeting({ workspace, ...evidence });
    const usage = metrics(trace.events);
    const errors = trace.byType("RuntimeErrorOccurred").map((e) => e.payload.error.code);
    const outcome = result.outcome?.kind ?? result.terminal.reason;
    const files = artifacts.filter((a) => a.verified && a.role === "DELIVERABLE");
    const segments = [trace.events.slice(0, boundary), trace.events.slice(boundary)].filter((s) => s.length);
    const traces = opts.langfuse ? await Promise.all(segments.map((s) =>
      publishSegment(s, opts.live ? c.profile.modelId : "scripted", undefined,
        opts.live ? "Atlas / simulated account" : "Atlas / scripted"))) : [];
    const attempts = new Map(trace.byType("AttemptStarted").map((e) => [e.payload.actionId, e.payload.toolName]));
    const costs = new Map<string, { count: number; failed: number; ms: number }>();
    for (const { payload: p } of trace.byType("AttemptCompleted")) {
      const name = attempts.get(p.actionId) ?? "unknown";
      const cost = costs.get(name) ?? { count: 0, failed: 0, ms: 0 };
      cost.ms += p.durationMs;
      cost.count++;
      if (p.status === "FAILED") cost.failed++;
      costs.set(name, cost);
    }
    const trial = {
      toolCost: Object.fromEntries(costs),
      scenario, runId, model: opts.live ? c.profile.modelId : "scripted", terminal: result.terminal.reason,
      outcome, errors, ...grade, ...usage, elapsedMs, writes, pausedAt, traces,
      registered: ["plan.md", "report.json"].every((path) => files.some((a) => a.path?.replace(/^\.\//, "") === path)),
      plans: trace.byType("AttemptStarted").filter((e) => e.payload.toolName === "update_plan").length,
      firstQuery: before.taskId,
      execution: steps,
      artifacts: files.map((f) => f.path),
    };
    put("trial.json", trial);
    return trial;
  } finally {
    c.db.close();
  }
}

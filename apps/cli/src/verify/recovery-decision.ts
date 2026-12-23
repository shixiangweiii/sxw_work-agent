/** 同一个 Run 连续两次外部结果不明。模型、写入端口均为假，SQLite、CLI 子进程和 HTTP 走实际入口。 */
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  CollectingTraceSink, makeError, readRunFacts,
  type RunEvent, type RunId, type StartResult,
} from "@workagent/harness-runtime";
import type { UiRunDetail } from "../../../web-api.js";
import { startService, type RunningService } from "../../../workagent-service/src/server.js";
import { compose, DEFAULT_TOOLS } from "../compose.js";
import { REPO_ROOT, workspaceStorage } from "../paths.js";
import { webCommand } from "./fixtures/web-command.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const temp = tempWorkspace();
const urls = { bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1" };
const tools = structuredClone(DEFAULT_TOOLS.filter((tool) => ["write_file", "list_dir"].includes(tool.definition.name)));
tools.find((t) => t.definition.name === "write_file")!.definition.pauseOnUncertainEffect = true;
const uncertain = (toolCallId: string) => ({
  toolCalls: [{ name: "write_file", toolCallId, input: { path: toolCallId + ".txt", content: "模拟外部写入" } }],
});
const lookup = { toolCalls: [{ name: "list_dir", toolCallId: "lookup", input: { path: "." } }] };
const note = "LOCAL-REVIEW-ONLY";
const stopNote = "LOCAL-ABORT-ONLY";
const writes: string[] = [];

function open(workspaceRoot: string, script: ScriptedTurn[] = []) {
  mkdirSync(workspaceRoot, { recursive: true });
  const model = new ScriptedModelPort(script);
  const trace = new CollectingTraceSink();
  const c = compose({
    workspaceRoot, tools, trace, modelPortOverride: model,
    preparedEndpoint: loopbackModelCatalog(temp.root, "bailian", urls).get("bailian"),
    approvalDecider: async () => ({ approved: true, decidedBy: "HUMAN" }),
    portOverrides: { tools: { async execute(action) {
      if (action.toolName === "list_dir") return { ok: true, output: "[]", sideEffectState: "NO_EFFECT" };
      writes.push(action.toolCallId);
      return {
        ok: false, output: "", sideEffectState: "UNKNOWN",
        error: makeError({
          code: "LOST_RECEIPT", source: "TOOL_HANDLER", category: "INTERNAL", retryability: "NEVER",
          sideEffectState: "UNKNOWN", safeMessage: "模拟写入回执丢失 " + action.toolCallId,
        }),
      };
    } } },
  });
  return { ...c, trace, model };
}

async function drive(gen: AsyncGenerator<RunEvent, StartResult>) {
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
}

function serve(workspaceRoot: string, drift: boolean) {
  const model = new ScriptedModelPort([]);
  const endpoint = drift ? "deepseek" : "bailian";
  return startService({
    workspaceRoot, endpoint,
    modelCatalog: loopbackModelCatalog(temp.root, endpoint, urls, drift ? { missingKey: "bailian" } : {}),
    composeOverrides: { modelPortOverride: model, tools: drift ? [] : tools },
  }).then((service) => ({ service, model }));
}

async function api(service: RunningService, runId: RunId, path: string, body?: object) {
  const url = "/api/runs/" + runId + path;
  return fetch("http://127.0.0.1:" + service.port + url, {
    method: body ? "POST" : "GET",
    headers: { authorization: "Bearer " + service.token, "content-type": "application/json" },
    body: body && JSON.stringify(webCommand(service, url, body)),
    signal: AbortSignal.timeout(5_000),
  });
}

async function detail(service: RunningService, id: RunId): Promise<UiRunDetail> {
  const response = await api(service, id, "?recentTurns=1");
  if (!response.ok) throw new Error("读取核实记录失败，HTTP " + response.status);
  return await response.json() as UiRunDetail;
}

async function post(service: RunningService, id: RunId, body: object, path = "/resume") {
  const response = await api(service, id, path, body);
  await response.text();
  return response.status;
}

async function pause(workspaceRoot: string, budget: boolean) {
  const c = open(workspaceRoot, [budget ? lookup : uncertain("first")]);
  try {
    const spec = c.makeRunSpec("验证暂停");
    if (budget) {
      spec.budgets.maxTurns = 1;
      spec.budgetPolicy.onExhausted = "ASK_USER";
    }
    const { terminal } = await drive(c.runtime.start(spec));
    const id = c.trace.events[0]!.runId;
    if (budget && terminal.reason === "BUDGET_REQUIRED") return { id, checkpointId: terminal.checkpoint.checkpointId };
    if (!budget && terminal.reason === "RECOVERY_REQUIRED") return { id, checkpointId: terminal.recoveryCheckpointId };
    throw new Error("未生成预期检查点 " + terminal.reason);
  } finally { c.db.close(); }
}

async function repeatedRecovery() {
  section("A. 决策写入故障、授权后中断和过期标签页");
  const root = join(temp.root, "two-checkpoints");
  const { id, checkpointId: first } = await pause(root, false);
  const opts = { recoveryCheckpointId: first, recoveryDecision: "CONTINUE", recoveryNote: note } as const;
  const before = open(root);
  try {
    before.db.exec(`CREATE TEMP TRIGGER reject_decision BEFORE INSERT ON transcript_entries
      WHEN json_extract(NEW.payload_json, '$.meta.metaKind') = 'RECOVERY_DECISION'
      BEGIN SELECT RAISE(ABORT, 'reject-decision'); END`);
    const failed = await drive(before.runtime.resume(id, opts)).catch((e: Error) => e.message);
    before.db.exec("DROP TRIGGER reject_decision");
    const pending = await before.runtime.inspect(id);
    const unresolved = readRunFacts(await before.ports.transcript.readAll(id))?.recoveryItems;
    fact("写入失败后状态、核实点、历史条数", [pending?.status, pending?.recoveryCheckpointId, pending?.recoveryDecisions.length]);
    // A1 将 inspect 的 recoveryCheckpointId 固定为 undefined，待核实点不可见。
    verdict(typeof failed === "string" && failed.includes("reject-decision") && pending?.status === "RECOVERY_REQUIRED" &&
      pending.recoveryCheckpointId === first && !pending.recoveryDecisions.length && !before.model.turnsConsumed &&
      unresolved?.length === 1 && unresolved[0]?.toolCallId === "first",
    "A1 决策写入失败后状态、检查点和待核实项保持原样");
    // 首个事件之后丢弃内存中的所有状态，不依赖 RecoveryResolved 或 Trace 重建。
    for await (const _ of before.runtime.resume(id, opts)) break;
  } finally { before.db.close(); }

  const next = open(root, [uncertain("second")]);
  let second: string;
  try {
    const cold = await next.runtime.inspect(id);
    const resumed = await drive(next.runtime.resume(id));
    if (resumed.terminal.reason !== "RECOVERY_REQUIRED") throw new Error("第二批未触发核实");
    second = resumed.terminal.recoveryCheckpointId;
    const history = cold?.recoveryDecisions;
    const request = JSON.stringify(next.model.requestBodies);
    fact("冷启动后历史决策、新检查点、写入序列", [history?.[0]?.decision, second, writes.join(" → ")]);
    // A2 将 CONTINUE 的 notice 文本改为 resolution.note，下一轮模型请求会带上核实原文。
    verdict(cold?.status === "RUNNING" && !cold.recoveryCheckpointId && history?.length === 1 &&
      history[0]?.recoveryCheckpointId === first && history[0].decision === "CONTINUE" && history[0].note === note &&
      history[0].items[0]?.toolCallId === "first" && !!second && second !== first &&
      writes.join() === "first,second" && next.model.turnsConsumed === 1 && !request.includes(note) &&
      request.includes("用户已核实") && resumed.terminal.recoveryItems[0]?.toolCallId === "second",
    "A2 已授权即使在第一个事件后中断也仅消费一次，原说明不进入模型，第二批使用独立编号");
  } finally { next.db.close(); }

  const same = await serve(root, false);
  try {
    const missing = await post(same.service, id, { recoveryDecision: "ABORT" });
    const stale = await post(same.service, id, opts);
    const abort = await post(same.service, id, { ...opts, recoveryDecision: "ABORT" });
    const current = await detail(same.service, id);
    fact("漏编号、旧继续、旧取消、当前编号", [missing, stale, abort, current.recovery.checkpointId]);
    // A3 去掉 recoveryDecisionFor 中 ID 与 facts.recoveryCheckpointId 的相等校验，旧继续会被接受。
    if (!verdict(missing === 400 && stale === 409 && abort === 409 && !same.model.turnsConsumed &&
      current.status === "RECOVERY_REQUIRED" && current.recovery.checkpointId === second &&
      current.recovery.items[0]?.toolCallId === "second" && current.recovery.decisions.length === 1,
    "A3 过期的继续和取消都不能处理第二批操作，短窗口仍能核实历史与当前操作")) return;
  } finally { await same.service.close(); }

  section("B. 旧端点失效、工具已移除，仅凭本地数据结束");
  const budget = await pause(root, true);
  const changed = await serve(root, true);
  const finish = { recoveryCheckpointId: second, recoveryDecision: "ABORT", recoveryNote: stopNote };
  try {
    const deny = await post(changed.service, id, { ...finish, recoveryDecision: "CONTINUE" });
    const abort = await post(changed.service, id, finish);
    const stop = await post(changed.service, budget.id, { checkpointId: budget.checkpointId, decision: "STOP" }, "/budget");
    fact("Web 漂移后继续、取消、预算结束、模型调用", [deny, abort, stop, changed.model.turnsConsumed]);
    // B1 将 RunHost.resumeRun 的 isLocalStop 分支改为 false，旧端点缺失会阻止两个结束动作。
    verdict(deny >= 400 && abort === 200 && stop === 200 && !changed.model.turnsConsumed,
      "B1 Web 仍拒绝漂移后继续，但允许本地 ABORT 和 STOP");
  } finally { await changed.service.close(); }

  rmSync(workspaceStorage(root).traceDir, { recursive: true, force: true });
  const cold = await serve(root, true);
  try {
    const ended = await detail(cold.service, id);
    const stopped = await detail(cold.service, budget.id);
    const last = ended.recovery.decisions.at(-1);
    const duplicate = await post(cold.service, id, finish);
    fact("移除 Trace 后冷启动", [ended.status, last?.decision, last?.items[0]?.toolCallId, stopped.status, duplicate]);
    // B2 把 abort.note 拼入 outcome.summary，摘要就会包含私有核实说明。
    verdict(ended.status === "CANCELLED" && ended.outcome?.kind === "CANCELLED" && !ended.recovery.checkpointId &&
      ended.recovery.decisions.length === 2 && last?.decision === "ABORT" && last.note === stopNote &&
      last.recoveryCheckpointId === second && last.items[0]?.toolCallId === "second" &&
      ended.outcome.recoveryItems.length === 1 && !JSON.stringify(ended.outcome).includes(stopNote) &&
      stopped.status === "FAILED" && stopped.outcome?.kind === "BUDGET_EXHAUSTED" &&
      stopped.budget.decisions.at(-1)?.decision === "STOP" && duplicate === 409,
    "B2 删除临时 Trace 后仍能读回两次决定和未知项，取消说明只进本地核实记录，重复决策被拒");
  } finally { await cold.service.close(); }
}

async function cliStops() {
  section("C. 真 CLI 子进程面对损坏的工具配置");
  const root = join(temp.root, "cli with spaces");
  const recovery = await pause(root, false);
  const budget = await pause(root, true);
  const bad = join(temp.root, "invalid.json");
  writeFileSync(bad, "{");
  const cli = async (id: RunId, ...args: string[]) => {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--import", "tsx", "apps/cli/src/main.ts", "--workspace", root, "--no-trace", "--resume", id,
        "--mcp-config", bad, "--dws-config", bad, "--endpoint", "deepseek", ...args,
      ], { cwd: REPO_ROOT, env: { PATH: process.env.PATH, HOME: temp.root }, timeout: 30_000 });
      return stdout;
    } catch (error) { return "拒绝 " + (error as { stderr: string }).stderr; }
  };
  const preview = await cli(recovery.id);
  const missing = await cli(recovery.id, "--recovery-decision", "ABORT");
  const abort = await cli(recovery.id, "--recovery-checkpoint", recovery.checkpointId, "--recovery-decision", "ABORT");
  const stop = await cli(budget.id, "--budget-checkpoint", budget.checkpointId, "--budget-decision", "stop");
  const c = open(root);
  try {
    const cancelled = readRunFacts(await c.ports.transcript.readAll(recovery.id));
    const stopped = readRunFacts(await c.ports.transcript.readAll(budget.id));
    const hint = preview.split("\n").find((line) => line.includes("--recovery-decision CONTINUE"));
    fact("CLI 核实提示", hint);
    fact("取消和结束预算的冷启动结算", [cancelled?.finalOutcome?.kind, stopped?.finalOutcome?.kind]);
    // C1 删掉 CLI 提示中的 --recovery-checkpoint，用户无法按提示绑定原操作。
    verdict(!!hint?.includes("--recovery-checkpoint " + recovery.checkpointId) && preview.includes("first") &&
      missing.startsWith("拒绝") && missing.includes("--recovery-checkpoint") && abort.includes("Outcome : CANCELLED") &&
      stop.includes("Outcome : BUDGET_EXHAUSTED") && cancelled?.finalOutcome?.kind === "CANCELLED" &&
      stopped?.finalOutcome?.kind === "BUDGET_EXHAUSTED",
    "C1 CLI 预览携带核实编号，漏传被拒，旧配置失效仍可停止两类暂停");
  } finally { c.db.close(); }
}

await runVerify(async () => {
  banner("人工核实检查点", "决策能否只处理用户核实过的一批操作，并在冷启动后保留决定与未确认事实？");
  await repeatedRecovery();
  await cliStops();
}, temp.cleanup);

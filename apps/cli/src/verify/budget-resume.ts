/** 使用独立目录、SQLite、真实协议适配器和脚本化模型。所有写操作都限定在临时项目内。 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  BudgetDecisionConflict, CollectingTraceSink, DEFAULT_BUDGETS, readRunFacts,
  type BudgetDecision, type ResumeOptions, type RunBudgetPolicy, type RunBudgets, type RunEvent, type RunId, type StartResult,
} from "@workagent/harness-runtime";
import { DEFAULT_EXECUTION, executionPlan } from "../execution-budgets.js";
import { compose, DEFAULT_TOOLS } from "../compose.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";

const worker = process.argv[2] === "--hold" && !!process.send;
const temp = worker ? { root: process.argv[3]!, cleanup() {} } : tempWorkspace();
const sessions = new Set<ReturnType<typeof compose>>();
const policy: RunBudgetPolicy = { mode: "STANDARD", onExhausted: "ASK_USER", defaultExtraTurns: 3, guardFailures: true };
const end = { text: "现有工作已总结", toolCalls: [] };
const write = (id: string) => ({
  toolCalls: [{ name: "write_file", toolCallId: id, input: { path: id + ".txt", content: id, artifact_role: "DELIVERABLE" } }],
});
const list = (id: string, path = ".") => ({ toolCalls: [{ name: "list_dir", toolCallId: id, input: { path } }] });

async function drive(gen: AsyncGenerator<RunEvent, StartResult>) {
  const events: RunEvent[] = [];
  let next = await gen.next();
  while (!next.done) {
    events.push(next.value);
    next = await gen.next();
  }
  return { events, ...next.value };
}

function open(name: string, script: ScriptedTurn[]) {
  const workspaceRoot = join(temp.root, name);
  mkdirSync(workspaceRoot, { recursive: true });
  const model = new ScriptedModelPort(script);
  const trace = new CollectingTraceSink();
  const approvals: string[] = [];
  const c = compose({
    workspaceRoot,
    preparedEndpoint: loopbackModelCatalog(temp.root, "bailian", {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }).get("bailian"),
    tools: DEFAULT_TOOLS.filter((tool) => ["write_file", "list_dir"].includes(tool.definition.name)),
    trace,
    modelPortOverride: model,
    approvalDecider: async (action) => {
      approvals.push(action.toolName);
      return { approved: true };
    },
  });
  sessions.add(c);
  const inspect = async (id: RunId) => (await c.runtime.inspect(id))!;
  async function start(limits: Partial<RunBudgets> = {}, options: Partial<RunBudgetPolicy> = {}) {
    const r = await drive(c.runtime.start({
      ...c.makeRunSpec("预算检查点验收"), budgets: { ...DEFAULT_BUDGETS, maxTurns: 1, ...limits },
      budgetPolicy: { ...policy, ...options },
    }));
    const id = r.events[0]!.runId;
    const snapshot = await inspect(id);
    return { id, ...r, snapshot, checkpointId: snapshot.budget.checkpoint?.checkpointId ?? "" };
  }
  const resume = (id: RunId, budgetDecision?: BudgetDecision) => drive(c.runtime.resume(id, { budgetDecision }));
  const conflict = async (id: RunId, input?: BudgetDecision) => {
    try {
      await resume(id, input);
      return false;
    } catch (error) {
      return error instanceof BudgetDecisionConflict;
    }
  };
  const close = () => { sessions.delete(c); c.db.close(); };
  return { ...c, start, resume, inspect, conflict, model, approvals, trace, workspaceRoot, close };
}

async function checkpoints() {
  section("A. 同一 Run 连续两次暂停，重启、并发授权和旧请求重放");
  const one = open("same", [write("first")]);
  const { id, checkpointId, snapshot, events, outcome, terminal } = await one.start();
  const extend: BudgetDecision = { checkpointId, decision: "EXTEND", increments: { turns: 1 } };
  const bypass = await one.conflict(id);
  fact("检查点 / 轮次 / Run 状态", [checkpointId, snapshot.turnCount, snapshot.status]);
  // 注入 A1：删去 BudgetExtensionRequested 的 emit。
  verdict(!!checkpointId && terminal.reason === "BUDGET_REQUIRED" && !outcome && snapshot.status === "BUDGET_REQUIRED" &&
    events.some((e) => e.type === "BudgetCheckpointSaved") && events.some((e) => e.type === "BudgetExtensionRequested") &&
    !events.some((e) => e.type === "LoopTerminated") && bypass && one.model.turnsConsumed === 1,
  "A1 暂停前工具结果落库，等待期间没有结算，普通恢复不能跳过同意");

  // 让授权记录写入失败，核对状态变更也在相同事务内回滚。
  one.db.exec(`CREATE TRIGGER reject_grant BEFORE INSERT ON transcript_entries
    WHEN json_extract(NEW.payload_json, '$.meta.metaKind') = 'BUDGET_DECISION'
    BEGIN SELECT RAISE(ROLLBACK, 'reject-grant'); END`);
  const failed = await one.resume(id, extend).catch((e: Error) => e.message);
  one.db.exec("DROP TRIGGER reject_grant");
  const rolled = await one.inspect(id);
  fact("故障注入后状态 / 修订号", [rolled.status, rolled.budget.revision]);
  // A2 改回无条件 ROLLBACK 会覆盖触发器已经回滚后的原始错误。
  verdict(typeof failed === "string" && failed.includes("reject-grant") && rolled.status === "BUDGET_REQUIRED" &&
    rolled.budget.checkpoint?.checkpointId === checkpointId && rolled.budget.revision === 0 && one.model.turnsConsumed === 1,
  "A2 授权写入失败时检查点仍在，运行状态与批准记录一起回滚");
  one.close();

  const left = open("same", [write("second")]);
  const right = open("same", [write("second")]);
  const race = await Promise.allSettled([left.resume(id, extend), right.resume(id, extend)]);
  // 先数原始授权行。若发生双写，inspect 会因账本矛盾而拒绝读取，不能因此跳过这个判据。
  const records = (await left.ports.transcript.readAll(id)).filter((e) => e.meta?.metaKind === "BUDGET_DECISION");
  const second = records.length === 1 ? await left.inspect(id) : undefined;
  const replay = second && await left.conflict(id, extend);
  fact("独立连接同时提交 / 授权条数", [race.map((r) => r.status).join(" / "), records.length]);
  // 注入 A3：applyDecision 只检查是否有检查点，不再核对 checkpointId。
  verdict(race.filter((r) => r.status === "fulfilled").length === 1 &&
    race.some((r) => r.status === "rejected" && r.reason instanceof BudgetDecisionConflict) &&
    second?.budget.revision === 1 && second.status === "BUDGET_REQUIRED" && second.turnCount === 2 &&
    left.approvals.length + right.approvals.length === 1 && replay === true && second.budget.checkpoint?.checkpointId !== checkpointId,
  "A3 并发批准仅一次生效，第二个检查点拒绝第一张旧卡，未重做已有写入");
  left.close();
  right.close();
  if (!second?.budget.checkpoint) return;

  const last = open("same", [end]);
  const finish = await last.resume(id, { checkpointId: second.budget.checkpoint!.checkpointId, decision: "EXTEND" });
  const final = await last.inspect(id);
  const original = await last.ports.runs.getRunSpec(id);
  const effective = final.budget.axes.find((a) => a.axis === "turns")?.limit;
  fact("初始 / 有效 / 消耗 / 交付物", [original?.budgets.maxTurns, effective, final.turnCount, finish.outcome?.deliveredArtifactIds.length]);
  // 注入 A4：applyDecision 中默认追加量改为 1。
  verdict(original?.budgets.maxTurns === 1 && effective === 5 && final.budget.revision === 2 &&
    final.turnCount === 3 && final.budgetUsage.modelCalls === 3 && final.budgetUsage.toolCalls === 2 &&
    finish.outcome?.deliveredArtifactIds.length === 2 && finish.events.some((e) => e.type === "BudgetExecutionResumed") &&
    finish.events.every((e) => e.runId === id) && JSON.stringify(last.model.requestBodies).includes("second.txt") &&
    JSON.stringify(last.model.requestBodies).includes("turns 2/5"),
  "A4 沿用冻结参数和已有工作，默认追加按原上限累加，保留执行 ID、消息、累计用量、核验及已交付产物");
}

async function simultaneous() {
  section("B. 整批工具、Token、等待期间总耗时与连续失败");
  const c = open("many", [{ toolCalls: [...write("p").toolCalls, ...write("q").toolCalls] }, end]);
  let clock = Date.now();
  c.ports.clock.now = () => clock;
  const limits = { maxModelCalls: 1, maxToolCalls: 1, maxBilledInputTokens: 50, maxOutputTokens: 10, maxTotalWallClockMs: 10_000 };
  const { id, checkpointId, snapshot } = await c.start(limits);
  clock += 20_000;
  const waited = await c.inspect(id);
  const increments = { turns: 2, toolCalls: 2, modelCalls: 2, billedInputTokens: 500, outputTokens: 100 };
  const blocked = await c.conflict(id, { checkpointId, decision: "EXTEND", increments });
  const summary = await c.conflict(id, { checkpointId, decision: "SUMMARY" });
  const invalid = await c.conflict(id, { checkpointId, decision: "EXTEND", increments: { ...increments, totalWallClockMs: 20_000, toolCalls: 1 } });
  const ok = await c.resume(id, { checkpointId, decision: "EXTEND", increments: { ...increments, totalWallClockMs: 20_000 } });
  clock += 100_000;
  const final = await c.inspect(id);
  fact("触顶轴 / 等待期间新增轴", [snapshot.budget.checkpoint?.blocked.join("、"), waited.budget.checkpoint?.blocked.length]);
  // 注入 B1：budgetSnapshot 把动态 blocked 改成 checkpoint.blocked。
  verdict(snapshot.budget.checkpoint?.blocked.length === 5 && waited.budget.checkpoint?.blocked.includes("totalWallClockMs") === true &&
    waited.budgetUsage.activeWallClockMs === 0 && blocked && summary && invalid && ok.terminal.reason === "COMPLETED" &&
    final.budgetUsage.toolCalls === 2 && final.budgetUsage.billedInputTokens === 200 && final.budgetUsage.outputTokens === 40 &&
    final.budget.axes.find((a) => a.axis === "totalWallClockMs")?.used === 20_000,
  "B1 批次完整落盘，全部触顶轴都须解除，按实际用量重验新限额，终态总耗时停止增长");

  const stop = open("stop", [write("saved"), end]);
  const paused = await stop.start();
  const refused = await stop.resume(paused.id, { checkpointId: paused.checkpointId, decision: "STOP" });
  const state = await stop.inspect(paused.id);
  fact("拒绝追加 / 状态 / 已交付", [refused.outcome?.kind, state.status, refused.outcome?.deliveredArtifactIds.length]);
  // 注入 B2：移除 BudgetExtensionDeclined 事件。
  verdict(refused.events.some((e) => e.type === "BudgetExtensionDeclined") && state.status === "FAILED" &&
    refused.outcome?.kind === "BUDGET_EXHAUSTED" && refused.outcome.deliveredArtifactIds.length === 1 &&
    stop.model.turnsConsumed === 1 && !state.budget.checkpoint && await stop.conflict(paused.id, { checkpointId: paused.checkpointId, decision: "UNLIMITED" }),
  "B2 用户结束后只有已落盘事实参与交接，不调用模型或允许重放");

  const warnings = open("warnings", [write("one"), write("two"), write("three"), end]);
  const warned = await warnings.start({ maxTurns: 2, maxModelCalls: 10, softLimitRatio: 0.1 });
  const resumed = await warnings.resume(warned.id, { checkpointId: warned.checkpointId, decision: "EXTEND", increments: { turns: 2 } });
  const seen = [...warned.events, ...resumed.events].flatMap((e) => e.type === "BudgetSoftLimitReached" ? [e.payload.axis] : []);
  fact("跨段提醒顺序", seen);
  // 注入 B3：run-loop 的 new Set(deps.resumeFrom?.budgetWarnings) 改为空 Set。
  verdict(seen.filter((a) => a === "modelCalls").length === 1 && seen.filter((a) => a === "turns").length === 2,
  "B3 未变更的轴不重复提醒，限额变更后允许再次提醒");

  function truncated() {
    const run = open("retry", [{ toolCalls: [] }, { toolCalls: [] }, { toolCalls: [] }]);
    const invoke = run.model.invoke.bind(run.model);
    run.model.invoke = async function* (request, signal, audit) {
      const result = yield* invoke(request, signal, audit);
      return { ...result, stopReason: "max_tokens" };
    };
    return run;
  }
  const first = truncated();
  const recovering = await first.start({ maxModelCalls: 1 });
  first.close();
  const next = truncated();
  const retried = await next.resume(recovering.id, {
    checkpointId: recovering.checkpointId, decision: "EXTEND", increments: { modelCalls: 5 },
  });
  const usage = (await next.inspect(recovering.id)).budgetUsage;
  fact("同轮重试跨段累计调用 / 轮次 / Token", [usage.modelCalls, usage.turns, usage.outputTokens]);
  // 注入 B4：run-loop 初始化 outputLimitRecoveries 时改为 0。
  verdict(retried.terminal.reason === "CONTEXT_EXHAUSTED" && usage.turns === 0 && usage.modelCalls === 3 &&
    usage.outputTokens === 60 && next.model.turnsConsumed === 2,
  "B4 同一轮的输出重试保留已用次数和计费，追加预算不会重新领取重试次数");
}

async function summaryOnly() {
  section("C. 总结授权只能消费一次");
  const c = open("summary", [write("delivered"), end]);
  const { id, checkpointId } = await c.start({ maxOutputTokens: 95 });
  const result = await c.resume(id, { checkpointId, decision: "SUMMARY" });
  const body = c.model.requestBodies[1] as Record<string, unknown>;
  fact("总结协议字段 / 结算", [Object.keys(body), result.outcome?.kind]);
  // 注入 C1：compile.ts 删除 ContextFrame 上的 summaryOnly 传递。
  verdict(!("tools" in body) && !("tool_choice" in body) && JSON.stringify(body).includes("只授权这一轮文字总结") &&
    body.max_tokens === 75 && c.model.turnsConsumed === 2 &&
    result.outcome?.kind === "COMPLETED_WITH_LIMITS" && result.outcome.summary === end.text &&
    (await c.inspect(id)).budget.summaryOnly,
  "C1 单轮总结的请求不声明工具，不将原任务误判为成功");

  const bad = open("summary-bad", [write("first"), write("forbidden"), end]);
  const pending = await bad.start();
  await bad.resume(pending.id, { checkpointId: pending.checkpointId, decision: "SUMMARY" });
  fact("违规工具请求 / 审批 / 实际写入", [bad.model.turnsConsumed, bad.approvals.length, existsSync(join(bad.workspaceRoot, "forbidden.txt"))]);
  // 注入 C2：run-loop 禁止工具块的 summaryOnly 条件改为 false。
  verdict(bad.model.turnsConsumed === 2 && bad.approvals.length === 1 && !existsSync(join(bad.workspaceRoot, "forbidden.txt")),
  "C2 即使模型仍然返回工具调用，也不会进入执行或审批");

  const lost = open("summary-crash", [write("a"), end]);
  const start = await lost.start();
  const gen = lost.runtime.resume(start.id, { budgetDecision: { checkpointId: start.checkpointId, decision: "SUMMARY" } });
  await gen.next(); // 提交授权后丢弃执行进程，无法从审计轨道证明请求是否发出。
  lost.close();
  const again = open("summary-crash", [end]);
  const retried = await again.resume(start.id).catch(() => undefined);
  fact("总结授权提交后中断 / 重启请求数", [retried?.terminal.reason, again.model.turnsConsumed]);
  // 注入 C3：facade 的 stopped || (budget.summaryOnly && !opts.budgetDecision) 简化为 stopped。
  verdict(again.model.turnsConsumed === 0 && retried?.terminal.reason === "BUDGET_EXHAUSTED",
  "C3 无法证明上个进程是否发出总结请求时，不重复消费一次性授权");
}

async function deliveryClaims() {
  section("认领前复核文件，执行权、撤回登记和终态必须一起生效");
  for (const mode of ["STOP", "ABORT", "SUMMARY"] as const) {
    const name = "withdraw-" + mode;
    const first = open(name, [write("draft"), write("pending")]);
    let id: RunId;
    let options: ResumeOptions = {};
    if (mode === "ABORT") {
      // 第一份文件已交付。第二次写完但尚未核验时断开，离线改动触发人工核实。
      const gen = first.runtime.start(first.makeRunSpec("复核已交付的第一份文件"));
      let attempts = 0;
      let event = await gen.next();
      while (!event.done && !(event.value.type === "AttemptCompleted" && ++attempts === 2)) event = await gen.next();
      if (event.done) throw new Error("未到第二次写入");
      id = event.value.runId;
      writeFileSync(join(first.workspaceRoot, "pending.txt"), "离线改动");
    } else {
      const paused = await first.start();
      id = paused.id;
      const budgetDecision = { checkpointId: paused.checkpointId, decision: mode };
      if (mode === "STOP") options = { budgetDecision };
      else await first.runtime.resume(id, { budgetDecision }).next(); // 授权已提交，访问模型前中断。
    }
    first.close();
    const c = open(name, [end]);
    if (mode === "ABORT") {
      const pending = await c.resume(id);
      if (pending.terminal.reason !== "RECOVERY_REQUIRED") throw new Error("未到核实检查点");
      options = { recoveryDecision: "ABORT", recoveryCheckpointId: pending.terminal.recoveryCheckpointId };
    }
    const artifact = (await c.ports.artifacts.listByRun(id)).find((a) => a.path === "draft.txt")!;
    const registered = async () => (await c.ports.artifacts.get(artifact.artifactId))?.verified;
    const history = () => c.ports.transcript.readAll(id);
    const before = await history();
    const file = join(c.workspaceRoot, "draft.txt");
    writeFileSync(file, "changed");
    const cancel = new AbortController();
    const check = c.ports.deliveryCheck!;
    c.ports.deliveryCheck = async (record) => {
      const ok = await check(record);
      cancel.abort();
      return ok;
    };
    const stopped = await drive(c.runtime.resume(id, { ...options, signal: cancel.signal }));
    c.ports.deliveryCheck = check;
    const retained = await registered() && (await history()).length === before.length;
    fact(mode + " 预检取消后保留原登记和历史", retained);
    // G1 在 prepareDeliveryWithdrawals 发现漂移后立即 markVerified(false)，取消也会污染旧登记。
    verdict(stopped.terminal.reason === "ABORTED_TOOLS" && !!retained, "G1 " + mode + " 认领前取消不撤回登记");
    if (options.budgetDecision) {
      writeFileSync(file, "draft");
      const retry = await c.resume(id, { checkpointId: options.budgetDecision.checkpointId, decision: "EXTEND" });
      // G2 将文件复核的通过条件改成恒假，会让恢复原件后的交付也失效。
      verdict(retry.outcome?.kind === "SUCCESS" && retry.outcome.deliveredArtifactIds.includes(artifact.artifactId) &&
        await registered() === true, "G2 文件恢复后原检查点仍能继续，结算和交付登记一致");
      continue;
    }
    c.db.exec(`CREATE TEMP TRIGGER reject_facts BEFORE INSERT ON transcript_entries
      WHEN json_extract(NEW.payload_json, '$.meta.metaKind') = 'RUN_FACTS'
      BEGIN SELECT RAISE(ABORT, 'reject-facts'); END`);
    const rejected = await drive(c.runtime.resume(id, options)).then(() => false, (e: Error) => e.message.includes("reject-facts"));
    c.db.exec("DROP TRIGGER reject_facts");
    const rolledBack = rejected && await registered() && (await history()).length === before.length;
    const retry = await drive(c.runtime.resume(id, options));
    const latest = readRunFacts(await history())?.artifactChecks?.findLast((f) => f.artifactId === artifact.artifactId);
    fact(mode + " 事务回滚 / 重试后登记及核验", [rolledBack, await registered(), latest?.ok]);
    // G3 删去 SQLite 同事务的 withdraw.run，重试后失效事实与登记不一致。
    verdict(!!rolledBack && latest?.ok === false && await registered() === false &&
      retry.outcome?.deliveredArtifactIds.length === 0 && c.model.turnsConsumed === 0,
    "G3 " + mode + " 结算写入失败一并回滚，重试时同步撤下失效交付");
  }
}

async function clocksAndLongRuns() {
  section("D. 在途时限、长任务与保护条件");
  for (const total of [false, true]) {
    const c = open("timeout-" + total, [end]);
    const original = c.model.invoke.bind(c.model);
    c.model.invoke = async function* (_r, signal) {
      await delay(250, undefined, { signal });
      throw new Error("测试时限未生效");
    };
    const axis = total ? "totalWallClockMs" : "activeWallClockMs";
    const paused = await c.start(total ? { maxTotalWallClockMs: 60 } : { maxActiveWallClockMs: 60 });
    c.model.invoke = original;
    const { id, checkpointId } = paused;
    const finish = await c.resume(id, { checkpointId, decision: "EXTEND", increments: { [axis]: 5_000 } });
    fact("在途时限 / 累计调用", [axis, (await c.inspect(id)).budgetUsage.modelCalls]);
    // 注入 D1：run-loop 的调用异常分支去掉累计 modelCalls。
    verdict(paused.snapshot.budget.checkpoint?.blocked.includes(axis) === true &&
      (await c.inspect(id)).budgetUsage.modelCalls === 2 && finish.terminal.reason === "COMPLETED",
    "D1 " + axis + " 打断在途请求后可追加时长，保留已发生调用");
  }

  const long = open("long", [write("first"), write("later"), end]);
  const paused = await long.start({ maxActiveWallClockMs: 10_000, maxToolCalls: 1 });
  const invoke = long.model.invoke.bind(long.model);
  const signals: AbortSignal[] = [];
  long.model.invoke = async function* (r, signal, audit) {
    signals.push(signal);
    return yield* invoke(r, signal, audit);
  };
  const result = await long.resume(paused.id, { checkpointId: paused.checkpointId, decision: "UNLIMITED" });
  const snapshot = await long.inspect(paused.id);
  fact("改用长任务 / 剩余上限 / 累计轮次", [snapshot.budget.policy.mode, snapshot.budget.axes.filter((a) => a.limit).map((a) => a.axis), snapshot.turnCount]);
  // 注入 D2：从 callSignal 分支移除 UNLIMITED 的纯取消信号。
  verdict(signals.length === 2 && signals[0] === signals[1] && snapshot.turnCount === 3 && snapshot.budgetUsage.toolCalls === 2 &&
    snapshot.budget.axes.every((a) => a.axis === "consecutiveFailures" ? a.limit === 3 : a.limit === undefined) &&
    result.events.some((e) => e.type === "BudgetModeChanged") && long.approvals.length === 2,
  "D2 关闭累计资源上限后保留用量、用户取消信号、逐次工具审批和失败保护");

  const guarded = open("guard", [list("bad", "missing"), end]);
  const failure = await guarded.start({ maxConsecutiveFailures: 1 }, { mode: "UNLIMITED" });
  const unguarded = open("unguarded", [list("bad", "missing"), end]);
  const allowed = await unguarded.start({ maxConsecutiveFailures: 1 }, { mode: "UNLIMITED", guardFailures: false });
  const repeated = open("repeat", [list("one"), list("two"), list("three"), end]);
  const stuck = await repeated.start({}, { mode: "UNLIMITED", guardFailures: false });
  fact("失败保护开 / 关 / 无进展", [failure.terminal.reason, allowed.terminal.reason, stuck.terminal.reason]);
  // 注入 D3：readBudgetAxes 删除 !policy.guardFailures 分支。
  verdict(failure.terminal.reason === "BUDGET_EXHAUSTED" && !failure.snapshot.budget.checkpoint &&
    allowed.snapshot.turnCount === 2 && stuck.terminal.reason === "NO_PROGRESS" && !stuck.snapshot.budget.checkpoint,
  "D3 连续失败保护可独立关闭，无进展保护保持独立，不提供追加额度绕过");

  const count = 32;
  const growing = open("growing", [...Array.from({ length: count }, (_, n) => write("item" + n)), end]);
  const finished = await growing.start({}, { mode: "UNLIMITED" });
  const { stored } = growing.db.prepare(`SELECT SUM(json_array_length(payload_json, '$.meta.facts.verifications')) AS stored
    FROM transcript_entries WHERE run_id=? AND kind='RUN_META'`).get(finished.id) as { stored: number };
  growing.close();
  const loaded = open("growing", []);
  const entries = await loaded.ports.transcript.readAll(finished.id);
  const restored = readRunFacts(entries)!;
  const early = readRunFacts(entries.slice(0, entries.findIndex((e) => e.message?.turn === 2)));
  fact("核验事实落盘 / 重启恢复 / 首轮快照", [stored, restored.verifications.length, early?.verifications.length]);
  // 注入 D4：facts-codec.ts 的 prev 判定改为 false，所有轮都会重写完整数组。
  verdict(stored === count && restored.verifications.length === count && early?.verifications.length === 1 &&
    restored.artifactChecks?.length === count,
  "D4 累积核验按增量落盘，重启可以分别读取过去与最终的累计事实");
}

async function ownership() {
  section("E. 授权落库后，普通崩溃恢复也不能抢占执行权");
  const same = open("same-pid", [write("original")]);
  const current = await same.start();
  const held = same.runtime.resume(current.id, { budgetDecision: { checkpointId: current.checkpointId, decision: "EXTEND" } });
  await held.next();
  const sibling = open("same-pid", [end]);
  const busy = await sibling.conflict(current.id);
  same.close();
  const taken = await sibling.resume(current.id).catch(() => undefined);
  fact("同 PID 活连接被拒 / 关闭后重开", [busy, taken?.terminal.reason]);
  // 注入 E1：WorkspaceDb.close 不释放执行段锁，旧连接关闭后无法恢复。
  verdict(busy && taken?.terminal.reason === "COMPLETED" && sibling.model.turnsConsumed === 1,
    "E1 同进程两个连接也互斥，连接关闭后可以接手");

  const broken = open("exception", [write("prior")]);
  const pending = await broken.start();
  broken.trace.emit = () => { throw new Error("模拟执行段异常"); };
  const thrown = await broken.resume(pending.id, { checkpointId: pending.checkpointId, decision: "EXTEND" }).catch((e: Error) => e.message);
  const retry = open("exception", [end]);
  const unblocked = await retry.resume(pending.id).catch(() => undefined);
  fact("授权后异常 / 新执行段", [thrown, unblocked?.terminal.reason]);
  // 注入 E2：删除 facade 的 await segment?.release(...)，异常后持有者没有释放。
  verdict(thrown === "模拟执行段异常" && unblocked?.terminal.reason === "COMPLETED" && retry.model.turnsConsumed === 1,
    "E2 异常退出后另一连接恢复已批准的预算，不需要重新加额");

  const delayed = open("old-read", [write("first"), end]);
  const first = await delayed.start();
  const other = open("old-read", [write("next")]);
  const submission: BudgetDecision = { checkpointId: first.checkpointId, decision: "EXTEND", increments: { turns: 1 } };
  const acquire = delayed.ports.transcript.beginBudgetSegment.bind(delayed.ports.transcript);
  delayed.ports.transcript.beginBudgetSegment = async (entry) => {
    // 模拟第一个连接读完之后才发生第二次暂停。两次状态完全相同，只有版本能区分。
    await other.resume(first.id, submission);
    return acquire(entry);
  };
  const stale = await delayed.conflict(first.id, submission);
  const grants = (await other.ports.transcript.readAll(first.id)).filter((e) => e.meta?.metaKind === "BUDGET_DECISION");
  fact("过时读取被拒 / 授权条数", [stale, grants.length]);
  // 注入 E3：SqliteTranscriptStore 中把 expected 固定成 null，禁用序号条件。
  verdict(stale && grants.length === 1 && delayed.model.turnsConsumed === 1 && other.model.turnsConsumed === 1,
    "E3 相同状态下的新检查点不接受旧事务，按提交前的末序号原子比较");

  const parent = open("child", [write("before"), end]);
  const paused = await parent.start();
  const child = fork(import.meta.filename, ["--hold", temp.root, paused.id, paused.checkpointId], {
    execArgv: ["--import", "tsx"],
  });
  const exited = once(child, "exit");
  let denied = false;
  try {
    await once(child, "message", { signal: AbortSignal.timeout(15_000) });
    denied = await parent.conflict(paused.id);
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  const recovered = await parent.resume(paused.id).catch(() => undefined);
  fact("另一进程仍在 / 强制退出后恢复", [denied, recovered?.terminal.reason]);
  // 注入 E4：ownerAlive 在文件锁仍被持有时返回 false，运行中也能抢占。
  verdict(denied && recovered?.terminal.reason === "COMPLETED" && parent.model.turnsConsumed === 2 &&
    (await parent.inspect(paused.id)).budget.revision === 1,
  "E4 子进程取得执行权时拒绝普通恢复，真实退出后可以接手且没有重复加额");
}

async function boundaryCrashes() {
  section("F. 首次执行、普通恢复与最后一条回复的落盘边界");
  const fresh = open("initial", [end]);
  const rival = open("initial", [end]);
  let blockedAtCreation = false;
  const create = fresh.ports.runs.createRun.bind(fresh.ports.runs);
  fresh.ports.runs.createRun = async (input) => {
    const segment = await create(input);
    // 创建已提交，但 Facade 还没拿到返回值，第二个入口此时已能看到 RUNNING。
    blockedAtCreation = await rival.conflict(input.runId);
    return segment;
  };
  const first = fresh.runtime.start({ ...fresh.makeRunSpec("初始任务"), budgetPolicy: { ...policy, mode: "UNLIMITED" } });
  const opened = await first.next();
  if (opened.done) throw new Error("未看到首段启动事件");
  const id = opened.value.runId;
  const initial = await rival.ports.transcript.rebuildMessages(id);
  fact("创建提交即互斥 / 首事件前落盘消息数", [blockedAtCreation, initial.length]);
  // 注入 F1：createRun 创建事务不再保存首条任务。
  verdict(blockedAtCreation && rival.model.turnsConsumed === 0 &&
    initial.length === 1 && initial[0]?.origin === "USER" && JSON.stringify(initial).includes("初始任务"),
  "F1 长任务第一段从创建提交就不能抢占，首事件时原始任务也已经持久化");
  fresh.close();
  rival.close();

  const origin = open("ordinary", [end]);
  const unfinished = origin.runtime.start({ ...origin.makeRunSpec("普通恢复"), budgetPolicy: policy });
  let next = await unfinished.next();
  while (!next.done && next.value.type !== "TurnStarted") next = await unfinished.next();
  if (next.done) throw new Error("未能截停首段");
  const ordinaryId = next.value.runId;
  origin.close();
  const primary = open("ordinary", [end]);
  const resumed = primary.runtime.resume(ordinaryId);
  await resumed.next();
  const other = open("ordinary", [end]);
  const denied = await other.conflict(ordinaryId);
  primary.close();
  const recovered = await other.resume(ordinaryId).catch(() => undefined);
  fact("无追加的并发恢复被拒 / 原连接关闭后接手", [denied, recovered?.terminal.reason]);
  // 注入 F2：普通恢复只在已有追加决策时认领执行权。
  verdict(denied && recovered?.terminal.reason === "COMPLETED" && other.model.turnsConsumed === 1,
  "F2 尚未发生追加的普通恢复也必须持有执行权，连接关闭后只继续一次");

  for (const decision of ["EXTEND", "SUMMARY"] as const) {
    const c = open("terminal-" + decision, [write("once"), end]);
    const paused = await c.start();
    const run = c.runtime.resume(paused.id, { budgetDecision: { checkpointId: paused.checkpointId, decision } });
    let event = await run.next();
    while (!event.done && event.value.type !== "LoopTerminated") event = await run.next();
    c.close(); // 正在向消费者交付最后事件，尚未继续驱动生成器。
    const probe = open("terminal-" + decision, [end]);
    const snapshot = await probe.inspect(paused.id);
    const rejected = await probe.resume(paused.id).then(() => false, () => true);
    const messages = await probe.ports.transcript.rebuildMessages(paused.id);
    fact(decision + " 终止事件时状态 / 用量 / 重启调用", [snapshot.status, snapshot.turnCount, snapshot.budgetUsage.outputTokens, probe.model.turnsConsumed]);
    // 注入 F3：最终无工具消息不携带 COMPLETED 迁移，终止事件处进程退出会留下 RUNNING。
    verdict(!event.done && snapshot.status === "COMPLETED" && snapshot.turnCount === 2 &&
      snapshot.budgetUsage.outputTokens === 40 && snapshot.budgetUsage.modelCalls === 2 && rejected &&
      probe.model.turnsConsumed === 0 && messages.filter((m) => JSON.stringify(m).includes(end.text)).length === 1,
    "F3 " + decision + " 终止通知前已提交回复、用量和终态，另一入口不会再次调用模型");
  }
}

if (worker) {
  const c = open("child", [end]);
  const hold = c.runtime.resume(process.argv[4] as RunId, {
    budgetDecision: { checkpointId: process.argv[5]!, decision: "EXTEND" },
  });
  await hold.next();
  process.on("disconnect", () => process.exit(0));
  process.send!("held");
} else await runVerify(async () => {
  banner("预算检查点与长任务", "限额改变后，能否安全延续同一份已核验的工作？");
  const plan = executionPlan(DEFAULT_EXECUTION, {}, { onExhausted: "STOP" });
  const selected = plan.select({}, { onExhausted: "ASK_USER" });
  let rejected = false;
  try { plan.select({}, { onExhausted: "invalid" as "STOP" }); } catch { rejected = true; }
  // V-06 去掉 choice.onExhausted 的运行时检查，非法值会进入冻结配置。
  verdict(rejected && selected.budgetPolicy.onExhausted === "ASK_USER" && plan.select().budgetPolicy.onExhausted === "STOP",
    "V-06 单次预算耗尽策略优先且不改变默认值，非法枚举在创建前拒绝");
  await checkpoints();
  await simultaneous();
  await summaryOnly();
  await deliveryClaims();
  await clocksAndLongRuns();
  await ownership();
  await boundaryCrashes();
}, () => {
  for (const session of sessions) session.db.close();
  temp.cleanup();
});

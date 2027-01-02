/** 真实进程强杀、真实 SQLite 与脚本模型。调用次数和保护条件均从重开的库判断。 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  CollectingTraceSink, findUnpairedToolUses, readRunFacts, type RunId, type RunEvent, type StartResult,
} from "@workagent/harness-runtime";
import { compose } from "../compose.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const end = { toolCalls: [], text: "正常完成" };
const read = (id: string) => ({ name: "read_file", toolCallId: id, input: { path: id + ".txt" } });
const list = (id: string) => ({ name: "list_dir", toolCallId: id, input: { path: "." } });
const write = { name: "write_file", toolCallId: "write", input: { path: "output.txt", content: "禁止写入" } };
const outside = (id: string) => ({ ...write, toolCallId: id, input: { ...write.input, path: "../" + id + ".txt" } });
const note = "改为核对第四列";
const stream = { toolCalls: [], text: "未提交的半句" };
const scripts: Record<string, ScriptedTurn[]> = {
  failed: ["a", "b", "c"].map((id) => ({ toolCalls: [read(id)] })),
  cycle: ["a", "b", "c"].map((id) => ({ toolCalls: [list(id)] })),
  twice: [{ toolCalls: [read("a"), list("b")] }],
  policy: [{ toolCalls: [outside("p1")] }, { toolCalls: [outside("p2")] },
    { toolCalls: [outside("p3"), { name: "edit_file", toolCallId: "p4",
      input: { path: "../p4.txt", old_string: "原文", new_string: "未授权" } }] }],
  denied: [{ toolCalls: [write] }], approved: [{ toolCalls: [write] }],
  answer: [{ toolCalls: [{ name: "ask_user", toolCallId: "q", input: { question: "按哪列？", options: "第三列\n第四列" } }] }],
  stream: [stream], limited: [stream], steer: [stream],
  terminal: [{ toolCalls: [], throwError: { status: 400, message: "请求错误" } }],
};
function open(root: string, steps: ScriptedTurn[], allow = false) {
  const model = new ScriptedModelPort(steps);
  const trace = new CollectingTraceSink();
  const audit = { answered: 0, askedAgain: false };
  const env = compose({
    workspaceRoot: root, trace, modelPortOverride: model,
    approvalDecider: async (action) => {
      audit.askedAgain = !!action.resolvedEffect.humanApproval;
      return { approved: allow, decidedBy: audit.askedAgain ? "AUTO_GRANT" : "HUMAN" };
    },
    question: { async ask() { audit.answered++; return { choice: "第四列", note: "按已核实的口径" }; } },
  });
  const facts = async (id: RunId) => readRunFacts(await env.ports.transcript.readAll(id))!;
  return { ...env, model, trace, facts, audit };
}

async function worker(root: string, key: string, retry: boolean) {
  const env = open(root, scripts[key]!, key === "approved");
  const spec = env.makeRunSpec("恢复对照");
  if (key === "limited") spec.budgets.maxModelCalls = 1;
  const events = retry ? env.runtime.resume((await env.runtime.list())[0]!.runId) : env.runtime.start(spec);
  const target = retry ? "ResumeUnpairedToolUse" : key === "terminal" ? "LoopTerminated"
    : key === "policy" ? "ActionRejected"
    : key === "answer" ? "InteractionCompleted"
    : ["denied", "approved"].includes(key) ? "ApprovalDecided" : ["stream", "limited", "steer"].includes(key)
      ? "ModelStreamDelta" : "ActionBatchPlanned";
  let remaining = retry ? 2 : key === "policy" ? 4 : ["failed", "cycle"].includes(key) ? 3 : 1;
  for await (const e of events) {
    if (e.type !== target || --remaining) continue;
    if (key === "steer" && !env.runtime.interject(e.runId, note)) throw new Error("插话未入队");
    process.kill(process.pid, "SIGKILL");
  }
  throw new Error("没有抵达故障点");
}

async function drive(events: AsyncGenerator<RunEvent, StartResult>) {
  let r = await events.next();
  while (!r.done) r = await events.next();
  return r.value;
}

async function exercise(dir: string, key: string, crash = true) {
  const root = join(dir, key + (crash ? "-killed" : "-control"));
  mkdirSync(root);
  for (let i = 0; crash && i < (key === "twice" || key === "policy" ? 2 : 1); i++) {
    const p = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, "--worker", root, key, String(i)],
      { encoding: "utf8", timeout: 20_000 });
    if (p.signal !== "SIGKILL") throw new Error(key + " 未到达故障点 " + p.stderr);
  }
  const c = open(root, crash ? [end] : [...scripts[key]!, end], true);
  try {
    const previous = (await c.runtime.list())[0];
    const before = previous && await c.facts(previous.runId);
    let terminal: string;
    try {
      terminal = (await drive(previous ? c.runtime.resume(previous.runId) : c.runtime.start(c.makeRunSpec("恢复对照")))).terminal.reason;
    } catch (e) {
      if (key !== "terminal" || !String(e).includes("终态")) throw e;
      terminal = "REFUSED";
    }
    const row = (await c.runtime.list())[0]!;
    const facts = await c.facts(row.runId);
    const entries = await c.ports.transcript.readAll(row.runId);
    const messages = await c.ports.transcript.rebuildMessages(row.runId);
    const body = JSON.stringify(c.model.requestBodies);
    const received = messages.filter((m) => m.interjectionId).length;
    fact(key + (crash ? " 强杀" : " 基线"), [terminal, facts.consecutiveFailures, facts.budgetUsage.modelCalls,
      facts.budgetUsage.unconfirmedModelCalls ?? 0, c.model.turnsConsumed, received]);
    return { before, terminal, audit: c.audit, status: row.status, facts, body, received, entries, calls: c.model.turnsConsumed,
      wrote: existsSync(join(root, "output.txt")), unpaired: findUnpairedToolUses(messages).length };
  } finally { c.db.close(); }
}

if (process.argv[2] === "--worker") {
  await worker(process.argv[3]!, process.argv[4]!, process.argv[5] === "1");
} else {
  const temp = tempWorkspace();
  await runVerify(async () => {
    banner("执行恢复与结算", "强杀后是否保留调用、干预和批次保护，终态事件是否晚于提交？");
    section("结算原因 / 连续失败 / 累计调用 / 用量未知 / 本进程调用 / 已投递插话");
    const base = await exercise(temp.root, "failed", false);
    const failed = await exercise(temp.root, "failed");
    // L1 将恢复配对末项的 progress.settle 改为沿用旧计数。
    verdict(base.terminal === "BUDGET_EXHAUSTED" && failed.terminal === base.terminal &&
      failed.facts.consecutiveFailures === 3 && !failed.calls, "L1 补跑第三次失败仍须停止，不发起第四次模型调用");
    const cycleBase = await exercise(temp.root, "cycle", false);
    const cycle = await exercise(temp.root, "cycle");
    // L2 将 initialProgress 改为读重放前的旧 entries。
    verdict(cycleBase.terminal === "NO_PROGRESS" && cycle.terminal === cycleBase.terminal && !cycle.calls,
      "L2 重放第三次重复观察仍须触发无进展保护");
    const twice = await exercise(temp.root, "twice");
    // L3 不再从部分配对的 meta 读 replayedPart。
    verdict(twice.facts.consecutiveFailures === 1 && !twice.unpaired && twice.facts.budgetUsage.toolCalls === 2,
      "L3 批内补齐后再崩溃，保留前一项失败，只计一次整批");
    const terminal = await exercise(temp.root, "terminal");
    // L4 将失败出口的状态转移改成 RUNNING。
    verdict(terminal.status === "FAILED" && terminal.before?.finalOutcome?.kind === "FAILED" &&
      terminal.terminal === "REFUSED" && !terminal.calls, "L4 收到失败终止事件后立刻强杀，冷启动仍有终态与结算");
    const call = await exercise(temp.root, "stream");
    // L5 删去首个流事件的持久化或不再关联 retryOf。
    verdict(call.before?.modelAttempt?.phase === "STREAMING" && call.facts.modelAttempt?.retryOf === call.before.modelAttempt.invocationId &&
      call.entries.some((e) => (e.meta?.facts as typeof call.facts | undefined)?.modelAttempt?.phase === "INTERRUPTED_UNKNOWN_USAGE") &&
      call.facts.budgetUsage.modelCalls === 2 && call.facts.budgetUsage.unconfirmedModelCalls === 1 &&
      call.facts.budgetUsage.inputTokens === 100 && !call.body.includes(stream.text),
    "L5 保留中断与下一次调用的关系，不猜用量，不把流式残句发给模型");
    const limited = await exercise(temp.root, "limited");
    // L6 在 DISPATCHED 时不扣模型调用次数。
    verdict(limited.terminal === "BUDGET_EXHAUSTED" && !limited.calls, "L6 强杀不会返还已用的最后一次调用额度");
    const steer = await exercise(temp.root, "steer");
    // L7 移除 interrupts.interjections.restore。
    verdict(steer.received === 1 && steer.body.includes(note), "L7 入队后立即崩溃，重启仍能发出一次用户插话");
    const denied = await exercise(temp.root, "denied");
    // L8 将拒批分支的 saveStep(i) 移到 yield approvalEvent 之后。
    verdict(denied.facts.finalOutcome?.kind === "USER_REJECTED" && !denied.wrote &&
      denied.facts.resumeBranchCounts?.SETTLED === 1, "L8 否决事件后强杀，保留拒绝事实，不重新审批或投递");
    const approval = await exercise(temp.root, "approved");
    // L9 取消 reapprove，恢复时会无条件放行。
    verdict(approval.audit.askedAgain && !approval.wrote && approval.facts.resumeBranchCounts?.REAPPROVE === 1,
      "L9 旧批准尚未投递，恢复须重新征得人工决定，不能降为自动批准");
    const answer = await exercise(temp.root, "answer");
    // L10 去掉人机应答的 saveStep 调用。
    verdict(!answer.audit.answered && answer.body.includes("按已核实的口径") &&
      answer.facts.resumeBranchCounts?.SETTLED === 1, "L10 交互完成后强杀，已答复的提问不再重复询问");
    // 第三批末次拒绝事件刚发出即强杀，恢复配对完该批首项后再强杀，末项仍须沿用拒绝事实。
    const control = await exercise(temp.root, "policy", false);
    const policy = await exercise(temp.root, "policy");
    fact("策略拒绝两次强杀 / 已保存分支", [policy.before?.consecutiveFailures, policy.facts.resumeBranchCounts?.SETTLED]);
    // L11 注入：去掉 Policy DENY 的 saveStep，末次拒绝会退化成未知副作用。
    verdict(control.terminal === "BUDGET_EXHAUSTED" && policy.terminal === control.terminal &&
      policy.before?.consecutiveFailures === 2 && policy.facts.consecutiveFailures === 3 && !policy.calls &&
      policy.facts.resumeBranchCounts?.SETTLED === 2 && policy.facts.budgetUsage.toolCalls === 4 &&
      policy.facts.verifications.filter((v) => v.unmetCause === "POLICY_DENIED").length === 4 &&
      !policy.facts.recoveryItems.length && !policy.unpaired,
    "L11 策略拒绝及批中恢复后分别强杀，四项拒绝完整配对，只累计三批，不误报未知副作用");
  }, temp.cleanup);
}

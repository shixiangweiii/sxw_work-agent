/** 真 SQLite、协议适配器、工具与进程中断。模型按请求里的独立任务分流，不预设并发顺序。 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CollectingTraceSink, findOrphanResults, findUnpairedToolUses, readRunFacts,
  type ModelPort, type RunEvent, type RunId, type RunSpec,
} from "@workagent/harness-runtime";
import { compose, prepareSkills } from "../compose.js";
import {
  ScriptedModelPort, banner, estimateFromBody, fact, runVerify, section, tempWorkspace, verdict, type ScriptedTurn,
} from "./harness.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";

interface Body {
  tools: { name: string }[];
  messages: { content: { type: string; text?: string; tool_use_id?: string; content?: string; is_error?: boolean }[] }[];
}
type Decide = (task: string, turn: number, body: Body, signal: AbortSignal) => ScriptedTurn | Promise<ScriptedTurn>;
const call = (toolCallId: string, name: string, input: unknown) => ({ toolCallId, name, input });
const spawn = (id: string, file?: string) => call(id, "agenttool", { action: "spawn", task: "TEST-" + id, ...(file && { file }) });
const answer = (text: string): ScriptedTurn => ({ toolCalls: [], text });
const batch = (...toolCalls: ScriptedTurn["toolCalls"]): ScriptedTurn => ({ toolCalls, reasoning: "思考-" + toolCalls[0]!.toolCallId });
const blocks = (body: Body) => body.messages.flatMap((m) => m.content);
const result = (body: Body, id: string) => blocks(body).find((b) => b.type === "tool_result" && b.tool_use_id === id);
function receipt(body: Body, id: string) {
  const block = result(body, id);
  if (!block || block.is_error) return undefined;
  return JSON.parse(block.content!) as {
    agentId: string; status: string; summary?: string; nextOffset?: number; content?: string; reason?: string;
  };
}
const wait = (body: Body, id: string, key = "wait-" + id, timeoutMs = 5_000) =>
  call(key, "agenttool", { action: "wait", agentId: receipt(body, id)?.agentId ?? "missing", timeoutMs });

/** 只有测试推进时才放开已进入 invoke 的子任务。超时仅防止实现退化为串行时测试永远挂起。 */
async function hold(signal: AbortSignal) {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 5_000);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function fixture(root: string, decide: Decide, skillsCatalog?: Awaited<ReturnType<typeof prepareSkills>>) {
  const requests = new Map<string, Body[]>();
  const counts: Body[] = [];
  const trace = new CollectingTraceSink();
  const bodies = (task: string) => requests.get(task) ?? [];
  const last = (task: string): Body => bodies(task).at(-1) ?? { messages: [], tools: [] };
  const model: ModelPort = {
    async countTokens(request) {
      counts.push(request.body as Body);
      return 100;
    },
    async *invoke(request, signal, observer) {
      const body = request.body as Body;
      const task = blocks(body).find((b) => b.type === "text" && b.text?.includes("TEST-"))?.text?.split("TEST-")[1];
      if (!task) throw new Error("本轮没有派发任务");
      const turns = bodies(task);
      turns.push(body);
      requests.set(task, turns);
      const turn = await decide(task, turns.length, body, signal);
      return yield* new ScriptedModelPort([turn]).invoke(request, signal, observer);
    },
  };
  const url = "http://127.0.0.1:1";
  const env = compose({
    workspaceRoot: root, trace, modelPortOverride: model,
    preparedEndpoint: loopbackModelCatalog(root, "deepseek", { bailian: url, deepseek: url }).get("deepseek"),
    approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }),
    skillsCatalog,
  });
  async function run(spec: RunSpec, event?: (e: RunEvent) => Promise<void> | void) {
    let id: RunId | undefined;
    for await (const e of env.runtime.start(spec)) {
      id ??= e.runId;
      await event?.(e);
    }
    if (!id) throw new Error("父任务未启动");
    return id;
  }
  const facts = async (id: RunId) => readRunFacts(await env.ports.transcript.readAll(id))!;
  return { ...env, trace, run, requests, bodies, last, facts, counts };
}

async function isolated(root: string, historySize: number) {
  const file = "attachment.txt";
  const original = "附件首段-" + "文".repeat(4_000) + "-附件末段";
  writeFileSync(join(root, file), original);
  writeFileSync(join(root, "private.txt"), "父工具私有内容");
  const guide = join(root, "skills/brief");
  mkdirSync(guide, { recursive: true });
  writeFileSync(join(guide, "SKILL.md"), "---\nname: brief\ndescription: 父技能目录\n---\n父技能正文");
  const release = new AbortController();
  const active = new Set<string>();
  let overlap = false;
  const c = fixture(root, async (task, turn, body, signal) => {
    if (task === "parent") {
      if (turn === 1) return batch(call("private", "read_file", { path: "private.txt" }));
      if (turn === 2) return batch(spawn("left", file), spawn("right"));
      if (turn === 3) return batch(call("continue", "read_file", { path: "private.txt" }));
      if (turn <= 6) return batch(wait(body, "left", "poll" + turn, 0));
      if (turn === 7) {
        overlap = active.has("left") && active.has("right") && !!result(body, "continue")?.content?.includes("父工具私有内容");
        writeFileSync(join(root, file), "派发后改写");
        release.abort();
        return batch(wait(body, "left"), wait(body, "right"));
      }
      return answer("已综合");
    }
    if (turn === 1) {
      active.add(task);
      await hold(AbortSignal.any([signal, release.signal]));
      active.delete(task);
      if (task === "left") return batch(call("page", "read_attachment", {}));
      if (task === "right") return batch(spawn("recursive"), call("steal", "read_file", { path: "private.txt" }),
        call("guess", "read_attachment", {}));
    }
    if (task === "left" && turn === 2) {
      return batch(call("next", "read_attachment", { offset: receipt(body, "page")?.nextOffset }));
    }
    return answer(task + "独立答案");
  }, await prepareSkills(join(root, "skills")));
  try {
    const spec = c.makeRunSpec("$brief TEST-parent", { entry: "WEB" });
    spec.origin = { kind: "WEB", invokedAt: spec.createdAt, conversationId: "父会话编号" };
    spec.input.history = [{
      runId: "previous", status: "COMPLETED", user: ["历史提问"], reply: "历史答案" + "字".repeat(historySize),
      artifacts: [], truncated: false,
    }];
    const id = await c.run(spec, (e) => {
      if (e.type === "RunStarted") c.runtime.interject(e.runId, "父运行插话");
    });
    const parent = c.last("parent");
    const left = c.last("left");
    const right = c.last("right");
    const rows = await c.runtime.children(id);
    const sizes = ["parent", "left", "right"].map((task) => {
      const first = c.bodies(task)[0];
      return first ? estimateFromBody(first) : 0;
    });
    fact("历史附加字符数，首轮父 / 左 / 右请求估算 token", [historySize, ...sizes]);
    if (!historySize) return sizes;

    const polls = [4, 5, 6].map((n) => receipt(parent, "poll" + n)?.status);
    fact("两子阻塞期间父工具返回 / 轮询 / 结算", [overlap, ...polls, (await c.facts(id)).finalOutcome?.kind]);
    // A1 删除 ProgressGuard 中对 stillWaiting 的豁免。
    verdict(overlap && polls.join() === "RUNNING,RUNNING,RUNNING" && rows.length === 2 &&
      rows.every((r) => r.status === "COMPLETED") && (await c.facts(id)).finalOutcome?.kind === "SUCCESS",
    "A1 同批两子同时在途，父模型能继续读文件、立即轮询三轮并收齐结果");

    const parentOnly = ["TEST-parent", "历史提问", "历史答案", "父运行插话", "父技能目录", "父技能正文", "父工具私有内容", "思考-private"];
    const payload = JSON.stringify(parent);
    const children = await Promise.all(rows.map(async (row) => {
      const spec = (await c.ports.runs.getRunSpec(row.runId))!;
      const messages = await c.ports.transcript.rebuildMessages(row.runId);
      const task = spec.input.task.slice("TEST-".length);
      const counts = c.counts.filter((b) => blocks(b).some((part) => part.text === spec.input.task));
      const all = JSON.stringify([counts, c.bodies(task), spec, messages]);
      const origin = spec.origin;
      return origin.kind === "SUBAGENT" && origin.parentRunId === id && origin.toolCallId === task &&
        receipt(parent, task)?.agentId === row.runId && !row.conversationId &&
        !findUnpairedToolUses(messages).length && !findOrphanResults(messages).length &&
        counts.length > 0 && messages.filter((m) => m.origin === "USER").length === 1 &&
        [...parentOnly, "父会话编号", task === "left" ? "TEST-right" : "TEST-left"].every((s) => !all.includes(s));
    }));
    // A2 在子 RunSpec.input 中加入 history: parent.input.history。
    verdict(rows.length === 2 && children.every(Boolean) && parentOnly.every((s) => payload.includes(s)) &&
      (await c.runtime.list()).every((r) => !rows.some((child) => child.runId === r.runId)),
    "A2 请求、冻结规格和消息均不含父历史、技能、插话、工具观察或兄弟任务，父子关系独立可查");
    // A3 无附件子任务也注册 attachmentSnapshot。
    verdict(left.tools.map((t) => t.name).sort().join() === "declare_unmet,read_attachment,read_resource" &&
      right.tools.map((t) => t.name).join() === "declare_unmet,read_resource" && !c.requests.has("recursive") &&
      ["recursive", "steal", "guess"].every((key) => result(right, key)?.is_error) &&
      !JSON.stringify(right).includes("附件首段"),
    "A3 无附件只见缺口声明和自有资源工具，伪造递归派生、读盘和猜测附件调用全部被拒");
    const page = receipt(left, "page"), next = receipt(left, "next");
    fact("冻结附件分页位置 / 末页长度", [page?.nextOffset, next?.content?.length]);
    // A4 将 read_attachment 的 offset 固定为 0。
    verdict(page?.nextOffset === 4_000 && next?.nextOffset === undefined &&
      (page.content ?? "") + (next?.content ?? "") === original &&
      !JSON.stringify(c.bodies("left")[0]).includes("附件首段"),
    "A4 文件派生后被改写，子任务按需逐页取回完整原文");
    // A5 将 wait 结果中的 summary 改为空串。
    verdict(["left", "right"].every((task) => receipt(parent, "wait-" + task)?.summary === task + "独立答案") &&
      !/附件首段|附件末段|思考-page|思考-recursive/.test(payload) && c.trace.events.every((e) => e.runId === id),
    "A5 父请求只得到子最终答复与结构化状态，子推理、分页内容和原始事件未混入");
    const other = fixture(root, (_task, turn) => turn === 1
      ? batch(call("foreign", "agenttool", { action: "wait", agentId: receipt(parent, "left")?.agentId })) : answer("已拒绝"));
    try {
      await other.run(other.makeRunSpec("TEST-other"));
      const denied = result(other.last("other"), "foreign");
      // A6 将 wait 查询改为本次父任务表未命中时直接按 agentId 查全库。
      verdict(!!denied?.is_error && !denied.content?.includes("left独立答案"),
        "A6 即便知道同库已完成子任务的精确编号，另一父任务也无权取回");
    } finally { other.db.close(); }
    return sizes;
  } finally { release.abort(); c.db.close(); }
}

async function limits(root: string) {
  section("B. 并发与累计额度");
  const release = new AbortController();
  const first = ["a", "b", "c"], second = ["d", "e", "f"];
  const c = fixture(root, async (task, turn, body, signal) => {
    if (task !== "limit") {
      if (first.includes(task)) await hold(AbortSignal.any([signal, release.signal]));
      return answer("完成" + task);
    }
    if (turn === 1) return batch(...first.map((key) => spawn(key)), spawn("busy"));
    if (turn === 2) {
      release.abort();
      return batch(...first.map((key) => wait(body, key)));
    }
    if (turn === 3) return batch(...second.map((key) => spawn(key)));
    if (turn === 4) return batch(...second.map((key) => wait(body, key)));
    if (turn === 5) return batch(spawn("excess"));
    return answer("两批完成");
  });
  try {
    const id = await c.run(c.makeRunSpec("TEST-limit"));
    const body = c.last("limit");
    const rows = await c.runtime.children(id);
    fact("实际执行子任务", rows.map((r) => r.task));
    // B1 将并发上限从 3 改成 4。
    verdict(first.every((key) => receipt(body, "wait-" + key)?.summary === "完成" + key) &&
      !!result(body, "busy")?.is_error && !c.requests.has("busy"), "B1 三个在途时拒绝第四个，不启动对应模型");
    // B2 将累计上限从 6 改成 7。
    verdict(rows.length === 6 && second.every((key) => receipt(body, "wait-" + key)?.summary === "完成" + key) &&
      !!result(body, "excess")?.is_error && !c.requests.has("excess"), "B2 收取后可以继续派生，累计第七个仍被拒绝");
  } finally { release.abort(); c.db.close(); }
}

async function cancellation(root: string) {
  section("C. 取消与提前收尾");
  for (const mode of ["parent", "child", "uncollected"]) {
    const entered = new AbortController();
    let childSignal: AbortSignal | undefined;
    let propagated = false;
    let cleaned = false;
    const c = fixture(root, async (task, turn, body, signal) => {
      if (task === "slow") {
        childSignal = signal;
        entered.abort();
        await hold(signal);
        await sleep(5); // 取消信号已发、模型资源尚未释放的窗口。
        cleaned = signal.aborted;
        return { ...answer("不完整答案"), interrupted: signal.aborted };
      }
      if (turn === 1) return batch(spawn("slow"));
      await hold(entered.signal);
      if (turn === 2 && mode === "child") {
        return batch(call("stop", "agenttool", { action: "cancel", agentId: receipt(body, "slow")?.agentId }));
      }
      if ((mode === "parent" && turn === 2) || (mode === "child" && turn === 3)) return batch(wait(body, "slow"));
      return answer("提前收尾");
    });
    try {
      const id = await c.run(c.makeRunSpec("TEST-owner"), (e) => {
        if (mode === "parent" && e.type === "ActionProposed" && e.payload.toolCallId === "wait-slow") {
          c.runtime.cancel(e.runId, "验收取消");
          // 在主循环尚未恢复消费时确认传播，防止恰好由段末收尾取消而误判。
          propagated = childSignal?.aborted === true;
        }
      });
      const children = await c.runtime.children(id);
      const stopped = cleaned && children.length === 1 && children[0]!.status === "CANCELLED" && c.bodies("slow").length === 1;
      const parent = await c.ports.runs.getStatus(id);
      const outcome = (await c.facts(id)).finalOutcome?.kind;
      fact("模式 / 父 / 子 / 已回收 / 结算", [mode, parent, children[0]?.status, cleaned, outcome]);
      if (mode === "parent") {
        // C1 删除父 cancel 的中断传播。
        verdict(propagated && stopped && parent === "CANCELLED", "C1 父取消后子模型收到中断，父返回时清理和结算已完成");
      } else if (mode === "child") {
        // C2 删除 agenttool.cancel 中止在途子任务的调用。
        verdict(stopped && parent === "COMPLETED" && receipt(c.last("owner"), "wait-slow")?.status === "CANCELLED",
          "C2 定向取消仅终止子任务，再次等待不会重发");
      } else {
        // C3 跳过未收取子任务的结算记录。
        verdict(stopped && outcome === "COMPLETED_WITH_LIMITS", "C3 未领取结果就收尾，回收子模型且不判定完整成功");
      }
    } finally { c.db.close(); }
  }
}

/** 仅验收子进程执行。父工具批尚未写入回执，两个子任务分别已完成、正在调用第二轮模型。 */
async function crashWorker(root: string) {
  const entered = new AbortController();
  writeFileSync(join(root, "evidence.txt"), "崩溃前证据");
  const c = fixture(root, async (task, turn, _body, signal) => {
    if (task === "recover") return batch(spawn("done"), spawn("working", "evidence.txt"));
    if (task === "done") return answer("已提交结论");
    if (turn === 1) return batch(call("before", "read_attachment", {}));
    entered.abort();
    await hold(signal);
    return answer("不应到达");
  });
  try {
    await c.run(c.makeRunSpec("TEST-recover"), async (e) => {
      if (e.type !== "ActionBatchSettled") return;
      await hold(entered.signal);
      for (let i = 0; i < 100; i++) {
        const rows = await c.runtime.children(e.runId);
        if (entered.signal.aborted && rows.some((r) => r.status === "COMPLETED") && rows.some((r) => r.status === "RUNNING")) {
          process.kill(process.pid, "SIGKILL");
        }
        await sleep(10);
      }
      throw new Error("未到达设定的崩溃窗口");
    });
  } finally { c.db.close(); }
}

async function recover(root: string) {
  section("D. 父派生回执落盘前强杀进程");
  mkdirSync(root);
  const worker = spawnSync(process.execPath, ["--import", "tsx", import.meta.filename, "--crash-child", root], {
    encoding: "utf8", timeout: 20_000,
  });
  if (worker.signal !== "SIGKILL") throw new Error("故障注入未触发 " + worker.signal + " " + worker.stderr);
  writeFileSync(join(root, "evidence.txt"), "重启后改写");
  const c = fixture(root, (task, turn, body) => {
    if (task === "working") return answer("续跑结论");
    if (task !== "recover") return answer("重复执行");
    if (turn === 1) return batch(wait(body, "done"), wait(body, "working"));
    return answer("重启后综合");
  });
  try {
    const id = (await c.runtime.list())[0]!.runId;
    const before = await c.runtime.children(id);
    const pending = findUnpairedToolUses(await c.ports.transcript.rebuildMessages(id)).length;
    const working = before.find((r) => r.status === "RUNNING")!.runId;
    let interruptedId: string | undefined;
    for await (const e of c.runtime.resume(id)) {
      if (e.type === "ResumeStarted") {
        const saved = await c.facts(working);
        if ((await c.ports.runs.getStatus(working)) === "PAUSED" && saved.modelAttempt?.phase === "INTERRUPTED_UNKNOWN_USAGE") {
          interruptedId = saved.modelAttempt.invocationId;
        }
      }
    }
    const after = await c.runtime.children(id);
    const messages = await c.ports.transcript.rebuildMessages(id);
    const parent = c.last("recover");
    const ids = [...before].map((r) => r.runId).sort().join();
    fact("强杀信号 / 未配对数 / 强杀时状态 / 恢复后状态", [worker.signal, pending,
      before.map((r) => r.status).sort().join("+"), after.map((r) => r.status).join("+")]);
    // D1 将子任务按 toolCallId 的去重判断改为不命中。
    verdict(pending === 2 && before.length === 2 && after.map((r) => r.runId).sort().join() === ids &&
      after.every((r) => r.status === "COMPLETED") && !c.requests.has("done") &&
      receipt(parent, "wait-done")?.summary === "已提交结论" &&
      messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result").length === 4 &&
      !findUnpairedToolUses(messages).length && !findOrphanResults(messages).length,
    "D1 同一派生只产生一个子 Run，已完成的不再调用，父工具调用与回执一一配对");
    // D2 恢复在途子任务时 initialMessages 只保留第一条。
    verdict(c.bodies("working").length === 1 && receipt(c.last("working"), "before")?.content === "崩溃前证据" &&
      receipt(parent, "wait-working")?.summary === "续跑结论" && (await c.facts(id)).finalOutcome?.kind === "SUCCESS",
    "D2 在途子任务从自己的工具回执继续，保留原始证据，父任务可正常综合");
    const retried = await c.facts(working);
    fact("子请求中断 / 重试关联 / 用量未确认次数", [interruptedId, retried.modelAttempt?.retryOf, retried.budgetUsage.unconfirmedModelCalls]);
    // D3 让 interruptedChildFacts 保留 DISPATCHED，父恢复登记时将无法查到已中断状态。
    verdict(!!interruptedId && retried.modelAttempt?.retryOf === interruptedId && retried.budgetUsage.modelCalls === 3 &&
      retried.budgetUsage.unconfirmedModelCalls === 1, "D3 子任务暂停时标明失联请求，重试能关联原编号且不返还调用次数");
  } finally { c.db.close(); }
}

async function steering(root: string) {
  section("E. 正在等待时收到用户插话");
  const entered = new AbortController();
  const release = new AbortController();
  const note = "请先核对另一份资料";
  const conclusion = "独立任务参考结论";
  writeFileSync(join(root, "extra.txt"), "另一份资料");
  let inFlight = false, resumed = false;
  const c = fixture(root, async (task, turn, body, signal) => {
    if (task === "worker") {
      inFlight = true;
      entered.abort();
      await hold(AbortSignal.any([signal, release.signal]));
      inFlight = false;
      return { ...answer(conclusion), interrupted: signal.aborted };
    }
    if (turn === 1) return batch(spawn("worker"));
    if (turn === 2) {
      await hold(entered.signal);
      return batch(wait(body, "worker", "interrupted", 1_000));
    }
    if (turn === 3) {
      resumed = inFlight && blocks(body).some((b) => b.text?.includes(note));
      release.abort();
    }
    if (turn === 3 || turn === 4) return batch(call("extra" + turn, "read_file", { path: "extra.txt" }));
    if (turn === 5) return batch(wait(body, "worker"));
    return answer("已汇总");
  });
  try {
    const id = await c.run(c.makeRunSpec("TEST-steering"), async (e) => {
      if (e.type === "ActionProposed" && e.payload.toolCallId === "interrupted") {
        // 当前调用将进入等待。插话由下一个事件循环发出，避免测试在调用前就插队。
        setImmediate(() => c.runtime.interject(e.runId, note));
      }
      if (e.type === "ActionProposed" && e.payload.toolCallId === "extra3") {
        // 在另一项工作期间完成。下一轮开始前，明确等到子任务提交，排除调度时序差异。
        for (let i = 0; i < 100; i++) {
          if ((await c.runtime.children(e.runId))[0]?.status === "COMPLETED") break;
          await sleep(5);
        }
      }
    });
    const parent = c.last("steering");
    const interrupted = receipt(parent, "interrupted");
    const agentId = (await c.runtime.children(id))[0]?.runId;
    const beforeWait = c.bodies("steering")[4];
    const notices = blocks(parent).filter((b) => agentId && b.text?.includes(agentId));
    fact("等待结束原因 / 子任务仍在运行 / 通知条数", [interrupted?.reason, resumed, notices.length]);
    // E1 把 wait 绑定的 steering 信号替换成永不触发的新信号。
    verdict(resumed && interrupted?.status === "RUNNING" && interrupted.reason === "INTERJECTION" &&
      c.bodies("worker").length === 1 && receipt(parent, "wait-worker")?.summary === conclusion,
    "E1 插话唤醒等待，父先处理新要求，已派生的子任务继续执行并可正常领取");
    // E2 删除主循环合并 delegation.notifications() 的一行。
    verdict(!!agentId && notices.length === 1 && notices[0]!.text?.includes("wait") === true &&
      !!beforeWait && blocks(beforeWait).some((b) => b.text?.includes(agentId)) &&
      !JSON.stringify(beforeWait).includes(conclusion) && receipt(parent, "wait-worker")?.summary === conclusion,
    "E2 子任务完成后父模型只收到一次带编号的领取提示，主动等待后才得到结论");
  } finally { release.abort(); c.db.close(); }
}

if (process.argv[2] === "--crash-child") {
  await crashWorker(process.argv[3]!);
} else {
  const ws = tempWorkspace();
  await runVerify(async () => {
    banner("异步子 Agent", "父模型能否继续推进、隔离分派、限制并发并在强杀后找回各自结果？");
    section("A. 真实模型请求形状、消息隔离与阻塞子任务");
    const small = await isolated(ws.root, 0);
    const large = await isolated(ws.root, 20_000);
    // A7 将父历史拼进子系统提示。
    verdict(large[0]! > small[0]! + 7_000 && small.every((n) => n > 0) && large[1] === small[1] && large[2] === small[2],
      "A7 父历史增加两万字，两份子首帧估算量保持不变");
    await limits(ws.root);
    await cancellation(ws.root);
    await recover(join(ws.root, "crash"));
    await steering(ws.root);
  }, ws.cleanup);
}

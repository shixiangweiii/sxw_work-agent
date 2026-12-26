/** 给模型调用和输出分配不同用量，在 SQLite 重开后检查父子累计值。 */
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CollectingTraceSink, readRunFacts, type ModelPort, type PreparedAction, type RunEvent, type RunId, type StartResult,
} from "@workagent/harness-runtime";
import { AttachmentHandler } from "@workagent/tools-common";
import { compose } from "../compose.js";
import { DEFAULT_EXECUTION, executionPlan } from "../execution-budgets.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { banner, fact, makeUsage, runVerify, ScriptedModelPort, tempWorkspace, verdict } from "./harness.js";

const ws = tempWorkspace();
const endpoint = loopbackModelCatalog(ws.root, "deepseek", {
  deepseek: "http://127.0.0.1:1", bailian: "http://127.0.0.1:1",
}).get("deepseek");
const call = (toolCallId: string, input: object) => ({ toolCallId, input, name: "agenttool" });
const spawn = (id: string) => call(id, { action: "spawn", task: id });
type Body = {
  tools?: { name: string }[]; max_tokens: number;
  messages: { content: { type: string; content?: string; is_error?: boolean }[] }[];
};
const isChild = (raw: unknown) => (raw as Body).tools?.some((t) => t.name === "agenttool") === false;
const receipts = (body: Body) => body.messages.flatMap((m) => m.content).filter((p) => p.type === "tool_result");

async function drive(gen: AsyncGenerator<RunEvent, StartResult>) {
  let event = await gen.next();
  if (event.done) throw new Error("没有启动");
  const id = event.value.runId;
  while (!event.done) event = await gen.next();
  return { ...event.value, id };
}

function open(name: string) {
  const root = join(ws.root, name);
  mkdirSync(root, { recursive: true });
  const requests: Body[] = [];
  const childTrace = new CollectingTraceSink();
  const parentTrace = new CollectingTraceSink();
  let countedAbort = false;
  let childCalls = 0;
  let releaseCount!: () => void;
  const parentInvoking = new Promise<void>((resolve) => { releaseCount = resolve; });
  let childFinished!: () => void;
  const settled = new Promise<void>((resolve) => { childFinished = resolve; });
  const model: ModelPort = {
    async countTokens(request, signal) {
      if (isChild(request.body) && name === "last-call") await parentInvoking;
      if (isChild(request.body) && (name === "count" || name === "batch-clock")) {
        try { await sleep(name === "count" ? 1_800 : 500, undefined, { signal }); }
        catch { countedAbort = signal?.aborted === true; }
      }
      if (name === "checkpoint" && !isChild(request.body) && requests.length === 1 &&
          !JSON.stringify(request.body).includes("[已压缩]")) return 810_000;
      return undefined;
    },
    async *invoke(request, signal, observer) {
      const body = request.body as Body;
      const child = isChild(body);
      let toolCalls: ReturnType<typeof call>[] = [];
      if (child) {
        childCalls++;
        if (name === "calls") {
          try { await sleep(250, undefined, { signal }); } catch { /* 取消后交回已知用量 */ }
        }
      } else {
        requests.push(body);
        if (body.tools && requests.length === 1) {
          toolCalls = name === "calls" ? [spawn("one"), spawn("two")] : [spawn("one")];
          if (name === "files") {
            toolCalls = [".env.local", ".workagent/test.txt", "history.txt", "link", "hard", "../outside", "records/parent.jsonl",
              "alias/document"].map(
              (file, index) => call("deny" + index, { action: "spawn", task: "应拒绝", file }),
            );
          }
        } else if (requests.length === 2 && name !== "files") {
          if (name === "last-call") {
            // 父调用已经在途，子任务才完成输入计数。让子任务在父调用返回前争用最后一个名额。
            releaseCount();
            await Promise.race([settled, sleep(2_000)]);
          }
          const agentId = name === "checkpoint"
            ? JSON.stringify(body).match(/尚未收取的子任务编号为 (run_\w+)/u)?.[1]
            : JSON.parse(receipts(body)[0]!.content!).agentId;
          toolCalls = [call("collect", { action: "wait", agentId, timeoutMs: 4_000 })];
          if (name === "batch-clock") {
            toolCalls.unshift(call("poll", { action: "wait", agentId, timeoutMs: 0 }));
          }
        }
      }
      const usage = child ? makeUsage(47, 23, 3) : makeUsage(13, 7, 2);
      const text = child ? "结".repeat(name === "summary" ? 4_100 : 40) : "父答复";
      return yield* new ScriptedModelPort([{ text, reasoning: "测试", toolCalls, interrupted: signal.aborted }], undefined, 0, usage)
        .invoke(request, signal, observer);
    },
  };
  const c = compose({
    workspaceRoot: root, preparedEndpoint: endpoint, trace: parentTrace, modelPortOverride: model,
    approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }),
    childTrace: () => ({ trace: childTrace, close() {
      childFinished();
      if (name === "summary") throw new Error("模拟诊断故障");
    } }),
    subagentExcludedPaths: [join(root, "history.txt")],
  });
  const start = (overrides: Record<string, number> = {}) => {
    const spec = c.makeRunSpec("独立审核", { budgetOverrides: overrides });
    if (name === "summary") spec.budgetPolicy.onExhausted = "ASK_USER";
    return drive(c.runtime.start(spec));
  };
  const facts = async (id: RunId) => readRunFacts(await c.ports.transcript.readAll(id))!;
  return { ...c, root, start, facts, requests, parentTrace, childTrace, stats: () => ({ childCalls, countedAbort }) };
}

async function summary() {
  const c = open("summary");
  const { id } = await c.start({ turns: 2, outputTokens: 100 });
  const checkpoint = (await c.runtime.inspect(id))!.budget.checkpoint!;
  const prior = await c.facts(id);
  const block = (await c.ports.transcript.rebuildMessages(id)).flatMap((m) => m.content)
    .find((part) => part.type === "tool_result" && part.toolCallId === "collect");
  if (block?.type !== "tool_result") throw new Error("缺少收取结果");
  const receipt = JSON.parse(block.content);
  c.db.close();

  const resume = open("summary");
  try {
    const result = await drive(resume.runtime.resume(id, {
      budgetDecision: { checkpointId: checkpoint.checkpointId, decision: "SUMMARY" },
    }));
    const after = (await resume.facts(id)).budgetUsage;
    const limit = resume.requests[0]?.max_tokens;
    fact("暂停用量 / 总结授权 / 最终计费输入", [prior.budgetUsage.outputTokens, limit, after.billedInputTokens]);
    // F1 把 projectFamilyUsage 中 usage[key] -= ... 的减法改成加法，重复计入子任务。
    verdict(prior.budgetUsage.outputTokens === 37 && prior.delegation?.collected.length === 1 &&
      result.outcome?.kind === "COMPLETED_WITH_LIMITS" && after.modelCalls === 4 && after.billedInputTokens === 95 &&
      after.outputTokens === 44 && after.turns === 3 && resume.stats().childCalls === 0,
    "F1 预算暂停与重开只计一次子调用，计费输入包含缓存读取");
    // F2 总结剩余输出改用父循环的 state.budgetUsage.outputTokens，错误授予 86。
    verdict(limit === 63 && !resume.requests[0]?.tools, "F2 一次性总结的输出上限扣除已用的子额度");
    // F3 将 SUMMARY_CHARS 改到 5000，超长回复不再标记截断。
    verdict(receipt.summary?.length === 4_000 && receipt.truncated && receipt.diagnostic &&
      c.childTrace.events.filter((e) => e.type === "LoopTerminated").length === 1,
    "F3 子任务只结算一次，诊断关闭异常不丢失有界结果和截断标记");
  } finally { resume.db.close(); }
}

async function calls() {
  const c = open("calls");
  try {
    const r = await c.start({ modelCalls: 2 });
    const { modelCalls } = (await c.facts(r.id)).budgetUsage;
    fact("并行争用两次额度时的父 / 子调用次数", [c.requests.length, c.stats().childCalls]);
    // F4 忽略 reserve 的 this.inFlight.size，两个被刻意挂起的子模型会同时拿到最后一个名额。
    verdict(c.requests.length === 1 && c.stats().childCalls === 1 && modelCalls === 2 &&
      r.terminal.reason === "BUDGET_EXHAUSTED", "F4 并发派生也不能复用最后一次模型调用额度");
  } finally { c.db.close(); }

  const late = open("last-call");
  try {
    const r = await late.start({ modelCalls: 2 });
    const usage = (await late.facts(r.id)).budgetUsage;
    const rows = await late.runtime.children(r.id);
    fact("父占最后一次额度时父 / 子调用次数", [late.requests.length, late.stats().childCalls]);
    // F9 在首个子请求完成计数前跳过父调用预占，父子就会重复使用最后一次额度。
    verdict(late.requests.length === 2 && late.stats().childCalls === 0 && usage.modelCalls === 2 &&
      rows.length === 1 && rows[0]?.status === "FAILED" && r.terminal.reason === "BUDGET_EXHAUSTED",
    "F9 子任务延迟完成计数，仍不能复用在途父请求已占用的额度");
  } finally { late.db.close(); }
}

async function deadline() {
  const c = open("count");
  try {
    const start = Date.now();
    const result = await c.start({ activeWallClockMs: 400 });
    fact("等待 4000ms，计数阻塞 1800ms，父预算 400ms，实际耗时", Date.now() - start);
    // F5 去掉 compose 的 countTokens 第二个参数，取消无法抵达子请求。
    verdict(result.terminal.reason === "BUDGET_EXHAUSTED" && c.stats().countedAbort && !c.stats().childCalls &&
      c.parentTrace.events.some((e) => e.type === "BudgetHardLimitReached" && e.payload.axis === "activeWallClockMs"),
    "F5 等待受父墙钟约束，回收在途计数请求后不会再调用模型");
  } finally { c.db.close(); }
}

async function batchClock() {
  const c = open("batch-clock");
  try {
    // 模拟同批第一项用完剩余额度。只检查第二项有没有继续等待，不依赖机器计时精度。
    let now = Date.now();
    c.ports.clock.now = () => now;
    const spec = c.makeRunSpec("同批等待共用父时钟", { budgetOverrides: { activeWallClockMs: 4_000 } });
    let first = false;
    for await (const e of c.runtime.start(spec)) {
      if (e.type !== "ActionProposed") continue;
      if (e.payload.toolCallId === "poll") first = true;
      if (e.payload.toolCallId === "collect") now += 4_000;
    }
    const { countedAbort, childCalls } = c.stats();
    fact("同批额度耗尽后中断计数 / 子模型调用", [countedAbort, childCalls]);
    // F8 删除 run-loop 中的 delegation?.pool.setActiveClock(activeNow)，第二项会复领 4 秒。
    verdict(first && countedAbort && childCalls === 0 &&
      c.parentTrace.events.some((e) => e.type === "BudgetHardLimitReached" && e.payload.axis === "activeWallClockMs"),
    "F8 同批后续等待按父循环的实时剩余额度执行");
  } finally { c.db.close(); }
}

async function replayClock() {
  const c = open("replay-clock");
  try {
    let now = Date.now();
    c.ports.clock.now = () => now;
    const spec = c.makeRunSpec("重放派生时记账", { budgetOverrides: { activeWallClockMs: 4_000 } });
    for await (const e of c.runtime.start(spec)) {
      if (e.type === "ActionBatchPlanned") break;
    }
    const id = (await c.runtime.list())[0]!.runId;
    for await (const e of c.runtime.resume(id)) {
      if (e.type === "AttemptCompleted") now += 4_000;
    }
    const elapsed = (await c.facts(id)).budgetUsage.activeWallClockMs;
    fact("重放记账毫秒 / 父模型调用", [elapsed, c.requests.length]);
    // F10 删除 facade 恢复时对重放时钟的绑定，重放耗时未记入下轮，父模型会再次被调用。
    verdict(elapsed === 4_000 && c.requests.length === 1 &&
      c.parentTrace.events.some((e) => e.type === "BudgetHardLimitReached" && e.payload.axis === "activeWallClockMs"),
    "F10 恢复未配对的派生动作时计入活跃时长，不重复领取时间");
  } finally { c.db.close(); }
}

async function files() {
  const c = open("files");
  try {
    const path = (name: string) => join(c.root, name);
    for (const name of [".env.local", ".workagent/test.txt", "history.txt", "ordinary", "../outside"]) {
      writeFileSync(path(name), "仅供权限负例使用");
    }
    symlinkSync("history.txt", path("link"));
    linkSync(path("ordinary"), path("hard"));
    mkdirSync(path("records"));
    mkdirSync(path("notes"));
    writeFileSync(path("notes/document"), "普通文档");
    symlinkSync("notes", path("alias"));
    symlinkSync("../records", path(".workagent/runs"));
    writeFileSync(path("records/parent.jsonl"), "父任务私有轨迹");
    const { id } = await c.start();
    const denied = receipts(c.requests[1]!).filter((b) => b.is_error);
    fact("拒绝数 / 实际子模型调用数", [denied.length, c.stats().childCalls]);
    // F6 去掉 excludedPaths 中的默认轨迹目录，映射后的 records/parent.jsonl 将被交付。
    verdict(denied.length === 8 && !c.stats().childCalls && !(await c.runtime.children(id)).length,
      "F6 凭证、内部状态、轨迹真实路径、软硬链接和越界路径没有派生任何子任务");
  } finally { c.db.close(); }
}

async function pages() {
  const handler = new AttachmentHandler({ name: "a", text: "😀" + "\n".repeat(4_100) });
  const page = async (inlineResultLimitTokens: number) => {
    const result = await handler.execute({ toolName: "read_attachment", normalizedInput: {} } as PreparedAction, {
      workspaceRoot: ws.root, signal: new AbortController().signal, timezone: "UTC",
      executionPrivilege: "SANDBOXED", inlineResultLimitTokens, onProgress() {},
    });
    return { ok: result.ok, length: result.output.length, ...JSON.parse(result.output || "{}") };
  };
  const [emoji, wide, zero] = await Promise.all([page(29), page(2_800), page(0)]);
  fact("代理对 / 转义后的最大页 / 极窄预算", [emoji.nextOffset, wide.nextOffset, zero.note]);
  // F11 将 high = end - 1 改成 high = Math.floor(end / 2)，会跳过最长可装入前缀。
  verdict(emoji.ok && emoji.content === "😀" && emoji.nextOffset === 2 && wide.ok &&
    wide.length <= 7_000 && wide.length + 2 > 7_000 && wide.nextOffset === wide.content.length &&
    zero.ok && zero.offset === 0 && zero.truncated && !zero.nextOffset && !!zero.note,
  "F11 附件按转义长度装满页，代理对不拆分，零余额提示重试且不累积失败");
}

async function checkpoint() {
  const c = open("checkpoint");
  try {
    const { id, outcome } = await c.start();
    const child = (await c.runtime.children(id))[0];
    const rotated = JSON.stringify(c.requests[1]);
    const result = receipts(c.requests[2]!).at(-1);
    fact("换段后引用 / 收取", [child?.runId, result?.content?.includes("结结")]);
    // F7 去掉 run-loop 传入的 pendingAgentIds，换段后模型只拿到恢复索引。
    verdict(!!child && rotated.includes("[已压缩]") && rotated.includes("尚未收取的子任务编号为 " + child.runId) &&
      !!result?.content?.includes("结结") && outcome?.kind === "SUCCESS" && c.stats().childCalls === 1,
    "F7 父上下文换段后用未领取编号取得短结论，不重复派生");
  } finally { c.db.close(); }
}

/** 同一份附件和脚本，比较标准、直接启动长任务、在检查点改成长任务三条路径。 */
async function longMode(mode: "standard" | "long" | "switch") {
  const root = join(ws.root, mode);
  mkdirSync(root);
  writeFileSync(join(root, "pages.txt"), "0123456789".repeat(40));
  let childCalls = 0;
  let parentCalls = 0;
  let response = "";
  const model: ModelPort = {
    async countTokens() { return undefined; },
    async *invoke(request, signal, observer) {
      const body = request.body as Body;
      const child = isChild(body);
      const toolCalls: { name: string; input: object; toolCallId: string }[] = [];
      if (child) {
        childCalls++;
        if (childCalls <= 17) {
          // 转长任务时关闭失败保护。不同的无效偏移实际产生连续失败，避免把只改展示当作生效。
          const offset = mode === "switch" && childCalls <= 4 ? -childCalls : childCalls;
          toolCalls.push({ name: "read_attachment", input: { offset }, toolCallId: "page" + childCalls });
        }
      } else {
        const turn = ++parentCalls - Number(mode === "switch");
        if (!turn) toolCalls.push({ name: "now", input: {}, toolCallId: "initial" });
        if (turn === 1) toolCalls.push(call("long", { action: "spawn", task: "核对不同位置的数字", file: "pages.txt" }));
        if (turn === 2) {
          const agentId = JSON.parse(receipts(body).at(-1)!.content!).agentId;
          toolCalls.push(call("join", { action: "wait", agentId, timeoutMs: 8_000 }));
        }
        if (turn === 3) response = receipts(body).at(-1)!.content ?? "";
      }
      const usage = child ? makeUsage(12_000, 1_500) : makeUsage(100, 20);
      return yield* new ScriptedModelPort([{ reasoning: "测试", toolCalls, text: child ? "核对完毕" : "汇总" }],
        undefined, 0, usage).invoke(request, signal, observer);
    },
  };
  const c = compose({
    workspaceRoot: root, preparedEndpoint: endpoint, trace: new CollectingTraceSink(), modelPortOverride: model,
    approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }),
  });
  try {
    const plan = executionPlan(DEFAULT_EXECUTION);
    const applicationBudget = mode === "long" ? plan.select({}, { mode: "UNLIMITED" })
      : plan.select(mode === "switch" ? { turns: 1 } : {});
    const spec = c.makeRunSpec("核对样本", { applicationBudget });
    const { id } = await drive(c.runtime.start(spec));
    if (mode === "switch") {
      const checkpoint = (await c.runtime.inspect(id))!.budget.checkpoint!;
      await drive(c.runtime.resume(id, { budgetDecision: {
        checkpointId: checkpoint.checkpointId, decision: "UNLIMITED", guardFailures: false,
      } }));
    }
    const childId = (await c.runtime.children(id))[0]!.runId;
    const child = (await c.runtime.inspect(childId))!;
    const parent = (await c.runtime.inspect(id))!;
    const failures = child.budget.axes.find((a) => a.axis === "consecutiveFailures");
    const usage = child.budgetUsage;
    fact("父模式 / 子模式 / 失败保护 / 子状态 / 模型 / 工具 / 计费输入 / 输出", [
      mode, child.budget.policy.mode, child.budget.policy.guardFailures, child.status,
      usage.modelCalls, usage.toolCalls, usage.billedInputTokens, usage.outputTokens,
    ]);
    const finishedLong = child.status === "COMPLETED" && child.budget.policy.mode === "UNLIMITED" &&
      child.budget.axes.every((axis) => axis.axis === "consecutiveFailures" || axis.limit === undefined) &&
      usage.modelCalls === 18 && usage.toolCalls === 17 && usage.billedInputTokens === 216_000 &&
      usage.outputTokens === 27_000 && parent.budgetUsage.modelCalls === childCalls + parentCalls &&
      response.includes("核对完毕");
    if (mode === "standard") {
      // G1 将子任务的标准模式 maxTurns 和 maxModelCalls 同行从 12 改为 13。
      verdict(child.budget.policy.mode === "STANDARD" && child.status === "FAILED" && childCalls === 12 &&
        response.includes("BUDGET_EXHAUSTED"), "G1 标准模式仍按子预算停止并反馈耗尽原因");
    } else if (mode === "long") {
      // G2 将子预算策略的 mode 固定为 STANDARD，超过 12 轮的子任务会提前结束。
      verdict(finishedLong && child.budget.policy.guardFailures && failures?.limit === spec.budgets.maxConsecutiveFailures,
        "G2 长任务的子 Agent 跨过标准额度仍继续执行，保留失败保护和父子累计计量");
    } else {
      // G3 取 parent.spec.budgetPolicy 而非 parent.budget.policy，遗漏检查点授权。
      verdict(finishedLong && !child.budget.policy.guardFailures && failures?.limit === undefined &&
        child.consecutiveFailures >= 4 && spec.budgetPolicy.mode === "STANDARD",
      "G3 检查点转长任务后再派生，继承新模式及关闭失败保护的决定");
    }
  } finally { c.db.close(); }
}

await runVerify(async () => {
  banner("委派边界", "并发下共享成本、预算恢复、取消和输入保护是否生效？");
  await summary();
  await calls();
  await deadline();
  await batchClock();
  await replayClock();
  await files();
  await pages();
  await checkpoint();
  for (const mode of ["standard", "long", "switch"] as const) await longMode(mode);
}, ws.cleanup);

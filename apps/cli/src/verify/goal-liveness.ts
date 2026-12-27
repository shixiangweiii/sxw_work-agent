/** 不限预算、关闭连续失败时的目标止损。脚本模型、真实 SQLite，等待场景单独替换回执与时钟。 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CollectingTraceSink, type RunId } from "@workagent/harness-runtime";
import { compose } from "../compose.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const workspace = tempWorkspace();
let serial = 0;
const call = (name: string, input: object): ScriptedTurn =>
  ({ toolCalls: [{ toolCallId: "goal-" + ++serial, name, input }] });
const end = { text: "已经完成", toolCalls: [] };
const plan = () => call("update_plan", { goal: "核对", constraints: "只读", reason: "修订" + serial, pending: "读原文" });
const report = (status = "complete", receipts = "T1.1") => call("update_goal", { status, receipts, evidence: "本轮说明 " + serial });
const repeat = (n: number, make: (index: number) => ScriptedTurn[]) => Array.from({ length: n }, (_, i) => make(i)).flat();

/** 每段独立打开数据库。超过脚本长度即截断测试，防止被测循环本身没有上限。 */
async function segment(label: string, script: ScriptedTurn[], options: {
  resume?: RunId; cutAt?: number; beforeTurn?: (n: number) => void; elapsedMs?: number;
} = {}) {
  const { resume, cutAt, beforeTurn, elapsedMs } = options;
  const model = new ScriptedModelPort(script);
  const env = compose({
    workspaceRoot: workspace.root, modelPortOverride: model, trace: new CollectingTraceSink(),
    approvalDecider: async () => ({ approved: false }),
    preparedEndpoint: loopbackModelCatalog(workspace.root, "bailian", {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }).get("bailian"),
  });
  try {
    if (elapsedMs !== undefined) {
      // 两组的请求和回执相同，只改变执行时钟，防止用模型声明的超时冒充真实等待。
      let now = env.ports.clock.now();
      env.ports.clock.now = () => now;
      const tools = env.ports.tools;
      env.ports.tools = { async execute(action, ctx) {
        if (action.toolName !== "agenttool") return tools.execute(action, ctx);
        now += elapsedMs;
        return { ok: true, stillWaiting: true, output: "RUNNING", sideEffectState: "NO_EFFECT" };
      } };
    }
    const spec = env.makeRunSpec("/goal 核对四份原文中的编号");
    spec.budgetPolicy.mode = "UNLIMITED";
    spec.budgetPolicy.guardFailures = false;
    const run = resume ? env.runtime.resume(resume) : env.runtime.start(spec);
    let id: RunId | undefined, terminal: string | undefined;
    for await (const event of run) {
      id = event.runId;
      if (event.type === "TurnStarted") beforeTurn?.(event.payload.turn);
      if (event.type === "LoopTerminated") terminal = event.payload.terminal.reason;
      if (event.type === "LoopContinued" && model.turnsConsumed === cutAt) break;
      if (model.turnsConsumed > script.length) break;
    }
    if (!id) throw new Error("缺少执行编号");
    const snapshot = (await env.runtime.inspect(id))!;
    const { status, goal, turnCount } = snapshot;
    fact(label, [terminal ?? status, goal?.status, "累计轮次 " + turnCount, "续跑 " + goal?.continuations]);
    return { id, terminal, status, goal, turnCount };
  } finally {
    env.db.close();
  }
}

await runVerify(async () => {
  banner("目标止损", "没有累计预算和失败次数限制时，能否阻断空转，同时保留人工接续机会？");
  section("A. 一直调工具，始终不交总结");
  // 六批一组绕过一至三批的短周期检测。在第七批回执写入后退出生成器，模拟丢失执行段。
  const control = repeat(3, () => [plan(), report(), plan(), plan(), report(), report()]);
  const first = await segment("纯计划与申请，第七批后中断", control, { cutAt: 7 });
  const next = first.status === "RUNNING" && await segment("重开同一执行", control.slice(7), { resume: first.id });
  // A1 删除跨执行段的无工作计数继承，第二段不足十二批。
  verdict(first.turnCount === 7 && !!next && next.terminal === "NO_PROGRESS" && next.turnCount === 12,
    "A1 仅改计划和验收申请的长周期，在累计十二批时止损，重启不能重置");

  const invalid = await segment("申请反复变换无效参数", repeat(16, (i) => [
    i % 2 ? report("invalid") : call("update_goal", { evidence: "未填状态 " + i }),
  ]));
  // A2 停用连续无有效工作回执的保护，变化的无效入参将跑完脚本。
  verdict(invalid.terminal === "NO_PROGRESS" && invalid.turnCount <= 12,
    "A2 关闭失败保护后，工具校验和模型参数校验交替失败也有上限");

  section("B. 交总结但被多次拦下");
  const clock = await segment("查时间后提前收尾", repeat(5, () => [call("now", {}), end]));
  // B1 让时钟回执重置没有工作证据的早停计数。
  verdict(clock.status === "PAUSED" && clock.turnCount === 6 && clock.goal?.continuations === 2,
    "B1 时间戳变化不能刷新实质工作进度，第三次提前收尾暂停");

  const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
  for (const name of names) writeFileSync(join(workspace.root, name), name);
  const reads = await segment("四文件轮换后反复交总结", repeat(12, (i) => [
    call("read_file", { path: names[i % names.length] }), end,
  ]));
  // B2 取消跨成功观察的连续收尾上限，四批周期要到第十二次才会硬停。
  verdict(reads.status === "PAUSED" && reads.turnCount === 18 && reads.goal?.continuations === 8,
    "B2 成功观察允许继续工作，但第九次不合格收尾仍会暂停");

  section("C. 受阻可以交还用户");
  let held = await segment("首次报告受阻", [report("blocked"), end]);
  for (let i = 1; i < 3 && held.status === "PAUSED"; i++) {
    held = await segment("人工恢复后仍受阻 " + i, [report("blocked"), end], { resume: held.id });
  }
  // C1 恢复继续沿用上一段的纯申请短周期，第三次申请会硬停。
  verdict(held.status === "PAUSED" && held.goal?.status === "BLOCKED" && held.turnCount === 6,
    "C1 三次有人工恢复边界的受阻申请均可再次接续");

  const blocked = await segment("两次被拦截后提出阻塞", [report(), end, report(), end, report("blocked"), end]);
  // C2 把自然收尾前后的申请当成连续三次相同工具调用，无法接收阻塞总结。
  verdict(blocked.status === "PAUSED" && blocked.goal?.status === "BLOCKED" &&
    blocked.goal.continuations === 2 && blocked.turnCount === 6,
  "C2 两次验收未通过后，允许模型带阻塞依据交还用户");

  section("D. 相同调用与真实观察变化");
  const cycle = await segment("重复读取同四份原文", repeat(16, (i) => [
    call("read_file", { path: names[i % names.length] }),
  ]));
  // D1 将目标的最大检测周期退回三批，完整四批的循环将继续。
  verdict(cycle.terminal === "NO_PROGRESS" && cycle.turnCount === 12,
    "D1 没有总结时，四批相同观察重复三次也会止损");

  const live = await segment("同一原文每轮都有新编号", [
    ...repeat(16, () => [call("read_file", { path: "live.txt" })]), report("complete", "T16.1"), end,
  ], {
    beforeTurn(n) {
      if (n <= 16) writeFileSync(join(workspace.root, "live.txt"), "编号 " + n);
    },
  });
  // D2 将上面写入的编号改为固定值，第三批后中止。
  verdict(live.goal?.status === "COMPLETE" && live.turnCount === 18,
    "D2 文件内容确有变化时，同一读取操作可以持续到完成");

  section("E. 等待与忙轮询");
  const waits = () => [
    ...repeat(14, () => [call("agenttool", { action: "wait", agentId: "test", timeoutMs: 2_000 })]),
    call("read_file", { path: "a.txt" }), report("complete", "T15.1"), end,
  ];
  const busy = await segment("未实际等待", waits(), { elapsedMs: 0 });
  const waited = await segment("每次实际等待一秒", waits(), { elapsedMs: 1_000 });
  // E1 去掉一秒的等待阈值，忙轮询也会被豁免。改为大于一秒则第二组也会被拦下。
  verdict(busy.terminal === "NO_PROGRESS" && busy.turnCount === 12 &&
    waited.goal?.status === "COMPLETE" && waited.turnCount === 17,
  "E1 只有达到时长阈值的在途回执豁免空转计数");
}, workspace.cleanup);

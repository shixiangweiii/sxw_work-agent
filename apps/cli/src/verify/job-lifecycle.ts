/** 脚本模型 + 假作业，真实 compose、控制工具、事件、预算、配对与 SQLite。无外部服务。 */
import { setImmediate as tick } from "node:timers/promises";
import {
  CollectingTraceSink, findOrphanResults, findUnpairedToolUses, makeError, readRunFacts,
  type ToolExecutionOutcome,
} from "@workagent/harness-runtime";
import {
  CommonToolHandler, CommonVerifier, manageProcessSnapshot, runShellSnapshot, statSnapshot,
} from "@workagent/tools-common";
import { projectTimeline } from "../../../workagent-service/src/projection.js";
import { compose } from "../compose.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const ws = tempWorkspace();
const launch = (id = "start") => ({ name: "run_shell", toolCallId: id, input: { command: "echo fixture" } });
const pending = (toolCallId: string, yieldMs = 1_000) => ({
  name: "manage_process", toolCallId, input: { action: "wait", process_id: "", yield_time_ms: yieldMs },
});
const ordinary = { name: "stat", toolCallId: "ordinary", input: { path: "fixture.txt" } };
const finish = { toolCalls: [], text: "已结束" };
const abortResult = (): ToolExecutionOutcome => ({
  ok: false, output: "partial-output", sideEffectState: "UNKNOWN",
  error: makeError({
    code: "JOB_STOPPED", category: "CANCELLED", source: "TOOL_HANDLER",
    retryability: "NEVER", sideEffectState: "UNKNOWN", safeMessage: "作业停止，副作用待确认",
  }),
});

/** 每个作业由测试控制完成时机。清理延迟一个事件循环，区分发出 abort 和真正等到回收。 */
function fixture(script: ScriptedTurn[]) {
  const trace = new CollectingTraceSink();
  const model = new ScriptedModelPort(script);
  const control = new CommonToolHandler();
  const state = { started: 0, stopped: 0, cleaned: 0, ordinary: 0, ordinaryAborted: false, ordinaryClean: false };
  let complete = () => {};
  const env = compose({
    workspaceRoot: ws.root, dbPath: ":memory:", trace, modelPortOverride: model,
    tools: [runShellSnapshot, manageProcessSnapshot, statSnapshot],
    approvalDecider: async () => ({ approved: true, decidedBy: "HUMAN" }),
    portOverrides: {
      verification: new CommonVerifier(),
      tools: {
        async execute(action, ctx) {
          if (action.toolName === "stat") {
            state.ordinary++;
            if (action.toolCallId === "unsubscribe") {
              const stop = new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => {
                state.ordinaryAborted = true;
                resolve();
              }, { once: true }));
              ctx.onProgress("普通工具仍未退出");
              await stop;
              await tick();
              state.ordinaryClean = true;
            }
            return { ok: true, output: "observed", sideEffectState: "NO_EFFECT" };
          }
          if (action.toolName === "manage_process") {
            const response = control.execute(action, ctx);
            // 此时真正的 wait 已挂起。到达该事件时由消费方插话或取消。
            if (action.toolCallId === "hold") ctx.onProgress("等待中");
            return response;
          }
          return ctx.jobs!.start({
            description: "门控作业", timeoutMs: 5_000,
            snapshot: () => ({ stdoutBytes: 0, stderrBytes: 0, stdout: "", stderr: "", truncated: false }),
            async run(signal) {
              state.started++;
              await new Promise<void>((resolve) => {
                complete = resolve;
                if (signal.aborted) resolve();
                else signal.addEventListener("abort", () => resolve(), { once: true });
              });
              if (signal.aborted) state.stopped++;
              await tick();
              state.cleaned++;
              return signal.aborted ? abortResult() : { ok: true, output: "final-output", sideEffectState: "APPLIED" };
            },
          }, 0);
        },
      },
    },
  });
  const id = () => trace.events[0]!.runId;
  async function records() {
    const messages = await env.ports.transcript.rebuildMessages(id());
    const results = messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    const paired = !findUnpairedToolUses(messages).length && !findOrphanResults(messages).length &&
      new Set(results.map((r) => r.toolCallId)).size === results.length;
    return { paired, results, facts: readRunFacts(await env.ports.transcript.readAll(id()))! };
  }
  return {
    ...env, model, trace, state, id, records, complete: () => complete(),
    start: () => env.runtime.start(env.makeRunSpec("验证作业生命周期")),
  };
}

async function uncollected() {
  section("A. 同批后项可能依赖未完成的命令，模型提前收尾");
  const c = fixture([{ toolCalls: [launch(), ordinary] }, finish]);
  try {
    for await (const _ of c.start()) { /* 执行到模型主动结束 */ }
    const { paired, results, facts } = await c.records();
    const attempts = c.trace.byType("AttemptCompleted").map((e) => e.payload.status);
    fact("执行状态及配对数", [attempts.join("/"), results.length]);
    // A1 删除 settle-batch.ts 的 if (outcome.pendingJobId) 分支中的 skipRemaining = true。
    verdict(attempts.join() === "YIELDED" && !c.state.ordinary && paired && results.length === 2 &&
      results[1]?.toolCallId === "ordinary" && results[1].isError && results[1].content.includes("SKIPPED"),
    "A1 长命令已让出，同批后项未投递，两个调用都有唯一回执");
    fact("最终结算及回收数", [facts.finalOutcome?.kind, c.state.cleaned]);
    // A2 删除 run-loop.ts 的 closeJobs 追加 jobs.pending() 的一行。
    verdict(facts.finalOutcome?.kind === "COMPLETED_WITH_LIMITS" &&
      facts.recoveryItems.some((i) => i.toolCallId === "start" && i.sideEffectState === "UNKNOWN") &&
      !facts.pendingJobs?.length && c.state.stopped === 1 && c.state.cleaned === 1,
    "A2 未收取的作业不能判成功，保留未知副作用并回收");
    const entries = await c.ports.transcript.readAll(c.id());
    const activity = projectTimeline({ entries, events: c.trace.events }).find((e) =>
      e.kind === "TOOL_ACTIVITY" && e.toolCallId === "start");
    // A3 去掉 JOB_CLOSED 元数据中的 preview，原工具回执仍在，但看不到收尾前的诊断。
    verdict(activity?.kind === "TOOL_ACTIVITY" && activity.jobCloseout?.preview === "partial-output" &&
      activity.jobCloseout.outcome === "JOB_STOPPED" && activity.result?.includes("RUNNING") === true,
    "A3 绑定原工具回执的独立收尾证据可查，未向模型伪造第二份结果");
  } finally { c.db.close(); }
}

async function whileWaiting(cancel: boolean) {
  const hold = pending("hold", 3_000);
  const collect = pending("collect");
  const c = fixture([{ toolCalls: [launch()] }, { toolCalls: [hold] }, { toolCalls: [collect] }, finish]);
  let fallback: NodeJS.Timeout | undefined;
  try {
    let steered: string | undefined;
    let alive = false;
    for await (const e of c.start()) {
      if (e.type === "LoopContinued" && !hold.input.process_id) {
        const snapshot = await c.runtime.inspect(e.runId);
        hold.input.process_id = collect.input.process_id = snapshot?.jobs[0]?.id ?? "";
      }
      if (e.type === "ToolProgress" && e.payload.note === "等待中") {
        if (cancel) c.runtime.cancel(e.runId);
        else {
          steered = c.runtime.interject(e.runId, "先核实范围");
          // 插话未能唤醒时，作业会自行完成。单看 reason 可能把等待耗尽后的回包误判为立即唤醒。
          fallback = setTimeout(c.complete, 1_000);
        }
      }
      if (e.type === "InterjectionAccepted") {
        alive = (await c.runtime.inspect(e.runId))?.jobs[0]?.status === "RUNNING";
        c.complete();
      }
    }
    const { paired, results } = await c.records();
    const end = c.trace.byType("LoopTerminated")[0]?.payload.outcome;
    const calls = results.map((r) => r.toolCallId).join();
    fact(cancel ? "取消时配对与结算" : "插话时配对与结算", [calls, end?.kind]);
    if (cancel) {
      // B2 把 SegmentJobs.collect 返回终态时的 this.entries.delete(id) 改成仅未取消时删除。
      verdict(c.state.stopped === 1 && c.state.cleaned === 1 && end?.kind === "CANCELLED" &&
        paired && calls === "start,hold" && results[1]?.isError === true && results[1].content.includes("partial-output") &&
        end.recoveryItems.length === 1 && end.recoveryItems[0]?.sideEffectState === "UNKNOWN",
      "B2 等待中取消会回收作业，留下一份不完整结果和一项未知副作用");
    } else {
      // B1 去掉 jobs.ts 中对插话信号的 abort 监听，作业会在该等待中先结束。
      verdict(!!steered && alive && c.state.stopped === 0 && c.state.started === 1 && c.state.cleaned === 1 &&
        paired && calls === "start,hold,collect" && results[1]!.content.includes("INTERJECTION") &&
        results[2]!.content === "final-output" && end?.kind === "SUCCESS" &&
        JSON.stringify(c.model.requestBodies[2]).includes("先核实范围"),
      "B1 插话唤醒在途 wait，下一轮收到用户消息，同一作业可继续收取终态且配对唯一");
    }
  } finally {
    clearTimeout(fallback);
    c.db.close();
  }
}

async function consumerExit() {
  section("C. 在普通工具的进度处关闭订阅");
  const c = fixture([{ toolCalls: [{ ...ordinary, toolCallId: "unsubscribe" }] }]);
  try {
    for await (const e of c.start()) if (e.type === "ToolProgress") break;
    fact("取消已送达 / 工具已清理", [c.state.ordinaryAborted, c.state.ordinaryClean]);
    // C1 去掉 SegmentJobs.close 中等待 active 的展开，异步清理将晚于生成器返回。
    verdict(c.state.ordinaryAborted && c.state.ordinaryClean,
      "C1 订阅者提前退出时，普通在途工具在执行段释放前已经处理取消并完成异步清理");
  } finally { c.db.close(); }
}

async function recovery() {
  section("D. 启动结果配对后退出，重开同一 SQLite 数据的执行段");
  const stale = pending("stale");
  const c = fixture([{ toolCalls: [launch()] }, { toolCalls: [stale] }, finish]);
  try {
    for await (const e of c.start()) if (e.type === "LoopContinued") {
      stale.input.process_id = (await c.runtime.inspect(e.runId))?.jobs[0]?.id ?? "";
      break;
    }
    const before = await c.records();
    for await (const _ of c.runtime.resume(c.id())) { /* 不允许重发命令 */ }
    const blocked = await c.ports.runs.getStatus(c.id()) === "RECOVERY_REQUIRED" && c.model.turnsConsumed === 1;
    fact("已配对 / 旧句柄数 / 恢复阻塞", [before.paired, before.facts.pendingJobs?.length, blocked]);
    if (blocked) {
      const recoveryCheckpointId = (await c.runtime.inspect(c.id()))?.recoveryCheckpointId;
      for await (const _ of c.runtime.resume(c.id(), { recoveryCheckpointId, recoveryDecision: "CONTINUE" })) { /* 显式决策 */ }
    }
    const after = await c.records();
    // D1 把 facade/index.ts 中 priorFacts.pendingJobs ?? [] 改成 []，恢复会越过人工核实。
    verdict(before.paired && before.facts.pendingJobs?.length === 1 && !!stale.input.process_id && blocked &&
      c.state.started === 1 && c.state.cleaned === 1 && after.paired && after.results.length === 2 &&
      JSON.stringify(c.model.requestBodies[1]).includes("句柄已失效") &&
      after.results[1]?.isError === true && after.results[1].content.includes("TOOL_JOB_INVALID"),
    "D1 恢复必须先核实已配对的后台作业，继续后旧句柄失效，原命令未被重放");
  } finally { c.db.close(); }
}

async function repeatedLaunches() {
  section("E. 同一作业的静默轮询与重复启动");
  const polls = [pending("poll1", 0), pending("poll2", 0), pending("poll3", 0)];
  const c = fixture([{ toolCalls: [launch()] }, ...polls.map((call) => ({ toolCalls: [call] })),
    { toolCalls: [launch("again")] }, { toolCalls: [launch("third")] }, finish]);
  try {
    for await (const e of c.start()) if (e.type === "LoopContinued" && !polls[0]!.input.process_id) {
      const id = (await c.runtime.inspect(e.runId))?.jobs[0]?.id ?? "";
      for (const poll of polls) poll.input.process_id = id;
    }
    const detected = c.trace.byType("NoProgressDetected")[0]?.payload.toolName;
    fact("已启动 / 已清理 / 被拦截的循环", [c.state.started, c.state.cleaned, detected]);
    // E1 删除 progress-guard.ts 的 || registry.get(a.toolName)?.definition.backgroundControl。
    verdict(c.state.started === 3 && c.state.cleaned === 3 && detected === "run_shell" &&
      c.trace.byType("ProgressWarning").length === 1 && (await c.records()).paired,
    "E1 等待同一作业不会误杀，静默等待也不能抹去重复启动的记录");
  } finally { c.db.close(); }
}

await runVerify(async () => {
  banner("作业生命周期", "让出后会不会越过依赖、漏结算、重复投递或丢失取消？");
  await uncollected();
  section("B. 在可中断等待的同一位置插话和取消");
  await whileWaiting(false);
  await whileWaiting(true);
  await consumerExit();
  await recovery();
  await repeatedLaunches();
}, ws.cleanup);

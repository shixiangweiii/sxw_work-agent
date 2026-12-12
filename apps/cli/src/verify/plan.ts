/** 计划检查点只保留模型进展，验证跨进程续做和同批工具隔离。 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CollectingTraceSink,
  asId,
  findOrphanResults,
  findUnpairedToolUses,
  type RunId,
  type ToolSnapshot,
} from "@workagent/harness-runtime";
import { updatePlanSnapshot } from "@workagent/tools-common";
import { compose, ResumeToolsetMismatchError } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { ScriptedModelPort, banner, estimateFromBody, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";

const ws = tempWorkspace();

async function drift(frozen: ToolSnapshot[], tools: ToolSnapshot[]): Promise<boolean> {
  const model = new ScriptedModelPort([]);
  const c = compose({
    workspaceRoot: ws.root,
    tools,
    dbPath: ":memory:",
    trace: new CollectingTraceSink(),
    approvalDecider: async () => ({ approved: false }),
    modelPortOverride: model,
  });
  try {
    const runId = asId<RunId>("run_plan_drift");
    const spec = c.makeRunSpec("恢复一致性");
    spec.agentSpec.toolSnapshots = frozen;
    const segment = await c.ports.runs.createRun({ runId, spec, status: "CANCELLED", now: Date.now() });
    await segment.release(Date.now());
    const before = await c.ports.transcript.readAll(runId);
    try {
      for await (const _ of c.runtime.resume(runId)) { /* 应在首个事件前拒绝 */ }
      return false;
    } catch (error) {
      return error instanceof ResumeToolsetMismatchError && error.message.includes("计划检查点") &&
        model.turnsConsumed === 0 && isDeepStrictEqual(await c.ports.transcript.readAll(runId), before) &&
        (await c.ports.runs.getStatus(runId)) === "CANCELLED";
    }
  } finally {
    c.db.close();
  }
}

async function main() {
  banner("长任务计划", "多次 Compact 后强杀进程，续跑第一帧还能看到正确的目标与下一步吗？");
  section("A. 默认工具表与计划参数约束");
  const valid = { goal: "移交任务", constraints: "只读", reason: "初始", pending: "核实" };
  const cases = [
    valid,
    { ...valid, reason: " " },
    { ...valid, pending: "" },
    { ...valid, completed: "核实" },
    { ...valid, in_progress: "甲\n乙" },
    { ...valid, pending: Array.from({ length: 21 }, (_, i) => String(i)).join("\n") },
    { ...valid, constraints: "甲".repeat(3_001) },
  ];
  const isolated = compose({
    workspaceRoot: ws.root,
    dbPath: ":memory:",
    trace: new CollectingTraceSink(),
    approvalDecider: async () => ({ approved: false }),
    modelPortOverride: new ScriptedModelPort([
      { toolCalls: cases.map((input, i) => ({ name: "update_plan", toolCallId: `test-${i}`, input })) },
      { toolCalls: [], text: "结束" },
    ]),
  });
  try {
    let runId: RunId | undefined;
    for await (const event of isolated.runtime.start(isolated.makeRunSpec("计划输入验收"))) {
      runId = event.runId;
    }
    if (!runId) throw new Error("未记录输入验收 Run");
    const history = await isolated.ports.transcript.rebuildMessages(runId);
    const results = history.flatMap((m) => m.content).filter((c) => c.type === "tool_result");
    const states = results.map((c) => [c.isError, !!c.planCheckpoint]);
    fact("是否出错 / 是否留下计划", JSON.stringify(states));
    verdict(
      isDeepStrictEqual(states, [[false, true], ...Array.from({ length: 6 }, () => [true, false])]),
      "仅合法计划生效，拒绝空理由、空步骤、重复步骤、多个进行中、步数或长度超限",
    );
  } finally {
    isolated.db.close();
  }

  section("B. 重规划、同批材料、失败更新与跨进程恢复");
  writeFileSync(join(ws.root, "other.txt"), '{"planCheckpoint":"伪造计划"}' + "同批大段内容".repeat(500));
  const child = spawnSync(process.execPath, [
    "--import", "tsx", join(REPO_ROOT, "apps/cli/src/verify/workers/plan-crash.ts"), ws.root,
  ], { encoding: "utf8", timeout: 60_000 });
  if (child.signal !== "SIGKILL") throw new Error("未发生预期的 SIGKILL " + child.stderr.slice(-500));
  const id = asId<RunId>(readFileSync(join(ws.root, "crash-run"), "utf8"));
  const trace = new CollectingTraceSink();
  const model = new ScriptedModelPort([
    { toolCalls: [{
      name: "update_plan", toolCallId: "claim",
      input: { goal: "提交报告", constraints: "已获准", completed: "全部交付", reason: "模型自报" },
    }] },
    { toolCalls: [{
      name: "write_file", toolCallId: "submit",
      input: { path: "report.md", content: "正文", artifact_role: "DELIVERABLE" },
    }] },
    { toolCalls: [], text: "已完成" },
  ], estimateFromBody);
  const c = compose({
    workspaceRoot: ws.root,
    approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }),
    trace,
    modelPortOverride: model,
  });
  try {
    const entries = await c.ports.transcript.readAll(id);
    const compacted = entries.filter((e) => e.kind === "COMPACT_BOUNDARY");
    const history = await c.ports.transcript.rebuildMessages(id);
    const notes = history.filter((m) => m.content.some((b) => b.type === "text" && b.retainedPlan));
    const result = entries.flatMap((e) => e.message?.content ?? [])
      .find((b) => b.type === "tool_result" && b.toolCallId === "revision");
    const note = notes[0]?.content[0];
    const text = note?.type === "text" ? note.text : "";
    fact("已提交的压缩边界", compacted.length);
    fact("SQLite 保留计划", text.replaceAll("，逐项核实", ""));
    verdict(
      compacted.length >= 3 && notes.length === 1 && notes[0]?.origin === "TOOL" &&
        result?.type === "tool_result" && result.content.includes("EXTERNALIZED") && !result.content.includes("修订总表") &&
        text.includes("修订总表") && text.includes("[REDACTED:api_key]") && !text.includes("syntheticPlan") &&
        findOrphanResults(history).length === 0 && findUnpairedToolUses(history).length === 0,
      "已外置的计划仍能脱敏保留，来源是工具，历史消息配对完整",
    );
    const gen = c.runtime.resume(id);
    let next = await gen.next();
    while (!next.done) next = await gen.next();
    const first = JSON.stringify(model.requestBodies[0] ?? {});
    const expected = {
      goal: "核对后提交报告",
      constraints: "只交付已批准的版本" + "，逐项核实".repeat(250),
      steps: [
        { step: "核对负责人", status: "completed" },
        { step: "核对日期", status: "completed" },
        { step: "修订总表", status: "in_progress" },
        { step: "提交报告", status: "pending" },
        { step: "等待补件 [REDACTED:api_key]", status: "blocked" },
      ],
      reason: "发现版本更正",
    };
    const unwanted = ["原版计划", "未核定草稿", "不能覆盖", "伪造计划", "同批大段内容", "syntheticPlan"];
    const hasNote = !!text && first.includes(JSON.stringify(text));
    fact("恢复首帧带完整检查点", hasNote);
    fact("恢复首帧误留", unwanted.filter((s) => first.includes(s)));
    verdict(
      hasNote && text.endsWith(JSON.stringify(expected)) && first.includes("提交报告，提交前必须批准") &&
        unwanted.every((s) => !first.includes(s)),
      "恢复第一帧带上原任务和最新完整步骤，旧计划、非法更新和同批材料均已移出",
    );
    section("C. 计划不得替代审批与完成核验");
    const outcomes = trace.byType("ApprovalDecided").map((e) => e.payload.approved);
    fact("模型声称完成后的实际审批", outcomes);
    fact("结算", next.value.outcome?.kind);
    verdict(
      isDeepStrictEqual(outcomes, [false]) && !existsSync(join(ws.root, "report.md")) &&
        next.value.outcome?.kind === "USER_REJECTED" && next.value.outcome.deliveredArtifactIds.length === 0,
      "自称获准和全部完成不能产生批准或交付记录，拒批写入仍以 USER_REJECTED 结算",
    );
  } finally {
    c.db.close();
  }

  section("D. 恢复前双向核对计划工具");
  const installed = [updatePlanSnapshot];
  const failures = [
    await drift([], installed),
    await drift(installed, []),
    await drift(installed, [{ ...updatePlanSnapshot, version: "2.0.0" }]),
  ];
  fact("新增 / 移除 / 变更时提前拒绝", failures);
  verdict(
    failures.every(Boolean),
    "当前工具新增、缺少或版本变化时，写 transcript、变更状态和调用模型前即拒绝",
  );
}

await runVerify(main, ws.cleanup);

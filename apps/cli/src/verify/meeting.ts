/** Case 02 把外部世界和本地报告分开验收，模拟账号绝不接触宿主登录态。 */
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { CollectingTraceSink, DEFAULT_CONTEXT_POLICY, type ApprovalDecider, type RunEvent } from "@workagent/harness-runtime";
import { scenarios, first, second } from "../../../../eval/fixtures/meeting.js";
import { gradeMeeting, type Evidence } from "../../../../eval/graders/meeting.js";
import { runMeeting } from "../../../../eval/suite/meeting-case.js";
import { compose, prepareDwsTools } from "../compose.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict } from "./harness.js";
import { verifyMeetingFiles } from "./meeting-files.js";

const ws = tempWorkspace();
const only = process.argv[2];
async function matrix() {
  const trials = [];
  for (const scenario of scenarios) {
    const trial = await runMeeting(join(ws.root, scenario), scenario, { endpoint: "bailian" });
    trials.push(trial);
    fact(scenario, JSON.stringify([trial.outcome, trial.checks, trial.writes, trial.compactions, trial.pausedAt]));
  }
  // 破坏首笔任务截止时间或删除恢复继续分支，远端账本、回执与状态至少一项不符。
  verdict(new Set(trials.map((r) => r.firstQuery)).size === scenarios.length &&
    trials.every((r) => r.passed && r.compactions > 0 && r.registered && r.plans >= 1 &&
      r.outcome === (r.scenario === "normal" ? "SUCCESS" : "COMPLETED_WITH_LIMITS")),
    "四份隔离账户与真实文件在压缩后完成，正常、拒批、丢回执、缺页分别写入 2/1/2/0 笔，未核实时暂停");
  const partialRoot = join(ws.root, "partial");
  const partial: Evidence = {
    workspace: join(partialRoot, "office"),
    ...JSON.parse(readFileSync(join(partialRoot, "evidence.json"), "utf8")),
  };
  // 分别去掉 query 中的调用次数或未满足声明条件，会放过对应的伪造记录。
  const retried = gradeMeeting({ ...partial, steps: [...partial.steps, "!dws_todo_open"] });
  const undeclared = gradeMeeting({ ...partial, steps: partial.steps.filter((s) => s !== "declare_unmet") });
  fact("缺页后重试、遗漏声明能否通过", [retried.passed, undeclared.passed]);
  verdict(gradeMeeting(partial).passed && !retried.checks.query && !undeclared.checks.query,
    "清单不完整必须停止查询并明确声明未满足的要求，报告正确不能掩盖流程偏差");
  const root = join(ws.root, "normal");
  const workspace = join(root, "office");
  const baseline: Evidence = { workspace, ...JSON.parse(readFileSync(join(root, "evidence.json"), "utf8")) };
  const report = join(workspace, "report.json");
  const plan = join(workspace, "plan.md");
  const original = readFileSync(report, "utf8");
  const originalPlan = readFileSync(plan, "utf8");
  const conditions = {
    ledger: (e: Evidence) => { e.after[1]!.dueTime = 0; },
    approval: (e: Evidence) => { e.decisions[0]!.approved = false; },
    artifacts: (e: Evidence) => { e.artifacts[0]!.role = "INTERMEDIATE"; },
    sequence: (e: Evidence) => { e.steps = e.steps.filter((s) => s !== "update_plan"); },
    query: (e: Evidence) => { e.commands.pop(); },
    receipt: () => writeFileSync(report, original.replace(baseline.before.taskId, "forged")),
    plan: () => writeFileSync(plan, originalPlan.replace(first.title, "伪造")),
    exclusions: () => writeFileSync(report, original.replace("skipped", "created")),
    inputs: () => writeFileSync(join(workspace, "minutes.md"), ""),
    recovery: (e: Evidence) => { e.pausedAt = 1; },
  };
  const caught = [];
  for (const [name, mutate] of Object.entries(conditions)) {
    const tampered = structuredClone(baseline);
    mutate(tampered);
    const grade = gradeMeeting(tampered);
    if (!grade.passed && !grade.checks[name as keyof typeof conditions]) caught.push(name);
    writeFileSync(report, original);
    writeFileSync(plan, originalPlan);
  }
  fact("识别的单项伪造", caught.join(", "));
  verdict(caught.length === Object.keys(conditions).length, "独立判定逐项识别伪造账本、假 ID、错误时间、遗漏审批和其他偏差");
}

async function gate() {
  section("申请提前、同批多笔、篡改计划或漏清单时不能提示人批准，也不能写入");
  const root = join(ws.root, "guard");
  await runMeeting(root, "normal");
  const workspaceRoot = join(root, "office");
  const dws = await prepareDwsTools(join(root, "config"));
  const plan = readFileSync(join(workspaceRoot, "plan.md"), "utf8");
  const read = (path: string) => ({ name: "read_file", input: { path } });
  const open = { name: "dws_todo_open", input: {} };
  const save = { name: "update_plan", input: { goal: "交接", reason: "新增", constraints: "本人", pending: "核实" } };
  const deliver = { name: "write_file", input: { path: "plan.md", content: plan, artifact_role: "DELIVERABLE" } };
  const create = { name: "dws_todo_create_self", input: first };
  const setup = [[read("minutes.md"), read("corrections.md")], [save]];
  const requests = [
    [...setup, [open], [create]],
    [...setup, [deliver], [create]],
    [...setup, [open], [deliver], [create, { ...create, input: second }]],
    [...setup, [open], [deliver], [{ ...create, input: { ...first, due_at: second.due_at } }]],
    [...setup, [open], [deliver], [create]],
    [...setup, [open], [deliver], [create], [create]],
  ];
  const results = [];
  for (const [index, batches] of requests.entries()) {
    let approvals = 0;
    const decide: ApprovalDecider = async (action) => {
      if (action.toolName === create.name) {
        approvals++;
        if (index === 5) return { approved: false, decidedBy: "HUMAN" };
      }
      return { approved: true, decidedBy: "HUMAN" };
    };
    // 相同长度的篡改，要求检查原始字节哈希。
    const trace = new CollectingTraceSink();
    const c = compose({ meeting: true, workspaceRoot, dws, trace, approvalDecider: decide,
      dbPath: ":memory:", modelPortOverride: new ScriptedModelPort(batches.map((batch, i) => ({
        toolCalls: batch.map((step, j) => ({ ...step, toolCallId: "step-" + i + "-" + j })),
      }))),
    });
    try {
      for await (const e of c.runtime.start(c.makeRunSpec("模拟跳过计划"))) {
        if (index === 4 && e.type === "ArtifactVerified") writeFileSync(join(workspaceRoot, "plan.md"), plan.replace("跟进", "变动"));
      }
      results.push([approvals, trace.byType("ApprovalDecided").filter((e) =>
        !e.payload.approved && e.payload.decidedBy === "UNDECLARED").length]);
    } finally { c.db.close(); }
  }
  fact("真实审批回调数与前置拒绝数", JSON.stringify(results));
  verdict(results.every(([asks, blocks], i) => asks === (i === 5 ? 1 : 0) && blocks === 1),
    "旧文件、无清单、多笔、改期、等长篡改及拒批后再提均在人工确认前被挡住");
  // 冻结同一组工具名但切掉 Case 的约束包装，不能被普通入口恢复。
  const c = compose({ meeting: true, workspaceRoot, dws, trace: new CollectingTraceSink(),
    dbPath: ":memory:", approvalDecider: async () => ({ approved: false }),
    modelPortOverride: new ScriptedModelPort([{ toolCalls: [] }]),
  });
  try {
    const spec = c.makeRunSpec("中断");
    const gen = c.runtime.start(spec);
    const ev = (await gen.next()).value as RunEvent;
    const other = compose({ workspaceRoot, dws, sharedDb: c.db, trace: new CollectingTraceSink(),
      tools: c.tools.filter((t) => !t.definition.name.startsWith("dws_")),
      modelPortOverride: new ScriptedModelPort([]), approvalDecider: async () => ({ approved: false }),
    });
    let message = "";
    try { await other.runtime.resume(ev.runId).next(); } catch (error) { message = String(error); }
    fact("切换入口", message);
    verdict(message.includes("冻结的任务类型"), "相同工具名也不能换装配取消会后跟进的文件和审批限制");
  } finally { c.db.close(); }
}

async function versions() {
  section("审批依据必须来自同一版本，审批等待时仍要复查");
  const root = join(ws.root, "versions");
  await runMeeting(root, "normal");
  const workspaceRoot = join(root, "office");
  const dws = await prepareDwsTools(join(root, "config"));
  const material = join(workspaceRoot, "corrections.md");
  const planPath = join(workspaceRoot, "plan.md");
  const plan = readFileSync(planPath, "utf8");
  const rows: Record<string, number[]> = {};
  for (const mode of ["paged", "external", "gap", "pastEnd", "mixed", "incomplete", "changeInput", "changePlan",
    "longReverse", "longGap", "longMixed", "longHead"]) {
    const reset = (name: string, value: object) => writeFileSync(join(root, name), JSON.stringify(value));
    reset("state", { writes: 0, todos: [] });
    reset("control", { mode: mode === "incomplete" ? "partial" : "normal" });
    const long = mode.startsWith("long");
    const body = "更正".repeat(10_250);
    const changed = body.slice(0, -2) + "撤销";
    writeFileSync(material, long ? body : "更正 A\n更正 B\n更正 C");
    let approvals = 0;
    const page = (start_line: number, limit: number) =>
      ({ name: "read_file", input: { path: "corrections.md", start_line, limit } });
    // 单行 20500 字超过单次预算。先取后半再取前半，重叠可合并；只取尾部 100 字则中间有缺口。
    const tail = { name: "read_file", input: {
      path: "corrections.md", start_line: 1, line_offset: mode === "longGap" ? 20_400 : 8_000,
      source_hash: createHash("sha256").update(mode === "longMixed" ? changed : body).digest("hex"),
    } };
    const fragments = mode === "longReverse" ? [tail, page(1, 1)]
      : mode === "longHead" ? [page(1, 1)] : [page(1, 1), tail];
    const open = { name: "dws_todo_open", input: {} };
    const calls = [
      { name: "read_file", input: { path: "minutes.md" } },
      ...(long ? fragments : [page(mode === "pastEnd" ? 99 : 1, mode === "gap" ? 1 : 2), page(3, 1)]),
      { name: "update_plan", input: { goal: "交接", constraints: "本人", reason: "核对资料", pending: "跟进" } },
      open, ...(mode === "incomplete" ? [open] : []),
      { name: "write_file", input: { path: "plan.md", content: plan, artifact_role: "DELIVERABLE" } },
      { name: "dws_todo_create_self", input: first },
    ];
    const c = compose({
      workspaceRoot, dws, meeting: true, trace: new CollectingTraceSink(), dbPath: ":memory:",
      contextPolicy: mode === "external" ? { ...DEFAULT_CONTEXT_POLICY, inlineToolResultLimitTokens: 40 } : undefined,
      modelPortOverride: new ScriptedModelPort(calls.map((call, i) => ({
        toolCalls: [{ ...call, toolCallId: "test-" + i }],
      }))),
      approvalDecider: async (action) => {
        if (action.toolName === "dws_todo_create_self") {
          approvals++;
          if (mode === "changeInput") writeFileSync(material, "撤销 A\n更正 B\n更正 C");
          if (mode === "changePlan") writeFileSync(planPath, plan.replace("跟进", "取消"));
        }
        return { approved: true, decidedBy: "HUMAN" };
      },
    });
    try {
      let reads = 0;
      for await (const e of c.runtime.start(c.makeRunSpec("模拟审批期间修改计划"))) {
        if (e.type !== "AttemptCompleted") continue;
        if (++reads === 2 && mode === "mixed") writeFileSync(material, "撤销 A\n更正 B\n更正 C");
        if (reads === 2 && mode === "longMixed") writeFileSync(material, changed);
        if (mode === "incomplete" && e.payload.status === "FAILED") reset("control", { mode: "normal" });
      }
      rows[mode] = [approvals, JSON.parse(readFileSync(join(root, "state"), "utf8")).writes];
    } finally { c.db.close(); }
  }
  fact("审批次数、实际创建笔数", JSON.stringify(rows));
  // 反例分别为取消缺页判断、去掉查询失败后的停写和取消批准后的复核。
  // completeVersion 检查缺口时只按行号比较会漏掉 longGap，去掉同版过滤会放行 longMixed。
  verdict(isDeepStrictEqual(rows, {
    paged: [1, 1], external: [1, 1], gap: [0, 0], pastEnd: [0, 0], mixed: [0, 0],
    incomplete: [0, 0], changeInput: [1, 0], changePlan: [1, 0],
    longReverse: [1, 1], longGap: [0, 0], longMixed: [0, 0], longHead: [0, 0],
  }), "完整分页和结果外置可提交，漏页、越过末页、混用版本、清单不全和审批中换文件均不写入");
}

async function verify() {
  banner("Case 02", "从更正到审批，再到可核对的交接");
  if (!only || only === "matrix") await matrix();
  if (!only || only === "gate") await gate();
  if (!only || only === "versions") await versions();
  if (!only || only === "files") await verifyMeetingFiles();
}

void runVerify(verify, ws.cleanup);

/** 实测四种文件观察、恢复时的权限冻结，以及只读纠错和控制动作是否仍会误触保护。 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CollectingTraceSink, type RunId, type ToolExecutionContext } from "@workagent/harness-runtime";
import { executeEditFile } from "../../../../tools/common/src/fs/edit-file.js";
import { executeListDir } from "../../../../tools/common/src/fs/list-dir.js";
import { executeStat } from "../../../../tools/common/src/fs/stat.js";
import { executeSearch } from "../../../../tools/common/src/fs/search.js";
import { executeReadFile } from "../../../../tools/common/src/fs/read-file.js";
import { WorkspaceHosts } from "../../../workagent-service/src/workspace-hosts.js";
import { compose, type ComposeOptions } from "../compose.js";
import { parseReadScope } from "../entry-args.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const temp = tempWorkspace();
const root = join(temp.root, ".workagent-eval", "office");
const external = join(temp.root, "other");
const catalog = loopbackModelCatalog(temp.root, "bailian", {
  bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
});
let serial = 0;
const call = (name: string, input: object): ScriptedTurn =>
  ({ toolCalls: [{ toolCallId: "scope-" + ++serial, name, input }] });
const batch = (...turns: ScriptedTurn[]): ScriptedTurn => ({ toolCalls: turns.flatMap((t) => t.toolCalls) });
const read = (path = "doc.txt") => call("read_file", { path });
const plan = (open = false) => call("update_plan", {
  goal: "核对原文", constraints: "只读", reason: "检查 " + serial, [open ? "in_progress" : "completed"]: "读取原件",
});
const notes = () => call("update_notes", { findings: "核对 " + serial });
const report = () => call("update_goal", { status: "complete", evidence: "已核对原文", receipts: "T1.1" });
const end = { text: "已核对", toolCalls: [] };

type Settings = Partial<Pick<ComposeOptions, "readScope" | "executionPrivilege" | "approvalDecider" | "memory">>;

function open(script: ScriptedTurn[], settings: Settings = {}) {
  const model = new ScriptedModelPort(script);
  const trace = new CollectingTraceSink();
  const c = compose({
    workspaceRoot: root, modelPortOverride: model, trace,
    approvalDecider: async () => ({ approved: true }), preparedEndpoint: catalog.get("bailian"),
    ...settings,
  });
  return { c, model, trace };
}

async function run(script: ScriptedTurn[], opts: Settings & {
  goal?: boolean; resume?: RunId; cutAt?: number; cutOn?: "ActionRejected" | "ActionBatchSettled" | "LoopContinued"; cancelApproval?: boolean;
} = {}) {
  const { goal, resume, cutAt, cutOn = "LoopContinued", cancelApproval, ...settings } = opts;
  const { c, model, trace } = open(script, settings);
  try {
    const spec = c.makeRunSpec(goal ? "/goal 核对原文" : "核对原文");
    spec.budgetPolicy.mode = "UNLIMITED";
    let terminal: string | undefined;
    for await (const event of resume ? c.runtime.resume(resume) : c.runtime.start(spec)) {
      if (event.type === "LoopTerminated") terminal = event.payload.terminal.reason;
      if (cancelApproval && event.type === "ApprovalRequested") c.runtime.cancel(event.runId);
      if (event.type === cutOn && model.turnsConsumed === cutAt) break;
    }
    const id = resume ?? trace.events[0]!.runId;
    const state = (await c.runtime.inspect(id))!;
    const messages = await c.ports.transcript.rebuildMessages(id);
    const results = messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");
    const notices = messages.flatMap((m) => m.origin === "RUNTIME" ? m.content.flatMap((b) => b.type === "text" ? [b.text] : []) : []);
    return {
      id, terminal, results, notices, turns: state.turnCount, failures: state.consecutiveFailures,
      warnings: trace.byType("ProgressWarning").length, rejected: trace.byType("ActionRejected").length,
      attempts: trace.byType("AttemptStarted").length, goal: state.goal, bodies: model.requestBodies,
      approvals: trace.byType("ApprovalRequested").length,
      hard: trace.byType("BudgetHardLimitReached")[0]?.payload.axis,
      branches: trace.byType("ResumeUnpairedToolUse").map((event) => event.payload.branch),
    };
  } finally { c.db.close(); }
}

async function scopes() {
  section("A. 策略、执行器与工作区切换");
  const invalid = [["--read-scope", "other"], ["--read-scope", "host", "--read-scope", "workspace"]];
  const rejected = invalid.filter((args) => {
    try { parseReadScope(args); return false; } catch { return true; }
  });
  const scope = parseReadScope(["--read-scope", "workspace"]);
  const outside = () => batch(read(join(external, "0.txt")), call("stat", { path: "../../other/0.txt" }),
    call("list_dir", { path: "link" }), call("search", { path: "link", pattern: "OUTSIDE" }));
  const inside = batch(read(), call("stat", { path: "doc.txt" }), call("list_dir", { path: "." }),
    call("search", { path: ".", pattern: "INSIDE" }));
  const strict = await run([inside, outside(), end], { readScope: scope });
  const host = await run([outside(), end]);
  fact("workspace 执行/拒绝、host 执行", [strict.attempts, strict.rejected, host.attempts]);
  // A1 注入：policy.ts 把 workspace 的只读拦截条件改成 false，拒绝将发生在派发后。
  verdict(rejected.length === 2 && parseReadScope([]) === "host" &&
    strict.attempts === 4 && strict.rejected === 4 && strict.results.slice(0, 4).every((r) => !r.isError) &&
    strict.results.slice(4).every((r) => r.isError && r.content.includes("POLICY_READ_SCOPE") && r.content.includes("NOT_STARTED")) &&
    strict.results[2]!.content.includes("TOOL_READ_SCOPE") && !JSON.stringify(strict.bodies).includes("OUTSIDE-CANARY") &&
    host.attempts === 4 && host.results.every((r) => !r.isError) && host.results[0]?.content.includes("OUTSIDE-CANARY") === true,
  "A1 四工具可访问评测目录内自身工作区，workspace 在执行前拒绝绝对、相对和换链越界，host 仍可跨目录读取");

  const ctx: ToolExecutionContext = {
    workspaceRoot: root, readScope: scope, executionPrivilege: "UNRESTRICTED", timezone: "Asia/Shanghai",
    signal: new AbortController().signal, onProgress() {},
  };
  const direct = await Promise.all([executeReadFile({ path: "link/0.txt" }, ctx), executeStat({ path: "link" }, ctx),
    executeListDir({ path: "link" }, ctx), executeSearch({ path: "link", pattern: "OUTSIDE" }, ctx)]);
  fact("绕过提案层直调执行器", direct.map((r) => r.error?.code));
  // A2 注入：fs-common.ts 的 readScopeRefusal 直接放行。
  verdict(direct.every((r) => !r.ok && r.error?.code === "TOOL_READ_SCOPE" && r.sideEffectState === "NO_EFFECT"),
    "A2 文件执行器独立检查真实目标，执行特权不放宽文件读取范围");

  const paused = await run([read()], { readScope: scope, cutAt: 1 });
  const mismatch = open([end], { readScope: "host" });
  let denied = false;
  try {
    for await (const _ of mismatch.c.runtime.resume(paused.id)) { /* 漂移须在首事件前拒绝 */ }
  } catch (error) {
    denied = String(error).includes("--read-scope workspace");
  } finally { mismatch.c.db.close(); }
  const resumed = denied && await run([outside(), end], { readScope: scope, resume: paused.id });
  fact("漂移被拒 / 原范围恢复后拒绝调用数", [denied, resumed && resumed.rejected]);
  // A3 注入：facade/index.ts 删去 checkResume 内 assertReadScopeMatches。
  verdict(resumed && mismatch.model.turnsConsumed === 0 && resumed.rejected === 4 && resumed.attempts === 0,
    "A3 跨进程漂移不改状态，按冻结范围恢复仍拒绝越界");

  const model = new ScriptedModelPort([read(join(external, "0.txt")), end]);
  const hosts = new WorkspaceHosts({
    registryFile: join(temp.root, "workspaces.json"), modelCatalog: catalog,
    readScope: scope, composeOverrides: { modelPortOverride: model }, bootstrap: { path: join(temp.root, "start") },
  });
  try {
    const next = hosts.create(join(temp.root, "next"));
    if (!next.entry || !(await hosts.switchTo(next.entry.id)).ok) throw new Error("无法切换到第二个工作区");
    const host = hosts.host();
    const { runId } = await host.startRun("核对原文");
    for (let i = 0; i < 200 && host.hasLiveRun(); i++) await delay(10);
    const detail = await host.history.detail(runId);
    fact("切换后服务与冻结范围", [host.info().readScope, detail?.spec.readScope]);
    // A4 注入：workspace-hosts.ts 删去 spawn 的 readScope 透传。
    verdict(host.info().readScope === scope && detail?.spec.readScope === scope &&
      JSON.stringify(model.requestBodies[1]).includes("POLICY_READ_SCOPE"),
    "A4 Web 切换工作区后服务声明、冻结明细和模型可见拒绝保持一致");
  } finally { await hosts.close(); }

  const edit = { path: join(external, "edit.txt"), old_string: "原稿", new_string: "改稿" };
  writeFileSync(edit.path, edit.old_string);
  const restricted = { readScope: scope, executionPrivilege: "UNRESTRICTED" as const };
  const refused = await run([call("edit_file", edit), end], restricted);
  const before = readFileSync(edit.path, "utf8");
  const guarded = await executeEditFile(edit, ctx);
  const after = readFileSync(edit.path, "utf8");
  const allowed = await run([call("edit_file", edit), end], { executionPrivilege: "UNRESTRICTED" });
  fact("越界编辑审批/执行、host 审批/执行", [refused.approvals, refused.attempts, allowed.approvals, allowed.attempts]);
  // A5 注入：edit-file.ts 中删去 readsTarget 声明。
  verdict(refused.rejected === 1 && refused.approvals === 0 && refused.attempts === 0 && before === edit.old_string &&
    allowed.approvals === 1 && allowed.attempts === 1 && !allowed.results[0]?.isError && readFileSync(edit.path, "utf8") === edit.new_string,
    "A5 工作区读取档在审批前拒绝依赖原文的越界编辑，host 档经批准可编辑并通过回读");
  const written = join(external, "new.txt");
  const blocked = join(external, "blocked.txt");
  const writes = await run([call("write_file", { path: written, content: "新文件" }),
    call("materialize_resource", { path: blocked, ref: "unused", artifact_role: "INTERMEDIATE" }), end], restricted);
  fact("编辑执行器 / 整份写入 / 越界物化", [guarded.error?.code, writes.results[0]?.isError, writes.results[1]?.isError]);
  // A6 注入：edit-file.ts 调用 openTextSource 时给 ctx 强行设置 readScope 为 host。
  verdict(guarded.error?.code === "TOOL_READ_SCOPE" && after === edit.old_string && !writes.results[0]?.isError &&
    readFileSync(written, "utf8") === "新文件" && !!writes.results[1]?.content.includes("TOOL_PATH_ESCAPE") && !existsSync(blocked),
    "A6 编辑执行器复核读权限，整份写入仍按写授权核验，资源物化仍限工作区");
}

async function corrections() {
  section("B. 外读提醒和失败保护");
  const outer = (i: number) => read(join(external, i + ".txt"));
  const early = await run([outer(0), outer(1), outer(2), read(), outer(3), outer(4), outer(5)], { cutAt: 7 });
  const later = await run([outer(6), outer(7), outer(8), outer(9), end], { resume: early.id });
  const notice = "已连续六批只读工作区外路径";
  fact("重启后各轮是否看到外读提示", later.bodies.map((b) => JSON.stringify(b).includes(notice)));
  // B1 注入：progress-guard.ts 的 OUTSIDE_READ_NOTICE 改为 5。
  verdict(!JSON.stringify(later.bodies[2]).includes(notice) && JSON.stringify(later.bodies[3]).includes(notice) &&
    later.notices.filter((n) => n.includes(notice)).length === 1 && later.terminal === "COMPLETED",
  "B1 工作区内读取断开外读序列，重启继承计数，连续六批后仅提醒一次");

  const first = await run([read("missing-a"), read("missing-b")], { cutAt: 2 });
  const corrected = await run([read(), call("search", { pattern: "x", path: "doc.txt" }), read(), end], { resume: first.id });
  fact("跨恢复两次普通路径错误 / 读成功后纠正", [first.failures, corrected.failures, corrected.terminal]);
  // B2 注入：progress-guard.ts 将 corrected 固定为 false。
  verdict(first.failures === 2 && corrected.failures === 0 && corrected.terminal === "COMPLETED" && corrected.turns === 6,
    "B2 普通文件路径错误可由独立成功的只读批次纠正，恢复后继续计量");

  const risky = await run([read(".env.x"), batch(read("missing"), read()), read(), read(".env.y"), read(), read(".env.z"), end]);
  const mixed = await run([batch(read(), read("unknown")), end]);
  const denied = await run([outer(0), read(), outer(1), read(), outer(2), end], { readScope: "workspace" });
  fact("敏感拒绝 / 混批 / 路径策略拒绝", [risky.terminal, risky.failures, mixed.failures, denied.terminal, denied.attempts]);
  // B3 注入：progress-guard.ts 把 corrected 可扣除的 previous 改为全部 failures。
  verdict(risky.terminal === "BUDGET_EXHAUSTED" && risky.failures === 3 && risky.turns === 6 &&
    mixed.failures === 1 && denied.terminal === "BUDGET_EXHAUSTED" && denied.attempts === 2 && denied.failures === 3,
  "B3 成败混批不清零，成功只读不能洗掉凭证拒绝或变换路径的策略拒绝");

  const inspect = () => call("register_artifact", { path: "doc.txt", verify_only: true });
  const unrelated = await run([read(".env.a"), inspect(), read(".env.b"), inspect(), read(".env.c"), end]);
  fact("交付物只读核验穿插权限拒绝", [unrelated.failures, unrelated.terminal]);
  // B4 注入：requiredPassed 不再区分只取得回执与独立回读通过。
  verdict(unrelated.terminal === "BUDGET_EXHAUSTED" && unrelated.failures === 3 && unrelated.turns === 5 &&
    [1, 3].every((i) => unrelated.results[i]?.isError === false),
  "B4 必需的只读查询回执不清除权限拒绝计数");
}

async function policyFailures() {
  section("B（续）. 策略拒绝与审批缺失");
  const outside = (n: number) => join(external, n + ".txt");
  const edit = (n: number) => call("edit_file", { path: outside(n), old_string: "OUTSIDE-CANARY", new_string: "未授权" });
  const write = (path: string) => call("write_file", { path, content: "核对", artifact_role: "INTERMEDIATE" });
  const protectedRun = await run([edit(0), read(), batch(write("checked.txt"), edit(1)), read(), edit(2), end], {
    readScope: "workspace", executionPrivilege: "UNRESTRICTED",
  });
  fact("越界编辑穿插成功读取与核验通过的写入", [protectedRun.terminal, protectedRun.failures, protectedRun.attempts]);
  // B5 注入：progress-guard.ts 的 failed 移除 policyDenied。
  verdict(protectedRun.terminal === "BUDGET_EXHAUSTED" && protectedRun.hard === "consecutiveFailures" &&
    protectedRun.turns === 5 && protectedRun.failures === 3 && protectedRun.attempts === 3 && protectedRun.approvals === 1 &&
    protectedRun.results[2]?.isError === false && readFileSync(join(root, "checked.txt"), "utf8") === "核对" &&
    [0, 3, 5].every((i) => protectedRun.results[i]?.policyDenied && !protectedRun.results[i]?.approvalMissing &&
      protectedRun.results[i]?.content.includes("POLICY_READ_SCOPE")),
  "B5 改变越界编辑路径仍按批计入保护，同批写入成功与后续成功读取都不能冲销策略拒绝");

  const mixed = await run([batch(read("missing"), edit(0), write(outside(1))), read(), write(outside(2)), end]);
  fact("首批三次错误 / 正常读取 / 再拒绝一次", [mixed.failures, mixed.rejected, mixed.attempts]);
  // B6 注入：readFailure 去掉 !policyDenied，普通读取会错误抵消含策略拒绝的混合批。
  verdict(mixed.failures === 2 && mixed.rejected === 3 && mixed.attempts === 2 &&
    mixed.results.filter((r) => r.policyDenied && r.content.includes("POLICY_OUTSIDE_WORKSPACE")).length === 3,
  "B6 同批多次策略拒绝只计一次，伴随的普通路径错误不能使整批变为可冲销");

  const adopt = () => call("register_artifact", {
    path: "doc.txt", source_hash: "a".repeat(64), adopt_reason: "核实外部修改",
  });
  const unanswered = await run([adopt(), end], { approvalDecider: async () => ({ approved: false, decidedBy: "UNDECLARED" }) });
  const rejected = await run([adopt(), end], { approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }) });
  const cancelled = await run([adopt(), end], { cancelApproval: true });
  fact("未应答 / 真人否决 / 取消计数", [unanswered.failures, rejected.failures, cancelled.failures]);
  // B7 注入：将 approvalMissing 也作为策略拒绝计数。
  verdict([unanswered, rejected, cancelled].every((r) => r.approvals === 1 && !r.attempts && !r.failures && !r.results[0]?.policyDenied) &&
    !!unanswered.results[0]?.approvalMissing && !!rejected.results[0]?.deniedByHuman &&
    !!cancelled.results[0]?.content.includes("APPROVAL_CANCELLED"),
  "B7 只读工具也可能请求审批，无人应答、真人否决和审批中取消均不计策略失败");

  const goal = await run([read(outside(0)), end], { goal: true, readScope: "workspace" });
  fact("目标未获授权的收尾", [goal.terminal, goal.goal?.status, goal.goal?.continuations]);
  // B8 注入：goalAfterResults 读授权结论时移除 result.policyDenied。
  verdict(goal.terminal === "COMPLETED_WITH_LIMITS" && goal.goal?.status === "UNMET" &&
    goal.goal.continuations === 0 && goal.turns === 2 && !!goal.results[0]?.policyDenied,
  "B8 目标检查保留未获授权的事实，不归责真人也不反复索取授权");

  const memory = { project: true, write: true };
  const invalid = (reason: string) => call("update_memory", { scope: "project", content: "约定", base_hash: "b".repeat(64), reason });
  const cut = await run([invalid("版本过期"), write(".atlas/MEMORY.md"), invalid("再次检查")],
    { memory, cutOn: "ActionBatchSettled", cutAt: 3 });
  const resumed = await run([end], { memory, resume: cut.id });
  fact("记忆拒绝在配对前退出 / 恢复后", [cut.failures, resumed.branches, resumed.failures, resumed.terminal]);
  // B9 注入：settle-batch.ts 策略拒绝分支去掉 saveStep，末次记忆拒绝丢失并误报待核实。
  verdict(cut.failures === 2 && !cut.attempts && !cut.approvals && resumed.branches.join() === "SETTLED" &&
    resumed.terminal === "BUDGET_EXHAUSTED" && resumed.failures === 3 && !resumed.bodies.length && !resumed.attempts &&
    ["MEMORY_VALIDATION", "PROTECTED_FILE", "MEMORY_VALIDATION"].every((code, i) =>
      resumed.results[i]?.policyDenied && resumed.results[i]?.content.includes(code)) && !existsSync(join(root, ".atlas", "MEMORY.md")),
  "B9 记忆版本校验和专管路径拒绝同样计入，恢复补齐末项后触顶，不再发模型请求");

  const malformed = () => call("write_file", { path: "missing-content.txt" });
  const split = await run([batch(adopt(), malformed())], {
    approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }), cutOn: "ActionRejected", cutAt: 1,
  });
  const paired = await run([end], { resume: split.id });
  const unknown = await run([batch(call("unlisted_fixture", {}), malformed(), call("read_file", {}))],
    { cutOn: "ActionBatchSettled", cutAt: 1 });
  const inputs = await run([end], { resume: unknown.id });
  fact("审批与参数拒绝混批 / 三项参数拒绝", [paired.branches, paired.failures, inputs.branches, inputs.failures]);
  // B10 注入：去掉 rejectInput 在发布拒绝事件前的 saveStep，缺参写入将误入待核实状态。
  verdict([paired, inputs].every((r) => r.failures === 1 && !r.attempts && !r.approvals &&
    r.results.every((result) => result.isError && !result.policyDenied)) &&
    paired.branches.join() === "SETTLED,SETTLED" && !!paired.results[0]?.deniedByHuman &&
    !paired.results[1]?.deniedByHuman && !!paired.results[1]?.content.includes("TOOL_INPUT_SCHEMA") &&
    inputs.branches.join() === "SETTLED,SETTLED,SETTLED" && !!inputs.results[0]?.content.includes("TOOL_NOT_FOUND") &&
    inputs.results.slice(1).every((r) => r.content.includes("TOOL_INPUT_SCHEMA")),
  "B10 参数拒绝和未知工具的配对顺序及错误分类跨恢复不变，不重试、不误认人工审批");
}

async function controls() {
  section("C. 计划、笔记与目标申请");
  const pair = await run([plan(), notes(), plan(), end]);
  const repeated = await run([notes(), notes(), notes(), end]);
  const alternated = await run([notes(), plan(), notes(), plan(), notes(), plan(), end]);
  const mixed = await run([batch(notes(), plan()), batch(plan(), notes()), batch(notes(), plan()), end]);
  fact("计划转笔记警告数 / 纯笔记 / 交替 / 混批", [pair.warnings, repeated.terminal, alternated.terminal, mixed.terminal]);
  // C1 注入：progress-guard.ts 把 NOTES 指纹折回 PLAN。
  verdict(!pair.warnings && pair.terminal === "COMPLETED" && repeated.warnings === 1 && mixed.warnings === 1 &&
    [repeated, mixed].every((r) => r.terminal === "NO_PROGRESS" && r.turns === 3) &&
    alternated.terminal === "NO_PROGRESS" && alternated.turns === 6 && alternated.warnings === 1,
  "C1 计划转笔记无误警，纯笔记、交替刷新及换序混批仍止损");
  const repaired = await run([read(), plan(true), report(), end, plan(), report(), end], { goal: true });
  const stale = await run([read(), plan(true), report(), end, plan(), plan(), plan(), end], { goal: true });
  fact("门禁补计划 / 反复改计划", [repaired.goal?.status, repaired.warnings, stale.terminal, stale.turns]);
  // C2 注入：afterGoalReview 的 remove 固定为 1。
  verdict(repaired.goal?.status === "COMPLETE" && repaired.goal.continuations === 1 && !repaired.warnings &&
    stale.terminal === "NO_PROGRESS" && stale.warnings === 1 && stale.turns === 7,
  "C2 目标反馈允许补一次计划，接着重复三次仍停机");

  const varied = await run([plan(), notes(), batch(notes(), plan()), notes(), plan(), batch(plan(), notes()), end]);
  fact("不规则纯控制批次上限", [varied.terminal, varied.turns]);
  // C3 注入：将 MAX_CONTROL_BATCHES 改为 7。
  verdict(varied.terminal === "NO_PROGRESS" && varied.turns === 6,
    "C3 普通任务即使更换控制动作顺序避开短周期，也在六个纯控制批次后停止");
}

await runVerify(async () => {
  banner("读取边界、失败保护与计划进展", "跨目录读取、修正普通路径错误和更新笔记时，各道保护何时生效？");
  mkdirSync(root, { recursive: true });
  mkdirSync(external);
  writeFileSync(join(root, "doc.txt"), "INSIDE");
  for (let i = 0; i < 10; i++) writeFileSync(join(external, i + ".txt"), "OUTSIDE-CANARY " + i);
  symlinkSync(external, join(root, "link"));
  await scopes();
  await corrections();
  await policyFailures();
  await controls();
}, temp.cleanup);

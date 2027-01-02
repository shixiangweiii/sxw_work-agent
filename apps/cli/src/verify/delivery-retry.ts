/** 真实本地命令和文件，模型与审批回答用替身。拒绝重复执行后能否只补交文件，并保留审批事实？ */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CollectingTraceSink, readRunFacts, type ApprovalDecider, type RunId } from "@workagent/harness-runtime";
import { compose } from "../compose.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

type Step = ScriptedTurn["toolCalls"][number];
const path = "report.md";
let id = 0;
const call = (name: string, input: object): Step => ({ name, input, toolCallId: "op" + ++id });
const send = (artifact_role?: string) => call("run_shell", {
  command: "printf X >> sent.txt",
  ...(artifact_role && { artifact_role, artifact_path: "./" + path, description: "补充文件声明" }),
});
const write = (file = path, role?: string) => call("write_file", { path: file, content: "已核对", artifact_role: role });
const register = () => call("register_artifact", { path });
const submit = () => call("update_goal", { status: "complete", evidence: "操作已执行一次，报告已交付", receipts: "T3.1" });
const final = "DELIVERABLE";

async function run(label: string, steps: (Step | Step[])[], opts: {
  decision?: "no-answer" | "auto" | "refuse" | "allow";
  rejectOriginal?: boolean;
  resumeAfterRefusal?: boolean;
  goal?: boolean;
} = {}) {
  const ws = tempWorkspace();
  const trace = new CollectingTraceSink();
  const cards: string[] = [];
  const script = [...steps.map((s) => ({ toolCalls: Array.isArray(s) ? s : [s] })), { text: "核对结束", toolCalls: [] }];
  const model = new ScriptedModelPort(script);
  const approvalDecider: ApprovalDecider = async (a) => {
    if (a.resolvedEffect.humanApproval) {
      cards.push(a.resolvedEffect.humanApproval.details.join("\n"));
      if (opts.decision === "no-answer") return { approved: false, decidedBy: "UNDECLARED" };
      if (opts.decision === "auto") return { approved: true, decidedBy: "AUTO" };
      return { approved: opts.decision === "allow", decidedBy: "HUMAN" };
    }
    return { approved: !(opts.rejectOriginal && a.toolName === "run_shell"), decidedBy: "HUMAN" };
  };
  const open = () => compose({ workspaceRoot: ws.root, trace, modelPortOverride: model, approvalDecider });
  try {
    let env = open();
    try {
      let runId: RunId | undefined;
      for await (const event of env.runtime.start(env.makeRunSpec((opts.goal ? "/goal " : "") + label))) {
        runId = event.runId;
        if (opts.resumeAfterRefusal && event.type === "ApprovalDecided" && !event.payload.approved) break;
      }
      if (!runId) throw new Error("执行未启动");
      if (opts.resumeAfterRefusal) {
        env.db.close();
        env = open();
        for await (const _event of env.runtime.resume(runId)) { /* 独立连接读取已落库的结算 */ }
      }
      const entries = await env.ports.transcript.readAll(runId);
      const facts = readRunFacts(entries)!;
      const results = entries.flatMap((e) => e.message?.content.filter((b) => b.type === "tool_result") ?? []);
      const declined = results.find((r) => r.deniedByHuman || r.approvalMissing);
      const outcome = facts.finalOutcome;
      const gaps = facts.completionSignals?.filter((s) => s.kind === "MISSING_DELIVERY") ?? [];
      const file = join(ws.root, "sent.txt");
      const sent = existsSync(file) ? readFileSync(file, "utf8") : "";
      const goal = (await env.runtime.inspect(runId))?.goal?.status;
      const branch = trace.byType("ResumeUnpairedToolUse")[0]?.payload.branch;
      fact(label, [sent || "未派发", cards.length, gaps.length, outcome?.kind, goal, branch]);
      return { sent, cards, gaps, outcome, declined, results, goal, branch, facts };
    } finally { env.db.close(); }
  } finally { ws.cleanup(); }
}

await runVerify(async () => {
  banner("交付声明与防重复执行", "同一操作只执行一次，能否分清重跑审批和交付义务？");
  section("A. 追加声明只补交同一文件");
  const rejected = await run("拒绝重跑后正常交付", [send(), send(final), write(path, final)]);
  const unanswered = await run("无人应答后补登记", [write(), send(), send(final), register()], { decision: "no-answer" });
  const invalidGrant = await run("自动批准无效后补交", [send(), send(final), write(path, final)], { decision: "auto" });
  // T1 注入：settle-batch.ts 去掉被拒重跑的 requireFile 调用，原必需失败无法解除。
  verdict([rejected, unanswered, invalidGrant].every((r) => r.sent === "X" && r.cards.length === 1 &&
    r.gaps.length === 1 && r.gaps[0]?.detail === path && r.outcome?.kind === "SUCCESS" &&
    r.outcome.deliveredArtifactIds.length === 1) && !!rejected.declined?.deniedByHuman &&
    !!unanswered.declined?.approvalMissing && !!invalidGrant.declined?.approvalMissing,
  "T1 仅重跑被拒或未获批准，保留失败回执和历史缺口，核实同路径后可完成");
  const other = await run("只交其他路径", [send(), send(final), write("other.md", final)]);
  const older = await run("只有声明前的同名登记", [write(path, final), send(), send(final)]);
  const noProof = await run("未取得版本来源", [send(), send(final), register()]);
  // T2 注入：requireFile 将 priorChecks 固定成 0，旧版本将错误销账。
  verdict([other, older, noProof].every((r) => r.sent === "X" && r.outcome?.kind === "COMPLETED_WITH_LIMITS" &&
    r.outcome.incompleteItems.some((i) => i.what.includes(path))) && !noProof.outcome?.deliveredArtifactIds.length,
  "T2 同名旧版本、其他文件、没有来源的只读检查都不解除交付缺口");

  const necessary = await run("首次操作被用户拒绝", [send(final), write(path, final)], { rejectOriginal: true });
  const completed = await run("目标模式合法补交", [send(), send(final), write(path, final), submit()], { goal: true });
  // T3 注入：将 blockedRepeat 改成对所有未获批准的声明都适用，原始拒绝会被吞掉。
  verdict(necessary.sent === "" && necessary.outcome?.kind === "USER_REJECTED" &&
    necessary.facts.verifications.some((v) => v.required && v.unmetCause === "USER_REJECTED") &&
    completed.sent === "X" && completed.goal === "COMPLETE" && completed.outcome?.kind === "SUCCESS",
  "T3 必要动作的拒绝不可抵消，目标模式通过新的工作回执收敛");

  const reopened = await run("拒绝事件后中断再补交", [send(), send(final), write(path, final)], { resumeAfterRefusal: true });
  // T4 注入：去掉拒绝重跑反馈里的只读核实建议，恢复后的原回执将缺少操作指引。
  verdict(reopened.branch === "SETTLED" && reopened.gaps.length === 1 && reopened.cards.length === 1 &&
    reopened.declined?.content.includes("只读核实") === true && reopened.outcome?.kind === "SUCCESS" && reopened.sent === "X",
  "T4 审批拒绝已结算，恢复后不重复审批或执行，补交成功");

  section("B. 中间文件也不能绕过重跑审批");
  const middle = "INTERMEDIATE";
  const blocked = await run("同批中间文件自动批准", [[send(), send(middle)]], { decision: "auto" });
  const refused = await run("跨轮拒绝中间文件重跑", [send(), send(middle)]);
  const allowed = await run("人工同意重跑中间结果", [send(), send(middle)], { decision: "allow" });
  // T5 注入：shell-effect-resolver.ts 只在角色为最终文件时传出声明，会放过中间文件重跑。
  verdict(blocked.sent === "X" && refused.sent === "X" && allowed.sent === "XX" &&
    [blocked, refused, allowed].every((r) => r.cards[0]?.includes(middle) && r.cards.length === 1 &&
      !r.gaps.length && !r.outcome?.deliveredArtifactIds.length) && !!blocked.declined && !!refused.declined?.deniedByHuman,
  "T5 中间文件声明也要确认重跑，只有人工同意才执行第二次，不产生最终交付义务");

  section("C. 命令是否执行和是否取得产物分别记账");
  const invalid = () => call("run_shell", { command: "printf X >> sent.txt", artifact_path: path, yield_time_ms: -1 });
  const notStarted = await run("声明交付但参数错误未启动", [invalid()]);
  const approvedInvalid = await run("重跑获准但参数错误", [send(), invalid()], { decision: "allow" });
  // T6 注入：删除处理器无产物返回时的 requireFile，失败命令会以零交付成功结束。
  verdict(notStarted.sent === "" && approvedInvalid.sent === "X" && approvedInvalid.cards.length === 1 &&
    [notStarted, approvedInvalid].every((r) => r.results.at(-1)?.content.includes("TOOL_SHELL_YIELD_INVALID") &&
      r.gaps.length === 1 && r.gaps[0]?.detail === path && r.outcome?.kind === "COMPLETED_WITH_LIMITS"),
  "T6 声明了最终交付但进程未启动，普通任务也不能误报成功");

  const corrected = call("run_shell", { command: "printf X >> sent.txt", artifact_path: "sent.txt" });
  const wrong = await run("第一次声明路径有误，再次申请", [send(final), corrected], { decision: "auto" });
  const nonzero = () => call("run_shell", { command: "exit 1", artifact_path: path });
  const fault = await run("非零退出后重试", [nonzero(), nonzero()]);
  // T7 注入：只在没有声明路径时记录命令成功，错填路径后再补声明会二次写入。
  verdict(wrong.sent === "X" && wrong.cards.length === 1 && wrong.gaps.map((g) => g.detail).join() === "report.md,sent.txt" &&
    wrong.outcome?.kind === "COMPLETED_WITH_LIMITS" && !fault.cards.length &&
    !fault.facts.completionSignals?.some((s) => s.kind === "COMPLETED_WITHOUT_ARTIFACT"),
  "T7 进程成功但取不到声明文件也要防重跑，非零退出不会冒充成功");
});

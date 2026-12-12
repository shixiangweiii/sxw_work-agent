/** 计划验收的第一段，压缩后在模型调用前强制杀死进程。 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONTEXT_POLICY, NullTraceSink } from "@workagent/harness-runtime";
import { compose } from "../../compose.js";
import { ScriptedModelPort, estimateFromBody } from "../harness.js";

const root = process.argv[2];
if (!root) throw new Error("需要验收临时目录");
const goal = "核对后提交报告";
const constraints = "只交付已批准的版本";
const plan = (id: string, changes: Record<string, string>) => ({
  name: "update_plan",
  toolCallId: id,
  input: { goal, constraints, ...changes },
});
const pages = (start: number, length: number) => Array.from({ length }, (_, i) => ({
  toolCalls: [{ name: "list_dir", toolCallId: `page-${start + i}`, input: { path: ".", cursor: start + i } }],
}));
const turns = [
  { toolCalls: [plan("original", { reason: "原版计划", in_progress: "读原始清单" })] },
  ...pages(0, 3),
  {
    toolCalls: [
      plan("draft", { reason: "未核定草稿", pending: "读修订稿" }),
      plan("revision", {
        constraints: constraints + "，逐项核实".repeat(250),
        reason: "发现版本更正",
        completed: "核对负责人\n核对日期",
        in_progress: "修订总表",
        pending: "提交报告",
        blocked: "等待补件 sk-syntheticPlanCanary0000",
      }),
      { name: "read_file", toolCallId: "other", input: { path: "other.txt" } },
    ],
  },
  { toolCalls: [plan("invalid", { reason: "不能覆盖", in_progress: "A\nB" })] },
  ...pages(3, 4),
];
const c = compose({
  workspaceRoot: root,
  approvalDecider: async () => ({ approved: false }),
  trace: new NullTraceSink(),
  modelPortOverride: new ScriptedModelPort(turns, estimateFromBody),
  contextPolicy: {
    ...DEFAULT_CONTEXT_POLICY,
    softInputLimitTokens: 600,
    hardInputLimitTokens: 30_000,
    compactTargetTokens: 300,
    // 让计划结果本身外置。保留 stub 会丢掉下一步和约束。
    inlineToolResultLimitTokens: 60,
  },
});
for await (const event of c.runtime.start(c.makeRunSpec("提交报告，提交前必须批准"))) {
  if (event.type === "TurnStarted" && event.payload.turn === turns.length + 1) {
    writeFileSync(join(root, "crash-run"), event.runId);
    process.kill(process.pid, "SIGKILL");
  }
}
throw new Error("计划验收没有到达指定崩溃窗口");

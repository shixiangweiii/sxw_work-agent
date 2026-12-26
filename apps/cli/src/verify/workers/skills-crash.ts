/** 让两类激活、同批结果和多次压缩都真正提交，再模拟进程退出。 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONTEXT_POLICY, NullTraceSink } from "@workagent/harness-runtime";
import { compose, prepareSkills } from "../../compose.js";
import { ScriptedModelPort, estimateFromBody } from "../harness.js";

const root = process.argv[2]!;
const model = new ScriptedModelPort([
  { toolCalls: [
    { name: "activate_skill", toolCallId: "activate", input: { name: "brief" } },
    { name: "read_skill_resource", toolCallId: "same", input: { name: "brief", path: "references/look.md" } },
  ] },
  ...Array.from({ length: 6 }, (_, i) => ({
    toolCalls: [{ name: "stat", toolCallId: "stat-" + i, input: { path: "file-" + i } }],
  })),
], estimateFromBody);
const c = compose({
  workspaceRoot: root, trace: new NullTraceSink(),
  skillsCatalog: await prepareSkills(join(root, "skills")),
  approvalDecider: async () => ({ approved: false }),
  modelPortOverride: model,
  contextPolicy: {
    ...DEFAULT_CONTEXT_POLICY, softInputLimitTokens: 600, hardInputLimitTokens: 50_000, compactTargetTokens: 300,
  },
});
for await (const event of c.runtime.start(c.makeRunSpec("$edit 先核对再汇总"))) {
  if (event.type === "TurnStarted" && event.payload.turn === 8) {
    writeFileSync(join(root, "crash-run"), event.runId);
    process.kill(process.pid, "SIGKILL");
  }
}
throw new Error("未到达技能恢复验收窗口");

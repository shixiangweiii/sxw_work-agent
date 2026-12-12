/** 故障注入只接收验收脚本创建的临时假 DWS。在 SQLite 提交之后、调用栈返回之前退出。 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { NullTraceSink } from "@workagent/harness-runtime";
import { compose, prepareDwsTools } from "../../compose.js";
import { ScriptedModelPort } from "../harness.js";

const [root, config, window] = process.argv.slice(2);
if (!root || !config || !["receipt", "paired", "sent", "slow-read"].includes(window ?? "")) {
  throw new Error("无效的验收窗口");
}
const c = compose({
  workspaceRoot: root,
  dws: await prepareDwsTools(config),
  trace: new NullTraceSink(),
  approvalDecider: async () => ({ approved: true, decidedBy: "HUMAN" }),
  modelPortOverride: new ScriptedModelPort([
    {
      toolCalls: [
        {
          toolCallId: "crash-write",
          name: "dws_todo_create_self",
          input: { title: "崩溃验收", due_at: "2026-11-23T18:00:00+08:00" },
        },
      ],
    },
  ]),
});
const append = c.ports.transcript.append.bind(c.ports.transcript);
function crash(runId: string): never {
  writeFileSync(join(root!, "crashed-run"), runId);
  process.exit(72);
}
c.ports.transcript.append = async (entry) => {
  // 假远端已写入，回执还没交给 SQLite。
  if (window === "sent" && entry.meta?.metaKind === "EXTERNAL_RECEIPT") crash(entry.runId);
  const sequence = await append(entry);
  if (
    ((window === "receipt" || window === "slow-read") && entry.meta?.metaKind === "EXTERNAL_RECEIPT") ||
    (window === "paired" && entry.message?.origin === "TOOL")
  ) {
    crash(entry.runId);
  }
  return sequence;
};
const spec = c.makeRunSpec("测试进程退出");
if (window === "slow-read") {
  const create = spec.agentSpec.toolSnapshots.find((s) => s.definition.name === "dws_todo_create_self")!;
  create.definition.timeoutPolicy = { ...create.definition.timeoutPolicy, timeoutMs: 1000 };
}
for await (const _ of c.runtime.start(spec)) {
  /* 消费执行直至注入点 */
}
throw new Error("未到达承诺的崩溃窗口");

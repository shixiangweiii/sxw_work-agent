/** 研究入口。list/show/fork 均不调用模型，run/resume 明确执行实验。 */
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { asId, type RunId } from "@workagent/harness-runtime";
import { createFork, experiment, inspectPoint, listPoints } from "./history-checkpoints.js";

const usage = `npm run checkpoint -- <操作> --workspace <目录>
  list   --run <父任务 ID>
  show   --run <父任务 ID> --at <序号>
  fork   --run <父任务 ID> --at <序号> --target <新目录> [--task <新要求>]
  run    --task <任务> [--files]        创建并执行实验，--files 为每个决策点保存文件
  resume --run <实验或分支 ID> [--files]  在该实验目录执行
         [--recovery-checkpoint <核实编号> --recovery-decision CONTINUE|ABORT]
fork、run 和 resume 可选 --endpoint deepseek|bailian、--read-only。
fork、run 可指定 --thinking-effort off|low|high|max。resume 须沿用原端点及工具模式。
run 和 resume 会调用所选模型。未指定 --read-only 时允许写入实验目录。`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: {
      workspace: { type: "string" }, run: { type: "string" }, at: { type: "string" }, target: { type: "string" },
      endpoint: { type: "string" }, task: { type: "string" }, "thinking-effort": { type: "string" },
      "recovery-checkpoint": { type: "string" }, "recovery-decision": { type: "string" },
      "read-only": { type: "boolean" }, files: { type: "boolean" }, help: { type: "boolean" },
    },
  });
  const [command] = positionals;
  if (values.help || !command) return console.log(usage);
  const flags = new Map([
    ["list", ["run"]], ["show", ["run", "at"]],
    ["fork", ["run", "at", "target", "task", "endpoint", "read-only", "thinking-effort"]],
    ["run", ["task", "files", "endpoint", "read-only", "thinking-effort"]],
    ["resume", ["run", "files", "endpoint", "read-only", "recovery-checkpoint", "recovery-decision"]],
  ]);
  const supported = flags.get(command);
  if (!supported || positionals.length !== 1 || !values.workspace?.trim() ||
      Object.keys(values).some((key) => key !== "workspace" && !supported.includes(key)) ||
      (command !== "run" && !values.run?.trim()) || (command === "run" && !values.task?.trim())) throw new Error(usage);
  const endpoint = values.endpoint ?? "deepseek";
  if (endpoint !== "deepseek" && endpoint !== "bailian") throw new Error(usage);
  const workspaceRoot = resolve(values.workspace);
  const runId = asId<RunId>(values.run ?? "");
  const sequence = Number(values.at);
  if ((command === "fork" || command === "show") && (!Number.isSafeInteger(sequence) || sequence < 1)) {
    throw new Error("--at 必须是 list 列出的正整数序号。");
  }
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  if (command === "list") return print(await listPoints(workspaceRoot, runId));
  if (command === "show") return print(await inspectPoint(workspaceRoot, runId, sequence));
  const opts = { workspaceRoot, endpoint, readOnly: values["read-only"], thinkingEffort: values["thinking-effort"] } as const;
  if (command === "fork") {
    if (!values.target?.trim()) throw new Error(usage);
    return print(await createFork({
      ...opts, source: workspaceRoot, runId, sequence, workspaceRoot: resolve(values.target), instruction: values.task,
    }));
  }
  const recoveryDecision = values["recovery-decision"];
  const recoveryCheckpointId = values["recovery-checkpoint"];
  if ((recoveryDecision !== undefined && recoveryDecision !== "CONTINUE" && recoveryDecision !== "ABORT") ||
      (!!recoveryCheckpointId !== !!recoveryDecision)) throw new Error(usage);
  const env = experiment({ ...opts, files: values.files });
  try {
    const events = command === "run"
      ? env.runtime.start(env.makeRunSpec(values.task!, { thinkingEffort: opts.thinkingEffort }))
      : env.runtime.resume(runId, { recoveryDecision, recoveryCheckpointId });
    let step = await events.next();
    if (!step.done) console.log("运行编号", step.value.runId);
    while (!step.done) step = await events.next();
    print(step.value);
    if (step.value.outcome?.kind !== "SUCCESS") process.exitCode = 1;
  } finally { env.db.close(); }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });

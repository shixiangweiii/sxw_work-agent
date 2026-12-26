/** 用两个独立目录、不同端点和策略做历史分支对照，不连接外部模型。 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRunFacts, type ModelPort, type RunEvent, type StartResult } from "@workagent/harness-runtime";
import { SqliteResourceStore } from "@workagent/store-sqlite";
import { createFork, experiment, inspectPoint, listPoints } from "../history-checkpoints.js";
import { banner, fact, runVerify, ScriptedModelPort, tempWorkspace, verdict } from "./harness.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";

const ws = tempWorkspace();
const source = join(ws.root, "source");
const a = join(ws.root, "branch-a");
const b = join(ws.root, "branch-b");
const path = "summary.txt";
const write = (id: string, content: string) => ({
  toolCalls: [{ toolCallId: id, name: "write_file", input: { path, content, artifact_role: "DELIVERABLE" } }],
});
const finish = { text: "后续结论", toolCalls: [] };
const url = "http://127.0.0.1:1";
const catalog = loopbackModelCatalog(ws.root, "bailian", { bailian: url, deepseek: url });
const bailian = catalog.get("bailian");
const deepseek = catalog.get("deepseek");
const file = (root: string) => readFileSync(join(root, path), "utf8");

async function drive(events: AsyncGenerator<RunEvent, StartResult>) {
  let step = await events.next();
  while (!step.done) step = await events.next();
  return step.value;
}

async function verifyExperimentAttachments() {
  const workspaceRoot = join(ws.root, "attachments");
  mkdirSync(workspaceRoot);
  writeFileSync(join(workspaceRoot, ".pypirc"), "禁止转交的测试内容");
  writeFileSync(join(workspaceRoot, "notes.txt"), "可转交的测试内容");
  const spawn = (toolCallId: string, file: string) => ({
    toolCallId, name: "agenttool", input: { action: "spawn", task: "核对附件", file },
  });
  const model = new ScriptedModelPort([{
    toolCalls: [
      { toolCallId: "direct", name: "read_file", input: { path: ".pypirc" } },
      spawn("denied", "./.pypirc"), spawn("allowed", "./notes.txt"),
    ],
  }, finish, finish, finish]);
  const env = experiment({ workspaceRoot, readOnly: true, preparedEndpoint: bailian, modelPortOverride: model });
  try {
    await drive(env.runtime.start(env.makeRunSpec("检查普通读取和委派附件的路径限制")));
    const runId = (await env.runtime.list())[0]!.runId;
    const children = await env.runtime.children(runId);
    const attachments = await Promise.all(children.map(async (child) =>
      (await env.ports.runs.getRunSpec(child.runId))?.input.attachment));
    const results = (await env.ports.transcript.rebuildMessages(runId)).flatMap((message) =>
      message.content.filter((part) => part.type === "tool_result"));
    const refused = results.filter((part) => part.isError).map((part) => part.toolCallId);
    fact("实验拒绝调用 / 实际派生附件", [refused, attachments.map((item) => item?.name)]);
    // H8 删除实验装配传入的附件路径校验。
    verdict(refused.includes("direct") && refused.includes("denied") && attachments.length === 1 &&
      attachments[0]?.text === "可转交的测试内容" && !JSON.stringify(model.requestBodies).includes("禁止转交的测试内容"),
    "H8 未开启文件快照的只读实验也拒绝转交受限文件，普通附件仍能派生");
  } finally { env.db.close(); }
}

async function afterCancellation() {
  const root = join(ws.root, "cancel");
  mkdirSync(root);
  const model = new ScriptedModelPort([{ text: "半截回复", interrupted: true, toolCalls: [] }, finish]);
  const env = experiment({ workspaceRoot: root, modelPortOverride: model, preparedEndpoint: bailian });
  try {
    const stopped = await drive(env.runtime.start(env.makeRunSpec("取消后续跑")));
    const id = (await env.runtime.list())[0]!.runId;
    const resumed = await drive(env.runtime.resume(id));
    const points = await listPoints(root, id);
    const point = await inspectPoint(root, id, points.at(-1)!.sequence).catch(() => undefined);
    fact("取消前后状态 / 决策位置 / 恢复首帧已计调用", [stopped.outcome?.kind, resumed.outcome?.kind,
      points.length, point?.usage.modelCalls]);
    // H7 恢复认领时只处理在途调用，保留旧取消结算，首个决策点就会列出却无法打开。
    verdict(stopped.outcome?.kind === "CANCELLED" && resumed.outcome?.kind === "SUCCESS" &&
      points.length === 2 && point?.usage.modelCalls === 1 && !JSON.stringify(point.messages).includes("半截回复"),
    "H7 取消后首个新决策点可读取，保留用量，不复活旧结算或残句");
  } finally { env.db.close(); }
}

await runVerify(async () => {
  banner("历史检查点与独立实验", "同一历史位置能否换模型、换策略，且不重放原任务副作用？");
  await afterCancellation();
  mkdirSync(source);
  writeFileSync(join(source, "notes.txt"), "已确认行\n".repeat(1_800));
  const parent = new ScriptedModelPort([
    { ...write("draft", "第一个版本"), reasoning: "隐藏推理" },
    { toolCalls: [{ toolCallId: "read", name: "read_file", input: { path: "notes.txt" } }] },
    { toolCalls: [{ toolCallId: "spawn", name: "agenttool", input: { action: "spawn", task: "独立分析" } }] },
    write("final", "后续版本"), finish,
  ]);
  const model: ModelPort = {
    async countTokens() { return 100; },
    async *invoke(request, signal, observer) {
      if (JSON.stringify(request.body).includes("只完成本次交付的独立任务")) {
        await new Promise((resolve) => {
          if (signal.aborted) resolve(null);
          else signal.addEventListener("abort", resolve, { once: true });
        });
        return yield* new ScriptedModelPort([{ ...finish, interrupted: true }]).invoke(request, signal, observer);
      }
      return yield* parent.invoke(request, signal, observer);
    },
  };
  const c = experiment({ workspaceRoot: source, files: true, preparedEndpoint: bailian, modelPortOverride: model });
  const spec = c.makeRunSpec("根据材料生成简报");
  spec.input.history = [{ runId: "earlier", user: ["只用含税金额"], reply: "含税列是最后一列",
    status: "COMPLETED", artifacts: [], truncated: false }];
  spec.agentSpec.contextPolicy = { ...spec.agentSpec.contextPolicy, inlineToolResultLimitTokens: 500 };
  try {
    for await (const event of c.runtime.start(spec)) {
      if (event.type === "LoopContinued" && parent.turnsConsumed === 1) c.runtime.interject(event.runId, "关注第四列");
    }
  } finally { c.db.close(); }
  const lookup = experiment({ workspaceRoot: source, preparedEndpoint: bailian, modelPortOverride: parent });
  const id = (await lookup.runtime.list())[0]!.runId;
  const originalAfter = (await lookup.runtime.children(id))[0];
  const unrelated = await lookup.ports.resources.put({
    kind: "text", label: "其他任务", content: "无关材料", redactionDisposition: "TEXT_REDACTED", mediaType: "text/plain",
  });
  lookup.db.close();
  const points = await listPoints(source, id);
  const sequence = points.find((p) => p.turn === 4)!.sequence;
  const selected = await inspectPoint(source, id, sequence);
  const before = selected.children[0];
  fact("可选决策轮次 / 选中轮次 / 当时与最终的子状态", [points.map((p) => p.turn), selected.turn, before?.status, originalAfter?.status]);
  // H1 将 SQLite 记录的子任务水位改为空数组。
  verdict(points.length === 5 && before?.status === "RUNNING" && originalAfter?.status === "CANCELLED" &&
    before.runId === originalAfter.runId && selected.usage.modelCalls === 3 + before.usage.modelCalls,
  "H1 回看时按当时的子任务序号与状态读取，后续取消不污染过去");
  const cli = execFileSync(process.execPath, ["--import", "tsx", "apps/cli/src/checkpoint.ts", "show",
    "--workspace", source, "--run", id, "--at", String(sequence)], { encoding: "utf8" });
  // H2 删除可见历史过滤 reasoning 的一行。
  verdict(cli.includes("关注第四列") && !cli.includes("隐藏推理") && !cli.includes("后续结论") &&
    !cli.includes("后续版本") && (await inspectPoint(source, id, sequence + 1).then(() => false, () => true)),
  "H2 CLI 只读取指定位置的可见历史，不暴露推理、后续结论或允许任意序号");
  const seed = { source, runId: id, sequence };
  const implicit = { workspaceRoot: join(ws.root, "implicit"), modelPortOverride: new ScriptedModelPort([finish]) };
  const fork = await createFork({ ...seed, ...implicit });
  const reopened = experiment(implicit);
  try {
    const resumed = await drive(reopened.runtime.resume(fork.runId)).catch(() => undefined);
    fact("脚本模型默认端点 / 再次打开", [fork.model.endpointId, reopened.profile.endpointId]);
    // H14 把 createFork 的预检端点固定为 deepseek，重新打开时会拒绝恢复。
    verdict(fork.model.endpointId === reopened.profile.endpointId && resumed?.outcome?.kind === "SUCCESS",
      "H14 未显式指定端点的脚本模型分支按原声明接续");
  } finally { reopened.db.close(); }
  const modelA = new ScriptedModelPort([{ ...write("alternate", "分支建议"), reasoning: "分支推理" }, finish]);
  const optsA = { workspaceRoot: a, preparedEndpoint: deepseek, modelPortOverride: modelA };
  const optsB = { workspaceRoot: b, preparedEndpoint: bailian, modelPortOverride: new ScriptedModelPort([finish]), readOnly: true };
  // 预先通过端点选择，在库已打开、组装最终返回值时抛错。
  const failedAssembly = await createFork({ ...seed, ...optsA, preparedEndpoint: {
    ...deepseek, get notices(): never { throw new Error("装配失败"); },
  } }).catch((error) => error.message);
  fact("装配异常 / 分支残留", [failedAssembly, existsSync(a)]);
  // R2-19 不用 pending.use 接管新连接，WAL 文件将阻断回滚及原地重试。
  verdict(failedAssembly === "装配失败" && !existsSync(a) && file(source) === "后续版本",
    "R2-19 打开数据库后装配失败，释放自建连接并撤销分支");
  const originalImport = SqliteResourceStore.prototype.importTextReferences;
  try {
    SqliteResourceStore.prototype.importTextReferences = () => { throw new Error("模拟分支复制失败"); };
    const failed = await createFork({ ...seed, ...optsA }).catch((error) => error.message);
    // H13 去掉 createFork 异常路径的 rollbackBranch，已有文件副本和分支库会遗留。
    verdict(failed === "模拟分支复制失败" && !existsSync(a) && file(source) === "后续版本",
      "H13 文件还原后导入失败只撤销本次创建的内容，目标目录可立即重试");
  } finally {
    SqliteResourceStore.prototype.importTextReferences = originalImport;
  }
  const first = await createFork({ ...seed, ...optsA, instruction: "从这里对比方案", thinkingEffort: "low" });
  const second = await createFork({ ...seed, ...optsB });
  const snapshot = file(a);
  const branch = experiment(optsA);
  const control = experiment(optsB);
  try {
    const controlSpec = (await control.ports.runs.getRunSpec(second.runId))!;
    const initial = (await branch.runtime.inspect(first.runId))!;
    const disallowed = new Set(["write_file", "edit_file", "run_shell", "fetch_url", "run_skill", "manage_process"]);
    // H3 将 branch readOnly 判定改为始终允许写入。
    verdict(initial.status === "PAUSED" && initial.budgetUsage.modelCalls === 0 && !modelA.turnsConsumed &&
      first.model.modelId !== second.model.modelId && first.model.parameters.thinkingEffort === "low" &&
      controlSpec.input.fork?.sequence === sequence &&
      !controlSpec.agentSpec.toolSnapshots.some((t) => disallowed.has(t.definition.name)),
    "H3 分支默认不发送请求，独立模型、思考档位、预算、身份与工具表");
    const ref = selected.messages.flatMap((m) => m.content.flatMap((p) =>
      p.type === "tool_result" ? p.resourceRefs ?? [] : [])).find((p) => p.kind === "text")!;
    const imported = await branch.ports.resources.getTextPage(ref.ref, { limit: 1 });
    const index = await branch.ports.resources.getTextPage(first.source.evidenceRefs[0]!, { limit: 10 });
    // H4 删除分支文本引用导入。
    verdict(!!imported?.content.includes("已确认行") && !!index?.content.includes("关注第四列") &&
      !(await branch.ports.resources.getMetadata(unrelated.ref)), "H4 外置证据在分支可读，其他 Run 资源未复制");
    const result = await drive(branch.runtime.resume(first.runId));
    fact("分支停止原因", JSON.stringify(result.terminal));
    const facts = readRunFacts(await branch.ports.transcript.readAll(first.runId))!;
    const request = JSON.stringify(modelA.requestBodies[0]);
    fact("历史原文 / 分支 A / 分支 B / 原工作区", [snapshot, file(a), file(b), file(source)]);
    fact("分支结算 / 调用 / 插话 / 未来结论 / 原推理 / 无关资源", [result.outcome?.kind, facts.budgetUsage.toolCalls,
      request.includes("关注第四列"), request.includes("后续结论"), request.includes("隐藏推理"), request.includes(unrelated.ref)]);
    // H5 让历史摘录忽略 source 用户插话（去掉 history 赋值）。
    verdict(result.outcome?.kind === "SUCCESS" && facts.budgetUsage.toolCalls === 1 && snapshot === "第一个版本" &&
      file(a) === "分支建议" && file(b) === snapshot && file(source) === "后续版本" &&
      request.includes("关注第四列") && !request.includes("后续结论") && !request.includes("隐藏推理") &&
      !request.includes(unrelated.ref), "H5 从历史状态作出新决策，原任务和另一条分支都未被修改");
    const plain = (await listPoints(a, first.runId))[0]!;
    const blank = join(ws.root, "empty");
    const nested = await createFork({ source: a, runId: first.runId, sequence: plain.sequence, ...optsB, workspaceRoot: blank });
    // H6 给无快照分支复制源目录当前的 summary.txt。
    verdict(!plain.files && existsSync(blank) && !existsSync(join(blank, path)),
      "H6 未选择文件快照时可以分支，不复制今天的文件冒充过去的状态");
    const again = experiment({ ...optsB, workspaceRoot: blank });
    try {
      const inherited = (await again.ports.runs.getRunSpec(nested.runId))!.input.history;
      const text = JSON.stringify(inherited);
      const archive = await again.ports.resources.getTextPage(first.source.evidenceRefs[0]!, { limit: 10 });
      const report = await again.ports.resources.getTextPage(ref.ref, { limit: 1 });
      fact("二次分支的前文条数 / 首次分支证据 / 原工具文本", [inherited?.length, !!archive, !!report]);
      // H9 删除 spec.input.history 对原冻结摘录的继承，会丢失前次会话和首次任务要求。
      verdict(cli.includes("只用含税金额") && text.includes("含税列是最后一列") && text.includes("关注第四列") &&
        text.includes("从这里对比方案") && !text.includes("后续结论") && !!archive?.content.includes("关注第四列") &&
        !!report?.content.includes("已确认行") && !await again.ports.resources.getMetadata(unrelated.ref),
      "H9 追问及二次分支承接冻结的历史摘录和原始文本引用，不带未来内容");
    } finally { again.db.close(); }

    // 分支编号已知，装配完成后也可能出现指向工作区外的审计目录链接。
    const outside = join(ws.root, "outside");
    const audit = join(b, ".workagent", "model-invocations");
    mkdirSync(outside);
    mkdirSync(audit, { mode: 0o700, recursive: true });
    symlinkSync(outside, join(audit, second.runId));
    const warnings: string[] = [];
    for await (const event of control.runtime.resume(second.runId)) {
      if (event.type === "ModelInvocationAuditFailed") warnings.push(event.payload.stage);
    }
    const leaked = readdirSync(outside).length;
    fact("审计失败阶段 / 工作区外写入数", [warnings, leaked]);
    // H10 删除 FileModelInvocationAuditStore 对 runDir 的 lstat 校验。
    verdict(warnings.join() === "OPEN" && !leaked && (await control.runtime.inspect(second.runId))?.status === "COMPLETED",
      "H10 恢复时拒绝将请求审计写入目录链接，产生一次告警，脚本模型仍可完成");

    const original = experiment({ workspaceRoot: source, preparedEndpoint: bailian, modelPortOverride: parent });
    try {
      const target = join(ws.root, "retry");
      original.db.prepare("DELETE FROM resource_refs WHERE ref = ?").run(ref.ref);
      const missing = await createFork({ ...seed, ...optsB, workspaceRoot: target }).then(() => false,
        (error) => String(error).includes("历史文本证据缺失"));
      const occupied = existsSync(target);
      const retried = await createFork({ ...seed, ...optsB, sequence: points[0]!.sequence, workspaceRoot: target })
        .catch(() => undefined);
      fact("文本缺失被拒 / 留下目标目录 / 换健康检查点重试", [missing, occupied, retried?.status]);
      // H12 删除还原文件前的文本证据预检，损坏证据会留下整份文件副本，无法原地重试。
      verdict(missing && !occupied && retried?.status === "PAUSED" && !existsSync(join(target, path)),
        "H12 缺少外置文本时不创建分支目录，可以在同一目标改选健康检查点");

      const damage = original.db.prepare(
        "UPDATE transcript_entries SET payload_json = 'damaged' WHERE run_id = ? AND sequence > ?",
      );
      const parentRows = damage.run(id, sequence).changes;
      const childRows = damage.run(before!.runId, before!.sequence).changes;
      const earlier = await inspectPoint(source, id, sequence).catch(() => undefined);
      const laterFailed = await inspectPoint(source, id, points.at(-1)!.sequence).then(() => false,
        (error) => String(error).includes("transcript 条目损坏"));
      fact("损坏的父 / 子后续条目数与早期决策点可读性", [parentRows, childRows, !!earlier]);
      // H11 父或子读取时去掉截止序号，解析未来损坏条目就会阻塞完好的历史。
      verdict(!!parentRows && !!childRows && JSON.stringify(earlier) === JSON.stringify(selected) && laterFailed,
        "H11 历史前缀不依赖父子后续条目，所选前缀内的损坏仍必须报错");
    } finally { original.db.close(); }
  } finally { branch.db.close(); control.db.close(); }
  await verifyExperimentAttachments();
}, ws.cleanup);

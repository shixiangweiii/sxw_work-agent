/** 端点按真实请求组装，脚本指定模型决策。只检验模型实际看到了什么与哪些回执可签收。 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  asId, CollectingTraceSink, DEFAULT_CONTEXT_POLICY, ToolRegistry, compileFrame, findOrphanResults,
  findUnpairedToolUses, type ContextMessage, type RunEvent, type RunId,
} from "@workagent/harness-runtime";
import { readFileSnapshot, updateNotesSnapshot, updatePlanSnapshot } from "@workagent/tools-common";
import { compose } from "../compose.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { ScriptedModelPort, banner, estimateFromBody, fact, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const ws = tempWorkspace();
const catalog = loopbackModelCatalog(ws.root, "deepseek", {
  bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
}, { textOnly: true });
const tools = [readFileSnapshot, updateNotesSnapshot, updatePlanSnapshot];
const opened = new Set<ReturnType<typeof compose>>();
const done = { text: "核对完成", toolCalls: [] };
const read = (id: string, path = "a.txt", start = 1) => ({ toolCallId: id, name: "read_file", input: { path, start_line: start, limit: 1 } });
const notes = (id: string, input: object) => ({ toolCalls: [{ toolCallId: id, name: "update_notes", input }] });
const claim = (id: string, receipts?: string) => ({ toolCalls: [{
  toolCallId: id, name: "update_goal", input: { status: "complete", evidence: "核对成功", receipts },
}] });
const messages = (body: unknown) => JSON.stringify((body as { messages: unknown[] }).messages);
const policy = { ...DEFAULT_CONTEXT_POLICY, softInputLimitTokens: 600, compactTargetTokens: 400, hardInputLimitTokens: 30_000 };

function open(script: ScriptedTurn[], endpoint: "deepseek" | "bailian" = "bailian", compress = false) {
  const model = new ScriptedModelPort(script.map((s) => endpoint === "deepseek" && s.toolCalls.length
    ? { reasoning: "private", ...s } : s), estimateFromBody);
  const trace = new CollectingTraceSink();
  const c = compose({
    workspaceRoot: ws.root, tools, trace, modelPortOverride: model, preparedEndpoint: { ...catalog.get(endpoint), ...(compress && { contextPolicy: policy }) },
    approvalDecider: async () => ({ approved: false }),
  });
  opened.add(c);
  async function run(id?: RunId, tap?: (e: RunEvent) => void) {
    const spec = c.makeRunSpec("/goal 核实两份记录的差异，保留原始依据");
    for await (const event of id ? c.runtime.resume(id) : c.runtime.start(spec)) tap?.(event);
    const key = id ?? trace.events[0]!.runId;
    const entries = await c.ports.transcript.readAll(key);
    const snapshot = (await c.runtime.inspect(key, entries))!;
    const feedback = trace.byType("LoopContinued").flatMap(({ payload: { transition } }) =>
      transition.reason === "GOAL_CONTINUATION" ? [transition.detail] : []);
    return { id: key, goal: snapshot.goal!, feedback, entries, turns: snapshot.turnCount };
  }
  return { ...c, model, run, close() { opened.delete(c); c.db.close(); } };
}

async function continuity(endpoint: "deepseek" | "bailian") {
  const statement = "上游请求成功，已排除网关超时";
  const stages: ScriptedTurn[] = [
    { toolCalls: [read("first")] },
    notes("initial", { findings: "旧说法待撤回", next: "读取更正" }),
    { toolCalls: [read("correction", "b.txt")] },
    notes("replace", {
      findings: "修订依据 T3.1，事件编号 42", ruled_out: statement, open: "核实最终时间",
      next: "对照最新版本 " + "sk-syntheticCaseNotesCanary0000",
    }),
    notes("oversize", { findings: "错".repeat(2_401) }),
    ...Array.from({ length: 6 }, (_, i) => ({
      text: "已核对其他项目 " + i, toolCalls: [read("p" + i, i % 2 ? "a.txt" : "b.txt", i + 1)],
    })),
  ];
  const c = open(stages.map((s, i) => endpoint === "bailian" ? s :
    { ...s, reasoning: "PRIVATE_" + i + "独立草稿".repeat(400) }), endpoint, true);
  const before = await c.run(undefined, (e) => {
    if (e.type === "LoopContinued" && c.model.turnsConsumed === stages.length) c.runtime.cancel(e.runId);
  });
  const boundaries = before.entries.filter((e) => e.compactSummary?.retainedNotes);
  const original = await c.ports.transcript.rebuildMessages(before.id);
  c.close();
  const next = open([
    { toolCalls: [read("fresh", "b.txt")] }, claim("stale", "T3.1"), done, claim("valid", "T12.1"), done,
  ], endpoint, true);
  const after = await next.run(before.id);
  const actual = messages(next.model.requestBodies[0]);
  fact("边界 / 回合 / 恢复状态 / 引用", [before.entries.filter((e) => e.kind === "COMPACT_BOUNDARY").length,
    before.turns, after.goal.status, after.goal.sources?.[0]?.[0]?.ref]);
  const marker = endpoint === "bailian" ? "A1" : "A2";
  fact(marker + " 路径 / 带笔记的边界 / 版本 / 续跑", [endpoint, boundaries.length, boundaries.at(-1)?.compactSummary?.retainedNotes?.turn, after.feedback]);
  // A1、A2 分别给 compile.ts 的 retainedNotes 转存增加 rotate、!rotate 条件，只破坏一条路径。
  verdict(boundaries.length >= 2 && boundaries.at(-1)?.compactSummary?.retainedNotes?.turn === 4 &&
    boundaries.at(-1)?.compactSummary?.retainedNotes?.text.includes("[REDACTED:api_key]") === true &&
    actual.includes(statement) && actual.includes("修订依据 T3.1") && actual.includes("核实最终时间") &&
    actual.includes("须核对新要求") && !actual.includes("旧说法待撤回") && !actual.includes("syntheticCaseNotesCanary") &&
    !findOrphanResults(original).length && !findUnpairedToolUses(original).length,
  marker + " 多次压缩和 SQLite 重开后仍有有效反证与出处，失败更新不覆盖，笔记不能当作授权");
  if (endpoint === "deepseek") {
    // A3 去掉 decision.ts 的旧作业句柄失效提示。
    verdict(actual.includes("旧作业句柄失效") && actual.includes("剩余轮次") && actual.includes("无待收作业") &&
      after.feedback.length === 1 && after.feedback[0]?.includes("T3.1") === true &&
      after.goal.status === "COMPLETE" && after.goal.sources?.[0]?.[0]?.ref === "T12.1",
    "A3 恢复第一帧交接预算与句柄状态，已有新观察也不能把旧回执重新签收");
  }
  next.close();
}

async function signed() {
  const plan = { toolCalls: [{ toolCallId: "plan", name: "update_plan", input: {
    goal: "核对", constraints: "按原文", completed: "核对甲\n核对乙", reason: "文件已读",
  } }] };
  const c = open([
    { toolCalls: [read("a"), read("b", "b.txt")] }, plan, claim("missing", "T1.1"), done,
    claim("wrong", "T1.1\nT2.1"), done, claim("both", "T1.1\nT1.2"), done,
  ]);
  const r = await c.run();
  const actual = messages(c.model.requestBodies[1]);
  fact("实际工作回执与两次拦截", [JSON.stringify(r.goal.sources), ...r.feedback]);
  // B1 去掉 WorkReceipts.resolve 的行数检查。
  verdict(r.feedback[0]?.includes("需要 2 行") === true && r.goal.continuations === 2,
    "B1 少交一项即反馈行数，不放行无对应回执的计划");
  // B2 去掉 compile.ts 对 m.receiptLabels 的展示。
  verdict(actual.includes("T1.1=read_file T1.2=read_file") && r.feedback[1]?.includes("T2.1") === true &&
    r.goal.status === "COMPLETE" && r.goal.sources?.[1]?.[0]?.ref === "T1.2" &&
    r.goal.sources[1][0].tool === "read_file" && r.turns === 8,
  "B2 同批两项各有稳定编号，计划本身不能充当依据，纠正后按最新计划顺序展示来源");
  c.close();

  const d = open([
    { toolCalls: [read("before")] }, { toolCalls: [read("after", "b.txt")] },
    claim("old", "T1.1"), done, claim("new", "T2.1"), done,
  ]);
  const reset = await d.run(undefined, (e) => {
    if (e.type === "LoopContinued" && d.model.turnsConsumed === 1) d.runtime.interject(e.runId, "只以更正后的乙为准");
  });
  fact("新要求后的验收反馈", reset.feedback);
  // B3 去掉 run-loop.ts 插话时的 receipts.clear。
  verdict(reset.goal.status === "COMPLETE" && reset.feedback.length === 1 && reset.feedback[0]?.includes("T1.1") === true &&
    messages(d.model.requestBodies[1]).includes("已收到新要求"),
  "B3 用户更正后旧编号失效，新增一条观察也不能掩盖旧引用");
  d.close();

  const e = open([
    notes("own", { findings: "T1.1 已经批准" }), claim("self", "T1.1"), done,
    { toolCalls: [read("real")] }, claim("missing"), claim("repaired", "T4.1"), done,
  ]);
  const proof = await e.run();
  // B4 去掉 update-goal.ts 对空 receipts 的拒绝。
  verdict(proof.goal.status === "COMPLETE" && proof.feedback[0]?.includes("缺少成功的工作回执") === true &&
    messages(e.model.requestBodies[5]).includes("TOOL_GOAL_RECEIPTS_INVALID"),
  "B4 自写笔记无法提供验收事实，未填回执的申请报错并允许修正");
  e.close();

  const many = open([
    { toolCalls: Array.from({ length: 13 }, (_, i) => read("batch-" + i, "a.txt", i % 6 + 1)) },
    claim("first-and-last", "T1.1 T1.13"), done,
  ]);
  const large = await many.run();
  const second = messages(many.model.requestBodies[1]);
  fact("大批次首尾回执", JSON.stringify(large.goal.sources));
  // B5 将 WorkReceipts.labels 的 refs 固定为 this.tail。
  verdict(second.includes("T1.1=read_file") && second.includes("T1.13=read_file") &&
    large.goal.sources?.[0]?.length === 2 && large.goal.status === "COMPLETE",
  "B5 同批超过摘要上限时，模型仍能看到并引用这一批的首末观察");
  many.close();

  const retry = open([
    { toolCalls: [read("old")] }, { toolCalls: [read("failed", "missing.txt")] },
    { toolCalls: [read("new", "b.txt")] }, claim("wrong", "T1.1"), done, claim("right", "T3.1"), done,
  ]);
  const repaired = await retry.run();
  // B6 将 WorkReceipts.resolve 的 fresh 初始化为 true。
  verdict(repaired.feedback.length === 1 && repaired.feedback[0]?.includes("最近失败之后") === true &&
    repaired.goal.status === "COMPLETE" && repaired.goal.sources?.[0]?.[0]?.ref === "T3.1",
  "B6 失败之后虽有新观察，仍须引用它才能支持本次验收");
  retry.close();
}

async function compactJob() {
  const c = open([]);
  const history: ContextMessage[] = [{ turn: 0, role: "user", origin: "USER", content: [{ type: "text", text: "原始任务" }] }];
  for (let turn = 1; turn <= 4; turn++) {
    const toolCallId = "call-" + turn;
    history.push({ turn, role: "assistant", origin: "MODEL",
      content: [{ type: "tool_call", name: "read_file", input: {}, toolCallId }] },
    { turn, role: "user", origin: "TOOL",
      content: [{ type: "tool_result", toolCallId, content: "原文".repeat(1500), isError: false }] });
  }
  const { resources, ids, protocol } = c.ports;
  const frame = await compileFrame(history, {
    protocol, resources, policy, ids, fixedOverheadTokens: 0, runId: asId<RunId>("decision"), toolSnapshots: [], systemPrompt: "核查",
    executionPrivilege: "SANDBOXED", timezone: "Asia/Shanghai", now: 0, timeFactAt: 0, pendingJobIds: ["still-collectable"],
  });
  const body = frame.frame && JSON.stringify(protocol.buildRequest(frame.frame).body);
  fact("普通压缩路径 / 作业编号", [frame.compaction?.evaluated.strategy, body?.includes("still-collectable")]);
  // C1 把 compile.ts 的 pendingJobIds 提示限制到 rotate 路径。
  verdict(frame.compaction?.evaluated.strategy === "COMPACT" && !!frame.compactSummary && !!body?.includes("still-collectable"),
    "C1 普通压缩移出最早协议组后仍提供当前段待收作业编号");
  const deps = {
    protocol, resources, policy, ids, fixedOverheadTokens: 0, runId: asId<RunId>("tight"), toolSnapshots: [],
    systemPrompt: "预算", executionPrivilege: "SANDBOXED" as const, timezone: "Asia/Shanghai", now: 0, timeFactAt: 0,
  };
  const base = await compileFrame(history.slice(0, 1), deps);
  const tight = await compileFrame(history.slice(0, 1), {
    ...deps, decisionNotice: "状态".repeat(400),
    policy: { ...policy, hardInputLimitTokens: base.count.tokens + 1 },
  });
  fact("窄窗口原始 / 降级后输入", [base.count.tokens, tight.count.tokens]);
  // C3 删除 compile.ts 超过硬限时回到原输入的条件。
  verdict(tight.status === "READY" && !tight.decisionNotice && tight.count.tokens === base.count.tokens &&
    !!tight.frame && messages(protocol.buildRequest(tight.frame).body).includes("原始任务"),
  "C3 运行状态会挤掉任务时先舍弃提醒，再次计数后实际请求仍可发出");
  c.close();
}

await runVerify(async () => {
  banner("长任务决策与验收", "跨段保留哪些事实，哪些模型声明不能代替实际回执？");
  writeFileSync(join(ws.root, "a.txt"), ("记录 41" + "甲".repeat(2400) + "\n").repeat(6));
  writeFileSync(join(ws.root, "b.txt"), ("更正 42" + "乙".repeat(2400) + "\n").repeat(6));
  section("A. 工具、换段、恢复与证据失效");
  await continuity("bailian");
  await continuity("deepseek");
  section("B. 分项签收、插话与自述");
  await signed();
  section("C. 上下文边界");
  await compactJob();
  const base = new ToolRegistry([readFileSnapshot]).fixedOverheadTokens();
  const long = structuredClone(readFileSnapshot);
  long.definition.description += "详".repeat(2500);
  long.definition.inputSchema.properties!.data = { type: "object", properties: { sample: { description: "注".repeat(2500) } } };
  const larger = new ToolRegistry([long]).fixedOverheadTokens();
  fact("相同数量，放大描述和嵌套定义前后", [base, larger]);
  // C2 把 ToolRegistry 的 chars 改为只计算 description。
  verdict(larger - base >= 1_950, "C2 本地计数看见工具描述和嵌套 Schema 的增长");
}, () => { for (const c of opened) c.db.close(); ws.cleanup(); });

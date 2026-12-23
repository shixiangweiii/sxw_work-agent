/** 真实 Web、SQLite、CLI 与 Chromium 验收。替身模型按请求内容分流，子任务暂停到检查完前台身份。 */
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Page } from "playwright";
import type { ModelPort } from "@workagent/harness-runtime";
import { startService, type RunningService } from "../../../workagent-service/src/server.js";
import type { UiRunDetail, UiStateResponse } from "../../../web-api.js";
import { REPO_ROOT } from "../paths.js";
import { ScriptedModelPort, banner, fact, makeUsage, runVerify, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { webCommand } from "./fixtures/web-command.js";

const parentTask = "核对报价单，父任务私有备注 PARENT-42";
const childTask = "计算 3 件商品每件 6 元的总价";
const answer = "总价为 18 元。";
const workspace = tempWorkspace();
const root = join(workspace.root, "project");
let release: () => void;
const gate = new Promise<void>((resolve) => { release = resolve; });

const model: ModelPort = {
  async countTokens() { return 100; },
  async *invoke(request, signal, observer) {
    const { messages } = request.body as {
      messages: { content: { type: string; text?: string; content?: string; tool_use_id?: string }[] }[];
    };
    const blocks = messages.flatMap((m) => m.content);
    const child = blocks.some((b) => b.text?.includes(childTask));
    const receipt = blocks.findLast((b) => b.type === "tool_result");
    let turn: ScriptedTurn;
    if (child) {
      await gate;
      turn = { text: answer, toolCalls: [] };
    } else if (!receipt) {
      turn = { toolCalls: [{ toolCallId: "spawn", name: "agenttool", input: { action: "spawn", task: childTask } }] };
    } else if (receipt.tool_use_id === "spawn") {
      const { agentId } = JSON.parse(receipt.content!);
      turn = { toolCalls: [{ toolCallId: "wait", name: "agenttool", input: { action: "wait", agentId } }] };
    } else {
      turn = { text: receipt.content?.includes(answer) ? "已核对 18 元" : "核对失败", toolCalls: [] };
    }
    const usage = child ? makeUsage(71, 13, 9) : makeUsage(160, 22);
    return yield* new ScriptedModelPort([{ ...turn, reasoning: "fixture" }], undefined, 0, usage)
      .invoke(request, signal, observer);
  },
};

async function boot() {
  return startService({
    workspaceRoot: root, endpoint: "bailian", approvalMode: "DEFAULT",
    modelCatalog: loopbackModelCatalog(workspace.root, "bailian", {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }),
    composeOverrides: { modelPortOverride: model },
  });
}

function http(service: RunningService, path: string, body?: object) {
  return fetch(new URL(path, service.url), {
    headers: { Authorization: "Bearer " + service.token, "Content-Type": "application/json" },
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(webCommand(service, path, body)) : undefined,
  });
}

async function run(service: RunningService) {
  const start = await http(service, "/api/runs", { task: parentTask });
  if (!start.ok) throw new Error(await start.text());
  const { runId } = await start.json() as { runId: string };
  const detail = async () => (await http(service, "/api/runs/" + runId)).json() as Promise<UiRunDetail>;
  const deadline = Date.now() + 10_000;
  let parent = await detail();
  while (parent.liveInThisProcess && !parent.subagents?.length && Date.now() < deadline) {
    await sleep(20);
    parent = await detail();
  }
  const child = parent.subagents?.[0];
  if (!child) throw new Error("没有派生子任务 " + JSON.stringify(parent.timeline));
  const state = await (await http(service, "/api/state")).json() as UiStateResponse;
  const live = await service.host.history.detail(child.runId);
  fact("前台和子任务", [runId, child.runId, state.runs.length, state.conversations.length]);
  let parentText = "";
  let childText = "";
  const offParent = service.host.subscribe(runId, 0, (e) => {
    if (e.type === "ModelStreamDelta") parentText += e.payload.text;
  });
  const offChild = service.host.subscribe(child.runId, 0, (e) => {
    if (e.type === "ModelStreamDelta") childText += e.payload.text;
  });
  release();
  while (service.host.hasLiveRun() && Date.now() < deadline) await sleep(20);
  offParent();
  offChild();
  fact("父子订阅收到的流式正文", [parentText, childText]);
  // 注入 A：run-history 中子任务 liveInThisProcess 固定为 false。
  verdict(parent.liveInThisProcess && child.liveInThisProcess && !!live?.liveInThisProcess &&
    live.parentRunId === runId && state.runs.length === 1 && state.runs[0]?.runId === runId &&
    state.conversations.length === 1 && state.conversations[0]?.runIds.join() === runId &&
    parentText === "已核对 18 元" && childText === answer,
    "父子同时运行，各自只收到自己的流式正文，前台与可续聊历史只出现父任务");
  return { id: runId, childId: child.runId };
}

async function inspect(service: RunningService, id: string, childId: string) {
  const parent = await service.host.history.detail(id);
  const child = await service.host.history.detail(childId);
  const lines = (runId: string) => service.host.history.traceLines(runId) as Record<string, unknown>[];
  const trace = lines(childId);
  const header = trace[0];
  const ownEvents = (records: Record<string, unknown>[], runId: string) =>
    records.some((e) => e.kind === "event") && records.every((e) => e.kind !== "event" || e.runId === runId);
  const usage = parent?.subagents?.[0]?.usage;
  const total = parent?.snapshot.budgetUsage;
  const invocation = child?.turns[0]?.modelCalls[0]?.invocationId;
  const suffix = "/model-invocations/" + invocation;
  const audit = await (await http(service, "/api/runs/" + childId + suffix)).text();
  const wrong = await http(service, "/api/runs/" + id + suffix);
  fact("重启后子任务 Trace 行数与计费输入", [trace.length, usage?.billedInputTokens]);
  fact("父任务累计模型调用、计费输入和输出", [total?.modelCalls, total?.billedInputTokens, total?.outputTokens]);
  // 注入 B：删除 traceRunFields 的 parentRunId，独立回读丢失归属。
  verdict(header?.parentRunId === id && header.toolCallId === "spawn" && header.task === childTask &&
    trace.at(-1)?.kind === "footer" && ownEvents(trace, childId) && ownEvents(lines(id), id) &&
    audit.includes(childTask) && !audit.includes(parentTask) && wrong.status === 404 &&
    !JSON.stringify(trace).includes(parentTask) && child?.parentRunId === id && !child.history?.length &&
    child.outcome?.summary === answer && parent?.outcome?.summary === "已核对 18 元" &&
    usage?.billedInputTokens === 80 && usage.outputTokens === 13 && usage.modelCalls === 1 &&
    total?.modelCalls === 4 && total.billedInputTokens === 3 * 160 + 80 && total.outputTokens === 3 * 22 + 13,
    "重启后父任务总量包含子开销，父子事件、各自的任务与结论可独立读取");
  const blocked = await Promise.all([
    http(service, "/api/runs/" + childId + "/cancel", {}),
    http(service, "/api/runs/" + childId + "/resume", {}),
    http(service, "/api/runs", { task: "继续", conversationId: childId }),
  ]);
  fact("直接取消、恢复和续聊", blocked.map((r) => r.status));
  // 注入 C：server.ts 传给 ownsRun 的 command 改为 false，子任务取消会误报成功。
  verdict(blocked.every((response) => response.status === 409), "子任务只读，无法通过编号绕过父任务");
  const args = ["--import", "tsx", "apps/cli/src/main.ts", "--workspace", root];
  const options = { cwd: REPO_ROOT, timeout: 15_000, encoding: "utf8" as const };
  const list = execFileSync(process.execPath, [...args, "--list-runs"], options);
  const denied = spawnSync(process.execPath, [...args, "--resume", childId], options);
  fact("CLI 子任务", list.split("\n").find((line) => line.includes(childId)));
  // 注入 D：main.ts 跳过子任务列表打印，父行仍然存在。
  verdict(list.includes(id) && list.indexOf(childId) > list.indexOf(id) && list.includes(childTask) &&
    denied.status === 1 && denied.stderr.includes("--resume " + id),
    "CLI 列出父子归属，单独恢复子任务时提示对应的父编号");
}

async function browserCheck(service: RunningService, page: Page, id: string, childId: string) {
  const url = new URL(service.url);
  url.searchParams.set("conversation", id);
  await page.goto(url.href);
  const card = page.getByRole("region", { name: "子 Agent" }).getByRole("button");
  const text = await card.innerText();
  const width = await page.evaluate("document.documentElement.scrollWidth");
  await card.click();
  await page.locator("#runbar .rid").waitFor();
  const opened = await page.locator("#runbar .rid").innerText();
  const controls = await page.locator("#runbar .actions button").allInnerTexts();
  await page.getByRole("button", { name: "查看父任务" }).click();
  await page.locator("#runbar .rid").filter({ hasText: id }).waitFor();
  fact("子任务卡片和可用操作", [text, controls]);
  // 注入 E：run-history 将 item 置空，重开再无领取状态。
  verdict(text.includes(childTask) && text.includes("计费输入 80 / 输出 13") && text.includes("已完成") && text.includes("已领取") &&
    width === 390 && opened === childId && controls.join() === "查看父任务",
    "390px 工作台展示子任务费用与领取状态，打开只读检查器后能回到父任务");
}

await runVerify(async () => {
  banner("子 Agent 入口验收", "并发时前台是否唯一，重启后子任务能否独立检查，且不会被用作新对话？");
  section("A. Web 前台与历史");
  let service = await boot();
  const { id, childId } = await run(service).finally(async () => { release(); await service.close(); });
  section("B–E. 重启回读、HTTP 写保护、CLI 与浏览器");
  service = await boot();
  try {
    await inspect(service, id, childId);
    const browser = await chromium.launch().catch((error) => {
      if (!String(error).includes("Executable doesn't exist")) throw error;
      return chromium.launch({ channel: "chrome" });
    });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(10_000);
      await browserCheck(service, page, id, childId);
    } finally {
      await browser.close();
    }
  } finally {
    await service.close();
  }
}, workspace.cleanup);

/** 真实 Chromium、回环 HTTP、SQLite 和工具。两次启动各用独立脚本模型，目标只能由旧库恢复。 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Page } from "playwright";
import { startService, type RunningService } from "../../../workagent-service/src/server.js";
import { prepareSkills } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { webCommand } from "./fixtures/web-command.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict, type ScriptedTurn } from "./harness.js";

const workspace = tempWorkspace();
const root = join(workspace.root, "核对项目");
const objective = "只读核对 sample.txt 中的项目编号";
const step = "从源文件核实编号";
const evidence = "sample.txt 第一行是 ATLAS-384";
const plan = { goal: "核实编号", constraints: "只读" };
const tool = (toolCallId: string, name: string, input: object): ScriptedTurn =>
  ({ toolCalls: [{ toolCallId, name, input }], reasoning: "fixture" });
const answer = (text: string): ScriptedTurn => ({ text, toolCalls: [] });
type Body = { tools: { name: string }[]; messages: { content: { type: string; content?: string; tool_use_id?: string }[] }[] };
const hasGoalTool = (body: Body) => body.tools.some((t) => t.name === "update_goal");

async function boot(model: ScriptedModelPort) {
  return startService({
    workspaceRoot: root, registryFile: join(workspace.root, "workspaces.json"),
    endpoint: "bailian", approvalMode: "DEFAULT",
    modelCatalog: loopbackModelCatalog(workspace.root, "bailian", {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }),
    composeOverrides: { modelPortOverride: model, skillsCatalog: await prepareSkills(join(REPO_ROOT, "examples/skills")) },
  });
}

async function post(page: Page, path: string, click: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === path),
    click(),
  ]);
  if (!response.ok()) throw new Error("提交失败 " + await response.text());
  return response.json() as Promise<{ runId: string }>;
}

async function settled(service: RunningService, id: string) {
  const deadline = Date.now() + 10_000;
  while (service.host.hasLiveRun()) {
    if (Date.now() > deadline) throw new Error("执行未释放前台 " + id);
    await sleep(25);
  }
  const detail = await service.host.history.detail(id);
  if (!detail) throw new Error("找不到执行 " + id);
  return detail;
}

async function exercise(page: Page) {
  const ui = (testId: string) => page.getByTestId(testId);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = ui("composer");
  const card = ui("run-goal");
  const send = () => post(page, "/api/runs", () => ui("send").click());
  const first = new ScriptedModelPort([
    tool("plan", "update_plan", { ...plan, in_progress: step, reason: "开始核对" }),
    answer("已完成。"), answer("可以结束了。"), answer("工作已结束。"),
  ]);
  let service = await boot(first);
  let id: string;
  try {
    section("A. 输入校验和设置入口");
    await page.goto(service.url);
    await button("快捷任务和执行预算").click();
    await ui("goal-toggle").click();
    await ui("goal-hint").waitFor();
    const empty = (await input.inputValue()).trim() === "/goal" && await ui("send").isDisabled();
    await input.fill("/goal resume");
    const reserved = await ui("send").isDisabled();
    await button("取消设为目标").click();
    const restored = await input.inputValue();
    const rejected = [];
    for (const task of ["/goal", "/goal " + "文".repeat(4_001)]) {
      const res = await page.request.post(new URL("/api/runs", service.url).href, {
        headers: { Authorization: "Bearer " + service.token },
        data: webCommand(service, "/api/runs", { task }),
      });
      rejected.push(res.status());
    }
    fact("取消后草稿 / 空与超长目标的 HTTP 状态", [restored, ...rejected]);
    // 注入 A：将第二个 POST 替换为合法的 4000 字目标，服务会新建执行。
    if (!verdict(empty && reserved && restored === "resume" && rejected.join() === "400,400" &&
      (await service.host.listRuns()).length === 0 && first.turnsConsumed === 0,
      "空目标与管理命令禁发，取消保留正文，绕过界面直接提交空或超长目标均不产生执行")) return;

    const manifest = "使用技能：" + join(REPO_ROOT, "examples/skills/log-investigation/SKILL.md");
    await input.fill("/goal " + manifest + "\n" + objective);
    await button("快捷任务和执行预算").click();
    await button("选择技能").click();
    await page.getByRole("dialog").getByRole("button", { name: /weekly-brief/ }).click();
    const draft = await input.inputValue();
    fact("插入技能后草稿的首行", draft.split("\n")[0]);
    // A2 去掉插入时对独立路径行的换行保护，清单会变成行内文字。
    verdict(draft === "/goal /weekly-brief\n" + manifest + "\n" + objective,
      "A2 从菜单添加技能保留原有顶格路径点名、目标和多行正文");

    section("B. 计划未完成时连续三次早停");
    await input.fill(objective);
    await button("快捷任务和执行预算").click();
    await ui("goal-toggle").click();
    id = (await send()).runId;
    const paused = await settled(service, id);
    fact("运行 / 目标 / 已用轮次", [id, paused.status, paused.snapshot.turnCount]);
    await button("恢复执行").waitFor();
    const text = await card.innerText();
    const checks = paused.timeline.filter((item) => item.kind === "SYSTEM_NOTICE" && item.eventType === "LoopContinued");
    fact("工作台卡片", text);
    // 注入 B：将 in_progress 改为 pending，或从页面响应删除 LoopContinued，仍暂停但缺少可见的执行依据。
    verdict(paused.task === objective && paused.status === "PAUSED" && !paused.outcome &&
      paused.budget.policy.mode === "STANDARD" && paused.snapshot.turnCount === 4 &&
      paused.goal?.objective === objective && paused.goal.status === "PAUSED" && paused.goal.continuations === 2 &&
      paused.goal.steps?.[0]?.status === "in_progress" && paused.goal.steps[0].step === step &&
      checks.length === 2 && await page.getByRole("status").filter({ hasText: "目标检查" }).count() === 2 &&
      first.turnsConsumed === 4 && hasGoalTool(first.requestBodies[0] as Body) &&
      await card.getAttribute("data-status") === "PAUSED" && text.includes(step) && !!paused.goal.reason && text.includes(paused.goal.reason),
      "从菜单设置目标不改变预算，保留用户原文，模型提前收尾两次被拦截，第三次暂停并可恢复");
  } finally {
    await service.close();
  }

  const next = new ScriptedModelPort([
    tool("read", "read_file", { path: "sample.txt" }),
    tool("done", "update_plan", { ...plan, completed: step, reason: "已见原文" }),
    tool("check", "update_goal", { status: "complete", evidence, receipts: "T5.1" }),
    answer("项目编号为 ATLAS-384。"),
    answer("原文件是 sample.txt。"),
    tool("unmet", "declare_unmet", { requirement: "取得附件", status: "NOT_DONE", why: "缺少附件" }),
    answer("附件已经取得。"),
    answer("先前的执行缺少附件。"),
  ]);
  writeFileSync(join(root, "sample.txt"), "ATLAS-384\n");
  service = await boot(next);
  try {
    section("C. 服务重启后在工作台和白盒回读");
    const url = new URL(service.url);
    url.searchParams.set("conversation", id);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url.href);
    await button("恢复执行").waitFor();
    const reopened = await card.innerText();
    const box = await card.boundingBox();
    await ui("details").click();
    await button("打开白盒检查器").click();
    const inspector = await card.innerText();
    const inspectorBox = await card.boundingBox();
    fact("390px 工作台 / 白盒目标卡片宽度", [box?.width, inspectorBox?.width]);
    fact("重启后白盒", inspector);
    // 注入 C：白盒将 continuations 显示为 0，或禁用 650px 样式（卡片只剩 60px），工作台仍能正确回读。
    verdict(next.turnsConsumed === 0 &&
      [box, inspectorBox].every((rect) => rect && rect.width > 300 && rect.x >= 0 && rect.x + rect.width <= 390) &&
      reopened.includes(objective) && inspector.includes(step) && inspector.includes("自动续跑 2 次") &&
      await card.getAttribute("data-status") === "PAUSED",
      "服务重启未擅自调用模型，390px 工作台和白盒均能回读暂停目标与续跑记录");
    section("D. 原编号恢复并核对证据");
    await page.locator("#back-to-atlas").click();
    const resumed = await post(page, "/api/runs/" + id + "/resume", () => button("恢复执行").click());
    const completed = await settled(service, id);
    await page.locator('[data-testid="run-goal"][data-status="COMPLETE"]').waitFor();
    const receipt = (next.requestBodies[1] as Body).messages.flatMap((m) => m.content)
      .find((b) => b.type === "tool_result" && b.tool_use_id === "read");
    fact("恢复后的原执行 / 总模型次数 / 证据", [resumed.runId, completed.snapshot.budgetUsage.modelCalls, completed.goal?.evidence]);
    // 注入 D：将 check 提交的证据替换为别的非空文字，仍可完成，界面与本次核对依据不再一致。
    verdict(resumed.runId === id && completed.status === "COMPLETED" && completed.outcome?.kind === "SUCCESS" &&
      completed.snapshot.budgetUsage.modelCalls === 8 && completed.goal?.status === "COMPLETE" &&
      completed.goal.continuations === 2 && completed.goal.steps?.[0]?.status === "completed" &&
      completed.goal.evidence === evidence && (await card.innerText()).includes(evidence) &&
      hasGoalTool(next.requestBodies[0] as Body) && JSON.stringify(next.requestBodies[0]).includes(step) &&
      !!receipt?.content?.includes("ATLAS-384"), "恢复沿用目标、步骤与累计用量，读取原文并更新计划后显示达成证据");

    await card.getByText("引用的工作回执", { exact: false }).click();
    const summary = await card.innerText();
    await ui("details").click();
    await button("打开白盒检查器").click();
    const whiteBox = await card.innerText();
    // D2 将 RunView.tsx 中的 ref + " " + tool 去掉 ref。
    verdict(summary.includes("T5.1 read_file") && whiteBox.includes("T5.1 read_file") &&
      completed.goal?.sources?.[0]?.[0]?.ref === "T5.1", "D2 两个视图均展示本次重新观察的实际编号与工具名");
    await page.locator("#back-to-atlas").click();

    section("E. 同一对话普通追问");
    await input.fill("刚才核实的文件名是什么？");
    const followUp = await send();
    const ordinary = await settled(service, followUp.runId);
    const article = page.locator(`article[data-run-id="${followUp.runId}"]`);
    await article.getByRole("button", { name: "复制回复" }).waitFor();
    fact("追问 / 继承历史 / 模型调用", [followUp.runId, ordinary.history?.[0]?.runId, ordinary.snapshot.budgetUsage.modelCalls]);
    // 注入 E：将追问改为新建任务，仍只需一次调用，但历史为空。
    verdict(followUp.runId !== id && ordinary.history?.[0]?.runId === id && !ordinary.goal &&
      ordinary.outcome?.kind === "SUCCESS" && ordinary.snapshot.budgetUsage.modelCalls === 1 &&
      !hasGoalTool(next.requestBodies.at(-1) as Body) && await article.getByTestId("run-goal").count() === 0 &&
      await card.count() === 1, "普通追问保留前次结果，不继承目标、专用工具或自动续跑");

    section("F. 用多个技能追问，核对未达成目标的历史");
    await input.fill("/goal /");
    const skills = page.getByRole("listbox", { name: "技能" });
    await skills.getByRole("option", { name: /\/weekly-brief/ }).click();
    await page.keyboard.type("/lo");
    await skills.getByRole("option", { name: /\/log-investigation/ }).waitFor();
    await input.press("Enter");
    const tail = "/weekly-brief 取得附件并核实内容";
    await page.keyboard.insertText(tail);
    const attempt = await send();
    const unmet = await settled(service, attempt.runId);
    await page.locator('[data-testid="run-goal"][data-status="UNMET"]').waitFor();
    await input.fill("上一轮完成了吗？");
    const last = await settled(service, (await send()).runId);
    const excerpt = last.history?.find((item) => item.runId === attempt.runId);
    fact("后续模型收到的历史摘录", [excerpt?.outcomeKind, excerpt?.incompleteItems, excerpt?.reply]);
    // F1 去掉 excerpt 的未达成提示，历史就只剩与事实相反的模型正文。
    verdict(unmet.goal?.status === "UNMET" && !!excerpt?.reply.startsWith("目标未达成") &&
      excerpt.incompleteItems?.some((gap) => gap.includes("取得附件")) === true &&
      JSON.stringify(next.requestBodies.at(-1)).includes("目标未达成"),
    "F1 即使上次模型自称完成，追问仍能看到目标未达成和实际缺口");
    const active = unmet.turns[0]?.frame?.skills?.active;
    fact("追问目标 / 首帧激活", [unmet.goal?.objective, active?.map((s) => s.name + "/" + s.source)]);
    // F2 将 compose.ts 的 new Set(names) 改为只取第一项，仍有未达成回执，但首帧少了第二个技能。
    verdict(unmet.goal?.objective === "/weekly-brief /log-investigation " + tail &&
      active?.map((s) => s.name).join() === "weekly-brief,log-investigation" && active.every((s) => s.source === "user"),
    "F2 目标追问中鼠标和键盘可连续补全，手写重复名称后仍按点名顺序各激活一次");
  } finally {
    await service.close();
  }
}

await runVerify(async () => {
  banner("工作台目标", "提前收尾能否拦住，暂停后能否从原项目接续，追问是否独立？");
  const browser = await chromium.launch().catch((error) => {
    if (!String(error).includes("Executable doesn't exist")) throw error;
    return chromium.launch({ channel: "chrome" });
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await exercise(page);
  } finally {
    await browser.close();
  }
}, workspace.cleanup);

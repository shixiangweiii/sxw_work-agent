/**
 * 浏览器真的提交每一次选择，结果通过服务投影和重新打开的工作区交叉核对。
 * 不读取用户项目，不连接模型账号。模型、工具范围和临时目录沿用工作台验收。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { chromium, type Page } from "playwright";
import type { UiRunDetail } from "../../../web-api.js";
import { WorkspaceRegistry } from "../../../workagent-service/src/workspace-registry.js";
import { workspaceFixture } from "./fixtures/workspace.js";
import { banner, fact, runVerify, section, verdict } from "./harness.js";

type Fixture = Awaited<ReturnType<typeof workspaceFixture>>;
const turns = (run: UiRunDetail) => run.budgetAxes.find((a) => a.axis === "turns")!;
const notified = (run: UiRunDetail) => run.budget.decisions.map((d) => d.decision).join(" → ");

async function exercise(page: Page, { service, root }: Fixture) {
  const ui = (testId: string) => page.getByTestId(testId);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const card = ui("budget-checkpoint");
  const folder = (name: string) => page.locator(".sidebar .folder").filter({ hasText: name });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(10_000);

  async function preferences(limit: number) {
    await button("设置").click();
    await ui("execution-settings").click();
    await ui("global-mode").selectOption("STANDARD");
    await ui("global-turns").fill(String(limit));
    await ui("global-soft").fill("73");
    await ui("global-extra").fill("9");
    await ui("global-exhausted").selectOption("ASK_USER");
    await button("保存").click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  }

  async function switchTo(name: string) {
    await folder(name).click();
    await page.locator(".project-switch").filter({ hasText: name }).waitFor();
  }

  async function send(task: string) {
    await ui("composer").fill(task);
    const [res] = await Promise.all([
      page.waitForResponse("**/api/runs"),
      ui("send").click(),
    ]);
    if (!res.ok()) throw new Error("启动失败 " + await res.text());
    const { runId } = await res.json() as { runId: string };
    return { runId, body: res.request().postDataJSON() };
  }

  // 不能用“收到了 200”代替本次决策已生效。恢复段在后台推进，必须等到它让出前台。
  async function settled(id: string) {
    const end = Date.now() + 10_000;
    while (service.host.hasLiveRun()) {
      if (Date.now() > end) throw new Error("未按预期释放前台 " + id);
      await pause(30);
    }
    const detail = await service.host.history.detail(id);
    if (!detail) throw new Error("找不到原执行 " + id);
    return detail;
  }

  async function decide(id: string, action: string) {
    const [res] = await Promise.all([
      page.waitForResponse("**/api/runs/" + id + "/budget"),
      ui(action).click(),
    ]);
    if (!res.ok()) throw new Error("预算选择失败 " + await res.text());
    return res.request().postDataJSON();
  }

  service.workspaces.create(join(root, "第二项目"));
  await page.goto(service.url);
  section("A. 跨项目的默认预算");
  const version = service.host.info().budgetVersion;
  await preferences(6);
  await switchTo("第二项目");
  await page.reload();
  await ui("composer").waitFor();
  const saved = new WorkspaceRegistry(join(root, "workspaces.json")).preferences().execution;
  const info = service.host.info();
  const global = info.budgetDefaults.find((a) => a.axis === "turns");
  fact("落盘的配置", JSON.stringify(saved));
  fact("新项目默认轮数与来源", global?.limit + " / " + global?.source);
  // 注入 A1：保存时将 softLimitRatio 写死为 0.8，轮数仍正确，预警比例必须报错。
  verdict(saved.defaultMode === "STANDARD" && saved.onExhausted === "ASK_USER" &&
    saved.softLimitRatio === 0.73 && saved.defaultExtraTurns === 9 && saved.budgetOverrides.turns === 6 &&
    global?.limit === 6 && global.source === "GLOBAL" && info.budgetVersion !== version,
    "从注册表重读预警、追加与耗尽策略，切换项目后默认预算仍生效");
  // 浏览器已经按当前预算发送，HTTP 到达之前另一页把默认模式改成长任务。
  const prefs = service.workspaces.preferences();
  await page.route("**/api/runs", async (route) => {
    service.workspaces.savePreferences({ ...prefs, execution: { ...prefs.execution, defaultMode: "UNLIMITED" } });
    await route.continue();
  }, { times: 1 });
  const staleTask = "不应按另一页面的长任务设置启动";
  await ui("composer").fill(staleTask);
  const [stale] = await Promise.all([page.waitForResponse("**/api/runs"), ui("send").click()]);
  await stale.finished();
  const noRun = (await service.host.listRuns()).length === 0;
  fact("过期提交 / 当前生效模式", [stale.status(), service.host.info().budgetMode]);
  // 注入 A2：Composer.send 省略 expectedBudgetVersion，旧页会按未确认的模式启动执行。
  verdict(stale.status() === 409 && noRun && service.host.info().budgetMode === "UNLIMITED" &&
    stale.request().postDataJSON().expectedBudgetVersion === info.budgetVersion &&
    await ui("composer").inputValue() === staleTask,
    "版本不符时拒绝按另一页面的长任务设置启动，草稿没有被清除");
  service.workspaces.savePreferences(prefs);
  await page.reload();

  section("B. 单次覆盖、暂停后离开及返回");
  await ui("budget-menu").click();
  await ui("budget-custom").click();
  await ui("run-turns").fill("1");
  await ui("budget-apply").click();
  const task = "确认偏好，分步整理文档";
  const { runId, body } = await send(task);
  await button("用 Markdown").click();
  await card.waitFor();
  const first = await settled(runId);
  await page.reload();
  await card.waitFor();
  await switchTo("日常办公");
  await switchTo("第二项目");
  const row = ui("conversation").filter({ hasText: task });
  const status = await row.getAttribute("title");
  await row.click();
  await card.waitFor();
  const reopened = await settled(runId);
  await ui("budget-later").click();
  await ui("budget-return").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await card.waitFor();
  const box = await card.boundingBox();
  const initialValue = await ui("increment-turns").inputValue();
  const checkpoint = first.budget.checkpoint?.checkpointId;
  fact("原执行 / 检查点", runId + " / " + checkpoint);
  fact("侧栏状态 / 窄屏卡片宽度", status + " / " + box?.width);
  // 注入 B：把检查点卡片的初始追加值固定成 10，能正常返回卡片但不符合全局的 9。
  verdict(body.expectedBudgetVersion === info.budgetVersion && body.budgets?.turns === 1 &&
    first.status === "BUDGET_REQUIRED" && !first.liveInThisProcess && !first.outcome &&
    turns(first).used === 1 && turns(first).limit === 1 && first.budget.checkpoint?.blocked.includes("turns") === true &&
    !!checkpoint && reopened.budget.checkpoint?.checkpointId === checkpoint &&
    !!status?.includes("待追加") && initialValue === "9" && !!box && box.x >= 0 && box.x + box.width <= 390,
    "只覆盖当前执行，触顶让出前台，刷新、切项目及暂不处理后仍能在窄屏找到同一检查点");

  section("C. 原执行追加、拒绝过期应答、转入长任务");
  await ui("extra-5").click();
  const preset = await ui("increment-turns").inputValue();
  await ui("increment-turns").fill("1");
  const extension = await decide(runId, "budget-extend");
  await button("我做完了").click();
  await card.waitFor();
  const next = await settled(runId);
  // 同一执行第二次触顶，再发第一次应答。只验证前台占用不足以挡住这次请求。
  const replay = await page.request.post(new URL("/api/runs/" + runId + "/budget", service.url).href, {
    headers: { Authorization: "Bearer " + service.token },
    data: extension,
  });
  const afterReplay = await settled(runId);
  fact("首次追加 / 第二次触顶 / 重放", extension.increments?.turns + " / " + next.budget.checkpoint?.checkpointId + " / " + replay.status());
  // 注入 C1：将 +5 的点击处理改为写入 10。随后仍手填 +1，检查快捷按钮本身确实有效。
  verdict(preset === "5" && extension.checkpointId === checkpoint && extension.increments?.turns === 1 &&
    next.budget.checkpoint?.checkpointId !== checkpoint && turns(next).used === 2 && turns(next).limit === 2 &&
    replay.status() === 409 && afterReplay.status === "BUDGET_REQUIRED" &&
    afterReplay.budget.checkpoint?.checkpointId === next.budget.checkpoint?.checkpointId &&
    afterReplay.budget.decisions.length === 1 && turns(afterReplay).limit === 2,
    "追加额度而非重置计数，新检查点拒绝旧应答，未重复叠加或越过等待");
  await ui("budget-unlimited").click();
  await decide(runId, "budget-confirm-long");
  const continued = await settled(runId);
  await ui("long-meter").waitFor();
  await ui("details").click();
  const history = await ui("budget-history").innerText();
  fact("决定历史", notified(continued));
  fact("累计用量", JSON.stringify(continued.snapshot.budgetUsage));
  // 注入 C2：历史展示仅保留最后一项，运行仍成功，但看不见先前的追加记录。
  verdict(continued.status === "COMPLETED" && continued.budget.policy.mode === "UNLIMITED" &&
    notified(continued) === "EXTEND → UNLIMITED" && turns(continued).limit === undefined &&
    turns(continued).used === 3 && continued.snapshot.budgetUsage.modelCalls === 3 &&
    continued.snapshot.budgetUsage.toolCalls === 2 && history.includes("追加") && history.includes("长任务") &&
    (await service.host.listRuns()).length === 1, "两次决定保留在原执行中，转至长任务后计数继续累积，抽屉可追溯");
  await button("关闭执行详情").click();
  await page.setViewportSize({ width: 1320, height: 850 });

  section("D. 单次长任务与权限");
  await ui("new-task").click();
  const defaultTurns = service.host.info().budgetDefaults.find((a) => a.axis === "turns")?.limit;
  await ui("budget-menu").click();
  await ui("budget-long").click();
  await ui("long-warning").waitFor();
  const warning = await ui("long-warning").innerText();
  await ui("run-guard").uncheck();
  const long = await send("长任务整理会议纪要");
  await button("批准").click();
  const unlimited = await settled(long.runId);
  // 终态落库先于前台完成重取，必须等到本次交付卡出现，再核对统计。
  await page.locator(".rv-artifact").waitFor();
  const meter = await ui("long-meter").innerText();
  fact("长任务统计", meter);
  // 注入 D：长任务提交时遗漏关闭连续失败保护的选择，限制仍然在。
  verdict(defaultTurns === 6 && long.body.budgetMode === "UNLIMITED" &&
    !unlimited.budget.policy.guardFailures && unlimited.budgetAxes.every((a) => a.limit === undefined) &&
    unlimited.snapshot.budgetUsage.modelCalls === 2 && unlimited.snapshot.budgetUsage.toolCalls === 1 &&
    unlimited.timeline.some((e) => e.kind === "APPROVAL" && e.decidedBy === "HUMAN") &&
    unlimited.artifacts[0]?.verified === true && warning.includes("费用") && meter.includes("已关闭连续失败保护") &&
    meter.includes("模型 2 次") && meter.includes("工具 1 次") && meter.includes("计费输入 300 / 输出 80 Token"),
    "单次长任务按选择取消累计限额和失败保护，写入仍经人工批准并验证交付");

  section("E. 仅总结与主动结束");
  await ui("new-task").click();
  await preferences(1);
  const summary = await send("会议纪要，最后只作总结");
  await button("批准").click();
  await card.waitFor();
  const pending = await settled(summary.runId);
  await decide(summary.runId, "budget-summary");
  const summarized = await settled(summary.runId);
  fact("仅总结 / 模型和工具调用", notified(summarized) + " / " +
    [summarized.snapshot.budgetUsage.modelCalls, summarized.snapshot.budgetUsage.toolCalls]);
  // 注入 E1：仅总结按钮改发 STOP，原产物仍在，但模型不会再调用一次。
  verdict(pending.budget.policy.mode === "STANDARD" && turns(pending).limit === 1 && pending.artifacts[0]?.verified === true &&
    notified(summarized) === "SUMMARY" && summarized.snapshot.budgetUsage.modelCalls === 2 &&
    summarized.snapshot.budgetUsage.toolCalls === 1 && !summarized.budget.checkpoint &&
    summarized.artifacts[0]?.artifactId === pending.artifacts[0]?.artifactId,
    "下一次执行恢复标准额度，触顶后只增加一次总结，不再调工具或重写交付物");
  await ui("new-task").click();
  const stop = await send("会议纪要，保留已有产物");
  await button("批准").click();
  await card.waitFor();
  const beforeStop = await settled(stop.runId);
  const file = join(service.host.info().workspaceRoot, beforeStop.artifacts[0]!.path!);
  const original = readFileSync(file);
  const changed = card.getByText("文件已更改，原验证不再适用");
  writeFileSync(file, "暂停期间从浏览器外改写");
  await page.evaluate('window.dispatchEvent(new Event("focus"))');
  const reported = await changed.waitFor({ timeout: 3_000 }).then(() => true, () => false);
  writeFileSync(file, original);
  await page.evaluate('window.dispatchEvent(new Event("focus"))');
  const restored = await changed.waitFor({ state: "hidden", timeout: 3_000 }).then(() => true, () => false);
  fact("改写告警出现 / 原文件恢复后消失", [reported, restored]);
  // R2-23 去掉 useRunDetails 的 idle 刷新，未改变 updatedAt 的检查点会一直显示原验证。
  verdict(reported && restored &&
    (await settled(stop.runId)).budget.checkpoint?.checkpointId === beforeStop.budget.checkpoint?.checkpointId,
    "R2-23 焦点返回时重查当前检查点，能看到磁盘文件改写和恢复");
  await ui("inspect").click();
  await card.waitFor();
  const inspectorId = await page.locator("#runbar .rid").textContent();
  const mode = await page.locator("#budgetmode").inputValue();
  await decide(stop.runId, "budget-stop");
  const stopped = await settled(stop.runId);
  fact("白盒执行 / 决定 / 终态", [inspectorId, notified(stopped), stopped.status]);
  fact("浏览器异常", errors.length ? errors.join("\n") : "无");
  // 注入 E2：白盒结束按钮改发 SUMMARY，多调一次模型会被这里抓到。
  verdict(mode === "STANDARD" && inspectorId === stop.runId && notified(stopped) === "STOP" &&
    !stopped.budget.checkpoint && !!stopped.outcome && stopped.snapshot.budgetUsage.modelCalls === 1 &&
    stopped.artifacts[0]?.verified === true && beforeStop.artifacts[0]?.artifactId === stopped.artifacts[0].artifactId &&
    !errors.length, "白盒可直接处理同一检查点，主动结束不再调模型，已验证文件仍然保留");

  section("F. 多项同时触顶，另一页面改变审批档位");
  await page.locator("#back-to-atlas").click();
  await ui("new-task").click();
  await ui("budget-menu").click();
  await ui("budget-custom").click();
  await ui("run-modelCalls").fill("1");
  await ui("run-toolCalls").fill("1");
  await ui("budget-apply").click();
  const multi = await send("会议纪要，多项预算同时用尽");
  await button("批准").click();
  await card.waitFor();
  const held = await settled(multi.runId);
  const incomplete = await ui("budget-extend").isDisabled();
  const other = await page.context().browser()!.newPage();
  try {
    await other.goto(service.url);
    await other.getByRole("button", { name: "审批方式" }).click();
    await Promise.all([
      other.waitForResponse("**/api/approval-mode"),
      other.getByRole("button", { name: /自动批准.*自动放行一般操作/ }).click(),
    ]);
  } finally {
    await other.close();
  }
  await page.reload();
  await card.waitFor();
  await ui("increment-modelCalls").fill("2");
  await ui("increment-toolCalls").fill("3");
  const gated = await ui("budget-extend").isDisabled() && await ui("budget-unlimited").isDisabled();
  const recheck = ui("resume-mode-confirm");
  if (await recheck.isVisible()) await recheck.click();
  const decision = await decide(multi.runId, "budget-extend");
  const done = await settled(multi.runId);
  fact("触顶项 / 重新确认 / 新审批方式", [held.budget.checkpoint?.blocked.join("+"), gated, decision.expectedApprovalMode]);
  // 注入 F：ResumeContext 将 enable(!changed && !mismatch) 改为 enable(!mismatch)，
  // 按钮会在用户确认 AUTO 前提前启用，即使后续额度更新和原任务完成都正常也会翻红。
  verdict(incomplete && gated && held.budget.checkpoint?.blocked.join() === "turns,modelCalls,toolCalls" &&
    decision.expectedApprovalMode === "AUTO" && decision.checkpointId === held.budget.checkpoint.checkpointId &&
    done.status === "COMPLETED" && turns(done).limit === 10 &&
    done.budgetAxes.find((a) => a.axis === "modelCalls")?.limit === 3 &&
    done.budgetAxes.find((a) => a.axis === "toolCalls")?.limit === 4 &&
    done.snapshot.budgetUsage.toolCalls === 1 && !errors.length,
    "须补齐所有触顶项并确认其他页面更改的审批档位，续跑不会重复写入文件");
}

await runVerify(async () => {
  banner("工作台预算交互", "预算触顶后，用户能否在两个视图间继续同一次执行并看到实际用量？");
  const fixture = await workspaceFixture();
  try {
    const browser = await chromium.launch().catch((e) => {
      if (!String(e).includes("Executable doesn't exist")) throw e;
      return chromium.launch({ channel: "chrome" });
    });
    try {
      fact("Chromium", browser.version());
      await exercise(await browser.newPage({ locale: "zh-CN", viewport: { width: 1320, height: 850 } }), fixture);
    } finally {
      await browser.close();
    }
  } finally {
    await fixture.close();
  }
});

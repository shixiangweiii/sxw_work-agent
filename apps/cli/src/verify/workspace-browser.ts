/**
 * verify:workspace — 从生产构建打开工作台。所有操作都经真实 Chromium 交互，
 * 从磁盘、Run 投影和下一次模型输入交叉验收，避免把前端回显当作执行成功。
 * 调试入口 --serve [--seed] 只提供临时工作区和替身，退出时删除测试数据。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { banner, fact, runVerify, section, verdict } from "./harness.js";
import { filename, followup, memoryRevision, minutes, workspaceFixture } from "./fixtures/workspace.js";

type Fixture = Awaited<ReturnType<typeof workspaceFixture>>;

async function serve() {
  const fixture = await workspaceFixture("deepseek");
  try {
    if (process.argv.includes("--seed")) await fixture.seed();
    console.log("本地替身。请仅在此目录中演示，退出时只清理该目录。", fixture.root);
    console.log(fixture.service.url);
    await new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    });
  } finally {
    await fixture.close();
  }
}

async function exercise(page: Page, { service, root }: Fixture) {
  const errors: string[] = [];
  page.setDefaultTimeout(10_000);
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  const ui = (name: string) => page.getByTestId(name);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const run = (id: string) => page.locator(`article[data-run-id="${id}"]`);
  // 流式最后一个字可能比结算先到；等正式消息，不能把最后一个 delta 误当成终态。
  async function answer(id: string) {
    await run(id).getByRole("button", { name: "复制回复" }).waitFor();
    return run(id).locator(".rv-answer:not(.rv-stream)").last().innerText();
  }
  const project = join(root, "workbench");
  // 防止路径输入框回退到用户真实的默认目录。验收只能在本次临时目录中创建项目。
  await page.route("**/api/workspaces", (route) =>
    route.request().postDataJSON().path === project ? route.continue() : route.abort());
  // 保留浏览器实际打开的 EventSource，重现空增量和连接关闭后的迟到通知。
  await page.addInitScript(`
    window.EventSource = class extends EventSource {
      constructor(...args) { super(...args); window.lastInspectorStream = this; }
    };
  `);
  await page.goto(service.url, { waitUntil: "domcontentloaded" });

  async function send(text: string, enter = false): Promise<{ runId: string; conversationId: string }> {
    await ui("composer").fill(text);
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/runs"),
      enter ? ui("composer").press("Enter") : ui("send").click(),
    ]);
    if (!response.ok()) throw new Error("创建失败 " + await response.text());
    return response.json();
  }

  section("A. 新建并激活独立项目");
  await ui("new-project").click();
  await ui("project-name").fill("设计评审");
  await ui("project-path").fill(project);
  await Promise.all([
    page.waitForResponse("**/api/workspaces/*/activate"),
    ui("project-submit").click(),
  ]);
  await ui("project-submit").waitFor({ state: "hidden" });
  const workspace = service.workspaces.activeEntry();
  fact("激活项目", workspace?.name);
  // 注入 A：Dialogs.NewProject 的 name 改成 undefined，项目会显示为目录名 workbench。
  verdict(workspace?.name === "设计评审" && workspace.realPath === realpathSync(project) &&
    !new URL(page.url()).searchParams.has("t"), "项目名称与路径分别生效，首屏 Token 已从地址栏移除");

  section("B. 逐次审批、SSE、文件交付");
  await button("选择模型").click();
  await page.getByRole("button", { name: /deepseek-flash/ }).click();
  await button("选择思考档位").click();
  await button("最大 · max").click();
  await button("快捷任务和执行预算").click();
  await button("本次执行预算").click();
  await page.locator('input[name="turns"]').fill("11");
  await button("应用").click();
  const first = await send(minutes, true);
  const article = run(first.runId);
  const approval = article.locator('[data-pending-kind="APPROVAL"]');
  await approval.waitFor();
  const target = join(project, filename);
  const paused = service.host.pending(first.runId).length === 1 && !existsSync(target);
  await ui("new-task").click();
  const waiting = ui("conversation").filter({ hasText: minutes });
  await waiting.getByLabel("待确认").waitFor();
  await waiting.click();
  await approval.waitFor();
  const interjection = "请按截止日期排列";
  await ui("composer").fill(interjection);
  await ui("send").click();
  await page.getByText(/等待下一轮接收/).waitFor();
  await button("批准").click();
  await article.locator(".rv-stream").waitFor();
  await article.locator(".rv-artifact > summary").click();
  const preview = await article.locator(".rv-artifact pre").textContent();
  const detail = await service.host.history.detail(first.runId);
  const human = detail?.timeline.find((e) => e.kind === "APPROVAL" && e.decidedBy === "HUMAN");
  // B0 将 Composer 的 thinkingEffort 固定成 high 即红。
  verdict(detail?.spec.thinkingEffort === "max", "从思考菜单选最大后，服务投影的是这次执行冻结的 max");
  fact("交付文件", detail?.artifacts[0]?.path);
  fact("登记及验证", detail?.artifacts[0]?.verifyDetail);
  fact("模型和轮次上限", detail?.spec.modelId + " / " + detail?.budgetAxes.find((a) => a.axis === "turns")?.limit);
  // 注入 B1：Composer.send 的 budgets 改为 undefined，投影上限回到默认值。
  verdict(detail?.spec.modelId === "deepseek-flash" && detail.budgetAxes.find((a) => a.axis === "turns")?.limit === 11 &&
    detail.timeline.some((e) => e.kind === "USER_MESSAGE" && e.origin === "INTERJECTION" && e.text.endsWith(interjection)) &&
    await article.locator(".rv-user").filter({ hasText: interjection }).isVisible(),
    "指定模型和预算生效，切走仍可找回审批，执行中的补充说明确实进入下一轮");
  // 注入 B2：RunArtifacts 将 preview.content 替换为错误文本，仍有产物卡，但与磁盘的比较失败。
  verdict(paused && !!human && !!detail?.artifacts[0]?.verified &&
    detail.outcome?.deliveredArtifactIds.includes(detail.artifacts[0].artifactId) === true &&
    preview === readFileSync(target, "utf8") && await article.locator("table tbody tr").count() === 3,
    "批准前没有落盘，批准后观察到流式回复，Markdown 表格与验证通过的交付物可见，预览逐字匹配");

  section("C. 刷新后继续追问，打开白盒并返回");
  const memory = ["项目正文仅用于请求 甲", "个人偏好原文仅用于请求 乙"];
  mkdirSync(join(project, ".atlas"), { recursive: true });
  writeFileSync(join(project, ".atlas", "MEMORY.md"), memory[0]!);
  writeFileSync(join(root, "用户偏好.md"), memory[1]!);
  await page.reload({ waitUntil: "domcontentloaded" });
  await article.waitFor();
  const second = await send(followup);
  const followupAnswer = await answer(second.runId);
  const secondDetail = await service.host.history.detail(second.runId);
  fact("对话中的执行", first.runId + " → " + second.runId);
  // 注入 C1：Composer.send 不传 conversationId，替身收到的请求中就没有“样品复核”。
  verdict(followupAnswer === "首要行动是复核样品。" && secondDetail?.spec.modelId === "qwen3.7-plus" &&
    first.conversationId === second.conversationId && first.runId !== second.runId &&
    secondDetail?.history?.[0]?.runId === first.runId && await article.isVisible(),
    "同一对话新开执行，历史被实际传入模型，首条执行仍然可见");
  await ui("details").click();
  for (const row of await ui("run-memory").locator("summary").all()) await row.click();
  const memoryPanel = await ui("run-memory").innerText();
  await page.locator(".rv-history > summary").click();
  const carried = await page.locator(".rv-history").innerText();
  await button("打开白盒检查器").click();
  const inspected = await page.locator("#runbar .rid").textContent();
  await button("逐轮解剖").click();
  const inspectorMemory = await page.locator(".memory-digests").innerText();
  const digests = secondDetail?.memoryDigests ?? [];
  fact("记忆来源 / 字节", digests.map((item) => item.scope + "/" + item.bytes));
  // C3 白盒 SHA-256 改成仅显示前缀，完整哈希比较即失败。
  verdict(!detail?.memoryDigests && digests.map((item) => item.scope).join() === "project,user" &&
    digests.every((item, i) => {
      const text = memory[i]!;
      return item.bytes === Buffer.byteLength(text) && item.contentHash === createHash("sha256").update(text).digest("hex") &&
        !JSON.stringify(secondDetail).includes(text) && [memoryPanel, inspectorMemory].every((shown) =>
          shown.includes(item.label) && shown.includes(item.bytes + " 字节") && shown.includes(item.contentHash) && !shown.includes(text));
    }), "C3 新执行带入两个记忆来源，详情和检查器展示冻结的字节数和摘要，未复制正文");
  await page.locator("#back-to-atlas").click();
  await run(second.runId).waitFor();
  fact("检查器实际选中", inspected);
  // 注入 C2：main.inspect 将 run 参数设为 task.id，仍是有效的白盒地址，但定位到首个 Run。
  verdict(inspected === second.runId && carried.includes(first.runId) && carried.includes(filename) &&
    await article.isVisible(), "执行详情展示历史来源与产物，白盒选中第二次执行，返回后对话完整");

  section("D. 对话隔离、草稿、归档和搜索");
  const draft = "尚未发送的修改意见";
  await ui("composer").fill(draft);
  await ui("new-task").click();
  const blank = await ui("composer").inputValue() === "";
  const independent = await send(followup, true);
  const independentAnswer = await answer(independent.runId);
  const noLeak = await page.locator("article.rv-run").count() === 1;
  await ui("conversation").filter({ hasText: minutes }).click();
  await run(second.runId).waitFor();
  const restored = await ui("composer").inputValue();
  fact("独立任务及返回草稿", independent.conversationId + " / " + restored);
  // 注入 D1：Composer 草稿 key 去掉任务部分，新任务会带上之前的文字。
  verdict(noLeak && blank && restored === draft && independentAnswer === "当前对话没有纪要。" &&
    independent.conversationId !== first.conversationId,
    "另开任务收到不同回答，旧对话消息与草稿均未串入，返回可继续编辑");
  const renamed = "评审备忘录";
  await ui("conversation").filter({ hasText: followup }).hover();
  await button(followup + " 的选项").click();
  await button("重命名").click();
  await ui("rename-input").fill(renamed);
  await ui("rename-submit").click();
  const archivedRow = ui("conversation").filter({ hasText: renamed });
  await archivedRow.hover();
  await button(renamed + " 的选项").click();
  await page.getByText("归档", { exact: true }).click();
  await archivedRow.waitFor({ state: "hidden" });
  // 切走会关闭旧 RunHost，切回重新读库，不能只读到原对象内存中的归档标记。
  const projectButton = (name: string) => page.locator(".sidebar .folder").filter({ hasText: name });
  await projectButton("日常办公").click();
  await ui("conversation").waitFor({ state: "hidden" });
  await projectButton("设计评审").click();
  await ui("conversation").filter({ hasText: minutes }).waitFor();
  await ui("search").click();
  await ui("search-input").fill("备忘录");
  const hits = ui("search-item");
  const found = await hits.allTextContents();
  const saved = (await service.host.activity()).conversations.find((c) => c.id === independent.conversationId);
  fact("归档后搜索", found);
  // 注入 D2：Dialogs.SearchTasks 的过滤条件改成 !task.archived，找不到已归档的任务。
  verdict(saved?.archived === true && found.length === 1 && found[0]!.includes(renamed),
    "重命名与归档在切换项目后仍生效，不占侧栏，仍能通过标题搜索找回");
  await button("关闭").click();

  section("D3. 记忆修订的逐次审批与时间线");
  await ui("new-task").click();
  const revision = await send("申请修订项目记忆");
  const card = run(revision.runId).locator('[data-pending-kind="APPROVAL"]');
  const diff = await card.locator("pre").innerText();
  const once = !(await card.getByText("批准并在本次执行中自动放行一般操作").count());
  const whitebox = await page.context().newPage();
  let secondDiff;
  try {
    const url = new URL("/inspector.html", service.url);
    url.search = new URL(service.url).search;
    url.searchParams.set("run", revision.runId);
    await whitebox.goto(url.href);
    secondDiff = await whitebox.locator("#pending pre").innerText();
  } finally {
    await whitebox.close();
  }
  await card.getByRole("button", { name: "批准", exact: true }).click();
  await answer(revision.runId);
  const revised = await service.host.history.detail(revision.runId);
  const activity = revised?.timeline.find((entry) => entry.kind === "TOOL_ACTIVITY" && entry.toolName === "update_memory");
  const invocation = revised?.turns.at(-1)?.modelCalls[0]?.invocationId;
  const audit = invocation && await service.host.history.modelInvocationAudit(revision.runId, invocation);
  const lines = memoryRevision.split("\n");
  fact("双视图审批内容一致 / 结算 / 隐藏说明", [diff === secondDiff, revised?.outcome?.kind,
    activity?.kind === "TOOL_ACTIVITY" && activity.inputHidden]);
  // D3 将 projectTimeline 的记忆分支换回 a.input = c.input，时间线便会泄露完整修订。
  verdict(once && diff === secondDiff && diff.includes("- " + memory[0]) && diff.includes("+ " + lines.join("\n+ ")) &&
    revised?.outcome?.kind === "SUCCESS" && activity?.kind === "TOOL_ACTIVITY" && !!activity.inputHidden &&
    activity.input === undefined && !!audit && lines.every((line) =>
      !JSON.stringify(revised).includes(line) && JSON.stringify(audit.request?.body).includes(line)),
  "D3 两个视图均逐行展示新旧记忆，只能逐次审批。审计保留原文，普通执行详情隐藏修订入参");

  section("E. 提问、接管、停止与恢复");
  await ui("new-task").click();
  const interaction = await send("确认偏好");
  await button("用 Markdown").click();
  const note = "文件名已核对";
  await page.getByLabel("接手说明").fill(note);
  await button("我做完了").click();
  await answer(interaction.runId);
  const actions = (await service.host.history.detail(interaction.runId))?.timeline.filter((e) => e.kind === "TOOL_ACTIVITY");
  fact("人机通道", actions?.map((e) => e.toolName));
  // 注入 E1：RunActions 接管提交去掉 note，仍可结算但工具记录中没有操作员说明。
  verdict(!!actions?.[0]?.result?.includes('"choice":"用 Markdown"') &&
    !!actions[1]?.result?.includes(note), "提问选项和人工接管说明分别写入对应的工具结果");
  await ui("new-task").click();
  const stopped = await send("确认偏好并测试恢复");
  await button("用 Markdown").waitFor();
  // 提问时没有其他模型增量。分两次刷新分别投递正文和空块，避免同一帧合并掩盖清空。
  await page.waitForFunction("window.lastInspectorStream?.readyState === EventSource.OPEN");
  const delta = async (sequence: number, text: string) => {
    const data = JSON.stringify({ type: "ModelStreamDelta", payload: { text }, sequence });
    await page.evaluate(`window.lastInspectorStream.dispatchEvent(new MessageEvent("message", {
      data: ${JSON.stringify(data)}
    }))`);
  };
  const cursor = service.host.history.eventsFor(stopped.runId).at(-1)!.sequence;
  await delta(cursor + 0.25, "已收到的正文");
  const stream = run(stopped.runId).locator(".rv-stream");
  await stream.filter({ hasText: "已收到的正文" }).waitFor();
  await delta(cursor + 0.5, "");
  await page.evaluate("new Promise(resolve => setTimeout(resolve, 120))");
  // R2-10 将 append 的空块分支改为 this.clear() 会丢失上一帧。
  verdict(await stream.isVisible() && (await stream.innerText()).includes("已收到的正文"),
    "R2-10 已绘制的流式正文在下一帧收到空增量后仍可见");
  await ui("stop").click();
  await button("恢复执行").waitFor();
  const cancelled = (await service.host.history.detail(stopped.runId))?.status;
  const [restart] = await Promise.all([
    page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname.startsWith("/api/runs")),
    button("恢复执行").click(),
  ]);
  const inPlace = new URL(restart.url()).pathname === "/api/runs/" + stopped.runId + "/resume";
  if (inPlace) {
    await button("我做完了").click();
    await answer(stopped.runId);
  }
  const resumed = await service.host.history.detail(stopped.runId);
  fact("原执行状态", cancelled + " → " + resumed?.status);
  // 注入 E2：RunActions 的“恢复执行”改为 POST /api/runs，旧执行永远停在 CANCELLED。
  verdict(inPlace && cancelled === "CANCELLED" && resumed?.status === "COMPLETED",
    "停止以后恢复原执行，无需重放已完成步骤");

  section("F. 窄屏与浏览器异常");
  await page.setViewportSize({ width: 390, height: 844 });
  await ui("composer").fill("窄屏输入");
  const box = await ui("composer").boundingBox();
  const width = await page.evaluate("document.documentElement.scrollWidth");
  fact("页面宽度与输入框", width + "px / " + JSON.stringify(box));
  fact("浏览器错误", errors.length ? errors.join("\n") : "无");
  // 注入 F：Composer 最外层强制 minWidth 为 760px，将输入框推出右边界。
  verdict(!!box && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844 &&
    width === 390 && errors.length === 0, "390px 窄屏输入框完整可用，无全页横向滚动及浏览器错误");

  section("G. 白盒切换项目和执行时，草稿、旧审批与原连接相互隔离");
  await page.setViewportSize({ width: 1320, height: 850 });
  await page.goto(new URL("/inspector.html", service.url).href);
  const original = service.workspaces.activeEntry()!;
  const other = service.workspaces.list().find((w) => w.id !== original.id)!;
  const draftBox = page.locator("#task");
  const selected = (id: string) =>
    page.locator('#wspicker option[value="' + id + '"]:checked').waitFor({ state: "attached" });
  await selected(original.id);
  await draftBox.fill("仅供设计评审使用的附件清单");
  // 模拟另一个标签切走项目。当前页只有重新读取状态时才得知变化。
  await service.workspaces.switchTo(other.id);
  await page.locator("#refresh").click();
  await selected(other.id);
  const inherited = await draftBox.inputValue();
  fact("切换项目后草稿长度", inherited.length);
  // 注入 G1：删掉 clearWorkspaceSelection 中清空 task 的那一行。
  verdict(inherited === "", "外部切换项目后，白盒没有把原草稿带到另一个目录");
  await page.locator("#wspicker").selectOption(original.id);
  await page.locator("#runlist .rid").first().waitFor();
  await draftBox.fill("整理会议纪要，等待人工确认");
  const [created] = await Promise.all([page.waitForResponse("**/api/runs"), page.locator("#startbtn").click()]);
  const { runId } = await created.json() as { runId: string };
  await page.locator("#pending .primary").waitFor();
  await page.locator("#runbar .rid").filter({ hasText: runId }).waitFor();
  const pending = service.host.pending(runId);
  const posts: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "POST" && path.startsWith("/api/pending/")) posts.push(path);
  });
  // 在同一浏览器任务内切换两次，保证新 GET 尚未返回，避免依赖 localhost 时序。
  const [probe] = await Promise.all([
    page.evaluate<{ cleared: boolean; lateIgnored: boolean }>(`(() => {
      const old = window.lastInspectorStream;
      const oldButton = document.querySelector("#pending .primary");
      const panel = document.querySelector("#pending");
      const detail = document.querySelector("#runview");
      const index = document.querySelector("#runlist li.active .rid").textContent;
      document.querySelector("#runlist li:not(.active)").click();
      const cleared = panel.hidden && detail.hidden && !oldButton.isConnected;
      oldButton.click();
      const row = [...document.querySelectorAll("#runlist li")].find((li) => li.querySelector(".rid").textContent === index);
      row.click();
      old.dispatchEvent(new MessageEvent("pending", { data: ${JSON.stringify(JSON.stringify(pending))} }));
      return { cleared, lateIgnored: panel.hidden && old.readyState === EventSource.CLOSED };
    })()`),
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/runs/" + runId),
  ]);
  fact("即时撤下旧面板 / 旧点击的请求数 / 忽略旧连接", [probe.cleared, posts.length, probe.lateIgnored]);
  // 注入 G2：删掉 answer 开头的 runId 与 pendingId 核对，旧节点仍能发出批准请求。
  verdict(probe.cleared && posts.length === 0 && pending.length === 1 &&
    service.host.pending(runId)[0]?.pendingId === pending[0]?.pendingId,
    "旧详情和审批卡同步撤下，已移除按钮的迟到点击未发出请求，原审批仍待处理");
  // 注入 G3：删掉 connectSSE.current 中的 S.sse === es，A → B → A 后只比 runId 就会误收。
  verdict(probe.lateIgnored && errors.length === 0, "回到同一执行时，旧连接无法把审批通知重新画出来");
  if (service.host.pending(runId).length) {
    await page.locator("#pending .primary").click();
    await page.locator("#runbar .status.COMPLETED").waitFor();
  }
  await draftBox.fill("确认偏好，检查自定义回答");
  const [question] = await Promise.all([page.waitForResponse("**/api/runs"), page.locator("#startbtn").click()]);
  const questionId = (await question.json()).runId;
  const free = page.getByPlaceholder("或者自己写一个答案");
  await free.fill("   ");
  const before = posts.length;
  await button("用我写的").click();
  const focused = await page.evaluate('document.activeElement?.placeholder === "或者自己写一个答案"');
  // R2-09 删除 free.focus() 这一行会误发空答案，问题卡随即被销账。
  verdict(focused === true && posts.length === before && service.host.pending(questionId)[0]?.kind === "QUESTION",
    "R2-09 白盒的空白自定义答案只聚焦输入框，不提交或跳过问题");
  if (focused) await button("你自己定").click();
  await button("我做完了").click();
  await page.locator("#runbar .status.COMPLETED").waitFor();
  section("H. 临时授权在两个视图中可见且可撤销");
  await page.goto(service.url);
  const temporary = await send("临时批准测试");
  await button("批准并在本次执行中自动放行一般操作").click();
  await button("我做完了").waitFor();
  await ui("elevated").waitFor();
  const effective = service.host.info();
  const inspector = await page.context().newPage();
  inspector.setDefaultTimeout(8000);
  try {
    const url = new URL("/inspector.html", service.url);
    url.search = new URL(service.url).search;
    url.searchParams.set("run", temporary.runId);
    await inspector.goto(url.href);
    const revoke = inspector.getByRole("button", { name: "撤销临时授权" });
    await revoke.waitFor();
    const visible = (await inspector.locator("#svcinfo").innerText()).includes(temporary.runId);
    await revoke.click();
    await ui("elevated").waitFor({ state: "hidden" });
    await button("我做完了").click();
    await button("批准").waitFor();
    const pendingAgain = service.host.pending(temporary.runId)[0];
    fact("项目审批 / 临时授权 / 撤销后待处理", [effective.approvalModeId, effective.elevatedRunId, pendingAgain?.kind]);
    // 删除白盒授权标签中的 runId，或撤销只改界面不改宿主，均会失败。
    verdict(visible && effective.approvalModeId === "CONFIRM" && effective.elevatedRunId === temporary.runId &&
      !service.host.info().elevatedRunId && pendingAgain?.approval?.toolName === "write_file",
      "工作台提升、白盒看到执行编号并撤销，下一次写入重新询问");
    await button("批准").click();
    await answer(temporary.runId);
  } finally {
    await inspector.close();
  }

  section("I. 真实长命令的在途时钟、插话与单独停止");
  if (!service.host.info().toolNames.includes("run_shell")) {
    fact("跳过本段", "当前环境没有本地沙箱");
    return;
  }
  await ui("new-task").click();
  // 选用非默认端点，真实作业只在该端点的运行时里。
  await button("选择模型").click();
  await page.getByRole("button", { name: /deepseek-flash/ }).click();
  const active = await send("长命令动态测试");
  await button("批准").click();
  const panel = ui("active-attempt");
  await panel.getByText(/stdout 6 字节/).waitFor();
  const initial = await ui("attempt-clock").textContent();
  await panel.getByText(/收到心跳/).waitFor();
  const ticking = await ui("attempt-clock").textContent();
  const snapshot = await service.host.history.detail(active.runId);
  const job = snapshot?.jobs[0];
  fact("执行中时间 / 作业 / 标准输出字节", [initial, ticking, job?.id, job?.stdoutBytes]);
  // 注入 I1：LiveExecution 将 now - attempt.startedAt 改为 0，数据仍在刷新，时钟判据失败。
  verdict(!!job && job.status === "RUNNING" && job.stdoutBytes === 6 && initial !== ticking &&
    (await panel.innerText()).includes("等待本地样本") && (await panel.innerText()).includes("超时 1 分 0 秒") &&
    !(await panel.innerText()).includes("sample"), "默认视图在进程退出前显示描述、时钟、超时、输出量与心跳，未展示 stdout 原文");
  const reject = async (id: string, workspace: string, jobId = job!.id) => {
    const res = await fetch(new URL("/api/runs/" + id + "/stop-job", service.url), {
      method: "POST", headers: { Authorization: "Bearer " + service.token, "Content-Type": "application/json" },
      body: JSON.stringify({ jobId, activeWorkspaceId: workspace }),
    });
    return res.status;
  };
  const invalid = [
    await reject(active.runId, other.id), await reject(first.runId, original.id),
    await reject(active.runId, original.id, "invalid/job"),
  ];
  fact("错误项目 / 旧 Run / 非法句柄", invalid);
  // 注入 I2：移除 stop-job 的句柄形状校验，非法句柄从 400 变为 409。
  verdict(invalid.join() === "409,409,400" && service.host.hasLiveRun(), "拒绝过时面板和非法句柄，作业继续");
  await ui("composer").fill("请继续观察");
  await ui("send").click();
  const background = ui("active-job");
  await background.getByText(job!.id).waitFor();
  await panel.getByText("管理进程").waitFor();
  await page.reload({ waitUntil: "domcontentloaded" });
  await background.getByText(job!.id).waitFor();
  const [response] = await Promise.all([
    page.waitForResponse("**/stop-job"), background.getByRole("button", { name: "停止进程" }).click(),
  ]);
  const resumedText = await answer(active.runId);
  const finished = await service.host.history.detail(active.runId);
  fact("停止单进程 / 转回模型 / 最终状态", [response.status(), resumedText, finished?.status]);
  // 注入 I3：把 stopJob 替换为 cancel，Run 取消且替身无法接收工具结果。
  verdict(response.ok() && resumedText === "进程已停止，本轮继续。" && finished?.status === "COMPLETED" &&
    finished.jobs.length === 0 && !await background.count() && !await panel.count(),
    "插话提前让出，重载仍能看到原进程，停止后模型收到回执，任务继续到完成");
}

async function verify() {
  banner("Atlas 工作台浏览器验收", "用户在真实页面上可以新建项目、审批、交付、续聊、检查执行及恢复吗？");
  const fixture = await workspaceFixture("bailian", true, true);
  try {
    const browser = await chromium.launch().catch((e) => {
      if (!String(e).includes("Executable doesn't exist")) throw e;
      return chromium.launch({ channel: "chrome" });
    });
    try {
      fact("Chromium", browser.version());
      const context = await browser.newContext({ viewport: { width: 1320, height: 850 }, locale: "zh-CN" });
      const page = await context.newPage();
      await exercise(page, fixture);
    } finally {
      await browser.close();
    }
  } finally {
    await fixture.close();
  }
}

if (process.argv.includes("--serve")) await serve();
else await runVerify(verify);

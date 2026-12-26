/** 工作台协议回归。只在临时目录和回环 HTTP 下操作，不读取现有项目注册表。 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { asId, type RunEvent, type TranscriptEntry } from "@workagent/harness-runtime";
import { projectTimeline } from "../../../workagent-service/src/projection.js";
import { startService } from "../../../workagent-service/src/server.js";
import { WorkspaceRegistry } from "../../../workagent-service/src/workspace-registry.js";
import { DEFAULT_TOOLS } from "../compose.js";
import { webCommand } from "./fixtures/web-command.js";
import { ScriptedModelPort, fact, section, tempWorkspace, verdict } from "./harness.js";

function verifyRegistry(root: string) {
  const file = join(root, "shared.json");
  const first = new WorkspaceRegistry(file);
  const second = new WorkspaceRegistry(file);
  const real = join(root, "project");
  const project = first.create(real).entry!;
  const another = second.create(join(root, "second")).entry!;
  const all = new WorkspaceRegistry(file).list();
  // 将 update 的 this.load() 改回 this.data 会覆盖第一个实例新增的项目。
  verdict([project, another].every((p) => all.some((w) => w.id === p.id)),
    "两个注册表实例交替新增，重读仍能看到两个项目");

  const home = process.env.HOME;
  try {
    process.env.HOME = join(root, "home");
    mkdirSync(process.env.HOME);
    const aliases = ["/", process.env.HOME, real].map((target, i) => {
      const link = join(root, "alias-" + i);
      symlinkSync(target, link, "dir");
      return first.create(link);
    });
    fact("根目录别名 / 模拟主目录别名 / 合法项目别名", aliases.map((r) => r.ok));
    // checkedRoot 的真实路径比较若退回词法比较，两个禁止目录将通过。
    verdict(!aliases[0]!.ok && !aliases[1]!.ok && aliases[2]!.entry?.id === project.id,
      "别名不能放宽目录边界，合法项目别名仍指向原登记");
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
}

function verifyOrigins() {
  const entries: TranscriptEntry[] = ["用户任务", "预算提醒。", "。", "。"].map((text, i) => ({
    runId: asId("run_projection"), sequence: i + 1, createdAt: i, kind: "MESSAGE",
    message: {
      origin: i === 1 ? "RUNTIME" : "USER", role: "user", turn: i, content: [{ type: "text", text }],
      ...(i > 1 ? { interjectionId: "note_" + i } : {}),
    },
  }));
  const project = (events: RunEvent[]) => projectTimeline({ entries, events })
    .filter((m) => m.kind === "USER_MESSAGE").map((m) => m.origin + (m.interjectionId ?? "")).join();
  const event = { runId: asId("run_projection"), sequence: 5, occurredAt: 5, type: "InterjectionAccepted",
    payload: { content: "。" } } as RunEvent;
  const expected = "TASK,SYSTEM,INTERJECTIONnote_2,INTERJECTIONnote_3";
  // 将来源改回文本后缀匹配会把中文句号结尾的系统提示误判为插话。
  verdict(project([]) === expected && project([event]) === expected, "重复插话按身份关联，缺少事件流和相同后缀不改变来源");
}

export async function verifyWorkbenchContract() {
  section("工作区身份、原子切换、写命令校验、插话归属和预览");
  const { root, cleanup } = tempWorkspace();
  const registryFile = join(root, "workspaces.json");
  const workspaceRoot = join(root, "active");
  const filename = "测试预览.txt";
  const model = new ScriptedModelPort([
    { toolCalls: [{ toolCallId: "w1", name: "write_file", input: {
      path: filename, content: "初版", artifact_role: "DELIVERABLE",
    } }] },
    { toolCalls: [{ toolCallId: "w2", name: "write_file", input: { path: "审批延迟.txt", content: "第二次" } }] },
    { toolCalls: [], text: "结束" },
  ]);
  const svc = await startService({
    registryFile, workspaceRoot, endpoint: "bailian", approvalMode: "CONFIRM",
    composeOverrides: { modelPortOverride: model, tools: DEFAULT_TOOLS.filter((t) => t.definition.name === "write_file") },
  });
  const send = async (path: string, body: string, method = "POST") => {
    const res = await fetch(new URL(path, svc.url), {
      method, headers: { Authorization: "Bearer " + svc.token, "Content-Type": "application/json" }, body,
    });
    await res.body?.cancel();
    return res.status;
  };
  try {
    verifyRegistry(root);
    verifyOrigins();
    const previous = svc.host;
    const active = svc.workspaces.activeEntry()!;
    const bad = svc.workspaces.create(join(root, "bad")).entry!;
    mkdirSync(join(bad.realPath, ".workagent"));
    writeFileSync(join(bad.realPath, ".workagent", "conversations.json"), "{");
    const damaged = await svc.workspaces.switchTo(bad.id);
    const replaced = svc.workspaces.create(join(root, "replaced")).entry!;
    renameSync(replaced.realPath, replaced.realPath + "-saved");
    symlinkSync(workspaceRoot, replaced.realPath, "dir");
    const changed = await svc.workspaces.switchTo(replaced.id);
    fact("会话文件损坏 / 已登记目录被替换", [damaged.ok, changed.ok]);
    // 提前发布 active，损坏目标将覆盖上次激活记录。
    verdict(!damaged.ok && !changed.ok && svc.host === previous && (await previous.listRuns()).length === 0 &&
      new WorkspaceRegistry(registryFile).activeId() === active.id, "候选宿主启动失败或根目录改变时，原宿主和持久化身份保持一致");

    const other = svc.workspaces.create(join(root, "other")).entry!;
    const switchCode = await send("/api/workspaces/" + other.id + "/activate", "{");
    // 若激活端点跳过请求体解析，损坏的请求会切换项目并关闭原宿主。
    verdict(switchCode === 400 && svc.host === previous && svc.workspaces.activeEntry()?.id === active.id,
      "拒绝损坏的激活命令，继续使用原项目");
    if (svc.host !== previous) await svc.workspaces.switchTo(active.id);

    const start = webCommand(svc, "/api/runs", { task: "测试提交" });
    const posts = [JSON.stringify({ ...start, approvalMode: "AUTO" }), ...["activeWorkspaceId", "expectedApprovalMode",
      "expectedBudgetVersion"].map((field) => JSON.stringify({ ...start, [field]: undefined }))];
    const invalid = await Promise.all(posts.map((body) => send("/api/runs", body)));
    fact("旧审批字段 / 缺项目 / 缺审批方式 / 缺预算版本", invalid);
    // 删去旧字段拒绝逻辑，则第一个有效命令将错误启动执行。
    verdict(invalid.every((code) => code === 400) && model.turnsConsumed === 0 && !svc.host.hasLiveRun() &&
      svc.host.info().approvalModeId === "CONFIRM", "旧命令或缺少预期值必须在占用前台前拒绝");
    if (svc.host.hasLiveRun()) return;

    const { runId } = await svc.host.startRun("验证中文和二进制预览", {
      appBudget: svc.host.budgetPlan().select({ turns: 1 }),
    });
    for (let i = 0; !svc.host.pending().length && i < 300; i++) await delay(10);
    const card = svc.host.pending()[0]!;
    const path = "/api/runs/" + runId;
    const pendingPath = "/api/pending/" + card.pendingId;
    const damagedPosts = [];
    for (const url of [path + "/cancel", path + "/resume", pendingPath, "/api/preferences"]) {
      for (const raw of ["{", "null", "[]", "1"]) {
        damagedPosts.push(await send(url, raw, url === "/api/preferences" ? "PUT" : "POST"));
      }
    }
    damagedPosts.push(await send(pendingPath, JSON.stringify(webCommand(svc, pendingPath, { kind: "APPROVAL" }))));
    // 若 approved 缺席也当作拒绝，最后一个载荷会消费有效卡片。
    verdict(damagedPosts.every((code) => code === 400) && svc.host.pending()[0]?.pendingId === card.pendingId,
      "取消、恢复、应答和偏好更新拒绝损坏 JSON、非对象和缺少决定的应答");
    const receipts = [svc.host.interject(runId, "。"), svc.host.interject(runId, "。")];
    const decision = webCommand(svc, pendingPath, { kind: "APPROVAL", approved: true, alwaysForRun: true });
    await send(pendingPath, JSON.stringify(decision));
    for (let i = 0; svc.host.hasLiveRun() && i < 500; i++) await delay(10);
    const detail = (await svc.host.history.detail(runId))!;
    const received = detail.timeline.filter((m) => m.kind === "USER_MESSAGE" && m.origin === "INTERJECTION");
    // 去掉 releaseForeground 的 revokeRunElevation，或 run-loop 丢失插话 ID，均会留下差异。
    verdict(detail.status === "BUDGET_REQUIRED" && !svc.host.info().elevatedRunId && receipts[0] !== receipts[1] &&
      received.map((m) => m.kind === "USER_MESSAGE" && m.interjectionId).join() === receipts.join(),
    "预算暂停收回临时授权，同文插话按各自真实回执入库");

    const target = join(workspaceRoot, filename);
    const preview = () => svc.host.history.artifactPreview(runId, detail.artifacts[0]!.artifactId);
    const text = "文".repeat(200_000);
    writeFileSync(target, text);
    const chinese = await preview();
    const binary = Buffer.alloc(8 * 1024 * 1024, 0);
    binary[binary.length - 1] = 1;
    writeFileSync(target, binary);
    const approvalRun = await svc.host.startRun("预览期间审批");
    for (let i = 0; !svc.host.pending().length && i < 300; i++) await delay(10);
    const openCard = svc.host.pending(approvalRun.runId)[0]!;
    const answerPath = "/api/pending/" + openCard.pendingId;
    const answer = webCommand(svc, answerPath, { kind: "APPROVAL", approved: true });
    const mark = performance.now();
    let yielded = false;
    setImmediate(() => { yielded = true; });
    const reading = preview().then((result) => ({ result, yielded }));
    const answered = await send(answerPath, JSON.stringify(answer));
    const latency = Math.round(performance.now() - mark);
    const { result: large, yielded: responsive } = await reading;
    fact("8 MiB 预览期间审批响应（ms）/ 是否让出事件循环", [latency, responsive]);
    // 退回字符串 slice 会返回 60 万字节，或仅读前缀算哈希会遗漏二进制尾字节。
    verdict(chinese.ok && chinese.sizeBytes === 600_000 && chinese.truncated &&
      chinese.content === text.slice(0, Math.floor(512 * 1024 / 3)) &&
      answered === 200 && large.ok && responsive && large.truncated && large.content.length === 512 * 1024 &&
      large.diskHash === createHash("sha256").update(binary).digest("hex"),
    "中文按字节截断且不切坏字符，大文件在事件循环可响应时完成全量哈希");
    for (let i = 0; svc.host.hasLiveRun() && i < 500; i++) await delay(10);

    const checkpointId = detail.budget.checkpoint!.checkpointId;
    const before = (await previous.history.transcriptEntries(runId)).length;
    const cancelled: string[] = [];
    for (const decision of ["EXTEND", "STOP"] as const) {
      const attempt = previous.resumeRun(runId, {
        budgetDecision: { decision, checkpointId, ...(decision === "EXTEND" ? { increments: { turns: 1 } } : {}) },
      });
      // 让 Host 的 getRunSpec 先返回，再在 Runtime 的 getRunSpec 期间取消，覆盖两条异步认领路径。
      await Promise.resolve();
      previous.cancel(runId);
      await attempt.catch((e) => { if (e.message.includes("已取消恢复")) cancelled.push(decision); });
      for (let i = 0; previous.hasLiveRun() && i < 100; i++) await delay(10);
    }
    const retained = (await previous.history.detail(runId))!;
    fact("预检已取消 / 保留检查点", [cancelled.join("、"), retained.budget.checkpoint?.checkpointId]);
    // R2-07 移除 stopPausedRun 或 runtime.resume 调用传入的 signal，会提前消费同一个检查点。
    verdict(cancelled.join() === "EXTEND,STOP" && retained.status === "BUDGET_REQUIRED" &&
      retained.budget.checkpoint?.checkpointId === checkpointId && !retained.budget.decisions.length &&
      !retained.serviceError && (await previous.history.transcriptEntries(runId)).length === before,
    "R2-07 追加和本地结束在 Runtime 预检中取消，均不写入决策或改动检查点");

    let cleaned = 0;
    previous.onStreamClose(() => { throw new Error("模拟连接关闭异常"); });
    previous.onStreamClose(() => { cleaned++; });
    const owns = previous.ownsRun.bind(previous);
    previous.ownsRun = async (id) => {
      const owned = await owns(id);
      await svc.workspaces.switchTo(other.id);
      return owned;
    };
    const late = await fetch(new URL(path + "/events", svc.url), {
      headers: { Authorization: "Bearer " + svc.token }, signal: AbortSignal.timeout(5_000),
    });
    await late.body?.cancel();
    fact("迟到订阅 / 其他关闭回调", [late.status, cleaned]);
    // R2-08 删除 onStreamClose 的 closing 检查会误发 200，删除逐条 try/catch 会跳过第二条清理。
    verdict(late.status === 503 && cleaned === 1 && svc.host !== previous && !previous.onStreamClose(() => {}),
      "R2-08 关闭失败不妨碍其他连接清理，归属检查后才切换项目的迟到 SSE 无法注册");
  } finally {
    await svc.close();
    cleanup();
  }
}

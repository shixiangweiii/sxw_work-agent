/** 真磁盘、回环 SDK 和跨进程 SQLite，检查实际请求体而非只检查注册表。 */
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  asId, CollectingTraceSink, ToolRegistry, findOrphanResults, findUnpairedToolUses, type RunId,
} from "@workagent/harness-runtime";
import { isSandboxAvailable, skillTools } from "@workagent/tools-common";
import type { UiRunDetail, UiWorkspace } from "../../../web-api.js";
import { startService } from "../../../workagent-service/src/server.js";
import { compose, prepareSkills, ResumeToolsetMismatchError, SkillSelectionError } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { closeServer, startFakeProvider } from "./fixtures/fake-provider.js";
import { webCommand } from "./fixtures/web-command.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";

const ws = tempWorkspace();
const dir = join(ws.root, "skills");
const guide = join(dir, "brief");
const ref = join(guide, "references/look.md");
const task = "汇总周报";
const body = "正文标记-BRIEF";
const data = "资料标记-LOOK";
const second = "校订标记-EDIT";
const secret = "sk-fakeSkillMarker0123456789";
const read = (path: string) => ({ name: "read_skill_resource", input: { name: "brief", path } });
const activate = { name: "activate_skill", input: { name: "brief" } };
const once = (s: string, value: string) => s.split(value).length === 2;
const reject = async () => ({ approved: false, decidedBy: "HUMAN" as const });

function install(name: string, instructions: string, fields = "") {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "SKILL.md"), [
    "---", "name: " + name, "description: >-", "  选择标记", "  " + name, fields, "---", instructions,
  ].join("\r\n"));
  return root;
}

function setup() {
  install("brief", body + " " + secret, [
    "license: MIT", "compatibility: Node", "metadata: {version: \"2\"}", "allowed-tools: write_file run_shell",
  ].join("\n"));
  install("edit", second);
  for (const folder of ["scripts", "references", "assets"]) mkdirSync(join(guide, folder));
  writeFileSync(ref, data + " " + secret);
  writeFileSync(join(guide, "scripts/report.sh"), "echo script-marker > should-not-run");
  writeFileSync(join(guide, "assets/logo.bin"), Buffer.from([0, 254, 1]));
  install("bad--name", "跳过");
  install("duplicate", "跳过", "name: duplicate");
  install("empty", "");
  install("long", "长".repeat(32_001));
  install("header", "跳过", "compatibility: " + "a".repeat(501));
  writeFileSync(join(install("hidden", "跳过"), ".ENV.local"), "敏感文件");
  symlinkSync(ref, join(install("link", "跳过"), "look.md"));
  const privateFile = join(ws.root, "private-file");
  writeFileSync(privateFile, "不得读取");
  linkSync(privateFile, join(install("hardlink", "跳过"), "private-file"));
}

async function verifyCache() {
  const root = join(ws.root, "stable-skills");
  const dir = join(root, "cached");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: cached\ndescription: 复核版本\n---\n冻结正文");
  writeFileSync(join(dir, "first.txt"), "first");
  writeFileSync(join(dir, "second.txt"), "second");
  // 留过一秒的粗粒度文件时钟窗口，之后应能复用未变摘要，目标字节仍须真实读取。
  await delay(1_100);
  const catalog = await prepareSkills(root);
  const opened: string[] = [];
  const original = fsPromises.open;
  fsPromises.open = new Proxy(original, {
    apply(target, receiver, args) {
      opened.push(basename(String(args[0])));
      return Reflect.apply(target, receiver, args);
    },
  });
  syncBuiltinESMExports();
  try {
    await catalog.assertCurrent();
    const one = await catalog.read("cached", "first.txt");
    const two = await catalog.read("cached", "first.txt");
    fact("复核和连续两次读取实际打开的文件", opened);
    // V-06 去掉 assertCurrent 传给 scan 的 byName，清单和资源会全部再开一次。
    verdict(opened.join() === "first.txt,first.txt" && one.bytes.toString() === "first" && two.bytes.equals(one.bytes),
      "V-06 未变清单和其他资源复用已核对版本，两次读取只打开各自目标");
  } finally {
    fsPromises.open = original;
    syncBuiltinESMExports();
  }
  writeFileSync(join(dir, "second.txt"), "SECOND");
  const drift = await catalog.read("cached", "first.txt").then(() => false, () => true);
  const changed = await catalog.assertCurrent().then(() => false, () => true);
  // V-06 删去旧摘要和当前文件身份比较，等长修改会被误当成缓存命中。
  verdict(drift && changed, "V-06 未点名资源发生等长改写，读取和整目录预检均拒绝旧版本");
}

async function web() {
  section("B. Web → 回环 Anthropic SDK，逐帧核对渐进披露、显式点名和目录隔离");
  const provider = await startFakeProvider(activate, read("references/look.md"), activate);
  const service = await startService({
    workspaceRoot: join(ws.root, "web"), endpoint: "bailian",
    modelCatalog: loopbackModelCatalog(ws.root, "bailian", { bailian: provider.baseUrl, deepseek: provider.baseUrl }),
    composeOverrides: { skillsCatalog: await prepareSkills(dir) },
  });
  try {
    async function http<T>(path: string, input?: unknown) {
      const res = await fetch(new URL(path, service.url), {
        method: input ? "POST" : "GET",
        headers: { Authorization: "Bearer " + service.token, "Content-Type": "application/json" },
        body: input ? JSON.stringify(webCommand(service, path, input)) : undefined,
      });
      return { status: res.status, data: await res.json() as T };
    }
    async function submit(task: string, conversationId?: string) {
      const { data } = await http<{ runId: string; conversationId: string }>("/api/runs", { task, conversationId });
      if (!data.runId) throw new Error("Web 启动失败 " + JSON.stringify(data));
      for (let i = 0; i < 500; i++) {
        const result = (await http<UiRunDetail>("/api/runs/" + data.runId)).data;
        if (!result.liveInThisProcess) return { ...result, conversationId: data.conversationId };
        await delay(10);
      }
      throw new Error("Web 未结算");
    }
    const bad = await http("/api/runs", { task: "$missing 任务" });
    const first = await submit(task);
    const bodies = provider.messageBodies.map((b) => JSON.stringify(b));
    const states = bodies.map((b) => [b.includes("选择标记 brief"), once(b, body), once(b, data)]);
    fact("目录 / 正文 / 参考资料", JSON.stringify(states));
    const wire = provider.messageBodies[0] as { system: unknown; tools: { name: string; input_schema: {
      properties: { name?: { enum?: string[] } };
    } }[] };
    const names = wire.tools.filter((t) => ["activate_skill", "read_skill_resource"].includes(t.name))
      .map((t) => t.input_schema.properties.name?.enum);
    // B1 删除 compile.ts 里把完整正文拼到激活回执的分支。
    verdict(first.status === "COMPLETED" && isDeepStrictEqual(states, [
      [true, false, false], [true, true, false], [true, true, true], [true, true, true],
    ]) && isDeepStrictEqual(names, [["brief", "edit"], ["brief", "edit"]]) &&
      !JSON.stringify(wire.system).includes("选择标记") && !bodies[0]!.includes("look.md") &&
      bodies[1]!.includes("references/look.md") && !bodies[0]!.includes(body) && !bodies[1]!.includes(data) &&
      bodies.every((b) => ![secret, second, "script-marker", dir].some((s) => b.includes(s))) &&
      bodies[2]!.includes("[REDACTED:api_key]"),
    "B1 实际请求按需加载目录、脱敏指导、单个参考文件，重复激活不复制正文");
    const active = first.turns.map((t) => t.frame?.skills?.active ?? []);
    fact("每轮已激活数量", active.map((a) => a.length));
    // B2 去掉 run-loop.ts 中 frame.skills 到事件的投影。
    verdict(active.length === 4 && !active[0]!.length && active.slice(1).every((a) =>
      a.length === 1 && a[0]?.name === "brief" && a[0].source === "model" &&
      a[0].digest === service.host.info().skills?.[0]?.digest) && !JSON.stringify(active).includes(body),
    "B2 从 Web 历史能定位模型激活轮次、来源与冻结版本，元数据不含正文");
    const next = await submit("$edit $edit 复核", first.conversationId);
    const follow = JSON.stringify(provider.messageBodies.at(-1));
    fact("未知技能 / 显式追问", [bad.status, next.status]);
    // B3 将 Conversations.followUp 的输入复制退回只复制 task。
    verdict(bad.status === 400 && next.status === "COMPLETED" && once(follow, second) && !follow.includes(body) &&
      next.turns[0]?.frame?.skills?.active[0]?.source === "user",
    "B3 未知点名拒绝，追问首帧只加载新点名的技能，旧 Run 的激活不跨任务继承");
    const manifest = join(guide, "SKILL.md");
    const byPath = await submit(`核对记录\r\n使用技能：${manifest}\r\n保留来源\n使用技能: ${manifest}`, first.conversationId);
    const chosen = byPath.turns[0]?.frame?.skills?.active;
    const request = JSON.stringify(provider.messageBodies.at(-1));
    fact("按清单路径点名的首帧", chosen?.map(({ name, source }) => name + "/" + source));
    // B4 令 catalog.nameForManifest 始终返回 undefined。
    verdict(byPath.status === "COMPLETED" && chosen?.length === 1 && chosen[0]?.source === "user" &&
      chosen[0].name === "brief" && once(request, body) && !request.includes(secret) && !request.includes(data),
    "B4 追问正文中的独立点名行激活已登记的同一清单，首帧有且仅有一份脱敏指导");
    const examples = [
      `请解释使用技能：${manifest}`, `使用技能：${join(ws.root, "unregistered/brief/SKILL.md")}`,
      `使用技能：${guide}/../brief/SKILL.md`, `使用技能：${ref}`,
      "~~~text", `使用技能：${manifest}`, "~~~",
    ].join("\n");
    const ordinary = await submit(examples);
    const ordinaryRequest = JSON.stringify(provider.messageBodies.at(-1));
    // B5 删除 manifestSelections 中的 if (fence) continue。
    verdict(ordinary.task === examples && !ordinary.turns[0]?.frame?.skills?.active.length &&
      !ordinaryRequest.includes(body) && ordinaryRequest.includes(manifest),
    "B5 示例代码、普通路径引用、同名外部包、穿越路径和资源文件均不激活，任务原文保留");

    const single = await submit("/brief 汇总周报，正文里提到 /edit");
    const singleWire = JSON.stringify(provider.messageBodies.at(-1));
    const multi = "/edit\t$brief\n$edit /edit 汇总并复核";
    const combined = await submit(multi, single.conversationId);
    const combinedWire = JSON.stringify(provider.messageBodies.at(-1));
    const activeNames = [single, combined].map((run) =>
      run.turns[0]?.frame?.skills?.active.map((s) => s.name + "/" + s.source));
    fact("斜杠点名 / 追问首帧", JSON.stringify(activeNames));
    // B7 将 skillPrefix 的 $ 分支加上 !names.length，第二个仅用 $ 点名的技能就会丢失。
    verdict(isDeepStrictEqual(activeNames, [["brief/user"], ["edit/user", "brief/user"]]) &&
      once(singleWire, body) && !singleWire.includes(second) && combined.task === multi &&
      once(combinedWire, second) && once(combinedWire, body) && combinedWire.indexOf(second) < combinedWire.indexOf(body) &&
      !combinedWire.includes(secret) && !combinedWire.includes(data),
    "B7 单技能只认任务开头，多技能追问按首次点名顺序加载，混用 $ 和 / 也仅注入一次");
    const path = "/brief/notes.md /edit 请核对这段示例";
    const fileTask = await submit(path);
    const before = provider.messageBodies.length;
    const invalid = await http("/api/runs", { task: "/brief /missing 汇总" });
    fact("路径任务的激活数 / 混入未知技能的提交状态", [fileTask.turns[0]?.frame?.skills?.active.length, invalid.status]);
    // B8 将 skillPrefix 的 while 改为只识别 $，混入未知名称的命令会被当作普通任务接受。
    verdict(fileTask.task === path && fileTask.turns[0]?.frame?.skills?.active.length === 0 &&
      invalid.status === 400 && provider.messageBodies.length === before,
    "B8 文件路径不触发命令，多个点名中有未知技能时整次拒绝，不调用模型");
    const noGoal = await http("/api/runs", { task: "/goal /brief /edit" });
    const reserved = await http("/api/runs", { task: "/goal /brief status" });
    fact("仅点名 / 点名后管理命令", [noGoal.status, reserved.status]);
    // B9 将 goalObjective 中的 rest 改回未解析的 objective，点名就会被误作有效目标。
    verdict(noGoal.status === 400 && reserved.status === 400 && provider.messageBodies.length === before,
    "B9 在 /goal 后点名仍需填写实际目标，不能用技能前缀绕过管理命令检查");
    const sample = await submit(`/edit ~~~text\n使用技能：${manifest}\n~~~\n解释示例`);
    const sampleActive = sample.turns[0]?.frame?.skills?.active.map((s) => s.name);
    fact("紧接点名的围栏示例 / 已激活", sampleActive);
    // B11 把 manifestSelections 的输入改回整段 task，首行围栏就会被 /edit 遮住。
    verdict(sampleActive?.join() === "edit" && !JSON.stringify(provider.messageBodies.at(-1)).includes(body),
      "B11 点名后紧接的代码围栏仍能隔离路径示例，不额外加载技能");
    const other = await http<{ workspace: UiWorkspace }>("/api/workspaces", { path: join(ws.root, "other") });
    const moved = await http("/api/workspaces/" + other.data.workspace.id + "/activate", {});
    await submit(task);
    // B6 去掉 workspace-hosts.ts 对启动目录的 realPath 校验。
    verdict(moved.status === 200 && !service.host.info().skills &&
      !/activate_skill|read_skill_resource|选择标记/.test(JSON.stringify(provider.messageBodies.at(-1))),
    "B6 其他工作区没有继承目录、技能工具或模型提示");
    const disabled = await http<{ error?: string }>("/api/runs", { task: "/brief 在新项目继续" });
    fact("未启用目录时的点名", [disabled.status, disabled.data.error]);
    // B10 删除 taskInput 对无目录时 names.length 的拒绝，服务会在新工作区创建第二次执行。
    verdict(disabled.status === 400 && !!disabled.data.error?.includes("--skills-dir") &&
      (await service.host.listRuns()).length === 1, "B10 未启用技能目录时提示启动参数，不静默执行无技能任务");
    const literal = await submit("/goal $100");
    fact("未启用技能时的金额目标", literal.goal?.objective);
    // B12 让 goalObjective 无条件剥离 $ 前缀，$100 就会被拒为空目标。
    verdict(literal.goal?.objective === "$100" && !literal.turns[0]?.frame?.skills,
      "B12 未启用技能时保留以美元符号开头的目标原文");
  } finally {
    await service.close();
    await closeServer(provider.server);
  }
}

async function coverage() {
  section("E. 日志排查技能，离线检查样本覆盖、范围与计数下界");
  const catalog = await prepareSkills(join(REPO_ROOT, "examples/skills"));
  const script = await catalog.read("log-investigation", "scripts/coverage.mjs");
  const path = join(ws.root, "coverage.mjs");
  writeFileSync(path, script.bytes);
  const from = 1_800_000_000;
  const command = (rows: string[], ...args: string[]) => spawnSync(process.execPath, [
    path, "--from", String(from), "--to", String(from + 360), "--unit", "example", ...args,
  ], { encoding: "utf8", timeout: 10_000, input: rows.join("\n") });
  const samples = Array.from({ length: 4_000 }, (_, i) => JSON.stringify({
    time: from + i % 18, unit: "example", eventId: `event-${i}`, message: secret,
  }));
  const capped = command(samples, "--limit", "4000");
  fact("触顶样本", capped.stdout.trim());
  // E1 将脚本中的 inputRows >= limit 改成 inputRows > limit。
  verdict(capped.status === 0 && !capped.stderr && isDeepStrictEqual(JSON.parse(capped.stdout), {
    inputRows: 4000, invalidRows: 0, outsideWindow: 0, unknownUnit: 0, otherUnit: 0, matchedRows: 4000,
    windowSeconds: 360, observedSeconds: 18, firstTime: from, lastTime: from + 17,
    distinctEventIds: 4000, reachedSampleLimit: true, exactTotalKnown: false,
  }), "E1 六分钟请求只覆盖 18 个秒点，标注采样触顶与总数未知，不回显原文或标识符");
  const mixed = command([
    samples[0]!, samples[0]!, JSON.stringify({ time: String(from + 359), contents: { unit: "example" } }),
    JSON.stringify({ time: from + 360, unit: "example" }), JSON.stringify({ time: from, unit: "other" }),
    JSON.stringify({ time: from, unit: "example", contents: { unit: "other" } }), JSON.stringify({ time: from }),
    JSON.stringify({ time: null, unit: "example" }), "malformed-" + secret,
  ]);
  fact("跨单元、缺失字段和重复", mixed.stdout.trim());
  // E2 将 time >= to 改成 time > to。
  verdict(mixed.status === 0 && !mixed.stderr && isDeepStrictEqual(JSON.parse(mixed.stdout), {
    inputRows: 9, invalidRows: 2, outsideWindow: 1, unknownUnit: 2, otherUnit: 1, matchedRows: 3,
    windowSeconds: 360, observedSeconds: 2, firstTime: from, lastTime: from + 359,
    distinctEventIds: 1, reachedSampleLimit: null, exactTotalKnown: false,
  }), "E2 左闭右开，缺失或冲突的单元单列，保留空白时段，重复与缺失 ID 不抬高下界");
}

async function permissions() {
  section("C. 资源边界、同批激活、拒绝写入、上下文总量");
  const trace = new CollectingTraceSink();
  const big = install("large", "甲".repeat(25_000));
  const other = install("another", "乙".repeat(25_000));
  const model = new ScriptedModelPort([
    { toolCalls: [
      read("references/look.md"), { ...activate, input: { name: "missing" } }, activate,
      read("../private-file"), read(ref), read("references/../SKILL.md"),
      read("scripts/report.sh"), read("assets/logo.bin"),
    ].map((call, i) => ({ ...call, toolCallId: "case-" + i })) },
    { toolCalls: [
      { toolCallId: "write", name: "write_file", input: { path: "forbidden.md", content: "test" } },
      { toolCallId: "shell", name: "run_shell", input: { command: "echo denied > should-not-run" } },
    ] },
    { toolCalls: [], text: "完成" },
  ]);
  const c = compose({
    workspaceRoot: ws.root, skillsCatalog: await prepareSkills(dir), trace,
    approvalDecider: reject, modelPortOverride: model,
  });
  try {
    let limit = false;
    try { c.makeRunSpec("$large $another 超限"); } catch (error) { limit = error instanceof SkillSelectionError; }
    // C1 删除 taskInput 的累计量检查。
    verdict(limit, "C1 显式点名按合计大小拒绝超限正文，不截断指导");
    for await (const _ of c.runtime.start(c.makeRunSpec("检查技能包"))) { /* 使用真实的批执行器 */ }
    const id = trace.events[0]!.runId;
    const results = (await c.ports.transcript.rebuildMessages(id)).flatMap((m) => m.content)
      .filter((b) => b.type === "tool_result");
    fact("各调用是否出错", results.map((r) => r.isError));
    const traceText = JSON.stringify(trace.events);
    // C2 把目录查找中的 path === wanted 改成只判 wanted 非空。
    verdict(isDeepStrictEqual(results.slice(0, 8).map((r) => r.isError), [true, true, false, true, true, true, false, false]) &&
      results[0]!.content.includes("TOOL_SKILL_INACTIVE") && results[1]!.content.includes("TOOL_SKILL_UNKNOWN") &&
      results[6]!.resourceRefs?.[0]?.kind === "text" && results[7]!.resourceRefs?.[0]?.kind === "binary" &&
      traceText.includes("scripts/report.sh") && ![body, data, secret, "script-marker"].some((s) => traceText.includes(s)),
    "C2 未激活、未知名称、绝对路径与穿越均拒绝，同批合法脚本与二进制仅以对应资源类型提供，事件不复制内容");
    const approvals = trace.byType("ApprovalDecided").map((e) => e.payload.approved);
    fact("技能声明预授权后实际决定", approvals);
    // C3 将 evaluatePolicy 的 requiresApprovalFor 分支短路为 ALLOW。
    // 未装配本机沙箱的环境不应注册 Shell，必须直接报未知工具。
    const shell = isSandboxAvailable();
    verdict(isDeepStrictEqual(approvals, shell ? [false, false] : [false]) &&
      (shell || !!results.at(-1)?.content.includes("TOOL_NOT_FOUND")) &&
      !existsSync(join(ws.root, "forbidden.md")) && !existsSync(join(ws.root, "should-not-run")),
    "C3 allowed-tools 不能覆盖审批，加载脚本不会执行，拒批后没有文件副作用");

    // 已创建 Run 的资源读取仍须核对版本。专门在执行第一轮之后替换内容。
    const modified = new ScriptedModelPort([
      { toolCalls: [{ ...read("references/look.md"), toolCallId: "changed" }] },
      { toolCalls: [], text: "停止" },
    ]);
    c.ports.model = modified;
    const original = readFileSync(ref);
    try {
      for await (const event of c.runtime.start(c.makeRunSpec("$brief 请读参考资料"))) {
        if (event.type === "AttemptStarted") writeFileSync(ref, "替换内容");
      }
      const request = JSON.stringify(modified.requestBodies.at(-1) ?? {});
      // C4 去掉 catalog.current 对包摘要的一致性检查。
      verdict(request.includes("TOOL_SKILL_UNAVAILABLE") && !request.includes("替换内容"),
        "C4 运行中替换资源会使读取失败，替换内容不进入模型上下文");
    } finally {
      writeFileSync(ref, original);
    }
  } finally {
    c.db.close();
    for (const folder of [big, other]) rmSync(folder, { recursive: true });
  }
}

async function recovery() {
  section("D. 多次压缩、进程强杀、版本漂移和同版续跑");
  const child = spawnSync(process.execPath, [
    "--import", "tsx", join(REPO_ROOT, "apps/cli/src/verify/workers/skills-crash.ts"), ws.root,
  ], { encoding: "utf8", timeout: 60_000 });
  if (child.signal !== "SIGKILL") throw new Error("未到达预期退出窗口 " + child.stderr.slice(-400));
  const id = asId<RunId>(readFileSync(join(ws.root, "crash-run"), "utf8"));
  const trace = new CollectingTraceSink();
  const model = new ScriptedModelPort([
    { toolCalls: [activate, read("references/look.md")].map((call, i) => ({ ...call, toolCallId: "resume-" + i })) },
    { toolCalls: [], text: "完成" },
  ]);
  const open = async () => compose({
    workspaceRoot: ws.root, skillsCatalog: await prepareSkills(dir), trace, approvalDecider: reject, modelPortOverride: model,
  });
  const c = await open();
  try {
    const entries = await c.ports.transcript.readAll(id);
    const boundaries = entries.filter((e) => e.kind === "COMPACT_BOUNDARY");
    const history = await c.ports.transcript.rebuildMessages(id);
    fact("已提交压缩边界", boundaries.length);
    // D1 去掉 compile.ts 在压缩摘要上保存的 retainedSkills。
    verdict(boundaries.length >= 3 && history.some((m) => m.retainedSkills?.[0]?.name === "brief") &&
      entries.some((e) => e.message?.content.some((b) => b.type === "tool_result" && b.content.includes(data))) &&
      !JSON.stringify(history).includes(data) && !findOrphanResults(history).length && !findUnpairedToolUses(history).length,
    "D1 激活所在协议组与同批资料已移出，压缩边界仍保留正文，工具配对完整");
    const original = readFileSync(ref);
    writeFileSync(ref, "漂移标记");
    const drift = await open();
    const rejected: boolean[] = [];
    try {
      for (const host of [c, drift]) {
        try {
          for await (const _ of host.runtime.resume(id)) { /* 必须在首个事件前拒绝 */ }
          rejected.push(false);
        } catch (error) { rejected.push(error instanceof ResumeToolsetMismatchError); }
      }
    } finally {
      drift.db.close();
      writeFileSync(ref, original);
    }
    fact("常驻 / 重启的恢复拒绝", rejected);
    // D2 删除 compose.ts 中 assertResumeTools 的 assertCurrent 调用。
    verdict(rejected.every(Boolean) && !model.turnsConsumed && !trace.events.length &&
      isDeepStrictEqual(entries, await c.ports.transcript.readAll(id)) && await c.ports.runs.getStatus(id) === "RUNNING",
    "D2 只改参考文件也会在任何恢复事件、模型调用和数据库写入前拒绝");
    for await (const _ of c.runtime.resume(id)) { /* 新进程使用冻结事实 */ }
    const [first = "", last = ""] = model.requestBodies.map((b) => JSON.stringify(b));
    fact("恢复后模型请求数", model.turnsConsumed);
    // D3 去掉 run-batch.ts 的 modelSkills(ctx.messages)，重复激活会重发正文。
    verdict(once(first, body) && once(first, second) && !first.includes(data) && once(last, body) && once(last, data) &&
      !last.includes(secret) && trace.byType("ToolProgress").some((e) => e.payload.note.includes("复用技能")) &&
      await c.ports.runs.getStatus(id) === "COMPLETED", "D3 同版恢复首帧完整，重复激活复用正文，资源可以重新读取");
  } finally {
    c.db.close();
  }
}

await runVerify(async () => {
  banner("原生 Agent Skills", "模型看到了什么，读了哪些文件，恢复后依据哪个版本？");
  section("A. 标准字段与不安全包隔离");
  setup();
  const catalog = await prepareSkills(dir);
  const [brief] = catalog.snapshots;
  fact("可用技能", catalog.snapshots.map((s) => s.name));
  fact("隔离说明", catalog.notices.map((n) => n.text));
  // A1 将 catalog.ts 的名称联合约束改为目录同名即可，bad--name 会进入目录。
  verdict(catalog.snapshots.map((s) => s.name).join() === "brief,edit" && catalog.notices.length === 8 &&
    brief?.description === "选择标记 brief" && brief.license === "MIT" && brief.compatibility === "Node" &&
    brief.metadata?.version === "2" && brief.allowedTools === "write_file run_shell" &&
    !JSON.stringify(catalog.snapshots).includes(body),
  "A1 解析折叠 YAML 与可选字段，隔离非法名称、重复键、空正文、超限、凭证路径、软硬链接");
  const small = new ToolRegistry(skillTools(catalog).snapshots).fixedOverheadTokens();
  const extra = install("test-" + "a".repeat(59), "补充");
  const large = new ToolRegistry(skillTools(await prepareSkills(dir)).snapshots).fixedOverheadTokens();
  rmSync(extra, { recursive: true });
  fact("加入 64 字符名称前后估算的工具开销", [small, large]);
  // A2 去掉 ToolRegistry 对枚举长度的补偿，两次都只计算工具数量。
  verdict(large - small >= 53, "A2 两份工具声明里的长名称枚举都计入本地估算");
  await verifyCache();
  await web();
  await permissions();
  await recovery();
  await coverage();
}, ws.cleanup);

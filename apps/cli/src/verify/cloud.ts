/**
 * ADR-0016 验收：云沙箱执行（verify:cloud）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 要答的问题：**把执行挪到一台用完即销毁的云 VM 上之后，
 * 「这次执行的副作用是什么」能不能变成一句可以证明的话？**
 *
 * 全程用手写的假池子（`fixtures/fake-sandbox-pool.ts`）：不花钱、不联网、
 * 不建沙箱。真实云端那一侧由 `sxw_fc-sandbox` 的
 * `scripts/probe_phase1_cloud.py` 答（六条，已过）。
 *
 * 【定】**每条判据配一个反向**。本仓栽过四次「判据落在守卫重叠区」，
 * 形态都一样：一个恒真的实现也能让判据全绿。这里的配对分别排除：
 *
 *   「从不核对回显」      ← B2 让回显说谎，必须拒绝执行
 *   「一律拒绝执行」      ← B1 要求回显正确时必须跑完
 *   「恒落分支三」        ← E2 要求断网档必须给得出指纹
 *   「恒给指纹」          ← E1 要求开网档必须给不出
 *   「一律 UNKNOWN」      ← D1/D2 把 429 与 502 分开钉
 *   「读黑名单没接上」    ← C1/C2 成对（.env 拒、普通文件放行）
 * ══════════════════════════════════════════════════════════════════════
 */

import { existsSync, linkSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PreparedAction, RunId, ToolExecutionContext } from "@workagent/harness-runtime";
import { asId, evaluatePolicy, TRUSTED_PERSONAL, validateAndNormalize } from "@workagent/harness-runtime";
import {
  CloudSandboxVerifier,
  CloudShellEffectResolver,
  CloudShellHandler,
  PoolClient,
  cloudShellDefinition,
  describeCloudShellForApproval,
  egressRequest,
  parseCloudSandboxConfig,
  isProvablyContained,
  parseNetwork,
  renderCloudShellApproval,
  verifyEgress,
} from "@workagent/tools-cloud-sandbox";
import { verifyNas } from "./cloud-nas.js";
import { autoGrantVerdict } from "../execution-policy.js";
import { banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";
import { makeFakePool, type FakePool, type FakePoolOptions } from "./fixtures/fake-sandbox-pool.js";

let ws: { root: string; cleanup: () => void } | undefined;

function ctxFor(root: string): ToolExecutionContext {
  return {
    signal: new AbortController().signal,
    workspaceRoot: root,
    onProgress: () => {},
    timezone: "Asia/Shanghai",
    executionPrivilege: "SANDBOXED",
  };
}

/**
 * 造一个 PreparedAction。
 *
 * 【定】入参必须经 `validateAndNormalize` —— 直接手搓 `normalizedInput`
 * 会让判据跨过校验器那一跳，而 `verify:mcp` D 段第一版就栽在这里
 * （把 array 分支改成无条件报错，判据照样绿）。
 */
function actionFor(raw: Record<string, unknown>): PreparedAction {
  const v = validateAndNormalize(raw, cloudShellDefinition.inputSchema, cloudShellDefinition.name);
  if (!v.ok) throw new Error(`夹具自己的入参就没过校验：${JSON.stringify(v)}`);
  return {
    id: asId("act_cloud_1"),
    runId: asId("run_cloud") as RunId,
    toolName: "cloud_shell",
    toolVersion: cloudShellDefinition.version,
    normalizedInput: v.normalized ?? {},
    resolvedEffect: new CloudShellEffectResolver().resolve(v.normalized ?? {}, "/tmp"),
  } as unknown as PreparedAction;
}

function handlerFor(pool: FakePool): CloudShellHandler {
  return new CloudShellHandler({
    client: new PoolClient({
      baseUrl: "http://pool.invalid",
      waitTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      fetchImpl: pool.fetchImpl,
    }),
  });
}

async function run(raw: Record<string, unknown>, root: string, opts: FakePoolOptions = {}) {
  const pool = makeFakePool(opts);
  const outcome = await handlerFor(pool).execute(actionFor(raw), ctxFor(root));
  return { pool, outcome };
}


/**
 * 真的起一次 Web 服务（`apps/workagent-service/src/main.ts`），收集它的启动横幅。
 *
 * 【定】必须起 **main.ts**，不能调 `startService()`：这条判据要抓的缺口就在
 * main.ts 的配置加载里 —— 第一版只在 CLI 加载了 cloud-sandbox.json，
 * `npm run ui` 根本没有 cloud_shell。调 startService 会跳过出事的那一跳
 * （与 `read_blob.line_offset` 那次一字不差）。
 *
 * 使用验收工作区内的私有注册表。不能备份再覆盖用户工作区，
 * 否则验收期间其他页面保存的偏好会丢失。
 */
async function serviceBanner(args: string[]): Promise<string> {
  const { spawn } = await import("node:child_process");
  const { resolve } = await import("node:path");
  const workspace = args[args.indexOf("--workspace") + 1];
  if (!workspace || !args.includes("--workspace")) throw new Error("验收必须指定临时项目");
  const registry = resolve(workspace, ".workagent", "workspaces.json");
  const child = spawn("npx", ["tsx", "apps/workagent-service/src/main.ts", ...args], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WORKAGENT_PREFERENCES_FILE: registry },
  });
  let out = "";
  try {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, 60_000);
      const onData = (b: Buffer) => {
        out += b.toString();
        if (out.includes("Ctrl+C 停止") || out.includes("Error")) {
          clearTimeout(timer);
          done();
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 800));
  }
  return out;
}

// FC 的 scripts/lease_contract_sample.py 在本地通过 ASGI 取样，不依赖真实服务器。
async function replayLeaseContract(root: string) {
  const samples = JSON.parse(readFileSync(new URL("./fixtures/lease-contract.json", import.meta.url), "utf8")) as Record<string, { status: number; body: unknown }>;
  const replay = (command: string, release: string) => {
    const pool = makeFakePool();
    pool.fetchImpl = async (url, init) => {
      const key = init?.method === "DELETE" ? release : String(url).endsWith("/commands") ? command :
        command === "queueFull" ? "queueFull" : "acquire";
      const sample = samples[key]!;
      return Response.json(sample.body, { status: sample.status });
    };
    return handlerFor(pool).execute(actionFor({ command: "fixture" }), ctxFor(root));
  };
  const ok = await replay("command", "releaseDone");
  const timeout = await replay("timeout", "releasePending");
  const inactive = await replay("inactive", "releaseDone");
  const queued = await replay("queueFull", "releaseDone");
  const result = JSON.parse(ok.output || "{}");
  const partial = JSON.parse(timeout.output || "{}");
  fact("FC 响应回放", [result.cleanup, partial.cleanup, inactive.sideEffectState, queued.error?.code]);
  // 反例：将样本 releasePending 的 destroyed 改为 true，归还和实际销毁会混在一起。
  verdict(ok.ok && result.stdout === "ran: fixture\n" && result.cleanup === "DESTROYED" &&
    !timeout.ok && timeout.sideEffectState === "UNKNOWN" && partial.stdout === "partial\n" &&
    partial.cleanup === "RELEASED" && !inactive.ok && !JSON.stringify(inactive).includes("lease-fixture") &&
    queued.error?.code === "TOOL_CLOUD_NO_SANDBOX", "真实 FC 路由样本涵盖成功、排队、超时、失效和两种清理结果");
}

async function main(): Promise<void> {
  banner(
    "verify:cloud —— 云沙箱执行（ADR-0016）",
    "把执行挪到用完即销毁的云 VM 上之后，「这次执行的副作用是什么」能不能变成一句可以证明的话？",
  );
  ws = tempWorkspace();
  const root = ws.root;
  await replayLeaseContract(root);
  writeFileSync(join(root, "data.csv"), "a,b\n1,2\n");
  writeFileSync(join(root, ".env"), "SECRET=hunter2\n");

  // ════════════════════════════════ A. 入参与作用域
  section("A. 入参解析与 Effect —— 默认断网，域名列表由池端进一步校验");
  for (const [raw] of [
    [undefined, "none"],
    ["", "none"],
    ["none", "none"],
    ["NoNe", "none"],
    ["open", "open"],
    ["pypi.org, files.pythonhosted.org", "files.pythonhosted.org,pypi.org"],
    ["随便写的东西", "随便写的东西"],
  ] as const) {
    fact(`network=${JSON.stringify(raw)}`, parseNetwork(raw as never).label);
  }
  const offEffect = new CloudShellEffectResolver().resolve({ command: "ls" } as never, root);
  const netEffect = new CloudShellEffectResolver().resolve(
    { command: "pip download x", network: "pypi.org" } as never,
    root,
  );
  const upEffect = new CloudShellEffectResolver().resolve(
    { command: "wc -l data.csv", inputs: "data.csv" } as never,
    root,
  );
  fact("断网 ＋ 无上传", `${offEffect.scope.kind} ${offEffect.scope.value} risk=${offEffect.riskFacts.join(",")}`);
  fact("开了白名单", `risk=${netEffect.riskFacts.join(",")} dest=${netEffect.dataMovement?.destination}`);
  fact("断网但有上传", `risk=${upEffect.riskFacts.join(",")} scope=${upEffect.dataMovement?.scope}`);
  verdict(
    offEffect.scope.kind === "REMOTE_SANDBOX" &&
      !offEffect.riskFacts.includes("DATA_LEAVES_HOST") &&
      netEffect.riskFacts.includes("DATA_LEAVES_HOST") &&
      netEffect.riskFacts.includes("IRREVERSIBLE") &&
      upEffect.riskFacts.includes("DATA_LEAVES_HOST"),
    "scope 用 REMOTE_SANDBOX（不复用 PROCESS）；**上传即数据外发，断网也照记**；只有开了网才标 IRREVERSIBLE。" +
      "注入：把 uploads 那一支去掉 → 红",
  );

  const aDigest = offEffect.digest;
  const bDigest = new CloudShellEffectResolver().resolve(
    { command: "ls", inputs: "data.csv" } as never,
    root,
  ).digest;
  verdict(
    aDigest !== bDigest,
    "同一条命令换了 inputs 就是不同的 digest —— 否则 Progress Guard 会把两次不同的尝试当成原地打转",
  );

  // ════════════════════════════════ B. 第二道闸门：出网回显核对
  section("B. 出网回显核对（第二道闸门）—— 对不上就不执行");
  const b1 = await run({ command: "echo hi" }, root);
  fact("acquire 收到的 egress", JSON.stringify(b1.pool.lastEgressRequest ?? null));
  fact("结果", `ok=${b1.outcome.ok} state=${b1.outcome.sideEffectState}`);
  verdict(
    b1.outcome.ok &&
      b1.outcome.sideEffectState === "APPLIED" &&
      b1.pool.lastEgressRequest === undefined &&
      b1.pool.openLeases.size === 0,
    "断网档：**不传 egress**（池子默认即断网，传一份等价策略会让「要求断网」与「没说」不可区分）；" +
      "回显对得上就正常执行；借用已归还。这条是 B2 的配对 —— 少了它，「一律拒绝」也能让 B2 绿",
  );

  const b2 = await run({ command: "echo hi" }, root, {
    echoOverride: { allow_out: ["0.0.0.0/0"], deny_out: [], allow_public_traffic: false },
  });
  fact("平台谎称全放行时", `ok=${b2.outcome.ok} code=${b2.outcome.error?.code}`);
  fact("借用是否已归还", b2.pool.openLeases.size === 0);
  fact("有没有发过命令", b2.pool.calls.some((c) => c.path.endsWith("/commands")));
  verdict(
    !b2.outcome.ok &&
      b2.outcome.error?.code === "TOOL_CLOUD_EGRESS_UNVERIFIED" &&
      !b2.pool.calls.some((c) => c.path.endsWith("/commands")) &&
      b2.pool.openLeases.size === 0,
    "回显与要求不符 → **一条命令都不发**，且沙箱照样归还。" +
      "「池子说它下发了」不构成证据 —— 一条放行了却没验过的闸门，与「验过并通过」事后不可区分",
  );

  verdict(
    verifyEgress(parseNetwork("none" as never), undefined) !== undefined,
    "读不到回显 = **不匹配**。「我无法核对」不等于「通过」",
  );

  const b4 = await run({ command: "pip download x", network: "pypi.org" }, root, {
    echoOverride: { allow_out: ["pypi.org", "evil.example"], deny_out: ["0.0.0.0/0"] },
  });
  verdict(
    !b4.outcome.ok && b4.outcome.error?.code === "TOOL_CLOUD_EGRESS_UNVERIFIED",
    "白名单**多放行**了一个域名也算对不上 —— 只比「我要的在不在里面」会漏掉平台多开的口子",
  );
  fact("白名单档发出的 egress", JSON.stringify(egressRequest(parseNetwork("pypi.org" as never))));

  // ════════════════════════════════ C. 护栏复用
  section("C. inputs 过读黑名单、outputs 不得逃出 workspace —— 用既有的那一份");
  const c1 = await run({ command: "cat .env", inputs: ".env" }, root);
  fact("inputs=.env", `ok=${c1.outcome.ok} code=${c1.outcome.error?.code}`);
  fact("有没有借过沙箱", c1.pool.calls.length);
  verdict(
    !c1.outcome.ok && c1.outcome.error?.code === "TOOL_READ_DENIED" && c1.pool.calls.length === 0,
    "`.env` 命中读黑名单 → 拒绝，而且**一台沙箱都没借** —— 被护栏挡下的调用不该先占一台按秒计费的机器",
  );

  const c2 = await run({ command: "wc -l data.csv", inputs: "data.csv" }, root);
  const uploaded = c2.pool.files.get("/home/user/workspace/data.csv");
  fact("普通文件上传", uploaded ? new TextDecoder().decode(uploaded) : "(没上传)");
  verdict(
    c2.outcome.ok && uploaded !== undefined,
    "C1 的配对：普通文件必须传得上去。少了它，「拒绝一切 inputs」的实现也能让 C1 绿",
  );

  const cMissing = await run({ command: "x", inputs: "nope.csv" }, root);
  fact("inputs 指向不存在的文件", `state=${cMissing.outcome.sideEffectState} code=${cMissing.outcome.error?.code}`);
  fact("有没有借过沙箱", cMissing.pool.calls.length);
  verdict(
    !cMissing.outcome.ok &&
      cMissing.outcome.error?.code === "TOOL_CLOUD_INPUT_NOT_FOUND" &&
      cMissing.outcome.sideEffectState === "NO_EFFECT" &&
      cMissing.pool.calls.length === 0,
    "⚠️ 这一条是**真实端点实跑**抓到的（run_dec51574f08f）。原来在借到沙箱之后才 readFile，" +
      "于是模型声明一个不存在的 inputs 时 ENOENT 穿出 execute()，被记成 `UNKNOWN` → " +
      "push RecoveryItem → **整个 Run 降级成 COMPLETED_WITH_LIMITS**。一次笔误让这个 Run 再也拿不到 SUCCESS。" +
      "现在是具名拒绝 ＋ NO_EFFECT ＋ 一台沙箱都不借",
  );

  // 去掉读取前的文件大小边界，这个稀疏文件就会被读入并上传。
  const oversizedInput = join(root, "oversize");
  writeFileSync(oversizedInput, "");
  truncateSync(oversizedInput, 48 * 1024 * 1024 + 1);
  const rejected = await run({ command: "x", inputs: "oversize" }, root);
  verdict(rejected.outcome.error?.code === "TOOL_CLOUD_UPLOAD_TOO_LARGE" && !rejected.pool.calls.length,
    "超大输入在借用前被拒绝");

  const c3 = await run({ command: "x", outputs: "../escape.txt" }, root);
  verdict(
    !c3.outcome.ok && c3.outcome.error?.code === "TOOL_PATH_ESCAPE" && c3.pool.calls.length === 0,
    "outputs 用 `../` 逃出 workspace → 拒绝，同样一台沙箱都不借",
  );

  // ════════════════════════════════ D. 失败分类 → 事实表
  section("D. 池子的失败分类必须逐条落到 sideEffectState 上");
  const d1 = await run({ command: "x" }, root, { acquireStatus: 429 });
  fact("429 队列满", `state=${d1.outcome.sideEffectState} code=${d1.outcome.error?.code}`);
  const d1b = await run({ command: "x" }, root, { acquireStatus: 504 });
  fact("504 等待超时", `state=${d1b.outcome.sideEffectState}`);
  verdict([d1, d1b].every(({ outcome }) =>
    outcome.sideEffectState === "NOT_STARTED" && outcome.error?.code === "TOOL_CLOUD_NO_SANDBOX" &&
    outcome.error.retryability === "SAME_INPUT_BACKOFF"), "借用排队失败时可以退避");

  // 把 429、503、504 恢复成全路径 NOT_ACQUIRED，或把错误体拼回 safeMessage，本项必红。
  const ambiguous = await Promise.all([429, 503, 504, 409].map((commandStatus) =>
    run({ command: "x" }, root, { commandStatus })));
  fact("命令已发后的 HTTP 错误", ambiguous.map(({ outcome }) => outcome.sideEffectState).join(" / "));
  verdict(ambiguous.every(({ outcome }) => outcome.sideEffectState === "UNKNOWN" &&
    outcome.error?.retryability === "NEVER" && !JSON.stringify(outcome).includes("lease-1")),
  "命令阶段缺少执行证据时不自动重跑，错误正文不暴露租约");

  // 注入：只核对尚未过期、不核对可用时长时，短租约也会发出命令。
  const shortPool = makeFakePool();
  const normal = shortPool.fetchImpl;
  shortPool.fetchImpl = async (url, init) => {
    const r = await normal(url, init);
    if (!String(url).endsWith("/leases")) return r;
    return Response.json({ ...(await r.json() as Record<string, unknown>), expires_at: Date.now() / 1000 + 2 });
  };
  const short = await handlerFor(shortPool).execute(actionFor({ command: "x", timeout_ms: 60_000 }), ctxFor(root));
  verdict(!short.ok && !shortPool.calls.some((c) => c.path.endsWith("/commands")) &&
    !shortPool.openLeases.size, "剩余租期短于请求的命令超时时，不投递并归还");
  // 小数毫秒直接传给 AbortSignal.timeout 会在投递前抛 RangeError。
  const fraction = await run({ command: "x", timeout_ms: 1000.5 }, root);
  verdict(fraction.outcome.ok && fraction.pool.calls.some((c) =>
    c.path.endsWith("/commands") && (c.body as { timeout_s: number }).timeout_s === 1),
  "小数毫秒统一截为整数，审批面与执行共用解析结果");
  // 只检查 0.0.0.0/0 不存在，会使空的 open 回显也被当成已验证。
  const noPolicy = await run({ command: "x", network: "open" }, root, { echoOverride: {} });
  const normalPolicy = await run({ command: "x", network: "open" }, root);
  verdict(normalPolicy.outcome.ok && noPolicy.outcome.error?.code === "TOOL_CLOUD_EGRESS_UNVERIFIED",
    "开放公网仍要核对平台拒绝规则，缺少回显不投递命令");
  // 只看 acquire 的 200 会把已过期租约交给 command。
  const expired = await run({ command: "x" }, root, { expired: true });
  verdict(!expired.outcome.ok && !expired.pool.calls.some((c) => c.path.endsWith("/commands")) &&
    expired.pool.openLeases.size === 0, "过期租约不执行，仍请求归还");

  // 去掉归还结果判定或让 finally 吞掉异常，会把三种状态混成同一条提示。
  const cleanups = await Promise.all(([undefined, "pending", "lost"] as const).map(async (cleanup) => {
    const { outcome } = await run({ command: "x" }, root, { cleanup });
    return outcome.ok && JSON.parse(outcome.output).cleanup;
  }));
  fact("销毁已确认 / 待重试 / 归还响应丢失", cleanups);
  verdict(cleanups.join() === "DESTROYED,RELEASED,UNCONFIRMED", "命令成功与资源回收结果分别报告");

  const invalidReceipts = [];
  for (const phase of ["deadline", "state", "destroyed"]) {
    const pool = makeFakePool();
    const send = pool.fetchImpl;
    pool.fetchImpl = async (url, init) => {
      const result = await send(url, init);
      if (phase === "deadline" && String(url).endsWith("/leases")) {
        return Response.json({ ...await result.json() as object, hard_deadline: Date.now() / 1000 - 1 });
      }
      if (init?.method !== "DELETE" || phase === "deadline") return result;
      const body = await result.json() as Record<string, unknown>;
      if (phase === "state") body.state = ["RELEASED"];
      else delete body.destroyed;
      return Response.json(body);
    };
    const result = await handlerFor(pool).execute(actionFor({ command: "x" }), ctxFor(root));
    invalidReceipts.push([pool.calls.filter((c) => c.path.endsWith("/commands")).length,
      JSON.parse(result.output).cleanup, pool.openLeases.size]);
  }
  fact("硬截止已到 / 状态类型错误 / 缺销毁标识", JSON.stringify(invalidReceipts));
  // 仅采信 expires_at 会在硬截止之后继续执行。
  verdict(invalidReceipts[0]?.join() === "0,DESTROYED,0", "借用期限与硬截止同时约束命令投递");
  // 恢复 String(state) 的宽松比较时，数组也能给出已销毁的结论。
  verdict(invalidReceipts.slice(1).every((row) => row.join() === "1,UNCONFIRMED,0"),
    "归还回执需匹配终态字符串和布尔销毁标识");

  writeFileSync(join(root, "source.txt"), "fixture");
  symlinkSync("source.txt", join(root, "linked.txt"));
  linkSync(join(root, "source.txt"), join(root, "second-link.txt"));
  const aliases = await Promise.all(["linked.txt", "second-link.txt"].map((inputs) => run({ inputs, command: "x" }, root)));
  // 去掉打开后单链接检查时会继续借用和上传。
  verdict(aliases.every(({ pool, outcome }) => !pool.calls.length && !outcome.ok &&
    outcome.sideEffectState === "NO_EFFECT"), "只上传单链接普通文件，拒绝时不占用沙箱");
  // 去掉命令前或写回前的取消检查，下面至少一个时序将继续产生副作用。
  for (const boundary of ["lease", "upload", "command", "download"]) {
    const pool = makeFakePool();
    const controller = new AbortController();
    const target = "cancel-" + boundary + ".txt";
    pool.files.set("/home/user/workspace/" + target, Buffer.from("fixture"));
    const send = pool.fetchImpl;
    let signalPassed = false;
    let released = false;
    pool.fetchImpl = async (url, init) => {
      const response = await send(url, init);
      const phase = init?.method === "DELETE" ? "release" : init?.method === "GET" ? "download" :
        init?.method === "PUT" ? "upload" : String(url).endsWith("/commands") ? "command" : "lease";
      if (phase === boundary) {
        controller.abort();
        signalPassed = init?.signal?.aborted === true;
      }
      if (phase === "release") released = init?.signal?.aborted === false;
      return response;
    };
    const result = await handlerFor(pool).execute(
      actionFor({ command: "x", inputs: "data.csv", outputs: target }),
      { ...ctxFor(root), signal: controller.signal },
    );
    const count = ["lease", "upload", "command", "download"].indexOf(boundary) + 2;
    fact("取消发生于 " + boundary, pool.calls.map((c) => c.method).join(",") + " " + result.sideEffectState);
    verdict(signalPassed && released && !result.ok && !existsSync(join(root, target)) &&
      pool.calls.length === count && pool.openLeases.size === 0,
    "取消后没有新增投递或写回，归还使用独立超时 · " + boundary);
  }

  const d1c = await run({ command: "x" }, root, { commandUnreachable: true });
  fact("命令路径上连不上", `state=${d1c.outcome.sideEffectState}`);
  verdict(
    d1c.outcome.sideEffectState === "UNKNOWN",
    "⚠️ 这一条是注入实测逼出来的。`fetch` 抛错里混着两件事：请求没发出去（命令没跑）" +
      "与请求发出去了、响应没回来（**命令可能正在跑**）—— 客户端分不开，所以命令阶段必须记 UNKNOWN。" +
      "它与 D1 成对：D1 走借用路径（兜底本来就是 NOT_STARTED），单测它的话摘掉整个分类逻辑判据照样绿",
  );

  const d2 = await run({ command: "x" }, root, { commandStatus: 502 });
  fact("502 沙箱侧出错", `state=${d2.outcome.sideEffectState} code=${d2.outcome.error?.code}`);
  verdict(
    d2.outcome.sideEffectState === "UNKNOWN" && d2.outcome.error?.retryability === "NEVER",
    "命令发出去之后失败 = 跑没跑说不清 = UNKNOWN，不许自动重试。" +
      "这是 D1 的配对 —— 合并成一类的话，「池子忙」会被记成「副作用未知」，" +
      "一次本该直接重试的请求会变成要人销账的恢复项",
  );

  const d3 = await run({ command: "slow" }, root, {
    exec: { exit_code: -1, error: "TimeoutError: command exceeded 1s", stdout: "step1 ok\ncompiling...\n" },
  });
  const d3out = JSON.parse(d3.outcome.output || "{}");
  fact("超时", `state=${d3.outcome.sideEffectState} stdout=${JSON.stringify(d3out.stdout)}`);
  verdict(
    d3.outcome.sideEffectState === "UNKNOWN" &&
      !d3.outcome.ok &&
      String(d3out.stdout).includes("compiling") &&
      d3.pool.openLeases.size === 0,
    "超时 → UNKNOWN，但**已经产出的输出要交回去**（原因通常就在那些行里），沙箱照样归还",
  );

  const d4 = await run({ command: "big" }, root, {
    exec: { stdout: "x".repeat(50), truncated: true, stdout_bytes: 999_999 },
  });
  const d4out = JSON.parse(d4.outcome.output || "{}");
  verdict(
    d4out.truncated === true && String(d4out.note).includes("999999"),
    "截断必须说出来，并报**截断前的真实字节数** —— 调用方没有别的办法发现自己拿到的是半截输出",
  );

  // ════════════════════════════════ E. 恢复分支按调用区分
  section("E. 恢复分支是 Action 级事实：断网能观察（分支二），开网不能（分支三）");
  const ver = new CloudSandboxVerifier();
  writeFileSync(join(root, "out.txt"), "before\n");
  const offPre = await ver.observePre(actionFor({ command: "x", outputs: "out.txt" }), ctxFor(root));
  const netPre = await ver.observePre(
    actionFor({ command: "x", outputs: "out.txt", network: "pypi.org" }),
    ctxFor(root),
  );
  const noOutPre = await ver.observePre(actionFor({ command: "x" }), ctxFor(root));
  fact("断网 ＋ 有 outputs", offPre ? "给得出指纹 → 分支二" : "给不出");
  fact("开了网", netPre ? "给得出" : "给不出 → 分支三");
  fact("断网但没声明 outputs", noOutPre ? "给得出" : "给不出 → 分支三");
  verdict(
    offPre !== undefined && netPre === undefined && noOutPre === undefined,
    "三种情形各自不同。**成对**：少了「开网必须给不出」，一个恒给指纹的实现也能让第一条绿；" +
      "少了「断网必须给得出」，恒落分支三的实现同样全绿",
  );

  writeFileSync(join(root, "out.txt"), "after-the-run\n");
  const post = await ver.observePost(
    actionFor({ command: "x", outputs: "out.txt" }),
    ctxFor(root),
    offPre?.fingerprint,
  );
  verdict(
    post?.applied === null,
    "无写回回执时，仅凭本地文件变化不能证明云命令完成。反例为将无回执的变化判作 applied=true",
  );

  // 即使全部输出均有变化，也要持有同一调用的完整写回回执。
  const multi = actionFor({ command: "x", outputs: "first.txt\nsecond.txt" });
  const pre = await ver.observePre(multi, ctxFor(root));
  writeFileSync(join(root, "first.txt"), "first");
  const incomplete = await ver.observePost(multi, ctxFor(root), pre?.fingerprint);
  const poolMulti = makeFakePool();
  poolMulti.files.set("/home/user/workspace/first.txt", Buffer.from("first"));
  poolMulti.files.set("/home/user/workspace/second.txt", Buffer.from("second"));
  const multiCtx = ctxFor(root);
  multiCtx.recordReceipt = async (r) => { multiCtx.recoveryReceipt = r; };
  await handlerFor(poolMulti).execute(multi, multiCtx);
  const complete = await ver.observePost(multi, multiCtx, pre?.fingerprint);
  writeFileSync(join(root, "second.txt"), "SECOND");
  const changed = await ver.observePost(multi, multiCtx, pre?.fingerprint);
  // 反例：不比较每项摘要，第二个输出等长改写后会被认作成功。
  verdict(!!pre && incomplete?.applied === null && complete?.applied === true && changed?.applied === null,
    "部分写回或任一输出等长改写须暂停，只有整批与回执一致才可认领");

  const vres = await ver.verify(actionFor({ command: "x" }), { ok: true, output: "", sideEffectState: "APPLIED" }, ctxFor(root));
  verdict(
    vres.status === "SKIPPED",
    "没有声明交付物时跳过核验，不能重放命令来证明它已执行",
  );

  // ════════════════════════════════ F. 产物
  section("F. 产物按真实字节登记，写错的 role 不提升为 DELIVERABLE");
  const pool = makeFakePool();
  pool.files.set("/home/user/workspace/report.json", new TextEncoder().encode('{"ok":true}'));
  const declared = actionFor({ command: "make", outputs: "report.json", artifact_path: "report.json" });
  const before = await ver.observePre(declared, ctxFor(root));
  const savedCtx = ctxFor(root);
  savedCtx.recordReceipt = async (r) => { savedCtx.recoveryReceipt = r; };
  const f = await handlerFor(pool).execute(declared, savedCtx);
  const recovered = await ver.observePost(declared, savedCtx, before?.fingerprint);
  // 反例：observePost 不返回 artifact，正常执行仍成功但恢复时丢失检查对象。
  verdict(recovered?.applied === true && recovered.artifact?.role === "DELIVERABLE" &&
    Buffer.from(recovered.artifact.content).toString() === '{"ok":true}', "断网执行恢复按落盘字节补回交付物");
  fact("artifact", `${f.artifact?.role} kind=${f.artifact?.kind} bytes=${(f.artifact?.content as Uint8Array)?.byteLength}`);
  fact("落回 workspace", readFileSync(join(root, "report.json"), "utf8"));
  verdict(
    f.artifact?.role === "DELIVERABLE" &&
      f.artifact?.kind === "json" &&
      (f.artifact?.content as Uint8Array)?.byteLength === 11 &&
      readFileSync(join(root, "report.json"), "utf8") === '{"ok":true}',
    "声明的 artifact_path 按**真实字节**登记（ADR-0010），kind 由共享的 artifactKindOf 推出，文件确实落回了 workspace",
  );

  const pool2 = makeFakePool();
  pool2.files.set("/home/user/workspace/a.json", new TextEncoder().encode("{}"));
  const f2 = await handlerFor(pool2).execute(
    actionFor({ command: "m", outputs: "a.json", artifact_path: "a.json", artifact_role: "typo" }),
    ctxFor(root),
  );
  const f3 = await handlerFor(makeFakePool()).execute(
    actionFor({ command: "m", outputs: "nope.json", artifact_path: "nope.json" }),
    ctxFor(root),
  );
  fact("role 拼错", f2.error?.code);
  fact("outputs 取不回来时", `artifact=${f3.artifact === undefined ? "不登记" : "登记了"} note=${JSON.parse(f3.output || "{}").note}`);
  verdict(
    f2.error?.code === "TOOL_CLOUD_INVALID_ARTIFACT" && !f2.artifact && !pool2.calls.length && f3.artifact === undefined && String(JSON.parse(f3.output || "{}").note).includes("没能取回"),
    "拼错的 role 应在借用前拒绝，取不回来的 outputs 不登记。反例为移除 prepare 的角色校验",
  );

  // 反例：把 succeeded 写死成 true，失败调用就会覆盖已有交付文件。
  const failures = [];
  for (const exec of [{ exit_code: 2 }, { error: "TimeoutError" }]) {
    const failed = makeFakePool({ exec });
    failed.files.set("/home/user/workspace/report.json", new TextEncoder().encode("{}"));
    const returned = await handlerFor(failed).execute(declared, ctxFor(root));
    failures.push([returned.ok, !!returned.artifact, readFileSync(join(root, "report.json"), "utf8")]);
  }
  fact("非零退出及超时 / 成功、登记、磁盘", JSON.stringify(failures));
  verdict(failures.every(([ok, registered, disk]) => !ok && !registered && disk === '{"ok":true}'),
    "非零退出和超时都不会交付或覆盖上一次的成品");

  const outputAliases = actionFor({
    command: "make", outputs: "report.json\n./report.json\nsub/../report.json", artifact_path: "./report.json",
  });
  const viewAliases = describeCloudShellForApproval(outputAliases);
  const aliasPre = await ver.observePre(outputAliases, ctxFor(root));
  const failedPool = makeFakePool({ exec: { exit_code: 2 } });
  for (const path of ["report.json", "./report.json", "sub/../report.json"]) {
    failedPool.files.set("/home/user/workspace/" + path, Buffer.from("partial"));
  }
  const failedAliases = await handlerFor(failedPool).execute(outputAliases, ctxFor(root));
  const aliasPost = await ver.observePost(outputAliases, ctxFor(root), aliasPre?.fingerprint);
  const missing = JSON.parse(failedAliases.output || "{}").missing;
  fact("同一交付物的不同写法 / 审批、未写回、恢复", [viewAliases?.downloads, missing, aliasPost?.applied]);
  // 反例：parseInput 将 outputs 改回 parseLines，审批显示多份、失败写回将改动成品。
  verdict(viewAliases?.downloads.join() === "report.json" && viewAliases.artifactPath === "report.json" &&
    missing?.join() === "report.json" && !failedAliases.ok && aliasPost?.applied === false && !aliasPost.artifact &&
    readFileSync(join(root, "report.json"), "utf8") === '{"ok":true}', "审批、失败写回与恢复使用同一个规范化交付路径");

  symlinkSync(root, join(root, "outputs-alias"), "dir");
  const diagnostic = makeFakePool({ exec: { error: "TimeoutError" } });
  diagnostic.files.set("/home/user/workspace/outputs-alias/report.json", Buffer.from("partial"));
  diagnostic.files.set("/home/user/workspace/reason.txt", Buffer.from("diagnostic"));
  const aliasesTimeout = await handlerFor(diagnostic).execute(actionFor({
    command: "make", outputs: "report.json\noutputs-alias/report.json\nreason.txt", artifact_path: "report.json",
  }), ctxFor(root));
  // 反例：去掉 saveOutput 的 declared === destination 检查，同目录别名会覆盖成品。
  verdict(aliasesTimeout.error?.code === "TOOL_CLOUD_TIMEOUT" &&
    JSON.parse(aliasesTimeout.output).outputs.join() === "reason.txt" &&
    readFileSync(join(root, "report.json"), "utf8") === '{"ok":true}' &&
    readFileSync(join(root, "reason.txt"), "utf8") === "diagnostic", "超时仍可取回独立的诊断文件，目录别名不能覆盖交付物");

  // 反例：取消后 break，不再能列出剩余项目。
  const interruptedPool = makeFakePool();
  const controller = new AbortController();
  const originalFetch = interruptedPool.fetchImpl;
  interruptedPool.fetchImpl = async (url, opts) => {
    if (String(url).includes("/files?")) controller.abort();
    return originalFetch(url, opts);
  };
  const stopped = await handlerFor(interruptedPool).execute(
    actionFor({ command: "x", outputs: "one.txt\ntwo.txt" }), { ...ctxFor(root), signal: controller.signal });
  verdict(stopped.error?.code === "TOOL_CANCELLED" && stopped.sideEffectState === "PARTIALLY_APPLIED" &&
    JSON.parse(stopped.output).missing?.join(",") === "one.txt,two.txt", "下载被取消，写回不完整并列出全部未下载文件");

  // 把 verifier 恢复成恒 SKIPPED 时，丢失的交付文件不再形成必需缺口。
  const lost = await ver.verify(actionFor({ command: "m", outputs: "nope.json", artifact_path: "nope.json" }),
    f3, ctxFor(root));
  verdict(!f3.ok && lost.required && lost.status === "FAILED", "声明的交付物未取回不能仅用提示代替失败事实");
  const large = makeFakePool();
  const request = large.fetchImpl;
  large.fetchImpl = (url, init) => init?.method !== "GET" ? request(url, init)
    : Promise.resolve(new Response("small", { headers: { "content-length": "999999999" } }));
  // 只在 arrayBuffer 后检查实际字节数，则会错误登记超限响应。
  const oversized = await handlerFor(large).execute(
    actionFor({ command: "x", outputs: "big.txt", artifact_path: "big.txt" }), ctxFor(root));
  verdict(!oversized.ok && !existsSync(join(root, "big.txt")), "超过接收上限的响应不写回文件");
  // ════════════════════════════════ G. 审批面
  section("G. 审批面：人要看见哪些文件离开本机、跑什么、有没有网");
  const view = describeCloudShellForApproval(
    actionFor({
      command: "python3 analyze.py data.csv > report.json",
      description: "分析数据",
      inputs: "data.csv\nanalyze.py",
      outputs: "report.json",
      network: "none",
    }),
  );
  const text = view ? renderCloudShellApproval(view) : "";
  fact("摘要", view?.summary);
  fact("渲染", `\n${text}`);
  verdict(
    view !== undefined &&
      view.uploads.length === 2 &&
      text.includes("python3 analyze.py") &&
      text.includes("data.csv") &&
      view.network.includes("断网") &&
      view.boundaries.some((b) => b.includes("离开本机")),
    "审批面给出命令**全文**、上传清单、取回清单与出网档位。只打 scope.value 的话人看到的是 " +
      "`cloud:net=none;in=2;out=1` —— 那是盲批",
  );
  verdict(
    describeCloudShellForApproval(actionFor({ command: "x" })) !== undefined &&
      renderCloudShellApproval(describeCloudShellForApproval(actionFor({ command: "x" }))!).includes("完全断网"),
    "没声明 network 时，审批面要明说「完全断网」—— 默认值也是人要批的内容",
  );

  // ════════════════════════════════ H. Policy 与配置
  section("H. EXECUTE 照旧走审批；配置拼错必须失败");
  const pv = evaluatePolicy({
    action: actionFor({ command: "rm -rf /" }),
    approvalPolicy: TRUSTED_PERSONAL,
    executionPrivilege: "SANDBOXED",
  } as never);
  fact("policy", pv.decision);
  verdict(
    pv.decision === "REQUIRE_APPROVAL",
    "Policy 要求进入审批流程。是否有限自动放行由下一节的宿主判定决定。",
  );

  // ════════════════════════════════ I. 自动放行（ADR-0017）
  section("I. 可证明无外部副作用的云沙箱执行，自动放行（ADR-0017）");
  const grant = (raw: Record<string, unknown>) => autoGrantVerdict(actionFor(raw), root);
  // AutoGrantVerdict 是联合类型（ok:true 那支没有 why），展示时统一取一次
  const why = (v: { ok: boolean }) => (v as { why?: string }).why ?? "";
  const offlineNoInput = grant({ command: "python3 x.py", outputs: "r.json" });
  const withNetwork = grant({ command: "pip download x", network: "pypi.org", outputs: "r.json" });
  const withInputs = grant({ command: "wc -l data.csv", inputs: "data.csv", outputs: "r.json" });
  const openNet = grant({ command: "curl x", network: "open" });
  fact("断网 ＋ 无上传", `${offlineNoInput.ok} ${why(offlineNoInput)}`);
  fact("开了白名单", `${withNetwork.ok} ${why(withNetwork)}`);
  fact("有 inputs", `${withInputs.ok} ${why(withInputs)}`);
  fact("开了全网", `${openNet.ok} ${why(openNet)}`);
  verdict(
    offlineNoInput.ok && !withNetwork.ok && !withInputs.ok && !openNet.ok,
    "断网 ＋ 无上传才放行；开了网不放行；有 inputs 不放行。" +
      "⚠️ 如实写明：它测的是**合取**。`isProvablyContained` 里「net=none」与" +
      "「没有 DATA_LEAVES_HOST」互相遮蔽（resolver 一开网就必然标后者），" +
      "单摘任一道这条判据都不红 —— 判别力由注入实测里「两道同摘」那条承担。" +
      "这与 verify:budget I 段②、P2-3 的处置同形态",
  );

  const offline = actionFor({ command: "x" });
  const needsHuman = autoGrantVerdict({ ...offline, resolvedEffect: {
    ...offline.resolvedEffect, humanApproval: { summary: "fixture", details: [] },
  } }, root);
  const externalWrite = autoGrantVerdict({ ...offline, resolvedEffect: {
    ...offline.resolvedEffect, effectType: "WRITE", scope: { kind: "EXTERNAL_ACCOUNT", value: "fixture" },
  } }, root);
  // 反例：去掉 humanApproval 前置拒绝，就会落入断网自动放行分支。
  verdict(!needsHuman.ok && !externalWrite.ok, "人工确认与非文件写入均不得由有限自动审批放行");

  // 配对：这一支**只**开给 cloud_shell，别的 EXECUTE 一律照旧
  const shellLike = autoGrantVerdict(
    {
      ...actionFor({ command: "rm -rf /" }),
      resolvedEffect: {
        effectType: "EXECUTE",
        operation: "shell.exec",
        scope: { kind: "PROCESS", value: "programs:rm" },
        reversibility: "IRREVERSIBLE",
        riskFacts: ["MUTATES_EXTERNAL_STATE", "IRREVERSIBLE"],
        digest: "x",
      },
    } as never,
    root,
  );
  fact("run_shell 形态的 EXECUTE", `${shellLike.ok} ${why(shellLike)}`);
  verdict(
    !shellLike.ok && String(why(shellLike)).includes("EXECUTE"),
    "本机 shell 的 EXECUTE **仍然不放行** —— ADR-0017 只开给 cloud_shell 那一支。" +
      "⚠️ 如实写明射程：这条被三层挡着（compose 的 scope 分支、resolver 的两道 scope 检查、" +
      "net 检查），单摘任一层都不会红；它能抓住的是「有人把自动放行开给所有 EXECUTE」" +
      "这种整支改写，注入实测打的就是那个靶子",
  );
  verdict(
    isProvablyContained(offEffect) && !isProvablyContained(netEffect) && !isProvablyContained(upEffect),
    "判定收敛在 `isProvablyContained` 一份里（与产出这些事实的 resolver 在一起），" +
      "compose 只是调用它 —— 第二份解析分叉时，「审批面说断网、实际开着网」不会有任何征兆",
  );

  // ════════════════════════════════ J. 两个入口装的是同一份工具
  section("J. CLI 与 Web 是同一套装配 —— 配了池子，两个入口都得有 cloud_shell");
  const cfgFile = join(root, "cloud-sandbox.json");
  writeFileSync(cfgFile, JSON.stringify({ baseUrl: "http://127.0.0.1:1", userId: "demo", apiKey: "fixture" }));
  const port = 18000 + Math.floor(Math.random() * 2000);
  const common = ["--workspace", join(root, "svc-ws"), "--port", String(port), "--mcp-config", join(root, "no-mcp.json")];
  const withCfg = await serviceBanner([...common, "--cloud-sandbox-config", cfgFile]);
  const withoutCfg = await serviceBanner([
    "--workspace", join(root, "svc-ws"), "--port", String(port + 1),
    "--mcp-config", join(root, "no-mcp.json"), "--cloud-sandbox-config", join(root, "absent.json"),
  ]);
  const toolsLine = (txt: string) => (txt.match(/工具\s*:\s*(\d+)\s*个/) ?? [])[1];
  fact("配了池子：工具数", toolsLine(withCfg) ?? "(没打出来)");
  fact("没配：工具数", toolsLine(withoutCfg) ?? "(没打出来)");
  fact("配了池子：横幅里有云沙箱提示", withCfg.includes("云沙箱已接入"));
  verdict(
    withCfg.includes("Agent Sandbox + NAS AgenticFS") &&
      !withoutCfg.includes("云沙箱已接入") &&
      Number(toolsLine(withCfg)) === Number(toolsLine(withoutCfg)) + 1,
    "⚠️ 这一条是事后补上的缺口：第一版只在 CLI 加载了 cloud-sandbox.json，" +
      "`npm run ui` 根本没有 cloud_shell —— 而 Web 审批卡已经写好了，画的是一个这个入口装不上的工具。" +
      "判据**真的起 main.ts**（调 startService 会跳过出事的那一跳），并且成对：没配时不得出现",
  );

  // ════════════════════════════════ K. 显式信任声明（ADR-0018）
  section("K. 带上传的断网调用：只有部署者显式声明信任才放行（ADR-0018）");
  const upRaw = { command: "wc -l data.csv", inputs: "data.csv", outputs: "r.json" };
  const netRaw = { command: "curl x", inputs: "data.csv", network: "pypi.org" };
  const kUntrusted = autoGrantVerdict(actionFor(upRaw), root);
  const kTrusted = autoGrantVerdict(actionFor(upRaw), root, { cloudUploadsTrusted: true });
  const kTrustedNet = autoGrantVerdict(actionFor(netRaw), root, { cloudUploadsTrusted: true });
  fact("未声明：断网 ＋ 上传", `${kUntrusted.ok} ${why(kUntrusted)}`);
  fact("已声明：断网 ＋ 上传", `${kTrusted.ok}`);
  fact("已声明：开了网", `${kTrustedNet.ok} ${why(kTrustedNet)}`);
  verdict(
    !kUntrusted.ok && kTrusted.ok && !kTrustedNet.ok,
    "三向：未声明时 ADR-0017 的行为不变（不放行）；声明之后放行；**声明了也不放开出网** —— " +
      "信任的对象是「我的池子」，开了网的命令能把数据送到池子之外。" +
      "少了第三条，一个「信任即全放行」的实现能让前两条绿",
  );
  verdict(
    why(kUntrusted).includes("trustUploadsToPool"),
    "未放行时的理由里点名出路（trustUploadsToPool），而不是只说一句「不在范围内」",
  );

  const upEffect2 = new CloudShellEffectResolver().resolve(upRaw as never, root);
  verdict(
    upEffect2.riskFacts.includes("DATA_LEAVES_HOST") && upEffect2.dataMovement !== undefined,
    "【定】事实表一个字不改：放行只动审批这一道，`DATA_LEAVES_HOST` 与 `dataMovement` 照记。" +
      "放行了不等于没发生 —— 把它抹掉，等于让一次授权替事实作证",
  );

  const parseTrust = (v: unknown) => {
    try {
      return String(parseCloudSandboxConfig({ storage: "ephemeral", baseUrl: "http://x", trustUploadsToPool: v }, "t").trustUploadsToPool);
    } catch (e) {
      return `拒绝：${(e as Error).message.slice(0, 40)}`;
    }
  };
  const tAbsent = String(parseCloudSandboxConfig({ storage: "ephemeral", baseUrl: "http://x" }, "t").trustUploadsToPool);
  const tTrue = parseTrust(true);
  const tStr = parseTrust("true");
  const tOne = parseTrust(1);
  fact("不写", tAbsent);
  fact("true", tTrue);
  fact('"true"（字符串）', tStr);
  fact("1", tOne);
  verdict(
    tAbsent === "false" && tTrue === "true" && tStr.startsWith("拒绝") && tOne.startsWith("拒绝"),
    "默认关；只接受真正的布尔。宽松解析的失败方向是「以为关着，其实开着」，而这个开关一开，" +
      "workspace 里的文件就会在无人过问下上传到云上",
  );

  let configRejected = "";
  try {
    parseCloudSandboxConfig({ baseUrl: "http://x", apikey: "typo" }, "test");
  } catch (e) {
    configRejected = (e as Error).message;
  }
  fact("拼错的键", configRejected.slice(0, 80));
  verdict(
    configRejected.includes("apikey"),
    "配置里不认识的键必须报错并点名。静默忽略的后果：那行配置看起来生效了、实际什么都没变（M-5 那条教训）",
  );
  await verifyNas(root);
}

void runVerify(main, () => ws?.cleanup());

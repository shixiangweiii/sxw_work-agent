/** Agent Sandbox 持久工作区回归。默认调用必须真的申请 NAS 并校验挂载，不能降级到短租约。 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createCloudSandbox, parseCloudSandboxConfig, renderCloudShellApproval } from "@workagent/tools-cloud-sandbox";
import type { ToolExecutionContext } from "@workagent/harness-runtime";
import { autoGrantVerdict } from "../execution-policy.js";
import { nasAction } from "./fixtures/nas-workspace.js";
import { fact, section, verdict } from "./harness.js";

const deployment = { baseUrl: "http://pool.invalid", apiKey: "private-fixture", userId: "demo" };
const endpoint = "/v1/agents/demo/workspaces";

function fixture(root: string, opts: { reply?: object; fail?: "create" | "upload" | "command" | "delete" } = {}) {
  const calls: string[] = [];
  const volume = new Map<string, Uint8Array>();
  const cwd = "/mnt/agenticfs/atlas/" + createHash("sha256").update(root).digest("hex").slice(0, 32);
  let id: string | undefined;
  const config = parseCloudSandboxConfig(deployment, "fixture");
  const failure = () => Response.json({ detail: deployment.apiKey }, { status: 409 });
  const runtime = createCloudSandbox({ config, fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    const method = init?.method;
    const file = searchParams.get("path") ?? "";
    calls.push(method + " " + pathname);
    if (new Headers(init?.headers).get("authorization") !== "Bearer " + deployment.apiKey) return failure();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (method === "POST" && pathname === endpoint && !id) {
      if (opts.fail === "create" || body.storage !== "agenticfs" || body.workspace !== cwd.split("/").at(-1) ||
          body.ttl_s !== 420 || body.egress !== undefined) return failure();
      id = randomUUID();
      return Response.json({
        workspace_id: id, state: "WORKSPACE", storage_backend: "agenticfs", persistent_directory: "/mnt/agenticfs",
        cwd, network: "storage-only", expires_at: Date.now() / 1000 + body.ttl_s, ...opts.reply,
      });
    }
    if (!id) return failure();
    const base = endpoint + "/" + id;
    if (method === "DELETE" && pathname === base) {
      if (opts.fail === "delete") return failure();
      const workspace_id = id;
      id = undefined;
      return Response.json({ workspace_id, destroyed: true });
    }
    if (pathname === base + "/files" && file.startsWith(cwd + "/")) {
      if (method === "PUT" && init?.body instanceof Uint8Array) {
        volume.set(file, init.body);
        if (opts.fail === "upload") return failure();
        return Response.json({ path: file, size: init.body.byteLength });
      }
      if (method === "GET" && volume.has(file)) return new Response(Buffer.from(volume.get(file)!));
    }
    if (method === "POST" && pathname === base + "/commands" && body.cwd === cwd && body.timeout_s === 120) {
      if (opts.fail === "command") throw new Error(deployment.apiKey);
      const data = volume.get(cwd + "/输入.txt");
      if (body.cmd === "cp 输入.txt out.txt" && data) volume.set(cwd + "/out.txt", data);
      return Response.json({ exit_code: 0, stdout: Buffer.from(volume.get(cwd + "/out.txt") ?? []).toString(), stderr: "" });
    }
    return failure();
  } });
  let receipts = 0;
  const ctx: ToolExecutionContext = {
    workspaceRoot: root, timezone: "Asia/Shanghai", executionPrivilege: "SANDBOXED",
    onProgress: () => {}, signal: new AbortController().signal, recordReceipt: async () => { receipts++; },
  };
  const action = nasAction(runtime, root, {
    command: "cp 输入.txt out.txt", inputs: "输入.txt", outputs: "out.txt", artifact_path: "out.txt",
  });
  const run = (request = action, context = ctx) => runtime.handler.execute(request, context);
  return { calls, runtime, ctx, action, run, receiptCount: () => receipts };
}

export async function verifyNas(root: string): Promise<void> {
  section("L. 默认按身份使用 NAS，拒绝降级和旧授权");
  const rejected = [{ userId: "" }, { userId: ".." }, { userId: "a/b" }, { apiKey: "" }, { storage: "oss" },
    { apiKey: "invalid\nkey" }, { baseUrl: "http://pool.invalid?" }, { baseUrl: "http://pool.invalid#" }]
    .every((change) => {
      try { parseCloudSandboxConfig({ ...deployment, ...change }, "fixture"); return false; } catch { return true; }
    });
  // 注入：删去 config.ts 的 userId === ".."。
  verdict(rejected, "NAS-1 拒绝无效网关地址、凭据、用户路径和未支持的后端");
  writeFileSync(join(root, "输入.txt"), "跨实例");
  const f = fixture(root);
  const view = f.runtime.describeForApproval(f.action)!;
  const approval = renderCloudShellApproval(view);
  const external = f.runtime.snapshots[0]!.definition;
  fact("授权目标", f.action.resolvedEffect.scope.value);
  // 注入：把 approval.ts 的整个 NAS 卷提示换成临时目录提示。
  verdict(!autoGrantVerdict(f.action, root, { cloudUploadsTrusted: true }).ok && external.stateOutsideTranscript === true &&
    approval.includes("整个 NAS") && approval.includes("输入.txt") && approval.includes("DNS") &&
    !JSON.stringify([view, f.runtime.snapshots, f.runtime.notices, f.action]).includes(deployment.apiKey),
  "NAS-2 CLI 和 Web 展示整卷影响与上传，不沿用信任上传自动放行，不展示密钥");
  const other = createCloudSandbox({ config: parseCloudSandboxConfig({ ...deployment, apiKey: "rotated" }, "test") });
  const outdated = await f.run(nasAction(other, root, f.action.normalizedInput as Record<string, unknown>));
  const moved = await f.run(f.action, { ...f.ctx, workspaceRoot: join(root, "other") });
  const network = await f.run(nasAction(f.runtime, root, { command: "x", network: "open" }));
  // 注入：去掉 handler.ts 的 NAS digest 比对。
  verdict(outdated.error?.code === "TOOL_CLOUD_SCOPE_CHANGED" && moved.error?.code === "TOOL_CLOUD_SCOPE_CHANGED" &&
    network.error?.code === "TOOL_CLOUD_NETWORK_DENIED" && !f.calls.length,
  "NAS-3 换 Key、换项目或请求额外联网均在访问网关前拒绝");

  const first = await f.run();
  const second = await f.run(nasAction(f.runtime, root, { command: "cat out.txt" }));
  const results = [first, second].map((r) => JSON.parse(r.output || "{}"));
  fact("两次请求", f.calls.map((s) => s.replace(/\/[0-9a-f-]{36}/, "/<id>")).join(" → "));
  // 注入：把 client.ts 里的 storage 请求值改为 oss。
  verdict(first.ok && second.ok && first.artifact?.path === "out.txt" && results[1].stdout === "跨实例" &&
    results.every((r) => r.cleanup === "DESTROYED" && r.storage === "agenticfs") &&
    readFileSync(join(root, "out.txt"), "utf8") === "跨实例" && f.calls.length === 8,
  "NAS-4 经默认装配上传、执行、取回、销毁，第二台实例不上传也读得到同一卷");
  // 注入：handler.ts 去掉 recordReceipt 的 client.userId 条件。
  verdict(f.receiptCount() === 0 && !await f.runtime.verifier.observePre?.(f.action, f.ctx) &&
    !await f.runtime.verifier.observePost?.(f.action, f.ctx, [{ path: "out.txt", exists: false }]),
  "NAS-5 本地文件和写回摘要无法证明卷内副作用，不用作自动恢复依据");

  const mismatches = [];
  for (const reply of [{ storage_backend: "oss" }, { network: "open" }, { cwd: "/tmp" },
    { persistent_directory: "/tmp" }, { state: "ACTIVE" }, { expires_at: 1 }]) {
    const bad = fixture(root, { reply });
    const result = await bad.run();
    mismatches.push(!result.ok && bad.calls.length === 2 && bad.calls[1]!.startsWith("DELETE "));
  }
  // 注入：删掉 client.ts 中 row.network === "storage-only"。
  verdict(mismatches.every(Boolean), "NAS-6 回执中后端、网络、路径、状态或期限不符，仍回收但不传文件或发命令");
  const failed = [];
  for (const fail of ["create", "upload", "command", "delete"] as const) {
    const broken = fixture(root, { fail });
    const result = await broken.run();
    const cleanup = JSON.parse(result.output || "{}").cleanup;
    failed.push([result.sideEffectState, cleanup, broken.calls.length].join());
    if (JSON.stringify(result).includes(deployment.apiKey)) failed.push("leak");
  }
  fact("失败阶段 / 副作用 / 回收 / 请求数", failed);
  // 注入：删去 handler.ts 的 sent = "upload"。
  verdict(failed.join("|") === "NOT_STARTED,,1|UNKNOWN,DESTROYED,3|UNKNOWN,DESTROYED,4|APPLIED,UNCONFIRMED,5",
    "NAS-7 冲突不降级，上传或命令丢回执保持未知，清理不明不重放");

  const paths = fixture(root);
  const blocked = [];
  for (const invalid of [{ inputs: "../" + basename(root) + "/输入.txt" }, { inputs: "输入.txt/" },
    { outputs: "目录\\文件" }, { outputs: "." }]) {
    const result = await paths.run(nasAction(paths.runtime, root, { command: "true", ...invalid }));
    blocked.push(result.error?.code);
  }
  // 注入：移除 handler.ts 在建箱前对 NAS 相对路径的校验，本地可解析的 ../同名项目 会被上传。
  verdict(!paths.calls.length && blocked.every((code) => code === "TOOL_PATH_ESCAPE"),
    "NAS-8 本机能解析但网关不接受的文件路径，在创建实例和上传前拒绝");
}

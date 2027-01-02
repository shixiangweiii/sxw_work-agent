/** 默认只读检查网关。--live 按顺序创建两台计费实例，在随机项目里验证 NAS 读写与文件清理。 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolExecutionContext } from "@workagent/harness-runtime";
import { createCloudSandbox, loadCloudSandboxConfig, nasWorkdir } from "@workagent/tools-cloud-sandbox";
import { defaultCloudSandboxConfigPath } from "../paths.js";
import { nasAction } from "./fixtures/nas-workspace.js";
import { banner, fact, runVerify, tempWorkspace, verdict } from "./harness.js";

await runVerify(async () => {
  banner("Atlas × Agent Sandbox × NAS AgenticFS", "授权绑定、默认执行和跨实例持久化");
  const config = loadCloudSandboxConfig(process.env.CLOUD_SANDBOX_CONFIG ?? defaultCloudSandboxConfigPath());
  if (config?.storage !== "agenticfs") throw new Error("需要配置具名 NAS 工作区。");
  const url = config.baseUrl + "/v1/agents/" + encodeURIComponent(config.userId);
  const read = async <T>(path: string): Promise<T> => {
    const response = await fetch(path, {
      headers: { authorization: "Bearer " + config.apiKey }, redirect: "error", signal: AbortSignal.timeout(10_000),
    }).catch(() => { throw new Error("未能连接沙箱网关，请检查启动状态和地址。"); });
    if (!response.ok) throw new Error("网关预检 HTTP " + response.status);
    return await response.json().catch(() => { throw new Error("网关预检响应不是有效 JSON。"); }) as T;
  };
  type Storage = { selected: string; locked: boolean; options: { backend: string; directory: string }[] };
  const api = await read<{ paths: Record<string, { post?: object }> }>(config.baseUrl + "/openapi.json");
  const storage = await read<Storage>(url + "/storage");
  const ready = !!api.paths?.["/v1/agents/{user_id}/workspaces"]?.post &&
    storage.selected === "agenticfs" && storage.locked === false &&
    storage.options?.some((o) =>
      o.backend === "agenticfs" && o.directory === "/mnt/agenticfs");
  // 反例：服务仍运行不带 workspaces 路由的旧版本，即使 /storage 可用也不能通过。
  if (!verdict(ready, "网关支持工作区，身份已选择 NAS 且没有其他实例占用") || !process.argv.includes("--live")) return;

  const ws = tempWorkspace();
  try {
    const ctx: ToolExecutionContext = {
      signal: new AbortController().signal, workspaceRoot: ws.root, timezone: "Asia/Shanghai",
      executionPrivilege: "SANDBOXED", onProgress: (note) => fact("进度", note),
    };
    const runtime = createCloudSandbox({ config });
    const run = async (raw: Record<string, unknown>) => {
      const result = await runtime.handler.execute(nasAction(runtime, ws.root, raw), ctx);
      if (result.error) fact("错误", result.error.safeMessage);
      const body = JSON.parse(result.output || "{}");
      fact("退出码 / 回收", [body.exitCode, body.cleanup]);
      return { ...body, ok: result.ok && body.exitCode === 0 && body.cwd === cwd && body.storage === "agenticfs" };
    };
    const cwd = nasWorkdir(ws.root);
    const token = randomBytes(32).toString("hex");
    const src = "in-" + token.slice(0, 12);
    const dst = "out-" + token.slice(0, 12);
    fact("本次测试目录", cwd);
    writeFileSync(join(ws.root, src), token);
    const first = await run({
      command: "cp " + src + " " + dst, inputs: src, outputs: dst, timeout_ms: 30_000,
    });
    // 第一次未确认销毁就停止，不抢占卷。即使取回失败，也尽力用第二台清理自己的随机文件。
    const downloaded = first.ok && first.outputs?.includes(dst) && readFileSync(join(ws.root, dst), "utf8") === token;
    verdict(downloaded && first.cleanup === "DESTROYED", "首台实例上传、复制并取回相同字节，销毁确认");
    if (first.cleanup !== "DESTROYED") return;
    const second = await run({
      command: `test "$PWD" = '${cwd}' || exit 1; cat ${dst}; rm -f -- ${src} ${dst} && cd .. && rmdir -- '${cwd}'`,
      timeout_ms: 30_000,
    });
    // 不重传文件，随机内容只能从第一次写入的卷读出。空目录删除失败也必须报错。
    const after = await read<Storage>(url + "/storage");
    verdict(second.ok && second.stdout === token && second.cleanup === "DESTROYED" && after.locked === false,
      "新实例回读一致，测试文件及子目录已删除，第二台实例已销毁且卷已释放");
  } finally {
    ws.cleanup();
  }
});

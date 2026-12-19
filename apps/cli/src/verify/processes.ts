/** 长命令的真实进程验收。用工作区内的门控文件区分仍在运行与已完成，不访问外部网络。 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  RunInterrupts, asId, type JsonValue, type PreparedAction, type ToolExecutionContext,
} from "@workagent/harness-runtime";
import {
  CommonToolHandler, executeRunShell, isSandboxAvailable, manageProcessDefinition, runShellDefinition,
} from "@workagent/tools-common";
import { SimpleRedaction } from "../redaction.js";
import { banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";

async function until(predicate: () => boolean): Promise<boolean> {
  const deadline = Date.now() + 3_000;
  while (!predicate() && Date.now() < deadline) await sleep(20);
  return predicate();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

await runVerify(async () => {
  banner("长命令的执行段管理", "同一进程能否让出、观察、插话、单独停止，并与其他执行段隔离？");
  if (!isSandboxAvailable()) {
    verdict(false, "本机没有可用的 Seatbelt，无法进行真实进程验收");
    return;
  }
  const ws = tempWorkspace();
  const run = new RunInterrupts();
  const peer = new RunInterrupts();
  const handler = new CommonToolHandler();
  const updates: string[] = [];
  const redact = new SimpleRedaction();
  const marker = "sk-demo_test_no_credentials";
  const head = marker.slice(0, 10);
  const clean = (s: string) => {
    const red = redact.redact(s, runShellDefinition.redaction);
    return red.ok ? red.text : "";
  };
  let index = 0;
  const context = (owner: RunInterrupts): ToolExecutionContext => ({
    signal: owner.signal,
    workspaceRoot: ws.root,
    executionPrivilege: "SANDBOXED",
    timezone: "Asia/Shanghai",
    redactText: clean,
    onProgress(note, kind) {
      updates.push(`${kind} ${note}`);
    },
  });
  const execute = (toolName: string, input: Record<string, JsonValue>, owner = run) => {
    const action: PreparedAction = {
      id: asId(`act_${++index}`), runId: asId(owner === peer ? "run_b" : "run_a"), batchId: asId("batch"),
      batchIndex: 0, toolCallId: `call_${index}`, toolName, normalizedInput: input, inputDigest: "test",
      resolvedEffect: {
        effectType: "NONE", operation: toolName, scope: { kind: "NONE", value: "" },
        reversibility: "REVERSIBLE", riskFacts: [], digest: "test",
      },
    };
    const ctx = context(owner);
    ctx.jobs = owner.jobs.bind(action, ctx, clean);
    return handler.execute(action, ctx);
  };
  const shell = (command: string, extra: Record<string, JsonValue> = {}) =>
    execute("run_shell", { command, timeout_ms: 5_000, ...extra });
  const manage = (action: string, id: string, wait = 1_000, owner = run) =>
    execute("manage_process", { action, process_id: id, yield_time_ms: wait }, owner);

  try {
    section("A. 输出抵达时插话，核对进程仍在、摘要脱敏、增量消费及作用域");
    const started = shell([
      `printf '${marker} 中\\n${head}'`,
      "while [ ! -f second ]; do sleep 0.05; done",
      `printf '${marker.slice(head.length)}\\n'`,
      "while [ ! -f release ]; do sleep 0.05; done",
      "printf '结束'; exit 7",
    ].join("\n"));
    // printf 在不同系统上可能分两次写出。先确认前缀的字节已进入工具，再插话。
    const firstBytes = Buffer.byteLength(marker + " 中\n" + head);
    await until(() => run.jobs.list()[0]?.stdoutBytes === firstBytes);
    run.interjections.push({ id: "steer", content: "先看已有结果" });
    const first = await started;
    const initial = JSON.parse(first.output || "{}");
    const id = initial.processId;
    run.interjections.drain();
    const list = await execute("manage_process", { action: "list" });
    const jobs = JSON.parse(list.output || "{}").jobs ?? [];
    fact("在途快照", first.output);
    fact("列表", list.output);
    fact("进度", updates.join(" / "));
    // 改坏 run-shell.ts 的 report() 首次发送或将原文放入进度，本断言翻红。
    verdict(initial.reason === "INTERJECTION" && first.pendingJobId === id && initial.status === "RUNNING" &&
      initial.stdout === "[REDACTED:api_key] 中\n" && initial.stdoutBytes === firstBytes &&
      jobs[0]?.id === id && jobs[0].status === "RUNNING" && !list.output.includes(marker) &&
      updates.some((s) => s.startsWith("output ")) && !updates.join("").includes(head),
    "实际输出已到达，用字节数汇报，插话只唤醒等待，仍可列出同一作业");
    if (!id) return;
    writeFileSync(join(ws.root, "second"), "");
    const bytes = Buffer.byteLength(`${marker} 中\n${marker}\n`);
    await until(() => run.jobs.list()[0]?.stdoutBytes === bytes);
    const next = await manage("wait", id, 0);
    const increment = JSON.parse(next.output || "{}");
    fact("跨块脱敏后增量字节数", increment.stdoutBytes);
    // 改坏完整行边界会提前吐出未命中脱敏规则的前缀，后缀抵达时游标切入占位符。
    verdict(increment.stdout === "[REDACTED:api_key]\n" && increment.stdoutBytes === bytes &&
      !first.output.includes(head) && !next.output.includes(head), "跨两次输出的 token 只交付完整占位符，字节计数覆盖原始流");
    const other = await manage("stop", id, 0, peer);
    const pid = await manage("stop", String(process.pid));
    const empty = await manage("wait", id, 0);
    writeFileSync(join(ws.root, "release"), "");
    const result = await manage("wait", id);
    const final = JSON.parse(result.output || "{}");
    fact("增量轮询", empty.output);
    fact("退出码与命令状态", [final.exitCode, final.commandStatus]);
    // 改坏 manage-process.ts 的 stop 目标校验、游标或非零退出状态，任一都会翻红。
    verdict(!other.ok && pid.error?.code === "TOOL_PROCESS_INPUT_INVALID" &&
      empty.pendingJobId === id && JSON.parse(empty.output).stdout === "" &&
      result.ok && final.exitCode === 7 && final.commandStatus === "NON_ZERO_EXIT" &&
      final.stdout.endsWith("结束") && !result.output.includes(marker) && run.jobs.list().length === 0,
    "其他执行段和数字 PID 无权停止，空轮询不重复输出，同一作业最终如实交回退出码 7");

    section("B. 后台进程组、总超时、结果收取和执行段销毁");
    const held = await shell(`sleep 20 & p=$!; echo $p > child; printf 'ready\\n${marker}'; wait $p`, { yield_time_ms: 0 });
    const child = join(ws.root, "child");
    await until(() => existsSync(child) && run.jobs.list().some((j) => j.stdoutBytes === 6 + marker.length));
    const childPid = existsSync(child) ? Number(readFileSync(child, "utf8")) : 0;
    const wasAlive = childPid > 1 && alive(childPid);
    const stop = await manage("stop", held.pendingJobId ?? "missing");
    const stopped = wasAlive && await until(() => !alive(childPid));
    fact("停止回执", stop.output);
    fact("停止前后子进程", `${wasAlive} → ${stopped ? "已退出" : "未确认"}`);
    const stoppedOutput = JSON.parse(stop.output || "{}");
    // 把 onAbort 原因改成 timeout，本断言无法区分进程停止与总超时。
    verdict(stopped && stop.error?.code === "TOOL_SHELL_CANCELLED" && stop.sideEffectState === "UNKNOWN" &&
      stoppedOutput.partialOutput && stoppedOutput.stdout === "ready\n[REDACTED:api_key]" && run.jobs.list().length === 0,
    "stop 清掉整个进程组，保留不完整输出和未知副作用");
    const limited = await shell("sleep 5", { yield_time_ms: 0, timeout_ms: 300 });
    const finished = await until(() => run.jobs.list().some((j) => j.id === limited.pendingJobId && j.status === "FINISHED"));
    const notice = run.jobs.notifications();
    const expired = await manage("wait", limited.pendingJobId ?? "missing");
    fact("到期回执和通知数", `${expired.error?.code} / ${notice.length}`);
    // 取消 timer 或者不透传 yield_time_ms，本断言无法观察到 FINISHED 通知。
    verdict(finished && notice.length === 1 && run.jobs.notifications().length === 0 &&
      expired.error?.code === "TOOL_SHELL_TIMEOUT" && expired.error.category === "TIMEOUT",
    "总超时在后台仍生效，终态只通知一次，wait 收取原始超时原因");
    const orphan = await shell("sleep 5 </dev/null >/dev/null 2>&1 & echo $!");
    const orphanPid = Number(JSON.parse(orphan.output || "{}").stdout);
    // 去掉 child.once("exit", killTree) 后，重定向了管道的后代会在主命令返回后存活。
    verdict(orphanPid > 1 && await until(() => !alive(orphanPid)), "主命令退出时回收同组已重定向的后台子进程");
    const active = await shell("echo $$ > leader; sleep 20", { yield_time_ms: 0 });
    const leader = join(ws.root, "leader");
    await until(() => existsSync(leader) && Number(readFileSync(leader, "utf8")) > 1);
    const leaderPid = existsSync(leader) ? Number(readFileSync(leader, "utf8")) : 0;
    const running = leaderPid > 1 && alive(leaderPid);
    await run.jobs.close();
    // 去掉 close 中 entries.clear() 会让已失效的句柄仍可被收取。
    verdict(!!active.pendingJobId && running && await until(() => !alive(leaderPid)) &&
      run.jobs.list().length === 0 && (await manage("wait", active.pendingJobId)).error?.code === "TOOL_JOB_INVALID",
    "段结束后原命令退出，原句柄失效");

    section("C. 声明产物、同步降级和参数边界");
    const artifact = await execute("run_shell", { command: "printf '{}' > x.json", yield_time_ms: 0, artifact_path: "x.json" }, peer);
    const sync = await executeRunShell({ command: "printf sync", yield_time_ms: 0 }, context(peer));
    const invalid = await shell("touch forbidden", { yield_time_ms: -1 });
    const badWait = await manage("wait", "act_missing", 300_001);
    fact("声明产物", artifact.artifact?.path);
    // 删除 run_shell 的 artifact_path 判断会直接让出，产物无法在原调用登记。
    verdict(artifact.artifact?.path === "x.json" && !artifact.pendingJobId && sync.ok &&
      JSON.parse(sync.output).stdout === "sync" && !existsSync(join(ws.root, "forbidden")) &&
      invalid.error?.code === "TOOL_SHELL_YIELD_INVALID" && badWait.error?.code === "TOOL_PROCESS_INPUT_INVALID" &&
      runShellDefinition.backgroundControl === manageProcessDefinition.name && handler.handles("manage_process"),
    "产物绑定原调用，未注入作业端口时同步执行，不合法的等待时长拒绝于启动前");
    const huge = await executeRunShell({ command: `printf 'ok\\n%29990s%s\\n' '' '${marker}'; printf '误' >&2` }, context(peer));
    const bounded = JSON.parse(huge.output || "{}");
    fact("流量与保留量", `${bounded.stdoutBytes} / ${bounded.stdout?.length}`);
    // 删除 append 超长时的 completeLines(which)，返回结果就会带出半个 token。
    verdict(bounded.truncated && bounded.stdout === "ok\n" && bounded.stderr === "误" &&
      bounded.stdoutBytes === 3 + 29_990 + marker.length + 1 && bounded.stderrBytes === 3,
    "终态超长流只保留界内完整行，分别记录未截断前的两路原始字节数");
  } finally {
    await Promise.all([run.jobs.close(), peer.jobs.close()]);
    ws.cleanup();
  }
});

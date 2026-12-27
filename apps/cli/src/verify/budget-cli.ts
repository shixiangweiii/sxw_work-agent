/**
 * 真正启动 CLI 子进程，允许它自行读取 .env、选择端点和打开数据库。
 * 临时镜像只复制入口源码，不复制用户配置。SDK、端点校验、SSE 和恢复均走生产路径。
 */
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { budgetSnapshot, readBudgetState, readRunFacts } from "@workagent/harness-runtime";
import { SqliteRunStore, SqliteTranscriptStore, openDb } from "@workagent/store-sqlite";
import { PassThrough } from "node:stream";
import { requestBudget } from "../budget-prompt.js";
import { StdinChannel } from "../stdin-channel.js";
import { REPO_ROOT, workspaceStorage } from "../paths.js";
import { closeServer, startFakeProvider, type FakeProvider } from "./fixtures/fake-provider.js";
import { banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";

const { root, cleanup } = tempWorkspace();
const config = join(root, "custom-preferences.json");
const profiles = "adapters/endpoint-profiles";

function prepare() {
  for (const dir of ["apps/cli/src", "apps/skill-commands.ts", "cases/meeting-actions/src"]) {
    cpSync(join(REPO_ROOT, dir), join(root, dir), { recursive: true, filter: (path) => basename(path) !== "verify" });
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  mkdirSync(join(root, profiles), { recursive: true });
}

function preferences(turns: number, modelCalls: number, onExhausted = "ASK_USER") {
  const execution = { budgetOverrides: { turns, modelCalls }, defaultExtraTurns: 9, onExhausted };
  writeFileSync(config, JSON.stringify({ preferences: { execution } }));
}

async function trial(name: string, exercise: (workspace: string, provider: FakeProvider) => Promise<void>) {
  // 各场景独立的端口和 Tool Call 序列。第一轮只 stat 临时项目，第二轮返回正文。
  const provider = await startFakeProvider();
  try {
    const env: string[] = [];
    for (const [prefix, profile] of Object.entries({
      dashscope: "bailian-anthropic-qwen38flash.json", deepseek: "deepseek-anthropic-flash.json",
    })) {
      const file = join(profiles, profile);
      const template = JSON.parse(readFileSync(join(REPO_ROOT, file), "utf8"));
      template.expectedBaseUrlHost = new URL(provider.baseUrl).host;
      writeFileSync(join(root, file), JSON.stringify(template));
      env.push(prefix + "_model=" + template.modelId, prefix + "_api_key=fake-only",
        prefix + "_base_url_Anthropic=" + provider.baseUrl);
    }
    writeFileSync(join(root, ".env"), env.join("\n"));
    await exercise(join(root, name), provider);
  } finally {
    await closeServer(provider.server);
  }
}

async function cli(workspace: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--import", "tsx", "apps/cli/src/main.ts", "--workspace", workspace, ...args], {
      cwd: root, timeout: 30_000, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, WORKAGENT_PREFERENCES_FILE: config },
    });
  return stdout;
}

// 分段结束后重新开库核对，避免用终端自报的结果证明恢复没有重置累计量。
async function inspect(workspace: string) {
  const db = openDb({ path: workspaceStorage(workspace).dbPath });
  try {
    const runs = new SqliteRunStore(db);
    const rows = await runs.list();
    const row = rows[0];
    if (!row) throw new Error("CLI 没有创建执行记录");
    const spec = await runs.getRunSpec(row.runId);
    if (!spec) throw new Error("CLI 没有冻结执行配置");
    const entries = await new SqliteTranscriptStore(db).readAll(row.runId);
    return {
      count: rows.length, id: row.runId, status: row.status, spec,
      snapshot: budgetSnapshot(readBudgetState(spec, entries), readRunFacts(entries)!, Date.now()),
      budget: readBudgetState(spec, entries), usage: readRunFacts(entries)?.budgetUsage,
    };
  } finally {
    db.close();
  }
}

await runVerify(async () => {
  banner("CLI 执行预算", "无终端交互时，真实 CLI 能否留下可用的检查点，并由另一个进程接续同一执行？");
  prepare();
  await trial("异常收尾", async (workspace, provider) => {
    const tracePath = join(root, "failed.jsonl");
    const preload = join(root, "failure.mjs");
    writeFileSync(preload, `
      import { FileTraceSink } from "./apps/cli/src/trace/file-sink.ts";
      import { StdinChannel } from "./apps/cli/src/stdin-channel.ts";
      const emit = FileTraceSink.prototype.emit;
      FileTraceSink.prototype.emit = function (event) {
        emit.call(this, event);
        throw new Error("模拟执行失败");
      };
      StdinChannel.prototype.close = () => { throw new Error("模拟清理失败"); };
    `);
    const failure = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--import", preload, "apps/cli/src/main.ts",
      "--workspace", workspace, "--task", "检查收尾", "--trace", tracePath,
    ], { cwd: root, timeout: 30_000, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root } })
      .then(() => "", (e) => String(e.stderr));
    const footers = readFileSync(tracePath, "utf8").trim().split("\n").map((row) => JSON.parse(row))
      .filter(({ kind }) => kind === "footer");
    fact("CLI 主错 / 页脚数 / 请求数", [failure.includes("模拟执行失败"), footers.length, provider.messageBodies.length]);
    // R2-24 去掉异常清理的 fileSink.finish，或清理异常直接重抛，均会翻红。
    verdict(failure.includes("模拟执行失败") && !failure.includes("模拟清理失败") && !provider.messageBodies.length &&
      footers.length === 1 && footers[0]?.interrupted && footers[0].terminal === null,
      "R2-24 CLI 清理失败仍保留主错，未完成执行只写一次中断页脚");
  });
  section("A. 来自偏好文件的两条上限，CLI 选择暂停并追加");
  await trial("多轴 budget", async (workspace, provider) => {
    preferences(1, 1, "STOP");
    const output = await cli(workspace, "--task", "查看当前项目", "--endpoint", "bailian",
      "--budget-mode", "standard", "--on-budget", "ask");
    const first = await inspect(workspace);
    const checkpoint = first.budget.checkpoint;
    fact("非 TTY 首段", [first.id, first.status, checkpoint?.checkpointId, checkpoint?.blocked]);
    const command = output.split("\n").find((line) => line.includes("--budget-checkpoint")) ?? "";
    fact("续跑指令", command);
    // 注入 A1：打印提示时漏掉 --budget-checkpoint，数据库正确但用户无法照提示恢复。
    verdict(first.status === "BUDGET_REQUIRED" && first.spec.budgets.maxTurns === 1 &&
      first.spec.budgets.maxModelCalls === 1 && first.budget.policy.defaultExtraTurns === 9 &&
      first.budget.policy.onExhausted === "ASK_USER" && provider.messageBodies.length === 1 &&
      !!checkpoint?.blocked.includes("turns") && checkpoint.blocked.includes("modelCalls") &&
      command.includes("--resume " + first.id) && command.includes("--budget-checkpoint " + checkpoint.checkpointId) &&
      command.includes("--budget-decision extend") && command.includes("--add-budget turns=9,modelCalls=10"),
      "CLI 继承配置文件的上限，显式询问策略覆盖全局结束策略，无人值守时打印原执行与检查点");
    if (!checkpoint) return;
    const input = new PassThrough();
    const outputStream = new PassThrough();
    const stdin = new StdinChannel({ interactive: true, input, output: outputStream, onInterject() {} });
    const lines = ["+2", "turns=2", "turns=2,unknown=3", "turns=3,modelCalls=5"];
    outputStream.on("data", () => setImmediate(() => {
      if (lines.length) input.write(lines.shift() + "\n");
      else input.end();
    }));
    const decision = await requestBudget(first.snapshot, undefined, stdin, AbortSignal.timeout(2000));
    stdin.close();
    input.end();
    // B05 去掉 requestBudget 的 validateIncrements，第二行会被提前接受。
    verdict(decision?.increments?.turns === 3 && decision.increments.modelCalls === 5,
      "B05 多轴用尽时重问不完整或拼错的增量，只接受能够解除全部阻塞的输入");
    // 改新任务默认值不能给已经停下的 Run 追加额度。
    preferences(70, 80);
    // 新建时明确选择百炼，恢复时省略端点，检查 CLI 是否取回旧模型而非今天的默认模型。
    const resume = ["--resume", first.id, "--budget-checkpoint", checkpoint.checkpointId,
      "--budget-decision", "extend"];
    let denied = false;
    try {
      await cli(workspace, ...resume, "--add-budget", "turns=7");
    } catch (err) {
      const failure = err as { code?: number; stderr?: string };
      denied = failure.code === 1 && !!failure.stderr?.includes("modelCalls");
    }
    const unchanged = await inspect(workspace);
    const callsBefore = provider.messageBodies.length;
    await cli(workspace, ...resume, "--add-budget", "turns=7,modelCalls=10");
    const done = await inspect(workspace);
    const { maxTurns, maxModelCalls } = done.budget.budgets;
    const request = provider.messageBodies[1] as {
      model: string;
      messages: { content: { type: string; tool_use_id?: string }[] }[];
    } | undefined;
    fact("缺一条增量后仍等待", [denied, unchanged.status, callsBefore]);
    fact("恢复后额度 / 已用", [maxTurns, maxModelCalls, done.usage?.turns, done.usage?.modelCalls]);
    // 注入 A2：将解析出的第二条增量加 1，恢复仍成功，但模型调用上限不再是 11。
    verdict(denied && unchanged.status === "BUDGET_REQUIRED" && unchanged.budget.checkpoint?.checkpointId === checkpoint.checkpointId &&
      callsBefore === 1 && done.id === first.id && done.count === 1 && done.status === "COMPLETED" &&
      done.spec.agentSpec.model.modelId === "qwen3.8-flash" && done.spec.budgets.maxTurns === 1 &&
      maxTurns === 8 && maxModelCalls === 11 &&
      done.budget.decisions.length === 1 && done.usage?.turns === 2 && done.usage.modelCalls === 2 &&
      done.usage.toolCalls === 1 && provider.messageBodies.length === 2 &&
      request?.model === "qwen3.8-flash" && request.messages.some((m) => m.content.some((block) =>
        block.type === "tool_result" && block.tool_use_id === "toolu_audit_1")),
      "漏补模型调用被拒绝，补齐后沿用原百炼执行和既有工具结果，两个阶段合计只调用工具一次");
  });

  section("B. 长任务与自动结束");
  preferences(1, 8);
  await trial("长任务", async (workspace, provider) => {
    await cli(workspace, "--task", "查看项目", "--budget-mode", "unlimited", "--failure-guard", "off");
    const done = await inspect(workspace);
    fact("模式 / 保留失败保护 / 模型调用", [done.budget.policy.mode, done.budget.policy.guardFailures, done.usage?.modelCalls]);
    const models = provider.messageBodies.map((body) => (body as { model: string }).model);
    fact("未指定端点的实际模型请求", models);
    // 注入 B0：parseEndpointArg 默认改回 bailian，两个模型均有可用注册，不能靠配置缺失报错。
    verdict(done.spec.agentSpec.model.modelId === "deepseek-flash" && models.join() === "deepseek-flash,deepseek-flash",
      "未指定端点时冻结 DeepSeek，回环端点实际收到两次 DeepSeek 请求");
    // 注入 B1：将 --failure-guard off 解析为 true，任务仍能完成但冻结策略错误。
    verdict(done.status === "COMPLETED" && done.budget.policy.mode === "UNLIMITED" && !done.budget.policy.guardFailures &&
      done.usage?.turns === 2 && provider.messageBodies.length === 2 && !done.budget.decisions.length,
      "CLI 显式选择长任务并关闭失败保护，跨过全局一轮上限直接完成");
  });
  await trial("自动结束", async (workspace, provider) => {
    const output = await cli(workspace, "--task", "查看项目", "--on-budget", "stop");
    const done = await inspect(workspace);
    fact("自动结束 / 实际请求数", [done.status, provider.messageBodies.length]);
    // 注入 B2：把 --on-budget stop 解析为 ASK_USER，触顶会留下待人工处理的检查点。
    verdict(done.budget.policy.onExhausted === "STOP" && done.status === "FAILED" && output.includes("Terminal: MAX_TURNS") &&
      !done.budget.checkpoint && done.usage?.turns === 1 && provider.messageBodies.length === 1,
      "CLI 显式选择用尽即结束，覆盖全局询问策略，不留等待中的检查点");
  });

  section("C. 仅总结的第二次真实协议请求");
  await trial("仅总结", async (workspace, provider) => {
    await cli(workspace, "--task", "查看项目", "--endpoint", "bailian");
    const first = await inspect(workspace);
    const checkpoint = first.budget.checkpoint;
    if (!checkpoint) throw new Error("仅总结场景没有进入预算检查点");
    await cli(workspace, "--resume", first.id, "--endpoint", "bailian",
      "--budget-checkpoint", checkpoint.checkpointId, "--budget-decision", "summary");
    const done = await inspect(workspace);
    const [before, after] = provider.messageBodies as { tools?: unknown[] }[];
    fact("提供给模型的工具数", [before?.tools?.length, after?.tools?.length ?? 0]);
    // 注入 C：将 summary 映射到 extend，第二个模型请求仍会带完整工具集。
    verdict(done.id === first.id && done.budget.decisions[0]?.decision === "SUMMARY" &&
      provider.messageBodies.length === 2 && !!before?.tools?.length && !after?.tools?.length &&
      done.usage?.modelCalls === 2 && done.usage.toolCalls === 1 && !done.budget.checkpoint,
      "只允许总结时，第二次请求不再暴露工具，原工具未再次执行");
  });

  section("思考强度 · 新建 → 暂停 → 新进程续跑");
  for (const choice of ["off", "low", "high", "max"] as const) {
    await trial("思考-" + choice, async (workspace, provider) => {
      await cli(workspace, "--task", "查看项目", ...(choice === "high" ? [] : ["--thinking-effort", choice]));
      const paused = await inspect(workspace);
      await cli(workspace, "--resume", paused.id, "--budget-checkpoint", paused.budget.checkpoint!.checkpointId,
        "--budget-decision", "extend", "--add-budget", "turns=2");
      const done = await inspect(workspace);
      const wire = provider.messageBodies as Array<{ thinking?: { type?: string }; output_config?: { effort?: string } }>;
      fact(choice + " 首轮与续跑", wire.map((b) => b.thinking?.type + "/" + (b.output_config?.effort ?? "无强度")));
      // 将适配器读取的 effort 改为 undefined，四组都会在真实 HTTP 请求处翻红。
      const history = JSON.stringify(wire[1]);
      const restored = choice === "off" ? !history?.includes('"type":"thinking"')
        : history?.includes("reasoning-canary") && history.includes("signature-canary");
      verdict(restored && done.spec.agentSpec.model.parameters.thinkingEffort === choice && done.status === "COMPLETED" &&
        wire.length === 2 && wire.every((b) => choice === "off"
          ? b.thinking?.type === "disabled" && !("output_config" in b)
          : b.thinking?.type === "enabled" && b.output_config?.effort === choice),
      "思考档位 " + choice + " 在 RunSpec、两轮 HTTP 请求和重启恢复中一致");
    });
  }

  section("D. 点名技能的预算恢复");
  await trial("技能恢复", async (workspace, provider) => {
    const skills = join(root, "skills dir");
    const pkg = join(skills, "café");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "SKILL.md"), "---\nname: café\ndescription: 生成摘要\n---\n核对标记-SKILL");
    const review = join(skills, "review");
    mkdirSync(review);
    writeFileSync(join(review, "SKILL.md"), "---\nname: review\ndescription: 复核摘要\n---\n复核标记-REVIEW");
    const output = await cli(workspace, "--skills-dir", skills, "--task", "/cafe\u0301 /review 生成摘要并复核");
    const first = await inspect(workspace);
    const checkpoint = first.budget.checkpoint!;
    const command = output.split("\n").find((line) => line.includes("--budget-checkpoint"));
    await cli(workspace, "--resume", first.id, "--skills-dir", skills,
      "--budget-checkpoint", checkpoint.checkpointId, "--budget-decision", "extend", "--add-budget", "turns=3");
    const done = await inspect(workspace);
    const selected = first.spec.input.explicitSkills?.map((s) => s.name);
    fact("点名顺序 / 同一 Run 跨进程停顿与恢复", [selected, first.status, done.status]);
    // D1 去掉 skillPrefix 的 Unicode 规范化，分解形式的名称将无法激活。
    verdict(first.status === "BUDGET_REQUIRED" && done.status === "COMPLETED" && first.id === done.id &&
      selected?.join() === "café,review" && !!command?.includes("--skills-dir '" + skills + "'") &&
      provider.messageBodies.length === 2 && provider.messageBodies.every((body) =>
        ["核对标记-SKILL", "复核标记-REVIEW"].every((marker) => JSON.stringify(body).split(marker).length === 2)),
      "D1 CLI 斜杠点名支持分解字符名称，提示保留带空格的目录，恢复沿用两个技能且未重复注入");
  });
}, cleanup);

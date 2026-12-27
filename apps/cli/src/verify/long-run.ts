/**
 * 用真实本地 Service、SQLite 和文件分页，验证长任务能否穿过多次压缩和重启。
 * 只替换模型，既不接真实账号，也不把每次请求长期留在模型替身里。
 */
import { webCommand } from "./fixtures/web-command.js";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  readRunFacts, type ModelInvocationResult, type ModelPort, type ModelRequest, type ModelStreamEvent,
} from "@workagent/harness-runtime";
import { startService } from "../../../workagent-service/src/server.js";
import type { UiRunDetail } from "../../../web-api.js";
import { DEFAULT_TOOLS } from "../compose.js";
import { workspaceStorage } from "../paths.js";
import { banner, estimateFromBody, fact, makeUsage, runVerify, section, tempWorkspace, verdict } from "./harness.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";

const target = 1_000;
const goal = process.argv.includes("--goal");
// 目标分支在同一千轮里留出两轮计划、两轮早停、一轮验收和一轮总结。
const objective = "核对 pages.txt 的前 994 页并给出末页编号";
const expectedTools = goal ? 997 : 999;
const endpoint = process.argv.includes("--deepseek") ? "deepseek" : "bailian";
const marks = new Set([20, 40, 100, 500, target]);
const temp = tempWorkspace();
const workspaceRoot = temp.root;

function operation(turn: number) {
  const toolCallId = "page_" + turn;
  if (goal && (turn === 1 || turn === 998)) return {
    toolCallId, name: "update_plan",
    input: { goal: objective, constraints: "只读", reason: "分页核对",
      [turn === 1 ? "pending" : "completed"]: "核对编号" },
  };
  if (goal && turn === 999) return {
    toolCallId, name: "update_goal", input: { status: "complete", receipts: "T997.1", evidence: "已读 994 个编号，末页为页 994" },
  };
  const line = goal ? turn - 1 - Number(turn > 300) - Number(turn > 700) : turn;
  return { toolCallId, name: "read_file", input: { path: "pages.txt", start_line: line, limit: 1 } };
}

class Reader implements ModelPort {
  calls = 0;
  haltAt = 500;
  reached?: { line: number; resume: () => void };

  async countTokens(body: unknown) { return estimateFromBody(body); }

  async *invoke(_req: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelStreamEvent, ModelInvocationResult> {
    const n = ++this.calls;
    // 在第 500 轮中止一次，重开整个项目，后面从下一页继续。
    if (n === this.haltAt) {
      this.haltAt = 0;
      await new Promise<void>((resolve) => {
        this.reached = { line: n, resume: resolve };
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      if (signal.aborted) return {
        content: [], toolCalls: [], interrupted: true, stopReason: "end_turn", usage: makeUsage(17, 3),
      };
    }
    const page = n > 500 ? n - 1 : n;
    if (marks.has(page)) {
      await new Promise<void>((resolve) => { this.reached = { line: page, resume: resolve }; });
    }
    const premature = goal && (page === 300 || page === 700);
    if (page >= target || premature) return {
      content: [{ type: "text", text: premature ? "这一段核对好了" : goal ? "已核对末页，编号 994" : "已核对末页" }],
      toolCalls: [], interrupted: false,
      stopReason: "end_turn", usage: makeUsage(2_000, 250),
    };
    const call = operation(page);
    return {
      content: [
        ...(endpoint === "deepseek" ? [{ type: "reasoning" as const, text: "fixture-only", signature: "" }] : []),
        { type: "tool_call", ...call },
      ], toolCalls: [call],
      interrupted: false, stopReason: "tool_use", usage: makeUsage(2_000, 250),
    };
  }
}

const model = new Reader();
const paths = workspaceStorage(workspaceRoot);
function boot() {
  const catalog = loopbackModelCatalog(temp.root, endpoint,
    { bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1" }, { textOnly: true });
  const binding = catalog.get(endpoint);
  fact("本地替身协议", binding.profile.modelId);
  binding.contextPolicy = {
    ...binding.contextPolicy, softInputLimitTokens: 5_000, compactTargetTokens: 3_000,
    hardInputLimitTokens: endpoint === "deepseek" ? 25_000 : 60_000, reservedOutputTokens: 1_024,
  };
  return startService({
    workspaceRoot, endpoint, modelCatalog: catalog,
    composeOverrides: {
      modelPortOverride: model,
      tools: DEFAULT_TOOLS.filter((t) => t.definition.name === "read_file" || (goal && t.definition.name === "update_plan")),
    },
  });
}

async function exercise() {
  banner("长任务真实存储和 Web 投影", "标准任务的所有累计额度都很小时，长任务能否取消、恢复，并在千轮后核对全量历史？");
  writeFileSync(join(temp.root, "pages.txt"), Array.from({ length: target }, (_, i) => "页 " + (i + 1)).join("\n"));
  let svc = await boot();
  const size = (path: string) => existsSync(path) ? statSync(path).size : 0;
  const request = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await fetch(new URL(path, svc.url), {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + svc.token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(webCommand(svc, path, body)) : undefined,
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json() as Promise<T>;
  };
  try {
    const start = performance.now();
    const pref = svc.workspaces.preferences();
    svc.workspaces.savePreferences({ ...pref, execution: { ...pref.execution,
      budgetOverrides: { turns: 1, modelCalls: 1, toolCalls: 1, billedInputTokens: 1, outputTokens: 1,
        totalWallClockMs: 1, activeWallClockMs: 1 },
    } });
    const { runId } = await request<{ runId: string }>("/api/runs", {
      task: goal ? "/goal " + objective : "按页检查全部输入", budgetMode: "UNLIMITED", guardFailures: false,
      activeWorkspaceId: svc.workspaces.activeEntry()!.id,
    });
    const path = "/api/runs/" + runId;
    const trace = join(paths.traceDir, runId + ".jsonl");
    const page = () => request<UiRunDetail>(path + "?recentTurns=40");
    const samples: number[] = [];
    let interrupted: UiRunDetail | undefined;
    let interjectionId = "";
    section("A. 真工具逐页读取与服务重启");
    while (svc.host.hasLiveRun()) {
      if (performance.now() - start > 180_000) throw new Error("千轮回归超过 180 秒");
      const mark = model.reached;
      if (!mark) {
        await sleep(3);
        continue;
      }
      model.reached = undefined;
      if (mark.line === 500 && !interrupted) {
        await request(path + "/cancel", {});
        while (svc.host.hasLiveRun()) await sleep(5);
        await svc.close();
        svc = await boot();
        interrupted = await page();
        fact("取消并在新服务中打开", [interrupted.status, interrupted.snapshot.turnCount, interrupted.snapshot.budgetUsage.modelCalls]);
        await request(path + "/resume", {});
        continue;
      }
      try {
        const t = performance.now();
        const view = await page();
        samples.push(mark.line);
        if (mark.line === 40) interjectionId = svc.host.interject(runId, "保留分页前的补充说明");
        fact("第 " + mark.line + " 页", "详情 " + Math.round(performance.now() - t) + "ms，响应 " +
          Buffer.byteLength(JSON.stringify(view)) + "B，Trace " + size(trace) + "B，堆 " +
          Math.round(process.memoryUsage().heapUsed / 1_048_576) + "MiB");
      } finally { mark.resume(); }
    }
    const final = await page();
    const usage = final.snapshot.budgetUsage;
    const raw = await svc.host.history.transcriptEntries(runId);
    const checks = readRunFacts(raw)?.verifications.length;
    const compactions = raw.filter((r) => r.kind === "COMPACT_BOUNDARY").length;
    const tools = raw.flatMap((r) => r.message?.content.flatMap((b) => b.type === "tool_call" ? [b.toolCallId] : []) ?? []);
    const audits = join(paths.modelAuditDir, runId);
    const files = existsSync(audits) ? readdirSync(audits) : [];
    const disk = files.reduce((sum, file) => sum + size(join(audits, file)), 0);
    fact("最终状态 / 总轮数 / 模型 / 工具 / 验证 / 压缩", [final.status, usage.turns, usage.modelCalls, usage.toolCalls, checks, compactions]);
    fact("模型审计文件数 / 字节", [files.length, disk]);
    fact("SQLite 主库与 WAL 字节", size(paths.dbPath) + size(paths.dbPath + "-wal"));
    fact("总耗时", Math.round(performance.now() - start) + "ms");
    if (goal) {
      const lines = raw.flatMap((entry) => entry.message?.content.flatMap((block) =>
        block.type === "tool_call" && block.name === "read_file"
          ? [(block.input as { start_line: number }).start_line] : []) ?? []);
      fact("中断与最终目标", JSON.stringify([interrupted?.goal, final.goal]));
      // 注入 G1：取消第 998 轮的计划更新，已读完所有目标页也会因未关闭的计划暂停。
      verdict(interrupted?.goal?.status === "PAUSED" && interrupted.goal.continuations === 1 &&
        interrupted.goal.steps?.[0]?.status === "pending" && final.goal?.status === "COMPLETE" &&
        final.goal.continuations === 2 && final.goal.steps?.[0]?.status === "completed" &&
        final.goal.objective === objective && final.outcome?.kind === "SUCCESS" &&
        lines.length === 994 && lines.every((line, index) => line === index + 1),
      "G1 目标在两次提前收尾和一次重启后仍保持原文与计划，读取 994 页无遗漏、无重放");
    }
    if (endpoint === "deepseek") {
      const boundaries = raw.filter((e) => e.kind === "COMPACT_BOUNDARY");
      const renewed = boundaries.filter((e) => e.compactSummary?.checkpointObservations &&
        e.compactSummary.recoveryIndexRefs?.length &&
        !e.compactKept?.some((m) => m.origin === "MODEL" || m.content.some((c) => c.type === "tool_result")));
      fact("不重放旧推理的换段数", renewed.length);
      // 注入 C1：去掉 historyRotation 声明，推理回合不可移出，提前触顶。
      verdict(renewed.length === boundaries.length && renewed.length > 1 && final.status === "COMPLETED" &&
        final.outcome?.summary?.includes("已核对末页") === true && !final.budget.checkpoint,
      "带推理工具历史使用有索引的检查点继续，直至收到最后一页答复");
    }
    // 注入 A1：在 readBudgetAxes 跳过 UNLIMITED 分支，第一轮即被标准额度拦截。
    verdict(samples.join() === "20,40,100,500,1000" && interrupted?.status === "CANCELLED" &&
      interrupted.snapshot.turnCount === 499 && final.status === "COMPLETED" && final.runId === runId &&
      usage.turns === target && usage.modelCalls === target + 1 && usage.toolCalls === expectedTools &&
      final.budgetAxes.every((a) => a.limit === undefined) && usage.outputTokens > 200_000 &&
      usage.billedInputTokens > 1_500_000 && compactions > 1 && checks === expectedTools &&
      tools.length === expectedTools && new Set(tools).size === tools.length,
    "无累计上限仍正常计量，重启后恢复同一执行，工具调用不重复，实际经历多次压缩");

    section("B. 完整白盒与前台分页");
    const full = await request<UiRunDetail>(path);
    const more = await request<UiRunDetail>(path + "?recentTurns=120");
    const projected = (d: UiRunDetail) => d.timeline.filter((item) => item.kind === "TOOL_ACTIVITY");
    fact("40 轮 / 120 轮 / 全量，工具步骤数", [projected(final).length, projected(more).length, projected(full).length]);
    // 注入 B0：去掉窗口首个 TurnStarted 定位会出现第 0 轮，清空 earlierInterjectionIds 会丢失送达证据。
    verdict(final.turns.length === 40 && final.turns[0]?.turn === 961 && more.turns.length === 120 &&
      final.snapshot.messageCount === full.snapshot.messageCount &&
      final.earlierInterjectionIds?.includes(interjectionId) === true,
    "分页不生成虚假的第 0 轮，不丢失前页已接收的插话，压缩后可见上下文计数与全量一致");
    // 注入 B1：server.ts detail 调用去掉 recentTurns，完整历史仍正确，前台超出窗口。
    verdict(final.earlierTurns === 960 && more.earlierTurns === 880 && !full.earlierTurns &&
      projected(final).length === 39 && projected(more).length === 119 && projected(full).length === expectedTools &&
      final.cursor === full.cursor && final.snapshot.turnCount === full.snapshot.turnCount &&
      JSON.stringify(projected(final)) === JSON.stringify(projected(full).slice(-39)),
    "工作台只加载选定轮次，明细与完整记录的尾段逐项一致");
    const allEvents = svc.host.history.eventsFor(runId, 0);
    const tail: number[] = [];
    svc.host.subscribe(runId, 0, (e) => tail.push(e.sequence), 37)();
    const since = allEvents.at(-60)?.sequence ?? 0;
    const headers = readFileSync(trace, "utf8").split("\n").filter((s) => s.startsWith('{"kind":"header"')).length;
    fact("执行段 / 总事件 / 初次回放 / 重连", [headers, allEvents.length, tail.length, svc.host.history.eventsFor(runId, since).length]);
    // 注入 B2：subscribe 忽略 tail，首连将返回全部事件。
    verdict(headers === 2 && allEvents.length > 4096 && tail.length === 37 &&
      tail.join() === allEvents.slice(-37).map((e) => e.sequence).join() && svc.host.history.eventsFor(runId, since).length === 59,
    "超过内存缓冲的跨段 Trace 仍可回放，初次订阅限定尾部，重连遵从游标");
  } finally {
    model.reached?.resume();
    await svc.close();
  }
}

await runVerify(exercise, temp.cleanup);

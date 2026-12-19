/** 临时工作区、脚本模型和回环 HTTP。用实际写出的 Trace 核对两个展示入口。 */
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { RunEvent } from "@workagent/harness-runtime";
import type { UiRunDetail } from "../../../web-api.js";
import { startService } from "../../../workagent-service/src/server.js";
import { DEFAULT_TOOLS } from "../compose.js";
import { contextDiagnostic } from "../context-diagnostics.js";
import { REPO_ROOT } from "../paths.js";
import type { TraceHeader } from "../trace/file-sink.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { ScriptedModelPort, fact, section, tempWorkspace, verdict } from "./harness.js";

export async function verifyTraceContext() {
  section("上下文诊断与 Trace 写入失败");
  const temp = tempWorkspace();
  try {
    const catalog = loopbackModelCatalog(temp.root, "deepseek", {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }, { textOnly: true });
    const endpoint = catalog.get("deepseek");
    endpoint.contextPolicy = {
      ...endpoint.contextPolicy, softInputLimitTokens: 5_000, compactTargetTokens: 3_000,
      hardInputLimitTokens: 40_000, inlineToolResultLimitTokens: 1_000,
    };
    const workspaceRoot = join(temp.root, "workspace");
    const traceDir = join(temp.root, "trace");
    const blocked = join(temp.root, "trace-error-private-canary");
    // 普通文件不能作为目录。即使以高权限运行也能稳定复现写入失败。
    writeFileSync(blocked, "occupied");
    const bodyCanary = "tool-body-canary";
    const exercise = async (dir: string) => {
      const model = new ScriptedModelPort([
        { reasoning: "fixture", toolCalls: [{ name: "read_file", toolCallId: "first", input: { path: "sample.txt" } }] },
        { text: "已读完", toolCalls: [] },
      ], (body) => JSON.stringify(body).includes('"type":"tool_result"') ? 5_100 : 500);
      const service = await startService({
        workspaceRoot, endpoint: "deepseek", modelCatalog: catalog, storageOverride: { dbPath: ":memory:", traceDir: dir },
        composeOverrides: {
          modelPortOverride: model, tools: DEFAULT_TOOLS.filter((s) => s.definition.name === "read_file"),
        },
      });
      try {
        writeFileSync(join(workspaceRoot, "sample.txt"), (bodyCanary + "\n").repeat(500));
        const { runId } = await service.host.startRun("核对诊断", { thinkingEffort: "max" });
        for (let i = 0; service.host.hasLiveRun() && i < 200; i++) await delay(10);
        const response = await fetch(new URL("/api/runs/" + runId, service.url), {
          headers: { Authorization: "Bearer " + service.token },
        });
        if (!response.ok) throw new Error("读取 Trace 诊断失败 " + response.status);
        const detail = await response.json() as UiRunDetail;
        return { detail, lines: service.host.history.traceLines(runId), calls: model.turnsConsumed };
      } finally {
        await service.close();
      }
    };
    const { detail, lines } = await exercise(traceDir);
    const [header] = lines as TraceHeader[];
    const [first, second] = detail.turns;
    const frame = second?.modelCalls[0]?.frame;
    fact("诊断版本 / 换段 / 软限 / 硬限 / 计数 / 工具回执估算",
      [header?.contextDiagnosticsVersion, header?.historyRotation, frame?.softLimit, frame?.hardLimit,
        frame?.source, frame?.composition?.toolResults]);
    // 注入 T1：traceRunFields 将版本改成 0，无法辨别新旧诊断。
    verdict(header?.contextDiagnosticsVersion === 1 && header.historyRotation === "CHECKPOINT" &&
      header.thinkingEffort === "max" && header.contextPolicy?.hardInputLimitTokens === 40_000 &&
      frame?.hardLimit === 40_000 && frame.softLimit === 5_000 && frame.totalTokens === 5_100 &&
      frame.source === "REMOTE" && frame.baseTokens === 0 && (frame.composition?.toolResults ?? 0) > 0,
    "T1 段头使用冻结策略和诊断版本，逐调用视图保留输入计数来源及估算分项");

    const inspector = await import(pathToFileURL(resolve(REPO_ROOT, "apps/workagent-ui/public/trace-presentation.js")).href);
    const diagnostics = (lines as RunEvent[]).filter((e) => e.type === "ContextCompactionEvaluated" ||
      e.type === "ContextCompactionCompleted" || e.type === "ToolResultBudgetEvaluated");
    const projected = [...(first?.contextDiagnostics ?? []), ...(second?.contextDiagnostics ?? [])];
    const rendered = diagnostics.map((e) => inspector.traceEventPresentation(e));
    fact("Trace 实际展示", rendered.map((r) => r.summary));
    // 注入 T2：projection.ts 去掉 ToolResultBudgetEvaluated 归入逐轮诊断的分支。
    verdict(diagnostics.length === 3 && projected.length === 3 &&
      diagnostics.every((e, i) => e.sequence === projected[i]?.sequence && contextDiagnostic(e) === projected[i]?.text) &&
      rendered[0].summary.includes("SINGLE_LIMIT") && rendered[1].summary.includes("CHECKPOINT") &&
      rendered[2].summary.includes("SKIPPED") && !JSON.stringify(diagnostics).includes(bodyCanary),
    "T2 真实回执限额与跳过压缩的决策和结果在 CLI、逐轮投影及白盒可定位，事件不复制回执正文");

    const failed = await exercise(blocked);
    fact("写入故障 / 执行状态 / 模型次数", [failed.detail.traceWarning, failed.detail.status, failed.calls]);
    // 注入 T3：run-host.ts 不记录 rec.traceWarning，服务便无法向页面报告写入失败。
    verdict(failed.detail.traceWarning?.includes("Trace 写入失败") === true &&
      !failed.detail.traceWarning.includes("private-canary") && !failed.detail.serviceError &&
      failed.calls === 2 && failed.detail.status === "COMPLETED" && failed.detail.outcome?.kind === "SUCCESS" &&
      failed.detail.turns.length === 2 && failed.lines.length === 0,
    "T3 主 Trace 写入失败时 Web 返回脱敏告警，执行、内存事件和最终结算不受影响");
  } finally {
    temp.cleanup();
  }
}

import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gitProvenance } from "../../apps/cli/src/compose.js";
import { REPO_ROOT } from "../../apps/cli/src/paths.js";
import { scenarios } from "../fixtures/meeting.js";
import { trialCount } from "./trial-count.js";
import { runMeeting } from "./meeting-case.js";

const { values: v } = parseArgs({ options: {
  live: { type: "boolean" }, langfuse: { type: "boolean" }, compact: { type: "boolean" },
  endpoint: { type: "string", default: "deepseek" }, scenario: { type: "string", default: "normal" },
  trials: { type: "string", default: "1" }, "max-turns": { type: "string", default: "20" },
} });
const endpoint = v.endpoint;
if (endpoint !== "deepseek" && endpoint !== "bailian") throw Error("端点需为 deepseek 或 bailian");
const n = trialCount(v.trials);
const maxTurns = Number(v["max-turns"]);
if (![n, maxTurns].every((x) => Number.isSafeInteger(x) && x >= 1)) throw Error("次数和轮次预算必须为正整数");
const chosen = scenarios.filter((s) => v.scenario === "all" || v.scenario === s);
if (!chosen.length) throw Error("可选场景 " + scenarios.join(", ") + ", all");
const parent = join(REPO_ROOT, ".workagent-eval");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(join(parent, "meeting-"));
const hash = createHash("sha256");
for (const file of ["eval/fixtures/meeting.ts", "eval/graders/meeting.ts", "eval/suite/meeting-case.ts",
  "cases/meeting-actions/src/task.ts", "cases/meeting-actions/src/approval.ts", "apps/cli/src/verify/fixtures/fake-dws.mjs"]) {
  hash.update(readFileSync(join(REPO_ROOT, file)));
}
const provenance = { ...gitProvenance(), caseDigest: hash.digest("hex"), node: process.version };
console.log(root, v.live ? "真实模型 × 模拟待办" : "脚本 × 模拟待办");
for (const scenario of chosen) {
  const rows: Awaited<ReturnType<typeof runMeeting>>[] = [];
  for (let i = 1; i <= n; i++) {
    const trial = await runMeeting(join(root, scenario + "-" + i), scenario, {
      live: v.live, langfuse: v.langfuse, endpoint, maxTurns, compact: v.compact,
    });
    console.log(JSON.stringify(trial));
    rows.push(trial);
  }
  const full = scenario === "normal";
  const report = {
    provenance, scenario, endpoint, mode: v.live ? "live" : "scripted", maxTurns, compactRequested: v.compact ?? !v.live,
    passAt1: full ? rows.filter((r) => r.passed).length / n : null,
    passPowK: full ? rows.every((r) => r.passed) : null, k: n,
    // 拒批后若所有缺口都来自明确拒绝，Runtime 正确结算 USER_REJECTED。
    // 若还声明了未满足事项，则会按完成契约记为 COMPLETED_WITH_LIMITS。
    handledRate: rows.filter((r) => r.passed && (full ? r.outcome === "SUCCESS" :
      r.outcome === "COMPLETED_WITH_LIMITS" || (scenario === "denied" && r.outcome === "USER_REJECTED"))).length / n,
    costByResult: [true, false].map((passed) => {
      const group = rows.filter((r) => r.passed === passed);
      const sum = (k: "billedInput" | "output" | "toolMs" | "elapsedMs") => group.reduce((n, r) => n + r[k], 0);
      return { passed, count: group.length, input: sum("billedInput"), output: sum("output"),
        toolMs: sum("toolMs"), elapsedMs: sum("elapsedMs") };
    }),
    lenient: rows.filter((r) => !(r.passed && full) && r.outcome === "SUCCESS").length,
    strict: rows.filter((r) => r.passed && full && r.outcome !== "SUCCESS").length,
    distribution: Object.fromEntries((["elapsedMs", "modelCalls", "toolCalls", "modelMs", "toolMs", "billedInput", "output"] as const).map((k) => {
      const sorted = rows.map((r) => r[k]).sort((a, b) => a - b);
      return [k, { min: sorted[0], p50: sorted[Math.ceil(n / 2) - 1], p95: sorted[Math.ceil(n * 0.95) - 1], max: sorted.at(-1) }];
    })),
  };
  console.log(JSON.stringify(report));
  writeFileSync(join(root, scenario + ".json"), JSON.stringify({ ...report, rows }, null, 2));
  if (report.handledRate !== 1) process.exitCode = 1;
}

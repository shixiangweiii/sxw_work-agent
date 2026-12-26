import { validateIncrements, type BudgetDecision, type RunBudgetSnapshot } from "@workagent/harness-runtime";
import type { StdinChannel } from "./stdin-channel.js";

type GetArg = (name: string) => string | undefined;
export const START_BUDGET_FLAGS = ["budget-mode", "on-budget", "failure-guard"];
export const RESUME_BUDGET_FLAGS = ["budget-checkpoint", "budget-decision", "add-budget"];

function parseIncrements(text: string): Record<string, number> {
  const changes: Record<string, number> = {};
  for (const part of text.split(",")) {
    const match = /^([A-Za-z]+)=([1-9]\d*)$/.exec(part.trim());
    if (!match || Object.hasOwn(changes, match[1]!) || !Number.isSafeInteger(Number(match[2]))) {
      throw new Error("请按 turns=10,modelCalls=10 格式填写预算增量，时间单位为毫秒。");
    }
    changes[match[1]!] = Number(match[2]);
  }
  return changes;
}

export function parseBudgetDecision(get: GetArg): BudgetDecision | undefined {
  const checkpointId = get("budget-checkpoint");
  const raw = get("budget-decision");
  const increments = get("add-budget");
  if (checkpointId === undefined && raw === undefined && increments === undefined) return;
  if (!checkpointId || !raw || get("recovery-decision") !== undefined) {
    throw new Error("预算决策需要 --budget-checkpoint 和 --budget-decision，不能与外部操作核实混用。");
  }
  const decision = raw.toUpperCase();
  if (decision !== "EXTEND" && decision !== "UNLIMITED" && decision !== "SUMMARY" && decision !== "STOP") {
    throw new Error("--budget-decision 仅接受 extend、unlimited、summary 或 stop");
  }
  if (decision !== "EXTEND" && increments !== undefined) throw new Error("--add-budget 仅用于 extend");
  const guard = get("failure-guard");
  if (guard !== undefined && (decision !== "UNLIMITED" || !["on", "off"].includes(guard))) {
    throw new Error("恢复时 --failure-guard on|off 仅用于转为长任务");
  }
  return {
    checkpointId, decision,
    ...(increments !== undefined ? { increments: parseIncrements(increments) } : {}),
    ...(guard !== undefined ? { guardFailures: guard === "on" } : {}),
  };
}

export async function requestBudget(
  budget: RunBudgetSnapshot, command: string | undefined, stdin: StdinChannel, signal: AbortSignal,
): Promise<BudgetDecision | undefined> {
  const checkpoint = budget.checkpoint;
  if (!checkpoint) return;
  const { checkpointId, blocked } = checkpoint;
  const turnsOnly = blocked.length === 1 && blocked[0] === "turns";
  console.log("\n执行已暂停，等待用户预算决策。检查点 " + checkpointId);
  for (const axis of budget.axes) {
    console.log("  " + axis.axis + "  " + axis.used + "/" + (axis.limit ?? "不限") +
      (axis.unit === "ms" ? " ms" : ""));
  }
  const requested = budget.axes.flatMap(({ axis, limit, used, unit }) => {
    if (limit === undefined || used < limit || axis === "consecutiveFailures") return [];
    const extra = axis === "turns" ? budget.policy.defaultExtraTurns : unit === "ms" ? 600_000 : unit === "token" ? 100_000 : 10;
    return [axis + "=" + (used - limit + extra)];
  }).join(",");
  console.log("如要追加，建议增量 " + requested + "。长任务没有累计预算上限，可能持续计费。");
  if (command) {
    const base = command + " --budget-checkpoint " + checkpointId + " --budget-decision ";
    console.log("  " + base + "extend --add-budget " + requested);
    if (turnsOnly) console.log("  " + base + "summary");
    console.log("  " + base + "unlimited");
    console.log("  " + base + "stop");
  } else {
    console.log("内存库无法跨进程恢复。磁盘库可用原入口和检查点进行预算决策。");
  }
  // 无人、Ctrl+C、空答复都不是授权。AUTO 只改变操作审批，绝不能自动追加。
  if (!stdin.isInteractive) return;
  while (!signal.aborted) {
    const raw = await stdin.askLine(
      "追加请输入 " + requested + (turnsOnly ? " 或 +" + budget.policy.defaultExtraTurns + "，summary 仅总结" : "") +
      "，unlimited 转长任务，stop 结束，回车稍后处理 > ", signal,
    );
    if (!raw) return;
    if (raw === "stop") return { checkpointId, decision: "STOP" };
    if (turnsOnly && raw === "summary") return { checkpointId, decision: "SUMMARY" };
    if (raw === "unlimited") return { checkpointId, decision: "UNLIMITED" };
    try {
      const increments = parseIncrements(turnsOnly && /^\+\d+$/.test(raw) ? "turns=" + raw.slice(1) : raw);
      return { checkpointId, decision: "EXTEND", increments: validateIncrements(budget.axes, increments) };
    } catch (e) {
      console.log((e as Error).message);
    }
  }
}

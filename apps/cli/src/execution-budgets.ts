/**
 * CLI 与两个 Web 视图使用同一个产品配置。只有启动入口读取用户偏好，
 * 验收夹具与 Eval 直接调用 compose 时不会受当前机器的个人配置影响。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  DEFAULT_BUDGETS, applyBudgetOverrides, readBudgetLimits,
  type RunBudgets, type RunBudgetPolicy,
} from "@workagent/harness-runtime";
import type { UiBudgetDefault, UiBudgetMode, UiBudgetSource, UiExecutionPreferences } from "../../web-api.js";

export const OFFICE_BUDGETS: Readonly<RunBudgets> = Object.freeze({
  ...DEFAULT_BUDGETS, maxTurns: 40, maxModelCalls: 60, maxToolCalls: 150, maxActiveWallClockMs: 1_800_000,
});

export const DEFAULT_EXECUTION: UiExecutionPreferences = Object.freeze({
  defaultMode: "STANDARD", onExhausted: "ASK_USER", defaultExtraTurns: 10,
  guardFailures: true, budgetOverrides: Object.freeze({}), softLimitRatio: OFFICE_BUDGETS.softLimitRatio,
});

export interface BudgetOptions {
  mode?: UiBudgetMode;
  onExhausted?: UiExecutionPreferences["onExhausted"];
  guardFailures?: boolean;
}

export function parseMode(mode: string | undefined): UiBudgetMode | undefined {
  if (mode === undefined) return;
  switch (mode.toLowerCase()) {
    case "standard": return "STANDARD";
    case "unlimited": return "UNLIMITED";
    default: throw new Error("--budget-mode 仅接受 standard 或 unlimited");
  }
}

export function parseBudgetOptions(get: (key: string) => string | undefined): BudgetOptions {
  const mode = parseMode(get("budget-mode"));
  const onLimit = get("on-budget");
  const guard = get("failure-guard");
  if (onLimit !== undefined && onLimit !== "ask" && onLimit !== "stop") {
    throw new Error("--on-budget 仅接受 ask 或 stop");
  }
  if (guard !== undefined && guard !== "on" && guard !== "off") {
    throw new Error("--failure-guard 仅接受 on 或 off");
  }
  return {
    mode,
    ...(onLimit !== undefined ? { onExhausted: onLimit === "ask" ? "ASK_USER" : "STOP" } : {}),
    ...(guard !== undefined ? { guardFailures: guard === "on" } : {}),
  };
}

export function validateOverrides(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("预算覆盖必须是对象");
  // 合法轴名、单位与正整数校验由 Runtime 一处负责。排除超出数值精度的写入。
  const validated = applyBudgetOverrides(OFFICE_BUDGETS, raw as Record<string, unknown>);
  const result: Record<string, number> = {};
  for (const { axis, limit } of readBudgetLimits(validated)) {
    if (!Object.hasOwn(raw, axis)) continue;
    result[axis] = limit!;
  }
  return result;
}

export function parseExecution(raw: unknown): UiExecutionPreferences {
  if (raw === undefined) return DEFAULT_EXECUTION;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("执行预算配置无效");
  for (const field of Object.keys(raw)) {
    if (!Object.hasOwn(DEFAULT_EXECUTION, field)) throw new Error("未知的执行预算配置 " + field);
  }
  const { defaultMode, onExhausted, softLimitRatio, defaultExtraTurns, guardFailures, budgetOverrides } =
    { ...DEFAULT_EXECUTION, ...raw };
  if (defaultMode !== "STANDARD" && defaultMode !== "UNLIMITED") throw new Error("执行模式无效");
  if (onExhausted !== "ASK_USER" && onExhausted !== "STOP") throw new Error("请选择询问或停止");
  if (typeof guardFailures !== "boolean") throw new Error("连续失败保护必须设置为开或关");
  if (!Number.isSafeInteger(defaultExtraTurns) || defaultExtraTurns < 1) throw new Error("默认追加轮次必须为正整数");
  if (!Number.isFinite(softLimitRatio) || softLimitRatio <= 0 || softLimitRatio >= 1) {
    throw new Error("预算提醒比例必须大于 0 且小于 100%");
  }
  return { defaultMode, budgetOverrides: validateOverrides(budgetOverrides), softLimitRatio, onExhausted, defaultExtraTurns, guardFailures };
}

export function readExecutionPreferences(file: string): UiExecutionPreferences {
  if (!existsSync(file)) return DEFAULT_EXECUTION;
  return parseExecution(JSON.parse(readFileSync(file, "utf8")).preferences?.execution);
}

export interface NewRunBudget {
  budgets: RunBudgets;
  budgetPolicy: RunBudgetPolicy;
}

export function executionPlan(
  preferences: UiExecutionPreferences,
  startupOverrides: Readonly<Record<string, unknown>> = {},
  startup: BudgetOptions = {},
) {
  const explicit = validateOverrides(startupOverrides);
  const hasLimit = Object.keys(explicit).length > 0;
  if (hasLimit && startup.mode === "UNLIMITED") throw new Error("长任务模式不能同时指定 --max-* 限额");
  const mode = startup.mode ?? (hasLimit ? "STANDARD" : preferences.defaultMode);
  if (mode === "STANDARD" && startup.guardFailures === false) {
    throw new Error("只有长任务模式可以关闭连续失败保护");
  }
  const budgetModeSource: UiBudgetSource = startup.mode || hasLimit
    ? "STARTUP" : mode !== DEFAULT_EXECUTION.defaultMode ? "GLOBAL" : "BUILTIN";
  const budgets = applyBudgetOverrides({
    ...OFFICE_BUDGETS, softLimitRatio: preferences.softLimitRatio,
  }, { ...preferences.budgetOverrides, ...explicit });
  const axes = readBudgetLimits(budgets);
  const budgetDefaults: UiBudgetDefault[] = axes.map(({ axis, unit, limit, field }) => ({
    axis, unit, limit, field, builtinLimit: OFFICE_BUDGETS[field],
    source: Object.hasOwn(explicit, axis) ? "STARTUP"
      : Object.hasOwn(preferences.budgetOverrides, axis) ? "GLOBAL" : "BUILTIN",
  }));
  const version = createHash("sha256").update(JSON.stringify([preferences, explicit, startup])).digest("hex").slice(0, 20);
  function select(overrides: Record<string, unknown> = {}, choice: BudgetOptions = {}): NewRunBudget {
    const changes = validateOverrides(overrides);
    const custom = Object.keys(changes).length > 0;
    const selected = choice.mode === undefined ? (custom ? "STANDARD" : mode) : choice.mode;
    if (selected !== "STANDARD" && selected !== "UNLIMITED") throw new Error("不认识的预算模式");
    if (selected === "UNLIMITED" && custom) throw new Error("长任务不能同时指定本次预算上限");
    if (choice.onExhausted !== undefined && choice.onExhausted !== "ASK_USER" && choice.onExhausted !== "STOP") {
      throw new Error("预算耗尽策略必须为 ASK_USER 或 STOP");
    }
    if (choice.guardFailures !== undefined && typeof choice.guardFailures !== "boolean") throw new Error("连续失败保护配置无效");
    if (selected === "STANDARD" && choice.guardFailures === false) throw new Error("标准模式必须开启连续失败保护");
    return {
      budgets: applyBudgetOverrides(budgets, changes),
      budgetPolicy: {
        mode: selected,
        onExhausted: choice.onExhausted ?? startup.onExhausted ?? preferences.onExhausted,
        guardFailures: selected === "STANDARD" || (choice.guardFailures ?? startup.guardFailures ?? preferences.guardFailures),
        defaultExtraTurns: preferences.defaultExtraTurns,
      },
    };
  }
  return { select, budgetDefaults, budgetMode: mode, budgetModeSource, budgetVersion: version };
}

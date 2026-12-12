/** 同批读取全部预算轴。任何硬限优先于所有软限，等待时间只计入总墙钟。 */
import type { ContextBudgetPolicy } from "../types/context.js";
import type { BudgetUsage, RunBudgets } from "../types/run.js";
import type { RunBudgetPolicy } from "./policy.js";

/**
 * reservedOutputTokens 必须同时覆盖推理与正文。
 *
 * 实测：max_completion_tokens=64 时 finish_reason=length、content=""、
 * reasoning_tokens=64 —— 预算全被推理吃掉，接口成功、无错误码、内容为空。
 * 在两个独立探针中复现。
 */
export const DEFAULT_CONTEXT_POLICY: ContextBudgetPolicy = {
  reservedOutputTokens: 8_192,
  softInputLimitTokens: 60_000,
  hardInputLimitTokens: 100_000,
  compactTargetTokens: 40_000,
  inlineToolResultLimitTokens: 8_000,
  inlineToolResultsPerBatchLimitTokens: 12_000,
  // ADR-0013：活跃图像 3..5 张之间摆动（见 ContextBudgetPolicy 两个字段的说明）。
  liveImageLimit: 3,
  liveImagePruneStep: 3,
};

/** 独立 Eval 和验收基线。日常入口在应用层选择偏好和本次覆盖。 */
export const DEFAULT_BUDGETS: RunBudgets = {
  maxTurns: 20,
  maxActiveWallClockMs: 10 * 60_000,
  maxModelCalls: 40,
  maxToolCalls: 100,
  /**
   * 两条 token 轴的档位锚在实测上，不是拍脑袋：题 1 那次失控是
   * billed 420,784 / output 46,563。取 3～4 倍留出正常长任务的余量，
   * 同时保证「一个 Run 烧到离谱」会被拦住而不是靠墙钟兜。
   *
   * 【验】这两个数要在前缀缓存断点前移之后复测再定档 —— 缓存修好后
   * billed 会大幅下降，届时可以收紧。
   */
  maxBilledInputTokens: 1_500_000,
  maxOutputTokens: 200_000,
  /**
   * ── 【定】`maxTotalWallClockMs` 故意留空，不要「顺手补全」它 ─────────────
   *
   * 这条轴算的是 `now - usage.startedAt`，而 `startedAt` 在 resume 时是
   * **刻意继承**的（见 run-loop 里那条【定】：重置它等于把墙钟清零，
   * 一次 crash + resume 就能白拿一整个预算周期）。
   *
   * 所以给它一个默认值 = **隔夜 resume 在第一次迭代就撞墙** ——
   * 正是 R-2 当初为 `activeWallClockMs` 修掉的那个形态，换个字段再犯一次。
   *
   * 要给它默认值，得先有「跨段的停机时间不计入 total」的语义，
   * 而那正是 active 与 total 分成两条轴的原因：total 的定义就是「含停机」。
   * 它服务的是「这个 Run 挂了多久」这类运维问题，由调用方按场景显式传。
   *
   * `verify:budget` 有一条判据专门钉住这个「空」—— 补上默认值会翻红。
   */
  maxConsecutiveFailures: 3,
  softLimitRatio: 0.8,
};

// ═══════════════════════════════════════════════════════════ 判定

/** 可撞墙的轴。每一条都对应 RunBudgets 里的一个字段。 */
export type BudgetAxis =
  | "turns"
  | "activeWallClockMs"
  | "totalWallClockMs"
  | "modelCalls"
  | "toolCalls"
  /** 【定】名字带 billed —— 它读的是 `billedInputTokens`（含缓存两项）。 */
  | "billedInputTokens"
  | "outputTokens"
  | "consecutiveFailures";

export type BudgetVerdict =
  | { kind: "SOFT"; axis: BudgetAxis; used: number; limit: number; ratio: number }
  | { kind: "HARD"; axis: BudgetAxis; used: number; limit: number };

export interface CheckBudgetsInput {
  usage: BudgetUsage;
  consecutiveFailures: number;
  budgets: RunBudgets;
  policy?: RunBudgetPolicy;
  /** 当前时刻。用于 totalWallClockMs（**不是** active —— 那个是累计值）。 */
  now: number;
}

/** 同一批可能跨过多条轴。返回全部硬限，否则返回全部软限，不让先提醒过的轴遮住后面的轴。 */
export function budgetVerdicts(input: CheckBudgetsInput): BudgetVerdict[] {
  const ratio = input.budgets.softLimitRatio;
  const axes = readBudgetAxes(input);
  const hard: Extract<BudgetVerdict, { kind: "HARD" }>[] = [];
  const soft: Extract<BudgetVerdict, { kind: "SOFT" }>[] = [];
  for (const { axis, used, limit } of axes) {
    if (limit === undefined) continue;
    if (used >= limit) hard.push({ kind: "HARD", axis, used, limit });
    // consecutiveFailures 不报软限：它的限值通常是 3，0.8×3=2.4，
    // 第 3 次失败前一轮就提醒没有意义，只会制造噪音。
    if (axis === "consecutiveFailures") continue;
    if (used >= limit * ratio) soft.push({ kind: "SOFT", axis, used, limit, ratio });
  }
  return hard.length ? hard : soft;
}

/** 一条轴的读数。`limit` 缺席 = 这条轴未设限（`maxTotalWallClockMs` 默认就是）。 */
export interface BudgetAxisReading {
  axis: BudgetAxis;
  /** 唯一的 axis → RunBudgets 字段映射，覆盖参数和界面沿用。 */
  field: keyof RunBudgets;
  used: number;
  limit?: number;
  /** 单位。界面要靠它决定「12000」是毫秒还是 token —— 两者差 4 个数量级。 */
  unit: "count" | "ms" | "token";
}

/** total 含等待和离线时间，active 由执行段累计。计费输入包含缓存读写。 */
export function readBudgetAxes(input: CheckBudgetsInput): BudgetAxisReading[] {
  const { usage, budgets, consecutiveFailures, now, policy } = input;
  const axes: BudgetAxisReading[] = [
    { axis: "turns", field: "maxTurns", used: usage.turns, limit: budgets.maxTurns, unit: "count" },
    {
      axis: "activeWallClockMs",
      field: "maxActiveWallClockMs",
      used: usage.activeWallClockMs,
      limit: budgets.maxActiveWallClockMs,
      unit: "ms",
    },
    {
      axis: "totalWallClockMs",
      field: "maxTotalWallClockMs",
      used: now - usage.startedAt,
      limit: budgets.maxTotalWallClockMs,
      unit: "ms",
    },
    {
      axis: "modelCalls",
      field: "maxModelCalls",
      used: usage.modelCalls,
      limit: budgets.maxModelCalls,
      unit: "count",
    },
    {
      axis: "toolCalls",
      field: "maxToolCalls",
      used: usage.toolCalls,
      limit: budgets.maxToolCalls,
      unit: "count",
    },
    // 【定】轴名、读数、限额名**三者同名**（本批统一）。此前轴叫 inputTokens、
    // 读的却是 billed、限额叫 maxInputTokens —— 靠一行注释维持，而注释拦不住
    // 下一个照字面配置的人（缓存命中时两者差 5 倍以上）。
    {
      axis: "billedInputTokens",
      field: "maxBilledInputTokens",
      used: usage.billedInputTokens,
      limit: budgets.maxBilledInputTokens,
      unit: "token",
    },
    {
      axis: "outputTokens",
      field: "maxOutputTokens",
      used: usage.outputTokens,
      limit: budgets.maxOutputTokens,
      unit: "token",
    },
    {
      axis: "consecutiveFailures",
      field: "maxConsecutiveFailures",
      used: consecutiveFailures,
      limit: budgets.maxConsecutiveFailures,
      unit: "count",
    },
  ];
  if (policy?.mode === "UNLIMITED") {
    for (const axis of axes) {
      if (axis.axis !== "consecutiveFailures" || !policy.guardFailures) delete axis.limit;
    }
  }
  return axes;
}

// ═══════════════════════════════════════════════════ 调用方可以覆盖的限额

/**
 * 只要限额、不要读数 —— 服务端把「下一个 Run 的默认预算」发给界面时用它。
 *
 * 【定】它**由 `readBudgetAxes` 推出**，不另写一张表。
 * 界面上那几个输入框的默认值必须与真正会撞的墙来自同一处，否则会出现
 * 「表单说默认 20，实际在 30 撞墙」这种在绿灯下完全看不出来的不一致。
 *
 * 传零 usage 是安全的：调用方只取 `limit`，而 `used` 那一列在这里没有消费者。
 */
export function readBudgetLimits(
  budgets: RunBudgets,
  policy?: RunBudgetPolicy,
): Array<Pick<BudgetAxisReading, "axis" | "field" | "limit" | "unit">> {
  const zero: BudgetUsage = {
    turns: 0,
    modelCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    billedInputTokens: 0,
    activeWallClockMs: 0,
    startedAt: 0,
  };
  return readBudgetAxes({ usage: zero, budgets, policy, consecutiveFailures: 0, now: 0 }).map(
    ({ axis, field, limit, unit }) => ({ axis, field, limit, unit }),
  );
}

/**
 * 按 **axis id** 覆盖预算限额。CLI 的 `--max-*`、`POST /api/runs` 的请求体、
 * 界面输入框三条入口最终都汇到这里。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】非法值 **fail-fast**，缺字段按默认读（ADR-0012 二次评审 P2-2 的口径）。
 *
 * 两者不是一回事，也不能互换：
 *   缺字段  = 「用户没说」→ 用默认值，那是一句真话；
 *   非法值  = 「用户说了一句听不懂的话」→ 必须报错。
 *
 * 静默回落是本仓反复猎杀的那个形态（M-5、`--yes`、带值参数缺值）：
 * **一个被静默吞掉的参数与一个生效的参数，在用户那里完全不可区分。**
 * 这里尤其要紧 —— 一个被吞掉的 `--max-turns 60` 的症状是
 * 「跑到 20 轮就停了」，而用户会去怀疑模型，不会去怀疑参数。
 *
 * 【定】未知 axis 也要抛，并把合法值列出来。落回默认的话，
 * 那一行配置**看起来生效了、实际什么都没变** —— 与 `mcp.json` 里
 * `tools` 段工具名拼错时 `tierOf()` 静默落默认档是同一条。
 * ══════════════════════════════════════════════════════════════════════
 */
export function applyBudgetOverrides(
  base: RunBudgets,
  overrides: Readonly<Record<string, unknown>>,
): RunBudgets {
  const legal = new Map(readBudgetLimits(base).map((a) => [String(a.axis), a]));
  const next: RunBudgets = { ...base };
  for (const [axis, raw] of Object.entries(overrides)) {
    const known = legal.get(axis);
    if (!known) {
      throw new Error(
        `不认识的预算轴 "${axis}"。可用：${[...legal.keys()].join(" ")}`,
      );
    }
    const value = typeof raw === "string" ? Number(raw.trim()) : raw;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new Error(
        `预算轴 "${axis}" 需要一个大于 0 的有限数字，收到：${JSON.stringify(raw)}`,
      );
    }
    /**
     * 【定】计数轴取整，但**只接受整数**，不静默截断。
     *
     * `--max-turns 3.7` 落成 3 的话，用户看到的是「我要了 3.7 轮，它给了 3 轮」
     * 与「我要了 3 轮」不可区分。报错比替他做决定便宜。
     * 时间轴（ms）同理 —— 半毫秒没有意义。
     */
    if (!Number.isSafeInteger(value)) {
      throw new Error(`预算轴 "${axis}" 必须是整数，收到：${JSON.stringify(raw)}`);
    }
    // 【定】走 Object.assign 而不是 `next[field] = value`：后者要把 RunBudgets
    // 断言成带索引签名的类型，而那个断言会顺带吃掉「字段名写错」的编译期保护 ——
    // 而 `field` 的唯一来源是 readBudgetAxes，正是那张要被保护的表。
    Object.assign(next, { [known.field]: value });
  }
  return next;
}

/**
 * 把 HARD 判定映射成具名 Terminal 的 reason。
 *
 * `turns` 有自己的 Terminal（`MAX_TURNS` 带 turnCount），其余归
 * `BUDGET_EXHAUSTED` —— 具体是哪条轴由 `BudgetHardLimitReached` 事件说明，
 * 不必给每条轴造一个 Terminal。
 */
export function hardLimitIsTurns(v: BudgetVerdict): boolean {
  return v.kind === "HARD" && v.axis === "turns";
}

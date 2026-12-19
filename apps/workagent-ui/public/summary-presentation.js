const AXIS_LABEL = {
  turns: "轮次",
  activeWallClockMs: "活跃墙钟",
  totalWallClockMs: "总墙钟（含停机）",
  modelCalls: "模型调用",
  toolCalls: "工具调用",
  billedInputTokens: "输入 token（含缓存）",
  outputTokens: "输出 token",
  consecutiveFailures: "连续失败",
};

/**
 * 顶部摘要只解释已有事实，不重新结算 Outcome。
 *
 * 【定】原始枚举必须保留：中文是给人读的，枚举是白盒追溯 Runtime 判定的锚点。
 * `COMPLETED_WITH_LIMITS` 也不能笼统翻译成「预算受限」—— 它最常见的来源是
 * recoveryItems / 未完成验证，而真正的预算终止有独立的 `BUDGET_EXHAUSTED`。
 */
function outcomePresentation(outcome) {
  if (!outcome) return undefined;
  const present = (value) => ({ ...value, code: outcome.kind });
  const recovery = outcome.recoveryItems || [];
  const incomplete = outcome.incompleteItems || [];
  const firstRecovery = recovery[0];
  const firstIncomplete = incomplete[0];

  switch (outcome.kind) {
    case "SUCCESS":
      return present({
        title: "任务已完成",
        tone: "ok",
        detail: "Runtime 已按现有交付与验证事实完成结算。",
      });
    case "COMPLETED_WITH_LIMITS":
      if (firstRecovery) {
        return present({
          title: "任务已完成，但有待确认项",
          tone: "warn",
          detail:
            "有 " + recovery.length + " 个操作的副作用状态待确认：" +
            firstRecovery.what + "（" + firstRecovery.sideEffectState + "）" +
            (recovery.length > 1 ? "，另有 " + (recovery.length - 1) + " 项" : ""),
          note: "此结果不表示达到轮次或模型调用上限。",
        });
      }
      return present({
        title: "任务已完成，但仍有未达成项",
        tone: "warn",
        detail: firstIncomplete
          ? "仍有 " + incomplete.length + " 项未完全达成或验证：" +
            firstIncomplete.what + "（" + firstIncomplete.why + "）"
          : "Runtime 完成了任务，但没有将本次结算判定为完全成功。",
        note: "此结果不表示达到轮次或模型调用上限。",
      });
    case "USER_REJECTED":
      return present({
        title: "部分操作被用户拒绝",
        tone: "warn",
        detail: firstIncomplete ? firstIncomplete.what + "（" + firstIncomplete.why + "）" : "任务未完全执行。",
      });
    case "BUDGET_EXHAUSTED":
      return present({
        title: "执行因预算或资源保护停止",
        tone: "warn",
        detail: "请结合下方冻结预算和时间线中的终止事件确认具体原因。",
      });
    case "CONTEXT_EXHAUSTED":
      return present({
        title: "执行因上下文限制停止",
        tone: "warn",
        detail: "查看时间线和停止记录，确认触发限制的环节。追加执行预算无法扩大上下文。",
      });
    case "QUOTA_EXHAUSTED":
      return present({ title: "模型调用配额已用尽", tone: "warn", detail: "任务未能继续执行。" });
    case "CANCELLED":
      return present({ title: "任务已取消", tone: "neutral", detail: "本 Run 已停止，不会继续执行。" });
    case "FAILED":
      return present({
        title: "任务执行失败",
        tone: "bad",
        detail: firstIncomplete ? firstIncomplete.what + "（" + firstIncomplete.why + "）" : "请查看时间线与 Trace 定位原因。",
      });
    default:
      return present({ title: "任务已结算", tone: "neutral", detail: "请结合原始 Outcome 枚举查看结果。" });
  }
}

/**
 * 核心预算卡的纯展示模型。
 *
 * 【定】只读 detail.budgetAxes，不从 turn 表、timeline 或模型消息重新求和。
 * `budgetAxes` 的 used 来自 inspect，limit 来自这个 Run 冻结的 RunSpec；重新算一份
 * 会把白盒界面变成第二个预算事实源。
 */
function coreBudgetPresentation(budgetAxes, softLimitRatio = 0.8) {
  const core = ["turns", "modelCalls", "toolCalls", "activeWallClockMs"];
  const byAxis = new Map((budgetAxes || []).map((a) => [a.axis, a]));
  return core.map((axis) => {
    const a = byAxis.get(axis);
    if (!a) return { axis, label: AXIS_LABEL[axis] || axis, missing: true };
    const limited = a.limit !== undefined;
    const ratio = limited && a.limit > 0 ? a.used / a.limit : undefined;
    return {
      axis,
      label: AXIS_LABEL[axis] || axis,
      used: a.used,
      limit: a.limit,
      unit: a.unit,
      value: fmt(a.used, a.unit) + " / " + (limited ? fmt(a.limit, a.unit) : "未设上限"),
      percent: ratio === undefined ? "未设上限" : Math.round(ratio * 100) + "%",
      ratio: ratio === undefined ? 0 : Math.min(1, ratio),
      tone: ratio === undefined ? "unset" : ratio >= 1 ? "hard" : ratio >= softLimitRatio ? "soft" : "normal",
    };
  });
}

function fmt(n, unit) {
  if (unit === "ms") return n / 1000 + "s";
  return String(n);
}

/**
 * `fmt` 的逆 —— 把用户在「新任务」栏里填的数换回 `RunBudgets` 的原始单位。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】它必须紧挨着 `fmt`，两个函数一起改。
 *
 * 「预算」那一页用 `fmt` 把 ms 渲染成秒（600000 → "600s"）。表单如果收原始 ms，
 * 同一条轴在两块屏幕上就差 1000 倍 —— 而**两边都不会报错**：用户照着页面上的
 * "600s" 在表单里填 600，得到一个 600 毫秒的墙钟预算，然后看着 Run 立刻撞墙，
 * 完全不知道发生了什么。
 *
 * 这是本仓反复记的那类失败：一个没有任何征兆的单位错配。
 * `verify:ui` 有一条判据把「填 600 → spec.budgets 里是 600000」钉住。
 * ══════════════════════════════════════════════════════════════════════
 */
function unfmt(n, unit) {
  const converted = unit === "ms" ? Math.round(n * 1000) : n;
  if (!Number.isSafeInteger(converted) || converted <= 0 || (unit === "ms" && converted / 1000 !== n)) {
    throw new Error("预算必须为正整数，时间请精确到毫秒。");
  }
  return converted;
}

export { AXIS_LABEL, coreBudgetPresentation, fmt, outcomePresentation, unfmt };

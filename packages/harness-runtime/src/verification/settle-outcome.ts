/**
 * Run 完成判定（V05 §10.4）。
 *
 * ══════════════════════════════════════════════════════════════════════
 *     普通执行停调工具时结算，目标执行还需先经过 loop/goal 的收尾检查。
 * ══════════════════════════════════════════════════════════════════════
 *
 * 这是标准 Harness 循环的做法。没有独立于模型判断的声明式验收机制，理由三条：
 *
 * 1. 它要求在发出第一个 token 之前就知道「什么算做完」，而这个信息不存在。
 *    用户说「把这三篇文章归档」，minCount: 3 里的 3 只存在于自然语言里。
 * 2. 它要解决的问题已被其他机制覆盖：副作用未知由 RECOVERY_REQUIRED 处理，
 *    Eval 的成败判定由 eval/graders/ 独立实现。
 * 3. 单人使用场景下，人在回路里。
 *
 * ── 但保留一条底线 ──────────────────────────────────────────────
 *
 * 结算时必须查一次 required Verification 的结果。
 *
 * 这条与「信不信模型」无关：Verification 已经跑过、扣了 token、结果已经在表里。
 * 结算时忽略它，等于花钱测出一个事实然后扔掉。
 *
 * 注意它不改变循环何时终止，只改变终止后打什么标签。
 *
 * ── ADR-0019 B：同一条底线用到另外两条事实上 ─────────────────────────
 *
 * 工具陈述过的完成信号（写了文件却一份交付物都没声明、请人做的那一步没人接）
 * 同样是「已经记下的事实」，结算时同样不许扔。它们只降不升，不读自然语言，
 * 不改终止条件 —— 见下面 `completionGaps`。
 */

import type {
  ArtifactCheckFact,
  CompletionSignalFact,
  IncompleteItem,
  RecoveryItem,
  RunOutcome,
} from "../types/run.js";
import type { VerificationResult } from "../types/tool.js";

export interface SettleInput {
  verifications: VerificationResult[];
  recoveryItems: RecoveryItem[];
  summary?: string;
  replyTruncated?: boolean;
  delegatedGaps?: readonly IncompleteItem[];
  /**
   * 第二层（Artifact 级）Verification 的事实（阶段 3 S8，§10.4）。
   *
   * 【定】Run 层**不提出自己的问题，只汇总前两层已经产生的事实**。
   * 这里也一样：不重新去看产物，只读已经记下的检查结果。
   */
  artifactChecks?: ArtifactCheckFact[];
  /** 工具陈述的完成信号（ADR-0019 B）。同样只读已经记下的事实。 */
  completionSignals?: CompletionSignalFact[];
}

/** 旧事实留在审计里。只有明确未启动的请求可以由稍后独立核验通过的同一目标补足。 */
export function unresolvedVerifications(items: VerificationResult[]) {
  const later = new Map<string, VerificationResult["actionId"]>();
  const compensated: NonNullable<RunOutcome["compensated"]> = [];
  const failed: VerificationResult[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const v = items[i]!;
    if (!v.required) continue;
    if (v.status === "PASSED") {
      if (v.obligationKey) later.set(v.obligationKey, v.actionId);
      continue;
    }
    const verifiedBy = v.obligationKey && later.get(v.obligationKey);
    if (verifiedBy && v.unmetCause === "CANCELLED") compensated.push({ skipped: v.actionId, verifiedBy });
    else failed.push(v);
  }
  return { failed: failed.reverse(), compensated: compensated.reverse() };
}

export function settleOutcome(input: SettleInput): RunOutcome {
  const art = splitArtifactChecks(input.artifactChecks ?? []);
  const gaps = completionGaps(input.completionSignals ?? [], input.artifactChecks ?? []);
  gaps.push(...(input.delegatedGaps ?? []));
  if (input.replyTruncated) {
    gaps.push({ what: "模型回复被截断", why: "达到单次输出上限，仅保留已收到的正文。" });
  }
  // 先保留每个缺口，再决定总状态。提前按优先级返回会吞掉其他失败的依据。
  const { failed, compensated } = unresolvedVerifications(input.verifications);
  const unknown = input.recoveryItems.map((item) => ({
    what: item.what, why: `副作用状态 ${item.sideEffectState}，需要人工确认`, actionId: item.actionId,
  }));
  const other = [...art.failedDeliverables, ...art.failedOthers, ...unknown, ...gaps];
  const incompleteItems = [...unmetRequired(failed), ...other];
  const onlyRefused = other.length === 0 && failed.length > 0 && failed.every((v) => v.unmetCause === "USER_REJECTED");
  return {
    ...(compensated.length ? { compensated } : {}),
    kind: art.failedDeliverables.length ? "FAILED"
      : !incompleteItems.length ? "SUCCESS"
      : onlyRefused ? "USER_REJECTED" : "COMPLETED_WITH_LIMITS",
    summary: input.summary,
    deliveredArtifactIds: art.delivered,
    recoveryItems: input.recoveryItems,
    incompleteItems,
  };
}

/**
 * ADR-0019 B：两条「事实表里已经有、结算时却被丢掉」的事实。
 *
 * ══════════════════════════════════════════════════════════════════════
 * B1　写了文件、却**一份交付物都没声明** —— 第二层检查一项都没跑。
 *     这时的 SUCCESS 碰巧可能为真，但**没有任何事实撑着它**
 *     （live：`verify:scenarios` 6 个任务里 3 个、改引导面后 eval 5 个里 2 个）。
 * B2　请人去做的那一步**没有发生**，之后也没有一次被应答的接管。
 *     ADR-0008：没人接 ＝「那件事真的没做」（`run_73db9f5de54f`：总结里说了
 *     「没能把那行文字输入进去」，结算 SUCCESS）。
 *
 * 【定】两条都只**降**到 COMPLETED_WITH_LIMITS，不发明新 kind（ADR-0001 的理由照旧）；
 * 含义的扩展（「没达成」→「没达成或没核实」）靠 incompleteItem 的措辞区分，
 * 措辞写死、点名，不写成一句「有东西没完成」。
 *
 * 【定】B1 的边界，每一条都有一个正确完成的真实 Run 撑着（离线回放 27 个 Run 量过）：
 *   · 只要有**任何一个**最终版本有效的 DELIVERABLE 就不触发 —— 有交付物时，
 *     顺手写的中间文件不该把它拉下来（`run_3415405644f9` 的 progress.md）；
 *   · 声明为 INTERMEDIATE 的写入不算「未声明」（【议】CG-1 推荐的「算已声明」）——
 *     模型明确说了「这不是交付物」，结算不替它改口；它根本不发 UNDECLARED_FILE_WRITE；
 *   · 纯问答、纯 GUI、只用 edit_file 的修改任务：**没有** UNDECLARED_FILE_WRITE 信号，
 *     不触发 —— 这正是被否决的 B0（「零交付物一律降级」）会误判的三类。
 *
 * 【定】不读任何自然语言：信号是工具在返回那一刻给的结构化陈述（见 ToolExecutionOutcome）。
 * ══════════════════════════════════════════════════════════════════════
 */
export function deliveryGaps(
  signals: CompletionSignalFact[],
  artifactFacts: ArtifactCheckFact[],
): IncompleteItem[] {
  const gaps: IncompleteItem[] = [];

  const undeclared = [
    ...new Set(signals.filter((s) => s.kind === "UNDECLARED_FILE_WRITE").map((s) => s.detail)),
  ];
  const latest = new Map(artifactFacts.map((f, i) => [f.logicalId, i]));
  const aliases = new Map<string, string>();
  for (const f of artifactFacts) {
    for (const alias of f.deliveryAliases ?? []) aliases.set(alias, f.logicalId);
  }
  const delivered = (f: ArtifactCheckFact) => f.ok && f.role === "DELIVERABLE";
  const anyDeliverable = Array.from(latest.values()).some((i) => delivered(artifactFacts[i]!));
  if (undeclared.length > 0 && !anyDeliverable) {
    gaps.push({
      what: `写了 ${undeclared.join("、")}，没有一份声明为交付物且通过最终核验`,
      why: "没有可确认的交付版本，请先核实文件来源和完整性（ADR-0019 B1）。",
    });
  }

  // 明确声明过的某个路径必须独立补齐。检查序号在同毫秒及恢复重放时仍有确定顺序。
  const missing = new Map<string, IncompleteItem>();
  for (const s of signals) {
    if (s.kind !== "MISSING_DELIVERY") continue;
    const index = latest.get(aliases.get(s.detail) ?? s.detail);
    if (index !== undefined && delivered(artifactFacts[index]!) &&
        (s.priorChecks === undefined ? artifactFacts[index]!.at > s.at : index >= s.priorChecks)) continue;
    missing.set(s.detail, {
      what: "声明的交付物未核实：" + s.detail,
      why: "声明后没有同路径的有效交付版本。请先核实已有文件，勿为补登记重复执行操作。",
      actionId: s.actionId as IncompleteItem["actionId"],
    });
  }
  return [...gaps, ...missing.values()];
}

function completionGaps(signals: CompletionSignalFact[], artifactFacts: ArtifactCheckFact[]): IncompleteItem[] {
  const gaps = deliveryGaps(signals, artifactFacts);
  /**
   * B2 按发生顺序扫：一次被应答的接管抵消它**之前**所有没人接的请求 ——
   * 模型请人做、没人来、后来又请一次、这次有人做了，那件事最终是做了的。
   * 反过来（先应答、后没人接）则最后那一步仍然没做。
   */
  let pending: CompletionSignalFact[] = [];
  for (const s of signals) {
    if (s.kind === "HUMAN_STEP_NOT_DONE") pending.push(s);
    else if (s.kind === "HUMAN_STEP_DONE") pending = [];
  }
  for (const s of pending) {
    gaps.push({
      what: `请人去做的一步没有发生：${s.detail}`,
      why: `${s.toolName} 没有人接管 —— 没人接，那件事就真的没做（ADR-0008 ／ ADR-0019 B2）`,
      actionId: s.actionId as IncompleteItem["actionId"],
    });
  }

  /**
   * ADR-0019 C（预注册实验过关后采纳）：模型**结构化地**声明「用户明确要求的这一条没满足」。
   *
   * 【定】只降不升；措辞写明来源是「模型自己声明的」—— 事实表记的是「模型声明了 X 未满足」，
   * 这是关于这次 Run 的一句真话，不是 Atlas 核实过「X 未满足」。不读任何自然语言总结。
   */
  for (const s of signals.filter((x) => x.kind === "MODEL_DECLARED_UNMET")) {
    gaps.push({
      what: `模型声明用户的要求没有满足：${s.detail}`,
      why: `${s.note ?? "（未写原因）"} —— 来源是模型自己的结构化声明（${s.toolName}，ADR-0019 C）`,
      actionId: s.actionId as IncompleteItem["actionId"],
    });
  }
  return gaps;
}

/**
 * 把 Artifact 级检查事实拆成三堆：交付成功的、坏掉的交付物、坏掉的其他产物。
 *
 * 【定】按 `role` 分流是这一层的**全部意义**。不分流的话，
 * 「交付物是坏的」会和「某个中间步骤有瑕疵」结算成同一个 kind。
 */
function splitArtifactChecks(facts: ArtifactCheckFact[]): {
  delivered: string[];
  failedDeliverables: IncompleteItem[];
  failedOthers: IncompleteItem[];
} {
  const delivered: string[] = [];
  const failedDeliverables: IncompleteItem[] = [];
  const failedOthers: IncompleteItem[] = [];

  /**
   * ══════════════════════════════════════════════════════════════════════
   * 【定】一个 `logicalId` 的**最后一条**事实，才是这个 Run 对它的交付。
   *
   * 被后续版本取代的产物不是「交付物」，是**中间状态** ——
   * 它甚至可能已经不在盘上了（`artifacts` 表只存 metadata＋hash＋path，
   * 而 path 上躺着的是最新那一版的字节）。
   *
   * ── 实测（Run `run_18c20267c1a1`，2026-09-01）───────────────────────────
   *
   * 上一个 Run 在 workspace 留下了 `images.zip`（6.25MB / 49 个文件），
   * 而 `zip -9 ../images.zip …` 对**已存在的归档是追加**：
   *
   *     v2  6,412,214 B  ← 上次的 49 个 ＋ 这次的 2 个，内容是错的
   *     v3    155,558 B  ← 模型看到 stdout 后 rm 重做，正确
   *
   * 两个版本都 `ok`（v2 **确实**是个结构完好的 zip，检查器没判错），
   * 于是 `deliveredArtifactIds` 同时列着它们 —— Atlas 宣称交付了**两份**
   * 同名产物，而磁盘上只有一份，另一份的 6.4MB 已经不可取回。
   *
   * 这条与紧挨着的另外两条【定】共同构成 §17 的 Deliverable 语义，
   * 三条是同一个形状：**交付集合里不许出现一个「对外宣称、而实际不成立」的东西。**
   *
   * ── 失败方向按「最终 / 被取代」分流，而不是一律降级 ─────────────────────
   *
   *   最终版本坏     → failedDeliverables → `FAILED`（这次交付的东西是坏的）
   *   被取代的版本坏 → failedOthers       → `COMPLETED_WITH_LIMITS`（过程有瑕疵，
   *                                          但最终交付物是好的）
   *
   * 【定】被取代的失败**不许直接丢掉**。丢掉的话，「模型产出过一份坏产物、
   * 后来自己修好了」与「一次就做对了」在结算上完全不可区分 —— 而前者意味着
   * 这条任务链路上有一个真实的坑。失败方向仍然保守：它照样让 Run 拿不到 SUCCESS。
   * ══════════════════════════════════════════════════════════════════════
   */
  const finalIndexOf = new Map<string, number>();
  facts.forEach((f, i) => finalIndexOf.set(f.logicalId, i));

  facts.forEach((f, i) => {
    const isFinal = finalIndexOf.get(f.logicalId) === i;

    if (f.ok) {
      /**
       * 【定】只有 `DELIVERABLE` 进 `deliveredArtifactIds`（二次评审 codex P2-3）。
       *
       * 原实现对任何 `ok` 的产物一律 push，于是一个显式声明为 `INTERMEDIATE`
       * 的中间产物会出现在「交付物」清单里 —— 实测：`verify:artifact` E 段的
       * `notes.txt`（INTERMEDIATE）就在里面。
       *
       * `INTERMEDIATE` 这个词的**全部含义**就是「它不是要交的东西」；
       * 把它列进交付集合，等于让 role 在失败方向上有意义（检查失败时分流）、
       * 在成功方向上没意义 —— 而 §17 的 Deliverable 语义两个方向都要成立。
       *
       * 不再保留没有独立语义的第三种 role；非交付物统一是 `INTERMEDIATE`。
       */
      if (isFinal && f.role === "DELIVERABLE" && !delivered.includes(f.artifactId)) {
        delivered.push(f.artifactId);
      }
      return;
    }

    const item: IncompleteItem = {
      what: isFinal
        ? `产物 ${f.logicalId}（${f.role}）未通过完整性检查`
        : `产物 ${f.logicalId}（${f.role}）的一个**中间版本**未通过完整性检查（后来被新版本取代）`,
      why: f.detail,
    };
    if (isFinal && f.role === "DELIVERABLE") failedDeliverables.push(item);
    else failedOthers.push(item);
  });
  return { delivered, failedDeliverables, failedOthers };
}

/**
 * 必需验证里「没有拿到通过」的那些。
 *
 * ── 为什么不是只筛 FAILED ──────────────────────────────────────
 *
 * V05 §10.4 的示例代码只写了 `status === "FAILED"`。照抄它会漏掉一整类事实：
 * 一个 requiredForSuccess 的操作**根本没跑到验证**（工具失败、被 Policy 拒、
 * 被用户拒、被批内策略跳过、被 cancel），此时表里要么是一条 SKIPPED，
 * 要么什么都没有 —— 两种情况下 failed.length 都是 0，Run 结算成 SUCCESS。
 *
 * 【定】跳过不等于通过。SKIPPED 的语义是「这条必需验证没有得出通过的结论」，
 * 它与 FAILED 一样，都不能支撑 SUCCESS。
 *
 * 「压根没有记录」那一类由 settle-batch 负责补事实：任何声明了
 * requiredForSuccess 却没走到 Verification 的 Action，都会合成一条 FAILED。
 * 两处配合，才让 outcome.kind 与实际执行事实一致（不变量 12）。
 */
function unmetRequired(verifications: VerificationResult[]): IncompleteItem[] {
  return verifications
    .filter((v) => v.required && v.status !== "PASSED")
    .map((v) => ({
      what:
        v.status === "FAILED"
          ? `Action ${v.actionId} 的必需验证未通过`
          : `Action ${v.actionId} 的必需验证未能得出结论`,
      why: v.detail,
      actionId: v.actionId,
    }));
}

type WallOutcomeKind = Extract<RunOutcome["kind"],
  "BUDGET_EXHAUSTED" | "CONTEXT_EXHAUSTED" | "QUOTA_EXHAUSTED" | "CANCELLED" | "FAILED">;

/**
 * 撞墙路径的 outcome。
 *
 * 这些场景下模型没有机会说完成 —— 它们不走上面的循环终止路径，
 * outcome 由墙决定，DETERMINISTIC handoff 负责把「做到哪了」讲清楚。
 */
export function settleWallOutcome(
  kind: WallOutcomeKind,
  input: SettleInput,
): RunOutcome {
  const art = splitArtifactChecks(input.artifactChecks ?? []);
  const { failed, compensated } = unresolvedVerifications(input.verifications);
  const incompleteItems = [
    ...unmetRequired(failed),
    ...art.failedDeliverables,
    ...art.failedOthers,
    // 撞墙的 kind 不受它影响，但 handoff 要把「哪一步没人接、哪些写入没声明」说出来。
    ...completionGaps(input.completionSignals ?? [], input.artifactChecks ?? []),
    ...(input.delegatedGaps ?? []),
    ...input.recoveryItems.map((r) => ({
      what: r.what,
      why: `副作用状态 ${r.sideEffectState}`,
      actionId: r.actionId,
    })),
  ];
  return {
    kind,
    ...(compensated.length ? { compensated } : {}),
    summary: deterministicWallHandoff(kind, input, art.delivered, incompleteItems),
    // 撞墙也可能已经产出了合格的交付物 —— 撞墙的是 Run，不是那份产物。
    // 恒空会让「跑到一半没预算了，但清单已经写好了」在 outcome 上看不出来。
    deliveredArtifactIds: art.delivered,
    recoveryItems: input.recoveryItems,
    incompleteItems,
  };
}

/**
 * 撞墙后不能再为“写一段漂亮总结”调用模型。这里仅把已经存在的事实按固定模板
 * 排列成 handoff：墙的种类、通过的验证、交付物、未完成项与停止前已落盘的摘要。
 */
function deterministicWallHandoff(
  kind: WallOutcomeKind,
  input: SettleInput,
  deliveredArtifactIds: string[],
  incompleteItems: IncompleteItem[],
): string {
  const wall: Record<WallOutcomeKind, string> = {
    BUDGET_EXHAUSTED: "预算硬限制",
    CONTEXT_EXHAUSTED: "上下文硬限制",
    QUOTA_EXHAUSTED: "端点配额耗尽",
    CANCELLED: "取消",
    FAILED: "运行失败",
  };
  const passedActions = input.verifications
    .filter((v) => v.status === "PASSED")
    .map((v) => String(v.actionId));
  const lines = [`本次执行因${wall[kind]}停止。`];
  if (input.summary?.trim()) lines.push(input.summary.trim());
  if (passedActions.length) lines.push(`已通过验证的操作有 ${passedActions.join("、")}。`);
  // 大量调查工具不要求独立验证。把 SKIPPED 混称为“没有操作通过”会让人误以为执行失败。
  const optionalSkipped = input.verifications.filter((v) => !v.required && v.status === "SKIPPED").length;
  if (optionalSkipped) lines.push(`有 ${optionalSkipped} 项操作无需单独验证。`);
  if (deliveredArtifactIds.length) lines.push(`已验证的交付物有 ${deliveredArtifactIds.join("、")}。`);
  if (incompleteItems.length > 0) {
    lines.push(`以下事项待核实或未完成。\n${incompleteItems.map((i) => `- ${i.what}（${i.why}）`).join("\n")}`);
  } else {
    lines.push("未登记到结构化未完成项或未知副作用。");
  }
  lines.push("以上仅为停止时的记录，不能据此证明自然语言目标已全部完成。");
  return lines.join("\n\n");
}

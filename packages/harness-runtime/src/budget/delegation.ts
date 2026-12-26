/** 并发循环只共享用量计数。父轮次、墙钟、失败计数和对话各自独立。 */
import type { RunId } from "../types/ids.js";
import type { BudgetUsage, IncompleteItem, ResumableRunFacts, RunOutcome, RunSpec } from "../types/run.js";
import { settleWallOutcome } from "../verification/settle-outcome.js";
import { budgetVerdicts, type BudgetVerdict } from "./index.js";
import type { BudgetState } from "./policy.js";

const axes = ["modelCalls", "toolCalls", "inputTokens", "billedInputTokens", "outputTokens"] as const;
type Charges = Pick<BudgetUsage, typeof axes[number] | "unconfirmedModelCalls">;

export interface DelegationFacts {
  usage: Charges;
  collected: DelegatedResult[];
}

/** 领取只证明父模型收到回执。失败、受限和截断结果如何补救，须另有父模型的明确说明。 */
export interface DelegatedResult {
  agentId: RunId;
  outcome: RunOutcome["kind"];
  truncated: boolean;
  resolution?: string;
}

export function needsResolution(result: DelegatedResult): boolean {
  return !result.resolution && (result.outcome !== "SUCCESS" || result.truncated);
}

/** 正常回复和本地交接使用同一份领取规则。运行中的上下文另列在途编号，仅传领取记录。 */
export function delegationGaps(
  collected: readonly DelegatedResult[] = [], childIds: readonly RunId[] = [],
): IncompleteItem[] {
  const gaps = collected.filter(needsResolution).map(({ agentId, outcome, truncated }) => ({
    what: `子任务 ${agentId} 已领取，${outcome}${truncated ? "，结论被截断" : ""}`,
    why: "没有记录补救结果或不再需要该项的理由。",
  }));
  for (const id of childIds) {
    if (collected.some((item) => item.agentId === id)) continue;
    gaps.push({ what: `子任务 ${id} 未收取`, why: "父任务收尾时尚未取得该任务的终态回执。" });
  }
  return gaps;
}

/** 失联子任务的上次请求已占额度。保留 invocationId，后续接续才能审计 retryOf。 */
export function interruptedChildFacts(facts: ResumableRunFacts): ResumableRunFacts {
  const attempt = facts.modelAttempt;
  if (!attempt || (attempt.phase !== "DISPATCHED" && attempt.phase !== "STREAMING")) return facts;
  return { ...facts, modelAttempt: { ...attempt, phase: "INTERRUPTED_UNKNOWN_USAGE" } };
}

/** 只在父任务已持有执行权、子任务不在执行时调用。不能为终止孤儿而调用子模型。 */
export function cancelledChildFacts(facts: ResumableRunFacts): ResumableRunFacts {
  const finalOutcome = settleWallOutcome("CANCELLED", {
    ...facts, summary: "父任务已终止这次委派，子任务不会继续执行。",
  });
  return { ...interruptedChildFacts(facts), finalOutcome };
}

export interface DelegationSession {
  pool: DelegationBudget;
  notifications(): string[];
  collected(): DelegatedResult[];
  outstanding(): RunId[];
  /** 先中断并回收所有在途请求，之后才能提交终态或归还数据库租约。可重复调用。 */
  close(mode?: "PAUSE" | "STOP"): Promise<void>;
}

export interface DelegationPort {
  /** 只有持有父段租约的调用方可创建或恢复子任务。 */
  open(input: {
    runId: RunId;
    spec: RunSpec;
    budget: BudgetState;
    initial: ResumableRunFacts;
    resume: boolean;
    signal: AbortSignal;
    pausing: () => boolean;
    steering: () => AbortSignal;
  }): Promise<DelegationSession>;
}

/** 父消息与子结果的领取记录原子提交。恢复时只认这一份记录，不依赖 Trace。 */
export function delegationFacts(session: DelegationSession | undefined, usage: BudgetUsage) {
  const collected = session?.collected() ?? [];
  if (!session || (!session.outstanding().length && !collected.length)) {
    return { budgetUsage: usage };
  }
  const children = session.pool.childUsage();
  return {
    budgetUsage: session.pool.total(usage, children),
    delegation: { usage: children, collected },
  };
}

/** 父落盘用量已经包含上次计入的子开销。先减旧值再补各子最新提交，查看和恢复走同一算法。 */
export function projectFamilyUsage(ownFacts: ResumableRunFacts, children: BudgetUsage[]): BudgetUsage {
  const usage = { ...ownFacts.budgetUsage };
  const prior = ownFacts.delegation?.usage;
  if (prior) {
    for (const key of axes) usage[key] -= prior[key];
    usage.unconfirmedModelCalls = (usage.unconfirmedModelCalls ?? 0) - (prior.unconfirmedModelCalls ?? 0);
  }
  for (const child of children) addCharges(usage, child);
  return usage;
}

function addCharges(usage: Charges, child: Charges) {
  for (const key of axes) usage[key] += child[key];
  if (child.unconfirmedModelCalls) usage.unconfirmedModelCalls = (usage.unconfirmedModelCalls ?? 0) + child.unconfirmedModelCalls;
}

export class DelegationBudget {
  private readonly children = new Map<RunId, Charges>();
  private readonly inFlight = new Set<RunId>();
  private readonly uncertain = new Set<RunId>();
  private readonly waiters = new Set<() => void>();
  private parent: BudgetUsage;
  private activeNow: () => number;

  constructor(
    private readonly root: RunId,
    private readonly budget: BudgetState,
    initial: ResumableRunFacts,
  ) {
    this.parent = projectFamilyUsage(initial, []);
    this.activeNow = () => this.parent.activeWallClockMs;
  }

  /** 由父循环提供扣除人工等待的时钟。等待工具和子模型不能另领一个父执行段。 */
  setActiveClock(clock: () => number): void { this.activeNow = clock; }

  /** 父额度可追加时保留子进度，子自身硬限仍按冻结策略结算。 */
  get pauseOnLimit() { return this.budget.policy.onExhausted === "ASK_USER" && !this.budget.summaryOnly; }

  remainingMs(now: number): number {
    if (this.budget.policy.mode === "UNLIMITED") return Infinity;
    return Math.max(0, Math.min(
      this.budget.budgets.maxActiveWallClockMs - this.activeNow(),
      (this.budget.budgets.maxTotalWallClockMs ?? Infinity) - (Math.max(now, this.budget.totalClockFloorAt) - this.parent.startedAt),
    ));
  }

  ownUsage(): BudgetUsage {
    return { ...this.parent, activeWallClockMs: this.activeNow() };
  }

  childUsage(): Charges {
    const sum: Charges = { modelCalls: 0, toolCalls: 0, inputTokens: 0, billedInputTokens: 0, outputTokens: 0 };
    for (const child of this.children.values()) addCharges(sum, child);
    return sum;
  }

  total(parent: BudgetUsage, children = this.childUsage()): BudgetUsage {
    const usage = { ...parent };
    addCharges(usage, children);
    return usage;
  }

  record(runId: RunId, usage: BudgetUsage): void {
    if (runId === this.root) this.parent = usage;
    else this.children.set(runId, usage);
    this.uncertain.delete(runId);
    this.release(runId);
  }

  /** 先替换为已落账用量，再唤醒等待者。派发登记和回读都失败时不能假定有余额。 */
  release(runId: RunId, uncertain = false): void {
    if (!this.inFlight.delete(runId)) return;
    if (uncertain) this.uncertain.add(runId);
    for (const wake of this.waiters) wake();
  }

  /** 与返回 WAIT 的 reserve 同步衔接。任意一笔预占结算后重新竞争，不等待整次模型响应。 */
  waitForRelease(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        this.waiters.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      if (signal.aborted || !this.inFlight.size) return wake();
      this.waiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  /** 同步检查并预占调用次数。Token 在供应商返回用量后才可知，已发出的请求无法预扣。 */
  reserve(runId: RunId, now: number): Extract<BudgetVerdict, { kind: "HARD" }>[] | "WAIT" {
    if (this.uncertain.size) throw new Error("模型派发登记未确认，需恢复父任务后重新核对用量。");
    if (this.budget.policy.mode === "UNLIMITED") return [];
    // 即使尚未派生子任务，编帧也可能已消耗掉剩余墙钟。
    const usage = this.total(this.parent);
    usage.activeWallClockMs = this.activeNow();
    const hits = budgetVerdicts({
      usage, consecutiveFailures: 0, now: Math.max(now, this.budget.totalClockFloorAt), budgets: this.budget.budgets,
    }).filter((v) => v.kind === "HARD").filter((v) => v.axis !== "turns");
    if (hits.length) return hits;
    // 预占还可能撤销，不能以它为由关闭执行段或写入预算检查点。
    if (usage.modelCalls + this.inFlight.size >= (this.budget.budgets.maxModelCalls ?? Infinity)) return "WAIT";
    this.inFlight.add(runId);
    return [];
  }
}

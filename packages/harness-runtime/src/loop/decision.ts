import type { BudgetUsage, GoalCheckpoint, RunBudgets } from "../types/run.js";

/** 只接受运行时的计数和句柄。模型的工作笔记属于另一种来源，不能混入本段。 */
interface DecisionState {
  usage: BudgetUsage;
  budgets?: RunBudgets;
  steps?: GoalCheckpoint["steps"];
  jobs: { id: string; status: string }[];
  agents: number;
  failed: number;
  recovery: number;
  deliveryGap: boolean;
  outsideReads?: boolean;
  checked: number;
}

/** 预算的数字不参与变化判断，每轮变动的计量不能让提醒每轮重发。 */
export class DecisionNotices {
  private last = "|";
  private lastTurn = -1;

  constructor(private resumed: boolean) {}

  snapshot(s: DecisionState, changedByUser: boolean, reviewed: boolean) {
    const turn = s.usage.turns;
    const counts = [
      s.steps && `计划自报完成 ${s.steps.filter((item) => item.status === "completed").length}/${s.steps.length}`,
      s.checked && `已登记产物检查 ${s.checked} 次`,
      s.deliveryGap && "仍有交付缺口",
      s.recovery && `待核实副作用 ${s.recovery} 项，先核对勿重放`,
      s.failed && `失败保护已计入 ${s.failed} 批`,
    ].filter(Boolean).join("，");
    const pending = [
      s.jobs.length && "待收作业 " + s.jobs.map(({ id, status }) => id + "=" + status).join("、"),
      s.agents && `待收子任务 ${s.agents} 个`,
    ].filter(Boolean).join("，");
    // 编号只随派生回执、终态通知和换段清单发送。不要把在途状态当成重复的终态通知。
    const key = counts + "|" + pending;
    const changed = this.last !== key;
    this.last = key;
    const reset = this.resumed || changedByUser;
    const emit = s.outsideReads || changed || reset || reviewed || (turn > 0 && turn % 12 === 0 && this.lastTurn !== turn);
    const b = s.budgets;
    const remain = (limit: number | undefined, used: number) => limit === undefined ? "不限" : Math.max(0, limit - used);
    const limits = b ? `剩余轮次 ${remain(b.maxTurns, turn)}，模型调用 ${remain(b.maxModelCalls, s.usage.modelCalls)}，` +
      `工具调用 ${remain(b.maxToolCalls, s.usage.toolCalls)}` : "累计预算不限";
    const reason = reset ? (this.resumed ? "本段已恢复，旧作业句柄失效。" : "已收到新要求。") +
      "请按最新要求重新核实，勿重复写入。若需目标验收，须取得新工作回执。" : "";
    this.resumed = false;
    if (emit) this.lastTurn = turn;
    const brief = `[运行状态 · 第 ${turn} 轮后] ${reason}${limits}。` + (counts ? counts + "。" : "");
    return {
      brief: counts || pending || turn >= 12 ? brief : undefined,
      notice: emit ? brief + (pending || "无待收作业或子任务") + "。" +
        (s.outsideReads ? "已连续六批只读工作区外路径。请核对用户给出的范围，无关时停止外查并回到当前任务。" : "") : undefined,
    };
  }
}

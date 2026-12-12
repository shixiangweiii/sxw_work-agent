import { useState } from "react";
import { Check, ChevronDown, ChevronRight, Gauge, Infinity as InfinityIcon, SlidersHorizontal, TriangleAlert } from "lucide-react";
import type { UiBudgetMode, UiExecutionPreferences, UiServiceInfo } from "../../web-api.js";
import { Foot, Menu, Modal } from "./controls.js";
import { errorText } from "./api.js";
import "./budget-controls.css";

type Limits = Record<string, number>;
export interface BudgetChoice {
  mode?: UiBudgetMode;
  limits?: Limits;
  guardFailures?: boolean;
}

export const axisNames: Record<string, string> = {
  turns: "执行轮次", activeWallClockMs: "执行时间", totalWallClockMs: "总耗时（含停机）",
  modelCalls: "模型调用", toolCalls: "工具调用", billedInputTokens: "计费输入 Token",
  outputTokens: "累计输出 Token", consecutiveFailures: "连续失败",
};
const sources = { BUILTIN: "内置", GLOBAL: "全局设置", STARTUP: "启动参数" };

// 在提交时才换算。输入过程中把 0.5 秒取整、或把 1.5 轮静默改为 2 轮都可能改变实际开销。
function readLimits(form: FormData, service: UiServiceInfo) {
  const limits: Limits = {};
  for (const { axis, unit } of service.budgetDefaults) {
    const raw = form.get(axis);
    if (!raw) continue;
    const factor = unit === "ms" ? 1000 : 1;
    const value = Number(raw);
    const converted = Math.round(value * factor);
    if (converted <= 0 || !Number.isSafeInteger(converted) || converted / factor !== value) {
      throw new Error((axisNames[axis] || axis) + (factor === 1 ? "需要填写正整数。" : "需要大于零，精确到毫秒。"));
    }
    limits[axis] = converted;
  }
  return limits;
}

function LimitFields({ service, limits, global = false }: {
  service: UiServiceInfo;
  limits: Limits;
  global?: boolean;
}) {
  return <div className="limit-fields">
    {service.budgetDefaults.map(({ axis, limit, builtinLimit, unit, source }) => {
      const factor = unit === "ms" ? 1000 : 1;
      const initial = limits[axis];
      const fallback = global ? builtinLimit : limit;
      const display = (n?: number) => n === undefined ? "未设上限" : String(n / factor);
      return <label key={axis}>
        <span>{axisNames[axis] || axis}{unit === "ms" ? "（秒）" : ""}</span>
        <input type="number" name={axis} min={1 / factor} step={1 / factor}
          data-testid={(global ? "global-" : "run-") + axis}
          defaultValue={initial === undefined ? "" : display(initial)} placeholder={display(fallback)} />
        <small>{global && source !== "STARTUP" ? "内置 " + display(builtinLimit)
          : sources[source] + " " + display(limit) + (global ? " 优先" : "")}</small>
      </label>;
    })}
  </div>;
}

export function readExecution(form: FormData, service: UiServiceInfo): UiExecutionPreferences {
  const softLimitRatio = Number(form.get("softLimitPercent")) / 100;
  if (!(softLimitRatio > 0 && softLimitRatio < 1)) throw new Error("预警阈值必须大于 0% 且小于 100%。");
  return {
    defaultMode: form.get("defaultMode") as UiBudgetMode,
    onExhausted: form.get("onExhausted") as UiExecutionPreferences["onExhausted"],
    softLimitRatio,
    defaultExtraTurns: Number(form.get("defaultExtraTurns")),
    guardFailures: form.has("guardFailures"),
    budgetOverrides: readLimits(form, service),
  };
}

export function ExecutionSettings({ service, execution }: {
  service: UiServiceInfo;
  execution: UiExecutionPreferences;
}) {
  const [mode, setMode] = useState(execution.defaultMode);
  const [reset, setReset] = useState(0);
  return <details className="execution-settings">
    <summary data-testid="execution-settings"><ChevronRight />全局执行预算</summary>
    <div className="execution-settings-body">
      <p className="budget-caption">适用于所有项目之后的新执行，已有执行保留原设置。单次设置优先于启动参数，启动参数优先于全局设置。</p>
      <div className="execution-pair">
        <label>默认模式
          <select name="defaultMode" data-testid="global-mode" value={mode} onChange={(e) => setMode(e.target.value as UiBudgetMode)}>
            <option value="STANDARD">标准预算</option>
            <option value="UNLIMITED">长任务（不限预算）</option>
          </select>
        </label>
        <label>标准预算用尽时
          <select name="onExhausted" data-testid="global-exhausted" defaultValue={execution.onExhausted}>
            <option value="ASK_USER">暂停并询问我</option>
            <option value="STOP">结束执行</option>
          </select>
        </label>
        <label>预警阈值（%）
          <input name="softLimitPercent" type="number" required min="0" max="100" step="any"
            data-testid="global-soft" defaultValue={Number((execution.softLimitRatio * 100).toPrecision(12))} />
        </label>
        <label>建议追加轮次
          <input name="defaultExtraTurns" type="number" required min="1" step="1"
            data-testid="global-extra" defaultValue={execution.defaultExtraTurns} />
        </label>
      </div>
      {service.budgetModeSource === "STARTUP" && <span className="dlg-warning">
        启动参数已指定{service.budgetMode === "UNLIMITED" ? "长任务" : "标准"}模式，本次服务将优先使用该模式。
      </span>}
      {service.onBudgetExhausted !== execution.onExhausted && <p className="dlg-warning">
        当前启动参数指定标准预算用尽时{service.onBudgetExhausted === "STOP" ? "结束执行" : "暂停并询问"}。
      </p>}
      {service.longGuardFailures !== execution.guardFailures && <p className="dlg-warning">
        当前启动参数指定长任务{service.longGuardFailures ? "保留" : "关闭"}连续失败保护。
      </p>}
      {mode === "UNLIMITED" && <p className="dlg-warning">长任务会持续消耗模型额度，不限制轮次、时长、调用次数和 Token。</p>}
      <label className="failure-toggle">
        <input type="checkbox" name="guardFailures" data-testid="global-guard" defaultChecked={execution.guardFailures} />
        长任务保留连续失败保护
      </label>
      <div className="execution-subhead">
        <strong>标准预算上限</strong>
        <button className="text-button" type="button" onClick={() => setReset((n) => n + 1)}>恢复内置上限</button>
      </div>
      <LimitFields key={reset} global limits={reset ? {} : execution.budgetOverrides} service={service} />
      <p className="budget-caption">留空继承内置值。总耗时包括等待和停机时间，默认未设上限。连续失败保护达到阈值时停止。</p>
    </div>
  </details>;
}

export function BudgetForm({ service, limits, save, close }: {
  service: UiServiceInfo; limits?: Limits; save: (choice: BudgetChoice) => void; close: () => void;
}) {
  const [reset, setReset] = useState(0);
  const [error, setError] = useState("");
  return <Modal title="本次执行预算" close={close} wide>
    <form onSubmit={(e) => {
      e.preventDefault();
      try {
        const overrides = readLimits(new FormData(e.currentTarget), service);
        save({ mode: "STANDARD", limits: overrides });
        close();
      } catch (err) {
        setError(errorText(err));
      }
    }}>
      <div className="dlg-body">
        <p className="budget-caption">仅下一次发送使用标准预算，留空沿用下方生效值。已暂停的执行请在原对话中追加预算。</p>
        <LimitFields key={reset} service={service} limits={reset ? {} : limits ?? {}} />
        <div><button type="button" className="text-button" onClick={() => setReset((n) => n + 1)}>清除本次覆盖</button></div>
        {error && <p className="dlg-error" role="alert">{error}</p>}
      </div>
      <Foot close={close} submit="应用" testId="budget-apply" />
    </form>
  </Modal>;
}

export function BudgetMenu({ service, choice, setChoice, customize, busy }: {
  service: UiServiceInfo;
  choice: BudgetChoice;
  setChoice: (value: BudgetChoice) => void;
  customize: () => void;
  busy: boolean;
}) {
  const long = (choice.mode ?? service.budgetMode) === "UNLIMITED";
  const custom = !!choice.limits && Object.keys(choice.limits).length > 0;
  const Icon = long ? InfinityIcon : custom ? SlidersHorizontal : Gauge;
  const title = long ? "长任务" : custom ? "自定义" : "标准";
  const turns = service.budgetDefaults.find((a) => a.axis === "turns");
  return <Menu label="执行预算" testId="budget-menu" above align="left"
    trigger={<><Icon /><span>{title}</span><ChevronDown className="tiny" /></>}
    className={"tool budget-mode" + (long ? " amber" : custom ? " tinted" : "")} disabled={busy}>
    <div className="menu-caption">仅下一次发送 · 默认{service.budgetMode === "STANDARD" ? "标准" : "长任务"}（{sources[service.budgetModeSource]}）</div>
    <button data-testid="budget-standard" onClick={() => setChoice({ mode: "STANDARD" })}>
      <Gauge /><span>标准预算<small>{turns?.limit} 轮，触顶时{service.onBudgetExhausted === "ASK_USER" ? "询问我" : "结束执行"}</small></span>
      {!long && !custom && <Check className="checkmark" />}
    </button>
    <button data-testid="budget-long" onClick={() => setChoice({ mode: "UNLIMITED" })}>
      <InfinityIcon /><span>长任务<small>不限轮次、时长、调用次数和 Token</small></span>
      {long && <Check className="checkmark" />}
    </button>
    <button data-testid="budget-custom" onClick={customize}>
      <SlidersHorizontal /><span>自定义预算<small>在标准预算基础上逐项更改上限</small></span>
      {custom && <Check className="checkmark" />}
    </button>
  </Menu>;
}

export function LongWarning({ guard, setGuard }: { guard: boolean; setGuard: (guard: boolean) => void }) {
  return <div className="long-warning" data-testid="long-warning">
    <TriangleAlert size={16} />
    <div>
      <strong>长任务不设资源上限</strong>
      <p>持续执行可能产生较高费用。仍遵循审批和沙箱设置，可以随时停止。</p>
      <label className="failure-toggle">
        <input type="checkbox" data-testid="run-guard" checked={guard} onChange={(e) => setGuard(e.target.checked)} />
        保留连续失败保护
      </label>
      {!guard && <p className="red">连续失败也不会触发此保护，请留意用量。</p>}
    </div>
  </div>;
}

import { createElement, memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Check, ChevronRight, CircleAlert, CircleCheck, CircleDashed, Copy,
  PanelRightOpen, ScanSearch, Target, Wrench, X,
} from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { skillCommand } from "../../skill-commands.js";
import type { UiBudgetAxis, UiBudgetDecision, UiGoal, UiPending, UiRunDetail, UiSubagent, UiToolActivity, UiTranscriptEntry } from "../../web-api.js";
import { PendingAction, RecoveryAction, RecoveryHistory, toolTitle, type ResumeService, type RunAction } from "./RunActions.js";
import { LiveExecution } from "./LiveExecution.js";
import { Artifacts } from "./RunArtifacts.js";
import { axisNames } from "./BudgetControls.js";
import { runPath } from "./api.js";
import "./run-view.css";

interface RunProps {
  detail: UiRunDetail;
  service: ResumeService;
  pending: UiPending[];
  stream: string;
  act: RunAction;
  inspect: (runId: string) => void;
  openDetails: (runId: string) => void;
  history?: boolean;
  expand: (runId: string) => void;
  expanding: boolean;
  developerMode?: boolean;
}

// 不接受模型提供的 HTML、图片请求和本地 URL。命令、审批和工具内容始终作为纯文本展示。
const Answer = memo(function Answer({ text }: { text: string }) {
  return <div className="rv-markdown">
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} rel="noreferrer noopener" target="_blank">{children}</a>
        : <>{children}</>,
      img: ({ alt }) => <>{alt}</>,
      table: ({ children }) => <div className="rv-table"><table>{children}</table></div>,
    }}>{text}</Markdown>
  </div>;
});

function CopyText({ text }: { text: string }) {
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), 1800);
    return () => clearTimeout(timer);
  }, [message]);
  return <button className="rv-icon" title={message || "复制回复"} aria-label={message || "复制回复"}
    onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setMessage("已复制");
      } catch {
        setMessage("复制失败");
      }
    }}>
    {message === "已复制" ? <Check size={15} /> : <Copy size={15} />}
    {message && <span role="status">{message}</span>}
  </button>;
}

const decisions: Record<string, string> = {
  HUMAN: "你本人", AUTO: "自动批准", AUTO_GRANT: "默认策略放行", UNDECLARED: "来源未声明",
};

function Tool({ tool }: { tool: UiToolActivity }) {
  const [open, setOpen] = useState(false);
  return <details className="rv-tool" onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>
      <ChevronRight className="rv-caret" size={14} />
      <span>{tool.toolName}</span>
      <span className={tool.resultIsError || tool.rejected ? "rv-danger" : "rv-muted"}>
        {tool.rejected ? "已拒绝" : tool.status === "YIELDED" ? "已让出 · 当时仍在执行" : tool.status}
      </span>
      {tool.durationMs !== undefined && <span className="rv-muted">{tool.durationMs} ms</span>}
    </summary>
    {open && <div>
      <p>{tool.effect} · {tool.toolCallId} {tool.sideEffectState}</p>
      {tool.rejected && <p className="rv-danger">{tool.rejected.stage} · {tool.rejected.reason}</p>}
      {tool.riskFacts?.length ? <p>{tool.riskFacts.join("、")}</p> : null}
      {tool.dataMovement && <p className="rv-warning">数据外发至 {tool.dataMovement.destination} · {tool.dataMovement.scope}</p>}
      {tool.resumeBranch && <p>恢复 · {tool.resumeBranch.branch} · {tool.resumeBranch.hasPreFingerprint ? "有" : "无"}执行前指纹</p>}
      {tool.progress.map((message, i) => <p key={i}>{message}</p>)}
      {tool.inputHidden && <p className="rv-muted">{tool.inputHidden}</p>}
      {tool.input !== undefined && <pre>{JSON.stringify(tool.input, null, 2)}</pre>}
      {tool.result !== undefined && <pre className={tool.resultIsError ? "rv-danger" : ""}>{tool.result}</pre>}
      {tool.jobCloseout && <>
        <p>段结束时收回 · 模型未收取 · {tool.jobCloseout.outcome}</p>
        <pre>{tool.jobCloseout.preview}</pre>
      </>}
      {tool.externalized && <p>完整结果已外置 · {tool.externalized.ref} · {tool.externalized.sizeBytes} 字节</p>}
      {tool.verification && <p>验证 · {tool.verification.status} {tool.verification.detail}</p>}
    </div>}
  </details>;
}

function Step({ entry }: { entry: UiTranscriptEntry }) {
  switch (entry.kind) {
    case "TOOL_ACTIVITY": return <Tool tool={entry} />;
    case "APPROVAL": return <p>
      {entry.approved === undefined ? "已请求审批" : entry.approved ? "已批准" : "已拒绝"}
      {entry.decidedBy && " · " + (decisions[entry.decidedBy] || entry.decidedBy)}
      {" · "}{entry.effect} · {entry.reason} {entry.decisionReason}
    </p>;
    case "INTERACTION": return <p>
      {entry.toolName} · {entry.detail} {entry.answered ? "已应答，仍需核实" : entry.answered === false ? "未应答" : ""}
    </p>;
    case "ARTIFACT": return <p>
      {entry.logicalId} v{entry.version} · {!entry.verified ? "未验证" : !entry.verified.checksRun.length
        ? "无适用检查器" : entry.verified.ok ? "验证通过" : "验证未通过"} {entry.verified?.detail}
    </p>;
    case "SYSTEM_NOTICE": return <p className={entry.severity === "ERROR" ? "rv-danger" : entry.severity === "WARN" ? "rv-warning" : ""}>
      {entry.text}
    </p>;
    case "USER_MESSAGE": return <p>系统提示 · {entry.text}</p>;
    case "ASSISTANT_MESSAGE": return <p>模型推理 · {entry.reasoningChars} 字</p>;
  }
}

function Steps({ entries }: { entries: UiTranscriptEntry[] }) {
  const [open, setOpen] = useState(false);
  const tools = entries.filter((entry) => entry.kind === "TOOL_ACTIVITY");
  const destinations = new Set(tools.flatMap((entry) => entry.dataMovement ? [entry.dataMovement.destination] : []));
  // 正常的写入也带着风险事实。保留可展开的原文，仅在出现实际问题时提示。
  const warning = entries.some((entry) => entry.kind === "SYSTEM_NOTICE" && entry.severity !== "INFO" &&
    (!tools.length || !entry.eventType.startsWith("Budget")) ||
    entry.kind === "APPROVAL" && entry.approved === false ||
    entry.kind === "TOOL_ACTIVITY" && (entry.rejected || entry.resultIsError || entry.status === "FAILED" ||
      entry.verification?.status === "FAILED" || entry.approval?.approved === false));
  const labels = Array.from(new Set(tools.map((tool) => toolTitle(tool.toolName))));
  const text = labels.length === 0 ? "执行过程" : labels.length === 1
    ? labels[0] + (tools.length > 1 ? " · " + tools.length + " 次" : "")
    : labels.slice(0, 2).join("、") + (labels.length > 2 ? "等" : "") + " · " + tools.length + " 次操作";
  return <details className="rv-steps" onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>
      {warning ? <CircleAlert size={14} className="rv-warning" /> : <Wrench size={14} />}
      <span>{text}</span>
      {destinations.size > 0 && <span>数据外发至 {Array.from(destinations).join("、")}</span>}
      <ChevronRight className="rv-caret" size={14} />
    </summary>
    {open && <div className="rv-step-list">
      {entries.map((entry) => <div key={entry.id} title={entry.source.track + " #" + entry.source.sequence}>
        <Step entry={entry} />
      </div>)}
    </div>}
  </details>;
}

function Messages({ detail, expand, expanding }: Pick<RunProps, "detail" | "expand" | "expanding">) {
  // 显示最近一帧实际包含的技能，不能从当前安装目录或历史工具调用推测。
  const active = detail.turns.findLast((turn) => turn.frame)?.frame?.skills?.active;
  // 服务提供的任务正文独立于模型继承的历史。系统提示与工具结果不能画成用户消息。
  const messages: ReactNode[] = [
    <div key="task" className="rv-user">{detail.task}</div>,
    !!detail.earlierTurns && <button key="earlier" data-testid="run-more-steps" className="secondary rv-expand"
      disabled={expanding} onClick={() => expand(detail.runId)}>{expanding ? "正在读取…" : "加载更早步骤 · 还有 " + detail.earlierTurns + " 轮"}</button>,
    <div key="atlas" className="rv-brand"><img src="/atlas.svg" alt="" width="18" height="18" />Atlas</div>,
    !!active?.length && <div key="skills" className="rv-muted">
      已激活技能 · {active.map(({ name, digest, source }) =>
        <span key={name} title={digest}>{skillCommand(name)}（{source === "user" ? "你指定" : "模型选择"}）</span>)}
    </div>,
  ];
  let steps: UiTranscriptEntry[] = [];
  let lastReply = "";
  function flush() {
    if (!steps.length) return;
    messages.push(<Steps key={steps[0]!.id} entries={steps} />);
    steps = [];
  }
  for (const entry of detail.timeline) {
    if (entry.kind === "SYSTEM_NOTICE" && ["RunStarted", "LoopTerminated"].includes(entry.eventType)) continue;
    if (entry.kind === "USER_MESSAGE" && entry.origin === "TASK") continue;
    // 被拦下的收尾也保留在对话里，紧接原文展示原因，避免把片段看成验收结果。
    if (entry.kind === "SYSTEM_NOTICE" && (entry.eventType === "ContextPressure" ||
        entry.eventType === "LoopContinued")) {
      flush();
      messages.push(<p className={entry.severity === "INFO" ? "rv-muted" : "rv-warning"} role="status" key={entry.id}>{entry.text}</p>);
    } else if (entry.kind === "USER_MESSAGE" && entry.origin === "INTERJECTION") {
      flush();
      messages.push(<div className="rv-user" key={entry.id}>{entry.text}</div>);
    } else if (entry.kind === "ASSISTANT_MESSAGE" && entry.text.trim()) {
      flush();
      lastReply = entry.text.trim();
      messages.push(<div className="rv-answer" key={entry.id}><Answer text={entry.text} /></div>);
    } else {
      steps.push(entry);
    }
  }
  flush();
  // 有阶段性回复的任务仍可能因触顶停止。保留交接，正常收尾的同一份正文只画一次。
  const summary = detail.outcome?.summary?.trim();
  if (summary && summary !== lastReply) {
    messages.push(<div className="rv-answer" key="summary"><Answer text={summary} /></div>);
  }
  return messages;
}

const results: Record<string, string> = {
  SUCCESS: "已完成", COMPLETED_WITH_LIMITS: "仍有事项待确认", USER_REJECTED: "部分操作已拒绝",
  BUDGET_EXHAUSTED: "已因预算或资源保护停止", CONTEXT_EXHAUSTED: "因上下文限制停止", QUOTA_EXHAUSTED: "模型配额已用尽",
  CANCELLED: "已取消", FAILED: "执行失败",
};
const statuses: Record<string, string> = {
  PAUSED: "已暂停 · 等待接续",
  COMPLETED: "已结束", RUNNING: "运行中", WAITING_FOR_APPROVAL: "等待审批",
  WAITING_FOR_INTERACTION: "等待回复", RECOVERY_REQUIRED: "待核实", BUDGET_REQUIRED: "待追加预算",
};

function resultText(detail: UiRunDetail | UiSubagent) {
  const kind = detail.outcome?.kind ?? detail.status;
  if (!detail.liveInThisProcess && kind === "RUNNING") return "当前服务未执行";
  return results[kind] || statuses[kind] || kind;
}

const goalLabels = { ACTIVE: "进行中", BLOCKED: "受阻", PAUSED: "已暂停", COMPLETE: "已达成", UNMET: "未达成" };
const stepLabels = { pending: "待处理", in_progress: "进行中", blocked: "受阻", completed: "已完成" };

function GoalCard({ goal }: { goal: UiGoal }) {
  const { steps = [], status } = goal;
  const current = steps.find((item) => item.status === "in_progress");
  const completed = steps.filter((item) => item.status === "completed").length;
  return <section className="rv-goal" data-testid="run-goal" data-status={status} aria-label="目标进度">
    <div className="rv-goal-head">
      <strong><Target size={16} />目标 · {goalLabels[status]}</strong>
      <span>自动续跑 {goal.continuations} 次</span>
    </div>
    <p className="rv-goal-objective" dir="auto">{goal.objective}</p>
    {goal.reason && <p>检查说明　<bdi>{goal.reason}</bdi></p>}
    {goal.evidence && <p>模型提供的证据　<bdi>{goal.evidence}</bdi></p>}
    {goal.sources && <details className="rv-goal-sources">
      <summary><ChevronRight className="rv-caret" size={14} />引用的工作回执 · {goal.sources.length} 项</summary>
      <ol>{goal.sources.map((row, index) => <li key={index}>
        <bdi>{steps[index]?.step ?? "目标"}</bdi>
        <span>{row.map(({ ref, tool }) => ref + " " + tool).join("、")}</span>
      </li>)}</ol>
    </details>}
    {steps.length > 0 && <details>
      <summary>
        <ChevronRight className="rv-caret" size={14} />
        <span>模型计划 · {completed}/{steps.length}</span>
        {current && <bdi className="ellipsis">{current.step}</bdi>}
      </summary>
      <ol>
        {steps.map((item, i) => <li key={i} data-state={item.status}>
          <span>{stepLabels[item.status]}</span><bdi>{item.step}</bdi>
        </li>)}
      </ol>
    </details>}
  </section>;
}

function Subagents({ detail, inspect }: Pick<RunProps, "detail" | "inspect">) {
  if (!detail.subagents?.length) return null;
  return <section className="rv-subagents" aria-label="子 Agent">
    <h3>子 Agent · {detail.subagents.length}　模型调用和 Token 计入父任务</h3>
    {detail.subagents.map((child) =>
      <button key={child.runId} onClick={() => inspect(child.runId)} title={"查看独立执行记录 · " + child.runId}>
        <span>
          <strong>{resultText(child)}</strong> · {child.taskPreview}
          <small>{child.receipt
            ? ["已领取", child.receipt.truncated && "结论被截断", child.receipt.needsResolution && "仍待处理",
              child.receipt.resolution && "父任务记录　" + child.receipt.resolution].filter(Boolean).join(" · ")
            : child.status === "PAUSED" ? "父任务可按原编号接续" : !child.liveInThisProcess && "尚未领取结果"}</small>
          <small>模型 {child.usage.modelCalls} 次 · 计费输入 {child.usage.billedInputTokens.toLocaleString()} / 输出 {child.usage.outputTokens.toLocaleString()} Token</small>
        </span>
        <ChevronRight size={15} />
      </button>)}
  </section>;
}

interface BudgetElement extends HTMLElement {
  configure(detail: UiRunDetail, send?: (body: UiBudgetDecision) => Promise<void>, service?: ResumeService): void;
}

// 两个入口使用同一份原生检查点表单。每次重绘更新提交闭包，避免沿用过时的审批档位。
function BudgetPanel({ detail, act, service }: { detail: UiRunDetail; act?: RunAction; service?: ResumeService }) {
  const panel = useRef<BudgetElement>(null);
  useLayoutEffect(() => {
    panel.current?.configure(detail, act && ((body) => act(runPath(detail.runId) + "/budget", body)), service);
  }, [detail, act, service]);
  return createElement(act ? "atlas-budget-checkpoint" : "atlas-budget-history", { ref: panel });
}

export const RunView = memo(function RunView({ detail, service, pending, stream, act, inspect, openDetails, history = false, developerMode, expand, expanding }: RunProps) {
  const { runId, spec, outcome } = detail;
  const usage = detail.snapshot.budgetUsage;
  const waiting = history ? [] : pending.filter((entry) => entry.runId === runId);
  const last = detail.timeline.findLast((entry) => entry.kind === "ASSISTANT_MESSAGE" && entry.text.trim());
  const note = outcome?.summary || (last?.kind === "ASSISTANT_MESSAGE" ? last.text : undefined);
  const reply = note && detail.goal && detail.goal.status !== "COMPLETE"
    ? [`目标 · ${goalLabels[detail.goal.status]}`, detail.goal.reason, "模型当时的说明（未经目标验收）", note]
      .filter(Boolean).join("\n")
    : note;
  const live = !history && detail.liveInThisProcess;
  const caution = outcome && !["SUCCESS", "CANCELLED"].includes(outcome.kind);
  return <article className="rv-run" data-run-id={runId}>
    <Messages detail={detail} expand={expand} expanding={expanding} />
    {live && stream && <div className="rv-answer rv-stream" style={{ whiteSpace: "pre-wrap" }}>{stream}</div>}
    {detail.goal && <GoalCard goal={detail.goal} />}
    {live && <LiveExecution detail={detail} act={act} waiting={waiting.length > 0} streaming={!!stream} />}
    {detail.traceWarning && <p className="rv-warning" role="status">{detail.traceWarning}</p>}
    {detail.serviceError && <p className="rv-danger rv-error" role="alert">{detail.serviceError}</p>}
    {waiting.map((item) => <PendingAction key={item.pendingId} item={item} privilege={spec.executionPrivilege} act={act} />)}
    {outcome && (outcome.incompleteItems.length > 0 || outcome.recoveryItems.length > 0) &&
      <div className="rv-warning rv-issues">
        {outcome.incompleteItems.map((item, i) => <p key={"incomplete" + i}>{item.what} · {item.why}</p>)}
        {outcome.recoveryItems.map((item, i) => <p key={"unknown" + i}>待核实 · {item.what} · {item.sideEffectState}</p>)}
      </div>}
    <Subagents detail={detail} inspect={inspect} />
    <Artifacts detail={detail} />
    {!!outcome?.compensated?.length && <p className="rv-muted">已核验补做 {outcome.compensated.length} 项，保留原未启动记录。</p>}
    {!live && !!usage.unconfirmedModelCalls &&
      <p className="rv-warning">{usage.unconfirmedModelCalls} 次模型请求的用量未确认，已计入调用次数。</p>}
    {detail.budget.policy.mode === "UNLIMITED" && <div className="rv-long" data-testid="long-meter">
      <strong>长任务 · 不设资源上限</strong>
      <span>{usage.turns} 轮 · 模型 {usage.modelCalls} 次 · 工具 {usage.toolCalls} 次 · 已计入预算 {(usage.activeWallClockMs / 1000).toFixed(1)} 秒</span>
      <span>计费输入 {usage.billedInputTokens.toLocaleString()} / 输出 {usage.outputTokens.toLocaleString()} Token</span>
      <span>{detail.budget.policy.guardFailures ? "已保留连续失败保护" : "已关闭连续失败保护"}</span>
    </div>}
    {detail.status === "BUDGET_REQUIRED" && detail.budget.checkpoint &&
      (history ? <p className="rv-warning">已保存进度，当前任务结束后可处理预算。</p> : <BudgetPanel detail={detail} act={act} service={service} />)}
    <RecoveryHistory detail={detail} />
    {!history && !waiting.length && <RecoveryAction key={detail.recovery.checkpointId ?? runId} detail={detail} act={act} service={service} />}
    <footer className="rv-tools">
      {!live && reply && <CopyText text={reply} />}
      <button title="查看执行详情" aria-label="查看执行详情" onClick={() => openDetails(runId)}>
        {outcome?.kind === "SUCCESS" ? <CircleCheck size={14} />
          : caution || detail.status === "FAILED" ? <CircleAlert size={14} className="rv-warning" />
          : <CircleDashed size={14} />}
        <span className={caution || detail.status === "FAILED" ? "rv-warning" : ""}>{resultText(detail)}</span>
        <PanelRightOpen size={13} />
      </button>
      {(detail.serviceError || caution) && <button onClick={() => inspect(runId)}>检查执行记录</button>}
    </footer>
    {developerMode && <div className="rv-debug">
      <button onClick={() => inspect(runId)} title="在检查器中打开"><ScanSearch size={14} /> {runId}</button>
      <span>{spec.modelId} · {usage.modelCalls} 次调用 · 工具 {usage.toolCalls} 次</span>
      <span>Token 计费输入 {usage.billedInputTokens.toLocaleString()} / 输出 {usage.outputTokens.toLocaleString()}</span>
    </div>}
  </article>;
});

function Budget({ item, detail }: { item: UiBudgetAxis; detail: UiRunDetail }) {
  const original = detail.budget.originalAxes.find((a) => a.axis === item.axis);
  const { limit, used, unit, axis } = item;
  const fmt = (n: number) => unit === "ms" ? (n / 1000).toLocaleString() + " 秒" : n.toLocaleString();
  const ratio = limit ? used / limit : 0;
  const label = axisNames[axis] || axis;
  return <div className="rv-budget">
    <div><span>{label}</span><span>{fmt(used)} / {limit === undefined ? "未设上限" : fmt(limit)}</span></div>
    {limit !== undefined && <progress aria-label={label} value={Math.min(1, ratio)} max={1}
      className={ratio >= 1 ? "rv-danger" : ratio >= detail.budget.policy.softLimitRatio ? "rv-warning" : ""} />}
    {original && original.limit !== limit && <small>初始上限 {original.limit === undefined ? "未设" : fmt(original.limit)}</small>}
  </div>;
}

interface DrawerProps {
  detail: UiRunDetail;
  onClose: () => void;
  inspect: (runId: string) => void;
  executionPrivilege?: string;
}

export function RunDrawer({ detail, onClose, inspect, executionPrivilege }: DrawerProps) {
  const { runId, spec, history = [], historyOmitted = 0 } = detail;
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open]")) onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return <>
    <div aria-hidden className="rv-overlay" onClick={onClose} />
    <aside className="rv-drawer" aria-label="执行详情">
      <header>
        <h2>执行详情</h2>
        <button className="rv-icon" onClick={onClose} aria-label="关闭执行详情" title="关闭执行详情"><X size={17} /></button>
      </header>
      <div className="rv-scroll" key={runId}>
        <section>
          <p className="rv-drawer-task">{detail.task}</p>
          <dl>
            <dt>状态</dt><dd>{resultText(detail)}</dd>
            <dt>开始于</dt><dd>{new Date(spec.createdAt).toLocaleString()}</dd>
            <dt>模型</dt><dd>{spec.modelId}</dd>
            {spec.thinkingEffort && <><dt>思考档位</dt><dd>{spec.thinkingEffort}</dd></>}
            <dt>执行权限</dt><dd className={spec.executionPrivilege === "UNRESTRICTED" ? "rv-warning" : ""}>
              {spec.executionPrivilege === "UNRESTRICTED" ? "无沙箱" : "沙箱内"}
            </dd>
            <dt>文件工具读取</dt><dd>{spec.readScope ?? "未记录"}（不含 Shell、MCP）</dd>
          </dl>
          {executionPrivilege && executionPrivilege !== spec.executionPrivilege &&
            <p className="rv-warning">当前服务权限为 {executionPrivilege}，与这次执行不同。</p>}
          <div className="rv-buttons">
            <button onClick={() => inspect(runId)}><ScanSearch size={15} />打开白盒检查器</button>
          </div>
        </section>
        <Subagents detail={detail} inspect={inspect} />
        {detail.artifacts.length > 0 && <section>
          <h3>产物 · {detail.artifacts.length}</h3>
          <Artifacts all detail={detail} />
        </section>}
        {!!detail.memoryDigests?.length && <section data-testid="run-memory">
          <h3>本次带入的记忆 · {detail.memoryDigests.length}</h3>
          {detail.memoryDigests.map((item) => <details className="rv-memory-source" key={item.scope}>
            <summary><ChevronRight size={14} className="rv-caret" />
              <span title={item.label}>{item.label}</span>
              <span>{item.bytes} 字节</span>
            </summary>
            <pre>SHA-256 {item.contentHash}</pre>
          </details>)}
        </section>}
        {(history.length > 0 || historyOmitted > 0) && <section>
          <h3>带入本次的对话 · {history.length}</h3>
          {historyOmitted > 0 && <p className="rv-warning">更早的 {historyOmitted} 次执行未带入。</p>}
          {history.map((entry) => <details className="rv-history" key={entry.runId}>
            <summary><ChevronRight size={14} className="rv-caret" />
              <span>{entry.user[0] || entry.runId}</span>
              {entry.truncated && <span className="rv-warning">已截断</span>}
            </summary>
            <p>{entry.user.join("\n")}</p>
            {entry.outcomeKind && entry.outcomeKind !== "SUCCESS" &&
              <p className="rv-warning">上次未全部完成 · {entry.outcomeKind}</p>}
            {entry.incompleteItems?.map((item, i) => <p key={i}>未完成 · {item}</p>)}
            {entry.reply && <p>{entry.reply}</p>}
            {entry.progress && <p>{entry.progress}</p>}
            {entry.artifacts.length > 0 && <p>产物 · {entry.artifacts.join("、")}</p>}
            <p className="rv-muted">{entry.status} · {entry.runId}</p>
          </details>)}
        </section>}
        <section data-testid="run-budget">
          <h3>本次预算 · {detail.budget.policy.mode === "UNLIMITED" ? "长任务" : "标准"}</h3>
          <p className="budget-origin">
            {detail.budget.policy.mode === "UNLIMITED"
              ? "不限资源用量，" + (detail.budget.policy.guardFailures ? "保留" : "关闭") + "连续失败保护"
              : "预警 " + Number((detail.budget.policy.softLimitRatio * 100).toPrecision(12)) + "% · " +
                (detail.budget.policy.onExhausted === "ASK_USER" ? "触顶时询问" : "触顶时停止")}
            {detail.budget.summaryOnly && " · 仅总结"}
          </p>
          {detail.status === "BUDGET_REQUIRED" && <button className="secondary budget-cta" onClick={() => {
            onClose();
            requestAnimationFrame(() => document.querySelector("atlas-budget-checkpoint")?.scrollIntoView({ block: "center" }));
          }}>处理待追加预算</button>}
          {detail.budgetAxes.map((axis) => <Budget key={axis.axis} item={axis} detail={detail} />)}
          <BudgetPanel detail={detail} />
        </section>
        <section>
          <h3>运行信息</h3>
          <dl>
            <dt>执行编号</dt><dd>{runId}</dd>
            <dt>执行状态</dt><dd>{detail.status}</dd>
            <dt>结算结果</dt><dd>{detail.outcome?.kind || "暂无"}</dd>
            <dt>入口</dt><dd>{spec.origin}</dd>
            <dt>端点</dt><dd>{spec.endpointId}</dd>
            <dt>可用工具</dt><dd>{spec.toolCount}</dd>
          </dl>
        </section>
      </div>
    </aside>
  </>;
}

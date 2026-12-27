import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowUp, ChartColumn, Check, ChevronDown, Files, FileText, Gauge, ListChecks, LoaderCircle, MessageSquarePlus,
  BookOpen, NotebookPen, Plus, Search, ShieldCheck, ShieldQuestion, Square, Target, X, Zap,
} from "lucide-react";
import type { UiThinkingEffort, UiConversation, UiRunDetail, UiServiceInfo, UiStateResponse } from "../../web-api.js";
import { skillCommand, skillPrefix } from "../../skill-commands.js";
import { Menu, Modal } from "./controls.js";
import { BudgetForm, BudgetMenu, LongWarning, type BudgetChoice } from "./BudgetControls.js";
import { api, errorText, runPath } from "./api.js";

const suggestions = [
  { label: "整理会议纪要", Icon: NotebookPen, prompt: "请整理项目中的会议记录，提炼关键结论，按负责人和截止时间列出待办事项。" },
  { label: "分析数据", Icon: ChartColumn, prompt: "请分析项目中的数据文件，总结主要趋势和异常，列出支持结论的关键数据。" },
  { label: "撰写周报", Icon: FileText, prompt: "根据本周项目资料撰写工作周报，包含已完成的工作、待解决的问题和下周计划。" },
  { label: "梳理文件", Icon: Files, prompt: "请盘点项目文件，按主题整理一份目录索引，并标注可能重复或过期的内容。先不要修改文件。" },
];

const effortLabels = { off: "关闭", low: "低", high: "高", max: "最大" };

function goalHint(objective: string, live: boolean, skillsEnabled: boolean) {
  if (live) return "无法通过插话设置目标，请在新任务或下一次追问中使用 /goal。";
  const { rest } = skillPrefix(objective, skillsEnabled);
  if (!rest) return "请写下目标和验收条件，例如「整理待办并核对每一条的来源」。";
  if (/^(?:pause|resume|clear|status|edit(?:\s.*)?)$/isu.test(rest)) {
    return "请在 /goal 后填写具体目标，在对话中查看进度、停止或恢复执行。";
  }
  if (Array.from(objective).length > 4000) return "目标最多 4000 个字符，请把详细要求放在文件里。";
}

const modes = {
  DEFAULT: { name: "默认审批", Icon: ShieldCheck, help: "项目内可逆写入自动放行，执行命令等需要确认。" },
  CONFIRM: { name: "逐次确认", Icon: ShieldQuestion, help: "逐次询问需要审批的操作。" },
  AUTO: { name: "自动批准", Icon: Zap, help: "自动放行一般操作，要求逐次确认的操作仍需批准。" },
};
interface QueueItem { text: string; interjectionId: string; runId: string }
type Skills = NonNullable<UiServiceInfo["skills"]>;

function slashMatches(beforeCaret: string, afterCaret: string, skills: Skills) {
  const token = /(?:^|\s)\/([^\s/]*)$/u.exec(beforeCaret);
  if (!token || /^[^\s/]+\//u.test(afterCaret)) return [];
  const query = token[1]!.normalize("NFKC");
  // 完整命令可直接回车发送。紧挨已写好的正文时，仍需补全名称后的分隔空格。
  if (query === "goal" || (!/^\S/u.test(afterCaret) && skills.some((s) => s.name === query))) return [];
  const { names, rest } = skillPrefix(beforeCaret.slice(0, token.index));
  if (rest) return [];
  return skills.filter((s) => !names.includes(s.name) && s.name.startsWith(query.toLowerCase()));
}

function SkillPicker({ skills, insert, close }: {
  skills: Skills; insert: (name: string) => void; close: () => void;
}) {
  const [query, setQuery] = useState("");
  const match = query.trim().toLowerCase();
  const results = skills.filter((s) => (skillCommand(s.name) + " " + s.description).toLowerCase().includes(match));
  return <Modal title="选择技能" close={close}>
    <div className="dlg-body dlg-search">
      <label className="dlg-filter">
        <Search size={17} />
        <input data-focus type="search" aria-label="搜索技能" placeholder="搜索名称或描述" value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && e.key === "Enter" && results.length) insert(results[0]!.name);
          }} />
      </label>
      <p className="dlg-scope">点击插入技能，继续输入 / 可再选一个。未指定时由模型选择。</p>
      <div className="dlg-results">
        {results.map(({ name, description, digest }) => <div key={name} className="dlg-row">
          <button className="dlg-hit" title={digest} onClick={() => insert(name)}>
            <div><strong>{skillCommand(name)}</strong><div className="dlg-scope">{description}</div></div>
          </button>
        </div>)}
        {!results.length && <p className="dlg-empty">没有匹配的技能</p>}
      </div>
    </div>
  </Modal>;
}

export function Composer({ state, task, last, active, choose, refresh, toast, busy, lock, scrollDown }: {
  state: UiStateResponse; task?: UiConversation; last?: UiRunDetail; active?: string;
  choose: (next?: UiConversation) => void; refresh: () => Promise<UiStateResponse | undefined>;
  toast: (message: string) => void; busy: boolean; lock: (value: boolean) => void; scrollDown: () => void;
}) {
  const { service, activeWorkspaceId } = state;
  const key = "atlas.draft." + activeWorkspaceId + "." + (task?.id || "new");
  const [text, setText] = useState(() => sessionStorage.getItem(key) || "");
  const [queued, setQueued] = useState<QueueItem | null>(() => JSON.parse(sessionStorage.getItem(key + ".pending") || "null"));
  const [effort, setEffort] = useState<UiThinkingEffort>(() => {
    const saved = sessionStorage.getItem("atlas.thinkingEffort");
    return saved && Object.hasOwn(effortLabels, saved) ? saved as UiThinkingEffort : "high";
  });
  const [modelChoice, setModelChoice] = useState(service.endpoint);
  const [budget, setBudget] = useState<BudgetChoice>({});
  const [showBudget, setShowBudget] = useState(false);
  const [showSkills, setShowSkills] = useState(false);
  const [caret, setCaret] = useState<number>();
  const [highlight, setHighlight] = useState(0);
  const [meeting, setMeeting] = useState(false);
  const [sending, setSending] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const nextCaret = useRef<number | undefined>(undefined);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const live = !!active && task?.runIds.at(-1) === active;
  const otherLive = !!active && !live;
  const resumable = !!task && !live && !["COMPLETED", "FAILED"].includes(task.status);
  const meetingMode = !task && meeting && !!service.meetingTask;
  const content = meetingMode ? service.meetingTask! : text;
  // 草稿只存一份文本。菜单、手输、取消和切换项目后恢复草稿都从同一前缀判定。
  const goal = !meetingMode && /^\/goal(?:\s|$)/u.test(text.trimStart());
  const objective = goal ? text.trimStart().slice("/goal".length).trimStart() : text;
  const goalIssue = goal && goalHint(objective.trimEnd(), live, !!service.skills);
  const skills = !live && !meetingMode && !sending ? service.skills : undefined;
  const start = text.length - objective.length;
  const choices = skills && caret !== undefined && caret > start
    ? slashMatches(text.slice(start, caret), text.slice(caret), skills) : [];
  const highlighted = choices[highlight];
  useLayoutEffect(() => {
    if (highlighted) document.getElementById("skill-option-" + highlight)?.scrollIntoView({ block: "nearest" });
  }, [highlighted?.name, highlight]);
  const elevated = live && active === service.elevatedRunId;
  const mode = elevated ? modes.AUTO : modes[service.approvalModeId];
  const selected = service.modelOptions.find((option) => option.endpoint === modelChoice)!;
  const canSend = content.trim() && !goalIssue && !sending && !busy && !otherLive && !resumable &&
    !(live && queued?.runId === active) && (live || selected.available);
  const currentModel = live ? last?.spec.modelId : selected.modelId;
  const customLimits = !!budget.limits && Object.keys(budget.limits).length > 0;
  const long = (budget.mode ?? service.budgetMode) === "UNLIMITED";
  const guard = budget.guardFailures ?? service.longGuardFailures;

  function updateDraft(value: string, cursor?: number) {
    setCaret(cursor);
    setHighlight(0);
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
    setText(value);
  }

  // 插话的 HTTP 成功只代表入队。只有后续 transcript 确认接收，才清除待送达记录。
  useEffect(() => {
    if (!queued || !last || queued.runId !== last.runId) return;
    if (last.timeline.some((e) => e.kind === "USER_MESSAGE" && e.origin === "INTERJECTION" &&
        e.interjectionId === queued.interjectionId) ||
        last.earlierInterjectionIds?.includes(queued.interjectionId)) {
      sessionStorage.removeItem(key + ".pending");
      setQueued(null);
    }
  }, [last, queued, key]);

  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
    // 必须在下一次键入前完成定位，否则连续点名会把光标拉回上一个技能后。
    if (nextCaret.current !== undefined) {
      input.focus();
      input.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = undefined;
    }
  }, [content, live, resumable, showSkills]);
  useEffect(() => {
    if (matchMedia("(pointer:fine)").matches && !document.querySelector("dialog[open]")) textarea.current?.focus();
  }, []);

  function insert(value: string) {
    setMeeting(false);
    updateDraft(text ? text.trimEnd() + "\n" + value : value);
    textarea.current?.focus();
  }

  function toggleGoal() {
    updateDraft(goal ? objective : "/goal " + text.trimStart());
    textarea.current?.focus();
  }

  function insertSkill(name: string) {
    const { names, rest } = skillPrefix(objective);
    setShowSkills(false);
    // 弹窗追加到已选技能末尾。输入时只替换光标前的斜杠片段，保留后面的正文。
    const end = showSkills ? text.slice(0, text.length - rest.length).trimEnd().length : caret!;
    const before = text.slice(0, showSkills ? end : text.lastIndexOf("/", end - 1));
    const after = showSkills && rest.trimEnd() === "/" ? "" : text.slice(end);
    const prefix = showSkills && names.includes(name) ? before
      : before + (/\S$/u.test(before) ? " " : "") + skillCommand(name);
    // 让首行清单点名和代码围栏继续独占一行，避免插入操作改变原有技能选择。
    const tail = /^[ \t]*(?:使用技能[：:]|`{3,}|~{3,})/u.test(after) ? "\n" + after.trimStart()
      : /^\s/u.test(after) ? after : " " + after;
    nextCaret.current = prefix.length + 1;
    updateDraft(prefix + tail);
  }

  function clearSentDraft() {
    // 等 POST 返回时，用户可能已经离开，又回来输入了另一份草稿。
    if (sessionStorage.getItem(key) === text) sessionStorage.removeItem(key);
    if (mounted.current) setText("");
  }

  async function send() {
    if (!canSend) return;
    const message = content.trim();
    setSending(true);
    lock(true);
    scrollDown();
    try {
      if (live && active) {
        const { interjectionId } = await api<{ interjectionId: string }>(runPath(active) + "/interject", {
          method: "POST", body: { text: message, activeWorkspaceId },
        });
        const pending = { runId: active, interjectionId, text: message };
        setQueued(pending);
        sessionStorage.setItem(key + ".pending", JSON.stringify(pending));
        clearSentDraft();
        await refresh();
      } else {
        const result = await api<{ conversationId: string }>("/api/runs", { method: "POST", body: {
          activeWorkspaceId, expectedApprovalMode: service.approvalModeId, conversationId: task?.id, ...(meetingMode ? { meeting: true } : { task: message }),
          modelSelection: { endpoint: selected.endpoint, modelId: selected.modelId,
            thinkingEffort: selected.supportsThinkingEffort ? effort : undefined },
          budgetMode: budget.mode, expectedBudgetVersion: service.budgetVersion,
          guardFailures: long ? guard : undefined,
          budgets: customLimits ? budget.limits : undefined,
        } });
        if (!meetingMode) clearSentDraft();
        setModelChoice(service.endpoint);
        setBudget({});
        setMeeting(false);
        const next = await refresh();
        const submitted = next?.conversations.find((c) => c.id === result.conversationId);
        if (!mounted.current) return;
        if (submitted) choose(submitted);
        else toast("已提交，正在重新读取任务列表。请勿重复发送。");
      }
    } catch (e) {
      toast(errorText(e));
      await refresh();
    } finally {
      setSending(false);
      lock(false);
      textarea.current?.focus();
    }
  }

  async function command(path: string, body = {}) {
    lock(true);
    try {
      await api(path, { method: "POST", body });
    } catch (e) {
      toast(errorText(e));
    } finally {
      await refresh();
      lock(false);
    }
  }

  const approvalMenu = <Menu label="审批方式" trigger={<><mode.Icon /><span>{elevated ? "本次自动批准" : mode.name}</span><ChevronDown className="tiny" /></>}
    align="left" above className={"tool approval " + (elevated ? "AUTO" : service.approvalModeId)} disabled={busy || otherLive}>
    <div className="menu-caption">当前项目的审批方式 · 更改后立即生效</div>
    {Object.entries(modes).map(([id, item]) =>
      <button key={id} onClick={() => void command("/api/approval-mode", { mode: id, activeWorkspaceId, expectedApprovalMode: service.approvalModeId })}>
        <item.Icon /><span>{item.name}<small>{item.help}</small></span>
        {service.approvalModeId === id && <Check className="checkmark" />}
      </button>)}
  </Menu>;
  const awaiting = live && queued?.runId === active;
  const receipt = queued && <div className="pending-note">
    <span title={queued.text}>{awaiting ? "等待下一轮接收" : "尚未确认送达"} · {queued.text}</span>
    <button title={awaiting ? "取回一份副本，不撤销正在排队的补充说明。请勿重复发送。" : "取回未送达的文字"}
      onClick={() => {
        insert(queued.text);
        sessionStorage.removeItem(key + ".pending");
        setQueued(null);
        if (awaiting) toast("已取回副本。原消息仍可能送达，请核对后再发送。");
      }}>{awaiting ? "取回副本" : "放回草稿"}</button>
  </div>;

  if (resumable || (task?.meeting && !live)) return <>
    {receipt}
    <div className="readonly paused-controls">
      {approvalMenu}
      <span>{task?.status === "BUDGET_REQUIRED" ? "已保存进度，请在对话中处理预算。"
        : task?.status === "RECOVERY_REQUIRED" ? "请先核实上次操作的结果。"
        : resumable ? "可以恢复原任务，或新建一条对话。" : "会后跟进使用固定任务。"}</span>
      <button className="secondary" onClick={() => choose()}>新建任务</button>
    </div>
  </>;

  return <div className="composer-area">
    {receipt}
    {!live && long && <LongWarning guard={guard} setGuard={(value) => setBudget({ mode: "UNLIMITED", guardFailures: value })} />}
    {meetingMode && <div className="meeting-note">
      <strong>会后跟进 · 钉钉待办</strong>
      <button className="icon" aria-label="取消会后跟进" onClick={() => setMeeting(false)}><X /></button>
      <p>读取 minutes.md、corrections.md，将覆盖 plan.md 和 report.json。每笔创建待办都要你确认。</p>
    </div>}
    <div className="composer">
      {goal && <div className="goal-hint" data-testid="goal-hint">
        <Target size={17} />
        <span id="goal-help" role="status">
          <strong>本次目标</strong>
          <span className={goalIssue && (objective || live) ? "amber" : ""}>
            {goalIssue || "未达成时自动续跑，沿用本次预算和审批方式。"}
          </span>
        </span>
        {!live && <button className="icon" aria-label="取消设为目标" title="保留文字，改为普通任务"
          disabled={sending} onClick={toggleGoal}><X size={15} /></button>}
      </div>}
      {highlighted && <div className="skill-options" id="skill-options" role="listbox" aria-label="技能"
        onMouseDown={(e) => e.preventDefault()}>
        {choices.map(({ name, description }, index) =>
          <button key={name} role="option" tabIndex={-1} id={"skill-option-" + index}
            aria-selected={index === highlight} title={description} onClick={() => insertSkill(name)}>
            <strong className="ellipsis">{skillCommand(name)}</strong><span className="ellipsis">{description}</span>
          </button>)}
      </div>}
      <textarea ref={textarea} rows={1} data-testid="composer" aria-label="任务内容"
        aria-describedby={goal ? "goal-help" : undefined}
        aria-autocomplete={skills ? "list" : undefined} aria-controls={highlighted ? "skill-options" : undefined}
        aria-activedescendant={highlighted ? "skill-option-" + highlight : undefined}
        value={content} readOnly={meetingMode || sending}
        placeholder={live ? "补充说明，下一轮送达。可唤醒进程等待，命令继续运行…" : skills
          ? "输入 / 选择技能，或用 /goal 设定目标…" : task ? "继续对话…" : "描述任务，或输入 /goal 设定目标…"}
        onChange={(e) => updateDraft(e.target.value, e.target.selectionEnd)}
        onBlur={() => setCaret(undefined)}
        onSelect={({ currentTarget }) => {
          if (currentTarget.selectionStart !== caret || currentTarget.selectionEnd !== caret) setCaret(undefined);
        }}
        onKeyDown={(e) => {
          if (e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (highlighted) {
            if (e.key === "Escape") return setCaret(undefined);
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              return setHighlight((highlight + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
            }
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              return insertSkill(highlighted.name);
            }
          }
          if (e.key !== "Enter") return;
          e.preventDefault();
          void send();
        }} />
      <div className="toolbar">
        {!live && <Menu label="快捷任务和执行预算" trigger={<Plus />} align="left" above className="icon add-option">
          {!meetingMode && <button data-testid="goal-toggle" disabled={sending} onClick={toggleGoal}>
            <Target /><span>{goal ? "改为普通任务" : "设为目标"}<small>/goal · 在本次预算内自动续跑</small></span>
          </button>}
          <div className="menu-caption">快捷任务</div>
          {suggestions.map(({ Icon, label, prompt }) => <button key={label} onClick={() => insert(prompt)}><Icon />{label}</button>)}
          {!task && !goal && service.meetingTask && <button onClick={() => setMeeting(true)}><ListChecks />会后跟进 · 钉钉待办</button>}
          <hr />
          {!meetingMode && service.skills && <button disabled={sending} onClick={() => setShowSkills(true)}>
            <BookOpen />选择技能
          </button>}
          <button onClick={() => setShowBudget(true)}><Gauge />本次执行预算{customLimits && " · 已调整"}</button>
        </Menu>}
        {approvalMenu}
        {!live && <BudgetMenu service={service} choice={budget} setChoice={setBudget}
          customize={() => setShowBudget(true)} busy={busy} />}
        {live ? <div className="model-actions">
          <span className="running-model ellipsis">{currentModel}
            {last?.spec.thinkingEffort && " · 思考" + effortLabels[last.spec.thinkingEffort]}</span>
          {text.trim() && <button data-testid="send" className="icon submit" disabled={!canSend}
            title="发送补充说明" onClick={() => void send()}><MessageSquarePlus /></button>}
          <button className="icon submit" title="停止执行" aria-label="停止执行" data-testid="stop"
            disabled={busy} onClick={() => void command(runPath(active!) + "/cancel", { activeWorkspaceId })}><Square fill="currentColor" size={13} /></button>
        </div> : <div className="model-actions">
          {selected.supportsThinkingEffort && <Menu label="选择思考档位" above className="tool effort-picker" disabled={busy}
            trigger={<><span>思考 · {effortLabels[effort]}</span><ChevronDown className="tiny" /></>}>
            <div className="menu-caption">下次执行的思考强度</div>
            {(Object.keys(effortLabels) as UiThinkingEffort[]).map((value) =>
              <button key={value} onClick={() => {
                setEffort(value);
                sessionStorage.setItem("atlas.thinkingEffort", value);
              }}>
                <span>{effortLabels[value]} · {value}{value === "high" && "（默认）"}</span>
                {value === effort && <Check className="checkmark" />}
              </button>)}
          </Menu>}
          <Menu label="选择模型" above className="tool model-picker" disabled={busy}
            trigger={<><span className="ellipsis">{currentModel}</span><ChevronDown className="tiny" /></>}>
            <div className="menu-caption">下一次执行使用的模型</div>
            {service.modelOptions.map((m) =>
              <button key={m.endpoint} disabled={!m.available} onClick={() => setModelChoice(m.endpoint)}>
                <span>{m.label} · {m.modelId}
                  <small>{m.available ? [m.profileId + " · " + m.confidence, ...m.notices.map((n) => n.text)].join("\n") : m.reason}</small>
                </span>{m.endpoint === selected.endpoint && <Check className="checkmark" />}
              </button>)}
          </Menu>
          <button className="icon submit" aria-label="发送" data-testid="send" disabled={!canSend}
            title={otherLive ? "请等待当前任务结束" : "发送 · Enter"} onClick={() => void send()}>
            {sending ? <LoaderCircle className="rotate" /> : <ArrowUp strokeWidth={2.4} />}
          </button>
        </div>}
      </div>
    </div>
    {!task && !meetingMode && <div className="suggestions">
      {suggestions.map(({ Icon, label, prompt }) =>
        <button key={label} onClick={() => insert(prompt)}><Icon />{label}</button>)}
    </div>}
    {showBudget && <BudgetForm service={service} limits={budget.limits} close={() => setShowBudget(false)} save={setBudget} />}
    {showSkills && skills && <SkillPicker skills={skills} close={() => setShowSkills(false)} insert={insertSkill} />}
  </div>;
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  ArchiveRestore, ArrowDown, ArrowUpRight, Check, ChevronDown, CircleAlert, Folder, FolderPlus,
  PanelLeft, PanelRight, PanelRightClose, RefreshCw, ShieldAlert, ShieldCheck, X,
} from "lucide-react";
import "./style.css";
import type { UiConversation, UiStateResponse, UiWorkspace } from "../../web-api.js";
import { api, currentId, errorText, projectName, runPath } from "./api.js";
import { Menu, useMedia } from "./controls.js";
import { Sidebar, type Dialog } from "./Sidebar.js";
import { Composer } from "./Composer.js";
import { Dialogs } from "./Dialogs.js";
import { PendingAction } from "./RunActions.js";
import { RunDrawer, RunView } from "./RunView.js";
import { useFollowScroll, useRunDetails, useWorkspace } from "./use-workspace.js";

// 以同一组山脊曲线绘制不同高度的等高线，在浅色和深色主题下均保持透明。
function AtlasMark() {
  return <svg aria-hidden="true" viewBox="0 0 280 94" className="atlas-mark" fill="none">
    <defs>
      <linearGradient id="ridge" x1="0%" x2="100%">
        <stop stopColor="#8ccafa" stopOpacity=".34" />
        <stop offset=".31" stopColor="#4294fc" />
        <stop offset=".62" stopColor="#375af3" />
        <stop offset="1" stopColor="#9b8afb" stopOpacity=".45" />
      </linearGradient>
    </defs>
    <g stroke="url(#ridge)" strokeWidth="1.25" strokeLinecap="round">
      {Array.from({ length: 25 }, (_, i) => {
        const t = i / 24;
        const shift = t * 55;
        const y = 15 + t * 59;
        return <path key={i} d={[
          "M", 6 + shift * .55, 72 + t * 5,
          "C", 53 + shift * .35, 73 - 6 * t, 60 + shift, y, 103 + shift, y,
          "S", 173 + shift * .42, 83 - 62 * t, 207 + shift * .15, 69 - 31 * t,
          "Q", 246, 56 + t * 6, 274 - shift * .25, 72 + t * 2,
        ].join(" ")} />;
      })}
    </g>
  </svg>;
}

type Connection = ReturnType<typeof useWorkspace>;
type Ready = Connection & { state: UiStateResponse };
const noPending: UiStateResponse["pending"] = [];

function Workbench({ session, warnings, setWarnings }: {
  session: Ready; warnings: string[]; setWarnings: (warnings: string[]) => void;
}) {
  const { state, conversation: task, active, navigate, refresh, disconnected, error } = session;
  const { service, activeWorkspaceId } = state;
  const currentProject = state.workspaces.find((p) => p.id === activeWorkspaceId)!;
  const [dialog, setDialog] = useState<Dialog>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [drawer, setDrawer] = useState("");
  const compact = useMedia("(max-width: 760px)");
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("atlas_collapsed") === "true");
  const [mobileOpen, setMobileOpen] = useState(false);
  const shown = compact ? mobileOpen : !collapsed;
  const foreground = state.conversations.find((c) => active && c.runIds.includes(active));
  const latest = task?.runIds.at(-1);
  const timer = useRef<number>(0);

  const toast = useCallback((text: string) => {
    clearTimeout(timer.current);
    setMessage(text);
    timer.current = window.setTimeout(() => setMessage(""), 6500);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);

  function toggleSidebar() {
    if (compact) setMobileOpen(!mobileOpen);
    else {
      localStorage.setItem("atlas_collapsed", String(!collapsed));
      setCollapsed(!collapsed);
    }
  }

  const choose = useCallback((next?: UiConversation) => {
    navigate(next);
    setDialog(undefined);
    setDrawer("");
    setMobileOpen(false);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus());
  }, [navigate]);

  useEffect(() => {
    if (!task && currentId()) {
      toast("当前项目中没有找到这条对话。");
      navigate(undefined, true);
    }
    document.title = (task?.title || projectName(currentProject)) + " · Atlas";
  }, [task, currentProject, toast, navigate]);

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key === "Escape" && !dialog) setMobileOpen(false);
      if (!(event.metaKey || event.ctrlKey) || event.isComposing || document.querySelector("dialog[open]")) return;
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        setDialog({ kind: "search" });
      } else if (event.key.toLowerCase() === "n" || (event.shiftKey && event.key.toLowerCase() === "o")) {
        event.preventDefault();
        choose();
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [choose, dialog]);

  const taskId = task?.id;
  const inspect = useCallback((runId = latest) => {
    const url = new URL("/inspector.html", location.origin);
    if (runId) url.searchParams.set("run", runId);
    if (taskId) url.searchParams.set("conversation", taskId);
    url.searchParams.set("project", activeWorkspaceId);
    location.assign(url);
  }, [activeWorkspaceId, taskId, latest]);

  async function switchTo(project: UiWorkspace) {
    if (busy) return;
    if (project.id === activeWorkspaceId) return choose();
    setBusy(true);
    try {
      const { warning } = await api<{ warning?: string }>("/api/workspaces/" + encodeURIComponent(project.id) + "/activate", { method: "POST" });
      setWarnings(warning ? [warning] : []);
      await refresh();
    } catch (e) {
      toast(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function editTask(item: UiConversation, change: { archived: boolean }) {
    try {
      await api("/api/conversations/" + encodeURIComponent(item.id), { method: "PATCH", body: { ...change, activeWorkspaceId } });
      if (change.archived && item.id === task?.id) choose();
      await refresh();
    } catch (e) {
      toast(errorText(e));
    }
  }

  const act = useCallback(async (path: string, body: unknown) => {
    try {
      await api(path, { method: "POST", body: { ...(body as Record<string, unknown>), activeWorkspaceId, expectedApprovalMode: service.approvalModeId } });
    } catch (e) {
      toast(errorText(e));
      throw e;
    } finally {
      await refresh();
    }
  }, [activeWorkspaceId, service.approvalModeId, toast, refresh]);

  const unrestricted = service.executionPrivilege === "UNRESTRICTED";
  const canSwitch = !active && !busy;
  const remind = !!foreground && foreground.id !== task?.id;
  const budgetQueue = state.conversations.filter((c) => c.status === "BUDGET_REQUIRED" && c.id !== task?.id);
  const security = [...new Set([service.fullAccessWarning, ...service.notices.map((n) => n.text), ...warnings].filter(Boolean))];

  return <div className={"workbench" + (shown ? " show-sidebar" : "")}>
    {shown && <>
      {compact && <button className="scrim" aria-label="收起导航" onClick={toggleSidebar} />}
      <Sidebar state={state} selected={task} openDialog={setDialog} switchTo={switchTo} choose={choose}
        editTask={editTask} inspect={() => inspect()} toggle={toggleSidebar} disabled={!canSwitch} />
    </>}
    <div className="workspace">
      <header className="topbar">
        {!shown && <button className="icon" aria-label="展开侧栏" onClick={toggleSidebar}><PanelLeft /></button>}
        <Menu label="切换项目" align="left" className="project-switch" trigger={<>
          <Folder /><span className="ellipsis">{projectName(currentProject)}</span><ChevronDown className="tiny" />
        </>}>
          <div className="menu-caption">{active ? "执行结束后可以切换项目" : "切换项目"}</div>
          {state.workspaces.map((p) =>
            <button key={p.id} disabled={!canSwitch && p.id !== activeWorkspaceId} onClick={() => {
              if (p.id !== activeWorkspaceId) void switchTo(p);
            }}>
              <Folder /><span>{projectName(p)}<small>{p.realPath}</small></span>
              {p.id === activeWorkspaceId && <Check className="checkmark" />}
            </button>)}
          <hr /><button disabled={!canSwitch} onClick={() => setDialog({ kind: "project" })}><FolderPlus />新建项目</button>
        </Menu>
        <span className="separator">/</span>
        <span className="title ellipsis" title={task?.title}>{task?.title || "新任务"}</span>
        <div className="spacer" />
        <button className={"security" + (unrestricted ? " amber" : "")} aria-label="查看执行环境"
          title={service.workspaceRoot} onClick={() => setDialog({ kind: "settings" })}>
          {unrestricted ? <ShieldAlert /> : <ShieldCheck />}<span>{unrestricted ? "无沙箱" : "沙箱已开启"}</span>
        </button>
        {latest && <button data-testid="details" title="执行详情" aria-label="执行详情" className="icon"
          onClick={() => setDrawer(drawer ? "" : latest)}>{drawer ? <PanelRightClose /> : <PanelRight />}</button>}
      </header>
      {(error || disconnected) && <button className="notice" onClick={() => void refresh()}>
        <RefreshCw />{error || "实时连接中断，正在尝试恢复。点击刷新。"}
      </button>}
      {security.length > 0 && <div className="notice warnings" role="alert">
        <CircleAlert /><div>{security.map((text) => <p key={text}>{text}</p>)}</div>
        {warnings.length > 0 && <button className="icon" aria-label="已读项目提醒" onClick={() => setWarnings([])}><X /></button>}
      </div>}
      {service.elevatedRunId && <div className="notice warnings" role="alert" data-testid="elevated">
        <ShieldAlert />
        <span>本次执行已临时自动批准一般操作，逐次人工确认仍生效。{service.approvalModeId === "AUTO" && "项目当前也开启了自动批准。"}</span>
        <button className="secondary" onClick={() => void act(
          runPath(service.elevatedRunId!) + "/revoke-elevation", {},
        ).catch(() => {})}>撤销临时授权</button>
      </div>}
      {remind && <button className="live-notice" onClick={() => choose(foreground)}>
        <span className="spinner" /><span className="ellipsis">{foreground.title}</span>
        <b>{state.pending.length ? "等待你处理" : "执行中"}</b>返回任务<ArrowUpRight />
      </button>}
      {budgetQueue.length > 0 && <button className="budget-reminder" data-testid="budget-reminder" onClick={() => choose(budgetQueue[0])}>
        <CircleAlert size={15} /><span className="ellipsis">{budgetQueue[0]!.title}</span>
        <strong>{budgetQueue.length > 1 ? "等 " + budgetQueue.length + " 个任务" : ""}待追加预算</strong><ArrowUpRight size={15} />
      </button>}
      <Thread key={task?.id || "new"} session={session} drawer={drawer} setDrawer={setDrawer}
        choose={choose} inspect={inspect} act={act} toast={toast} busy={busy} lock={setBusy}
        restore={() => task && void editTask(task, { archived: false })} />
    </div>
    {dialog && <Dialogs dialog={dialog} close={() => setDialog(undefined)} state={state} choose={choose}
      reload={refresh} showWarnings={setWarnings} />}
    {message && <div role="alert" className="toast">{message}
      <button className="icon" onClick={() => setMessage("")} aria-label="关闭提示"><X /></button>
    </div>}
  </div>;
}

function Thread({ session, drawer, setDrawer, choose, inspect, act, toast, busy, lock, restore }: {
  session: Ready; drawer: string; setDrawer: (id: string) => void; choose: (task?: UiConversation) => void;
  inspect: (id: string) => void; act: (path: string, body: unknown) => Promise<void>; toast: (text: string) => void;
  busy: boolean; lock: (value: boolean) => void; restore: () => void;
}) {
  const { state, conversation: task, active, refresh } = session;
  // 每次轮询都会拿到新对象。历史消息只依赖恢复操作实际使用的两个服务字段。
  const { approvalModeId, executionPrivilege } = state.service;
  const service = useMemo(() => ({ approvalModeId, executionPrivilege }), [approvalModeId, executionPrivilege]);
  const { loaded, revision, loadError, more, current, loadMore, loadSteps, expanding } = useRunDetails(state, task);
  const last = loaded.find((r) => r.runId === current);
  const inspecting = loaded.find((r) => r.runId === drawer);
  const stream = useSyncExternalStore(session.stream.subscribe, session.stream.snapshot);
  const delta = stream.runId === active && active === current ? stream.text : "";
  const { ref, away, onScroll, scrollDown } = useFollowScroll(revision, delta);
  const composer = <Composer state={state} task={task} active={active} last={last} choose={choose}
    toast={toast} busy={busy} lock={lock} refresh={refresh} scrollDown={scrollDown} />;
  if (!task) return <main className="home">
    <div className="welcome">
      <AtlasMark />
      <h1>今天想完成什么？</h1>
      {composer}
    </div>
  </main>;
  return <div className="task-view">
    <main className="thread">
      <div ref={ref} className="scroll" onScroll={onScroll}>
        <div className="messages">
          {more && <button className="secondary load-more" onClick={loadMore}>加载更早的对话</button>}
          {loadError && <button className="notice" onClick={() => void refresh()}>{loadError} · 点击重试</button>}
          {loaded.map((d) =>
            <RunView detail={d} key={d.runId} service={service} developerMode={state.preferences.developerMode}
              history={d.runId !== current || task.archived || (!!active && active !== d.runId)}
              stream={d.runId === active ? delta : ""} pending={d.runId === current && state.pending.length ? state.pending : noPending}
              expand={loadSteps} expanding={expanding.has(d.runId)}
              act={act} inspect={inspect} openDetails={setDrawer} />)}
          {!last && state.pending.filter((p) => p.runId === current).map((p) =>
            <PendingAction key={p.pendingId} item={p} privilege={state.service.executionPrivilege} act={act} />)}
          {!last && !loadError && <div className="loading"><span className="spinner" />正在读取对话…</div>}
        </div>
      </div>
      <div className="dock">
        {away && <button className="icon jump" aria-label="回到最新消息" onClick={scrollDown}><ArrowDown /></button>}
        {task.archived ? <div className="readonly">任务已归档
          <button className="secondary" onClick={restore}><ArchiveRestore />取消归档</button>
        </div> : composer}
      </div>
    </main>
    {inspecting && <RunDrawer key={drawer} detail={inspecting} inspect={inspect}
      executionPrivilege={state.service.executionPrivilege} onClose={() => setDrawer("")} />}
  </div>;
}

function App() {
  const session = useWorkspace();
  const [warnings, setWarnings] = useState<string[]>([]);
  const theme = session.state?.preferences.theme;
  useLayoutEffect(() => {
    if (theme && theme !== "system") document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  }, [theme]);
  if (!session.state) return <main className="splash">
    <img src="/atlas.svg" width="40" height="40" alt="Atlas" />
    {session.error ? <><p>{session.error}</p><button className="secondary" onClick={() => void session.refresh()}>重新连接</button></>
      : <p>正在连接 Atlas…</p>}
  </main>;
  return <Workbench key={session.state.activeWorkspaceId} session={{ ...session, state: session.state }}
    warnings={warnings} setWarnings={setWarnings} />;
}

createRoot(document.getElementById("root")!).render(<App />);

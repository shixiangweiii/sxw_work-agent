import { useEffect, useState } from "react";
import {
  Archive, ArchiveRestore, ChevronDown, ChevronRight, CircleAlert, Ellipsis, Folder, FolderOpen,
  FolderPlus, ListFilter, PanelLeft, Pencil, Plus, Search, Settings2, SquarePen, SquareTerminal, Unlink,
} from "lucide-react";
import type { UiConversation, UiStateResponse, UiWorkspace } from "../../web-api.js";
import { projectName } from "./api.js";
import { Menu } from "./controls.js";

export type Dialog =
  | { kind: "project"; project?: UiWorkspace }
  | { kind: "remove"; project: UiWorkspace }
  | { kind: "rename"; task: UiConversation }
  | { kind: "search"; archived?: boolean }
  | { kind: "settings" };

export const statusLabel = (task: UiConversation, state: UiStateResponse) => {
  const run = task.runIds.at(-1);
  if (state.pending.some((p) => p.runId === run)) return "待确认";
  if (state.runs.some((r) => r.runId === run && r.liveInThisProcess)) return "执行中";
  if (task.status === "BUDGET_REQUIRED") return "待追加";
  if (task.status === "RECOVERY_REQUIRED") return "待核实";
  if (task.status === "FAILED") return "执行失败";
  if (task.status === "CANCELLED") return "已取消";
  if (task.status === "PAUSED") return "已暂停";
  if (task.status !== "COMPLETED") return "可恢复";
  return "";
};

export function relativeTime(updated: number) {
  const minutes = Math.floor((Date.now() - updated) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟";
  if (minutes < 1440) return Math.floor(minutes / 60) + " 小时";
  if (minutes < 7 * 1440) return Math.floor(minutes / 1440) + " 天";
  return new Date(updated).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

export function Sidebar({ state, selected, openDialog, switchTo, editTask, choose, inspect, toggle, disabled }: {
  state: UiStateResponse;
  selected?: UiConversation;
  openDialog: (dialog: Dialog) => void;
  switchTo: (project: UiWorkspace) => void;
  editTask: (task: UiConversation, change: { archived: boolean }) => void;
  choose: (task?: UiConversation) => void;
  inspect: () => void;
  toggle: () => void;
  disabled: boolean;
}) {
  const [folded, setFolded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [sortTitle, setSortTitle] = useState(false);
  const projects = [...state.workspaces].sort((a, b) =>
    Number(b.id === state.activeWorkspaceId) - Number(a.id === state.activeWorkspaceId));
  const tasks = state.conversations.filter((c) => !c.archived);
  if (sortTitle) tasks.sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
  useEffect(() => {
    setFolded(false);
    setShowAll(false);
  }, [state.activeWorkspaceId]);
  useEffect(() => { if (selected) setFolded(false); }, [selected?.id]);
  const isMac = navigator.platform.toLowerCase().includes("mac");
  return <aside className="sidebar" aria-label="项目和任务">
    <div className="brand-row">
      <button className="wordmark" aria-label="Atlas 首页" onClick={() => choose()}>
        <img width="29" height="29" src="/atlas.svg" alt="" />Atlas
      </button>
      <button className="icon" aria-label="收起侧栏" title="收起侧栏" onClick={toggle}><PanelLeft /></button>
    </div>
    <nav className="actions">
      <button data-testid="new-task" className="nav-item" onClick={() => choose()}><SquarePen />
        新建任务<kbd>{isMac ? "⌘ N" : "Ctrl N"}</kbd></button>
      <button data-testid="search" className="nav-item" onClick={() => openDialog({ kind: "search" })}>
        <Search />搜索任务<kbd>{isMac ? "⌘ K" : "Ctrl K"}</kbd></button>
    </nav>
    <div className="projects-header">
      <span>项目</span>
      <Menu label="任务排序" trigger={<ListFilter />}>
        <div className="menu-caption">任务排序</div>
        <button aria-pressed={!sortTitle} onClick={() => setSortTitle(false)}>最近更新</button>
        <button aria-pressed={sortTitle} onClick={() => setSortTitle(true)}>按名称</button>
      </Menu>
      <button className="icon" aria-label="新建项目" title="新建或打开项目" data-testid="new-project"
        onClick={() => openDialog({ kind: "project" })}><FolderPlus /></button>
    </div>
    <div className="project-list">
      {projects.map((w) => {
        const active = w.id === state.activeWorkspaceId;
        const expanded = active && !folded;
        return <section className="project" key={w.id}>
          <div className="nav-row">
            <button className="folder" title={w.realPath} aria-expanded={expanded} disabled={!active && disabled}
              onClick={() => active ? setFolded(!folded) : switchTo(w)}>
              {expanded ? <FolderOpen /> : <Folder />}
              <span className="ellipsis">{projectName(w)}</span>
              {expanded ? <ChevronDown className="tiny" /> : <ChevronRight className="tiny" />}
            </button>
            <button className="icon add-here" title="在此项目中新建任务" disabled={!active && disabled}
              onClick={() => active ? choose() : switchTo(w)}><Plus /></button>
            <Menu label={projectName(w) + " 的项目选项"} className="icon project-menu" trigger={<Ellipsis />}>
              <div className="menu-caption path">{w.realPath}</div>
              <button onClick={() => openDialog({ kind: "project", project: w })}><Pencil />重命名项目</button>
              <button disabled={active} title={active ? "请先切换到其他项目" : undefined}
                onClick={() => openDialog({ kind: "remove", project: w })}><Unlink />从列表移除</button>
            </Menu>
          </div>
          {expanded && <div className="task-list">
            {tasks.length === 0 && <button className="empty-task" onClick={() => choose()}><Plus />添加第一个任务</button>}
            {tasks.map((c, index) => {
              const label = statusLabel(c, state);
              const current = c.id === selected?.id;
              const busy = label === "执行中";
              const needsHelp = label === "待确认" || label === "待核实" || label === "待追加";
              if (index >= 8 && !showAll && !busy && !current && !needsHelp) return null;
              return <div key={c.id} className={"nav-row task-row" + (current ? " selected" : "")}>
                <button className="task" data-testid="conversation" aria-current={current ? "page" : undefined}
                  title={c.title + (label ? " · " + label : "")} onClick={() => choose(c)}>
                  <span className="ellipsis">{c.title}</span>
                  {label === "待追加" || label === "已暂停" ? <span className="amber task-budget-status">{label}</span>
                    : needsHelp || label === "执行失败"
                    ? <CircleAlert className={needsHelp ? "amber" : "red"} aria-label={label} />
                    : busy ? <span className="spinner" aria-label="执行中" />
                      : <span className="age">{relativeTime(c.updatedAt)}</span>}
                </button>
                <Menu label={c.title + " 的选项"} testId="conversation-menu" className="icon task-menu" trigger={<Ellipsis />}>
                  <button onClick={() => openDialog({ kind: "rename", task: c })}><Pencil />重命名</button>
                  <button disabled={busy || needsHelp} onClick={() => editTask(c, { archived: true })}><Archive />归档</button>
                </Menu>
              </div>;
            })}
            {tasks.length > 8 && <button className="show-more" onClick={() => setShowAll(!showAll)}>
              {showAll ? "收起" : "查看更多"}</button>}
          </div>}
        </section>;
      })}
    </div>
    <nav className="sidebar-bottom">
      <button className="nav-item" onClick={() => openDialog({ kind: "search", archived: true })}><ArchiveRestore />已归档</button>
      <button className="nav-item" data-testid="inspect" onClick={inspect}><SquareTerminal />执行检查器</button>
      <button className="nav-item" onClick={() => openDialog({ kind: "settings" })}><Settings2 />设置</button>
    </nav>
  </aside>;
}

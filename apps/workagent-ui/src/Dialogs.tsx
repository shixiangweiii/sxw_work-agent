import { useState, type FormEvent } from "react";
import { ArchiveRestore, ChevronRight, Folder, MessageSquare, Monitor, Moon, Search, Sun } from "lucide-react";
import type { UiConversation, UiStateResponse, UiWorkspace } from "../../web-api.js";
import { api, errorText, projectName } from "./api.js";
import { Foot, Modal } from "./controls.js";
import { relativeTime, statusLabel, type Dialog } from "./Sidebar.js";
import { ExecutionSettings, readExecution } from "./BudgetControls.js";
import "./dialogs.css";

interface DialogProps {
  dialog: Dialog;
  close: () => void;
  state: UiStateResponse;
  choose: (task?: UiConversation) => void;
  reload: () => Promise<unknown>;
  showWarnings: (warnings: string[]) => void;
}

function useSubmit(close: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cancel = () => { if (!busy) close(); };
  async function submit(run: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await run();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, cancel, submit, clearError: () => setError(""), error: error && <p className="dlg-error" role="alert">{error}</p> };
}

const workspacePath = (id: string) => "/api/workspaces/" + encodeURIComponent(id);
const taskPath = (id: string) => "/api/conversations/" + encodeURIComponent(id);
const absolutePath = (path: string) => path.startsWith("/") || path.startsWith("~/");

function NewProject({ state, close, reload, choose, showWarnings }: DialogProps) {
  const [name, setName] = useState("");
  const [root] = useState(() => state.preferences.projectRoot);
  const [custom, setCustom] = useState<string>();
  const { busy, cancel, submit, error } = useSubmit(close);
  const label = name.trim();
  // 默认路径只接受单个目录名。用户可以直接输入另一个完整路径打开已有项目。
  const auto = custom === undefined;
  const badName = auto && (label.includes("/") || label === "." || label === "..");
  const path = custom ?? (label && !badName ? root.replace(/\/+$/, "") + "/" + label : "");
  const existing = state.workspaces.find((w) => w.realPath === path.trim());
  const running = state.runs.some((run) => run.liveInThisProcess);
  const invalid = badName || !absolutePath(path.trim()) || running;
  function save(event: FormEvent) {
    event.preventDefault();
    if (invalid) return;
    void submit(async () => {
      const created = await api<{ workspace: UiWorkspace; warnings: string[] }>("/api/workspaces", {
        method: "POST", body: { path: path.trim(), name: label || undefined },
      });
      const warnings = [...created.warnings];
      try {
        const result = await api<{ warning?: string }>(workspacePath(created.workspace.id) + "/activate", { method: "POST" });
        if (result.warning) warnings.push(result.warning);
      } catch (e) {
        await reload();
        showWarnings(warnings);
        throw new Error("项目已加入列表，但未能切换。 " + errorText(e));
      }
      await reload();
      choose();
      showWarnings(warnings);
      close();
    });
  }

  return <Modal title="新建或打开项目" close={cancel}>
    <form onSubmit={save}>
      <div className="dlg-body">
        <label className="dlg-field">项目名称
          <input data-testid="project-name" data-focus value={name} onChange={(e) => setName(e.target.value)}
            maxLength={120} placeholder="例如，设计评审" autoComplete="off" disabled={busy} />
        </label>
        <label className="dlg-field">本地项目路径
          <input data-testid="project-path" value={path} onChange={(e) => setCustom(e.target.value)}
            placeholder={root + "/项目名称"} autoComplete="off" spellCheck={false} disabled={busy} />
        </label>
        <div className="dlg-help">
          {existing ? <p>将打开已有项目「{projectName(existing)}」。填写新名称会同步更新列表中的名称。</p>
            : <p>可粘贴已有文件夹的完整路径。目录不存在时将自动创建，Atlas 会在此目录中读写文件。</p>}
          {!auto && <button type="button" disabled={busy} onClick={() => setCustom(undefined)}>按名称生成路径</button>}
        </div>
        {running && <p className="dlg-warning">当前有任务正在执行，请等待结束或停止任务后再切换项目。</p>}
        {badName && <p className="dlg-error">项目名称不能用作目录名，请修改名称或单独填写路径。</p>}
        {path && !absolutePath(path.trim()) && <p className="dlg-error">请填写以 / 或 ~/ 开头的路径。</p>}
        {error}
      </div>
      <Foot close={cancel} submit={existing ? "打开项目" : "创建并打开"} disabled={busy || invalid} testId="project-submit" />
    </form>
  </Modal>;
}

function Rename({ dialog, close, reload, state, showWarnings }: DialogProps) {
  const project = dialog.kind === "project" ? dialog.project : undefined;
  const task = dialog.kind === "rename" ? dialog.task : undefined;
  const [name, setName] = useState(project ? projectName(project) : task?.title || "");
  const { busy, cancel, submit, error } = useSubmit(close);
  const label = project ? "项目" : "任务";
  function save(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    void submit(async () => {
      if (project) {
        // 复用登记接口按真实目录更新名字，避免切换项目或移动本地文件。
        const result = await api<{ warnings: string[] }>("/api/workspaces", {
          method: "POST", body: { path: project.realPath, name: name.trim() },
        });
        if (result.warnings.length) showWarnings(result.warnings);
      } else if (task) {
        await api(taskPath(task.id), {
          method: "PATCH", body: { activeWorkspaceId: state.activeWorkspaceId, title: name.trim() },
        });
      }
      await reload();
      close();
    });
  }
  return <Modal title={"重命名" + label} close={cancel}>
    <form onSubmit={save}>
      <div className="dlg-body">
        <label className="dlg-field">{label}名称
          <input data-focus data-testid="rename-input" value={name} onChange={(e) => setName(e.target.value)}
            onFocus={(e) => e.target.select()} maxLength={120} autoComplete="off" disabled={busy} />
        </label>
        {project && <div className="dlg-help"><p>仅修改显示名称，目录保持不变。</p><p>{project.realPath}</p></div>}
        {error}
      </div>
      <Foot close={cancel} submit="保存" disabled={busy || !name.trim()} testId="rename-submit" />
    </form>
  </Modal>;
}

function RemoveProject({ project, close, reload }: DialogProps & { project: UiWorkspace }) {
  const { busy, cancel, submit, error } = useSubmit(close);
  return <Modal title="从列表移除项目？" close={cancel}>
    <form onSubmit={(event) => {
      event.preventDefault();
      void submit(async () => {
        await api(workspacePath(project.id), { method: "DELETE" });
        await reload();
        close();
      });
    }}>
      <div className="dlg-body">
        <div className="dlg-project"><Folder size={17} /><div>{projectName(project)}<p>{project.realPath}</p></div></div>
        <p>本地文件和任务记录都会保留。重新打开这个目录即可找回项目。</p>
        {error}
      </div>
      <Foot close={cancel} submit="从列表移除" danger disabled={busy} />
    </form>
  </Modal>;
}

function SearchTasks({ dialog, state, close, choose, reload }: DialogProps) {
  const [query, setQuery] = useState("");
  const { busy, cancel, submit, error } = useSubmit(close);
  const archived = dialog.kind === "search" && dialog.archived;
  const project = state.workspaces.find((p) => p.id === state.activeWorkspaceId);
  const text = query.trim().toLocaleLowerCase();
  const hits = state.conversations.filter((task) =>
    (!archived || task.archived) && task.title.toLocaleLowerCase().includes(text));
  function open(task: UiConversation) {
    choose(task);
    close();
  }
  function restore(task: UiConversation) {
    void submit(async () => {
      await api(taskPath(task.id), { method: "PATCH", body: { activeWorkspaceId: state.activeWorkspaceId, archived: false } });
      await reload();
    });
  }

  return <Modal title={archived ? "已归档的任务" : "搜索任务"} close={cancel} wide>
    <div className="dlg-body dlg-search">
      <label className="dlg-filter">
        <Search size={17} />
        <input data-focus data-testid="search-input" placeholder={archived ? "按标题搜索已归档任务" : "按标题搜索，包括已归档任务"}
          type="search" aria-label="搜索任务标题" value={query} autoComplete="off" onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !hits.length || busy) return;
            if (e.key === "Enter") open(hits[0]!);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              e.currentTarget.closest("dialog")?.querySelector<HTMLButtonElement>(".dlg-hit")?.focus();
            }
          }} />
      </label>
      <div className="dlg-scope">{project && projectName(project)} · {hits.length} 项</div>
      {error}
      <div className="dlg-results" onKeyDown={(event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".dlg-hit"));
        const index = rows.indexOf(event.target as HTMLButtonElement);
        if (index === 0 && event.key === "ArrowUp") event.currentTarget.closest("dialog")?.querySelector("input")?.focus();
        else rows[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
      }}>
        {hits.map((task) => <div key={task.id} className="dlg-row">
          <button className="dlg-hit" data-testid="search-item" disabled={busy} title={task.title} onClick={() => open(task)}>
            <MessageSquare size={15} />
            <span>{task.title}</span>
            <small>{task.archived ? "已归档" : statusLabel(task, state) || relativeTime(task.updatedAt)}</small>
          </button>
          {task.archived && <button className="icon" title="取消归档" aria-label={"取消归档 " + task.title}
            onClick={() => restore(task)} disabled={busy}><ArchiveRestore size={16} /></button>}
        </div>)}
        {!hits.length && <p className="dlg-empty">{text ? "没有匹配的任务" : archived ? "这个项目还没有归档任务" : "这个项目还没有任务"}</p>}
      </div>
    </div>
  </Modal>;
}

const themes = [
  { name: "跟随系统", value: "system", Icon: Monitor },
  { name: "浅色", value: "light", Icon: Sun },
  { name: "深色", value: "dark", Icon: Moon },
];

function Settings({ state, close, reload }: DialogProps) {
  const [theme, setTheme] = useState<string>(state.preferences.theme);
  const [root, setRoot] = useState(() => state.preferences.projectRoot);
  const [initial, setInitial] = useState(state);
  const stale = initial.service.budgetVersion !== state.service.budgetVersion;
  const [developerMode, setDeveloperMode] = useState(!!state.preferences.developerMode);
  const { service } = state;
  const project = state.workspaces.find((p) => p.id === state.activeWorkspaceId);
  const { busy, cancel, submit, error, clearError } = useSubmit(close);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (stale) return;
    const form = new FormData(event.currentTarget);
    void submit(async () => {
      if (!absolutePath(root.trim())) throw new Error("请填写以 / 或 ~/ 开头的目录。");
      const execution = readExecution(form, initial.service);
      try {
        await api("/api/preferences", { method: "PUT", body: {
          theme, developerMode, projectRoot: root.trim(), execution,
          expectedBudgetVersion: initial.service.budgetVersion,
        } });
      } finally {
        await reload();
      }
      close();
    });
  }
  return <Modal title="设置" close={cancel} wide>
    <form onSubmit={save}>
      <div className="dlg-body dlg-settings">
        <div role="group" aria-label="外观" className="dlg-appearance">
          <span>外观</span>
          <div>{themes.map(({ name, value, Icon }) =>
            <button key={value} type="button" aria-pressed={theme === value} onClick={() => setTheme(value)}>
              <Icon size={15} />{name}
            </button>)}</div>
        </div>
        <label className="dlg-field">新项目默认目录
          <input value={root} onChange={(event) => setRoot(event.target.value)} spellCheck={false} autoComplete="off" />
        </label>
        <div className="dlg-help">
          <p>偏好保存在本机。已有项目不会移动。</p>
          {root !== state.defaultProjectRoot && <button type="button" onClick={() => setRoot(state.defaultProjectRoot)}>恢复默认目录</button>}
        </div>
        <label className="dlg-debug"><input type="checkbox" checked={developerMode}
          onChange={(e) => setDeveloperMode(e.target.checked)} />
          开发者模式
          <span>在对话中显示执行编号、调用次数和 Token 用量。</span>
        </label>
        <div className="dlg-details">
          <ExecutionSettings key={initial.service.budgetVersion} service={initial.service} execution={initial.preferences.execution} />
          <details>
            <summary><ChevronRight />项目与运行环境</summary>
            <dl>
              <dt>当前项目</dt><dd>{project && projectName(project)}</dd>
              <dt>项目目录</dt><dd>{service.workspaceRoot}</dd>
              <dt>数据库</dt><dd>{service.dbPath}</dd>
              <dt>执行记录</dt><dd>{service.traceDir}</dd>
              <dt>审批模式</dt><dd>{service.approvalMode}</dd>
              <dt>执行权限</dt><dd>{service.executionPrivilege === "UNRESTRICTED" ? "无沙箱" : "沙箱内"}</dd>
              <dt>文件读取</dt><dd>{service.readScope === "workspace" ? "仅工作区" : "允许工作区外路径"}（文件工具，不含 Shell、MCP）</dd>
              <dt>可用工具</dt><dd>{service.toolNames.join("、") || "无"}</dd>
            </dl>
            {service.notices.map((notice, i) => <p key={i} className="dlg-warning">{notice.text} {notice.detail}</p>)}
          </details>
          <details>
            <summary><ChevronRight />模型与端点</summary>
            <dl>
              <dt>默认模型</dt><dd>{service.modelId}</dd>
              <dt>默认端点</dt><dd>{service.endpoint} · {service.endpointHost}</dd>
              <dt>端点配置</dt><dd>{service.profileId}</dd>
            </dl>
            {service.modelOptions.map((option) => <div key={option.endpoint + "/" + option.modelId} className="dlg-model">
              <strong>{option.label} · {option.modelId}</strong>
              <p>{option.available ? option.profileId + " · " + option.confidence : option.reason}</p>
              {option.available && option.notices.map((notice, i) => <p key={i}>{notice.text} {notice.detail}</p>)}
            </div>)}
          </details>
        </div>
        {stale ? <div role="alert" className="dlg-warning">
          默认预算已在其他页面修改。载入新值会替换此处尚未保存的预算。
          <button type="button" className="text-button" onClick={() => { clearError(); setInitial(state); }}>载入最新预算</button>
        </div> : error}
      </div>
      <Foot close={cancel} submit="保存" disabled={busy || stale || !root.trim()} />
    </form>
  </Modal>;
}

export function Dialogs(props: DialogProps) {
  const { dialog } = props;
  switch (dialog.kind) {
    case "project": return dialog.project ? <Rename {...props} /> : <NewProject {...props} />;
    case "rename": return <Rename {...props} />;
    case "remove": return <RemoveProject {...props} project={dialog.project} />;
    case "search": return <SearchTasks {...props} />;
    case "settings": return <Settings {...props} />;
  }
}

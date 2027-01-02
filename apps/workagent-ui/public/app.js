import { el, clear, truncate } from "./inspector-dom.js";
import { renderTimeline } from "./timeline.js";
import { createAuditLifecycle } from "./model-audit-view.js";
import { AXIS_LABEL, coreBudgetPresentation, fmt, outcomePresentation, unfmt } from "./summary-presentation.js";
import {
  TRACE_FILTERS, buildTracePresentation, traceBoundarySummary, traceClip, traceDuration, traceEventMatches,
  traceGroupMatches, traceJson, traceRefreshInPlaceAllowed, traceResponseCanCommit, traceScrollAfterRefresh,
  traceStatsEquation, traceTurnMatches, traceUnknownLineMatches,
} from "./trace-presentation.js";

// 原生 ES 模块直接由本地服务提供，运行数据只来自 HTTP 与 SSE，模型内容用文本节点展示。

// ═══════════════════════════════════════════════════════════ 会话 Token

/**
 * Token 从 URL 拿一次就从地址栏抹掉，转存 sessionStorage。
 *
 * 抹掉是因为地址栏会进浏览器历史、会被截图、会被贴进 issue；
 * 用 sessionStorage 而不是 localStorage 是因为它是**会话级**的
 * （§22.6 的原话），关掉标签页就没了，与服务端「进程重启换一个」对齐。
 */
const TOKEN = (() => {
  const u = new URL(location.href);
  const fromUrl = u.searchParams.get("t");
  if (fromUrl) {
    sessionStorage.setItem("atlas_token", fromUrl);
    u.searchParams.delete("t");
    history.replaceState(null, "", u.pathname + u.search);
    return fromUrl;
  }
  return sessionStorage.getItem("atlas_token") || "";
})();

const S = {
  service: null,
  workspaces: [],
  activeWorkspaceId: "",
  execution: null,
  checkpointPanel: null,
  lastCheckpoint: "",
  incompatible: false,
  runs: [],
  runId: "",
  detail: null,
  pending: [],
  tab: "timeline",
  /** 展开状态按投影项 id 记 —— 全量重取后据此复原（见 projection.ts 结尾）。 */
  expanded: new Set(),
  stream: "",
  sse: null,
  refreshTimer: 0,
  /** Trace Inspector 的交互状态。换 Run 时重置，同一 Run 刷新时保留。 */
  traceUi: createTraceUi(""),
  /** 模型审计正文只放内存；换 Run/workspace 时连同在途请求一起清掉。 */
  modelAuditUi: createModelAuditUi(""),
};

const { bindModelAuditView, loadModelInvocationAudit } = createAuditLifecycle(S, api, renderModelAuditPanel);

function createModelAuditUi(runId) {
  return { runId, revision: 0, expanded: new Set(), entries: new Map() };
}

function disposeModelAuditViewer() {
  const ui = S.modelAuditUi;
  ui.revision += 1;
  for (const entry of ui.entries.values()) {
    if (entry.controller) entry.controller.abort();
    entry.view = null;
  }
  ui.entries.clear();
  ui.expanded.clear();
}

function createTraceUi(runId) {
  return {
    runId,
    mode: "turns",
    filter: "all",
    query: "",
    showStream: false,
    expanded: new Set(),
    touched: new Set(),
    presentation: null,
    dom: null,
    loadRevision: 0,
    paintRevision: 0,
    searchTimer: 0,
    composing: false,
  };
}

/**
 * 离开 Trace 或切换 Run 时只释放瞬时资源，保留同一 Run 的筛选与展开选择。
 * revision 同时作废仍在飞行的请求，避免旧响应落到之后重新挂载的外壳上。
 */
function disposeTraceInspector() {
  const ui = S.traceUi;
  clearTimeout(ui.searchTimer);
  ui.searchTimer = 0;
  ui.composing = false;
  ui.loadRevision += 1;
  ui.paintRevision += 1;
  ui.dom = null;
}

// ═══════════════════════════════════════════════════════════════ DOM

function toast(msg, bad) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.className = bad ? "toast bad" : "toast";
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 4200);
}

// ═══════════════════════════════════════════════════════════════ API

async function api(path, opts) {
  const res = await fetch(path, {
    method: (opts && opts.method) || "GET",
    cache: opts && opts.cache,
    signal: opts && opts.signal,
    headers: Object.assign(
      { Authorization: "Bearer " + TOKEN },
      opts && opts.body ? { "Content-Type": "application/json" } : {},
    ),
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) throw new Error(data.error || res.status + " " + res.statusText);
  return data;
}

// ═══════════════════════════════════════════════════════════ 顶栏与列表

function renderModelOptions(service) {
  const picker = document.getElementById("runmodel");
  // 候选项随服务启动冻结，后台刷新时保留草稿和正在展开的菜单。
  if (picker.options.length) return;
  for (const model of service.modelOptions) {
    const label = model.label + " · " + model.modelId;
    const isDefault = model.endpoint === service.endpoint;
    const option = new Option(
      model.available ? label : label + "（" + model.reason + "）",
      JSON.stringify({ endpoint: model.endpoint, modelId: model.modelId }),
      isDefault,
      isDefault,
    );
    option.disabled = !model.available;
    picker.add(option);
  }
}

function renderModelInfo() {
  const picker = document.getElementById("runmodel");
  const model = S.service?.modelOptions[picker.selectedIndex];
  document.getElementById("effort-choice").hidden = !model?.supportsThinkingEffort;
  const info = document.getElementById("runmodelinfo");
  info.textContent = model?.available
    ? [model.profileId + " · " + model.confidence, ...model.notices.map((n) => n.text)].join("\n")
    : model?.reason || "";
}

const skillCommand = (name) => name === "goal" ? "$goal" : "/" + name;

// 白盒只定位草稿里的点名区，名称和权限由服务端在启动时统一校验。
function skillPrefix(task) {
  const names = new Set();
  let end = 0;
  for (const match of task.matchAll(/\S+/gu)) {
    const word = match[0];
    if (word === "/goal" || !(word.startsWith("/") || (S.service?.skills && word.startsWith("$")))) break;
    const name = word.slice(1).normalize("NFKC");
    if (!/^[\p{L}\p{N}-]+$/u.test(name)) break;
    names.add(name);
    end = match.index + word.length;
  }
  return { names, end };
}

function renderSkillOptions() {
  const picker = document.getElementById("skill-insert");
  const skills = S.service?.skills;
  picker.hidden = !skills?.length || document.getElementById("meeting").checked;
  // 服务只给启动工作区提供技能。保持展开中的菜单，切项目时清掉选项。
  if (!skills?.length) return clear(picker);
  if (picker.options.length) return;
  picker.add(new Option("插入技能名 · 不指定时由模型选择", ""));
  for (const skill of skills) picker.add(new Option(skillCommand(skill.name) + " · " + truncate(skill.description, 80), skill.name));
}

function renderService() {
  const box = document.getElementById("svcinfo");
  clear(box);
  const s = S.service;
  if (!s) return;
  const item = (label, value, cls) =>
    el("span", { class: cls || "" }, [label + " ", el("b", { text: value })]);
  box.appendChild(item("默认端点", s.endpoint + "（" + s.endpointHost + "）"));
  box.appendChild(item("服务默认模型", s.modelId));
  syncGoal();
  if (!s.meetingTask && document.getElementById("meeting").checked) setMeeting(false);
  renderModelOptions(s);
  renderModelInfo();
  renderSkillOptions();
  // 固定开销由工具注册表估算，考虑短工具基线、枚举、描述与嵌套声明。
  // 它是随时可读的过拟合警报 ——「一个 Case 一套工具」会直接反映在这个数字上。
  box.appendChild(item("工具", s.toolNames.length + " 个 / 起步价 ≈ " + s.fixedOverheadTokens + " token"));
  box.appendChild(item("workspace", s.workspaceRoot));
  /**
   * ── 两条档位轴的常驻徽章（ADR-0012）────────────────────────────────────
   *
   * 【定】档位必须**一直看得见**，不是提交任务时看一眼就算了。
   *
   * AUTO 档最危险的形态不是"批准了不该批准的"，是**忘了自己开着它** ——
   * 一个昨天为了打包图片开的 AUTO，今天跑一句"清理一下这个目录"。
   * 徽章是这件事唯一会说话的地方。
   *
   * 【定】读 `approvalModeId` / `executionPrivilege` 这两个机器字段，
   * **不解析** `approvalMode` 那句人话 —— 那句话为了读着顺改一个字，
   * 徽章就会静默停在错误的位置上。
   */
  box.appendChild(
    item(
      "项目审批",
      s.approvalModeId === "AUTO"
        ? "AUTO（逐次人工确认仍生效）"
        : s.approvalModeId === "CONFIRM"
          ? "需要审批的操作逐次确认"
          : "默认",
      s.approvalModeId === "AUTO" ? "warn" : "",
    ),
  );
  box.appendChild(
    item(
      "执行",
      s.executionPrivilege === "UNRESTRICTED" ? "UNRESTRICTED（无沙箱）" : "沙箱内",
      s.executionPrivilege === "UNRESTRICTED" ? "warn" : "",
    ),
  );
  /**
   * 【定】它排在 notices 之前，而且**不是** notices 的一条。
   * notices 是装配期的提示流水，会被划过去；这一条描述的是
   * 「此刻这台机器上没有闸门」，那不是一次性通知。
   */
  if (s.fullAccessWarning) box.appendChild(item("⚠️", s.fullAccessWarning, "warn"));
  box.appendChild(item("文件读取", (s.readScope ?? "未记录") + "（不含 Shell、MCP）"));
  if (s.elevatedRunId) {
    const scope = commandScope();
    box.appendChild(item("本次临时自动批准一般操作，逐次人工确认仍生效", s.elevatedRunId, "warn"));
    box.appendChild(el("button", { text: "撤销临时授权", onclick: async () => {
      try {
        await api("/api/runs/" + encodeURIComponent(s.elevatedRunId) + "/revoke-elevation", { method: "POST", body: scope });
      } catch (error) {
        toast(error.message, true);
      }
      await refresh();
    } }));
  }
  /**
   * ── notice 的两层：`text` 常驻，`detail` 折叠 ──────────────────────────
   *
   * 【定】切分由**服务端的字段**决定，界面**不解析** `text` 里的换行。
   * 这与几行之上那条「读 `approvalModeId` 这个机器字段、不解析
   * `approvalMode` 那句人话」是同一条纪律，只是换了个方向：
   * 那边怕的是徽章停在错误档位，这边怕的是**该常驻的那句话被折进去**。
   *
   * 具体到 MCP 那条 notice：折进去的会是「⚠️ 输出目录固定在 …」，
   * 而 Run `run_6c3fec671ceb` 就是踩它翻的 —— `browser_evaluate` 把 32 张图的
   * base64 写进了 MCP 自己的输出目录，下一轮 `run_shell` 在 Run 的 workspace 里
   * `cat` 同一个相对路径，`No such file or directory`。
   */
  for (const n of s.notices || []) {
    box.appendChild(item("⚠️", n.text, "warn"));
    if (!n.detail) continue;
    box.appendChild(
      el("details", {}, [
        el("summary", { text: "详情" }),
        el("div", { class: "body", text: n.detail }),
      ]),
    );
  }

  // 提交栏那个选择器要跟着服务端的真实档位走 —— 它是同一个开关的第二个入口，
  // 显示成别的值就等于界面上有两个互相矛盾的"当前档位"。
  const picker = document.getElementById("approvalmode");
  if (picker && s.approvalModeId) picker.value = s.approvalModeId;
  renderBudgetFields();
}

/**
 * 「新任务」栏里的逐 Run 预算覆盖。
 *
 * 【定】输入框由服务端的 `budgetDefaults` 生成，**不在这里硬编码一份轴表**。
 * 那份默认值一路来自 Runtime 的 `readBudgetAxes`（唯一的表）——
 * 自己列一份的后果是「表单说默认 20，实际在 30 撞墙」，
 * 而那种不一致在绿灯下完全看不出来。
 */
function toggleBudgetMode() {
  const unlimited = document.getElementById("budgetmode").value === "UNLIMITED";
  const guard = document.getElementById("budgetguard");
  guard.disabled = !unlimited;
  guard.checked = unlimited ? S.service.longGuardFailures : true;
  document.getElementById("budgetlong").hidden = !unlimited;
  document.getElementById("budgetbox").hidden = unlimited;
  for (const input of document.querySelectorAll("#budgetfields input")) input.disabled = unlimited;
}

function renderBudgetFields() {
  const box = document.getElementById("budgetfields");
  const service = S.service;
  // 后台刷新不能擦掉用户尚未发送的预算草稿。
  const key = S.activeWorkspaceId + "/" + service.budgetVersion;
  if (box.dataset.budgetKey === key) return;
  if (box.dataset.budgetKey && box.querySelector("input:valid:not(:placeholder-shown)")) {
    toast("预算默认值或工作区已变更，请重新核对本次预算。", true);
  }
  box.dataset.budgetKey = key;
  clear(box);
  const sourceNames = { BUILTIN: "内置", GLOBAL: "全局", STARTUP: "启动参数" };
  const execution = S.execution;
  document.getElementById("budgetmode").value = service.budgetMode;
  document.getElementById("budgetsource").textContent =
    "默认" + (service.budgetMode === "UNLIMITED" ? "长任务" : "标准") + "（" +
    sourceNames[service.budgetModeSource] + "） · 标准预算用尽时" +
    (service.onBudgetExhausted === "ASK_USER" ? "询问" : "结束") + " · 预警 " +
    Number((execution.softLimitRatio * 100).toPrecision(12)) + "%";
  for (const a of service.budgetDefaults) {
    const label = (AXIS_LABEL[a.axis] || a.axis) + (a.unit === "ms" ? "（秒）" : "");
    const dflt = sourceNames[a.source] + " " + (a.limit === undefined ? "未设上限" : fmt(a.limit, a.unit));
    const step = a.unit === "ms" ? "0.001" : "1";
    box.appendChild(
      el("div", {}, [
        el("label", { for: "bud_" + a.axis, text: label }),
        el("input", {
          id: "bud_" + a.axis, type: "number", min: step, step,
          "data-axis": a.axis, "data-unit": a.unit, placeholder: dflt,
        }),
      ]),
    );
  }
  box.appendChild(el("p", { class: "hint", text: "仅影响本次提交。已暂停的任务请从预算页追加。" }));
  toggleBudgetMode();
}
document.getElementById("budgetmode").addEventListener("change", toggleBudgetMode);

/**
 * 读表单里填了值的那几条，转成 `POST /api/runs` 的 `budgets`（按 axis id）。
 *
 * 单位换算走 `unfmt()`（`fmt` 的逆，就写在 `fmt` 旁边）。
 */
function readBudgetInputs() {
  const box = document.getElementById("budgetfields");
  if (!box) return undefined;
  const out = {};
  for (const input of box.querySelectorAll("input[data-axis]")) {
    const raw = input.value.trim();
    if (raw === "") continue; // 【定】空 = 没说 = 用默认值，不是 0
    out[input.getAttribute("data-axis")] = unfmt(Number(raw), input.getAttribute("data-unit"));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 工作空间选择器。
 *
 * 【定】把 **dbPath** 也显示出来。它是「这个 workspace 的 Run 存在哪」的唯一
 * 事实，而阶段 4 收口批刚因为「`--db` 与 `--workspace` 分开、同一个库里躺着
 * 不同目录的 Run」吃过一次亏（S4-5）。摆在眼前，那种错配一眼就能看见。
 */
function renderWorkspaces() {
  const picker = document.getElementById("wspicker");
  const pathLine = document.getElementById("wspath");
  clear(picker);
  for (const w of S.workspaces) {
    const opt = el("option", { value: w.id, text: w.name + "　" + w.realPath });
    if (w.id === S.activeWorkspaceId) opt.selected = true;
    picker.appendChild(opt);
  }
  if (S.workspaces.length === 0) {
    picker.appendChild(el("option", { text: "（还没有登记任何工作空间）" }));
  }
  const active = S.workspaces.find((w) => w.id === S.activeWorkspaceId);
  clear(pathLine);
  if (active) {
    pathLine.appendChild(el("div", { text: active.realPath }));
    pathLine.appendChild(el("div", { class: "muted", text: "库 " + active.dbPath }));
    pathLine.appendChild(el("div", { class: "muted", text: "Trace " + active.traceDir }));
  }
}

// 切换与提交共享一个短锁，避免界面已经选了 B 而服务器仍在 A 受理请求。
let pendingWorkspaceAction = false;
function lockWorkspace(locked) {
  pendingWorkspaceAction = locked || S.incompatible;
  for (const id of ["wspicker", "wsnew", "startbtn", "meeting", "goal-toggle", "task", "runmodel", "skill-insert"]) {
    document.getElementById(id).disabled = pendingWorkspaceAction;
  }
}
// 先同步撤掉旧内容和所有可操作控件，再发新请求。详情慢或失败时，旧审批也不能留在新标题下。
function clearRunSelection() {
  clearTimeout(S.refreshTimer);
  S.refreshTimer = 0;
  if (S.sse) S.sse.close();
  S.sse = null;
  disposeTraceInspector();
  disposeModelAuditViewer();
  S.runId = "";
  S.detail = null;
  S.pending = [];
  S.lastCheckpoint = "";
  S.checkpointPanel = null;
  S.stream = "";
  S.expanded.clear();
  renderPending();
  document.getElementById("runview").hidden = true;
  for (const id of ["runbar", "tabs", "view"]) clear(document.getElementById(id));
  document.getElementById("empty").hidden = false;
}
function clearWorkspaceSelection() {
  clearRunSelection();
  clear(wsWarn);
  // 另一标签页切换也走这里。原任务草稿和会后跟进切换前的备份均不得带到新目录。
  if (document.getElementById("meeting").checked) setMeeting(false);
  freeTask = "";
  document.getElementById("task").value = "";
  syncGoal();
  document.getElementById("startstate").textContent = "";
  const picker = document.getElementById("runmodel");
  const initial = Array.from(picker.options).find((o) => o.defaultSelected);
  if (initial) picker.value = initial.value;
  document.getElementById("back-to-atlas").href = "/";
}
async function switchWorkspace(id) {
  if (!id || id === S.activeWorkspaceId || pendingWorkspaceAction) return;
  lockWorkspace(true);
  try {
    const r = await api("/api/workspaces/" + encodeURIComponent(id) + "/activate", { method: "POST" });
    clearWorkspaceSelection();
    await refresh();
    /**
     * 【定】warning 要用**错误样式**显示，虽然切换是成功的。
     *
     * 它说的是「MCP 的工作目录没有跟着切」——一个不说出来就完全看不见、
     * 只会表现为「文件莫名其妙读不到」的事实。用普通 toast 一闪而过，
     * 等于没说。
     */
    if (r && r.warning) toast(r.warning, true);
    else toast("已切换工作空间");
  } catch (err) {
    // 有 Run 在跑时服务端回 409 —— 那是一个用户能自己解决的冲突，如实转述。
    toast(err.message, true);
    renderWorkspaces(); // 把下拉框拨回真正激活的那个
  } finally {
    lockWorkspace(false);
  }
}

function renderRuns() {
  const list = document.getElementById("runlist");
  clear(list);
  for (const r of S.runs) {
    const li = el(
      "li",
      { class: r.runId === S.runId ? "active" : "", onclick: () => selectRun(r.runId) },
      [
        el("div", {}, [
          el("span", { class: "rid", text: r.runId }),
          " ",
          el("span", { class: "status " + r.status, text: r.status }),
          r.liveInThisProcess ? el("span", { class: "chip ok", text: "在跑" }) : null,
        ]),
        el("div", { class: "rtask", text: r.task }),
        el("div", {
          class: "muted",
          text:
            "创建 " + new Date(r.createdAt).toLocaleString() +
            " · 更新 " + new Date(r.updatedAt).toLocaleString(),
        }),
      ],
    );
    list.appendChild(li);
  }
  if (S.runs.length === 0) list.appendChild(el("li", { class: "muted", text: "（库里还没有 Run）" }));
}

// ═══════════════════════════════════════════════════════════ Run 视图

/**
 * 哪些状态可以 resume。
 *
 * 【定】与 Runtime 的生命周期闸门口径一致（facade 拒绝 COMPLETED / FAILED）。
 * 【定】UI **不拥有**这个判断（§5.2「合法状态迁移不由 UI 拥有」）——
 * 它只是不去点一个必错的按钮；真正的裁决仍然在 Runtime，点了照样会被拒。
 */
const RESUMABLE = ["RUNNING", "PAUSED", "CANCELLED", "RECOVERY_REQUIRED",
  "WAITING_FOR_APPROVAL", "WAITING_FOR_INTERACTION"];

const TABS = [
  ["timeline", "时间线"],
  ["turns", "逐轮解剖"],
  ["budget", "预算"],
  ["artifacts", "产物"],
  ["trace", "Trace"],
  ["recovery", "恢复"],
];

function renderRunbar() {
  const bar = document.getElementById("runbar");
  clear(bar);
  const d = S.detail;
  if (!d) return;

  bar.appendChild(el("span", { class: "rid", text: d.runId }));
  bar.appendChild(el("span", { class: "status " + d.status, text: d.status }));
  /**
   * 【定】「盘上的状态」与「本进程里有没有人在跑」是**两个事实**，分开显示。
   *
   * 决 6：Layer 2 不得把看起来不对的状态「修正」成 FAILED —— 那会让它成为
   * 第二个状态推进者。所以这里如实说两句，让人自己得出「上次崩了」。
   */
  if (!d.parentRunId && !d.liveInThisProcess && d.status === "RUNNING") {
    bar.appendChild(
      el("span", { class: "chip warn", text: "本进程没有在跑它（上次可能崩了，可以 resume）" }),
    );
  }
  bar.appendChild(el("span", { class: "task", text: d.task }));

  const actions = el("div", { class: "actions" }, []);
  // 【定】命令带上**渲染这一刻**的 runId，不读全局 S.runId。
  // `selectRun()` 先改全局再异步刷新，中间那一小段时间里按钮显示的还是上一个
  // Run，点下去却会发给新的那个 —— 取消 / 插话 / resume 都是有副作用的命令。
  const rid = d.runId;
  if (d.parentRunId) {
    actions.append(
      el("span", { class: "chip", text: "子 Agent · 只读" }),
      el("button", { text: "查看父任务", onclick: () => selectRun(d.parentRunId) }),
    );
  } else if (d.liveInThisProcess) {
    actions.appendChild(
      el("button", { class: "danger", text: "取消", onclick: () => cmd(rid, "/cancel") }, []),
    );
    actions.appendChild(
      el("button", {
        text: "插话",
        onclick: async () => {
          const text = prompt("补充说明将在下一轮送达，可以唤醒等待，进程继续运行。");
          if (text && isGoal(text)) return toast("请在新任务中设置目标，插话只用于补充说明。", true);
          if (text) await cmd(rid, "/interject", { text });
        },
      }),
    );
  } else if (d.status === "BUDGET_REQUIRED") {
    actions.appendChild(el("button", {
      text: "处理待追加预算",
      onclick: () => { S.tab = "budget"; renderTabs(); renderView(); },
    }));
  } else if (d.status === "RECOVERY_REQUIRED") {
    actions.appendChild(el("button", {
      text: "处理恢复决策",
      onclick: () => { S.tab = "recovery"; renderTabs(); renderView(); },
    }));
  } else if (RESUMABLE.includes(d.status)) {
    /**
     * 【定】只对**可恢复**的状态显示 resume。
     *
     * 界面原本对所有非 live 的 Run 都显示它，包括 COMPLETED / FAILED ——
     * 而 Runtime 的生命周期闸门对终态一律抛错（重跑终态 Run 会重复已经结算过的
     * 副作用）。于是这个按钮的语义是「点了必错」，还曾经把服务卡死过。
     * 值域抄 `RunStatus`，与 `--list-runs` 打印的那句提示保持一致。
     */
    const scope = commandScope();
    const resume = el("button", { text: "resume", onclick: () => cmd(rid, "/resume", {}, scope) });
    const context = document.createElement("atlas-resume-context");
    context.configure(d, S.service, (ready) => { resume.disabled = !ready; });
    actions.append(context, resume);
  } else {
    actions.appendChild(
      el("span", { class: "chip", text: "终态，不可 resume（重跑会重复已结算的副作用）" }),
    );
  }
  bar.appendChild(actions);
  if (d.subagents?.length) {
    const picker = el("select", {
      "aria-label": "查看子 Agent", css: { width: "12em", maxWidth: "100%" },
      onchange: () => { if (picker.value) selectRun(picker.value); },
    }, [
      el("option", { value: "", text: "子 Agent · " + d.subagents.length }),
      ...d.subagents.map((child) => el("option", {
        value: child.runId,
        text: (child.outcome?.kind || child.status) +
          (child.receipt ? child.receipt.needsResolution ? " · 仍待处理" : " · 已领取" : "") +
          " · " + child.taskPreview + " · " + child.runId,
      })),
    ]);
    bar.appendChild(picker);
  }
  bar.appendChild(
    el("span", {
      class: "kv",
      text:
        "轨道：transcript " + d.tracks.transcriptEntries + " 条 / 事件 " + d.tracks.events + " 条",
    }),
  );
  bar.appendChild(renderRunSummary(d));

  /**
   * 服务侧驱动这个 Run 时抛出的错误（多半来自 `resume()` 的闸门：端点不一致、
   * 终态 Run、缺恢复决策）。
   *
   * 除了 HTTP 请求本身的失败，后台执行段还可能在 HTTP 应答后抛错。
   * 所以点 resume 的那次 POST 是 200 —— 不显示的话，用户看到的是
   * 「点了没反应」，而错误只存在于服务端一个没人读的字段里。
   */
  if (d.traceWarning) bar.appendChild(el("div", { class: "warn", text: d.traceWarning }));
  if (d.serviceError) {
    bar.appendChild(el("div", { class: "err-banner", text: "服务侧错误：" + d.serviceError }));
  }
}

function elapsed(startedAt) {
  return "已用 " + Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) + " 秒";
}

function renderExecution(result, d) {
  const scope = commandScope();
  const tool = d.timeline.findLast((e) =>
    e.kind === "TOOL_ACTIVITY" && e.attempt && !e.status && e.result === undefined && !e.rejected);
  const attempt = d.status === "RUNNING" && tool?.attempt;
  const clock = (start) => el("span", { "data-clock": start, text: elapsed(start) });
  if (attempt) {
    result.appendChild(el("div", { class: "summary-detail" }, [
      el("strong", { text: attempt.description || tool.toolName }), " · ", clock(attempt.startedAt),
      attempt.timeoutMs ? " · 步骤超时 " + attempt.timeoutMs / 1000 + " 秒" : null,
      attempt.progress ? el("div", { text: attempt.progress.note }) : null,
      attempt.output ? el("div", { text: attempt.output.note }) : null,
      attempt.heartbeatAt !== undefined
        ? el("div", { text: "最近心跳 " + new Date(attempt.heartbeatAt).toLocaleTimeString() }) : null,
    ]));
  }
  for (const job of d.jobs) {
    const foreground = job.actionId === attempt?.actionId;
    result.appendChild(el("div", { class: "summary-detail" }, [
      el("strong", { text: job.id }), " · " + job.status,
      !foreground ? " · " + job.description : null,
      !foreground && job.status === "RUNNING"
        ? el("span", {}, [" · ", clock(job.startedAt), " · 进程超时 " + job.timeoutMs / 1000 + " 秒"]) : null,
      " · stdout " + job.stdoutBytes + " B · stderr " + job.stderrBytes + " B ",
      job.status === "RUNNING" ? el("button", {
        class: "danger", text: "停止进程", onclick: () => cmd(d.runId, "/stop-job", { jobId: job.id }, scope),
      }) : null,
    ]));
  }
}

setInterval(() => {
  if (document.hidden || !S.detail?.liveInThisProcess) return;
  for (const node of document.querySelectorAll("#runbar [data-clock]")) {
    node.textContent = elapsed(Number(node.dataset.clock));
  }
}, 1000);

function renderRunSummary(d) {
  const presentation = outcomePresentation(d.outcome);
  const result = presentation
    ? el("div", { class: "result-summary " + presentation.tone }, [
        el("div", { class: "summary-heading" }, [
          el("strong", { text: presentation.title }),
          el("span", { class: "chip " + presentation.tone, text: presentation.code }),
        ]),
        el("div", { class: "summary-detail", text: presentation.detail }),
        presentation.note ? el("div", { class: "summary-note", text: presentation.note }) : null,
      ])
    : el("div", { class: "result-summary neutral" }, [
        el("div", { class: "summary-heading" }, [
          el("strong", { text: d.status === "BUDGET_REQUIRED" ? "进度已保存，待追加预算" : d.liveInThisProcess ? "任务正在执行" : "任务尚未结算" }),
          el("span", { class: "chip", text: d.status }),
        ]),
        el("div", { class: "summary-detail", text: "预算显示最近一次已记录的用量。" }),
      ]);
  if (d.liveInThisProcess) renderExecution(result, d);
  if (d.goal) result.appendChild(el("div", { class: "summary-detail", text: "目标 · " + d.goal.status + "　详见时间线" }));

  const budget = el("div", { class: "budget-summary" }, []);
  budget.appendChild(
    el("div", { class: "budget-summary-head" }, [
      el("span", {}, [
        el("strong", { text: d.budget.policy.mode === "UNLIMITED" ? "长任务 · 不设资源上限" : "当前有效预算" }),
        " ",
        el("span", { class: "mono muted", text: d.spec.runSpecId }),
      ]),
      el("button", {
        class: "link",
        type: "button",
        text: "查看全部预算",
        onclick: () => {
          S.tab = "budget";
          renderTabs();
          renderView();
        },
      }),
    ]),
  );
  budget.appendChild(
    el(
      "div",
      { class: "core-budget-grid" },
      coreBudgetPresentation(d.budgetAxes, d.budget.policy.softLimitRatio).map((m) =>
        el("div", { class: "budget-metric " + (m.tone || "unset") }, [
          el("span", { class: "metric-label", text: m.label }),
          el("strong", { class: "mono metric-value", text: m.missing ? "暂无读数" : m.value }),
          el("span", {
            class: "metric-meta",
            text: m.missing ? "budgetAxes 未返回该轴" : "已用 / 上限 · " + m.percent,
          }),
          el("div", { class: "bar" }, [
            el("i", { class: m.tone || "unset", css: { width: (m.ratio || 0) * 100 + "%" } }),
          ]),
        ]),
      ),
    ),
  );

  return el("section", { class: "run-summary" }, [result, budget]);
}

function renderTabs() {
  const nav = document.getElementById("tabs");
  clear(nav);
  for (const [key, label] of TABS) {
    nav.appendChild(
      el("button", {
        class: S.tab === key ? "active" : "",
        text: label,
        onclick: () => {
          if (S.tab === key) return;
          if (S.tab === "trace") disposeTraceInspector();
          S.tab = key;
          renderTabs();
          renderView();
        },
      }),
    );
  }
}

function renderView() {
  const view = document.getElementById("view");
  // 完整渲染只发生在进入 Tab、切换 Run 等场景；后台 Trace 刷新走局部更新。
  if (S.traceUi.dom) disposeTraceInspector();
  clear(view);
  const d = S.detail;
  if (!d) return;
  if (S.tab === "timeline") renderTimeline(view, d, S);
  else if (S.tab === "turns") renderTurns(view, d);
  else if (S.tab === "budget") renderBudget(view, d);
  else if (S.tab === "artifacts") renderArtifacts(view, d);
  else if (S.tab === "trace") renderTrace(view, d);
  else if (S.tab === "recovery") renderRecovery(view, d);
}

// ── 逐轮解剖

function renderTurns(view, d) {
  if (d.memoryDigests?.length) {
    const sources = el("section", { class: "memory-digests" }, [el("h4", { text: "本次带入的记忆" })]);
    for (const item of d.memoryDigests) {
      sources.append(
        el("p", { text: item.label + " · " + item.bytes + " 字节" }),
        el("pre", { text: "SHA-256 " + item.contentHash }),
      );
    }
    view.appendChild(sources);
  }
  const table = el("table", {}, [
    el("thead", {}, [
      el("tr", {}, [
        el("th", { text: "轮" }),
        el("th", { text: "帧（条目 / token / 固定开销）" }),
        el("th", { text: "不可信" }),
        el("th", { text: "usage（in / billed / out）" }),
        el("th", { text: "stop" }),
        el("th", { text: "耗时" }),
        el("th", { text: "工具" }),
        el("th", { text: "迁移" }),
        el("th", { text: "轮末累计（billed / 工具 / active）" }),
      ]),
    ]),
  ]);
  const tb = el("tbody", {}, []);
  for (const t of d.turns) {
    const f = t.frame;
    const calls = t.modelCalls || [];
    // 【定】一轮可能有多次模型调用（输出预算恢复 / 模型错误重试）。
    // 表格行显示最后一次，多出来的在下面单独列 —— 否则这一行的 usage
    // 与「轮末累计」对不上，而那正是白盒要解释的东西。
    const m = calls.length > 0 ? calls[calls.length - 1] : null;
    const b = t.budgetAfter;
    const hasUsage = m && m.inputTokens !== undefined && m.billedInputTokens !== undefined &&
      m.outputTokens !== undefined;
    tb.appendChild(
      el("tr", {}, [
        el("td", { class: "num", text: t.turn }),
        el("td", { class: "num", text: f ? f.items + " / " + f.totalTokens + " / " + f.fixedOverheadTokens : "—" }),
        // 【定】不可信内容流入是审计事实（事件类型的注释原话）。
        // 它是 fetch_url 之后审计外泄链路的起点，必须在界面上有一列。
        el("td", { text: f ? (f.hasExternalUntrusted ? "是（" + f.untrustedItems + " 条）" : "否") : "—" }),
        el("td", { class: "num", text: hasUsage ? m.inputTokens + " / " + m.billedInputTokens + " / " + m.outputTokens : "—" }),
        el("td", { text: m && m.stopReason !== undefined ? m.stopReason : "—" }),
        el("td", { class: "num", text: m && m.durationMs !== undefined ? m.durationMs + "ms" : "—" }),
        el("td", { text: t.toolNames.join(", ") || "—" }),
        el("td", { text: t.transition || "—" }),
        el("td", { class: "num", text: b ? b.billedInputTokens + " / " + b.toolCalls + " / " + Math.round(b.activeWallClockMs / 1000) + "s" : "—" }),
      ]),
    );
    for (const call of calls) tb.appendChild(renderModelCallRow(t, call));
    if (t.contextDiagnostics?.length) {
      // 在途 SSE 会重绘逐轮表。按首个事件序号记住展开选择，避免用户检查计数时被自动折叠。
      const expanded = S.modelAuditUi.expanded;
      const key = "diagnostics:" + t.contextDiagnostics[0].sequence;
      const details = el("details", { open: expanded.has(key) }, [
        el("summary", { text: "上下文与回执预算 · " + t.contextDiagnostics.length + " 条" }),
        ...t.contextDiagnostics.map((item) => el("div", { class: "kv", text: "#" + item.sequence + " " + item.text })),
      ]);
      details.addEventListener("toggle", () => {
        if (details.open) expanded.add(key);
        else expanded.delete(key);
      });
      tb.appendChild(el("tr", {}, [el("td", {}), el("td", { colspan: 8 }, [details])]));
    }
    for (const c of t.compaction) {
      tb.appendChild(
        el("tr", {}, [
          el("td", {}),
          el("td", {
            colspan: 8,
            class: "muted",
            text:
              "压缩：释放 " + c.freedTokens + " token；移出 " +
              c.removedMessageCount + " 条消息 / " + c.removedToolResultCount +
              " 条工具结果" + (c.recoveryIndexRef ? "；索引 " + c.recoveryIndexRef : "") +
              "（" + c.reason + "）",
          }),
        ]),
      );
    }
  }
  table.appendChild(tb);
  view.appendChild(table);
  if (d.turns.length === 0) {
    view.appendChild(
      el("p", { class: "muted", text: "（没有事件轨道 —— 逐轮解剖完全来自事件流，这个 Run 大概是 --no-trace 跑的）" }),
    );
  }
  view.appendChild(el("h4", { text: "冻结的 system prompt" }));
  view.appendChild(el("pre", { text: d.spec.systemPrompt }));
}

function modelCallSummary(call) {
  const parts = [
    "模型调用 #" + call.ordinal,
    traceClip(call.invocationId, 30),
    call.traceStatus || "STARTED",
  ];
  if (call.billedInputTokens !== undefined || call.outputTokens !== undefined) {
    parts.push((call.billedInputTokens ?? "?") + "→" + (call.outputTokens ?? "?"));
  }
  if (call.stopReason) parts.push(call.stopReason);
  if (call.frame?.source) parts.push(call.frame.source + " / " + call.frame.accuracy);
  if (call.frame?.fallbackReason) parts.push("回退 " + call.frame.fallbackReason);
  if (call.frame?.skills) {
    const { active, availableCount } = call.frame.skills;
    parts.push("可用技能 " + availableCount + " 个");
    for (const { name, digest, source } of active) {
      parts.push(skillCommand(name) + " · " + (source === "user" ? "用户指定" : "模型选择") + " · " + digest.slice(0, 12));
    }
  }
  if (call.durationMs !== undefined) parts.push(call.durationMs + "ms");
  return parts.join(" · ");
}

function modelAuditTime(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? "—");
  try {
    return new Date(n).toLocaleString();
  } catch {
    return String(value);
  }
}

function renderModelCallRow(turn, call) {
  const cell = el("td", { colspan: 8, class: "model-call-cell" }, []);
  const ui = S.modelAuditUi;
  const key = S.runId + ":" + call.invocationId;
  let entry = ui.entries.get(key);
  if (!entry) {
    entry = {
      key,
      runId: S.runId,
      invocationId: call.invocationId,
      status: "idle",
      revision: 0,
      controller: null,
      data: null,
      error: "",
      view: null,
    };
    ui.entries.set(key, entry);
  }

  const panel = el("div", { class: "model-audit-panel" }, []);
  const open = ui.expanded.has(key);
  const details = el("details", { class: "model-call", open }, [
    el("summary", {}, [
      el("span", { class: "model-call-summary", text: modelCallSummary(call) }),
      ...(call.auditFailure
        ? [el("span", { class: "chip bad", text: "审计写入失败 " + call.auditFailure.stage })]
        : []),
    ]),
    panel,
  ]);
  details.addEventListener("toggle", () => {
    if (details.open) {
      ui.expanded.add(key);
      if (entry.status === "idle") void loadModelInvocationAudit(entry, false);
    } else {
      ui.expanded.delete(key);
    }
  });
  bindModelAuditView(entry, call, panel);
  if (open && entry.status === "idle") void loadModelInvocationAudit(entry, false);
  cell.appendChild(details);
  return el("tr", { class: "model-call-row", "data-turn": turn.turn }, [el("td", {}), cell]);
}

function renderModelAuditPanel(panel, call, entry) {
  clear(panel);
  // 这些数字来自运行事件，即使审计侧录失败，仍可区别远程计数与本地估算。
  const f = call.frame;
  if (f?.composition) {
    const c = f.composition;
    panel.appendChild(el("div", { class: "kv" }, [
      el("div", { text: "输入 " + f.totalTokens + " token · 底数 " + f.baseTokens +
        " · 软限 " + f.softLimit + " · 硬限 " + f.hardLimit +
        " · 压缩目标 " + f.targetTokens + " · 输出预留 " + f.reservedOutputTokens }),
      el("div", { text: "分项为本地估算（token） · 系统 " + c.system + " · 提示 " + c.notices +
        " · 用户 " + c.user + " · 助手 " + c.assistant + " · 推理 " + c.reasoning +
        " · 工具定义 " + c.toolDefinitions + " · 工具调用 " + c.toolCalls +
        " · 工具回执 " + c.toolResults + " · 图像 " + c.images }),
    ]));
  }
  if (entry.status === "idle") {
    panel.appendChild(el("p", { class: "muted", text: "展开后按 invocationId 懒加载审计文件。" }));
    return;
  }
  if (entry.status === "loading") {
    panel.appendChild(el("p", { class: "muted", text: "正在读取这次模型调用的审计事实……" }));
    return;
  }
  if (entry.status === "error") {
    panel.appendChild(el("p", { class: "bad", text: "读取失败：" + entry.error }));
    panel.appendChild(el("button", {
      type: "button",
      text: "重新读取",
      onclick: () => void loadModelInvocationAudit(entry, true),
    }));
    return;
  }

  const data = entry.data || { state: "NOT_CAPTURED", errors: [], providerEvents: [] };
  const stateTone = data.state === "COMPLETE" ? "ok" : data.state === "CORRUPT" ? "bad" : "warn";
  const request = data.request;
  const metadata = data.responseMetadata;
  const end = data.invocationEnd;
  panel.appendChild(el("div", { class: "model-audit-facts" }, [
    el("span", { class: "chip " + stateTone, text: data.state }),
    el("span", { class: "mono", text: call.invocationId }),
    ...(request ? [
      el("span", { text: request.modelId }),
      el("span", { text: request.endpointProfileVersion }),
      el("span", { text: "开始 " + modelAuditTime(request.startedAt) }),
    ] : []),
    ...(call.frame ? [
      el("span", {
        text: "帧 " + call.frame.items + " 条 / " + call.frame.totalTokens + " token / 固定 " +
          call.frame.fixedOverheadTokens,
      }),
    ] : []),
    ...(metadata ? [
      el("span", { text: "HTTP " + metadata.status }),
      ...(metadata.requestId ? [el("span", { class: "mono", text: metadata.requestId })] : []),
    ] : []),
    ...(end ? [
      el("span", { class: "chip " + (end.outcome === "COMPLETED" ? "ok" : end.outcome === "FAILED" ? "bad" : "warn"), text: end.outcome }),
      el("span", { text: end.durationMs + "ms" }),
      el("span", { text: "结束 " + modelAuditTime(end.finishedAt) }),
    ] : []),
  ]));

  if (call.auditFailure) {
    panel.appendChild(el("p", {
      class: "model-audit-warning",
      text: "审计写入失败（" + call.auditFailure.stage + "）：" + call.auditFailure.message,
    }));
  }
  for (const error of data.errors || []) {
    panel.appendChild(el("p", {
      class: "model-audit-warning",
      text: "第 " + error.line + " 行：" + error.message,
    }));
  }
  for (const error of call.runtimeErrors || []) {
    panel.appendChild(el("p", {
      class: "model-audit-warning",
      text: "Runtime：" + error.code + " / " + error.category + " / " +
        error.retryability + "\n" + error.safeMessage,
    }));
  }
  if (data.contentWithheld) {
    panel.appendChild(el("p", { class: "bad", text: "调用身份冲突，敏感正文未返回。" }));
    return;
  }
  if (data.state === "NOT_CAPTURED") {
    panel.appendChild(el("p", {
      class: "muted",
      text: "没有审计文件：本次调用未采集，或打开审计文件失败。",
    }));
    return;
  }
  if (data.state === "INCOMPLETE") {
    panel.appendChild(el("button", {
      type: "button",
      text: "重新读取",
      onclick: () => void loadModelInvocationAudit(entry, true),
    }));
  }
  if (request) {
    panel.appendChild(renderLazyJsonDetails("实际请求体", request.body));
    panel.appendChild(renderReadableModelContext(request.body));
  }
  panel.appendChild(renderProviderAudit(data));
  if (end) panel.appendChild(renderLazyJsonDetails("Runtime 结果", end));
}

function renderLazyJsonDetails(label, value, className) {
  const details = el("details", { class: className || "model-audit-json" }, [
    el("summary", { text: label }),
  ]);
  let rendered = false;
  details.addEventListener("toggle", () => {
    if (!details.open || rendered) return;
    rendered = true;
    details.appendChild(el("div", { class: "model-audit-json-actions" }, [
      el("button", {
        class: "link",
        type: "button",
        text: "复制 JSON",
        onclick: () => void copyTraceJson(value),
      }),
    ]));
    details.appendChild(el("pre", { text: traceJson(value, true) }));
  });
  return details;
}

function renderReadableModelContext(body) {
  const details = el("details", { class: "model-context" }, [
    el("summary", { text: "拼接后的上下文（便于阅读）" }),
  ]);
  let rendered = false;
  details.addEventListener("toggle", () => {
    if (!details.open || rendered) return;
    rendered = true;
    details.appendChild(el("p", {
      class: "muted",
      text: "这是从实际 request.body 派生的阅读视图；字段原值以上方“实际请求体”为准。",
    }));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      details.appendChild(el("p", { class: "muted", text: "无法识别对象形状，使用原始 JSON。" }));
      details.appendChild(renderLazyJsonDetails("原始上下文", body));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(body, "system")) {
      details.appendChild(renderLazyJsonDetails("System", body.system));
    }
    if (Array.isArray(body.messages)) {
      const messages = el("section", { class: "model-context-group" }, [
        el("strong", { text: "Messages × " + body.messages.length }),
      ]);
      body.messages.forEach((message, index) => {
        const role = message && typeof message === "object" && !Array.isArray(message)
          ? message.role
          : undefined;
        messages.appendChild(renderLazyJsonDetails(
          "#" + (index + 1) + " · " + (role || "unknown"),
          message,
          "model-context-item",
        ));
      });
      details.appendChild(messages);
    } else {
      details.appendChild(el("p", { class: "muted", text: "请求体没有可识别的 messages 数组。" }));
    }
    if (Array.isArray(body.tools)) {
      const tools = el("section", { class: "model-context-group" }, [
        el("strong", { text: "Tools × " + body.tools.length }),
      ]);
      body.tools.forEach((tool, index) => {
        const name = tool && typeof tool === "object" && !Array.isArray(tool) ? tool.name : undefined;
        tools.appendChild(renderLazyJsonDetails(
          "#" + (index + 1) + " · " + (name || "unknown"),
          tool,
          "model-context-item",
        ));
      });
      details.appendChild(tools);
    }
    const parameters = {};
    for (const key of Object.keys(body)) {
      if (key !== "system" && key !== "messages" && key !== "tools") parameters[key] = body[key];
    }
    if (Object.keys(parameters).length > 0) {
      details.appendChild(renderLazyJsonDetails("其他生成参数", parameters));
    }
  });
  return details;
}

function renderProviderAudit(data) {
  const events = data.providerEvents || [];
  const details = el("details", { class: "model-provider-events" }, [
    el("summary", { text: "Provider 原始事件（SDK 解码）× " + events.length }),
  ]);
  let rendered = false;
  details.addEventListener("toggle", () => {
    if (!details.open || rendered) return;
    rendered = true;
    if (data.responseMetadata) {
      details.appendChild(renderLazyJsonDetails("Response metadata", data.responseMetadata));
    }
    events.forEach((providerEvent) => {
      const type = providerEvent.event && typeof providerEvent.event === "object" &&
        !Array.isArray(providerEvent.event) ? providerEvent.event.type : undefined;
      details.appendChild(renderLazyJsonDetails(
        "#" + providerEvent.index + " · " + (type || "未知事件") + " · " +
          modelAuditTime(providerEvent.observedAt),
        providerEvent.event,
        "model-provider-event",
      ));
    });
    if (data.providerError) {
      details.appendChild(renderLazyJsonDetails("Provider error", data.providerError));
    }
    if (!data.responseMetadata && events.length === 0 && !data.providerError) {
      details.appendChild(el("p", { class: "muted", text: "没有已验证的 Provider 响应记录。" }));
    }
  });
  return details;
}

// ── 预算

function renderBudget(view, d) {
  const { policy, checkpoint, decisions, revision } = d.budget;
  if (!d.parentRunId && d.status === "BUDGET_REQUIRED" && checkpoint) {
    const panel = S.checkpointPanel || document.createElement("atlas-budget-checkpoint");
    S.checkpointPanel = panel;
    const id = d.runId;
    const activeWorkspaceId = S.activeWorkspaceId;
    const expectedApprovalMode = S.service.approvalModeId;
    panel.configure(d, async (body) => {
      if (S.runId !== id || S.activeWorkspaceId !== activeWorkspaceId) throw new Error("请重新选择任务。");
      try {
        await api("/api/runs/" + encodeURIComponent(id) + "/budget", {
          method: "POST", body: { ...body, activeWorkspaceId, expectedApprovalMode },
        });
      } catch (err) {
        toast(err.message, true);
        throw err;
      } finally {
        await refresh();
      }
    }, S.service);
    view.appendChild(panel);
    view.appendChild(el("p", { class: "mono muted", text: "checkpoint " + checkpoint.checkpointId }));
  }
  if (decisions.length) {
    const historyPanel = document.createElement("atlas-budget-history");
    historyPanel.configure(d);
    view.appendChild(historyPanel);
  }
  const unlimited = policy.mode === "UNLIMITED";
  view.appendChild(el("h4", { text: "当前有效预算 · 修订 " + revision }));
  view.appendChild(el("p", {
    class: unlimited ? "warn" : "muted",
    text: (unlimited ? "长任务 · 按实际用量计量，资源无上限" :
      "标准预算 · 预警 " + Number((policy.softLimitRatio * 100).toPrecision(12)) + "% · " +
      (policy.onExhausted === "ASK_USER" ? "触顶时询问" : "触顶时结束")) +
      " · 连续失败保护" + (policy.guardFailures ? "开启" : "关闭") + (d.budget.summaryOnly ? " · 仅总结" : ""),
  }));
  for (const a of d.budgetAxes) {
    const ratio = a.limit ? Math.min(1, a.used / a.limit) : 0;
    const cls = ratio >= 1 ? "hard" : ratio >= policy.softLimitRatio ? "soft" : "";
    view.appendChild(
      el("div", { class: "axis" + (a.limit === undefined ? " unset" : "") }, [
        el("div", { class: "label" }, [
          el("span", { text: (AXIS_LABEL[a.axis] || a.axis) + "（" + a.axis + "）" }),
          el("span", {
            class: "mono",
            text: a.limit === undefined
              // 【定】「没设上限」不是「无限」，也不是 0。maxTotalWallClockMs 默认为空
              // 是刻意的（给它默认值 = 隔夜 resume 第一次迭代就撞墙）。
              ? fmt(a.used, a.unit) + " / 未设上限"
              : fmt(a.used, a.unit) + " / " + fmt(a.limit, a.unit),
          }),
        ]),
        el("div", { class: "bar" }, [el("i", { class: cls, css: { width: ratio * 100 + "%" } })]),
      ]),
    );
  }
  const initial = el("details", {}, [el("summary", { text: "查看创建执行时的原始上限" })]);
  for (const item of d.budget.originalAxes) {
    initial.appendChild(el("div", { class: "mono", text: item.field + " · " +
      (item.limit === undefined ? "未设上限" : fmt(item.limit, item.unit)) }));
  }
  view.appendChild(initial);
  view.appendChild(el("h4", { text: "未达成的必需项（按成因）" }));
  const causes = Object.keys(d.snapshot.unmetCauseCounts);
  view.appendChild(
    el("p", {
      class: causes.length ? "" : "muted",
      text: causes.length
        ? causes.map((k) => k + " × " + d.snapshot.unmetCauseCounts[k]).join("、")
        : "（无）",
    }),
  );
  view.appendChild(el("h4", { text: "审批策略（随 RunSpec 冻结）" }));
  view.appendChild(
    el("p", {
      class: "mono",
      text:
        (d.spec.approvalPolicy.requiresApprovalFor.join(", ") || "（无）") +
        "\ntimeout " +
        (d.spec.approvalPolicy.approvalTimeoutMs === undefined
          ? "未设"
          : d.spec.approvalPolicy.approvalTimeoutMs + " ms"),
    }),
  );
  /**
   * ── 执行特权：**这个 Run 当时**的档位（ADR-0012，二次评审 P2-5）─────────
   *
   * 【定】它与顶栏那个「当前服务档位」是**两栏**，且当两者不同时必须说出来。
   *
   * 只显示当前档位的话，重启换过档之后，用它去解释一条历史 Run 的答案是错的
   * —— 而那个错看起来完全正常（一个合理的值，只是属于另一个时刻）。
   * 这与 `liveInThisProcess` 那条同源：**如实显示两个事实，让人自己比对**，
   * 投影不替他合并。
   */
  const frozenPriv = d.spec.executionPrivilege;
  const currentPriv = S.service && S.service.executionPrivilege;
  view.appendChild(el("p", { text: "文件工具读取范围（不含 Shell、MCP） " + (d.spec.readScope ?? "未记录") }));
  view.appendChild(el("h4", { text: "执行特权（随 RunSpec 冻结）" }));
  view.appendChild(
    el("p", {
      class: "mono " + (frozenPriv === "UNRESTRICTED" ? "warn" : ""),
      text:
        (frozenPriv === "UNRESTRICTED" ? "UNRESTRICTED（这个 Run 当时没有沙箱）" : "SANDBOXED") +
        (currentPriv && currentPriv !== frozenPriv
          ? "　⚠️ 当前服务是 " + currentPriv + "，与它不同 —— 别拿现在的档位解释这个 Run"
          : ""),
    }),
  );
  /**
   * 入口身份。它在这里不是为了好看 —— `RunSpec.origin` 曾经有一个生产者
   * （写死 CLI）、零消费者，于是「Web 起的 Run 自称 CLI」整整一个阶段
   * 没有任何东西能与它矛盾。**把它显示出来就是给它一个消费者。**
   */
  view.appendChild(el("h4", { text: "入口（RunSpec.origin）" }));
  view.appendChild(el("p", { class: "mono", text: d.spec.origin || "（未知）" }));
  view.appendChild(el("h4", { text: "模型与冻结环境" }));
  view.appendChild(
    el("p", {
      class: "mono",
      text:
        d.spec.endpointId + " / " + d.spec.modelId + "\n" +
        (d.spec.thinkingEffort ? "思考档位 " + d.spec.thinkingEffort + "\n" : "") +
        "profile " + d.spec.endpointProfileRef + "\n" +
        "timezone " + d.spec.timezone + " · tools " + d.spec.toolCount + "\n" +
        "created " + new Date(d.spec.createdAt).toLocaleString(),
    }),
  );
}

// ── 产物

function renderArtifacts(view, d) {
  /**
   * 【定】「登记过的产物」与「Runtime 判定交付了的产物」是两件事，必须分开显示。
   *
   * 此前界面只有前者，于是 `deliveredArtifactIds`（§17 的结论本身）
   * 在白盒界面上**根本看不到** —— 而这个界面存在的理由就是把结论摆出来。
   * 一个 INTERMEDIATE 产物和一个真正的交付物，在旧界面上长得一模一样。
   */
  const delivered = new Set((d.outcome && d.outcome.deliveredArtifactIds) || []);
  view.appendChild(el("h4", { text: "Runtime 判定的交付集合（deliveredArtifactIds）" }));
  view.appendChild(
    el("p", {
      class: delivered.size ? "mono" : "muted",
      text: delivered.size
        ? [...delivered].join("、")
        : d.outcome
          ? "（空 —— 这个 Run 没有任何通过检查的 DELIVERABLE）"
          : "（还没结算）",
    }),
  );
  if (d.artifacts.length === 0) {
    view.appendChild(el("p", { class: "muted", text: "（这个 Run 没有登记过产物）" }));
    return;
  }
  for (const a of d.artifacts) {
    const head = el("div", { class: "head" }, [
      el("span", { class: "toolname", text: a.logicalId }),
      el("span", { class: "chip", text: "v" + a.version }),
      el("span", { class: "chip", text: a.role }),
      delivered.has(a.artifactId) ? el("span", { class: "chip ok", text: "已交付" }) : null,
      el("span", { class: "chip", text: a.kind }),
      el("span", { class: "chip", text: a.sizeBytes + " 字节" }),
      // 【定】三态：没验过 / 验过通过 / 验过没通过。undefined 不得显示成「否」。
      a.verified === undefined
        ? el("span", { class: "chip", text: "还没验过" })
        : el("span", { class: "chip " + (a.verified ? "ok" : "bad"), text: a.verified ? "已验证" : "未通过" }),
    ]);
    const box = el("div", { class: "entry ARTIFACT" }, [head]);
    box.appendChild(el("div", { class: "kv", text: "登记于 " + new Date(a.createdAt).toLocaleString() }));
    if (a.verifyDetail) box.appendChild(el("div", { class: "kv", text: a.verifyDetail }));
    box.appendChild(el("div", { class: "kv mono", text: "hash " + a.contentHash }));
    if (a.sourceResourceRef) {
      box.appendChild(el("div", { class: "kv mono", text: "source " + a.sourceResourceRef }));
    }
    if (a.path) {
      const pre = el("pre", { text: "（点开看磁盘上那一份）" });
      const drift = el("div", { class: "kv" });
      const det = el("details", {}, [el("summary", { text: a.path }), drift, pre]);
      det.addEventListener("toggle", async () => {
        if (!det.open || det.dataset.loaded) return;
        det.dataset.loaded = "1";
        try {
          /**
           * 【定】按 **runId ＋ artifactId** 取，不传路径。
           *
           * 旧接口收 `?path=` 任意 workspace 相对路径 —— 实测能经一个
           * workspace 内的 symlink 把仓库根的 .env（含真实凭证）读出来。
           */
          const r = await api(
            "/api/artifact?runId=" + encodeURIComponent(d.runId) +
              "&artifactId=" + encodeURIComponent(a.artifactId),
          );
          pre.textContent = r.content + (r.truncated ? "\n…（预览已截断，实际 " + r.sizeBytes + " 字节）" : "");
          /**
           * 【定】把「登记时的 hash」与「此刻磁盘上的 hash」并排说出来。
           *
           * 上面那一行显示的 `verified` 与 `contentHash` 都是**登记时**的事实；
           * 预览读的是**此刻**的字节。产物被后来的工具改过之后，界面会同时
           * 显示「已验证」与新内容 —— 而阶段 4 明确要回答的正是
           * 「hash 与磁盘上那一份对不对得上」。
           */
          drift.textContent = r.hashMatchesRegistration
            ? "磁盘内容与登记 hash 一致"
            : "⚠️ 磁盘内容已与登记 hash 不同（登记后被改过）：磁盘 " + r.diskHash.slice(0, 16) + "…";
          drift.className = r.hashMatchesRegistration ? "kv" : "kv bad";
        } catch (err) {
          delete det.dataset.loaded;
          pre.textContent = "读不到：" + err.message;
        }
      });
      box.appendChild(det);
    }
    view.appendChild(box);
  }
}

// ── Trace

async function copyTraceJson(value) {
  const text = traceJson(value, true);
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("Clipboard API unavailable");
    await navigator.clipboard.writeText(text);
    toast("已复制 JSON");
  } catch {
    toast("浏览器未允许复制，请在原始 JSON 中手动选择", true);
  }
}

function renderTraceJsonDetails(label, value) {
  const details = el("details", { class: "trace-json" }, [
    el("summary", { text: label }),
    el("div", { class: "trace-json-actions" }, [
      el("button", { class: "link", type: "button", text: "复制 JSON", onclick: () => void copyTraceJson(value) }),
    ]),
  ]);
  details.addEventListener("toggle", () => {
    if (details.open && !details.querySelector("pre")) details.appendChild(el("pre", { text: traceJson(value, true) }));
  });
  return details;
}

function renderTraceEvent(event) {
  return el("article", { class: "trace-event trace-tone-" + event.tone }, [
    el("div", { class: "trace-event-head" }, [
      el("span", { class: "seq", text: event.sequence === undefined ? "#?" : "#" + event.sequence }),
      el("strong", { text: event.label }),
      el("span", { class: "tag mono", text: event.type }),
      el("span", { class: "trace-event-summary", text: event.summary }),
    ]),
    renderTraceJsonDetails("原始 payload", event.payload),
  ]);
}

function traceContextPolicy(header) {
  const policy = header.contextPolicy;
  if (!policy || header.contextDiagnosticsVersion === undefined) return null;
  return el("span", { class: "chip", text: "上下文诊断 v" + header.contextDiagnosticsVersion +
    " · 软限 " + policy.softInputLimitTokens + " · 硬限 " + policy.hardInputLimitTokens +
    (header.historyRotation ? " · " + header.historyRotation : "") });
}

function renderTraceBoundary(line, kind) {
  const isHeader = kind === "header";
  const index = Number.isFinite(Number(line.segmentIndex)) ? Number(line.segmentIndex) : "?";
  return el("article", { class: "trace-boundary " + kind }, [
    el("div", { class: "trace-event-head" }, [
      el("strong", { text: isHeader ? "执行段 " + index + " 开始" : "执行段 " + index + " 结束" }),
      line.entry ? el("span", { class: "chip", text: line.entry }) : null,
      line.modelId ? el("span", { class: "chip", text: line.modelId }) : null,
      line.executionPrivilege
        ? el("span", { class: "chip " + (line.executionPrivilege === "UNRESTRICTED" ? "warn" : ""), text: line.executionPrivilege })
        : null,
      line.commit ? el("span", { class: "chip mono", text: "commit " + String(line.commit).slice(0, 10) }) : null,
      line.gitDirty === true ? el("span", { class: "chip warn", text: "gitDirty true" }) : null,
      isHeader ? traceContextPolicy(line) : null,
      line.terminal && line.terminal.reason ? el("span", { class: "chip", text: line.terminal.reason }) : null,
      line.outcome && line.outcome.kind ? el("span", { class: "chip", text: line.outcome.kind }) : null,
    ]),
    el("div", {
      class: "kv",
      text: [line.startedAt || line.finishedAt, line.endpointProfile].filter(Boolean).join(" · "),
    }),
    renderTraceJsonDetails(isHeader ? "原始 header" : "原始 footer", line),
  ]);
}

function traceTurnTone(turn) {
  if (turn.events.some((e) => e.abnormal && e.tone === "bad")) return "bad";
  if (turn.abnormal) return "warn";
  return "neutral";
}

function tracePhaseBar(turn) {
  const phases = [];
  const has = (fn) => turn.events.some(fn);
  if (has((e) => e.type.startsWith("Context"))) phases.push(["上下文", "model"]);
  if (has((e) => e.type === "ModelInvocationCompleted" || e.type === "ModelStreamDelta")) phases.push(["模型", "model"]);
  if (has((e) => e.category === "human")) phases.push(["审批/交互", "warn"]);
  if (turn.actions.length || turn.batches.length) phases.push(["工具执行", "tool"]);
  if (has((e) => e.type === "VerificationCompleted")) phases.push(["验证", "ok"]);
  if (turn.artifacts.length) phases.push(["产物", "ok"]);
  if (has((e) => e.category === "diagnostic")) phases.push(["预算/恢复", turn.abnormal ? "warn" : "flow"]);
  if (turn.transition) phases.push([turn.transition, "flow"]);
  return el("div", { class: "trace-phase-bar" }, phases.flatMap((phase, index) => [
    index ? el("span", { class: "trace-phase-arrow", text: "→" }) : null,
    el("span", { class: "trace-phase trace-tone-" + phase[1], text: phase[0] }),
  ]));
}

function renderTraceEventGroup(title, subtitle, events, cls, expandProgress) {
  const box = el("section", { class: "trace-event-group " + (cls || "") }, [
    el("div", { class: "trace-group-head" }, [
      el("strong", { text: title }),
      subtitle ? el("span", { class: "mono muted", text: subtitle }) : null,
      el("span", { class: "chip", text: events.length + " 条" }),
    ]),
  ]);
  for (let index = 0; index < events.length;) {
    if (events[index].type !== "ToolProgress") {
      box.appendChild(renderTraceEvent(events[index]));
      index += 1;
      continue;
    }
    const progress = [];
    while (index < events.length && events[index].type === "ToolProgress") {
      progress.push(events[index]);
      index += 1;
    }
    if (progress.length < 3) {
      for (const event of progress) box.appendChild(renderTraceEvent(event));
      continue;
    }
    const first = progress[0].summary;
    const last = progress[progress.length - 1].summary;
    box.appendChild(
      el("details", { class: "trace-progress", open: expandProgress === true }, [
        el("summary", {
          text: "工具进度 × " + progress.length + " · " + traceClip(first, 90) +
            (last !== first ? " → " + traceClip(last, 90) : ""),
        }),
        ...progress.map(renderTraceEvent),
      ]),
    );
  }
  return box;
}

function renderTraceTurnBody(turn, options) {
  const body = el("div", { class: "trace-turn-body" }, [tracePhaseBar(turn)]);
  const importantWholeTurn = options.filter === "important" && turn.important && !options.query;
  const eventMatches = (event) => importantWholeTurn
    ? event.type !== "ModelStreamDelta" || options.showStream
    : traceEventMatches(event, options);
  const groupMatches = (group) => importantWholeTurn || traceGroupMatches(group, turn, options);
  const plain = turn.ungrouped.filter((e) => e.type !== "TurnStarted");
  const appendPlainPhases = (phaseDefs) => {
    for (const [label, cls, categories] of phaseDefs) {
      const matched = plain.filter((e) => categories.includes(e.category) && eventMatches(e));
      if (matched.length) body.appendChild(renderTraceEventGroup(label, "", matched, cls));
    }
  };

  appendPlainPhases([
    ["上下文与模型", "model", ["model"]],
    ["审批与人工交互", "human", ["human"]],
  ]);
  for (const batch of turn.batches) {
    if (!groupMatches(batch)) continue;
    body.appendChild(renderTraceEventGroup("操作批次", batch.id, batch.events.filter((e) =>
      e.type !== "ModelStreamDelta" || options.showStream), "tool"));
  }
  for (const action of turn.actions) {
    if (!groupMatches(action)) continue;
    const tool = action.events.map((e) => e.payload.toolName).find(Boolean) || "未知工具";
    body.appendChild(renderTraceEventGroup("操作生命周期 · " + tool, action.id, action.events.filter((e) =>
      e.type !== "ModelStreamDelta" || options.showStream), "action", Boolean(options.query)));
  }
  for (const artifact of turn.artifacts) {
    if (!groupMatches(artifact)) continue;
    body.appendChild(renderTraceEventGroup("产物生命周期", artifact.id, artifact.events, "verify"));
  }
  appendPlainPhases([
    ["预算、恢复与诊断", "diagnostic", ["diagnostic"]],
    ["循环迁移", "lifecycle", ["lifecycle"]],
    ["其他事件", "other", ["other"]],
  ]);
  if (turn.streamCount && !options.showStream && (options.filter === "all" || options.filter === "model" || importantWholeTurn)) {
    body.appendChild(
      el("div", {
        class: "trace-stream-summary",
        text: "已折叠 ModelStreamDelta × " + turn.streamCount + "（" + turn.streamChars + " 字符）；可在顶部打开“显示流式增量”。",
      }),
    );
  }
  if (body.childNodes.length === 1) {
    body.appendChild(el("p", { class: "muted", text: "（本轮没有符合当前筛选条件的阶段）" }));
  }
  return body;
}

function renderTraceTurn(turn, options, ui) {
  const isOpen = ui.expanded.has(turn.id);
  const badges = [
    el("span", { class: "chip", text: "模型 " + turn.modelCalls + " 次 / " + traceDuration(turn.modelDurationMs) }),
    el("span", { class: "chip", text: "工具 " + turn.actions.length + " 次" }),
    turn.streamCount ? el("span", { class: "chip", text: "流式 " + turn.streamCount + " 条" }) : null,
    turn.abnormal ? el("span", { class: "chip " + traceTurnTone(turn), text: "需关注" }) : null,
    turn.isLongest ? el("span", { class: "chip", text: "最长已完成轮" }) : null,
    turn.transition ? el("span", { class: "chip", text: turn.transition }) : null,
  ];
  const details = el("details", { class: "trace-turn trace-turn-" + traceTurnTone(turn), id: turn.id, open: isOpen }, [
    el("summary", {}, [
      el("div", { class: "trace-turn-title" }, [
        el("strong", { text: turn.number === undefined ? "未知轮次" : "T" + turn.number }),
        el("span", {
          class: "mono muted",
          text: "#" + (turn.firstSequence ?? "?") + "–#" + (turn.lastSequence ?? "?") +
            " · 事件跨度 " + traceDuration(turn.spanMs),
        }),
        turn.toolNames.length ? el("span", { class: "toolname", text: turn.toolNames.join("、") }) : null,
      ]),
      el("div", { class: "trace-turn-badges" }, badges),
    ]),
    isOpen ? renderTraceTurnBody(turn, options) : null,
  ]);
  details.addEventListener("toggle", () => {
    ui.touched.add(turn.id);
    if (details.open) {
      ui.expanded.add(turn.id);
      if (!details.querySelector(".trace-turn-body")) details.appendChild(renderTraceTurnBody(turn, options));
    } else ui.expanded.delete(turn.id);
  });
  return details;
}

function renderTraceSegmentHeader(segment) {
  if (!segment.header) {
    return el("div", { class: "trace-segment-head warn", text: "执行段信息缺失（Trace 中没有 header，事件仍按原顺序保留）" });
  }
  const h = segment.header;
  return el("div", { class: "trace-segment-head" }, [
    el("strong", { text: "执行段 " + segment.index }),
    h.entry ? el("span", { class: "chip", text: h.entry }) : null,
    h.modelId ? el("span", { class: "chip", text: h.modelId }) : null,
    h.executionPrivilege
      ? el("span", { class: "chip " + (h.executionPrivilege === "UNRESTRICTED" ? "warn" : ""), text: h.executionPrivilege })
      : null,
    h.commit ? el("span", { class: "chip mono", text: "commit " + String(h.commit).slice(0, 10) }) : null,
    h.gitDirty === true ? el("span", { class: "chip warn", text: "gitDirty true" }) : null,
    traceContextPolicy(h),
    el("span", { class: "muted", text: [h.startedAt, h.endpointProfile].filter(Boolean).join(" · ") }),
  ]);
}

function renderTraceUnknownLines(lines) {
  return el("details", { class: "trace-unknown-lines" }, [
    el("summary", { text: "未识别 Trace 行 × " + lines.length }),
    ...lines.map((line) =>
      el("article", { class: "trace-unknown-line" }, [
        el("div", { class: "trace-event-head" }, [
          el("strong", { text: "未知 kind" }),
          line && line.kind !== undefined
            ? el("span", { class: "tag mono", text: String(line.kind) })
            : null,
        ]),
        renderTraceJsonDetails("原始行", line),
      ])),
  ]);
}

function renderTraceTurns(container, presentation, options, ui) {
  let visibleItems = 0;
  for (const segment of presentation.segments) {
    const turns = segment.turns.filter((turn) => traceTurnMatches(turn, options));
    const prelude = segment.prelude.filter((event) => traceEventMatches(event, options));
    const unknownLines = segment.unknownLines.filter((line) => traceUnknownLineMatches(line, options));
    const boundaryOnly = options.filter === "all" && !options.query &&
      Boolean(segment.header || segment.footer) && !segment.events.length && !segment.unknownLines.length;
    if (!turns.length && !prelude.length && !unknownLines.length && !boundaryOnly) continue;
    const section = el("section", { class: "trace-segment" }, [renderTraceSegmentHeader(segment)]);
    if (prelude.length) {
      section.appendChild(renderTraceEventGroup("段首事件", "首轮开始之前", prelude, "lifecycle"));
      visibleItems += prelude.length;
    }
    if (unknownLines.length) {
      section.appendChild(renderTraceUnknownLines(unknownLines));
      visibleItems += unknownLines.length;
    }
    for (const turn of turns) {
      section.appendChild(renderTraceTurn(turn, options, ui));
      visibleItems += 1;
    }
    if (segment.footer) {
      section.appendChild(
        el("div", {
          class: "trace-segment-foot",
          text: traceBoundarySummary(segment.footer, "段尾") +
            (segment.footer.finishedAt ? " · " + segment.footer.finishedAt : ""),
        }),
      );
    }
    section.appendChild(renderTraceJsonDetails("执行段原始信息", {
      header: segment.header || null,
      footer: segment.footer || null,
    }));
    container.appendChild(section);
    if (boundaryOnly) visibleItems += 1;
  }
  if (!visibleItems) {
    container.appendChild(
      el("div", { class: "trace-empty", text: presentation.stats.turns ? "没有符合当前条件的轮次。" : "Trace 中还没有 TurnStarted 事件。" }),
    );
  }
}

function renderTraceRaw(container, presentation, options) {
  const byLine = new Map(presentation.events.map((event) => [event.line, event]));
  let visible = 0;
  for (const segment of presentation.segments) {
    const matched = segment.events.filter((event) => traceEventMatches(event, options));
    const unknownMatched = segment.unknownLines.filter((line) => traceUnknownLineMatches(line, options));
    if (!matched.length && !unknownMatched.length && !(options.filter === "all" && !options.query && !segment.events.length)) continue;
    const matchedSet = new Set(matched.map((event) => event.line));
    const unknownSet = new Set(unknownMatched);
    const section = el("section", { class: "trace-raw-segment" }, []);
    for (const line of segment.rawLines) {
      if (line.kind === "header") {
        section.appendChild(renderTraceBoundary(line, "header"));
        visible += 1;
      } else if (line.kind === "footer") {
        section.appendChild(renderTraceBoundary(line, "footer"));
        visible += 1;
      } else if (line.kind === "event" && matchedSet.has(line)) {
        section.appendChild(renderTraceEvent(byLine.get(line)));
        visible += 1;
      } else if (line.kind !== "event" && unknownSet.has(line)) {
        section.appendChild(el("article", { class: "trace-event trace-unknown-line" }, [
          el("div", { class: "trace-event-head" }, [
            el("strong", { text: "未识别 Trace 行" }),
            line && line.kind !== undefined ? el("span", { class: "tag mono", text: String(line.kind) }) : null,
          ]),
          renderTraceJsonDetails("原始行", line),
        ]));
        visible += 1;
      }
    }
    container.appendChild(section);
  }
  if (!visible && presentation.stats.rawLines) {
    container.appendChild(el("div", { class: "trace-empty", text: "没有符合当前条件的原始事件。" }));
  }
}

function traceInspectorRootConnected(ui) {
  const root = ui && ui.dom && ui.dom.root;
  const view = document.getElementById("view");
  return Boolean(root && root.isConnected && view && view.contains(root));
}

function canRefreshTraceInspectorInPlace() {
  return traceRefreshInPlaceAllowed(
    S.tab,
    S.runId,
    S.traceUi.runId,
    traceInspectorRootConnected(S.traceUi),
  );
}

function traceOptions(ui) {
  return { filter: ui.filter, query: ui.query, showStream: ui.showStream };
}

function updateTraceControls(ui) {
  const dom = ui.dom;
  if (!dom) return;
  dom.modeTurns.className = ui.mode === "turns" ? "active" : "";
  dom.modeRaw.className = ui.mode === "raw" ? "active" : "";
  for (const [key, button] of dom.filterButtons) button.className = ui.filter === key ? "active" : "";
  dom.showStream.checked = ui.showStream;
  dom.jump.hidden = ui.mode !== "turns";
  dom.expandAll.hidden = ui.mode !== "turns";
  dom.collapseAll.hidden = ui.mode !== "turns";
}

function updateTraceFacts(ui, d, presentation) {
  const dom = ui.dom;
  if (!dom) return;
  dom.sourceSummary.textContent = d.tracks.traceFile ? "Trace 来源与统计口径" : "没有 trace 文件";
  dom.sourcePath.textContent = d.tracks.traceFile || "（该 Run 没有可读取的 Trace 文件）";
  dom.sourceFormula.textContent = traceStatsEquation(presentation.stats);
  dom.businessStat.textContent = "业务事件 " + presentation.stats.businessEvents;
  dom.streamStat.textContent = "流式增量 " + presentation.stats.streamEvents;
  dom.turnStat.textContent = "轮次 " + presentation.stats.turns;
  dom.segmentStat.textContent = "执行段 " + presentation.stats.segments;
  dom.rawStat.textContent = "原始行 " + presentation.stats.rawLines;
  dom.unknownStat.textContent = "未知行 " + presentation.stats.unknownLines;
  dom.unknownStat.hidden = presentation.stats.unknownLines === 0;

  const jumpOptions = document.createDocumentFragment();
  jumpOptions.appendChild(el("option", { value: "", text: "跳到轮次…" }));
  for (const turn of presentation.turns) {
    jumpOptions.appendChild(el("option", {
      value: turn.id,
      text: (turn.number === undefined ? "未知轮次" : "T" + turn.number) +
        (turn.abnormal ? " · 需关注" : turn.isLongest ? " · 最长" : ""),
    }));
  }
  dom.jump.replaceChildren(jumpOptions);
}

function setTraceRefreshStatus(ui, text, bad) {
  if (!ui.dom) return;
  ui.dom.status.textContent = text || "";
  ui.dom.status.className = "trace-refresh-status" + (bad ? " bad" : "");
  ui.dom.status.hidden = !text;
}

function paintTraceInspector(ui, previousScroll) {
  const dom = ui.dom;
  const presentation = ui.presentation;
  if (!dom || !presentation) return;
  updateTraceControls(ui);

  const view = document.getElementById("view");
  const fragment = document.createDocumentFragment();
  if (!presentation.stats.rawLines) {
    fragment.appendChild(el("div", { class: "trace-empty", text: "（没有可展示的 Trace 行）" }));
  } else if (ui.mode === "raw") {
    renderTraceRaw(fragment, presentation, traceOptions(ui));
  } else {
    renderTraceTurns(fragment, presentation, traceOptions(ui), ui);
  }
  dom.content.replaceChildren(fragment);

  const paintRevision = ++ui.paintRevision;
  if (previousScroll && view) {
    requestAnimationFrame(() => {
      if (S.traceUi !== ui || paintRevision !== ui.paintRevision || !traceInspectorRootConnected(ui)) return;
      view.scrollTop = traceScrollAfterRefresh(
        previousScroll.top,
        previousScroll.height,
        previousScroll.scrollHeight,
        view.scrollHeight,
      );
    });
  }
}

async function refreshTraceInspector(d, options) {
  const ui = S.traceUi;
  if (!canRefreshTraceInspectorInPlace() || ui.runId !== d.runId) return false;
  const revision = ++ui.loadRevision;
  const hadPresentation = Boolean(ui.presentation);
  ui.dom.root.setAttribute("aria-busy", "true");
  if (!hadPresentation) setTraceRefreshStatus(ui, "正在读取 Trace……", false);

  let lines;
  try {
    lines = (await api("/api/runs/" + encodeURIComponent(d.runId) + "/trace")).lines || [];
  } catch (err) {
    const canCommit = S.traceUi === ui && ui.runId === d.runId && traceResponseCanCommit(
      revision,
      ui.loadRevision,
      d.runId,
      S.runId,
      S.tab,
      traceInspectorRootConnected(ui),
    );
    if (!canCommit) return false;
    ui.dom.root.setAttribute("aria-busy", "false");
    const message = err && err.message ? err.message : String(err);
    if (hadPresentation) {
      setTraceRefreshStatus(ui, "刷新失败，保留上次结果：" + message, true);
    } else {
      const fragment = document.createDocumentFragment();
      fragment.appendChild(el("div", { class: "trace-empty bad", text: "Trace 初次读取失败：" + message }));
      ui.dom.content.replaceChildren(fragment);
      setTraceRefreshStatus(ui, "Trace 初次读取失败", true);
    }
    return false;
  }

  const canCommit = S.traceUi === ui && ui.runId === d.runId && traceResponseCanCommit(
    revision,
    ui.loadRevision,
    d.runId,
    S.runId,
    S.tab,
    traceInspectorRootConnected(ui),
  );
  if (!canCommit) return false;

  // 统计 chip 也可能在窄屏换行，因此必须在更新任何 Trace DOM 前记录位置。
  const view = document.getElementById("view");
  const previousScroll = options && options.preserveScroll && view
    ? { top: view.scrollTop, height: view.clientHeight, scrollHeight: view.scrollHeight }
    : null;
  const presentation = buildTracePresentation(lines);
  ui.presentation = presentation;
  for (const turn of presentation.turns) {
    if (turn.important && !ui.touched.has(turn.id)) ui.expanded.add(turn.id);
  }
  updateTraceFacts(ui, d, presentation);
  setTraceRefreshStatus(ui, "", false);
  ui.dom.root.setAttribute("aria-busy", "false");
  paintTraceInspector(ui, previousScroll);
  return true;
}

function renderTrace(view, d) {
  if (S.traceUi.runId !== d.runId) {
    disposeTraceInspector();
    S.traceUi = createTraceUi(d.runId);
  }
  const ui = S.traceUi;
  const sourceSummary = el("summary", { text: d.tracks.traceFile ? "Trace 来源与统计口径" : "没有 trace 文件" });
  const sourcePath = el("div", { class: "mono", text: d.tracks.traceFile || "（该 Run 没有可读取的 Trace 文件）" });
  const sourceFormula = el("p", { class: "hint", text: "等待 Trace 统计……" });
  const source = el("details", { class: "trace-source" }, [sourceSummary, sourcePath, sourceFormula]);

  const modeTurns = el("button", { type: "button", text: "逐轮检查器" });
  const modeRaw = el("button", { type: "button", text: "原始事件" });
  const businessStat = el("span", { class: "chip", text: "业务事件 —" });
  const streamStat = el("span", { class: "chip", text: "流式增量 —" });
  const turnStat = el("span", { class: "chip", text: "轮次 —" });
  const segmentStat = el("span", { class: "chip", text: "执行段 —" });
  const rawStat = el("span", { class: "chip", text: "原始行 —" });
  const unknownStat = el("span", { class: "chip warn", text: "未知行 —", hidden: true });
  const stats = el("div", { class: "trace-stats" }, [
    businessStat, streamStat, turnStat, segmentStat, rawStat, unknownStat,
  ]);
  const search = el("input", {
    class: "trace-search",
    type: "text",
    value: ui.query,
    placeholder: "搜索事件、工具、序号或 ID…",
    "aria-label": "搜索 Trace",
  });
  const showStream = el("input", { type: "checkbox" });
  showStream.checked = ui.showStream;
  const jump = el("select", { class: "trace-jump", "aria-label": "跳到轮次" }, [
    el("option", { value: "", text: "跳到轮次…" }),
  ]);
  const expandAll = el("button", { type: "button", text: "全部展开" });
  const collapseAll = el("button", { type: "button", text: "全部折叠" });
  const filterButtons = new Map();
  const filters = el("div", { class: "trace-filters", "aria-label": "Trace 分类筛选" },
    TRACE_FILTERS.map(([key, label]) => {
      const button = el("button", { type: "button", text: label });
      filterButtons.set(key, button);
      return button;
    }));
  const toolbar = el("div", { class: "trace-toolbar" }, [
    el("div", { class: "trace-toolbar-main" }, [
      el("div", { class: "trace-mode-group" }, [modeTurns, modeRaw]),
      stats,
      search,
    ]),
    el("div", { class: "trace-toolbar-actions" }, [
      filters,
      el("label", { class: "trace-check" }, [showStream, "显示流式增量"]),
      jump,
      expandAll,
      collapseAll,
    ]),
  ]);
  const status = el("p", { class: "trace-refresh-status", text: "正在读取 Trace……" });
  const content = el("div", { class: "trace-content" }, []);
  const root = el("section", { class: "trace-inspector", "aria-busy": "true" }, [
    source, toolbar, status, content,
  ]);
  ui.dom = {
    root,
    sourceSummary,
    sourcePath,
    sourceFormula,
    modeTurns,
    modeRaw,
    businessStat,
    streamStat,
    turnStat,
    segmentStat,
    rawStat,
    unknownStat,
    search,
    showStream,
    jump,
    expandAll,
    collapseAll,
    filterButtons,
    status,
    content,
  };
  view.appendChild(root);

  const paintNow = () => {
    clearTimeout(ui.searchTimer);
    ui.searchTimer = 0;
    paintTraceInspector(ui, false);
  };
  modeTurns.addEventListener("click", () => { ui.mode = "turns"; paintNow(); });
  modeRaw.addEventListener("click", () => { ui.mode = "raw"; paintNow(); });
  for (const [key, button] of filterButtons) {
    button.addEventListener("click", () => { ui.filter = key; paintNow(); });
  }
  search.addEventListener("compositionstart", () => {
    ui.composing = true;
    clearTimeout(ui.searchTimer);
    ui.searchTimer = 0;
  });
  search.addEventListener("input", () => {
    ui.query = search.value;
    if (ui.composing) return;
    clearTimeout(ui.searchTimer);
    ui.searchTimer = setTimeout(() => {
      ui.searchTimer = 0;
      if (S.traceUi === ui && traceInspectorRootConnected(ui)) paintTraceInspector(ui, false);
    }, 150);
  });
  search.addEventListener("compositionend", () => {
    ui.composing = false;
    ui.query = search.value;
    paintNow();
  });
  showStream.addEventListener("change", () => { ui.showStream = showStream.checked; paintNow(); });
  jump.addEventListener("change", () => {
    if (!jump.value) return;
    const target = document.getElementById(jump.value);
    if (target) target.scrollIntoView({ block: "start", behavior: "smooth" });
    jump.value = "";
  });
  expandAll.addEventListener("click", () => {
    if (!ui.presentation) return;
    for (const turn of ui.presentation.turns) {
      ui.touched.add(turn.id);
      ui.expanded.add(turn.id);
    }
    paintNow();
  });
  collapseAll.addEventListener("click", () => {
    if (!ui.presentation) return;
    for (const turn of ui.presentation.turns) ui.touched.add(turn.id);
    ui.expanded.clear();
    paintNow();
  });

  updateTraceControls(ui);
  if (ui.presentation) {
    updateTraceFacts(ui, d, ui.presentation);
    setTraceRefreshStatus(ui, "正在刷新 Trace……", false);
    paintTraceInspector(ui, false);
  }
  void refreshTraceInspector(d, { preserveScroll: false });
}

// ── 恢复

function renderRecovery(view, d) {
  const { checkpointId, decisions } = d.recovery;
  const renderItem = (item) => el("p", {
    text: "· " + [item.what, item.sideEffectState, item.toolCallId, item.actionId, item.jobId].filter(Boolean).join(" · "),
  });
  view.appendChild(el("h4", { text: "§18.2 三条分支的命中次数" }));
  const keys = Object.keys(d.recovery.branchCounts);
  view.appendChild(
    el("p", {
      class: keys.length ? "mono" : "muted",
      text: keys.length
        ? keys.map((k) => k + " × " + d.recovery.branchCounts[k]).join("、")
        : "（这个 Run 没有发生过 resume）",
    }),
  );
  view.appendChild(
    el("p", {
      class: "muted",
      text: "IDEMPOTENT_RETRY 直接重跑，OBSERVE_FIRST 先观察外部状态，RECOVERY_REQUIRED 等待人工核实。",
    }),
  );

  view.appendChild(el("h4", { text: "状态未知、等人确认的副作用" }));
  if (d.recovery.items.length === 0) {
    view.appendChild(el("p", { class: "muted", text: "（无）" }));
  } else {
    for (const i of d.recovery.items) {
      view.appendChild(renderItem(i));
    }
  }

  if (checkpointId) view.appendChild(el("p", { class: "mono", text: "核实检查点 · " + checkpointId }));
  if (d.status === "RECOVERY_REQUIRED" && (!checkpointId || !d.recovery.items.length)) {
    view.appendChild(el("p", { text: "缺少核实检查点或操作记录，请刷新后核对。" }));
  } else if (!d.parentRunId && !d.liveInThisProcess && d.status === "RECOVERY_REQUIRED") {
    const note = el("input", { type: "text", placeholder: "核实说明（保存到本地历史和 Trace）" });
    view.appendChild(el("h4", { text: "处理本次核实" }));
    view.appendChild(note);
    const scope = commandScope();
    const decide = (recoveryDecision) => cmd(d.runId, "/resume", {
      recoveryCheckpointId: checkpointId, recoveryDecision, recoveryNote: note.value,
    }, scope);
    const resume = el("button", {
      class: "primary",
      text: "CONTINUE（我已人工确认外部状态）",
      onclick: () => decide("CONTINUE"),
    });
    const context = document.createElement("atlas-resume-context");
    context.configure(d, S.service, (ready) => { resume.disabled = !ready; });
    view.append(context, el("div", { class: "row" }, [
      resume,
      el("button", {
        class: "danger",
        text: "ABORT（不继续，收在 CANCELLED）",
        onclick: () => decide("ABORT"),
      }),
    ]));
    view.appendChild(
      el("p", {
        class: "muted",
        text: "本次决策只适用于上方检查点。停止执行后仍需核实外部操作是否已经生效。",
      }),
    );
  }

  if (decisions.length) view.appendChild(el("h4", { text: "人工核实记录" }));
  for (const entry of decisions) {
    view.appendChild(el("p", {
      text: [entry.decision, new Date(entry.at).toLocaleString(), entry.recoveryCheckpointId].join(" · "),
    }));
    for (const item of entry.items) view.appendChild(renderItem(item));
    if (entry.note) view.appendChild(el("p", { class: "muted", text: "说明 · " + entry.note }));
  }
  if (d.outcome && d.outcome.incompleteItems.length) {
    view.appendChild(el("h4", { text: "未完成项" }));
    for (const i of d.outcome.incompleteItems) {
      view.appendChild(el("p", { text: "· " + i.what + "：" + i.why }));
    }
  }
  if (d.outcome && d.outcome.summary) {
    view.appendChild(el("h4", { text: "结果与交接（outcome.summary）" }));
    view.appendChild(el("pre", { text: d.outcome.summary }));
  }
}

// ═══════════════════════════════════════════════════════════ 等人面板

function renderPending() {
  const box = document.getElementById("pending");
  clear(box);
  const items = S.pending;
  box.hidden = items.length === 0;
  for (const p of items) {
    box.appendChild(
      p.kind === "APPROVAL"
        ? approvalCard(p)
        : p.kind === "HANDOFF"
          ? handoffCard(p)
          : questionCard(p),
    );
  }
}

function approvalCard(p) {
  const a = p.approval;
  const card = el("div", { class: "card" }, [
    el("h3", { text: "要不要批准这一步？" }),
    el("div", {}, [
      el("span", { class: "toolname", text: a.toolName }),
      " ",
      el("span", { class: "chip", text: a.effectType }),
      " ",
      el("span", { class: "chip", text: a.reversibility }),
    ]),
    el("div", { class: "kv", text: a.scopeKind + "：" + a.scopeValue }),
    el("div", { class: "kv", text: "自动放行没覆盖它：" + a.why }),
  ]);
  /**
   * 【定】PROCESS scope 必须把命令原文打出来。
   *
   * `scope.value` 对一条 shell 命令是**程序名集合**（§12.4 不以自由文本作为
   * 授权边界），于是 `rm -rf build` 与 `rm -rf /` 在那一行里长得一模一样。
   * 那不是审批，那是盲批 —— 一个看起来有闸门、实际什么都没拦住的闸门，
   * 比没有闸门更糟，因为它还会让人以为自己确认过了。
   */
  if (a.command !== undefined) {
    if (a.description) card.appendChild(el("div", { class: "kv", text: a.description }));
    card.appendChild(el("pre", { text: a.command }));
    card.appendChild(
      el("div", {
        class: a.allowNetwork ? "kv bad" : "kv",
        // 与 CLI 的 main.ts、run_shell 的 description ① 是同一句话的三处；
        // 分叉过一次（description 承诺「系统临时目录」而实现只放行 per-call $TMPDIR）。
        /**
         * 【定】这句话必须跟着**执行特权档位**变（ADR-0012）。
         *
         * 它此前是一句写死的保证。UNRESTRICTED 档下那句话是假的 ——
         * 而这里是 EXECUTE 唯一的人工边界，一个在批准的那一刻给出
         * 方向相反的保证的界面，比不给保证更糟。
         * 与 CLI 的 main.ts、run_shell 的 description ① 是同一句话的三处；
         * 分叉过一次（description 承诺「系统临时目录」而实现只放行
         * per-call $TMPDIR），所以这三处必须一起改。
         */
        text:
          S.service && S.service.executionPrivilege === "UNRESTRICTED"
            ? "⚠️ 本次运行无沙箱（UNRESTRICTED）：这条命令可写任意路径、可联网，" +
              "直接作用在这台机器上"
            : "沙箱：只能写 workspace 与本次调用的 $TMPDIR；" +
              (a.allowNetwork ? "本次允许联网" : "禁止联网"),
      }),
    );
    /**
     * 这条命令自称要交付什么（ADR-0010）。人批准的不只是「跑这条命令」，
     * 还有「它自称要交付这个文件」—— 那是选「执行前声明」而不是
     * 「执行后扫 workspace」的一半理由，不显示等于没兑现。
     */
    if (a.artifactPath) {
      card.appendChild(
        el("div", { class: "kv", text: "声明的交付物：" + a.artifactPath + "（" + a.artifactRole + "）" }),
      );
    }
  }
  /**
   * 【定】外部 MCP 工具（ADR-0011）。**与 CLI 的 main.ts 是同一份内容的两处。**
   *
   * 它是独立的一支，不能并进上面 `a.command` 那一支 —— 那支会打出
   * 「沙箱：只能写 workspace 与 $TMPDIR」，而 MCP 工具**没有沙箱**。
   * 在审批的那一刻给出一句方向相反的保证，比不给保证更糟。
   *
   * 整份入参打出来、不挑字段：Atlas 不解析 MCP 的参数（那正是"换个 MCP
   * 只改配置"的代价），所以没有哪个字段能被认定为"关键字段"。
   */
  if (a.humanApproval) {
    card.appendChild(el("strong", { text: a.humanApproval.summary }));
    card.appendChild(el("pre", { text: a.humanApproval.details.join("\n") }));
  }
  if (a.externalArgs !== undefined) {
    card.appendChild(el("pre", { text: a.externalArgs }));
    card.appendChild(
      el("div", {
        class: "kv bad",
        text:
          "此工具由外部 MCP 服务器执行，不在沙箱内 —— " +
          "Atlas 不解析它的参数，也不约束它能读写什么。",
      }),
    );
  }
  /**
   * 【定】本机屏幕上的一次点击 / 输入（ADR-0013）。**与 CLI 的 GUI 分支是同一份
   * 内容的两处**（服务端 `describeForApproval` 唯一给出）。
   *
   * 只给坐标的审批是盲批：「点保存」与「点删除」在坐标里长得一样，所以这里打的是
   * 那个点上的应用、窗口与控件。它也是独立的一支 —— GUI 动作无论 `--sandbox`
   * 是哪一档都不在沙箱内，并进 `a.command` 那支就会给出一句方向相反的保证。
   */
  if (a.cloud !== undefined) {
    // 上传清单与可读写的持久卷范围均由审批卡展示。
    card.appendChild(el("div", { class: "kv", text: a.cloud.summary }));
    card.appendChild(el("pre", { text: a.cloud.command }));
    if (a.cloud.uploads.length > 0) {
      card.appendChild(
        el("div", { class: "kv warn", text: "⚠️ 这些文件会离开本机：" + a.cloud.uploads.join("、") }),
      );
    }
    if (a.cloud.downloads.length > 0) {
      card.appendChild(el("div", { class: "kv", text: "取回到 workspace：" + a.cloud.downloads.join("、") }));
    }
    card.appendChild(el("div", { class: "kv", text: "出网：" + a.cloud.network }));
    for (const b of a.cloud.boundaries) card.appendChild(el("div", { class: "muted", text: b }));
  }
  if (a.gui !== undefined) {
    card.appendChild(el("div", { class: "kv", text: "即将操作屏幕：" + a.gui.summary }));
    if (a.gui.details.length > 0) card.appendChild(el("pre", { text: a.gui.details.join("\n") }));
    card.appendChild(
      el("div", {
        class: "kv bad",
        text:
          "GUI 动作直接作用在这台机器上，不在沙箱内 —— " +
          "执行前还会复核目标窗口与画面，变了就不点。",
      }),
    );
  }
  card.appendChild(
    el("div", { class: "row" }, [
      el("button", {
        class: "primary",
        text: "批准",
        onclick: () => answer(p, { kind: "APPROVAL", approved: true }),
      }),
      /**
       * 「批准，且本次 Run 不再问」（ADR-0012）。
       *
       * 【定】它与「批准」是**两个**按钮，不是一个带勾选框的。
       * 两者留下的事实不同（这一次记 HUMAN，之后那些记 AUTO），
       * 而一个默认勾上的复选框会让人在没注意的情况下把后者也选了 ——
       * 那等于替他宣称"我逐条批准过全部"。
       *
       * 【定】它只提升**这一个 Run**，不动全局档位。全局档位有它自己的
       * 开关，两个入口做同一件事迟早出现说不清的状态。
       */
      ...(a.humanApproval ? [] : [el("button", {
        text: "批准，本次 Run 不再问",
        title:
          "只对这个 Run 生效、不落盘。之后的放行会记为 decidedBy=AUTO —— " +
          "与你亲手批准的那些在时间线上可以区分。",
        onclick: () =>
          answer(p, { kind: "APPROVAL", approved: true, alwaysForRun: true }),
      })]),
      el("button", {
        class: "danger",
        text: "拒绝",
        onclick: () => answer(p, { kind: "APPROVAL", approved: false, reason: "用户在界面上拒绝" }),
      }),
    ]),
  );
  return card;
}

function handoffCard(p) {
  const h = p.handoff;
  const note = el("input", { type: "text", placeholder: "可以先写一句说明（可留空）" });
  return el("div", { class: "card" }, [
    el("h3", { text: "需要你接手一步" }),
    el("div", { class: "kv", text: "要做什么：" }),
    el("pre", { text: h.instructions }),
    el("div", { class: "kv", text: "做完之后应该能看到：" }),
    el("pre", { text: h.expectedCompletion }),
    note,
    el("div", { class: "row" }, [
      el("button", {
        class: "primary",
        text: "我做完了",
        onclick: () => answer(p, { kind: "HANDOFF", note: note.value }),
      }),
    ]),
    // §20.3【定】：完成信号 ≠ 任务成功，系统会重新 Observation。
    // 这句话必须在界面上，否则「点一下就算做完」会变成用户的心智模型。
    el("p", { class: "muted", text: "系统会重新去核实，不会只凭你说完成就往下走。" }),
  ]);
}

function questionCard(p) {
  const q = p.question;
  const card = el("div", { class: "card" }, [
    el("h3", { text: "需要你定一下" }),
    el("div", { class: "body", text: q.question }),
  ]);
  for (const o of q.options) {
    card.appendChild(
      el("button", {
        class: "opt",
        text: o,
        onclick: () => answer(p, { kind: "QUESTION", choice: o }),
      }),
    );
  }
  const free = el("input", { type: "text", placeholder: "或者自己写一个答案" });
  card.appendChild(free);
  card.appendChild(
    el("div", { class: "row" }, [
      el("button", {
        text: "用我写的",
        onclick: () => {
          const choice = free.value.trim();
          if (!choice) return free.focus();
          return answer(p, { kind: "QUESTION", choice });
        },
      }),
      // 【定】「你自己定」是一条**正常的降级路径**，不是错误（阶段 3.5 决 3）。
      // 措辞跟着语义走，不要写成「跳过」。
      el("button", {
        text: "你自己定",
        onclick: () => answer(p, { kind: "QUESTION", choice: "" }),
      }),
    ]),
  );
  return card;
}

async function answer(request, payload) {
  const { runId, pendingId } = request;
  // 已移除按钮的点击可能已经入队。即使后端仍在等旧任务，这里也不能批准它。
  if (runId !== S.runId || !S.pending.some((p) => p.runId === runId && p.pendingId === pendingId)) return;
  const stream = S.sse;
  try {
    await api("/api/pending/" + encodeURIComponent(pendingId), { method: "POST", body: {
      ...payload, activeWorkspaceId: S.activeWorkspaceId, expectedApprovalMode: S.service.approvalModeId,
      runId,
    } });
    if (stream !== S.sse) return;
    S.pending = S.pending.filter((p) => p.pendingId !== pendingId);
    renderPending();
  } catch (err) {
    toast(err.message, true);
    void refresh();
  }
}

// ═══════════════════════════════════════════════════════════ 命令与刷新

// 续跑按钮使用渲染那一刻显示的权限。列表刷新先于详情返回时不能偷换成新档位。
function commandScope() {
  return { activeWorkspaceId: S.activeWorkspaceId, expectedApprovalMode: S.service.approvalModeId };
}

async function cmd(runId, suffix, body, scope = commandScope()) {
  if (S.runId !== runId || S.activeWorkspaceId !== scope.activeWorkspaceId) return;
  try {
    await api("/api/runs/" + encodeURIComponent(runId) + suffix, {
      method: "POST",
      body: { ...body, ...scope },
    });
    toast("已提交");
    await refresh();
  } catch (err) {
    toast(err.message, true);
    await refresh().catch((e) => toast(e.message, true));
  }
}

// 审批模式的改变不产生 RunEvent。只在续跑环境变化时重取详情，避免轮询打断正在编辑的输入。
async function checkResumeEnvironment() {
  const detail = S.detail;
  if (document.hidden || !S.service) return;
  const state = await api("/api/state");
  if (S.detail !== detail) return;
  const item = detail && state.runs.find((r) => r.runId === detail.runId);
  if (detail?.jobs.length || state.activeWorkspaceId !== S.activeWorkspaceId ||
      state.service.approvalModeId !== S.service.approvalModeId ||
      state.service.elevatedRunId !== S.service.elevatedRunId ||
      state.service.executionPrivilege !== S.service.executionPrivilege ||
      (item && (item.liveInThisProcess !== detail.liveInThisProcess || item.status !== detail.status))) {
    await refresh();
  }
}
const checkEnvironment = () => void checkResumeEnvironment().catch((err) => toast(err.message, true));
window.addEventListener("focus", checkEnvironment);
setInterval(checkEnvironment, 12000);

let refreshSequence = 0;
async function refresh() {
  const ticket = ++refreshSequence;
  const state = await api("/api/state");
  if (ticket !== refreshSequence) return;
  if (!state.preferences?.execution || !state.service?.budgetVersion ||
      typeof state.service.longGuardFailures !== "boolean" || !state.service.onBudgetExhausted) {
    S.incompatible = true;
    clearWorkspaceSelection();
    for (const control of document.querySelectorAll("button, input, textarea, select")) control.disabled = true;
    const message = "工作台已更新，请在终端重启 npm run ui 并打开新链接。";
    document.getElementById("empty").textContent = message;
    throw new Error(message);
  }
  if (S.activeWorkspaceId && state.activeWorkspaceId !== S.activeWorkspaceId) clearWorkspaceSelection();
  S.service = state.service;
  S.execution = state.preferences.execution;
  S.runs = state.runs;
  S.workspaces = state.workspaces || [];
  S.activeWorkspaceId = state.activeWorkspaceId || "";
  renderService();
  renderWorkspaces();
  renderRuns();
  if (S.runId) {
    /**
     * 【定】记下发起这次请求时选的是哪个 Run，回来之后**再核对一次**。
     *
     * 没有这道 guard 的话，切到 B 之后 A 的慢响应回来会把 `S.detail` 覆盖成 A ——
     * 界面上标题是 B、内容是 A。这类竞态在本地服务上窗口很小，但它一旦发生，
     * 人是看不出来的（两个 Run 长得像）。
     */
    const askedFor = S.runId;
    const current = () => ticket === refreshSequence && S.runId === askedFor &&
      state.activeWorkspaceId === S.activeWorkspaceId;
    let d;
    try {
      d = await api("/api/runs/" + encodeURIComponent(askedFor));
    } catch (err) {
      if (current()) toast(err.message, true);
      return;
    }
    if (!current()) return;
    S.detail = d;
    if (d.liveInThisProcess && !S.sse) connectSSE(d.runId, d.cursor);
    if (!d.liveInThisProcess && S.sse) {
      S.sse.close();
      S.sse = null;
      S.stream = "";
    }
    if (d.status === "BUDGET_REQUIRED" && d.budget.checkpoint && S.lastCheckpoint !== d.budget.checkpoint.checkpointId) {
      S.lastCheckpoint = d.budget.checkpoint.checkpointId;
      S.tab = "budget";
      document.getElementById("view").scrollTop = 0;
    }
    if (d.status !== "BUDGET_REQUIRED") S.checkpointPanel = null;
    S.pending = (d.pending || []).filter((p) => p.runId === askedFor);
    document.getElementById("empty").hidden = true;
    document.getElementById("runview").hidden = false;
    renderRunbar();
    renderTabs();
    if (canRefreshTraceInspectorInPlace()) {
      await refreshTraceInspector(d, { preserveScroll: true });
    } else {
      renderView();
    }
    renderPending();
  }
}

/**
 * 收到事件 → 去抖 → **全量重取**。
 *
 * 不做客户端增量合并，理由见 `projection.ts` 结尾那段：跨窗口的工具活动
 * （调用在前一窗口、结果在后一窗口）按 id 覆盖会把入参擦掉，
 * 要做就得做字段级合并 —— 那是一个有真实 bug 空间的设计，
 * 而全量重取的成本是几毫秒。
 */
function scheduleRefresh() {
  // 连续输出时仍按窗口刷新。若每个事件都重置定时器，会一直等到工具结束才看到进度。
  if (S.refreshTimer) return;
  S.refreshTimer = setTimeout(() => {
    S.refreshTimer = 0;
    void refresh().catch(() => {});
  }, 350);
}

function selectRun(runId) {
  clearRunSelection();
  S.runId = runId;
  S.traceUi = createTraceUi(runId);
  S.modelAuditUi = createModelAuditUi(runId);
  renderRuns();
  void refresh().catch((err) => toast(err.message, true));
}

/**
 * 事件流。游标是 transcript sequence（D-2 那条统一序列）——
 * 一个数字同时定位两条轨道，所以重连只带一个 `since` 就够。
 */
function connectSSE(runId, since) {
  let frame = 0;
  const es = new EventSource(
    "/api/runs/" + encodeURIComponent(runId) + "/events?since=" + since + "&t=" + encodeURIComponent(TOKEN),
  );
  S.sse = es;
  // A → B → A 时 runId 又相同，必须同时校验连接实例，不能让旧流覆盖新卡片。
  const workspaceId = S.activeWorkspaceId;
  const current = () => S.sse === es && S.runId === runId && S.activeWorkspaceId === workspaceId;
  es.onmessage = (m) => {
    if (!current()) return;
    let e;
    try {
      e = JSON.parse(m.data);
    } catch {
      return;
    }
    if (e.type === "ModelStreamDelta") {
      S.stream += e.payload.text;
      if (!frame && S.tab === "timeline") frame = requestAnimationFrame(() => {
        frame = 0;
        if (!current() || S.tab !== "timeline" || !S.stream) return;
        const body = document.querySelector("#view .body.stream");
        if (body) body.textContent = S.stream;
        else renderView();
      });
      return;
    }
    S.stream = "";
    scheduleRefresh();
  };
  es.addEventListener("RunPaused", () => {
    if (current()) scheduleRefresh();
  });
  es.addEventListener("pending", (m) => {
    if (!current()) return;
    try {
      S.pending = JSON.parse(m.data).filter((p) => p.runId === runId);
      renderPending();
      checkEnvironment();
    } catch {
      /* 忽略 */
    }
  });
  /**
   * 【定】重连失败要说出来。
   *
   * EventSource 自己会重连，并把 `Last-Event-ID` 带上（服务端现在真的读它了，
   * 见 `readCursor`）。但有一种失败它永远退不出来：**服务重启后 Token 轮换**，
   * 旧 Token 的连接会一直 401 重试。原本这里什么都不做，页面上没有任何提示，
   * 用户只会看到「不再更新了」。
   */
  es.onerror = () => {
    if (!current()) return;
    if (es.readyState === EventSource.CLOSED) {
      toast("事件流已断开（服务可能重启过 —— 用终端新打印的 URL 重开）", true);
    }
  };
}

// ═══════════════════════════════════════════════════════════════ 启动

document.getElementById("runmodel").addEventListener("change", renderModelInfo);
const draft = document.getElementById("task");
const goalToggle = document.getElementById("goal-toggle");
const isGoal = (text) => /^\/goal(?:\s|$)/u.test(text.trimStart());
const objective = () => draft.value.trimStart().slice("/goal".length).trimStart();
// 手动输入前缀、勾选、插入技能和切换工作区共用草稿，不在普通文本之外存放隐含的目标开关。
function syncGoal() {
  const goal = !draft.readOnly && isGoal(draft.value);
  goalToggle.checked = goal;
  document.getElementById("goal-choice").hidden = draft.readOnly;
  document.getElementById("goal-help").hidden = !goal;
  document.getElementById("meeting-choice").hidden = !S.service?.meetingTask || goal;
  draft.setCustomValidity("");
  if (!goal) return;
  const body = objective().trimEnd();
  const rest = body.slice(skillPrefix(body).end).trimStart();
  if (!rest || Array.from(body).length > 4000) {
    draft.setCustomValidity("请在 /goal 后填写 1 至 4000 字的目标和验收条件。");
  } else if (/^(?:pause|resume|clear|status|edit(?:\s.*)?)$/isu.test(rest)) {
    draft.setCustomValidity("请填写具体目标，在执行记录中查看进度、取消或恢复执行。");
  }
}
draft.addEventListener("input", syncGoal);
goalToggle.addEventListener("change", () => {
  draft.value = goalToggle.checked ? "/goal " + draft.value.trimStart() : objective();
  syncGoal();
  draft.focus();
});
document.getElementById("skill-insert").addEventListener("change", (event) => {
  const picker = event.target;
  if (!draft.readOnly && picker.value) {
    // 只在已有点名后追加。正文中的路径、示例和换行原样保留。
    const task = goalToggle.checked ? objective() : draft.value.trimStart();
    const { names, end } = skillPrefix(task);
    const before = task.slice(0, end);
    const prefix = names.has(picker.value) ? before : (before ? before + " " : "") + skillCommand(picker.value);
    const after = task.slice(end).trim() === "/" ? "" : task.slice(end);
    const tail = /^[ \t]*(?:使用技能[：:]|`{3,}|~{3,})/u.test(after) ? "\n" + after.trimStart()
      : /^\s/u.test(after) ? after : " " + after;
    draft.value = (goalToggle.checked ? "/goal " : "") + prefix + tail;
    syncGoal();
    draft.focus();
  }
  picker.value = "";
});

let freeTask = "";
function setMeeting(enabled) {
  const input = document.getElementById("task");
  if (enabled && !input.readOnly) freeTask = input.value;
  input.readOnly = enabled;
  input.value = enabled ? S.service.meetingTask : freeTask;
  document.getElementById("meeting").checked = enabled;
  document.getElementById("meeting-help").hidden = !enabled;
  renderSkillOptions();
  syncGoal();
}
document.getElementById("meeting").addEventListener("change", (e) => setMeeting(e.target.checked));
document.getElementById("newrun").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const task = document.getElementById("task").value.trim();
  if (!task) return;
  const meeting = document.getElementById("meeting").checked;
  if (pendingWorkspaceAction || !S.activeWorkspaceId) return;
  const state = document.getElementById("startstate");
  lockWorkspace(true);
  state.textContent = "正在启动……";
  try {
    const mode = document.getElementById("approvalmode").value;
    // 预算：只送填了值的那几条。一条都没填就整个字段不送 ——
    // 送一个空对象与不送在服务端等价，但少一个字段就少一次"它到底改没改"的疑问。
    const budgetMode = document.getElementById("budgetmode").value;
    const guardFailures = budgetMode === "UNLIMITED" ? document.getElementById("budgetguard").checked : undefined;
    const budgets = budgetMode === "STANDARD" ? readBudgetInputs() : undefined;
    const picker = document.getElementById("runmodel");
    const modelSelection = JSON.parse(picker.value);
    if (S.service.modelOptions[picker.selectedIndex]?.supportsThinkingEffort) {
      modelSelection.thinkingEffort = document.getElementById("run-effort").value;
    }
    const r = await api("/api/runs", {
      method: "POST",
      body: { ...(meeting ? { meeting } : { task }), activeWorkspaceId: S.activeWorkspaceId, modelSelection, expectedApprovalMode: mode,
        budgetMode, guardFailures, expectedBudgetVersion: S.service.budgetVersion, ...(budgets ? { budgets } : {}) },
    });
    state.textContent = "";
    delete document.getElementById("budgetfields").dataset.budgetKey;
    if (meeting) setMeeting(false);
    else document.getElementById("task").value = "";
    syncGoal();
    picker.value = Array.from(picker.options).find((o) => o.defaultSelected).value;
    renderModelInfo();
    await refresh();
    selectRun(r.runId);
  } catch (err) {
    state.textContent = err.message;
    // 另一页可能已修改全局预算。只重取数据，保留任务文本供用户核对，绝不自动重试。
    await refresh().catch((e) => toast(e.message, true));
  } finally {
    lockWorkspace(false);
  }
});

document.getElementById("refresh").addEventListener("click", () => void refresh());

document.getElementById("wspicker").addEventListener("change", (ev) => {
  void switchWorkspace(ev.target.value);
});

/**
 * 运行中随时拨审批档位（ADR-0012）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】提交栏那个选择器**同时**是运行中的开关，只有这一个控件。
 *
 * 做成两个（一个"这次用什么档"、一个"现在改成什么档"）的直接后果是界面上
 * 出现两个都自称当前档位的东西，而它们对"下一次审批会不会弹"给出不同答案。
 * 一个控件、一个事实来源：改它就立刻生效，不管有没有 Run 在跑。
 *
 * 【定】它不会让**已经弹出来**的那个审批请求消失（服务端那侧同一条【定】）。
 * 那一条已经问出口了、人看得见它，让它凭空消失比多问一次更糟。
 * 档位管的是「下一次要不要问」。
 * ══════════════════════════════════════════════════════════════════════
 */
document.getElementById("approvalmode").addEventListener("change", async (ev) => {
  const mode = ev.target.value;
  const state = document.getElementById("startstate");
  try {
    await api("/api/approval-mode", { method: "POST", body: { mode, activeWorkspaceId: S.activeWorkspaceId, expectedApprovalMode: S.service.approvalModeId } });
    state.textContent =
      mode === "AUTO"
        ? "已切到 AUTO。一般操作自动批准，要求逐次确认和正在等待的操作仍需处理。"
        : "审批档位已切到 " + mode;
    await refresh();
  } catch (err) {
    state.textContent = err.message;
    // 【定】失败要把选择器**拨回去**。留在用户选的那个值上，界面就会显示
    // 一个服务端并不认可的档位 —— 而他会据此以为自己不会再被打扰。
    await refresh();
  }
});

const wsForm = document.getElementById("wsform");
document.getElementById("wsnew").addEventListener("click", () => {
  wsForm.hidden = !wsForm.hidden;
  if (!wsForm.hidden) document.getElementById("wsinput").focus();
});
document.getElementById("wscancel").addEventListener("click", () => {
  wsForm.hidden = true;
});
wsForm.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const input = document.getElementById("wsinput");
  const path = input.value.trim();
  if (!path || pendingWorkspaceAction) return;
  lockWorkspace(true);
  try {
    const r = await api("/api/workspaces", { method: "POST", body: { path } });
    /**
     * 【定】warnings 要**显示出来**，而且不能一闪而过。
     *
     * 服务端对「目录根下有 .git / .env」只提醒不拒绝 —— 用户有权把仓库根当
     * workspace。但 Agent 在 workspace 内**有写权限**（读有黑名单挡着，写没有），
     * 那是他做决定时应该看见的事实。吞掉它等于替他做了决定。
     */
    clear(wsWarn);
    for (const w of r.warnings || []) wsWarn.appendChild(el("div", { text: "⚠️ " + w }));
    input.value = "";
    wsForm.hidden = true;
    lockWorkspace(false);
    await switchWorkspace(r.workspace.id);
  } catch (err) {
    lockWorkspace(false);
    clear(wsWarn);
    wsWarn.appendChild(el("div", { class: "bad", text: err.message }));
  }
});
const wsWarn = el("div", { class: "ws-warn" });
document.getElementById("wsbox").appendChild(wsWarn);

// 从工作台深链到某次执行，刷新时只在同一项目内定位。Token 仍只存于当前标签页。
const initialUrl = new URL(location.href);
const initialRun = initialUrl.searchParams.get("run");
const fromWorkspace = initialUrl.searchParams.get("project");
const fromTask = initialUrl.searchParams.get("conversation");
if (fromTask) document.getElementById("back-to-atlas").href = "/?conversation=" + encodeURIComponent(fromTask);
void refresh().then(() => {
  if (!initialRun) return;
  if (fromWorkspace && fromWorkspace !== S.activeWorkspaceId) {
    toast("当前项目已变化，请从工作台重新打开执行详情", true);
    return;
  }
  selectRun(initialRun);
}).catch((err) => {
  if (S.incompatible) return;
  document.getElementById("empty").textContent =
    "连不上服务：" + err.message + "（Token 过期了？重新用终端打印的那个 URL 打开）";
});

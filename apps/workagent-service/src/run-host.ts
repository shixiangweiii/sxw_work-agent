/**
 * Runtime Host 持有前台执行、进程内等待通道和后台消费循环。历史读取见 RunHistory。
 *
 * 职责（§6.6 原文）：创建并配置 Harness Runtime；从 Endpoint Registry 创建 RunSpec；
 * `resume()` 未结束的 Run；把用户输入、插话、Approval 决策、Cancel、
 * Interaction Completion、Recovery Decision 路由到对应的等待或 Interject 队列；
 * 消费 RunEvent 流，监督 AbortController 传播。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】它**不推进执行语义**（决 6，边界 grep 第 9 条）。
 *
 * 具体形态：界面上看到一个 Run 状态是 `RUNNING` 而进程里没有循环在跑它
 * （上次崩了），最自然的「修复」是在这里补一句
 * `ports.runs.setStatus(runId, "FAILED")`。**那一行会让 Layer 2 成为
 * 第二个状态推进者**，而 §23.1 的裁决规则（执行语义以 Runtime 事件为准）
 * 从此不成立 —— 且盘上看不出来。
 *
 * 正确的处置在 `UiRunListItem.liveInThisProcess`：**如实显示两个事实**
 * （盘上的状态是 RUNNING、本进程里没人在跑），让人自己得出「上次崩了」。
 * 投影不修正事实，它转述事实。
 * ══════════════════════════════════════════════════════════════════════
 */

import { RunHistory } from "./run-history.js";
import { meetingTask } from "../../../cases/meeting-actions/src/task.js";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import {
  asId,
  isLocalStop,
  stopPausedRun,
  type ResumeOptions,
  ToolRegistry,
  type ExecutionPrivilege,
  type RecoveryItem,
  type RunEvent,
  type RunId,
  type RunOutcome,
  type RunSpec,
} from "@workagent/harness-runtime";
import {
  MEETING_AGENT,
  compose,
  openWorkspaceDb,
  gitProvenance,
  type Composed,
  type ComposeOptions,
} from "../../cli/src/compose.js";
import { autoGrantVerdict, describeModes, fullAccessWarning, type ApprovalMode } from "../../cli/src/execution-policy.js";
import { hostOf, type EndpointChoice } from "../../cli/src/endpoints.js";
import { executionPlan, type BudgetOptions, type NewRunBudget } from "../../cli/src/execution-budgets.js";
import { FileTraceSink, traceRunFields } from "../../cli/src/trace/file-sink.js";
import type {
  UiExecutionPreferences,
  UiPending,
  UiRunListItem,
  UiRunPaused,
  UiServiceInfo,
} from "../../web-api.js";
import type { ModelCatalog } from "./model-catalog.js";
import { PendingHub, type PendingAnswer } from "./human-channels.js";
import { ConversationConflict, Conversations } from "./conversations.js";

export interface RunHostOptions {
  executionDefaults: () => UiExecutionPreferences;
  budgetOptions?: BudgetOptions;
  workspaceRoot: string;
  dbPath: string;
  modelCatalog: ModelCatalog;
  /** trace JSONL 的目录。与 CLI 同一个约定（`.workagent/runs/<runId>.jsonl`）。 */
  traceDir: string;
  /** 模型调用审计目录；writer 与 Layer 2 reader 必须共用这一份绝对路径。 */
  modelAuditDir: string;
  /**
   * 服务启动时的审批档位（ADR-0012）。默认 `DEFAULT`。
   *
   * 【定】它只是**初值**。之后由界面上的开关改，权威副本是
   * `RunHost.approvalMode` 那个字段 —— 而不是这里。
   * 两处都当权威的话，一次 workspace 切换（会重建 RunHost）就会把
   * 用户拨过的档位悄悄弹回启动值。
   */
  approvalMode?: ApprovalMode;
  /**
   * 执行特权档位（ADR-0012）。默认 `SANDBOXED`。
   *
   * 【定】与 `approvalMode` 不同，它**不能在运行中改**：它随 RunSpec 冻结
   * （见 `ExecutionPrivilege`），改了只能对下一个 Run 生效。
   * 服务这一层因此把它当成不可变配置 —— 要换得重启 `npm run ui`。
   */
  executionPrivilege?: ExecutionPrivilege;
  readScope?: ComposeOptions["readScope"];
  /**
   * 验收脚本用：注入脚本化 ModelPort、子集工具、固定时区等。
   *
   * `budgetOverrides` 是**生产也在用的**那一条（`--max-turns` 的落点）——
   * 它每次 `compose()` 都要重新传，因为切 workspace 会重建 RunHost。
   */
  composeOverrides?: Pick<
    ComposeOptions,
    | "modelPortOverride"
    | "profileOverride"
    | "tools"
    | "timezone"
    | "contextPolicy"
    | "mcp"
    | "skillsCatalog"
    | "memory"
    | "budgetOverrides"
    | "computer"
    | "cloudSandbox"
    | "dws"
  >;
}

export interface LiveRun {
  runId: string;
  /** 逐 Run 的取消源。审批等待挂在它上面（见 human-channels 的 signalFor）。 */
  aborter: AbortController;
  /** 本段连续的事件缓冲，供 SSE 重连按 `since` 续拉。 */
  events: RunEvent[];
  hasFullHistory?: boolean;
  outcome?: RunOutcome;
  /** 【定】只装 `terminal.reason` 这个字符串，名字跟着实际内容走。 */
  terminalReason?: string;
  /** 当前执行段是否在本进程中运行，独立于数据库里的 Run 状态。 */
  segmentActive: boolean;
  error?: string;
  /** 本段的 trace sink（写 header / event / footer 三种行，与 CLI 同一个契约）。 */
  sink?: FileTraceSink;
  /** 仅供诊断，不能将写入故障标成执行失败。 */
  traceWarning?: string;
  /**
   * 停在 `RECOVERY_REQUIRED` 时那些状态未知的副作用。
   *
   * 【定】它不在 `outcome` 里 —— 那个状态是**非终态**，按定义没有 outcome。
   * 见 `settleRecord()` 的说明。
   */
  recoveryItems?: RecoveryItem[];
}

/** `start()` / `resume()` 的返回形状。`recoveryItems` 只在非终态那条路径上有。 */
interface DriveResult {
  terminal: { reason: string; recoveryItems?: RecoveryItem[] };
  outcome?: RunOutcome;
}

/** start 还不知道 runId 时先占的哨兵。见 `claimForeground()`。 */
const STARTING = "\u0000starting";

type EventListener = (e: RunEvent) => void;
type Subscriber = { event: EventListener; paused?: (notice: UiRunPaused) => void };

export class RunHost {
  readonly conversations: Conversations;
  readonly history: RunHistory;
  private readonly db: Composed["db"];
  private readonly defaultEnvironment: Composed;
  private readonly environments = new Map<string, Composed>();
  private foregroundEnvironment?: Composed;
  private readonly pendingHub = new PendingHub();
  private readonly runs = new Map<string, LiveRun>();
  private closing?: Promise<void>;
  private readonly streamClosers = new Set<() => void>();
  private readonly publications = new Set<Promise<unknown>>();
  private readonly listeners = new Map<string, Set<Subscriber>>();
  /** 一个前台槽位，开始和恢复都在第一个事件写 header 前绑定冻结规格。 */
  private foregroundSpec?: RunSpec;
  /**
   * 同时只允许一个前台 Run。接管和提问通道没有 runId，多个前台会把问题挂到错误的任务。
   * 后台子 Run 不装配这两个通道，由父执行段负责取消和回收，不占前台槽位。
   *
   * 【定】名字是 **holder** 不是 runId：它也可能装 `STARTING` 哨兵
   * （start 已经占位、runId 还没从第一个事件里出来的那个窗口）。
   */
  private foreground?: { id: string; aborter: AbortController; done: Promise<void>; release: () => void };
  private get foregroundHolder(): string {
    return this.foreground?.id ?? "";
  }

  /**
   * 当前审批档位。**可变，且这是它的权威副本**（ADR-0012）。
   *
   * 【定】它不落盘。与 CLI 那个 `elevated` 集合同一条理由：一个跨进程
   * 存活的「已经不问了」，会让下次启动时的闸门状态取决于上次的某句话，
   * 而盘上看不出来。重启 `npm run ui` 一律回到启动参数给的那一档。
   *
   * 【定】它不进 `RunSpec`。审批档位不参与任何恢复语义 ——
   * 每一次决定的真实来源由 `ApprovalDecided.decidedBy` 逐条记着，
   * 那比一个 Run 级的概括字段准确（人可以跑到一半才切）。
   */
  private approvalMode: ApprovalMode;
  /**
   * 被人说过「本次 Run 不再问」的 Run。
   *
   * 【定】进了这个集合的 Run，其后续放行记 `decidedBy: "AUTO"` —— 与人
   * 逐条点的 `HUMAN` 事后可区分。人只看过那一条命令，后面那些他没看过。
   */
  private elevatedRunId?: string;

  constructor(private readonly opts: RunHostOptions) {
    this.approvalMode = opts.approvalMode ?? "DEFAULT";
    this.db = openWorkspaceDb(opts.dbPath);
    try {
      this.defaultEnvironment = this.environment(opts.modelCatalog.defaultEndpoint);
      this.history = new RunHistory(this.defaultEnvironment, opts, this.runs, (id) =>
        this.foregroundHolder === id ? this.foregroundEnvironment?.runtime : undefined);
      this.conversations = new Conversations(opts.workspaceRoot, opts.dbPath, this.defaultEnvironment.ports);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  selectModel(raw: unknown) {
    return this.opts.modelCatalog.select(raw);
  }

  private canRunMeeting(): boolean {
    return this.executionPrivilege() === "SANDBOXED" &&
      this.opts.composeOverrides?.dws?.snapshots.some((t) => t.definition.name === "dws_todo_create_self") === true;
  }

  meetingPrompt(): string {
    if (!this.canRunMeeting()) throw new Error("会后跟进需要本机钉钉读写权限和沙箱模式");
    for (const name of ["minutes.md", "corrections.md"]) {
      const stat = lstatSync(resolve(this.opts.workspaceRoot, name), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1) throw new Error("请在当前工作区准备普通文件 " + name);
    }
    return meetingTask;
  }

  private environment(endpoint: EndpointChoice, meeting = false): Composed {
    const key = endpoint + (meeting ? "/meeting" : "/default");
    const cached = this.environments.get(key);
    if (cached) return cached;
    const opts = this.opts;
    const composed = compose({
      workspaceRoot: opts.workspaceRoot,
      dbPath: opts.dbPath,
      modelAuditDir: opts.modelAuditDir,
      preparedEndpoint: opts.modelCatalog.get(endpoint),
      sharedDb: this.db,
      // ADR-0012：随 RunSpec 冻结的那一档。服务这一层视为不可变配置。
      executionPrivilege: opts.executionPrivilege ?? "SANDBOXED",
      readScope: opts.readScope,
      // 【定】三条通道全部走浏览器，用的是与 CLI 同一批注入点（决 4）。
      approvalDecider: this.pendingHub.approvalDecider(
        // ADR-0018：与 CLI 入口读同一个字段（main.ts），两个入口的放行档位才一致
        (a) =>
          autoGrantVerdict(a, opts.workspaceRoot, {
            cloudUploadsTrusted: opts.composeOverrides?.cloudSandbox?.config.trustUploadsToPool === true,
          }),
        () => this.approvalMode,
        (runId) => this.isRunElevated(runId),
        (runId) => this.runs.get(runId)?.aborter.signal ?? AbortSignal.abort(),
        /**
         * GUI 动作的审批描述（ADR-0013）。**晚绑定**：decider 是 compose 的入参，
         * 而 `describeForApproval` 是 compose 的产出 —— 审批发生时它早已就绪。
         * 没开 computer use 时 `computer` 不存在，恒返回 undefined。
         */
        (a) => composed.computer?.describeForApproval(a) ?? Promise.resolve(undefined),
      ),
      handoff: this.pendingHub.handoffChannel(() => this.foregroundHolder),
      question: this.pendingHub.questionChannel(
        () => this.foregroundHolder,
        () => this.approvalMode,
      ),
      /**
       * 【定】Trace 仍然落盘，Web 入口不例外。
       *
       * 事件缓冲是**进程内**的，进程一关就没了；而「这个 Run 当时发生了什么」
       * 必须留得下来 —— 界面上看历史 Run 的事件流，读的就是这些文件
       * （见 `loadTraceEvents`）。CLI 那边默认开着 trace 的理由原样适用：
       * 忘记开的那次恰恰是最想回看的那次。
       */
      trace: {
        emit: (e: RunEvent) => this.onEvent(e),
      },
      subagentExcludedPaths: [opts.traceDir],
      // 子执行只占用自己的诊断记录。父任务仍是唯一前台、交互目标和关闭时等待的执行泵。
      childTrace: (spec) => {
        let child: LiveRun | undefined;
        return {
          trace: {
            emit: (event) => {
              child ??= this.beginSegment(event.runId);
              this.onEvent(event, spec);
            },
          },
          close: (result) => {
            if (!child) return;
            if (result) this.settleRecord(child, result);
            child.segmentActive = false;
            this.finishSegment(child);
            this.remember(child);
            this.notifyPaused(child.runId);
          },
        };
      },
      ...(opts.composeOverrides ?? {}),
      // 只复用已绑定的 DWS。服务本身的 MCP 进程生命周期保持不变。
      ...(meeting ? {
        meeting, mcp: undefined, skillsCatalog: undefined, memory: undefined, computer: undefined, cloudSandbox: undefined, tools: undefined,
      } : {}),
    });
    this.environments.set(key, composed);
    return composed;
  }

  // ──────────────────────────────────────── 档位（ADR-0012）

  /** 【定】唯一出处：`opts` 里那个不可变配置。不缓存第二份。 */
  private executionPrivilege(): ExecutionPrivilege {
    return this.opts.executionPrivilege ?? "SANDBOXED";
  }

  checkApprovalMode(expected: ApprovalMode): void {
    if (this.approvalMode !== expected) {
      throw new ConversationConflict("审批方式已在其他页面更改，请重新确认后再操作。");
    }
  }

  /**
   * 拨审批档位。**立刻对正在跑的 Run 生效**（decider 每次调用重新读）。
   *
   * ── 【定】它不影响已经在等的那些审批请求 ────────────────────────────────
   *
   * 一个已经弹出来的 `UiPending` 是一个**正在 await 的 Promise**，
   * 拨档位不会把它 resolve 掉。这是对的：那一条已经问出口了，人看得见它，
   * 让它凭空消失比多问一次更糟（界面上一个请求自己不见了，
   * 而用户不知道它被批了还是被拒了）。要处理它就点按钮。
   *
   * 换句话说，档位管的是「**下一次**要不要问」。
   */
  setApprovalMode(mode: ApprovalMode): void {
    this.approvalMode = mode;
    if (mode === "CONFIRM") this.elevatedRunId = undefined;
    this.pendingHub.notify();
  }

  // 只有前台执行段可以被临时授权。与全局档位分开，防止下一次执行继承。
  elevateRun(runId: string): void {
    if (this.foregroundHolder !== runId) throw new ConversationConflict("当前执行已结束。");
    this.elevatedRunId = runId;
    this.pendingHub.notify();
  }

  revokeRunElevation(runId: string): void {
    if (this.elevatedRunId !== runId) return;
    this.elevatedRunId = undefined;
    this.pendingHub.notify();
  }

  isRunElevated(runId: string): boolean {
    return this.elevatedRunId === runId;
  }

  // ──────────────────────────────────────────────────────────── 只读

  // 每次提交和每次读取都按当前用户偏好计算，不依赖已缓存的模型装配。
  budgetPlan(defaults = this.opts.executionDefaults()) {
    return executionPlan(defaults, this.opts.composeOverrides?.budgetOverrides, this.opts.budgetOptions);
  }

  private overhead?: number;

  info(defaults?: UiExecutionPreferences): UiServiceInfo {
    const { budgetDefaults, budgetMode, budgetModeSource, budgetVersion, select } = this.budgetPlan(defaults);
    const { budgetPolicy } = select({}, { mode: "UNLIMITED" });
    /**
     * 【定】读 `composed.tools`，**不要**在这里重算成
     * `composeOverrides?.tools ?? DEFAULT_TOOLS`。
     *
     * 那是它原来的写法，而接了外部 MCP 之后它立刻不成立：MCP 的工具是
     * `compose()` 内部追加的，重算出来的列表**少掉那一截** —— 于是界面上
     * 报的工具数与固定开销起步价都偏小，而模型手里拿着的是全量。
     * 这种错看起来很正常（数字合理，只是偏小），最难被发现。
     */
    const tools = this.defaultEnvironment.tools;
    const skills = this.defaultEnvironment.skillSnapshots;
    const privilege = this.executionPrivilege();
    const effective = this.elevatedRunId ? "AUTO" : this.approvalMode;
    const warning = fullAccessWarning(effective, privilege);
    return {
      workspaceRoot: this.opts.workspaceRoot,
      dbPath: this.opts.dbPath,
      endpoint: this.opts.modelCatalog.defaultEndpoint,
      modelOptions: this.opts.modelCatalog.options,
      ...(this.canRunMeeting() ? { meetingTask } : {}),
      ...(skills.length ? { skills: skills.map(({ name, description, digest }) => ({ name, description, digest })) } : {}),
      // 【定】只取 host。完整 URL 的路径里有时带部署标识，而这一行会被贴进报告。
      // key 一个字都不出现（§22.3，判据在 verify:ui E 段）。
      endpointHost: hostOf(this.defaultEnvironment.endpointBaseUrl),
      profileId: String(this.defaultEnvironment.profile.id),
      modelId: this.defaultEnvironment.profile.modelId,
      /**
       * 【定】由档位推出，**不是硬编码描述串**（关掉 S4-6）。
       *
       * 它此前是一句写死的话 —— `autoGrantVerdict` 的第二事实来源，
       * 档位改了它会悄悄漂移，而漂移的形态是「界面上写着一句关于闸门的、
       * 听起来很确定的假话」。现在两个入口读的是同一个 `describeModes()`。
       */
      approvalMode: describeModes(effective, privilege, this.opts.readScope ?? "host"),
      readScope: this.opts.readScope ?? "host",
      elevatedRunId: this.elevatedRunId,
      approvalModeId: this.approvalMode,
      executionPrivilege: privilege,
      // 【定】算一次、判一次。原来这里连调三次并用 `!` 断非空 ——
      // 而本仓刚因为 `renderError(outcome.error!)` 那个非空断言吃过亏
      // （一个可选字段上的断言掩着一条真实的崩溃路径）。
      ...(warning ? { fullAccessWarning: warning } : {}),
      toolNames: tools.map((t) => t.definition.name),
      // 【定】调 `ToolRegistry` 的那一份，**不抄公式**。
      // 这里此前写着 `tools.length * 180`，而 §16.1 那个系数的权威副本在
      // `fixedOverheadTokens()` 里 —— 改实现时这一处不会跟着变，
      // 而界面上那个「起步价」是给人读的过拟合警报。
      fixedOverheadTokens: this.overhead ??= new ToolRegistry(tools).fixedOverheadTokens(),
      notices: this.defaultEnvironment.toolNotices,
      budgetDefaults, budgetMode, budgetModeSource, budgetVersion,
      longGuardFailures: budgetPolicy.guardFailures, onBudgetExhausted: budgetPolicy.onExhausted,
      traceDir: this.opts.traceDir,
    };
  }

  async listRuns(limit = 50): Promise<UiRunListItem[]> {
    return (await this.activity(limit)).runs;
  }

  /** 不能在最近 50 条里查找。旧执行也可打开，其他目录即便共享数据库也不可见。 */
  async ownsRun(runId: string, command = false): Promise<boolean> {
    const spec = await this.defaultEnvironment.ports.runs.getRunSpec(asId<RunId>(runId));
    if (!this.conversations.inWorkspace(spec?.workspace?.workspaceId)) return false;
    if (command && spec?.origin.kind === "SUBAGENT") {
      throw new ConversationConflict("子 Agent 仅供查看，请在父任务中操作。");
    }
    return true;
  }

  /** 两个面板必须来自同一次查询；长时间等待审批的 Run 即使排到窗口外也要能跳回。 */
  async activity(limit = 50) {
    const { rows, conversations } = await this.conversations.list();
    const runs: UiRunListItem[] = rows.filter((r, i) => i < limit || this.isLive(r.runId)).map((r) => ({
      runId: String(r.runId),
      status: r.status,
      task: r.task,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      liveInThisProcess: this.isLive(String(r.runId)),
    }));
    return { runs, conversations };
  }

  pending(runId?: string): UiPending[] {
    return this.pendingHub.list(runId);
  }

  answerPending(pendingId: string, answer: PendingAnswer): boolean {
    return this.pendingHub.answer(pendingId, answer);
  }

  onPendingChange(fn: () => void): () => void {
    return this.pendingHub.onChange(fn);
  }

  // ────────────────────────────────────────────────────────── 生命周期

  /**
   * 起一个 Run。返回 runId —— 它由 Facade 生成，第一个事件才带出来，
   * 所以这里必须等到第一个事件（通常是 `RunStarted`）。
   */
  async startRun(
    task: string,
    {
      endpoint = this.opts.modelCatalog.defaultEndpoint, meeting = false,
      conversationId, appBudget = this.budgetPlan().select(), thinkingEffort,
    }: {
      endpoint?: EndpointChoice;
      meeting?: boolean;
      conversationId?: string;
      appBudget?: NewRunBudget;
      thinkingEffort?: string;
    } = {},
  ): Promise<{ runId: string; conversationId: string }> {
    // 先占位再 await，避免两个命令都认为自己能启动。
    const signal = this.claimForeground(STARTING);
    try {
      const environment = this.environment(endpoint, meeting);
      const initial = environment.makeRunSpec(task, { entry: "WEB", applicationBudget: appBudget, thinkingEffort });
      const spec = conversationId ? await this.conversations.followUp(initial, conversationId) : initial;
      if (signal.aborted) throw new ConversationConflict("服务正在关闭，任务未启动。");
      this.foregroundEnvironment = environment;
      this.foregroundSpec = spec;
      const gen = environment.runtime.start(spec);
      const r = await this.drive(gen);
      return { ...r, conversationId: conversationId ?? r.runId };
    } catch (err) {
      this.releaseForeground(STARTING);
      throw err;
    }
  }

  async resumeRun(runId: string, options: Omit<ResumeOptions, "signal"> = {}): Promise<{ runId: string }> {
    const signal = this.claimForeground(runId);
    try {
      const spec = await this.defaultEnvironment.ports.runs.getRunSpec(asId<RunId>(runId));
      if (signal.aborted) throw new ConversationConflict("已取消恢复，未提交决定。");
      if (!spec) throw new Error(`找不到 Run：${runId}`);
      if (spec.origin.kind === "SUBAGENT") throw new ConversationConflict("请恢复父任务。");
      this.conversations.requireOpen(spec.origin.kind === "WEB" ? spec.origin.conversationId ?? runId : runId);
      this.foregroundSpec = spec;
      // 本地结束仍要核对工作区、权限和检查点，但不依赖原模型或工具仍可用。
      this.revokeRunElevation(runId);
      if (isLocalStop(options)) {
        const gen = stopPausedRun({
          workspaceRoot: this.opts.workspaceRoot,
          currentExecutionPrivilege: this.executionPrivilege(),
          currentReadScope: this.opts.readScope ?? "host",
          ports: this.defaultEnvironment.ports,
        }, asId<RunId>(runId), { ...options, signal });
        return await this.drive(gen, runId);
      }
      const { endpointId, modelId } = spec.agentSpec.model;
      const endpoint = this.opts.modelCatalog.forResume(endpointId, modelId);
      const environment = this.environment(endpoint, spec.agentSpec.agentSpecId === MEETING_AGENT);
      this.foregroundEnvironment = environment;
      const gen = environment.runtime.resume(asId<RunId>(runId), { ...options, signal });
      return await this.drive(gen, runId);
    } catch (error) {
      this.releaseForeground(runId);
      throw error;
    }
  }

  cancel(runId: string, reason = "用户在界面上取消"): void {
    if (this.foregroundHolder === runId) {
      this.foreground?.aborter.abort();
      this.foregroundEnvironment?.runtime.cancel(asId<RunId>(runId), reason);
    }
    // 只取消已存在的等待，历史记录不能因取消请求变成一个新执行段。
    this.runs.get(runId)?.aborter.abort();
  }

  stopJob(runId: string, jobId: string): void {
    if (this.foregroundHolder !== runId || !this.isLive(runId) ||
        !this.foregroundEnvironment?.runtime.stopJob(asId<RunId>(runId), jobId)) {
      throw new ConversationConflict("该进程已结束或不属于当前执行，请刷新查看。");
    }
  }

  interject(runId: string, text: string): string {
    if (this.foregroundHolder !== runId || !this.foregroundEnvironment || !this.isLive(runId)) {
      throw new ConversationConflict("当前执行已结束或切换，补充内容未送达。");
    }
    const id = this.foregroundEnvironment.runtime.interject(asId<RunId>(runId), text);
    if (!id) throw new ConversationConflict("执行已停止，补充内容未入队。");
    return id;
  }

  onStreamClose(close: () => void): (() => void) | undefined {
    if (this.closing) return;
    this.streamClosers.add(close);
    return () => this.streamClosers.delete(close);
  }

  /** SSE 订阅。先补发 `since` 之后的缓冲事件，再挂上实时监听。 */
  subscribe(runId: string, since: number, fn: EventListener, tail?: number, paused?: Subscriber["paused"]): () => void {
    if (this.closing) return () => {};
    for (const e of this.history.eventsFor(runId, since, tail)) fn(e);
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    const subscriber = { event: fn, paused };
    set.add(subscriber);
    if (paused) this.notifyPaused(runId, [subscriber]);
    return () => {
      set.delete(subscriber);
      if (!set.size && this.listeners.get(runId) === set) this.listeners.delete(runId);
    };
  }

  /** 暂停是当前段的状态，不属于可重放事件。重连时只查 SQLite，绝不从旧段的预算预警推断。 */
  private notifyPaused(runId: string, targets = [...this.listeners.get(runId) ?? []]): void {
    const segment = this.runs.get(runId);
    if (this.closing || segment?.segmentActive || !targets.some((s) => s.paused)) return;
    void this.currentPause(asId<RunId>(runId)).then((notice) => {
      // 查库期间可能已恢复、切换项目或断开连接。不能把过期检查点发给新订阅者。
      if (!notice || this.closing || this.runs.get(runId) !== segment) return;
      const listeners = this.listeners.get(runId);
      for (const target of targets) {
        if (!listeners?.has(target)) continue;
        try { target.paused?.(notice); } catch { listeners.delete(target); }
      }
    }).catch(() => {
      if (!this.closing) console.warn("无法读取暂停状态，请重新读取执行详情。");
    });
  }

  private async currentPause(runId: RunId): Promise<UiRunPaused | undefined> {
    const status = await this.defaultEnvironment.ports.runs.getStatus(runId);
    if (status === "PAUSED") return { runId, status };
    if (status !== "BUDGET_REQUIRED" && status !== "RECOVERY_REQUIRED") return;
    const entries = await this.defaultEnvironment.ports.transcript.readForInspection?.(runId);
    const snapshot = await this.history.inspectFor(runId, entries);
    if (snapshot?.status !== status) return;
    const checkpointId = status === "BUDGET_REQUIRED" ? snapshot.budget.checkpoint?.checkpointId : snapshot.recoveryCheckpointId;
    if (checkpointId) return { runId, status, checkpointId };
  }

  /**
   * 关服务。
   *
   * 【定】**先取消，再等后台把终态写完，最后才关库**（评审 codex P1-6）。
   *
   * 原实现是「cancel 完立刻 `db.close()`」。等审批时尤其明确：abort 只是让那个
   * 等待的 Promise **准备**恢复，微任务还没轮到，SQLite 已经关了 —— 随后
   * Runtime 要写的配对补齐、RUN_META 与终态状态全部撞在一个关掉的库上。
   * 「Ctrl+C 会取消正在跑的 Run」这句话因此是假的：留下的可能是一个
   * RUNNING 状态 ＋ 未配对的 tool_use，而那正是阶段 2 花了整整一批去消灭的形态。
   *
   * 超时是必须的：一个卡在网络 IO 上的 Run 不该让 Ctrl+C 永远退不出去。
   * 超时发生时如实打印 —— **不假装收尾干净了**。
   */
  close(timeoutMs = 5_000): Promise<void> {
    // 同步停止接收新的请求。重复关闭等待同一轮清理，防止重复关库。
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(() => this.shutdown(timeoutMs));
    if (this.foreground) this.cancel(this.foreground.id, "服务关闭");
    for (const record of this.runs.values()) if (record.segmentActive) record.aborter.abort();
    return this.closing;
  }

  private async shutdown(timeoutMs: number): Promise<void> {
    for (const close of this.streamClosers) {
      try { close(); } catch { console.warn("关闭 SSE 连接失败，继续清理其他连接。"); }
    }
    this.streamClosers.clear();
    this.listeners.clear();
    const foreground = this.foreground;
    if (foreground) {
      const timedOut = await Promise.race([
        foreground.done.then(() => false),
        new Promise<boolean>((ok) => setTimeout(() => ok(true), timeoutMs).unref()),
      ]);
      if (timedOut) {
        console.warn(`⚠️  前台 Run 在 ${timeoutMs}ms 内没有收尾完，仍然关库，终态可能没落盘，下次用 resume 接上。`);
      }
    }
    for (const r of this.runs.values()) this.finishSegment(r);
    this.db.close();
    if (this.publications.size) await Promise.race([
      Promise.allSettled(this.publications),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }

  // ────────────────────────────────────────────────────────────── 内部

  /**
   * 这个 host 里有没有正在跑的 Run。
   *
   * 【定】切换 workspace 前要问它 —— 中途换根会让一个正在写文件的 Run
   * 后面的读写落到另一个目录里。见 `WorkspaceHosts.switchTo`。
   */
  hasLiveRun(): boolean {
    return Boolean(this.foregroundHolder);
  }

  private isLive(runId: string): boolean {
    const r = this.runs.get(runId);
    return !!r && r.segmentActive;
  }

  /** 必须在第一个 await 之前占位。审批、提问与接管通道共用这个前台身份。 */
  private claimForeground(runId: string): AbortSignal {
    if (this.closing) throw new ConversationConflict("工作区已切换或服务正在关闭，请刷新。");
    const holder = this.foregroundHolder;
    if (holder) {
      throw new ConversationConflict("已有一个 Run 在跑，请等待它结束或先停止该任务。");
    }
    // 从首次预检起即可取消。关闭时等待整个前台生命周期，包括首个事件到来前的异步读取。
    const aborter = new AbortController();
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    this.foreground = { id: runId, aborter, done, release };
    return aborter.signal;
  }

  private releaseForeground(runId: string): void {
    if (this.foreground?.id !== runId) return;
    const foreground = this.foreground;
    this.foreground = undefined;
    foreground.aborter.abort();
    foreground.release();
    this.revokeRunElevation(runId);
    this.foregroundSpec = undefined;
    const recent = this.runs.get(runId);
    if (recent?.aborter === foreground.aborter) this.remember(recent);
    delete this.foregroundEnvironment;
  }

  /** 至多保留八条最近记录。子任务先收尾时不能淘汰仍在运行的父任务或兄弟任务。 */
  private remember(recent: LiveRun): void {
    this.runs.delete(recent.runId);
    this.runs.set(recent.runId, recent);
    for (const [id, record] of this.runs) {
      if (this.runs.size <= 8) break;
      if (!record.segmentActive) this.runs.delete(id);
    }
  }

  /**
   * 消费事件流并扇出。
   *
   * 【定】第一个事件到达就返回，剩下的在后台跑完 —— HTTP 请求不能等一个
   * 可能跑十分钟的 Run。这不是「异步优化」：同步等的话，界面上永远看不到
   * 一个正在进行中的 Run，而白盒界面的一半价值就在过程里。
   */
  private async drive(
    gen: AsyncGenerator<RunEvent, DriveResult>,
    knownRunId?: string,
  ): Promise<{ runId: string }> {
    // 预检拒绝或取消不产生事件，不得覆盖上一段的状态、轨迹或诊断。
    const first = await gen.next();
    if (first.done) {
      if (!knownRunId) throw new Error("启动失败：Run 在首个事件之前结束。");
      if (this.foreground?.aborter.signal.aborted) throw new ConversationConflict("已取消恢复，未提交决定。");
      this.releaseForeground(knownRunId);
      return { runId: knownRunId };
    }
    const runId = String(first.value.runId);
    this.foreground!.id = runId;
    // 首个事件已经经由 trace sink 开段并进过缓冲。若取消发生在认领之后，仍要终止新循环。
    const record = this.runs.get(runId)!;
    if (record.aborter.signal.aborted) this.foregroundEnvironment?.runtime.cancel(asId<RunId>(runId), "预检期间取消");
    void (async () => {
      try {
        let r = await gen.next();
        while (!r.done) r = await gen.next();
        this.settleRecord(record, r.value);
      } catch (err) {
        record.error = (err as Error).message;
      } finally {
        record.segmentActive = false;
        // 【定】收尾时 abort 等待源：Run 结束了还挂着的等待没有人会去应答它，
        // 留着会让界面上出现一个永远点不掉的卡片。
        record.aborter.abort();
        this.finishSegment(record);
        this.releaseForeground(runId);
        this.notifyPaused(runId);
      }
    })();

    return { runId };
  }

  /**
   * 把 generator 的返回值如实记下来。
   *
   * 【定】`RECOVERY_REQUIRED` 的 `recoveryItems` **必须单独存**（评审 codex P1-1）。
   *
   * 那个状态按 §10.4 是**非终态**，所以 `StartResult.outcome` 是 undefined ——
   * 而 `detail()` 原本只从 `outcome?.recoveryItems` 取恢复项。后果是界面显示
   * 「状态未知、等人确认的副作用：（无）」，同时**照常给出 CONTINUE / ABORT 按钮**：
   * 用户被要求做一个决定，却看不到自己要确认的是哪几件事。
   *
   * 这是全部评审发现里最危险的一条 —— 仓里有【定】说「只有显式决策能销账」，
   * 而一个盲着做出的决策不是决策。CLI 那边一直是打出来的（`main.ts` 收尾处）。
   */
  private settleRecord(record: LiveRun, result: DriveResult): void {
    record.terminalReason = result.terminal.reason;
    record.outcome = result.outcome;
    const items = result.terminal.recoveryItems;
    // CONTINUE 后已销账的项不能再次写进新段的 footer。
    record.recoveryItems = items?.length ? [...items] : undefined;
  }

  private beginSegment(runId: string, aborter = new AbortController()): LiveRun {
    // 两次 Web 执行之间，CLI 可能已追加一整段。内存快路径只能覆盖本段连续的事件。
    const record: LiveRun = { runId, aborter, events: [], segmentActive: true };
    this.runs.set(runId, record);
    return record;
  }

  /**
   * 事件入口。由 compose 注入的 TraceSinkPort 调用 —— 也就是说
   * **所有**事件都经过这里，包括 `executeBatch` 内部那些在主循环里补号的。
   */
  private onEvent(e: RunEvent, spec?: RunSpec): void {
    const runId = String(e.runId);
    const previous = this.runs.get(runId);
    // 在 Runtime 认领成功后的首个事件开段，预算授权事件可能先于 ResumeStarted。
    const rec = previous?.segmentActive ? previous : this.beginSegment(runId, this.foreground?.aborter);
    /**
     * 【定】`ModelStreamDelta` 不进缓冲区，只实时转发。
     *
     * 它是「正在打字」的过程量，一轮可能上百条；落地之后 transcript 上有完整
     * 正文。塞进重连缓冲的后果是：断线重连的人要把打字动画重看一遍，
     * 而缓冲区会被一堆几十字节的增量撑爆。
     */
    if (e.type !== "ModelStreamDelta") {
      if (e.type === "RunStarted") rec.hasFullHistory = true;
      if (e.type === "ResumeStarted") rec.hasFullHistory = false;
      rec.events.push(e);
      if (rec.events.length > 4096) {
        rec.events.splice(0, 1024);
        rec.hasFullHistory = false;
      }
    }
    // Trace 写失败只保留一次脱敏告警，执行与 SSE 仍按原流程继续。
    this.sinkFor(rec, spec).emit(e);
    const listeners = this.listeners.get(runId);
    for (const subscriber of listeners ?? []) {
      try { subscriber.event(e); } catch { listeners?.delete(subscriber); }
    }
  }

  /** 复用 CLI 的段编号、header 和 footer，使纯 Web 和跨入口轨迹可一起查询。 */
  private sinkFor(rec: LiveRun, spec = this.foregroundSpec): FileTraceSink {
    if (rec.sink) return rec.sink;
    const created = new FileTraceSink(
      (runId) => this.history.traceFileFor(runId),
      () => {
        if (!spec) throw new Error("缺少 Trace 所需的前台运行规格");
        return {
          ...gitProvenance(),
          ...traceRunFields(spec),
          nodeVersion: process.version,
          workspaceRoot: this.opts.workspaceRoot,
          startedAt: new Date().toISOString(),
          entry: "web",
        };
      },
      (warning) => {
        rec.traceWarning = warning;
        console.warn(warning);
      },
    );
    rec.sink = created;
    return created;
  }

  /** 段收尾：写 footer。**只写一次**，`close()` 与正常收尾都会调它。 */
  private finishSegment(rec: LiveRun): void {
    if (!rec.sink) return;
    const sink = rec.sink;
    rec.sink = undefined;
    sink.finish({
      terminal: rec.terminalReason ? { reason: rec.terminalReason } : null,
      outcome: rec.outcome ?? null,
      ...(rec.error ? { serviceError: rec.error } : {}),
      ...(rec.recoveryItems ? { recoveryItems: rec.recoveryItems } : {}),
      finishedAt: new Date().toISOString(),
    });
    if (sink.published) {
      const pending = sink.published;
      this.publications.add(pending);
      const forget = () => this.publications.delete(pending);
      void pending.then(forget, forget);
    }
  }
}

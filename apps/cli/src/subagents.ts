/** agenttool 的装配层。每个父执行段持有自己的任务表，SQLite 中的派生关系跨段有效。 */
import { isDeepStrictEqual } from "node:util";
import {
  asId, DeclarativeEffectResolver, DelegationBudget, digest, freezeRunSpec, HarnessRuntime, makeError,
  cancelledChildFacts, interruptedChildFacts, makeRunFactsEntry, needsResolution, readRunFacts, settleWallOutcome, TRUSTED_PERSONAL,
  type BudgetUsage, type ResumableRunFacts, type RunOutcome, type TranscriptEntry,
  type DelegatedResult, type ResourceStorePort,
  type AgentSpecId, type DelegationPort, type DelegationSession, type EndpointCapabilityProfile,
  type PreparedAction, type RunId, type RunListItem, type RunSpec, type RunSpecId, type RunStatus, type RuntimePorts,
  type StartResult, type ToolExecutionContext, type ToolExecutionOutcome, type TraceSinkPort,
} from "@workagent/harness-runtime";
import {
  AttachmentHandler, attachmentSnapshot, CommonToolHandler, CommonVerifier, declareUnmetSnapshot,
  readResourceSnapshot, snapshotAttachment, type SubagentChannel,
} from "@workagent/tools-common";
import { SUBAGENT_PROMPT } from "./system-prompts.js";

const MAX_ACTIVE = 3;
const MAX_CHILDREN = 6;
const SUMMARY_CHARS = 4_000;
const MAX_GAPS = 6;
const GAP_CHARS = 256;
const CHILD_AGENT = asId<AgentSpecId>("agent_subagent");
const childResource = {
  ...readResourceSnapshot,
  definition: {
    ...readResourceSnapshot.definition,
    description: "分页读取本子任务的换段恢复索引、工具回执及外置文本。仅能使用本任务获得的 ref。按 nextStartLine、nextLineOffset 续读。",
  },
};
const childTools = (attached: boolean) => [declareUnmetSnapshot, childResource, ...(attached ? [attachmentSnapshot] : [])];
type Parent = Parameters<DelegationPort["open"]>[0];
type Closing = "PAUSE" | "STOP";

export type ChildTrace = (spec: RunSpec) => { trace: TraceSinkPort; close(result?: StartResult): void };

interface Config {
  ports: () => RuntimePorts;
  profile: EndpointCapabilityProfile;
  workspaceRoot: string;
  childResources(spec: RunSpec): ResourceStorePort;
  excludedPaths: string[];
  assertAttachmentPath?: (target: string) => void;
  childTrace?: ChildTrace;
}

interface Child {
  id: RunId;
  spec: RunSpec;
  status: RunStatus;
  notified?: boolean;
  diagnostic?: string;
  uncertain?: boolean;
  settled?: { budgetUsage: BudgetUsage; finalOutcome: RunOutcome };
  active?: { done: Promise<void>; stop(mode: Closing): void };
}

function settledFacts({ finalOutcome, budgetUsage }: Pick<ResumableRunFacts, "finalOutcome" | "budgetUsage">) {
  return finalOutcome && { finalOutcome, budgetUsage };
}

function clip(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

function reject(safeMessage: string): ToolExecutionOutcome {
  return {
    ok: false, output: "", sideEffectState: "NOT_STARTED",
    error: makeError({
      code: "AGENT_REQUEST_REJECTED", source: "TOOL_INPUT", category: "VALIDATION",
      sideEffectState: "NOT_STARTED", retryability: "AFTER_MODEL_CORRECTION", safeMessage,
    }),
  };
}

function receipt(child: Child, fields = {}, receivedWork = false): ToolExecutionOutcome {
  return {
    ok: true, sideEffectState: "NO_EFFECT",
    ...(!receivedWork && { goalEvidence: "AUXILIARY" as const }),
    output: JSON.stringify({ agentId: child.id, status: child.status, ...fields }),
  };
}

/** 父模型、端点、时区和上下文策略可复用。输入、提示、权限和工具从空白名单构造。 */
function childSpec(parent: Parent, ports: RuntimePorts, toolCallId: string, input: RunSpec["input"]): RunSpec {
  const now = ports.clock.now();
  const { endpointProfile, agentSpec, workspace } = parent.spec;
  const policy = agentSpec.contextPolicy;
  return freezeRunSpec({
    // 恢复时 ActionId 会变。沿用原始调用标识，让既有 run_specs 主键也能拒绝重复创建。
    id: asId<RunSpecId>("rs_agent_" + digest(JSON.stringify([parent.runId, toolCallId]))),
    origin: { kind: "SUBAGENT", parentRunId: parent.runId, toolCallId, invokedAt: now },
    createdAt: now, input, endpointProfile,
    workspace: { workspaceId: workspace.workspaceId, mounts: [] },
    agentSpec: {
      agentSpecId: CHILD_AGENT, version: "2.0.0", model: agentSpec.model, timezone: agentSpec.timezone,
      systemPrompt: SUBAGENT_PROMPT, executionPrivilege: "SANDBOXED", readScope: "workspace",
      toolSnapshots: childTools(!!input.attachment),
      contextPolicy: { ...policy, reservedOutputTokens: Math.min(8_192, policy.reservedOutputTokens) },
      loopPolicy: { maxModelErrorRetries: 1, maxOutputLimitRecoveries: 0 },
      approvalPolicy: TRUSTED_PERSONAL,
    },
    // 用父段当前生效的策略。用户可能在预算检查点改成长任务，原始 RunSpec 不会跟着改。
    budgets: parent.budget.policy.mode === "UNLIMITED" ? parent.budget.budgets : {
      maxTurns: 12, maxModelCalls: 12, maxToolCalls: 16, maxActiveWallClockMs: 300_000,
      maxBilledInputTokens: 200_000, maxOutputTokens: 24_000, maxConsecutiveFailures: 3, softLimitRatio: 0.8,
    },
    // 子任务没有独立的审批通道。长任务沿用连续失败保护，标准模式触顶后由父任务处理。
    budgetPolicy: { ...parent.budget.policy, onExhausted: "STOP" },
  } satisfies RunSpec);
}

class Family implements DelegationSession {
  readonly pool: DelegationBudget;
  private readonly children = new Map<RunId, Child>();
  private readonly received: Map<RunId, DelegatedResult>;
  private closing?: { mode: Closing; done: Promise<void> };
  private unconfirmedLaunch = false;

  constructor(
    private readonly parent: Parent,
    private readonly config: Config,
    private readonly ports: RuntimePorts,
    private readonly detach: () => void,
  ) {
    this.pool = new DelegationBudget(parent.runId, parent.budget, parent.initial);
    this.received = new Map(parent.initial.delegation?.collected.map((item) => [item.agentId, item]));
  }

  async restore() {
    // 已重新取得父租约，遗留 RUNNING 的子循环已失联。只恢复登记和成本，禁止自动重发。
    for (const row of await this.ports.runs.children(this.parent.runId)) {
      await this.restoreChild(row, "PAUSED");
    }
  }

  private async restoreChild(row: RunListItem, interrupted: "PAUSED" | "FAILED") {
    const spec = await this.ports.runs.getRunSpec(row.runId);
    const entries = await this.ports.transcript.readAll(row.runId);
    const facts = readRunFacts(entries);
    if (!spec || !facts || spec.origin.kind !== "SUBAGENT" || spec.origin.parentRunId !== this.parent.runId) {
      throw new Error("子任务缺少派生记录或用量，无法安全接续。");
    }
    this.pool.record(row.runId, facts.budgetUsage);
    const child: Child = { id: row.runId, spec, status: row.status, settled: settledFacts(facts) };
    this.children.set(row.runId, child);
    if (row.status === "RUNNING") await this.closeInactive(child, interrupted, entries);
    return child;
  }

  collected() { return [...this.received.values()]; }
  outstanding() {
    // 父批配对前必须有完整的派生登记，否则会把临时查询失败当成未创建，并继续请求模型。
    if (this.unconfirmedLaunch) throw new Error("无法确认子任务是否已创建，需恢复父任务后重新核对。");
    return [...this.children.keys()].filter((id) => !this.received.has(id));
  }

  notifications() {
    const notices: string[] = [];
    for (const id of this.outstanding()) {
      const child = this.children.get(id)!;
      if (child.active || child.notified || child.uncertain) continue;
      child.notified = true;
      const hint = child.status === "PAUSED" ? "按原编号用 wait 接续，timeoutMs 必须大于 0。勿重复派生。" : "用 wait 获取结果。";
      notices.push(`子任务 ${id} 状态为 ${child.status}。${hint}`);
    }
    return notices;
  }

  close(mode: Closing = "PAUSE") {
    const prior = this.closing;
    if (prior && (prior.mode === "STOP" || mode === "PAUSE")) return prior.done;
    const done = (async () => {
      // 回收期间用户可能改为取消。即使先前暂停部分失败，STOP 仍要逐个检查并报告剩余故障。
      if (prior) await Promise.allSettled([prior.done]);
      this.detach();
      const settled = await Promise.allSettled([...this.children.values()].map((child) => this.stop(child, mode)));
      const failed = settled.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
    })();
    this.closing = { mode, done };
    return done;
  }

  private async stop(child: Child, mode: Closing) {
    if (child.active) {
      child.active.stop(mode);
      await child.active.done;
    }
    if (child.uncertain) throw new Error("子任务的存储状态尚未确认，需恢复父任务后重新核对。");
    if (child.status !== "RUNNING" && !(child.status === "PAUSED" && mode === "STOP")) return;
    await this.closeInactive(child, mode === "STOP" ? "CANCELLED" : "PAUSED", await this.ports.transcript.readAll(child.id));
  }

  private async closeInactive(child: Child, status: "PAUSED" | "CANCELLED" | "FAILED", entries: TranscriptEntry[]) {
    // 无活句柄的子任务同样需要原子提交状态与事实。子任务不允许单独接管。
    const facts = readRunFacts(entries);
    if (!facts) throw new Error("缺少子任务累计事实，无法安全结束本段。");
    const next = status === "CANCELLED" ? cancelledChildFacts(facts) : status === "PAUSED"
      ? interruptedChildFacts(facts) : {
        ...interruptedChildFacts(facts),
        finalOutcome: settleWallOutcome("FAILED", { ...facts, summary: "子执行段意外结束，未取得完整结果。" }),
      };
    await this.ports.transcript.append({
      ...makeRunFactsEntry(child.id, next, this.ports.clock.now()),
      budgetTransition: { from: child.status, to: status, expectedSequence: entries.at(-1)?.sequence },
    });
    child.status = status;
    child.settled = settledFacts(next);
  }

  /** 可能只丢了提交回执。回读已结算用量，只有确实失去执行者的 RUNNING 才补失败。 */
  private async reconcile(child: Child) {
    try {
      const status = await this.ports.runs.getStatus(child.id);
      const entries = await this.ports.transcript.readAll(child.id);
      const facts = readRunFacts(entries);
      if (!status || !facts) throw new Error("子任务缺少状态或用量。");
      this.pool.record(child.id, facts.budgetUsage);
      child.status = status;
      if (status === "RUNNING") await this.closeInactive(child, "FAILED", entries);
      else child.settled = settledFacts(facts);
      child.uncertain = false;
    } catch {
      // 未确认期间由 result 拒绝领取。不要把暂时的存储故障混入确认后仍需展示的 Trace 诊断。
      child.uncertain = true;
    }
  }

  private async launch(spec: RunSpec, prior?: Child): Promise<Child> {
    const { workspaceRoot, profile, childTrace } = this.config;
    // 诊断出口故障不能把已经建好的 Run 留成孤儿，也不能让后台异常逃出父循环。
    let sink: ReturnType<ChildTrace> | undefined;
    let traceFailed = false;
    const trace: TraceSinkPort = {
      emit(event) {
        try { sink?.trace.emit(event); } catch { traceFailed = true; }
      },
    };
    const finishTrace = (result?: StartResult) => {
      try { sink?.close(result); } catch { traceFailed = true; }
    };
    const attachment = spec.input.attachment && new AttachmentHandler(spec.input.attachment);
    const resources = this.config.childResources(spec);
    const common = new CommonToolHandler({ resources });
    const runtime = new HarnessRuntime({
      workspaceRoot, currentEndpointProfile: profile, currentExecutionPrivilege: "SANDBOXED",
      currentReadScope: "workspace",
      approvalDecider: async () => ({ approved: false, decidedBy: "AUTO" }),
      assertResumeTools(agent) {
        const expected = childTools(!!attachment);
        if (agent.agentSpecId !== CHILD_AGENT || !isDeepStrictEqual(agent.toolSnapshots, expected)) {
          throw new Error("拒绝用不同的工具权限恢复子任务。");
        }
      },
      ports: {
        ...this.ports, resources, delegation: undefined, parentBudget: this.pool, trace,
        effects: new DeclarativeEffectResolver(new Map()), verification: new CommonVerifier(),
        tools: {
          async execute(action, ctx) {
            if (action.toolName === declareUnmetSnapshot.definition.name ||
                action.toolName === childResource.definition.name) return common.execute(action, ctx);
            if (attachment?.handles(action.toolName)) return attachment.execute(action, ctx);
            return reject("子任务无法访问该工具。");
          },
        },
      },
    });
    const events = prior ? runtime.resume(prior.id) : runtime.start(spec);
    try { sink = childTrace?.(spec); } catch { traceFailed = true; }
    // 首事件之前，Run、任务、身份和执行租约已经原子提交。此处绝不能等模型返回。
    const first = await events.next().catch((error) => { finishTrace(); throw error; });
    if (first.done) {
      finishTrace(first.value);
      throw new Error("子任务未进入执行段。");
    }
    const child: Child = prior ?? { id: first.value.runId, spec, status: "RUNNING" };
    child.status = "RUNNING";
    this.children.set(child.id, child);
    const stop = (mode: Closing) => mode === "PAUSE"
      ? runtime.pause(child.id) : runtime.cancel(child.id, "父任务已停止本次委派");
    const onAbort = () => stop(this.parent.pausing() ? "PAUSE" : "STOP");
    const signal = this.parent.signal;
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    const done = (async () => {
      let result: StartResult | undefined;
      try {
        let step = await events.next();
        while (!step.done) step = await events.next();
        result = step.value;
        const status = await this.ports.runs.getStatus(child.id);
        if (!status) throw new Error("子任务状态缺失。");
        child.status = status;
      } catch {
        // 先确定状态或标记存储异常，最后才向通知与领取路径公开子段已结束。
        await this.reconcile(child);
      } finally {
        // 派发登记抛错也可能已提交。先让 reconcile 回读替换预占，回读也失败才按未知释放。
        this.pool.release(child.id, child.uncertain);
        signal.removeEventListener("abort", onAbort);
        finishTrace(result);
        if (traceFailed) child.diagnostic = "子任务诊断记录不完整。";
        child.notified = false;
        child.active = undefined;
      }
    })();
    child.active = { done, stop };
    return child;
  }

  async spawn(action: PreparedAction, ctx: ToolExecutionContext, { task, file }: { task: string; file?: string }) {
    const prior = [...this.children.values()].find(({ spec }) =>
      spec.origin.kind === "SUBAGENT" && spec.origin.toolCallId === action.toolCallId);
    if (prior) return receipt(prior);
    if (this.unconfirmedLaunch) return reject("尚有派生记录未确认，不能继续创建子任务。");
    if (this.children.size >= MAX_CHILDREN) return reject("本次父任务已累计派生 6 个子任务，请自行完成余下工作。");
    if (this.busy()) {
      return reject("已有 3 个并行子任务，请先等待结果或取消不需要的任务。");
    }
    const redact = ctx.redactText;
    if (!redact) return reject("缺少脱敏能力，不能转交材料。");
    const safeTask = redact(task);
    if (safeTask === undefined) return reject("任务脱敏失败，未创建子任务。");
    const input: RunSpec["input"] = { task: safeTask };
    if (file) {
      try {
        const source = await snapshotAttachment(ctx.workspaceRoot, file, this.config.excludedPaths, this.config.assertAttachmentPath);
        const name = redact(source.name);
        const text = redact(source.text);
        if (name === undefined || text === undefined) return reject("附件脱敏失败，未创建子任务。");
        input.attachment = { name, text };
      } catch {
        return reject("无法交付该附件。请使用工作区内 128 KiB 以内的普通 UTF-8 文本，避开链接、凭证与内部状态。");
      }
    }
    if (ctx.signal.aborted || this.closing) return reject("父任务已结束。");
    const spec = childSpec(this.parent, this.ports, action.toolCallId, input);
    try {
      return receipt(await this.launch(spec));
    } catch {
      // 建子事务先于 RunStarted。首事件失败时按冻结规格核对落盘结果，不能漏掉已占名额的子任务。
      // 若查询本身也失败，工具层会捕获异常，父批配对时仍须阻止提交不完整的登记。
      this.unconfirmedLaunch = true;
      const row = (await this.ports.runs.children(this.parent.runId)).find((r) => r.runSpecId === spec.id);
      const child = row && await this.restoreChild(row, "FAILED");
      this.unconfirmedLaunch = false;
      return child ? receipt(child) : reject("未能创建子任务，请稍后重试。");
    }
  }

  private busy() { return [...this.children.values()].filter((child) => child.active).length >= MAX_ACTIVE; }

  resolve(agentId: string, resolution: string, ctx: ToolExecutionContext) {
    const id = asId<RunId>(agentId);
    const child = this.children.get(id);
    const prior = this.received.get(id);
    if (!child || !prior || !ctx.redactText) return reject("请先在本次父任务中领取该子任务的终态。");
    const note = ctx.redactText(resolution);
    if (note === undefined) return reject("处置说明脱敏失败，未改变缺口记录。");
    if (needsResolution(prior)) this.received.set(id, { ...prior, resolution: note });
    else if (prior.resolution !== note) return reject("该子任务没有待处置缺口或已有处理记录。");
    return receipt(child, { resolved: true, resolution: note });
  }

  async result(agentId: string, timeoutMs: number, cancel: boolean) {
    // 只在本次父段的表中查找。不要先用不可信的 agentId 读取全库再判断权限。
    const child = this.children.get(asId<RunId>(agentId));
    if (!child) return reject("未找到本次父任务派生的 agentId。");
    if (child.uncertain) return reject("子任务存储异常，无法确认状态。");
    if (!cancel && timeoutMs === 0) {
      // 状态查询不领取、不接续。尤其不能把强杀后的第一次轮询变成计费请求。
      return { ...receipt(child, { queryOnly: true, collected: this.received.has(child.id) }), stillWaiting: !!child.active };
    }
    const steer = this.parent.steering();
    const signal = AbortSignal.any([this.parent.signal, steer]);
    const startedAt = this.ports.clock.now();
    timeoutMs = Math.min(timeoutMs, this.pool.remainingMs(startedAt));
    try {
      if (cancel) await this.stop(child, "STOP");
      else if (child.status === "PAUSED" && timeoutMs > 0 && !signal.aborted) {
        if (this.busy()) return reject("已有 3 个并行子任务，请先等待结果或取消不需要的任务。");
        await this.launch(child.spec, child);
        // 取得执行权、读取旧消息也在本次等待窗口内，接续后不能再领一次父余额。
        timeoutMs -= Math.max(0, this.ports.clock.now() - startedAt);
      }
    } catch {
      // 认领前或取消提交前失败，原任务仍可重试。避免把本地管理异常记成外部未知副作用。
      await this.reconcile(child);
      if (child.uncertain) return reject("子任务存储异常，无法确认状态。");
      if (child.status === "PAUSED") return reject("子任务仍暂停，未完成接续或取消。请核对后再操作。");
    }
    if (child.active && timeoutMs > 0 && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, timeoutMs);
        signal.addEventListener("abort", wake, { once: true });
        void child.active!.done.then(wake, wake);
      });
    }
    if (child.uncertain) return reject("子任务存储异常，无法确认状态。");
    if (child.active || child.status === "PAUSED") {
      return { ...receipt(child, { reason: steer.aborted ? "INTERJECTION" : "TIMEOUT" }), stillWaiting: true };
    }
    if (!child.settled) {
      try {
        const facts = await this.ports.transcript.readRunSummary(child.id);
        child.settled = facts && settledFacts(facts);
        if (!child.settled) return reject("子任务缺少结算记录。");
      } catch {
        return reject("暂时无法读取子任务结算记录，请稍后重试。");
      }
    }
    const { finalOutcome, budgetUsage } = child.settled;
    const summary = child.status === "COMPLETED" ? finalOutcome.summary : undefined;
    const { incompleteItems: gaps, kind: outcome } = finalOutcome;
    const truncated = (summary?.length ?? 0) > SUMMARY_CHARS || gaps.length > MAX_GAPS ||
      gaps.some(({ what, why }) => what.length > GAP_CHARS || why.length > GAP_CHARS);
    const prior = this.received.get(child.id);
    const result = prior ?? {
      agentId: child.id, outcome, truncated,
      ...(cancel && outcome === "CANCELLED" ? { resolution: "父模型主动取消此次委派。" } : {}),
    };
    this.received.set(child.id, result);
    // 同一子任务的结果可重复读取，但只有首次完整领取能提供新的工作依据。
    const receivedWork = !prior && !cancel && outcome === "SUCCESS" && !truncated;
    return receipt(child, {
      outcome, needsResolution: needsResolution(result), resolution: result.resolution,
      summary: summary && clip(summary, SUMMARY_CHARS),
      ...(gaps.length ? { incompleteItems: gaps.slice(0, MAX_GAPS).map(({ what, why }) =>
        ({ what: clip(what, GAP_CHARS), why: clip(why, GAP_CHARS) })) } : {}),
      truncated,
      usage: budgetUsage, diagnostic: child.diagnostic,
    }, receivedWork);
  }
}

export class SubagentCoordinator implements DelegationPort, SubagentChannel {
  private readonly families = new Map<RunId, Family>();
  constructor(private readonly config: Config) {}

  async open(parent: Parent) {
    const family = new Family(parent, this.config, this.config.ports(), () => this.families.delete(parent.runId));
    if (parent.resume) await family.restore();
    this.families.set(parent.runId, family);
    return family;
  }

  async spawn(action: PreparedAction, ctx: ToolExecutionContext, input: { task: string; file?: string }) {
    return this.families.get(action.runId)?.spawn(action, ctx, input) ?? reject("父任务已结束。");
  }

  async wait(action: PreparedAction, _ctx: ToolExecutionContext, { agentId, timeoutMs = 30_000 }: {
    agentId: string; timeoutMs?: number;
  }) {
    return this.families.get(action.runId)?.result(agentId, timeoutMs, false) ?? reject("父任务已结束。");
  }

  async cancel(action: PreparedAction, _ctx: ToolExecutionContext, { agentId }: { agentId: string }) {
    return this.families.get(action.runId)?.result(agentId, 0, true) ?? reject("父任务已结束。");
  }

  async resolve(action: PreparedAction, ctx: ToolExecutionContext, { agentId, resolution }: {
    agentId: string; resolution: string;
  }) {
    return this.families.get(action.runId)?.resolve(agentId, resolution, ctx) ?? reject("父任务已结束。");
  }
}

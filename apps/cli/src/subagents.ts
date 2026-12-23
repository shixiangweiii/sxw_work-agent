/** agenttool 的装配层。每个父执行段持有自己的任务表，SQLite 中的派生关系跨段有效。 */
import { isDeepStrictEqual } from "node:util";
import {
  asId, DeclarativeEffectResolver, DelegationBudget, digest, freezeRunSpec, HarnessRuntime, makeError,
  readRunFacts, TRUSTED_PERSONAL,
  type AgentSpecId, type DelegationPort, type DelegationSession, type EndpointCapabilityProfile,
  type PreparedAction, type RunId, type RunSpec, type RunSpecId, type RunStatus, type RuntimePorts,
  type StartResult, type ToolExecutionContext, type ToolExecutionOutcome, type TraceSinkPort,
} from "@workagent/harness-runtime";
import {
  AttachmentHandler, attachmentSnapshot, CommonToolHandler, CommonVerifier, declareUnmetSnapshot,
  snapshotAttachment, type SubagentChannel,
} from "@workagent/tools-common";
import { SUBAGENT_PROMPT } from "./system-prompts.js";

const MAX_ACTIVE = 3;
const MAX_CHILDREN = 6;
const SUMMARY_CHARS = 4_000;
const CHILD_AGENT = asId<AgentSpecId>("agent_subagent");
type Parent = Parameters<DelegationPort["open"]>[0];

export type ChildTrace = (spec: RunSpec) => { trace: TraceSinkPort; close(result?: StartResult): void };

interface Config {
  ports: () => RuntimePorts;
  profile: EndpointCapabilityProfile;
  workspaceRoot: string;
  excludedPaths: string[];
  childTrace?: ChildTrace;
}

interface Child {
  id: RunId;
  spec: RunSpec;
  status: RunStatus;
  notified?: boolean;
  diagnostic?: string;
  active?: { done: Promise<void>; stop(): void };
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

function receipt(child: Child, fields = {}): ToolExecutionOutcome {
  return {
    ok: true, sideEffectState: "NO_EFFECT",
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
      agentSpecId: CHILD_AGENT, version: "1.0.0", model: agentSpec.model, timezone: agentSpec.timezone,
      systemPrompt: SUBAGENT_PROMPT, executionPrivilege: "SANDBOXED",
      toolSnapshots: input.attachment ? [declareUnmetSnapshot, attachmentSnapshot] : [declareUnmetSnapshot],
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
  private readonly received: Set<RunId>;
  private closing?: Promise<void>;

  constructor(
    private readonly parent: Parent,
    private readonly config: Config,
    private readonly ports: RuntimePorts,
    private readonly detach: () => void,
  ) {
    this.pool = new DelegationBudget(parent.runId, parent.budget, parent.initial);
    this.received = new Set(parent.initial.delegation?.collected);
  }

  async restore() {
    // 只恢复登记和成本。直到父任务重放派生或明确等待，才续跑崩溃时未完成的子循环。
    for (const row of await this.ports.runs.children(this.parent.runId)) {
      const spec = await this.ports.runs.getRunSpec(row.runId);
      const facts = readRunFacts(await this.ports.transcript.readAll(row.runId));
      if (!spec || !facts || spec.origin.kind !== "SUBAGENT" || spec.origin.parentRunId !== this.parent.runId) {
        throw new Error("子任务缺少派生记录或用量，无法安全接续。");
      }
      this.pool.record(row.runId, facts.budgetUsage);
      this.children.set(row.runId, { id: row.runId, spec, status: row.status });
    }
  }

  collected() { return [...this.received]; }
  outstanding() { return [...this.children.keys()].filter((id) => !this.received.has(id)); }

  notifications() {
    const notices: string[] = [];
    for (const id of this.outstanding()) {
      const child = this.children.get(id)!;
      if (child.active || child.notified) continue;
      child.notified = true;
      const state = child.status === "RUNNING" ? "中断，等待接续" : child.status;
      notices.push(`子任务 ${id} 状态为 ${state}。用 agenttool 的 wait 获取结果。`);
    }
    return notices;
  }

  close() {
    return this.closing ??= (async () => {
      this.detach();
      const settled = await Promise.allSettled([...this.children.values()].map((child) => this.stop(child)));
      const failed = settled.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
    })();
  }

  private async stop(child: Child) {
    if (child.active) {
      child.active.stop();
      await child.active.done;
    } else if (child.status === "RUNNING") {
      // 父租约已由本段独占。未重新启动的孤儿没有可中断的进程，也不能为取消而重调模型。
      await this.ports.runs.setStatus(child.id, "CANCELLED", this.ports.clock.now());
      child.status = "CANCELLED";
    }
  }

  private async launch(spec: RunSpec, prior?: Child): Promise<Child> {
    const { workspaceRoot, profile, childTrace } = this.config;
    // 诊断出口故障不能把已经建好的 Run 留成孤儿，也不能让后台异常逃出父循环。
    let sink: ReturnType<ChildTrace> | undefined;
    let traceFailed = false;
    try { sink = childTrace?.(spec); } catch { traceFailed = true; }
    const trace: TraceSinkPort = {
      emit(event) {
        try { sink?.trace.emit(event); } catch { traceFailed = true; }
      },
    };
    const finishTrace = (result?: StartResult) => {
      try { sink?.close(result); } catch { traceFailed = true; }
    };
    const attachment = spec.input.attachment && new AttachmentHandler(spec.input.attachment);
    const common = new CommonToolHandler();
    const runtime = new HarnessRuntime({
      workspaceRoot, currentEndpointProfile: profile, currentExecutionPrivilege: "SANDBOXED",
      approvalDecider: async () => ({ approved: false, decidedBy: "AUTO" }),
      assertResumeTools(agent) {
        const expected = attachment ? [declareUnmetSnapshot, attachmentSnapshot] : [declareUnmetSnapshot];
        if (agent.agentSpecId !== CHILD_AGENT || !isDeepStrictEqual(agent.toolSnapshots, expected)) {
          throw new Error("拒绝用不同的工具权限恢复子任务。");
        }
      },
      ports: {
        ...this.ports, delegation: undefined, parentBudget: this.pool, trace,
        effects: new DeclarativeEffectResolver(new Map()), verification: new CommonVerifier(),
        tools: {
          async execute(action, ctx) {
            if (action.toolName === declareUnmetSnapshot.definition.name) return common.execute(action, ctx);
            if (attachment?.handles(action.toolName)) return attachment.execute(action, ctx);
            return reject("子任务无法访问该工具。");
          },
        },
      },
    });
    const events = prior ? runtime.resume(prior.id) : runtime.start(spec);
    // 首事件之前，Run、任务、身份和执行租约已经原子提交。此处绝不能等模型返回。
    const first = await events.next().catch((error) => { finishTrace(); throw error; });
    if (first.done) throw new Error("子任务未进入执行段。");
    const child: Child = prior ?? { id: first.value.runId, spec, status: "RUNNING" };
    this.children.set(child.id, child);
    const stop = () => runtime.cancel(child.id, "父任务已停止本次委派");
    const signal = this.parent.signal;
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    const done = (async () => {
      let result: StartResult | undefined;
      try {
        let step = await events.next();
        while (!step.done) step = await events.next();
        result = step.value;
        child.status = (await this.ports.runs.getStatus(child.id))!;
      } catch {
        // 后台 Promise 的失败必须可领取。即使诊断写入失败，也不能覆盖已经提交的结果。
        child.status = (await this.ports.runs.getStatus(child.id)) ?? "FAILED";
        if (child.status === "RUNNING") {
          child.status = "FAILED";
          await this.ports.runs.setStatus(child.id, child.status, this.ports.clock.now());
        }
      } finally {
        signal.removeEventListener("abort", stop);
        child.active = undefined;
        child.notified = false;
        finishTrace(result);
        if (traceFailed) child.diagnostic = "子任务诊断记录不完整。";
      }
    })().catch(() => {
      child.status = "FAILED";
      child.diagnostic = "子任务状态存储异常，未能确认结算。";
    });
    child.active = { done, stop };
    return child;
  }

  async spawn(action: PreparedAction, ctx: ToolExecutionContext, { task, file }: { task: string; file?: string }) {
    const prior = [...this.children.values()].find(({ spec }) =>
      spec.origin.kind === "SUBAGENT" && spec.origin.toolCallId === action.toolCallId);
    if (prior) {
      if (prior.status === "RUNNING" && !prior.active) await this.launch(prior.spec, prior);
      return receipt(prior);
    }
    if (this.children.size >= MAX_CHILDREN) return reject("本次父任务已累计派生 6 个子任务，请自行完成余下工作。");
    if ([...this.children.values()].filter((child) => child.status === "RUNNING").length >= MAX_ACTIVE) {
      return reject("已有 3 个并行子任务，请先等待结果或取消不需要的任务。");
    }
    const redact = ctx.redactText;
    if (!redact) return reject("缺少脱敏能力，不能转交材料。");
    const input: RunSpec["input"] = { task: redact(task) };
    if (file) {
      try {
        const source = await snapshotAttachment(ctx.workspaceRoot, file, this.config.excludedPaths);
        input.attachment = { name: redact(source.name), text: redact(source.text) };
      } catch {
        return reject("无法交付该附件。请使用工作区内 128 KiB 以内的普通 UTF-8 文本，避开链接、凭证与内部状态。");
      }
    }
    if (ctx.signal.aborted || this.closing) return reject("父任务已结束。");
    return receipt(await this.launch(childSpec(this.parent, this.ports, action.toolCallId, input)));
  }

  async result(agentId: string, timeoutMs: number, cancel: boolean) {
    // 只在本次父段的表中查找。不要先用不可信的 agentId 读取全库再判断权限。
    const child = this.children.get(asId<RunId>(agentId));
    if (!child) return reject("未找到本次父任务派生的 agentId。");
    if (cancel) await this.stop(child);
    else if (child.status === "RUNNING" && !child.active) await this.launch(child.spec, child);

    const steer = this.parent.steering();
    const signal = AbortSignal.any([this.parent.signal, steer]);
    timeoutMs = Math.min(timeoutMs, this.pool.remainingMs(this.ports.clock.now()));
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
    if (child.active) {
      return { ...receipt(child, { reason: steer.aborted ? "INTERJECTION" : "TIMEOUT" }), stillWaiting: true };
    }
    const facts = readRunFacts(await this.ports.transcript.readAll(child.id));
    if (!facts) return reject("子任务缺少结算记录。");
    const summary = child.status === "COMPLETED" ? facts.finalOutcome?.summary : undefined;
    this.received.add(child.id);
    return receipt(child, {
      outcome: facts.finalOutcome?.kind ?? child.status,
      summary: summary?.slice(0, SUMMARY_CHARS).replace(/[\uD800-\uDBFF]$/, ""),
      truncated: (summary?.length ?? 0) > SUMMARY_CHARS,
      usage: facts.budgetUsage, diagnostic: child.diagnostic,
    });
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
}

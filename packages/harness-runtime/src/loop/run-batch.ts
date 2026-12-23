/** 首次执行和恢复重放共用工具契约、审批、落盘与事件编号。 */
import { materializeToolResult } from "../action/tool-results.js";
import { summarizeBatch, type BatchPart } from "./progress-guard.js";
import type { ModelContent } from "../types/context.js";
import type { ContextMessage, TranscriptEntry } from "../types/transcript.js";
import { modelSkills } from "../context/skills.js";
import { executeBatch, type BatchOutcome, type ToolCallRequest, type BatchTokenUsage } from "../action/settle-batch.js";
import type { RuntimePorts } from "../ports/index.js";
import type { ToolRegistry } from "../tool-runtime/index.js";
import { makeActionFactEntry, makeReceiptEntry } from "../transcript/index.js";
import type { RunEvent } from "../types/event.js";
import type { RunId } from "../types/ids.js";
import { executionPrivilegeOf, type ResumableRunFacts, type RunSpec } from "../types/run.js";
import type { ApprovalDecider } from "../types/tool.js";

type Evidence = Pick<BatchOutcome, "verifications" | "recoveryItems" | "artifactChecks" | "completionSignals">;

/** 主循环和恢复重放使用相同的活跃时钟。只扣除等待人工决定或接管的区间。 */
export function activeClock(now: () => number, inheritedMs: number, startedAt = now()) {
  let waitedMs = 0;
  let waitingSince: number | undefined;
  return {
    read: () => inheritedMs + (waitingSince ?? now()) - startedAt - waitedMs,
    observe(event: RunEvent) {
      if (event.type === "ApprovalRequested" || event.type === "InteractionRequested") {
        waitingSince = now();
      } else if (waitingSince !== undefined &&
          (event.type === "ApprovalDecided" || event.type === "InteractionCompleted")) {
        waitedMs += now() - waitingSince;
        waitingSince = undefined;
      }
    },
  };
}

/** 每段只复制一次累计数组。SQLite 的增量编码依赖同段内数组身份不变。 */
export function copyEvidence(facts: ResumableRunFacts): Evidence {
  return {
    verifications: [...facts.verifications],
    recoveryItems: [...facts.recoveryItems],
    artifactChecks: [...(facts.artifactChecks ?? [])],
    completionSignals: [...(facts.completionSignals ?? [])],
  };
}

interface ActionSettlement extends Evidence {
  result: Extract<ModelContent, { type: "tool_result" }>;
  part: BatchPart;
  halt: boolean;
}

export function settledActions(entries: TranscriptEntry[]) {
  const settled = new Map<string, ActionSettlement>();
  for (const { kind, meta } of entries) {
    if (kind !== "ACTION_FACT" || meta?.metaKind !== "ACTION_SETTLED") continue;
    const record = meta.settlement as ActionSettlement;
    settled.set(record.result.toolCallId, record);
  }
  return settled;
}

export function addEvidence(target: Evidence, source: Evidence) {
  target.verifications.push(...source.verifications);
  target.recoveryItems.push(...source.recoveryItems);
  target.artifactChecks.push(...source.artifactChecks);
  target.completionSignals.push(...source.completionSignals);
}

interface RunBatchContext extends BatchTokenUsage {
  messages: ContextMessage[];
  runId: RunId;
  spec: RunSpec;
  ports: RuntimePorts;
  registry: ToolRegistry;
  approvalDecider: ApprovalDecider;
  reapprove?: boolean;
  workspaceRoot: string;
  signal: AbortSignal;
  jobs?: import("./jobs.js").SegmentJobs;
  evidence: Evidence;
  lastSequence: number;
  onEvent(event: RunEvent): Promise<void> | void;
}

export async function* executeRunBatch(
  calls: ToolCallRequest[],
  invocationId: string,
  ctx: RunBatchContext,
): AsyncGenerator<RunEvent, BatchOutcome> {
  const { runId, ports, registry, signal, evidence, approvalDecider, workspaceRoot } = ctx;
  const { agentSpec } = ctx.spec;
  const now = () => ports.clock.now();
  let sequence = ctx.lastSequence;
  const batch = executeBatch(calls, {
    jobs: ctx.jobs, reapprove: ctx.reapprove, runId, invocationId, registry, signal, approvalDecider, workspaceRoot, now,
    skillSnapshots: agentSpec.skillSnapshots,
    activeSkills: agentSpec.skillSnapshots?.length
      ? [...(ctx.spec.input.explicitSkills ?? []), ...modelSkills(ctx.messages)] : [],
    tools: ports.tools, effects: ports.effects, redaction: ports.redaction,
    verification: ports.verification, ids: ports.ids,
    approvalPolicy: agentSpec.approvalPolicy, timezone: agentSpec.timezone,
    executionPrivilege: executionPrivilegeOf(agentSpec),
    // 指纹和回执都必须先于本次调用的配对消息持久化。
    recordSettlement: async (call, outcome, halt) => {
      const result = outcome.results[0];
      if (result?.type !== "tool_result" || result.toolCallId !== call.toolCallId) throw new Error("逐项结算错配");
      // 临时回执也必须脱敏且有界。只存恢复所需的结算字段，绝不持久化原始执行上下文。
      const packed = await materializeToolResult(result.content, result.resourceRefs, {
        resources: ports.resources, redaction: ports.redaction,
        inlineResultLimitTokens: agentSpec.contextPolicy.inlineToolResultLimitTokens,
      }, 0);
      const { verifications, recoveryItems, artifactChecks, completionSignals } = outcome;
      const settlement: ActionSettlement = {
        result: { ...result, content: packed.text,
          ...(packed.reference ? { resourceRefs: [...(result.resourceRefs ?? []), packed.reference] } : {}) },
        verifications, recoveryItems, artifactChecks, completionSignals, halt,
        part: summarizeBatch(outcome, registry),
      };
      sequence = await ports.transcript.append({
        runId, kind: "ACTION_FACT", createdAt: now(), meta: { metaKind: "ACTION_SETTLED", settlement },
      });
    },
    recordReceipt: async (receipt) => {
      sequence = await ports.transcript.append(makeReceiptEntry(runId, receipt, now()));
    },
    recordActionFact: async (fact) => {
      sequence = await ports.transcript.append(makeActionFactEntry(runId, fact));
    },
    resources: ports.resources,
    turn: ctx.turn,
    remainingTokens: ctx.remainingTokens,
    modelOutputTokens: ctx.modelOutputTokens,
    contextHeadroomTokens: ctx.contextHeadroomTokens,
    inlineResultLimitTokens: agentSpec.contextPolicy.inlineToolResultLimitTokens,
    inlineResultsPerBatchLimitTokens: agentSpec.contextPolicy.inlineToolResultsPerBatchLimitTokens,
    artifacts: ports.artifacts, artifactChecks: ports.artifactChecks,
  });

  const publish = async (value: RunEvent) => {
    sequence = await ports.transcript.nextSequence(runId, sequence);
    const event = { ...value, sequence };
    ports.trace.emit(event);
    await ctx.onEvent(event);
    return event;
  };
  // 串行执行。同一个 Action 的初次请求、批准与实际投递严格有序。获批只记录审计，不复活旧授权。
  let proposed: { actionId: string; toolCallId: string } | undefined;
  let approving = false;
  const answers: RunEvent[] = [];
  let step = await batch.next();
  while (!step.done) {
    const event = step.value;
    // 人机工具的完成通知必须晚于脱敏回执落盘。在整批配对前冷启动也能直接复用答复。
    if (event.type === "InteractionCompleted" || (answers.length &&
        (event.type === "AttemptCompleted" || event.type === "VerificationCompleted"))) {
      answers.push(event);
      step = await batch.next();
      continue;
    }
    for (const answer of answers.splice(0)) yield await publish(answer);
    if (event.type === "ActionProposed") {
      proposed = { actionId: event.payload.actionId, toolCallId: event.payload.toolCallId };
      approving = false;
    }
    if (event.type === "ApprovalRequested" || event.type === "ApprovalDecided" ||
        (approving && event.type === "AttemptStarted")) {
      if (!proposed || proposed.actionId !== event.payload.actionId) throw new Error("审批与操作不匹配");
      approving = true;
      sequence = await ports.transcript.append({
        runId, kind: "ACTION_FACT", createdAt: now(),
        meta: { metaKind: "ACTION_APPROVAL", ...proposed, phase: event.type,
          ...(event.type === "ApprovalDecided"
            ? { approved: event.payload.approved, decidedBy: event.payload.decidedBy } : {}) },
      });
    }
    yield await publish(event);
    step = await batch.next();
  }
  for (const answer of answers) yield await publish(answer);
  addEvidence(evidence, step.value);
  return step.value;
}

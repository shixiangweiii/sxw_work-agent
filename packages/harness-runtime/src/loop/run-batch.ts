/** 首次执行和恢复重放共用工具契约、审批、落盘与事件编号。 */
import type { ContextMessage } from "../types/transcript.js";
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

interface RunBatchContext extends BatchTokenUsage {
  messages: ContextMessage[];
  runId: RunId;
  spec: RunSpec;
  ports: RuntimePorts;
  registry: ToolRegistry;
  approvalDecider: ApprovalDecider;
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
    jobs: ctx.jobs, runId, invocationId, registry, signal, approvalDecider, workspaceRoot, now,
    skillSnapshots: agentSpec.skillSnapshots,
    activeSkills: agentSpec.skillSnapshots?.length
      ? [...(ctx.spec.input.explicitSkills ?? []), ...modelSkills(ctx.messages)] : [],
    tools: ports.tools, effects: ports.effects, redaction: ports.redaction,
    verification: ports.verification, ids: ports.ids,
    approvalPolicy: agentSpec.approvalPolicy, timezone: agentSpec.timezone,
    executionPrivilege: executionPrivilegeOf(agentSpec),
    // 指纹和回执都必须先于本次调用的配对消息持久化。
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

  let step = await batch.next();
  while (!step.done) {
    sequence = await ports.transcript.nextSequence(runId, sequence);
    const event = { ...step.value, sequence };
    ports.trace.emit(event);
    await ctx.onEvent(event);
    yield event;
    step = await batch.next();
  }
  evidence.verifications.push(...step.value.verifications);
  evidence.recoveryItems.push(...step.value.recoveryItems);
  evidence.artifactChecks.push(...step.value.artifactChecks);
  evidence.completionSignals.push(...step.value.completionSignals);
  return step.value;
}

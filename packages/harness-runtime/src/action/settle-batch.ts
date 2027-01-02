/**
 * ActionBatch 执行与结算（V05 §8.5）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 这是阶段 1 最需要被反复审视的文件。
 *
 * 不变量 8：批内每个 Tool Call 在返回模型前必须拥有恰好一个协议合法的 result。
 *
 * 它的理据不是「否则 Provider 会 400」—— 选定端点上缺 result、错 tool_call_id
 * 一律 200 放行。理据是：
 *
 *     否则模型看到的是一个失真的世界 —— 它会以为某个工具没被调用过，
 *     或者把 A 的结果当成 B 的。
 *
 * 而且没有任何外部兜底会替你发现违反。删掉纯 Kernel 之后，这条不变量
 * 也失去了在纯函数里被穷举测试的可能，退化为手写纪律。
 *
 * 因此本文件的结构是刻意的：**所有出口都经过 finalize()**。
 * 无论正常结束、抛异常、还是被 abort，finalize() 都会把缺失的 result 补齐。
 * ══════════════════════════════════════════════════════════════════════
 */

import type {
  UnmetCause,
  ActionBatch,
  ApprovalDecider,
  ExecutionAttempt,
  PreparedAction,
  ToolDefinition,
  VerificationResult,
} from "../types/tool.js";
import type { SkillActivation, SkillSnapshot } from "../types/skill.js";
import type { ModelContent } from "../types/context.js";
import { MAX_RESOURCE_BYTES, type ResourceReference } from "../types/resource.js";
import {
  errorFeedback, fitResultToHeadroom, materializeToolResult, modelVisibleTokens, packResourceReferences, persistProducedResources,
  MIN_RECEIPT_TOKENS, resultLimits,
  type MaterializationDeps,
} from "./tool-results.js";
import type { ArtifactCheckFact, CompletionSignalFact, ExecutionPrivilege, ReadScope, RecoveryItem } from "../types/run.js";
import type { RunEvent } from "../types/event.js";
import { makeError, type RuntimeErrorRecord } from "../types/error.js";
import { asId, digest, type ActionBatchId, type ActionId, type RunId } from "../types/ids.js";
import { isAbsolute, sep } from "node:path";
import { createHash } from "node:crypto";
import { fileLogicalId, isPathInsideWorkspace } from "../workspace/index.js";
import type {
  ProducedArtifact,
  ArtifactCheckerPort,
  ArtifactStorePort,
  EffectResolverPort,
  IdGeneratorPort,
  ObservationResult,
  ToolExecutionContext,
  ToolExecutionOutcome,
  ToolHandlerPort,
  VerificationPort,
} from "../ports/index.js";
import type { ActionPreFingerprint, ActionReceipt } from "../transcript/index.js";
import { ToolRegistry, validateAndNormalize, effectiveRedaction } from "../tool-runtime/index.js";
import { effectiveTimeoutMs } from "../types/tool.js";
import { executeWithProgress } from "./progress.js";
import { requestApproval } from "./approval.js";
import { evaluatePolicy } from "./policy.js";
import type { ApprovalPolicySnapshot } from "../types/run.js";

export interface BatchTokenUsage {
  turn?: number;
  /** 恢复未配对调用时没有这一笔入帧计数，禁止用零或累计使用量冒充。 */
  remainingTokens?: number;
  modelOutputTokens?: number;
  contextHeadroomTokens?: number;
}

export interface BatchDeps extends MaterializationDeps, BatchTokenUsage {
  priorEvidence?: DeliveryEvidence;
  jobs?: import("../loop/jobs.js").SegmentJobs;
  activeSkills?: readonly SkillActivation[];
  skillSnapshots?: readonly SkillSnapshot[];
  runId: RunId;
  invocationId: string;
  registry: ToolRegistry;
  tools: ToolHandlerPort;
  effects: EffectResolverPort;
  verification: VerificationPort;
  approvalDecider: ApprovalDecider;
  reapprove?: boolean;
  /** 随 AgentSpec 冻结的时区，透传给工具（见 ToolExecutionContext.timezone）。 */
  timezone: string;
  /**
   * 随 AgentSpec 冻结的执行特权档位（ADR-0012）。两个消费点：
   * ① 透传给工具（`ToolExecutionContext.executionPrivilege`）；
   * ② 交给 `evaluatePolicy` —— UNRESTRICTED 下越界写不再直接拒绝。
   */
  executionPrivilege: ExecutionPrivilege;
  readScope: ReadScope;
  /**
   * 落一条逐 Action 事实（决 6）。由调用方接到 transcript 上。
   *
   * 为什么是回调而不是直接给 TranscriptStorePort：批执行不该认识
   * 「事实存在哪」这件事。它只负责说「这是一条事实」，落在哪由上层决定 ——
   * 主循环和恢复重放共用 executeRunBatch，保持回执及指纹写入时序一致。
   */
  /** 串行批开始下一步前持久化已结算的副作用，不能用重投第一步覆盖后续完成的修改。 */
  recordSettlement?: (call: ToolCallRequest, outcome: BatchOutcome, halt: boolean) => Promise<void>;
  recordReceipt?: (receipt: ActionReceipt) => Promise<void>;
  recordActionFact?: (fact: ActionPreFingerprint) => Promise<void>;
  approvalPolicy: ApprovalPolicySnapshot;
  ids: IdGeneratorPort;
  now: () => number;
  signal: AbortSignal;
  workspaceRoot: string;
  artifacts?: ArtifactStorePort;
  artifactChecks?: ArtifactCheckerPort;
}

export interface ToolCallRequest {
  toolCallId: string;
  name: string;
  input: unknown;
}

/** 未通过 schema 的输入仅用于标记补交目标。不解析错误文案，不信任原型上继承的字段。 */
function rejectedRegistrationPath(def: ToolDefinition, input: unknown, root: string) {
  const field = def.registrationPathField;
  if (!field || !def.idempotency.isReadOnly || !input || typeof input !== "object" || Array.isArray(input) ||
      !Object.hasOwn(input, field)) return;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) return;
  const path = (input as Record<string, unknown>)[field];
  if (typeof path !== "string" || !path.trim() || /[\u0000\uD800-\uDFFF]/u.test(path) ||
      !isPathInsideWorkspace(root, path)) return;
  const id = fileLogicalId(root, path);
  return id && id !== ".." && !id.startsWith(".." + sep) ? id : undefined;
}

export interface BatchOutcome {
  batch: ActionBatch;
  /** 恰好 calls.length 条，顺序与 calls 一致。 */
  results: ModelContent[];
  verifications: VerificationResult[];
  attempts: ExecutionAttempt[];
  /** 入参拒绝也参与进展比较，不保留模型的原始参数。 */
  rejectedInputs: Array<{ batchIndex: number; name: string; input: string; code: string }>;
  recoveryItems: RecoveryItem[];
  /** 第二层 Verification 的事实（§10.4）。与 verifications 分开，见类型注释。 */
  artifactChecks: ArtifactCheckFact[];
  /** 工具陈述的完成信号（ADR-0019 B）。按调用顺序，结算时由 settle-outcome 汇总。 */
  completionSignals: CompletionSignalFact[];
  /** 批被中断（cancel）。已结算的事实保留，未启动的合成 SKIPPED result。 */
  aborted: boolean;
}

/** 只匹配同一冻结工具、同一规范化入参的幂等文件操作。绝不以相同文件名代替相同目标。 */
export function obligationKey(def: ToolDefinition, input: unknown) {
  if (!def.idempotency.isIdempotent || !def.recoveryObservation.observeBeforeRetry) return undefined;
  const normalized = validateAndNormalize(input, def.inputSchema, def.name);
  if (!normalized.ok) return undefined;
  return digest(JSON.stringify([def.name, def.version, normalized.normalized], (_k, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value));
}

export async function* executeBatch(
  calls: ToolCallRequest[],
  deps: BatchDeps,
): AsyncGenerator<RunEvent, BatchOutcome> {
  const batchId = asId<ActionBatchId>(deps.ids.next("batch"));
  let reservedSkillTokens = 0;
  let previousCostBound = 0;
  let beforeResult = 0;
  const available = () => deps.contextHeadroomTokens === undefined ? undefined
    : Math.max(0, deps.contextHeadroomTokens - reservedSkillTokens);

  const prepared: PreparedAction[] = [];
  const verifications: VerificationResult[] = [];
  const attempts: ExecutionAttempt[] = [];
  const rejectedInputs: BatchOutcome["rejectedInputs"] = [];
  const recoveryItems: RecoveryItem[] = [];
  const artifactChecks: ArtifactCheckFact[] = [];
  const completionSignals: CompletionSignalFact[] = [];

  /**
   * 结算台账。key 是 toolCallId，一个 call 只允许写一次。
   * finalize() 会检查它是否覆盖了全部 call。
   */
  const activeSkills = [...(deps.activeSkills ?? [])];
  const ledger = new Map<string, ModelContent>();
  const failures = new Map<string, ReturnType<typeof errorFeedback>>();
  const settle = (
    toolCallId: string,
    content: string,
    isError: boolean,
    resourceRefs?: ResourceReference[],
    skillActivation?: SkillActivation,
    stillWaiting = false,
    goalEvidence?: ToolExecutionOutcome["goalEvidence"],
    unchanged?: true,
  ): void => {
    if (ledger.has(toolCallId)) {
      // 重复结算是编码错误，不是运行时状况。直接抛，不静默覆盖 ——
      // 静默覆盖会让「恰好一个」变成「最后一个」，而模型看不出区别。
      throw new Error(`tool_call ${toolCallId} 被结算了两次，违反不变量 8`);
    }
    ledger.set(toolCallId, {
      type: "tool_result",
      toolCallId,
      content,
      isError,
      ...(stillWaiting && { stillWaiting: true }),
      ...(unchanged && { unchanged }),
      ...(goalEvidence && { goalEvidence }),
      ...(skillActivation ? { skillActivation } : {}),
      ...(resourceRefs && resourceRefs.length > 0 ? { resourceRefs } : {}),
    });
    // 激活正文在成帧时才拼入，独立预留。前序回执尚未外置，按可见量上界
    // 给后续分页提示，避免第一项较大时，第二项读到的页面又被整批上限外置。
    if (skillActivation) {
      reservedSkillTokens += Math.ceil(("\n[已激活的技能指导]\n".length + skillActivation.text.length) / 2.5);
    }
    if (calls.length > 1) {
      const { single } = resultLimits(deps, available(), calls.length);
      beforeResult = previousCostBound;
      previousCostBound += Math.min(modelVisibleTokens(content, resourceRefs), Math.max(single, MIN_RECEIPT_TOKENS));
    }
  };

  // 将失败条件与外部诊断正文分开，避免同名字段或伪造 JSON 在回执收紧时改变处置。
  const failureContent = (id: string, feedback: ReturnType<typeof errorFeedback>, message: string, detail?: string) => {
    failures.set(id, feedback);
    return JSON.stringify({ status: "ERROR", ...feedback, message, detail: detail || undefined });
  };
  const settleError = (id: string, error: RuntimeErrorRecord, detail?: string, refs?: ResourceReference[]) => {
    settle(id, failureContent(id, errorFeedback(error), error.safeMessage, detail), true, refs);
  };

  /**
   * 哪些 call 真的走到了 Verification。
   *
   * 【定】没走到的那些必须在收尾时补一条事实（见 finally 里的 recordUnmetRequired）。
   * 否则「声明了 requiredForSuccess 的操作被拒 / 被跳过 / 被取消」在 verifications
   * 表里连一行都不留，Run 结算时查不到任何失败项，直接判 SUCCESS ——
   * 这正是不变量 12「结算依据必须来自事实表」要防的：表本身是残缺的。
   */
  const verifiedCallIds = new Set<string>();
  // 声明了交付的原操作必须验证。仅修正登记参数、拒绝重复执行时，义务是核实文件，不再要求重做操作。
  const deliveryObligations = new Map<string, "ACTION" | "FILE">();
  const requireFile = (call: ToolCallRequest, actionId: ActionId, path: string) => {
    deliveryObligations.set(call.toolCallId, "FILE");
    completionSignals.push({
      kind: "MISSING_DELIVERY", detail: fileLogicalId(deps.workspaceRoot, path),
      actionId, toolName: call.name, at: deps.now(),
      priorChecks: (deps.priorEvidence?.artifactChecks.length ?? 0) + artifactChecks.length,
    });
  };
  const actionIdByCall = new Map<string, ActionId>();
  /** 决 2：每个 call「为什么没完成」，在事情发生的那一刻记下。 */
  const causeByCall = new Map<string, UnmetCause>();

  let aborted = false;
  let skipRemaining = false;
  let yielded = false;
  /**
   * 工具声明了「失败即中止本批」（ADR-0013，`haltsBatchOnFailure`）时，
   * 本次失败之后的调用一律跳过。在**每一条**失败 / 拒绝分支上调用 ——
   * 漏掉一支，那一种失败就会让后续的 GUI 输入照常打进错误的窗口。
   */
  const haltIfDeclared = (def: ToolDefinition | undefined): void => {
    if (def?.haltsBatchOnFailure === true) skipRemaining = true;
  };

  const batch: ActionBatch = {
    id: batchId,
    runId: deps.runId,
    invocationId: deps.invocationId,
    actions: prepared,
    // 【定·D-01】恒为串行，且必须由 Runtime 自己保证。
    // 实测四个端点全部静默接受强制单条开关，三个不生效，没有一个报错。
    executionMode: "SEQUENTIAL",
  };

  // 逐项落盘与最终配对共用同一份资源。后续技能可能再占用窗口，因此批末仍按实际余量裁剪。
  const externalized = new Map<string, Awaited<ReturnType<typeof materializeToolResult>>>();
  const indexes = new Map<string, Awaited<ReturnType<typeof packResourceReferences>>>();
  const packResult = async (call: ToolCallRequest, result: Extract<ModelContent, { type: "tool_result" }>,
    single: number, freeBatch: number, used: number) => {
    const limits = { ...deps, inlineResultLimitTokens: single, inlineResultsPerBatchLimitTokens: freeBatch };
    const limit = Math.max(0, Math.min(single, freeBatch - used));
    // 未逐项落盘的只读前项也可能在批末缩小。余量已足时优先交回完整正文，避免复用过时的外置决定。
    const cached = externalized.get(call.toolCallId);
    const reusable = cached && cached.approxTokens > limit ? cached : undefined;
    const error = failures.get(call.toolCallId);
    const materialized = reusable ??
      await materializeToolResult(result.content, result.resourceRefs, limits, used, error);
    // 失败也固定本次结果，避免批末凭空补出一份不在逐项索引中的正文。
    if (materialized.externalized || materialized.failureReason) externalized.set(call.toolCallId, materialized);
    const refs = [...(result.resourceRefs ?? [])];
    if (materialized.reference) refs.push(materialized.reference);
    const packed = (reusable && indexes.get(call.toolCallId)) ??
      await packResourceReferences(materialized.text, refs, limits, used);
    if (packed.indexReference || packed.failureReason) indexes.set(call.toolCallId, packed);
    const visible = fitResultToHeadroom(materialized, packed, limit, error);
    const checkpoint = !result.isError && deps.registry.get(call.name)?.definition.contextCheckpoint;
    const cause = causeByCall.get(call.toolCallId);
    const receipt = {
      ...result,
      content: visible.text,
      ...(checkpoint === "PLAN" ? { planCheckpoint: result.content } : {}),
      ...(checkpoint === "NOTES" ? { notesCheckpoint: result.content } : {}),
      ...(checkpoint === "GOAL" ? { goalCheckpoint: result.content } : {}),
      ...(cause === "NO_APPROVAL" && { approvalMissing: true as const }),
      ...(cause === "POLICY_DENIED" && { policyDenied: true as const }),
      resourceRefs: visible.resourceRefs.length ? visible.resourceRefs : undefined,
    };
    return { materialized, packed, limit, visible, receipt };
  };

  let saved = -1;
  let offsets = { artifacts: 0, completion: 0, recovery: 0 };
  const saveStep = async (index: number) => {
    if (index <= saved || !deps.recordSettlement) return;
    const call = calls[index]!;
    const result = ledger.get(call.toolCallId);
    if (!result || result.type !== "tool_result") return;
    const action = prepared.at(-1)?.batchIndex === index ? prepared.at(-1) : undefined;
    const def = deps.registry.get(call.name)?.definition;
    const rejected = causeByCall.get(call.toolCallId);
    const prev = offsets;
    offsets = { artifacts: artifactChecks.length, completion: completionSignals.length, recovery: recoveryItems.length };
    saved = index;
    // 纯观察、可重放的委派由原恢复策略处理。后台句柄若失联，必须继续走人工核实。
    // 只读复核也可能补登记。若重放时后项已改写文件，原版本和用于继承的证据就会丢失。
    const hasDelivery = offsets.artifacts !== prev.artifacts || offsets.completion !== prev.completion;
    // 入参拒绝时还没有 PreparedAction。只保存当前项并保留它在原始批次中的序号。
    const lastInvalid = rejectedInputs.at(-1);
    const inputRejected = lastInvalid?.batchIndex === index ? lastInvalid : undefined;
    if (yielded || (!hasDelivery && !rejected && !inputRejected && !def?.waitsForHumanInteraction &&
        !def?.recoveryObservation.observeBeforeRetry && def?.idempotency.isIdempotent && !skipRemaining)) return;
    if (rejected === "USER_REJECTED") result.deniedByHuman = true;
    const unmet: VerificationResult[] = [];
    recordUnmetRequired([call], deps, ledger, verifiedCallIds, actionIdByCall, unmet, causeByCall, deliveryObligations);
    const id = actionIdByCall.get(call.toolCallId);
    const { single, batch: batchLimit } = resultLimits(deps, available(), calls.length);
    const reserved = (calls.length - index - 1) * MIN_RECEIPT_TOKENS;
    const { receipt } = await packResult(call, result, single, Math.max(0, batchLimit - reserved), beforeResult);
    // 逐项结算已给出确切可见成本，后续分页和下一次打包不再按外置前的上界扣减。
    previousCostBound = beforeResult + modelVisibleTokens(receipt.content, receipt.resourceRefs);
    await deps.recordSettlement(call, {
      batch: { ...batch, actions: action ? [{ ...action, batchIndex: 0 }] : [] },
      results: [receipt], verifications: [...verifications.filter((v) => v.actionId === id), ...unmet],
      attempts: attempts.filter((a) => a.actionId === id),
      rejectedInputs: inputRejected ? [inputRejected] : [],
      recoveryItems: recoveryItems.slice(prev.recovery),
      artifactChecks: artifactChecks.slice(prev.artifacts),
      completionSignals: completionSignals.slice(prev.completion), aborted,
    }, skipRemaining);
  };

  yield ev(deps, "ActionBatchPlanned", {
    batchId,
    callCount: calls.length,
    mode: batch.executionMode,
  });

  try {
    for (let i = 0; i < calls.length; i++) {
      if (i) await saveStep(i - 1);
      const call = calls[i]!;

      // Cancel 落在批中间：未启动 Action 标记 SKIPPED 并合成 result（不变量 7）
      if (deps.signal.aborted) {
        aborted = true;
        break;
      }
      if (skipRemaining) break;

      const actionId = asId<ActionId>(deps.ids.next("act"));
      actionIdByCall.set(call.toolCallId, actionId);
      const snapshot = deps.registry.get(call.name);
      const rejectInput = async (error: RuntimeErrorRecord) => {
        const input = digest(JSON.stringify(call.input, (_key, value: unknown) => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return value;
          return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
        }) ?? "undefined");
        rejectedInputs.push({ batchIndex: i, name: call.name, input, code: error.code });
        settleError(call.toolCallId, error);
        haltIfDeclared(snapshot?.definition);
        // 已明确拒绝的调用不会执行。恢复时不能把缺少前态指纹解释成可能已投递。
        await saveStep(i);
        return ev(deps, "ActionRejected", { actionId, stage: "REJECTED_SCHEMA", reason: error.safeMessage });
      };
      // ── ① schema 校验。四端点全部放行不合 schema 的入参，这里是唯一一道。
      if (!snapshot) {
        const e = makeError({
          code: "TOOL_NOT_FOUND",
          source: "TOOL_INPUT",
          category: "NOT_FOUND",
          retryability: "AFTER_MODEL_CORRECTION",
          sideEffectState: "NOT_STARTED",
          safeMessage: `没有名为 "${call.name}" 的工具。可用：${deps.registry.all().map((t) => t.definition.name).join(", ")}`,
        });
        yield await rejectInput(e);
        continue;
      }

      const def = snapshot.definition;
      const validation = validateAndNormalize(call.input, def.inputSchema, def.name);
      if (!validation.ok || validation.normalized === undefined) {
        const path = rejectedRegistrationPath(def, call.input, deps.workspaceRoot);
        if (path) requireFile(call, actionId, path);
        yield await rejectInput(validation.error!);
        continue;
      }

      // ── ② Effect 解析。【定】不得绕过（V05 §28.2）。
      const resolveGuarded = await guard(
        () => deps.effects.resolve(def.effectResolution, validation.normalized!, deps.workspaceRoot),
        {
          code: "PORT_EFFECT_RESOLVER_THREW",
          source: "RUNTIME",
          // 还没到执行，副作用明确没有发生。
          sideEffectState: "NOT_STARTED",
          what: "EffectResolverPort.resolve()",
        },
      );
      if (!resolveGuarded.ok) {
        yield await rejectInput(resolveGuarded.error);
        continue;
      }
      let resolvedEffect = resolveGuarded.value;
      const declaration = resolvedEffect.declaredArtifact;
      if (declaration?.role === "DELIVERABLE") deliveryObligations.set(call.toolCallId, "ACTION");
      if (resolvedEffect.invalidInput && !resolvedEffect.refusal) {
        const e = makeError({
          code: "TOOL_INPUT_INVALID", source: "TOOL_INPUT", category: "VALIDATION",
          retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NOT_STARTED",
          safeMessage: resolvedEffect.invalidInput,
        });
        if (declaration?.role === "DELIVERABLE") requireFile(call, actionId, declaration.path);
        yield await rejectInput(e);
        continue;
      }
      // 重复执行的风险与产物角色无关。只匹配本 Run 确实已成功的同一操作，保留原有逐次确认要求。
      const prior = (s: CompletionSignalFact) => s.kind === "COMPLETED_WITHOUT_ARTIFACT" && s.detail === resolvedEffect.digest;
      const repeat = declaration && !resolvedEffect.humanApproval &&
        (completionSignals.some(prior) || deps.priorEvidence?.completionSignals.some(prior));
      if (repeat) {
        resolvedEffect = { ...resolvedEffect, humanApproval: {
          summary: "本次执行中相同操作已成功。再次执行可能重复写入或发送，请勿仅为登记产物而重跑。",
          details: ["本次追加的产物声明 " + declaration.role + " " + declaration.path, "只有确实需要重复执行时才批准。"],
        } };
      }

      const action: PreparedAction = {
        id: actionId,
        runId: deps.runId,
        batchId,
        batchIndex: i,
        toolCallId: call.toolCallId,
        toolName: call.name,
        normalizedInput: validation.normalized,
        inputDigest: digest(JSON.stringify(validation.normalized)),
        resolvedEffect,
      };
      prepared.push(action);

      // 外发和越界事实必须随提案离开解析器，才能在审批前后追溯。
      yield ev(deps, "ActionProposed", {
        actionId,
        toolCallId: call.toolCallId,
        toolName: call.name,
        effect: `${resolvedEffect.effectType} ${resolvedEffect.scope.value}`,
        riskFacts: [...resolvedEffect.riskFacts],
        ...(resolvedEffect.dataMovement ? { dataMovement: resolvedEffect.dataMovement } : {}),
      });

      // ── ③ Policy
      const verdict = evaluatePolicy({
        action,
        approvalPolicy: deps.approvalPolicy,
        readScope: deps.readScope,
        executionPrivilege: deps.executionPrivilege,
      });

      if (verdict.decision === "DENY") {
        causeByCall.set(call.toolCallId, "POLICY_DENIED");
        settleError(call.toolCallId, verdict.error);
        haltIfDeclared(def);
        // 末项没有下一次循环代为保存。先记录未投递的事实，收到拒绝后立即退出也能补配对。
        await saveStep(i);
        yield ev(deps, "ActionRejected", {
          actionId,
          stage: "REJECTED_POLICY",
          reason: verdict.error.safeMessage,
        });
        continue;
      }

      // 已经一致的目标不派发、不请求审批，也不产生工作证据或清除既有失败。
      // 先保存未执行的结算，避免中断后把无变化当作一次待确认的写入。
      if (verdict.decision === "ALLOW" && resolvedEffect.effectType === "NONE" && resolvedEffect.unchanged) {
        const detail = "当前内容已经一致，无需执行，未发生写入。";
        const check = { actionId, mode: "NONE" as const, status: "SKIPPED" as const, required: false, detail };
        verifiedCallIds.add(call.toolCallId);
        verifications.push({ ...check, id: "ver_" + actionId, at: deps.now() });
        settle(call.toolCallId, JSON.stringify({ status: "UNCHANGED", sideEffectState: "NO_EFFECT", detail }),
          false, undefined, undefined, false, "AUXILIARY", true);
        await saveStep(i);
        yield ev(deps, "VerificationCompleted", { actionId, status: check.status, required: false, detail });
        continue;
      }

      // ── ④ Approval
      let humanApproval: ToolExecutionContext["humanApproval"];
      if (verdict.decision === "REQUIRE_APPROVAL") {
        yield ev(deps, "ApprovalRequested", {
          actionId,
          effect: `${resolvedEffect.effectType} ${resolvedEffect.scope.value}`,
          reason: verdict.reason,
        });
        // 失败、超时和取消也必须闭合等待事件，否则预算事务会读到 WAITING_FOR_APPROVAL。
        // 即使本次入口允许自动审批，恢复中断的审批仍须重新确认，避免离线变化被旧授权覆盖。
        const proposal = deps.reapprove && !action.resolvedEffect.humanApproval ? {
          ...action, resolvedEffect: { ...action.resolvedEffect,
            humanApproval: { summary: "上次审批后未开始执行，请重新核对当前操作。", details: [call.name, resolvedEffect.scope.value] },
          },
        } : action;
        const { decision, failure } = await requestApproval(proposal, deps);
        if (decision.approved && decision.decidedBy === "HUMAN") {
          humanApproval = { actionId, inputDigest: action.inputDigest };
        }
        const approvalEvent = ev(deps, "ApprovalDecided", {
          actionId,
          approved: decision.approved,
          reason: decision.reason,
          // 【定】decider 没声明就记 UNDECLARED，**不兜底成 HUMAN**。
          // 见 `ApprovalDecidedBy`：假话在事实表里比空白贵得多。
          decidedBy: decision.decidedBy ?? "UNDECLARED",
        });

        if (!decision.approved) {
          // 审批决定、拒绝原因和回执均保留。只有专门拦下的重复执行，才能以后续独立交付消除文件缺口。
          // 原动作本身需要验证、原先已要求逐笔审批、取消或策略拒绝时，沿用原来的未满足事实。
          const blockedRepeat = repeat && failure?.category !== "CANCELLED";
          if (blockedRepeat && declaration.role === "DELIVERABLE" && !def.verification.requiredForSuccess) {
            requireFile(call, actionId, declaration.path);
          }
          const guidance = blockedRepeat
            ? "此前相同操作已成功，本次未重复执行。请只读核实已有文件及来源，勿为补登记重跑或覆盖文件。"
            : undefined;
          if (failure) {
            causeByCall.set(call.toolCallId, failure.category === "CANCELLED" ? "CANCELLED" : "NO_APPROVAL");
            settleError(call.toolCallId, failure, guidance);
            haltIfDeclared(def);
            await saveStep(i);
            yield approvalEvent;
            yield ev(deps, "ActionRejected", { actionId, stage: "REJECTED_APPROVAL", reason: failure.safeMessage });
            continue;
          }
          const byHuman = decision.decidedBy === "HUMAN";
          causeByCall.set(call.toolCallId, byHuman ? "USER_REJECTED" : "NO_APPROVAL");
          const e = makeError({
            code: byHuman ? "APPROVAL_REJECTED" : "APPROVAL_NOT_ANSWERED",
            // 【定】`source` 也要跟着走：没有人应答时把来源记成 USER，
            // 等于在错误记录里也说一遍那句假话。
            source: byHuman ? "USER" : "RUNTIME",
            category: "AUTHORIZATION",
            retryability: "AFTER_USER_ACTION",
            sideEffectState: "NOT_STARTED",
            safeMessage: byHuman
              ? `用户拒绝了这个操作${decision.reason ? `：${decision.reason}` : ""}`
              : `这一步需要审批，但**没有拿到任何人的应答**` +
                `${decision.reason ? `（${decision.reason}）` : ""}，按拒绝处置。` +
                `这不是「用户拒绝」—— 没有人做过这个决定。`,
          });
          settleError(call.toolCallId, e, guidance);
          // 【D-21】默认 CONTINUE_REMAINING —— 与 query.ts 的 runTools() 一致：
          // 遍历全部 tool block，不 break、不短路。
          // 人拒了「点这里」，依赖它的「接着输入」不该照常执行（ADR-0013）。
          haltIfDeclared(def);
          await saveStep(i);
          yield approvalEvent;
          continue;
        }
        yield approvalEvent;
      }

      // 必须在 AttemptStarted 前拿到指纹。观察失败时恢复按未知状态处理。
      let preFingerprint: ObservationResult["fingerprint"] | undefined;
      if (deps.verification.observePre) {
        try {
          const pre = await deps.verification.observePre(action, {
            signal: deps.signal,
            workspaceRoot: deps.workspaceRoot,
            onProgress: () => {},
            timezone: deps.timezone,
            readScope: deps.readScope,
            executionPrivilege: deps.executionPrivilege,
          });
          preFingerprint = pre?.fingerprint;
          if (pre && deps.recordActionFact) {
            const scope = resolvedEffect.scope;
            // 同批前后项可能用了不同大小写。恢复只复查最后一次写入，审批仍使用原始作用域。
            const target = scope.kind === "FILE" ? { ...scope, value: fileLogicalId(deps.workspaceRoot, scope.value) } : scope;
            await deps.recordActionFact({
              toolCallId: call.toolCallId,
              toolName: call.name,
              fingerprint: pre.fingerprint,
              targetId: def.recoveryObservation.observeBeforeRetry ? digest(JSON.stringify(target)) : undefined,
              at: pre.at,
            });
          }
        } catch {
          // 观察失败 = 没有指纹 = 第三条分支。如实体现，不抛。
        }
      }

      // ── ⑤ 执行
      const startedAt = deps.now();
      const args = validation.normalized as Record<string, unknown>;
      const timeoutMs = effectiveTimeoutMs(def, args.timeout_ms);
      yield ev(deps, "AttemptStarted", {
        actionId, toolName: call.name, timeoutMs,
        ...(def.backgroundControl && typeof args.description === "string"
          ? { description: safeDetail(deps, def, args.description).slice(0, 180) } : {}),
      });
      const stepMs = snapshot.definition.timeoutPolicy.timeoutMs;
      const stepSignal =
        stepMs > 0 ? AbortSignal.any([deps.signal, AbortSignal.timeout(stepMs)]) : deps.signal;
      const saveReceipt = deps.recordReceipt;
      const pageLimits = resultLimits(deps, available(), calls.length);
      const pageLimit = Math.min(pageLimits.single,
        Math.max(0, Math.floor((pageLimits.batch - previousCostBound) / (calls.length - i))));
      const ctx: ToolExecutionContext = {
        fileEvidence: (path) => fileEvidence(deps, { artifactChecks, completionSignals }, path),
        activeSkills,
        ...(Number.isFinite(pageLimit) ? { inlineResultLimitTokens: pageLimit } : {}),
        signal: stepSignal,
        humanApproval,
        recordReceipt: saveReceipt && ((receipt) => saveReceipt({ ...receipt, toolCallId: call.toolCallId })),
        workspaceRoot: deps.workspaceRoot,
        onProgress: () => {},
        redactText: (s) => redactText(deps, def, s),
        timezone: deps.timezone,
        readScope: deps.readScope,
        executionPrivilege: deps.executionPrivilege,
      };

      /**
       * ── S10 ②：等人的那一段要被**事件对**夹出来 ────────────────────────
       *
       * 【定】形态照抄 `ApprovalRequested` / `ApprovalDecided`，理由也一样：
       * 主循环拿得到完整的事件对，而 settle-batch 不认识「预算」这个概念。
       * 让它去报时会把预算语义泄进批执行逻辑里。
       *
       * 【定】判据是**声明**（`waitsForHumanInteraction`），不是工具名 ——
       * Runtime 不许认识任何具体工具，见那个字段的注释。
       */
      const waitsForHuman = snapshot.definition.waitsForHumanInteraction === true;
      if (waitsForHuman) {
        yield ev(deps, "InteractionRequested", {
          actionId,
          toolName: call.name,
          // 入参已规范化、已过 schema —— 这里只是把它摊给 Trace 与 UI 看。
          detail: JSON.stringify(validation.normalized).slice(0, 400),
        });
      }

      let outcome;
      try {
        const stream = executeWithProgress((report) => {
          ctx.onProgress = report;
          if (deps.jobs && (def.backgroundControl ? deps.registry.get(def.backgroundControl)
            : deps.registry.all().some((s) => s.definition.backgroundControl === def.name))) {
            ctx.jobs = deps.jobs.bind(action, ctx, (s) => safeDetail(deps, def, s));
          }
          const running = deps.tools.execute(action, ctx);
          return deps.jobs ? deps.jobs.track(running) : running;
        }, deps.now);
        let next = await stream.next();
        while (!next.done) {
          const { note, kind, reportedAt } = next.value;
          yield ev(deps, "ToolProgress", { actionId, kind, reportedAt, note: safeDetail(deps, def, note) });
          next = await stream.next();
        }
        outcome = next.value;
        if (outcome.pendingJobId) {
          // 串行批的后项可能依赖前项的文件。交还控制权后由下一轮决定哪些可以并行。
          yielded = true;
          skipRemaining = true;
        }
        if (waitsForHuman) {
          yield ev(deps, "InteractionCompleted", {
            actionId,
            toolName: call.name,
            /**
             * 【定】`answered` 说的是「人应答了没有」，**不是**「任务成功了没有」。
             * §20.3：完成信号不等于任务成功，必须重新 Observation。
             *
             * ── 2026-08-30 评审：`outcome.ok` 单独用不够了 ──────────────────
             *
             * 阶段 3.5 的 `ask_user` 在**没有人**回答时刻意返回 `ok: true`
             * ＋ `status: "NO_ANSWER"`（决 3：问不到人不该让任务中止）。
             * 两个各自正确的决定在乘积处产生了一条错误事实：
             * Trace 上每一次无人应答都被记成「人应答了」。
             *
             * 行为上目前没坏（等待扣除只看事件对、不看这个字段），
             * 但 §20.3 的审计语义失真 —— 非交互跑批的「人工参与率」会全是假的。
             *
             * 【定】判据是**工具自报的事实**，不是 Runtime 猜的。
             * 工具在 output 里说了 NO_ANSWER，这里就照着记；
             * Runtime 不认识任何具体工具，只认这个约定好的字段名。
             */
            answered: outcome.ok && !declaresNoAnswer(outcome.output),
          });
        }
        /**
         * 工具「正常返回」但 signal 已经因超时而 abort 的情况要单独认出来。
         *
         * 不这么做的话，一个不检查 signal 的工具会在超时之后照常返回成功，
         * 而超时这件事在事实表上一点痕迹都没有 —— 那比不做超时更糟，
         * 因为读代码的人会以为有这层保护。
         */
        if (stepSignal.aborted && !deps.signal.aborted && outcome.ok) {
          outcome = {
            // 超时不能抹去工具已落盘的产物、回执和完成信号。
            ...outcome,
            ok: false,
            // 工具确实跑完了，副作用是发生了的 —— 如实写 APPLIED，
            // 不要因为「超时」就改成 UNKNOWN 而凭空制造一个待确认项。
            error: makeError({
              code: "TOOL_TIMEOUT",
              source: "TOOL_HANDLER",
              category: "TIMEOUT",
              retryability: "SAME_INPUT_BACKOFF",
              sideEffectState: outcome.sideEffectState,
              safeMessage: `工具超过 ${stepMs}ms 的步骤超时（结果已产生但已超时，按失败处置）`,
            }),
          };
        }
      } catch {
        /**
         * 【定】等待段必须**闭合**，哪怕它是以异常收尾的。
         *
         * 漏掉这一条，主循环的 `waitingSince` 就永远悬着 —— 从那一刻起
         * `activeNow()` 会把**剩下的所有时间**都当成等待扣掉，
         * 墙钟预算从此形同虚设，而且没有任何征兆。
         */
        if (waitsForHuman) {
          yield ev(deps, "InteractionCompleted", {
            actionId,
            toolName: call.name,
            answered: false,
          });
        }
        outcome = {
          ok: false,
          output: "",
          // 抛异常意味着我们不知道副作用发生没有。
          // 【定】UNKNOWN 不得自动重试（不变量 10）。
          sideEffectState: "UNKNOWN" as const,
          error: makeError({
            code: "TOOL_THREW",
            source: "TOOL_HANDLER",
            category: "INTERNAL",
            retryability: "AFTER_USER_ACTION",
            sideEffectState: "UNKNOWN",
            safeMessage: "工具抛出异常，副作用状态未知。",
          }),
        };
      }

      if (outcome.error) {
        // 外部实现即使把原文误放到 safeMessage，也不能通过错误、核验、恢复项旁路输出脱敏。
        outcome = { ...outcome, error: {
          ...outcome.error, sideEffectState: outcome.sideEffectState,
          safeMessage: safeDetail(deps, def, outcome.error.safeMessage),
        } };
      }
      if (!outcome.ok) causeByCall.set(call.toolCallId, "TOOL_FAILED");

      const attempt: ExecutionAttempt = {
        actionId,
        startedAt,
        finishedAt: deps.now(),
        ...(outcome.ok && outcome.stillWaiting ? { stillWaiting: true } : {}),
        status: outcome.pendingJobId ? "YIELDED" : outcome.ok ? "SUCCEEDED" : "FAILED",
        sideEffectState: outcome.sideEffectState,
        error: outcome.error,
      };
      attempts.push(attempt);

      yield ev(deps, "AttemptCompleted", {
        actionId,
        status: attempt.status,
        sideEffectState: attempt.sideEffectState,
        durationMs: (attempt.finishedAt ?? startedAt) - startedAt,
      });

      // 在途作业的未知效果由 pendingJobs 跟踪，收取后按实际结果处理，不提前登记永久缺口。
      if (!outcome.pendingJobId && (outcome.sideEffectState === "UNKNOWN" || outcome.sideEffectState === "PARTIALLY_APPLIED")) {
        if (def.pauseOnUncertainEffect) skipRemaining = true;
        recoveryItems.push({
          what: def.pauseOnUncertainEffect ? (outcome.error?.safeMessage ?? `${call.name} 的外部结果未核实`) : `${call.name} → ${resolvedEffect.scope.value}`,
          ...(def.pauseOnUncertainEffect ? { blocksRun: true } : {}),
          sideEffectState: outcome.sideEffectState,
          actionId,
          toolCallId: call.toolCallId,
        });
      }

      // 正常和失败的结果都经过同一脱敏出口。无法脱敏时不再传输或持久化原文。
      const red = redactOutput(deps, def, outcome);
      if (!red.ok) {
        settleError(call.toolCallId, red.error);
        haltIfDeclared(def);
        continue;
      }

      // ── ⑥.5 工具附带 Resource：文本再次走同一脱敏策略，二进制保持不透明。
      const persistedResources = await persistProducedResources(
        outcome.resources ?? [],
        effectiveRedaction(def),
        deps,
      );
      for (const ref of persistedResources.references) {
        yield ev(deps, "ResourceStored", {
          actionId,
          toolName: call.name,
          ref: ref.ref,
          kind: ref.kind,
          mediaType: ref.mediaType,
          sizeBytes: ref.sizeBytes,
          contentHash: ref.contentHash,
          redactionDisposition: ref.redactionDisposition,
        });
      }
      for (const failed of persistedResources.failures) {
        yield ev(deps, "ResourcePersistenceFailed", {
          actionId,
          toolName: call.name,
          label: failed.label,
          reason: failed.reason,
        });
      }
      const resourceNote =
        persistedResources.failures.length === 0
          ? ""
          : `\n\n[Resource 未持久化] ${persistedResources.failures
              .map((f) => `${f.label}: ${f.reason}`)
              .join("；")}`;

      // ── ⑦ Verification。Tool Handler 的 "success" 不能替代它。
      const vrGuarded = await guard(() => deps.verification.verify(action, outcome, ctx, preFingerprint), {
        code: "PORT_VERIFICATION_THREW",
        source: "VERIFICATION",
        // 同 ⑥：工具已经跑过，副作用状态不因验证挂掉而改变。
        sideEffectState: outcome.sideEffectState,
        what: "VerificationPort.verify()",
      });
      if (!vrGuarded.ok) {
        /**
         * 【定】这里**不** verifiedCallIds.add()。
         *
         * 于是 finally 里的 recordUnmetRequired() 会为声明了 requiredForSuccess
         * 的工具自动补一条 FAILED —— 「验证抛了异常」和「验证没得出通过结论」
         * 在结算层是同一件事，不该有第二套判据。这条链已经自洽，不用额外处理。
        */
        settleError(call.toolCallId, vrGuarded.error, resourceNote, persistedResources.references);
        haltIfDeclared(def);
        continue;
      }
      const vr = { ...vrGuarded.value, detail: safeDetail(deps, def, vrGuarded.value.detail),
        obligationKey: vrGuarded.value.status === "PASSED" ? obligationKey(def, call.input) : undefined };
      verifiedCallIds.add(call.toolCallId);
      // 只补全已知的未达成原因，验证器明确给出的原因优先。
      const recordedCause = causeByCall.get(call.toolCallId);
      verifications.push(
        vr.required && vr.status !== "PASSED" && vr.unmetCause === undefined && recordedCause
          ? { ...vr, unmetCause: recordedCause }
          : vr,
      );
      yield ev(deps, "VerificationCompleted", {
        actionId,
        status: vr.status,
        required: vr.required,
        detail: vr.detail,
      });

      // 写入已经发生。拒绝登记时仍要留下检查失败的事实，不能让模型误以为该重写。
      // 声明本身建立交付义务。工具提前返回（包括进程未启动）时仍保留缺口，操作成功信号可与缺口共存。
      if (declaration?.role === "DELIVERABLE" && !outcome.artifact && outcome.completionSignal?.kind !== "MISSING_DELIVERY") {
        requireFile(call, actionId, declaration.path);
      }
      const artifactNote = yield* settleDelivery(deps, { artifactChecks, completionSignals }, call, vr, outcome);

      if (outcome.ok) {
        const detail = red.value + artifactNote + resourceNote;
        const content = vr.status === "FAILED" ? failureContent(call.toolCallId, errorFeedback({
          code: "VERIFICATION_FAILED", sideEffectState: outcome.sideEffectState, retryability: "AFTER_REOBSERVATION",
        }), `验证未通过。\n${vr.detail}`, detail) : detail;
        // 激活回执与本批后续工具共享，只有配对结果持久化后才能跨轮生效。
        const skill = outcome.skillActivation;
        const activated = def.contextCheckpoint === "SKILL" && vr.status !== "FAILED" && skill &&
          deps.skillSnapshots?.some((s) => s.name === skill.name && s.digest === skill.digest) &&
          !activeSkills.some((s) => s.name === skill.name) ? skill : undefined;
        if (activated) activeSkills.push(activated);
        settle(
          call.toolCallId,
          content,
          vr.status === "FAILED",
          persistedResources.references,
          activated,
          !!outcome.pendingJobId || !!outcome.stillWaiting,
          outcome.goalEvidence,
        );
      } else {
        // 失败时也只发送脱敏正文。诊断不能代替工具原始输出。
        settleError(call.toolCallId, errorOf(outcome, call.name), red.value + resourceNote, persistedResources.references);
        haltIfDeclared(def);
      }
      if (def.waitsForHumanInteraction || skipRemaining) await saveStep(i);
    }
  } finally {
    /**
     * ── 【定】「没启动」也是一个**有事实来源**的成因，要记 `CANCELLED` ──────
     *
     * `UnmetCause` 的值域里一直有 `CANCELLED`（注释写着「被取消（用户 cancel
     * 或批内策略跳过）」），而它**零生产者** —— 于是一次跑到一半被 Ctrl+C 的
     * Run，那些没轮到的必需操作在 `unmetCauseCounts` 里全部记成 `UNSPECIFIED`。
     * 「说不出为什么」与「因为被取消了」在归因报告里是两件事。
     *
     * 【定】它来自**局部事实**（`aborted` / `skipRemaining` 这两个变量在事情
     * 发生的那一刻被置位），不是事后解析 result 文案 —— 与 `causeByCall`
     * 那段【定】同一条纪律。所以必须排在 `finalize()` **之前**：
     * finalize 一跑，ledger 就满了，「谁没启动」这个事实就读不出来了。
     */
    const stopped = deps.signal.aborted || aborted || skipRemaining;
    if (stopped) {
      for (const c of calls) {
        if (ledger.has(c.toolCallId)) continue;
        if (!causeByCall.has(c.toolCallId)) causeByCall.set(c.toolCallId, "CANCELLED");
      }
    }
    // 【定】所有出口都经过这里。缺失的 result 在此补齐。
    finalize(calls, ledger, deps.signal.aborted || aborted, skipRemaining, yielded);
    // 未执行的调用也要有能关联验证和预算的内部编号，不能把模型提供的调用 ID 拼进事件。
    for (const c of calls) {
      if (!actionIdByCall.has(c.toolCallId)) actionIdByCall.set(c.toolCallId, asId<ActionId>(deps.ids.next("act")));
    }
    // 【定】result 补齐了，事实也必须补齐 —— 两者是同一条不变量的两面。
    recordUnmetRequired(calls, deps, ledger, verifiedCallIds, actionIdByCall, verifications, causeByCall, deliveryObligations);
  }

  /**
   * 单条与批量 inline 预算统一在**调用顺序**上执行。
   * 放在 ledger 已完整之后，所有失败、拒绝与补齐结果都不会绕过同批累计上限。
   */
  const headroomTokens = available();
  const { single, batch: batchLimit } = resultLimits(deps, headroomTokens, calls.length);
  let inlineTokensInBatch = 0;
  for (const [index, call] of calls.entries()) {
    const result = ledger.get(call.toolCallId)!;
    if (result.type !== "tool_result") continue;
    // 当前结果即使太大也要给后续每条配对留出一个最小引用位。
    const reserved = (calls.length - index - 1) * MIN_RECEIPT_TOKENS;
    const freeBatch = Math.max(0, batchLimit - reserved);
    const { materialized, packed, limit, visible, receipt } =
      await packResult(call, result, single, freeBatch, inlineTokensInBatch);
    const actionId = actionIdByCall.get(call.toolCallId)!;
    ledger.set(call.toolCallId, receipt);
    const visibleTokens = modelVisibleTokens(visible.text, visible.resourceRefs);
    const originalTokens = materialized.approxTokens;
    const reason = originalTokens <= limit ? "INLINE"
      : originalTokens > (deps.inlineResultLimitTokens ?? Infinity) ? "SINGLE_LIMIT"
        : originalTokens + inlineTokensInBatch + reserved > (deps.inlineResultsPerBatchLimitTokens ?? Infinity)
          ? "BATCH_LIMIT" : "HEADROOM";
    const failure = materialized.failureReason
      ? packed.failureReason ? "RESULT_AND_INDEX_WRITE"
        : materialized.sizeBytes > MAX_RESOURCE_BYTES ? "TOO_LARGE" : "RESULT_WRITE"
      : packed.failureReason ? "INDEX_WRITE" : undefined;
    yield ev(deps, "ToolResultBudgetEvaluated", {
      turn: deps.turn ?? 0, actionId, toolName: deps.registry.get(call.name)?.definition.name ?? "UNKNOWN_TOOL",
      remainingTokens: deps.remainingTokens, modelOutputTokens: deps.modelOutputTokens,
      headroomTokens, reservedSkillTokens, batchUsedBeforeTokens: inlineTokensInBatch,
      batchLimitTokens: Number.isFinite(batchLimit) ? batchLimit : undefined,
      singleLimitTokens: Number.isFinite(limit) ? limit : undefined,
      originalTokens, visibleTokens, externalized: materialized.externalized,
      indexed: !!packed.indexReference, reason, ...(failure ? { failure } : {}),
    });
    inlineTokensInBatch += visibleTokens;
    if (materialized.failureReason) {
      yield ev(deps, "ResourcePersistenceFailed", {
        actionId,
        toolName: call.name,
        label: "完整工具结果",
        reason: materialized.failureReason,
      });
    }
    if (packed.failureReason) {
      yield ev(deps, "ResourcePersistenceFailed", {
        actionId,
        toolName: call.name,
        label: "ResourceRefs 索引",
        reason: packed.failureReason,
      });
    }
    if (materialized.externalized) {
      yield ev(deps, "ToolResultExternalized", {
        actionId,
        toolName: call.name,
        ref: materialized.reference!.ref,
        sizeBytes: materialized.sizeBytes,
        approxTokens: materialized.approxTokens,
      });
    }
    if (packed.indexReference) {
      yield ev(deps, "ToolResourceRefsExternalized", {
        actionId,
        toolName: call.name,
        indexRef: packed.indexReference.ref,
        resourceCount: packed.resourceCount,
        approxTokensBefore: packed.approxTokensBefore,
      });
    }
  }

  const results = calls.map((c) => {
    const result = ledger.get(c.toolCallId)!;
    if (result.type === "tool_result" && causeByCall.get(c.toolCallId) === "USER_REJECTED")
      result.deniedByHuman = true;
    return result;
  });

  yield ev(deps, "ActionBatchSettled", {
    batchId,
    resultCount: results.length,
    callCount: calls.length,
  });

  return {
    batch,
    results,
    verifications,
    attempts,
    rejectedInputs,
    recoveryItems,
    artifactChecks,
    completionSignals,
    aborted: deps.signal.aborted || aborted,
  };
}

type DeliveryEvidence = Pick<BatchOutcome, "artifactChecks" | "completionSignals">;
type DeliveryDeps = Pick<BatchDeps, "artifacts" | "artifactChecks" | "workspaceRoot" | "runId" | "now" | "priorEvidence">;

/** 大小写折叠仅筛选候选，合并身份一定要文件系统确认。普通的其他文件不需要逐条访问磁盘。 */
function matchesFile(root: string, key: string, candidate: string) {
  return key === candidate || (key.normalize("NFD").toLowerCase() === candidate.normalize("NFD").toLowerCase() &&
    fileLogicalId(root, candidate) === key);
}

/** 最新一条配对事实决定版本。不能用全库最新行，那里还可能有别的 Run 或登记后未结算的孤立行。 */
function fileEvidence(deps: DeliveryDeps, batch: DeliveryEvidence, path: string) {
  const key = fileLogicalId(deps.workspaceRoot, path);
  const prior = deps.priorEvidence;
  const same = (c: ArtifactCheckFact) => matchesFile(deps.workspaceRoot, key, c.logicalId);
  const local = batch.artifactChecks.findLastIndex(same);
  const index = local >= 0 ? local + (prior?.artifactChecks.length ?? 0)
    : prior?.artifactChecks.findLastIndex(same) ?? -1;
  const check = local >= 0 ? batch.artifactChecks[local] : prior?.artifactChecks[index];
  const newer = (s: CompletionSignalFact) => !!s.contentHash && (s.priorChecks ?? 0) > index &&
    matchesFile(deps.workspaceRoot, key, s.detail);
  const write = batch.completionSignals.findLast(newer) ?? prior?.completionSignals.findLast(newer);
  const hash = check?.ok ? check.contentHash : undefined;
  return {
    logicalId: check?.logicalId ?? key, path: key, contentHash: write?.contentHash ?? hash,
    deliveryHash: check?.role === "DELIVERABLE" ? hash : undefined,
  };
}

/** 正常执行与恢复观察走同一条登记路径。显式产物即使超时也保留，自动继承则必须有完整核验证据。 */
export async function* settleDelivery(
  deps: DeliveryDeps, batch: DeliveryEvidence, call: Pick<ToolCallRequest, "toolCallId" | "name">,
  verification: VerificationResult, effect: Pick<ToolExecutionOutcome, "completionSignal" | "fileRevision" | "artifact">,
): AsyncGenerator<RunEvent, string> {
  const verified = verification.mode === "REOBSERVE" && verification.status === "PASSED";
  const priorChecks = (deps.priorEvidence?.artifactChecks.length ?? 0) + batch.artifactChecks.length;
  const signal = (s: NonNullable<ToolExecutionOutcome["completionSignal"]>) => {
    const { contentHash, ...rest } = s;
    const file = s.kind === "UNDECLARED_FILE_WRITE" || s.kind === "VERIFIED_FILE_EDIT" || s.kind === "MISSING_DELIVERY";
    batch.completionSignals.push({
      ...rest, actionId: verification.actionId, toolName: call.name, at: deps.now(),
      ...(file && { priorChecks, detail: fileLogicalId(deps.workspaceRoot, s.detail) }),
      ...(verified && contentHash && { contentHash }),
    });
  };
  if (effect.completionSignal) signal(effect.completionSignal);
  let artifact = effect.artifact;
  const revision = effect.fileRevision;
  if (revision && verified) {
    const { path, kind, content, beforeHash } = revision;
    const { deliveryHash, contentHash: latestHash } = fileEvidence(deps, batch, path);
    // 未声明覆盖写会更新最新字节证据，但不能把旧的交付声明自动转给它。退回老版本同样属于漂移。
    if (deliveryHash && latestHash !== beforeHash) {
      return "\n[未续签] 编辑前文件与本次最近核验的版本不同。请核实外部变更，禁止为登记覆盖文件。";
    }
    const role = revision.role ?? (deliveryHash === beforeHash ? "DELIVERABLE" : undefined);
    if (role) {
      artifact = { logicalId: path, path, kind, content, role, reportRegistration: true };
    } else {
      const contentHash = createHash("sha256").update(content).digest("hex");
      if (beforeHash !== contentHash) signal({ kind: "VERIFIED_FILE_EDIT", detail: path, contentHash });
    }
  }
  if (!artifact) return "";
  return yield* registerArtifact(deps, call.toolCallId, artifact, batch);
}

/** 写入权限与交付归属分别判定。登记失败时保留真实写入结果，同时给结算留下缺口。 */
async function* registerArtifact(
  deps: DeliveryDeps, callId: string, produced: ProducedArtifact, batch: DeliveryEvidence,
): AsyncGenerator<RunEvent, string> {
  if (!deps.artifacts) return "";
  const { workspaceRoot, artifacts } = deps;
  const checks = batch.artifactChecks;
  const { role, kind, content, sourceResourceRef, replacedBytes } = produced;
  const outside = [produced.path, isAbsolute(produced.logicalId) ? produced.logicalId : undefined]
    .find((path) => path !== undefined && !isPathInsideWorkspace(workspaceRoot, path));
  if (outside !== undefined) {
    const detail = `声明的交付物 "${outside}" 在 workspace 之外，写权限不改变交付范围，未登记。`;
    checks.push({
      artifactId: `art_outside_workspace_${callId}`, logicalId: produced.logicalId, role, ok: false,
      checksRun: [], detail, at: deps.now(),
    });
    return `\n\n[交付物未登记] ${detail}要交付请写到 workspace 内再声明一次。`;
  }

  // 相对和绝对写法共享版本链。非文件产物保留工具定义的键。
  // 文件只改了大小写时仍沿用首次确认的版本链，但路径记录本次实际拼写。
  const file = produced.path === undefined ? undefined : fileEvidence(deps, batch, produced.path);
  const path = file?.path;
  const logicalId = file?.logicalId ?? produced.logicalId;
  try {
    const record = await artifacts.register({ runId: deps.runId, logicalId, role, kind, path, content, sourceResourceRef });
    const { artifactId, version } = record;
    yield ev(deps, "ArtifactRegistered", {
      artifactId, logicalId, version, role, kind,
      // 事件记录本次登记的来源，复用版本不会改写首次创建的来源。
      ...(sourceResourceRef === undefined ? {} : { sourceResourceRef }),
      ...(replacedBytes === undefined ? {} : { replacedBytes }),
    });
    if (deps.artifactChecks) {
      const { ok, checksRun, detail } = await deps.artifactChecks.check(record, content);
      await artifacts.markVerified(artifactId, ok, detail);
      // 声明缺口时目标可能还未创建。仅在文件确实存在时认定同一拼写，避免在大小写敏感卷上串账。
      const aliases = new Set<string>();
      if (ok && path && role === "DELIVERABLE") {
        for (const signals of [deps.priorEvidence?.completionSignals, batch.completionSignals]) {
          for (const s of signals ?? []) {
            if (s.kind === "MISSING_DELIVERY" && s.detail !== logicalId && matchesFile(workspaceRoot, path, s.detail)) {
              aliases.add(s.detail);
            }
          }
        }
      }
      checks.push({ artifactId, logicalId, role, ok, checksRun, detail, at: deps.now(),
        ...(aliases.size && { deliveryAliases: [...aliases] }),
        ...(ok && path && { contentHash: record.contentHash }) });
      yield ev(deps, "ArtifactVerified", { artifactId, role, ok, checksRun, detail });
      if (produced.reportRegistration) return "\n[登记] " + role + " v" + version +
        (ok ? " 核验通过，收尾仍将复查。" : " 完整性检查未通过，请先核实文件内容。");
    }
  } catch {
    checks.push({
      artifactId: `art_unregistered_${callId}`, logicalId, role, ok: false, checksRun: [],
      detail: "Artifact 登记或检查失败，未通过核验。", at: deps.now(),
    });
    return "\n\n[交付物未核实] 登记或检查失败，请先查看文件现状。";
  }
  return "";
}

/**
 * 配对不变量的最后一道。
 *
 * 【定】任何没有走到结算的 call 在这里被补上 result。
 * 这个函数的存在本身就是「没有外部兜底」的应对 —— 如果它漏了一个，
 * transcript 里就会留下无 result 的 tool_use，下次 resume() 发给模型
 * 就是一个失真的世界，而端点会 200 放行。
 */
function finalize(
  calls: ToolCallRequest[],
  ledger: Map<string, ModelContent>,
  aborted: boolean,
  skipped: boolean,
  yielded: boolean,
): void {
  for (const c of calls) {
    if (ledger.has(c.toolCallId)) continue;
    const reason = aborted
      ? "执行被取消，该工具未启动"
      : yielded ? "前项仍在执行，本批后续操作未启动。请根据依赖关系在后续轮次决定是否执行。"
      : skipped
        ? "同批中较早的操作失败，按结算策略跳过"
        : "未执行（批提前结束）";
    ledger.set(c.toolCallId, {
      type: "tool_result",
      toolCallId: c.toolCallId,
      content: JSON.stringify({ status: "SKIPPED", reason, sideEffectState: "NOT_STARTED" }),
      isError: true,
    });
  }
}

/**
 * 事实补齐：为「声明了 requiredForSuccess 却没走到 Verification」的 call
 * 合成一条 FAILED 的 VerificationResult。
 *
 * 触发它的全部路径（都在上面的循环里 continue / break 掉了）：
 *   · schema 校验不过        —— 目标状态确定没达成
 *   · Policy DENY            —— 同上
 *   · 用户拒绝审批            —— 同上
 *   · 脱敏失败               —— 工具跑了但结果不可用，目标状态不可确认
 *   · 批内策略跳过 / cancel   —— 压根没启动
 *
 * 【定】这些都是「必需操作没有完成」这一事实的不同成因，不是「无事发生」。
 * detail 直接引用已合成的 result 正文 —— 模型看到什么，事实表里就记什么，
 * 两边不会讲两套故事。
 */
function recordUnmetRequired(
  calls: ToolCallRequest[],
  deps: BatchDeps,
  ledger: Map<string, ModelContent>,
  verifiedCallIds: Set<string>,
  actionIdByCall: Map<string, ActionId>,
  verifications: VerificationResult[],
  /**
   * 每个 call「为什么没完成」的事实记录（决 2）。
   *
   * 【定】它在**事情发生的那一刻**被写下，不是事后从 result 正文里猜的。
   * 猜的话就得解析文案，而文案会变 —— 那种判据在改一句提示语的时候
   * 会静默失效，且没有任何东西会告诉你。
   */
  causeByCall: Map<string, UnmetCause>,
  deliveryObligations: ReadonlyMap<string, "ACTION" | "FILE">,
): void {
  for (const c of calls) {
    if (verifiedCallIds.has(c.toolCallId)) continue;
    const def = deps.registry.get(c.name)?.definition;
    // 工具不存在时无从知道它必不必需 —— 模型调了一个不存在的工具，
    // 那是 result 里的 TOOL_NOT_FOUND 要告诉它的事，不是完成判定的事。
    // 可选声明也构成这一次调用的核验义务。被拒绝时处理器没有机会产生缺失交付信号。
    const obligation = deliveryObligations.get(c.toolCallId);
    if (!def || obligation === "FILE" || (!def.verification.requiredForSuccess && obligation !== "ACTION")) continue;

    const settled = ledger.get(c.toolCallId);
    const settledText = settled?.type === "tool_result" ? settled.content : "无结算记录";
    verifications.push({
      id: `ver_unmet_${c.toolCallId}`,
      obligationKey: causeByCall.get(c.toolCallId) === "CANCELLED" ? obligationKey(def, c.input) : undefined,
      actionId: actionIdByCall.get(c.toolCallId)!,
      mode: def.verification.mode,
      required: true,
      status: "FAILED",
      detail: `必需操作 ${c.name} 未完成，未能进入验证：${settledText}`,
      at: deps.now(),
      ...(causeByCall.has(c.toolCallId) ? { unmetCause: causeByCall.get(c.toolCallId)! } : {}),
    });
  }
}

/** 将端口异常转成可配对的错误。外部异常原文不得进入模型或诊断事件。 */
type Guarded<T> = { ok: true; value: T } | { ok: false; error: RuntimeErrorRecord };

async function guard<T>(
  fn: () => T | Promise<T>,
  template: {
    code: string;
    source: RuntimeErrorRecord["source"];
    /**
     * 【定】按调用点分情况，不得一律写 UNKNOWN。
     *
     * UNKNOWN 的语义是「副作用发没发生我们不知道」，它会触发 RecoveryItem、
     * 阻断自动重试、在 resume 时把 Run 停在 RECOVERY_REQUIRED。
     * 对工具尚未执行的解析阶段写 UNKNOWN，
     * 等于凭空造出一个需要人工确认的未知状态 —— 谎报的方向恰好是最贵的那边。
     */
    sideEffectState: RuntimeErrorRecord["sideEffectState"];
    what: string;
  },
): Promise<Guarded<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch {
    return {
      ok: false,
      error: makeError({
        code: template.code,
        source: template.source,
        category: "INTERNAL",
        // Port 实现自己抛异常属于配置或代码问题，重试同样的输入不会变好。
        retryability: "AFTER_USER_ACTION",
        sideEffectState: template.sideEffectState,
        safeMessage: `${template.what}抛出异常，未采用外部错误原文。`,
      }),
    };
  }
}

/**
 * 工具有没有在结果里自报「没人应答」。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】Runtime **不认识任何具体工具**，所以这里不能写
 * `if (toolName === "ask_user")` —— 那与 `waitsForHumanInteraction`
 * 做成声明而不是工具名判定是同一条边界（见 `types/tool.ts` 那段）。
 *
 * 认的是一个**约定好的字段名**：任何「等人」的工具想表达「问了但没人答」，
 * 就在结果 JSON 里写 `"status": "NO_ANSWER"`。将来第二个这类工具
 * 不用改 Runtime 一行。
 *
 * 解析失败 → 返回 false（即按「应答了」记）。方向的理由：
 * 这个字段只用于审计，不参与任何控制流；把一个解析不了的结果记成
 * 「没应答」会凭空造出一堆假的无人应答事件，比漏记更误导。
 * ══════════════════════════════════════════════════════════════════════
 */
function declaresNoAnswer(output: string): boolean {
  if (!output.includes("NO_ANSWER")) return false;
  try {
    return (JSON.parse(output) as { status?: unknown }).status === "NO_ANSWER";
  } catch {
    return false;
  }
}

/**
 * 取工具报的错；工具违约（`ok: false` 却没带 `error`）时**合成一条**。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 这里原本是 `outcome.error!` —— 一个非空断言掩着一个真洞。
 *
 * `ToolExecutionOutcome.error` 在类型上是**可选**的，所以任何一个工具
 * 返回 `ok: false` 而忘了带 error，这一行就抛 `TypeError: Cannot read
 * properties of undefined (reading 'code')`，**整个 Run 当场崩掉**。
 *
 * 而 `tools/` 这一层的全部意义就是让工具包能被独立地写、独立地接进来 ——
 * 一个第三方工具包的疏忽不该让 Harness 崩溃，它该得到一条说得清楚的
 * tool_result。2026-08-30 阶段 3.5 期间用故障注入撞出来的（改 `ask_user`
 * 的 NO_ANSWER 分支返回 ok:false 时，堆栈直接停在这一行）。
 *
 * 【定】合成而不是抛，理由是**不变量 8**：抛异常会让这一批在 `settle()`
 * 之前中断，配对补齐只能靠 `finally` 里的 `finalize()` 兜 —— 那是最后一道网，
 * 不该被一个可预见的契约违反常态性地触发。
 *
 * 合成的错误里点名「工具违约」，不伪装成一次普通的工具失败：
 * 排查的人要能一眼看出问题在工具的返回值上，而不是在它做的那件事上。
 * ══════════════════════════════════════════════════════════════════════
 */
function errorOf(outcome: ToolExecutionOutcome, toolName: string): RuntimeErrorRecord {
  if (outcome.error) return outcome.error;
  return makeError({
    code: "TOOL_CONTRACT_NO_ERROR",
    source: "TOOL_HANDLER",
    category: "INTERNAL",
    // 同样的输入再来一次还是同样的违约 —— 让模型改输入没有意义。
    retryability: "NEVER",
    // 【定】沿用工具自己报的副作用状态。工具说不清错误，不代表它说不清
    // 有没有写下去 —— 把这里硬编成 NO_EFFECT 会凭空抹掉一条恢复线索。
    sideEffectState: outcome.sideEffectState,
    safeMessage:
      `工具 ${toolName} 报告失败（ok: false）却没有附带 error —— 这是工具的契约违反。` +
      `Harness 合成了这条记录以保住批内配对（不变量 8）。请检查该工具的实现。`,
  });
}

function redactOutput(deps: BatchDeps, def: ToolDefinition, outcome: ToolExecutionOutcome): Guarded<string> {
  try {
    const red = deps.redaction.redact(outcome.output, effectiveRedaction(def));
    if (red.ok) return { ok: true, value: red.text };
  } catch {
    // 原始异常可能包含工具正文，统一返回最小诊断。
  }
  return { ok: false, error: makeError({
    code: "REDACTION_FAILED", source: "TOOL_HANDLER", category: "REDACTION", retryability: "NEVER",
    sideEffectState: outcome.sideEffectState, safeMessage: "脱敏失败，拒绝把原始输出写入任何持久化位置",
  }) };
}

function safeDetail(deps: BatchDeps, def: ToolDefinition, detail: string): string {
  return redactText(deps, def, detail) ?? "诊断信息脱敏失败，已省略。";
}

function redactText(deps: BatchDeps, def: ToolDefinition, detail: string): string | undefined {
  const profile = effectiveRedaction(def);
  try {
    const red = deps.redaction.redact(detail, profile.profile === "NONE" ? { profile: "STANDARD" } : profile);
    if (red.ok) return red.text;
  } catch {
    // 脱敏器自己的异常也不能作为诊断原文返回。
  }
  return undefined;
}

function ev<T extends RunEvent["type"]>(
  deps: Pick<BatchDeps, "runId" | "now">,
  type: T,
  payload: Extract<RunEvent, { type: T }>["payload"],
): RunEvent {
  return {
    runId: deps.runId,
    sequence: 0,
    occurredAt: deps.now(),
    type,
    payload,
  } as RunEvent;
}

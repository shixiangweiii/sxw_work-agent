/**
 * RunEvent（V05 §19）。
 *
 * Event 不是独立的持久化轨道。它从 generator yield 给消费方，
 * 由 Trace 侧自行落盘用于诊断，恢复不读它。
 *
 * LoopContinued / LoopTerminated 携带具名 reason —— 这是循环纪律第 2 条在可观测侧的落点：
 * Trace 里能直接读出走了哪条恢复路径，不必去比对消息内容。
 */

import type {
  ActionBatchId,
  ActionId,
  ContextFrameId,
  ModelInvocationId,
  RunId,
  Timestamp,
} from "./ids.js";
import type { Continue, Terminal } from "./loop.js";
import type { CompactionCompletion, CompactionEvaluation, ContextComposition, ContextFrame, TokenCount } from "./context.js";
import type { AppliedBudgetDecision, BudgetCheckpoint } from "../budget/policy.js";
import type { ExecutionPrivilege, ModelUsage, ReadScope, RunOutcome } from "./run.js";
import type { RuntimeErrorRecord } from "./error.js";
import type { ApprovalDecidedBy, DataMovementDescriptor } from "./tool.js";
import type { ResourceKind, ResourceRedactionDisposition } from "./resource.js";

/** toolName 与 inputDigest 描述最后一个批次，cycleLength 是整个重复周期的批次数。 */
export interface ProgressSignal {
  /** 连续无有效工作回执，未必构成相同的工具周期。 */
  idle?: true;
  toolName: string;
  inputDigest: string;
  cycleLength: number;
  repeats: number;
}

export type RunEvent =
  /**
   * `executionPrivilege` 是 ADR-0012 收口补的（二次评审 P2-5）。
   *
   * 【定】它必须上**事件流**，而不是只躺在 SQLite 的 RunSpec 里。
   * 少了它，拿到一份 trace JSONL 的人回答不了「这个 Run 当时有没有沙箱」——
   * 而那正是本仓反复在修的形态：`dataMovement` 与 `replacedBytes` 两次，
   * 都是「撑着结论的依据从未离开产生它的函数」。
   * 更糟的是它有一个**看起来对**的替代品：界面上的"当前服务档位"，
   * 而那个值在重启换档之后与历史 Run 无关。
   */
  | Ev<"RunStarted",
      { task: string; endpointId: string; modelId: string; executionPrivilege: ExecutionPrivilege; readScope: ReadScope }>
  | Ev<"TurnStarted", { turn: number }>
  | Ev<"LoopContinued", { transition: Continue }>
  | Ev<"LoopTerminated", { terminal: Terminal; outcome: RunOutcome }>
  | Ev<"BudgetCheckpointSaved", BudgetCheckpoint>
  | Ev<"BudgetExtensionRequested", BudgetCheckpoint>
  | Ev<"BudgetExtensionGranted", AppliedBudgetDecision>
  | Ev<"BudgetExtensionDeclined", AppliedBudgetDecision>
  | Ev<"BudgetModeChanged", AppliedBudgetDecision>
  | Ev<"BudgetExecutionResumed", { checkpointId: string; revision: number }>
  /**
   * `trust` 是阶段 3 收口批补的。
   *
   * 【定】`hasExternalUntrusted` 为真时，Trace 上必须留得下这条事实。
   * 在此之前它只从 `compile.ts` 流到 `executeBatch` 的一个入参，
   * **从未进过任何事件** —— 也就是说「这一轮上下文里有外部不可信内容」
   * 这件事在盘上完全查不到，而 `fetch_url` 之后它是审计外泄链路的起点。
   */
  | Ev<"ContextFrameCompiled",
      {
        frameId: ContextFrameId;
        invocationId: ModelInvocationId;
        items: number;
        totalTokens: number;
        turn: number;
        source: TokenCount["source"];
        accuracy: TokenCount["accuracy"];
        baseTokens: number;
        fallbackReason?: TokenCount["fallbackReason"];
        softLimit: number;
        hardLimit: number;
        targetTokens: number;
        reservedOutputTokens: number;
        composition: ContextComposition;
        fixedOverheadTokens: number;
        compacted: boolean;
        history?: ContextFrame["history"];
        memoryDigests?: ContextFrame["memoryDigests"];
        skills?: ContextFrame["skills"];
        trust: { hasExternalUntrusted: boolean; untrustedItems: number };
      }>
  | Ev<"ContextCompactionEvaluated", CompactionEvaluation>
  | Ev<"ContextCompactionCompleted", CompactionCompletion>
  | Ev<"ContextPressure", {
      noticeCount?: TokenCount;
      turn: number;
      progress?: string;
      reason: "APPROACHING" | "STALLED" | "ESCALATED" | "PROGRESS";
      used: number;
      soft: number;
      limit: number;
      notifiedModel: boolean;
    }>
  | Ev<"ContextCompacted",
      {
        freedTokens: number;
        reason: string;
        removedMessageCount: number;
        removedToolResultCount: number;
        recoveryIndexRef?: string;
      }>
  | Ev<"ModelStreamDelta", { text: string }>
  | Ev<"ModelInvocationCompleted",
      {
        invocationId: ModelInvocationId;
        toolCallCount: number;
        usage: ModelUsage;
        stopReason: string;
        durationMs: number;
      }>
  | Ev<"ActionBatchPlanned", { batchId: ActionBatchId; callCount: number; mode: string }>
  /**
   * 【定】`riskFacts` / `dataMovement` 必须在这里，不能只活在 Resolver 的返回值里。
   *
   * `policy.ts` 把「URL scope 产出 riskFact ＋ dataMovement，让外发在 **Trace 上
   * 可审计**」列为「越界读放行」的三条护栏之一。护栏 ①②（读黑名单、私网拒绝）
   * 都在工具里真的拦着，而 ③ 此前**没有任何出口** —— 事件只带一个拼接过的
   * `effect` 字符串，「这次调用把数据发去了哪个 host、带了哪些参数名」在盘上
   * 完全查不到。一条不成立的依据支撑着一个已经生效的放开决定。
   *
   * 【定】`dataMovement.destination` 只记 host，`scope` 只记参数**名** ——
   * 记参数值会让这条审计记录自己变成第二个泄漏点（见 effect-resolver）。
   */
  | Ev<"ActionProposed",
      {
        actionId: ActionId;
        toolCallId: string;
        toolName: string;
        effect: string;
        riskFacts: string[];
        dataMovement?: DataMovementDescriptor;
      }>
  | Ev<"ActionRejected", { actionId: ActionId; stage: string; reason: string }>
  | Ev<"ApprovalRequested", { actionId: ActionId; effect: string; reason: string }>
  /**
   * `decidedBy` 是**必填**的（ADR-0012）。见 `ApprovalDecidedBy` 的说明 ——
   * 少了它，一条自动跑完的 Run 与一条被逐步审视过的 Run 事后不可区分。
   * 决策者没声明时这里落 `"UNDECLARED"`，不落 `"HUMAN"`。
   */
  | Ev<"ApprovalDecided",
      { actionId: ActionId; approved: boolean; reason?: string; decidedBy: ApprovalDecidedBy }>
  | Ev<"AttemptStarted", { actionId: ActionId; toolName: string; description?: string; timeoutMs?: number }>
  | Ev<"AttemptCompleted",
      { actionId: ActionId; status: string; sideEffectState: string; durationMs: number }>
  | Ev<"ToolProgress", { actionId: ActionId; note: string; kind?: import("../ports/index.js").ProgressKind; reportedAt: number }>
  /**
   * 人工接管的等待段（阶段 3 S10，§20）。
   *
   * 【定】它必须是**成对**的。主循环靠这一对把等待时间从 active 墙钟里
   * 夹出来（与 Approval 那一对同构）—— 只发前一条，`waitingSince` 会
   * 永远悬着，从那一刻起所有时间都被当成等待扣掉，墙钟预算形同虚设。
   */
  | Ev<"InteractionRequested", { actionId: ActionId; toolName: string; detail: string }>
  /** `answered` 说的是「人应答了没有」，**不是**「任务成功了没有」（§20.3）。 */
  | Ev<"InteractionCompleted", { actionId: ActionId; toolName: string; answered: boolean }>
  /**
   * 大结果被外置（阶段 3 S6，§11.4）。
   *
   * 【定】它必须发。外置在 transcript 上表现为「一条很短的 stub」——
   * 与「工具本来就只返回了这么点」在盘上无法区分，而两者对读 trace 的人
   * 意义完全不同：前者有几百 KB 内容躺在 ResourceStore 里等着被取回。
   */
  | Ev<"ToolResultBudgetEvaluated", {
      turn: number;
      actionId: ActionId;
      toolName: string;
      remainingTokens?: number;
      modelOutputTokens?: number;
      headroomTokens?: number;
      reservedSkillTokens?: number;
      batchLimitTokens?: number;
      singleLimitTokens?: number;
      batchUsedBeforeTokens: number;
      originalTokens: number;
      visibleTokens: number;
      externalized: boolean;
      indexed: boolean;
      reason: "INLINE" | "SINGLE_LIMIT" | "BATCH_LIMIT" | "HEADROOM";
      failure?: "TOO_LARGE" | "RESULT_WRITE" | "INDEX_WRITE" | "RESULT_AND_INDEX_WRITE";
    }>
  | Ev<"ToolResultExternalized",
      { actionId: ActionId; toolName: string; ref: string; sizeBytes: number; approxTokens: number }>
  | Ev<"ToolResourceRefsExternalized",
      {
        actionId: ActionId;
        toolName: string;
        indexRef: string;
        resourceCount: number;
        approxTokensBefore: number;
      }>
  | Ev<"ResourceStored",
      {
        actionId: ActionId;
        toolName: string;
        ref: string;
        kind: ResourceKind;
        mediaType: string;
        sizeBytes: number;
        contentHash: string;
        redactionDisposition: ResourceRedactionDisposition;
      }>
  | Ev<"ResourcePersistenceFailed",
      { actionId: ActionId; toolName: string; label: string; reason: string }>
  /** Artifact 登记（阶段 3 S8，§17）。它是第二层 Verification 的触发点。 */
  /**
   * `replacedBytes`：执行前同名文件的字节数。**不带这个字段 = 它是新建的。**
   *
   * 【定】`undefined` 与 `0` 是两件事，后者说的是「执行前那里有一个空文件」。
   * 它撑的是事后追查里最要紧的一个问题：**这个交付物是新建的，还是在一个
   * 来历不明的旧文件上改出来的？** 见 `ProducedArtifact.replacedBytes` 的实测背景。
   */
  | Ev<"ArtifactRegistered",
      {
        artifactId: string;
        logicalId: string;
        version: number;
        role: string;
        kind: string;
        sourceResourceRef?: string;
        replacedBytes?: number;
      }>
  /**
   * Artifact 级 Verification 的结果（§10.4 第二层）。
   *
   * `checksRun` 为空**不等于**通过 —— 那是「没有适用的检查器」。
   * 两者必须在事件上分得开，否则「我们验过了」这句话会被一个空集合背书。
   */
  | Ev<"ArtifactVerified",
      { artifactId: string; role: string; ok: boolean; checksRun: string[]; detail: string }>
  | Ev<"VerificationCompleted",
      { actionId: ActionId; status: string; required: boolean; detail: string }>
  | Ev<"ActionBatchSettled", { batchId: ActionBatchId; resultCount: number; callCount: number }>
  | Ev<"InterjectionAccepted", { content: string }>
  // ratio 一并带上：读 trace 的人不该再去翻 RunSpec 才知道 0.8 这个阈值从哪来。
  | Ev<"BudgetSoftLimitReached", { axis: string; used: number; limit: number; ratio: number }>
  | Ev<"BudgetHardLimitReached", {
      axis: string; used: number; limit: number;
      context?: Pick<TokenCount, "source" | "accuracy" | "baseTokens" | "fallbackReason"> & { reservedOutputTokens: number; irreducibleTokens?: number };
    }>
  | Ev<"RecoveryRequired", { recoveryCheckpointId: string; items: number }>
  | Ev<"ProgressWarning", ProgressSignal>
  | Ev<"NoProgressDetected", ProgressSignal>
  /**
   * 用户对 RECOVERY_REQUIRED 给出的显式决策（V05 §18.2 第三条分支的出口）。
   * 【定】没有这条事件，Run 不得从 RECOVERY_REQUIRED 继续 ——
   * 「交用户决定」必须真的拿到一个决定，而不是下次 resume() 自动放行。
   */
  | Ev<"RecoveryResolved", { recoveryCheckpointId: string; decision: "CONTINUE" | "ABORT"; items: number; note?: string }>
  | Ev<"RuntimeErrorOccurred", { error: RuntimeErrorRecord; invocationId?: ModelInvocationId }>
  | Ev<"ModelInvocationAuditFailed",
      {
        invocationId: ModelInvocationId;
        stage: string;
        message: string;
      }>
  /** 实际行为与端点声明不符。不得静默继续（V05 §8.6 不变量 4）。 */
  | Ev<"EndpointBehaviorDrift",
      { field: string; declared: string; observed: string; disposition: "RECORD" | "FAIL_FAST" }>
  | Ev<"ResumeStarted", { fromSequence: number; rebuiltMessages: number }>
  /**
   * 上次崩在「等人」那一刻，本次 resume 从那里接上（阶段 3 S10）。
   *
   * 【定】它必须发。少了它，「重新请求了一次接管」与「上次的接管其实
   * 已经完成了」在 Trace 上看起来一模一样 —— 而前者意味着人要再做一遍。
   */
  | Ev<"InteractionResumed", { pendingToolUses: string[] }>
  | Ev<"ResumeUnpairedToolUse",
      { toolCallId: string; toolName: string; branch: string ; hasPreFingerprint: boolean }>
  /** 工具契约已核对，但重启前的窗口、登录状态等外部事实无法从 transcript 证明。 */
  | Ev<"ResumeExternalToolsUnverifiable", { toolNames: string[] }>;

interface EvBase {
  runId: RunId;
  /**
   * 与 transcript 条目同一条单调序列（D-2）。取号点是
   * `TranscriptStorePort.nextSequence()`，两条轨道共用一个分配器。
   *
   * 事件本身**不落 transcript**，所以 transcript.sequence 上会出现空洞 ——
   * 那是正确的，空洞恰好表达「这两条消息之间发生过 N 个事件」，
   * 两条轨道因此可以全序比较。§23.2 的 Layer 2 投影游标依赖这一点。
   *
   * 这条注释在 D-2 修复之前就已经这么写了，但当时是**假的**：
   * runLoop 与 store 各有一个计数器，resume 后 runLoop 的还从 0 重计。
   */
  sequence: number;
  occurredAt: Timestamp;
}

type Ev<T extends string, P> = EvBase & { type: T; payload: P };

/**
 * ── 这里**故意没有** `RunEventType` ────────────────────────────────────
 *
 * 它曾经是 `export type RunEventType = RunEvent["type"]`，全仓**零引用** ——
 * 需要那个联合的地方（`emit()` 的泛型、投影的 switch）都直接写
 * `RunEvent["type"]`，一个别名反而多一层要去查的间接。
 *
 * 与 `STAGE1_ACTIVE_*` 那批别名同一条：别名让「这个联合叫什么」有两个答案，
 * 而两个答案迟早会分叉。真需要缩写的那天再加，那时它会有第一个引用点。
 */

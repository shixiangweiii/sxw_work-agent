/**
 * Context 类型（V05 §11）。
 *
 * 核心约束：Context Runtime 的裁剪、外置、Compact 与重排，不得破坏协议要求的
 * 结构完整性。而「哪些结构属于哪一档」的来源必须是「形状适配器 ＋ 端点能力声明」
 * 的组合，不由 Context 模块猜测（原则十一）。
 */

import type { SkillActivation, SkillUsage } from "./skill.js";
import type {
  ContextFrameId,
  ModelInvocationId,
  RunId,
  Timestamp,
} from "./ids.js";
// 纯类型循环引用（transcript.ts 反过来引本文件的 ModelContent）。
// import type 会被完全擦除，不产生运行期依赖环。
import type { ToolSnapshot } from "./tool.js";
import type { ContextMessage } from "./transcript.js";
import type { ModelImage, ResourceReference } from "./resource.js";

/**
 * 【定】只放 `compile.ts` **真的会产出**的七种。
 *
 * 此前有 15 个值，8 个零生产者 —— 其中 `USER_INTERJECTION` 还在
 * `computeIrreducible()` 里占着一行永不命中的判定（插话被 `kindOf()`
 * 归成 `USER_MESSAGE`）。一个恒假的合取项读起来像是一条保护。
 */
export type ContextItemKind =
  | "SYSTEM_INSTRUCTION"
  | "SYSTEM_NOTICE"
  | "USER_MESSAGE"
  | "ASSISTANT_MESSAGE"
  | "MODEL_REASONING"
  | "MODEL_TOOL_CALL"
  | "TOOL_RESULT";

export type ContextTrust =
  | "SYSTEM_TRUSTED"
  | "USER_PROVIDED"
  | "MODEL_GENERATED"
  | "EXTERNAL_UNTRUSTED";

/**
 * 协议角色三档（V05 §11.2）。
 *
 * PLACEHOLDER_REQUIRED 是实测逼出来的中间档：内容可替换、可摘要、可清空，
 * 但块本身不能消失。二分表达不了它。
 *
 * 档位由端点能力声明的 context.reasoningBlockRule 给出，不由 Context 模块推断。
 */
export type ContextProtocolRole =
  | "ORDINARY"
  | "PROTOCOL_GROUP_MEMBER"
  | "PLACEHOLDER_REQUIRED"
  | "REQUIRED_VERBATIM";

export interface ContextSource {
  kind: "RUN" | "TOOL" | "SYSTEM" | "USER";
}

/** 成功取得回执也可能只是在查询控制状态，或已经观察到反证。仅由本地工具设置。 */
export type GoalEvidence = "AUXILIARY" | "NEGATIVE" | "HISTORICAL";

/** 规范化的模型内容块。形状适配器负责在此与各家协议之间翻译。 */
export type ModelContent =
  | { type: "text"; text: string; retainedPlan?: true }
  | { type: "reasoning"; text: string; signature?: string }
  | { type: "tool_call"; toolCallId: string; name: string; input: unknown }
  | {
      type: "tool_result";
      toolCallId: string;
      content: string;
      isError: boolean;
      /** 由决策人事实产生，不信任工具自行声称的拒绝原因。 */
      deniedByHuman?: true;
      /** 已在解析阶段确认无需执行。恢复时没有需要追认的写入。 */
      unchanged?: true;
      /** 已请求审批但未取得决定，不能归因为策略拒绝或真人否决。 */
      approvalMissing?: true;
      /** 执行前被 Policy 拦截，没有投递给工具。只信任批结算写入的事实。 */
      policyDenied?: true;
      /** 本次调用已配对，后台工作仍未交付结果。 */
      stillWaiting?: true;
      /** 仅由 Runtime 写入，保留脱敏后的完整计划。正文可能已被批量外置成 stub。 */
      planCheckpoint?: string;
      /** 只有目标工具的成功回执能携带申请。不能从普通工具的正文中识别。 */
      goalCheckpoint?: string;
      /** 仅由已配对的笔记工具产生。保持模型来源，不从外部正文识别。 */
      notesCheckpoint?: string;
      goalEvidence?: GoalEvidence;
      /** 专用工具成功后随配对消息落库。与可被外置的普通结果分开。 */
      skillActivation?: SkillActivation;
      /** Runtime 持久化后附加；不得从 content 自由文本反解析。 */
      resourceRefs?: ResourceReference[];
    };

export interface ContextItem {
  kind: ContextItemKind;
  source: ContextSource;
  trust: ContextTrust;
  protocolRole: ContextProtocolRole;
  content?: ModelContent;
  /** 上段观察和正文会在换段时替换，不占新段的固定开销。 */
  checkpointEvidence?: true;
  estimatedTokens: number;
}

/**
 * 一次 ModelInvocation 的完整上下文。
 *
 * fixedOverheadTokens 单列的理由是实测：2 个只有一个字符串参数的工具就要 360 token，
 * 折合每工具约 180。长描述与嵌套声明还须估算整个定义的开销。
 * 阈值判断必须先扣除它，否则「还剩多少上下文可用」算错。
 */
export interface ContextFrame {
  modelParameters?: import("./run.js").ModelConfigurationSnapshot["parameters"];
  skills?: SkillUsage;
  memoryDigests?: import("./run.js").MemoryDigest[];
  /** 一次性收尾请求。协议层省略全部工具，Runtime 仍在执行前拒绝任何工具块。 */
  summaryOnly?: boolean;
  id: ContextFrameId;
  runId: RunId;
  invocationId: ModelInvocationId;
  /** 这个帧是按哪套端点规则编译的。端点声明变更后，旧帧的合法性判断不能照搬。 */
  endpointProfileVersion: string;
  /** 与执行注册表使用同一份冻结声明。计数与实际请求都从帧读取。 */
  toolSnapshots: readonly ToolSnapshot[];
  items: ContextItem[];
  fixedOverheadTokens: number;
  /** 必须同时覆盖推理与正文 —— 实测推理可以吃光整个输出预算且接口返回成功。 */
  reservedOutputTokens: number;
  trustSummary: TrustSummary;
  /** 与历史块同时生成，仅记录出处，便于核对重启和压缩后的帧，Trace 不复制历史正文。 */
  history?: { runIds: string[]; omitted: number; truncatedRuns: number };
  /**
   * 本帧真的会装进请求的图像，按 ref 索引（ADR-0013）。
   *
   * 【定】不在这里的 image ref 只以文字形式出现（tool_result 里的 ResourceRefs）。
   * 「哪些图还活着」由 Context 编译按 `liveImageLimit` / `liveImagePruneStep`
   * 决定，形状适配器只负责把这里有的图按端点声明放进请求 —— 适配器不做取舍。
   */
  liveImages: Record<string, ModelImage>;
}

export interface TrustSummary {
  hasExternalUntrusted: boolean;
  counts: Record<ContextTrust, number>;
}

export interface ContextBudgetPolicy {
  reservedOutputTokens: number;
  softInputLimitTokens: number;
  hardInputLimitTokens: number;
  compactTargetTokens: number;
  inlineToolResultLimitTokens: number;
  /** 同一 ActionBatch 中允许 inline 的工具结果累计预算。 */
  inlineToolResultsPerBatchLimitTokens: number;
  /**
   * 至少保留多少张最近的图像真的装进请求（ADR-0013）。更早的只留文字引用。
   *
   * 【定】默认 3。依据是 Anthropic 的 computer use 实践（保留最近 3 张全分辨率截图）
   * 与 Spike 1 的计费实测：1792×1120 一张在百炼约 1962 token、DeepSeek 约 962 token，
   * 全部保留的话 40 步的 GUI 任务光截图就是 4–8 万 token，且越往后每步越慢。
   */
  liveImageLimit: number;
  /**
   * 旧图**成批**移出的步长（ADR-0013）。
   *
   * 【定】不逐张移出。前缀缓存是严格前缀匹配（STRICT_PREFIX）—— 每来一张新图就
   * 把最老的一张换成文字，等于每一轮都改写历史中段，缓存每轮失效。
   * 成批移出让活跃图数在 [limit, limit + step - 1] 之间摆动，
   * 历史只在跨过步长时改写一次。
   */
  liveImagePruneStep: number;
}

export interface CompactionRecord {
  reason: string;
  freedTokens: number;
  at: Timestamp;
  removedMessageCount?: number;
  removedToolResultCount?: number;
  recoveryIndexRef?: string;
}

export interface TokenCount {
  tokens: number;
  /** 只记录分类，不写入错误原文、地址或请求。 */
  fallbackReason?: "REMOTE_ERROR" | "INVALID_COUNT" | "UNAVAILABLE";
  source: "REMOTE" | "REMOTE_WITH_ESTIMATES" | "LOCAL";
  baseTokens: number;
  /** EXACT 来自端点的 count_tokens；ESTIMATED 是本地估算。 */
  accuracy: "EXACT" | "ESTIMATED";
}

/** 内容分类为本地估算，不能与供应商整帧读数混用。 */
export interface ContextComposition {
  system: number;
  notices: number;
  user: number;
  assistant: number;
  reasoning: number;
  toolCalls: number;
  toolResults: number;
  images: number;
  toolDefinitions: number;
}

export type CompactionSkipReason =
  | "INVALID_PAIRING" | "NO_TOOL_HISTORY" | "TOO_FEW_TURNS" | "RECENT_IMAGE"
  | "PROTECTED_HISTORY" | "NOTHING_REMOVABLE" | "BACKOFF" | "INVALID_PROTOCOL";

export interface CompactionEvaluation extends Omit<TokenCount, "tokens"> {
  turn: number;
  inputTokens: number;
  softLimit: number;
  hardLimit: number;
  targetTokens: number;
  strategy: "CHECKPOINT" | "COMPACT";
  eligible: boolean;
  reason: "SOFT_LIMIT_EXCEEDED" | "HARD_LIMIT_EXCEEDED" | "PROVIDER_INPUT_LIMIT" | CompactionSkipReason;
  consecutiveNoGain: number;
  composition: ContextComposition;
}

export interface CompactionCompletion {
  turn: number;
  strategy: CompactionEvaluation["strategy"];
  beforeTokens: number;
  afterTokens: number;
  candidateCount?: TokenCount;
  candidateCounts?: TokenCount[];
  retryAfterTurn?: number;
  freedTokens: number;
  removedMessages: number;
  removedToolResults: number;
  recoveryIndexCreated: boolean;
  durationMs: number;
  status: "APPLIED" | "SKIPPED" | "NO_GAIN" | "FAILED";
  reason: CompactionSkipReason | "REDUCED" | "NOT_SMALLER" | "OVER_HARD_LIMIT" |
    "MATERIALIZATION_FAILED" | "BOUNDARY_WRITE_FAILED";
  consecutiveNoGain: number;
  escalated: boolean;
  targetReached: boolean;
}

export interface ContextFrameOutcome {
  /** 可选运行状态在成帧、测量和协议检查通过后才写历史。 */
  decisionNotice?: ContextMessage;
  compaction?: { evaluated: CompactionEvaluation; completed: CompactionCompletion };
  /** 若加入提醒后超限，则仅记录这笔候选计数，不改变原帧。 */
  noticeCount?: TokenCount;
  /** 本次实际输入上限，含端点总窗口对重试输出预留的约束。 */
  inputLimit?: number;
  pressure?: {
    reason: "APPROACHING" | "STALLED" | "ESCALATED" | "PROGRESS";
    notice?: ContextMessage;
  };
  /** 距下次计划压缩的空间，作为批内回执额度的额外依据。 */
  untilRotation?: number;
  /** 判定输入上限的同一笔计数，包括计数来源和底数。 */
  count: TokenCount;
  status:
    | "READY"
    | "COMPACTED_READY"
    | "COMPACTION_INSUFFICIENT"
    | "PROTOCOL_INVALID"
    | "CONTEXT_MATERIALIZATION_FAILED";
  frame?: ContextFrame;
  /** 仅超硬限时对保留项做辅助估算，不作超限判定。 */
  irreducibleTokens?: number;
  compactionApplied: CompactionRecord[];
  protocolError?: string;
  /**
   * 压缩后的 messages（R-6）。仅在真的压缩了时出现。
   *
   * 【定】调用方必须把它写回 `state.messages`，否则下一轮又从原始历史追加，
   * 压缩只作用于这一帧的局部变量 —— 那正是 R-6 修复前的行为：
   * 「压了，但下一轮又胖回去」，而 ContextCompacted 事件照常发出，
   * 从事件流上看压缩是生效的。
   */
  compactedMessages?: ContextMessage[];
  /** COMPACT_BOUNDARY 条目要带的摘要；随 compactedMessages 一起出现。 */
  compactSummary?: ContextMessage;
  /** 与摘要一起原子写进 boundary snapshot 的保留消息。 */
  compactKept?: ContextMessage[];
  /** 只供提交失败时回收本轮新建引用。不得清理从旧索引继承的资源。 */
  stagedCompactionRefs?: string[];
}

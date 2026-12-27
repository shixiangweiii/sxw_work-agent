/**
 * Anthropic Messages 形状适配器（V05 §8.6、§8.7）。
 *
 * D-07 的代码形态：每个方法的左边来自形状，右边来自端点能力声明。
 *
 *   buildRequest      形状提供请求结构      端点提供常量
 *   validateFrame     形状提供协议规则      端点提供校验强度
 *   protocolRoleOf    形状提供载体          端点提供约束档位
 *   countTokens       形状提供端点路径      端点提供精度
 *   classifyError     —                    端点提供判别式
 *
 * （这张表此前还有一行 `isBlockClosed`。它删了 —— 那条规则的活实现在
 *  `client.ts` 的 `assemble()` 里，见本文件末尾那段说明。）
 *
 * 【定】本文件不得出现任何具体端点的名字或行为常量。
 * 「百炼会不会校验配对」不是这里的知识，是 profile 的数据。
 */

import type {
  ContextFrame,
  ContextItem,
  EndpointCapabilityProfile,
  FrameValidation,
  ModelProtocolPort,
  ModelRequest,
  RuntimeErrorRecord,
  TokenCount,
} from "@workagent/harness-runtime";
import { isThinkingEffort, makeError, renderToolResultForModel } from "@workagent/harness-runtime";
import { readAnthropicErrorFacts, type AnthropicErrorFacts } from "./error-facts.js";

export interface AnthropicProtocolDeps {
  profile: EndpointCapabilityProfile;
  /** 端点的 count_tokens 调用。没有该能力时传 undefined。 */
  countTokensFn?: (body: unknown, signal?: AbortSignal) => Promise<number | undefined>;
}

export function createAnthropicProtocol(deps: AnthropicProtocolDeps): ModelProtocolPort {
  return new AnthropicMessagesProtocol(deps);
}

/** 只接受输入侧的明确拒绝。长度可能指工具名、输出上限或整个 HTTP 请求体。 */
function inputTooLong(facts: AnthropicErrorFacts): boolean {
  const body = facts.errorBody;
  const detail = body && typeof body === "object" && "error" in body ? body.error : body;
  const message = (detail && typeof detail === "object" && "message" in detail && typeof detail.message === "string"
    ? detail.message : facts.message).trim().replace(/^(?:400|413)\s+/, "");
  if (/\b(?:bytes?|characters?)\b/i.test(message) && !/\btokens?\b/i.test(message)) return false;
  return /^(?:context_length_exceeded|prompt_too_long|input_too_long)\b/i.test(message) ||
    /^(?:the )?(?:provided )?(?:prompt|context|input)(?: length)? (?:is )?too long\b/i.test(message) ||
    /\b(?:prompt|input)(?: length| tokens?)? exceeds? (?:the )?(?:model's )?(?:maximum |max )?(?:context (?:window|length)|input token limit)\b/i.test(message) ||
    /^(?:输入|提示词|上下文)(?:长度)?(?:过长|超出(?:模型)?上下文窗口|超过(?:模型)?上下文限制)/.test(message) ||
    /\bmaximum context length is [\d,]+ tokens?\b.*\b(?:requested|resulted in) [\d,]+ tokens?\b/i.test(message);
}

class AnthropicMessagesProtocol implements ModelProtocolPort {
  readonly profile: EndpointCapabilityProfile;

  // 每次编译都会新建帧。只复用同一帧已计数的请求，放弃的候选随帧回收。
  private readonly counted = new WeakMap<ContextFrame, ModelRequest>();

  constructor(private readonly deps: AnthropicProtocolDeps) {
    this.profile = deps.profile;
  }

  // ───────────────────────────────────────────────────── buildRequest

  buildRequest(frame: ContextFrame): ModelRequest {
    const request = this.counted.get(frame);
    if (request) {
      this.counted.delete(frame);
      return request;
    }
    return this.encode(frame);
  }

  private encode(frame: ContextFrame): ModelRequest {
    // ADR-0013：只有端点声明了 vision 时，帧上的活跃图像才会被装进请求。
    // （attachLiveImages 在没有 vision 时一张都不装，这里再判一次是两道独立的门。）
    const images = this.profile.vision ? frame.liveImages : {};
    const messages = toAnthropicMessages(frame.items, images);

    // 计数、实际请求和重启恢复必须使用同一个系统提示。它已在冻结快照编成的帧上。
    const system = frame.items.find((item) => item.kind === "SYSTEM_INSTRUCTION")?.content;
    if (system?.type !== "text") throw new Error("上下文帧缺少系统提示");
    // 工具和系统提示构成稳定前缀。本次消息的末块是下一轮可复用的第二个断点。
    const wantsBreakpoint = this.profile.context.supportsExplicitCacheBreakpoints === true;

    if (wantsBreakpoint && messages.length > 0) {
      const lastMsg = messages[messages.length - 1]!;
      const lastBlock = lastMsg.content[lastMsg.content.length - 1];
      if (lastBlock && typeof lastBlock === "object") {
        (lastBlock as Record<string, unknown>)["cache_control"] = { type: "ephemeral" };
      }
    }

    const body: Record<string, unknown> = {
      model: this.profile.modelId,
      max_tokens: frame.reservedOutputTokens,
      // 打了断点就得用 block 形式的 system —— 字符串形式挂不上 cache_control。
      system: wantsBreakpoint
        ? [
            {
              type: "text",
              text: system.text,
              cache_control: { type: "ephemeral" },
            },
          ]
        : system.text,
      messages,
      stream: true,
    };

    // 仅映射明确支持的参数，不能把整份参数表展开覆盖 tools / messages。
    const effort = frame.modelParameters?.thinkingEffort;
    if (effort !== undefined) {
      if (!this.profile.protocol.supportsThinkingEffort || !isThinkingEffort(effort)) {
        throw new Error("当前能力声明与冻结的思考档位不匹配");
      }
      body.thinking = { type: effort === "off" ? "disabled" : "enabled" };
      if (effort !== "off") body.output_config = { effort };
    }

    // 仅总结的授权只覆盖一次文字答复。计数请求同样不能声明工具。
    if (!frame.summaryOnly && frame.toolSnapshots.length > 0) {
      body["tools"] = frame.toolSnapshots.map((t) => ({
        name: t.definition.name,
        description: t.definition.description,
        input_schema: t.definition.inputSchema,
      }));
    }

    // 端点声明说这个开关有效时才发。无效时发它没有坏处但也没有意义 ——
    // 实测四端点全部静默接受，三个不生效，没有一个会告诉你「我不支持」。
    // 串行由 Runtime 自持保证（D-01），这里只是可有可无的加成。
    if (body.tools && this.profile.protocol.honorsDisableParallelToolCalls) {
      body["tool_choice"] = { type: "auto", disable_parallel_tool_use: true };
    }

    return { body, modelId: this.profile.modelId };
  }

  // ───────────────────────────────────────────────────── countTokens

  async countTokens(frame: ContextFrame, signal?: AbortSignal): Promise<TokenCount> {
    signal?.throwIfAborted();
    const local = (fallbackReason: NonNullable<TokenCount["fallbackReason"]>): TokenCount => {
      const baseTokens = this.profile.tokens.perRequestBaseTokens;
      return {
        tokens: estimateTokens(frame) + baseTokens, accuracy: "ESTIMATED", source: "LOCAL", baseTokens,
        fallbackReason,
      };
    };
    if (!this.profile.tokens.hasCountTokensEndpoint || !this.deps.countTokensFn) {
      return local("UNAVAILABLE");
    }

    const request = this.encode(frame);
    this.counted.set(frame, request);
    const body = request.body as Record<string, unknown>;
    // 只捕获计数调用的异常。构造请求失败必须向上报告，不能伪装成本地估算成功。
    const { stream: _s, max_tokens: _m, ...countable } = body;
    let tokens: number | undefined;
    try {
      tokens = await this.deps.countTokensFn(countable, signal);
    } catch {
      signal?.throwIfAborted();
      // SDK 异常或原始响应可能含密钥与请求正文，诊断只保留固定枚举。
      return local("REMOTE_ERROR");
    }
    signal?.throwIfAborted();
    // 实际帧一定包含指令。零值、负数或无效值都不能作为硬限判断依据。
    if (tokens === undefined || !Number.isSafeInteger(tokens) || tokens <= 0) {
      return local("INVALID_COUNT");
    }

    // 仅补端点声明明确漏计的内容。模板底数已在远端返回值中。
    const reasoning = this.profile.tokens.countTokensExcludesReasoning ? estimateReasoningTokens(frame) : 0;
    const images = this.profile.vision && !this.profile.vision.countTokensIncludesImages
      ? liveImageTokens(frame) : 0;
    return {
      tokens: tokens + reasoning + images,
      source: reasoning || images ? "REMOTE_WITH_ESTIMATES" : "REMOTE",
      baseTokens: 0,
      accuracy: this.profile.tokens.countTokensAccuracy === "EXACT" && reasoning === 0 && images === 0
        ? "EXACT" : "ESTIMATED",
    };
  }

  // ──────────────────────────────────────────────────── validateFrame

  /**
   * 【定】不管端点校验强度如何，Runtime 一律自己校验。
   *
   * 端点声明只影响「违规会不会被外部发现」，不影响「Runtime 要不要自己保证」。
   * 部分端点 validatesToolResultPairing = false，缺 result 会被 200 放行，
   * 模型于是看到一个失真的世界，而且没有任何东西会告诉你。
   */
  validateFrame(frame: ContextFrame): FrameValidation {
    const violations: string[] = [];

    const calls = new Map<string, string>();
    const results = new Set<string>();
    // 工具回执必须在紧邻的 user 消息开头成批出现，不能跨过正文或下一次 assistant。
    let pending = 0;
    let lastRole: "assistant" | "user" | undefined;
    for (const item of frame.items) {
      const c = item.content;
      if (!c) continue;
      const role = roleOf(item);
      if (pending && c.type !== "tool_result" && (role === "user" || lastRole === "user")) {
        violations.push("尚有未配对的工具调用，不能插入正文或进入下一轮");
      }
      lastRole = role;
      if (c.type === "tool_call") {
        if (calls.has(c.toolCallId)) violations.push("tool_call_id " + c.toolCallId + " 重复");
        calls.set(c.toolCallId, c.name);
        pending++;
      }
      if (c.type === "tool_result") {
        if (results.has(c.toolCallId)) {
          violations.push(`tool_call_id ${c.toolCallId} 有多于一个 result（不变量 8）`);
        }
        if (!calls.has(c.toolCallId)) violations.push("tool_result " + c.toolCallId + " 没有在先的 tool_call");
        else if (!results.has(c.toolCallId)) pending--;
        results.add(c.toolCallId);
      }
    }

    for (const [id, name] of calls) {
      if (!results.has(id)) {
        violations.push(`tool_call ${id}（${name}）没有 result（不变量 8）`);
      }
    }
    // 端点要求推理块必须存在时，检查每个含 tool_call 的 assistant 回合是否带了块。
    // 明确关闭思考的 Run 没有推理块可回传。工具配对仍照常检查，其他档位继续原样回传。
    const thinkingDisabled = this.profile.protocol.supportsThinkingEffort && frame.modelParameters?.thinkingEffort === "off";
    if (!thinkingDisabled && this.profile.context.reasoningBlockRule !== "DROPPABLE") {
      const assistantTurns = groupAssistantTurns(frame.items);
      for (const turn of assistantTurns) {
        const hasToolCall = turn.some((i) => i.content?.type === "tool_call");
        const hasReasoning = turn.some((i) => i.content?.type === "reasoning");
        if (hasToolCall && !hasReasoning) {
          violations.push(
            `assistant 回合含 tool_call 但缺推理块。当前端点 reasoningBlockRule=` +
              `${this.profile.context.reasoningBlockRule}，块本身不得消失。`,
          );
        }
      }
    }

    return { ok: violations.length === 0, violations };
  }

  // ─────────────────────────────────────────────────── protocolRoleOf

  /**
   * 档位由端点能力声明给出，不由 Context 模块推断（V05 §11.2）。
   *
   * 这一行是整个 §8.6 是否落地的判据：换一个 reasoningBlockRule 不同的 profile，
   * Context 层的行为必须改变，而主循环代码一个字不动。
   */
  protocolRoleOf(item: ContextItem): ContextItem["protocolRole"] {
    const c = item.content;
    if (!c) return "ORDINARY";

    if (c.type === "tool_call" || c.type === "tool_result") {
      return "PROTOCOL_GROUP_MEMBER";
    }

    if (c.type === "reasoning") {
      switch (this.profile.context.reasoningBlockRule) {
        case "DROPPABLE":
          return "ORDINARY";
        case "PLACEHOLDER_REQUIRED":
          return "PLACEHOLDER_REQUIRED";
        case "VERBATIM_REQUIRED":
          return "REQUIRED_VERBATIM";
      }
    }

    return "ORDINARY";
  }

  // ─────────────────────────────────────────────────── classifyError

  /**
   * 优先使用 SDK 结构化事实，HTTP 文案匹配受端点声明约束。
   */
  classifyError(err: unknown): RuntimeErrorRecord {
    const facts = readAnthropicErrorFacts(err);
    const status = facts.status;
    const message = facts.message || "unknown";
    const discriminators = this.profile.errors?.discriminators ?? ["HTTP_STATUS", "MESSAGE_MATCH"];

    /**
     * 没有 status 的错误 = SDK 侧，分两类，**默认方向很关键**。
     *
     * ── 原来的写法错在哪（N-4，二次评审 2026-08-27）──────────────────────
     *
     * 原判据是「没有 status 且消息不含 fetch|network|socket|ECONN|timeout
     * → SDK 发请求前拒绝 / NEVER」。而 Anthropic SDK 的连接错误消息是
     * **`"Connection error."`**（`APIConnectionError`，SDK 源码 core/error.js:76），
     * 上述关键词一个都不含（"connection" 不含子串 "econn"）。
     * 于是一次断网被判成「永不重试」，`run-loop` 直接 `MODEL_ERROR` 收尾。
     *
     * 更要命的是它和 `client.ts` 的 `maxRetries: 0` 互相拆台：那行注释写着
     * 「重试由 Runtime 按 retryability 决定，不交给 SDK 盲重」—— SDK 让出了
     * 自己的重试，而 Runtime 这边判 NEVER。两端都以为对方在管。
     *
     * ── 现在的形状 ────────────────────────────────────────────────────
     *
     * 判别式用**构造器名**而不是消息文案。类名是 SDK 的导出符号，改动会破坏
     * 使用方，比一句提示语稳定得多 —— ADR-0001 记过同一条教训：
     * 「解析文案的判据会在改一句提示语时静默失效」。
     * 消息关键词只作为兜底，覆盖非 SDK 抛出的裸 fetch / Node 错误。
     *
     * 【端点】这段不读端点声明：SDK 是形状层的东西，四个端点共用同一份 SDK。
     */
    if (status === undefined) {
      const ctor = facts.constructorName;

      // 已有服务端响应时优先按结构化错误分类，不能把流内的 aborted 文案误当作本地取消。
      if (facts.providerResponded) return classifyStreamProviderError(facts, this.profile.endpointId);

      // 我们自己 abort 的。不是故障，更不是「SDK 拒绝」——取消由主循环的
      // interrupt 路径处置，这里只保证它不会被误判成永久失败。
      if (ctor === "APIUserAbortError" || /aborted/i.test(message)) {
        return makeError({
          code: "MODEL_ABORTED",
          source: "MODEL_SDK",
          category: "CANCELLED",
          retryability: "NEVER",
          sideEffectState: "NO_EFFECT",
          safeMessage: "模型调用被取消",
          endpointId: this.profile.endpointId,
        });
      }

      const isTimeout = ctor === "APIConnectionTimeoutError" || /timed?\s?out|ETIMEDOUT/i.test(message);
      const isNetwork =
        isTimeout ||
        ctor === "APIConnectionError" ||
        /fetch|network|socket|ECONN|EAI_AGAIN|ENOTFOUND|EPIPE|connection/i.test(message);

      if (isNetwork) {
        return makeError({
          code: isTimeout ? "MODEL_TIMEOUT" : "MODEL_NETWORK",
          source: "MODEL_SDK",
          category: isTimeout ? "TIMEOUT" : "UNAVAILABLE",
          // 退避重试。跨进程 resume 的招牌能力意味着长时运行，撞上网络抖动
          // 是常态而不是异常 —— 对着一个本该退避的瞬时故障收尾，方向是反的。
          retryability: "SAME_INPUT_BACKOFF",
          // 与 5xx 分支一致：请求可能已经到达服务端，也可能没有。诚实的答案是不知道。
          sideEffectState: "UNKNOWN",
          safeMessage: `${isTimeout ? "请求超时" : "连接失败"}：${message.slice(0, 160)}`,
          endpointId: this.profile.endpointId,
        });
      }

      // 剩下的才是真正的「SDK 发请求前就拒绝了」。
      // 实测：max_tokens 过大被 SDK 拦下，根本没发出请求 —— 重试多少次都没用。
      return makeError({
        code: "MODEL_SDK_REJECTED",
        source: "MODEL_SDK",
        category: "VALIDATION",
        retryability: "NEVER",
        sideEffectState: "NOT_STARTED",
        safeMessage: `SDK 在发出请求前拒绝：${message.slice(0, 200)}`,
        endpointId: this.profile.endpointId,
      });
    }

    const useMessage = discriminators.includes("MESSAGE_MATCH");

    if (status === 401 || status === 403) {
      return makeError({
        code: "MODEL_AUTH",
        source: "MODEL_PROVIDER",
        category: status === 401 ? "AUTHENTICATION" : "AUTHORIZATION",
        retryability: "NEVER",
        sideEffectState: "NO_EFFECT",
        safeMessage: `端点拒绝凭证（HTTP ${status}）`,
        endpointId: this.profile.endpointId,
      });
    }

    if (status === 429) {
      // 配额与限流处置完全不同：前者可能要等很久或换端点，后者退避重试即可。
      const isQuota = useMessage && /quota|insufficient|billing|balance/i.test(message);
      return makeError({
        code: isQuota ? "MODEL_QUOTA" : "MODEL_RATE_LIMIT",
        source: "MODEL_PROVIDER",
        category: isQuota ? "QUOTA" : "RATE_LIMIT",
        retryability: isQuota ? "AFTER_USER_ACTION" : "SAME_INPUT_BACKOFF",
        sideEffectState: "NO_EFFECT",
        safeMessage: `${isQuota ? "配额耗尽" : "触发限流"}（HTTP 429）：${message.slice(0, 160)}`,
        endpointId: this.profile.endpointId,
      });
    }

    if (status >= 500) {
      return makeError({
        code: "MODEL_UNAVAILABLE",
        source: "MODEL_PROVIDER",
        category: "UNAVAILABLE",
        retryability: "SAME_INPUT_BACKOFF",
        sideEffectState: "UNKNOWN",
        safeMessage: `端点暂不可用（HTTP ${status}）`,
        endpointId: this.profile.endpointId,
      });
    }

    if (status === 400 || status === 413) {
      const isContext = useMessage && inputTooLong(facts);
      return makeError({
        code: isContext ? "MODEL_CONTEXT_TOO_LONG" : status === 413 ? "MODEL_BODY_TOO_LARGE" : "MODEL_BAD_REQUEST",
        source: "MODEL_PROVIDER",
        category: isContext ? "CAPACITY" : status === 413 ? "VALIDATION" : "PROTOCOL",
        retryability: isContext ? "AFTER_ENVIRONMENT_CHANGE" : "AFTER_MODEL_CORRECTION",
        sideEffectState: "NO_EFFECT",
        safeMessage: `请求被拒绝（HTTP ${status}）：${message.slice(0, 200)}`,
        endpointId: this.profile.endpointId,
      });
    }

    // 走到这里 status 一定是数字：上面 `status === undefined` 那一支已经 return 了。
    return makeError({
      code: "MODEL_UNKNOWN",
      source: "MODEL_PROVIDER",
      category: "UNKNOWN",
      retryability: "SAME_INPUT_BACKOFF",
      sideEffectState: "UNKNOWN",
      safeMessage: `未分类的模型错误（HTTP ${status}）：${message.slice(0, 200)}`,
      endpointId: this.profile.endpointId,
    });
  }

  /**
   * ── 这里**故意没有** `isBlockClosed` ──────────────────────────────────
   *
   * 它曾经在这个类上，实现得也对（有 `content_block_stop` 就用事件，没有就用
   * 「后继 index 出现 ⟹ 前一 index 已闭合」，那是 Spike P3 从 OpenAI 形状里
   * 逼出来的判据）。删掉的理由不是它写错了，是**同一条规则在 `client.ts` 的
   * `assemble()` 里还有一份，而那一份才是活的** —— §8.4「未闭合的 Tool Call
   * 不得转为 ProposedAction」走的是它，读的是同一个
   * `profile.context.hasExplicitBlockCloseEvent`。
   *
   * 这一份零调用点：它唯一的输入 `ModelStreamEvent[]` 里那几个块级事件，
   * 也只有它一个读者。两个零消费者互相引用，链路看起来是通的。
   *
   * 【定】要恢复它，先回答「谁调它」—— 如果答案还是 `assemble()`，
   * 那就该把 `assemble()` 改成调它，而不是再摆一份。
   */
}

function classifyStreamProviderError(
  facts: AnthropicErrorFacts,
  endpointId: EndpointCapabilityProfile["endpointId"],
): RuntimeErrorRecord {
  const type = facts.providerErrorType ?? "unknown";
  const common = {
    source: "MODEL_PROVIDER" as const,
    sideEffectState: "UNKNOWN" as const,
    safeMessage: `模型流返回 Provider 错误（${type}）：${facts.message.slice(0, 160)}`,
    endpointId,
  };

  switch (type) {
    case "rate_limit_error":
      return makeError({
        ...common,
        code: "MODEL_RATE_LIMIT",
        category: "RATE_LIMIT",
        retryability: "SAME_INPUT_BACKOFF",
      });
    case "overloaded_error":
    case "api_error":
      return makeError({
        ...common,
        code: "MODEL_UNAVAILABLE",
        category: "UNAVAILABLE",
        retryability: "SAME_INPUT_BACKOFF",
      });
    case "timeout_error":
      return makeError({
        ...common,
        code: "MODEL_TIMEOUT",
        category: "TIMEOUT",
        retryability: "SAME_INPUT_BACKOFF",
      });
    case "billing_error":
      return makeError({
        ...common,
        code: "MODEL_QUOTA",
        category: "QUOTA",
        retryability: "AFTER_USER_ACTION",
      });
    case "authentication_error":
      return makeError({
        ...common,
        code: "MODEL_AUTH",
        category: "AUTHENTICATION",
        retryability: "NEVER",
      });
    case "permission_error":
      return makeError({
        ...common,
        code: "MODEL_AUTH",
        category: "AUTHORIZATION",
        retryability: "NEVER",
      });
    case "invalid_request_error":
      return makeError({
        ...common,
        code: "MODEL_BAD_REQUEST",
        category: "PROTOCOL",
        retryability: "AFTER_MODEL_CORRECTION",
      });
    case "not_found_error":
      return makeError({
        ...common,
        code: "MODEL_NOT_FOUND",
        category: "NOT_FOUND",
        retryability: "AFTER_ENVIRONMENT_CHANGE",
      });
    default:
      return makeError({
        ...common,
        code: "MODEL_UNKNOWN",
        category: "UNKNOWN",
        retryability: "SAME_INPUT_BACKOFF",
      });
  }
}

// ══════════════════════════════════════════════════════════ 翻译层

/**
 * ContextItem[] → Anthropic messages。
 *
 * Anthropic 形状的一个结构约束：tool_result 必须放在 user 消息里，
 * 而 tool_use 在 assistant 消息里。翻译在这里完成，Context 层不需要知道。
 *
 * 返回类型是具体的（不是 `unknown[]`）：`buildRequest` 要往**最后一个 block**
 * 上挂 cache_control，拿 `unknown[]` 就只能靠断言硬转。
 * `toBlock()` 每次都新建对象，所以那次挂载是安全的局部改写，不会串到别的请求上。
 */
function toAnthropicMessages(
  items: ContextItem[],
  liveImages: ContextFrame["liveImages"],
): Array<{ role: string; content: unknown[] }> {
  const messages: Array<{ role: string; content: unknown[] }> = [];

  for (const item of items) {
    const c = item.content;
    if (!c) continue;
    if (item.kind === "SYSTEM_INSTRUCTION") continue; // system 走顶层字段

    const role = roleOf(item);
    const block = toBlock(c, liveImages);
    if (!block) continue;

    const last = messages[messages.length - 1];
    if (last && last.role === role) {
      last.content.push(block);
    } else {
      messages.push({ role, content: [block] });
    }
  }

  return messages;
}

function roleOf(item: ContextItem): "user" | "assistant" {
  const c = item.content;
  if (c?.type === "tool_result") return "user";
  switch (item.kind) {
    case "ASSISTANT_MESSAGE":
    case "MODEL_REASONING":
    case "MODEL_TOOL_CALL":
      return "assistant";
    default:
      return "user";
  }
}

function toBlock(
  c: NonNullable<ContextItem["content"]>,
  liveImages: ContextFrame["liveImages"],
): unknown | null {
  switch (c.type) {
    case "text":
      return c.text.length > 0 ? { type: "text", text: c.text } : null;
    case "reasoning":
      return { type: "thinking", thinking: c.text, signature: c.signature ?? "" };
    case "tool_call":
      return { type: "tool_use", id: c.toolCallId, name: c.name, input: c.input };
    case "tool_result": {
      const text = renderToolResultForModel(c.content, c.resourceRefs);
      /**
       * ── 截图放在 tool_result **里面**（ADR-0013，`vision.imageCarrier`）──────
       *
       * 【定】不放在 tool_result 之后的同一条 user 消息里，哪怕那在 Anthropic
       * 形状里同样合法、而且是调研时以为「最可能」的放法。Spike 1 P-1 实测：
       * 那种放法在百炼上 **HTTP 200 却静默丢图**（4/4，计费只多了提示文字那 7
       * 个 token），模型回答「看不到」。两个端点都收得下的只有这一种。
       *
       * 【定】文字在前、图在后：模型先知道这是什么、要找什么，再看图
       * （Anthropic 的实测建议，点击更准）。
       */
      const images = (c.resourceRefs ?? [])
        .filter((r) => r.kind === "image")
        .map((r) => liveImages[r.ref])
        .filter((img): img is NonNullable<typeof img> => img !== undefined);
      return {
        type: "tool_result",
        tool_use_id: c.toolCallId,
        content:
          images.length === 0
            ? text
            : [
                { type: "text", text },
                ...images.map((img) => ({
                  type: "image",
                  source: { type: "base64", media_type: img.mediaType, data: img.data },
                })),
              ],
        is_error: c.isError,
      };
    }
  }
}

/** 帧上活跃图像的 token 合计（按端点声明的公式估出，见 `estimateImageTokens`）。 */
function liveImageTokens(frame: ContextFrame): number {
  return Object.values(frame.liveImages).reduce((n, img) => n + img.estimatedTokens, 0);
}

/** 把连续的 assistant 项分组成「回合」，用于推理块占位检查。 */
function groupAssistantTurns(items: ContextItem[]): ContextItem[][] {
  const turns: ContextItem[][] = [];
  let cur: ContextItem[] = [];
  for (const item of items) {
    if (roleOf(item) === "assistant") {
      cur.push(item);
    } else if (cur.length > 0) {
      turns.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) turns.push(cur);
  return turns;
}

/** 编帧时已经逐块计算文本和活图，复用同一估算，硬限不因精度降低而放宽。 */
function estimateTokens(frame: ContextFrame): number {
  return frame.items.reduce((n, item) => n + item.estimatedTokens, frame.fixedOverheadTokens);
}

/**
 * 帧内推理块的 token 估算，只在端点声明 count_tokens 排除推理块时使用（D-3）。
 *
 * 系数 1.9 不是 2.5，是实测反推的：229 字符的中文推理文本，端点按 123 token 计费
 * （888 − 765），229 / 123 ≈ 1.86。编帧时使用的 2.5 是中英混排的粗系数，
 * 推理块在实跑里几乎全是中文，用 2.5 会低估约 25% —— 而这个数是要拿去顶
 * 阈值判定的，宁可偏保守。
 *
 * 【端点】这个系数对应中文为主的推理内容。换语种或换模型都可能不成立，
 * 所以它待在形状适配器里，不进 Runtime。
 */
function estimateReasoningTokens(frame: ContextFrame): number {
  let chars = 0;
  for (const item of frame.items) {
    if (item.content?.type === "reasoning") chars += item.content.text.length;
  }
  return Math.ceil(chars / 1.9);
}

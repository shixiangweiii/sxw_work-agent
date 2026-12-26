/**
 * ModelPort 实现：Anthropic Messages 形状的网络调用与流式传输。
 *
 * 这是全仓库唯一允许 import @anthropic-ai/sdk 的地方（V05 §4.2 禁止项）。
 * 判据：grep -r "@anthropic-ai/sdk" packages/ apps/ cases/ 必须无结果。
 */

import Anthropic from "@anthropic-ai/sdk";
import type {
  EndpointCapabilityProfile,
  ModelContent,
  ModelInvocationObserver,
  ModelInvocationResult,
  ModelPort,
  ModelRequest,
  ModelStreamEvent,
  ModelUsage,
  ProviderFailureObservation,
  UsageFieldKey,
} from "@workagent/harness-runtime";
import { assertCredentialGoesWhereIntended } from "./credential-guard.js";
import { readAnthropicErrorFacts } from "./error-facts.js";

export interface AnthropicClientDeps {
  baseUrl: string;
  apiKey: string;
  profile: EndpointCapabilityProfile;
  timeoutMs?: number;
}

export function createAnthropicModelPort(deps: AnthropicClientDeps): ModelPort {
  // 【定】启动前断言，不是出错后记录。凭证越界在 Spike 0 期间真实发生过一次。
  assertCredentialGoesWhereIntended({
    baseUrl: deps.baseUrl,
    apiKey: deps.apiKey,
    endpointId: deps.profile.endpointId,
  });

  const client = new Anthropic({
    apiKey: deps.apiKey,
    baseURL: deps.baseUrl,
    timeout: deps.timeoutMs ?? 180_000,
    maxRetries: 0, // 重试由 Runtime 按 retryability 决定，不交给 SDK 盲重
  });

  return new AnthropicModelPort(client, deps.profile);
}

class AnthropicModelPort implements ModelPort {
  constructor(
    private readonly client: Anthropic,
    private readonly profile: EndpointCapabilityProfile,
  ) {}

  async *invoke(
    request: ModelRequest,
    signal: AbortSignal,
    observer: ModelInvocationObserver,
  ): AsyncGenerator<ModelStreamEvent, ModelInvocationResult> {
    const blocks = new Map<number, PartialBlock>();
    let stopReason = "";
    let usage: ModelUsage = emptyUsage();
    let interrupted = false;
    let started = false;
    let stopped = false;
    let malformed = false;
    let invalidUsage = false;
    let hasInputUsage = false;
    let hasOutputUsage = false;
    const recordUsage = (raw: Record<string, unknown> | undefined, delta = false) => {
      const patch = readUsagePartial(raw, this.profile);
      // 不能让负数抵扣预算，也不能把 NaN 经 JSON 持久化为 null。保留其他已确认字段。
      for (const key of Object.keys(patch) as Array<keyof ModelUsage>) {
        const value = patch[key]!;
        if (!Number.isSafeInteger(value) || value < 0) {
          invalidUsage = true;
          delete patch[key];
        }
      }
      const next = mergeUsage(usage, patch, this.profile);
      if (Number.isSafeInteger(next.billedInputTokens)) usage = next;
      else invalidUsage = true;
      hasInputUsage ||= patch.inputTokens !== undefined;
      // message_start 的输出只是首帧用量。必须等后续累计值，显式返回 0 也算有值。
      hasOutputUsage ||= delta && patch.outputTokens !== undefined;
    };

    try {
      const response = await this.client.messages.create(
        request.body as Anthropic.MessageCreateParamsStreaming,
        { signal },
      ).withResponse();
      const stream = response.data;
      observer.responseMetadata({
        status: response.response.status,
        ...(typeof response.request_id === "string" ? { requestId: response.request_id } : {}),
      });

      for await (const ev of stream as AsyncIterable<Record<string, any>>) {
        // SDK 解码后的 Provider 事件必须先离开适配器，之后才能按端点声明归一化。
        // ping 被 SDK 丢弃；流内 SSE error 由 catch 记录为独立 provider_error。
        observer.providerEvent(ev);
        // 事件存在还不够。不能将两条消息、结束后的内容或同一 index 的两个块拼成一次调用。
        if (stopped || (!started && ev.type !== "message_start")) {
          // 已送到审计的越界事件不能改写封口前的正文与累计用量。
          malformed = true;
          continue;
        }
        switch (ev["type"]) {
          case "message_stop":
            stopped = true;
            break;
          case "message_start": {
            if (started) {
              malformed = true;
              break;
            }
            started = true;
            recordUsage(ev.message?.usage);
            yield { type: "usage", usage };
            break;
          }
          case "content_block_start": {
            const idx = ev.index;
            const b = ev.content_block ?? {};
            if (!Number.isSafeInteger(idx) || idx < 0 || blocks.has(idx) || stopReason) {
              malformed = true;
              break;
            }
            if (b.type === "tool_use" && (typeof b.id !== "string" || !b.id.trim() ||
                typeof b.name !== "string" || !b.name.trim())) malformed = true;
            blocks.set(idx, {
              type: String(b["type"] ?? "text"),
              text: "",
              toolCallId: b["id"] ? String(b["id"]) : undefined,
              toolName: b["name"] ? String(b["name"]) : undefined,
              partialJson: "",
              closed: false,
            });
            /**
             * 【定】这里**不再 yield `block_start`**。
             *
             * 块的形态与闭合状态全部记在上面这个 `blocks` Map 里，由
             * `assemble()` 消费；而那四个块级流事件（block_start / block_stop /
             * tool_input_delta / reasoning_delta）在 Runtime 侧**一个消费者都没有**
             * —— 唯一读过它们的是同样没人调的 `ModelProtocolPort.isBlockClosed`。
             * 见 `ports/index.ts` 里 `ModelStreamEvent` 的说明。
             */
            break;
          }
          case "content_block_delta": {
            const block = blocks.get(ev.index);
            if (!block || block.closed || stopReason) {
              malformed = true;
              break;
            }
            const d = ev["delta"] ?? {};
            if (d["type"] === "text_delta") {
              const t = String(d["text"] ?? "");
              block.text += t;
              yield { type: "text_delta", text: t };
            } else if (d["type"] === "thinking_delta") {
              // 推理增量照常累进块里（`assemble()` 会把它产出成 reasoning 内容），
              // 但**不 yield** —— 全仓没有推理流的消费者。见上面 block_start 那段。
              block.text += String(d["thinking"] ?? "");
            } else if (d["type"] === "signature_delta") {
              block.signature = (block.signature ?? "") + String(d["signature"] ?? "");
            } else if (d["type"] === "input_json_delta") {
              // 同上：参数 JSON 增量只累进块里，闭合与解析由 `assemble()` 做。
              block.partialJson += String(d["partial_json"] ?? "");
            }
            break;
          }
          case "content_block_stop": {
            // 【定】闭合**必须**记进块里 —— `assemble()` 的
            // 「未闭合的 Tool Call 不得转为 ProposedAction」（§8.4）读的就是它。
            // 不再 yield `block_stop`：那个事件零消费者，见上面 block_start 那段。
            const block = blocks.get(ev.index);
            if (!block || block.closed || stopReason) malformed = true;
            else block.closed = true;
            break;
          }
          case "message_delta": {
            if (stopReason && ev.delta?.stop_reason != null) malformed = true;
            stopReason = String(ev["delta"]?.stop_reason ?? stopReason);
            const u = ev["usage"];
            // 【定】只覆盖这条消息里**实际出现**的字段。
            // message_delta 通常只带累计 output_tokens；整体 spread 一个补 0 的
            // 完整对象，会把 message_start 拿到的 input / cache 两项抹成 0，
            // 进而让 §19.3 的计费公式与 maxInputTokens 预算同时归零。
            if (u) {
              recordUsage(u, true);
              yield { type: "usage", usage };
            }
            break;
          }
        }
      }
    } catch (err) {
      // Abort 是预期路径，不是异常。半截内容按 §8.4 处置：
      // 未闭合的 tool call 不得转为 ProposedAction。
      if (signal.aborted || (err as { name?: string })?.name === "AbortError") {
        interrupted = true;
      } else {
        observer.providerFailure(providerFailureOf(err));
        throw err;
      }
    }

    /**
     * Anthropic SDK 在底层响应因 AbortSignal 关闭时不保证抛 AbortError：
     * 某些流会直接让 async iterator 正常结束。只在 catch 里置 interrupted，
     * 就会把已经 abort、只收到完整前缀的半截流误报成 COMPLETED。
     * signal 是这次调用是否被中断的权威事实，迭代结束后必须再对一次。
     */
    if (signal.aborted) interrupted = true;

    // SDK 的迭代器可以正常结束于半条 SSE。区分主动取消和传输中断，保留原始前缀供审计。
    // 单独截断的工具块仍交给原有输出预算恢复分支，不在这里改写为用户取消。
    const openText = this.profile.context.hasExplicitBlockCloseEvent &&
      [...blocks.values()].some((block) => block.type !== "tool_use" && !block.closed);
    const incomplete = !interrupted && (malformed || !started || !stopped || !stopReason || openText);
    const result = assemble(blocks, stopReason, usage, interrupted || incomplete, this.profile);
    if (!hasInputUsage || !hasOutputUsage) result.usageIncomplete = { input: !hasInputUsage, output: !hasOutputUsage };
    if (incomplete) {
      result.replyIssue = "MODEL_STREAM_INCOMPLETE";
    } else if (!interrupted && invalidUsage) {
      result.replyIssue = "MODEL_INVALID_USAGE";
    } else if (!interrupted) {
      // 消息完整只代表收齐了事件。暂停、拒答和无法辨认的停止原因都不能授权工具。
      // max_tokens 及残缺的工具参数由循环按剩余输出预算处理。
      if (!["end_turn", "stop_sequence", "tool_use", "max_tokens"].includes(stopReason) ||
          (result.toolCalls.length && stopReason !== "tool_use" && stopReason !== "max_tokens")) {
        result.replyIssue = "MODEL_UNEXPECTED_STOP";
      } else if ((stopReason === "end_turn" || stopReason === "stop_sequence") &&
          !result.toolCalls.length && !result.droppedToolCalls &&
          !result.content.some((part) => part.type === "text" && part.text.trim())) {
        result.replyIssue = "MODEL_EMPTY_REPLY";
      }
    }
    return result;
  }

  async countTokens(request: ModelRequest, signal?: AbortSignal): Promise<number | undefined> {
    signal?.throwIfAborted();
    if (!this.profile.tokens.hasCountTokensEndpoint) return undefined;
    try {
      const r = (await this.client.messages.countTokens(
        request.body as Anthropic.MessageCountTokensParams, { signal },
      )) as { input_tokens?: number };
      return r?.input_tokens;
    } catch {
      signal?.throwIfAborted();
      // 抛出无敏错误以区分调用失败和成功响应缺字段。不要把 SDK 异常内容带入诊断。
      throw new Error("模型输入计数请求失败");
    }
  }
}

function providerFailureOf(error: unknown): ProviderFailureObservation {
  const facts = readAnthropicErrorFacts(error);
  return {
    kind: facts.providerResponded ? "PROVIDER" : "TRANSPORT",
    name: facts.name,
    message: facts.message,
    ...(facts.status === undefined ? {} : { status: facts.status }),
    ...(facts.requestId === undefined ? {} : { requestId: facts.requestId }),
    ...(facts.errorBody === undefined ? {} : { errorBody: facts.errorBody }),
  };
}

interface PartialBlock {
  type: string;
  text: string;
  signature?: string;
  toolCallId?: string;
  toolName?: string;
  partialJson: string;
  closed: boolean;
}

function assemble(
  blocks: Map<number, PartialBlock>,
  stopReason: string,
  usage: ModelUsage,
  interrupted: boolean,
  profile: EndpointCapabilityProfile,
): ModelInvocationResult {
  const content: ModelContent[] = [];
  const toolCalls: ModelInvocationResult["toolCalls"] = [];
  // 丢弃的工具调用块要**报出来**，不能只是 continue 掉 —— 见 ModelInvocationResult.droppedToolCalls。
  let droppedToolCalls = 0;

  const indices = [...blocks.keys()].sort((a, b) => a - b);
  for (const idx of indices) {
    const b = blocks.get(idx)!;

    // 没有显式块结束事件时，正常的消息结束也能确认末块闭合。中断或残流不能确认它。
    const closed = profile.context.hasExplicitBlockCloseEvent
      ? b.closed
      : !interrupted || idx !== indices.at(-1);

    if (b.type === "thinking") {
      // 推理块的保留策略由端点声明决定，这里只负责如实产出。
      content.push({ type: "reasoning", text: b.text, signature: b.signature ?? "" });
    } else if (b.type === "text") {
      if (b.text.length > 0) content.push({ type: "text", text: b.text });
    } else if (b.type === "tool_use") {
      // 【定】未闭合的 Tool Call 不得转为 ProposedAction（V05 §8.4）。
      if (!closed) {
        droppedToolCalls += 1;
        continue;
      }
      let input: unknown = {};
      try {
        input = b.partialJson.length > 0 ? JSON.parse(b.partialJson) : {};
      } catch {
        droppedToolCalls += 1;
        continue; // 参数 JSON 不完整，同样不得转为 Action
      }
      if (!b.toolCallId || !b.toolName) continue;
      const id = b.toolCallId;
      const name = b.toolName;
      content.push({ type: "tool_call", toolCallId: id, name, input });
      toolCalls.push({ toolCallId: id, name, input });
    }
  }

  return {
    content,
    toolCalls,
    stopReason,
    usage,
    interrupted,
    ...(droppedToolCalls > 0 ? { droppedToolCalls } : {}),
  };
}

/**
 * 只读出**这条消息里真实出现过**的 usage 字段。
 *
 * 「缺失」与「为 0」必须分开：Anthropic 形状把 usage 拆在 message_start 与
 * message_delta 两处发送，前者给 input / cache，后者通常只给累计 output。
 * 把缺失字段补成 0 再整体合并，等于用后一条抹掉前一条。
 */
export function readUsagePartial(
  u: Record<string, any> | undefined,
  p: EndpointCapabilityProfile,
): Partial<ModelUsage> {
  if (!u) return {};
  const map = p.tokens.usageFieldMap;
  const pick = (k: UsageFieldKey, fallback: string): number | undefined => {
    const field = map[k] ?? fallback;
    const raw = u[field] ?? u[fallback];
    if (raw === undefined || raw === null) return undefined;
    return typeof raw === "number" ? raw : NaN;
  };

  const out: Partial<ModelUsage> = {};
  const inputTokens = pick("inputTokens", "input_tokens");
  const outputTokens = pick("outputTokens", "output_tokens");
  const cacheCreation = pick("cacheCreationInputTokens", "cache_creation_input_tokens");
  const cacheRead = pick("cacheReadInputTokens", "cache_read_input_tokens");

  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cacheCreation !== undefined) out.cacheCreationInputTokens = cacheCreation;
  if (cacheRead !== undefined) out.cacheReadInputTokens = cacheRead;
  return out;
}

/**
 * 合并一段 usage 增量。
 *
 * billedInputTokens 是派生字段，不参与合并 —— 每次都从合并后的原始字段重算。
 * 【定】只读 input_tokens 会在缓存命中时低估达 85%，命中时它只剩非缓存部分。
 */
export function mergeUsage(
  base: ModelUsage,
  patch: Partial<ModelUsage>,
  p: EndpointCapabilityProfile,
): ModelUsage {
  const merged: ModelUsage = { ...base, ...patch };
  const cacheRead = merged.cacheReadInputTokens ?? 0;
  const cacheCreation = merged.cacheCreationInputTokens ?? 0;
  merged.billedInputTokens =
    p.tokens.billedInputFormula === "INPUT_PLUS_CACHE"
      ? merged.inputTokens + cacheRead + cacheCreation
      : merged.inputTokens;
  return merged;
}

export function emptyUsage(): ModelUsage {
  return { inputTokens: 0, outputTokens: 0, billedInputTokens: 0 };
}

/** 先对工具附属资源脱敏，再按单次和批内预算外置正文或引用索引。 */
import type { RedactionPort, ResourceStorePort } from "../ports/index.js";
import type { RuntimeErrorRecord } from "../types/error.js";
import type { ToolDefinition } from "../types/tool.js";
import {
  MAX_RESOURCE_BYTES, renderToolResultForModel, type ProducedResource, type ResourceReference,
} from "../types/resource.js";

export interface MaterializationDeps {
  resources?: ResourceStorePort;
  inlineResultLimitTokens?: number;
  inlineResultsPerBatchLimitTokens?: number;
  redaction: RedactionPort;
}

export const MIN_RECEIPT_TOKENS = 40;

/** 传输层可能允许退避重试，但已投递的操作必须先核实副作用。只消费本地结算事实。 */
export function errorFeedback({ code, retryability, sideEffectState }: Pick<RuntimeErrorRecord,
  "code" | "retryability" | "sideEffectState">) {
  const verifyFirst = sideEffectState === "UNKNOWN" || sideEffectState === "PARTIALLY_APPLIED" ||
    sideEffectState === "APPLIED";
  return {
    code, sideEffectState, retryability,
    ...(verifyFirst ? { beforeRetry: "先核实副作用，禁止自动重放。" } : {}),
  };
}
type ErrorFeedback = ReturnType<typeof errorFeedback>;

/**
 * 留给模型续做、协议包装和估算误差的空间不能被当前批次占满。至多分出余量的
 * 1/4 给这批，各调用均分，单次最多用 1/8。极窄时仍要容纳最短的 JSON 引用，
 * 不能把 0 当作不限，也不能为了省 token 丢弃配对。能否继续请求由下一帧复核。
 */
export function resultHeadroom(available: number | undefined, calls: number): number | undefined {
  return available === undefined ? undefined : Math.max(MIN_RECEIPT_TOKENS, Math.floor(available / 4 / Math.max(2, calls)));
}

/** 同一组上限同时驱动工具分页、外置、短回执和诊断。没有计数的恢复分支只应用静态上限。 */
export function resultLimits(deps: MaterializationDeps, available: number | undefined, calls: number) {
  const perCall = resultHeadroom(available, calls);
  const perBatch = available === undefined ? Infinity : Math.max(MIN_RECEIPT_TOKENS * calls, Math.floor(available / 4));
  return {
    single: Math.min(perCall ?? Infinity, deps.inlineResultLimitTokens ?? Infinity),
    batch: Math.min(perBatch, deps.inlineResultsPerBatchLimitTokens ?? Infinity),
  };
}

export async function materializeToolResult(
  text: string,
  resourceRefs: ResourceReference[] | undefined,
  deps: MaterializationDeps,
  inlineTokensInBatch: number,
  error?: ErrorFeedback,
): Promise<{
  text: string;
  externalized: boolean;
  reference?: ResourceReference;
  failureReason?: string;
  sizeBytes: number;
  approxTokens: number;
}> {
  const sizeBytes = Buffer.byteLength(text, "utf8");
  // 本地估算，与 Context 层的 `estimatedTokens` 同一个系数。精确值要发一次
  // count_tokens，而这里每个 tool_result 都要判一次 —— 不值得。
  const approxTokens = modelVisibleTokens(text, resourceRefs);
  const singleLimit = deps.inlineResultLimitTokens ?? Infinity;
  const batchLimit = deps.inlineResultsPerBatchLimitTokens ?? Infinity;
  const exceedsSingle = approxTokens > singleLimit;
  const exceedsBatch = inlineTokensInBatch + approxTokens > batchLimit;

  if ((exceedsSingle || exceedsBatch) && sizeBytes > MAX_RESOURCE_BYTES) {
    const failureReason =
      `工具结果 ${sizeBytes} 字节超过单个 Resource 的 ${MAX_RESOURCE_BYTES} 字节上限；` +
      `无法持久化完整正文。`;
    return {
      text: JSON.stringify({
        status: "RESOURCE_TOO_LARGE",
        error,
        sizeBytes,
        approxTokens,
        resourceLimitBytes: MAX_RESOURCE_BYTES,
        resultRef: null,
        preview: text.slice(0, 1_200),
        note: failureReason,
      }),
      externalized: false,
      failureReason,
      sizeBytes,
      approxTokens,
    };
  }

  if (!exceedsSingle && !exceedsBatch) {
    return { text, externalized: false, sizeBytes, approxTokens };
  }

  try {
    if (!deps.resources) throw new Error("ResourceStorePort 未装配");
    const reference = await deps.resources.put({
      kind: "text",
      mediaType: "application/vnd.workagent.tool-result+text; charset=utf-8",
      label: "完整工具结果",
      content: text,
      redactionDisposition: "TEXT_REDACTED",
    });
    const lines = text.split("\n");
    const stub = {
      status: "EXTERNALIZED",
      error,
      reason:
        `结果约 ${approxTokens} tokens，` +
        (exceedsSingle
          ? `超过单条 inline 上限 ${singleLimit}`
          : `使本批 inline 累计超过 ${batchLimit}`) +
        `，` +
        `已外置存放，没有丢失任何内容。`,
      resultRef: reference.ref,
      // `ref` 保留为分页工具的直接入参；`resultRef` 明确它不是附属资源。
      ref: reference.ref,
      sizeBytes,
      approxTokens,
      totalLines: lines.length,
      // preview 让模型判断值不值得取回，而不是盲取。
      preview: lines.slice(0, 20).join("\n").slice(0, 1_200),
      /**
       * 【定】这条提示必须说清楚**这一份**该怎么翻，不能只讲按行分页。
       *
       * 它此前固定写「按行取回，分页语义与 read_file 一致」，而同一个 stub
       * 报的是 `totalLines: 1` —— 被外置的东西几乎都是一整行 JSON，
       * 「按行翻」在它上面只有一页。照这条提示做的模型会翻一次就以为到头了，
       * 或者反复用 start_line 试探。2026-08-28 办公任务实跑的轨迹里两种都出现过。
       *
       * 它与 `CommonToolHandler` 的 `line_offset` 透传是同一个 bug 的两半：
       * 只修透传不修提示，模型仍然不知道该传什么；只修提示不修透传，
       * 模型传了也没用。**两处必须一起改。**
       */
      retrieval:
        lines.length === 1
          ? `这份结果是**一整行**。用 read_resource({ ref: "${reference.ref}", line_offset }) ` +
            `按字符续页：把返回里的 nextLineOffset 原样传回来，直到 truncated 为 false。`
          : `调用 read_resource({ ref: "${reference.ref}", start_line, limit }) 按行取回；` +
            `返回里带 nextStartLine / nextLineOffset 时把这两个值原样传回来接着取。`,
    };
    return {
      text: JSON.stringify(stub),
      externalized: true,
      reference,
      sizeBytes,
      approxTokens,
    };
  } catch {
    /**
     * 外置失败保持执行状态。余量充足时回退 inline，临界时另行缩短并说明缺失。
     *
     * 工具已经成功执行了，副作用也已经发生。因为「存不下大结果」而把它
     * 报成失败，会让模型去重做一件已经做完的事 —— 对非幂等工具就是双写。
     * 撞上下文墙是可见的、可恢复的；双写不是。
     */
    return {
      text,
      externalized: false,
      failureReason: "工具结果外置失败，无法按引用取回完整正文。",
      sizeBytes,
      approxTokens,
    };
  }
}

export function modelVisibleTokens(
  content: string,
  resourceRefs: ResourceReference[] | undefined,
): number {
  return Math.ceil(renderToolResultForModel(content, resourceRefs).length / 2.5);
}

export async function packResourceReferences(
  text: string,
  resourceRefs: ResourceReference[],
  deps: MaterializationDeps,
  inlineTokensInBatch: number,
): Promise<{
  text: string;
  resourceRefs: ResourceReference[];
  indexReference?: ResourceReference;
  resourceCount: number;
  approxTokensBefore: number;
  failureReason?: string;
}> {
  const approxTokensBefore = modelVisibleTokens(text, resourceRefs);
  const exceedsSingle = approxTokensBefore > (deps.inlineResultLimitTokens ?? Infinity);
  const exceedsBatch = inlineTokensInBatch + approxTokensBefore > (deps.inlineResultsPerBatchLimitTokens ?? Infinity);
  if (!deps.resources || resourceRefs.length <= 1 || (!exceedsSingle && !exceedsBatch)) {
    return {
      text,
      resourceRefs,
      resourceCount: resourceRefs.length,
      approxTokensBefore,
    };
  }

  try {
    /**
     * 【定】索引按行写（第一行是头，之后每行一条 ref），不写成一整个 JSON 对象。
     *
     * 会走到这里的索引按定义就超过了单条 inline 上限，而 `read_resource` 一页最多
     * 12000 字符。写成一行的话，第一页恰好切在某条 ref 的字符串中间：模型拿到的
     * 是一段解析不了的半截 JSON，要靠 `line_offset` 跨页把字符串拼回去才能用 ——
     * 「完整列表可以分页恢复」在字节上成立，对唯一的读者不成立。
     * 按行写之后分页落在行边界上，**每一页都由完整的条目组成**，读一页用一页。
     * `verify:resource` F 段走真实的 read_resource 一页页读回，两条性质分开判。
     */
    const indexReference = await deps.resources.put({
      kind: "text",
      mediaType: "application/vnd.workagent.resource-index+jsonl; charset=utf-8",
      label: "工具附属 ResourceRefs 索引",
      suggestedFilename: "resource-reference-index.jsonl",
      content: [
        JSON.stringify({
          type: "RESOURCE_REFERENCE_INDEX",
          version: 2,
          resourceCount: resourceRefs.length,
          layout: "第一行是本行；之后每行一条 ResourceRef（JSON Lines）",
        }),
        ...resourceRefs.map((reference) => JSON.stringify(reference)),
      ].join("\n"),
      redactionDisposition: "TEXT_REDACTED",
    });
    const preview = resourceRefs.slice(0, 3).map((reference) => ({
      ref: reference.ref,
      kind: reference.kind,
      ...(reference.suggestedFilename === undefined
        ? {}
        : { suggestedFilename: reference.suggestedFilename }),
    }));
    const notice = {
      status: "EXTERNALIZED_INDEX",
      resourceIndexRef: indexReference.ref,
      resourceCount: resourceRefs.length,
      preview,
      retrieval:
        `调用 read_resource({ ref: "${indexReference.ref}" }) 读取完整 ResourceRefs 索引` +
        `（每行一条；有后续页时把 nextStartLine 原样传回），不要重新执行原工具。`,
    };
    return {
      text: appendResourceIndexNotice(text, notice),
      resourceRefs: [indexReference],
      indexReference,
      resourceCount: resourceRefs.length,
      approxTokensBefore,
    };
  } catch {
    return {
      text,
      resourceRefs,
      resourceCount: resourceRefs.length,
      approxTokensBefore,
      failureReason:
        "ResourceRefs 索引外置失败，已保留原引用",
    };
  }
}

/**
 * 即使外置成功，预览、元数据或索引附录本身也可能大于剩余空间。只使用刚写入
 * ResourceStore 得到的引用构造短回执，不从不可信工具正文猜测 ref 或执行结果。
 */
export function fitResultToHeadroom(
  materialized: Awaited<ReturnType<typeof materializeToolResult>>,
  packed: Awaited<ReturnType<typeof packResourceReferences>>,
  limit: number | undefined,
  error?: ErrorFeedback,
): { text: string; resourceRefs: ResourceReference[] } {
  if (limit === undefined || modelVisibleTokens(packed.text, packed.resourceRefs) <= limit) return packed;

  const resourceRefs = packed.resourceRefs.map((r) => ({ ...r, omitInlineMetadata: true as const }));
  const resultRef = materialized.reference?.ref;
  const resourceIndexRef = packed.indexReference?.ref;
  if (error) {
    // 大段诊断可以另取，下一步能否操作不能靠模型先翻完诊断才知道。联合索引也包含正文。
    const pointer = resourceIndexRef ? { resourceIndexRef } : { resultRef };
    const note = !resultRef ? "正文未保存" : packed.failureReason ? "附件索引失败" : undefined;
    const detailed = JSON.stringify({ status: "ERROR", ...error, ...pointer, note });
    if (modelVisibleTokens(detailed, resourceRefs) <= limit) return { text: detailed, resourceRefs };
    // 40 token 的最小位优先给可操作的条件和唯一取回入口。完整错误字段已随正文持久化。
    const condition = error.beforeRetry ? `${error.sideEffectState} 先核实勿重放` : error.retryability;
    const brief = JSON.stringify({ error: condition, ...pointer, note });
    return { text: brief, resourceRefs };
  }
  if (!resultRef) {
    // 正文失败、附件索引成功仍须说明缺口；不能把附件句柄错当成正文引用。
    const note = packed.failureReason ? "正文未保存，附件索引失败，勿重做。" : "正文未保存，勿重做原操作。";
    return { text: JSON.stringify({ status: "NOT_STORED", note, resourceIndexRef }), resourceRefs };
  }
  const notice = resourceIndexRef
    ? { status: "EXTERNALIZED_INDEX", resourceIndexRef }
    : { status: "EXTERNALIZED", resultRef };
  // 附件索引失败时原始类型化 refs 仍在 transcript，不能承诺模型能看到附件。
  if (packed.failureReason) {
    return { text: JSON.stringify({ ...notice, note: "附件索引失败，勿重复执行。" }), resourceRefs };
  }
  // 用少量开销保留正文入口，即使它也已在附件索引里。空间极小时只留索引入口。
  const withHint = JSON.stringify({ ...notice, resultRef, retrieval: "按需用 read_resource 分页，勿重做原操作。" });
  const text = modelVisibleTokens(withHint, resourceRefs) <= limit ? withHint : JSON.stringify(notice);
  return { text, resourceRefs };
}

function appendResourceIndexNotice(
  text: string,
  notice: Record<string, unknown>,
): string {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      !("__atlasResourceIndex" in parsed)
    ) {
      return JSON.stringify({
        ...(parsed as Record<string, unknown>),
        __atlasResourceIndex: notice,
      });
    }
  } catch {
    // 非 JSON 工具结果用文本附录，原文保持不变。
  }
  return `${text}\n\n[Runtime ResourceRefs 已索引]\n${JSON.stringify(notice)}`;
}

export async function persistProducedResources(
  produced: ProducedResource[],
  redaction: ToolDefinition["redaction"],
  deps: MaterializationDeps,
): Promise<{
  references: ResourceReference[];
  failures: Array<{ label: string; reason: string }>;
}> {
  const references: ResourceReference[] = [];
  const failures: Array<{ label: string; reason: string }> = [];
  if (produced.length === 0) return { references, failures };
  if (!deps.resources) {
    return {
      references,
      failures: produced.map((_resource, index) => ({
        label: `resource #${index + 1}`,
        reason: "ResourceStorePort 未装配",
      })),
    };
  }

  for (const [resourceIndex, resource] of produced.entries()) {
    try {
      // ResourceReference 会进入模型可见轨道，因此文字元数据同样不能绕过脱敏。
      const redLabel = deps.redaction.redact(resource.label, redaction);
      const redMediaType = deps.redaction.redact(resource.mediaType, redaction);
      const redFilename =
        resource.suggestedFilename === undefined
          ? undefined
          : deps.redaction.redact(resource.suggestedFilename, redaction);
      if (
        !redLabel.ok ||
        !redMediaType.ok ||
        (redFilename !== undefined && !redFilename.ok)
      ) {
        throw new Error("Resource 元数据脱敏失败");
      }
      const metadata = {
        // 索引是 Runtime 对其他资源的引用清单，外部工具提供的普通文本不能声明为该类型。
        mediaType: redMediaType.text.split(";")[0] === "application/vnd.workagent.resource-index+jsonl"
          ? "text/plain" : redMediaType.text.slice(0, 256),
        label: redLabel.text.slice(0, 500),
        ...(redFilename === undefined
          ? {}
          : { suggestedFilename: redFilename.text.slice(0, 240) }),
      };
      if (resource.kind === "text") {
        if (typeof resource.content !== "string") {
          throw new Error("text Resource 的 content 不是 string");
        }
        const red = deps.redaction.redact(resource.content, redaction);
        if (!red.ok) throw new Error(red.error?.safeMessage ?? "Resource 文本脱敏失败");
        references.push(
          await deps.resources.put({
            kind: "text",
            ...metadata,
            content: red.text,
            redactionDisposition: "TEXT_REDACTED",
          }),
        );
      } else if (resource.kind === "image") {
        /**
         * 模型可见图像（ADR-0013）。字节**不过文本脱敏**（像素脱敏不了），
         * 处置标记如实写「未脱敏、会发往模型端点」；类型与尺寸由 Store 入库时核验。
         */
        if (typeof resource.content === "string") {
          throw new Error("image Resource 的 content 不是 Uint8Array");
        }
        references.push(
          await deps.resources.put({
            kind: "image",
            ...metadata,
            content: resource.content,
            redactionDisposition: "IMAGE_NOT_REDACTED_SENT_TO_MODEL",
          }),
        );
      } else {
        if (typeof resource.content === "string") {
          throw new Error("binary Resource 的 content 不是 Uint8Array");
        }
        references.push(
          await deps.resources.put({
            kind: "binary",
            ...metadata,
            content: resource.content,
            redactionDisposition: "OPAQUE_BINARY_NOT_TEXT_SCANNED",
          }),
        );
      }
    } catch {
      failures.push({
        // 原始 label 也来自工具，不能在脱敏失败分支里反过来绕过脱敏。
        label: `resource #${resourceIndex + 1}`,
        reason: "资源脱敏或持久化失败。",
      });
    }
  }
  return { references, failures };
}

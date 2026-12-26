/**
 * 端点能力声明的加载与冻结（V05 §8.6）。
 *
 * 声明是数据，从 adapters/endpoint-profiles/*.json 读取，不编译进代码。
 * Run 启动时冻结进 RunSpec —— Replay 使用冻结版本，不使用当前配置。
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  ContextCapability,
  EndpointCapabilityProfile,
  ProtocolEnforcement,
  EndpointCapabilityProfileSnapshot,
  VisionCapability,
} from "../../types/endpoint.js";
import { asId } from "../../types/ids.js";

/** JSON 里以 _comment_ 开头的键是给人读的证据说明，加载时丢弃。 */
function stripComments(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k.startsWith("_comment")) continue;
    out[k] = v;
  }
  return out;
}

export function loadProfileFromFile(path: string): EndpointCapabilityProfile {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return parseProfile(stripComments(raw));
}

export function parseProfile(raw: Record<string, unknown>): EndpointCapabilityProfile {
  const missing = (["id", "endpointId", "modelId", "protocol", "context", "tokens"] as const)
    .filter((k) => raw[k] === undefined);
  if (missing.length > 0) {
    throw new Error(`端点能力声明缺少必需字段：${missing.join(", ")}`);
  }

  if (raw["shape"] !== "ANTHROPIC_MESSAGES") {
    throw new Error("端点能力声明的 shape 必须是 ANTHROPIC_MESSAGES");
  }

  const effort = (raw.protocol as Record<string, unknown> | undefined)?.supportsThinkingEffort;
  if (effort !== undefined && typeof effort !== "boolean") throw new Error("supportsThinkingEffort 必须是布尔值");
  const context = raw.context as Record<string, unknown> | undefined;
  const rotation = context?.historyRotation;
  if (rotation !== undefined && rotation !== "CHECKPOINT") {
    throw new Error("端点能力声明的 context.historyRotation 只能是 CHECKPOINT");
  }
  if (typeof context?.reasoningBlockRule !== "string" ||
      !["DROPPABLE", "PLACEHOLDER_REQUIRED", "VERBATIM_REQUIRED"].includes(context.reasoningBlockRule)) {
    throw new Error("端点能力声明的 context.reasoningBlockRule 无效");
  }
  const errors = raw.errors as Record<string, unknown> | undefined;
  if (errors !== undefined && (!Array.isArray(errors?.discriminators) ||
      !errors.discriminators.every((d) => ["HTTP_STATUS", "TYPE", "CODE", "MESSAGE_MATCH"].includes(d)))) {
    throw new Error("端点能力声明的 errors.discriminators 无效");
  }
  const tokens = raw["tokens"] as Record<string, unknown>;
  const base = tokens?.perRequestBaseTokens;
  if (typeof base !== "number" || !Number.isSafeInteger(base) || base < 0) {
    throw new Error("端点能力声明的 tokens.perRequestBaseTokens 必须是非负整数");
  }
  if (tokens.billedInputFormula !== "INPUT_ONLY" && tokens.billedInputFormula !== "INPUT_PLUS_CACHE") {
    throw new Error("端点能力声明的 tokens.billedInputFormula 无效");
  }
  const usageFieldMap = tokens?.["usageFieldMap"];
  if (!usageFieldMap || typeof usageFieldMap !== "object" || Array.isArray(usageFieldMap)) {
    throw new Error("端点能力声明的 tokens.usageFieldMap 必须是对象");
  }
  const usageKeys = new Set([
    "inputTokens",
    "outputTokens",
    "cacheCreationInputTokens",
    "cacheReadInputTokens",
  ]);
  for (const [key, value] of Object.entries(usageFieldMap)) {
    if (!usageKeys.has(key)) {
      throw new Error(`端点能力声明含未知 usageFieldMap 键：${key}`);
    }
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`端点能力声明的 usageFieldMap.${key} 必须是非空字符串`);
    }
  }
  const limits = raw["limits"] as Record<string, unknown> | undefined;
  if (limits !== undefined) {
    if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
      throw new Error("端点能力声明的 limits 必须是对象");
    }
    if (typeof limits["quotaBeforeContextLimit"] !== "boolean") {
      throw new Error("端点能力声明的 limits.quotaBeforeContextLimit 必须是 boolean");
    }
    for (const key of ["maxContextTokens", "observedMaxSingleRequestTokens"] as const) {
      const value = limits[key];
      if (value !== undefined &&
          (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)) {
        throw new Error(`端点能力声明的 limits.${key} 必须是正整数`);
      }
    }
  }

  const vision = raw["vision"] as Record<string, unknown> | undefined;
  if (vision !== undefined) parseVision(vision);

  const p = raw as unknown as EndpointCapabilityProfile;
  return {
    ...p,
    id: asId(String(raw["id"])),
    endpointId: asId(String(raw["endpointId"])),
    observedAt: Number(raw["observedAt"] ?? 0),
    probeSuiteVersion: String(raw["probeSuiteVersion"] ?? "unknown"),
    sourceEvidenceRefs: (raw["sourceEvidenceRefs"] as string[] | undefined) ?? [],
    confidence: (raw["confidence"] as EndpointCapabilityProfile["confidence"]) ?? "ASSUMED",
  };
}

/**
 * `vision` 组的形状校验（ADR-0013）。
 *
 * 【定】拼错或缺一项就在加载时失败，不等到第一次截图。这组字段决定的是
 * 「图放在请求哪里」「每张图算多少 token」「点击坐标按什么换算」——
 * 任何一项静默落回默认值，都会变成一个不报错的系统性偏差（坐标那一项尤甚：
 * 每一下都点偏，而端点照样 200）。
 */
function parseVision(v: Record<string, unknown>): void {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error("端点能力声明的 vision 必须是对象");
  }
  if (v["imageCarrier"] !== "IN_TOOL_RESULT") {
    throw new Error(`端点能力声明的 vision.imageCarrier 只能是 IN_TOOL_RESULT，收到：${String(v["imageCarrier"])}`);
  }
  if (v["groundingCoordinateSpace"] !== "NORMALIZED_1000") {
    throw new Error(
      `端点能力声明的 vision.groundingCoordinateSpace 只能是 NORMALIZED_1000，收到：${String(v["groundingCoordinateSpace"])}`,
    );
  }
  if (typeof v["countTokensIncludesImages"] !== "boolean") {
    throw new Error("端点能力声明的 vision.countTokensIncludesImages 必须是 boolean");
  }
  const edge = v["preferredScreenshotLongEdgePx"];
  if (typeof edge !== "number" || !Number.isSafeInteger(edge) || edge < 256 || edge > 8192) {
    throw new Error("端点能力声明的 vision.preferredScreenshotLongEdgePx 必须是 256..8192 的整数");
  }
  const t = v["imageTokens"] as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object" || Array.isArray(t)) {
    throw new Error("端点能力声明的 vision.imageTokens 必须是对象");
  }
  for (const key of ["patchPx", "perImageOverhead", "minTokens", "maxTokens"] as const) {
    const value = t[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`端点能力声明的 vision.imageTokens.${key} 必须是非负整数`);
    }
  }
  if ((t["patchPx"] as number) === 0 || (t["minTokens"] as number) > (t["maxTokens"] as number)) {
    throw new Error("端点能力声明的 vision.imageTokens 取值不自洽（patchPx 为 0 或 minTokens > maxTokens）");
  }
}

/**
 * 按端点声明估一张图的 token 数（ADR-0013）。Context 编译与形状适配器共用这一份 ——
 * 两处各写一遍的后果是「预算判定」与「请求计数」对同一张图给出两个数。
 */
export function estimateImageTokens(
  vision: VisionCapability,
  width: number,
  height: number,
): number {
  const t = vision.imageTokens;
  const raw = Math.ceil(width / t.patchPx) * Math.ceil(height / t.patchPx) + t.perImageOverhead;
  return Math.min(t.maxTokens, Math.max(t.minTokens, raw));
}

/**
 * 递归深冻结（M-4，阶段 2）。
 *
 * `Object.freeze` 是**浅**的 —— 冻住 `p` 不妨碍任何人改 `p.tokens.usageFieldMap.x`
 * 或往 `p.sourceEvidenceRefs` 里 push。上一版只冻了第一层 ＋ 三个直接子对象，
 * `errors` 整个没冻，两个数组也没冻。
 *
 * 为什么阶段 2 必须补上（理由和阶段 1 不同）：
 * RunSpec 现在要**落库**。盘上那份是快照，内存那份若还能改，两者就会分叉，
 * 而 §18.3【定】要求 resume 时校验「端点能力声明是否仍与 RunSpec 冻结的一致」——
 * 拿一份能被改的对象去做这个校验，校验本身没有意义。
 */
function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") return value;
  // 循环引用保护：profile 目前是纯 JSON 树，但这个函数会被 RunSpec 复用，
  // 而 RunSpec 将来长出反向引用只是时间问题。
  if (seen.has(value as object)) return value;
  seen.add(value as object);

  for (const key of Reflect.ownKeys(value as object)) {
    const child = (value as Record<PropertyKey, unknown>)[key];
    if (child !== null && typeof child === "object") deepFreeze(child, seen);
  }
  return Object.freeze(value);
}

/**
 * Run 启动时冻结。冻结后的对象进 RunSpec，执行期间不得替换。
 *
 * 先深拷贝再深冻：直接冻 `p` 会把调用方手里那个可复用的 profile 一并冻死，
 * 而 `compose()` 会把同一个 profile 交给 protocol 适配器长期持有。
 */
export function freezeProfile(
  p: EndpointCapabilityProfile,
): EndpointCapabilityProfileSnapshot {
  return deepFreeze(structuredClone(p)) as EndpointCapabilityProfileSnapshot;
}

/**
 * 冻结整个 RunSpec（阶段 2）。
 *
 * 【定】§18.4：Replay 与 resume 使用**冻结的那一份**。这条在阶段 1 只对
 * `endpointProfile` 兑现了一半，`toolSnapshots` / 各 policy / `budgets`
 * 全都还是活对象 —— 而 §18.2 的三条恢复分支判定读的正是 `toolSnapshots`。
 *
 * 返回深拷贝的深冻结版本：调用方传进来的对象不受影响。
 */
export function freezeRunSpec<T>(spec: T): T {
  return deepFreeze(structuredClone(spec));
}

/**
 * confidence = ASSUMED 的字段在被依赖时应产生 SYSTEM_NOTICE（V05 §8.6 不变量 3）。
 * 阶段 1 只做提示，不阻断。
 */
export function warnIfAssumed(p: EndpointCapabilityProfile): string[] {
  if (p.confidence === "PROBED") return [];
  return [
    `端点能力声明 ${p.id} 的 confidence=${p.confidence}，` +
      `其字段未经实测。依赖它做出的判定（协议校验强度、推理块档位、token 口径）都可能是错的。`,
  ];
}

/** 声明的粒度是端点 × 模型，不是平台也不是形状（V05 §8.6 不变量 5）。 */
export function profileMatches(
  p: EndpointCapabilityProfile,
  endpointId: string,
  modelId: string,
): boolean {
  return p.endpointId === endpointId && p.modelId === modelId;
}

/**
 * 只覆盖**会改变 Runtime 行为**的字段的指纹。
 *
 * 不含 `sourceEvidenceRefs` / `observedAt` / `confidence` —— 补一条证据引用、
 * 改一次观测日期不该让昨天的 Run 恢复不了。`_comment_*` 在 `loadProfileFromFile`
 * 里就已经剥掉了。
 *
 * 【定】`vision` 在内（2026-10-03 代码评审 CU-R06）。它是 ADR-0013 新加的一段，而这个函数
 * 当时没跟着改：图像 token 公式或 `countTokensIncludesImages` 改了之后，旧 Run 的 resume
 * 照样放行，接下来的帧按新规则算图像 token —— 预算轴与 Compact 触发点悄悄换了口径。
 * GUI 工具的版本摘要只含坐标约定与截图长边，管不到这两项。
 * 新加一段声明时必须回到这里：漏掉的那一段，resume 时就是一条不被核对的行为。
 */
function behaviorFingerprint(p: EndpointCapabilityProfile): string {
  // 从冻结表与当前表提取同一组行为。旧快照的 protocol/context 还可能带探针观测。
  const behavior = {
    shape: p.shape,
    protocol: {
      supportsThinkingEffort: p.protocol.supportsThinkingEffort,
      validatesToolResultPairing: p.protocol.validatesToolResultPairing,
      honorsDisableParallelToolCalls: p.protocol.honorsDisableParallelToolCalls,
    } satisfies ProtocolEnforcement,
    context: {
      reasoningBlockRule: p.context.reasoningBlockRule,
      historyRotation: p.context.historyRotation,
      hasExplicitBlockCloseEvent: p.context.hasExplicitBlockCloseEvent,
      supportsExplicitCacheBreakpoints: p.context.supportsExplicitCacheBreakpoints,
    } satisfies ContextCapability,
    tokens: p.tokens,
    errors: p.errors ?? null,
    limits: p.limits ?? null,
    vision: p.vision ?? null,
  };
  // JSON 对象的字段顺序没有语义；数组保留原序。
  const canonical = JSON.stringify(behavior, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * §18.3【定】的兑现：resume 前必须校验「当前端点声明是否仍与 RunSpec 冻结的一致」。
 *
 * 入口的主机和模型检查只覆盖当前环境。恢复还要核对当初冻结的身份和行为指纹。
 *
 * 【定】不一致时**抛错，不静默降级**。与 `getRunSpec` 读不到时的处置同理：
 * 「用现在的顶上去」是这条不变量最容易被顺手写出来的破法。
 */
export function assertResumeEndpointMatches(
  frozen: { model: { endpointId: string; modelId: string }; profile: EndpointCapabilityProfileSnapshot },
  current: EndpointCapabilityProfile,
): void {
  const { model, profile } = frozen;

  if (!profileMatches(current, model.endpointId, model.modelId)) {
    throw new Error(
      `拒绝 resume：端点身份与这个 Run 启动时不一致。\n` +
        `  Run 冻结的是   ${model.endpointId} / ${model.modelId}\n` +
        `  当前 compose 的 ${current.endpointId} / ${current.modelId}\n` +
        `换端点或换模型之后恢复一条旧 transcript，协议校验强度、推理块档位、` +
        `token 口径与 §18.2 的三条恢复分支判定都会跟着变，而盘上看不出来。\n` +
        `要么把环境切回原端点，要么用 --list-runs 另起一个新 Run。`,
    );
  }

  if (current.id !== profile.id) {
    throw new Error(
      `拒绝 resume：端点能力声明换了一份。\n` +
        `  Run 冻结的是 ${profile.id}，当前是 ${current.id}。\n` +
        `声明是行为的载体（原则十四），换一份等于换了一套行为。`,
    );
  }

  const was = behaviorFingerprint(profile);
  const now = behaviorFingerprint(current);
  if (was !== now) {
    throw new Error(
      `拒绝 resume：端点能力声明 ${current.id} 的内容自这个 Run 启动后被改过。\n` +
        `  冻结时指纹 ${was}，当前 ${now}（比对 shape 及 protocol / context / tokens / errors / limits / vision 的行为字段，` +
        `探针观测、证据引用与观测日期不计入）。\n` +
        `恢复必须用启动时的那一份声明 —— 用今天的规则去判一条昨天的 transcript，` +
        `同一条记录会走进不同的分支。`,
    );
  }
}

/**
 * 启动前断言：配置的 baseUrl 与加载的端点声明指向同一个端点（U-6）。
 *
 * ── 为什么必须是断言而不是警告 ────────────────────────────────────────
 *
 * 声明错配不会报错，只会**悄悄跑错**：Runtime 拿一份「不校验配对、
 * 推理块可丢、count_tokens 精确」的声明去驱动一个恰恰相反的端点，
 * 表现出来是零星的 400 与莫名其妙的 token 偏差，而根因在启动那一刻就定了。
 *
 * 这与 `credential-guard` 是同一类保护：**在事发前断言，不是事后记录**。
 * 阶段 2 接 DeepSeek 对照端点时，它是第一道闸门。
 */
export function assertProfileMatchesEndpoint(
  p: EndpointCapabilityProfile,
  baseUrl: string,
): void {
  if (!p.expectedBaseUrlHost) return; // 声明没写就没法判，不制造假保护
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`baseUrl 不是合法 URL：${baseUrl}`);
  }
  // 显式端口约束同时适用于默认端口。URL 会把 :443 / :80 归一化为空串，
  // 因此必须先记录声明是否指定了端口，再用同一协议归一化两端。
  const raw = p.expectedBaseUrlHost;
  const bareV6 = !raw.startsWith("[") && raw.split(":").length > 2;
  const declared = bareV6 ? "[" + raw + "]" : raw;
  const explicitPort = /:\d+$/.test(declared);
  let expected: URL;
  try {
    if (/[\s/\\@?#]/.test(declared) || declared.endsWith(":")) throw new Error();
    expected = new URL(url.protocol + "//" + declared);
  } catch {
    throw new Error("端点能力声明的 expectedBaseUrlHost 必须是主机名或主机名加端口");
  }
  const host = url.hostname.replace(/\.$/, "");
  const domain = expected.hostname.replace(/\.$/, "");
  if (explicitPort ? host === domain && url.port === expected.port
    : host === domain || host.endsWith("." + domain)) return;
  throw new Error(
    `端点声明与 baseUrl 不匹配：\n` +
      `  声明 ${p.id}（endpointId=${p.endpointId}）期望主机为或隶属于 "${p.expectedBaseUrlHost}"\n` +
      `  实际 baseUrl 的主机是 "${host}"\n` +
      `声明的粒度是端点 × 模型（§8.6 不变量 5）。拿一份别的端点的声明去驱动这个端点，` +
      `协议校验强度、推理块档位、token 口径三组判定全部会错，而且不会报错，只会悄悄跑错。`,
  );
}

/**
 * 验收项 1：verify:endpoint-profile
 *
 * ══════════════════════════════════════════════════════════════════════
 * 验证：端点差异能否被完全挡在主循环之外？
 *
 * 做法：用 fake-endpoint-profile 构造一个「校验配对 + 推理块需占位」的
 * 虚拟端点 —— 四个真实端点里一个都不是这个组合。
 *
 * 期望：Runtime 行为正确改变，而**主循环代码一个字不动**。
 *
 * 挂了意味着：端点能力声明没有真正落地，换端点仍需改主循环，D-07 白拍。
 * ══════════════════════════════════════════════════════════════════════
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import {
  CollectingTraceSink,
  DEFAULT_CONTEXT_POLICY,
  asId,
  assertProfileMatchesEndpoint,
  compileFrame,
  loadProfileFromFile,
  parseProfile,
  type ContextItem,
  type ContextFrame,
  type EndpointCapabilityProfile,
  type RunId,
} from "@workagent/harness-runtime";
import {
  assertCredentialGoesWhereIntended,
  createAnthropicModelPort,
  createAnthropicProtocol,
  emptyUsage,
  mergeUsage,
  readUsagePartial,
} from "@workagent/shape-anthropic-messages";
import { fakeProfile, strictFakeProfile } from "@workagent/testkit";
import { DEFAULT_TOOLS, compose } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { SimpleRedaction } from "../redaction.js";
import { readEndpointConfig, prepareEndpoint } from "../endpoints.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";

const LOOP_FILES = [
  "packages/harness-runtime/src/loop/run-loop.ts",
  "packages/harness-runtime/src/loop/interrupt/index.ts",
  "packages/harness-runtime/src/context/compile.ts",
  "packages/harness-runtime/src/action/settle-batch.ts",
];

/**
 * `sourceEvidenceRefs` 允许和现有 profile 一样在文件名里使用 `*`，并允许
 * 在源码路径后附 `@YYYY-MM-DD` 表示观测日期。目录本身不做递归 glob；当前
 * 声明的通配符都只覆盖同一个 raw 目录里的多次探针。
 */
function evidenceRefExists(ref: string): boolean {
  const pathRef = ref.replace(/@\d{4}-\d{2}-\d{2}$/, "");
  if (!pathRef.includes("*")) return existsSync(resolve(REPO_ROOT, pathRef));
  const parent = resolve(REPO_ROOT, dirname(pathRef));
  if (!existsSync(parent)) return false;
  const pattern = new RegExp(
    `^${basename(pathRef)
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replaceAll("*", ".*")}$`,
  );
  return readdirSync(parent).some((name) => pattern.test(name));
}

async function main(): Promise<void> {
  banner(
    "验收项 1：端点能力声明是否真正落地",
    "换一个行为完全不同的端点声明，Runtime 行为变而主循环代码不变？",
  );

  section("A. 两份端点声明的差异");
  const real = loadProfileFromFile(
    resolve(REPO_ROOT, "adapters/endpoint-profiles/bailian-anthropic.json"),
  );
  const deepseek = loadProfileFromFile(
    resolve(REPO_ROOT, "adapters/endpoint-profiles/deepseek-anthropic.json"),
  );
  const flash = loadProfileFromFile(
    resolve(REPO_ROOT, "adapters/endpoint-profiles/deepseek-anthropic-flash.json"),
  );
  const fake = strictFakeProfile();

  fact("真实端点 modelId", real.modelId);
  fact("  validatesToolResultPairing", real.protocol.validatesToolResultPairing);
  fact("  reasoningBlockRule", real.context.reasoningBlockRule);
  fact("虚拟端点 modelId", fake.modelId);
  fact("  validatesToolResultPairing", fake.protocol.validatesToolResultPairing);
  fact("  reasoningBlockRule", fake.context.reasoningBlockRule);

  section("A2. .env modelId 选择同模型的独立声明");
  const originalModel = process.env["dashscope_model"];
  let qwen38Config: ReturnType<typeof readEndpointConfig>;
  let qwen37Config: ReturnType<typeof readEndpointConfig>;
  try {
    process.env["dashscope_model"] = "qwen3.8-flash";
    qwen38Config = readEndpointConfig(false, "bailian");
    process.env["dashscope_model"] = "qwen3.7-plus";
    qwen37Config = readEndpointConfig(false, "bailian");
  } finally {
    if (originalModel === undefined) delete process.env["dashscope_model"];
    else process.env["dashscope_model"] = originalModel;
  }
  const qwen38 = loadProfileFromFile(qwen38Config.profilePath);
  const qwen37 = loadProfileFromFile(qwen37Config.profilePath);
  fact("qwen3.8-flash 声明", `${basename(qwen38Config.profilePath)} / ${qwen38.id}`);
  fact("  modelId / confidence", `${qwen38.modelId} / ${qwen38.confidence}`);
  fact("qwen3.7-plus 声明", `${basename(qwen37Config.profilePath)} / ${qwen37.id}`);
  verdict(
    qwen38Config.modelId === "qwen3.8-flash" &&
      qwen38.modelId === qwen38Config.modelId &&
      qwen38.confidence === "ASSUMED" &&
      qwen38.id !== qwen37.id &&
      qwen37Config.modelId === "qwen3.7-plus" &&
      qwen37.modelId === qwen37Config.modelId,
    "配置 qwen3.8-flash 会选中独立的 ASSUMED profile；不会覆盖或冒充 qwen3.7-plus 的 PROBED 声明",
  );

  const configuredModel = process.env.deepseek_model;
  try {
    delete process.env.deepseek_model;
    const defaultEndpoint = readEndpointConfig(false);
    fact("默认端点和模型", [defaultEndpoint.choice, defaultEndpoint.modelId]);
    // 注入 R1：把 DeepSeek fallbackModel 改回旧别名。
    verdict(defaultEndpoint.choice === "deepseek" && defaultEndpoint.modelId === flash.modelId &&
      loadProfileFromFile(defaultEndpoint.profilePath).id === flash.id && !("fieldEvidence" in real),
    "R1 默认读取 DeepSeek Flash 的独立声明，百炼探针文字不进入运行时");
  } finally {
    if (configuredModel !== undefined) process.env.deepseek_model = configuredModel;
  }

  section("A3. 文件声明与注入声明使用同一形状约束");
  const refused: string[] = [];
  for (const shape of [undefined, "OPENAI_CHAT"]) {
    const raw = { ...real, shape };
    const checks = {
      文件: () => parseProfile(raw),
      注入: () => prepareEndpoint(qwen37Config, {
        modelPortOverride: new ScriptedModelPort([]),
        profileOverride: raw as unknown as EndpointCapabilityProfile,
      }),
    };
    for (const [entry, load] of Object.entries(checks)) {
      try {
        load();
      } catch (error) {
        if (String(error).includes("shape")) refused.push(entry + "/" + String(shape));
      }
    }
  }
  fact("拒绝的入口/shape", refused.join("、"));
  // 注入：删除 parseProfile 的 shape 检查，两条入口都会接受错误声明。
  verdict(refused.length === 4, "缺失及未支持的 shape 在文件和显式注入入口都被拒绝");

  const connected = {
    ...qwen37Config, modelId: qwen37.modelId, apiKey: "local-fixture",
    baseUrl: "https://fixture.maas.aliyuncs.com/anthropic",
  };
  const invalidConfigs = [
    { cfg: { ...connected, modelId: "other-model" }, expected: "dashscope_model" },
    { cfg: { ...connected, baseUrl: "https://other.invalid" }, expected: "不匹配，请检查主机" },
  ];
  let rejectedConfigs = 0;
  for (const { cfg, expected } of invalidConfigs) {
    try {
      prepareEndpoint(cfg, { profileOverride: qwen37 });
    } catch (error) {
      const message = (error as Error).message;
      fact("显式声明的连接诊断", message);
      if (message.includes(expected)) rejectedConfigs++;
    }
  }
  const injected = prepareEndpoint({ ...connected, apiKey: "", baseUrl: "" }, {
    profileOverride: fake, modelPortOverride: new ScriptedModelPort([]),
  });
  fact("真实连接拒绝模型/主机错配，注入模型使用的声明", [rejectedConfigs, injected.profile.id]);
  // 注入：传入显式声明时跳过模型一致性检查，错误模型会获准装配。
  verdict(rejectedConfigs === 2 && injected.profile.id === fake.id,
    "真实连接同样校验显式声明的模型与主机，脚本模型无需连接凭证");

  const badFields = [
    { tokens: { ...real.tokens, perRequestBaseTokens: undefined } },
    { tokens: { ...real.tokens, billedInputFormula: "unsupported" } },
    { context: { ...real.context, reasoningBlockRule: "unsupported" } },
    { errors: { discriminators: ["unsupported"] } },
  ];
  const rejectedFields = badFields.filter((fields) => {
    try { parseProfile({ ...real, ...fields }); return false; } catch { return true; }
  });
  fact("无效声明拒绝数", rejectedFields.length);
  // 注入 R2：跳过 perRequestBaseTokens 非负整数校验。
  verdict(rejectedFields.length === 4, "R2 缺失请求底数、非法计费、推理规则和错误分类在加载时拒绝");

  let rejectedHosts = 0;
  try {
    prepareEndpoint({ ...connected, baseUrl: "https://maas.aliyuncs.com.example.test" }, { profileOverride: qwen37 });
  } catch { rejectedHosts++; }
  try {
    assertCredentialGoesWhereIntended({
      endpointId: "fixture", apiKey: "fixture-only", baseUrl: "https://api.anthropic.com:8443",
    });
  } catch { rejectedHosts++; }
  // 注入 R3：凭证断言退回 .host 会把端口当作主机名的一部分。
  verdict(rejectedHosts === 2 && prepareEndpoint(connected, { profileOverride: qwen37 }).profile.id === real.id,
    "R3 校验域名边界和非默认端口，允许声明下的部署子域");

  function matches(expectedBaseUrlHost: string, base: string) {
    try { assertProfileMatchesEndpoint({ ...real, expectedBaseUrlHost }, base); return true; }
    catch { return false; }
  }
  let badLimits = "";
  try { parseProfile({ ...real, limits: null }); } catch (error) { badLimits = String(error); }
  // R2-21 将显式端口判断改回 url.host === declared，默认端口和尾点用例会失败。
  verdict(matches("example.test:443", "https://example.test/v1") &&
    matches("localhost.:8080", "http://localhost:8080") && matches("::1", "http://[::1]/") &&
    matches("localhost:80", "http://localhost.") && !matches("localhost:80", "http://localhost:8080") &&
    !matches("example.test:443", "https://sub.example.test") && badLimits.includes("limits 必须是对象"),
    "R2-21 主机按协议归一化，显式端口仍精确匹配，null 限额返回配置错误");

  const redaction = new SimpleRedaction();
  const prefix = "report-version.2026-12-26".repeat(4_096) + " ";
  const redactionStart = performance.now();
  const clean = redaction.redact(prefix + "review@example.test Bearer TEST+fixture/id==", { profile: "STRICTEST" });
  const elapsed = performance.now() - redactionStart;
  fact("长文本脱敏字节数及毫秒", [Buffer.byteLength(prefix), elapsed.toFixed(2)]);
  // 注入 R4：Bearer 字符集删去 +，测试串会留下尾部。
  verdict(clean.ok && clean.text === prefix + "[REDACTED:email] [REDACTED:bearer_token]" && elapsed < 250,
    "R4 含邮箱的约 100 KiB 路径文本在 250ms 内保留正文、完整脱敏 Bearer");

  const prose = "the bearer of bad news\nUses Bearer authentication for API calls.\n// Bearer\nconst x = 1;\nBearer abc.";
  const literal = redaction.redact(prose, { profile: "STANDARD" });
  const headers = redaction.redact("Authorization: Bearer abc\nbearer\tABCDEFGHIJKLMNOP.", { profile: "STANDARD" });
  // V-03 移除普通文本的令牌长度门槛，会把第一句的 of 当作凭据。
  verdict(literal.ok && literal.text === prose && headers.ok &&
    headers.text === "Authorization: [REDACTED:bearer_token]\n[REDACTED:bearer_token].",
    "V-03 Bearer 保留普通英文和跨行源码，认证头中的短值和独立长值仍脱敏");

  // ── B. protocolRoleOf 的判定必须随声明改变
  section("B. 同一个推理块，两个端点下的协议角色");

  const reasoningItem: ContextItem = {
    kind: "MODEL_REASONING",
    source: { kind: "RUN" },
    trust: "MODEL_GENERATED",
    protocolRole: "ORDINARY",
    content: { type: "reasoning", text: "我先看看目录", signature: "" },
    estimatedTokens: 10,
  };

  const mk = (p: typeof real) =>
    createAnthropicProtocol({
      profile: p,
    });

  const roleReal = mk(real).protocolRoleOf(reasoningItem);
  const roleFake = mk(fake).protocolRoleOf(reasoningItem);

  fact("真实端点判定", roleReal);
  fact("虚拟端点判定", roleFake);
  verdict(
    roleReal === "ORDINARY" && roleFake === "PLACEHOLDER_REQUIRED",
    `协议角色随端点声明改变：${roleReal} → ${roleFake}`,
  );

  section("B2. usageFieldMap 的键真的接到归一化 usage 字段");
  let unknownUsageKeyRejected = false;
  try {
    parseProfile({
      ...deepseek,
      tokens: { ...deepseek.tokens, usageFieldMap: { input: "input_tokens" } },
    } as unknown as Record<string, unknown>);
  } catch {
    unknownUsageKeyRejected = true;
  }
  let fractionalLimitRejected = false;
  try {
    parseProfile({
      ...deepseek,
      limits: { quotaBeforeContextLimit: false, maxContextTokens: 1.5 },
    } as unknown as Record<string, unknown>);
  } catch {
    fractionalLimitRejected = true;
  }
  const deepseekUsage = readUsagePartial(
    { input_tokens: 321, output_tokens: 9 },
    deepseek,
  );
  fact("DeepSeek map", JSON.stringify(deepseek.tokens.usageFieldMap));
  verdict(
    deepseek.tokens.usageFieldMap.inputTokens === "input_tokens" &&
      deepseek.tokens.usageFieldMap.outputTokens === "output_tokens" &&
      deepseekUsage.inputTokens === 321 && deepseekUsage.outputTokens === 9 &&
      unknownUsageKeyRejected && fractionalLimitRejected,
    "DeepSeek 配置使用归一化键且 reader 真正消费；未知 usage 键与非整数 token 上限会在加载时被拒绝",
  );

  const limitedProfile = fakeProfile({
    limits: {
      maxContextTokens: 12_000,
      observedMaxSingleRequestTokens: 10_000,
      quotaBeforeContextLimit: true,
    },
  });
  let invalidRotationRejected = false;
  try {
    parseProfile({ ...flash, context: { ...flash.context, historyRotation: "DROP" } });
  } catch (error) {
    invalidRotationRejected = String(error).includes("historyRotation");
  }
  const localEndpoint = (profileOverride: EndpointCapabilityProfile, contextPolicy?: typeof DEFAULT_CONTEXT_POLICY) =>
    prepareEndpoint(qwen37Config, { profileOverride, contextPolicy, modelPortOverride: new ScriptedModelPort([]) });
  const defaults = [flash, deepseek].map((p) => localEndpoint(p));
  const limits = (p: typeof DEFAULT_CONTEXT_POLICY) =>
    [p.hardInputLimitTokens, p.softInputLimitTokens, p.compactTargetTokens].join("/");
  const smaller = localEndpoint(fakeProfile({ limits: { maxContextTokens: 240_000 } }));
  fact("当前、旧模型名及 240k 夹具的硬限 / 软限 / 目标",
    [...defaults, smaller].map((e) => limits(e.contextPolicy)));
  // 注入：parseProfile 忽略非法换段值，或把 soft 比例从 0.5 改为 0.6。
  verdict(invalidRotationRejected && defaults.every(({ profile, contextPolicy }) =>
    profile.context.historyRotation === "CHECKPOINT" && profile.context.reasoningBlockRule === "VERBATIM_REQUIRED" &&
    profile.limits?.maxContextTokens === 1_000_000 && limits(contextPolicy) === "900000/500000/200000") &&
    limits(smaller.contextPolicy) === "216000/120000/48000",
  "按总窗口比例设置硬限、软限与目标，拒绝非法换段策略");

  const atCount = (tokens: number) => compileFrame([
    { role: "user", origin: "USER", turn: 0, content: [{ type: "text", text: "查看证据" }] },
  ], {
    protocol: createAnthropicProtocol({ profile: flash, countTokensFn: async () => tokens }),
    policy: defaults[0]!.contextPolicy, ids: { next: (prefix) => prefix },
    systemPrompt: "仅核对阈值", executionPrivilege: "SANDBOXED", toolSnapshots: [], fixedOverheadTokens: 0,
    now: 0, timeFactAt: 0, timezone: "Asia/Shanghai", runId: asId<RunId>("run_threshold"),
  });
  const before = await atCount(399_999);
  const at = await atCount(400_000);
  fact("399999 / 400000 的阶段提醒", [before.pressure?.reason ?? "无", at.pressure?.reason]);
  // 注入：contextPressure 用 > 代替 >= 会漏掉 400000 恰好达到提醒线的帧。
  verdict(!!before.frame && !before.pressure && !!at.frame && at.pressure?.reason === "APPROACHING" &&
    !!at.pressure.notice, "1M 端点在 400k 首次触发阶段提醒");

  const explicit = localEndpoint(flash, { ...DEFAULT_CONTEXT_POLICY, hardInputLimitTokens: 75_000 });
  const unknown = localEndpoint(fakeProfile());
  let insufficient = false;
  try {
    localEndpoint(limitedProfile, { ...DEFAULT_CONTEXT_POLICY, reservedOutputTokens: 12_000 });
  } catch (error) {
    insufficient = String(error).includes("预留输出");
  }
  fact("显式限制 / 未声明容量 / 无输入空间时拒绝装配",
    [explicit.contextPolicy.hardInputLimitTokens, unknown.contextPolicy.hardInputLimitTokens, insufficient]);
  // 注入：移除 opts.contextPolicy 的优先级，显式 75k 会变为 900k。
  verdict(limits(explicit.contextPolicy) === "75000/60000/40000" &&
    limits(unknown.contextPolicy) === "100000/60000/40000" && insufficient,
  "显式小窗口与未知容量保持保守值，窗口必须给输入留出空间");
  const limitWs = tempWorkspace();
  const limited = compose({
    dbPath: ":memory:",
    workspaceRoot: limitWs.root,
    approvalDecider: async () => ({ approved: true }),
    trace: new CollectingTraceSink(),
    profileOverride: limitedProfile,
    modelPortOverride: new ScriptedModelPort([{ text: "不调用。", toolCalls: [] }]),
  });
  try {
    const spec = limited.makeRunSpec("端点上限验收");
    const notices = limited.notices.map((notice) => notice.text).join("\n");
    fact("端点限制后的 context hard/soft", `${spec.agentSpec.contextPolicy.hardInputLimitTokens}/${spec.agentSpec.contextPolicy.softInputLimitTokens}`);
    // 注入：端点总窗口不扣预留输出，输入硬限将错误地达到 12000。
    verdict(
      spec.agentSpec.contextPolicy.hardInputLimitTokens === 12_000 - DEFAULT_CONTEXT_POLICY.reservedOutputTokens &&
        spec.agentSpec.contextPolicy.softInputLimitTokens < spec.agentSpec.contextPolicy.hardInputLimitTokens &&
        notices.includes("10000 tokens") &&
        notices.includes("QUOTA_EXHAUSTED"),
      "EndpointLimits 会收紧冻结的上下文策略，并把观测上限与 quota-before-context 处置公开给入口",
    );
  } finally {
    limited.db.close();
    limitWs.cleanup();
  }

  section("B3. 机器可读证据引用仍然落在仓内真实文件上");
  const evidenceRefs = [
    ...real.sourceEvidenceRefs.map((ref) => ({ profile: "bailian", ref })),
    ...deepseek.sourceEvidenceRefs.map((ref) => ({ profile: "deepseek", ref })),
  ];
  const missingEvidenceRefs = evidenceRefs.filter(({ ref }) => !evidenceRefExists(ref));
  fact("检查的 sourceEvidenceRefs", evidenceRefs.length);
  fact(
    "不存在的引用",
    missingEvidenceRefs.map(({ profile, ref }) => `${profile}:${ref}`).join("；") || "（无）",
  );
  verdict(
    evidenceRefs.length > 0 && missingEvidenceRefs.length === 0,
    missingEvidenceRefs.length === 0
      ? "端点声明只引用仍存在的源码或 raw 探针；删除阶段性汇总不会留下机器断链"
      : "端点声明仍指向已删除的证据文件",
  );

  // ── C. validateFrame 的严格度必须随声明改变
  section("C. 「含 tool_call 但缺推理块」的帧，两个端点下的校验结果");

  const frameWithoutReasoning = {
    toolSnapshots: DEFAULT_TOOLS,
    items: [
      { kind: "SYSTEM_INSTRUCTION", content: { type: "text", text: "test" }, estimatedTokens: 2 },
      {
        kind: "MODEL_TOOL_CALL", estimatedTokens: 5,
        content: { type: "tool_call", toolCallId: "t1", name: "list_dir", input: {} },
        protocolRole: "PROTOCOL_GROUP_MEMBER",
      },
      {
        kind: "TOOL_RESULT", estimatedTokens: 1,
        content: { type: "tool_result", toolCallId: "t1", content: "ok", isError: false },
        protocolRole: "PROTOCOL_GROUP_MEMBER",
      },
    ],
    reservedOutputTokens: 1024,
    fixedOverheadTokens: 0,
    liveImages: {},
  } as unknown as ContextFrame;

  const vReal = mk(real).validateFrame(frameWithoutReasoning);
  const vFake = mk(fake).validateFrame(frameWithoutReasoning);

  fact("真实端点 ok", vReal.ok);
  fact("虚拟端点 ok", vFake.ok);
  if (vFake.violations.length > 0) {
    for (const v of vFake.violations) console.log(`     · ${v}`);
  }
  verdict(
    vReal.ok && !vFake.ok,
    "同一个帧，真实端点放行、虚拟端点拒绝 —— 校验强度来自声明而非代码",
  );

  const [system, call, result] = frameWithoutReasoning.items as [ContextItem, ContextItem, ContextItem];
  const invalidPairs = [[call, call, result], [result, call], [call, { ...system, kind: "USER_MESSAGE" as const }, result]];
  const pairing = mk(real);
  const noTools = mk(fakeProfile({ protocol: { honorsDisableParallelToolCalls: true } }))
    .buildRequest({ ...frameWithoutReasoning, toolSnapshots: [] }).body as Record<string, unknown>;
  // 注入 R5：删除重复 tool_call_id 检查。
  verdict(invalidPairs.every((items) => !pairing.validateFrame({ ...frameWithoutReasoning, items }).ok) &&
    !("tool_choice" in noTools), "R5 重复、倒序和错位回执都被拒绝，无工具时不发送 tool_choice");

  const controller = new AbortController();
  const aborting = createAnthropicProtocol({ profile: flash, countTokensFn: async () => {
    controller.abort();
    throw new Error("计数已取消");
  } });
  const cancelled = await aborting.countTokens(frameWithoutReasoning, controller.signal)
    .then(() => false, (error) => error === controller.signal.reason);
  // 注入 R6：删除 countTokens 的 catch 中 throwIfAborted。
  verdict(cancelled, "R6 主动取消的计数不降级为 REMOTE_ERROR");

  let countedMessages: unknown;
  const once = createAnthropicProtocol({ profile: flash, countTokensFn: async (body) => {
    countedMessages = (body as { messages: unknown }).messages;
    return 99_121;
  } });
  const remote = await once.countTokens(frameWithoutReasoning);
  // 注入 R7：删除 counted.set，正式调用就会重新序列化消息。
  verdict(!!countedMessages && (once.buildRequest(frameWithoutReasoning).body as { messages: unknown }).messages === countedMessages,
    "R7 同一帧计数和调用复用已构造的消息数组");
  const fallback = await createAnthropicProtocol({
    profile: flash, countTokensFn: async () => { throw new Error("计数不可用"); },
  }).countTokens(frameWithoutReasoning);
  const noBase = await mk({ ...flash, tokens: { ...flash.tokens, perRequestBaseTokens: 0 } })
    .countTokens(frameWithoutReasoning);
  fact("远端 / 失败回退 / 本地不加底数", [remote.tokens, fallback.tokens, noBase.tokens]);
  // 注入：远程分支再加 perRequestBaseTokens 得到 99205，或本地清零导致回退差值消失。
  verdict(remote.source === "REMOTE" && remote.tokens === 99_121 && remote.baseTokens === 0 &&
    fallback.source === "LOCAL" && fallback.baseTokens === 84 && fallback.tokens - noBase.tokens === 84,
  "仅本地估算包含请求模板底数，远端返回值不重复加 84");

  const invalid = await Promise.all([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, undefined].map(
    (value) => createAnthropicProtocol({ profile: flash, countTokensFn: async () => value })
      .countTokens(frameWithoutReasoning)));
  const unavailable = await mk(qwen38).countTokens(frameWithoutReasoning);
  fact("不支持计数 / 调用报错 / 非法响应", [
    unavailable.fallbackReason, fallback.fallbackReason, invalid.map((n) => n.fallbackReason),
  ]);
  // 注入：把非正判断 <= 0 改为 < 0，零值就会绕过本地估算。
  verdict(remote.fallbackReason === undefined && fallback.fallbackReason === "REMOTE_ERROR" &&
    unavailable.fallbackReason === "UNAVAILABLE" && noBase.fallbackReason === "UNAVAILABLE" &&
    invalid.every((n) => n.fallbackReason === "INVALID_COUNT" && n.source === "LOCAL" &&
      n.tokens === fallback.tokens && n.accuracy === "ESTIMATED"),
  "计数失败分类明确，零、负数、分数、非安全整数和缺失字段均不进入远端计数");

  const ws = tempWorkspace();
  const originalFetch = globalThis.fetch;
  try {
    // 只走 SDK 的计数路径。报错可能包含令牌或请求片段，不能透传这些内容。
    let calls = 0;
    globalThis.fetch = async () => ++calls === 1
      ? Response.json({ error: { message: "PRIVATE_COUNT_ERROR" } }, { status: 400 })
      : Response.json({ detail: "PRIVATE_COUNT_RESPONSE" });
    const c = compose({
      workspaceRoot: ws.root, dbPath: ":memory:", trace: new CollectingTraceSink(),
      approvalDecider: async () => ({ approved: false }), profileOverride: flash,
      modelPortOverride: createAnthropicModelPort({
        baseUrl: "http://127.0.0.1:1", apiKey: "PRIVATE_COUNT_KEY", profile: flash,
      }),
    });
    try {
      const count = () => c.ports.protocol.countTokens(frameWithoutReasoning);
      const error = await count();
      const missing = await count();
      fact("SDK 计数 HTTP 400 / 200 缺字段", [error.fallbackReason, missing.fallbackReason]);
      // 注入：client.ts 将异常吞成 undefined，或 compose.ts 将缺字段重抛，分类就会混淆。
      verdict(calls === 2 && error.fallbackReason === "REMOTE_ERROR" && missing.fallbackReason === "INVALID_COUNT" &&
        !/PRIVATE_COUNT_|input_schema/.test(JSON.stringify([error, missing])),
      "SDK 与装配层保留计数失败类别，不把响应、凭证或工具定义写入诊断");
    } finally { c.db.close(); }
  } finally {
    globalThis.fetch = originalFetch;
    ws.cleanup();
  }

  // ── C2. 前缀缓存断点：system 一个，messages 末尾一个
  section("C2. U-9：cache_control 断点打在哪（前缀缓存的落点）");
  console.log(
    "   【定】断点要打**两个**：tools＋system 这段稳定前缀，以及 **messages 末尾**。\n\n" +
      "   原实现只打前者，理由写在注释里：「会长大的是 messages，而 messages\n" +
      "   每轮都在变，打在那里没有意义」。这条推理在 STRICT_PREFIX 下不成立 ——\n" +
      "   transcript 是**只追加**的，第 N 轮的 messages 是第 N+1 轮的严格前缀。\n" +
      "   「每轮都在变」把「尾部在增长」和「中间被改写」当成了同一件事。\n\n" +
      "   代价是实测的：2026-08-28 办公任务实跑里 `cacheReadInputTokens` 在每个 run 的\n" +
      "   每一次调用上**恒为 3405**（就是 tools＋system 那一段），\n" +
      "   `cacheCreationInputTokens` 恒为 0，而 inputTokens 从 230 涨到 71,334 ——\n" +
      "   对话部分一次都没进过缓存，同一份内容被全价重计了约 5.6 倍。\n",
  );

  const countBreakpoints = (body: unknown): { system: number; messages: number; tail: boolean } => {
    const b = body as {
      system?: unknown;
      messages?: Array<{ content?: Array<Record<string, unknown>> }>;
    };
    const system = Array.isArray(b.system)
      ? (b.system as Array<Record<string, unknown>>).filter((x) => x["cache_control"]).length
      : 0;
    const msgs = b.messages ?? [];
    let messages = 0;
    for (const m of msgs) for (const c of m.content ?? []) if (c["cache_control"]) messages += 1;
    const lastMsg = msgs[msgs.length - 1];
    const lastBlock = lastMsg?.content?.[(lastMsg.content?.length ?? 0) - 1];
    return { system, messages, tail: Boolean(lastBlock?.["cache_control"]) };
  };

  /**
   * 对照组必须显式关掉这个开关。
   * `fakeProfile()` 默认也声明支持显式断点，直接拿它当反例会得到 1/1 ——
   * 那不是「按声明行事」的反证，只是同一个正例跑了两遍。
   */
  const noBreakpoints = {
    ...real,
    context: { ...real.context, supportsExplicitCacheBreakpoints: false },
  };
  const bpReal = countBreakpoints(mk(real).buildRequest(frameWithoutReasoning).body);
  const bpOff = countBreakpoints(mk(noBreakpoints).buildRequest(frameWithoutReasoning).body);

  fact("真实端点：system / messages 上的断点数", `${bpReal.system} / ${bpReal.messages}`);
  fact("真实端点：断点落在 messages 最后一个 block 上", bpReal.tail ? "是" : "否");
  fact("声明不支持显式断点时：断点总数", bpOff.system + bpOff.messages);

  /**
   * 【定】三个方向缺一不可：
   *   · 稳定前缀有断点（system == 1）；
   *   · 增长部分也有断点，且**落在末尾那个 block 上**（tail）——
   *     打在中间等于把后面的内容排除在缓存外；
   *   · 声明不支持时一个都不发 —— 否则「按声明行事」这条就破了。
   */
  const c2Ok =
    bpReal.system === 1 && bpReal.messages === 1 && bpReal.tail && bpOff.system + bpOff.messages === 0;
  verdict(
    c2Ok,
    c2Ok
      ? "断点两个：稳定前缀一个、messages 末尾一个；声明不支持显式断点的端点一个都不发 —— " +
        "会长大的那一半终于也进缓存了"
      : bpReal.messages === 0
        ? "messages 上没有断点 —— 对话部分永远进不了缓存，每轮全价重计"
        : `断点位置不对（system=${bpReal.system} messages=${bpReal.messages} tail=${bpReal.tail}）`,
  );

  // ── D. 端到端：两个端点各跑一遍同样的脚本，主循环代码不得改动
  section("D. 端到端跑三种组合（脚本化模型，不发真实请求）");
  const e2e: Array<{ label: string; terminal: string; errCode?: string }> = [];

  // 第三种组合是关键：虚拟端点 + 模型没给推理块。
  // 真实端点下这完全合法，虚拟端点下主循环必须在发请求前就停下来。
  for (const [label, profile, withReasoning] of [
    ["真实端点声明 ＋ 有推理块", real, true],
    ["虚拟端点声明 ＋ 有推理块", fake, true],
    ["虚拟端点声明 ＋ 无推理块", fake, false],
  ] as const) {
    const ws = tempWorkspace();
    const trace = new CollectingTraceSink();
    try {
      const composed = compose({
        dbPath: ":memory:",
        workspaceRoot: ws.root,
        approvalDecider: async () => ({ approved: true }),
        trace,
        profileOverride: profile,
        modelPortOverride: new ScriptedModelPort([
          {
            ...(withReasoning ? { reasoning: "我先看看目录" } : {}),
            toolCalls: [{ toolCallId: "t1", name: "list_dir", input: { path: "." } }],
          },
          { text: "看完了，目录是空的。", toolCalls: [] },
        ]),
      });

      const gen = composed.runtime.start(composed.makeRunSpec("看看目录"));
      let r = await gen.next();
      while (!r.done) r = await gen.next();

      const frames = trace.byType("ContextFrameCompiled");
      const errs = trace.byType("RuntimeErrorOccurred");
      fact(
        `${label}`,
        `${r.value.terminal.reason} / ${r.value.outcome?.kind ?? "未结算"}，编帧 ${frames.length} 次` +
          (errs.length > 0 ? `，错误 ${errs[0]!.payload.error.code}` : ""),
      );
      e2e.push({ label, terminal: r.value.terminal.reason, errCode: errs[0]?.payload.error.code });
    } catch (err) {
      fact(`${label} → 异常`, (err as Error).message.slice(0, 100));
    } finally {
      ws.cleanup();
    }
  }

  // ── E. token 口径：两段式 usage 的合并
  section("E. 流式 usage 分两段到达时，计费口径是否守得住");
  console.log(
    "   Anthropic 形状把 usage 拆在两处发：message_start 给 input ＋ cache 两项，\n" +
      "   message_delta 通常只给累计 output。把缺失字段补 0 再整体覆盖，\n" +
      "   就会用后一条抹掉前一条 —— §19.3 的计费公式和 maxInputTokens 预算同时归零。",
  );

  const startUsage = readUsagePartial(
    { input_tokens: 192, cache_read_input_tokens: 256, cache_creation_input_tokens: 0, output_tokens: 1 },
    real,
  );
  // 真实的 message_delta：只有 output_tokens 这一个字段。
  const deltaUsage = readUsagePartial({ output_tokens: 65 }, real);
  const mergedUsage = mergeUsage(mergeUsage(emptyUsage(), startUsage, real), deltaUsage, real);

  fact("message_delta 携带的字段", Object.keys(deltaUsage).join(", ") || "（无）");
  fact("合并后 inputTokens", mergedUsage.inputTokens);
  fact("合并后 cacheReadInputTokens", mergedUsage.cacheReadInputTokens ?? 0);
  fact("合并后 outputTokens", mergedUsage.outputTokens);
  fact("合并后 billedInputTokens", mergedUsage.billedInputTokens);
  fact("端点声明的计费公式", real.tokens.billedInputFormula);

  // 实测口径：input 192 ＋ cache_read 256 = 448（p4 探针 0.00% 误差那一行）
  const usageOk =
    mergedUsage.inputTokens === 192 &&
    mergedUsage.outputTokens === 65 &&
    mergedUsage.billedInputTokens === 448;
  verdict(
    usageOk,
    usageOk
      ? "只覆盖实际出现的字段：output 被更新，input / cache 未被抹掉，" +
        "billedInputTokens = 192 ＋ 256 = 448（与 Spike 0 实测一致）"
      : `usage 合并出错：input=${mergedUsage.inputTokens} output=${mergedUsage.outputTokens} ` +
        `billed=${mergedUsage.billedInputTokens}，期望 192 / 65 / 448`,
  );

  // ── F. 判据：主循环代码里有没有端点特定的东西
  /**
   * 这一段原来是「跑前取一次主循环文件的哈希、跑完再取一次，必须一致」。
   *
   * **那条判据物理上不可能失败** —— 同一个进程、同一批文件、中间没有任何写入。
   * 它常年打绿勾，而印出的那句「主循环文件字节未变」是一条自证的证据。
   * 在一个把「证据先于冻结」写进原则十三的项目里，自证的证据比没有证据更坏。
   *
   * 换成有判别力的形式：在运行时直接执行边界 2 与边界 3 ——
   * 主循环四个文件里不得出现端点名，`run-loop.ts` 里不得有非注释的 `profile.`。
   * 这才是「端点差异被挡在主循环之外」这句话的机械判据，而且它会真的翻红。
   */
  section("F. 主循环代码里有没有端点特定的东西");
  const violations: string[] = [];
  for (const f of LOOP_FILES) {
    const hits = scanBoundary(readFileSync(resolve(REPO_ROOT, f), "utf8"), f);
    fact(f.replace("packages/harness-runtime/src/", ""), hits.length === 0 ? "干净" : hits.join("; "));
    violations.push(...hits);
  }
  const fp = fingerprint();
  fact("主循环文件指纹", LOOP_FILES.map((f) => fp[f]).join(" "));

  const e2eDiffers =
    e2e[0]?.terminal === "COMPLETED" &&
    e2e[2]?.terminal === "MODEL_ERROR" &&
    e2e[2]?.errCode === "CONTEXT_PROTOCOL_INVALID";
  verdict(
    e2eDiffers,
    e2eDiffers
      ? "同一份脚本、同一份主循环代码，仅换端点声明 → 一个跑完、一个在发请求前就停下"
      : "端到端行为未随端点声明改变 —— 声明可能没被真正消费",
  );
  const boundaryOk = violations.length === 0 && roleFake === "PLACEHOLDER_REQUIRED" && !vFake.ok;
  verdict(
    boundaryOk,
    boundaryOk
      ? "端点行为是数据不是代码：换声明改变了 Runtime 行为，而主循环代码里既无端点名、也不读端点声明"
      : `边界被破坏：${violations.join("; ") || "端点声明未改变协议角色或校验强度"}`,
  );

  section("这条验收项的意义");
  console.log(
    "   Spike 0 第三轮把第二轮的十条结论重测了一遍，六条只在原端点成立。\n" +
      "   如果那些结论以 if (provider === 'x') 的形式散在代码里，换端点就是一次全局重构。\n" +
      "   本项验证的就是「它们确实以数据形式存在」。",
  );
  console.log();
}

/**
 * 边界 2 与边界 3 的运行时执行。
 *
 * 【定】必须区分注释与真实依赖 —— CLAUDE.md 记着这条：`run-loop.ts` 里
 * `profile.` 有三处命中，全是注释（在解释「为什么这里不能读端点声明」）。
 * 判据要是不认注释，它就会为了自己能通过而逼人删掉那些解释。
 */
function scanBoundary(src: string, file: string): string[] {
  const out: string[] = [];
  const lines = src.split("\n");
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    // 边界 2：端点名不进 Runtime 代码。
    for (const name of ["dashscope", "deepseek", "bailian"]) {
      if (raw.toLowerCase().includes(name)) out.push(`${file}:${i + 1} 出现端点名 ${name}`);
    }
    // 边界 3：主循环不读端点能力声明。
    if (file.endsWith("run-loop.ts") && /\bprofile\.\w/.test(raw)) {
      out.push(`${file}:${i + 1} 读取了端点声明（profile.）`);
    }
  }
  return out;
}

function fingerprint(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of LOOP_FILES) {
    out[f] = createHash("sha256")
      .update(readFileSync(resolve(REPO_ROOT, f)))
      .digest("hex")
      .slice(0, 16);
  }
  return out;
}

void runVerify(main);

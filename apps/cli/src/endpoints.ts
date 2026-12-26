/** 端点 × 模型决定能力声明，真实调用在装配前校验主机与凭证。 */
import { config as loadDotenv } from "dotenv";
import { resolve } from "node:path";
import {
  assertProfileMatchesEndpoint, DEFAULT_CONTEXT_POLICY, loadProfileFromFile,
  isThinkingEffort, type ThinkingEffort, parseProfile, warnIfAssumed, type EndpointCapabilityProfile, type RuntimePorts,
} from "@workagent/harness-runtime";
import { assertCredentialGoesWhereIntended } from "@workagent/shape-anthropic-messages";
import type { ComputerUseConfig } from "@workagent/tools-computer";
import { REPO_ROOT } from "./paths.js";

export function loadEnv(): void {
  loadDotenv({ path: resolve(REPO_ROOT, ".env"), quiet: true, override: true });
}

export interface EndpointConfig {
  choice: EndpointChoice;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  profilePath: string;
  /** 当前端点已有独立能力声明的模型；未知模型仍由 M-5 在真实请求前挡下。 */
  supportedModelIds: string[];
}

export function selectEffort(profile: EndpointCapabilityProfile, value: unknown): ThinkingEffort | undefined {
  if (!profile.protocol.supportsThinkingEffort) {
    if (value !== undefined) throw new Error("当前模型不支持选择思考档位");
    return undefined;
  }
  if (value === undefined) return "high";
  if (!isThinkingEffort(value)) throw new Error("思考档位只能是 off、low、high、max");
  return value;
}

export type EndpointChoice = "bailian" | "deepseek";

interface EndpointSelectionSpec {
  label: string;
  endpointId: string;
  urlKey: string;
  keyKey: string;
  modelKey: string;
  fallbackModel: string;
  fallbackProfile: string;
  profileByModel: Readonly<Record<string, string>>;
}

export const ENDPOINT_SELECTIONS: Readonly<Record<EndpointChoice, EndpointSelectionSpec>> = {
  deepseek: {
    label: "DeepSeek",
    endpointId: "ep_deepseek_anthropic",
    urlKey: "deepseek_base_url_Anthropic",
    keyKey: "deepseek_api_key",
    modelKey: "deepseek_model",
    fallbackModel: "deepseek-flash",
    fallbackProfile: "deepseek-anthropic-flash.json",
    profileByModel: {
      "deepseek-v4-flash": "deepseek-anthropic.json",
      /**
       * ADR-0013 起登记。V4.1-Flash 是根 `.env` 实际配置的模型，且是 computer use
       * 的两个目标模型之一（它的 vision 组来自 Spike 1 实测）。此前没有登记，
       * `--endpoint deepseek` 会在启动时被 M-5 拒绝。
       */
      "deepseek-flash": "deepseek-anthropic-flash.json",
    },
  },
  bailian: {
    label: "百炼",
    endpointId: "ep_bailian_anthropic",
    urlKey: "dashscope_base_url_Anthropic",
    keyKey: "dashscope_api_key",
    modelKey: "dashscope_model",
    fallbackModel: "qwen3.7-plus",
    fallbackProfile: "bailian-anthropic.json",
    profileByModel: {
      "qwen3.7-plus": "bailian-anthropic.json",
      "qwen3.8-flash": "bailian-anthropic-qwen38flash.json",
    },
  },
};

export const endpointChoices = Object.keys(ENDPOINT_SELECTIONS) as EndpointChoice[];

function resolveEndpointProfilePath(
  choice: EndpointChoice,
  modelId: string,
): string {
  const spec = ENDPOINT_SELECTIONS[choice];
  const profile = spec.profileByModel[modelId] ?? spec.fallbackProfile;
  return resolve(REPO_ROOT, "adapters/endpoint-profiles", profile);
}

export function parseEndpointArg(argv: string[], fallback: EndpointChoice = "deepseek"): EndpointChoice {
  const i = argv.indexOf("--endpoint");
  const raw = i >= 0 ? argv[i + 1] : undefined;
  if (raw === undefined) return fallback;
  if (raw !== "bailian" && raw !== "deepseek") {
    throw new Error(
      `--endpoint 只能是 deepseek 或 bailian，` +
        `收到：${raw}`,
    );
  }
  return raw;
}

export function readEndpointConfig(
  requireCredentials = true,
  choice: EndpointChoice = "deepseek",
): EndpointConfig {
  const spec = ENDPOINT_SELECTIONS[choice];

  const baseUrl = process.env[spec.urlKey] ?? "";
  const apiKey = process.env[spec.keyKey] ?? "";
  const modelId = process.env[spec.modelKey] ?? spec.fallbackModel;
  const cfg = {
    choice,
    baseUrl,
    apiKey,
    modelId,
    profilePath: resolveEndpointProfilePath(choice, modelId),
    supportedModelIds: Object.keys(spec.profileByModel),
  };
  if (requireCredentials) requireEndpointFields(cfg);
  return cfg;
}

/**
 * baseUrl 里只取 host，供入口打印诊断用。
 *
 * 【定】两个入口共用这一份。完整 URL 的路径里有时带部署标识，
 * 而这一行会被贴进 issue 与评测报告；key 一个字都不出现（§22.3）。
 */
export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl ? "（无法解析的 baseUrl）" : "（未配置）";
  }
}

export interface Notice {
  text: string;
  detail?: string;
}

/** 可直接展示给用户的配置诊断。消息只带字段名、声明身份和修复线索。 */
export class EndpointConfigError extends Error {}

function requireEndpointFields(cfg: EndpointConfig): void {
  const spec = ENDPOINT_SELECTIONS[cfg.choice];
  const missing = [];
  if (!cfg.baseUrl.trim()) missing.push(spec.urlKey);
  if (!cfg.apiKey.trim()) missing.push(spec.keyKey);
  if (missing.length) throw new EndpointConfigError(`${spec.label}：根 .env 缺少 ${missing.join("、")}`);
}

export function requireVision(profile: EndpointCapabilityProfile) {
  if (!profile.vision) {
    throw new EndpointConfigError(`端点声明 ${profile.id}（${profile.modelId}）没有 vision 能力；当前桌面工具要求模型支持视觉。`);
  }
  return profile.vision;
}

export interface PreparedEndpoint {
  cfg: EndpointConfig;
  profile: EndpointCapabilityProfile;
  contextPolicy: typeof DEFAULT_CONTEXT_POLICY;
  notices: Notice[];
}

function readSelectedProfile(cfg: EndpointConfig, override?: EndpointCapabilityProfile) {
  const profile = override ? parseProfile({ ...override }) : loadProfileFromFile(cfg.profilePath);
  const spec = ENDPOINT_SELECTIONS[cfg.choice];
  const modelMismatch = cfg.modelId !== profile.modelId
    ? `${spec.label}：检查 .env 的 ${spec.modelKey}，可选模型为 ${cfg.supportedModelIds.join("、")}。`
    : undefined;
  return { profile, modelMismatch };
}

/** 真实连接先核对本机配置，再核对声明和凭证目的地。注入的 ModelPort 自行管理连接。 */
function readConnectedProfile(cfg: EndpointConfig, override?: EndpointCapabilityProfile) {
  requireEndpointFields(cfg);
  const selected = readSelectedProfile(cfg, override);
  const { profile, modelMismatch } = selected;
  const spec = ENDPOINT_SELECTIONS[cfg.choice];
  if (modelMismatch) throw new EndpointConfigError(modelMismatch);
  if (!URL.canParse(cfg.baseUrl)) {
    throw new EndpointConfigError(`${spec.label}：.env 的 ${spec.urlKey} 不是合法 URL。`);
  }
  try {
    assertProfileMatchesEndpoint(profile, cfg.baseUrl);
  } catch {
    throw new EndpointConfigError(`${spec.label}：.env 的 ${spec.urlKey} 与声明 ${profile.id} 不匹配，请检查主机（预期 ${profile.expectedBaseUrlHost}）。`);
  }
  try {
    assertCredentialGoesWhereIntended({ ...cfg, endpointId: profile.endpointId });
  } catch {
    throw new EndpointConfigError(`${spec.label}：${spec.keyKey} 的凭证类型与 ${spec.urlKey} 的目标不匹配。`);
  }
  return selected;
}

interface EndpointOptions {
  profileOverride?: EndpointCapabilityProfile;
  modelPortOverride?: RuntimePorts["model"];
  computer?: { config: ComputerUseConfig };
  contextPolicy?: typeof DEFAULT_CONTEXT_POLICY;
}

/** 分支预检与实际装配必须选中同一端点。脚本模型默认允许省略推理块。 */
export function resolveEndpoint(opts: EndpointOptions & {
  endpoint?: EndpointChoice; preparedEndpoint?: PreparedEndpoint;
}): PreparedEndpoint {
  if (opts.preparedEndpoint) return opts.preparedEndpoint;
  loadEnv();
  const choice = opts.endpoint ?? (opts.modelPortOverride ? "bailian" : "deepseek");
  return prepareEndpoint(readEndpointConfig(false, choice), opts);
}

export function prepareEndpoint(cfg: EndpointConfig, opts: EndpointOptions): PreparedEndpoint {
  const { profile, modelMismatch } = opts.modelPortOverride
    ? readSelectedProfile(cfg, opts.profileOverride)
    : readConnectedProfile(cfg, opts.profileOverride);
  if (opts.computer && opts.computer.config.level !== "off") requireVision(profile);
  const endpointContextLimit = profile.limits?.maxContextTokens;
  const contextPolicy = (() => {
    if (endpointContextLimit === undefined) return opts.contextPolicy ?? DEFAULT_CONTEXT_POLICY;
    // 按声明总窗口分配本地预算，预留 10% 给输出和估算误差。实需预留更大时继续收紧。
    // 显式小窗口保留独立的软限和整理目标，不能因换模型而自动扩大。
    const requested = opts.contextPolicy ?? {
      ...DEFAULT_CONTEXT_POLICY,
      hardInputLimitTokens: Math.floor(endpointContextLimit * 0.9),
      softInputLimitTokens: Math.floor(endpointContextLimit * 0.5),
      compactTargetTokens: Math.floor(endpointContextLimit * 0.2),
    };
    const hard = Math.min(requested.hardInputLimitTokens, endpointContextLimit - requested.reservedOutputTokens);
    if (hard <= 0) {
      throw new EndpointConfigError("端点上下文窗口不足以容纳预留输出和输入");
    }
    const ratio = Math.min(1, hard / requested.hardInputLimitTokens);
    return {
      ...requested,
      hardInputLimitTokens: hard,
      softInputLimitTokens: Math.max(1, Math.floor(requested.softInputLimitTokens * ratio)),
      compactTargetTokens: Math.max(1, Math.floor(requested.compactTargetTokens * ratio)),
    };
  })();
  const notices: Notice[] = [
    // 这两条本来就是一句话，没有可折叠的第二层 —— 只填 text。
    ...warnIfAssumed(profile).map((text) => ({ text })),
    ...(modelMismatch && !opts.profileOverride ? [{ text: modelMismatch }] : []),
    ...(endpointContextLimit !== undefined
      ? [{
          text:
            `端点声明的总窗口为 ${endpointContextLimit} tokens，预留输出 ${contextPolicy.reservedOutputTokens}，` +
            `输入软限 ${contextPolicy.softInputLimitTokens}，硬限 ${contextPolicy.hardInputLimitTokens}，` +
            `整理目标 ${contextPolicy.compactTargetTokens}。`,
        }]
      : []),
    ...(profile.limits?.observedMaxSingleRequestTokens !== undefined
      ? [{
          text:
            `端点探针已观察到的最大单请求为 ` +
            `${profile.limits.observedMaxSingleRequestTokens} tokens（这是观测值，不冒充硬上限）。`,
        }]
      : []),
    ...(profile.limits?.quotaBeforeContextLimit
      ? [{
          text:
            "端点声明配额可能先于上下文窗口耗尽；QUOTA_EXHAUSTED 需要补充配额或换端点，压缩上下文无效。",
        }]
      : []),
  ];
  return { cfg, profile, contextPolicy, notices };
}

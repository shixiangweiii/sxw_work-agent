import {
  ENDPOINT_SELECTIONS,
  EndpointConfigError,
  endpointChoices,
  loadEnv, selectEffort,
  prepareEndpoint,
  readEndpointConfig,
  type EndpointChoice,
  type PreparedEndpoint,
} from "../../cli/src/endpoints.js";
import { type ComposeOptions } from "../../cli/src/compose.js";

import type { UiModelOption } from "../../web-api.js";

/** 配置只在服务启动时读取。浏览器拿到的 options 与含凭证的装配数据分开保存。 */
export class ModelCatalog {
  readonly options: (UiModelOption & { endpoint: EndpointChoice })[] = [];
  private readonly prepared = new Map<EndpointChoice, PreparedEndpoint>();

  constructor(
    readonly defaultEndpoint: EndpointChoice,
    overrides: Pick<ComposeOptions, "modelPortOverride" | "profileOverride" | "computer" | "contextPolicy"> = {},
    readConfig = readEndpointConfig,
  ) {
    loadEnv();
    for (const endpoint of endpointChoices) {
      const cfg = readConfig(false, endpoint);
      const definition = ENDPOINT_SELECTIONS[endpoint];
      const label = definition.label;
      try {
        const binding = prepareEndpoint(cfg, overrides);
        this.prepared.set(endpoint, binding);
        this.options.push({
          endpoint, label, modelId: binding.profile.modelId, available: true,
          supportsThinkingEffort: binding.profile.protocol.supportsThinkingEffort,
          profileId: binding.profile.id, confidence: binding.profile.confidence, notices: binding.notices,
        });
      } catch (error) {
        // 普通异常可能含本机路径或配置原文，只有经过脱敏的诊断可以展示。
        const reason = error instanceof EndpointConfigError ? error.message
          : `${label}：无法加载模型能力声明，请检查 ${definition.modelKey} 对应的声明文件。`;
        if (endpoint === defaultEndpoint) throw new EndpointConfigError(reason, { cause: error });
        this.options.push({ endpoint, label, modelId: cfg.modelId, available: false, reason });
      }
    }
  }

  get(endpoint: EndpointChoice): PreparedEndpoint {
    const binding = this.prepared.get(endpoint);
    if (!binding) throw new Error("所选模型不可用");
    return binding;
  }

  select(raw: unknown) {
    if (typeof raw !== "object" || raw === null || !("endpoint" in raw) || !("modelId" in raw)) {
      throw new Error("modelSelection 需要端点和模型名");
    }
    const option = this.options.find((o) => o.endpoint === raw.endpoint && o.modelId === raw.modelId);
    if (!option?.available) throw new Error(option?.reason ?? "模型选择已失效，请刷新后重新选择");
    const thinkingEffort = selectEffort(this.get(option.endpoint).profile,
      "thinkingEffort" in raw ? raw.thinkingEffort : undefined);
    return { endpoint: option.endpoint, thinkingEffort };
  }

  forResume(endpointId: string, modelId: string): EndpointChoice {
    for (const [endpoint, { profile }] of this.prepared) {
      if (profile.endpointId === endpointId && profile.modelId === modelId) return endpoint;
    }
    const configured = this.options.find((o) => ENDPOINT_SELECTIONS[o.endpoint].endpointId === endpointId);
    if (configured && configured.modelId !== modelId) {
      throw new Error(`无法恢复：${configured.label} 的模型已从 ${modelId} 改为 ${configured.modelId}。`);
    }
    if (configured && !configured.available) throw new Error(`无法恢复：${configured.reason}`);
    throw new Error(`无法恢复：启动时使用的模型 ${endpointId} / ${modelId} 在当前配置中不可用。`);
  }
}

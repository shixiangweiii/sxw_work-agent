import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../paths.js";
import { type ComposeOptions } from "../../compose.js";
import { type EndpointChoice } from "../../endpoints.js";
import { ModelCatalog } from "../../../../workagent-service/src/model-catalog.js";

/** 两个回环地址各有独立声明，走生产的 URL 校验、客户端和协议装配。 */
export function loopbackModelCatalog(
  root: string,
  defaultEndpoint: EndpointChoice,
  urls: Record<EndpointChoice, string>,
  options: {
    missingKey?: EndpointChoice;
    unsupportedShape?: EndpointChoice;
    textOnly?: boolean;
    drift?: boolean;
    computer?: ComposeOptions["computer"];
  } = {},
): ModelCatalog {
  return new ModelCatalog(defaultEndpoint, { computer: options.computer }, (_, endpoint = defaultEndpoint) => {
    const bailianFile = options.textOnly ? "bailian-anthropic.json" : "bailian-anthropic-qwen38flash.json";
    const file = endpoint === "bailian" ? bailianFile : "deepseek-anthropic-flash.json";
    const profile = JSON.parse(readFileSync(join(REPO_ROOT, "adapters/endpoint-profiles", file), "utf8"));
    if (options.drift && endpoint === "bailian") {
      profile.protocol.validatesToolResultPairing = !profile.protocol.validatesToolResultPairing;
    }
    if (options.unsupportedShape === endpoint) profile.shape = "OPENAI_CHAT";
    profile.expectedBaseUrlHost = new URL(urls[endpoint]).host;
    const profilePath = join(root, file);
    writeFileSync(profilePath, JSON.stringify(profile));
    return {
      choice: endpoint, modelId: profile.modelId, baseUrl: urls[endpoint], apiKey: options.missingKey === endpoint ? "" : "local-fixture",
      profilePath, supportedModelIds: [profile.modelId],
    };
  });
}

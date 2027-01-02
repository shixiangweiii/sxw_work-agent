/** 持久工作区和短租约的协议不同。用装配出的快照和 Resolver 生成验收动作。 */
import { asId, validateAndNormalize, type PreparedAction } from "@workagent/harness-runtime";
import type { CloudSandboxRuntime } from "@workagent/tools-cloud-sandbox";

export function nasAction(runtime: CloudSandboxRuntime, root: string, raw: Record<string, unknown>): PreparedAction {
  const { definition } = runtime.snapshots[0]!;
  const validation = validateAndNormalize(raw, definition.inputSchema, definition.name);
  if (!validation.ok || definition.effectResolution.kind !== "RESOLVER") throw new Error("工作区工具契约异常");
  const ref = definition.effectResolution.resolverRef;
  const resolver = runtime.resolvers.get(ref.id + "@" + ref.version)!;
  const normalizedInput = validation.normalized!;
  return {
    id: asId("act_nas"), runId: asId("run_nas"), batchId: asId("batch_nas"), batchIndex: 0,
    toolCallId: "nas", toolName: definition.name, normalizedInput, inputDigest: "fixture",
    resolvedEffect: resolver.resolve(normalizedInput, root),
  };
}

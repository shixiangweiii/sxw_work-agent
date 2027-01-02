/**
 * register_artifact 【机制工具】
 * 服务的机制是交付复核和补登记。不做它会怎样？模型可能重写已完成的文件或重复执行外部命令。
 */
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  asId, DeclarativeEffectResolver, digest, fileLogicalId, makeError,
  type JsonValue, type PreparedAction, type ToolDefinition, type ToolExecutionContext,
  type ToolExecutionOutcome, type ToolSnapshot, type TrustedEffectResolver,
} from "@workagent/harness-runtime";
import { artifactKindOf, CommonArtifactChecker } from "../artifact-checks/index.js";
import { isInsideWorkspace, isProtectedFile, openSingleLinkFile, readStableBytes, resolveToolPath, textFileInputRefusal } from "../fs/fs-common.js";
import { resolveReadTarget } from "../fs/read-guard.js";

const resolverRef = { id: "artifact-registration", version: "1.1.0" };
export const ARTIFACT_RESOLVER_KEY = resolverRef.id + "@" + resolverRef.version;

const definition: ToolDefinition = {
  id: asId("tool_register_artifact"), version: "1.2.0", name: "register_artifact",
  registrationPathField: "path",
  description: "只读复核工作区文件。默认仅能补登记本次已核验写入的同版本，不能认领无来源的旧文件。" +
    "只查已有文件用 verify_only=true，不会登记。不得为登记重跑同步、发送等操作。",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["path"],
    properties: {
      path: { type: "string", description: "工作区内普通文件路径" },
      verify_only: { type: "boolean", description: "仅查当前文件的摘要和结构，不要求补登记" },
      source_hash: { type: "string", description: "仅采用本次已登记交付的外部修改时，填复核得到的 64 位十六进制 sourceHash" },
      adopt_reason: { type: "string", description: "与 source_hash 同传，说明为何保留外部修改，须用户逐次确认。不能与 verify_only=true 同用" },
    },
  },
  effectResolution: { kind: "RESOLVER", resolverRef },
  redaction: { profile: "STANDARD" },
  idempotency: { isIdempotent: true, isReadOnly: true },
  timeoutPolicy: { timeoutMs: 30_000 },
  progressReporting: { mode: "NONE" },
  // 未进入处理器的拒批、越界也必须留下缺口。实际执行后，声明是否补齐另由登记事实判定。
  verification: { mode: "NONE", requiredForSuccess: true },
  recoveryObservation: { requiresPreFingerprint: false },
};

export const registerArtifactSnapshot: ToolSnapshot = { definition, version: definition.version, toolId: definition.id };

type Input = { path: string; verify_only?: boolean; source_hash?: string; adopt_reason?: string };

/** 两端共用一个判断。输入保持原样供审批绑定，摘要比较时才转换大小写。 */
function validAdoption(input: Input): input is Input & { source_hash: string; adopt_reason: string } {
  return !input.verify_only && typeof input.adopt_reason === "string" && !!input.adopt_reason.trim() &&
    typeof input.source_hash === "string" && /^[0-9a-f]{64}$/iu.test(input.source_hash);
}

export class ArtifactEffectResolver implements TrustedEffectResolver {
  resolve(input: JsonValue, root: string) {
    const effect = new DeclarativeEffectResolver().resolve({
      kind: "DECLARATIVE",
      rule: { pointer: "/path", scopeKind: "FILE", effectType: "READ", operation: "verify", reversibility: "REVERSIBLE" },
    }, input, root);
    if (effect.riskFacts.includes("OUTSIDE_WORKSPACE")) {
      effect.refusal = makeError({
        code: "ARTIFACT_OUTSIDE_WORKSPACE", source: "POLICY", category: "AUTHORIZATION",
        retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NO_EFFECT",
        safeMessage: "只允许核验当前工作区内的文件，工作区外的文件不可登记。",
      });
      return effect;
    }
    const params = input as Input;
    if (params.adopt_reason !== undefined || params.source_hash !== undefined) {
      if (!validAdoption(params)) {
        effect.invalidInput = "采用外部修改须同时提供 64 位十六进制 source_hash 和非空 adopt_reason，且不得设置 verify_only=true。";
        effect.declaredArtifact = { path: params.path, role: "DELIVERABLE" };
        return effect;
      }
      effect.humanApproval = {
        summary: "采用已登记交付物的外部修改，只更新登记，不改文件",
        details: [effect.scope.value, "SHA-256 " + params.source_hash, "理由 " + JSON.stringify(params.adopt_reason)],
      };
      effect.digest = digest(JSON.stringify([effect.digest, input]));
    }
    return effect;
  }
}

/** 复核路径不随执行特权放宽。检查整个目录链和已打开的描述符，限制读量并拒绝链接与特殊文件。 */
export async function readArtifactFile(path: string, ctx: ToolExecutionContext) {
  const target = resolveToolPath(ctx.workspaceRoot, path);
  if (textFileInputRefusal({ path }) || !isInsideWorkspace(ctx.workspaceRoot, target) ||
      isProtectedFile(ctx.protectedFiles, target)) throw new Error("交付物必须位于工作区内且不受保护");
  const actual = await resolveReadTarget(target);
  if (typeof actual !== "string") throw new Error("受保护的路径不可用于交付");
  const key = fileLogicalId(ctx.workspaceRoot, target);
  if (actual !== resolve(await realpath(ctx.workspaceRoot), key)) throw new Error("不能通过链接交付");
  const handle = await openSingleLinkFile(actual);
  try {
    const info = await handle.stat();
    if (info.size > 256 * 1024 * 1024) throw new Error("超过 256 MiB 登记上限");
    const content = await readStableBytes(handle, info.size, ctx.signal);
    const after = await handle.stat();
    if (!content || info.ctimeMs !== after.ctimeMs || after.nlink !== 1 || await realpath(target) !== actual) {
      throw new Error("读取期间文件发生变化");
    }
    return { key, content, contentHash: createHash("sha256").update(content).digest("hex") };
  } finally {
    await handle.close();
  }
}

export async function executeRegisterArtifact(
  input: Input, action: PreparedAction, ctx: ToolExecutionContext,
): Promise<ToolExecutionOutcome> {
  const { path, source_hash, adopt_reason, verify_only } = input;
  const adopting = source_hash !== undefined || adopt_reason !== undefined;
  const refused = (message: string): ToolExecutionOutcome => ({
    ok: false, output: "", sideEffectState: "NO_EFFECT", goalEvidence: "NEGATIVE",
    ...(!verify_only && { completionSignal: { kind: "MISSING_DELIVERY", detail: path } }),
    error: makeError({
      code: "ARTIFACT_NOT_REGISTERED", source: "TOOL_HANDLER", category: "VALIDATION",
      sideEffectState: "NO_EFFECT", retryability: "AFTER_REOBSERVATION", safeMessage: message,
    }),
  });
  const source = ctx.fileEvidence?.(path);
  if (adopting && (!validAdoption(input) || !source?.deliveryHash || !action.resolvedEffect.humanApproval ||
      ctx.humanApproval?.actionId !== action.id || ctx.humanApproval.inputDigest !== digest(JSON.stringify(action.normalizedInput)))) {
    return refused("采用外部修改须有本次原交付登记、确切摘要、原因和对本次参数的人工批准。");
  }
  try {
    const { key, content, contentHash } = await readArtifactFile(path, ctx);
    const kind = artifactKindOf(key);
    if (adopting && source_hash?.toLowerCase() !== contentHash) return refused("当前字节与已批准版本不同，未登记。请重新核实。");
    if (verify_only || (!adopting && source?.contentHash !== contentHash)) {
      const checked = await new CommonArtifactChecker({ workspaceRoot: ctx.workspaceRoot }).check(
        { path: key, logicalId: key, kind, contentHash }, content,
      );
      return {
        ok: true, sideEffectState: "NO_EFFECT",
        ...(!verify_only || !checked.ok ? { goalEvidence: "NEGATIVE" as const } : {}),
        ...(!verify_only && { completionSignal: { kind: "MISSING_DELIVERY", detail: key } }),
        output: JSON.stringify({
          path: key, sourceHash: contentHash, bytes: content.length, ...checked, registered: false,
          note: "仅核实现存文件，不证明本次生成。缺少同版本写入证据时不得冒认或重跑副作用。" +
            (source?.deliveryHash ? "保留本次交付的外部修改须提供 source_hash 和 adopt_reason 并征得人工确认。" : ""),
        }),
      };
    }
    return {
      ok: true, sideEffectState: "NO_EFFECT",
      output: adopting ? "已确认采用外部修改，未改写文件。" : "匹配本次已核验的文件版本，未改写文件。",
      artifact: { logicalId: key, path: key, role: "DELIVERABLE", kind, content, reportRegistration: true },
    };
  } catch {
    return refused("无法安全复核文件。请核实工作区内路径、文件类型和大小，勿为补登记重跑副作用。");
  }
}

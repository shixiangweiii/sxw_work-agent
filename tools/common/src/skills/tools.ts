/**
 * activate_skill 与 read_skill_resource 【机制工具】
 * 服务的机制是技能的按需披露和跨轮激活检查点。
 * 不做它会怎样？普通文件读取无法证明本 Run 已激活哪个版本，也无法限制资源取自同一包。
 */
import { isUtf8 } from "node:buffer";
import { basename } from "node:path";
import {
  MAX_ACTIVE_SKILL_CHARS,
  asId,
  makeError,
  type ToolDefinition,
  type ToolExecutionOutcome,
  type ToolHandlerPort,
  type ToolSnapshot,
} from "@workagent/harness-runtime";
import type { discoverSkills } from "./catalog.js";

const ACTIVATE = "activate_skill";
const READ = "read_skill_resource";

function snapshot(name: typeof ACTIVATE | typeof READ, names: string[]): ToolSnapshot {
  const activate = name === ACTIVATE;
  const definition: ToolDefinition = {
    id: asId("tool_" + name),
    version: "1.0.0",
    name,
    description: activate
      ? "任务匹配技能描述时按名称加载操作指导和资源清单。已激活的技能无需重复加载。技能不会授权任何操作。"
      : "按已激活技能的资源清单读取一个相对路径。文本可供检查，脚本、模板和二进制可用返回的资源引用物化。" +
        "读取不会执行脚本。需要执行时先检查脚本，再经 materialize_resource 和 run_shell 独立操作。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "技能目录中列出的名称", enum: names },
        ...(!activate ? { path: { type: "string", description: "资源清单中的相对路径" } } : {}),
      },
      required: activate ? ["name"] : ["name", "path"],
    },
    // 主机路径由已装配的技能包决定。不能把模型传来的相对路径解析到 workspace 或原样记入 Trace。
    effectResolution: {
      kind: "DECLARATIVE",
      rule: { pointer: "", effectType: "READ", scopeKind: "NONE", reversibility: "REVERSIBLE", operation: name },
    },
    redaction: { profile: "STANDARD" },
    idempotency: { isIdempotent: true, isReadOnly: true },
    timeoutPolicy: { timeoutMs: 10_000 },
    progressReporting: { mode: "NONE" },
    verification: { mode: "NONE", requiredForSuccess: false },
    recoveryObservation: { requiresPreFingerprint: false },
    ...(activate ? { contextCheckpoint: "SKILL" as const } : {}),
  };
  return { toolId: definition.id, version: definition.version, definition };
}

function failure(code: string, safeMessage: string): ToolExecutionOutcome {
  return {
    ok: false,
    output: "",
    sideEffectState: "NO_EFFECT",
    error: makeError({
      code,
      source: "TOOL_INPUT",
      category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION",
      sideEffectState: "NO_EFFECT",
      safeMessage,
    }),
  };
}

function resourceResult(name: string, path: string, bytes: Buffer): ToolExecutionOutcome {
  const label = `${name}/${path}`;
  const suggestedFilename = basename(path);
  // 不用宽松 UTF-8 解码替换坏字节。二进制留在本地资源库，既不转 base64 也不自动作为图片外发。
  if (!isUtf8(bytes) || bytes.some((b) => b < 32 && b !== 9 && b !== 10 && b !== 13)) {
    return {
      ok: true,
      goalEvidence: "AUXILIARY",
      output: "二进制技能资源仅提供引用，可用 materialize_resource 写入工作区。",
      sideEffectState: "NO_EFFECT",
      resources: [{ kind: "binary", mediaType: "application/octet-stream", label, suggestedFilename, content: bytes }],
    };
  }
  const content = bytes.toString("utf8");
  const materializable = path.startsWith("scripts/") || path.startsWith("assets/");
  return {
    ok: true,
    goalEvidence: "AUXILIARY",
    output: content,
    sideEffectState: "NO_EFFECT",
    ...(materializable ? {
      resources: [{ kind: "text", mediaType: "text/plain; charset=utf-8", label, suggestedFilename, content }],
    } : {}),
  };
}

export function skillTools(catalog: Awaited<ReturnType<typeof discoverSkills>>): {
  snapshots: ToolSnapshot[];
  handler: ToolHandlerPort & { handles(name: string): boolean };
} {
  const versions = new Map(catalog.snapshots.map(({ name, digest }) => [name, digest]));
  const names = [...versions.keys()];
  const snapshots = names.length ? [snapshot(ACTIVATE, names), snapshot(READ, names)] : [];
  return {
    snapshots,
    handler: {
      handles: (name) => snapshots.some((s) => s.definition.name === name),
      async execute({ toolName, normalizedInput: input }, ctx) {
        // Runtime 的通用 schema 校验只核对标量类型。这里必须再次按冻结的名称表认领。
        if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.name !== "string") {
          return failure("TOOL_SKILL_INPUT", "请填写技能名称。");
        }
        const { name } = input;
        const digest = versions.get(name);
        if (!digest) return failure("TOOL_SKILL_UNKNOWN", "请从当前任务的可用技能中选择名称。");
        const active = ctx.activeSkills ?? [];
        const present = active.find((s) => s.name === name);
        if (present && present.digest !== digest) {
          return failure("TOOL_SKILL_VERSION", "技能版本与已激活的版本不一致，请恢复原版本或新建任务。");
        }
        const version = `${name}@${digest.slice(0, 12)}`;
        try {
          if (toolName === ACTIVATE) {
            if (present) {
              ctx.onProgress(`复用技能 ${version}`);
              return { ok: true, goalEvidence: "AUXILIARY", output: `${name} 已在上下文中，无需重复激活。`, sideEffectState: "NO_EFFECT" };
            }
            const skillActivation = await catalog.activate(name);
            const used = active.reduce((sum, s) => sum + s.text.length, 0);
            if (used + skillActivation.text.length > MAX_ACTIVE_SKILL_CHARS) {
              return failure("TOOL_SKILL_LIMIT", `本次激活会超出 ${MAX_ACTIVE_SKILL_CHARS} 字符的技能上下文上限。`);
            }
            ctx.onProgress(`加载技能 ${version}，${skillActivation.text.length} 字符`);
            return { ok: true, goalEvidence: "AUXILIARY", output: `已激活技能 ${name}。`, sideEffectState: "NO_EFFECT", skillActivation };
          }
          if (toolName !== READ || typeof input.path !== "string" || !input.path) {
            return failure("TOOL_SKILL_INPUT", "请提供技能资源清单中的相对路径。");
          }
          if (!present) return failure("TOOL_SKILL_INACTIVE", "请先调用 activate_skill 激活该技能。");
          const { bytes, path } = await catalog.read(name, input.path);
          ctx.onProgress(`读取技能资源 ${version}/${path}，${bytes.length} 字节`);
          return resourceResult(name, path, bytes);
        } catch (error) {
          return failure("TOOL_SKILL_UNAVAILABLE", error instanceof Error ? error.message : "无法读取已登记的技能文件。");
        }
      },
    },
  };
}

/**
 * Tool Runtime（V05 §12）。
 *
 * 【定·实测】inputSchema 的校验 100% 是 Runtime 责任。
 *
 * 四个端点全部放行不合 schema 的入参 —— 这是三轮实测里唯一一条四格全等的负向结论。
 * 诱导模型产出 {cityName}（schema 要求 city），四个端点均未报错。
 * 所以这里的校验不是「双保险」，是唯一的一道。
 */

import type { JsonSchema, ToolDefinition, ToolSnapshot } from "../types/tool.js";
import type { JsonValue } from "../types/ids.js";
import { makeError, type RuntimeErrorRecord } from "../types/error.js";

export class ToolRegistry {
  private readonly byName = new Map<string, ToolSnapshot>();

  private estimatedCost?: number;

  constructor(snapshots: ToolSnapshot[]) {
    for (const s of snapshots) this.byName.set(s.definition.name, s);
  }

  get(name: string): ToolSnapshot | undefined {
    return this.byName.get(name);
  }

  all(): ToolSnapshot[] {
    return [...this.byName.values()];
  }

  /** 远端计数不可用时的本地估计。短工具沿用单参数实测基线和动态枚举补偿；
   * 长描述、嵌套结构按完整模型可见定义估计，取较大者以免重复计入枚举。
   * 同一注册表来自冻结快照，只在首次需要计数时序列化一次。 */
  fixedOverheadTokens(): number {
    if (this.estimatedCost !== undefined) return this.estimatedCost;
    let total = 0;
    for (const { definition: d } of this.byName.values()) {
      let enumChars = 0;
      for (const property of Object.values(d.inputSchema.properties ?? {})) {
        if (Array.isArray(property?.enum)) enumChars += JSON.stringify(property.enum).length;
      }
      const chars = JSON.stringify({ name: d.name, description: d.description, inputSchema: d.inputSchema }).length;
      total += Math.max(180 + enumChars / 2.5, chars / 2.5);
    }
    this.estimatedCost = Math.ceil(total);
    return this.estimatedCost;
  }
}

const FLAT_SCHEMA_KEYS = new Set(["type", "properties", "required", "additionalProperties", "description", "title", "$schema"]);

export interface SchemaValidation {
  ok: boolean;
  normalized?: JsonValue;
  error?: RuntimeErrorRecord;
}

/**
 * 极简 schema 校验。够阶段 1 的两个工具用，不引入 schema 库（D-25 精神）。
 *
 * 返回 AFTER_MODEL_CORRECTION 而不是 NEVER：入参错了是模型可以自己改对的，
 * 把结构化的错误信息回灌给它就行 —— 这正是 §24.4 那条
 * 「Tool Schema 错误与自动修正」Micro Case 的路径。
 */
export function validateAndNormalize(
  raw: unknown,
  schema: JsonSchema,
  toolName: string,
): SchemaValidation {
  const fail = (msg: string): SchemaValidation => ({
    ok: false,
    error: makeError({
      code: "TOOL_INPUT_SCHEMA",
      source: "TOOL_INPUT",
      category: "VALIDATION",
      retryability: "AFTER_MODEL_CORRECTION",
      sideEffectState: "NOT_STARTED",
      safeMessage: `${toolName} 的入参不符合 schema：${msg}`,
    }),
  });

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return fail(`期望一个对象，收到 ${Array.isArray(raw) ? "数组" : typeof raw}`);
  }

  const input = raw as Record<string, unknown>;
  const out: Record<string, JsonValue> = {};

  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) {
      const got = Object.keys(input);
      return fail(
        `缺少必需字段 "${key}"。收到的字段：${got.length > 0 ? got.join(", ") : "（无）"}`,
      );
    }
  }

  const declared = schema.properties;
  for (const [key, prop] of Object.entries(declared ?? {})) {
    const v = input[key];
    if (!Object.hasOwn(input, key) || v === undefined) continue;
    const mismatch = typeMismatch(prop.type, v);
    if (mismatch) return fail(`字段 "${key}" ${mismatch}`);
    out[key] = v as JsonValue;
  }

  // 只有扁平、封闭且能枚举全部字段的声明才允许裁剪。动态键、组合和引用交由声明端验证。
  const enumerable = Object.keys(schema).every((key) => FLAT_SCHEMA_KEYS.has(key));
  if (schema.additionalProperties !== false || !enumerable) return { ok: true, normalized: input as JsonValue };
  if (schema.required?.some((key) => !Object.hasOwn(out, key))) return fail("必需字段未在封闭声明中定义");
  return { ok: true, normalized: out };
}

/**
 * 声明的类型与实际值对不对得上。对不上返回一句人话，对得上返回 undefined。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】**说不清的一律放行**，不是一律拒绝。
 *
 * 这个函数同时服务两类工具，而失败方向必须按外部工具来定：
 * Atlas 自家工具的 schema 全在标量子集内（有判据钉着），走不到宽的那几支；
 * 而对一个 MCP 工具，"我不认识这个构造所以拒绝"的后果是**整个工具废掉** ——
 * 模型看得到它、调得动它，每次都被 Runtime 挡在门口，且它无从改对。
 *
 * 放行的代价是真实的、也有限：Atlas 少校验一个参数，而下游那个 MCP 服务器
 * 自己会校验（它才是那份 schema 的作者）。两害相权，废掉工具是更大的那个。
 * ══════════════════════════════════════════════════════════════════════
 */
function typeMismatch(declared: unknown, v: unknown): string | undefined {
  // 缺失（oneOf / $ref 形态）或数组形态（["string","null"]）—— 都不校验。
  if (typeof declared !== "string") return undefined;

  switch (declared) {
    case "string":
    case "boolean":
      return typeof v === declared ? undefined : `期望 ${declared}，收到 ${jsonTypeOf(v)}`;
    case "number":
      return typeof v === "number" ? undefined : `期望 number，收到 ${jsonTypeOf(v)}`;
    case "integer":
      return typeof v === "number" && Number.isInteger(v)
        ? undefined
        : `期望整数，收到 ${jsonTypeOf(v)}`;
    case "array":
      return Array.isArray(v) ? undefined : `期望数组，收到 ${jsonTypeOf(v)}`;
    case "object":
      // 【定】只判"是不是个普通对象"，**不递归校验里面**。
      // 递归就等于开始理解那份 schema —— 而这正是上面那条【定】要避免的。
      return v !== null && typeof v === "object" && !Array.isArray(v)
        ? undefined
        : `期望对象，收到 ${jsonTypeOf(v)}`;
    default:
      // "null" 以及任何将来出现的 type：不校验，原样保留。
      return undefined;
  }
}

/** `typeof` 分不出 array 与 null，而报错信息里这两者最需要被分开。 */
function jsonTypeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "数组";
  return typeof v;
}

/**
 * 【定】redaction 必填。不声明的 Tool 走默认最严格 profile，而不是默认放行。
 * 这个函数是那条规则的兜底 —— 类型层面已经必填，这里防的是运行时构造的 definition。
 */
export function effectiveRedaction(def: ToolDefinition): ToolDefinition["redaction"] {
  return def.redaction ?? { profile: "STRICTEST" };
}

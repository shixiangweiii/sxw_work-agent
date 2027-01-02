/**
 * EffectResolver（V05 §12.4）。
 *
 * 【定】EffectScope 使用规范化语义对象，**不以自由文本作为授权边界**。
 *
 * 这条不是洁癖：模型给的 path 是自由文本，可能是 "../../etc/passwd"，
 * 也可能是 "notes/../../../secrets"。Policy 不该去 parse 字符串猜意图，
 * 它应该拿到一个已经规范化、已经确定落在哪个 Mount 内的语义对象。
 */

import { isPathInsideWorkspace } from "../workspace/index.js";
import { resolve } from "node:path";
import type {
  DeclarativeScopeRule,
  EffectResolutionDescriptor,
  ResolvedEffect,
} from "../types/tool.js";
import { digest, type JsonValue } from "../types/ids.js";
import type { EffectResolverPort, TrustedEffectResolver } from "../ports/index.js";

export class DeclarativeEffectResolver implements EffectResolverPort {
  /**
   * 受信任 Resolver 注册表，键是 `${resolverRef.id}@${resolverRef.version}`。
   *
   * 【定】默认空表。装配时不注入 ≠ 静默放行 —— 见下面 RESOLVER 分支的抛错。
   */
  constructor(private readonly trusted: ReadonlyMap<string, TrustedEffectResolver> = new Map()) {}

  resolve(
    descriptor: EffectResolutionDescriptor,
    normalizedInput: JsonValue,
    workspaceRoot: string,
  ): ResolvedEffect {
    /**
     * ── RESOLVER 分支（阶段 3.5 接上）─────────────────────────────────────
     *
     * 【定】查不到注册项**必须抛**，不得回退到 `noEffect()`。
     *
     * 回退看起来更「健壮」，实际后果是：一个声明了 RESOLVER 却没被装配的工具，
     * 会拿到 `effectType: "NONE"` —— 于是 Policy 的 `mutates` 判定为假、
     * `requiresApprovalFor` 也不命中，**它会一路畅通地执行任意副作用**，
     * 而 Trace 上写着「无副作用」。
     *
     * 这与 U-6 是同一个形状：一条闸门被另一条挡在后面，于是它从来没生效过，
     * 而没有人会发现 —— 因为「被放行」看起来完全像是正常工作。
     * 装配漏了就该在第一次调用时炸掉，那是最便宜的发现时机。
     */
    if (descriptor.kind === "RESOLVER") {
      const key = `${descriptor.resolverRef.id}@${descriptor.resolverRef.version}`;
      const impl = this.trusted.get(key);
      if (!impl) {
        throw new Error(
          `effectResolution 声明了受信任 Resolver "${key}"，但注册表里没有它。` +
            `已注册：${[...this.trusted.keys()].join(", ") || "(空)"}。` +
            `这是装配错误 —— 不回退到「无副作用」，那会让这个工具绕过 Policy。`,
        );
      }
      return impl.resolve(normalizedInput, workspaceRoot);
    }

    const rule = descriptor.rule;
    const raw = readPointer(normalizedInput, rule.pointer);
    const scopeValue = normalizeScope(rule, raw, workspaceRoot);

    const effect: ResolvedEffect = {
      effectType: rule.effectType,
      operation: rule.operation,
      scope: { kind: rule.scopeKind, value: scopeValue },
      reversibility: rule.reversibility,
      riskFacts: riskFactsFor(rule, scopeValue, workspaceRoot),
      // 护栏 3（决 3 修订 2）：这次调用把数据发去了哪里。
      // 【定】它与 riskFacts 一起进 ActionProposed 事件 —— 见 settle-batch。
      ...(dataMovementFor(rule, scopeValue) ?? {}),
      digest: "",
    };
    effect.digest = digestOf(effect);
    return effect;
  }
}

/** JSON Pointer 的极简子集：只支持 /key 形式。 */
function readPointer(input: JsonValue, pointer: string): string {
  const key = pointer.replace(/^\//, "");
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "";
  const v = (input as Record<string, JsonValue>)[key];
  return v === undefined || v === null ? "" : String(v);
}

/**
 * 规范化：把模型给的自由文本变成绝对路径。
 *
 * 这一步之后，"../../etc/passwd" 和 "notes/../../../etc/passwd" 会变成同一个字符串，
 * Policy 只需要判断它是不是落在 workspaceRoot 内 —— 不需要理解路径语法。
 */
function normalizeScope(
  rule: DeclarativeScopeRule,
  raw: string,
  workspaceRoot: string,
): string {
  if (rule.scopeKind === "FILE" || rule.scopeKind === "DIRECTORY") {
    return resolve(workspaceRoot, raw || ".");
  }
  return raw;
}

/**
 * 风险事实。Policy 消费它做判定，而不是自己去看 scope 字符串。
 *
 * 【定】ResolvedEffect 必须是 Grant Scope 的子集（V05 §22.1）。
 * 越界在这里被标记为事实，由 Policy 决定处置。
 */
function riskFactsFor(
  rule: DeclarativeScopeRule,
  scopeValue: string,
  workspaceRoot: string,
): string[] {
  const facts: string[] = [];

  if (rule.scopeKind === "FILE" || rule.scopeKind === "DIRECTORY") {
    if (rule.readsTarget) facts.push("READS_TARGET");
    if (!isPathInsideWorkspace(workspaceRoot, scopeValue)) {
      facts.push("OUTSIDE_WORKSPACE");
    }
  }

  // URL 风险用于审计，外发限制由工具执行器校验。
  if (rule.scopeKind === "URL") {
    facts.push("EXTERNAL_ENDPOINT");
    const q = queryOf(scopeValue);
    if (q.length > 0) {
      // query 参数就是外发通道。带参数的请求与不带参数的请求，
      // 在数据流出这件事上不是同一个量级。
      facts.push("URL_CARRIES_QUERY");
    }
  }

  if (rule.effectType === "WRITE" || rule.effectType === "DELETE") {
    facts.push("MUTATES_EXTERNAL_STATE");
  }
  if (rule.effectType === "NETWORK") {
    facts.push("DATA_LEAVES_HOST");
  }
  if (rule.reversibility === "IRREVERSIBLE") {
    facts.push("IRREVERSIBLE");
  }
  return facts;
}

/**
 * 数据去了哪里（护栏 3 的另一半）。
 *
 * 【定】destination 只记 **host**，不记完整 URL。
 * 完整 URL 的 query 里可能就装着被外发的内容 —— 把它原样写进 Trace，
 * 等于让这条审计记录自己变成第二个泄漏点。
 */
function dataMovementFor(
  rule: DeclarativeScopeRule,
  scopeValue: string,
): { dataMovement: ResolvedEffect["dataMovement"] } | undefined {
  if (rule.scopeKind !== "URL" || !scopeValue) return undefined;
  let host = "(无法解析)";
  let queryKeys: string[] = [];
  try {
    const u = new URL(scopeValue);
    host = u.host;
    queryKeys = [...u.searchParams.keys()];
  } catch {
    /* 解析不了就如实写「无法解析」，不要猜 */
  }
  return {
    dataMovement: {
      destination: host,
      // 记参数**名**不记参数值：名字足够回答「这次带了东西出去吗」，
      // 值则会把要防的东西抄进日志。
      scope:
        queryKeys.length > 0
          ? `${rule.operation}；query 参数：${queryKeys.join(", ")}`
          : `${rule.operation}；无 query 参数`,
    },
  };
}

function queryOf(scopeValue: string): string {
  try {
    return new URL(scopeValue).search;
  } catch {
    return "";
  }
}

function digestOf(e: ResolvedEffect): string {
  return digest([e.effectType, e.operation, e.scope.kind, e.scope.value, e.reversibility].join("|"));
}

/** 【机制工具】云命令的恢复观察。只能对断网调用的本地输出作结论。 */
import { stat } from "node:fs/promises";
import type {
  JsonValue,
  ObservationResult,
  PreparedAction,
  ToolExecutionContext,
  ToolExecutionOutcome,
  VerificationPort,
  VerificationResult,
} from "@workagent/harness-runtime";
import { isInsideWorkspace, resolveToolPath } from "@workagent/tools-common";
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from "./definitions.js";
import { parseInput } from "./input.js";

/** 一个 outputs 文件的执行前指纹。与 run_shell 同口径：问的是「命令碰没碰它」。 */
interface OutputFingerprint {
  path: string;
  exists: boolean;
  mtimeMs?: number;
  size?: number;
}

async function snapshot(abs: string, rel: string): Promise<OutputFingerprint | undefined> {
  try {
    const st = await stat(abs);
    if (!st.isFile()) return undefined;
    return { path: rel, exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { path: rel, exists: false } : undefined;
  }
}

export class CloudSandboxVerifier implements VerificationPort {
  handles(name: string): boolean {
    return name === "cloud_shell";
  }

  async verify(
    action: PreparedAction,
    outcome: ToolExecutionOutcome,
    _ctx: ToolExecutionContext,
  ): Promise<VerificationResult> {
    // 命令执行与文件交付是两件事。已经取回的产物由独立内容检查器验证。
    const declared = (action.normalizedInput as { artifact_path?: string })?.artifact_path?.trim();
    const missing = !!declared && !outcome.artifact;
    return {
      id: "ver_" + action.id,
      actionId: action.id,
      at: Date.now(),
      mode: "NONE",
      required: missing,
      status: missing ? "FAILED" : "SKIPPED",
      detail: missing ? "未取回声明的交付物 " + declared : "云命令不重放，仅独立核验已登记的交付物。",
    };
  }

  async observePre(
    action: PreparedAction,
    ctx: ToolExecutionContext,
  ): Promise<ObservationResult | undefined> {
    if (!this.handles(action.toolName)) return undefined;
    const input = parseInput((action.normalizedInput ?? {}) as Record<string, unknown>, {
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      maxTimeoutMs: MAX_TIMEOUT_MS,
    });
    /**
     * 【定】开了网就**拍不了**指纹 —— 返回 undefined 让它落分支三。
     *
     * 不是「懒得拍」：拍了也只能答「本地那几个文件变没变」，而开了网的命令
     * 可能已经往外面发过东西了。给出一个只覆盖一半的观察，比不给更糟 ——
     * 它会让这次 Action 落进分支二，而分支二的含义是「观察过、能判断」。
     */
    if (input.network.kind !== "none") return undefined;
    /**
     * 没声明 outputs 也观察不了 —— 这次执行对本地没有任何 durable effect，
     * 但「什么都没发生」与「跑了但什么都没带回来」在事后同样不可区分，
     * 而 Runtime 要的是后者那种确定性。如实说观察不了。
     */
    if (input.outputs.length === 0) return undefined;

    const fingerprints: OutputFingerprint[] = [];
    for (const rel of input.outputs) {
      const path = resolveToolPath(ctx.workspaceRoot, rel);
      if (!isInsideWorkspace(ctx.workspaceRoot, path)) return undefined;
      const before = await snapshot(path, rel);
      if (!before) return undefined;
      fingerprints.push(before);
    }
    // 【定】ObservationResult 只有 fingerprint 与 at —— 它刻意不带「说明」：
    // Runtime 不理解指纹的内容，一段解释文字在那里没有消费者（见它的注释）。
    return { fingerprint: fingerprints as unknown as JsonValue, at: Date.now() };
  }

  async observePost(
    action: PreparedAction,
    ctx: ToolExecutionContext,
    pre: unknown,
  ): Promise<{ applied: boolean; detail: string } | undefined> {
    if (!this.handles(action.toolName)) return undefined;
    if (!Array.isArray(pre) || pre.length === 0) return undefined;
    const before = pre as OutputFingerprint[];
    const changed: string[] = [];
    for (const b of before) {
      const path = resolveToolPath(ctx.workspaceRoot, b.path);
      if (!isInsideWorkspace(ctx.workspaceRoot, path)) return undefined;
      const now = await snapshot(path, b.path);
      if (!now || (b.exists && !now.exists)) return undefined;
      // 【定】读不了 ≠ 没变。任何一个判不出来就整体给不出结论 → 降级到分支三。
      if (b.exists !== now.exists || b.mtimeMs !== now.mtimeMs || b.size !== now.size) {
        changed.push(b.path);
      }
    }
    // 部分写回需要人核对，不能把所有输出都补成成功或失败。
    if (changed.length && changed.length !== before.length) return undefined;
    return {
      applied: changed.length > 0,
      detail:
        changed.length > 0
          ? `这些 outputs 在崩溃前已经落回 workspace：${changed.join("、")}`
          : `所有声明的 outputs 都没有变化 —— 那次执行没有把任何文件带回来`,
    };
  }
}

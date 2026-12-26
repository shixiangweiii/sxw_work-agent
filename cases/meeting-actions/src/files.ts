/**
 * 会后跟进只接触两个输入和两个产出。普通 read_file 可以读工作区外文件，
 * 演练账本和真实办公资料必须在这个 Case 的可读范围之外。
 */
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_RESOURCE_BYTES,
  makeError,
  type PreparedAction,
  type RuntimePorts,
  type ToolExecutionContext,
  type ToolHandlerPort,
  type VerificationPort,
} from "@workagent/harness-runtime";
import { checkReadAllowed, type FileToolContext } from "@workagent/tools-common";

const outputs = new Set(["plan.md", "report.json"]);
const inputs = new Set(["minutes.md", "corrections.md", ...outputs]);
const refusal = "会后跟进只读工作区的 minutes.md、corrections.md、plan.md、report.json，只写后两份。请使用普通文件，不能通过链接访问。";

function bindFiles(workspaceRoot: string) {
  const root = realpathSync(workspaceRoot);
  const bound = lstatSync(root);
  return (action: PreparedAction, ctx: ToolExecutionContext): FileToolContext | undefined => {
    const write = action.toolName === "write_file";
    if (!write && action.toolName !== "read_file") return ctx;
    const path = (action.normalizedInput as { path?: unknown }).path;
    if (typeof path !== "string") return undefined;
    const name = path.replace(/^\.\//, "");
    if (!(write ? outputs : inputs).has(name)) return undefined;
    try {
      // 绑定真实目录，避免路径别名改变，或执行期间整个工作区被替换。
      const current = lstatSync(root);
      if (!current.isDirectory() || current.dev !== bound.dev || current.ino !== bound.ino ||
          realpathSync(ctx.workspaceRoot) !== root) return undefined;
      const target = join(root, name);
      if (checkReadAllowed(target)) return undefined;
      const file = lstatSync(target, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1)) return undefined;
      return { ...ctx, workspaceRoot: root, singleLinkFiles: true };
    } catch {
      return undefined;
    }
  };
}

type History = Pick<RuntimePorts, "transcript" | "resources">;

// 同一 SQLite 可能存了其他任务的私有资料。引用的权限只来自本 Run 的类型化记录，
// 用户消息、待办标题或文档里出现的 ref 字符串都不能赋予权限。
async function ownsResource(action: PreparedAction, history: History): Promise<boolean> {
  const ref = (action.normalizedInput as { ref?: unknown }).ref;
  if (typeof ref !== "string" || !ref) return false;
  const indexes = new Set<string>();
  for (const e of await history.transcript.readAll(action.runId)) {
    if (e.kind === "MESSAGE" && e.message?.origin === "TOOL" && e.message.content.some((c) =>
      c.type === "tool_result" && c.resourceRefs?.some((r) => r.ref === ref))) return true;
    if (e.kind !== "COMPACT_BOUNDARY") continue;
    for (const index of e.compactSummary?.recoveryIndexRefs ?? []) indexes.add(index);
  }
  if (indexes.has(ref)) return true;
  // Compact 才创建的 resultRef 不能从原始消息找到。只解析本 Run 实际提交的索引。
  for (const index of indexes) {
    const page = await history.resources.getTextPage(index, { maxChars: MAX_RESOURCE_BYTES });
    if (!page || page.truncated || !page.mediaType.startsWith("application/vnd.workagent.compact-index+json")) continue;
    if (createHash("sha256").update(page.content).digest("hex") !== page.contentHash) continue;
    try {
      const body = JSON.parse(page.content) as { type?: string; entries?: { resultRef?: string }[] };
      if (body?.type === "COMPACT_RECOVERY_INDEX" && Array.isArray(body.entries) &&
          body.entries.some((e) => e?.resultRef === ref)) return true;
    } catch { /* 损坏的索引不能作为归属依据，继续检查其他已提交的索引。 */ }
  }
  return false;
}

export function meetingFiles(workspaceRoot: string, tools: ToolHandlerPort, history: History): ToolHandlerPort {
  const allowed = bindFiles(workspaceRoot);
  return {
    async execute(action, ctx) {
      const resource = action.toolName === "read_resource";
      const scoped = allowed(action, ctx);
      if (scoped && (!resource || await ownsResource(action, history))) return tools.execute(action, scoped);
      return {
        ok: false, output: "", sideEffectState: "NOT_STARTED",
        error: makeError({
          code: resource ? "MEETING_RESOURCE_DENIED" : "MEETING_FILE_DENIED",
          source: "POLICY", category: "AUTHORIZATION",
          retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NOT_STARTED",
          safeMessage: resource ? "只允许读取本次任务中工具返回的资源和恢复索引。" : refusal,
        }),
      };
    },
  };
}

/** 执行前指纹先于工具调用，恢复观察可以完全跳过工具，必须独立约束这两个入口。 */
export function meetingVerification(workspaceRoot: string, verification: VerificationPort): VerificationPort {
  const allowed = bindFiles(workspaceRoot);
  return {
    async observePre(action, ctx) {
      const scoped = allowed(action, ctx);
      return scoped ? verification.observePre?.(action, scoped) : undefined;
    },
    async observePost(action, ctx, pre) {
      const scoped = allowed(action, ctx);
      return scoped ? verification.observePost?.(action, scoped, pre) : undefined;
    },
    async verify(action, outcome, ctx, preFingerprint) {
      const scoped = allowed(action, ctx);
      if (scoped) return verification.verify(action, outcome, scoped, preFingerprint);
      return {
        id: "ver_" + action.id, actionId: action.id, at: Date.now(),
        status: "FAILED", required: true, mode: "REOBSERVE", detail: refusal,
      };
    },
  };
}

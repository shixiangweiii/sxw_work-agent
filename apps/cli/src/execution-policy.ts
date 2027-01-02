/** CLI 和 Web 共享审批判定。执行权限在启动时设置，逐次人工确认优先于通用自动批准。 */
import { resolve } from "node:path";
import type { BudgetAxis, ExecutionPrivilege, PreparedAction, ReadScope } from "@workagent/harness-runtime";
import { isInsideWorkspace } from "@workagent/tools-common";
import { isNasAction, isProvablyContained } from "@workagent/tools-cloud-sandbox";

export type AutoGrantVerdict = { ok: true } | { ok: false; why: string };

export type ApprovalMode = "CONFIRM" | "DEFAULT" | "AUTO";

const DEFAULT_APPROVAL = "工作区内的可逆写、断网且无上传或已信任上传的临时云命令自动放行，NAS 持久卷及其他需审批操作逐次确认";

export function parseApprovalMode(raw: string | undefined): ApprovalMode {
  if (raw === undefined) return "DEFAULT";
  const v = raw.toUpperCase();
  if (v === "CONFIRM" || v === "DEFAULT" || v === "AUTO") return v;
  throw new Error(
    `--approval 只能是 confirm / default / auto，收到：${raw}\n` +
      `  confirm  每个需要审批的操作都问（读操作与 fetch_url 不问）\n` +
      `  default  ${DEFAULT_APPROVAL}（默认）\n` +
      `  auto     自动批准一般操作，要求逐次人工确认的工具仍会询问`,
  );
}

export function parseSandboxArg(raw: string | undefined): ExecutionPrivilege {
  if (raw === undefined) return "SANDBOXED";
  const v = raw.toLowerCase();
  if (v === "on") return "SANDBOXED";
  if (v === "off") return "UNRESTRICTED";
  throw new Error(
    `--sandbox 只能是 on / off，收到：${raw}\n` +
      `  on   run_shell 只能写 workspace 与本次调用的 $TMPDIR；越界写直接拒绝（默认）\n` +
      `  off  可写工作区外并联网，仍保留凭证读取限制。`,
  );
}

const BUDGET_FLAG_BY_AXIS: Record<BudgetAxis, string> = {
  turns: "max-turns",
  activeWallClockMs: "max-wallclock",
  totalWallClockMs: "max-total-wallclock",
  modelCalls: "max-model-calls",
  toolCalls: "max-tool-calls",
  billedInputTokens: "max-billed-input-tokens",
  outputTokens: "max-output-tokens",
  consecutiveFailures: "max-consecutive-failures",
};

export const BUDGET_VALUE_FLAGS = Object.values(BUDGET_FLAG_BY_AXIS);
const AXIS_BY_BUDGET_FLAG = new Map(
  Object.entries(BUDGET_FLAG_BY_AXIS).map(([axis, flag]) => [flag, axis]),
);

export function budgetFlagHelp(): string {
  return [...AXIS_BY_BUDGET_FLAG.entries()]
    .map(([flag, axis]) => `  --${flag}${" ".repeat(Math.max(1, 28 - flag.length))}预算轴 ${axis}`)
    .join("\n");
}

export function parseBudgetFlags(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [flag, axis] of AXIS_BY_BUDGET_FLAG) {
    const i = argv.indexOf(`--${flag}`);
    if (i < 0) continue;
    // 值缺席由调用方的 assertKnownArgs 先拦（它对所有 VALUE_FLAGS 一视同仁）。
    const raw = argv[i + 1];
    if (raw !== undefined) out[axis] = raw;
  }
  return out;
}

export function describeModes(approval: ApprovalMode, privilege: ExecutionPrivilege, readScope: ReadScope): string {
  const a =
    approval === "AUTO"
      ? "AUTO：自动批准一般操作，逐次人工确认仍生效"
      : approval === "CONFIRM"
        ? "CONFIRM：每个需要审批的操作都问（读操作不问）"
        : "DEFAULT：" + DEFAULT_APPROVAL;
  const s =
    privilege === "UNRESTRICTED"
      ? "UNRESTRICTED：run_shell 可写工作区外并联网，仍保留凭证读取限制"
      : "SANDBOXED：run_shell 只能写 workspace 与本次调用的 $TMPDIR；越界写直接拒绝";
  return `审批 ${a}｜执行 ${s}｜本地文件工具读取 ${readScope}（不含 Shell、MCP）`;
}

export function fullAccessWarning(
  approval: ApprovalMode,
  privilege: ExecutionPrivilege,
): string | undefined {
  if (privilege !== "UNRESTRICTED") return undefined;
  return approval === "AUTO"
    ? "完全权限：AUTO ＋ UNRESTRICTED。模型发起的命令会直接作用在这台机器上，" +
        "通用 shell 的写入和联网自动批准；专用工具明确要求的逐次确认仍生效。"
    : "UNRESTRICTED：run_shell 可写工作区外并联网，请核对当前任务的审批设置。";
}

export interface AutoGrantOptions {
  /**
   * 部署配置里的 `trustUploadsToPool`（ADR-0018）。审批侧的配置，与 `--approval`
   * 同一条轴 —— 不进 RunSpec、不进工具版本（工具行为没变，变的只是要不要问人）。
   */
  cloudUploadsTrusted?: boolean;
}

export function autoGrantVerdict(
  a: PreparedAction,
  workspaceRoot: string,
  opts: AutoGrantOptions = {},
): AutoGrantVerdict {
  const e = a.resolvedEffect;
  if (e.humanApproval) return { ok: false, why: "此操作要求逐次人工确认" };

  // 断网的云命令仍须由执行器独立核对平台回显及写回路径。
  if (e.effectType === "EXECUTE" && e.scope.kind === "REMOTE_SANDBOX") {
    if (isProvablyContained(e, { uploadsTrusted: opts.cloudUploadsTrusted === true })) return { ok: true };
    if (isNasAction(a)) {
      return { ok: false, why: "命令可读写整个 NAS AgenticFS 持久卷，实例销毁不会撤销写入。默认审批需逐次确认。" };
    }
    return {
      ok: false,
      why: !e.riskFacts.includes("DATA_LEAVES_HOST")
        ? "云沙箱这次的副作用范围证明不了，不在自动放行范围内"
        : opts.cloudUploadsTrusted
          ? "云沙箱这次开了网（信任声明只放开上传、不放开出网），不在自动放行范围内"
          : "云沙箱这次要联网或上传本地文件（数据会离开本机），不在自动放行范围内；" +
            "若信任自己的池子，可在 cloud-sandbox.json 里设 trustUploadsToPool: true（ADR-0018）",
    };
  }
  if (e.effectType === "EXECUTE") return { ok: false, why: "EXECUTE 类操作不在自动放行范围内" };
  if (e.reversibility === "IRREVERSIBLE") {
    return { ok: false, why: "IRREVERSIBLE（追加 / 删除这类找不回来的操作需要逐次确认）" };
  }
  // 【定】执行前用 realpath 重新校验一次，与工具内部那道是同一个判定。
  // 授权是在「决定的那一刻」给的，而路径可能在那之后被换掉。
  if (e.effectType !== "WRITE" || (e.scope.kind !== "FILE" && e.scope.kind !== "DIRECTORY")) {
    return { ok: false, why: "仅自动放行工作区内的文件或目录写入，以及已确认隔离的云命令" };
  }
  if (e.riskFacts.includes("OUTSIDE_WORKSPACE") || !isInsideWorkspace(workspaceRoot, resolve(workspaceRoot, e.scope.value))) {
    return { ok: false, why: `作用域 ${e.scope.value} 不在 workspace 内（realpath 后判定）` };
  }
  return { ok: true };
}

/** 先移除终端控制字符和双向文本控制符，再展示动作。 */
export function stripUnsafeDisplayChars(raw: string): string {
  return raw
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(/\r/g, "")
    .replace(/[\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, "");
}

/** 【场景工具】办公材料、开发和对话中的 Linux 命令。按部署冻结持久卷或临时租约的可见范围。 */
import { createHash } from "node:crypto";
import type { JsonSchemaProperty, PreparedAction, ToolDefinition, ToolSnapshot } from "@workagent/harness-runtime";
import { asId } from "@workagent/harness-runtime";

export const CLOUD_SHELL_RESOLVER_ID = "cloud_shell_effect";
export const NAS_OPERATION = "cloud_sandbox.agenticfs";

export function isNasAction(action: PreparedAction): boolean {
  return action.resolvedEffect.operation === NAS_OPERATION;
}

/** 按项目分目录可避免同名文件无意覆盖。命令仍能读写整卷，目录不是隔离边界。 */
export function nasWorkdir(workspaceRoot: string): string {
  const project = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 32);
  return "/mnt/agenticfs/atlas/" + project;
}

// 命令失败分类、归还回执和声明输出的核验语义参与恢复契约。
const IMPL_VERSION = "1.2.0";

/** 临时租约的工作目录。持久模式由 nasWorkdir 按工作区计算。 */
export const SANDBOX_WORKDIR = "/home/user/workspace";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
/**
 * 步级超时 = 工具上限 ＋ 余量，理由与 `run_shell` 一字不差：
 * 取相等的话两个 timer 同刻到期，谁先触发是竞态，而输给 Runtime 那一侧
 * 会把一次超时报成「被取消」。
 */
export const STEP_TIMEOUT_MS = MAX_TIMEOUT_MS + 60_000;

/**
 * 【定】自家工具的 schema 必须留在**标量**子集里（`verify:tools` B4：
 * 只许 string / number / boolean，属性上只许 type 与 description）。
 * 所以 inputs / outputs 是**按行分隔的字符串**，不是数组 ——
 * 与 `ask_user` 的 `options` 同一种写法。
 */
const properties: Record<string, JsonSchemaProperty> = {
  command: { type: "string", description: "要在云沙箱里执行的 shell 命令（bash -c）" },
  description: { type: "string", description: "用一句话说明这条命令做什么（会展示给用户审批）" },
  inputs: {
    type: "string",
    description:
      "这条命令需要的本地文件。**类型是字符串、不是数组**：多个文件用换行分隔，" +
      '例如 "data.csv\nscript.py"；一个文件就直接写 "data.csv"。' +
      "路径相对 workspace 根，会上传到沙箱里同样的相对位置。" +
      "不声明就上传不了 —— 云沙箱看不见你的 workspace；**仅支持已存在的单链接普通文件**，不存在会被直接拒绝。" +
      "注意：上传意味着这些文件离开本机（即使命令断网），会被记为数据外发。",
  },
  outputs: {
    type: "string",
    description:
      "命令产出、需要带回本地的文件。**类型是字符串、不是数组**：多个用换行分隔，" +
      '例如 "report.json\nchart.png"。路径相对沙箱工作目录，会写进 workspace 同样的相对位置。' +
      "不声明的话，沙箱一销毁它们就永远没了。",
  },
  network: {
    type: "string",
    description:
      '出网档位。默认 "none" —— **完全断网，连 DNS 都不通**（装包、下载、调 API 全都不行）。' +
      '要联网就填逗号分隔的域名白名单（如 "pypi.org,files.pythonhosted.org"），只有这些域名通。' +
      '整个公网填 "open"。' +
      "⚠️ 断网这一档是最便宜的：它让这次执行的副作用可以被证明，审批也最容易通过。" +
      "常用的 Python 包已经预装在镜像里，先直接用，不要先想着装。",
  },
  timeout_ms: {
    type: "number",
    description: `超时毫秒数，默认 ${DEFAULT_TIMEOUT_MS}，上限 ${MAX_TIMEOUT_MS}`,
  },
  artifact_path: {
    type: "string",
    description:
      "outputs 里哪一个是本次任务的交付物（相对沙箱工作目录，必须也出现在 outputs 里）。" +
      "声明了它，取回之后系统会按类型做结构检查（zip 的头尾结构完整、JSON 能解析、" +
      "图片等二进制的文件头与扩展名相符），检查通过才计入交付物。" +
      "**打包、导出、生成文件这类任务请填它** —— 不填的话系统无法证明你交付的东西是好的。" +
      "注意这些是**结构**检查，不解压也不解码，内容对不对仍然由你负责。",
  },
  artifact_role: {
    type: "string",
    description:
      'artifact_path 的角色："DELIVERABLE"（用户要的最终交付物，检查不通过会判任务失败）' +
      '或 "INTERMEDIATE"（中间产物）。不填按 DELIVERABLE 处理',
  },
};

export const cloudShellDefinition: ToolDefinition = {
  id: asId("tool_cloud_shell"),
  version: IMPL_VERSION,
  name: "cloud_shell",
  description:
    "在一台**一次性的云端 Linux 沙箱**里执行一条 shell 命令。" +
    "每次调用都是一台全新的机器，命令结束后归还实例。cleanup 报告销毁已确认、仅已归还或归还未确认。" +
    // ── 与 run_shell 的分水岭，成对写死 ──
    "它与 run_shell 的区别**不是**本机还是云上，是：run_shell 直接看得到你的 workspace，" +
    "而 cloud_shell **只看得到你在 inputs 里声明过的文件**，也只带得回 outputs 里声明过的文件。" +
    "所以：改 workspace 里的东西、看看目录里有什么 → 用 run_shell；" +
    "跑 Linux 专有的工具链、跑不信任的代码、以及本机做不了的事 → 用 cloud_shell。" +
    `沙箱里命令的工作目录固定是 ${SANDBOX_WORKDIR}。` +
    "默认**完全断网**（见 network 参数）；常用 Python 包已预装，直接 import 即可。" +
    '返回 JSON：{"exitCode","stdout","stderr","truncated","durationMs","outputs","missing","cleanup","note"}。' +
    "非零退出可取回诊断文件，但不写回声明的交付物。看 exitCode 字段判断命令结果。",
  inputSchema: {
    type: "object",
    // 【定】显式严格：未声明的键丢弃（B4b 要求自家工具必须写这一行）
    additionalProperties: false,
    properties,
    required: ["command"],
  },
  /**
   * 【定】RESOLVER —— 与 `run_shell` 同理：一条命令的作用域读不出任何单个字段，
   * 而这里还要把 inputs / outputs / network 一起算进去（它们决定了这次执行
   * 有没有数据外发、能不能观察）。
   */
  effectResolution: { kind: "RESOLVER", resolverRef: { id: CLOUD_SHELL_RESOLVER_ID, version: IMPL_VERSION } },
  redaction: { profile: "STANDARD" },
  /** 【定】说实话：既不幂等也不只读。标成幂等会让恢复看起来更干净，但那是假的。 */
  idempotency: { isIdempotent: false, isReadOnly: false },
  timeoutPolicy: { timeoutMs: STEP_TIMEOUT_MS },
  /**
   * 【定】HEARTBEAT 是承诺，实现里必须真有周期性的 `ctx.onProgress(`。
   *
   * ⚠️ 代价如实记（ADR-0016 代价④）：池子的 `commands` **不流式**，所以这里的
   * 心跳只报得出「还在等」，报不出命令打印了什么。一条十分钟的构建，模型在
   * 结束前拿不到任何输出。这与 `run_shell` 的心跳不是一回事。
   */
  progressReporting: { mode: "HEARTBEAT" },
  /** 【定】NONE：退出码与 stdout 已经在 output 里，再包一层不产生新事实。 */
  verification: { mode: "NONE", requiredForSuccess: false },
  /**
   * 【定】要求前置指纹，而**能不能观察按调用定**（决 6：分支判据是 Action 级事实）。
   *
   * 归还即销毁，所以断网时 durable effect 恰好就是取回来的那几个 outputs，
   * 而那是可观察的 → 分支二。开了网就不是了（对外发过什么无从判断）→ 分支三。
   * 判定在 `CloudSandboxVerifier.observePre`。
   */
  recoveryObservation: { requiresPreFingerprint: true },
};

export const cloudShellSnapshot: ToolSnapshot = {
  toolId: cloudShellDefinition.id,
  version: IMPL_VERSION,
  definition: cloudShellDefinition,
};

/** 同名用户在不同调用方下可绑定不同卷。快照只保留绑定摘要，换 Key 后恢复需重新核对。 */
export function nasShellSnapshot(baseUrl: string, userId: string, apiKey: string): ToolSnapshot {
  const identity = createHash("sha256").update(JSON.stringify([baseUrl, userId, apiKey])).digest("hex").slice(0, 16);
  const version = "2.0.0-nas-" + identity;
  const definition: ToolDefinition = {
    ...cloudShellDefinition,
    version,
    description:
      "在阿里云 Agent Sandbox 中运行一条 Linux 命令，工作目录为 NAS AgenticFS 上本项目的 /mnt/agenticfs/atlas/<项目摘要>，用 pwd 查看。" +
      "实例每次用完销毁，进程不保留。命令可读写整个挂载卷，项目子目录仅用于组织文件。不要在这里运行不受信任的代码。" +
      "上传的 inputs 和卷内写入跨调用保留，取消或失败也不会回滚。执行前检查同名文件，勿将旧文件当作本次产物。" +
      "本地工作区用 run_shell 直接操作。cloud_shell 看不到本地工作区，只上传 inputs，只取回 outputs。" +
      "出网策略只放行 NAS 存储域名，DNS 可用。根据 exitCode、outputs、missing 和 cleanup 核实执行、取回及实例清理结果。结果不明时先核实，避免重复写入。",
    inputSchema: {
      ...cloudShellDefinition.inputSchema,
      properties: {
        ...properties,
        inputs: {
          type: "string",
          description: "本地工作区内已有的单链接普通文件，每行一个相对路径。上传会覆盖 NAS 工作目录下的同名文件并长期保留。已有的云文件无需重复上传。",
        },
        outputs: {
          type: "string",
          description: "从 NAS 工作目录取回到本地工作区的文件，每行一个相对路径。本地同名文件将被覆盖。未列出的卷内文件仍会保留。",
        },
        network: {
          type: "string",
          description: '仅支持 "none"（默认）。出网策略只放行 NAS 存储域名，DNS 可用。不能申请公网或其他域名。',
        },
      },
    },
    effectResolution: { kind: "RESOLVER", resolverRef: { id: CLOUD_SHELL_RESOLVER_ID, version } },
    stateOutsideTranscript: true,
    pauseOnUncertainEffect: true,
  };
  return { toolId: definition.id, version, definition };
}

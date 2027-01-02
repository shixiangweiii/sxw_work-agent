/**
 * 【场景工具】办公、开发和聊天共用的云端命令。
 * 默认 Agent Sandbox + NAS AgenticFS。实例随调用结束而销毁，用户卷保留。
 * 只有显式选择的无卷临时租约适用 ADR-0017/0018 的断网自动审批。
 * 每次装配只冻结一种工具定义，避免审批时声明临时执行、实际访问持久卷。
 */

import type {
  PreparedAction,
  ToolHandlerPort,
  ToolSnapshot,
  TrustedEffectResolver,
  VerificationPort,
} from "@workagent/harness-runtime";
import { describeCloudShellForApproval, type CloudShellApprovalView } from "./approval.js";
import { PoolClient } from "./client.js";
import type { CloudSandboxConfig } from "./config.js";
import { CLOUD_SHELL_RESOLVER_ID, cloudShellSnapshot, nasShellSnapshot } from "./definitions.js";
import { CloudShellHandler } from "./handler.js";
import { CloudShellEffectResolver } from "./resolver.js";
import { CloudSandboxVerifier } from "./verifier.js";

export * from "./config.js";
export { PoolClient } from "./client.js";
export { cloudShellDefinition, isNasAction, nasWorkdir } from "./definitions.js";
export { CloudShellHandler, egressRequest, verifyEgress } from "./handler.js";
export { CloudShellEffectResolver, isProvablyContained } from "./resolver.js";
export { CloudSandboxVerifier } from "./verifier.js";
export { parseNetwork } from "./input.js";
export {
  describeCloudShellForApproval,
  renderCloudShellApproval,
  type CloudShellApprovalView,
} from "./approval.js";

/** 结构与 `McpNotice` / `ComputerNotice` 相同（见那两处的说明）。 */
export interface CloudSandboxNotice {
  text: string;
  detail?: string;
}

export interface CloudSandboxRuntime {
  snapshots: ToolSnapshot[];
  handler: ToolHandlerPort & { handles(name: string): boolean };
  verifier: VerificationPort & { handles(name: string): boolean };
  resolvers: Map<string, TrustedEffectResolver>;
  notices: CloudSandboxNotice[];
  /** 审批面用。非 cloud_shell 返回 undefined。 */
  describeForApproval(action: PreparedAction): CloudShellApprovalView | undefined;
  /*
   * 【定】这里**没有** `close()`，与 `ComputerRuntime` 同一条理由：
   * 没有需要关的长生命周期资源。借用是 per-call 的，归还在 handler 的
   * `finally` 里 —— 那是结构性强制的，比一个要记得调用的 close() 可靠。
   */
}

export interface CreateCloudSandboxOptions {
  config: CloudSandboxConfig;
  /** 验收脚本注入假池子用。不传就用全局 fetch。 */
  fetchImpl?: typeof fetch;
}

export function createCloudSandbox(opts: CreateCloudSandboxOptions): CloudSandboxRuntime {
  const { config } = opts;
  const nas = config.storage === "agenticfs";
  const snapshot = nas ? nasShellSnapshot(config.baseUrl, config.userId, config.apiKey) : cloudShellSnapshot;
  const client = new PoolClient({
    userId: nas ? config.userId : undefined,
    baseUrl: config.baseUrl,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    waitTimeoutMs: config.waitTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  const resolver = new CloudShellEffectResolver(nas ? { userId: config.userId, version: snapshot.version } : undefined);
  const handler = new CloudShellHandler({ client, resolver });
  const resolvers = new Map<string, TrustedEffectResolver>([
    [`${CLOUD_SHELL_RESOLVER_ID}@${snapshot.version}`, resolver],
  ]);

  // 可访问的持久数据、网络和费用必须在常驻提示中说清楚。
  const notices: CloudSandboxNotice[] = nas ? [
    {
      text:
        `☁️ 云沙箱已接入（${config.baseUrl}） · Agent Sandbox + NAS AgenticFS。` +
        "cloud_shell 按次创建计费实例，用完请求销毁。命令可读写整卷，上传和卷内更改长期保留。" +
        "仅放行 NAS 存储域名，DNS 可用。默认审批逐次确认。",
      detail:
        "· 以本地工作区路径区分 NAS 项目目录，目录之间不隔离。取消或执行失败也不会回滚写入。\n" +
        "· 仅 inputs 会从本地上传，只有 outputs 会写回本地。同名文件可能被覆盖。\n" +
        "· 不注入模型或 MCP 凭据。trustUploadsToPool 仅适用于无卷临时租约。",
    },
  ] : [
    {
      text:
        `☁️ 云沙箱已接入（${config.baseUrl}）：cloud_shell 每次调用借一台一次性 Linux 沙箱，` +
        `跑完归还并核对销毁回执。**默认完全断网**，要联网必须在调用里显式声明域名。` +
        `⚠️ 它按秒计费，而 Atlas 没有成本预算轴 —— 长任务请另行留意用量。`,
      detail:
        `· 沙箱看不到 workspace：要用的文件写进 inputs（**会离开本机**），要带回的写进 outputs。\n` +
        `· 出网策略由池子下发，Atlas 会读回平台回显核对，对不上就拒绝执行。\n` +
        `· 常用 Python 包已预装在模板镜像里，断网也能直接 import。\n` +
        `· 池子的 commands 不流式：长命令期间只报「还在等」，报不出它打印了什么。`,
    },
  ];

  /**
   * 【定】开了信任声明就**常驻**说出来（ADR-0018）。它让 workspace 里的文件
   * 在无人过问下上传到云上 —— 一次对用户可见的边界让渡而不打印，等于没通知。
   */
  if (!nas && config.trustUploadsToPool) {
    notices.push({
      text:
        `⚠️ 已声明信任这个池子（trustUploadsToPool）：断网的 cloud_shell 即使上传 workspace 文件` +
        `也**不再逐次询问**。读黑名单仍会挡住凭证类文件，但业务数据它不认识。` +
        `开了网的调用照旧要问。`,
    });
  }

  return {
    snapshots: [snapshot],
    handler,
    verifier: new CloudSandboxVerifier(),
    resolvers,
    notices,
    describeForApproval: describeCloudShellForApproval,
  };
}

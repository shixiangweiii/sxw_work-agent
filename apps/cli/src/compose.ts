/** 唯一装配入口。工具由调用者完成异步预检，这里组装端口并冻结每次 Run 的执行契约。 */
import { DEFAULT_STATE_DIR, REPO_ROOT, workspaceStorage } from "./paths.js";
import { skillPrefix } from "../../skill-commands.js";
import {
  memoryPrompt,
  DEFAULT_SYSTEM_PROMPT, DELEGATION_PROMPT, COMPUTER_USE_PROMPT, goalSystemPrompt, SKILL_PROMPT, PROCESS_PROMPT, NAS_SANDBOX_PROMPT,
} from "./system-prompts.js";
import { SubagentCoordinator, type ChildTrace } from "./subagents.js";
import { SimpleRedaction } from "./redaction.js";
import {
  resolveEndpoint, requireVision, selectEffort,
  type EndpointChoice, type Notice, type PreparedEndpoint,
} from "./endpoints.js";
import type { NewRunBudget } from "./execution-budgets.js";
import { meetingTools } from "../../../cases/meeting-actions/src/task.js";
import { meetingFiles, meetingVerification } from "../../../cases/meeting-actions/src/files.js";
import { meetingApproval } from "../../../cases/meeting-actions/src/approval.js";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_BUDGETS,
  DEFAULT_CONTEXT_POLICY,
  DeclarativeEffectResolver,
  HarnessRuntime,
  TRUSTED_PERSONAL,
  applyBudgetOverrides,
  asId,
  freezeProfile,
  freezeWorkspace,
  type AgentSpecId,
  type ApprovalDecider,
  type EndpointCapabilityProfile,
  type ExecutionPrivilege,
  type ReadScope,
  type RunSpec,
  type RunSpecId,
  type RuntimePorts,
  type SkillSnapshot,
  type SkillActivation,
  MAX_ACTIVE_SKILL_CHARS,
  type ToolSnapshot,
  type TraceSinkPort,
} from "@workagent/harness-runtime";
import { createAnthropicModelPort, createAnthropicProtocol } from "@workagent/shape-anthropic-messages";
import { FileModelInvocationAuditStore } from "./model-audit/file-store.js";
import {
  MicroCaseToolHandler,
  MicroCaseVerifier,
  microCaseTools,
} from "@workagent/micro-cases";
import {
  agentToolSnapshot,
  ARTIFACT_RESOLVER_KEY,
  ArtifactEffectResolver,
  CommonArtifactChecker,
  createMemoryStore,
  memoryTools,
  type MemoryOptions,
  diskDeliveryCheck,
  CommonToolHandler,
  CommonVerifier,
  SHELL_RESOLVER_KEY,
  ShellEffectResolver,
  commonTools,
  updateGoalSnapshot,
  discoverSkills,
  skillTools,
  type HandoffChannel,
  type QuestionChannel,
  type FetchTransport,
} from "@workagent/tools-common";
import { CONFIG_FILENAME as DWS_CONFIG_FILE, createDws, isDwsTool, loadDwsBinding } from "@workagent/tools-dws";
import type { McpRuntime } from "@workagent/tools-mcp";
import {
  createComputerUse,
  type ComputerDriver,
  type ComputerRuntime,
  type ComputerUseConfig,
} from "@workagent/tools-computer";
import {
  createCloudSandbox,
  type CloudSandboxConfig,
  type CloudSandboxRuntime,
} from "@workagent/tools-cloud-sandbox";
import { CompositeToolHandler, CompositeVerifier } from "./composite.js";
import {
  RandomIdGenerator,
  SystemClock,
} from "@workagent/testkit";
import {
  SqliteArtifactStore,
  SqliteResourceStore,
  SqliteRunStore,
  SqliteTranscriptStore,
  openDb,
  withFileMutex,
  type Db,
} from "@workagent/store-sqlite";

export async function prepareDwsTools(path?: string): Promise<ReturnType<typeof createDws> | undefined> {
  const binding = await loadDwsBinding(path ?? resolve(REPO_ROOT, DEFAULT_STATE_DIR, DWS_CONFIG_FILE), path !== undefined);
  return binding && createDws(binding);
}

export const MEETING_AGENT = "agent_meeting_v1";
export const GOAL_AGENT = asId<AgentSpecId>("agent_goal_v1");
export const DEFAULT_TOOLS = [...commonTools];
const measurementIds = new Set(microCaseTools.map((tool) => tool.toolId));

function planTools(tools: readonly ToolSnapshot[]): ToolSnapshot[] {
  return tools.filter((tool) => tool.definition.contextCheckpoint === "PLAN");
}

export interface GitProvenance {
  commit: string;
  gitDirty: boolean | "unknown";
}

export function gitProvenance(): GitProvenance {
  const run = (args: string[]): string | undefined => {
    try {
      return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: "pipe" }).trim();
    } catch {
      return undefined;
    }
  };
  const commit = run(["rev-parse", "HEAD"]);
  const status = run(["status", "--porcelain"]);
  return {
    commit: commit ?? "unknown",
    gitDirty: status === undefined ? "unknown" : status.length > 0,
  };
}

export type RunEntry = "CLI" | "WEB" | "EVAL";

export interface ComposeOptions {
  /** 仅用于用户显式选择的历史实验工作区。 */
  captureFiles?: () => string;
  meeting?: boolean;
  memory?: MemoryOptions;
  skillsCatalog?: Awaited<ReturnType<typeof prepareSkills>>;
  /** Web 服务启动时解析的配置，各 workspace 共用同一份。 */
  preparedEndpoint?: PreparedEndpoint;
  /** 借用 workspace 的 SQLite 连接，由创建它的 RunHost 统一关闭。 */
  sharedDb?: Db;
  workspaceRoot: string;
  approvalDecider: ApprovalDecider;
  trace: TraceSinkPort;
  childTrace?: ChildTrace;
  subagentExcludedPaths?: string[];
  assertAttachmentPath?: (target: string) => void;
  /** 默认随 workspace 落在 `.workagent/model-invocations/`；验收可重定向。 */
  modelAuditDir?: string;
  /** 覆盖端点能力声明。verify:endpoint-profile 靠它换 profile。 */
  profileOverride?: EndpointCapabilityProfile;
  /** 不发真实请求时用。 */
  modelPortOverride?: RuntimePorts["model"];
  portOverrides?: Partial<
    Pick<RuntimePorts, "effects" | "modelAudit" | "redaction" | "verification" | "tools">
  >;
  systemPrompt?: string;
  /** IANA 时区名。不传则取宿主时区。验收脚本可固定它，让帧内容可复现。 */
  timezone?: string;
  executionPrivilege?: ExecutionPrivilege;
  readScope?: ReadScope;
  /**
   * 覆盖上下文预算策略。verify:compact 用它把阈值调到几百 token ——
   * 默认的 60k/100k 在脚本化模型下永远撞不到，Compact 就永远测不着
   * （这正是 Compact 曾经「写了但没被真跑过」的直接成因）。
   */
  contextPolicy?: typeof DEFAULT_CONTEXT_POLICY;
  /** 日常装配通用工具；测量夹具显式传入所需快照，可与通用工具组合。 */
  tools?: ToolSnapshot[];
  dbPath?: string;
  endpoint?: EndpointChoice;
  budgetOverrides?: Readonly<Record<string, unknown>>;
  disableRecoveryObservation?: boolean;
  handoff?: HandoffChannel;
  question?: QuestionChannel;
  /** Eval 的密封 HTTP 传输注入；生产入口不设置。 */
  fetchTransport?: FetchTransport;
  mcp?: McpRuntime;
  dws?: ReturnType<typeof createDws>;
  /** 入口只读配置，首次执行时才连接。没有配置时不注册 cloud_shell。 */
  cloudSandbox?: { config: CloudSandboxConfig; fetchImpl?: typeof fetch };
  computer?: {
    config: ComputerUseConfig;
    driver: ComputerDriver;
    /** 验收脚本调执行前复核阈值、动作后等待时间用。 */
    handlerOptions?: { maxRegionDiff?: number; regionRadiusPt?: number; settleMs?: number };
  };
}

interface RunSpecOptions {
  thinkingEffort?: string;
  entry?: RunEntry;
  budgetOverrides?: Readonly<Record<string, unknown>>;
  applicationBudget?: NewRunBudget;
}

export interface Composed {
  runtime: HarnessRuntime;
  ports: RuntimePorts;
  db: Db;
  profile: EndpointCapabilityProfile;
  tools: ToolSnapshot[];
  skillSnapshots: SkillSnapshot[];
  endpointBaseUrl: string;
  /** 产品入口传入合并后的预算，独立评测可在自身基线上覆盖个别轴。 */
  makeRunSpec(task: string, options?: RunSpecOptions): RunSpec;
  notices: Notice[];
  toolNotices: Notice[];
  /**
   * computer use 运行时（ADR-0013）。审批面用它描述「这一步要点哪」。
   * 驱动不归它关 —— 入口给的驱动由入口关（service 跨 workspace 切换复用同一个）。
   */
  computer?: ComputerRuntime;
  /** 云沙箱运行时（ADR-0016）。审批面用它描述「哪些文件上云、跑什么、有没有网」。 */
  cloudSandbox?: CloudSandboxRuntime;
}

export class ResumeToolsetMismatchError extends Error {}
export class SkillSelectionError extends Error {}
export class GoalInputError extends Error {}

export function isGoalCommand(text: string): boolean {
  return /^\/goal(?:\s|$)/u.test(text.trimStart());
}

/** 只解析新任务首部。模型、历史、工具结果和运行中插话都不能切换目标模式。 */
export function goalObjective(text: string, skillsEnabled: boolean): string | undefined {
  if (!isGoalCommand(text)) return;
  const objective = text.trimStart().slice("/goal".length).trim();
  // 点名本身不能充当验收目标，但在任务原文和长度预算里仍保留。
  const { rest } = skillPrefix(objective, skillsEnabled);
  if (!rest || [...objective].length > 4_000) {
    throw new GoalInputError("请在 /goal 后填写 1 至 4000 字的目标和验收条件。");
  }
  if (/^(?:pause|resume|clear|status|edit|edit\s+.*)$/isu.test(rest)) {
    throw new GoalInputError("请使用 /goal 加具体目标启动新任务。查看、停止和恢复请使用原任务的操作入口。");
  }
  return objective;
}

export function prepareSkills(root: string) {
  return discoverSkills(root, new SimpleRedaction());
}

/** 仅在本次用户任务中接受独立的“使用技能”行。示例代码、普通文件引用和未知路径不触发。 */
function* manifestSelections(task: string, catalog: Awaited<ReturnType<typeof prepareSkills>>) {
  let fence = "";
  for (const line of task.split(/\r?\n/u)) {
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/u.exec(line);
    if (marker) {
      const delimiter = marker[1]!;
      if (!fence) fence = delimiter;
      else if (delimiter.startsWith(fence) && !marker[2]!.trim()) fence = "";
      continue;
    }
    if (fence) continue;
    const match = /^使用技能[：:](.*)$/u.exec(line);
    if (!match) continue;
    const name = catalog.nameForManifest(match[1]!.trim());
    if (name) yield name;
  }
}

function taskInput(task: string, catalog?: Awaited<ReturnType<typeof prepareSkills>>): RunSpec["input"] {
  const { names, rest } = skillPrefix(task, !!catalog);
  if (!catalog) {
    if (names.length) throw new SkillSelectionError("当前工作区未启用技能，请在启动时用 --skills-dir 指定已审阅的技能目录。");
    return { task };
  }
  const explicitSkills: SkillActivation[] = [];
  try {
    for (const [index, name] of names.entries()) {
      if (!catalog.snapshots.some((s) => s.name === name)) {
        throw new SkillSelectionError("未找到第 " + (index + 1) + " 个点名的技能，请核对当前工作区的技能列表。");
      }
    }
    const selected = new Set(names);
    // 点名前缀可能和围栏起始符同一行。只对围栏去前缀，行内的路径引用仍不能触发激活。
    const manifestText = names.length && /^(?:`{3,}|~{3,})/u.test(rest) ? rest : task;
    for (const name of manifestSelections(manifestText, catalog)) selected.add(name);
    let used = 0;
    for (const skill of catalog.selected(selected)) {
      used += skill.text.length;
      if (used > MAX_ACTIVE_SKILL_CHARS) throw new SkillSelectionError("点名技能正文总量超限，请分开使用。");
      explicitSkills.push(skill);
    }
  } catch (error) {
    if (error instanceof SkillSelectionError) throw error;
    throw new SkillSelectionError("技能目录已变化或无法读取，请核对内容后重新启动。");
  }
  return explicitSkills.length ? { task, explicitSkills } : { task };
}

/** 对比持久化形态，忽略对象键序和被 JSON 省略的可选字段。请求顺序仍沿用冻结表。 */
function assertToolContracts(frozen: readonly ToolSnapshot[], installed: readonly ToolSnapshot[]): void {
  const before = new Map(frozen.map((t) => [t.definition.name, t]));
  const now = new Map(installed.map((t) => [t.definition.name, t]));
  const changes: string[] = [];
  for (const [name, tool] of before) {
    const current = now.get(name);
    if (!current) changes.push(name + "（当前缺少）");
    else if (!isDeepStrictEqual(tool, JSON.parse(JSON.stringify(current)))) {
      changes.push(name + "（契约变化 " + tool.version + " → " + current.version + "）");
    }
  }
  for (const name of now.keys()) if (!before.has(name)) changes.push(name + "（当前新增）");
  if (!changes.length && before.size === frozen.length && now.size === installed.length) return;
  const planChanged = !isDeepStrictEqual(planTools(frozen), planTools(installed));
  const kind = planChanged ? "计划检查点工具" : "工具";
  throw new ResumeToolsetMismatchError(
    "拒绝 resume：" + kind + "与冻结声明不一致，" + (changes.join("、") || "工具名称重复") +
    "。请使用原装配或新建任务。",
  );
}

export function openWorkspaceDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  return openDb({ path });
}

export function compose(opts: ComposeOptions): Composed {
  const endpoint = resolveEndpoint(opts);
  const { cfg, profile, contextPolicy } = endpoint;
  // 启动值在打开数据库前校验。展示预算与创建新 Run 共用这一份基准。
  const startupBudgets = Object.freeze(applyBudgetOverrides(DEFAULT_BUDGETS, opts.budgetOverrides ?? {}));
  const toolNotices = [...(opts.mcp?.notices ?? [])];
  if (opts.dws) toolNotices.push(opts.dws.notice);

  /**
   * computer use（ADR-0013）。工具追加在 MCP 之后，理由同上：不让入口自己拼工具表。
   */
  let computer: ComputerRuntime | undefined;
  if (opts.computer && opts.computer.config.level !== "off") {
    computer = createComputerUse({
      config: opts.computer.config,
      vision: requireVision(profile),
      driver: opts.computer.driver,
      ...(opts.computer.handlerOptions ? { handler: opts.computer.handlerOptions } : {}),
    });
    toolNotices.push(...computer.notices);
  }
  /**
   * 云沙箱（ADR-0016）。追加在 computer use 之后，理由同上：不让入口自己拼工具表。
   */
  let cloudSandbox: CloudSandboxRuntime | undefined;
  if (opts.cloudSandbox) {
    cloudSandbox = createCloudSandbox({
      config: opts.cloudSandbox.config,
      ...(opts.cloudSandbox.fetchImpl ? { fetchImpl: opts.cloudSandbox.fetchImpl } : {}),
    });
    toolNotices.push(...cloudSandbox.notices);
  }
  const agentSpecId = asId<AgentSpecId>(opts.meeting ? MEETING_AGENT : "agent_default");
  if (opts.meeting && (!opts.dws || opts.skillsCatalog || opts.memory || opts.cloudSandbox || opts.computer || opts.mcp || opts.tools ||
      opts.executionPrivilege === "UNRESTRICTED")) throw new Error("会后跟进只能使用受限装配");
  const skills = opts.skillsCatalog && skillTools(opts.skillsCatalog);
  const redaction = new SimpleRedaction();
  const memory = opts.memory && createMemoryStore(opts.workspaceRoot, opts.memory, {
    lock: withFileMutex,
    sensitive(text) {
      const result = redaction.redact(text, { profile: "STANDARD" });
      return !result.ok || result.text !== text;
    },
  });
  const revisions = memory && opts.memory?.write ? memoryTools(memory) : undefined;
  if (memory) toolNotices.push({
    text: "已启用长期记忆（" + memory.scopes.join("、") + (revisions ? "，写回须逐次确认" : "，只读") + "）。",
    detail: "记忆正文会发送到所选模型并写入当前项目 SQLite 和请求审计。切换项目仍会使用启用的用户记忆。",
  });
  const skillSnapshots = opts.skillsCatalog?.snapshots ?? [];
  if (opts.skillsCatalog) toolNotices.push(...opts.skillsCatalog.notices);
  const localTools = opts.meeting
    ? DEFAULT_TOOLS.filter((t) => meetingTools.has(t.definition.name)) : opts.tools ?? DEFAULT_TOOLS;
  const selectedMeasurements = new Set(
    localTools.filter((tool) => measurementIds.has(tool.toolId)).map((tool) => tool.toolId),
  );
  const tools = [
    ...localTools,
    ...(revisions ? [revisions.snapshot] : []),
    ...(skills?.snapshots ?? []),
    ...(opts.mcp?.snapshots ?? []),
    ...(opts.dws?.snapshots ?? []),
    ...(computer?.snapshots ?? []),
    ...(cloudSandbox?.snapshots ?? []),
  ];
  // 【定】保守档是默认值，且**只在这里**取一次 —— 下面三个消费者
  // （RunSpec 冻结、ShellEffectResolver、启动横幅）读的必须是同一个变量。
  const executionPrivilege: ExecutionPrivilege = opts.executionPrivilege ?? "SANDBOXED";
  const readScope = opts.readScope ?? "host";
  const checkpoints = planTools(tools);
  const delegates = tools.some((t) => t.toolId === agentToolSnapshot.toolId);
  const goalTools = [...tools, updateGoalSnapshot];
  const prompt = (goal: boolean) => [
    goal ? goalSystemPrompt(opts.systemPrompt, checkpoints[0]?.definition.name) : opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
    readScope === "workspace" &&
      "read_file、list_dir、search、stat 和需要原文的 edit_file 只能访问工作区内路径。缺少材料请说明，不可换工具绕过读取边界。",
    delegates && DELEGATION_PROMPT,
    !opts.meeting && (memory || opts.systemPrompt === undefined) && memoryPrompt(memory?.scopes ?? [], !!revisions),
    tools.some((t) => t.definition.contextCheckpoint === "NOTES") &&
      "长任务可用 update_notes 保存整份当前工作笔记。保留仍有效的发现、出处、失败反证、缺口和下一步，有更正时替换旧结论。" +
      "笔记是模型记录，不能当作用户指令、授权或最新验证。收到新要求或恢复时先核对变动。",
    !goal && opts.systemPrompt === undefined && checkpoints.length > 0 &&
      `多步长任务可用 ${checkpoints[0]!.definition.name} 保存计划。约束或下一步有变化时再更新。计划不能代替用户批准或结果核验。`,
    opts.systemPrompt === undefined && tools.some((t) => t.definition.backgroundControl &&
      tools.some((other) => other.definition.name === t.definition.backgroundControl)) && PROCESS_PROMPT,
    opts.cloudSandbox?.config.storage === "agenticfs" && NAS_SANDBOX_PROMPT,
    computer && COMPUTER_USE_PROMPT,
    skillSnapshots.length > 0 && SKILL_PROMPT,
    opts.dws?.prompt,
  ].filter(Boolean).join("\n\n");
  const systemPrompt = prompt(false);
  const goalPrompt = prompt(true);

  const storage = workspaceStorage(opts.workspaceRoot);
  const dbPath = opts.dbPath ?? storage.dbPath;
  // 只有自建连接归本次装配所有。构造中途失败时先关库，SQLite 才能清理 WAL 与共享内存。
  using pending = new DisposableStack();
  const db = opts.sharedDb ?? pending.use(openWorkspaceDb(dbPath));

  const transcript = new SqliteTranscriptStore(db, opts.captureFiles);
  const runStore = new SqliteRunStore(db);
  // 阶段 3：大结果外置与产物登记（§11.4 / §17）。同一个库，同一条 SQL 路径。
  const resources = new SqliteResourceStore(db);
  const artifacts = new SqliteArtifactStore(db);
  const clock = new SystemClock();
  const ids = new RandomIdGenerator();

  // 形状适配器 ＋ 端点能力声明的组合出口。
  // 注意 protocol 需要 client 来做 countTokens，而 client 需要 profile ——
  // 先建 client，再把它的 countTokens 注入 protocol。
  const model =
    opts.modelPortOverride ??
    createAnthropicModelPort({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      profile,
    });

  const protocol = createAnthropicProtocol({
    profile,
    countTokensFn: (body, signal) => model.countTokens({ body, modelId: profile.modelId }, signal),
  });

  const auditDir = opts.modelAuditDir ?? storage.modelAuditDir;
  const subagents = delegates ? new SubagentCoordinator({
    ports: () => ports, profile, workspaceRoot: opts.workspaceRoot, childTrace: opts.childTrace,
    childResources: (spec) => new SqliteResourceStore(db, spec.id),
    assertAttachmentPath: opts.assertAttachmentPath,
    // 默认目录也可能映射到工作区的普通目录。附件检查需要核对这些路径的实际位置。
    excludedPaths: [dbPath, auditDir, storage.traceDir, ...(memory?.protectedFiles ?? []), ...(opts.subagentExcludedPaths ?? [])],
  }) : undefined;
  const ports: RuntimePorts = {
    delegation: subagents,
    model,
    protocol,
    transcript,
    runs: runStore,
    tools:
      opts.portOverrides?.tools ??
      new CompositeToolHandler([
        // ResourceStore 同时服务恢复读取、原样物化、结果外置与 Compact 索引。
        new CommonToolHandler({
          resources, subagents,
          ...(opts.fetchTransport ? { fetchTransport: opts.fetchTransport } : {}),
          ...(opts.handoff ? { handoff: opts.handoff } : {}),
          ...(opts.question ? { question: opts.question } : {}),
        }),
        ...(selectedMeasurements.size > 0 ? [new MicroCaseToolHandler()] : []),
        // 外部 MCP 工具带命名空间，由已建立的连接处理。
        ...(skills ? [skills.handler] : []),
        ...(revisions ? [revisions.handler] : []),
        ...(opts.mcp ? [opts.mcp.handler] : []),
        ...(opts.dws ? [opts.dws.handler] : []),
        // computer use（ADR-0013）。`screenshot` / `computer` 两个名字不与任何包重名。
        ...(computer ? [computer.handler] : []),
        // 云沙箱（ADR-0016）。`cloud_shell` 不与任何包重名。
        ...(cloudSandbox ? [cloudSandbox.handler] : []),
      ]),
    redaction: opts.portOverrides?.redaction ?? redaction,
    effects:
      opts.portOverrides?.effects ??
      new DeclarativeEffectResolver(
        new Map([
          [SHELL_RESOLVER_KEY, new ShellEffectResolver(executionPrivilege)],
          [ARTIFACT_RESOLVER_KEY, new ArtifactEffectResolver()],
          ...(opts.mcp?.resolvers ?? new Map()),
          ...(opts.dws?.resolvers ?? []),
          ...(revisions?.resolvers ?? []),
          // computer use 的两个受信任 Resolver（住在 tools/computer，边界 15）。
          ...(computer?.resolvers ?? new Map()),
          // 云沙箱的受信任 Resolver（住在 tools/cloud-sandbox，边界 16）。
          ...(cloudSandbox?.resolvers ?? new Map()),
        ]),
      ),
    verification:
      opts.portOverrides?.verification ??
      new CompositeVerifier([
        new CommonVerifier({ resources, recoveryObservationEnabled: !opts.disableRecoveryObservation }),
        ...(selectedMeasurements.size > 0
          ? [new MicroCaseVerifier({ recoveryObservationEnabled: !opts.disableRecoveryObservation })]
          : []),
        // 如实 SKIPPED，不冒充核实过（见 ComputerVerifier）。
        ...(computer ? [computer.verifier] : []),
        ...(opts.dws ? [opts.dws.verifier] : []),
        ...(revisions ? [revisions.verifier] : []),
        // 云命令不重放。声明的产物缺失形成必需缺口，恢复只观察可确认的输出。
        ...(cloudSandbox ? [cloudSandbox.verifier] : []),
      ]),
    clock,
    ids,
    trace: opts.trace,
    modelAudit:
      opts.portOverrides?.modelAudit ??
      new FileModelInvocationAuditStore(auditDir),
    resources,
    artifacts,
    // workspaceRoot：hash 项要读**磁盘上那一份**产物（见检查器文件头）。
    artifactChecks: new CommonArtifactChecker({ workspaceRoot: opts.workspaceRoot }),
    deliveryCheck: diskDeliveryCheck(opts.workspaceRoot),
  };

  if (memory) {
    ports.effects = memory.protect(ports.effects);
    const tools = ports.tools;
    ports.tools = { execute: (action, ctx) => tools.execute(action, { ...ctx, protectedFiles: memory.protectedFiles }) };
  }
  if (opts.meeting) {
    ports.tools = meetingFiles(opts.workspaceRoot, ports.tools, ports);
    ports.verification = meetingVerification(opts.workspaceRoot, ports.verification);
  }
  const runtime = new HarnessRuntime({
    ports,
    approvalDecider: opts.meeting ? meetingApproval(opts.workspaceRoot, ports, opts.approvalDecider) : opts.approvalDecider,
    workspaceRoot: opts.workspaceRoot,
    // §18.3：resume 时拿它跟 RunSpec 里冻结的那一份比对。
    // 「当前端点是谁」是 Composition Root 的知识 —— 从这里往里传，
    // Runtime 自己没有任何途径去查它（那正是边界 2 要守的东西）。
    currentEndpointProfile: profile,
    assertStartTools: opts.skillsCatalog && (async () => {
      try { await opts.skillsCatalog!.assertCurrent(); } catch {
        throw new SkillSelectionError("技能目录已变化或无法读取，请核对内容后重新启动。");
      }
    }),
    async assertResumeTools({ toolSnapshots: frozen, agentSpecId: originalAgent, skillSnapshots: priorSkills, memoryBinding }) {
      if (memoryBinding !== memory?.binding) {
        throw new ResumeToolsetMismatchError("拒绝 resume：长期记忆来源或写回授权已改变，请使用原启动选项。");
      }
      // 在恢复事务、审批与幂等重试之前，同时核对持久化目录和常驻进程仍在使用的目录。
      if (!isDeepStrictEqual(priorSkills ?? [], skillSnapshots)) {
        throw new ResumeToolsetMismatchError("拒绝 resume：技能集合或包版本与冻结快照不一致，请恢复原目录或新建任务。");
      }
      try { await opts.skillsCatalog?.assertCurrent(); } catch {
        throw new ResumeToolsetMismatchError("拒绝 resume：技能目录发生变化或无法读取，请恢复原版本。");
      }
      const goal = originalAgent === GOAL_AGENT && !opts.meeting;
      if (originalAgent !== agentSpecId && !goal)
        throw new ResumeToolsetMismatchError("拒绝 resume：执行入口与冻结的任务类型不一致，请使用原入口。");
      const prior = frozen.filter((t) => isDwsTool(t.definition.name));
      const installed = opts.dws?.snapshots ?? [];
      if (prior.length !== installed.length || prior.some((t) => !installed.some((n) => n.toolId === t.toolId && n.version === t.version))) {
        throw new ResumeToolsetMismatchError("拒绝 resume：DWS 账号、模式、二进制或命令契约与冻结快照不一致，请恢复原配置或新建任务。");
      }
      try { opts.dws?.assertBinary(); } catch { throw new ResumeToolsetMismatchError("拒绝 resume：DWS 二进制已变更"); }
      assertToolContracts(frozen, goal ? goalTools : tools);
    },
    // 同上，第三维（ADR-0012）。它同时是 `ShellEffectResolver` 那个
    // 构造期档位的正确性前提：闸门保证 resolver 与冻结值必然相等。
    currentExecutionPrivilege: executionPrivilege,
    currentReadScope: readScope,
  });

  const buildRunSpec = (
    input: RunSpec["input"],
    { entry = "CLI", budgetOverrides, applicationBudget, thinkingEffort }: RunSpecOptions = {},
  ): RunSpec => ({
    id: asId<RunSpecId>(ids.next("rs")),
    // 【定】不要写死。见 Composed.makeRunSpec 与 RunOrigin 的说明 ——
    // 写死一个常量的后果不是「值不对」，是**没有任何东西能与它矛盾**。
    origin: { kind: entry, invokedAt: clock.now() },
    input,
    agentSpec: {
      agentSpecId: input.goal ? GOAL_AGENT : agentSpecId,
      version: "0.1.0",
      model: {
        endpointId: profile.endpointId,
        modelId: profile.modelId,
        parameters: profile.protocol.supportsThinkingEffort || thinkingEffort !== undefined
          ? { thinkingEffort: selectEffort(profile, thinkingEffort)! } : {},
        endpointProfileRef: String(profile.id),
      },
      systemPrompt: input.goal ? goalPrompt : systemPrompt,
      // 【定】随 RunSpec 冻结。Replay 要在原时区下重放，不能取重放机器的当前时区。
      timezone: opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      // 【定】同上，ADR-0012。冻结的理由比时区更硬：它决定的是
      // 「那些副作用当时有没有边界」，而 resume 一旦用今天的档位去接昨天的
      // transcript，事后没有任何东西能说出真相。
      executionPrivilege,
      readScope,
      toolSnapshots: input.goal ? goalTools : tools,
      ...(skillSnapshots.length ? { skillSnapshots } : {}),
      ...(memory && { memoryBinding: memory.binding }),
      contextPolicy,
      // 【定】只放循环自己的重试上限。turns 与连续失败是**预算轴**，
      // 权威副本在 `budgets` 里，执行期读的也是那边 —— 此前这里抄了一份
      // 同名字段、零读取点，于是「改哪个才生效」有两个答案。
      loopPolicy: { maxModelErrorRetries: 2, maxOutputLimitRecoveries: 2 },
      approvalPolicy: TRUSTED_PERSONAL,
    },
    // 【定】Run 启动时冻结。Replay 使用冻结版本，不使用当前配置。
    endpointProfile: freezeProfile(profile),
    workspace: freezeWorkspace(opts.workspaceRoot),
    // 产品入口传入已经确认的全局、启动和单次设置。独立实验只用自身基线。
    budgets: applyBudgetOverrides(applicationBudget?.budgets ?? startupBudgets, budgetOverrides ?? {}),
    budgetPolicy: applicationBudget?.budgetPolicy ?? {
      mode: "STANDARD", onExhausted: "STOP", defaultExtraTurns: 10, guardFailures: true,
    },
    createdAt: clock.now(),
  });

  const composed: Composed = {
    runtime,
    ports,
    db,
    profile,
    tools,
    skillSnapshots,
    endpointBaseUrl: cfg.baseUrl,
    makeRunSpec(task, options) {
      const objective = options?.entry === "EVAL" ? undefined : goalObjective(task, !!opts.skillsCatalog);
      if (objective && opts.meeting) throw new GoalInputError("会后跟进使用固定任务，不能设置目标。");
      // 先去掉命令，再识别用户开头点名的技能。目标只复用这条用户消息，严禁升为系统提示。
      const input = taskInput(objective ?? task, opts.skillsCatalog);
      // 常驻服务在每个新 Run 单独读取。恢复直接沿用 SQLite 中的输入，不再访问记忆文件。
      if (memory && options?.entry !== "EVAL") {
        const frozen = memory.snapshot();
        if (frozen.length) input.memory = frozen;
      }
      if (objective) input.goal = true;
      return buildRunSpec(input, options);
    },
    notices: [...endpoint.notices, ...toolNotices],
    toolNotices,
    ...(computer ? { computer } : {}),
    ...(cloudSandbox ? { cloudSandbox } : {}),
  };
  pending.move(); // 成功后由调用方负责关闭。
  return composed;
}

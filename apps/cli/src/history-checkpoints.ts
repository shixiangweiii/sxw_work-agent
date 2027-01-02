/** 历史实验只读原库。分支使用新目录、独立调用预算和受限工具表，历史回执从不自动执行。 */
import { resolve } from "node:path";
import {
  asId, assertResumeWorkspaceMatches, findOrphanResults, findUnpairedToolUses, isPathInsideWorkspace,
  NullTraceSink, projectFamilyUsage, readRunFacts, rebuildFromEntries,
  type ContextMessage, type RunId, type RunStatus, type TranscriptEntry,
} from "@workagent/harness-runtime";
import { openHistoryDb, SqliteResourceStore, SqliteRunStore, SqliteTranscriptStore } from "@workagent/store-sqlite";
import { compose, DEFAULT_TOOLS, type ComposeOptions } from "./compose.js";
import { assertExperimentPath, assertExperimentWorkspace, captureFiles, createExperimentDirectory, prepareBranchStore, restoreFiles, rollbackBranch } from "./checkpoint-files.js";
import { resolveEndpoint, selectEffort } from "./endpoints.js";
import { workspaceStorage } from "./paths.js";

type ChildPoint = { runId: RunId; sequence: number; status: RunStatus };
interface Point {
  sequence: number;
  turn: number;
  at: number;
  files?: string;
  children: ChildPoint[];
}

function points(entries: TranscriptEntry[]): Point[] {
  return entries.flatMap(({ meta, sequence, createdAt }) => {
    if (meta?.metaKind !== "MODEL_PREPARED" || !Array.isArray(meta.children)) return [];
    return [{
      sequence, turn: Number(meta.turn), at: createdAt,
      ...(typeof meta.files === "string" ? { files: meta.files } : {}),
      children: meta.children as ChildPoint[],
    }];
  });
}

async function sourceRun(root: string, id: RunId, throughSequence?: number) {
  const db = openHistoryDb(workspaceStorage(root).dbPath);
  try {
    const runs = new SqliteRunStore(db);
    const transcript = new SqliteTranscriptStore(db);
    const spec = await runs.getRunSpec(id);
    if (!spec || spec.origin.kind === "SUBAGENT") throw new Error("请选择当前工作区的父任务。");
    assertResumeWorkspaceMatches(spec.workspace, root);
    const entries = await transcript.readForInspection(id, throughSequence);
    return { spec, db, entries, runs, transcript };
  } catch (e) {
    db.close();
    throw e;
  }
}

export async function listPoints(root: string, id: RunId) {
  const source = await sourceRun(root, id);
  try { return points(source.entries); } finally { source.db.close(); }
}

/** 截止序号是模型请求前的决策位置。子执行只读父事务当时能看见的最高序号。 */
export async function inspectPoint(root: string, id: RunId, sequence: number) {
  const source = await sourceRun(root, id, sequence);
  try {
    const point = points(source.entries).find((p) => p.sequence === sequence);
    if (!point) throw new Error("找不到这个完整的决策检查点。请使用 list 列出的 sequence。");
    const prefix = source.entries;
    const facts = readRunFacts(prefix);
    const messages = rebuildFromEntries(prefix);
    if (!facts || facts.pendingJobs?.length || facts.recoveryItems.length || facts.finalOutcome ||
        findUnpairedToolUses(messages).length || findOrphanResults(messages).length) {
      throw new Error("检查点仍有未核实的操作或不完整的工具配对。");
    }
    const children = await Promise.all(point.children.map(async (child) => {
      const spec = await source.runs.getRunSpec(child.runId);
      const entries = await source.transcript.readForInspection(child.runId, child.sequence);
      const state = readRunFacts(entries);
      if (spec?.origin.kind !== "SUBAGENT" || spec.origin.parentRunId !== id || !state ||
          entries.at(-1)?.sequence !== child.sequence) throw new Error("子任务的历史记录不完整。");
      return {
        ...child, turn: state.turnCount, usage: state.budgetUsage, outcome: state.finalOutcome?.kind,
        receipt: facts.delegation?.collected.find((item) => item.agentId === child.runId),
      };
    }));
    return {
      ...point, children, runId: id, task: source.spec.input.task, model: source.spec.agentSpec.model,
      usage: projectFamilyUsage(facts, children.map((child) => child.usage)),
      consecutiveFailures: facts.consecutiveFailures, artifactChecks: facts.artifactChecks ?? [],
      history: source.spec.input.history ?? [], historyOmitted: source.spec.input.historyOmitted ?? 0,
      inheritedText: source.spec.input.fork?.textRefs ?? [],
      messages: visibleHistory(prefix),
    };
  } finally { source.db.close(); }
}

/** 完整历史按原轮次保留可见正文和工具结果。原调用参数、隐藏推理、系统权限和子模型记录不交给分支模型。 */
function visibleHistory(prefix: TranscriptEntry[]) {
  return prefix.flatMap(({ message }) => {
    if (!message || message.origin === "RUNTIME") return [];
    const content = message.content.flatMap((part): ContextMessage["content"] => {
      if (part.type === "reasoning") return [];
      if (part.type === "tool_call") return [{ ...part, input: null }];
      if (part.type === "tool_result") return [{ ...part, skillActivation: undefined }];
      return [part];
    });
    return [{ origin: message.origin, turn: message.turn, content }];
  });
}

export interface ExperimentOptions {
  workspaceRoot: string;
  endpoint?: ComposeOptions["endpoint"];
  thinkingEffort?: string;
  readOnly?: boolean;
  files?: boolean;
  preparedEndpoint?: ComposeOptions["preparedEndpoint"];
  modelPortOverride?: ComposeOptions["modelPortOverride"];
}

/** 文件能力只指向本实验目录。显式排除命令、联网、系统交互、外部账户、技能、MCP。 */
export function experiment(options: ExperimentOptions) {
  const root = resolve(options.workspaceRoot);
  assertExperimentWorkspace(root);
  const assertPath = (target: string) => assertExperimentPath(root, target);
  const allowed = new Set(["list_dir", "read_file", "stat", "read_resource", "declare_unmet", "update_plan", "agenttool"]);
  if (!options.readOnly) {
    allowed.add("write_file");
    allowed.add("edit_file");
    allowed.add("register_artifact");
  }
  const env = compose({
    workspaceRoot: root, endpoint: options.endpoint, preparedEndpoint: options.preparedEndpoint,
    readScope: "workspace",
    modelPortOverride: options.modelPortOverride, trace: new NullTraceSink(),
    captureFiles: options.files ? () => captureFiles(root) : undefined,
    // agenttool 的作用域是子任务，附件不经过下方的文件工具检查。
    assertAttachmentPath: assertPath,
    approvalDecider: async (action) => ({ approved: !options.readOnly && action.resolvedEffect.effectType === "WRITE",
      decidedBy: "AUTO_GRANT" }),
    tools: DEFAULT_TOOLS.filter((tool) => allowed.has(tool.definition.name)),
  });
  const resolver = env.ports.effects;
  env.ports.effects = {
    resolve(rule, input, workspace) {
      const effect = resolver.resolve(rule, input, workspace);
      if (effect.scope.kind === "FILE" || effect.scope.kind === "DIRECTORY") {
        assertPath(effect.scope.value);
      }
      return effect;
    },
  };
  return env;
}

export async function createFork(options: ExperimentOptions & {
  source: string; runId: RunId; sequence: number; instruction?: string;
}) {
  const { source, runId, sequence } = options;
  assertExperimentWorkspace(source);
  const point = await inspectPoint(source, runId, sequence);
  // 参数和端点先校验。若本机不再有该模型，不应创建一个半成品目录。
  const endpoint = resolveEndpoint(options);
  selectEffort(endpoint.profile, options.thinkingEffort);
  const dest = resolve(options.workspaceRoot);
  if (isPathInsideWorkspace(source, dest)) throw new Error("分支必须使用源工作区之外的新目录。");
  // 只导入已通过原回执持久化的文本引用，绝不从模型自由文本中猜测资源 ID。
  const refs = point.messages.flatMap((m) => m.content.flatMap((c) =>
    c.type === "tool_result" ? c.resourceRefs?.filter((ref) => ref.kind === "text") ?? [] : []));
  using original = openHistoryDb(workspaceStorage(source).dbPath);
  const evidence = new SqliteResourceStore(original);
  const textRefs = evidence.expandTextReferences([...point.inheritedText, ...refs]);
  const created = point.files ? restoreFiles(source, point.files, dest) : createExperimentDirectory(source, dest);
  try {
    prepareBranchStore(created);
    const env = experiment({ ...options, preparedEndpoint: endpoint });
    using db = env.db;
    new SqliteResourceStore(db).importTextReferences(evidence, [...textRefs.values()]);

    const evidenceRefs: string[] = [];
    const lines = point.messages.map((message) => JSON.stringify(message));
    // 每页独立读，索引按原文顺序排列。按 UTF-16 码点拆分超长行，不拆开代理对。
    const redact = (text: string) => {
      const result = env.ports.redaction.redact(text, { profile: "STANDARD" });
      if (!result.ok) throw new Error("不能脱敏历史记录，分支创建失败。");
      return result.text;
    };
    const archive = redact(lines.join("\n"));
    let tail = Math.max(0, archive.length - 8_000);
    if (/[\uDC00-\uDFFF]/u.test(archive[tail] ?? "")) tail++;
    let text = archive;
    while (text.length) {
      let end = Math.min(1_000_000, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
      const page = await env.ports.resources.put({
        kind: "text", mediaType: "text/plain", label: "历史检查点证据", redactionDisposition: "TEXT_REDACTED",
        content: text.slice(0, end),
      });
      evidenceRefs.push(page.ref);
      textRefs.set(page.ref, { ref: page.ref, contentHash: page.contentHash, sizeBytes: page.sizeBytes });
      text = text.slice(end);
    }
    const spec = env.makeRunSpec(options.instruction?.trim() || point.task, { thinkingEffort: options.thinkingEffort });
    spec.input.fork = {
      sourceRunId: runId, sequence, turn: point.turn, files: point.files, evidenceRefs, textRefs: [...textRefs.values()],
    };
    const user = point.messages.filter((m) => m.origin === "USER")
      .flatMap((m) => m.content.flatMap((part) => part.type === "text" ? [part.text] : []))
      .map(redact);
    // 启动时已带入的摘录不在本次 transcript 中。仅沿用冻结内容，切勿读取原会话后续追问。
    const inherited = point.history.map((item) => ({
      ...item, user: item.user.map(redact), reply: redact(item.reply),
      ...(item.incompleteItems && { incompleteItems: item.incompleteItems.map(redact) }),
      progress: item.progress && redact(item.progress), artifacts: item.artifacts.map(redact),
    }));
    spec.input.historyOmitted = point.historyOmitted;
    spec.input.history = [...inherited, {
      runId, status: "RUNNING", user,
      reply: archive.slice(tail), truncated: archive.length > 8_000,
      progress: JSON.stringify({
        beforeTurn: point.turn, files: point.files ? "已还原独立文件副本" : "无历史文件副本，工作区从空目录开始",
        read_resource: evidenceRefs, children: point.children, childHandlesValid: false,
      }),
      artifacts: point.artifactChecks.map((check) => check.logicalId),
    }];
    const id = asId<RunId>(env.ports.ids.next("run"));
    const segment = await env.ports.runs.createRun({ runId: id, spec, status: "PAUSED", now: spec.createdAt });
    await segment.release(env.ports.clock.now());
    return { runId: id, workspace: dest, source: spec.input.fork, model: spec.agentSpec.model, status: "PAUSED" };
  } catch (error) {
    rollbackBranch(created);
    throw error;
  }
}

/** 仅查询 SQLite、Trace、审计文件和产物。进程内记录可被淘汰，不能作为历史执行的唯一来源。 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  asId, executionPrivilegeOf, isThinkingEffort, needsResolution, readBudgetLimits, readRunFacts,
  type DelegatedResult,
  type RecoveryItem, type RunEvent, type RunId, type RunSnapshot, type TranscriptEntry,
} from "@workagent/harness-runtime";
import { isInsideWorkspace, openSingleLinkFile } from "@workagent/tools-common";
import type { Composed } from "../../cli/src/compose.js";
import { readModelInvocationAudit } from "../../cli/src/model-audit/file-store.js";
import type { UiArtifactRecord, UiModelInvocationAudit, UiRunDetail, UiSubagent } from "../../web-api.js";
import { projectTimeline, projectTurns } from "./projection.js";
import { loadTraceEvents, loadTraceOutcome } from "./trace-window.js";
import type { LiveRun, RunHostOptions } from "./run-host.js";

type Recent = Pick<LiveRun, "events" | "hasFullHistory" | "segmentActive" | "outcome" | "recoveryItems" | "error" | "traceWarning">;

export class RunHistory {
  constructor(
    private readonly source: Pick<Composed, "ports" | "runtime">,
    private readonly opts: Pick<RunHostOptions, "workspaceRoot" | "traceDir" | "modelAuditDir">,
    private readonly runs: ReadonlyMap<string, Recent>,
    private readonly liveRuntime?: (runId: string) => Composed["runtime"] | undefined,
  ) {}

  traceFileFor(runId: string): string {
    return resolve(this.opts.traceDir, `${runId}.jsonl`);
  }

  // 写入失败的同一路径可能连读取都失败。不能让取诊断文件的异常遮住写入告警与 SQLite 终态。
  private readTrace<T>(runId: string, read: (path: string) => T, fallback: T): T {
    try {
      return read(this.traceFileFor(runId));
    } catch {
      if (this.runs.get(runId)?.traceWarning) return fallback;
      throw new Error("本地 Trace 无法读取，请检查文件权限或存储状态。");
    }
  }

  async detail(runId: string, recentTurns?: number): Promise<UiRunDetail | undefined> {
    const id = asId<RunId>(runId);
    const spec = await this.source.ports.runs.getRunSpec(id);
    if (!spec) return undefined;

    const transcript = this.source.ports.transcript;
    const entries = recentTurns && transcript.readForInspection
      ? await transcript.readForInspection(id) : await transcript.readAll(id);
    const snapshot = await this.inspectFor(runId, entries);
    if (!snapshot) return undefined;

    const live = this.runs.get(runId);
    const traceFile = this.traceFileFor(runId);
    // 截断只能在成对工具结果之后，保留原始任务以区分用户插话和系统提示。
    // 预算和恢复读取的仍是完整事实，不把窗口内用量当成累计用量。
    const earlierTurns = recentTurns ? Math.max(0, snapshot.turnCount - recentTurns) : 0;
    const since = earlierTurns ? entries.findLast((entry) =>
      entry.message?.origin === "TOOL" && entry.message.turn <= earlierTurns)?.sequence ?? 0 : 0;
    const visible = since ? entries.filter((entry) =>
      entry.sequence > since || (entry.message?.origin === "USER" && entry.message.turn === 0)) : entries;
    // 切走任务后刚被接收的插话可能已滚出窗口，必须保留独立的送达证据。
    const earlierInterjectionIds = since ? entries.flatMap(({ sequence, message }) =>
      sequence <= since && message?.origin === "USER" && message.interjectionId
        ? [message.interjectionId]
        : []) : undefined;
    const events = this.eventsFor(runId, since);
    const artifacts = await this.source.ports.artifacts.listByRun(id);

    const input = { entries: visible, events };
    const timeline = projectTimeline(input);
    // 窗口从上一批结果之后开始，其 LoopContinued 仍在事件流里。逐轮投影
    // 从首个 TurnStarted 开始，避免孤立的迁移被渲染成虚假的第 0 轮。
    const firstStart = since ? events.findIndex((event) => event.type === "TurnStarted") : 0;
    const turns = projectTurns({ entries: visible, events: firstStart < 0 ? [] : events.slice(firstStart) });

    const status = snapshot.status;
    const effort = spec.agentSpec.model.parameters.thinkingEffort;
    // CANCELLED 可以继续。运行中和待核实的段都没有结算，不能把旧段的结果呈现为本段结果。
    const settled = status === "COMPLETED" || status === "FAILED" || status === "CANCELLED";
    // 暂停后可改用 CLI 执行后续段，旧 Web 缓冲的取消结果必须让位给最新 footer。
    const facts = readRunFacts(entries);
    const outcome = settled ? facts?.finalOutcome ?? live?.outcome ?? this.readTrace(runId, loadTraceOutcome, undefined) : undefined;
    const recoveryItems: RecoveryItem[] =
      status === "RECOVERY_REQUIRED"
        ? (facts?.recoveryItems ?? live?.recoveryItems ?? [])
        : (outcome?.recoveryItems ?? []);

    // 不对超长任务的事件数组做 Math.max(...events)，避免超过参数个数上限。
    const cursor = Math.max(entries.at(-1)?.sequence ?? 0, events.at(-1)?.sequence ?? 0);
    const { axes, ...budget } = snapshot.budget;
    const displayArtifacts = artifacts.map(toUiArtifact);
    if (budget.checkpoint) {
      for (const item of displayArtifacts) {
        if (item.path) item.drift = await this.checkFile(item);
      }
    }

    const subagents = spec.origin.kind === "SUBAGENT" ? []
      : await this.subagents(id, spec.workspace.workspaceId, facts?.delegation?.collected);
    return {
      runId,
      ...(spec.origin.kind === "SUBAGENT" ? { parentRunId: spec.origin.parentRunId } : {}),
      ...(subagents.length ? { subagents } : {}),
      status,
      task: spec.input.task,
      ...(snapshot.goal && { goal: snapshot.goal }),
      history: spec.input.history,
      historyOmitted: spec.input.historyOmitted,
      ...(spec.input.memory?.length && {
        memoryDigests: spec.input.memory.map(({ scope, label, contentHash, bytes }) => ({ scope, label, contentHash, bytes })),
      }),
      liveInThisProcess: this.runs.get(runId)?.segmentActive === true,
      jobs: snapshot.jobs,
      snapshot: {
        turnCount: snapshot.turnCount,
        messageCount: snapshot.messageCount,
        budgetUsage: snapshot.budgetUsage,
        unmetCauseCounts: snapshot.unmetCauseCounts,
      },
      // 限额已含批准的追加，不得用原始 RunSpec 覆盖。冻结值另列用于审计。
      budgetAxes: axes,
      budget: {
        ...budget,
        policy: { ...budget.policy, softLimitRatio: spec.budgets.softLimitRatio },
        originalAxes: readBudgetLimits(spec.budgets, spec.budgetPolicy),
      },
      spec: {
        runSpecId: String(spec.id),
        origin: spec.origin.kind,
        endpointId: String(spec.agentSpec.model.endpointId),
        modelId: spec.agentSpec.model.modelId,
        thinkingEffort: isThinkingEffort(effort) ? effort : undefined,
        endpointProfileRef: spec.agentSpec.model.endpointProfileRef,
        timezone: spec.agentSpec.timezone,
        // 历史执行使用冻结的权限。
        executionPrivilege: executionPrivilegeOf(spec.agentSpec),
        readScope: spec.agentSpec.readScope,
        toolCount: spec.agentSpec.toolSnapshots.length,
        createdAt: spec.createdAt,
        systemPrompt: spec.agentSpec.systemPrompt,
        approvalPolicy: {
          requiresApprovalFor: [...spec.agentSpec.approvalPolicy.requiresApprovalFor],
          ...(spec.agentSpec.approvalPolicy.approvalTimeoutMs !== undefined
            ? { approvalTimeoutMs: spec.agentSpec.approvalPolicy.approvalTimeoutMs }
            : {}),
        },
      },
      earlierTurns: since ? earlierTurns : 0,
      earlierInterjectionIds,
      timeline,
      turns,
      artifacts: displayArtifacts,
      recovery: {
        checkpointId: snapshot.recoveryCheckpointId,
        items: recoveryItems.map(toRecoveryItem),
        decisions: snapshot.recoveryDecisions.map(({ items, ...decision }) => ({
          ...decision, items: items.map(toRecoveryItem),
        })),
        branchCounts: snapshot.resumeBranchCounts,
      },
      ...(outcome
        ? {
            outcome: {
              kind: outcome.kind,
              ...(outcome.summary ? { summary: outcome.summary } : {}),
              incompleteItems: outcome.incompleteItems.map((i) => ({ what: i.what, why: i.why })),
              recoveryItems: outcome.recoveryItems.map((i) => ({
                what: i.what,
                sideEffectState: i.sideEffectState,
              })),
              // 【定】原样转述 Runtime 的判定，不在这里重算（决 5 / 边界 9）。
              // 登记过的产物并不一定都已交付。
              deliveredArtifactIds: [...outcome.deliveredArtifactIds],
              compensated: outcome.compensated,
            },
          }
        : {}),
      tracks: {
        transcriptEntries: entries.length,
        events: events.length,
        ...(existsSync(traceFile) ? { traceFile } : {}),
      },
      ...(live?.error ? { serviceError: live.error } : {}),
      ...(live?.traceWarning ? { traceWarning: live.traceWarning } : {}),
      cursor,
    };
  }

  private async subagents(parentId: RunId, workspaceId: string, collected: DelegatedResult[] = []): Promise<UiSubagent[]> {
    const children: UiSubagent[] = [];
    const { transcript } = this.source.ports;
    for (const row of await this.source.runtime.children(parentId)) {
      if (row.workspaceId !== workspaceId) continue;
      const { runId } = row;
      const facts = await transcript.readRunSummary(runId);
      if (!facts) continue;
      const preview = row.task.trim().replace(/\s+/gu, " ");
      const item = collected.find((entry) => entry.agentId === runId);
      children.push({
        runId,
        ...(item ? { receipt: {
          truncated: item.truncated, needsResolution: needsResolution(item), resolution: item.resolution,
        } } : {}),
        taskPreview: preview.length > 80 ? preview.slice(0, 79).replace(/[\uD800-\uDBFF]$/, "") + "…" : preview,
        status: row.status,
        liveInThisProcess: this.runs.get(runId)?.segmentActive === true,
        ...(facts.finalOutcome ? { outcome: { kind: facts.finalOutcome.kind } } : {}),
        usage: facts.budgetUsage,
      });
    }
    return children;
  }

  transcriptEntries(runId: string): Promise<TranscriptEntry[]> {
    return this.source.ports.transcript.readAll(asId<RunId>(runId));
  }

  inspectFor(runId: string, entries?: TranscriptEntry[]): Promise<RunSnapshot | undefined> {
    // 各端点共用 SQLite，但作业句柄只存在于本次执行所选端点的 Runtime。
    return (this.liveRuntime?.(runId) ?? this.source.runtime).inspect(asId<RunId>(runId), entries);
  }

  /** 原始 trace 行（Trace Inspector）。读不到就返回空 —— 不是错误。 */
  traceLines(runId: string): unknown[] {
    const path = this.traceFileFor(runId);
    if (!existsSync(path)) return [];
    return this.readTrace(runId, readJsonl, []);
  }

  // 必须先证明本次调用属于该执行，再核对审计文件的身份，避免展示别的执行正文。
  async modelInvocationAudit(
    runId: string,
    invocationId: string,
  ): Promise<UiModelInvocationAudit | undefined> {
    if (!SAFE_MODEL_AUDIT_ID.test(runId) || !SAFE_MODEL_AUDIT_ID.test(invocationId)) return undefined;
    const spec = await this.source.ports.runs.getRunSpec(asId<RunId>(runId));
    if (!spec) return undefined;

    const belongsToRun = this.eventsFor(runId).some((event) =>
      invocationIdOf(event) === invocationId
    );
    if (!belongsToRun) return undefined;

    const path = resolve(this.opts.modelAuditDir, runId, `${invocationId}.jsonl`);
    const read = readModelInvocationAudit(path);
    const request = read.records.find((record) => record.kind === "request");
    if (
      request?.kind === "request" &&
      (String(request.runId) !== runId || String(request.invocationId) !== invocationId)
    ) {
      return {
        state: "CORRUPT",
        errors: [{ line: 1, message: "审计 request 身份与请求路径不一致，敏感正文已隐藏" }],
        providerEvents: [],
        contentWithheld: true,
      };
    }

    const out: UiModelInvocationAudit = {
      state: read.state,
      errors: read.errors,
      providerEvents: [],
    };
    for (const record of read.records) {
      switch (record.kind) {
        case "request":
          out.request = {
            runId: String(record.runId),
            invocationId: String(record.invocationId),
            frameId: String(record.frameId),
            turn: record.turn,
            endpointProfileVersion: record.endpointProfileVersion,
            modelId: record.modelId,
            startedAt: record.startedAt,
            body: record.request.body,
          };
          break;
        case "response_metadata":
          out.responseMetadata = {
            status: record.status,
            observedAt: record.observedAt,
            ...(record.requestId !== undefined ? { requestId: record.requestId } : {}),
          };
          break;
        case "provider_event":
          out.providerEvents.push({
            index: record.index,
            observedAt: record.observedAt,
            event: record.event,
          });
          break;
        case "provider_error":
          out.providerError = {
            observedAt: record.observedAt,
            failure: record.failure,
          };
          break;
        case "invocation_end":
          if (record.outcome === "FAILED") {
            out.invocationEnd = {
              outcome: record.outcome,
              finishedAt: record.finishedAt,
              durationMs: record.durationMs,
              error: record.error,
            };
            break;
          }
          out.invocationEnd = {
            outcome: record.outcome,
            finishedAt: record.finishedAt,
            durationMs: record.durationMs,
            ...(record.result !== undefined ? { result: record.result } : {}),
            ...(record.interruptionReason !== undefined
              ? { interruptionReason: record.interruptionReason }
              : {}),
          };
          break;
      }
    }
    return out;
  }

  // 只预览实际登记的文件，调用方不能指定文件路径。
  async artifactPreview(
    runId: string,
    artifactId: string,
  ): Promise<
    | { ok: true; content: string; sizeBytes: number; truncated: boolean; diskHash: string; hashMatchesRegistration: boolean }
    | { ok: false; why: string }
  > {
    const record = await this.source.ports.artifacts.get(artifactId);
    if (!record) return { ok: false, why: "没有这条产物登记" };
    if (String(record.runId) !== runId) {
      return { ok: false, why: "这条产物不属于该 Run" };
    }
    if (!record.path) return { ok: false, why: "这条产物没有落盘路径（不是文件型产物）" };

    const target = resolve(this.opts.workspaceRoot, record.path);
    // 【定】realpath 判定。词法前缀对 symlink 是盲的 —— 实测放出去过真凭证。
    if (!isInsideWorkspace(this.opts.workspaceRoot, target)) {
      return { ok: false, why: "登记路径解析后不在 workspace 内（symlink？）—— 拒绝读取" };
    }
    if (!existsSync(target)) return { ok: false, why: "登记过，但磁盘上已经不在了" };

    try {
      const { hash, sizeBytes, content, truncated } = await readArtifact(target, 512 * 1024);
      return {
        ok: true, content, sizeBytes, truncated, diskHash: hash, hashMatchesRegistration: hash === record.contentHash,
      };
    } catch {
      return { ok: false, why: "无法读取产物，请确认它仍是单链接普通文件。" };
    }
  }

  // 暂停时只核对已登记的文件。大归档流式读，文件版本未变化时不反复计算。
  private readonly checked = new Map<string, { signature: string; hash: string }>();
  private async checkFile(item: UiArtifactRecord): Promise<UiArtifactRecord["drift"]> {
    const target = resolve(this.opts.workspaceRoot, item.path!);
    try {
      if (!isInsideWorkspace(this.opts.workspaceRoot, target)) return "UNAVAILABLE";
      const file = lstatSync(target, { bigint: true });
      if (!file.isFile() || file.nlink !== 1n) return "UNAVAILABLE";
      if (file.size !== BigInt(item.sizeBytes)) return "CHANGED";
      const signature = [file.ino, file.size, file.ctimeNs, file.mtimeNs].join("/");
      let known = this.checked.get(target);
      if (known?.signature !== signature) {
        const { hash } = await readArtifact(target);
        known = { signature, hash };
        if (this.checked.size >= 128) this.checked.clear();
        this.checked.set(target, known);
      }
      if (known.hash !== item.contentHash) return "CHANGED";
    } catch {
      return "UNAVAILABLE";
    }
  }

  eventsFor(runId: string, since = 0, tail?: number): RunEvent[] {
    const merged = new Map<number, RunEvent>();
    const record = this.runs.get(runId);
    const live = record?.events ?? [];
    if (record?.segmentActive && (record.hasFullHistory || (live.length && since >= live[0]!.sequence))) {
      const events = live.filter((event) => event.sequence > since);
      return tail ? events.slice(-tail) : events;
    }
    // 内存窗口足够覆盖游标时，实时 UI 可直接取尾段。重启后或更早的请求回到 JSONL。
    const events = this.readTrace(runId, (path) => loadTraceEvents(path, since, tail), []);
    for (const e of events) merged.set(e.sequence, e);
    for (const e of live) if (e.sequence > since) merged.set(e.sequence, e);
    const result = [...merged.values()].sort((a, b) => a.sequence - b.sequence);
    return tail ? result.slice(-tail) : result;
  }

}

// 哈希、大小和预览必须来自同一文件描述符。截断按字节，未读完的 UTF-8 字符不输出。
async function readArtifact(path: string, limit = 0) {
  const handle = await openSingleLinkFile(path);
  try {
    const digest = createHash("sha256");
    const prefix = Buffer.allocUnsafe(limit);
    let sizeBytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      digest.update(chunk);
      if (sizeBytes < limit) chunk.copy(prefix, sizeBytes, 0, limit - sizeBytes);
      sizeBytes += chunk.length;
    }
    const truncated = sizeBytes > limit;
    const content = new TextDecoder().decode(prefix.subarray(0, Math.min(sizeBytes, limit)), { stream: truncated });
    return { hash: digest.digest("hex"), content, sizeBytes, truncated };
  } finally {
    await handle.close();
  }
}

function toRecoveryItem({ what, sideEffectState, toolCallId, actionId, jobId }: RecoveryItem) {
  return { what, sideEffectState, toolCallId, actionId, jobId };
}

function toUiArtifact(r: {
  artifactId: string;
  logicalId: string;
  version: number;
  role: string;
  kind: string;
  path?: string;
  contentHash: string;
  sizeBytes: number;
  sourceResourceRef?: string;
  verified?: boolean;
  verifyDetail?: string;
  createdAt: number;
}): UiArtifactRecord {
  return {
    artifactId: r.artifactId,
    logicalId: r.logicalId,
    version: r.version,
    role: r.role,
    kind: r.kind,
    ...(r.path ? { path: r.path } : {}),
    contentHash: r.contentHash,
    sizeBytes: r.sizeBytes,
    ...(r.sourceResourceRef ? { sourceResourceRef: r.sourceResourceRef } : {}),
    // 【定】undefined 原样透传。「没验过」与「验过没通过」不是一回事，
    // `?? false` 会把前者变成后者。
    ...(r.verified !== undefined ? { verified: r.verified } : {}),
    ...(r.verifyDetail ? { verifyDetail: r.verifyDetail } : {}),
    createdAt: r.createdAt,
  };
}

function readJsonl(path: string): unknown[] {
  const out: unknown[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 坏行忽略 */
    }
  }
  return out;
}

const SAFE_MODEL_AUDIT_ID = /^[A-Za-z0-9_-]+$/;

function invocationIdOf(event: RunEvent): string | undefined {
  switch (event.type) {
    case "ContextFrameCompiled":
    case "ModelInvocationCompleted":
    case "ModelInvocationAuditFailed":
      return typeof event.payload.invocationId === "string"
        ? String(event.payload.invocationId)
        : undefined;
    case "RuntimeErrorOccurred":
      return typeof event.payload.invocationId === "string"
        ? String(event.payload.invocationId)
        : undefined;
    default:
      return undefined;
  }
}

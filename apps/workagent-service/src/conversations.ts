/**
 * 对话是项目内的一组执行。首条 Run 的 id 就是对话 id，追问的关联随新 Run 一起
 * 冻结。这样即使服务在开始执行和 HTTP 响应之间崩溃，也不会丢失归属。
 * 只有用户改过的标题和归档选择属于独立产品状态，不修改执行库里的任何事实。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  contextProgress,
  lastVisibleNote,
  readRunFacts,
  workspaceIdOf,
  type RunHistoryEntry,
  type RunInput,
  type RunListItem,
  type RunSpec,
  type RuntimePorts,
} from "@workagent/harness-runtime";
import { GOAL_AGENT, MEETING_AGENT } from "../../cli/src/compose.js";
import type { UiConversation } from "../../web-api.js";

export class ConversationConflict extends Error {}

type Edits = Pick<UiConversation, "title" | "archived">;
const HISTORY_LIMIT = 6;

export class Conversations {
  private readonly workspaceId: string;
  private readonly file?: string;
  private edits = new Map<string, Edits>();

  constructor(
    workspace: string,
    dbPath: string,
    private readonly ports: Pick<RuntimePorts, "runs" | "transcript" | "artifacts">,
  ) {
    this.workspaceId = workspaceIdOf(workspace);
    if (dbPath === ":memory:") return;
    this.file = join(dirname(dbPath), "conversations.json");
    if (existsSync(this.file)) {
      this.edits = new Map(JSON.parse(readFileSync(this.file, "utf8")));
    }
  }

  /** CLI 可以让不同目录共用一个库。列表和按编号读取必须按同一份冻结身份判断归属。 */
  inWorkspace(workspaceId: string | undefined): boolean {
    return workspaceId === this.workspaceId;
  }

  /** 先按创建顺序分组，最后再按更新时间排项目列表。50 条运行面板的窗口不能截断对话。 */
  async list() {
    const rows = (await this.ports.runs.list(Number.MAX_SAFE_INTEGER))
      .filter((row) => this.inWorkspace(row.workspaceId));
    const groups = new Map<string, UiConversation>();
    for (const row of [...rows].reverse().sort((a, b) => a.createdAt - b.createdAt)) {
      const id = row.conversationId ?? row.runId;
      let item = groups.get(id);
      if (!item) {
        item = {
          id,
          title: clip(row.task.trim().replace(/\s+/g, " "), 48),
          archived: false,
          ...this.edits.get(id),
          runIds: [],
          updatedAt: row.updatedAt,
          status: row.status,
          meeting: false,
        };
        groups.set(id, item);
      }
      item.runIds.push(row.runId);
      item.updatedAt = Math.max(item.updatedAt, row.updatedAt);
      item.status = row.status;
      item.meeting ||= row.agentSpecId === MEETING_AGENT;
    }
    const conversations = [...groups.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    return { rows, conversations };
  }

  async patch(id: string, patch: Partial<Edits>): Promise<UiConversation> {
    const { conversations } = await this.list();
    const item = findConversation(conversations, id);
    if (patch.archived && !["COMPLETED", "FAILED", "CANCELLED", "PAUSED"].includes(item.status)) {
      throw new ConversationConflict("请先处理进行中或待核实的任务，再归档对话。");
    }
    const { title, archived } = { ...item, ...this.edits.get(id), ...patch };
    const next = new Map(this.edits).set(id, { title, archived });
    if (this.file) {
      const temp = this.file + "." + randomUUID();
      try {
        writeFileSync(temp, JSON.stringify([...next]), { flag: "wx", mode: 0o600 });
        renameSync(temp, this.file);
      } finally {
        rmSync(temp, { force: true });
      }
    }
    this.edits = next;
    return { ...item, title, archived };
  }

  /** 检查器也可以恢复取消过的执行。禁止在已归档对话里悄悄重启一个不可见的任务。 */
  requireOpen(id: string): void {
    if (this.edits.get(id)?.archived) throw new ConversationConflict("请先取消归档再继续对话。");
  }

  /** 只接受对话 id。客户端无法自行指定历史、跨项目挑选 Run 或带入旧审批。 */
  async followUp(spec: RunSpec, id: string): Promise<RunSpec> {
    const { rows, conversations } = await this.list();
    const item = findConversation(conversations, id);
    if (item.meeting || spec.agentSpec.agentSpecId === MEETING_AGENT) {
      throw new ConversationConflict("会后跟进使用独立的受限任务，请新建任务。");
    }
    this.requireOpen(id);
    if (item.status === "BUDGET_REQUIRED") {
      throw new ConversationConflict("本任务在等待预算决策，请先追加额度或明确结束。");
    }
    if (item.status === "RECOVERY_REQUIRED") {
      throw new ConversationConflict("上次执行的外部结果尚未核实，请先确认后继续或中止。");
    }
    if (item.status !== "COMPLETED" && item.status !== "FAILED") {
      throw new ConversationConflict("上次执行仍可恢复，请先处理原任务或新建对话。");
    }
    const byId = new Map<string, RunListItem>(rows.map((row) => [row.runId, row]));
    const input: RunInput = {
      ...spec.input,
      history: await Promise.all(item.runIds.slice(-HISTORY_LIMIT).map((rid) => this.excerpt(byId.get(rid)!))),
      historyOmitted: Math.max(0, item.runIds.length - HISTORY_LIMIT),
    };
    return { ...spec, origin: { ...spec.origin, kind: "WEB", conversationId: id }, input };
  }

  private async excerpt(row: RunListItem): Promise<RunHistoryEntry> {
    const entries = await this.ports.transcript.readAll(row.runId);
    const artifacts = await this.ports.artifacts.listByRun(row.runId);
    // 只看原始消息和压缩摘要的恢复入口。compactKept 是消息副本，重复读取会多算。
    // 最后几轮可能只有工具调用，不能用空串覆盖较早的可见正文。
    const messages = entries.flatMap((e) => e.kind === "MESSAGE" && e.message ? [e.message] : []);
    const user = messages.filter((m) => m.origin === "USER")
      .map((m) => m.content.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n"));
    const facts = readRunFacts(entries);
    const note = lastVisibleNote(messages) ?? "";
    // 模型最后一段正文可能正是被验收否决的“完成”声明。追问优先带回真实结算和已知缺口。
    const outcome = facts?.finalOutcome;
    const reply = row.agentSpecId === GOAL_AGENT && outcome?.kind !== "SUCCESS"
      ? ["目标未达成", note && "模型当时的说明（未经目标验收）\n" + note].filter(Boolean).join("\n")
      : note;
    const index = entries.findLast((e) => e.kind === "COMPACT_BOUNDARY" && e.compactSummary?.recoveryIndexRefs?.length);
    const progress = row.status === "FAILED"
      ? contextProgress(index?.compactSummary ? [...messages, index.compactSummary] : messages,
        facts?.contextStopIndexRef) : undefined;
    if (!user.length) user.push(row.task);
    const gaps = outcome?.incompleteItems ?? [];
    let truncated = user.length > 4 || artifacts.length > 4 || gaps.length > 3;
    const take = (text: string, limit: number): string => {
      truncated ||= text.length > limit;
      return clip(text, limit);
    };
    return {
      runId: row.runId,
      status: row.status,
      ...(outcome && { outcomeKind: outcome.kind }),
      ...(gaps.length > 0 && { incompleteItems: gaps.slice(0, 3).map(({ what }) => take(what, 160)) }),
      user: [user[0]!, ...user.slice(1).slice(-3)].map((text) => take(text, 512)),
      reply: take(reply, 2048),
      ...(progress ? { progress } : {}),
      artifacts: artifacts.slice(-4).map((a) => take(a.path ?? a.logicalId, 256)),
      truncated,
    };
  }
}

function findConversation(items: UiConversation[], id: string): UiConversation {
  const item = items.find((i) => i.id === id);
  if (!item) throw new ConversationConflict("当前项目中找不到这条对话，请刷新后重试。");
  return item;
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

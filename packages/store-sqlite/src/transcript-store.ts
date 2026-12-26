/**
 * TranscriptStorePort 的 SQLite 实现（阶段 2）。
 *
 * Compact boundary 的 payload 同时保存 summary 与 kept snapshot，使 Context
 * 替换在一条 SQLite INSERT 中原子提交。已配对的工具结果与累计事实一起落盘。
 *
 * 这也是 R-4（Port 异常收敛，2026-08-25 提前做掉）的兑现场合：
 * in-memory → SQLite 就是「换 Port 实现」，异常口径先收敛过，
 * 出问题时分得清是存储还是 Runtime。
 */

import { randomUUID } from "node:crypto";
import {
  BudgetDecisionConflict,
  cancelledChildFacts,
  makeRunFactsEntry,
  readRunFacts,
  rebuildFromEntries,
  type TranscriptAppend,
  type ContextMessage,
  type RunId,
  type TranscriptEntry,
  type TranscriptEntryKind,
  type TranscriptStorePort,
} from "@workagent/harness-runtime";
import { inTransaction, WorkspaceDb, type Db } from "./db.js";
import { FactsWriter, restoreFacts } from "./facts-codec.js";

interface Row {
  run_id: string;
  sequence: number;
  kind: string;
  payload_json: string;
  created_at: number;
}

// 一个进程可能重建 Web 服务但不退出，同 PID 的旧连接若已关闭，不再占有执行权。
const localOwners = new Map<string, Db>();
type SegmentOwner = { pid: number; token: string; released?: true; fileLock?: boolean };

function ownerAlive(db: Db, owner: SegmentOwner): boolean {
  if (owner.released) return false;
  if (owner.fileLock && db instanceof WorkspaceDb) return db.held(owner.token);
  if (owner.pid === process.pid) return localOwners.get(owner.token)?.isOpen === true;
  try {
    // 信号 0 只查进程是否存在；永不因审批耗时长而抢走仍在使用的执行权。
    process.kill(owner.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class SqliteTranscriptStore implements TranscriptStorePort {
  private readonly ranges = new Map<RunId, { next: number; end: number }>();
  private readonly factsWriter = new FactsWriter();
  constructor(private readonly db: Db, private readonly captureFiles?: () => string) {}

  /**
   * 【定】D-2：事件与 transcript 条目共用一条单调序列，这里是唯一取号点。
   *
   * ── 为什么高水位必须落库（阶段 2 的实测结论）─────────────────────────
   *
   * 阶段 1 的 in-memory 实现把计数器放在进程内，resume 时由调用方从
   * `RUN_META.lastSequence` 传 `atLeast` 抬回来。**那在真崩溃下不成立**：
   * 号按事件粒度消耗，而 RUN_META 只在轮边界写一次；崩溃落在两者之间时，
   * 那批事件用掉的号在盘上没有任何痕迹（事件不落 transcript），
   * resume 就会把它们再发一遍。
   *
   * `verify:persistence` 第一次跑就打出了「重号 5」—— 这是阶段 1 测不出来的，
   * 因为阶段 1 的「崩溃」是往 transcript 注入形态，注入的时候顺手把
   * RUN_META 也写对了。
   *
   * 所以分配器自己持久化高水位。三个下界仍然都要：
   *   - `sequence_counters`：跨进程的权威下界；
   *   - `MAX(transcript_entries.sequence)`：库被外部改过时的兜底；
   *   - `atLeast`：调用方（resume）拿到的更高的已知下界。
   */
  async nextSequence(runId: RunId, atLeast = 0, streaming = false): Promise<number> {
    // 同一执行段独占 Run。流式增量先预留整段，重启只会跳号。插话、写消息或切段立即废弃余号。
    const range = this.ranges.get(runId);
    if (streaming && range && atLeast === range.next - 1 && range.next <= range.end) return range.next++;
    const count = streaming ? 64 : 1;
    const first = inTransaction(this.db, () => this.allocate(runId, atLeast, count));
    if (streaming) this.ranges.set(runId, { next: first + 1, end: first + count - 1 });
    return first;
  }

  /** 调用方已打开事务，一次为整组记录预留连续序号。 */
  private allocate(runId: RunId, atLeast = 0, count = 1): number {
    const range = this.ranges.get(runId);
    this.ranges.delete(runId);
    const key = String(runId);
    const cur = this.db
      .prepare("SELECT high_water FROM sequence_counters WHERE run_id = ?")
      .get(key) as { high_water: number } | undefined;
    const onDisk = this.db
      .prepare("SELECT MAX(sequence) AS m FROM transcript_entries WHERE run_id = ?")
      .get(key) as { m: number | null } | undefined;
    // 同一持有者正常结束流时可归还未发出的尾号。崩溃或高水位已变化则只向前跳。
    const used = range && cur?.high_water === range.end ? range.next - 1 : cur?.high_water ?? 0;
    const next = Math.max(used, Number(onDisk?.m ?? 0), atLeast) + 1;

    this.db
      .prepare(
        `INSERT INTO sequence_counters (run_id, high_water) VALUES (?, ?)
           ON CONFLICT(run_id) DO UPDATE SET high_water = excluded.high_water`,
      )
      .run(key, next + count - 1);
    return next;
  }

  enqueueInterjection(runId: RunId, id: string, content: string, at: number): void {
    this.writeEntry({
      runId, kind: "RUN_META", createdAt: at, meta: { metaKind: "INTERJECTION_QUEUED", id, content },
    });
  }

  async append(entry: TranscriptAppend): Promise<number> {
    if (entry.decisionPoint && this.captureFiles) {
      // 文件采集是可选的本地实验。失败不得伪造可用清单，也不得把失败的分支当成模型请求。
      const files = this.captureFiles();
      return this.writeEntry({ ...entry, meta: { ...entry.meta, files } });
    }
    return this.writeEntry(entry);
  }

  async beginBudgetSegment(
    entry: TranscriptAppend & { budgetTransition: NonNullable<TranscriptAppend["budgetTransition"]> },
    insertRun?: () => void,
  ) {
    const owner: SegmentOwner = { pid: process.pid, token: randomUUID() };
    const lockDb = this.db instanceof WorkspaceDb && this.db.location() ? this.db : undefined;
    if (lockDb) {
      lockDb.hold(owner.token);
      owner.fileLock = true;
    }
    let sequence: number;
    try {
      sequence = this.writeEntry({ ...entry, meta: { ...entry.meta, budgetOwner: owner } }, true, insertRun);
    } catch (error) {
      lockDb?.release(owner.token);
      throw error;
    }
    if (!lockDb) localOwners.set(owner.token, this.db);
    let released = false;
    return {
      sequence,
      release: async (now: number) => {
        if (released) return;
        released = true;
        try {
          if (this.db.isOpen) {
            this.writeEntry({
              runId: entry.runId, kind: "RUN_META", createdAt: now,
              meta: { metaKind: "BUDGET_SEGMENT_RELEASED", budgetOwner: { ...owner, released: true } },
            });
          }
        } finally {
          lockDb?.release(owner.token);
          localOwners.delete(owner.token);
        }
      },
    };
  }

  private writeEntry(entry: TranscriptAppend, claim = false, insertRun?: () => void): number {
    // 只提交结果会让恢复错过拒批事实。只提交结算则会在下一次重放时重复累计。
    let committed: (() => void) | undefined;
    const write = () => {
      insertRun?.();
      const { pairedFacts, runId, createdAt, budgetTransition: transition } = entry;
      if (transition) {
        const expected = transition.expectedSequence ?? null;
        const result = this.db.prepare(
          `UPDATE runs SET status = ?, updated_at = ? WHERE run_id = ? AND status = ?
             AND (? IS NULL OR ? = COALESCE((SELECT MAX(sequence) FROM transcript_entries WHERE run_id = ?), 0))`,
        ).run(transition.to, createdAt, runId, transition.from, expected, expected, runId);
        if (result.changes !== 1) throw new BudgetDecisionConflict("执行状态已变化，请刷新后确认");
        if (claim) {
          // 已在同一写事务取得 CAS，才检查持有者。另一进程不能在检查和写入之间再认领。
          this.assertIdle(runId);
          if (entry.cancelPendingChildren) this.cancelChildren(runId, createdAt);
        }
      }
      const { pairedToolResult } = entry;
      const count = 1 + Number(!!pairedToolResult) + Number(!!pairedFacts);
      const sequence = this.allocate(runId, 0, count);
      if (entry.decisionPoint) {
        const children = entry.decisionPoint.hasChildren ? this.db.prepare(
          `SELECT r.run_id AS runId, r.status, (SELECT MAX(sequence) FROM transcript_entries t
            WHERE t.run_id = r.run_id) AS sequence FROM runs r JOIN run_specs s ON s.run_spec_id = r.run_spec_id
            WHERE json_extract(s.spec_json, '$.origin.parentRunId') = ? ORDER BY r.rowid`,
        ).all(runId) : [];
        entry = { ...entry, meta: { ...entry.meta, children } };
      }
      committed = this.insert(entry, sequence);
      if (pairedToolResult) {
        this.insert({ runId, kind: "MESSAGE", createdAt, message: pairedToolResult }, sequence + 1);
      }
      const lastSequence = sequence + count - 1;
      if (!pairedFacts) return lastSequence;
      if (entry.withdrawArtifacts?.length) {
        // 只有成功认领者可以更新本 Run 的登记。后续写入事实失败时，旧登记和检查点同时保留。
        const withdraw = this.db.prepare("UPDATE artifacts SET verified = 0, verify_detail = ? WHERE run_id = ? AND artifact_id = ?");
        for (const { artifactId, detail } of entry.withdrawArtifacts) withdraw.run(detail, runId, artifactId);
      }
      committed = this.insert(makeRunFactsEntry(runId, { ...pairedFacts, lastSequence }, createdAt), lastSequence);
      return lastSequence;
    };
    const last = inTransaction(this.db, write);
    committed?.();
    return last;
  }

  private assertIdle(runId: RunId) {
    const row = this.db.prepare(
      `SELECT json_extract(payload_json, '$.meta.budgetOwner') AS owner
         FROM transcript_entries WHERE run_id = ? AND kind IN ('MESSAGE','RUN_META') AND CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.meta.budgetOwner') END = 'object'
         ORDER BY sequence DESC LIMIT 1`,
    ).get(runId) as { owner: string } | undefined;
    if (row && ownerAlive(this.db, JSON.parse(row.owner))) {
      throw new BudgetDecisionConflict("任务仍有执行者，请勿重复恢复");
    }
  }

  /** 已独占父执行。只处理直接子任务，关闭失败时与父决策一起回滚，不启动任何执行器。 */
  private cancelChildren(parentId: RunId, at: number) {
    const pending = this.db.prepare(
      `SELECT r.run_id FROM runs r JOIN run_specs s ON s.run_spec_id = r.run_spec_id
       WHERE json_extract(s.spec_json, '$.origin.parentRunId') = ? AND r.status IN ('PAUSED','RUNNING')`,
    ).all(parentId) as unknown as { run_id: RunId }[];
    for (const { run_id: id } of pending) {
      this.assertIdle(id);
      const facts = readRunFacts(this.readEntries(id));
      if (!facts) throw new Error("子任务缺少运行记录，无法安全结束。");
      const lastSequence = this.allocate(id);
      const cancelled = { ...cancelledChildFacts(facts), lastSequence };
      this.insert(makeRunFactsEntry(id, cancelled, at), lastSequence);
      this.db.prepare("UPDATE runs SET status = 'CANCELLED', updated_at = ? WHERE run_id = ?").run(at, id);
    }
  }

  private insert(entry: Omit<TranscriptEntry, "sequence">, sequence: number) {
    const encoded = this.factsWriter.encode(entry, sequence);
    const payload = JSON.stringify({
      message: entry.message,
      compactSummary: entry.compactSummary,
      compactKept: entry.compactKept,
      meta: encoded?.meta ?? entry.meta,
    });

    this.db
      .prepare(
        `INSERT INTO transcript_entries
           (run_id, sequence, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(String(entry.runId), sequence, entry.kind, payload, entry.createdAt);
    return encoded?.committed;
  }

  async rebuildMessages(runId: RunId): Promise<ContextMessage[]> {
    return rebuildFromEntries(await this.readAll(runId));
  }

  async readRunSummary(runId: RunId) {
    // facts-codec 只增量编码核验数组。用量和终态完整保留，倒读最新一行即可。
    const row = this.db.prepare(
      `SELECT run_id, sequence, kind, payload_json, created_at FROM transcript_entries
       WHERE run_id = ? AND kind = 'RUN_META' AND json_extract(payload_json, '$.meta.metaKind') = 'RUN_FACTS'
       ORDER BY sequence DESC LIMIT 1`,
    ).get(runId) as unknown as Row | undefined;
    if (!row) return;
    const facts = readRunFacts([toEntry(row)]);
    if (!facts?.budgetUsage) throw new Error("任务缺少已提交的用量。");
    return { budgetUsage: facts.budgetUsage, finalOutcome: facts.finalOutcome };
  }

  async readAll(runId: RunId): Promise<TranscriptEntry[]> {
    return this.readEntries(runId);
  }

  private readEntries(runId: RunId): TranscriptEntry[] {
    const rows = this.db
      .prepare(
        `SELECT run_id, sequence, kind, payload_json, created_at
           FROM transcript_entries WHERE run_id = ? ORDER BY sequence ASC`,
      )
      .all(String(runId)) as unknown as Row[];
    return restoreFacts(rows.map((r) => toEntry(r)));
  }

  async readForInspection(runId: RunId, throughSequence = Number.MAX_SAFE_INTEGER): Promise<TranscriptEntry[]> {
    // rebuildFromEntries 只取最新的压缩快照。旧边界仍占一个序号和条目，
    // 避免长对话每次刷新都解码成百上千份已经过期的消息副本。
    // 历史检查点在 SQL 层截断，后续的条目和压缩边界都不能影响这个前缀。
    const rows = this.db.prepare(
      "SELECT run_id, sequence, kind, created_at, " +
      "CASE WHEN kind = 'COMPACT_BOUNDARY' AND sequence < " +
      "(SELECT MAX(sequence) FROM transcript_entries WHERE run_id = ? AND sequence <= ? AND kind = 'COMPACT_BOUNDARY') " +
      "THEN '{}' ELSE payload_json END AS payload_json " +
      "FROM transcript_entries WHERE run_id = ? AND sequence <= ? ORDER BY sequence ASC",
    ).all(runId, throughSequence, runId, throughSequence) as unknown as Row[];
    return restoreFacts(rows.map(toEntry));
  }

}

/**
 * 行 → TranscriptEntry。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】payload 解析失败**必须抛**，并点名是哪一条。
 *
 * 它此前退化成一条空 payload 的条目，注释写着「一条坏行不该让整个 Run
 * 无法恢复」。那句话把代价说反了 —— 被静默丢掉的可能是：
 *
 *   MESSAGE          恢复出来的上下文少一段，而模型不会发现；
 *   RUN_META         预算、验证事实、恢复项、序号下界一起归零；
 *   ACTION_FACT      执行前指纹消失 → §18.2 的分支判定换一条路走；
 *   COMPACT_BOUNDARY 重建从错误的位置开始。
 *
 * 也就是说：**一条坏数据不会失败，会被解释成「这些事实从未存在」**。
 * 这和本批删掉逐行 `schemaVersion` 跳过的理由是同一条 —— 那次删了，
 * 而同一个文件里这一处留着，口径不一致（codex 二次评审 P1-3）。
 * ══════════════════════════════════════════════════════════════════════
 */
function toEntry(r: Row): TranscriptEntry {
  let payload: {
    message?: ContextMessage;
    compactSummary?: ContextMessage;
    compactKept?: ContextMessage[];
    meta?: Record<string, unknown>;
  };
  try {
    payload = JSON.parse(r.payload_json) as typeof payload;
  } catch (err) {
    throw new Error(
      `transcript 条目损坏，无法解析 payload：run=${r.run_id} sequence=${r.sequence} ` +
        `kind=${r.kind}（${(err as Error).message}）。\n` +
        `恢复的唯一来源就是它 —— 跳过这一条会把「读不出来」变成「从未发生过」。`,
    );
  }

  const entry: TranscriptEntry = {
    runId: r.run_id as RunId,
    sequence: Number(r.sequence),
    kind: r.kind as TranscriptEntryKind,
    createdAt: Number(r.created_at),
  };
  if (payload.message) entry.message = payload.message;
  if (payload.compactSummary) entry.compactSummary = payload.compactSummary;
  if (payload.compactKept) entry.compactKept = payload.compactKept;
  if (payload.meta) entry.meta = payload.meta;
  return entry;
}

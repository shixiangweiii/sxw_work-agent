/**
 * 一个执行段只追加核验、产物与完成记录。每轮重复写全量前缀会让数据库按轮数平方增长。
 * 只在仍持有同一组数组时保存尾部，换段或数组替换即开启新的完整前缀。可清空的恢复项不压缩。
 */
import { RUN_FACTS_META_KIND, type ResumableRunFacts, type TranscriptEntry } from "@workagent/harness-runtime";

const fields = ["verifications", "artifactChecks", "completionSignals"] as const;

interface Cursor {
  runId: string;
  sequence: number;
  arrays: Array<unknown[] | undefined>;
  sizes: number[];
}

export class FactsWriter {
  // 借用循环持有的数组身份，不额外保留已结束 Run。事务提交失败时游标不前进。
  private readonly cursors = new WeakMap<unknown[], Cursor>();
  private readonly latest = new Map<string, number>();

  encode(entry: Omit<TranscriptEntry, "sequence">, sequence: number) {
    if (entry.kind !== "RUN_META" || entry.meta?.metaKind !== RUN_FACTS_META_KIND) return;
    const facts = entry.meta.facts as ResumableRunFacts;
    const arrays = fields.map((key) => facts[key]);
    const sizes = arrays.map((a) => a?.length ?? 0);
    const prev = this.cursors.get(facts.verifications);
    const meta = { ...entry.meta };
    if (prev && prev.runId === entry.runId && prev.sequence === this.latest.get(entry.runId) &&
        arrays.every((a, i) => a === prev.arrays[i] && sizes[i]! >= prev.sizes[i]!)) {
      meta.baseSequence = prev.sequence;
      meta.facts = {
        ...facts,
        ...Object.fromEntries(fields.map((key, i) => [key, arrays[i]?.slice(prev.sizes[i])])),
      };
    }
    return {
      meta,
      committed: () => {
        const cursor = { runId: entry.runId, sequence, arrays, sizes };
        this.cursors.set(facts.verifications, cursor);
        // 淘汰仅导致下一次多写一份全量事实。旧数组即使被重用也不能接回过期的前缀。
        this.latest.set(entry.runId, sequence);
        if (this.latest.size > 128) this.latest.delete(this.latest.keys().next().value!);
      },
    };
  }
}

/** 旧轮次通常只展示预算标量。共享不可变前缀，实际读取数组时才生成对应长度的快照。 */
export function restoreFacts(entries: TranscriptEntry[]): TranscriptEntry[] {
  let previous: number | undefined;
  let arrays: unknown[][] = [];
  for (const entry of entries) {
    if (entry.kind !== "RUN_META" || entry.meta?.metaKind !== RUN_FACTS_META_KIND) continue;
    const meta = entry.meta;
    const facts = meta.facts as ResumableRunFacts;
    if (meta.baseSequence === undefined) arrays = fields.map(() => []);
    else if (previous !== meta.baseSequence) {
      throw new Error(`累计事实缺少前序记录：run=${entry.runId} sequence=${entry.sequence}`);
    }
    delete meta.baseSequence;
    previous = entry.sequence;
    fields.forEach((key, index) => {
      const values = facts[key];
      if (!values) return;
      const prefix = arrays[index]!;
      for (const item of values) prefix.push(item);
      const length = prefix.length;
      Object.defineProperty(facts, key, { enumerable: true, get: () => prefix.slice(0, length) });
    });
  }
  return entries;
}

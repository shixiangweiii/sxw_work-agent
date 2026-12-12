/**
 * 详情和 SSE 只需要最新一段。倒序按字节找换行，先拼合完整的 UTF-8 行再解析，
 * 这样既不会在 64 KiB 边界切坏中文，也不会为了 40 轮读入整个年度任务。
 * 只用于可缺省的诊断事件，恢复始终走 SQLite。
 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import type { RunEvent, RunOutcome } from "@workagent/harness-runtime";

function* backwards(path: string): Generator<Record<string, unknown>> {
  if (!existsSync(path)) return;
  const fd = openSync(path, "r");
  try {
    let end = fstatSync(fd).size;
    const fragments: Buffer[] = [];
    function parseLine(start: Buffer) {
      const bytes = fragments.length ? Buffer.concat([start, ...fragments.reverse()]) : start;
      fragments.length = 0;
      if (!bytes.length) return;
      try {
        const obj = JSON.parse(bytes.toString("utf8"));
        if (obj && typeof obj === "object") return obj;
      } catch { /* 崩溃时最后一行可能只写了一半。 */ }
    }
    while (end > 0) {
      const length = Math.min(end, 64 * 1024);
      end -= length;
      const block = Buffer.allocUnsafe(length);
      let size = readSync(fd, block, 0, length, end);
      while (size > 0) {
        const split = block.lastIndexOf(10, size - 1);
        if (split < 0) break;
        const row = parseLine(block.subarray(split + 1, size));
        if (row) yield row;
        size = split;
      }
      if (size) fragments.push(block.subarray(0, size));
    }
    const first = parseLine(Buffer.alloc(0));
    if (first) yield first;
  } finally {
    closeSync(fd);
  }
}

export function loadTraceEvents(path: string, since = 0, tail?: number): RunEvent[] {
  const found: RunEvent[] = [];
  for (const { kind, ...row } of backwards(path)) {
    if (kind !== "event" || row.type === "ModelStreamDelta" || typeof row.sequence !== "number") continue;
    if (row.sequence <= since) break;
    found.push(row as unknown as RunEvent);
    if (tail && found.length >= tail) break;
  }
  return found.reverse();
}

export function loadTraceOutcome(path: string): RunOutcome | undefined {
  for (const row of backwards(path)) {
    if (row.kind === "header") break;
    if (row.kind === "footer") return (row.outcome ?? undefined) as RunOutcome | undefined;
  }
  return undefined;
}

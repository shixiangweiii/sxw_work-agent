/**
 * 详情和 SSE 只需要最新一段。倒序按字节找换行，先拼合完整的 UTF-8 行再解析，
 * 这样既不会在 64 KiB 边界切坏中文，也不会为了 40 轮读入整个年度任务。
 * 只用于可缺省的诊断事件，恢复始终走 SQLite。
 */
import { backwards } from "../../cli/src/trace/backwards.js";
import type { RunEvent, RunOutcome } from "@workagent/harness-runtime";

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

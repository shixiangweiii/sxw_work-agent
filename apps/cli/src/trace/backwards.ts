/** 从最新行开始读，保留跨块的 UTF-8 字节。进程中断写下的半行不参与投影。 */
import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";

export function* backwards(path: string, onMissingNewline?: () => void): Generator<Record<string, unknown>> {
  if (!existsSync(path)) return;
  const fd = openSync(path, "r");
  try {
    const sizeBytes = fstatSync(fd).size;
    let end = sizeBytes;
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
      if (end + size === sizeBytes && block[size - 1] !== 10) onMissingNewline?.();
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

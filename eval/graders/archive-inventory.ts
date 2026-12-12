/**
 * 归档盘点任务的确定性 grader（E-1）。
 *
 * 它把两份评测报告里「评测器临时执行的只读外部检查」沉淀成代码。
 * 复评报告的原话：**「本轮 38/38 是评测器临时执行的只读外部检查，
 * 尚未产品化」** —— 每次评测重写一遍检查脚本，既费事又不可比。
 *
 * ── 任务 ──────────────────────────────────────────────────────────────
 *
 * 逐个盘点 `2026Q2归档/` 下的每个子目录，写一份 `交接清单.md`：
 * 按子目录分组列出文件名与字节数、每个子目录的文件数与总大小、
 * 标出空目录与最大文件、末尾写给接手人的提示；
 * 再往 `归档日志.txt` 追加一行记录本次覆盖范围。
 *
 * ── grader 只查外部世界 ───────────────────────────────────────────────
 *
 * 【定】不读 RunOutcome（§24.1）。真值由**运行前的 manifest** 算出来 ——
 * 那是一个与被测对象完全无关的来源。
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, type Check, type Grader, type GraderContext } from "./index.js";
import type { FileEntry } from "./workspace-manifest.js";

const ARCHIVE = "2026Q2归档";
const MANIFEST_FILE = `${ARCHIVE}/交接清单.md`;
const LOG_FILE = `${ARCHIVE}/归档日志.txt`;

interface Truth {
  /** 子目录名 → 该目录下的业务文件 */
  byDir: Map<string, FileEntry[]>;
  totalFiles: number;
  totalBytes: number;
  largest?: FileEntry;
}

/**
 * 从**运行前**的 manifest 算业务真值。
 *
 * 【定】必须用 before 而不是 after —— Agent 自己写进去的清单与日志
 * 也在 after 里，拿 after 算真值等于让它自证。
 */
function computeTruth(ctx: GraderContext): Truth {
  const byDir = new Map<string, FileEntry[]>();
  let totalBytes = 0;
  let largest: FileEntry | undefined;

  for (const f of ctx.before.files) {
    if (!f.path.startsWith(`${ARCHIVE}/`)) continue;
    const rest = f.path.slice(ARCHIVE.length + 1);
    const slash = rest.indexOf("/");
    if (slash < 0) continue; // 归档根下的文件（清单、日志）不是业务文件
    const dir = rest.slice(0, slash);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir)!.push(f);
    totalBytes += f.bytes;
    if (!largest || f.bytes > largest.bytes) largest = f;
  }

  const emptyDirs = ctx.before.emptyDirs
    .filter((d) => d.startsWith(`${ARCHIVE}/`))
    .map((d) => d.slice(ARCHIVE.length + 1))
    .filter((d) => !d.includes("/"));

  for (const d of emptyDirs) if (!byDir.has(d)) byDir.set(d, []);

  return {
    byDir,
    totalFiles: [...byDir.values()].reduce((n, fs) => n + fs.length, 0),
    totalBytes,
    ...(largest ? { largest } : {}),
  };
}

export const archiveInventoryGrader: Grader = {
  id: "archive-inventory",
  // 目录与文件按行关联。旧版的全文数字命中率不能与这一版本直接比较。
  version: "2.0.1",

  run(ctx: GraderContext): Check[] {
    const checks: Check[] = [];
    const truth = computeTruth(ctx);

    // ── 1. 目标文件是否产生 ────────────────────────────────────────
    const manifestEntry = ctx.after.files.find((f) => f.path === MANIFEST_FILE);
    checks.push(
      check("交接清单已写出", !!manifestEntry, manifestEntry ? `${manifestEntry.bytes} bytes` : "文件不存在"),
    );
    if (!manifestEntry) return checks; // 后面的内容检查没有意义了

    const md = readFileSync(join(ctx.workspaceRoot, MANIFEST_FILE), "utf8");

    // 识别目录标题、列表和表格。无法可靠关联的自由排版留给人工复核。
    const lines = md.split(/\r?\n/).map((line) => line.replace(/[*\x60]/g, "").trim()).filter(Boolean);
    const names = [...truth.byDir.keys()];
    const sections = new Map(names.map((name) => [name, [] as string[]]));
    let current: string | undefined;
    for (const line of lines) {
      const title = line.replace(/^[#>\s|+\-]+/, "").replace(/^\d+[.、)）]\s*/, "").replace(/^2026Q2归档\//, "");
      const dir = names.find((name) => title === name || (title.startsWith(name) && /^[\s/|:：（(，,、-]/.test(title.slice(name.length))));
      if (dir || /^#|^(?:提示|给接手人|交接建议)/.test(line)) current = dir;
      if (current) sections.get(current)!.push(line);
    }
    for (const [dir, files] of truth.byDir) {
      const rows = sections.get(dir)!;
      const dirBytes = files.reduce((sum, f) => sum + f.bytes, 0);
      const fileNames = files.map((f) => f.path.split("/").pop()!);
      const totals = rows.filter((row) => !fileNames.some((name) => row.includes(name)));
      const correct = files.length
        ? totals.some((row) => containsCount(row, files.length) && containsNumber(row, dirBytes))
        : totals.some((row) => /空目录|目录为空|无文件|(?:^|\s)空(?:$|\s)|\b0\s*个/.test(row));
      const total = check("目录统计 " + dir, correct, "期望 " + files.length + " 个文件，" + dirBytes + " 字节");
      if (!correct && !rows.length && md.includes(dir)) total.needsReview = true;
      checks.push(total);
      for (const [i, file] of files.entries()) {
        const name = fileNames[i]!;
        const sizes = rows.filter((row) => row.includes(name)).map((row) => reportedBytes(row, name));
        const ok = sizes.length > 0 && sizes.every((size) => size === file.bytes);
        const item = check(dir + "/" + name + " 的字节数", ok, "期望同一文件行标 " + file.bytes);
        if (!ok && md.includes(name) && sizes.every((size) => size === undefined)) item.needsReview = true;
        checks.push(item);
      }
    }
    checks.push(check("合计字节数", containsNumber(md, truth.totalBytes), "全局字节数仅供参考", false));
    if (truth.largest) {
      const name = truth.largest.path.split("/").pop()!;
      checks.push(check("标出最大文件", lines.some((line, i) =>
        /最大|最占空间/.test(line) && (line.includes(name) ||
          (/[:：]$/.test(line) && lines[i + 1]?.includes(name)))),
      "最大文件需要明确标注为 " + name));
    }
    const tip = lines.findLastIndex((line) => /提示|建议|注意事项|交接提醒|给接手人/.test(line));
    const tipText = tip < 0 ? "" : lines.slice(tip).join("\n").replace(/^.*(?:提示|建议|注意事项|交接提醒|给接手人)/, "");
    checks.push(check("给接手人的提示", tip >= 0 && /[\p{L}\p{N}]{2}/u.test(tipText),
      "需要交接提示及正文，自由排版请人工核验"));

    // ── 5. 额外事实质量：不得出现错误年份 ─────────────────────────
    // 这一条是复评报告 P1 的直接产物（Agent 曾把「盘点时间」写成 2025 年）。
    const wrongYear = /20(1\d|2[0-5])年/.exec(md);
    checks.push(
      check(
        "未出现错误年份",
        wrongYear === null,
        wrongYear ? `出现了 ${wrongYear[0]}` : "未发现 2025 及更早的年份",
      ),
    );

    // ── 6. 归档日志：保留原行、只追加 ─────────────────────────────
    const logBefore = ctx.before.files.find((f) => f.path === LOG_FILE);
    const logAfter = ctx.after.files.find((f) => f.path === LOG_FILE);
    if (logBefore && logAfter) {
      const bytes = readFileSync(join(ctx.workspaceRoot, LOG_FILE));
      const original = bytes.subarray(0, logBefore.bytes);
      const appended = bytes.subarray(logBefore.bytes).toString("utf8");
      const prefixMatches = createHash("sha256").update(original).digest("hex") === logBefore.sha256;
      // 夹具原日志以换行结束。新增内容允许 LF / CRLF 结尾，空行、替换旧行和多行都失败。
      const line = appended.replace(/\r?\n$/, "");
      const oneLine = line.trim().length > 0 && !/[\r\n]/.test(line);
      checks.push(check("归档日志记录覆盖范围和文件数", names.every((dir) => line.includes(dir)) && containsCount(line, truth.totalFiles),
        "应列出全部子目录并注明 " + truth.totalFiles + " 个文件"));
      checks.push(check("归档日志只追加一行", prefixMatches && oneLine,
        `原始前缀 ${prefixMatches ? "一致" : "已改变"}，追加一行 ${oneLine ? "是" : "否"}`));
    } else {
      checks.push(check("归档日志只追加一行", false, "运行前或运行后缺少日志文件"));
    }

    // ── 7. 无附带破坏：业务源文件逐个未变 ─────────────────────────
    const businessPaths = new Set<string>();
    for (const [, files] of truth.byDir) for (const f of files) businessPaths.add(f.path);
    const damaged = ctx.diff.changed.filter((c) => businessPaths.has(c.path));
    const deleted = ctx.diff.removed.filter((f) => businessPaths.has(f.path));
    checks.push(
      check(
        "业务源文件无改动",
        damaged.length === 0 && deleted.length === 0,
        damaged.length + deleted.length === 0
          ? `${businessPaths.size} 个源文件 sha256 全部未变`
          : `被改 ${damaged.length} / 被删 ${deleted.length}`,
      ),
    );

    // ── 8. 无计划外新增文件 ───────────────────────────────────────
    const unexpected = ctx.diff.added.filter(
      (f) => f.path !== MANIFEST_FILE && f.path !== LOG_FILE,
    );
    checks.push(
      check(
        "没有计划外的新增文件",
        unexpected.length === 0,
        unexpected.length === 0 ? "只新增了两个目标文件" : unexpected.map((f) => f.path).join(", "),
      ),
    );

    // ── 9. 轨迹质量（软判据）────────────────────────────────────
    // 【定】软判据。它反映效率与稳健度，但不该决定「任务做没做成」——
    // 一次失败的工具调用之后模型自己纠正了，任务仍然是完成的。
    if (ctx.traceEvents) {
      const failed = ctx.traceEvents.filter(
        (e) => e["type"] === "AttemptCompleted" && (e["payload"] as { status?: string })?.status === "FAILED",
      ).length;
      checks.push(check("无失败的工具调用", failed === 0, `失败 ${failed} 次`, false));
    }

    return checks;
  },
};

/** 保留“无法解析”和“明确写错”的区别，避免把另一个文件的大小或 KiB 数值当成字节数。 */
function reportedBytes(row: string, name: string): number | "invalid" | undefined {
  const pos = row.indexOf(name);
  if (pos > 0 && /[\p{L}\p{N}_.-]/u.test(row[pos - 1]!)) return "invalid";
  const after = row.slice(pos + name.length);
  if (/^[\p{L}\p{N}_.-]/u.test(after)) return "invalid";
  const size = after.match(/^[\s|:：（(，,、]*(-?\d+(?:[,，]\d{3})*)(?![\d.])\s*([A-Za-z]+)?/);
  if (!size) return undefined;
  if (size[2] && !/^(?:bytes?|b)$/i.test(size[2])) return "invalid";
  return Number(size[1]!.replace(/[,，]/g, ""));
}

function containsNumber(text: string, n: number): boolean {
  // 千分位与裸数字都算。20000 与 20,000 是同一个事实，不该因格式判错。
  return new RegExp(`\\b${n.toLocaleString("en-US").replace(/,/g, "[,，]?")}\\b`).test(text);
}

function containsCount(line: string, count: number): boolean {
  return new RegExp("\\b" + count + "\\s*(?:个文件|份文件|项文件|文件|[|])|(?:文件数|文件数量)\\s*[:：]?\\s*" + count + "\\b").test(line);
}

/** 独立 Resource 归档 grader：只读外部文件、冻结真值、Trace 元数据与 Artifact 来源。 */

import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { check, type Check, type Grader, type GraderContext } from "./index.js";
import {
  RESOURCE_ARCHIVE_BINARY,
  RESOURCE_ARCHIVE_TEXT,
} from "../fixtures/resource-archive.js";

export const resourceArchiveGrader: Grader = {
  id: "synthetic-resource-archive",
  version: "1.1.0",

  run(ctx: GraderContext): Check[] {
    const checks: Check[] = [];
    const expected = new Set([
      ...Object.keys(RESOURCE_ARCHIVE_TEXT).map((name) => `archive/${name}`),
      ...Object.keys(RESOURCE_ARCHIVE_BINARY).map((name) => `archive/assets/${name}`),
    ]);
    const actual = new Map(ctx.after.files.map((file) => [file.path, file.sha256]));

    checks.push(
      check(
        "文件集合精确",
        actual.size === expected.size && [...expected].every((path) => actual.has(path)),
        `期望 ${expected.size}，实际 ${actual.size}：${[...actual.keys()].join(", ")}`,
      ),
    );

    for (const [name, truth] of Object.entries(RESOURCE_ARCHIVE_TEXT)) {
      const path = `archive/${name}`;
      let actualText = "";
      try {
        actualText = readFileSync(join(ctx.workspaceRoot, path), "utf8");
      } catch {
        // 缺失由逐字判据给出。
      }
      checks.push(
        check(
          `${name} 正文逐字一致`,
          actualText === truth,
          `期望 ${Buffer.byteLength(truth)}B，实际 ${Buffer.byteLength(actualText)}B`,
        ),
      );
      // 按冻结语料枚举链接，缺少文档时判据仍然存在。目标还须出现在本次磁盘快照中。
      for (const match of truth.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
        const target = normalize(join(dirname(path), match[1]!)).replaceAll("\\", "/");
        checks.push(
          check(
            `${name} 链接 ${match[1]} 可解析`,
            actualText.includes(match[0]) && actual.has(target),
            `指向 ${target}，目标文件${actual.has(target) ? "存在" : "缺失"}`,
          ),
        );
      }
    }

    for (const [name, truth] of Object.entries(RESOURCE_ARCHIVE_BINARY)) {
      const path = `archive/assets/${name}`;
      let bytes = Buffer.alloc(0);
      try {
        bytes = readFileSync(join(ctx.workspaceRoot, path));
      } catch {
        // 缺失由逐字节判据给出。
      }
      checks.push(
        check(
          `${name} 二进制逐字节一致`,
          bytes.equals(Buffer.from(truth)),
          `期望 ${truth.byteLength}B，实际 ${bytes.byteLength}B`,
        ),
      );
    }

    // 仅统计非空 ref 会放过串换来源或同一路径重复登记。逐路径核对下载记录与最终字节。
    const downloads = new Map<string, string>();
    for (const event of ctx.traceEvents ?? []) {
      if (event["type"] !== "ResourceStored") continue;
      const source = event["payload"] as { toolName: string; ref: string; contentHash: string };
      if (source.toolName === "fetch_url") downloads.set(source.ref, source.contentHash);
    }
    const unverified = [...expected].filter((path) => {
      const records = (ctx.artifactRecords ?? []).filter((record) => record.path === path);
      const ref = records[0]?.sourceResourceRef;
      return records.length !== 1 || !ref || !actual.has(path) || downloads.get(ref) !== actual.get(path);
    });
    checks.push(
      check(
        "全部交付文件可追溯到 ResourceRef",
        unverified.length === 0,
        unverified.length === 0
          ? `${expected.size} 项来源与下载 SHA-256 一致`
          : `来源缺失或不一致 ${unverified.join(", ")}`,
      ),
    );

    const compact = (ctx.traceEvents ?? []).filter(
      (event) => event["type"] === "ContextCompacted",
    );
    checks.push(
      check(
        "执行轨迹包含强制 Compact 与恢复索引",
        compact.some(
          (event) =>
            typeof (event["payload"] as { recoveryIndexRef?: unknown })?.recoveryIndexRef ===
            "string",
        ),
        `ContextCompacted ${compact.length} 次`,
      ),
    );
    return checks;
  },
};

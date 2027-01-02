/**
 * 交付文件复核【机制工具】
 * 服务的机制是 Artifact 最终结算。不做它会怎样？登记后被编辑或替换的文件仍会以旧版本交付。
 */
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { canonicalWorkspacePath, fileLogicalId, type ArtifactRecord } from "@workagent/harness-runtime";
import { openSingleLinkFile } from "../fs/fs-common.js";

/** 仅从磁盘读取，不接触先前登记时的内存副本。拒绝目录换链、尾部链接和特殊文件。 */
export function diskDeliveryCheck(workspaceRoot: string) {
  const root = canonicalWorkspacePath(workspaceRoot);
  return async (record: ArtifactRecord): Promise<boolean> => {
    if (!record.path || isAbsolute(record.path)) return false;
    const path = resolve(root, fileLogicalId(root, record.path));
    if (!path.startsWith(root + sep) || await realpath(workspaceRoot) !== root || await realpath(path) !== path) return false;
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || Number(before.size) !== record.sizeBytes) return false;
    const matches = (s: typeof before) => s.dev === before.dev && s.ino === before.ino &&
      s.size === before.size && s.ctimeNs === before.ctimeNs && s.nlink === 1n;
    // 用 O_NOFOLLOW 和 O_NONBLOCK 打开，再检查描述符。即使检查后被换成管道也不会在打开时挂起。
    const file = await openSingleLinkFile(path);
    try {
      if (!matches(await file.stat({ bigint: true })) || await realpath(path) !== path) return false;
      const digest = createHash("sha256");
      const chunk = Buffer.allocUnsafe(128 * 1024);
      let remaining = record.sizeBytes;
      while (remaining > 0) {
        const { bytesRead } = await file.read(chunk, 0, Math.min(remaining, chunk.length), null);
        if (!bytesRead) return false;
        digest.update(chunk.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      return digest.digest("hex") === record.contentHash && matches(await file.stat({ bigint: true })) &&
        matches(await lstat(path, { bigint: true })) && await realpath(path) === path;
    } finally {
      await file.close();
    }
  };
}

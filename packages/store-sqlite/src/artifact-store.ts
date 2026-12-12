/**
 * 文件登记只保存版本、归属和字节摘要。磁盘内容可能已被下一版替换。
 * 仅同 Run、同角色、同内容复用最新版本，保留原版本的验证结果和来源。
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  ArtifactRecord,
  ArtifactRegistration,
  ArtifactStorePort,
  RunId,
} from "@workagent/harness-runtime";
import type { Db } from "./db.js";
import { inTransaction } from "./db.js";

interface Row {
  artifact_id: string;
  logical_id: string;
  version: number;
  run_id: string;
  role: string;
  kind: string;
  path: string | null;
  content_hash: string;
  size_bytes: number;
  source_resource_ref: string | null;
  verified: number | null;
  verify_detail: string | null;
  created_at: number;
}

export class SqliteArtifactStore implements ArtifactStorePort {
  constructor(private readonly db: Db) {}

  async register(input: ArtifactRegistration): Promise<ArtifactRecord> {
    const bytes = toBytes(input.content);
    const hash = sha256Bytes(bytes);
    const size = bytes.byteLength;
    const now = Date.now();

    return inTransaction(this.db, () => {
      const latest = this.db
        .prepare(
          `SELECT * FROM artifacts WHERE logical_id = ? ORDER BY version DESC LIMIT 1`,
        )
        .get(input.logicalId) as unknown as Row | undefined;

      if (
        latest &&
        latest.content_hash === hash &&
        latest.run_id === String(input.runId) &&
        latest.role === input.role
      ) {
        // sourceResourceRef 是这个内容版本**创建时**的来源，不追溯性改写。
        // 当前这次登记的来源由 ArtifactRegistered 事件记录；改旧行会让历史事件
        // 与数据库分叉，并把 write_file 创建的版本伪装成 Resource 产物。
        return toRecord(latest);
      }

      const version = (latest?.version ?? 0) + 1;
      // 前缀只是可读提示。标点折叠及截断会让不同文件同名；相同字节也应分别登记。
      const slug = input.logicalId.replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "");
      // 按 Unicode 码点截断，避免把扩展汉字切成半个代理对，落库时变成无法查询的编号。
      const shortName = Array.from(slug).slice(0, 40).join("") || "unnamed";
      const artifactId = `art_${shortName}_${randomUUID().replaceAll("-", "")}`;

      this.db
        .prepare(
          `INSERT INTO artifacts
             (artifact_id, logical_id, version, run_id, role, kind, path,
              content_hash, size_bytes, source_resource_ref, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          artifactId,
          input.logicalId,
          version,
          String(input.runId),
          input.role,
          input.kind,
          input.path ?? null,
          hash,
          size,
          input.sourceResourceRef ?? null,
          now,
        );

      const row = this.db
        .prepare("SELECT * FROM artifacts WHERE artifact_id = ?")
        .get(artifactId) as unknown as Row;
      return toRecord(row);
    });
  }

  async markVerified(artifactId: string, ok: boolean, detail: string): Promise<void> {
    this.db
      .prepare("UPDATE artifacts SET verified = ?, verify_detail = ? WHERE artifact_id = ?")
      .run(ok ? 1 : 0, detail, artifactId);
  }

  async get(artifactId: string): Promise<ArtifactRecord | undefined> {
    const row = this.db
      .prepare("SELECT * FROM artifacts WHERE artifact_id = ?")
      .get(artifactId) as unknown as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  async listByRun(runId: RunId): Promise<ArtifactRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at ASC")
      .all(String(runId)) as unknown as Row[];
    return rows.map(toRecord);
  }
}

function toRecord(r: Row): ArtifactRecord {
  return {
    artifactId: r.artifact_id,
    logicalId: r.logical_id,
    version: r.version,
    runId: r.run_id as RunId,
    role: r.role as ArtifactRecord["role"],
    kind: r.kind,
    ...(r.path === null ? {} : { path: r.path }),
    contentHash: r.content_hash,
    sizeBytes: r.size_bytes,
    ...(r.source_resource_ref === null
      ? {}
      : { sourceResourceRef: r.source_resource_ref }),
    // 【定】NULL → undefined，不要变成 false。
    // 「还没验过」与「验过没通过」在结算时的含义完全不同。
    ...(r.verified === null ? {} : { verified: r.verified === 1 }),
    ...(r.verify_detail === null ? {} : { verifyDetail: r.verify_detail }),
    createdAt: r.created_at,
  };
}

/**
 * 内容 → 字节。字符串按 UTF-8，字节原样。
 *
 * 【定】字符串那一档必须**保持** UTF-8 —— 换成别的编码会让所有已登记的
 * text / json 产物 hash 全变，等于把版本链（语义 ②「内容一样不开新版本」）
 * 在一次升级里整个作废，而盘上看不出来。
 */
function toBytes(content: string | Uint8Array): Buffer {
  return typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
}

function sha256Bytes(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

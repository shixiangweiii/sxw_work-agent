/**
 * `ResourceStorePort` 的 SQLite 实现。
 *
 * 字节以 SHA-256 内容寻址去重；引用表达一次独立产生，因此相同内容每次 put
 * 仍得到新的 `res_*`。文本分页是模型可见通道，完整字节读取只供本地物化。
 */

import { createHash, randomUUID } from "node:crypto";
import type {
  MaterializableResource,
  ResourcePutInput,
  ResourceReference,
  ResourceStorePort,
  ResourceTextPage,
  RunSpecId,
} from "@workagent/harness-runtime";
import { MAX_RESOURCE_BYTES, imageDimensions, isModelImageMediaType } from "@workagent/harness-runtime";
import type { Db } from "./db.js";
import { inTransaction, WorkspaceDb } from "./db.js";

interface ResourceRow {
  ref: string;
  content_hash: string;
  size_bytes: number;
  kind: ResourceReference["kind"];
  media_type: string;
  label: string;
  suggested_filename: string | null;
  redaction_disposition: ResourceReference["redactionDisposition"];
  content?: Uint8Array;
}

type TextEvidence = Pick<ResourceReference, "ref" | "contentHash" | "sizeBytes">;

export class SqliteResourceStore implements ResourceStorePort {
  private static readonly MAX_PAGE_CHARS = 12_000;
  // 只缓存上一次分页的已验文本和稀疏行号。每次仍从库确认 ref 归属和元数据。
  private pageCache?: { hash: string; version: string; text: string; offsets: number[]; totalLines: number };
  private readonly childPrefix?: string;

  constructor(private readonly db: Db, childSpecId?: RunSpecId) {
    // ref 是唯一主键。把归属写入新引用即可复用现有内容存储，已提交的每一条引用都不可改属。
    // 读取时用冻结规格重新算前缀，不能从模型提供的 ref 选择权限。普通工作区也不得读子任务专属引用。
    if (childSpecId) this.childPrefix = "res_child_" + createHash("sha256").update(childSpecId).digest("hex") + "_";
  }

  private owns(ref: string) {
    return this.childPrefix ? ref.startsWith(this.childPrefix) : !ref.startsWith("res_child_");
  }

  async put(input: ResourcePutInput): Promise<ResourceReference> {
    if (input.kind === "text" && typeof input.content !== "string") {
      throw new Error("RESOURCE_KIND_CONTENT_MISMATCH: text Resource 必须提供 string 内容");
    }
    if ((input.kind === "binary" || input.kind === "image") && typeof input.content === "string") {
      throw new Error(
        `RESOURCE_KIND_CONTENT_MISMATCH: ${input.kind} Resource 必须提供 Uint8Array 内容`,
      );
    }
    if (
      (input.kind === "text" && input.redactionDisposition !== "TEXT_REDACTED") ||
      (input.kind === "binary" &&
        input.redactionDisposition !== "OPAQUE_BINARY_NOT_TEXT_SCANNED") ||
      (input.kind === "image" &&
        input.redactionDisposition !== "IMAGE_NOT_REDACTED_SENT_TO_MODEL")
    ) {
      throw new Error("RESOURCE_REDACTION_DISPOSITION_MISMATCH: 处置标记与 Resource kind 不一致");
    }
    /**
     * 【定】模型可见图像在**入库时**就验明正身（ADR-0013）：媒体类型在白名单里、
     * 签名与尺寸元数据符合声明。完整解码仍由图像消费端负责。
     *
     * 理由是去向：这份字节之后会被原样装进模型请求。一个声称是 PNG、实际是任意
     * 字节的 image Resource，会在编译上下文时变成一个端点拒收（或静默丢弃）的
     * 请求块 —— 而那一刻离产生它的工具已经隔了好几轮，查都查不到源头。
     */
    if (input.kind === "image") {
      if (!isModelImageMediaType(input.mediaType)) {
        throw new Error(
          `RESOURCE_IMAGE_MEDIA_TYPE: ${input.mediaType} 不是模型可见图像支持的类型（image/png、image/jpeg）`,
        );
      }
      if (!imageDimensions(input.content as Uint8Array, input.mediaType)) {
        throw new Error("RESOURCE_IMAGE_UNREADABLE: 字节不是可识别的 PNG / JPEG");
      }
    }
    const bytes =
      typeof input.content === "string"
        ? Buffer.from(input.content, "utf8")
        : Buffer.from(input.content);
    if (bytes.byteLength > MAX_RESOURCE_BYTES) {
      throw new Error(
        `RESOURCE_TOO_LARGE: ${bytes.byteLength} 字节超过单个 Resource 的 ${MAX_RESOURCE_BYTES} 字节上限`,
      );
    }

    const contentHash = createHash("sha256").update(bytes).digest("hex");
    const ref = `${this.childPrefix ?? "res_"}${randomUUID().replaceAll("-", "")}`;
    const createdAt = Date.now();

    inTransaction(this.db, () => {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO resource_blobs (content_hash, size_bytes, content) VALUES (?, ?, ?)",
        )
        .run(contentHash, bytes.byteLength, bytes);
      this.db
        .prepare(
          `INSERT INTO resource_refs
             (ref, content_hash, kind, media_type, label, suggested_filename,
              redaction_disposition, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ref,
          contentHash,
          input.kind,
          input.mediaType,
          input.label,
          input.suggestedFilename ?? null,
          input.redactionDisposition,
          createdAt,
        );
    });

    return {
      ref,
      contentHash,
      sizeBytes: bytes.byteLength,
      kind: input.kind,
      mediaType: input.mediaType,
      label: input.label,
      ...(input.suggestedFilename === undefined
        ? {}
        : { suggestedFilename: input.suggestedFilename }),
      redactionDisposition: input.redactionDisposition,
    };
  }

  private checkedText(expected: TextEvidence) {
    // select 在返回字节之前已经核对实际大小与内容摘要。还需比对原回执，不能单信当前资源表。
    const row = this.select(expected.ref, true);
    if (this.childPrefix || !row?.content || row.kind !== "text" || row.redaction_disposition !== "TEXT_REDACTED" ||
        row.content_hash !== expected.contentHash || row.size_bytes !== expected.sizeBytes) {
      throw new Error("历史文本证据缺失或不一致，拒绝导入。");
    }
    return row;
  }

  /** 还原文件前逐条预检，不在内存中保留整份历史。正式复制时仍须重新核对。 */
  expandTextReferences(refs: Iterable<TextEvidence>) {
    const all = new Map<string, TextEvidence>();
    const include = (item: TextEvidence) => {
      if (typeof item.ref !== "string" || typeof item.contentHash !== "string" ||
          !Number.isSafeInteger(item.sizeBytes)) throw new Error("历史文本引用格式无效。");
      const prior = all.get(item.ref);
      if (prior && (prior.contentHash !== item.contentHash || prior.sizeBytes !== item.sizeBytes)) {
        throw new Error("历史文本引用存在冲突。");
      }
      all.set(item.ref, { ref: item.ref, contentHash: item.contentHash, sizeBytes: item.sizeBytes });
    };
    for (const ref of refs) include(ref);
    // 只解析运行时生成的有类型、版本和条数的 JSONL 索引。普通正文即便像引用也不可扩展。
    for (const expected of all.values()) {
      const row = this.checkedText(expected);
      if (row.media_type.split(";")[0] !== "application/vnd.workagent.resource-index+jsonl") continue;
      const lines = new TextDecoder("utf8", { fatal: true }).decode(row.content).split("\n");
      const header = JSON.parse(lines[0]!);
      if (header?.type !== "RESOURCE_REFERENCE_INDEX" || header.version !== 2 ||
          header.resourceCount !== lines.length - 1) throw new Error("历史资源索引不完整。");
      for (let index = 1; index < lines.length; index++) {
        const item = JSON.parse(lines[index]!);
        if (item?.kind === "text") include(item);
        else if (item?.kind !== "image" && item?.kind !== "binary") throw new Error("历史索引条目无效。");
      }
    }
    return all;
  }

  /** 新实验库只接收父回执明确列出的已脱敏文本。保留原 ref，绝不复制整个源库。 */
  importTextReferences(original: SqliteResourceStore, refs: TextEvidence[]) {
    if (this.childPrefix) throw new Error("不能将历史文本导入子任务。");
    const unique = new Map(refs.map((ref) => [ref.ref, ref]));
    inTransaction(this.db, () => {
      for (const [ref, expected] of unique) {
        const row = original.checkedText(expected);
        this.db.prepare("INSERT OR IGNORE INTO resource_blobs (content_hash, size_bytes, content) VALUES (?, ?, ?)")
          .run(row.content_hash, row.size_bytes, row.content!);
        this.db.prepare(`INSERT INTO resource_refs
          (ref, content_hash, kind, media_type, label, suggested_filename, redaction_disposition, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(ref, row.content_hash, row.kind, row.media_type, row.label,
          row.suggested_filename, row.redaction_disposition, Date.now());
      }
    });
  }

  async getMetadata(ref: string): Promise<ResourceReference | undefined> {
    const row = this.select(ref, false);
    return row ? toReference(row) : undefined;
  }

  async getTextPage(
    ref: string,
    opts?: { startLine?: number; limit?: number; lineOffset?: number; maxChars?: number },
  ): Promise<ResourceTextPage | undefined> {
    const query = this.db instanceof WorkspaceDb
      ? "SELECT data_version || '/' || revision AS version FROM pragma_data_version, temp.blob_revision"
      : "SELECT data_version AS version FROM pragma_data_version";
    const version = String(this.db.prepare(query).get()!.version);
    const row = this.select(ref, false);
    if (!row || row.kind !== "text") return undefined;
    let cache = this.pageCache;
    if (!cache || cache.hash !== row.content_hash || cache.version !== version) {
      const bytes = this.select(ref, true);
      if (!bytes?.content || bytes.content_hash !== row.content_hash) return undefined;
      const text = Buffer.from(bytes.content.buffer, bytes.content.byteOffset, bytes.content.byteLength).toString("utf8");
      const offsets = [0];
      let totalLines = 1;
      for (let pos = text.indexOf("\n"); pos >= 0; pos = text.indexOf("\n", pos + 1)) {
        if (totalLines++ % 256 === 0) offsets.push(pos + 1);
      }
      cache = this.pageCache = { hash: row.content_hash, version, text, offsets, totalLines };
    }
    const { totalLines, offsets, text } = cache;
    const from = Math.max(0, Math.trunc((opts?.startLine ?? 1) - 1));
    const limit = Math.max(1, Math.trunc(opts?.limit ?? 2_000));
    const offset = Math.max(0, Math.trunc(opts?.lineOffset ?? 0));
    const maxChars = Math.max(
      200,
      Math.trunc(opts?.maxChars ?? SqliteResourceStore.MAX_PAGE_CHARS),
    );
    const base = {
      ...toReference(row),
      totalLines,
      startLine: from + 1,
      lineOffset: offset,
    };

    if (from >= totalLines) {
      return { ...base, endLine: totalLines, truncated: false, content: "" };
    }

    const out: string[] = [];
    let used = 0;
    let cursor = from;
    let cursorOffset = offset;
    let start = offsets[Math.floor(from / 256)]!;
    for (let i = 0; i < from % 256; i++) start = text.indexOf("\n", start) + 1;
    while (cursor < totalLines && out.length < limit) {
      const newline = cursor + 1 === totalLines ? -1 : text.indexOf("\n", start);
      const line = text.slice(start, newline < 0 ? text.length : newline);
      start = newline + 1;
      const piece = cursor === from ? line.slice(cursorOffset) : line;
      const cost = piece.length + (out.length > 0 ? 1 : 0);
      if (used + cost <= maxChars) {
        out.push(piece);
        used += cost;
        cursor += 1;
        cursorOffset = 0;
        continue;
      }
      if (out.length > 0) break;
      const room = maxChars - used;
      const cut = /[\uD800-\uDBFF]/u.test(piece[room - 1]!) ? room - 1 : room;
      out.push(piece.slice(0, cut));
      return {
        ...base,
        endLine: cursor + 1,
        truncated: true,
        nextStartLine: cursor + 1,
        nextLineOffset: cursorOffset + cut,
        content: out.join("\n"),
      };
    }

    const endLine = cursor;
    const truncated = cursor < totalLines;
    return {
      ...base,
      endLine,
      truncated,
      ...(truncated ? { nextStartLine: cursor + 1, nextLineOffset: 0 } : {}),
      content: out.join("\n"),
    };
  }

  async readForMaterialization(ref: string): Promise<MaterializableResource | undefined> {
    const row = this.select(ref, true);
    if (!row) return undefined;
    return {
      reference: toReference(row),
      content: new Uint8Array(row.content!),
    };
  }

  async readImageForModel(ref: string): Promise<MaterializableResource | undefined> {
    const row = this.select(ref, true);
    // 【定】只认 image。binary 的契约是「字节不进模型」，这里不给它开口子。
    if (!row || row.kind !== "image") return undefined;
    return {
      reference: toReference(row),
      content: new Uint8Array(row.content!),
    };
  }

  async discardUncommitted(refs: string[]): Promise<void> {
    const unique = [...new Set(refs)];
    if (unique.some((ref) => !this.owns(ref))) throw new Error("拒绝清理其他任务的资源。");
    if (unique.length === 0) return;
    inTransaction(this.db, () => {
      const hashes = unique.flatMap((ref) => {
        const row = this.db
          .prepare("SELECT content_hash FROM resource_refs WHERE ref = ?")
          .get(ref) as { content_hash: string } | undefined;
        return row ? [row.content_hash] : [];
      });
      const deleteRef = this.db.prepare("DELETE FROM resource_refs WHERE ref = ?");
      for (const ref of unique) deleteRef.run(ref);
      const stillUsed = this.db.prepare(
        "SELECT 1 AS present FROM resource_refs WHERE content_hash = ? LIMIT 1",
      );
      const deleteBlob = this.db.prepare("DELETE FROM resource_blobs WHERE content_hash = ?");
      for (const hash of new Set(hashes)) {
        if (!stillUsed.get(hash)) deleteBlob.run(hash);
      }
    });
  }

  private select(ref: string, withContent: boolean): ResourceRow | undefined {
    if (!this.owns(ref)) return undefined;
    const contentColumn = withContent ? ", b.content AS content" : "";
    const row = this.db
      .prepare(
        `SELECT r.ref, r.content_hash, b.size_bytes, r.kind, r.media_type, r.label,
                r.suggested_filename, r.redaction_disposition${contentColumn}
           FROM resource_refs r
           JOIN resource_blobs b ON b.content_hash = r.content_hash
          WHERE r.ref = ?`,
      )
      .get(ref) as unknown as ResourceRow | undefined;
    if (row && withContent) {
      if (row.content === undefined) {
        throw new Error(`RESOURCE_CONTENT_MISSING: ${ref} 有元数据但没有内容字节`);
      }
      const bytes = row.content;
      const actualHash = createHash("sha256").update(bytes).digest("hex");
      if (bytes.byteLength !== row.size_bytes || actualHash !== row.content_hash) {
        throw new Error(
          `RESOURCE_INTEGRITY_MISMATCH: ${ref} 的内容与 size/hash 元数据不一致`,
        );
      }
    }
    return row;
  }
}

function toReference(row: ResourceRow): ResourceReference {
  return {
    ref: row.ref,
    contentHash: row.content_hash,
    sizeBytes: row.size_bytes,
    kind: row.kind,
    mediaType: row.media_type,
    label: row.label,
    ...(row.suggested_filename === null
      ? {}
      : { suggestedFilename: row.suggested_filename }),
    redactionDisposition: row.redaction_disposition,
  };
}

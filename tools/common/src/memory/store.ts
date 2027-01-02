/**
 * Markdown 长期记忆存储【机制工具】
 * 服务的机制是跨 Run 的显式上下文快照。不做它会怎样？通用写入能覆盖人工修订，恢复会读到不同版本。
 */
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { canonicalWorkspacePath, makeError, safeRealpath, type EffectResolverPort, type MemorySnapshot } from "@workagent/harness-runtime";
import { isProtectedFile } from "../fs/fs-common.js";
import { checkReadAllowed } from "../fs/read-guard.js";

export type MemoryScope = MemorySnapshot["scope"];
export interface MemoryOptions {
  project?: boolean;
  userFile?: string;
  write?: boolean;
}

export interface MemoryDeps {
  lock<T>(path: string, body: () => T): T;
  sensitive(text: string): boolean;
}

export const limits = { project: 6_000, user: 4_000 };
export const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export const labels = { project: "项目 · .atlas/MEMORY.md", user: "用户 · --memory-file" };

export class MemoryError extends Error {}

// 带引号的 JSON 键和环境变量都要拦截。单纯的 Token 用量仍允许作为研究记录。
const privateMaterial = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bsk-[a-z0-9_+./-]{4,}|\b(?:gh[pousr]_[a-z0-9]{32,}|AKIA[A-Z0-9]{16})\b/iu;
const secretField = /\b(?:[a-z0-9]+[_-])*(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|password|secret|authorization|token)\b["']?\s*[:=]\s*\S/iu;
// 独立行的全大写 TOKEN 配置可能恰好为数字，不能按正文用量豁免。
const secretEnv = /(?:^|[\r\n])[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD)[ \t]*=|TOKEN[ \t]*:)/u;
// 只豁免独立单词及同一行的数字用量。保留占位词，避免误删上一个敏感字段的值。
const tokenUsage = /(?<!\S)token:[ \t]*(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?=$|[\s，。；！？])/giu;

function checkedText(text: string, max: number, deps: MemoryDeps) {
  if (text.length > max || /[\p{Cs}\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) {
    throw new MemoryError("记忆必须是可见 UTF-8 文本，最多 " + max + " 个字符。");
  }
  const fields = text.replace(tokenUsage, "用量");
  if (deps.sensitive(text) || privateMaterial.test(text) || secretField.test(fields) || secretEnv.test(text) ||
      /(?:^|[\s/\\])\.\.[/\\]/u.test(text)) {
    throw new MemoryError("记忆含疑似凭证、敏感配置或越界路径，已拒绝。请移除后再试。");
  }
}

function regular(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new MemoryError("记忆仅支持单链接普通文件。");
  return info;
}

// 主锁、修复锁及 SQLite 可能使用的伴随文件都由宿主维护，不能交给通用工具改写。
const mutexPath = (path: string) => path + ".memory-lock";
function lockFiles(path: string) {
  const mutex = mutexPath(path);
  return [mutex, mutex + ".repair"].flatMap((p) => [p, p + "-journal", p + "-wal", p + "-shm"]);
}

/** 空文件不进入提示，后续新 Run 不会拿到它的哈希。仅在没有内容时接受省略旧版。 */
export function matchesBase(current: MemorySnapshot | undefined, base: string) {
  return base === "absent" ? !current?.bytes : current?.contentHash === base;
}

export function createMemoryStore(root: string, options: MemoryOptions, deps: MemoryDeps) {
  const project = join(canonicalWorkspacePath(root), ".atlas", "MEMORY.md");
  const files = new Map<MemoryScope, string>();
  if (options.project) files.set("project", project);
  if (options.userFile !== undefined) {
    const name = basename(options.userFile);
    const parent = safeRealpath(dirname(resolve(options.userFile)));
    if (!parent || !/\.md$/iu.test(name) || /[\p{Cc}\p{Cf}]/u.test(options.userFile)) {
      throw new MemoryError("请显式指定安全的用户记忆 Markdown 文件。");
    }
    const path = join(parent, name);
    // 用户可明确选用宿主配置目录，但不能把运行库、密钥目录或项目记忆本身当作用户偏好。
    const inspected = path.split(sep).filter((part) => part.toLowerCase() !== ".workagent-state").join(sep);
    if (checkReadAllowed(inspected) || /[/\\]\.atlas[/\\]memory\.md$/iu.test(path)) {
      throw new MemoryError("用户记忆不得复用项目记忆或受保护的文件。");
    }
    files.set("user", path);
  }
  if (!files.size) throw new MemoryError("没有启用任何长期记忆来源。");
  for (const path of files.values()) {
    if (/["\\\p{Cc}\p{Cf}]/u.test(path)) throw new MemoryError("记忆路径包含本地进程保护规则不支持的字符。");
  }

  function target(scope: MemoryScope) {
    const path = files.get(scope);
    if (!path || safeRealpath(dirname(path)) !== dirname(path)) throw new MemoryError("记忆范围未启用或目录已变化。");
    return path;
  }

  // 与同步的 makeRunSpec 共用。分配前先限长，打开后核对描述符，拒绝换链、管道和并发改写。
  function read(scope: MemoryScope): MemorySnapshot | undefined {
    const path = target(scope);
    const initial = regular(path);
    if (!initial) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > 4 * limits[scope]) {
        throw new MemoryError("记忆文件类型或大小不符合要求。");
      }
      const bytes = Buffer.alloc(Number(before.size) + 1);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      const raw = bytes.subarray(0, count);
      const after = lstatSync(target(scope), { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs ||
          count !== Number(before.size) || !isUtf8(raw)) throw new MemoryError("记忆读取期间发生变化或包含无效 UTF-8。");
      const content = raw.toString("utf8");
      checkedText(content, limits[scope], deps);
      return { scope, content, label: labels[scope], contentHash: sha256(content), bytes: count };
    } finally {
      closeSync(fd);
    }
  }

  function validate(scope: MemoryScope, content: string, reason: string) {
    if (!options.write || !files.has(scope)) throw new MemoryError("本次未授予该范围的记忆写回能力。");
    if (typeof content !== "string" || typeof reason !== "string" || !reason.trim()) throw new MemoryError("需要完整正文和更新理由。");
    checkedText(content, limits[scope], deps);
    checkedText(reason, 300, deps);
  }

  function write(scope: MemoryScope, base: string, content: string, reason: string, signal: AbortSignal) {
    validate(scope, content, reason);
    signal.throwIfAborted();
    const path = target(scope);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    for (const file of lockFiles(target(scope))) regular(file);
    deps.lock(mutexPath(path), () => {
      const current = () => {
        if (!matchesBase(read(scope), base)) throw new MemoryError("记忆版本已变化，保留新内容。请重新核对后再申请。");
      };
      current();
      const temp = path + ".tmp-" + randomUUID();
      const fd = openSync(temp, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, content, "utf8");
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        current();
        signal.throwIfAborted();
        renameSync(temp, path);
      } catch (err) {
        try { unlinkSync(temp); } catch { /* 保留原始错误 */ }
        throw err;
      }
    });
  }

  const protectedFiles = [...files.values()].flatMap((path) => [path, ...lockFiles(path)]);
  // 拒绝发生在审批和前态采集之前。恢复时也会重新解析，不能把旧文件误作已批准的同内容写入。
  function protect(effects: EffectResolverPort): EffectResolverPort {
    return {
      resolve(rule, input, workspace) {
        const effect = effects.resolve(rule, input, workspace);
        if (effect.scope.kind !== "FILE" || effect.effectType !== "WRITE" ||
            !isProtectedFile(protectedFiles, effect.scope.value)) return effect;
        return { ...effect, refusal: makeError({
          code: "PROTECTED_FILE", source: "POLICY", category: "AUTHORIZATION", sideEffectState: "NOT_STARTED",
          retryability: "NEVER", safeMessage: "普通文件写入不能代替记忆审批。请遵守当前记忆范围。",
        }) };
      },
    };
  }

  return {
    read, write, validate, target,
    scopes: [...files.keys()],
    protectedFiles, protect,
    binding: sha256(JSON.stringify([[...files], !!options.write])),
    snapshot: () => [...files.keys()].flatMap((scope) => {
      try {
        const item = read(scope);
        return item?.bytes ? [item] : [];
      } catch (err) {
        throw new MemoryError(labels[scope] + " 加载失败。" + (err instanceof MemoryError ? err.message : "请检查文件与权限。"));
      }
    }),
  };
}

export type MemoryStore = ReturnType<typeof createMemoryStore>;

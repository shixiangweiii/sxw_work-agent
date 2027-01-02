/**
 * 仅供显式开启的本地实验。按文件内容寻址，清单最后发布，恢复永远落到新目录。
 * Node 没有 openat，逐次复核路径和已打开的描述符只能发现常见并发修改。
 * 采集时应暂停其他写入者，不能把本模块当作对抗同用户恶意进程的隔离或文件系统原子快照。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync, type BigIntStats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { checkReadAllowed } from "@workagent/tools-common";

const ignored = new Set([".workagent", ".workagent-state", ".workagent-eval", ".atlas", ".git", "node_modules"]);
const hashPattern = /^[a-f0-9]{64}$/;
const sensitiveName = /^(?:id_dsa|id_ecdsa|credentials\.json|\.pypirc|\.gitconfig)$|\.(?:pem|key|p12|pfx|jks|kdbx|sqlite3?|db)(?:-wal|-shm|-journal)?$/u;
const secret = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{24}|gh[pousr]_[A-Za-z0-9]{32}|AKIA[A-Z0-9]{16})/u;
const fold = (s: string) => s.normalize("NFKC").toLowerCase();
const stat = (path: string) => lstatSync(path, { bigint: true });
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a: BigIntStats, b: BigIntStats) => same(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size;
const regular = (s: BigIntStats) => s.isFile() && s.nlink === 1n;
const inside = (base: string, path: string) => path === base || path.startsWith(base + sep);
const internal = (path: string) => fold(path).split(sep).some((s) => ignored.has(s));
type Entry = { path: string } | { path: string; hash: string; executable: boolean };
type Directory = { path: string; info: BigIntStats };

function requireSafe(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("实验工作区检查失败，" + reason);
}

// 仅展开 macOS 的系统别名，用户提供的链接目录一律拒绝。
function absolute(path: string): string {
  requireSafe(path.trim(), "路径不能为空");
  const full = resolve(path);
  return process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/u.test(full) ? "/private" + full : full;
}

function directory(path: string, expected?: BigIntStats): Directory {
  const info = stat(path);
  requireSafe(info.isDirectory() && realpathSync.native(path) === path && (!expected || same(info, expected)),
    "目录不可为链接或在操作期间被替换");
  return { path, info };
}

function workspace(root: string): Directory {
  const dir = directory(absolute(root));
  const home = realpathSync.native(homedir());
  const tmp = realpathSync.native(tmpdir());
  requireSafe(dirname(dir.path) !== dir.path && !inside(dir.path, home) && !inside(dir.path, tmp) &&
    !checkReadAllowed(fold(dir.path)) && !internal(dir.path) && process.getuid &&
    dir.info.uid === BigInt(process.getuid()) && !(dir.info.mode & 0o022n),
  "请选择本人拥有、其他用户不可写的独立实验目录，不能使用根目录、主目录或内部状态目录");
  return dir;
}

/** 在装配打开数据库和调用审计前先验证，避免先写入链接目标，后发现目录不安全。 */
export function assertExperimentWorkspace(root: string): void {
  const dir = workspace(root);
  const state = join(dir.path, ".workagent");
  if (!lstatSync(state, { throwIfNoEntry: false })) return;
  const local = directory(state);
  requireSafe(local.info.uid === dir.info.uid && !(local.info.mode & 0o022n), "工作区内部目录权限不安全");
  for (const name of ["runs", "model-invocations", "runs.db", "runs.db-wal", "runs.db-shm", "runs.db-journal"]) {
    const path = join(state, name);
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!info) continue;
    requireSafe((name.startsWith("runs.db") ? regular(info) : info.isDirectory()) &&
      info.uid === dir.info.uid && !(info.mode & 0o022n), "工作区内部状态含链接或权限不安全");
  }
}

function storage(root: Directory, create: boolean) {
  function child(parent: Directory, name: string) {
    directory(parent.path, parent.info);
    const path = join(parent.path, name);
    if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
    const dir = directory(path);
    requireSafe(dir.info.uid === root.info.uid && !(dir.info.mode & (name === ".workagent" ? 0o022n : 0o077n)),
      "快照存储目录权限不安全");
    return dir;
  }
  const store = child(child(root, ".workagent"), "checkpoint-files");
  return { blobs: child(store, "blobs"), manifests: child(store, "manifests") };
}

function checkName(name: string) {
  const key = fold(name);
  requireSafe(key && key !== "." && key !== ".." && !/[\\/:\x00-\x1f\x7f\p{Cs}]/u.test(key) &&
    !ignored.has(key) && !key.startsWith(".workagent") && !checkReadAllowed(key) &&
    !sensitiveName.test(key) && !secret.test(name), "检测到敏感或不安全的路径");
}

/** 实验工具的输入路径可能尚不存在。逐层检查，不能只验证最后的目标或其字符串前缀。 */
export function assertExperimentPath(root: string, target: string): void {
  const source = workspace(root);
  const full = absolute(resolve(root, target));
  requireSafe(inside(source.path, full), "工具只能访问当前实验目录");
  if (source.path === full) return;
  let path = source.path;
  for (const name of full.slice(source.path.length + 1).split(sep)) {
    checkName(name);
    path = join(path, name);
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (info) {
      requireSafe((info.isDirectory() || (path === full && regular(info))) && realpathSync.native(path) === path,
        "实验工具不能使用链接或特殊文件");
    }
  }
}

function checkTree(entries: Entry[]) {
  const dirs = new Set(["."]);
  const paths = new Set<string>();
  for (const entry of entries) {
    requireSafe(entry && typeof entry.path === "string" && dirs.has(dirname(entry.path)), "清单含孤立或越界路径");
    for (const name of entry.path.split("/")) checkName(name);
    const key = fold(entry.path);
    requireSafe(!paths.has(key), "存在重复或大小写、Unicode 归一化冲突的路径");
    paths.add(key);
    if ("hash" in entry) {
      requireSafe(Object.keys(entry).length === 3 && typeof entry.hash === "string" && hashPattern.test(entry.hash) &&
        typeof entry.executable === "boolean", "文件清单无效");
    } else {
      requireSafe(Object.keys(entry).length === 1, "目录清单无效");
      dirs.add(entry.path);
    }
  }
}

/** 分块读取，既不跟随末级链接，也不在 FIFO 上等待。仅检查常见凭证特征，不承诺识别任意秘密。 */
function digestFile(path: string, copy?: (chunk: Buffer) => void, expected?: BigIntStats) {
  const before = stat(path);
  requireSafe(regular(before) && (!expected || unchanged(before, expected)) && realpathSync.native(path) === path,
    "文件不是单链接普通文件或已被替换");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    requireSafe(regular(opened) && unchanged(before, opened) && realpathSync.native(path) === path, "打开期间文件已变化");
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let tail = "";
    let size = 0n;
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      size += BigInt(n);
      requireSafe(size <= before.size, "文件在读取期间增长");
      const chunk = buffer.subarray(0, n);
      const text = tail + chunk.toString("latin1");
      requireSafe(!secret.test(text), "检测到疑似凭证，已停止");
      tail = text.slice(-128);
      digest.update(chunk);
      copy?.(chunk);
    }
    requireSafe(size === before.size && unchanged(opened, fstatSync(fd, { bigint: true })) &&
      unchanged(before, stat(path)) && realpathSync.native(path) === path, "读取期间文件已变化");
    return digest.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** 仅清理本次创建且身份仍一致的条目。不得递归删除其他进程后来放入的内容。 */
function removeOwn(path: string, info: BigIntStats) {
  try {
    if (realpathSync.native(path) !== path || !same(stat(path), info)) return;
    if (info.isDirectory()) rmdirSync(path);
    else unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

type Writer = (write: (chunk: Buffer) => void) => void;

function writeNew(parent: Directory, name: string, executable: boolean, produce: Writer) {
  directory(parent.path, parent.info);
  const path = join(parent.path, name);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const info = fstatSync(fd, { bigint: true });
  try {
    directory(parent.path, parent.info);
    requireSafe(regular(info) && same(info, stat(path)), "新文件已被替换");
    produce((chunk) => {
      for (let offset = 0; offset < chunk.length;) {
        const n = writeSync(fd, chunk, offset, chunk.length - offset);
        requireSafe(n > 0, "文件写入中断");
        offset += n;
      }
    });
    fchmodSync(fd, executable ? 0o700 : 0o600);
    fsyncSync(fd);
    directory(parent.path, parent.info);
    requireSafe(regular(stat(path)) && same(info, stat(path)), "写入期间文件已变化");
    return { path, info };
  } catch (error) {
    removeOwn(path, info);
    throw error;
  } finally {
    closeSync(fd);
  }
}

// 仅在同一进程、同一路径且文件身份与纳秒时间均不变时复用摘要。
const digests = new Map<string, { info: BigIntStats; hash: string }>();
function captureDigest(path: string, info: BigIntStats) {
  const old = digests.get(path);
  if (old && regular(info) && unchanged(old.info, info) && realpathSync.native(path) === path) return old.hash;
  // 必须在首次计算时排除同一时间刻度的文件。等到下次读取再检查年龄，旧摘要可能已经失真。
  const safeBefore = BigInt(Date.now() - 1_000) * 1_000_000n;
  const hash = digestFile(path, undefined, info);
  if (info.mtimeNs >= safeBefore || info.ctimeNs >= safeBefore) return hash;
  if (digests.size >= 4096) digests.delete(digests.keys().next().value!);
  digests.set(path, { info, hash });
  return hash;
}

function publish(parent: Directory, hash: string, produce: Writer) {
  const path = join(parent.path, hash);
  const present = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (present) {
    requireSafe(captureDigest(path, present) === hash, "已有快照对象损坏");
    return;
  }
  const temp = writeNew(parent, "." + randomUUID(), false, produce);
  try {
    directory(parent.path, parent.info);
    requireSafe(same(temp.info, stat(temp.path)) && !lstatSync(path, { throwIfNoEntry: false }), "发布期间对象已被替换");
    renameSync(temp.path, path);
  } catch (error) {
    removeOwn(temp.path, temp.info);
    throw error;
  }
}

/** 清单不含绝对路径、访问时间或执行日志，内容和用户执行位相同即复用历史版本。 */
export function captureFiles(root: string): string {
  const source = workspace(root);
  const { blobs, manifests } = storage(source, true);
  const entries: Entry[] = [];
  const before = new Map<string, BigIntStats>();
  function walk(path: string, prefix: string) {
    const dir = directory(path);
    before.set(path, dir.info);
    const names = readdirSync(path, { encoding: "buffer" }).map((raw) =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)).sort();
    for (const name of names) {
      const target = join(path, name);
      const info = stat(target);
      requireSafe(info.isDirectory() || regular(info), "工作区包含链接或特殊文件");
      if (ignored.has(fold(name))) {
        requireSafe(info.isDirectory() || fold(name) === ".git", "排除目录与普通文件同名");
        continue;
      }
      checkName(name);
      const key = prefix + name;
      if (info.isDirectory()) {
        entries.push({ path: key });
        walk(target, key + "/");
      } else {
        before.set(target, info);
        entries.push({ path: key, hash: captureDigest(target, info), executable: !!(info.mode & 0o100n) });
      }
    }
  }
  walk(source.path, "");
  checkTree(entries);
  for (const entry of entries) {
    if (!("hash" in entry)) continue;
    const path = join(source.path, entry.path);
    publish(blobs, entry.hash, (write) => {
      requireSafe(digestFile(path, write, before.get(path)) === entry.hash, "采集期间文件内容已变化");
    });
  }
  for (const [path, info] of before) requireSafe(unchanged(info, stat(path)), "采集期间工作区已变化");
  const manifest = Buffer.from(JSON.stringify({ version: 1, entries }));
  const id = createHash("sha256").update(manifest).digest("hex");
  publish(manifests, id, (write) => write(manifest));
  return id;
}

function branchTarget(source: Directory, destination: string) {
  const target = absolute(destination);
  const parent = directory(dirname(target));
  checkName(basename(target));
  requireSafe(!inside(fold(source.path), fold(target)) && !internal(target) && !checkReadAllowed(fold(parent.path)) &&
    !lstatSync(target, { throwIfNoEntry: false }), "只能恢复到源工作区以外尚不存在的独立目录");
  return { parent, target };
}

/** 未采集文件的历史决策点也必须在独立的新目录起步。 */
export function createExperimentDirectory(root: string, destination: string) {
  const { parent, target } = branchTarget(workspace(root), destination);
  directory(parent.path, parent.info);
  mkdirSync(target, { mode: 0o700 });
  return [directory(target)];
}

export function restoreFiles(root: string, id: string, destination: string) {
  requireSafe(typeof id === "string" && hashPattern.test(id), "清单 ID 无效");
  const source = workspace(root);
  const { parent, target } = branchTarget(source, destination);
  const { blobs, manifests } = storage(source, false);
  const chunks: Buffer[] = [];
  const hash = digestFile(join(manifests.path, id), (chunk) => chunks.push(Buffer.from(chunk)));
  requireSafe(hash === id, "快照清单摘要不匹配");
  const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  const doc = JSON.parse(json);
  requireSafe(doc?.version === 1 && Array.isArray(doc.entries) &&
    JSON.stringify({ version: 1, entries: doc.entries }) === json, "快照清单格式无效");
  const entries: Entry[] = doc.entries;
  checkTree(entries);

  const dirs = new Map<string, Directory>();
  const created: Directory[] = [];
  function create(dir: Directory, name: string, key: string) {
    directory(dir.path, dir.info);
    const path = join(dir.path, name);
    mkdirSync(path, { mode: 0o700 });
    const result = directory(path);
    created.push(result);
    dirs.set(key, result);
  }
  try {
    create(parent, basename(target), ".");
    for (const entry of entries) {
      const dir = dirs.get(dirname(entry.path))!;
      const name = basename(entry.path);
      if (!("hash" in entry)) {
        create(dir, name, entry.path);
      } else {
        created.push(writeNew(dir, name, entry.executable, (write) => {
          directory(blobs.path, blobs.info);
          requireSafe(digestFile(join(blobs.path, entry.hash), write) === entry.hash, "快照文件摘要不匹配");
        }));
      }
    }
    return created;
  } catch (error) {
    rollbackBranch(created);
    throw error;
  }
}

/** 预先独占运行库的文件名，保证回滚时只删除本次创建的文件。 */
export function prepareBranchStore(created: Directory[]) {
  const root = created[0]!;
  directory(root.path, root.info);
  const state = join(root.path, ".workagent");
  mkdirSync(state, { mode: 0o700 });
  const parent = directory(state);
  created.push(parent);
  created.push(writeNew(parent, "runs.db", false, () => {}));
}

export function rollbackBranch(created: Directory[]) {
  for (const item of created.reverse()) {
    try { removeOwn(item.path, item.info); } catch { /* 保留其他进程后来放入的内容。 */ }
  }
}

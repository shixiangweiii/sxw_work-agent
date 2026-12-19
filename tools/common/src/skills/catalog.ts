/**
 * 本地技能目录【机制工具】
 * 服务的机制是按需披露和恢复时的版本核对。
 * 不做它会怎样？只冻结正文会让同一 Run 在恢复后悄悄使用替换过的脚本。
 */
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import {
  MAX_RESOURCE_BYTES, type RedactionPort, type SkillActivation, type SkillSnapshot,
} from "@workagent/harness-runtime";
import { checkReadAllowed } from "../fs/read-guard.js";

class SkillError extends Error {}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new SkillError(reason);
}

function redact(text: string, port: RedactionPort): string {
  const result = port.redact(text, { profile: "STANDARD" });
  check(result.ok, "技能脱敏失败");
  return result.text;
}

function parseManifest(bytes: Buffer, dirName: string, port: RedactionPort) {
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split(/\r?\n/);
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  check(lines[0]?.trimEnd() === "---" && end > 1, "缺少 YAML 头");
  const header = lines.slice(1, end).join("\n");
  check(header.length <= 16_384, "YAML 头超过 16384 字符");
  // 禁止别名展开和自定义标签。解析器诊断可能带原文，不对外返回。
  const doc = parseDocument(header, { stringKeys: true, resolveKnownTags: false, prettyErrors: false });
  check(!doc.errors.length && !doc.warnings.length, "无效 YAML");
  const fields: unknown = doc.toJS({ mapAsMap: true, maxAliasCount: 0 });
  check(fields instanceof Map, "YAML 头必须是映射");
  const field = (key: string, limit = 16_384) => {
    const raw: unknown = fields.get(key);
    check(typeof raw === "string" && raw.trim(), `${key} 必须为非空字符串`);
    const value = key === "name" ? raw.trim().normalize("NFKC") : raw.trim();
    const length = [...(key === "name" ? value : raw)].length;
    check(length <= limit, `${key} 长度为 ${length}，上限为 ${limit}`);
    const safe = redact(value, port);
    check(key !== "name" || safe === value, "名称含敏感信息");
    return safe;
  };
  // 与 skills-ref 一样，名称和所在目录都做 Unicode 规范化再比较。
  const name = field("name", 64);
  check(name === dirName.normalize("NFKC") && name === name.toLowerCase() &&
    /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(name), "技能名无效或与目录名不一致");
  const meta: Omit<SkillSnapshot, "digest"> = { name, description: field("description", 1_024) };
  if (fields.has("license")) meta.license = field("license");
  if (fields.has("compatibility")) meta.compatibility = field("compatibility", 500);
  if (fields.has("allowed-tools")) meta.allowedTools = field("allowed-tools");
  let ignoredMetadata = false;
  if (fields.has("metadata")) {
    const metadata: unknown = fields.get("metadata");
    check(metadata instanceof Map, "metadata 必须是映射");
    const pairs: [string, string][] = [];
    for (const [key, value] of metadata) {
      // 兼容带嵌套扩展的技能，只保留规范定义的字符串对，不解释客户端私有配置。
      if (typeof value === "string") pairs.push([redact(key, port), redact(value, port)]);
      else ignoredMetadata = true;
    }
    meta.metadata = Object.fromEntries(pairs);
  }
  const body = lines.slice(end + 1).join("\n").trim();
  check(body && !body.includes("\0"), "缺少有效 Markdown 正文");
  return { meta, ignoredMetadata, instructions: redact(body, port) };
}

function allowed(path: string): boolean {
  return !checkReadAllowed(path) && !checkReadAllowed(path.normalize("NFKC").toLowerCase());
}

function rootPath(root: string) {
  try {
    const path = resolve(root);
    // 保留 macOS /tmp → /private/tmp 等父路径别名，只信任用户选定的实际根。
    const real = realpathSync.native(path);
    if (root.trim() && allowed(path) && allowed(real) && lstatSync(path).isDirectory()) return real;
  } catch { /* 不暴露主机路径 */ }
  throw new SkillError("技能根目录不可读、受保护或不是普通目录");
}

// readdirSync 会在判断超限前把整棵大目录读进内存。
function entries(path: string, limit: number): string[] {
  check(lstatSync(path).isDirectory() && realpathSync.native(path) === path, "技能目录不可含链接");
  const dir = opendirSync(path);
  const names: string[] = [];
  try {
    for (let entry; (entry = dir.readSync());) {
      check(names.length < limit, "目录条目超限");
      names.push(entry.name);
    }
  } finally {
    dir.closeSync();
  }
  return names.sort();
}

type ScanBudget = { entries: number; bytes: number };
function scanBudget(): ScanBudget {
  return { entries: 4_096, bytes: 64 * 1024 * 1024 };
}

function readBounded(path: string, limit: number) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && realpathSync.native(path) === path, "仅允许单链接普通文件");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    check(before.isFile() && before.nlink === 1 && before.ino === stat.ino && before.dev === stat.dev &&
      realpathSync.native(path) === path, "文件已被替换");
    check(before.size <= limit, "技能文件或扫描总量超限");
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      check(count, "文件读取不完整");
      offset += count;
    }
    const after = fstatSync(fd);
    check(after.size === before.size && after.ctimeMs === before.ctimeMs, "读取时文件发生变化");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function inspect(dir: string, port: RedactionPort, budget: ScanBudget, wanted?: string) {
  check(allowed(dir), "技能目录受保护");
  let remaining = 512;
  function children(path: string) {
    const result = entries(path, Math.min(remaining, budget.entries));
    remaining -= result.length;
    budget.entries -= result.length;
    return result;
  }
  const names = children(dir);
  if (!names.includes("SKILL.md")) return;
  let bytesLeft = 16 * 1024 * 1024;
  const hashes: [string, string][] = [];
  const resources: string[] = [];
  let requested: Buffer | undefined;
  function load(path: string, limit: number) {
    const bytes = readBounded(join(dir, path), Math.min(limit, bytesLeft, budget.bytes));
    budget.bytes -= bytes.length;
    bytesLeft -= bytes.length;
    hashes.push([path, createHash("sha256").update(bytes).digest("hex")]);
    return bytes;
  }
  const { meta, ignoredMetadata, instructions } = parseManifest(load("SKILL.md", 128 * 1024), basename(dir), port);
  function walk(prefix: string, items: string[], depth: number) {
    for (const child of items) {
      const path = prefix + child;
      if (path === "SKILL.md") continue;
      const full = join(dir, path);
      check(!/[\\:\p{Cc}\uFFFD]/u.test(child) && allowed(full) && redact(path, port) === path, "资源路径无效或受保护");
      if (lstatSync(full).isDirectory()) {
        check(depth < 8, "资源目录超过 8 层");
        walk(path + "/", children(full), depth + 1);
      } else {
        const bytes = load(path, MAX_RESOURCE_BYTES);
        resources.push(path);
        // wanted 只作精确相等判断，绝不用于拼接文件系统路径。
        if (path === wanted) requested = bytes;
      }
    }
  }
  walk("", names, 0);
  const digest = createHash("sha256").update(JSON.stringify([dir, hashes])).digest("hex");
  const snapshot: SkillSnapshot = { ...meta, digest };
  const text = JSON.stringify({ name: meta.name, compatibility: meta.compatibility, instructions, resources });
  check(text.length <= 32_000, "技能正文和资源清单超过 32000 字符，请拆分");
  return { snapshot, text, requested, ignoredMetadata };
}

function scan(root: string, port: RedactionPort) {
  const byName = new Map<string, { dir: string; snapshot: SkillSnapshot }>();
  const notices: { text: string; detail?: string }[] = [];
  const budget = scanBudget();
  let descriptionChars = 0;
  let ignored = 0;
  let names: string[];
  try {
    names = entries(root, 512);
  } catch {
    throw new SkillError("技能根目录不可读或条目超过 512 个");
  }
  for (const name of names) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const dir = join(root, name);
    let label = "（目录名异常）";
    try {
      if (lstatSync(dir).isFile()) continue;
      if (/^[\p{L}\p{N}_-]{1,64}$/u.test(name)) label = redact(name, port);
      const pkg = inspect(dir, port, budget);
      if (!pkg) continue;
      const { snapshot } = pkg;
      check(!byName.has(snapshot.name), "名称规范化后重复，保留排序靠前的包");
      check(byName.size < 64 && descriptionChars + snapshot.description.length <= 16_000, "技能目录上下文预算不足");
      descriptionChars += snapshot.description.length;
      byName.set(snapshot.name, { dir, snapshot });
      if (pkg.ignoredMetadata) ignored++;
    } catch (error) {
      const reason = error instanceof SkillError ? error.message : "无法安全读取或解析";
      notices.push({ text: `已跳过技能 ${label}，${reason}` });
    }
  }
  if (ignored) notices.push({ text: `${ignored} 个技能含非字符串 metadata 扩展，已忽略这些条目` });
  return { byName, notices };
}

export function discoverSkills(root: string, redaction: RedactionPort) {
  const base = rootPath(root);
  const { byName, notices } = scan(base, redaction);
  const snapshots = [...byName.values()].map(({ snapshot }) => structuredClone(snapshot));
  const frozen = JSON.stringify(snapshots);
  // 用户指定的根和它的真实路径都可能出现（如 macOS 的 /tmp）。只索引已审核的包，
  // 不对任务中的路径做 resolve、realpath 或读取，也不按目录名猜测技能身份。
  const manifests = new Map<string, string>();
  for (const [name, { dir }] of byName) {
    manifests.set(join(dir, "SKILL.md"), name);
    manifests.set(resolve(root, basename(dir), "SKILL.md"), name);
  }

  // 重新检查整个包，返回的字节来自刚才核对过的同一次读取，避免校验后再打开文件。
  function current(name: string, path?: string) {
    const entry = byName.get(name);
    check(entry, "技能未注册");
    try {
      const pkg = inspect(entry.dir, redaction, scanBudget(), path);
      if (pkg && pkg.snapshot.digest === entry.snapshot.digest && rootPath(root) === base) return pkg;
    } catch { /* 主机路径和解析器异常都不能进入工具结果 */ }
    throw new SkillError("技能包已变化或不可读，请恢复原版本后重试");
  }

  return {
    snapshots,
    notices,
    nameForManifest(path: string): string | undefined {
      return manifests.get(path);
    },
    activate(name: string): SkillActivation {
      const { snapshot, text } = current(name);
      return { name, digest: snapshot.digest, text };
    },
    read(name: string, path: string): { bytes: Buffer; path: string } {
      const { requested } = current(name, path);
      check(requested, "只能读取技能清单中列出的精确相对路径");
      return { bytes: requested, path };
    },
    assertCurrent(): void {
      const now = scan(rootPath(root), redaction);
      const installed = [...now.byName.values()].map(({ snapshot }) => snapshot);
      check(JSON.stringify(installed) === frozen, "技能目录已变化，请恢复原版本或重新启动");
    },
  };
}

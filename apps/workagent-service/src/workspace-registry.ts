import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { parseExecution } from "../../cli/src/execution-budgets.js";
import type { UiPreferences } from "../../web-api.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalWorkspacePath, workspaceIdOf } from "@workagent/harness-runtime";

export interface WorkspaceEntry {
  /** 由**真实路径**推出（`workspaceIdOf`）—— 与 RunSpec 里冻结的那个是同一个函数。 */
  id: string;
  /** 用户可见的名字。§23.2 第 4 条明确这是 Layer 2 可以独立拥有的字段。 */
  name: string;
  /** 用户选择的绝对路径，可能经过合法别名。 */
  path: string;
  /** 每次激活重新核对登记根，存储路径从这份真实目录派生。 */
  realPath: string;
  createdAt: number;
  lastUsedAt: number;
}

interface RegistryFile {
  preferences?: UiPreferences;
  activeId: string;
  workspaces: WorkspaceEntry[];
}

/**
 * 指向这些东西的 workspace 值得提醒一句。
 *
 * 【定】这是**提醒**不是拒绝。用户敲哪个目录是他自己的决定（CLI 一直允许
 * `--workspace .`），而 Agent 在 workspace 内有写权限、`run_shell` 的沙箱
 * 也只保证「不写出 workspace」。所以：
 *   · 拿一个仓库根当 workspace 是合理用法（就是要改这个仓库）；
 *   · 但它同时意味着 `.git/` 与 `.env` 就在 Agent 的可写范围内。
 * 读那两样有 ADR-0006 的读黑名单挡着，**写没有**。如实说一句，不替用户做决定。
 */
const SENSITIVE_AT_ROOT = [".env", ".git", ".ssh", "id_rsa", ".aws", ".npmrc", "node_modules"];

export interface CreateResult {
  ok: boolean;
  entry?: WorkspaceEntry;
  error?: string;
  /** 非阻断的提醒（见 SENSITIVE_AT_ROOT）。 */
  warnings: string[];
}

export interface StartupWorkspaceOptions {
  registryFile: string;
  /** 用户显式传入的目录；缺省时恢复注册表中的 active workspace。 */
  requestedPath?: string;
  /** 注册表为空时使用的首个 workspace。 */
  fallbackPath: string;
}

export class WorkspaceRegistry {
  private data: RegistryFile;

  constructor(private readonly file: string) {
    this.data = this.load();
  }

  // 服务端口每次启动都可能变化，浏览器的同源存储无法跨端口保留这些偏好。
  preferences(): UiPreferences {
    // CLI 和其他本地服务也能读取同一份设置。只刷新全局偏好，不能在
    // 一个 Run 执行期间因为另一个服务改了 activeId 就切换本进程读写目录。
    const preferences = this.load().preferences;
    return {
      theme: "system", projectRoot: join(homedir(), "Atlas"), ...preferences,
      execution: parseExecution(preferences?.execution),
    };
  }

  savePreferences(preferences: UiPreferences): void {
    this.update((stored) => { stored.preferences = preferences; });
  }

  list(): WorkspaceEntry[] {
    return [...this.data.workspaces].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  activeId(): string {
    return this.data.activeId;
  }

  active(): WorkspaceEntry | undefined {
    return this.get(this.activeId());
  }

  get(id: string): WorkspaceEntry | undefined {
    return this.data.workspaces.find((w) => w.id === id);
  }

  /** 只准备目录，宿主初始化成功前不发布新的 active。 */
  prepare(rawPath: string): WorkspaceEntry {
    if (!rawPath.trim()) throw new Error("路径为空");
    const path = resolve(expandHome(rawPath.trim()));
    mkdirSync(path, { recursive: true });
    const realPath = checkedRoot(path);
    const id = String(workspaceIdOf(realPath));
    const now = Date.now();
    return { id, name: basenameOf(realPath), path, realPath, createdAt: now, lastUsedAt: now };
  }

  create(rawPath: string, name?: string): CreateResult {
    try {
      const entry = this.register(this.prepare(rawPath), false, name);
      return { ok: true, entry, warnings: this.warnFor(entry.realPath) };
    } catch (err) {
      return { ok: false, error: (err as Error).message, warnings: [] };
    }
  }

  /** 已登记的项目若被替换为其他目录，不能把旧身份沿用到新目录。 */
  validate(entry: WorkspaceEntry): void {
    const root = checkedRoot(entry.realPath);
    if (root !== entry.realPath || workspaceIdOf(root) !== entry.id) {
      throw new Error("项目目录已变化，请重新选择工作区。");
    }
  }

  register(entry: WorkspaceEntry, activate: boolean, name?: string): WorkspaceEntry {
    return this.update((stored) => {
      this.validate(entry);
      let row = stored.workspaces.find((w) => w.id === entry.id);
      if (!row) {
        row = { ...entry };
        stored.workspaces.push(row);
      } else if (row.realPath !== entry.realPath) {
        throw new Error("项目登记路径不一致，请重新核对。");
      }
      if (name?.trim()) row.name = name.trim();
      row.lastUsedAt = Date.now();
      if (activate) stored.activeId = row.id;
      return row;
    }, activate);
  }

  /** 只移除登记，不删除文件。 */
  remove(id: string): boolean {
    return this.update((stored) => {
      const i = stored.workspaces.findIndex((entry) => entry.id === id);
      if (i < 0) return false;
      stored.workspaces.splice(i, 1);
      if (stored.activeId === id) stored.activeId = stored.workspaces[0]?.id ?? "";
      return true;
    });
  }

  private warnFor(realPath: string): string[] {
    const out: string[] = [];
    try {
      const entries = new Set(readdirSync(realPath));
      const hits = SENSITIVE_AT_ROOT.filter((n) => entries.has(n));
      if (hits.length > 0) {
        out.push(
          `这个目录根下有 ${hits.join(" / ")} —— Agent 在 workspace 内**有写权限**` +
            `（读有黑名单挡着，写没有）。确认你就是想让它在这里干活。`,
        );
      }
    } catch {
      /* 读不了目录就不提醒，不猜 */
    }
    return out;
  }

  private load(): RegistryFile {
    if (!existsSync(this.file)) return { activeId: "", workspaces: [] };
    const data = JSON.parse(readFileSync(this.file, "utf8")) as RegistryFile;
    if (!Array.isArray(data.workspaces)) throw new Error("项目注册表损坏，未覆盖原文件");
    return data;
  }

  // 原子替换防半截文件，独占写入防两个进程按各自的旧快照相互覆盖。
  private update<T>(change: (stored: RegistryFile) => T, activate = false): T {
    mkdirSync(dirname(this.file), { recursive: true });
    const lock = this.file + ".lock";
    const temp = this.file + "." + randomUUID();
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error("注册表正被写入，请重试。若进程已退出，核对并清理 " + lock);
      throw error;
    }
    try {
      const stored = this.load();
      const result = change(stored);
      writeFileSync(temp, JSON.stringify(stored, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(temp, this.file);
      // 另一服务切换项目不能切换本进程的宿主。即便它移除了登记，当前项目仍可使用。
      const active = activate ? undefined : this.active();
      this.data = { ...stored, activeId: active?.id ?? stored.activeId };
      if (active && !this.get(active.id)) this.data.workspaces.push(active);
      return result;
    } finally {
      rmSync(lock, { force: true });
      rmSync(temp, { force: true });
    }
  }
}

function checkedRoot(path: string): string {
  const root = realpathSync(path);
  if (!statSync(root).isDirectory()) throw new Error("工作区必须为目录。");
  if (root === "/" || root === canonicalWorkspacePath(homedir())) {
    throw new Error("拒绝把根目录或用户主目录当作 workspace，请指向具体的项目目录。");
  }
  return root;
}

/** MCP 在宿主启动前需要工作目录。这里只准备真实根，发布和持久化由 WorkspaceHosts 统一负责。 */
export function selectStartupWorkspace(opts: StartupWorkspaceOptions): WorkspaceEntry {
  const registry = new WorkspaceRegistry(opts.registryFile);
  const active = registry.active();
  if (!opts.requestedPath && active) {
    registry.validate(active);
    return active;
  }
  return registry.prepare(opts.requestedPath ?? opts.fallbackPath);
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

function basenameOf(p: string): string {
  return p.split("/").filter(Boolean).pop() ?? p;
}

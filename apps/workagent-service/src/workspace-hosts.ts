/** 每个项目一套存储。切换时短暂准备候选宿主，只有已成功提交的宿主能接受命令。 */
import type { UiPreferences } from "../../web-api.js";
import { workspaceStorage } from "../../cli/src/paths.js";
import { RunHost, type RunHostOptions } from "./run-host.js";
import { WorkspaceRegistry, type CreateResult, type WorkspaceEntry } from "./workspace-registry.js";

export interface WorkspaceHostsOptions {
  /** 注册表文件（Layer 2 产品状态，不进 Layer 3 的库）。 */
  registryFile: string;
  modelCatalog: RunHostOptions["modelCatalog"];
  /**
   * 两条档位轴（ADR-0012）。
   *
   * 【定】切 workspace 会**重建 RunHost**，所以这两个必须从这里透传下去。
   * 漏掉的后果不是报错，是「切一次目录，沙箱悄悄又装回来了」——
   * 用户完全不会把这两件事联系起来（与 MCP 连接跨 workspace 复用
   * 是同一类考量，那一条的注释里已经记过一次）。
   *
   * ⚠️ 已知代价：`approvalMode` 是**启动值**，用户在界面上拨过的档位
   * 存在 `RunHost` 里，切 workspace 时会回到这个启动值。这是刻意的 ——
   * 新 workspace 是一个新的执行环境，把上一个目录里的免打扰承接过来
   * 等于替用户做了一个他没做过的决定。
   */
  approvalMode?: RunHostOptions["approvalMode"];
  executionPrivilege?: RunHostOptions["executionPrivilege"];
  readScope?: RunHostOptions["readScope"];
  composeOverrides?: RunHostOptions["composeOverrides"];
  budgetOptions?: RunHostOptions["budgetOptions"];
  /**
   * 本次启动已经选定的 workspace（显式参数 > 注册表 active > 默认目录）。
   *
   * 【定】只给路径，**存储位置一律由注册表按同一套规则推**
   * （`<workspace>/.workagent/`）。此前它还带着 CLI 传进来的
   * `dbPath` / `traceDir` 并覆盖注册表的默认值，理由是「库里躺着用旧默认
   * 跑出来的 Run，换成新默认等于让它们从界面上消失」—— 一个为历史数据
   * 保留的第二套存储规则。旧数据不再兼容，规则因此只剩一套。
   */
  bootstrap: {
    path: string;
    /** 【定】只给验收脚本。见 `ServiceOptions.storageOverride`。 */
    storage?: { dbPath: string; traceDir: string; modelAuditDir?: string };
  };
}

export class WorkspaceHosts {
  private readonly registry: WorkspaceRegistry;
  private current: { id: string; host: RunHost } | undefined;
  /** 启动工作区的真实路径，技能目录授权与 `storageOverride` 只认它。 */
  private bootstrapRealPath = "";

  constructor(private readonly opts: WorkspaceHostsOptions) {
    this.registry = new WorkspaceRegistry(opts.registryFile);

    const entry = this.registry.prepare(opts.bootstrap.path);
    this.bootstrapRealPath = entry.realPath;
    const host = this.spawn(entry);
    try {
      this.registry.register(entry, true);
      this.current = { id: entry.id, host };
    } catch (error) {
      void host.close();
      throw error;
    }
  }

  preferences(): UiPreferences {
    return this.registry.preferences();
  }

  savePreferences(preferences: UiPreferences): void {
    this.registry.savePreferences(preferences);
  }

  list(): WorkspaceEntry[] {
    return this.registry.list();
  }

  activeEntry(): WorkspaceEntry | undefined {
    return this.registry.active();
  }

  host(): RunHost {
    if (!this.current) throw new Error("工作区服务已关闭");
    return this.current.host;
  }

  create(path: string, name?: string): CreateResult {
    return this.registry.create(path, name);
  }

  /** 切换只更换项目宿主，已启动的外部 MCP 保留原工作目录和会话。 */
  async switchTo(
    id: string,
  ): Promise<{ ok: boolean; entry?: WorkspaceEntry; error?: string; warning?: string }> {
    const entry = this.registry.get(id);
    if (!entry) return { ok: false, error: `没有这个 workspace：${id}` };
    if (this.current?.id === id) {
      try {
        this.registry.validate(entry);
        return { ok: true, entry };
      } catch (error) {
        return { ok: false, error: (error as Error).message };
      }
    }
    const previous = this.current;
    if (previous?.host.hasLiveRun()) return { ok: false, error: "有 Run 正在执行，先取消或等待结束再切换。" };

    // 从核对根目录到发布全程同步。候选库或会话损坏时仍由原宿主服务。
    let candidate: RunHost | undefined;
    let activated: WorkspaceEntry;
    try {
      this.registry.validate(entry);
      candidate = this.spawn(entry);
      activated = this.registry.register(entry, true);
      this.current = { id, host: candidate };
    } catch (error) {
      await candidate?.close();
      return { ok: false, error: "无法切换项目，仍使用原项目。" + (error as Error).message };
    }
    try {
      await previous?.host.close();
    } catch (error) {
      return { ok: true, entry: activated, warning: "原项目关闭失败。" + (error as Error).message };
    }

    const mcp = this.opts.composeOverrides?.mcp;
    if (mcp && mcp.snapshots.length > 0) {
      return {
        ok: true,
        entry: activated,
        warning:
          `已切换，但 MCP 服务器**没有**跟着切：它绑的是 Atlas 会话（为了保住浏览器登录态），` +
          `工作目录仍是启动时那个。\n` +
          `所以 MCP 写出的相对路径文件（如 Playwright 的结果文件、快照）不会落在这个 workspace 里，` +
          `模型在这里用相对路径去读会读不到。要在新目录用 MCP 产物，请用绝对路径。`,
      };
    }
    return { ok: true, entry: activated };
  }

  /** 从列表里摘掉。**不删文件**（见注册表的 remove）。当前这个不许摘。 */
  remove(id: string): { ok: boolean; error?: string } {
    if (this.registry.activeId() === id) {
      return { ok: false, error: "不能移除当前正在用的 workspace，先切到别的再移除。" };
    }
    return this.registry.remove(id)
      ? { ok: true }
      : { ok: false, error: `没有这个 workspace：${id}` };
  }

  async close(): Promise<void> {
    if (this.current) await this.current.host.close();
    this.current = undefined;
  }

  /**
   * 【定】存储位置在这里**现算**，不从注册表读 —— 见 `WorkspaceEntry.realPath`。
   * `storageOverride` 只服务验收脚本，且只对 bootstrap 那一个 workspace 生效。
   */
  private spawn(entry: WorkspaceEntry): RunHost {
    const defaultStorage = workspaceStorage(entry.realPath);
    const storage =
      this.opts.bootstrap.storage && entry.realPath === this.bootstrapRealPath
        ? {
            ...this.opts.bootstrap.storage,
            modelAuditDir: this.opts.bootstrap.storage.modelAuditDir ?? defaultStorage.modelAuditDir,
          }
        : defaultStorage;
    return new RunHost({
      workspaceRoot: entry.realPath,
      dbPath: storage.dbPath,
      traceDir: storage.traceDir,
      modelAuditDir: storage.modelAuditDir,
      modelCatalog: this.opts.modelCatalog,
      executionDefaults: () => this.registry.preferences().execution,
      budgetOptions: this.opts.budgetOptions,
      ...(this.opts.approvalMode ? { approvalMode: this.opts.approvalMode } : {}),
      ...(this.opts.executionPrivilege ? { executionPrivilege: this.opts.executionPrivilege } : {}),
      readScope: this.opts.readScope,
      composeOverrides: {
        ...this.opts.composeOverrides,
        skillsCatalog: entry.realPath === this.bootstrapRealPath ? this.opts.composeOverrides?.skillsCatalog : undefined,
      },
    });
  }
}

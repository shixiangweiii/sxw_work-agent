/**
 * Workspace 身份：冻结与 resume 一致性闸门（V05 §7.1 / §7.7 / §18.3）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】它与 `assertResumeEndpointMatches` 是**同一类**闸门，形状照抄。
 *
 * §18.3 说的是「外部世界重新校验」：恢复一条旧 transcript 之前，要先确认
 * **当时的执行条件今天还成立**。端点是其中一维（换端点 → 协议校验强度、
 * 推理块档位、token 口径全变），**workspace 是另一维，而它此前完全没有守卫**。
 *
 * ── 这个洞长什么样（S4-5，四份评审里 codex P1-2 报的）─────────────────
 *
 * `--db` 与 `--workspace` 是**分开**的两个参数，同一个库里可以躺着来自不同
 * 目录的 Run。而 `resume()` 用的 `workspaceRoot` 来自**当前 compose**，
 * 不是 RunSpec 里冻结的那个 —— 当时 `makeRunSpec()` 没有填 `spec.workspace`，
 * 该字段虽然已在类型里，却没有生产者。
 *
 * 后果：在 `/A` 起的 Run，用 `--workspace /B` 恢复，**未配对工具的观察、
 * 幂等重试、后续所有相对路径的读写、以及自动放行的 workspace 判定，
 * 全部以 /B 为根**。旧 Run 会在错误的目录里继续产生副作用，而盘上看不出来。
 *
 * 阶段 4 之前它「不易触发」：CLI 要手打 runId。**白盒界面把它变成了列表里
 * 一个按钮** —— 所以「选目录 → 切换 workspace」这个功能必须先有这道闸门，
 * 否则等于把一个已知的坑做成一键可达。
 *
 * ── 【定】为什么身份是 realpath 而不是用户敲的那个字符串 ─────────────────
 *
 * macOS 上 `/tmp` 是 `/private/tmp` 的链接、`tmpdir()` 是 `/var/folders/…`
 * 的链接。用字面量比，同一个目录换个写法就会被判成两个 workspace；
 * 而 `isInsideWorkspace` 与 seatbelt 沙箱都按**真实路径**判定
 * （沙箱那次一度把 workspace 内的写也拒了，就是这个坑）。两处口径必须一致。
 * ══════════════════════════════════════════════════════════════════════
 */

import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { WorkspaceId } from "../types/ids.js";
import { asId } from "../types/ids.js";
import type { ExecutionPrivilege, WorkspaceExecutionSnapshot } from "../types/run.js";

/** 新文件按最近已存在的祖先解析。只有确实不存在的路径段才能直接拼回，
 * 断链、循环或权限错误不能退化为词法路径通过授权。 */
export function safeRealpath(path: string): string | undefined {
  let probe = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(probe), ...tail.reverse());
    } catch (err) {
      const parent = dirname(probe);
      if (parent === probe || (err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
      try {
        if (lstatSync(probe, { throwIfNoEntry: false })) return undefined;
      } catch {
        return undefined;
      }
      tail.push(basename(probe));
      probe = parent;
    }
  }
}

/** 身份展示可回退到绝对路径，权限判断必须使用严格的 safeRealpath。 */
export function canonicalWorkspacePath(root: string): string {
  return safeRealpath(root) ?? resolve(root);
}

/** 交付身份采用磁盘确认的拼写。只有文件系统自己解析为同一路径时才合并大小写或 Unicode 别名。
 * 链接必须保留请求路径，让复核仍能拒绝它。此函数不提供读写授权。 */
export function fileLogicalId(root: string, path: string): string {
  const target = resolve(root, path);
  const requested = relative(root, target);
  if (!requested || requested === ".." || requested.startsWith(".." + sep)) return requested;
  const base = safeRealpath(root);
  const actual = safeRealpath(target);
  if (!base || !actual) return requested;
  const disk = relative(base, actual);
  if (disk === requested || !disk || disk === ".." || disk.startsWith(".." + sep)) return requested;
  let probe = base;
  try {
    for (const part of requested.split(sep)) {
      probe = join(probe, part);
      const entry = lstatSync(probe, { throwIfNoEntry: false });
      if (!entry) break;
      if (entry.isSymbolicLink()) return requested;
    }
    // 路径可能在判定期间被换链，不能把上一次解析出的旧目标当作当前文件。
    return safeRealpath(target) === actual ? disk : requested;
  } catch {
    return requested;
  }
}

/** 风险事实和交付物归属统一按真实路径判定。执行器另行检查词法范围和特权档位。 */
export function isPathInsideWorkspace(root: string, target: string): boolean {
  const realRoot = safeRealpath(root);
  const realTarget = safeRealpath(resolve(root, target));
  if (!realRoot || !realTarget) return false;
  return realTarget === realRoot || realTarget.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
}

/**
 * workspace 的稳定身份。
 *
 * 【定】由**真实路径**推出，不接受外部传入 —— 身份必须能从事实重算，
 * 否则「同一个目录被登记成两个 id」这类问题只会在事后才暴露。
 */
export function workspaceIdOf(root: string): WorkspaceId {
  const real = canonicalWorkspacePath(root);
  return asId<WorkspaceId>(`ws_${createHash("sha256").update(real).digest("hex").slice(0, 12)}`);
}

/** 冻结进 RunSpec 的那一份（§7.6）。 */
export function freezeWorkspace(root: string): WorkspaceExecutionSnapshot {
  const real = canonicalWorkspacePath(root);
  return {
    workspaceId: workspaceIdOf(root),
    /**
     * 单一 mount，可写。
     *
     * 【定】这里**不**造出多 mount 的假象。§7.1 的 mounts 是为「一个 workspace
     * 挂多个目录」准备的，而当前实现只有一个根 —— 填一个长度为 1 的数组是事实，
     * 填多个是凭空发明一个没人实现的能力（本仓「未接线比不写更糟」的形态）。
     */
    mounts: [{ mountId: "root", absolutePath: real, writable: true }],
  };
}

/**
 * resume 前的 workspace 一致性闸门。
 *
 * 【定】排在**端点闸门之后、生命周期闸门之前** —— 与 §18.3 同一档：
 * 换了执行条件之后，连「这个 Run 现在是什么状态」都该被怀疑。
 *
 * ── 两档处置。此前有第三档，那是历史数据的代价 ────────────────────────
 *
 * `RunSpec.workspace` 曾经是可选的，于是这条闸门有一个 `UNKNOWN_LEGACY`
 * 档：放行 ＋ 发一条降级事件。它只服务闸门上线之前创建的 Run。
 * 字段改必填之后，那一档在类型上就不可达了 —— 一条**只能放行**的分支
 * 不再存在，闸门只有「一致」与「不一致」两种答案。
 */
export function assertResumeWorkspaceMatches(
  frozen: WorkspaceExecutionSnapshot,
  currentRoot: string,
): void {
  const current = canonicalWorkspacePath(currentRoot);
  const was = frozen.mounts[0]?.absolutePath ?? "(未记录)";
  const currentId = workspaceIdOf(currentRoot);

  if (String(frozen.workspaceId) === String(currentId)) return;

  throw new Error(
    `拒绝 resume：workspace 与这个 Run 启动时不是同一个。\n` +
      `  Run 冻结的是   ${was}\n` +
      `                （${frozen.workspaceId}）\n` +
      `  当前服务指向的 ${current}\n` +
      `                （${currentId}）\n` +
      `在另一个目录下恢复一条旧 transcript，未配对工具的观察、幂等重试、` +
      `后续所有相对路径的读写、以及自动放行的 workspace 判定，全部会以新目录为根 ——` +
      `**旧 Run 会在错误的地方产生副作用，而盘上看不出来**。\n` +
      `要么把服务切回原 workspace，要么另起一个新 Run。`,
  );
}

/**
 * §18.3 的**第三维**：执行特权档位（ADR-0012）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】它与端点、workspace 两道并排，理由同构：恢复一条旧 transcript 之前，
 * 要先确认「当时的执行条件今天还成立」。而这一维守的是最硬的那件事 ——
 * **那些副作用当时有没有边界**。
 *
 * 不守会怎样，两个方向都很难看：
 *
 *   冻结 UNRESTRICTED → 今天用 SANDBOXED 接
 *     模型接着上一轮的计划往下写（它在受信事实里被告知过没有沙箱），
 *     命令突然开始被内核拒 —— 而拒绝理由指向一条它读不到的规则。
 *
 *   冻结 SANDBOXED → 今天用 UNRESTRICTED 接
 *     更糟：一条**在有沙箱的前提下被批准过**的计划，后半段跑在没有沙箱的
 *     机器上。人当时批准的那次审批，批的不是这件事。
 *
 * 【定】没有未知或缺省档。RunSpec 缺失/损坏该字段时在读取处 fail-fast；
 * 到这里的两侧都必须是可直接比较的确定值。
 * ══════════════════════════════════════════════════════════════════════
 */
export function assertResumeExecutionPrivilegeMatches(
  frozen: ExecutionPrivilege,
  current: ExecutionPrivilege,
): void {
  if (frozen === current) return;
  throw new Error(
    `拒绝 resume：执行特权档位与这个 Run 启动时不是同一档。\n` +
      `  Run 冻结的是   ${frozen}\n` +
      `  当前进程装配的 ${current}\n` +
      (frozen === "UNRESTRICTED"
        ? `这个 Run 是在**无沙箱**下跑的，现在的进程有沙箱：后半段会开始撞上一条` +
          `模型读不到的规则，而它已经按无沙箱规划过命令。\n` +
          `  用 --sandbox off 恢复它。\n`
        : `这个 Run 是在**沙箱内**跑的，现在的进程没有沙箱：一条在有边界的前提下` +
          `被批准过的计划，后半段会跑在没有边界的机器上 —— 人当时批准的不是这件事。\n` +
          `  用 --sandbox on 恢复它（那是默认值，去掉 --sandbox off 即可）。\n`) +
      `要么换回原来那一档，要么另起一个新 Run。`,
  );
}

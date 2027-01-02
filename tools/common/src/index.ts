/**
 * `@workagent/tools-common` —— Case 无关的通用能力面（阶段 3 决 1 / 决 2）。
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】工具分两类，各有各的声明义务（决 2 修订 1）：
 *
 * | 类       | 判据                        | 声明义务                             |
 * |----------|-----------------------------|--------------------------------------|
 * | 场景工具 | 办公 / 代码 / 聊天三场景常用 | 文件头写出三场景各自用例             |
 * | 机制工具 | 服务某一条 Harness 机制      | 文件头指出是哪一条机制、不做会怎样   |
 *
 * 第二类的形态照抄 §2.5 规格纪律第 4 条（「每新增一个 Port 必须同时指出
 * 强制它存在的不变量」）。`verify:tools` B 段机械扫描这两条声明。
 *
 * ── 反过拟合的机械判据 ────────────────────────────────────────────────
 *
 * 边界 6b：`grep -rn "cases/" tools/` 必须无结果。
 * 「通用工具一旦依赖某个 Case，它就不通用了」，而这件事从代码上看不出来。
 *
 * 还有一道**免费的经济闸**：§16.1【定·实测】每工具约 180 token 固定开销。
 * 「一个 Case 一套工具」会直接反映在每次请求的起步价上 —— 这是随时可读的
 * 过拟合警报，见 `verify:tools` G 段打印的基线。
 * ══════════════════════════════════════════════════════════════════════
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type {
  ObservationResult,
  ObservedEffect,
  PreparedAction,
  ToolExecutionContext,
  ToolExecutionOutcome,
  ToolHandlerPort,
  ToolSnapshot,
  VerificationPort,
  VerificationResult,
} from "@workagent/harness-runtime";
import { makeError } from "@workagent/harness-runtime";
import { editEvidence, editFileSnapshot, executeEditFile, planEdit } from "./fs/edit-file.js";
import { executeListDir, listDirSnapshot } from "./fs/list-dir.js";
import { executeReadFile, readFileSnapshot } from "./fs/read-file.js";
import { executeSearch, searchSnapshot } from "./fs/search.js";
import { executeStat, statSnapshot } from "./fs/stat.js";
import { executeWriteFile, verifyWriteFile, writeEvidence, writeFileSnapshot } from "./fs/write-file.js";
import { executeNow, nowSnapshot } from "./time/now.js";
import { executeFetchUrl, fetchUrlSnapshot } from "./net/fetch-url.js";
import type { FetchTransport } from "./net/fetch-url.js";
import { executeReadResource, readResourceSnapshot } from "./mech/read-resource.js";
import { executeRegisterArtifact, registerArtifactSnapshot } from "./mech/register-artifact.js";
import {
  executeMaterializeResource,
  materializeResourceSnapshot,
} from "./mech/materialize-resource.js";
import { executeRunShell, runShellSnapshot } from "./exec/run-shell.js";
import { executeManageProcess, manageProcessSnapshot } from "./exec/manage-process.js";
import { isSandboxAvailable } from "./exec/sandbox.js";
import {
  executeRequestHandoff,
  requestHandoffSnapshot,
  type HandoffChannel,
} from "./mech/request-handoff.js";
import { askUserSnapshot, executeAskUser, type QuestionChannel } from "./mech/ask-user.js";
import { declareUnmetSnapshot, executeDeclareUnmet } from "./mech/declare-unmet.js";
import { executeUpdatePlan, updatePlanSnapshot } from "./mech/update-plan.js";
import { executeUpdateNotes, updateNotesSnapshot } from "./mech/update-notes.js";
import { executeUpdateGoal, updateGoalSnapshot } from "./mech/update-goal.js";
import { agentToolSnapshot, executeAgentTool, type SubagentChannel } from "./mech/subagents.js";
import { isInsideWorkspace, openTextSource, readFileForVerification, resolveToolPath, textFileInputRefusal, textSizeRefusal } from "./fs/fs-common.js";
import { artifactKindOf } from "./artifact-checks/index.js";
import type { ResourceStorePort } from "@workagent/harness-runtime";

export {
  cancelledError, classifyFsError, isInsideWorkspace, isProtectedFile, openSingleLinkFile, readStableBytes,
  resolveToolPath, safeRealpath, writeBoundaryRefusal, type FileToolContext,
} from "./fs/fs-common.js";
export { checkReadAllowed, isReadDeniedPath } from "./fs/read-guard.js";
export { isPrivateAddress } from "./net/url-guard.js";
export { artifactKindOf, CommonArtifactChecker } from "./artifact-checks/index.js";
export { diskDeliveryCheck } from "./artifact-checks/recheck.js";
export { fetchUrlSnapshot, executeFetchUrl, renderText, type FetchTransport } from "./net/fetch-url.js";
export { readResourceSnapshot, executeReadResource } from "./mech/read-resource.js";
export { ARTIFACT_RESOLVER_KEY, ArtifactEffectResolver, registerArtifactSnapshot } from "./mech/register-artifact.js";
export { materializeResourceSnapshot, executeMaterializeResource } from "./mech/materialize-resource.js";
export { runShellDefinition, runShellSnapshot, executeRunShell } from "./exec/run-shell.js";
export { manageProcessDefinition, manageProcessSnapshot } from "./exec/manage-process.js";
export { analyzeCommand } from "./exec/command-analysis.js";
export { ShellEffectResolver, SHELL_RESOLVER_KEY } from "./exec/shell-effect-resolver.js";
export {
  SANDBOX_EXEC, buildSandboxProfile, isSandboxAvailable, readGuardEntryCount, toSandboxDenyRules,
} from "./exec/sandbox.js";
export type { HandoffChannel } from "./mech/request-handoff.js";
export type { QuestionChannel } from "./mech/ask-user.js";
export { declareUnmetSnapshot } from "./mech/declare-unmet.js";
export { updatePlanSnapshot } from "./mech/update-plan.js";
export { updateNotesSnapshot } from "./mech/update-notes.js";
export { createMemoryStore, MemoryError, type MemoryOptions } from "./memory/store.js";
export { memoryTools } from "./mech/update-memory.js";
export { updateGoalSnapshot } from "./mech/update-goal.js";
export { agentToolSnapshot, type SubagentChannel } from "./mech/subagents.js";
export { attachmentSnapshot, AttachmentHandler, snapshotAttachment } from "./mech/attachment.js";
export { listDirSnapshot } from "./fs/list-dir.js";
export { readFileSnapshot } from "./fs/read-file.js";
export { statSnapshot } from "./fs/stat.js";
export { writeFileDefinition, writeFileSnapshot } from "./fs/write-file.js";

/**
 * 通用场景工具。支持沙箱时额外启用 `run_shell`。
 *
 * 【定】新增任何一个都要过决 2 的两类标准之一，并重读
 * `fixedOverheadTokens` 基线 —— 工具数是随时可读的过拟合警报。
 *
 * ── `run_shell` 为什么可以只算 **1 个** ────────────────────────────────
 *
 * 2026-08-30 的实测同时暴露了四个缺口：不能打包、不能建目录、不能删除、
 * 不能移动。四个专用工具会让起步价一次涨 720 token，而它们共享同一个
 * 答案。阶段 3.5 决 4 因此只加这一个，并把「一个通用 EXECUTE 能替掉
 * 多少专用工具」当成本批的研究问题 —— 答案由复跑数据给，不由方案给。
 */
export const commonSceneTools: ToolSnapshot[] = [
  listDirSnapshot,
  statSnapshot,
  readFileSnapshot,
  searchSnapshot,
  writeFileSnapshot,
  editFileSnapshot,
  fetchUrlSnapshot,
  nowSnapshot,
  /**
   * 【定】没有沙箱就**不进工具面**，不降级为无沙箱执行。
   *
   * 装配期这一道与 `executeRunShell` 里执行期那一道是两道独立闸门，
   * 两道都要能单独触发 —— E-3 的教训是「一条闸门排在另一条后面
   * 等于没有闸门」，而那条 bug 活了整整一个阶段没人发现。
   *
   * 副作用：非 darwin 上连同下方的作业管理工具共少 360 token，
   * 跨平台比对 token 数据时要记得这一条。
   */
  ...(isSandboxAvailable() ? [runShellSnapshot] : []),
];

/**
 * 机制工具（决 2 修订 1 的第二类）。
 *
 * 【定】它们过不了「办公 / 代码 / 聊天常用」这一关，而这**不是**问题 ——
 * 它们服务的是 Harness 机制，不是业务动作。硬塞进场景工具那一类会破坏
 * 那条标准的纯度；放进 `cases/` 更错（它们与任何 Case 都无关）。
 *
 * 声明义务因此不同：文件头必须指出**是哪一条机制**、**不做它会怎样**。
 */
export const commonMechanismTools: ToolSnapshot[] = [
  readResourceSnapshot,
  registerArtifactSnapshot,
  materializeResourceSnapshot,
  requestHandoffSnapshot,
  /**
   * 阶段 3.5 新增。它与 `request_handoff` **不是同一个洞** ——
   * 后者是「你去做」，它是「你来定」，见 `ask-user.ts` 文件头那张对照表。
   */
  askUserSnapshot,
  /**
   * ADR-0019 C（预注册实验过关后采纳）：收尾时结构化声明「用户明确要求的这一条没满足」。
   * 它与上面两个都和「人」有关，但**不等任何人**；三者的 description 成对写。
   */
  declareUnmetSnapshot,
  updatePlanSnapshot,
  updateNotesSnapshot,
  agentToolSnapshot,
  ...(isSandboxAvailable() ? [manageProcessSnapshot] : []),
];

export const commonTools: ToolSnapshot[] = [...commonSceneTools, ...commonMechanismTools];

// 组合器认领可选目标工具，只有目标 Run 的冻结表才允许模型调用。
const handledTools = new Set([...commonTools, updateGoalSnapshot].map((t) => t.definition.name));

// ══════════════════════════════════════════════════════════ Handler

export interface CommonToolHandlerDeps {
  /** 仅父 Run 装配，子 Run 的附件工具独立绑定派生时冻结的文本。 */
  subagents?: SubagentChannel;
  /**
   * Resource 机制工具用它读取或物化持久化资源。
   *
   * 【定】工具包依赖的是 `ResourceStorePort` 这个**接口**，实现由 Composition Root
   * 注入。边界 6（`packages/` 与 `adapters/` 不得依赖工具包）因此仍然成立 ——
   * 方向是工具包 → Runtime 的类型，不是反过来。
   *
   * 不注入时资源机制工具会返回一条明确的装配错误，而不是静默失败：
   * 「外置与取回必须一起在场，不能只有一半」（不得绕过 #9）。
   */
  resources?: ResourceStorePort;
  /** 密封 Eval 可注入假 HTTP 传输；不传时 fetch_url 使用宿主 fetch。 */
  fetchTransport?: FetchTransport;
  /**
   * `request_handoff` 要用它把请求交给人（S10）。
   *
   * 【定】不注入时 `request_handoff` 返回明确的装配错误，而不是静默挂起。
   * 「能发起接管却无人接收」等于把 Run 挂死，而挂死是最难排查的那种失败。
   */
  handoff?: HandoffChannel;
  /**
   * `ask_user` 要用它把问题交给人（阶段 3.5）。
   *
   * 【定】与 `handoff` 分成两个字段，不合并成一个「交互通道」。
   * 两者的**失败语义相反**：没人接管 handoff 是失败，
   * 没人回答 ask_user 不是失败（模型可以自己定）。见 ask-user.ts。
   *
   * 也因此**不注入不是装配错误** —— `executeAskUser` 会走 NO_ANSWER。
   */
  question?: QuestionChannel;
}

export class CommonToolHandler implements ToolHandlerPort {
  constructor(private readonly deps: CommonToolHandlerDeps = {}) {}

  async execute(action: PreparedAction, ctx: ToolExecutionContext): Promise<ToolExecutionOutcome> {
    const input = action.normalizedInput as Record<string, unknown>;
    switch (action.toolName) {
      case "agenttool":
        return executeAgentTool({
          action: input["action"],
          task: input["task"],
          file: input["file"],
          agentId: input["agentId"],
          timeoutMs: input["timeoutMs"],
          resolution: input["resolution"],
        }, action, ctx, this.deps.subagents);
      case "list_dir":
        return executeListDir(
          {
            /**
             * 【定】没有 `?? "."` 这个默认值。
             *
             * `path` 在 schema 里是 `required`，而 `validateAndNormalize()`
             * 在 handler 之前就会挡下缺失字段 —— 那个默认值是**死分支**。
             * 更要紧的是它与声明矛盾：schema 说必填，代码说「不传就列根目录」，
             * 两种读法会给出不同的答案，而永远只有一种会发生。
             * 其余工具的 `?? ""` 不同：它们退化成工具自己的显式报错，
             * 不是悄悄换一个行为。
             */
            path: String(input["path"]),
            ...(input["cursor"] === undefined ? {} : { cursor: Number(input["cursor"]) }),
          },
          ctx,
        );
      case "stat":
        return executeStat({ path: String(input["path"] ?? "") }, ctx);
      case "read_file":
        return executeReadFile(
          {
            path: String(input["path"] ?? ""),
            ...(input["start_line"] === undefined ? {} : { start_line: Number(input["start_line"]) }),
            ...(input["line_offset"] === undefined ? {} : { line_offset: Number(input["line_offset"]) }),
            ...(input["source_hash"] === undefined ? {} : { source_hash: String(input["source_hash"]) }),
            ...(input["limit"] === undefined ? {} : { limit: Number(input["limit"]) }),
          },
          ctx,
        );
      case "search":
        return executeSearch(
          {
            pattern: String(input["pattern"] ?? ""),
            ...(input["path"] === undefined ? {} : { path: String(input["path"]) }),
            ...(input["kind"] === undefined ? {} : { kind: String(input["kind"]) }),
            ...(input["cursor"] === undefined ? {} : { cursor: Number(input["cursor"]) }),
          },
          ctx,
        );
      case "write_file":
        return executeWriteFile(
          {
            path: String(input["path"] ?? ""),
            content: String(input["content"] ?? ""),
            ...(input["artifact_role"] === undefined
              ? {}
              : { artifact_role: String(input["artifact_role"]) }),
          },
          ctx,
        );
      case "fetch_url":
        return executeFetchUrl(
          {
            url: String(input["url"] ?? ""),
            /**
             * 【定】透传，不给默认值。
             *
             * 默认值住在工具里（`renderText`），不住在这里 —— 办公任务实跑的
             * A 组修的正是「handler 只转发了三个参数，第四个被静默丢掉」
             * 那一类：参数在 schema 里、在工具里都有，就是不过这一跳。
             */
            ...(input["as"] === undefined ? {} : { as: String(input["as"]) }),
          },
          ctx,
          this.deps.fetchTransport,
        );
      case "run_shell":
        return executeRunShell(
          {
            command: String(input["command"] ?? ""),
            ...(input["description"] === undefined
              ? {}
              : { description: String(input["description"]) }),
            ...(input["timeout_ms"] === undefined
              ? {}
              : { timeout_ms: Number(input["timeout_ms"]) }),
            ...(input["yield_time_ms"] === undefined
              ? {}
              : { yield_time_ms: Number(input["yield_time_ms"]) }),
            /**
             * 【定】只有**严格等于 true** 才放行网络。
             *
             * `validateAndNormalize()` 的 `typeof v !== prop.type` 已经会
             * 挡下字符串 `"true"`，所以这一行**当前是冗余的**。留着是因为
             * 它防的不是今天的模型，是明天的 schema：那个校验器是「极简子集」，
             * 将来引入真 schema 库或加类型宽容时，`Boolean("false") === true`
             * 会让一个默认关闭的网络开关自己打开，而没有任何东西会报错。
             *
             * 【定】判定同样写在 `ShellEffectResolver` 里一份（`=== true`）——
             * 两处必须一致：一处决定沙箱开不开网，一处决定 Trace 上记不记
             * 数据外发。不一致的后果是「网开了但审计说没开」。
             */
            allow_network: input["allow_network"] === true,
            /**
             * 【定】这两个必须在这里透传（ADR-0010）。
             *
             * 它们在 schema 里、在工具里都有，**只差这一跳**就整个失效 ——
             * 而失效的样子是「模型声明了交付物，产物表照样空的，
             * 没有任何报错」。此前实跑修过的分页 `line_offset`
             * 就是同一处、同一个形态：handler 只转发了一部分参数。
             */
            ...(input["artifact_path"] === undefined
              ? {}
              : { artifact_path: String(input["artifact_path"]) }),
            ...(input["artifact_role"] === undefined
              ? {}
              : { artifact_role: String(input["artifact_role"]) }),
          },
          ctx,
          action.resolvedEffect?.effectType === "EXECUTE" ? action.resolvedEffect.digest : undefined,
        );
      case "manage_process":
        return executeManageProcess({
          action: input["action"],
          process_id: input["process_id"],
          yield_time_ms: input["yield_time_ms"],
        }, ctx);
      case "request_handoff":
        return executeRequestHandoff(
          {
            instructions: String(input["instructions"] ?? ""),
            expected_completion: String(input["expected_completion"] ?? ""),
          },
          ctx,
          this.deps.handoff,
        );
      case "ask_user":
        return executeAskUser(
          {
            question: String(input["question"] ?? ""),
            options: String(input["options"] ?? ""),
          },
          ctx,
          this.deps.question,
        );
      case "update_notes":
        return executeUpdateNotes({
          findings: input["findings"], ruled_out: input["ruled_out"],
          open: input["open"], next: input["next"],
        });
      case "update_goal":
        return executeUpdateGoal({ status: input["status"], evidence: input["evidence"], receipts: input["receipts"] });
      case "update_plan":
        return executeUpdatePlan({
          goal: String(input["goal"] ?? ""),
          constraints: String(input["constraints"] ?? ""),
          reason: String(input["reason"] ?? ""),
          completed: String(input["completed"] ?? ""),
          in_progress: String(input["in_progress"] ?? ""),
          pending: String(input["pending"] ?? ""),
          blocked: String(input["blocked"] ?? ""),
        });
      case "declare_unmet":
        return executeDeclareUnmet(
          {
            requirement: String(input["requirement"] ?? ""),
            status: String(input["status"] ?? ""),
            why: String(input["why"] ?? ""),
          },
          ctx,
        );
      case "read_resource":
        return executeReadResource(
          {
            ref: String(input["ref"] ?? ""),
            ...(input["start_line"] === undefined ? {} : { start_line: Number(input["start_line"]) }),
            ...(input["limit"] === undefined ? {} : { limit: Number(input["limit"]) }),
            /**
             * 【定】`line_offset` 必须透传。漏掉它 = `read_resource` 对**单行结果**
             * 完全失效，而单行正是被外置的主导形态（工具结果几乎都是一行 JSON，
             * `totalLines: 1`，只能按字符续页）。
             *
             * 这一行不是补全，是修一个真实事故：2026-08-28 办公任务实跑的题 1 三次全灭
             * 就死在这里 —— 模型按 description 教的把 `nextLineOffset` 传回来，
             * 每次都拿到**逐字节相同的第 1 页**，还被告知「还有下一页」。
             * 53,000 字符的流水它永远只看得到前 12,000 个。
             * 模型自己在轨迹里诊断出来了：「The blob read keeps returning the same
             * first chunk regardless of the line_offset I pass.」
             *
             * 链路其余部分一直是对的（schema 声明了、description 教了、
             * `executeReadResource` 往下传、`SqliteResourceStore.getTextPage()` 正确切片）——
             * 只有这一跳不通，而 `verify` 的取回判据打在 Port 上，跨不过这一跳。
             * 判据补在 `verify:artifact` A 段（改走工具层）与 `verify:tools`
             * 的「schema ↔ handler 参数逐个透传」段。
             */
            ...(input["line_offset"] === undefined
              ? {}
              : { line_offset: Number(input["line_offset"]) }),
          },
          ctx,
          this.deps.resources,
        );
      case "materialize_resource":
        return executeMaterializeResource(
          {
            ref: String(input["ref"] ?? ""),
            path: String(input["path"] ?? ""),
            artifact_role: String(input["artifact_role"] ?? ""),
          },
          ctx,
          this.deps.resources,
        );
      case "register_artifact":
        return executeRegisterArtifact({
          path: String(input["path"] ?? ""),
          verify_only: input["verify_only"] as boolean | undefined,
          source_hash: input["source_hash"] as string | undefined,
          adopt_reason: input["adopt_reason"] as string | undefined,
        }, action, ctx);
      case "edit_file":
        return executeEditFile(
          {
            path: String(input["path"] ?? ""),
            old_string: String(input["old_string"] ?? ""),
            new_string: String(input["new_string"] ?? ""),
            ...(input["artifact_role"] === undefined ? {} : { artifact_role: String(input["artifact_role"]) }),
          },
          ctx,
        );
      case "now":
        return executeNow({}, ctx);
      default:
        /**
         * 【定】不认识的工具名必须如实报，不能默默成功。
         *
         * 组合器（`CompositeToolHandler`）按工具名路由，理论上不会把
         * 别的包的工具送到这里；但一旦路由表和工具清单不同步，
         * 这条分支就是唯一会喊出来的地方。
         */
        return {
          ok: false,
          output: "",
          sideEffectState: "NOT_STARTED",
          error: makeError({
            code: "TOOL_NOT_FOUND",
            source: "TOOL_INPUT",
            category: "NOT_FOUND",
            retryability: "AFTER_MODEL_CORRECTION",
            sideEffectState: "NOT_STARTED",
            safeMessage: `@workagent/tools-common 里没有名为 "${action.toolName}" 的工具`,
          }),
        };
    }
  }

  /** 组合器按它决定要不要把这次调用交给本 Handler。 */
  handles(toolName: string): boolean {
    return handledTools.has(toolName);
  }
}

// ═════════════════════════════════════════════════════════ Verifier

/**
 * 通用工具的 Verifier。
 *
 * 【定】它必须实现 `verify` / `observePre` / `observePost` **三个**方法，
 * 而组合器必须把三个都路由到位（§2.4）。
 *
 * 漏掉 `observePre` 的后果不是「少一个观察」，是 **§18.2 分支二的工具
 * 全部静默退化成分支三** —— 前置指纹拍不到 → 崩溃后一律判「观察不了」
 * → 全部落进 RECOVERY_REQUIRED。没有任何报错，盘上也看不出来。
 */
export interface CommonVerifierOptions {
  /**
   * 允不允许拍执行前指纹（阶段 2 决 6 的旋钮）。
   *
   * 【定】这个开关在 **Runtime 侧**，不在工具身上。故障注入把它关掉，
   * 同一个 `edit_file` 就从分支二掉到分支三，而工具声明一个字没改。
   */
  recoveryObservationEnabled?: boolean;
  /** 物化只需在执行前读取不可变资源元数据，文件内容和二进制不进指纹。 */
  resources?: Pick<ResourceStorePort, "getMetadata">;
}

/**
 * 哪些工具需要拍执行前指纹 / 做崩溃后观察。
 *
 * 【定】目标路径固定读入参的 `path` 字段（见 `observePre`）——
 * 加一个路径字段不叫 `path` 的工具时，这里要一起改成 `工具名 → 字段名` 的表。
 * 此前这行注释写的正是那张表，而实现是一个只有工具名的 Set。
 */
const OBSERVED_TOOLS = new Set(["write_file", "edit_file", "materialize_resource"]);

export class CommonVerifier implements VerificationPort {
  constructor(private readonly opts: CommonVerifierOptions = {}) {}

  async observePre(
    action: PreparedAction,
    ctx: ToolExecutionContext,
  ): Promise<ObservationResult | undefined> {
    if (this.opts.recoveryObservationEnabled === false) return undefined;
    const before = await snapshotFile(action, ctx);
    if (!before) return undefined;
    const input = action.normalizedInput as Record<string, string>;
    let expectedSha256: string | undefined;
    if (action.toolName === "write_file") {
      expectedSha256 = sha256(Buffer.from(input.content!, "utf8"));
    } else if (action.toolName === "edit_file" && before.content) {
      const updated = planEdit(before.content, input.old_string!, input.new_string!)?.updated;
      // 非唯一匹配没有可认领的目标。旧文件变成任意其他内容都应暂停核实。
      if (updated !== undefined && !textSizeRefusal(input.path!, Buffer.byteLength(updated))) {
        expectedSha256 = sha256(Buffer.from(updated, "utf8"));
      }
    } else if (action.toolName === "materialize_resource" &&
        (input.artifact_role === "DELIVERABLE" || input.artifact_role === "INTERMEDIATE")) {
      expectedSha256 = (await this.opts.resources?.getMetadata(input.ref!))?.contentHash;
    }
    if (!expectedSha256) return undefined;
    return { fingerprint: { ...before.fingerprint, expectedSha256 }, at: Date.now() };
  }

  async observePost(
    action: PreparedAction,
    ctx: ToolExecutionContext,
    pre: unknown,
  ): Promise<ObservedEffect | undefined> {
    if (!isWriteFingerprint(pre)) return undefined;
    const now = await snapshotFile(action, ctx);
    if (!now) return undefined;
    const input = action.normalizedInput as Record<string, string>;
    const path = input.path!;
    // 先比预期结果。重复写入相同字节时，前态也等于目标，仍能确认用户所需状态。
    if (now.content && now.fingerprint.sha256 === pre.expectedSha256) {
      const reached = { applied: true, detail: `文件 ${path} 与预期结果逐字节一致，未重新写入` };
      if (action.toolName === "write_file") {
        return { ...reached, ...writeEvidence({ path, content: input.content!, artifact_role: input.artifact_role }) };
      }
      if (action.toolName === "edit_file") {
        return { ...reached, ...editEvidence(path, now.content, pre.sha256, input.artifact_role) };
      }
      if (action.toolName === "materialize_resource") {
        const role = input.artifact_role;
        if (role !== "DELIVERABLE" && role !== "INTERMEDIATE") return undefined;
        return {
          ...reached,
          artifact: {
            logicalId: path, path, role, kind: artifactKindOf(path), content: now.content,
            sourceResourceRef: input.ref, ...(pre.exists ? { replacedBytes: pre.bytes } : {}),
          },
        };
      }
      return reached;
    }
    if (pre.exists === now.fingerprint.exists && pre.sha256 === now.fingerprint.sha256) {
      return { applied: false, detail: `文件 ${path} 与执行前状态一致，未达到预期结果，未重放写入` };
    }
    return { applied: null, detail: `文件 ${path} 与执行前和预期结果都不同，已保留现状，请核对离线修改` };
  }

  async verify(
    action: PreparedAction,
    outcome: ToolExecutionOutcome,
    ctx: ToolExecutionContext,
    preFingerprint?: unknown,
  ): Promise<VerificationResult> {
    const base = { id: `ver_${action.id}`, actionId: action.id, at: Date.now() };

    if (action.toolName === "register_artifact") {
      // 查询得到「没有本次产出证据」也是有效观察。对应交付缺口由同路径后续成功登记解除。
      return {
        ...base, mode: "NONE", required: true, status: outcome.ok ? "PASSED" : "FAILED",
        detail: outcome.ok ? "已取得文件核验回执，实际交付以登记结果为准。" : "没有取得安全有效的文件核验回执。",
      };
    }
    if (!OBSERVED_TOOLS.has(action.toolName)) {
      return { ...base, mode: "NONE", required: false, status: "SKIPPED", detail: "该工具无需验证" };
    }

    /**
     * 工具报告失败时分两种情况，**不能都按「跳过」处理**（阶段 1 的教训）。
     *
     * 【定】副作用状态明确没发生（NOT_STARTED / NO_EFFECT）时，
     * 「目标状态未达成」是一个不需要观察就成立的事实 —— 结论是 FAILED。
     * 记成 SKIPPED 会让 Run 结算时查不到失败项，把一次明确的失败判成 SUCCESS。
     */
    if (
      !outcome.ok &&
      (outcome.sideEffectState === "NOT_STARTED" || outcome.sideEffectState === "NO_EFFECT")
    ) {
      return {
        ...base,
        mode: "REOBSERVE",
        required: true,
        status: "FAILED",
        detail: `工具执行失败且副作用明确未发生（${outcome.sideEffectState}），目标状态未达成`,
      };
    }

    if (action.toolName === "edit_file") {
      // 拼接处可能重新出现原串，其他改动也可能保留新串。正常核验与强杀恢复都按完整预期字节判断。
      const observed = await this.observePost(action, ctx, preFingerprint);
      return {
        ...base, mode: "REOBSERVE", required: true,
        status: observed?.applied === true ? "PASSED" : "FAILED",
        detail: observed?.detail ?? "缺少编辑前的目标指纹或无法回读文件，无法核实替换结果。",
      };
    }

    const input = action.normalizedInput as Record<string, unknown>;
    const r =
      action.toolName === "write_file"
        ? await verifyWriteFile(
            { path: String(input["path"] ?? ""), content: String(input["content"] ?? "") },
            ctx,
          )
        : await verifyMaterialized(outcome, String(input["path"] ?? ""), ctx);

    return {
      ...base,
      mode: "REOBSERVE",
      required: true,
      status: r.ok ? "PASSED" : "FAILED",
      detail: r.detail,
    };
  }

  /** 组合器按它决定要不要把这次观察交给本 Verifier。 */
  handles(toolName: string): boolean {
    return handledTools.has(toolName);
  }
}

export interface FileFingerprint {
  exists: boolean;
  bytes: number;
  sha256: string;
}

function isWriteFingerprint(value: unknown): value is FileFingerprint & { expectedSha256: string } {
  if (!value || typeof value !== "object") return false;
  const f = value as Partial<FileFingerprint & { expectedSha256: string }>;
  const validHash = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  return validHash(f.expectedSha256) && typeof f.exists === "boolean" && Number.isSafeInteger(f.bytes) &&
    (f.exists ? validHash(f.sha256) && f.bytes! >= 0 : f.sha256 === "" && f.bytes === 0);
}

/** 只有 ENOENT 才能证明不存在。恢复时路径可能被换为越界链接，读回也须遵守冻结边界。 */
async function snapshotFile(
  action: PreparedAction, ctx: ToolExecutionContext,
): Promise<{ fingerprint: FileFingerprint; content?: Buffer } | undefined> {
  if (!OBSERVED_TOOLS.has(action.toolName) || action.resolvedEffect?.refusal) return undefined;
  const input = action.normalizedInput as Record<string, string> & { path: string };
  if (!input.path || ctx.signal.aborted) return undefined;
  if (action.toolName !== "materialize_resource" && textFileInputRefusal(input)) return undefined;
  const path = input.path;
  const target = resolveToolPath(ctx.workspaceRoot, path);
  if ((ctx.executionPrivilege !== "UNRESTRICTED" || action.toolName === "materialize_resource") &&
      !isInsideWorkspace(ctx.workspaceRoot, target)) return undefined;
  try {
    // 离线时目标可能被换成管道或设备。不要在恢复回读时等待其他写入者。
    let content: Buffer;
    if (action.toolName === "edit_file") {
      const opened = await openTextSource(path, ctx, "read");
      if ("error" in opened) return undefined;
      content = opened.bytes;
      await opened.handle.close();
    } else {
      if (!(await stat(target)).isFile()) return undefined;
      content = await readFileForVerification(target, ctx);
    }
    return { fingerprint: { exists: true, bytes: content.byteLength, sha256: sha256(content) }, content };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { fingerprint: { exists: false, bytes: 0, sha256: "" } };
    }
    return undefined;
  }
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function verifyMaterialized(
  outcome: ToolExecutionOutcome,
  path: string,
  ctx: ToolExecutionContext,
): Promise<{ ok: boolean; detail: string }> {
  if (!outcome.artifact) return { ok: false, detail: "物化工具未声明 Artifact" };
  try {
    const disk = await readFile(resolveToolPath(ctx.workspaceRoot, path));
    // 内容登记和结构检查各有哈希校验，动作复核只需比较磁盘与声明字节。
    const expected = outcome.artifact.content;
    const ok = disk.equals(typeof expected === "string" ? Buffer.from(expected, "utf8") : expected);
    return {
      ok,
      detail: ok ? "磁盘字节与物化 Resource 一致" : "磁盘字节与物化 Resource 不一致",
    };
  } catch (err) {
    return { ok: false, detail: `物化目标不可读：${String((err as Error).message).slice(0, 160)}` };
  }
}

export { discoverSkills } from "./skills/catalog.js";
export { skillTools } from "./skills/tools.js";

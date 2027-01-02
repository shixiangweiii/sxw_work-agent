/**
 * CLI 入口（V05 §5）。
 *
 * 与阶段 4 的 Web UI 并存。Approval / Interject / Cancel 在终端也必须
 * 完整可见：能停下来问、能中途插话、能 Ctrl+C。
 *
 * 阶段 2 补上了跨进程的那一半 —— 三条恢复分支（§18.2）在此之前
 * **在真实使用里一条都走不到**，因为没有任何入口能触发 resume：
 *
 *   npm run dev -- --task "统计 ./notes 下有几个文件，写一份 summary.txt"
 *   npm run dev -- --goal "汇总 ./notes 的全部记录，写入 summary.txt 并核对条数"
 *   npm run dev -- --list-runs
 *   npm run dev -- --resume run_xxx
 *   npm run dev -- --resume run_xxx --recovery-checkpoint recovery_xxx --recovery-decision CONTINUE --recovery-note "已人工确认"
 */

import { meetingTask } from "../../../cases/meeting-actions/src/task.js";
import { skillCommand } from "../../skill-commands.js";
import { mkdirSync, lstatSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ApprovalDecider,
  BudgetDecision,
  ApprovalDecision,
  PreparedAction,
  RecoveryItem,
  ResumeOptions,
  RunEvent,
  RunSpec,
  RunSnapshot,
  RunId,
  StartResult,
  TraceSinkPort,
  TranscriptEntry,
} from "@workagent/harness-runtime";
import {
  NullTraceSink,
  asId,
  assertResumeExecutionPrivilegeMatches,
  assertReadScopeMatches,
  assertResumeWorkspaceMatches,
  budgetSnapshot,
  executionPrivilegeOf,
  isLocalStop,
  readBudgetLimits,
  readBudgetState,
  readRecoveryDecisions,
  readRunFacts,
  stopPausedRun,
} from "@workagent/harness-runtime";
import type { ExecutionPrivilege, ReadScope } from "@workagent/harness-runtime";
import { SqliteArtifactStore, SqliteRunStore, SqliteTranscriptStore, openDb } from "@workagent/store-sqlite";
import { diskDeliveryCheck, type HandoffChannel, type QuestionChannel } from "@workagent/tools-common";
import { connectMcpServers } from "@workagent/tools-mcp";
import {
  HelperDriver,
  describeAllowlist,
  ensureHelperBuilt,
  parseComputerFlags,
  type ComputerApprovalView,
  type ComputerUseConfig,
} from "@workagent/tools-computer";
import {
  describeCloudShellForApproval,
  loadCloudSandboxConfig,
  renderCloudShellApproval,
} from "@workagent/tools-cloud-sandbox";
import {
  autoGrantVerdict,
  type AutoGrantOptions,
  BUDGET_VALUE_FLAGS,
  describeModes,
  fullAccessWarning,
  parseApprovalMode,
  parseBudgetFlags,
  parseSandboxArg,
  stripUnsafeDisplayChars,
  type ApprovalMode,
  type AutoGrantVerdict,
} from "./execution-policy.js";
import { compose, GOAL_AGENT, goalObjective, isGoalCommand, prepareDwsTools, prepareSkills, gitProvenance } from "./compose.js";
import {
  DEFAULT_STATE_DIR,
  defaultCloudSandboxConfigPath,
  defaultMcpConfigPath,
  REPO_ROOT,
  resolveDbPath,
  workspaceStorage,
} from "./paths.js";
import {
  ENDPOINT_SELECTIONS,
  endpointChoices,
  hostOf,
  parseEndpointArg,
  type EndpointChoice,
} from "./endpoints.js";
import { assertKnownArgs, argValue, parseReadScope, parseSkillsDir, RUN_VALUE_FLAGS, MEMORY_HELP, MEMORY_SWITCHES, parseMemoryOptions } from "./entry-args.js";
import { FileTraceSink, traceRunFields } from "./trace/file-sink.js";
import { finishRendering, renderEvent, renderGoal } from "./render.js";
import { executionPlan, readExecutionPreferences, parseBudgetOptions } from "./execution-budgets.js";
import { requestBudget, parseBudgetDecision, START_BUDGET_FLAGS, RESUME_BUDGET_FLAGS } from "./budget-prompt.js";
import { StdinChannel } from "./stdin-channel.js";

type Mode = "start" | "resume" | "list";

interface Args {
  mode: Mode;
  meeting: boolean;
  task: string;
  workspace: string;
  /**
   * 审批档位（ADR-0012）。**一条轴、三个值、一个参数名。**
   *
   * 理由（决 3，DEFAULT 那一档不变）：不接 Capability 授权层时，每写一个
   * 文件就停下来问一次，在「读一批文档 → 汇总 → 产出」这种任务里会问十几次
   * —— 那不是安全，是把闸门变成噪音，用户会开始无脑回车（而无脑回车比
   * 自动放行更糟：它看起来像是有人在把关）。
   *
   * AUTO 那一档是 ADR-0012 加的，动机同样来自实测：一次「下载网页图片打包成
   * zip」的真实任务里 10 条 shell 命令**每条都含元字符**，于是 10 次审批 ——
   * 而那正是上面那段话描述的「闸门变成噪音」在 EXECUTE 这一侧的复现。
   */
  approval: ApprovalMode;
  /**
   * 执行特权档位（ADR-0012）。**第二条轴，与 `approval` 正交。**
   *
   * 【定】不做 `--yolo` 这类一键预设。想要「完全权限」就得同时打
   * `--approval auto --sandbox off` —— 两条闸门是分开拆的，
   * 那个决定应该有两个名字。见 `sandbox.ts` 与 `command-analysis.ts`
   * 的分工那张表：合并这两层的第一个后果就是把边界拆掉。
   */
  sandbox: ExecutionPrivilege;
  readScope: ReadScope;
  /** undefined = --no-trace；true = 按 runId 定名；string = 显式 --trace 路径。 */
  trace: true | string | undefined;
  dbPath: string;
  runId: string;
  recoveryDecision: "CONTINUE" | "ABORT" | undefined;
  recoveryCheckpointId: string | undefined;
  recoveryNote: string | undefined;
  /**
   * P1-1：官方入口终于能选端点了。
   *
   * `compose()` 从阶段 2 起就支持 `endpoint`，但**只有验收脚本传得进去** ——
   * `npm run dev` 没有任何办法换端点。这是「装配完成 ≠ 可达」的第三次显形
   * （前两次是 `interject` 与 `resume`）：能力在，入口不在。
   *
   * 开发期要频繁换端点验证工具行为，所以它是批 1 的第一步。
   */
  endpoint: EndpointChoice;
  thinkingEffort?: string;
  /**
   * `mcp.json` 的路径。默认 `.workagent-state/mcp.json`，文件不存在不是错误。
   *
   * ⚠️ CLI 入口跑浏览器类 MCP 有一个真实代价：MCP 进程随这条命令一起结束，
   * 于是**每个 Run 都要重新登录**。要保留登录态请用 `npm run ui`
   * （service 常驻，MCP 进程跨 Run 存活）。见 ADR-0011。
   */
  mcpConfig: string;
  skillsDir?: string;
  memory?: ReturnType<typeof parseMemoryOptions>;
  dwsConfig?: string;
  /**
   * `cloud-sandbox.json` 的路径（ADR-0016）。默认 `.workagent-state/cloud-sandbox.json`。
   *
   * 【定】文件不存在不是错误（那表示这台机器没接池子，`cloud_shell` 就不装）；
   * 文件存在但内容不对**是**错误 —— 一个被静默忽略的配置与一个生效的配置，
   * 在用户那里完全不可区分。
   */
  cloudSandboxConfig: string;
  /** 保留原始字符串，CLI 和 Web 共用 applyBudgetOverrides 校验。 */
  budgets: Record<string, string>;
  budgetDecision?: BudgetDecision;
  /**
   * 本机 computer use（ADR-0013）。默认 off；`--computer view|control` ＋
   * `--computer-apps` 显式开启。与 `--sandbox` 正交（见 tools/computer/src/config.ts）。
   */
  computer: ComputerUseConfig;
}

const recoveryFlags = ["recovery-checkpoint", "recovery-decision", "recovery-note"];
const cliFlags = {
  valueFlags: ["thinking-effort", ...START_BUDGET_FLAGS, ...RESUME_BUDGET_FLAGS, "task", "goal", "trace", "db", "resume", ...recoveryFlags],
  switches: ["meeting", "no-trace", "list-runs", "computer-allow-browsers", ...MEMORY_SWITCHES],
  help: "  --goal <验收目标>                 同 --task '/goal <验收目标>'，沿用所选预算\n" +
    "  --approval confirm|default|auto   审批档位（默认 default）\n" +
    "  --thinking-effort off|low|high|max  新任务思考档位（支持时默认 high）\n" +
    "  --skills-dir <目录>               任务开头用 /名称 或 /名称1 /名称2 点名已审阅的技能，也支持 $名称\n" + MEMORY_HELP +
    "  --read-scope host|workspace       本地文件工具读取范围（默认 host，不含 Shell、MCP）\n" +
    "  --sandbox  on|off                 执行特权（默认 on）",
};

function assertModeArgs(argv: string[], mode: Mode): void {
  const supplied = new Set(
    argv.filter((value) => value.startsWith("--")).map((value) => value.slice(2)),
  );
  const common = ["workspace", "db"];
  const allowed: Record<Mode, string[]> = {
    list: [...common, "list-runs"],
    start: [
      ...common, "meeting", "thinking-effort", ...MEMORY_SWITCHES,
      "task", "goal", "trace", "no-trace", "computer-allow-browsers", ...RUN_VALUE_FLAGS,
      ...BUDGET_VALUE_FLAGS, ...START_BUDGET_FLAGS,
    ],
    resume: [
      ...common, "meeting", ...MEMORY_SWITCHES,
      ...RESUME_BUDGET_FLAGS, "failure-guard", "resume", "trace", "no-trace", ...recoveryFlags,
      "computer-allow-browsers", ...RUN_VALUE_FLAGS,
    ],
  };
  const ignored = [...supplied].filter((name) => !allowed[mode].includes(name));
  if (ignored.length > 0) {
    throw new Error(
      `${mode} 模式不接受这些参数：${ignored.map((name) => `--${name}`).join(" ")}。` +
        "拒绝静默忽略不会生效的配置。",
    );
  }
  if (supplied.has("trace") && supplied.has("no-trace")) {
    throw new Error("--trace 与 --no-trace 不能同时使用。");
  }
  if (supplied.has("goal") && supplied.has("task")) {
    throw new Error("--goal 与 --task 不能同时使用。");
  }
  if (supplied.has("recovery-note") && !supplied.has("recovery-decision")) {
    throw new Error("--recovery-note 必须与 --recovery-decision 一起使用。");
  }
  if (supplied.has("recovery-checkpoint") !== supplied.has("recovery-decision") ||
      (supplied.has("recovery-checkpoint") && !argValue(argv, "recovery-checkpoint")?.trim())) {
    throw new Error("--recovery-checkpoint 和 --recovery-decision 必须一起使用。请先用 --resume 查看待核实项。");
  }
  for (const name of ["goal", ...recoveryFlags, ...RESUME_BUDGET_FLAGS]) {
    if (argv.indexOf("--" + name) !== argv.lastIndexOf("--" + name)) throw new Error("--" + name + " 不可重复指定。");
  }
}

function parseArgs(argv: string[]): Args {
  assertKnownArgs(argv, cliFlags);
  const get = (name: string): string | undefined => argValue(argv, name);

  const workspace = resolve(get("workspace") ?? resolve(REPO_ROOT, ".workagent-workspace"));
  const resumeId = get("resume");
  const mode: Mode = argv.includes("--list-runs") ? "list" : resumeId ? "resume" : "start";
  assertModeArgs(argv, mode);
  const budgetDecision = parseBudgetDecision(get);
  if (mode === "resume" && get("failure-guard") !== undefined && !budgetDecision) {
    throw new Error("恢复时只有转长任务可以设置连续失败保护");
  }
  const meeting = argv.includes("--meeting");
  const memory = parseMemoryOptions(argv);
  if (meeting && memory) throw new Error("会后跟进使用受限工具，不能启用长期记忆。");
  if (meeting && ["--task", "--goal", "--computer", "--mcp-config", "--cloud-sandbox-config", "--skills-dir", "--computer-apps",
    "--computer-allow-browsers", "--sandbox"].some((flag) => argv.includes(flag))) {
    throw new Error("会后跟进使用固定任务和文件、计划、待办工具，不接受额外任务或执行环境选项。");
  }
  if (meeting && mode === "start") {
    for (const file of ["minutes.md", "corrections.md"]) {
      const stat = lstatSync(resolve(workspace, file), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1)
        throw new Error("请在当前工作区准备单链接普通文件 " + file);
    }
  }

  const decision = get("recovery-decision");
  if (decision !== undefined && decision !== "CONTINUE" && decision !== "ABORT") {
    throw new Error(`--recovery-decision 只能是 CONTINUE 或 ABORT，收到：${decision}`);
  }

  /**
   * 【定】`--endpoint` 受**枚举约束**，拼错立刻失败。
   *
   * 校验在 `endpoints.ts` 里，`eval/suite`
   * 调的是同一个函数 —— 抄一份的话，两个入口的枚举迟早会不一致。
   */
  const endpoint = parseEndpointArg(argv);
  const skillsDir = parseSkillsDir(argv);
  const goal = get("goal");
  const task = meeting ? meetingTask : goal !== undefined ? "/goal " + goal :
    get("task") ?? "看看 workspace 根目录里有什么，然后写一份 summary.txt 说明你看到了什么。";
  // 非法目标在开启 MCP 等宿主进程之前就拒绝。装配新 Run 时与 Web 共用同一解析入口。
  if (mode === "start") goalObjective(task, !!skillsDir);

  return {
    mode,
    meeting,
    task,
    workspace,
    // 决 3：默认放行（有限 auto-grant）。ADR-0012 起它是三档轴的中间一档。
    approval: parseApprovalMode(get("approval")),
    sandbox: parseSandboxArg(get("sandbox")),
    readScope: parseReadScope(argv),
    /**
     * 【定】默认开着。
     *
     * 评测报告的原话是「若外部评测器没有像本次这样主动捕获 stdout，轨迹会丢失」——
     * 默认关闭等于把「记不记录」这个决定推给每一个使用者，而忘记开的那次
     * 恰恰是最想回看的那次。要关就显式 --no-trace。
     */
    trace: argv.includes("--no-trace") ? undefined : (get("trace") ?? true),
    dbPath: resolveDbPath(workspace, get("db")),
    runId: resumeId ?? "",
    recoveryCheckpointId: get("recovery-checkpoint"),
    recoveryDecision: decision,
    recoveryNote: get("recovery-note"),
    endpoint,
    thinkingEffort: get("thinking-effort"),
    dwsConfig: get("dws-config"),
    skillsDir,
    memory,
    mcpConfig: get("mcp-config") ?? defaultMcpConfigPath(),
    cloudSandboxConfig: get("cloud-sandbox-config") ?? defaultCloudSandboxConfigPath(),
    budgets: parseBudgetFlags(argv),
    budgetDecision,
    computer: parseComputerFlags(get("computer"), get("computer-apps"), argv.includes("--computer-allow-browsers")),
  };
}

/**
 * 交互式审批。
 *
 * 与验收脚本注入的 scripted decider 是同一个接口 —— 这正是把它做成
 * 注入点而不是 Runtime 内建的理由（V05 §14.3）：
 * 验收脚本必须能无人值守跑完。
 */
export function interactiveApproval(
  /**
   * 【定】档位是**读函数**，不是构造期的值（ADR-0012）。
   *
   * 这一个字的差别就是「运行中能不能切档」的全部技术前提：decider 在
   * `compose()` 的那一刻被建出来、之后整个 Run 都用同一个闭包，
   * 传值进来就意味着档位在那一刻被钉死了。
   *
   * CLI 上「切档」的形态是审批提示里的 `a`（本次 Run 不再问）——
   * 终端没有按钮，但等在提示符前的那个人有一次表达机会，
   * 而那正好是他最想说「别再问了」的时刻。
   */
  approvalMode: () => ApprovalMode,
  /**
   * 本次运行的执行特权档位（ADR-0012）。
   *
   * 【定】审批面**必须**读它。这是 EXECUTE 唯一的人工授权面，而
   * 「只能写 workspace」在 UNRESTRICTED 下是假话 —— 在批准那一刻给出一句
   * 方向相反的保证，比不给保证更糟，且启动横幅补救不了（人看的是这一行）。
   */
  executionPrivilege: () => ExecutionPrivilege,
  workspaceRoot: string,
  signal: AbortSignal,
  /**
   * 【定】审批走**共用**的 stdin 通道，不再自建 readline。
   *
   * 阶段 3 加了运行期插话之后，两个各自 `createInterface` 的消费者会抢同一行
   * —— 恰好在等审批时敲了一句插话，那一行会被谁吃掉是不确定的。
   * 见 stdin-channel.ts 的文件头。
   */
  stdin: StdinChannel,
  /**
   * computer use 的审批描述（ADR-0013）：这一步要点哪个应用的哪个控件。
   * 晚绑定（decider 先于 compose 建出来），没开 computer use 时恒返回 undefined。
   */
  describeGui: (a: PreparedAction) => Promise<ComputerApprovalView | undefined>,
  /** 部署配置里与审批相关的那几项（ADR-0018 的 trustUploadsToPool）。 */
  autoGrantOpts: AutoGrantOptions = {},
  elevated = new Set<string>(),
): ApprovalDecider {
  // 默认档位由 autoGrantVerdict 决定。强制人工确认项不接受临时免打扰授权。
  /**
   * 「本次 Run 不再问」（ADR-0012）。
   *
   * ══════════════════════════════════════════════════════════════════════
   * 【定】它是**逐 Run** 的，不是全局的，也不落盘。
   *
   * 逐 Run：人是在看清了某一条具体命令之后说「这类事别再问了」的 ——
   * 把那句话扩大到下一个 Run 等于替他做了一个他没做过的决定。
   * 不落盘：与 `PendingHub` 的 waiter 表同一条理由（§18.6【定】
   * 「等待就是 await，进程死了所有等待一起死」）—— 一个跨进程存活的
   * 「不再问」会让下次启动时的闸门状态取决于上次的某句话，而盘上看不出来。
   *
   * 它在事实表上不是隐形的：被它放行的每一次都记 `decidedBy: "AUTO"`，
   * 与人亲手敲的 `y`（`HUMAN`）事后可区分。
   * ══════════════════════════════════════════════════════════════════════
   */

  /**
   * 【定】档位判定住在 Composition Root（`execution-policy.ts` 的 `autoGrantVerdict`），
   * 终端与 Web 两个入口**共用同一份**。
   *
   * 阶段 4 之前它是这里的一个闭包 —— 只有终端能用。Web 入口再抄一份的直接后果是
   * 两个入口的闸门档位迟早不一致，而那种不一致在绿灯下看不出来：两边都会问，
   * 只是问的东西不一样。理由与判定内容都搬到了 `autoGrantVerdict` 的注释里。
   */
  const autoGrant = (a: PreparedAction): AutoGrantVerdict => autoGrantVerdict(a, workspaceRoot, autoGrantOpts);

  /**
   * 停下来问一句。
   *
   * U-2 / R-2 的一半：等待接上 signal —— 在此之前 Ctrl+C 打不断审批等待，
   * 用户得再敲一次回车才轮得到取消生效。
   *
   * 【定】无 TTY 时按**拒绝**处置，不是按批准。没人应答不能当作默许
   * （与 ApprovalPolicySnapshot.approvalTimeoutMs 同一个口径）——
   * 那会让「写操作要人确认」这条闸门在无人值守时自动敞开，
   * 而无人值守恰恰是最不该敞开的场景。
   */
  const ask = async (a: PreparedAction, prefix: string): Promise<ApprovalDecision> => {
    const e = a.resolvedEffect;
    finishRendering();
    /**
     * ── PROCESS scope 必须把命令原文打出来（阶段 3.5）─────────────────────
     *
     * 【定】`scope.value` 对一条 shell 命令是**程序名集合**（`programs:zip,mkdir`），
     * 因为 §12.4 要求「不以自由文本作为授权边界」。这条规则是对的，
     * 但它有一个必须补上的代价：只打 `scope.value` 的话，人看到的是
     *
     *     是否允许 run_shell 执行 EXECUTE → programs:rm ？[y/N]
     *
     * —— 而 `rm -rf build` 与 `rm -rf /` 在这一行里长得**一模一样**。
     * 那不是审批，那是盲批：一个看起来有闸门、实际什么都没拦住的闸门，
     * 比没有闸门更糟，因为它还会让人以为自己确认过了。
     *
     * 按 `scope.kind` 判而不是按工具名判 —— 将来任何一个 PROCESS scope 的
     * 工具都自动获得同样的展示，而这里一行都不用改。
     */
    if (e.scope.kind === "PROCESS") {
      const input = a.normalizedInput as Record<string, unknown>;
      const cmd = typeof input["command"] === "string" ? input["command"] : "(读不到命令原文)";
      const desc = typeof input["description"] === "string" ? input["description"] : "";
      console.log(`\n  \x1b[33m即将执行的命令\x1b[0m${desc ? `（${forTerminal(desc)}）` : ""}：`);
      for (const l of forTerminal(cmd).split("\n")) console.log(`    \x1b[1m${l}\x1b[0m`);
      /**
       * 【定】这一行与 `run_shell` 的 description ①、Web 审批卡是**同一句话的三处**，
       * 必须一起改。分叉过两次，两次都记在这里：
       *
       *   ① description 承诺「系统临时目录」而实现只放行 per-call 的 $TMPDIR，
       *      模型照着写 /tmp 白花一轮（见 run-shell.ts 的说明）；
       *   ② ADR-0012 加了 UNRESTRICTED 档，我改了 description（加指针）、
       *      改了 Web 审批卡（按档位分支），**唯独漏了这一处** —— 于是
       *      `--sandbox off` 下终端会在授权那一刻打印一句方向相反的保证。
       *      二次评审 P1-4 抓到的，而**警告就写在这段注释里**。
       *
       * 【定】这里读的是 `executionPrivilege()`，也就是本进程 compose 的那一档。
       * 它与 RunSpec 冻结的那一份**必然相等**，保证来自 §18.3 第三维闸门
       * （换档 resume 会在产生任何 Run 事实之前被拒）。
       */
      if (executionPrivilege() === "UNRESTRICTED") {
        console.log(
          `  \x1b[31mUNRESTRICTED：命令可写工作区外、可联网，` +
            `直接作用在这台机器上\x1b[0m`,
        );
        console.log(`  仍然生效：读不到凭证文件（.env / .ssh / .aws）`);
      } else {
        console.log(`  沙箱：只能写 workspace 与本次调用的 $TMPDIR；${
          input["allow_network"] === true ? "\x1b[31m本次允许联网\x1b[0m" : "禁止联网"
        }`);
      }
      // 这条命令自称要交付什么（ADR-0010）。与 Web 审批卡同一份内容 ——
      // 人批准的不只是「跑这条命令」，还有「它自称要交付这个文件」。
      if (typeof input["artifact_path"] === "string" && input["artifact_path"] !== "") {
        const role = input["artifact_role"] === "INTERMEDIATE" ? "INTERMEDIATE" : "DELIVERABLE";
        console.log(`  声明的交付物：${forTerminal(String(input["artifact_path"]))}（${role}）`);
      }
    }

    /**
     * ── 外部 MCP 工具（ADR-0011）──────────────────────────────────────────
     *
     * 【定】它**必须**有自己的一支，不能并进上面的 PROCESS。
     *
     * PROCESS 那一支是 `run_shell` 专属的：它读 `input["command"]`，
     * 并打印「沙箱：只能写 workspace 与本次调用的 $TMPDIR」。
     * **MCP 工具没有任何沙箱** —— 复用那一支的后果是人在批准的那一刻
     * 看到一句方向相反的保证，而命令原文那栏是「(读不到命令原文)」。
     *
     * 展示内容与 `run_shell` 那段同构、理由也同源：
     * `browser_navigate(内网URL)` 与 `browser_click(删除按钮)` 在一行
     * `scope.value` 里长得一模一样 —— 那不是审批，那是盲批。
     * 而这里比 `run_shell` 更要紧：沙箱这道闸门不在，
     * **审批面是唯一还在的那道**。
     *
     * 【定】入参必须整份打出来。Atlas 不解析 MCP 的参数（那正是"换个 MCP
     * 只改配置"的代价），所以没有任何一个字段是"关键字段"可以单独挑出来 ——
     * 挑就意味着 Atlas 假装看懂了它，而那个假装迟早在某个服务器上错。
     */
    if (e.scope.kind === "EXTERNAL_TOOL") {
      const input = a.normalizedInput as Record<string, unknown>;
      console.log(`\n  \x1b[33m即将调用外部工具\x1b[0m：${forTerminal(e.scope.value)}`);
      const args = JSON.stringify(input, null, 2);
      for (const l of forTerminal(args).split("\n")) console.log(`    \x1b[1m${l}\x1b[0m`);
      console.log(
        `  \x1b[31m此工具由外部 MCP 服务器执行，不在沙箱内\x1b[0m —— ` +
          `Atlas 不解析它的参数，也不约束它能读写什么。`,
      );
    }

    /**
     * ── 本机屏幕上的一次点击 / 输入（ADR-0013）──────────────────────────────
     *
     * 【定】只打坐标的审批是盲批（「点保存」与「点删除」在坐标里长得一样），
     * 所以先查出那个点上是哪个应用、哪个窗口、哪个控件。与 Web 审批卡是同一份
     * 内容的两处（`describeForApproval` 唯一给出），必须一起改。
     *
     * 【定】必须说「不在沙箱内」：无论 `--sandbox` 是哪一档，GUI 动作都在别的
     * 应用进程里生效 —— 在审批那一刻沉默，等于默认它也被沙箱罩着。
     */
    if (e.scope.kind === "GUI") {
      const view = await describeGui(a).catch(() => undefined);
      console.log(`\n  \x1b[33m即将操作屏幕\x1b[0m：${forTerminal(view?.summary ?? e.scope.value)}`);
      for (const l of view?.details ?? []) console.log(`    ${forTerminal(l)}`);
      console.log(
        `  \x1b[31mGUI 动作直接作用在这台机器上，不在沙箱内\x1b[0m —— ` +
          `执行前还会复核目标窗口与画面，变了就不点。`,
      );
    }

    /**
     * ── REMOTE_SANDBOX：云沙箱（ADR-0016）─────────────────────────────────
     *
     * 【定】必须有自己的一支，不能并进 `PROCESS`。那一支是 `run_shell` 专属的，
     * 会打印「沙箱：只能写 workspace 与本次调用的 $TMPDIR」—— 对一台云上的
     * microVM 来说那是一句**方向相反**的保证（它没有 workspace，也没有那个 $TMPDIR）。
     * MCP 那批（EXTERNAL_TOOL）踩过同一个坑。
     *
     * 【定】人在这一刻最需要知道的是**哪些本地文件会离开本机** ——
     * 持久模式还须提示整卷可见、写入不随实例销毁而回滚。
     * 与 Web 审批卡是同一份内容的两处（`describeCloudShellForApproval` 唯一给出），
     * 必须一起改。
     */
    if (e.scope.kind === "REMOTE_SANDBOX") {
      const view = describeCloudShellForApproval(a);
      if (view) {
        console.log(`\n  \x1b[33m${forTerminal(view.summary)}\x1b[0m`);
        console.log(forTerminal(renderCloudShellApproval(view)));
        if (view.uploads.length > 0) {
          console.log(
            `  \x1b[31m这些文件会离开本机\x1b[0m，请核对上传清单。`,
          );
        }
      }
    }

    /**
     * 【定】`scope.value` 也要剥（二次评审 codex P2-5）。
     *
     * 上面的命令原文与描述早就走了 `forTerminal()`，而**真正等输入的这一行**
     * 一直在直接插原始 `e.scope.value` —— 而它同样含模型给的内容：
     * PROCESS scope 是切出来的程序名、FILE / DIRECTORY scope 是模型给的路径。
     * 一个 ANSI 清屏或双向覆盖序列可以把上面刚打印的、剥过的命令整段盖掉，
     * 于是「剥了三处、漏了最后一处」等于没剥 —— 人最后看到的就是这一行。
     *
     * Web 侧 `scopeValue` 从阶段 4 收口起就是剥过的；两个入口的安全语义
     * 必须一致，否则「CLI 更不安全」这件事没有任何地方会说出来。
     */
    if (e.humanApproval) {
      console.log(forTerminal(e.humanApproval.summary));
      for (const line of e.humanApproval.details) console.log("  " + forTerminal(line));
    }
    const line = await stdin.askLine(
      `${prefix}  是否允许 ${a.toolName} 执行 ${e.effectType} → ${forTerminal(e.scope.value)} ？` +
        (e.humanApproval ? `[y/N] ` : `[y/N/a=本次 Run 不再问] `),
      signal,
    );
    if (line === undefined) {
      /**
       * 【定】这一支记 `UNDECLARED`，**不是** `HUMAN`。
       *
       * 它有两种成因（等待被 Ctrl+C 打断、非交互环境无人应答），
       * 而两种的共同点恰恰是**没有任何人做过这个决定**。
       * 记 `HUMAN` 会让「没人在场」在事实表上长得像「有人按了否」——
       * 那正是 E-3 那条教训的形状（结算 USER_REJECTED，
       * 而全程没有任何人拒绝过任何东西），只是换到了 `decidedBy` 这一列。
       *
       * ⚠️ 我第一版就把它写成了 `HUMAN`，而同一批里 Web 那一侧写对了。
       * 二次复核抓到的 —— 一个新字段最容易错的地方是它的**缺省分支**。
       */
      return {
        approved: false,
        reason: stdin.isInteractive ? "等待被中断" : "非交互环境下无人应答，按拒绝处置",
        decidedBy: "UNDECLARED",
      };
    }
    const ans = line.toLowerCase();
    /**
     * 【定】`a` 与 `y` 必须是**两个**决定，不能把 `a` 实现成「批准 ＋ 顺手记一下」。
     *
     * 它们的 `decidedBy` 不同（这一次仍然是 HUMAN，之后那些是 AUTO），
     * 而这正是 ADR-0012 那条「事后可区分」的落点：人只看过这一条命令，
     * 后面那些他没看过。把两者记成同一种，等于宣称他逐条批准过全部。
     */
    if (!e.humanApproval && (ans === "a" || ans === "all")) {
      elevated.add(String(a.runId));
      console.log(
        `  \x1b[33m本次 Run 之后不再询问\x1b[0m（仅这个 Run，不落盘；` +
          `后续放行会记为 decidedBy=AUTO）`,
      );
      return { approved: true, reason: "用户批准并要求本次 Run 不再询问", decidedBy: "HUMAN" };
    }
    return ans === "y" || ans === "yes"
      ? { approved: true, decidedBy: "HUMAN" }
      : { approved: false, reason: "用户在终端拒绝", decidedBy: "HUMAN" };
  };

  return async (a: PreparedAction): Promise<ApprovalDecision> => {
    const e = a.resolvedEffect;
    /**
     * 【定】档位在**每一次调用时**重新读，不在闭包外读一次。
     * 少了这一行，`--approval` 之外的一切（界面开关、`a` 键）都不生效。
     */
    const mode = approvalMode();

    // 逐 Run 的「不再问」等价于对这个 Run 临时进入 AUTO 档。
    if (e.humanApproval) return ask(a, "\n");
    if (mode === "AUTO" || elevated.has(String(a.runId))) {
      const why = mode === "AUTO" ? "AUTO 档" : "本次 Run 已设为不再询问";
      // 【定】`scope.value` 含模型给的路径片段，**这里也要剥**（二次评审 P2-6）。
       // 人工审批那条路径早就剥了，而自动批准这两条一直是原样输出 ——
       // 一个带 ANSI / 双向 / 零宽字符的路径可以清屏、覆盖已打印内容，
       // 甚至把启动时那行红色的「没有任何闸门」盖掉。
      console.log(
        `  \x1b[33m(${why}) 自动批准\x1b[0m ${forTerminal(a.toolName)} → ${e.effectType} ${forTerminal(e.scope.value)}`,
      );
      return { approved: true, reason: why, decidedBy: "AUTO" };
    }

    if (mode === "CONFIRM") return ask(a, "\n");

    const grant = autoGrant(a);
    if (grant.ok) {
      // 同上（这一条在 ADR-0012 之前就没剥，一并补）。
      console.log(
        `  \x1b[2m(默认档位) 自动批准\x1b[0m ${forTerminal(a.toolName)} → ${e.effectType} ${forTerminal(e.scope.value)}`,
      );
      return { approved: true, reason: "默认档位自动放行", decidedBy: "AUTO_GRANT" };
    }
    finishRendering();
    console.log(`  \x1b[33m默认档位不覆盖这一步\x1b[0m：${grant.why}`);
    return ask(a, "");
  };
}

/** `--list-runs`：按最近的父任务展示各自的子任务，不需要模型或凭证。 */
async function listRuns(dbPath: string): Promise<void> {
  // 库还不存在时先把目录建出来 —— 第一次跑就 --list-runs 是个很自然的动作，
  // 而 SQLite 对着一个不存在的目录只会甩一句 "unable to open database file"。
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = openDb({ path: dbPath });
  const store = new SqliteRunStore(db);
  const preview = (text: string) => {
    const task = forTerminal(text).replace(/\s+/gu, " ").trim();
    return task.length > 40 ? task.slice(0, 40).replace(/[\uD800-\uDBFF]$/, "") + "…" : task;
  };
  try {
    const rows = await store.list(50);
    if (rows.length === 0) {
      console.log(`（库里还没有 Run）\n库：${dbPath}`);
      return;
    }
    console.log(`库：${dbPath}\n`);
    console.log(
      ["RunId".padEnd(22), "状态".padEnd(20), "更新时间".padEnd(20), "任务"].join(" "),
    );
    console.log("─".repeat(100));
    for (const r of rows) {
      console.log(
        [
          String(r.runId).padEnd(22),
          r.status.padEnd(20),
          new Date(r.updatedAt).toLocaleString().padEnd(20),
          (r.agentSpecId === GOAL_AGENT ? "[目标] " : "") + preview(r.task),
        ].join(" "),
      );
      for (const child of await store.children(r.runId)) {
        const state = child.status === "PAUSED" ? "PAUSED（等待父任务接续）" : child.status;
        console.log(`  ↳ 子 Agent ${child.runId}  ${state}  ${preview(child.task)}`);
      }
    }
    console.log(
      `\n可恢复的状态：PAUSED / CANCELLED / RECOVERY_REQUIRED / BUDGET_REQUIRED / RUNNING（上次崩了）。` +
        `\n  npm run dev -- --resume <RunId>（请使用父任务编号）`,
    );
  } finally {
    db.close();
  }
}

// 只保留原入口与恢复可用的显式参数。路径按 POSIX shell 的单引号规则转义。
// 终端无法忠实呈现控制字符时不提供可复制命令，删字符会让命令指向别的文件。
function recoveryCommand(argv: string[], runId: string): string | undefined {
  const parts = ["npm", "run", argv.includes("--meeting") ? "meeting" : "dev", "--"];
  for (const name of ["workspace", "db", ...RUN_VALUE_FLAGS, "trace"]) {
    const value = argValue(argv, name);
    if (value !== undefined) parts.push("--" + name, value);
  }
  for (const flag of ["--computer-allow-browsers", "--no-trace", ...MEMORY_SWITCHES.map((name) => "--" + name)]) {
    if (argv.includes(flag)) parts.push(flag);
  }
  parts.push("--resume", runId);
  if (parts.some((s) => /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s))) return undefined;
  return parts.map((s) => /^[a-zA-Z0-9_./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'").join(" ");
}

function resumeOptions({ budgetDecision, recoveryCheckpointId, recoveryDecision, recoveryNote }: Args): ResumeOptions {
  return { budgetDecision, recoveryCheckpointId, recoveryDecision, recoveryNote };
}

function showRecovery(
  args: Args, argv: string[], runId: string, checkpointId: string, items: RecoveryItem[],
): void {
  console.log("需要人工核实的检查点 " + forTerminal(checkpointId));
  for (const item of items) {
    const label = [item.what, item.sideEffectState, item.toolCallId, item.actionId, item.jobId].filter(Boolean).join(" · ");
    console.log("  - " + forTerminal(label));
  }
  const command = recoveryCommand(argv, runId);
  if (args.dbPath === ":memory:") {
    console.log("本次使用内存库，退出后无法续跑。请直接核对外部状态，勿重复提交。");
  } else if (!command || !/^[A-Za-z0-9_.-]+$/.test(checkpointId)) {
    console.log("参数无法安全显示。请在原入口使用 --resume、--recovery-checkpoint 和 --recovery-decision。");
  } else {
    const base = command + " --recovery-checkpoint " + checkpointId;
    console.log("人工核实后可以继续执行，也可停止并保留未确认项。说明仅保存在本地历史和 Trace 中。");
    console.log(`  ${base} --recovery-decision CONTINUE --recovery-note "..."`);
    console.log("  " + base + " --recovery-decision ABORT");
  }
}

// 在启动旧工具前读出用户需要核实的那一批，不能替一条只带决策的命令自动补最新 ID。
// 提示与授权可能跨进程，真正消费检查点时 Runtime 还会校验状态、ID 和日志序号。
async function prepareResume(
  args: Args, argv: string[], stdin: StdinChannel, signal: AbortSignal,
): Promise<RunSpec | undefined> {
  const runId = asId<RunId>(args.runId);
  const missing = "找不到 Run " + runId + "。用 --list-runs 看看库里有什么。";
  if (!existsSync(args.dbPath)) throw new Error(missing);
  const db = openDb({ path: args.dbPath });
  try {
    const runs = new SqliteRunStore(db);
    const frozen = await runs.getRunSpec(runId);
    const status = await runs.getStatus(runId);
    if (!frozen || !status) throw new Error(missing);
    if (frozen.origin.kind === "SUBAGENT") {
      throw new Error(`子 Agent 由父任务管理，请使用 --resume ${frozen.origin.parentRunId}。`);
    }
    assertResumeWorkspaceMatches(frozen.workspace, args.workspace);
    assertResumeExecutionPrivilegeMatches(executionPrivilegeOf(frozen.agentSpec), args.sandbox);
    assertReadScopeMatches(frozen.agentSpec.readScope, args.readScope);
    const entries = await new SqliteTranscriptStore(db).readForInspection(runId);
    const facts = readRunFacts(entries);
    if (!facts) throw new Error("缺少初始运行事实，无法安全恢复。");
    console.log(`resume   : ${runId}（上次状态 ${status}，已跑 ${facts.turnCount} 轮）`);
    if (frozen.input.goal) console.log("恢复目标 · " + forTerminal(frozen.input.task));
    for (const item of readRecoveryDecisions(entries)) {
      console.log("核实记录 · " + forTerminal([new Date(item.at).toLocaleString(), item.recoveryCheckpointId,
        item.decision, item.items.map((i) => i.what).join("、"), item.note].filter(Boolean).join(" · ")));
    }
    const budget = budgetSnapshot(readBudgetState(frozen, entries), facts, Date.now());
    console.log("budget   : " + budget.policy.mode + " · 启动时冻结的预算及已批准的增量（第 " +
      budget.revision + " 次调整）" +
      budget.axes.map((a) => a.axis + " " + a.used + "/" + (a.limit ?? "不限")).join("，"));
    if (!args.recoveryDecision && !args.budgetDecision) {
      if (status === "RECOVERY_REQUIRED") {
        if (!facts.recoveryCheckpointId || !facts.recoveryItems.length) throw new Error("缺少核实检查点或待核实项。");
        showRecovery(args, argv, runId, facts.recoveryCheckpointId, facts.recoveryItems);
        return;
      }
      if (status === "BUDGET_REQUIRED") {
        if (!budget.checkpoint) throw new Error("缺少预算检查点。");
        args.budgetDecision = await requestBudget(budget, recoveryCommand(argv, runId), stdin, signal);
        if (!args.budgetDecision) return;
      }
    }
    // 更换日常默认模型不应改变恢复目标。显式指定端点仍由 Runtime 检查冻结身份。
    const original = endpointChoices.find((name) =>
      ENDPOINT_SELECTIONS[name].endpointId === frozen.agentSpec.model.endpointId);
    if (original && !argv.includes("--endpoint")) args.endpoint = original;
    return frozen;
  } finally {
    db.close();
  }
}

async function finishSegment(
  args: Args, argv: string[], runId: string, { terminal, outcome }: StartResult,
  entries: TranscriptEntry[], fileSink?: FileTraceSink, goal?: RunSnapshot["goal"],
): Promise<void> {
  finishRendering();
  console.log(`\n${"─".repeat(60)}`);
  console.log(`RunId   : ${runId}`);
  console.log(`Terminal: ${terminal.reason}`);
  // 等待预算、外部核实或暂停目标时尚未结算。
  console.log(`Outcome : ${outcome?.kind ?? "（未结算：Run 停在非终态）"}`);
  if (goal) renderGoal(goal);
  if (terminal.reason === "PAUSED") {
    const command = recoveryCommand(argv, runId);
    console.log(args.dbPath === ":memory:" ? "本次使用内存库，退出后无法续跑。" :
      command ? "处理阻塞后可恢复原任务 · " + command : "请在原入口使用 --resume " + forTerminal(runId));
  }
  // R-7：kind 只说了「算不算成功」，summary 才说了「究竟发生了什么」。
  // 少了这一行，模型明确拒绝任务的那种 Run，用户看到的只有一个 SUCCESS。
  if (outcome?.summary) {
    console.log(`Summary : ${forTerminal(outcome.summary)}`);
  }
  const pendingUsage = readLastBudget(entries)?.unconfirmedModelCalls;
  if (pendingUsage) console.log(`有 ${pendingUsage} 次模型请求用量未确认，已计入调用次数。`);
  if (outcome?.compensated?.length) console.log(`已核验补做 ${outcome.compensated.length} 项，原未启动记录仍保留。`);
  if (terminal.reason === "RECOVERY_REQUIRED") {
    showRecovery(args, argv, runId, terminal.recoveryCheckpointId, terminal.recoveryItems);
  }
  if (outcome && outcome.incompleteItems.length > 0) {
    console.log("未完成项：");
    for (const i of outcome.incompleteItems) console.log("  - " + forTerminal(i.what) + "：" + forTerminal(i.why));
  }
  if (outcome && outcome.recoveryItems.length > 0) {
    console.log("状态未知项（需人工确认）：");
    for (const i of outcome.recoveryItems) console.log(`  - ${forTerminal(i.what)}（${i.sideEffectState}）`);
  }

  console.log(`transcript: ${entries.length} 条`);

  /**
   * footer 把「跑完之后的事实」补进 artifact：终止原因、outcome、以及从
   * transcript 的 RUN_META 读回的预算使用。
   *
   * 为什么预算要从 transcript 读而不是从事件流里凑：事件流里的 usage 是逐次的，
   * 累计量的权威副本在 RUN_META 里（A-7 之后就是这样）。凑出来的数和权威副本
   * 万一对不上，事后没人分得清哪个是对的。
   */
  if (fileSink) {
    fileSink.finish({
      terminal,
      outcome: outcome ?? null,
      transcriptEntries: entries.length,
      /**
       * transcript 条目占用的序号（D-2 的可核对形态）。
       *
       * 事件不落 transcript，所以事件流里会有空洞；把 transcript 这一侧的号
       * 也写进 artifact，便于对齐。强杀后未用的流式预留号会被跳过。
       */
      transcriptSequences: entries.map((e) => e.sequence),
      budgetUsage: readLastBudget(entries),
      finishedAt: new Date().toISOString(),
    });
    if (!fileSink.warning) console.log(`trace     : ${fileSink.filePath}`);
    const traceId = await fileSink.published;
    if (traceId) console.log("Langfuse  " + traceId);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);

  if (args.mode === "list") {
    await listRuns(args.dbPath);
    return;
  }

  const preferencesFile = process.env.WORKAGENT_PREFERENCES_FILE ?? resolve(REPO_ROOT, DEFAULT_STATE_DIR, "workspaces.json");
  const newBudget = args.mode === "start" ? executionPlan(
    readExecutionPreferences(preferencesFile), args.budgets, parseBudgetOptions((key) => argValue(argv, key)),
  ).select() : undefined;
  const elevated = new Set<string>();
  mkdirSync(args.workspace, { recursive: true });
  console.log(`workspace: ${args.workspace}`);
  console.log(`db       : ${args.dbPath}`);
  /**
   * 【定】把当前的审批档位**打出来**。
   *
   * 决 3 把默认行为从「逐次问」改成了「workspace 内的可逆写自动放行」——
   * 这是一次对用户可见的行为变更，而没打印的行为变更等于没通知。
   */
  /**
   * 【定】两条轴一行打出来，内容由 `describeModes()` 唯一给出。
   *
   * 这里此前是一段三分支的字面量 —— 它是 `autoGrantVerdict` 的第二事实来源，
   * 档位改了它会悄悄漂移（S4-6 在 Web 侧记的是同一个形态）。
   */
  console.log(`modes    : ${describeModes(args.approval, args.sandbox, args.readScope)}`);
  /**
   * 【定】UNRESTRICTED 必须响一声，AUTO ＋ UNRESTRICTED 要说出「没有任何闸门」。
   * 一次对用户可见的边界让渡而不打印，等于没通知（决 3 那次改默认档位
   * 就是因为这条才补的打印）。
   */
  const warn = fullAccessWarning(args.approval, args.sandbox);
  if (warn) console.log(`\x1b[31m⚠️  ${warn}\x1b[0m`);

  let computerDriver: HelperDriver | undefined;
  // Ctrl+C 的传播源。审批等待也挂在它上面（U-2）。
  const sigint = new AbortController();

  /**
   * S1：运行期插话的入口。
   *
   * 主循环第 ⓪ 步的排空逻辑（`run-loop.ts`）与 `runtime.interject()`
   * （`facade/index.ts`）从阶段 1 就都在，**缺的一直只是调用点** ——
   * 也就是说这条能力写完之后从来没有被任何人触发过。
   * 这与 P1-1（官方入口不能选端点）是同一个形状：装配完成 ≠ 可达。
   */
  let currentRunId = "";
  /**
   * 晚绑定：`compose()` 需要 approvalDecider，而 decider 需要 stdin 通道，
   * 而通道的插话回调需要 runtime —— 三者成环。用一个可变引用打破它，
   * 而不是把通道拆成两半（拆开就又回到「两个 readline 抢一行」）。
   */
  let interjectInto: ((runId: string, text: string) => string | undefined) | undefined;
  const stdin = new StdinChannel({
    onInterject: (text) => {
      if (!currentRunId || !interjectInto) {
        console.log(`  \x1b[33m还没有正在跑的 Run，这句话没有去处\x1b[0m：${text}`);
        return;
      }
      if (isGoalCommand(text)) {
        if (/^\/goal(?:\s+status)?$/iu.test(text) && active) {
          // 查询只读当前 Run。这里不能走插话，插话会使已提交的验收申请过期。
          void active.runtime.inspect(asId<RunId>(currentRunId)).then((snapshot) => {
            if (snapshot?.goal) renderGoal(snapshot.goal);
            else console.log("  当前任务没有设置目标。");
          }).catch(() => console.log("  无法读取当前目标状态。"));
        } else {
          console.log("  运行中可用 /goal 查看目标。请用 Ctrl+C 停止，--resume 恢复，--goal 设置新任务。");
        }
        return;
      }
      if (!interjectInto(currentRunId, text)) {
        console.log("  当前执行段不接收插话，这条消息未排队。");
        return;
      }
      console.log(`  \x1b[36m已排队插话\x1b[0m（下一轮编帧时进入上下文）：${text}`);
    },
  });

  // 第一个事件发生前已绑定本次创建或恢复的规格。预算追加开启的新执行段共用它。
  let traceSpec: RunSpec | undefined;
  const traceTarget = args.trace;
  const newSink = (childSpec?: RunSpec) => traceTarget
    ? new FileTraceSink(
        // N-1：文件名按 runId 定，resume 往同一个文件续写下一段。
        // 显式 --trace 时听用户的，那是「我要这一段单独存一份」的意思。
        (runId) =>
          traceTarget === true || childSpec
            ? resolve(workspaceStorage(args.workspace).traceDir, `${runId}.jsonl`)
            : resolve(traceTarget),
        () => {
          const spec = childSpec ?? traceSpec;
          if (!spec) throw new Error("Trace 首次事件缺少本次 Run 的执行规格。");
          return {
            ...gitProvenance(),
            nodeVersion: process.version,
            entry: "cli",
            ...traceRunFields(spec),
            workspaceRoot: args.workspace,
            startedAt: new Date().toISOString(),
          };
        },
        (warning) => { finishRendering(); console.warn(warning); },
      )
    : undefined;
  // 互动追加会在同一进程创建新执行段。每段独立写 header / footer。
  let fileSink = newSink();
  const trace: TraceSinkPort = fileSink ? { emit: (event) => fileSink!.emit(event) } : new NullTraceSink();

  let mcp: Awaited<ReturnType<typeof connectMcpServers>> | undefined;
  /**
   * ⚠️ CLI 入口：MCP 进程随这条命令一起结束。浏览器关掉、登录态没了，
   * 下一个 Run 要重新登录。要跨 Run 保留请用 `npm run ui`。
   */
  /**
   * ══════════════════════════════════════════════════════════════════════
   * 【定】正常出口必须 `await mcp.close()`，`exit` 钩子只是**兜底**。
   *
   * Node 的 `exit` 监听器**不能等 Promise** —— 而 `Protocol.close()` →
   * `transport.close()` 里可能要 stdin end、等一会、SIGTERM、再 SIGKILL。
   * 也就是说「回调开始执行」不等于「子进程收掉了」。
   *
   * 它实践中大概率没事，靠的是 SDK 的 `close()` **同步前缀**会先
   * `stdin.end()`，多数 MCP 服务器收到 EOF 会自己退。
   * ⚠️ 那是一个实现细节：SDK 若哪天把 `stdin.end()` 挪到某个 await 之后，
   * 这条兜底立即失效，而症状是「后台悄悄多出一个浏览器进程」——
   * 没有任何东西会报错。所以真正的保证在 `shutdownMcp()` 那一侧。
   * ══════════════════════════════════════════════════════════════════════
   */
  let guiDescribe: ((a: PreparedAction) => Promise<ComputerApprovalView | undefined>) | undefined;
  process.once("exit", () => void computerDriver?.close());

  let mcpClosed = false;
  const shutdownMcp = async (): Promise<void> => {
    if (mcpClosed) return;
    mcpClosed = true;
    await mcp?.close();
  };
  process.once("exit", () => void (mcpClosed || mcp?.close()));

  let active: ReturnType<typeof compose> | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    if (sigint.signal.aborted) process.exit(signal === "SIGINT" ? 130 : 143);
    console.log("\n收到 " + signal + "，正在取消。再次中断将立即退出。");
    sigint.abort(signal);
    if (currentRunId) active?.runtime.cancel(asId<RunId>(currentRunId), signal);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  let failed = false;
  try {
    if (args.mode === "resume") {
      const prepared = await prepareResume(args, argv, stdin, sigint.signal);
      if (!prepared || sigint.signal.aborted) return;
      traceSpec = prepared;
      if (isLocalStop(args)) {
        // 一次性执行本地收尾，旧 DWS、MCP、桌面助手和模型都无需启动。
        const db = openDb({ path: args.dbPath });
        try {
          const id = asId<RunId>(args.runId);
          const transcript = new SqliteTranscriptStore(db);
          const gen = stopPausedRun({
            workspaceRoot: args.workspace, currentExecutionPrivilege: args.sandbox,
            currentReadScope: args.readScope,
            ports: {
              runs: new SqliteRunStore(db), transcript, trace, clock: Date,
              artifacts: new SqliteArtifactStore(db), deliveryCheck: diskDeliveryCheck(args.workspace),
            },
          }, id, { ...resumeOptions(args), signal: sigint.signal });
          let step = await gen.next();
          while (!step.done) {
            renderEvent(step.value);
            step = await gen.next();
          }
          await finishSegment(args, argv, id, step.value, await transcript.readAll(id), fileSink);
        } finally {
          db.close();
        }
        return;
      }
    }
    // 构建失败同样走 finally，释放交互通道。
    if (args.computer.level !== "off") {
      const built = ensureHelperBuilt({
        stateDir: resolve(REPO_ROOT, DEFAULT_STATE_DIR),
        log: (l) => console.log(l),
      });
      computerDriver = new HelperDriver({ appPath: built.appPath });
      console.log(
        `computer : ${args.computer.level === "control" ? "可截图、可操作" : "只能截图"}` +
          `（白名单 ${describeAllowlist(args.computer)}；GUI 动作不在沙箱内）`,
      );
      if (args.computer.allowBrowsers) {
        // 一次对用户可见的边界让渡而不打印，等于没通知（与「完全权限」那行红字同一条）。
        console.log("\x1b[31m⚠️  浏览器已放开给 GUI 操作（--computer-allow-browsers）：页面、标签页标题会进截图发往模型端点，登录态在模型可点范围内。\x1b[0m");
      }
    }
    // DWS 预检、MCP 连接与云配置失败也要释放 readline，否则真终端上已打印错误却不会退出。
    /**
     * 【定】MCP 在 `compose()` **之前**连好，连不上就抛（ADR-0011）。
     *
     * 工具面要冻结进 `RunSpec`，所以 `tools/list` 必须先跑完；
     * 而"连不上就抛"放在这里，是因为**这是最便宜的发现时机** ——
     * 降级成"少几个工具"的失败形态特别难查：同一句任务昨天能开浏览器
     * 今天不能，而 Run 照常跑到底，最后告诉你"我访问不了那个页面"。
     */
    const skillsCatalog = args.skillsDir ? await prepareSkills(args.skillsDir) : undefined;
    const dws = await prepareDwsTools(args.dwsConfig);
    if (args.meeting && !dws?.snapshots.some((t) => t.definition.name === "dws_todo_create_self")) {
      throw new Error("会后跟进需要 read-write 模式的 --dws-config，创建时逐笔人工确认。");
    }
    mcp = args.meeting ? undefined : await connectMcpServers({
      configPath: args.mcpConfig,
      workspaceRoot: args.workspace,
    });
    /**
     * 云沙箱（ADR-0016）。文件不存在 = 这台机器没接池子，`cloud_shell` 就不装；
     * 文件存在但内容不对 = 启动失败（`loadCloudSandboxConfig` 抛）。
     *
     * ⚠️ 这里**只读配置、不探连通性**。连不上要等到第一次调用才会报
     * `TOOL_CLOUD_POOL_ERROR` —— 代价如实记：它比「启动就失败」晚，
     * 但探一次活要么拖慢每条命令的启动，要么在池子刚好重启时误判。
     */
    const cloudSandboxConfig = args.meeting ? undefined : loadCloudSandboxConfig(args.cloudSandboxConfig);
    if (sigint.signal.aborted) return;
    const composed = compose({
      mcp, dws, skillsCatalog,
      memory: args.memory,
      meeting: args.meeting,
      workspaceRoot: args.workspace,
      approvalDecider: interactiveApproval(
        () => args.approval,
        () => args.sandbox,
        args.workspace,
        sigint.signal,
        stdin,
        async (a) => guiDescribe?.(a),
        // ADR-0018：与 Web 入口读同一个字段（run-host.ts），两个入口的放行档位才一致
        { cloudUploadsTrusted: cloudSandboxConfig?.trustUploadsToPool === true },
        elevated,
      ),
      ...(computerDriver ? { computer: { config: args.computer, driver: computerDriver } } : {}),
      ...(cloudSandboxConfig ? { cloudSandbox: { config: cloudSandboxConfig } } : {}),
      // ADR-0012：第二条轴。冻结进 RunSpec 的就是这个值。
      executionPrivilege: args.sandbox,
      readScope: args.readScope,
      trace,
      subagentExcludedPaths: typeof traceTarget === "string" ? [resolve(traceTarget)] : [],
      // 显式 --trace 只指定父文件。并发子任务仍各写自己的默认路径，--no-trace 同时关闭两者。
      childTrace: traceTarget ? (spec) => {
        const sink = newSink(spec)!;
        return {
          trace: sink,
          close: (result) => sink.finish({
            terminal: result?.terminal ?? null,
            outcome: result?.outcome ?? null,
            finishedAt: new Date().toISOString(),
          }),
        };
      } : undefined,
      dbPath: args.dbPath,
      endpoint: args.endpoint,
      // `--max-turns` 等八条轴。非法值在 compose 里就抛（服务/命令起不来），
      // 不留到起 Run 那一刻 —— 见 ComposeOptions.budgetOverrides。
      budgetOverrides: args.budgets,
      // S10：接管通道是 stdin 三方复用里的第三方（语义在 S1 定死）。
      /**
       * ── 【定】AUTO 档下两条通道的处置**相反**，这是 ADR-0008 的直接后果 ─────
       *
       *   ask_user        「你来定」→ 没人回答**不是失败**，模型自己定。
       *                    AUTO 档下立刻返回 NO_ANSWER，不停下来。
       *   request_handoff 「你去做」→ 没人接管**就是失败**，那件事真的没做。
       *                    AUTO 档下**照样等人** —— 自动化的是"要不要问你"，
       *                    不是"要不要有人去做那件事"。
       *
       * 把它们做成同一种处置，正是 ADR-0008 那张对照表存在的理由。
       * 具体到用户场景：AUTO 档跑浏览器任务时模型请你去登录一下，
       * 那一停是有价值的 —— 人就在浏览器前面，而 Atlas 登不了那个录。
       */
      handoff: terminalHandoff(stdin, sigint.signal),
      question: terminalQuestion(stdin, sigint.signal, () => args.approval),
    });
    // 晚绑定（见 `interactiveApproval` 的 describeGui 参数）。
    active = composed;
    guiDescribe = composed.computer
      ? (a: PreparedAction) => composed.computer!.describeForApproval(a)
      : undefined;
    interjectInto = (runId, text) => composed.runtime.interject(asId<RunId>(runId), text);

    /**
     * S1：把**解析后**的端点如实打出来。
     *
     * 【定】只打 baseUrl 的 host、声明 id 与模型 id，**绝不打印 key**。
     * 打 host 而不是完整 URL 是刻意的：路径里有时带部署标识，而这一行会被
     * 贴进 issue 和评测报告。
     *
     * 为什么必须打：U-6 的教训是「闸门排在另一个闸门后面等于没有闸门」——
     * 而更早一层的问题是**当时根本看不出实际连的是哪个端点**。
     */
    console.log(`endpoint : ${args.endpoint}（${hostOf(composed.endpointBaseUrl)}）`);
    console.log(`profile  : ${composed.profile.id}`);
    console.log(`model    : ${composed.profile.modelId}`);
    if (composed.skillSnapshots.length) {
      console.log("skills   : " + composed.skillSnapshots.map((s) => skillCommand(s.name)).join(" "));
    }
    if (!stdin.isInteractive) {
      console.log(`stdin    : 非交互环境，插话与审批应答不可用（审批按拒绝处置）`);
    } else {
      console.log(`stdin    : 运行期直接敲一句话回车 = 插话；审批时回车 = 应答`);
    }

    if (newBudget) {
      const { budgets, budgetPolicy } = newBudget;
      console.log("budget   : " + budgetPolicy.mode + " · " + budgetPolicy.onExhausted + " · " +
        readBudgetLimits(budgets, budgetPolicy).map((a) => a.field + " " + (a.limit ?? "不限")).join("，"));
      if (budgetPolicy.mode === "UNLIMITED") console.log("长任务不限制累计用量，模型调用可能持续产生费用。");
    }

    for (const n of composed.notices) {
      console.log(`⚠️  ${n.text}`);
      // 终端**照旧全打**。折叠是界面的处置 —— 顶栏只有几行高，而 scrollback 没有上限。
      if (n.detail) console.log(`  ${n.detail}`);
      console.log();
    }

    let runId = args.runId;
    currentRunId = runId;
    let gen: AsyncGenerator<RunEvent, StartResult>;

    if (args.mode === "resume") {
      if (!traceSpec) throw new Error("恢复执行前缺少原 Run 的执行规格。");
      gen = composed.runtime.resume(asId<RunId>(runId), { ...resumeOptions(args), signal: sigint.signal });
    } else {
      console.log();
      const spec = composed.makeRunSpec(args.task, { applicationBudget: newBudget, thinkingEffort: args.thinkingEffort });
      if (spec.input.goal) console.log("目标模式 · 收尾前核验，沿用本次预算。" +
        (stdin.isInteractive ? "自由输入时键入 /goal 查看进度。" : ""));
      if (spec.agentSpec.model.parameters.thinkingEffort) console.log("思考档位 " + spec.agentSpec.model.parameters.thinkingEffort);
      traceSpec = spec;
      gen = composed.runtime.start(spec);
    }

    if (sigint.signal.aborted) return;
    while (true) {
      let r = await gen.next();
      while (!r.done) {
        const e: RunEvent = r.value;
        if (!runId) {
          runId = String(e.runId);
          // 插话要知道往哪个 Run 排队。start() 的 runId 是第一个事件才带出来的。
          currentRunId = runId;
        }
        if (sigint.signal.aborted) composed.runtime.cancel(asId<RunId>(runId), sigint.signal.reason);
        renderEvent(e);
        r = await gen.next();
      }
      const id = asId<RunId>(runId);
      const entries = await composed.ports.transcript.readAll(id);
      const snapshot = traceSpec.input.goal || r.value.terminal.reason === "BUDGET_REQUIRED"
        ? await composed.runtime.inspect(id, entries) : undefined;
      await finishSegment(args, argv, runId, r.value, entries, fileSink, snapshot?.goal);
      if (r.value.terminal.reason !== "BUDGET_REQUIRED") break;
      elevated.delete(runId);
      if (!snapshot?.budget.checkpoint) break;
      const decision = await requestBudget(snapshot.budget,
        args.dbPath === ":memory:" ? undefined : recoveryCommand(argv, runId), stdin, sigint.signal);
      if (!decision) break;
      fileSink = newSink();
      gen = composed.runtime.resume(asId<RunId>(runId), { budgetDecision: decision, signal: sigint.signal });
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // 每项独立清理。异常段落下不含异常正文的页脚，不能把收尾失败误报成原始错误。
    try {
      const cleanup = await Promise.allSettled([
        Promise.resolve().then(() => stdin.close()),
        Promise.resolve().then(() => active?.db.close()),
        shutdownMcp(),
        Promise.resolve().then(() => computerDriver?.close()),
        Promise.resolve().then(() => {
          if (!failed || !fileSink) return;
          fileSink.finish({ terminal: null, outcome: null, interrupted: true, finishedAt: new Date().toISOString() });
          return fileSink.published;
        }),
      ]);
      const error = cleanup.find((item) => item.status === "rejected");
      if (error && !failed) throw error.reason;
      if (error) console.warn("执行异常后部分资源未能正常关闭。");
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
}

/**
 * 终端上的人工接管通道（阶段 3 S10，§20）。
 *
 * 它是 stdin 三方复用里的第三方 —— 语义在 S1 就定死了：
 * `WAITING_FOR_INTERACTION` 状态下的回车 = 接管完成信号。
 *
 * 【定】无 TTY 时返回 undefined，**不得当成「做完了」**。
 * 非交互环境里没有人可以去操作外部世界；假装有人做过，
 * 会让模型在一个它以为已完成、实际没发生的前提上继续往下走 ——
 * 那正是 §20.3「完成信号不等于任务成功」要防的事情的更坏版本。
 */
function terminalHandoff(stdin: StdinChannel, signal: AbortSignal): HandoffChannel {
  return {
    async await(request) {
      finishRendering();
      console.log(`\n${"─".repeat(60)}`);
      console.log(`\x1b[33m需要你接手一步\x1b[0m`);
      console.log(`\n要做什么：\n  ${forTerminal(request.instructions).split("\n").join("\n  ")}`);
      console.log(`\n做完之后应该能看到：\n  ${forTerminal(request.expectedCompletion).split("\n").join("\n  ")}`);
      console.log(
        `\n\x1b[2m（完成后回车继续；也可以先写一句说明再回车。` +
          `系统会重新去核实，不会只凭你说完成就往下走。）\x1b[0m`,
      );
      console.log("─".repeat(60));

      const line = await stdin.askLine("  完成后回车 > ", signal);
      if (line === undefined) {
        console.log(
          stdin.isInteractive
            ? "  \x1b[33m等待被中断\x1b[0m"
            : "  \x1b[33m非交互环境，没有人能接管这一步\x1b[0m",
        );
        return undefined;
      }
      return line.length > 0 ? { note: line } : {};
    },
  };
}

/**
 * `ask_user` 的终端实现（阶段 3.5）。
 *
 * 与 terminalHandoff 共用同一个 StdinChannel，由当前的等待者接收下一行。
 * 见 stdin-channel.ts 的文件头：各建各的会让同一行被两个消费者抢，
 * 而那类 bug 只在「恰好在等回答时敲了一句插话」时出现，最难复现。
 *
 * ── 【定】没人回答时返回 undefined，由工具处置成 NO_ANSWER ─────────────
 *
 * 这里不打印「失败」字样：没有人可问不是错误，是一个正常的降级路径
 * （阶段 3.5 决 3）。措辞跟着语义走，否则读日志的人会以为出了问题。
 */
function terminalQuestion(
  stdin: StdinChannel,
  signal: AbortSignal,
  approvalMode: () => ApprovalMode,
): QuestionChannel {
  return {
    async ask(request) {
      /**
       * ── ADR-0012：AUTO 档下不问，直接 NO_ANSWER ──────────────────────────
       *
       * 【定】这**不是**「顺手把提问也自动化了」，它是 `ask_user` 本来就有的
       * 一条正常降级路径（阶段 3.5 决 3）：没人回答不是失败，模型自己定。
       * AUTO 档的语义就是「现在没有人愿意被问」，与非交互环境同构。
       *
       * 【定】仍然要打印出来。它对模型是无声的降级，但对人不能是 ——
       * 「模型在这里犹豫过、而没有人回答」是复盘时最该看见的一类事实，
       * 而 AUTO 档下这条事实除了这一行之外没有任何地方会说。
       */
      if (approvalMode() === "AUTO") {
        finishRendering();
        console.log(
          `\n  \x1b[33m(AUTO 档) 模型问了一道选择题，没有停下来等你\x1b[0m：` +
            `${forTerminal(request.question).split("\n")[0]}`,
        );
        console.log(`  \x1b[2m它会自己定。要参与这类决定请用 --approval default 或 confirm。\x1b[0m`);
        return undefined;
      }
      finishRendering();
      console.log(`\n${"─".repeat(60)}`);
      console.log(`\x1b[36m需要你定一下\x1b[0m`);
      console.log(`\n${forTerminal(request.question).split("\n").join("\n  ")}`);
      console.log();
      request.options.forEach((o, i) => console.log(`  \x1b[1m${i + 1}\x1b[0m) ${forTerminal(o)}`));
      console.log(
        `\n\x1b[2m（敲序号回车；也可以直接写别的答案。` +
          `直接回车 = 让它自己定。）\x1b[0m`,
      );
      console.log("─".repeat(60));

      const line = await stdin.askLine(`  选哪个（1-${request.options.length}）> `, signal);
      if (line === undefined || line.length === 0) {
        console.log(
          stdin.isInteractive
            ? "  \x1b[2m没有选择，交给它自己定\x1b[0m"
            : "  \x1b[2m非交互环境，交给它自己定\x1b[0m",
        );
        return undefined;
      }
      /**
       * 序号 → 选项原文。**越界或非数字一律当自由文本**，不报错。
       *
       * 【定】不因为「输入不合法」再问一遍：用户想写一个不在列表里的
       * 答案是完全正当的（选项是模型给的，它未必想全了）。
       * 把自由输入当错误，等于让工具的选项列表变成一道封闭题。
       */
      const n = Number(line);
      const byIndex =
        Number.isInteger(n) && n >= 1 && n <= request.options.length
          ? request.options[n - 1]
          : undefined;
      return byIndex !== undefined
        ? { choice: byIndex }
        : { choice: line, note: "用户没有选列表里的选项，而是自己写了一个答案" };
    },
  };
}

/**
 * 把**模型产出的文本**变成可以安全打进终端的形式。
 *
 * 【定】判定与字符类都在 `execution-policy.ts` 的 `stripUnsafeDisplayChars()` 里，
 * 终端与浏览器**共用同一份**。阶段 4 收口批提出来的理由是实测：
 * Web 审批面板用 textContent 挡住了 HTML 注入，却原样保留了 Unicode 双向
 * 与零宽字符 —— 一条闸门只覆盖了两个入口中的一个，而没被覆盖的那个
 * 恰好是现在的主入口。
 */
const forTerminal = stripUnsafeDisplayChars;


/**
 * 从 transcript 的最后一条 RUN_META 读回累计预算。
 *
 * 用 readRunFacts() 而不是在这里重新解析 —— 判别键（RUN_FACTS_META_KIND）
 * 是 Runtime 的知识，CLI 复制一份就会在 schema 变化时悄悄读到旧格式。
 */
function readLastBudget(entries: TranscriptEntry[]) {
  return readRunFacts(entries)?.budgetUsage ?? null;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) main().catch((err) => {
  console.error(`\n命令执行失败：${(err as Error).message}`);
  process.exitCode = 1;
});

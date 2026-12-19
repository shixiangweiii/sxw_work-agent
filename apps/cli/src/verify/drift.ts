/**
 * verify:drift —— 阶段 2 批 4 的验收。
 *
 * 验证：**声明与实际不符时，Runtime 会不会静默继续？**（§8.6 不变量 4）
 *
 * 挂了意味着：§24.6 的「端点能力回归 ＋ DeepSeek 对照」失去意义 ——
 * 对照测试的全部价值建立在**能观测到漂移**上，检测不接线的话，
 * 对照跑了也读不出东西。
 *
 * ── 本脚本默认不发真实请求 ─────────────────────────────────────────────
 *
 * A–C 段是离线的：用 fake profile 造「声明与行为不符」的组合，
 * 断言事件真的发出、FAIL_FAST 真的终止。
 *
 * D 段（DeepSeek 对照实跑）要花钱，默认只做**装配检查**：
 * 声明能不能加载、U-6 的 baseUrl 断言灵不灵。真跑要显式加 `--live`。
 */

import { join, resolve } from "node:path";
import type { EndpointCapabilityProfile, RunEvent } from "@workagent/harness-runtime";
import {
  CollectingTraceSink,
  DriftDetector,
  assertProfileMatchesEndpoint,
  assertResumeEndpointMatches,
  loadProfileFromFile,
} from "@workagent/harness-runtime";
import { createAnthropicProtocol } from "@workagent/shape-anthropic-messages";
import { fakeProfile, strictFakeProfile } from "@workagent/testkit";
import { compose } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { readEndpointConfig, loadEnv } from "../endpoints.js";
import {
  ScriptedModelPort,
  banner,
  fact,
  makeUsage,
  runVerify,
  section,
  tempWorkspace,
  verdict,
} from "./harness.js";

/** 走真实形状适配器把裸错误归一化 —— 与生产路径同一条链路。 */
function classifyWith(profile: Parameters<typeof createAnthropicProtocol>[0]["profile"], err: unknown) {
  return createAnthropicProtocol({ profile })
    .classifyError(err);
}

async function main(): Promise<void> {
  banner(
    "verify:drift —— 端点漂移检测与对照端点装配（阶段 2 批 4）",
    "声明与实际行为不符时，Runtime 会不会静默继续？",
  );

  section("恢复指纹只比较执行行为");
  const original = loadProfileFromFile(resolve(REPO_ROOT, "adapters/endpoint-profiles/bailian-anthropic.json"));
  const observations = original.observations!;
  const mismatch = (was: EndpointCapabilityProfile, now: EndpointCapabilityProfile): string | undefined => {
    try {
      assertResumeEndpointMatches({ model: was, profile: was }, now);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  };

  const allowed = Object.entries(observations).filter(([field, value]) => {
    const edited = { ...observations, [field]: typeof value === "boolean" ? !value : "UNKNOWN" };
    return !mismatch(original, { ...original, observations: edited });
  }).map(([field]) => field);
  const { cacheMatching, reasoningIsServerSideStateful, ...protocolObservations } = observations;
  const formerLayout = {
    ...original, observations: undefined,
    protocol: { ...original.protocol, ...protocolObservations },
    context: { ...original.context, cacheMatching, reasoningIsServerSideStateful },
  };
  const oldLayoutAccepted = !mismatch(formerLayout, original);
  const usageFieldMap = Object.fromEntries(Object.entries(original.tokens.usageFieldMap).reverse());
  const reordered = !mismatch(original, { ...original, tokens: { ...original.tokens, usageFieldMap } });
  const billingRejected = mismatch(original, {
    ...original, tokens: { ...original.tokens, billedInputFormula: "INPUT_ONLY" },
  })?.includes("冻结时指纹") === true;
  const rotationRejected = mismatch(original, {
    ...original, context: { ...original.context, historyRotation: "CHECKPOINT" },
  })?.includes("冻结时指纹") === true;
  fact("逐项变化后可恢复的观测", allowed.join("、"));
  fact("观测原布局放行 / 仅调键序放行 / 改计费拒绝 / 改换段策略拒绝",
    [oldLayoutAccepted, reordered, billingRejected, rotationRejected]);
  // 注入：将 observations 纳入 behaviorFingerprint 会阻断六个正例；整段比较 protocol 会误拒旧布局。
  // 删除 behaviorFingerprint 中的 historyRotation，改变换段策略也能恢复。
  verdict(allowed.length === 6 && oldLayoutAccepted && reordered && billingRejected && rotationRejected,
    "恢复指纹区分探针观测、JSON 键序、计费行为与换段策略");

  const live = process.argv.includes("--live");

  // ────────────────────────────────────────────────────────── A
  section("A. 三条规则各自的判别力（纯函数层）");
  console.log(
    "   `DriftDetector` 在阶段 1 只被 export、**从未实例化** ——\n" +
      "   §8.6 不变量 4「不得静默继续」当时在运行时没有任何载体。\n",
  );

  const strict = strictFakeProfile();
  const d1 = new DriftDetector(strict);
  // 规则 2：声明「会校验配对」时不该报；换成不校验的声明才该报。
  const lenient = fakeProfile();
  const d2 = new DriftDetector(lenient);

  /**
   * 【定】用 **`classifyError` 的真实产物**喂它，不手搓一个 RuntimeErrorRecord。
   *
   * 本批把这条规则的判别式从 `(httpStatus, message)` 换成了归一化后的
   * `RuntimeErrorRecord` —— 换的理由就是主循环拿不到裸 status，
   * 于是它此前**生产路径零调用**。判据要走同一条链路才证得了这件事。
   */
  const pairing400 = { status: 400, message: "messages.1: unexpected tool_result block" };
  const classify = (p: typeof strict): ReturnType<typeof classifyWith> => classifyWith(p, pairing400);
  const r2 = d2.observePairingError(classify(lenient));
  const r2none = d1.observePairingError(classify(strict));
  fact("声明不校验 ＋ 收到配对 400", r2 ? `报漂移（${r2.disposition}）` : "未报");
  fact("声明会校验 ＋ 收到配对 400", r2none ? "报漂移" : "未报（正确：声明与实际一致）");

  // 显式声明 EXACT —— fakeProfile 的默认值是 APPROXIMATE（一个虚拟端点
  // 没被测量过，不该声称精确，见 fake-endpoint-profile 的注释）。
  const exactClaim = {
    ...lenient,
    tokens: { ...lenient.tokens, countTokensAccuracy: "EXACT" as const },
  };
  const d3 = new DriftDetector(exactClaim);
  const r3 = d3.observeTokenAccuracy(1000, 1500);
  fact("声明 token 精确 ＋ 偏差 33%", r3 ? `报漂移（${r3.disposition}）` : "未报");

  /**
   * ── 规则 1：这一段此前**根本不存在** ──────────────────────────────────
   *
   * 段标题写着「三条规则各自的判别力」，而断言只覆盖规则 2 与规则 3 ——
   * `observeToolCallCount` 一次都没被调用过。抬头三条、断言两条，
   * 于是这条规则整整一个阶段没有任何覆盖：2026-08-28 把它的方向
   * 整个翻过来，`verify:all` 依然 86/86 全绿。
   *
   * 【定】规则 1 只报**可证伪**的那一侧：我们真的发了开关（声明有效才发，
   * 见形状适配器的 buildRequest），却仍然收到多条。
   * 反方向「声明无效 ＋ 收到单条 → 开关看起来生效了」不可证伪 ——
   * 模型那一轮只有一件事要做时也是单条，而那才是常态。
   * 实测里它就是这么自我推翻的：turn 1 记下「看起来生效了」，turn 3 收到 8 条。
   */
  const honors = {
    ...lenient,
    protocol: { ...lenient.protocol, honorsDisableParallelToolCalls: true },
  };
  const dHonors = new DriftDetector(honors);
  const r1multi = dHonors.observeToolCallCount(8);
  const r1single = dHonors.observeToolCallCount(1);
  // 【定】第三条用的是**声明开关无效**的 profile —— 那一档 `buildRequest`
  // 根本不发这个参数。它此前靠一个恒为 true 的 `disabledParallelRequested`
  // 入参表达，而那个参数四个调用点全传 true，已经删掉（见 DriftDetector）。
  const r1notSent = new DriftDetector(lenient).observeToolCallCount(1);
  fact("声明开关有效 ＋ 收到 8 条", r1multi ? `报漂移（${r1multi.disposition}）` : "未报");
  fact("声明开关有效 ＋ 收到 1 条", r1single ? "报漂移" : "未报（正确：单条没有信息量）");
  fact("声明开关无效 ＋ 收到 1 条", r1notSent ? "报漂移" : "未报（正确：开关根本没发出去）");

  const aOk =
    r2 !== null &&
    r2.disposition === "FAIL_FAST" &&
    r2none === null &&
    r3 !== null &&
    r1multi !== null &&
    r1single === null &&
    r1notSent === null;
  verdict(
    aOk,
    aOk
      ? "三条规则都在「声明与实际不符」时报、在「一致」或「无信息量」时不报 —— " +
        "规则 1 这次是真的被断言了（此前抬头三条、断言两条）"
      : "规则的判别力不成立",
  );

  // ────────────────────────────────────────────────────────── B
  section("B. 本地推理块补估不该被当成端点漂移");
  console.log(
    "   这条是 U-1 接线**当场**暴露的矛盾，值得单独验：\n" +
      "     · profile 声明 countTokensAccuracy = EXACT；\n" +
      "     · 而 D-3 证实端点对推理块一个 token 都不算，于是 countTokens()\n" +
      "       会本地补一个估算顶上去（D-4 的系数 1.9）。\n" +
      "   两条都对，但合起来意味着复合结果**故意不精确** —— 拿它去判\n" +
      "   「端点漂移了」是错的靶子：偏差来自我们自己的补估。\n",
  );
  const withComp = new DriftDetector({
    ...lenient,
    tokens: { ...lenient.tokens, countTokensAccuracy: "EXACT", countTokensExcludesReasoning: true },
  });
  const small = withComp.observeTokenAccuracy(1100, 1000); // 10%，补估的预期量级内
  const big = withComp.observeTokenAccuracy(2000, 1000); // 100%，超出预期
  fact("补估在预期量级内（10%）", small ? `报了（${small.disposition}）` : "未报");
  fact("远超补估量级（100%）", big ? `报了（${big.disposition}）` : "未报");
  const bOk = small === null && big !== null && big.disposition === "RECORD";
  verdict(
    bOk,
    bOk
      ? "有本地补估时只 RECORD 不 FAIL_FAST —— 不会因为我们自己的保守估算把 Run 打死"
      : "补估与端点漂移没有被区分开",
  );

  // ────────────────────────────────────────────────────────── B2
  section("B2. 【定】观测点读的是 billedInputTokens，不是 inputTokens");
  console.log(
    "   A / B 段测的是**纯函数**，它一直是对的。出问题的是**调用方传了哪个数**：\n" +
      "   主循环此前传 `usage.inputTokens`，而那是「未命中缓存的增量」，\n" +
      "   不是这一帧的输入总量。profile 里就写着该比哪个：\n" +
      "   `billedInputFormula: INPUT_PLUS_CACHE`。\n\n" +
      "   它为什么能绿一个阶段：`makeUsage()` 原先无条件写\n" +
      "   `cacheRead = 0` ＋ `billed = inputTokens` —— **夹具里这两个数恒等**，\n" +
      "   传错哪个都测不出来。所以这一段的关键不是断言，是**让两者不等**。\n\n" +
      "   真实代价：2026-08-28 办公任务实跑 14/14 个 run 打出红色假漂移\n" +
      "   （预估 3640 vs 实际 230，偏差 1482%；对 billed 比是 0.14%）。\n" +
      "   而 `countTokensExcludesReasoning: false` 的 profile 走 FAIL_FAST 分支 ——\n" +
      "   那是一颗雷，不只是噪声。\n",
  );

  const tokenProfile = {
    ...lenient,
    tokens: {
      ...lenient.tokens,
      countTokensAccuracy: "EXACT" as const,
      countTokensExcludesReasoning: true,
    },
  };

  /** 跑一个脚本化 Run，回收 token 口径漂移事件与第一帧的声明 token 数。 */
  const runWithUsage = async (
    inputTokens: number,
    cacheRead: number,
  ): Promise<{ drift: RunEvent[]; frameTokens: number }> => {
    const w = tempWorkspace();
    try {
      const trace = new CollectingTraceSink();
      const composed = compose({
        dbPath: ":memory:",
        workspaceRoot: w.root,
        approvalDecider: async () => ({ approved: true }),
        trace,
        profileOverride: tokenProfile,
        modelPortOverride: new ScriptedModelPort(
          [
            { text: "先看看", toolCalls: [{ toolCallId: "t1", name: "list_dir", input: { path: "." } }] },
            { text: "好了", toolCalls: [] },
          ],
          undefined,
          0,
          makeUsage(inputTokens, 20, cacheRead),
        ),
      });
      const gen = composed.runtime.start(composed.makeRunSpec("token 口径"));
      let r = await gen.next();
      while (!r.done) r = await gen.next();
      composed.db.close();

      const frames = trace.events.filter((e: RunEvent) => e.type === "ContextFrameCompiled");
      return {
        drift: trace.events.filter(
          (e: RunEvent) =>
            e.type === "EndpointBehaviorDrift" &&
            (e.payload as { field?: string }).field === "tokens.countTokensAccuracy",
        ),
        frameTokens: Number((frames[0]?.payload as { totalTokens?: number })?.totalTokens ?? 0),
      };
    } finally {
      w.cleanup();
    }
  };

  // ① 让两个口径差到离谱，看事件里的「实际」报的是哪个数。
  const far = await runWithUsage(7, 90_000);
  const farObserved = String((far.drift[0]?.payload as { observed?: string })?.observed ?? "");
  fact("帧声明 token", far.frameTokens);
  fact("usage：input / cacheRead / billed", `7 / 90000 / 90007`);
  fact("漂移事件的「实际」", farObserved || "（没有事件）");

  // ② 让 billed 与帧**精确相等**（input 仍然远不等）——正确实现下不该有任何事件。
  const aligned = await runWithUsage(7, Math.max(0, far.frameTokens - 7));
  fact("对齐后 usage：input / billed", `7 / ${far.frameTokens}`);
  fact("对齐后的漂移事件数", aligned.drift.length);

  /**
   * 【定】两半缺一不可：
   *   · ① 钉住「报的时候报的是 billed」——传错字段时这里会是「实际 7」；
   *   · ② 钉住「用对字段就不该报」——传错字段时这里会冒出一条 1328% 的假漂移。
   * 只留 ② 也能抓到这个 bug，但 ① 让失败信息直接说出「它读的是哪个数」。
   */
  const b2Ok = farObserved.includes("实际 90007") && aligned.drift.length === 0;
  verdict(
    b2Ok,
    b2Ok
      ? "观测点比的是 billedInputTokens：口径差 90000 时报的是「实际 90007」，" +
        "而 billed 与帧对齐后一条事件都不发 —— 缓存命中不再被误报成端点漂移"
      : `观测点读错了 token 口径：报的是「${farObserved}」，` +
        `对齐后仍有 ${aligned.drift.length} 条事件`,
  );

  // ────────────────────────────────────────────────────────── C
  section("C. 端到端：FAIL_FAST 真的终止，且事件真的发出");
  const ws = tempWorkspace();
  let cOk = false;
  try {
    const trace = new CollectingTraceSink();
    const composed = compose({
      dbPath: ":memory:",
      workspaceRoot: ws.root,
      approvalDecider: async () => ({ approved: true }),
      trace,
      // 主动制造远端计数 150 与实收 100 的漂移，不能依赖本地底数被错误叠加。
      profileOverride: {
        ...lenient,
        tokens: { ...lenient.tokens, countTokensAccuracy: "EXACT" },
      },
      modelPortOverride: new ScriptedModelPort([
        { text: "先看看", toolCalls: [{ toolCallId: "t1", name: "list_dir", input: { path: "." } }] },
        { text: "好了", toolCalls: [] },
      ], () => 150),
    });

    const gen = composed.runtime.start(composed.makeRunSpec("触发漂移"));
    let r = await gen.next();
    while (!r.done) r = await gen.next();
    composed.db.close();

    const driftEvents = trace.events.filter((e: RunEvent) => e.type === "EndpointBehaviorDrift");
    fact("EndpointBehaviorDrift 事件数", driftEvents.length);
    fact("Terminal", r.value.terminal.reason);
    fact("Outcome", r.value.outcome?.kind ?? "未结算");
    cOk = driftEvents.length > 0 && r.value.terminal.reason === "MODEL_ERROR";
    verdict(
      cOk,
      cOk
        ? "漂移事件发出且 Run 以 MODEL_ERROR 终止 —— 不得静默继续这条不变量有了运行时载体"
        : "漂移发生了但 Run 照常跑完 —— 那正是不变量 4 要防的",
    );
  } finally {
    ws.cleanup();
  }

  // ────────────────────────────────────────────────────────── D
  section("D. U-6：对照端点的装配检查");
  loadEnv();
  const dsProfile = loadProfileFromFile(
    resolve(REPO_ROOT, "adapters/endpoint-profiles/deepseek-anthropic.json"),
  );
  const blProfile = loadProfileFromFile(
    resolve(REPO_ROOT, "adapters/endpoint-profiles/bailian-anthropic.json"),
  );
  fact("DeepSeek 声明加载", `${dsProfile.id}（confidence=${dsProfile.confidence}）`);
  fact("  validatesToolResultPairing", String(dsProfile.protocol.validatesToolResultPairing));
  fact("  reasoningBlockRule", dsProfile.context.reasoningBlockRule);
  fact("  perRequestBaseTokens", String(dsProfile.tokens.perRequestBaseTokens));
  console.log(
    "   ↑ 三组判定与主力端点**处处相反**。这正是它作为对照端点的价值：\n" +
      "     百炼零兜底（缺 result 一律 200 放行），DeepSeek 会真的 400 ——\n" +
      "     把 Runtime 产出的请求打过去，是一次免费的正确性检查。\n",
  );

  // U-6 的判别力：拿百炼的声明配 DeepSeek 的 baseUrl，必须被挡下。
  let crossRejected = false;
  try {
    assertProfileMatchesEndpoint(blProfile, "https://api.deepseek.com/anthropic");
  } catch {
    crossRejected = true;
  }
  let selfAccepted = true;
  try {
    const cfg = readEndpointConfig(false, "deepseek");
    if (cfg.baseUrl) assertProfileMatchesEndpoint(dsProfile, cfg.baseUrl);
  } catch {
    selfAccepted = false;
  }
  fact("百炼声明 ＋ DeepSeek baseUrl", crossRejected ? "被拒绝（正确）" : "放行了（错误）");
  fact("DeepSeek 声明 ＋ 自己的 baseUrl", selfAccepted ? "放行（正确）" : "被拒（错误）");
  const dOk = crossRejected && selfAccepted;
  verdict(
    dOk,
    dOk
      ? "端点声明与 baseUrl 的对应关系在启动前被断言 —— 换 baseUrl 却忘了换声明会当场被挡下，而不是悄悄跑错"
      : "U-6 的断言没有判别力",
  );

  // ────────────────────────────────────────────────────────── E
  /**
   * P1-1：§18.3【定】resume 前必须校验端点仍与 RunSpec 冻结的一致。
   *
   * 这条在阶段 1、阶段 2 一直是欠账：`profileMatches` 写好了、零调用点，
   * `profile-loader.ts` 自己的注释还写着「§18.3【定】要求 resume 时校验」。
   *
   * D 段那两条断言拦不住它 —— 它们只校验**新环境自身**的声明与 baseUrl / 模型名
   * 配套，压根不知道那个 Run 昨天是用什么跑的。于是「改 .env 换个模型，
   * 再 --resume 一个昨天的 Run」在阶段 2 是完全静默的。
   *
   * 这一段的判别力在于：**同一条 transcript，只换 compose 时的端点声明**，
   * 前者必须放行、后者必须被拒。只测「被拒」不够 —— 一个永远拒绝的闸门
   * 同样能让这条判据变绿。
   */
  section("E. P1-1：resume 的端点一致性闸门");
  const wsE = tempWorkspace();
  let eOk = false;
  try {
    const dbPath = join(wsE.root, "runs.db");
    const startedWith = compose({
      dbPath,
      workspaceRoot: wsE.root,
      approvalDecider: async () => ({ approved: true }),
      trace: new CollectingTraceSink(),
      profileOverride: lenient,
      modelPortOverride: new ScriptedModelPort([
        { text: "看一眼", toolCalls: [{ toolCallId: "e1", name: "list_dir", input: { path: "." } }] },
        { text: "好了", toolCalls: [] },
      ]),
    });
    /**
     * 【定】这个对照 Run 必须停在**可恢复**的状态。
     *
     * 跑到 COMPLETED 的话，「同一份声明也能 resume」这条对照会被生命周期闸门
     * 挡掉（终态拒绝 resume），于是三条结果全是「拒绝」—— 一个永远拒绝的闸门
     * 看起来和一个有判别力的闸门一模一样。所以这里当场 cancel，收在 CANCELLED。
     */
    const gen = startedWith.runtime.start(startedWith.makeRunSpec("起一个 Run"));
    let runId = "";
    let r = await gen.next();
    while (!r.done) {
      if (!runId) {
        runId = String(r.value.runId);
        startedWith.runtime.cancel(runId as never, "verify:drift E 段：留一个可恢复的 Run");
      }
      r = await gen.next();
    }
    fact("对照 Run 的终态", `${r.value.terminal.reason}（可恢复）`);
    startedWith.db.close();

    // 同一个库、同一条 transcript，两次 resume 只差 compose 时的那份声明。
    const tryResume = async (profile: typeof lenient): Promise<string> => {
      const c = compose({
        dbPath,
        workspaceRoot: wsE.root,
        approvalDecider: async () => ({ approved: true }),
        trace: new CollectingTraceSink(),
        profileOverride: profile,
        modelPortOverride: new ScriptedModelPort([{ text: "收尾", toolCalls: [] }]),
      });
      try {
        const g = c.runtime.resume(runId as never);
        let x = await g.next();
        while (!x.done) x = await g.next();
        return "放行";
      } catch (err) {
        return `拒绝：${(err as Error).message.split("\n")[0]}`;
      } finally {
        c.db.close();
      }
    };

    // 换了 modelId 的另一份声明 —— 其余字段一模一样。
    const otherModel = { ...lenient, modelId: `${lenient.modelId}-v2` };
    // 同一个 modelId，但把行为字段改了（相当于有人改了那份 JSON）。
    const editedBehavior = {
      ...lenient,
      protocol: { ...lenient.protocol, validatesToolResultPairing: !lenient.protocol.validatesToolResultPairing },
    };

    const same = await tryResume(lenient);
    const changedModel = await tryResume(otherModel);
    const changedBehavior = await tryResume(editedBehavior);
    // 同端点同模型，但选到了另一份声明。跳过 profile.id 比对，这条会翻红。
    const renamedProfile = await tryResume({ ...lenient, id: `${lenient.id}-other` as typeof lenient.id });
    verdict(renamedProfile.includes("端点能力声明换了一份"), "恢复定位到同一模型后仍会核对声明 ID");

    fact("同一份声明 resume", same);
    fact("换了 modelId 再 resume", changedModel);
    fact("声明内容被改过再 resume", changedBehavior);

    eOk =
      same === "放行" && changedModel.includes("端点身份") && changedBehavior.includes("内容自这个 Run 启动后被改过");
    verdict(
      eOk,
      eOk
        ? "同一条 transcript：端点未变时放行，换模型或改过声明内容时当场拒绝 —— §18.3 第一次有了运行时载体"
        : `闸门无判别力（同=${same} 换模型=${changedModel} 改声明=${changedBehavior}）`,
    );
  } finally {
    wsE.cleanup();
  }

  if (!live) {
    console.log(
      "\n   \x1b[33mD 段的真实对照实跑未执行\x1b[0m（要花钱）。装配已就绪，跑它：\n" +
        "     npm run verify:drift -- --live\n" +
        "   §24.6 的判据是「对照端点未发现自持逻辑的系统性缺陷」——\n" +
        "   发现了就是阶段 1「配对不变量 100% 由 Runtime 自持」这个结论的反例。",
    );
  } else {
    section("D-live. DeepSeek 对照实跑（真实请求）");
    const ws2 = tempWorkspace();
    try {
      const trace = new CollectingTraceSink();
      const composed = compose({
        dbPath: ":memory:",
        workspaceRoot: ws2.root,
        approvalDecider: async () => ({ approved: true }),
        trace,
        endpoint: "deepseek",
        timezone: "Asia/Shanghai",
      });
      const gen = composed.runtime.start(
        composed.makeRunSpec("看看 workspace 根目录里有什么，然后写一份 summary.txt 说明你看到了什么。"),
      );
      let r = await gen.next();
      while (!r.done) r = await gen.next();
      composed.db.close();

      const drifts = trace.events.filter((e: RunEvent) => e.type === "EndpointBehaviorDrift");
      const errors = trace.events.filter((e: RunEvent) => e.type === "RuntimeErrorOccurred");
      fact("Terminal", r.value.terminal.reason);
      fact("Outcome", r.value.outcome?.kind ?? "未结算");
      fact("漂移事件", drifts.length);
      fact("运行时错误", errors.length);
      for (const e of errors) {
        console.log(`     · ${JSON.stringify((e.payload as { error: { safeMessage: string } }).error.safeMessage).slice(0, 160)}`);
      }
      const liveOk = r.value.terminal.reason === "COMPLETED" && errors.length === 0;
      verdict(
        liveOk,
        liveOk
          ? "在一个**会真的校验协议**的端点上跑通，未出现配对相关的 400 —— " +
              "阶段 1「批内配对不变量 100% 由 Runtime 自持」这个结论在对照端点上成立"
          : "对照端点上出现了错误，需要逐条看是不是自持逻辑的系统性缺陷（那是有价值的发现）",
      );
    } finally {
      ws2.cleanup();
    }
  }

  console.log(
    "\n   为什么 U-1 必须先于接 DeepSeek：§24.6 对照测试的意义**建立在能观测到漂移上**。\n" +
      "   `profileMatches` 与 `DriftDetector` 双双零调用点的状态下，\n" +
      "   把 baseUrl 换成 DeepSeek 而保留百炼声明，compose 会一声不吭。",
  );
}

void runVerify(main);

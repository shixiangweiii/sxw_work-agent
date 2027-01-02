/** 真实本地文件、SQLite 和工具，替身模型只选择调用顺序。 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CollectingTraceSink, fileLogicalId, readRunFacts, type PreparedAction } from "@workagent/harness-runtime";
import { compose } from "../compose.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict } from "./harness.js";

const path = "out.md";
const role = "DELIVERABLE";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const write = (content: string, artifact_role?: string, name = path) =>
  ({ name: "write_file", input: { path: name, content, artifact_role } });
const edit = (old_string: string, new_string: string, artifact_role?: string) =>
  ({ name: "edit_file", input: { path: "./" + path, old_string, new_string, artifact_role } });
const register = (extra = {}) => ({ name: "register_artifact", input: { path, ...extra } });
const shell = (command: string, artifact_path?: string) => ({ name: "run_shell", input: { command, artifact_path } });
const verifyOnly = register({ verify_only: true });
type Call = { name: string; input: object };

async function run(label: string, batches: Call[][], opts: {
  seed?: string; link?: boolean; replaceAfter?: number; automatic?: boolean; changeAfterApproval?: boolean; refuse?: boolean;
  resumeAfterFirst?: boolean; replaceWith?: string; renameAfter?: number; directoryLink?: boolean;
} = {}) {
  const temp = tempWorkspace();
  const file = join(temp.root, path);
  const trace = new CollectingTraceSink();
  const approvals: PreparedAction[] = [];
  try {
    if (opts.seed) writeFileSync(file, opts.seed);
    if (opts.link) symlinkSync("other.md", file);
    if (opts.directoryLink) {
      mkdirSync(join(temp.root, "files"));
      symlinkSync("files", join(temp.root, "alias"));
    }
    const env = compose({
      workspaceRoot: temp.root, dbPath: ":memory:", trace,
      modelPortOverride: new ScriptedModelPort([...batches.map((batch, i) => ({
        toolCalls: batch.map((c, j) => ({ ...c, toolCallId: "call_" + i + "_" + j })),
      })), { toolCalls: [], text: "已复核" }]),
      approvalDecider: async (a) => {
        if (a.resolvedEffect.humanApproval) {
          approvals.push(a);
          if (opts.changeAfterApproval) writeFileSync(file, "审批过程中又被改动");
        }
        return { approved: !opts.refuse || !a.resolvedEffect.humanApproval, decidedBy: opts.automatic ? "AUTO" : "HUMAN" };
      },
    });
    try {
      const run = env.runtime.start(env.makeRunSpec(label));
      let turn = 0;
      let before: bigint | undefined;
      for await (const event of run) {
        if (event.type === "LoopContinued") {
          if (++turn === opts.replaceAfter) writeFileSync(file, opts.replaceWith ?? "外部修改 A");
          if (turn === opts.renameAfter) renameSync(file, join(temp.root, path.toUpperCase()));
          if (turn === 1 && existsSync(file)) before = statSync(file, { bigint: true }).ctimeNs;
          if (opts.resumeAfterFirst && turn === 1) break;
        }
      }
      const id = trace.events[0]!.runId;
      if (opts.resumeAfterFirst) {
        for await (const _event of env.runtime.resume(id)) { /* 由下方统一读取恢复后的 SQLite 事实。 */ }
      }
      const entries = await env.ports.transcript.readAll(id);
      const receipts = entries.flatMap((e) => e.message?.content.filter((c) => c.type === "tool_result") ?? []);
      const facts = readRunFacts(entries)!;
      const outcome = facts.finalOutcome!;
      const artifacts = (await env.ports.artifacts.listByRun(id)).sort((a, b) => a.version - b.version);
      const versions = artifacts.map((a) => "v" + a.version + (a.verified ? "✓" : "✗")).join();
      const unchanged = existsSync(file) && before === statSync(file, { bigint: true }).ctimeNs;
      const bytes = existsSync(file) && readFileSync(file, "utf8");
      const valid = outcome.kind === "SUCCESS";
      fact(label, [outcome.kind, versions, "交付 " + outcome.deliveredArtifactIds.length, "人工审批 " + approvals.length]);
      return { receipts, outcome, approvals, versions, artifacts, valid, bytes, unchanged, facts };
    } finally { env.db.close(); }
  } finally { temp.cleanup(); }
}

await runVerify(async () => {
  banner("交付物版本和来源", "修订、补登记和人工改动可否核实并只交付最终版本？");
  section("A. 局部修订");
  const polish = await run("先声明再同批润色三次", [[write("A", role)], [edit("A", "B"), edit("B", "C"), edit("C", "D")]]);
  // D1 删除 settleDelivery 对 deliveryHash 的角色继承。
  verdict(polish.valid && polish.versions === "v1✓,v2✓,v3✓,v4✓" && polish.bytes === "D" &&
    polish.artifacts.map((a) => a.contentHash).join() === ["A", "B", "C", "D"].map(hash).join() &&
    polish.outcome.deliveredArtifactIds.join() === polish.artifacts[3]?.artifactId &&
    polish.receipts.at(-1)?.content.includes("DELIVERABLE v4 核验通过") === true,
  "D1 跨批继承并连续登记，每版核实，只交付 v4");
  const explicit = await run("编辑时首次声明", [[edit("A", "B", role)]], { seed: "A" });
  const ordinary = await run("普通编辑", [[edit("A", "B")]], { seed: "A" });
  const intermediate = await run("中间产物继续编辑", [[write("A", "INTERMEDIATE"), edit("A", "B")]]);
  // D2 删除 CommonToolHandler 的 edit_file 对 artifact_role 的透传。
  verdict(explicit.valid && explicit.outcome.deliveredArtifactIds.length === 1 && ordinary.valid &&
    !ordinary.artifacts.length && intermediate.valid && !intermediate.outcome.deliveredArtifactIds.length,
  "D2 显式声明生效，普通修改和中间文件不自动晋升");
  const drift = await run("编辑前外部改动", [[write("A", role)], [edit("A", "B")]], { replaceAfter: 1 });
  const late = await run("编辑后外部改动", [[write("A", role), edit("A", "B")]], { replaceAfter: 1 });
  // D3 删除 settleDelivery 的前态不一致分支。
  verdict(drift.outcome.kind === "FAILED" && drift.versions === "v1✗" && drift.bytes === "外部修改 B" &&
    late.outcome.kind === "FAILED" && late.versions === "v1✓,v2✗" && !late.outcome.deliveredArtifactIds.length,
  "D3 不认领未知前态，收尾仍撤回被替换的最后版本");

  section("B. 只读复核及补登记");
  const declared = await run("补登记已核验写入", [[write("A")], [register()]]);
  const revised = await run("同批补登记已核验编辑", [[edit("A", "B"), register()]], { seed: "A" });
  // D4 删除 writeEvidence 未声明写入的 contentHash。
  verdict(declared.valid && declared.unchanged && declared.versions === "v1✓" &&
    revised.valid && revised.versions === "v1✓" && revised.bytes === "B",
  "D4 同 Run 核验后可只读补登记，不改文件");
  const old = await run("仅核实现存文件", [[verifyOnly]], { seed: "历史资料" });
  const theft = await run("冒认旧文件", [[{ name: "read_file", input: { path } }], [register()]], { seed: "历史资料" });
  const linked = await run("链接伪装", [[write("A", role, "other.md")], [verifyOnly]], { link: true });
  // D5 删除 register_artifact 里的无来源复核分支，仅保留 verify_only 判断。
  verdict(old.valid && !old.artifacts.length && old.receipts[0]?.content.includes(hash("历史资料")) === true &&
    theft.outcome.kind === "COMPLETED_WITH_LIMITS" && !theft.artifacts.length && linked.receipts.at(-1)?.isError === true,
  "D5 普通读取不能证明生成，链接不能作为复核来源");
  const adopt = register({ source_hash: hash("外部修改 A"), adopt_reason: "保留人工批注" });
  const steps = [[write("A", role)], [adopt]];
  const approved = await run("批准指定字节", steps, { replaceAfter: 1 });
  const auto = await run("自动批准无效", steps, { replaceAfter: 1, automatic: true });
  const replaced = await run("审批期间变更", steps, { replaceAfter: 1, changeAfterApproval: true });
  // D6 删除 executeRegisterArtifact 中 source_hash 与实读字节的比较。
  verdict(approved.valid && approved.unchanged && approved.approvals.length === 1 &&
    approved.versions === "v1✓,v2✓" && approved.bytes === "外部修改 A" &&
    !auto.valid && auto.versions === "v1✗" && !replaced.valid && replaced.versions === "v1✗",
  "D6 只有匹配原交付、指定摘要与逐次人工批准才可采用外部修改");

  section("C. 普通 Run 的交付缺口");
  const other = await run("缺一份但交付了另一份", [[shell("true", "./out.md"), write("B", role, "other.md")]]);
  const fixed = await run("随后按同路径补齐", [[shell("true", "./out.md")], [write("A", role)]]);
  const prior = await run("先登记后声明失败", [[write("A", role), shell("false", path)]]);
  // D7 删除 deliveryGaps 对 MISSING_DELIVERY 的处理。
  verdict(other.outcome.kind === "COMPLETED_WITH_LIMITS" && other.outcome.incompleteItems[0]?.what.includes(path) === true &&
    other.outcome.deliveredArtifactIds.length === 1 && fixed.valid && prior.outcome.kind === "COMPLETED_WITH_LIMITS",
  "D7 其他路径和此前登记不能消除缺口，之后同路径核验通过才可结清");
  const checked = await run("只读命令复核已有登记", [[write("A", role)], [shell("cat out.md", path)]]);
  const sync = await run("执行一次同步再核验回执", [
    [shell("printf X >> out.md")], [shell("cat out.md", path)], [verifyOnly],
  ]);
  // D8 删除 collectDeclaredArtifact 对本次写入版本的复核分支。
  verdict(checked.valid && checked.unchanged && checked.versions === "v1✓" &&
    checked.receipts.at(-1)?.content.includes("未重新生成") === true && sync.bytes === "X" &&
    sync.outcome.kind === "COMPLETED_WITH_LIMITS" && !sync.artifacts.length &&
    sync.receipts[1]?.content.includes("不要为登记重新执行") === true,
  "D8 同一有效交付可重验，未声明生成来源的脚本只核实回执，不诱导重跑");

  section("D. 拒批与过期版本");
  const outside = await run("外部路径不能登记", [[register({ path: "../other.md" })]]);
  const rejected = await run("已有登记但拒绝采用", steps, { refuse: true });
  // D9 将 register_artifact 的 requiredForSuccess 改为 false，处理器未被调用时不再有失败事实。
  verdict(outside.outcome.kind === "COMPLETED_WITH_LIMITS" && !outside.artifacts.length &&
    outside.receipts[0]?.content.includes("ARTIFACT_OUTSIDE_WORKSPACE") === true &&
    rejected.outcome.kind === "USER_REJECTED" && rejected.versions === "v1✓",
  "D9 审批或策略拒绝不会因处理器未执行而被误判为成功");
  const lowered = await run("最近版本已改为中间文件", [
    [write("A", role)], [write("A", "INTERMEDIATE")], [edit("A", "B")],
  ]);
  const unresolved = await run("补登记不能替另一文件销账", [
    [write("A")], [shell("true", "other.md")], [register()],
  ]);
  // D10 令 fileEvidence 总是返回上次检查的摘要作为 deliveryHash，忽略角色。
  verdict(lowered.valid && !lowered.outcome.deliveredArtifactIds.length && lowered.artifacts.length === 2 &&
    unresolved.outcome.kind === "COMPLETED_WITH_LIMITS" && unresolved.outcome.deliveredArtifactIds.length === 1 &&
    unresolved.outcome.incompleteItems[0]?.what.includes("other.md") === true,
  "D10 退为中间产物后不再继承旧版交付角色，补登记只消除对应路径缺口");

  section("E. 已执行操作追加交付声明");
  const once = "printf X >> out.md";
  const repeat = [[shell(once)], [shell("cat out.md", path)], [shell(once, path)]];
  const guard = await run("相同命令只为补登记而重发", repeat, { automatic: true });
  const deliberate = await run("人工明确同意再次执行", repeat);
  const distinct = await run("第二次是不同操作", [[shell(once), shell("printf Y >> out.md", path)]], { automatic: true });
  // D11 注入：删除 settle-batch 为已执行操作追加交付声明时的真人确认。
  verdict(guard.bytes === "X" && guard.approvals.length === 1 && !guard.artifacts.length &&
    guard.receipts.at(-1)?.isError === true && deliberate.bytes === "XX" && deliberate.valid &&
    distinct.bytes === "XY" && distinct.valid && distinct.approvals.length === 0,
  "D11 已成功的命令追加产物声明时不能自动重发，真人同意和不同命令仍能执行");
  const sameBatch = await run("同批追加声明", [[shell(once), shell(once, path)]], { automatic: true });
  const resumed = await run("接续后追加声明", repeat, { automatic: true, resumeAfterFirst: true });
  // D12 注入：去掉 settle-batch 读取 priorEvidence 的条件，恢复后会重复执行。
  verdict([sameBatch, resumed].every((r) => r.bytes === "X" && r.approvals.length === 1 && !r.artifacts.length &&
    r.outcome.kind === "COMPLETED_WITH_LIMITS"),
    "D12 同批与恢复后均能识别此前成功执行的同一操作");

  section("F. 未声明覆盖写之后的版本衔接");
  const writes = [[write("A", role)], [write("B")]];
  const chained = await run("覆盖后显式声明终版", [...writes, [edit("B", "C", role)]]);
  const draft = await run("覆盖后显式改为草稿", [...writes, [edit("B", "C", "INTERMEDIATE")]]);
  // D13 把前态比较的 latestHash 换回 deliveryHash，两种显式角色都会被误拒。
  verdict(chained.valid && chained.versions === "v1✓,v2✓" && chained.artifacts[1]?.contentHash === hash("C") &&
    chained.outcome.deliveredArtifactIds.join() === chained.artifacts[1]?.artifactId &&
    draft.artifacts[1]?.role === "INTERMEDIATE" && !draft.outcome.deliveredArtifactIds.length,
  "D13 只为已登记版本编号，第二版含第三次修改的字节，显式角色均生效");
  const deferred = await run("已核验覆盖后连续编辑再补登记", [
    ...writes, [edit("B", "C"), edit("C", "D")], [register()],
  ]);
  const edits = deferred.facts.completionSignals?.filter((s) => s.kind === "VERIFIED_FILE_EDIT");
  // D14 自动继承时只判断是否有 deliveryHash，会把 B 和 C 后的编辑擅自登记。
  verdict(deferred.valid && deferred.versions === "v1✓,v2✓" && !deferred.approvals.length &&
    edits?.map((s) => s.contentHash).join() === [hash("C"), hash("D")].join() &&
    deferred.artifacts[1]?.contentHash === hash("D") && deferred.receipts.at(-1)?.content.includes("未改写文件") === true,
  "D14 无角色修订只更新来源，显式补登记后才能交付");
  const rollback = await run("回滚至旧的已交付版本后再编辑", [...writes, [edit("A", "C", role)], [register()]],
    { replaceAfter: 2, replaceWith: "A" });
  // D15 判断漂移时额外允许 beforeHash === deliveryHash，离线回滚会冒充最新版本。
  verdict(rollback.bytes === "C" && rollback.outcome.kind === "FAILED" && rollback.versions === "v1✗" &&
    !rollback.facts.completionSignals?.some((s) => s.kind === "VERIFIED_FILE_EDIT") &&
    !rollback.outcome.deliveredArtifactIds.length, "D15 匹配旧交付但不匹配最近核验的内容不能续签或补登记");

  section("G. 采用外部修改的参数和权限");
  const digest = hash("外部修改 A");
  const invalid = [
    register({ adopt_reason: "缺摘要" }), register({ source_hash: digest }),
    register({ source_hash: digest, adopt_reason: "   " }), register({ source_hash: "x".repeat(64), adopt_reason: "错误摘要" }),
    register({ source_hash: digest, adopt_reason: "冲突", verify_only: true }),
  ];
  const rejectedInputs = await run("非法采用申请不弹窗", [invalid]);
  const corrected = await run("纠正申请并采用已核实版本", [
    [write("A", role)], invalid, [register({ source_hash: digest.toUpperCase(), adopt_reason: "保留批注" })],
  ], { replaceAfter: 1 });
  // D16 移除解析器里的 invalidInput 赋值，会漏掉参数拒绝与可补交的路径缺口。
  verdict(!rejectedInputs.approvals.length && rejectedInputs.receipts.length === invalid.length &&
    rejectedInputs.receipts.every((r) => r.isError && r.content.includes("TOOL_INPUT_INVALID")) &&
    rejectedInputs.outcome.kind === "COMPLETED_WITH_LIMITS" && rejectedInputs.outcome.incompleteItems.length === 1 &&
    !rejectedInputs.facts.verifications.length, "D16 非法采用参数不发起审批，保留文件缺口，无永久失败");
  // D17 删除批准后摘要比较时的 toLowerCase，合法的大写 SHA-256 会被拒绝。
  verdict(corrected.valid && corrected.approvals.length === 1 && corrected.unchanged &&
    corrected.versions === "v1✓,v2✓" && corrected.artifacts[1]?.contentHash === digest,
  "D17 正确补交可结清缺口，大小写等价的摘要仍须逐次批准并核对实际字节");

  section("H. 文件系统路径身份");
  const probe = tempWorkspace();
  let caseSensitive: boolean;
  try {
    writeFileSync(join(probe.root, path), "A");
    caseSensitive = !existsSync(join(probe.root, path.toUpperCase()));
    fact("临时卷区分大小写", caseSensitive);
    fact("未创建路径按请求拼写保留", fileLogicalId(probe.root, "Future.md"));
  } finally { probe.cleanup(); }
  const mixed = caseSensitive ? path : "Out.MD";
  const alias = await run("缺口后先补登记再润色", [
    [shell("true", "OUT.MD")], [write("A")], [register({ path: mixed })], [edit("A", "B")],
    [register({ path: mixed, verify_only: true })],
  ]);
  const siblings = await run("两种拼写的写入", [[write("A", role)], [write("B", role, "OUT.MD")]]);
  // D18 将缺口别名处的 matchesFile 改为原字符串比较，大小写不敏感卷的先声明后生成将留有缺口。
  verdict(alias.valid === !caseSensitive && alias.versions === "v1✓,v2✓" &&
    alias.receipts.at(-1)?.content.includes(hash("B")) === true && siblings.valid &&
    siblings.versions === (caseSensitive ? "v1✓,v1✓" : "v1✓,v2✓") &&
    siblings.outcome.deliveredArtifactIds.length === (caseSensitive ? 2 : 1),
  "D18 已证实的文件别名共享写入、补登记与核验，区分大小写的不同路径不能相互消除缺口");
  const renamed = await run("登记后只改文件名大小写", [[write("A", role)]], { renameAfter: 1 });
  const linkedDir = await run("尝试经目录链接认领同一文件", [
    [write("A", role, "files/out.md")], [register({ path: "alias/out.md" })],
  ], { directoryLink: true });
  // D19 删除 fileLogicalId 对目录链接的拒绝，链接会被当作与目标相同的合法文件名。
  verdict(renamed.valid === !caseSensitive && linkedDir.receipts.at(-1)?.isError === true &&
    !linkedDir.valid && linkedDir.artifacts.length === 1,
  "D19 终检沿用文件系统的大小写语义，目录链接始终不能用于认领");
  const renameAndEdit = await run("缺口补齐后改名、继续润色并再登记", [
    [shell("true", "OUT.MD")], [write("A")], [register()], [edit("A", "B")], [register({ path: "OUT.MD" })],
  ], { renameAfter: 3 });
  // D20 将 fileEvidence 的 logicalId 改成当前 path，大小写不敏感卷上这次改名会误开另一条版本链。
  verdict(caseSensitive ? !renameAndEdit.valid && !renameAndEdit.outcome.deliveredArtifactIds.length :
    renameAndEdit.valid && renameAndEdit.versions === "v1✓,v2✓" &&
    renameAndEdit.artifacts[1]?.contentHash === hash("B") && renameAndEdit.artifacts[1]?.path === "OUT.MD" &&
    renameAndEdit.artifacts.every((a) => a.logicalId === path) && renameAndEdit.outcome.deliveredArtifactIds.length === 1,
  "D20 改名后仅在文件系统仍确认同一身份时续接原版本链");

  section("I. 补登记参数类型错误");
  const wrongType = register({ source_hash: null, adopt_reason: "保留" });
  const bad = await run("摘要类型无效，保留待补交路径", [[write("A", role)], [wrongType]]);
  const fixedType = await run("摘要类型无效，随后按正确摘要批准采用", [
    [write("A", role)], [wrongType], [adopt],
  ], { replaceAfter: 1 });
  // D21 删除 register_artifact 的 registrationPathField，类型错误会留下不可补齐的失败项。
  verdict(!bad.approvals.length && bad.outcome.kind === "COMPLETED_WITH_LIMITS" &&
    bad.facts.completionSignals?.some((s) => s.kind === "MISSING_DELIVERY" && s.detail === path) === true &&
    bad.receipts[1]?.content.includes("TOOL_INPUT_SCHEMA") === true && fixedType.valid &&
    fixedType.approvals.length === 1 && fixedType.unchanged && fixedType.versions === "v1✓,v2✓",
  "D21 类型无效时不申请批准，路径可确定则保留缺口，随后正确补登记可收敛");
  const invalidPaths = [
    register({ path: undefined }), register({ path: 42 }), register({ path: "   ", source_hash: null }),
    register({ path: "../outside.md", source_hash: null }), register({ path: ".", source_hash: null }),
    { name: "write_file", input: { path, content: 42 } },
  ];
  const unknownPath = await run("无法安全取得路径，或原操作包含写入", [invalidPaths, [write("A", role)]]);
  // D22 删除 rejectedRegistrationPath 的非空白检查，空白路径会误生成可补交的文件缺口。
  verdict(!unknownPath.valid && !unknownPath.approvals.length &&
    !unknownPath.facts.completionSignals?.some((s) => s.kind === "MISSING_DELIVERY") &&
    unknownPath.facts.verifications.filter((v) => v.required && v.status === "FAILED").length === invalidPaths.length,
  "D22 缺失、非字符串、空白、越界和工作区根路径均保守失败，写操作类型错误也不享受补交豁免");
});

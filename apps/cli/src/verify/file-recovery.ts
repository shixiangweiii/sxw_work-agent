/** 真实文件和 SQLite，在执行前、执行后与配对前用 SIGKILL 中断。替身模型只负责发起调用和收尾。 */
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CollectingTraceSink, asId, findUnpairedToolUses, readRunFacts, type RunId, type RunOutcome,
} from "@workagent/harness-runtime";
import { SqliteResourceStore, openDb } from "@workagent/store-sqlite";
import { runSegment } from "@workagent/testkit";
import { compose } from "../compose.js";
import { ScriptedModelPort, banner, fact, runVerify, section, tempWorkspace, verdict } from "./harness.js";

const workerPath = fileURLToPath(new URL("./workers/run-segment.ts", import.meta.url));
const end = { text: "检查结束", toolCalls: [] };
const binary = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x80, 0xff, 0xd9]);
const path = "draft.txt";
const write = (content: string, artifact_role?: string) => ({
  name: "write_file", input: { path, content, artifact_role },
});
const edit = { name: "edit_file", input: { path, old_string: "旧", new_string: "新" } };
type Call = { name: string; input: Record<string, unknown> };

async function crash(name: string, calls: Call[], opts: {
  before?: string;
  offline?: string | null;
  killAt?: string;
  killDuringRecovery?: boolean;
  continueAfterConflict?: boolean;
  disableObservation?: boolean;
  interruptObservation?: boolean;
  cancelBeforeSecondPair?: boolean;
  changeOnSecondAttempt?: string;
} = {}) {
  const tmp = tempWorkspace();
  const workspace = join(tmp.root, "workspace");
  const dbPath = join(tmp.root, "runs.db");
  try {
    mkdirSync(workspace);
    const target = join(workspace, String(calls[0]!.input.path));
    if (opts.before !== undefined) writeFileSync(target, opts.before);
    if (calls[0]!.name === "materialize_resource") {
      const db = openDb({ path: dbPath });
      try {
        const resource = await new SqliteResourceStore(db).put({
          kind: "binary", label: "图片", mediaType: "image/jpeg", content: binary,
          redactionDisposition: "OPAQUE_BINARY_NOT_TEXT_SCANNED",
        });
        calls[0]!.input.ref = resource.ref;
      } finally {
        db.close();
      }
    }
    const toolCalls = calls.map((call, i) => ({ ...call, toolCallId: "call_" + i }));
    const segment = { workerPath, dbPath, workspace, script: [{ text: "开始", toolCalls }, end] };
    const first = runSegment({
      ...segment, mode: "start", changeOnSecondAttempt: opts.changeOnSecondAttempt,
      killAt: opts.killAt ?? "AttemptCompleted", disableObservation: opts.disableObservation,
    });
    if (!first.killed || !first.runId) throw new Error(name + " 未到达指定崩溃点 " + (first.error ?? first.stdout));
    const runId = asId<RunId>(first.runId);
    const atCrash = existsSync(target) ? readFileSync(target) : undefined;
    if (opts.killDuringRecovery) {
      // 第一项已经补齐回执，第二项尚未重试。离线改动必须发生在这次崩溃之后。
      const second = runSegment({
        ...segment, mode: "resume", runId, scriptOffset: 1, killAt: "ResumeUnpairedToolUse#2",
      });
      if (!second.killed) throw new Error(name + " 未触发第二次 SIGKILL " + (second.error ?? second.stdout));
    }
    if (opts.offline === null) unlinkSync(target);
    else if (opts.offline !== undefined) writeFileSync(target, opts.offline);

    const model = new ScriptedModelPort([end]);
    const trace = new CollectingTraceSink();
    const c = compose({
      dbPath, workspaceRoot: workspace, modelPortOverride: model, trace,
      // 放行所有正常审批，防止审批拒绝掩盖自动重放。
      approvalDecider: async () => ({ approved: true }),
    });
    try {
      if (opts.cancelBeforeSecondPair) {
        const recovery = c.runtime.resume(runId);
        let step = await recovery.next();
        while (!step.done) {
          if (step.value.type === "ResumeUnpairedToolUse" && step.value.payload.toolCallId === "call_1") {
            c.runtime.cancel(runId, "第二项配对前取消");
          }
          step = await recovery.next();
        }
        if (step.value.outcome?.kind !== "CANCELLED" || step.value.outcome.deliveredArtifactIds.length) {
          throw new Error("取消时不能交付已被同批后项覆盖的文件");
        }
      }
      if (opts.interruptObservation) {
        const observe = c.ports.verification.observePost;
        c.ports.verification.observePost = async () => {
          c.runtime.cancel(runId, "观察中取消");
          return undefined;
        };
        const cancelled = c.runtime.resume(runId);
        let step = await cancelled.next();
        while (!step.done) step = await cancelled.next();
        const waiting = findUnpairedToolUses(await c.ports.transcript.rebuildMessages(runId)).length;
        c.ports.verification.observePost = observe;
        const facts = readRunFacts(await c.ports.transcript.readAll(runId));
        fact("观察被中断 / 剩余未配对", [step.value.terminal.reason, waiting]);
        // P04 删除观察返回后的中断检查，会把未配对项永久写成 RECOVERY_REQUIRED。
        verdict(step.value.outcome?.kind === "CANCELLED" && waiting === 1 && !facts?.recoveryItems.length,
          "P04 中断后保留未观察的写入，下一段可重新观察");
      }
      const gen = c.runtime.resume(runId);
      let step = await gen.next();
      while (!step.done) step = await gen.next();
      const { terminal, outcome } = step.value;
      const entries = await c.ports.transcript.readAll(runId);
      const facts = readRunFacts(entries)!;
      const artifacts = await c.ports.artifacts!.listByRun(runId);
      const messages = await c.ports.transcript.rebuildMessages(runId);
      const unpaired = findUnpairedToolUses(messages).length;
      const replayed = trace.byType("AttemptStarted").length;
      const after = existsSync(target) ? readFileSync(target) : undefined;
      const blocked = terminal.reason === "RECOVERY_REQUIRED" && model.turnsConsumed === 0 &&
        facts.recoveryItems.some((item) => item.blocksRun && item.sideEffectState === "UNKNOWN");
      fact(name, [terminal.reason, "恢复投递 " + replayed, "模型调用 " + model.turnsConsumed, "未配对 " + unpaired]);
      let continued: RunOutcome | undefined;
      if (opts.continueAfterConflict && terminal.reason === "RECOVERY_REQUIRED") {
        const resumed = c.runtime.resume(runId, {
          recoveryDecision: "CONTINUE", recoveryCheckpointId: terminal.recoveryCheckpointId,
        });
        let next = await resumed.next();
        while (!next.done) next = await resumed.next();
        continued = next.value.outcome;
        fact("CONTINUE 后结算及交付数", [continued?.kind, continued?.deliveredArtifactIds.length]);
      }
      return {
        facts, artifacts, outcome, atCrash, after, blocked, continued, ref: calls[0]!.input.ref,
        observed: !replayed && !unpaired,
        statuses: facts.verifications.map((v) => v.status).join(","),
      };
    } finally {
      c.db.close();
    }
  } finally {
    tmp.cleanup();
  }
}

/** 不强杀，允许在工具返回与独立复核之间修改文件。用于和恢复时的整文件核验对照。 */
async function normalFile(name: string, call: Call, before: string | Buffer, changed?: string | Buffer) {
  const tmp = tempWorkspace();
  try {
    const target = join(tmp.root, String(call.input.path));
    writeFileSync(target, before);
    const trace = new CollectingTraceSink();
    const c = compose({
      dbPath: ":memory:", workspaceRoot: tmp.root, trace,
      modelPortOverride: new ScriptedModelPort([{ toolCalls: [{ ...call, toolCallId: "normal" }] }, end]),
      approvalDecider: async () => ({ approved: true }),
    });
    try {
      const gen = c.runtime.start(c.makeRunSpec("文件结果复核"));
      let step = await gen.next();
      while (!step.done) {
        if (step.value.type === "AttemptCompleted" && changed !== undefined) writeFileSync(target, changed);
        step = await gen.next();
      }
      const actual = readFileSync(target);
      const status = trace.byType("VerificationCompleted")[0]?.payload.status;
      const kind = step.value.outcome?.kind;
      const entries = await c.ports.transcript.readAll(trace.events[0]!.runId);
      const fingerprint = entries.some((e) => e.meta?.metaKind === "ACTION_PRE_FINGERPRINT");
      fact(name, [status, kind, actual.toString("utf8"), actual.toString("hex"), fingerprint]);
      return { status, kind, actual, fingerprint };
    } finally {
      c.db.close();
    }
  } finally {
    tmp.cleanup();
  }
}

/** 第一次核验通过并完成配对后再换掉目标，让复核必须独立读取磁盘。 */
async function replaceBeforeDelivery(change: "原件" | "同长度改写" | "软链接" | "硬链接" | "管道" | "删除") {
  const tmp = tempWorkspace();
  try {
    const trace = new CollectingTraceSink();
    const c = compose({
      dbPath: ":memory:", workspaceRoot: tmp.root, trace,
      modelPortOverride: new ScriptedModelPort([{ toolCalls: [{ ...write("同文", "DELIVERABLE"), toolCallId: "w" }] }, end]),
      approvalDecider: async () => ({ approved: true }),
    });
    try {
      const target = join(tmp.root, path);
      const other = join(tmp.root, "same.txt");
      const gen = c.runtime.start(c.makeRunSpec("交付核验"));
      let step = await gen.next();
      while (!step.done) {
        if (step.value.type === "LoopContinued") {
          if (change === "同长度改写") writeFileSync(target, "异文");
          if (change === "硬链接") linkSync(target, other);
          if (change === "软链接" || change === "管道" || change === "删除") unlinkSync(target);
          if (change === "软链接") {
            writeFileSync(other, "同文");
            symlinkSync(other, target);
          }
          if (change === "管道") execFileSync("mkfifo", [target]);
        }
        step = await gen.next();
      }
      const result = step.value.outcome;
      fact("交付前" + change, [result?.kind, result?.deliveredArtifactIds.length]);
      const runId = trace.events[0]!.runId;
      const checks = readRunFacts(await c.ports.transcript.readAll(runId))?.artifactChecks ?? [];
      const artifact = (await c.ports.artifacts.listByRun(runId))[0];
      return { result, checks, artifact };
    } finally {
      c.db.close();
    }
  } finally {
    tmp.cleanup();
  }
}

async function main() {
  banner("verify:file-recovery", "文件变化能否精确区分目标态、前态和离线冲突，保留同批后续写入？");
  section("A. 文件副作用");
  const old = await crash("写入前", [write("A")], { killAt: "AttemptStarted" });
  const missing = await crash("无前指纹", [write("A")], { killAt: "AttemptStarted", disableObservation: true });
  // 反例 F1：recoveryBranch 中去掉 observeBeforeRetry 的判断。
  verdict(old.observed && !old.after && old.statuses === "FAILED" && old.outcome?.kind === "COMPLETED_WITH_LIMITS" &&
    missing.observed && !missing.after && missing.blocked, "F1 确认仍为前态时如实报告未达成，缺少前态则暂停");

  const overwritten = await crash("写完再离线编辑", [write("A")], { offline: "B" });
  // 反例 F2：write_file 声明中移除 observeBeforeRetry。
  verdict(overwritten.observed && overwritten.atCrash?.toString() === "A" && overwritten.after?.toString() === "B" &&
    overwritten.blocked && overwritten.statuses === "SKIPPED", "F2 幂等覆盖写不能覆盖离线编辑");

  const edited = await crash("替换前被他人修改", [edit], { before: "旧", killAt: "AttemptStarted", offline: "旧\n无关改动" });
  const deleted = await crash("替换后被删除", [edit], { before: "旧", offline: null });
  const exact = await crash("精确替换", [edit], { before: "首行\r\n旧\r\n" });
  // 反例 F3：CommonVerifier.observePost 将第三态的 applied 从 null 改为 true。
  verdict(edited.observed && edited.blocked && edited.statuses === "SKIPPED" &&
    edited.after?.toString() === "旧\n无关改动" && deleted.blocked && !deleted.after &&
    exact.observed && exact.after?.toString() === "首行\r\n新\r\n" && exact.outcome?.kind === "SUCCESS",
  "F3 删除和无关改动须暂停，原换行和精确替换结果都匹配时才认领");

  section("B. 交付核验与同批顺序");
  const prior = await crash("前态也等于目标", [write("同文", "DELIVERABLE")], { before: "同文", interruptObservation: true });
  const undeclared = await crash("未声明产物", [write("草稿")]);
  // 反例 F4：facade 观察分支去掉 completionSignals.push。
  verdict(prior.observed && prior.artifacts.length === 1 && prior.artifacts[0]?.verified === true &&
    prior.outcome?.deliveredArtifactIds[0] === prior.artifacts[0].artifactId && undeclared.observed &&
    undeclared.facts.completionSignals?.[0]?.kind === "UNDECLARED_FILE_WRITE" &&
    undeclared.outcome?.kind === "COMPLETED_WITH_LIMITS", "F4 已达成的写入补登记和复核，保留未声明交付的事实");

  const materialize = () => ({ name: "materialize_resource", input: { path: "image.jpg", artifact_role: "DELIVERABLE" } });
  const raw = await crash("原样物化", [materialize()]);
  const changed = await crash("物化后离线修改", [materialize()], { offline: "保留我" });
  // 反例 F5：CommonVerifier 恢复物化时删除 sourceResourceRef。
  verdict(raw.observed && raw.after?.equals(binary) === true && raw.artifacts[0]?.verified === true &&
    !!raw.ref && raw.artifacts[0].sourceResourceRef === raw.ref && changed.blocked && changed.observed &&
    changed.after?.toString() === "保留我" && changed.artifacts.length === 0,
  "F5 二进制按原字节补核验并保留资源来源，冲突时停止且不登记");

  const delivery = [write("第一版", "DELIVERABLE"), { name: "list_dir", input: { path: "." } }];
  const conflict = { killAt: "AttemptStarted#2", offline: "用户改动", continueAfterConflict: true };
  const stale = await crash("已结算的写入被离线修改", delivery, conflict);
  // F7 移除已结算前项的最后版本检查，过期的交付核验会直接被复用。
  verdict(stale.blocked && stale.observed && stale.after?.toString() === "用户改动",
    "F7 同批后项未改写该文件时，仍核对已结算写入的现状");
  const noDelivery = (result?: RunOutcome) => !!result && result.kind !== "SUCCESS" && !result.deliveredArtifactIds.length;
  // F8 删除已结算写入冲突的必需核验缺口，继续后会误报成功。
  verdict(noDelivery(stale.continued), "F8 确认继续不能把失效的交付核验变回成功");
  const twice = await crash("恢复中再次中断，随后离线修改", delivery, { ...conflict, killDuringRecovery: true });
  // F9 跳过对本批已配对前缀的再次核验，旧交付会在下一次恢复时被放行。
  verdict(twice.blocked && noDelivery(twice.continued),
    "F9 二次恢复仍须暂停核实已配对前项，继续后不交付过期版本");

  const withdrawn = [stale, twice].map(({ artifacts, facts }) =>
    artifacts.length === 1 && artifacts[0]?.verified === false &&
    facts.artifactChecks?.findLast((check) => check.artifactId === artifacts[0]?.artifactId)?.ok === false);
  fact("待配对 / 部分配对的登记与核验均已撤回", withdrawn);
  // V-04 去掉 verifyCommittedWrite 对 invalidateArtifact 的调用，登记表仍显示已通过。
  verdict(withdrawn.every(Boolean), "V-04 恢复时撤下的两类交付物在 SQLite 登记和最新核验中均失效");

  const failedEdit = await crash("同目标编辑失败后修改第一版", [
    write("旧", "DELIVERABLE"), edit, { name: "list_dir", input: { path: "." } },
  ], { killAt: "AttemptStarted#3", changeOnSecondAttempt: path, offline: "离线修改" });
  // P03 去掉 latestByTarget 的 isError 过滤，前项将被失败的编辑遮住。
  verdict(failedEdit.atCrash?.toString() === "并发修改" && failedEdit.blocked && failedEdit.facts.recoveryItems.some((r) => r.toolCallId === "call_0"),
    "P03 后项编辑失败不能遮住此前成功的写入");

  const batch = await crash("同批两次覆盖", [write("第一版", "INTERMEDIATE"), write("最终版", "DELIVERABLE")],
    { killAt: "AttemptCompleted#2" });
  // 反例 F6：丢弃已结算的前项，再按第一版预期内容观察，后项就会被冲突拦截。
  verdict(batch.observed && batch.atCrash?.toString() === "最终版" && batch.after?.toString() === "最终版" &&
    batch.statuses === "PASSED,PASSED" && batch.outcome?.kind === "SUCCESS" && batch.artifacts.length === 2 &&
    batch.outcome.deliveredArtifactIds.length === 1 && batch.facts.artifactChecks?.length === 2,
  "F6 前项复用已结算事实，后项按最终内容独立核实，不回退文件或重复登记");

  const resumedBatch = await crash("同批两版交付，恢复第二项时取消再继续",
    [write("初版", "DELIVERABLE"), write("终版", "DELIVERABLE")],
    { killAt: "AttemptCompleted#2", cancelBeforeSecondPair: true });
  // F19 将取消时的 available 改回全部 artifactChecks，会把已被取代的初版误判成损坏。
  verdict(resumedBatch.outcome?.kind === "SUCCESS" && resumedBatch.outcome.deliveredArtifactIds.length === 1 &&
    resumedBatch.after?.toString() === "终版" && resumedBatch.facts.artifactChecks?.every((check) => check.ok) === true,
    "F19 中途取消不会把同批覆盖记作损坏，接续只交付终版");

  section("C. 收尾前再次核实交付版本");
  const changedAfterRegistration = await crash("交付登记后同批编辑", [write("First", "DELIVERABLE"),
    { name: "edit_file", input: { path, old_string: "First", new_string: "Other" } }], { killAt: "AttemptCompleted#2" });
  // F20 删除恢复观察对局部修订证据的回传，收尾只看到旧版。
  verdict(changedAfterRegistration.observed && changedAfterRegistration.after?.toString() === "Other" &&
    changedAfterRegistration.outcome?.kind === "SUCCESS" && changedAfterRegistration.artifacts.length === 2 &&
    changedAfterRegistration.artifacts.every((a) => a.verified) &&
    changedAfterRegistration.outcome.deliveredArtifactIds.join() ===
      changedAfterRegistration.artifacts.find((a) => a.version === 2)?.artifactId,
  "F20 同批编辑落盘后强杀，只观察补登记并交付 v2，保留 v1");
  const recoveredRegistration = await crash("补登记完成前强杀，保留写入与声明缺口", [
    write("First"),
    { name: "run_shell", input: { command: "false", artifact_path: "./" + path } },
    { name: "register_artifact", input: { path } },
  ], { killAt: "AttemptCompleted#3" });
  // F21 移除 run-batch 对 priorEvidence 的传递，恢复时会找不到前两项留下的证据。
  verdict(recoveredRegistration.after?.toString() === "First" &&
    recoveredRegistration.facts.completionSignals?.some((s) => s.kind === "MISSING_DELIVERY" && s.detail === path) === true &&
    recoveredRegistration.outcome?.kind === "SUCCESS" && recoveredRegistration.artifacts.length === 1 &&
    recoveredRegistration.outcome.deliveredArtifactIds.join() === recoveredRegistration.artifacts[0]?.artifactId,
  "F21 恢复只读补登记时可见本次写入证据，保留旧缺口事实并按同路径消除");
  const registeredThenEdited = await crash("同批补登记再编辑，编辑落盘后强杀", [
    write("First"), { name: "register_artifact", input: { path } },
    { name: "edit_file", input: { path, old_string: "First", new_string: "Other" } },
  ], { killAt: "AttemptCompleted#3" });
  // F22 去掉 saveStep 对 hasDelivery 的判断，旧版补登记被当成普通读取再次执行。
  verdict(registeredThenEdited.observed && registeredThenEdited.outcome?.kind === "SUCCESS" &&
    registeredThenEdited.artifacts.length === 2 && registeredThenEdited.after?.toString() === "Other" &&
    registeredThenEdited.outcome.deliveredArtifactIds.join() ===
      registeredThenEdited.artifacts.find((a) => a.version === 2)?.artifactId,
  "F22 补登记在同批后项之前持久化，恢复不对已改变的文件重放旧登记");
  // 以同一临时卷的实际行为决定是否使用大小写别名。区分大小写时必须操作同一名字。
  const probe = tempWorkspace();
  let alternate: string;
  try {
    writeFileSync(join(probe.root, path), "probe");
    alternate = existsSync(join(probe.root, path.toUpperCase())) ? path.toUpperCase() : "./" + path;
  } finally { probe.cleanup(); }
  const resumedRevision = await crash("同批覆盖后局部修订，末次写入落盘后强杀", [
    write("First", "DELIVERABLE"), write("Next"),
    { name: "edit_file", input: { path: alternate, old_string: "Next", new_string: "Last", artifact_role: "DELIVERABLE" } },
  ], { killAt: "AttemptCompleted#3" });
  // F23 删除 CommonVerifier.observePost 对显式角色的透传，恢复只留修订证据，不再登记终版。
  verdict(resumedRevision.observed && resumedRevision.statuses === "PASSED,PASSED,PASSED" &&
    resumedRevision.outcome?.kind === "SUCCESS" && resumedRevision.artifacts.length === 2 &&
    resumedRevision.after?.toString() === "Last" && resumedRevision.outcome.deliveredArtifactIds.join() ===
      resumedRevision.artifacts.find((a) => a.version === 2)?.artifactId,
  "F23 强杀后按同一文件身份核验最新覆盖写和显式编辑，补登记终版，不重投写入");
  const { result, checks, artifact } = await replaceBeforeDelivery("同长度改写");
  // F10 去掉 recheckDeliverables 的 markVerified 会让登记状态仍为通过。
  // F10 去掉 diskDeliveryCheck 中的 SHA-256 比较，文件长度相同会被误判为相同内容。
  verdict(noDelivery(result) && artifact?.verified === false &&
    checks[0]?.ok === true && checks.at(-1)?.ok === false && checks[0].artifactId === checks.at(-1)?.artifactId,
  "F10 同长度改写保留原核验，收尾另记失效，不交付旧版 ID");

  const original = (await replaceBeforeDelivery("原件")).result;
  const replaced = [];
  for (const change of ["软链接", "硬链接", "管道", "删除"] as const) replaced.push((await replaceBeforeDelivery(change)).result);
  // F11 compose 中去掉 deliveryCheck 装配，所有过期版本都会被放行。
  verdict(original?.kind === "SUCCESS" && original.deliveredArtifactIds.length === 1 && replaced.every(noDelivery),
    "F11 正常收尾保留原件交付，链接、管道和丢失的文件均不得交付");

  section("D. 正常核验和崩溃恢复都按完整目标字节判断");
  const seam = { name: "edit_file", input: { path, old_string: "ABC", new_string: "A" } };
  const intact = await normalFile("替换后在拼接处重新出现原串", seam, "ABCBC");
  const recovered = await crash("同一替换在落盘后强杀", [seam], { before: "ABCBC" });
  // F12 CompositeVerifier.verify 不转发 preFingerprint，正确编辑无法取得独立的目标摘要。
  verdict(intact.actual.toString() === "ABC" && intact.status === "PASSED" && intact.kind === "SUCCESS" &&
    recovered.observed && recovered.after?.equals(intact.actual) === true && recovered.outcome?.kind === intact.kind,
  "F12 编辑结果恰好重新拼出原串时，正常与恢复均按预期文件判为成功");

  const changedEdit = await normalFile("编辑后仅保留新串并修改其他内容", edit, "目录旧正文", "目录新噪音");
  // F13 将编辑复核的 applied === true 改为 applied !== false，第三态就会被误判成功。
  verdict(changedEdit.actual.toString() === "目录新噪音" && changedEdit.status === "FAILED" &&
    changedEdit.kind === "COMPLETED_WITH_LIMITS", "F13 新串存在且旧串消失也不能掩盖同长度的其他修改");

  const ambiguous = await normalFile("两个重叠匹配", {
    name: "edit_file", input: { path, old_string: "AA", new_string: "B" },
  }, "AAA");
  // F14 allIndexesOf 按 needle.length 跳过下一处重叠命中时会写出 BA。
  verdict(ambiguous.actual.toString() === "AAA" && ambiguous.status === "FAILED" &&
    ambiguous.kind === "COMPLETED_WITH_LIMITS", "F14 重叠的两个匹配仍有歧义，不能擅自修改第一处");

  const corrupt = await normalFile("覆盖写后被换为无效 UTF-8", write("\ufffd", "INTERMEDIATE"), "", Buffer.from([0xff]));
  // F15 verifyWriteFile 将两个 Buffer 转成 UTF-8 再比较，非法字节和真正的 U+FFFD 会变成相同文本。
  verdict(corrupt.actual.equals(Buffer.from([0xff])) && corrupt.status === "FAILED",
    "F15 覆盖写核验能区分无效字节和 UTF-8 替代字符");

  const invalid = Buffer.from([0xff, 0x0a, 0x41]);
  const preserved = await normalFile("精确替换遇到无效 UTF-8 原文", {
    name: "edit_file", input: { path, old_string: "A", new_string: "B" },
  }, invalid);
  // F16 去掉 planEdit 的 isUtf8 校验，编辑会把无关的 0xff 改成 ef bf bd，预期摘要也跟着错。
  verdict(preserved.actual.equals(invalid) && preserved.status === "FAILED" && preserved.kind === "COMPLETED_WITH_LIMITS",
    "F16 无效 UTF-8 原文不能无损编辑，拒绝写入并保留原始字节");

  const source = "🌈旧";
  const malformed = [
    await normalFile("覆盖写含孤立代理项", write("\ud83c", "INTERMEDIATE"), source),
    await normalFile("覆盖写路径含孤立代理项", { name: "write_file", input: { path: "\ud83c.txt", content: "A" } }, source),
    await normalFile("编辑路径含孤立代理项", { ...edit, input: { ...edit.input, path: "\udf08.txt" } }, source),
    await normalFile("仅匹配半个字符", { ...edit, input: { ...edit.input, old_string: "\ud83c" } }, source),
    await normalFile("替换为孤立代理项", { ...edit, input: { ...edit.input, new_string: "\udf08" } }, source),
  ];
  // F17 移除 snapshotFile 的文本入参检查，拒绝写入时仍会登记有损编码后的目标指纹。
  verdict(malformed.every((r) => r.actual.toString() === source && r.status === "FAILED" && !r.fingerprint),
    "F17 拒绝路径或内容中的孤立代理项，不覆盖同名替代字符文件，不生成错误的恢复指纹");

  const valid = await normalFile("写入完整字符和真正的 U+FFFD", write("🌈\ufffd", "DELIVERABLE"), "");
  const replacedText = await normalFile("替换完整字符", { ...edit, input: { path, old_string: "🌈", new_string: "🍋" } }, "🌈\ufffd");
  // F18 去掉代理项正则的 u 标志，完整 emoji 会被误拒。
  verdict(valid.actual.toString() === "🌈\ufffd" && valid.status === "PASSED" && valid.fingerprint &&
    replacedText.actual.toString() === "🍋\ufffd" && replacedText.status === "PASSED" && replacedText.fingerprint,
    "F18 完整 emoji 和真实替代字符可正常写入、编辑和核验");
}

await runVerify(main);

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
      ...segment, mode: "start",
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

/** 第一次核验通过并完成配对后再换掉目标，让复核必须独立读取磁盘。 */
async function replaceBeforeDelivery(change: "原件" | "软链接" | "硬链接" | "管道" | "删除") {
  const tmp = tempWorkspace();
  try {
    const c = compose({
      dbPath: ":memory:", workspaceRoot: tmp.root, trace: new CollectingTraceSink(),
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
      return result;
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
  const prior = await crash("前态也等于目标", [write("同文", "DELIVERABLE")], { before: "同文" });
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

  const batch = await crash("同批两次覆盖", [write("第一版", "INTERMEDIATE"), write("最终版", "DELIVERABLE")],
    { killAt: "AttemptCompleted#2" });
  // 反例 F6：丢弃已结算的前项，再按第一版预期内容观察，后项就会被冲突拦截。
  verdict(batch.observed && batch.atCrash?.toString() === "最终版" && batch.after?.toString() === "最终版" &&
    batch.statuses === "PASSED,PASSED" && batch.outcome?.kind === "SUCCESS" && batch.artifacts.length === 2 &&
    batch.outcome.deliveredArtifactIds.length === 1 && batch.facts.artifactChecks?.length === 2,
  "F6 前项复用已结算事实，后项按最终内容独立核实，不回退文件或重复登记");

  section("C. 收尾前再次核实交付版本");
  const changedAfterRegistration = await crash("交付登记后同批编辑", [write("First", "DELIVERABLE"),
    { name: "edit_file", input: { path, old_string: "First", new_string: "Other" } }], { killAt: "AttemptCompleted#2" });
  const checks = changedAfterRegistration.facts.artifactChecks ?? [];
  // F10 去掉 diskDeliveryCheck 中的 SHA-256 比较，文件长度相同会被误判为相同内容。
  verdict(changedAfterRegistration.after?.toString() === "Other" && noDelivery(changedAfterRegistration.outcome) &&
    checks[0]?.ok === true && checks.at(-1)?.ok === false && checks[0].artifactId === checks.at(-1)?.artifactId,
  "F10 同长度改写保留原核验，收尾另记失效，不交付旧版 ID");

  const original = await replaceBeforeDelivery("原件");
  const replaced = [];
  for (const change of ["软链接", "硬链接", "管道", "删除"] as const) replaced.push(await replaceBeforeDelivery(change));
  // F11 compose 中去掉 deliveryCheck 装配，所有过期版本都会被放行。
  verdict(original?.kind === "SUCCESS" && original.deliveredArtifactIds.length === 1 && replaced.every(noDelivery),
    "F11 正常收尾保留原件交付，链接、管道和丢失的文件均不得交付");
}

await runVerify(main);

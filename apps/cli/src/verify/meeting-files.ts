/**
 * Case 02 文件授权。负例仅使用临时夹具，普通工具本来能读取的路径在受限任务中必须不可读。
 * 逐次单行破坏在隔离副本验证，五项判据按以下顺序对应。
 * 1. 把 minutes.md 加到 outputs。
 * 2. 分别去掉 isFile、nlink、observePre、observePost 的限制。
 * 3. 分别让读取、替换、指纹按普通文件路径操作。
 * 4. 把 ../state 加到 inputs，或去掉 compose 的工具包装。
 * 5. 分别禁用所属 Run 判断、原始消息引用、历史索引引用、索引条目引用、索引字节哈希检查。
 */
import {
  existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  asId, CollectingTraceSink, DEFAULT_CONTEXT_POLICY, type PreparedAction, type RunId, type ToolExecutionContext,
} from "@workagent/harness-runtime";
import { CommonToolHandler, CommonVerifier } from "@workagent/tools-common";
import { createDws } from "@workagent/tools-dws";
import { meetingFiles, meetingVerification } from "../../../../cases/meeting-actions/src/files.js";
import { compose } from "../compose.js";
import { ScriptedModelPort, estimateFromBody, fact, section, tempWorkspace, verdict } from "./harness.js";

export async function verifyMeetingFiles(): Promise<void> {
  section("会后跟进的文件范围，包括审批、文件打开、恢复观察与未配对重放");
  const ws = tempWorkspace();
  const root = join(ws.root, "office");
  mkdirSync(root);
  const path = (name: string) => join(root, name);
  const sentinel = "NOT_A_MEETING_DOCUMENT";
  const canary = path("local.txt");
  const content = "验收输出";
  const runId = asId<RunId>("run_meeting_files");
  const ctx: ToolExecutionContext = {
    workspaceRoot: root, executionPrivilege: "SANDBOXED", timezone: "Asia/Shanghai",
    signal: new AbortController().signal, onProgress: () => {},
  };
  function action(name: string, write = false): PreparedAction {
    const input: Record<string, string> = write ? { path: name, content } : { path: name };
    return {
      id: asId("a"), batchId: asId("b"), runId, batchIndex: 0, toolCallId: "f",
      toolName: write ? "write_file" : "read_file",
      normalizedInput: input, inputDigest: "",
      resolvedEffect: {
        effectType: write ? "WRITE" : "READ", operation: "file", scope: { kind: "FILE", value: name },
        reversibility: "REVERSIBLE", riskFacts: [], digest: "",
      },
    };
  }
  const model = new ScriptedModelPort([{ text: "已停止", toolCalls: [] }]);
  const dws = createDws({
    binary: path("not-installed"), mode: "read-write", profile: "fixture:me", version: "fixture",
    environment: {}, identity: "fixture", cliVersion: "fixture", assertBinary() {},
  });
  const c = compose({
    meeting: true, workspaceRoot: root, dbPath: ":memory:", trace: new CollectingTraceSink(),
    modelPortOverride: model, approvalDecider: async () => ({ approved: false }), dws,
  });
  try {
    writeFileSync(join(ws.root, "state"), sentinel);
    writeFileSync(canary, sentinel);
    writeFileSync(path("minutes.md"), "纪要");
    writeFileSync(path("corrections.md"), "更正");
    const { tools, verification } = c.ports;
    const allowed = await Promise.all([
      tools.execute(action("minutes.md"), ctx), tools.execute(action("./corrections.md"), ctx),
      tools.execute(action("plan.md", true), ctx), tools.execute(action("report.json", true), ctx),
    ]);
    const rejected = await Promise.all([
      tools.execute(action("../state"), ctx), tools.execute(action(join(ws.root, "state")), ctx),
      tools.execute(action("local.txt"), ctx), tools.execute(action("minutes.md", true), ctx),
      tools.execute(action("corrections.md", true), ctx), tools.execute(action("scratch.md", true), ctx),
    ]);
    fact("正常读写 / 拒绝越界", [allowed.filter((r) => r.ok).length, rejected.filter((r) => !r.ok).length]);
    verdict(
      allowed.every((r) => r.ok) && rejected.every((r) => r.error?.code === "MEETING_FILE_DENIED") &&
        readFileSync(path("minutes.md"), "utf8") === "纪要" && !existsSync(path("scratch.md")) &&
        (await tools.execute(action("plan.md"), ctx)).output.includes(content) &&
        (await tools.execute(action("report.json"), ctx)).output.includes(content),
      "受限装配可读取两份材料与两份产出，写仅限两份产出，不能读演练账本或其他文件",
    );

    const target = path("plan.md");
    const write = action("plan.md", true);
    // 链接替换前先拿到合法指纹。传 null 会被通用观察器直接拒绝，无法检验任务侧的约束。
    const before = await verification.observePre?.(write, ctx);
    if (!before) throw new Error("正常单链接文件没有可用的执行前指纹");
    const link = (hard: boolean) => {
      rmSync(target);
      if (hard) linkSync(canary, target);
      else symlinkSync(canary, target);
    };
    const blocked = [];
    for (const hard of [false, true]) {
      link(hard);
      const read = await tools.execute(action("plan.md"), ctx);
      const pre = await verification.observePre?.(write, ctx);
      const post = await verification.observePost?.(write, ctx, before.fingerprint);
      const outcome = await tools.execute(write, ctx);
      blocked.push(read.error?.code === "MEETING_FILE_DENIED" && outcome.error?.code === "MEETING_FILE_DENIED" &&
        !pre && !post && readFileSync(canary, "utf8") === sentinel);
    }
    fact("链接不读写、不取指纹", blocked);
    verdict(blocked.every(Boolean), "符号链接和硬链接都在调用通用工具与观察器之前拒绝");

    // 确定性地在检查之后换链。工作区内的链接能穿过常规写边界，必须由实际 I/O 把关。
    const reset = () => { rmSync(target); writeFileSync(target, "原文"); };
    const plain = new CommonToolHandler();
    const late = meetingFiles(root, {
      execute(a, context) { link(false); return plain.execute(a, context); },
    }, c.ports);
    reset();
    const lateRead = await late.execute(action("plan.md"), ctx);
    reset();
    const lateWrite = await late.execute(write, ctx);
    reset();
    const verifier = new CommonVerifier();
    const lateVerification = meetingVerification(root, {
      verify: verifier.verify.bind(verifier),
      async observePre(a, context) { link(false); return verifier.observePre(a, context); },
    });
    const observed = await lateVerification.observePre?.(write, ctx);
    fact("换链后实际读取 / 实际写入 / 取得指纹", [lateRead.ok, lateWrite.ok, !!observed]);
    verdict(
      !lateRead.ok && !lateRead.output.includes(sentinel) && !lateWrite.ok && !observed &&
        readFileSync(canary, "utf8") === sentinel && !readdirSync(root).some((n) => n.includes(".tmp-")),
      "检查后替换为同目录链接，读写与指纹均失败，目标字节未变且没有临时文件残留",
    );

    const spec = c.makeRunSpec("断点恢复");
    const segment = await c.ports.runs.createRun({ runId, spec, status: "RUNNING", now: Date.now() });
    await segment.release(Date.now());
    await c.ports.transcript.append({
      runId, kind: "MESSAGE", createdAt: Date.now(), message: {
        role: "assistant", origin: "MODEL", turn: 1, content: [
          { type: "reasoning", text: "脚本" },
          { type: "tool_call", toolCallId: "replay", name: "read_file", input: { path: "../state" } },
        ],
      },
    });
    for await (const _ of c.runtime.resume(runId)) { /* 恢复到下一次模型调用 */ }
    const body = JSON.stringify(model.requestBodies[0] ?? {});
    fact("恢复请求包含拒绝 / 账本正文", [body.includes("MEETING_FILE_DENIED"), body.includes(sentinel)]);
    verdict(
      body.includes("MEETING_FILE_DENIED") && !body.includes(sentinel),
      "恢复时的幂等重放继续受限，模型只能看到拒绝原因",
    );

    // 同库其他任务知道 ref 字符串也不能取回。用实际工具产生外置正文、历史索引及其结果引用。
    writeFileSync(path("minutes.md"), Array.from({ length: 6 }, (_, i) => i + "纪要".repeat(300)).join("\n"));
    const source = compose({
      meeting: true, workspaceRoot: root, sharedDb: c.db, trace: new CollectingTraceSink(), dws,
      approvalDecider: async () => ({ approved: false }),
      contextPolicy: {
        ...DEFAULT_CONTEXT_POLICY, softInputLimitTokens: 600, compactTargetTokens: 300, inlineToolResultLimitTokens: 50,
      },
      modelPortOverride: new ScriptedModelPort(Array.from({ length: 6 }, (_, i) => ({
        reasoning: "脚本",
        toolCalls: [{
          name: "read_file", toolCallId: "read-" + i,
          input: { path: "minutes.md", start_line: i + 1, limit: 1 },
        }],
      })), estimateFromBody),
    });
    let owner: RunId | undefined;
    for await (const e of source.runtime.start(source.makeRunSpec("跨任务资源隔离"))) owner = e.runId;
    if (!owner) throw new Error("资源夹具未创建 Run");
    const entries = await c.ports.transcript.readAll(owner);
    const indexes = entries.flatMap((e) => e.compactSummary?.recoveryIndexRefs ?? []);
    const first = entries.flatMap((e) => e.message?.content ?? []).find((b) => b.type === "tool_result");
    if (indexes.length < 2 || first?.type !== "tool_result" || !first.resourceRefs?.length)
      throw new Error("夹具未产生独立的历史恢复索引和正文引用");
    const old = await c.ports.resources.getTextPage(indexes[0]!);
    const resultRef = JSON.parse(old!.content).entries[0].resultRef as string;
    const refs = [first.resourceRefs[0]!.ref, indexes[0]!, indexes.at(-1)!, resultRef];
    const visibility = [];
    for (const ref of refs) {
      const read = { ...action(""), toolName: "read_resource", normalizedInput: { ref } };
      const current = await tools.execute({ ...read, runId: owner }, ctx);
      const other = await tools.execute(read, ctx);
      visibility.push(current.ok && other.error?.code === "MEETING_RESOURCE_DENIED" && !other.output);
    }
    const hidden = await c.ports.resources.put({
      label: "旁路", kind: "text", mediaType: "text/plain", content: sentinel, redactionDisposition: "TEXT_REDACTED",
    });
    const original = c.ports.resources.getTextPage.bind(c.ports.resources);
    c.ports.resources.getTextPage = async (index, options) => {
      const page = await original(index, options);
      return page && index === indexes[0] ? { ...page, content: page.content.replace(resultRef, hidden.ref) } : page;
    };
    const forged = await tools.execute({
      ...action(""), toolName: "read_resource", runId: owner, normalizedInput: { ref: hidden.ref },
    }, ctx);
    fact("正文、首尾索引和旧索引条目均按 Run 隔离", visibility);
    fact("篡改索引指向未授权资源", forged.error?.code);
    verdict(
      visibility.every(Boolean) && forged.error?.code === "MEETING_RESOURCE_DENIED",
      "同一 SQLite 中的资源只对所属任务可读，能读历史索引和对应结果，篡改索引不能越权",
    );
  } finally {
    c.db.close();
    ws.cleanup();
  }
}

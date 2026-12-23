/** DWS 接入的本地验收。子进程、SQLite 与 Web 审批走真实入口，DWS 和模型使用夹具。 */
import { webCommand } from "./fixtures/web-command.js";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { NullTraceSink, asId, type ApprovalDecider, type RunEvent, type RunId } from "@workagent/harness-runtime";
import { prepareDwsTools, compose, type Composed } from "../compose.js";
import { REPO_ROOT } from "../paths.js";
import { type ApprovalMode } from "../execution-policy.js";
import { interactiveApproval } from "../main.js";
import { StdinChannel } from "../stdin-channel.js";
import { startService, type RunningService } from "../../../workagent-service/src/server.js";
import {
  banner,
  fact,
  runVerify,
  section,
  ScriptedModelPort,
  tempWorkspace,
  type ScriptedTurn,
  verdict,
} from "./harness.js";

const ws = tempWorkspace();
const root = ws.root;
const binary = join(root, "fake-dws.mjs");
const config = join(root, "dws.json");
const title = "跟进文档 $(echo local)";
const deadline = "2026-11-23T18:00:00+08:00";
const today = "dws_todo_due_today";
const create = "dws_todo_create_self";
const human: ApprovalDecider = async () => ({ approved: true, decidedBy: "HUMAN" });
const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
const put = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value));
const control = (mode = "normal") => put("control", { mode });
const configure = (mode = "read-write", profile = "corp:me") =>
  put("dws.json", { mode, profile, binaryPath: binary });
const trace = new NullTraceSink();
const call = (name: string, input: unknown = {}) => ({ toolCallId: name + "-1", name, input });
const createCall = () => call(create, { title, due_at: deadline });
const done = { text: "完成", toolCalls: [] };
type Tools = NonNullable<Awaited<ReturnType<typeof prepareDwsTools>>>;
const expected = (name: string, observed: unknown, want: unknown) => {
  fact(name, JSON.stringify(observed));
  verdict(isDeepStrictEqual(observed, want), name + "，预期 " + JSON.stringify(want));
};
async function drain<T>(gen: AsyncGenerator<RunEvent, T>) {
  const events: RunEvent[] = [];
  let r = await gen.next();
  while (!r.done) {
    events.push(r.value);
    r = await gen.next();
  }
  return { result: r.value, events };
}
function newRun(dws: Tools, turns: ScriptedTurn[], approvalDecider = human, workspaceRoot = root) {
  const model = new ScriptedModelPort(turns);
  return { c: compose({ workspaceRoot, dws, modelPortOverride: model, approvalDecider, trace }), model };
}
async function start(c: Composed) {
  return drain(c.runtime.start(c.makeRunSpec("钉钉待办验收")));
}
async function rejects(action: () => Promise<unknown>) {
  try {
    await action();
    return false;
  } catch {
    return true;
  }
}
async function api(svc: RunningService, path: string, body?: object) {
  const res = await fetch("http://127.0.0.1:" + svc.port + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: "Bearer " + svc.token, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(webCommand(svc, path, body)) } : {}),
  });
  return { status: res.status, data: (await res.json()) as Record<string, any> };
}
async function until<T>(probe: () => Promise<T | undefined>) {
  for (let i = 0; i < 400; i++) {
    const value = await probe();
    if (value !== undefined) return value;
    await delay(20);
  }
  throw new Error("等待 Web 状态超时");
}
async function runCases() {
  banner("DWS 本机待办", "真实子进程的参数、结果、逐笔授权及不可重发的创建");
  copyFileSync(join(REPO_ROOT, "apps/cli/src/verify/fixtures/fake-dws.mjs"), binary);
  chmodSync(binary, 0o755);
  control();
  configure();
  put("state", { writes: 0 });
  writeFileSync(join(root, "log"), "");
  const dws = (await prepareDwsTools(config))!;
  const log = () =>
    readFileSync(join(root, "log"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((x) => JSON.parse(x));
  const writes = () => read("state").writes as number;
  const only = process.argv[2];
  const group = (name: string) => {
    if (only && only !== name) return false;
    section(name);
    return true;
  };
  // 单行反例：移除 checkLeaf 的 confirmation 比对，变松的契约就会被装配。
  if (group("config")) {
    configure("read");
    const ro = (await prepareDwsTools(config))!;
    configure("read-write", "corp:missing");
    const missing = await rejects(() => prepareDwsTools(config));
    configure();
    control("unsafe-schema");
    const drift = await rejects(() => prepareDwsTools(config));
    control();
    expected(
      "仅暴露查询、缺账号及变松的确认契约拒绝装配",
      [ro.snapshots.map((s) => s.definition.name), missing, drift],
      [[today, "dws_todo_open"], true, true],
    );
  }
  // 单行反例：投影时用固定文本代替 row.title，模型下一次请求中的标题会错。
  if (group("read")) {
    const out: unknown[] = [];
    for (const mode of ["normal", "empty", "bad-count", "pagination", "permission", "missing-title", "oversize"]) {
      control(mode);
      const workspaceRoot = join(root, "read-" + mode);
      const { c, model } = newRun(
        dws,
        [
          { toolCalls: [call(today)] },
          ...(mode === "normal"
            ? [
                {
                  toolCalls: [
                    call("write_file", {
                      path: "今日待办.md",
                      content: "# 今日待办\n跟进设计",
                      artifact_role: "DELIVERABLE",
                    }),
                  ],
                },
              ]
            : []),
          done,
        ],
        human,
        workspaceRoot,
      );
      try {
        const r = await start(c);
        const next = JSON.stringify(model.requestBodies[1]);
        const dir = join(workspaceRoot, ".workagent/model-invocations");
        const audit = readdirSync(dir)
          .flatMap((d) => readdirSync(join(dir, d)).map((f) => readFileSync(join(dir, d, f), "utf8")))
          .join("");
        const body = model.requestBodies[1] as { messages: { content: { type: string; content?: string }[] }[] };
        const toolResult = body.messages
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .find((b) => b.type === "tool_result");
        const data = mode === "normal" || mode === "empty" ? JSON.parse(toolResult!.content!) : undefined;
        const projection = data ? [data.count, data.tasks[0] ?? null] : null;
        out.push([
          r.result.outcome?.kind,
          projection,
          next.includes("PRIVATE_CANARY") || audit.includes("PRIVATE_CANARY"),
          mode === "normal"
            ? audit.includes("跟进设计") &&
              readFileSync(join(workspaceRoot, "今日待办.md"), "utf8").includes("跟进设计")
            : undefined,
        ]);
      } finally {
        c.db.close();
      }
    }
    const args = log()[0];
    expected(
      "正常与空列表、失真与权限失败、摘要及审计投影",
      [out, args.argv, args.modelKeyInherited],
      [
        [
          [
            "SUCCESS",
            [
              1,
              { taskId: "t1", title: "跟进设计", due_at: new Date(1795399200000).toISOString(), status: "待办" },
            ],
            false,
            true,
          ],
          ["SUCCESS", [0, null], false, undefined],
          ...Array.from({ length: 5 }, () => ["COMPLETED_WITH_LIMITS", null, false, undefined]),
        ],
        ["todo", "+due-today", "--profile", "corp:me", "--format", "json"],
        false,
      ],
    );
    control();
  }
  if (group("open")) {
    const observations = [];
    const candidate = { taskId: "account-id", subject: "  跟进文档  $(echo local)", dueTime: 0, private: "PRIVATE_CANARY" };
    for (const mode of ["retry-read", "retry-write", "partial", "concurrent"]) {
      const isRead = mode === "retry-read";
      put("state", { writes: 0, todos: isRead ? [candidate] : [] });
      control(mode);
      const { c, model } = newRun(dws, [
        { toolCalls: [isRead ? call("dws_todo_open") : createCall()] }, done,
      ], async () => {
        // 在审批完成时模拟另一端刚提交了同名事项。
        if (mode === "concurrent") put("state", { writes: 0, todos: [candidate] });
        return { approved: true, decidedBy: "HUMAN" };
      }, join(root, mode));
      const offset = log().length;
      try {
        const { events, result } = await start(c);
        const next = JSON.stringify(model.requestBodies[1] ?? {});
        observations.push([
          result.terminal.reason, writes(), log().slice(offset).map((r) => r.argv[1]),
          next.includes(candidate.taskId), next.includes("PRIVATE_CANARY"),
          events.filter((e) => e.type === "ToolProgress").length,
        ]);
      } finally { c.db.close(); }
    }
    const query = "+get-my-tasks";
    expected("只读短暂故障重试一次，写超时停住，缺页和审批期出现同名项均零写入", observations, [
      ["COMPLETED", 0, [query, query], true, false, 1],
      ["RECOVERY_REQUIRED", 1, [query, "+remind"], false, false, 0],
      ["COMPLETED_WITH_LIMITS", 0, [query], false, false, 0],
      ["COMPLETED_WITH_LIMITS", 0, [query], false, false, 0],
    ]);
    put("state", { writes: 0 });
    control();
  }

  // 单行反例：删掉 CLI 在 AUTO 之前对 humanApproval 的 ask 分支，确认次数不符。
  if (group("cli")) {
    const counts: number[] = [];
    for (const scenario of ["DEFAULT", "CONFIRM", "AUTO", "elevated"] as const) {
      const mode: ApprovalMode = scenario === "elevated" ? "CONFIRM" : scenario;
      const input = new PassThrough();
      const output = new PassThrough();
      const lines: string[] = [];
      output.on("data", (b) => {
        lines.push(String(b));
        setImmediate(() => input.write(scenario === "elevated" && lines.length === 1 ? "a\n" : "y\n"));
      });
      const stdin = new StdinChannel({ input, output, interactive: true, onInterject: () => {} });
      const approve = interactiveApproval(
        () => mode,
        () => "SANDBOXED",
        root,
        new AbortController().signal,
        stdin,
        async () => undefined,
      );
      const turns =
        scenario === "elevated"
          ? [
              {
                toolCalls: [
                  call("write_file", { path: "elevate.txt", content: "验收", artifact_role: "INTERMEDIATE" }),
                ],
              },
            ]
          : [];
      const { c } = newRun(dws, [...turns, { toolCalls: [createCall()] }, done], approve);
      try {
        const before = writes();
        const { events } = await start(c);
        counts.push(
          lines.length,
          writes() - before,
          +events.some((e) => e.type === "ApprovalDecided" && e.payload.decidedBy === "HUMAN"),
        );
      } finally {
        stdin.close();
        c.db.close();
      }
    }
    const before = writes();
    for (const decider of [
      async () => ({ approved: false, decidedBy: "HUMAN" as const }),
      async () => ({ approved: true, decidedBy: "AUTO" as const }),
    ]) {
      const { c } = newRun(dws, [{ toolCalls: [createCall()] }, done], decider);
      try {
        await start(c);
      } finally {
        c.db.close();
      }
    }
    const noninteractive = new StdinChannel({ interactive: false, onInterject: () => {} });
    const unattended = newRun(
      dws,
      [{ toolCalls: [createCall()] }, done],
      interactiveApproval(
        () => "AUTO",
        () => "SANDBOXED",
        root,
        new AbortController().signal,
        noninteractive,
        async () => undefined,
      ),
    );
    await start(unattended.c);
    unattended.c.db.close();
    noninteractive.close();
    const timed = newRun(dws, [{ toolCalls: [createCall()] }, done], () => new Promise(() => {}));
    const timedSpec = timed.c.makeRunSpec("审批等待超时");
    timedSpec.agentSpec.approvalPolicy = { ...timedSpec.agentSpec.approvalPolicy, approvalTimeoutMs: 20 };
    await drain(timed.c.runtime.start(timedSpec));
    timed.c.db.close();
    control("dry-run");
    const preview = newRun(dws, [{ toolCalls: [createCall()] }, done]);
    const previewResult = await start(preview.c);
    preview.c.db.close();
    control();
    const zeroWrites = writes() - before;
    const noDate = newRun(dws, [{ toolCalls: [call(create, { title })] }, done]);
    const withoutDeadline = await start(noDate.c);
    noDate.c.db.close();
    const requests = log().filter((r) => r.argv[1] === "+remind");
    expected(
      "CLI 三档逐次问人、拒批和非真人授权零创建、标题作为单一参数",
      [
        counts,
        zeroWrites,
        withoutDeadline.result.outcome?.kind,
        requests.at(-1)?.argv.includes("--at"),
        previewResult.result.outcome?.kind,
        requests.every((r) => r.argv.includes(title) && r.argv.includes("--yes")),
      ],
      [[1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1], 0, "SUCCESS", false, "COMPLETED_WITH_LIMITS", true],
    );
  }
  // 单行反例：createInput 的字符判定若放过段落分隔符，审批卡和传给进程的标题就不一致。
  if (group("title")) {
    const before = writes();
    let asks = 0;
    for (const separator of ["\u2028", "\u2029", "\ud800"]) {
      const { c } = newRun(dws, [{ toolCalls: [call(create, { title: "甲" + separator + "乙" })] }, done],
        async (a) => {
          asks++;
          return human(a);
        });
      try {
        await start(c);
      } finally {
        c.db.close();
      }
    }
    expected("换行、分段及孤立代理字符不会到达审批或写入", [asks, writes() - before], [0, 0]);
  }
  // 单行反例：删掉主循环对已用 ID 的拒绝，第二笔在批结算或校验下一帧时才报错，写入已发生。
  if (group("duplicate")) {
    const states: unknown[] = [];
    for (const scenario of ["batch", "turn", "resume"]) {
      const before = writes();
      let asks = 0;
      const turns = scenario === "batch" ? [{ toolCalls: [createCall(), createCall()] }]
        : [{ toolCalls: [createCall()] }, { toolCalls: [createCall()] }];
      const { c } = newRun(dws, [...turns, done], async (a) => {
        asks++;
        return human(a);
      });
      if (scenario === "resume") control("lost");
      try {
        let r = await start(c);
        if (r.result.terminal.reason === "RECOVERY_REQUIRED") {
          control();
          r = await drain(c.runtime.resume(r.events[0]!.runId, {
            recoveryCheckpointId: r.result.terminal.recoveryCheckpointId, recoveryDecision: "CONTINUE",
          }));
        }
        const reason = r.result.terminal;
        states.push([reason.reason === "MODEL_ERROR" ? reason.error.code : reason.reason, asks, writes() - before]);
      } catch (err) {
        states.push([String(err), asks, writes() - before]);
      } finally {
        control();
        c.db.close();
      }
    }
    expected("同批、跨轮、恢复后的重复调用 ID 在审批之前被拒", states, [
      ["MODEL_DUPLICATE_TOOL_CALL_ID", 0, 0],
      ["MODEL_DUPLICATE_TOOL_CALL_ID", 1, 1],
      ["MODEL_DUPLICATE_TOOL_CALL_ID", 1, 1],
    ]);
  }
  if (group("meeting-web")) {
    const workspaceRoot = join(root, "web-meeting");
    mkdirSync(workspaceRoot);
    const registryFile = join(root, "meeting-registry.json");
    const startWeb = (turns: ScriptedTurn[]) => startService({
      workspaceRoot, registryFile, endpoint: "bailian", approvalMode: "AUTO",
      composeOverrides: { dws, modelPortOverride: new ScriptedModelPort(turns) },
    });
    const input = (path: string) => ({ ...call("read_file", { path }), toolCallId: path });
    control("lost");
    const before = writes();
    let id = "";
    const svc = await startWeb([
      { toolCalls: [input("minutes.md"), input("corrections.md")] },
      { toolCalls: [call("update_plan", { goal: "交接", reason: "讨论结束", constraints: "本人", pending: "跟进" })] },
      { toolCalls: [call("dws_todo_open")] },
      { toolCalls: [call("write_file", {
        path: "plan.md", content: "- [ ] " + title + " | " + deadline, artifact_role: "DELIVERABLE",
      })] },
      { toolCalls: [createCall()] },
    ]);
    const seen = [];
    try {
      const info = await api(svc, "/api/state");
      const request = { meeting: true, activeWorkspaceId: info.data.activeWorkspaceId };
      seen.push(info.data.service.meetingTask?.includes("minutes.md") === true,
        (await api(svc, "/api/runs", { ...request, activeWorkspaceId: "other" })).status,
        (await api(svc, "/api/runs", request)).status);
      writeFileSync(join(workspaceRoot, "minutes.md"), title);
      writeFileSync(join(workspaceRoot, "corrections.md"), deadline);
      seen.push((await api(svc, "/api/runs", { ...request, task: "覆盖预设" })).status);
      id = (await api(svc, "/api/runs", request)).data.runId;
      const card = await until(async () =>
        (await api(svc, "/api/state")).data.pending?.find((p: { kind: string }) => p.kind === "APPROVAL"));
      seen.push(card.approval.humanApproval.details.includes("标题 " + title));
      await api(svc, "/api/pending/" + card.pendingId, { kind: "APPROVAL", approved: true });
      await until(async () => (await api(svc, "/api/runs/" + id)).data.status === "RECOVERY_REQUIRED" || undefined);
    } finally { await svc.close(); }
    control();
    const second = await startWeb([done]);
    try {
      const recoveryCheckpointId = (await api(second, "/api/runs/" + id)).data.recovery.checkpointId;
      const resumed = await api(second, "/api/runs/" + id + "/resume", { recoveryCheckpointId, recoveryDecision: "CONTINUE" });
      seen.push(resumed.status);
      if (resumed.status === 200) await until(async () =>
        (await api(second, "/api/runs/" + id)).data.status === "COMPLETED" || undefined);
      seen.push(writes() - before);
      expected("会后跟进通过 Web 预检、人工批准、丢回执、重启后按原预设恢复且不重发", seen,
        [true, 409, 400, 400, true, 200, 1]);
    } finally { await second.close(); }
  }
  // 单行反例：清空写入审批卡的 details，HTTP 上可见的待办内容消失。
  if (group("web")) {
    const workspaceRoot = join(root, "web");
    mkdirSync(workspaceRoot);
    const svc = await startService({
      workspaceRoot,
      endpoint: "bailian",
      registryFile: join(root, "web-registry.json"),
      approvalMode: "AUTO",
      composeOverrides: {
        dws,
        modelPortOverride: new ScriptedModelPort([
          { toolCalls: [call(today)] },
          {
            toolCalls: [
              call("write_file", { path: "摘要.md", content: "跟进设计", artifact_role: "DELIVERABLE" }),
            ],
          },
          { toolCalls: [createCall()] },
          done,
          { toolCalls: [call(today)] },
          {
            toolCalls: [
              call("write_file", { path: "摘要.md", content: "另一工作区的摘要", artifact_role: "DELIVERABLE" }),
            ],
          },
          done,
        ]),
      },
    });
    try {
      const before = writes();
      const run = (await api(svc, "/api/runs", { task: "生成摘要并创建自己的待办" })).data.runId;
      const card = await until(async () =>
        (await api(svc, "/api/state")).data.pending?.find((p: any) => p.kind === "APPROVAL"),
      );
      const shown = card.approval.humanApproval;
      const endpoint = "/api/pending/" + card.pendingId;
      await api(svc, endpoint, { kind: "APPROVAL", approved: true });
      const duplicate = await api(svc, endpoint, { kind: "APPROVAL", approved: true });
      await until(async () => (await api(svc, "/api/runs/" + run)).data.status === "COMPLETED" || undefined);
      const second = join(root, "web-second");
      const workspace = (await api(svc, "/api/workspaces", { path: second, name: "DWS 第二工作区" })).data
        .workspace;
      await api(svc, "/api/workspaces/" + workspace.id + "/activate", {});
      const otherRun = (await api(svc, "/api/runs", { task: "在新工作区生成摘要" })).data.runId;
      await until(async () => (await api(svc, "/api/runs/" + otherRun)).data.status === "COMPLETED" || undefined);
      expected(
        "Web 在 AUTO 展示本次内容，双击只创建一次，工作区切换后文件各自落盘",
        [
          shown?.details,
          writes() - before,
          duplicate.status >= 400,
          readFileSync(join(second, "摘要.md"), "utf8"),
          readFileSync(join(workspaceRoot, "摘要.md"), "utf8"),
        ],
        [
          ["组织与账号 corp:me", "执行人 本人", "标题 " + title, "截止时间 " + deadline],
          1,
          true,
          "另一工作区的摘要",
          "跟进设计",
        ],
      );
    } finally {
      await svc.close();
    }
  }
  // 单行反例：把 run-loop 的 mustRecover 固定为 false，失联后模型会继续运行。
  if (group("unknown")) {
    const states: unknown[] = [];
    for (const mode of ["lost", "wrong-id", "wrong-title", "wrong-due", "missing-id", "undated", "unexpected-due", "conflicting-error"]) {
      control(mode === "undated" ? "wrong-id" : mode);
      const before = writes();
      const readsBefore = log().filter((r) => r.argv[1] === "+due-today").length;
      // 回读只核对带截止时间的输入时，远端意外加上的日期不会被发现。
      const write = mode === "undated" || mode === "unexpected-due" ? call(create, { title }) : createCall();
      const { c, model } = newRun(dws, [{ toolCalls: [write, call(today)] }, done]);
      try {
        const { result, events } = await start(c);
        const id = events.find((e) => e.type === "RunStarted")!.runId;
        if (result.terminal.reason !== "RECOVERY_REQUIRED") {
          states.push([result.terminal.reason, writes() - before]);
          continue;
        }
        const paused = await rejects(async () => drain(c.runtime.resume(id)));
        const { recoveryCheckpointId } = result.terminal;
        const invalid = await rejects(async () => drain(c.runtime.resume(id, { recoveryCheckpointId, recoveryDecision: "UNKNOWN" as never })));
        if (!invalid) {
          states.push(["接受了非法处置", mode]);
          continue;
        }
        const skipped = log().filter((r) => r.argv[1] === "+due-today").length === readsBefore;
        const resumed = await drain(c.runtime.resume(id, { recoveryCheckpointId, recoveryDecision: "CONTINUE" }));
        states.push([
          result.terminal.reason,
          paused,
          skipped,
          model.turnsConsumed,
          writes() - before,
          resumed.result.outcome?.kind,
        ]);
      } finally {
        c.db.close();
      }
    }
    expected(
      "失联和错误回读暂停，跳过同批后续读取，拒绝非法决策，人工继续不重发旧动作",
      states,
      Array.from({ length: 8 }, () => ["RECOVERY_REQUIRED", true, true, 2, 1, "COMPLETED_WITH_LIMITS"]),
    );
    control();
  }
  // 单行反例：恢复时让 pauseOnUncertainEffect 也拦截 REAPPROVE，前两个窗口都会误报回执失联。
  if (group("reapprove")) {
    const states: unknown[] = [];
    for (const window of ["ApprovalRequested", "ApprovalDecided", "AttemptStarted"]) {
      const work = join(root, "reapprove-" + window);
      const before = log().length;
      const { c } = newRun(dws, [{ toolCalls: [createCall()] }], human, work);
      let id: RunId | undefined;
      try {
        for await (const event of c.runtime.start(c.makeRunSpec("审批中断"))) {
          if (event.type !== window) continue;
          id = event.runId;
          break;
        }
      } finally { c.db.close(); }
      if (!id) throw new Error("未到达审批中断点 " + window);
      // 前一段已经批准时本次改为拒绝，确保旧决定不能代替这次授权。
      const approvals: boolean[] = [];
      const { c: resumed } = newRun(dws, [done], async (action) => {
        approvals.push(action.resolvedEffect.humanApproval?.details.includes("标题 " + title) === true);
        return { approved: window !== "ApprovalDecided", decidedBy: "HUMAN" };
      }, work);
      try {
        const { result } = await drain(resumed.runtime.resume(id));
        states.push([window, approvals, log().slice(before).map((r) => r.argv[1]), result.outcome?.kind ?? result.terminal.reason]);
      } finally { resumed.db.close(); }
    }
    expected("投递前必须重新审批，拒批零写入，已开始且无回执只能核实", states, [
      ["ApprovalRequested", [true], ["+get-my-tasks", "+remind", "+get"], "SUCCESS"],
      ["ApprovalDecided", [true], [], "USER_REJECTED"],
      ["AttemptStarted", [], [], "RECOVERY_REQUIRED"],
    ]);
  }
  // 单行反例：移除配对时的 RECOVERY_REQUIRED 状态变更，paired 的空决策恢复会被接受。
  if (group("crash")) {
    const seen: unknown[] = [];
    for (const window of ["receipt", "paired", "sent", "slow-read"]) {
      control(window === "paired" ? "lost" : window === "slow-read" ? "slow-read" : "normal");
      const before = writes();
      const work = join(root, "crash-" + window);
      mkdirSync(work);
      try {
        await promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          join(REPO_ROOT, "apps/cli/src/verify/workers/dws-crash.ts"),
          work,
          config,
          window,
        ]);
      } catch (e) {
        if ((e as { code: number }).code !== 72) throw e;
      }
      const id = asId<RunId>(readFileSync(join(work, "crashed-run"), "utf8"));
      // 在恢复之前读，防止恢复时追加的下一轮预算把上一轮丢失的事实遮住。
      // worker 在 slow-read 窗口冻结了 1000ms 限额，恢复端也要装配同一工具契约。
      const installed = window === "slow-read" ? { ...dws, snapshots: structuredClone(dws.snapshots) } : dws;
      if (window === "slow-read") {
        installed.snapshots.find((tool) => tool.definition.name === create)!.definition.timeoutPolicy.timeoutMs = 1000;
      }
      const { c } = newRun(installed, [done], human, work);
      const snapshot = await c.runtime.inspect(id);
      c.db.close();
      const budget = snapshot?.budgetUsage;
      const svc = await startService({
        workspaceRoot: work,
        endpoint: "bailian",
        registryFile: join(root, window + "-registry.json"),
        composeOverrides: { dws: installed, modelPortOverride: new ScriptedModelPort([done]) },
      });
      try {
        const res = await api(svc, "/api/runs/" + id + "/resume", {});
        if (res.status >= 300 && window !== "paired") throw new Error("恢复被拒绝 " + window + " HTTP " + res.status + " " + res.data.error);
        const detail = await until(async () => {
          const d = (await api(svc, "/api/runs/" + id)).data;
          return ["COMPLETED", "RECOVERY_REQUIRED", "FAILED", "CANCELLED"].includes(d.status) ? d : undefined;
        });
        if (window === "paired" && detail.status === "RECOVERY_REQUIRED") {
          await api(svc, "/api/runs/" + id + "/resume", {
            recoveryCheckpointId: detail.recovery.checkpointId, recoveryDecision: "ABORT",
          });
          await until(async () => (await api(svc, "/api/runs/" + id)).data.status === "CANCELLED" || undefined);
        }
        seen.push([res.status, detail.status, writes() - before, budget?.modelCalls, budget?.toolCalls, budget?.turns]);
      } finally {
        await svc.close();
      }
    }
    expected("回执落盘只读核实，已配对、丢回执、回读超时均暂停，各窗口保留预算且不重发", seen, [
      [200, "COMPLETED", 1, 1, 1, 1],
      [409, "RECOVERY_REQUIRED", 1, 1, 1, 1],
      [200, "RECOVERY_REQUIRED", 1, 1, 1, 1],
      [200, "RECOVERY_REQUIRED", 1, 1, 1, 1],
    ]);
    control();
  }
  // 单行反例：恢复时只比 toolId，账号、子命令或构建发生变化仍会被判匹配。
  if (group("drift")) {
    const { c } = newRun(dws, [{ toolCalls: [createCall()] }, done]);
    control("lost");
    const { events, result } = await start(c);
    if (result.terminal.reason !== "RECOVERY_REQUIRED") throw new Error("漂移夹具未触发人工核实");
    const { recoveryCheckpointId } = result.terminal;
    c.db.close();
    control();
    const id = events.find((e) => e.type === "RunStarted")!.runId;
    const refusals: boolean[] = [];
    for (const change of ["profile", "mode", "schema", "binary"]) {
      configure(change === "mode" ? "read" : "read-write", change === "profile" ? "corp:other" : "corp:me");
      control(change === "schema" ? "new-contract" : "normal");
      if (change === "binary") put("control", { commit: "new-build" });
      const changed = (await prepareDwsTools(config))!;
      const { c: current } = newRun(changed, [done]);
      try {
        refusals.push(
          await rejects(async () => drain(current.runtime.resume(id, { recoveryCheckpointId, recoveryDecision: "CONTINUE" }))),
        );
      } finally {
        current.db.close();
      }
    }
    appendFileSync(binary, "\n// changed\n");
    refusals.push(await rejects(async () => dws.assertBinary()));
    expected("账号、工具集、契约、构建或在途二进制漂移显式拒绝", refusals, [true, true, true, true, true]);
  }
}
void runVerify(runCases, ws.cleanup);

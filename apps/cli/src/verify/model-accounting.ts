/** 在真实 SDK 回环流和本地脚本模型间对照请求发送、取消与用量口径。 */
import { createServer } from "node:http";
import { CollectingTraceSink, readRunFacts, type ModelPort, type RunId } from "@workagent/harness-runtime";
import { compose } from "../compose.js";
import { closeServer } from "./fixtures/fake-provider.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { banner, fact, runVerify, ScriptedModelPort, section, tempWorkspace, verdict } from "./harness.js";

const ws = tempWorkspace();

function open(model?: ModelPort, failAudit = false, url = "http://127.0.0.1:1") {
  const trace = new CollectingTraceSink();
  const c = compose({
    workspaceRoot: ws.root, trace, modelPortOverride: model,
    preparedEndpoint: loopbackModelCatalog(ws.root, "deepseek", { deepseek: url, bailian: url }).get("deepseek"),
    approvalDecider: async () => ({ approved: false, decidedBy: "HUMAN" }),
    portOverrides: failAudit ? { modelAudit: { open() { throw new Error("模拟审计不可用"); } } } : {},
  });
  return { ...c, trace };
}

async function beforeDispatch(audit: boolean) {
  const model = new ScriptedModelPort([{ toolCalls: [], text: "不应发出", interrupted: true }]);
  const c = open(model, true);
  try {
    let id: RunId | undefined;
    const trigger = audit ? "ModelInvocationAuditFailed" : "ContextFrameCompiled";
    for await (const e of c.runtime.start(c.makeRunSpec("发送前停止"))) {
      if (e.type === trigger) {
        id = e.runId;
        c.runtime.cancel(id);
      }
    }
    const snap = (await c.runtime.inspect(id!))!;
    fact("取消点 / 调用 / 已计 / 终态", [trigger, model.turnsConsumed, snap.budgetUsage.modelCalls, snap.status]);
    // M1 去掉对应让出点的中断检查，编帧后会多一次审计，审计通知后会多一次模型调用。
    const auditOpened = c.trace.byType("ModelInvocationAuditFailed").length;
    verdict(!!id && model.turnsConsumed === 0 && !snap.modelAttempt && snap.budgetUsage.modelCalls === 0 &&
      snap.status === "CANCELLED" && auditOpened === Number(audit), "M1 " + trigger + " 取消发生在发送前，不占用调用次数");
  } finally { c.db.close(); }
}

async function partialStream(cancel: boolean, withTool = false) {
  let calls = 0;
  const tail = "未结束的回答";
  const toolId = "toolu_interrupted";
  const textIndex = withTool ? 2 : 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* 消费完整请求，避免连接提前关闭 */ }
    if (req.url?.endsWith("/count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 111 }));
      return;
    }
    calls++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "message_start", message: { role: "assistant", content: [], usage: { input_tokens: 111, output_tokens: 1 } } },
      ...(withTool ? [
        { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "核对时间" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signed-prefix" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: toolId, name: "now" } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 1 },
      ] : []),
      { type: "content_block_start", index: textIndex, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: textIndex, delta: { type: "text_delta", text: tail } },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    // 不发累计用量或 message_stop。主动取消时保持连接，另一组模拟服务端提前关闭。
    if (cancel) setTimeout(() => res.end(), 3_000).unref();
    else res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("未取得回环端口");
    const url = "http://127.0.0.1:" + address.port;
    const c = open(undefined, false, url);
    try {
      let id: RunId | undefined;
      for await (const e of c.runtime.start(c.makeRunSpec("检查流式用量"))) {
        if (e.type === "ModelStreamDelta") {
          id = e.runId;
          if (cancel) c.runtime.cancel(id);
        }
      }
      const entries = await c.ports.transcript.readAll(id!);
      const facts = readRunFacts(entries)!;
      const usage = facts.budgetUsage;
      fact("中断方式 / 用量下限 / 阶段 / 未确认次数", [cancel ? "用户取消" : "缺尾", usage.inputTokens, usage.outputTokens,
        facts.modelAttempt?.phase, usage.unconfirmedModelCalls]);
      if (withTool) {
        const blocks = entries.flatMap((e) => e.message?.content ?? []);
        const tailSeen = c.trace.byType("ModelStreamDelta").some((e) => e.payload.text === tail);
        const clean = tailSeen && !c.trace.byType("AttemptStarted").length &&
          !JSON.stringify(entries).includes(tail) && usage.unconfirmedModelCalls === 1;
        fact("工具后已见残句 / 恢复记录或交接含残句", [tailSeen, JSON.stringify(entries).includes(tail)]);
        if (!cancel) {
          // M4 让缺尾工具轮用 textOf(invocation.content) 更新交接，未执行工具的残句就会进入失败说明。
          verdict(clean && facts.finalOutcome?.kind === "FAILED" && !blocks.some((b) => b.type === "tool_call"),
            "M4 工具轮缺尾不投递，残句不进入失败交接");
          return;
        }
        const model = new ScriptedModelPort([{ toolCalls: [], text: "恢复完成" }]);
        const next = open(model, false, url);
        try {
          for await (const _ of next.runtime.resume(id!)) { /* 让恢复段正常收尾 */ }
          const body = JSON.stringify(model.requestBodies);
          const pair = blocks.filter((b) => b.type === "tool_result" && b.toolCallId === toolId && b.isError);
          fact("合成回执 / 恢复请求 / 恢复请求含残句", [pair.length, model.turnsConsumed, body.includes(tail)]);
          // M5 把中断时的配对消息改回完整 invocation.content，残句会在下一次请求中重现。
          verdict(clean && facts.finalOutcome?.kind === "CANCELLED" && pair.length === 1 &&
            blocks.some((b) => b.type === "tool_call" && b.toolCallId === toolId) &&
            model.turnsConsumed === 1 && !next.trace.byType("AttemptStarted").length &&
            body.includes("signed-prefix") && body.includes(toolId) && body.includes("NOT_STARTED") && !body.includes(tail),
            "M5 取消后原样回传推理签名和未执行的工具配对，残句不进结算或下次请求");
        } finally { next.db.close(); }
        return;
      }
      // M2 将 unconfirmedModelCalls 的扣减条件改为 unknownUsage && !usage.inputTokens，非零首帧就会被当成最终结算。
      verdict(calls === 1 && facts.finalOutcome?.kind === (cancel ? "CANCELLED" : "FAILED") &&
        facts.modelAttempt?.phase === "INTERRUPTED_UNKNOWN_USAGE" && usage.modelCalls === 1 &&
        usage.unconfirmedModelCalls === 1 && usage.inputTokens === 111 && usage.outputTokens === 1 &&
        !entries.some((e) => e.message?.origin === "MODEL"), "M2 " + (cancel ? "主动取消" : "缺尾") +
        " 只记录首帧已知用量，保留未确认标记，半截正文不进恢复消息");
    } finally { c.db.close(); }
  } finally { server.closeAllConnections(); await closeServer(server); }
}

async function summaryOnly() {
  const model = new ScriptedModelPort([
    { reasoning: "核对时间", toolCalls: [{ toolCallId: "t", name: "now", input: {} }] },
    { toolCalls: [], text: "总结" },
  ]);
  const c = open(model);
  try {
    const spec = c.makeRunSpec("总结阶段不再接受插话", { budgetOverrides: { turns: 1 } });
    spec.budgetPolicy.onExhausted = "ASK_USER";
    let id: RunId | undefined;
    for await (const e of c.runtime.start(spec)) id = e.runId;
    const checkpoint = (await c.runtime.inspect(id!))!.budget.checkpoint!;
    let attempted = false, accepted: string | undefined;
    for await (const e of c.runtime.resume(id!, {
      budgetDecision: { checkpointId: checkpoint.checkpointId, decision: "SUMMARY" },
    })) {
      if (e.type === "ModelStreamDelta") {
        attempted = true;
        accepted = c.runtime.interject(e.runId, "另有请求");
      }
    }
    const entries = await c.ports.transcript.readAll(id!);
    fact("总结时插话 / 接受 / 调用", [attempted, !!accepted, model.turnsConsumed]);
    // M3 把恢复时的 accepting 固定为 true，新插话将永远停留在收件记录中。
    verdict(attempted && !accepted && model.turnsConsumed === 2 &&
      !entries.some((e) => e.meta?.metaKind === "INTERJECTION_QUEUED") && readRunFacts(entries)?.finalOutcome?.summary === "总结",
    "M3 一次性总结不接受无法送达的插话，不发起额外模型调用");
  } finally { c.db.close(); }
}

await runVerify(async () => {
  banner("模型中断记账", "派发前取消、非零首帧与一次性总结是否分别如实记录？");
  section("A. 编帧和审计让出");
  await beforeDispatch(false);
  await beforeDispatch(true);
  section("B. SDK 与 HTTP 回环");
  await partialStream(true);
  await partialStream(false);
  section("C. 一次性总结");
  await summaryOnly();
  section("D. 闭合工具调用之后正文中断");
  await partialStream(false, true);
  await partialStream(true, true);
}, ws.cleanup);

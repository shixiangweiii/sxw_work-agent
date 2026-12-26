/** 回环 Anthropic SSE 端点；记录实际请求，各轮按给定工具序列响应。 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface FakeProvider {
  server: Server;
  baseUrl: string;
  messageBodies: unknown[];
  countBodies: unknown[];
  eventsByMessage: unknown[][];
  failNextMessage(): void;
  streamErrorNextMessage(): void;
  transportFailNextMessage(): void;
  slowNextMessage(): void;
  omitBlockStops(): void;
  /** 接下来 n 次回复都是「工具调用写到一半撞上输出上限」（I 段）。 */
  truncateNextMessages(n: number): void;
}

type FixtureTool = { name: string; input: Record<string, unknown> };

export async function startFakeProvider(
  firstTool: FixtureTool = { name: "stat", input: { path: "." } },
  ...followingTools: FixtureTool[]
): Promise<FakeProvider> {
  const script = [firstTool, ...followingTools];
  const messageBodies: unknown[] = [];
  const countBodies: unknown[] = [];
  const eventsByMessage: unknown[][] = [];
  let failNext = false;
  let streamErrorNext = false;
  let transportFailNext = false;
  let slowNext = false;
  let implicitClose = false;
  let truncateRemaining = 0;
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    if (req.url?.endsWith("/count_tokens")) {
      countBodies.push(body);
      sendJson(res, 200, { input_tokens: 13 });
      return;
    }
    if (!req.url?.endsWith("/messages")) {
      sendJson(res, 404, { error: { message: "not found" } });
      return;
    }

    messageBodies.push(body);
    if (transportFailNext) {
      transportFailNext = false;
      req.socket.destroy();
      return;
    }
    if (failNext) {
      failNext = false;
      res.setHeader("request-id", "req-audit-error");
      sendJson(res, 429, {
        type: "error",
        error: { type: "rate_limit_error", message: "provider-error-canary" },
      });
      return;
    }
    if (streamErrorNext) {
      streamErrorNext = false;
      const prefix = streamErrorPrefixEvent();
      eventsByMessage.push([prefix]);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "request-id": "req-audit-stream-error",
      });
      res.write(`event: message_start\ndata: ${JSON.stringify(prefix)}\n\n`);
      res.write(
        `event: error\ndata: ${JSON.stringify({
          type: "error",
          error: { type: "overloaded_error", message: "stream-error-canary" },
        })}\n\n`,
      );
      res.end();
      return;
    }

    const ordinal = messageBodies.length;
    const truncateThis = truncateRemaining > 0;
    if (truncateThis) truncateRemaining -= 1;
    const tool = script[ordinal - 1];
    let events = truncateThis
      ? truncatedToolUseEvents(ordinal)
      : tool
        ? toolUseEvents(tool, ordinal)
        : finalTextEvents(ordinal);
    // 关闭思考时服务端不会给工具轮补一个虚假的空推理块。同步调整 SSE block 序号。
    if (tool && !truncateThis && (body as { thinking?: { type?: string } }).thinking?.type === "disabled") {
      events.splice(1, 4);
      for (const event of events as { index?: number }[]) {
        if (event.index !== undefined) event.index--;
      }
    }
    if (implicitClose) events = events.filter((event) => (event as { type?: string }).type !== "content_block_stop");
    eventsByMessage.push(events);
    const slowThisResponse = slowNext;
    slowNext = false;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "request-id": `req-audit-${ordinal}`,
    });
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i] as Record<string, unknown>;
      res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
      if (slowThisResponse && i === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
        if (res.destroyed) return;
      }
    }
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("假 Provider 没拿到 TCP 地址");
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    messageBodies,
    countBodies,
    eventsByMessage,
    failNextMessage: () => {
      failNext = true;
    },
    streamErrorNextMessage: () => {
      streamErrorNext = true;
    },
    transportFailNextMessage: () => {
      transportFailNext = true;
    },
    omitBlockStops: () => { implicitClose = true; },
    slowNextMessage: () => {
      slowNext = true;
    },
    truncateNextMessages: (n: number) => {
      truncateRemaining = n;
    },
  };
}

/**
 * 「工具调用写到一半撞上输出上限」：tool_use 块开始了、参数 JSON 只写了半截、
 * 没有 content_block_stop，随后 stop_reason=tool_use（live 原样）。
 * 真实形态来自 2026-10-16 live `run_9862d3f92cf9`（qwen3.8-flash，out=8192）。
 */
function truncatedToolUseEvents(ordinal: number): unknown[] {
  return [
    {
      type: "message_start",
      message: {
        id: `msg_audit_trunc_${ordinal}`,
        type: "message",
        role: "assistant",
        model: "audit-fixture-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 13, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_trunc_${ordinal}`, name: "write_file", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"path\":\"report.md\",\"content\":\"很长很长" } },
    // 【定】stop_reason 用 live 里的 "tool_use"，不用 "max_tokens"。后者 ＋ 没有正文会同时命中
    // 既有的「推理吃光输出预算」那道守卫 —— 注入实测：摘掉新分支，「一直截断」那条判据照样绿，
    // 判据落在了两道守卫的重叠区。qwen3.8-flash 截断时报的恰恰是 tool_use，旧守卫看不见它。
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 8192 } },
    { type: "message_stop" },
  ];
}

function streamErrorPrefixEvent(): unknown {
  return {
    type: "message_start",
    audit_stream_prefix: "stream-prefix-canary",
    message: {
      id: "msg_audit_stream_error",
      type: "message",
      role: "assistant",
      model: "audit-fixture-model",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 13,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  };
}

function toolUseEvents(tool: FixtureTool, ordinal: number): unknown[] {
  return [
    {
      type: "message_start",
      audit_raw_canary: "raw-event-only-canary",
      message: {
        id: `msg_audit_${ordinal}`,
        type: "message",
        role: "assistant",
        model: "audit-fixture-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 13,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "reasoning-canary" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signature-canary" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "先检查目录。" } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: `toolu_audit_${ordinal}`, name: tool.name, input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
}

function finalTextEvents(ordinal: number): unknown[] {
  return [
    {
      type: "message_start",
      message: {
        id: `msg_audit_${ordinal}`,
        type: "message",
        role: "assistant",
        model: "audit-fixture-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 13,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "完成。" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

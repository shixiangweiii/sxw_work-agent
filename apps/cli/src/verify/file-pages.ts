/** 脚本模型只根据下一轮请求里的实际工具回执翻页。原文与 SQLite 在临时工作区内。 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CollectingTraceSink, MAX_RESOURCE_BYTES } from "@workagent/harness-runtime";
import { compose } from "../compose.js";
import { loopbackModelCatalog } from "./fixtures/web-model-catalog.js";
import { banner, fact, runVerify, ScriptedModelPort, tempWorkspace, verdict } from "./harness.js";

const ws = tempWorkspace();
const name = "宽行.txt";
const file = join(ws.root, name);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type Page = {
  content?: string; code?: string; sourceHash?: string; truncated?: boolean; nextStartLine?: number;
  nextLineOffset?: number; status?: string; resultRef?: string;
};

async function read(body: string, tokens: number, options: { replace?: string; offset?: number; failRedaction?: boolean } = {}) {
  writeFileSync(file, body);
  const trace = new CollectingTraceSink();
  const pages: Page[] = [];
  const costs: number[] = [];
  const endpoint = loopbackModelCatalog(ws.root, "bailian", {
    bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
  }).get("bailian");
  endpoint.contextPolicy = { ...endpoint.contextPolicy, inlineToolResultLimitTokens: tokens };
  const env = compose({
    workspaceRoot: ws.root, dbPath: ":memory:", trace, preparedEndpoint: endpoint,
    approvalDecider: async () => ({ approved: false }),
    modelPortOverride: {
      countTokens: async () => 100,
      async *invoke(request, signal, observer) {
        const { messages } = request.body as { messages: { content: { type: string; content: string }[] }[] };
        const result = messages.at(-1)?.content.findLast((part) => part.type === "tool_result");
        if (result) {
          pages.push(JSON.parse(result.content));
          costs.push(Math.ceil(result.content.length / 2.5));
          if (pages.length === 1 && options.replace) writeFileSync(file, options.replace);
        }
        const last = pages.at(-1);
        const next = last
          ? { start_line: last.nextStartLine, line_offset: last.nextLineOffset, source_hash: last.sourceHash }
          : options.offset ? { line_offset: options.offset, source_hash: hash(body) } : {};
        const toolCalls = (!last || last.truncated) && pages.length < 32
          ? [{ name: "read_file", toolCallId: "page-" + pages.length, input: { path: name, limit: 1, ...next } }] : [];
        return yield* new ScriptedModelPort([{ toolCalls, text: toolCalls.length ? "" : "结束" }])
          .invoke(request, signal, observer);
      },
    },
  });
  if (options.failRedaction) {
    const port = env.ports.redaction;
    env.ports.redaction = { redact: (raw, profile) => {
      if (raw === body) throw new Error("模拟原文脱敏失败");
      return port.redact(raw, profile);
    } };
  }
  try {
    for await (const _ of env.runtime.start(env.makeRunSpec("逐字读到末尾"))) { /* 请求形状由上面核对 */ }
    const ref = pages[0]?.resultRef;
    const stored = ref && await env.ports.resources.getTextPage(ref, { maxChars: MAX_RESOURCE_BYTES });
    return {
      pages, costs, external: trace.byType("ToolResultExternalized").length,
      saved: stored && !stored.truncated ? JSON.parse(stored.content) as Page : undefined,
    };
  } finally { env.db.close(); }
}

await runVerify(async () => {
  banner("源文件分页", "宽行与极小预算能否续读至结尾，且不混版、不拆字符、不泄漏跨页内容？");
  const body = "开头\r\n\n" + "🚲你\t\\\"".repeat(900) + "行尾\r\n末行\n";
  const { pages, costs, external } = await read(body, 800);
  fact("回执估算、外置数、逐页续读位置", JSON.stringify({
    costs, external, cursors: pages.map((p) => [p.nextStartLine, p.nextLineOffset]),
  }));
  // F1 去掉 CommonToolHandler 对 read_file.line_offset 的透传，行头重复，拼接不再匹配。
  verdict(pages.some((p) => p.nextStartLine === 3 && p.nextLineOffset! > 0) && pages.at(-1)?.truncated === false &&
    pages.every((p) => p.sourceHash === hash(body) && p.content && !/[\uD800-\uDFFF]/u.test(p.content)) &&
    pages.map((p) => p.content).join("") === body && external === 0 && costs.every((n) => n <= 800),
  "F1 从脚本模型实际请求逐页重组所有字符，包括换行、转义与代理对，按当次预算内联");

  const canary = "sk-" + "syntheticCanary".repeat(400);
  const masked = await read("前缀 " + canary + " 后缀", 500);
  // F2 将脱敏推迟到分页之后，第二页会暴露标记的后半段。
  verdict(masked.pages.map((p) => p.content).join("") === "前缀 [REDACTED:api_key] 后缀",
    "F2 连续敏感片段先整体脱敏，分页边界不会把后半段变成可见内容");

  const changed = await read("甲".repeat(8_000), 800, { replace: "乙".repeat(8_000) });
  const invalid = await read("🚲尾", 800, { offset: 1 });
  fact("换版 / 代理对中间的游标", [changed.pages.at(-1)?.code, invalid.pages.at(-1)?.code]);
  // F3 去掉 source_hash 与 sourceHash 的比较，第二次就会读到同长度的新版本。
  verdict(changed.pages.length === 2 && changed.pages[1]?.code === "TOOL_FILE_VERSION_CHANGED" &&
    invalid.pages[0]?.code === "TOOL_FILE_CURSOR_INVALID", "F3 等长改写与非法行内位置均明确拒绝");

  const huge = "长".repeat(1_100_000);
  const tiny = await read(huge, 40);
  fact("极小回执的状态与原始页游标", [tiny.pages[0]?.status, tiny.saved?.nextLineOffset]);
  // F4 把极小预算回退改为整行 render(1)，失去有界页和游标。
  verdict(tiny.external === 1 && tiny.pages[0]?.status === "EXTERNALIZED" && tiny.saved?.truncated === true &&
    tiny.saved.nextStartLine === 1 && tiny.saved.nextLineOffset === tiny.saved.content?.length &&
    !!tiny.saved.content && huge.startsWith(tiny.saved.content) && tiny.saved.sourceHash === hash(huge),
  "F4 放不下最小元数据时，引用仍能取回带版本和行内游标的有界正文");

  const failed = await read("不能作为已阅读证据的原文", 800, { failRedaction: true });
  // F5 把 settle-batch 的 redactText 绑定换回 safeDetail，失败占位文案会得到真实版本。
  verdict(failed.pages[0]?.code === "REDACTION_FAILED" && !failed.pages[0]?.sourceHash && !failed.pages[0]?.content,
    "F5 原文脱敏失败、JSON 仍可脱敏时，拒绝页面，不能让占位说明冒充已覆盖的材料");
}, ws.cleanup);

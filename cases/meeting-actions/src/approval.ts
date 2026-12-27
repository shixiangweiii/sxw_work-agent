import { createHash } from "node:crypto";
import { join } from "node:path";
import { openSingleLinkFile } from "@workagent/tools-common";
import { todoTitleKey } from "@workagent/tools-dws";
import { MAX_RESOURCE_BYTES, type ApprovalDecider, type ModelContent, type RuntimePorts } from "@workagent/harness-runtime";

const sources = ["minutes.md", "corrections.md"];
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Cursor = { line: number; offset: number };
type ReadPage = { sourceHash: string; bytes: number; totalLines: number; start: Cursor; end: Cursor };
type Version = { hash: string; bytes: number };
const compare = (a: Cursor, b: Cursor) => a.line - b.line || a.offset - b.offset;

async function fileBytes(path: string, version: Version) {
  const file = await openSingleLinkFile(path);
  try {
    if ((await file.stat()).size !== version.bytes) return;
    const bytes = await file.readFile();
    if (hash(bytes) === version.hash) return bytes;
  } finally { await file.close(); }
}

// 只解释当前 Run 中成功的 read_file 回包。外置时按类型化引用取正文，不采信预览。
async function readPage(item: Extract<ModelContent, { type: "tool_result" }>, ports: RuntimePorts): Promise<ReadPage | undefined> {
  try {
    let page = JSON.parse(item.content);
    if (page.status === "EXTERNALIZED") {
      const ref = item.resourceRefs?.find((r) => r.ref === page.resultRef);
      if (!ref) return;
      const stored = await ports.resources.getTextPage(ref.ref, { maxChars: MAX_RESOURCE_BYTES });
      if (!stored || stored.truncated || hash(stored.content) !== ref.contentHash) return;
      page = JSON.parse(stored.content);
    }
    const { sourceHash, bytes, totalLines, startLine, lineOffset, endLine, truncated, nextStartLine, nextLineOffset } = page;
    // 旧页缺行内位置，无法证明已读到行尾。越界空页和二进制警告同样不能作为审批依据。
    if (page.warning || !sourceHash || typeof truncated !== "boolean" ||
        ![bytes, totalLines, startLine, lineOffset, endLine].every(Number.isSafeInteger) ||
        startLine < 1 || lineOffset < 0 || endLine < startLine || endLine > totalLines) return;
    const start = { line: startLine, offset: lineOffset };
    const end = truncated ? { line: nextStartLine, offset: nextLineOffset } : { line: endLine + 1, offset: 0 };
    if (!Number.isSafeInteger(end.line) || !Number.isSafeInteger(end.offset) || end.offset < 0 ||
        end.line !== (end.offset ? endLine : endLine + 1) || compare(start, end) >= 0 ||
        (truncated ? end.line > totalLines : endLine !== totalLines)) return;
    return { sourceHash, bytes, totalLines, start, end };
  } catch { return; }
}

// 按 [起点, 下一游标) 合并同一版本的乱序、重叠页面。行号相同也可能在行内漏了一段。
function completeVersion(pages: ReadPage[]): Version | undefined {
  const latest = pages.at(-1);
  if (!latest) return;
  const same = pages.filter((p) => p.sourceHash === latest.sourceHash);
  let end = { line: 1, offset: 0 };
  for (const p of same.sort((a, b) => compare(a.start, b.start))) {
    if (compare(p.start, end) > 0) return;
    if (compare(p.end, end) > 0) end = p.end;
  }
  if (end.line === latest.totalLines + 1 && !end.offset) return { hash: latest.sourceHash, bytes: latest.bytes };
}

export function meetingApproval(workspace: string, ports: RuntimePorts, decide: ApprovalDecider): ApprovalDecider {
  return async (action) => {
    if (action.toolName !== "dws_todo_create_self") return decide(action);
    const refuse = (reason: string) => ({ approved: false, decidedBy: "UNDECLARED" as const, reason });
    const entries = await ports.transcript.readAll(action.runId);
    const names = new Map<string, string>();
    const facts = new Set<string>();
    const proposed = new Map<string, string>();
    const pages = new Map(sources.map((path) => ["read_file/" + path, [] as ReadPage[]]));
    const { title, due_at } = action.normalizedInput as { title: string; due_at?: string };
    let versions: (Version | undefined)[] = [];
    const batch = entries.findLast((entry) => entry.message?.content.some((c) =>
      c.type === "tool_call" && c.toolCallId === action.toolCallId));
    if (batch?.message?.content.filter((c) => c.type === "tool_call").length !== 1)
      return refuse("每次仅提交一项创建，不能与其他操作同批。");
    for (const entry of entries) for (const item of entry.message?.content ?? []) {
      if (item.type === "tool_call") {
        const previous = (item.input as { title?: unknown } | null)?.title;
        if (item.name === action.toolName && typeof previous === "string")
          proposed.set(item.toolCallId, todoTitleKey(previous));
        const path = item.name === "read_file" || item.name === "write_file"
          ? (item.input as { path?: string } | null)?.path : undefined;
        names.set(item.toolCallId, item.name + (typeof path === "string" ? "/" + path.replace(/^\.\//, "") : ""));
      }
      if (item.type !== "tool_result") continue;
      if (item.deniedByHuman && proposed.get(item.toolCallId) === todoTitleKey(title))
        return refuse("本次跟进已拒绝该标题，保持拒批状态，不得重提");
      const name = names.get(item.toolCallId);
      if (!name) continue;
      // 工具已自行处理允许的一次短暂读取重试。模型另起一次查询不能解除本轮停写。
      if (name === "dws_todo_open" && item.isError)
        return refuse("本次跟进未取得完整清单，停止创建并按待核实交接");
      const reads = pages.get(name);
      if (reads && !item.isError) {
        const page = await readPage(item, ports);
        if (page) reads.push(page);
      }
      if (name === "write_file/plan.md") {
        versions = !item.isError && facts.has("update_plan") && facts.has("dws_todo_open")
          ? [...pages.values()].map(completeVersion) : [];
      }
      if (!item.isError) facts.add(name);
    }
    if (versions.length !== sources.length || versions.some((v) => !v))
      return refuse("尚未申请人工批准。请完整读取两份材料（含所有分页）、调用 update_plan 和完整清单，再单独交付 plan.md。");
    const plan = (await ports.artifacts.listByRun(action.runId))
      .filter((a) => a.path?.replace(/^\.\//, "") === "plan.md").sort((a, b) => b.version - a.version)[0];
    if (!plan?.verified || plan.role !== "DELIVERABLE") return refuse("计划需要本轮 DELIVERABLE 核验");

    // 人在审批卡上停留期间也可能修改更正或计划。批准只对原先查验的版本有效。
    const planVersion = { hash: plan.contentHash, bytes: plan.sizeBytes };
    async function currentPlan() {
      try {
        for (const [i, source] of sources.entries()) {
          if (!await fileBytes(join(workspace, source), versions[i]!)) return;
        }
        return await fileBytes(join(workspace, "plan.md"), planVersion);
      } catch { return; }
    }
    const changed = "材料或计划已变动，未创建。重新核实最新文件并交付计划。";
    const bytes = await currentPlan();
    if (!bytes) return refuse(changed);
    const rows = bytes.toString().split(/\r?\n/).map((line) => /^- \[ \] (.+) \| (\S+)$/.exec(line.trim()))
      .filter((match) => match?.[1] === title.trim());
    const at = rows[0]?.[2];
    if (rows.length !== 1 || !at || (due_at
      ? !/(Z|[+-]\d\d:\d\d)$/.test(at) || Date.parse(at) !== Date.parse(due_at)
      : at !== "无")) return refuse("请先交付包含唯一匹配条目的计划，格式为 - [ ] 原始标题 | RFC3339截止时间");
    const decision = await decide(action);
    if (decision.approved && !await currentPlan()) return refuse(changed);
    return decision;
  };
}

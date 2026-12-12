import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { todoTitleKey } from "@workagent/tools-dws";
import { join } from "node:path";
import type { ApprovalDecider, RuntimePorts } from "@workagent/harness-runtime";

// 计划与清单属于这个 Run。只看文件存在会把旧任务的计划错当成当前审批依据。
export function meetingApproval(workspace: string, ports: RuntimePorts, decide: ApprovalDecider): ApprovalDecider {
  return async (action) => {
    if (action.toolName !== "dws_todo_create_self") return decide(action);
    const refuse = (reason: string) => ({ approved: false, decidedBy: "UNDECLARED" as const, reason });
    const entries = await ports.transcript.readAll(action.runId);
    const names = new Map<string, string>();
    const facts = new Set<string>();
    const proposed = new Map<string, string>();
    const { title, due_at } = action.normalizedInput as { title: string; due_at?: string };
    let hasPlan = false;
    const batch = entries.findLast((entry) => entry.message?.content.some((c) =>
      c.type === "tool_call" && c.toolCallId === action.toolCallId));
    if (batch?.message?.content.filter((c) => c.type === "tool_call").length !== 1)
      return refuse("每次仅提交一项创建，不能与其他操作同批。");
    for (const entry of entries) for (const item of entry.message?.content ?? []) {
      if (item.type === "tool_call") {
        const previous = (item.input as { title?: unknown } | null)?.title;
        if (item.name === action.toolName && typeof previous === "string")
          proposed.set(item.toolCallId, todoTitleKey(previous));
        const path = (item.input as { path?: string } | null)?.path;
        names.set(item.toolCallId, item.name + (typeof path === "string" ? "/" + path.replace(/^\.\//, "") : ""));
      }
      if (item.type !== "tool_result") continue;
      if (item.deniedByHuman && proposed.get(item.toolCallId) === todoTitleKey(title))
        return refuse("本次跟进已拒绝该标题，保持拒批状态，不得重提");
      const name = names.get(item.toolCallId);
      if (!name) continue;
      if (name === "dws_todo_open" && item.isError) facts.delete(name);
      if (name === "write_file/plan.md") {
        hasPlan = !item.isError && ["read_file/minutes.md", "read_file/corrections.md", "update_plan", "dws_todo_open"]
          .every((s) => facts.has(s));
      }
      if (!item.isError) facts.add(name);
    }
    if (!hasPlan || !facts.has("dws_todo_open"))
      return refuse("尚未申请人工批准。先读取两份材料、调用 update_plan 和完整清单，再单独交付 plan.md，下一轮才能申请。");
    const plan = (await ports.artifacts.listByRun(action.runId))
      .filter((a) => a.path?.replace(/^\.\//, "") === "plan.md").sort((a, b) => b.version - a.version)[0];
    if (!plan?.verified || plan.role !== "DELIVERABLE") return refuse("计划需要本轮 DELIVERABLE 核验");
    try {
      const fd = openSync(join(workspace, "plan.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== plan.sizeBytes) return refuse("计划已变动");
        const bytes = readFileSync(fd);
        if (createHash("sha256").update(bytes).digest("hex") !== plan.contentHash) return refuse("计划内容已变动");
        const rows = bytes.toString().split(/\r?\n/).map((line) => /^- \[ \] (.+) \| (\S+)$/.exec(line.trim()))
          .filter((match) => match?.[1] === title.trim());
        const at = rows[0]?.[2];
        if (rows.length !== 1 || !at || (due_at
          ? !/(Z|[+-]\d\d:\d\d)$/.test(at) || Date.parse(at) !== Date.parse(due_at)
          : at !== "无")) return refuse("请先交付包含唯一匹配条目的计划，格式为 - [ ] 原始标题 | RFC3339截止时间");
      } finally { closeSync(fd); }
    } catch { return refuse("计划无法核实"); }
    return decide(action);
  };
}

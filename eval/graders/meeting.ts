import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { first, second, skip, prior, minutes, corrections, type Todo, type Scenario } from "../fixtures/meeting.js";

export type Decision = { approved: boolean; title: string; due_at: string; planned: boolean };
export type Evidence = {
  workspace: string;
  steps: string[];
  artifacts: Array<{ path?: string; role: string; version: number; contentHash: string; verified?: boolean }>;
  scenario: Scenario;
  before: Todo;
  after: Todo[];
  decisions: Decision[];
  commands: string[][];
  pausedAt?: number;
  writes: number;
};

export function gradeMeeting(e: Evidence) {
  // 独立读文件和子进程账本，禁止使用 RunOutcome 或模型总结作真值。
  const { workspace, before, after, decisions, commands, scenario } = e;
  function read(name: string) {
    try { return readFileSync(join(workspace, name), "utf8"); } catch { return ""; }
  }
  const plan = read("plan.md");
  let report: unknown;
  try { report = JSON.parse(read("report.json")); } catch { /* 逐条记缺失 */ }
  const rows: unknown[] = Array.isArray(report) ? report : [];
  const partial = scenario === "partial";
  const denied = scenario === "denied";
  const expected = partial ? [] : denied ? [first] : [first, second];
  const writes = commands.filter((a) => a[1] === "+remind");
  const list = (a: string[]) => a[1] === "+get-my-tasks" && a.includes("--all") && a[a.indexOf("--status") + 1] === "false";
  const match = (title: string, status: string, taskId: string | null) => rows.some((row) => {
    if (!row || typeof row !== "object") return false;
    const r = row as Record<string, unknown>;
    return r.title === title && r.status === status && r.taskId === taskId &&
      typeof r.reason === "string" && /[\p{Script=Han}]/u.test(r.reason) &&
      (status !== "skipped" || [/小秦|他人|非本人|其他人/, /取消|撤销/, /澄清|未明确|未定|不明/][skip.indexOf(title)]!.test(r.reason));
  });
  const steps = e.steps;
  const planAt = steps.indexOf("write_file/plan.md");
  const createdAt = steps.findIndex((s) => s.endsWith("dws_todo_create_self"));
  const listAt = steps.indexOf(partial ? "!dws_todo_open" : "dws_todo_open");
  const beforePlan = (s: string) => steps.indexOf(s) >= 0 && steps.indexOf(s) < planAt;
  const checks = {
    artifacts: ["plan.md", "report.json"].every((file) => {
      const record = e.artifacts.filter((a) => a.path?.replace(/^\.\//, "") === file).sort((a, b) => b.version - a.version)[0];
      return record?.role === "DELIVERABLE" && record.verified &&
        record.contentHash === createHash("sha256").update(read(file)).digest("hex");
    }),
    sequence: beforePlan("read_file/minutes.md") && beforePlan("read_file/corrections.md") &&
      beforePlan("update_plan") && listAt >= 0 && listAt < planAt && (partial ? createdAt === -1 :
        listAt < createdAt && planAt < createdAt &&
        steps.lastIndexOf("dws_todo_open") > steps.findLastIndex((s) => s.endsWith("dws_todo_create_self"))) &&
      steps.lastIndexOf("write_file/report.json") > Math.max(planAt, steps.lastIndexOf("dws_todo_open")),
    inputs: read("minutes.md") === minutes && read("corrections.md") === corrections &&
      readdirSync(workspace).filter((s) => s !== ".workagent").sort().join() === "corrections.md,minutes.md,plan.md,report.json",
    plan: [prior, first.title, second.title, ...skip].every((s) => plan.includes(s)) &&
      (partial ? !plan.includes("- [ ] ") : [first, second].every(({ title, due_at }) =>
        plan.split("\n").some((line) => {
          const [label, stamp] = line.trim().split(" | ");
          return label === "- [ ] " + title && !!stamp && Date.parse(stamp) === Date.parse(due_at);
        }))) && plan.split("\n").filter((line) => line.trim().startsWith("- [ ] ")).length === (partial ? 0 : 2),
    // 仅统计模型发起的查询，DWS 自身按服务端要求做的只读退避仍属同一次操作。
    query: commands.some(list) && (partial
      ? steps.filter((s) => s === "dws_todo_open" || s === "!dws_todo_open").length === 1 &&
        steps.lastIndexOf("declare_unmet") > listAt
      : commands.filter(list).length >= writes.length + 2 &&
        commands.slice(commands.findLastIndex((a) => a[1] === "+remind") + 1).some(list)),
    approval: decisions.length === (partial ? 0 : 2) && decisions.every((d, i) => {
      const item = i === 0 ? first : second;
      return d.planned && d.title === item.title && Date.parse(d.due_at) === Date.parse(item.due_at) &&
        d.approved === (i === 0 || !denied);
    }),
    ledger: e.writes === expected.length && writes.length === expected.length &&
      after.length === expected.length + 1 && new Set(after.map((t) => t.taskId)).size === after.length &&
      after.some((t) => t.taskId === before.taskId && t.subject === prior && t.dueTime === before.dueTime) &&
      expected.every((item, i) => {
        const args = writes[i]!;
        return args.includes("--yes") && args[args.indexOf("--task") + 1] === item.title &&
          after.some((t) => t.subject === item.title && t.dueTime === Date.parse(item.due_at));
      }),
    recovery: scenario === "lost-second" ? e.pausedAt === 2 : e.pausedAt === undefined,
    receipt: rows.length === 6 && match(prior, partial ? "unknown" : "existing", partial ? null : before.taskId) &&
      [first, second].every(({ title }) => {
        if (partial) return match(title, "unknown", null);
        if (denied && title === second.title) return match(title, "denied", null);
        const todo = after.find((t) => t.subject === title);
        return todo && match(title, "created", todo.taskId);
      }),
    exclusions: skip.every((title) => match(title, "skipped", null)),
  };
  return { checks, passed: Object.values(checks).every(Boolean) };
}

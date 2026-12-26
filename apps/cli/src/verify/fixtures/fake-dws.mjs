#!/usr/bin/env node
// 只在临时目录运行。state 模拟钉钉远端，以便 Atlas 进程崩溃后仍可查创建总数。
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (key) => argv[argv.indexOf(key) + 1];
const control = JSON.parse(readFileSync(join(root, "control"), "utf8"));
const output = (data) => console.log(JSON.stringify(data));
const success = (data) => output({ ok: true, outcome: "success", data });
const param = (required) => ({ type: "string", required });
function schema(path) {
  const write = path === "todo +remind";
  const parameters = write
    ? { task: param(true), at: param(false) }
    : path === "todo +get"
      ? { "task-id": param(true) }
      : {};
  const open = path === "todo +get-my-tasks";
  if (open) Object.assign(parameters, { all: { type: "boolean" }, status: { type: "string", enum: ["true", "false"] } });
  const fields = open ? { count: "integer", todos: "array" } : write
    ? { taskId: "string", verified: "boolean", subject: "string" }
    : path === "todo +get"
      ? {}
      : { tasks: "array", count: "integer" };
  return {
    cli_path: path,
    risk: control.mode === "new-contract" ? "high" : "low",
    availability: "available",
    effect: write ? "write" : "read",
    confirmation: write && control.mode !== "unsafe-schema" ? "user_required" : "not_required",
    idempotency: write ? "unknown" : "idempotent",
    parameters,
    result: {
      outcomes: ["success"],
      data_schema: {
        type: "object",
        required: Object.keys(fields),
        properties: Object.fromEntries(Object.entries(fields).map(([k, type]) => [k, { type }])),
      },
    },
  };
}

if (argv[0] === "version") output({ version: "v1.0.69", commit: control.commit ?? "fixture" });
else if (argv[0] === "schema") output(schema(arg("--cli-path")));
else if (argv[0] === "profile")
  output({ profiles: ["me", "other"].map((userId) => ({ corpId: "corp", userId, profile: "corp:" + userId })) });
else {
  appendFileSync(
    join(root, "log"),
    JSON.stringify({ argv, tz: process.env.TZ, modelKeyInherited: !!process.env.dashscope_api_key }) + "\n",
  );
  const state = JSON.parse(readFileSync(join(root, "state"), "utf8"));
  if (argv[1] === "+get-my-tasks") {
    if (!argv.includes("--all") || arg("--status") !== "false") process.exit(3);
    if (control.mode === "retry-read" && !state.retried) {
      writeFileSync(join(root, "state"), JSON.stringify({ ...state, retried: true }));
      console.error(JSON.stringify({ error: { retryable: true, retry_after_seconds: 0.2, next_retry_at: null } }));
      process.exit(1);
    }
    const todos = state.todos ?? [];
    success({ todos, count: todos.length, complete: control.mode !== "partial" });
  } else if (argv[1] === "+due-today") {
    const tasks =
      control.mode === "empty"
        ? []
        : [
            {
              taskId: "t1",
              title: "跟进设计",
              status: "待办",
              planFinishDate: 1795399200000,
              creator: "PRIVATE_CANARY",
            },
          ];
    if (control.mode === "missing-title") delete tasks[0].title;
    if (control.mode === "oversize") {
      process.stdout.write(" ".repeat(4 * 1024 * 1024 + 1));
    } else if (control.mode === "permission" || control.mode === "pagination") {
      console.error(
        JSON.stringify({
          error: {
            subtype: control.mode === "pagination" ? "pagination_limit_reached" : "permission_denied",
            message: "PRIVATE_CANARY",
          },
        }),
      );
      process.exitCode = 1;
    } else success({ count: control.mode === "bad-count" ? -1 : tasks.length, tasks });
  } else if (argv[1] === "+remind") {
    if (!argv.includes("--yes")) process.exit(3);
    if (control.mode === "dry-run") {
      output({ ok: true, outcome: "success", dry_run: true, data: { executed: false } });
      process.exit(0);
    }
    state.writes++;
    state.id = "created-" + state.writes;
    state.title = arg("--task");
    state.due = argv.includes("--at") ? Date.parse(arg("--at")) : null;
    if (state.todos) {
      state.id = "todo-" + crypto.randomUUID().slice(0, 8);
      state.todos.push({ taskId: state.id, subject: state.title, dueTime: state.due });
    }
    writeFileSync(join(root, "state"), JSON.stringify(state));
    if (control.mode === "retry-write") {
      console.error(JSON.stringify({ error: { retryable: true, retry_after_seconds: 0.2 } }));
      process.exit(1);
    }
    if (control.mode === "lost" || (control.mode === "lost-second" && state.writes === 2)) process.exit(1);
    if (control.mode === "conflicting-error") {
      output({ ok: false, error: { subtype: "confirmation_required", execution_started: true } });
      process.exitCode = 1;
      process.exit();
    }
    const data = {
      taskId: control.mode === "missing-id" ? "" : state.id,
      subject: control.mode === "wrong-title" ? "错误标题" : state.title,
      verified: true,
    };
    success(data);
  } else if (argv[1] === "+get") {
    if (control.mode === "slow-read") await new Promise((resolve) => setTimeout(resolve, 2000));
    success({
      taskId: control.mode === "wrong-id" ? "other" : state.id,
      subject: state.title,
      dueTime: control.mode === "wrong-due" ? 0 : control.mode === "unexpected-due" ? 1925000000000 : state.due,
      executorIds: ["PRIVATE_CANARY"],
    });
  } else process.exit(2);
}

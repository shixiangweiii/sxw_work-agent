import { resolve } from "node:path";
import type { ReadScope } from "@workagent/harness-runtime";
import { BUDGET_VALUE_FLAGS, budgetFlagHelp } from "./execution-policy.js";

/** start 和 resume 都能使用的运行配置。预算只在新 Run 生效。 */
export const RUN_VALUE_FLAGS = [
  "memory-file",
  "read-scope",
  "endpoint", "mcp-config", "dws-config", "cloud-sandbox-config", "skills-dir", "approval", "sandbox", "computer", "computer-apps",
] as const;

export const MEMORY_SWITCHES = ["project-memory", "memory-write"];
export const MEMORY_HELP = "  --project-memory / --memory-file <文件.md>   按需加载项目 / 跨项目用户记忆，默认关闭\n" +
  "  --memory-write                   允许申请写回已启用的记忆，每次人工确认\n";

export function parseMemoryOptions(argv: readonly string[]) {
  for (const flag of ["memory-file", ...MEMORY_SWITCHES]) {
    if (argv.indexOf("--" + flag) !== argv.lastIndexOf("--" + flag)) throw new Error("--" + flag + " 不能重复。");
  }
  const project = argv.includes("--project-memory");
  const write = argv.includes("--memory-write");
  const file = argValue(argv, "memory-file");
  if (file !== undefined && (!file.trim() || !/\.md$/i.test(file))) throw new Error("--memory-file 需要明确的 Markdown 文件路径。");
  if (!project && !file) {
    if (write) throw new Error("--memory-write 需要 --project-memory 或 --memory-file。");
    return undefined;
  }
  return { project, write, ...(file && { userFile: resolve(file) }) };
}

interface EntryFlags {
  valueFlags: readonly string[];
  switches?: readonly string[];
  rejected?: ReadonlyMap<string, string>;
  help: string;
}

export function argValue(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function parseReadScope(argv: readonly string[]): ReadScope {
  const scope = argValue(argv, "read-scope") ?? "host";
  if ((scope !== "host" && scope !== "workspace") ||
      argv.indexOf("--read-scope") !== argv.lastIndexOf("--read-scope")) {
    throw new Error("--read-scope 仅允许一次 host 或 workspace。只约束本地文件读取工具，不限制 Shell 或 MCP。");
  }
  return scope;
}

// 目录决定哪些技能可以进入上下文。重复参数不能悄悄只取第一个，空路径也不能当作 cwd。
export function parseSkillsDir(argv: readonly string[]): string | undefined {
  const value = argValue(argv, "skills-dir");
  if (value === undefined) return;
  if (!value.trim() || argv.indexOf("--skills-dir") !== argv.lastIndexOf("--skills-dir")) {
    throw new Error("--skills-dir 只接受一个非空的已审阅技能目录。");
  }
  return resolve(value);
}

export function assertKnownArgs(argv: readonly string[], entry: EntryFlags): void {
  const values = ["workspace", ...RUN_VALUE_FLAGS, ...BUDGET_VALUE_FLAGS, ...entry.valueFlags];
  const switches = entry.switches ?? [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (!raw.startsWith("--")) throw new Error("不接受位置参数，任务内容请使用 --task 指定。");
    const name = raw.slice(2);
    const reason = entry.rejected?.get(name);
    if (reason) throw new Error(reason);
    if (switches.includes(name)) continue;
    if (!values.includes(name)) {
      const flags = [...switches, ...values].map((f) => `--${f}`).join(" ");
      throw new Error(`不认识的参数 ${raw}。\n可用：${flags}\n${entry.help}\n${budgetFlagHelp()}`);
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`参数 ${raw} 需要一个值，但${value === undefined ? "它是最后一个参数" : `后面紧跟着 ${value}`}。`);
    }
  }
}

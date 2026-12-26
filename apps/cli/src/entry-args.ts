import { resolve } from "node:path";
import { BUDGET_VALUE_FLAGS, budgetFlagHelp } from "./execution-policy.js";

/** start 和 resume 都能使用的运行配置。预算只在新 Run 生效。 */
export const RUN_VALUE_FLAGS = [
  "endpoint", "mcp-config", "dws-config", "cloud-sandbox-config", "skills-dir", "approval", "sandbox", "computer", "computer-apps",
] as const;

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

import { parseArgs } from "node:util";

// 先解析完再装配模型。显式的非法次数不能回退为付费默认值。
export function trialCount(raw: string): number {
  const count = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("试验次数必须为正安全整数");
  }
  return count;
}

export function parseArchiveTrialArgs(argv: string[]) {
  const { values, tokens } = parseArgs({ args: argv, tokens: true, options: {
    live: { type: "string" }, n: { type: "string", short: "n" }, endpoint: { type: "string" },
  } });
  const flags = tokens.filter((token) => token.kind === "option").map((token) => token.name);
  if (new Set(flags).size !== flags.length) throw new Error("评测参数不能重复指定");
  if (values.live !== undefined && values.n !== undefined) throw new Error("不能同时指定 --live 和 -n");
  return { endpoint: values.endpoint, live: values.live !== undefined, k: trialCount(values.live ?? values.n ?? "3") };
}

export function allTrialsPassed(expected: number, actual: number, passed: number): boolean {
  return actual > 0 && actual === expected && passed === actual;
}

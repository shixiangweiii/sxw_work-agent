// 仅处理已有的本地 JSONL 样本，输出范围和统计，不回显日志、标识符或解析失败的行。
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

function usage() {
  console.error("用法  node coverage.mjs --from 起始秒 --to 结束秒 --unit 单元 [--limit 采样上限] < sample.jsonl");
  process.exit(2);
}

function parameters() {
  const value = { type: "string" };
  try {
    const { values } = parseArgs({ options: { from: value, to: value, unit: value, limit: value } });
    const from = seconds(values.from);
    const to = seconds(values.to);
    const limit = values.limit === undefined ? null : seconds(values.limit);
    if (from === null || to === null || to <= from || !values.unit?.trim() ||
        (values.limit !== undefined && !limit)) usage();
    return { from, to, unit: values.unit, limit };
  } catch {
    usage();
  }
}

function seconds(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const { from, to, unit, limit } = parameters();
const observed = new Set();
const ids = new Set();
let inputRows = 0, invalidRows = 0, outsideWindow = 0, unknownUnit = 0, otherUnit = 0, matchedRows = 0;
let firstTime = null, lastTime = null;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  inputRows++;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    invalidRows++;
    continue;
  }
  const time = seconds(row?.time);
  if (time === null) {
    invalidRows++;
    continue;
  }
  if (time < from || time >= to) {
    outsideWindow++;
    continue;
  }
  const tag = row.unit ?? row.contents?.unit;
  if (typeof tag !== "string" || !tag.trim() || (row.contents?.unit != null && row.contents.unit !== tag)) {
    unknownUnit++;
    continue;
  }
  if (tag !== unit) {
    otherUnit++;
    continue;
  }
  matchedRows++;
  observed.add(time);
  if (typeof row.eventId === "string" && row.eventId.trim()) ids.add(row.eventId);
  firstTime = firstTime === null ? time : Math.min(firstTime, time);
  lastTime = lastTime === null ? time : Math.max(lastTime, time);
}

console.log(JSON.stringify({
  inputRows, invalidRows, outsideWindow, unknownUnit, otherUnit, matchedRows,
  windowSeconds: to - from, observedSeconds: observed.size, firstTime, lastTime,
  distinctEventIds: ids.size,
  reachedSampleLimit: limit === null ? null : inputRows >= limit,
  exactTotalKnown: false,
}));

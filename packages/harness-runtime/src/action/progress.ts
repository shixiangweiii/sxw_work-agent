import type { ProgressKind, ToolExecutionContext, ToolExecutionOutcome } from "../ports/index.js";

interface Update {
  note: string;
  kind: ProgressKind;
  reportedAt: number;
}

/**
 * 工具回调不能越过唯一的事件编号和脱敏出口。工具只注册一次完成回调，
 * 避免每次进度都在尚未结束的 Promise 上留下一个 race 监听器。
 */
export async function* executeWithProgress(
  execute: (report: ToolExecutionContext["onProgress"]) => Promise<ToolExecutionOutcome>,
  now: () => number,
): AsyncGenerator<Update, ToolExecutionOutcome> {
  const queue: Update[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let result: ToolExecutionOutcome | undefined;
  let failure: unknown;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const report: ToolExecutionContext["onProgress"] = (note, kind = "progress") => {
    if (closed) return;
    // 限制慢消费者的积压。保留开头与最新观察，最终结果不走此队列。
    if (queue.length >= 64) queue.pop();
    queue.push({ note: note.length > 4096 ? "进度文本超长，已省略" : note, kind, reportedAt: now() });
    notify();
  };
  void Promise.resolve().then(() => execute(report)).then(
    (value) => { result = value; },
    (error: unknown) => { failure = error; },
  ).finally(() => {
    closed = true;
    notify();
  });
  try {
    while (!closed || queue.length) {
      if (queue.length) yield queue.shift()!;
      else await new Promise<void>((resolve) => { wake = resolve; });
    }
    if (!result) throw failure;
    return result;
  } finally {
    closed = true;
  }
}

import { makeError } from "../types/error.js";
import type { PreparedAction } from "../types/tool.js";
import type { RecoveryItem } from "../types/run.js";
import type { ToolExecutionContext, ToolExecutionOutcome, ToolJobs, ToolJobSnapshot, ToolJobSpec } from "../ports/index.js";

type Report = ToolExecutionContext["onProgress"];
interface Job {
  id: string;
  action: PreparedAction;
  description: string;
  clean: (text: string) => string;
  controller: AbortController;
  startedAt: number;
  spec: ToolJobSpec;
  done: Promise<ToolExecutionOutcome>;
  result?: ToolExecutionOutcome;
  notified: boolean;
  wake?: () => void;
  report?: Report;
  offsets: [number, number];
}

function rejected(message: string): ToolExecutionOutcome {
  return {
    ok: false, output: "", sideEffectState: "NOT_STARTED",
    error: makeError({
      code: "TOOL_JOB_INVALID", category: "VALIDATION", source: "TOOL_INPUT",
      retryability: "AFTER_MODEL_CORRECTION", sideEffectState: "NOT_STARTED", safeMessage: message,
    }),
  };
}

/** 每个 Run 执行段独享。只保存受信工具的闭包，无全局 PID 表，也不能跨恢复接管旧句柄。 */
export class SegmentJobs {
  // 即使订阅方在进度事件上退出，段租约也必须覆盖普通工具的取消和回收。
  private readonly active = new Set<Promise<ToolExecutionOutcome>>();

  track(result: Promise<ToolExecutionOutcome>): Promise<ToolExecutionOutcome> {
    this.active.add(result);
    return result.finally(() => this.active.delete(result));
  }

  private readonly entries = new Map<string, Job>();

  constructor(private readonly signal: AbortSignal, private readonly steering: () => AbortSignal) {}

  list(): ToolJobSnapshot[] {
    return [...this.entries.values()].map((job) => {
      const { stdoutBytes, stderrBytes, exitCode } = job.spec.snapshot();
      return {
        id: job.id, actionId: job.action.id, description: job.description, startedAt: job.startedAt,
        timeoutMs: job.spec.timeoutMs, status: job.result ? "FINISHED" : "RUNNING",
        stdoutBytes, stderrBytes, exitCode,
      };
    });
  }

  stop(id: string): boolean {
    const job = this.entries.get(id);
    if (!job || job.result || job.controller.signal.aborted) return false;
    job.controller.abort();
    return true;
  }

  pending(): RecoveryItem[] {
    return [...this.entries.values()].map((job) => ({
      what: `后台作业 ${job.id} 未收取结果，执行段结束后句柄失效，请核对外部状态（${job.description}）`,
      jobId: job.id, actionId: job.action.id, toolCallId: job.action.toolCallId, sideEffectState: "UNKNOWN",
    }));
  }

  notifications(): string[] {
    const notices: string[] = [];
    for (const job of this.entries.values()) {
      if (!job.result || job.notified) continue;
      job.notified = true;
      notices.push(`${job.id} 已结束，请通过控制工具收取结果，核对退出状态后再下结论。`);
    }
    return notices;
  }

  async close() {
    const jobs = [...this.entries.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled([...this.active, ...jobs.map((job) => job.done)]);
    this.entries.clear();
    // 让出后可能在另一次推理或另一个工具中取消。保留诊断，不补第二个 tool_result。
    return jobs.map((job) => {
      const result = job.result!;
      const text = job.clean(result.output);
      const preview = text.length <= 4096 ? text : text.slice(0, 2048) + "\n…已省略…\n" + text.slice(-2048);
      return {
        id: job.id, toolCallId: job.action.toolCallId,
        outcome: result.error?.code ?? (result.ok ? "RETURNED" : "FAILED"), preview,
      };
    });
  }

  bind(action: PreparedAction, context: ToolExecutionContext, clean: (s: string) => string): ToolJobs {
    const collect = async (id: string, ms: number, stopping = false): Promise<ToolExecutionOutcome> => {
      const job = this.entries.get(id);
      if (!job) return rejected("句柄不存在、已收取或已失效。用 list 查看当前执行段的作业，不要自动重跑。");
      const steer = this.steering();
      job.report = context.onProgress;
      const stop = () => job.controller.abort();
      context.signal.addEventListener("abort", stop, { once: true });
      if (stopping || context.signal.aborted) stop();
      try {
        if (!stopping && !steer.aborted && !job.result && ms > 0) {
          // 插话只结束等待。取消或单步超时必须等待实际进程回收，再结算部分结果。
          await new Promise<void>((resolve) => {
            const wake = () => {
              clearTimeout(timer);
              steer.removeEventListener("abort", wake);
              job.wake = undefined;
              resolve();
            };
            const timer = setTimeout(wake, ms);
            job.wake = wake;
            steer.addEventListener("abort", wake, { once: true });
          });
        }
        if (job.controller.signal.aborted || this.signal.aborted || job.result) {
          const result = await job.done;
          this.entries.delete(id);
          return result;
        }
        const s = job.spec.snapshot();
        const [out, err] = job.offsets;
        // 在途仅交付完整行。未闭合行可能只写出半个凭据，终态沿用完整结果的脱敏出口。
        const outEnd = s.stdout.lastIndexOf("\n") + 1;
        const errEnd = s.stderr.lastIndexOf("\n") + 1;
        const stdout = clean(s.stdout.slice(out, outEnd));
        const stderr = clean(s.stderr.slice(err, errEnd));
        job.offsets = [outEnd, errEnd];
        return {
          ok: true, pendingJobId: id, sideEffectState: "UNKNOWN",
          output: JSON.stringify({
            status: "RUNNING", processId: id, elapsedMs: Date.now() - job.startedAt,
            stdout, stderr, truncated: s.truncated,
            stdoutBytes: s.stdoutBytes, stderrBytes: s.stderrBytes, partialOutput: true,
            reason: steer.aborted ? "INTERJECTION" : "YIELD",
          }),
        };
      } finally {
        context.signal.removeEventListener("abort", stop);
        job.report = undefined;
      }
    };
    return {
      list: () => this.list(),
      stop: (id) => collect(id, 0, true),
      wait: (id, ms) => collect(id, ms),
      start: async (spec, ms) => {
        if (this.entries.size >= 8) return rejected("当前执行段已有 8 个作业，请先收取结果或停止作业。");
        if (this.signal.aborted || context.signal.aborted) return rejected("执行已取消。");
        const id = String(action.id);
        const controller = new AbortController();
        const signal = AbortSignal.any([this.signal, controller.signal]);
        const job: Job = {
          id, action, controller, spec, clean, description: clean(spec.description).slice(0, 180),
          startedAt: Date.now(), notified: false, offsets: [0, 0],
          done: Promise.resolve().then(() => spec.run(signal, (note, kind) => job.report?.(note, kind)))
            .catch((): ToolExecutionOutcome => ({
              ok: false, output: "", sideEffectState: "UNKNOWN",
              error: makeError({ code: "TOOL_JOB_FAILED", source: "TOOL_HANDLER", category: "INTERNAL",
                retryability: "NEVER", sideEffectState: "UNKNOWN", safeMessage: "后台工具执行异常，请核对副作用。" }),
            })).then((result) => {
              job.result = result;
              job.wake?.();
              return result;
            }),
        };
        this.entries.set(id, job);
        return collect(id, ms);
      },
    };
  }
}

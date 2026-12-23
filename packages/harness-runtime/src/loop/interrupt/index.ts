/** 取消信号只在段内有效。插话先写入收件记录，恢复时根据已投递的 USER 消息去重。 */
import { SegmentJobs } from "../jobs.js";
import type { TranscriptEntry } from "../../types/transcript.js";

interface Interjection {
  id: string;
  content: string;
}

export class InterjectQueue {
  private wake = new AbortController();
  get signal(): AbortSignal { return this.wake.signal; }
  private items: Interjection[] = [];
  accepting = true;

  get pending() { return this.items.length > 0; }

  restore(entries: TranscriptEntry[]) {
    const queued = new Map<string, Interjection>();
    for (const { meta, message } of entries) {
      if (meta?.metaKind === "INTERJECTION_QUEUED") {
        const { id, content } = meta;
        if (typeof id !== "string" || typeof content !== "string") throw new Error("插话收件记录损坏");
        queued.set(id, { id, content });
      }
      if (message?.origin === "USER" && message.interjectionId) queued.delete(message.interjectionId);
    }
    for (const item of queued.values()) this.push(item);
  }

  push(item: Interjection): void {
    this.items.push(item);
    this.wake.abort();
  }

  /** 排空并返回。调用方负责落盘。 */
  drain(): Interjection[] {
    const out = this.items;
    this.items = [];
    if (out.length) this.wake = new AbortController();
    return out;
  }
}

/**
 * Run 级中断控制器。
 *
 * 【定】取消通过单个 AbortController 传播，signal 传给所有 Port 调用。
 * 一个 Run 一个 controller —— 不要为每一步新建，否则取消传不下去。
 */
export class RunInterrupts {
  paused = false;
  delegation?: import("../../budget/delegation.js").DelegationSession;
  private readonly controller = new AbortController();
  readonly interjections = new InterjectQueue();
  readonly jobs = new SegmentJobs(this.controller.signal, () => this.interjections.signal);

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get aborted(): boolean {
    return this.controller.signal.aborted;
  }

  cancel(reason = "用户取消"): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort(new DOMException(reason, "AbortError"));
  }

  /**
   * 给单步加超时，但共享 Run 级取消。
   *
   * 等待就是 await —— 没有 Durable Timer，进程死了所有等待一起死，
   * 这与「进程死了 Run 就结束」是一致的（V05 §18.6）。
   */
  stepSignal(timeoutMs: number): AbortSignal {
    return AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeoutMs)]);
  }
}

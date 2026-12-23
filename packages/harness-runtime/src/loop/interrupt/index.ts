/**
 * 中断机制（V05 §9.1）。
 *
 * 三种中断，三种机制，全都不持久化：
 *
 *   Cancel           单个 AbortController          立即，协作式
 *   Interject        进程内队列                    每轮迭代开始处排空
 *   Approval 决策     审批回调的 await              Action 执行前
 *
 * 「不持久化」是消息级恢复的直接推论：进程死了 Run 就结束，
 * 恢复时读 transcript 重来。队列里没排空的东西不是事实。
 *
 * 没有 Pause / Unpause —— 产品上的「暂停」实现为 cancel() ＋ 稍后 resume()。
 */

import { SegmentJobs } from "../jobs.js";

/**
 * 进程内插话队列。
 *
 * 【定】已排空并落盘为消息的才是事实，队列里的不是。
 * 因此 drain() 之后调用方必须先把它们落盘再进内存 messages（不变量 5）。
 *
 * 以唯一 ID 关联发送回执和已提交消息，避免相同文本相互误认。
 */
interface Interjection {
  id: string;
  content: string;
}

export class InterjectQueue {
  private wake = new AbortController();
  get signal(): AbortSignal { return this.wake.signal; }
  private items: Interjection[] = [];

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

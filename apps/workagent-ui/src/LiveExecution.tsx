import { useEffect, useState } from "react";
import { LoaderCircle, Square, Terminal } from "lucide-react";
import type { UiJob, UiRunDetail, UiToolActivity } from "../../web-api.js";
import { runPath } from "./api.js";
import { toolTitle, type RunAction } from "./RunActions.js";

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 60 ? Math.floor(seconds / 60) + " 分 " + seconds % 60 + " 秒" : seconds + " 秒";
}

function StopJob({ runId, job, act }: { runId: string; job: UiJob; act: RunAction }) {
  const [stopping, setStopping] = useState(false);
  async function stop() {
    setStopping(true);
    try {
      await act(runPath(runId) + "/stop-job", { jobId: job.id });
    } catch {
      // act 已提示失败。如进程仍在运行，允许再次停止。
      setStopping(false);
    }
  }
  return <button type="button" className="rv-danger" title={"仅停止此进程 " + job.id + "，任务继续执行"}
    disabled={stopping} onClick={stop}><Square size={10} />{stopping ? "正在停止" : "停止进程"}</button>;
}

/** 只订阅在途时钟。预算仍来自落盘快照，进度/心跳严格区分，不据此推断完成度。 */
export function LiveExecution({ detail, act, waiting, streaming }: {
  detail: UiRunDetail; act: RunAction; waiting: boolean; streaming: boolean;
}) {
  const tool = waiting ? undefined : detail.timeline.findLast((e): e is UiToolActivity =>
    e.kind === "TOOL_ACTIVITY" && !!e.attempt && e.status === undefined && e.result === undefined && !e.rejected);
  const attempt = tool?.attempt;
  const ticking = !!attempt || detail.jobs.some((j) => j.status === "RUNNING");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  if (!attempt && !detail.jobs.length) {
    return !waiting && !streaming ? <div className="rv-working" role="status">
      <LoaderCircle size={15} />正在处理…
    </div> : null;
  }
  // 首次让出前，同一进程已经有句柄，合并展示，避免将前台操作又计入后台。
  const current = detail.jobs.find((job) => job.actionId === attempt?.actionId);
  const timeout = current?.timeoutMs ?? attempt?.timeoutMs;
  return <section className="rv-live" aria-label="执行动态">
    {tool && attempt && <div className="rv-live-row" data-testid="active-attempt">
      <div className="rv-live-title">
        <LoaderCircle size={15} />
        <strong>{toolTitle(tool.toolName)}</strong>
        <span data-testid="attempt-clock">已用 {duration(now - attempt.startedAt)}</span>
        {!!timeout && <span>{current ? "进程超时" : "步骤超时"} {duration(timeout)}</span>}
        {current?.status === "RUNNING" && <StopJob key={current.id} runId={detail.runId} job={current} act={act} />}
      </div>
      {(attempt.description || current?.description) && <p>{attempt.description || current?.description}</p>}
      {attempt.progress && <p aria-live="polite">{attempt.progress.note}</p>}
      <div className="rv-live-meta">
        {attempt.output && <span>{attempt.output.note}</span>}
        {attempt.progress && <span>{duration(now - attempt.progress.at)}前报告进展</span>}
        {attempt.heartbeatAt !== undefined && <span>{duration(now - attempt.heartbeatAt)}前收到心跳</span>}
      </div>
    </div>}
    {detail.jobs.filter((job) => job !== current).map((job) =>
      <div key={job.id} className="rv-live-row" data-testid="active-job">
        <div className="rv-live-title">
          <Terminal size={15} />
          <strong>{job.status === "RUNNING" ? "后台进程" : "已结束 · 待收取"}</strong>
          {job.status === "RUNNING" && <>
            <span>已用 {duration(now - job.startedAt)} · 进程超时 {duration(job.timeoutMs)}</span>
            <StopJob runId={detail.runId} job={job} act={act} />
          </>}
          {job.exitCode !== undefined && <span>退出码 {job.exitCode}</span>}
        </div>
        <p>{job.description}</p>
        <div className="rv-live-meta">
          <code>{job.id}</code>
          <span>已输出 {job.stdoutBytes.toLocaleString()} 字节 · 错误流 {job.stderrBytes.toLocaleString()} 字节</span>
        </div>
      </div>)}
  </section>;
}

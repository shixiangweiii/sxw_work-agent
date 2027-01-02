import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { UiConversation, UiRunDetail, UiStateResponse } from "../../web-api.js";
import { api, currentId, errorText, newTaskUrl, runPath, token } from "./api.js";

// 流式正文只通知当前对话。侧栏、设置和历史任务都不需要订阅每个增量。
function createStream() {
  const listeners = new Set<() => void>();
  let current = { runId: "", text: "" };
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    append(runId: string, chunk: string) {
      if (!chunk) return;
      current = { runId, text: current.runId === runId ? current.text + chunk : chunk };
      for (const listener of listeners) listener();
    },
    clear() {
      if (!current.text) return;
      current = { runId: "", text: "" };
      for (const listener of listeners) listener();
    },
  };
}

// 只订阅正在执行的任务，浏览另一条对话时也能接到审批通知。
// SSE 只负责流式文本与失效通知，完成状态和交付结论以服务投影为准。
export function useWorkspace() {
  const [state, setState] = useState<UiStateResponse>();
  const [error, setError] = useState("");
  const [id, setId] = useState(currentId);
  const [stream] = useState(createStream);
  const [disconnected, setDisconnected] = useState(false);
  const latest = useRef<Promise<UiStateResponse | undefined> | undefined>(undefined);
  const workspace = useRef("");
  const active = state?.runs.find((r) => r.liveInThisProcess)?.runId;
  const conversation = state?.conversations.find((c) => c.id === id);

  const navigate = useCallback((next?: UiConversation, replace = false) => {
    const url = newTaskUrl(next);
    if (url.href !== location.href) {
      if (replace) history.replaceState(null, "", url);
      else history.pushState(null, "", url);
    }
    setId(next?.id || "");
  }, []);

  const refresh = useCallback(() => {
    // 表单提交与 SSE / 焦点刷新可能同时请求。过时的调用方也等最新响应，
    // 避免提交已经成功却因自己的响应被丢弃而留在空白页。
    const request: Promise<UiStateResponse | undefined> = api<UiStateResponse>("/api/state").then((next) => {
      if (latest.current !== request) return latest.current;
      // 静态资源可以在服务运行中被重新构建。旧服务会忽略长任务参数，必须先核对契约。
      if (!next.preferences?.execution || !next.service?.budgetVersion ||
          typeof next.service.longGuardFailures !== "boolean" || !next.service.onBudgetExhausted) {
        setState(undefined);
        setError("工作台已更新，请在终端重启 npm run ui 并打开新链接。");
        return undefined;
      }
      if (workspace.current && next.activeWorkspaceId !== workspace.current) navigate(undefined, true);
      workspace.current = next.activeWorkspaceId;
      setState(next);
      setError("");
      return next;
    }, (e) => {
      if (latest.current !== request) return latest.current;
      setError(errorText(e));
      return undefined;
    });
    latest.current = request;
    return request;
  }, [navigate]);

  useEffect(() => {
    const reload = () => { void refresh(); };
    function pop() {
      setId(currentId());
      reload();
    }
    reload();
    window.addEventListener("popstate", pop);
    window.addEventListener("focus", reload);
    window.addEventListener("pageshow", reload);
    // 包括另一标签页或检查器发起的任务，失去 SSE 时也能看见终态。
    const poll = setInterval(() => { if (!document.hidden) reload(); }, active ? 3500 : 12000);
    return () => {
      clearInterval(poll);
      window.removeEventListener("popstate", pop);
      window.removeEventListener("focus", reload);
      window.removeEventListener("pageshow", reload);
    };
  }, [refresh, active]);

  useEffect(() => {
    setDisconnected(false);
    stream.clear();
    if (!active) return;
    const es = new EventSource(runPath(active) + "/events?tail=2000&t=" + encodeURIComponent(token));
    let timer: number | undefined;
    let closed = false;
    let cursor = -1;
    let delta = "";
    let flush: number | undefined;
    function schedule() {
      if (closed || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 180);
    }
    es.onopen = () => { if (!closed) setDisconnected(false); };
    es.onerror = () => {
      if (!closed) setDisconnected(true);
      schedule();
    };
    es.onmessage = (message) => {
      if (closed) return;
      const event = JSON.parse(message.data);
      if (event.sequence <= cursor) return;
      cursor = event.sequence;
      if (event.type === "ModelStreamDelta") {
        delta += event.payload.text;
        if (flush === undefined) flush = window.setTimeout(() => {
          flush = undefined;
          const chunk = delta;
          delta = "";
          if (!closed) stream.append(active, chunk);
        }, 50);
      } else {
        clearTimeout(flush);
        flush = undefined;
        delta = "";
        stream.clear();
        schedule();
      }
    };
    es.addEventListener("pending", schedule);
    es.addEventListener("RunPaused", schedule);
    return () => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(flush);
      es.close();
    };
  }, [active, refresh, stream]);

  return { state, error, disconnected, active, stream, conversation, navigate, refresh };
}

export function useRunDetails(state: UiStateResponse, task?: UiConversation) {
  const [limit, setLimit] = useState(8);
  const [details, setDetails] = useState(new Map<string, UiRunDetail>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const ids = task?.runIds.slice(-limit) ?? [];
  const current = ids.at(-1);
  const fetching = useRef(new Set<string>());
  const lifetime = useRef(new AbortController());

  // 父组件以项目和会话为 key 隔离缓存。每次执行单独提交，旧记录的慢响应或
  // 读取失败不能阻止本次审批出现。当前执行在途时合并通知，完成后再读一次。
  const versions = useRef(new Map<string, number>());
  const rows = useRef(state.runs);
  useLayoutEffect(() => { rows.current = state.runs; }, [state.runs]);
  const dirty = useRef(new Set<string>());
  useEffect(() => {
    const controller = lifetime.current;
    return () => controller.abort();
  }, []);
  // 每个 Run 独立扩大窗口。一次展开请求与 SSE 刷新重叠时，重读仍使用最新窗口。
  const turnLimits = useRef(new Map<string, number>());
  const [expanding, setExpanding] = useState(new Set<string>());
  const load = useCallback(async (id: string) => {
    const signal = lifetime.current.signal;
    if (fetching.current.has(id)) {
      dirty.current.add(id);
      return;
    }
    fetching.current.add(id);
    try {
      do {
        dirty.current.delete(id);
        const turns = turnLimits.current.get(id) ?? 40;
        // 每次重拉只认请求发出前的版本，不能把在途期间更新的版本标记为已读取。
        const row = rows.current.find((run) => run.runId === id);
        const detail = await api<UiRunDetail>(runPath(id) + "?recentTurns=" + turns, { signal });
        if (signal.aborted) return;
        if (row) versions.current.set(id, row.updatedAt);
        setDetails((prev) => new Map(prev).set(id, detail));
        setErrors((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
      } while (dirty.current.has(id));
    } catch (e) {
      if (!signal.aborted) setErrors((prev) => new Map(prev).set(id, errorText(e)));
    } finally {
      fetching.current.delete(id);
      if (!signal.aborted) setExpanding((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, []);
  useEffect(() => {
    // 空闲轮询和窗口恢复焦点时复核当前任务。磁盘漂移与内存诊断变化不一定写入 runs。
    const idle = !state.runs.some((run) => run.liveInThisProcess);
    for (const id of [...ids].reverse()) {
      const cached = details.get(id);
      const row = state.runs.find((run) => run.runId === id);
      if (!cached || cached.liveInThisProcess || row?.liveInThisProcess ||
          (row && (row.status !== cached.status || versions.current.get(id) !== row.updatedAt)) ||
          (id === current && (idle || errors.has(id)))) {
        void load(id);
      }
    }
  }, [state, task, limit, load]);

  const loadSteps = useCallback((id: string) => {
    turnLimits.current.set(id, (turnLimits.current.get(id) ?? 40) + 80);
    setExpanding((prev) => new Set(prev).add(id));
    void load(id);
  }, [load]);

  return {
    revision: details,
    loadSteps, expanding,
    loaded: ids.flatMap((id) => details.get(id) ?? []),
    loadError: Array.from(errors.values()).join(" · "),
    current,
    more: (task?.runIds.length ?? 0) > ids.length,
    loadMore: () => setLimit((n) => n + 8),
  };
}

export function useFollowScroll(change: unknown, delta: string) {
  const ref = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [away, setAway] = useState(false);
  function scrollDown() {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
    following.current = true;
    setAway(false);
  }
  function onScroll() {
    const node = ref.current;
    if (!node) return;
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 68;
    setAway(!following.current);
  }
  useLayoutEffect(() => {
    if (following.current) scrollDown();
  }, [change, delta]);
  return { ref, onScroll, away, scrollDown };
}

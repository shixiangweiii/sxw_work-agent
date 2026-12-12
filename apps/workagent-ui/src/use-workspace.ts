import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { UiConversation, UiRunDetail, UiStateResponse } from "../../web-api.js";
import { api, currentId, errorText, newTaskUrl, runPath, token } from "./api.js";

// 只订阅正在执行的任务，浏览另一条对话时也能接到审批通知。
// SSE 只负责流式文本与失效通知，完成状态和交付结论以服务投影为准。
export function useWorkspace() {
  const [state, setState] = useState<UiStateResponse>();
  const [error, setError] = useState("");
  const [id, setId] = useState(currentId);
  const [stream, setStream] = useState({ runId: "", text: "" });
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
    setStream({ runId: "", text: "" });
    if (!active) return;
    const es = new EventSource(runPath(active) + "/events?tail=2000&t=" + encodeURIComponent(token));
    let timer: number | undefined;
    let closed = false;
    let cursor = -1;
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
        setStream((s) => ({ runId: active, text: (s.runId === active ? s.text : "") + event.payload.text }));
      } else {
        setStream({ runId: active, text: "" });
        schedule();
      }
    };
    es.addEventListener("pending", schedule);
    return () => {
      closed = true;
      clearTimeout(timer);
      es.close();
    };
  }, [active, refresh]);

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
  const dirty = useRef(new Set<string>());
  useEffect(() => {
    const controller = lifetime.current;
    return () => controller.abort();
  }, []);
  // 每个 Run 独立扩大窗口。一次展开请求与 SSE 刷新重叠时，重读仍使用最新窗口。
  const turnLimits = useRef(new Map<string, number>());
  const [expanding, setExpanding] = useState(new Set<string>());
  async function load(id: string) {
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
        const detail = await api<UiRunDetail>(runPath(id) + "?recentTurns=" + turns, { signal });
        if (signal.aborted) return;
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
  }
  useEffect(() => {
    for (const id of [...ids].reverse()) {
      const cached = details.get(id);
      if (!cached || cached.liveInThisProcess || (id === current && !["COMPLETED", "FAILED"].includes(cached.status))) {
        void load(id);
      }
    }
  }, [state, task, limit]);

  function loadSteps(id: string) {
    turnLimits.current.set(id, (turnLimits.current.get(id) ?? 40) + 80);
    setExpanding((prev) => new Set(prev).add(id));
    void load(id);
  }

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

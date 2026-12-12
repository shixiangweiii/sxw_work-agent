import type { UiConversation, UiWorkspace } from "../../web-api.js";

// 一次性入口凭据不随任务链接传播，检查器在同一标签页复用这份会话。
const entry = new URL(location.href);
export const token = entry.searchParams.get("t") || sessionStorage.getItem("atlas_token") || "";
if (entry.searchParams.has("t")) {
  sessionStorage.setItem("atlas_token", token);
  entry.searchParams.delete("t");
  history.replaceState(null, "", entry);
}

export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(path, {
    method: options.method || "GET",
    signal: options.signal,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(options.body),
    cache: "no-store",
  });
  if (res.status === 401) throw new Error("本地会话已失效，请用终端最新打印的 Atlas 链接重新打开。");
  if (!res.ok) {
    const message = await res.text();
    let reason: string;
    try { reason = JSON.parse(message).error; } catch { reason = message; }
    throw new Error(reason || "请求失败（" + res.status + "）");
  }
  return res.json();
}

export function projectName(project: UiWorkspace) {
  return project.name === ".workagent-workspace" ? "默认项目" : project.name;
}

export function newTaskUrl(conversation?: UiConversation) {
  const url = new URL("/", location.origin);
  if (conversation) url.searchParams.set("conversation", conversation.id);
  return url;
}

export function currentId() {
  return new URL(location.href).searchParams.get("conversation") || "";
}

export const runPath = (id: string) => "/api/runs/" + encodeURIComponent(id);
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

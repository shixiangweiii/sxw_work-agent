import type { ContextMessage } from "../types/transcript.js";

/**
 * 停止交接和后续追问共用。只认配对关系和 Runtime 落盘的句柄，不从不可信正文解析引用。
 * 工具返回可能是拒绝、让出或非零退出。即使有回执，也不能替用户断言调查完成。
 */
export function contextProgress(messages: ContextMessage[], stopIndexRef?: string): string | undefined {
  const pending = new Map<string, string>();
  const recent: string[] = [];
  const resources: string[] = [];
  let index: string | undefined;
  let pairs = 0;
  for (const message of messages) {
    if (message.origin === "RUNTIME") {
      // 新索引含上一份索引的引用。只传最新入口，避免历史变长时交接也无限增长。
      index = message.recoveryIndexRefs?.at(-1) ?? index;
      continue;
    }
    for (const block of message.content) {
      if (message.origin === "MODEL" && block.type === "tool_call") {
        // 被拒绝的未知工具名也来自模型，不能让任意长的请求跨 Run 进入交接。
        const name = /^[\w.-]{1,128}$/.test(block.name) ? block.name : "未识别工具";
        pending.set(block.toolCallId, `第 ${message.turn} 轮 ${name}`);
      }
      if (message.origin !== "TOOL" || block.type !== "tool_result") continue;
      const label = pending.get(block.toolCallId);
      if (!label) continue;
      pending.delete(block.toolCallId);
      pairs++;
      recent.push(label);
      if (recent.length > 3) recent.shift();
      for (const resource of block.resourceRefs ?? []) {
        if (resource.kind !== "text") continue;
        resources.push(`第 ${message.turn} 轮 ${resource.ref}`);
        if (resources.length > 3) resources.shift();
      }
    }
  }
  if (!pairs && !index && !stopIndexRef) return undefined;
  const lines = ["工具进展仅供参考，执行结果和任务完成情况仍需核实。"];
  if (pairs) lines.push(`当前记录中有 ${pairs} 对工具调用与回执。最近记录为${recent.join("、")}。`);
  if (resources.length) lines.push(`可用 read_resource 按需读取近期文本资源（${resources.join("、")}）。`);
  if (stopIndexRef) lines.push(`本段停止前的回执索引为 ${stopIndexRef}，可用 read_resource 按需读取。`);
  if (index) lines.push(`较早记录的恢复索引为 ${index}，可用 read_resource 读取。`);
  return lines.join("\n");
}

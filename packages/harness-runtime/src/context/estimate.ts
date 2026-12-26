import type { ModelContent } from "../types/context.js";
import { renderToolResultForModel } from "../types/resource.js";

/** 和编帧、计数回退使用同一套文本估算。活图按端点公式单独计入。 */
export function estimateContent(c: ModelContent): number {
  switch (c.type) {
    case "text":
    case "reasoning":
      return Math.ceil(c.text.length / 2.5);
    case "tool_call":
      return Math.ceil((c.name.length + 2 + (JSON.stringify(c.input)?.length ?? 0)) / 2.5);
    case "tool_result":
      return Math.ceil(renderToolResultForModel(c.content, c.resourceRefs).length / 2.5);
  }
}

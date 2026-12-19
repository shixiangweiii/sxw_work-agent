import type { ContextMessage } from "../types/transcript.js";
import type { SkillActivation, SkillSnapshot, SkillUsage } from "../types/skill.js";

/** 只接受配对成功的工具结果和 Runtime 自己的压缩快照。文本永远不能触发加载。 */
export function modelSkills(messages: ContextMessage[]): SkillActivation[] {
  const skills: SkillActivation[] = [];
  for (const message of messages) {
    if (message.origin === "RUNTIME" && message.retainedSkills) skills.push(...message.retainedSkills);
    if (message.origin !== "TOOL") continue;
    for (const block of message.content) {
      if (block.type === "tool_result" && !block.isError && block.skillActivation) {
        skills.push(block.skillActivation);
      }
    }
  }
  return skills;
}

export function skillUsage(
  catalog: SkillSnapshot[],
  explicit: SkillActivation[],
  messages: ContextMessage[],
): SkillUsage {
  return {
    available: catalog.map(({ name, digest }) => ({ name, digest })),
    active: [
      ...explicit.map(({ name, digest }) => ({ name, digest, source: "user" as const })),
      ...modelSkills(messages).map(({ name, digest }) => ({ name, digest, source: "model" as const })),
    ],
  };
}

/** 包版本覆盖正文与配套资源。目录快照不保存未激活的正文或主机路径。 */
export interface SkillSnapshot {
  name: string;
  description: string;
  digest: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
}

/** 已脱敏的完整指导。来源由持久化位置决定，不能由模型或 YAML 指定。 */
export interface SkillActivation {
  name: string;
  digest: string;
  text: string;
}

export interface SkillUsage {
  available: Pick<SkillSnapshot, "name" | "digest">[];
  active: Array<Pick<SkillActivation, "name" | "digest"> & { source: "user" | "model" }>;
}

export const MAX_ACTIVE_SKILL_CHARS = 48_000;

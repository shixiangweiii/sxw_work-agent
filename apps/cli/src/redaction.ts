import { makeError, type RedactionOutcome, type RedactionPort, type ToolDefinition } from "@workagent/harness-runtime";

// 先匹配整段 Bearer，避免内部的 sk- 片段被先替换、留下其他字符。
const STANDARD_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-ant-[A-Za-z0-9._+/-]{16,}=*/g, "anthropic_key"],
  [/\bsk-[A-Za-z0-9._+/-]{16,}=*/g, "api_key"],
];
const STRICT_PATTERNS: Array<[RegExp, string]> = [
  ...STANDARD_PATTERNS,
  // 邮箱只从连续本地部分的起点尝试，避免在长路径的每个标点后重扫同一段。
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "email"],
  [/\b[A-Za-z0-9]{32,}\b/g, "high_entropy"],
  [/\b1[3-9]\d{9}\b/g, "cn_mobile"],
  [/\b\d{17}[\dXx]\b/g, "cn_id"],
];

export class SimpleRedaction implements RedactionPort {
  redact(raw: string, profile: ToolDefinition["redaction"]): RedactionOutcome {
    if (profile.profile === "NONE") {
      return { ok: true, text: raw, report: { fieldsRedacted: [], bytesRedacted: 0 } };
    }
    try {
      const fields: string[] = [];
      let bytes = 0;
      const mask = (value: string, name: string) => {
        if (!fields.includes(name)) fields.push(name);
        bytes += Buffer.byteLength(value, "utf8");
        return "[REDACTED:" + name + "]";
      };
      // 只匹配同一行。认证头允许短令牌，普通文本要求至少 16 个字符（含 Base64 填充）。
      let text = raw.replace(/\bBearer[ \t]+([A-Za-z0-9._~+/-]*[A-Za-z0-9_~+/-]=*)/gi,
        (value: string, token: string, offset: number) => {
          if (token.length < 16 && !/\bAuthorization["']?[ \t]*:[ \t]*["']?$/i.test(raw.slice(Math.max(0, offset - 256), offset))) return value;
          return mask(value, "bearer_token");
        });

      const patterns = profile.profile === "STRICTEST" ? STRICT_PATTERNS : STANDARD_PATTERNS;
      for (const [re, name] of patterns) {
        if (name === "email" && !text.includes("@")) continue;
        text = text.replace(re, (m) => mask(m, name));
      }

      // 【定】RedactionReport 记录字段与字节数，不记录被脱敏的内容本身。
      return { ok: true, text, report: { fieldsRedacted: fields, bytesRedacted: bytes } };
    } catch (err) {
      return {
        ok: false,
        text: "",
        report: { fieldsRedacted: [], bytesRedacted: 0 },
        error: makeError({
          code: "REDACTION_FAILED",
          source: "TOOL_HANDLER",
          category: "REDACTION",
          retryability: "NEVER",
          sideEffectState: "UNKNOWN",
          safeMessage: `脱敏失败，拒绝原样保存：${String((err as Error).message).slice(0, 120)}`,
        }),
      };
    }
  }
}

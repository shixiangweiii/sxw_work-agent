import { makeError, type RedactionOutcome, type RedactionPort, type ToolDefinition } from "@workagent/harness-runtime";

export class SimpleRedaction implements RedactionPort {
  redact(raw: string, profile: ToolDefinition["redaction"]): RedactionOutcome {
    if (profile.profile === "NONE") {
      return { ok: true, text: raw, report: { fieldsRedacted: [], bytesRedacted: 0 } };
    }
    try {
      const fields: string[] = [];
      let bytes = 0;
      let text = raw;

      const strictest = profile.profile === "STRICTEST";
      const patterns: Array<[RegExp, string]> = [
        [/\bsk-ant-[A-Za-z0-9._-]{16,}\b/g, "anthropic_key"],
        [/\bsk-[A-Za-z0-9._-]{16,}\b/g, "api_key"],
        [/\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi, "bearer_token"],
        ...(strictest
          ? ([
              [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "email"],
              // 高熵串：32 位以上的连续字母数字。会误伤 hash 与 UUID，
              // 那正是「最严」这一档接受的代价。
              [/\b[A-Za-z0-9]{32,}\b/g, "high_entropy"],
              [/\b1[3-9]\d{9}\b/g, "cn_mobile"],
              [/\b\d{17}[\dXx]\b/g, "cn_id"],
            ] as Array<[RegExp, string]>)
          : []),
      ];

      /**
       * `fieldsToRedact`：工具可以点名「这些字段一定要打」。
       * 它在阶段 1 有声明、零消费 —— 声明了却不生效比不声明更危险，
       * 因为工具作者会以为自己已经保护过了。
       */
      for (const field of profile.fieldsToRedact ?? []) {
        const re = new RegExp(`("${field}"\\s*:\\s*)"[^"]*"`, "g");
        text = text.replace(re, (m: string, head: string) => {
          if (!fields.includes(field)) fields.push(field);
          bytes += Buffer.byteLength(m, "utf8") - Buffer.byteLength(head, "utf8");
          return `${head}"[REDACTED:${field}]"`;
        });
      }

      for (const [re, name] of patterns) {
        text = text.replace(re, (m) => {
          if (!fields.includes(name)) fields.push(name);
          bytes += Buffer.byteLength(m, "utf8");
          return `[REDACTED:${name}]`;
        });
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

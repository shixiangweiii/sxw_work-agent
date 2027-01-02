/**
 * 前台验收使用真实回环服务、SQLite、SSE、对话及审批。只有模型按请求内容回答，
 * 不读取网络。仅自动验收可选启用固定的本地慢命令，演示入口不提供 shell。
 */
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  ModelInvocationResult,
  ModelPort,
  ModelRequest,
  ModelStreamEvent,
} from "@workagent/harness-runtime";
import { startService } from "../../../../workagent-service/src/server.js";
import { DEFAULT_TOOLS } from "../../compose.js";
import { makeUsage, tempWorkspace } from "../harness.js";
import { loopbackModelCatalog } from "./web-model-catalog.js";

export const minutes = "整理本周会议纪要";
export const followup = "上一份纪要的首要行动是什么？";
export const filename = "会议行动项.md";
export const memoryRevision = "修订后的项目术语甲\n金额采用统一口径乙";
const report = [
  "# 设计评审会议行动项",
  "",
  "- [ ] 周三前完成样品复核",
  "- [ ] 周四确认包装物料",
  "- [ ] 周五提交上线清单",
].join("\n");

type Block = { type: string; text?: string; name?: string; content?: string; is_error?: boolean };

class WorkspaceModel implements ModelPort {
  private sequence = 0;

  constructor(private readonly slowCommand: boolean) {}

  async countTokens(): Promise<number> {
    return 150;
  }

  async *invoke(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelStreamEvent, ModelInvocationResult> {
    // 断言续聊时不能让替身记住上一次调用，必须从本轮的真实模型请求中取证。
    const { messages } = request.body as { messages: { role: string; content: Block[] }[] };
    const blocks = messages.flatMap((m) => m.content);
    const last = blocks.at(-1);
    const previous = blocks.findLast((b) => b.type === "tool_use")?.name;
    const task = last?.text ?? "";
    const toolCalls: ModelInvocationResult["toolCalls"] = [];
    const call = (name: string, input: unknown) => {
      toolCalls.push({ name, input, toolCallId: "browser_" + ++this.sequence });
    };
    let text: string;
    if (this.slowCommand && blocks.some((b) => b.text?.includes("长命令动态测试"))) {
      const result = blocks.findLast((b) => b.type === "tool_result")?.content ?? "";
      if (!previous) {
        text = "";
        call("run_shell", {
          command: "printf sample; sleep 30", description: "等待本地样本", timeout_ms: 60_000, yield_time_ms: 25_000,
        });
      } else if (previous === "run_shell" && result.includes("INTERJECTION")) {
        text = "已收到补充说明，继续观察原进程。";
        call("manage_process", { action: "wait", process_id: JSON.parse(result).processId });
      } else {
        text = result.includes("TOOL_SHELL_CANCELLED") ? "进程已停止，本轮继续。" : "未收到单进程停止回执。";
      }
    // 第一次写入后停在人工接手处，便于第二个视图观察并撤销临时授权。
    } else if (blocks.some((b) => b.text?.includes("临时批准测试"))) {
      if (!previous) {
        text = "准备第一次写入。";
        call("write_file", { path: "first.txt", content: "第一次" });
      } else if (previous === "request_handoff") {
        text = "准备第二次写入。";
        call("write_file", { path: "second.txt", content: "第二次" });
      } else if (blocks.filter((b) => b.type === "tool_use" && b.name === "write_file").length === 1) {
        text = "请确认继续。";
        call("request_handoff", { instructions: "请核对", expected_completion: "确认继续" });
      } else {
        text = "两次写入已处理。";
      }
    } else if (task === "申请修订项目记忆") {
      const memory = blocks.find((b) => b.text?.startsWith("[MEMORY_PROJECT "))?.text;
      if (!memory) throw new Error("缺少项目记忆快照");
      const { contentHash } = JSON.parse(memory.slice(memory.indexOf("\n") + 1));
      text = "";
      call("update_memory", { scope: "project", base_hash: contentHash, content: memoryRevision, reason: "更新项目术语" });
    } else if (previous === "update_memory") {
      text = last?.is_error ? "修订未通过" : "修订已核实";
    } else if (previous === "write_file") {
      text = last?.is_error ? "写入未完成，请检查操作记录。" :
        "整理了 **3 项行动**，首要任务是样品复核。\n\n" +
        "| 截止时间 | 行动项 |\n| --- | --- |\n| 周三 | 复核样品 |\n| 周四 | 确认包装物料 |\n| 周五 | 提交上线清单 |";
    } else if (previous === "ask_user") {
      text = "请核实最终文件名。";
      call("request_handoff", { instructions: "请核实最终文件名", expected_completion: "确认文件名称无误" });
    } else if (previous === "request_handoff") {
      text = "已收到确认，按所选格式继续。";
    } else if (task.includes(followup)) {
      text = JSON.stringify(messages).includes("样品复核") ? "首要行动是复核样品。" : "当前对话没有纪要。";
    } else if (task.includes("会议纪要") || task.includes("会议记录")) {
      text = "我已提取会议中的行动项，准备把它们写入项目目录。";
      call("write_file", { path: filename, content: report, artifact_role: "DELIVERABLE" });
    } else if (task.includes("确认偏好")) {
      text = "需要先确认输出格式。";
      call("ask_user", { question: "希望使用哪种格式？", options: "用 Markdown\n用纯文本" });
    } else {
      text = "已完成本次整理。\n\n- 汇总项目进展和本周重点\n- 标记待确认的事项\n- 准备好下一步工作清单";
    }
    for (const chunk of text.match(/[\s\S]{1,9}/gu) ?? []) {
      if (signal.aborted) break;
      yield { type: "text_delta", text: chunk };
      await sleep(40);
    }
    return {
      content: [
        // 与真实 DeepSeek profile 走同一条 VERBATIM_REQUIRED 校验。
        { type: "reasoning", text: "fixture-only", signature: "" },
        { type: "text", text },
        ...toolCalls.map((c) => ({ type: "tool_call" as const, ...c })),
      ],
      toolCalls,
      stopReason: toolCalls.length ? "tool_use" : "end_turn",
      usage: makeUsage(150, 40),
      interrupted: signal.aborted,
    };
  }
}

export async function workspaceFixture(endpoint: "deepseek" | "bailian" = "bailian", slowCommand = false, withMemory = false) {
  const { root, cleanup } = tempWorkspace();
  const service = await startService({
    workspaceRoot: join(root, "日常办公"),
    registryFile: join(root, "workspaces.json"),
    endpoint,
    modelCatalog: loopbackModelCatalog(root, endpoint, {
      bailian: "http://127.0.0.1:1", deepseek: "http://127.0.0.1:1",
    }, { textOnly: true }),
    approvalMode: "CONFIRM",
    composeOverrides: {
      ...(withMemory && { memory: { project: true, userFile: join(root, "用户偏好.md"), write: true } }),
      modelPortOverride: new WorkspaceModel(slowCommand),
      tools: DEFAULT_TOOLS.filter((t) => ["write_file", "ask_user", "request_handoff"].includes(t.definition.name)
        || (slowCommand && ["run_shell", "manage_process"].includes(t.definition.name))),
    },
  }).catch((err) => {
    cleanup();
    throw err;
  });
  return {
    service,
    root,
    async seed() {
      service.workspaces.savePreferences({ ...service.workspaces.preferences(), theme: "system", projectRoot: root });
      for (const name of ["设计与研究", "个人知识库"]) service.workspaces.create(join(root, name));
      service.host.setApprovalMode("DEFAULT");
      for (const task of ["汇总客户反馈", "十二月工作周报", minutes]) {
        await service.host.startRun(task);
        const deadline = Date.now() + 10_000;
        while (service.host.hasLiveRun()) {
          if (Date.now() > deadline) throw new Error("演示任务超时");
          await sleep(50);
        }
      }
      service.host.setApprovalMode("CONFIRM");
    },
    async close() {
      try {
        await service.close();
      } finally {
        cleanup();
      }
    },
  };
}

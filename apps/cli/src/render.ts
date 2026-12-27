/**
 * 事件流的终端渲染。
 *
 * CLI 与阶段 4 Web UI 是两个并存入口。这里负责让终端也看见安全、恢复、
 * 预算和交付物事实；不能依赖 Web 投影替终端补话。
 */

import type { RunEvent, RunSnapshot } from "@workagent/harness-runtime";
import { contextDiagnostic } from "./context-diagnostics.js";
import { stripUnsafeDisplayChars } from "./execution-policy.js";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const RESET = "\x1b[0m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";

/**
 * 「当前是否正在流式输出」。
 *
 * ── M-9：为什么它可以是模块级的（也为什么要写清楚）────────────────────
 *
 * 早期评审把它记成「模块级可变状态」；那个担心是对的形状但结论要限定：
 * 它描述的是**这个进程的这一个终端**的光标位置 —— 一个进程只有一个 stdout，
 * 所以「谁在流式输出」天然是进程级的，不是 Run 级的。
 *
 * 真正的风险不是并发 Run（CLI 一次只跑一个），而是**忘记收尾**：
 * 流式输出到一半去打一行别的，光标还停在行内，输出就串了。
 * 所以关键不在于把它挪进对象里，而在于**每一个会打断流的地方都调
 * `finishRendering()`** —— 审批提问、E-3 的降级提示、最终收尾都调了。
 *
 * 【定】要给 CLI 之外的消费方复用渲染时，必须先把它变成 renderer 实例上的
 * 字段。在那之前，把这个约束写下来比搬一次代码更有用。
 */
let streaming = false;

export function renderGoal(goal: NonNullable<RunSnapshot["goal"]>): void {
  finishRendering();
  const label = { ACTIVE: "执行中", PAUSED: "已暂停", BLOCKED: "受阻", COMPLETE: "已达成", UNMET: "未达成" };
  console.log(`目标 · ${label[goal.status]} (${goal.status}) · 自动续跑 ${goal.continuations} 次`);
  console.log("  " + stripUnsafeDisplayChars(goal.objective));
  const stepLabel = { completed: "已完成", in_progress: "执行中", pending: "待办", blocked: "受阻" };
  for (const step of goal.steps ?? []) {
    console.log(`  [${stepLabel[step.status]}] ${stripUnsafeDisplayChars(step.step)}`);
  }
  if (goal.reason) console.log("  原因 · " + stripUnsafeDisplayChars(goal.reason));
  if (goal.evidence) console.log("  模型报告 · " + stripUnsafeDisplayChars(goal.evidence));
  goal.sources?.forEach((row, i) => console.log(`  工作回执 ${i + 1} · ` +
    stripUnsafeDisplayChars(row.map(({ ref, tool }) => ref + " " + tool).join("、"))));
}

export function renderEvent(e: RunEvent): void {
  const tag = (s: string, color = CYAN): string => `${color}[${s}]${RESET}`;

  // 流式文本要连续输出，遇到非 delta 事件先收尾换行
  if (e.type !== "ModelStreamDelta" && streaming) {
    process.stdout.write("\n");
    streaming = false;
  }

  switch (e.type) {
    case "RunStarted":
      console.log(
        `${tag("RunStarted")} endpoint=${e.payload.endpointId} model=${e.payload.modelId}\n` +
          `${DIM}任务：${stripUnsafeDisplayChars(e.payload.task)}${RESET}`,
      );
      break;

    case "TurnStarted":
      console.log(`\n${tag(`Turn ${e.payload.turn}`, BOLD)}`);
      break;

    case "ContextFrameCompiled":
      if (e.payload.skills?.active.length) {
        console.log("  已激活技能 " + e.payload.skills.active.map((s) =>
          `$${s.name}@${s.digest.slice(0, 8)}（${s.source === "user" ? "用户点名" : "模型选择"}）`).join("、"));
      }
      console.log(
        `${DIM}  ContextFrame: ${e.payload.items} 项 / ${e.payload.totalTokens} tokens ` +
          `（固定开销 ${e.payload.fixedOverheadTokens}）${e.payload.compacted ? " [已压缩]" : ""}` +
          ` · ${e.payload.source} / ${e.payload.accuracy} · 输入上限 ${e.payload.hardLimit}` +
          (e.payload.fallbackReason ? ` · 回退原因 ${e.payload.fallbackReason}` : "") + RESET,
      );
      break;

    case "ContextPressure":
    case "ContextCompactionEvaluated":
    case "ContextCompactionCompleted":
      console.log(`${tag("Context", YELLOW)} ${contextDiagnostic(e)}`);
      break;

    case "ToolResultBudgetEvaluated":
      // 逐条正常回执留在 Trace；只主动显示受限、外置和异常回执。
      if (e.payload.reason !== "INLINE" || e.payload.externalized || e.payload.indexed || e.payload.failure) {
        console.log(`  ${DIM}${contextDiagnostic(e)}${RESET}`);
      }
      break;

    case "ContextCompacted":
      console.log(
        `${tag("Compact", YELLOW)} 释放 ${e.payload.freedTokens} tokens；` +
          `移出 ${e.payload.removedMessageCount} 条消息 / ${e.payload.removedToolResultCount} 条工具结果` +
          (e.payload.recoveryIndexRef ? `；索引 ${e.payload.recoveryIndexRef}` : "") +
          `：${e.payload.reason}`,
      );
      break;

    case "ModelStreamDelta":
      if (!streaming) {
        process.stdout.write(`${DIM}  «${RESET}`);
        streaming = true;
      }
      process.stdout.write(e.payload.text);
      break;

    case "ModelInvocationCompleted": {
      const u = e.payload.usage;
      console.log(
        `${DIM}  模型返回 ${e.payload.toolCallCount} 个 tool call，` +
          `stop=${e.payload.stopReason}，${e.payload.durationMs}ms\n` +
          `  usage: in=${u.inputTokens} out=${u.outputTokens} ` +
          `cacheRead=${u.cacheReadInputTokens ?? 0} → billed=${u.billedInputTokens}${RESET}`,
      );
      break;
    }

    case "ActionBatchPlanned":
      console.log(
        `${tag("ActionBatch")} ${e.payload.callCount} 个 call，模式 ${e.payload.mode}`,
      );
      break;

    case "ActionProposed":
      console.log(`  ${DIM}→${RESET} ${e.payload.toolName}  ${DIM}${e.payload.effect}${RESET}`);
      break;

    case "ActionRejected":
      console.log(`  ${RED}✗${RESET} 拒绝（${e.payload.stage}）：${e.payload.reason}`);
      break;

    case "AttemptStarted":
      console.log(`  ${DIM}执行 ${e.payload.toolName}（${e.payload.actionId}）${e.payload.description ?? ""}${RESET}`);
      break;

    case "ApprovalRequested":
      console.log(`  ${YELLOW}?${RESET} 需要确认：${e.payload.reason}`);
      break;

    case "ApprovalDecided":
      console.log(
        `  ${e.payload.approved ? `${GREEN}✓${RESET} 已批准` : `${RED}✗${RESET} 已拒绝`}` +
          (e.payload.reason ? `：${e.payload.reason}` : ""),
      );
      break;

    case "AttemptCompleted":
      if (e.payload.status === "YIELDED") {
        console.log(`  ${YELLOW}↻${RESET} 已交还控制权，作业待收取 · ${e.payload.durationMs}ms`);
        break;
      }
      console.log(
        `  ${e.payload.status === "SUCCEEDED" ? `${GREEN}✓${RESET}` : `${RED}✗${RESET}`} ` +
          `${e.payload.status}  ${DIM}副作用=${e.payload.sideEffectState}  ${e.payload.durationMs}ms${RESET}`,
      );
      break;

    case "VerificationCompleted":
      if (e.payload.status === "SKIPPED") break;
      console.log(
        `  ${e.payload.status === "PASSED" ? `${GREEN}✓${RESET}` : `${RED}✗${RESET}`} ` +
          `Verification${e.payload.required ? "（必需）" : ""}：${e.payload.detail}`,
      );
      break;

    case "ActionBatchSettled":
      console.log(
        `${tag("Settled")} ${e.payload.resultCount}/${e.payload.callCount} 有 result` +
          (e.payload.resultCount === e.payload.callCount
            ? ` ${GREEN}✓${RESET}`
            : ` ${RED}← 违反不变量 8${RESET}`),
      );
      break;

    case "InterjectionAccepted":
      console.log(`${tag("插话", YELLOW)} ${e.payload.content}`);
      break;

    case "ToolProgress":
      console.log(`  ${DIM}进展：${e.payload.note}${RESET}`);
      break;

    case "InteractionRequested":
      console.log(`${tag("等待接管", YELLOW)} ${e.payload.toolName}：${e.payload.detail}`);
      break;

    case "InteractionCompleted":
      console.log(
        `${tag("接管结束", e.payload.answered ? GREEN : YELLOW)} ` +
          (e.payload.answered ? "已收到人的应答" : "没有收到人的应答"),
      );
      break;

    case "ToolResultExternalized":
      console.log(
        `${tag("大结果外置")} ${e.payload.toolName} → ${e.payload.ref} ` +
          `(${e.payload.sizeBytes}B / ≈${e.payload.approxTokens} tokens)`,
      );
      break;

    case "ToolResourceRefsExternalized":
      console.log(
        `${tag("ResourceRefs 外置")} ${e.payload.toolName} → ${e.payload.indexRef} ` +
          `(${e.payload.resourceCount} refs / 外置前 ≈${e.payload.approxTokensBefore} tokens)`,
      );
      break;

    case "ResourceStored":
      console.log(
        `${tag("Resource")} ${e.payload.toolName} → ${e.payload.ref} ` +
          `${e.payload.kind}/${e.payload.mediaType} ${e.payload.sizeBytes}B ` +
          `${DIM}${e.payload.redactionDisposition}${RESET}`,
      );
      break;

    case "ResourcePersistenceFailed":
      console.log(
        `${tag("Resource 失败", RED)} ${e.payload.toolName}/${e.payload.label}：${e.payload.reason}`,
      );
      break;

    case "ArtifactRegistered":
      console.log(
        `${tag("产物登记")} ${e.payload.logicalId} v${e.payload.version} ` +
          `${e.payload.role}/${e.payload.kind}` +
          (e.payload.sourceResourceRef
            ? ` ${DIM}来源 Resource：${e.payload.sourceResourceRef}${RESET}`
            : ""),
      );
      break;

    case "ArtifactVerified":
      console.log(
        `${tag("产物检查", e.payload.ok ? GREEN : RED)} ${e.payload.artifactId}：` +
          `${e.payload.ok ? "通过" : "失败"}（${e.payload.checksRun.join(", ") || "无适用检查器"}）` +
          ` ${e.payload.detail}`,
      );
      break;

    case "LoopContinued": {
      const transition = e.payload.transition;
      if (transition.reason === "INPUT_LIMIT_RECOVERY") {
        console.log(tag("输入超窗", YELLOW), "模型端拒绝输入，正在检查能否缩小上下文后重试。");
      } else if (transition.reason === "GOAL_CONTINUATION") {
        console.log(tag("目标续跑 " + transition.count, YELLOW), stripUnsafeDisplayChars(transition.detail));
      } else {
        console.log(`${DIM}  ↻ continue: ${transition.reason}${RESET}`);
      }
      break;
    }

    case "BudgetCheckpointSaved":
    case "BudgetExtensionRequested":
      console.log(tag(e.type === "BudgetCheckpointSaved" ? "已保存进度" : "等待追加预算", YELLOW),
        e.payload.checkpointId, e.payload.blocked.join(", "));
      break;
    case "BudgetExtensionGranted":
    case "BudgetExtensionDeclined":
    case "BudgetModeChanged":
      console.log(tag("用户预算决策"), e.payload.decision, e.payload.increments ?? "");
      break;
    case "BudgetExecutionResumed":
      console.log(tag("预算续跑"), e.payload.checkpointId, "版本", e.payload.revision);
      break;
    case "BudgetHardLimitReached":
      console.log(
        `${tag("预算硬墙", RED)} ${e.payload.axis}: ${e.payload.used} / ${e.payload.limit}`,
      );
      break;

    case "BudgetSoftLimitReached":
      console.log(
        `${tag("预算软限", YELLOW)} ${e.payload.axis}: ${e.payload.used} / ${e.payload.limit} ` +
          `（${Math.round(e.payload.ratio * 100)}%）`,
      );
      break;

    case "ProgressWarning":
      console.log(
        `${tag("进展提醒", YELLOW)} 每 ${e.payload.cycleLength} 批操作重复一次，已提示模型换一种策略。`,
      );
      break;

    case "NoProgressDetected":
      if (e.payload.idle) {
        console.log(tag("无进展", RED), `已连续 ${e.payload.repeats} 批没有取得有效工作回执。`);
        break;
      }
      console.log(
        `${tag("无进展", RED)} ${e.payload.cycleLength} 批一轮，重复 ${e.payload.repeats} 次，末批 ${e.payload.toolName} ` +
          `(${e.payload.inputDigest})`,
      );
      break;

    case "RecoveryResolved":
      console.log(
        `${tag("恢复决策", YELLOW)} ${e.payload.recoveryCheckpointId} · ${e.payload.decision} · ${e.payload.items} 项` +
          (e.payload.note ? `：${stripUnsafeDisplayChars(e.payload.note)}` : ""),
      );
      break;

    case "RuntimeErrorOccurred": {
      const err = e.payload.error;
      console.log(
        `${tag("Error", RED)} ${err.code}  ${DIM}${err.source}/${err.category}/` +
          `${err.retryability}/副作用=${err.sideEffectState}${RESET}\n  ${err.safeMessage}`,
      );
      break;
    }

    case "ModelInvocationAuditFailed":
      console.error(
        `${tag("审计写入失败", RED)} invocation=${e.payload.invocationId} ` +
          `stage=${e.payload.stage}\n  ${e.payload.message}\n` +
          `  ${YELLOW}模型调用与 Run 已继续执行；该调用的 sidecar 不完整。${RESET}`,
      );
      break;

    case "EndpointBehaviorDrift":
      console.log(
        `${tag("端点漂移", RED)} ${e.payload.field}\n` +
          `  声明 ${e.payload.declared} / 实际 ${e.payload.observed} → ${e.payload.disposition}`,
      );
      break;

    case "ResumeStarted":
      console.log(
        `${tag("Resume", YELLOW)} 从 sequence ${e.payload.fromSequence} 重建了 ` +
          `${e.payload.rebuiltMessages} 条消息`,
      );
      break;

    case "ResumeUnpairedToolUse":
      console.log(
        `  ${YELLOW}!${RESET} 未配对 tool_use ${e.payload.toolCallId}（${e.payload.toolName}）` +
          ` → 分支 ${e.payload.branch}`,
      );
      break;

    case "InteractionResumed":
      console.log(
        `${tag("恢复接管", YELLOW)} 重新处理等待中的工具：` +
          `${e.payload.pendingToolUses.join(", ") || "（无）"}`,
      );
      break;

    case "ResumeExternalToolsUnverifiable":
      console.log(
        `${tag("外部工具状态未核验", RED)} ${e.payload.toolNames.join(", ") || "（无）"}` +
          "\n  工具声明未漂移，但外部会话身份与状态仍无法核对。",
      );
      break;

    case "RecoveryRequired":
      console.log(`${tag("RECOVERY_REQUIRED", RED)} ${e.payload.recoveryCheckpointId} · ${e.payload.items} 项需要人工确认`);
      break;

    case "LoopTerminated":
      console.log(
        `${tag("LoopTerminated", e.payload.outcome.kind === "SUCCESS" ? GREEN : YELLOW)} ` +
          `${e.payload.terminal.reason} → ${e.payload.outcome.kind}`,
      );
      break;

    default: {
      const exhaustive: never = e;
      return exhaustive;
    }
  }
}

export function finishRendering(): void {
  if (streaming) {
    process.stdout.write("\n");
    streaming = false;
  }
}

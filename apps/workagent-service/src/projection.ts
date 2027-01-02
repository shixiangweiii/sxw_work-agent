/**
 * Layer 2 投影器（V05 §23）。**纯函数，无 IO，无状态。**
 *
 * ══════════════════════════════════════════════════════════════════════
 * 【定】投影只做**合并与转述**，不做推算（阶段 4 不得绕过 #6）。
 *
 * 界面上的每一个数字都必须能指回一个 RunEvent 或一条 transcript 条目。
 * 理由是 `main.ts` 的 `readLastBudget` 早就写过的那一条：
 * 「凑出来的数和权威副本万一对不上，事后没人分得清哪个是对的」。
 * 白盒界面把这条从建议升成硬约束 —— 一个会自己算的白盒不是白盒，
 * 它是第二个事实来源。
 *
 * ── 决 5：两条轨道都不够，必须合并 ─────────────────────────────────────
 *
 *   只看事件流：有循环迁移、预算、审批、验证、产物；
 *               **没有工具入参**（`ActionProposed` 只有 toolName / effect），
 *               **没有工具结果原文**（`AttemptCompleted` 只有 status / 时长）。
 *   只看 transcript：有入参、结果、模型正文；
 *               **没有循环迁移**，没有 stopReason / usage / 帧构成。
 *
 * 能把两条对齐的**只有 D-2 那条统一序列**。阶段 2 把 D-2 列为「不做会污染后续、
 * 事后收不回来」的开工前置，理由写的是「§23.2 的 Layer 2 投影游标没法收拾」——
 * 这个文件就是那个投影，那条前置在这里第一次有了消费者。
 *
 * 合并因此只是一次 `sort by sequence`。**如果当初两条轨道各有一个计数器，
 * 这个文件写不出来** —— 那不是「难写一点」，是根本无法定序。
 * ══════════════════════════════════════════════════════════════════════
 */

import {
  RUN_FACTS_META_KIND,
  type ModelContent,
  type ResumableRunFacts,
  type RunEvent,
  type TranscriptEntry,
} from "@workagent/harness-runtime";
import { contextDiagnostic } from "../../cli/src/context-diagnostics.js";
import type {
  UiApproval,
  UiSource,
  UiArtifact,
  UiAssistantMessage,
  UiBudgetUsage,
  UiInteraction,
  UiModelCall,
  UiModelFrame,
  UiSystemNotice,
  UiToolActivity,
  UiTranscriptEntry,
  UiTurn,
  UiUserMessage,
} from "../../web-api.js";

export interface ProjectionInput {
  entries: TranscriptEntry[];
  events: RunEvent[];
}

// ═══════════════════════════════════════════════════════════ 时间线

/** 两条轨道按序号合并，重复投影及前缀投影中共有条目的 ID 必须稳定。 */
export function projectTimeline(input: ProjectionInput): UiTranscriptEntry[] {
  const out = new Map<string, UiTranscriptEntry>();
  /** actionId → toolCallId。只有 `ActionProposed` 同时带这两个。 */
  const actionToCall = new Map<string, string>();
  const touch = (
    toolCallId: string,
    seq: number,
    at: number,
    /**
     * 【定】建条目的人要说清楚**自己是哪条轨道**。
     *
     * 这里原本写死 `"EVENT"`，只有 assistant 的 tool_call 分支会改写成
     * TRANSCRIPT。于是一条由 **tool_result 先创建**的活动（前段 transcript 缺失、
     * 或 compact 之后只剩结果时的现实形态）会带着 `track: "EVENT"` 与一个
     * **transcript 的序号** —— 而 `web-api.ts` 专门声明了两条轨道的证据等级
     * 不同。标错的字段比没有这个字段更糟。
     */
    track: UiSource["track"],
  ): UiToolActivity => {
    const id = `tool:${toolCallId}`;
    const existing = out.get(id) as UiToolActivity | undefined;
    if (existing) return existing;
    const created: UiToolActivity = {
      id,
      kind: "TOOL_ACTIVITY",
      // 【定】锚点是**发起**那一刻的序号，不是完成时刻 —— 时间线要按
      // 「什么时候开始的」排，否则一个跑了 5 分钟的工具会跳到后面几轮里。
      source: { track, sequence: seq },
      at,
      toolCallId,
      toolName: "(未知)",
      progress: [],
    };
    out.set(id, created);
    return created;
  };

  // ── 轨道一：transcript（入参、结果原文、模型正文）
  let firstUserTextSeen = false;
  for (const e of sorted(input.entries)) {
    if (e.kind === "ACTION_FACT" && e.meta?.metaKind === "JOB_CLOSED") {
      const { toolCallId, outcome, preview } = e.meta;
      if (typeof toolCallId === "string" && typeof outcome === "string" && typeof preview === "string") {
        touch(toolCallId, e.sequence, e.createdAt, "TRANSCRIPT").jobCloseout = { outcome, preview };
      }
    }
    if (e.kind !== "MESSAGE" || !e.message) continue;
    const m = e.message;
    const seq = e.sequence;

    if (m.role === "assistant") {
      const text = joinText(m.content);
      const reasoningChars = m.content
        .filter((c): c is Extract<ModelContent, { type: "reasoning" }> => c.type === "reasoning")
        .reduce((n, c) => n + c.text.length, 0);
      if (text.length > 0 || reasoningChars > 0) {
        const entry: UiAssistantMessage = {
          id: `msg:${seq}`,
          kind: "ASSISTANT_MESSAGE",
          source: { track: "TRANSCRIPT", sequence: seq },
          at: e.createdAt,
          turn: m.turn,
          text,
          reasoningChars,
        };
        out.set(entry.id, entry);
      }
      for (const c of m.content) {
        if (c.type !== "tool_call") continue;
        const a = touch(c.toolCallId, seq, e.createdAt, "TRANSCRIPT");
        a.toolName = c.name;
        // 入参先于校验入库。即使调用被拒或 Trace 缺失，也不得把整份记忆复制到时间线。
        if (c.name === "update_memory") a.inputHidden = "已隐藏记忆修订参数，可在调用审计中核对。";
        else a.input = c.input;
        a.turn = m.turn;
        // 入参来自 transcript —— 证据等级比事件流高一档，如实标注。
        a.source = { track: "TRANSCRIPT", sequence: seq };
      }
      continue;
    }

    if (m.role !== "user") continue;

    const results = m.content.filter(
      (c): c is Extract<ModelContent, { type: "tool_result" }> => c.type === "tool_result",
    );
    for (const r of results) {
      const a = touch(r.toolCallId, seq, e.createdAt, "TRANSCRIPT");
      a.result = r.content;
      a.resultIsError = r.isError;
    }

    const text = joinText(m.content);
    if (text.length === 0) continue;
    // 消息来源在 transcript 中冻结，丢失 Trace 或两次输入相同都不影响归属。
    const origin: UiUserMessage["origin"] = m.origin !== "USER"
      ? "SYSTEM" : firstUserTextSeen ? "INTERJECTION" : "TASK";
    if (m.origin === "USER") firstUserTextSeen = true;
    const entry: UiUserMessage = {
      id: `msg:${seq}`,
      kind: "USER_MESSAGE",
      source: { track: "TRANSCRIPT", sequence: seq },
      at: e.createdAt,
      turn: m.turn,
      text,
      origin,
      ...(m.interjectionId ? { interjectionId: m.interjectionId } : {}),
    };
    out.set(entry.id, entry);
  }

  // ── 轨道二：事件流（effect、审批、验证、外置、产物、系统事实）
  for (const ev of sortedEvents(input.events)) {
    const seq = ev.sequence;
    const at = ev.occurredAt;
    switch (ev.type) {
      case "ActionProposed": {
        actionToCall.set(String(ev.payload.actionId), ev.payload.toolCallId);
        const a = touch(ev.payload.toolCallId, seq, at, "EVENT");
        a.toolName = ev.payload.toolName;
        a.effect = ev.payload.effect;
        // 护栏 3 的投影出口。转述，不推算（决 5）。
        if (ev.payload.riskFacts.length > 0) a.riskFacts = [...ev.payload.riskFacts];
        if (ev.payload.dataMovement) a.dataMovement = { ...ev.payload.dataMovement };
        break;
      }
      case "ActionRejected": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) {
          a.rejected = { stage: ev.payload.stage, reason: ev.payload.reason };
          break;
        }
        /**
         * 【定】映射不到就**单独成条**，不许静默丢弃。
         *
         * `ActionRejected` 可以在 `ActionProposed` **之前**发出
         * （`settle-batch.ts` 里 REJECTED_SCHEMA / Effect 解析失败那三处），
         * 而 actionId → toolCallId 的映射只有 `ActionProposed` 才建立。
         * 原实现 `if (a)` 一挡，这类拒绝在时间线上彻底消失 ——
         * 偏偏「为什么被拒绝」正是白盒最该解释的东西之一。
         */
        const orphan: UiSystemNotice = {
          id: `ev:${seq}`,
          kind: "SYSTEM_NOTICE",
          source: { track: "EVENT", sequence: seq },
          at,
          eventType: "ActionRejected",
          text:
            `Action 在提案前被拒绝（${ev.payload.stage}）：${ev.payload.reason}\n` +
            `（这一条早于 ActionProposed，没有可关联的工具调用）`,
          severity: "ERROR",
        };
        out.set(orphan.id, orphan);
        break;
      }
      case "AttemptStarted": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) {
          if (a.toolName === "(未知)") a.toolName = ev.payload.toolName;
          a.attempt = {
            actionId: String(ev.payload.actionId), startedAt: at,
            description: ev.payload.description, timeoutMs: ev.payload.timeoutMs,
          };
        }
        break;
      }
      case "AttemptCompleted": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) {
          a.status = ev.payload.status;
          a.sideEffectState = ev.payload.sideEffectState;
          a.durationMs = ev.payload.durationMs;
        }
        break;
      }
      case "ToolProgress": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) a.progress.push(ev.payload.note);
        if (a?.attempt) {
          const { kind, note, reportedAt } = ev.payload;
          if (kind === "heartbeat") a.attempt.heartbeatAt = reportedAt ?? at;
          else a.attempt[kind === "output" ? "output" : "progress"] = { at: reportedAt ?? at, note };
        }
        break;
      }
      case "ToolResultExternalized": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) {
          a.externalized = {
            ref: ev.payload.ref,
            sizeBytes: ev.payload.sizeBytes,
            approxTokens: ev.payload.approxTokens,
          };
        }
        break;
      }
      case "VerificationCompleted": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) {
          a.verification = {
            status: ev.payload.status,
            required: ev.payload.required,
            detail: ev.payload.detail,
          };
        }
        break;
      }
      case "ResumeUnpairedToolUse": {
        const a = touch(ev.payload.toolCallId, seq, at, "EVENT");
        // 旧执行段的 Attempt 可能没有结束事件，不能在恢复后继续展示其在途时钟。
        delete a.attempt;
        if (a.toolName === "(未知)") a.toolName = ev.payload.toolName;
        a.resumeBranch = {
          branch: ev.payload.branch,
          hasPreFingerprint: ev.payload.hasPreFingerprint,
        };
        break;
      }
      case "ApprovalRequested": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) a.approval = { requested: true };
        const entry: UiApproval = {
          id: `approval:${ev.payload.actionId}`,
          kind: "APPROVAL",
          source: { track: "EVENT", sequence: seq },
          at,
          actionId: String(ev.payload.actionId),
          effect: ev.payload.effect,
          reason: ev.payload.reason,
        };
        out.set(entry.id, entry);
        break;
      }
      case "ApprovalDecided": {
        const a = byAction(out, actionToCall, ev.payload.actionId);
        if (a) {
          a.approval = {
            requested: a.approval?.requested ?? false,
            approved: ev.payload.approved,
            ...(ev.payload.reason ? { reason: ev.payload.reason } : {}),
            // 【定】原样转述，不推算（决 5）。事件里是什么就是什么 ——
            // 包括 `UNDECLARED`：把它在界面上美化成「已批准」会重新造出
            // ADR-0012 要消灭的那个不可区分。
            decidedBy: ev.payload.decidedBy,
          };
        }
        const prior = out.get(`approval:${ev.payload.actionId}`) as UiApproval | undefined;
        if (prior) {
          prior.approved = ev.payload.approved;
          if (ev.payload.reason) prior.decisionReason = ev.payload.reason;
          prior.decidedBy = ev.payload.decidedBy;
        }
        break;
      }
      case "InteractionRequested": {
        const entry: UiInteraction = {
          id: `interaction:${ev.payload.actionId}`,
          kind: "INTERACTION",
          source: { track: "EVENT", sequence: seq },
          at,
          actionId: String(ev.payload.actionId),
          toolName: ev.payload.toolName,
          detail: ev.payload.detail,
        };
        out.set(entry.id, entry);
        break;
      }
      case "InteractionCompleted": {
        const prior = out.get(`interaction:${ev.payload.actionId}`) as UiInteraction | undefined;
        // 【定】`answered` 说的是「人应答了没有」，不是「任务成功了没有」（§20.3）。
        // 界面上的措辞跟着这条走，不得写成「已完成」。
        if (prior) prior.answered = ev.payload.answered;
        break;
      }
      case "ArtifactRegistered": {
        const entry: UiArtifact = {
          id: `artifact:${ev.payload.artifactId}`,
          kind: "ARTIFACT",
          source: { track: "EVENT", sequence: seq },
          at,
          artifactId: ev.payload.artifactId,
          logicalId: ev.payload.logicalId,
          version: ev.payload.version,
          role: ev.payload.role,
          artifactKind: ev.payload.kind,
          ...(ev.payload.sourceResourceRef
            ? { sourceResourceRef: ev.payload.sourceResourceRef }
            : {}),
        };
        out.set(entry.id, entry);
        break;
      }
      case "ArtifactVerified": {
        const prior = out.get(`artifact:${ev.payload.artifactId}`) as UiArtifact | undefined;
        if (prior) {
          prior.verified = {
            ok: ev.payload.ok,
            checksRun: ev.payload.checksRun,
            detail: ev.payload.detail,
          };
        }
        break;
      }
      default: {
        const notice = asNotice(ev);
        if (notice) out.set(notice.id, notice);
      }
    }
  }

  return [...out.values()].sort(
    (a, b) => a.source.sequence - b.source.sequence || a.id.localeCompare(b.id),
  );
}

/**
 * 哪些事件进时间线的「系统事实」一档。
 *
 * 【定】**不归类、不改写措辞** —— `eventType` 原样带上，界面按它分色。
 * 归类会丢信息：`NoProgressDetected` 与 `BudgetHardLimitReached` 都会终止 Run，
 * 但一个说「模型在原地打转」，另一个说「额度用完了」，处置完全不同
 * （前者换个说法重来，后者加预算）。
 */
function asNotice(ev: RunEvent): UiSystemNotice | undefined {
  const mk = (
    text: string,
    severity: UiSystemNotice["severity"] = "INFO",
  ): UiSystemNotice => ({
    id: `ev:${ev.sequence}`,
    kind: "SYSTEM_NOTICE",
    source: { track: "EVENT", sequence: ev.sequence },
    at: ev.occurredAt,
    eventType: ev.type,
    text,
    severity,
  });

  switch (ev.type) {
    case "RunStarted":
      return mk(`Run 开始：${ev.payload.modelId} @ ${ev.payload.endpointId}`);
    case "LoopContinued": {
      const t = ev.payload.transition;
      if (t.reason === "INPUT_LIMIT_RECOVERY") return mk("模型端拒绝超长输入，正在检查能否缩小上下文后重试。", "WARN");
      return t.reason === "GOAL_CONTINUATION" ? mk(`目标检查 · 第 ${t.count} 次续跑 · ${t.detail}`, "WARN") : undefined;
    }
    case "LoopTerminated":
      return mk(
        `循环终止：${ev.payload.terminal.reason} → outcome ${ev.payload.outcome.kind}` +
          (ev.payload.outcome.summary ? `\n${ev.payload.outcome.summary}` : ""),
        ev.payload.outcome.kind === "SUCCESS" ? "INFO" : "WARN",
      );
    case "ContextPressure":
      return mk(contextDiagnostic(ev), ev.payload.reason === "PROGRESS" ? "INFO" : "WARN");
    case "ContextCompacted":
      return mk(
        `上下文压缩：释放 ${ev.payload.freedTokens} token；` +
          `移出 ${ev.payload.removedMessageCount} 条消息 / ` +
          `${ev.payload.removedToolResultCount} 条工具结果` +
          (ev.payload.recoveryIndexRef ? `；恢复索引 ${ev.payload.recoveryIndexRef}` : "") +
          `（${ev.payload.reason}）`,
      );
    case "ResourceStored":
      return mk(
        `Resource ${ev.payload.ref}：${ev.payload.kind} / ${ev.payload.mediaType} / ` +
          `${ev.payload.sizeBytes}B / ${ev.payload.redactionDisposition}`,
      );
    case "ToolResourceRefsExternalized":
      return mk(
        `ResourceRefs 索引 ${ev.payload.indexRef}：${ev.payload.resourceCount} 项，` +
          `外置前约 ${ev.payload.approxTokensBefore} token`,
      );
    case "ResourcePersistenceFailed":
      return mk(
        `Resource 持久化失败：${ev.payload.toolName}/${ev.payload.label}（${ev.payload.reason}）`,
        "ERROR",
      );
    case "InterjectionAccepted":
      return mk(`插话已接收：${ev.payload.content}`);
    case "BudgetSoftLimitReached":
      return mk(
        `预算软限 ${ev.payload.axis}：${ev.payload.used} / ${ev.payload.limit}` +
          `（${Math.round(ev.payload.ratio * 100)}%）`,
        "WARN",
      );
    case "BudgetCheckpointSaved":
      return mk("进度已保存 · " + ev.payload.checkpointId);
    case "BudgetExtensionRequested":
      return mk("等待预算决策 · " + ev.payload.blocked.join("、"), "WARN");
    case "BudgetExtensionGranted":
      return mk(ev.payload.decision === "SUMMARY" ? "获准仅总结已有结果" : "已批准预算增量 " + JSON.stringify(ev.payload.increments));
    case "BudgetExtensionDeclined":
      return mk("用户决定结束本次执行");
    case "BudgetModeChanged":
      return mk("获准转为长任务模式");
    case "BudgetExecutionResumed":
      return mk("已从预算检查点继续 · " + ev.payload.checkpointId);
    case "BudgetHardLimitReached":
      if (ev.payload.axis === "contextTokens") {
        return mk(`输入为 ${ev.payload.used} token，超过上下文硬限 ${ev.payload.limit}。追加执行预算无法扩大上下文。`, "ERROR");
      }
      return mk(`预算硬墙 ${ev.payload.axis}：${ev.payload.used} / ${ev.payload.limit}`, "ERROR");
    case "ProgressWarning":
      return mk(`已提示模型换一种策略。每 ${ev.payload.cycleLength} 批操作重复一次。`, "WARN");
    case "NoProgressDetected":
      if (ev.payload.idle) return mk(`已连续 ${ev.payload.repeats} 批没有取得有效工作回执。`, "ERROR");
      return mk(
        `无进展，每 ${ev.payload.cycleLength} 批循环一次，重复 ${ev.payload.repeats} 次，末批 ${ev.payload.toolName}（digest ${ev.payload.inputDigest}）`,
        "ERROR",
      );
    case "RecoveryRequired":
      return mk(`需要人工核实 · ${ev.payload.recoveryCheckpointId} · ${ev.payload.items} 项`, "ERROR");
    case "RecoveryResolved":
      return mk(
        `恢复决策 ${ev.payload.decision} · ${ev.payload.recoveryCheckpointId} · ${ev.payload.items} 项` +
          (ev.payload.note ? `：${ev.payload.note}` : ""),
        "WARN",
      );
    case "RuntimeErrorOccurred":
      return mk(
        `${ev.payload.error.code}｜${ev.payload.error.category}｜副作用 ${ev.payload.error.sideEffectState}\n` +
          ev.payload.error.safeMessage,
        "ERROR",
      );
    case "ModelInvocationAuditFailed":
      return mk(
        `模型调用审计失败 ${ev.payload.invocationId}｜${ev.payload.stage}\n${ev.payload.message}`,
        "ERROR",
      );
    case "EndpointBehaviorDrift":
      return mk(
        `端点漂移 ${ev.payload.field}：声明 ${ev.payload.declared}，实测 ${ev.payload.observed}` +
          `（处置 ${ev.payload.disposition}）`,
        ev.payload.disposition === "FAIL_FAST" ? "ERROR" : "WARN",
      );
    case "ResumeStarted":
      return mk(
        `恢复开始：从序号 ${ev.payload.fromSequence} 重建 ${ev.payload.rebuiltMessages} 条消息`,
        "WARN",
      );
    case "InteractionResumed":
      return mk(
        `上次崩在「等人」那一刻，本次重新发起：${ev.payload.pendingToolUses.join(", ") || "（无）"}`,
        "WARN",
      );
    default:
      // TurnStarted / ContextFrameCompiled / ModelInvocationCompleted /
      // ActionBatchPlanned / ActionBatchSettled / ModelStreamDelta 都不进时间线 ——
      // 它们要么进「逐轮解剖」，要么是流式增量（正文已由 transcript 给出）。
      return undefined;
  }
}

function byAction(
  out: Map<string, UiTranscriptEntry>,
  actionToCall: Map<string, string>,
  actionId: unknown,
): UiToolActivity | undefined {
  const callId = actionToCall.get(String(actionId));
  if (!callId) return undefined;
  const e = out.get(`tool:${callId}`);
  return e?.kind === "TOOL_ACTIVITY" ? e : undefined;
}

// ══════════════════════════════════════════════════════════ 逐轮解剖

/**
 * 每轮一行。**每个字段都直接抄自某个事件的 payload 或某条 RUN_META。**
 *
 * `budgetAfter` 特别说明：它取的是**轮边界那条 RUN_META**，不是把
 * `ModelInvocationCompleted` 的 usage 逐轮累加。两条路看起来会得到同样的数，
 * 但只有前者是权威副本（`run-loop.ts` 的 `persistFacts()` 写的那一份，
 * 也是 resume 读回来的那一份）。自己累加的那一版在
 * 「一轮里发生了两次模型调用」（输出预算恢复重试）时就会与权威副本分叉。
 */
export function projectTurns(input: ProjectionInput): UiTurn[] {
  const turns: UiTurn[] = [];
  const callsByInvocation = new Map<string, UiModelCall>();
  let current: UiTurn | undefined;

  const ensure = (turn: number, seq: number): UiTurn => {
    if (current && current.turn === turn) return current;
    current = { turn, startedAtSequence: seq, compaction: [], toolNames: [], modelCalls: [] };
    turns.push(current);
    return current;
  };

  const appendCall = (
    turn: UiTurn,
    sequence: number,
    invocationId: string,
  ): UiModelCall => {
    const call: UiModelCall = {
      id: `model:${invocationId}`,
      ordinal: turn.modelCalls.length + 1,
      startedAtSequence: sequence,
      invocationId,
      traceStatus: "STARTED",
      runtimeErrors: [],
    };
    turn.modelCalls.push(call);
    callsByInvocation.set(invocationId, call);
    return call;
  };

  const callFor = (turn: UiTurn, sequence: number, invocationId: string): UiModelCall =>
    callsByInvocation.get(invocationId) ?? appendCall(turn, sequence, invocationId);

  // 两条轨道按同一条序列合并（决 5）。这里只需要 RUN_META 那一种条目。
  const facts = sorted(input.entries)
    .filter((e) => e.kind === "RUN_META" && e.meta?.["metaKind"] === RUN_FACTS_META_KIND)
    .map((e) => ({
      sequence: e.sequence,
      facts: e.meta!["facts"] as ResumableRunFacts,
    }));
  let factIdx = 0;

  for (const ev of sortedEvents(input.events)) {
    // 把序号在这个事件之前的 RUN_META 归给当时开着的那一轮。
    while (factIdx < facts.length && facts[factIdx]!.sequence <= ev.sequence) {
      const f = facts[factIdx]!;
      if (current) current.budgetAfter = f.facts.budgetUsage as UiBudgetUsage;
      factIdx += 1;
    }

    switch (ev.type) {
      case "TurnStarted":
        ensure(ev.payload.turn, ev.sequence);
        break;
      case "ContextCompactionEvaluated":
      case "ContextCompactionCompleted":
      case "ToolResultBudgetEvaluated": {
        const t = ensure(ev.payload.turn, ev.sequence);
        (t.contextDiagnostics ??= []).push({ sequence: ev.sequence, type: ev.type, text: contextDiagnostic(ev) });
        break;
      }
      case "ContextFrameCompiled": {
        const t = ensure(current?.turn ?? 0, ev.sequence);
        const skills = ev.payload.skills;
        const frame: UiModelFrame = {
          ...(skills ? { skills: { availableCount: skills.available.length, active: skills.active } } : {}),
          items: ev.payload.items,
          totalTokens: ev.payload.totalTokens,
          source: ev.payload.source,
          accuracy: ev.payload.accuracy,
          fallbackReason: ev.payload.fallbackReason,
          baseTokens: ev.payload.baseTokens,
          softLimit: ev.payload.softLimit,
          hardLimit: ev.payload.hardLimit,
          targetTokens: ev.payload.targetTokens,
          reservedOutputTokens: ev.payload.reservedOutputTokens,
          composition: ev.payload.composition,
          fixedOverheadTokens: ev.payload.fixedOverheadTokens,
          hasExternalUntrusted: ev.payload.trust.hasExternalUntrusted,
          untrustedItems: ev.payload.trust.untrustedItems,
        };
        t.frame = frame;
        const invocationId = ev.payload.invocationId;
        const call = callFor(t, ev.sequence, invocationId);
        call.frame = frame;
        call.frameId = ev.payload.frameId;
        break;
      }
      case "ContextCompacted":
        ensure(current?.turn ?? 0, ev.sequence).compaction.push({
          freedTokens: ev.payload.freedTokens,
          reason: ev.payload.reason,
          removedMessageCount: ev.payload.removedMessageCount,
          removedToolResultCount: ev.payload.removedToolResultCount,
          ...(ev.payload.recoveryIndexRef
            ? { recoveryIndexRef: ev.payload.recoveryIndexRef }
            : {}),
        });
        break;
      case "ModelInvocationCompleted": {
        const t = ensure(current?.turn ?? 0, ev.sequence);
        const u = ev.payload.usage;
        /**
         * 【定】按 invocation 补全，不能按 turn 覆盖或重复追加。
         *
         * 一个 turn 里可以有**多次**模型调用：输出预算恢复
         * （`OUTPUT_LIMIT_RECOVERY`）与模型错误重试（`MODEL_ERROR_RETRY`）
         * 都是 `continue` 且**不递增 turnCount**，于是同一个轮号会再发一次
         * `TurnStarted` 与 `ModelInvocationCompleted`。
         *
         * 原实现 `t.model = {...}` 直接覆盖，后果是逐轮解剖只显示最后一次调用的
         * token，而 `budgetAfter`（轮边界那条 RUN_META）**包含全部调用** ——
         * 于是这一行自己对不上自己，而「这一轮为什么花了这么多」恰恰是
         * 白盒要回答的问题。
         */
        const invocationId = ev.payload.invocationId;
        const call = callFor(t, ev.sequence, invocationId);
        call.traceStatus = "RETURNED";
        call.inputTokens = u.inputTokens;
        call.outputTokens = u.outputTokens;
        call.billedInputTokens = u.billedInputTokens;
        if (u.cacheReadInputTokens !== undefined) call.cacheReadInputTokens = u.cacheReadInputTokens;
        call.stopReason = ev.payload.stopReason;
        call.durationMs = ev.payload.durationMs;
        call.toolCallCount = ev.payload.toolCallCount;
        break;
      }
      case "RuntimeErrorOccurred": {
        if (typeof ev.payload.invocationId !== "string") break;
        const t = ensure(current?.turn ?? 0, ev.sequence);
        const call = callFor(t, ev.sequence, String(ev.payload.invocationId));
        call.traceStatus = "FAILED";
        call.runtimeErrors.push({
          code: ev.payload.error.code,
          category: ev.payload.error.category,
          retryability: ev.payload.error.retryability,
          safeMessage: ev.payload.error.safeMessage,
        });
        break;
      }
      case "ModelInvocationAuditFailed": {
        // 事件由本地 JSONL 读回后只做了类型断言；损坏形状不能被
        // String(undefined) 投影成一个可点击的 `model:undefined` 假调用。
        if (typeof ev.payload.invocationId !== "string") break;
        const t = ensure(current?.turn ?? 0, ev.sequence);
        const invocationId = String(ev.payload.invocationId);
        const call = callFor(t, ev.sequence, invocationId);
        call.auditFailure = {
          stage: ev.payload.stage,
          message: ev.payload.message,
        };
        break;
      }
      case "ActionProposed":
        ensure(current?.turn ?? 0, ev.sequence).toolNames.push(ev.payload.toolName);
        break;
      case "LoopContinued":
        ensure(current?.turn ?? 0, ev.sequence).transition = ev.payload.transition.reason;
        break;
      case "LoopTerminated":
        // 【定】终止也是一次具名迁移，写进同一个字段 —— 循环纪律第 2 条
        // 说的是「每个 return 是具名 Terminal」，界面上不该只有 continue 看得见。
        ensure(current?.turn ?? 0, ev.sequence).transition = `TERMINAL:${ev.payload.terminal.reason}`;
        break;
      default:
        break;
    }
  }

  // 末尾还没归属的 RUN_META（最后一轮结束后写的那条）。
  while (factIdx < facts.length) {
    const f = facts[factIdx]!;
    if (current) current.budgetAfter = f.facts.budgetUsage as UiBudgetUsage;
    factIdx += 1;
  }

  return turns;
}

// ══════════════════════════════════════════════════════════════ 工具

function sorted(entries: TranscriptEntry[]): TranscriptEntry[] {
  return [...entries].sort((a, b) => a.sequence - b.sequence);
}

function sortedEvents(events: RunEvent[]): RunEvent[] {
  return [...events].sort((a, b) => a.sequence - b.sequence);
}

function joinText(content: ModelContent[]): string {
  return content
    .filter((c): c is Extract<ModelContent, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

/**
 * ── 这里**故意没有** `mergeTimeline(prior, next)` ─────────────────────────
 *
 * 客户端的更新策略是「收到事件 → 去抖 → 全量重取」，不做增量合并。
 * 于是一个「把两段投影按 id 合并」的函数**在生产里没有消费者** ——
 * 而「类型、事件、类都在但运行时从不执行」是本仓明令要避免的形态。
 * 写了它，第二个人会以为增量通路是通的。
 *
 * 增量合并真要做，难点不在合并本身，在 `TOOL_ACTIVITY` **跨窗口**：
 * 调用在窗口 1、结果在窗口 2，窗口 2 单独投影出来的那条只有 `result`
 * 没有 `input` —— 按 id 覆盖会把入参**擦掉**。要做就得做字段级合并，
 * 那是一个有真实 bug 空间的设计，值得等到「全量重取真的慢了」再做。
 *
 * 【定】但 `id` 的稳定性不是白要求的，它有真实消费者：
 * 界面用 id 记住「哪几张工具卡片是展开的」，全量重取后据此复原。
 * id 不稳 = 每次刷新所有卡片都collapse回去。判据在 `verify:ui` B 段
 * （两次投影、不同长度前缀，共有条目的 id 逐字一致）。
 */

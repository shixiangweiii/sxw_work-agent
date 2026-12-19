/**
 * Trace 页的展示词典。
 *
 * 【定】这里只定义「怎么读」，不定义「发生了什么」。事件枚举、payload 与顺序
 * 原样来自 JSONL；遇到未来新增的事件时回退到中性卡片并保留原文，绝不丢行。
 */
const TRACE_EVENT_META = {
  RunStarted: { label: "Run 开始", category: "lifecycle", tone: "neutral", important: true },
  TurnStarted: { label: "轮次开始", category: "lifecycle", tone: "neutral" },
  LoopContinued: { label: "进入下一轮", category: "lifecycle", tone: "flow", important: true },
  LoopTerminated: { label: "循环终止", category: "lifecycle", tone: "flow", important: true },
  ResumeStarted: { label: "恢复执行", category: "lifecycle", tone: "flow", important: true },
  ContextFrameCompiled: { label: "上下文帧已编译", category: "model", tone: "model" },
  ContextCompactionEvaluated: { label: "压缩评估", category: "model", tone: "model" },
  ContextCompactionCompleted: { label: "压缩结果", category: "model", tone: "model" },
  ContextPressure: { label: "上下文预警", category: "model", tone: "warn", important: true },
  ContextCompacted: { label: "上下文已压缩", category: "model", tone: "warn", important: true },
  ModelStreamDelta: { label: "模型流式增量", category: "model", tone: "muted" },
  ModelInvocationCompleted: { label: "模型调用完成", category: "model", tone: "model" },
  ActionBatchPlanned: { label: "操作批次已规划", category: "tool", tone: "tool" },
  ActionProposed: { label: "操作已提议", category: "tool", tone: "tool" },
  ActionRejected: { label: "操作被拒绝", category: "tool", tone: "bad", important: true },
  ApprovalRequested: { label: "请求审批", category: "human", tone: "warn" },
  ApprovalDecided: { label: "审批已决定", category: "human", tone: "warn" },
  AttemptStarted: { label: "工具执行开始", category: "tool", tone: "tool" },
  ToolProgress: { label: "工具执行进度", category: "tool", tone: "tool" },
  AttemptCompleted: { label: "工具执行完成", category: "tool", tone: "ok" },
  InteractionRequested: { label: "请求人工接管", category: "human", tone: "warn", important: true },
  InteractionCompleted: { label: "人工接管结束", category: "human", tone: "warn", important: true },
  InterjectionAccepted: { label: "插话已接收", category: "human", tone: "warn", important: true },
  ToolResultExternalized: { label: "工具结果已外置", category: "tool", tone: "tool", important: true },
  ToolResultBudgetEvaluated: { label: "回执预算", category: "tool", tone: "tool" },
  ToolResourceRefsExternalized: { label: "ResourceRefs 已索引", category: "tool", tone: "tool", important: true },
  ResourceStored: { label: "Resource 已保存", category: "tool", tone: "tool", important: true },
  ResourcePersistenceFailed: { label: "Resource 保存失败", category: "diagnostic", tone: "bad", important: true },
  VerificationCompleted: { label: "操作验证完成", category: "verify", tone: "ok" },
  ArtifactRegistered: { label: "产物已登记", category: "verify", tone: "ok", important: true },
  ArtifactVerified: { label: "产物验证完成", category: "verify", tone: "ok", important: true },
  ActionBatchSettled: { label: "操作批次已结算", category: "tool", tone: "tool" },
  BudgetSoftLimitReached: { label: "预算接近上限", category: "diagnostic", tone: "warn", important: true },
  BudgetHardLimitReached: { label: "预算达到上限", category: "diagnostic", tone: "warn", important: true },
  BudgetCheckpointSaved: { label: "已保存预算检查点", category: "diagnostic", tone: "flow", important: true },
  BudgetExtensionRequested: { label: "等待追加预算", category: "diagnostic", tone: "warn", important: true },
  BudgetExtensionGranted: { label: "已追加预算", category: "diagnostic", tone: "ok", important: true },
  BudgetExtensionDeclined: { label: "用户结束本次执行", category: "diagnostic", tone: "flow", important: true },
  BudgetModeChanged: { label: "已转为长任务", category: "diagnostic", tone: "warn", important: true },
  BudgetExecutionResumed: { label: "已从预算检查点继续", category: "diagnostic", tone: "flow", important: true },
  RecoveryRequired: { label: "需要恢复确认", category: "diagnostic", tone: "warn", important: true },
  RecoveryResolved: { label: "恢复项已决定", category: "diagnostic", tone: "flow", important: true },
  ProgressWarning: { label: "已提示模型换策略", category: "diagnostic", tone: "warn", important: true },
  NoProgressDetected: { label: "检测到无进展", category: "diagnostic", tone: "warn", important: true },
  RuntimeErrorOccurred: { label: "Runtime 错误", category: "diagnostic", tone: "bad", important: true },
  ModelInvocationAuditFailed: { label: "模型调用审计失败", category: "diagnostic", tone: "bad", important: true },
  EndpointBehaviorDrift: { label: "端点行为漂移", category: "diagnostic", tone: "bad", important: true },
  InteractionResumed: { label: "人工接管已恢复", category: "diagnostic", tone: "flow", important: true },
  ResumeUnpairedToolUse: { label: "恢复时发现未配对工具调用", category: "diagnostic", tone: "warn", important: true },
  ResumeExternalToolsUnverifiable: { label: "外部工具状态无法核对", category: "diagnostic", tone: "warn", important: true },
};

const TRACE_FILTERS = [
  ["all", "全部"],
  ["important", "重点"],
  ["abnormal", "异常"],
  ["model", "模型"],
  ["tool", "工具"],
  ["human", "审批/交互"],
  ["verify", "验证/产物"],
  ["diagnostic", "预算/恢复"],
];

function traceJson(value, pretty) {
  try {
    return JSON.stringify(value, null, pretty ? 2 : 0);
  } catch {
    return String(value);
  }
}

function traceClip(value, max) {
  const text = value === undefined || value === null ? "" : String(value);
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function traceDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return Math.round(ms) + "ms";
  if (ms < 60_000) return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + "s";
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return minutes + "m " + seconds + "s";
}

function traceEventPresentation(line) {
  const type = line && typeof line.type === "string" ? line.type : "UnknownEvent";
  const payload = line && line.payload && typeof line.payload === "object" ? line.payload : {};
  const base = TRACE_EVENT_META[type] || {
    label: "未识别事件",
    category: "other",
    tone: "neutral",
  };
  let tone = base.tone;
  let abnormal = false;
  let important = base.important === true;
  let diagnostic = base.category === "diagnostic";
  let summary = "查看原始 payload";

  switch (type) {
    case "RunStarted":
      summary = [payload.endpointId, payload.modelId, payload.executionPrivilege].filter(Boolean).join(" · ");
      break;
    case "TurnStarted":
      summary = "第 " + (payload.turn ?? "?") + " 轮开始";
      break;
    case "LoopContinued":
      summary = "迁移：" + (payload.transition && payload.transition.reason || "UNKNOWN");
      break;
    case "LoopTerminated": {
      const reason = payload.terminal && payload.terminal.reason || "UNKNOWN";
      const outcome = payload.outcome && payload.outcome.kind;
      summary = "终止：" + reason + (outcome ? " · " + outcome : "");
      if (reason !== "COMPLETED" || (outcome && outcome !== "SUCCESS")) {
        tone = reason === "MODEL_ERROR" ? "bad" : "warn";
        abnormal = true;
        diagnostic = true;
      } else tone = "ok";
      break;
    }
    case "ResumeStarted":
      summary = "从 #" + (payload.fromSequence ?? "?") + " 恢复 · 重建 " +
        (payload.rebuiltMessages ?? "?") + " 条消息";
      break;
    case "ContextFrameCompiled":
      summary = (payload.items ?? "?") + " 项 · " + (payload.totalTokens ?? "?") + " token" +
        (payload.source ? " · " + payload.source + " / " + payload.accuracy : "") +
        (payload.fallbackReason ? " · 回退 " + payload.fallbackReason : "") +
        (payload.hardLimit !== undefined ? " · 输入上限 " + payload.hardLimit : "") +
        (payload.compacted ? " · 已压缩" : "") +
        (payload.trust && payload.trust.hasExternalUntrusted
          ? " · 外部不可信项 " + payload.trust.untrustedItems
          : "");
      break;
    case "ContextCompactionEvaluated":
      summary = payload.strategy + " · " + (payload.eligible ? "可尝试" : "跳过") + " · " + payload.reason +
        " · 输入 " + payload.inputTokens + " · 软限 " + payload.softLimit + " · 硬限 " + payload.hardLimit +
        " · 目标 " + payload.targetTokens + " · " + payload.source + " / " + payload.accuracy +
        (payload.fallbackReason ? " · 回退 " + payload.fallbackReason : "");
      break;
    case "ContextCompactionCompleted":
      abnormal = payload.status === "FAILED" || payload.status === "NO_GAIN" || !!payload.escalated;
      important = abnormal || payload.status === "APPLIED";
      diagnostic = abnormal;
      if (abnormal) tone = payload.status === "FAILED" ? "bad" : "warn";
      summary = payload.strategy + " · " + payload.status + " · " + payload.reason + " · " +
        payload.beforeTokens + " → " + payload.afterTokens + " token · 释放 " + payload.freedTokens +
        " · 连续未释放 " + payload.consecutiveNoGain + " 次 · " + traceDuration(payload.durationMs) +
        (payload.targetReached ? " · 达到目标" : " · 未达目标") + (payload.escalated ? " · 已升级保护" : "") +
        (payload.retryAfterTurn !== undefined ? " · 第 " + payload.retryAfterTurn + " 轮可重试" : "");
      break;
    case "ContextPressure": {
      const progress = payload.reason === "PROGRESS";
      const escalated = payload.reason === "ESCALATED";
      abnormal = payload.reason === "STALLED" || escalated;
      diagnostic = abnormal;
      if (progress) tone = "flow";
      summary = (progress ? "连续多轮只有工具调用" : escalated ? "连续压缩未释放空间"
        : abnormal ? "压缩未释放空间" : "接近整理阈值") +
        " · 输入 " + (payload.used ?? "?") + " token · 整理阈值 " + (payload.soft ?? "?") +
        " · 上限 " + (payload.limit ?? "?") +
        (payload.notifiedModel ? " · 已提示模型记录进展" : " · 未加入额外提示") +
        (payload.progress ? " · " + traceClip(payload.progress, 180) : "");
      break;
    }
    case "ToolResultBudgetEvaluated":
      abnormal = Boolean(payload.failure);
      important = abnormal || payload.reason !== "INLINE";
      diagnostic = important;
      if (abnormal) tone = "bad";
      summary = (payload.toolName || "工具") + " · " + payload.reason +
        " · 本地估算 " + payload.originalTokens + " → " + payload.visibleTokens + " token" +
        (payload.headroomTokens !== undefined ? " · 可用额度 " + payload.headroomTokens : "") +
        (payload.externalized ? " · 已外置" : "") + (payload.indexed ? " · 已建索引" : "") +
        (payload.failure ? " · 保存异常 " + payload.failure : "");
      break;
    case "ContextCompacted":
      summary = "释放 " + (payload.freedTokens ?? "?") + " token · 移出 " +
        (payload.removedMessageCount ?? "?") + " 条消息 / " +
        (payload.removedToolResultCount ?? "?") + " 条工具结果" +
        (payload.recoveryIndexRef ? " · 索引 " + payload.recoveryIndexRef : "");
      break;
    case "ModelStreamDelta":
      summary = "流式片段 · " + String(payload.text || "").length + " 字符";
      break;
    case "ModelInvocationCompleted": {
      const usage = payload.usage && typeof payload.usage === "object" ? payload.usage : {};
      summary = (payload.stopReason || "UNKNOWN") + " · tool call " + (payload.toolCallCount ?? "?") +
        " · billed " + (usage.billedInputTokens ?? "?") + " / out " + (usage.outputTokens ?? "?") +
        " · " + traceDuration(Number(payload.durationMs));
      break;
    }
    case "ActionBatchPlanned":
      summary = (payload.callCount ?? "?") + " 个调用 · " + (payload.mode || "UNKNOWN") +
        " · " + (payload.batchId || "无 batchId");
      break;
    case "ActionBatchSettled":
      summary = (payload.resultCount ?? "?") + " / " + (payload.callCount ?? "?") + " 个结果 · " +
        (payload.batchId || "无 batchId");
      break;
    case "ActionProposed":
      summary = (payload.toolName || "未知工具") + " · " + traceClip(payload.effect || "未声明 effect", 180) +
        (Array.isArray(payload.riskFacts) && payload.riskFacts.length ? " · 风险事实 " + payload.riskFacts.length : "");
      break;
    case "ActionRejected":
      summary = (payload.stage || "UNKNOWN") + " · " + traceClip(payload.reason || "未给出原因", 180);
      abnormal = true;
      diagnostic = true;
      break;
    case "ApprovalRequested":
      summary = traceClip(payload.effect || "未声明 effect", 150) + " · " + (payload.reason || "未给出原因");
      break;
    case "ApprovalDecided":
      summary = (payload.approved ? "已批准" : "已拒绝") + " · " + (payload.decidedBy || "UNDECLARED") +
        (payload.reason ? " · " + payload.reason : "");
      if (!payload.approved) {
        abnormal = true;
        important = true;
      }
      break;
    case "AttemptStarted":
      summary = payload.toolName || "未知工具";
      break;
    case "ToolProgress":
      summary = traceClip(payload.note || "（没有进度说明）", 200);
      break;
    case "AttemptCompleted":
      summary = (payload.status || "UNKNOWN") + " · " + (payload.sideEffectState || "UNKNOWN") +
        " · " + traceDuration(Number(payload.durationMs));
      if (payload.status !== "SUCCEEDED" && payload.status !== "YIELDED") {
        tone = "bad";
        abnormal = true;
        important = true;
        diagnostic = true;
      }
      if (payload.status !== "YIELDED" && String(payload.sideEffectState || "").startsWith("UNKNOWN")) diagnostic = true;
      break;
    case "InteractionRequested":
      summary = (payload.toolName || "未知工具") + " · " + traceClip(payload.detail || "", 180);
      break;
    case "InteractionCompleted":
      summary = (payload.toolName || "未知工具") + " · " + (payload.answered ? "已应答" : "未应答");
      if (!payload.answered) abnormal = true;
      break;
    case "InterjectionAccepted":
      summary = traceClip(payload.content || "", 180);
      break;
    case "ToolResultExternalized":
      summary = (payload.toolName || "未知工具") + " · " + (payload.sizeBytes ?? "?") + " 字节 ≈ " +
        (payload.approxTokens ?? "?") + " token · " + (payload.ref || "无引用");
      break;
    case "ToolResourceRefsExternalized":
      summary = (payload.toolName || "未知工具") + " · " +
        (payload.resourceCount ?? "?") + " refs · 外置前 ≈" +
        (payload.approxTokensBefore ?? "?") + " token · " +
        (payload.indexRef || "无索引引用");
      break;
    case "ResourceStored":
      summary = (payload.ref || "无引用") + " · " + (payload.kind || "UNKNOWN") + " · " +
        (payload.mediaType || "unknown") + " · " + (payload.sizeBytes ?? "?") + " 字节 · " +
        (payload.redactionDisposition || "UNKNOWN");
      break;
    case "ResourcePersistenceFailed":
      summary = (payload.toolName || "未知工具") + " / " + (payload.label || "未命名") + " · " +
        traceClip(payload.reason || "未给出原因", 180);
      abnormal = true;
      diagnostic = true;
      break;
    case "VerificationCompleted":
      summary = (payload.required ? "必需验证" : "可选验证") + " · " + (payload.status || "UNKNOWN") +
        " · " + traceClip(payload.detail || "", 180);
      tone = payload.status === "PASSED" ? "ok" : "warn";
      if (payload.required && payload.status !== "PASSED") {
        abnormal = true;
        important = true;
        diagnostic = true;
      }
      break;
    case "ArtifactRegistered":
      summary = (payload.logicalId || payload.artifactId || "未知产物") + " · v" + (payload.version ?? "?") +
        " · " + (payload.role || "UNKNOWN") + " · " + (payload.kind || "UNKNOWN") +
        (payload.sourceResourceRef ? " · 来源 " + payload.sourceResourceRef : "");
      break;
    case "ArtifactVerified":
      summary = (payload.ok ? "通过" : "未通过") + " · " + (payload.role || "UNKNOWN") + " · " +
        traceClip(payload.detail || "", 180);
      if (!payload.ok) {
        tone = "bad";
        abnormal = true;
        diagnostic = true;
      }
      break;
    case "BudgetSoftLimitReached":
      summary = (payload.axis || "未知预算轴") + " · " + (payload.used ?? "?") + " / " +
        (payload.limit ?? "?") + " · " + Math.round(Number(payload.ratio || 0) * 100) + "%";
      abnormal = true;
      break;
    case "BudgetHardLimitReached":
      summary = (payload.axis || "未知预算轴") + " · " + (payload.used ?? "?") + " / " + (payload.limit ?? "?");
      abnormal = true;
      break;
    case "BudgetCheckpointSaved":
    case "BudgetExtensionRequested":
      summary = (payload.checkpointId || "") + " · 触顶项 " + (Array.isArray(payload.blocked) ? payload.blocked.join("、") : "未知");
      break;
    case "BudgetExtensionGranted":
    case "BudgetExtensionDeclined":
    case "BudgetModeChanged":
    case "BudgetExecutionResumed":
      summary = (payload.checkpointId || "") + " · 修订 " + (payload.revision ?? "?") +
        (payload.decision ? " · " + payload.decision : "") +
        (payload.increments ? " · " + traceJson(payload.increments) : "");
      break;
    case "RecoveryRequired":
      summary = "待确认项 " + (payload.items ?? "?") + " 个";
      abnormal = true;
      break;
    case "RecoveryResolved":
      summary = (payload.decision || "UNKNOWN") + " · " + (payload.items ?? "?") + " 项" +
        (payload.note ? " · " + payload.note : "");
      break;
    case "ProgressWarning":
    case "NoProgressDetected":
      summary = (payload.cycleLength ?? 1) + " 批一轮 · 重复 " + (payload.repeats ?? "?") + " 次 · 末批 " + (payload.toolName || "未知工具");
      abnormal = true;
      break;
    case "RuntimeErrorOccurred": {
      const error = payload.error && typeof payload.error === "object" ? payload.error : {};
      summary = traceClip(error.message || error.code || traceJson(error, false), 220);
      abnormal = true;
      break;
    }
    case "ModelInvocationAuditFailed":
      summary = (payload.stage || "UNKNOWN") + " · " +
        traceClip(payload.message || "未给出原因", 220) + " · " +
        (payload.invocationId || "无 invocationId");
      abnormal = true;
      important = true;
      diagnostic = true;
      break;
    case "EndpointBehaviorDrift":
      summary = (payload.field || "未知字段") + " · 声明 " + (payload.declared || "?") +
        " → 实际 " + (payload.observed || "?") + " · " + (payload.disposition || "UNKNOWN");
      abnormal = true;
      break;
    case "InteractionResumed":
      summary = "待接续工具 " + (Array.isArray(payload.pendingToolUses) ? payload.pendingToolUses.length : "?") + " 个";
      break;
    case "ResumeUnpairedToolUse":
      summary = (payload.toolName || "未知工具") + " · " + (payload.branch || "UNKNOWN") +
        " · pre-fingerprint " + Boolean(payload.hasPreFingerprint);
      abnormal = true;
      break;
    case "ResumeExternalToolsUnverifiable":
      summary = "外部工具 " + (Array.isArray(payload.toolNames) ? payload.toolNames.length : "?") +
        " 个 · 声明一致，外部会话状态仍无法核对";
      abnormal = true;
      break;
  }

  const sequence = Number(line && line.sequence);
  const label = type === "ContextPressure" && payload.reason === "PROGRESS" ? "阶段进展提醒" : base.label;
  const searchText = [
    type,
    label,
    Number.isFinite(sequence) ? "#" + sequence : "",
    summary,
    traceJson(payload, false),
  ].join(" ").toLowerCase();
  return {
    line,
    type,
    payload,
    sequence: Number.isFinite(sequence) ? sequence : undefined,
    occurredAt: Number(line && line.occurredAt),
    label,
    category: base.category,
    tone,
    summary: summary || "查看原始 payload",
    important,
    abnormal,
    diagnostic,
    searchText,
  };
}

function traceGroupBy(events, key) {
  const groups = [];
  const byId = new Map();
  for (const event of events) {
    const id = event.payload && event.payload[key];
    if (id === undefined || id === null || id === "") continue;
    const sid = String(id);
    let group = byId.get(sid);
    if (!group) {
      group = { id: sid, events: [] };
      byId.set(sid, group);
      groups.push(group);
    }
    group.events.push(event);
  }
  return groups;
}

function finalizeTraceTurn(turn) {
  const events = turn.events;
  const sequences = events.map((e) => e.sequence).filter(Number.isFinite);
  const times = events.map((e) => e.occurredAt).filter(Number.isFinite);
  const models = events.filter((e) => e.type === "ModelInvocationCompleted");
  turn.firstSequence = sequences.length ? Math.min(...sequences) : undefined;
  turn.lastSequence = sequences.length ? Math.max(...sequences) : undefined;
  turn.spanMs = times.length > 1 ? Math.max(...times) - Math.min(...times) : 0;
  turn.modelCalls = models.length;
  turn.modelDurationMs = models.reduce((n, e) => n + (Number(e.payload.durationMs) || 0), 0);
  turn.streamCount = events.filter((e) => e.type === "ModelStreamDelta").length;
  turn.streamChars = events
    .filter((e) => e.type === "ModelStreamDelta")
    .reduce((n, e) => n + String(e.payload.text || "").length, 0);
  turn.actions = traceGroupBy(events, "actionId");
  turn.batches = traceGroupBy(events, "batchId");
  turn.artifacts = traceGroupBy(events, "artifactId");
  const grouped = new Set([
    ...turn.actions.flatMap((g) => g.events),
    ...turn.batches.flatMap((g) => g.events),
    ...turn.artifacts.flatMap((g) => g.events),
  ]);
  turn.ungrouped = events.filter((e) => !grouped.has(e));
  turn.toolNames = [...new Set(turn.actions.flatMap((g) =>
    g.events.map((e) => e.payload.toolName).filter(Boolean)))];
  turn.abnormal = events.some((e) => e.abnormal);
  turn.completed = events.some((e) => e.type === "LoopContinued" || e.type === "LoopTerminated");
  const transition = [...events].reverse().find((e) => e.type === "LoopContinued" || e.type === "LoopTerminated");
  turn.transition = transition
    ? transition.type === "LoopContinued"
      ? transition.payload.transition && transition.payload.transition.reason
      : transition.payload.terminal && transition.payload.terminal.reason
    : undefined;
  turn.searchText = events.map((e) => e.searchText).join(" ");
  return turn;
}

function buildTracePresentation(rawLines) {
  const lines = Array.isArray(rawLines) ? rawLines : [];
  const segments = [];
  const events = [];
  let segment;
  let turn;
  let synthetic = 0;
  const stats = {
    rawLines: lines.length,
    eventLines: 0,
    businessEvents: 0,
    streamEvents: 0,
    streamChars: 0,
    boundaryLines: 0,
    unknownLines: 0,
    segments: 0,
    turns: 0,
  };

  const startSegment = (header) => {
    const ordinal = segments.length;
    const declared = header && Number(header.segmentIndex);
    const index = Number.isFinite(declared) ? declared : ordinal;
    const created = {
      id: "trace-segment-" + index + "-" + ordinal,
      index,
      header,
      footer: undefined,
      rawLines: [],
      events: [],
      prelude: [],
      turns: [],
      unknownLines: [],
      synthetic: !header,
    };
    segments.push(created);
    return created;
  };

  for (const raw of lines) {
    const line = raw && typeof raw === "object" ? raw : { kind: "unknown", value: raw };
    if (line.kind === "header") {
      segment = startSegment(line);
      segment.rawLines.push(line);
      stats.boundaryLines += 1;
      turn = undefined;
      continue;
    }
    if (!segment) segment = startSegment(undefined);
    segment.rawLines.push(line);
    if (line.kind === "footer") {
      segment.footer = line;
      stats.boundaryLines += 1;
      turn = undefined;
      continue;
    }
    if (line.kind !== "event") {
      segment.unknownLines.push(line);
      stats.unknownLines += 1;
      continue;
    }

    const event = traceEventPresentation(line);
    events.push(event);
    segment.events.push(event);
    stats.eventLines += 1;
    if (event.type === "ModelStreamDelta") {
      stats.streamEvents += 1;
      stats.streamChars += String(event.payload.text || "").length;
    } else stats.businessEvents += 1;

    if (event.type === "TurnStarted") {
      const number = Number(event.payload.turn);
      turn = {
        id: "trace-turn-" + segment.index + "-" + (Number.isFinite(number) ? number : "unknown") + "-" +
          (event.sequence ?? "synthetic-" + synthetic++),
        number: Number.isFinite(number) ? number : undefined,
        segmentId: segment.id,
        events: [],
      };
      segment.turns.push(turn);
    }
    if (turn) turn.events.push(event);
    else segment.prelude.push(event);
  }

  const turns = segments.flatMap((s) => s.turns.map(finalizeTraceTurn));
  if (turns.length) {
    turns[turns.length - 1].isLast = true;
    const completed = turns.filter((t) => t.completed);
    if (completed.length) {
      completed.reduce((a, b) => b.spanMs > a.spanMs ? b : a).isLongest = true;
    }
    for (const item of turns) item.important = item.abnormal || item.isLast === true || item.isLongest === true;
  }
  stats.segments = segments.length;
  stats.turns = turns.length;
  return { lines, segments, turns, events, stats };
}

function traceEventMatches(event, options) {
  if (!event) return false;
  const filter = options && options.filter || "all";
  const query = String(options && options.query || "").trim().toLowerCase();
  if (event.type === "ModelStreamDelta" && !(options && options.showStream)) return false;
  if (query && !event.searchText.includes(query)) return false;
  if (filter === "all") return true;
  if (filter === "important") return event.important;
  if (filter === "abnormal") return event.abnormal;
  if (filter === "diagnostic") return event.diagnostic;
  return event.category === filter;
}

function traceTurnMatches(turn, options) {
  const filter = options && options.filter || "all";
  const query = String(options && options.query || "").trim().toLowerCase();
  if (filter === "important") {
    if (!turn.important) return false;
    if (!query) return true;
    return turn.events.some((e) => traceEventMatches(e, { ...options, filter: "all" }));
  }
  if (filter === "abnormal" && !turn.abnormal) return false;
  return turn.events.some((e) => traceEventMatches(e, options));
}

/** 未知 kind 不冒充业务事件，只在「全部」里按完整原始 JSON 参与搜索。 */
function traceUnknownLineMatches(line, options) {
  const filter = options && options.filter || "all";
  if (filter !== "all") return false;
  const query = String(options && options.query || "").trim().toLowerCase();
  return !query || traceJson(line, false).toLowerCase().includes(query);
}

function traceStatsEquation(stats) {
  return "原始行 " + stats.rawLines + " = 业务事件 " + stats.businessEvents +
    " + 流式增量 " + stats.streamEvents + " + 段边界 " + stats.boundaryLines +
    " + 未知行 " + stats.unknownLines;
}

/** 这个纯判断被 refresh() 与验收共同使用，避免“看似局部、实际重建”的回归。 */
function traceRefreshInPlaceAllowed(tab, selectedRunId, traceRunId, rootConnected) {
  return tab === "trace" && Boolean(selectedRunId) && selectedRunId === traceRunId && rootConnected === true;
}

function traceResponseCanCommit(requestRevision, currentRevision, requestedRunId, selectedRunId, tab, rootConnected) {
  return requestRevision === currentRevision &&
    traceRefreshInPlaceAllowed(tab, selectedRunId, requestedRunId, rootConnected);
}

/**
 * 后台刷新前在底部附近就继续跟随；查看历史时保持原位置并裁到新的合法范围。
 * 返回值只用于实时数据更新，搜索、筛选等主动操作不调用它。
 */
function traceScrollAfterRefresh(scrollTop, clientHeight, previousScrollHeight, nextScrollHeight) {
  const previousMax = Math.max(0, Number(previousScrollHeight) - Number(clientHeight));
  const nextMax = Math.max(0, Number(nextScrollHeight) - Number(clientHeight));
  const previousTop = Math.max(0, Math.min(Number(scrollTop) || 0, previousMax));
  return previousMax - previousTop <= 48 ? nextMax : Math.min(previousTop, nextMax);
}

function traceGroupMatches(group, turn, options) {
  if (options.filter === "important" && turn.important && !options.query) return true;
  return group.events.some((e) => traceEventMatches(e, options));
}

function traceBoundarySummary(line, prefix) {
  const parts = [prefix];
  if (line.entry) parts.push(String(line.entry));
  if (line.modelId) parts.push(String(line.modelId));
  if (line.executionPrivilege) parts.push(String(line.executionPrivilege));
  if (line.terminal && line.terminal.reason) parts.push(String(line.terminal.reason));
  if (line.outcome && line.outcome.kind) parts.push(String(line.outcome.kind));
  return parts.join(" · ");
}

export {
  TRACE_FILTERS, buildTracePresentation, traceBoundarySummary, traceClip, traceDuration, traceEventMatches,
  traceGroupMatches, traceJson, traceRefreshInPlaceAllowed, traceResponseCanCommit, traceScrollAfterRefresh,
  traceStatsEquation, traceTurnMatches, traceUnknownLineMatches,
  traceEventPresentation,
};

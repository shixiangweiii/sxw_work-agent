import { createElement, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, CircleHelp, Hand, RotateCcw, ShieldCheck, TriangleAlert } from "lucide-react";
import type { UiPending, UiRecoveryDecision, UiRecoveryItem, UiRunDetail, UiServiceInfo } from "../../web-api.js";

export type RunAction = (path: string, body: unknown) => Promise<void>;

// 名称只供阅读。授权范围、网络权限和逐次审批均取服务端解析结果。
const toolNames = new Map([
  ["write_file", "写入文件"], ["edit_file", "编辑文件"], ["read_file", "读取文件"],
  ["list_dir", "查看目录"], ["stat", "查看文件信息"], ["search", "搜索文件"],
  ["fetch_url", "获取网页"], ["run_shell", "执行命令"], ["now", "获取当前时间"],
  ["manage_process", "管理进程"],
  ["update_memory", "更新长期记忆"], ["register_artifact", "登记产物"],
  ["update_notes", "更新工作笔记"], ["agenttool", "管理子 Agent"], ["update_goal", "提交目标核验说明"],
  ["update_plan", "更新计划"], ["ask_user", "向你提问"], ["request_handoff", "请求接手"],
  ["activate_skill", "激活技能"], ["read_skill_resource", "读取技能资源"],
  ["declare_unmet", "记录未完成事项"], ["read_resource", "读取资源"], ["materialize_resource", "保存资源"],
  ["screenshot", "截取屏幕"], ["computer", "操作本机屏幕"], ["cloud_shell", "在云沙箱中运行命令"],
  ["dws_todo_open", "查询待办"], ["dws_todo_due_today", "查询今日待办"], ["dws_todo_create_self", "创建个人待办"],
]);

export function toolTitle(name: string) {
  return toolNames.get(name) ?? name;
}

const scopes: Record<string, string> = {
  FILE: "目标文件", DIRECTORY: "目标目录", URL: "目标地址", PROCESS: "本机程序",
  MEMORY: "记忆范围",
  EXTERNAL_TOOL: "外部工具", GUI: "屏幕操作", REMOTE_SANDBOX: "云端环境", EXTERNAL_ACCOUNT: "外部账号",
};
const effects: Record<string, string> = {
  READ: "读取", WRITE: "写入", DELETE: "删除", EXECUTE: "执行", NETWORK: "访问网络",
};
const reversibility: Record<string, string> = {
  REVERSIBLE: "可撤销", PARTIALLY_REVERSIBLE: "仅部分可撤销", IRREVERSIBLE: "不可撤销",
};

// 操作绑定渲染卡片时的路径与 ID。切换会话后，旧按钮不能从全局状态取到新目标。
function useSubmit(act: RunAction, path: string) {
  const [busy, setBusy] = useState(false);
  async function submit(body: unknown) {
    if (busy) return;
    setBusy(true);
    try {
      await act(path, body);
    } catch {
      // 外层 act 已报告错误，保留当前输入供用户修正或重试。
    } finally {
      setBusy(false);
    }
  }
  return { busy, submit };
}

function ApprovalFacts({ approval: a, privilege }: {
  approval: NonNullable<UiPending["approval"]>;
  privilege: string;
}) {
  return <>
    <div className="rv-scope">
      <span>{scopes[a.scopeKind] ?? "操作范围"}</span>
      <bdi>{a.scopeValue || a.toolName}</bdi>
    </div>
    <p className={a.reversibility === "IRREVERSIBLE" ? "rv-danger" : "rv-muted"}>
      {effects[a.effectType] && effects[a.effectType] + " · "}
      {reversibility[a.reversibility] ?? a.reversibility}
      {a.toolName === "write_file" && "。如果文件已存在，将覆盖原内容。"}
    </p>
    {a.description && <p>{a.description}</p>}
    {a.command !== undefined && <>
      <pre>{a.command}</pre>
      {privilege === "UNRESTRICTED"
        ? <p className="rv-danger">本机无沙箱。命令可以联网、写入任意路径。</p>
        : <p className={a.allowNetwork ? "rv-warning" : ""}>
            沙箱仅允许写入项目目录和本次调用的 $TMPDIR，{a.allowNetwork ? "允许联网" : "禁止联网"}。
          </p>}
    </>}
    {a.artifactPath && <p>声明的交付物 · <bdi>{a.artifactPath}</bdi> {a.artifactRole}</p>}
    {a.humanApproval && <>
      <strong>{a.humanApproval.summary}</strong>
      <pre>{a.humanApproval.details.join("\n")}</pre>
      <p className="rv-warning">此操作需要逐次确认。</p>
    </>}
    {a.externalArgs !== undefined && <>
      <p className="rv-danger">外部 MCP 服务器在沙箱外执行，Atlas 无法限制它的读写范围。</p>
      <pre>{a.externalArgs}</pre>
    </>}
    {a.gui && <>
      <p className="rv-danger">将直接操作本机屏幕，不受沙箱限制。执行前会再次核对目标窗口和画面。</p>
      <p>{a.gui.summary}</p>
      {a.gui.details.length > 0 && <pre>{a.gui.details.join("\n")}</pre>}
    </>}
    {a.cloud && <>
      <p>云沙箱 · {a.cloud.summary}</p>
      <pre>{a.cloud.command}</pre>
      {a.cloud.uploads.length > 0 && <p className="rv-danger">这些文件会离开本机 · {a.cloud.uploads.join("、")}</p>}
      {a.cloud.downloads.length > 0 && <p>取回项目目录 · {a.cloud.downloads.join("、")}</p>}
      <p>联网 · {a.cloud.network}</p>
      {a.cloud.boundaries.map((text, i) => <p key={i}>{text}</p>)}
    </>}
    <details className="rv-approval-meta">
      <summary>审批依据<ChevronRight className="rv-caret" size={14} /></summary>
      <p>{a.why}</p>
      <p>{a.toolName} · {a.effectType} · {a.scopeKind} · {a.reversibility}</p>
    </details>
  </>;
}

export function PendingAction({ item, privilege, act }: {
  item: UiPending;
  privilege: string;
  act: RunAction;
}) {
  const [text, setText] = useState("");
  const { kind, approval, handoff, question } = item;
  const { busy, submit } = useSubmit((path, body) => act(path, { ...(body as object), runId: item.runId }), "/api/pending/" + encodeURIComponent(item.pendingId));

  return <fieldset className="rv-action" disabled={busy} aria-busy={busy} data-pending-kind={kind}>
    {kind === "APPROVAL" && approval && <>
      <h3><ShieldCheck size={18} />允许{toolTitle(approval.toolName)}吗？</h3>
      <ApprovalFacts approval={approval} privilege={privilege} />
      <div className="rv-buttons">
        <button className="rv-primary" onClick={() => submit({ kind, approved: true })}>批准</button>
        {!approval.humanApproval && <button
          title="只对这次执行生效，仍需逐次确认的操作除外"
          onClick={() => submit({ kind, approved: true, alwaysForRun: true })}
        >批准并在本次执行中自动放行一般操作</button>}
        <button className="rv-danger" onClick={() => submit({ kind, approved: false, reason: "用户在界面上拒绝" })}>拒绝</button>
      </div>
    </>}
    {kind === "HANDOFF" && handoff && <>
      <h3><Hand size={18} />需要你接手一步</h3>
      <p>{handoff.instructions}</p>
      <p className="rv-muted">完成后应看到</p>
      <p>{handoff.expectedCompletion}</p>
      <textarea rows={2} aria-label="接手说明" placeholder="补充说明（可选）" value={text} onChange={(e) => setText(e.target.value)} />
      <div className="rv-buttons">
        <button className="rv-primary" onClick={() => submit({ kind, note: text })}>我做完了</button>
        <span className="rv-muted">Atlas 会重新核实结果。</span>
      </div>
    </>}
    {kind === "QUESTION" && question && <>
      <h3><CircleHelp size={18} />需要你决定</h3>
      <p>{question.question}</p>
      <div className="rv-buttons">
        {question.options.map((choice, i) =>
          <button key={i} onClick={() => submit({ kind, choice })}>{choice}</button>)}
      </div>
      <textarea rows={2} aria-label="自定义回答" placeholder="也可以直接写下你的回答" value={text} onChange={(e) => setText(e.target.value)} />
      <div className="rv-buttons">
        <button className="rv-primary" disabled={!text.trim()} onClick={() => submit({ kind, choice: text.trim() })}>提交回答</button>
        <button onClick={() => submit({ kind, choice: "" })}>你自己定</button>
      </div>
    </>}
  </fieldset>;
}

export type ResumeService = Pick<UiServiceInfo, "approvalModeId" | "executionPrivilege">;

interface ResumeContext extends HTMLElement {
  configure(detail: UiRunDetail, service: ResumeService, enable: (ready: boolean) => void): void;
}

function RecoveryItems({ items }: { items: UiRecoveryItem[] }) {
  return items.map((item, i) => {
    const ids = [item.toolCallId, item.actionId, item.jobId].filter(Boolean).join(" · ");
    return <p key={i}><bdi>{item.what}</bdi> · {item.sideEffectState}
      {ids && <small className="rv-muted"> · <bdi>{ids}</bdi></small>}
    </p>;
  });
}

export function RecoveryHistory({ detail }: { detail: UiRunDetail }) {
  const { decisions } = detail.recovery;
  if (!decisions.length) return null;
  return <details className="rv-issues" data-testid="recovery-history">
    <summary>人工核实记录 · {decisions.length}<ChevronRight className="rv-caret" size={14} /></summary>
    {decisions.map((entry) => <div key={entry.recoveryCheckpointId}>
      <strong>{entry.decision === "ABORT" ? "停止执行" : "已核实，继续执行"}</strong>
      <span className="rv-muted"> · {new Date(entry.at).toLocaleString()} · {entry.recoveryCheckpointId}</span>
      <RecoveryItems items={entry.items} />
      {entry.note && <p>说明 · <bdi>{entry.note}</bdi></p>}
    </div>)}
  </details>;
}

export function RecoveryAction({ detail, act, service }: { detail: UiRunDetail; act: RunAction; service: ResumeService }) {
  const [note, setNote] = useState("");
  const [ready, setReady] = useState(false);
  const context = useRef<ResumeContext>(null);
  const environment = createElement("atlas-resume-context", { ref: context });
  useLayoutEffect(() => {
    context.current?.configure(detail, service, setReady);
  }, [detail, service]);
  const { busy, submit } = useSubmit(act, "/api/runs/" + encodeURIComponent(detail.runId) + "/resume");
  if (detail.liveInThisProcess) return null;
  // 有未知副作用时必须显式选择，普通恢复按钮不能绕过这一步。
  if (detail.status === "RECOVERY_REQUIRED") {
    const { checkpointId, items } = detail.recovery;
    if (!checkpointId || !items.length) return <p className="rv-danger">缺少核实检查点或操作记录，请刷新后核对。</p>;
    const decide = (recoveryDecision: UiRecoveryDecision["recoveryDecision"]) => submit({
      recoveryCheckpointId: checkpointId, recoveryDecision, recoveryNote: note,
    } satisfies UiRecoveryDecision);
    return <fieldset className="rv-action" disabled={busy} aria-busy={busy}>
      <h3><TriangleAlert size={18} />请先核实操作结果</h3>
      <p>以下操作可能已经生效。请到目标位置核实后再决定是否继续。</p>
      <small className="rv-muted">检查点 · {checkpointId}</small>
      <RecoveryItems items={items} />
      <textarea rows={2} aria-label="核实说明" placeholder="记录核实结果（保存到本地历史和 Trace）" value={note} onChange={(e) => setNote(e.target.value)} />
      {environment}
      <div className="rv-buttons">
        <button className="rv-primary" disabled={!ready} onClick={() => decide("CONTINUE")}>已核实，继续执行</button>
        <button className="rv-danger" onClick={() => decide("ABORT")}>停止并取消</button>
      </div>
    </fieldset>;
  }
  if (!["RUNNING", "WAITING_FOR_APPROVAL", "WAITING_FOR_INTERACTION", "CANCELLED", "PAUSED"].includes(detail.status)) return null;
  return <div className="rv-buttons rv-resume">
    {detail.status === "PAUSED" ? <span className="rv-muted">恢复后将沿用原任务和剩余预算。</span>
      : detail.status !== "CANCELLED" && <span className="rv-warning">服务当前没有在执行此任务，之前的运行可能已中断。</span>}
    {environment}
    <button disabled={busy || !ready} onClick={() => submit({})}><RotateCcw size={14} />恢复执行</button>
  </div>;
}

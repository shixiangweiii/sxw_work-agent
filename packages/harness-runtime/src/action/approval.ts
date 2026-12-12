/** 审批的所有出口都返回一个决定，由批执行器统一结束等待。 */
import { makeError, type RuntimeErrorRecord } from "../types/error.js";
import { digest } from "../types/ids.js";
import type { ApprovalDecision, PreparedAction } from "../types/tool.js";
import type { BatchDeps } from "./settle-batch.js";

interface ApprovalResult {
  decision: ApprovalDecision;
  failure?: RuntimeErrorRecord;
}

function refused(code: string, category: RuntimeErrorRecord["category"], reason: string): ApprovalResult {
  return {
    decision: { approved: false, decidedBy: "UNDECLARED", reason },
    failure: makeError({
      code, source: "RUNTIME", category, retryability: "AFTER_USER_ACTION",
      sideEffectState: "NOT_STARTED", safeMessage: reason,
    }),
  };
}

export async function requestApproval(
  action: PreparedAction,
  { approvalPolicy, approvalDecider, signal }: Pick<BatchDeps, "approvalPolicy" | "approvalDecider" | "signal">,
): Promise<ApprovalResult> {
  const cancelled = () => refused("APPROVAL_CANCELLED", "CANCELLED", "审批等待已取消，未执行操作");
  if (signal.aborted) return cancelled();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: () => void;
  const interrupted = new Promise<ApprovalResult>((resolve) => {
    onAbort = () => resolve(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    const ms = approvalPolicy.approvalTimeoutMs;
    if (ms && ms > 0) {
      timer = setTimeout(() => resolve(refused("APPROVAL_TIMEOUT", "TIMEOUT",
        "审批等待超过 " + ms + "ms，按拒绝处置")), ms);
    }
  });
  try {
    const answer = await Promise.race([approvalDecider(action).then((decision) => ({ decision })), interrupted]);
    if (signal.aborted) return cancelled();
    const { decision } = answer;
    if (decision.approved && action.resolvedEffect.humanApproval &&
        (decision.decidedBy !== "HUMAN" || digest(JSON.stringify(action.normalizedInput)) !== action.inputDigest)) {
      return refused("APPROVAL_INVALID_GRANT", "AUTHORIZATION", "此动作需要对当前参数逐次人工批准");
    }
    return answer;
  } catch {
    // 通道异常可能包含未脱敏文本，保留来源与错误码即可。
    return refused("PORT_APPROVAL_DECIDER_THREW", "INTERNAL", "审批通道异常，未获得批准");
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort!);
  }
}

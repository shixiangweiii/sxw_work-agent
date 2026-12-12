/** 普通夹具模拟页面所见的项目、审批和预算版本，过时/坏请求测试直接发原文。 */
import type { RunningService } from "../../../../workagent-service/src/server.js";

export function webCommand(service: RunningService, path: string, body: unknown) {
  const info = service.host.info();
  const pending = path.startsWith("/api/pending/")
    ? service.host.pending().find((p) => path.endsWith("/" + p.pendingId)) : undefined;
  return {
    activeWorkspaceId: service.workspaces.activeEntry()!.id,
    expectedApprovalMode: info.approvalModeId,
    ...(path === "/api/runs" || path === "/api/preferences" ? { expectedBudgetVersion: info.budgetVersion } : {}),
    ...(pending ? { runId: pending.runId } : {}),
    ...(body as object),
  };
}

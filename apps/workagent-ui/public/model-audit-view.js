/** 审计请求可能跨越切换和重绘，只允许当前视图的最新响应提交。 */
export function createAuditLifecycle(S, api, renderModelAuditPanel) {
  function bindModelAuditView(entry, call, panel) {
    entry.view = { call, panel };
    // 构造行时 panel 还没有接进 document，初次内容必须在这里直接画。
    renderModelAuditPanel(panel, call, entry);
  }

  function renderCurrentModelAuditEntry(entry) {
    const view = entry.view;
    if (!view || !view.panel.isConnected) return false;
    renderModelAuditPanel(view.panel, view.call, entry);
    return true;
  }

  function modelAuditResponseCanCommit(owner, entry, requestRevision) {
    return S.modelAuditUi === owner &&
      S.runId === entry.runId &&
      owner.entries.get(entry.key) === entry &&
      entry.revision === requestRevision;
  }

  async function loadModelInvocationAudit(entry, force) {
    if (!force && entry.status === "loaded") {
      renderCurrentModelAuditEntry(entry);
      return;
    }
    if (entry.controller) entry.controller.abort();
    const controller = new AbortController();
    const owner = S.modelAuditUi;
    const requestRevision = entry.revision + 1;
    entry.revision = requestRevision;
    entry.controller = controller;
    entry.status = "loading";
    entry.error = "";
    renderCurrentModelAuditEntry(entry);
    let committed = false;
    try {
      const data = await api(
        "/api/runs/" + encodeURIComponent(entry.runId) +
          "/model-invocations/" + encodeURIComponent(entry.invocationId),
        { cache: "no-store", signal: controller.signal },
      );
      if (!modelAuditResponseCanCommit(owner, entry, requestRevision)) return;
      entry.status = "loaded";
      entry.data = data;
      committed = true;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!modelAuditResponseCanCommit(owner, entry, requestRevision)) return;
      entry.status = "error";
      entry.error = error instanceof Error ? error.message : String(error);
      committed = true;
    } finally {
      if (entry.revision === requestRevision && entry.controller === controller) {
        entry.controller = null;
      }
    }
    // Run 刷新可能已经替换 DOM；只画 entry 当前登记的挂载点，不碰请求开始时的旧节点。
    if (committed) renderCurrentModelAuditEntry(entry);
  }

  return { bindModelAuditView, loadModelInvocationAudit };
}

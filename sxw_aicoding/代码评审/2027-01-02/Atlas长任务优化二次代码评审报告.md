# Project Atlas（`sxw_work-agent`）长任务优化二次代码评审报告

> **评审日期**：2027-01-02<br>
> **评审基线**：`main@8618962` + 当前未提交工作区改动（`69` 个已跟踪文件修改，`+1,017 / -193` 行；新增 `6` 个源码/验证文件：[register-artifact.ts](../../../tools/common/src/mech/register-artifact.ts)、[update-memory.ts](../../../tools/common/src/mech/update-memory.ts)、[store.ts](../../../tools/common/src/memory/store.ts)、[delivery.ts](../../../apps/cli/src/verify/delivery.ts)、[memory.ts](../../../apps/cli/src/verify/memory.ts)、[read-scope.ts](../../../apps/cli/src/verify/read-scope.ts)）<br>
> **对照基线**：[2027-01-02-Atlas长任务持久化上下文记忆实测验收报告.md](../../验收报告/2027-01-02-Atlas长任务持久化上下文记忆实测验收报告.md)、[2027-01-02-Atlas实测优化建议与实施方案.md](../../验收报告/2027-01-02-Atlas实测优化建议与实施方案.md)、[2027-01-02-Atlas长任务优化实施与回归记录.md](../../验收报告/2027-01-02-Atlas长任务优化实施与回归记录.md)<br>
> **评审方式**：全量未提交 diff 逐文件代码审查 + 核心状态机/边界路径源码核对 + 本地只读自动化验证复跑 + macOS `sandbox-exec` 实测探针（**本次严格只读，未修改、暂存或回退任何仓库代码**）

---

## 一、总览与总体结论

### 1.1 本次验证 vs 尚未验证范围

以下检查均在当前未提交工作区上**本次亲自执行**（只读，退出码均为 `0`，无工作区残留）：

| 检查项 | 本次实测结果 | 覆盖范围与说明 |
| --- | --- | --- |
| `npm run typecheck` | **PASS** | 根工程 + `@workagent/ui` 严格类型检查零错误 |
| `git diff --check` | **PASS** | 无冲突标记与行尾空白错误 |
| `npm run verify:tools` | **PASS（31 / 31）** | 17 条架构边界零命中、22 个工具声明、21 个工具 schema 透传与标量子集、三方法路由全绿 |
| `npm run verify:delivery` | **PASS（12 / 12）** | D1–D12：局部修订继承、只读补登记、外部修改人工采用、普通任务缺口、重复命令防护 |
| `npm run verify:read-scope` | **PASS（13 / 13）** | A1–A6、B1–B4、C1–C3：读取边界、外读提醒、失败保护、计划/笔记/目标进展止损 |
| `npm run verify:memory` | **PASS（18 / 18）** | M0–M15：按需启用、低信任快照、人工确认、防覆盖、恢复/压缩/子任务隔离 |
| `npm run verify:file-recovery` | **PASS（25 / 25）** | F1–F22、P03–P04、V-04：强杀后文件恢复、同批补登记与后项编辑、收尾防篡改 |
| `npm run verify:ui` | **PASS（123 / 123）** | 服务边界、SSE 游标与 `RunPaused` 命名通知、审批投影与鉴权 |
| `npm run verify:conversations` | **PASS（27 / 27）** | G1–G5 等：追问历史带入 `status`、`outcomeKind` 与有界 `incompleteItems` |
| macOS `sandbox-exec` 实测探针 | **复现 1 处缺口** | 独立 `/tmp` 临时目录实测 [sandbox.ts](../../../tools/common/src/exec/sandbox.ts#L154-L162) `protect()` 规则（测完即删）：验证了直接覆写、大小写变体、硬链与 `mv .atlas` 均被拦截，同时复现 `R2-P2-1` 的未建目录软链占位缺口 |

**尚未验证范围（需显式区分）**：

1. **全量 `npm run verify:all`**：作者在[实施与回归记录](../../验收报告/2027-01-02-Atlas长任务优化实施与回归记录.md)中报告 57 个注册入口 / 58 份脚本共 1,114 项全绿；本次复核重点重跑了与本轮改动直接相关的 7 个核心套件（合计 249 条判据全绿），未逐一重跑 `verify:workspace` 等其余套件。
2. **真实线上模型（`deepseek-flash`）回归**：本轮新增的 `register_artifact`、`edit_file` 版本续签、`update_notes` 与 `update_plan` 协同、`--read-scope workspace` 及 `--project-memory` / `--memory-file` 均仅在确定性脚本模型与回环端点上完成了协议与契约验证；真实模型在复杂长任务中对这些新工具与提示词约束的遵循度，建议在修复 P1 后抽测 2–3 个真实场景复验。

---

### 1.2 优化项落实情况对照

| 原实测编号 | 优化目标 | 当前实现与评审判断 | 关联问题 |
| --- | --- | --- | --- |
| **F-01** | `edit_file` 继承本 Run 已核实交付版本，终版交付不误判 | 主路径清晰，F20–F22 强杀恢复扎实；但同 Run 内“交付 → 未声明覆盖写 → `edit_file`”存在误拒与死锁 | [`R2-P1-1`](#r2-p1-1) |
| **N-01** | `register_artifact` 只读复核/补登记 + 已成功 Shell 防重复执行 | 职责边界干净，不冒认无来源旧文件；存在防重跑拦截后不可抵消、非法 `adopt` 先弹窗、APFS 大小写报错偏误 | [`R2-P2-2`](#r2-p2-2)、[`R2-P2-3`](#r2-p2-3)、[`R2-P3-3`](#r2-p3-3) |
| **N-02** | 普通任务明确交付缺口统一判定与同路径销账 | 逻辑闭环完整，D7/D10/F21 已覆盖，未发现回归 | — |
| **F-02** | 区分 `PLAN` / `NOTES` / `GOAL` 判重，避免计划转笔记误伤与控制空转 | 设计克制、判据充分，C1–C3 已覆盖，未发现回归 | — |
| **F-03** | 区分可纠正普通读取错误与策略/权限/写入失败 | `readFailures` 扣减精确，不洗白写/权限/GUI/模型失败；但非只读工具的 `POLICY_DENIED` 漏出 `failed` 统计 | [`R2-P1-2`](#r2-p1-2) |
| **F-04** | 新增 `--read-scope host\|workspace` 与连续外读提醒 | 策略、执行器、恢复冻结与工作区切换一致；受 `R2-P1-2` 影响，`edit_file` 越界拒绝不累计失败保护 | [`R2-P1-2`](#r2-p1-2) |
| **F-05** | 追问历史带入 `status`、`outcomeKind` 与有界 `incompleteItems` | 实现干净，G4–G5 验证充分，未发现回归 | — |
| **F-06** | SSE 新增 `RunPaused` 独立命名通知 | 不占事件游标，关闭/驱逐并发安全，前端重连回读详情，未发现回归 | — |
| **长期记忆** | 按需启用两层 Markdown 记忆、低信任冻结快照与逐次人工确认写回 | 隔离、脱敏投影、压缩与恢复绑定整体严谨；存在沙箱本地 DoS 缺口及 2 处体验/正则细节 | [`R2-P2-1`](#r2-p2-1)、[`R2-P3-1`](#r2-p3-1)、[`R2-P3-2`](#r2-p3-2) |

---

### 1.3 问题分级总表

| 编号 | 级别 | 模块 | 问题摘要 | 核心位置 |
| --- | :---: | --- | --- | --- |
| [`R2-P1-1`](#r2-p1-1) | **P1** | 交付结算 | `settleDelivery` 把“同 Run 未声明覆盖写后的 `edit_file`”误判为外部篡改，阻断显式声明并吞掉 `VERIFIED_FILE_EDIT` 导致登记死锁 | [settle-batch.ts:988-1035](../../../packages/harness-runtime/src/action/settle-batch.ts#L988-L1035) |
| [`R2-P1-2`](#r2-p1-2) | **P1** | 进展保护 | 非只读工具的 `POLICY_DENIED` 不计入 `consecutiveFailures`，`UNLIMITED` 模式下可绕过连续失败止损 | [progress-guard.ts:152-203](../../../packages/harness-runtime/src/loop/progress-guard.ts#L152-L203) |
| [`R2-P2-1`](#r2-p2-1) | **P2** | 记忆安全 | `.atlas` 未建前 `sandbox-exec` 允许建软链造成持久 DoS；`.memory-lock` 未入保护列表且 `db.ts` 仅自愈 `.mutex` 后缀 | [sandbox.ts:154-162](../../../tools/common/src/exec/sandbox.ts#L154-L162)、[store.ts:126-130](../../../tools/common/src/memory/store.ts#L126-L130)、[db.ts:62-77](../../../packages/store-sqlite/src/db.ts#L62-L77) |
| [`R2-P2-2`](#r2-p2-2) | **P2** | 交付结算 | 重复执行防护拦下误重跑后留下的 `SKIPPED (required: true)` 无法被后续同路径合规交付抵消，锁死非 `SUCCESS` 结算 | [settle-batch.ts:406-416](../../../packages/harness-runtime/src/action/settle-batch.ts#L406-L416)、[settle-outcome.ts:60-75](../../../packages/harness-runtime/src/verification/settle-outcome.ts#L60-L75) |
| [`R2-P2-3`](#r2-p2-3) | **P2** | 审批交互 | `ArtifactEffectResolver` 对缺参/空白/与 `verify_only` 冲突的 `adopt` 调用先弹人工审批卡，批准后才被执行器拒绝 | [register-artifact.ts:60-68](../../../tools/common/src/mech/register-artifact.ts#L60-L68) |
| [`R2-P3-1`](#r2-p3-1) | **P3** | 记忆校验 | 敏感字段过滤豁免正则区分大小写，误伤小写 `token: 8192` 等常见文本 | [store.ts:39-41](../../../tools/common/src/memory/store.ts#L39-L41) |
| [`R2-P3-2`](#r2-p3-2) | **P3** | 记忆体验 | 清空记忆落盘 0 字节文件后仍每轮注入空 `MEMORY_*` 低信任块；无变更 `update_memory` 仍弹审批卡 | [store.ts:121-147](../../../tools/common/src/memory/store.ts#L121-L147)、[compile.ts:708-712](../../../packages/harness-runtime/src/context/compile.ts#L708-L712)、[update-memory.ts:48-62](../../../tools/common/src/mech/update-memory.ts#L48-L62) |
| [`R2-P3-3`](#r2-p3-3) | **P3** | 交付复核 | macOS 大小写不敏感 APFS 上路径大小写与磁盘不一致时，`readArtifactFile` 误报“不能通过链接交付” | [register-artifact.ts:81-82](../../../tools/common/src/mech/register-artifact.ts#L81-L82) |

---

### 1.4 经逐行核验值得肯定的扎实设计

- **边界纪律零妥协**：17 条机械边界规则（`verify:tools` A 段）全绿，记忆与交付核验逻辑全部留在 `tools/common`，未向 Runtime 泄漏具体工具名或路径语义。
- **长期记忆的防泄漏与隔离**：[compile.ts:708-712](../../../packages/harness-runtime/src/context/compile.ts#L708-L712) 将记忆放在用户侧低信任块，[projection.ts:133-135](../../../apps/workagent-service/src/projection.ts#L133-L135) 在时间线隐藏 `update_memory` 入参正文，[compose.ts:392](../../../apps/cli/src/compose.ts#L392) 将 `memory.protectedFiles` 同步注入子 Agent `excludedPaths`，且切换项目时仅重新绑定项目记忆而保留跨项目用户偏好。
- **后台命令与防重跑联动准确**：[run-shell.ts](../../../tools/common/src/exec/run-shell.ts) 把 `COMPLETED_WITHOUT_ARTIFACT` 保留在后台作业闭包里，经 `manage_process` 收取后不丢失；`ShellEffectResolver` 计算 `digest` 时剥离 `description` 与 `artifact_path`，使后续追加声明精确命中原操作。
- **进展保护数学严谨**：[progress-guard.ts:152-203](../../../packages/harness-runtime/src/loop/progress-guard.ts#L152-L203) 通过 `Math.min(failures, readFailures)` 仅抵扣可纠正的纯文件读取失败，并把 `PLAN`、`NOTES`、`GOAL` 独立判重，既消除了“计划转笔记”误警，又保住了控制空转止损（纯控制 6 批上限）。
- **SSE 暂停通知并发安全**：[run-host.ts](../../../apps/workagent-service/src/run-host.ts) 与 [server.ts](../../../apps/workagent-service/src/server.ts) 在连接关闭、Run 从内存表驱逐和重连读 SQLite 场景下均能准确发送 `RunPaused`，不破坏事件游标连续性。

---

## 二、P1 必改问题详解（合入前建议修复）

<a id="r2-p1-1"></a>
### R2-P1-1 · `settleDelivery` 把“同 Run 未声明覆盖写后的 `edit_file`”误判为外部篡改并造成登记死锁

- **位置**：[settle-batch.ts:988-1035](../../../packages/harness-runtime/src/action/settle-batch.ts#L988-L1035)
- **当前代码核心逻辑**：
  ```ts
  // settle-batch.ts:988-1000
  function fileEvidence(deps: DeliveryDeps, batch: DeliveryEvidence, path: string) {
    ...
    const hash = check?.ok ? check.contentHash : undefined;
    return { contentHash: write?.contentHash ?? hash, deliveryHash: check?.role === "DELIVERABLE" ? hash : undefined };
  }

  // settle-batch.ts:1020-1032
  if (revision && verified) {
    const { path, kind, content, beforeHash } = revision;
    const { deliveryHash } = fileEvidence(deps, batch, path);
    if (deliveryHash && deliveryHash !== beforeHash) {
      return "\n[未续签] 编辑前文件已与原交付版本不同。请核实外部变更，禁止为登记覆盖文件。";
    }
    const role = revision.role ?? (deliveryHash ? "DELIVERABLE" : undefined);
    if (role) {
      artifact = { logicalId: path, path, kind, content, role, reportRegistration: true };
    } else {
      const contentHash = createHash("sha256").update(content).digest("hex");
      if (beforeHash !== contentHash) signal({ kind: "VERIFIED_FILE_EDIT", detail: path, contentHash });
    }
  }
  ```
- **复现与触发机理**：
  1. **Turn 1**：模型执行 `write_file("report.md", "v1", artifact_role="DELIVERABLE")`，`artifactChecks[0]` 记下 `{ logicalId: "report.md", role: "DELIVERABLE", ok: true, contentHash: H1 }`。
  2. **Turn 2**：模型重整报告时调用 `write_file("report.md", "v2")`（漏传 `artifact_role`，在真实模型长任务中很常见）。`completionSignals` 记下 `{ kind: "UNDECLARED_FILE_WRITE", detail: "report.md", contentHash: H2, priorChecks: 1 }`。此时 `fileEvidence("report.md")` 返回 `{ contentHash: H2, deliveryHash: H1 }`。
  3. **Turn 3**：模型对 `report.md` 做局部修订，调用 `edit_file("report.md", "v2", "v3", artifact_role="DELIVERABLE")`（或者显式传 `artifact_role="INTERMEDIATE"`，或者不传 `artifact_role` 打算随后调用 `register_artifact`）。
  4. 执行与回读核验均通过，此时 `beforeHash === H2`（完全等于本 Run 轮次 2 自己核验写入的 `contentHash`，**不存在任何外部篡改**）。
  5. 进入 `settleDelivery` 第 1022 行：`deliveryHash` 为 `H1`，`beforeHash` 为 `H2`，`deliveryHash !== beforeHash` 成立，函数**立刻早退**。
- **实际后果（三重连锁失效）**：
  1. **误拒显式声明**：即使模型在 Turn 3 明确传了 `artifact_role="DELIVERABLE"` 或 `artifact_role="INTERMEDIATE"`，也被错误拒绝，并收到误导性提示“请核实外部变更，禁止为登记覆盖文件”；
  2. **吞掉 `VERIFIED_FILE_EDIT` 造成 `register_artifact` 死锁**：早退跳过了第 1030 行的 `signal({ kind: "VERIFIED_FILE_EDIT", detail: path, contentHash: H3 })`，导致 `fileEvidence.contentHash` 停留在旧的 `H2`，而磁盘内容已经变成 `H3`；模型下一步按指引调用 `register_artifact("report.md")` 时，`source.contentHash (H2) !== contentHash (H3)` 必然失败；
  3. **收尾必然判 `FAILED`**：`artifactChecks` 仍指向 `H1`，收尾 `diskDeliveryCheck` 校验磁盘 `H3 !== H1` 直接判整次 Run `FAILED`。模型既被提示禁止覆盖文件，又无法只读补登记，只能把自己的合法编辑伪装成“外部修改”去弹人工 `adopt` 审批，或违背提示重新 `write_file`。
- **修复建议**：
  - 在 `settleDelivery` 同时取 `{ contentHash, deliveryHash } = fileEvidence(deps, batch, path)`：
    - **真实外部漂移**（`deliveryHash && beforeHash !== contentHash`）：文件在编辑前已经偏离本 Run 任何已核验版本（`beforeHash` 既不等于 `deliveryHash`，也不等于最近一次未声明写入/编辑的 `contentHash`）。保留当前早退拒绝逻辑，确保 `verify:delivery` D3（不默默认领未知外部改动）继续成立；
    - **本 Run 自产版本衔接**（`beforeHash === contentHash` 且 `deliveryHash && deliveryHash !== beforeHash`，即此前发生了同 Run 未声明覆盖写）：
      - 若本次 `edit_file` 显式传了 `revision.role`（`"DELIVERABLE"` 或 `"INTERMEDIATE"`），按声明正常登记新版本；
      - 若未传 `revision.role`，**不自动继承**旧的 `DELIVERABLE` 角色，但正常走第 1029–1031 行写入 `VERIFIED_FILE_EDIT(H3)`，使后续 `register_artifact(path)` 可只读补登记并恢复一致状态。
- **建议补充的判别力用例（加入 `verify:delivery`）**：
  - 序列 A：`write_file(v1, DELIVERABLE)` → `write_file(v2)`（无角色）→ `edit_file(v2→v3, DELIVERABLE)` ⇒ 应登记 `v3` 并结算 `SUCCESS`；
  - 序列 B：`write_file(v1, DELIVERABLE)` → `write_file(v2)`（无角色）→ `edit_file(v2→v3)`（无角色）→ `register_artifact(path)` ⇒ 应零人工审批只读补登记 `v3` 并结算 `SUCCESS`；
  - 对照保留 D3：`write_file(v1, DELIVERABLE)` → 磁盘被外部改写为 `v_ext` → `edit_file(v_ext→v3, DELIVERABLE)` ⇒ 仍须拒绝自动/显式洗白并判 `FAILED`。

---

<a id="r2-p1-2"></a>
### R2-P1-2 · 非只读工具的 `POLICY_DENIED` 不计入 `consecutiveFailures`，`UNLIMITED` 模式下可绕过失败止损

- **位置**：[progress-guard.ts:152-203](../../../packages/harness-runtime/src/loop/progress-guard.ts#L152-L203)、[settle-batch.ts:286](../../../packages/harness-runtime/src/action/settle-batch.ts#L286)、[settle-batch.ts:449-457](../../../packages/harness-runtime/src/action/settle-batch.ts#L449-L457)
- **当前代码核心逻辑**：
  ```ts
  // settle-batch.ts:449-457
  if (verdict.decision === "DENY") {
    causeByCall.set(call.toolCallId, "POLICY_DENIED");
    settleError(call.toolCallId, verdict.error);
    ...
    continue; // 不执行 handler，因此不产生 ExecutionAttempt，也不产生 rejectedInputs
  }

  // settle-batch.ts:286
  ...((cause === "NO_APPROVAL" || cause === "POLICY_DENIED") && { approvalMissing: true as const }),

  // progress-guard.ts:152-163 & 197
  const files = new Set(observed.filter(({ toolName, resolvedEffect: effect }) =>
    effect.effectType === "READ" && (effect.scope.kind === "FILE" || effect.scope.kind === "DIRECTORY") &&
    registry.get(toolName)?.definition.idempotency.isReadOnly).map((a) => a.id));
  ...
  const readDenied = observed.some((a) => {
    const result = outcome.results[a.batchIndex];
    return files.has(a.id) && result?.type === "tool_result" && result.approvalMissing;
  });
  ...
  failed: outcome.rejectedInputs.length > 0 || failed.length > 0 || readDenied,
  ```
- **复现与触发机理**：
  - 所有在策略阶段被直接 `DENY` 的工具调用（跳过 `ExecutionAttempt`，也未进入 `rejectedInputs`）包括：
    1. `--read-scope workspace` 下对工作区外文件的 `edit_file`（`effectType === "WRITE"`, `readsTarget === true` → `POLICY_READ_SCOPE`）；
    2. 启用记忆时 `write_file` / `edit_file` 命中 `.atlas/MEMORY.md` 或用户记忆文件（`PROTECTED_FILE`）；
    3. `SANDBOXED` 下 `write_file` 写工作区外路径（`OUTSIDE_WORKSPACE`）；
    4. `update_memory` 触发前置校验失败（如超长、含疑似凭证、`base_hash` 不匹配 → `MEMORY_VALIDATION`）。
  - 以上四类工具均满足 `effectType === "WRITE"` 且 `isReadOnly === false`，因此**都不在 `files` 集合中**。
  - 结果 `readDenied === false`、`failed.length === 0`、`rejectedInputs.length === 0` → `summarizeBatch().failed === false` → 主循环中 `consecutiveFailures` **始终保持 0**。
  - 只要模型每轮略微变换参数（例如轮流尝试不同越界路径、不同 `reason` 或改写正文反复撞 `MEMORY_VALIDATION`），就能同时避开 `ProgressGuard` 的精确输入循环检测；在 `UNLIMITED` 长任务模式下不会触发 `consecutiveFailures` 止损。
  - 现有 [read-scope.ts](../../../apps/cli/src/verify/read-scope.ts) 的 B3 仅以 `read_file(outer(0)..outer(2))` 测试了策略拒绝计数，恰巧只命中了 `files.has(a.id)` 分支，掩盖了所有非只读工具的漏口。
- **修复建议**：
  - 在 `tool_result` 内部结构（或 `BatchOutcome` 辅助字段）中把 `POLICY_DENIED` 与 `NO_APPROVAL` 显式区分（例如增加 `policyDenied: true as const`，不与缺失人工审批混用一个布尔值）；
  - 在 `summarizeBatch` 中将 `policyDenied` 覆盖到**全部工具**（`observed.some(...)` 不再限制 `files.has(a.id)`），纳入 `failed: ... || policyDenied`，且同步确保 `readFailure` 为 `false`（策略拒绝不能被后续成功只读清除）。
- **建议补充的判别力用例（加入 `verify:read-scope` 或 `verify:memory`）**：
  - 在 `--read-scope workspace` 下连续对不同越界路径调用 `edit_file`（或开启 `--memory-write` 后连续用不同含敏感词/错 `base_hash` 的内容调用 `update_memory`），在 `maxConsecutiveFailures=3` 时应稳定触发 `BUDGET_EXHAUSTED`；去掉非只读 `policyDenied` 计入逻辑后该断言立刻翻红。

---

## 三、P2 边界加固与交互/结算问题详解

<a id="r2-p2-1"></a>
### R2-P2-1 · 长期记忆沙箱防护的两处本地持久 DoS 缺口（`.atlas` 未建前可软链占位 + `.memory-lock` 未受保护且不自愈）

- **位置**：[sandbox.ts:154-162](../../../tools/common/src/exec/sandbox.ts#L154-L162)、[store.ts:126-130](../../../tools/common/src/memory/store.ts#L126-L130)、[db.ts:62-77](../../../packages/store-sqlite/src/db.ts#L62-L77)
- **缺口 A：`.atlas/` 尚未创建时，`sandbox-exec` 允许建立 `.atlas` 符号链接（本次已实测复现）**
  - 先确认已守住的边界：本次在 macOS 独立临时目录用真实 `sandbox-exec` 按 `sandbox.ts` 生成的 SBPL 逐项实测，无论 `.atlas/MEMORY.md` 是否已存在，直接覆写、大小写变体（`.ATLAS/memory.md`）、硬链覆写、`mv .atlas`、以及写临时文件再 `mv` 替换均被内核拒绝（exit ≠ 0）。
  - **实测复现的缺口**：[sandbox.ts:154-162](../../../tools/common/src/exec/sandbox.ts#L154-L162) 对祖先目录仅添加了：
    ```scheme
    (deny file-write-unlink (literal "/private/.../ws/.atlas"))
    ```
    当新工作区启用 `--project-memory` 且尚未创建过 `.atlas/` 目录时，沙箱进程内执行：
    ```bash
    mkdir -p evil && ln -s evil .atlas && echo PWNED > evil/MEMORY.md
    ```
    实测 **退出码为 `0`**，`.atlas -> evil` 符号链接创建成功。
  - **影响**：虽然 [store.ts:76-78](../../../tools/common/src/memory/store.ts#L76-L78) 的 `safeRealpath(dirname(path)) !== dirname(path)` 成功挡住了记忆内容投毒，但该工作区后续每一次新 Run 在 `makeRunSpec` 阶段调用 `memory.snapshot()` 时都会直接抛出 `MemoryError`（持久 DoS），直到人工删除该软链。
- **缺口 B：`.memory-lock` 锁文件未纳入写保护，且 `db.ts` 仅自愈 `.mutex` 后缀**
  - [store.ts:127-129](../../../tools/common/src/memory/store.ts#L127-L129) 使用 `target(scope) + ".memory-lock"` 作为写锁文件，传给 [db.ts:78](../../../packages/store-sqlite/src/db.ts#L78) 的 `withFileMutex`。
  - 问题 1：`protectedFiles` 仅包含记忆 `.md` 文件本身，不包含 `.memory-lock`。在 `SANDBOXED` 模式下，`run_shell` 和 `write_file` 均可自由覆盖 `.atlas/MEMORY.md.memory-lock`（写入非 SQLite 垃圾字节，或替换为符号链接/FIFO）。
  - 问题 2：[db.ts:66](../../../packages/store-sqlite/src/db.ts#L66) 的损坏锁自动重建守卫写死了后缀：
    ```ts
    if (sqliteCode(error) !== 26 || !path.endsWith(".mutex")) throw error;
    ```
    一旦 `.atlas/MEMORY.md.memory-lock` 被写入任意非 SQLite 内容，`SQLITE_NOTADB`（code 26）不会被自动修复，后续所有 `update_memory(scope="project")` 永久报错，直至人工删除锁文件。
- **修复建议**：
  1. 在 `sandbox.ts` 的 `protect()` 中，对尚未存在的受保护文件祖先目录（或直接对记忆文件的父目录 `.atlas`），在目录尚不存在时增加 `(deny file-write-create (literal ${sbplString(dir)}))`（因为是 `literal` 精确匹配目录节点本身，不影响目录已存在时在 `.atlas/` 内新建其他兄弟文件，也不影响宿主 Node 进程的 `update_memory` 建目录）；
  2. 将各受保护记忆文件对应的 `.memory-lock` 一并纳入 `protectedFiles`（同时覆盖 `memory.protect` 与 `sandbox.ts`），并在 `db.ts` 中允许无业务数据的单链接 `.memory-lock` 复用同等的损坏锁安全移走与重建逻辑（或统一改为 `.memory-lock.mutex` 命名并同步更新 `.gitignore`）。

---

<a id="r2-p2-2"></a>
### R2-P2-2 · 重复执行防护拦下误重跑后留下的 `SKIPPED (required: true)` 无法被后续合规交付抵消

- **位置**：[settle-batch.ts:406-416](../../../packages/harness-runtime/src/action/settle-batch.ts#L406-L416)、[settle-batch.ts:1150-1170](../../../packages/harness-runtime/src/action/settle-batch.ts#L1150-L1170)、[settle-outcome.ts:60-75](../../../packages/harness-runtime/src/verification/settle-outcome.ts#L60-L75)
- **触发机理**：
  1. 模型先执行了一次未声明 `artifact_path` 的 `run_shell`（产生 `COMPLETED_WITHOUT_ARTIFACT`）。
  2. 稍后模型误尝试给同一条命令加上 `artifact_path` 重新执行；[settle-batch.ts:407-415](../../../packages/harness-runtime/src/action/settle-batch.ts#L407-L415) 先把 `call.toolCallId` 加入 `explicitDeliveries`，再附加 `humanApproval` 防重跑确认。
  3. 在 `AUTO` 无审批环境（或人工点击拒绝重跑）下，该调用未执行，`recordUnmetRequired` 因 `explicitDeliveries.has(call.toolCallId)` 写入一条：
     `{ required: true, status: "SKIPPED", unmetCause: "NO_APPROVAL" | "USER_REJECTED", obligationKey: undefined }`。
  4. 模型收到“请勿仅为登记产物而重跑”提示后，在下一轮改用合规路径（如 `register_artifact` 或 `write_file(..., artifact_role="DELIVERABLE")`）完成交付并通过最终核验。
  5. 结算进入 [settle-outcome.ts:71](../../../packages/harness-runtime/src/verification/settle-outcome.ts#L71)：`unresolvedVerifications` 仅当 `v.unmetCause === "CANCELLED"` 且 `v.obligationKey` 匹配后续 `PASSED` 项时才予抵消。于是这条被拦截的误重跑永久保留在 `incompleteItems` 中，把整次 Run 锁死在 `COMPLETED_WITH_LIMITS`（或 `USER_REJECTED`），`/goal` 模式也会因此无法达成。
- **修复建议**：
  - 区分“被拒绝的必要副作用”与“防重跑拦截的冗余声明”：对第 409–415 行命中 `COMPLETED_WITHOUT_ARTIFACT` 的拦截分支，不盲目记录不可抵消的 `required: true` 失败项，而是交由 `MISSING_DELIVERY(declaredArtifact)`（或带同路径 `obligationKey` 的可销账缺口）来约束交付完备性——若模型后续不补齐该路径交付物，依然维持 `COMPLETED_WITH_LIMITS`（保住 `verify:delivery` D11/D12）；若模型后续在同一路径完成合规交付并通过最终核验，则允许正常收敛至 `SUCCESS`。

---

<a id="r2-p2-3"></a>
### R2-P2-3 · `ArtifactEffectResolver` 对明显非法的 `adopt` 参数先弹人工审批卡，确认后再由执行器拒绝

- **位置**：[register-artifact.ts:60-68](../../../tools/common/src/mech/register-artifact.ts#L60-L68)、[register-artifact.ts:110-114](../../../tools/common/src/mech/register-artifact.ts#L110-L114)
- **问题说明**：
  - [update-memory.ts:48-68](../../../tools/common/src/mech/update-memory.ts#L48-L68) 在 `resolve()` 阶段先完整校验参数合法性，不合法时直接设 `effect.refusal` 拦截，不打断用户。
  - 而 `ArtifactEffectResolver.resolve` 只要看到 `params.adopt_reason !== undefined || params.source_hash !== undefined` 就直接构造 `effect.humanApproval`（甚至拼出 `"SHA-256 " + undefined`）。当模型只传了一个参数、`adopt_reason` 为空白串、`source_hash` 不是 64 位 SHA-256 十六进制、或与 `verify_only: true` 同时传入时，UI/CLI 仍会先弹出人工审批卡，用户点击“批准”后，执行器第 111 行才立刻报错 `ARTIFACT_NOT_REGISTERED`。
- **修复建议**：在 `ArtifactEffectResolver.resolve` 前置校验：
  - 若 `adopt_reason !== undefined || source_hash !== undefined`，必须满足 `!params.verify_only`、`typeof params.adopt_reason === "string" && params.adopt_reason.trim().length > 0`、`typeof params.source_hash === "string" && /^[0-9a-f]{64}$/iu.test(params.source_hash)`；
  - 任一不满足直接写入 `effect.refusal`（不生成 `humanApproval`），避免无效弹窗打断用户。

---

## 四、P3 细节打磨项

<a id="r2-p3-1"></a>
### R2-P3-1 · 记忆敏感字段过滤对小写 `token:` 误伤
- **位置**：[store.ts:39-41](../../../tools/common/src/memory/store.ts#L39-L41)
- **说明**：
  ```ts
  const fields = text.replace(/(?:^|\s)Token:\s*[\d,]+(?:\.\d+)?(?=\s|$)/gu, " ");
  ```
  下方 `secretField` 正则带 `/iu` 标志（大小写不敏感），而豁免正则未带 `i`。导致 `Token: 8192` 可通过（M13 覆盖），但用户或模型常写的 `单次 token: 8192`、`max token: 4000` 会被误判为凭证拒绝。建议在豁免正则上补充 `i` 标志，仅放行纯数值量纲。

<a id="r2-p3-2"></a>
### R2-P3-2 · 清空记忆后仍每轮注入 0 字节 `MEMORY_*` 低信任块，且无变更写回仍弹窗
- **位置**：[store.ts:121-147](../../../tools/common/src/memory/store.ts#L121-L147)、[compile.ts:708-712](../../../packages/harness-runtime/src/context/compile.ts#L708-L712)、[update-memory.ts:48-62](../../../tools/common/src/mech/update-memory.ts#L48-L62)
- **说明**：
  1. 用 `content: ""` 清空记忆后，磁盘留存 0 字节文件；后续每个新 Run 调用 `memory.snapshot()` 仍返回 `bytes: 0` 条目，导致 `compile.ts` 持续注入空 `[MEMORY_*]` 块（把每轮帧都标上 `EXTERNAL_UNTRUSTED`），且工作台/白盒一直显示“本次带入的记忆 · 1 (0 字节)”。建议明确约定：空内容仅在需要暴露 `contentHash` 或直接删除/跳过空快照注入两者间取其一（若跳过空快照注入，需同时允许 `content === ""` 时的 `base_hash` 与空文件一致或清空时安全移除文件）。
  2. `update_memory` 解析阶段未拒绝 `(previous?.content ?? "") === content && previous !== undefined` 的无变更请求，会弹出新旧行完全相同的审批卡；可在 `resolve()` 直接返回 `MEMORY_VALIDATION` 提示内容未变化。

<a id="r2-p3-3"></a>
### R2-P3-3 · macOS 大小写不敏感 APFS 上 `readArtifactFile` 路径大小写差异误报“不能通过链接交付”
- **位置**：[register-artifact.ts:81-82](../../../tools/common/src/mech/register-artifact.ts#L81-L82)
- **说明**：`if (actual !== resolve(await realpath(ctx.workspaceRoot), key)) throw new Error("不能通过链接交付")` 在 macOS 默认大小写不敏感 APFS 上，如果磁盘文件名为 `Report.md` 而模型传 `report.md`，`realpath` 返回 `.../Report.md`，字符串不等会触发“不能通过链接交付”。虽然外层 `executeRegisterArtifact` 将其包装为通用错误返回给模型，但在排查或日志中语义有误导；可区分大小写差异与真实符号链接。

---

## 五、修复优先级与合入建议

建议按以下顺序收口后再合并提交：

1. **优先修复（合入阻塞项）**：
   - **`R2-P1-1`**：修复 `settleDelivery` 对 `beforeHash === contentHash` 的判定分支，并在 `verify:delivery` 补充“交付 → 未声明覆盖写 → 局部编辑（显式声明 & 补登记）”两条正例 + 保持 D3 反例绿灯。
   - **`R2-P1-2`**：独立区分 `policyDenied` 并纳入全部工具的 `summarizeBatch().failed`，在 `verify:read-scope` / `verify:memory` 补充 `edit_file` 与 `update_memory` 的策略拒绝连续失败止损用例。
2. **随同加固（推荐同批完成）**：
   - **`R2-P2-1`**：`sandbox.ts` 为未创建的受保护父目录补 `(deny file-write-create (literal dir))`；把 `.memory-lock` 加入 `protectedFiles` 并让 `db.ts` 兼容单链接 `.memory-lock` 损坏自愈；在 `verify:memory` 补充两项对应反例。
   - **`R2-P2-2`**：梳理防重跑拦截后的缺口表达，确保模型听从提示改走合规交付路径后能正常结算 `SUCCESS`。
   - **`R2-P2-3`**：`ArtifactEffectResolver` 前置校验 `adopt` 参数完整性并输出 `effect.refusal`。
3. **顺手清理**：处理 `R2-P3-1`、`R2-P3-2`、`R2-P3-3`。
4. **修复后建议验证闭环**：
   - 先跑全量 `npm run typecheck && npm run verify:all` 确认零回归；
   - 再用真实 `deepseek-flash` 做 2–3 个针对性小范围实测抽检（重点观察：① `write_file` 漏角色后局部编辑/补登记；② `--read-scope workspace` 触发拒绝后的自纠行为；③ `--project-memory --memory-write` 下新旧版本与审批卡体验），验证真实模型交互层面的闭合。

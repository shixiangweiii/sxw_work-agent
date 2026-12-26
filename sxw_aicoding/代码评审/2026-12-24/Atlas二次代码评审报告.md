# Project Atlas（`sxw_work-agent`）二次全量代码评审报告

> **评审日期**：2026-12-26（对应评审目录 `2026-12-24` 修复批次）<br>
> **评审基线**：`main@754a57a` + 工作区未提交改动（`124` 个已跟踪文件修改，`+2,524 / -1,363` 行；`2` 个新增源码文件：[backwards.ts](../../../apps/cli/src/trace/backwards.ts)、[estimate.ts](../../../packages/harness-runtime/src/context/estimate.ts)）<br>
> **对照基线**：[Atlas全量深入代码评审报告.md](./Atlas全量深入代码评审报告.md)（首轮 59 项编号 + 第四节清理项）与 [Atlas二次复核与修复变更总结报告.md](./Atlas二次复核与修复变更总结报告.md)<br>
> **评审方式**：本地全量自动化回归验证 + 五路分域对抗性逐行 diff 审查 + 关键假设逐条源码/运行时复验（**本次仅做只读审查并生成报告，未修改任何源码或测试文件**）

---

## 总览与结论

### 1. 本次本地实测验证结果

以下验证均在当前未提交工作区上**本次亲自执行**，全部退出码为 `0`，工作区无副作用残留：

| 验证命令 | 本次实测结果 | 备注 |
| --- | --- | --- |
| `npm run typecheck` | **PASS**（根工程 + `@workagent/ui`） | 零类型错误 |
| `git diff --check` | **PASS** | 无空白/冲突标记错误 |
| `npm run verify:all` | **PASS**（`45` 项注册入口 / `46` 个子套件，**`882/882` 判据通过**，`0` 失败） | 含 `verify:tools` 全部边界 grep |
| `npm run eval:meeting -- --scenario all` | **PASS**（`4/4`：`normal` = `SUCCESS`，`denied` / `lost-second` / `partial` = `COMPLETED_WITH_LIMITS`） | 假账号离线评估 |
| `npm run eval:resource-archive` | **PASS**（`11/11`） | 资源归档评估全绿 |

### 2. 总体评审判断

这一轮整改**完成度非常高、工程质量扎实**，绝非“表面过检”：

- **首轮 59 项编号复核统计**：
  - **已彻底关闭：35 项**（其中 `S02`、`S03`、`T02`、`T03`、`T06`、`T07`、`C01`–`C06`、`C08`–`C10`、`B02`–`B04`、`P02`–`P05`、`P07`、`W04`–`W05`、`F01`、`F02`、`F04`、`F08`、`F09`、`F11`、`F12` 的实现都非常干净）。
  - **部分关闭（留边角/残余）：14 项**（`S01`、`S04`、`S05`、`T04`、`T10`、`C11`、`B01`、`B05`、`P08`、`W02`、`W03`、`W06`、`F06`、`F07`）。
  - **修复引入回归（含伴随残余）：10 项**（`S06`、`T01`、`T08`、`C07`、`P01`、`P06`、`W01`、`F03`、`F05`、`F10`）。
- **值得肯定的高质量改动（已逐行核验无伪阳性）**：
  - **F01（64 号段预分配与尾段回收）**：[transcript-store.ts](../../../packages/store-sqlite/src/transcript-store.ts) 的 `range.end` 边界和 `cur?.high_water === range.end` 条件退回在多写者与重启场景下数学完备，不会产生重号或跨段污染。
  - **F04（新增查询索引与历史只读打开）**：新索引在 SQLite 查询计划中可命中；[db.ts](../../../packages/store-sqlite/src/db.ts) 的 `openHistoryDb` 与 `assertSchemaShape` 对旧库仅缺失 `queryIndexes` 的情况已正确豁免；`readRunSummary` 对 `delta` 编码的增量快照拼接也无遗漏。
  - **F09（256 行稀疏行偏移 + 逆向读尾）**：[resource-store.ts](../../../packages/store-sqlite/src/resource-store.ts) 的 `totalLines++ % 256 === 0` 与 [backwards.ts](../../../apps/cli/src/trace/backwards.ts) 的多字节 UTF-8 逆向切块边界精确无误。
  - **Context & Model 专项（C01/C05/C06/C09/C10）**：预算反推阈值、远程计数失败后单次降级且不污染漂移观察、增量流式 `total` 单调防回退、`compile` 无历史伪造、`protocol.ts` 的 `WeakMap` 缓存与 `validateFrame` 校验逻辑闭环清晰。
  - **第四节历史负债清理**：总结报告对“立刻删”与“有意保留”的取舍边界清楚，`RunOutcome.error`、`RunSnapshot.runSpecId/inspectedAt`、`MessageRole "system"`、`fieldsToRedact`、`HelperDriver.logFile`、`normalizeShellTimeout` 及数十处无用导出已彻底清理，未留冗余兼容层。

- **但尽管 `882/882` 判据全绿，本轮对抗审查仍定位出**：
  - **12 项 P1 问题（`R2-01` ~ `R2-12`）**：包含 **6 项本次修复直接引入的新回归**（如 `STANDARD` 脱敏误伤含 `bearer` 的普通英文与代码、Web→CLI→Web 跨入口恢复在段 2 永久丢事件、每次成功的 MCP 调用在 8 分钟后发送幽灵取消、预算硬停制造无法自愈的僵尸 `BUDGET_REQUIRED`、SQLite 扩展忙码漏判、空增量清空流式正文）及 **6 项状态机/前后端未闭环缺陷**。**强烈建议在 `git commit` 之前全部修完。**
  - **13 项 P2 问题（`R2-13` ~ `R2-25`）**：多调用批结果预算误外置、云沙箱输出路径别名绕过、全文搜索性能不降反升、`file --compil` 缩写绕过等。
  - **6 处新增验收判据判别力盲区（`V-01` ~ `V-06`）**：解释了为何上述回归能绕过 `verify:all` 的 882 条断言。

---

## 一、P1 问题清单（12 项，建议提交前优先修复）

### `R2-01` [P1 · 新引入回归 · 关联 `C07`] `Bearer` 脱敏去掉长度下限并跨行匹配，普通英文与源码内容被误涂黑

- **位置**：[apps/cli/src/redaction.ts#L4-L8](../../../apps/cli/src/redaction.ts#L4-L8)
- **问题分析**：
  为支持 Base64 令牌而修改 `STANDARD_PATTERNS` 时，正则被改成了：
  ```ts
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "bearer_token"],
  ```
  同时保留了 `/gi`（大小写不敏感）与 `\s+`（匹配换行），却移除了原本的最小长度下限 `{16,}`。由于几乎所有通用工具（`read_file`、`run_shell`、`fetch_url`、MCP 工具、历史检查点分支归档等）默认都走 `STANDARD` 档，任何正常英文、文档或代码中只要出现单词 `bearer` / `Bearer` 后跟一个词，就会被破坏性替换。
- **确定性反例**：
  - `"the bearer of bad news"` → `"the [REDACTED:bearer_token] bad news"`
  - `"Uses Bearer authentication for API calls."` → `"Uses [REDACTED:bearer_token] for API calls."`
  - `"// Bearer\nconst x = 1;"` → `"// [REDACTED:bearer_token] x = 1;"`（破坏 `read_file` → `edit_file` 原文匹配）
  - 甚至带尾部句点的 `"Bearer abc."` 会把句点一并吞掉。
- **为何绕过测试**：[apps/cli/src/verify/endpoint-profile.ts](../../../apps/cli/src/verify/endpoint-profile.ts) 的 R4 只测了 17 字符正向令牌，没有负向自然语言/代码用例。
- **修复建议**：
  将空白收窄为水平空白 `[ \t]+`，恢复令牌长度与边界门槛（如要求令牌主体长度至少 16 位且不吞尾部孤立标点：`/\bBearer[ \t]+(?=[A-Za-z0-9._~+/-]{16,})[A-Za-z0-9._~+/-]+=*/gi`，或对 `Authorization:` / 短 token 场景做更精确的上下文约束），并在 `verify:endpoint-profile` 增加英文散文与跨行源码的负向不误杀断言。

---

### `R2-02` [P1 · 新引入回归 · 关联 `F05`] Web → CLI → Web 跨入口恢复时，段 2 运行期间永久丢失中间 CLI 段的事件

- **位置**：[apps/workagent-service/src/run-host.ts#L795-L802](../../../apps/workagent-service/src/run-host.ts#L795-L802)、[run-host.ts#L818-L826](../../../apps/workagent-service/src/run-host.ts#L818-L826)；[apps/workagent-service/src/run-history.ts#L374-L388](../../../apps/workagent-service/src/run-history.ts#L374-L388)
- **问题分析**：
  `F05` 为了避免每条 SSE 订阅都读盘，新增了内存快路径：
  ```ts
  if (record?.segmentActive && (record.hasFullHistory || (live.length && since >= live[0]!.sequence))) {
    const events = live.filter((event) => event.sequence > since);
    return tail ? events.slice(-tail) : events;
  }
  ```
  但当一个 Run 在 Web 中跑完段 1（事件 `#1..#20`，此时 `rec.events = [#1..#20]` 且 `rec.hasFullHistory = true`），用户去 CLI 恢复跑完段 2（写盘事件 `#21..#80`），再回到同一个未重启的 Web 进程恢复段 3（事件 `#81..`）时，`beginSegment()` 复用原 `LiveRun` 时**既没有清空 `rec.events`，也没有重置 `rec.hasFullHistory = false`**，从而制造两个丢事件窗口：
  1. **窗口 A（`beginSegment` 到 `ResumeStarted` 落地前）**：`segmentActive = true` 且 `hasFullHistory` 仍为 `true`，哪怕客户端发 `since=0` 也会直接命中快路径，漏掉 CLI 写盘的 `#21..#80`。
  2. **窗口 B（整个段 3 运行期间）**：`ResumeStarted(#81)` 到达后虽将 `hasFullHistory` 置 `false`，但 `rec.events` 变成了带空洞的 `[#1..#20, #81, #82, ...]`。因为 `live[0]!.sequence === 1`，**任何带 `since >= 1` 的断线重连或增量拉取**都满足 `since >= live[0]!.sequence`，于是永久绕过 JSONL，中间 `#21..#80` 在段 3 结束前彻底不可见。
- **修复建议**：
  在 `beginSegment(runId)` 复用已有 `LiveRun`（或显式标记为恢复段）时，立即重置 `rec.events.length = 0` 且 `rec.hasFullHistory = false`，保证内存窗口绝不包含跨进程空洞。

---

### `R2-03` [P1 · 新引入回归 · 关联 `T01`] MCP 调用使用无法取消的 `AbortSignal.timeout(4×)`，每次成功调用 8 分钟后泄漏定时并向活连接发幽灵取消

- **位置**：[tools/mcp/src/client.ts#L290-L292](../../../tools/mcp/src/client.ts#L290-L292)；[tools/mcp/src/tool-bridge.ts#L221](../../../tools/mcp/src/tool-bridge.ts#L221)
- **问题分析**：
  `T01` 在每次 `tools/call` 里传入：
  ```ts
  signal: AbortSignal.any([
    ...(opts.signal ? [opts.signal] : []),
    AbortSignal.timeout(Math.min(2_147_483_647, Math.ceil(opts.timeoutMs * 4))),
  ]),
  ```
  存在双重泄漏与协议污染：
  1. `AbortSignal.timeout(480_000)`（默认 `timeoutMs = 120s` 时为 8 分钟）**在调用成功后无法取消**；且 `@modelcontextprotocol/sdk` 的 `Protocol.request()` 在 `options.signal` 上注册了 `addEventListener("abort", ...)` 发送 `notifications/cancelled`，在 `_onresponse()` 正常收到响应时**并不移除该监听**。于是**每一次成功的 MCP 工具调用都会在内存中滞留 8 分钟的定时器和闭包，并在 8 分钟后向仍然存活的 stdio server 发送一条指向已结束 `requestId` 的幽灵 `notifications/cancelled` 通知**。
  2. 更糟的是，[tool-bridge.ts#L221](../../../tools/mcp/src/tool-bridge.ts#L221) 将 `timeoutPolicy.timeoutMs` 设为 `0`，[settle-batch.ts#L522-L523](../../../packages/harness-runtime/src/action/settle-batch.ts#L522-L523) 因此直接把整个 Run 级别的 `deps.signal` 作为 `opts.signal` 传入。当用户在该 Run 后续任意时刻取消或停止任务时，**本 Run 中此前所有已成功结束的 MCP 调用会一次性集中向常驻 MCP server 群发幽灵 `notifications/cancelled`**。
- **修复建议**：
  每次调用创建独立的局部 `AbortController` + `setTimeout`（并在 `opts.signal` 上挂 `{ once: true }` 转发监听），在 `finally` 中 `clearTimeout` 并 `opts.signal?.removeEventListener("abort", onAbort)`。同时评估是否仅在尚未响应时触发取消（若 SDK 仍留监听，独立 controller 正常返回后永不 `abort()`，即可彻底杜绝幽灵通知）。

---

### `R2-04` [P1 · 新引入回归 · 关联 `S06`] `onHardLimit` 在 `closeJobs("PAUSE")` 后强行保留旧的瞬态预占命中，制造无法自愈的僵尸 `BUDGET_REQUIRED`

- **位置**：[packages/harness-runtime/src/loop/run-loop.ts#L288-L308](../../../packages/harness-runtime/src/loop/run-loop.ts#L288-L308)、[run-loop.ts#L678-L685](../../../packages/harness-runtime/src/loop/run-loop.ts#L678-L685)
- **问题分析**：
  为修复时钟/定时器微小漂移，`S06` 在 `onHardLimit()` 中加入了：
  ```ts
  await closeJobs("PAUSE");
  ...
  const settled = budgetVerdicts({ ... }).filter((v) => v.kind === "HARD");
  hits = [...settled, ...hits.filter((hit) => !settled.some((v) => v.axis === hit.axis))];
  ```
  当 `onHardLimit(denied)` 是由 `pool.reserve(runId, now())`（L678）触发时，`reserve()` 统计的 `modelCalls` 包含了 `this.inFlight.size`（例如父 2 次 + 1 个已 `reserve` 但停在 `await auditFailureEvent()` 尚未真正出网的子任务 = 3，触发 `maxModelCalls = 3`）。
  随后 `await closeJobs("PAUSE")` 将该未出网子任务安全中止并归还预占，此时全家族实际已落账 `modelCalls` 回落为 `2 < 3`，重算的 `settled` 为空 `[]`。
  但 L298 无条件把旧 `hits` 合并回来，导致 Runtime 仍然把 `BUDGET_CHECKPOINT`（`blocked: ["modelCalls"]`）和 `BUDGET_REQUIRED` 写入账本——而账本里的真实用量是 `2 < 3`。此后：
  - `budgetSnapshot()` 按真实账本重算 `checkpoint.blocked` 时得出空数组 `[]`；
  - CLI 打印出非法的恢复命令（如 `--add-budget ` 后空缺轴名）；
  - 该 Run 陷入无法正常解除的僵尸 `BUDGET_REQUIRED` 状态。
- **修复建议**：
  `onHardLimit` 跨 `closeJobs("PAUSE")` 仅应保留**由定时器触发的墙钟轴**（`activeWallClockMs` / `totalWallClockMs`），绝不应在 `settled` 已经回落到上限以下时强行保留瞬态 `inFlight` 导致的 `modelCalls` 命中；若 `settled` 为空且非墙钟触发，应直接退出硬停流程并重试下一拍（或重新 `reserve`）。

---

### `R2-05` [P1 · 修复未闭环 · 关联 `S06`] 流式响应期间用户取消若撞上异常/越权/重号工具块，Run 被误判为不可恢复的 `FAILED`

- **位置**：[packages/harness-runtime/src/loop/run-loop.ts#L910-L926](../../../packages/harness-runtime/src/loop/run-loop.ts#L910-L926)、[run-loop.ts#L1004-L1075](../../../packages/harness-runtime/src/loop/run-loop.ts#L1004-L1075)
- **问题分析**：
  L911 在流结束后若 `interrupts.aborted` 为真，会将 `invocation.interrupted = true` 并在审计中记为 `USER_ABORT`。但后续分支判定顺序为：
  1. L1007 `if (invocation.replyIssue)` → `finish({ reason: "MODEL_ERROR" })`（**`FAILED`**）
  2. L1060 `if (summaryViolation)` → `finish({ reason: "BUDGET_EXHAUSTED" })`
  3. L1063 `if (duplicateId)` → `finish({ reason: "MODEL_ERROR" })`（**`FAILED`**）
  4. L1072 `if (invocation.interrupted)` → 正常走 `ABORTED_STREAMING`（**`CANCELLED`，可恢复**）

  若用户在流式输出途中按下 Ctrl+C / 点击取消，恰好适配器因连接提前截断产出 `replyIssue`（例如 `MODEL_STREAM_INCOMPLETE` / `MODEL_INVALID_USAGE`），或在 `summaryOnly` 阶段/重号 `toolCallId` 刚闭合的瞬间触发取消，审计算它 `USER_ABORT`，但状态机却在 L1007/L1060/L1063 提前把整个 Run 判死为不可恢复的 `FAILED`（或 `BUDGET_EXHAUSTED`）。
- **修复建议**：
  在 L1006 紧接 `expired` / `paused` 之后优先处理 `if (interrupts.aborted)`：若同时存在 `replyIssue || summaryViolation || duplicateId`，绝不合成损坏或重复的 `tool_use`/`tool_result` 配对，直接丢弃该半截回复并以 `ABORTED_STREAMING` 收口，保证用户主动取消恒为可恢复的 `CANCELLED`。

---

### `R2-06` [P1 · 新引入缺陷 · 关联 `P01`/`P06`] `node:sqlite` 抛出的是扩展错误码，判 `errcode === 5` / `!== 5` 漏掉 `SQLITE_BUSY_RECOVERY (261)` 与 `SQLITE_BUSY_SNAPSHOT (517)`

- **位置**：[packages/store-sqlite/src/db.ts#L44](../../../packages/store-sqlite/src/db.ts#L44)、[db.ts#L392](../../../packages/store-sqlite/src/db.ts#L392)
- **问题分析**：
  本次在当前主机环境（Node `v24.19.0`）实测确认：`node:sqlite` 默认启用扩展错误码（例如主键冲突抛出 `errcode = 1555`，即 `SQLITE_CONSTRAINT_PRIMARYKEY`，而非主错误码 `19`）。
  而 `P01` 在 WAL 切换退避循环中写死 `errcode !== 5`（L392），`P06` 在 `acquireMutex()` 中写死 `errcode === 5`（L44）。当发生多进程 WAL 崩溃恢复（`SQLITE_BUSY_RECOVERY = 261 = 5 | (1 << 8)`）或快照读冲突（`SQLITE_BUSY_SNAPSHOT = 517 = 5 | (2 << 8)`）时：
  - `openWorkspaceDb` 的 WAL 重试退避**不重试直接抛错崩溃**；
  - `WorkspaceDb.held()` / `withFileMutex()` 将合法占锁状态当成未知异常向外抛出，破坏整个跨进程互斥与崩溃认领流程。
- **修复建议**：
  抽取辅助函数 `isSqliteBusy(error): boolean`，按主错误码掩码判定：`(((error as { errcode?: number })?.errcode ?? 0) & 0xff) === 5`（或同步检查 `code === "ERR_SQLITE_ERROR"`）。

---

### `R2-07` [P1 · 未闭环 + 新回归 · 关联 `W01`] `resumeRun` 预检期间取消仍继续提交决策；409/未找到错误反而污染 `this.runs` 并在 UI 残留红字

- **位置**：[apps/workagent-service/src/run-host.ts#L499-L534](../../../apps/workagent-service/src/run-host.ts#L499-L534)、[run-host.ts#L748-L751](../../../apps/workagent-service/src/run-host.ts#L748-L751)
- **问题分析**：
  `W01` 将 `beginSegment(runId)` 提前到 `await getRunSpec()` 之前，引入了两个问题：
  1. **未闭环的取消竞态**：用户在 `await getRunSpec()`（L504）让出事件循环期间调用 `cancel(runId)`，此时 `record.aborter` 已 aborted，但 L505–L525 **完全没有检查 `record.aborter.signal.aborted`**，依然继续进入 `stopPausedRun()` 或 `environment.runtime.resume()`。
     - 对 `runtime.resume()`：第一个事件到来前，Runtime 已经把 `BUDGET_DECISION` / `RECOVERY_DECISION` 写盘并永久消耗掉了，之后 L749 才补调 `runtime.cancel()`；
     - 对 `isLocalStop(options)` 分支：`this.foregroundEnvironment` 甚至未赋值，L749 的 `this.foregroundEnvironment?.runtime.cancel(...)` 是空操作，取消被彻底忽略。
  2. **新引入的状态污染回归**：因为 `beginSegment(runId)` 在参数/存在性/归档校验之前就创建并写入了 `this.runs.get(runId)`，当请求因“对话已归档（HTTP 409）”或“找不到 Run（不存在的 `runId`）”抛错时，L527 的 `catch` 会把 `record.error = error.message` 写进 `this.runs`：
     - 归档对话被 409 拒绝后，即使用户随后取消归档，详情页仍持续显示一条红色 `serviceError`；
     - 任意不存在的 `runId` 都会在 8 槽 LRU 缓存 `this.runs` 中制造幽灵条目，挤掉真实历史记录。
- **修复建议**：
  将只读前置校验（`getRunSpec`、子任务拦截、`requireOpen`）置于 `beginSegment` 之前，或仅在通过校验后才将 `record` 写入 `this.runs`（前置取消可单独挂在轻量 `pendingCancel` 集合上）；在进入 `stopPausedRun` / `runtime.resume` 之前显式检查 `if (aborted)` 并立即中止而不提交任何决策；且 `ConversationConflict` / 404 类前置拒绝不写入 `record.error`。

---

### `R2-08` [P1 · 竞态/资源泄漏 · 关联 `W02`] 切换工作区时迟到的 SSE 连接挂到已关闭 `RunHost` 永久泄漏；`RunHost.close()` 未逐个保护 `streamClosers`

- **位置**：[apps/workagent-service/src/server.ts#L357-L361](../../../apps/workagent-service/src/server.ts#L357-L361)、[server.ts#L622-L655](../../../apps/workagent-service/src/server.ts#L622-L655)；[apps/workagent-service/src/run-host.ts#L603-L630](../../../apps/workagent-service/src/run-host.ts#L603-L630)
- **问题分析**：
  1. `GET /api/runs/:id/events` 先 `await runHostFor(runId)` 取得 `owner`，随后调用 `streamEvents(req, res, owner, ...)`。如果并发发生了工作区切换（`switchTo()` 调用了 `oldHost.close()`），此时 `owner` 已关闭并清空过 `streamClosers`，但 `streamEvents` 仍会向这个死掉的 `owner` 注册监听并启动**未调用 `.unref()` 的 15 秒 `setInterval(keepAlive)`**，导致旧 `RunHost` 和定时器在客户端不断开时永久泄漏，且可能阻塞进程退出。
  2. `RunHost.close()`（L604）直接执行 `for (const close of this.streamClosers) close();`，没有 `try/catch` 隔离且位于 `cancel`、`await pumps`、`this.db.close()` 之前。一旦某条 SSE 响应对象的 `res.end()` 抛错，后续所有 Run 取消、pump 等待与 `db.close()` 全部被跳过。
- **修复建议**：
  为 `RunHost` 增加 `closed` 标志：`close()` 入口置 `closed = true`，并在 `try/catch` 中遍历执行 `streamClosers`；`onStreamClose()` / `streamEvents()` 发现 `host.closed` 时立即结束响应并返回 `503` 或关闭流；同时给 `keepAlive` 定时器调用 `.unref()`。

---

### `R2-09` [P1 · 前后端契约错配 · 关联 `S04`] 经典 Inspector 的“用我写的”按钮未拦截空输入，误点后变成 HTTP 200 并静默按“你自己定”销账

- **位置**：[apps/workagent-ui/public/app.js#L2301-L2309](../../../apps/workagent-ui/public/app.js#L2301-L2309)
- **问题分析**：
  `S04` 修复将后端 `POST /api/pending/:id` 改为接受 `choice: ""` 表示显式 `NO_ANSWER`（“你自己定”）。新版 React 工作台已在空输入时禁用提交按钮，但经典 Inspector（`public/app.js`）里“用我写的”按钮直接绑定：
  ```js
  onclick: () => answer(p, { kind: "QUESTION", choice: free.value }),
  ```
  改造前后端会以 HTTP 400 拒绝空 `choice`，因此空点无害；改造后空点“用我写的”返回 **HTTP 200**，后端静默把这次误点当成用户明确授权“你自己定”（`NO_ANSWER`），让 Agent 在用户本想手写回答的问题上自作主张继续推进。
- **修复建议**：
  在 `app.js` 的“用我写的”点击处理器中先检查 `const text = free.value.trim(); if (!text) { free.focus(); return; }`（或同步按输入框内容动态切换按钮 `disabled`），与 React 工作台保持严格一致。

---

### `R2-10` [P1 · 新引入缺陷 · 关联 `F03`] `createStream().write()` 混用“追加”与“清空”，收到空 `ModelStreamDelta` 会抹掉已显示的全部流式正文

- **位置**：[apps/workagent-ui/src/use-workspace.ts#L13-L17](../../../apps/workagent-ui/src/use-workspace.ts#L13-L17)、[use-workspace.ts#L118-L126](../../../apps/workagent-ui/src/use-workspace.ts#L118-L126)
- **问题分析**：
  `F03` 抽出的外部流式存储实现如下：
  ```ts
  write(runId: string, chunk: string) {
    if (!chunk && !current.text) return;
    current = { runId, text: chunk && current.runId === runId ? current.text + chunk : chunk };
    for (const listener of listeners) listener();
  }
  ```
  当 50ms 批刷窗口内仅收到一条空文本增量 `ModelStreamDelta({ text: "" })`（部分兼容提供商在思考块/心跳帧边缘会发出空 `text_delta`），定时回调执行 `stream.write(active, "")`。此时 `current.text` 非空，因此不早退，而三元式因 `chunk` 为假把 `current.text` **直接重置为 `""`**，把界面上已经打出来的整段回复瞬间清空。
- **修复建议**：
  拆分语义明确的两个方法：`append(runId, chunk)`（`if (!chunk) return;`）与 `clear()`（仅在非流式事件或切换 Run 时调用），杜绝哨兵空串重载。

---

### `R2-11` [P1 · 预算预占泄漏 · 关联 `B01`/`S05`] `pool.reserve()` 缺少 `try/finally` 释放，子任务在出网前发生存储异常将永久拉高父与兄弟任务的 `modelCalls`

- **位置**：[packages/harness-runtime/src/loop/run-loop.ts#L678-L772](../../../packages/harness-runtime/src/loop/run-loop.ts#L678-L772)；[packages/harness-runtime/src/budget/delegation.ts#L156-L173](../../../packages/harness-runtime/src/budget/delegation.ts#L156-L173)
- **问题分析**：
  L678 调用 `pool?.reserve(runId, now())` 把 `runId` 加入共享 `this.inFlight` 集合，直到 L771 的 `pool?.record(runId, state.budgetUsage)`（或 L750 提前退出）才从 `inFlight` 删除。
  中间横跨 `buildRequest()`、`new FailOpenModelInvocationAudit()`、`await auditFailureEvent()` 与 `await ports.transcript.append(DISPATCHED)`（L770）。如果子任务在这段区间内抛出存储/IO 异常（如磁盘满或 SQLite 忙错），`run-loop` 直接向上抛错而不执行 `pool.record()`；若外层 [subagents.ts#L211-L224](../../../apps/cli/src/subagents.ts#L211-L224) 的 `reconcile()` 因同一存储故障也失败（`child.uncertain = true`），则 `child.id` **永久滞留在 `pool.inFlight` 中**。此后父任务与其余兄弟任务每次调用 `pool.reserve()` 都会永久多算 1 次在途 `modelCalls`，提前耗尽整棵任务树的调用额度。
- **修复建议**：
  在 `pool` 上提供 `release(runId)`（仅 `this.inFlight.delete(runId)`），并在 `run-loop.ts` 的 `reserve()` 之后用 `try / finally` 保证：在真正进入 `pool.record()` 之前任何异常退出路径均确定性释放 `inFlight` 预占。

---

### `R2-12` [P1 · 修复未闭环 · 关联 `P08 ⑥`] 恢复阶段撤回已登记交付物时未同步调用 `artifacts.markVerified(..., false)`，数据库与 UI 仍展示“验证通过”

- **位置**：[packages/harness-runtime/src/facade/index.ts#L529-L534](../../../packages/harness-runtime/src/facade/index.ts#L529-L534)、[facade/index.ts#L573-L579](../../../packages/harness-runtime/src/facade/index.ts#L573-L579)；[packages/harness-runtime/src/verification/recheck-deliverables.ts#L13-L14](../../../packages/harness-runtime/src/verification/recheck-deliverables.ts#L13-L14)
- **问题分析**：
  `P08 ⑥` 在收尾复核 [recheck-deliverables.ts#L24](../../../packages/harness-runtime/src/verification/recheck-deliverables.ts#L24) 补上了 `await ports.artifacts.markVerified(check.artifactId, false, detail)`，使收尾被撤下的交付物同步回写 `artifacts` 表。
  但是，**崩溃恢复阶段** [facade/index.ts#L515-L580](../../../packages/harness-runtime/src/facade/index.ts#L515-L580) 的两处同类撤回遗漏了同步回写：
  1. **F9 路径（`partial` 中间回执复检失败，L529–L534）**：`verifyCommittedWrite` 往 `artifactChecks` 追加了 `ok: false`，却没调用 `ports.artifacts.markVerified(id, false, what)`；而后续收尾的 `recheckDeliverables` 遇到最新 `check.ok === false` 直接 `continue`（L14），因此 `artifacts` 表里的 `verified` 字段永远停在 `1`。
  2. **F7/F8 路径（`saved` 已落盘回执复检失败，L573–L579）**：`verifyCommittedWrite` 返回 `false` 后直接跳过 `addEvidence`，连 `artifactChecks` 记录都没有，但先前写入时 `artifacts` 表已登记 `verified = 1`，收尾 `recheckDeliverables` 根本看不见它，UI 产物列表照常显示该已撤回交付物“验证通过”。
- **为何绕过测试**：[verify/file-recovery.ts](../../../apps/cli/src/verify/file-recovery.ts) 的 F7–F9 用例未断言 `artifacts[0]?.verified === false`。
- **修复建议**：
  在 `facade/index.ts` 的 `verifyCommittedWrite` 撤回分支中（包括 `oldArtifacts` 以及 `saved.artifactChecks` 对应的 artifactId），统一调用 `await ports.artifacts.markVerified(id, false, what)`（保持 fail-open 保护），并在 `verify:file-recovery` 补充 `artifacts` 表 `verified === false` 断言。

---

## 二、P2 问题清单（13 项，边角缺陷、性能回归与残余绕过）

### `R2-13` [P2 · 新引入回归 · 关联 `T08`] 多调用批中 `saveStep` 外置前项后未回缩 `previousCostBound`，误外置后续中等结果并产出 `externalized: true, reason: "INLINE"` 矛盾事件

- **位置**：[packages/harness-runtime/src/action/settle-batch.ts#L196-L202](../../../packages/harness-runtime/src/action/settle-batch.ts#L196-L202)、[settle-batch.ts#L287-L291](../../../packages/harness-runtime/src/action/settle-batch.ts#L287-L291)、[settle-batch.ts#L875-L892](../../../packages/harness-runtime/src/action/settle-batch.ts#L875-L892)
- **问题分析**：
  当批内调用 0 产出超大结果（如 `3000` tokens，`single = 1000`，`batchLimit = 1200`）时，`settle()` 将 `previousCostBound` 累加为 `1000`。随后在调用 1 开始前，`saveStep(0)` 将调用 0 外置，实际可见回执仅约 `80` tokens，但**没有将 `previousCostBound` 修正为 `beforeResult + visibleTokens`（`80`）**。
  结果：
  1. 调用 1 拿到的分页提示 `pageLimit` 被错误压扁到 `(1200 - 1000) / 2 = 100`；
  2. 在 3 调用批中，`saveStep(1)` 拿着虚高的 `beforeResult = 1000` 去 `packResult`，把原本完全能内联的调用 1（如 `600` tokens）**错误外置并缓存进 `externalized` Map**；
  3. 批末结算时 `inlineTokensInBatch` 仅为 `80`，`limit = 920 >= 600`，`packResult` 却复用缓存的 `externalized: true`，导致 Trace 发出自相矛盾的 `ToolResultBudgetEvaluated { externalized: true, reason: "INLINE" }`。
- **修复建议**：
  `saveStep(index)` 在 `packResult` 后用实际可见 token 数校正 `previousCostBound`（减去虚估的差值）；批末仅在确实超出批末 `limit` 时才复用预外置结果，或者记录外置时的真实触发原因而非按批末 `limit` 反推。

---

### `R2-14` [P2 · 残余绕过 · 关联 `T04`] `cloud_shell` 失败保护按原始字符串比对 `input.artifactPath === rel`，传 `./report.json` 仍可覆盖声明交付物

- **位置**：[tools/cloud-sandbox/src/handler.ts#L191](../../../tools/cloud-sandbox/src/handler.ts#L191)；[tools/cloud-sandbox/src/verifier.ts#L107-L139](../../../tools/cloud-sandbox/src/verifier.ts#L107-L139)
- **问题分析**：
  `handler.ts:191` 用原始字符串比对 `!succeeded && input.artifactPath === rel` 跳过失败写回。若模型在 `outputs` 中同时传 `report.json` 与 `./report.json`（两者均指向同一目标路径），非零退出或超时时 `report.json` 被跳过，而 `./report.json` 绕过拦截写回并覆盖本地 `report.json`；若随后崩溃进入恢复，`observePost` 检测到本地文件指纹变化，会将该脏文件误判为已交付的 `DELIVERABLE`。
- **修复建议**：
  在入参归一化阶段对 `outputs` 与 `artifactPath` 统一执行 POSIX 规范化（`posix.normalize` 去前导 `./` 并去重），并在比较时使用规范化后的相对路径。

---

### `R2-15` [P2 · 新引入回归 · 关联 `S01`] `edit_file` 接入 `ctx.signal` 后 `catch` 未识别取消，误归类为 `TOOL_FS_INTERNAL`；且仍缺少与 `read_file` 对等的体积与句柄防护

- **位置**：[tools/common/src/fs/edit-file.ts#L134-L143](../../../tools/common/src/fs/edit-file.ts#L134-L143)
- **问题分析**：
  `S01` 给 `edit_file` 的 `readFile` 传了 `{ signal: ctx.signal }`，但 `catch` 直接交给 `classifyFsError(err, ...)`，该函数未判断 `ctx.signal.aborted` / `AbortError`，会把用户取消错判成 `TOOL_FS_INTERNAL`（且 `sideEffectState` 语义与 `TOOL_CANCELLED` 不一致）。此外，`edit_file` 仍缺少 `read_file` 的 `MAX_FILE_BYTES` 读取上限与 `O_NONBLOCK | O_NOFOLLOW` + `(dev, ino)` 句柄身份校验。
- **修复建议**：
  在 `catch` 入口优先检查 `if (ctx.signal.aborted)` 返回标准 `TOOL_CANCELLED`；按 `read_file` 同等标准补齐大文件上限与单句柄读取。

---

### `R2-16` [P2 · 新引入性能回归 · 关联 `F10`] `search_files` 去掉整文件预判后，99% 无命中文件均执行全量拆行与逐行 `toLowerCase()`

- **位置**：[tools/common/src/fs/search.ts#L278-L282](../../../tools/common/src/fs/search.ts#L278-L282)
- **问题分析**：
  `F10` 原意是减少大文件的字符串复制，但直接删掉了整文件快速拒绝对话（`text.toLowerCase().includes(needle)`），改成对每个扫描到的文本文件直接 `text.split("\n")` 再逐行 `lines[i]!.toLowerCase().includes(needle)`。
  在实际工作区全文检索中，绝大多数文件（>95%）根本不包含目标词；逐行 `split` 分配成千上万短字符串数组 + 逐行 `toLowerCase()`，CPU 与 GC 开销反而**比优化前更差**。
- **修复建议**：
  用预编译的不区分大小写字面量正则（`new RegExp(escapeRegex(needle), "i")`）先对整文件做一次零分配 `re.test(text)` 快速拒绝，仅在命中文件内再按行扫描提取上下文；或流式/逐偏移查找 `indexOf` 仅切出命中行附近窗口。

---

### `R2-17` [P2 · 残余绕过 · 关联 `T10`] `analyzeCommand` 漏防 macOS `file` 长选项缩写（`file --compil`）；`url-guard` 漏防少量罕见 IPv4 嵌入 IPv6

- **位置**：[tools/common/src/exec/command-analysis.ts#L115](../../../tools/common/src/exec/command-analysis.ts#L115)、[command-analysis.ts#L182-L186](../../../tools/common/src/exec/command-analysis.ts#L182-L186)；[tools/common/src/web/url-guard.ts](../../../tools/common/src/web/url-guard.ts)
- **实测验证**：
  macOS `/usr/bin/file` 使用 `getopt_long`，支持长选项唯一前缀缩写。本次在宿主机亲自验证：执行 `/usr/bin/file --compil -m /nonexistent-magic-xyz` 退出码 `0` 并在当前目录写出了 `magic.mgc`（验证后已立即清理），而 `analyzeCommand("file --compil ...")` 因精确匹配 `"--compile"` 返回 **`readOnly: true`**（直接自动放行）。
  另外，`url-guard.ts` 虽已补强常见内网段，但对 RFC 4291 兼容地址 `::127.0.0.1`、RFC 2765 翻译地址 `::ffff:0:127.0.0.1` 及 RFC 8215 局部 NAT64 `64:ff9b:1::/48` 尚未覆盖。
- **修复建议**：
  对 `file` 增加 `/^--c(?:o(?:m(?:p(?:i(?:l(?:e)?)?)?)?)?)?$/`（或按原则：白名单程序遇到任意未知长选项时直接保守判 `readOnly: false`，从根上消灭 `getopt_long` 缩写猫鼠游戏）；`url-guard` 补全上述 3 类 IPv6 特殊前缀。

---

### `R2-18` [P2 · 新引入边角缺陷 · 关联 `F07`] `checkpoint-files.ts` 摘要缓存缺 racy-clean 保护，粗粒度时间戳文件系统下同刻度同长度覆写可能跳过扫描

- **位置**：[apps/cli/src/checkpoint-files.ts#L207-L222](../../../apps/cli/src/checkpoint-files.ts#L207-L222)
- **问题分析**：
  `captureDigest()` 以 `(dev, ino, size, mtimeNs, ctimeNs)` 缓存 SHA-256。在时间戳精度较粗的文件系统（如部分 Linux 1–4ms 内核时钟刻度或 HFS+ 1s）下，若同一时钟刻度内对文件做原地同长度覆写（如 `edit_file` 把某 10 字节占位符改成 10 字节新值/密钥），`stat` 元信息完全相同，缓存误命中导致快照拿到旧摘要并跳过内容校验/扫描。
- **修复建议**：
  参照 Git 的 racy-clean 规则：仅当 `mtimeNs` 和 `ctimeNs` 严格早于“缓存写入时间戳减去安全余量（如 10ms 或 1s，视平台而定）”时才允许命中缓存，近期刚修改过的文件总是实算摘要。

---

### `R2-19` [P2 · 未闭环 · 关联 `P08 ①`] `createBranch` 中 `compose()` 建库后抛错时未关闭 `runs.db`，回滚遭遇 `ENOTEMPTY` 残留半成品目录

- **位置**：[apps/cli/src/history-checkpoints.ts#L169-L171](../../../apps/cli/src/history-checkpoints.ts#L169-L171)；[apps/cli/src/compose.ts#L366](../../../apps/cli/src/compose.ts#L366)；[apps/cli/src/checkpoint-files.ts#L345-L359](../../../apps/cli/src/checkpoint-files.ts#L345-L359)
- **问题分析**：
  `prepareBranchStore()` 仅把 `.workagent` 目录和 `runs.db` 记入 `created` 清单。若紧接着的 `experiment()` → `compose()` 在 `openWorkspaceDb(dbPath)`（以 WAL 模式自动生成 `runs.db-wal` / `runs.db-shm`）之后、返回之前抛错（例如端点或工具装配异常）：
  1. `compose()` 没有 `try/catch` 关闭刚打开的 `db`，句柄泄漏；
  2. `rollbackBranch(created)` 不认识 `runs.db-wal` / `runs.db-shm`，`rmdirSync(".workagent")` 因 `ENOTEMPTY` 失败被吞，留下半成品 `dest` 目录，阻断用户使用同一目标路径重试。
- **修复建议**：
  `compose()` 内部在自建 `db`（非 `opts.sharedDb`）后的装配代码外包 `try/catch`，异常时确保 `db.close()`；`rollbackBranch` 对已归属本次创建的 `.workagent` 目录，在 `runs.db` 确认移除后顺带清理同前缀 `-wal` / `-shm` 伴生文件。

---

### `R2-20` [P2 · 边角健壮性 · 关联 `P06`/`W06`] `WorkspaceDb.close()` 缺逐锁异常隔离；`withFileMutex` 0ms 忙等且无法自愈损坏 `.mutex` 文件

- **位置**：[packages/store-sqlite/src/db.ts#L37-L53](../../../packages/store-sqlite/src/db.ts#L37-L53)、[db.ts#L79-L95](../../../packages/store-sqlite/src/db.ts#L79-L95)
- **问题分析**：
  1. `WorkspaceDb.close()` 在 `finally` 中循环 `this.release(token)`，若某个段锁 `lock.close()` 抛错，循环立即中止，父+子任务族剩余的段锁文件全部泄漏。
  2. `acquireMutex()` 打开的锁库没有设置 `PRAGMA busy_timeout`，在 `withFileMutex()` 保护的全局注册表并发写入场景下只要撞上 1ms 窗口就直接失败，没有短退避；此外若磁盘上的 `.mutex` 文件因外力损坏成非 SQLite 内容（`errcode === 26`, `SQLITE_NOTADB`），将永久报错无法自愈。
- **修复建议**：
  `WorkspaceDb.close()` 内对每个 token 的 `release` 用 `try/catch` 隔离；`withFileMutex` 增加短时间退避（如 500ms–2000ms），并明确区分锁文件（仅用于排他锁）与数据文件。

---

### `R2-21` [P2 · 残余边角 · 关联 `C11`] `assertProfileMatchesEndpoint` 误拒显式默认端口（`:443`/`:80`）、FQDN 尾点加端口，且 `parseProfile` 对 `limits: null` 抛原始 `TypeError`

- **位置**：[packages/harness-runtime/src/model/capability/profile-loader.ts#L88](../../../packages/harness-runtime/src/model/capability/profile-loader.ts#L88)、[profile-loader.ts#L358-L361](../../../packages/harness-runtime/src/model/capability/profile-loader.ts#L358-L361)
- **问题分析**：
  WHATWG `new URL("https://api.deepseek.com:443/v1").host` 会规范化去掉默认端口变成 `"api.deepseek.com"`。当 profile 的 `expectedBaseUrlHost` 写成 `"api.deepseek.com:443"` 时，`url.host === expected` 与 `host === expected` 均为假，合理配置被误拒；同样对 `"localhost.:8080"`（尾点在端口前）或未规范化 IPv6（`::1` vs `[::1]`）也会误判。另外，`parseProfile` 若遇到 JSON 中 `"limits": null`，`typeof null === "object"` 会漏过对象检查并抛出未包装的 `TypeError`。
- **修复建议**：
  通过 `new URL(url.protocol + "//" + expected)` 规范化比对（或分离 hostname 与有效端口后比较）；`parseProfile` 显式判 `raw.limits !== null && typeof raw.limits === "object"`。

---

### `R2-22` [P2 · 残余瑕疵 · 关联 `B01`/`S06`] 无 `agenttool` 的普通 Run 仍可能落盘 0 请求空审计文件；尾帧触发 `expired` 会虚增 `unconfirmedModelCalls`

- **位置**：[packages/harness-runtime/src/loop/run-loop.ts#L678-L755](../../../packages/harness-runtime/src/loop/run-loop.ts#L678-L755)、[run-loop.ts#L910-L937](../../../packages/harness-runtime/src/loop/run-loop.ts#L910-L937)
- **问题分析**：
  1. `B01` 把前置硬限检查放进了 `pool?.reserve()`（L678）。对于未装配子代理工具的普通单 Run（`pool === undefined`），若编帧过程已耗尽墙钟，流程依然走到 L688 创建 `FailOpenModelInvocationAudit` 并在 L751 落盘一份从未出网的空 `INTERRUPTED` 审计文件。
  2. 若适配器已经收齐完整回复与最终用量，但恰好在 L910 时刻时钟越过墙钟上限（`expired === true`），L911 无条件覆盖 `invocation.interrupted = true`，导致 L930 将这笔已知完整用量的调用标为 `INTERRUPTED_UNKNOWN_USAGE`，既虚增 1 次 `unconfirmedModelCalls`，又在下一次恢复时错误给新请求打上 `retryOf`。
- **修复建议**：
  普通 Run 在构造 `audit` 前先校验剩余墙钟；L910 若 `invocation.interrupted` 原本为假且已拿到完整非截断用量，墙钟到期只走 `onDeadline()` 阻止进入工具批，不篡改本轮已完成调用的 `usage` 确认态。

---

### `R2-23` [P2 · 前端渲染与状态细节 · 关联 `F03`/`F05`] `useRunDetails` 闭包滞后、`React.memo(RunView)` 被不稳回调击穿、静默状态不刷新与流式排版轻微跳动

- **位置**：[apps/workagent-ui/src/use-workspace.ts#L171-L188](../../../apps/workagent-ui/src/use-workspace.ts#L171-L188)、[use-workspace.ts#L204-L217](../../../apps/workagent-ui/src/use-workspace.ts#L204-L217)；[apps/workagent-ui/src/main.tsx#L113-L146](../../../apps/workagent-ui/src/main.tsx#L113-L146)；[apps/workagent-ui/src/RunView.tsx#L256](../../../apps/workagent-ui/src/RunView.tsx#L256)
- **问题分析**：
  1. `useRunDetails` 的 `do { ... } while (dirty.current.has(id))` 复用同一次渲染的旧闭包 `state`，在 `dirty` 重跑时写回的是旧的 `row.updatedAt`，可能导致紧接其后的效果判断失效或多余拉取。
  2. `main.tsx` 中的 `inspect`、`act` 未使用 `useCallback`，`useRunDetails` 中的 `loadSteps` 依赖整个 `state`，导致非流式的 `/api/state` 轮询每次都会传入新函数引用，击穿 `memo(RunView)`。
  3. 终态静止 Run 只依赖 `row.updatedAt` 触发重拉，但内存级 `serviceError` 或磁盘产物 `drift` 变化不更新数据库 `updatedAt`，导致视图可能滞后。
  4. 流式输出节点 `<div className="rv-answer rv-stream">` 缺少 `.rv-markdown` 的字号/行高样式，完成切到 Markdown 渲染时会产生轻微版面跳动。
- **修复建议**：
  用 `stateRef` 读取最新 `state.runs`；用 `useCallback` 稳定 `inspect`、`act`、`loadSteps`；对齐 `.rv-stream` 与 `.rv-markdown` 排版样式。

---

### `R2-24` [P2 · 零散收口遗漏 · 关联 `W03`/`S05`/`B05`] CLI 异常退出漏刷 `fileSink` 与终端转义、子代理恢复后残留旧诊断、预算 `onExhausted` 缺运行时校验

- **位置**：[apps/cli/src/main.ts#L776](../../../apps/cli/src/main.ts#L776)、[main.ts#L1168-L1184](../../../apps/cli/src/main.ts#L1168-L1184)；[apps/cli/src/subagents.ts#L222](../../../apps/cli/src/subagents.ts#L222)；[apps/cli/src/execution-budgets.ts#L130](../../../apps/cli/src/execution-budgets.ts#L130)
- **问题分析**：
  1. `main.ts:1168-1184` 的顶层 `finally` 未调用 `fileSink?.finish()`，异常中止时可能丢弃已缓冲轨迹页脚；且 `if (error) throw error.reason` 会在清理报错时直接遮蔽主流程原始异常；另外 `main.ts:776` 打印 `outcome.incompleteItems` 时漏掉了 `forTerminal()` 转义（紧邻的 `recoveryItems` 已加）。
  2. `subagents.ts:222` 在 `reconcile()` 成功确认子任务状态后将 `child.uncertain = false`，但未清理此前失败写入的 `child.diagnostic = "子任务状态存储异常，未能确认结算。"`。
  3. `execution-budgets.ts:130` 允许 `choice.onExhausted` 透传给 `budgetPolicy`，但未像 `choice.mode` / `choice.guardFailures` 那样做枚举白名单运行时校验（非法字符串会直接落进 `RunSpec`）。
- **修复建议**：
  逐项补齐清理保护（优先保留主异常并告警清理失败）、`forTerminal()`、`delete child.diagnostic` 与 `onExhausted` 枚举校验。

---

### `R2-25` [P2 · 优化未彻底 · 关联 `F06`] `skills/catalog.ts` 仍为全同步 FS，`assertCurrent` 不复用文件哈希缓存且每次 `read_skill_resource` 重读 `SKILL.md`

- **位置**：[tools/common/src/skills/catalog.ts#L158-L185](../../../tools/common/src/skills/catalog.ts#L158-L185)、[catalog.ts#L275-L283](../../../tools/common/src/skills/catalog.ts#L275-L283)
- **问题分析**：
  `F06` 为 `inspect()` 增加了单包资源哈希缓存，但：
  1. 整个目录遍历与哈希计算仍全部运行在同步文件系统 API 上，在常驻 Web 服务里仍直接阻塞事件循环；
  2. 每次新建 Run 调用 `assertCurrent(selected)` 时，调用 `scan(rootPath(root), redaction)` **未传入已缓存的 `byName` 文件指纹**，导致全量所有技能包的文件都被同步重读重算一次 SHA-256；
  3. `inspect()` 每次被 `read_skill_resource` 调用时，虽然跳过了其他未变资源文件，但对 `SKILL.md` 始终无条件重读重解析；
  4. `lstatSync` 在 `readBounded` 之前单独调用，而不是从同一次打开的 fd 上做 `fstatSync(fd)`，留有极窄的元信息/内容时间窗。
- **修复建议**：
  让 `scan()` 可选接受前一次 `byName` 作为指纹缓存，使 `assertCurrent()` 复用未变文件哈希；顺带缓存 `SKILL.md` 的文件指纹与解析结果；长远将 `catalog.ts` 改为异步 FS 并从同 fd 取 `fstat`。

---

## 三、新增验收判据的判别力评审（6 处盲区）

按照仓库《Testing Guidelines》（“每条新断言必须具备判别力，改坏对应代码必须变红”），本次核查发现 **6 处判据盲区**，恰好也是上述多条回归未被 `verify:all` 捕获的直接原因：

| 编号 | 所在验证脚本 | 判别力盲区描述 | 建议补齐的最小变红反例 |
| --- | --- | --- | --- |
| `V-01` | [apps/cli/src/verify/computer.ts](../../../apps/cli/src/verify/computer.ts) | **零覆盖 `T05`**：把 `HelperDriver` 的 `s.on("error")` 改回 `s.once("error")` 或去掉 `socket.write` 抛错清理，脚本仍然全绿 | 注入假 unix socket，连续触发两次 `error` 事件及半关闭写失败，断言无 `uncaughtException` 且待决 Promise 正确拒绝 |
| `V-02` | [apps/cli/src/verify/mcp.ts](../../../apps/cli/src/verify/mcp.ts) | **未验 `T01` 总时限与无幽灵取消**：未覆盖 `4×` 上限触发，也未监听成功调用后是否收到多余 `notifications/cancelled` | 在假 stdio server 记录所有收到的 `notifications/cancelled`，断言正常调用完成（及后续 Run 取消）后**绝不**收到针对已完成 `requestId` 的取消通知 |
| `V-03` | [apps/cli/src/verify/endpoint-profile.ts](../../../apps/cli/src/verify/endpoint-profile.ts) | **缺负向用例（漏掉 `R2-01`）**：R4 仅验证 17 位真 token 被脱敏，未验正常英文与代码中的 `bearer` 保持原样 | 增加 `"the bearer of bad news"`、`"Uses Bearer authentication"`、`"Bearer\nconst x = 1;"` 原样透传断言 |
| `V-04` | [apps/cli/src/verify/file-recovery.ts](../../../apps/cli/src/verify/file-recovery.ts) | **未验 `artifacts` 表同步（漏掉 `R2-12`）**：F7–F9 仅验了 `outcome` / `recoveryItems`，未查 SQLite `artifacts` 表 | 在 F7–F9 断言 `artifacts.listByRun(runId)` 中对应交付物 `verified === false` |
| `V-05` | [apps/cli/src/verify/resource.ts](../../../apps/cli/src/verify/resource.ts) | **未验多调用批混合大小（漏掉 `R2-13`）**：T08 只测了单项索引复用，未测“首项超大外置 + 次项中等内联”的三调用批 | 构造 `[超大, 中等, 小]` 三调用批，断言次项未被误外置且 `ToolResultBudgetEvaluated` 不出现 `externalized: true, reason: "INLINE"` |
| `V-06` | [verify/skills.ts](../../../apps/cli/src/verify/skills.ts) & [verify/budget-resume.ts](../../../apps/cli/src/verify/budget-resume.ts) | **`F06` 缓存与 `B05` `onExhausted` 零覆盖**：两项新增能力均无独立判别用例 | `skills.ts` 测二次 `read` / `assertCurrent` 不重算未变文件并能捕获变更；`budget-resume.ts` 测非法 `onExhausted` 拒绝及合法切换生效 |

---

## 四、首轮评审 59 项编号逐项复核总表

> 口径说明：**已彻底关闭（35 项）**、**部分关闭（14 项）**、**修复引入回归（10 项）**，总计 `35 + 14 + 10 = 59` 项，与首轮报告一一对应。

### 4.1 严重与高优先级逻辑缺陷（`S01`–`S06`，6 项）

| 首轮编号 | 复核状态 | 复核结论与关联问题 |
| --- | --- | --- |
| `S01` | **部分关闭** | `read_file` / `write_file` / `search_files` 取消与保护收口到位；但 `edit_file` 接入 `signal` 后误将取消归因成 `TOOL_FS_INTERNAL`（见 `R2-15`）。 |
| `S02` | **已彻底关闭** | `write_file` 与产物读取均改为单句柄/校验闭环，消除路径切换窗口。 |
| `S03` | **已彻底关闭** | `delete_file` / 交付物复核逻辑清晰一致，无残余逻辑漏洞。 |
| `S04` | **部分关闭** | 服务端与 React 工作台对空 `choice` 作为显式 `NO_ANSWER` 闭环正确；但经典 Inspector“用我写的”未拦空输入导致语义漂移（见 `R2-09`）。 |
| `S05` | **部分关闭** | 子任务状态回读与兜底大幅加强；但 `pool.reserve` 缺异常释放（`R2-11`）且 `reconcile` 成功后未清旧诊断（`R2-24`）。 |
| `S06` | **修复引入回归** | `onHardLimit` 在 `closeJobs("PAUSE")` 后强留旧 `hits` 产生僵尸 `BUDGET_REQUIRED`（`R2-04`）；流式取消优先级仍低于异常/重号检查（`R2-05`）；尾帧 `expired` 误记 `unconfirmedModelCalls`（`R2-22`）。 |

### 4.2 工具调用与安全边界（`T01`–`T11`，11 项）

| 首轮编号 | 复核状态 | 复核结论与关联问题 |
| --- | --- | --- |
| `T01` | **修复引入回归** | 总时限防线思路正确，但 `AbortSignal.any([opts.signal, AbortSignal.timeout(4×)])` 导致 8 分钟定时泄漏与幽灵 `notifications/cancelled`（`R2-03`、`V-02`）。 |
| `T02` | **已彻底关闭** | MCP 工具桥接、开放结果解析与进程清理边界清晰，无回归。 |
| `T03` | **已彻底关闭** | 批内工具中断、跳过与 `haltsBatchOnFailure` 收口完整。 |
| `T04` | **部分关闭** | `cloud_shell` 失败时禁止覆盖 `artifactPath`，但原始字符串比对可被 `./report.json` 绕过（`R2-14`）。 |
| `T05` | **已彻底关闭** | `HelperDriver` 持久错误监听与清理代码正确，但缺判别测试（`V-01`）。 |
| `T06` | **已彻底关闭** | 工具超时、退避与输出上限逻辑验证无误。 |
| `T07` | **已彻底关闭** | `fetch_url` / 文件读写错误归类与侧效状态准确。 |
| `T08` | **修复引入回归** | 单项外置与索引复用正确，但多调用批 `saveStep` 后未校正 `previousCostBound` 导致次项误外置及矛盾事件（`R2-13`、`V-05`）。 |
| `T09` | **已彻底关闭** | 幂等键 `obligationKey` 规范化序列化排序一致，无遗漏。 |
| `T10` | **部分关闭** | 补上了 `file -C`/`--compile` 和引号去除，但未拦 macOS `getopt_long` 前缀缩写 `--compil`，且 `url-guard` 留 3 类罕见 IPv6 边角（`R2-17`）。 |
| `T11` | **已彻底关闭** | 工具输入校验与敏感详情脱敏收口到位。 |

### 4.3 上下文压缩、模型适配与端点声明（`C01`–`C11`，11 项）

| 首轮编号 | 复核状态 | 复核结论与关联问题 |
| --- | --- | --- |
| `C01` | **已彻底关闭** | [estimate.ts](../../../packages/harness-runtime/src/context/estimate.ts) 统一估算模型且与 `compile`/`compact` 联动无偏差。 |
| `C02` | **已彻底关闭** | Compact 触发与边界截断逻辑清晰，无空循环或消息配对破坏。 |
| `C03` | **已彻底关闭** | 压缩后资源索引与摘要回填保真，未引入重复/丢失引用。 |
| `C04` | **已彻底关闭** | `compile` 窗口裁剪保持 `tool_use` / `tool_result` 与思考块协议配对完整。 |
| `C05` | **已彻底关闭** | 远程 `countTokens` 失败后合理降级估算且不误触发端点漂移 `FAIL_FAST`。 |
| `C06` | **已彻底关闭** | Anthropic 形状适配器流式用量累计与单调保护无回退漏洞。 |
| `C07` | **修复引入回归** | `Bearer` 脱敏移除长度限制且跨行匹配，大面积误伤正常英文和源码（`R2-01`、`V-03`）。 |
| `C08` | **已彻底关闭** | `protocol.ts` `WeakMap` 帧缓存已核验所有生产路径不存在原地改写帧对象，安全可靠。 |
| `C09` | **已彻底关闭** | `validateFrame` 新增顺序校验不会误拒合法的多工具调用轮次。 |
| `C10` | **已彻底关闭** | 推理块与跨供应商字段兼容边界清理到位。 |
| `C11` | **部分关闭** | 域名校验与子域支持收紧有效，但显式默认端口 `:443`/`:80`、`localhost.:8080` 与 `limits: null` 存在边角瑕疵（`R2-21`）。 |

### 4.4 Subagent 编排与预算治理（`B01`–`B05`，5 项）

| 首轮编号 | 复核状态 | 复核结论与关联问题 |
| --- | --- | --- |
| `B01` | **部分关闭** | 父子共享预占机制有效防止并发超支，但缺少 `try/finally` 释放可能泄漏 `inFlight`（`R2-11`），且无 `pool` 普通 Run 仍写空审计（`R2-22`）。 |
| `B02` | **已彻底关闭** | 子任务嵌套、附件排除路径与沙箱权限约束核验无误。 |
| `B03` | **已彻底关闭** | 子任务取消传播与父级汇总语义清晰，无悬挂句柄。 |
| `B04` | **已彻底关闭** | 家族总用量合并与终态事实汇总数学一致。 |
| `B05` | **部分关闭** | `executionPlan.select` 暴露了 `onExhausted`，但缺枚举运行时校验与独立验收测试（`R2-24`、`V-06`）。 |

### 4.5 持久化、SQLite 与 Checkpoint（`P01`–`P08`，8 项）

| 首轮编号 | 复核状态 | 复核结论与关联问题 |
| --- | --- | --- |
| `P01` | **修复引入回归** | WAL 切换退避循环用 `errcode !== 5`，漏掉 `node:sqlite` 扩展忙码 `261`/`517`（`R2-06`）。 |
| `P02` | **已彻底关闭** | 空库建表自校验与非空库零写入先验严格成立。 |
| `P03` | **已彻底关闭** | 事务原子性与 `RUN_META` 事实落盘配对一致。 |
| `P04` | **已彻底关闭** | 资源持久化失败 fail-open 与大文件上限守卫闭环。 |
| `P05` | **已彻底关闭** | Checkpoint 分支文件归档与权限校验逻辑完整。 |
| `P06` | **修复引入回归** | 独立段锁文件机制设计优秀，但 `acquireMutex` 同样漏判扩展忙码（`R2-06`），且 `close()` 缺逐锁保护、`withFileMutex` 0ms 忙等（`R2-20`）。 |
| `P07` | **已彻底关闭** | 恢复时未配对 `tool_use` 分类与中间落盘回执消费逻辑严密。 |
| `P08` | **部分关闭** | 8 个子项中 6 项关闭到位；遗留 2 处：① 建库异常 `rollbackBranch` 遭遇 `-wal`/`-shm` 残留 `ENOTEMPTY`（`R2-19`）；⑥ 恢复阶段撤回交付物未同步 `artifacts.markVerified(..., false)`（`R2-12`、`V-04`）。 |

### 4.6 Service、CLI 与双前端（`W01`–`W06`，6 项）

| 首轮编号 | 复核状态 | 复核结论与关联问题 |
| --- | --- | --- |
| `W01` | **修复引入回归** | `resumeRun` 提前 `beginSegment` 后未复核 `aborted` 且前置 409/404 污染 `this.runs` 与红字报错（`R2-07`）。 |
| `W02` | **部分关闭** | 正常关闭顺序大幅改善，但并发切工作区时迟到 SSE 可挂到已关闭 `RunHost`，且 `close()` 未逐一捕获 `streamClosers` 异常（`R2-08`）。 |
| `W03` | **部分关闭** | CLI 顶层释放改善明显，但异常退出漏 `fileSink?.finish()`、清理报错遮蔽主错、`incompleteItems` 缺 `forTerminal()`（`R2-24`）。 |
| `W04` | **已彻底关闭** | API 校验、审批上下文一致性与安全响应头核验无误。 |
| `W05` | **已彻底关闭** | 工作区切换拦截在跑 Run、MCP 生命周期固定边界清晰。 |
| `W06` | **部分关闭** | 文件互斥已用内核文件锁替代旧实现，但 0ms 忙等及 `.mutex` 文件损坏自愈有待加固（`R2-20`）。 |

### 4.7 性能专项优化（`F01`–`F12`，12 项）

| 首轮编号 | 复核状态 | 复核结论与关联问题 |
| --- | --- | --- |
| `F01` | **已彻底关闭** | 64 序号批预分配 + 尾段安全归还数学无漏洞，显著减少写事务次数。 |
| `F02` | **已彻底关闭** | 模型侧增量存储/轨迹写入热路径开销明显收敛。 |
| `F03` | **修复引入回归** | 流式状态剥离显著降重绘，但 `createStream().write(active, "")` 遇空增量清空正文（`R2-10`），且外层不稳回调击穿 `memo(RunView)`（`R2-23`）。 |
| `F04` | **已彻底关闭** | 新增索引命中查询计划，`openHistoryDb` 与 `readRunSummary` 兼容性核验安全。 |
| `F05` | **修复引入回归** | 内存事件快路径在单入口有效，但 Web→CLI→Web 跨入口恢复会在段 2 永久丢失中间 CLI 段事件（`R2-02`）；另含 `dirty` 闭包滞后细节（`R2-23`）。 |
| `F06` | **部分关闭** | 单包资源哈希缓存有效，但仍为全同步 FS、`assertCurrent` 不复用缓存、`SKILL.md` 每次重读（`R2-25`、`V-06`）。 |
| `F07` | **部分关闭** | `captureDigest` 缓存有效降低重复摘要开销，但缺 racy-clean 时间戳保护（`R2-18`）。 |
| `F08` | **已彻底关闭** | 热点序列化与大对象拷贝收敛干净。 |
| `F09` | **已彻底关闭** | 256 行稀疏行偏移与 `backwards.ts` 逆向切块经边界复验完全准确。 |
| `F10` | **修复引入回归** | 去掉整文件预判导致 99% 无命中文件全量 `split("\n")` + 逐行 `toLowerCase()`，吞吐反而退化（`R2-16`）。 |
| `F11` | **已彻底关闭** | 冗余扫描与重复哈希计算已消除。 |
| `F12` | **已彻底关闭** | 前端列表切片、事件去重与后端投影开销控制合理。 |

### 4.8 第四节历史负债与清理取舍评估

[Atlas二次复核与修复变更总结报告.md](./Atlas二次复核与修复变更总结报告.md) 中对第四节清理项的处理边界合理、克制且透明：
- **已干净删除**：`RunOutcome.error`、`RunSnapshot.runSpecId/inspectedAt`、`MessageRole "system"`、`fieldsToRedact`、百炼未接线 `fieldEvidence`、`snapshot.consecutiveFailures/resumeBranchCounts`、死表达式与 50+ 处无用导出，无多余兼容包袱。
- **有意保留**：`progressReporting`、`S.incompatible`、DeepSeek `ESTIMATED` 口径说明、双前端共享文案与 `gitProvenance` 均给出了具体现行用途或研究价值说明，符合项目定位，无异议。

---

## 五、提交前建议修复批次（Prioritized Pre-Commit Checklist）

建议**暂不直接提交当前工作区**，按以下两个极小批次收口后再做一次全量 `npm run typecheck && npm run verify:all` 并提交：

### 批次 A（必修：12 项 P1 + 4 处核心判据，预计改动量很小且彼此正交）

1. **立刻止血的 4 项高频回归**：
   - `R2-01`：`apps/cli/src/redaction.ts` 修复 `Bearer` 正则（水平空白 + 长度门槛），补 `V-03` 负向用例；
   - `R2-02`：`apps/workagent-service/src/run-host.ts` 在 `beginSegment` 重置 `rec.events.length = 0` 与 `hasFullHistory = false`；
   - `R2-03`：`tools/mcp/src/client.ts` 用局部 `AbortController` + `setTimeout` + `finally` 清理替换 `AbortSignal.timeout(4×)`，补 `V-02` 无幽灵取消断言；
   - `R2-10` + `R2-09`：拆分 `use-workspace.ts` 的 `append`/`clear`；在 `public/app.js` 拦截空输入点“用我写的”。
2. **核心状态机与持久化闭环（6 项）**：
   - `R2-04`：`run-loop.ts` `onHardLimit` 仅保留墙钟 deadline 轴，不强留已释放的瞬态 `modelCalls` 预占命中；
   - `R2-05`：`run-loop.ts` 将 `interrupts.aborted` 判定提前到 `replyIssue`/`summaryViolation`/`duplicateId` 之前；
   - `R2-06`：`store-sqlite/src/db.ts` 用 `(errcode & 0xff) === 5` 识别全部 SQLite 扩展忙码；
   - `R2-11`：`run-loop.ts` + `delegation.ts` 为 `pool.reserve` 补齐 `try/finally` 释放；
   - `R2-12`：`facade/index.ts` 在恢复撤回交付物时同步 `ports.artifacts.markVerified(..., false, ...)`，补 `V-04` 断言；
   - `R2-07` + `R2-08`：`run-host.ts` + `server.ts` 调整 `resumeRun` 校验与 `aborted` 复核顺序，保护 `RunHost.close()` 与关闭后拒绝新 SSE。

### 批次 B（推荐顺手带过：高价值 P2 与其余判据）

- 优先顺带修掉 **性能/语义反退化** 的 `R2-16`（`search.ts` 恢复零分配正则整文件预判）、`R2-13`（`settle-batch.ts` 校正 `previousCostBound` + 补 `V-05`）、`R2-14`（`cloud-sandbox` 路径归一化）、`R2-15`（`edit-file.ts` 取消归因）与 `R2-17`（`file` 长选项缩写防护）；
- 其余边角项（`R2-18`–`R2-25` 及 `V-01`/`V-06`）可视时间一并收尾，或作为提交后的下一小批专项清理。

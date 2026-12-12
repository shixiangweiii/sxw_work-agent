# Atlas 开发导航

Atlas 是 Work Agent 的交流代号。保留现有 workagent 包名与路径。这个仓库用于研究 Agent Harness 和个人办公，优先考虑执行可观察、恢复可解释、结果可复验。

先看[开发约定](AGENTS.md)、[使用说明](README.md)和可运行的检查。历史设计不覆盖当前行为。处理用户工作区和云资源前确认范围，不能打印或提交密钥、模型原始调用记录和个人数据库。

## 代码入口

| 关注点 | 从哪里开始 |
|---|---|
| CLI、Web、工具装配 | [compose.ts](apps/cli/src/compose.ts) 是唯一装配入口，传入已准备好的 MCP、DWS、云配置及桌面驱动 |
| 模型与执行策略 | [endpoints.ts](apps/cli/src/endpoints.ts)、[execution-policy.ts](apps/cli/src/execution-policy.ts)、[system-prompts.ts](apps/cli/src/system-prompts.ts)、[redaction.ts](apps/cli/src/redaction.ts) |
| 开始、恢复与模型调用 | [facade](packages/harness-runtime/src/facade/index.ts)、[主循环](packages/harness-runtime/src/loop/run-loop.ts) 和 [批执行](packages/harness-runtime/src/loop/run-batch.ts) |
| 审批、核验和交付 | [审批](packages/harness-runtime/src/action/approval.ts)、[工具结算](packages/harness-runtime/src/action/settle-batch.ts)、[任务结算](packages/harness-runtime/src/verification/settle-outcome.ts) |
| 运行记录与追踪 | [SQLite](packages/store-sqlite/src/)、[历史查询](apps/workagent-service/src/run-history.ts)、[HTTP 类型](apps/web-api.ts) |
| 验收 | [脚本清单](package.json)、[边界表](apps/cli/src/verify/boundaries.ts)、[专项反例](apps/cli/src/verify/runtime-regression.ts) |

## 修改前先明确行为

- 每个工具调用都需要恰好一个结果，包括拒批、取消、中断恢复和同批跳过。回执与任务归属不足时不自动重发。
- 当前 Run 的模型提示、工具声明、执行权限和预算策略保存在规格里。恢复不能使用本次进程的默认值替代旧事实。临时审批不跨执行段生效，要求人工确认的专用工具始终逐笔确认。
- 协议、案例与工具的依赖方向见 AGENTS。办公案例要求留在 cases，通用工具和 MCP 进程留在 tools。
- 产物在工作区内按相对路径形成版本链。登记保留版本元数据，预览按当前磁盘哈希判断变动。资源哈希不替代交付归属。
- 验收用真实存储、可控的模型和工具替身。先运行会失败的反例，再改实现。运行 `npm run typecheck`、对应的 `verify:*`、`npm run verify:tools` 和 `npm run verify:all`。不要同时运行会向同一目录注入测试文件的检查。
- 默认验收不启动真实外部服务。真实模型、云沙箱、外部 MCP、桌面和钉钉操作具有额外成本或副作用。确认操作范围，使用临时工作区并复查资源回收。

## 研究记录

[历次实施与判别实验](sxw_aicoding/changelog/2026-12-12-Atlas历次实施与判别实验归档.md)保留旧批次的取舍。[可靠性验收记录](sxw_aicoding/可靠性/验收记录.md)区分脚本化实验和当时的真实运行。新增故障过程和实验证据写入对应的带日期文档，代码旁只保留当前决策和失败条件。

# Atlas 与 FC 沙箱全量代码评审

**2026-12-12 · 只读评审 · 适用基线为 Atlas `ce2a586` 和 FC `dcece58`**

Atlas 的目标是个人学习 Harness 和日常办公。本文按三个问题取舍代码。一次运行能否解释自己做过什么？中断后能否安全继续？下一次修改需要同时记住多少份规则？没有现行消费者的兼容逻辑可以直接删除。仍服务于个人数据、实验对照、恢复或独立验证的代码，要先讲清它保护的行为。

## 结论与阅读路线

**最值得先改的是“何时允许写下成功”。** 本次让 Atlas 收到半条模型回复，它仍然写下了成功。让 FC 在续聊第二条消息发送前失去执行者，四个引擎的替身都把上一条答案写成了第二条的成功结果。即使一天只跑一次，这两种错误也会让人误信任务完成，并用错误结果评估 Harness。

全文列出 **16 组清理候选** 和 **49 个带优先级的评审条目**。其中 27 项 P1、22 项 P2，按处理单元计数，同一根因可能影响多个条目。文档勘误另列。

另一个共性问题是同一件事有多套判定。Atlas 恢复时，模型看到当前工具，执行器按旧快照结算。FC 的定时任务、引擎轮换和续租会分开读取、判断、提交，期间状态可能已变。建议先明确每个决定由谁作出，再删掉第二份状态和相应的补丁分支。

| 想解决的问题 | 先读 | 建议 |
|---|---|---|
| 趁早删去死代码、测试别名和失效兜底 | [一、清理清单](#cleanup) | 先做独立小改动，不夹带行为修复 |
| 确保结果可相信、可恢复 | [二、Atlas 执行链](#runtime) 和 [五、FC 常驻任务](#resident) | 优先 A01–A07、F01–F07 |
| 确保操作、取消和回执一致 | [三、工具与两仓接口](#tools) | 优先 X01–X05。云命令没有收到回复时不得写成“从未开始” |
| 理清项目、审批、预算和前端状态 | [四、应用与工作台](#apps) | 优先 W01–W03。使用真实工作目录和实际生效的权限 |
| 复核实验可信度、注释和用户手册 | [六、验收和文档](#evidence) | 优先 V01–V04，避免验证器默许空跑或无效答案 |
| 排出重构顺序，核对覆盖范围 | [七、建议批次](#actions) 和 [附录](#scope) | 每批有独立判据与回退点 |

**证据口径**　**实测** 表示本次在本地用库代码和受控输入观察到结果。各节说明所用替身和复现边界。**静态** 表示从现有分支、调用和数据流推导，未声称在你的真实账号或历史任务中发生。**建议** 表示基于个人使用场景的设计选择。**P1** 优先修，可能产生错误成功、错误执行、不可恢复或错误销毁。**P2** 随模块修，影响特定输入、观察、配置或可靠性。纯清理不套故障等级。

文中代码链接按当前两仓的相对位置生成，行号对应上述提交。为方便定位，Atlas 的短路径从 `packages/harness-runtime/src`、`apps/cli/src` 等模块根起算，FC 的 `agent/`、`core/` 等从 `sandbox_pool/` 起算。所有问题均为评审发现，尚未修改实现。

<a id="cleanup"></a>
## 一、清理清单

**建议优先试删的三处** 为 D01 的单结果预算包装、D07 的云工具重复导出、D10 的旧导入别名。它们都能用现有调用图明确划界。D03、D05、D06 先补恢复与事件对照，D09、D14、D15 先确定报告字段或接口是否仍有保留价值。下文以编号说明具体范围。

### 1.1 Atlas 的删除与收缩候选

这里的“可删”指同一批更新内部类型、调用、注释和验收。仓库内只有导出、没有跨文件引用，最多证明可以缩小可见性。局部使用、整体序列化、动态查表、入口脚本和测试替身都要另查。

| 编号 | 当前证据 | 精简边界与回归 |
|---|---|---|
| D01 | [budget/index.ts:108–151](../../../packages/harness-runtime/src/budget/index.ts#L108-L151) 的 `checkBudgets` 只取首个结果，运行入口 [loop/run-loop.ts:422–435](../../../packages/harness-runtime/src/loop/run-loop.ts#L422-L435) 直接消费 `budgetVerdicts`，其余命中是注释。 | 删单结果包装和仅为它存在的 `OK` 分支，收窄联合类型。保留多轴硬限优先和 `readBudgetAxes`。同时触发轮次及 token 上限应保留两项。 |
| D02 | [ports/index.ts:196](../../../packages/harness-runtime/src/ports/index.ts#L196) 与 [store/transcript-store.ts:210](../../../packages/store-sqlite/src/transcript-store.ts#L210) 的 `lastSequence()` 没有调用。[loop/interrupt/index.ts:51–68](../../../packages/harness-runtime/src/loop/interrupt/index.ts#L51-L68) 的 `cancelReason` 仅供无人读取的 getter。 | 去掉无用查询和重复存储。保留 `nextSequence()`、已持久化的 `facts.lastSequence`、AbortSignal 本身及已消费的取消信息。用重启后序号严格递增、取消可见回归。 |
| D03 | [types/tool.ts:432–447](../../../packages/harness-runtime/src/types/tool.ts#L432-L447)、[action/settle-batch.ts:93–141](../../../packages/harness-runtime/src/action/settle-batch.ts#L93-L141) 中 `BatchSettlementPolicy` 的两项默认均为继续。主循环、恢复及 [cli/verify/resource.ts:537](../../../apps/cli/src/verify/resource.ts#L537) 等五处调用没有传非默认策略。 | 删 `settlement` 参数、默认对象及 345、435、788、1029 行附近只为全局策略存在的判断。保留逐工具 `haltsBatchOnFailure`、`pauseOnUncertainEffect` 和每个调用都必须有结果。用桌面失败即停、普通失败继续和 DWS 未知暂停三组对照。 |
| D04 | [context/compact.ts:110–147](../../../packages/harness-runtime/src/context/compact.ts#L110-L147) 的 `idx === firstUser` 已被同一谓词 `isUserInput(m)` 覆盖。[model/capability/drift-detector.ts:167–177](../../../packages/harness-runtime/src/model/capability/drift-detector.ts#L167-L177) 的 `record` 原样返回。 | 去掉第一次遍历及恒等包装。保留用户插话、最新计划、推理保护与漂移事件。首条任务、后续用户消息都应留下。 |
| D05 | [types/tool.ts:385–416](../../../packages/harness-runtime/src/types/tool.ts#L385-L416) 与 [action/settle-batch.ts:236–305](../../../packages/harness-runtime/src/action/settle-batch.ts#L236-L305) 构造的 `PreparedAction.rawInput/preparedAt/stage` 在现有消费端没有读取，随后多处赋值给 `action.stage`。 | 删除动作对象的重复字段和赋值。保留事件 `payload.stage`、原始模型消息及执行用的规范化入参。检查器仍要区分审批拒绝、策略拒绝、模型审计失败。 |
| D06 | [context/compile.ts:542–586](../../../packages/harness-runtime/src/context/compile.ts#L542-L586)、[context/compile.ts:651–654](../../../packages/harness-runtime/src/context/compile.ts#L651-L654)、[context/compile.ts:774–776](../../../packages/harness-runtime/src/context/compile.ts#L774-L776) 和 [context/compile.ts:850–852](../../../packages/harness-runtime/src/context/compile.ts#L850-L852) 每帧分配 item ID、时间、协议组并从每项摘要算整帧哈希。没有找到最终帧哈希消费者。 | 连同类型一起收掉无消费的字段。序列化路径见 [store/transcript-store.ts:166–171](../../../packages/store-sqlite/src/transcript-store.ts#L166-L171) 和 [loop/run-loop.ts:635–669](../../../packages/harness-runtime/src/loop/run-loop.ts#L635-L669)。保留 frame ID、调用 ID、资源与产物内容哈希、协议配对。对比同输入的 Provider 请求、token 计数及 trace 关联，不承诺未经测量的提速。 |
| D07 | [tools/cloud-sandbox/src/handler.ts:410–412](../../../tools/cloud-sandbox/src/handler.ts#L410-L412) 导出 `CLOUD_SHELL_TOOL_ID` 和 `joinSandboxPath`，均无调用，真实 ID 在 [tools/cloud-sandbox/src/definitions.ts:99](../../../tools/cloud-sandbox/src/definitions.ts#L99)。[tools/cloud-sandbox/src/config.ts:125](../../../tools/cloud-sandbox/src/config.ts#L125) 的 `defaultConfigPath` 无调用，入口自行定位配置。 | 删除尾部导出、孤立 import、未用 getter [tools/cloud-sandbox/src/client.ts:86–88](../../../tools/cloud-sandbox/src/client.ts#L86-L88)。保留 `CONFIG_FILENAME` 和客户端内部 `opts.baseUrl`。测试两入口默认文件与显式路径。 |
| D08 | [cli/compose.ts:926](../../../apps/cli/src/compose.ts#L926)、[cli/compose.ts:1435](../../../apps/cli/src/compose.ts#L1435) 公开的 `startupBudgets` 无调用方。[service/run-host.ts:929–947](../../../apps/workagent-service/src/run-host.ts#L929-L947) 的第二个预算参数，服务 [service/server.ts:547](../../../apps/workagent-service/src/server.ts#L547) 实际传 `undefined`，预算来自最后一个参数。 | 收掉多余返回字段和空的位置参数。保留局部预算、Eval 的独立基线及可选模型。把实参相近的启动签名改为具名对象，CLI、Web 与 Eval 同步更新。 |
| D09 | [eval/graders/workspace-manifest.ts:111–136](../../../eval/graders/workspace-manifest.ts#L111-L136) 生成 `unchanged`，仓内评分逻辑不读该字段。 | 如果无需输出“未变化文件清单”，仅保留新增、删除、变更和原文件哈希。目前查到的消费点是 grader 上下文，未发现内置判据读取它。不能连同验收所需的未改动证明一起删。 |

**需要单独决定的预算兼容层。** [budget/policy.ts:64–72](../../../packages/harness-runtime/src/budget/policy.ts#L64-L72) 以缺少 `budgetPolicy` 表示 `STANDARD + STOP`。[facade/index.ts:172](../../../packages/harness-runtime/src/facade/index.ts#L172)、[facade/index.ts:461](../../../packages/harness-runtime/src/facade/index.ts#L461) 又用该字段是否存在决定首条消息和持久化路径。这条路径仍有 Eval 和验证调用。建议让调用方显式提供 STOP 或 ASK_USER，持久化只保留一种。这样仍能比较两种停止策略，也不会让实验组缺一条任务消息。具体反例见 A03。

### 1.2 FC 的删除与收缩候选

| 编号 | 当前证据 | 精简建议 |
|---|---|---|
| D10 | [agent/opencode.py:248–249](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/opencode.py#L248-L249) 的 `OpencodeHttpClient` 别名仅 [tests/test_agent_review_fixes.py:370–375](../../../../../run_proj/sxw_fc-sandbox/tests/test_agent_review_fixes.py#L370-L375) 使用。[agent/runner.py:22–23](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L22-L23) 转出的 `Translator/extract_result` 仅 [tests/test_agent_units.py:23](../../../../../run_proj/sxw_fc-sandbox/tests/test_agent_units.py#L23) 使用。 | 测试直接导入当前实现，删除旧别名和二次导出。保留引擎特有的事件翻译。 |
| D11 | [agent/policy.py:19–31](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/policy.py#L19-L31) 兼容导入 `ALL_TRAFFIC`、`MAX_LIST_ITEMS`、`MODES`、`_dedup`、`_is_ip_or_cidr`、`_overlaps_mandatory`，无调用从该处读取。`MANDATORY_DENY` 仅测试从这里取。 | 改由测试直接读 `egress.py`，删聚合处未消费的符号。保留仍用的 `EgressPolicy`、`parse_policy`、`_is_domain` 和 `policy_network`。不要删除底层实现。 |
| D12 | [agent/engines/__init__.py:12–22](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/__init__.py#L12-L22) 的 `ENGINE_NAMES` 重复注册表。[agent/engines/base.py:71–75](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/base.py#L71-L75) 的 `self.workdir` 只赋值，渲染读取 `ctx.workdir`。[agent/service.py:121–188](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L121-L188) 多次构造引擎表。 | 只构造一次，由注册表推导名称和启用集合。保留“知道某引擎”和“有模板可启动”的区别。未启用的引擎仍可能要管理已有实例。 |
| D13 | [agent/runner.py:194](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L194) 和 [agent/runner.py:298–313](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L298-L313) 的 `_follow` 不读 `reader`，`_release` 抛出后仍有不可达返回。[agent/maintainer.py:192–214](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L192-L214) 的 `running` 在被调函数未读。[agent/pi_bridge/pi-bridge.mjs:81–83](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/pi_bridge/pi-bridge.mjs#L81-L83) 缓存的 `this.title` 无读者。 | 删空参数、不可达返回与重复缓存。保留外层 reader 取消和等待、RPC 命名及响应。全跑桥接与接管测试。 |
| D14 | [agent/opencode.py:45–75](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/opencode.py#L45-L75) 的 `OpencodeAPI` 只在注释里被引用，[provider/base.py:214–216](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/provider/base.py#L214-L216) 没用它约束返回类型。协议还要求 OpenCode 假客户端不提供的 Pi 专用 `run_state`。 | 删除未接线协议，或将共用方法真正用作返回类型，Pi 专属能力留给 Pi。不应为了让所有对象满足纸面接口而加空方法。 |
| D15 | [agent/runner.py:182–184](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L182-L184)、[scripts/pi_bridge_local_check.py:57](../../../../../run_proj/sxw_fc-sandbox/scripts/pi_bridge_local_check.py#L57)、[tests/test_agent_pi.py:574](../../../../../run_proj/sxw_fc-sandbox/tests/test_agent_pi.py#L574) 发送时都传 `model=None`。[agent/opencode.py:180–182](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/opencode.py#L180-L182) 与 [agent/engines/opencode_v2.py:46–53](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/opencode_v2.py#L46-L53) 保留逐请求覆盖分支。 | 若继续由引擎配置选模型，可同步删除这一参数及假的实现分支。模板模型和按引擎选择继续保留。 |
| D16 | [store/repository.py:492](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/repository.py#L492) 的 `head_seq()` 仅 [tests/test_store.py:48](../../../../../run_proj/sxw_fc-sandbox/tests/test_store.py#L48) 使用。[scripts/e2e_agent_scenarios.py:118](../../../../../run_proj/sxw_fc-sandbox/scripts/e2e_agent_scenarios.py#L118) 写入会话的 `ctx` 经 423–437 行多层传递，后续无读者。 | 将排队顺序断言放在测试查询或真实授权顺序上，删除只为断言的仓储接口。删脚本空传参，或用真实续聊消费会话并断言轮次。 |

### 1.3 有保留价值的边界

- **工作台与白盒检查器有不同读者。** 前者为办公，后者为追踪。保留两个视图，共用 HTTP 状态含义和决策请求。无需把整套界面合并或改写。
- **四引擎仍有当前对照用途。** [scripts/e2e_agent_scenarios.py:362–397](../../../../../run_proj/sxw_fc-sandbox/scripts/e2e_agent_scenarios.py#L362-L397) 的 S13 明确测切换和回退。旧协议实现与“空 engine 默认为 opencode”是两件事。可以收掉后者在 [agent/service.py:162](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L162)、[agent/service.py:248](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L248)、[agent/service.py:395](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L395) 的散落判断。若只接受当前格式，对缺失引擎的常驻记录给出明确诊断。代码池共用表的 engine 合法为空。
- **持久化有具体使用价值。** 不需要为个人项目再建通用迁移框架。FC [store/repository.py:42–60](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/repository.py#L42-L60) 的自动补列/补索引可在接受旧库显式失败时换成现行结构检查。现有数据库包含任务、排程和仍待管理的实例，不能以本次评审为由清库。[egress.py:85–86](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/egress.py#L85-L86) 的严格度保护仍有现行数据语义。
- **历史建议已被部分落实。** 11 月评审中的 CLI 和服务参数重复已有 [cli/entry-args.ts:4–24](../../../apps/cli/src/entry-args.ts#L4-L24)，测量工具也已显式选择。端点的 shape 仍有校验，观测项已分组。同一平台的模型能力可能不同，不宜合并成按平台继承的配置树。Spike 证据路径仍由 [cli/verify/endpoint-profile.ts:56–58](../../../apps/cli/src/verify/endpoint-profile.ts#L56-L58) 使用。
- **保留独立检查。** FC 核对实际下发的出网集合，Atlas 再核对借用回显。不同进程各自有失败条件。桌面驱动投递前的取消检查、DWS 逐笔人工确认与回读、SQLite 的条件更新、测试替身的故障注入同理。

<a id="runtime"></a>
## 二、Atlas 执行链

以下运行实验使用真实 Runtime、协议适配器和内存 SQLite，模型输入来自进程内 SSE 或脚本化端口。涉及文件写入或 Shell 计数时使用替身。进程中断通过停用生成器或控制调用时序模拟，不等价于断电实测。

### A01 · P1 · 模型流提前结束仍被判为任务成功〔实测〕

[adapters/shape-anthropic-messages/src/client.ts:61–167](../../../adapters/shape-anthropic-messages/src/client.ts#L61-L167) 处理块与增量，却没有把收到 `message_stop` 作为完成条件。[adapters/shape-anthropic-messages/src/client.ts:220–255](../../../adapters/shape-anthropic-messages/src/client.ts#L220-L255) 对文本与工具块的完整性要求不同。[loop/run-loop.ts:1006–1022](../../../packages/harness-runtime/src/loop/run-loop.ts#L1006-L1022)、[loop/run-loop.ts:1067–1094](../../../packages/harness-runtime/src/loop/run-loop.ts#L1067-L1094) 的重试覆盖部分截断情形，剩余无工具调用的响应可以直接结算。

| 进程内返回的模型流 | 本次终态 | 建议验收 |
|---|---|---|
| HTTP 200，事件为空 | COMPLETED / SUCCESS | 记录缺失完成信号，不计成功 |
| 开始消息和文本增量后 EOF，未闭合 | COMPLETED / SUCCESS | 留存部分文本，标中断。没有可靠闭合的动作不得执行 |
| 有正文但停止原因是 max_tokens | COMPLETED / SUCCESS | 明示回答截断，可继续或有限完成 |
| 正常 end_turn 且流完整 | COMPLETED / SUCCESS | 保留成功 |

把“传输结束”“响应完整”“任务完成”分开。适配器给出协议完整性，循环按已发生的动作决定能否重试，结算器保留限制原因。已有 [cli/verify/model-audit.ts:441–493](../../../apps/cli/src/verify/model-audit.ts#L441-L493) 的截断工具判据不能替代上述文本对照。

### A02 · P1 · 恢复请求和执行器拿到不同版本的提示及工具〔实测〕

同一内存库中，第一份装配冻结 OLD 提示和空工具表，第二份装配用 NEW 和 `list_dir` 恢复。抓到的请求是 NEW 加 `list_dir`，库中仍是 OLD 加空表。这是刻意缩小的装配实验，证明普通工具面变化存在缺口，并未声称日常入口默认装了空表。

- [cli/compose.ts:1191–1201](../../../apps/cli/src/compose.ts#L1191-L1201) 和 [adapters/shape-anthropic-messages/src/protocol.ts:107–130](../../../adapters/shape-anthropic-messages/src/protocol.ts#L107-L130) 从当前依赖构造请求。[facade/index.ts:615](../../../packages/harness-runtime/src/facade/index.ts#L615) 按冻结工具执行。
- [cli/compose.ts:1318–1346](../../../apps/cli/src/compose.ts#L1318-L1346) 已校验任务类型、DWS、计划及测量工具。[facade/index.ts:503–525](../../../packages/harness-runtime/src/facade/index.ts#L503-L525) 对外部工具计算漂移并发事件，不能保证整个请求表相同。
- **建议**　为每个 Run 构造一份执行所用的提示、模型、工具声明。恢复时核对可执行实现，缺失或语义改变则明确拒绝，诊断列增删和版本。对照普通工具增删、同名改版本、只改提示、DWS 身份变化和仅总结模式。保留外部世界无法验证的提示。

### A03 · P1 · 首轮断点使预算起点重置，实验入口还能丢任务〔实测〕

使用正式预算策略，时钟从 1,000 推到 11,000 毫秒，总墙钟上限 5,000 毫秒。在 `RunStarted` 后、首条运行事实前停止消费。检查视图显示已用 10,000/5,000，恢复仍然调用模型并成功，用量回到 0。省略预算策略的实验入口在同一断点恢复时，首个请求还会缺少原任务。后者只在省略策略的路径复现。

[facade/index.ts:591](../../../packages/harness-runtime/src/facade/index.ts#L591)、[facade/index.ts:630–635](../../../packages/harness-runtime/src/facade/index.ts#L630-L635) 根据恢复时刻构造空预算，[facade/index.ts:1036–1050](../../../packages/harness-runtime/src/facade/index.ts#L1036-L1050) 的检查路径却知道原始起点。首任务的差异见 [facade/index.ts:172](../../../packages/harness-runtime/src/facade/index.ts#L172)、[store/run-repository.ts:76–85](../../../packages/store-sqlite/src/run-repository.ts#L76-L85)、[cli/compose.ts:1422–1423](../../../apps/cli/src/compose.ts#L1422-L1423)。建议首次事务一次写入任务和初始事实，检查和恢复共用起点。总墙钟与有效执行时长仍要区分。重复中断两次，超出总限后应为零新增模型请求，任务恰好一份。

### A04 · P1 · 未知副作用之后，后续动作会随中断次数改变〔实测〕

让模型同批申请 `run_shell` 和 `write_file`，在 `ActionBatchPlanned` 处停下，两项均未投递。第一次恢复不能证明第一项是否发生。

| 后续时序 | 写文件替身调用次数 | 观察 |
|---|---:|---|
| 一次恢复到底 | 1 | 已经存在需核实项，仍执行后项，然后进入 RECOVERY_REQUIRED |
| 恢复到第二条 ResumeUnpairedToolUse 再停，再次恢复 | 0 | 后项只合成结果，未留下必需操作缺口。人工 CONTINUE 后纯文字可得到 SUCCESS |

[facade/index.ts:619–641](../../../packages/harness-runtime/src/facade/index.ts#L619-L641) 初始化 `blocked` 和 `suspendFollowing`。[facade/index.ts:702–703](../../../packages/harness-runtime/src/facade/index.ts#L702-L703) 会同时改两项，[facade/index.ts:777–837](../../../packages/harness-runtime/src/facade/index.ts#L777-L837) 的其他分支只改其一。建议只保留一个“是否允许继续投递”的判断。协议上逐项配对，事实中逐项标明未执行原因。人工认可前项不应自动补齐后项。两个重放路径的动作次数、缺口、最终结果必须相同。

### A05 · P1 · 审批函数异常后状态停在等待，预算无法提交〔实测〕

让审批回调抛错，正式策略设置 `maxTurns=1`。实得“预算状态已变化，请刷新后确认”，状态仍是 WAITING_FOR_APPROVAL。相同条件下人工明确拒绝可进入 BUDGET_REQUIRED。[action/settle-batch.ts:353–382](../../../packages/harness-runtime/src/action/settle-batch.ts#L353-L382) 出错只发拒绝，没有闭合审批等待。[facade/index.ts:229–243](../../../packages/harness-runtime/src/facade/index.ts#L229-L243) 和 [loop/run-loop.ts:1149–1153](../../../packages/harness-runtime/src/loop/run-loop.ts#L1149-L1153) 依赖成对事件，预算和最终写入 [loop/run-loop.ts:123](../../../packages/harness-runtime/src/loop/run-loop.ts#L123)、[loop/run-loop.ts:343–348](../../../packages/harness-runtime/src/loop/run-loop.ts#L343-L348) 要求 RUNNING。

建议给每次审批唯一出口，区分人拒绝、通道异常、超时与取消。回归时同时看状态、等待扣时、工具未执行和可否再次恢复。用带正式预算的 `verify:pairing` 故障场景覆盖。

### A06 · P1 · 连续无效工具请求在长任务中绕过两种停止条件〔实测〕

在 UNLIMITED 且 `guardFailures=true` 下，分别连续十轮请求同一个未知工具、连续十轮提交缺少 content 的 `write_file`。每轮更换调用 ID，第十一轮由替身给普通文字。两组均为 10 次 ActionRejected、0 次 AttemptStarted、连续失败计数 0、无进展警告 0、11 次模型调用。未知工具组最终 SUCCESS。实验在第十一轮主动收尾，不能据此断言所有实际模型都会无限运行。

[action/settle-batch.ts:249–270](../../../packages/harness-runtime/src/action/settle-batch.ts#L249-L270) 在收集准备动作前退出，[loop/progress-guard.ts:49–74](../../../packages/harness-runtime/src/loop/progress-guard.ts#L49-L74) 收到空样本会清窗口，[loop/run-loop.ts:1204–1238](../../../packages/harness-runtime/src/loop/run-loop.ts#L1204-L1238) 只计实际尝试。建议给拒绝的工具名、规范化输入及拒绝原因生成稳定比较依据，忽略每轮变化的 ID。相同错误连续出现应触发保护，纠正参数后继续，人拒绝和合法只读观察另判。

### A07 · P1 · 同内容的不同文件会冲突，同一文件又可能被算成两份〔实测〕

[store/artifact-store.ts:72–78](../../../packages/store-sqlite/src/artifact-store.ts#L72-L78) 按原始逻辑键取版本，[store/artifact-store.ts:117–153](../../../packages/store-sqlite/src/artifact-store.ts#L117-L153) 将名字清洗、截到 40 个码点，加版本和内容哈希前八位构造主键。内存 SQLite 中，`a-b.md`、`a_b.md` 均写入 same，第二次触发 `UNIQUE constraint failed: artifacts.artifact_id`。这里不需要哈希碰撞。

反过来，`out.md` 与 `./out.md` 内容不同，各自得到 v1，合成两条通过事实后结算列出两份交付。[tools/common/src/fs/write-file.ts:214](../../../tools/common/src/fs/write-file.ts#L214)、[tools/common/src/mech/materialize-resource.ts:197](../../../tools/common/src/mech/materialize-resource.ts#L197) 和 [tools/cloud-sandbox/src/handler.ts:142–152](../../../tools/cloud-sandbox/src/handler.ts#L142-L152) 使用原始路径，[tools/common/src/exec/run-shell.ts:819](../../../tools/common/src/exec/run-shell.ts#L819) 另做规范化。[cases/meeting-actions/src/approval.ts:95–100](../../../cases/meeting-actions/src/approval.ts#L95-L100) 在筛选时才去掉前缀，版本相同会影响最新计划的选择，后续文件哈希检查可能拒绝新申请。

建议分开三个概念。数据库主键独立生成，文件逻辑键在入口按同一 workspace 相对路径规范化，展示名保留原意。保留跨 Run 归属、角色变化和资源来源。回归同名不同角色、同目标不同写法、同内容不同名字与超过 40 字的共同前缀。

### A08–A10 · 结算、预算和存储的其他分歧

| 编号 | 证据与影响 | 修正后应成立 |
|---|---|---|
| A08 · P2 实测 | [verification/settle-outcome.ts:82–110](../../../packages/harness-runtime/src/verification/settle-outcome.ts#L82-L110)、[verification/settle-outcome.ts:146–157](../../../packages/harness-runtime/src/verification/settle-outcome.ts#L146-L157)。合成事实中，人工拒绝加中间产物损坏仍得 USER_REJECTED。人工拒绝加 UNKNOWN 时缺口只剩 UNKNOWN。 | 一次汇总拒批、产物检查、恢复和声明缺口，再算总状态。只有所有未完成原因均为人工拒绝时才这样归因。 |
| A09 · P2 实测 | [context/compile.ts:242–256](../../../packages/harness-runtime/src/context/compile.ts#L242-L256) 按计数返回值判硬限，[loop/run-loop.ts:599–604](../../../packages/harness-runtime/src/loop/run-loop.ts#L599-L604) 展示另一种估算。假计数 5,000、预留 5、硬限 1,000，事件却是已用 845/1,000 且 CONTEXT_EXHAUSTED。 | 事件同时标实际判定值、预留和估计来源。另在 EXACT 漂移夹具中，[loop/run-loop.ts:843–924](../../../packages/harness-runtime/src/loop/run-loop.ts#L843-L924) 提前返回，已见的 10/7 token 和一次模型调用未计入 inspect。应先记真实用量再按策略退出。该组合只在夹具验证。 |
| A10 · P2 实测 | [store/run-repository.ts:45–74](../../../packages/store-sqlite/src/run-repository.ts#L45-L74) 写入使用替换语义。强制复用同一 spec ID，任务 one、two 连续创建，列表还是 one，按 ID 读快照已是 two。日常随机 ID 下不易触发。 | 创建使用只插入语义，重复 ID 明确拒绝，原任务和快照同时不变。无需为偶发冲突维护第二套修复流程。 |

<a id="tools"></a>
## 三、工具与两仓接口

### 3.1 两仓共同维护的事实

Atlas 使用 FC 的短租约代码池。FC 的常驻 Agent 和自己的网页是另外一条执行链。不能用一边的假对象测试推定另一边一定满足约定。以下两边分别用进程内 HTTP 替身和 FastAPI ASGI + FakeProvider 验证，没有启动真实网关。

| 编号 | 实际执行与证据 | 建议契约与回归 |
|---|---|---|
| X01 · P1 实测 | [tools/cloud-sandbox/src/client.ts:171–182](../../../tools/cloud-sandbox/src/client.ts#L171-L182) 对所有路径按 HTTP 状态归类。已借到沙箱并发出命令后，注入 504，得到 `NOT_STARTED / TOOL_CLOUD_NO_SANDBOX / SAME_INPUT_BACKOFF`。[tools/cloud-sandbox/src/handler.ts:366–401](../../../tools/cloud-sandbox/src/handler.ts#L366-L401) 让该分类优先于命令阶段的 UNKNOWN。 | 只在借用阶段使用“未借到”。命令投递后的超时或无执行证据的错误保留 UNKNOWN、禁止自动重发。FC [api/app.py:38–56](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/api/app.py#L38-L56) 所列错误各有不同来源。现有 FC 命令超时是 200 加 TimeoutError，不主张它通常返回 504。[cli/verify/cloud.ts:282–299](../../../apps/cli/src/verify/cloud.ts#L282-L299) 的命令 429 断言目前在保护错误假设。 |
| X02 · P1 实测 | [action/settle-batch.ts:514–550](../../../packages/harness-runtime/src/action/settle-batch.ts#L514-L550) 提供合并后的 signal，[tools/cloud-sandbox/src/handler.ts:76–140](../../../tools/cloud-sandbox/src/handler.ts#L76-L140) 不读取，[tools/cloud-sandbox/src/client.ts:162–167](../../../tools/cloud-sandbox/src/client.ts#L162-L167) 只设自有超时。借用完成前触发取消，仍观察到 acquire → command → release，结果 APPLIED。[tools/common/src/exec/run-shell.ts:402–429](../../../tools/common/src/exec/run-shell.ts#L402-L429)、[tools/common/src/exec/run-shell.ts:511–522](../../../tools/common/src/exec/run-shell.ts#L511-L522) 在启动后注册监听，传入已取消信号时替身 spawn 仍被调用一次。 | 每个新副作用投递前检查信号，HTTP 同时受调用取消及单步超时控制。已投递后不能推断未执行。归还用独立短时限。回归借用中、上传后、命令已发、写回前取消，连同 [tools/computer/src/handler.ts:594–616](../../../tools/computer/src/handler.ts#L594-L616) 已有的桌面投递前检查作对照。 |
| X03 · P1 实测 | [core/allocator.py:350–361](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/allocator.py#L350-L361)、[core/allocator.py:389–396](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/allocator.py#L389-L396) 的部分异常文本带租约 ID，[api/app.py:129–135](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/api/app.py#L129-L135) 返回原样 detail。对已释放的假租约执行命令，得 409，响应含其标识。再给 Atlas 形状相同的假错误，合成标识进入 `safeMessage`。普通替身工具返回的合成 Bearer 标记经过清洗，改成抛异常时却出现在 transcript 和下一轮模型请求。 | [action/settle-batch.ts:653–664](../../../packages/harness-runtime/src/action/settle-batch.ts#L653-L664)、[action/settle-batch.ts:1006–1026](../../../packages/harness-runtime/src/action/settle-batch.ts#L1006-L1026)、[action/settle-batch.ts:1740–1746](../../../packages/harness-runtime/src/action/settle-batch.ts#L1740-L1746) 对异常和正常输出的处理不一致。FC 面向调用者的错误只给稳定错误码和安全摘要，Atlas 对外部异常统一做字段筛选和脱敏。用合成标记检查 output、error、事件、记录及下一次请求。没有观察或推断真实凭证已泄露。 |
| X04 · P1 实测 | [tools/cloud-sandbox/src/handler.ts:161–211](../../../tools/cloud-sandbox/src/handler.ts#L161-L211) 在 finally 之前构造“已归还并销毁”，归还异常被吞掉。模拟 DELETE 失败，仍然返回该句。另一侧 [core/lifecycle.py:103–119](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/lifecycle.py#L103-L119)、[core/lifecycle.py:139–168](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/lifecycle.py#L139-L168) 注入 kill 失败，真实 API 返回 200/RELEASED，库中仍有一条 DESTROYING，假实例存在。 | 分别报告命令结果、租约是否结束、实例是否确认消失。缺少销毁回执时最多报“已归还，销毁待确认”。归还请求丢失要留诊断。保留 FC 后台重试，避免因清理问题重跑命令。超时消息和 [tools/cloud-sandbox/src/verifier.ts:66–76](../../../tools/cloud-sandbox/src/verifier.ts#L66-L76) 同步修正。 |
| X05 · P1 实测 | [core/allocator.py:357–379](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/allocator.py#L357-L379) 先改平台超时再写库，[store/repository.py:382–401](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/repository.py#L382-L401) 只校验 ACTIVE 和未过期。让 700 秒续租在平台生效后停住，完成 100 秒续租，再让前者写库。数据库剩约 700 秒，假平台仅剩 160 秒，含 60 秒余量。 | 明确续租能否缩短。按 lease 取得跨副本续租所有权，或用提交版本和最终平台校正保证二者收敛。只在 DB 上取最大值仍可能留下短平台时限。测两种响应顺序、过期同时续租和归还竞争。 |
| X06 · P2 实测 | [core/allocator.py:169–190](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/allocator.py#L169-L190) 在下发网络前检查断开，此后未确认交付时仍有效。请求 1 秒租期，在读取网络回显处延迟约 1.1 秒，得到 200 ACTIVE，但时间已经过期。[tools/cloud-sandbox/src/client.ts:99–107](../../../tools/cloud-sandbox/src/client.ts#L99-L107) 解析了过期时间，执行端不使用。 | 完成网络核对后复核租约及断开状态，过期就结束，不交付。Atlas 可校验必填字段和可用时间。区分“等待截止前已认领，稍晚交付”的既定行为与“租约已经失效”。 |
| X07 · P2 实测 | [store/repository.py:363–366](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/repository.py#L363-L366) 的 `get_lease` 按 ID 读取，列表却按池过滤。相同临时 SQLite 中用另一池的 Store 能读到该行。[core/allocator.py:350–355](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/allocator.py#L350-L355) 另有调用方检查。 | 若同库允许多个代码池，读写条件都应带当前 pool。若只支持一个，启动时显式约束。当前结果只证明仓储层行为，没有证明任意调用方可读别人的租约。 |
| X08 · P2 静态 | [tools/cloud-sandbox/src/handler.ts:130–159](../../../tools/cloud-sandbox/src/handler.ts#L130-L159) 下载失败记在 note，[tools/cloud-sandbox/src/handler.ts:181–188](../../../tools/cloud-sandbox/src/handler.ts#L181-L188) 只用命令超时决定 ok。已声明的产物未取回、超限和普通可选输出缺失共用一条路径。[tools/cloud-sandbox/src/verifier.ts:112–134](../../../tools/cloud-sandbox/src/verifier.ts#L112-L134) 只要一个指纹变化即判 applied。 | 区分命令已执行、部分文件已落地和要求交付的文件已核验。模拟声明两份输出，只写入第一份后中断，第二份需出现在缺口里。非零退出码仍允许模型判断，不把它一律当系统故障。 |

**接口最小回归集。** 用 FC 的 ASGI 测试客户端产出无敏感字段的固定响应样本，喂给真实 `PoolClient`。至少配对借用排队超时和命令响应丢失、命令超时保留部分输出、无效租约、释放成功但销毁待重试。两仓保留各自的快速替身，补一条核对样本的离线测试即可。无需新建共享 SDK。

### 3.2 其他工具

**T01 · P1 · 批准“无截止时间”仍可能验收带日期的待办〔实测〕。** [cases/meeting-actions/src/approval.ts:115–117](../../../cases/meeting-actions/src/approval.ts#L115-L117) 明确区分“无”和具体日期，[tools/dws/src/index.ts:157–173](../../../tools/dws/src/index.ts#L157-L173) 仅在传入 due 时比较时间。进程替身模拟完整空清单、创建成功、同 ID 同标题，但回读返回非零截止时间。普通执行返回 `verified=true, due_at=null`，恢复观察也返回 `applied=true`。见 [tools/dws/src/index.ts:250–262](../../../tools/dws/src/index.ts#L250-L262)、[tools/dws/src/index.ts:301–316](../../../tools/dws/src/index.ts#L301-L316)。按已有清单语义统一处理 null、缺省、0 和具体时刻。若远端出现未获批准的日期，应保留回执、提示人工核实，禁止自动再建。未调用真实钉钉。

**T02 · P2 · MCP 字段在通过 required 后被丢掉〔实测〕。** 给 [tool-runtime/index.ts:78–93](../../../packages/harness-runtime/src/tool-runtime/index.ts#L78-L93) 的正常化函数传入 `opt_a` 和 `opt_b`，schema 通过 `patternProperties` 声明两者，要求 `opt_a`，关闭 additionalProperties。结果是 `ok=true` 和空对象。[tool-runtime/index.ts:121](../../../packages/harness-runtime/src/tool-runtime/index.ts#L121) 仅按 properties 保留字段，[tools/mcp/src/handler.ts:49](../../../tools/mcp/src/handler.ts#L49) 转发已被改变的参数。建议把白名单裁剪限定在可完整描述的扁平 schema。对动态 schema 原样交给声明端检查，或者显式拒绝无法处理的组合。[cli/verify/mcp.ts:416–461](../../../apps/cli/src/verify/mcp.ts#L416-L461) 增加所需字段、展示参数和实际投递三方一致的断言。

**T03 · P2 · 大文件的限制发生得太晚〔静态〕。** [tools/cloud-sandbox/src/handler.ts:261–287](../../../tools/cloud-sandbox/src/handler.ts#L261-L287) 对输入先读完整文件再判 48 MiB，且将多个输入全部保存在内存中。[tools/cloud-sandbox/src/client.ts:119–122](../../../tools/cloud-sandbox/src/client.ts#L119-L122) 下载走 arrayBuffer，256 MiB 只限制登记，写回发生在检查之前。FC [api/routes.py:115–118](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/api/routes.py#L115-L118) 也整份读取，README 已说明。建议先查元数据，再对实际读取设置上限，并限制一批输入的总量。若保留超大输出，明确“允许落盘但不登记”的语义，不需要引入对象存储。

**T04 · P2 · 资源类型与内容核验不一致〔实测〕。** [store/resource-store.ts:55–72](../../../packages/store-sqlite/src/resource-store.ts#L55-L72)、[types/resource.ts:130–139](../../../packages/harness-runtime/src/types/resource.ts#L130-L139) 对合成的 24 字节不完整 PNG 头、零宽高和声明 JPEG 的组合仍允许入库。无法由此保证能解码。建议同一处校验签名、类型一致及正尺寸，区分元数据提取与完整解码。保留假桌面驱动和 Swift 助手的边界。本次没有截取桌面或投递真实输入。

<a id="apps"></a>
## 四、Atlas 应用与工作台

### W01 · P1 · 工作区创建与激活对目录身份的判断不一致〔实测〕

[service/workspace-registry.ts:163–191](../../../apps/workagent-service/src/workspace-registry.ts#L163-L191) 先比较展开后的输入字符串，之后才算真实目录。[service/workspace-hosts.ts:209–220](../../../apps/workagent-service/src/workspace-hosts.ts#L209-L220) 使用真实目录组装。内存文件系统中，直接选择模拟主目录被拒，选择其别名却登记成功，真实根仍为同一主目录。实验没有在真实主目录操作文件。

建议只按规范化后的实际根决定是否允许、生成 ID 并持久化。激活已有记录时也复核根没有改变，保留正常项目别名去重。[cli/verify/ui.ts:2515](../../../apps/cli/src/verify/ui.ts#L2515) 的字面路径用例之外，增加模拟主目录、根目录别名和合法别名三组对照。

### W02 · P1 · “本次 Run 不再问”生效后，界面仍可显示逐次确认〔静态〕

[ui/RunActions.tsx:119–122](../../../apps/workagent-ui/src/RunActions.tsx#L119-L122) 允许临时提升。[service/human-channels.ts:180–203](../../../apps/workagent-service/src/human-channels.ts#L180-L203) 对普通动作优先读取逐 Run 提升，再看 CONFIRM。[service/run-host.ts:421–447](../../../apps/workagent-service/src/run-host.ts#L421-L447)、[apps/web-api.ts:393–413](../../../apps/web-api.ts#L393-L413) 的服务信息只按全局审批和沙箱生成。[ui/Composer.tsx:152–158](../../../apps/workagent-ui/src/Composer.tsx#L152-L158) 与 [apps/workagent-ui/public/app.js:245–253](../../../apps/workagent-ui/public/app.js#L245-L253) 由此无法展示真实生效的组合。执行权限已放开时，使用者尤其容易低估下一步操作范围。

现有 [service/run-host.ts:360](../../../apps/workagent-service/src/run-host.ts#L360) 切回 CONFIRM 确实清除提升，预算暂停也有撤销逻辑。问题在提升生效期间的显示和撤销可发现性。建议在正在执行的 Run 上展示实际审批方式、来源及撤销按钮，两个视图读同一字段。回归提升、另一标签页查看、显式撤销、预算暂停及 DWS 仍逐笔问人。

### W03 · P1 · 切换项目失败时，旧工作区可能已不可用〔静态与局部实测〕

[service/workspace-hosts.ts:163–174](../../../apps/workagent-service/src/workspace-hosts.ts#L163-L174) 先关闭旧宿主、写入激活状态，再创建新宿主。若目标 [service/conversations.ts:38–40](../../../apps/workagent-service/src/conversations.ts#L38-L40) 解析会话信息失败，切换已部分生效。另一条独立实测中，两个注册表实例都读入原项目，分别新增 B、C，最终只剩原项目和 C。[service/workspace-registry.ts:277–288](../../../apps/workagent-service/src/workspace-registry.ts#L277-L288) 合并最新偏好，项目列表仍用旧副本整份写回。此项需要两个写入实例，单一服务下的普通双标签不等同于该实验。

建议先校验并准备目标，成功时一次提交 active 和新宿主，失败时旧项目仍可访问。启动路径 [service/main.ts:59–63](../../../apps/workagent-service/src/main.ts#L59-L63)、[service/workspace-registry.ts:301–310](../../../apps/workagent-service/src/workspace-registry.ts#L301-L310)、[service/server.ts:105–119](../../../apps/workagent-service/src/server.ts#L105-L119)、[service/workspace-hosts.ts:74–91](../../../apps/workagent-service/src/workspace-hosts.ts#L74-L91) 在模拟启动中共写四次注册表，可收为一次。多实例若保留，按最新版本合并单项变更或显式报冲突。回归损坏目标、两次并发新增和重启后的 active 一致性。

### W04–W08 · 收紧本地协议并简化展示

| 编号 | 证据 | 建议与回归 |
|---|---|---|
| W04 · P2 静态 | [service/server.ts:235–253](../../../apps/workagent-service/src/server.ts#L235-L253) 的项目、审批预期值和预算版本部分可省，[service/server.ts:468–548](../../../apps/workagent-service/src/server.ts#L468-L548) 仍支持旧 `POST /api/runs.approvalMode` 修改全局档位。内置两端用独立切换接口，旧调用留在 [cli/verify/ui.ts:509–512](../../../apps/cli/src/verify/ui.ts#L509-L512) 等测试。 | 删除旧字段及相应分支，直接拒绝过时载荷。按操作明确要求项目、审批、预算版本，统一请求构造。新建任务不得顺手改全局偏好，过时请求返回冲突。 |
| W05 · P2 静态 | [service/server.ts:820–839](../../../apps/workagent-service/src/server.ts#L820-L839) 把坏 JSON、非对象转为空对象，数组也通过对象判断。[service/server.ts:368–369](../../../apps/workagent-service/src/server.ts#L368-L369) 对部分操作允许缺预期值，已获授权且目标状态允许时，损坏的请求仍可能触发操作。 | 分开合法空请求和解析失败，坏请求返回 400，不推进状态。覆盖取消、恢复、应答和偏好更新。 |
| W06 · P2 实测 | [service/projection.ts:72–85](../../../apps/workagent-service/src/projection.ts#L72-L85)、[service/projection.ts:167–174](../../../apps/workagent-service/src/projection.ts#L167-L174) 按文本后缀倒推插话。用任务、运行时提示、用户插话“。”三条记录，无事件投影为 TASK/SYSTEM/SYSTEM，有事件时又成 TASK/INTERJECTION/INTERJECTION。 | 依 [loop/run-loop.ts:385–408](../../../packages/harness-runtime/src/loop/run-loop.ts#L385-L408) 已有 origin 判消息来源。第一条 USER 为任务，后续 USER 为插话。客户端确认送达采用关联 ID，替换 [ui/Composer.tsx:68–72](../../../apps/workagent-ui/src/Composer.tsx#L68-L72) 的后缀猜测。重复相同文本和丢失 trace 不应改身份。 |
| W07 · P2 静态 | [service/run-host.ts:851–876](../../../apps/workagent-service/src/run-host.ts#L851-L876) 同步读完整产物再转 UTF-8 截字符串，截断标志却按字节。20 万个普通汉字占约 60 万字节，可能全量显示且标为已截断。 | 复用 [service/run-host.ts:883–899](../../../apps/workagent-service/src/run-host.ts#L883-L899) 的流式读取方式，计算全量哈希，只收固定字节前缀，正确处理跨块字符。验证中文、二进制、大文件及审批响应延迟。 |
| W08 · P2 实测 | [loop/run-loop.ts:343–354](../../../packages/harness-runtime/src/loop/run-loop.ts#L343-L354) 在预算暂停时发检查点和申请事件。将相应四个合成事件交给真实 [cli/trace/langfuse.ts:52–65](../../../apps/cli/src/trace/langfuse.ts#L52-L65)、[cli/trace/langfuse.ts:94–104](../../../apps/cli/src/trace/langfuse.ts#L94-L104)，根结果为 INCOMPLETE。 | 单独记录 BUDGET_REQUIRED。只有异常缺尾才保留 INCOMPLETE。用离线导出快照对照暂停、续跑成功及无尾事件，不需要启动 Langfuse。 |

**进一步减负。** [service/run-host.ts:195–236](../../../apps/workagent-service/src/run-host.ts#L195-L236)、[service/run-host.ts:1325–1339](../../../apps/workagent-service/src/run-host.ts#L1325-L1339)、[service/run-host.ts:1396–1417](../../../apps/workagent-service/src/run-host.ts#L1396-L1417) 有单 Run 事件上限，但长期驻留项目的多个 Run 和规格缓存仍可累积。建议以 SQLite 和 trace 为历史来源，只给近期记录保留有界回退缓存。先做连续读取大量已结束任务的内存曲线，再决定容量。这是静态观察，未测得实际内存泄漏。

<a id="resident"></a>
## 五、FC 常驻任务、存储和操作台

### F01 · P1 · 第二轮尚未投递，接管后却把第一轮答案记为成功〔实测，四引擎替身〕

这是 FC 最值得优先修的一项。旧评审 AG-L6 讨论过投递窗口。本次扩大到已有历史的续聊，证据显示会形成内容可信、轮次错误的成功记录。

1. 用同一会话跑完 first，得到第一轮结果。创建第二条内容为 second 的任务。
2. 在 [agent/runner.py:170–194](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L170-L194) 进入 `prompt_async`、实际发送之前停止原执行者。此时有 session ID，尚无本轮受理证据。
3. 将时间推进到接管期限后，由第二个服务执行 [agent/maintainer.py:122–144](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L122-L144)。接管者找到会话，按恢复路径跟随。
4. [agent/runner.py:342–360](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L342-L360) 允许恢复场景在会话空闲时结束，随后从会话历史提取最后结果。对 opencode、opencode2、pi、pi1 分别重复，数据库均出现 `prompt=second`、`SUCCEEDED`、`echo: first`。

建议将“已经创建会话”和“本轮操作已获受理”分开持久化。优先使用引擎返回的本轮 ID、消息身份或可核对的前后边界，复用 [agent/service.py:1190–1222](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1190-L1222) 已有的快照归属判断。[agent/engines/opencode_v2.py:46–53](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/opencode_v2.py#L46-L53) 未保留受理返回值，可参考 [scripts/verify_agent_research_template.py:77–106](../../../../../run_proj/sxw_fc-sandbox/scripts/verify_agent_research_template.py#L77-L106) 的模板验证。无法证明归属时明确标未知或失败，不盲目重发。回归覆盖发送前、已受理未落库、已落库未收尾、相同文字连续两轮和正常接管。

### F02–F05 · 生命周期中的错误销毁与准入〔均已本地复现〕

| 编号 | 确定性的操作顺序与结果 | 根因和最小修复 |
|---|---|---|
| F02 · P1 实测 | 恢复已暂停实例，在首次 health 请求中触发清理。原始 `_wait_healthy` 路径中，启动时限设 60 秒，约 30 秒、60 次检查后仍是已关闭的客户端，恢复失败，库中实例行消失。 | [agent/maintainer.py:30–34](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L30-L34)、[agent/maintainer.py:317–324](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L317-L324) 用过渡状态元组的前两项表示“仍需客户端”，漏 RESUMING。[agent/service.py:579–607](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L579-L607) 重试同一对象。改成显式状态或正在使用的客户端集合。回归恢复途中、启动途中、实例已销毁三组。 |
| F03 · P1 实测 | 先保存 ACTIVE 快照，健康失败数为 2。随后成功暂停，再用旧快照跑第三次失败。最终已经 PAUSED 的行被删除。 | [agent/maintainer.py:214–235](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L214-L235) 忽略失败计数更新的 CAS 结果，随后拿新行销毁。按原状态及版本更新，未拿到所有权立即停止。销毁和标记任务失败必须以同一有效决定为前提。 |
| F04 · P1 实测 | 维护先取身份列表，另一请求切换至 pi 并创建新的 ACTIVE 实例，再让维护读取实例。新实例因旧身份被判为引擎不符，等后台结束后池为空。 | [agent/maintainer.py:91–95](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L91-L95)、[agent/maintainer.py:148–170](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L148-L170) 来自不同时刻的两份查询。按现存实例取最新身份，销毁时确认身份与实例版本。对刚创建的身份也要测，不能把未读到的身份直接当已删除。 |
| F05 · P1 实测 | 原请求已选中 opencode，在 `create_task` 前停住。另一请求换为 pi，旧实例变 RETIRING。恢复原请求，仍在旧实例开始新任务并成功。 | [store/agent_repo.py:18–22](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/agent_repo.py#L18-L22)、[store/agent_repo.py:296–306](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/agent_repo.py#L296-L306) 把可跟随的状态用于新准入。建任务事务只允许 ACTIVE，已开始的任务可以跟随 RETIRING。新请求重选或明确返回冲突。 |

**F06 · P1 · 关闭 AgenticFS 时可以把两套池配成同名〔实测，非默认配置〕。** [agenticfs.py:52–56](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agenticfs.py#L52-L56) 在未配置挂载时提前返回，[agent/service.py:115–155](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L115-L155) 没有独立保证两池名不同。用临时共享库给两套服务配置相同池名，暂停常驻实例，再调用代码池 `drain()`，返回 destroyed=1，常驻行消失。[store/repository.py:206–213](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/repository.py#L206-L213) 按名称和状态查询，两边都有 PAUSED。将分池校验提到所有启用常驻服务的启动检查中。默认配置分离，保持原行为。

### 5.1 定时任务、会话状态与界面

| 编号 | 现象与证据 | 建议与复验 |
|---|---|---|
| F07 · P1 实测 | [agent/service.py:1315–1329](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1315-L1329)、[store/agent_repo.py:533–538](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/agent_repo.py#L533-L538)。改名请求先读到 enabled=1，另一请求将任务停用并清空 next_run_at。改名再提交，最终 enabled=1 但下次时间为空，快进 365 天也不会触发。 | 参照 [store/agent_repo.py:103–129](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/agent_repo.py#L103-L129)，在同一事务读当前值并合并 PATCH，按需重算下一次。两种提交顺序都要验证。 |
| F08 · P2 实测 | [agent/service.py:1350–1357](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1350-L1357) 在建任务前判断 overlap。对同一排程的两次手动触发，在 `sandbox_for` 处同步放行，skip 模式出现两个 RUNNING。 | 把按 schedule_id 查重放到 [store/agent_repo.py:296–339](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/agent_repo.py#L296-L339) 的准入事务。保留 allow 对照。此为历史 AG-L9 已知限制，未证明同一个自动时点会被重复领取。 |
| F09 · P2 实测与静态 | [api/schemas.py:156–175](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/api/schemas.py#L156-L175) 创建与 PATCH 长度约束不同。PATCH 传错为 `enable` 得到空对象，200,001 字符的 prompt 也通过 schema。[api/agent_routes.py:238–260](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/api/agent_routes.py#L238-L260) 先序列化，服务 [agent/service.py:1252–1255](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1252-L1255) 再查未知字段已经太迟。 | 共享字段约束，边界拒绝未知字段，保留业务组合验证。另检查 [agent/service.py:1341–1365](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1341-L1365) 自动调度遇到挂载变更引发 SandboxBusy 时是否记 schedule_failed。后者为静态发现。 |
| F10 · P2 实测 | [agent/service.py:392–398](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L392-L398)、[agent/service.py:473–476](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L473-L476)、[agent/service.py:607](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L607)、[agent/service.py:974–976](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L974-L976)。执行首轮、休眠、带 session ID 续聊成功，随后再启动，启动前已经 ACTIVE 却返回 resumed=true。 | 删除跨请求的 `_just_resumed` 标记，本次调用返回本次恢复事实。去掉没有被消费的额外恢复事件查询，保留历史事件本身。 |
| F11 · P1 模拟 DOM | [web/index.html:237–258](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/web/index.html#L237-L258)、[web/index.html:451–490](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/web/index.html#L451-L490) 休眠后按“启动沙箱”，原会话 ID 清空。当前引擎 pi1，界面取全局默认 opencode，启动时又提交该值。[web/index.html:344–362](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/web/index.html#L344-L362)、[web/index.html:422–433](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/web/index.html#L422-L433) 切换 user_id 后旧文件面板仍可对新用户提交旧路径。 | 区分显式换引擎和启动。按当前身份初始化，恢复同一实例保留会话。身份变化先清旧文件面板与异步响应，再允许传输。用两个假身份和不同目录复验，不上传真实文件。 |
| F12 · P2 模拟 DOM | [web/index.html:525–552](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/web/index.html#L525-L552)、[web/index.html:579–612](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/web/index.html#L579-L612)。流读取抛错时跟随请求次数为 0。正常 EOF 后跟流只返回带最终文本的 done，界面只显示状态，没显示最终答案。[agent/service.py:1091–1093](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1091-L1093) 允许只返回 done。 | 对已有 task_id 的读取异常和 EOF 共用跟随路径。显示按 task_id 更新，done.result 作为最终文本校正，处理 [agent/runner.py:89–94](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L89-L94) 的回放，禁止重发原消息。 |
| F13 · P2 静态 | [core/template_cache.py:153–165](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/template_cache.py#L153-L165) 对重复 token 或耗尽页数直接返回已有部分。[core/template_cache.py:115–124](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/template_cache.py#L115-L124) 的创建前检查用这份列表，页面 [web/admin.html:267–290](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/web/admin.html#L267-L290) 也当完整数据展示。 | 按“正常结束”和“分页异常”分别返回。异常时显示不完整并停止依赖缺失的判断。用两页正常、循环 token、上限仍有下一页三组假 SDK 验证。未观察到真实平台重复创建。 |

### 5.2 保留功能，减少重复实现

- **对话订阅**。[api/agent_routes.py:67–76](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/api/agent_routes.py#L67-L76) 和 [agent/service.py:1080–1090](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1080-L1090) 都维护订阅释放，[agent/runner.py:412–425](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/runner.py#L412-L425) 与 [agent/service.py:1405–1413](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L1405-L1413) 都组装终态。让同一个异步迭代器负责订阅与清理，共用终态投影。断线时只结束订阅，后台任务继续。
- **引擎配置**。[agent/engines/opencode_v2.py:175–179](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/opencode_v2.py#L175-L179) 先取父类序列化结果再解析再序列化，[agent/engines/pi.py:191–196](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/pi.py#L191-L196) 与 [agent/engines/pi.py:265–270](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/pi.py#L265-L270) 先添加 directTools 后删除。各引擎在字典阶段选择差异，最终写文件时序列化一次。用四组现有配置快照和禁用 MCP 的反例回归。
- **管理清单**。[core/inventory.py:9–45](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/inventory.py#L9-L45) 手写大量同名字段转发，和 [core/pool.py:75–90](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/pool.py#L75-L90) 重复定义可显示的租约字段。提取一份显式允许展示的字段投影即可。保留账号清单与本地记录对照所需的 missing、orphan 区别，不允许直接透传数据库记录。对账仍需考虑平台可见性延迟。

<a id="evidence"></a>
## 六、验收有效性、注释和文档

### 6.1 会误导决策的验证

**V01 · P1 · 文件大小全部错配仍获满分〔实测〕。** [eval/fixtures/archive-inventory.ts:17–22](../../../eval/fixtures/archive-inventory.ts#L17-L22) 要求按目录列正确文件和字节数、数量及合计、最大文件、交接提示和日志。用原夹具生成六个文件，保留文件路径，将文件大小循环错配。末尾只放空目录标记和相关数字，不标最大文件，不写交接提示，日志只追加一行 `x`。运行原 grader 和聚合逻辑，传空事件列表，实得 **29/29，hardPassed=true**。这是一个针对评分器的反例，不能据此推断过去每一份交付都错。

[eval/graders/archive-inventory.ts:99–145](../../../eval/graders/archive-inventory.ts#L99-L145) 在全文查数字，[eval/graders/archive-inventory.ts:178–180](../../../eval/graders/archive-inventory.ts#L178-L180) 以文件名出现代替“标为最大”，[eval/graders/archive-inventory.ts:194–206](../../../eval/graders/archive-inventory.ts#L194-L206) 只检查追加一行及保留原前缀。建议首先确定“目录—文件—大小”的对应关系。把最大文件、提示、日志内容分开断言，避免用同一个文件名重复得分。保留多种合理排版，缺少可判定结构的结果转人工核验。新增五个只改一项的反例，并保留正确答案作对照。

| 编号 | 漏检点 | 可独立令验证失败的实验 |
|---|---|---|
| V02 · P1 实测 | [cli/verify/boundaries.ts:335–359](../../../apps/cli/src/verify/boundaries.ts#L335-L359) 的 `grepBoundary` 在状态 1 之外也可能取空 stdout 返回空结果，[cli/verify/tools.ts:263–273](../../../apps/cli/src/verify/tools.ts#L263-L273) 将其当干净。指定虚构缺失目录得到错误输出和空命中列表。 | 仅 0、1 表示扫描完成。缺目录、无可执行命令或其余状态应报错。再用真实违规及只有注释两个对照。第 6b 条 [cli/verify/boundaries.ts:110–114](../../../apps/cli/src/verify/boundaries.ts#L110-L114) 对包名只列 micro-cases，当前另有按路径引用的 meeting-actions；后者若将来独立打包，应从工作区清单推导禁止集合。 |
| V03 · P2 静态 | [cli/verify/ui.ts:268–278](../../../apps/cli/src/verify/ui.ts#L268-L278) 超时可以返回 undefined。[cli/verify/ui.ts:2601–2618](../../../apps/cli/src/verify/ui.ts#L2601-L2618) 只等 COMPLETED/FAILED，随后忽略等待结果，只断言 turns=2/2。默认 ASK_USER 下 BUDGET_REQUIRED 才是预期。 | 令状态错误变成 FAILED 或保持运行，即使用量仍为 2/2 也应失败。断言检查点、受限项和已释放前台，超时报出最后状态。 |
| V04 · P1 实测与静态 | [eval/suite/index.ts:353–355](../../../eval/suite/index.ts#L353-L355) 用数值转换后的真假决定是否使用默认值，`-n -1` 循环零次，[eval/suite/index.ts:386–407](../../../eval/suite/index.ts#L386-L407) 的 0 等于 0 导致 passPowK=true，[eval/suite/index.ts:464](../../../eval/suite/index.ts#L464) 本次实跑退出 0，输出 NaN% 和 pass^-1 成立。静态核对还发现显式 live 次数为 0 会选择 5 次，未运行 live。 | 复用 [eval/suite/meeting-main.ts:9–18](../../../eval/suite/meeting-main.ts#L9-L18) 的正安全整数约束。负数、零、小数、缺值与非数值只跑解析测试，不启动付费模型。报告要求实际轮数等于预期且大于零。 |
| V05 · P2 静态 | [scripts/e2e_agent_scenarios.py:110–113](../../../../../run_proj/sxw_fc-sandbox/scripts/e2e_agent_scenarios.py#L110-L113) 只判第二个参数，192、331–332、391–392 行的部分关键字段仅进日志。[scripts/e2e_agent_scenarios.py:435–467](../../../../../run_proj/sxw_fc-sandbox/scripts/e2e_agent_scenarios.py#L435-L467) 遇到未知 only 选择可能零场景退出 0。 | 在发起任何请求前验证场景名。检查实际场景集合与非空判据数，把令牌隐藏与回切引擎等期望纳入布尔值。用本地合成响应反转一个字段，不跑破坏性云场景。 |
| V06 · P2 实测 | [scripts/cleanup_sandboxes.py:35–48](../../../../../run_proj/sxw_fc-sandbox/scripts/cleanup_sandboxes.py#L35-L48) 循环后最后查一次，无条件报失败。替换列表、等待及销毁函数，前五次非空、第六次空，实得“仍有 0 个沙箱未清理”，退出 1。 | 最终退出码由最后一次查询决定。顺便让池名和显式全账号范围二选一，空字符串不得等价于全部。仅用假列表验证，未运行真实清理。 |

### 6.2 需要改正的现行说明

| 位置 | 与当前实现的差异 | 建议写法或处理 |
|---|---|---|
| [README.md:174](../../../README.md#L174)、[cli/compose.ts:420](../../../apps/cli/src/compose.ts#L420)、[cli/compose.ts:540](../../../apps/cli/src/compose.ts#L540) | 默认档写为 EXECUTE 仍逐次问，[cli/compose.ts:626–638](../../../apps/cli/src/compose.ts#L626-L638) 和 [tools/cloud-sandbox/src/resolver.ts:111–150](../../../tools/cloud-sandbox/src/resolver.ts#L111-L150) 对断网无上传或明确受信上传有例外。 | 列明默认档自动批准的云调用条件、下载覆盖及信任开关。审批文字、帮助和手册共用同一张例外表。 |
| [README.md:466–490](../../../README.md#L466-L490) 与 [cli/verify/boundaries.ts:320–326](../../../apps/cli/src/verify/boundaries.ts#L320-L326) | README 写编号 1–15、共 16 条，实际 1–16 加 6b 共 17 条，漏云客户端边界。 | 以可执行规则表为索引，减少人工复制计数。另将首页“生产级”定位改为个人 Harness 研究和办公的可验证目标。 |
| [cli/compose.ts:480–487](../../../apps/cli/src/compose.ts#L480-L487)、[cli/compose.ts:895–897](../../../apps/cli/src/compose.ts#L895-L897) | 仍称两个入口各有参数表，或把云配置说成启动连接。现在已有公共参数解析，CLI 和服务启动读取云配置，实际借用在工具执行期。 | 指向 entry-args 和配置加载处。与启动时连接 MCP 子进程的行为分开描述。 |
| [tools/common/src/exec/run-shell.ts:342–360](../../../tools/common/src/exec/run-shell.ts#L342-L360) | 相邻段落一段称 UNRESTRICTED 可不进沙箱，一段称两档都要 Seatbelt。后一段符合执行代码。 | 只保留实际约束。说明放开的写入和网络范围、仍保留的文件读禁及非 macOS 行为。 |
| [context/compact.ts:9](../../../packages/harness-runtime/src/context/compact.ts#L9)、[context/compact.ts:313–314](../../../packages/harness-runtime/src/context/compact.ts#L313-L314) | 注释称只压尾部、保留早期前缀。实际从最旧可移除协议单元开始，另有摘要和保护项。 | 写成“保留锚点，按最旧可丢单元移除并重算”。不要承诺完整前缀仍匹配缓存。 |
| [store/db.ts:233–234](../../../packages/store-sqlite/src/db.ts#L233-L234)、[packages/testkit/src/crash-harness/index.ts:27](../../../packages/testkit/src/crash-harness/index.ts#L27) | 旧产物版本可读的说法混淆元数据与历史内容，崩溃示例还用旧事件名 ToolAttemptStarted。 | 明确历史登记可查，当前文件预览会核对哈希，无法据此还原旧文件。示例使用实际 AttemptStarted。 |
| [README.md:129](../../../../../run_proj/sxw_fc-sandbox/README.md#L129)、[startup_scripts/start_agent_console.sh:15–20](../../../../../run_proj/sxw_fc-sandbox/startup_scripts/start_agent_console.sh#L15-L20) | 启动脚本把代码池目标设为 0，文档称仍可临时借用。空库下 [core/maintainer.py:289–307](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/core/maintainer.py#L289-L307) 补货循环为零次。本次 0.25 秒等待返回 504，创建调用为 0。 | 说明“目标为零时空池不按请求创建，借用要有现成实例或提高目标”。没必要为一句手册描述新增一套按需调度。 |
| [README.md:147–149](../../../../../run_proj/sxw_fc-sandbox/README.md#L147-L149)、[config.py:116](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/config.py#L116)、[agent/service.py:121–129](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L121-L129) | 最小示例只补 opencode2 和 pi1 模板，默认引擎却为 opencode。用等价占位配置执行配置校验，实得默认引擎未启用。 | 让控制台脚本选择已配的研究引擎为缺省，尊重显式选择。把最小配置作为离线启动前检查。 |
| [README.md:179–187](../../../../../run_proj/sxw_fc-sandbox/README.md#L179-L187)、[sxw_aicoding/2026-09-25-opencode常驻agent-业务接入使用手册.md:237](../../../../../run_proj/sxw_fc-sandbox/sxw_aicoding/2026-09-25-opencode常驻agent-业务接入使用手册.md#L237) 和 [sxw_aicoding/2026-09-25-opencode常驻agent-业务接入使用手册.md:285](../../../../../run_proj/sxw_fc-sandbox/sxw_aicoding/2026-09-25-opencode常驻agent-业务接入使用手册.md#L285) | 停止实例后文件丢失要区分临时目录和已绑定的持久目录，手册两处可销毁状态对 PAUSED 的描述不一致。 | 写清哪些文件跨实例存续、会话是否仍可用，按当前接口列状态。休眠后是否接回原会话另见 F11。 |
| [agent/engines/base.py:3–4](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/base.py#L3-L4)、[agent/maintainer.py:215](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/maintainer.py#L215)、[store/schema.py:47](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/store/schema.py#L47) | 健康说明仍写统一 /global/health，OpenCode 2 走 [agent/engines/opencode_v2.py:30–32](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/opencode_v2.py#L30-L32)。表注释仍列两引擎。 | 描述共同语义并引用引擎实现，避免在通用维护器抄协议路径。 |
| [agent/engines/opencode.py:198–205](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/engines/opencode.py#L198-L205)、[agent/policy.py:260–267](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/policy.py#L260-L267) | 本次渲染同一个已禁用 MCP，OpenCode 两版的沙箱指引仍列为可用，Pi 两版未列。在线改出网设置 [agent/service.py:804–815](../../../../../run_proj/sxw_fc-sandbox/sandbox_pool/agent/service.py#L804-L815) 后，静态说明也可能过期。 | 一份启用集合供配置和环境指引共用。动态值引导读取当前策略文件，空闲不销毁时单独成句。 |

**文档组织建议。** Atlas 的 [CLAUDE.md:17–25](../../../CLAUDE.md#L17-L25) 在“当前状态”下紧接历史 19 条脚本计数，全文 2,319 行。历史记录有日期，不能误判为当前代码还只有 19 条脚本。建议现行导航只保留运行命令、不可破坏的行为和带链接的证据位置。把故障过程、当时的跑分和注入实验放到既有历史目录。FC 同样应把代码池总设计、常驻接入手册和当期启动指引各自的适用范围写到入口。保留历史结论及当时版本，不回写旧实验结果。

<a id="actions"></a>
## 七、建议批次与结构调整

### 7.1 如果只做一次整理

建议先补上能揭示漏检的反例，再分开处理无行为差异的删除和影响可信度的修复。让字段清理、状态修正和界面调整能分别复验。 下表是建议顺序，未进行这些修改。

| 批次 | 范围与删除边界 | 可以观察的通过条件 | 回退方式 |
|---|---|---|---|
| 1. 消除无效判据和纯冗余 | 先补 V01–V06 的反例，D01、D02、D04、D07、D10–D13 分仓独立清理。 | 错误清单不再获满分，零次运行被拒，缺扫描路径报错。合法输入的请求、事件与结果保持一致。 | 验证修改与删除分开提交，失败只撤删除，保留能揭示问题的反例。 |
| 2. 修正成功与恢复依据 | A01–A07、F01，补上恢复所有权与判定证据。统一 STOP 与 ASK_USER 的初始持久化流程。 | 缺完成标记不报成功，同一批不因二次中断改变后项执行数。相同会话连续两条、同文两次均能正确归属。 | 按适配器、Runtime 和 FC 轮次分别提交。涉及持久化变更先用可丢弃的临时库。保留原始研究数据库，避免新旧逻辑轮流改同一库。 |
| 3. 收紧副作用及租约 | X01–X08、T01–T04，先冻结错误和回执样本，再改两边的解释逻辑。 | 取消后无新增投递，未知结果不重试。归还失败可追踪，销毁待重试可见，数据库承诺时长不超过已确认的平台保障。 | 两仓各有独立样本验收。若一侧退回旧实现，另一侧对无法证明的状态继续按未知处理。 |
| 4. 修正实例和排程竞态 | F02–F10，集中原子准入、所有权和销毁权。 | 旧检查不能销毁新行。退役只跟随旧任务，恢复客户端不中途被回收。skip 重叠数为 0，启用状态与下次触发时间一致。 | 各操作分别提交，重复确定性时序测试。失败时撤该操作改动，不触碰云上实例。 |
| 5. 简化应用契约和展示 | W01–W08、F11–F13、D08、D14–D16。清除旧 POST 字段与为它服务的夹具。 | 两视图展示一致，切换失败可继续使用原项目，重复文本不乱归类，断线可接回终态。 | HTTP 类型、调用者和测试作为一组回退。避免再加旧路由分支。 |
| 6. 删除已失去职责的状态 | D03、D05、D06，复核 D09，再精简文档和历史注释。 | 同输入比较模型请求、配对、脱敏、产物归属、事实和终态。剔除随机 ID 和绝对时间后，只允许预期差异。 | 每次只动一类数据结构。意外丢失可观测信息时恢复相应字段，补充真实消费者测试。 |

### 7.2 大文件应沿决策拆分

文件行数用于定位阅读成本。注释行仅粗计以 `//`、`/*`、`*` 等开头的行，含分隔线。行数本身不能证明过度设计。以下建议优先提取能用少量输入、输出独立解释的逻辑，不增加服务进程或通用框架。

| 现有位置 | 建议保留在原位置 | 建议分离或移除 |
|---|---|---|
| Atlas `settle-batch.ts` 1,792 行，约 579 行注释 | 同批调用顺序、配对、一次性停止后项的决定 | 参数与副作用准备，审批闭合，执行后的脱敏与产物登记。先删 D03，避免把无人使用的策略带进新模块。 |
| `facade/index.ts` 1,141 行，`run-loop.ts` 1,320 行 | 运行生命周期与每轮模型调用顺序 | 将恢复前核对、未配对调用处理、预算事实初始化各收为一个可单独验证的函数。恢复和正常执行共用事实追加方法。 |
| `compose.ts` 1,704 行，约 780 行注释 | 唯一装配入口、工具和端口依赖方向 | 端点选择、审批文案、提示词构造各自靠近其测试。删掉改变签名后遗留的解释。工具实现和 MCP 进程留在 tools。 |
| `run-host.ts` 1,505 行，白盒 `public/app.js` 3,542 行 | 前台 Run 的占用、释放和进程期资源 | 历史详情与预览走独立查询，审批有效状态与预算决策共用投影。白盒保留免构建能力，先按时间线、模型审计、预算面板分离纯显示逻辑。 |
| FC `agent/service.py` 1,413 行 | 身份到实例的选择、工作请求编排 | 调度输入与更新、任务结果投影、实例启动和恢复拆开。状态变化资格留在同一个仓储事务，不在每个新模块重算。 |
| `store/repository.py` 701 行，`agent_repo.py` 592 行 | 条件更新、池级锁、共享 SQLite 的读写约束 | 复用明确相同的条件与投影。维持任务、租约、实例的不同生命周期，避免抽成万能状态机。 |
| FC 两份 HTML 共 1,000 行、Pi 桥接 653 行 | 本地页面和桥接进程的独立运行能力 | 界面把当前身份、实例、会话、任务 ID 放在同一份状态中。测试读取真实脚本，模拟请求次序和断线。桥接保持独立，勿给旧引擎添加新版空实现。 |

**注释取舍。** 首选保留“哪项事实负责决定”“为什么操作顺序不能换”“错误时谁负责收尾”。文档引用放在相关入口。曾经怎样失败、何时注入、哪批跑了多少条，放进带日期的证据文档。遇到相邻两段自相矛盾的解释，先用当前调用和可运行反例定口径，再删历史段。这样保留研究价值，也让读者能在一个屏幕内看见关键分支。

<a id="scope"></a>
## 附录 · 范围、命令与证据限制

### 基线与覆盖

| 仓库 | 基线 | 规模与覆盖 |
|---|---|---|
| [sxw_work-agent](../../../README.md) | main · `ce2a5864d838a4dad9485f6267cfed6662fb2c25` | 评审前 541 个跟踪文件，含 102 个 Markdown。按源码扩展名计 249 个文件、80,567 行。剔除独立 spikes 后 219 个、75,206 行，其中验证脚本及替身 47 个、26,521 行，Eval 13 个、1,907 行。 |
| [sxw_fc-sandbox](../../../../../run_proj/sxw_fc-sandbox/README.md) | master · `dcece58dd7adf4a79259c0d3a74b034b1adec9ba` | 评审前 123 个跟踪文件，含 25 个 Markdown。按源码扩展名计 89 个、22,005 行。含 Python、Pi 桥接、两个 HTML、启动和实验脚本。原有未跟踪 `.DS_Store` 保留。 |

统计基于 Git 跟踪清单，源码按 ts、tsx、js、mjs、swift、py、sh、css、html 扩展名统计，含空行和注释，不含依赖、锁文件、实验图像、原始 JSONL 或报告本身。Atlas 的 30 个 Spike 源文件共 5,361 行，按独立证据工程核对目录、入口和引用关系，未重跑供应商探针。

本次以仓库全树为范围，通过跟踪文件清单、TS 符号引用与重导出、Python AST 与名称引用、文本检索、关键链路阅读和反例实验交叉核实。对历史记录按当前实现相关性核对，未逐行审读全部归档、原始请求或截图。全库范围不等于每个分支都已动态覆盖。尤其是结构化类型、动态方法、序列化、测试入口和公共 HTTP 字段，不能按静态引用数批量删除。

| 范围 | 主要检查 | 对应证据 |
|---|---|---|
| Runtime、适配器、SQLite、Testkit | 从模型帧、配对、预算、审批到恢复、终态与审计 | A01–A10、D01–D06 |
| 通用文件、Shell、网络、资源、电脑、MCP、DWS、云工具 | 取消、真实投递和记录、配置、回执、工具声明 | X01–X08、T01–T04、D07。网络和 GUI 以离线验证、静态追踪为主 |
| CLI、HTTP、两套 UI、Case、Eval | 项目身份、预期值、预算、续聊、计划、评分和展示 | W01–W08、V01–V04、D08–D09 |
| FC API、代码池、provider、存储、管理页 | 连接、借还、续期、出网回显、回收、实例清单及模板缓存 | X01–X08、F06、F13。真实 SDK 只作代码核对 |
| FC 常驻服务、引擎、Pi 桥接、AgenticFS、操作台 | 任务归属、健康与接管、排程、挂载前提、生成配置和 UI | F01–F12、D10–D16 |
| 实验、启动与运维资料 | 旧 SDK 消费者、旧引擎对照、假阳性、默认配置、使用手册 | V05–V06、6.2。旧 SDK 仍由 [examples/create_gen2_template.py:27–28](../../../../../run_proj/sxw_fc-sandbox/examples/create_gen2_template.py#L27-L28)、[scripts/probe_volume_cache.py:38–39](../../../../../run_proj/sxw_fc-sandbox/scripts/probe_volume_cache.py#L38-L39) 和 [scripts/setup_volume_role.py:28–29](../../../../../run_proj/sxw_fc-sandbox/scripts/setup_volume_role.py#L28-L29) 引用，优先把实验依赖独立声明 |

### 本次执行结果

| 本地命令或实验 | 本次结果 |
|---|---|
| Atlas `npm run typecheck` | 根项目和工作台均通过。Node v24.19.0。 |
| Atlas `npm run verify:all` | 完整串联退出 0，30 个脚本共 543 条判据。包括 `verify:tools` 的 17 条边界规则、工作台和预算页面 Chromium 158.0.8127.108 验收、千轮长任务和达到上下文硬限的对照。 |
| Atlas `npm run eval:suite -- -n 1` | 脚本化正常样本 29/29，Runtime SUCCESS。和 V01 的错误清单同分，说明现有分数无法排除该反例。 |
| Atlas `npm run eval:suite -- -n -1` | 零次仍退出 0，输出 NaN%，见 V04。 |
| Atlas `npm run eval:meeting -- --scenario all` | 脚本模型和模拟待办，每种一次。normal 得 SUCCESS，denied、lost-second、partial 均为 COMPLETED_WITH_LIMITS。四组均按各自预期通过。 |
| FC `.venv/bin/python -B -m pytest -q -p no:cacheprovider --tb=short` | Python 3.12.10，264 passed，215.44 秒。使用本地假 provider、临时数据库与回环接口。 |
| FC `node --test sandbox_pool/agent/pi_bridge/test/bridge.test.mjs` | 11 通过，0 失败，0 跳过。使用假 Pi。 |
| Atlas 语法补查 | 236 个跟踪 TS/TSX 文件均通过语法解析，含独立 Spike。白盒两个 JS 和假 DWS 脚本通过 Node 语法检查。Spike 渲染 Swift 文件通过解析，AtlasGUIHelper.swift 用项目的 Swift 5、macOS 14 目标执行 swiftc -typecheck 通过，助手 Info.plist 通过 plutil 检查。 |
| FC 语法补查 | 82 个跟踪 Python 文件通过 AST 解析，两个页面的内联脚本通过 Node 语法检查，两个 shell 入口通过 bash -n。虚拟环境中没有可执行的 Ruff，未安装或计入通过项。 |

**执行隔离。** Atlas 构建和验收在同一提交的临时导出副本执行，使用已有依赖副本、合成端点参数和假凭证。第一轮分项因临时导出缺少 AGENTS 和 Spike 证据，工具与端点检查各失败一次。补入同提交的原文件后两项通过，最后又从头运行完整串联命令。临时副本没有 .git，部分脚本打印 Git 诊断，报告来源字段为 unknown。本报告基线直接从原仓库读取。测试用例自身的边界注入和构建文件仅存在于临时环境。

**结果边界。** 没有使用真实云网关、模型、外部 MCP、钉钉账号、真实 Pi、Langfuse 服务或桌面授权。没有创建、停止或清理任何云资源。FC 操作台的特定交互以 Node 模拟 DOM 和 fetch 复现，未宣称真实浏览器端到端通过。并发实验使用受控暂停点，证明存在相应时序，不能据此估计发生频率。专项实验没有作为新测试文件加入仓库，修复时应将反例固化并验证每条新增断言确实能失败。

**变更范围。** 两仓实现、测试、现行说明与配置保持原样。只在 Atlas 的代码评审目录新增本报告，未提交或推送。

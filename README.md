# WorkAgent

用于个人研究和日常办公的 Agent Harness。重点是执行可观察、中断可恢复、交付能核实。

**2027-01-03 · 补交、拒绝恢复与记忆保护。** 已拒绝的调用先保存事实再发通知。补交按文件来源核验，中间文件与最终交付物都受重跑保护。详见[二次复核与修复总结](sxw_aicoding/代码评审/2027-01-02/Atlas长任务优化二次复核与修复变更总结报告.md)。

**2027-01-02 · 交付版本、读取范围与长期记忆。** 局部编辑可继承本次已核实的交付版本。CLI 与 Web 可在启动时限制文件工具的读取范围，按需启用项目约定和跨项目偏好。[文件交付](#文件交付) · [长期记忆](#长期记忆) · [执行与读取范围](#执行与读取范围)

**2026-12-27 · 长任务工作笔记与验收依据。** 可用 `update_notes` 保留跨阶段结论和反证，目标申请引用实际工作回执。支持源文件长行续读、MCP 未知写入按配置暂停核实、输入超窗时有界恢复。[设计与验证](sxw_aicoding/架构设计/Atlas长任务决策与证据.md)

**2026-12-26 · 可以给一次执行设置目标。** 在工作台输入 `/goal 目标和验收条件`，或用 CLI 的 `--goal`。收尾未通过时，Agent 会在同一执行里继续工作。[使用说明](#设置目标) · [调研与设计](sxw_aicoding/架构设计/Atlas目标与收尾检查.md)

**2026-12-23 · 父子任务可从 SQLite 接续，人工核实按检查点处理。** 多模型 CLI、Atlas 工作台和白盒检查器共用消息级恢复、预算、审批、交付验证和进展检查。可用 `agenttool` 异步派生上下文隔离的子 Agent，或用独立的 `checkpoint` 命令回看决策、创建实验分支。可选工具包括 MCP、桌面、Agent Sandbox 云工作区及本机钉钉。Case 02 用会后行动项验证更正、查重、拒批和未知写入，见下方使用说明。

历史实测覆盖百炼、DeepSeek、跨进程恢复、Web 多轮任务、浏览器、真实桌面键盘操作和云沙箱。范围和限制见[10 月集成报告](sxw_aicoding/验收报告/2026-10-16-Atlas集成fcsandbox全量验收报告.md)。下文列出的日常回归使用本地替身。

---

## 快速开始

```bash
npm ci
npm run typecheck

npm run ui        # 构建工作台并启动本地服务，浏览器打开终端打印的链接
npm run dev -- --task "看看根目录里有什么，然后写一份 summary.txt"   # 终端入口
```

### Atlas 工作台

打开终端打印的本地 URL。页面会把 Token 从地址栏移到当前标签页的会话存储。请勿分享启动链接。服务重启后使用新链接。Web 和 CLI 共用同一套工具、执行与恢复机制。

1. 通过左栏「项目」旁的文件夹加号新建项目。只填名称时默认使用 `~/Atlas/项目名`，也可直接填写已有目录的完整路径。项目对应一个本地工作空间。重命名只改显示名，从列表移除会保留文件和历史。
2. 点击「新建任务」，用自然语言描述工作。Enter 发送，Shift + Enter 换行。输入框下的快捷任务可填入办公提示词。预算菜单可以切换执行模式，「＋」菜单提供本次执行预算和已启用的预设。
3. 在同一项目中可以查看其他对话、编辑独立草稿，点击运行提示返回等待处理的任务。整个服务同时推进一个前台执行，结束或停止后才能切换项目。历史按项目保存，草稿保存在当前标签页。
4. 执行中发送的是补充说明。界面在服务端接收前显示「等待下一轮接收」。如果执行先结束，可取回未确认送达的文字。审批、提问、人工接管和外部写入结果核实各自有操作卡。
5. 在对话里阅读结果、展开执行步骤、预览已交付文件。右上角「执行详情」列出预算、全部产物、本次带入的对话信息。点每次回复下的状态可以查看对应的执行。「打开白盒检查器」可直接定位到该 Run，查看完整时间线、逐轮解剖、调用审计、Trace 和恢复记录。
6. 通过任务的「…」菜单改名或归档。⌘K / Ctrl+K 按标题搜索当前项目，结果含归档任务。可用 ⌘N / Ctrl+N 新建任务，浏览器占用时可试 ⌘⇧O / Ctrl+Shift+O 或直接点「新建任务」。
7. 「设置」可切换外观、修改新项目默认目录、启用开发者模式。偏好随工作区注册表保存，重启改变服务端口后仍有效。开发者模式在每次回答下方显示 Run 编号、模型调用和 Token 用量。

只体验界面时可用 `npm run ui:demo`。该入口使用临时项目、本地模型替身和受限工具，预置三条中文任务。输入「整理会议纪要」可体验文件审批与交付，输入「确认偏好」可体验提问和接手。演示默认在临时目录内工作，停止后自动清理该目录。手动添加其他目录仍然能产生真实写入，请使用测试目录。

### 持续对话与执行边界

- 每个普通任务是一条对话。首个 Run 的 ID 也是对话 ID，原有独立 Run 可直接查看。已完成或失败后追问会新建 Run。取消或中断后通过「恢复执行」续跑原 Run，待核实的外部操作需要明确的人工决策。归档后需先取消归档。受限的会后跟进预设保留独立执行边界。
- 每次追问按同一项目和对话选取最近 6 次执行。每次保留首条用户消息、最近 3 条插话（各 512 字符）、末次回复（2,048 字符）和最近 4 条产物引用（各 256 字符）。详情标明截断和省略数量。原始记录仍可浏览。旧工具参数、推理原文、单次授权不会作为历史协议重放。
- 追问同时带入运行状态 `status`、结算 `outcomeKind` 和最多 3 条未完成项（每条 160 字符）。例如 `COMPLETED` 的 Run 仍可能因交付复核失败而得到 `FAILED` 结算。顶层 `omitted` 统计整次执行被省略的数量，每条的 `truncated` 只描述这条摘录自身是否有删节。
- 这些摘录作为低信任参考块和当次任务分开，随 RunSpec 一并冻结，参与预算计算。更换模型前请注意历史内容也会发送到新端点。Trace 记录引用的 Run 编号及截断数量。文件预览按登记编号读取，磁盘内容变化时会提示。
- `GET /api/state` 返回活动项目的 `conversations`，`runs` 仍是最近 50 次及当前执行。`POST /api/runs` 可带 `conversationId` 在当前项目中追问，返回 `runId`、`conversationId`。`PATCH /api/conversations/:id` 可改 `title` 或 `archived`，改名和归档写入项目的 `.workagent/conversations.json`。
- 从 `GET /api/state` 读取项目、审批和预算快照。提交新任务必须带 `activeWorkspaceId`、`expectedApprovalMode`、`expectedBudgetVersion`。单独调用 `POST /api/approval-mode` 修改档位。提交任务不再接受旧字段 `approvalMode`。
- 恢复、预算决策、切换审批方式和应答都要带项目 ID 及预期审批方式，应答另带对应 `runId`。插话与取消要求项目 ID，保存偏好必须带预算版本。损坏的请求拒绝执行，目标已变化时刷新确认。插话回执按 ID 匹配，同一句可以多次发送。
- 两个视图显示全局档位和当前 Run 的临时自动批准状态，可撤销。更换项目回到服务启动时的档位。执行权限只能在启动时设置。
- 工作区按真实目录登记，拒绝根目录、用户主目录和指向它们的别名。切换前先校验目标。注册表通过同目录的 `.mutex` 文件取得 SQLite 写锁，竞争时最多等待 500 毫秒。确认该专用锁文件损坏时，先保留为 `.mutex.invalid-<编号>` 再重建。文件可长期保留，进程退出自动释放锁，运行时请勿手动删除。
- 继续执行沿用冻结的提示和工具顺序。工具增删、声明变化、执行权限或端点身份不符时明确拒绝。只想结束暂停的任务时，可在原工作区和原沙箱档位下选择预算 `STOP` 或核实 `ABORT`，无需恢复旧模型和工具。当前 RunSpec 必须含预算策略，旧快照缺少策略或核实编号时不自动迁移。

#### SSE 暂停通知

订阅 `GET /api/runs/:id/events` 时，普通事件按 `sequence` 续传。监听 `LoopTerminated` 可获知最终结算。执行段暂停并释放后，服务通过单独的命名事件 `RunPaused` 通知订阅方，数据为 `{runId, status, checkpointId?}`。`BUDGET_REQUIRED` 与 `RECOVERY_REQUIRED` 带当前检查点，普通 `PAUSED` 可没有编号。该通知不占用事件游标，重连时只查询当前暂停状态，连接可继续用于下一段。

`BudgetHardLimitReached` 也可能直接结束任务。接入方应在连接、重连及收到暂停通知时回读 Run 详情，核对 `status`、`liveInThisProcess` 与当前检查点，避免重复提交旧决定。

### 长期记忆

默认关闭。工作笔记只服务单次执行，Web 的近期摘录只服务当前对话。需要跨对话共用约定时，在 CLI 或 Web 显式指定记忆来源。以下两条命令分别演示只读加载和允许申请写回。

```bash
npm run ui -- --project-memory --memory-file .workagent-state/user-memory.md
npm run dev -- --project-memory --memory-write --task "请记住本项目金额统一写 CNY"
```

| 参数 | 范围 |
|---|---|
| `--project-memory` | 当前工作区的 `.atlas/MEMORY.md`，最多 6,000 个 UTF-16 代码单元。Web 切换项目后读取新项目自己的文件 |
| `--memory-file <文件.md>` | 共用的用户偏好，最多 4,000 个 UTF-16 代码单元。相对路径从启动目录解析，Web 切换项目后沿用同一份 |
| `--memory-write` | 为已启用的来源增加 `update_memory`。默认只读，启用后每笔仍由人确认，AUTO 和本 Run 免问也不跳过 |

新 Run 读取有效 UTF-8 单链接普通文件，文件不存在时不注入正文。两层记忆分别作为低信任参考参与上下文计数，不提供审批、访问权限或验收依据。子任务、受限会后跟进和历史实验分支默认不带入这两层记忆。工作台与白盒显示来源、大小和 SHA-256。恢复必须沿用相同的记忆来源和写入选项，换段和恢复只使用冻结快照，新 Run 才读取新版本。

`update_memory` 只接受范围、完整正文、理由和旧版摘要 `base_hash`，没有路径参数。首次创建或已清空时可以省略旧版摘要，清空用空串。空文件不注入新请求。内容未变化时，核对基线后返回 `UNCHANGED`，不弹窗、不落盘，不充当工作回执或重置失败计数。批准卡逐行展示旧内容和新内容。审批期间版本已变会拒绝覆盖。写入使用同目录临时文件、原子替换和独立回读，异常中断后先观察目标，无法确认时需要人工核实。可以直接编辑 Markdown 文件，建议先停止并发编辑。通用文件工具、本地 Shell 及云输出会保护当前启用的记忆文件、专用锁和目录节点。工作区中的普通兄弟文件仍可使用。损坏的单链接专用锁会被隔离后重建，遇到链接或特殊文件则拒绝写回。外部 MCP、桌面和其他宿主进程有独立权限。

**请只启用愿意发送给当前模型的内容。** 记忆正文会进入各项目的 SQLite 和本地模型请求审计。修改或清空文件不会删除已保存的历史。Trace 的记忆摘要不复制正文，审批卡、原始调用审计、模型主动复述及普通文件读取仍可能出现原文。会检查常见凭证模式，无法识别所有秘密。正文中的单行数值用量（如 `单次 token: 8192`）可以保存。独立的大写 `TOKEN:` 配置、JSON 凭证键和环境变量仍受检查。请避免写入任何密钥。

### 把耗时分析交给子 Agent

重启后在普通 CLI 或 Web **新任务**中直接描述分工。例如工作区有两份文本时，可以这样说。

> 用 agenttool 并行派两个子 Agent 分别审阅 a.md 和 b.md。各自只拿对应文件，找出三处缺少依据的结论并给出原文位置。你先整理评判标准，等两边结果回来后再统一核对和汇总。

父模型用 `agenttool` 的 `spawn` 交付自包含的任务，拿到 `agentId` 后可以继续做别的事。后续轮次会提示已完成或暂停的子任务。

- **查询和领取**用同一条 `wait`。传 `timeoutMs: 0` 只查状态，即使已完成也不领取。省略超时或传正整数可按原编号接续 `PAUSED`、等待并领取短结论与用量。接续时读历史、取得执行权的耗时会从本次等待时间和父任务剩余额度中扣除。插话可提前结束等待。`cancel` 可定向停止并领取实际终态。
- **处理缺口**时看领取回执的 `needsResolution`。子任务未成功或结论被截断时，父模型核实、补做后用 `resolve` 记录依据，或说明为何不再需要这项工作。正常收尾时，未领取和未处置的结果都会保留在未完成项中。处置说明由父模型提供，仍需核对原证据。
- **数据范围**限于明确转交的任务文字、可选的一份工作区 UTF-8 文本快照和子任务自己的回执及压缩索引。子模型能按页读快照和自有资源、声明未满足项，不能自行读盘、写入、联网、使用父技能、MCP 或再派生。勿在任务或材料里夹带无关历史和凭证。
- **开销**。每个父 Run 最多同时运行 3 个、累计创建 6 个子任务。子模型沿用父端点，模型与工具调用次数、计费输入和输出计入父预算。标准模式下子任务另有限额。**长任务模式下，新派生的子任务默认也按长任务执行**，继承连续失败保护设置。父任务在预算检查点改成长任务后，后续派生同样生效。多开模型可能增加总开销。串行依赖强或简单的工作直接处理。
- **查看和恢复**时使用父任务编号。工作台的「子 Agent」卡片展示状态、用量、领取和处置记录，点击查看独立白盒记录。`--list-runs` 在父任务下列出子任务。父任务等待追加预算或人工核实时，在途子任务暂停。强杀后恢复父任务会重新登记失联子任务，按 `PAUSED` 处理。重放同一次派生仅返回原编号，普通等待可接续，已完成的结果可复用。父任务取消或结束时，尚未完成的委派会被取消。
- **升级**后 `agenttool` 使用 2.0.0 契约。原有数据库仍可打开，冻结工具契约不匹配的旧任务请用原装配续跑或新建任务。受限的会后跟进预设没有 `agenttool`。

详见[官方实践对比、工具参数和验证记录](sxw_aicoding/架构设计/Atlas隔离子任务.md)。可运行 `npm run verify:subagents`、`npm run verify:subagent-resume` 和 `npm run verify:subagent-ui`，均使用本地替身模型。

### 模型配置

日常 Web 与 CLI 默认使用 DeepSeek 的 Anthropic 兼容端点。根目录 `.env` 需提供所选端点的配置。显式传 `--endpoint bailian` 可选百炼。

```
deepseek_base_url_Anthropic=...
deepseek_model=deepseek-flash
deepseek_api_key=...

# 可选的百炼配置
dashscope_base_url_Anthropic=...
dashscope_model=qwen3.7-plus
dashscope_api_key=...
```

`dashscope_model` 当前可选 `qwen3.7-plus` 或 `qwen3.8-flash`，会分别选择独立的
端点能力声明；配置值不会再被固定 profile 静默覆盖。`qwen3.7-plus` 的声明来自现有
协议探针（`PROBED`），`qwen3.8-flash` 目前只有可用性确认，能力声明标为 `ASSUMED`，
因此会在启动信息中明确提示，并暂用本地 token 估算、不开显式缓存断点。完成同套 probe 后
再把这些临时值升级为实测结论。

声明的 `shape` 必须是 `ANTHROPIC_MESSAGES`。六项探针观测记录在 `observations` 中，随 RunSpec 保存。补充观测或调整 JSON 对象的键序后可以续跑；修改计费、推理块或图像计数等行为会触发恢复校验。

### 网页按任务选择模型

在工作台输入框右下角或白盒「本次任务模型」选择百炼或 DeepSeek。每个端点展示根 `.env` 配置的一个模型，运行 `npm run ui` 时默认选中 DeepSeek，运行 `npm run ui -- --endpoint bailian` 时默认选中百炼。提交成功后表单恢复到服务默认项。模型菜单显示本次所选模型的声明 ID、可信度和已知限制。已创建的 Run 会保存自己的模型，服务重启后点击恢复仍使用原端点和原模型。配置改动在重启服务后生效；原配置不可用时，恢复会提示原因。

`GET /api/state` 的 `service.modelOptions` 提供候选项和不可用原因。`POST /api/runs` 可传 `"modelSelection": {"endpoint": "deepseek", "modelId": "deepseek-flash"}`，省略时使用服务默认项。

#### DeepSeek Flash 思考档位

`deepseek-flash` 在工作台模型按钮旁和白盒模型选择器下提供 **关闭、低、高、最大**。默认高，工作台在当前浏览器标签页记住本次选择。选择其他未声明支持的模型时隐藏，执行详情可查看该 Run 冻结的档位。命令行新任务可用 `npm run dev -- --endpoint deepseek --thinking-effort max --task "分析工作区日志样本"`。支持 `off`、`low`、`high`、`max`，恢复时不允许覆盖。

API 将 `thinkingEffort` 放在 `modelSelection` 内。端点能力声明中的 `protocol.supportsThinkingEffort` 控制可用性。根据 [DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) 映射到 Anthropic Messages 的 `thinking.type` 和 `output_config.effort`。关闭时只发送 `thinking.type=disabled`。启用时保留工具轮的推理块和签名。档位不会改变 Run 预算或单次最大输出配置。回环协议验证覆盖请求和恢复，未实测线上推理效果。

运行 `npm run verify:ui -- --models` 可单独验证 Web 模型选择、恢复、插话和桌面审批。脚本使用本地模拟端点、临时工作区和假桌面驱动。

### 原生 Agent Skills

CLI 和 Web 共用 [Agent Skills 标准格式](https://agentskills.io/specification)。技能默认关闭。先审阅技能包，再用 `--skills-dir` 指定包含它们的目录。相对路径从启动进程的当前目录解析。仓库提供[周报](examples/skills/weekly-brief/SKILL.md)和[日志排查](examples/skills/log-investigation/SKILL.md)两个示例。

```bash
npm run ui -- --skills-dir ./examples/skills
npm run dev -- --skills-dir ./examples/skills --task '/weekly-brief 本周完成了导入功能，性能测试还在进行，周一复测。'
npm run dev -- --skills-dir ./examples/skills --task '/log-investigation /weekly-brief 分析本周日志，把查证的异常和待确认事项写进周报。'
npm run dev -- --skills-dir ./examples/skills --task '请写周报。本周交付了首版月度报表，下周收集反馈。'
```

- **自己指定**。在新任务或追问开头写 `/技能名`，多个名称用空格或换行分隔。同一次执行在首轮按点名顺序加载所有技能，重复名称只取第一次。仍可混用 `$名称`，终端中用单引号保护 `$`。未启用技能目录或有名称找不到时，斜杠命令会在调用模型前报错。
- **工作台补全**。输入 `/` 后继续输入名称筛选，用鼠标点击，或用 ↑ ↓ 选择、Enter 或 Tab 补全、Esc 收起。再输入 `/` 可继续选。也可用「＋ → 选择技能」或白盒下拉列表。
- **与目标组合**。把 `/goal` 放在最前面，例如 `/goal /log-investigation /weekly-brief 核对日志中的失败次数，生成周报并逐条标注来源`。技能名计入目标的 4000 字符上限，后面仍需写明目标。同名技能用 `$goal`。
- **正文与路径**。从第一个非点名词开始，后面的斜杠都属于正文。多段路径如 `/tmp/report.md` 不触发命令，单段路径如 `/tmp` 请写成「检查 /tmp」。运行中的插话不解析点名语法。
- **用已授权路径点名**。在任务正文中顶格单独写一行 `使用技能：/绝对路径/技能名/SKILL.md`。只有与 `--skills-dir` 所加载有效包精确匹配时才会激活。普通正文引用、围栏内示例和未登记路径仍按文本处理。检查界面“已激活技能”或 Trace 的 `ContextFrameCompiled.skills` 确认，避免把读文件误作技能激活。
- **日志排查**。在任务开头指定 `/log-investigation`。示例包含[覆盖范围与计数下界的离线统计](examples/skills/log-investigation/SKILL.md)。它不提供生产账户或 SLS 接入。要配合自己的查询技能，将两个已审阅的干净包放在同一个专用技能根目录。查询输出写到工作区，避免污染版本摘要或将历史数据带入技能目录。
- **让模型选择**。模型先看到名称、描述和工具签名，匹配时调用 `activate_skill`。显式点名在第一帧就加载正文。配套文件按清单通过 `read_skill_resource` 读取。脚本只作为资源提供，执行前要检查内容，物化与执行沿用现有工具、审批模式和沙箱。实验字段 `allowed-tools` 不授予权限。
- **查看记录**。工作台显示已激活技能和来源。白盒逐轮模型调用可查版本摘要，Trace 的 `ContextFrameCompiled.skills` 记录可用及已激活版本。任务内去重，压缩后保留已激活指导，追问新开 Run 后重新选择。切换项目不会把技能带到其他项目，会后跟进预设不提供技能。
- **恢复执行**。沿用启动工作区和同一个 `--skills-dir`。恢复前核对完整目录快照，包括未激活技能、脚本和资源。发生变化时恢复原文件或重启并新建任务。编辑技能后需重启常驻服务。
- **编写技能**。每个一级子目录包含 UTF-8 的 `SKILL.md`，YAML 头中填写与目录一致的 `name` 和说明用途、触发条件的 `description`。详细规则放到 `references/`，脚本和模板可放到 `scripts/`、`assets/`。可将已审阅的 `./.agents/skills` 或 `"$HOME/.agents/skills"` 直接传给启动参数。

启用前确认允许将目录描述、选中技能的正文和请求的文本资源发送到所选模型。不要在包中保存秘密。启动和恢复前异步核对目录版本。文件身份、大小和时间戳均未变时可复用清单解析结果和摘要，刚写入的文件不进入缓存。读取指定资源时总是重新打开并核对目标字节。无效包会显示诊断，目录限制与信任边界见[技术方案](sxw_aicoding/架构设计/Atlas原生技能.md)。`npm run verify:skills` 使用临时技能包、回环端点和本地数据库。

### 外部 MCP 与 Playwright（ADR-0011）

外部 MCP 是通用能力，不是 Playwright 专用适配：生产代码不认识任何 Playwright 工具名，
工具名、数量和参数 schema 全部来自启动时的 `tools/list`。当前只支持本地 stdio MCP。

```bash
mkdir -p .workagent-state
cp mcp.example.json .workagent-state/mcp.json
npm run ui
```

默认路径是 `.workagent-state/mcp.json`（跨 workspace）；文件不存在不是错误，
`--mcp-config <path>` 可以指定其他位置。示例命令使用
`["npx", "-y", "--registry=https://registry.npmjs.org", "@playwright/mcp@latest"]`，
显式使用公共 npm registry，并在启动时直接获得 Playwright MCP 的最新能力与修复。
代价是服务器代码及工具声明可能随重启变化；Atlas 会把 schema、description 和档位摘要纳入
工具 version，并在 resume 时显式报告外部工具漂移。

MCP 工具档位只能来自人写的配置，不读取服务器自述的 `annotations`；未单独配置时默认使用 `execute`。

| 档位 | 含义 |
|---|---|
| `read` | 只读、幂等、自动放行；工具主动报错时记 `NO_EFFECT` |
| `execute`（默认） | 非只读、非幂等，按当前执行策略审批。未知副作用保留为未核实项 |
| `execute-reconcile` | 审批规则同 `execute`。外部结果未知或仅部分生效时跳过同批后项，暂停等待人工核实 |

对会创建记录、发送消息等不宜重复执行的工具，可以将 `servers.<服务器>.tools.<原始工具名>` 设为 `execute-reconcile`。核对外部状态后使用对应的恢复检查点，继续执行不会重放该笔写入。该选项不改变服务进程的权限。普通失败回执保留 `retryability`、`sideEffectState` 和脱敏诊断。若副作用不明或已经发生，先核实外部状态。空失败回执明确说明服务器未提供详情。

> **启用 MCP 配置就是向其中的 `command` 授予宿主用户级代码执行权。** MCP 进程在任何
> Run 和审批之前启动，不受 Atlas 的沙箱或 workspace 边界约束。逐次审批只约束模型请求的
> 某一次 `tools/call`，不是 MCP server 自主行为的安全边界。

MCP 的 `timeout.request` 在 `tools/call` 阶段是空闲时限，默认 120 秒。每次收到进度通知都会重新计时，调用总时长最多为该时限的 4 倍。请求完成时撤销本次定时器和取消监听，随后取消 Run 不会再次取消已完成的请求。主动取消与超时分别记录，未收到结果时外部副作用仍需核实。

浏览器任务推荐使用 `npm run ui`：Service 在多个 Run 和 workspace 切换之间复用同一个 MCP
进程。相应代价是 MCP 的 cwd 固定在 Service 启动时的 workspace；切换 workspace 后，MCP
写出的相对路径文件仍落在原目录。CLI 会在单次命令结束时关闭 MCP。文本进入结果通道，支持的图片、音频、内嵌资源会生成资源引用。链接只保留元数据，不主动下载。

### Agent Sandbox 与 NAS AgenticFS

日常 CLI 和 Web 共用 `.workagent-state/cloud-sandbox.json`，可用 `--cloud-sandbox-config <path>` 指定其他文件。**已接入网关时，云端执行默认使用 Agent Sandbox 极速版和 NAS AgenticFS。** 无配置时不加载 `cloud_shell`，会后跟进预设也不加载。Atlas 启动不创建实例。本地文件工具和 `run_shell` 的执行位置不变。

1. 在配套的 `sxw_fc-sandbox` 仓库运行 `startup_scripts/start_agent_console.sh`。网关须包含 `/v1/agents/{user_id}/workspaces` 接口，并配置支持挂卷的 Gen2 代码解释器模板。操作台不需要点「启动沙箱」，代码池预热数可以保持 0。
2. 从 [配置示例](cloud-sandbox.example.json) 复制到上述本机配置位置，权限设为 `0600`。使用网关 `POOL_API_KEYS` 对应的普通调用方 Key 和其已授权的 `userId`。不要填管理员、云账号、E2B 或模型密钥。不要将真实配置加入版本库。省略 `storage` 等同于 `"agenticfs"`。
3. 在 Atlas 运行 `npm run probe:cloud-nas`，只读核对接口、当前存储和占用情况。然后用 `npm run ui` 或 `npm run dev -- --task "请在云工作区运行 pwd"`。两端都应显示 Agent Sandbox + NAS AgenticFS。配置变化后重启入口。

恢复旧 Run 时会核对冻结的工具集合和版本。启用云工具、切换模式、换网关、换用户或轮换调用方 Key 都可能使原 Run 拒绝恢复。可通过 `--cloud-sandbox-config` 指向原配置，为原本没有云工具的 Run 指向不存在的文件。

`cloud_shell` 每次按需创建一台独占实例，挂载已授权的 NAS 并核对网络、挂载及实际读写。命令在 `/mnt/agenticfs/atlas/<项目摘要>` 执行，摘要为本地项目根路径 SHA-256 的前 32 个十六进制字符。项目移动后会使用新目录。同路径重新打开可接续卷内文件，进程和临时目录不保留。工作区与同一身份的常驻 Agent 互斥，休眠实例仍占卷。存储未绑定、已选 OSS、卷被占用、挂载或网络校验失败时停止，不自动换卷或停止已有实例。

- **默认审批逐次确认。** 命令能读写该身份整卷中普通用户有权操作的文件。项目子目录只用于整理文件。上传会覆盖 NAS 同名文件，取消、超时、销毁都不会撤销已完成的写入。仅在可信代码上使用持久模式。网关只放行 NAS 存储域名，DNS 可用，不注入模型或 MCP 凭据。额外联网请求在创建前拒绝。
- 本机文件只通过 `inputs` 上传，只接受单链接普通文件，单文件最多 48 MiB、单批 96 MiB。每行一个相对路径。只将 `outputs` 列出的文件写回本地，单个最多 256 MiB。已有云文件也能取回，下载成功只能证明其当前内容。要核对本次新生成的文件，请使用新路径或核对内容。
- `artifact_path` 必须列在 `outputs`，`artifact_role` 可选 `DELIVERABLE`（默认）或 `INTERMEDIATE`。非零退出或超时可以取回诊断文件，不覆盖已声明的本地交付文件。用 `exitCode`、`outputs`、`missing` 和 `cleanup` 分别核对执行、写回、缺失与清理。
- 清理单独请求销毁实例，返回 `DESTROYED`、`RELEASED`（销毁待确认）或 `UNCONFIRMED`。未取得创建回执时由网关对账、到期回收。上传或命令结果不明会暂停并要求核实，不能用本地摘要推断卷内副作用或重放命令。

需要无卷隔离或显式联网时，配置 `"storage": "ephemeral"` 并移除 `userId`，另将网关代码池补货目标设为正数。该模式只走 `/v1/leases`，默认断网，支持域名白名单和显式公网。仅在此模式下 `trustUploadsToPool` 对断网上传有效，断网命令完整写回时才可用本地文件摘要做恢复核验。两个模式都使用 Agent Sandbox。

`npm run verify:cloud` 是离线回归。临时租约的[七组响应样本](apps/cli/src/verify/fixtures/lease-contract.json)由网关 `scripts/lease_contract_sample.py` 生成。**以下联调会产生费用**。在空闲的测试卷运行 `npm run probe:cloud-nas -- --live`，会顺序创建两台实例，验证上传、取回、销毁重建、无重传回读并清理随机测试文件。若中途中断，按日志中的测试目录和网关实例记录核对。显式临时租约另用 `npm run probe:cloud-live`。

### 本机钉钉待办（DWS CLI）

在运行 Atlas 的 Mac 上登录 DWS。用 `command -v dws` 取得可执行文件绝对路径，用 `dws profile list -f json` 取得目标组织和用户的精确 `profile`。首个验收版本为 v1.0.69。将下面三个字段写到仓库的 `.workagent-state/dws.json`，也可通过 `--dws-config <path>` 为 CLI 或 Web 服务指定配置。

```json
{
  "binaryPath": "/absolute/path/to/dws",
  "profile": "<corpId>:<userId>",
  "mode": "read"
}
```

缺省关闭。启动时查本地版本、账号及已启用命令的契约。`read` 可查询本人今天到期的待办和本人全部未完成待办，例如“查询我今天到期的待办，在当前工作区生成 Markdown 摘要”。`read-write` 再开放给自己创建待办，支持带时区的截止时间。改配置后重启服务。一个服务使用一个钉钉账号，可切换本地工作区。继续执行旧 Run 需要匹配原账号、工具集及二进制版本。

DWS 在宿主机使用已登录的身份。这些专用工具约束自身调用，通用 shell 继续执行原审批与沙箱策略。任务 ID、标题、截止时间和状态可进入当前模型与本地请求审计。每次创建都有独立的确认卡，AUTO 模式也要人工批准。回读同时核对 ID、标题及截止时间。未设置截止时间时发现远端有日期，同样需要人工核实。远端可能已创建而结果不明时，Run 显示 `RECOVERY_REQUIRED`，依据任务 ID 或钉钉客户端实际状态核实，再从 CLI 或 Web 选择继续或取消。继续不会重新提交旧的创建。

### Case 02 会后跟进

先用隔离账户演练。脚本模式使用真实 SQLite、文件、DWS 子进程和预置的逐笔审批决定。真实模型模式也只连接夹具账户，按模型实际调用计费。

```bash
npm run verify:meeting
npm run eval:meeting -- --scenario all --endpoint bailian
npm run eval:meeting -- --live --endpoint deepseek --trials 3 --langfuse
```

场景可选 `normal`、`denied`、`lost-second`、`partial`、`all`。每次 trial 在 `.workagent-eval/meeting-*` 下创建独立工作区和模拟账本。用 `--max-turns` 设置轮次预算。脚本默认压低压缩阈值，真实模型可加 `--compact`。DeepSeek 的推理块有原样保留约束，实际是否压缩须看报告里的 `compactions`。逐项核对报告、文件字节、审批与外部写入。每组报告含成功率、整组全过情况、偏宽偏严、时延、token 和工具执行成本。模拟故障的正确处理率与正常任务成功率分开。

个人使用时，在独立的工作区准备 `minutes.md` 和 `corrections.md`。写明本人和其他负责人的分工、日期与时区，无更正时第二份写「无更正」。下列命令将读取真实待办。纪要与清单会发送给所选模型，已有的 `plan.md` 和 `report.json` 可能被替换。请在人工审批卡逐笔核实标题和时间。

```bash
npm run meeting -- --workspace /path/to/meeting --dws-config .workagent-state/dws.local.json
npm run ui -- --workspace /path/to/meeting --dws-config .workagent-state/dws.local.json
```

工作台在新任务输入框的「＋」菜单选择「会后跟进 · 钉钉待办」，白盒使用对应的勾选项。选中后可预览固定的任务说明。预设只在 DWS 读写模式和沙箱开启时可用。切换工作区后重新选择。API 在新任务必填字段之外传 `meeting: true`，省略自由文本。工作区变化返回 HTTP 409，防止旧标签页提交到其他目录。普通自由文本任务仍使用完整的日常工具表。

预设只允许读这四个文件、写后两份产物，只能取回本 Run 的资源。Shell、桌面、云沙箱、MCP 不进入该 Run。Web 服务已配置的 MCP 进程仍会在服务启动时运行。计划须先核验，拟新增行格式为 `- [ ] 标题 | 2027-01-18T16:00:00+08:00`，无截止时间用「无」。审批不接受同批多笔、同一 Run 已拒绝的标题或与计划不符的时间。清单查询失败后，本次跟进停止创建。受限装配还会检查同名项，另一客户端仍可能在最后的查询与创建之间并发写入。恢复时沿用原模型、DWS 和预设，CLI 使用 `npm run meeting -- --workspace ... --dws-config ... --resume <runId>`。遇到 `RECOVERY_REQUIRED` 先人工核对远端，再决定继续或中止。

纪要与更正需要读全，同一文件的分页必须来自相同字节版本。审批前及应答返回时都会重新核对这两份文件和已登记的计划。等待期间如有修改，该笔不会提交。请先重新阅读改动、更新计划再申请。超长行可在同一行内续读。审批按同版页面的行号和行内位置检查完整覆盖，允许乱序与重叠，缺失中间片段时不通过。

### 工具进度和长命令

工作台默认展示当前工具、耗时、最近进度、输出字节数和后台作业。时钟由实际开始时间驱动，累计用量只显示最近已结算值。进度在执行期间送达，`ToolProgress.kind` 区分心跳、输出量、实际进展，`reportedAt` 是产生时间。心跳不表示查询成功。外部工具只有在实现回调时才有具体进度。前台和白盒都能单独停止本次执行的本地进程。

- 本地 `run_shell` 默认等待 10 秒，`yield_time_ms` 范围为 0～30000 毫秒，0 表示立即交还。进程独立的 `timeout_ms` 默认 120000，上限 600000。声明 `artifact_path` 的命令在原调用同步核验。未装配管理工具也会同步执行。
- 收到 `RUNNING` 和 `processId` 时，当前调用已配对，进程仍需收取。当前串行批次其余工具以 `SKIPPED` 配对，下一轮可处理独立工作。调用 `manage_process`，用 `action=list` 列出作业，或用 `action=wait` / `stop` 和 `process_id` 等待或停止。等待默认 60 秒、最高 300 秒。用户插话可提前结束等待，实际进程继续。作业完成时若尚未收取，在下一次循环入口通知模型。每次工具调用照常计量。
- 在途回执仅返回新增的脱敏完整行，终态返回有界输出快照。检查 `commandStatus`、退出码、截断和是否为部分结果。不要将启动成功、进程正常退出或输出增长直接视为用户目标达成。
- 每个执行段最多保留 8 个未收取作业。结束、取消、预算暂停时回收本段进程组。未收取的结果会保留有限诊断并提示核对副作用。进程强杀、操作系统崩溃和主动脱离进程组的子进程不保证被回收。旧句柄不能复用，恢复时失联的未确认作业需先核实。停止不能撤销已经发生的外部操作。
- 升级更改了工具表和能力声明。之前的 Run 可看历史，若恢复契约不匹配需新建任务。设计及验证边界见[长任务与工具反馈](sxw_aicoding/架构设计/Atlas长任务与工具反馈.md)。

### 文件交付

- 仅核对、汇报或执行一次操作时无需登记文件。生成最终交付物时，`write_file`、`edit_file` 使用 `artifact_role="DELIVERABLE"`，Shell 在生成时指定 `artifact_path`。草稿可标为 `INTERMEDIATE`。
- 本地 Shell 在本 Run 内成功执行了未声明文件的操作，后来给同一条有副作用风险的命令追加产物声明时，无论角色是中间文件还是最终交付物，都会要求人工确认是否再次执行。它按已收取的成功回执和命令摘要匹配，不判断不同写法是否等价，也不保证外部操作只执行一次。
- 对本 Run 的有效交付物做局部修订，编辑前同时匹配最近核验内容与交付版本、编辑后完整回读通过时会继承角色。中途有已核验的无角色覆盖写时，可在后续编辑显式声明角色，或编辑后只读补登记，未登记的变化不占登记版本号。只有各路径最后一次有效交付进入交付清单。普通编辑不会自动成为交付物。收尾仍会复核磁盘字节、路径和链接。
- `register_artifact(path)` 可按本 Run 已核实的同版本来源补登记，不改磁盘。`verify_only=true` 只核对已有文件的摘要和结构。需要采用原交付物的人工修改时，同时提供 64 位十六进制 `source_hash` 和非空 `adopt_reason`，不要与 `verify_only=true` 混用。参数预检通过后逐次人工批准，再核对实际字节。缺少生成证据时如实报告，勿为登记重跑同步、发送或其他副作用。
- 明确声明但未交付的文件须按同一路径补齐。重复执行未获批准时仍保留拒绝记录。只有本次操作已成功、后来追加最终产物声明而被拦下的情况，才允许后续合规交付解除对应缺口。拒绝首次必要动作仍会影响结算。普通任务保留未核实项，目标任务在收尾前反馈缺口。最终已登记文件被篡改仍会导致交付失败。
- 文件身份采用文件系统确认的实际拼写。在大小写敏感卷上，同名大小写变体仍是不同文件。链接不能作为交付依据。

### 设置目标

适合需要工具核实的多步任务。写清楚要交付什么、如何验证、哪些地方不能改。纯文本问答可直接作为普通任务发送。

```bash
npm run dev -- --goal "检查当前目录下全部 Markdown 的本地链接，把失效链接和所在行写入 links.md，核对扫描文件数"
npm run dev -- --task "/goal 读取 links.md，逐条复核，列出仍然失效的链接和原因"
npm run dev -- --list-runs
npm run dev -- --resume <RunId>
```

- 在工作台新任务或普通追问里，点「＋ → 设为目标」，或直接输入 `/goal <目标>`。白盒也有目标开关。支持 1 至 4000 个 Unicode 字符。Web API 沿用创建任务的 `task`，同样在开头写命令。只有对应 Run 启用，后续普通追问和子 Agent 保持独立。
- 目标卡片展示原文、计划、自动续跑次数、最近的检查说明及模型报告的依据。CLI 执行中在自由输入时用 `/goal` 或 `/goal status` 查看。补充说明直接输入正文。新任务不会把 `pause`、`resume`、`clear`、`status`、`edit` 或 `edit …` 当作目标。
- 目标模式和预算独立。自动续跑消耗本 Run 的模型调用、工具调用和时间额度，沿用审批与沙箱。用工作台「停止」或 CLI 的 Ctrl+C 打断，恢复执行时保留原目标和累计用量。服务重启后须手动恢复。如果要换目标，请开启新任务。不会回滚之前的写入。
- 多步任务可用 `update_plan` 跟踪实际工作与核验步骤。请勿把提交验收本身列入计划。已有计划时先按事实完成全部步骤。模型在最后单独调用 `update_goal`，传 `status=complete`、`evidence` 与 `receipts`，随后给出完整总结。再调用工具需要重新申请。收到用户插话或恢复执行时，旧申请和工作依据失效，须重新核实当前状态。已发生的写入可以用只读工具检查，不要重放。
- 审批拒绝、预算只总结、交付复核失败等仍可令目标未达成。计划未完成、缺成功工作回执、作业或子任务未领取、委派缺口未处理时，正常收尾会收到反馈。查询时间、作业列表、读取历史回执、人工答复和取消委派不能单独证明达成。非零退出或 HTTP 错误仍会返回诊断，但需要新的成功观察。Shell 声明的交付文件没生成时，另一份成功文件不能替它过关。
- `receipts` 用回执编号指向本次执行的真实观察，`T3.2` 代表第 3 轮第 2 项调用。按最新计划的步骤顺序每行一项，没有计划时只填一行。每行列出 1 至 8 条回执，空格分隔。同一证据可以支持多步。工作台、白盒和终端均可查看编号和实际工具名。有工作失败时须引用至少一条在其后的成功观察。插话、人工交互和重新认领执行后需要新依据。填 `blocked` 时只要求提供阻塞说明。
- 证据由模型逐项说明。运行时会检查结构化事实，无法自动判断每句说明是否覆盖原始要求。模型报告 `blocked` 需说明尝试和解除条件。没有待领取的工作时可受阻暂停。未取得新工作回执而连续三次提前收尾，或自动续跑八次仍未通过下一次收尾检查，也会暂停。处理阻碍后用「恢复执行」或 `--resume` 接着做。未确认的失效作业须先人工核实。
- 目标模式额外检查 1 至 12 批的重复周期。重复三次或连续 12 批没有有效工作回执会触发 `NO_PROGRESS`，停止本次执行。实际等待在途作业至少一秒的批次不增加空转计数。工具查询的参数和结果持续变化时，系统不能识别所有语义上的空转，建议保留标准预算。

### 长任务与本机 Langfuse

`update_plan` 保存当前目标、约束、修改原因和分组步骤。压缩与恢复保留最近一份有效计划。审批、真实副作用与产物核验仍然独立。对连续重复的 1 至 3 批动作，第二次完整重复提醒更换策略，第三次停止。只读观察使用正文摘要或资源哈希，纯外部观察仍由预算兜底。

计划和笔记分别判断重复。普通任务连续 6 批只改计划或笔记时会停止，目标模式保留 12 批无有效工作回执的保护。因计划未完成收到目标反馈后可补一次计划，反复修订仍会止损。

日常工具中的 `update_notes` 记录 `findings`、`ruled_out`、`open`、`next`，每次整份替换，JSON 最多 2400 字符。新版本请保留仍然有效的反证与出处。笔记只服务当前 Run，无需先建计划。压缩转存最近一次有效记录，失败更新不覆盖，笔记不能代替工作证据。请勿写入敏感内容，原始工具调用参数仍属于本机历史和模型请求的一部分。

本机项目的 `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` 保存在 Git 忽略的 `.workagent-state/langfuse.local.env`，只允许回环地址。默认关闭。显式开启后，CLI 和 Web 在本地 Trace 段结束时发送 OTLP 摘要。使用 `--no-trace` 时 CLI 不导出。任务原文、审批理由、工具参数、文件内容和原始调用审计均留在导出范围外。进程强杀时可能没有远端尾段，恢复以 SQLite 为准。

```bash
WORKAGENT_LANGFUSE=1 npm run ui -- --dws-config .workagent-state/dws.local.json
npm run verify:langfuse -- --live
```

详见[可靠性计划](sxw_aicoding/可靠性/实施计划.md)、[案例设计](sxw_aicoding/可靠性/Case02.md)、[验收记录](sxw_aicoding/可靠性/验收记录.md)和[观测配置](sxw_aicoding/可靠性/观测与评测.md)。

### 执行与读取范围

审批、沙箱和文件工具读取范围分别设置。CLI 和 Web 采用相同的启动参数。

```bash
--approval confirm|default|auto     # 审批：要不要停下来问人
--sandbox  on|off                   # 本地执行权限
--read-scope host|workspace         # 文件读取范围，默认 host
```

| `--approval` | 含义 |
|---|---|
| `default`（默认） | 工作区内可逆写入、断网且不上传文件的临时云命令可自动批准。显式信任池时可自动批准临时断网上传。NAS 命令、开网云命令、本机命令及不可逆写入要确认 |
| `confirm` | 每一个**需要审批的**操作都问（不做有限自动放行）。注意读操作与 `fetch_url` 在任何档位下都不问 —— 那是决 3 的设计，换来的是三条护栏 |
| `auto` | 一般操作自动批准；需要逐次人工确认的操作（如创建钉钉待办）仍询问，Policy 和沙箱边界仍生效 |

| `--sandbox` | 含义 |
|---|---|
| `on`（默认） | `run_shell` 只能写 workspace 与本次调用的 `$TMPDIR`；**越界写由 Policy 直接拒绝** |
| `off` | 放开工作区写入范围及联网限制，越界写入走审批。仍通过 macOS Seatbelt 限制凭证读取，并使用环境变量白名单 |

`host` 允许按用户指定的路径跨项目读取，保留凭证和运行库保护。连续 6 批只成功读取工作区外文件时会提醒一次。`workspace` 约束 `read_file`、`stat`、`list_dir`、`search` 和需要读取旧内容的 `edit_file`。策略与执行器都会核对真实路径。整份写入另按写权限处理。该选项不限制 Shell、MCP 或显式配置的记忆来源，不提供整机隔离。

文件读取范围随 RunSpec 冻结。升级前缺少读取范围的 Run 和工具声明不匹配的旧 Run 仍可查看，恢复需使用相应的旧版本和原配置。

审批档位**运行中随时可改**（界面上的选择器，或终端审批提示里的 `a` = 本次 Run 不再问）；
执行特权**随 RunSpec 冻结**，改它要重启，换一档 resume 会被 §18.3 第三维闸门拒绝。

AUTO 下 `ask_user` 直接走“无人回答、模型自己定”的正常降级路径；`request_handoff` 仍然等待人，
因为登录这类动作如果没人实际完成，就是真的没有完成。每次审批的来源会记录为
`HUMAN`、`AUTO`、`AUTO_GRANT` 或 `UNDECLARED`，事后可区分。

> **「完全权限」要同时打两个参数**（`--approval auto --sandbox off`），没有 `--yolo` 这种一键预设 ——
> 两条闸门是分开拆的，那个决定应该有两个名字。启动横幅会提示通用 shell 的宿主权限。钉钉专用工具的写入继续逐次确认。

> 未知参数一律报错，不维护已删除参数的别名或迁移分支。

### 本机 computer use（ADR-0013，第一阶段只支持 macOS）

**默认关闭**，必须显式开启并列出允许的应用。它与 `--sandbox` 正交：沙箱管的是 Atlas 自己的子进程，
GUI 动作在别的应用进程里生效，**任何档位下都不在沙箱内**。

```bash
npm run computer:build                                  # 构建 Atlas GUI Helper.app（需 Xcode Command Line Tools）
npm run computer:doctor                                 # 查授权状态（不弹任何对话框）
npm run computer:doctor -- --request                    # 触发「录屏」「辅助功能」授权提示
npm run computer:doctor -- --apps TextEdit              # 看白名单解析成了哪个应用

npm run dev -- --computer control --computer-apps "TextEdit,Calculator" \
  --max-turns 60 --max-consecutive-failures 10 --task "在 TextEdit 里新建一份文档，写一行字"
npm run ui  -- --computer view --computer-apps TextEdit  # 只截图、不操作
```

| `--computer` | 含义 |
|---|---|
| `off`（默认） | 不装任何 GUI 工具 |
| `view` | 只装 `screenshot`：截图**只含白名单应用的窗口**（其他应用、桌面、通知不进图） |
| `control` | 再装 `computer`：点击、双击、右键、拖拽、滚动、输入、按键、切换应用、等待 |

**授权对象是「Atlas GUI Helper」，不是终端。** 它是一个独立的 .app（ad-hoc 签名，放在
`.workagent-state/computer/`），在「系统设置 → 隐私与安全性」的「录屏与系统录音」「辅助功能」里打开它。
助手源码改动后会被重新构建，系统会把它当成新程序，需要重新授权；源码不变时不会重建。
助手懒启动，只接受启动它的那个 Atlas 进程的连接，Atlas 退出它就退出。

需要端点声明里有 `vision`：当前是 `qwen3.8-flash`（百炼）与 `deepseek-flash`（DeepSeek）。
坐标一律是 0–1000 归一化，截图按端点声明的长边（1792）发送、放在 `tool_result` 之内。

几道不因审批档位而消失的闸门：

- **硬拒绝名单**：终端、IDE、Agent 宿主、浏览器（Atlas 的审批卡就在浏览器里）、钥匙串 / 密码管理器 / 系统设置，
  写进白名单直接启动失败；助手投递事件前还会再判一次。**浏览器是唯一可以显式放开的一类**：只在 CLI 入口、
  加 `--computer-allow-browsers` 并把它写进白名单（ADR-0015）；Web 入口不接受这个开关；
- **执行前复核**：目标处必须是白名单应用、与截图时是同一个窗口、区域画面没变、那张截图仍有效 —— 否则不点；
- **键盘**：只发给前台的白名单应用；密码框有焦点（安全输入）时拒绝；拒绝 Spotlight、切换应用、锁屏、注销等系统级组合；
- **一个 GUI 动作失败，同批后面的动作全部跳过**；崩溃后的点击落 §18.2 分支三（交人决定），截图落分支一（重截）。

审批面（终端与界面卡片）会说出这一步点的是哪个应用、哪个窗口、哪个控件，以及坐标换算成了哪个点。

> **ADR-0014 之后的两条规则**：截图之后屏幕变了导致的拒绝（窗口换了、画面变了、截图失效）**不计入连续失败**；
> 只由截图这类「只读外部状态」调用组成的批**不按入参判原地打转**。仍然如实提示的两件事：模型自己的错误（点到白名单外、
> 非法按键）照常计入、且成功的 GUI 动作不会清零它，建议 `--max-consecutive-failures 10 --max-turns 60`；
> 动作和截图组合按操作与实际画面一起比较。光标、时钟和动画会影响内容哈希。

> ⚠️ 本机没有隔离层：一次误点就是真实后果；截图会发往模型端点且无法脱敏；屏幕上的文字可能是提示注入。
> 前台模式下请不要同时使用电脑。

### 执行预算、检查点及长任务

在工作台「设置 → 全局执行预算」修改偏好，保存后所有项目的新执行立即使用新值。普通追问会开启一次新执行。输入框旁的预算菜单可为下次发送单独选择标准、长任务或自定义预算。白盒同样显示生效上限和来源。

Web 和日常 CLI 共用本机 `.workagent-state/workspaces.json` 中的 `preferences.execution`，可用 `WORKAGENT_PREFERENCES_FILE` 指定其他注册表路径。预算逐项采用「应用内置 → 全局设置 → 显式启动参数 → 本次执行覆盖」的顺序。留空表示继承。显式给出 `--max-*` 会选择标准模式，和显式 `--budget-mode unlimited` 同时传入会报错。独立 Eval 和底层替身脚本不自动读取个人偏好。

| 标准预算 | 日常默认 | CLI 参数 |
|---|---:|---|
| 最大轮次 | 40 | `--max-turns` |
| 活跃执行时间 | 30 分钟 | `--max-wallclock` |
| 总耗时（包括等待和停机） | 未设上限 | `--max-total-wallclock` |
| 模型调用次数 | 60 | `--max-model-calls` |
| 工具调用次数 | 150 | `--max-tool-calls` |
| 计费输入 Token | 1,500,000 | `--max-billed-input-tokens` |
| 累计输出 Token | 200,000 | `--max-output-tokens` |
| 连续失败次数 | 3 | `--max-consecutive-failures` |

限额和增量为正整数。时间在界面按秒填写，CLI 和 HTTP 按毫秒传输。`--max-output-tokens` 是累计输出，单次请求的 `max_tokens` 由上下文策略控制。Token 按回包计入，工具按完整批次结算，一批可能越过限额。活跃时长和总耗时还会对在途模型调用设置截止时间。待用户决定期间活跃时间停止累计，总耗时继续增长。

连续失败以工具批次计算。Policy 拒绝的读写操作都计入保护，同一批多次拒绝只计一次。策略拒绝、审批未应答和真人否决分开记录，后两者不计作策略失败。拒绝事件发出前已保存未派发事实，恢复时复用已经结算的回执。路径不存在、目录参数错误等可纠正的无副作用读取失败，遇到后续全成功的纯文件读取批次后会扣除。权限拒绝、GUI 错误和模型失败不能用普通成功读取清除。同批成功和失败并存时保留失败。遇到独立且有效的必需验证通过时可重置保护。

#### 达到预算上限

标准模式默认在 80% 提醒，在需要下一轮而已触及资源上限时保存进度并询问。可配置预警比例和默认追加轮次（初始 10），或选择耗尽后直接结束。连续失败、无进展、上下文不足、供应商配额耗尽和结果待核实有各自的处置，追加资源不会越过这些限制。

- **暂停并询问**时，任务进入 `BUDGET_REQUIRED`，停止调用模型和工具，释放 Web 执行位置。用户可切换项目、处理其他任务或重启服务。回到原任务可查看受限项、已生成产物和新的有效额度。
- **追加并继续**沿用同一 Run、上下文、模型和已配对的执行结果。比如 20/20 追加 10 轮后是 20/30。若多项同时触顶，每项新增后的上限都须高于已用量。默认预算变更不会修改暂停的任务。
- **仅总结**只在轮次是唯一受限项时提供。额外授权一次纯文字调用，不提供工具，结果按有限完成处理。若进程在授权落盘后中断，无法确认请求是否发出时不会自动重复调用。
- **转为长任务**解除本 Run 的累计预算。**稍后处理**保留当前检查点。**结束本次执行**保留已有文件，按预算耗尽结算为终态。旧版本已经进入 `FAILED` 的任务不会被重新激活。
- **长任务**不设累计轮次、时长、模型调用、工具调用、计费输入及输出上限，仍然计量，模型调用可能持续产生费用。连续失败保护默认保留，可在长任务中单独关闭。无进展检测、人工停止、操作审批、沙箱、上下文窗口、单步超时与外部服务限制继续生效。一次仅运行一个前台任务。关闭服务会中断执行。

#### 长工具任务的上下文

重跑上次的日志调查可按[第三次实测如何启动](sxw_aicoding/第三次实测如何启动.md)准备工作区、启动服务、核对参数和保存排查记录。

DeepSeek Flash 的新任务按 1,000,000 总窗口分配本地额度。**输入到 400k 提醒，到 500k 尝试压缩，整理目标 200k，输入硬限 900k**。窗口同时容纳输入与输出，实际输入上限还取决于本次输出预留和显式小窗口。未声明模型容量的端点默认仍用 100k 硬限。累计执行预算与这些单次请求限制独立。

- 在支持检查点的模型上，连续 12 轮纯工具调用也会提示记录阶段进展，不用等到 400k。普通推理请求同时承担阶段汇报，不另开付费模型请求。没有正文时提供已配对工具和证据入口，不把模型推理当结论。
- 后台作业与子任务、交付检查、目标检查、连续失败等状态发生变化时，Runtime 会按需附上短提醒。插话、恢复及每 12 轮也会刷新。提醒使用实际计数，空间不足时让位给原请求。压缩继续提供未领取的作业编号与子任务入口。
- 带思考的历史在完整配对后整体换段，保留原始用户要求、插话、计划、技能、阶段正文、近期观察与可查回执。原始历史留在 SQLite。换段不重放工具，不重置 Run ID、累计用量或审批。刚收到的截图优先送入模型，容量临界时换段并提醒重新观察。
- 连续三次未释放空间时升级提醒，收紧新回执。重复产生等大或更大的候选时暂缓两轮再试。临近硬限时允许提前重试。触顶仍以 `CONTEXT_EXHAUSTED` 停止，保存进度与证据索引。追问使用新 Run，不继承审批。
- 模型端在流开始前明确拒绝超长输入时，一个 Run 最多发起一次 `INPUT_LIMIT_RECOVERY`。重建后必须通过协议与预算检查，且比被拒帧和重建前的帧都小。没有收益、再次拒绝或重发已投递但中断时保留停止交接。普通参数错误、请求体大小限制和仅总结授权不走这条路径。
- 在白盒的逐轮详情查看“上下文与回执预算”。主 Trace 段头 `contextDiagnosticsVersion: 1` 记录实际策略。`ContextFrameCompiled` 含计数来源、精度、回退原因与本地分项估算。每次越线核对 `ContextCompactionEvaluated` 与 `ContextCompactionCompleted`，每个回执核对 `ToolResultBudgetEvaluated`。注意 `ContextPressure` 会限频，不能用其条数推算压缩次数。Trace 写失败会提示，执行可继续。
- 更新后重启服务并新建任务，旧版 DeepSeek 的恢复指纹与新声明不一致。第三次实测如果沿用上一次约 106k 的规模，未到软限时压缩次数为零符合预期。需要诊断时保留实际工作区内的 `.workagent` 目录和脱敏后的启动信息，勿公开凭证、会话 URL 及原始审计记录。

见[调研、设计与实测判读](sxw_aicoding/架构设计/Atlas长工具任务上下文接续.md)。日志场景可组合[日志排查示例技能](examples/skills/log-investigation/SKILL.md)与已审阅的查询技能。示例技能不提供生产数据访问，也不会自动启用。

#### 命令行与调试

```bash
npm run ui -- --max-turns 50 --on-budget ask
npm run dev -- --budget-mode unlimited --task "逐个核对当前目录中的报告，生成汇总"
npm run dev -- --budget-mode standard --on-budget stop --max-turns 10 --task "列出项目文件"

# 暂停后按终端提示填入工作目录、Run ID、预算检查点 ID 和原入口参数，四选一
npm run dev -- --workspace "$WORKSPACE" --resume "$RUN_ID" --budget-checkpoint "$BUDGET_ID" --budget-decision extend --add-budget turns=10,modelCalls=10
npm run dev -- --workspace "$WORKSPACE" --resume "$RUN_ID" --budget-checkpoint "$BUDGET_ID" --budget-decision summary
npm run dev -- --workspace "$WORKSPACE" --resume "$RUN_ID" --budget-checkpoint "$BUDGET_ID" --budget-decision unlimited
npm run dev -- --workspace "$WORKSPACE" --resume "$RUN_ID" --budget-checkpoint "$BUDGET_ID" --budget-decision stop
```

TTY 也可在提示时输入 `+10`、`turns=5,modelCalls=5`、`summary`、`unlimited` 或 `stop`，直接回车保留暂停。非交互式入口打印续跑命令后退出，AUTO 也不会替人追加。长任务用 `--failure-guard on|off` 控制连续失败保护。普通 `--resume` 不接受 `--max-*`。

`GET /api/state` 提供 `budgetDefaults`、`budgetMode` 和 `budgetVersion` 等服务信息。新任务与保存设置时带 `expectedBudgetVersion`。预算决策通过 `POST /api/runs/:id/budget` 传入 `activeWorkspaceId`、`expectedApprovalMode`、`checkpointId` 及 `decision`（EXTEND / SUMMARY / UNLIMITED / STOP）。EXTEND 可传 `increments`，UNLIMITED 可传 `guardFailures`。过时或重复的检查点返回冲突。授权记录通过 SQLite 事务与状态一起写入，保留原始 RunSpec 及决策前后额度。预算授权不改变审批方式和沙箱。

工作台默认读取最近 40 轮，按需加载更早步骤。内存保留近期 8 次已结束执行的回退数据，较早的诊断依赖落盘 Trace。白盒保留完整执行记录。Trace 是诊断来源，恢复使用 SQLite。工作台与白盒都可追溯调整时间、修订号及检查点。已登记文件若在暂停后发生变化，预算卡会提示原验证状态失效。

### 中断恢复与人工核实

CLI 与 Web 共用工作区内的 SQLite 库，可跨入口接续。恢复时使用原工作区、原沙箱档位和相同任务预设。若指定过 `--db`，仍需指向原库。未完成的普通执行可能立即调用模型或工具。请将以下命令中的变量替换为实际路径和终端显示的编号。

```bash
npm run dev -- --workspace "$WORKSPACE" --list-runs
npm run dev -- --workspace "$WORKSPACE" --resume "$RUN_ID"
```

| 读到的状态 | 如何处理 |
|---|---|
| `RUNNING`、等待审批或等待接管，且原执行进程已退出 | 恢复原 Run。已提交的工具结果和拒批记录会保留。尚未完成的审批或接管可能再次询问。 |
| `BUDGET_REQUIRED` | 按上节处理预算检查点。仅总结阶段不再接收插话。 |
| `RECOVERY_REQUIRED` | 单独传 `--resume` 会打印待核实项、当前检查点和可用命令。先核对实际文件、外部账号或作业状态，再决定是否继续。 |
| `CANCELLED` | 可以再次恢复父任务。未知操作仍需核实，取消不会撤销已发生的外部写入。 |
| `PAUSED` | 目标受阻或连续提前收尾时，检查原因再手动恢复。子任务仍由父任务接续。 |
| `COMPLETED`、`FAILED` | 已结算。需要继续工作可发起新任务或追问。 |

#### 核实当前一批操作

使用本次展示的 `RECOVERY_ID`，下列两条命令只选其一。继续执行时还要带回原有的工具配置等入口参数。会后跟进用 `npm run meeting`，继续执行须使用原 DWS 配置。

```bash
npm run dev -- --workspace "$WORKSPACE" --resume "$RUN_ID" --recovery-checkpoint "$RECOVERY_ID" --recovery-decision CONTINUE --recovery-note "已核对原始记录，操作已生效"
npm run dev -- --workspace "$WORKSPACE" --resume "$RUN_ID" --recovery-checkpoint "$RECOVERY_ID" --recovery-decision ABORT
```

- `CONTINUE` 记录本批核实结果并继续原 Run。核实决定不授权新操作。可选说明仅保存在本地决策记录和已启用的 Trace 中，不作为模型指令。需要改变后续任务时另行补充说明。
- `ABORT` 保留未知项并将任务收在 `CANCELLED`。它与预算 `STOP` 均在本地完成，连同未完成子任务的取消一起提交。CLI 无需加载旧的 DWS、MCP 或模型环境。Web 仍需能启动当前服务，启动时配置的常驻进程照常运行。
- 两个界面都展示当前核实编号和历史决策。HTTP 从 `GET /api/runs/:id` 读取 `recovery.checkpointId`、`recovery.items` 及 `recovery.decisions`。向 `POST /api/runs/:id/resume` 提交 `activeWorkspaceId`、`expectedApprovalMode`、`recoveryCheckpointId`、`recoveryDecision` 和可选的 `recoveryNote`。决策漏传编号返回 400，旧编号不能处理同一 Run 后来出现的核实项，收到 409 请刷新并重新核对。预算决策使用独立的 `/budget` 接口。

#### 恢复时能保留什么

- **执行权**由数据库事务和执行段独占锁共同保护。磁盘库会在同目录短暂创建 `runs.db.segment-<编号>`，连接关闭或进程退出后锁自动释放。异常退出可能留下空文件，重新认领时会检查锁。请在同一台机器的本地文件系统上使用，不要在进程运行时移动数据库或删除锁文件。
- **序号**按执行单调递增。流式增量每次预留 64 个序号，正常切回普通事件时归还未用的尾号。中途强杀后可能跳号，查看进度请用实际事件和已提交轮次。
- **运行事实**存放在 SQLite。执行状态、工具结算、人工决定和已完成的交接可在重启后读回。已入队的插话按编号恢复，写入用户消息后不再重复投递。连续失败、无进展检查和累计用量沿用已提交的记录。一次执行的 Trace 和调用审计仅用于诊断。
- **工具写入**按调用逐项判断。同批前项已结算时复用记录，对每个文件核对最后一笔写入。即使前项冲突，仍会检查有投递证据的后项，不重新执行。`write_file`、`edit_file` 和 `materialize_resource` 会比对操作前的内容、预期字节与当前文件。已达目标时补核验和相应登记，仍在前态且未达目标时记录未完成，出现第三种内容或缺少必要证据时暂停核实。恢复不会用旧内容覆盖离线编辑。
- **文本编辑**要求原文件为有效 UTF-8，编辑前后均不超过 32 MiB。工具版本更新为 `edit_file` 1.2.0。旧 Run 若冻结了不同的编辑工具声明，仍可查看历史，继续执行需使用原装配或另建任务。`edit_file` 计入重叠匹配，只有原文唯一时才替换，正常执行和恢复都按整份文件核验。`write_file` 和 `edit_file` 拒绝路径或正文中的孤立 UTF-16 代理项，避免编码时替换字符而改错文件或写坏内容。
- **模型请求**按派发阶段记账。编帧或打开审计时取消，不占用调用次数。进入派发阶段后，Runtime 先持久化调用记录再请求模型。首帧及后续用量按本次请求的累计值更新，流内报错或重启后仍计入预算。即使正文完整，缺少最终用量的请求也记入 `unconfirmedModelCalls`，只累计已知用量。流式残句不进入恢复消息，重试中断的请求会关联 `retryOf`，可能再次计费。
- **存储异常**时，流式用量写入失败不会触发模型自动重试。子任务启动失败且无法回读派生记录时，父任务会在本批工具配对前停止。排除存储故障后恢复原父任务，按已提交的记录核对用量和子任务编号。

#### 历史决策与分支实验

用 `npm run checkpoint -- --help` 查看独立实验入口。它读取工作区默认的 `.workagent/runs.db`。先用 `list` 查父任务在模型请求前保存的决策点，再选其中一个 `sequence` 回看。这里的序号和人工核实、追加预算使用的编号各自独立。

```bash
npm run checkpoint -- list --workspace "$WORKSPACE" --run "$RUN_ID"
npm run checkpoint -- show --workspace "$WORKSPACE" --run "$RUN_ID" --at "$SEQUENCE"
```

`list`、`show` 和 `fork` 不调用模型。已知 `sequence` 时，`show` 和 `fork` 只读取该位置及当时各子任务序号以内的记录。`fork` 先检查所需的外置文本，缺失或不一致时不创建目标目录。检查通过后，在源目录外的新目录建立独立的暂停分支，原 Run 保持不变。

只有当时已采集文件快照，分支才会还原相应文件。日常运行默认不采集文件，实验可用 `run --files` 主动启用。`run` 和 `resume` 会调用所选模型，默认允许写入实验目录。历史回看和分支不能回滚外部操作。完整流程、文件范围和局限见[Atlas 持久化与历史检查点](sxw_aicoding/架构设计/Atlas持久化与历史检查点.md)。

### 其余入口

```bash
npm run dev -- --endpoint bailian --task "..."   # 换对照端点（受枚举约束，拼错立刻失败）
npm run dev -- --mcp-config ./my-mcp.json --task "..."  # 使用其他 MCP 配置
```

`--workspace <path>` 指定工作目录（默认 `.workagent-workspace`）；
`--db <path>` 指定 SQLite 库（默认 `<workspace>/.workagent/runs.db`）；
`--trace <file>` 指定事件流落盘位置（默认按 runId 定名，resume 续写同一文件），`--no-trace` 关闭。

CLI 与 Web 的每次模型推理还会默认写一份敏感调用审计：
`<workspace>/.workagent/model-invocations/<runId>/<invocationId>.jsonl`。它包含实际请求 body、
SDK 解码后的 Provider 事件、独立的流内错误和规范化结果，不含认证头/API key，
也不受 `--no-trace` 影响。SDK 的 ping 不记录，SSE error 进入 `provider_error`；
流式内容增量以 16 KiB 或 50 毫秒为限合批写入，遇到块边界、错误或收尾时同步刷出。
进程被强杀时可能缺少末批增量，审计只保留已写前缀。这里不承诺 wire-level 字节还原。
这些文件不得提交或随意分享；`count_tokens` 与 EVAL 不采集。
Web 界面的「逐轮解剖」会按每次 `invocationId` 显示查看入口；只有展开某次调用时，
才从受本地会话 Token 保护的单调用接口读取该文件。实际请求体、派生的上下文阅读视图、
Provider 原始事件与 Runtime 结果彼此分开展示，不会并入 Run 详情或 Trace。
Run 刷新会把审计请求结果交给该调用当前的面板挂载点；旧 DOM 或旧 Run 的延迟响应不会回写。

**运行期交互**：TTY 下 stdin 是**单一通道**，按「谁在等」分派三种语义 ——
RUNNING 敲一句话回车 = 插话；等审批时回车 = 应答；等接管时回车 = 完成信号。
非 TTY 优雅降级（审批按**拒绝**处置，接管按「没有人」处置，都不挂起）。

---

## 本地验收脚本

不写单测（D-25）。验收以**可运行脚本**交付，输出可读证据供人判断，与 Spike 0 的探针形态一致。

```bash
npm run verify:delivery-retry      # 重跑审批、同路径补交与恢复
npm run verify:delivery            # 交付版本、来源、人工修订与单次执行
npm run verify:read-scope          # 读范围、失败纠正和计划止损
npm run verify:memory              # 跨项目快照、授权、压缩恢复和子任务隔离
npm run verify:conversations       # 会话、隔离、压缩、重启、回环模型请求和过时审批
npm run verify:workspace           # 构建并用真实 Chromium 验证前台，需要 Playwright Chromium 或系统 Chrome
npm run verify:budget-resume       # 同 Run 持久检查点、追加、竞态、宕机与时限
npm run verify:budget-cli          # CLI 子进程与本地回环 Provider
npm run verify:budget-workspace    # 双视图浏览器预算流程
npm run verify:long-run            # 1,000 轮、重启、压缩、分页与回放
npm run verify:long-context        # DeepSeek 形状千轮换段、取消和重启续跑
npm run verify:long-goal           # 目标千轮、两次早停与 994 页顺序读取
npm run verify:context-checkpoint  # 已配对检查点、预警与不可压缩时的硬限
npm run verify:durable-loop       # 逐项结算、拒批、插话、流中断与保护状态
npm run verify:model-accounting   # 派发前取消、回环 SDK 流未结束与用量口径
npm run verify:file-recovery      # 文件前态、目标态、离线冲突与产物复核
npm run verify:recovery-decision  # 核实编号、重启读回、过期操作与本地结束
npm run verify:subagent-resume    # 父子暂停、按原编号接续、证据隔离和缺口处置
npm run verify:checkpoint-files   # 文件快照去重、还原、链接与敏感文件边界
npm run verify:history-checkpoint # 回看当时的父子记录、独立分支和证据导入
npm run verify:goal                # 目标检查、恢复窗口、预算与人工决定
npm run verify:decision            # 两类压缩、笔记、插话、重启与分项回执
npm run verify:file-pages          # 长行续读、版本变化和低额度
npm run verify:tool-feedback       # 错误条件、未知写入、恢复和账本回读
npm run verify:input-recovery      # 输入超窗、重发计量与崩溃断点
npm run verify:goal-evidence       # 真实 Shell 结果、文件交付和辅助回执
npm run verify:goal-liveness       # 无限预算时的止损、等待与真实进展
npm run verify:goal-workspace      # 工作台设置、服务重启、白盒、同对话追问
npm run verify:all                 # 运行全部已注册脚本，每条打印可读证据与判据合计
```

| 脚本 | 挂了意味着 |
|---|---|
| `verify:runtime-regression` | 截断回复、首轮中断、批内恢复、审批、混合缺口、计量、重复拒绝、脱敏或图片元数据验证退化 |
| `verify:eval` | 错配清单、缺少提示或日志的反例通过，或零次试验被判通过 |
| `verify:endpoint-profile` | 端点能力声明没落地，换端点仍需改主循环 |
| `verify:pairing` | 消息级恢复下的批内配对代价比预估更大 |
| `verify:resume` | 恢复粒度选错了 —— 这是删掉纯 Kernel 的主要理由 |
| `verify:compact` | Compact 有实现但没真跑过 |
| `verify:persistence` | 真 `kill -9` 之后只凭 SQLite 接不上 |
| `verify:durable-loop` | 恢复后丢失插话、拒批、终态、批内结算或连续失败与重复观察保护 |
| `verify:model-accounting` | 未派发即扣调用次数、流式用量下限被当成最终值，或仅总结阶段接受无法送达的插话 |
| `verify:delivery-retry` | 拒绝重跑后无法补交、误抵消必要拒批或中间文件声明触发重复执行 |
| `verify:delivery` | 误认旧文件、遗漏修订、缺交付仍报成功、为补登记重复执行 |
| `verify:read-scope` | 越界读取、错误继承权限、失败保护和控制批次误判 |
| `verify:memory` | 未授权读写、记忆跨层泄漏、恢复时快照漂移或覆盖人工修订 |
| `verify:file-recovery` | 旧写入覆盖离线修改、同批前项重复执行、物化来源或文件验证丢失 |
| `verify:recovery-decision` | 决策与状态未一起提交、旧核实编号被接受、历史依赖 Trace 或结束必须恢复旧配置 |
| `verify:subagent-resume` | 暂停被当成取消、查询触发新请求、跨子任务读取资源、丢失用量或未处置限制 |
| `verify:checkpoint-files` | 文件快照丢失版本、覆盖已有目录、接受损坏对象或越过链接与敏感文件限制 |
| `verify:history-checkpoint` | 读取了之后的事实、混用原任务身份和预算、分支擅自执行或证据缺失 |
| `verify:budget` | 八条预算轴有一条撞不到墙，或墙钟没扣掉等待 |
| `verify:budget-resume` | 预算检查点、跨进程续跑、总结限制、授权事务或长任务保护失效 |
| `verify:budget-cli` | 默认模型、命令行预算与跨进程追加不一致 |
| `verify:budget-workspace` | 工作台或白盒的设置、预算决策、多轴与跨页提示失效 |
| `verify:long-run` | 千轮执行的计量、压缩、分页、取消或恢复失效 |
| `verify:long-context` | 带推理的工具历史无法换段、重启重复执行或缺少最后一页答复 |
| `verify:long-goal` | 两次早停与中断后，原目标、有效计划、续跑次数或分页读取顺序失真 |
| `verify:context-checkpoint` | 旧推理进入新前缀、丢失工具证据、无收益仍提交、触顶当成可追加预算 |
| `verify:crash` | 三个崩溃窗口 × 三条恢复分支有缺口 |
| `verify:drift` | 端点漂移检测或 resume 端点一致性闸门失效 |
| `verify:tools` | 边界破了，或工具声明与实现对不上 |
| `verify:subagents` | 子任务阻塞父流程、上下文串线、材料越权、取消失效、成本漏记或强杀后重复派生 |
| `verify:subagent-ui` | 子任务挤占前台、混入续聊、跨任务读取审计或无法查看独立记录 |
| `verify:skills` | 单技能或多技能点名、技能目录、披露层次、激活轨迹、资源边界或恢复版本不一致 |
| `verify:shell` | `run_shell` 的两道闸门破了（只读判定放宽 / 沙箱失效） |
| `verify:artifact` | 大结果外置取不回来，或产物验不出真假 |
| `verify:progress` | 在途进展延迟到结算、长任务被误杀、原地打转叫不停、人机通道不通 |
| `verify:processes` | 本地沙箱进程的让出、停止、超时、脱敏、跨段隔离或进程组回收失效 |
| `verify:job-lifecycle` | 串行批次越过未完操作、等待插话失效、取消未回收、恢复重放或未收取却成功 |
| `verify:ui` | ★阶段 4：Layer 2 开始推进执行语义、投影自己算数、本地通信边界破了、自动放行的正分支回退、失败的 resume 留幻影、或 RECOVERY_REQUIRED 的项看不见 |
| `verify:conversations` | 追问历史串线、投影不一致、跨次授权、重启丢失或过时操作未被拒绝 |
| `verify:workspace` | 工作台浏览器内的创建、审批、交付、追问、恢复、白盒定位或窄屏交互失效 |
| `verify:mcp` | ★ADR-0011：MCP 跑进 Runtime、默认档不保守、开放 schema 被裁剪、分页/失败分流/生命周期/resume 漂移处理失效 |
| `verify:computer` | ★ADR-0013：图像没进 `tool_result` 或无 vision 也发图、图像 token 算错、活图窗口逐张移出、坐标换算错、执行前复核 / 白名单 / 安全输入失守、失败后同批照常执行、审计落了图像字节、resume 不说「核对不了」；同批截图顶替了复核依据、审批批的应用与执行的应用不是同一个、取消之后照样投递、拖拽终点不比画面、审批只给半截文字、vision 改了照样 resume、助手重连吞掉响应；全程假驱动，不截真屏、不动鼠标 |
| `verify:cloud` | 云端 NAS 工作区与临时租约的配置、出网、审批、执行和恢复（本地替身） |
| `verify:model-audit` | 实际请求、SDK 解码 Provider 事件或独立错误没有落盘，或审计故障改变了 Run |
| `verify:dws` | 本地假 DWS 的账号/命令契约、读写审批、回执或崩溃恢复失效 |
| `verify:resource` | Resource 字节不保真、批量外置失效、二进制泄漏进模型轨道，或原样物化失去来源 |
| `verify:meeting` | 案例账本与报告不一致、审批前置条件、文件或引用隔离失效 |
| `verify:plan` | 计划更新、强制压缩、跨进程恢复或工具声明校验失效 |
| `verify:goal` | 提前收尾被放行、旧申请被复用、审批或计量被绕过、暂停后无法再次验收 |
| `verify:goal-evidence` | 把诊断、缺交付或控制操作当成有效工作，或错误拦截了实际补交 |
| `verify:goal-liveness` | 变化的申请或较长重复周期绕过止损，或把真实等待、人工恢复当作重复操作 |
| `verify:goal-workspace` | 目标创建、检查反馈、双视图重启回读、恢复或普通追问隔离失效 |
| `verify:langfuse` | 观测投影、跨段关联、采集故障隔离失效 |
| `verify:scenarios` | 三个场景不再共用同一套工具（过拟合警报） |

前台验收使用 Playwright 新建隔离的浏览器上下文。缺少 Chromium 时会尝试系统 Chrome。两者都没有时，可执行 `npx playwright install chromium`。

`verify:scenarios -- --live` 与 `verify:drift -- --live` 用真实端点跑，**花钱，不在 `verify:all` 里**。

**判据必须有判别力。** 每个新断言都要说明改坏哪一行会失败，并实际运行反例。归档评测要求文件和字节数对应。无法判断的排版保留给人工核验，不自动计为通过。显式 `-n` 和 `--live` 必须带正整数次数。

Eval 层（不复用生产结算路径，§24.1【定】）：

```bash
npm run eval:suite                 # 脚本化，不花钱，验管路（夹具→Run→manifest→grader→报告）
npm run eval:suite -- --live 5     # 真实端点跑 5 次，出 pass@1 / pass^5 / token 与时延分布
npm run eval:suite -- --endpoint deepseek
npm run eval:resource-archive      # 冻结合成 Resource Case；假 HTTP、强制 Compact、独立 grader
```

---

## 架构一句话

> 单进程、消息级持久化的 Agent Harness：主循环驱动模型与工具，端点差异以数据形式隔离在外，协议不变量 100% 由 Runtime 自持。

### 执行模型

```text
while (true) {
  ⓪ 排空 Interject 队列
  ① 编译 ContextFrame（Resource 外置 → 可恢复 Compact → 协议校验）
  ② 调模型（流式，delta 直接 yield）
  ③ 核对流和回答的完整性，无工具调用时按执行事实结算
  ④ 执行 ActionBatch（串行，每个 call 恰好一个 result）
  ⑤ 构造完整的下一个 LoopState，写明 transition.reason
}
```

**恢复走 transcript，不走状态快照。** `resume()` = 从 `RunStorePort` 读回**启动时冻结的** RunSpec
→ 读 transcript → 重建 messages ＋ 从 RUN_META 读回累计事实 → 按 §18.2 三条分支处置末尾
未配对的 tool_use → 从下一轮继续。

### 目录

```text
packages/harness-runtime/    Layer 3 全部
  src/loop/                  主循环、LoopState、Continue / Terminal、Progress Guard
  src/transcript/            消息追加与重建、逐 Action 事实 —— 恢复的唯一来源
  src/context/               ContextFrame 编译与 Compact
  src/action/                Effect 解析、Policy、批结算
  src/verification/          Verifier 与 outcome 结算
  src/model/capability/      端点能力声明的加载、冻结与漂移检测
  src/facade/                HarnessRuntime：start / resume / cancel / interject / inspect
packages/store-sqlite/       唯一允许 import node:sqlite 的地方（transcript / run / resource / artifact）
packages/testkit/            fake-endpoint-profile、fake-clock、crash-harness（真 kill -9）
eval/                        以本地工作区、独立账本、Trace 和交付记录判定结果
adapters/shape-anthropic-messages/   唯一允许 import Provider SDK 的地方
adapters/endpoint-profiles/  端点行为的**数据**形态，不是代码
tools/common/                Case 无关的通用能力面（8–9 个场景工具，7–8 个机制工具，另有子任务专用附件工具）
tools/mcp/                   通用本地 stdio MCP 客户端；配置、生命周期、工具桥接与 handler
tools/computer/              ★ADR-0013。本机 computer use：工具定义、坐标换算与**全部判定**（TS）
  helper/                    Atlas GUI Helper（Swift，只供原语：截图、窗口表、区域比对、投递事件）
tools/dws/                   本机钉钉待办、契约探测与回执核验
tools/cloud-sandbox/         按需 NAS 工作区、临时租约和出网校验
cases/meeting-actions/       Case 02 任务说明、文件范围与审批前置检查
cases/micro-cases/           append_log 与 slow_write —— **测量工具**，不是能力
apps/cli/src/compose.ts      装配、恢复检查与 RunSpec 创建
apps/cli/src/checkpoint.ts   历史决策点查询、创建独立实验分支和执行实验
apps/cli/src/subagents.ts    子任务派生、接续、领取、处置与取消
apps/cli/src/                endpoints、execution-policy、paths、system-prompts、redaction 各自管理一项规则
apps/cli/                    Composition Root ＋ 终端入口 ＋ 本地验收脚本 ＋ 一次性探针
apps/workagent-service/      ★阶段 4。Layer 2：投影 / Runtime Host / 三条人机通道 / HTTP ＋ SSE
apps/web-api.ts              浏览器和 Service 的纯类型 HTTP 契约
apps/workagent-ui/src/       Layer 1 工作台，React + TypeScript，Vite 构建到 dist/
apps/workagent-ui/public/    白盒检查器，构建时原样复制，入口 /inspector.html
```

日常 CLI 和 Web 默认装配 9 个机制工具与 8 个场景工具。有 `sandbox-exec` 的 macOS 还会装入 `run_shell` 和 `manage_process`，合计 **19** 个，其他环境合计 **17** 个。启用记忆写回再增加一个机制工具。短工具沿用每项约 180 token 的估算下限与枚举补偿，长描述和嵌套 Schema 按完整定义长度估计，取两者较大值。该分项用于本地估算和压缩规划，远端总计成功时不会重复叠加。启用 DWS、MCP、桌面或云沙箱会追加各自的工具。启用有效技能目录会增加两个机制工具，本地估算计入动态名称枚举。

`append_log` 和 `slow_write` 由测量夹具显式装配。恢复时会核对这两件工具的选择是否与 Run 冻结时一致，并列出当前新增或缺少的工具。历史详情仍可查看，续跑可使用原测量装配或原版本。

### ResourceRef 与可恢复 Context

`read_file` 2.0 按行读取，超长行支持切片。若 `truncated=true`，将 `nextStartLine`、`nextLineOffset`、`sourceHash` 分别传给 `start_line`、`line_offset`、`source_hash`。每页保留换行，行内位置相对于脱敏后的文本，直接传回游标即可。发现源字节版本改变时从头核实。单独按行定位仍可用，行内续读必须提供版本。常规多行页仍可整体外置。

升级包含新工具、`read_file` 和 `update_goal` 2.0 契约。已冻结旧工具的任务不会静默切换，若恢复报告版本或工具表不匹配，请沿用原装配或新建任务。

工具可通过类型化 `resources` 返回 UTF-8 文本或原始二进制。Runtime 对文本执行现有脱敏，
对二进制只作本地不透明字节保存，随后把稳定的 `ResourceReference` 附在 tool result 上：

- `read_resource` 分页读取文本；二进制只显示元数据，不返回 base64；
- `materialize_resource` 在批准后把 Resource 原样、原子写入 workspace，写后复读校验 SHA-256，
  并登记带 `sourceResourceRef` 的 Artifact；来源描述内容版本创建事实，不追溯改写旧版本；
- 单条 Resource 上限 8 MiB；相同字节内容寻址去重，但每次产生独立 `res_*`；
- 单条工具结果 inline 上限 8,000 token，同一 ActionBatch 累计上限 12,000 token；
- ResourceRefs 元数据本身超限时也会外置成可分页恢复的索引，不让大量小资源绕过预算；
- `fetch_url` 流式读取，越过 8 MiB 立即取消；HTML 转换后的 Resource 使用 Markdown MIME 与文件名；
- Compact 先把移出的已脱敏工具结果与 JSON 恢复索引持久化，再以一条包含
  summary + kept snapshot 的 boundary 原子提交；旧摘要再次移出时由索引链保留恢复入口。
  Store 失败会以 `CONTEXT_MATERIALIZATION_FAILED` 终止，原 Context 不被替换。

这条管道只保证证据可恢复、可原样落盘；它不引入 Planner、任务级 Completion Gate，
也不把任何站点、正文选择或目录规则写进生产 Runtime。

### 边界检查

```bash
npm run verify:tools      # A 段机械跑完整表，别手工 grep（表在 apps/cli/src/verify/boundaries.ts）
```

| # | 规则 |
|---|---|
| 1 | Provider SDK 只在形状适配器里 |
| 2 | 端点名不进 Runtime 代码 |
| 3 | 主循环不读端点声明 |
| 4 | Runtime Core 不 import 任何工具实现 |
| 5 | `node:sqlite` 只在 `packages/store-sqlite/` |
| 6 / 6b | Runtime 与适配器不得依赖工具包；**通用工具不得依赖任何 Case 包** |
| 7 | 阶段 3.5：沙箱与命令解析不得进 Runtime / 适配器 |
| 8 | ★阶段 4：**UI 不得依赖任何后端模块**（检查源码、依赖清单和共享 HTTP 契约） |
| 9 | ★阶段 4：**Layer 2 不得推进执行语义**（不写状态、不起循环、不结算 outcome） |
| 10 | ★阶段 4：**模型产出不得走 `innerHTML`** |
| 11 | ★阶段 4 收口：**界面不得用内联 `style` 属性** —— 它会被自己的 CSP 静默丢弃，八条预算轴曾因此全部渲染成满格 |
| 12 | ★ADR-0011：**MCP 客户端不得进 Runtime / 适配器**；协议与进程管理属于工具域 |
| 13 | ★阶段 4：界面高度不得用“视口减写死常数”计算；MCP notice 让顶栏换行后该假设会失效 |
| 14 | Resource / Context 生产模块不得含合成归档 Eval 的站点、目录或固定数量语义 |
| 15 | ★ADR-0013：**屏幕与输入（驱动、助手、坐标换算）不得进 Runtime / 适配器**；Runtime 只认识「模型可见的图像资源」 |
| 16 | 云沙箱客户端、NAS 工作区和租约协议只在工具侧实现 |

前两条是研究问题「端点差异能否被完全挡在主循环之外」的机械判据。
判据要区分**注释、类型定义与真实依赖** —— 这些文件里到处在引用规则本身，
所以照抄原始 grep 命令会假红，权威形态是 `verify:tools` A 段（它过滤注释行，
扫描路径错误时直接失败，并对第 6b 条注入实际 Case 导入）；MCP 边界的判别力由 `verify:mcp` A 段验证，
阶段 4 的 UI 边界由 `verify:ui` A 段验证。

第 7 条与第 4 / 6 条同源但形态不同：`run_shell` 的诱惑不是 import 工具包，
而是把命令解析和沙箱 profile 生成搬进 `packages/harness-runtime/src/action/` ——
那里本来就叫 effect-resolver。搬进去之后 Runtime 就认识 shell 了，
而第 4 / 6 条**一条都抓不到**（它没有 import 任何工具包）。

---

## 已知限制

| 限制 | 何时解决 |
|---|---|
| 二进制 Resource 不做文本扫描，按不透明本地字节保存 | 事件明确记录 `OPAQUE_BINARY_NOT_TEXT_SCANNED`；只允许批准后原样物化 |
| 基于进展的「还活着」判定（进展是批结算时才排空的） | 需先把工具执行改成 generator |
| Web 入口同时只允许一个前台 Run（接管/提问通道不带 runId） | 一个前台可派生多个隔离子任务，子任务不接人机通道 |
| 恢复不能接上供应商已中断的流，未确认请求的最终费用可能高于本地统计 | 核对未确认次数与供应商用量，按需决定是否续跑 |
| 历史分支只能还原当时已经采集的文件，不会撤销外部写入或继承子任务句柄 | 在独立实验目录复现，外部状态另行核实 |
| MCP 仅支持本地 stdio；resources/prompts/OAuth 与远程传输未实现 | 出现真实服务器需求时扩协议面 |
| MCP resource link 只保留链接元数据，不主动拉取链接目标 | 出现需要递归获取的真实服务器需求时再扩协议面 |
| MCP 登录态、cwd 与磁盘残留位于 transcript/workspace 边界之外 | 保持显式提示；需要会话身份与清理需求时再建机制 |
| Eval Inspector 独立视图（Trace Inspector 已做） | 评测阶段有多份报告要横向比时 |
| 对话只带入有界历史，当前项目任务列表每次读取完整元数据 | 如需超长对话记忆或大规模历史检索再评估摘要与增量索引 |
| 桌面逐笔审批后的焦点恢复、完整输入展示尚缺真实桌面复验 | 需要人在场使用逐次审批 |
| 无进展检测可能漏掉纯观察或长于三批的循环。长任务无累计预算兜底，需留意用量 | 需要更稳定的状态观察 |
| 会后跟进使用同名查重，不保证语义相近的标题去重和跨客户端原子性 | 每笔审批核实，未知写入人工对账 |
| computer use 只支持主显示器、前台模式（会抢桌面）；思考档位遵循所选端点的能力声明 | 有真实需求时 |

当前限制以本表和可执行验收为准；已经删除的阶段清单不再作为索引。

---

## 文档

| 文档 | 作用 |
|---|---|
| [CLAUDE.md](CLAUDE.md) | 面向协作的工程说明，**最常读的那份** |
| [Atlas 持久化与历史检查点](sxw_aicoding/架构设计/Atlas持久化与历史检查点.md) | 日常恢复与独立分支实验的边界、命令和验证 |
| [Atlas 隔离子任务](sxw_aicoding/架构设计/Atlas隔离子任务.md) | 子任务权限、父子暂停、结果领取与缺口处置 |
| [架构设计 V05](sxw_aicoding/架构设计/历史归档/WorkAgent架构设计_V20260823_05.md) | 历史设计基线；现行行为以源码、本文和验收为准 |
| [上位基线 v0.4](sxw_aicoding/方案讨论/历史归档/WorkAgent目标定位与技术架构三次对焦讨论进展.md) | 历史目标与原则，用于理解设计来路 |
| [历史 ADR](sxw_aicoding/ADR/历史归档/) | ADR-0001…0015 及模板；保留决策背景，不冒充现行目录 |
| `sxw_aicoding/代码评审/` | 按日期分目录 |
| `spikes/s0-provider-protocol/` | 一次性探针，已完成，不进主干依赖 |

代码里的实测数字（每工具 180 token 固定开销、每请求底数 5、`count_tokens` 0.00% 误差、
缓存严格前缀等）都来自 Spike 0 的 75 份原始证据，注释中标注了出处。

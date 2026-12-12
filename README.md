# WorkAgent

自建生产级 Agent Harness。学习导向，个人使用。

**2026-12-12 · 阶段 4 已开展第二个办公案例。** 多模型 CLI 与白盒界面共用消息级恢复、预算、审批、交付验证和进展检查。可选工具包括 MCP、桌面、一次性云沙箱及本机钉钉。Case 02 用会后行动项验证更正、查重、拒批和未知写入，见下方使用说明。

历史实测覆盖百炼、DeepSeek、跨进程恢复、Web 多轮任务、浏览器、真实桌面键盘操作和云沙箱。范围和限制见[10 月集成报告](sxw_aicoding/验收报告/2026-10-16-Atlas集成fcsandbox全量验收报告.md)。下文列出的日常回归使用本地替身。

---

## 快速开始

```bash
npm install
npm run typecheck

npm run ui        # 白盒界面：打印一个带会话 Token 的 loopback URL，用浏览器打开
npm run dev -- --task "看看根目录里有什么，然后写一份 summary.txt"   # 终端入口
```

两个入口是**同一套装配**：同一个 `compose()`、同一份工具集、同一个自动放行档位、
同一个库、同一个 trace 文件。差别只有一个 —— **「人在哪」**。

左上角可以**选目录、新建 / 切换工作空间**（一个 workspace 一套存储；跨 workspace
恢复旧 Run 会被 Runtime 的一致性闸门拒绝 —— 换根意味着后续所有相对路径的读写
都会落到另一个目录）。

界面默认视图不是聊天气泡，是**一次 Run 的解剖**：时间线（两条轨道按统一序列合并）／
逐轮解剖（帧构成 · usage · stopReason · 具名迁移）／预算八轴／产物（含第二层验证）／
Trace（原始 JSONL 按段分组）／恢复（§18.2 三条分支的命中次数与决策按钮）。

需要根目录 `.env` 提供百炼 Anthropic 形状的凭证（已 gitignore）：

```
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

在「新任务 → 本次任务模型」选择百炼或 DeepSeek。每个端点展示根 `.env` 配置的一个模型，运行 `npm run ui` 时默认选中百炼，运行 `npm run ui -- --endpoint deepseek` 时默认选中 DeepSeek。提交成功后表单恢复到服务默认项。选择器下方显示本次所选模型的声明 ID、可信度和已知限制。已创建的 Run 会保存自己的模型，服务重启后点击恢复仍使用原端点和原模型。配置改动在重启服务后生效；原配置不可用时，恢复会提示原因。

`GET /api/state` 的 `service.modelOptions` 提供候选项和不可用原因。`POST /api/runs` 可传 `"modelSelection": {"endpoint": "deepseek", "modelId": "deepseek-flash"}`，省略时使用服务默认项。

运行 `npm run verify:ui -- --models` 可单独验证 Web 模型选择、恢复、插话和桌面审批。脚本使用本地模拟端点、临时工作区和假桌面驱动。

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

MCP 工具档位只能来自人写的配置，不读取服务器自述的 `annotations`；未配置的工具一律落到
最保守的 `execute`：

| 档位 | 含义 |
|---|---|
| `read` | 只读、幂等、自动放行；工具主动报错时记 `NO_EFFECT` |
| `execute`（默认） | 非只读、非幂等、逐次审批；失败可能记 `UNKNOWN` |

> **启用 MCP 配置就是向其中的 `command` 授予宿主用户级代码执行权。** MCP 进程在任何
> Run 和审批之前启动，不受 Atlas 的沙箱或 workspace 边界约束。逐次审批只约束模型请求的
> 某一次 `tools/call`，不是 MCP server 自主行为的安全边界。

浏览器任务推荐使用 `npm run ui`：Service 在多个 Run 和 workspace 切换之间复用同一个 MCP
进程。相应代价是 MCP 的 cwd 固定在 Service 启动时的 workspace；切换 workspace 后，MCP
写出的相对路径文件仍落在原目录。CLI 会在单次命令结束时关闭 MCP。当前工具结果通道只接文本；
image/resource 块不会进入上下文，但会明确提示模型发生了丢弃。

### 本机钉钉待办（DWS CLI）

在运行 Atlas 的 Mac 上登录 DWS。用 `command -v dws` 取得可执行文件绝对路径，用 `dws profile list -f json` 取得目标组织和用户的精确 `profile`。首个验收版本为 v1.0.69。将下面三个字段写到仓库的 `.workagent-state/dws.json`，也可通过 `--dws-config <path>` 为 CLI 或 Web 服务指定配置。

```json
{
  "binaryPath": "/absolute/path/to/dws",
  "profile": "<corpId>:<userId>",
  "mode": "read"
}
```

缺省关闭。启动时查本地版本、账号及已启用命令的契约。`read` 可查询本人今天到期的待办和本人全部未完成待办，例如“查询我今天到期的钉钉待办，在当前工作区生成 Markdown 摘要”。`read-write` 再开放给自己创建待办，支持带时区的截止时间。改配置后重启服务。一个服务使用一个钉钉账号，可切换本地工作区。恢复旧 Run 需要匹配原账号、工具集及二进制版本。

DWS 在宿主机使用已登录的身份。这些专用工具约束自身调用，通用 shell 继续执行原审批与沙箱策略。任务 ID、标题、截止时间和状态可进入当前模型与本地请求审计。每次创建都有独立的确认卡，AUTO 模式也要人工批准。远端可能已创建而结果不明时，Run 显示 `RECOVERY_REQUIRED`，依据任务 ID 或钉钉客户端实际状态核实，再从 CLI 或 Web 选择继续或取消。继续不会重新提交旧的创建。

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

Web 要勾选「会后跟进 · 钉钉待办」，勾选后可预览固定的任务说明。预设只在 DWS 读写模式和沙箱开启时可用。切换工作区后重新选择。API 提交时传 `meeting: true` 和从 `GET /api/state` 读取的 `activeWorkspaceId`，省略自由文本。工作区变化返回 HTTP 409，防止旧标签页提交到其他目录。普通自由文本任务仍使用完整的日常工具表。

预设只允许读这四个文件、写后两份产物，只能取回本 Run 的资源。Shell、桌面、云沙箱、MCP 不进入该 Run。Web 服务已配置的 MCP 进程仍会在服务启动时运行。计划须先核验，拟新增行格式为 `- [ ] 标题 | 2027-01-18T16:00:00+08:00`，无截止时间用「无」。审批不接受同批多笔、同一 Run 已拒绝的标题或与计划不符的时间。清单查询失败后，本次跟进停止创建。受限装配还会检查同名项，另一客户端仍可能在最后的查询与创建之间并发写入。恢复时沿用原模型、DWS 和预设，CLI 使用 `npm run meeting -- --workspace ... --dws-config ... --resume <runId>`。遇到 `RECOVERY_REQUIRED` 先人工核对远端，再决定继续或中止。

纪要与更正需要读全，同一文件的分页必须来自相同字节版本。审批前及应答返回时都会重新核对这两份文件和已登记的计划。等待期间如有修改，该笔不会提交。请先重新阅读改动、更新计划再申请。超长行被截断时需要先拆行。升级前的读取记录若缺少版本摘要，也需要重新读取材料。

### 长任务与本机 Langfuse

`update_plan` 保存当前目标、约束、修改原因和分组步骤。压缩与恢复保留最近一份有效计划。审批、真实副作用与产物核验仍然独立。对连续重复的 1 至 3 批动作，第二次完整重复提醒更换策略，第三次停止。只读观察使用正文摘要或资源哈希，纯外部观察仍由预算兜底。

本机项目的 `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` 保存在 Git 忽略的 `.workagent-state/langfuse.local.env`，只允许回环地址。默认关闭。显式开启后，CLI 和 Web 在本地 Trace 段结束时发送 OTLP 摘要。使用 `--no-trace` 时 CLI 不导出。任务原文、审批理由、工具参数、文件内容和原始调用审计均留在导出范围外。进程强杀时可能没有远端尾段，恢复以 SQLite 为准。

```bash
WORKAGENT_LANGFUSE=1 npm run ui -- --dws-config .workagent-state/dws.local.json
npm run verify:langfuse -- --live
```

详见[可靠性计划](sxw_aicoding/可靠性/实施计划.md)、[案例设计](sxw_aicoding/可靠性/Case02.md)、[验收记录](sxw_aicoding/可靠性/验收记录.md)和[观测配置](sxw_aicoding/可靠性/观测与评测.md)。

### 两条档位轴（ADR-0012）

它们**正交**，各有一个参数，CLI 与界面同一套。

```bash
--approval confirm|default|auto     # 审批：要不要停下来问人
--sandbox  on|off                   # 执行：跑起来能碰到什么
```

| `--approval` | 含义 |
|---|---|
| `default`（默认） | **自动放行** workspace 内、非 IRREVERSIBLE 的写；不可逆操作与 EXECUTE 仍逐次问 |
| `confirm` | 每一个**需要审批的**操作都问（不做有限自动放行）。注意读操作与 `fetch_url` 在任何档位下都不问 —— 那是决 3 的设计，换来的是三条护栏 |
| `auto` | 一般操作自动批准；需要逐次人工确认的操作（如创建钉钉待办）仍询问，Policy 和沙箱边界仍生效 |

| `--sandbox` | 含义 |
|---|---|
| `on`（默认） | `run_shell` 只能写 workspace 与本次调用的 `$TMPDIR`；**越界写由 Policy 直接拒绝** |
| `off` | 无沙箱：可写任意路径、可联网、越界写改为走审批。**凭证读禁与 env 白名单仍在** |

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

### 八条预算轴与最大 token

CLI 和 Service 启动参数可以覆盖新 Run 的默认预算；白盒界面的“新任务 → 预算”可以继续做
逐 Run 覆盖：

```bash
--max-turns <整数>
--max-wallclock <毫秒>
--max-total-wallclock <毫秒>
--max-model-calls <整数>
--max-tool-calls <整数>
--max-billed-input-tokens <整数>
--max-output-tokens <整数>
--max-consecutive-failures <整数>
```

未覆盖时采用以下生产默认值；`maxTotalWallClockMs` 刻意没有默认值，因为它包含进程停机时间：

| 预算轴 | 默认值 |
|---|---:|
| turns | 20 |
| active wall-clock | 600,000 ms |
| total wall-clock | 不设置 |
| model calls | 40 |
| tool calls | 100 |
| billed input tokens | 1,500,000 |
| output tokens | 200,000 |
| consecutive failures | 3 |

除 consecutive failures（只设硬限制，避免小整数阈值产生噪音）外，所有已设置轴在 80% 时
发软提醒；各轴到 100% 时触发硬限制。

例如：

```bash
npm run ui -- --max-turns 40
npm run dev -- --max-turns 40 --max-output-tokens 300000 --task "抓取网页并整理结果"
```

所有值必须是大于 0 的整数，非法参数会在服务或 Run 启动前失败。合并顺序是
`DEFAULT_BUDGETS ← 启动参数 ← 本次 Run 覆盖`，最终预算随 RunSpec 冻结。因此，给
`--resume` 同时传一个更大的 `--max-turns` 不能挽救已经撞墙的旧 Run；resume 仍使用原预算。

> `--max-output-tokens` 限制的是**整个 Run 累计产生的输出 token**，不是单次模型请求里的
> Anthropic `max_tokens`。单次请求的输出预留目前仍由 Context Policy 决定，没有独立 CLI 参数。

### 其余入口

```bash
npm run dev -- --list-runs                        # 库里有哪些 Run
npm run dev -- --resume <runId>                   # 接上一个没跑完的 Run
npm run dev -- --resume <runId> --recovery-decision CONTINUE --recovery-note "已人工确认"
npm run dev -- --endpoint deepseek --task "..."   # 换对照端点（受枚举约束，拼错立刻失败）
npm run dev -- --mcp-config ./my-mcp.json --task "..."  # 使用其他 MCP 配置
```

`--workspace <path>` 指定工作目录（默认 `.workagent-workspace`）；
`--db <path>` 指定 SQLite 库（默认 `<workspace>/.workagent/runs.db`）；
`--trace <file>` 指定事件流落盘位置（默认按 runId 定名，resume 续写同一文件），`--no-trace` 关闭。

CLI 与 Web 的每次模型推理还会默认写一份敏感调用审计：
`<workspace>/.workagent/model-invocations/<runId>/<invocationId>.jsonl`。它包含实际请求 body、
SDK 解码后的 Provider 事件、独立的流内错误和规范化结果，不含认证头/API key，
也不受 `--no-trace` 影响。SDK 的 ping 不记录，SSE error 进入 `provider_error`；
这里不承诺 wire-level 字节还原。
这些文件不得提交或随意分享；`count_tokens` 与 EVAL 不采集。
Web 界面的「逐轮解剖」会按每次 `invocationId` 显示查看入口；只有展开某次调用时，
才从受本地会话 Token 保护的单调用接口读取该文件。实际请求体、派生的上下文阅读视图、
Provider 原始事件与 Runtime 结果彼此分开展示，不会并入 Run 详情或 Trace。
Run 刷新会把审计请求结果交给该调用当前的面板挂载点；旧 DOM 或旧 Run 的延迟响应不会回写。

**运行期交互**：TTY 下 stdin 是**单一通道**，按「谁在等」分派三种语义 ——
RUNNING 敲一句话回车 = 插话；等审批时回车 = 应答；等接管时回车 = 完成信号。
非 TTY 优雅降级（审批按**拒绝**处置，接管按「没有人」处置，都不挂起）。

---

## 23 条验收脚本

不写单测（D-25）。验收以**可运行脚本**交付，输出可读证据供人判断，与 Spike 0 的探针形态一致。

```bash
npm run verify:all                 # 23 条脚本；每条打印可读证据与判据合计
```

| 脚本 | 挂了意味着 |
|---|---|
| `verify:endpoint-profile` | 端点能力声明没落地，换端点仍需改主循环 |
| `verify:pairing` | 消息级恢复下的批内配对代价比预估更大 |
| `verify:resume` | 恢复粒度选错了 —— 这是删掉纯 Kernel 的主要理由 |
| `verify:compact` | Compact 有实现但没真跑过 |
| `verify:persistence` | 真 `kill -9` 之后只凭 SQLite 接不上 |
| `verify:budget` | 八条预算轴有一条撞不到墙，或墙钟没扣掉等待 |
| `verify:crash` | 三个崩溃窗口 × 三条恢复分支有缺口 |
| `verify:drift` | 端点漂移检测或 resume 端点一致性闸门失效 |
| `verify:tools` | 边界破了，或工具声明与实现对不上 |
| `verify:shell` | `run_shell` 的两道闸门破了（只读判定放宽 / 沙箱失效） |
| `verify:artifact` | 大结果外置取不回来，或产物验不出真假 |
| `verify:progress` | 长任务被误杀、原地打转叫不停、人机通道不通 |
| `verify:ui` | ★阶段 4：Layer 2 开始推进执行语义、投影自己算数、本地通信边界破了、自动放行的正分支回退、失败的 resume 留幻影、或 RECOVERY_REQUIRED 的项看不见 |
| `verify:mcp` | ★ADR-0011：MCP 跑进 Runtime、默认档不保守、开放 schema 被裁剪、分页/失败分流/生命周期/resume 漂移处理失效 |
| `verify:computer` | ★ADR-0013：图像没进 `tool_result` 或无 vision 也发图、图像 token 算错、活图窗口逐张移出、坐标换算错、执行前复核 / 白名单 / 安全输入失守、失败后同批照常执行、审计落了图像字节、resume 不说「核对不了」；同批截图顶替了复核依据、审批批的应用与执行的应用不是同一个、取消之后照样投递、拖拽终点不比画面、审批只给半截文字、vision 改了照样 resume、助手重连吞掉响应；全程假驱动，不截真屏、不动鼠标 |
| `verify:cloud` | 云沙箱的配置、出网约束、审批、执行或恢复观察失效（本地假池） |
| `verify:model-audit` | 实际请求、SDK 解码 Provider 事件或独立错误没有落盘，或审计故障改变了 Run |
| `verify:dws` | 本地假 DWS 的账号/命令契约、读写审批、回执或崩溃恢复失效 |
| `verify:resource` | Resource 字节不保真、批量外置失效、二进制泄漏进模型轨道，或原样物化失去来源 |
| `verify:meeting` | 案例账本与报告不一致、审批前置条件、文件或引用隔离失效 |
| `verify:plan` | 计划更新、强制压缩、跨进程恢复或工具声明校验失效 |
| `verify:langfuse` | 观测投影、跨段关联、采集故障隔离失效 |
| `verify:scenarios` | 三个场景不再共用同一套工具（过拟合警报） |

`verify:scenarios -- --live` 与 `verify:drift -- --live` 用真实端点跑，**花钱，不在 `verify:all` 里**。

**判据必须有判别力。** 一条永远成立的断言不是判据，是装饰 —— 这是收口批的主要教训：
84 条全绿里有 4 条什么都没测（详见 CLAUDE.md「收口修复批次」）。新增判据要能指出
「改坏哪一行会让它翻红」，并在实施时真跑一次。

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
  ③ 无 tool call → 结算 outcome，具名 Terminal 退出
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
tools/common/                Case 无关的通用能力面（8–9 场景 ＋ 6 机制工具）
tools/mcp/                   通用本地 stdio MCP 客户端；配置、生命周期、工具桥接与 handler
tools/computer/              ★ADR-0013。本机 computer use：工具定义、坐标换算与**全部判定**（TS）
  helper/                    Atlas GUI Helper（Swift，只供原语：截图、窗口表、区域比对、投递事件）
tools/dws/                   本机钉钉待办、契约探测与回执核验
tools/cloud-sandbox/         一次性云沙箱租约和出网校验
cases/meeting-actions/       Case 02 任务说明、文件范围与审批前置检查
cases/micro-cases/           append_log 与 slow_write —— **测量工具**，不是能力
apps/cli/                    Composition Root ＋ 终端入口 ＋ 23 条验收脚本 ＋ 一次性探针
apps/workagent-service/      ★阶段 4。Layer 2：投影 / Runtime Host / 三条人机通道 / HTTP ＋ SSE
apps/workagent-ui/public/    ★阶段 4。Layer 1：**没有 src/、没有构建、没有一行 import**
```

日常 CLI 和 Web 默认装配 6 个机制工具与 8 个场景工具。有 `sandbox-exec` 的 macOS 还会装入 `run_shell`，合计 **15** 个，其他环境合计 **14** 个。按仓内每工具约 180 token 的估算，两档分别约为 2700 和 2520 token。启用 DWS、MCP、桌面或云沙箱会追加各自的工具。

`append_log` 和 `slow_write` 由测量夹具显式装配。恢复时会核对这两件工具的选择是否与 Run 冻结时一致，并列出当前新增或缺少的工具。历史详情仍可查看，续跑可使用原测量装配或原版本。

### ResourceRef 与可恢复 Context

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

### 边界 grep：编号 1…15、共 16 条规则（有机械判据）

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
| 8 | ★阶段 4：**UI 不得依赖任何后端模块**（它是浏览器资源，边界因此是物理的） |
| 9 | ★阶段 4：**Layer 2 不得推进执行语义**（不写状态、不起循环、不结算 outcome） |
| 10 | ★阶段 4：**模型产出不得走 `innerHTML`**（审批面板是 EXECUTE 唯一的人工边界） |
| 11 | ★阶段 4 收口：**界面不得用内联 `style` 属性** —— 它会被自己的 CSP 静默丢弃，八条预算轴曾因此全部渲染成满格 |
| 12 | ★ADR-0011：**MCP 客户端不得进 Runtime / 适配器**；协议与进程管理属于工具域 |
| 13 | ★阶段 4：界面高度不得用“视口减写死常数”计算；MCP notice 让顶栏换行后该假设会失效 |
| 14 | Resource / Context 生产模块不得含合成归档 Eval 的站点、目录或固定数量语义 |
| 15 | ★ADR-0013：**屏幕与输入（驱动、助手、坐标换算）不得进 Runtime / 适配器**；Runtime 只认识「模型可见的图像资源」 |

前两条是研究问题「端点差异能否被完全挡在主循环之外」的机械判据。
判据要区分**注释、类型定义与真实依赖** —— 这些文件里到处在引用规则本身，
所以照抄原始 grep 命令会假红，权威形态是 `verify:tools` A 段（它过滤注释行，
并对第 6b 条做 canary 注入实测）；MCP 边界的判别力由 `verify:mcp` A 段验证，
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
| `requiredCapabilities` 逐工具零消费 | bugfix 阶段接授权层，或删掉 |
| Web 入口同时只允许一个前台 Run（接管/提问通道不带 runId） | 需先扩 Runtime 侧接口，等真实并发场景 |
| MCP 仅支持本地 stdio；resources/prompts/OAuth 与远程传输未实现 | 出现真实服务器需求时扩协议面 |
| MCP resource link 只保留链接元数据，不主动拉取链接目标 | 出现需要递归获取的真实服务器需求时再扩协议面 |
| MCP 登录态、cwd 与磁盘残留位于 transcript/workspace 边界之外 | 保持显式提示；需要会话身份与清理需求时再建机制 |
| Eval Inspector 独立视图（Trace Inspector 已做） | 评测阶段有多份报告要横向比时 |
| Session 与配置管理（尚无跨 Run 的 Session） | 有真实多轮会话需求时 |
| 桌面逐笔审批后的焦点恢复、完整输入展示尚缺真实桌面复验 | 需要人在场使用逐次审批 |
| 纯观察和长于三批的循环依靠预算兜底，画面噪声可能掩盖重复 | 需要更稳定的状态观察 |
| 会后跟进使用同名查重，不保证语义相近的标题去重和跨客户端原子性 | 每笔审批核实，未知写入人工对账 |
| computer use 只支持主显示器、前台模式（会抢桌面）；不发送思考参数（阶段 0 的 qwen 10/10 是关闭思考测的） | 有真实需求时 |

当前限制以本表和可执行验收为准；已经删除的阶段清单不再作为索引。

---

## 文档

| 文档 | 作用 |
|---|---|
| [CLAUDE.md](CLAUDE.md) | 面向协作的工程说明，**最常读的那份** |
| [架构设计 V05](sxw_aicoding/架构设计/历史归档/WorkAgent架构设计_V20260823_05.md) | 历史设计基线；现行行为以源码、本文和验收为准 |
| [上位基线 v0.4](sxw_aicoding/方案讨论/历史归档/WorkAgent目标定位与技术架构三次对焦讨论进展.md) | 历史目标与原则，用于理解设计来路 |
| [历史 ADR](sxw_aicoding/ADR/历史归档/) | ADR-0001…0015 及模板；保留决策背景，不冒充现行目录 |
| `sxw_aicoding/代码评审/` | 按日期分目录 |
| `spikes/s0-provider-protocol/` | 一次性探针，已完成，不进主干依赖 |

代码里的实测数字（每工具 180 token 固定开销、每请求底数 5、`count_tokens` 0.00% 误差、
缓存严格前缀等）都来自 Spike 0 的 75 份原始证据，注释中标注了出处。

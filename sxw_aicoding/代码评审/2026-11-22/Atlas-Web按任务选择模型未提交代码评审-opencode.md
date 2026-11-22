# Atlas Web 按任务选择模型：未提交代码评审报告

> 评审日期：2026-11-22（Asia/Shanghai）
> 评审者：OpenCode（Claude Fable 5.2）
> 代码基线：`844ade3` 之上的未提交改动（11 个修改文件、3 个未跟踪新文件，08:50 的版本）
> 对照方案：`~/Downloads/PLAN.md`（《Atlas Web 按任务选择模型》）
> 评审约束：仅评审，不修改任何代码；本报告是唯一新增文件。

## 1. 评审结论

主链路成立：**网页选中的模型、真正收到请求的模型、恢复时使用的模型三者一致**，这一点由实跑和注入实验确认，没有发现 P1 问题。

发现 **10 个需要处理的问题：5 个 P2、5 个 P3**。P2 集中在两类：

- 两处用户可见的退化：默认端点缺配置时的启动报错变得没有指向；备用模型的启动提示从不出现。
- 验收的缺口：方案里写明的几项没有判据，其中「工作区只开一次库」和「插话路由」摘掉实现后判据照样全绿。

| 编号 | 级别 | 问题 | 证据 |
|---|---|---|---|
| MS-R01 | P2 | Web 入口默认端点缺配置时，启动报错退化成「baseUrl 不是合法 URL：」 | 探针对比 HEAD |
| MS-R02 | P2 | 备用模型的启动提示（ASSUMED 声明、上下文上限）从不出现 | 探针 |
| MS-R03 | P2 | 「工作区只开一次库」没有判据，且靠两个调用点各自记得传参 | 注入后 4 条全绿 |
| MS-R04 | P2 | 新增判据是大合取：红了读不出原因，一处故障连带翻红多条 | 注入实验 |
| MS-R05 | P2 | 方案验收表里有六项没有机械判据 | 注入实验、源码核对 |
| MS-R06 | P3 | `start` 没发事件就返回时前台槽位永久卡死（回归，当前不可达） | 模拟复现，对比 HEAD |
| MS-R07 | P3 | `compose()` 在声明没有 vision 时静默不装 GUI 工具 | 探针 |
| MS-R08 | P3 | 备用端点被禁用的真实原因无处可查 | 探针、源码核对 |
| MS-R09 | P3 | 契约类型方向、端点名进界面、默认端点两份来源等小偏离 | 源码核对 |
| MS-R10 | P3 | 验收脚本与文档的收尾 | 源码核对 |

## 2. 评审范围与执行边界

覆盖这批未提交改动的全部文件：

- 装配：`apps/cli/src/compose.ts`
- 服务层：`apps/workagent-service/src/` 下的 `model-catalog.ts`（新）、`run-host.ts`、`server.ts`、`workspace-hosts.ts`、`api-types.ts`
- 界面：`apps/workagent-ui/public/` 下的 `app.js`、`index.html`
- 验收：`apps/cli/src/verify/` 下的 `ui.ts`、`drift.ts`、`model-audit.ts`，以及 `fixtures/fake-provider.ts`（新）、`fixtures/web-model-catalog.ts`（新）
- 文档：`README.md`

为核对接线，另读了 Runtime 的 `facade/index.ts`、`model/capability/profile-loader.ts` 和适配器的 `credential-guard.ts`，这三处本批没有改动。

所有实跑、注入和探针都在系统临时目录里的仓库副本上做，副本用完已删除。评审前后对「`git diff HEAD` ＋ 未跟踪文件哈希」取的指纹一致，仓库内没有留下探针或注入文件。

没有调用真实模型端点，没有启动 MCP 或 GUI 助手，没有在浏览器里操作界面。

## 3. 与方案的对照

| 方案条目 | 结论 |
|---|---|
| `GET /api/state` 增加 `service.modelOptions` | 已实现，字段与方案一致 |
| 表单下拉、首次与提交后选默认、轮询保留草稿 | 已实现（读代码确认，未在浏览器里验证） |
| 顶栏标为「服务默认模型」 | 已实现；另去掉了「声明」一项，方案没提（MS-R09） |
| `POST /api/runs` 可选 `modelSelection`，校验完整组合 | 已实现，校验排在 `startRun()` 之前 |
| 配置启动时读一次；默认端点错误沿用现有启动失败行为 | 仍会启动失败，但报错内容退化（MS-R01） |
| 备用端点缺凭证、模型未登记、与 computer use 不兼容时只禁用 | 已实现，三种情况探针都确认 |
| 在 Composition Root 统一解析，浏览器只拿展示字段 | 已实现 |
| 工作区共享存储，按模型装配执行环境 | 已实现；共享存储没有判据（MS-R03） |
| `RunHost` 统一管理前台任务，取消、插话、GUI 审批路由到执行中的装配 | 已实现；插话与 GUI 审批没有判据（MS-R05） |
| 按冻结配置恢复，Trace 段首行取该段实际配置 | 已实现，有判据 |
| 验收：两个模型真正执行、重启后恢复 | 有判据，注入确认有判别力 |
| 验收：失败与并发互不干扰 | 部分有判据（MS-R05） |
| 验收：界面与回归、反向故障注入 | 作者注明的 4 处注入都能复现翻红；界面行为没有判据 |

## 4. 详细问题

### MS-R01 · [P2] Web 入口默认端点缺配置时，启动报错没有指向

**定位**：[model-catalog.ts](../../../apps/workagent-service/src/model-catalog.ts) 28 行；[compose.ts](../../../apps/cli/src/compose.ts) 1046–1051 行。

**问题**：`ModelCatalog` 对所有端点一律用 `readConfig(false, …)`，绕过了 `readEndpointConfig(true)` 那条指名环境变量的报错。默认端点缺 baseUrl 时，先撞上的是 `assertProfileMatchesEndpoint`。

**探针结果**：

```text
HEAD  默认端点缺凭证 → 根 .env 缺少 dashscope_base_url_Anthropic / dashscope_api_key。
                        主力端点是百炼 Anthropic 形状（D-16）。
本批  缺 baseUrl＋apiKey → baseUrl 不是合法 URL：
本批  只缺 apiKey        → 端点 ep_bailian_anthropic 没有可用凭证。检查 .env 是否被正确加载。
```

**影响**：根 `.env` 没配或变量名写错时，`npm run ui` 只打印「服务运行失败：baseUrl 不是合法 URL：」，冒号后面是空的。方案第 1 节要求默认端点配置错误时沿用现有启动失败行为。CLI 入口不受影响。

**修复方向**：默认端点走 `readConfig(true, …)`，并补一条判据钉住报错里出现环境变量名。

### MS-R02 · [P2] 备用模型的启动提示从不出现

**定位**：[run-host.ts](../../../apps/workagent-service/src/run-host.ts) 404 行；[compose.ts](../../../apps/cli/src/compose.ts) 1078–1106 行；[main.ts](../../../apps/workagent-service/src/main.ts) 269 行。

**问题**：`notices` 是每套装配各算一份的，内容包括 ASSUMED 声明警告、上下文上限和配额提示。`info()` 只取默认那套，终端启动时也只打默认那套。

**探针结果**（真实 `.env`，默认端点设为 DeepSeek）：

```text
compose(bailian) 的 notices：端点能力声明 epcp_bailian_anthropic_qwen38flash_assumed_v1 的
                              confidence=ASSUMED，其字段未经实测……
RunHost.info().notices：     只有 DeepSeek 那一条
```

**影响**：README 承诺 ASSUMED 声明「会在启动信息中明确提示」。现在只要它是备用模型，就能被选中执行，而终端和界面从头到尾没有这条提示。上下文硬限同理：顶栏说的是默认模型的数，备用模型实际用的是另一个。

**修复方向**：与端点相关的提示在目录准备阶段就能算出。随 `modelOptions` 逐项带出，选中时显示；终端启动时逐项打印。

### MS-R03 · [P2] 「工作区只开一次库」没有判据，且靠调用点记得传参

**定位**：[run-host.ts](../../../apps/workagent-service/src/run-host.ts) 235–244、884、912 行。

**问题**：备用装配是否复用默认装配的 SQLite 连接，取决于 `startRun()` 和 `resumeRun()` 两个调用点各自传入 `this.defaultEnvironment.db`。

**注入结果**：摘掉 `environment()` 里的 `sharedDb` 一行，`verify:ui --models` 4 条全绿。

**影响**：摘掉之后备用模型另开一个连接，`close()` 只关默认那个。库是 `:memory:` 时两套装配各用各的库，备用模型起的 Run 在列表和详情里都查不到。方案第 2 节第 2 条专门写了这一项，包括 `:memory:` 的情形。

**修复方向**：

- `environment()` 内部自己取默认装配的连接，不由调用方传。
- 判据用 `:memory:` 库起一个备用模型的 Run，再经默认装配读回。现有 `storageOverride` 用的就是 `:memory:`。

### MS-R04 · [P2] 新增判据是大合取，红了读不出原因

**定位**：[ui.ts](../../../apps/cli/src/verify/ui.ts) 393–468 行；[drift.ts](../../../apps/cli/src/verify/drift.ts) 430–431 行。

**问题**：4 条判据合计约 25 个合取项，只打印 2 行 `fact`。判别力是有的（见第 5 节），但翻红时只能看到一句判据标题。

**注入结果**：

- 让 `select()` 不比对 `modelId`：4 条全红。过期选项那次提交真的建了一个 Run，把假端点后续的应答序号全部推后一位，后面三条因此连带失败。
- 让 `startRun()` 始终用默认装配：3 条红。

**影响**：AGENTS.md 要求验收脚本打印可读证据，而不只是返回绿勾。这一段翻红时，要靠加打印重跑才能知道是哪个合取项、是不是被前一处连带的。

**其他**：

- `rejected.status !== 200` 对任何失败都成立，没有核对是「已有一个 Run 在跑」。
- `drift.ts` 的新判据没有对应的 `fact` 行，并且排在本段其余证据之前。

**修复方向**：

- 逐项打印证据：两端各自收到的 `model`、两个 Run 冻结的身份、每个 Trace header、各次 HTTP 状态与错误原文。
- 每条判据只留一个主张。
- 过期选项的检查放到独立的服务实例上，或挪到最后。

### MS-R05 · [P2] 方案验收表里有六项没有机械判据

| 方案里的验收项 | 现状 |
|---|---|
| 视觉能力不符的模型在创建前被拒 | 实现在，探针确认禁用原因是「当前桌面工具要求模型支持视觉」；没有判据 |
| 插话路由到执行中的那套装配 | 把 `interject()` 改发默认装配，4 条全绿 |
| 能力指纹变化后经 Web 恢复被拒，随后仍能建新任务 | 只有 Runtime 层的 `verify:drift` 判据；Web 层只测了「原模型缺失」那条路径 |
| 从 Web 恢复 CLI 创建的 Run | 没有判据 |
| GUI 操作审批路由到执行中的装配 | 没有判据；现有 `verify:computer` 只走默认装配 |
| 下拉只渲染一次、提交后回默认、禁用项不可选 | 没有机械判据，也没有登记「人工核对过」 |

**修复方向**：前三项补判据。后三项如果暂时不测，按本仓惯例在文档里登记为未测，不要让「全绿」把它们盖住。

### MS-R06 · [P3] `start` 没发事件就返回时前台槽位永久卡死

**定位**：[run-host.ts](../../../apps/workagent-service/src/run-host.ts) 1010–1012、1050–1055、1136–1143 行。

**问题**：HEAD 对这条路径有两层兜底：`releaseForeground()` 认 `STARTING` 哨兵，`claimForeground()` 会检查持有者是否还活着。这批把两层都拆了，`hasLiveRun()` 也改读同一个字段。

**模拟复现**（把 `runtime.start` 换成不发事件直接返回的 generator）：

```text
HEAD  hasLiveRun=false，随后正常 start 成功
本批  hasLiveRun=true，foregroundHolder="\u0000starting"，随后 start 被拒：已有一个 Run 在跑
```

**影响**：当前 `runLoop` 第一件事就是发 `RunStarted`，所以今天走不到这条路径。一旦走到，只能重启服务，切换 workspace 也会被拒。

**修复方向**：`drive()` 的 `first.done` 分支在 start 路径上按哨兵释放。

### MS-R07 · [P3] `compose()` 在声明没有 vision 时静默不装 GUI 工具

**定位**：[compose.ts](../../../apps/cli/src/compose.ts) 1052–1054、1120 行；[web-model-catalog.ts](../../../apps/cli/src/verify/fixtures/web-model-catalog.ts) 13 行。

**问题**：检查挪进 `prepareEndpoint()` 之后，`compose()` 里的条件变成了 `&& profile.vision`。`preparedEndpoint` 和 `computer` 是两个独立入参，前者如果是在不知道 `computer` 配置的情况下准备的，这里就不抛错。

**探针结果**：

```text
传 preparedEndpoint（无 vision）＋ computer=control → 未抛错，工具里没有 screenshot / computer
不传 preparedEndpoint，同样配置                     → 抛错：……没有 vision 能力，不能启用 computer use。
```

**影响**：生产接线下 `prepareEndpoint()` 已经先抛，走不到。但夹具 `loopbackModelCatalog` 传给目录的恰好是 `{}`，下一个用它写「Web × computer use」判据的人会得到一个没有 GUI 工具、也不报错的服务。

**修复方向**：`compose()` 里保留断言。

**顺带**：报错里「当前有视觉声明的模型：qwen3.8-flash、deepseek-flash」那半句被删了，CLI 用户少了一条指路信息。

### MS-R08 · [P3] 备用端点被禁用的真实原因无处可查

**定位**：[model-catalog.ts](../../../apps/workagent-service/src/model-catalog.ts) 33–41、60–65 行。

**问题**：目录把备用端点的原始错误吞掉，只留一个归类。归类落到兜底那句时，没有任何地方能看到原文；服务启动时终端也不打印模型目录。

**探针结果**：备用端点的 baseUrl 主机与声明不符时，原因显示为「端点地址、凭证或能力声明校验失败」。

**影响**：浏览器只收归类是对的。但终端属于本机用户，默认端点失败时原文本来就打在那里。备用端点失败时用户只能逐项猜。

**其他**：`forResume()` 的报错只说「在当前配置中不可用」，不带该端点被禁用的原因。方案第 2 节第 4 条要求向页面返回具体原因。

**修复方向**：启动时在终端逐项打印模型目录，不可用项带原始错误。

### MS-R09 · [P3] 契约与命名上的小偏离

- **契约类型方向**：[api-types.ts](../../../apps/workagent-service/src/api-types.ts) 392 行用内联 `import()` 引用 `model-catalog.ts` 的类型，而后者引用 `compose.ts`。该文件头的【定】要求线上契约不再导出后端类型。建议把 `ModelOption` 定义在 `api-types.ts`，目录反过来引用它。
- **端点名进界面**：[app.js](../../../apps/workagent-ui/public/app.js) 188 行写死 `bailian → 百炼`，其余一律标成 DeepSeek，第三个端点会被标错。`compose.ts` 自称是「唯一写死端点名的地方」。展示名应由服务端随选项给出。
- **默认端点两份来源**：`new ModelCatalog(defaultEndpoint)` 与 `RunHostOptions.endpoint` 各持一份，不一致时 `RunHost` 构造会抛「所选模型不可用」。
- **顶栏去掉「声明」**：方案没提。声明 ID 是 ASSUMED 状态在界面上唯一的常驻线索，与 MS-R02 叠加后，界面上看不到任何关于声明可信度的信息。
- **注释错位**：[index.html](../../../apps/workagent-ui/public/index.html) 67 行的选择器插在审批档位的注释和它注释的控件之间。

### MS-R10 · [P3] 验收脚本与文档的收尾

- `verifyModelSelection()` 排在 `banner()` 之前，没有段号；`--models` 开关没有在任何文档登记。
- [web-model-catalog.ts](../../../apps/cli/src/verify/fixtures/web-model-catalog.ts) 17 行把改写后的声明 JSON 写进被测 Run 的 workspace 根目录，模型的 `stat` 和 `list_dir` 看得到它们。
- `fake-provider.ts` 没有文件头，同目录其他夹具都有。
- README 验收表的 `verify:ui` 行、CLAUDE.md 的当前状态和判据总数没有同步（`verify:ui` 88 条，其中 4 条新增；`verify:drift` 7 条，其中 1 条新增）。

## 5. 判据判别力实测

在副本上逐个注入，跑 `verify:ui --models`（第 12 项跑 `verify:drift`）。

| # | 注入 | 结果 |
|---|---|---|
| 1 | `startRun()` 始终用默认装配（作者注明） | 3 条红 |
| 2 | `select()` 不比对 `modelId`（作者注明） | 4 条红 |
| 3 | `resumeRun()` 始终用默认装配（作者注明） | 1 条红 |
| 4 | 去掉 resume 失败时的槽位释放（作者注明） | 1 条红 |
| 5 | `cancel()` 改发默认装配的 Runtime | 2 条红 |
| 6 | Trace header 取默认装配的声明 | 2 条红 |
| 7 | 去掉 `sharedDb` | **全绿** |
| 8 | `setApprovalMode` 挪到 `startRun()` 之前 | 1 条红 |
| 9 | `interject()` 改发默认装配的 Runtime | **全绿** |
| 10 | `forResume()` 不比对 `modelId` | 全绿（Runtime 的身份闸门兜着，可接受） |
| 11 | `startRun()` 不记录前台装配 | 2 条红 |
| 12 | 摘掉 Runtime 的声明 ID 比对（作者注明） | `verify:drift` 新判据红 |

作者在注释里注明的 5 处注入全部能复现翻红。

## 6. 验证记录

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `verify:ui` | 88 ✓ / 0 ✗ |
| `verify:drift` | 7 ✓ / 0 ✗ |
| `verify:model-audit` | 19 ✓ / 0 ✗（假 Provider 抽成夹具后无回归） |
| `verify:computer` | 57 ✓ / 0 ✗ |
| `verify:tools` | 17 ✓ / 1 ✗ |

`verify:tools` 的那条红是「现行文档断链」：副本没有带上 `sxw_aicoding/`，文档里指向它的链接全部断了。这是评审环境造成的，不是这批改动的问题。A 段 17 条边界规则全部干净。

## 7. 未覆盖

- 没有跑完整的 `verify:all`，其余 14 条脚本未跑。
- 没有在浏览器里操作界面，下拉、轮询保留草稿、提交后回默认都只读了代码。
- 没有用真实端点跑两个模型。
- MS-R06 靠替换 `runtime.start` 模拟，不是自然触发。

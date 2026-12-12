# 全量源码评审：兼容逻辑与冗余（pi，2026-11-22）

## 评审口径

- **定位已变更**：本项目为个人学习 / 研究用途，不承担生产流量，**不再考虑技术历史债**。因此本评审按「当前代码只服务当前需求」这一把尺子衡量：任何"为历史数据保留的第二套规则"、"为不存在的数据准备的降级"、"有生产者无消费者的声明"、"同一规则的多个副本"，都记为冗余。
- **仅评审，不改代码。** 每条结论给出可复现的机械证据（grep / 脚本），便于独立复核。
- 评审范围：`packages/ adapters/ tools/ cases/ apps/ eval/`（`spikes/` 按仓库约定排除）。

### 使用的机械手段

| 手段 | 命令/脚本 | 用途 |
|---|---|---|
| 零引用导出扫描 | 遍历 `export function/class/const/interface/type/enum`，统计跨文件引用次数 | 找出无人 import 的导出 |
| 类型字面量零生产者扫描 | 提取 `types/*.ts` 里 `"SCREAMING_SNAKE"` / `"PascalCase"` 字面量，统计跨文件出现次数 | 找出恒不产生的枚举值 |
| 字段消费者逐个回源 | 对疑似死字段执行 `grep -rn "<field>"`，排除类型定义、fixture、注释 | 区分"声明面"与"消费面" |
| 关键结构 diff | Python 去掉 `_comment_*` 后对比 4 份 endpoint profile | 量化 profile 之间的重复度 |
| 文档/代码计数对账 | 解析 `package.json` 的 `verify:all`、`AUTHOR` 表与工具快照数组 | 找出文档漂移 |

---

## 结论摘要

**这个仓库基本没有真正的"历史兼容层"了。** `schema_version` 前向兼容、migration runner、`UNKNOWN_LEGACY` 闸门、旧存储路径覆盖、`--yolo` 别名、`isBlockClosed` 的重复实现等，都已经删干净，代码里到处是"此前……现已删除"的记录。剩余的冗余集中在四个形态：

| 编号 | 形态 | 严重度 | 主要位置 |
|---|---|---|---|
| **A** | 声明面远大于消费面（字段有生产者、无消费者） | 高 | `types/endpoint.ts`、`types/error.ts`、`types/run.ts`、4 份 profile JSON |
| **B** | 双入口重复（同一规则两份） | 中 | `apps/cli/src/main.ts` ↔ `apps/workagent-service/src/main.ts` |
| **C** | 测试旋钮与测量工具长在生产面上 | 中 | `compose.ts` 的 `ComposeOptions` / `prepareEndpoint()` / `DEFAULT_TOOLS` / `RunHost.info()` |
| **D** | 最新提交的抽象度与实际能力不匹配（1-of-N = 1） | 低（设计取舍） | `workagent-service/src/model-catalog.ts` |
| **E** | 少量"永假 / 永真"的防御分支，且无判据检验 | 低 | `tool-runtime/index.ts`、`facade/index.ts` |
| **F** | 文档与代码漂移（数字对不上） | 低（零成本可清） | `README.md`、`CLAUDE.md`、`AGENTS.md` |

---

## A. 声明面 > 消费面（最集中的冗余）

`packages/harness-runtime/src/types/endpoint.ts`（229 行）里，以下字段**有生产者（4 份 JSON profile）但没有消费者**：

| 字段 | 位置 | 证据 |
|---|---|---|
| `Endpoint` / `EndpointDataBoundary` / `status` / `credentialRef` | `endpoint.ts:210-229` | 全仓零引用。唯一的 `: Endpoint` 命中是 `apps/cli/src/verify/requirement-extraction.ts:227` 里**自己定义**的同名局部 interface |
| `EndpointCapabilityProfile.shape` | `endpoint.ts:191` | 被 `profile-loader.ts:33` 当**必填**校验，全仓零读取；`ApiShape` 的 `OPENAI_CHAT` / `OPENAI_RESPONSES` 零生产者 |
| `ProtocolEnforcement.validatesToolCallId` | `endpoint.ts:26` | 零读取（只有 fixture 赋值） |
| `.validatesToolResultOrder` | `endpoint.ts:27` | 零读取 |
| `.validatesToolDefinitionSchema` | `endpoint.ts:28` | 零读取 |
| `.validatesToolInputSchema` | `endpoint.ts:29` | 零读取 |
| `ContextCapability.cacheMatching` | `endpoint.ts:45` | 只在注释里出现，零代码读取 |
| `ContextCapability.reasoningIsServerSideStateful` | `endpoint.ts:43` | 只有 `testkit` fixture 赋值，零读取 |

> 对照：同组的 `validatesToolResultPairing`（`drift-detector.ts:101`）、`honorsDisableParallelToolCalls`（`protocol.ts:135`）、`reasoningBlockRule`（`compact.ts:82`、`protocol.ts:232/266`）、`hasExplicitBlockCloseEvent`（`client.ts:222`）、`supportsExplicitCacheBreakpoints`（`protocol.ts:97`）**都是活的**。所以这是"部分字段装饰化"，不是"整个能力声明机制没用"。

同类还有：

| 字段 | 位置 | 生产者 | 消费者 |
|---|---|---|---|
| `ErrorCategory` 的 `CAPABILITY` / `RESOURCE` / `STORAGE` | `types/error.ts:23-27` | 0（全仓无 `makeError({ category: "..." })` 使用它们） | — |
| `RunOrigin.invokedAt` | `types/run.ts:272-274` | `compose.ts:1308` 每次写 `clock.now()` | **0** |
| `AgentSpecSnapshot.version` | `types/run.ts`（`AgentSpecSnapshot`） | `compose.ts` 写死 `"0.1.0"` | **0** |

### 为什么这算冗余，而不是"给将来留的扩展位"

1. **`shape` 被 `profile-loader` 当成必填**：一个没人读的字段因此有了"让服务起不来"的权力。这是"校验仪式"，比裸字段更糟——它让人以为这条约束被使用着。
2. **`verify:endpoint-profile` 会把这些字段当"端点差异"打印出来**，读者会合理地以为它们在驱动行为。
3. 这个仓库自己的判据是"每条断言都要有判别力 / 每条闸门都要能被检验"。同样的标准套在声明上：**一个没人读的声明字段就是装饰**。

### A2. 4 份 profile JSON 可以压成 2 份

用脚本去掉 `_comment_*` 后逐字段比较：

```
deepseek-anthropic.json  vs  deepseek-anthropic-flash.json
  只在 flash 有：vision
  不同：confidence(PROBED→ASSUMED), id, modelId, observedAt,
        probeSuiteVersion, sourceEvidenceRefs
  protocol / context / tokens / errors 逐字段完全相同

bailian-anthropic.json  vs  bailian-anthropic-qwen38flash.json
  只在 3.7 有：errors, fieldEvidence, limits
  只在 3.8 有：vision
```

"两份几乎相同的快照"正是本仓反复清理的"第二份可以与另一个矛盾的事实"。按当前定位，**base profile + 覆盖（`vision` / `confidence`）**比四份并列更符合仓库自己的纪律。

### A 的处置方向

把运行时加载的 profile schema 收缩到"代码真的会分支"的那一部分（`protocol.honorsDisableParallelToolCalls`、`protocol.validatesToolResultPairing`、`context.reasoningBlockRule`、`context.hasExplicitBlockCloseEvent`、`context.supportsExplicitCacheBreakpoints`、`tokens.*`、`errors.discriminators`、`limits.*`、`vision.*`）；其余探针证据留在 `sourceEvidenceRefs` / `spikes/`，不要混进 `parseProfile()` 的必填校验里。同时删除 `Endpoint` / `EndpointDataBoundary` 与三个零生产者 `ErrorCategory` 值。

成本：要同步改 `profile-loader.ts`、4 份 JSON、`verify:endpoint-profile` / `verify:drift` 的打印项。

---

## B. 双入口重复（作者已在注释里标注「既有的重复」）

| 位置 | 内容 |
|---|---|
| `apps/cli/src/main.ts:174-186` | `VALUE_FLAGS`（13 个名字 + `...BUDGET_VALUE_FLAGS`） |
| `apps/workagent-service/src/main.ts:61-65` | 同一张表，同样 `...BUDGET_VALUE_FLAGS` |
| `apps/cli/src/main.ts:189-227` | `assertKnownArgs()`，含"带值参数必须真的带一个值"的完整注释 |
| `apps/workagent-service/src/main.ts:68-100` | 同一逻辑的第二份 |

合计约 80 行近乎逐字重复。

**已经发生的分叉**：`--computer-allow-browsers` 只在 CLI 被接受，服务入口显式拒绝（ADR-0015，理由正确）。但这条差异是**在两个副本里各写一遍**实现的，不是从一张表推出来的——下一次加边界参数时会再开一次同样的洞。

**处置方向**：把 `parse(argv, { profile: "cli" | "service" })` 收进 `compose.ts`（那里已经是"全仓唯一写死端点名的地方"，同一个理由），两个入口只声明自己私有的参数（`--task` / `--resume` / `--list-runs` vs `--port`）。

小重复（可忽略）：`truncate()` 在 `tools/common/src/exec/run-shell.ts:877` 与 `tools/cloud-sandbox/src/handler.ts:406` 各一份。

---

## C. 测试旋钮 + 测量工具长在生产面上

### C1. `ComposeOptions` 里的测试专供字段

`apps/cli/src/compose.ts:759-916` 中只被 `verify/*` 使用的字段：
`modelPortOverride`、`profileOverride`、`portOverrides`、`fetchTransport`、`disableRecoveryObservation`、`computer.handlerOptions`；
以及 `ServiceOptions.storageOverride` / `token`、`RunHostOptions.composeOverrides`。

最大的实际代价在 `prepareEndpoint()`（`compose.ts:1016-1088`）里：

```ts
if (!opts.modelPortOverride) requireEndpointFields(cfg);        // 凭证
if (!opts.modelPortOverride) {                                 // URL / 模型一致性 / 凭证去向
  ...
}
```

读这段代码必须先知道"这次是不是测试装配"，才能判断六条校验是否生效。这是"为测量装置付的可读性税"。

**注意这是权衡而非纯收益**：22k 行 verify 全部挂在这些注入点上。真要收敛，应先拆成 `compose(生产参数)` + `composeForTest(注入参数)` 两层，而不是删字段。

### C2. 测量工具进了默认生产工具面

`apps/cli/src/compose.ts:182`：`DEFAULT_TOOLS = [...commonTools, ...microCaseTools]`。

后果：`slow_write`（带 `delay_ms` 的可控慢写）与 `append_log` 出现在 `npm run dev` / `npm run ui` 的工具表里，模型看得见也能调，每个 Run 固定多付 ≈360 token。README 自己把"工具数是过拟合警报"写在架构说明里（`README.md:343`），这里正是它自己的反例：`slow_write` 对个人使用**零场景价值**。

改动成本很低：只有 3 处 verify 依赖 `DEFAULT_TOOLS` 里含测量工具（`verify/pairing.ts:686`、`verify/progress.ts:110`、`verify/shell.ts:752`），改成显式 `import { microCaseTools }` 即可。

### C3. 只读投影会构造一个一次性 RunSpec

`apps/workagent-service/src/run-host.ts:423`：

```ts
budgetDefaults: readBudgetLimits(this.defaultEnvironment.makeRunSpec("(预算探针)").budgets)
```

`makeRunSpec()` 内部会 `ids.next("rs")`。也就是说 **每次 `GET /api/state` 都在消耗 ID 并构造一份立刻丢弃的冻结快照**。正确形态是直接对 `applyBudgetOverrides(DEFAULT_BUDGETS, opts.budgetOverrides)` 的结果调 `readBudgetLimits()` —— 同一处推导，不造对象。

---

## D. 最新提交的「1-of-N = 1」抽象

`apps/workagent-service/src/model-catalog.ts`：

```ts
for (const endpoint of endpointChoices) {
  const cfg = readConfig(false, endpoint);   // 一个端点只读出一个 modelId
  ... this.options.push({ endpoint, modelId: binding.profile.modelId, ... });
}
```

`readEndpointConfig()` 的模型来源是 `.env` 的**单个键**（`dashscope_model` / `deepseek_model`），所以 `modelOptions.length` **恒等于端点数 = 2**。由此：

- `POST /api/runs` 的 `modelSelection.modelId` 完全由 `endpoint` 推出，不是独立选项；
- `ModelCatalog.select()` 里"模型选择已失效，请刷新后重新选择"实际挡的是"浏览器标签页比服务配置旧"（服务重启才换配置）；
- `ENDPOINT_SELECTIONS[*].profileByModel` 登记的 4 份 profile，同一时刻只有 2 份可达。

**这不是 bug**，但"按任务选模型"这层抽象目前只兑现了"按任务选端点"。按"学习优先、不留无用抽象"的口径有两种选择：

- **(a)** 正名为"选择端点"：请求体只留 `endpoint`，校验退化为端点枚举；
- **(b)** 保留 `modelId`，但把它的语义写清楚——它**不是选项**，而是"这次提交所基于的配置快照指纹"，用于拒绝陈旧标签页。

现状是 (a) 的实质 + (b) 的接口形状，两者混在一起，读代码的人会以为存在"一个端点多个可选模型"的能力。

---

## E. 少量"永假 / 永真"的防御分支

| 位置 | 形态 | 说明 |
|---|---|---|
| `packages/harness-runtime/src/tool-runtime/index.ts:185` `effectiveRedaction()` | `def.redaction ?? { profile: "STRICTEST" }` | `redaction` 在 `ToolDefinition` 里**必填**（`tool.ts:245`），全仓所有 tool 定义都显式声明（含 MCP / computer / cloud-sandbox 三处）。这个兜底不可达 |
| `packages/harness-runtime/src/facade/index.ts:570,698` `UNKNOWN_TOOL` 分支 | 只在"transcript 的 tool_use 名字不在**冻结**的 toolSnapshots 里"时可达 | 冻结快照就是该 Run 实际使用的那份，实际接近不可达；且 `verify:resume` / `verify:crash` **没有任何判据覆盖它** |
| `packages/harness-runtime/src/tool-runtime/index.ts:174` `typeMismatch()` default | "任何将来出现的 type：不校验，原样保留" | 为一个不存在的类型留的放行分支 |

判据：既然本仓要求"每条闸门都要能被检验"，这三处就是"没有被任何东西检验过的保险"。

---

## F. 文档与代码漂移（零成本可清）

| 文档 | 写的 | 实际 |
|---|---|---|
| `README.md:250`、`README.md:338` | 18 条验收脚本（表格只列 17 条） | `package.json` 的 `verify:all` 是 **19** 条 |
| `AGENTS.md` | 17 条验收脚本 | 19 条 |
| `README.md:343`、`CLAUDE.md:1351` | 15 个工具（9 场景 ＋ 4 机制 ＋ 2 测量） | **16**（机制是 5 个：`declare_unmet` 在 ADR-0019 加入后未回改） |
| `README.md` 已知限制 / `CLAUDE.md` | "`SESSION_MESSAGE` 至今零产出点" | 全仓已无此符号（已删除） |

---

## 看起来像冗余、其实不是（避免误伤的判别）

| 组合 | 为什么不是冗余 |
|---|---|
| `apps/cli/src/render.ts` vs `workagent-service/src/projection.ts` | 一个是终端 ANSI 流式渲染，一个是给 DOM 的纯函数数据投影。合并会让 Layer 2 拥有终端语义 |
| `api-types.ts`（606 行）vs `packages/harness-runtime/src/types/*` | 显式的 wire 契约。让 UI 直连 runtime 类型会打破"UI 零 import"的物理边界 |
| `sequence_counters` vs `RUN_META.lastSequence` | 前者是分配器状态（下一个发什么号），后者是事实（已发到哪）；合并会在崩溃窗口里丢号 |
| `compose({ endpoint })` vs `compose({ preparedEndpoint })` | CLI / verify 走 env 解析，service 走启动时快照，两条路径都有活的调用方 |
| `verify/fixtures/fake-provider.ts` 与各脚本内联的 fake server | 前者服务 model-audit / UI 的 SSE 细节断言，后者只需要最简响应 |
| `cases/micro-cases` 作为独立包存在 | 包本身是对的（测量与场景分离）。问题只在它被并进了 `DEFAULT_TOOLS`（见 C2） |

---

## 建议的处置顺序

| 优先级 | 项 | 收益 | 成本 |
|---|---|---|---|
| P0 | **A**：收缩 endpoint profile schema 到"有消费"的字段；4 份 JSON → 2 份 | 最大一块"声明 ≠ 行为"的假象消失，`parseProfile` 的校验重新变得有意义 | 中（loader + 4 份 JSON + `verify:endpoint-profile` / `verify:drift` 打印项） |
| P1 | **C2**：把 `microCaseTools` 从 `DEFAULT_TOOLS` 摘出去 | 生产工具面少 2 个无场景价值的工具；3 处 verify 改显式 import | 低 |
| P1 | **F**：文档四处数字对齐 | 零风险 | 低 |
| P2 | **B**：两个入口 argv 解析合并进 `compose.ts` | 消掉一个已发生的漂移面（约 80 行） | 中 |
| P2 | **E**：删 `effectiveRedaction` 兜底与 `UNKNOWN_TOOL` 分支，或给它补一条判据 | 减少"没被检验过的保险" | 低 |
| P3 | **C1 / C3**：测试装配分层；`info()` 不再造探针 RunSpec | 可读性 | 中 |

**不建议现在动 D**：它是上一笔提交（`21e57c8`）刚做的决定，等真出现"一个端点多个可选模型"的需求时，再决定是收窄接口还是补齐能力。

---

## 附：可复现的命令

```bash
# 1) 零引用导出
node /tmp/unused_exports.mjs              # 仅命中 2 个（cloud-sandbox 的 defaultConfigPath / CLOUD_SHELL_TOOL_ID）

# 2) 类型字面量零生产者
node /tmp/literal_scan.mjs                # 命中 endpoint.ts / error.ts / tool.ts 的若干值

# 3) 死字段回源（示例）
grep -rn "\.shape\b" --include=*.ts packages adapters tools apps eval
grep -rn "reasoningIsServerSideStateful" --include=*.ts packages adapters tools apps eval
grep -rn "invokedAt" --include=*.ts packages adapters tools apps eval
grep -rn "agentSpec.version" --include=*.ts packages apps

# 4) profile 重复度
python3 - <<'EOF'
import json
strip=lambda d:{k:v for k,v in d.items() if not k.startswith("_comment")}
a=strip(json.load(open("adapters/endpoint-profiles/deepseek-anthropic.json")))
b=strip(json.load(open("adapters/endpoint-profiles/deepseek-anthropic-flash.json")))
print("只在 flash:",sorted(set(b)-set(a)))
print("不同的键:",[k for k in a if k in b and a[k]!=b[k]])
EOF

# 5) 计数对账
node -e 'const p=require("./package.json");console.log(p.scripts["verify:all"].split("&&").length)'
```

---

**结论一句话**：这个仓库的历史兼容层已经清得很干净；真正剩下的冗余不是"旧代码"，而是**声明与消费之间的落差**（A）、**同一套规则的两份副本**（B），以及**测量装置反向侵入生产装配**（C）。按新定位，A 是最值得做的一刀。

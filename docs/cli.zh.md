# sagemed-cli 使用指南

[English](cli.md) · 中文

[安装 CLI](install.zh.md#安装-cli)后，按任务选择入口：

| 想做什么 | 命令 |
| --- | --- |
| 找组件 | `sagemed-cli search "任务或关键词"` |
| 看接口、来源和配置 | `sagemed-cli inspect "<entry-id>"` |
| 找依赖、上下游和替代组件 | `sagemed-cli neighbors "<entry-id>"` |
| 安装、三阶段验证与本地修复 | `sagemed-cli install "<entry-id>"` / `install verify` / `install repair` |
| 让 Agent 完成任务 | `sagemed-cli metaharness "任务"` |
| 从需求、论文或仓库创造组件 | `sagemed-cli create "需求"` / `create "需求" --from FILE\|PMC_ID\|URL` |
| 评估组件质量 | `sagemed-cli evaluate run --config run.yaml --live --fetch-sources` |

自然语言任务入口已随 [sagemed-cli 0.2.0](https://www.npmjs.com/package/sagemed-cli/v/0.2.0) 发布到 npm；旧版 0.1.0 用户可按[安装指南](install.zh.md#安装-cli)升级，或继续使用 `sagemed-cli metaharness agent --prompt-file task.md`。运行任务前完成[模型配置](metaharness.zh.md#3-安装固定版本的-dsh)；评估前准备[匹配的评估引擎](evaluate.zh.md#环境与使用)。

## 搜索能力

```bash
sagemed-cli search "PubMed 文献检索" --limit 5
sagemed-cli search "文献检索" --type mcp --limit 10
```

结果给出组件 ID、用途与匹配依据。复制 ID 后可继续查看详情或关系。

| 常用参数 | 作用 |
| --- | --- |
| `--limit N` | 最多返回 1–50 项，默认 50 |
| `--type TYPE` | `skill`、`cli`、`mcp`、`dsh-plugin`，可用逗号组合 |
| `--source SOURCE` | `native` 为原目录，`added` 为后续新增；省略时也检索论文组件 |

关键词检索使用本地目录与元数据，并补充关联候选；只返回已通过准入检查的组件。尚在草稿或候选状态的条目不会进入普通搜索。

## 查看组件

```bash
sagemed-cli inspect "<entry-id>"
sagemed-cli inspect "<entry-id>" --section configuration
sagemed-cli inspect "<entry-id>" --section materials
```

默认查看概览；`configuration` 查看配置要求，`materials` 列出可读取的来源材料。查看本机已配置的服务用 `sagemed-cli inspect --api`。

## 探索关系

```bash
sagemed-cli neighbors "<entry-id>"
sagemed-cli neighbors "<entry-id>" --mode alternatives --limit 5
```

| `--mode` | 查看什么 |
| --- | --- |
| `dependencies` | 依赖与资源要求，默认模式 |
| `producers` / `consumers` | 上游输入提供者 / 下游输出使用者 |
| `alternatives` | 替代候选 |
| `complements` | 配套候选 |
| `relations` | 关系及来源概览 |

依赖可用 `--depth 2` 继续展开，最多 3 层。关联候选仍需按任务核对接口与配置。

## 安装、验证与本地修复

把 Entry 安装到 DSH Profile（统一承接安装、三阶段验证与用户侧双层回执循环修复）：

```bash
sagemed-cli install "<entry-id>" --dry-run                 # 预览计划：来源、目标、验证级别、所需环境变量
sagemed-cli install "<entry-id>"                           # 安装（Stage 1–2）；加 --install-only 跳过启动检查
sagemed-cli install "<entry-id>" --checks ./checks.mjs     # 安装并在隔离 Profile 执行 Stage 3 独立契约与集成回合验证
sagemed-cli install verify "<entry-id>" [--checks FILE]    # 零残留沙箱三阶段验证（通吃官方目录 Entry 与 user/added/*）
sagemed-cli install repair status ["<entry-id>"] [--json]  # 查看系统层与用户层双份回执、信任状态与修复建议
sagemed-cli install repair run "<entry-id>" [--sandbox DIR]# 本地循环修复并恢复 Formal（也可简写为 install "<entry-id>" --repair）
sagemed-cli install --list [--json]                        # 已安装组件、安装路径是否仍在、安装时间
sagemed-cli install --status <installation-id> [--json]    # 单个已安装组件的磁盘回执
sagemed-cli uninstall "<installation-id>"                  # 按 install 输出的 installation-id 卸载
```

安装回执记录四个验证阶段：`installation`（文件/包落地）、`activation`（Skill 目录 / 插件 Profile / CLI 命令激活）、`startup`（启动检查）、`business`（真实调用）。回执只标注实际执行过的阶段，未执行的显示 `unverified`。`install --list` / `--status` 不重新验证，只报告路径是否仍在。

如果 CLI 会启动 MCP 服务，预检可列出与固定入口或已审核的替代安装目标匹配的工具。JSON 输出中的字段为 `plan.details.mcpEntryAlternatives`。请按任务选择一个 `mcp:` Entry 并预检，按该工具的要求完成配置。工作台的「核对当前接入」也可打开匹配工具的详情。

组件需要 API Key 时 install 会返回 `configure` 并给出配置指引；用 `sagemed-cli metaharness edit api configure NAME --base-url URL --key-env ENV` 完成配置后重新运行。

## 执行任务

```bash
sagemed-cli metaharness "整理当前目录的肺癌文献，生成带来源的证据表和中文简报"
```

Agent 按任务检索、选择组件，组织装配与执行，并记录结果和反馈。默认使用当前工作目录。任务较长时可用 `sagemed-cli metaharness --prompt-file task.md`。

[配置与使用 Meta Harness](metaharness.zh.md)；在[智能体工作台](install.zh.md#安装智能体工作台)中，直接发送任务消息即可。

用 `sagemed-cli metaharness check` 运行基础闭环检查，加 `--id ID` 试跑当前 Preset 修订。运行时可用 `--runtime DIR` 指定。 [基础检查与五轮试跑](metaharness.zh.md#基础检查与五轮试跑)

## 创造组件

<a id="从-query-调研并新增首选"></a>

```bash
sagemed-cli create "提取论文的研究设计、样本量与主要结论"
sagemed-cli create "从这篇论文提取方法" --from ./paper.pdf
sagemed-cli create "从开放论文提取方法" --from PMC7094941
sagemed-cli create "参考开源仓库封装组件" --from https://github.com/org/repo
sagemed-cli create "从开放论文中提取可执行方法" --search-papers
```

直接输入自然语言需求即可起草（`draft` 可省略），优先检索并复用已有 Formal 能力，存在缺口时自动结合本地模型与公开文献/仓库调研兜底（加 `--offline` 仅查本地目录）。`--from` 自动识别本地 PDF/文本、PMCID 或公开 HTTPS URL（`--paper` / `--pmcid` 保留兼容）。加 `--interactive` 后，终端展示结果，可回复 `y` 采纳、`n` 提出修改意见、`q` 结束；草稿可稍后继续。

论文输入使用已配置的模型与 PDF 读取工具。生成结果保留原文依据，经过审阅与安装检查后接入目录。[论文输入配置](metaharness.zh.md#8-从论文或其他-pdf-扩充生态)

<details>
<summary>查看草稿与继续修改</summary>

```bash
sagemed-cli create history
sagemed-cli create review --draft "<draft-id>"
sagemed-cli create build --draft "<draft-id>" --accept "<review-digest>"
sagemed-cli create revise --draft "<draft-id>" --feedback "补充来源页码与缺失字段检查"
```

用当前草稿 ID 和摘要继续。论文插件可在 `build` 加 `--checks independent.mjs --repair`，通过后用返回的 Formal Entry ID 通过 `sagemed-cli install` 安装到指定 Profile。 [完整命令](cli.zh.md#create-从需求论文或仓库创造组件)

</details>

### 从 Python 仓库生成 CLI

```bash
sagemed-cli create draft "指定的函数名" --type cli --from "https://github.com/OWNER/REPO/blob/COMMIT/path/tools.py"
sagemed-cli create review --draft "$DRAFT"
sagemed-cli create build --draft "$DRAFT" --accept "$DIGEST"
sagemed-cli create review --draft "$DRAFT" --graph
```

用 40 位提交哈希替换 `COMMIT`。仓库地址优先匹配已声明的命令。没有声明时，`--type auto` 和 `--type cli` 都能选择公开同步函数或带 `argparse` 主入口的脚本。指定 `.py` 文件可以缩小入口范围。扫描只读源码，沿静态导入收集同一提交的本地模块，包括常见的 `src/` 布局、相对导入和包初始化文件。

构建与 `install verify` 共用安装和启动检查。启动会执行入口及其导入的代码，请先审阅全部文件、依赖与副作用。函数接受 `--json '{"x":4}'` 或 `--json -`，后者从标准输入读取命名参数。脚本沿用原参数。每次调用前核对文件摘要，任务输出需另行验证。

- 本机需有 Python 3 和所需依赖。动态加载的代码、原生扩展、模型和服务须另行准备。因本机条件缺失而保留的 `candidate` 可在补齐后运行 `sagemed-cli install verify "$ENTRY_ID"` 重验。
- 如果 `graph.nodes[].pythonProject.missing` 列出了缺少的仓库文件，需要重新读取完整源码并审阅新草稿。每个入口只收集相关模块，未受影响的入口可继续验收。

[图谱快照](schemas/paper-graph.schema.json)记录入口、逐文件 SHA-256、接口、单项安装资格 `installationStatus` 与本次组合结果 `runStatus`。输出前校验结构与摘要。`graph.readyForReview` 表示可以送审，正式发布另行处理。

### 一份材料生成多种组件

**只给论文时**，运行 `sagemed-cli create draft --from ./method.pdf --type auto`。CLI 从原文提取作者方法在新输入上执行的操作，保留真实运行条件，逐项列出预期结果、验收条件和原文证据。查目录、生成组件等内部工作不会作为预期功能交给使用者。想限定范围时，增加具体需求，例如 `"仅对已有运行日志评分"`。

用 `--type auto` 让 CLI 先提取功能，逐项查目录，再决定复用、新建或跳过。省略 `--type` 时，文档输入沿用四角色插件分析。只需要一种类型时仍可指定 `cli`、`skill` 或 `dsh-plugin`。MCP 仅供复用。

```bash
sagemed-cli create draft "提取表格核对和缺项提醒流程" --from ./method.md --type auto
sagemed-cli create review --draft "$DRAFT"
sagemed-cli create checks --draft "$DRAFT" --target "$TARGET" --out ./checks.mjs
sagemed-cli create build --draft "$DRAFT" --accept "$DIGEST" --checks "$TARGET=./checks.mjs"
sagemed-cli create revise --draft "$DRAFT" --target "$TARGET" --feedback "补上空表时的处理"
```

1. 从起草结果取 `draft.draftId` 和 `review.digest`。看 `routingPlan.needs` 的输入、操作、输出和完成条件，再对照 `routingPlan.items` 的目标 ID、依赖、引文和版本。复用项不重复登记。`requires` 表示必需依赖，`uses` 仅记录关联。
2. 对照 `outcomes` 审阅实际文件、警告、失败和阻塞原因。`generation.generated / generation.planned` 只计算新建进度。确认前检查工具名、参数、版本和正反例。模型给出的能力与审查线索仍需复核。
3. 只给新建 Skill 和插件生成独立检查。只有一个待检目标时，`--out` 指定文件。多个待检目标时可逐个指定 `--target`，也可省略它并用 `--out ./checks` 指定目录。审阅文件后按返回的 `buildArgs` 重复传入 `--checks ID=FILE`。
4. 构建后看 `admissions` 和 `jointCheck`。临时 DSH Profile 核对实际挂载、Skill 可见性、工具注册和冲突。CLI 的 `hostVisible` 只证明宿主提供命令执行工具。要核对具体任务，请在独立检查中提供调用样例和预期结果。
5. `--target` 可使用唯一匹配的类型或角色。修订会复查该目标和必需依赖它的部分，保留原稿与无关制品。用子稿自己的摘要重新确认。更换原始材料时重新起草。

**同一篇材料可以交付多种组件。** `--type auto` 先按可独立验收的结果整理功能。同一结果下合并的操作和引文可在 `routingPlan.needs[].parts` 查看。然后在 `routingPlan.typeAssessments` 为每个功能分别评估 CLI、MCP、Skill 和 DSH Plugin，并记录可选引用与理由。MCP 仅复用。再看 `primaryId` 和 `supportIds`，每项结果由一个主项交付，支持项通过依赖关系提供不同的工作。最终采用的组件以 `routingPlan.items` 为准。未选中的备选类型不计入组件总数。

**查看未完成的功能。** 先查 `routingPlan.pending`，再按功能 ID 核对四类评估。四栏都没有可选入口时保留原始理由，省去该功能的组合规划。整稿纠错后仍存在可隔离的局部冲突时，查 `routingPlan.planningIssues` 中的 `functionId` 和 `reason`。独立目标通过统一复验后继续。自动生成的 Skill 用目标 ID 作为安装名，单步可按不同条件调用已绑定的多个工具。

**长材料会分批处理。** CLI 给选中的原文片段统一编号，按约 48,000 个 UTF-16 代码单元分批并行提取。相邻批次共享边界上下文。合并功能后，每批最多评估 4 个功能的组件类型，最后统一检查依赖和遗漏。提取失败只重试出错批次。类型评估在同一次调用流程内保留有效行，只补缺漏、重复或无效行。遇到未知 ID 或外层结构错误时重试当前请求。若重试仍失败，CLI 会报告错误。单进程的并发请求上限由 `DSH_MED_MODEL_CONCURRENCY` 控制，默认 4，设为 1 可串行运行。同一进程中，使用相同服务地址、模型和凭据环境变量名的请求共享 HTTP 429 退避时间。每个请求仍受自己的超时限制。跨进程并发由批测调度方控制。分批会重复发送部分材料，可能增加总用量。

**论文中的模型如何选择**　给定文本和量表时，LLM-as-judge 默认由当前 DSH Profile 配置的模型直接评分。配置 DeepSeek 即可，无需额外接入论文实验使用的评委模型。保留评分维度、等级、判据、汇总与格式，注明结果可能不同。若用户要求使用指定模型、复现实验或评测该模型本身，须核对相应入口。专用权重、嵌入、原始概率、独立会话、真人评审和实际工具调用仍要满足各自条件。

Skill 的 `external-tool` 须与实际的 `toolRefs` 匹配。声明联网或启动进程却没有绑定工具时，CLI 会指出缺项。生成测试用例前还会核对原文中的执行条件。若缺少必需入口，反馈会列出具体操作和引文，便于修订。旧稿的安装记录保留，这类组件及依赖它的必需下游从 `usableEntryIds` 排除。主项被跳过、生成失败、缺执行入口或必需依赖未产出时，`routingPlan.pending` 按功能 ID 列出缺口。即使辅助工具全部安装成功，仍会返回 `ready=false`。有新材料时按 `draft-with-sources` 的提示重做规划，传入原材料并为每份补充材料追加 `--from`。实现本身需要修改时用 `create revise`。安装与加载通过后，真实任务的结果仍需另外验证。

**从论文准备实测用例**　无工具绑定的自动 Skill 可用 `sagemed-cli create checks --draft ID --target TARGET --cases cases.json --paper-cases --out checks.mjs --repair --repair-rounds 10`。先用原文和两份输入生成新的 `cases.json`，后续重验去掉 `--paper-cases`，沿用该文件。[PDF 批处理](./examples/metaharness/README.zh.md#pdf-批量生成与验证)默认执行这一步，审阅最终草稿和检查后再串行构建。

**实跑合成任务（可选）**　如果自动草稿里的目标是无需外部工具的 Skill，可以用 `sagemed-cli create checks --draft ID --cases cases.json --out checks.mjs`。选择单个目标时加 `--target ID`。例如，检查一个“统计每行缺项数”的 Skill 时，`cases.json` 可以写成下面这样。

```json
{
  "input": "两行合成数据分别为 [1,null] 和 [1,2]，按行输出 missingCount。",
  "expected": [{"missingCount": 1}, {"missingCount": 0}]
}
```

DSH 在临时 Profile 中实际加载草稿正文，只把 `input` 交给任务模型。CLI 在本地逐项核对 `expected` 中声明的字段。可多返回说明字段，数组长度、顺序、值类型和空值须一致，数值绝对误差最多为 `1e-8`。结果不符时看 `taskCheck.differences`，命令以 2 退出，本次不生成文件或构建参数。按返回的 `nextActions` 修订后，用相同用例重新核对。此命令不改变组件准入结果。默认的 Skill 检查独立核对加载的正文和工具调用，无需运行上述合成任务。

**共用验收和重验流程**　所有类型都支持 `create build --draft ID --accept DIGEST --repair`。在线构建复核版本、安装及启动或加载，复用项保留原 ID。离线复用只记录目录依据。CLI 和 MCP 遇到临时故障可按原版本重试，缺配置时暂停。新建 Skill 和插件按目标追加 `--checks TARGET=FILE`。插件可根据独立验收结果修复实现。多个宿主组件还要通过适用的联合验收。

对单个无需外部工具的 Skill，在上面的 `create checks --cases` 命令加 `--target TARGET --repair`，失败时先检查计划和实现是否误读原文。查看 `repair.history[].review` 中的旧假设、原文引文、修正规则和区分新旧规则的反例。依据不足时停止该项，否则修订子稿并用相同用例重验。检查返回的 `draftId` 和 `review.digest`，审阅新稿后用其摘要及 `buildArgs` 构建。修订和安装共用计数规则。每次命令每项首次验收不计入重验次数，之后最多重验 10 次，`--repair-rounds N` 可指定 1 到 10 次。需要改写时一轮最多 6 份提案。没有有效方案即停。中断后重新调用需指定剩余额度。

DSH 执行 Skill 合成任务时，只有明确返回 `RATE_LIMIT`、尚未给出答案，且没有调用工具或仅成功加载了 Skill，才会在原超时内自动重试。最多重试 5 次，等待上限依次为 12、24、48、96、120 秒，每次随机缩短最多四分之一。`taskCheck.attempts` 记录本次执行的请求次数。限流重试不占 10 轮修复额度。中断时先看 `repair.retryable`，只有为真才可自动续跑。

**模型预算**　`metaharness setup` 接受 `--context-window 1000000 --max-tokens 131072`。总窗口包含输入、历史、工具结果和预留输出。输出上限还受服务端约束。未显式配置总窗口时，旧配置优先沿用同一 Profile 里匹配的模型参数，否则取 131,072 与两倍输出上限中的较大值。自动规划按可用空间和来源数选段，每份最多 131,072 个 UTF-16 代码单元。可用 `routingPlan.materialWindows` 和 `routingPlan.evidenceSpans` 复查原文位置。

`--offline` 禁止外部材料检索。只给需求时仅查本地目录。给了本地材料并要求模型分析时仍会调用已配置的模型服务。请勿传入密钥、患者数据或未经授权的材料。

### 组件状态与重验

**组件只有 `candidate` 和 `formal` 两种状态。** `components[].status` 表示这个组件在本次组合中的验收结果。`draft` 保存草稿和审阅材料，`endpoint` 记录整轮结果。论文只提供需求与原文证据。

| 状态 | 什么时候进入 | 下一步 |
|---|---|---|
| `candidate` | 生成了可审阅的制品或选定了复用 ID，尚未通过本次验收。重验未通过也回到此状态 | 读 `reason` 和 `nextActions`，按原因确认、补条件、重验或修订。未确认前不会登记到用户库存 |
| `formal` | 本项工程验收通过，必需依赖可用，适用的联合验收通过 | 使用 `usableEntryIds` 中的 ID。真实任务效果另行验证 |

**同一状态可以有不同的下一步。**

- **待审阅**　`reason` 为“待审阅确认”时先核对制品、引用和验收条件，再按 `accept` 确认摘要。准备检查不会改变组件状态。
- **原稿可重验**　MCP 暂不可用或临时 Profile 看不到必需工具时，按 `jointCheck.bindings` 核对 `owner`、`required`、`tool` 与 `hostVisible`。恢复后用 `retry-checks` 重验。仅凭一次探测无法断定接口已删除。
- **需要修订**　绑定或制品与审阅内容不符，或 `jointCheck.conflicts` 确认同名冲突时，`revisionTarget` 指出需要修改的目标。按 `revise` 生成子稿，重新审阅后验收。仅冲突项和必需调用方保留 `candidate`，独立通过项仍可用。

**只缺运行资源时保留组件。** `requiredResources` 记录名称、类型、是否必需和本机配置名。`missingResources` 只列本次检查中缺失或不可用的必需配置名。仅缺资源时组件保持 `candidate`，不进入 `usableEntryIds`，也不消耗实现修复次数。按 `nextActions` 中的 `configure-resources` 在本机完成配置后，运行 `sagemed-cli create build --draft ID --accept DIGEST` 重验原稿。已有的独立检查会沿用，尚未绑定的按提示追加 `--checks TARGET=FILE`。补配置本身不会自动晋级。复用项的状态只描述本次验收，共享目录的资格不变。

**组件进度和功能缺口分开看。** `componentCounts` 只含 `candidate` 和 `formal`，两项之和为 `totalCount`。`readyCount / totalCount` 的分母只含已生成组件和有明确 ID 的复用项。未生成的目标看 `generation` 和 `outcomes`，未交付的功能看 `routingPlan.pending`。没有组件时计数全为零，材料问题看 `blockedReason` 和 `draft.missing`。有登记记录时 `completed=true`。只有全部必需项交付、组件均可用且适用的联合验收通过时，才返回 `ready=true`。

**本轮结果看 `endpoint`。** 仍待审阅或首次构建时为 `null`。收尾时返回 `{code, label}`，根据实际组件数、通过数、本轮验收进度和 `ready` 判定。`med_cli` 精简长响应时保留本轮终点和组件计数，检查内容过长时从 `fullOutputPath` 读取完整结果。`create history` 按已保存的草稿和验收记录回看，不给论文新增状态。

| 编号 | 本轮结果 | 先查哪里 |
|---|---|---|
| E01 | 未产出组件 | 没有新制品和复用入口，跳过安装。无计划先查材料、`blockedReason` 和 `draft.error`，有计划查 `outcomes` 和 `routingPlan.pending` |
| E02 | 全部候选 | 有组件，检查、登记或验收已停下，零通过。查脚本、安装、配置、依赖或联合验收 |
| E03 | 部分交付 | 已有 `formal`，但 `ready=false`。核对 `usableEntryIds` 和未交付功能 |
| E04 | 完整交付 | `ready=true`，核对验收范围和可用 ID |

单独运行 `install` 时，安装回执描述该入口。整稿交付范围由 `create` 汇总。[查看安装与验收测试](../tests/install/README.md)

自动草稿批量运行 `create checks` 时，插件脚本校验连续 3 次无效会记录在 `checkFailures`。CLI 继续处理其他项，返回退出码 2。审阅 `generated` 中的成功脚本，按失败项的 `retryArgs` 单独重做。`buildArgs` 只含有效脚本。检查生成不改写草稿的验收记录，全部失败时本次检查受阻。

例如，计划新建两个插件，其中一个生成失败，另一个验收通过。生成进度为 1/2，组件进度为 1/1，已通过的插件是 `formal`，本轮判为 E03 部分交付，`ready=false`。若两个插件合装时工具重名，只阻断冲突项和经 `requires` 依赖它们的组件。可选的 `uses` 关系不传递阻断。

`create build --repair` 每项最多重验 10 次，首次验收不计。每轮最多提交 6 份提案，全部无效就停止。用 `--repair-rounds N` 可降低上限。多角色检查可重复传入 `--checks ROLE=FILE`，缺检查的角色不能按通过统计。多插件均通过单项验收时，还会在临时命名 DSH Profile 中核对配置、实际挂载、工具名和替换冲突。

自动检查只有在同稿、文件路径和摘要与 `create checks` 的生成记录一致时，才允许独立裁判勘误已知 DSH 调用错误。每次构建最多采用两次勘误，每次重验计入该目标的重验次数。原文件、人工检查、按角色传入的文件和加 `--freeze-checks` 的检查均保持原样，其他争议留给人工复核。

### 配置 Skill 所需的 API

生成或安装的组件如需外部业务 API，按其配置要求填写真实服务地址和密钥环境变量名：

```bash
sagemed-cli metaharness edit api configure example --base-url https://api.example.org/v1 --key-env EXAMPLE_API_KEY
```

`example` 与 URL 是占位值。配置只记录变量名，密钥由调用进程的环境提供。`create` 统一使用 `metaharness setup` 配置的模型设置。

## 组件评估

准备组件清单、模型接口和[评估环境](evaluate.zh.md)，再运行评分：

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

结果包含六维质量分数、理由和证据。这评估的是组件质量；任务中的智能体改进见 [Meta Harness](metaharness.zh.md#从执行到改进)。

## 参数与进阶操作

- `sagemed-cli --help`：常用入口；`sagemed-cli --help-all`：完整帮助。
- `sagemed-cli install --help`：安装、查看已安装与卸载的全部参数。
- [参数参考](cli.zh.md)：参数范围、材料读取、脚本调用。
- [CLI 操作参考](cli.zh.md)：手工装配、兼容流程、目录维护。
- [Meta Harness 配置与命令参考](metaharness.zh.md)：运行环境、模型配置与排错。

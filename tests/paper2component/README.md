<!-- LOCKED: false -->

# Paper2Component 组件生成、安装验证与准入

**批量处理 PDF**　先[生成并准备逐项检查](../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证)，审阅后串行验收。参见[批处理流程图](./logic/diagrams/04-batch/paper-batch.svg)与[断点恢复](./logic/README.md#批量生成审阅与断点恢复)。

**只给论文**　运行 `sagemed-cli create draft --from ./method.pdf --type auto`，检查 `routingPlan.needs` 里的输入、实际操作、运行条件、预期结果和出处。必须有工具执行的步骤缺少入口时，保留缺口。可以在后续验收加入合成用例。参见[重跑 100 篇与 20 篇对照复测](./runs/d01-rerun-20261215T0324Z/README.md)和[同批 100 篇论文的功能提取与工程验收](./runs/d01-real-20261214T1610Z/README.md)。

**复合生成**　`sagemed-cli create draft "需求" --type auto --from ./method.md` 会逐项核对已有组件，混合复用与新建。使用 `--target` 选择要生成检查或修订的目标。[五步流程](./logic/README.md) · [命令与验证边界](../../docs/cli.zh.md#一份材料生成多种组件)

**自动生成的 Skill 怎样验证**　`outcomes[].skillReview` 保存正常例与边界例的模型推演。默认检查实际加载已审阅正文。无需外部工具的 Skill 还可在 `create checks` 加 `--cases cases.json`，用 DSH 实跑合成输入，在本地核对预期字段。[用例格式和模型预算](../../docs/cli.zh.md#一份材料生成多种组件) · [分步说明](./logic/README.md)

**每个组件独立记录状态**　有制品或复用 ID 时为 `candidate`，验收通过后为 `formal`。重验未通过时回到 `candidate`，按 `reason` 和 `nextActions` 处理。用 `components[].status` 查看。论文只记录来源和需求。[查看状态转换图与恢复方法](./logic/README.md#51-组件状态怎样变化)

本文档是 `tests/paper2component/`（合并原 `paper2resources` 与 `paper2plugin` 目录后的**唯一权威流程规范**，历史验证运行归档于 [archive-runs-20261207/](./archive-runs-20261207)），定义“从任务能力缺口出发，利用学术论文、技术文档或公开代码仓库生成、审阅、通过统一 `Install & Verify` 三阶段准入并复用组件（CLI、Agent Skill、MCP、DSH 运行机制插件）”的完整原生闭环。当前仓库通过 `sagemed-cli`（`search`、`inspect`、`create`、`install`、`metaharness`）与 `sagemed-cli-dev`（`catalog`、`repair`、`check-entry`、`forge`）提供端到端支持。以下按 `2026-12-11` 在分支 `refactor/repo-reorganization` 的本地工作树核对。 [CLI 分派](../../cli/bin/cli-routing.ts) · [Create 实现](../../cli/commands/create/create-cli.ts) · [统一安装验证引擎](../../cli/core/installer/engine/install-execution.ts) · [CLI 手册](../../docs/cli.zh.md) · [MetaHarness 指南](../../docs/metaharness.zh.md)

<a id="整体流程"></a>

## 1. 整体流程与目录检索判缺

### 1.1 端到端总流程图

[自动选型与四个终点](./logic/diagrams/01-overview/paper2component-flow.svg) · [分步提示词与反馈](./logic/diagrams/01-overview/prompt-panorama.svg) · [按终点恢复](./logic/04-termination-points.md)

下图展示材料入口、指定类型与安装复查。黄色框汇总本轮结果，修订和重验可在保留原始记录的基础上继续。

```mermaid
flowchart TD
  Task["任务需求"] --> Search["search / inspect\n目录检索与核对"]
  Search --> Coverage{"现有能力足够?"}
  Coverage -->|"已覆盖"| Formal
  Coverage -->|"仍有缺口"| Select["用户或主 Agent (med_cli)\n发起 create draft"]
  Select --> Local["本地 PDF / JATS XML / 文本 / .gz\n--from FILE"]
  Select --> Web["公开文档或 GitHub 仓库\n--from URL"]
  Select --> ById["开放学术标识符\n--from PMC_ID / DOI / arXiv"]
  Select --> Auto["自动检索开放文献\n--search-papers"]
  Local --> Materials
  Web --> Materials
  ById --> Fulltext["获取开放全文或元数据\nEurope PMC / NCBI / arXiv"]
  Auto --> Fulltext
  Fulltext -->|"可读正文"| Materials
  Fulltext -->|"缺正文"| E01["E01 未产出组件<br/>补材料或核对规划与生成缺口"]
  Materials["冻结正文与来源 SHA-256\n(超长参考文献仅在提示词副本裁剪)"] -->|"--type cli"| CliGen["只读 git ls-remote 钉死 40 位 commit\n识别声明式 CLI bin 或去重复用"]
  Materials -->|"--type skill"| SkillGen["关联仓库钉死 commit + LLM 生成 SKILL.md\nkebab-case 归一化 + manifest 校验"]
  Materials -->|"默认四维 (--type dsh-plugin)"| Assess["LLM 四维证据与机制四元组判定\nhook / state / intervention / observableEffect"]
  Materials -->|"指定 --role 并允许复用"| Decide["检索同角色 Formal 候选\nLLM 判定复用或新建"]
  Materials -->|"指定 --role --new-plugin"| Code
  Materials -->|"导入源码 --module --tests"| Review
  Assess -->|"逐个 supported 角色\n受控并发生成"| Code["LLM 生成 index.mjs + tests.mjs\n+ 分级 precheckGeneratedPlugin"]
  Assess -->|"缺少依据或仅静态公式"| Unsupported["保留缺口标记 unsupported"]
  Unsupported -->|"无其他制品或复用入口"| E01
  Decide -->|"新建"| Code
  Decide -->|"复用"| Review
  CliGen --> Review["create review\n审阅证据、产物及 digest"]
  SkillGen --> Review
  Code --> Review
  Review -->|"create revise --feedback [--role ROLE]"| Materials
  Review -->|"没有组件"| E01
  Review -->|"确认复用，复核版本和接口"| Verify
  Review -->|"create checks --draft ID --out FILE\n(Skill 确定性生成 / Plugin LLM 48K 窗口生成)"| Checks["生成并静态校验独立 checks.mjs"]
  Checks --> Build["create build --checks FILE|ROLE=FILE\n登记 Candidate 并进入统一准入"]
  Review -->|"--type cli 或已有 checks 直接采纳"| Build
  Build --> Verify["统一三阶段 Install & Verify 流水线\nStage 1: 隔离/Profile 落盘与不可变版本钉死\nStage 2: 激活、启动探测与磁盘回执 SHA-256 核验\nStage 3: 独立宿主行为 (L2) + Agent 集成回合 (L3)"]
  Verify -->|"全部通过且合装无冲突 (formal)"| Formal["Formal\n可检索与复用的 Entry"]
  Verify -->|"多维部分通过 (candidate)"| Partial["已通过维度立即晋级 Formal\n未通过维度留存 Candidate"]
  Verify -->|"确认绑定不符或无法合装"| Revise["candidate<br/>修订当前方案并重新审阅"]
  Verify -->|"缺配置、依赖待验收或工具不可见"| Waiting["candidate<br/>保留组件和原绑定"]
  Waiting -->|"恢复后重验原稿"| Build
  Revise --> Review
  Verify -->|"未通过"| Pending["保留 Candidate 与脱敏失败回执"]
  Pending -->|"统一复查 / 诊断\nsagemed-cli install verify"| Verify
  Pending -->|"修订子草稿 (--role 可单维)"| Review
  Pending -->|"create build --repair\n最多重验 10 次，每轮最多 6 份提案\nL1 允许联动修 tests.mjs"| Repair["LLM 依据行号诊断、只读 checks 与历史修复"]
  Repair -->|"修复实现或独立勘误后重验"| Verify
  Repair -->|"整轮无有效提案"| NoProgress["candidate<br/>no-progress"]
  Repair -->|"跑满 10 轮仍未通过 (exhausted)"| Retain["留存 Candidate、10 轮回执与 checksDisputes"]
  Partial --> Formal
  Checks -->|"全部检查脚本无效且无已通过项"| E02["E02 全部候选"]
  Verify -->|"汇总本轮安装和验收记录"| Result{"核对组件与功能覆盖"}
  Result -->|"有组件且零通过"| E02
  Result -->|"有 formal 且仍有缺口"| E03["E03 部分交付"]
  Result -->|"ready = true"| E04["E04 完整交付"]
  NoProgress --> Result
  Retain --> Result
  Formal --> Install["sagemed-cli install ENTRY_ID [--profile NAME]\n(共享统一 Install & Verify + 双层回执)"]
  Formal --> Use["选入 Harness\nmetaharness generate / edit -> assemble -> run"]
  classDef approved fill:#e4f4eb,stroke:#4b8668,color:#152d21
  classDef pending fill:#f0f4fb,stroke:#6481ac,color:#233952
  classDef stop fill:#ffea88,stroke:#a47305,color:#493400
  class Formal,Install,Use approved
  class Unsupported,Pending,Partial,Retain pending
  class E01,E02,E03,E04 stop
```

### 1.2 先查目录，确认还缺什么

1. **先检索再创造**：用 `sagemed-cli search "所需能力"` 检索可搜索的 Formal Entry（支持 `--type skill|mcp|cli|dsh-plugin` 精准筛选与关系网统计 `neighborSummary`），再用 `sagemed-cli inspect ENTRY_ID` 核对输入、输出、来源、所需环境变量与安装条件。如果现有 Entry 或它们的组合已经覆盖任务，直接安装或选入 Harness 复用。 [组件检索](../../cli/commands/search/search-cli.ts) · [主 Agent 指引](../../cli/commands/metaharness/guidance.ts#L22)
2. **缺口触发生成**：当目录存在能力缺口时，由用户或 `sagemed-cli metaharness "任务"` 启动的主 Agent（经 `med_cli` 工具调用同一组 CLI）显式执行 `sagemed-cli create draft`（也可省略 `draft` 直接执行 `sagemed-cli create "组件需求"`），从论文、技术文档或开源仓库生成新组件。 [工具注册](../../cli/commands/metaharness/plugin.ts#L124) · [草稿入口](../../cli/commands/create/create-cli.ts#L67)

## 2. 全源参考材料入口（通用领域支持）

以下命令均以 `sagemed-cli` 开头，`--from`（兼容历史别名 `--paper` / `--pmcid`）自动识别本地路径、压缩包、学术标识符与公开 URL，每次最多可组合传入 **6 份**材料：

| 手头的材料 | 命令示例 | 实际输入与只读解析机制 |
|---|---|---|
| 本地论文 PDF、JATS XML、Markdown/纯文本或 `.gz` 压缩文件 | `create draft "组件需求" --from ./method.pdf`（或 `./article.xml.gz`） | 自动解压 `.gz`，对 PDF 调用单栏阅读序 `pdftotext`，对本地 JATS `.xml` 调用 DOM 提取纯净正文，固定原文与原始字节 SHA-256。超过 90K 字符时仅在提示词副本裁剪 `<ref-list>` / `References`，冻结原文 SHA-256 绝不改变。 |
| 开放论文 PMCID | `create draft "组件需求" --from PMC1234567` | 按 PMCID 获取 JATS XML 全文（Europe PMC 优先，自动回退 NCBI PMC）。 |
| 论文 DOI 或 arXiv 编号/链接 | `create draft "组件需求" --from 10.1038/s41586-024-08434-1` 或 `--from arXiv:2502.12345` | DOI 自动解析开放全文或核心标题摘要元数据；arXiv 优先抓取 `arxiv.org/html/` 全文并自动回退 Atom API 摘要，打破纯生物医学 PMCID 限制。 |
| 公开 GitHub 仓库或技术文档 URL | `create draft "组件需求" --from https://github.com/owner/repo` | 对 GitHub 仓库优先通过无头非交互只读 `git -c credential.helper= ls-remote`（禁用 `GIT_TERMINAL_PROMPT` 与 Windows `GCM_INTERACTIVE`，不消耗 GitHub REST 60 次/小时匿名配额）钉死 40 位不可变 commit SHA，并只读抓取 `README` 与 `pyproject.toml` / `package.json` / `Cargo.toml` / `setup.cfg` / `setup.py`。 |
| 尚未选定具体论文 | `create draft "组件需求" --search-papers [--search-query TEXT]` | 模型生成领域中立英文检索式，查询开放文献库并自动拉取首篇可读全文；未取得可读正文时返回 `blockedReason`、空组件列表和候选列表。 |

只传自然语言需求的 `create draft "组件需求"` 先检索本地 Formal 目录能否直接复用，未命中时使用本地配置模型结合公开开放文献与 GitHub 材料完成研究与生成（`--offline` 仅查本地目录）。 [材料参数与回执](../../cli/commands/create/create-cli.ts#L105) · [全源材料抓取](../../cli/commands/create/paper2plugin/literature.ts#L18)

## 3. 三种普适组件形态与全步骤执行总表

### 3.1 按材料特征选择目标形态

- **生成固定版本 CLI 工具（`--type cli`）**
  - 按仓库、固定提交、组件类型和命令名核对可复用的正式 CLI。没有匹配项时，先查项目显式声明的命令。
  - 没有声明命令时，静态识别公开 Python 同步函数或带 `argparse` 的主脚本。也可直接传入固定提交的 `.py` 文件。多个入口时明确指定函数名或命令名，详见[入口选择](logic/README.md#python-cli)。
  - 声明式命令生成 `github:owner/repo?bin=NAME#SHA` 定位信息。Python 入口保留 `paper.json` 和 `source.py`，按静态导入收集同一提交中的配套模块，另存 `python-modules.json`，逐文件核对摘要。审阅后均走同一安装和启动流程。函数命令用 `--json` 传入命名参数，脚本沿用原参数。[CLI 生成实现](../../cli/commands/create/entry-add-paper.ts)
  - 构建后用 `create review --draft ID --graph` 复核[图谱快照](logic/03-schema-prompts.md#graph-snapshot)，分别看单项安装资格和本次组合结果。
- **生成可执行 Agent Skill（`--type skill`）**：当论文或仓库提供的是分析流程、工具调用规程、参数/质控准则或脚本工作流时使用：
  - 若正文含关联开源仓库，自动只读钉死其 40 位 commit SHA 并注入生成提示词，确保 `SKILL.md` 硬绑定不可变上游版本；
  - 模型以 `maxTokens >= 32768` 生成含 YAML frontmatter、接口契约、参数阈值、最小离线自检与研究边界声明的 `SKILL.md`；
  - CLI 自动将名称规整为合法 kebab-case（`<=64` 字符）并通过 `normalizeSkillManifest` 做零漂移校验（失败最多重试 3 次）。 [Skill 生成实现](../../cli/commands/create/entry-add-paper.ts#L168)
- **提取运行时控制机制插件（`--type dsh-plugin`，默认）**：当论文提出了改变 Agent 执行编排（`orchestration`）、上下文与记忆（`contextMemory`）、权限治理（`permissions`）或评价反馈（`evaluationFeedback`）的运行时算法时使用：
  - 省略 `--role` 默认并发评估四维，强制要求原文逐字引文与**机制四元组（`hook`、`state`、`intervention`、`observableEffect`）**，按受控并发（`DSH_MED_ROLE_CONCURRENCY`，默认 `2`）生成单文件零外部依赖的 `index.mjs` + `tests.mjs`（单模块上限 600 KB）并执行分级 `precheckGeneratedPlugin`；
  - 传入 `--role ROLE` 可只补单一角色（默认先由模型判断能否复用既有同角色 Formal 组件，`--new-plugin` 强制新建）；
  - 传入 `--module FILE --tests FILE [--role ROLE]` 可直接导入已有源码与自测进入审阅。 [四维分析与生成](../../cli/commands/create/entry-add-mechanisms.ts#L69)

### 3.2 每步 CLI、执行方和产物总表

表中日常命令省略共同前缀 `sagemed-cli`，维护/离线复查命令显式标出 `sagemed-cli-dev`。

| 步骤 | CLI 与输入 | 谁判断或执行 | 输出与下一步 |
|---|---|---|---|
| 运行时配置 | `metaharness setup --runtime DIR --home DIR --profile NAME --base-url URL --model NAME --key-env VAR [--max-tokens 131072]` | CLI 校验运行时和命名 Profile（默认 `maxTokens=131072`，上限 `262144`，上下文窗口自动按 `max(196608, maxTokens*2)` 扩展预检）。模型凭据仅取自环境变量，绝不落盘。 | 模型与 DSH 部署配置。 |
| 全源材料捕获 | `create draft QUERY --search-papers` 或 `create draft --from FILE\|PMC_ID\|DOI\|arXiv\|URL` | 原生只读解析 PDF、JATS XML、Markdown/纯文本、`.gz`、PMCID、DOI、arXiv、GitHub 仓库或 HTTPS 文档，固定原文与 SHA-256（最多 6 份）。 | 冻结材料与摘要；缺正文时返回 E01。 |
| 生成固定版本 CLI | `create draft [QUERY] --from REPO_OR_PAPER --type cli` | 只读核对仓库、版本和命令。无声明入口时静态解析 Python 源码 | 复用回执、固定命令草稿或含本地依赖清单的 Python CLI 草稿 |
| 生成可执行 Skill | `create draft [QUERY] --from SOURCE --type skill` | 钉死关联仓库 40 位 commit，模型以 `maxTokens >= 32768` 生成 `SKILL.md`，kebab-case 归一化 + `normalizeSkillManifest` 零漂移校验（最多重试 3 次）。 | `SKILL.md` + `paper.json` + `type: "skill"` 草稿。 |
| 默认四维机制提取 | `create draft [QUERY] --from SOURCE`（省略 `--role`） | 模型以 `maxTokens >= 65536` 输出四维证据与机制四元组（[提示词 2](#prompt-2)）；核对逐字引文后按 `DSH_MED_ROLE_CONCURRENCY` 为全部 `supported` 角色生成代码并过分级 `precheckGeneratedPlugin`。 | `mechanisms.json` + 逐角色 `<role>.index.mjs` / `<role>.tests.mjs` / `<role>.paper.json`（最多 4 份）。 |
| 单角色生成或复用 | `create draft [QUERY] --from SOURCE --role ROLE [--new-plugin]` | 检索同角色 Formal 候选，默认一次调用判定复用或新建（[提示词 3](#prompt-3)）；`--new-plugin` 直接生成并预检。 | 既有 Entry 复用引用，或单角色插件草稿。 |
| 导入已有实现 | `create draft --from SOURCE --module index.mjs --tests tests.mjs [--role ROLE]` | CLI 冻结导入源码及自测，直接进入审阅。 | 与模型生成一致的草稿结构。 |
| 审阅与单维修订 | `create review --draft ID`；`create revise --draft ID --feedback TEXT [--role ROLE]`；`create history [ID]` | 审阅草稿与 `review.digest`。多维草稿传 `--role ROLE` 时**直接复用父草稿其余维度产物，仅重跑目标维度**。 [单维修订](../../cli/commands/create/entry-add-draft.ts#L213) | `draft.draftId`、`review.digest`、`review.entries`、`materialFiles`、`nextActions`。 |
| 生成独立检查模块 | `create checks --draft ID --out FILE [--previous OLD --feedback TEXT]` | **Skill 草稿**：零模型确定性生成 `ctx.skills.list` / `ctx.skills.get` / `runTask` 检查；**Plugin 草稿**：传入各角色首尾共 48K 源码窗口生成角色分派 `checks.mjs`，经分支覆盖、`lintChecksHostApi` 与子进程动态 `import()` 冒烟校验。 | 可供审阅并按版本冻结的 `checks.mjs` 及 SHA-256。 |
| 采纳、验收和修复 | `create build --draft ID --accept DIGEST [--checks FILE\|ROLE=FILE] [--repair] [--repair-rounds N] [--freeze-checks]` | 已登记后按角色验收，通过的插件再做必要的联合验收。 | 返回 `components[].status`、`componentCounts`、`readyCount`、`totalCount`、`usableEntryIds` 和修复记录。 |
| 安装、离线复查与装配 | `install ENTRY_ID [--profile NAME] [--checks FILE] [--repair]`；`install verify ENTRY_ID [--checks FILE]`；`install repair status\|run\|...`；`metaharness` | 统一通过 `sagemed-cli install` 命令面复用同一 `Install & Verify` 流水线完成本地安装、三阶段验证（同时支持官方 Entry 与 `user/added/*`）和双层回执修复（`sagemed-cli-dev` 保留 `check-entry` / `repair` 兼容转发及维护者专属 `sync-official`）。 | 验证报告、双层安装回执与可运行 Profile / Preset Bundle。 |

## 4. 核心提示词、弹性容错与 DSH 0.2.2 宿主契约

流程中的模型调用涵盖检索式改写、Skill 合成、四维机制与四元组判定、单角色复用判定、插件与自测生成、独立检查生成及多轮准入修复。**决定 Formal 晋级的唯一判据始终是统一 `Install & Verify` 流水线中的真实隔离安装与 DSH 宿主独立断言**。 [模型调用与弹性限流](../../cli/commands/metaharness/settings.ts#L134)

- **直接调用模型**时，`callHarnessModel` 在单个进程内用 `DSH_MED_MODEL_CONCURRENCY` 控制并发。每次调用最多发起 12 次请求，包含首次请求。遇到 HTTP 429 或其他可重试错误，优先读取 `Retry-After` 和服务端重置时间，否则使用带随机间隔的指数退避。单次等待上限 90 秒，并受调用超时约束。外层 `callHarnessModelResilient` 另有恢复机制。
- **DSH 执行合成任务**时，只有遇到 `RATE_LIMIT`、没有答案且尚未调用工具或只成功加载过 Skill，才允许在原超时内最多重试 5 次。等待上限依次为 12、24、48、96、120 秒。`taskCheck.attempts` 和 `repair.history[].attempts` 包含首次执行。重试不会占用修复轮次。若仍中断，仅当 `repair.retryable` 为真时才可自动续跑，须沿用同一用例并传入剩余额度。[实现](../../cli/commands/create/paper2plugin/skill-cases.ts) · [100 篇实测](./runs/d01-100-20261214T1534Z/README.md)
- **256K 大输出预算与跨服务端自适应协商**：配置上限提升至 **`262144` tokens**（响应流上限 `16 MiB`），`metaharness setup` 默认 **`131072` tokens**，插件分析/生成/修复/检查保底 `65536` tokens（Skill 保底 `32768` tokens）。当对接较小窗口模型服务端返回 HTTP `400/422` 的 `max_tokens` / `context_length` 超限错误时，`negotiateSmallerMaxTokens` 自动解析服务端上限并透明下调重试，无需人工改配置即可跨各类 OpenAI 兼容服务端运行。
- **JSON 原始控制字符自愈**：`extractJsonObject` 内置状态机 `escapeRawControlCharsInJsonStrings`，当模型在大段代码 JSON 字符串字面量内直接输出未转义换行/制表符时自动无损转义恢复。

<a id="prompt-1"></a>

### 提示词 1：自动检索式改写（领域中立）

触发条件：`create draft --search-papers` 且未提供 `--search-query`。模型提炼领域中立的核心方法/算法英文关键词返回 `{"query":"..."}`，由 CLI 查询开放文献库。 [源码](../../cli/commands/create/paper2plugin/literature.ts#L335)

<a id="prompt-2"></a>

### 提示词 2：四维原文证据与机制四元组判定

默认分析 `orchestration`、`contextMemory`、`permissions`、`evaluationFeedback` 四维（`maxTokens = max(配置, 65536)`；超长论文先经 `trimMaterialForPrompt` 裁剪纯参考文献表，提示词预算 90K 字符，引文校验仍对照完整冻结原文）。除逐字 `quote` + `sha256` 外，每个 `supported` 维度必须给出**机制四元组**：
- **`hook`**：挂载到哪个真实 DSH 生命周期或服务（`systemPrompt.section` / `session/event` / `agents` / `sandboxPolicy`）；
- **`state`**：跨 step/turn 维护的运行时状态；
- **`intervention`**：对 Agent 执行的显式干预动作；
- **`observableEffect`**：开关该插件带来的可观测差异。

普通静态计算公式或无运行时状态干预的单次函数必须判为 `unsupported`。初次严格校验。重试后引文仍无法核对或四项机制信息不完整时，仅降级对应角色（记入 `mechanisms.json` 的 `evidenceDowngrades`），绝不因单条数学符号排版差异丢弃整篇其余有效维度。 [分析与解析源码](../../cli/commands/create/entry-add-mechanisms.ts#L25)

<a id="prompt-3"></a>

### 提示词 3：单角色复用判定

单角色生成（未传 `--new-plugin`）先检索本地同角色 Formal 候选，允许模型直接返回 `{"reuseEntryId":"准确候选ID","reason":"覆盖与局限"}` 复用既有组件，避免重复建设。 [源码](../../cli/commands/create/entry-add-paper.ts#L231)

<a id="prompt-4"></a>

### 提示词 4：插件与自测生成 + 冻结前分级预检（`precheckGeneratedPlugin`）

- **DSH 0.2.2 统一契约与互斥不变量**：
  1. **无条件工具注册与无损输出**：必须调用单参数 `ctx.tools.register(def)`（禁止传入第 2 参数 `{ when }`，否则 DSH 会将该工具标为条件工具，导致未传入 `ResolvedToolSet` 的独立 `ctx.tools.execute({ calls, signal })` 直接报 `ToolNotFoundError`）；工具必须声明 `output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }`，且 `execute(args, exec)`（第 1 参数为 `args`，第 2 参数为执行上下文 `exec`）直接返回普通无损 JSON 对象，并通过会话回退辅助函数兼容独立调用与真实 `runTask` 会话状态；
  2. **`AgentLoop` 与 `ctx.agents.setFactory` 互斥不变量**：DSH 原生 `AgentLoop` 内部自身调用 `ctx.agents.setFactory(...)` 且宿主仅允许唯一工厂，因此 `replaces: ["@deepseek-ai/dsh-agent-loop"]` 的编排插件必须在“直接挂载原生 `AgentLoop` + 注册工具/事件钩子”与“完全不挂载 `AgentLoop`、自行实现完整会话驱动 `setFactory`”之间二选一，`lintGeneratedPluginHostContract` 在静态预检与修复阶段直接拦截两者混用及 `{ when }` 条件注册。
- **冻结前分级预检**：草稿落盘前自动执行 [precheckGeneratedPlugin](../../cli/commands/create/paper2plugin/index.ts#L196)，按 `PluginPrecheckError.fatal` 分级：
  1. **致命（最多重试 3 次，仍失败则该角色不生成）**：`validateGeneratedPluginImports` 拦截非 `node:*` 静态导入与裸 `import('...')`（放行 `ctx.loader.import(...)`）；`lintGeneratedPluginHostContract` 拦截未声明 `replaces` 的 `sandboxPolicy` / `setFactory` 接管、`AgentLoop` + `setFactory` 同用冲突及 `ctx.tools.register(..., { when })` 条件注册；
  2. **可修复（重试 1 次后保留进草稿）**：`tests.mjs` 断言或宿主调用细节问题记入 `precheckWarning`，保留草稿交由 `create build --repair` 在 `plugin-verification` 阶段联动修复。

<a id="prompt-5"></a>

### 提示词 5：独立 `checks.mjs` 生成（`create checks`）

[checks-gen.ts](../../cli/commands/create/paper2plugin/checks-gen.ts#L138) 同时覆盖 `skill` 与 `dsh-plugin` 草稿：
- **`skill` 草稿**：零模型调用生成确定性 `checks.mjs`，在真实 DSH Profile 中断言 `await ctx.skills.list({})` 与 `await ctx.skills.get(name, {})` 可发现并加载该 Skill，且 `integrationCheck` 通过 `runTask` 完成真实回合；
- **`dsh-plugin` 草稿**：通过 `sliceHeadAndTail(index, 48000)` 同时保留大文件顶部导出与底部 `apply(ctx)` / `ctx.tools.register` 定义，统一采用支持顶层 `ContentBlock[]` 数组（来自 `tool/result` `message.content`）的 `unwrap(raw)` 模板，区分宿主级异常 `isRejected: true` 与业务级 `{ ok: false }` 返回，校验多角色分支全覆盖、`lintChecksHostApi` 静态规则（拦截不存在的 `.session.events(`、未注入的 `ctx.reflect.get('sandboxPolicy') === undefined` 与不完整 `unwrap`）及子进程 `node --check` 语法检查，实际导出在 DSH 验收时核实，最多重试 3 次。若修复或 10 轮 `exhausted` 阶段识别出检查自身存在争议（`checksDisputes`），支持 `--previous OLD --feedback DEFECT` 审阅修订。

<a id="prompt-6"></a>

### 提示词 6：通用 10 轮准入修复引擎（`--repair`）

[所有类型共用验收路线](./logic/README.md#所有组件共用的验收路线)和[实际重验计数](../../cli/commands/create/paper2plugin/admission-loop.ts)。`create build --repair` 对固定版本的临时故障退避重试。复用项在线重新检查，离线只保留目录证据。CLI 和 MCP 不改写上游代码。无需外部工具的 Skill 可先用 `create checks --draft ID --target TARGET --cases cases.json --out checks.mjs --repair` 修订子稿。核对新摘要后再构建。每次命令的预算独立，恢复时用 `--repair-rounds N` 指定剩余额度。

下表仅适用于生成的插件。[插件修复](../../cli/commands/create/paper2plugin/repair.ts)分别记录提案数 `proposalAttempts`、实际重验数 `actualRechecks` 和检查勘误数 `checksCorrections`。首次验收不计。每轮最多 6 份提案，全被拒绝且没有待处理争议时立即以 `no-progress` 停止。每项最多重验 10 次，最后一次通过仍记成功，最后一次失败才是 `exhausted`。

| 失败阶段（`stage`） | 允许修改的文件 | 始终冻结的文件 | 修复可见信息 |
|---|---|---|---|
| `plugin-verification`（Stage 2 / L1 自测失败） | `index.mjs` + 可选 **`tests.mjs`**（强制保留 `runtimeCheck`、`node:test` 与 `node:*` 导入） | 外部 `checks.mjs`、`paper.json` | L1 错误栈、`failing check line N` 源码行注解、历史失败轨迹 |
| `independent-behavior`（Stage 3 / L2 独立宿主失败） | 仅 `index.mjs` | `tests.mjs`、外部 `checks.mjs`、`paper.json` | L2 失败诊断（含具体失败断言源码行）、**只读 `frozenIndependentChecks`**、历史失败轨迹 |
| `independent-integration`（Stage 3 / L3 真实 Agent 回合失败） | 仅 `index.mjs` | `tests.mjs`、外部 `checks.mjs`、`paper.json` | L3 失败诊断（含具体失败断言源码行）、**只读 `frozenIndependentChecks`**、历史失败轨迹 |

- 修复方只能提交实现和允许修改的自测。对独立检查提出异议时提供行号、输入、预期、实际结果与依据。
- 同一份草稿生成的检查文件经路径和 SHA-256 核对后，可交独立裁判勘误已知 DSH 接口调用错误。每次构建最多采用 2 次，保留新旧摘要，立即重验。原文件不覆盖。
- 人工检查、来源不明的检查、按角色传入的检查、显式 `--freeze-checks` 的检查保持冻结。其余争议通过 `checksDisputes` 和 `create checks --previous` 人工处理。
- **宽容元数据规整**：缺失或非字符串 `reason` 自动由 `sanitizeRepairReason` 兜底规整，不再因说明字段格式抖动浪费有效代码修复。

<a id="统一准入与安装验证"></a>

## 5. 统一三阶段 `Install & Verify` 流水线（安装与准入共用底座）

[安装测试和恢复路径](../install/README.md)按整轮验收结果分组。E01 无制品或复用入口，跳过安装。已有组件，仍待审阅或首次验收时 `endpoint=null`。本轮停下且零通过为 E02，已有通过项且仍缺功能或组件为 E03，只有 `ready=true` 为 E04。单独安装沿用入口级回执。

为消除日常安装、新生成组件准入、单组件三阶段复查与本地双层回执循环修复之间的命令割裂及重复拼装逻辑，仓库在 CLI 层将用户侧入口统一收敛至 **`sagemed-cli install`**（含直接安装、`--checks FILE` Stage 3 校验、`install verify` 与 `install repair` / `--repair`），并在底层引擎 [install-execution.ts](../../cli/core/installer/engine/install-execution.ts) 中收敛为**统一三阶段 `Install & Verify` 流水线（`runStagedInstallAndVerify`）**：

| 阶段 | 阶段标识 | 执行内容与安全不变量 | 各组件形态覆盖 |
|---|---|---|---|
| **Stage 1** | `installation`（隔离/Profile 落盘与制品钉死） | 校验定位符不嵌明文凭据（`assertSecretFreeInstallSource`）、核对不可变 `plan.revision` / 制品 SHA-256、合并系统层与用户层安装覆写参数（`buildEntryInstallOptions`）、支持零残留隔离沙箱（`withInstallSandbox`），并对仅缺用户运行时 API Key 的本地 `github:` / `npm:` / `pypi:` 组件自动启用凭据解耦落盘（`shouldDeferCredentialGatedStartup` -> `startup: requires-credentials`）。 | `cli`、`mcp`、`skill`、`dsh-plugin` 全形态通用 |
| **Stage 2** | `activation` & `startup`（激活、启动探测与磁盘回执核验） | 执行真实激活与启动探测：CLI 独立虚拟环境与入口探测；MCP stdio/`tools/list` 协议握手与声明工具暴露核对；Skill 清单规范化落盘；DSH Plugin 原生 Bundle 组合、`apply(ctx)` 激活与 `tests.mjs`（L1）[generated-plugin-install.ts](../../cli/commands/create/generated-plugin-install.ts#L83)。统一校验磁盘真实回执（`dsh-med/receipts/<installationId>.json` schema v2，`readVerifiedDiskReceipt`）并写入磁盘字节级 `receiptSha256`、脱敏诊断（`redactInstallDiagnostic`）与瞬时网络错误分类（`isTransientInstallFailure`）。 | `cli` 在 Stage 2 通过后即可完成准入；`mcp` / `skill` / `dsh-plugin` 完成本地安装回执核验 |
| **Stage 3** | `contract`（可选独立宿主契约与 Agent 集成回合） | 通过流水线可选 `contractCheck` 钩子，在两个互不共享状态的真实 DSH Profile 中依次执行冻结 `checks.mjs` 的：<br>• **L2 独立宿主行为**：`runtimeCheck(ctx, assert, { entryId, role })`，拒绝 mock `ctx` [user-entry-independent-check.ts](../../cli/commands/create/user-entry-independent-check.ts#L26)；<br>• **L3 真实测试 Agent 回合**：`integrationCheck(ctx, assert, { entryId, role, runTask })`，以确定性模型适配器驱动完整 DSH SDK Agent 回合并校验 `sessionQuery.readSession` 事件无损回放 [entry-integration-task.ts](../../cli/commands/create/entry-integration-task.ts#L24) · [generated-plugin-probe.ts](../../cli/commands/create/generated-plugin-probe.ts#L54)。（注：`outcome.stages.business` 始终保持 `unverified`，严守安装/契约验证与医学/业务有效性的边界。） | `skill`、生成本地 `mcp` 与 `dsh-plugin` 晋级 Formal 必过 Stage 3；日常 `install` / `repair` 默认仅跑 Stage 1–2，按需挂载 `contractCheck` |

## 6. `create`、`install`、`metaharness` 与 `sagemed-cli-dev` 的职责交界

| 职责 | `sagemed-cli`（用户与主 Agent 公开面） | `sagemed-cli-dev` / `metaharness`（治理、复查与装配面） |
|---|---|---|
| 目录检索与补缺决策 | `search` / `inspect` 检索核对；缺能力时调用 `create draft`（支持 `--type cli\|skill\|dsh-plugin`、全源 `--from`、默认四维或单角色） | 主 Agent 在 `metaharness` 任务中通过 `med_cli` 调用 `search`、`inspect` 与 `create` |
| 独立检查、准入与安装修复 | `create checks`（覆盖 Skill 与 Plugin 及争议修订）；`create build --checks ... --repair --repair-rounds 10`；**统一 `install` 命令面**：`install ENTRY_ID [--checks FILE] [--sandbox DIR]`、`install verify ENTRY_ID [--checks FILE] [--diagnostic]`（同时支持 `user/added/*` 与官方目录组件）、`install repair status\|run\|demote\|promote\|reset`（或 `--repair` 简写，维护用户双层回执） [install-cli.ts](../../cli/commands/install/install-cli.ts) · [install-verify-cli.ts](../../cli/commands/install/install-verify-cli.ts) · [install-repair-cli.ts](../../cli/commands/install/install-repair-cli.ts) | `sagemed-cli-dev repair sync-official ID [--apply]` 维护者专属回写官方 `entry-qa-policy.json`（同时保留 `sagemed-cli-dev check-entry` 与 `sagemed-cli-dev repair` 向下兼容别名）[repair-cli.ts](../../cli/dev-commands/repair/repair-cli.ts)；`sagemed-cli-dev catalog validate / rebind` 校验静态门禁并原子重绑全部 6 份 `graph/` 摘要文件 |
| 修订单维或整稿 | `create revise --draft ID --feedback TEXT [--role ROLE]` | `metaharness agent --repair-entry ID` 启动 DSH 修复工作副本 |
| 装配与实际运行 | `create build` 对所有类型统一输出 `formalEntryIds`；`install ENTRY_ID [--profile NAME]` 单独安装 | `metaharness generate / edit / assemble / run / feedback` 装配命名 Profile、导出 Preset Bundle 并记录任务反馈 |

## 7. 从生成到实际运行（端到端命令示例）

完成 `metaharness setup` 并导出模型密钥环境变量后，在仓库根目录执行：

```bash
# A. 从开源仓库一键生成并通过 Stage 1-2 验收晋级 Formal CLI 组件
sagemed-cli create draft "封装仓库声明式命令行工具" \
  --from https://github.com/REAL-Lab-NU/MedicalHarness --type cli > /tmp/cli-draft.json
sagemed-cli create build --draft CLI_DRAFT_ID --accept CLI_DIGEST

# B. 从论文（PDF / JATS XML / PMCID / DOI / arXiv）生成并通过 Stage 1-3 验收晋级 Formal Skill 组件
sagemed-cli create draft "将论文计算分析流程封装为可执行 Agent Skill" \
  --from ./paper.pdf --type skill > /tmp/skill-draft.json
sagemed-cli create checks --draft SKILL_DRAFT_ID --out /tmp/skill-checks.mjs
sagemed-cli create build --draft SKILL_DRAFT_ID --accept SKILL_DIGEST --checks /tmp/skill-checks.mjs

# C. 从论文提取运行机制插件并执行 Stage 1-3 DSH 准入与 10 轮自动修复
SAMPLE=docs/examples/metaharness/context
OUT=runs/paper-evidence-demo
mkdir -p "$OUT"
sagemed-cli create draft "按方法笔记实现证据上下文，严格保留提示段落名和默认文本。" \
  --from "$SAMPLE/method-note.md" --role contextMemory --new-plugin > "$OUT/draft.json"
sagemed-cli create review --draft DRAFT_ID > "$OUT/review.json"
sagemed-cli create build --draft DRAFT_ID --accept DIGEST \
  --checks "$SAMPLE/independent.mjs" --repair --repair-rounds 10 > "$OUT/build.json"
```

单独安装已准入组件时执行 `sagemed-cli install ENTRY_ID [--profile NAME]`（`--profile` 仅用于 `dsh-plugin`）。 [中文版主 README](../../README.zh.md#创造新组件) · [English README](../../README.md#create-new-components)

## 8. 验证记录

- **2026-12-11（合并为 `tests/paper2component` 单一权威目录并落地统一三阶段 `Install & Verify` 流水线后）**：
  - `pnpm run typecheck`、`pnpm run build`、`sagemed-cli-dev catalog validate`（9,633 Entries：9,617 `formal` / 16 `candidate`，含 167 个 `requires-credentials` 解耦条目，6,453 install targets）全通；
  - `install-cli.ts`、`repair-cli.ts`、`user-entry-install-check.ts` 与 `entry-check-cli.ts` 统一复用 `cli/core/installer/engine/install-execution.ts` 中的三阶段 `Install & Verify` 流水线（Stage 1 制品固定与凭据解耦、Stage 2 启动探测与磁盘回执 SHA-256 校验、Stage 3 可选 `contractCheck` 独立宿主契约与 Agent 集成回合），全仓 **30 套共 225 项确定性测试（224 pass / 0 fail / 1 skip）**（含新增 [test-unified-install-verify-pipeline.mjs](../../cli/tests/test-unified-install-verify-pipeline.mjs) 与 [test-create-contracts.mjs](../../cli/tests/test-create-contracts.mjs)）全绿；
  - **487 篇论文（336 篇 CNS 2024–2026 + 151 篇历史论文）全轨道实跑验证**：**`m` 轨道 423/424（99.76%）晋级 `FORMAL_READY`**（仅存 `H123` 1 个未转正插件真实跑满 10 轮 `exhausted`，`premature_exits_count = 0`）、**`s` 轨道 326/326（100%）晋级 `FORMAL_READY`**、**`r` 轨道 5 个新建 `FORMAL_READY` CLI + 1 个自动去重复用**（总计产出 **754 个 `FORMAL_READY` 组件**，扣除既有正式库同源 150 篇历史机制插件后**全新净增 341 个**），全部组件已汇总至 [tests/papers/past/generated/](../papers/past/generated/README.md)，详见 [UNIFIED_REPORT_V2.md](../papers/past/v2-pipeline/UNIFIED_REPORT_V2.md)。

# sagemed-cli 使用指南

[English](CLI.md) · 中文

[安装 CLI](docs/ecosystem-release.zh.md#安装-cli)后，按任务选择入口：

| 想做什么 | 命令 |
| --- | --- |
| 找组件 | `sagemed-cli search "任务或关键词"` |
| 看接口、来源和配置 | `sagemed-cli inspect "<entry-id>"` |
| 找依赖、上下游和替代组件 | `sagemed-cli neighbors "<entry-id>"` |
| 安装、三阶段验证与本地修复 | `sagemed-cli install "<entry-id>"` / `install verify` / `install repair` |
| 让 Agent 完成任务 | `sagemed-cli metaharness "任务"` |
| 从需求、论文或仓库创造组件 | `sagemed-cli create "需求"` / `create "需求" --from FILE\|PMC_ID\|URL` |
| 评估组件质量 | `sagemed-cli evaluate run --config run.yaml --live --fetch-sources` |

自然语言任务入口已随 [sagemed-cli 0.2.0](https://www.npmjs.com/package/sagemed-cli/v/0.2.0) 发布到 npm；旧版 0.1.0 用户可按[安装指南](docs/ecosystem-release.zh.md#安装-cli)升级，或继续使用 `sagemed-cli metaharness agent --prompt-file task.md`。运行任务前完成[模型配置](docs/metaharness-reference.zh.md#3-安装固定版本的-dsh)；评估前准备[匹配的评估引擎](docs/ecosystem-qc.zh.md#环境与使用)。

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

[配置与使用 Meta Harness](README.metaharness.zh.md)；在[智能体工作台](docs/ecosystem-release.zh.md#安装智能体工作台)中，直接发送任务消息即可。

用 `sagemed-cli check --scope metaharness` 运行基础闭环检查，加 `--id ID` 试跑当前 Preset 修订。运行时可用 `--runtime DIR` 指定。 [基础检查与五轮试跑](README.metaharness.zh.md#基础检查与五轮试跑)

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

论文输入使用已配置的模型与 PDF 读取工具。生成结果保留原文依据，经过审阅与安装检查后接入目录。[论文输入配置](docs/metaharness-reference.zh.md#8-从论文或其他-pdf-扩充生态)

<details>
<summary>查看草稿与继续修改</summary>

```bash
sagemed-cli create history
sagemed-cli create review --draft "<draft-id>"
sagemed-cli create build --draft "<draft-id>" --accept "<review-digest>"
sagemed-cli create revise --draft "<draft-id>" --feedback "补充来源页码与缺失字段检查"
```

用当前草稿 ID 和摘要继续。论文插件可在 `build` 加 `--checks independent.mjs --repair`，通过后用返回的 Formal Entry ID 通过 `sagemed-cli install` 安装到指定 Profile。 [完整命令](docs/cli-reference.zh.md#create-从需求论文或仓库创造组件)

</details>

### 配置 Skill 所需的 API

可选[部署 Entry 服务](services/entry-production/README.md)以增强需求调研，并配置服务地址（未配置时自动走本地模型 + 公开检索兜底）：

```bash
sagemed-cli metaharness edit api configure entry-service --base-url http://127.0.0.1:8093 --public
```

生成组件如需外部 API，按其配置要求填写真实服务地址和密钥环境变量名：

```bash
sagemed-cli metaharness edit api configure example --base-url https://api.example.org/v1 --key-env EXAMPLE_API_KEY
```

`example` 与 URL 是占位值。配置只记录变量名，密钥由调用进程的环境提供。`create --from` / `--paper` 使用 Meta Harness 的模型配置，无需 Entry 服务。

## 组件评估

准备组件清单、模型接口和[评估环境](docs/ecosystem-qc.zh.md)，再运行评分：

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

结果包含六维质量分数、理由和证据。这评估的是组件质量；任务中的智能体改进见 [Meta Harness](README.metaharness.zh.md#从执行到改进)。

## 参数与进阶操作

- `sagemed-cli --help`：常用入口；`sagemed-cli --help-all`：完整帮助。
- `sagemed-cli install --help`：安装、查看已安装与卸载的全部参数。
- [参数参考](CLI-FEATURES.zh.md)：参数范围、材料读取、脚本调用。
- [CLI 操作参考](docs/cli-reference.zh.md)：手工装配、兼容流程、目录维护。
- [Meta Harness 配置与命令参考](docs/metaharness-reference.zh.md)：运行环境、模型配置与排错。

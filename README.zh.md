<p align="center"><img src="assets/readme/logo.png" width="96" height="96" alt="书生·青囊 · SageMed Harness 标志" /></p>

<h1 align="center">SageMed Harness</h1>

<p align="center"><strong>面向医学智能体的开放组件生态</strong><br />发现医学能力，构建智能体，在任务反馈中持续改进。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sagemed-cli"><img src="https://img.shields.io/npm/v/sagemed-cli?style=flat-square&amp;logo=npm&amp;label=sagemed-cli&amp;color=2f6f5e" alt="sagemed-cli npm 包" /></a>
  <a href="https://www.npmjs.com/package/sagemed-harness"><img src="https://img.shields.io/npm/v/sagemed-harness?style=flat-square&amp;logo=npm&amp;label=sagemed-harness&amp;color=2f6f5e" alt="sagemed-harness npm 包" /></a>
  <a href="https://github.com/uni-medical/Sage-Med-Harness"><img src="https://img.shields.io/github/stars/uni-medical/Sage-Med-Harness?style=flat-square&amp;logo=github&amp;color=2f6f5e" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/CLI_%26_catalog-CC0--1.0-426f9b?style=flat-square" alt="CLI 与目录许可证：CC0-1.0" /></a>
  <a href="docs/ecosystem-licenses.md"><img src="https://img.shields.io/badge/Workbench-MIT-426f9b?style=flat-square" alt="工作台自有代码许可证：MIT" /></a>
  <a href="docs/ecosystem-release.zh.md#安装-cli"><img src="https://img.shields.io/badge/Node.js-24.9%2B-43853d?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="使用环境：Node.js 24.9+" /></a>
  <a href="https://uni-medical.github.io/sage-med-harness-homepage/"><img src="https://img.shields.io/badge/Website-SageMed_Harness-2f6f5e?style=flat-square" alt="SageMed Harness 官网" /></a>
</p>

<p align="center">
  <a href="https://arxiv.org/abs/2612.02356"><img src="https://img.shields.io/badge/arXiv-2612.02356-b31b1b?style=flat-square&amp;logo=arxiv&amp;logoColor=white" alt="在 arXiv 阅读论文 2612.02356" /></a>
  <a href="https://huggingface.co/papers/2612.02356"><img src="https://img.shields.io/badge/%F0%9F%A4%97_Hugging_Face-Papers-ffd21e?style=flat-square" alt="在 Hugging Face Papers 查看论文" /></a>
</p>

<p align="center"><a href="README.md">English</a> · 中文</p>

<p align="center"><a href="#快速开始">快速开始</a> · <a href="https://uni-medical.github.io/sage-med-harness-homepage/">浏览生态</a> · <a href="#文档">文档</a> · <a href="#智能体工作台">智能体工作台</a></p>

书生·青囊（SageMed Harness）汇集 **Skill、MCP、CLI 和 DSH 插件**，让医学能力可以被发现、理解、组合与复用。通过 **sagemed-cli** 检索组件、构建任务工作流、创造新能力并评估质量；通过**智能体工作台**，在对话中创建和改进医学智能体。

## 核心能力

| 能力 | 入口 | 可以做什么 |
| :--- | :--- | :--- |
| **发现组件** | `search` | 按任务检索，结合元数据与关联关系找到合适的能力。 |
| **理解组件** | `inspect` | 查看接口、配置、来源与质量信息。 |
| **探索关系** | `neighbors` | 查找依赖、上下游、替代与配套组件。 |
| **任务驱动执行** | `metaharness` | Agent 按任务检索、组合、安装并运行能力，依据反馈迭代。 |
| **创造组件** | `create` | 从需求创造组件，或从公开文献和本地论文生成、验收 DSH 插件。 |
| **评估质量** | `evaluate` | 对组件进行六维评估，生成包含理由与证据的质量卡。 |

## 快速开始

### 安装 CLI

需要 **Node.js 24.9+**，安装与升级使用同一命令：

```bash
npm install -g sagemed-cli
```

[安装与目录设置](docs/ecosystem-release.zh.md#安装-cli) · [离线生态包](docs/ecosystem-release.zh.md#离线生态包)

<p align="center"><img src="assets/readme/ecosystem.zh.svg" width="1040" alt="给出任务，Agent 检索医学能力、组合安装、执行任务，并依据反馈改进。" /></p>

### 把任务交给 Agent

完成[首次配置](README.metaharness.zh.md#开始使用)后，将任务用自然语言写入 `task.md`，运行：

```bash
sagemed-cli metaharness agent --prompt-file task.md
```

Agent 找到合适的组件，完成组合、安装和运行，再依据任务反馈改进，保留版本与修改依据。[使用指南](README.metaharness.zh.md)

<details>
<summary>自然语言快捷入口</summary>

`sagemed-cli` 也支持直接在命令中描述任务：

```bash
sagemed-cli metaharness "整理当前目录的肺癌文献，生成带来源的证据表和中文简报"
```

</details>

### 检索与探索组件

也可以独立检索组件、查看详情与关联关系：

```bash
sagemed-cli search "PubMed 文献检索" --limit 5
sagemed-cli inspect "<entry-id>"
sagemed-cli neighbors "<entry-id>"
```

### 安装组件

把 Entry 直接安装到你的 DSH Profile。先预览计划，再安装、查看已安装列表、按安装 ID 卸载：

```bash
sagemed-cli install "<entry-id>" --dry-run        # 只看计划：来源、目标位置、验证级别
sagemed-cli install "<entry-id>"                  # 安装（加 --install-only 跳过启动检查）
sagemed-cli install --list                       # 已安装组件、安装路径与安装时间
sagemed-cli install --status <installation-id>   # 查看单个安装回执
sagemed-cli uninstall "<installation-id>"
```

`install --list` / `--status` 读取 `DSH_HOME/dsh-med/receipts` 下的安装回执，只报告每个记录的安装路径是否仍然存在，不会重新运行启动或业务检查。安装回执如实标注实际执行到哪个验证阶段（`installation`、`activation`、`startup`、`business`）——未执行的阶段标为未验证，不会冒充通过。

### 创造新组件

Paper2Plugin 通过 `create` 将论文方法转成可审阅、可验收、可装配的 DSH 插件。以下用仓库自带的合成证据示例跑完整流程。在仓库根目录使用 [本分支构建的 CLI](docs/metaharness-reference.zh.md#2-安装-cli)，并完成 [DSH 与模型配置](docs/metaharness-reference.zh.md#4-配置模型与永久插件)。

**1. 生成草稿。** 示例从本地方法笔记生成单个上下文机制。也可用 `create draft "寻找可复用的上下文压缩机制" --search-papers` 检索开放全文后起草。

```bash
SAMPLE=examples/metaharness/context
OUT=runs/paper-evidence-demo
mkdir -p "$OUT"
sagemed-cli create draft '按方法笔记实现证据上下文，严格保留提示段落名和默认文本。' \
  --paper "$SAMPLE/method-note.md" --role contextMemory --new-plugin > "$OUT/draft.json"
```

`review-required` 和退出码 2 表示等待审阅。读取草稿的 `draft.draftId` 并打开实际制品。

**2. 审阅与验收。** 将 `DRAFT_ID` 和 `DIGEST` 替换为实际草稿 ID 和本次 `review` 返回的摘要。采纳前检查 `review.entries` 和 `materialFiles`。其中 `index.mjs` 的 `apply(ctx, config)` 是 DSH 装载插件时注册机制的入口。

```bash
sagemed-cli create review --draft DRAFT_ID > "$OUT/review.json"
sagemed-cli create build --draft DRAFT_ID --accept DIGEST \
  --checks "$SAMPLE/independent.mjs" --repair > "$OUT/build.json"
```

准入执行原生安装和自测、独立宿主行为检查，以及真实 DSH 测试 Agent 回合。示例验收核对新增要求是否进入模型实际收到的请求。通过后得到 `ready=true`，从 `plugins[0].entryId` 取 Formal ID。

失败版本保留为 Candidate。 `--repair` 沿用冻结的自测和验收文件修复实现，默认最多 5 轮。自测或设计需要调整时，用 `sagemed-cli create revise --draft DRAFT_ID --feedback "说明要修改的自测或设计"` 生成子草稿，然后用新 ID 和摘要重做第 2 步。

**3. 选入、装配并运行。** 将 `ENTRY_ID` 替换为上一步返回的 Formal ID。首次用下列 Harness ID，重复试用时换一个新 ID。

```bash
sagemed-cli search ENTRY_ID
sagemed-cli metaharness generate --id paper-evidence-demo \
  --query '汇总合成证据记录' --entry ENTRY_ID
sagemed-cli metaharness edit --id paper-evidence-demo --revision 1 \
  --patch "$SAMPLE/review.patch.json" --reason '审阅合成证据任务'
sagemed-cli metaharness assemble --id paper-evidence-demo > "$OUT/assembly.json"
sagemed-cli metaharness run --id paper-evidence-demo \
  --prompt-file "$SAMPLE/task.md" --cwd "$OUT" > "$OUT/run.json"
```

`assembly.json` 记录实际安装的插件和命名 Profile。回合完成时 `run.json` 记录 `status=completed`、`finalResponse` 和 `usage`。核对来源 E-01、日期 2026-01-15 和仍待复核的分母。直接装入指定 Profile 用 `sagemed-cli create install --id ENTRY_ID --profile NAME`。

[完整 CLI 参数](docs/cli-reference.zh.md#create-从需求或论文创造组件) · [论文插件实现与修复](src/paper2plugin/README.md)

### 评估组件质量

组件作者配置[评估引擎](docs/ecosystem-qc.zh.md#环境与使用)、组件清单与模型接口后运行：

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

评估风险披露、文档完备、接口一致性、可维护性、成本意识和医学相关性，生成带理由与证据的质量卡。[评估指南](docs/ecosystem-qc.zh.md)

### 安装智能体工作台（DSH 插件）

以下命令用于自行运行的 DSH Web profile。桌面版的 desktop profile 由应用管理，请使用应用的插件页面。

安装 npm 包到默认 Web profile（公开发布状态见顶部 npm 徽章）：

```bash
dsh plugin --profile web add sagemed-harness
```

如使用其他自行运行的 profile，请将 `web` 换成实际名称。插件自带 CLI 和组件目录，装完即可检索。

## 智能体工作台

基于 DeepSeek Harness，从一个任务出发，在对话中**创建、运行、改进并复用医学智能体**。

- **按需创建**：描述任务，检索和组合所需组件，在当前对话中直接运行。
- **持续改进**：按反馈调整提示词、技能和工具流程。开启对比优化时，在同批任务上验证新旧版本，保留有效提升，回退无效改动。
- **保存复用**：将满意的智能体保存到「我的智能体」，后续任务直接使用，也可继续改进，积累自己的医学智能体库。

[安装智能体工作台](docs/ecosystem-release.zh.md#安装智能体工作台)

| 组件生态 | 能力星图 |
| :---: | :---: |
| <a href="assets/readme/catalog.zh.png"><img src="assets/readme/catalog.zh.png" alt="组件生态：检索组件、查看质量信息并接入任务。" /></a> | <a href="assets/readme/atlas.zh.png"><img src="assets/readme/atlas.zh.png" alt="能力星图：探索依赖、配套、替代与共现关系。" /></a> |
| 检索组件、查看质量信息并接入任务。 | 探索依赖、配套、替代与共现关系。 |

## 文档

| 想做什么 | 阅读文档 |
| :--- | :--- |
| 安装 CLI 或工作台 | [安装指南](docs/ecosystem-release.zh.md) |
| 检索、理解和创造组件 | [CLI 使用指南](CLI.zh.md) |
| 执行任务、改进并复用智能体 | [Meta Harness](README.metaharness.zh.md) |
| 为组件评分并生成质量卡 | [组件质量评估](docs/ecosystem-qc.zh.md) |
| 开发与接入 | [架构说明](docs/architecture.zh.md) |
| 了解使用与分发许可 | [许可证与来源范围](docs/ecosystem-licenses.md) |

欢迎通过 [Issues](https://github.com/uni-medical/Sage-Med-Harness/issues) 和 [Pull Requests](https://github.com/uni-medical/Sage-Med-Harness/pulls) 贡献组件、改进文档或反馈问题。

## 致谢

感谢 [DeepSeek Harness 团队](https://github.com/deepseek-ai/deepseek-harness)、[Model Context Protocol](https://modelcontextprotocol.io/) 社区，以及目录中各上游组件的作者和维护者。

## 许可

SageMed Harness 自有代码与目录贡献采用 **[CC0-1.0](LICENSE)**；书生·青囊插件自有代码采用 **MIT**。第三方组件、依赖与服务保留各自的许可证和条款，详见[许可范围](docs/ecosystem-licenses.md)。

<p align="center"><img src="assets/readme/logo.png" width="96" height="96" alt="书生·青囊 · Sage Med-Harness 标志" /></p>

<h1 align="center">Sage Med-Harness</h1>

<p align="center"><strong>面向医学智能体的开放组件生态</strong><br />发现医学能力，构建智能体，在任务反馈中持续改进。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sagemed-cli"><img src="https://img.shields.io/npm/v/sagemed-cli?style=flat-square&amp;logo=npm&amp;label=sagemed-cli&amp;color=2f6f5e" alt="sagemed-cli npm 包" /></a>
  <a href="https://www.npmjs.com/package/sagemed-harness"><img src="https://img.shields.io/npm/v/sagemed-harness?style=flat-square&amp;logo=npm&amp;label=sagemed-harness&amp;color=2f6f5e" alt="sagemed-harness npm 包" /></a>
  <a href="https://github.com/uni-medical/Sage-Med-Harness"><img src="https://img.shields.io/github/stars/uni-medical/Sage-Med-Harness?style=flat-square&amp;logo=github&amp;color=2f6f5e" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/CLI_%26_catalog-CC0--1.0-426f9b?style=flat-square" alt="CLI 与目录许可证：CC0-1.0" /></a>
  <a href="docs/ecosystem-licenses.md"><img src="https://img.shields.io/badge/Workbench-MIT-426f9b?style=flat-square" alt="工作台自有代码许可证：MIT" /></a>
  <a href="docs/ecosystem-release.zh.md#安装-cli"><img src="https://img.shields.io/badge/Node.js-24.9%2B-43853d?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="使用环境：Node.js 24.9+" /></a>
  <a href="https://uni-medical.github.io/sage-med-harness-homepage/"><img src="https://img.shields.io/badge/Website-Sage_Med--Harness-2f6f5e?style=flat-square" alt="Sage Med-Harness 官网" /></a>
</p>

<p align="center">
  <a href="https://arxiv.org/abs/2612.02356"><img src="https://img.shields.io/badge/arXiv-2612.02356-b31b1b?style=flat-square&amp;logo=arxiv&amp;logoColor=white" alt="在 arXiv 阅读论文 2612.02356" /></a>
  <a href="https://huggingface.co/papers/2612.02356"><img src="https://img.shields.io/badge/%F0%9F%A4%97_Hugging_Face-Papers-ffd21e?style=flat-square" alt="在 Hugging Face Papers 查看论文" /></a>
</p>

<p align="center"><a href="README.md">English</a> · 中文</p>

<p align="center"><a href="#智能体工作台">智能体工作台</a> · <a href="#快速开始">快速开始</a> · <a href="https://uni-medical.github.io/sage-med-harness-homepage/">浏览生态</a> · <a href="#文档">文档</a></p>

书生·青囊（Sage Med-Harness）汇集万级医学 **Skill、MCP、CLI 和 DSH 插件**，让医学能力可以被发现、理解、组合与复用。依托 **DSH 智能体工作台** 与 **sagemed-cli**，智能体从真实医学任务出发，按需装配组件，在执行反馈中持续演进。

<p align="center"><img src="assets/readme/ecosystem.zh.svg" width="1040" alt="给出任务，Agent 检索医学能力、组合安装、执行任务，并依据反馈改进。" /></p>

## 核心能力

| 能力 | 入口 | 可以做什么 |
| :--- | :--- | :--- |
| **发现组件** | `search` | 按任务检索，结合元数据与关联关系找到合适的能力。 |
| **理解组件** | `inspect` | 查看接口、配置、来源与质量信息。 |
| **探索关系** | `neighbors` | 查找依赖、上下游、替代与配套组件。 |
| **安装管理** | `install` / `uninstall` | 预览计划、安装到 DSH Profile、查看安装回执与按 ID 卸载。 |
| **任务驱动执行** | `metaharness` | Agent 按任务检索、组合、安装并运行能力，依据反馈迭代。 |
| **创造组件** | `create` | 从自然语言需求、本地论文、PMCID 或公开仓库生成可验收的 DSH 插件。 |
| **评估质量** | `evaluate` | 对组件进行六维评估，生成包含理由与证据的质量卡。 |

## 智能体工作台

基于 DeepSeek Harness，打开侧边栏的 **Sage Med-Harness**，从一个任务出发，在对话中**创建、运行、改进并复用医学智能体**：

- **按需创建**：描述任务，检索和组合所需组件，在当前对话中直接运行。
- **持续改进**：按反馈调整提示词、技能和工具流程。开启对比优化时，在同批任务上验证新旧版本，保留有效提升，回退无效改动。
- **保存复用**：将满意的智能体保存到「我的智能体」，后续任务直接使用，也可继续改进，积累自己的医学智能体库。

| 智能体工作台 |
| :---: |
| <a href="assets/readme/workbench.zh.png"><img src="assets/readme/workbench.zh.png" alt="Sage Med-Harness 智能体工作台：从一个医学问题开始，在对话中组合组件、执行任务并保存复用。" /></a> |
| 从一个医学问题开始，在对话中组合组件、执行任务并保存复用。 |

| 组件生态 | 能力星图 |
| :---: | :---: |
| <a href="assets/readme/catalog.zh.png"><img src="assets/readme/catalog.zh.png" alt="组件生态：检索组件、查看质量信息并接入任务。" /></a> | <a href="assets/readme/atlas.zh.png"><img src="assets/readme/atlas.zh.png" alt="能力星图：探索依赖、配套、替代与共现关系。" /></a> |
| 浏览万级组件、查看质量信息并带入任务。 | 在交互图谱中探索组件依赖、配套、替代与共现关系。 |

## 快速开始

### 给 AI Agent 的快捷指令

**安装 CLI 并执行任务：**

```text
帮我全局安装 sagemed-cli（npm install -g sagemed-cli）并确认可用；然后用 `sagemed-cli metaharness "<填写你的医学任务>"` 自动检索并组合已验证的医学组件执行任务。如遇目录缺失的能力，先用 `sagemed-cli create "<需求描述>" --from <本地PDF / PMCID / GitHub仓库URL>` 生成草稿并把审阅摘要发我确认，再执行 `create build` 与 `install`。
```

**在 DSH 中安装工作台插件：**

```text
请通过原生插件管理器安装并启用 sagemed-harness，核对安装回执，并告诉我是否需要重启。
```

---

### 方式一：DSH 智能体工作台

青囊 0.1.5 支持 Harness 0.2.2-alpha.2 至 0.2.3-alpha.4，以及 0.3.0-alpha.1 至 0.3.0-rc.2。Desktop 和 Harness 使用不同的版本号。独立运行 Harness 从 0.2.3-alpha.2 起需要 Node.js `^24.22.3 || >=26.13.1`，更早的兼容版本需要 Node.js 24.9 以上。独立包内置 CLI 与组件目录。

1. **安装 `sagemed-harness`**
   - **DSH Desktop**：打开 **Plugins → Add plugin**，输入 `sagemed-harness` 安装并按提示重启。
   - **DSH Web / CLI**：
     ```bash
     dsh plugin --profile web add --config.package-import-method=copy sagemed-harness
     ```
2. **打开并开始使用**
   - 点击侧边栏的 **Sage Med-Harness**，输入研究任务或从 **组件生态** / **能力星图** 选择组件带入，在对话中试用并保存到「我的智能体」。

[工作台安装、校验文件与离线生态包指南](docs/ecosystem-release.zh.md#安装智能体工作台)

---

### 方式二：终端 CLI（`sagemed-cli`）

需要 **Node.js 24.9+**，安装与升级使用同一命令：

```bash
npm install -g sagemed-cli
```

#### 1. 检索、查看与安装组件

```bash
sagemed-cli search "PubMed 文献检索" --limit 5
sagemed-cli inspect "<entry-id>"
sagemed-cli neighbors "<entry-id>"

# 先预览安装计划，再正式安装、查看回执与卸载
sagemed-cli install "<entry-id>" --dry-run
sagemed-cli install "<entry-id>"
sagemed-cli install --list
sagemed-cli uninstall "<installation-id>"
```

安装回执仅记录实际通过的验证阶段，详见 [CLI 使用指南](CLI.zh.md#安装组件)。

安装 GitHub Skill 时，安装器从固定来源整理 `SKILL.md` 的文件名和 YAML 声明，保留正文和调用约束，并用已审核的目录元数据补齐缺项。含义不明确的声明需审核。用安装回执中的 `plan.details.skillRuntimeName` 可以在 DSH 中按名查找 Skill。

#### 2. 把任务直接交给 Agent（`metaharness`）

完成一次[运行环境与模型配置](README.metaharness.zh.md#开始使用)后，直接用自然语言描述任务：

```bash
sagemed-cli metaharness "整理当前目录的肺癌文献，生成带来源的证据表和中文简报"
```

Agent 自动检索、组合、安装并执行所需组件，并依据反馈持续迭代、保留版本与修改依据。[Meta Harness 使用指南](README.metaharness.zh.md)

#### 3. 创造新组件

<a id="创造新组件"></a>

从自然语言需求、本地 PDF/文档、PMCID 或公开 GitHub/HTTPS 页面生成可审阅、可验收、可安装的组件：

```bash
# 直接输入自然语言需求（加 --offline 仅查本地目录）
sagemed-cli create "寻找可复用的上下文压缩机制"

# --from 自动识别本地文件、PMCID、GitHub 仓库与公开 HTTPS 页面
sagemed-cli create "按这篇论文提取可执行方法" --from ./method.pdf
sagemed-cli create "从开放论文构建组件" --from PMC7094941
sagemed-cli create "参考开源仓库封装组件" --from https://github.com/org/repo
```

<details>
<summary>端到端演练：起草 → 审阅 → 独立验收与自动修复 → 安装</summary>

以下使用仓库自带的合成证据示例演示（需先完成 [CLI 构建](docs/metaharness-reference.zh.md#2-安装-cli) 与 [DSH 与模型配置](docs/metaharness-reference.zh.md#4-配置模型与永久插件)）。

**1. 生成草稿**：返回 `review-required` 和退出码 2 表示等待审阅，读取输出中的 `draft.draftId`。

```bash
SAMPLE=examples/metaharness/context
OUT=runs/paper-evidence-demo
mkdir -p "$OUT"
sagemed-cli create '按方法笔记实现证据上下文，严格保留提示段落名和默认文本。' \
  --from "$SAMPLE/method-note.md" --role contextMemory --new-plugin > "$OUT/draft.json"
```

**2. 审阅、验收并安装**：将 `DRAFT_ID` 和 `DIGEST` 替换为 `review` 返回值；`--repair` 失败时沿用冻结检查自动修复最多 5 轮；`ready=true` 后取 `plugins[0].entryId` 统一安装。

```bash
sagemed-cli create review --draft DRAFT_ID > "$OUT/review.json"
sagemed-cli create build --draft DRAFT_ID --accept DIGEST \
  --checks "$SAMPLE/independent.mjs" --repair > "$OUT/build.json"
sagemed-cli install ENTRY_ID --profile my-profile
```

需要修改自测或设计时，执行 `sagemed-cli create revise --draft DRAFT_ID --feedback "修改意见"` 生成子草稿后重复第 2 步。

[完整 CLI 参数](docs/cli-reference.zh.md#create-从需求论文或仓库创造组件) · [终端端到端装配（Meta Harness）](README.metaharness.zh.md)

</details>

<details>
<summary>评估组件质量</summary>

配置[评估引擎](docs/ecosystem-qc.zh.md#环境与使用)、组件清单与模型接口后运行：

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

评估风险披露、文档完备、接口一致性、可维护性、成本意识和医学相关性，生成带理由与证据的质量卡。[评估指南](docs/ecosystem-qc.zh.md)

</details>

[安装与目录设置](docs/ecosystem-release.zh.md#安装-cli) · [离线生态包](docs/ecosystem-release.zh.md#离线生态包) · [完整 CLI 使用指南](CLI.zh.md)

## 文档

| 想做什么 | 阅读文档 |
| :--- | :--- |
| 安装 CLI 或工作台 | [安装指南](docs/ecosystem-release.zh.md) |
| 检索、安装和创造组件 | [CLI 使用指南](CLI.zh.md) |
| 执行任务、改进并复用智能体 | [Meta Harness](README.metaharness.zh.md) |
| 为组件评分并生成质量卡 | [组件质量评估](docs/ecosystem-qc.zh.md) |
| 开发与接入 | [架构说明](docs/architecture.zh.md) |
| 了解使用与分发许可 | [许可证与来源范围](docs/ecosystem-licenses.md) |

欢迎通过 [Issues](https://github.com/uni-medical/Sage-Med-Harness/issues) 和 [Pull Requests](https://github.com/uni-medical/Sage-Med-Harness/pulls) 贡献组件、改进文档或反馈问题。

## 致谢

感谢 [DeepSeek Harness 团队](https://github.com/deepseek-ai/deepseek-harness)、[Model Context Protocol](https://modelcontextprotocol.io/) 社区，以及目录中各上游组件的作者和维护者。

## 许可

Sage Med-Harness 自有 CLI 与目录贡献采用 **[CC0-1.0](LICENSE)**；工作台插件自有代码采用 **MIT**。第三方组件、依赖与服务保留各自的许可证和条款，详见[许可范围](docs/ecosystem-licenses.md)。

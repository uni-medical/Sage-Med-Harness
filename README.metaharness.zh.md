# 用 Meta Harness 完成任务

[English](README.metaharness.md) · 中文

**给出任务，让 Agent 检索医学能力、组合安装、执行核验，再依据反馈改进。**

## 在工作台中使用

[安装智能体工作台](docs/ecosystem-release.zh.md#安装智能体工作台)后，直接在对话中描述目标、材料和交付要求。例如：

> 根据上传的肺癌文献，提取研究设计、样本量与主要结论，生成带来源的证据表和中文简报。优先复用已有组件，缺少能力时再补齐。

生成的智能体可在当前对话中直接试用。继续提出反馈即可改进；满意后点击「保存」，进入「我的智能体」，供后续任务复用。创建与试用不要求先跑对比评测。

## 开始使用

CLI 用户先[安装 sagemed-cli](docs/ecosystem-release.zh.md#安装-cli)，再完成一次[DSH 运行环境与模型配置](docs/metaharness-reference.zh.md#3-安装固定版本的-dsh)。

`sagemed-cli`（`0.2.0+`）支持直接输入任务，默认在当前目录执行：

```bash
sagemed-cli metaharness "整理当前目录的肺癌文献，生成带来源的证据表和中文简报"
```

长任务可用 `sagemed-cli metaharness --prompt-file task.md`。

**旧版兼容**：仍使用 0.1.0 时，可按[安装指南](docs/ecosystem-release.zh.md#安装-cli)升级到 0.2.0；暂不升级则将任务写入 `task.md`，运行：

```bash
sagemed-cli metaharness agent --prompt-file task.md
```

Agent 通过同一套 `med_cli` 工具完成检索、组合和执行，按任务调用所需能力。所选组件需要外部服务时，再补齐对应配置。

## 从执行到改进

**描述任务 → 组合能力 → 执行核验 → 反馈改进 → 保存复用**

工作台可按任务反馈修订智能体。需要对比优化时，设置尝试轮次，在同批任务上比较候选与父代，只保留有效且正向提升的改动。修改对象是提示词、技能和工具流程，模型参数保持不变。

CLI 的关联修订当前最多一轮；工作台提供多轮对比优化。组件组合、运行结果和修改依据随版本保留。

## 创造组件

直接从自然语言需求、本地论文、PMCID 或公开仓库生成可审阅的组件：

```bash
sagemed-cli create "提取文献中的研究设计和主要结论"
sagemed-cli create "按论文实现方法组件" --from ./paper.pdf
```

未配置 [Entry 服务](CLI.zh.md#配置-skill-所需的-api) 时，`create` 优先复用现有 Formal 目录，存在缺口时自动结合本地模型与只读公开文献/仓库调研兜底（加 `--offline` 仅查本地）。审阅后用 `create build --accept DIGEST --checks independent.mjs --repair` 跑独立验收，拿到 Formal Entry ID 后即可由 `metaharness` 选入、装配并运行。 [从生成到装配并运行的完整示例](README.zh.md#创造新组件)

## 进一步使用

- [检索组件、查看详情与关系](CLI.zh.md)
- [评估组件质量](docs/ecosystem-qc.zh.md)
- [模型配置、完整命令与排错](docs/metaharness-reference.zh.md)

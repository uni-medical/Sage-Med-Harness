<!-- LOCKED: false -->

# Paper2Component 图表索引

从[五步总流程](./01-overview/paper2component-flow.svg)看一次组件生成。需要追踪哪条提示词接收了哪些字段、失败后回到哪里，打开[提示词全景图](./01-overview/prompt-panorama.svg)。在浏览器中单独打开 SVG，可点击编号节点查看原文。

[返回流程说明](../README.md) · [提示词目录](../prompts/README.md) · [四个终点与恢复方法](../04-termination-points.md)

## 01　总览

| 图 | 适合查看 | 文件 |
|---|---|---|
| [五步总流程](./01-overview/paper2component-flow.svg) | 功能提取、复用、选型、生成、验收与 E01–E04 | [PNG](./01-overview/paper2component-flow.png) · [图源](./01-overview/paper2component-flow.mmd) |
| [提示词调用与反馈循环](./01-overview/prompt-panorama.svg) | 19 份提示词、校验反馈、修订路径和图谱快照 | [PNG](./01-overview/prompt-panorama.png) · [图源](./01-overview/prompt-panorama.mmd) |

## 02　五个步骤

| 步骤 | 重点 | 图源 |
|---|---|---|
| [1　提取功能](./02-steps/step-1-functions.png) | 从原文提取功能，按交付结果分组 | [Mermaid](./02-steps/step-1-functions.mmd) |
| [2　检索与复用](./02-steps/step-2-reuse.png) | 归组后的 `needs` 如何与引文、目录候选和仓库入口一起交给 2-01 与 3-01 | [Mermaid](./02-steps/step-2-reuse.mmd) |
| [3　选型与依赖](./02-steps/step-3-plan.png) | 比较四类组件，确定主项和必需依赖 | [Mermaid](./02-steps/step-3-plan.mmd) |
| [4　生成与预检](./02-steps/step-4-precheck.png) | 各类制品的检查、重试和缺口记录 | [Mermaid](./02-steps/step-4-precheck.mmd) |
| [5　审阅、验收与修复](./02-steps/step-5-review.png) | 从草稿审阅到隔离安装、修复重验、联合验收与四个终点 | [Mermaid](./02-steps/step-5-review.mmd) |

## 03　组件专项

| 图 | 适合查看 | 图源 |
|---|---|---|
| [组件状态](./03-components/create-status.png) | 单个组件在 `candidate` 和 `formal` 之间如何变化 | [Mermaid](./03-components/create-status.mmd) |
| [Python 仓库接入](./03-components/python-repository.svg) | 如何固定入口、收集依赖、校验摘要，以及缺文件或缺运行资源时如何恢复 | [Mermaid](./03-components/python-repository.mmd) |

## 04　批量生成与历史回放

[批量流程图](./04-batch/paper-batch.svg) · [PNG](./04-batch/paper-batch.png) · [图源](./04-batch/paper-batch.mmd) · [批处理命令](../../../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证)

下表按 2026-12-15 的 UTC 批次编号区分两次 D01 回放。每批各 100 篇。13:12 的图与原始报告一起保存，此处直接引用。

| 批次 | 流向图 | E01 未产出组件 | E02 全部候选 | E03 部分交付 | E04 完整交付 |
|---|---|---:|---:|---:|---:|
| [13:12](../../runs/d01-trajectory-20261215T1312Z/README.md) | [SVG](../../runs/d01-trajectory-20261215T1312Z/d01-endpoints.svg) · [PNG](../../runs/d01-trajectory-20261215T1312Z/d01-endpoints.png) · [图源](../../runs/d01-trajectory-20261215T1312Z/d01-endpoints.mmd) | 46 | 2 | 51 | 1 |
| [09:44](../../runs/d01-prompts-20261215T0944Z/README.md) | [SVG](./04-batch/d01-0944-endpoints.svg) · [PNG](./04-batch/d01-0944-endpoints.png) · [图源](./04-batch/d01-0944-endpoints.mmd) | 66 | 2 | 31 | 1 |

同名的 `.mmd`、`.svg` 和 `.png` 属于同一张图。修改时编辑 `.mmd`，再更新同目录下已有的导出文件。

<!-- LOCKED: false -->

# 04　四个终点与恢复方法

[固定用例怎样定位差异](./termination-analysis/fixed-cases.md) · [按组件查候选原因](../domain_resources/README.md#本轮候选缺口)

[五步总流程](./README.md) · [目标分流与修复](./01-target-routing.md) · [结构化提示词](./prompts/README.md) · [四个终点的原因分析](./termination-analysis/README.md)

[批处理](./README.md#批量生成审阅与断点恢复)沿用这四个终点。`notStarted`、`unfinished` 和 `errors` 用于定位调度问题，`retryable` 指示该阶段能否续跑。它们均不改变组件状态。

**先处理能继续的目标，最后再给本轮一个结果。** 一项缺少工具、脚本无效或重验次数用完，先记下原因。只要还有独立目标可处理，就继续执行。黄色只标出本轮终点。

[![从材料、评估、生成到验收的四个终点](./diagrams/01-overview/paper2component-flow.png)](./diagrams/01-overview/paper2component-flow.svg)

[提示词与循环反馈全景](./diagrams/01-overview/prompt-panorama.svg) · [主图源文件](./diagrams/01-overview/paper2component-flow.mmd) · [CLI 判定](../../../cli/commands/create/component-status.ts) · [草稿和恢复动作](../../../cli/commands/create/entry-add-draft.ts)

## 1. 本轮停在哪里

点击终点名称查看对应的失败原因、反馈路径、实测记录或交付范围。

| 终点 | 什么时候出现 | 下一步 |
|---|---|---|
| <a id="e01"></a>**[E01　未产出组件](./termination-analysis/E01.md)** | `totalCount=0`，没有新制品和复用入口，跳过安装 | [无有效计划](./termination-analysis/E01.md#planning)时查 `blockedReason`、`draft.error` 或 `unavailable`，补来源或按 `retry-planning` 重试。[有计划](./termination-analysis/E01.md#empty-plan)时查 `typeAssessments`、`outcomes` 和 `routingPlan.pending`，核对跳过理由、补材料或定向修订 |
| <a id="e02"></a>**[E02　全部候选](./termination-analysis/E02.md)** | 已有组件，检查、登记或验收停下，尚无 `formal` | 查 `checkFailures`、`taskCheck`、`admissions`、组件的 `reason` 或 `jointCheck`。只修出错的检查、实现或运行条件，保留验收要求 |
| <a id="e03"></a>**[E03　部分交付](./termination-analysis/E03.md)** | 至少一个 `formal`，但 `ready=false`。可能仍缺功能，即使已有组件全部通过 | 列出 `usableEntryIds`，核对缺口和受影响的依赖。先处理未交付部分，已有组件全过时无需重复安装 |
| <a id="e04"></a>**[E04　完整交付](./termination-analysis/E04.md)** | `ready=true`。组件非空且全部可用，计划完整，依赖满足，适用的联合验收通过 | 交付可用 ID 和验收范围。离线目录核对、真实任务效果、发布审查分别说明 |

CLI 在返回值中给出 `endpoint`，例如 `{"code":"E03","label":"部分交付"}`。待审阅、准备检查或等待首次构建时为 `null`。`null` 表示仍在推进，不另设终点。命令参数错误等不进入流程的异常仍按命令错误处理。

- **组件状态**只有 `candidate / formal`。有制品或复用 ID 就计入 `candidate`，通过验收后才计入 `formal`。待审阅、缺条件、合装冲突及重验未通过均记录具体原因。未生成的功能只进缺口清单。`completed` 表示已登记，整稿完成只认 `ready`。
- **先按功能找原因。** `pending` 中四栏都空的功能没有占位组件。`planningIssues` 标明隔离的规划冲突，查看 `functionId` 与 `reason` 后重新规划。独立目标继续验收。如果最终没有任何组件，才记 E01。
- **有选项却跳过时先复核。** `next` 会分别列出有选项却跳过和无选项的功能数。前者先查候选不能满足哪条必要条件，后者先核对从已给输入到输出缺少哪一步。
- **检查与构建分开。** 自动草稿的插件检查脚本最多生成 3 次。某项始终无效时，`create checks` 返回 `checkFailures[].retryArgs`，继续处理其他目标。`generated` 和 `buildArgs` 只含成功项。部分脚本可用时仍可继续审阅，全部失败时本次检查受阻。存在失败时退出码为 2。
- **回看历史。** `create review` 和 `create history` 根据保存的草稿与构建记录重新判定。脚本生成失败只在该次 `checks` 输出中报告，不改动已审阅的组件、摘要或之前的验收记录。已有验收结论优先保留。`med_cli` 的精简响应也会保留终点和组件计数。检查项过多时，从 `fullOutputPath` 读取详细的重试参数。
- **重试有上限。** 提取、分组、类型评估和组合提案每个结构化请求含首次最多 5 次。组件修复每轮最多 6 份提案，每项每次命令最多 10 次实际重验。[具体计数](./01-target-routing.md#repair-limits) Python 环境选择失败只反馈校验错误，实际换环境重验才占重验次数。Skill 的带反馈重算和去掉反馈后的复验各计一次。未通过的组件仍为 `candidate`。

[安装与验收回归测试](../../install/README.md)覆盖无组件、等待验收、缺资源、合装冲突、部分交付和完整交付。

## 2. D01 实测与回放

**2026-12-16 重新实测 100 篇。** 首轮 E01 有 28 篇，E02 有 33 篇，E03 有 39 篇，E04 有 0 篇。只有 55 篇到达安装验收阶段。查看[各环节的停止原因](./termination-analysis/README.md)和[实测与复测对照](../runs/d01-foundation-20261216T0957Z/README.md)。

### 2026-12-15 的两批回放

**使用 13:12 UTC 批次保存的草稿和验收结果重新汇总。** 仅有有效制品或复用入口的草稿进入工程验收。下面按原始 100 篇统计，另做的 8 篇复测和 4 篇固定目标复测均未重复计入。

| E01 未产出组件 | E02 全部候选 | E03 部分交付 | E04 完整交付 |
|---:|---:|---:|---:|
| 46 篇 | 2 篇 | 51 篇 | 1 篇 |

- **E01** 中 3 篇未形成有效计划，主测时局部目标冲突使整稿停下。固定原回复回放时保留 9 个可独立规划的目标，仍须生成和验收。
- **E01** 另有 43 篇已形成计划。其中 37 篇没有可用选项，5 篇有选项但全部跳过，1 篇生成时受阻。第一种无须再请求组合提案，第二种要检查未采用的理由，第三种要看预检缺口。
- **E02** 的 2 篇均无通过项。0561 缺配置，2474 的两个 Skill 安装名冲突。3 个组件回放均为 `candidate`，分别补齐配置或解决冲突后重验。
- **E03** 的 51 篇中，48 篇已有组件全部通过仍缺功能，另 3 篇同时有通过和未通过的组件。按 `functionId` 查 `primaryId`，单列仅有辅助入口通过的功能。
- **E04** 的 1 篇为 3180，三个主项均通过，计划无缺口。默认 Skill 加载检查仍有明确的验证范围。

全批 97 份有效计划共有 669 个目标。118 个新建、24 次复用，527 个未产出。后者对应 529 组待补功能，跨 E01、E02、E03 分布。[按功能和目标核对缺口](./termination-analysis/E01.md#target-gaps) · [核对修复与重验](./termination-analysis/E03.md#repair-traces)

[本轮实测报告](../runs/d01-trajectory-20261215T1312Z/README.md) · [本轮流向图](../runs/d01-trajectory-20261215T1312Z/d01-endpoints.svg) · [逐项查看功能交接](../runs/d01-trajectory-20261215T1312Z/need-flow.csv)

### 上一轮的 100 份草稿回放

[![D01 四个终点分别有 66、2、31、1 篇](./diagrams/04-batch/d01-0944-endpoints.png)](./diagrams/04-batch/d01-0944-endpoints.svg)

用当前的 `entryAddDraftView` 只读加载 [100 份主测记录](../runs/d01-prompts-20261215T0944Z/current-sources.csv)，逐篇核对终点、`ready`、组件数和通过数。每篇只计一次，补跑另列。这里复用历史生成和验收证据，未重新调用模型。

| E01 未产出组件 | E02 全部候选 | E03 部分交付 | E04 完整交付 |
|---:|---:|---:|---:|
| 66 篇 | 2 篇 | 31 篇 | 1 篇 |

**最容易误判的是 E03。** 31 篇中有 26 篇的已有组件全部通过，仍有功能未交付。其余 5 篇同时有通过和未通过的组件。90 篇形成有效计划，共 [379 个目标](../runs/d01-prompts-20261215T0944Z/current-targets.csv)，314 个未交付，38 个新建，27 个复用。[65 次组件验收](../runs/d01-prompts-20261215T0944Z/current-components.csv)中有 58 次通过，7 次未通过。按当前两种状态汇总为 58 次 formal、7 次 candidate。

[主测报告](../runs/d01-prompts-20261215T0944Z/README.md) · [逐篇原始明细](../runs/d01-prompts-20261215T0944Z/paper-flow.csv) · [失败记录](../runs/d01-prompts-20261215T0944Z/failures.csv) · [回放图源](./diagrams/04-batch/d01-0944-endpoints.mmd)

<details>
<summary>核对原始报告中的 P 编号和补跑记录</summary>

原始报告按原因细分。P01 至 P05 归入 E01，P06、P07、P08 分别对应 E02、E03、E04。

| 历史原因 | 篇数 | 上轮实际发生了什么 | 归入终点 |
|---|---:|---|---|
| <a id="p01"></a>**P01** 引文校验失败 | 1 | 2382 的第 3 项功能未通过原文编号校验 | [E01](./termination-analysis/E01.md) |
| <a id="p02"></a>**P02** 规划未通过 | 9 | 5 篇选了未获评估支持的入口，2 篇超时，1 篇漏掉功能，1 篇主项冲突 | [E01](./termination-analysis/E01.md) |
| <a id="p03"></a>**P03** 评估无可选方案 | 44 | 164 项功能都有有效评估，均无复用或新建选项 | [E01](./termination-analysis/E01.md) |
| <a id="p04"></a>**P04** 有选项却全部跳过 | 5 | 每篇至少有一项有选项，最后全部跳过 | [E01](./termination-analysis/E01.md) |
| <a id="p05"></a>**P05** 新建项全部停在预检 | 7 | 12 个新建目标被判缺执行入口，另有 18 个目标已跳过 | [E01](./termination-analysis/E01.md) |
| <a id="p06"></a>**P06** 安装超时，零通过 | 2 | 0691 新建 CLI 和 2022 复用 CLI 均未通过，按当前规则均为 candidate | [E02](./termination-analysis/E02.md) |
| <a id="p07"></a>**P07** 部分交付 | 31 | 26 篇已有组件全通过但缺功能，5 篇同时有通过和未通过的组件 | [E03](./termination-analysis/E03.md) |
| <a id="p08"></a>**P08** 整稿可用 | 1 | 上轮 3180 的两个组件均通过，所需功能和依赖完整 | [E04](./termination-analysis/E04.md) |

**单独补测提供的线索**

- [补跑 P01 和 P02 的 10 篇](../runs/d01-prompts-20261215T0944Z/fix-sources.csv)后都形成了规划。P01 转到 P03。P02 的 9 篇中，1 篇转到 P04、3 篇仍无可验收组件（P05，补跑中也有规则和依赖缺口）、5 篇转到 P07。
- P03 中有 16 篇参加了[长文并行复测](../runs/d01-prompts-20261215T0944Z/parallel.csv)，其中 7 篇在复测时出现可选方案。复测只到类型评估，尚未验证能否生成或通过验收。

</details>

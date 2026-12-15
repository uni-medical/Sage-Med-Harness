<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# Meta Harness 可复现实例

本目录提供合成 EHR 队列审计任务、上下文机制示例，以及论文批量生成与组件修复脚本。所有数据为人工构造，不对应真实患者。任务强调时间窗、重复记录、缺失值和分母定义，便于独立核对结果。

从零安装与完整步骤见 [逐步使用指南](../../metaharness.zh.md)。

| 文件 | 用途 |
| --- | --- |
| `cohort/data.json` | 合成输入，两组使用同一份字节 |
| `cohort/task.md` | 两组共用的计算规则与输出约定 |
| `cohort/plugin-spec.md` | 从论文方法出发填补能力缺口的实现规格，不含答案 |
| `cohort/conformance.test.mjs` | 独立编写的脏值、去重、缺失和时间边界检查 |
| `cohort/independent.mjs` | 宿主行为与完整 Agent 工具回合检查，复用 check 准入 |
| `cohort/reference.mjs` | 不调用生成插件的九字段独立评分 |
| `context/` | 上下文机制的方法笔记、独立验收、Harness 审阅补丁和合成任务 |
| `import-ecosystem.mjs` | 导入固定上下文与队列示例，并分别执行三层准入，不调用生成模型 |
| `mechanism.patch.json` | 修改编排和上下文提示的示例 |
| `benchmark.mjs` | 相同模型、数据与预算的原生/增强 DSH 对照及独立评分 |
| `paper-batch.mjs`、`paper-batch-report.mjs` | 论文 PDF 批量生成组件并汇总验证结果 |
| `paper2plugin-repair-demo.mjs` | 以真实模型修复两种准入失败，并核对 Formal 检索与命名 Profile 安装 |
| `repair-plugin.mjs` | 用真实 DSH Agent 搭配 `med_cli` 修复未通过检查的组件 |
| `major-medical/` | 公开医学任务的批量执行与评分脚本，见其 [README](major-medical/README.zh.md) |

```mermaid
flowchart LR
  D["合成数据与任务"] --> N["原生 DSH"]
  D --> E["CLI 装配的 DSH"]
  P["论文与能力规格"] --> G["生成并测试 Plugin"]
  G --> E
  N --> V["独立结果核对"]
  E --> V
```

## 原生与增强 DSH 对照

完成指南中的模型配置、插件生成和独立验证后，在仓库根目录执行。输出目录与 Harness ID 必须尚不存在。

```bash
cd "$MED_REPO"
export DSH_PERMISSION_MODE=danger-full-access
node docs/examples/metaharness/benchmark.mjs \
  --out runs/my-cohort-pair \
  --id my-cohort-pair \
  --entry "$MED_ENTRY_ID"
```

该命令启动两个真实模型会话，会消耗 token。两组固定相同的模型、数据、用户提示、输出预算与权限，并保存答案、逐字段评分和用量。增强组增加专用工具及分析提示，因此比较的是完整 Harness。若工具失败但最终答对，反馈记为部分成功；不要只依据最终准确率判定某个插件成功或失败。

`context/` 可从方法笔记生成机制，在真实 DSH 中验收、入库并装配后执行任务：[完整示例](../../../README.zh.md#创造新组件)。

## PDF 批量生成与验证

`paper-batch.mjs` 逐篇调用 `create draft` 和 `create build`。输入为下载清单，包含 `items[].number/name/artifact`，其中 `artifact` 必须有 PDF 路径、SHA-256 和页数。模型与密钥环境变量沿用 `metaharness setup` 配置。

```bash
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage generate --jobs 3
node docs/examples/metaharness/paper-batch-report.mjs --out runs/paper-batch

# 审阅 summary.json 后，将采纳的草稿写入 approved.json：
# [{"number":1,"draftId":"a-...","digest":"当前 review.digest"}]
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage validate \
  --approved runs/paper-batch/approved.json --jobs 1
node docs/examples/metaharness/paper-batch-report.mjs --out runs/paper-batch
```

已结束的记录默认跳过；修复原因后加 `--retry-failed yes` 重试。验证阶段串行写入共享 Inventory。真实 DSH 加载与测试通过后才成为 Formal，失败项保留为 Candidate，报告不把“已登记”当作“可用”。

采纳后可用 `sagemed-cli metaharness check --scope entry --id ID --checks FILE` 补独立检查。检查文件必须导出 `runtimeCheck(ctx, assert, {entryId, role})` 与 `integrationCheck(ctx, assert, {entryId, role, runTask})` ，分别验证真实宿主行为与完整 Agent 回合中的组件作用。

## create 自动修复 Demo

构建仓库并通过 `metaharness setup` 配置 DSH 和模型，导出配置中的密钥环境变量后运行。也可用 `--settings FILE` 提供另一份 MetaHarness 配置，文件中仅保存密钥变量名。

```bash
node docs/examples/metaharness/paper2plugin-repair-demo.mjs --out runs/paper2plugin-repair-demo
```

Demo 分别制造插件自测失败和独立集成失败。两例都从 `create review` 选择 `accept-with-repair`，追加独立检查路径后调用 `create build`。它核对默认最多重验 10 次的限制、检查文件摘要、真实 Agent 回合重放、修复后返回的 Formal ID，以及用 `install` 装入命名 DSH Profile 的回执。修复使用配置的模型 API，独立集成使用真实 DSH 回合和确定性模型响应。

每次运行使用独立库存与 Profile。输出目录下的 `run-*/summary.json` 汇总实际失败阶段、修复轮数、模型用量和 Formal Entry ID，各步骤 JSON 保存原始回执。两例均通过时退出 0，有失败时退出 2。

## 组件修复

`repair-plugin.mjs` 用真实 DSH 主 Agent 调用常驻 `med_cli`，读取固定源码和失败证据，在工作副本中修复后，经 `create draft` 导入并用 `create build --checks` 验收。调度器只准备上下文、执行会话并核对回执。

先用 `sagemed-cli inspect ID --section configuration` 定位固定源码，再用 `sagemed-cli metaharness check --scope entry --id ID` 获取失败报告，然后准备任务文件：

```json
{
  "entryId": "dsh-plugin:user/added/实际ID",
  "workspace": "/你的CLI仓库/data/user-inventory/workspaces/本次修复",
  "paper": "/你的论文目录/source.pdf",
  "failure": "/你的CLI仓库/data/user-inventory/checks/身份/检查编号/result.json"
}
```

```bash
node docs/examples/metaharness/repair-plugin.mjs --job repair-job.json --out runs/repair-attempt-1
node docs/examples/metaharness/repair-plugin.mjs --jobs jobs.json --out runs/repair-batch-1 --concurrency 2
```

可选 `checks` 指向已有的独立宿主检查；没有时，先由独立 DSH 会话编写检查，再冻结给修复会话。每个输出目录只执行一次，重试使用新目录和工作区。完成状态来自当前 Inventory 与独立检查回执，不采用模型自报。不得手工删除共享锁或事务日志；中断后通过原 `check` 重新执行准入。

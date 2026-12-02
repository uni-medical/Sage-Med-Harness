<!-- LOCKED: false -->

# Meta Harness 可复现实例

本目录提供合成 EHR 队列审计任务、上下文机制示例，以及论文批量生成与组件修复脚本。所有数据为人工构造，不对应真实患者。任务强调时间窗、重复记录、缺失值和分母定义，便于独立核对结果。

从零安装与完整步骤见 [逐步使用指南](../../README.metaharness.zh.md)。

| 文件 | 用途 |
|---|---|
| `cohort/data.json` | 合成输入，两组使用同一份字节 |
| `cohort/task.md` | 两组共用的计算规则与输出约定 |
| `cohort/plugin-spec.md` | 从论文方法出发填补能力缺口的实现规格，不含答案 |
| `cohort/conformance.test.mjs` | 独立编写的脏值、去重、缺失和时间边界检查 |
| `cohort/independent.mjs` | 宿主行为与完整 Agent 工具回合检查，复用 check 准入 |
| `cohort/reference.mjs` | 不调用生成插件的九字段独立评分 |
| `context/` | 无外部依赖的上下文机制、方法笔记和原生行为检查 |
| `import-ecosystem.mjs` | 导入固定上下文与队列示例，并分别执行三层准入，不调用生成模型 |
| `mechanism.patch.json` | 修改编排和上下文提示的示例 |
| `benchmark.mjs` | 相同模型、数据与预算的原生/增强 DSH 对照及独立评分 |
| `paper-batch.mjs`、`paper-batch-report.mjs` | 论文 PDF 批量生成组件并汇总验证结果 |
| `repair-plugin.mjs` | 用真实 DSH Agent 搭配 `med_cli` 修复未通过检查的组件 |
| `major-medical/` | 公开医学任务的批量执行与评分脚本，见其 README |

```mermaid
flowchart LR
  D[合成数据与任务] --> N[原生 DSH]
  D --> E[CLI 装配的 DSH]
  P[论文与能力规格] --> G[生成并测试 Plugin]
  G --> E
  N --> V[独立结果核对]
  E --> V
```

## 原生与增强 DSH 对照

完成指南中的模型配置、插件生成和独立验证后，在仓库根目录执行。输出目录与 Harness ID 必须尚不存在。

```bash
cd "$MED_REPO"
export DSH_PERMISSION_MODE=danger-full-access
node examples/metaharness/benchmark.mjs \
  --out runs/my-cohort-pair \
  --id my-cohort-pair \
  --entry "$MED_ENTRY_ID"
```

该命令启动两个真实模型会话，会消耗 token。两组固定相同的模型、数据、用户提示、输出预算与权限，并保存答案、逐字段评分和用量。增强组增加专用工具及分析提示，因此比较的是完整 Harness。若工具失败但最终答对，反馈记为部分成功；不要只依据最终准确率判定某个插件成功或失败。

`context/` 用于从零跑通机制 Entry 的登记与装配，步骤见主指南的 8.1。

## PDF 批量生成与验证

`paper-batch.mjs` 逐篇调用现有 `metaharness edit add`。输入为下载清单，包含 `items[].number/name/artifact`，其中 `artifact` 必须有 PDF 路径、SHA-256 和页数。模型与密钥环境变量沿用 `metaharness setup` 配置。

```bash
node examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage generate --jobs 3
node examples/metaharness/paper-batch-report.mjs --out runs/paper-batch

# 审阅 summary.json 后，将采纳的草稿写入 approved.json：
# [{"number":1,"draftId":"a-...","digest":"当前 review.digest"}]
node examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage validate \
  --approved runs/paper-batch/approved.json --jobs 1
node examples/metaharness/paper-batch-report.mjs --out runs/paper-batch
```

已结束的记录默认跳过；修复原因后加 `--retry-failed yes` 重试。验证阶段串行写入共享 Inventory。真实 DSH 加载与测试通过后才成为 Formal，失败项保留为 Candidate，报告不把“已登记”当作“可用”。

采纳后可用 `dsh-med check --scope entry --id ID --checks FILE` 补独立检查。检查文件必须导出 `runtimeCheck(ctx, assert, {entryId, role})` 与 `integrationCheck(ctx, assert, {entryId, role, runTask})`，分别验证真实宿主行为与完整 Agent 回合中的组件作用。

## 组件修复

`repair-plugin.mjs` 用真实 DSH 主 Agent 调用常驻 `med_cli`，读取固定源码和失败证据，在工作副本中修复后，经既有 add 导入和 check 重新验证。调度器只准备上下文、执行会话并核对回执，不修改信任状态。

先用 `dsh-med inspect ID --section configuration` 定位固定源码，再用 `dsh-med check --scope entry --id ID` 获取失败报告，然后准备任务文件：

```json
{
  "entryId": "dsh-plugin:user/added/实际ID",
  "workspace": "/你的CLI仓库/data/user-inventory/workspaces/本次修复",
  "paper": "/你的论文目录/source.pdf",
  "failure": "/你的CLI仓库/data/user-inventory/checks/身份/检查编号/result.json"
}
```

```bash
node examples/metaharness/repair-plugin.mjs --job repair-job.json --out runs/repair-attempt-1
node examples/metaharness/repair-plugin.mjs --jobs jobs.json --out runs/repair-batch-1 --concurrency 2
```

可选 `checks` 指向已有的独立宿主检查；没有时，先由独立 DSH 会话编写检查，再冻结给修复会话。每个输出目录只执行一次，重试使用新目录和工作区。完成状态来自当前 Inventory 与独立检查回执，不采用模型自报。不得手工删除共享锁或事务日志；中断后通过原 `check` 重新执行准入。

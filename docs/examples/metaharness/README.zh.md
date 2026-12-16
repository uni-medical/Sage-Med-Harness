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

[批处理流程图](../../../tests/paper2component/logic/diagrams/04-batch/paper-batch.svg) · [四个终点与恢复方法](../../../tests/paper2component/logic/04-termination-points.md) · [安装与验收回归](../../../tests/install/README.md)

首次使用新版批处理时请新建输出目录。旧版插件批次缺少自动分流、逐项检查和审阅记录，不能用作续跑断点。

先用 `metaharness setup` 配置 DSH 的运行目录、具名 Profile、模型和密钥环境变量名。在当前进程提供密钥。准备 `pdfinfo` 和 `pdftotext`。仅使用允许处理的公开材料和合成输入。批量生成会调用模型，并在本机 DSH 运行适用的 Skill 用例。

输入清单包含 `items` 数组。每篇的 `number` 为唯一非负整数，`name` 用于说明来源。`artifact` 示例为 `{"format":"pdf","path":"papers/example.pdf","sha256":"完整的64位小写摘要","pages":8}`。相对路径从清单目录解析。重复编号在派发前拒绝，单篇缺 PDF、摘要错误或页数不符会单独记录，其他论文继续。

### 第一次运行

```bash
pnpm run build
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage generate --jobs 3
node docs/examples/metaharness/paper-batch-report.mjs --out runs/paper-batch
```

1. **生成并准备检查。** 每篇直接运行 `create draft --from PDF --type auto`。按目标复用已有入口、生成 CLI、Skill 或插件。批量路径使用单篇 CLI 的提取、规划和审阅规则。
2. **核对验收依据。** 新建插件和 Skill 逐项准备独立脚本。无工具绑定的 Skill 还会使用 `--cases FILE --paper-cases --repair --repair-rounds 10`。按功能 ID、原文与 4-01 两份合成输入制定可区分的断言，DSH 加载实际正文执行，本地核对结果。原文不足时保留原因。发生修订时重新读取子稿，审批绑定最终摘要。绑定工具的 Skill 检查加载与必需接口，CLI 和复用项沿用各自的验收流程。
3. **审阅后采纳。** 先核对 `summary.json` 中的 `documents`、每篇的 `generate.output.json`、`generate.json` 和 `checks/` 下的用例及脚本。从 `reviewQueue` 中逐项选择已审阅的对象，原样放入 `approved.json` 的 JSON 数组，每项包含 `number`、`draftId`、`digest`、`checksSha256`。检查清单、脚本、用例或草稿变化都会阻止原审批继续使用。未选择的草稿不登记。
4. **串行验收。** 执行下列命令。共享库存由一个写入进程操作。`create build` 带已核实的逐项检查、`--defer-unchecked --repair --repair-rounds 10`。独立检查未通过的目标暂缓登记，其他目标仍可验收。每项每次命令最多实际重验 10 次，沿用原有提案和独立勘误限制。

```bash
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage validate \
  --approved runs/paper-batch/approved.json --jobs 1
```

### 断点、限流与统计

- 同一输出目录绑定清单摘要、库存和模型设置，使用单写入锁。变更输入或更换配置时使用新目录。中断后重跑原命令。已结束项默认跳过，增加 `--retry-failed yes` 重试当前阶段标记 `retryable=true` 的记录。准备检查失败时重新运行 `generate`，保留成功脚本和固定用例。补齐运行资源后重跑 `validate`。若摘要改变，先审阅再更新批准项。纯功能缺口需补充材料或修订，反复安装无法补齐。
- 生成并发为 1–4，默认为 3。该批子进程共享 `quota.json`。收到 429 时按等待窗口暂停新请求，降低并发，连续成功后逐步恢复。可选 `--token-budget N` 约束同一目录内累计已报告的输入与输出 Token。达到预算后暂停新请求和未派发项。调高预算并带 `--retry-failed yes` 恢复，`0` 取消上限。在途请求可能超出预算，缺少服务端用量的调用和外部工具费用不在统计内。
- 记录自动汇总到 `summary.json`，可随时用 `paper-batch-report.mjs --out DIR` 重算。`endpoints` 统计 E01 未产出组件、E02 全部候选、E03 部分交付、E04 完整交付。等待首次验收时 `endpoint=null`。`notStarted`、`unfinished`、`errors` 是调度统计，错误数可能与结果重叠。单篇处理异常或预算耗尽时批命令退出码为 2。
- `componentCounts` 只含 `candidate / formal`。`byType` 统计新建和复用次数，`uniqueGenerated` 和 `uniqueFormalGenerated` 按新建入口 ID 去重。`coverage.formalPrimary / coverage.total` 衡量有通过主项的功能占比，辅助项不计入分子。`tasks` 分列可实跑、已执行、通过用例的 Skill 数。工程验收和合成用例均不能证明论文结论或临床效果。

成功生成图谱材料时，每篇目录保存 `graph-<digest>.json`。`summary.json` 的 `graphs` 分别统计快照数、可送审数和准备失败数。CLI 输出前校验[图谱 Schema](../../schemas/paper-graph.schema.json)与快照内容摘要，报告读取时重复校验并核对草稿 ID 与审阅摘要。Python 源码入口的 `nodes[].pythonProject` 列出路径、逐文件摘要和缺失模块。快照可包含源码，保存在本地供复核。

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

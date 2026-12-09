<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 重大医学工作流对照试验

> `runs/metaharness-validation/` 下的运行证据不随 Git 分发；本文中的路径指向本地评估运行目录。

比较相同模型、输入和预算下的原生 DSH 与通过 `sagemed-cli` 检索、固定版本和装配的 DSH。这是工作流先导试验，不是临床有效性验证，也不等同于 InclusionMed 或 ALE 官方成绩。

三个任务覆盖重症队列筛选、肺癌试验设计和资源分配偏差审计。队列与审计数据全部由固定种子生成。试验设计采用 ALE 公开 NSCLC 协议参数，明确规定可独立验证的数值定义。评分程序与答案不挂载进 Agent 的文件系统。

当前自主流程已完成十二次计划运行，任务回复上限为 32768 tokens，顶层会话最多 2400 秒。两组各六次产物均通过检查，十二份程序均可干净重放。增强组有两次超时且未反馈，已上报 token 为原生组的 2.31 倍，实际总用量仍有缺失。上一轮十四次实验使用原协议，主实验为 8192/600 秒，补充实验为 16384/600 秒。两轮分别保存，不能覆盖或合并比较。

本轮结果使用修复前冻结版本。最新代码已修复重复装配 Skill 的问题，新运行必须单独保存与解释，不能覆盖历史记录。

支持两种增强组。`setup.mjs` 使用操作者预选的固定 Skill，`setup-agentic.mjs` 让主 DSH 按明确提示词自主检索、选择、装配、执行与反馈。后者的时限覆盖整个流程，统计主会话、子会话和组件生成 API 的已上报用量。两种流程必须分别冻结协议和解释结果。

```mermaid
flowchart LR
  A["固定输入与独立评分"] --> B["冻结协议"]
  B --> E["隔离运行原生 DSH"]
  B --> C["增强 DSH 自主检索与选择"]
  C --> D["CLI 生成与装配 Harness"]
  D --> F["子 Agent 执行"]
  F --> I["主 Agent 核验与反馈"]
  I -->|"至多修订一轮"| D
  E --> G["实际输出与原始事件"]
  I --> G
  G --> H["外部评分与 token 统计"]
```

## 从零复现

1. 按仓库 [Meta Harness 指南](../../../metaharness.zh.md) 第 1–4 步获取代码、构建 CLI、安装固定 DSH 并配置模型。Linux 还需可运行的 `bwrap` 和 Python venv。以下命令都在仓库根目录执行。

2. 固定 Node 与 Python 环境。`MED_RUNTIME` 使用前述指南配置的 DSH 安装目录。本实验使用 Node 24.11.1、DSH/SDK 0.2.2-rc.2 和 Python 3.12。`bwrap` 来自系统 `bubblewrap` 包。

```bash
npm install --prefix "$MED_RUNTIME" --save-exact node@24.11.1
export PATH="$MED_RUNTIME/node_modules/node/bin:$PATH"
/usr/bin/python3 -m venv .tmp/major-medical-venv
.tmp/major-medical-venv/bin/pip install \
  numpy==2.2.6 scipy==1.15.3 pandas==2.3.3 matplotlib==3.10.7
export MED_EXPERIMENT="$PWD/runs/metaharness-validation/my-major-medical-run"
mkdir -p "$MED_EXPERIMENT"
```

3. 生成数据、参考值，核对评分，再检索和装配组件。模型密钥尚不需要用于这些步骤。组件安装需要访问其固定 GitHub 版本。

```bash
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/prepare.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/score.py "$MED_EXPERIMENT" reference
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/audit-reference.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/check-scorer.py "$MED_EXPERIMENT"
node docs/examples/metaharness/major-medical/setup.mjs "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/freeze.py "$MED_EXPERIMENT"
```

若要运行自主生态流程，在新实验目录中把上述 `setup.mjs` 一行替换为以下命令，其他步骤相同。不要对同一目录依次执行两种 setup。

```bash
node docs/examples/metaharness/major-medical/setup-agentic.mjs "$MED_EXPERIMENT"
```

自主流程使用 [agentic-instructions.md](agentic-instructions.md)。每次运行拥有独立的 Harness、用户库存、修改策略和 CLI 运行目录。主 Agent 自主决定选集，并在子 Agent 指令中指定实际使用步骤。失败可以按反馈修订一轮，产物和记录全部保留。原生组使用相同基础配置和任务输入，直接完成任务。评分器只在会话结束后评价，反馈中的自检不等同于外部评分。

4. 在同一终端保留已导出的 `DSH_MED_MODEL_KEY`，运行十二次真实会话。单次输出上限 32768 tokens，每次会话最多 2400 秒，没有统一总 token 上限，实际费用取决于模型服务。第一次按原生、增强顺序，第二次反向。三个场景均使用相同输入重复，不是十二个独立任务。

```bash
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/batch.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/summarize.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/replay.py "$MED_EXPERIMENT"
```

自主流程汇总后，再独立核对父子会话用量、固定来源、实际 Skill 加载与反馈后的修订。

```bash
node docs/examples/metaharness/major-medical/audit-workflow.mjs "$MED_EXPERIMENT"
```

`batch.py` 可跳过已完成会话，不自动重跑未完成目录。每次运行只挂载所需依赖、当前输入与 Profile。评分答案、其他运行和宿主 HOME 不挂载。模型网络可用，没有部署网络出口过滤。密钥只继承环境变量。

用量统计包含已返回的任务回复和已写入事件的压缩调用，缓存输入只计一次。本地裁剪不计模型调用。DSH 会在摘要不够短或没有正文时拒绝压缩，当前版本没有把这些失败请求的用量写入事件。失败压缩与中断请求的未知用量均不估计，因此 token 总数是已上报用量下界，不是完整账单。`workflow-audit.json` 单列失败压缩次数，最终数值以 `results.json` 为准。

任务回复上限与 DSH 内部压缩上限分开配置。已完成的 2400 秒对照两组均使用原生压缩默认上限及预留 65536，实际触发阈值为 32768。新建自主实验的两组主 Profile 都改为摘要上限 8192、预留 16384、保留尾部 8192，压缩和溢出重试各一次。任务回复上限仍为 32768，按当前模型声明计算的压缩触发阈值为 81920。这是新协议，不能与旧结果混算，也不代表已测得效率提升。

固定模式比较所选 Skill 与常驻 `med_cli` 的复用效果，组件由操作者依据已记录检索选定。自主模式比较完整生态工作流与原生执行，额外提示词属于干预的一部分。两种模式都必须检查实际事件，不能凭安装或声明就声称发生了组件使用、机制替换或反馈修订。

5. 阅读 `results.json`、`replay-results.json` 和自主流程的 `workflow-audit.json`。分别检查产物通过率、正常结束率、组件实际使用与完整流程成本。反馈记录由 Agent 提交，不等同于外部盲评。只有发生反馈后的声明修订或新增组件，才能报告相应迭代。模型未固定随机种子，重新运行可能出现不同结果。历史补充实验的脚本保留供追溯，不是本轮复现的必要步骤。

## 两次 NSCLC 超时后的无时限重跑

两次子 Agent 均完成任务，主 Agent 在核验和上下文压缩过程中达到 2400 秒上限。原提示词允许保留默认机制，反馈只在不足时触发至多一轮修订，因此本轮没有测试“必须替换机制”的场景。`feedback` 保存记录，是否调用 `edit` 仍由主 Agent 判断。

以下步骤为这两个任务建立独立配置，保留原实验和此前仅取消时限的配置。准备阶段不调用模型。当前版本还加入必需的四类机制评估、质量与效率决策、一次关联修订、长返回摘要及主 Agent 压缩和收尾优化。它属于多项改动的排查，后续结果不能替换原始配对结果。

```bash
export MED_PRIMARY="$PWD/runs/metaharness-validation/major-medical-32768-2400s-2026-11-20"
export MED_FOLLOWUP="$PWD/runs/metaharness-validation/major-medical-optimized-unlimited-nsclc-2026-11-20"
python3 docs/examples/metaharness/major-medical/prepare-unlimited.py "$MED_PRIMARY" "$MED_FOLLOWUP"
```

新配置只包含 `trial-r1-enhanced` 和 `trial-r2-enhanced`。整体时限为无限，任务回复上限仍为 32768 tokens。两个任务从隔离的初始状态重新运行，不是恢复已关闭的 SDK 会话。启动前按指南导出模型密钥，然后执行：

```bash
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/batch.py "$MED_FOLLOWUP"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/summarize.py "$MED_FOLLOWUP"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/replay.py "$MED_FOLLOWUP"
```

`timeoutMs: 0` 会移除实验和 SDK 请求计时器，以及 `med_cli run/agent` 的一小时外层限制。初始化、网络空闲和单项工具检查保留各自限制。无限运行时间与最多一次关联修订分别控制。保留默认机制需要理由，不要求为了实验强行替换算法。复验必须核对评估、决策、实际配置差异和原生运行事件。目前新流程只做本地验证，尚无真实模型效果结果。

## 文件索引

| 文件 | 用途 |
| --- | --- |
| `prepare.py` | 固定种子的合成数据与任务 |
| `score.py`、`audit-reference.py`、`check-scorer.py` | 参考计算、原始表核验与正反例评分检查 |
| `setup.mjs` | 调用真实 CLI 模块完成检索、来源固定和装配 |
| `setup-agentic.mjs`、`agentic-instructions.md` | 设置未预选组件的自主生态对照，提供主 Agent 的工作流要求 |
| `freeze.py` | 在运行前固定协议与代码摘要 |
| `batch.py`、`run-one.mjs` | 隔离启动真实 DSH SDK，保存完整事件和模型报告的 token |
| `summarize.py` | 统一评分，合计主会话、子会话与生成 API 用量，提取实际组件调用 |
| `replay.py` | 清空输出后重放模型提交的脚本，不调用模型 |
| `audit-workflow.mjs` | 自主流程的 SDK 用量交叉核对、来源与修订审计，不调用模型 |
| `prepare-followup.mjs` | 单独固定 NSCLC 较高输出上限的补充配对 |
| `prepare-unlimited.py` | 为两次 NSCLC 增强超时准备独立无时限配置，不启动模型 |
| `runs/metaharness-validation/major-medical-scenarios-2026-11-19/` | 上一轮固定 Skill 的本地运行目录（不入 Git） |
| `runs/metaharness-validation/major-medical-32768-2400s-2026-11-20/` | 本轮自主流程的本地运行目录（不入 Git） |

上一轮原始构造标签存在一次肌酐分期错误，已经保留原参考和更正记录。当前生成器已修正，本轮启动前已通过原始表核验。原始运行时的代码保存在实验目录 `frozen-source/`，最终统计以 `results.json` 为准。

# Meta Harness 配置与命令参考


> `runs/metaharness-validation/` 下的运行证据不随 Git 分发；本文中的链接指向本地评估运行目录。
日常使用从[Meta Harness 使用指南](../README.metaharness.zh.md)开始。本页保留独立 CLI 的配置、操作细节与排错步骤。以下 Bash 示例使用 DSH 0.2.2-rc.2。也可将 CLI 和 SDK 同时固定为 0.2.3-alpha.4 或 0.3.0-rc.2，这两个版本需要 Node.js `^24.22.3 || >=26.13.1`。

日常入口为 `sagemed-cli metaharness "你的任务"`；文件输入用 `sagemed-cli metaharness --prompt-file task.md`。这两个快捷入口已随 sagemed-cli 0.2.0 发布到 npm；旧版 0.1.0 用户可按[安装指南](ecosystem-release.zh.md#安装-cli)升级，或使用下文的显式 `metaharness agent --prompt-file FILE` 命令。

## 1. 安装前准备

需要 Node.js **24.9 以上**、npm，以及支持 Chat Completions 与工具调用的模型服务。可先从 [Node.js 官方安装页](https://nodejs.org/en/download) 安装 24 系列版本。Git 用于拉取所选组件；仅源码开发需要 pnpm。

```bash
node --version
npm --version
git --version
```

首个示例只需要 Git 和 Node。若子 Agent 选择 Python 分析，需要可用的 `python3`，也可以在提示词中限定使用 Node。只有第 8 步读取 PDF 时才需要 `pdftotext`，Ubuntu/Debian 可按需安装 `poppler-utils`。MCP、CLI 等组件可能另有运行依赖，以 `inspect` 和安装检查为准。

准备一个只包含测试数据的工作目录。本例采用合成数据。权限由 DSH 实际配置决定，Meta Harness 的声明和工具集合不构成隔离边界。

## 2. 安装 CLI

按[安装指南](ecosystem-release.zh.md#安装-cli)安装编译包。全局 npm 安装后记录包位置：

```bash
export MED_REPO="$(npm root -g)/sagemed-cli"
```

本地 npm 安装在安装目录执行 `export MED_REPO="$(npm root)/sagemed-cli"`；离线包则指向解压后的 `dsh-med` 目录。定义指向绝对包路径的兼容函数，后续切换工作目录也可使用同一 CLI：

```bash
sagemed-cli() { node "$MED_REPO/dist/dsh-med.js" "$@"; }
sagemed-cli --help
```

全局安装者可以直接使用 `sagemed-cli`；该函数供本地安装或源码环境跨目录调用。

<details>
<summary>开发者：从源码构建</summary>

```bash
git clone --single-branch --branch main https://github.com/uni-medical/Sage-Med-Harness.git
cd Sage-Med-Harness
npm install --global pnpm@11.22.0
pnpm install --frozen-lockfile
pnpm run build
export MED_REPO="$PWD"
sagemed-cli() { node "$MED_REPO/dist/dsh-med.js" "$@"; }
sagemed-cli metaharness --help
```

`MED_REPO` 是这次克隆的绝对路径。已经有本仓库时直接进入现有目录执行安装和构建。依赖使用仓库的 `pnpm-lock.yaml`。

</details>

复用已有组件完成本指南示例，无需启动 Entry 服务。

后续终端需要重新设置 `MED_REPO` 和函数，或在仓库中使用 `node dist/dsh-med.js`。源码修改后运行 `pnpm run build`。用 `git rev-parse HEAD` 记录实际代码版本，实验报告同时保留该版本和模型信息。本文命令需要包含单声明流程的 `integrate` 版本。

## 3. 安装固定版本的 DSH

```bash
export MED_RUNTIME="$HOME/.local/share/dsh-med/runtime"
mkdir -p "$MED_RUNTIME"
npm install --prefix "$MED_RUNTIME" --save-exact \
  @deepseek-ai/dsh@0.2.2-rc.2 \
  @deepseek-ai/dsh-sdk-client@0.2.2-rc.2
node "$MED_RUNTIME/node_modules/@deepseek-ai/dsh/lib/bin.js" --version
```

CLI 和 SDK 必须是同一固定版本。`--runtime` 指向含 `node_modules` 的安装目录。

## 4. 配置模型与永久插件

设置服务地址和模型名。密钥只通过环境变量传入，`setup` 只保存变量名。

```bash
export MED_BASE_URL='https://your-provider.example/v1'
export MED_MODEL='your-model-id'
read -rsp 'Model API key: ' DSH_MED_MODEL_KEY
printf '\n'
export DSH_MED_MODEL_KEY
export DSH_MED_METAHARNESS_HOME="$HOME/.dsh-med/metaharnesses"
export DSH_MED_USER_INVENTORY="$HOME/.dsh-med/user-inventory"
export MED_DSH_HOME="$HOME/.dsh-med/dsh-home"

sagemed-cli metaharness setup \
  --runtime "$MED_RUNTIME" \
  --home "$MED_DSH_HOME" \
  --profile medical \
  --base-url "$MED_BASE_URL" \
  --model "$MED_MODEL" \
  --key-env DSH_MED_MODEL_KEY \
  --max-tokens 32768 \
  --timeout-ms 2400000
```

上面的服务地址和模型名是占位值，必须替换。当前适配器按 131072 tokens 上下文窗口配置模型，不能假定任意模型都支持该窗口和输出上限。选择兼容服务后再执行真实任务。

新增组件、草稿和检查默认保存在 `~/.dsh-med/user-inventory/`，升级 CLI 不会删除；`DSH_MED_USER_INVENTORY` 可改用其他目录，后续所有终端和主 DSH 进程要使用同一值。0.2.1 及更早版本默认存在包内 `data/user-inventory/`，CLI 发现那里仍有旧数据时会提示迁移；已有使用者应完整迁移后核验，或把变量指向原位置。

`medical` 是明确命名的 DSH Profile，持久挂载 `med_cli`。重新启动该 Profile 后仍会加载。重复执行相同 `setup` 不增加第二份插件。已有同名且不属于本工具的 Profile 会拒绝覆盖。

`setup` 完成配置写入。下一步的真实调用才验证模型连通和插件运行。默认任务回复上限为 32768 tokens，SDK 请求超时为 2400 秒，可用 `--max-tokens` 和 `--timeout-ms` 修改。`med_cli` 外层命令默认超时为 3600 秒。修改已有部署后，已装配的 Harness 需要重新 `assemble`，使模型配置与装配回执一致。

`--timeout-ms 0` 显式关闭 SDK 请求和组件生成请求的主动定时器，同时取消 `med_cli metaharness run/agent` 的外层时限。实验批处理也以 `timeoutMs: 0` 关闭整体运行计时器。DSH 初始化、网络空闲检测和单项安装检查保留各自的超时，输出 token 上限独立设置。其他部署继续使用原配置，不全局改为无限。

部署、反馈阈值和迭代次数分别控制不同事情：

| 配置 | 含义 |
|---|---|
| `setup --max-tokens` | 每次模型回复上限，不是主子会话累计 token 预算。允许 256–65536，仍受服务限制 |
| `setup --timeout-ms` | SDK 请求及组件生成请求的时限。允许 1000–3600000 毫秒，或 0 |
| `review.limits` | 运行后判断是否需要改进的阈值，不是执行中的强制预算 |
| `review.maxRevisions` | 一条反馈链允许的关联修订次数，当前为 0 或 1 |

再次执行完整 `setup` 命令可修改部署参数，随后重新 `assemble` 既有 Harness。主 Agent 的压缩配置与子 Harness 分开，修改子 YAML 不会改变正在运行的主会话。

## 5. 启动主 Agent，检查常驻插件

```bash
mkdir -p "$HOME/dsh-med-demo"
cd "$HOME/dsh-med-demo"
cat > check.txt <<'EOF'
请调用 med_cli，执行 metaharness list，然后报告实际结果。
EOF
sagemed-cli metaharness agent --prompt-file check.txt --cwd "$PWD"
```

首次列表为空是正常结果。若报凭据缺失，检查变量是否 `export`，不要把密钥写进 YAML。主 Agent 的事件与 token 保存到统一目录的 `_agent-runs`。主会话、子 Agent 和论文生成用量分别记录，汇总实验成本时需要相加。

`agent` 和 `run` 都会真实调用已配置的模型。上述检查只证明主 Agent 能调用 `med_cli`，尚未完成医疗任务。自动执行本地文件任务还需要实际 DSH 权限策略允许相应读写。下例在专用合成数据工作目录使用 `DSH_PERMISSION_MODE=danger-full-access`，这是 DSH 的全权限模式，不能将该目录称为沙箱。

### 让生态实际参与任务

`med_cli` 的工具描述包含操作指引，但工具可见不保证模型会调用。需要在主 Agent 的任务入口明确检索与选择流程，并通过 Harness 的 `task.instructions` 指定子 Agent 如何使用选中的能力。可把以下内容保存为 `ecosystem-task.txt`，在准备好当前目录的 `task.md` 后运行。

```text
请使用医学能力生态完成当前目录 task.md 定义的任务。
主 DSH 会话内的生态操作统一通过 med_cli 调用，包括 assemble、run 和 feedback，以继承正确的目录和模型配置。run 启动后等待工具返回。
先通过 med_cli 读取 metaharness guidance，查看已有 Harness，再 search 检索任务所需的能力与运行机制。
用 inspect 核对候选的适用范围、输入输出、依赖和限制，说明选择或不选择的理由，不为增加调用次数接入无关组件。
复用合适的 Harness，或生成新的声明。把选中的 Skill 名称与使用步骤写入 task.instructions，要求子 Agent 先通过 skill 加载，再执行适用步骤。其他组件要绑定实际可调用的工具，并检查返回结果。
通过 edit 在 YAML 的 review 中逐项评估四类机制，说明 keep/configure/replace 的理由及验证方法，记录质量检查、效率阈值和 maxRevisions=1。已有实现能满足时先改参数，需要不同算法时再选择或生成兼容 Plugin。
装配并运行子 Agent，分段保存交付物。集中完成一次任务要求的核验，仅有矛盾证据时追加检查。连续两次核验没有新证据时进入反馈。
结合质量与效率提交 feedback --decision-file，明确 revise 或 stop。revise 后实际修改组合或机制、重新评估和装配，用 run --after-run 关联原运行，最多一轮。stop 时说明达标、预算用尽或阻塞，不虚构调用结果。
主 Agent 的压缩或收尾问题应报告为 host 问题，修改子 Harness 不会改变主 Agent。长返回读取 fullOutputPath，或用 show --section 定向查看。
完成后报告交付物、验收结果、实际使用的组件与作用、未使用原因及未解决项，汇总主会话、子会话和组件生成的用量。满足任务要求后结束，避免无关的反复自检。
```

先完成第 6 步的数据准备，再使用该提示词。新建任务应修改任务文件和验收条件。

宿主 LLM 负责判断和调用。CLI 强制检查执行前评估，校验反馈决策及关联修订，不自行运行第二个规划模型。检索、组件加载和实际效果仍需核对事件。历史结果见[实验与复现指南](../examples/metaharness/major-medical/README.md)，不代表新流程的效果。

`setup` 现在同时配置主 Agent 的压缩与收尾提示。压缩摘要上限为 8192 tokens，预留 16384，保留尾部 8192，压缩与溢出重试各一次。任务回复上限仍为 32768。子 Harness 的压缩配置独立，由主 Agent 根据任务评估。已上报 token 是可观测用量下界，不能等同完整账单。

## 6. 准备合成 EHR 示例

```bash
cp "$MED_REPO/examples/metaharness/cohort/data.json" ./data.json
cp "$MED_REPO/examples/metaharness/cohort/task.md" ./task.md
sagemed-cli search 'EHR cohort creatinine readmission data quality'
```

检索统一返回 Formal Entry，包含通过准入的论文生成组件。`queryId`、`total` 和 `entries` 对应同一集合，类型、来源和数量筛选统一生效。主 Agent 阅读来源、输入输出和局限后选择，用 `generate --entry ENTRY_ID` 选入。

将第 5 步文本保存为当前目录的 `ecosystem-task.txt` 后启动自主流程：

```bash
export DSH_PERMISSION_MODE=danger-full-access
sagemed-cli metaharness agent \
  --prompt-file ecosystem-task.txt --cwd "$PWD" > agent-result.json
sagemed-cli metaharness list
```

主 Agent 自主检索、选择、评估四类机制，再装配、执行、检查并提交反馈。有真实问题时最多修订一次，首轮达标可以直接结束。该命令不会保证模型一定采用某个 Entry 或必然发生机制替换，需用实际事件判断。

预期产物是工作目录的 `answer.json`、主会话回执，以及统一目录中的 Harness、子会话和反馈记录。结束后执行第 11 步的独立评分，并检查 `feedback` 的最终决策。仅看到答案文件或 `status=completed`，都不足以认定反馈链完成。若已经通过本步完成任务，不需要重复第 7–10 步。

下面展示同一任务的手动过程。它用于理解各接口，也便于在主 Agent 未正确续接时定位失败步骤。

## 7. 生成唯一声明

```bash
sagemed-cli metaharness guidance
export MED_SKILL_ID='skill:aperivue/medsci-skills/aperivue-medsci-skills-skills-analyze-stats-f0e1c64c'
sagemed-cli inspect "$MED_SKILL_ID"
cp task.md child-instructions.md
cat >> child-instructions.md <<'EOF'

先通过 DSH skill 工具读取运行时名称 analyze-stats，按适用步骤完成分析。
Entry ID 用于目录选择，不能把整段 Entry ID 当作 Skill 运行时名称。
使用当前目录的实际 data.json，保存可复核程序与 answer.json，并说明 Skill 的作用。
EOF
sagemed-cli metaharness generate \
  --id cohort-audit \
  --query '审计合成 EHR 队列的基线肌酐与30天再入院统计' \
  --entry "$MED_SKILL_ID" \
  --instructions-file child-instructions.md
sagemed-cli metaharness show --id cohort-audit
```

声明保存为 `$DSH_MED_METAHARNESS_HOME/cohort-audit/metaharness.yaml`。任何工作目录都可按 ID 读取和复用。重复 ID 会拒绝覆盖。

YAML 的 `status` 当前保持 `draft`，表示这是一份声明。是否已装配、执行完成或反馈结束，分别读取 `assembly.json`、运行回执与反馈记录，不能只看该字段判断。

`generate` 不额外调用第二个规划模型。主 Agent 根据工具内提示词完成能力选择和机制设计，再通过命令保存。仅传 query 时得到默认机制与待确认的能力缺口，不能把这个草稿当作能力已经齐备。

上例复用真实闭环测试选择的 `analyze-stats`。若当前目录版本已变或 Entry 不再为可检索 Formal，先重新 `search/inspect` 选择合适组件，不能绕过状态检查。它是统计分析指引，具体计算仍由子 Agent 执行。下一步可直接跳至第 9 步，补齐执行前评估。

## 8. 从论文或其他 PDF 扩充生态

组件创造统一使用 `create`，按草稿、审阅和验收入库推进。

**本节可选。** 仅在已有生态不能覆盖实际需求时扩充组件。先生成、审阅和验证 Entry，再决定是否接入某个 Harness。`create` 不会自动修改已经存在的 `cohort-audit`。

完成前面的安装与模型配置后，可直接提交一个 PDF。论文、报告和产品说明均可，必须有可提取的正文：

```bash
sagemed-cli create draft --paper /absolute/path/document.pdf > document-draft.json
```

QUERY 可省略，也可以限定提取目标，例如 `create draft '提取可复用的记忆与评价机制' --paper document.pdf`。首次生成只保存草稿，未登记的退出码为 2。读取返回的 `mechanisms`、`review.entries` 和 `materialFiles`，然后用本次 `draft.draftId`、`review.digest` 继续：

```bash
sagemed-cli create build --draft ID --accept DIGEST
# 需要修订时改用
sagemed-cli create revise --draft ID --feedback '保留有证据的机制，修正具体实现与测试'
```

| 维度 | 可提取内容 |
|---|---|
| `orchestration` 执行编排 | 任务拆解、控制流程、协作与停止策略 |
| `contextMemory` 上下文与记忆 | 证据组织、压缩、上下文与记忆策略 |
| `permissions` 权限治理 | 操作授权、工作区约束与审批规则 |
| `evaluationFeedback` 评价反馈 | 运行观察、评价与反馈策略 |

每类最多生成一个独立 Plugin Entry，便于分别检索和复用。模型先给出四维分析，CLI 校验引用确实来自输入正文，再逐维生成源码与测试。无充分依据标为 `unsupported`，不强行凑齐四类。某类生成失败标为 `outcome=failed`，其余草稿保留。`outcome=generated` 只表示代码草稿生成，不等于准入通过。语义归类与改编合理性仍需审阅。

```mermaid
flowchart LR
  PDF[PDF 或文本] --> T[冻结字节并提取正文]
  T --> A[CLI 模型分析四维证据]
  A --> G[按有依据的维度分别生成 Plugin]
  G --> R[同一 add 草稿审阅]
  R --> C[各 Entry 独立登记与 DSH 准入]
  C --> F[通过的 Formal 进入统一搜索与装配]
```

每个 Entry 独立保存 `index.mjs`、`tests.mjs`、`paper.json`。后者保留文档类型、原文件摘要、模型可见正文、机制引文、改编理由、替换声明和局限。草稿审阅副本加维度前缀，并附 `mechanisms.json`。文件名 `paper.json` 沿用既有格式，不意味着材料都是学术论文。扫描件需先 OCR。分析和代码生成均接收全部页面提取的完整文本，不做字符截断。超出材料大小或模型上下文限制时明确失败。全文文本包含可提取的图注、表格、参考文献和附录，图片像素不属于文本读取结果。引文匹配仅容忍空白和独立页码、行号的排版差异，最终保存匹配到的原文片段。格式或引文错误最多纠正一次。

接口测试使用合成 PDF 和本地模拟模型响应，覆盖四维生成、缺项、失败保留、反馈修订及全文输入。两个独立机制 Entry 通过真实 DSH 的上下文注入、会话事件计数、检索与装配检查。另已对 35 份真实 PDF 执行模型生成与逐 Entry 原生准入，类型分布和失败结果见批量验证记录。准入检查不代表医疗任务效果。以下命令复现接口测试：

```bash
pnpm run build
DSH_MED_TEST_RUNTIME="$MED_RUNTIME" node --import tsx --test \
  tests/entry-add-mechanisms.test.ts
```

如需单个环境工具，显式使用 `--role environment`。仓库自带方法笔记示例：

```bash
sagemed-cli create draft '按所附规格实现 EHR 队列时间窗、去重和缺失值计算工具' \
  --paper "$MED_REPO/examples/metaharness/cohort/method-note.md" \
  --paper "$MED_REPO/examples/metaharness/cohort/plugin-spec.md" \
  --role environment \
  --self-checks "$MED_REPO/examples/metaharness/cohort/conformance.test.mjs" \
  --interactive > entry-added.json
export MED_ENTRY_ID="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("entry-added.json","utf8")).draft.localInventory.entryIds[0])')"
dsh-med check --scope entry --id "$MED_ENTRY_ID" \
  --checks "$MED_REPO/examples/metaharness/cohort/independent.mjs"
sagemed-cli inspect "$MED_ENTRY_ID"
sagemed-cli search "$MED_ENTRY_ID"
```

上述命令演示终端审阅，输入 y 采纳、n 提出修改、q 退出。DSH 主 Agent 使用下面的非交互流程，未采纳前只保存草稿。

### 8.0、由 DSH 主 Agent 完成审阅

完成前述模型配置后，可以用仓库的上下文机制示例启动主 Agent：

```bash
cat > review-context.txt <<EOF
请读取 med_cli 的 guidance，添加一个要求医学分析报告证据来源的 contextMemory 机制。
论文材料：$MED_REPO/examples/metaharness/context/method-note.md
已有实现：$MED_REPO/examples/metaharness/context/index.mjs
测试：$MED_REPO/examples/metaharness/context/tests.mjs
独立行为与集成检查：$MED_REPO/examples/metaharness/context/independent.mjs
使用 create 导入，读取草稿材料后决定采纳或修订。
采纳后用 check --scope entry --id 返回的ID --checks 独立检查文件，三层通过后再接入。
根据 nextActions 继续调用，最多修订两轮。最终报告 Entry ID、ready、实际检查结果和未解决项。
EOF
sagemed-cli metaharness agent --prompt-file review-context.txt --cwd "$PWD"
```

常驻 `med_cli` 的 guidance 已包含审阅提示，主 Agent 按以下步骤继续，无需模拟终端输入：

1. 调用 `create draft [QUERY] --paper FILE`，按四维提取。只需单个角色时加 `--role ROLE`，不传 `--interactive`。
2. 读取返回的 `review.entries`、来源、限制和 `materialFiles` 中的代码、测试，判断是否适合任务。
3. 选择 `nextActions` 中的动作，将 `args` 直接传给 `med_cli`。`revise` 需要在数组末尾追加具体意见。
4. 采纳后检查 `ready` 和实际 `installationChecks`。失败时修复配置并重试检查，或提出代码修改生成子草稿。
5. 仅将当前可检索 Formal Entry 接入 Harness，继续装配、执行和反馈。

同样的操作也可以直接从终端执行。下列 ID 和 DIGEST 使用本次返回值替换：

```bash
sagemed-cli create build --draft ID --accept DIGEST
sagemed-cli create revise --draft ID --feedback '修正时间窗边界，并增加对应测试'
```

`--accept` 绑定当前 `review.digest`。普通服务若先返回 `phase=produce`，该次确认仅生成组件，随后需审阅实际结果，再确认 `phase=add`。`--feedback` 保留父草稿，继承论文、角色和替换声明，使用上一轮源码生成子草稿。

| 返回状态 | 下一步 |
|---|---|
| `review-required` | 审阅后采纳或修订 |
| `production-review-required` | 审阅材料并确认生产，缺服务配置时先配置 |
| `verification-required` | 已登记但检查未通过，查看原因后修复 |
| `registration-blocked` | 排除登记错误，复用原稿重试 |
| `research-needed` / `production-incomplete` | 阅读错误与缺项，补充意见生成新稿 |
| `ready` | 本次准入通过，读取当前 Entry 后接入 |
| `recovery-required` | 生产结果未知，停止并核查，禁止盲目重发 |

`completed` 只表示登记完成，不能代替 `ready`。退出码 2 表示尚未登记，0 表示登记完成，1 表示操作错误。模型审阅不替代 CLI 的实际准入检查。真实自主任务效果仍需评价，测试中的模拟模型不作为该效果证据。

`--paper` 可重复，最多六份文档，每批按维度最多生成四个 Entry。先用 `search/inspect` 判断是否需要扩充生态。显式单角色路线保留生成前检索与已有 Formal Entry 复用。已有实现可使用 `--module index.mjs --tests tests.mjs` 导入，仍走相同草稿与准入流程，未声明角色的导入按环境工具处理。`--checks` 只用于显式单角色或导入路线。

采纳后先登记为 Candidate。新生成的 Plugin、Skill 和本地 MCP 必须通过三层检查：真实安装与加载、独立行为检查、完整 Agent 回合的集成检查。缺少独立检查时保持 Candidate，绑定检查后才开始安装。全部通过后移动到同级 `formal-inventory/`，进入搜索和 Harness 选择。修复实现通过 add 登记新内容版本。

首次添加若尚未绑定独立检查，回执中的失败报告标记 `preconditionOnly`，库存的 `installationCheck` 可以为空。此时未启动安装，不重复写入相同 Candidate 状态。继续使用原 `check --scope entry --id ID --checks FILE`，实际检查和显式复查照常写回结果。

组件类型仍为 Skill、MCP、CLI、DSH Plugin。Plugin 的 `harness.role` 区分能力环境与四类机制，缺省为 environment。机制 Plugin 与工具共用 Entry 集合，准入额外启动真实 DSH Profile，执行 tests.mjs 导出的 `runtimeCheck(ctx, assert)`。模型沿用 `metaharness setup` 配置，实际用量保存在草稿研究记录及 `_model-calls`。论文复现与任务正确性仍需独立评价。生成组件按 Entry 管理，不再另建论文插件集合。

### 8.1、生成或导入运行机制

仓库提供一个可直接验证的上下文机制示例。它实际向 DSH 提示中加入证据要求：

```bash
sagemed-cli create draft '为医学分析添加证据来源要求' \
  --paper "$MED_REPO/examples/metaharness/context/method-note.md" \
  --role contextMemory \
  --module "$MED_REPO/examples/metaharness/context/index.mjs" \
  --tests "$MED_REPO/examples/metaharness/context/tests.mjs" \
  --interactive > context-added.json
export MED_CONTEXT_ID="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("context-added.json","utf8")).draft.localInventory.entryIds[0])')"
dsh-med check --scope entry --id "$MED_CONTEXT_ID" \
  --checks "$MED_REPO/examples/metaharness/context/independent.mjs"
sagemed-cli search "$MED_CONTEXT_ID"
```

去掉 `--module/--tests` 即由配置的模型根据材料生成实现。`--role` 可选 environment、orchestration、contextMemory、permissions、evaluationFeedback。需要替换原生实现时，显式提供 `--replaces PACKAGE`。未提供时扩展现有机制。替换范围必须属于声明用途，同一原生插件不能同时被两个组件替换。

生成代码修改后作为新内容 Entry 登记。`update` 只修改名称、说明和标签，不改写已发布代码。选择新 ID 才会改变某个 Harness。

### 8.2、导入已有组件到统一生态

先完成构建和 setup，再运行仓库提供的固定示例导入。脚本通过共用草稿及摘要采纳流程登记两个已审阅的实现，再分别绑定独立检查并完成三层准入。导入使用已有代码和测试。

```bash
cd "$MED_REPO"
node examples/metaharness/import-ecosystem.mjs
```

| 组件 | 用途 | 固定导入后的 Entry ID |
|---|---|---|
| medical-evidence-context | contextMemory，加入证据来源、日期和未解决项要求 | `dsh-plugin:user/added/d5cf195803656fa7e03925b1` |
| ehr-cohort-audit | environment，合成队列审计工具 cohort_analyze | `dsh-plugin:user/added/6542dcc42b19b6be18c32481` |

原样重复导入复用已有 ID，不增加重复 Entry。脚本会重新执行冻结的独立检查并保存新回执。修改材料或代码后会产生新内容身份，应以脚本实际返回为准。上下文检查见 `context/independent.mjs`，队列工具检查见 `cohort/independent.mjs`。后者由 DSH 编写并验证，包含真实注册表行为和完整工具调用回合。导入使用当前 `DSH_MED_USER_INVENTORY`，Formal 进入同级正式目录。旧 `_plugins` 中的版本和历史实验继续保留，新的复用使用统一 Entry ID。

### 8.3、选择原生机制 Entry

原生条目 ID 的统一前缀是 `dsh-plugin:deepseek-ai/deepseek-harness/`。

| ID 后缀 | role |
|---|---|
| dsh-agent-loop | orchestration |
| dsh-system-prompt、dsh-compaction-basic、dsh-session-persistence-jsonl | contextMemory |
| dsh-sandbox-policy、dsh-permission-presets、dsh-user-approval | permissions |

会话持久化也支持反馈审计，但只登记一个 Entry。尚未增加独立评价器。原生条目走基础来源 `native`，导入组件走 `added`，环境与机制共用同一搜索。

```bash
sagemed-cli search '上下文压缩' --type dsh-plugin --source native --limit 5
sagemed-cli search 'medical-evidence-context' --source added --limit 5
export MED_COMPACTION_ID='dsh-plugin:deepseek-ai/deepseek-harness/dsh-compaction-basic'
sagemed-cli inspect "$MED_COMPACTION_ID" --section configuration
sagemed-cli metaharness generate --id native-context-demo \
  --query '使用固定上下文压缩机制审计合成队列' --entry "$MED_COMPACTION_ID"
sagemed-cli metaharness edit --id native-context-demo --revision 1 \
  --reason '通过原生 Entry 配置上下文预留预算' \
  --patch-json '{"mechanisms":{"contextMemory":{"entryConfig":{"dsh-plugin:deepseek-ai/deepseek-harness/dsh-compaction-basic":{"headroomTokens":16384}}}}}'
sagemed-cli metaharness assemble --id native-context-demo
```

上例仅验证选择与装配。执行前仍须按第 9 步补齐 review，并再次 assemble。已存在同名 Harness 时先 show 读取 revision，再 edit，不重复 generate。

原生 Entry 直接复用固定版本的 DSH 基线实例，不运行普通 install 或重复加载 Plugin。装配回执中的 `nativeBindings` 记录原生绑定，`installations` 记录新增安装，二者分别核对。装配及 run 前验证原生发布文件，版本或内容漂移会拒绝继续。`sdk-minimal` 缺少的原生服务不能通过此绑定凭空启用，应选择 `sdk`。更换实现时移除原生 Entry 并选择声明 replaces 的替代 Entry。未显式选入的基线机制仍沿用现有默认配置，单纯移除 Entry 不等于停用基线服务。

本次已验证七个原生机制与两个导入组件的混合装配、真实上下文注入和合成队列工具调用，见统一生态验证。没有追加模型任务，未将装配成功视为模型实际使用或效果提升。

### 8.4、标准化检查与复查

统一复用 `check --scope entry`。`create` 负责生成、审阅和登记，`check` 负责首次独立准入与后续复查，不生成或改写组件。

1. 用 `inspect` 读取源码、原文依据、角色、替换声明和局限。先确认检查标准来自预期行为，不能为通过而降低标准。
2. 先准备独立检查。使用原安装器核对固定材料，完成安装、启动和原生接口检查。生成测试只作为第一层证据。
3. 在全新 DSH Profile 中运行 `runtimeCheck`，验证真实服务的输出或状态变化。再在另一个全新 Profile 中运行 `integrationCheck`，验证完整 Agent 回合中的组件作用。
4. 查看回执。三层全部通过才进入 Formal。复查失败会退回 Candidate，退出普通搜索和后续 Harness 选择。
5. 修改实现时通过原 `create revise --draft ID --feedback TEXT` 形成新稿。仅修正检查本身时显式提交新的检查文件，并保留理由和历史结果。

固定版本检查 Profile 默认关闭热更新，保留原生 Agent 和组件服务，回执中的 `hotReload` 记录实际状态。

独立审阅可先加 `--diagnostic --checks FILE` 测试检查代码。同样执行真实安装、行为与 Agent 集成，结果写入 `diagnostics/`，不占准入或库存写锁，不改变索引、既有检查绑定和信任状态。`passed` 只表示诊断通过，`ready` 始终为 false。冻结检查后省略 `--diagnostic` 重新运行，才可晋级或降级。诊断与锁恢复不能合用。

```bash
# 可选：独立审阅时先测试检查代码，不更新准入。
dsh-med check --scope entry --id "$MED_CONTEXT_ID" \
  --checks "$MED_REPO/examples/metaharness/context/independent.mjs" --diagnostic

# 检查 8.1 中导入的上下文示例。
dsh-med check --scope entry --id "$MED_CONTEXT_ID" \
  --checks "$MED_REPO/examples/metaharness/context/independent.mjs"

# 后续复查沿用冻结的独立检查，不能靠省略 --checks 绕过失败。
dsh-med check --scope entry --id "$MED_CONTEXT_ID"

# 各 Entry 已绑定独立检查后，批量复查分别复用各自的冻结规则。
dsh-med check --scope entry --id ENTRY_A --id ENTRY_B
```

中断检查留下 `.check.lock` 时，先在宿主核对其 SHA-256 与 `readlink /proc/self/ns/pid` 的结果。使用 `check --scope entry --id ID --checks FILE --recover-lock "SHA256@pid:[编号]"` 可由 CLI 恢复。本机 Linux 同用户 Node 协议下，活跃或无法观测的 Node 持有者、摘要不符及命名空间不符都会拒绝恢复。CLI 保留旧锁字节与恢复记录，再完整重验。该操作不会直接授予 Formal，也不清理全局写锁。不要通过沙箱 bash 更换恢复令牌中的宿主命名空间。

若阻塞来自已中断的队首临时票据，先核对 `.inventory.lock.waiters/` 中的准确文件名与 SHA-256，再使用同一选项：`--recover-lock "票据文件名.json:SHA256@pid:[编号]"`。CLI 仅核对并归档该队首票据，在原全局排他锁内清理，随后继续原检查。全局锁忙则本次拒绝，稍后重试同一命令。活跃票据及全局写锁都不会被移除。

第三层检查在独立验收模块结束后，用原生异步 `sessionQuery.readSession` 读回本次验证 Profile 内的模型会话，包含已释放的子 Agent。随后核对 JSON 无损往返和原生存储事件契约，未知必需事件不能通过。新回执记录 `sessionReplay`。历史 v2 及仍在跑的旧检查进程不自动取得新证明。最终普通复查须全部保存 sessionReplay 证明。

新 CLI 的等待票据采用 15 秒租期并定期续期，中断后很快退出排序，文件仍保留。新加载的 med_cli 新增登记与检查写回等待预算均为 90 分钟，未显式声明预算的旧调用仍为 45 分钟。直接 CLI 可显式设置 `DSH_MED_ENTRY_WAIT_MS=5400000`。短租期只控制排序，原全局排他锁始终负责互斥。此前已启动的调用保留原预算。旧排序器可能不保留超过 45 分钟的新票据优先级，互斥仍由原锁保证，需要时才用上述恢复选项。

重复采纳相同固定本地实现会保留当前已核对的失败观察，条目仍为 Candidate。需要重新验证时，使用 `check --scope entry --id ID`；该命令每次执行新检查，不会复用旧失败。

通过新加载的 med_cli 批量检查时，工具外层上限按每个 Entry 105 分钟累加，`--recover-lock` 另加 90 分钟。add 上限 8.5 小时，覆盖一次登记及最多四个机制的串行检查，其他普通命令仍为一小时。新工具同时向子进程传入匹配的提交预算，已启动调用继续使用原预算。

检查文件是自包含 ESM 模块，必须导出 `async runtimeCheck(ctx, assert, {entryId, role})` 和 `async integrationCheck(ctx, assert, {entryId, role, runTask})`。`ctx` 是真实 Profile 上下文。两阶段均须实际调用宿主服务并断言行为。集成检查使用 `runTask({prompt, responses, before?, after?})` 驱动真实 Agent，返回实际模型请求与会话事件。`responses` 是确定性响应序列，每项为普通字符串或 `{tool, arguments}`，不能使用 `{text: ...}` 包装文本。断言应证明组件参与了回合，例如 Skill 内容进入后续上下文、MCP 返回值进入后续请求，或机制改变了运行状态。不能仅用普通 Agent 空跑代替组件作用检查。

多 Entry 共用文件时按 `entryId` 或 `role` 选择检查，未知项应明确失败。检查来自独立验收要求，不能复制生成自测或用 `fakeCtx` 替代真实宿主。最低调用与断言门槛只排除明显空检查，不构成完整正确性证明。

| 维度 | 应检查的真实行为 |
|---|---|
| 执行编排 | 控制器与调度接口可用，固定输入触发预期状态转换，替换目标与声明一致 |
| 上下文与记忆 | 写入的内容实际出现在提示组装结果中，检索、窗口或隔离规则生效 |
| 权限治理 | 宿主实际使用的策略对允许与拒绝案例作出正确判断，默认配置完整 |
| 评价反馈 | 真实会话事件被观察，错误结果被拒绝，反馈统计随事件改变 |

输入只接收当前用户增量 Entry ID。`--checks` 支持生成的 Plugin、Skill 和带 `mcp.json` 的本地 MCP。原生内置机制仍通过 Harness 装配与任务验证。检查按 Entry 内容版本和文件摘要冻结。Candidate 与运行记录保存在用户数据目录（默认 `~/.dsh-med/user-inventory/`），晋级后索引、制品及必要证据复制到同级 `formal-inventory/`，Candidate 活动索引移除该项。该命令返回 JSON，退出码 0 表示全部通过，2 表示至少一项未通过，1 表示输入或执行错误。

尚未绑定独立文件时，新生成组件不能晋级。已绑定时省略 `--checks` 会复用冻结规则。三层准入针对默认配置，具体 Harness 的参数和组合另行验证。集成使用确定性模型适配器，不调用外部 LLM。真实模型任务另用 `metaharness run` 验证自主参与、准确率和 token。历史 Formal 不自动视为通过新版三层检查，权限策略检查也不替代操作系统隔离验证。

生成和修复提示通过公开 ctx.loader.import 获取宿主固定 SDK，使用 appendPluginRecord 写入可忽略的插件审计记录。原生生命周期仍由真实 Agent 产生，删除了孤立 step/start、step/end 的错误生成示例。实际 Loader 导入经过三层准入与存储读回，3 项原生定向检查和 13 项 add 回归通过。

修复完成判定同时要求冻结策略、内容版本、三层成功及原生 sessionReplay 证明。缺少重放证明的历史 v2 Formal 继续进入真实普通检查，不能直接复用为修复成功。8 项调度与完成判定回归通过，旧 PathNavigate 回执的实际复用问题已复现并补排。

修复器对已由 SDK 返回终态的 `max-tokens`、已观察到的模型服务取消和流空闲超时，最多在原生同一 Session 续接两次。沿用已有上下文、文件和工具结果，保留全部事件、用量及续接记录。SDK 抛出的传输、协议或观察异常不触发重发，普通任务默认不续接。已在跑的旧修复会话保持原逻辑。9 项定向检查及真实 SDK 同会话两回合验证通过，后者每回合均实际调用工具。

批量 check 的 `checks` 保留已完成项，`interrupted` 记录因锁或写入错误未完成的项，`retryEntryIds` 给出其 ID。稍后只重试这些 ID。行为检查失败仍有失败回执，需要先修复实际问题。共享锁和事务日志由 CLI 管理，不能手动删除。

### 8.5、接收并安装正式集合

Inventory 是组件目录。基础集合主要保存组件信息、固定源码版本及安装方式，安装时获取上游已有实现。本项目生成的正式集合还携带代码和资源，使用时无需重新生成。Skill 可以由说明与资源组成，不一定包含可执行程序。仅有功能描述、没有实现或可安装来源的记录，不能作为可用组件。

只拿到 `index.json` 通常不够。请接收完整 `formal-inventory/`，其中包含索引、安装清单、完整组件制品和三层验证证据。生成源码和 Skill 图表随包保留，安装不依赖生成机器的绝对路径。

1. 按第 1–3 步安装 med CLI 和固定 DSH。安装组件不需要生成模型密钥。
2. 将正式集合放到自己的持久目录，指定读取路径。候选目录单独保留，便于后续检查和扩充。

```bash
export DSH_MED_FORMAL_INVENTORY="/your/data/formal-inventory"
export DSH_MED_USER_INVENTORY="/your/data/user-inventory"
export DSH_HOME="/your/dsh-home"
```

3. 从 `install.json` 获取 `entryId`，查看并安装所需项。

```bash
sagemed-cli inspect ENTRY_ID --section configuration
dsh-med install ENTRY_ID --profile medical --json
```

4. 在对应 Profile 中使用组件。需要本机重新准入时，复用已冻结的独立检查。

```bash
dsh-med check --scope entry --id ENTRY_ID --json
```

首次 MCP 安装会下载固定哈希的 Python 依赖，需要对应 Python 版本和网络。 例如本批 ChemCrow MCP 需要 Python 3.11，可先检查 `python3.11 --version`。若解释器不在 PATH，安装和检查前设置 `export DSH_MED_PYTHON=/absolute/path/to/python3.11`。这个路径只配置本机环境，不写入可移植 Inventory。外部服务密钥由使用者配置，不能从 Formal 标签推断所有机器均已具备业务条件。Skill/Plugin 文件可以从本地制品安装，组件调用的外部服务仍按自身要求配置。

Formal 表示固定内容版本在记录的环境通过三层检查。安装到新环境会产生新的安装回执，不需要重新生成组件。旧准入条目只有重新通过新版检查后才进入这个正式目录。

## 9. 接入能力并修改运行机制

新建声明的 revision 为 1。第 7 步已经选入已有 Skill，本步直接补齐机制设置与 review。每次修改前读取当前 revision，避免复用过期版本。

```bash
export MED_REVISION="$(sagemed-cli metaharness show --id cohort-audit --section review | node -e 'let s=""; process.stdin.on("data", x => s += x); process.stdin.on("end", () => process.stdout.write(String(JSON.parse(s).revision)))')"
sagemed-cli metaharness edit \
  --id cohort-audit --revision "$MED_REVISION" \
  --patch "$MED_REPO/examples/metaharness/mechanism.patch.json" \
  --reason '评估四类机制，设置合成队列分析提示、工具并行与验收阈值'
sagemed-cli metaharness show --id cohort-audit --section review
```

如果执行了第 8 步，并且确实需要新组件，可将其接入。下面只是可选命令，`CURRENT_REVISION` 和 `ENTRY_ID` 必须替换为本次真实值，`review.patch.json` 必须包含对新组合的完整评估：

```bash
sagemed-cli metaharness show --id cohort-audit
sagemed-cli metaharness edit --id cohort-audit --revision CURRENT_REVISION \
  --reason '接入已验证组件并更新评估' --add-entry ENTRY_ID \
  --patch review.patch.json
```

能力与机制都通过 `--add-entry` 选择，CLI 根据 Entry 的 `harness.role` 自动归位。逐组件参数示例为 `{"mechanisms":{"contextMemory":{"entryConfig":{"ENTRY_ID":{"message":"核对来源与日期"}}}}}`。`entryConfig` 支持已登记的 DSH 原生机制与生成 Plugin。原生参数写入基线中的同一实例，并覆盖旧 `config` 中的同名参数。其他历史目录插件尚不支持逐 Entry 参数映射。

四类机制都可编辑：

| 机制 | 可以修改什么 | 原生对应 |
|---|---|---|
| `orchestration` | ReAct/其他控制逻辑、工具并行、子 Agent 协作 | AgentFactory 插件 |
| `contextMemory` | 系统提示、上下文压缩、会话持久化、记忆实现 | 对应 Plugin 和配置 |
| `permissions` | 工作区与沙箱策略、权限预设、审批策略 | 原生权限 Plugin |
| `evaluationFeedback` | 记录、评价器和反馈规则 | 记录及评价 Plugin |

示例补丁还包含 `review`。使用前按实际任务修改四类机制的 `action/reason/check`、验收 `checks` 和效率 `limits`。保留默认机制也要写理由。`maxReportedTokens` 和 `maxElapsedMs` 为 `null` 时不设置该效率阈值，`maxRevisions` 只允许 0 或 1。

新声明的 `review=null`，旧声明仍可读取。执行前必须补齐评估。通过 edit 修改任务、组件、机制或声明内的部署设置后，旧评估自动失效，可在同一次 edit 提交完整新评估，再 assemble。setup 修改外部模型配置后必须重新 assemble，并重新判断原评估是否适用。用 `show --id cohort-audit --section review` 核对。效率阈值用于执行后决策，不是中途强制停止的计时器。

同一实现的参数变化只需 `edit`。替换 ReAct 等算法需要先得到兼容且经过验证的新 Plugin，生成时声明 `--role orchestration --replaces @deepseek-ai/dsh-agent-loop`，再通过 `--add-entry` 选入。装配器会停用旧的 `agent-loop`，不会同时挂载两个 AgentFactory。普通计算工具不等于控制逻辑实现。

论文提出的策略由主 Agent 判断：已有组件能表达时改组合或参数，缺实现时用 `create draft --paper --role` 生成机制 Plugin。生成测试和原生自检不代替真实任务评价。

单插件的 `config` 直接传给插件。多插件的 `config` 以完整插件名为键。`plugins` 数组整体替换。改完必须重新 `assemble`，旧回执不会悄悄执行新声明。

`create` 补充生态组件，`update/exclude/restore` 管理 Entry。`metaharness edit --add-entry ID` 复用 Formal 状态和来源检查，按用途将组件放入 `environment.entries` 或 `mechanisms.ROLE.entries`。`--remove-entry ID` 移除选项，`mechanisms.ROLE.entryConfig.ENTRY_ID` 配置所选机制，可同时提交补丁。任意 JSON 补丁不能改写 Entry 来源。

## 10. 装配并执行子 Agent

```bash
sagemed-cli metaharness assemble --id cohort-audit
# 本合成示例在明确的本地测试目录使用 DSH 全权限模式。
export DSH_PERMISSION_MODE=danger-full-access
sagemed-cli metaharness run --id cohort-audit --prompt-file task.md --cwd "$PWD" > run-result.json
cat answer.json
```

默认 `assemble` 生成 Bundle 和命名 Profile，并调用原安装器处理选中的 Entry。支持 `sdk` 和 `sdk-minimal` 基线。默认 `sdk` 包含完整权限服务。SDK 子进程使用 Host 组合，对应 `preset=null`。要在青囊试用，按下文导出原生 Preset Bundle。

修改指令或机制后可再次装配。已有原生 GitHub Skill 会与固定源码重新核对，来源、所有权和内容一致时复用原目录。内容被修改或目录属于其他来源时明确报错，不覆盖。此过程仍需要访问固定来源。

`run` 新建真实 DSH SDK 子进程。运行记录含声明修订、模型、事件、已上报 token 和最终响应。它不会自动把“运行完成”判为“答案正确”。`launch.providerName/toolName` 是声明字段，当前不会为每个 Harness 自动注册一个原生 spawn 工具，实际执行入口是 `med_cli` 调用 `metaharness run`。

### 导出 Preset 到青囊工作台

```bash
sagemed-cli metaharness generate --id evidence-summary --preset med-evidence-summary \
  --query '对给定材料按来源逐条整理证据，只概述材料中可核对的内容。'
sagemed-cli metaharness assemble --id evidence-summary
```

`--preset` 写入 `dsh.preset`，并将 `launch.mode` 设为 `in-process`。修改现有声明时，可在同一个 `metaharness edit` 补丁中填写 `{"dsh":{"preset":"med-evidence-summary"},"launch":{"mode":"in-process"}}`。装配读取任务指令及所选 Formal Skill 和生成的环境 Plugin。默认的宿主机制从接收方 Profile 获得，自定义宿主机制和其他 Entry 类型需要使用相应的 Profile 装配流程。

装配返回 `bundleDirectory`、`bundleDigest` 和 `presetId`。在青囊所在的 DSH Profile，通过原生 `plugin_manager` 的 `install_bundle` 安装 `bundleDirectory`，也可以用 `dsh plugin --profile <Profile> add <Bundle 绝对路径>`。如收到重启提示，重新加载该 Profile。在空白对话的原生智能体选择器中选中 `presetId`，然后提交试用任务。模型、权限和工作目录来自目标会话。

导出无需配置 CLI 模型。每个声明修订的 Bundle 保存在 `preset-bundles/vN/`，`assembly.json` 记录导出的版本与摘要。`exported` 表示文件已生成，安装和实际试用由目标 DSH 宿主完成。CLI 的任务审阅和反馈记录仍保存在声明及其运行目录中。

交付前可用 `sagemed-cli check --scope metaharness --id evidence-summary --runtime "$MED_RUNTIME"` 对当前修订做试跑检查。命令复用装配器，在临时 Profile 中核对原生安装、Preset 选择和实际 Agent 回合，最多五轮。失败按回执修订并重验，通过才得到 `trial-ready` 和该版本的 Bundle 路径。 [试跑及失败处理](cli-reference.zh.md#meta-harness-基础检查与试跑)

本地验收在 Linux x86_64、Node.js 24.11.1 和 DSH 0.2.2-rc.2 上完成。在新建命名 Profile 中原生安装 Wavelet Skill 与合成队列环境 Plugin 各自的 Bundle，再按 Preset ID 创建原生会话。确定性模型回合实际通过 `skill` 获取随包正文，并通过另一 Preset 的 `cohort_analyze` 核对空合成队列的返回。独立工作台包另作无宿主离线烟测，覆盖包内 CLI 的 Preset 导出。

## 11. 独立核对，再把反馈回写到两处

先核对 `answer.json` 的九个字段、时间窗和分母。示例的独立评分命令如下，还应检查运行回执中的 `capabilityVerification.toolErrors`，区分组件成功与最终答案正确。

```bash
node --input-type=module -e \
  'const {evaluate}=await import(process.env.MED_REPO+"/examples/metaharness/cohort/reference.mjs"); const r=await evaluate("answer.json"); console.log(JSON.stringify(r,null,2)); if(!r.complete)process.exitCode=1'
```

以下反馈仅在完成实际核对后填写。

本节命令接续第 10 步的手动运行。第 6 步自主流程由主 Agent 已经提交反馈时，只核验已有记录，不给同一运行重复提交冲突决策。可从 `agent-result.json` 的最终说明或 `<id>/runs/` 找到实际子会话 ID。

```bash
export MED_RUN_ID="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("run-result.json","utf8")).runId)')"
cat > decision.json <<'EOF'
{"action":"stop","target":"harness","mechanisms":[],"reason":"实际验收通过，已观测效率未超出预设阈值","stopReason":"satisfied"}
EOF
sagemed-cli metaharness feedback \
  --id cohort-audit --run-id "$MED_RUN_ID" --outcome pass \
  --evidence '填写实际核对方法、匹配字段和结果' \
  --improvement '填写有证据支持的下一步改进，或说明当前无需修改' \
  --decision-file decision.json
```

反馈同时进入当前 Harness 历史和生态反馈集合。组件失败时用 `--outcome fail --failed-entry "$MED_ENTRY_ID"`，复用 Entry 的版本绑定排除策略，后续搜索、装配和运行拒绝使用。能力缺口用 `--gap` 记录。修复后通过 add 登记新内容版本，再选入 Harness。

`satisfied` 要求质量为 pass、运行正常完成、启用的效率检查有数据且未超限，本次反馈也不能报告未解决缺口。主 Agent 还应核对声明中的 pending 是否已解决，CLI 不会自动证明其完成。超限并不自动证明机制有错，主 Agent 需结合事件判断。记录中包含重复工具调用、失败压缩与已上报用量，重复调用可能是必要轮询，需查看原因。缺少 `--decision-file` 的旧调用仍能保存评价，但状态为 `decision-required`，不视为完成。

同一运行只能有一个明确决策。下面的 `revise` 是首轮存在问题时的替代分支，不是在已经提交 `stop` 后继续改同一反馈。

需要改进时，决策文件改为如下格式。若要修复组件实现，`target` 使用 `ecosystem` 并先通过 `create` 登记新版本。若问题来自主 Agent，使用 `target=host`、`action=stop`、`stopReason=blocked`，另行调整主 Profile。

```json
{"action":"revise","target":"harness","mechanisms":["contextMemory"],"reason":"填写本次压缩失败或上下文问题的实际证据","expectedEffect":"填写本次修改预期改善的指标"}
```

将实际决策保存为 `decision-revise.json`，使用同一个 feedback 命令提交，同时将 outcome、evidence 和 improvement 改为真实评价。不能为了演示迭代虚构压缩失败。

例如，确实出现与当前上下文预留有关的压缩失败时，可以参考真实 EHR 案例调整参数。下面生成补丁，保留示例的其他评估并更新 contextMemory 的理由。执行前应根据当前任务和原配置核对内容：

```bash
node <<'NODE'
const fs = require('node:fs');
const patch = JSON.parse(fs.readFileSync(process.env.MED_REPO + '/examples/metaharness/mechanism.patch.json', 'utf8'));
patch.mechanisms.contextMemory.config = {
  '@deepseek-ai/dsh-compaction-basic': {headroomTokens: 16384}
};
patch.review.mechanisms.contextMemory = {
  action: 'configure',
  reason: '根据本次实际压缩失败调整上下文预留空间',
  check: '重跑后检查 failedCompactions、工具错误和九字段结果'
};
fs.writeFileSync('revision.patch.json', JSON.stringify(patch, null, 2) + '\n');
NODE
export MED_REVISION="$(sagemed-cli metaharness show --id cohort-audit --section review | node -e 'let s=""; process.stdin.on("data", x => s += x); process.stdin.on("end", () => process.stdout.write(String(JSON.parse(s).revision)))')"
sagemed-cli metaharness edit --id cohort-audit --revision "$MED_REVISION" \
  --patch revision.patch.json --reason '根据首轮压缩失败修订上下文配置与评估'
sagemed-cli metaharness assemble --id cohort-audit
```

参数原本已经相同时，不要重复提交同一个补丁，应重新定位问题。其他质量或组件问题应选择相应改动。确认 revise 已保存、实际修改和装配完成后执行：

```bash
sagemed-cli metaharness run --id cohort-audit --after-run "$MED_RUN_ID" \
  --prompt-file task.md --cwd "$PWD" > revised-run-result.json
```

`--after-run` 绑定反馈链，要求实际配置或组件变化，拒绝只改评估文字、重复提交同一轮或超过一轮修订。第二次执行后仍需反馈，最终选择 stop，并说明 `satisfied`、`budget-exhausted` 或 `blocked`。省略 `--after-run` 表示独立运行，不能把它计作关联反馈修订。CLI 校验记录与状态，不验证调用者评价的科学正确性。

闭环至少需要核对这些证据：首轮 `runId` → 对应反馈 `revise` → 新 revision 的实际差异 → 新装配回执 → 第二轮 `previousRunId` 与 `iteration=1` → 第二轮 `stop`。生态优化还需要看到新 Entry 的登记与准入，只有写入 `_ecosystem/feedback` 不代表组件已经改好。

`workflowStatus=closed` 表示已经作出 stop 决策。任务成功还要看 outcome 和 stopReason，`blocked` 或 `budget-exhausted` 都应附带未解决项，不能算作任务达标。

确认原缺口已被实际结果覆盖后，可通过 `edit --patch-json '{"pending":[]}'` 更新当前待办，并在 `--reason` 中引用核验依据。原生成缺口仍保留在历史修订中。修改后重新装配再复用。

## 12. 在下一任务中复用

```bash
sagemed-cli metaharness list
sagemed-cli search cohort --type dsh-plugin
sagemed-cli metaharness run --id cohort-audit --prompt-file task.md --cwd "$PWD"
```

同一 Harness 用新目录中的同结构数据执行，不需要重新生成。机制变化会增加 revision，组件变化登记为新的固定内容 Entry。不要直接编辑已装配的历史文件。

`run` 会启动新会话，不等于恢复旧会话的上下文。复用前核对当前任务是否仍满足原指令、组件范围和 review。任务要求改变时先 edit、重新评估并 assemble，再运行。跨机器复用要连同新增组件材料一起迁移，重新 setup/assemble，不能仅复制 YAML 就假定原本地路径和依赖仍有效。

默认统一目录为 `~/.dsh-med/metaharnesses`。若曾将 `DSH_MED_METAHARNESS_HOME` 指向临时验证目录，先将其改回正式目录。迁移已有内容后需要重新执行 `setup` 和 `assemble`，使常驻插件、Profile、Bundle 与装配回执使用新路径。历史声明、运行记录和失败隔离记录保留原样，不能通过迁移恢复失败插件。

新开终端时重新定义 `sagemed-cli` 函数，导出相同的两个存储目录变量和模型密钥，再进入新的任务工作目录。只需操作已有 Harness 时无需重复 setup。更新 CLI 源码后重新 build，保留相同存储路径，已有选集发生来源变化时按检查结果重新选择和装配。

Harness 的生成、查看、列表、修改、装配、运行和反馈统一使用 `metaharness`。生态能力检索使用顶层 `search`，Entry、材料和 API 查看使用顶层 `inspect`。能力接入用 `metaharness edit --add-entry`，从论文创造组件使用 `sagemed-cli create draft --paper FILE`。原顶层 `entryedit` 已合并至 `metaharness edit`。历史插件引用保留只读核验，历史声明和实验记录不改写。

需要原生与增强 DSH 的配对时，按 [示例中的对照命令](../examples/metaharness/README.md) 运行。已有真实结果和失败修复证据见 实验记录。

重症队列、肺癌试验设计和资源分配的三场景对照，见[从零复现实验](../examples/metaharness/major-medical/README.md)与真实运行证据。该实验比较固定 Skill 与 `med_cli` 的复用，包含失败运行、实际 token、独立评分和脚本重放，不代表完整自主构建的效果。

## 故障定位与文件索引

| 现象 | 处理 |
|---|---|
| `Node.js >=24.9.0` | 检查运行 CLI 的 `node`，不能仅安装另一版本而不切换 PATH |
| 模型连接失败 | 检查 base URL、模型名、已导出的密钥变量。配置文件不接收密钥值 |
| Profile 已存在 | 使用新的专用 Profile 名，不覆盖已有用户 Profile |
| `Harness changed` | `metaharness show --id ID` 读取当前 revision，重新编辑或装配 |
| Entry 需要配置 | 按原安装器诊断补齐服务/认证配置后重试，不将 configure 当作成功 |
| 插件测试失败或已隔离 | 查看 create 的准入报告与 Entry 排除原因，修复后生成新版本 |
| `writer is busy` / `lock ownership changed` | 保留原草稿与命令，稍后重试。共享锁和事务日志由 CLI 管理，勿手动删除、覆盖或终止其他写入进程 |
| PDF 提取失败 | 安装 `pdftotext`，或提供真实文本材料，保留其来源说明 |
| `review` 缺失或失效 | 对四类机制、质量检查和效率阈值提交完整评估，再 assemble |
| 改了 YAML 但运行拒绝 | 用 edit 保存新修订并重新 assemble，避免手工覆盖声明或原生配置 |
| `Entry is not searchable Formal` | 核对版本、准入和排除状态，以及终端与主 Agent 是否使用同一用户 Inventory |
| `add` 返回退出码 2 | 通常是等待草稿审阅，读取状态和 nextActions，不能直接当作组件已就绪 |
| 需求草稿缺少 `entry-service` | 按服务说明部署并配置。已有组件复用和 `create draft --paper` 不依赖该服务 |
| Skill 可见但未使用 | 在 task.instructions 指定实际 Skill 名和适用步骤，再核对 skill 调用事件 |
| 长输出只看到摘要 | 读取返回的 fullOutputPath，或 show --section 定向读取 |
| 已有答案但主 Agent 超时 | 分开检查子会话完成状态、主会话收尾和反馈，不能把答案通过当作全流程通过 |
| `after-run` 被拒绝 | 检查前次是否 revise、当前是否有实质变化、是否重新评估装配及是否超过修订次数 |

用量统计要将主会话、全部子会话、CLI 内部生成和外部 Entry 服务分开，再汇总。缓存输入已包含在 reported total 中，不要重复加算。失败请求可能没有 usage，已上报用量是可观测下界，不是完整账单。

统一目录的逻辑结构如下：

```text
~/.dsh-med/
├── metaharnesses/
│   ├── _settings.json             部署设置，只保存密钥环境变量名
│   ├── _agent-runs/               主 DSH 会话事件与用量
│   ├── _model-calls/              CLI 组件生成的模型调用记录
│   ├── _tool-results/             med_cli 的完整长输出
│   ├── _ecosystem/feedback/       跨任务生态反馈
│   └── <harness-id>/
│       ├── metaharness.yaml       当前声明
│       ├── revisions/            不可变修订和修改理由
│       ├── assembly.json         当前装配回执
│       ├── dsh-home/             子 Harness 的原生运行配置
│       ├── runs/                 子会话结果、事件和通知
│       └── feedback/             当前 Harness 的评价与决策
├── user-inventory/               本指南指定的新增组件、草稿与检查
│   ├── index.json               Entry 身份、角色、状态与冻结材料
│   ├── plugins/<身份>/<版本>/   生成 Plugin 源码、测试与文档依据
│   ├── drafts/                  add 草稿
│   └── checks/                  实际安装与独立检查证据
└── dsh-home/                     主 Agent 的受管 Profile
```

| 位置 | 内容 |
|---|---|
| `src/metaharness/` | 声明、版本存储、生成提示、原生装配、常驻插件与反馈 |
| `src/authoring/entry-add-paper.ts` | 文档冻结、单角色生成和已有 Entry 复用，接入原 add 草稿 |
| `src/authoring/entry-add-mechanisms.ts` | 四维证据分析、逐维生成和独立材料绑定 |
| `src/authoring/generated-plugin-install.ts` | 固定制品安装、测试与原生 Profile 组合 |
| `examples/metaharness/` | 合成数据、任务规格和机制修改示例 |
| `$DSH_MED_METAHARNESS_HOME/<id>/` | 当前声明、修订、装配回执、运行和反馈 |
| `$DSH_MED_USER_INVENTORY`，默认 `~/.dsh-med/user-inventory/` | 新增 Entry、冻结材料、add 草稿和安装检查 |
| `$DSH_MED_METAHARNESS_HOME/_ecosystem/feedback/` | 跨任务生态反馈 |

未覆盖存储变量时，生成 Plugin 固定保存在 `~/.dsh-med/user-inventory/plugins/<Entry身份>/<内容版本>/`。`runs/` 只保存运行过程与历史副本。用 `sagemed-cli inspect ID --section configuration` 查看源码目录。新登记自动保存，旧项复查时补齐。修改工作副本后通过既有 add 导入新版本，不直接改写固定源码。

开发验证可在仓库根目录运行。使用24系列 Node 与第3步安装的运行时，不需要模型密钥：

```bash
pnpm run build
DSH_MED_TEST_RUNTIME="$MED_RUNTIME" node --import tsx --test tests/entry-add-paper.test.ts tests/metaharness-ecosystem.test.ts tests/metaharness-manifest.test.ts
```

其他文档入口：[日常 CLI](../CLI.zh.md)、[完整参数](../CLI-FEATURES.zh.md)、[单声明模块](../src/metaharness/README.md)、[Entry 服务](../services/entry-production/README.md)。实验复现与产品使用分开阅读，旧批次的预算、模型和结论不自动适用于当前运行。

## 进阶：阶段、参考资料与字段核验

以下入口面向任务维护者，在 `sagemed-cli metaharness run/agent` 上按需追加，不改变默认流程。

| 入口 | 用途 | 关键约束 |
|---|---|---|
| `run --stage NAME --prior-stage-run INITIAL/RUN_ID` | 跨阶段复核：把同一工作目录中已完成阶段的原始答案交给当前子 Agent | 记录来源会话与答案摘要；复核需指出哪些新证据能区分旧结论 |
| `run --reference-file FILE` | 附带方法、登记记录或证据摘要 | 最多 64 KiB UTF-8 文本，原始字节 SHA-256 与长度记入回执 |
| `run --field-rules FILE` | 对可由固定资料计算的 JSON 字段做确定性核验或回填 | 需 `review.responseFormat` 为 `json-object`，且已提供 `--reference-file` |
| `review.responseKeys` | 声明各阶段必须出现的顶层字段，`*` 为默认 | 嵌套在自造包装里的字段触发同会话格式修复 |
| `review.componentUse[].stage/use/purpose/checkId` | 分阶段任务中声明组件用途与独立检查 | `required` 组件影响通过判定；缺证据显示 `unverified` |
| `review.mcpToolScope: "selected"` | 对已核实的 MCP 服务隐藏未选接口 | 回执 `hiddenMcpTools` 列出收起的接口。启用过滤时，在创建和每步执行前检查完整工具列表。列表格式错误或工具名缺失、非字符串、仅含空白时中止。 |
| `review.retrievalReview: true` | 让子 Agent 复核来源标识、含义与候选排序 | 仍按任务需要选择组件 |
| `review.decisionGuard` | 把运行控制返回的剔除列表与最终交付核对 | 冲突时保留草稿并请求一次修正；不判断科学正确性 |
| `search ... --role ROLE` | 按组件角色筛选：environment、orchestration、contextMemory、permissions、evaluationFeedback | 可与 `--type`、`--source` 组合 |
| `agent --repair-entry ID --feedback TEXT` | 让配置好的主 Agent 在独立源码副本上按运行反馈修复生成插件 | 返回 `repair.workspace`；后续沿用 `create` 与准入流程 |
| `feedback ... --evaluation-file FILE` | 同时提交主要终点及组件行为检查 | 判分程序由宿主运行一次，结果绑定本次运行 ID |
| `assemble` 遇 GitHub API 限流 | `DSH_GITHUB_SOURCE_TRANSPORT=git` 改用 git 传输 | 复用同一组件选集与来源提交 |

字段规则文件包含 `referenceSha256`、`mode`（`verify` 或 `apply`）、按 JSON Pointer 声明的 `fields` 及可选 `evidence`；`verify` 冲突时在同一会话内最多请求一次 JSON 修订，仍冲突记为 `invalid-output`；`apply` 只填入规则算出的字段，保留其余字段与原始事件。

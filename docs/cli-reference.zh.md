<!-- LOCKED: false -->

# CLI 操作参考

日常使用先读 [CLI 使用指南](../CLI.zh.md)。本页保留装配、脚本调用与维护细节。

首次使用从[CLI 安装](../docs/ecosystem-release.zh.md#安装-cli)开始，执行任务再按[Meta Harness 指南](../README.metaharness.zh.md)配置独立 DSH SDK。该流程维护单个 `metaharness.yaml`；插件内的对话式医学创造见[智能体工作台](../docs/ecosystem-release.zh.md#安装智能体工作台)。旧 `plan/build` 另列为兼容流程。

以下命令均以 `sagemed-cli` 开头；`dsh-med` 与 `biomed-forge` 仅保留为兼容入口。

创造组件统一使用 `create`：`sagemed-cli create "组件需求"` 或 `sagemed-cli create --paper paper.pdf`。旧 `metaharness edit add` 仍兼容，复用相同草稿与审阅流程。

## 单声明 Harness 的完整命令链

常用入口：`sagemed-cli metaharness "你的任务"`。长任务可用 `sagemed-cli metaharness --prompt-file task.md`，默认在当前目录执行。


| 环节 | 命令 | 关键约束 |
|---|---|---|
| 部署 | `metaharness setup` | 固定 DSH 版本，保存模型环境变量名和常驻 med_cli |
| 主 Agent | `metaharness "任务"` | 真实 DSH 主会话，自主调用下列接口 |
| 指引 | `metaharness guidance` | 机制范围、组件审阅和反馈要求 |
| 新建 | `metaharness generate --id ID --query TEXT --entry ENTRY_ID` | 本地生成声明，不调用规划模型 |
| 复用与查看 | `metaharness list`、`show --id ID --section review` | 从统一目录读取，show 也可读取 task/environment/mechanisms |
| 修改 | `metaharness edit --id ID --revision N --patch FILE --reason TEXT` | 保留不可变历史，执行前需要完整 review |
| 选择组件 | 同一 edit 使用 `--add-entry ID / --remove-entry ID` | 按组件 role 放入环境或机制，不能在补丁中伪造来源 |
| 装配 | `metaharness assemble --id ID` | 安装组件并生成原生 Bundle/Profile |
| 执行 | `metaharness run --id ID --prompt-file FILE --cwd DIR` | 检查声明、配置和评估，保存子会话证据 |
| 反馈 | `metaharness feedback --id ID --run-id RUN --outcome pass --evidence TEXT --improvement TEXT --decision-file FILE` | 必须依据实际质量与效率选择 revise 或 stop |
| 关联重跑 | `metaharness run --id ID --after-run RUN` | 要求之前 revise、实际修改、重新评估和装配，最多一轮 |

修改参数不必生成插件。替换控制算法等实现时，先用 `create --paper FILE --role orchestration --replaces PACKAGE` 提供兼容组件，准入后通过 `--add-entry` 选择。`feedback` 只记录和校验决策，主 Agent 继续调用编辑与执行命令才会发生迭代。

日常入口为 search、inspect、neighbors、create、metaharness 和 evaluate。`--help` 展示这些入口；`--help-all` 展示高级功能、完整参数与维护开发入口。

首次了解功能分类、典型流程及当前边界，可先阅读 [最新 CLI 特性](../CLI-FEATURES.zh.md)。

新增单声明流程见 [从零指南](../README.metaharness.zh.md)。能力检索统一用 `search`，Harness 列表与查看用 `metaharness list`、`metaharness show --id ID`，能力接入用 `metaharness edit --add-entry ID`。

| 序号 | 功能 | 推荐入口 | 对应原有能力 |
|---|---|---|---|
| 1 | 搜索能力 | `search export`、`search QUERY` | 全量导出与统一能力检索 |
| 3 | 编辑 Entry | `metaharness edit` | 用户集合登记、query 调研/确认/API 生产，以及版本绑定的展示修改和搜索排除 |
| 2 | 查看关系 | `neighbors ID --mode MODE` | 默认 dependencies；使用 --depth 展开依赖图，另保留上下游、替代、互补与关系详情 |
| 3 | 管理与执行 Harness | `metaharness generate/show/list/edit/assemble/run`，原 `plan/build` 保留 | 新流程保存单一声明并装配 DSH，原流程交付四文件 |
| 4 | 查看详情 | `inspect ID`、`inspect --api [NAME]` | 查看 Entry、材料与 API 信息 |

## 搜索能力

普通 search 只返回统一 Formal Entry 集合，包含准入后的论文组件。旧查询记录含 Candidate 时，组装要求重新检索。

search 自动从前 5 个直接命中项补充一层 neighbors 上游、下游和替代候选，去重排序后统一受 limit 限制。关联项遵守相同的 Formal、来源、类型与排除条件，`match.neighbors` 保留种子和匹配依据；它是检索线索，不是联调证明。queryId 保存合并后的集合。日常指令不增加参数，create 与 metaharness plan 同步使用这套搜索逻辑。

搜索本地已登记的 Entry，按相关度返回匹配结果。日常用法：

```bash
sagemed-cli search "需求"
```

| 参数 | 作用 | 取值与默认 |
|---|---|---|
| `--type TYPE` | 能力类型 | skill/cli/mcp/dsh-plugin，可逗号分隔；同时过滤论文插件 |
| `--source SOURCE` | Entry 来源 | native/added；指定时只检索对应 Entry，省略时也搜索论文插件 |
| `--limit N` | 统一结果的最高数量 | 1–50，默认50 |

native 是原有目录，added 是后续已登记的新增或补录。add 生成的候选经用户确认登记后进入 added，晋级 Formal 后才参与 search。

例如 limit 10 表示只保留相关度最高的 10 个 Entry；不足 10 个时全部返回。输出、查询记录和后续装配使用同一个受限集合。

```bash
sagemed-cli search "PubMed 文献检索" --type mcp --limit 10
sagemed-cli search "周病例采集" --source added
```

终端显示可读结果。程序调用返回 `queryId`、`total`、`entries`，绑定同一候选集合，供 metaharness build 使用。

`sagemed-cli search export` 将全部已登记 Entry 导出到包内 `runs/search/all-entries/`，包含 Candidate 和搜索排除状态，不受普通检索的 Formal 范围或数量上限影响。

## Entry 增删改

`metaharness edit` 提供 add、update、exclude、restore；API 配置通过 metaharness edit api 管理。维护和查看分别使用 catalog、inspect。

### 从 query 调研并新增（首选）

```bash
sagemed-cli create "你的需求"
```

先检索现有 Formal Entry，由 DeepSeek 判断实际贡献；单个相关项复用原 ID，多成员才组合。无相关能力再调研论文或 API，生成 Skill/MCP。允许部分满足，明确未覆盖需求。终端回复 y，或宿主 Agent 用 --accept 确认当前摘要后才登记或复用；n 必须说明理由，AI 改写本轮检索词后实际重搜；q 终止。同一 API 调用及同一用途的有序组合在登记时再次去重。新项先登记 Candidate，实际安装检查通过才成为 Formal 并参与 search。

研究失败会把脱敏后的原因保存在原草稿中，可用 `add history ID` 查看、`add --draft ID` 续接；成功恢复后清除旧错误。研究阶段的临时模型或公开 GET 故障最多重试一次；覆盖判断矛盾、最终决策缺字段或结构不符时，各阶段最多修复一次。真实硬缺口不能降为限制强行通过，尚未运行验证等限制须在结果概述中保留；真实来源和样本校验继续执行。公开 API 由程序实际读取小样本核验，不因模型漏掉一次端点读取而提前退出；网页、空样本或读取失败不能当作可用 API。生产和登记请求不因此自动重发。

材料自动保存，不需要用户准备研究文件、指定组合成员或分阶段提交。普通终端自动交互，每轮留空行；没有交互终端时自动返回 JSON 待采纳状态，退出码 2，由宿主 Agent 根据 nextActions 继续调用 --accept 或 --feedback。

采纳先登记为 Candidate。生成 Plugin、Skill 和本地 MCP 必须先用现有 check 绑定独立行为及集成检查，再完成实际安装与三层准入，全部通过才进入 Formal。Skill 还会核对 frontmatter、完整文件集、回读字节和安装回执。其他固定来源工具复用原安装器。缺少绑定、材料无效、配置阻塞或检查失败均保留原因与历史报告。检查不代表业务、科学或临床有效性，外部 API 仍需实际配置与验证。

`add --draft ID` 可续接已采纳结果的安装检查，不重复调研或生产；已通过且证据匹配的检查直接复用。最终回执的 installationChecks 逐项说明 Formal/Candidate、检查结果和记录位置。生产服务或模型返回的“安装成功”声明不作为晋级依据。

### add 的输入

提供一个带引号的自然语言需求，或恢复已有草稿。审阅参数如下，论文输入见[从零指南](../docs/metaharness-reference.zh.md#8-从论文或其他-pdf-扩充生态)。

| 参数 | 必要用途 |
|---|---|
| `--draft ID` | 恢复上次会话；已生成结果不会重复研究 |
| `--interactive` | 在脚本或管道中进入与终端相同的 y/n/q 交互 |
| `--accept DIGEST` | 与 --draft 搭配，确认当前 review.digest |
| `--feedback TEXT` | 与 --draft 搭配，保留原稿并生成子草稿 |

```bash
sagemed-cli create --draft '<会话ID>'
sagemed-cli create "你的需求" --interactive
```

旧 --confirm/--apply 等内部编排参数不对外开放。非交互审阅使用 --accept/--feedback，不能互相混用或与 --interactive 混用。phase=produce 只确认生产材料，phase=add 才采纳实际 Entry。completed 只表示登记完成，ready 表示本次准入通过。普通服务使用个人 entry-service 配置，论文生成使用 metaharness setup 模型配置。

文档可直接使用 `sagemed-cli create --paper document.pdf`。默认分析四类运行机制，只为有原文依据的维度分别生成 Plugin Entry，最多四类。结果保留逐字引文、缺口和生成失败，仍需审阅与 DSH 准入。固定单角色使用 `--role ROLE`，生成环境工具使用 `--role environment`。完整步骤见[从零指南第 8 节](../docs/metaharness-reference.zh.md#8-从论文或其他-pdf-扩充生态)。

### 查看和继续会话

```bash
sagemed-cli create history
sagemed-cli create history '<会话ID>'
sagemed-cli create --draft '<会话ID>'
```

history 列出会话，提供 ID 后显示已保存的各轮结果、反馈和进度，并给出继续命令。查看不请求研究服务、不修改草稿或添加 Entry。重试轮次会关联到上一轮。终端自动交互；脚本需要终端交互时使用 interactive，Agent 使用 --accept/--feedback。

### 配置 Skill 所需的 API

生成的 Skill 会说明 API 类型、地址、认证和配置命令。配置只保存环境变量名，不保存密钥值。

```bash
sagemed-cli metaharness edit api configure entry-service --base-url http://127.0.0.1:8093 --public
sagemed-cli metaharness edit api configure example --base-url https://api.example.org/v1 --key-env EXAMPLE_API_KEY
sagemed-cli inspect --api example
sagemed-cli metaharness edit api remove example
```

第一条是本机 Entry 服务的配置，使用前需按[服务说明](../services/entry-production/README.md)部署。example 是接口配置格式，须替换为真实服务。公开接口无需密钥，受限接口凭据必须存在于调用进程环境中。`create --paper` 使用 setup 配置的模型与 DSH 检查，无需另配论文生成服务。已有组件的单声明流程也不要求 Entry 服务。

### 组装多个 Entry 为新 Entry

组合由同一个 add 自动完成。用自然语言描述用途和需要的能力，DeepSeek 选择对需求有具体贡献的真实 Entry，并展示已覆盖内容和缺口；用户确认后，单成员复用原 ID，多成员才生成组合 Skill，已有相同组合复用。成员版本变化后须重新核对；组合本身不授予执行资格，也不证明业务效果。

### 编辑与目录维护

```bash
sagemed-cli metaharness edit update '<Entry ID>'
sagemed-cli metaharness edit update '<Entry ID>' --description '补充用途说明'
sagemed-cli metaharness edit exclude '<Entry ID>'
sagemed-cli metaharness edit restore '<Entry ID>'
sagemed-cli inspect --section edits
sagemed-cli catalog promote --api-url http://127.0.0.1:8093 --id '<产物ID>'
sagemed-cli catalog recover --scope intake --workspace workspace.json --apply
```

update 只带 ID 时只读显示与搜索一致的当前 name、description、tags，包括已生效的本地修改。提供字段参数才修改；修改、exclude/restore 直接生效，系统自动记录操作原因。tags 使用逗号分隔，空字符串清空标签。修改仅影响展示与搜索排除状态，来源和审核资格保持。目录维护使用 catalog。

## neighbors：查看关系

```bash
sagemed-cli neighbors '<Entry ID>'
sagemed-cli neighbors '<Entry ID>' --mode producers --limit 10
sagemed-cli neighbors '<Entry ID>' --depth 2
```

| mode | 作用 |
|---|---|
| dependencies | 依赖与资源要求；默认模式 |
| producers | 能提供当前 Entry 输入的上游候选 |
| consumers | 能使用当前 Entry 输出的下游候选 |
| alternatives | 任务相同的替代候选 |
| complements | 上游与下游候选的合集 |
| relations | 已有关系、来源及配套概览 |

公开参数只保留三个：

| 参数 | 作用与范围 |
|---|---|
| `--mode MODE` | 关系类型；默认 dependencies |
| `--depth N` | 依赖展开层数；1–3，默认 1，仅 dependencies 可用 |
| `--limit N` | 本次结果数量上限；1–50，默认 50 |

limit 限制本次返回的结果总数，不是每页条数。程序自动处理内部分页和分片，每条返回记录保持完整。relations 返回固定概览，不接 depth/limit。

输入输出匹配和任务相同只提供候选关系，具体接口与运行资格须在装配时核对。普通帮助、完整帮助和本页均只展示以上三个参数。

## metaharness plan/build：兼容四文件流程

以下为保留的四文件交付接口，使用已配置的 entry-service 模型进行任务拆解和评估，服务需包含 metaharness 阶段处理。它与上文单声明 SDK 流程分开，下面的“三轮”和“不执行安装”仅指 plan/build。

plan 保留已选 Entry，仅按具体缺口改写检索词并补充。部分覆盖可交付；没有新增能力或减少缺口且无新方向时提前结束，最多三轮。四个交付文件及参数保持不变。

```bash
sagemed-cli metaharness build SEARCH_ID
sagemed-cli metaharness build SEARCH_ID_1 SEARCH_ID_2
sagemed-cli metaharness plan "你的任务"
sagemed-cli metaharness plan "你的任务" --out ./my-harness
```

SEARCH_ID 是 search 返回的 `queryId`。build 读取一个或多个搜索记录，核对来源与版本，合并去重，选择满足需求的 Entry 并整理依赖关系；记录失效时提示重新搜索，不将全部命中项直接装入 Profile。

plan 拆解任务并分别搜索，在已有集合上增量补充。每个目标记录已有 Entry、剩余缺口、是否值得继续及下一步方向；已选项不会因下一轮排名变化而丢失，版本失效或明确被替代时记录原因。

有值得补充的缺口时，AI 使用同一 entry-search 逻辑改写本轮检索词，再将具体缺口和已有能力交给 add。plan 和 add 使用同一实际 query，不重复改写。部分满足可以采纳，未覆盖需求如实保留。最多三轮；第三轮仍需有真实贡献才采纳。若一轮没有增加选中能力或减少缺口，也没有未尝试的新方向，则提前交付。

新项实际安装检查通过才为 Formal。终端显示新增/复用数量、选用能力、缺口和停止原因；四文件交付仍由宿主自行安装、加载和执行任务。

两个命令只公开 `--out DIR`，用于指定输出目录；默认使用当前工作目录下的 `./metaharnesses/<自动生成的ID>/`，已有产物不静默覆盖。

每次正常调用都输出去重的 `entryIds` 集合，与 `entries` 一一对应；终端直接显示 ID。只保留有可用安装请求的 Formal ID；任务能力未覆盖的原因放在 `gaps`，不阻止 dsh-harness 装载。模型异常时可返回真实检索候选，并标明尚未评估；没有可安装匹配则返回 `[]`，不编造 ID。参数错误和已有输出目录仍会报错。

输出目录仅有四个交付文件：`profile.json` 描述 metaharness 的构成；`install.json` 保存安装请求和原始 inventory 信息；`install.prompt.md` 供宿主安装 CLI、Entry 和 metaharness；`load.prompt.md` 供宿主加载已安装的能力集合。CLI 不生成启动器、本机模型配置或固定任务执行提示词。

在任意目录启动已配置好的交互 DSH，例如 `dsh tui`，让它读取安装提示词准备环境，再读取加载提示词启用已安装的 metaharness。宿主选择安装位置、工作目录和持久登记；需要原生工具重启时按宿主机制处理，不强制设置 DSH_HOME。加载后等待用户提出不同任务，profile.task 仅为构建背景，不自动执行。

Profile 保存步骤、真实选集、固定来源及缺口。进展逐步保存；最终有可安装集合返回 0，没有集合返回 2，参数错误或已有输出目录返回 1。安装和加载的实际成功分别根据宿主真实回执验收。

`install.json` 为每个所选 Entry 保存 ID、固定来源与 commit、组件和选择器、安装目标 `target`、结构化安装请求 `request`、已知配置要求、依赖及缺口。inventory 中保留原始目录 Entry、搜索快照及来源分类。配置要求只记录环境变量名等引用，不保存密钥；没有记录的要求为 null，不推测无需 API。最终交付只保留有可用安装请求的 Formal Entry：ready 可进入安装，configure 还需配置 API 或依赖；unresolved/unsupported 和来源不匹配项不进入交付集合，原因保留在 gaps。

安装清单通过 `profileId` 和 `profileSha256` 绑定同目录的 profile.json。其他 Harness 应先核对摘要与选集，使用兼容 sagemed-cli 安装器解析 `request`，安装前核对计划的来源版本与清单一致，再执行安装；目标 Profile 由使用方指定。多个 MCP Tool 可复用同一个 Provider，Tool 选择器不能丢弃。生成 Skill 的固定 artifact 一并输出，可作为 generatedSkillArtifact 传入安装器，在其他 Harness 安装。`ready` 只描述安装路线；`localInstallation.status=not-checked`、回执为 null，安装、协议和业务验证均保持 not-assessed，实际安装后由使用方另存真实回执。生成清单不执行安装。

日常生成仅交付这四个文件，不自动启动宿主。原有内部 DSH 适配器保留供明确调用；安装和可复用加载的默认流程由宿主读取提示词完成。

原始 Profile 保留构建事实，宿主另存安装和加载记录。能力缺口保留，不表示集合覆盖后续所有任务；实际可用范围由宿主按每次新任务重新判断。

## 维护与开发

`--help-all` 展开 `catalog rebind/recover/promote`、`forge github/build/verify/ecosystem`；这些操作全部保留。`catalog` 和 `forge` 是独立维护开发入口，不归入 `metaharness edit`；默认 `--help` 仅展示四类日常功能，run/check 放在完整帮助的高级功能中。metaharness 旧命令及安装能力保留实现，文档不再展开。`read`、`execute`、`runs` 及 `legacy` 保留兼容；原 workflow-context/result/assessment 和 trajectory 也继续可用。`forge verify` 检查组件构建产物，check 检查任务结果。

catalog rebind 仅适用于本地无大型依赖/证据档案的快照：逐条证明 Entry 身份、类型、组件、固定 revision、选择器及语义摘要未变化，再验证全部接口契约和归档组合证明，更新派生绑定。它不重新提取源单位、修改产品清单或授予 QA。默认预览；明确 apply 后在原写入锁内提交，保存原始字节、目标字节与摘要，异常时恢复。发布中图读取阻塞；中断后用 recover 检查摘要并恢复。身份或语义改变、有锁定文件或存在完整证明档案时拒绝此路径，改用原完整重建流程。

## 实现索引


| 文件 | 用途 |
|---|---|
| `src/search/search-cli.ts` | 统一 Entry 检索、分页、来源筛选及固定目录全量导出 |
| `src/authoring/entry-add-draft.ts` | query 调研衔接、冻结材料、多轮草稿及确认后调用原生产 API |
| `src/cli/cli-routing.ts`、`src/dsh-med.ts` | 功能分类、统一帮助及懒加载分派 |
| `src/cli/organized-directory-cli.ts` | 简短查询命令到原目录动作的适配 |
| `src/authoring/entry-edit-cli.ts`、`src/entry/entry-edit-policy.ts` | 原补录/API 适配、展示投影与搜索排除 |
| `src/metaharness/meta-harness-cli.ts` | 精简选集、关系判断、装配及绑定校验 |
| `src/cli/installed-tool-cli.ts` | 原已安装工具运行器的薄适配 |
| `src/catalog/catalog-maintenance.ts` | 同源派生绑定维护及恢复 |
| `tests/*cli-organization*`、`tests/entry-edit*`、`tests/meta-harness*`、`tests/installed-tool-cli*`、`tests/catalog-maintenance*` | 新入口和失败边界验证 |

## 高级功能

以下命令保留原功能，在完整帮助中展示。

### run：高级执行与运行记录

执行完整任务沿用原工作流参数，可通过 `--harness` 固定此前的选集：

```bash
sagemed-cli run --contract task-contract.json --harness harness-installed.json \
  --install --execute --dsh-profile research --dsh-home /absolute/empty-home \
  --artifact-root /absolute/new-run --evidence-report /absolute/new-run/report.json \
  --evidence-manifest /absolute/new-run/manifest.json --out workflow.json --json
```

执行前复核目录、编辑策略、任务合同和固定来源；使用保存的候选集合，保留原工作流资格及安装核验。已装配 home 必须与记录一致，并经过原 Profile 配置核对；该核对不保证 Profile 仅暴露所选工具。未使用 `--harness` 时，run 保持原 workflow 的规划与执行方式。原 execute 调用继续兼容。

单工具调用复用原 08 安装清单、文件摘要检查及执行适配器：

```bash
sagemed-cli run tool --installed-manifest installed-inventory.json \
  --entry '<清单中的 Entry ID>' --args tool-args.json --workdir /absolute/new-tool-run \
  --runtime-root /absolute/agent-layer
```

可选 `--harness` 将产品 Entry ID 与同来源、同 revision、同工具名的唯一安装实例关联。`--runtime-root` 必填，指定已构建的原 agent-layer，MCP 依赖位置用 `--dsh-node-modules` 指定，环境变量仅通过 `--pass-env NAME,NAME` 显式转发。该路径沿用原 CLI、Skill、stdio MCP 支持边界；Plugin/远程工具的宿主绑定继续由原运行器处理。Skill 读取会返回 guidance，不当作独立业务执行通过。

每次单工具调用保存实际结果或失败记录，并关闭本次连接；文件被替换、卸载或摘要不符时拒绝执行。`taskVerification: not-assessed` 表示还需任务检查。

运行记录入口：

```bash
sagemed-cli run context state.json --json
sagemed-cli run result state.json --json
sagemed-cli run assessment state.json --template
sagemed-cli run trajectory analyze --trace workflow.json --out /absolute/new-analysis --json
```

### check：高级检查

```bash
sagemed-cli check --contract task-contract.json --report report.json \
  --manifest manifest.json --artifact-root /absolute/run --json
```

check 复用原检查核心；scope evidence 使用原证据检查器。程序检查、执行成功、外部评价和交付状态各自记录。

复查用户增量 Entry 使用既有 `check` 的 `entry` 范围，不新增命令：

```bash
# 可选：测试检查代码，不更新准入
sagemed-cli check --scope entry --id ENTRY_ID --checks independent.mjs --diagnostic
# 正式准入仍须重新执行
sagemed-cli check --scope entry --id ENTRY_ID --checks independent.mjs
sagemed-cli check --scope entry --id ENTRY_ID
```

`--id` 可重复，逐项复用原安装器。生成 Plugin、Skill 和本地 MCP 的独立模块导出 `runtimeCheck(ctx, assert, {entryId, role})` 与 `integrationCheck(ctx, assert, {entryId, role, runTask})`，分别验证真实行为和完整 Agent 回合中的组件作用。模块按版本冻结，省略 `--checks` 会复用各项已绑定规则。通过更新 Formal，失败保留 Candidate 与历史报告。批量结果的 `checks` 保留已完成项，`interrupted/retryEntryIds` 标明中断项，后续只重试这些 ID。退出码 0 为全部通过，2 为至少一项未通过或中断，1 为输入或批次前置错误。完整流程见[从零指南 8.4](../docs/metaharness-reference.zh.md#84标准化检查与复查)。

### inspect：详情、材料与证据

inspect 是日常功能的最后一项，独立查看单个 Entry、配置、材料和证据。不带参数运行 `sagemed-cli inspect`，先查看所有 section 及用途；带 Entry ID 默认查看 overview，添加 `--section SECTION` 选择内容。

| 命令或模式 | 位置参数 | 专用参数 |
|---|---|---|
| `inspect` | 一个 Entry ID | `--section overview/capabilities/interfaces/interface-sources/materials/configuration` |
| `inspect --material MATERIAL_ID` | 一个 Entry ID | `--start N`、`--length N` |
| `inspect --section edits` | 可选一个 Entry ID | 可选 `--json` |
| `inspect --api` | 可选一个配置 NAME | 可选 `--json` |
| `inspect --evidence` | 一个证据 ID，或两个 Entry/能力 ID | 可选 `--json` |

普通详情和材料读取可用 `--query TASK` / `--task-spec FILE`（二选一）、`--limit N`、`--max-bytes N`、`--next JSON` 和 `--json`。limit 为 1–100，默认 10；max-bytes 为 2048–32768，默认 8192。自带材料使用成对的 `--material-manifest FILE` 与 `--material-root DIR`；这些路径参数只属于 inspect。

默认 overview；section 与 material 互斥，start/length 只用于材料窗口。先列 materials，再读取返回的材料 ID。edits、api、evidence 不接受普通详情的分页和材料参数。API 状态只显示密钥引用。

```bash
sagemed-cli inspect '<Entry ID>'
sagemed-cli inspect '<Entry ID>' --section materials
sagemed-cli inspect '<Entry ID>' --material '<材料 ID>' --start 0 --length 4000
sagemed-cli inspect --api
sagemed-cli inspect --evidence '<证据 ID>'
```

## 组件评估

统一入口为 `sagemed-cli evaluate`：`init DIRECTORY` 创建配置，`check --config FILE` 检查，`run --config FILE` 执行，`package --config FILE` 打包，`convert-paper` 转换论文组件清单。模型调用须显式 `--live`，源码下载须独立 `--fetch-sources`。可选引擎使用 `--kit DIR` 或 `SAGEMED_EVALUATION_KIT`，Python 使用 `--python FILE` 或 `SAGEMED_EVALUATION_PYTHON`。完整运行目前要求 Linux x86_64/Python 3.12。详见 [组件评估指南](../docs/ecosystem-qc.zh.md)。

<!-- LOCKED: false -->

# Paper2Component 生成流程

[01　目标分流、验收与修复](./01-target-routing.md) · [03　Schema、安全审查与图谱](./03-schema-prompts.md) · [04　四个终点与恢复方法](./04-termination-points.md)

[图表索引](./diagrams/README.md) · [五步结构化提示词](./prompts/README.md) · [四个终点的原因分析](./termination-analysis/README.md) · [提案示例](./contracts/example.proposal.json)

[批量生成、审阅与断点恢复](#批量生成审阅与断点恢复) · [运行命令与清单格式](../../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证)

[100 篇流程实测与 8 篇复测](../runs/d01-trajectory-20261215T1312Z/README.md) · [按功能 ID 查每一步的传递记录](../runs/d01-trajectory-20261215T1312Z/need-flow.csv)

原 02 的验收、修复和回归方案已并入 01。发布与审查统一见 03。保留原编号，便于从历史记录和图中跳转。

<details>
<summary>D01 历次测试记录</summary>

[D01 首批 10 篇验收](../runs/d01-20261214T1300Z/README.md) · [D01 20 篇类型分工测试](../runs/d01-20261214T1351Z/README.md) · [D01 20 篇完整验收](../runs/d01-formal-20261214T1435Z/README.md) · [D01 100 篇合成任务与限流重试](../runs/d01-100-20261214T1534Z/README.md) · [同批 100 篇直接提取论文功能](../runs/d01-real-20261214T1610Z/README.md) · [重新生成 100 篇与 20 篇对照复测](../runs/d01-rerun-20261215T0324Z/README.md)

</details>

**前四步生成草稿，第五步审阅并验收。** 草稿保留每项需求的来源、生成结果和缺口。具体命令和当前行为见[命令与验收说明](../README.md)。

**同一项功能沿五步传递。** 第一步提取并归组，第二步拿归组后的 `needs` 查目录。第三步按功能 ID 选择组件，第四步按目标 ID 生成，第五步按入口 ID 验收，再回到功能清单核对缺口。[逐字段查看五步衔接](./prompts/README.md#五步如何传递数据)

**推荐主路径是 `create draft --type auto --from FILE`，直接从论文提取全量可执行组件。** 想限制范围时加一句具体需求，例如 `create draft "只评估已有运行记录" --type auto --from FILE`。同一份草稿可复用 CLI、MCP、Skill 或插件，并补建 CLI、Skill 和有机制证据的插件（未传 `--type` 时为向下兼容保留的纯四角色机制提取通道，不走五步复合路由）。[命令示例](../../../docs/cli.zh.md#一份材料生成多种组件)

| 步骤 | 审阅哪里 | 主要实现 |
|---|---|---|
| ① 功能清单 | `routingPlan.needs`，每项的输入、操作、结果、完成条件与原文。取材范围见 `materialWindows`，引文位置见 `evidenceSpans` | [功能提取与规划](../../../cli/commands/create/paper2plugin/plan.ts) |
| ② 复用 | `routingPlan.candidates`，候选对应的功能、版本与入口 | [冻结材料和目录检索](../../../cli/commands/create/paper2plugin/route-sources.ts) |
| ③ 类型和依赖 | `routingPlan.typeAssessments` 看每个功能的四类判断与分工，`items` 看最终选择和依赖 | [提案校验](../../../cli/commands/create/paper2plugin/routing.ts) |
| ④ 生成和预检 | `generation` 和 `outcomes`，其中 `skillReview` 记录模型推演 | [逐项生成](../../../cli/commands/create/entry-add-auto.ts) |
| ⑤ 审阅和验收 | `review.digest`、可选的 `taskCheck`、`admissions`、`jointCheck`、`components[].status`、`componentCounts` 和 `endpoint` | [逐项登记](../../../cli/commands/create/entry-auto-admission.ts) · [判定组件状态](../../../cli/commands/create/component-status.ts) |

`--offline` 关闭联网查材料。传入本地文件并要求模型分析时，仍会调用已配置的模型。

![Paper2Component 五步流程、纠错回路和四个终点](./diagrams/01-overview/paper2component-flow.png)

[查看高清图](./diagrams/01-overview/paper2component-flow.svg) · [编辑 Mermaid 图源](./diagrams/01-overview/paper2component-flow.mmd) · [查看 19 份提示词的调用全景](#提示词调用全景)

**黄色只标出本轮的四个终点。** 先处理所有能继续的目标，再按整稿结果汇总。一项未交付时保留具体原因，其他独立项继续。

| [终点](./04-termination-points.md) | 何时结束本轮 | 下一步 |
|---|---|---|
| [E01　未产出组件](./04-termination-points.md#e01) | 没有新制品和复用入口 | 无计划先查材料和规划，有计划查跳过与生成缺口。跳过安装 |
| [E02　全部候选](./04-termination-points.md#e02) | 有组件，检查、登记或验收停下，零通过 | 处理失败的脚本、环境或实现 |
| [E03　部分交付](./04-termination-points.md#e03) | 已有 formal，整稿仍有缺口 | 保留通过项，只补缺口与受影响的依赖 |
| [E04　完整交付](./04-termination-points.md#e04) | `ready=true` | 交付可用组件和验收范围 |

CLI 返回 `endpoint`，等待审阅或首次验收时为 `null`。论文不新增状态，组件状态与目录一致，只有 `candidate` 和 `formal`。

**虚线表示反馈回路。** 提取和评估按出错的范围纠正，草稿可整稿或定向修订，验收按失败原因重试。

| 哪一步 | 什么时候返回 | 什么时候停止 |
|---|---|---|
| ① 提取与分组 | 批次引文出错时只重试该批，分组漏项时修正分组 | 无可定位方法，或校验最终失败 |
| ② 复用与 ③ 类型和依赖 | 仅补交未通过的评估行。提案校验出错时修正相关目标与引用 | 整稿无效且无法隔离冲突。无选项的功能直接记入待补清单 |
| ④ 生成与预检 | 错误可以修正，带着错误重新生成该项，再预检 | 通过、允许带警告交付、次数用完或缺少必需条件 |
| ⑤ 草稿审阅 | 需要补证或修订，回到受影响的步骤，生成子稿再审阅 | 审阅通过，或仍缺材料而暂停 |
| 审阅后验收 | 临时故障按原版本重试。Skill 修订子稿，插件按独立检查修复。只重验受影响项 | 通过、不可修复、没有有效提案或次数用完 |

**第一步的哪些内容进入第二步？** 1-02 提取功能和引文编号。1-03 返回分组，例如 `[["check-fields","read-rows"]]`。CLI 依照分组还原一项完整功能，再组装 2-01 的输入。

| 第一步保留的内容 | 第二步怎样用 |
|---|---|
| 组首 `id` 与组内操作 | 每组评估一次。组首成为 `functionId`，读取表格是检查字段的内部操作 |
| `operation`、`input`、`output`、`constraints` | CLI 用这四项检索正式目录，附上候选和已核实的仓库入口 |
| `success`、约束和引文 | 模型核对候选能否满足原文要求。通过部分步骤的工具只能作为辅助入口 |

[展开查看 2-01 实际收到的字段](./prompts/README.md#跟踪同一个功能) · [图 2　从功能清单到复用判断](#reuse-flow)

## 批量生成、审阅与断点恢复

[![批量生成、审阅与验收，黄色为四个终点](./diagrams/04-batch/paper-batch.png)](./diagrams/04-batch/paper-batch.svg)

[可编辑图源](./diagrams/04-batch/paper-batch.mmd) · [批量命令](../../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证) · [安装与验收回归](../../install/README.md)

1. **生成。** `generate` 对清单中的每份 PDF 执行 `create draft --from PDF --type auto`。沿用下面五步的功能 ID、选型和依赖。重复编号会在启动前报错，单份 PDF 校验失败时其他论文继续。
2. **准备检查。** 新建插件与 Skill 逐项生成检查脚本。无工具绑定的 Skill 还要从原文和 4-01 的正常、边界输入制定断言，交给 DSH 实跑，在本地核对答案。检查失败的组件保留为 `candidate`，其他独立目标继续。
3. **审阅。** 从 `summary.json` 的 `reviewQueue` 逐项核对最终草稿、脚本和用例，把同意验收的记录放入 `approved.json`。等待首次验收时 `endpoint=null`。修订导致摘要变化时需要重新审阅。
4. **验收。** `validate` 串行写入库存，按需执行联合验收。开启修复后每项目标最多重验 10 轮。最终沿用 E01–E04，论文只作来源。查看 `coverage.formalPrimary` 可知有多少功能的主项通过，辅助工具通过只计入组件数。

**中断与限流**　同一目录重跑原命令会跳过已完成项。用 `--retry-failed yes` 恢复当前阶段可重试的记录。生成阶段默认并发 3，最多 4。遇到 429 时整批共享退避与降并发。`--token-budget N` 按已报告用量暂停新请求，在途请求可能超出额度。提高预算后可续跑。

下方 D01 数字来自历史草稿和验收回放。新增的批量用例检查只计入实际执行过该检查的批次。

## D01 主测的 100 篇分别停在哪里

[四个终点的判定和恢复方法](./04-termination-points.md) · [安装与验收测试](../../install/README.md) · [历史报告中的原因明细](./04-termination-points.md#p01)

[![D01 实测，100 篇论文的四个黄色终点](../runs/d01-trajectory-20261215T1312Z/d01-endpoints.png)](../runs/d01-trajectory-20261215T1312Z/d01-endpoints.svg)

**本轮实测记录按四个终点回放（13:12 UTC 批次）。** 46 篇未产出组件（3 篇规划未完成，43 篇有计划但无组件），2 篇全部候选，51 篇部分交付，1 篇完整交付。97 篇保存了计划，归组后的 658 项功能里有 470 项经评估没有可用入口。只在四栏完整且都为空时省去组合提案，继续处理其他功能。

[主测、回放和复测口径](../runs/d01-trajectory-20261215T1312Z/README.md) · [逐篇明细](../runs/d01-trajectory-20261215T1312Z/paper-flow.csv) · [逐功能明细](../runs/d01-trajectory-20261215T1312Z/need-flow.csv) · [图源](../runs/d01-trajectory-20261215T1312Z/d01-endpoints.mmd)

<details>
<summary>上一轮历史草稿回放（09:44 UTC 批次）</summary>

[![100 篇论文从功能提取到整稿验收的流向，黄框标明每篇在本轮的终点](./diagrams/04-batch/d01-0944-endpoints.png)](./diagrams/04-batch/d01-0944-endpoints.svg)

**历史草稿回放结果**　66 篇未产出组件（10 篇规划未完成，56 篇有计划但无组件），2 篇全部候选，31 篇部分交付，1 篇完整交付。其中 26 篇已有组件全通过，仍有功能缺口。这里按新规则读取主测草稿，未重跑模型。

[核对统计和补跑结果](../runs/d01-prompts-20261215T0944Z/README.md#100-篇分别停在哪里) · [逐篇明细](../runs/d01-prompts-20261215T0944Z/paper-flow.csv) · [Mermaid 图源](./diagrams/04-batch/d01-0944-endpoints.mmd)

</details>

## 提示词调用全景

[当前提取、分组、四类评估和组合提案规则](../../../cli/commands/create/paper2plugin/planning-prompts.ts) · [规划请求拼装和校验反馈](../../../cli/commands/create/paper2plugin/plan.ts) · [D01 本轮实测](../runs/d01-trajectory-20261215T1312Z/README.md)

[① 提取功能](./prompts/step1-extract-functions/README.md) · [② 检索与复用](./prompts/step2-search-and-reuse/README.md) · [③ 类型与依赖](./prompts/step3-types-and-dependencies/README.md) · [④ 生成与预检](./prompts/step4-generate-and-precheck/README.md) · [⑤ 审阅与验收](./prompts/step5-review-and-admission/README.md)

**[五步结构化提示词](./prompts/README.md) 的 19 份文档是各环节提示词正文的来源。** 每份只保留当前版本。标有 `<!-- prompt -->` 或带分支名的 `text` 代码块按需加入请求。标题、说明、讨论编号和测试数字不会发给模型。CLI 另行拼接[通用执行条件](../../../cli/commands/create/paper2plugin/paper-scope.ts)、[原文复核规则](../../../cli/commands/create/paper2plugin/plan-review.ts)、角色接口、输入数据和实际校验错误。

修改后从仓库根目录执行 `node cli/scripts/sync-paper-prompts.mjs` 即可更新源码运行的提示词，附加 `--check` 可只检查是否同步。构建时[同步脚本](../../../cli/scripts/sync-paper-prompts.mjs)会自动生成 [prompt-text.ts](../../../cli/commands/create/paper2plugin/prompt-text.ts)。安装后的 CLI 使用构建时的副本，无需访问测试目录。

在浏览器中单独打开[可点击的 SVG 全景图](./diagrams/01-overview/prompt-panorama.svg)，点击编号节点即可查看对应的提示词文档。例如 `4-01` 对应[步骤 4 的第一份提示词](./prompts/step4-generate-and-precheck/01-route-skill-preflight-and-probes.prompt.md)。`2-01` 和 `3-01` 在每批功能内共用[同一次模型请求](../../../cli/commands/create/paper2plugin/plan.ts)。`5-01` 是 CLI 随草稿返回的宿主审阅指引。运行时的提示词由 CLI 源码拼装。

图中的两个 `5-03` 框使用[同一文档](./prompts/step5-review-and-admission/03-skill-live-synthetic-task.prompt.md)里的两段提示词。第一段调用根据论文制定断言，第二段调用加载 Skill 做实测。已有固定用例时直接实测。

**沿实线看每一步把什么交给下一个框。** 例如，CLI 按归组后的 `needs` 检索，把需求、引文和目录候选交给 2-01，再由同一请求中的 3-01 返回四类评估。阶段底色只用于分区。灰色虚线框标出其他入口。

**从 CLI 入口跟到验收。** 点击“按静态导入收集同一提交的 Python 模块”查看[多文件接入流程](./diagrams/03-components/python-repository.svg)。缺运行资源时，补齐后重验原制品。缺仓库源码时，重新读取源码并审阅新草稿。点击 `create build` 框查看[共用安装验收的测试记录](../../install/README.md#python-仓库与图谱验收)。

**图谱快照随构建结果返回。** 点击[图谱快照](./03-schema-prompts.md#graph-snapshot)框查看字段说明。`ready` 表示本轮是否完整交付，`graph.readyForReview` 表示快照是否可送审。快照生成失败时另记 `graphError`，保留原验收结果。

**沿虚线看反馈回到哪里。** 橙色表示程序自动反馈，紫色表示重新提交或修订，灰蓝色表示补齐条件后重验。整稿修订回到 1-02，定向修订回到 3-02。单项暂停时保留原因，汇总后再判断本轮结果。在独立 SVG 中点击黄色的 E01–E04，可直接打开对应终点的分析页。

[![Paper2Component 提示词调用与反馈循环。整稿修订回到 1-02，定向修订回到 3-02，Skill 和插件分别按原用例或独立检查重验](./diagrams/01-overview/prompt-panorama.png)](./diagrams/01-overview/prompt-panorama.svg)

[高清 PNG](./diagrams/01-overview/prompt-panorama.png) · [Mermaid 图源](./diagrams/01-overview/prompt-panorama.mmd) · [按图定位 E01–E04](./termination-analysis/README.md) · [本轮逐功能记录](../runs/d01-trajectory-20261215T1312Z/need-flow.csv) · [上一轮目标明细](../runs/d01-prompts-20261215T0944Z/current-targets.csv)

| 反馈来自哪里 | 回到哪一步 | 带回什么 |
|---|---|---|
| 提取、分组或规划校验失败 | [原提示词](../../../cli/commands/create/paper2plugin/plan.ts) | 字段、引文、引用或依赖错误。每个结构化请求含首次最多尝试 5 次，返回具体字段和可用编号 |
| Skill 静态复核或插件预检失败 | `4-03 → 4-02`，插件回到 `4-05` | 有原文依据的缺陷，或插件接口和自测错误 |
| 审阅后提交 `create revise --feedback` | 整稿回到 `1-02`，加 `--target ID` 回到 `3-02` | 整稿按新要求重新提取。定向修订沿用原功能和类型评估，只重做该项与受影响的下游，子稿重新审阅 |
| [Skill 实测](../../../cli/commands/create/paper2plugin/skill-recheck.ts)结果不符 | `5-03 → 5-04 → 3-02 → 4-01 至 4-03 → 5-03` | 复核模型收到失败字段路径，测试输入和预期值留在本地。按原文修订后用原用例重验 |
| [插件验收](../../../cli/commands/create/paper2plugin/repair.ts)失败 | 验收 → `5-05` → 原检查重验 | 失败阶段、报错和修复历史。无效提案在本轮带回拒绝原因。独立检查有争议时交给 `5-06` 裁决 |

**缺少必需执行入口时，该目标不会自动进入十轮修复。** 在 `4-01`，引文无效会触发重试。若缺口通过引文校验，CLI 会保留未交付原因并继续处理其他目标。补齐条件后可提交修订。

启用 `--repair` 后，每项最多实际重验 10 轮，同一轮 6 份提案均无效即停。首次检查、被拒的提案和限流退避均不占重验次数。

## 所有组件共用的验收路线

[图 5　四类组件共用的审阅、验收和修复流程](#review-flow)

**核对任务和版本 → 登记或定位原条目 → 隔离安装 → 启动或加载 → 按类型补充检查 → 需要时联合验收 → Formal。** 哪一项失败，就保留失败原因、修复该项并按原条件重验。复用项保留原身份。在线构建重新验证可用性。离线复用只核对目录，记录为 `source: catalog`，不能当作实装记录。

| 类型 | 额外验证 | 允许的修复 |
|---|---|---|
| CLI | 固定版本、命令入口、安装回执和启动 | 临时下载或启动故障可重试。入口或版本错误须修订后重新确认 |
| MCP | 复用时核对协议握手和工具清单 | 临时故障可重试。缺配置先补配置，不生成凭据 |
| Skill | DSH 加载正文，按需实跑固定合成任务 | 对未通过的任务修订流程，保留原用例重验。内容变化须审阅新摘要 |
| DSH Plugin | 自测、宿主接口、真实回合与反例 | 根据失败证据修复实现，沿用独立检查重验 |

**独立检查按目标处理。** `create checks` 对无效插件脚本最多尝试 3 次。仍不通过就列入 `checkFailures`，继续其他目标。`buildArgs` 只包含已通过脚本校验的文件。审阅后按 `retryArgs` 单独重做失败项。检查脚本生成不会改变组件状态。

启用 `--repair` 后，每次命令中每个目标首次验收以外最多重验 10 轮。需要改写实现时每轮最多提出 6 份方案，无有效方案即停。缺配置、版本漂移、未确认的内容不靠重复安装解决。修复日志单独记录重验次数和停止原因。跨命令恢复需显式传剩余额度。

**限流单独计数。** DSH 运行 Skill 合成任务遇到 `RATE_LIMIT` 时，只有尚未回答、没有调用工具或只成功加载过 Skill，才在原超时内退避重试。最多 5 次，等待上限从 12 秒逐步增加至 120 秒，加入随机间隔。每次实测的 `attempts` 包括首次请求。同一版本因限流重新请求不占 10 轮重验额度。中断后仅在 `repair.retryable=true` 时自动续跑，沿用原草稿、冻结用例和剩余额度。

[共用计数和临时故障处理](../../../cli/commands/create/paper2plugin/admission-loop.ts) · [Skill 修订](../../../cli/commands/create/paper2plugin/skill-recheck.ts) · [插件修复](../../../cli/commands/create/paper2plugin/repair.ts)

## 1. 收集材料，分析论文，提取功能

**先确定要完成的功能。** 把可以单独判断是否完成的工作列为一项。多个功能可以共用一个组件，一个功能也可以由多个组件配合完成。

![收集论文和配套代码，按方法步骤整理有依据的功能和待确认问题](./diagrams/02-steps/step-1-functions.png)

图 1　从论文中提取功能 · [Mermaid 图源](./diagrams/02-steps/step-1-functions.mmd)

<details>
<summary>查看 1.1–1.2　现有材料入口和问题</summary>

### 1.1 目前怎样收集材料

[材料入口](../../../cli/commands/create/create-cli.ts#L81)最多接受 6 份显式来源。不同来源保存的内容和计算哈希的对象有所区别。

| 来源 | 读取方式 | 审阅时需要注意 |
|---|---|---|
| [本地文件](../../../cli/commands/create/paper2plugin/index.ts#L20) | 提取 PDF、XML、文本或压缩文件中的正文，对原始文件字节计算 SHA-256 | 模型看到的是提取后的正文。还原参数时要检查表格、换行或附录是否丢失 |
| 论文标识符或检索 | [`--search-papers`](../../../cli/commands/create/create-cli.ts#L123)逐篇尝试开放全文，首篇读取成功后停止。[DOI 和 arXiv](../../../cli/commands/create/paper2plugin/literature.ts#L31)在全文不可用时可能只取得题录或摘要 | 能读到标题和摘要，仍可能缺少方法步骤、默认值和例外条件 |
| [GitHub 仓库](../../../cli/commands/create/paper2plugin/literature.ts) | 固定完整提交和子目录，读取清单、README、声明的命令入口与有限示例 | 草稿保存已读内容、文件摘要和读取结果。后续生成与修订沿用冻结副本 |

显式远程材料读取失败时，返回 `blockedReason` 和空组件列表。还没有草稿 ID 时查看 `unavailable`，补充来源后重新执行 `create draft`。

### 1.2 当前问题

- **版本固定。** 如果初次无法确认完整提交，CLI 会说明缺口。需要跟随新版本时要重新收集材料。
- **来源可能无关。** 纯需求联网时分别取开放论文和[按星数排序的首个仓库](../../../cli/commands/create/paper2plugin/literature.ts#L318)。两者是否配套仍需核对。
- **采集有界。** 区分缺失、读取失败、超过大小限制和已读文件。入口文件和示例仅供核对，不执行仓库代码。

</details>

### 1.3 功能清单写什么

每项写清 **输入、操作、预期结果、完成条件和出处**。用户指定的版本、类型或调用方式也要保留，后面检索和预检时都按这些要求核对。

### 1.4 建议改法

1. **确定范围。** 只给论文时，找出作者提出的方法在新输入上能做什么。用户明确指定一项任务时，只提取完成这项任务所需的步骤。
2. **固定材料。** 记录来源和版本，核对论文与代码的关联。后续分析和修订使用同一份材料，来源更新时另存版本。
3. **提取功能。** 按用户要独立验收的结果列清单。一个结果中的计算步骤、解释、分支和异常写在一起。若要求一套流程，流程里的动作写进操作栏。再用配套代码核对。能确定的交给第 2 步，缺少依据的写清要补什么。

**怎样判断需求提对了**　假设论文的方法是接收新任务，调用工具执行，最后从运行记录计算指标。默认需求要包括执行和评分。若工具无法绑定，记录缺少的接口，不能假设使用者已经给出了运行记录。只有用户明确要求“给定运行记录，计算指标”时，才从记录开始。读论文、查组件目录和写缺口报告由 CLI 完成，不应变成用户要安装的组件。合成用例可以在验收阶段检查边界，不能替代论文需求。

**长材料怎样分批**

| 哪一步 | 并行处理什么 | 怎样合并 |
|---|---|---|
| 1-02 | 对已选原文片段编号。按序列化后约 48,000 个 UTF-16 代码单元分批，均衡分配连续片段。每侧带上相邻两段作为上下文。 | 按原文顺序收集，检查所有编号属于本批。相同内容和证据只保留一份。同名且内容不同的功能保留两份并分配不同 ID。 |
| 1-03 | 汇总所有候选后统一分组。 | 只返回 ID 分组。逐项检查遗漏和重复，操作、验收条件与证据由程序合并。 |
| 2-01 和 3-01 | 每批最多 4 项，复用和新建放在同一次请求中评估。各批使用相同的冻结材料和可用入口。 | 本次请求中已校验通过的行按 ID 保留。缺漏、重复或内容错误时只补对应行，最后按功能顺序拼回并完整校验。 |
| 3-02 | 统一决定主项、支持项、共享入口和依赖关系。 | 仅规划有选项的功能，`skipOnly` 由 CLI 记入 `pending`。核对覆盖、引用和依赖环。 |

[分批与合并代码](../../../cli/commands/create/paper2plugin/planning-batches.ts)使用模型网关已有的进程内并发上限 `DSH_MED_MODEL_CONCURRENCY`，默认 4，设置为 1 时按批串行。分批只影响单次处理量，保留原有材料选择范围和模型上下文配置。原文提取只重试出错的批次。类型评估收到未知 ID 或非法外层结构时重试当前请求。某一批一直失败时保留错误，禁止将其当成没有功能。所有批次都没有结果时，记录材料不足。

[D01 长文复测](../runs/d01-prompts-20261215T0944Z/README.md#长文并行复测)中，30 篇长文都实际并行提取，共 62 批。单次提取输出的第 95 百分位从 3,027 降到 2,370 个 token，提取校验重试从 6 次降到 1 次。提取、分组和类型评估的总输入增加约 68%，主要来自评估时重复提供的材料和候选。

**怎样核对出处**　无论只给论文还是用户显式指定任务范围，程序统一先给原文片段编号（`<passages>`）。要求每项按相关性列 1 到 4 个不同的段落编号（`passageIds`）。若模型多列，先检查整份列表，再取前 4 个。即使只有第 5 个编号重复或越界，也要打回。程序逐段回查原文，首段存入 `evidence`，补充段落存入 `supplementaryEvidence`，位置见 `evidenceSpans`。这可以减少转抄错误，原始文本的跨栏错序仍需核对。生成时可以复用该功能已核对的引文，不能借用其他功能的编号补齐证据。看 [范围与原文片段](../../../cli/commands/create/paper2plugin/paper-scope.ts)。

**多项功能怎样合并**　初稿有多项时，再对照用户原话分一次组。只看要求交付的结果，暂时拿掉论文和目录的干扰。属于同一份输出或同一次宿主干预的步骤放在一起，可以分别使用和验收的结果分开。模型只返回原功能 ID 的分组。程序要求每个 ID 恰好出现一次。每组首项是最终交付目标，其他步骤按执行顺序排列。合并时先做上游步骤，再交付最终结果。与上游产物完全相同的中间输入不再要求用户提供，其他输入、条件和证据保留，可从 `needs[].parts` 回看。

**提取与分组失败时怎样重试**　功能提取和多项分组各自最多请求 5 次（首次请求加最多 4 次纠错重试）。格式、字段长度、段落编号越界或分组 ID 遗漏时，把具体诊断附在提示词末尾打回修正；材料确无可执行方法而返回空 `needs` 时直接记录缺口结束，不触发重试。

**命令怎样核对**　清单里声明过的命令还要读到对应的入口源码，才可参与自动分流。按命令轮流读取最多 8 个入口路径，每个文件最多 128,000 字节，合计最多保留 192,000 字节。另取最多 4 个示例，每个最多 24,000 字节。未能核对源码时保留读取记录，不把它列为可生成的命令。

**长文怎样取材**　`--type auto` 按部署窗口预留输出和提示词空间，再按来源数分配取材量。每份上限为 131,072 个 UTF-16 代码单元。超过时保留开头、分布在全文的片段、结尾，以及与任务和方法相关的段落。可从 `routingPlan.materialWindows[].ranges` 复查实际选段。模型上下文和最大输出用 token 计量，取材上限用字符计量，两者不能直接换算。

**引文怎样核对**　先逐字查找。论文排版造成的空白、括号内侧空格与常见英文连字允许在比对时折合。保留大小写、数学符号、数字和连字符。最终把冻结正文中 `[start, end)` 的连续原文写入 `routingPlan.evidenceSpans`，位置按 UTF-16 计。目录和仓库引用仍须逐字匹配。

只有需求时，先按已知要求列出功能，查本地目录。仍有缺口时，联网模式可继续查材料，离线模式列出缺项。

<details>
<summary>材料如何固定</summary>

保存原始文件及内容哈希。仓库记录完整的 40 位提交 SHA、子目录、相关文件及哈希；对打包清单指向的命令入口定义文件与示例文件（如 `console_scripts` 目标模块、`bin` 脚本和 `examples/`）做有界只读抓取（限制文件数与总字节上限，一并计入快照哈希），避免后续核对参数时只有根目录简介而无据可查。没有关联证据的来源单独列为参考。扫描时只读，不安装依赖，不执行上游代码。

</details>

## 2. 检索已有组件，判断复用或新建

**按功能判断能否复用。** 检索负责找候选，能否复用取决于候选能否满足第 1 步写下的完成条件。

<a id="reuse-flow"></a>

![归组后的功能与原文、候选和仓库入口如何交给 2-01 与 3-01 判断复用或新建](./diagrams/02-steps/step-2-reuse.png)

图 2　从第 1 步的功能清单到复用判断 · [Mermaid 图源](./diagrams/02-steps/step-2-reuse.mmd)

<details>
<summary>查看 2.1　当前各入口的检索逻辑、限制和本地复现</summary>

### 2.1 当前做法与问题

目前各入口决定复用的时机和依据不同。[读取材料](../../../cli/commands/create/create-cli.ts#L105)后，有些入口会直接匹配仓库，有些会直接进入生成。

| 入口 | 当前如何处理 | 可能出现的问题 |
|---|---|---|
| 只给需求，开启 `--offline` | 在正式目录中找唯一覆盖项。无匹配则受阻并提示补材料 | 仅有相似名称或排名靠前不足以判定覆盖 |
| 只给需求，允许联网 | 使用同一覆盖判断。唯一命中就返回复用方案，其他情况才继续公开检索 | 复杂需求仍需拆分核对 |
| 材料 + `--type auto` | 每项功能检索候选，按 Entry ID 合并并保留匹配关系，核对复用版本与工具映射 | 需审阅候选是否真正满足功能，目录记录无法证明本机已装好依赖 |
| 材料 + `--type cli` | 先从固定版本提取命令，再按仓库、版本、类型和命令核对正式 CLI | 多个仓库或多个命令无法区分时提示选择，禁止用 MCP 替代 |
| 材料 + [`--type skill`](../../../cli/commands/create/entry-add-paper.ts#L168)，或默认[分析四个角色](../../../cli/commands/create/entry-add-paper.ts#L222) | 分别进入 Skill 生成或机制分析，未统一检查已有组件能否完成任务 | 已有流程或机制可能重复生成 |
| 材料 + [单个 Plugin 角色](../../../cli/commands/create/entry-add-paper.ts#L231) | 模型根据同角色候选的 ID、名称、描述和类型选择复用或生成。`--new-plugin` 和首次显式导入模块与测试时跳过该选择 | 角色相同的 Plugin 可能读取不同状态，触发不同动作 |

**候选从哪里来？** [目录检索](../../../cli/commands/create/entry-add-existing.ts#L12)读取当前原生和用户目录快照，只考虑正式、可搜索、非计划中的条目。有注册表时，[搜索](../../../cli/commands/search/search-cli.ts#L319)先匹配能力，再沿图谱关系扩展候选。没有注册表时按精确 ID 或文本相关性查找。CLI 按仓库地址查找走单独的分支。

**如何消歧？** [本地复用判断](../../../cli/commands/create/entry-add-existing.ts)检查完整的可搜索正式目录。生成模型看到的候选另有限额。仓库中同时有导入和导出命令时，只有明确选择导出命令并匹配版本才能复用该 CLI。

当前自动复用返回 `existing` 时，[复用方案](../../../cli/commands/create/entry-compose.ts#L8)会记录成员 ID 和版本信息，即使只选中一个成员也会生成组合 Skill 草稿。各成员之间的输入输出仍需显式映射，工具尚未执行。

</details>

### 2.2 怎么找候选

对清单里的每项功能分别检索。优先查用户指定的 ID 或入口，再用功能描述、输入输出、仓库和图谱关系补充候选。同一目录快照内，只合并相同 Entry ID 的重复命中，保留它对应的每项功能。这里只整理候选，不删除目录条目或建立别名。

### 2.3 怎么比较候选

所有类型都核对三件事。

- **条件符合吗？** 满足用户指定的类型、版本、调用方式和其他限制。
- **结果符合吗？** 能处理要求的输入，按要求完成操作，给出可以核对的结果。
- **前后能衔接吗？** 上一步产生的数据或状态能直接供下一步使用。需要额外转换时，把转换也列为一项功能。

名称、仓库和排名只帮助查找候选。候选列表被截断时，缩小范围再查。缺少本地配置或凭据时，单独记录运行限制，避免重复生成已有功能。

### 2.4 建议改法

**每项功能只问两个问题。** 现有组件单独或组合起来能完成吗？如果确定不能，材料是否足够支持新建？

| 判断依据 | 决定 | 下一步 |
|---|---|---|
| 有证据表明已有组件满足要求 | **复用** | 记录组件 ID、版本、调用方式和判断依据 |
| 已确认缺少所需功能，材料写清了实现方法 | **计划新建** | 只把缺少的部分交给第 3 步 |
| 无法确认现有组件是否满足要求，或已知缺口但做法不清 | **待确认** | 写明缺哪条证据，补齐后只重查受影响的部分 |

只满足部分要求时，保留能用的部分，对剩余功能再问这两个问题。多个组件需要串联或转换格式时，各自记录复用，再把衔接和校验作为一项功能判断。有现成流程就复用，确有缺口且做法明确才计划新建编排 Skill。只有复用项时也记录第 3 步的选择依据，跳过第 4 步的制品生成。用户明确要求新建或导入时，遵守其选择。

## 3. 确定组件类型与依赖

**一篇论文可以生成多种组件。** 先对每个功能分别判断四类组件是否适合，再选择能共同完成需求的最小组合。每个结果只交给一个组件负责，其他组件只提供必要的支持。

![分别评估 CLI、MCP、Skill 和 Plugin，确定每项结果的负责人，再合并重复职责并核对依赖](./diagrams/02-steps/step-3-plan.png)

图 3　确定组件类型和依赖 · [Mermaid 图源](./diagrams/02-steps/step-3-plan.mmd)

### 3.1 先分别判断，再组合

`--type auto` 按归组后的功能分批，每批最多 4 项。2-01 和 3-01 共用一次请求，每个功能都核对四类入口。CLI 只把校验通过且有选项的功能交给 3-02。全部无选项时直接汇总原因，返回 E01。

<details>
<summary>显式类型、默认路径与 Plugin 角色</summary>

[类型分派](../../../cli/commands/create/entry-add-paper.ts#L222)以 `--type auto` 作为推荐复合主路径，也可显式指定 CLI、Skill、Plugin 单类型路径；未指定 `--type`、`--role` 或导入模块时，向下兼容进入纯四类 Agent 运行机制评估通道（纯需求联网找到材料且未传 `--type auto` 时也进入[同一机制路径](../../../cli/commands/create/entry-add-draft.ts#L317)）。

| 角色 | 判断时应追问 | 容易误判的材料 |
|---|---|---|
| `orchestration` 执行编排 | 什么运行状态触发任务切换、重试或停止？ | 论文按先后顺序罗列分析步骤 |
| `contextMemory` 上下文与记忆 | 保存了什么信息，在哪一轮重新注入，影响了什么？ | 将一次计算结果写入文件 |
| `permissions` 权限治理 | 依据什么状态和条件改变 Agent 的操作决定？ | 文档只写了操作注意事项 |
| `evaluationFeedback` 评价反馈 | 哪个评价结果会改变下一步行动？ | 单独计算分数或输出报告 |

[分析器](../../../cli/commands/create/entry-add-mechanisms.ts#L30)要求四个角色各出现一次，按材料哈希查找原文并核对引文。目标方案将分析请求与其他步骤统一扩充为最多尝试 5 次（前 4 次结合邻近原文行做定向纠错，第 5 次仍有无法核对的引文时，[移除失实引文并将对应角色隔离降级为 `unsupported`](../../../cli/commands/create/entry-add-mechanisms.ts#L140)，保留其余已核实角色；现行代码为最多 2 次）。结构错误仍会导致分析失败。

</details>

### 3.2 怎么判断分工是否重复

用一个问题检查每个组件，**去掉它，具体少了哪项结果或操作？** 如果没有损失，删去重复的计划项。如果两个组件交付同一结果，只保留证据更充分、可以直接复用的一项。若负责不同结果，允许来自同一篇论文，也允许类型不同。

例如，已有 CLI 按公式计算分数，Skill 只负责检查输入、调用命令和解释结果。只有在宿主需要根据跨轮状态自动决定是否重试时，才考虑另加 Plugin。已有 MCP 提供同样的计算且满足需求时，优先直接复用，不再包一层相同命令。用户只需要分数时，可以只交付工具。

同一个目录入口或仓库命令只规划一次，列出共同使用它的功能。插件优先通过已有服务或事件扩展宿主。只有核心方法要求接管原生服务、且能实现完整接口时，才声明 `replaces`。维护插件自己的状态通常可以保留宿主原有的会话存储。

生成时，Skill 和 Plugin 会看到其他目标的职责、输出与完成条件。每个组件只处理自己负责的部分。例如，流程先筛选并排序，插件只接收已选结果，在后续回合注入。若插件重新排序，两项就有重叠。

### 3.3 各类组件需要什么依据

| 类型 | 适合承担的工作 | 需要核对的依据 |
|---|---|---|
| CLI | 提供可直接调用的命令 | 固定版本、包和命令入口、参数、输入输出 |
| MCP | 复用已有的工具接口 | 提供方、模型实际可见的工具名、参数和返回字段 |
| Skill | 把一组操作组织成可重复执行的流程 | 操作顺序、工具绑定、失败处理和完成条件 |
| DSH Plugin | 在指定条件下改变 Agent 的运行行为 | 原文依据、真实挂载点、相关状态、干预动作和可观察的变化 |

**入口证据**　命令要能在固定版本里找到声明和对应入口源码。每个仓库最多读取 8 个入口候选文件和 4 个示例。单个入口最多 128,000 字节，入口合计最多 192,000 字节。示例仍各限 24,000 字节。缺失或超限的源码不能靠 README 代替。复用已评估的目录项时，若提案只引用了原文，程序用冻结候选的完整 Entry ID 补充身份依据。功能匹配仍须根据任务和接口判断。

MCP 只供复用。提案用 `type=mcp`、`decision=reuse` 和 `reuseRef` 指向目录候选。调用它的 Skill 另行绑定模型可见的工具名。对 Plugin，要能说明触发和不触发时的差别。四项机制字段分别为 `hook`、`state`、`intervention` 和 `observableEffect`。

**Cordis 运行时接入核心原则**　DSH 以 Cordis 为运行时，以 `Plugin` 为功能组织单元，以 `Fiber` 为插件挂载和生命周期管理单元，以 `Service` 为组件之间的依赖接口，以 `Hook` 为运行行为的扩展接口。只有 `dsh-plugin` 真正作为 Cordis `Plugin` 进入运行时拥有自己的 `Fiber`（`Skill` 仅作为静态规程文件供 `skills` Service 读取，`MCP` 与 `CLI` 均运行在外部进程）；我们的机制方案**默认靠消费已有 `Service` + 挂载 `Hook` 叠加扩展（`replaces: []`），必要时才靠禁用原生 `Fiber` + `ctx.provide` 替换核心 `Service`（显式声明 `replaces`）**。常驻 DSH 开启 HMR 时可通过 `recomposeProfile` 在线热切换对应的 `Fiber` 与依赖它的消费者，无需重启宿主进程；同时，坚持默认 `replaces: []` 叠加路线使机制插件不抢占根域全局 `Service`，在 DSH 的 `@deepseek-ai/dsh-scope` 会话作用域树下天然具备按 `Preset Bundle`（App 单会话隔离、不干扰其他对话）演进挂载的条件，而非空 `replaces` 接管原生服务的插件则只能运行在 CLI 的独立隔离子 `Profile` 中。

**四类运行机制分别靠 `Service` 还是 `Hook` 影响系统？**

| 机制角色 | 默认扩展模式（`replaces: []`）—— 靠 `Hook` + 消费现有 `Service` 的注册接口 | 显式替换模式（`replaces` 非空）—— 靠禁用原生 `Fiber` + `ctx.provide` / 工厂接管核心 `Service` |
|---|---|---|
| `contextMemory` 上下文与记忆 | 消费 `systemPrompt` Service（注册动态 `section / context` 组装回调），常配合 `ctx.on('session/event')` Hook 采集跨轮信息，在宿主每步组装提示词时动态改写上下文 | 停掉 `@deepseek-ai/dsh-session-persistence-jsonl`（或 `compaction-basic`）原生 Fiber，通过 `ctx.provide('sessionPersistence', service)` 直接替换全局会话存储 Service |
| `evaluationFeedback` 评价反馈 | 核心靠 `ctx.on('session/event')` Hook 监听 `turn/end`、`tool/call`、`tool/result` 实时校验评分；再通过 `ctx.provide` 暴露带插件前缀的自有评价 Service，或回注 `systemPrompt` / 触发 `agent.followup` 驱动修正 | 极少直接替换底层服务，绝大多数以 `Hook` + 自有扩展 `Service` 无侵入运行 |
| `orchestration` 执行编排 | 靠 `ctx.on('agent/created')` 与 `ctx.on('session/event')` Hook 追踪回合状态，并消费 `agents / tools / systemPrompt` Service（调用 `agent.followup / steer / cancel`）在回合边界驱动任务分支、重试或终止 | 停掉 `@deepseek-ai/dsh-agent-loop` 原生 Fiber，通过 `ctx.effect(() => ctx.agents.setFactory(factory))`（或内部子 Fiber `ctx.plugin(AgentLoop)` 叠加控制）接管 `agents` Service 背后的唯一 `AgentFactory` |
| `permissions` 权限治理 | 消费 `tools` 等 Service 提供前置策略校验服务/门控，或在装配层调整原生 `permission-presets / user-approval` 插件配置 | 停掉 `@deepseek-ai/dsh-sandbox-policy` 原生 Fiber，通过 `ctx.provide('sandboxPolicy', service)` 直接替换全局沙箱策略 Service（接管 `resolve / registerWritableRoot`） |

### 3.4 怎样读生成计划

`items[].functionIds` 直接列出组件负责的功能。一个完整流程可承接多项功能，模型提案须覆盖本次全部 `targetFunctionIds`。无选项和已隔离的冲突保留在 `pending`，连同 `items[].functionIds` 一起覆盖整份清单。能力描述的输入输出按类型和格式去重，同类型的多个参数仍要在具体步骤中逐个写清。

**先判断能不能执行。** 逐步核对输入、操作和结果。问一句，换成当前 DSH 模型后，具体哪一步做不了？如果只是回答内容或分数可能不同，保留方法并说明差异。真正缺少入口的部分单独记录。

| 需要完成的任务 | 默认处理 |
|---|---|
| 给定文本和评分量表，做 LLM-as-judge、信息提取或分类 | 当前 DSH 模型直接执行。这里使用 DeepSeek，无需原实验模型的密钥 |
| 评测指定模型本身、复现特定实验，或执行依赖特定训练权重、向量、原始概率的计算 | 核对实际入口及版本。仅缺权重时保留组件并声明所需资源。缺推理或训练入口时保留功能缺口 |
| 必须独立盲评、隔离上下文、真人评审、取外部数据或运行程序 | 逐一核对实际条件，不能由一次模型回答替代 |

**评分示例**　论文用另一款模型按五维量表给两组文本评分。若用户提供待评文本、上下文和完整量表，DeepSeek 直接按原维度、等级与汇总方式给出分数和依据。若量表本身缺失，就标明缺少判据。模型换了以后，不能宣称复现原始分数。[查看评审实测](../runs/d01-model-scope-20261215T0526Z/README.md)

**校验失败时怎样重试。** 组合提案最多请求 5 次。前 4 次反馈具体目标、字段和可用引用。最后一次整稿校验时，证据不足的生成项可以标为 `skip`。仍有局部冲突时，按共同功能、入口与依赖隔离，保留 `planningIssues`，再对其余目标做一次完整校验。缺失或未知的功能 ID、重复目标 ID、无法隔离的依赖冲突仍会阻止规划。定向修订需保留原目标 ID、类型和分工。规划重试与安装重验分开计数。

1. **查适用性。** 在 `routingPlan.typeAssessments` 按 `functionId` 找到该功能。四类分别记录能复用的 `reuseRefs`、能新建的 `newRefs` 和判断依据 `reason`。复用列表为空时，仍要独立判断能否新建。候选可用也可能因为职责重复而不入选。
2. **查分工。** `primaryId` 指向负责交付该结果的目标，`supportIds` 列出同一功能下提供支持的目标。支持项必须能从主项沿 `requires` 或 `uses` 找到。若没有可交付的目标，主项为 `null`，查看缺项。不同功能可共用主项。
3. **查最终选择。** 在 `items` 看各目标的 `reason`、证据、依赖和预期结果。程序检查引用和依赖结构，语义上是否重复仍需结合原文审阅。备选类型不计入组件总数。

### 3.5 缺少专用模型时怎么处理

先确认组件如何调用模型。**已有能加载权重的实际入口，只差本机文件**时，保留这个选项。3-02 依据原文或仓库已声明的配置名填写 `requiredResources`。新组件把声明写入 Entry 和 `paper.json`，有工具绑定的 Skill 还会在正文列出配置名。下面是已知入口使用 `MODEL_PATH` 的示意。

```json
{
  "requiredResources": [
    {"type": "model", "name": "专用分类模型", "required": true, "configRef": "MODEL_PATH"}
  ]
}
```

确认草稿后，缺少该文件的组件显示 `candidate` 和 `missingResources: ["MODEL_PATH"]`。可选资源不阻断验收。只有模型名称、没有可核实的加载方式，或缺少核心训练步骤时，继续记录功能缺口。评分、文本评审等由当前 DSH 模型就能完成的任务，无需额外声明论文中的评委模型。

详细的类型限制和计划格式见[目标分流规则](./01-target-routing.md)和[资源字段说明](./03-schema-prompts.md#运行资源)。

## 4. 生成组件并逐项预检

**按计划生成，用事先写好的完成条件检查结果。** 每项保留交付文件、实际做过的检查和未解决的问题。

![按计划逐项生成和预检，可重试的错误只退回当前目标，汇总通过、警告、失败和阻塞记录](./diagrams/02-steps/step-4-precheck.png)

图 4　按类型生成和预检 · [Mermaid 图源](./diagrams/02-steps/step-4-precheck.mmd)

<details>
<summary>查看 4.1–4.3　CLI、Skill 和 Plugin 当前怎样生成和预检</summary>

<a id="python-cli"></a>
### 4.1 CLI　从仓库定位到具体命令

![从固定版本仓库生成和验收 Python CLI](./diagrams/03-components/python-repository.svg)

[流程图源文件](./diagrams/03-components/python-repository.mmd) · [CLI 使用示例](../../../docs/cli.zh.md#从-python-仓库生成-cli) · [安装测试](../../install/README.md#python-仓库与图谱验收)

1. **先查已有命令。** 固定 GitHub 仓库的完整提交，优先使用[打包清单](../../../cli/commands/create/paper2plugin/repo-manifests.ts)中声明的命令。没有声明时，[只读解析 Python 源码](../../../cli/commands/create/paper2plugin/python-entries.ts)，识别公开同步函数和带 `argparse` 主入口的脚本。指定 `/blob/<40 位提交>/<路径>.py` 时，只在这个文件里选入口。扫描依赖本机 Python 3 来解析语法，不安装包，也不执行上游代码。
2. **把函数对应到功能。** `auto` 按第 3 步给出的 `bin:编号` 选择执行入口。使用 `--type cli` 且有多个候选时，明确写出函数名或命令名。需要把多个操作串起来时，再由 Skill 绑定并调用 CLI。
3. **按入口收集源码。** [解析静态导入](../../../cli/commands/create/paper2plugin/python-project.ts)，从同一提交读取包内模块和 `__init__.py`，保留目录结构，按路径记录 SHA-256。`paper.json` 记录入口和清单，`source.py` 保存入口源码，有配套模块时另存 `python-modules.json`。每个入口单独记录没读到的文件。
4. **审阅后实装。** 核对整个清单、外部依赖与副作用。`create build` 与 `install verify` 共用安装和启动检查，启动时会执行已审阅的代码。函数用 `--json` 传入命名参数，返回含 `result` 的 JSON。脚本保留原参数。安装后每次调用前都要核对文件摘要。启动通过只证明入口能加载，任务输出仍需单独验证。

**缺少依赖时怎么继续**

| 缺口 | 处理 |
|---|---|
| 验收发现本机缺少第三方包、模型或服务 | 受影响的入口保留 `candidate` 和失败原因。补齐本机条件后用 `sagemed-cli install verify "$ENTRY_ID"` 重验同一制品 |
| 固定提交中的模块不可读、是符号链接或超出扫描范围 | `pythonProject.missing` 列出缺口。重新读取完整源码，必要时选择能提供该模块的提交，再审阅和构建新草稿。已审阅的文件不能直接替换 |

**扫描范围**　自动发现最多读取 8 个入口文件，每个文件最多 128,000 字节，入口合计最多 192,000 字节。每次仓库探测沿导入关系最多检查 8 轮，含入口共 32 个文件、768 KiB。支持常见包目录、`src/` 布局和相对导入。动态加载、原生扩展、模型权重及外部服务需要另行核对。

### 4.2 Skill　把方法写成可执行流程

**先查执行入口。** 每个 `external-tool` 必须匹配本 Skill 的 `toolRefs`，并且能沿关系找到实际组件。声明 `network-service` 或 `subprocess` 的 Skill 至少要有工具绑定。CLI 先反馈冲突的目标和声明，最后一次仍无法核对就跳过该项。旧稿复核会把这类工作流和依赖它的必需下游从 `usableEntryIds` 排除，保留当时的安装记录。这个检查能发现声明和绑定矛盾，无法证明模型写全了所有外部操作。

**再检查有没有漏写的执行条件。** 设计测试用例时先看原文、用户实际输入、当前模型和已绑定的入口，不展示上轮模型推断的操作与约束、待生成的步骤或自检答案。模型依据原文与用户范围重新判断外部依赖。如果本项必须调用外部系统却没有相应入口，模型需给出具体操作和原文引文。可用当前功能的 `needId` 指向已核对的原文，避免双栏排版造成误抄。程序回查连续原文后把本次生成结果记为 `outcomes[].outcome=blocked`，保留其他目标。没有产物的目标不计入组件状态。用户已提供的数据、其他组件负责的操作和普通推理均不能作为阻断理由。此判断来自模型，仍可能误判。

评测任务先区分评委与被测对象。对已有结果按量表评分，可以使用当前模型。必须运行被测对象或隔离参与方信息时，要核对相应的执行入口。前置核查和静态复核都会检查这条边界。

如果确实具备执行条件，再设计正常和边界用例。测试中可以为已绑定的工具构造返回值。这个推演只检查如何处理结果，实际调用还需单独验证。

**统一判断能否执行**　先核对输入从哪里来，再看处理规则是否齐全，最后判断是否必须访问外部系统、训练产物或独立会话。能凭现有输入和明确规则完成的操作由当前模型执行。缺少规则时反馈 `missingRule`，缺少所需入口时反馈 `missingExecution`。两者均需原文依据，沿用已有组件状态。生成正文时只允许从 `allowedToolRefs` 选择绑定 ID，运行时名称和版本由 CLI 填入。

**自动生成**　[生成和复核](../../../cli/commands/create/paper2plugin/route-skill.ts)先根据用户要求、已核对的引文和相关段落设计正常例与边界例。生成时，程序固定工具名和版本，模型按计划写步骤及自检。规划摘要留在草稿，每步正文只保留一条完整的操作说明。多个输出分别核对触发条件。复核者只收到两例的输入，独立按原文和正文推演，不向它展示预期答案。只有能引用用户要求或原文的明确冲突才要求重写，外层最多尝试 5 次。未明确的假设记入 `outcomes[].skillReview.notes`。

**复核边界**　以上是同一模型分次推演。遗漏条件或错误理解仍可能通过。审阅时核对用户给定的输入能否直接使用，必要时用第 5 步的合成任务实跑。显式 `--type skill` 仍走[单组件生成](../../../cli/commands/create/entry-add-paper.ts)。

### 4.3 Plugin　把机制落实到宿主行为

**怎样核对一次工具调用。** 运行时检查通过 `ctx.tools.execute` 调用工具时，先在 `results` 中按 `callId` 找到该次调用的 `result`。核对错误标记后读取成功值 `value`，不在批次最外层取业务字段。

在完整回合中，先从 `tool/call` 的 `data.name` 找到目标调用，再用 `data.callId` 匹配 `tool/result` 的 `data.message.toolCallId`，检查该次调用的错误标记和实际返回内容。结果消息没有工具名。若程序生成的独立检查在这里取错字段，先反馈检查错误。已冻结的检查需保留原文件，用 `create checks --previous ... --feedback ...` 另生成新版并审阅，不能修改插件去迎合错误断言。

**宿主调用检查**　先用调用编号匹配结果。在运行时检查 `hit.result.isError`，再核对成功返回的 `value` 或失败返回的 `error`。集成检查读取已保存消息，先检查 `message.isError`，再解码 `message.content`。宿主返回数组只读，排序比对前先复制。这样能区分调用失败和业务规则拒绝。

**复合草稿**　插件自测要有顶层的 `positive` 和 `negative` 两个用例。预检会拦截无法加载的模块导入，以及未声明替换时再次挂载原生 AgentLoop 的常见写法。仍需独立验证声明的干预能否真正触发、在什么条件下停止。

**当前做法**　默认四角色路径只为有依据的角色生成实现。各角色可并行处理，[默认并发数为 2](../../../cli/commands/create/entry-add-mechanisms.ts#L160)。每个角色生成 `index.mjs`、`tests.mjs`、`paper.json`，预览文件加角色前缀。[预检](../../../cli/commands/create/paper2plugin/index.ts#L196)检查导入、宿主接口和自测结构，再在临时目录运行生成的本地单测。

| 预检情况 | 现有处理 | 审阅时应展示 |
|---|---|---|
| 输出无法解析、违规导入或宿主契约冲突（`fatal=true`） | 每个角色最多尝试生成 5 次（含首次）。耗尽后记录失败，绝不冻结违规草稿 | 失败角色、最后原因及受影响的依赖项 |
| 自测断言或 `runtimeCheck` 等存在非致命问题（`fatal=false`） | 重试 1 次后仍有问题时，允许[带 `precheckWarning` 保留](../../../cli/commands/create/entry-add-mechanisms.ts#L217)交由真实宿主 `create build --repair` 修复 | 标明未通过的检查和保留原因，单列警告 |
| 本地单测通过 | 保存实现、自测与证据 | 标明本地已通过，真实宿主行为仍待独立验收 |

**问题**　实现和自测可能同时漏掉某个条件。只测应该触发的情况，无法判断插件会不会在其他时候误触发。

</details>

### 4.4 建议改法

1. **先查依赖。** 只生成计划中的新建项。必需依赖不可用时，标记受影响的目标为阻塞并记录原因，独立目标继续。
2. **再生成和检查。** 逐项核对来源、调用接口和预期结果。既检查正常输入能否得到预期结果，也检查缺少必要条件时会怎样处理。
3. **失败时只重做当前项。** 把预检错误和第 3 步的完成条件一起交回生成器。可修正且还有次数才重试，缺证据或依赖时先停下。生成重试不占用后续验收次数。
4. **如实记录。** 分开列出通过、带警告保留、失败和阻塞。没有执行的检查标明未执行。预检通过后仍需独立验收。

| 类型 | 预检重点 |
|---|---|
| CLI | 对照固定版本的声明和入口源码核对命令、参数及安装信息。无法确定具体入口时列出缺项，暂停该项生成 |
| Skill | 逐步核对输入输出。调用 MCP 或 Plugin 工具时绑定具体的模型可见 DSH 工具名；调用 CLI 时绑定宿主命令执行能力与已固定定位符的精确 `bin` 名称（不假设 CLI 会自动注册同名 DSH 工具），检查必需参数和失败处理 |
| DSH Plugin | 核对宿主接口，分别检查应触发与不应触发的行为，比较实际效果和预期是否一致 |

## 5. 汇总草稿，审阅与修订

**对照原计划逐项交付。** 每项都能看出原本要做什么、实际完成了什么、还有什么问题。

<a id="review-flow"></a>

![从草稿审阅到四类组件的安装、验收、失败修复、联合验收和四个终点](./diagrams/02-steps/step-5-review.png)

图 5　审阅、验收与修复循环 · [Mermaid 图源](./diagrams/02-steps/step-5-review.mmd)

**缺口跟随实际生成结果。** `routingPlan.pending` 按功能 ID 去重。无可选入口、规划冲突、主项跳过、生成失败、缺少必需入口，或者必需依赖没有生成时，对应功能待交付。复用的辅助工具仍可单独验收，不能替代主项。可选支持项失败只影响自己的交付。已生成但验收未通过的组件看 `components[].status`。审阅只重新计算展示结果，保留原始规划和批准摘要。

### 5.1 组件状态怎样变化

![每个组件独立审阅、登记、验收和重试](./diagrams/03-components/create-status.png)

[查看高清图](./diagrams/03-components/create-status.png) · [Mermaid 图源](./diagrams/03-components/create-status.mmd) · [100 篇论文的组件验收回放](./termination-analysis/README.md#怎样读这批数字)

**组件只有 `candidate` 和 `formal` 两种状态。** `components[].status` 表示这个组件在本次组合中的验收结果。`draft` 保存草稿和审阅材料，`endpoint` 记录整轮结果。论文只提供需求与原文证据。

| 状态 | 什么时候进入 | 下一步 |
|---|---|---|
| `candidate` | 生成了可审阅的制品或选定了复用 ID，尚未通过本次验收。重验未通过也回到此状态 | 读 `reason` 和 `nextActions`，按原因确认、补条件、重验或修订。未确认前不会登记到用户库存 |
| `formal` | 本项工程验收通过，必需依赖可用，适用的联合验收通过 | 使用 `usableEntryIds` 中的 ID。真实任务效果另行验证 |

**同一状态可以有不同的下一步。**

- **待审阅**　`reason` 为“待审阅确认”时先核对制品、引用和验收条件，再按 `accept` 确认摘要。准备检查不会改变组件状态。
- **原稿可重验**　MCP 暂不可用或临时 Profile 看不到必需工具时，按 `jointCheck.bindings` 核对 `owner`、`required`、`tool` 与 `hostVisible`。恢复后用 `retry-checks` 重验。仅凭一次探测无法断定接口已删除。
- **需要修订**　绑定或制品与审阅内容不符，或 `jointCheck.conflicts` 确认同名冲突时，`revisionTarget` 指出需要修改的目标。按 `revise` 生成子稿，重新审阅后验收。仅冲突项和必需调用方保留 `candidate`，独立通过项仍可用。

**只缺运行资源时保留组件。** `requiredResources` 记录名称、类型、是否必需和本机配置名。`missingResources` 只列本次检查中缺失或不可用的必需配置名。仅缺资源时组件保持 `candidate`，不进入 `usableEntryIds`，也不消耗实现修复次数。按 `nextActions` 中的 `configure-resources` 在本机完成配置后，运行 `sagemed-cli create build --draft ID --accept DIGEST` 重验原稿。已有的独立检查会沿用，尚未绑定的按提示追加 `--checks TARGET=FILE`。补配置本身不会自动晋级。复用项的状态只描述本次验收，共享目录的资格不变。

**验收后留存图谱证据。** `create build` 随结果返回 `graph`，可用 `create review --draft ID --graph` 复核。两次输出和批处理汇总都会校验 Schema 与快照摘要。Python CLI 还记录入口、逐文件摘要和缺失模块。节点上的 `installationStatus` 记录单项安装资格，`runStatus` 记录本次组合是否可用。两者不同就保留原因。详见[图谱快照和接入条件](./03-schema-prompts.md#graph-snapshot)。

**组件进度和功能缺口分开看。** `componentCounts` 只含 `candidate` 和 `formal`，两项之和为 `totalCount`。`readyCount / totalCount` 的分母只含已生成组件和有明确 ID 的复用项。未生成的目标看 `generation` 和 `outcomes`，未交付的功能看 `routingPlan.pending`。没有组件时计数全为零，材料问题看 `blockedReason` 和 `draft.missing`。有登记记录时 `completed=true`。只有全部必需项交付、组件均可用且适用的联合验收通过时，才返回 `ready=true`。

例如，计划新建两个插件，其中一个生成失败，另一个验收通过。生成进度为 1/2，组件进度为 1/1，已通过的插件是 `formal`，本轮为 E03 部分交付，`ready=false`。若两个插件合装时工具重名，冲突项和经 `requires` 依赖它们的组件留在 `candidate`。可选的 `uses` 关系不影响其他组件的状态。

**如何追踪同一个组件**　自动模式下 `components[].id` 对应路由目标，`entryId` 对应本次实际版本，`origin` 区分新建和复用。修复可能改变 Entry ID，状态随目标关联到修复后的版本。`formalEntryIds` 和 `usableEntryIds` 只列出当前组合中可用的组件。原始安装与修复记录保留，复查不会改动批准摘要。

### 5.2 如何继续

先看 [`endpoint`](./04-termination-points.md)，再按 `nextActions` 处理。`med_cli` 将长响应压缩时仍会保留终点和组件计数。若检查结果过长，按 `fullOutputPath` 读取完整的 `checkFailures` 与 `buildArgs`。

- **改内容**　运行 `create revise --draft ID --feedback "修改要求"`。复合稿加 `--target ID` 只改选中项和必需依赖它的部分。类型或角色唯一时可用简写。多角色稿可加 `--role`。重新核对证据，保留其他角色的文件、警告和失败记录。用子稿自己的 `review.digest` 重新确认。
- **补材料**　未生成组件时，核对 `outcomes[].reason` 和对应原文。有新材料后按 `draft-with-sources` 提示，携带原文与补充材料再次执行 `create draft`。如果只是实现失败，可用 `create revise --target` 单独修订。
- **补条件**　配置就绪后执行 `create build --draft ID --accept DIGEST --checks FILE`。复合稿有多个待检目标时，重复使用 `--checks 目标ID=文件`。同一条命令会完成登记和检查，因此可以直接看到最终结果。
- **查记录**　用 `create history ID` 查看各版本，`create review --draft ID` 查看最近一次构建结果。`draft.status` 是草稿文件内部的生成阶段，`repairs[].status` 是修复执行结果，均不参与组件状态计数。用户库存中每个条目的资格只有 `candidate` 和 `formal`。

### 5.3 怎样统计结果

一轮只统计一个终点，`endpoint=null` 表示仍待处理，不计入终点分布。`next` 分别说明有选项却跳过、四类均无选项的功能数量。先核对候选能否满足必需条件，再决定补材料或重做规划。

**新建进度按「可交付的新建目标数 / 原计划新建目标数」展示。** 失败和阻塞项留在分母中。带警告但可交付的目标计入完成数，同时注明警告。没有新建目标时省略这一比例。

按组件统计交付数量，同时保留每项功能与组件的对应关系。同一版本的组件承担多项功能时只统计一次。复用、待确认和跳过的项目单列。

### 5.4 建议改法

1. **逐项核对。** 把每项功能对应到具体组件或未完成原因。对照计划列出来源、版本、文件或引用，以及实际检查记录。
2. **逐项处理。** 保留复用引用，不重复登记。通过审阅的新建项交给独立验收。未完成项写清原因和下一步。
3. **只修订受影响的部分。** 证据变了就重新提取和匹配，依赖变了就重做计划，制品变了就重新预检。保留原稿和其余结果，汇总子稿后重新审阅。

### 审阅后如何验收和修复

**从论文准备固定用例**　单篇可在下方命令中加 `--paper-cases` 并给出尚不存在的 `--cases` 文件。批量生成会为符合条件的 Skill 自动执行这一步。文件一经生成，修复和复测都沿用同一份输入与断言。缺少原文依据时记录原因。

**先用合成任务检查结果（可选）**　对 `--type auto` 生成且无需外部工具的 Skill，可用 `create checks --draft ID --cases cases.json --out checks.mjs`。DSH 在独立的临时 Profile 中实际调用 `skill` 加载正文。任务模型只收到测试输入，预期字段留在本地。差异列在 `taskCheck.differences` 中，结果不符时退出码为 2，本次不生成检查文件和构建参数。该操作不改变组件准入结果。详见[用例格式](../../../docs/cli.zh.md#一份材料生成多种组件)。

**再验收宿主行为**　默认 Skill 检查核对已审阅正文的哈希，用脚本化模型调用真实的 `skill` 工具，核对返回的正文。此检查能证明加载的内容与审阅版本一致。可选的合成任务只覆盖给定样例。两项结果都不能证明科学或临床有效性。

**失败后怎样回到原流程**

1. **Skill 的合成任务不符**　用 `create checks --draft ID --target TARGET --cases cases.json --out checks.mjs --repair`。每次只修一个无需外部工具的 Skill。失败后先[复核原计划](./prompts/step5-review-and-admission/04-skill-failure-rule-review-and-revise.prompt.md)，再修订子稿。只把失败字段路径交给复核模型，原用例和预期值留在本机。通过后审阅子稿和新摘要，再进入构建。
2. **安装或启动失败**　四类组件均可用 `create build --draft ID --accept DIGEST --repair`。有独立检查的目标追加 `--checks TARGET=FILE`。临时网络故障按原版本重试。需要新配置、改变来源或入口时先停下，不让模型改上游代码。
3. **生成插件的行为不符**　按失败证据修复插件，原独立检查继续生效。检查有争议时按[修复与裁决规则](./01-target-routing.md#repair-limits)独立复核。手写检查及 `--freeze-checks` 指定的检查保持只读。

[查看原先需要人工反馈的两篇复测记录](../runs/d01-review-20261214T1525Z/README.md)

**断言要用哪一组输入**　同一工具可能在运行时检查和完整回合中收到不同输入。每个预期值必须用当前断言对应的输入重新计算。修复方指出具体争议行、输入、预期、实测和原文依据后，独立裁判复核该次调用。确认预期存在冲突时停止本轮实现修复，另存新版检查并复核。原有断言不会自动改写，修复方不能修改冻结的检查。

**怎样避免重复修错**　先用原文解释每个输出的条件，再对照旧计划和实际实现。发现错误时，用一个只改变单个条件的反例说明新旧规则会给出什么不同结果。

| 发现 | 下一步 |
|---|---|
| 计划误读原文 | 修正条件和执行顺序，重新生成受影响的步骤 |
| 计划正确，执行结果不符 | 核对实现与计划的差异，保留其余行为 |
| 同一字段再次失败 | 查找能推翻上一判断的其他原文和示例 |
| 原先通过的字段变成失败 | 对照修改前的步骤找出改坏的地方，保留其他改进 |
| 找不到依据 | 停止自动修订，记录缺项，不改测试 |

**如何读结果**　先看 `readyCount / totalCount` 和 `usableEntryIds`。再查 `admissions` 的实际条目版本，按需核对 `repair.history`、`repairs` 或安装验证记录。排查失败时保留历史版本，统计组件时每个目标只计一次，使用修复后的实际 ID。

[回到图 5 查看修复与重验路径](#review-flow)

**单项检查与联合验收分开记录。** 多个 Plugin 或 Skill 分别通过后，CLI 在同一临时 DSH Profile 中复查配置、Skill 发现和实际工具注册。临时 Profile 加载基础包、本批插件与 Skill，外部 MCP 不会随 Skill 自动装入。工具不可见时只能确认该环境缺少入口，受影响的调用方保持 `candidate`。已单独通过的 MCP 保留其验收结果。CLI 的 `bash` 可见性不代表外部命令已在本机执行。合装冲突时查看 `jointCheck.conflicts`，单项验收记录继续保留。

---

<details>
<summary>可选示例　把五步用在一篇文本分类论文上</summary>

假设用户想复现一篇文本分类论文的预测和评估流程。论文说明了预处理、预测和评估的方法。附录另有一条要求，上一轮缺少评估记录时，Agent 在下一轮提醒补做评估。

| 步骤 | 应用上述规则 |
|---|---|
| 1. 提取功能 | 列出预处理、预测、评估和缺记录时提醒四项。训练模型不在本次范围内 |
| 2. 判断复用 | 一个已有 CLI 能完成前两项。目录没有合适的评估和提醒组件，材料已写清两者的做法 |
| 3. 确定类型 | 评估 Skill 调用预测工具并计算准确率。反馈 Plugin 读取上一轮记录，按条件提醒 |
| 4. 生成预检 | Skill 检查预测结果是否完整，Plugin 分别检查有记录和无记录两种情况 |
| 5. 审阅修订 | 假设 Skill 通过预检、Plugin 生成失败，保留已有 CLI 和新建 Skill，只修订失败的目标 |

**审阅结果为复用 1 项，新建完成 1/2，失败 1 项。** 同一个 CLI 完成两项功能，只统计一次。

</details>

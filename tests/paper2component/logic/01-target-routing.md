<!-- LOCKED: false -->

# 01　从功能分流到组件验收与修复

[五步总流程](./README.md) · [结构化提示词](./prompts/README.md) · [Schema 与发布](./03-schema-prompts.md) · [四个终点与恢复方法](./04-termination-points.md)

**先看功能有没有负责人，再看负责人交付的组件能不能用。** 一篇论文可以产生多种组件。同一项功能只指定一个主项，其他组件提供它需要的能力。每项都保留自己的结果，最后核对整稿是否覆盖了全部需求。

## 1. 这次允许生成什么

| 论文或文档入口 | 范围 | 不满足条件时 |
|---|---|---|
| `create draft --type auto --from FILE` | 按真实功能组合复用和新建。附加用户需求时限定范围 | 无法完成的功能单列，不自动缩小交付范围 |
| `--type cli` 或 `--type skill` | 只处理指定类型 | 写明缺少的入口或方法，不自动切换类型 |
| 未指定类型或指定 `--type dsh-plugin`，没有指定角色或导入实现 | 逐一核对编排、上下文记忆、权限、评价反馈四类宿主机制 | 没有机制依据的角色不生成 |
| 指定 `--role` 或导入 `--module`、`--tests` | 按指定的插件处理。`environment` 可走显式单角色入口 | 仍须检查角色、实现及宿主契约 |

`auto` 需要显式指定，不能和插件专用选项混用。MCP 只供复用。入口限制见 [create-cli.ts](../../../cli/commands/create/create-cli.ts)，单类型实现见 [entry-add-paper.ts](../../../cli/commands/create/entry-add-paper.ts) 和 [entry-add-mechanisms.ts](../../../cli/commands/create/entry-add-mechanisms.ts)。

## 2. 同一功能怎样分工

[![逐功能评估、确定主项和依赖](./diagrams/02-steps/step-3-plan.png)](./diagrams/02-steps/step-3-plan.mmd)

1. **提取功能。** [1-02](./prompts/step1-extract-functions/02-extract-needs.prompt.md)记录输入、操作、输出、完成条件与原文依据。长材料可分批，保留全局引文编号。多项结果由 [1-03](./prompts/step1-extract-functions/03-group-needs.prompt.md)判断哪些需要合并。
2. **列出可选方案。** 每批共用请求，[2-01](./prompts/step2-search-and-reuse/01-auto-reuse-vs-new-assessment.prompt.md)核对复用和执行条件，[3-01](./prompts/step3-types-and-dependencies/01-type-applicability-assessment.prompt.md)填完四类判断。每个功能都要返回四栏 `reuseRefs / newRefs / reason`。四栏都没有选项也可以是有效评估。缺漏、重复、类型或引用错误只补对应行。遇到未知 ID 或非法外层结构，重试当前请求。最后仍未取得完整判断才到 [E01](./04-termination-points.md#e01)。
3. **决定组合。** 程序把允许的引用展开成 `choices`。[3-02](./prompts/step3-types-and-dependencies/02-joint-routing-proposal.prompt.md)只为有选项的功能提交 `reuse / generate / skip`，逐项说明依据。程序复核覆盖、引用、职责重叠和依赖，推导 `primaryId` 与 `supportIds`。漏掉功能时[返回 3-02 纠错](./termination-analysis/E01.md)。明确跳过时[保留该项原因](./termination-analysis/E01.md#target-gaps)，继续其他目标。

**先确认入口，再检查资源。** 有可执行入口且仅缺本机模型、数据、软件或服务配置时，保留选项，在 3-02 记录[所需资源](./03-schema-prompts.md#运行资源)。缺少实际工具、方法规则或训练实现时保留功能缺口。`requires` 指向必需组件，`requiredResources` 列该组件运行所需的本地配置，两者分别核对。

四栏校验通过且均无选项的功能直接进入 `pending`。全部无选项时不调用 3-02。整稿最后一次纠错仍失败时，CLI 按共同功能、候选入口和依赖关系分组，仅隔离有冲突的整组。`planningIssues` 记录功能 ID 和原因。独立目标须在合并后重新通过统一校验，不能漏掉需求或借此放过重复 ID。定向修订保留原有分工和已隔离的缺口。

| 类型 | 可用依据与引用 | 怎样避免重复 |
|---|---|---|
| CLI | 复用已登记命令用 `catalog:编号`。新建时优先选择固定提交中声明的命令。没有命令时可选静态核实的 [Python 函数、类方法或脚本](./README.md#python-cli)，两者都用 `bin:编号` | 核对用途、版本、参数和子目录。检查 `command.pythonProject.missing`，按入口保留源码缺口，单独记录外部依赖 |
| MCP | 只可引用已有目录项，确认模型可见的工具名、参数和返回字段 | 匹配服务名称还不够。工具不合适时留下缺口 |
| Skill | 新建用 `workflow`。须能按原文执行，明确输入、操作、输出和完成判据 | 只有一条自解释命令时不再包装。同一流程的中间结果不另立主项 |
| DSH Plugin | 新建引用有依据的机制角色，核对原文、挂载点、状态、干预动作和可观察变化 | 静态规则、普通计算或一次性评分不足以证明需要改变宿主行为 |

**判断两个目标是否独立**　分别拿掉一个目标，看用户能否单独得到所需结果。若命令只为复核流程提供文件，Skill 负责交付复核结果，CLI 作为支持项。若用户也要单独使用该命令，就给这个功能分配同一个 CLI，无需重复登记。若还要求下一轮自动提醒，则另查原文能否证明相应的插件行为。

**核对真实调用**　`requires` 表示不可缺少的依赖。Skill 的 `toolRefs` 绑定到具体版本，`bin:*` 对应宿主可调用的 CLI 命令，`tool:*` 对应可见的 DSH 工具。仓库地址不能代替调用入口。对已有文本按明确量表评分时可用当前模型。若目标是运行指定被测模型，仍需对应入口。

## 3. 每一步看哪份记录

| 需要确认 | 查看 | 出错时保留什么 |
|---|---|---|
| 论文要求什么 | `routingPlan.needs`、材料片段和原文引文 | 已冻结的来源、版本和引用位置 |
| 选了什么、为什么 | `typeAssessments`、`routingPlan.items`、关系与缺口 | 目标 ID、功能 ID、候选和依据 |
| 实际交付了什么 | `outcomes` 的 `generated / reuse / skip / failed / blocked`，以及预检警告 | 复用引用、可交付制品、具体失败原因 |
| 哪个版本能用 | `components`、`admissions`、`lastBuild` 和联合验收记录 | 实际 Entry ID、版本、检查结果、故障和重验记录 |

执行顺序由[依赖关系](../../../cli/commands/create/paper2plugin/routing.ts)决定。必需接口尚不可用时，暂停依赖它的目标，独立目标照常处理。跳过或没有产物的目标仍有记录，只有产物或复用引用进入组件统计。

**复合稿修订**　`create revise --draft ID --target TARGET --feedback "修改要求"` 使用目标 ID，类型或角色唯一时可用简写。已有评估可沿用，重做该项及沿 `requires` 依赖它的下游。整稿修订重新提取和评估。子稿保留原稿引用，变更后审阅新摘要。见[生成与继承](../../../cli/commands/create/entry-add-auto.ts)。

**整稿何时收尾**　没有新制品和复用入口时为 E01。已产出组件且仍待审阅或首次验收时 `endpoint=null`。检查、登记或验收停下且没有通过项为 E02，已有通过项但 `ready=false` 为 E03，只有 `ready=true` 为 E04。[判据和历史回放](./04-termination-points.md)

[批量运行](./README.md#批量生成审阅与断点恢复)也按目标准备检查。无工具绑定的 Skill 默认从论文生成固定用例，再做真实宿主加载与结果比对。检查不齐的目标暂缓登记。其他独立目标经审阅后可继续验收。

## 4. 验收失败后回到哪里

[![按失败原因反馈并重新验收](./diagrams/02-steps/step-5-review.png)](./diagrams/02-steps/step-5-review.mmd)

先 `create review --draft ID` 核对目标、制品和摘要。混合稿按目标生成检查，构建时用 `create build --draft ID --accept DIGEST`，需要独立检查的目标分别追加 `--checks TARGET=FILE`。复用项重新核对原条目和版本，新建项才登记。用 `--repair` 开启适用的修复。

| 失败位置 | 下一次从哪里开始 | 保持不变的内容 |
|---|---|---|
| 预检缺方法或入口 | [4-01](./prompts/step4-generate-and-precheck/01-route-skill-preflight-and-probes.prompt.md)分别报告 `missingRule` 或 `missingExecution`。缺规则查原文，缺入口查执行条件和绑定 | 用户要解决的问题和实际输入 |
| 仅缺已确认的运行资源 | 新建或复用项记 `candidate`，列出 `missingResources`。配置后重验原稿，等待期间不走实现修复 | 已审阅的制品、入口绑定和独立检查 |
| 绑定仍有效，但必需组件待验收或工具不可见 | 相关调用方记 `candidate`。检查 `jointCheck.bindings` 与 DSH 环境，恢复后重验原稿 | 入口、调用约定和独立通过项 |
| 确认绑定或制品与审阅内容不符 | 相关项留在 `candidate`，按 `revisionTarget` 修订目标并重新审阅 | 冻结的原稿和原验收记录 |
| Python 缺模块、导入名称不兼容或 `pip check` 失败 | [5-05](./prompts/step5-review-and-admission/05-plugin-admission-repair.prompt.md)由 DSH 根据报错和历史，从已审阅的合格环境中选编号。即使只剩一个选项也需要 DSH 选择。原样重放已安装或显式指定的锁时无需重新选择。按原检查重验，与临时故障共用 10 次额度 | 入口版本、原检查、用过的锁和报告摘要 |
| 安装或启动暂时失败 | [安装重试](../../../cli/commands/create/paper2plugin/admission-loop.ts)识别临时故障后退避重试。缺配置、凭据或平台条件时先补条件 | 已审阅版本、制品和检查条件 |
| Skill 固定用例不符 | 先用公开字段和差异类别重算，通过后无提示确认，共用两次重验。仍不符时[按原文复核](./prompts/step5-review-and-admission/04-skill-failure-rule-review-and-revise.prompt.md)，DSH 只在计划有误时重写步骤。正文修订后沿用原输入复核，执行步骤变化才重验 | 原始输入和预期保留。分歧记入 `caseAudit`。显式修订预期时由 DSH 独立推导并另存，经两次复算确认后再验收 |
| 插件实现不符 | [5-05](./prompts/step5-review-and-admission/05-plugin-admission-repair.prompt.md)按阶段限制可改文件。只有在自测阶段且获准时才可修自测 | 角色、原始要求和独立检查。修复方不能改独立检查 |
| 独立检查脚本无效 | 含首次最多生成 3 次。无法通过时只重做 `checkFailures` 列出的目标，其余脚本保留 | 组件版本、草稿摘要、原验收要求和重验额度 |
| 独立检查本身可疑 | 无效脚本退回 [5-02](./prompts/step5-review-and-admission/02-independent-checks-generate.prompt.md)。符合条件的争议交 [5-06](./prompts/step5-review-and-admission/06-independent-checks-referee.prompt.md)核对同一行、同一次调用和对应输入 | 人工提供、来源不明或 `--freeze-checks` 冻结的检查只读。证据不足暂停争议项 |
| 合装冲突 | [联合验收](../../../cli/commands/create/paper2plugin/joint.ts)核对多个插件或 Skill 的注册、发现和替换冲突。即使只有一个参与项，有必需绑定时也需核查 | 单项通过证据与无关组件。不能从配置存在推断外部服务行为已验证 |

<a id="repair-limits"></a>
### 三种次数分开记

| 计数 | 上限与范围 | 结束条件 |
|---|---|---|
| 修复提案 | 每项每轮最多 6 份 | 出现可用提案就送验。全部无效且无待处理争议时停止，记 `no-progress`，该轮增加 0 次实跑 |
| 实际重验 | 每次命令每项最多 10 次，可通过 `--repair-rounds` 下调 | 首次验收不计。通过即停，最后一次仍失败则保留结果，不追加下一次 |
| 自动检查勘误 | 每次构建最多采用 2 次 | 由独立裁判处理，采纳后重新验收，消耗该项的重验次数，不重置上限 |

生成重试、请求重发、草稿修订与实际重验分别计数。批量任务暂停后核对同一目标、用例摘要和剩余轮次。首次实跑已完成时，恢复后的第一次实跑占一轮。详见[公共循环](../../../cli/commands/create/paper2plugin/admission-loop.ts)、[Skill 修订](../../../cli/commands/create/paper2plugin/skill-recheck.ts)、[插件修复](../../../cli/commands/create/paper2plugin/repair.ts)和[检查裁决](../../../cli/commands/create/paper2plugin/checks-review.ts)。

<a id="local-plugin-revision"></a>

### 已有本地实现时，怎样只修一个插件

先用 `create review --draft ID` 核对目标 ID、角色、失败记录和依赖。对已经生成且没有受影响下游的插件，使用同一个修订入口。

```bash
sagemed-cli create revise --draft "$DRAFT" --target "$TARGET" \
  --feedback "$FEEDBACK" --module "$WORK/index.mjs" --tests "$WORK/tests.mjs"
```

CLI 只接收这两个 UTF-8 文件，每份至多 600,000 字节。实现或自测须有实际变化。缺文件、路径含意外符号链接、选中其他类型、存在下游依赖或混用重新规划选项时，CLI 拒绝本次提交。它不会自动调用模型重写。

子稿继承上轮反馈摘要，保留原文、角色、分工、绑定和其他目标。预检覆盖宿主服务声明、调用方式、插件加载和自测。审阅新摘要后，沿用已经冻结的独立脚本和原验收要求，再走 `create build` 和安装复验。只有自测失败时才可将单改自测作为批次修复。独立验收失败时回查实现与证据。若脚本本身有误，保留失败记录，单独审查脚本，不能让实现适配错误的断言。

每次实际重验沿同一目标累计。前 9 次已用完时，最后一次只验当前提案。10 次用完后保留最后的失败证据。提交新文件、换目录或续跑都不能清零。

## 5. 何时算完成

- **生成进度**计算已交付新制品数占计划新建数的比例。带警告的可交付项单列警告，失败和受阻的新建项保留在分母中。没有计划新建时单看复用和缺口。
- **组件进度**用 `readyCount / totalCount`。`candidate / formal` 只描述组件，状态按[登记、依赖和验收记录](../../../cli/commands/create/component-status.ts)计算。目标失败原因和论文统计不新增状态。
- **整稿可用**要求登记或复用完成，至少有一个可用组件，全部组件通过，计划没有缺口，适用的联合检查通过。完整条件见 [entryAddDraftView](../../../cli/commands/create/entry-add-draft.ts)。

例如复用一个 CLI、新建一个 Skill，另一个计划新建的插件生成失败。若前两项均通过，新建进度为 **1/2**，组件进度为 **2/2**，仍有一项功能缺失，`ready=false`。本地 `formal` 只代表相应工程验收通过，发布另见 [03](./03-schema-prompts.md)。

## 6. 后续修复与回归

四个终点、评估按行纠错和检查脚本按目标处理已由 CLI 实现。下表是后续回归方向，具体依据见[四个终点的分析](./termination-analysis/README.md)。

| 要解决的问题 | 用什么反例验证 |
|---|---|
| 优先复查有选项却跳过、误判缺入口的目标 | 区分直接评价已有结果与必须调用被测对象。只修错误绑定，真实缺口继续保留 |
| 缩小引文、评估和规划错误的影响范围 | 一项引文或一批请求出错时保留其他有效项。补齐后仍做完整覆盖和依赖校验 |
| 明确中断后的恢复条件 | 同一版本不重复登记，恢复时核对原摘要和剩余额度。跨进程延续计数仍待实现 |
| 扩大联合验收和审查的可核对范围 | 单项通过但合装冲突时指明受影响目标。外部服务缺条件时如实报告，版本变化后重新核对证据 |

修复按问题类别落实在公共 CLI。每类问题先在[离线测试](../../../cli/tests/test-create-contracts.mjs)加入最小反例，再用[本地 DSH 集成测试](../../../cli/tests/test-create-dsh.mjs)验证宿主行为。真实论文和在线模型实验单独记录，避免按论文标题、仓库名或某次报错写特例。

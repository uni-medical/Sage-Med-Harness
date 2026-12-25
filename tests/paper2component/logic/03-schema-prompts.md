<!-- LOCKED: false -->

# 03　从生成提案到安全审查和图谱接入

[五步总流程](./README.md) · [目标分流与验收](./01-target-routing.md) · [结构化提示词](./prompts/README.md) · [四个终点](./04-termination-points.md)

**本地生成、工程验收和目录发布分别记录。** CLI 可以把提案变成用户草稿和本地组件。维护者发布时还要核对来源、身份、QA 记录和所需审查材料。模型不能自行授予发布资格，也不能写入正式目录。

## 1. CLI 当前使用哪些输入输出

批次的 `quota.json` 用 `requests` 统计累计派发次数，`maxRequests` 是可选上限，`0` 表示不再派发。`summary.json` 在 `usage` 下保留相同字段，达到任一上限时附 `budgetLimit`，取值为 `request` 或 `token`。次数上限按批次目录保存，不修改共享提供方的并发和限流设置。

下表直接链接到构建时使用的提示词。完整字段、纠错模板和分支以[五步提示词目录](./prompts/README.md)为准。这里列出交接时容易混淆的部分。

| 环节 | 输入与返回 | 程序负责 |
|---|---|---|
| [1-02 提取](./prompts/step1-extract-functions/02-extract-needs.prompt.md)和 [1-03 分组](./prompts/step1-extract-functions/03-group-needs.prompt.md) | 原文片段、可选需求与批次范围 → `needs`、`groups` | 核对全局引文编号、组内成员和覆盖范围。只有材料时 `deriveFromMaterials=true` |
| [2-01 复用](./prompts/step2-search-and-reuse/01-auto-reuse-vs-new-assessment.prompt.md)与 [3-01 类型](./prompts/step3-types-and-dependencies/01-type-applicability-assessment.prompt.md) | 每批共用一次初始请求，校验后按需补行 → `typeAssessments` | [类型评估 Schema](../../../docs/schemas/component-type-assessment.schema.json)校验四栏结构，[评估代码](../../../cli/commands/create/paper2plugin/assess-types.ts)核对功能与引用 |
| [3-02 组合规划](./prompts/step3-types-and-dependencies/02-joint-routing-proposal.prompt.md) | `choices`、`coverage`、证据与候选 → `schemaVersion`、`items` | [提案 Schema](../../../docs/schemas/generation-proposal.schema.json)约束结构，[路由代码](../../../cli/commands/create/paper2plugin/routing.ts)核对引用、主项、支持项、依赖和未覆盖功能 |
| [4-01 预检](./prompts/step4-generate-and-precheck/01-route-skill-preflight-and-probes.prompt.md) | 目标输入、输出、完成条件、原文与绑定 → 一对 `normal / boundary` 用例，或 `missingRule`，或 `missingExecution` | 三种返回互斥。[预检代码](../../../cli/commands/create/paper2plugin/route-skill.ts)核对缺口证据，详见[预检和生成缺口](./termination-analysis/E01.md#target-gaps) |
| [4-02 生成](./prompts/step4-generate-and-precheck/02-route-skill-generate.prompt.md)与 [4-03 静态复核](./prompts/step4-generate-and-precheck/03-route-skill-static-review.prompt.md) | Skill 步骤引用 `allowedToolRefs` 中的编号。按 `targetId` 命名，每步填 `calls: [{when, toolRef, parameters}]`，无调用填 `[]` | 校验参数和绑定，给独立复核员发送测试输入，预期值留在本地 |
| [4-05 插件生成](./prompts/step4-generate-and-precheck/05-dsh-plugin-generate-and-precheck.prompt.md)与 [5-02 独立检查](./prompts/step5-review-and-admission/02-independent-checks-generate.prompt.md) | 按角色生成实现和自测，另行生成 `checks.mjs` | 按目标、版本和制品核对接口与检查。CLI 的安装定位符由代码生成 |
| [5-04 规则复核](./prompts/step5-review-and-admission/04-skill-failure-rule-review-and-revise.prompt.md)、[5-05 修复](./prompts/step5-review-and-admission/05-plugin-admission-repair.prompt.md)、[5-06 裁决](./prompts/step5-review-and-admission/06-independent-checks-referee.prompt.md) | 分别处理原文规则、实现缺陷和独立检查争议 | 根据允许修改的范围、原文和同一次调用的证据决定是否重验。次数见 [01](./01-target-routing.md#repair-limits) |

### 交接和缺口

`pythonIndex.entries[].inputCalls` 是可选的源码观察。每个必填参数最多记录一个调用位置，优先选控制结构以外的位置。`path` 使用参数名，实例入口用 `init/参数名` 或 `args/参数名`。`line` 从 1 开始。若直接调用参数本身则省略 `method`。`nested` 标明该处语句是否处于分支、循环、异常处理或上下文管理等结构内。扫描跳过重绑定及内部作用域。没有命中也不能证明 JSON 适配成功。排序用 `symbols[].inputCalls`，已冻结命令在选型和规划阶段保留 `bins[].inputCalls`。可执行签名、依赖授权与审阅资格仍沿用原规则。

[五步字段对应表](./prompts/README.md#五步如何传递数据)说明每个字段由谁生成。3-02 模型响应仍须含非空 `items`。四栏均无选项时 CLI 直接创建空目标计划，原始 `needs` 和 `typeAssessments` 全部保留。`routingPlan.pending` 按功能 ID 记录未完成项。`routingPlan.planningIssues[]` 仅在隔离局部规划冲突时出现，包含 `functionId` 和 `reason`，由 CLI 计算。模型不得填写这些结果字段。

4-01、4-02、4-03 和 5-03 共享同一套原文选段逻辑。按 `functionIds` 查 `needs` 和原始 `parts`，合并 `evidence`、`supplementaryEvidence` 与目标引文。`passages` 保留命中的原文和必要上下文，按来源合并重叠区间。5-03 的 `focus_need` 只指明需求编号，独立定义字段时不提供样例答案或 Skill 正文。

4-01 返回 `normal.input / expected` 和 `boundary.before / after / expected`。`before` 必须在正常输入中只出现一次。CLI 在原位置用 `after` 替换它，空串表示删除。若替换无效，保留正常输入，纠错请求只给 `fixed_normal` 并要求重写 `boundary`。草稿保存展开后的 `skillReview.normal.input` 和 `skillReview.boundary.input`。4-02 接收按顺序编号的计划步骤 `plan.steps[] = {index, instruction}` 并返回 `description / steps / positive / negative`。每个计划编号恰好对应一个输出位置，每步固定 `action / calls / result / failure`，同一步每个已绑定引用至多一次，整份工作流覆盖全部已绑定引用。工具名称和版本由 CLI 写入，4-03 复核最终正文。

4-01 首次返回已核对的 `missingExecution` 或 `missingRule` 且仍有尝试额度时，CLI 传入 `gap_review`，含缺口类型 `kind`、必需操作 `operation` 与已还原的连续原文 `quote`。DSH 对照本目标公开输入、原文及已有分工再核对一次。复核可执行时提交完整正反例。确认缺口时沿用原有缺口记录和终止规则。

**auto 独立控制阅读。** 1-02 返回同一原件的 `needs[]`，每项含 `whenId` 和 `changeId`。沿用普通提取的全局段落编号，`batch.changePassageIds` 列出本批允许的动作编号。每批优先提交十二项，达到此数时细分该批，保留父批与子批所有已核对的发现。补读后整稿修订可同时提交绑定原审阅的多个完整回答。CLI 分别还原并核对每个原回答的摘要。若只需补录部分独立控制，先校验完整原回答，再按选中的原始功能 ID 保留对应发现，沿用原始顺序。最终合并去重并重新经过目录复用、类型评估与独立验收。同一结构化回答沿用功能 Schema 的四十项容量。多批时另读完整的已选原文，优先核对相距较远的触发和动作。相同内容与证据先去重，再交给 1-03 统一归组，按原有规则评估和生成。

**从阅读线索到原文证据。** 3-03 的初读和机制判定共享一份有序段落表。初读用 `whenId` 指向触发条件，用 `changeId` 指向干预动作。按全文分批阅读，命中单批十二条线索的上限时细分该窗口。请求启动、计划激活和后续阶段均检查实际干预。原文同一句实际行为说明可以同时支持触发和干预，直接确定的状态与作用对象沿用该句引文。多次命中同一动作段落时，按编号合并线索，在不同位置重复出现的句子各自保留。正式判定按 `passageId` 和可选的 `endId` 引用段落。多个独立动作在同一段时，用可选的 `quote` 逐字选取各自动作。CLI 从同一个可见范围截取连续原文，并按原件核对。超出范围、跨材料、跨摘录缺口或原句不匹配时反馈给 DSH。保存的 `evidence` 仍为 `{sha256, quote}`，临时编号不会改变旧稿和已通过的制品。

**角色与目标如何对应。** `3-03` 的 `mechanisms[]` 按四类角色各写一个主项，主项应是一个能独立触发与验收的最小干预。按完整正文分批查找；每批可提交至多四个额外动作，统一计划承载最多四十个功能。额外项填写 `separation.onlyThis`、`separation.withoutThis`，分别描述只开和只关该项的效果。CLI 核对第一条引文及动作的独立性，用角色名和该引文的内容摘要生成额外项的 `targetId`，并将对照要求写入 `item.mechanism.negativeControl`。`4-05`、`5-02`、安装记录与修订按目标 ID 关联。补读时只按各动作的首条引文排除已用段落，背景引文仍可用于核对其他动作。初读未支持的角色也可以从后续段落重新确认主项。

权限门控也可以作用于受保护的运行状态或已经返回的记录。原文须有实际受限的读写入口，验收核对允许和拒绝路径及同一对象的状态变化，注明 DSH 实际能施加约束的范围。

**独立运行控制的主项。** 当 1-02 的独立补读已定位某项触发和干预，归组后的全部子需求都属于该控制，且 3-01 评估有可选的运行机制时，CLI 用 `control_primary_ids` 将相应功能 ID 传入 3-02。主项使用已评估的 dsh-plugin，其他类型按真实关系提供支持。组合校验发现主项类型不符时返回该功能和目标 ID 供 DSH 修订。如果宿主接口确实无法实施原文动作，仍按缺项处理。未独立确认为运行控制的普通功能沿用原选型。

**多 Agent 的执行范围。** 只有原文明确要求独立运行、会话隔离或独立采样时，1-02 才提取相应的真实分派、结果聚合和完成条件。3-01 核对 currentModel 是否具备相应入口，3-02 使用已确认机制或可执行提供方承担调度，并维持各会话内内容处理的独立职责。使用同一具名模型仍可建立独立会话。 原文明确给出调度阶段的输入、独立执行和汇总时，可将该阶段映射为 DSH 已注册工具入口，直接消费现有 Agents Service，核对真实执行效果。原文定义了控制条件但具体阈值需由调用方提供时保留为必要输入，验收按该输入及真实执行结果。5-02 以真实会话身份、各自结果及后续动作验收该控制。 若 5-04 复核确认当前固定类型和绑定无法承担原文要求的执行动作，保留具体缺口，结束局部正文盲改并按原始需求回到选型与依赖规划。

**宿主接口在选型时提供。** 3-01、3-02、3-03、4-05 和独立检查共用 4-05 中的宿主信号说明。工具调用与结果通过同一实际会话和调用 ID 关联，回合边界、前置门控及动态提示均使用真实 DSH 接口。已配置的工具集合可通过真实 Agent 的 `tools.restrict` 或自有工具 `register` 的步骤激活条件调整，独立验收观察实际请求、执行与释放后的范围。`agent/pre-step` 在工具集合和系统提示组装之后执行，调整当前工具集合应在组装前完成。涉及服务启停和专用选择时仍须核实对应入口。控制只依赖通用运行信号时按该接口评估，依赖专用执行结果时核对实际提供方。源端、接收方和启停差异在生成及验收中继续沿用。

`3-03-effects` 的 `existing_controls` 和 `proposed_controls` 只含目标 ID、角色、挂载点、状态、干预、效果和已核实的引文。`covered` 还要绑定已有目标 `peer` 并逐字引用其干预 `action`，仅状态相同不能证明覆盖。返回的 `decisions[]` 按本轮新增动作从 0 编号。每项都有 `index` 和 `verdict`。`distinct` 还需 `quote`、`lost` 和 `preserved`。只核实独立性，保持已审阅目标和宿主角色。自动选型批次的新增机制也复用同一判据，读取原稿和上次已通过完整移交核查的机制台账，按原件、目标及版本取回已有干预与实际验收记录。独立 DSH 会话确认移除新动作后的缺失和保留效果，再进入原来的检查、安装和联合验收。已有同角色的组件本身不阻止另一个可独立验证的动作。

**限定本次机制评估范围。** 3-03 共享角色判定规则。CLI 生成 `response_contract`，其中 `roles` 是本次需要评估的角色，`rootFields` 是允许的根字段。全文评估接收 `documentType`、`summary` 和 `mechanisms`。单角色复审仅接收 `mechanisms`，且每条记录的角色均须属于本次范围。两种调用分别附加对应的输出指令，定向修订保留其他角色的已核对结果。

`state` 说明触发所属的可执行阶段。原始任务、验收、修复、重放以及 Agent 开发迭代沿用同一组 `hook`、`state`、`intervention` 和 `observableEffect` 字段。对版本采纳和失败隔离等行为，仍须有真实宿主入口、实际动作及独立启停对照。

5-02 独立集成检查的 `runTask.responses` 支持验收别名 `__med_probe__`，其参数为 `value`（不超过 4096 字符的文本）和可选布尔值 `fail`。它解析为该任务临时注册的真实 DSH 工具，正常执行返回 `observation`，异常执行产生真实工具错误。`before(agent,context)` 的 `context.probeTool` 与 `runTask` 返回的 `probeTool` 都是实际注册名称，可用于提前绑定和核对真实调用 ID、会话和回合。此入口不写入生产组件的依赖与工具声明，任务释放后注销。

`responses` 的每一项对应一次模型响应，可使用文本、单工具 `{tool,arguments}` 或同一响应内的多工具 `{tools:[{tool,arguments},...]}`。每次最多 256 个工具调用，经过真实注册表并产生各自的 callId。启用和未挂载的检查使用同一响应契约，按实际请求和工具事件核对调用次数、顺序、错误及拦截效果。

机制实现与独立验收共用 `5-02-host-identity`。限定执行范围的干预须根据真实 Agent、工具绑定和阶段进入相应路径。独立检查同时核对范围内的动作差异及范围外的正常行为。涉及数据交付或过滤时，以实际接收方的结果验证 `observableEffect`。

对机制的配对自测，4-05 在执行前定位被自测引用、但在实现模块自身没有其他引用的导出函数。报告可指向声明行和名称，交由 DSH 核对实际宿主回调是否调用同一控制规则。5-05 也接收这一静态诊断。最终判据仍由独立验收在宿主运行中观察。

已有独立初读的定向复审可使用核对过的 `MechanismReading`。 CLI 按记录中实际可见的段落编号、原件和逐字引用核对，校验出现的范围元数据；排版和无关字段顺序可以不同。无论后续是否补读了其他段落，初读回答只能引用当时可见的段落。其中 `roles`、原提示和响应及 `session` 绑定当时的 DSH Profile、模型与摘要，`selected` 对应原件、角色、触发和动作四项摘要。CLI 重建同一原文段落表并验证所选线索，将其送给 3-03。核对后保存 `mechanism-reading.json`，后续生成与独立检查继续按本次目标的正式判断走。

**机制动作按实际效果验收。** 3-02 与 3-03 把触发前能读取的信号写入 `state`，把插件亲自执行的动作写入 `intervention`。4-05 实现这个动作，5-02 用新输入观察 `observableEffect` 和 `negativeControl`。只负责调度的插件要能观察到宿主接收或阻止了请求。若还承诺计算结果，测试要独立核算，不能把该结果作为调用参数回传给插件。5-02 独立复核实际输入进入的规则分支。若断言使用其他分支的判据，以 `wrong-condition` 标记断言行和决定分支的相关行。提供 `required_effects` 时，`condition` 必须逐字引用对应要求中的适用条件。`coverage.missing` 逐字定位缺失动作并给出脚本行号，CLI 自动汇总为待复核的 `unobserved-effect`。经独立反证后，将确定或待核实的缺口反馈给原检查作者。

5-02 修订检查时只声明本轮能用的编辑方式。允许局部修改时提供 `dispute_revision.editLimits`。已确认场景缺陷且需要重新生成全文时改发 `requiredOutput: "checksMjs"`，省略局部编辑限制。独立复核仍须核对每项原要求、实际触发条件、接收端动作及正反场景。

**先判断两例能否检验同一功能。** 无工具绑定的 Skill 在 `target_scope.checkContrast=true` 时提供 `boundary.observation`。`needId` 必须属于本目标，`field` 指出可观察字段，`normal` 和 `boundary` 给出两个可区分的同类型标量。证据不足时改报 `{needId, unavailable}`。CLI 在 `skillReview.verifiability` 仅保留功能 ID 与字段名或缺口。5-03 通过 `focus_need` 获得对应功能 ID，自行从原文确定字段和预期。预判值不进入独立复算。若首次冻结前需要重做输入，5-03 将公开字段名通过 `executable_fields.observationFields` 回传 4-01。CLI 检查本次要区分的字段属于原集合，无法区分时保留原因。

对能匹配原论文两例的 Skill，用 delivery_contract 要求每个 results 元素同时包含实际交付物 deliverable 和公开观测结果 result。先完成已加载 Skill 规定的原交付物，再测量公开字段。CLI 逐行拆出原有的内部 results 与 deliverables 记录，核对行数、类型和冻结预期，并保存实际交付物与判据范围的摘要。执行会话只收到公开输入和交付格式。手工用例直接使用 results。

实跑时，CLI 还从公开的结构化字段定义提取 `result_shape.types`（每行的基础类型、可空性、枚举，以及结构化字段的 items 和 properties），执行会话核对返回形状。原用例的参考值、上次回答和独立复算结果仍留在本地。

**5-03 先校对字段。** 开启修复并有原文索引时，独立会话在看到具体输入之前按 `proposed_fields` 逐项核对。`review` 必须覆盖所有字段。`ok` 表示有依据且结果可以随合法输入变化，`invariant` 是所有合规输出都要满足的固定约束。其余 `format`、`condition`、`scope`、`evidence` 表示需修改的字段。`field_issues` 只传字段名和诊断类别。一次修订只返回这些键的 `fields` 和 `ruleIds`。

DSH 最多修订一次有缺陷的字段。初审中已经通过的字段与引文在同一轮修订中一并保留，复审只接收仍有问题的字段。初审或修订后复审确认所有字段都是固定约束时，才可另补一次原文直接规定的核心结果，总字段数不超过 8 个。补充时 CLI 保留已核实的约束和引文，只独立复核新增字段。随后对全部字段执行覆盖检查和独立复算。补充后不再改字段，仍有分歧或缺少直接依据就停止。整个过程看不到用例输入、实现和答案。4-01 重做输入时只能选择审查确认可变化的观察字段，初算也会检查固定约束是否保持一致。已有用例继续核对冻结字段。

**从需求反查字段**　5-03 的 `requirements` 来自 1-03 归并后的需求。`declared_input` 只读取 3-02 规划的 `skill.input`，用来区分调用方提供的原始数据和组件计算的结果。它不能扩大原文允许的输入范围。字段设计者看不到 4-01 的样例、Skill 正文和运行结果。

开启修复后，CLI 按原需求顺序将每项 `output` 和 `success` 各编一行，生成 `required_results[]`，每行保留 `id`、`needId`、`source` 和 `text`。独立复核会话接收这份清单、`public_fields` 和两条公开输入 `check_scope`，同时接收 `coverage_contract` 中全部原始要求编号与应返回的行数，返回 `coverage[]`。`fields` 只能引用现有字段，`missing` 只能摘录本行要求的原话。 复核时还须对齐每条实际输入中的对象数与字段的作用范围，只有名称匹配而不能逐项还原结果的标量字段仍视为覆盖缺口。编号错乱、缺行、重复或无对应字段也无缺口的行都要重试。已有明确缺口的要求可用 `units: "uncovered"` 逐字引用遗漏原文，仍禁止晋级。固定用例与字段、要求范围完全相同时，CLI 保存并复用完整覆盖复核及核实后的缺口。不因重新执行相同命令而反复询问已经核实的缺口。同一覆盖复核的格式纠错中，CLI 也保留此前已经逐字指出的缺口。完整结构仍须通过校验。字段设计者先给出不超过 8 个字段。`missing_results` 只含编号和缺少的原文片段。`field_budget.batch` 限制本次补充数量，`remainingBatches` 包含本批。若仍有缺口，补满 8 个字段后可以继续。若本次补充不足 8 个，则必须有一行引用新增字段，且该行的 `missing` 缩小为原列表的真子集，同时没有已覆盖的要求重新出现缺口。共不超过三批、24 个字段。补充后原字段、定义和引文不变，再做完整复核。重做输入时再次核对覆盖，禁止替换原字段。

`caseReview.coverage` 与 `caseAudit.coverage` 保存要求、输入和字段的三个摘要、对应关系 `assignments` 和独立会话记录。CLI 核对解析后的响应摘要，批次重放会核对公开输入、字段与原需求。冻结后有缺口时返回 `unresolved` 和 `issues` 中的 `coverage`，只提示要求编号。即使数值吻合也不能自动更改旧用例或按此晋级。旧记录中未进行过该项检查的条目不补写回执。

**Python 入口复核。** 3-02 的 `functionContract.selectionReason` 复用选型理由，结合签名、返回声明、组件职责和原文要求核对能交付的输出及其粒度。5-02 只接收公开契约和原文依据，选型理由和函数实现不交给独立出题者。

**机制未挂载对照。** `integrationCheck` 的可选助手 `runBaselineTask` 只接收与启用任务相同的公开 `prompt` 和 `responses`。宿主在独立且未挂载当前插件的真实 DSH Profile 中执行，返回实际 requests、events、initialMessageId、probeTool。通过回执的 `baselineTasks` 逐项保存独立 sessionId、模型请求数、事件类型及 sessionReplay。启用路径仍必须通过原有独立安装检查。

5-02 在出题和复核中都核对两边的原始输入、相关初始状态和最终接收位置。可从输入直接复制的内容无法单独证明机制生效。多项独立条件须能区分各自的影响。

**工具事件复核**　5-02 的 `event_contract_hints`、5-05 的 `independentCheck.eventHints` 和 5-06 的 `eventHints` 共用行号提示。CLI 对照同一个 `runTask` 的 `responses` 和 `events`，查找明确要求某个工具调用发生的断言。若全部响应都是文本，或要求的工具未出现在直接调用中，提示复核观测位置。验证事件不出现的负例、动态响应、未知工具名和运行时分配的探针名称保留给实测。提示不改变预期值或验收结论。

**开放式规则契约。** 同一 `--cases` 文件可由原文独立审查形成 `acceptance.kind = "source-rules"`。其中 `sourceDraftId`、`criteria`、`criteriaSha256`、`inputsSha256` 绑定原稿、全部 `output` 与 `success` 要求和两条输入，`ruleEvidence` 按 `rule_需求编号` 保存真实段落引用。预期布尔值表示该规则是否满足。 新制备的两份 `ruleDesign` 审查在每个 supported 条目中保留 `probes`，按两条公开输入各自的 `inputId`、`mode`、连续原话 `quote` 和实际 `operation` 核对可执行条件。两位判断一致的实际操作与停止分支写入 `acceptance.probeModes`，每项至少一条 perform。5-03 的实际交付验收须返回对应的 satisfied 或 correct-stop。审查同时保留 `openReason`，说明完整输入下允许的核心交付差异或对该开放交付的固定限制。唯一计算、统计、精确集合、分类与排序沿固定断言。对尚未正式验收的历史开放式回执补查缺失的资格说明时，绑定原用例摘要与真实独立审查会话。执行者只接收公开要求和输入，实际交付物先由两位独立验收者核对。`taskCheck.ruleVerification.reviews` 保存两份或三份真实会话及各自完整判定，`deliverySha256` 绑定原始交付物。仅当初始两份意见不一致且至少一份完整通过时，对同一交付物发起第三次盲审。每条判定含 `id`、`verdict`、`quote`、`reason`，`verdict` 取 `satisfied`、`correct-stop` 或 `failed`。`correct-stop` 另含 `condition` 和 `inputQuote`，分别引用同一功能的冻结条件和当前输入，`quote` 引用实际停止结果。若停止条件引文校验失败，反馈列出同一功能的可引用要求 ID 与短原文。重试可提交整个条件要求的 `conditionId`，CLI 按冻结要求核对条件，保留作者原始引用字段，并继续逐字核对本次输入及实际停止结果。至少两份完整判定均通过且所有要求的结论逐项一致。不允许分别从不同会话选择有利字段拼成通过结果。第三次盲审不增加实际任务执行次数。待审交付物保存任务范围摘要、交付回执及原执行反馈和格式诊断。恢复同一任务时从其实际执行位置继续缺失的审查，带反馈的执行通过后仍按原预算独立确认。已有布尔验收回执沿用原始结构和摘要。 恢复固定字段准备后改用开放式规则时，保存先前实际复用的覆盖审查会话。5-02 的场景覆盖与反证按唯一要求 ID 和实际脚本行号核对，完整且无重复的记录可以按编号重新排列。 同一断言行有不同的独立疑点时保留每项真实问题，相同问题去重，并分到主行号互异的反证请求。 若组合答复多次缺行，CLI 以尚未核实的单个要求独立调用复核，保留先前已核对的问题与真实行号。仍须完成场景反证才可冻结检查。未批准脚本遇到局部编辑失败时，可在剩余提案内重写完整脚本。已审批脚本须先独立确认原场景缺陷，再在同一预算内另存完整修订稿，继续同一独立校验。验收与修复沿用原 CLI 入口。确定性的核心结果继续固定断言路径。 对原文规定的开放式评价或生成先实际交付其结果，再按原文确定的关系进行汇总或计算时，独立验收同时核对真实中间明细和确定关系。两位验收者分别按实际中间值复算，在 reason 保存计算关系及比较结果。公开输入已经给齐、能唯一推出的结果继续采用固定断言。

开放式资格审查先读取原文优先窗口。任何一份独立审查指出依据不足、且没有确认唯一核心结果时，CLI 使用固定计算已有的分窗定位器补读其余原文。新增证据仍使用原始段落编号，两位作者交换输入顺序重新审查，最终引用绑定到原文。 当同一资格审查作者的结构化答复缺行或引文格式无效时，CLI 保留本轮可独立校验的行，反馈缺失要求 ID、错误位置与已校验行。作者须提交完整、无重复的最终资格答复。两位作者各自复核，完整答复和实际会话摘要一并保存。
原文操作规则完整、仅合成输入存在缺陷时，两份资格审查均可返回结构化 `inputIssues[]`，无论核心结果属于固定计算还是开放式交付。每项记录原要求 ID、缺陷类型及直接原文段落编号。CLI 只采用两份独立审查一致的要求与缺陷，通过原有 4-01 定向输入修订检查新输入。独立作者在新用例生成后立即验证实际数据与触发条件，必要时由 4-01 继续补齐。确认后复用该份独立资格回执生成子稿。两份审查均确认核心结果固定时，通过同一固定字段定义及独立复算制备用例；均确认开放式规则时，通过原有开放式交付验收制备用例。冻结其输入、原文证据和验收要求。`caseReview.probeRevision` 记录原父稿、inputIssue 原因和实际的两份初次 `ruleDesign`。新输入仍需实际 DSH 交付及独立验收。


**用例准备回执。** `repairs/case-proofs/` 以目标 ID、任务范围和冻结文件摘要定位回执，内部保存原稿 ID、原审阅摘要以及独立作者和原文引用。恢复时核对完整原稿链、输入、依赖、具名 Profile 与模型，按原始回执核验固定预期的精确一致性或开放式原文规则。固定预期一致但缺少完整覆盖时，`completion` 保存实际补查的覆盖表与作者会话。覆盖通过后沿用原计算，只执行本轮实际用例与安装。覆盖未通过时保存实际缺口。 已经过验证的覆盖缺口同时写入同一任务的用例准备反馈（要求编号及范围问题）。后续显式另存新的用例文件时，5-03 提取字段沿用该反馈，原案例文件、计算和失败记录依旧可追溯。后续独立审查发现实质争议时，`invalidatedBy` 引用该次审查摘要，重新进入独立复核。

冻结后的开放式原文规则审查在两份独立 `ruleDesign` 均报告同一要求 ID 和输入缺陷时，验证原会话、用例摘要与原文编号，将 `kind: input`、`requirementIds`、`affectedFields` 和 `issues: [inputIssue]` 写入同一准备反馈。另存新用例时使用既有 5-03 与 4-01 输入修订流程，同一输入制备中跨次补查的正序和逆序输入诊断可用于确认同一缺口；正式验收仍重新取得两份完整的独立原文支持。

**同稿检查复用。** 批处理的成功检查在修订后的审批中以 `reusedCheck` 关联原稿 ID、审阅摘要、原检查记录摘要与组件的完整检查范围摘要。CLI 批次审批前、安装前及导出时校验这些内容与实际原稿、检查文件和当前依赖。旧检查文件、作者会话、执行结果及重验次数沿用。

**固定用例的复算。** 首次推导不显示 Skill，也不使用 4-01 的预期。首次推导明确报告 `inputIssue`，或接下来的两次独立复算都只报告 `inputIssue`，才能在冻结前按原字段重做一次输入。复算前核对每个标量字段的唯一对象或原文规定的汇总范围，对于结构化明细按原文及输入核对完整行数、对象标识、顺序和所有必需属性。缺少原文依据、结果有分歧或格式错误时保留具体原因。已冻结用例的正序和逆序复算是两次独立调用，可共用请求限额并行进行。校验收到的完整结果，保留两个会话的顺序和摘要，不逐字段拼答案。 5-03 只把受影响的原字段和问题类别传给 4-01。`missing-input` 表示缺输入，`empty-field` 表示两例均不适用，`no-contrast` 表示两例没有区分核心结果。CLI 拒绝新字段、答案和自由文本。

**Python 入口复用相同阶段。** 3-02 的 `source_review` 用于用户指定目标的同提交补扫。DSH 只能选 `refresh` 或 `plan`。 能直接定位本轮失败且保持原接口时优先补齐固定源码范围，再由安装器实测。后续出现的其他依赖缺口沿原验收循环逐项反馈。5-02 读取 `python_contract` 里的公开参数、方法形态、返回注解和功能要求，先给 `inputs`，两个会话再分别返回 `expected`。CLI 按原顺序合并为 `{schemaVersion:1, cases:[{input, expected}, …]}`。批次保留三段会话、`sha256` 文件摘要和 `policySha256` 结构摘要。安装记录的 `checksSha256` 取结构摘要，脚本仍取文件摘要。

**公开说明的范围。** `python_contract.description` 只属于本次选中的函数或类方法。达到 240 个字符的目录预览由 CLI 对照固定源码和完整声明后恢复为完整文档字符串。用例设计和两次独立复算读取同一说明，保留 128 KiB 的公开契约上限。实现代码、同名的其他类方法说明、真实输出和另一会话的预期均不进入提示词。两次均缺少依据时合并去重后的原因。复算不一致时按原输入顺序给出例号，验收仍要求逐例严格相等且两例有区分度。

**论文依据。** 自动生成的 Python 函数按目标的 `functionIds` 取回原始需求、归组前的分项依据、补充引文及该目标的论文引文。`python_contract.citations[]` 每项含 `functionIds`、`sourceRef` 和 `quote`。同一来源的同一引文只发一次。CLI 核对对应的冻结材料摘要和逐字匹配，排除仓库探针、无关目标和仅供定位的材料。有引文仍需判断协议能否唯一确定该函数的输出。

新入口的 `paper.json.argumentAdapters[]` 仅在原始签名明确声明受支持的内置集合时生成。每项含 `path`、`collection` 和 `element`，例如 `{"path":"args/tags","collection":"set","element":"str"}`。5-02 在 `python_contract.jsonArrays` 读取同一份说明。图谱按数组和元素类型描述传输格式，实例构造和方法参数分别位于 `init/` 和 `args/` 下。适配信息参与制品摘要。复装时重新比对声明与来源签名，不求值注解。

若函数或方法直接注解为同文件的简单 Pydantic 模型，`paper.json.python.resultModel` 可记录 `kind=pydantic` 和 `fields[]`。扫描器只读源码，核对无歧义的直接导入、单一基类与 1 到 32 个公开标量字段。每个字段保存 `name`、`annotation` 和声明原句 `quote`。允许 `str`、`int`、`float`、`bool` 及仅含静态标题或说明的 `Field`。遇到自定义序列化、别名、私有字段、其他类型或不明确的绑定时不推断转换。

图谱将 `/result` 标为对象，`/result/<name>` 逐项绑定原文。5-02 的两次复算仅接收 `python_contract.resultFields` 中的名称和类型，答案对象须完整且字段类型正确。安装时按固定源码再次核验。实际值必须是声明类的实例且类别完全相同，字段集合、标量类型、安全整数范围和有限数值均须通过检查。旧稿未声明该格式时保持原入口和摘要。新格式需另行审阅、安装与验收。

### 长文中的段落与字段

固定用例的独立复算和交付覆盖复核均保存同一作者断点。只在原稿、目标、固定用例摘要、原文复核范围和实际会话提示一致且上次复核可重试中断时还原已完成的答复。正常结束即关闭断点，下次独立复核重新打开具名会话。固定用例的独立复算和交付覆盖复核也使用同一分批执行器，遵循当前模型并行额度。保存中断结论前等待已经派发的复核结束，避免上一轮仍占用模型额度时启动同一项复验。

5-03 在同一次请求中按原文编号复用已核验的引文。`field_passages.byField` 保留每个字段的引用编号。`rule_index` 的每一项保留 `passageId` 和 `sourceRef`，另给出 `quote` 或 `from: "field_passages"`。后者在该请求的 `field_passages.passages` 中按编号和来源读取全文。引用前校验摘要，未引用段落仍随索引提供。只要索引中出现引用，CLI 就把同一条读取说明随索引发给当前审查者，涵盖字段审查、补项、覆盖检查、独立复算和输入诊断。纯正文索引省略这条说明。

`reviewedPaperPair().basis` 是冻结证据的完整文本。`basisSha256` 和交付核对使用这份文本，索引始终给出 `quote`。独立复算从 `ruleBasis`、`index` 和 `ruleEvidence` 单独组装请求。只有当前请求含对应全文时才能使用引用。每个会话的 `promptSha256` 仍绑定实际发出的内容。

5-03 在首次设计字段时用 `rule_index` 核对原文。开启修复时，`required_results` 按功能列出 `output` 和 `success`。字段作者若能指出具体哪一条缺判据，在 `unavailable` 旁填写 `unresolvedIds`。CLI 只按有效编号取回原要求交给 `lookup_requirements`，不转发拒绝理由。已设计好字段但长文补项失败时也可按缺项查找，整个首次设计与补充共用一次机会。覆盖仍不足时提示 `review-coverage` 并保留原有用例。满足[分段回查条件](./termination-analysis/fixed-cases.md#长文中漏读了判据怎么办)后，`rule_windows` 将原文分成 48 段的窗口，保留相邻上下文和全局 `passageId`。每次请求最多合并四个窗口，窗口材料受 96,000 字符预算约束。返回 `{"windows":[{"windowId":1,"ids":[]}]}`，逐窗口核对编号和段落范围。有效窗口保留，后续只补错误或缺失的窗口。4-01 的观察字段只在检索时进入 `search_field`。CLI 校验编号、去重排序后，按时机分别交给初次设计的 `focus_rule_ids` 或复核的 `located_ids`。两者均要求回看完整索引，返回 `fields` 和逐字段的 `ruleIds` 或说明 `unavailable`。定向复核会同时收到 `located_requirements`，命中段落要能支撑对应要求，其他要求可以引用完整索引中的其他段落。CLI 依据独立覆盖复核核对归属，缺项时不能进入计算。旧用例没有逐字段引文时可用 `frozen_fields` 定位，各窗口以 `byField` 返回，保留 `caseAudit.ruleLookup`，不改动用例。

4-01 可使用较完整的合成记录，单条公开输入和边界替换上限为 24,576 字符，设计阶段的可观察结果说明上限 4,096 字符。原文规定交付数量及逐项处理时，输入提供足够的独立事实和对应记录，汇总形式须符合原方法的实际输入。固定条数作为开放交付约束核对，所求的唯一定量结果仍使用固定断言。固定用例和开放式用例沿用同一输入范围及文件大小校验。首次冻结前需要 4-01 修订输入时，CLI 将 `probeEvidence` 作为 `field_passages` 段发送。其中 `passages` 保存去重后的原文，`byField` 记录字段引用。输入问题与原文证据分别传递，避免重复引文挤占反馈长度。`previous_inputs` 只包含两个待修订的合成输入。只有 4-01 接收这份补充上下文。修订时至少改变一条输入，调换顺序无效。执行 Skill 的会话不接收判据、预期或诊断历史。

开启修复后，两份 `fixed` 决定可各附 1 到 6 个本轮可见且不重复的 `passageIds`。CLI 取交集，按编号排序，作为 `focus_rule_ids` 的优先部分。仅在冻结前、首次缺原文依据且出现新的共同引文时，允许再设计一次字段。已有的按要求检索结果仍需对应到正确的验收字段。该交接不传测试输入、答案或审查理由，不重置检索预算。引用不一致时按原流程处理。固定答案仍须通过独立复算，两份 `fixed` 不能据此通过开放式验收。

### 复算反馈怎样传递

5-03 复算时，`inputIssue` 按公开字段标记缺值、冲突、不适用或缺少对照。首次冻结前通过 `input_issues` 交给 4-01。冻结后可在 `caseAudit.inputIssues` 和候选观察的 `cases.inputIssues` 查阅，最多保留两位复算者各一份标记。参见[具体原因码](./termination-analysis/fixed-cases.md#怎样区分输入问题)和[候选观察 Schema](../../../docs/schemas/paper-candidate-observations.schema.json)。不向 Skill 传递复算值或解释。

### 原文需求复核及补读

定向修订时，`reviewRequirements: true` 表明本稿要重新核对原功能需求。`--review-requirements` 与 `--target` 同用，`1-02-correction` 接收原 `needs` 和已冻结材料，保持功能 ID，重新核对 `input`、`operation`、`output`、`success` 与约束。复核请求保留实际用户 query，5-03 的原文资格审查也单独接收 original_request。3-01 按独立可用的操作及可核验交付判断 Skill 资格，一次有明确原文规则的文本处理也可保留 workflow 选项。原文实验采用的通用模型与用户明确指定的模型分别核对，保留实际模型评测对象、专用权重与接口及独立会话条件。若早期归纳把实验模型或观测结果误写成必需运行条件，先回到 1-02 修订要求。CLI 核对原文引用，2-01、3-01 与 3-02 重新评估所选目标。补读时同一提示要求新段落的引用。后续修订清除本次标记，原用例和历次验收均可追溯。原文需求发生修订时，核对仍然必需的依赖、绑定及固定版本。原文确认某份已取得的产物就是当前目标的公开输入时，可以修正早期多余的必需依赖。保存原依赖图，按修订后的真实输入独立出题和实跑。剩余的必需依赖沿用已核实版本及验收记录。共享需协调的目标仍走整稿修订。

### 补读同一份原件

补读用于核对已有功能的直接规则。1-02 与定向功能复核逐项区分方法的必需交付和相邻实验的统计观察，并保留实际需要的全部条件。统计方法可以接收调用者本来就持有的记录及统计配置。若生成标签、评分或执行事件本身是方法的一部分，仍保留该操作。遇到必需规则缺失时继续记录缺口。

补读限于来自单篇论文摘录的无工具绑定 Skill。首次生成时，所有判据作者共用补读材料。复核未补读过的旧用例时，只有独立复算者能看到新增段落。原摘录必须能用原件位置逐字复原。补读前核对全文是否可用于本次任务。只提交允许使用的段落范围。

```sh
sagemed-cli create checks --draft ID --target TARGET --out check.mjs \
  --cases pair.json --paper-cases --repair --from article.pdf --rule-ranges ranges.json
```

| `ranges.json` 字段 | CLI 如何核对 |
|---|---|
| `schemaVersion` | 固定为 1。只允许下列字段，不接收脚本、路径、替代原文或预期答案 |
| `documentSha256`、`textSha256` | 分别匹配本地原件字节、`capturePaper` 提取的完整正文 |
| `materialSha256` | 匹配草稿中的文本摘录及其摘要 |
| `original` | 按顺序列出 `{start,end}`。在完整正文上按 UTF-16 代码单元计数，起点包含，终点不含。逐段取出后用两个换行拼接并去除首尾空白，须与旧摘录完全一致 |
| `reviewed` | 包含全部旧范围。两个数组各自有序、不重叠，均不得越界或拆开代理对。每段新引文只能来自这些范围和原范围的差集 |

每份文件只选经过核对的段落。每组范围最多 4,096 段，新增引文最多 524,288 个 UTF-16 代码单元。固定用例文件可包含完整补读证据，读取和校验上限为 4 MiB；执行输入、断言及引用编号合计仍限 256 KiB。每项字段说明最多 600 字符，完整结构化字段最多 16,384 字符，执行输入最多 131,072 字符。

**交给下一步的内容**　`ruleEvidence` 把每个公开字段映射到 1 至 6 个互异的编号、来源和引文摘要。私有用例的 `ruleSupplement` 保存原件、提取文本、摘录、位置清单的摘要及新增片段。`caseReview.ruleSource` 只保留可核对的摘要和字符数。5-04 可以回查本轮引用的原句。正文、答案和原文位置不进入运行请求。

**重验时核对原件**　对含补读段落的用例，重跑 `--cases` 或复算 `--previous` 时须再次传 `--from article.pdf --rule-ranges ranges.json`。CLI 在首次请求前按原件重新提取，逐段核对引文与位置，再锁定用例文件摘要。本次调用内的后续重验都沿用该摘要。批次归档也独立核对原件和回执。用例内部的摘要即使自洽，材料不符也不能通过。已补读过的用例不能换范围。

**仅补充复核证据**　若原用例不含 `ruleSupplement`，可以省略上例的 `--paper-cases`，保留 `--cases pair.json --repair --from article.pdf --rule-ranges ranges.json`。CLI 在首次执行前核对原稿中的正常和边界输入、字段与原摘录，锁定原用例字节。复算者用原顺序和相反顺序各算一次。回执 `caseAudit.reviewSource` 记录原件、正文、摘录、范围和提取片段的摘要及新增字符数。此路径不提交替换答案的提案。手工输入、修正用例和已附加段落的用例不能走这条补读路径。

[本轮补读索引](../../papers/new/papers/rule-ranges/index.json) 中 `additional` 表示材料范围可扩展，不代表通过验收。`unchanged` 表示没有新增段落。`incomplete` 和 `scopeMismatch` 保留旧材料。这些值只描述材料核对结果。

批量复验时，实际失败中出现的附录、表格或章节引用可以作为补读定位线索。[范围更新程序](../runs/recovery-20261220T0520Z/review-source-ranges.mjs)核对原失败报告、原件、旧摘录和已审阅范围的摘要，再追加经核对的位置。保留旧索引项和更新回执。若原独立资格复核因依据不足而未发生新执行，`sourceExpansion` 将这次补读与前次复核关联，重新制备用例时沿用既有实际执行次数及修复上限。

### 5-03 分批核对必需结果

固定用例的独立覆盖审查按完整需求编号分批，每次最多四项；长输入按单项要求并行审查。每批读取同一原文、两条公开输入和完整字段定义，只返回该批要求的 coverage 行。合并结构答复有误时将该批按单项要求补审，保存已经定位的实际缺口。回执 `coverage.reviewGroups` 把每组要求 ID 和对应独立作者会话关联，归档核对该会话返回的准确 JSON 摘要，所有要求仍必须完整覆盖。

### 5-02 冻结前的场景复核

单次调用原生工具时，CLI 顺着返回的 `result.isError` 找到要求成功的断言。对 `bash`、`pwsh`，若入参只有命令，`apiReview.locations` 会同时标出调用行、参数行和断言行。`tool-metadata` 只接受补充一段展示说明，命令、输入、断言和其余字符必须逐字保留。文件读写的路径字段会影响实际操作，发现命名错误只提示复核。缺参负例和动态构造的参数保留原样。已冻结脚本需要另存、重新审阅和实测，安装修复不能代改。

工具调用失败时，探针按唯一的 `callId` 关联本次请求，并查询当前可执行工具的参数声明。`INVALID_ARGS` 对应 `nativeInputHint`，`INVALID_TOOL_OUTPUT` 对应 `nativeOutputHint`。能确认缺少必填字段时，分别在 `nativeInputHint.requiredPositions` 和 `nativeOutputHint.inputReview.requiredPositions` 给出 `parameters.required` 中的序号，从 1 开始，最多 8 个。新增提示不回显字段名或输入值。`5-05` 先确认失败断言是否与该调用相关，再核对正反例、守卫、实际执行次数和返回值。负例保留冻结输入。涉及独立检查时只能提交争议，不能自动补参或放宽断言。

合并复核、单项覆盖补查和场景疑点补查共用判定规则。输出分别为 `{issues, coverage}`、`{coverage}`、`{issues}`。没有 `required_effects` 时仅复核场景。拆分后 `review_validation.constraint` 只保留对应编号或场景的校验错误，补查行的路径从 `coverage[0]` 起算。

机制目标的 `required_effects` 直接取自已审阅的 `expected`、`mechanism.intervention`、`observableEffect` 和 `negativeControl`，以 ID 逐项编号。独立场景复核同时接收 `coverage_contract.rowIds` 和 `rowCount`，按全部编号返回 `coverage[]`，多个要求可由同一断言支持但仍分别填写。每项包含 `id`、实际脚本中的 `assertions` 行号和 `missing`。脚本行表省略空行，保留原始行号，覆盖项可引用全部相关的不同断言行。格式校验分别反馈缺少的要求 ID、非整数或无效下标、重复行号及数量问题。缺失项的 `quote` 必须来自该条要求，`line` 指向最相关的实际非空输入或断言行。CLI 校验各 ID、引文和行号后自动归集为场景疑点，同一位置的场景错误与缺失动作一起保留。同一检查的格式重试保留已校验的覆盖行和实际疑点，coverage_contract 只列尚未校验的要求编号。issues 已通过格式校验时用 review_progress.issuesReviewed 标明，本轮返回空 issues。独立反证每批最多核对八处位置，`counterevidence_contract` 明确列出该批应返回的主行号与行数。格式重试只补交未校验结论，引用证据可以覆盖完整执行路径，沿用统一的模型调用配额，全部缺口均进入本轮结论。发现缺口后回到原来的三次生成机会中修订检查，将该缺口和上轮实际诊断作为下一次独立复核的定位依据。若脚本已通过语法、宿主接口和字段检查，独立场景复核因格式或临时接口故障没有结论，CLI 在同一草稿、目标、具名模型和原作者配置下保存未冻结脚本、原作者会话及已花费的生成轮次。恢复时从独立场景复核继续，先重做本地静态校验，再提交原脚本和对应的历史复核格式诊断。复核提示更新后，若草稿、要求、原脚本、输出目录和具名模型一致，用脚本摘要匹配旧记录。同一脚本的独立复核可以增加会话，已用的生成次数取匹配记录中的最大值。仅在独立审查真正发现缺陷时，才使用剩余生成机会修订。

结构化运行记录沿用相同机制 Schema。若论文要求该记录作为独立交付物，`state` 绑定真实运行事件或状态，`intervention` 指向实际写入和关联动作，`observableEffect` 指出接收处可查询的新增内容与停用时的差异。5-02 在真实宿主事件后读取记录，验证同一事件的来源关联及未触发场景。

静态检查发现语法错误时，`syntax` 指向首稿的错误行。若局部修订又引入语法错误，`rejectedSyntax.line` 只描述未生效的提案，`originalLines` 列出这份提案实际修改的原稿起始行。DSH 回到 `previousChecksMjs` 提交完整修改。程序不替换断言，不把失败提案追加到原稿。

首次生成的未审批脚本存在已定位的语法错误时，CLI 可在 `dispute_revision` 中给出 `allowRemoval`。DSH 可以用精确原文定位并提交空 `after`，去除多余的响应文字。修订仍经过语法检查和独立场景复核，已有审批脚本继续使用原有修订约束。

当材料超过提示词预算时，CLI 优先按明确的附录标题或正文引用找回参考文献之后的方法与表格。如果正文仅泛指附录，就要求多个连续的分节标题及其间的正文，避免从单个作者首字母开始截取。找到附录只说明可以继续查找，具体判据仍要回指原文并通过复核。

正文引用单张表或并列引用多张表时，按文中实际表号查找同号标题，保留附近段落。准备补读范围时，短表格行也要邻接已符合条件的规则说明，并通过相同的内容筛选。重复执行扩读时验证原件、摘录和范围摘要，已有检查仍绑定原范围。

覆盖复核中，来自同一要求且具有相同原文短句、相同脚本行号的缺口合为一条。其他有效行及各条原文要求继续分别保留，供独立反证会话核对。

当 `coverage[].missing[]` 的要求编号和非空脚本行都有效，优先用 `{"whole":true,"line":12}` 标记尚未完全核实的要求。精确短句可用 `quote`，两种写法互斥。若非空、长度合规的短句无法逐字定位，CLI 丢弃该文字，按编号取回完整冻结要求，单独提交反证复核。同一行的其他疑点即使有反证，也不能替这一项作结论。缺行、空行、无效编号、冲突字段和非字符串仍要纠错。用来判定适用条件的 `wrong-condition` 仍必须提供逐字原文。

Skill 的定向重算从已公开字段定义及实际差异路径还原嵌套属性名和类型，去掉所有用例和元素下标。两例共用同一诊断摘要，无参考值或上一轮答案。原来按顶层字段记录的反馈可直接从历史差异还原这一提示，独立无反馈重验仍是通过条件。

新插件脚本和涉及业务条件、预期或观察点的显式修订先做语法与接口检查，再由独立会话追踪作用域、顺序和实际效果。复核只读 `request`、`target_and_materials` 与 `check_scenarios`，不会取得实现、自测或运行结果。先区分当前组件承诺的动作和宿主后续工作。核对状态时要追踪同一对象的写入、消费和重置，核对效果时要看整个脚本，不能因某条中间断言没有覆盖完整流程就拒收。每个问题须给两个不同且有效的行号和一个诊断类别。

有疑点时，CLI 只把类别、两处行号和同一份公开材料送入另一独立会话。该会话按原顺序核对整条调用路径。只有找到原两行之外的直接反证才能排除疑点，无法确定时仍须修订。作者在剩余生成次数内定向修订，必须再次通过复核。没有通过的脚本不写入验收目录。复核会话异常单独报告，不当成脚本缺陷发回作者。复核不改变已冻结脚本，也不代替安装与实际调用。

冻结前，若独立检查读取的工具返回字段与实现和自测共同使用的字段只差一次编辑，5-02 会收到具体行号及字段名。只有唯一匹配且没有同名定义或备选读取时才提示。DSH 可以只改指定的字段引用或保留原稿，CLI 核对修改范围并继续场景复核。已经冻结的检查明确提交同一字段争议时也使用这份精确定位，DSH 仅提议更正字段或方法拼写。CLI 对照原脚本核实所有其他字符和断言，再独立复核场景并沿原验收重试。

### 5-02 如何修订已冻结的插件检查

首次输出完整脚本。修订时 `dispute_revision.previousChecksMjs` 是一组 `[原始行号, 原文行]`，行号从 1 起。`reportedDefects` 提供待核对的问题。DSH 返回 `{"edits":[{"line":12,"before":"原片段","after":"新片段"}]}`。指定行号时按原行定位，省略时要求全文件唯一。所有替换基于同一份原文，必须精确匹配且互不重叠。最多 24 处，单个片段至多 1,024 字符，合计至多 4,096 字符。空数组表示未提出修改。CLI 重新检查完整脚本。 初次生成若混入分隔代码块的围栏，或源码在语法上不完整，保留本次诊断并在剩余生成机会中要求重新提交一个完整模块。形成可局部修订的源码后才提供精确行引用。新脚本仍需独立场景复核。

草稿从未获批或安装时，显式修订以及首次编写后仍存在场景缺口的脚本可收到 `dispute_revision.allowRegeneration: true`。已审批脚本局部修订失败后，独立会话以原脚本和全部公开要求复核，确认真实场景缺陷时才在剩余生成机会开启该字段。如果整个检查场景需要重建，DSH 可另交 `{"checksMjs":"完整源码"}`，仍须覆盖原文要求并通过静态校验和独立场景复核。没有改动时在同一次准备的剩余机会内保留原诊断继续询问。局部接口勘误和已核实的字段编辑继续采用原有精确修订。原文件与新输出文件必须分开。

检查准备完成后，CLI 在同一用户库存的 `generated-checks/` 保存草稿验收摘要、检查摘要、确切请求摘要、具名 DSH 会话和用量。进程中断后再次执行相同草稿、目标和输出文件时，CLI 先核对原文件和已记录请求；完整相符即可恢复当次结果。不同修订反馈、模型配置或当前检查内容需要重新生成。新审阅采用新输出文件。安装 QA 仍在检查审阅之后单独执行。

生成未通过时，`checkFailures[].checkPreparation` 关联草稿、目标、契约及旧检查摘要。它包含实际完成的 `sessions`、同一范围内上次的 `priorFeedback` 和本次已写入日志的 `feedback`。每条反馈保留脚本摘要、阶段和经处理的具体诊断，无效脚本保持未获批状态。下次调用沿用最近六条同范围的历史诊断。

批处理修订文件用 `previous` 保留旧审批，用 `approval` 绑定新检查清单。每条变更的 `checks[].revision` 保存上版脚本摘要 `previous`、诊断 `reason` 和 5-02 的 `sessions`。`unresolved` 只记录同稿未修好的目标及原因，原目标仍使用原检查。只有不同的 `checksSha256` 明确获批且草稿摘要未变时，才会切换到新检查。组件的两种状态与 E01–E04 不变。

已审批脚本的验收或实际重验若出现已记录的 5-06 裁决争议，可另行生成检查修订。reviewedCheck 绑定原批准记录、原失败报告、原检查摘要、争议行、独立原脚本复核摘要 beforeReviewSha256、修订脚本复核摘要 afterReviewSha256 与新检查摘要。旧脚本复核须确认实际场景缺陷，新脚本依据同一组公开要求完成独立场景及反证核对。原首次失败与既有实际重验占用已有预算，保留原失败制品，审阅批准的原实现接受新检查。只有真实安装与独立验收通过才登记 formal。

`referee_case.allowCorrection` 表示本次能否直接应用已核实的宿主接口勘误，冻结脚本仍可由 5-06 作出独立裁决。每项最多两次，记录在对应修复轮的 `verdicts` 与 `sessions`，实际裁决会话含 `jsonSha256`。`checksDefect` 仍由 `line`、`input`、`expected`、`actual`、`basis` 组成。字段不完整时反馈具体位置和缺失字段，完整源码模式下只提交第一个编号块即可申报同一结构的争议。确认的冻结检查缺陷沿显式检查修订流程处理。

独立脚本的静态调用纠错只开放经过语法检查的具体位置。对于字符串中直接插入的无参调用，只有全局标准对象未被覆盖、方法不存在且同对象中只有一个兼容的近似方法时，才可由 DSH 提交方法名修订。CLI 比较前后源码，拒绝改动其余字符、参数和断言。新检查走单独的审阅与复验，沿用剩余重验额度。

首次冻结前的 `field_review` 也覆盖通过 `ctx.reflect.get` 直接取得的已注册服务。CLI 使用真实语法绑定和 `ctx.provide` 的唯一静态对象定位缺失的方法名，核对自测已有拼写，在 `locations` 中给出原行号、`kind: "method-name"` 与原 token。仍由 DSH 核对语义并提交精确 edits，之后进行场景复核。

DSH 的 `runTask` 接收对象形式的工具参数。执行后，`tool/call` 事件中的 `data.arguments` 是 JSON 文本，按字段检查前先解码。只有在检查脚本中能从注入的 `runTask` 追溯到这个事件时，CLI 才能提出对应的接口勘误。修订只能包裹原参数表达式，保留事件筛选、字段、断言和业务预期。再次验收仍使用原目标的剩余修复次数。

`5-05` 的 `repair_request.sessionDeliverySites` 列出 `observers` 和 `deliveries`，用 `line`、`column`、`api` 标识监听与投递位置。最多各列 4 处和 8 处。这些位置只供回查。实测时，`DSH_MED_TASK_FAILURE.progress.sessionReentry` 和 `DSH_MED_AFTER_TASK.tasksWithReentry` 分别记录当前任务和已完成任务中匹配宿主重入告警的情况。同一任务的多次告警只计一次。不保存告警正文。

`progress` 和 `DSH_MED_AFTER_TASK.last` 可带 `dispatches` 与 `dispatchErrors`，分别统计同一 Agent 的 `tools/result` 通知及其中的错误。`calls` 和 `results` 只统计会话事件。同一模型调用可能派发多个工具。服务结果可能只在接收方可见。核对派发仍需按调用 ID、接收方和结果取证，计数不参与晋级。

有 `tool/result` 时，`matchedToolResults` 要求本次会话内 `callId` 与 `message.toolCallId` 非空、双方唯一、调用在先。重复、逆序或缺少 ID 的返回仍计入 `results`。`blockToolResults`、`textToolResults` 分别统计 `message.content` 为数组、字符串的结果，`toolErrors` 只统计 `isError === true`。这些计数在任务失败和任务结束后断言失败两处使用。

`DSH_MED_TASK_FAILURE` 的 `toolCalls` 和 `toolResults` 最多各保留最后三项。`ordinal` 是该类事件在本任务中的序号，从 1 开始。结果的 `call` 对应唯一匹配的调用序号，无法匹配为 `null`。`format` 取 `blocks`、`text` 或 `other`。数组另记 `textBlocks`，`isError` 不明确为 `null`。样本省略名称、ID、参数和返回正文。结果绑定失败时两个样本数组都为空。

同一回合的请求、事件和派发统计均在 `after` 开始前取样。钩子抛错时也保留当时的统计。`dispatchErrorCodes` 按 `tools/result` 失败通知里的 `error.info.code` 计数，仅列出 `UNKNOWN_TOOL`、`INVALID_ARGS`、`INVALID_TOOL_OUTPUT`、`TOOL_ACTIVATION_FAILED`。未知错误仍在 `dispatchErrors` 中，不向计数器复制错误正文。诊断须与正例、反例和失败行核对。

若独立检查读取 `ctx.emit()` 或 `await ctx.parallel()` 的返回值，`eventHints` 提示核实接收方。发送通知与等待监听器完成均不能得到监听器的业务返回值。提示不影响检查有效性，不自动切换调度方式。

在运行结束、调用 `after` 前，CLI 保存以下计数。任务在 `after` 报错时随 `progress` 返回，任务清理后才报错时随 `DSH_MED_AFTER_TASK.last` 返回。没有观测到的字段省略。只输出计数，不输出消息、工具入参或关联 ID。

| 字段 | 计数范围 | 复核依据 |
|---|---|---|
| `queuedAfterEnd` | 最后一次 `turn/end` 之后、未再开启回合时写入 `next-turn` 的消息条数 | 入队后可被移除，仍要查下一轮实际请求。`tasksWithLateQueue` 在任务清理后汇总有这种记录的任务数 |
| `blockUserMessages` | `user/message.data.content` 为数组的消息数，含可能的宿主上下文 | 按消息 ID、来源和文本块读取，不能直接比较数组与字符串 |
| `stepEnds` | 本轮观察到的 `step/end` 数量 | 核对步骤次序和工具接收方。步骤结束不保证业务成功 |
| `blockAssistantMessages` | `assistant/message.data.message.content` 为数组的消息数 | 从该事件读取助手输出。`turn/end` 提供结束原因 |
| `dispatchesWithoutCall` | 同一 Agent 上有非空调用 ID、但在会话 `tool/call` 中未匹配 ID 的 `tools/result` 次数 | 到真实服务核对参数和结果，单靠该数无法判定工具成功或失败 |

`initialRequest` 在首个匹配请求晚于第一条或有尾随宿主上下文时返回。匹配要求消息 ID 唯一、角色和来源均为 `user`。即使该次请求缺少预设回复，也能记录其序号。缺乏确切匹配时不推算，未应答的请求不增加成功响应计数。

独立复核也会定位遍历同一任务事件的直接循环。固定绑定与事件类型可确认时，提示 `turn/start.data.message` 或只接受字符串的消息过滤。允许有意检查字段缺失，提示不改判据。

### 运行资源

[生成提案](../../../docs/schemas/generation-proposal.schema.json)和[用户库存](../../../docs/schemas/user-inventory.schema.json)共用 `requiredResources[]` 的字段约定。每个组件最多 32 项，只记录配置名。普通参数记在输入中，Python 包交给安装检查，必需提供方的配置由 CLI 合并。3-02 反馈中会列出缺少声明的配置名和同名词所在的 `passageIds`。这些编号只用于回查，仍须核对入口是否读取该变量。不要在提案、正文和验收结果中提供路径、服务地址、密钥或文件内容。

| 字段 | 含义 |
|---|---|
| `type` | `model` 模型文件或目录、`dataset` 数据文件或目录、`knowledge-base` 本地知识库、`service` 服务端点或认证等配置、`software` 可执行文件。按原文或固定源码实际读取方式确定 |
| `name` | 1 至 120 个字符的短名称，以字母或数字开头，后续可含字母、数字、空格和 `. _ + ( ) -`。服务只声明了配置名时可用该名称标识 |
| `required` | 必需项为 `true`。可选资源缺失时继续验收主流程 |
| `configRef` | 接口实际使用的环境变量名，2 至 128 个字符，大写字母开头，其余限大写字母、数字及下划线。在同一组件中唯一 |

1. **提案**　1-02 在 `constraints` 保留真实依赖。2-01 和 3-01 在 `reason` 交代入口及资源依据。3-02 仅在 `generate` 项声明直接依赖，`declarations` 中的 `environment-ref` 引文必须包含完整变量名。复用项沿用目录事实，`skip` 没有资源声明。不得凭模型名生成配置入口。
   `catalog_and_bins.environmentReads` 列出当前可见原文中的读取位置。`environmentFallbacks` 仅在出现默认参数或备用分支时附上变量名和段落编号。DSH 需核对未配置变量时实际走的路径、所需文件与授权。CLI 不传默认值，不根据这些提示修改既有组件或授予访问权。
2. **生成**　CLI 沿 `requires` 合并资源。同一配置名只保留一次，必需优先，类型冲突时停止该项。`uses` 不传播前置条件。有效声明随 `outcomes`、Entry、`paper.json` 和用户库存 `raw` 保存，纳入制品版本及审阅摘要。Skill 的外部调用仍须绑定真实工具。
3. **验收**　[本机检查](../../../cli/core/catalog/required-resources.ts)读取配置。前三类要求可读文件或目录的绝对路径，软件要求可执行文件，拒绝上级路径和符号链接。服务先检查非空，再按安装器与原验收契约核验。检查路径不能证明权重内容、服务可用性或任务效果。
4. **结果**　只有本次缺少已知必需项时，CLI 才在 `components[]` 中返回 `missingResources`。安装器在启动前新发现的必需配置也能列出，仅转发的可选环境变量不计入。`review` 读取上次结果，`build` 检查当前环境。配置恢复后沿用独立检查与原制品，按原验收条件判断是否达到 `formal`。
   对自动路由生成的 Python CLI，若缺项也在该入口的必需资源声明中，草稿视图会附加 `resourceReviews[]`。每项的 `id` 关联 `components[].id`，`sourceFiles` 为摘要核对通过的 Python 文件数，`requiredArguments` 为每次调用的必填参数路径。`references[]` 按配置名列出 `configRef`。固定源码内存在完整名称时附首个命中的仓库相对路径 `path` 和从 1 开始的 `line`。搜索包含注释，且无法覆盖第三方 SDK 内部读取。未命中时先核对实际入口、调用参数和间接读取，保持现有资源声明和验收要求。此信息不会写入配置值。

   `resourceReviews[].requiredArguments` 与可选的 `optionalArguments` 分别列出必填和可选参数路径，不附默认值。`dynamicReads[]` 单列固定文件内最多 8 处以表达式读取环境变量的语法位置。每项包含 `path`、`line` 和 `access`（`getenv`、`environ.get` 或 `environ[]`）。仅当选中函数直接用公开参数查找变量、参数未被改写时，另给 `argument` 指向签名中的参数路径。此参数接收变量名，不能填入凭据值。同一项目可共用辅助模块，行号不代表本入口已运行该语句。它不绑定 `configRef`，不能用于补写 `requiredResources`、传递环境变量或自动晋级。

   若服务配置名与必填参数名称相关，`resourceReviews[].serviceArgumentHints` 给出 `configRef` 和实际 `paths`，包括构造函数的 `init/参数` 与方法的 `args/参数`。名称匹配只作提示。调用方需确认服务端点、模型和参数来源。CLI 不自动复制或保存配置值。

   当必需数据集可能由调用方逐次提供时，`resourceReviews[].inputDataset` 返回 `name`、`previousConfigRef`、`arguments` 和 `functionLines`。前两项保留原数据集名称与配置引用，后两项列出按签名排序的必填参数和需回查的本地函数定义行号。该提示不改变安装条件。`create revise --dataset-inputs REF=ARG,ARG` 复核原登记身份和当前源码，另存子稿。在该稿中，`routingPlan.items[].inputDataset` 和组件 `paper.json` 保存同一份映射，更新 CLI 身份，集合参数按 `argumentAdapters` 接收 JSON 数组。安装仍需实测。这个字段由 CLI 核实后填写，3-02 的提案没有写入权限。
   若存在固定辅助源文件，`helpers[]` 保存相对路径、文件摘要与函数行号。`fields[]` 记录通过字典传给类型明确的辅助函数的集合。`argument` 和 `key` 定位输入，`collection` 为 `set` 或 `frozenset`，`elements` 只有一项时表示标量，多项时按顺序组成固定长度元组。`nullable` 只接受显式允许的空值。核对入口调用链和类型失败时不更改原有资源。

**资源声明与本机授权分开核对。** [授权文件](../../../docs/schemas/paper-python-grants.schema.json)仅由 `DSH_MED_PYTHON_GRANTS` 指定，按 `entryId + version` 精确匹配。`pythonStartupConfigRefs` 是启动配置线索，`requiredEnvRefs` 是安装所需的名称，`config.pythonGrantedRefs` 是本次 Python 探测实际授权的名称。Pydantic 启动报缺少必填字段时，CLI 按报错类名、源码摘要、实例化位置与字面配置核对环境变量的前缀、别名和大小写。映射能确定时沿用 `pythonStartupConfigRefs`，动态配置继续保留字段及定位信息。以上字段均无权让另一个环境自动传入变量。接收方先审阅本地代码与权限，再在自己的环境中授权。

`environmentGuard.related[]` 单列同一固定提交的其他顶层配置检查。每项保留 `location`、`sourceSha256`、`error`、`bindings` 与 `anyOf`，最多 4 项。只沿顶层导入查找能从源码核实的直接读取和抛错条件，排除条件导入、同名重复检查和无关文件。超过扫描范围或证据不全时可省略。这些提示不写入 `startupConfigRefs`、`missingResourceRefs` 或授权清单，也不改变原判定。

启动异常可回查固定文件中的环境变量读取和失败条件。`environmentGuard` 记录提交、源码摘要、异常类型、报错行、各 `configRef` 的读取行及 `anyOf`。`if not A or not B` 要求两项都满足，`if not A and not B` 表示二选一。只确认该分支需要什么，不推断具体哪项已有值。旧报告保留原样，修订稿另按版本绑定证据。无服务前缀的名称还需从该版本的代码确认直接读取，或已列入审阅过的资源声明。

`cacheFiles` 对固定本地资源逐文件记录 `ref`、相对路径 `name` 和 `sha256`。嵌套路径及大文件另有 `bytes` 与 `type`，公开资源可附 `source.url` 和完整不可变 `source.revision`。同一配置名的文件类型一致，CLI 校验私有快照的字节数和摘要，并将真实通过的文件表写入 `config.pythonCacheFiles`。本机授权和安装报告保持入口 ID、版本与同一资源表的绑定。

Python 复验的 `installation_feedback.observedImports` 逐项记录实际导入名，能在固定源码中对应到顶层模块声明时附带 `requirement`。保留声明原有的版本约束和本地构建后缀。DSH 根据单个已审阅环境的覆盖情况选择。没有发行包依据的导入单列，不能凭导入名自动安装。启动时的异常类型、失败符号、依赖锁和相对位置都按入口版本和报告摘要核对。

`installation_feedback.previousInstallations` 从该入口既有的安装报告恢复同一制品版本、平台、检查策略及资源授权范围的实际失败记录。按故障与依赖锁去重，最多传递 32 项近期摘要和 16 KiB 的原始结构化记录。原报告完整保留，`repairHistory[].previousInstallations` 保存本次反馈所用的完整报告摘要。曾缺少的导入参与环境覆盖排序，当前故障仍决定本轮必需条件。后续重验使用同一安装策略。

### 依赖状态如何影响调用方

`components[].status` 复用目录的 [EntryTrust](../../../cli/core/catalog/entry-index.ts)，只取 `candidate` 或 `formal`。`componentCounts` 只统计这两项。制品和复用 ID 从待审阅起计入 `candidateEntryIds`，确认前不写入库存。通过验收后计入 `formalEntryIds` 和 `usableEntryIds`。没有制品或复用 ID 的目标只记生成缺口。

**原因决定下一步。** `reason` 说明组件等待什么。`admissions[].available=false` 表示单项未通过。仅复用身份或制品核对不符时记录 `admissions[].requiresRevision=true`。绑定不符、已核实的同名冲突和依赖这些目标的必需调用方都保持 `candidate`，`components[].revisionTarget` 指向需修订的目标 ID。按 `nextActions` 选择对应动作。修订原目标时同步处理依赖它的调用方，独立目标继续。

`jointCheck` 保存联合验收记录。`bindings[].required=true` 且 `hostVisible=false` 表示必需工具在本次探测中不可见。探测完成后按 `owner` 定位受影响的调用方。启动中断时参与该检查的组件待重验。`conflicts` 列出已确认的名称或替换冲突。可用性以 `usableEntryIds` 为准。

**安装快照**　`installation.file` 指向 `formal/paper/<draftId>/<graphDigest>.json`，`installation.digest` 标识[快照](../../../docs/schemas/paper-install.schema.json)内容。CLI 完成写入后重新读取并逐字节核对。同一路径只接受相同内容，遇到不同内容保留原文件。`installationError` 表明导出未完成，需要对照原审批与安装报告重新导出。

### 批处理保存哪些数据

[批量调用](../../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证)复用单篇 CLI 的输入、审阅摘要与验收回执。下面这些文件由调度程序写入，模型不填写进度或验收结果。

| 清单中每项的 `route` | 对应的单篇命令 | 生成范围 |
|---|---|---|
| `"auto"` 或省略 | `create draft --from FILE --type auto` | 先提取功能，再检索、选型、判断复用或新建。同一篇可有多种组件。 |
| `"mechanisms"` | `create draft --from FILE` | 3-03 分别核对编排、上下文与记忆、权限治理、评价反馈。只为有原文依据且能在宿主内观察效果的角色生成插件。 |

`offline` 为可选布尔值。`true` 只使用已提供的材料，跳过自动探查关联仓库。模型生成与验收仍按配置调用具名 DSH Profile。清单、来源摘要和设置参与断点校验，修改后请用新的输出目录。两条路径共用生成、独立检查、审阅、安装与 QA。`summary.json` 的 `byRoute` 分开统计论文数、生成数、复用数及各自通过数。同一组件可能被多篇论文使用，去重数另看 `uniqueGenerated` 和 `uniqueFormalGenerated`。

材料来自本地时，`offline: true` 还会让复用项默认沿用目录结论，记录为 `verification.source = catalog`。它不能证明本机的工具可用。完成摘要审阅后，批量验收加 `--stage validate --verify-reuse`，单稿用 `create build --verify-reuse`。CLI 只为复用项恢复安装验证，保留原始材料和计划。遇到 `DSH_MED_OFFLINE=1` 时拒绝该选项。查看 `admissions[].verification` 区分本次安装和已有目录证据。

启用 `--rpm` 时，单篇阶段记录写入 `rpm`。`--pace-dir` 只共享 `next-request.json` 的下次请求时间。`validate.json` 的 `verifyReuse` 记录是否显式复验本地材料对应的复用项。`verification.source` 是实际依据。

| 文件 | 如何使用 |
|---|---|
| `batch.json`、`quota.json` | 固定清单摘要、库存和模型设置。共享并发名额、限流等待期与已报告的 Token 用量。 |

配额与启动队列通过原子记录协同。等待者观察队列和当前容量，仅在轮到自己或需回收退出名额时竞争写锁。请求截止时间覆盖获取名额的等待，写锁竞争在该预算内重试。已完成的调用等待结算，保留原执行与用量。 `input_review_history` 保留新输入各轮未解决的要求编号、问题类型和原文引用。新输入经两份独立审查确认具备执行条件后，才继续用例制备。输入重审的子稿遇到模型中断时，外层用例制备也记录可重试的中断，继续保存已完成的独立原文审查。两份独立原文审查若已确认输入缺陷，可先修订输入，再进入固定计算验收。已有固定用例的输入修订还须保留旧用例的独立审查和实际执行记录。 `inputIssues[].inputRequirement` 保存独立审查发现的具体公开输入条件，首次修订提供 `input_requirements`，后续通过 `input_review_history[].inputRequirements` 保留。各值只说明应提供的输入条件，不含复算答案或运行结果。
| 每篇的 `source.json`、`generate.output.json` | 记录 PDF 和提取文本的摘要，保存当前草稿。发生定向修订时以子稿为准。 |
| `checks/`、`generate.json` | 按目标冻结用例、独立脚本和各自摘要。原始文件只读，显式修订使用不同的文件名。`--paper-cases` 先让 5-03 根据功能和原文拟定字段，再带两份输入推导预期。实跑只传输入和字段要求。 |
| `summary.json` 中的 `reviewQueue` → `approved.json` | 审阅者逐项选择 `number`、`draftId`、`digest`、`checksSha256` 组成的完整对象。验收前重新核对草稿、清单和文件。 |
| `validate.output.json`、`validate.json` | 保存验收原始结果和摘要。生成与验收按阶段记录 `attempt`、`finishedAt`、`retryable`。只有同一份审批的验收结果才能用于汇总。 |
| `installation.file`、`installation.digest` | [安装快照](../../../docs/schemas/paper-install.schema.json)绑定草稿、审阅摘要和本轮图谱。`validate.json` 记录 `installationDigest`。只收录本轮已通过的新建入口。`entries[].config` 给出固定来源、依赖、配置名、工具绑定与证据摘要，`wheelLocks` 按锁摘要列出文件和哈希。由 CLI 从真实回执生成，模型不填 |
| `graph-<digest>.json` | 保存本次构建的图谱快照。`validate.json` 保存 `graphDigest` 和 `graphReadyForReview`。汇总时核对文件摘要、草稿和审阅版本 |
| `summary.json` | `byType` 统计新建和复用次数，`uniqueGenerated` 与 `uniqueFormalGenerated` 按入口 ID 去重。`coverage` 按功能 ID 回查主项，`tasks` 区分适用、实际执行和通过。 |

`checks[]` 中的实跑结果与 `taskCheck` 使用相同的字段。`differences[i]` 是断言失败的路径，`mismatchKinds[i]` 标明缺键 `missing`、类型不符 `type`、长度不符 `length` 或值不符 `value`。`loadRetries` 统计首次加载失败后确实读到完整正文的 Skill 数量。它与限流退避、`rechecks` 修复重验分别计数。未执行或中断时不补造结果。

首次请求的 `fields` 描述可核对的数值、布尔值、枚举或结构化明细，标明含义和是否允许空值。 当原文定义了语义分类的属性和类别，允许 currentModel 按该判据独立判断条件清楚的两例，并核对实际分类与汇总结果。逐对象输出用 `array` 的 `items` 定义行结构，用 `object` 的 `properties` 规定固定属性。`string` 仅表示从本条输入逐字获得的短标识或原始值。CLI 在公开字段中以 `json-schema` 前缀序列化完整结构化定义。 这份限定结构只使用公开契约规定的字段，properties 内各项均须返回；未知键反馈其具体字段路径。所有复算、覆盖核对及实跑使用同一份定义，`expected` 单独留在本地。数组按实际长度和顺序比较，对象逐键核对。每个顶层字段至少有一行非 null，原文允许空集合时保留空数组。结构化类型最大嵌套深度 6，每个对象最多 16 个属性，数组最多 100 项，整份用例仍受原大小限制。

`caseReview` 记录冻结前的推导。`single` 表示未启用复算，`consistent` 表示初稿获独立支持，`corrected` 表示两次独立推导达成一致并更正了初稿或显式指定的旧用例。修订旧文件时另存并绑定 `previousSha256`。两类更正都须在冻结后再按正序、逆序独立复算，结果摘要与新预期一致方可继续。`computations` 只统计追加的复算。`probeRevision` 标明冻结前因 `inputIssue` 重新设计输入的父稿。当前稿或同一任务的真实父稿与 4-01 输入和字段可核对时，`repair.history[].caseAudit` 可返回 `consistent`、`disputed` 或 `unresolved`。有分歧时保留原文件和摘要。`unresolved` 下的 `issues` 指明原文依据不足 `unavailable`、输入无法检验 `inputIssue`、返回不合规 `invalid`、答案分歧 `disagreement` 或精度差异 `precision`。`reason` 使用 CLI 固定说明，避免转发可能含有答案的自由文本。候选记录可把同次复核的原因码记入 `cases.issues`。新的复核替换结论时一并更新原因码。显式[修订已有用例](./termination-analysis/fixed-cases.md#修订已有用例)时，`corrected` 表示 DSH 的两份新推导支持同一组改变。记录 `sourceDraftId`、`previousSha256`、`feedbackSha256`、`casesSha256` 和 `disputed`。新版进入验收前要再次独立复算。

修订子稿时遇到限流或批次预算暂停，`create checks` 返回的 `draftId` 指向最近可重验的版本。`repair.interruptedDraftId` 仅标记未完成的子稿。核对 `repair.retryable` 和 `remainingRechecks` 后，按 `resumeRepairRounds` 与原文件继续。未完成子稿不计作已验过的提案。

改进执行反馈协议后重新排查已确认原判据的旧 Skill 时，先核对上一轮分行失败记录与原用例，再累积当时实际执行次数、失败字段和差异类别。历史结果不传给执行者。分行排查通过后仍需原用例两次完整无提示执行，按原十轮预算累计。

最终无提示确认若出现实际结果差异，维护批次可核验旧确认报告、原固定用例、稿件沿革、Profile 与模型，然后把该次失败作为当前修复的首条观察。累计旧轮次并预留修订后的再次独立确认，避免重复消耗同一轮盲跑。新报告的 `repair.reusedInitialSessionId` 关联原失败会话，`reconfirmation` 记录各原报告与继续报告的摘要。修复预算沿用原任务已用和剩余轮数，并预留最后一次无提示确认。确认环节生成了新的通过子稿时仍按同一冻结用例及剩余轮数完成独立确认。查找配置已纠正且最后一次确认只有 `skill-load` 中断时，`reconfirmation.loadFailureSha256` 引用原未完成报告，同一已审阅制品重新完成确认。仍独立复算原文并由同一 DSH 修订正文，新的执行、独立确认与安装全部通过后才能更新资格。归档的旧轮次无时间字段时，反馈摘要记录本次核对该归档的时间。

同稿两次实际无提示输出均符合冻结用例，第二次独立复算仍因依据不足、格式、数值分歧或精度无法确认时，维护批次可沿用该次执行回执。输入、覆盖或已确定的预期修订仍按原规则审查。新结果的 `repair.reusedInitialSessionId` 指向原实际会话，`repair.reusedAuditSha256` 绑定原未完成审查。`reconfirmation.reusedExecutionSessionId` 和原报告摘要用于回放。CLI 对原输入、输出、实际执行的模型与审阅范围逐项核对，只重做独立复算和覆盖审查。新复核可在相同具名 Profile 和服务配置中使用当前模型，原执行的模型字段保持原值。模型发生变化时，repair.reusedAuditModel 与 reconfirmation.auditModel 记录新复核模型。新复核使用不同的真实会话，通过后仍沿用原安装验收。 若实际独立复核发现原固定字段遗漏必需交付结果，维护批次在 modeCorrection 中记录 kind=fixed-coverage，绑定首次检查、确认中断及新覆盖复核的报告摘要、旧用例摘要、原文/输入/功能摘要和当前审阅稿。已执行的原固定用例经实际独立审查确认存在输入缺陷时，沿用 modeCorrection，kind=fixed-inputs，记录原用例、新审查报告、实际模型、原稿及原执行次数。若是此前独立制备的用例，则另保留其首次实跑与确认报告。未通过的新尝试在失败台账中保留 modeCorrection 的申请摘要、原用例、审查稿及轮次，供以后继续。priorExecutions 记录旧实际执行次数，repairLimit 保留修订后复验及独立确认的额度。新用例沿原 5-03 字段定义、计算或开放规则制备，保留同一功能、原文和已审阅制品，默认沿用两条原输入。两份独立原文审查指出同一要求的同类输入缺陷时，可在原子稿范围内使用 4-01 重审。`caseReview.probeRevision` 保存原父稿和两份输入缺陷决定，批次回放核对父稿输入摘要、原文编号、功能与真实新稿。新旧文件分别保存，安装继续使用同一套验收。

开放式原文规则默认对两条冻结输入分别实跑，每个 DSH 会话交付完整原任务正文，CLI 按原顺序汇总并保存各自的会话 ID。两行合计占用一次实跑或重验额度。实跑交付保存于本地库存的 `repairs/rule-deliveries/`。 同一次交付的 `request.json` 保留执行、分行交付和独立审查提示词片段，绑定原执行范围与交付回执摘要。恢复历史交付时，用原提示词重新计算执行请求摘要，核对原文、输入、制品、具名模型配置和执行反馈。仅提示词升级的情况下，可以复用同一实际交付；完整历史审查须按当前证据解析规则校验且保持原结论摘要，未通过校验的审查继续独立执行。 每条输入与实际交付物各按连续原文片段编号，放入 `evidence_index`。审查者优先以 `quoteId`、`inputQuoteId` 定位本条记录的真实证据，保留原文规则适用条件和具体核对理由。CLI 独立复算编号对应的片段，检查编号、记录、证据类型及完整结论。也可保留逐字引用或全文性依据。 新发起的每一轮独立审查都将两条记录拆开，单个审查者只核对一条输入及其交付物。每个完整判定的 `reviewGroups` 保留记录顺序、各子审查会话及对应响应摘要。按原始顺序恢复完整判定，两份独立判定仍须满足原验收规则。未结束审查的 `pendingRuleReview` 包含 `scopeSha256`、`receiptSha256`、`casesSha256`、`deliverySha256`、`sessionId`、`completedReviews`。每份有效独立审查分别保存，结构校验失败后保留诊断和实际作者会话。恢复时核对制品、原要求、双输入、实际交付和具名 Profile。完成验收后的 `ruleVerification.deliveryReceiptSha256` 关联实际交付回执，`reusedDelivery` 与 `reusedReviewIndices` 记录本次实际复用情况。独立判定仍须全量通过原验收条件。

`create checks --paper-cases --repair --keep-inputs` 在创建新验收文件时锁定当前稿的两条输入。需要改动输入时，5-03 保存 `kind: input` 反馈并停止，保留原先的任务执行次数。带此参数和允许修订输入的请求使用不同的制备检查点。

保留输入的复核在需要换输入时停下，`affectedFields` 只记录已公开的字段名，诊断附带输入缺项、输入冲突、空值或缺少差异等原因。复核旧批次时，仅把漏测要求的原文和两条输入交给不同的 DSH 会话，交换输入顺序。两次都指出同一必要事实缺失或冲突，才记为共同确认的输入缺口。该记录不修改原稿、原用例或组件状态。

独立分行实跑、正逆序复算和 Python 固定用例推导均复用分批调度，按当前批内及共享服务的并发名额启动。 固定双用例有数组或对象、超过八个顶层字段或两条公开输入合计超过 8,000 字符时，按单条输入推导、复算和裁决，再恢复完整结果比较。首次实跑和盲测确认也按输入分行，每行保留完整交付物与全部字段。整组结果仍按原冻结预期验收，回执的 rowSessions 记录各会话 ID、序号、尝试和加载次数。确认时核对所有会话的独立性和历史总额。验收范围之外的工具调用留下非自动重试的 skill-scope 中断原因，保留原用例和独立准备回执。结构化长结果发生复算分歧时，追加复算可以每条输入单独提交，并提高该会话推理力度。每条答复携带 `rowId`、`order` 与该输入全部预期字段，CLI 以同轮完整结果比较，按实际会话和请求摘要复核，保留原始轮次。开放式任务的规则复核若对完整要求是否适用存在分歧，两份独立会话按公开要求编号重新核对原文与输入。

只有两份完整计算存在分歧才向第三方复算会话提供 `disagreement`。若分歧能定位到公开的嵌套字段，再附 `disagreement_details`。每条只含 `field`、`kind`、`type` 和 `nullable`，例如 `groups[].count`。不传行号、数组下标、原始答案或执行输出。裁决必须独立计算两条输入的全部字段，禁止按字段拼接不同会话的答案。

没有依赖或工具绑定的新建目标可用同一调度生成制品。每项生成结果与错误分别收集，仍按原计划顺序记录。涉及目标依赖的规划沿用原有生成顺序。

`repair.feedbackSummary` 汇总最近 11 次观察的草稿 ID、失败字段、差异类别、已审阅诊断及被拒绝提案的原因。库存内 `repairs/skill-feedback/` 的记录绑定草稿验收摘要、目标和固定用例摘要，修复进程重启后自动读取匹配的历史供 5-04 继续分析；每次实际执行和验收仍按本轮记录核对。该摘要只用于反馈，执行会话和独立计算预期的会话均不接收。

批次复验摘要中的 `rechecks[].pendingReviews[]` 关联已经验证的试验稿 `entryId`、`reviewDigest`、`casesSha256`、`checksSha256`、`receiptSha256` 和 `rechecks`。复核类型 `kind` 取 `coverage`、`rules`、`fixed`、`inputs`，分别表示补验遗漏的交付要求、核对原文规则、两份独立审阅均建议按固定答案复算、核实两份输入的执行分支。`coverage` 另存 `missingResults` 的要求编号。只有 `priorReportSha256` 指向同一套用例时才移除被接续的旧提示，其他报告保留。先查资源与上游依赖，多份用例分别复核。摘要不授予新轮次，也不改变组件状态。

4-01 和 4-02 传给 5-03 的条件必须与原文一致。原文只规定触发条件时，优先在适用范围内构造两个输入。设计判据时，无法从原文判断范围外输入的结果，返回 `unavailable` 并用 `inputIssues` 标明缺项。验收交付时，`correct-stop` 需要明确的排除或停止规则及匹配的输入。声称输入缺失却与原始字段冲突时判 `failed`。新提示词仅用于后续请求，保留历史原文、用例、交付和各次实测结论。

固定答案的 `taskCheck.pattern` 仅在本地比较发现可核对的差异时出现。按 `row-order`、`display-rounding`、`null-output`、`identical-rows` 的顺序取首条线索。`repair.history[].pattern`、`feedbackSummary[].pattern` 以及 5-04 的 `previousFeedback[].pattern` 保留所属轮次的枚举值，不含答案。恢复同一执行记录时用原始结果核对已有线索，旧记录不回填。既不向 5-03 执行会话发送该字段，也不与开放式任务的 `reviewSignals` 合并。

5-03 的独立验收给 5-04 提供 `reviewSignals[]`。`id` 对应公开的交付要求，每个摘要至多 6 条，同一要求的不同问题分别保留。`kind` 取 `stop-disputed`（停止条件有分歧）、`outcome-disputed`（交付判断有分歧）、`unconfirmed-branch`（复核结论一致但与冻结分支不符）或 `failed-delivery`（均判为未完成）。只在出现差异的要求上计算，下一轮保存在 `previousFeedback` 中。该字段不包含输入、交付正文或审阅原话，也不参与评分。

- 多套冻结用例的 `rechecks[].byPair[]` 按 `casesSha256` 分组。`actions` 和 `evidence` 只对应本组仍有效的报告，`checkInterruption` 表示有中断需要核实。组件级的 `step` 仍优先处理资源和依赖。
- CLI 修订稿的 `lineage.json.pythonRechecks[]` 用 `previousId`、`parentDigest` 锚定在册候选，`entryId`、`version`、`reviewDigest` 与 `reportSha256` 定位本次修订和实测。`nextAction` 复用安装失败分类，`actualRechecks` 为该稿已计入的次数。`lockSha256` 有记录才保留。`startupConfigRefs` 只含核实过的变量名，`startupAnyOf` 区分任选一项与全部核实。原候选的 `requiredResources` 和安装状态保持不变。

`modeReview` 记录开放式任务的分支复核。若两份独立意见均要求固定答案，`status` 保留 `unresolved`，并记录 `fixed: true`。最后一次实跑历史已有完整分支判定且没有独立补审记录时，批次可用原始审阅会话和实际交付判定逐项重放。通过后保存该轮审阅的 `sha256` 和 `deliveries` 中各次交付物的摘要。不得重签原验收条件，重复会话、缺失判定、执行与停止分支不符均不能据此晋级。

较早的执行记录也可通过同一摘要函数恢复反馈记录，绑定确切的执行会话和原报告时间。恢复依据必须是通过核对的原报告及固定用例，原记录中没有的诊断字段继续留空。

插件连续中断后，按 `continuedFrom.reportSha256` 回查同一轮上一份修复报告。保留更早仍待处理的提案拒绝原因和裁决。每次继续都核对原入口、版本、冻结检查和累计重验次数。批次汇总按已核对的前后报告关系选择最新尝试，重复从同一中断报告分叉的记录拒绝合并。

插件的 `create build` 在 DSH 调用中断时写入 `repairs[].status=interrupted`，`interruptionKind` 和 `attempts` 记录中断类型与请求尝试次数。只有 DSH 调用器产生的中断记录能给出 `retryable`，普通错误文本不触发恢复。按 `remainingRechecks` 核对余额。若已有执行结果，恢复后的首次验证也计一次，`resumeRepairRounds` 是扣除该次后的上限。为零时不要再开启修复。见[复验记录](../runs/recovery-20261220T0520Z/README.md)。

查看 `draft.research[].artifact` 指向的私有报告。若本次生成或修订由 DSH 提案，报告顶层的 `authorSessions` 只列本次草稿各提案的会话摘要。可用同项的 `sha256` 核对报告内容。组件文件和共享安装清单不写这些会话信息。

机制原文有补读范围时，已验证的同一原件可用原材料提供触发依据、补读段落提供干预依据，也可反向引用。两段仍保留各自的材料摘要，监测记录中的 `sha256` 标识干预来源，跨材料时 `whenSha256` 标识触发来源。不同原件之间的拼接禁止。 初读早于补读时，CLI 先按初读时的原材料和段落表复核已有引文，再用原材料摘要及连续字符位置定位当前映射表中的编号，继续使用原阅读会话。

Skill 实跑的 `responseIssues` 只记录 JSON 封装、数组或交付物内容结构错误。下一轮通过 `response_format_feedback` 提供这些公开格式类别，继续使用同一固定用例，且计入原重验额度。格式错误的历史也保留在原会话的反馈摘要中。 5-03 末尾按实际用例选择唯一的输出结构，论文用例将实际交付物和对应观测结果放入同一 results 行，普通用例直接填写各行结果。首次、反馈重算和无提示确认各自核对同一公开契约。

无共享批次或串行共享配额中的 Skill 实跑，利用 DSH 宿主本身的有界限流重试，在同一回合继续失败的模型步骤。任务记录中的 `rateLimitRetries` 表示宿主实际启动的这类重试次数；共享配额的限流计数也记录宿主已观察到的 429。它们独立于固定用例重验次数。宿主重试用完后按已有中断规则保留原用例。`repair.lastCompletedTask` 保留中断之前最后一次真实完成的执行结果，供恢复时核对原输入、差异及会话。中断的顶层结果仍没有通过的任务检查。

同一草稿的 DSH 作者提案使用 `author-checkpoints/` 保存完整答复、会话和请求指纹。可重试中断后按原草稿继续时，每个回复重新通过当前 Schema 和原文校验。私有报告的 `resumedAuthorSessions` 列出本次沿用的实际会话 ID，服务用量仍按真实请求结算。不同反馈、源材料、模型配置和独立调用分别保留记录。

`caseReview.sessions`、`caseAudit.sessions` 和提案历史中的 `sessions` 与 `authorSessions` 一样保存步骤编号 `stage`、DSH Profile、模型、会话 ID、尝试次数及提示和响应的 SHA-256。`5-03-cases` 只拟定字段，`5-03-recompute` 根据输入独立计算预期。解析成功的结构化复算另存 `jsonSha256`，用于核对正序、逆序两份完整结果。批量作者回执中的 `batch` 保存实际响应行编号、内层提示和响应摘要及完整批次文件摘要。 新批次的完整文件使用版本 2，响应中的每个编号块独立包裹一份严格 JSON；每个目标分别解析，重复编号无效。已有版本 1 的原始回执按其记录时的外层 JSON 校验。外层提示、响应和 DSH 会话保持真实记录，保存在各目标私有的 `checks/author-batches/`，重放时核对该行的原请求、模型答复和解析摘要。每个目标在同一个真实会话中最多提交一项作者任务。 5-03 新覆盖回执的 assignments[].units 按两份公开输入分别记录逐对象结果的原话标识与对应字段；两份公开输入均为总体结果时，units 使用字符串 overall。存在逐对象独立结果时，units 使用包含 first 与 second 的对象，对应两份输入。各输入为总体结果时用 null，逐对象时列出对象及其对应字段。历史回执仍按其实际返回的原数组核对摘要与作用范围。CLI 核对对象原话和独立标量的重复分配。原始回执保存在私有验收记录中。运行固定任务的会话另记在 `taskCheck` 和 `repair.history`。提交提案、执行和验收分别留证。多次改稿的复验按实际执行顺序核对[中间稿与原始输入](./termination-analysis/fixed-cases.md#cli-如何处理)，首次冻结前的输入重做不计入固定用例重验次数。

5-02 的独立验收脚本也使用同一批量回执。新版版本 3 额外记录 `phase`（首次源码、精确编辑、场景覆盖或独立反证），每个编号块保留该项实际源码或 JSON。只有相同具名 Profile、相同阶段和不同目标的请求才可合并。脚本作者与只读复核者分开调用，目标各自通过原语法、宿主接口与场景校验后才可冻结。 场景覆盖和反证的合并答复重试仍不完整时，CLI 对未校验的编号分别请求单项复核，即使首次没有有效行也可拆分。已核验的行和之前报告的实际缺口继续保留，全部行均须通过原 Schema 校验。回放生成回执时，同时核对 `checks/author-batches/` 的完整请求、答复和该项摘要。

5-02 的 `apiReview.locations[].kind` 可返回 `assert-type`。解析器仅对实际注入的断言参数做判断，保留比较符、引号和其余源码。批次复核的 `recorded-host` 引用原试验、实际失败行、报告摘要、版本、两份检查摘要和已用重验次数。新脚本须有独立 5-02 会话记录及新的批准记录，重验只运行原组件，不得附加实现修复。静态判断和诊断副本均不能产生安装通过记录。

同一具名 Profile 下不同论文的 1-02 运行控制补读也可使用独立编号 JSON 块。每项携带自己的原文编号和已覆盖目标。CLI 复核实际会话、外层答复、行号以及该项答复摘要，禁止把同一次会话中的同一行用于另一份论文。交付记录继续绑定各自的原件和审阅摘要。

批次中某一目标缺行、重复编号或返回无法解析的结果时，CLI 保存原批次回执，将这个目标的格式纠错交给独立作者。已通过校验的其他目标直接继续，后续独立阶段仍可分批。原会话中的失败占一次实际模型请求，反馈记录具体未通过的字段。

4-05 定向修订的 `priorDraft.previousRepair` 绑定最后一次失败的组件 ID、版本、原检查、修复报告及安装报告摘要。与其对应的实际候选制品通过 `current_artifacts` 按原行编号提供。首份提案采用已有精确修改契约，当前源码只附一次。 先用既有预检器核对该制品的当前失败阶段。新提案若退回更早的语法或接口故障，可以在剩余提案机会内继续修复，但不能替换已经通过该阶段的旧制品。反馈包含已用复验数、失败摘要、未通过的提案及裁决。CLI 静态定位不能由已声明宿主通知直接触发的订阅，供 4-05 和 5-05 核对实际生产方与事件类型。

5-04 复核失败时，`stepEffects` 按正文顺序逐步标注 `read / compute / change / consume / none`。`checkedRule` 从当前步骤正文逐字引用 6 到 300 字，不能取自计划或离线自检示例。复核者能看到失败路径、差异类别和适用的公开字段说明，无法读取本地预期。

`repair.history[].action` 区分首次实跑 `initial`、带字段反馈重算 `execute`、去掉反馈后确认 `confirm` 和修订后重验 `revise`。批次分别记录 `executionRechecks`、`confirmationRechecks` 和 `revisionRechecks`。Skill 历史另保存每轮 `mismatchKinds`，供规则复核生成 `previousFeedback`。插件修复报告可保存每轮 `rejections`，续验时按原报告摘要核对。回复格式不合法记 `taskCheck.invalidResponse`。重算后仍无法解析结果时，不据此改写正文。

当依赖尚未通过时，`draft.deferredChecks` 只保留原审批对应的 `entryId` 和 `sha256`。已审阅的检查文件保存在私有草稿目录。`--resume` 核对原摘要并重新验收，发现改动即停止。新检查或变更后的制品需要重新确认。`installationChecks[].attempts` 区分每次重验使用的锁摘要、模块和报告，`actualRechecks` 统计首次检查之后的重验次数。

恢复同一已批准草稿时，已经通过并且入口、制品版本、独立检查摘要与原记录一致的目标可沿用安装器已有的通过回执。资源依赖、Python 运行和显式复验仍按相应安装策略执行；依赖关系变化后的制品进入实际安装，联合验收核对本次可用组合。

插件独立检查的准备反馈与 Skill 重验使用同一份本地反馈记录机制，分别保存各自的字段。检查准备以 `draftId`、`targetId`、`contextSha256` 和可选的 `previousSha256` 定位 `repairs/check-feedback` 下的记录。每次完成的校验失败保存 `attempt`、`stage`、`scriptSha256` 和脱敏诊断。最新六条反馈按原顺序交给下一次 5-02 作者的 `prior_validation_history`。 每次只在末尾提供当前稿件状态对应的完整 ESM 源码或精确编辑 JSON 契约，旧反馈不能开启编辑模式。独立复核者继续只看公开契约、原文和当前脚本。记录通过锁和摘要保护，与组件验收资格及安装报告各自留证。

同一 Python 入口有多个已观察到的导入时，`importCoverage.total` 记录总数，`perChoice` 记录每个入选环境的匹配数。候选按匹配数量筛选，同批入选环境的计数一致。`splitImports: true` 表示已检查的环境分别有相关模块，没有一份锁能独立覆盖全部导入。此时需在同一个 Python 环境里验证依赖组合，再提供单独审阅过的锁。CLI 不会拼接已有锁，也不会据此跳过安装验证。

Python 安装时，`installationChecks[].repairHistory[]` 记录本轮 `issue`、`from`、`to`、`choices`、`proposals`、`rejections` 和 `by`。没有起始锁或下一组时省略相应摘要。本地 `choiceDigests` 按发给 DSH 的顺序保存锁摘要。选中后，`selectedChoice` 从 1 起算，`choiceDigests[selectedChoice - 1]` 应等于 `to`。可用最后一个 `5-05-environment` 会话的 `jsonSha256` 核对 DSH 返回的编号，未采用提案时不记编号。同项目已通过的合格锁排在首位，`choices[].verifiedForProject=true` 仅作为 5-05 的依据。只有一个选项也须由 DSH 选择。`by` 区分无可用锁 `local`、DSH 选出的编号 `model`、DSH 主动不选 `declined`、需要 DSH 但未能调用 `unavailable`、六份无效提案 `rejected`。这些字段描述决策，组件资格仍只有 `candidate` 与 `formal`。

`dependencyRecovery[]` 是复验顺序建议，`entryId` 表示优先复验的上游，`recheck[]` 按依赖顺序列出仅等该上游的调用方。只有已确认的检查才能重放。`--defer-unchecked` 与 `--python-cases` 的选择随原稿保存，`--resume` 不会放宽检查范围。

筛选没有可用组合时，`excluded` 按 `files`、`platform`、`modules`、`versions`、`metadata` 汇总缺少文件、平台或解释器不匹配、缺导入路径、声明版本不兼容和归档元数据错误。已试环境事先排除。同一组合只计首个不符原因。`versionConflicts[]` 用 `declared` 和 `available` 对照不相容的声明和被排除的锁内版本。最多列 8 条声明，每条至多 6 个版本。`uncoveredModules` 最多列 32 个已观测到、在本机可检查的兼容组合中均未找到提供者的导入名。若仅缺文件或解释器不兼容，无法判断包是否缺失。以上信息只用于排查，不能授权下载或调整版本。安装报告的 `unavailableVenv` 只记录无法初始化 `venv` 或 `ensurepip` 的 Python 小版本。显式指定解释器或单锁时保留原选择和故障，不自动替换。

先尝试符合上游声明的整套依赖。若已按 `requirements.txt` 中的精确数字版本安装，实测该直接依赖无法导入所需名称，且符合声明的组合都用过或不适用，`--repair` 才可从已审阅的组合中试该包的其他版本。版本范围、排除项、特定构建、项目元数据和其他包的约束仍生效。显式指定单一锁时只验该锁。修复决策中的 `pinChanges[]` 记录 `declared` 与 `installed`。成功复验后，安装快照和单项 YAML 在 `config.pythonPinChanges[]` 保留这一对值。记录依据是同一入口的原声明与通过验收的锁文件，`config.pythonRuntime` 给出实测解释器。

| `issue.kind` | 带回模型的诊断 |
|---|---|
| `missing-module` | 实际缺少的 `module`，累计必需导入和直接依赖另列 |
| `import-api` | 模块和无法导入的 `symbol` |
| `pip-check` | `conflicts[]` 至多 8 条，包含 `owner`、`required` 和 `installed`。缺包时 `installed` 为 `null`，无法解析时列表为空 |
| `venv-setup` | `python` 是无法初始化虚拟环境的 Python 小版本，例如 `3.12`。在本次修复中先排除使用该版本的组合，保留原导入与版本约束 |

`<installation_feedback>` 只提供上次环境、未试过的合格组合及包版本变化。`choices[].python` 来自限定小版本的 CPython 标签，`choices[].pinChanges` 标出允许尝试的精确版本变化。CLI 只接受一个 `choice` 整数，编号从 1 开始。新配置和验收证据仍来自真实安装报告。

### 本轮结果从哪里来

| CLI 返回字段 | 来源和使用范围 |
|---|---|
| `endpoint` | [CLI 从草稿与验收记录计算](../../../cli/commands/create/component-status.ts)。仍在处理时为 `null`，结束时为 `{code, label}`。[四个取值和判据](./04-termination-points.md) |
| `checkFailures` | `create checks` 的脚本校验失败项。含 `reason` 和 `retryArgs`，自动草稿还提供 `target` 和 `entryId`。`generated`、`buildArgs` 只列通过脚本校验的目标 |

两个字段都由 CLI 返回，不写入提案、审阅摘要或发布目录。模型继续按原 Schema 填写功能、四栏评估、提案和检查内容。[5-01](./prompts/step5-review-and-admission/01-host-draft-review-guidance.prompt.md) 负责解释结果与选择恢复动作。

### 提案证据和预检证据

- **提案纠错**　3-02 反馈定位到 `items` 下标、目标 ID、类型和决策。常量与枚举给出 Schema 允许值，主项冲突列出参与项及没有被依赖的项。DSH 依据原文修订，CLI 不代选主项。
- **插件诊断**　4-05 和 5-05 共用自测诊断。首先报告首个失败及可查的源码位置，再列出最多四个其他失败用例和缺失的正反用例。`current_artifacts` 按 `[行号, 源码, ref]` 列出当前模块，`diagnosedLines` 提示优先修改的位置。`ref` 与可选的 `through` 必须来自同一可编辑模块及当前摘要，分别标识连续范围的首行和末行。空白、过长或冻结文件的行不提供引用。CLI 将范围还原为精确原文。普通代码编辑的额度是 24 处，`editLimits` 按实际重复引用数为相应模块增加精确编辑额度。独立检查仍有自己的冻结与修订约定。预检写入文件头时，CLI 将实际报错行还原到原正文。后续提案未能替换当前修订基准时继续提供该基准的原始行引用。只有当前轮允许修改的文件可以提交差异。每个锚点都须唯一且互不重叠，整份提案必须产生实际修改。验收时，已测试过的版本不重复消耗重验轮数。
- **生成反馈**　4-05 每次返工的 `validation.priorAttempts` 按顺序保留本次生成中此前各次的尝试编号、输出格式、是否保留进展和脱敏错误摘要。`validation.error` 给出最近的故障，`current_artifacts` 提供可修改的源码。没有可修改源码时使用 `json`，已有源码时使用 `edits`。连续两份无有效进展，包括第一份源码形成前的封装失败，改用 `complete-source`。五次尝试共享预算，服务中断不算有效提案。
- **返回字段**　5-05 的 `repair_request.independentCheck.resultFieldHints[]` 至多列 4 条。`parent` 是共同的父字段名，`read` 和 `checkLine` 标记独立检查的读取，`written` 是实现写入的字段，`testLine` 标记自测的读取。只比较仍与安装版本一致的代码。没有可核实的失败行、词法绑定不明或相似字段不唯一时省略。字段名只能帮助定位，5-06 的争议裁决与原断言的校验范围保持不变。

- **完整源码**　4-05 和 5-05 按本轮可写范围组装一份输出模板。第 1 块是说明 JSON，第 2 块是 `index.mjs`。可修改自测时才出现第 3 块 `tests.mjs`。每个起止标签独占一行。解析失败会指出未能读取的编号和文件，并沿用已有源码与剩余额度。5-05 前次无效答复的脱敏片段只作诊断，保留独立检查争议的申报方式。CLI 继续核对编号、文件权限、静态源码和重复版本，再做原安装及独立验收。
- **编译进度**　5-05 的 `syntaxModules` 包含模块名、当前静态检查状态（`needs-repair`、`passed` 或未能定位模块时的 `unknown`）及报错位置附近的 `context` 行引用。成功保留的部分修改随 `sameRoundRejections` 进入反馈记录。当前剩余问题由 `remainingSyntax` 给出。静态诊断期间暂不拼接旧安装行号；通过静态检查后再使用原安装诊断定位运行时故障。
- **定位提示**　3-02 的 `catalog_and_bins.sharedRefs` 按可共用的入口列出功能 ID，`binPassageIds` 按 `binRef` 给出候选段落编号。两者均由 CLI 派生，不写进模型提案，也不替代引文校验。
- **函数定位**　3-01 的 `repo_bins.pythonScopes[binRef]` 可提供固定源码中函数的首末行 `first`、`last`（从 1 起，含两端）以及直接调用表达式中能匹配同文件定义的 `callNames`。3-02 的 `catalog_and_bins.pythonScopes[binRef]` 另给出与入口相交的 `entryPassageIds`，以及仅定位到其他定义、未匹配直接调用或实例构造的 `otherPassageIds` 示例（最多 3 条，总数见 `otherPassageCount`）。引文按传入片段从 0 编号。源码摘要不符、定义重名或引文在可见文件中位置不唯一时省略对应提示。定位只帮助核实调用链，不裁剪候选，也不能证明某行实际执行。
- **逐条能力复核**　`create review` 可返回 `pythonCapabilityReviews[]`。`targetId`、`binRef` 与从 0 开始的 `capabilityIndex` 定位目标及能力，`task` 来自该条能力。`path` 和 `sha256` 锁定文件，`selected` 与 `cited` 给出函数名、起止行。只提示引文唯一指向同文件另一项定义、且从入口沿可静态追踪的调用没有到达它的情况。`relation=cited-caller` 表示反向可以追踪到入口，`unresolved` 表示两个方向均未确认。跨文件、回调和动态分派还需核对。检查仅使用冻结内容，不执行仓库代码，不影响审阅摘要、状态或重验次数。
- **提案引用**　`passageId` 指向当前原文列表，从 0 开始。`needId` 只能引用该目标的功能或合并前的子项。程序还原 `sourceRef` 与 `quote` 后再校验。候选身份、版本和工具入口另行核实。可查看 [CLI 复用提案](./contracts/example.proposal.json)和 [MCP 复用提案](./contracts/example.mcp-reuse.json)。
- **配置反馈**　按同一 `configRef` 合并缺声明的目标 `itemIds`，`passageIds` 只列出原文中出现同名变量的候选段落。每个入口分别核对是否直接读取。提示不包含配置值，校验不自动补写 `environment-ref`。
- **预检缺口**　`missingRule` 表示处理规则不足，`missingExecution` 表示缺少不可替代的执行入口。两者都要填写 `operation`，并从已核对的 `needId` 与连续原文 `quote` 中二选一。引文须能在给定片段中定位，长度 6–1,200 字符。引文命中只证明出处，仍需判断缺口是否成立。
- **保存与回查**　4-01 返回上述缺口时，CLI 将类别 `kind`、经脱敏的操作说明 `operation` 和引文位置写入该目标的 `outcomes[].precheckGap`。`sourceRef` 对应冻结材料，`start` 和 `end` 是原文 UTF-16 偏移，包含起点、不含终点。`quoteSha256` 对应这段原文的 UTF-8 字节。读取草稿时重建本目标可见的原文片段并核对位置和摘要。缺口不会改写 `requiredResources`，也不能作为访问服务的授权。
- **准备验收时发现缺口**　5-03 重新设计输入时，若 4-01 返回有原文依据的缺口，`create checks` 返回原稿 `draftId`，并在 `checkFailures[]` 中列明 `target`、`entryId`、`gapDraftId` 和 `precheckGap`。用 `gapDraftId` 查询子稿。批处理核对父子关系、材料、计划和引文后，在候选观察记录保留定位信息，省略模型的操作说明。没有创建新用例或脚本，原稿继续保留。
- **冻结用例的引文**　已有 `ruleEvidence` 时沿用原引文。缺少逐字段引文且有可用索引时，5-03 在 `ruleLookup.byField` 中保存各字段命中的全局段落编号，`passages` 保存去重后的来源和摘要。空数组表示定位阶段没有命中，复算仍要核对完整索引。核验时检查字段与公开输入一致，编号并集与段落清单一致。这些定位信息只用于复核，不能覆盖原用例。
- **工具与声明**　`declarations` 用来描述运行行为。`external-tool.resourceRef` 应对应 `skill.toolRefs`。声明本身不会安装工具，也不会产生可调用入口。

<a id="d-失败后先复核计划"></a>
### 失败后先复核计划

[规则复核](../../../cli/commands/create/paper2plugin/plan-review.ts)只拿到原文、现有步骤和失败字段等必要信息。`repair.history[].review` 记录 `plan`、`implementation` 或 `unclear`。前两种要给出假设、引文、规则和能区分新旧行为的反例。`plan` 只向 3-02 发送 `request`、`reviewed_workflow` 和 `passages`。DSH 返回 `{"steps":[...]}`，CLI 在原目标内校验，拒绝附带字段。若已声明可选接口，只有 `bindings=[]` 且 `uses` 关系和 `external-tool` 声明相符时才算无实际绑定。CLI 保留声明，禁止子稿调用未绑定的工具。`implementation` 沿用全部原计划。两种情况都由 DSH 在 4-02 写正文、4-03 沿用原输入复核。CLI 只对 `## 步骤` 和 `## 输出` 之间的执行内容去重。若仅改说明或自检，反馈给 DSH 重新提案。步骤有变化才进入 5-03 重跑原文件。依据不足时保留原因，停止盲目修改。通过原用例重验后，修订的子稿仍需审阅。

当最后一行明确报告模块缺少属性时，`attempt.failedImport` 写入 `module`、`symbol` 和 `access: "attribute"`。DSH 按 `import-api` 复核上下游已审阅的版本组合。记录不包含原始堆栈、主机路径和解释器的替代拼写建议。

### 复装依赖如何核对

先看 `distribution.reuse.kind`。`github-command` 复用上游发布的命令，按 `paper.json` 核对仓库、提交、子目录、命令名和 `sourceFiles`。断网复装将经过核对的 Git 镜像和 wheel 目录挂为只读，用同一条 `install verify` 安装到空库存。复验程序核对安装、激活、启动、`pip check` 和原依赖声明，再核验提供方回执及构建变更记录。

新复装的源码 Python 命令在 `fresh-inventory.json` 的 `entries[].commandBuild` 保存提交、命令、原清单路径和摘要、提供方回执摘要、依赖摘要、各项变更记录摘要与 `wheelSources`。下载清单记录复装时可用的构建和运行材料，实际环境用 `python` 与 `dependencyDigest` 核对。固定版本只用于复现该次环境，不回写到上游依赖声明。历史验收保留当时的证据。

`wheelLock` 对应通过验收的整组依赖。与[来源清单 Schema](../../../docs/schemas/paper-wheel-sources.schema.json)核对每个 wheel 的版本、平台标签、下载地址、大小和 SHA-256。超出常规大小时须有完整清单并符合[安装上限](../../install/README.md#大文件如何复装)。[候选观察 Schema](../../../docs/schemas/paper-candidate-observations.schema.json)保留失败时的实际约束和缺口。可下载的依赖与外部模型、凭据分别记录，启动成功不能用来推断模型可用。

### 成功安装记录如何交接

上游先于调用方失败时，调用方可能还没有安装报告。下次导出只在原依赖的制品版本、论文、来源摘要、报告和回执均可核对时，将已恢复的依赖写入 `recoveredDependencies`。若调用方没有其他待处理问题，`nextAction` 为 `recheck-caller`。仍保留 candidate，直到完成自己的验收。已存在的安装错误、待补资源和用例问题继续单独反馈。

[依赖来源清单](../../../docs/schemas/paper-wheel-sources.schema.json)里的每条记录对应锁中一个文件。公开文件保留项目、版本、平台标签、固定下载链接、大小和摘要。随附编译扩展用 `build` 记录固定仓库、完整提交、模块名、声明和源码的 SHA-256 以及构建依赖锁摘要。接收方按 `install/pinned_deps/wheels/<filename>` 读取原文件，同时核对 CLI 的源码提交与平台。缺少构建凭据、文件损坏或版本不一致都会停止复装。

[论文组件记录](../domain_resources/README.md)直接使用[正式目录的 YAML 解析器](../../../cli/core/catalog/catalog.ts)和[同一套 QA 判定](../../../cli/core/catalog/entry-qa-policy.ts)。`install/specs/*.yml` 保存通过项的来源、入口、锁与验收证据。批次专有的[交接字段](../../../docs/schemas/paper-install.schema.json#/$defs/handoff)随 `paper-components.json` 保存，`installation` 记录实际配置，`distribution` 关联 YAML 摘要、QA 身份、复现材料和复验回执。`policies/entry-qa-policy.json` 收录有安装观察的入口，包括失败和待配置项。尚未登记的草稿只写明缺口。仓库根目录的发布数据保持独立。

`distribution.reuse.inputs` 指定要交接的条目材料和独立检查。Python 通过 `sourceFiles` 核对固定提交、文件和摘要，`wheelLock` 指向已验收的精确环境。接收方逐项还原同一版本、`requires` 和 `uses` 关系，再执行 `install verify`。原安装报告、用户路径、信任结论和凭据不随材料复制。

未通过项另存到 `observations/candidates.json`。`attempt.location` 只记录能在原版本源码中核对的相对路径和行号。重扫后另一个版本的失败位置放在 `rescan.failedCheck` 下，不能改写原报告。对于没有冻结用例的 Skill，`nextAction` 还区分缺执行入口、缺规则、输入不足及复算分歧。只有当前目标对应的明确诊断才能转向 `review-entrypoint` 或 `review-evidence`。

`importBinding` 只记录固定项目内的 `from module import name` 失败。运行报告、版本、调用行和两个源码文件的摘要要一致。`provider.path` 必须由原有导入根唯一确定。CLI 只读语法树和符号表，`declared` 表示同名顶层声明，`indirect` 提示检查间接、条件或动态导出，`unseen` 表示未见同名声明。该字段只用于排查和 3-02 定向复扫。保持原有安装结果，不自动改写导入或推断发行包。

**启动时缺少输入文件**　`inputBinding` 只记录 `FileNotFoundError` 对应的读取接口、固定仓库版本、报错位置和源码摘要。若能唯一定位路径变量，`declaration` 给出变量名、源码文件、行号和文件摘要。程序不求值、不打开输入文件，也不把观察到的变量名当作授权。直接写在源码里的路径不进入交接记录。修订稿的观察只属于该版本。

当 `inputBinding.reader` 为 `relative-python` 时，`argumentLines` 按顺序列出同一调用传入相对 Python 脚本路径的位置。首行对应实际的 `FileNotFoundError`。后续行只在固定源码中出现，不能据此断定执行过或文件也缺失。复查启动时的工作目录、同一提交中的脚本、相对导入和外部资源。这里只记录行号，不回填路径、不下载或运行脚本。

Python 安装已进入命令启动、路径参数为空时，`attempt.startupCondition` 记为 `unset-path`。同一份报告能在固定版本源码定位唯一配置读取时，再导出 `pathSetting`。其中 `configRef` 是变量名，`line` 是读取行号，`location` 是报错位置，`repositoryRevision` 和 `sourceSha256` 用于核验源码。原生命令另记 `treeSha256`，核对通配符导入时附 `importedSource`。该字段只用于排查。变量值留在本地，授权和重验仍走原流程。详见[候选观察 Schema](../../../docs/schemas/paper-candidate-observations.schema.json)。

`field_diagnostics` 给出当前尚未通过的公开字段路径和问题类别。`previous_field_diagnostics` 只给修订者上一轮仍相关的定位信息。若修复了一个原有子字段，独立复核又定位到另一个原有子字段，可追加一次修订。复算者和实跑者看不到这些信息。具体停止条件见[固定用例复验](./termination-analysis/fixed-cases.md#跨批次继续时还剩几轮)。

## 2. 三份发布文件分别管什么

**用例冻结前的缺口**　5-03 无法核对某项必需结果时，`checkFailures[].resultGap` 保留 `kind`、`criteriaSha256` 和 `missingResults`。先按计划顺序选出该目标的需求，每项依次列出 `output` 和 `success`，从 1 编号。核对要求列表的摘要后，用这些编号回查原文。比如第 2 项对应第一个需求的成功条件。缺依据时 `kind=evidence`，检查字段覆盖不全时 `kind=coverage`。若没有可核实的编号就不填。4-01 重审发现缺规则或执行入口时，`precheckGap` 另指向子稿和原文范围。两类缺口都不会生成预期答案或凭此通过验收。

新制备用例的失败回执 `checkFailures[].casePreparation` 包含 `scope`（草稿、审阅摘要、目标、原文及输入上下文摘要、公开要求摘要和条数）、`failure`、`priorFeedback` 和已完成的 DSH `sessions`。`failure.kind` 为 evidence、coverage、input、entrypoint、calculation、validation 或 interrupted，`requirementIds` 最多保留 64 个公开要求编号，`issues` 仅记录既有独立复核类别，5-03 的 `review` 可附带 `locations`，仅对未通过的字段标出已声明的 `path` 与相应类别允许的 `aspect`。CLI 校验后通过 `field_diagnostics` 传给修订者。`rows[].amount` 表示数组每项的金额字段。摘要中的 `affectedFields` 只列顶层键。`fieldIssues` 记录公开字段复核的 format、condition、scope、evidence 或 invariant，`affectedFields` 记录实际复核涉及的公开字段名。完整的要求缺口继续使用 `resultGap`。中断时另记录 `interruption.kind`、`retryable` 和 `attempts`。`repairs/case-feedback/` 保存最近六条不同的诊断。下次重试完全相同的范围时，5-03 的字段设计会话接收语义诊断的类别、编号和公开字段名。独立原文规则审查仅用要求编号和公开字段名定位问题，完整复核所有要求。可重试中断保留 `repairs/case-preparation/` 下的完整已验证答复，按原请求摘要和会话标识重放。失败回执及成功的 `caseReview` 均可含 `resumedAuthorSessions`，每项须对应本次实际采用的原会话。语义失败会关闭该次准备，后续使用新会话。复算、覆盖复核和实跑仍独立接收其原有材料。此失败回执在未冻结用例时使用，无检查脚本、运行回执或安装资格。

`failure.kind` 为 `calculation` 且存在 `disagreement` 或 `precision` 时，`affectedFields` 记录顶层字段。若分歧能定位到本次公开定义的子字段，`affectedPaths` 最多记录 12 条去重路径，每条至多 240 个字符、6 层，根字段必须在 `affectedFields` 内。数组成员统一写成 `[]`，如 `groups[].count`。路径由 CLI 从实际比较中提取，不包含行号、样本值、预期值或复算者身份。后续字段作者可以在 `prior_preparation_feedback` 中看到这份诊断。独立原文审查只从 `review_focus` 得到要求编号和公开字段位置，覆盖范围保持不变。

**原文定义的必需配置输入**　沿用 needs.input、constraints 与 Skill 的 input、steps、success 契约。原文能够确定配置的作用和运算时，声明调用者必须提供的具体取值、类型、单位及适用范围，并在 gaps 中记录未公布的原实验配置。4-01 及 5-03 验收须提供并核对实际配置值。需要原样复现、核心规则欠缺或依赖真实外部执行时仍记录缺口。已冻结的判据不得通过普通修复修改。

**候选的本地观测**　Python 启动报告定位到模型加载语句时，[候选记录](../../../docs/schemas/paper-candidate-observations.schema.json)用 `modelLoad` 保存加载器、程序版本和来源摘要。引用同一固定项目的常量时，`importedSource` 指向配置文件的相对路径、SHA-256 和行号。只有单一、静态、可核查的标识才会填入 `literal`。模型版本另看 `revision`。即使启动原因暂未分类，也可以保留已核实的加载语句，并继续沿原报错诊断。资源授权和安装回执仍需实际确认。

当 `attempt.startupError` 为 `FileNotFoundError` 时，CLI 将本次安装回执与固定版本、报错行及 `startupFile` 对齐。对可确认的 JSON 配置读取，`configRead` 记录 `repositoryRevision`、`sourceSha256`、`location`、`origin` 与 `fields[]`。`origin` 区分相对工作目录和相对模块目录的读取。每个字段保留 `key`、`location` 和 `sourceSha256`。跨文件追踪要求读入与调用关系唯一。这里不写配置值，不据此推断必填性或访问许可，也不改 `requiredResources`。

路径以当前工作树的 [REPO_PATHS](../../../cli/core/shared/paths.ts) 为准。

| 文件 | 内容 | 校验依据 |
|---|---|---|
| [domain_resources/entry-index.json](../../../domain_resources/entry-index.json) | 发布的领域组件、固定来源、安装定位符与信任等级 | [目录 Schema](../../../docs/schemas/entry-index.schema.json)和 [parseEntryIndex](../../../cli/core/catalog/entry-index.ts) |
| [runtime_controls/inventory.json](../../../runtime_controls/inventory.json) | 论文机制插件的实现、角色、安装和验收证据 | [发布程序](../../../cli/scripts/release-staging.mjs)与[本地核对草案](./contracts/paper-plugin-inventory.schema.json) |
| [domain_resources/policies/entry-qa-policy.json](../../../domain_resources/policies/entry-qa-policy.json) | 按组件版本身份保存安装、启动观察和资格决定 | [QA 解析器](../../../cli/core/catalog/entry-qa-policy.ts)与[共用 QA Schema](../../../docs/schemas/entry-qa-policy.schema.json) |

用户库存遵循 [user-inventory.schema.json](../../../docs/schemas/user-inventory.schema.json) 和[库存解析器](../../../cli/core/catalog/user-inventory.ts)。本地创建组件不会自动写上表的三份文件。目录中的基础插件与论文机制插件按来源分流，不能仅凭 `type=dsh-plugin` 决定发布位置。

**领域目录**　每行至少核对 `schema_version / id / type / provider / component_id / name / description / source / selection / source_name / evidence / categories / trust / install / popularity / mcp_inventory`。适用时带 `support` 或 `harness`。来源绑定仓库和完整 Git 提交。`install` 来自受支持的结构化定位符，`source_name` 指向实际命令或工具。MCP 按工具计数。程序计算索引计数与 `provenance`，再用 [`parseEntryIndex`](../../../cli/core/catalog/entry-index.ts)验证唯一性、顺序和摘要。

**已验收失败的插件修订**　核对父稿的安装报告、修复摘要和原检查后，保留原 routingPlan、功能 ID、来源与工具绑定，直接生成修订后的实现和自测。新稿按冻结原检查与剩余重验额度继续验收。原安装报告明确失败于插件自身预检或自测时，可以只修正自测，原独立检查仍保持冻结并实际执行。List1 自动发现和 List2 机制路径共用此准入规则。

**论文机制清单**　仅对满足该发布格式的论文 Plugin 生成。`source` 绑定论文编号、标题、URL 和 PDF 哈希，`details.harness` 绑定角色和经审核的替换声明。`locator` 定位实现与清单，`installation` 绑定实际制品，`evidence` 绑定准入版本、报告、冻结检查和会话回放。缺少论文 PDF 或只有网页来源时，保留本地证据并报告发布条件不足。不能伪造论文编号或哈希来满足格式。

**QA 策略**　`schemaVersion = 1`，`records` 的键由 [`entryQaIdentity`](../../../cli/core/catalog/entry-qa-policy.ts) 对解析后的条目计算。输入顺序为规范化仓库、revision、type、componentId、sourceName 或 name、selection 或 null。值包含 `stableId / status / observedAt / verificationMode / installation / startup / evidenceSha256 / eligible`。显示名、Entry ID 或证据摘要单独都不能充当身份键。

- 常规资格要求 `status=installed`、`verificationMode=startup`，安装与启动分别为 `passed` 或 `not-applicable`。
- 需要用户凭据的特例仍要求实际安装通过、`status=installed`、`verificationMode` 为 `installation` 或 `startup`、`startup=requires-credentials`。正式条目还需声明环境变量引用和 `configure` 安装状态。启动仍未实测通过。
- [`applyEntryQaPolicy`](../../../cli/core/catalog/entry-qa-policy.ts)撤销缺少当前资格的正式状态，不凭一条有资格的记录自动提升候选。更换版本后重新计算键，旧观察不可复用。

## 3. 为独立安全审查准备材料

| 阶段 | 已有内容或建议 | 谁写入 |
|---|---|---|
| 提案时 | `declarations[]` 和 `gaps` 记录环境变量引用、网络服务、文件读写、子进程、宿主挂载、外部工具和数据流。空声明只表示没有提取到信息 | 模型提供带原文依据的线索，禁止记录凭据值和患者数据 |
| 自动生成成功后 | [复合草稿](../../../cli/commands/create/entry-add-auto.ts)已为新建制品写入 `outcomes[].review`，记录 `itemId`、内容、来源快照、依赖与声明的摘要，状态为 `not-assessed` | 生成器保存待审材料。审查人、审查时间和政策摘要此时为空 |
| 核对实物 | [securityReviewInputs](../../../cli/core/catalog/entry-inventory-v1-adapter.ts)已有 `source / distribution / runtime_declarations / tool_interface / missing_evidence` 等字段，初始 `assessment_status=not-assessed` | 目录适配器从实际材料整理。检查缺失的引用、指纹及未覆盖的行为 |
| 独立复核建议 | 对照冻结材料、已审阅提案、实际制品和绑定版本。需要复查时记录 `findings[]` 的 `itemId / sourceRef / issue / requiredEvidence` | 此项是待接入的审查设计，未加入 19 份运行提示词。没有发现问题也不自动批准 |
| 审查结论建议 | [security-review.schema.json](./contracts/security-review.schema.json)将目标与内容、来源、依赖和声明摘要绑定。另记审查者、时间、政策版本、证据及未解决问题 | 由独立审查者记录。任一绑定内容或政策改变后重新评估 |

拟议审查状态 `not-assessed / needs-review / blocked / approved` 只用于审查记录，不改变组件的两种状态。工程通过、目录 QA、独立安全审查和科学有效性分别记录。可参考 [QC Kit](../../../integrations/qc-kit/README.zh.md) 和[论文清单转换器](../../../integrations/qc-kit/overlay/security/scripts/convert_paper_plugin_inventory.py)。缺失原始制品时需标明哪些摘要无法重算。

## 4. 图谱接入

<a id="graph-snapshot"></a>
### 生成和复核快照

`create build` 对已有组件的论文或仓库草稿生成 [`graph`](../../../docs/schemas/paper-graph.schema.json)。需要重算时用 `sagemed-cli create review --draft ID --graph`。复核读取当前用户库存，保存过的批量快照仍对应原来的验收时点。`graphError` 单列准备失败的原因，组件资格沿用实际验收结果。

| 字段 | 来源与用途 |
|---|---|
| `draftId`、`reviewDigest`、`digest` | 绑定草稿、审阅版本和快照内容。核对 `digest` 时去掉该字段，用 `snapshotDigest` 重算 |
| `nodes[]` | 关联计划目标、功能、组件 ID、版本、来源、必需资源和证据。新建项的 `installationStatus` 来自用户库存，复用项未另行登记时为 `null`。`runStatus` 是当前方案里的可用性 |
| `nodes[].pythonProject` | 源码生成的 Python CLI 记录 `entry`、导入根目录 `root`、`files[].path`、`files[].sha256` 和 `missing`。路径相对仓库根目录，清单含入口和实际收集的本地模块。缺文件时向 `reviewGaps` 加入 `missing-python-source:<entryId>`，该快照暂不能送审 |
| `nodes[].pythonProject.files` | 入口仍为 `.py`。清单还可包含最多 8 个同提交的 JSON 标签字典，每个不超过 16 KiB。文件按仓库相对路径和内容摘要绑定，只读安装。新增文件需要重审。 |
| `entries[].config.pythonCacheFiles` | [安装记录](../../../docs/schemas/paper-install.schema.json)中与本地授权对应的 `ref`、`name`、`sha256`。变量名须在 `pythonGrantedRefs` 中。只记录实际向探测提供的缓存文件，不导出路径、变量值和使用权限。 |
| `nodes[].pythonProject.srcRoot` | 可选的额外源码导入目录。包外入口需有项目清单和唯一匹配的同项目 `src`。包内入口需有完整源码树、顶层包初始化文件，以及无同名冲突的绝对导入和相邻子包文件。始终保留原入口和包初始化逻辑。图谱和安装端均核对已列路径。 |
| `nodes[].pythonProject.supportRoots` | 同一提交里有静态证据的额外导入目录。与入口目录、`srcRoot` 一起校验，不允许主机绝对路径。复扫补入的模块在修订依据 `addedBindings` 中标明对应调用点和符号 |
| `nodes[].pythonProject.dependencies` | 未解析到仓内 Python 文件的模块和导入范围。上游明确声明时记录 `declaration.file`、`sha256`、`requirement`。仓内模块列在 `files`。`bytecodePath` 标记缓存线索，`cythonSourcePath` 标记唯一同名的 Cython 源文件。两者仅用于排查，不授权运行构建脚本或安装同名包 |
| `nodes[].pythonProject.guardedMissing` | 完整源码树中确实不存在且导入异常有回退路径的可选模块。安装仍须实测 |
| `nodes[].pythonProject.startupDirectories` | 从源码重新核对空目录。允许模块同级、源文件祖先目录下的缓存叶子，或独立日志目录的同级目录树中显式且可重复创建的空目录。拒绝越界、链接、模块覆盖和预置内容 |
| `nodes[].pythonProject.startupLogDirectories` | 固定源码同时声明建目录和日志输出时才允许。每次调用使用独立临时副本，退出前验证所有模块摘要，只允许在指定日志目录产生 `.txt` 或 `.log` 文件，随后删除副本 |
| `nodes[].pythonProject.importArgumentReaders` | 扫描发现导入时解析进程参数的依赖模块。路径须在已固定的 Python 文件清单中，不能是入口本身。函数和方法单独解析调用参数。复扫新增的路径随 `newArgumentReaders` 交给 DSH 复核 |
| `nodes[].pythonProject.functionPrefix` | 单文件函数名 `name`、函数边界 `firstLine` 和 `lastLine`、顶层读取失败行 `inputLine`、实际选中行的 `sha256`。读取发生在函数之后时，从文件开头加载。读取发生在函数之前时，必须满足 `inputLine < importLine < firstLine`，只加载 `importLine` 到 `lastLine`，另验独立输入输出用例。每次核对完整源码和所选范围 |
| `source_review.directoryCreation` | 3-02 定向修订提示词使用。报错帧和已审阅的源码、行号以及新增目录能唯一匹配时，提供 `path` 与 `kind`。DSH 决定是否重取同一提交的目录清单，CLI 重跑隔离安装 |
| `nodes[].missingPythonModules` | 启动失败后识别的模块名。与需要配置的环境变量、缺失源码分开处理 |
| `nodes[].pythonSourceReview` | 已有本地源码缺口或导入冲突的证据，先查固定提交和导出符号 |
| `nodes[].pythonStartupFile`、`nodes[].pythonStartupConfigRefs` | 前者记录启动时缺少的相对文件名。模型文件只记能和失败行字面量对应的裸文件名。后者记录启动或调用中明确指出的配置名，以及从启动失败对应的固定配置声明中核对出的环境变量名。`components[]` 沿用同名字段，供 `nextActions` 给出复验提示。记录缺口不会授权安装或加载文件 |
| `nodes[].pythonStartupCondition` | 启动报告可核对的原因类别。候选观察用 `attempt.startupCondition` 和 `attempt.location` 记录类别和源码行。即便已定位到读取操作，也不从报错猜测文件内容、环境变量的值或依赖包名 |
| `nodes[].pythonCheck` | 只在实际执行用例后出现。记录策略摘要、逐例输入和预期摘要、可解析的实际结果摘要以及核对结论，失败即停止本组 |
| `implementations`、`capabilities`、`relations`、`unresolved`、`references` | 复用能力注册表 Schema。新建项保留实现、能力和关系。复用或外部指向的已有项保留精确引用，无法解析的关系列入 `unresolved` |
| `interfaces`、`nodes[].interface` | Python 从固定源码提取签名、参数、必填性、返回注解和引文。实例方法区分 `/init/参数` 与 `/args/参数`，每个字段引用对应签名。函数通过 `--json` 调用。Skill 保留工作流输入输出、调用绑定和完成条件。缺少可信声明时显式标记 `partial` 或 `missing` |
| `jointCheck`、`reviewGaps`、`readyForReview` | 安装通过但合装冲突或必需工具不可见时，保留单项 `formal`、本轮 `candidate` 和冲突证据。需要交付完成、联合检查通过或不适用、新建项有正式资格与回执、引用能解析，才可送审 |

[候选记录](../domain_resources/observations/candidates.json)中，`pendingDependencies` 是直接未通过的版本，`pendingRootDependencies` 沿必需关系追到优先修复的入口，两者都不替换原绑定。`rescan.failedCheck` 标明新制品的独立失败证据。`rescan.preview` 表示另一个拟议入口经过的检查，不授予原命令安装资格。启动缺口只记录可核对的相对文件名或变量名，禁止回填配置值。

构建和复核在输出前调用[同一个校验器](../../../cli/core/graph/paper-graph-schema.ts)，按 JSON Schema Draft 2020-12 检查结构并重新计算摘要。Python 文件路径必须唯一，清单须包含入口。批量报告读取 `graph-<digest>.json` 时再次校验，另核对草稿和审阅摘要。单项安装通过与本次组合可用分别记录。

缺少外部包时可在本机补充后重验。若 `missing` 记录的是仓库源码缺口，需要重新读取提交、审阅并构建。详见 [Python 仓库接入流程](./README.md#python-cli)。

`readyForReview=true` 表示可交给维护者审阅。接口完整度、安全审查、执行效果和正式发布另行核对。此过程不改动 `entry-index.json`、`runtime_controls/inventory.json`、`entry-qa-policy.json` 或正式图谱。快照可能含源码，按本地审阅材料保管。

### 4.1 用户库存与领域图谱

| 目标 | 生成时准备 | 入库或发布时处理 |
|---|---|---|
| [语义行](../../../docs/schemas/entry.schema.json) | 每项能力有 `domain / subdomain / task / inputs / outputs / database` 和证据，输入输出用 `type` 与可选 `format` | 校对[领域词表](../../../domain_resources/semantics/taxonomy-v1.json)，将证据单独归档，去掉草案专用字段后写入既有结构。未知值留待复核 |
| [能力注册表](../../../docs/schemas/capability-registry.schema.json) | 声明能力和引用，给出必要条件 | [库存投影](../../../cli/core/catalog/user-inventory.ts)派生 `provides`。生成的出边只允许 `uses` 或 `requires`。`requires` 必须有条件，目标是可解析的精确 Entry ID |
| [接口契约](../../../docs/schemas/interface-contracts.schema.json) | 声明输入输出、缺失参数、外部接口和正反例 | 从固定材料提取参数类型、是否必需和证据。缺字段保留 `partial` 或 `missing`。程序计算 `contractDigest` |
| [组件关系](../../../docs/schemas/component-relations.schema.json)、[关系证据](../../../docs/schemas/relation-evidence.schema.json) | 给出引用目标、适用条件和原文，不给正式边 ID | 经独立判定和证据重放后方可产生 `composes_with / alternative_to / contains` 等关系。仅有相似描述或相同文件格式时不连边 |

**关系解析例子**　草稿中 `item:export` 指向计划内的 CLI。若它是复用项，取对应 `catalog:1` 的正式版本。若它是新建项，则等待登记和验收后解析。将 `targetRef` 转换成 `to`，用 `sourceRef` 从冻结副本取回证据原文，由程序组装 `evidence.source/content/quote` 和实际目标版本。保留引文，校验条件，再交给[用户关系解析器](../../../cli/core/catalog/user-inventory.ts)。引用失效或版本变化时转为待复核，不能按名称自动改指其他组件。

### 4.2 论文机制图谱

[论文机制投影](../../../cli/core/graph/paper-plugin-graph/registry.ts)还会检查来源、角色、正式准入和报告哈希。符合要求的未分类能力可映射为 `agent-harness` 与对应角色。按现有[关系构造器](../../../cli/core/graph/paper-plugin-graph/publication.ts)生成两种声明关系。

- `provides` 从论文 Plugin 指向其能力。
- `alternative_to` 从被替换的原生机制指向论文 Plugin，须存在明确的 `harness.replaces`、原生目标及固定版本。相同角色不能直接推出替换关系。

声明边保持 `observed=false` 或 `runtimeVerified=false`。模型分析增量另按[实现版本、报告、代码和清单哈希](../../../cli/core/graph/paper-plugin-graph/model-sources.ts)核验。不能把本地草稿直接追加到 `graph/relations/paper-plugin-*.json`。维护者负责建图和发布，仓库现有[读取与校验模块](../../../cli/core/graph/paper-plugin-graph/README.zh.md)负责核对已发布内容。

## 5. 当前核对结果

2026-12-16 用[原批次](../runs/d01-trajectory-20261215T1312Z/README.md)保留的 53 份带联合验收记录的构建结果回放，覆盖 118 个新建组件。53 份快照均通过构建和批处理共用的 Schema 与摘要校验，其中 1 份满足本轮完整交付和送审条件。4 个组件的单项资格为 `formal`，本次组合中仍为 `candidate`。涉及的 3 份构建均保留了冲突或工具缺失证据，未标为可送审。此次回放使用留存记录，没有重新运行模型或重装这 118 个组件。

2026-12-15 在 `refactor/repo-reorganization` 分支核对。下表记录目录、语义和证据文件的结构与摘要校验，不代表重新安装上游组件、完成独立安全评审或发布图谱。

| 核对范围 | 结果 |
|---|---|
| 提案与本地草案 | 两份运行 Schema 和三份核对草案通过 Draft 2020-12 元 Schema 检查。两份复用示例通过正式提案 Schema |
| 领域目录与 QA | CLI 解析出 9,916 个唯一身份和 9,916 条 QA，按身份全部匹配。应用 QA 后等级不变，9,742 个 formal、174 个 candidate |
| 论文机制清单与 QA | 432 条论文机制记录和 9,916 条 QA 通过各自的本地草案结构检查 |
| 正式目录、语义与证据 | 9,916 个目录条目、9,903 行语义记录及 4 组支持策略均通过正式 Schema。核对了 4 份配置、4 份安装观察和 8 份关联文件的摘要 |

### 证据路径和身份

[目录 Schema](../../../docs/schemas/entry-index.schema.json)、[语义行 Schema](../../../docs/schemas/entry.schema.json)、[支持策略 Schema](../../../docs/schemas/entry-support.schema.json) 与 [CLI 读取器](../../../cli/core/catalog/entry-support.ts) 采用同一套路径。`configuration` 指向 `domain_resources/policies/dev/evidence/configuration/`，`installationObservation` 指向同一根目录下的 `installations/`。安装观察引用 `installations/evidence/` 下的原始回执和命令记录。旧路径直接拒绝。

支持策略 Schema 校验 [overrides.json](../../../domain_resources/policies/dev/overrides.json) 中的 `support` 对象，外层版本由 CLI 校验。17 个目录条目和 23 行语义记录带有支持引用。多出的 6 行保留原安装入口的历史证据。只有组件、仓库、版本和安装入口均匹配时，当前目录才能使用相应记录。不能按行数差异删除条目，也不能把旧入口的安装观察转用到新入口。

[回归测试](../../../cli/tests/test-entry-support.mjs)逐项检查当前数据、摘要和不合法的路径。在仓库根目录运行 `node --import tsx --test cli/tests/test-entry-support.mjs`。

<details>
<summary>历史记录　去重、资格同步与早期验收</summary>

**目录与 QA 一致性**　重组工作树中 9,916 个目录身份各有一条 QA 记录。对原先移除的 799 条 Skill 逐一复核后，恢复了 283 条独立记录及原始 QA，保留 516 条去重决定。仍按现用 ID 精确查找，不提供旧 ID 跳转。

**如何判重**　先固定仓库和完整提交，再比较目录树、脚本、配套文件及可执行位。按 CLI 实际解析规则核对调用名称、模型调用限制、工具声明、运行依赖和输入输出。不能仅凭同名目录、正文相似度或共享的 QA 证据摘要合并。恢复时按原始身份读取证据，保留原始观测时间。

**资格同步**　依据 `main` 的提交 `c94f788aa468d8800ab37df259beb53553b7122d`，采用 2026-12-11 的安装失败记录，将 `jaechang-hits/SciAgent-Skills` 固定版本的 158 个 Skill 转为 Candidate（`eligible: false`）。保留来源、版本和证据，未重新执行上游安装。恢复后有 9,742 个 Formal 和 174 个 Candidate，所有现用身份的 QA 记录与该提交一致。

早期核对还包括提案反例、432 份插件清单及 2,160 项关联文件哈希。本次没有重新核对这些文件哈希或重跑上游安装。

</details>

若 5-04 盲评仍未定位规则或步骤问题，开放式任务根据已保存的独立验收意见归纳失败类型，固定用例由独立审查者核对公开输入、实际返回值和原文。两种方式均只向后续盲评传入原要求 ID 与问题类别，参考答案留在本地。按原文确认可修订的规则，缺输入、资源或原文规则时记录缺项。新一轮修订保留前轮反馈摘要及已冻结的用例。

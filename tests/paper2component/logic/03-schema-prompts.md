<!-- LOCKED: false -->

# 03　从生成提案到安全审查和图谱接入

[五步总流程](./README.md) · [目标分流与验收](./01-target-routing.md) · [结构化提示词](./prompts/README.md) · [四个终点](./04-termination-points.md)

**本地生成、工程验收和目录发布分别记录。** CLI 可以把提案变成用户草稿和本地组件。维护者发布时还要核对来源、身份、QA 记录和所需审查材料。模型不能自行授予发布资格，也不能写入正式目录。

## 1. CLI 当前使用哪些输入输出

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

[五步字段对应表](./prompts/README.md#五步如何传递数据)说明每个字段由谁生成。3-02 模型响应仍须含非空 `items`。四栏均无选项时 CLI 直接创建空目标计划，原始 `needs` 和 `typeAssessments` 全部保留。`routingPlan.pending` 按功能 ID 记录未完成项。`routingPlan.planningIssues[]` 仅在隔离局部规划冲突时出现，包含 `functionId` 和 `reason`，由 CLI 计算。模型不得填写这些结果字段。

4-01 发现两例输入相同时，CLI 保留格式已通过的 `fixed_normal` 并仅请求 `boundary.omit / expected`。CLI 从正常输入中删除这一个唯一片段，确保仍有可用输入。4-02 返回 `description / steps / positive / negative`。每步固定 `action / calls / result / failure`，同一步每个已绑定引用至多一次，整份工作流覆盖全部已绑定引用。工具名称和版本由 CLI 写入，4-03 复核最终正文。

### 运行资源

[生成提案](../../../docs/schemas/generation-proposal.schema.json)和[用户库存](../../../docs/schemas/user-inventory.schema.json)共用 `requiredResources[]` 的字段约定。每个组件最多 32 项，只记录配置名。不要在提案、正文和验收结果中提供路径、服务地址、密钥或文件内容。

| 字段 | 含义 |
|---|---|
| `type` | `model` 模型文件、`dataset` 数据集、`knowledge-base` 知识库、`service` 服务配置、`software` 可执行文件 |
| `name` | 资源的可读名称。服务只声明了配置名时可用该名称标识 |
| `required` | 必需项为 `true`。可选资源缺失时继续验收主流程 |
| `configRef` | 接口实际使用的环境变量名，2 至 128 个字符，大写字母开头，其余限大写字母、数字及下划线。在同一组件中唯一 |

1. **提案**　1-02 在 `constraints` 保留真实依赖。2-01 和 3-01 在 `reason` 交代入口及资源依据。3-02 仅在 `generate` 项声明直接依赖，`declarations` 中的 `environment-ref` 引文必须包含完整变量名。复用项沿用目录事实，`skip` 没有资源声明。不得凭模型名生成配置入口。
2. **生成**　CLI 沿 `requires` 合并资源。同一配置名只保留一次，必需优先，类型冲突时停止该项。`uses` 不传播前置条件。有效声明随 `outcomes`、Entry、`paper.json` 和用户库存 `raw` 保存，纳入制品版本及审阅摘要。Skill 的外部调用仍须绑定真实工具。
3. **验收**　[本机检查](../../../cli/core/catalog/required-resources.ts)读取配置。前三类要求可读文件或目录的绝对路径，软件要求可执行文件，拒绝上级路径和符号链接。服务先检查非空，再按安装器与原验收契约核验。检查路径不能证明权重内容、服务可用性或任务效果。
4. **结果**　只有本次缺少已知必需项时，CLI 才在 `components[]` 中返回 `missingResources`。安装器在启动前新发现的必需配置也能列出，仅转发的可选环境变量不计入。`review` 读取上次结果，`build` 检查当前环境。配置恢复后沿用独立检查与原制品，按原验收条件判断是否达到 `formal`。

### 依赖状态如何影响调用方

`components[].status` 复用目录的 [EntryTrust](../../../cli/core/catalog/entry-index.ts)，只取 `candidate` 或 `formal`。`componentCounts` 只统计这两项。制品和复用 ID 从待审阅起计入 `candidateEntryIds`，确认前不写入库存。通过验收后计入 `formalEntryIds` 和 `usableEntryIds`。没有制品或复用 ID 的目标只记生成缺口。

**原因决定下一步。** `reason` 说明组件等待什么。`admissions[].available=false` 表示单项未通过。仅复用身份或制品核对不符时记录 `admissions[].requiresRevision=true`。绑定不符、已核实的同名冲突和依赖这些目标的必需调用方都保持 `candidate`，`components[].revisionTarget` 指向需修订的目标 ID。按 `nextActions` 选择对应动作。修订原目标时同步处理依赖它的调用方，独立目标继续。

`jointCheck` 保存联合验收记录。`bindings[].required=true` 且 `hostVisible=false` 表示必需工具在本次探测中不可见。探测完成后按 `owner` 定位受影响的调用方。启动中断时参与该检查的组件待重验。`conflicts` 列出已确认的名称或替换冲突。可用性以 `usableEntryIds` 为准。

### 批处理保存哪些数据

[批量调用](../../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证)复用单篇 CLI 的输入、审阅摘要与验收回执。下面这些文件由调度程序写入，模型不填写进度或验收结果。

| 文件 | 如何使用 |
|---|---|
| `batch.json`、`quota.json` | 固定清单摘要、库存和模型设置。共享并发名额、限流等待期与已报告的 Token 用量。 |
| 每篇的 `source.json`、`generate.output.json` | 记录 PDF 和提取文本的摘要，保存当前草稿。发生定向修订时以子稿为准。 |
| `checks/`、`generate.json` | 按目标冻结用例、独立脚本和各自摘要。`--paper-cases` 将功能和原文、正常与边界输入交给 5-03 制定断言，实跑只传输入和字段要求。 |
| `summary.json` 中的 `reviewQueue` → `approved.json` | 审阅者逐项选择 `number`、`draftId`、`digest`、`checksSha256` 组成的完整对象。验收前重新核对草稿、清单和文件。 |
| `validate.output.json`、`validate.json` | 保存验收原始结果和摘要。生成与验收按阶段记录 `attempt`、`finishedAt`、`retryable`。只有同一份审批的验收结果才能用于汇总。 |
| `graph-<digest>.json` | 保存本次构建的图谱快照。`validate.json` 保存 `graphDigest` 和 `graphReadyForReview`。汇总时核对文件摘要、草稿和审阅版本 |
| `summary.json` | `byType` 统计新建和复用次数，`uniqueGenerated` 与 `uniqueFormalGenerated` 按入口 ID 去重。`coverage` 按功能 ID 回查主项，`tasks` 区分适用、实际执行和通过。 |

### 本轮结果从哪里来

| CLI 返回字段 | 来源和使用范围 |
|---|---|
| `endpoint` | [CLI 从草稿与验收记录计算](../../../cli/commands/create/component-status.ts)。仍在处理时为 `null`，结束时为 `{code, label}`。[四个取值和判据](./04-termination-points.md) |
| `checkFailures` | `create checks` 的脚本校验失败项。含 `reason` 和 `retryArgs`，自动草稿还提供 `target` 和 `entryId`。`generated`、`buildArgs` 只列通过脚本校验的目标 |

两个字段都由 CLI 返回，不写入提案、审阅摘要或发布目录。模型继续按原 Schema 填写功能、四栏评估、提案和检查内容。[5-01](./prompts/step5-review-and-admission/01-host-draft-review-guidance.prompt.md) 负责解释结果与选择恢复动作。

### 提案证据和预检证据

- **提案引用**　`passageId` 指向当前原文列表，从 0 开始。`needId` 只能引用该目标的功能或合并前的子项。程序还原 `sourceRef` 与 `quote` 后再校验。候选身份、版本和工具入口另行核实。可查看 [CLI 复用提案](./contracts/example.proposal.json)和 [MCP 复用提案](./contracts/example.mcp-reuse.json)。
- **预检缺口**　`missingRule` 表示处理规则不足，`missingExecution` 表示缺少不可替代的执行入口。两者都要填写 `operation`，并从已核对的 `needId` 与连续原文 `quote` 中二选一。引文须能在给定片段中定位，长度 6–1,200 字符。引文命中只证明出处，仍需判断缺口是否成立。
- **工具与声明**　`declarations` 用来描述运行行为。`external-tool.resourceRef` 应对应 `skill.toolRefs`。声明本身不会安装工具，也不会产生可调用入口。

<a id="d-失败后先复核计划"></a>
### 失败后先复核计划

[规则复核](../../../cli/commands/create/paper2plugin/plan-review.ts)只拿到原文、现有步骤和失败字段等必要信息。`repair.history[].review` 记录 `plan`、`implementation` 或 `unclear`。前两种要给出假设、引文、规则和能区分新旧行为的反例。依据不足时保留原因，停止盲目修改。通过原用例重验后，修订的子稿仍需审阅。

## 2. 三份发布文件分别管什么

路径以当前工作树的 [REPO_PATHS](../../../cli/core/shared/paths.ts) 为准。

| 文件 | 内容 | 校验依据 |
|---|---|---|
| [domain_resources/entry-index.json](../../../domain_resources/entry-index.json) | 发布的领域组件、固定来源、安装定位符与信任等级 | [目录 Schema](../../../docs/schemas/entry-index.schema.json)和 [parseEntryIndex](../../../cli/core/catalog/entry-index.ts) |
| [runtime_controls/inventory.json](../../../runtime_controls/inventory.json) | 论文机制插件的实现、角色、安装和验收证据 | [发布程序](../../../cli/scripts/release-staging.mjs)与[本地核对草案](./contracts/paper-plugin-inventory.schema.json) |
| [domain_resources/policies/entry-qa-policy.json](../../../domain_resources/policies/entry-qa-policy.json) | 按组件版本身份保存安装、启动观察和资格决定 | [QA 解析器](../../../cli/core/catalog/entry-qa-policy.ts)与[本地核对草案](./contracts/entry-qa-policy.schema.json) |

用户库存遵循 [user-inventory.schema.json](../../../docs/schemas/user-inventory.schema.json) 和[库存解析器](../../../cli/core/catalog/user-inventory.ts)。本地创建组件不会自动写上表的三份文件。目录中的基础插件与论文机制插件按来源分流，不能仅凭 `type=dsh-plugin` 决定发布位置。

**领域目录**　每行至少核对 `schema_version / id / type / provider / component_id / name / description / source / selection / source_name / evidence / categories / trust / install / popularity / mcp_inventory`。适用时带 `support` 或 `harness`。来源绑定仓库和完整 Git 提交。`install` 来自受支持的结构化定位符，`source_name` 指向实际命令或工具。MCP 按工具计数。程序计算索引计数与 `provenance`，再用 [`parseEntryIndex`](../../../cli/core/catalog/entry-index.ts)验证唯一性、顺序和摘要。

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
| `implementations`、`capabilities`、`relations`、`unresolved`、`references` | 复用能力注册表 Schema。新建项保留实现、能力和关系。复用或外部指向的已有项保留精确引用，无法解析的关系列入 `unresolved` |
| `interfaces`、`nodes[].interface` | Python 从固定源码提取签名、参数、必填性、返回注解和引文。函数通过 `--json` 调用。Skill 保留工作流输入输出、调用绑定和完成条件。缺少可信声明时显式标记 `partial` 或 `missing` |
| `jointCheck`、`reviewGaps`、`readyForReview` | 安装通过但合装冲突或必需工具不可见时，保留单项 `formal`、本轮 `candidate` 和冲突证据。需要交付完成、联合检查通过或不适用、新建项有正式资格与回执、引用能解析，才可送审 |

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

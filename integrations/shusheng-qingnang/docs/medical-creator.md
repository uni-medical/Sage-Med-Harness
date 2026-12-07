# 书生·青囊医学创造：实现与验收说明

新实验采用 RSI v3 评分与原生闭环：有效性与质量分离，开放任务先校准真实评分器，重复方向不一致记为证据不足。旧协议按其冻结规则读取。

源码包版本以 `package.json` 为准；具体安装与 Host 加载状态应读取运行时回执，不能仅凭源码版本判断。RSI v2 执行协议 支持独立出题、评分器校准、重复矩阵、候选审查及接受版选择；审查修复 补齐产物修复、评审输入与中断回执边界，真实任务修复 衔接执行工作区与原生权限并明确等待反馈。旧合同结果保留。早期修复见[启动、执行与恢复状态说明](release-0.9.5.md)。下述工作台与智能体库设计始于 0.5.1，保留既有 CLI、preset 与控制器。包名、面板、API、Profile 存储命名空间均独立于原插件。保留 0.4.0-alpha2.2 的原生工厂插槽修复。

## 创建、使用与优化

- create默认mode=build，可只给spec，不需要测试任务或评价器；安装后可run_task试用，也可直接publish请求保存。build模式拒绝evaluate，不会偷开基线。
- 本地计算、聚合和报表直接用 `spec.tools: ["files", "shell"]` 装配原生文件工具和当前平台的 PowerShell 或 Bash，在试用的任务目录执行脚本并核对结果。也支持 `file-search`、`todo` 和完整原生模块 ID。遇到具体缺口时先查安装或预检回执，再用 `cordis_inspect_list` / `cordis_inspect_query` 核对当前 Host，必要时定点读源码。自定义工具继续通过原生 Schema 预检和真实文件试跑。
- 试用子会话负责执行和核对最终文件。普通文本和表格可从脚本标准输出取计算值，再用原生文件工具落盘。创造者通过 `run_task` 回执交付结果，证据缺失、相互矛盾、文件变化或用户要求独立复核时定点补查。
- 交付回执的 `no-checker-declared` 表示观察到文件、预设未声明正式检查器。已声明且待完成的检查列在 `needs-review`；任务实际执行的自检由工具轨迹记录。
- 普通文件试用可从 Shell 返回 `task-file-self-check`，包含所查文件的相对路径、SHA-256 和逐项布尔结果。`run_task` 的 `handoff` 提供 Host 核对过的文件版本和自检范围。与落盘字节一致的自检可直接交接。证据冲突、文件变更、缺项或需要独立复核时补查具体项。正式 `artifactChecks` 继续独立报告。
- 新交付检查器声明 {tool,pathField,passField,requiredCriteria?}，只收任务相对路径。用 task.readArtifact 读原字节并计算 artifactSha256，与布尔结果、必需判据一并返回。Host 按路径及落盘字节核对，旧文本检查器的 inputField 继续可读。文件校验结论随文件变化失效，不代表任务整体质量。
- 保存资格是版本已安装且实际配置可核验，不是通过基线。证据独立显示：已安装·未评测、已试用·未评测、基线检查通过、同批任务对比通过。保存仍必须用户点击确认。
- 用户要求修改时build可stage新版本，不覆盖已保存版本、不宣称已证明提升。明确要求比较或迭代时，start_optimization从版本复制独立实验并保留费用声明；任务与原版本不就地改写。从零优化须显式create(mode=optimize)。
- 旧实验保留冻结合同，仍可保存其中已安装但未评测的版本；不追溯改分或迁移合同。付费执行授权不因保存而获得，审批失败不阻塞请求保存。
- 设计对标：Biomni的自然语言任务入口（https://github.com/snap-stanford/Biomni）；LangSmith分开任务记录、数据集与比较实验（https://docs.langchain.com/langsmith/evaluation-types）；Anthropic强调真实结果、评分器校准与人工查看轨迹（https://www.anthropic.com/research/demystifying-evals-for-ai-agents）。这些资料支持产品分层；build/optimize与保存解耦是本项目设计，不宣称参考产品使用了相同实现。

## 装配生态组件

已有能力足够时可以直接创建或试用。选中生态组件后，创造者通过 `med_cli` 调用 `sagemed-cli metaharness install <entryId> --dry-run --json`。检查该 Entry 的适配范围、本机运行时和配置要求，支持时去掉 `--dry-run` 准备文件。后台任务完成后，从结果中取原始绑定写入 preset，并把 Entry 记入 `spec.entries`。

| 组件 | 准备回执 → preset 字段 | 在当前对话试用时如何验证 |
| --- | --- | --- |
| Skill | `skillBinding` → `spec.skills` | 调用原生 `skill` 加载选中的方法。方法需要的业务服务单独验证。 |
| CLI | `cliBinding` → `spec.clis` | 调用预设内实际注册的 `cli_<name>_<hash>` 工具，公开查询只传 `argv` 字符串数组。默认只读工作区，写结果文件时才加 `workspaceAccess: "write"`，仍受当前会话权限约束。核对实际输出。 |
| MCP | `mcpBinding` → `spec.mcps` | 在任务内用 `medical_mcp_connect` 连接受管服务，发现并调用选中的工具，核对业务结果。 |

组件准备、启动和任务结果分别有回执。普通 npm 入口在没有协议证据时保留「待验证」，隔离准备仍可继续。CLI 空输出、协议消息或结构化错误会显示对应结果状态。MCP 就绪要求发现本次选择的工具。Skill 先检查安装后的 `SKILL.md` 有名称和简介，调用原生加载器读取实际内容后才记为已加载。

CLI 需有已审核的固定来源、可结构化启动的入口以及对应运行时。受管 MCP 支持固定包和已选工具的 npm/PyPI stdio 配方，具体以本版本 dry-run 回执为准。需要凭据且适配器支持配置时，用户在插件表单填写；业务费用另行授权。旧 preset 要采用新绑定时需显式创建并安装新版本。换电脑后须在新机器准备本地 CLI/MCP 依赖。DSH 插件 bundle 仍由原生插件管理器安装。

在创造对话中试用时，服务确认卡对应正在等待的原生工具调用。点「允许并继续」会放行原调用，关闭再打开面板仍可查看同一张待确认卡。停止任务或关闭 Host 会结束等待，已中断的调用不会自动重放。

## 当前对话运行、确认保存与历史

- `medical_creator run_task` 调用已安装的真实 preset，普通任务结果返回当前调度者对话。未保存版本可由其拥有者试用，其他会话只能调用用户已保存版本。普通任务不改变评测合同、接受指针或候选轮次。
- `requestId` 是同会话幂等键，重复请求取已有回执；未知结果不自动重跑。`inspect(runId)`读取任务结果，`feedback`记录任务反馈；`priorRunId`将同版本前次输入、结果、反馈传给一个新子会话，不宣称续用了已销毁的子Agent。文本文件可由task.files提供，二进制文件通过task.attachments显式传入并保存快照；不自动猜测附件路径。
- `publish`只建立具体版本的待确认保存请求。用户在插件内点“保存”后才写入我的智能体，点“暂不保存”则只保留工作记录。模型没有确认参数。保存请求绑定版本、bundle摘要、合同摘要，并在点击时重新验证。
- 原生消息自动持久化；Profile内保存会话索引，对话记录可恢复创造或任务会话。旧实验拥有者会话自动纳入索引展示。该索引不复制、伪造或重建已删除的原生消息。
- 任务与反馈写入creator-state.json的taskRuns及tasks/<runId>；对话索引写入conversations。旧schemaVersion=1兼容读取。原有已保存智能体不追溯删除。
- 见[界面与接口说明](conversation-history-and-save.md)。历史关键词检查仍仅代表文本标记命中；基线满分不意味着质量已验证或已经收敛。

## 工作台与我的智能体

- 顶部顺序固定为「工作台 → 我的智能体 → 组件生态 → 能力星图」，移除独立 RSI 检索改进页面。组件生态选择的方案只带入创造需求，不再直接创建目录关联 Profile。
- 工作台先输入任务。已有智能体按保存的名称、提示词摘要和工具标签做本地关键词匹配；这不是语义相似度评分。调度者还可通过 `medical_creator inspect` 获取保存记录，在正常对话中推荐复用或创造。模型推荐是否恰当仍需任务验证。
- 我的智能体读取实际发布记录，提供搜索、收藏、详情、版本记录和「使用」；没有固定的「改进」按钮，不展示跨对话的待保存卡片。空库只提供「前往工作台」入口，不植入示例智能体。创建和优化对话统一归在工作台，旧 Profile 管理保留在次级入口。
- 从首屏创建并 retain 一个指定 preset 的空白原生会话，不调用模型。首屏通过 `conversation.content` 工厂和空 `views` 显示原生输入框及审批链；开始任务后选择聊天视图。插件不重新声明工厂拥有的 composer 子插槽。附件上传、引用、模型选择、权限、审批、队列和发送失败恢复均由 DSH 的输入组件管理，没有文本专用的首条发送旁路。
- 工作台草稿匹配到智能体时，只允许 Host 在同一空白 sessionId 上切换 preset，保留该会话的草稿及附件。若 Host 新建了不同 ID 或会话已经开始，则不转移或提交内容。智能体库里的「使用」打开新任务；历史记录用于继续旧任务。所有对话留在插件中。
- 工作台「创造智能体」将明确的创造意图插入原生可见草稿，用户编辑后自行发送。优化设置提供轮次（默认 3，可选 1、3、5 或自定义 1–20）、提前停止及本次优化重点；高级项提供 `evaluation.qualityFloor`、`evaluation.minGain`、单一 `intervention` 和 `timeoutMs`。范围仅使用后台已有的 instructions、tools、composition、runtime、output；按问题选择时由调度者选择单一干预。「无进一步提升时停止」对应 `patience=1`，关闭时为轮次数。设置以原生插入接口加入需求，不重写带引用/附件的草稿、不自动发送。仅选择优化时，初始基线不计入候选轮次。
- 设置在空白与活动创造对话均可打开；取消丢弃未应用修改。通用数值偏好可在浏览器保留，本次任务重点不跨会话存储。未增加后台尚无支持的每例重复评测、目标分数提前停止、优化器独立选模或硬金额上限。
- 轮次仅属于明确选择后的优化需求，控制器执行的是模型创建后的不可变合同；顶部状态与记录读取实际合同。UI 不直接改合同，不把轮次当金额预算。模型是否按要求创建合同仍需实机核验。
- 不再提供「新费用询问」说明按钮；需要审批的实际动作继续进入原生审批流程。`approvalPolicy=never` 仍会拒绝需要批准的动作。本更新不授予付费权限，也未增加跨轮金额预算或审批豁免。
- 收藏和已知会话索引按 origin/工作目录保存在本地浏览器；原生草稿、消息和上传仍归 Host 管理。服务器 GET 摘要只增加来源于已发布 bundle 的 description/tools；不改变持久化状态。
- UI 验收使用真实 React 和实际 `client.js`，DSH 会话、输入及上传接口为明确的测试替身。覆盖首屏控件、同会话切换保留草稿/附件、发送失败、搜索收藏、创建、轮次、键盘提交、明暗主题、窄面板及不跳转。它不等于活动 DSH Host 的安装或真实模型验证。

## 版本和证据边界

- 当前兼容目标：安装的 DSH Desktop 0.13.2 中的 Harness `0.2.2-alpha.2`。契约取自 DSH Desktop 安装包内对应包的发布实现。此目标不代表已经测量当前连接的远端 Host 版本。原 rc.5 预览包保留在 deliveries 中，不安装进 alpha.2。
- RSI-Flow 参考固定 SHA `496d3cfb9ff39997d107d0ff29e746b07e638180`，仅采用同批比较、单路径干预、有效正增益接受语义，不引入模型训练。
- 已检查：源代码接口、真实本地文件生成/摘要、注入 fake Host 的离线协议测试、真实 DSH-Med 只读目录查询。
- 实机已核对活动 Host、原生安装和旧对话消息恢复；新增任务派发与保存确认通过离线回归。未运行真实模型子任务、医学基准或迭代收益评测。离线 fixture 的接受结果不代表医学或科学效果。

## 文件产物

调度者固定 ID 为 `qingnang-creator:medical-create`，评审者为 `qingnang-creator:reviewer`。调度者自身复用原生 Agent 循环，没有新的 LLM 请求客户端。

```text
<当前 profile.dir>/qingnang-medical-creator/medical-creator/
  creator-state.json                # 合同、版本、操作状态、接受指针、经验
  bundles/<experiment>/v1/
    package.json                   # dsh.bundle.patch + 固定依赖
    cordis.patch.yml               # JSON形式的合法YAML；真实preset声明
    creator-evidence.json           # 来源/规范化spec，不冒充运行证明
    index.js / index.mjs            # 可选，自定义工具实现
    client.js                      # 可选，界面插件；需要独立Profile验证
    <其他显式源码和技能文件>
  runs/<experiment>/<run>/<branch>/
    0/                             # 旧版本工作目录，保留原记录
    0.events.jsonl                 # 原生会话事件
    0.result.json                  # 输出、用量、检查、评审与证据
  user-inventory/                  # metaharness edit add独立草案与Entry库存
  ecosystem-state/                 # CLI回执、未知结果防重放
```

新任务执行文件位于父原生可写工作区的 `.dsh-medical-creator/<opaque-owner>/tasks|runs/...`；上面的存储目录继续保存输入快照、事件和回执。`cwd` 指执行目录，`evidenceDirectory` 指回执目录，旧记录没有该字段时沿用原路径。

生成的 preset ID 为 `qn-med:<experiment>:<version>`。每个版本有独立身份，父代不被候选就地覆盖。bundle 是安装单元；preset 是运行配置；profile 的 `dsh.profile.bundles` 由原生 plugin manager 持久化。没有新增独立“harness 文件”或废弃的 `preset.yml`。

## 优化链路（仅用户明确选择时）

1. 「工作台 / 我的智能体」用 `sessions.create({cwd,agentPreset})` 和 retain/release 获取真实会话，经 `SessionProvider`、`conversation.content` 嵌入原生聊天。包含原生输入、流式消息、工具、权限交互；客户端不自行请求模型。
2. 角色提示词与 `medical-create`、alpha.2 的 `editing-cordis-compositions`、`cordis-plugin-development`、`cordis-composition-reference` 技能指导模型提出任务合同、组件选集和候选。原生 goal 工具可触发 base bundle 已提供的 round-driver；提示词要求用户授权自动迭代时持续工作。模型仍负责提出下一候选，尚无真实模型验证证明它一定完成全程。ralph 默认不启用。
3. `medical_creator create/stage` 校验并保存合同、生成真实 bundle。源码版本不可覆盖；每次安装与运行前后重算完整文件清单/摘要。一个候选只允许 instructions、tools、composition、runtime、output 一个修改族；原生策略契约见 [runtime-strategy.md](runtime-strategy.md)。
4. `install` 先走官方 sandbox escalation，再调用 `pluginManager.installBundle`。不自动批准依赖构建脚本；原生 `pendingBuilds` 等字段保留。只有 `applied` 且有效 preset 与生成声明一致，才允许试跑。其他状态不能冒充生效。
5. `evaluate` 通过 `subagents.startActivation(provider:'spawn',delivery:'caller')` 在当前对话内试跑，无需手动开窗口。父代/候选重新执行同批任务，冻结具体模型选择、合同、评审规则、经验快照、bundle 和工具接口；实际模型流派发前再次检查。候选顺序交替，output修复则先运行原输出。
6. 硬检查判断最终文本/JSON，或使用独立、禁用工具的原生评审 preset。执行不完整、配置漂移或未观察到真实模型/工具冻结证据，一律不接受。模型不能直接提交分数替代执行回执。
7. 通过后仅更新接受指针，失败保留父代。`publish` 请求用户确认保存可执行 preset，不自动入库。`output` 干预只接受修复产物，不把同一个 preset 标成新能力。下次使用保存智能体会在插件内创建独立会话，历史记录可恢复旧任务；创造会话内的试跑已经是自动原生子会话。

需要据已完成的 RSI v2 基线或配对执行提出下一项修改时，可单独调用 `diagnose(experimentId,attemptId,requestId[,taskId])`。独立无工具评审子会话只分析公开 Target 步骤元数据、有限输出摘录和公开分数，返回引用具体步骤的原因假设、单一干预建议与复验方法。它不改分数、轮次、冻结记忆或接受指针；采纳时 `stage` 带 `diagnosisId`，仍需原规则下的配对复测。普通创建、试用和 inspect 不自动产生这次模型调用。详见 RSI-082。

## 接受和停止规则

默认候选尝试最多 **3** 次，初始基线不计入；基线不合格则停止当前实验。默认连续 **1** 次无提升便停止，可通过合同的 patience 修改。这些是工程默认值，不是数学收敛证明。

有效性及合同 qualityFloor 是硬门槛；质量不得下降。候选总任务时长和可用 token 数不得比父代恶化超过 5%；质量至少增加 minGain，或时长/token 至少下降 5%，才接受。费用始终保留 unknown，不能将未知数当零或声称省钱。评审用量单独保留在 review 回执中，任务比较不混入评审开销。单批单次配对不证明统计显著优越性。

每轮结束后追加经验（适用合同、原始配方、改动、成败、比较证据）；当前实验继续使用原来的经验快照。经验仅供后续构造候选，不自动改控制器或冒充已经泛化的医学技能。

## 最小使用案例

包内 `examples/extraction-contract.json` 是两条输入事实提取任务，仅用于链路验证。

```json
{
  "action": "create", "mode": "optimize",
  "contract": {
    "name": "年份提取",
    "tasks": [{"id":"year","input":"提取年份，只输出JSON：该研究发表于2024年。要求键year、整数值。","checks":[{"type":"json-equals","value":{"year":2024},"required":true}]}],
    "evaluation": {"mode":"checks","qualityFloor":1},
    "maxRounds": 3
  },
  "spec": {
    "name": "年份提取",
    "instructions": "仅从给定文本提取事实。只输出要求的JSON，不附解释。",
    "tools": [],
    "entries": []
  }
}
```

使用返回的真实 ID 依次调用：

```json
{"action":"install","experimentId":"<返回的实验ID>","versionId":"v1"}
{"action":"evaluate","experimentId":"<返回的实验ID>","versionId":"v1"}
{"action":"inspect","experimentId":"<返回的实验ID>"}
```

在 inspect 的完整规范化 spec 上仅修改 instructions，调用 stage（intervention=instructions），再 install/evaluate。控制器允许时继续；停止后 publish。生成内容的完整样例位于 `examples/generated/bundles/example/v1/`，属于源文件校验样例，未安装。

新增工具：为 spec.files 提供 `index.js` 或 `index.mjs`，导出 `inject=['tools']` 和 `apply(ctx)`，注册真实 ToolDefinition；customPlugins 使用 `{name:'$bundle',phase:'agent',config:{}}`，依赖固定精确版本。新增界面：增加符合 DSH 懒加载工厂的 client.js、Host 插件声明。Host/UI 包可在 build 模式通过原生安装审批；共享 Host 配对评测仍不允许修改 Host，独立 Host/Profile 比较后端尚未实现。

先查会话已挂载的工具、服务和 Skill，再用 `med_cli` 搜索缺失能力。每页最多十条候选和 10 KiB 搜索数据，包含命中能力的输入输出、关系来源和选型提示。目录配置或环境提示可以和审计提示同时出现。审计快照在宿主首次需要时读取并复用。`auditCoverage: unavailable` 表示本页未查到审计数据，某条没有提示也可能是缺少当前卡片。明确要求组件类型时用 `--type`。用 `search --cursor TOKEN` 继续同一会话和 Host 内的同一排序。`candidateCount` 表示该查询保留的候选数。

选中后用 `metaharness install ENTRY --dry-run --json` 查看适配、可配置字段状态和审计覆盖。`current` 配合 `coverage: planned-git-source` 表示所选 Git 来源与审计提交一致。`source-only` 表示源码有卡，发行产物对应关系未核实。`source-mismatch` 表示源或版本不一致。预检结果仍需通过真实安装、挂载和试用分别验证。

有调用疑问时查 `inspect ENTRY --section interfaces`，有审计疑问时查 `inspect ENTRY --section audit`。普通 `neighbors` 返回紧凑分页，把 `next` 序列化为 JSON 后随同一查询传给 `--next`。需要完整关系证据时再用 `--mode relations`。

搜索明确写出输入和交付物时，按目录端口补充排序依据。例如，关键词检索后返回摘要会优先考虑能接收查询词的条目，具有 PDF 输入与表格输出的条目会优先于只提取文本的条目。需要 CSV 时继续核对输出格式。缺失审计快照时回执为 `unavailable`。已读取快照但单个条目缺卡时，定向查看为 `missing`。

旧 CLI 返回默认接口分片时，`med_cli` 在一次工具调用中继续读取，并校验快照、偏移和完整记录摘要。校验或读取失败时返回接口不可用和下一步提示。需要原始来源或原生分页时，可以显式指定 `view:"full"`。

普通文件任务可直接用 `medical_creator` 的 `create` 提交 `spec: {name, instructions}`。生成器默认装配文件读写和文件检索，返回的版本 ID 可直接用于 `install` 和 `run_task`。只处理对话文本时显式传 `tools: []`。遇到能力缺口时再打开对应的组件或 Cordis 指引。

指定 Entry 的默认接口查询返回 `no-static-contract` 时，可以根据回执决定是否需要查实时接口或具体来源。等价查询在同一会话和目录文件状态下复用结果。存在可变用户目录、目录发布事务，或显式请求原始视图、分页和预算时，直接交给 CLI 验证。

未找到现成能力且需要可复用组件时，用 `med_cli` 的 `create QUERY`，默认只建本地草稿。`research:true` 允许在原生批准后调用已配置的调研服务，来源包括论文、固定完整提交的仓库与文档。`--paper` 接收实际本地 PDF 或文本。已有实现可用 `create QUERY --paper FILE --role environment --module FILE --tests FILE` 导入；首次导入无需额外调用模型。省略代码与测试，或对论文草稿用 `--feedback`，需要对应的模型配置和原生审批。

`create history [ID]` 读取历史，`--draft ID` 可以继续调研或重试已批准的准入检查。宿主审阅原生 `review.phase`、当前 `review.digest` 与 `nextActions` 后再传 `--accept`。`produce` 确认冻结的生产材料，`add` 确认实际 Entry 并登记、检查安装。阶段数由实际回执决定。`completed:true` 记录登记，`ready:true` 记录准入。检查失败保留 `verification-required` 和原生 `installationChecks`，可复用同一草稿续接。原生生成插件的准入可要求单独的 rc.2 验证运行时。组件准入、Host 激活、业务验证和用户保存分别核对。

适配版本要求所选 DSH-Med 的编译 `dist` 已包含新版 `metaharness edit add --accept DIGEST`（已对照 integrate `41779e1`）。若仍是旧编译代码，返回 `requires-cli-update`，不会回退到移除的命令或修改活动 CLI。更新 CLI 需要在没有活动任务时编译并核对；本插件归档不附带整个 DSH-Med 仓库、独立模型配置或验证运行时。缺能力也可继续通过 DSH 原生插件源码通道创建 bundle。

## 安装、恢复和卸载

开发包为 `sagemed-harness`，契约来源为 `0.2.2-alpha.2` 公共 API，支持范围为 `>=0.2.2-alpha.2 <0.2.3-0`（已实测 0.2.2-rc.5；0.2.3 更改了 `tools.definitions` 等工具接口，暂不支持）。用隔离 Profile 的原生 plugin_manager 安装打包文件；不要用 version exemption 绕过未知 Host 版本。桌面镜像的依赖版本不等于正在运行的 Host。

安装调度者后进入“书生·青囊 · 医学创造”的「工作台」，或在「我的智能体」选择创造/使用。创造、保存的智能体和旧 Profile 的对话都留在插件内，不调用主工作区的 startSession 导航；每个 preset 有独立恢复记录，可返回原创造会话。缺原生会话/工厂/子代理能力会显示缺项。数据隔离优先读取 Host `profileContext.dir`。

`restart-required`：保留回执，重启同一 Profile、恢复原创造会话后 reconcile；实际声明匹配才恢复 ready。`overridden`：通过原生配置检查查看哪个 profile patch 覆盖了声明，不自动删用户配置。`failed/cancelled`：保留原始安装结果和接受指针。超时/进程退出等结果不明时标 outcome-unknown，不自动重复安装或执行；reconcile 不重放副作用。

卸载使用原生 `plugin_manager` 的 `remove_bundle`，target 为安装回执中的包名；候选与调度者是不同 bundle，要分别处理。此版本不自动删历史文件或清理失败包，避免破坏正在引用旧版本的会话。移除后新会话不能再选对应 preset，已有会话的实际生命周期仍以 Host 行为为准。

## 验收清单与已知限制

- 创建：真实文件、摘要、spec、preset、有效插件绑定；Entry 来源单独记录。正常接受只来自控制器运行结果。
- 拒绝：无增益、无效输出、模型漂移、工具变化、任务不同、篡改与跨会话操作，不得制造收益或更新父代。
- 安装：五类 application 状态分别保留；不能仅按 changed=true 认定已生效；重启恢复不重复安装。
- 持久化：先落盘再发布状态；Windows 文件占用只重试原子 rename，不重放业务调用。拒绝符号链接/junction/hardlink；失效历史不静默清空。
- 原生会话：子会话独立执行；旧会话保持旧 generation；新会话使用显式 preset。界面已通过离线浏览器与服务协议测试，活动 DSH Host 的真实聊天和模型执行仍需安装后验收。
- 外部医学/科学评测：本版内建最终文本/JSON检查和模型rubric。ToolUniverse、Virtual Biotech、论文任务的专用可执行评分器尚需各自适配；不宣称所有任务均可自动可靠评价。
- 冻结范围：合同、显式源码文件、声明、原生会话模型请求和工具接口。任意自定义 JS、Shell、闭包状态、外部API、环境状态并没有进程级隔离保证；独立cwd和校验不是完整安全沙箱。付费服务需显式声明和原生批准，无法自动识别第三方代码隐含收费；实际金额上限依赖外部服务配置。
- 本次未使用凭据/付费API、未改活跃Profile、未启动真实模型；需下一阶段在指定隔离alpha.2 Host上完成真实新建→试跑→接受/拒绝→恢复验证。

本轮附件配对评测和执行前检查见 [0.5.1 发布说明](release-0.5.1.md)。费用未知时不作省钱声明，不单凭这一点否定可测的质量或资源改进。

新增接口、文件传递、绑定与 CLI 适用范围见 [0.5.0 发布说明](release-0.5.0.md)。

核心实现入口：`lib/creator/{preset,tools,service,bundles,native-runtime,evaluation,store,ecosystem}.js`、`client.js`、`index.js`。测试通过 `node --test scripts/test-creator-*.mjs` 重跑。官方alpha.2技能镜像位于 skills 下的四个原生技能目录；skills/LICENSE.deepseek-harness 保留上游 MIT License。

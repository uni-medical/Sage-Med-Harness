# 书生·青囊医学创造：实现与验收说明

工作台新任务和「新建智能体」都使用 `qingnang-creator:medical-create` 调度子智能体。通用澄清直接回复。专业任务先检查可复用智能体，按能力缺口搜索组件，只有需要配套能力时才按 `neighborHint.expand` 查邻居。准备完成后将绑定和对应来源写入同一版本，调用 `run_task` 交付。开启自动优化后先复核原题交付。针对智能体的 RSI 对比未通过时保留原有接受版。点击「版本与组件」可保存指定版本，保存时校验会话、版本与包摘要，不从聊天内容重新生成。

新实验采用 RSI v3 评分与原生闭环：有效性与质量分离，开放任务先校准真实评分器，重复方向不一致记为证据不足。旧协议按其冻结规则读取。

安装版本以 DSH 的插件信息为准，实际加载状态以运行回执为准。旧实验保留原合同和结果。

## 创建、使用与优化

- create默认mode=build，可只给spec，不需要测试任务或评价器；安装后可run_task试用，也可直接publish请求保存。build模式拒绝evaluate，不会偷开基线。
- 本地计算、聚合和报表直接用 `spec.tools: ["files", "shell"]` 装配原生文件工具和当前平台的 PowerShell 或 Bash，在试用的任务目录执行脚本并核对结果。也支持 `file-search`、`todo` 和完整原生模块 ID。遇到具体缺口时先查安装或预检回执，再用 `cordis_inspect_list` / `cordis_inspect_query` 核对当前 Host，必要时定点读源码。自定义工具继续通过原生 Schema 预检和真实文件试跑。
- 试用子会话负责执行和核对最终文件。普通文本和表格可从脚本标准输出取计算值，再用原生文件工具落盘。创造者通过 `run_task` 回执交付结果，证据缺失、相互矛盾、文件变化或用户要求独立复核时定点补查。
- 交付回执的 `no-checker-declared` 表示观察到文件、预设未声明正式检查器。已声明且待完成的检查列在 `needs-review`；任务实际执行的自检由工具轨迹记录。
- 普通文件试用可从 Shell 返回 `task-file-self-check`，包含所查文件的相对路径、SHA-256 和逐项布尔结果。`run_task` 的 `handoff` 提供 Host 核对过的文件版本和自检范围。与落盘字节一致的自检可直接交接。证据冲突、文件变更、缺项或需要独立复核时补查具体项。正式 `artifactChecks` 继续独立报告。
- 新交付检查器声明 {tool,pathField,passField,requiredCriteria?}，只收任务相对路径。用 task.readArtifact 读原字节并计算 artifactSha256，与布尔结果、必需判据一并返回。Host 按路径及落盘字节核对，旧文本检查器的 inputField 继续可读。文件校验结论随文件变化失效，不代表任务整体质量。
- 普通构建版本只要已安装且实际配置可核验即可申请保存。RSI 的临时预设还需取得基线或配对评测的接受回执。证据独立显示：已安装·未评测、已试用·未评测、基线检查通过、同批任务对比通过。保存仍必须用户点击确认。
- 用户要求修改时build可stage新版本，不覆盖已保存版本、不宣称已证明提升。运行时已开启 RSI 时，start_optimization从版本复制独立实验并保留费用声明；任务与原版本不就地改写。从零优化须显式create(mode=optimize)。
- 旧实验保留冻结合同，仍可保存其中已安装但未评测的版本；不追溯改分或迁移合同。付费执行授权不因保存而获得，审批失败不阻塞请求保存。
- 设计对标：Biomni的自然语言任务入口（https://github.com/snap-stanford/Biomni）；LangSmith分开任务记录、数据集与比较实验（https://docs.langchain.com/langsmith/evaluation-types）；Anthropic强调真实结果、评分器校准与人工查看轨迹（https://www.anthropic.com/research/demystifying-evals-for-ai-agents）。这些资料支持产品分层；build/optimize与保存解耦是本项目设计，不宣称参考产品使用了相同实现。

## 装配生态组件

已有能力足够时可以直接创建或试用。选中生态组件后，创造者通过 `med_cli` 调用 `sagemed-cli metaharness install <entryId> --dry-run --json`。检查该 Entry 的适配范围、本机运行时和配置要求，支持时去掉 `--dry-run` 准备文件。后台任务完成后，从结果中取原始绑定写入 preset，并把 Entry 记入 `spec.entries`。

| 组件 | 准备回执 → preset 字段 | 在当前对话试用时如何验证 |
| --- | --- | --- |
| Skill | `skillBinding` → `spec.skills` | 调用原生 `skill` 加载选中的方法。方法需要的业务服务单独验证。 |
| CLI | `cliBinding` → `spec.clis` | 调用预设内实际注册的 `cli_<name>_<hash>` 工具，公开查询只传 `argv` 字符串数组。默认只读工作区，写结果文件时才加 `workspaceAccess: "write"`，仍受当前会话权限约束。核对实际输出。 |
| MCP | `mcpBinding` → `spec.mcps` | 在任务内用 `medical_mcp_connect` 连接受管服务，发现并调用选中的工具，核对业务结果。 |

组件准备、启动和任务结果分别有回执。普通 npm 入口在没有协议证据时保留「待验证」，隔离准备仍可继续。CLI 空输出、协议消息或结构化错误会显示对应结果状态。输出被截断时保留可用的溢出文件路径，截断的结果不计为成功。MCP 就绪要求发现本次选择的工具。Skill 先检查安装后的 `SKILL.md` 有名称和简介，调用原生加载器读取实际内容后才记为已加载。

CLI 需有已审核的固定来源、可结构化启动的入口以及对应运行时。受管 MCP 支持固定包和已选工具的 npm/PyPI stdio 配方，具体以本版本 dry-run 回执为准。需要凭据且适配器支持配置时，用户在插件表单填写；业务费用另行授权。旧 preset 要采用新绑定时需显式创建并安装新版本。换电脑后须在新机器准备本地 CLI/MCP 依赖。DSH 插件 bundle 仍由原生插件管理器安装。

受管 MCP 使用发起任务的 DSH 会话权限。目录和安装回执均已核验、无需密钥且未配置凭据时，绿色组件沿用原生权限，琥珀色组件在「完全访问」下也无需额外确认。每次派发都按当前权限判断。子会话的权限和单独的 `never` 审批策略不能代替发起会话的完全访问。DSH 的工具限制仍然有效。

风险颜色只描述审查结果。计费信息依据服务声明，缺少依据时保留「未知」。声明付费、使用凭据、未通过核验或红色风险的组件仍需独立确认。可选字段留空不触发凭据确认。安装、保存和必要配置沿用原流程。

在创造对话中试用时，服务确认卡对应正在等待的原生工具调用。点「允许并继续」会放行原调用，关闭再打开面板仍可查看同一张待确认卡。停止任务或关闭 Host 会结束等待，已中断的调用不会自动重放。

## 当前对话运行、确认保存与历史

- `medical_creator run_task` 调用已安装的 preset 或在调用期间重新注册合格的临时预设，普通任务结果返回当前调度者对话。未保存版本可由其拥有者试用，其他会话只能调用用户已保存版本。普通任务不改变评测合同、接受指针或候选轮次。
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
- 工作台会话的「自动优化」默认关闭，打开后默认最多 1 轮候选，可设 1–20 轮或在界面选择不限轮次。聊天文字不会开关 RSI 或设置轮数。需要停下正在执行的调用时，使用原生取消。
- 工具解锁只影响可见性。新建优化、优化已保存智能体，以及比较实验的 stage、install、diagnose 和 evaluate 都检查当前运行设置。关闭时仍可普通创建、试用和保存。验证池、公共数据出题和独立设计共用设置，历史合同保持冻结。
- 新实验的 `optimizationRequest` 记录来源、回合起始序号和轮数，Benchmark 另记 `runId`。轮数只计算候选尝试，不含初始基线，不能用来推算费用。
- 安装回执已应用后，版本在启动检查期间标记为 checking。摘要的 startup.phase 区分 installing、checking、interrupted、unknown。旧记录即使标记 ready，只要对应已完成的安装缺少检查结果，也可以在原会话恢复。受同源和 CSRF 校验的 POST /creator/resume-startup 要求 sessionId、experimentId、versionId、operationId 全部匹配。只在对应在线会话补做检查，不调安装器，不重放评测。安装结果未知仍走 reconcile。
- 被动状态轮询可在 20 秒内复用已结束组件的显示记录。执行、授权和编排仍读取实际记录。
- 不再提供「新费用询问」说明按钮；需要审批的实际动作继续进入原生审批流程。`approvalPolicy=never` 仍会拒绝需要批准的动作。本更新不授予付费权限，也未增加跨轮金额预算或审批豁免。
- 收藏和已知会话索引按 origin/工作目录保存在本地浏览器；原生草稿、消息和上传仍归 Host 管理。服务器 GET 摘要只增加来源于已发布 bundle 的 description/tools；不改变持久化状态。
- UI 验收使用真实 React 和实际 `client.js`，DSH 会话、输入及上传接口为明确的测试替身。覆盖首屏控件、同会话切换保留草稿/附件、发送失败、搜索收藏、创建、轮次、键盘提交、明暗主题、窄面板及不跳转。它不等于活动 DSH Host 的安装或真实模型验证。

## 版本和证据边界

- 青囊 0.1.5 支持 Harness 0.2.2-alpha.2 至 0.2.3-alpha.4，以及 0.3.0-alpha.1 至 0.3.0-rc.2。Desktop 和 Harness 使用不同的版本号。独立运行 Harness 从 0.2.3-alpha.2 起需要 Node.js `^24.22.3 || >=26.13.1`，更早的兼容版本需要 Node.js 24.9 以上。实际连接的远端 Host 仍需单独验证。
- 工作台使用 DSH 原生工具注册表。全局切换到 PTC 后，工作台无法核对工具清单。宿主内置团队服务时，青囊会话继续隔离外部团队工具。
- MCP 关闭未确认时，该组件停止重连，其他组件可继续使用。临时任务会报告清理未完成。已冻结的草稿在保存时按原摘要还原，已安装的智能体保留原包。如需新版连接处理逻辑，请用新版工作台新建版本。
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
  user-inventory/                  # create 独立草稿与 Entry 库存
  ecosystem-state/                 # CLI回执、未知结果防重放
```

新任务执行文件位于父原生可写工作区的 `.dsh-medical-creator/<opaque-owner>/tasks|runs/...`；上面的存储目录继续保存输入快照、事件和回执。`cwd` 指执行目录，`evidenceDirectory` 指回执目录，旧记录没有该字段时沿用原路径。

正式包的 preset ID 为 `qn-med:<experiment>:<version>`。每个版本有独立身份，父代不被候选就地覆盖。bundle 是安装单元；preset 是运行配置；profile 的 `dsh.profile.bundles` 由原生 plugin manager 持久化。没有新增独立“harness 文件”或废弃的 `preset.yml`。

## 工作台自动优化

普通任务直接交付结果、依据和必要限制。用户询问流程或版本时据实说明。保存条件只约束今后的保存，只有明确要求保存才发起确认。未开启优化时，工作台的常规导航只查询可复用版本与组件等信息，跳过验证题库。显式 `inspect(detail="full")` 仍可查看完整导航。

具体任务先复用已有版本，或按需用 `mode: build` 组装，再用 `run_task` 执行原题。开启自动优化后，`taskReview` 汇总交付检查、工具失败和组件使用记录，调度智能体据此复核原始要求。未调用的组件不单独构成缺陷。遇到相同失败或没有变化的结果，子智能体会收到可复用前次观察的提示。新建版本依据参数修正、分页或服务状态变化等证据决定是否继续尝试。旧版本沿用原有内容和摘要。提示不会阻断工具或修改原始回执。

单题复核结束即可交付。只有目标是改进智能体或比较版本才建立配对评测。选择新评测时先检查交付方式。只能返回消息的临时预设跳过要求写文件的题，独立设计使用 `outputFile: null`。启动检查会按实际挂载工具核验自动生成的文件要求，不为评测隐式增加权限，也不改写已有评分合同。

同版补缺用 `priorRunId`，保留原材料、必填字段和计算规则。缺值时区分显式 `null` 与未返回的字段。复核记录只标记填入、丢失或变化的字段，不判定新值更准确。未确认结果的调用须先核实。完整执行记录可通过 `inspect(runId)` 查看。修改智能体用 `stage(sourceRunId)` 关联实际反馈，`run_task(sourceRunId)` 可用同一份输入试用新版。只有独立的冻结配对评测能支持版本提升结论。

从公开任务说明生成评测时，优先复用不重叠的训练或验证题及公开数据库记录。来源命中后直接冻结客观检查，保留逐项得分。没有匹配来源的开放任务才交给独立 Evaluator 设计。定性评分须先用正反例校准，通过项必须引用实际输出。显式提供的冻结合同和历史记录保持原义。

ClinVar 逐项核对题同时检查各候选的记录编号、变更和分类。`toolEvidence.requiredRecords` 要求已完成的成功调用结果覆盖全部指定编号，允许批量查询。可用 ClinVar ESummary 的记录对象、XML 记录头或页面的 VCV 登录号核对。请求参数、截断响应和其他数据库的同号数字不能充当记录。内置题的编号和分类记录自 [NCBI ClinVar ESummary](https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=clinvar&id=44762,1806861,590799,2070085,406575,1761541,1759844,988616&retmode=json) 的 2026-12-15 快照。数据库变更后应重新核对。得分只反映这批验证任务。

评测完成且有剩余轮次时，工作台只在未满分、有效性或工具证据未通过、工具失败、未使用已配领域工具、单次运行重复请求时自动诊断。基线与诊断不计候选轮次。调度智能体根据提案提交候选，经 Critic 和同条件对照后决定是否采纳。满分且无异常时跳过诊断。独立基准运行保持原调度方式。

## 临时预设

单次构建的临时版本先完成启动检查，可在当前会话试用。保存前复核配置和组件快照，经原生审批安装同一版本，重新核对预设文档及启动回执。单次试用不产生 RSI 通过记录。工作台还支持默认文件工具和内置文件、搜索、网页、任务清单工具的临时组合。首次启动核对宿主实际提供的工具名和参数结构，后续试用与保存严格比对。网页搜索是否可用取决于宿主和提供商设置。

在工作台调度的 `mode: build` 和 RSI 的 `mode: optimize` 下，显式指定 `tools: []` 的纯提示词版本可以临时注册。通用 `medical_creator` 还支持已准备的本地 Skill、符合下列条件的 MCP、CLI 及其组合。纯提示词专用评测入口仍只接受纯提示词。省略 `tools` 会启用默认工具。

`med_cli search` 分页时为已核验的目录组件预留 `preparedBinding` 空间。默认接口查询和受支持的安装预检也会重新核验绑定。命中后无需重复预检或检查安装目录。独立的搜索、详情和邻居查询可以并行。可将其原样放入相应的 `spec.skills`、`spec.mcps` 或 `spec.clis`，并在 `entries` 声明相同 ID。该绑定来自原安装快照，导入时再次核验，不转移其他会话的任务授权、配置或日志。

任务按需连接组件。临时子智能体可并行启动不同的 MCP 连接。同一组件的启动过程由并发请求共享，显式重连仍独占。需要确认的连接在对应调用中等待，授权通过后才允许启动。其他免确认连接可以先完成，DSH 仍按原顺序提交同一批的结果。侧栏在所属会话标出「待确认」。即使通信成功，组件在结构化结果中明确报告的错误也单独计入调用失败。

尚无绑定时先通过 `med_cli` 准备 Skill，再将安装回执中的 `entryId` 和 `operationId` 填入 `skills`，并在 `entries` 中逐一声明所选条目。下例中的占位值须替换为实际回执值。

```json
{
  "name": "核对合计",
  "instructions": "使用选定的 Skill 检查合计。",
  "tools": [],
  "entries": [{"id": "skill:<条目>"}],
  "skills": [{"entryId": "skill:<条目>", "operationId": "<64 位十六进制操作 ID>"}]
}
```

- RSI 可在允许的变更范围内增减 Skill 和 MCP，仍须通过候选评审。临时加载要求每个安装根目录只有选定的 Skill，且名称唯一。目录共享、名称有歧义时按正式包流程处理。临时版本一旦确定，回执、目录或文件内容发生变化会阻止继续使用或保存。
- 评测子会话只允许原生 `skill` 工具加载已选名称，校验实际提供方、路径、清单摘要与工具接口。启动通过仅说明加载条件满足。只有实际调用返回相符名称和资源目录才记录 `skill-loaded`，业务效果需另行验证。`inspect(runId)` 按任务当时的预设回放，安装保存不改变历史加载证据。路径按宿主平台比较，Windows 忽略大小写。
- 受管 stdio MCP 需要绿色或琥珀色目录审计、已完成的安装回执和校验通过的启动配置。支持用当前 Node 启动的固定 npm 入口和经核验的受管 Python 环境。启动检查通过或明确留待连接时发现工具才可临时挂载。远程连接仅支持符合现有绿色免密条件的 HTTPS Streamable HTTP。缺配置时打开原生配置卡。连接和调用沿用所属会话的服务确认规则。
- CLI 限于可验证的直接参数调用。复用原有工具、子进程隔离、文件验证和逐次调用授权，不额外挂载 Shell。
- 每次临时测量和试用都从未连接状态开始。启动检查会核对连接工具、已选 Skill 和内置工具。显式连接时重新核对回执和审计，执行已有授权检查，通过后才访问端点或启动本机进程。只注册所选工具，子会话结束后清理连接。保存后，普通 `run_task` 仍能复用正式预设的连接。
- 这类版本保存后再参加 RSI 对比时，父版本和候选版本的每次重复测量都从未连接状态开始。评测会核对正式包、实际预设和目录审计，保留已安装的提示词及 Skill，仅在评测子会话中单独建立 MCP 连接。连接产生的请求和 token 照常计入各自的用量。评测结束后清理临时预设，保留普通任务的原有连接。
- 首次安装时仍须从未连接状态启动。正式版本验收通过后，手动 `preflight` 可看到已经连接的所选工具，回执标记为 `tools-visible`。这仅表明复检时能看到接口，复检不会主动连接、调用业务工具或派发模型。出现未选工具仍会阻止保存。
- 评测子会话由运行时独立记录工具限制与拒绝原因。只读评审和明确禁止工具的纯提示词试跑只要尝试调用工具，该次运行就会判为 `invalid`。
- 工作台以外的普通构建、未满足条件的组件、其他工具、自定义源文件、显式付费服务、依赖、自定义插件和运行时配置仍走原流程。按摘要固定的已安装版本继续复用原包。

- `install` 对临时版本执行注册、文档核验和原生启动检查，返回 `application: temporary`、`operationPerformed: false`。评测和试用会重新注册并核验。配对时父版本和候选使用各自的作用域，结束、取消或 Host 关闭时注销。运行回执保存实际临时 ID，后续调用用实验和版本 ID 定位。
- 独立会话的试用和评测可并行。保存临时版本会新增该实验独有的预设，其他实验已通过原生启动复核、正在执行的临时任务可以继续。相同实验、已安装预设的任务、启动检查和配对评测仍与写入互斥。Profile 写入依次执行，等待期间不轮询或重发。RSI 在评测单元间让已获批的安装执行，继续前复核冻结版本。等待外部服务确认的任务不会阻止其他会话继续读取。已在执行的子任务仍需保持工具集稳定，正式写入可能需要等待。
- 临时预设在注册期间可出现在 DSH 的 `agentPresets.list()` 和 `remoteExportList()`。青囊选择器过滤 `qn-med:ephemeral:`，原生列表仍可能看见。不要向提示词写入凭据或患者资料。
- 评测前在内存中计算正式包的文件摘要和组合摘要。实验记录保留版本、证据和回执。`publish` 只创建待确认请求。用户在原会话或版本库点击「保存智能体」。临时版本在点击后才提示安装，取消不会提交。用户确认后按所选版本生成独立包，核对文件摘要，依照 DSH 权限安装，并复核指令、实际组合与工具集。已安装且可用的版本直接保存。纯提示词应无工具，组件版本的启动工具须和临时版本的名称及接口指纹一致。
- 在版本记录确认保存临时版本后，工作台连接原会话并核验其预设。如 DSH 需要审批，抽屉内会显示该实验和版本的审批卡。「继续对话」返回原会话。原会话空闲时，DSH 单独开启审批回合，审批本身不调用模型。有待处理的输入时，先完成对话再保存。
- 启动检查按当前 Profile 的实际包位置核对 Skill 提供方、名称、安装 ID 和清单摘要。桌面版可在安装目录内共享只读文件。临时组件导入和打包仍要求独立文件。若新包启动失败并已停用，可在原工作台沿用创建模式的原配置重新准备一个版本，先检查启动再由用户保存。旧包保持停用，无需重跑原题。
- 版本卡显示该会话和版本最近一次任务的答复复核结果。有复核记录才显示，工具报错单独标注。初次检查不计为修订。修订答复不会改变智能体配置或产生新的智能体版本。交付记录不能证明答复正确或版本有提升。
- 在发送保存请求前，工作台会重新核对当前 Profile、原会话、实验、版本、预设、包摘要和保存条件。刷新后这些信息相同就继续，已保存、选版改变或安装要求变化时停止发送。已发送但缺少有效回执时，先刷新列表核对，避免自动重发。
- 若派发安装前明确拒绝或取消审批，工作台提示保留临时版本，可重新确认。再次派发前会复核正式包摘要。若插件管理器已收到安装请求但结果未知，先核对安装状态，避免重复安装。
- 同一轮原生会话内，中途保存已接受版本或拒绝安装审批，都不会消耗候选轮数。保存完成或确认未派发后，若仍有预算且未触发停止条件，可继续提交下一版。安装结果未知时仍需先核对。
- 派发安装时同步记录正式包与安装阶段。安装结果未知或需要重启时，先用 `reconcile` 核对实际预设，禁止重复安装。首次启动检查或对同一安装的重试通过后，恢复原实验状态和停止原因。检查失败使原保存请求失效，重试通过后需重新申请并确认保存。
- 正式包启动检查未通过时不发布。仅对本次安装确认发生变更且已生效的包，在同次安装中尝试停用。若未收到停用成功回执，版本库提示在插件管理器核对。已有包不会因本次检查失败而被停用。

## Benchmark 运行配置

在已登录的 DSH 同源环境中，用 `session/create` 创建一个新的青囊工作台会话。脚本在第一条 `session/prompt` 前注册配置，确认请求成功后再发送题目。下面的函数接收原生会话 ID 和脚本生成的运行 ID。独立客户端需要沿用 DSH 登录会话，并提供同源 Origin。不要把 cookie 或 CSRF 值写入提示词、日志或配置文件。

```js
async function configureBenchmark(sessionId, runId, rsi, delivery, promptOnly = false) {
  const url = '/api/qingnang-creator/creator'
  const state = await fetch(url, {credentials:'same-origin'})
  if (!state.ok) throw new Error('DSH session unavailable')
  const {csrfToken} = await state.json()
  const result = await fetch(url + '/benchmark', {
    method:'POST', credentials:'same-origin',
    headers:{'content-type':'application/json','x-qingnang-creator-csrf':csrfToken},
    body:JSON.stringify({sessionId, runId, rsi, delivery, promptOnly}),
  })
  if (!result.ok) throw new Error('Benchmark configuration rejected, HTTP ' + result.status)
  return result.json()
}

await configureBenchmark(sessionId, 'qa-001', {enabled:true, maxRounds:2, patience:2}, {
  format:'json', requiredFields:['total','distinct','leader','leaderQty']
})
```

- 对照组在另一个新会话传 `{enabled:false}`，不带其他设置。开启组要求布尔值 `enabled:true`。默认 1 轮，可选 1–20 轮，不接受 `maxRounds:null`。同一回合可执行基线和多轮候选比较。
- 可选设置与工作台共用校验，包括 `patience`、`repetitions`、`timeoutMs`、`qualityFloor`、`minGain`、`acceptancePolicy`、`allowedChanges` 和 `focus`。显式设置优先于工具传入的设计参数和内联合同。导入的冻结合同与指定的评测参数冲突时停止。重点说明 `focus` 用于出题指导。
- 仅当前 Host 中对应新会话的首个原生回合生效。配置不写入工作台偏好。每次运行使用独立会话，重启后重新创建会话。重复登记、回合已开始或已有工作台开关设置会返回 HTTP 409，参数不合法返回 400。
- 配置只控制 RSI 入口，不触发模型请求或批准安装、付费服务。实际运行仍由 DSH 调度。对照实验应分别记录固定版本和允许测试时自适应的结果，不向优化器提供保留集标签。

### 本轮成果优化

在历史标准研究会话或已保存智能体的直接对话中，答复采用修订后可在「自动优化」里展开本轮复核结果，按已有记录查看自查说明、修订原因和变更文件名。正文有改动时可按需展开初稿。使用当前会话已有的核验调用和回执，不另存草稿。

在「版本与组件」的「版本」页展开各版「组件清单」，可查看来源、接入状态、内置工具及相对父版的增删。「组件」页显示当前会话的准备和执行记录。普通会话没有智能体版本时直接显示组件。配置了组件并不代表运行时调用成功。

打开「自动优化」后，仅历史标准研究会话和已有智能体的直接会话默认用 `med_task_refine` 改进当前交付物。提交初稿前 `round` 为空，初稿为第 0 轮，每次交付都要复核，默认 1 轮。已拒绝、隔离或未通过审查的智能体不能参与。工具不会创建智能体、派发安装或生成评测题。复核沿用当前会话，会增加模型用量。独立模型评审仍需单独批准。用户明确要求创建或改进可复用智能体时，才按建体流程比较版本。结构化 Benchmark 继续走原流程。

1. 先调用 `begin`。运行时根据原生会话、本轮起始序号和用户消息摘要绑定请求。把用户要求的 JSON 顶层字段放入 `answer.requiredFields`，必须逐字出现的内容放入 `answer.requiredText`。文件用 `files` 中的相对路径 `path` 和相同的检查项。开始后检查项、轮次上限、连续无提升上限和时限均冻结。
2. 在本会话生成成果并写好文件，再调用 `verify`，传 `round: 0` 和完整的 `text`。初稿通过时，按 `review-and-verify` 对照原问题与已有证据复核关键结论、遗漏和数字。用 `verify` 提交第 1 轮和简短的 `review.checked`。无须改动时省略 `text`。确需改动时提交完整修订版和 `review.correction`，仍须通过全部原检查。同会话自查不计为独立评审。初稿已通过用户批准的独立评审时，直接交付，不再重复自查。初稿未通过时，按 `repair-and-verify` 修复缺项并递增轮号，只有保留所有已通过项且至少补齐一项才替换最佳版。复核后通过、达到轮次上限或连续无改善上限即结束，超时后不能再提交。
3. 按 `bestText` 和文件回执交付。用户要求 JSON 时，`verify.text` 和最终答复都只包含 JSON 对象，不能附加代码围栏或核验说明。其他格式要说明仍缺少的项目。用 `inspect` 恢复当前进度。`deliver` 可在缺项无法修复时提前交付并保留未通过状态，也可结束已复核的任务或恢复文件。未声明结构要求时，无论交付文本、文件或两者组合，都只能确认非空，结构标记为 `not-verified`。工作台自动优化提示和回执分别列出结构、数值复算、引用编号及独立评审的状态，不合成准确率。`verification` 对应保留版，`latest` 记录最近一次尝试。

默认从 `begin` 起计时 180 秒。到期时，支持取消的原生工作台会停止仍在核验同一请求的当前回合，保留排队的消息。已有版本保留检查记录，未测量初稿时显示超时且无已检查版本。此时回执为 `stop-without-revision`，禁止重试或调用 `deliver`。等待独立评审审批和评审期间仍计时，超时先保存终止状态与待恢复记录，再取消本回合。已有版本进入 `deliver` 时停止计时，即使恰好到期，也会按原生权限完成文件检查或报告冲突。关闭优化、结束回合或进入文件恢复时会解除计时。时限不包括开始前的检索和核验结束后的交付。

例如先提交 `{"action":"begin","answer":{"requiredFields":["title","count"]}}`，再提交 `{"action":"verify","round":0,"text":"{\"title\":\"示例\"}"}`。若缺少 count，补齐后提交 `round: 1`。值为 0 是有效字段。

#### 可选的分项核验

在 `begin` 声明与任务相关的检查，之后不能替换。以下示例使用合成数据。

```json
{
  "action": "begin",
  "answer": {
    "calculations": [
      {"field":"converted","operation":"product","inputs":[2.5,1000]},
      {"field":"rate","operation":"percent","inputs":[1,3],"tolerance":0.005}
    ],
    "requiredIds": ["PMID:12345"]
  }
}
```

- **数值复算**。在 `answer` 或单个文件规则中设置 `calculations`，每份交付物最多 16 项。程序用隔离的 `med_calc` 对原始操作数做固定运算，比较输出 JSON 的顶层数值字段。支持 `sum`、`mean`、`product`、`count`，以及按顺序取两个值的 `difference`、`ratio`、`percent`（比值乘 100）。绝对容差默认 0。上例应得到 2500，百分数 33.33 在容差内。也可以用 `{"field":"total","operation":"sum","inputFile":"rows.csv","column":"value"}` 读取数值列。输入支持带表头的 CSV、TSV 或 JSON 对象数组，最多 8 份、合计 2 MiB，与输出分开。开始时固定文件内容摘要，修改后拒绝复算。非数值、分母为零或计算失败不能通过。单份输入文件解析失败只影响引用它的检查，其他文件及内联操作数仍独立复算。复算仅核对声明的操作数、运算和结果，原始数据、公式选择及单位含义仍需核对。
- **引用来源**。在相应输出设置 `verifySources: true`，开放检索在查询前固定检查项，省略 `requiredIds`。仅用户已指定必须保留的编号才放入 `requiredIds`，其中 PMID 使用 `PMID:12345`，最终 JSON 的 `pmid` 字段仍可用数值 `12345`。至少要识别出一个编号，所有识别到的 PMID、NCT、UniProt 或 ClinVar VCV 都须在当前原生回合已成功结算的 `med_http_query`、`web_fetch` 或 MCP 工具返回内容中出现。上例仍需实际回执包含对应 PMID 才能通过。程序排除空结果、查询回显及错误字段，保留正常摘要中的否定性描述。JSON 支持 `pmid`、`other_pmid`、`pmids`、`sourcePmid` 和 `citedPmids` 等字段的标量或数组。只有无请求体的 GET（可省略方法）且请求与最终地址均为同一 NCBI PubMed ESummary 地址，且返回的 `uids`、记录 `uid`、文章 PubMed 编号和请求 `id` 相符并有标题时，才按 PMID 识别这种数字 `uid`。UniProt 使用大写编号，排除 TNM 分期和 CSS 色值。只跳过成对闭合的 HTML 脚本和样式块，未闭合标签后的编号仍会核对。每份交付物最多核对 128 个不同编号。没有额外联网查询，检查记录只引用调用标识、工具名和摘要。命中编号不能证明文章支持论点、数据真实或临床有效。
- **开放写作**。程序检查不足时，可在 `begin` 顶层给出 1–8 条 `reviewCriteria`，例如 `["指出样本范围的局限"]`。确定性检查全部通过后才申请逐次授权。批准后先复核回合、原始请求和优化开关。若上下文已变更，停止准备评审。无工具的独立评审会话按清单检查完整交付文本，每次最多 1 次模型请求、60 秒，受剩余任务时限约束，可能产生费用。清单及正文序列化后合计上限 64000 字符。结果标为 `model-reviewed-not-deterministic`。拒绝、超限、中断或无效回执均不算通过，不自动重放。重复提交字节相同的成果会沿用已有评审结果。模型判断不覆盖程序失败项。

本地状态每个会话保留最近一次成果优化的检查记录与最佳内容快照，没有待恢复文件时，新回合的 `begin` 才会替换上次记录。只用公开或合成资料，不得提交患者信息或凭据。文件限具备文件能力的会话，最多 8 份工作目录内的 UTF-8 文本文件，总计不超过 2 MiB，答复最多 64000 字符。退化时按原生写权限恢复最佳文件并复核字节摘要。权限不足、工作区切换或文件另有改动时停止覆盖，不能宣称已恢复。多个文件逐一恢复，若中途失败，在同一回合检查 `restore-pending` 后使用 `deliver` 续办。关闭优化开关后只允许在原回合用 `deliver` 完成待恢复的文件，不开放新一轮检查，原生写权限仍然生效。

原回合结束后，待恢复记录会保留。开启自动优化后，可在同一会话的后续回合选择处理方式。

- **恢复上次文件**。使用 `{"action":"deliver"}`。保持原预设、工作目录和文件权限。审批前先核对原请求、文件是否存在和内容摘要。已恢复的文件无需再写，所有文件均与保留版一致时直接返回 `restored`。存在外部改动、文件丢失或工作区变化时停止，不请求覆盖审批。需要写回时，审批只列出待写回文件。批准后重新检查，只能写入已批准的文件。
- **保留磁盘现状**。使用 `{"action":"dismiss_recovery"}`，单独确认放弃该回合的恢复记录。此操作只更新本地状态，不读取、写入或重建任务文件。即使换了工作目录、当前预设没有文件权限或原回合历史缺失，仍可在同一会话中确认放弃。成功返回 `recovery-dismissed`，此后不能通过原记录恢复文件。

拒绝写回不会自动放弃恢复。审批取消、拒绝、异常或审批期间回合发生变化时，待恢复记录仍在。完成任一处理后，回执包含原回合号和 `next: begin`，新任务可在当前回合启动，不继承旧答复或旧核验结果。

### 纯提示词 Benchmark

已有冻结合同、基线完全不使用工具且只比较提示词时，可以传入顶层布尔参数 `promptOnly: true`。例如在上面的函数中调用 `configureBenchmark(sessionId, 'qa-002', {enabled:true, allowedChanges:['prompts'], maxRounds:2, patience:2}, delivery, true)`。默认关闭。需要工具、文件产物、生态组件或运行参数干预时使用常规流程。

- 原生工作台新会话的首个回合使用 `medical_creator_rsi`。用 `create` 传入 `mode:"optimize"`、稳定的 `requestId`、`contractFile`、`contractFileSha256` 和 `spec:{name,instructions,tools:[]}`。由后端通过原生文件服务导入合同。候选用 `stage`，传入 `experimentId`、可证伪的 `proposal` 和 `spec:{instructions}` 或 `instructionsPatch`。
- 提交后优先按[临时预设](#临时预设)处理。需要正式安装时沿用原生审批，激活和自检通过才继续评测。复用常规流程的所有权检查、锁、独立评审、配对评分、停止条件和公开评测回执。恢复旧请求、取消、安装或自检异常时不自动重放。用 `inspect` 查看状态，按需调用 `diagnose`，最后通过 `run_task` 在胜出版本上交付。
- 用 `activeParent.versionId` 确定下一次修改的起点，可在 `stage` 传入 `expectedParentVersionId` 拒绝过期提案。`diffFromParent` 统计最近候选相对其实际父版本的增删行数和字符差。仍可继续比较时，基线建立、换版和首次回退会附上最多 4000 字符的指令。连续回退到相同版本或已停机时只返回摘要，用 `inspect(experimentId, versionId)` 读取全文。每侧摘要的 `perTask` 给出逐题分数、有效性和证据状态，`lowScoreCells` 最多列出 5 个有效但未满分的格子。
- 独立 Critic 的 `issues` 必须是字符串数组。批准与非空问题、违规分类或改动引用同时出现时，停止本次审查，不进入测量。有效拒绝直接生效。字段纠错最多一次，保留原判定和已核验的分类与位置。原始理由和纠正记录仅供人工复核。
- 中断后先 `inspect` 查看 `recovery.next`。若为 `reconcile`，带原实验和版本 ID 核对实际安装状态，再次查看回执。只有原首回合可按 `resume-install`、`resume-startup` 或 `resume-evaluate` 提示显式调用 `resume(experimentId, versionId)`。仅在确认未派发时重新请求安装审批。若 Critic 未给出判定、目标测量尚未开始且检查通过，可在收到 `resume-evaluate` 后复用原候选重试审查，每个候选最多显式恢复两次。未通过审查的候选不能保存或执行任务。不可再重试的失败计入候选轮数和连续审查阻断次数。已安装版本跳过安装器，已派发的目标测量不重放。重启后旧实验不能通过普通工具发起安装。在原会话使用 `medical_creator` 查看和核对回执，按需补做启动检查。继续比较需新开 Benchmark。
- 纯提示词预设没有文件写入工具。未指定输出文件时，评测指令统一要求在最终消息给出完整可见答案，避免同时要求写入 result.json。显式文件合同仍按原要求评分，文件任务请使用普通模式。
- 若基线因空答而测量不完整，先保留原失败记录。需要独立复测时，运行方可在新的首回合注册请求顶层显式传入 `baselineBundleSha256`，值为已安装基线的 64 位小写 bundle SHA-256，另需 `promptOnly:true`。新请求仍须独立提交完整基线和原合同。仅在原始基线的合同、导入字节摘要、无工具声明、包和已激活文档匹配时复用安装，并重新自检和测量。校验失败即停，不回退到重新安装。复用版本不可重复另存，不转移原实验历史或授权。每次复测单独计量，失败用量保留。
- 只精简父会话的工具列表与调度。宿主直接注册的工具仍可能显示，实际执行继续受原生权限与工具检查约束。每次持久安装仍需原生批准。报告 token 时分别记录模型的新输入、缓存读取和输出，单列目标、评审与交付消耗。

### 纯文本测量和空答

无附件、无外部服务、无工具的纯提示词 benchmark 使用精简的任务和交付说明。删除重复的工作目录、读写工具说明和空材料清单，保留公开任务、交付要求、隐私边界与独立评审。显式文件输出、普通工作台及有材料任务走原路径。成功回执只呈现决策需要的字段，保留原始存储记录。通过 `inspect` 的 `versionId` 或 `detail:"full"` 查看详细证据。

- 在首回合注册对象顶层传 `retryEmptyAnswer:true`，可对上述纯文本的每个测量单元和独立交付分别允许最多一次补发。默认关闭。它可能增加模型费用，仅在调用预算允许时开启。仅当模型、工具集、用量和原生正常结束事件均确认、没有工具调用且可见正文为空时才生效。模型和提示保持相同，第二次只能使用剩余超时时间。已获得的非空错误答案仍按原规则评分。取消、异常、截断、工具调用或计量不明时不补发。两次仍为空时保持测量不完整或交付待处理，推理块不作为答案。
- 发生补发时，`run.usage` 与 `run.elapsedMs` 包括两次消耗，`run.emptyAnswerRetry` 记录首次子调用标识、用量和第二次用量，原生事件按各自子调用标识保留。补发不增加样本数，不择优。
- 固定候选回归可额外传顶层 `candidateBundleSha256s`，按轮指定先前通过评审并已安装的纯提示词包摘要，每轮一个，数量等于 `rsi.maxRounds`，同时需要 `baselineBundleSha256`。运行方仍须按顺序提交原候选的提示词和提案。版本顺序、输入声明、合同及已安装文档均需匹配。校验失败不会回退到安装。新实验独立自检、评审、调用模型和计分。只复用安装，成绩与模型响应均不复用。固定回归测试不代表一次新的自主提出候选实验。

## 测量与最终交付

- 原生请求正常结束后，若没有可见答案且无可评分文件，该单元记为 `empty-final-answer`，质量为 `null`。整次比较标记为 `inconclusive`，保留当前版本和已发生的调用开销，计入候选上限，不消耗连续未提升次数，不自动重跑。非空错答、明确指定但未生成的文件和运行超时仍按各自规则处理。
- RSI v3 的 JSON 确定性检查可显式设置 `contract.evaluation.strictJson: true`，所有任务都需要 JSON 检查。这会拒绝 Markdown 围栏和解释文字。未指定时沿用已有合同的解析行为。
- 最终交付要求独立于候选比较。可在 Benchmark 注册请求的顶层或 `contract.delivery` 指定公开的 JSON 字段要求，也可在 `run_task` 的 `task.delivery` 中补充。格式见上例。各来源与沿用的任务要求取并集，最多 64 个非空、互异的顶层字段名。不要把参考答案或私有检查写进此处。
- 交付检查只接受原始 JSON 对象，缺字段、空字符串、null、格式不符或空答会产生 `answerCheck.status = incomplete` 和 `attention-required`。读取 `answerCheck.reason`、`missing` 及实际输出。通过结构检查只说明字段存在，仍须独立核实数值与业务约束。没有声明结构时不推断私有评分规则。已有历史回执保持原样。
- 模型默认读取优化实验的当前版本、基线、最近两轮决策与失败摘要。指定 `inspect(versionId)` 可切换所选规范，`inspect(experimentId, detail="full")` 返回完整公开详情，超大结果仍受宿主长度限制。人工查看的原始证据不受模型回执精简影响。

## 优化链路（仅在运行时开启时）

1. 「工作台 / 我的智能体」用 `sessions.create({cwd,agentPreset})` 和 retain/release 获取真实会话，经 `SessionProvider`、`conversation.content` 嵌入原生聊天。包含原生输入、流式消息、工具、权限交互；客户端不自行请求模型。
2. 角色提示词与 `medical-create`、alpha.2 的 `editing-cordis-compositions`、`cordis-plugin-development`、`cordis-composition-reference` 技能指导模型提出任务合同、组件选集和候选。原生 goal 工具可触发 base bundle 已提供的 round-driver；运行时开启 RSI 后按设置迭代。模型仍负责提出下一候选，尚无真实模型验证证明它一定完成全程。ralph 默认不启用。
3. `medical_creator create/stage` 校验并保存合同、生成真实 bundle。源码版本不可覆盖；每次安装与运行前后重算完整文件清单/摘要。一个候选只允许 instructions、tools、composition、runtime、output 一个修改族；原生策略契约见 [原生运行策略](../skills/medical-create/references/runtime-strategy.md)。
4. `install` 先走官方 sandbox escalation，再调用 `pluginManager.installBundle`。不自动批准依赖构建脚本；原生 `pendingBuilds` 等字段保留。只有 `applied` 且有效 preset 与生成声明一致，才允许试跑。其他状态不能冒充生效。
5. `evaluate` 通过 `subagents.startActivation(provider:'spawn',delivery:'caller')` 在当前对话内试跑，无需手动开窗口。父代/候选重新执行同批任务，冻结具体模型选择、合同、评审规则、经验快照、bundle 和工具接口；实际模型流派发前再次检查。候选顺序交替，output修复则先运行原输出。
6. 硬检查判断最终文本/JSON，或使用独立、禁用工具的原生评审 preset。执行不完整、配置漂移或未观察到真实模型/工具冻结证据，一律不接受。模型不能直接提交分数替代执行回执。
7. 通过后仅更新接受指针，失败保留父代。`publish` 请求用户确认保存可执行 preset，不自动入库。`output` 干预只接受修复产物，不把同一个 preset 标成新能力。下次使用保存智能体会在插件内创建独立会话，历史记录可恢复旧任务；创造会话内的试跑已经是自动原生子会话。

需要据已完成的 RSI v2 基线或配对执行提出下一项修改时，可单独调用 `diagnose(experimentId,attemptId,requestId[,taskId])`。独立无工具评审子会话只分析公开 Target 步骤元数据、有限输出摘录和公开分数，返回引用具体步骤的原因假设、单一干预建议与复验方法。它不改分数、轮次、冻结记忆或接受指针；采纳时 `stage` 带 `diagnosisId`，仍需原规则下的配对复测。普通创建、试用和 inspect 不自动产生这次模型调用。详见 RSI-082。

## 交付数值复算

对可以用公开输入独立计算的最终答案，在 `run_task` 的 `task.calculations` 声明最多 16 项检查。普通工具和纯提示词 Benchmark 都支持内联操作数。检查的顶层字段名自动并入必需字段，复算规则不进入候选评测或目标模型提示。未声明时沿用原来的结构检查。不要从模型答案、私有检查或参考答案倒推操作数。

下例是 `task` 对象。计数使用闭区间，两个端点均计入区间内。缺失或已排除的记录显式记为 `null`。

```json
{
  "input": "数值为 25、14、15、缺失。返回 JSON，below 为低于 15 的个数，within 为落在闭区间 [15,25] 内的个数。",
  "calculations": [
    {"field":"below","operation":"count","inputs":[25,14,15,null],"range":{"lower":15,"upper":25,"bucket":"below"}},
    {"field":"within","operation":"count","inputs":[25,14,15,null],"range":{"lower":15,"upper":25,"bucket":"within"}}
  ]
}
```

- 使用与单任务核验相同的隔离计算器，支持 `sum`、`mean`、`product`、`count`、`difference`、`ratio`、`percent`。内联输入为 1 至 256 个数。仅 `count` 可加 `range`，此时支持 `null`，按 `below`、`within`、`above`、`missing` 中的指定类别精确计数。需事先统一单位，程序不推断原文的单位和有效性。
- 普通工具还可用 `inputFile` 和 `column` 指明随任务移交的 CSV、TSV 或 JSON 数值列，最多 8 个文件共 2 MiB。文件列不支持 `range`。程序在执行前读取输入快照，重用源任务或继续原任务时沿用原规则。修改计算规则或相关输入文件需要新任务。
- 先看 `answerCheck.status`。只有结构通过才会复算。再读 `answerCheck.calculations.status` 和逐字段的 `fields`。结果为 `passed`、`mismatch` 或 `not-verified`。分母为零或计算器不可用时无法核实对应字段。任何字段不符或无法核实，任务均返回 `attention-required`，不会因此自动重跑。复算只覆盖声明的字段、运算和容差，仍须核对原始操作数和公式。

## JSON 分项与执行用量

版本库显示每个版本的直接执行用量及实验累计用量。评测回执的 `attempt.observations.candidate` 和可选的 `parent` 记录同一批任务的分项。这些分项不进入冻结评分摘要、摘要哈希、Critic 输入或选版规则。旧回执缺少分项时不补写。

- **格式合规率** `formatCompliance` 统计含 `json-*` 检查的任务中，原始评分文本能直接解析为 JSON 的比例。评分对象可以是最终消息或评分文件。格式合规不保证字段和值正确。
- **JSON 业务分** `businessQuality` 只对 JSON 质量检查求分，排除 v3 门槛检查。原文解析失败时可读取唯一的独立 Markdown 围栏块，允许块外说明。块内答案正确仍可得业务分，原文的格式分为零。无法解析或只有门槛检查时业务分为 `null`。
- 两项都按任务和重复次数等权平均。只有测量完整且该项在全部目标单元都有值时才报告均值。可用 `observedJsonCells` 和 `jsonCells` 核对覆盖情况。空答、评分失败、文件缺失或被改写不会补成零分。
- **用量** `resources` 记录本侧任务的直接开销。复用父版本时 `reused: true` 表示展示历史开销。实验级 `usage.observations.byRole` 区分评测设计、校准、任务执行、独立评审、Critic 和轨迹诊断。累计计入被拒候选和重试，复用父版本和修复前已记账的执行不重复累计。耗时为各执行耗时之和，不含调度对话或外部账单。
- 输入、输出、缓存读写、推理和总 Token 各自依赖报告值，缺项显示「未报告」。总量直接取报告值，不用分项推算。费用仅在回执明确给出金额且币种一致时汇总。展开实验累计用量可查看各角色记录。实验级 `usage.observations.complete` 为假时，顶层金额和币种为空。此时记录完整的角色显示「局部汇总」，金额只覆盖已记录的执行。角色自身有缺报时优先显示「用量记录不完整」。显示金额最多保留 12 位有效数字，回执保留原始精度。

## 候选审查

RSI 先校验父版本、允许修改的字段和冻结模型，再由独立 Critic 审查候选。只改提示词的候选也经过审查。审查器须检查候选是否擅自为缺失或未定义的结果指定具体答案，任务或既有方法已规定的处理方式应保留。此类拒绝使用 `unsupported-default`，公开反馈仅包含预设提示和经核实的改动位置。被拦截的候选不执行目标任务。审查通过无法证明未覆盖情形的正确性。

## 接受和停止规则

默认候选尝试最多 **1** 次，初始基线不计入；基线不合格则停止当前实验。默认连续 **1** 次无提升便停止，可通过合同的 patience 修改。这些是工程默认值，不是数学收敛证明。

候选必须通过有效性和工具证据检查，达到质量下限，整体质量不得下降。修复未通过的硬性检查本身算作改进，仍需核对重复测量的一致性。满足质量增益要求时，`quality-first` 允许在既定执行限制内增加用量。常规资源比较优先检查 Token，缺少可比 Token 时检查耗时。具体阈值和证据修复分支见 [decide](../lib/creator/evaluation.js)。评审开销不参与任务比较，观测费用不参与选版。单批配对不能证明统计显著优越性。

每轮结束后追加经验（适用合同、原始配方、改动、成败、比较证据）；当前实验继续使用原来的经验快照。经验仅供后续构造候选，不自动改控制器或冒充已经泛化的医学技能。

## 最小使用案例

包内 `examples/extraction-contract.json` 是两条输入事实提取任务，仅用于链路验证。下面的工具调用示例要求先打开工作台开关或注册 Benchmark 参数。

```json
{
  "action": "create", "mode": "optimize",
  "contract": {
    "name": "年份提取",
    "tasks": [{"id":"year","input":"提取年份，只输出JSON：该研究发表于2024年。要求键year、整数值。","checks":[{"type":"json-equals","value":{"year":2024},"required":true}]}],
    "evaluation": {"mode":"checks","qualityFloor":1}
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

缺能力时使用 `create draft QUERY`。`research:true` 在原生批准后调用已配置的调研服务。本地论文和已有实现可用 `create draft --paper FILE --module FILE --tests FILE` 导入，也可通过 `--pmcid` 指定开放论文全文。论文生成与修订使用 Creator 单独配置的模型。

`create review --draft ID` 和 `create history [ID]` 读取草稿记录。`create draft --draft ID` 续接调研，`create revise --draft ID --feedback TEXT` 修订草稿。按当前 `review.phase`、`review.digest` 与 `nextActions` 调用 `create build`。传入 `--checks FILE` 可绑定独立验收；复查与安装分别走主命令 `check --scope entry` 与 `metaharness install`。

Creator 调用所选 CLI 的 `dist/authoring/create-cli.js`。缺少该模块时返回 `requires-cli-update`。安装与验收所需的 DSH 运行时由部署配置提供。

## 安装、恢复和卸载

工作台与生成包使用相同的 DSH 版本范围。旧宿主使用 `definitions` 和按步判定的 `when`。新宿主通过 `getAll` 读取当前原生工具，通过 `include` 让列表与按名查找共享会话条件。无法枚举原生工具时中止任务。子智能体仍须支持独立上下文、预设、模型选项和深度限制。使用隔离 Profile 安装和复验，无需版本豁免。新版工作台保留会话时会显式订阅 `conversation`，让原生聊天视图显示当轮消息与已保存的历史。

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
- 未记录实际费用时，无法判断成本是否下降。质量与资源消耗按各自的评测结果报告。

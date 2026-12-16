<!-- LOCKED: false -->

# 3-01　评估四类组件

[步骤目录](./README.md) · [调用代码](../../../../../cli/commands/create/paper2plugin/assess-types.ts) · [终止点讨论](../../04-termination-points.md)

接续 [2-01](../step2-search-and-reuse/01-auto-reuse-vs-new-assessment.prompt.md)，不另发请求。逐项填写四类判断，返回 typeAssessments。没有可选入口时明确给出原因。

输入结构与第 1–3 节见 [2-01](../step2-search-and-reuse/01-auto-reuse-vs-new-assessment.prompt.md#结构化输入)。两个编号共用一次模型调用和一份输出。

## 同一请求的第 4–5 节

<!-- prompt -->
```text
## 4. 四类组件栏逐项填写细则（每栏同时收口 reuseRefs、newRefs、reason）
接续第 1–3 节的同一批功能。每行 functionId 原样取自 needs 的 id。CLI 只将你填入 reuseRefs 和 newRefs 的入口编入 3-02 的 choices。reason 必须能说明保留或排除的依据，四栏皆空的功能会直接保留为待补项。

- 4.1 cli（外部进程命令行工具）：
  - reuseRefs：仅从 availableCatalogRefs.cli 中选择已登记且命令匹配的 "catalog:正整数"，无则填 []（严禁把仓库的 "bin:*" 误填进 reuseRefs）。
  - newRefs：仅从 availableBinRefs 中选择能完成所需工作的 "bin:正整数"（上游仓库已有命令也必须填进 cli.newRefs 以生成本地 CLI 登记入口），无则填 []。
  - 若 command.kind 为 python-adapter，核对固定文件、函数签名、参数、返回类型与能力依据。已有命令优先，只有名称相似或示例出现过函数名不足以选用。若有 command.pythonProject，检查 missing。优先选同等适用且依赖完整的入口，保留其余可行入口的缺口，不能假设已安装。无入口时不得臆造 bin。
  - reason：说明匹配的目录/仓库命令、参数与版本依据，或无可用命令入口的原因。
- 4.2 mcp（外部工具协议服务 —— 仅复用，不新建）：
  - reuseRefs：仅从 availableCatalogRefs.mcp 中选择带可见 tool 且接口、返回字段满足要求的 "catalog:正整数"，无则填 []。
  - newRefs：本流程不支持自动生成新 MCP，固定填 []。
  - reason：说明目录 MCP 工具的匹配结论，或缺少对应外部服务接口的缺口。
- 4.3 skill（可执行多步规程 / 工作流）：
  - reuseRefs：仅从 availableCatalogRefs.skill 中选择能完整覆盖该流程的 "catalog:正整数"，无则填 []。
  - newRefs（按以下三分支唯一判定）：
    1) 仅调用单条现成命令、无独立多步规程或质控核对逻辑 -> 填 []；
    2) 存在独立多步流程或量表评审，且所有步骤要么由 currentModel 直接完成，要么能由本轮 <catalog_candidates> / <repo_bins> 中的可用入口承担 -> skill.newRefs 必须为 ["workflow"]；
    3) 已有能加载权重或调用服务的入口，仅缺本机资源时，按前两条选择，并在 reason 写明提供方和待配置项。若任一必需外部调用或专用权重缺少实际执行入口 -> 必须填 []（严禁一边说缺入口、一边填 ["workflow"]）。
  - reason：先切分"哪几步由 currentModel 直接做、哪几步由哪个 catalog:* / bin:* 承担"；若填 [] 则明确写出所缺操作与原文依据。
- 4.4 dsh-plugin（Cordis 运行时控制插件及已登记原生环境工具插件）：
  - reuseRefs：从 availableCatalogRefs["dsh-plugin"] 中选择版本与接口完全匹配的 "catalog:正整数"（既包括同角色、同运行干预契约的宿主机制插件，也包括目录中已有的 role="environment" 且可见 tool 与输入输出匹配的工具型插件候选），无则填 []。
  - newRefs：仅限宿主运行时控制机制（不含 environment），从以下 4 个枚举角色中选择材料具备"真实宿主 Service/Hook 接入点 + 跨步状态 + 开关前后可观测行为差异"的项，无依据填 []：
    1) "orchestration"：通过 ctx.on('agent/created' | 'session/event') Hook 配合 agents/tools Service（或必要时替换 agent-loop 的 AgentFactory），按跨步运行状态自动触发任务切换、子代理调度、重试或停止；
    2) "contextMemory"：消费 systemPrompt Service 注册动态 section/context（或必要时替换 sessionPersistence Service），跨回合保存、筛选或压缩信息并动态注入上下文；
    3) "permissions"：消费权限/工具 Service 提供前置策略门控（或必要时替换 sandboxPolicy Service），依据会话状态与策略动态拦截或放行操作；
    4) "evaluationFeedback"：通过 ctx.on('session/event') Hook 监听运行事件/输出做校验评分，并通过自有评价 Service、上下文回注或触发 followup 自动改变下一步行动。
  - reason：写明命中角色的接入方式（消费哪个 Service / 挂哪个 Hook，是否真有必要替换原生 Service）、跨步状态与可观测干预；一次性领域分析流程、静态算分、模拟判定或单纯写审核日志不改变宿主运行行为，必须排除并说明原因。

## 5. 输出格式与完整性硬约束
- 5.1 功能全覆盖：typeAssessments 数组必须与 <needs> 一一对应，每个 needs[].id 恰好生成一行 functionId，禁止遗漏、重复或新增 ID。收到校验反馈时，以本次 <needs> 的 functionIds 为准，只返回这些功能的完整四栏。已通过校验且未列出的行由 CLI 保留。
- 5.2 字段结构严格：每行必须包含 functionId、cli、mcp、skill、dsh-plugin；每个类型栏必须精确为 {"reuseRefs":[],"newRefs":[],"reason":"说明"} 对象，reason 用中文写明具体依据或缺口（不超过 1000 字，专有名词与代号保留原样）。
- 5.3 纯 JSON 输出：只返回如下结构的单个 JSON 对象，不加代码围栏或任何解释文字：
{"typeAssessments":[{"functionId":"need-id","cli":{"reuseRefs":[],"newRefs":[],"reason":"..."},"mcp":{"reuseRefs":[],"newRefs":[],"reason":"..."},"skill":{"reuseRefs":[],"newRefs":[],"reason":"..."},"dsh-plugin":{"reuseRefs":[],"newRefs":[],"reason":"..."}}]}
```

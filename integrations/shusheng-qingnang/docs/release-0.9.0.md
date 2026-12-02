# DSH-Med 医学创造 0.9.0-alpha2.1

## 单一组件入口

创造 preset 仅注册 `medical_creator` 和 `med_cli` 两个控制工具。检索、材料读取、邻居、entryedit、paper2plugin 和组件安装复用现有 DSH-Med CLI。删除 `qingnang_creator_search/neighbors/materials` 的实现及全局注册，取消 `medical_ecosystem` 的模型入口。医学创造会话屏蔽其他旧插件继承来的同类目录工具；任务子会话仅保留 preset 明确装配的工具，不再放行三个目录工具。

包名、preset 标识、HTTP 路由与存储路径保留兼容，已有智能体和对话不迁移。原始青囊项目不修改。UI 仍读取目录快照用于列表；它不向 Agent 注入工具或全局提示词。

## 组件选择与生效

`medical_creator inspect` 返回已准备组件的 `preparedComponents` 与原生 binding。create/stage 的选择只写入 `spec.skills/mcps/bindings`，`componentDecisions:[{entryId,reason}]` 记录未采用原因。派生的 `componentReview` 区分 source-only、prepared-but-unbound 和 bound-in-spec；安装和启动回执才证明当前加载情况。不会自动安装所有搜索结果，也不会把 Skill 的文本加载视为其外部服务已接入。

## 检查与交付

启动预检按实际 alpha.2 注册边界逐工具检查输出 schema。输入 schema 的合法扩展字段不再被输出子集误拒；样例校验器不能覆盖的约束明确返回 not-validated，不删除约束后宣称通过。错误和警告带具体工具名。

生成器可声明 `spec.artifactChecks:[{tool,inputField,passField}]`，例如 `{tool:"validate_result",inputField:"text",passField:"ok"}`。该检查工具须接收最终文件全文，并把结构化结果渲染为 JSON 文本（如 `{"ok":true,"details":[]}`）。原生事件记录输入内容哈希、调用状态与布尔结果；任务结束后读取观察到的原生 write/edit 产物，核对精确字节。后续修改会令匹配失效。`inspect runId` 重新核对当前字节，历史运行回执保持原状。

这是声明的检查器对相同内容给出的结果，不证明检查器本身正确。纯文本 pass、缺失布尔结果、失败调用均不提升为通过；未声明检查器、Shell 直接生成文件、仅聊天回答不在这层文件见证覆盖内。正式同批任务验收继续由已有 checks/rubric 评测完成；artifactChecks 在同一优化实验中保持冻结。

工作台显示实际调用数、外部页面受阻数、组件接入和任务结束时的文件检查状态。普通创建不要求基线。保存仍须用户点击。

## 验证

记录位于研究目录 `meta-harness/evidence/CREATOR-014`。包含 native contract、组件选择、文件修改失效和后台回执持久化回归。安装包通过当前 Desktop alpha.2 的真实 schema 校验器检查；不据此宣称已在 Desktop 加载、执行了模型任务或具有医学效能。

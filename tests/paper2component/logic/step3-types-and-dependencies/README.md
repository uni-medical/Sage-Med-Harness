<!-- LOCKED: false -->

# 步骤 3：确定组件类型与依赖（`routingPlan.typeAssessments` & `routingPlan.items`）

对应总流程文档 [README.md](../README.md#3-确定组件类型与依赖) 第 **③ 类型和依赖** 步，以及分流细则 [01-target-routing.md](../01-target-routing.md)。

## 1. 本步代码执行链与提示词对照

| 子环节 | 执行性质 | 源码位置 | 对应提示词文件 |
|---|---|---|---|
| 3.1 `--type auto` 逐功能四类组件适用性评估（`typeAssessments`） | **LLM 提示词**（`structuredReply`，目标方案扩充为**最多 5 次请求**；每个 `functionId` 独立填写 `cli` / `mcp` / `skill` / `dsh-plugin` 四栏的 `reuseRefs`、`newRefs` 与 `reason`） | [assess-types.ts](../../../../cli/commands/create/paper2plugin/assess-types.ts#L17-L60) · [plan.ts](../../../../cli/commands/create/paper2plugin/plan.ts#L104-L107) | [01-type-applicability-assessment.prompt.md](./01-type-applicability-assessment.prompt.md) |
| 3.2 派生逐功能可选操作表（`planChoices`） | **程序确定性执行**：将 `typeAssessments` 中通过校验的 `reuseRefs` 与 `newRefs` 展开为合法 `{type, decision, reuseRef, binRef, role}` 菜单注入提案提示词 | [assess-types.ts](../../../../cli/commands/create/paper2plugin/assess-types.ts#L63-L74) | —（确定性投影） |
| 3.3 `--type auto` 组合提案、唯一主项分工、工具绑定与依赖图规划（`items`） | **LLM 提示词**（`structuredReply`，目标方案扩充为**最多 5 次请求**；最后 1 次整稿规划允许将局部未通过的新建项隔离降级为 `skip` 保留其余合法项；现行代码为 3 次） | [plan.ts](../../../../cli/commands/create/paper2plugin/plan.ts#L108-L156) · [routing.ts](../../../../cli/commands/create/paper2plugin/routing.ts#L202-L383) | [02-joint-routing-proposal.prompt.md](./02-joint-routing-proposal.prompt.md) |
| 3.4 主项/支持项可达性核对与拓扑无环校验（`assignTypes` / `dependencyOrder`） | **程序确定性执行**：验证每个可交付功能有且仅有 1 个主项（`primaryId`），所有支持项（`supportIds`）从主项沿 `requires`/`uses` 可达，且 `requires` 无环 | [assess-types.ts](../../../../cli/commands/create/paper2plugin/assess-types.ts#L85-L121) · [routing.ts](../../../../cli/commands/create/paper2plugin/routing.ts#L95-L111) | —（确定性校验） |
| 3.5 默认四角色运行机制路径（未指定 `--type` / `--role` 时的传统机制评估） | **LLM 提示词**（`maxTokens >= 65536`，目标方案扩充为**最多 5 次请求**，最后 1 次自动剥离失实引文降级对应角色为 `unsupported`；现行代码为 2 次） | [entry-add-mechanisms.ts](../../../../cli/commands/create/entry-add-mechanisms.ts#L125-L180) | [03-default-four-role-mechanisms.prompt.md](./03-default-four-role-mechanisms.prompt.md) |

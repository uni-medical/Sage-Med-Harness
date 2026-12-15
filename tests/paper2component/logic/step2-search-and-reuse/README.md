<!-- LOCKED: false -->

# 步骤 2：检索已有组件，判断复用或新建（`routingPlan.candidates`）

对应总流程文档 [README.md](../README.md#2-检索已有组件判断复用或新建) 第 **② 复用** 步。

## 1. 本步代码执行链与提示词对照

在现行代码中，**找候选（召回）由程序确定性完成，能否复用（精排裁决）按入口分确定性精确匹配或 LLM 逐功能评估**：

| 子环节 | 执行性质 | 源码位置 | 对应提示词文件 |
|---|---|---|---|
| 2.1 `--type auto` 逐功能检索正式目录候选（`routingPlan.candidates`） | **程序确定性执行**（无 LLM 调用）：仅纳入 `searchable && trust === 'formal' && !planned` 且非 `dsh-native:*` 的条目；对每项 `need` 依次执行显式 ID/名称/固定仓库同 revision+bin 精确匹配、全文组合检索 Top-6、`operation` 补充检索 Top-4，按 Entry ID 去重合并 `matches` 并编号 `catalog:1..N` | [route-sources.ts](../../../../cli/commands/create/paper2plugin/route-sources.ts#L49-L103) | —（确定性召回） |
| 2.2 纯需求（无材料）唯一正式条目覆盖判定与 `--type cli` 同版本同命令复用 | **程序确定性执行**（无 LLM 调用）：`coveredEntry()` 要求精确 ID 或规范化任务唯一命中；`matchingRepoCli()` 核对仓库、40 位 revision 与 `bin` 完全一致后由 `automaticCompositionReport()` 包装组合草稿 | [entry-add-existing.ts](../../../../cli/commands/create/entry-add-existing.ts#L13-L32) · [entry-add-paper.ts](../../../../cli/commands/create/entry-add-paper.ts#L165-L169) · [entry-compose.ts](../../../../cli/commands/create/entry-compose.ts#L8-L44) | —（确定性复用） |
| 2.3 `--type auto` 逐功能核对已有候选复用（`reuseRefs`）或新建（`newRefs`） | **LLM 提示词**（`structuredReply`，与步骤 3 的四类适用性矩阵同一次请求完成，核对候选版本、入口、输入输出与缺口） | [assess-types.ts](../../../../cli/commands/create/paper2plugin/assess-types.ts#L17-L60) · [plan.ts](../../../../cli/commands/create/paper2plugin/plan.ts#L104-L107) | [01-auto-reuse-vs-new-assessment.prompt.md](./01-auto-reuse-vs-new-assessment.prompt.md) |
| 2.4 单角色 Plugin 路径（`--role ROLE`）候选复用或新建二选一 | **LLM 提示词**（在 `paperPluginPrompt` 末尾附加同角色真实候选列表，命中时只返回 `{"reuseEntryId","reason"}`） | [entry-add-paper.ts](../../../../cli/commands/create/entry-add-paper.ts#L284-L309) | [02-single-plugin-reuse-decision.prompt.md](./02-single-plugin-reuse-decision.prompt.md) |

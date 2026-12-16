<!-- LOCKED: false -->

# 步骤 3　选择组件类型与依赖

[全部提示词](../README.md) · [总流程](../../README.md) · [本步流程图](../../diagrams/02-steps/step-3-plan.png) · [提示词全景图](../../diagrams/01-overview/prompt-panorama.svg) · [四个终点](../../04-termination-points.md)

把各批评估合并为一份计划。每项功能确定一个主项，辅助项通过实际调用关系连接。支持同篇生成多种类型，各自负责不同结果。

逐项核对入口与证据，再统一校验覆盖、唯一主项和依赖。重试后仍无法隔离冲突并形成有效计划时到 [E01](../../04-termination-points.md#e01)。有依据的单项跳过进入汇总，其他目标继续。

CLI 从 `typeAssessments` 提取 `choices`。3-02 只处理有选项的功能，输出 `items`。第四阶段按 `items[].functionIds` 找回需求与验收条件。 [查看五步字段对应关系](../README.md#五步如何传递数据)

| 提示词 | 使用方式 |
|---|---|
| [3-01　评估四类组件](./01-type-applicability-assessment.prompt.md) | 接续 [2-01](../step2-search-and-reuse/01-auto-reuse-vs-new-assessment.prompt.md)，不另发请求。逐项填写四类判断，返回 typeAssessments。没有可选入口时明确给出原因。 |
| [3-02　全局组合规划](./02-joint-routing-proposal.prompt.md) | 输入已评估的 choices、证据、可用入口和 coverage，输出 items。覆盖本次有选项的功能。定向修订只输出指定项，与原稿中其他项合并校验。 |
| [3-03　提取四类宿主机制](./03-default-four-role-mechanisms.prompt.md) | 仅在未指定类型与角色时调用。输入材料和允许的宿主挂载点。最多尝试两次，最终仍无法回查的引文会使相应角色降级。 |

[如何同步提示词](../../README.md#提示词调用全景)

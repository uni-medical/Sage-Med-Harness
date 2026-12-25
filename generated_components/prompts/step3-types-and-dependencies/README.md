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
| [3-03　提取四类宿主机制](./03-default-four-role-mechanisms.prompt.md) | 机制路线使用统一的判定规则。全文评估与定向复审分别传入本次角色和允许的根字段。最多尝试两次，最终仍无法回查的引文会使相应角色降级。 |

批量清单的 `route: "mechanisms"` 进入 3-03。CLI 用有原文依据的角色构建 `needs` 和 `items`，逐项把 `hook`、`state`、`intervention`、`observableEffect` 和引文交给 4-05。`auto` 的 3-02 也会把选定的插件交给同一份 4-05。两条入口共用 5-02 的独立检查。

[如何同步提示词](../../README.md#提示词调用全景)

补读来自同一已核实原件时，3-03 可联合读取原材料与补读范围中的触发条件和动作。各段编号、引文和摘要分别核对。

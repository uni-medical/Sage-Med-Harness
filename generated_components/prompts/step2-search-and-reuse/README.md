<!-- LOCKED: false -->

# 步骤 2　检索与复用

[全部提示词](../README.md) · [总流程](../../README.md) · [本步流程图](../../diagrams/02-steps/step-2-reuse.png) · [提示词全景图](../../diagrams/01-overview/prompt-panorama.svg) · [四个终点](../../04-termination-points.md)

CLI 在正式目录检索，模型核对候选的入口、版本和可承担的操作。复用项保留原有 ID 和版本。

自动模式下 2-01 与 3-01 共用一次请求，每批最多 4 项。四栏都为空时记录原因，跳过该功能的组合规划。只补缺漏、重复或无效行，重试后仍缺完整判断才到 [E01](../../04-termination-points.md#e01)。

从第一阶段接收归组后的 `needs`。CLI 用操作、输入输出和约束检索，按 `id` 补充目录候选、仓库命令和原文。2-01 与 3-01 按同一个 `functionId` 填写一份四栏评估。[查看五步字段对应关系](../README.md#五步如何传递数据)

| 提示词 | 使用方式 |
|---|---|
| [2-01　判断复用与新建](./01-auto-reuse-vs-new-assessment.prompt.md) | 输入需求、原文、候选、仓库入口。此段与 [3-01](../step3-types-and-dependencies/01-type-applicability-assessment.prompt.md) 在同一请求内拼接，中间加入通用执行条件，合计返回一份 typeAssessments。 |
| [2-02　指定角色时判断插件复用](./02-single-plugin-reuse-decision.prompt.md) | 仅在单插件入口需要判断复用时追加到 [4-05](../step4-generate-and-precheck/05-dsh-plugin-generate-and-precheck.prompt.md)。命中则返回 reuseEntryId 和 reason，否则生成插件。 |

[如何同步提示词](../../README.md#提示词调用全景)

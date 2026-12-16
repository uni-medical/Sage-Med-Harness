<!-- LOCKED: false -->

# 步骤 1　提取论文中的真实功能

[全部提示词](../README.md) · [总流程](../../README.md) · [本步流程图](../../diagrams/02-steps/step-1-functions.png) · [提示词全景图](../../diagrams/01-overview/prompt-panorama.svg) · [四个终点](../../04-termination-points.md)

从原文或用户指定的范围提取功能。按能独立提供的输入、独立交付的结果分组，保留方法运行必需的条件和引文。

长文分批并行提取，保留全局片段编号。引文有误时只纠正出错批次。允许单批为空，汇总后仍无可定位方法或校验最终失败才到 [E01](../../04-termination-points.md#e01)。

交给第二阶段的 `needs` 由 CLI 根据 1-03 的 `groups` 还原，含每个功能的输入、操作、输出、验收条件、约束与原文依据。 [查看五步字段对应关系](../README.md#五步如何传递数据)

| 提示词 | 使用方式 |
|---|---|
| [1-01　公开材料检索](./01-pure-query-research.prompt.md) | 无本地材料或指定检索时，按入口选择下列一段。双路输出 paperQuery 与 repoQuery，仅检索文献时输出 query。 |
| [1-02　提取功能](./02-extract-needs.prompt.md) | 输入 request、passages 和可选的 batch。CLI 按请求范围附加通用或定向规则，核验全部引文编号并保留最相关的前四条。返回 needs。 |
| [1-03　跨批分组](./03-group-needs.prompt.md) | 汇总初筛结果后调用。输入 input.initial，输出 groups，每个原始 ID 恰好出现一次。仅一项时直接沿用。 |

[如何同步提示词](../../README.md#提示词调用全景)

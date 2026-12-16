<!-- LOCKED: false -->

# 步骤 5　审阅、验收与修复

[全部提示词](../README.md) · [总流程](../../README.md) · [本步流程图](../../diagrams/02-steps/step-5-review.png) · [提示词全景图](../../diagrams/01-overview/prompt-panorama.svg) · [四个终点](../../04-termination-points.md)

宿主逐项审阅，确认摘要后按组件类型验收。未生成的功能单列。有制品或复用 ID 的组件只使用 `candidate` 和 `formal`。待审阅或未通过验收的组件保留 `candidate`，按 `reason` 和 `nextActions` 选择补条件、重验或修订。

整稿修订回到 1-02，指定目标修订回到 3-02 并沿用已有评估。检查脚本无效时只重做失败项。开启修复后，每项最多实际重验 10 轮，单轮 6 份提案都无效且没有待裁决争议时暂停该项。汇总时区分[验收受阻、部分交付与完整交付](../../04-termination-points.md#e02)。

[批量流程](../../README.md#批量生成审阅与断点恢复)中，5-03 按功能 ID 获取 1-03 归并后的要求和引文。断言确定后先保存用例，再执行任务。失败时由 5-04 核实差异，修订后仍用相同用例。审阅者确认最终草稿和对应的检查摘要。

5-05 若在开启额外推理时收到 `finish_reason=length`，CLI 不接收残缺实现，关闭额外推理后重试。同一插件本次修复的后续轮次沿用这一设置，其他组件不受影响。模型输出上限和验收条件保持不变。

按 `review.digest` 确认版本。由 `outcomes[].entryId` 对照组件、验收和联合检查，未交付的功能用 `pending` 回查原需求、评估理由和 `planningIssues`。 [查看五步字段对应关系](../README.md#五步如何传递数据)

| 提示词 | 使用方式 |
|---|---|
| [5-01　宿主审阅指引](./01-host-draft-review-guidance.prompt.md) | 随草稿返回给宿主，供其读取 review 和 nextActions。CLI 在此处不另发模型请求。 |
| [5-02　生成插件独立检查](./02-independent-checks-generate.prompt.md) | 输入查询、角色、源码和自测，可另附上一版检查与反馈。输出 checks.mjs。接口或语法校验失败时最多共尝试 3 次。Skill 的加载检查由程序生成。 |
| [5-03　实跑 Skill 固定用例](./03-skill-live-synthetic-task.prompt.md) | 适用于无工具绑定的自动 Skill。单篇可用 `--cases` 指定用例，批量默认加 `--paper-cases` 从论文和 4-01 的两份输入制定断言。DSH 实跑时只接收技能名称、输入和要求，CLI 在本地核对加载事件和预期值。 |
| [5-04　复核 Skill 的失败规则](./04-skill-failure-rule-review-and-revise.prompt.md) | 只传失败字段路径、原文、计划与正文。复发和回归时另附上次假设或修改前步骤。返回原因、原文和可区分规则的反例，或明确依据不足。 |
| [5-05　修复插件](./05-plugin-admission-repair.prompt.md) | 根据失败阶段选择一种输出约束，附上失败记录与允许查看的材料，并复用 [4-05](../step4-generate-and-precheck/05-dsh-plugin-generate-and-precheck.prompt.md) 的公共契约。独立验收文件只读。 |
| [5-06　裁决独立检查争议](./06-independent-checks-referee.prompt.md) | 输入带行号的检查、原文、失败描述和允许勘误的接口对。裁决只允许驳回、暂停复核或提出接口勘误，CLI 再校验行号、调用与替换内容。 |

[如何同步提示词](../../README.md#提示词调用全景)

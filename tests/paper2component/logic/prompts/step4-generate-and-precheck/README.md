<!-- LOCKED: false -->

# 步骤 4　生成和预检

[全部提示词](../README.md) · [总流程](../../README.md) · [本步流程图](../../diagrams/02-steps/step-4-precheck.png) · [提示词全景图](../../diagrams/01-overview/prompt-panorama.svg) · [四个终点](../../04-termination-points.md)

只为计划新建的目标生成内容。已有条目保留引用。CLI 封装已核实的命令，Skill 写操作步骤，插件实现宿主行为。

自动 Skill 的执行条件、生成和静态复核各用独立请求。复核失败后，4-02 对照同一目标上一份送审提案和问题引文修改。下一轮 4-03 只读新正文、要求、原文和两例输入，独立判断。插件按接口校验和自测结果修订。未交付的目标单列，汇总后没有新建或复用组件才到 [E01](../../04-termination-points.md#e01)。

由目标 `id` 确定自动 Skill 的安装名，按 `functionIds` 取回原需求。每步的 `calls` 列出调用条件、工具 ID 和参数。交给第五阶段的是已生成制品、复用入口与 `outcomes`。 [查看五步字段对应关系](../README.md#五步如何传递数据)

| 提示词 | 使用方式 |
|---|---|
| [4-01　预检执行条件与设计用例](./01-route-skill-preflight-and-probes.prompt.md) | 按需求提供起始输入、目标结果、完成条件、原文、当前模型和可用绑定。隐藏规划假设。CLI 提供可用引文编号或要求原文。输出缺口或正常例与一处替换。CLI 按 `boundary.before` 定位唯一片段并替换为 `after`。纠错时锁定正常例，只重写替换和预期。 |
| [4-02　生成 Skill](./02-route-skill-generate.prompt.md) | 输入目标、步骤、原文和 allowedToolRefs。输出结构化步骤与自检。CLI 核对绑定编号并写入实际工具名和版本。 |
| [4-03　独立复核 Skill](./03-route-skill-static-review.prompt.md) | 输入正文、实际绑定、原文和两例的输入，隐藏预期。返回推演结果、notes 和有证据的 defects。仅缺陷触发重新生成。 |
| [4-04　显式生成单个 Skill](./04-explicit-skill-generate.prompt.md) | 指定 --type skill 时使用。输入材料、查询、反馈与已核实的仓库版本，输出含 skillMd 的对象。清单校验失败时带错误重试，含首次最多 3 次。 |
| [4-05　生成 DSH 插件](./05-dsh-plugin-generate-and-precheck.prompt.md) | 根据固定角色、替换范围、材料和接入契约生成实现及自测。CLI 按角色追加宿主接口和检查要求，预检失败时回传错误。生成与修复共用第 2–6 节。 |

[如何同步提示词](../../README.md#提示词调用全景)

4-05 只拼接当前角色的宿主说明。实现与自测分别校验，诊断一起返回。

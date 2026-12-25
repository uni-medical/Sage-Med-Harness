<!-- LOCKED: false -->

# Paper2Component 结构化提示词

[总流程](../README.md) · [图表索引](../diagrams/README.md) · [可点击的调用全景图](../diagrams/01-overview/prompt-panorama.svg) · [四个终点的原因分析](../termination-analysis/README.md)

五步共 19 份文档。正文以提交 `39f432384` 中各文件的重写版为底稿，保留输入标签、分节判据、字段约束、输出示例和适用的纠错模板。自动模式从 [1-02](./step1-extract-functions/02-extract-needs.prompt.md) 开始阅读。

首次只读检索、提取和类型评估可直连配置的模型。制订 3-02 方案、起草、修订、设计或复核用例，以及选锁或改用其他固定版本都走[同一个 DSH 会话入口](../../../../cli/commands/create/paper2plugin/dsh-session.ts)。每次提案使用独立会话，禁止调用工具。实跑时只允许加载指定 Skill。CLI 负责拼接本阶段材料、校验返回值、保存文件和执行验收。草稿的私有研究报告记录 [`authorSessions`](../03-schema-prompts.md)，可与固定用例和修订的会话记录分开核对。

| 步骤 | 提示词 |
|---|---|
| [步骤 1　提取论文中的真实功能](./step1-extract-functions/README.md) | [1-01　公开材料检索](./step1-extract-functions/01-pure-query-research.prompt.md)<br>[1-02　提取功能](./step1-extract-functions/02-extract-needs.prompt.md)<br>[1-03　跨批分组](./step1-extract-functions/03-group-needs.prompt.md) |
| [步骤 2　检索与复用](./step2-search-and-reuse/README.md) | [2-01　判断复用与新建](./step2-search-and-reuse/01-auto-reuse-vs-new-assessment.prompt.md)<br>[2-02　指定角色时判断插件复用](./step2-search-and-reuse/02-single-plugin-reuse-decision.prompt.md) |
| [步骤 3　选择组件类型与依赖](./step3-types-and-dependencies/README.md) | [3-01　评估四类组件](./step3-types-and-dependencies/01-type-applicability-assessment.prompt.md)<br>[3-02　全局组合规划](./step3-types-and-dependencies/02-joint-routing-proposal.prompt.md)<br>[3-03　提取四类宿主机制](./step3-types-and-dependencies/03-default-four-role-mechanisms.prompt.md) |
| [步骤 4　生成和预检](./step4-generate-and-precheck/README.md) | [4-01　预检执行条件与设计用例](./step4-generate-and-precheck/01-route-skill-preflight-and-probes.prompt.md)<br>[4-02　生成 Skill](./step4-generate-and-precheck/02-route-skill-generate.prompt.md)<br>[4-03　独立复核 Skill](./step4-generate-and-precheck/03-route-skill-static-review.prompt.md)<br>[4-04　显式生成单个 Skill](./step4-generate-and-precheck/04-explicit-skill-generate.prompt.md)<br>[4-05　生成 DSH 插件](./step4-generate-and-precheck/05-dsh-plugin-generate-and-precheck.prompt.md) |
| [步骤 5　审阅、验收与修复](./step5-review-and-admission/README.md) | [5-01　宿主审阅指引](./step5-review-and-admission/01-host-draft-review-guidance.prompt.md)<br>[5-02　生成插件独立检查](./step5-review-and-admission/02-independent-checks-generate.prompt.md)<br>[5-03　实跑 Skill 固定用例](./step5-review-and-admission/03-skill-live-synthetic-task.prompt.md)<br>[5-04　复核 Skill 的失败规则](./step5-review-and-admission/04-skill-failure-rule-review-and-revise.prompt.md)<br>[5-05　修复插件](./step5-review-and-admission/05-plugin-admission-repair.prompt.md)<br>[5-06　裁决独立检查争议](./step5-review-and-admission/06-independent-checks-referee.prompt.md) |

## 五步如何传递数据

**第一阶段交给第二阶段的是归组后的 `needs`。** 1-02 提取有引文的功能，1-03 只决定哪些 ID 归为一组。CLI 保留原文和每项条件，用分组结果重建功能清单。只有一项功能时，直接沿用。[查看第一步到第二步的字段流向图](../diagrams/02-steps/step-2-reuse.png)

| 从哪一步来 | 模型返回什么 | CLI 怎样处理，下一步实际读什么 |
|---|---|---|
| 1-02 → 1-03 | `needs[]`，含 `id / input / operation / output / success / constraints / passageIds` | 校验全局片段编号，取回引文。只把前六个字段作为 `input.initial` 交给分组，原文依据单独保留 |
| 1-03 → 2-01 | `groups`，每组首个 ID 代表交付结果 | CLI 根据 ID 合并原记录，保留子项 `parts`。用操作、输入、输出和约束检索目录。`<needs>` 携带本批 `functionIds`、合并后的 `needs`、主引文和补充引文。另附 `materials`、`catalog_candidates` 和 `repo_bins` |
| 2-01 与 3-01 → 3-02 | 每个 `functionId` 一行 `typeAssessments`，四栏各给 `reuseRefs / newRefs / reason` | **两段共用一次请求**。CLI 核对每行，汇总为 `choices`。无选项的功能进入 `pending`，其余交给 3-02，沿用原候选编号 |
| 3-02 → 第四阶段 | `items[]`，含目标 `id`、`functionIds`、复用或生成决策、依赖与证据 | CLI 校验分工和依赖。用 `functionIds` 找回原功能和 `success`，派生 `expected`。复用项保留原入口，新建项按依赖顺序生成。未交付的功能单列 |
| 4-01 → 4-02 → 4-03 | 执行缺口或两组用例、Skill 步骤、独立复核结论 | 4-02 读取计划和绑定。4-03 获取渲染后的正文与用例输入，预期结果留在本地。复核发现问题时，4-02 用 `previous_skill` 回看上一份送审提案、引文和问题。CLI 直接核对仓库命令，插件走 4-05 |
| 4-01 → 5-03 → 5-04 | `requirements`、`passages`、可选的 `focus_need`、`inputs` → 固定断言 → 失败字段路径与差异类别 | 5-03 先按原文定字段，再用两例推导预期。DSH 加载 Skill 后只看输入和字段要求。CLI 本地比对，5-04 对照原文逐步复核失败原因 |
| Python 入口 → 5-02 → 构建 | `python_contract` → `inputs` → 正序与逆序的 `expected` | 只用公开接口和功能要求。CLI 冻结两次计算都支持的用例，按原输入调用已安装命令。脚本保留启动检查 |
| 源码缺口 → 3-02 → 子稿 | `source_review` 中的同一提交、入口、增补文件与缺失项 | DSH 决定补齐源码或重新规划。原稿保持可回查，子稿另行审阅 |
| Python 职责 → 3-02 与 5-02 | `functionContract.component` 和 `python_contract.component` 取同一份 `target`、`functionIds`、`capabilities`、`dependencies`、`callers`、`sharedRequirements` | 按 `requirements.id` 核对当前函数的职责，区分它调用的上游和使用它的下游。独立出题不接收源码引文或其他组件的实现 |
| 第四阶段 → 第五阶段 | 已生成的内容，或明确的失败原因 | CLI 汇总 `outcomes`、制品、复用引用和缺口。宿主按 `review.digest` 审阅，逐项构建与验收。用 `entryId` 串起 `components`、`admissions` 和 `jointCheck`，最后核对功能覆盖 |

**3-02 如何定位依据**　`catalog_and_bins` 中的 `sharedRefs` 标出多个功能共用的入口，`binPassageIds` 指向仓库中可能提及命令、符号或路径的段落。两者只辅助定位，输出仍须提供可核对的证据。

**运行资源如何传递**　1-02 保留资源约束。2-01 与 3-01 在 `reason` 区分没有入口和仅缺配置。3-02 按[资源字段约定](../03-schema-prompts.md#运行资源)为新建项声明 `requiredResources`。CLI 合并复用提供方和必需依赖的资源后，交给 4-01、4-02 或 4-05。5-01 按 `components[].missingResources` 告知所缺配置和重新验收命令。资源存在与否由 CLI 核实。

### 跟踪同一个功能

假设使用者提交一张表，希望知道哪些必填字段缺失。下面的 ID 仅用于说明字段如何关联。

1. **提取和分组。** 1-02 提取 `read-rows` 和 `check-fields`。1-03 返回 `{"groups":[["check-fields","read-rows"]]}`。CLI 保留两处引文，把读取行和检查字段列为同一功能的操作。
2. **检索。** 2-01 的 `<needs>` 只有一个 `id="check-fields"`。输入是原始表格，最终输出是缺失字段清单。CLI 另外提供检索结果。`read-rows` 保留为内部操作，不重复评估。
3. **选型。** 3-01 按 `functionId="check-fields"` 填写四栏。若有可行入口，3-02 可为它选择目标 `id="table-check"`，并写 `functionIds=["check-fields"]`。
4. **生成。** CLI 按 `functionIds` 找回输入和完成条件。若交付为 Skill，4-02 为 `table-check` 生成步骤，4-03 独立检查能否按原文列出缺失项。
5. **验收。** 沿 `typeAssessments[].primaryId="table-check"` 查 `outcomes` 和 `components`，再用 `entryId` 核对验收记录。若仅有 `supportIds` 对应的工具通过，该功能仍未交付。若第三阶段四栏均空，直接查 `pending` 和该功能的四条原因，此时没有组件 ID。

<details>
<summary>展开查看第 2 步收到的 needs 示例</summary>

假设 1-02 提取的 `read-rows.output` 和 `check-fields.input` 都是“已读取的行”。[分组代码](../../../../cli/commands/create/paper2plugin/routing.ts)去掉这个重复的外部输入，按执行顺序合并操作，按主项在前的顺序保留结果和完成条件。原文片段编号由 CLI 核验后换成引文。下例使用虚构的两句原文。

```json
{
  "functionIds": ["check-fields"],
  "needs": [{
    "id": "check-fields",
    "input": "原始表格",
    "operation": "逐行读取\n检查必填字段",
    "output": "缺失字段清单\n已读取的行",
    "success": "逐行列出缺失字段\n行号与原表一致",
    "constraints": ["保留行号"],
    "evidence": {"sourceRef": "paper:1", "quote": "逐行列出缺失的必填字段。"},
    "supplementaryEvidence": [{"sourceRef": "paper:1", "quote": "读取表格并保留原始行号。"}]
  }]
}
```

这是 [2-01](./step2-search-and-reuse/01-auto-reuse-vs-new-assessment.prompt.md#结构化输入) 的 `<needs>` 内容。`groups` 和 `parts` 留在分组与溯源环节。`<catalog_candidates>` 和 `<repo_bins>` 由 CLI 另外提供。模型在 [3-01](./step3-types-and-dependencies/01-type-applicability-assessment.prompt.md) 的输出里只为 `check-fields` 填一行。

</details>

实际样本可查[逐功能跟踪表](../../runs/d01-trajectory-20261215T1312Z/need-flow.csv)。例如 `batch=baseline`、`id=0371`，从 `partIds` 看归组前的功能，沿 `functionId → availableTypes → plannedPrimary → primaryId → entryId` 查到验收结果。[统计方法和原始条件](../../runs/d01-trajectory-20261215T1312Z/README.md)

### 失败后返回哪里

- 原文编号错误回 1-02 的原批次，分组遗漏回 1-03，四栏评估只补无效行。缺少评估行不能当成四栏均空。
- 3-02 有冲突时先纠错。最后一次仍有局部冲突，按共享功能、入口和依赖隔离，原因写入 `planningIssues`。剩余目标必须重新通过统一校验。无法安全分离或整份提案结构无效时停在 E01。
- 4-01 提供正常输入与一处替换，CLI 核对唯一匹配的片段后生成边界例。若替换无效，只重写边界例。4-03 发现正文缺陷时回 4-02。第五阶段需要改目标时，定向修订从 3-02 开始，整稿修订从 1-02 开始。修复后按原验收条件重验。

### 从功能到 Skill 实测

[5-03 的用例与执行提示词](./step5-review-and-admission/03-skill-live-synthetic-task.prompt.md)分开调用。`--paper-cases` 按目标的 `functionIds` 取回原文和功能要求，先定义字段。另一次请求才加入 4-01 的正常与边界输入，计算两行预期。启用修复后由新会话倒序复算。两次独立推导更正初稿后，再正序、逆序复核冻结结果。初次冻结前遇到 `inputIssue`，沿用 3-02 的分工，只返回 4-01 至 4-03 一次。已有用例只读，显式修订须[另存并复核](../termination-analysis/fixed-cases.md#修订已有用例)。随后 DSH 加载实际 Skill，只接收输入和字段要求。CLI 在本地比对预期，预期可信且执行仍有差异时交给 5-04。计划有误才由 DSH 通过 3-02 修订步骤。仅正文有误则保留计划。两者均使用 4-02、4-03 和原输入复核，再用原用例复测。[批处理](../README.md#批量生成审阅与断点恢复)默认对无工具绑定的自动 Skill 执行这条路径。

## 如何读一份模板

1. **结构化输入**说明每个标签的数据来自哪里。文档中的 `${…}` 说明填入的值。CLI 用 TypeScript 取值，经 [section](../../../../cli/commands/create/paper2plugin/prompt-section.ts) 序列化后放入相应标签。Markdown 中的表达式不会被执行或原样发送。
2. **任务、规则和输出**沿用重写版的章节。标有 `<!-- prompt -->` 的正文和带名称的分支由构建脚本提取。生成、校验纠错和修复按实际分支拼接，模型只收到本次适用的规则。
3. **共用段落**在一次请求中只出现一次。2-01 提供输入和第 1–3 节，3-01 接续第 4–5 节并输出四类评估。4-05 的第 2–6 节也用于 5-05。5-01 随草稿交给宿主审阅，不单独请求模型。

## 与存档版的接口差异

- **1-02** 恢复从原文提取和按用户需求提取两套模板。长文另附 `batch`，使用全局引文编号。**3-02** 补充 `coverage` 的功能覆盖和跳过检查。
- **4-01** 分别返回缺少规则、缺少执行入口或一对测试用例。**4-02** 只接受 `allowedToolRefs` 内的绑定编号。**4-03** 仅传测试输入，复核员独立推演，不传预期值。
- **4-05 和 5-05** 按角色和失败阶段选择分支。**5-05** 将独立检查加上行号，在允许申报争议的阶段只读提供。**5-06** 按编号核实同一次调用，接口勘误受允许列表限制。
- **2-01 和 3-01** 仍使用同一份四栏输出。纠错时以当前 `needs.functionIds` 为准，已通过校验的行由 CLI 保存到本次评估结束。
- **5-01** 读取 CLI 的 [四个终点](../04-termination-points.md)和 `checkFailures`，按原因选择下一步。重试上限、组件状态和整稿判定由 CLI 控制。

## 同步与核对

在仓库根目录执行以下命令。存在本地工作流目录时，正常构建也会运行同步。Git 忽略本地 `tests/`，因此发布时需保留同步后的 `prompt-text.ts`。干净检出会在编译前校验这个模块。只改输入字段时还要同步更新对应的 TypeScript 组装代码和测试。

```bash
node cli/scripts/sync-paper-prompts.mjs
node cli/scripts/sync-paper-prompts.mjs --check
node --import tsx --test cli/tests/test-create-contracts.mjs
```

[同步脚本](../../../../cli/scripts/sync-paper-prompts.mjs) · [生成的文本常量](../../../../cli/commands/create/paper2plugin/prompt-text.ts) · [请求组装与校验反馈](../../../../cli/commands/create/paper2plugin/plan.ts)

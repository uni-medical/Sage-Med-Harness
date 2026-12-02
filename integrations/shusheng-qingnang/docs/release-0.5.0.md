# 医学创造 0.5.0-alpha2.1

目标运行时：DSH Harness **0.2.2-alpha.2**。这是通用创造机制的发布候选，未宣称临床有效性或优于其他系统。原青囊插件不需要替换。

## 本轮交付

| 能力 | 实现与边界 |
|---|---|
| DSH-Med CLI | `med_cli({args:[...]})` 调用所选目录的 `dist/dsh-med.js`，不新增 CLI 可执行程序或 Agent 循环。保留旧 `medical_ecosystem` 接口。 |
| 原生工具配置 | `spec.toolConfigs` 按已选插件包名配置；补齐 fs-search、todo 必需布尔配置。配置属于 tools 干预家族，其他家族不得修改。 |
| 组件绑定 | `spec.bindings` 将 Entry 来源关联至已声明的 Agent 插件与可见工具名；运行回执区分仅来源、缺工具、可用未调用、调用完成与调用失败。不能据此证明医学正确性或源码同一性。 |
| 文件传递 | `task.attachments` 通过父 Agent 原生 FS 读取，复制至子任务目录，记录大小、SHA-256 和独立输入快照。每文件 32 MiB、总计 100 MiB、最多 100 个文件。 |
| 连续使用 | `priorRunId` 延续同版本任务上下文并继承输入快照；`sourceRunId` 在指定新版本重跑原始任务与材料，不带入旧答案。两者均启动原生子会话。 |
| 反馈改版 | `stage(sourceRunId)` 保存对应任务回执、反馈与诊断作为修改依据。修改不是提升证明；严格提升仍由可选同批任务比较判定。 |
| 用户控制 | 创建不要求基线；安装后可试用；保存仍由用户点击确认。对话记录沿用 DSH。审批拒绝、安装未生效和结果未知分别保留。 |

## CLI 取舍

此节记录 0.5.0 时期的 CLI，以下旧命令表不能作为当前版本的操作说明。当前版本只使用用户配置的 `ecosystemDir` / `catalogDir`，没有作者电脑目录回退；缺配置时明确提示。当前命令、超时与接收者安装方法见 [安装说明](install.md)。

| 原命令 | 接入方式 |
|---|---|
| `search` / `inspect` / `neighbors` | 直接透传允许的原生 argv，保留分页与结果。search 仍会在 CLI 包旁 `runs/search/queries` 写原生查询记录，返回其位置。 |
| `entryedit add/history/--draft` | 独立库存中的草拟、查看、续办；不伪造未开放的非交互 apply/confirm。外部研究仅在 `research:true` 且原生批准后调用。 |
| `entryedit update/exclude/restore` | 使用独立库存/策略文件，修改不会直接写回原目录源数据。 |
| `metaharness paper2plugin search/list/import` | 复用原有实现。search 联网检索论文元数据；list 本地查看；import 导入当前 Agent 编写的代码/测试和来源材料，得到候选，不安装。 |
| `metaharness paper2plugin build/verify` | 条件接入。需要独立 paper workspace 的原有配置；缺少时先返回 `requires-configuration`，不先弹审批。build 会另调模型；verify 会执行代码，并依赖配置的 schema runtime。批准后才执行，失败保留失败。 |
| `metaharness generate/show/list/edit/assemble/run/feedback/setup` | 不作为创造主链。其声明、版本、生效及 SDK 执行语义不等同于 DSH Preset 与用户确认保存。 |

`paper2plugin verify` 的原 CLI 仍要求完整 settings，即使这里只需要 schema 校验。因此不能把它宣传为当前 Desktop 开箱即用的验证器；也不自动复制用户模型配置。常规路线是：当前创造 Agent 编写 → import 记录来源 → 生成原生 bundle → 通过当前 Harness 的 schema/安装/任务运行验证。

CLI 对变更记录 started/completed/pending/failed/outcome-unknown。超时结果不明时阻止自动重放。CLI 调用成功、论文插件导入、工具调用完成、任务正确与医学验证是不同证据。

## 最小接口示例

以下 ID 为工具返回值占位符，路径应来自用户实际材料，不可猜测。

```json
{"args":["search","literature extraction","--type","skill","--limit","5"]}
```

```json
{"action":"create","mode":"build","spec":{"name":"医学文献助手","instructions":"读取用户提供的资料，逐项注明事实来源与不确定性。","tools":["@deepseek-ai/dsh-tool-fs","@deepseek-ai/dsh-tool-fs-search"],"toolConfigs":{"@deepseek-ai/dsh-tool-fs-search":{"sampleOverCapGlobResults":false}},"entries":[]}}
```

安装返回 applied 并核对有效 preset 后：

```json
{"action":"run_task","experimentId":"<实验ID>","versionId":"v1","requestId":"task-001","task":{"input":"分析这份资料，并指出证据缺口。","attachments":[{"path":"<父会话实际可访问的PDF路径>","name":"materials/paper.pdf"}]}}
```

PDF 字节能传递不代表配置了 PDF 提取器；应根据材料装配并验证适合的读取工具。图像同理，传递回执不代表模型看到了像素。

记录 feedback 后，以完整 spec 调用 `stage`，传 `sourceRunId`；安装 v2 后可重试相同输入：

```json
{"action":"run_task","experimentId":"<实验ID>","versionId":"v2","requestId":"task-001-v2","sourceRunId":"<原任务runId>"}
```

这一次不传 `task` 或 `priorRunId`。重新执行需要新的明确请求，并受同样的付费审批约束；未知结果不能通过新 requestId 静默重试。常规重试不是配对评测。需要比较时另建冻结合同，由父代和候选重新执行同一任务批次。保存使用 `publish` 请求卡片，由用户确认。

## 文件与历史

当前 Profile 的 `qingnang-medical-creator/medical-creator` 下：

```text
creator-state.json                 # 原有实验/收藏/对话索引；新增字段向后兼容
bundles/<experiment>/<version>/    # package.json、cordis.patch.yml、自定义源码
tasks/<runId>/                     # 子任务材料、materials.json、events.jsonl、result.json
task-inputs/<runId>/               # 原始输入快照，用于后续追问/重试
user-inventory/                    # 独立目录草案与编辑策略
ecosystem-state/                   # CLI 回执、输入副本、独立 paper-workspace
```

输入快照是用于可复现的独立副本，不是防恶意代码的进程沙箱；重用前会校验摘要。旧运行记录若没有材料快照，需要显式重新提供材料，不会声称完整继承。原 spec 没有 toolConfigs/bindings 时不新增默认字段，不重写旧 bundle 摘要。

## 验证与发布条件

- 离线回归覆盖原生接口来源、安装状态、保存/会话恢复、权限拒绝、并发、未知结果、同批比较、材料哈希、反馈溯源、CLI 路由和绑定诊断。测试中的模型/Host替身不属于真实模型证据。
- 使用录制且校验 SHA-256 的实际 alpha.2 schema 实现检查所有创造工具输入/输出声明。
- 真实本地 DSH-Med CLI 已完成 search、inspect、neighbors、entryedit history、paper2plugin list/import 等验证；合成论文插件只导入，未作为医学方法验证。
- 安装包需经 `scripts/verify-package.mjs` 校验所有打包文件与源码一致，且不包含运行记录或凭据。
- **本版尚需 Desktop 新 Host generation 的实机验收及真实任务验证。** 构建与测试通过不能替代这一项。用户当前 DSH 有后台备份任务，未以升级为由中断它。
- 任意第三方代码、Shell、外部服务状态不在本版完整冻结范围。费用上限仍需要外部服务配置；未测得费用保持未知。公共医学/科研基准需接入其明确的评分器，不能靠关键词检查宣称医学正确。

重跑：`node --test scripts/test-creator-*.mjs`。本地 CLI 检查：`node scripts/verify-creator-cli.mjs <DSH-Med目录> <独立证据目录>`。打包：`npm pack --ignore-scripts --pack-destination deliveries`，随后对返回的 tgz 执行 `node scripts/verify-package.mjs <tgz>`。

<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 单声明 Meta Harness

本模块把宿主 Agent 的选择落实为可版本管理的声明，再装配真实 DSH Bundle/Profile。完整使用路径见 [Meta Harness 指南](../../../docs/metaharness.zh.md)。

Harness 操作统一放在 `metaharness` 下，列表用 `list`，查看用 `show --id ID`，能力接入用 `edit --add-entry ID`，可与机制补丁一次提交。生态能力检索复用顶层 `search`，Entry、材料和 API 查看仍用顶层 `inspect`。论文生成使用 `create draft --paper FILE`。旧入口 `metaharness edit add` 保留兼容，共用同一草稿与审阅流程。

```mermaid
flowchart LR
  CLI["cli 与常驻 plugin"] --> G["generate 与 guidance"]
  G --> M["manifest 校验"]
  M --> S["store 版本管理"]
  CLI -->|"create draft --paper"| P["CLI 模型分析四维证据并逐维生成"]
  P --> D["冻结草稿与 nextActions"]
  D --> A["DSH 主 Agent 审阅"]
  A -->|"--feedback"| D
  A -->|"--accept"| V["CLI 登记与实际准入"]
  V -->|"Formal"| G
  CLI -->|"show / list / edit"| S
  S --> Q["review 四类机制与验收阈值"]
  Q --> R["runtime 装配与 SDK 执行"]
  S --> L["本地锁核对持有进程与子进程"]
  L --> R
  R --> V2["按阶段核对组件的调用及成功返回"]
  V2 --> F["feedback 汇总参与记录、独立规则和效率"]
  F --> A2["DSH 主 Agent 决定 revise 或 stop"]
  A2 -->|"实际修改并重新评估"| S
  A2 -->|"stop"| END["交付结果与未解决项"]
  F --> E["生态反馈与失败隔离"]
```

`manifest.ts` 校验声明和事前评估，`store.ts` 管理修订并使过期评估失效，`guidance.ts` 提供机制及收尾指引，`runtime.ts` 装配与记录执行，`review.ts` 汇总效率事实并校验决策，`feedback.ts` 保存双向反馈和关联修订。`settings.ts` 只存凭据引用，`cli.ts` 与 `plugin.ts` 共用 CLI 实现。

`run` 要求完整 review，`feedback --decision-file` 明确修订或结束。运行结束后才能提交反馈。只有已完成的运行可记为 pass，输出截断时可在 partial 中保留已完成的部分。`run --after-run` 校验实际变化与最多一轮修订。缺少决策时仅保存待决策反馈，CLI 不自动改 YAML 或增加决策模型。主 Profile 的压缩和收尾配置独立于子 Harness。长工具结果保存为完整文件，并返回摘要和定位路径。

`participation.ts` 从固定修订枚举所有选入的环境与机制组件，按阶段从 DSH 原始调用及返回中核验。未单独声明的组件默认为按需观察。Skill 匹配原生返回内容和实际安装目录，独立工具匹配已注册名称。没有可归属调用的机制、MCP 或 CLI，可用独立规则核对可观察行为。宿主用 `feedback --evaluation-file` 提交绑定运行 ID 的布尔检查表。主要终点及必用组件都满足时才能记录通过。

`field-rules.ts` 供 `run --field-rules` 按需使用。它基于固定哈希的 JSON 源记录、精确作用范围和有限运算检查指定的交付字段。`verify` 复用原生会话的一次输出修订预算。`apply` 应用明确声明的计算值。原始 DSH 事件和运行回执区分草稿、规则命中及交付，关联重跑保留原规则与资料摘要。

装配中断后可重试原 `assemble`。在具备 `flock` 的 Linux 上，CLI 会先确认持锁进程已退出并等待仍在写入的子进程释放锁。旧版锁只有 PID 时需先核对持有者。

机制组件仍为 dsh-plugin，通过 `harness.role/replaces` 声明用途及替换范围。`entry-harness.ts` 共用边界校验，`entry-add-paper.ts` 冻结材料，`generated-plugin-probe.ts` 启动真实 DSH 并执行机制自检。`generate.ts` 按角色放置 Entry，`runtime.ts` 统一安装两类组件并在最后应用任务参数。反馈由宿主选择补充组件或修改组合。

`entry-add-mechanisms.ts` 从 PDF 或其他文本分析四维证据，仅为有依据的维度各生成一个独立 Plugin Entry。每条回执独立绑定材料，草稿预览用维度前缀，`mechanisms` 返回证据、缺口和生成结果。显式 `--role` 与已有模块导入继续走单角色路线。批量输出经 `plugin.ts` 保存完整文件，摘要保留草稿身份、四维状态和审阅动作。

草稿审阅提示同时用于 guidance 与返回结果。`entry-add-draft.ts` 统一派生状态、摘要与 nextActions，`entry-edit-cli.ts` 只解析审阅动作。`--feedback` 复用生成链路创建子草稿，论文改进读取上一轮源码。`completed` 与 `ready` 分开，未知生产状态停止自动续接。

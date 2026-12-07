<!-- LOCKED: false -->
# 论文插件生成与修复

论文插件使用 `sagemed-cli create` 创建和验收。该目录负责 Europe PMC 全文、冻结论文材料、生成提示与失败实现的自动修复。统一 CLI 在 `src/authoring/create-cli.ts`，使用同一草稿、独立准入、Formal 库存和 DSH 安装器。

可按仓库的示例从方法笔记生成插件、完成独立准入，并在装配后的命名 Profile 中执行一个实际任务。 [中文流程](../../README.zh.md#创造新组件) · [English walkthrough](../../README.md#create-new-components)

```bash
sagemed-cli create search "context compression" --limit 5
sagemed-cli create draft "实现证据上下文机制" --paper ./method.md --role contextMemory --new-plugin
sagemed-cli create review --draft DRAFT_ID
sagemed-cli create build --draft DRAFT_ID --accept DIGEST --checks ./independent.mjs --repair
sagemed-cli create install --id FORMAL_ENTRY_ID --profile paper-method
```

自动从检索结果读取开放全文，用 `create draft QUERY --search-papers`。已知文献用 `--pmcid PMC_ID`。独立验收由真实 DSH Profile 执行。已通过的插件进入本地 Formal 库存，可按返回的 Entry ID 接入 MetaHarness。

## 插件入口与修改

- `apply(ctx, config)` 由 DSH 装载插件时调用，负责注册工具或机制。上下文示例在此注册 `medical-evidence` 段落。
- `create repair --id CANDIDATE_ID` 修复准入失败的实现。 `create build --repair` 在采纳时启用同样的流程。默认最多五轮。模型提交实现源码和修复说明，宿主保留原论文、自测和独立验收文件，以新 Entry ID 登记并复查通过的版本。
- `create revise --draft ID --feedback TEXT` 从原草稿生成可重新审阅的子草稿。反馈可以要求修改实现或自测。采纳时使用新草稿 ID 和审阅摘要。

[上下文插件实现](../../examples/metaharness/context/index.mjs) · [真实修复 Demo](../../examples/metaharness/README.md#create-自动修复-demo)

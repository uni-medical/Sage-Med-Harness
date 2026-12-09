<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 论文插件生成与修复

论文插件使用 `sagemed-cli create` 创建和验收。该目录负责 Europe PMC 全文获取、冻结论文材料、生成提示与失败实现的自动修复。统一 CLI 位于 `cli/commands/create/create-cli.ts`，复用同一套草稿、独立准入、Formal 库存和 DSH 安装器。

可按仓库示例从方法笔记生成插件、完成独立准入，并在装配后的命名 Profile 中执行一个实际任务：[中文流程](../../../../README.zh.md#创造新组件) · [English walkthrough](../../../../README.md#create-new-components)

```bash
sagemed-cli search "context compression" --limit 5
sagemed-cli create draft "实现证据上下文机制" --from ./method.md --role contextMemory --new-plugin
sagemed-cli create review --draft DRAFT_ID
sagemed-cli create build --draft DRAFT_ID --accept DIGEST --checks ./independent.mjs --repair
sagemed-cli install FORMAL_ENTRY_ID --profile paper-method
```

自动从检索结果读取开放全文，用 `create draft QUERY --search-papers`。已知文献用 `--from PMC_ID`。两条路径共用同一个多轮验收入口。独立验收由真实 DSH Profile 执行，按 `build` 返回的 Formal Entry ID 接入 Meta Harness。

## 插件入口与修改

- `apply(ctx, config)` 由 DSH 装载插件时调用，负责注册工具或机制。上下文示例在此注册 `medical-evidence` 段落。
- `create review` 的 `accept-with-repair` 动作接受已审阅的独立检查文件路径，调用 `create build --repair --checks FILE`。每个 Plugin 默认最多修复五轮。每轮以新 Entry ID 登记修订的实现，沿用原论文、自测和独立检查，通过时返回最终 Formal ID。
- `create revise --draft ID --feedback TEXT` 从原草稿生成可重新审阅的子草稿。反馈可以要求修改实现或自测。采纳时使用新草稿 ID 和审阅摘要。

[上下文插件实现](../../../../docs/examples/metaharness/context/index.mjs) · [真实修复 Demo](../../../../docs/examples/metaharness/README.zh.md#create-自动修复-demo)

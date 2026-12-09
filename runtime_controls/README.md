<!-- LOCKED: false -->

# 已验证的增量 Entry

本目录保存通过新版三层准入的固定版本，与 `user-inventory/` 和基础 Inventory 同属 `data/`。只有实际安装、独立 DSH 行为检查、完整 DSH 集成任务全部通过的 Entry 才迁入。集成检查使用确定性模型响应，真实模型效果和科学有效性另行评价。

```mermaid
flowchart LR
  C[候选 Entry] --> I[实际安装]
  I --> B[独立宿主行为]
  B --> T[完整 Agent 集成任务]
  T --> F[正式索引、制品与证据]
  F --> U[复制完整目录并安装]
```

| 路径 | 内容 |
|---|---|
| `index.json` | 正式 Entry、冻结材料、版本和准入绑定 |
| `install.json` | Entry ID、固定安装来源、制品和证据的相对路径 |
| `artifacts/` | 可迁移的 Plugin、Skill 或本地 MCP 完整制品 |
| `plugins/` | 机制 Plugin 可审阅的源码版本目录 |
| `checks/` | 独立检查模块、三层报告和安装回执快照，不含原检查环境 |

交付时复制完整目录。接收方设置 `DSH_MED_FORMAL_INVENTORY` 指向副本，然后用现有 `dsh-med install ENTRY_ID --profile PROFILE` 安装。详细步骤见[从零指南 8.5](../../README.metaharness.zh.md#85接收并安装正式集合)。安装不需要重新阅读论文或调用生成模型，首次安装 MCP 仍可能下载固定依赖。使用者自行配置外部服务凭据。

旧准入版本不会仅凭历史 Formal 标签迁入。失败复查将当前条目退回候选集合，历史证据保留。不得手工移动索引行、修改 trust 或覆盖固定制品。

## 论文机制插件源码

Git 仓库提供 [论文插件清单](../paper-plugin-inventory.json) 对应的 432 个正式论文机制 Plugin 的 `index.mjs`、`tests.mjs` 和 `manifest.json`，位于 `plugins/<Entry ID 后缀>/<Entry 版本>/`。清单的 `locator.definition_file` 和 `locator.manifest` 可直接定位源码和文件指纹。每个版本的独立检查模块、三层报告及安装回执快照见清单的 `evidence`。

Git 中的文件用于代码审阅、单元测试和历史 QC 核对。通过 CLI 安装或重跑完整三层准入时，使用上文的完整 Formal 集合，其中还包含冻结的论文材料、安装制品和正式索引。源码版本及历史报告摘要与完整集合一致。

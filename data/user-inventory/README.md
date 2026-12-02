<!-- LOCKED: false -->

# 用户新增 Entry 数据

从 sagemed-cli 0.2.2 起，新增候选、调研草稿和修复工作区默认保存在 `~/.dsh-med/user-inventory/`（可用 `DSH_MED_USER_INVENTORY` 指定），本目录只说明结构，不再写入。`metaharness edit add "需求"` 在确认后登记 Candidate。通过新版三层准入的条目自动迁入同级 `formal-inventory/`，所有 CLI 联合读取两个增量目录与基础集合。

| 文件或目录 | 用途 |
|---|---|
| `index.json` | 新增 Entry 原文、能力、材料、关系声明与内容版本 |
| `plugins/<Entry身份>/<内容版本>/` | 生成 Plugin 的固定源码、测试、文档证据和 `manifest.json`，与索引材料逐字一致 |
| `edits.json` | 原生及新增 Entry 的展示修改、搜索排除和历史 |
| `drafts/<draftId>/` | query 调研、反馈、确认状态与生产回执 |
| `checks/<Entry身份>/<检查编号>/` | 实际安装环境、逐阶段检查报告和真实回执；通过才投影 Formal |

```mermaid
flowchart LR
  A[metaharness edit add] --> C[用户最终确认]
  C --> B[data/user-inventory/index.json]
  C --> P[data/user-inventory/plugins 固定版本源码]
  N[data/entry-index.json 与原生关系] --> V[CLI 联合读取]
  B --> Q[实际安装检查]
  Q -->|三层通过| F[迁入 formal-inventory 并参与 search]
  Q -->|未通过| C2[Candidate 与原因]
  B --> V
  E[edits.json] --> V
```

首次读取没有索引时按空集合处理；新增提交写入索引，编辑策略与草稿按需生成。`DSH_MED_USER_INVENTORY` 可显式覆盖目录，`DSH_MED_ENTRY_POLICY` 可单独指定编辑策略。默认路径相对安装包确定，不随调用者当前目录改变。

生成插件属于 `data/` 数据层，`runs/` 只保存运行过程与历史副本。用 `inspect ID --section configuration` 查看当前 `sourceDirectory`。修复在工作副本进行，经既有 add 登记新版本并重新检查。新版 Formal 的索引、制品及可移植证据迁入同级正式目录，本目录保留历史检查环境。旧准入条目保留原证据，不自动成为新版 Formal。

首次登记的新候选若尚未绑定独立检查，添加回执会保留前置条件失败报告，库存中的 `installationCheck` 可以为空。此时没有启动安装，不为相同 Candidate 状态重复写入完整索引。使用显式 `check --scope entry --id ID --checks FILE` 继续准入，真实检查结果仍写回库存。

`check --diagnostic --checks FILE` 的隔离检查资料保存在 `diagnostics/`。它沿用三层真实检查，只用于审阅检查代码，不修改索引或信任，不参与搜索，不是第三份 Inventory。正式晋级须省略 `--diagnostic` 重验。

Git 和 npm 只包含本说明，运行时生成的索引、策略、草稿及 checks 证据独立保留。复制或升级部署时保留本目录中的实际数据。原生索引和关系保持各自的原文件。七个 DSH 原生机制从固定发布来源投影到基础视图，与本集合统一检索。原生源事实文件不构成第三份组件 Inventory。

详细命令见 [CLI 参考](../../docs/cli-reference.zh.md)。

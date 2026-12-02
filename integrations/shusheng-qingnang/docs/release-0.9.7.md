# 0.9.7-alpha2.1 — 组件生态逐条目卡片

来源：`uni-medical/awesome-dsh-med-plugin` 的 `user-card-taxonomy-20261112` 分支，固定提交 `009f4dcf6fc75049fb170c13d22d1be86366d860`，交付目录 `security/results/v2/static-audit-purity-sandboxed-20261102/user-card-per-entry-evaluation-20261120`。卡片、信任档案和单元数据均核对上游 `SHA256SUMS`，没有执行下载仓库中的代码。

| 项目 | 原版 | 当前版本 |
|---|---|---|
| 生态条目 | 10,425 | 10,432（增加 7 个仅评估条目） |
| 关联用户卡 | 10,421 | 10,430 |
| MCP 画像 | 4,121 条目共用所属组件画像 | 4,130 个工具各自关联画像；其中上游新拆分评估 4,122 个工具，8 个为单工具服务 |
| 未能关联 | 4 | 2（Galaxy CLI、OmicsClaw CLI 的源码根与安装目标根冲突） |
| 医学栏 | 原记录 | 495 张明确展示“医学相关内容未通过证据核对”，保留被剔除项与原因；不表示没有医学用途 |

原版来自 `alignment-audit-v3`，沿用其对 20261112 卡片的身份桥接；上游本次交付说明中的“沿用 11-13”属于上游自身对照，不等于插件此前已使用 11-13。本次为数据与映射更新，不把评分变化解释为组件性能改善。部分工具的 Judge 模型与旧服务级模型不同，分数也不是运行表现。

新增 7 个工具均属于 `paper2agent-scanpy`：`scanpy_quality_control`、`scanpy_normalize_expression`、`scanpy_select_variable_genes`、`scanpy_reduce_dimensions`、`scanpy_cluster_cells`、`scanpy_embed_umap`、`scanpy_rank_marker_genes`。当前 DSH-Med CLI 库存没有这些执行条目，因此它们作为市场侧仅评估记录展示，可搜索和查看卡片，不能加入可运行方案，不填造安装命令、执行能力或星图节点。原生目录、可执行状态与安装策略保持原始含义。

两项 BioThings Entrez 工具通过新增的逐工具记录完成关联：核对 PyPI 安装目标、仓库、完整 revision、确切工具名。其余映射继续使用已有精确身份桥接；工具卡必须同时匹配所属服务与工具名，禁止仅按仓库或相似名称套用。

更新脚本：`scripts/import-market-entry-cards.mjs <上游文件目录> <旧卡片JSON> <报告目录>`。旧文件需保留为独立输入，脚本输出比较报告与确定的映射摘要。来源 revision、文件哈希、Judge 模型、卡片审核模型和原始页脚随卡片保留。现有“目录声明的输入输出”、五轴展示和资料选择流程保持原布局。0.9.6 的单行保存操作简化包含在此包中。

验证覆盖：全量身份关联、跨工具/跨版本误配拒绝、评分缺失不补零、495 张医学证据状态、7 个仅评估条目的方案禁用、原生目录路由拒绝非库存 ID、文本转义、实际 Edge 无头浏览器的桌面与窄屏布局。浏览器对接实际本地源码资源与服务处理器，未连接模型、外部业务 API 或运行医学任务；安装与实际 Desktop 生效单独记录。

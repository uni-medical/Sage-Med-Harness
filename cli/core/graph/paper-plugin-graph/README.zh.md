<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 论文机制插件建图

从 Formal 集合选取已准入的论文机制版本，核对 Git 固定提交中的实现，再复用基础图谱的标准化、依赖分析和双组件比较。历史组件沿用其固定版本原始材料。

```mermaid
flowchart LR
    A["Formal 条目与固定源码"] --> B["证据适配"]
    B --> C["LLM 能力标准化"]
    C --> D["原文抽取、候选匹配与复核"]
    C --> E["本体召回与双端比较"]
    F["基础组件原始材料"] --> E
    D --> G["关系与证据重放"]
    E --> G
    G --> H["增量发布与关系查询"]
```

- `model-sources.ts` 把 Formal 内容版本、准入证据与 Git 提交对齐成通用来源记录。
- `model-publication.ts` 核验已发布的模型增量，查询时按当前 Formal 版本和准入证据过滤。
- `registry.ts` 与 `publication.ts` 读取并核验已发布的清单声明关系。

建图与发布属于维护流程，不随本仓库分发；这里只包含读取、核验与查询所需的模块和已发布数据（`graph/relations/paper-plugin-*.json`）。

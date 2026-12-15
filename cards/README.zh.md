<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# `cards/` — 面向用户与工作台的卡片和市场快照资产

本目录统一存放面向终端用户和「书生·青囊（`integrations/shusheng-qingnang/`）」工作台的展示卡片、质量评分与市场快照数据。

## 文件说明

| 文件 / 目录 | 内容 |
| :--- | :--- |
| `user-cards.zh.json` | 组件中文用户卡片 |
| `user-cards.en.json.gz` | 组件英文用户卡片（gzip 压缩） |
| `quality.json` | 静态安全审计、六维评估与安装观察汇总 |
| `display-metadata.json` | 标准化展示领域、标签与界面呈现字段 |
| `reference.json.gz` | 公开市场参考快照（含 provenance 与评估绑定） |
| `market-snapshots/` | 工作台市场视图快照与绑定文件：`catalog.json`、`market-metadata.json`、`market-v6-capabilities.json`、`market-card-bindings.json`、`market-install-bindings.json`、`market-duplicate-bindings.json`、`meta.json` |

`market-duplicate-bindings.json` — 第 3 版记录同仓库去重数量和跨仓库镜像来源。来源按现用卡片 ID 关联，通过快照摘要校验。归档来源仅供展示，不保留可查询的旧 ID。

市场列表保留每个已发布的 Skill 版本。同仓库、同名但调用声明或配套文件不同的版本可分别检索，必要时使用来源路径区分。

## 打包边界

- **不包含在 `sagemed-cli` npm 包中**：纯 CLI 使用不依赖展示卡片，可显著减小 npm 包体积。
- **随工作台独立包打包**：`release:standalone` 脚本会将本目录文件及 `graph/atlas/atlas.json` 按需压缩并装配至独立包的 `data/` 目录；开发态工作台直接从本目录回退读取。

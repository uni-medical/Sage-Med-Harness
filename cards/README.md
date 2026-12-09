# `cards/` — 面向用户与工作台的卡片和市场快照资产

本目录统一存放面向终端用户和「书生·青囊（`integrations/shusheng-qingnang/`）」工作台的展示卡片、质量评分与市场快照数据。

## 文件说明

| 文件 / 目录 | 内容 |
|---|---|
| `user-cards.zh.json` | 10,438 条组件中文用户卡片 |
| `user-cards.en.json.gz` | 组件英文用户卡片（gzip 压缩） |
| `quality.json` | 静态安全审计、六维评估与安装观察汇总 |
| `display-metadata.json` | 标准化展示领域、标签与界面呈现字段 |
| `reference.json.gz` | 公开市场参考快照（含 provenance 与评估绑定） |
| `market-snapshots/` | 工作台市场视图快照与绑定文件：`catalog.json`、`market-metadata.json`、`market-v6-capabilities.json`、`market-card-bindings.json`、`market-install-bindings.json`、`meta.json` |

## 打包边界

- **不包含在 `sagemed-cli` npm 包中**：纯 CLI 使用不依赖展示卡片，可显著减小 npm 包体积。
- **随工作台独立包打包**：`release:standalone` 脚本会将本目录文件及 `graph/atlas/atlas.json` 按需压缩并装配至独立包的 `data/` 目录；开发态工作台直接从本目录回退读取。

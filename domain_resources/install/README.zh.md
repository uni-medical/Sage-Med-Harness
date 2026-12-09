<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# `domain_resources/install/` — 组件安装配置目录

本目录保存静态目录中所有可安装组件的结构化安装规格、锁定依赖与兼容补丁。CLI 运行期安装流水线（`sagemed-cli install`）直接读取本目录内容，不执行外部动态解析脚本。

## 目录结构

| 子目录 | 作用 | 是否随 `sagemed-cli` npm 包分发 |
| :--- | :--- | :--- |
| `specs/` | 6,453 份组件 YAML 安装规格（`skill` / `mcp` / `cli` / `dsh-plugin`），构建期编译为 `dist/indexes/catalog-index.json` | 随 npm 包发布；工作台独立包改用编译后的 `dist/indexes/catalog-index.json.gz` |
| `pinned_deps/` | 经审核的 npm/R 依赖锁文件（如 `npm/*.package-lock.json` 与 `tooluniverse-r-*.lock.json`），保障离线/可复现安装 | 是 |
| `patches/` | 经审核的运行时安装路由与兼容补丁：Python 覆盖脚本（`python-overlays/`）、离线归档 Skill（`skill-archives/` + `skill-archives.json`）、Skill 清单修复（`skill-manifest-repairs.json`）、路由决策（`reviewed-install-routes.json`, `mcp-install-decisions.json`）及冻结工具清单（`everycure-biolink-model.json`, `tooluniverse-*.json`） | 是 |

## 变更原则

- 所有上游来源必须固定到完整不可变 revision（40 位 Git commit SHA 或锁定包版本 + SHA-256）。
- `specs/` 仅描述结构化分发字段，不得包含任意 shell 命令；新增/修改后需执行 `pnpm run build` 重新生成 `dist/indexes/catalog-index.json` 并运行 `sagemed-cli-dev catalog validate`。
- 补丁与锁文件均受 `cli/core/installer/` 路径边界与校验和守卫约束，禁止符号链接或路径穿越。

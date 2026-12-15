<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# `cli/` — 命令行工具、核心引擎与测试

本目录包含 `sagemed-cli`（面向终端用户的 7 类公开命令）与 `sagemed-cli-dev`（面向维护者的目录校验、安装修复与开发命令）的全部 TypeScript 源码、构建/发版脚本以及测试套件。

## 分层架构

| 目录 | 职责 | 依赖方向 |
| :--- | :--- | :--- |
| `bin/` | 双入口路由：`sagemed-cli.ts`（7 类公开命令）与 `sagemed-cli-dev.ts`（维护命令） | 仅调用 `commands/` 与 `dev-commands/` |
| `commands/` | 7 类用户公开命令：`search/`、`inspect/`、`neighbors/`、`install/`（统一承接安装、三阶段 `verify` 与用户侧双层回执 `repair`）、`metaharness/`、`create/`、`evaluate/` | 单向调用 `core/` |
| `dev-commands/` | 官方仓库维护者命令：`catalog/`、`repair/`（`sync-official` 回写官方策略 + 向下兼容转发）、`check-entry/`（向下兼容转发）、`forge/`、`runtime-tools/` | 单向调用 `core/`（含兼容转发薄壳） |
| `core/` | 4 层共享核心引擎：<br>• `shared/` — 通用工具、进程、HTTP、文件锁与路径中心（`paths.ts`、`fs-lock.ts`）<br>• `catalog/` — 静态目录、Entry 索引、QA 门禁、用户安装覆写（`user-install-overrides.ts`）与用户/正式库存<br>• `graph/` — 能力注册表、关系图、组合与目录工具<br>• `installer/` — 安装引擎（`engine/`，含 `install-execution.ts` 统一三阶段 `Install & Verify` 流水线）、运行时构建（`runtime/`）、源适配补丁（`adapters/`） | 只依赖同层或更底层 `core/`，禁止反向依赖命令层 |
| `scripts/` | 6 个构建与发版脚本（`build.mjs`、`build-generated-indexes.mjs`、`pack-standalone-plugin.mjs`、`prepare-ecosystem-release.mjs`、`release-staging.mjs`、`verify-ecosystem-release.mjs`） | 消费 `dist/` 与静态资产目录 |
| `tests/` | 确定性单元/集成测试集（`test-*.mjs`）与 2 个端到端烟雾脚本 | 消费 `dist/` 与 `cli/` |

所有静态资产路径统一经由 `cli/core/shared/paths.ts`（`PACKAGE_ROOT` / `REPO_PATHS` / `repoPath()`）解析，构建产物输出至仓库根 `dist/`（派生索引输出至 `dist/indexes/`）。

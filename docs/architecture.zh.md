# 架构说明

SageMed Harness 由三部分组成：静态受信的组件目录（`data/` 与 `schemas/`）、本地 CLI `sagemed-cli`（`src/` 编译到 `dist/`），以及 DSH 插件工作台「书生·青囊」（`integrations/shusheng-qingnang/`）。项目不托管医学工具、不运行 Registry 服务器，也不存储凭据或患者数据。产品范围与取舍见 [产品原则](product-principles.zh.md)。

## 系统组成

```mermaid
flowchart LR
  D[data/ 静态目录<br/>Entry、安装目标、关系图、标准化数据] --> C[sagemed-cli]
  S[schemas/ 数据格式] -.校验.-> D
  C -->|search / inspect / neighbors| U[用户或 Agent]
  C -->|install / uninstall| P[DSH Profile<br/>Plugin、Skill、MCP、隔离 CLI]
  C -->|metaharness| H[Harness 声明 → 装配 → 运行 → 反馈]
  C -->|create draft 需求| E[Entry 服务<br/>services/entry-production]
  W[工作台插件] -->|med_cli / 直接读取 dist 模块| C
  K[质检引擎包<br/>integrations/qc-kit] -->|evaluate| C
```

| 产物 | 位置 | 作用 |
| :--- | :--- | :--- |
| Entry 目录 | `data/entries/`、`data/entry-index.json` | 以最小可用单元（Skill、MCP 工具、CLI、DSH Plugin）承载搜索与统计 |
| 安装目标目录 | `data/plugins/*.yml`、`data/locks/`、`data/sources/` | 描述组件如何获取、固定与安装；一个目标可服务多个 Entry |
| 能力与关系图 | `data/capabilities/` | 能力标准化、依赖、互补、替代关系及其证据 |
| 标准化与本体 | `data/standardization/`、`data/taxonomy/` | 双语展示字段与领域分类 |
| 用户增量 | `~/.dsh-med/user-inventory/`、`~/.dsh-med/formal-inventory/`（可用环境变量改位置） | 用户新增 Entry；通过三层准入的条目进入 Formal 集合。包内 `data/formal-inventory/` 存放随包发布的论文插件 |
| 派生索引 | `data/catalog-index.json`、`data/search-index.json` | 由 `pnpm run build` 从上述数据确定性生成，不提交到 Git |

## 源码结构

`src/` 按职责分目录，详见 [src/README.md](../src/README.md)。两个入口位于根部：`dsh-med.ts`（`sagemed-cli` 与 `dsh-med`）和 `cli.ts`（`biomed-forge`）。命令经 `cli/cli-routing.ts` 解析后懒加载对应领域模块：

| 命令 | 主要模块 |
| :--- | :--- |
| `search` | `search/` |
| `inspect`、`neighbors`、`read` | `cli/organized-directory-cli.ts`、`directory/`、`relations/` |
| `query`、`discover` | `directory/` |
| `install`、`uninstall` | `install/`、`runtime/`、`adapters/` |
| `create`、`metaharness edit` | `authoring/`、`inventory/`、`entry/` |
| `metaharness` | `metaharness/` |
| `evaluate` | `cli/evaluate-cli.ts`，调用固定版本的质检引擎 |
| `check`、`run`、`workflow` | `workflow/`、`authoring/entry-check-cli.ts`、`cli/installed-tool-cli.ts` |
| `forge`（`biomed-forge`） | `forge/`、`ecosystem/` |

模块通过相对路径互相引用；打包数据一律从包根目录（`data/`、`schemas/`）解析，因此 `dist/` 与 `data/` 必须位于同一个包内。

## 主要流程

**发现与理解。** `search` 在 Formal Entry 上做多通道检索，包括任务相关度、能力词法、名称标签、本体分面与关系邻居。每次查询保存可复核的查询记录。`inspect` 展示接口、配置、来源与质量信息。`neighbors` 读取已发布的关系图，区分依赖、上下游、替代与互补。

**安装。** `install` 先按组件类型生成不可变安装计划，再执行实际安装并写入回执。安装报告分别记录 `installation`、`activation`、`startup` 与 `business` 四个阶段；未执行的阶段报告为未验证。`uninstall` 只依据回执推导要移除的内容，不重新解析远端来源。

**创造组件。** `create` 统一承接需求调研、本地文档与 Europe PMC 开放全文，共用草稿、审阅、登记与准入。用需求生成组件时调用 Entry 服务：用 `pnpm run entry:serve` 启动，用 `metaharness edit api configure entry-service` 配置地址。从论文生成时使用 `metaharness setup` 配置的模型。新 Entry 先作为 Candidate 登记。只有实际安装、独立宿主行为检查与完整 Agent 集成检查全部通过后，Entry 才晋级为 Formal。

**Meta Harness。** `metaharness` 以单个声明描述任务所需的环境与机制组件。装配时安装全部选项，并生成 Bundle 与命名 Profile。运行记录真实事件并独立评分。反馈可修订声明或排除失败版本。声明、配置与证据按摘要固定。

**质量评估。** `evaluate` 调用固定版本的质检引擎包，版本与哈希见 `data/evaluation-kit.json`。评估覆盖风险披露、文档完整度、接口一致性、可维护性、成本意识与医学相关性六个维度，输出带理由和证据的质量卡。引擎包的构建配方位于 `integrations/qc-kit/`。

## 信任与验证边界

- 每个来源固定到完整的不可变 revision；分支与 tag 不作为目录身份。
- 来源审阅、安装验证、运行时验证与科学有效性是相互独立的状态，只记录实际完成的那一项。
- 目录条目不包含任意 shell 命令，安装命令由结构化字段生成。
- 数据文件之间通过 SHA-256 与规范化快照摘要互相绑定；读取时重新核对，摘要漂移即拒绝。
- 配置证明只说明 Profile 中出现了所需组件，不构成安全隔离，也不宣称临床有效性。

## 工作台集成

工作台插件通过 `med_cli` 调用 CLI，并直接读取少量编译模块，包括目录读取、检索、规划与 Entry 草稿。插件在 `lib/cli-dist.js` 中维护这些模块的路径：优先使用按领域分层的布局，同时兼容旧版平铺布局的外部 catalog。standalone 发行包（`npm run release:standalone`）把 CLI、目录数据与插件打包为单个 `.tgz`，安装后无需额外配置即可搜索。

## 构建与发布

| 命令 | 作用 |
| :--- | :--- |
| `pnpm run build` | 编译 `src/` 并生成 `data/catalog-index.json`、`data/search-index.json` |
| `pnpm run typecheck` | 严格类型检查 |
| `npm run release:standalone -- --out DIR` | 构建工作台 standalone 包 |
| `node scripts/smoke-standalone-package.mjs DIR` | 在无宿主、无配置的环境中解包并执行 CLI |
| `pnpm run release:prepare` | 生成离线生态发行目录 |
| `pnpm run entry:serve` | 启动本地 Entry 服务 |

CI（`.github/workflows/ci.yml`）在 Linux、Windows、macOS 上依次执行类型检查、构建、目录校验、standalone 打包与冒烟测试。

# 架构说明与产品原则

SageMed Harness（中文品牌：**书生·青囊**，公开命令：`sagemed-cli`，维护命令：`sagemed-cli-dev`）采用 7 个顶层目录的静态受信目录架构，不托管医学工具、不运行 Registry 服务器，也不存储凭据或患者数据。

## 产品目标与取舍原则

- **完整使用路径优先**：围绕「从一个医学研究任务出发 → 发现与组合能力 → 安装并执行任务 → 缺能力时创造可执行组件 → 依反馈改进并复用」的主路径设计；目录维护、组件质控、批量评估和发布工具面向维护者按需提供（`sagemed-cli-dev`），不成为普通用户的启动前提。
- **优先复用原生机制与成熟工具**：优先复用 DSH 原生会话、循环、工具、权限和 bundle/profile 机制，保持单一 TypeScript 包和单一 CLI 后端，避免重复包装或无后端开关。
- **事实、策略与验证边界分离**：来源、依赖、权限、安装状态、运行验证与科学有效性分别记录。源码或校验通过不等于安装、医学效果或临床可用；未验证的运行环境保持显式边界。
- **可复现与受控迭代**：所有外部来源固定至完整不可变 revision；RSI 仅在明确任务与评价规则下接受有效正向改动，入库由用户显式确认。

## 系统组成（7 顶层目录架构）

```mermaid
flowchart LR
  DR["domain_resources/<br/>Entry 索引、语义、安装规格与策略"] --> CLI["cli/<br/>sagemed-cli / sagemed-cli-dev"]
  RC["runtime_controls/<br/>论文机制插件与原生运行时事实"] --> CLI
  G["graph/<br/>能力注册表、关系图、组合与星图"] --> CLI
  S["docs/schemas/<br/>数据契约 Schema"] -.校验.-> DR
  CLI -->|search / inspect / neighbors| U["用户或 Agent"]
  CLI -->|install / uninstall| P["DSH Profile<br/>Plugin、Skill、MCP、隔离 CLI"]
  CLI -->|metaharness| H["Harness 声明 → 装配 → 运行 → 反馈"]
  CLI -->|create| C["本地模型 / 文献检索 → 草稿与准入"]
  CLI -->|evaluate| K["integrations/qc-kit/"]
  CARDS["cards/<br/>展示卡片与市场快照"] --> W["integrations/shusheng-qingnang/"]
  W -->|med_cli / dist 模块| CLI
```

| 顶层目录 | 内容与职责 | 打包边界 |
| :--- | :--- | :--- |
| `domain_resources/` | `entry-index.json`（9,916 条 Entry）、`semantics/`（`entries.jsonl`, `manifest.json`, `taxonomy-v1.json`）、`install/`（`specs/` 6,453 份 YAML、`pinned_deps/`、`patches/`、`README.md`）、`policies/`（`entry-qa-policy.json` 及 `dev/{overrides.json,evidence/}`） | 随 `sagemed-cli` npm 包分发（独立包省去 `specs/` 改用 `dist/indexes/catalog-index.json.gz`） |
| `runtime_controls/` | `inventory.json`（432 条论文机制清单）、`native-runtime.json`、`plugins/`、`checks/`、`README.md` | `inventory.json` 与 `native-runtime.json` 随 npm 包分发；`plugins/` 与 `checks/` 由发版脚本按 Git blob 校验装入独立包 |
| `graph/` | `capabilities/`（能力索引、接口、检索质量先验）、`relations/`（组件关系与论文插件关系）、`compositions/`、`atlas/`（工作台能力星图） | `capabilities/`、`relations/`、`compositions/` 随 npm 包分发；`atlas/` 仅随工作台独立包分发 |
| `cards/` | 面向用户与工作台的卡片、质量评估汇总、展示元数据与 `market-snapshots/` | 仅随工作台独立包分发，不打入 `sagemed-cli` npm 包 |
| `cli/` | `bin/`（`sagemed-cli.ts` / `sagemed-cli-dev.ts`）、`commands/`（7 类公开命令）、`dev-commands/`（维护命令）、`core/`（4 层核心引擎）、`scripts/`（6 个构建发版脚本）、`tests/`（29 个测试 + 2 个烟雾脚本） | 经 `tsc` 编译至 `dist/`，派生索引输出至 `dist/indexes/{catalog-index,search-index}.json` |
| `integrations/` | `shusheng-qingnang/`（书生·青囊 DSH 插件工作台）、`qc-kit/`（可选评估引擎清单 `release.json`） | `qc-kit/release.json` 随 npm 包分发；工作台独立发包 |
| `docs/` | 关键操作与规范文档（`install`、`cli`、`metaharness`、`evaluate`、`architecture.zh`、`licenses`、`CONTRIBUTING`）及 `schemas/`、`assets/`、`examples/` | `docs/*.md`、`docs/schemas/`、`docs/assets/` 及运行示例随 npm 包分发 |

用户增量库存与本地安装覆写默认保存在 `~/.dsh-med/user-inventory/`（含 `install-overrides.json`，可通过 `DSH_MED_USER_INSTALL_OVERRIDES` 单独覆盖）与 `~/.dsh-med/formal-inventory/`（可通过 `DSH_MED_USER_INVENTORY` / `DSH_MED_FORMAL_INVENTORY` 覆盖），独立于官方维护文件（`domain_resources/entry-index.json` 与 `domain_resources/policies/entry-qa-policy.json`）。

## CLI 分层结构

详见 [cli/README.md](../cli/README.md)。双入口位于 `cli/bin/`：

- **`sagemed-cli`**（`cli/bin/sagemed-cli.ts`）：仅暴露 7 类用户公开命令，按命令分目录位于 `cli/commands/`：
  1. `search`（`cli/commands/search/`）— 多通道发现与全量导出
  2. `inspect`（`cli/commands/inspect/`）— 查看详情、接口、配置、证据与 API 状态
  3. `neighbors`（`cli/commands/neighbors/`）— 探索依赖、上下游、替代、互补与关系
  4. `install` / `uninstall`（`cli/commands/install/`）— 统一安装、三阶段验证（`install verify` / `--checks`）、用户侧双层回执循环修复（`install repair` / `--repair`）、查看回执与卸载
  5. `metaharness`（`cli/commands/metaharness/`）— 任务声明、装配、运行、反馈与 `metaharness check`
  6. `create`（`cli/commands/create/`）— 需求/论文/仓库草稿创建、审阅与准入（含 `paper2plugin/`）
  7. `evaluate`（`cli/commands/evaluate/`）— 调用 `integrations/qc-kit/release.json` 固定的六维质量评估引擎
- **`sagemed-cli-dev`**（`cli/bin/sagemed-cli-dev.ts`）：官方仓库维护与开发入口，位于 `cli/dev-commands/`：
  - `catalog`（`validate` / `rebind` / `recover` / `promote`）、`repair sync-official`（回写官方 `entry-qa-policy.json`，并保留 `repair` / `check-entry` 向下兼容转发）、`forge`、`run-tool`、`run-api`
- **4 层共享核心**（`cli/core/`）：`shared/`（含统一路径中心 `paths.ts` 与文件锁 `fs-lock.ts`）、`catalog/`、`graph/`、`installer/{engine,runtime,adapters}/`。所有静态资产路径统一经 `cli/core/shared/paths.ts` 从 `PACKAGE_ROOT` 解析。

## 主要流程

- **发现与理解**：`search` 在 Formal Entry 上做多通道检索（任务相关度、能力词法、名称标签、本体分面与关系邻居），并绑定 `entry-index.json`、`entries.jsonl` 与 `graph/capabilities/index.json` 的摘要。`inspect` 展示接口、配置、来源材料与证据。`neighbors` 读取 `graph/relations/` 与能力图，区分依赖、上下游、替代与互补。
- **安装、准入与循环修复（统一 `sagemed-cli install` 命令面 + 三阶段 `Install & Verify` 引擎）**：用户侧命令面统一收敛至 `sagemed-cli install`（含直接安装、`--checks FILE` Stage 3 契约校验、`install verify` 通吃官方目录 Entry 与 `user/added/*` 的三阶段验证，以及 `install repair` / `--repair` 本地双层回执循环修复），并与 `create build`（`user-entry-install-check.ts`）统一调用 `cli/core/installer/engine/install-execution.ts` 的 `runStagedInstallAndVerify`（Stage 1 制品固定、凭据解耦与隔离沙箱 → Stage 2 激活/启动探测、MCP 工具暴露核验与磁盘 schema-v2 回执 SHA-256 绑定 → Stage 3 可选 `contractCheck` 独立宿主行为与 Agent 集成回合，始终保持 `stages.business` 为 `unverified`）。日常 `install` 默认走健康系统层优先、用户本地覆写（`install-overrides.json`）回退，对瞬时网络抖动免误降级，对确定性失败在用户文件中自动降级为 `candidate` 并支持免 `--allow-unreviewed` 重试自愈或经 `sagemed-cli install repair run <ENTRY_ID>` 修复回填（官方文件保持只读，仅维护者可经 `sagemed-cli-dev repair sync-official <ENTRY_ID> --apply` 回写官方策略）。`uninstall` 仅依据回执移除受管资产。具体组件的固定版本与运行时适配细节见 [组件安装适配说明](../domain_resources/install/NOTES.zh.md)。
- **创造组件**：`create` 统一承接需求调研、本地文档、开放全文与 GitHub 仓库（参考权威流程规范 [tests/paper2component/logic/README.md](../tests/paper2component/logic/README.md)），先登记为 Candidate；经统一 `Install & Verify` 流水线（`cli` 通过 Stage 1–2，`skill` / 本地 `mcp` / `dsh-plugin` 通过 Stage 1–3）验收通过后晋级 Formal。
- **Python 仓库接入**　先查固定提交已声明的命令。使用源码入口时，[只读扫描器](../cli/commands/create/paper2plugin/python-project.ts)沿静态导入收集同一提交的模块，按入口记录路径、逐文件摘要和源码缺口。[Python 适配器](../cli/commands/create/generated-python-install.ts)负责核对源码、准备命令和启动探测。`create build`、`install verify` 和 `install repair` 共用前述安装验收引擎。扫描不执行上游代码，审阅后的启动验收会执行代码。
- **图谱交接**　`create build` 和 `create review --graph` 输出[图谱快照](schemas/paper-graph.schema.json)，保留接口、能力、关系、单项安装回执与本轮联合验收结果。输出和批处理读取时[校验结构与摘要](../cli/core/graph/paper-graph-schema.ts)。快照交由维护者复核，正式目录、QA 策略与图谱的发布另行进行。
- **Meta Harness**：`metaharness` 以单份声明描述环境与机制组件，支持 `generate` / `assemble` / `run` / `check` / `edit`；`metaharness check` 在临时 Profile 中做试跑校验，每条试跑链最多五轮。
- **质量评估**：`evaluate` 校验 `integrations/qc-kit/release.json` 固定的评估引擎摘要，围绕六维生成带理由和证据的质量卡。

## 信任与验证边界

- 所有上游来源固定至完整不可变 revision；分支与 tag 不作为目录身份。
- `sagemed-cli-dev catalog validate` 同时校验 `domain_resources/install/specs/`、编译索引、`domain_resources/entry-index.json` 及 `domain_resources/policies/entry-qa-policy.json`（确认全部 Formal Entry 均具备当前有效的 `eligible: true` QA 记录）。
- 目录与 QA 按固定来源和组件身份一一对应。去重时在固定版本下比较完整 Skill 目录和解析后的调用声明。正文、配套文件、可执行位、工具权限、输入输出或调用限制有差异的版本应保留独立 ID 及各自的 QA。市场按目录中保留的 ID 展示版本，不能仅凭同仓库和同名目录合并。
- [支持策略](./schemas/entry-support.schema.json)校验 `domain_resources/policies/dev/overrides.json` 的 `support` 对象。目录与语义行的配置和安装观察统一引用 `domain_resources/policies/dev/evidence/` 下的 `configuration/` 和 `installations/`。安装回执位于 `installations/evidence/`。更换引用时同步校验记录摘要、目录、语义清单和图谱绑定，保留原始观测事实。核对命令见[证据路径测试](../cli/tests/test-entry-support.mjs)。
- 来源审阅、安装验证、运行时验证与科学有效性相互独立，只记录实际完成的状态。
- 目录条目不包含任意 shell 命令；所有路径解析拒绝符号链接与根目录逃逸；关键数据与证据文件通过 SHA-256 与规范化快照摘要绑定。
- 配置证明只确认 Profile 中出现了所需组件，不构成安全隔离，也不宣称临床有效性。

## 工作台集成

「书生·青囊」（`integrations/shusheng-qingnang/`）通过 `med_cli` 调用 `dist/bin/sagemed-cli.js`，并经 `lib/cli-dist.js` 加载少量编译模块。开发态下 `lib/data-file.js` 自动从仓库根 `cards/` 与 `graph/atlas/` 回退读取共享展示资产；独立发包（`npm run release:standalone`）则将 CLI、运行期数据、卡片与星图压缩并打包为单个 `.tgz`。

## 构建与发布

| 命令 | 作用 |
| :--- | :--- |
| `pnpm run typecheck` | TypeScript 严格类型检查（`cli/**/*.ts`） |
| `pnpm run build` | 编译 `cli/` 至 `dist/` 并生成 `dist/indexes/{catalog-index,search-index}.json` |
| `node dist/bin/sagemed-cli-dev.js catalog validate` | 校验静态目录、安装目标与 Entry QA 门禁 |
| `node --import tsx --test --test-timeout=180000 cli/tests/test-*.mjs` | 运行全部确定性单元与集成测试集 |
| `npm run release:standalone -- --out DIR` | 构建工作台 standalone 独立包和同名 `.tgz.sha256` 校验文件 |
| `node cli/tests/smoke-standalone-package.mjs DIR --require-checksum` | 核对文件名和 SHA-256 后，在无宿主、无配置环境中解包并冒烟验证 CLI 与工作台 |
| `pnpm run release:prepare -- --out DIR` | 生成离线生态发行目录 |

CI（`.github/workflows/ci.yml`）在 Linux、Windows、macOS 上依次执行类型检查、构建、目录校验、确定性测试集、standalone 打包与冒烟验证。

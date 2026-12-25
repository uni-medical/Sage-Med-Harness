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
- **并发复验**　`install verify` 为相互独立的本地组件复用同一安装器。启动前核对所有请求的版本，按条目隔离运行目录和证据。每次保存仍在原文件锁内重读库存并核对版本。默认串行，显式 `--jobs` 上限 100，遇到系统资源压力时收缩。批量验收的队列与具名模型配额分开，草稿构建仍按必需依赖排序。
- **创造组件**：`create` 统一承接需求调研、本地文档、开放全文与 GitHub 仓库（参考权威流程规范 [tests/paper2component/logic/README.md](../tests/paper2component/logic/README.md)），先登记为 Candidate；经统一 `Install & Verify` 流水线（`cli` 通过 Stage 1–2，`skill` / 本地 `mcp` / `dsh-plugin` 通过 Stage 1–3）验收通过后晋级 Formal。
- **Python 仓库接入**　先查固定提交已声明的命令。使用源码入口时，先[分批建立静态索引](../cli/commands/create/paper2plugin/python-discovery.ts)，再按任务选择函数、方法或脚本。[只读扫描器](../cli/commands/create/paper2plugin/python-project.ts)沿静态导入收集同一提交的模块，按入口记录路径、逐文件摘要和源码缺口。对模块顶层和辅助函数内的 `spec_from_file_location`，只跟踪能从 `Path(__file__)` 和无歧义别名静态还原的仓内 `.py` 文件。对模块顶层的 `importlib.import_module`，仅识别导入来源明确、模块名为字面量或唯一常量的绝对导入。已知包缺少子模块时报告源码缺口。扫描不运行加载器。显式修订单个入口时，若上次实装发现未在初始清单中列出的缺失模块或启动缺文件，可重新只读核对原提交。只有同一入口、原冻结文件与声明完整保留、补扫无缺口且有变化时，才由 DSH 判断是否使用新材料。配置文件不走源码补扫。[Python 适配器](../cli/commands/create/generated-python-install.ts)负责核对源码、准备命令和启动探测。已绑定的 [JSON 用例](../cli/commands/create/python-checks.ts)进入同一安装管线的第三阶段。各入口独立按层扫描导入关系，最多 16 轮，每个入口最多收录 512 个文件，合计 2 MiB，分批静态解析，每批最多 64 个，同一固定文件共享读取。根据包初始化文件、明确的父目录导入和静态可核对的仓内路径确定导入根。入口本身是包时，保留其初始化文件。同一提交有构建清单、无同名本地模块且绝对导入唯一指向同级 `src/` 时，额外登记该源码根。遇到歧义保留缺口。安装时可指定一份 wheel 锁，或在修复时从已审阅的整组依赖中选择。仅在显式开启时按固定文件名和摘要从 PyPI 下载缺失的 wheel。安装阶段使用独立虚拟环境，按明确的 CPython ABI 标签复用安装器选择本地解释器。原始声明、[导入报错后的选锁记录](../tests/paper2component/logic/03-schema-prompts.md)和成功安装时的实际版本分开保存。`create build`、`install verify` 和 `install repair` 共用前述安装验收引擎。扫描不执行上游代码，审阅后的启动验收会执行代码。
- **随源码交付的标签表**　[Python 静态扫描](../cli/commands/create/paper2plugin/python-project.ts)只在已选入口的代码范围内识别常量读取的小型公开标签字典，沿用完整仓库树、固定提交、文件上限和 `pythonProject.files` 摘要。读到的 JSON 只作数据文件。安装器从源码重新提取引用，并由原启动器核对摘要。补入标签表会改变制品身份，需要重新审阅。外部依赖的本机缓存继续用探测授权管理。
- **版本文件和导入范围**　只收录模块顶层给 `__version__` 或 `VERSION` 赋值时明确从 `__file__` 相对路径读取的公开版本文件。名称限 `version` 或 `VERSION`，可带 `.txt`，内容限 96 字节以内的单个版本号。原提交完整树必须记录普通文件，沿用标签表的数量、路径与摘要检查。启动和安装复核原清单。静态分析按入口遍历无条件导入边，保留所有条件依赖和声明。一条无条件路径即可将依赖列为直接依赖，循环引用不会重复计算。实测缺包仍按安装报告处理。
- **显式补扫**　`create revise --refresh-source` 复用现有分工、来源校验和子稿写入器。只处理有源码诊断的自动规划 Python 命令。必须保留原文件及其哈希、入口签名和已固定的依赖声明，允许仅更正依赖范围。共享模块的命令同时更新，遇到其他下游改写就停止。不触发模型重规划或函数裁剪。新的审阅与实装凭证绑定新摘要。
- **同稿重验**　首次登记时，可选 `uses` 关系只记录当时可用的目标。再次验收同一草稿时，从已登记条目取回这组目标 ID，用原计划重新核对引用和条件，保留原始制品版本。可选工具恢复或暂时失效时，不能据此改写已登记关系。必需 `requires` 每轮仍需验收，原有内容和版本冲突检查照常生效。
- **安装反馈**　[重验入口](../cli/commands/create/user-entry-install-check.ts)固定入口版本和独立检查。[本地筛选](../cli/commands/create/python-wheel-recovery.ts)用实际导入、wheel 内的模块路径、版本声明和平台筛选未试过的整组锁。出现 `venv` 或 `ensurepip` 初始化错误时，本次修复排除相同 Python 小版本。设置了 `DSH_MED_PYTHON` 或指定了单锁时，初始化故障会停止自动换环境。缺模块、导入名称不兼容、环境初始化失败或 `pip check` 失败时，[5-05 的环境选择](../cli/commands/create/python-install-feedback.ts)最多提供 16 组，由 DSH 在未尝试的组合中按编号选取。即使只有一组可用，修复中选用新锁也须由 DSH 提案。已安装或显式指定的原锁按记录重放。DSH 主动不选或不可用时保留原配置。安装、摘要核验和准入由原引擎负责。同稿中来源、提交和项目完全相同的入口可优先试用已通过的锁，各自必须重新验收。 再次修复同一入口时，从既有安装报告恢复与当前制品版本和验收条件一致的反馈摘要，先前缺少的导入参与覆盖排序。原报告保持可核对，本次选择随修复记录保留。
- **Python 本地资源授权**　[授权读取器](../cli/commands/create/python-grants.ts) 只接收本机按入口 ID 和版本批准的配置。`cacheFiles` 可以描述固定的小文件，也可以逐文件声明模型、数据或知识库目录中的相对路径、真实字节数和 SHA-256，并保留可核验的公开固定版本来源。启动和固定用例执行前复制指定文件并校验摘要，大文件流式校验。启用 Bubblewrap 时只读挂载本次快照，原资源目录不整体暴露。安装回执与交接记录核对 `pythonCacheFiles`，导出保留文件身份与公开来源，接收方自行准备资源并重新授权本机目录。原生模型加载失败时按固定源码核对 Transformers、SentenceTransformer 或 CrossEncoder 的实际入口，记录本轮已授权的缓存引用名称。逐项追加已核实的模型时保留此前的全部资源身份和重验次数，同一缓存引用下的多个资源按独立文件组合。安装反馈明确指出路径、文件身份、大小、复制或摘要检查中失败的一环。
- **论文生成入口**　[批量清单](./examples/metaharness/README.zh.md#pdf-批量生成与验证)逐篇选 `auto` 或 `mechanisms`。自动选型用功能与候选规划目标。机制入口先核对四类宿主行为的连续引文、干预与效果，再将有依据的角色映射成相同的计划。批次初读可复用同一具名会话中按论文编号独立返回的线索，定向复审仍核对该论文的原文和可见段落。两者共用 [目标生成](../cli/commands/create/entry-add-auto.ts)、独立检查、摘要确认、安装验收和图谱。来源、模型提案、审阅、观测与发布保持分离。模型可以用唯一原文锚点修改允许的模块，独立检查需单独审阅。检查需要重建场景时，可沿原修订入口独立重写并重新复核。已审批的原检查只有在局部修改未解决、独立复核确认原场景缺陷后，才在剩余生成机会另存完整检查并重新审阅。失败回执关联契约、脚本摘要、具名会话及历史诊断。

- **材料和安装证据**　`offline` 保持原文和关联仓库的取材范围。对已审阅的复用项，`--verify-reuse` 可单独启动标准安装验收。`catalog` 与 `installation` 在记录中分开。Python 脚本带入同项目 `src/` 时，`pythonProject.srcRoot` 与文件摘要共同参与审阅。来自不同子项目的依赖声明按入口隔离。
- **DSH 提案边界**　首次只读分析可直接请求模型。方案、草稿、代码、用例、修订与选锁或改用其他固定版本使用[统一的 DSH 入口](../cli/commands/create/paper2plugin/dsh-session.ts)。每次新建指定 Profile 的会话。不同目标的同阶段固定用例作者可在批处理中共享一个实际会话，逐项记录原请求与响应。 整批无有效结构化答复时，各目标在后续修订中转为独立作者请求，原失败回执留证。每个目标的独立复算分别使用不同会话。编写者无工具，执行者只能加载明示的 Skill。论文任务的 DSH 原生 `skill-filesystem` 使用本次任务目录，关闭默认查找根和 Office 技能提供方，并通过原生 Agent 工具范围限定本次可见的全局工具。CLI 验证实际加载名称、路径、完整正文、工具事件、结构和摘要，再由原有写入器和验收链处理。请求失败时不会转为直接调用模型编辑。
- **独立集成验收**　[共同的真实回合驱动](../cli/commands/create/entry-integration-task.ts)用确定性回复驱动宿主 Agent 和实际工具注册表。只监听通用工具事件的机制可使用一次性工具探针，以抽象成功或异常事件验证触发、拦截和后续动作。探针使用任务私有的随机工具名和固定执行契约，跟随任务释放，生产组件继续使用其真实绑定。
- **Skill 固定用例**　[用例模块](../cli/commands/create/paper2plugin/skill-cases.ts)把断言推导、原文复算和 DSH 实跑分开。[公开验收字段](../cli/commands/create/paper2plugin/skill-case-fields.ts)支持固定属性的对象和逐项数组，最多支持六层嵌套，两次独立复算与实际输出共用同一字段定义。首次冻结前可因输入无法区分结果而重新生成一次子稿。已有用例只读，可显式请求 DSH 在原输入和字段下[另存并复核](../tests/paper2component/logic/termination-analysis/fixed-cases.md#修订已有用例)。收到字段反馈后重算通过的正文还须由无反馈的新会话复验。两次实跑均占[重验额度](../cli/commands/create/paper2plugin/skill-recheck.ts)。 维护批次可核验已经完成的无提示失败报告作为后续修订的首个观察，沿用原用例并累计既有额度。修订产物仍须独立复验，每次修订从同一剩余重验预算中预留最终确认。确认阶段再次产生通过子稿时，沿用原冻结用例和累计轮次完成独立确认。执行结果不改变安装资格。
- **论文安装记录**　[CLI](../cli/commands/create/paper-install.ts)在 Formal 库存内写入 [`paper/<draftId>/<graphDigest>.json`](schemas/paper-install.schema.json)，记录本次组合已通过的新建入口。安装器、[安装目录解析器](../cli/core/catalog/catalog.ts)、[QA 身份和资格判定](../cli/core/catalog/entry-qa-policy.ts)与原目录共用。两处的 `policies/entry-qa-policy.json` 遵循[同一份 Schema](schemas/entry-qa-policy.schema.json)。只有指定库存身份和版本时才解析对应的 `user-*` 来源。公开发行源的固定提交校验继续生效。[批次导出器](examples/metaharness/paper-components.mjs)把安装规格、原锁与 QA 放入 [`tests/paper2component/domain_resources`](../tests/paper2component/domain_resources/README.md)，将[复现材料索引](schemas/paper-install.schema.json#/$defs/handoff)并入总表。失败和待配置记录有各自的证据。独立交付检查沿原检查构建中固化的提示词及记录摘要回放核对。无安装观察的草稿只保留原因。导出不更改正式目录或用户授权。
- **安装复测和复现**　`install/pinned_deps/` 的锁绑定文件名和 SHA-256。`wheel-sources.json` 区分公开下载和随锁交接的本地构建。公开来源按固定位置、大小和摘要核对。本地扩展必须附上同一提交的构建凭据和二进制文件，缺件时停止。扫描、独立构建、安装和验收分开进行。Linux 批量验证可以挂载同锁、同解释器、逐文件核验的只读虚拟环境。每个入口使用独立的安装目录和检查报告。用户安装仍创建独立运行环境。
- **候选观察**　[候选复测记录](schemas/paper-candidate-observations.schema.json)以入口 ID、版本、审批摘要和原报告摘要为依据。`attempt`、`rescan`、`cases` 分开描述实装、重新扫描和用例复算。新制品单独验证，原 QA 保持原有结论。Skill 用例尚未冻结时的失败回执绑定原稿、上下文和公开要求，复用本地反馈记录。匹配的诊断摘要只进入后续字段设计，独立复算和安装资格仍按各自回执确认。图谱可核对模块中已声明的函数，可供新建的命令还需满足入口发现规则。
- **图谱交接**　`create build` 和 `create review --graph` 输出[图谱快照](schemas/paper-graph.schema.json)，保留接口、能力、关系、单项安装回执与本轮联合验收结果。输出和批处理读取时[校验结构与摘要](../cli/core/graph/paper-graph-schema.ts)。快照交由维护者复核，正式目录、QA 策略与图谱的发布另行进行。
- **Meta Harness**：`metaharness` 以单份声明描述环境与机制组件，支持 `generate` / `assemble` / `run` / `check` / `edit`；`metaharness check` 在临时 Profile 中做试跑校验，每条试跑链最多五轮。
- **质量评估**：`evaluate` 校验 `integrations/qc-kit/release.json` 固定的评估引擎摘要，围绕六维生成带理由和证据的质量卡。

## 信任与验证边界

- 旧稿可用于核对历史回执。CLI 输出完整草稿前复用当前的仓库源码检查。候选导出按 Python 入口匹配固定项目，核实文件摘要后将疑似含凭据的文件记到 `sourceRestriction`。仅记录原因、提交和文件摘要，原始安装原因及 QA 资格不变。该入口需要重新审阅干净的固定提交，不能靠填写配置继续安装。

能力图和搜索用相同的规则核对能力 ID。同一条目中的任务名唯一时，来源身份和任务名确定 ID。同一任务有多个接口时，再用完整声明的摘要区分，包含输入、输出、领域和数据源。调整遍历次序不改变同一来源版本内的映射。完全相同的重复声明仍会触发重复 ID 错误。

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

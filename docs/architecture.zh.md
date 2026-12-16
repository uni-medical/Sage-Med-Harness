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
| 用户增量 | `~/.dsh-med/user-inventory/`、`~/.dsh-med/formal-inventory/`（可用环境变量改位置） | 用户新增 Entry；通过三层准入的条目进入 Formal 集合。包内 `data/formal-inventory/` 提供对应版本的源码与历史证据，安装使用完整 Formal 集合 |
| 派生索引 | `data/catalog-index.json`、`data/search-index.json` | 由 `pnpm run build` 从上述数据确定性生成，不提交到 Git |

## 源码结构

`src/` 按职责分目录，详见 [src/README.md](../src/README.md)。两个入口位于根部：`dsh-med.ts`（`sagemed-cli` 与 `dsh-med`）和 `cli.ts`（`biomed-forge`）。命令经 `cli/cli-routing.ts` 解析后懒加载对应领域模块：

| 命令 | 主要模块 |
| :--- | :--- |
| `search` | `search/` |
| `inspect`、`neighbors`、`read` | `cli/organized-directory-cli.ts`、`directory/`、`relations/` |
| `query`、`discover` | `directory/` |
| `install`、`uninstall` | `install/`、`cli/install-execution.ts`（统一三阶段 `Install & Verify` 引擎）、`cli/install-verify-cli.ts`、`cli/repair-cli.ts`、`runtime/`、`adapters/` |
| `create`、`metaharness edit` | `authoring/`、`inventory/`、`entry/` |
| `metaharness` | `metaharness/` |
| `evaluate` | `cli/evaluate-cli.ts`，调用固定版本的质检引擎 |
| `check`、`run`、`workflow` | `workflow/`、`authoring/entry-check-cli.ts`、`cli/installed-tool-cli.ts` |
| `forge`（`biomed-forge`） | `forge/`、`ecosystem/` |

模块通过相对路径互相引用；打包数据一律从包根目录（`data/`、`schemas/`）解析，因此 `dist/` 与 `data/` 必须位于同一个包内。

## 主要流程

**发现与理解。** `search` 在 Formal Entry 上做多通道检索，包括任务相关度、能力词法、名称标签、本体分面与关系邻居。每次查询保存可复核的查询记录。`inspect` 展示接口、配置、来源与质量信息。`neighbors` 读取已发布的关系图，区分依赖、上下游、替代与互补。

**安装、三阶段验证与本地修复。** 用户侧入口统一收敛至 `sagemed-cli install`（含直接安装、`--checks FILE` Stage 3 契约校验、`install verify` 通吃官方目录 Entry 与 `user/added/*` 的三阶段验证，以及 `install repair` / `--repair` 本地双层回执循环修复），并与 `create build`（`authoring/user-entry-install-check.ts`）统一调用 `cli/install-execution.ts` 的 `runStagedInstallAndVerify`（Stage 1 制品固定与凭据解耦 → Stage 2 激活/启动探测、MCP 工具暴露核验与磁盘 schema-v2 回执 SHA-256 绑定 → Stage 3 可选 `contractCheck` 独立宿主行为与 Agent 集成回合，始终保持 `stages.business` 为 `unverified`）。日常 `install` 默认走健康系统层优先、用户本地覆写（`install-overrides.json`）回退，对瞬时网络抖动免误降级，对确定性失败在用户文件中自动降级为 `candidate` 并支持免 `--allow-unreviewed` 重试自愈或经 `sagemed-cli install repair run <ENTRY_ID>` 修复回填（维护者回写官方策略见 `--help-all` 的 `sagemed-cli repair sync-official`）。`uninstall` 只依据回执推导要移除的内容，不重新解析远端来源。

GitHub 限流使目录布局读取无法继续时，安装器可以通过 Git 检查同一个固定提交。该步骤读取树结构和选定的路径，不签出或运行上游源码。

PyPI 使用 PEP 440 比较请求版本与发行元数据。等价写法共用发行包返回的固定版本，安装器继续校验制品 SHA-256、平台兼容性及入口声明。

固定版本的 PubMed 与 medRxiv CLI 从对应平台的官方 npm 制品获取 Bun。安装锁定版本、源码提交、制品完整性和二进制摘要，运行时留在各自的 Provider 目录。固定的 PubCrawl 与 Healthcare 命令以 MCP stdio 握手和工具发现完成启动检查。

固定版本的 Medplum 项目初始化器通过 HTTPS 读取所选模板的固定提交。工作台可以准备绝对路径启动器，CLI 安装验证进入交互提示，项目生成由使用者运行初始化器完成。已有初始化器的启动器经过回执和摘要校验后可以随修复更新。

DSH Plugin 的预检提供固定源码声明的包版本和 peer 依赖。宿主负责实际兼容性校验。已审核的兼容适配按仓库、提交、包名和适用宿主版本选择，安装副本记录原清单、适配清单及涉及的源码文件摘要。旧回执记录的受管插件可随宿主版本重新装配。装配校验失败时恢复原有 Profile 文件和包解析。

历史 DSH Deep Research 条目的发现来源为 `0.2.2`，目录安装目标固定在同一上游的 `0.2.3`。回执记录实际安装的提交。直接指定历史 Git 提交时，安装器使用用户指定的版本。

固定源码的本地插件包由 DSH 原生包管理命令安装，生命周期脚本保持禁用。跳过脚本的告警设置仅适用于本次命令，Profile 原有的构建许可继续由 DSH 管理。

历史 MCP 工具在同一固定源码的原生 DSH Plugin 注册表中有对应项时，原生预检显示插件 Entry，工作台预检提供命名 Profile 的安装命令。固定插件未注册的历史工具继续显示安装不可用。

Search Boost 的历史诊断工具来自固定提交的动态宿主脚本。在 DSH 0.2.2-rc.2 中，SageMed 安装器将诊断注册补入原生插件副本，调用沿用 DSH 当前会话的 Shell 执行器和策略。安装时指定用于诊断的 Profile。需要使用该工具时，在该 Profile 的 `cordis.patch.yml` 中设置以下配置并重新打开 Profile。 [固定动态宿主源码](https://github.com/Mr-remon219/dsh-search-boost/blob/be1c151741dee5844daf75c3b4b93dbc6bb85c57/plugin-host.js)

```yaml
- id: dsh-search-boost
  config:
    debugShell: true
```

青囊的公开市场快照可以通过 `market-install-bindings.json` 补齐缺少的原生入口。绑定仅适用于匹配的快照摘要，并逐条核对仓库、组件类型、组件标识和固定提交。匹配的条目从当前 CLI 读取安装来源、可用状态及审核要求。论文插件需要在工作台对应的 Formal 集合中匹配同一 Entry 版本，安装读取该集合中固定的制品。

MCP Tool Entry 的安装计划携带协议工具名。已有审核的命名空间别名按目录映射解析。同一个 Provider 可以供多个 Entry 使用，启动探测会检查本次请求的工具，Creator 也按这个名称绑定。目录中显式的 `required_env_refs: []` 表示已声明的环境引用全部可选，既有配置记录键保持兼容。Creator 连接 Python stdio MCP 时，会按原生启动器的规则从当前环境解析代理绕行设置。

同一 PyPI 制品可供多个独立 MCP 安装目标复用。`install.specifier` 中的可选 `serverName` 必须等于目录的 `install.server_name`。安装器仍按固定包版本、入口和制品摘要解析 Python Provider。

启动 MCP 服务的 CLI 可以在安装预检中列出同一来源的 Formal 工具。npm 与 PyPI 核对固定制品和入口，GitHub 核对仓库、完整提交、组件路径和入口。存在已审核的替代安装目标时，预检还会核对固定版本及其工具范围，例如 Simple PubMed 的正式 wheel、AACT 的本机 PostgreSQL 目标，以及 TogoMCP 和 Medical MCPs 的本地 stdio 目标。TogoMCP 的 HTTP 入口列出默认工具，KEGG 工具通过本地入口显式启用。工作台可打开对应工具的详情，使用者按需选择工具并完成该工具的配置和安装验证。

Scholarly Research 的工具使用发现记录对应的固定 Git 提交。安装器核对上游 npm 锁和 TypeScript 配置，用锁定的编译器构建，工作台在装配和连接时核对生成目录。只有 `web_research` 要求 `FIRECRAWL_API_KEY`。已有 npm 发行安装使用独立目标，历史市场卡片可打开对应的固定源码工具。

OpenGenes 的四个服务命令可选择同源的三个 MCP 工具。安装器校验固定 Python 源码、数据库和说明文档，并将这些文件放入同一个受管 Provider。Agent 以 stdio 调用工具，数据查询使用固定的本地只读 SQLite 连接。数据库与说明随独立的上游数据提交固定。 [OpenGenes 源码](https://github.com/longevity-genie/opengenes-mcp/tree/02accbdc443200ba1cd755cbb165f57ef5ff5b6d) · [固定数据快照](https://huggingface.co/datasets/longevity-genie/bio-mcp-data/tree/9bc1d26c25f7bf5c79a407610f1497c1fc16f63d/opengenes)

已通过补录准入的工具从产品索引进入检索，按补录决定校验来源。已有关系证据继续按原能力图的摘要校验。

OpenMed 的历史服务入口可选择同一 Git 提交的模型目录、语言列表和模型搜索工具。安装器构建固定源码的 MCP 依赖组，并用 `--transport stdio` 启动。三个目录工具本地读取元数据。 [OpenMed 固定源码](https://github.com/maziyarpanahi/openmed/tree/edf416073589badd76d29b668c70428484152b8b)

LibGen 的历史 CLI 预检提供同一 npm 制品的书目检索和书目详情工具。工具目录绑定 `1.7.3` 的发行提交，独立保留 CLI 的发现提交。安装锁覆盖 npm 发布的六种平台制品，DSH 通过 stdio 连接所装版本。 [LibGen 1.7.3 发行记录](https://github.com/jmrplens/libgen-mcp/releases/tag/v1.7.3)

OmicVerse 的历史 CLI 预检提供 P0 工具目录的三项查询。安装目标核对 `2.3.1` wheel 的发行提交和摘要，复用固定 Python 依赖，在独立 Provider 中启动上游的 stdio 服务。该入口注册目录列表、搜索和详情三个协议工具。原生安装回执保留带点号的协议名，工作台使用 DSH 生成的工具名绑定所选 Entry，并为该版本初始化 Python 依赖预留两分钟的连接时间。 [OmicVerse 2.3.1 发行证明](https://pypi.org/project/omicverse/2.3.1/#provenance)

BioThings SSE 的工作台预检提供 MyGene.info 数据库元数据工具，gget HTTP 和 SSE 提供 Open Targets 的公开人类药物关联元数据工具。两个目标各自固定上游提交和 PyPI wheel 摘要，并用独立的 Python stdio Provider 注册对应查询。工作台从同版正式目录读取工具详情，根据原生回执核对安装版本，在显式连接时发现所选工具。 [BioThings 0.1.6](https://pypi.org/project/biothings-mcp/0.1.6/) · [gget MCP 0.3.1](https://pypi.org/project/gget-mcp/0.3.1/)

ToolUniverse 的两个 OxO Entry 复用固定的 `1.5.1` wheel。安装器通过上游 `--tool-config-files` 参数加载仓库登记的两项公开术语映射，并为 OxO 使用独立的 stdio 注册名和工具选择文件。工作台校验配置摘要和所选工具名。 [ToolUniverse 固定配置来源](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/data/broken_apis/oxo_tools.json) · [EMBL-EBI OxO](https://www.ebi.ac.uk/spot/oxo/search)

ToolUniverse 的两个历史 Pathway Commons Entry 复用固定 `1.5.1` wheel 中的旧查询实现，使用独立的 stdio 注册和固定 MCP SDK。原生安装与工作台保留 `pc_search_pathways`、`pc_get_interactions` 的工具名、参数和返回格式。公开服务通过 HTTPS 提供通路和 SIF 交互数据。工作台校验启动参数、所选工具和安装副本的上游模块摘要。 [ToolUniverse 固定实施源码](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/pathway_commons_tool.py) · [Pathway Commons Web Services](https://www.pathwaycommons.org/pc2/)

DepMap 与 Transcriptformer 复用固定 ToolUniverse `1.5.1` wheel 的各自服务模块，以独立 stdio 注册。请把 `DEPMAP_DATA_PATH` 指向含 `depmap_24q2` 的绝对目录，或把 `TRANSCRIPTFORMER_DATA_PATH` 指向含 `transcriptformer_embedding/embedding_store` 的绝对目录。两项读取使用者提供的预计算数据。原生启动器校验上游模块，并把文件读取限定在所选数据目录内。工作台从对应组件设置传递数据路径，核对启动参数、模块摘要和选中工具。 [DepMap 固定源码](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote/depmap_24q2/depmap_24q2_mcp_tool.py) · [Transcriptformer 固定源码](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote/transcriptformer/transcriptformer_tool.py)

CellTypist 的历史工具通过固定 ToolUniverse `1.5.1` wheel 的原始参数约定注册 `run_celltypist_annotate`。把 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向存放输入 `.h5ad` 的绝对目录，把 `CELLTYPIST_SAFE_MODEL_DIR` 指向存放已转换的 `.npz` 阵列模型的绝对目录。可选的 `TOOLUNIVERSE_CELLTYPIST_MODELS` 指定逗号分隔的模型标识。装配沿用组件设置和本地 stdio，调用时读取数组模型并执行固定的 CellTypist `1.7.1` 标注。 [固定 ToolUniverse 服务与模型格式](https://github.com/mims-harvard/ToolUniverse/tree/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote/celltypist) · [CellTypist 1.7.1](https://pypi.org/project/celltypist/1.7.1/)

COMPASS 通过固定的 ToolUniverse `1.5.1` wheel 注册 `run_compass_prediction`。Linux x86-64 和 CPython 3.13 安装使用 COMPASS `2.5.3` 与固定的 CPU PyTorch 依赖。将 `COMPASS_SAFE_MODEL_DIR` 指向包含 `metadata.json`、`model.safetensors` 和 `preprocessing.npz` 的 `compass-safe-v1` 模型目录，并将 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向本地 TPM 表目录。 [COMPASS 固定源码](https://github.com/mims-harvard/COMPASS/tree/0e5c87665247e3a300f28282c8bbcc14e26973bd) · [ToolUniverse 模型格式](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote/immune_compass/compass_tool.py)

Enformer 和 Borzoi 通过固定的 ToolUniverse wheel 注册各自的两项工具。Linux x86-64 和 CPython 3.13 上的两份 Provider 复用固定的 CPU PyTorch 制品，并分别使用对应的 Transformers 版本。将 `ENFORMER_MODEL_DIR` 或 `BORZOI_MODEL_DIR` 指向包含 `config.json` 和本地权重文件的绝对目录。启动器支持 `model.safetensors` 和采用仅权重模式读取的 `pytorch_model.bin`，并保留 Enformer 参考模型的 TensorFlow gamma 特征设置。Borzoi 安装时从固定的 intervaltree 3.1.0 源码包离线构建 wheel。DSH 为两项服务配置五分钟调用时限，工作台使用 120 秒启动时限。 [Enformer 参考模型](https://huggingface.co/EleutherAI/enformer-official-rough/tree/affe5713ae9017460706a44108289b13c5fee16c) · [Borzoi 参考模型](https://huggingface.co/johahi/borzoi-replicate-0/tree/521db103372769581b8d1d616e6a3b496da490c5)

ChromBPNet 通过固定 ToolUniverse wheel 注册原预测和变体比较工具。该 Provider 使用 Linux x86-64、glibc 2.27 或以上和 CPython 3.13 的 CPU TensorFlow，并固定 Keras 版本。TensorFlow wheel 从官方源分段下载，安装器在合并后核对完整的字节数和 SHA-256。运行时把 `CHROMBPNET_MODEL_PATH` 设为受信任的 Keras v3 `.keras` 文件的绝对路径。 [固定 ToolUniverse 模块](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote/chrombpnet/chrombpnet_tool.py) · [TensorFlow CPU 发行文件](https://pypi.org/project/tensorflow-cpu/2.22.0/#files)

Boltz2 通过固定的 ToolUniverse `1.5.1` wheel 注册 `boltz2_docking`。原生安装和工作台使用同一套本地 stdio 配置。Linux x86-64 上需要 glibc 2.28 或以上，以及可创建虚拟环境的 CPython 3.12。安装器将 Boltz `2.2.1`、NumPy 1.x 和固定的 CPU PyTorch 装入独立环境，保留 ToolUniverse 的 NumPy 2.x 依赖。安装步骤校验发行文件并记录源码构建产物。Numba 编译缓存位于独立的受管目录。工作台装配时复核引擎文件、wheel 摘要和启动参数。随包提供的上游配置保留 Apache 2.0 授权。 [配置授权](../data/sources/tooluniverse-boltz.LICENSE) · [固定 ToolUniverse 模块](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/boltz_tool.py) · [Boltz 2.2.1 发行文件](https://pypi.org/project/boltz/2.2.1/#files)

LDSC 的遗传力和遗传相关性工具共用一个 stdio Provider，分别保留原协议名。安装器从固定的 CBIIT 提交获取引擎和许可证，核对原始文件，按摘要应用 gzip、pandas 和 NumPy 的兼容改动。配置 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向汇总统计目录，`LDSC_REF_DIR` 指向参考面板的父目录。启动时核对受管引擎文件，工作台根据所选 Entry 绑定对应的工具。 [固定 CBIIT LDSC 源码](https://github.com/CBIIT/ldsc/tree/6c673952cee74bd5c57aef1555a03b1c015399a0)

MACS3 通过固定 ToolUniverse wheel 注册 `run_macs3_callpeak`。当前受审的源码构建适用于 Linux x86-64、CPython 3.13 和本地 C/C++ 编译器。安装器校验 MACS3 3.0.4、cykhash 2.0.1 和构建 wheel 摘要，再离线构建并记录产物。将 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向存放比对输入的绝对目录。 [MACS3 3.0.4 源码制品](https://pypi.org/project/MACS3/3.0.4/#provenance) · [cykhash 2.0.1 制品](https://pypi.org/project/cykhash/2.0.1/)

PINNACLE 和 Tangram 各自注册原协议工具，复用固定的 CPU 版 PyTorch wheel。该版本适用于 Linux x86-64、glibc 2.28 或以上及 CPython 3.13。PINNACLE 的 `PINNACLE_DATA_PATH` 指向包含 `pinnacle_embeds/ppi_embed_dict.pth` 的绝对目录，启动器按 CPU 映射读取张量和基本容器。Tangram 的 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向包含单细胞参考及空间表达 `.h5ad` 文件的绝对目录，启动器将 RNA 计数密度转换为浮点数组后交给固定 Tangram 1.0.4。工作台验证 Provider 模块和固定 wheel，并装配所选工具。Tangram 的工作台连接采用与原生启动检查相同的 120 秒启动时限。 [PINNACLE 固定数据目录](https://huggingface.co/datasets/mims-harvard/MedeaDB/tree/ef78b20b870e33eb89d7e8b6b4d9bfceecc0e46c/pinnacle_embeds) · [Tangram 固定源码](https://github.com/broadinstitute/Tangram/tree/d537ff936a1a26445a0f196c714d100d10e3e5ea)

scANVI 和 cell2location 通过独立的 stdio Provider 注册原协议工具。两项使用固定 scVI-tools 与 CPU PyTorch，适用于 Linux x86-64、glibc 2.28 或以上及 CPython 3.13。将 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向本地 `.h5ad` 数据目录。scANVI 读取带部分标签的矩阵，cell2location 读取带标签的参考矩阵和空间表达矩阵。安装器从固定源码构建 docrep 和 cell2location，并在 cell2location 的安装副本中固定兼容的 Pyro 与无界面 OpenCV。工作台校验模块、wheel 和构建回执，连接时采用 120 秒启动时限。 [scVI-tools 固定源码](https://github.com/scverse/scvi-tools/tree/8bbb34c5556f6fa3f13b50a80aeffc20adbbb524) · [cell2location 固定源码](https://github.com/BayraktarLab/cell2location/tree/20afdf2ddbd651434e664129547adb8a204044fc) · [无界面 OpenCV 制品](https://pypi.org/project/opencv-python-headless/5.1.0.95/)

SingleR 和 Slingshot 分别通过本地 stdio 注册原协议工具。安装器在受管 Provider 内准备固定的 R 4.3.3 与 Bioconductor 依赖，并从 ToolUniverse 的固定提交补齐 R 脚本。该运行时适用于 Linux x86-64、glibc 2.39 或以上和本机的 `dpkg-deb`。将 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向存放输入 `.h5ad` 文件的绝对目录。SingleR 支持自备参考，也能从公开 ExperimentHub 读取内置参考并复用缓存。工作台在装配和连接时核对受管 R 运行时的文件摘要。 [运行时制品锁](../data/locks/tooluniverse-r-4.3.3-noble-x64.json) · [固定 ToolUniverse 源码](https://github.com/mims-harvard/ToolUniverse/tree/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote)

Monocle3 复用本地 R Provider 安装和验证流程，使用独立的 R 制品锁及固定的 Monocle3 1.3.1 源码。安装还需要可用的 make、GCC、G++ 和 GFortran。将 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向包含原始计数 `.h5ad` 文件的绝对路径，调用时指定轨迹起点。 [Monocle3 运行时制品锁](../data/locks/tooluniverse-monocle3-r-4.3.3-noble-x64.json) · [固定 Monocle3 源码](https://github.com/cole-trapnell-lab/monocle3/tree/b545460966874948eb11a57a225594a107f1694d)

Milo 通过固定 ToolUniverse wheel 的单细胞工具注册原协议。安装器固定 pertpy、PyDESeq2 和 Scanpy 的 wheel，并从固定源码包构建 blitzgsea。此安装方式适用于 Linux x86-64 和 CPython 3.13。将 `TOOLUNIVERSE_REMOTE_DATA_ROOT` 指向含输入 `.h5ad` 文件的绝对目录，调用时指定样本和实验条件列。DSH 为该工具保留 5 分钟调用时限，覆盖首次计算初始化。 [固定 ToolUniverse 模块](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote/milo/milo_tool.py) · [pertpy 制品](https://pypi.org/project/pertpy/1.5.2/#provenance) · [PyDESeq2 制品](https://pypi.org/project/pydeseq2/0.7.0/#provenance) · [blitzgsea 源码包](https://pypi.org/project/blitzgsea/1.3.54/)

ToolUniverse 人工专家咨询通过 stdio 注册 `consult_human_expert`，首次调用时启动同一 Provider 中的上游专家页面。安装时把 `TOOLUNIVERSE_EXPERT_PORT` 设为可用的本机端口，也可在工作台组件设置中填写。咨询等待回复期间，审核人打开 `http://127.0.0.1:<port>` 查看并提交回复。页面监听本机回环地址，Provider 退出时关闭。DSH 工具时限覆盖上游最长 60 分钟的等待参数。 [固定专家咨询源码](https://github.com/mims-harvard/ToolUniverse/blob/80b9a9331bdb336319c7c69f365e892aec342691/src/tooluniverse/remote/expert_feedback/human_expert_mcp_tools.py)

EveryCure 图谱工具使用固定 Medical MCPs 源码中的独立 stdio 服务。装配时配置已有的只读 Neo4j 地址、数据库名和账户，Profile 通过变量引用读取配置。安装副本将图谱关系转换为 JSON，并从固定 Biolink 模型映射校验路径。 [Medical MCPs 源码](https://github.com/pascalwhoop/medical-mcps/tree/227d13e450e91c38ad225e28229a23b1a15642b3) · [Biolink 4.2.2 模型](https://github.com/biolink/biolink-model/blob/6a6adc35597b5e82c8f5b61b420e0ae1b6ffb9ba/biolink-model.yaml)

PyOMOP 的固定 Git 源码由构建后端生成版本。工作台预检通过清单摘要确认归档版本为上游声明的 `0.1.0`，并用该版本核对安装回执。已安装的匹配归档继续使用原 Provider。

Autosearch 的固定 stdio 服务使用 SDK 1 的 FastMCP 接口。安装器核对项目清单和两份启动源码，并固定 `mcp==1.30.0`。已有受管入口依据原回执迁移，工作台可重新准备对应的 MCP 工具。

OathMCP `0.2.1` 的四个目录工具通过独立的 `oath-compact` 注册与 Provider 使用固定的 `compact` 模式，无需填写环境变量。直接安装该发行包时继续由上游决定模式，默认使用 `full`，也可设置 `OATH_MCP_MODE`。此前因模式选项而停在配置阶段的青囊准备记录可重新请求安装。

BioMCP TS `1.5.0` 的 `db_query` 使用独立的 `biomcp-sqlite` 注册与运行目录，以及同一 npm 制品的基础依赖锁。启动时固定 `DB_TYPE=sqlite`。原生 CLI 从环境读取 `DB_SQLITE_PATH`，青囊从本地组件配置读取该字段。请提供待查询 SQLite 文件的绝对路径。之前因同时要求分析选项而停在配置阶段的准备记录可重新请求安装。

同一发行的 Biowasm 和 R Entry 按工具选择独立的 MCP 注册及依赖锁，安装计划自动启用所选模式。R 模式安装时下载对应发行的 WebR 镜像并校验 SHA-256，默认从受管 Provider 读取本地镜像。Biowasm 的本地数据目录和两种模式的镜像、缓存设置均可按需填写。青囊复用已有组件的可选设置，之前停在配置阶段的准备记录可重新请求安装。[WebR 镜像发行记录](https://github.com/yeyuan98/biomcp-ts/releases/expanded_assets/v1.5.0)

有审核锁文件的 npm MCP 使用固定的根依赖和传递依赖。`healthcare-mcp@2.1.1` 的固定制品会导入未在上游清单声明的 `dicom-parser`，因此安装根与审核锁明确固定 `dicom-parser@1.8.21`。该补充依赖仅用于匹配包名、版本、完整性摘要和命令入口的制品。

`install.integrities` 声明各平台已审核的制品摘要。使用 `py3-none-any` wheel 的目标可以在多个平台声明同一摘要。实机验证记录在 `verification.tested_platforms`。

PubMed Search `0.7.4` 和 Nature Academic Search `0.3.1` 的固定 stdio CLI 在安装时执行 MCP 握手和工具枚举。各自的其他命令入口按对应的启动方式验证。

Simple PubMed `0.1.16` 和 `wavelovey/pubmed_search` `0.1.0` 的固定 CLI 支持先在工作台准备启动器。运行命令时从调用进程读取 `PUBMED_EMAIL` 和 `ENTREZ_EMAIL`，两个入口分别使用各自的变量。未提供联系邮箱的准备回执将启动阶段记录为未验证。`wavelovey/pubmed_search` 的 CLI 和 MCP 启动器共用固定的 MCP SDK `1.30.0`。构建副本将服务日志写入 stderr，启动不依赖当前目录的写权限。旧受管启动器和注册配置根据回执摘要迁移。

`chrismannina/pubmed-mcp` 的固定 `1.0.0` 源码使用 MCP SDK `1.30.0`。安装时校验上游清单和三份源文件的摘要，再在构建副本启用 E-utilities 的免密钥访问。CLI 与 MCP 均需 `PUBMED_EMAIL`，可选 `PUBMED_API_KEY`。无密钥时，每个运行进程将请求速率限制在每秒三次以内。先前的受管启动器和注册依据原回执迁移。 [NCBI 使用要求](https://www.ncbi.nlm.nih.gov/sites/books/NBK25499/)

FHIR Hydrant `0.17.3` 的固定 npm MCP 使用审核后的传递依赖锁与 Node.js 24 或更高版本。工作台保存明确选择的 `FHIR_AUTH` 和 `FHIR_SERVER_URL`，由启动器固定使用 stdio。原生安装中 `FHIR_SERVER_URL` 优先于 `FHIR_BASE_URL`。连接免认证的服务时设置 `FHIR_AUTH=none`，SMART 模式的凭据由上游校验。术语与 Bundle 条目还须配置对应的功能，Bundle 服务须在能力声明中公布启用的 `batch` 或 `transaction` 交互。CLI 可先在工作台准备，运行时从调用进程读取服务环境。

DICOM MCP `0.1.1` 的固定 wheel 通过 `DICOM_MCP_CONFIG_PATH` 读取调用方指定的本地 YAML。启动器核对制品、注册名和参数，调用上游 stdio 服务工厂。工作台复用原生配置记录，安装计划、回执和 Bundle 只记录环境变量引用。已有工作台的无操作旧预检可在重新请求安装时生成新准备记录。命令行直接向上游入口传位置参数的方式继续可用。

HealthClaw `1.10.0` 的条目复用固定的 stdio 启动器。工作台可保存 `FHIR_BASE_URL`，已有租户和分享链接设置继续使用原配置记录。`care_gaps` 读取配置的 FHIR 后端结果。HealthClaw 后端 `v2.1.0` 修复了接种记录中的 `patient` 和 `vaccineCode` 字段匹配。 [后端固定版本](https://github.com/aks129/HealthClawGuardrails/tree/342dd0f98b6d84067af3f84929fa91b963c2555d)

DeepCell `0.2.0` 复用固定源码中的共享模块和 Python 3.10。安装器校验原始源码摘要，在安装副本中修正 scikit-image 的边界函数导入，并校验落地文件。已有原生安装按旧受管配置摘要迁移到新制品。工作台可重新准备这一固定版本，配置记录仍按原 Entry 绑定。

TogoMCP 的 KEGG 条目复用固定的本地 stdio 软件包，并使用独立的 MCP 注册名。符合上游学术使用条件的用户可在工作台显式启用 `TOGOMCP_ENABLE_KEGG` 并恢复准备。原生预检和工作台按已审映射核对 `kegg_` 命名空间内选定的工具。先前在工具别名校验阶段结束的无操作任务可重新请求安装。 [KEGG API 使用条件](https://www.kegg.jp/kegg/rest/)

PancrePal PubMed `3.0.0` 的普通检索与全文条目使用同一固定 npm 制品，各自有独立的 stdio 注册、Provider 和运行目录。选中全文条目时启动器默认使用 `enabled`，需要在检测时自动下载的用户可显式设置 `FULLTEXT_MODE=auto`。全文运行副本核对上游文件摘要，从 Europe PMC 或已配置的 Unpaywall 获取开放获取链接，并通过 Node HTTPS 下载、核对 PDF 文件头和大小。工作台在装配时核对适配文件。旧安装的受管配置经回执摘要校验后迁移，下载继续使用所属的运行目录。青囊保留已保存的模式设置，旧全文 Bundle 在迁移后使用新的配置摘要重新装配。

Medical Terminologies MCP `1.12.1` 的默认条目使用固定 npm 制品与审核的传递依赖锁，可免密钥准备。六个 SNOMED 条目共用此制品，使用独立的 stdio 注册。工作台表单和原生安装均要求 `ENABLE_SNOMED_TOOLS=true`，并提供用户部署、获得授权的 Snowstorm 服务地址 `SNOMED_BASE_URL`。实际连接时转发配置值，目录和回执记录变量名称。

LangCare FHIR MCP `2.5.0` 在工作台复用原生启动器。工作台校验固定依赖锁、当前平台的可执行文件及启动参数。连接时从本地配置读取 `LANGCARE_FHIR_CONFIG`，该值是使用者提供的绝对配置文件路径。FHIR 服务地址和认证方式沿用文件内容。

FHIR DSL 的六个 MCP Entry 保留各自的发现来源，使用 `@fhir-dsl/cli@1.2.2` 的固定 npm 依赖锁和同版 MCP 库启动 stdio 服务。原生启动检查和 DSH 运行读取 `FHIR_SERVER_URL`（免认证服务的 HTTP(S) 基址）和 `FHIR_RESOURCE_TYPES`（逗号分隔的资源类型）。可以用 `--install-only` 先准备依赖和 DSH 注册。工作台通过组件设置保存这两个值，装配时绑定所选的协议工具名。`fhir.vread` 在工具参数 `params.versionId` 中接收历史版本 ID。旧工作台任务如果停在启动器配置阶段，可重新请求安装。 [FHIR DSL 固定启动源码](https://github.com/awbx/fhir-dsl/blob/4a485ddcd83aadc04153196efd7f9f91705105d2/packages/cli/src/commands/mcp.ts)

Firecrawl MCP `3.37.0` 使用固定的 npm 制品和依赖锁。启动器以受管运行目录为工作目录。网页搜索可直接准备，论文索引和搜索反馈的 Entry 要求明确提供支持该操作的 `FIRECRAWL_API_URL`。历史 Entry 保留发现时的提交，安装计划与回执记录实际制品。固定的 `3.25.2` CLI 预检列出新版中已审核的这六项工具。

BioMCP TS `1.5.0` 的默认入口使用独立的核心依赖锁。原生安装中显式启用 R 时，使用包含固定 `webr` 依赖的既有审核锁。Profile 注册名仍由所选安装目标决定。

BioMCP WHO 实验的八个 CLI 固定到原始 `0.1.0` 源码。安装时核对原始模块、适配副本及回执，`--help` 可以独立运行。实际命令使用当前目录内的 `.biomcp-who-vaccines`，也可通过 `BIOMCP_WHO_WORKSPACE` 显式共用一个目录。`who-vaccines-run-all-probes` 写入完整基线，`who-vaccines-regression-control` 使用同一目录内的基线，不覆盖已保存的比较输入。启动器升级核对已有受管文件的回执摘要。工作台用同样的固定源码和快照验证启动器。

Taiwan Health `0.1.0` 的目录条目复用固定提交中的 `buildMcpServer`，以本地 stdio 接入。安装器核对原始源码与 npm 锁，按锁中记录的 TypeScript 版本构建，回执绑定生成目录的摘要。配置 `TAIWAN_HEALTH_DATABASE_URL`，并按上游说明初始化 PostgreSQL 和导入所需工具的数据模块。`TAIWAN_HEALTH_REDIS_URL` 可选。工作台通过组件设置传递连接信息，启动后核对所选工具是否由该数据库注册。指定上游源码位置时仍可检查原有 Streamable HTTP 部署，并填写服务的 `endpoint_url`。 [固定源码的部署与数据说明](https://raw.githubusercontent.com/healthymind-tech/taiwan-health-mcp/18935bebcce96dca729efa771b79fa224a347b48/README.md)

u14app Deep Research `0.11.1` 的五个目录工具共用本机部署的 `/api/mcp`。原生安装和工作台只接受 `127.0.0.1` 或 `[::1]` 上的该路径，使用 DSH 的 Streamable HTTP 传输。工作台准备时核对原生回执中的地址，Bundle 保存组件配置引用，并在每次连接或重连时读取当前地址及核对选中工具。模型和搜索服务由 Deep Research 配置。 [配置 Deep Research](./cli-reference.zh.md#配置-deep-research-mcp)

Paper Search MCP `0.1.4` 的固定 wheel 使用 Python MCP SDK 1.x 的 FastMCP 接口。安装器在首次解析时为该制品固定 `mcp==1.30.0`，原生安装可依据回执迁移字节未改动的旧受管绑定。工作台上再次安装时，会先预检当前固定制品与依赖要求，再为该依赖修订创建新准备记录。ACM 搜索使用实现免密钥 Crossref 检索的固定上游提交，在工作台绑定 `search_acm`。Entry 保留原 wheel 的发现来源，安装目标记录实际运行的提交。ACM 安装副本在容器中按父进程编号是否变化判断 stdio 客户端退出。原生安装先用旧回执核对已有受管配置的摘要，再迁移到适配副本。青囊重新准备时校验同一发行的适配回执和落地文件。

`search_ieee`、`download_ieee` 和 `read_ieee_paper` 也使用该固定提交。安装器先核对源码摘要，再将 IEEE 适配文件放入独立的 `paper-search-ieee` 运行实例。检索范围是 IEEE 在 Crossref 登记的书目，返回的 `paper_id` 为 DOI。全文工具通过 PMC 官方标识符转换服务定位文章，仅使用 PMC 按开放获取条件发布的版本，并校验 DOI、档案对象路径与档案公布的校验值。PDF 保存在该实例的运行目录内。该实例在容器内按父进程编号是否变化判断 stdio 客户端的退出。青囊复用原生回执并校验适配文件，旧版因 wheel 接口未实现而停在预检的记录可重新请求安装。

Research Workflow Assistant 的已审子服务按各自的 `pyproject.toml`、console 入口和固定提交绑定目录目标。同仓库的书目管理器和其他子服务使用各自的安装记录。

Protein Data Bank Entry 共用固定 GitHub 提交的 `mcp_server`。原生安装和青囊工作台使用 Python 3.12 或 3.13 与固定的 MCP SDK 1.30.0 运行本地 stdio 进程，分别核对原始源码树和适配副本，并保留现有工具的文本响应格式。查询调用 RCSB 公开 HTTPS 接口，无需 API 密钥。`get_residue_chains` 从 RCSB 下载提供旧版 PDB 格式的条目。旧工作台记录如果停在待适配状态，可重新请求安装。 [RCSB Data API](https://data.rcsb.org/) · [RCSB 文件下载](https://www.rcsb.org/docs/programmatic-access/file-download-services)

同一 Provider 可以有独立的固定版本安装目标。Apple Health 的 DuckDB `start` 命令可先在工作台准备启动器，运行时由调用进程指定 `DUCKDB_FILENAME`。ClickHouse Entry 使用挂载了相应工具的历史提交，其目录发现记录保留原始来源。安装计划与回执记录实际选中的提交和入口。安装副本只挂载 ClickHouse 路由，查询绑定参数并按上游导入结构筛选。实际调用时以只读方式打开 `CH_DIRNAME` 指定的本地库，每次查询后释放连接。安装器校验落地副本并保留上游依赖声明。工作台可直接准备并复用已有组件设置，装配时核对安装副本的摘要。

Apple Health 的三个 XML Entry 使用同一固定提交中的 `xml_reader_router`。安装器复用固定 GitHub MCP 的源码路径和摘要校验，只安装该路由及其依赖。工作台可直接准备，从旧的待适配记录重新安装后，通过组件配置的 `RAW_XML_PATH` 指定本地文件。 [固定 XML 路由](https://github.com/the-momentum/apple-health-mcp-server/blob/638e05a2451a6fb6e5e619e9f49a3052e0e99985/app/mcp/v1/tools/xml_reader.py)

五个 DuckDB Entry 使用同一固定提交中的 `duckdb_reader_router`。同一 Git 源码目录可以用 `bin` 区分审核后的 Python 对象，取值须与目录中的 `python_object` 一致。安装器分别核对原始文件和受管适配副本的摘要。工具在调用时只读打开 `DUCKDB_FILENAME` 指定的本地库。工作台可直接准备，也可从旧的待适配记录恢复并复用原组件配置。 [固定 DuckDB 路由](https://github.com/the-momentum/apple-health-mcp-server/blob/638e05a2451a6fb6e5e619e9f49a3052e0e99985/app/mcp/v1/tools/duckdb_reader.py)

五个 Elasticsearch Entry 使用同一固定提交中的 `es_reader_router`，安装器校验该路由的专用源码树并安装固定的 Python 依赖。工作台可以直接准备，也可以重新请求先前的待适配记录。查询通过组件自己的 `ES_*` 设置连接现有索引。 [固定 Elasticsearch 路由](https://github.com/the-momentum/apple-health-mcp-server/blob/638e05a2451a6fb6e5e619e9f49a3052e0e99985/app/mcp/v1/tools/es_reader.py)

AACT `0.5.0` 的目录 CLI 和 MCP 工具选择固定源码的本地 PostgreSQL 目标。安装器核对构建清单、原始数据库模块及适配副本的摘要，固定 MCP SDK。运行使用明确配置的 `AACT_DB_SOCKET_DIR`，可用 `AACT_DB_USER` 指定本地角色。使用者负责本地数据导入和 PostgreSQL 角色权限。上游托管服务仍可通过独立的 PyPI 安装目标使用。

Medikode 的历史 Entry 保留市场发现时的来源，安装使用发行方已发布的 `@medikode/mcp-server@1.2.8` 和固定制品摘要。安装阶段通过 stdio MCP 握手与工具发现校验启动；业务调用需要发行方提供的 `MEDIKODE_API_KEY`。

AWS Medical Device CDK 的 `cdk-app` 使用固定源码和受管 TypeScript 运行时。安装时在临时目录生成 CloudFormation 模板并核对 Fargate 资源。此步骤用合成账户参数，实际部署由使用者配置 AWS 认证并发起。[AWS CDK 模板生成](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-synth.html)

Creator 可以准备带有固定制品和依赖锁的 npm stdio MCP。快照校验原生回执中的 JavaScript 入口、Node 启动参数及锁文件摘要。目录另有依赖图摘要时，快照也核对该摘要，再绑定选中的协议工具。已有同一发行制品新增审核锁时，原生安装器核对旧回执及配置块的摘要，再替换对应的受管配置。

Creator 复用原生安装器准备已审查的 GitHub Node MCP。装配时核对固定源码、原生安装回执、Node 或固定 `tsx` 启动参数，以及适用的本地 npm 依赖锁。Agent 连接时从 MCP 服务获取并注册所选工具。

Creator 也能准备从已审核的固定 GitHub 提交构建的 Python stdio MCP。它复用原生安装器的依赖核验和回执，核对 DSH 启动配置摘要，记录自有虚拟环境的解释器和配置文件摘要，再将选中的协议工具绑定到 Agent。

直接从 Python 源码启动的 MCP 以固定 Git 提交和源码目录摘要为安装身份。Creator 核对原生回执里的模块、启动参数和选中的协议工具，并在准备、Bundle 校验和连接时复核源码目录。

已审核的公开 HTTPS MCP 可沿同一路径准备。回执绑定目录中的端点和选定工具，Agent 显式连接后通过原生 DSH 客户端发现工具。远端服务的可用性由实际连接确认。

原生安装器按固定提交获取 Skill，逐文件下载时保留 `references/` 和 `assets/` 中的资料，约定的批量数据与模型目录按原有规则处理。Creator 从原生安装回执导入 Skill，逐文件核对 SHA-256。`SKILL.md` 必须是 UTF-8 文本。图像、PDF、Office 模板等附件按原始字节打包。便携包限制单个 Skill 为 12 MiB，整包为 16 MiB，并沿用原生安装器的文件数上限。Git 和 npm 忽略文件，以及常用的本地凭据配置文件不进入便携包。

MATLAB 的 Deep Learning、Image Processing、Medical Imaging 和 Wavelet Skill 从随独立发行包提供的固定归档直接安装，归档和 Bundle 均保留上游授权文件。工作台可以从这四个 Entry 的旧待审阅记录重新准备。执行 Skill 中的 MATLAB 示例仍由本机 MATLAB 及相应 Toolbox 提供。

Creator 通过 `med_cli` 在当前工作台的组件目录内准备已审核的 CLI。原生安装器写回独立启动器并保留用户 PATH。工作台核对原生回执、启动器和目标文件，返回本机绝对路径。执行沿用当前 DSH Profile 的原生命令权限。

OmicsClaw `0.1.2` 的两个交互入口使用上游运行清单声明的终端和客户端依赖。安装器核对固定源码，检查交互入口和终端模块是否可加载。发送消息时由使用者配置模型。原有受管启动器可依据安装回执迁移。

**创造组件。** `create` 统一承接需求调研、本地文档与 Europe PMC 开放全文，共用草稿、审阅、登记与准入。用需求生成组件时调用 Entry 服务：用 `pnpm run entry:serve` 启动，用 `metaharness edit api configure entry-service` 配置地址。从论文生成时使用 `metaharness setup` 配置的模型。新 Entry 先作为 Candidate 登记。只有实际安装、独立宿主行为检查与完整 Agent 集成检查全部通过后，Entry 才晋级为 Formal。

安装已验收的论文插件只需要固定的 Formal 制品、兼容的本地 DSH CLI 和 SDK，以及明确命名的 Profile。安装器执行制品自测并验证原生装配，无需设置生成模型。工作台在自己的 `paper-profile-home` 下执行该操作。

**Meta Harness。** `metaharness` 以单个声明描述任务所需的环境与机制组件。装配时安装全部选项，并生成 Bundle 与命名 Profile。运行记录真实事件并独立评分。反馈可修订声明或排除失败版本。声明、配置与证据按摘要固定。

声明带 `dsh.preset` 并使用 `in-process` 模式时，装配以该修订导出可安装的 Bundle，任务指令及已支持的 Formal 组件写入 Agent 作用域。接收 Profile 通过原生插件管理器安装 Bundle，再按 Preset ID 创建会话。导出回执绑定声明和 Bundle 摘要，宿主负责安装与试用记录。

`check --scope metaharness` 在临时 Profile 中复用原生安装、Preset 选择和确定性 Agent 回合做基础检查。指定 Preset Harness ID 时，试跑记录单独保存并绑定当前声明与 Bundle。每条试跑链最多五轮，只有当前修订通过后才写入 `trial-ready`。

**质量评估。** `evaluate` 调用固定版本的质检引擎包，版本与哈希见 `data/evaluation-kit.json`。评估覆盖风险披露、文档完整度、接口一致性、可维护性、成本意识与医学相关性六个维度，输出带理由和证据的质量卡。引擎包的构建配方位于 `integrations/qc-kit/`。

## 信任与验证边界

- 每个来源固定到完整的不可变 revision；分支与 tag 不作为目录身份。
- 固定来源 Skill 的清单修补记录在 `data/sources/skill-manifest-repairs.json`。安装时核对仓库、提交、清单路径和输入摘要，只在安装副本的 YAML 声明内应用编辑，并校验输出摘要。
- 历史源码缺少动态版本元数据时，只有具备固定来源和版本证据的组件才可补充构建版本。Scanpy 安装器核对 vendored 提交、子路径、安装清单、打包源码、构建配置和许可文件，再在构建副本中添加 Hatch VCS 回退版本。适配清单记录本地版本和对应上游提交，回执绑定适配摘要并核验实际安装版本。
- 固定 Apple Health 默认路由的 Windows 构建核对原安装清单和 MCP 路由文件，将未启用的 chDB 依赖按平台条件声明。ClickHouse 使用挂载该路由的固定源码和独立依赖约束，原生 Windows 预检会报告上游 `chdb-core` 缺少该平台的发行制品。
- Python 源码安装把目标项目、选中的可选依赖组、本地项目和兼容约束交给同一次 pip 解析。发现遗漏的本地项目后重试时保留原有依赖选择，安装完成后继续用 `pip check` 核验环境。
- Medical MCPs 的固定源码在安装副本中适配 GWAS Catalog REST API v2 和 Pathway Commons 图查询。CLI 和原生 MCP 共用适配。GWAS 保留参数名、分页和旧集合键。Pathway Commons 图查询接收单个或多个标识符，并按请求格式读取 JSON-LD 或文本。工作台可免密钥准备这些工具。适配摘要绑定 Provider，升级时安装器核对旧安装回执和挂载内容，再更新受管入口。
- Multiomics 的固定来源在非 Windows 平台声明 `rpy2`。安装计划列出本地 R 前提，在上游依赖范围内为已核对的 R 系列选择兼容版本。安装和复用环境时均从 Python 实际初始化 R 并求值。
- 已审核并获准再分发的固定 Skill 源码可随发行包提供。`data/sources/skill-archives.json` 记录仓库、完整提交、可选子目录和 ZIP 的 SHA-256。安装器匹配来源、校验摘要，按正常 Skill 路径审计并保留上游授权文件。
- Data Analysis 的 Entry 来源字段记录最初发现的提交。安装目标显式固定到 MIT 归档对应的提交 `cdf76d3b94fd3dfe5ea55283b733bf4513313cc0`，复用同一套核心指令和分析配置。 [固定版本许可证](https://github.com/mdbabumiamssm/LLMs-Universal-Life-Science-and-Clinical-Skills-/blob/cdf76d3b94fd3dfe5ea55283b733bf4513313cc0/LICENSE)
- 来源审阅、安装验证、运行时验证与科学有效性是相互独立的状态，只记录实际完成的那一项。
- 安装路线和运行验收独立记录。`reviewed-install-routes.json` 可以为同一条目登记已审核的目录安装目标，同时保留历史回退路线。验收记录缺失而回到 Candidate 时，已选的固定安装目标仍可在显式审阅后使用。重算保留当前目录中仍有效的旧 CLI Entry ID 迁移提示。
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
| `npm run release:standalone -- --out DIR` | 构建工作台 standalone 包和同名 `.tgz.sha256` 校验文件 |
| `node scripts/smoke-standalone-package.mjs DIR --require-checksum` | CI 强制核对文件名和 SHA-256，再在无宿主、无配置的环境中解包并执行 CLI。检查缺少校验文件的旧包时可省略 `--require-checksum`。 |
| `pnpm run release:prepare` | 生成离线生态发行目录 |
| `pnpm run entry:serve` | 启动本地 Entry 服务 |

CI（`.github/workflows/ci.yml`）在 Linux、Windows、macOS 上依次执行类型检查、构建、目录校验、standalone 打包与冒烟测试。

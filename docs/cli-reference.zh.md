<!-- LOCKED: false -->

# CLI 操作参考

日常使用先读 [CLI 使用指南](../CLI.zh.md)。本页保留装配、脚本调用与维护细节。

首次使用从[CLI 安装](../docs/ecosystem-release.zh.md#安装-cli)开始，执行任务再按[Meta Harness 指南](../README.metaharness.zh.md)配置独立 DSH SDK。该流程维护单个 `metaharness.yaml`；插件内的对话式医学创造见[智能体工作台](../docs/ecosystem-release.zh.md#安装智能体工作台)。

以下命令均以 `sagemed-cli` 开头；`dsh-med` 与 `biomed-forge` 仅保留为兼容入口。

创造组件使用 `sagemed-cli create draft "组件需求"`、`create draft --paper paper.pdf` 或 `create draft "任务" --search-papers`。

## 单声明 Harness 的完整命令链

常用入口：`sagemed-cli metaharness "你的任务"`。长任务可用 `sagemed-cli metaharness --prompt-file task.md`，默认在当前目录执行。


| 环节 | 命令 | 关键约束 |
|---|---|---|
| 部署 | `metaharness setup` | 固定 DSH 版本，保存模型环境变量名和常驻 med_cli |
| 主 Agent | `metaharness "任务"` | 真实 DSH 主会话，自主调用下列接口 |
| 指引 | `metaharness guidance` | 机制范围、组件审阅和反馈要求 |
| 新建 | `metaharness generate --id ID --query TEXT [--entry ENTRY_ID] [--preset ID]` | 本地生成声明。指定 Preset 时，后续装配导出供工作台安装的 Bundle |
| 复用与查看 | `metaharness list`、`show --id ID --section review` | 从统一目录读取，show 也可读取 task/environment/mechanisms |
| 修改 | `metaharness edit --id ID --revision N --patch FILE --reason TEXT` | 保留不可变历史，执行前需要完整 review |
| 选择组件 | 同一 edit 使用 `--add-entry ID / --remove-entry ID` | 按组件 role 放入环境或机制，不能在补丁中伪造来源 |
| 装配 | `metaharness assemble --id ID` | 生成 Bundle/Profile 或 [导出原生 Preset Bundle](metaharness-reference.zh.md#导出-preset-到青囊工作台) |
| Preset 试跑 | `check --scope metaharness --id ID [--runtime DIR]` | 验证当前修订在临时 Profile 中的真实会话，最多五轮，通过为 `trial-ready` |
| 执行 | `metaharness run --id ID --prompt-file FILE --cwd DIR` | 检查声明、配置和评估，保存子会话证据 |
| 反馈 | `metaharness feedback --id ID --run-id RUN --outcome pass --evidence TEXT --improvement TEXT --decision-file FILE` | 必须依据实际质量与效率选择 revise 或 stop |
| 关联重跑 | `metaharness run --id ID --after-run RUN` | 要求之前 revise、实际修改、重新评估和装配，最多一轮 |

修改参数不必生成插件。替换控制算法等实现时，先用 `create draft --paper FILE --role orchestration --replaces PACKAGE` 提供兼容组件，准入后通过 `--add-entry` 选择。`feedback` 只记录和校验决策，主 Agent 继续调用编辑与执行命令才会发生迭代。

日常入口为 search、inspect、neighbors、create、metaharness 和 evaluate。`--help` 展示这些入口；`--help-all` 展示高级功能、完整参数与维护开发入口。

首次了解功能分类、典型流程及当前边界，可先阅读 [最新 CLI 特性](../CLI-FEATURES.zh.md)。

新增单声明流程见 [从零指南](../README.metaharness.zh.md)。能力检索统一用 `search`，Harness 列表与查看用 `metaharness list`、`metaharness show --id ID`，能力接入用 `metaharness edit --add-entry ID`。

| 序号 | 功能 | 推荐入口 | 对应原有能力 |
|---|---|---|---|
| 1 | 搜索能力 | `search export`、`search QUERY` | 全量导出与统一能力检索 |
| 3 | 编辑 Entry | `metaharness edit` | 用户集合登记、query 调研/确认/API 生产，以及版本绑定的展示修改和搜索排除 |
| 2 | 查看关系 | `neighbors ID --mode MODE` | 默认 dependencies；使用 --depth 展开依赖图，另保留上下游、替代、互补与关系详情 |
| 3 | 管理与执行 Harness | `metaharness generate/show/list/edit/assemble/run` | 保存单一声明并装配 DSH |
| 4 | 查看详情 | `inspect ID`、`inspect --api [NAME]` | 查看 Entry、材料与 API 信息 |

## 搜索能力

普通 search 只返回统一 Formal Entry 集合，包含准入后的论文组件。

search 自动从前 5 个直接命中项补充一层 neighbors 上游、下游和替代候选，去重排序后统一受 limit 限制。关联项遵守相同的 Formal、来源、类型与排除条件。`match.neighbors` 保留种子和匹配依据，供进一步核对。queryId 对应合并后的候选集合。

搜索本地已登记的 Entry，按相关度返回匹配结果。日常用法：

```bash
sagemed-cli search "需求"
```

| 参数 | 作用 | 取值与默认 |
|---|---|---|
| `--type TYPE` | 能力类型 | skill/cli/mcp/dsh-plugin，可逗号分隔；同时过滤论文插件 |
| `--source SOURCE` | Entry 来源 | native/added；指定时只检索对应 Entry，省略时也搜索论文插件 |
| `--limit N` | 统一结果的最高数量 | 1–50，默认50 |

native 是原有目录，added 是后续已登记的新增或补录。add 生成的候选经用户确认登记后进入 added，晋级 Formal 后才参与 search。

例如 limit 10 表示只保留相关度最高的 10 个 Entry；不足 10 个时全部返回。输出、查询记录和后续装配使用同一个受限集合。

```bash
sagemed-cli search "PubMed 文献检索" --type mcp --limit 10
sagemed-cli search "周病例采集" --source added
```

终端显示可读结果。程序调用返回 `queryId`、`total`、`entries`，对应同一候选集合。使用所选 Entry 的 ID 生成或编辑 Harness。

`sagemed-cli search export` 将全部已登记 Entry 导出到包内 `runs/search/all-entries/`，包含 Candidate 和搜索排除状态，不受普通检索的 Formal 范围或数量上限影响。

### 配置 PubMed MCP

`chrismannina/pubmed-mcp` 的 `1.0.0` 入口使用 `PUBMED_EMAIL` 作为 NCBI E-utilities 的联系邮箱。`PUBMED_API_KEY` 可选。工作台可先准备 CLI 启动器，执行时从当前进程读取邮箱。MCP 在组件设置填写邮箱后继续准备。 [NCBI 使用要求](https://www.ncbi.nlm.nih.gov/sites/books/NBK25499/)

### 配置本地 AACT MCP

在同一台 Unix 系统提供已导入所需 AACT 数据的 PostgreSQL `aact` 数据库，以及允许当前用户通过 `peer` 认证的只读角色。`AACT_DB_SOCKET_DIR` 填写端口 5432 的 Unix 套接字所在目录的绝对路径。`AACT_DB_USER` 可选，默认取当前操作系统用户名。青囊在组件设置读取同名字段。

```bash
export AACT_DB_SOCKET_DIR=/var/run/postgresql
sagemed-cli install mcp:navisbio/aact_clinicaltrials_mcp/database_info
```

CLI 入口 `mcp-server-aact-local` 可先准备，再从调用环境读取上述配置。连接托管服务时选用原始的 `pypi:mcp-server-aact@0.5.0` 目标并提供 `DB_USER` 和 `DB_PASSWORD`。[PostgreSQL peer 认证](https://www.postgresql.org/docs/current/auth-peer.html)

### 安装 BioMCP TS 分析工具

按 Entry ID 安装时，安装器会启用该工具对应的 Biowasm 或 R 模式。R 安装会下载并校验固定的 WebR 镜像，后续默认读取本地镜像。Biowasm 读取宿主文件时，请设置 `ANALYSIS_BIOWASM_DATA_DIR` 为允许访问的路径。镜像和缓存可在组件设置中按需覆盖。[固定 WebR 制品](https://github.com/yeyuan98/biomcp-ts/releases/expanded_assets/v1.5.0)

```bash
sagemed-cli install mcp:yeyuan98/biomcp-ts/analysis_bed_op
sagemed-cli install mcp:yeyuan98/biomcp-ts/analysis_r_session_info
```

### 安装 Apple Health XML 工具

选中 `get_xml_structure`、`search_xml_content` 或 `get_xml_by_type` 时，安装器启动固定版本的 XML 路由。安装阶段可以直接准备。调用时由运行 MCP 的进程从 `RAW_XML_PATH` 读取 XML 文件的绝对路径，青囊用户可在组件设置填写该字段。 [固定 XML 路径声明](https://github.com/the-momentum/apple-health-mcp-server/blob/638e05a2451a6fb6e5e619e9f49a3052e0e99985/app/services/health/direct_xml.py)

```bash
export RAW_XML_PATH=/absolute/path/export.xml
sagemed-cli install mcp:the-momentum/apple-health-mcp-server/get_xml_structure
```

### 安装 Apple Health DuckDB 工具

DuckDB 工具可直接安装和完成协议发现。实际查询时，请在青囊组件设置填写 `DUCKDB_FILENAME`，或在运行 DSH 的终端设置同名环境变量。路径指向已有的本地 DuckDB 文件。查询以只读方式打开文件。

```bash
sagemed-cli install mcp:the-momentum/apple-health-mcp-server/search_health_records_duckdb
export DUCKDB_FILENAME=/absolute/path/applehealth.duckdb
```

### 安装 Apple Health ClickHouse 工具

ClickHouse 工具需要 Python 3.13 或更高版本，可直接安装和完成协议发现。查询前在青囊组件设置填写 `CH_DIRNAME`，或在运行 DSH 的终端设置同名变量。路径指向已有的本地 chDB 目录，查询结束后会关闭连接。原生 Windows 缺少固定的 `chdb-core` 制品，Windows 主机可以使用 WSL2 启动 Linux 版。 [固定源码的 Python 要求](https://github.com/the-momentum/apple-health-mcp-server/blob/3c6bf3aba687c8d02284ab8eae41b6a1e74289c9/pyproject.toml) · [固定 chDB 制品](https://pypi.org/project/chdb-core/26.11.1/#files)

```bash
sagemed-cli install mcp:the-momentum/apple-health-mcp-server/search_health_records_ch
export CH_DIRNAME=/absolute/path/applehealth.chdb
```

### 安装 Apple Health Elasticsearch 工具

Elasticsearch 工具可直接安装和发现。查询时通过 HTTP 连接已有索引。青囊用户可在组件设置填写 `ES_HOST`、`ES_PORT` 和 `ES_INDEX`，在终端使用 DSH 时可设置同名环境变量。服务需要认证时按上游方式提供 `ES_USER` 和 `ES_PASSWORD`。 [固定客户端的连接方式](https://github.com/the-momentum/apple-health-mcp-server/blob/638e05a2451a6fb6e5e619e9f49a3052e0e99985/app/services/es_client.py)

```bash
sagemed-cli install mcp:the-momentum/apple-health-mcp-server/search_health_records_es
export ES_HOST=localhost ES_PORT=9200 ES_INDEX=apple_health_data
```

### 配置 DICOM MCP

DICOM MCP `0.1.1` 通过 `DICOM_MCP_CONFIG_PATH` 读取运行机器上的 YAML 文件。使用已解析的绝对路径，文件须为普通文件，大小不超过 1 MiB。工作台在组件准备页面填写同名字段后继续。原生 CLI 可在当前终端设置环境变量后安装。

```bash
export DICOM_MCP_CONFIG_PATH=/absolute/path/dicom.yml
sagemed-cli install mcp:christianhinge/dicom-mcp/list_dicom_nodes
```

YAML 中的节点和 AE Title 按上游格式配置。配置文件由运行 MCP 的机器提供。实际查询与传输需要已配置、已获授权的 DICOM 节点。[固定版本的配置说明](https://github.com/ChristianHinge/dicom-mcp/tree/88834d094512466e08dcc76661eb27f533cfcda8)

### 配置 DeepCell MCP

DeepCell MCP `0.2.0` 使用本机 Python 3.10。安装器从 `PATH` 选择符合固定源码要求的版本，也可通过 `DSH_MED_PYTHON` 指定 Python 3.10 解释器的绝对路径。在组件设置或当前终端提供可写的本地目录 `DEEPCELL_OUTPUT_DIR`。上游默认启用 `DEEPCELL_DRY_RUN`，配置为 `false` 时实际处理输入文件。[固定版本的 Python 与配置说明](https://github.com/lynnlangit/precision-medicine-mcp/tree/52394602b442f25808b5c6f96d7be1029d1cbf04/servers/mcp-deepcell#installation)

### 配置 Deep Research MCP

在运行 DSH 的机器上启动固定版 u14app Deep Research `0.11.1`，并在服务端设置模型和搜索引擎。免密钥部署可使用本机 Ollama 与 SearXNG。组件设置中的 `DEEP_RESEARCH_MCP_URL` 使用该服务实际的回环地址和 `/api/mcp` 路径，再继续准备所选工具。换端口后可保存新地址并重连。 [固定版本的部署和 MCP 配置](https://github.com/u14app/deep-research/blob/4a211edd9face54d0786ecf73e69ce5257627e20/README.md#model-context-protocol-mcp-server)

原生 CLI 从终端读取同名变量，验证服务握手和所选工具后写入 DSH 配置。

```bash
export DEEP_RESEARCH_MCP_URL=http://127.0.0.1:3000/api/mcp
sagemed-cli metaharness install mcp:u14app/deep-research/write-research-plan
```

### 配置 FHIR Hydrant

FHIR Hydrant `0.17.3` 使用 Node.js 24 或更高版本。工作台中的 MCP 组件需要 `FHIR_SERVER_URL` 和 `FHIR_AUTH`。连接免认证的测试服务时填写 `none`，连接 SMART 服务时按上游要求填写认证字段。术语工具还需 `FHIR_TERMINOLOGY_BASE_URL`，Bundle 工具还需 `FHIR_BUNDLE_CAPABILITIES` 和服务公告的对应交互。工作台准备出的 CLI 启动器从调用进程读取配置。[固定版本的配置说明](https://github.com/faulkj/fhirhydrant/blob/1a2437691e3bfc676d343ab669cd386c5b0dc492/README.md#quick-start)

原生 MCP 安装也可从终端设置服务地址，安装后由 DSH 读取全局 MCP 配置。

```bash
export FHIR_SERVER_URL=http://127.0.0.1:8080/fhir
export FHIR_AUTH=none
sagemed-cli install mcp:faulkj/fhirhydrant/capabilities
```

### 配置 Firecrawl MCP

`firecrawl_search` 可走 Firecrawl 的匿名搜索，服务端会检查访问资格与配额。也可在工作台填写 `FIRECRAWL_API_URL`，连接已有的 Firecrawl API 服务。论文检索、论文详情、引用扩展、全文段落和搜索反馈都需要提供支持对应操作的 API 地址。使用 Firecrawl Cloud 时，按服务要求在组件设置中填写 `FIRECRAWL_API_KEY`。 [固定版本配置说明](https://github.com/firecrawl/firecrawl-mcp-server/blob/9ff895a3cae56fe700c1f0de909be9605145a639/README.md) · [自托管功能范围](https://docs.firecrawl.dev/contributing/open-source-or-cloud)

```bash
sagemed-cli metaharness install mcp:firecrawl/firecrawl-mcp-server/firecrawl_search
```

## create 从需求、论文或仓库创造组件

`create` 共用 Entry 草稿、准入和 DSH 安装器。自然语言需求优先复用已有 Formal Entry（单个合适项复用原 ID，多成员可生成组合 Skill）；能力不足时，若配置了 `entry-service` 则走服务调研，未配置时默认使用本地模型结合 Europe PMC / GitHub 公开只读检索兜底（加 `--offline` 仅查本地目录）。文档/仓库路线使用 `metaharness setup` 配置的模型和 DSH 运行时。 [DSH 与模型配置](metaharness-reference.zh.md#4-配置模型与永久插件)

| 子命令 | 输入 | 输出 |
|---|---|---|
| `create "需求"` / `create draft` | 自然语言需求，或 `--from <FILE\|PMC_ID\|URL>`（兼容 `--paper` / `--pmcid`）、`--search-papers`、`--offline`。 | `draft.draftId`、`review.digest`、材料、候选与后续动作。只有摘要时返回 `materials-required`。 |
| `create review` | `--draft ID` | 当前结果、源码材料与审阅摘要。 |
| `create revise` | `--draft ID --feedback TEXT` | 继承冻结材料的子草稿 ID 和新审阅摘要。 |
| `create build` | `--draft ID --accept DIGEST [--checks FILE] [--repair]` | 生产结果或登记结果，逐 Entry 验收状态、`ready` 和已验收论文插件的制品及报告。 |
| `create history` | `[ID]` | 会话列表或历轮素材、反馈与状态。 |

```bash
sagemed-cli create "找一个可提取论文结果表格的组件"
sagemed-cli create "从这篇论文提取医学证据抽取方法" --from ./method.pdf
sagemed-cli create "按这篇开放论文提取方法" --from PMC7094941
sagemed-cli create "参考这个仓库封装组件" --from https://github.com/org/repo
sagemed-cli create "寻找可复用的上下文压缩机制" --search-papers --role contextMemory --new-plugin
sagemed-cli create review --draft DRAFT_ID
sagemed-cli create build --draft DRAFT_ID --accept REVIEW_DIGEST --checks ./independent.mjs --repair
sagemed-cli search FORMAL_ENTRY_ID
sagemed-cli install FORMAL_ENTRY_ID --profile paper-demo
```

`install ENTRY_ID --profile NAME` 使用本地 DSH CLI 和兼容 SDK 验证并安装已验收的论文插件。可使用 `metaharness setup` 配置的运行时，或通过 `DSH_FORGE_DSH_ENTRY` 指定 DSH CLI。迁移论文插件时，用 `DSH_MED_FORMAL_INVENTORY` 指定[完整 Formal 集合](../data/formal-inventory/README.md)。

`--from` 可自动识别本地 PDF/文本文件、PMCID（如 `PMC7094941`）、GitHub 仓库 URL 或公开 HTTPS 文档，最多支持六份材料（`--paper` / `--pmcid` 保留兼容）。自动检索可用 `--search-query` 指定检索式，随后读取首份可用的开放全文。文档默认按执行编排、上下文与记忆、权限治理、评价反馈四维判断原文依据并生成组件。指定 `--role` 可集中到单个角色，也可加 `--new-plugin` 明确生成新的实现。提供 `--module` 和 `--tests` 可直接导入已有实现。 `--self-checks` 将附加的 Node 自测随单角色插件打包。 [从文档扩充生态](metaharness-reference.zh.md#8-从论文或其他-pdf-扩充生态)

`build` 使用当前 `review.digest`。`phase=produce` 确认冻结的生产材料，产出后再用新摘要审阅实际 Entry。`phase=add` 采纳组件并执行准入。新 Entry 先登记为 Candidate。生成的 Plugin、Skill 和本地 MCP 通过安装、独立宿主行为和完整 Agent 集成检查后才能进入 Formal。独立 ESM 文件用 `create build --checks` 或 `sagemed-cli check --scope entry --id ENTRY_ID --checks FILE` 绑定，须导出 `runtimeCheck` 和 `integrationCheck`。复查时可省略 `--checks` 复用已绑定文件。 `completed` 表示已登记或复用，`ready` 表示已通过对应准入。 [独立验收示例](../examples/metaharness/context/independent.mjs)

`create draft --draft ID` 续接已保存草稿。需要终端对话时添加 `--interactive`，用 y 采纳、n 提交意见、q 退出。脚本按 `nextActions` 处理。等待审阅、缺材料或准入失败时退出 2，正式通过退出 0，执行或输入错误退出 1。 `review` 与 `history` 读取保存的内容。

`--from` 与 `--search-papers` 生成的论文 Plugin 草稿共用 `build --repair`。在 `create review` 中选择 `nextActions` 的 `accept-with-repair`，在 `args` 末尾追加已审阅的独立检查文件路径。手动运行时提供 `--checks FILE --repair`。每个 Plugin 默认最多修复五轮，`--repair-rounds N` 接受 1–5。每轮只替换实现，沿用材料、自测和独立验收。准入通过后，`entryIds` 和后续检查动作指向最终通过的 Entry。 [真实修复 Demo](../examples/metaharness/README.md#create-自动修复-demo)

### 配置 Skill 所需的 API

生成的 Skill 会说明 API 类型、地址、认证和配置命令。配置只保存环境变量名，不保存密钥值。

```bash
sagemed-cli metaharness edit api configure entry-service --base-url http://127.0.0.1:8093 --public
sagemed-cli metaharness edit api configure example --base-url https://api.example.org/v1 --key-env EXAMPLE_API_KEY
sagemed-cli inspect --api example
sagemed-cli metaharness edit api remove example
```

第一条是本机 Entry 服务的配置，使用前需按[服务说明](../services/entry-production/README.md)部署。example 是接口配置格式，须替换为真实服务。公开接口无需密钥，受限接口凭据必须存在于调用进程环境中。`create draft --paper` 使用 setup 配置的模型与 DSH 检查，无需另配论文生成服务。已有组件的单声明流程也不要求 Entry 服务。

### 组装多个 Entry 为新 Entry

组合由 `create draft` 的需求流程生成。用自然语言描述用途和需要的能力，DeepSeek 选择对需求有具体贡献的真实 Entry，并展示已覆盖内容和缺口；用户确认后，单成员复用原 ID，多成员才生成组合 Skill，已有相同组合复用。成员版本变化后须重新核对；组合本身不授予执行资格，也不证明业务效果。

### 编辑与目录维护

```bash
sagemed-cli metaharness edit update '<Entry ID>'
sagemed-cli metaharness edit update '<Entry ID>' --description '补充用途说明'
sagemed-cli metaharness edit exclude '<Entry ID>'
sagemed-cli metaharness edit restore '<Entry ID>'
sagemed-cli inspect --section edits
sagemed-cli catalog promote --api-url http://127.0.0.1:8093 --id '<产物ID>'
sagemed-cli catalog recover --scope intake --workspace workspace.json --apply
```

update 只带 ID 时只读显示与搜索一致的当前 name、description、tags，包括已生效的本地修改。提供字段参数才修改；修改、exclude/restore 直接生效，系统自动记录操作原因。tags 使用逗号分隔，空字符串清空标签。修改仅影响展示与搜索排除状态，来源和审核资格保持。目录维护使用 catalog。

## neighbors：查看关系

```bash
sagemed-cli neighbors '<Entry ID>'
sagemed-cli neighbors '<Entry ID>' --mode producers --limit 10
sagemed-cli neighbors '<Entry ID>' --depth 2
```

| mode | 作用 |
|---|---|
| dependencies | 依赖与资源要求；默认模式 |
| producers | 能提供当前 Entry 输入的上游候选 |
| consumers | 能使用当前 Entry 输出的下游候选 |
| alternatives | 任务相同的替代候选 |
| complements | 上游与下游候选的合集 |
| relations | 已有关系、来源及配套概览 |

公开参数只保留三个：

| 参数 | 作用与范围 |
|---|---|
| `--mode MODE` | 关系类型；默认 dependencies |
| `--depth N` | 依赖展开层数；1–3，默认 1，仅 dependencies 可用 |
| `--limit N` | 本次结果数量上限；1–50，默认 50 |

limit 限制本次返回的结果总数，不是每页条数。程序自动处理内部分页和分片，每条返回记录保持完整。relations 返回固定概览，不接 depth/limit。

输入输出匹配和任务相同只提供候选关系，具体接口与运行资格须在装配时核对。普通帮助、完整帮助和本页均只展示以上三个参数。

## 从旧版 plan/build 迁移

`metaharness plan` 和 `metaharness build` 已移除。直接输入 `sagemed-cli metaharness "任务"` 可由 Agent 检索、组合并执行。手动选集时，把 `search` 返回的 `entries[].id` 传给 `metaharness generate --id ID --query TEXT --entry ENTRY_ID`，再用 `metaharness assemble --id ID` 装配。更新既有声明时，按[单声明命令链](#单声明-harness-的完整命令链)使用 `metaharness edit --add-entry ENTRY_ID`。

保存选集和运行设置后，用 `metaharness run --id ID` 执行该声明。

## 维护与开发

`--help-all` 展开 `catalog rebind/recover/promote`、`forge github/build/verify/ecosystem`；这些操作全部保留。`catalog` 和 `forge` 是独立维护开发入口，不归入 `metaharness edit`；默认 `--help` 仅展示四类日常功能，run/check 放在完整帮助的高级功能中。`read`、`execute`、`runs` 及 `legacy` 保留兼容；原 workflow-context/result/assessment 和 trajectory 也继续可用。`forge verify` 检查组件构建产物，check 检查任务结果。

catalog rebind 仅适用于本地无大型依赖/证据档案的快照：逐条证明 Entry 身份、类型、组件、固定 revision、选择器及语义摘要未变化，再验证全部接口契约和归档组合证明，更新派生绑定。它不重新提取源单位、修改产品清单或授予 QA。默认预览；明确 apply 后在原写入锁内提交，保存原始字节、目标字节与摘要，异常时恢复。发布中图读取阻塞；中断后用 recover 检查摘要并恢复。身份或语义改变、有锁定文件或存在完整证明档案时拒绝此路径，改用原完整重建流程。

## 实现索引


| 文件 | 用途 |
|---|---|
| `src/search/search-cli.ts` | 统一 Entry 检索、分页、来源筛选及固定目录全量导出 |
| `src/authoring/entry-add-draft.ts` | query 调研衔接、冻结材料、多轮草稿及确认后调用原生产 API |
| `src/cli/cli-routing.ts`、`src/dsh-med.ts` | 功能分类、统一帮助及懒加载分派 |
| `src/cli/organized-directory-cli.ts` | 简短查询命令到原目录动作的适配 |
| `src/authoring/entry-edit-cli.ts`、`src/entry/entry-edit-policy.ts` | 原补录/API 适配、展示投影与搜索排除 |
| `src/metaharness/meta-harness-cli.ts`、`src/metaharness/cli.ts` | Meta Harness 路由与单声明命令 |
| `src/cli/installed-tool-cli.ts` | 原已安装工具运行器的薄适配 |
| `src/catalog/catalog-maintenance.ts` | 同源派生绑定维护及恢复 |
| `tests/*cli-organization*`、`tests/entry-edit*`、`tests/meta-harness*`、`tests/installed-tool-cli*`、`tests/catalog-maintenance*` | 新入口和失败边界验证 |

## 独立 CLI 安装目录

在设置 `DSH_HOME` 后使用 `sagemed-cli install ENTRY_ID --no-user-path`，可把 CLI 启动器留在本次安装目录。启动器的绝对路径记录在回执的 `plan.details.shimPath`。工作台的 `med_cli` 使用该模式准备已审核的 CLI，并在 `cliSnapshot.launcherPath` 返回核对后的路径。

## 高级功能

以下命令保留原功能，在完整帮助中展示。

### run：高级执行与运行记录

用 `run "任务"` 或 `run --contract FILE` 预览候选能力。执行合同任务时，指定任务合同、DSH Profile 和证据输出位置。

```bash
sagemed-cli run --contract task-contract.json \
  --install --execute --dsh-profile research --dsh-home /absolute/empty-home \
  --artifact-root /absolute/new-run --evidence-report /absolute/new-run/report.json \
  --evidence-manifest /absolute/new-run/manifest.json --out workflow.json --json
```

工作流按任务合同从组件目录规划能力，在指定的 DSH 环境安装所选 Formal Entry，核对命名 Profile 的配置并生成运行证据。`execute` 也支持这组参数。

单工具调用复用原 08 安装清单、文件摘要检查及执行适配器：

```bash
sagemed-cli run tool --installed-manifest installed-inventory.json \
  --entry '<清单中的 Entry ID>' --args tool-args.json --workdir /absolute/new-tool-run \
  --runtime-root /absolute/agent-layer
```

`--entry` 接受已安装清单中的 Entry ID。`--runtime-root` 指定已构建的 agent-layer，MCP 依赖位置用 `--dsh-node-modules` 指定，环境变量仅通过 `--pass-env NAME,NAME` 显式转发。该路径沿用原 CLI、Skill、stdio MCP 支持边界；Plugin/远程工具的宿主绑定继续由原运行器处理。Skill 读取会返回 guidance，不当作独立业务执行通过。

每次单工具调用保存实际结果或失败记录，并关闭本次连接；文件被替换、卸载或摘要不符时拒绝执行。`taskVerification: not-assessed` 表示还需任务检查。

运行记录入口：

```bash
sagemed-cli run context state.json --json
sagemed-cli run result state.json --json
sagemed-cli run assessment state.json --template
sagemed-cli run trajectory analyze --trace workflow.json --out /absolute/new-analysis --json
```

### check：高级检查

```bash
sagemed-cli check --contract task-contract.json --report report.json \
  --manifest manifest.json --artifact-root /absolute/run --json
```

check 复用原检查核心；scope evidence 使用原证据检查器。程序检查、执行成功、外部评价和交付状态各自记录。

复查用户增量 Entry 使用既有 `check` 的 `entry` 范围，不新增命令：

```bash
# 可选：测试检查代码，不更新准入
sagemed-cli check --scope entry --id ENTRY_ID --checks independent.mjs --diagnostic
# 正式准入仍须重新执行
sagemed-cli check --scope entry --id ENTRY_ID --checks independent.mjs
sagemed-cli check --scope entry --id ENTRY_ID
```

`--id` 可重复，逐项复用原安装器。生成 Plugin、Skill 和本地 MCP 的独立模块导出 `runtimeCheck(ctx, assert, {entryId, role})` 与 `integrationCheck(ctx, assert, {entryId, role, runTask})`，分别验证真实行为和完整 Agent 回合中的组件作用。模块按版本冻结，省略 `--checks` 会复用各项已绑定规则。通过更新 Formal，失败保留 Candidate 与历史报告。批量结果的 `checks` 保留已完成项，`interrupted/retryEntryIds` 标明中断项，后续只重试这些 ID。退出码 0 为全部通过，2 为至少一项未通过或中断，1 为输入或批次前置错误。完整流程见[从零指南 8.4](../docs/metaharness-reference.zh.md#84标准化检查与复查)。

#### Meta Harness 基础检查与试跑

```bash
sagemed-cli check --scope metaharness --runtime "$MED_RUNTIME"
sagemed-cli check --scope metaharness --id HARNESS_ID --runtime "$MED_RUNTIME"
```

省略 `--id` 时以固定归档 Skill 做基础检查，成功返回 `passed`。指定带 Preset 的 Harness 后，每次调用检查当前修订，在临时 DSH Profile 原生安装 Bundle，选择 Preset 并完成确定性模型驱动的真实回合。返回模型可见工具与随包 Skill 的核对结果。有 Skill 时，检查一次实际读取及下一轮模型请求中的工具返回。`--runtime` 可使用 `metaharness setup` 保存的路径。

| 结果 | 处理 |
| --- | --- |
| `trial-ready` | 本轮回执绑定当前通过的声明修订、Bundle 摘要、运行环境和实际会话。从本次回执取 `bundleDirectory` |
| `failed` | 在 Harness 的 `trials/` 中保留回执。根据失败阶段处理环境问题或通过 `edit` 保存修订，再执行检查 |
| `budget-exhausted` | 五次试跑已用完并保留证据。后续检查返回已耗尽的回执 |

首轮计入五轮。正在试跑时其他调用等待同一 Harness 的试跑锁，退出或中断的轮次保留在记录中。通过后再检查会开始新的试跑链。状态用于本地试跑验收，目标 Profile 的实际安装与使用由操作者完成。退出码 0 为基础检查或试跑通过，2 为 Preset 试跑失败或预算耗尽，1 为输入、环境前置或基础检查错误。

### inspect：详情、材料与证据

inspect 是日常功能的最后一项，独立查看单个 Entry、配置、材料和证据。不带参数运行 `sagemed-cli inspect`，先查看所有 section 及用途；带 Entry ID 默认查看 overview，添加 `--section SECTION` 选择内容。

| 命令或模式 | 位置参数 | 专用参数 |
|---|---|---|
| `inspect` | 一个 Entry ID | `--section overview/capabilities/interfaces/interface-sources/materials/configuration` |
| `inspect --material MATERIAL_ID` | 一个 Entry ID | `--start N`、`--length N` |
| `inspect --section edits` | 可选一个 Entry ID | 可选 `--json` |
| `inspect --api` | 可选一个配置 NAME | 可选 `--json` |
| `inspect --evidence` | 一个证据 ID，或两个 Entry/能力 ID | 可选 `--json` |

普通详情和材料读取可用 `--query TASK` / `--task-spec FILE`（二选一）、`--limit N`、`--max-bytes N`、`--next JSON` 和 `--json`。limit 为 1–100，默认 10；max-bytes 为 2048–32768，默认 8192。自带材料使用成对的 `--material-manifest FILE` 与 `--material-root DIR`；这些路径参数只属于 inspect。

默认 overview；section 与 material 互斥，start/length 只用于材料窗口。先列 materials，再读取返回的材料 ID。edits、api、evidence 不接受普通详情的分页和材料参数。API 状态只显示密钥引用。

```bash
sagemed-cli inspect '<Entry ID>'
sagemed-cli inspect '<Entry ID>' --section materials
sagemed-cli inspect '<Entry ID>' --material '<材料 ID>' --start 0 --length 4000
sagemed-cli inspect --api
sagemed-cli inspect --evidence '<证据 ID>'
```

## 组件评估

统一入口为 `sagemed-cli evaluate`：`init DIRECTORY` 创建配置，`check --config FILE` 检查，`run --config FILE` 执行，`package --config FILE` 打包，`convert-paper` 转换论文组件清单。模型调用须显式 `--live`，源码下载须独立 `--fetch-sources`。可选引擎使用 `--kit DIR` 或 `SAGEMED_EVALUATION_KIT`，Python 使用 `--python FILE` 或 `SAGEMED_EVALUATION_PYTHON`。完整运行目前要求 Linux x86_64/Python 3.12。详见 [组件评估指南](../docs/ecosystem-qc.zh.md)。

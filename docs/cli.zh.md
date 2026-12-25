# sagemed-cli 使用指南

[English](cli.md) · 中文

[安装 CLI](install.zh.md#安装-cli)后，按任务选择入口：

| 想做什么 | 命令 |
| --- | --- |
| 找组件 | `sagemed-cli search "任务或关键词"` |
| 看接口、来源和配置 | `sagemed-cli inspect "<entry-id>"` |
| 找依赖、上下游和替代组件 | `sagemed-cli neighbors "<entry-id>"` |
| 安装、三阶段验证与本地修复 | `sagemed-cli install "<entry-id>"` / `install verify` / `install repair` |
| 让 Agent 完成任务 | `sagemed-cli metaharness "任务"` |
| 从需求、论文或仓库创造组件 | `sagemed-cli create "需求"` / `create "需求" --from FILE\|PMC_ID\|URL` |
| 评估组件质量 | `sagemed-cli evaluate run --config run.yaml --live --fetch-sources` |

自然语言任务入口已随 [sagemed-cli 0.2.0](https://www.npmjs.com/package/sagemed-cli/v/0.2.0) 发布到 npm；旧版 0.1.0 用户可按[安装指南](install.zh.md#安装-cli)升级，或继续使用 `sagemed-cli metaharness agent --prompt-file task.md`。运行任务前完成[模型配置](metaharness.zh.md#3-安装固定版本的-dsh)；评估前准备[匹配的评估引擎](evaluate.zh.md#环境与使用)。

## 搜索能力

```bash
sagemed-cli search "PubMed 文献检索" --limit 5
sagemed-cli search "文献检索" --type mcp --limit 10
```

结果给出组件 ID、用途与匹配依据。复制 ID 后可继续查看详情或关系。

| 常用参数 | 作用 |
| --- | --- |
| `--limit N` | 最多返回 1–50 项，默认 50 |
| `--type TYPE` | `skill`、`cli`、`mcp`、`dsh-plugin`，可用逗号组合 |
| `--source SOURCE` | `native` 为原目录，`added` 为后续新增；省略时也检索论文组件 |

关键词检索使用本地目录与元数据，并补充关联候选；只返回已通过准入检查的组件。尚在草稿或候选状态的条目不会进入普通搜索。

## 查看组件

```bash
sagemed-cli inspect "<entry-id>"
sagemed-cli inspect "<entry-id>" --section configuration
sagemed-cli inspect "<entry-id>" --section materials
```

默认查看概览；`configuration` 查看配置要求，`materials` 列出可读取的来源材料。查看本机已配置的服务用 `sagemed-cli inspect --api`。

## 探索关系

```bash
sagemed-cli neighbors "<entry-id>"
sagemed-cli neighbors "<entry-id>" --mode alternatives --limit 5
```

| `--mode` | 查看什么 |
| --- | --- |
| `dependencies` | 依赖与资源要求，默认模式 |
| `producers` / `consumers` | 上游输入提供者 / 下游输出使用者 |
| `alternatives` | 替代候选 |
| `complements` | 配套候选 |
| `relations` | 关系及来源概览 |

依赖可用 `--depth 2` 继续展开，最多 3 层。关联候选仍需按任务核对接口与配置。

## 安装、验证与本地修复

把 Entry 安装到 DSH Profile（统一承接安装、三阶段验证与用户侧双层回执循环修复）：

```bash
sagemed-cli install "<entry-id>" --dry-run                 # 预览计划：来源、目标、验证级别、所需环境变量
sagemed-cli install "<entry-id>"                           # 安装（Stage 1–2）；加 --install-only 跳过启动检查
sagemed-cli install "<entry-id>" --checks ./checks.mjs     # 安装并在隔离 Profile 执行 Stage 3 独立契约与集成回合验证
sagemed-cli install verify "<entry-id>" [--checks FILE]    # 零残留沙箱三阶段验证（通吃官方目录 Entry 与 user/added/*）
sagemed-cli install verify "$ENTRY_A" --id "$ENTRY_B" --jobs 100 --json
sagemed-cli install repair status ["<entry-id>"] [--json]  # 查看系统层与用户层双份回执、信任状态与修复建议
sagemed-cli install repair run "<entry-id>" [--sandbox DIR]# 本地循环修复并恢复 Formal（也可简写为 install "<entry-id>" --repair）
sagemed-cli install --list [--json]                        # 已安装组件、安装路径是否仍在、安装时间
sagemed-cli install --status <installation-id> [--json]    # 单个已安装组件的磁盘回执
sagemed-cli uninstall "<installation-id>"                  # 按 install 输出的 installation-id 卸载
```

安装回执记录四个验证阶段：`installation`（文件/包落地）、`activation`（Skill 目录 / 插件 Profile / CLI 命令激活）、`startup`（启动检查）、`business`（真实调用）。回执只标注实际执行过的阶段，未执行的显示 `unverified`。`install --list` / `--status` 不重新验证，只报告路径是否仍在。

`--jobs N` 只用于相互独立的 `user/added/*` 条目。默认串行，N 可取 1 到 100。传入不同的 ID，CLI 先核对整组 ID 和版本，再逐项运行原安装与验收流程。每个条目使用独立的检查目录，库存逐条加锁写入。若指定 `--checks FILE`，所有条目共用这一份检查，需事先确认适用范围。已绑定不同检查的条目可省略该参数，沿用各自的检查。

内存或文件句柄紧张时暂停发放部分名额，资源恢复后逐步增加。CLI 不会因降并发重复执行安装。`--json` 中的 `concurrency.requested` 与 `peak` 分别给出并发上限与实际在途峰值，`checks` 和 `interrupted` 各自保持输入顺序。官方目录验收不接收 `--jobs`。修复、锁恢复及同一草稿的依赖联验仍按原顺序执行。

批次开始前，CLI 按已选 Python 锁统计本地依赖压缩包的大小。合计达到 256 MiB、文件不全或大小无法确认的安装共用一个名额。等候中的任务不占用并发名额，其他组件可以先验。`concurrency.serializedPython` 仅在有这类任务时返回，表示本批依次运行的 Python 安装数。这个估算只用于调度，实际安装仍逐项验证锁、来源和文件摘要。

`--install-only` 只检查安装阶段。对目录条目执行 `install verify --install-only` 时，`passed=true` 表示安装通过，`ready=false` 表示没有完成启动验收。显式跳过启动不能将 `candidate` 升为 `formal`，也不会因缺少这一步而降级已通过的版本。完整复验请去掉该选项。目录条目已声明必需凭据并支持延期启动时，安装器可按原 QA 规则记录 `requires-credentials`。

`user/added` 入口的 `install verify` 和 `install repair run` 都会在执行前拒绝 `--install-only`。修复沿用原审阅入口和隔离目录，不能临时覆写来源。

如果 CLI 会启动 MCP 服务，预检可列出与固定入口或已审核的替代安装目标匹配的工具。JSON 输出中的字段为 `plan.details.mcpEntryAlternatives`。请按任务选择一个 `mcp:` Entry 并预检，按该工具的要求完成配置。工作台的「核对当前接入」也可打开匹配工具的详情。

组件需要 API Key 时 install 会返回 `configure` 并给出配置指引；用 `sagemed-cli metaharness edit api configure NAME --base-url URL --key-env ENV` 完成配置后重新运行。

## 执行任务

```bash
sagemed-cli metaharness "整理当前目录的肺癌文献，生成带来源的证据表和中文简报"
```

Agent 按任务检索、选择组件，组织装配与执行，并记录结果和反馈。默认使用当前工作目录。任务较长时可用 `sagemed-cli metaharness --prompt-file task.md`。

[配置与使用 Meta Harness](metaharness.zh.md)；在[智能体工作台](install.zh.md#安装智能体工作台)中，直接发送任务消息即可。

用 `sagemed-cli metaharness check` 运行基础闭环检查，加 `--id ID` 试跑当前 Preset 修订。运行时可用 `--runtime DIR` 指定。 [基础检查与五轮试跑](metaharness.zh.md#基础检查与五轮试跑)

## 创造组件

<a id="从-query-调研并新增首选"></a>

```bash
sagemed-cli create "提取论文的研究设计、样本量与主要结论"
sagemed-cli create "从这篇论文提取方法" --from ./paper.pdf
sagemed-cli create "从开放论文提取方法" --from PMC7094941
sagemed-cli create "参考开源仓库封装组件" --from https://github.com/org/repo
sagemed-cli create "从开放论文中提取可执行方法" --search-papers
```

直接输入自然语言需求即可起草（`draft` 可省略），优先检索并复用已有 Formal 能力，存在缺口时自动结合本地模型与公开文献/仓库调研兜底（加 `--offline` 仅查本地目录）。`--from` 自动识别本地 PDF/文本、PMCID 或公开 HTTPS URL（`--paper` / `--pmcid` 保留兼容）。加 `--interactive` 后，终端展示结果，可回复 `y` 采纳、`n` 提出修改意见、`q` 结束；草稿可稍后继续。

论文输入使用已配置的模型与 PDF 读取工具。生成结果保留原文依据，经过审阅与安装检查后接入目录。[论文输入配置](metaharness.zh.md#8-从论文或其他-pdf-扩充生态)

<details>
<summary>查看草稿与继续修改</summary>

```bash
sagemed-cli create history
sagemed-cli create review --draft "<draft-id>"
sagemed-cli create build --draft "<draft-id>" --accept "<review-digest>"
sagemed-cli create revise --draft "<draft-id>" --feedback "补充来源页码与缺失字段检查"
```

用当前草稿 ID 和摘要继续。论文插件可在 `build` 加 `--checks independent.mjs --repair`，通过后用返回的 Formal Entry ID 通过 `sagemed-cli install` 安装到指定 Profile。 [完整命令](cli.zh.md#create-从需求论文或仓库创造组件)

</details>

### 从 Python 仓库生成 CLI

```bash
sagemed-cli create draft "function_name" --type cli --from "https://github.com/OWNER/REPO"
sagemed-cli create review --draft "$DRAFT"
sagemed-cli create build --draft "$DRAFT" --accept "$DIGEST" --checks cases.json
sagemed-cli create review --draft "$DRAFT" --graph
```

**选择入口**　仓库根地址先固定到完整提交，优先检查已声明的命令。没有命令时，`--type auto` 和 `--type cli` 可选择公开同步函数、简单类的公开方法或带 `argparse` 主入口的脚本。可用 `类名.方法名` 指定方法。遇到同名项可用唯一命令名或 `https://github.com/OWNER/REPO/blob/COMMIT/path/tools.py`，其中 `COMMIT` 为 40 位提交。扫描只做静态解析。`repoProbe.pythonScan` 给出文件覆盖情况、发现数量和冻结数量。`repoProbe.pythonIndex` 保留完整的已发现入口及未扫描文件。自动筛选覆盖每批 48 个符号直至所有索引处理完；实际冻结按源码字节预算分批。未冻结项仍可按索引中的路径与名称、使用固定文件地址继续创建。

**核对 Python 入参**　扫描时，CLI 标出必填参数作为函数或对象方法调用的位置。仓库索引的 `inputCalls` 保存参数路径、源码行号及是否嵌套在控制结构内。普通 JSON 无法直接提供回调或服务实例。先核对所选任务会不会执行到该行，再寻找固定仓库里能从普通参数构造该对象的命令。索引会保留全部发现的入口。

仓库树中已经安装的 Python 依赖不作为自动选型的独立入口。扫描根据 `site-packages`、`dist-packages` 和 `pyvenv.cfg` 标识已提交的环境目录，避免将第三方包的内部方法计入项目功能。用户指定固定文件地址时继续沿用原有源码、入口及依赖检查。

若模块导入时就会读取命令行参数，CLI 优先保留原生脚本入口，避免启动脚本提前消费函数封装器的 `--help` 或 `--json`。静态检查覆盖顶层直接解析、直接调用的无参函数和简单类初始化，包括构造器对一层无参实例方法的调用。脚本保留原有参数，安装通过只表示启动帮助可用。执行具体任务前仍要按原仓库说明准备数据、服务和工作目录。

**读取 GitHub**　可通过 `GH_TOKEN` 或 `GITHUB_TOKEN` 配置仓库元数据访问，前者优先。只向指定的 GitHub 元数据接口附加认证。目录树短暂限流时最多尝试三次，等待过长或目录树不可用时，尝试用 Git 只读获取同一提交的目录树。可用 `DSH_MED_REPO_CACHE` 指定本地源码缓存目录，读取时按 Git 对象 ID 校验。请勿将密钥写入 URL、草稿、用例或命令行。仓库扫描在写入缓存、读取缓存和冻结源码时检查常见令牌及私钥标记。命中的文件会被排除，依赖这些文件的入口需等待干净的固定版本。

**安装和调用**　先审阅全部源码、导入和副作用。启动检查会执行已审阅的代码。函数、静态方法、类方法用 `--json '{"x":4}'` 传入命名参数，实例方法例如 `--json '{"init":{"factor":3},"args":{"x":4}}'`。`--json -` 从标准输入读取。调用前核对文件摘要，脚本沿用原参数。

**导入时读取参数**　安装记录用 `pythonProject.importArgumentReaders` 列出导入时解析命令行的依赖模块。若曾审阅的具名函数所在文件本身读取参数，定向复扫核对同一提交、文件摘要和函数签名后，也会记录该入口文件。函数和方法适配器单独解析 `--help` 与 `--json`，被导入的模块只得到程序名。若模块仍要求额外参数，启动检查会失败并保留 candidate。原生脚本继续接收自己的参数。

**函数后面还有批处理脚本**　如果首次安装的 `FileNotFoundError` 位于独立函数之后的模块顶层读文件语句，`create revise --target ID` 可以让 DSH 复核该入口。CLI 从原审阅稿取出单文件源码，静态检查函数是否只用形参、局部变量和受限内置运算。DSH 确认批处理与本目标的交付无关后，子稿保留整份文件和依赖，运行从文件开头到函数末行的原代码。每次启动都核对完整文件、前段摘要和语法树。若函数依赖全局数据、工具、模型、授权或后续初始化，应补齐实际条件。

**共享论文需求的函数验收**　源码审阅和用例设计读取同一份组件任务和输入输出。`dependencies` 表示该函数调用的依赖，`callers` 表示使用它的组件。独立出题人看不到实现、已有结果或复算答案。用例仍需两次独立复算一致，运行时按固定 JSON 逐项核对。公开约定无法确定答案时保留缺口。

只写输出的相对父目录记入 `pythonProject.importOutputDirectories`。适配器仅在临时目录内创建已核对的目录，函数调用前恢复工作目录。导入时打开的日志须有固定父目录和写入模式。相对路径中的变量不能用来创建目录。

**随源码冻结的标签表**　固定提交里的 Python 模块可能在导入时读取类别编号。若源码用 `json.load(open(...))` 初始化模块级常量，路径能从 `Path(__file__)` 静态确定，CLI 会在完整 Git 树中核对同一项目的普通文件。只读取文件主名为 `labels`、`classes`、`categories`、`enums` 或以连字符、下划线加这些词结尾的小型 JSON 标签字典。每入口最多 8 份，每份不超过 16 KiB。它们与模块共用文件数、总大小和摘要校验。安装时检查读取位置，启动时复核文件内容。普通配置文件、密钥、输入数据和动态路径不在此范围。旧稿需要在原提交上重新审阅新增文件，原审批不能直接复用。

**固定输入输出验收**　示例中的 `cases.json` 适用于返回输入三倍的函数。`expected` 是返回 JSON 中 `result` 的值。每份文件允许 1–16 条不同输入，首个失败即停。混合草稿用 `--checks TARGET=cases.json`。

```json
{"schemaVersion":1,"cases":[{"input":{"x":4},"expected":12},{"input":{"x":0},"expected":0}]}
```

用例可选。首次未提供用例时只核对安装和启动，图谱不会生成 `pythonCheck`。已绑定的同版本用例会在复验时重放。用 `install verify "$ENTRY_ID" --checks cases.json` 可明确更新用例。测试应使用非敏感数据，文件在本机保存。`--checks` 适用于生成的 Python 函数和方法，脚本保留原生参数。

**让 DSH 准备用例**　使用已配置的具名 Profile。`auto` 草稿按目标选择入口，单个 `--type cli` 草稿省略 `--target` 和 `TARGET=`。请将下列变量替换为审阅结果中的值，并为新用例选择空路径。

```bash
sagemed-cli create checks --draft "$DRAFT" --target "$TARGET" --out cases.json
# 核对两条输入和两个返回值，再采纳
sagemed-cli create build --draft "$DRAFT" --accept "$DIGEST" --checks "$TARGET=cases.json"
```

DSH 只根据公开接口和功能要求设计正常例和边界例。另两个会话并行按相反顺序计算预期，均看不到实现与实跑输出。CLI 先查参数、已知类型和两例差异。预期无法确定或两次复算不一致时，命令返回缺口，不写入用例文件。实测通过后图谱保存 `pythonCheck`。`pythonVerification` 中的 `formalStartupOnly` 和 `formalWithCases` 分列仅启动和已通过用例的 Python 组件，`failedCases` 统计本轮用例失败的组件。

设计和复算会读取所选函数或方法的完整文档字符串。自动规划时附带与该目标关联、已核实来源的论文原句。若两次复算给出不同答案，反馈按输入的原始顺序标记例号。遇到公开定义不足，先核对文档和原文，再生成新的用例文件。请勿把实跑输出填作预期。

`auto` 构建加 `--defer-unchecked --python-cases` 可暂缓没有用例的函数和方法。请在同一条构建命令中提供所有已审阅的 `--checks`。`--resume` 沿用上次已构建草稿的检查集合和要求。补交新用例时重新执行 `--accept` 并附完整检查集合。普通脚本沿用启动检查。

恢复同一批准草稿时，已通过且入口、版本、独立检查摘要及依赖安装回执一致的目标沿用安装器有效回执。运行资源及 Python 环境等需要按当前配置核验的入口继续实测，受修改影响的目标重新验收。

**本机授权启动和用例配置**　CLI 在启动探测和固定用例中默认不传入宿主服务配置。手动执行已安装的命令时，运行环境由调用方控制。核对来源、入口、副作用和接收方后，可将 `DSH_MED_PYTHON_GRANTS` 指向本机[授权文件](./schemas/paper-python-grants.schema.json)的绝对路径。下面的示例只表示格式，请使用库存中实际的 `entryId` 和 `version`。

```json
{"schemaVersion":1,"entries":[{"entryId":"cli:user/added/0123456789abcdef01234567","version":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","envRefs":["EXAMPLE_API_KEY"]}]}
```

只列已审阅的资源配置名或支持的服务变量名。请通过本机环境提供值。授权严格匹配 ID 和版本，只交给对应 Python 的启动探测和固定用例。依赖安装、模型修复反馈和导出的安装记录不接收这些值。授权后的代码能读取这些变量，务必先审阅。`config.pythonGrantedRefs` 记录名称，接收方须自行授权。启动时缺少配置文件仍需补齐相应文件或修订入口。

**配置用途复核**　对缺少资源的 Python 入口，`create review --draft ID --json` 中的 `resourceReviews` 分开列出配置名首次出现的位置和 `sites` 中的实际语法。`getenv`、`environ.get` 和 `environ[]` 表示直接读取，`environ-write` 表示写入，`module-import` 表示从模块导入同名对象。`fallback` 提醒检查默认参数或回退表达式是否足够，`conversion` 标识直接的 `int` 或 `float` 转换。路径类资源却被当作数值读取时，先看 `numericPathRefs` 和 `reviewNotes`，核对真实用途。写入可能覆盖配置，模块常量也可能不读取环境。源码检查不获取变量值，不改资源声明、授权或通过状态。

**启动时访问相对目录**　若 `--help` 期间出现 `FileNotFoundError`，且相对路径与固定源码失败行的 `open` 字面量一致，CLI 会提示读写方向。读输入时先核对工作目录和数据来源。写输出时检查父目录。两者都应推迟到实际调用。该提示只保留已核对的源码位置，不导出工作目录内的子路径，也不授权读写。

**核对指定的依赖锁**　新建 Python 入口的 `install`、`install verify` 和 `create build` 共用选锁逻辑。有依赖的入口采用 `DSH_MED_PYTHON_WHEEL_LOCK` 后，即使启动失败，验证报告也会记录 `attemptedWheelLockSha256`。它仅用于定位本次环境。自动恢复安装配置仍要求同一入口、同一版本的通过报告。没有收录依赖的入口不会继承这份指定的锁。

**导入依赖时出现属性错误**　当固定源码的单条导入、虚拟环境里的最后一个报错位置及唯一的同名 wheel 都能对应上时，报告标注 `dependency-attribute` 和包版本、Python 版本。先在原环境单独导入，再用满足原约束的已审阅环境对照。保持入口与用例不变，换锁后重新验证。仅凭这个错误无法确定是哪一个版本不兼容。

**启动时缺少模型文件**　如果启动失败行明确读取某个模型文件，且文件名和异常一致，`pythonStartupFile` 可记录 `.pt`、`.pth`、`.ckpt`、`.safetensors` 或 `.onnx` 的裸文件名。CLI 保留候选，提示核对来源、版本、摘要和加载时机。该记录不提供下载权限。只有连接错误时，核对模型版本、访问条件和离线加载方式，不能据此断定缺少哪份权重。

Bubblewrap 已经隔离网络。CLI 仅在隔离探测进程设置 `HF_HUB_OFFLINE=1`、`TRANSFORMERS_OFFLINE=1`、`HF_DATASETS_OFFLINE=1`，让支持这些变量的库直接检查本地资源，避免在启动时反复访问模型站。普通运行环境不变。若模型加载行和离线错误同时出现，安装记录只提示核对资源来源与离线加载方式，跳过远端地址和原始错误内容。

**断网启动时需要小型数据文件**　例如依赖在导入时读取词表。先在固定版本中核对官方文件名、内容摘要和实际缓存变量。把公开文件单独下载到本机目录并校验。让相应的 `*_CACHE_DIR` 指向这个目录的规范绝对路径，在同一条本机授权里同时填写 `envRefs` 和 `cacheFiles`。下面的片段中，`name` 是缓存键，`sha256` 是文件内容摘要，两者用途不同。

```json
{"envRefs":["EXAMPLE_CACHE_DIR"],"cacheFiles":[{"ref":"EXAMPLE_CACHE_DIR","name":"0123456789abcdef0123456789abcdef01234567","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}]}
```

小型缓存键形式仍使用单层的 32、40 或 64 位十六进制文件名。每个小文件不超过 16 MiB，合计不超过 32 MiB。

**离线模型或多文件资源**　当固定源码依赖模型、词表或知识库目录时，可以使用同一份授权中的 `cacheFiles` 逐一声明资源文件。对于嵌套路径或大文件，填写 `type`（model、dataset 或 knowledge-base）、实际字节数 `bytes`、相对路径 `name` 和内容 SHA-256。公开来源还可记录 `source.url` 和完整不可变 `source.revision`。文件必须属于本机已授权的资源或明确的库缓存变量。

下面是一个授权条目的结构示例。实际文件大小、模型标识、摘要、路径和版本均应从固定来源核对。

```json
{
  "entryId": "cli:user/added/0123456789abcdef01234567",
  "version": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "envRefs": ["EXAMPLE_MODEL_CACHE"],
  "cacheFiles": [
    {
      "ref": "EXAMPLE_MODEL_CACHE",
      "name": "encoder/snapshots/0123456789abcdef0123456789abcdef01234567/config.json",
      "type": "model",
      "bytes": 512,
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "source": {
        "url": "https://example.org/encoder/resolve/0123456789abcdef0123456789abcdef01234567/config.json",
        "revision": "0123456789abcdef0123456789abcdef01234567"
      }
    }
  ]
}
```

同一授权最多记录 256 个明示文件。同一资源的文件类型必须一致。相对路径禁止上级路径、符号链接、重复路径和目录逃逸。CLI 每次核对实际复制后的文件大小与 SHA-256，大文件使用流式校验。Linux 隔离探测通过只读挂载使用该快照，原资源目录的其他内容不会进入探测。资源配置名和可复用的文件、摘要、字节数及固定来源保存在 `config.pythonCacheFiles`。接收方按记录准备同一版本并重新授权本机目录。缺少文件、摘要不同或实际启动失败时保留 candidate。

`pythonStartupConfigRefs` 可能来自启动探测，也可能来自首次调用。确认对应变量后，用 `create build --draft "$DRAFT" --resume` 重放原用例。只补配置时，原用例和组件版本保持不变。

**修订仓库源码**　自动草稿出现 `pythonSourceReview` 时可执行 `sagemed-cli create revise --draft "$DRAFT" --target "$TARGET" --feedback "核对缺失的本地导入"`。CLI 对原提交只读补扫，核对原文件摘要、入口、已有依赖声明及补齐情况。DSH 决定采用补扫还是重新规划。子稿按补齐后的文件清单重算命令摘要，保留原引用。审阅新摘要后另行验收，原稿及其结果保持不变。离线时不补扫。

**只补扫，不重新规划**　已有固定提交和源码清单的 auto 草稿若报告缺少本地文件、模块或载入异常，可在上面的命令后追加 `--refresh-source`。一次指定一个生成的 Python CLI。它复用原规划，只读补扫并生成待审子稿，不调用模型。共享同一模块的命令一起更新。如果需要重做其他下游组件、尚未取得完整文件、处于离线模式或没有有效变化，命令停止并说明原因。它不会裁剪函数、自动批准或替换父稿。

**下游 Skill 的处理**　若只有 CLI 标识或版本变化，CLI 会核对原 Skill 的文件摘要、命令、工具权限、步骤与正反例，仅重写固定映射和相应元数据。`bindingRevision` 记录父组件、版本和前后正文摘要。新稿没有继承父稿的通过结论。先验收 CLI，再单独审批、合装和验证 Skill。缺少步骤或证据时会保留缺口。

每个 Python 入口及其导入文件合计最多 2 MiB。较大的单文件可以用完这个额度。对于在模块顶层从 `Path(__file__)` 推得的固定子目录，CLI 只会为明确声明 `mkdir(parents=True, exist_ok=True)` 且不与源码重叠的目录预建空目录。沙盒内程序目录保持只读。

补扫会区分启动必经的导入与仅在特定分支出现的导入，也能收录代码明确读取的小型公开版本文件。条件依赖仍写入清单。如果隔离启动实际缺包，按这个错误准备环境并复验。新文件和导入范围变化都需要审阅。

**只处理未使用的本地导入**　如果上次安装精确定位到固定提交内的具名导入失败，可在修订命令后单独追加 `--omit-unused-imports`。CLI 离线检查原清单的全部 Python 文件，只处理单行、多名称、无别名的导入。提供模块必须能静态核对，缺失的名称在清单中只出现这一次，并且同一行仍有可导入的名称。遇到通配符、反射、动态导出、已引用的名称或不完整清单时保留原稿。该选项和 `--refresh-source` 互斥。

CLI 会为共享该模块的入口生成新版本，展示 `project.importSelection` 中的文件、行号、省略名称和副本摘要。确认新的审阅摘要后重新安装。启动器每次先核对原文件并重算规则，只在本次运行的临时副本中应用变更。原提交、文件摘要、函数签名和既有验收用例都保留。只通过安装启动检查的入口，仍需单独验证业务结果。

| 现象 | 处理 |
|---|---|
| `pythonProject.missing` 列出固定提交中的源码缺口 | 核对包目录、相对导入和文件大小，重新读取并审阅新草稿 |
| `missingPythonModules` 列出缺包 | 将 `DSH_MED_PYTHON_WHEEL_STORE` 指向已审阅的目录，内含 `<名称>/wheel-digests` 或[已导出的 `<SHA256>.txt`](../tests/paper2component/domain_resources/install/pinned_deps/)，或用 `DSH_MED_PYTHON_WHEEL_LOCK` 指定优先使用的唯一锁文件。每行写 `SHA256  wheels/filename.whl`，用两个空格分隔，包含所有配套依赖。隔离安装后执行 `pip check` |
| Python 入口启动失败 | 以最后的异常为准。缺模块时查 `missingPythonModules`，无法导入名称时查 `failedImport`。仓内模块缺失要核对原提交。`--help` 启动检查通常最多 20 秒，使用已审阅的离线依赖锁时最多 60 秒，仍受外层剩余时间限制。超时时检查导入和初始化耗时 |
| 单项补齐后需要更新本轮结果 | `sagemed-cli install verify "$ENTRY_ID"` 重验单项。`sagemed-cli create build --draft "$DRAFT" --resume` 复查上次已确认的原稿、依赖与组合。用 `create history "$DRAFT"` 查看历史终点及证据摘要 |

对已登记的生成组件运行 `sagemed-cli install repair run "$ENTRY_ID" --max-rounds 10`。对已审阅、已构建且内容未变的草稿运行 `sagemed-cli create build --draft "$DRAFT" --resume --repair --repair-rounds 10`。无论以 `--type cli` 还是 `--type auto` 创建，遇到可修复的 Python 依赖问题，`nextActions` 都会提示使用同一条命令。在已确认的验收范围内，按依赖顺序复验下游。首次检查另计。没有可用的新组合、缺少必需配置或验收条件不足时，保留 `candidate` 和具体原因。修复默认使用本地 wheel。显式设置 `DSH_MED_PYTHON_WHEEL_FETCH=pypi` 可在联网修复中按锁向 PyPI 查找缺少的文件。

**上游通过后如何复验调用方**　`--resume` 沿用上一次的目标范围。如果上次只验收上游，查看 `nextActions` 中调用方的 `generate-checks`。核对新稿的命令、版本、依赖锁和验收条件，再按建议路径生成并审阅检查。构建时用本稿的 `--accept`、`--target 调用方` 和 `--defer-unchecked`，同时传入所有需要的 `--checks`。命令绑定变更后，调用方要对当前正文重新检查，并与已核对的上游一起验收。

**续接插件修复**　同一草稿用 `--resume --repair` 时，先核对上次的修复报告摘要、入口、版本和冻结检查。再次安装并执行原稿会消耗一轮重验。已尝试的轮数和本轮已有提案都保留。仅缺运行资源且未执行时不扣重验次数。上次报告和当前草稿不匹配时先核对记录。

**只有安装记录时如何复验**　将 `DSH_MED_PYTHON_WHEEL_STORE` 指向[已审阅的锁目录](../tests/paper2component/domain_resources/install/pinned_deps/)，或用 `DSH_MED_PYTHON_WHEEL_LOCK` 选择单个锁文件。设置 `DSH_MED_PYTHON_WHEEL_FETCH=recorded` 后，`install verify`、`install repair run` 和 `install` 可以按同目录 `wheel-sources.json` 中的固定地址恢复锁定文件。固定来源模式只在临时目录准备 wheel，每次检查仍核对名称、大小、摘要、平台、安装及启动。`DSH_MED_OFFLINE=1` 禁用下载。还需保有对应入口的本地库存和适用的 Python。

遇到明确的接口错误时，在通过筛选的组合中优先换一个未尝试过的包版本。`missingPythonDistribution` 标出缺少元数据的发行包，`pythonStartupConfigRefs` 只列启动报错明确指向的配置名。请结合[候选复测记录](../tests/paper2component/domain_resources/README.md#本轮候选缺口)区分补环境、补资源和修订源码。

Python 入口每次失败都按新证据筛选环境，优先覆盖执行中实际缺少的模块，再看其他直接导入。在同一轮构建或多项复验中，同仓库、提交、子目录和导入根的已验证锁优先。每项仍按自身约束筛选和独立重验。已安装或显式指定的锁可以直接重放。自动修复即使只剩一个方案，CLI 仍将模块、版本、冲突和尝试历史交给 DSH，只接受未试过的锁编号。每轮最多 6 份提案。DSH 不选时保留原配置，记 `declined`。若 `DSH_MED_OFFLINE=1`、未配置 Profile 或 DSH 不可用会保留原配置，记录 `unavailable`。无匹配锁时，查看 `repairHistory[].versionConflicts` 中的声明及实际可见版本，再看 `uncoveredModules` 找出在已检查的兼容组合中没有提供者的导入。目录中的锁仍需配套 wheel 或允许按锁下载。

遇到明确的 CPython ABI 标签时，复用 `install` 的选择逻辑查找本机已有的匹配解释器，优先检查 `DSH_MED_PYTHON`。纯 Python 和 `abi3` 包不单独指定小版本，仍须满足平台标签。

先尝试符合上游声明的整套依赖。若已按 `requirements.txt` 中的精确数字版本安装，实测该直接依赖无法导入所需名称，且符合声明的组合都用过或不适用，`--repair` 才可从已审阅的组合中试该包的其他版本。版本范围、排除项、特定构建、项目元数据和其他包的约束仍生效。显式指定单一锁时只验该锁。原声明随 `pythonProject` 保留，成功后 `config.pythonPinChanges` 列出原声明与实装版本。

查看 `repairHistory` 中的 `issue`、`by`、`from` 和 `to`，对照 `attempts` 中的报告摘要。`pip-check` 记录涉及的发行包、要求和已装版本，`installed=null` 表示未安装。没有新组合可试时查看 `guidance` 和 `repairHistory[].excluded` 的文件、平台、导入、版本和元数据排除数。通过后在同版本库存里保留依赖锁与安装报告。

当多个环境能匹配的导入数量相同，DSH 还能看到各自尚未匹配的模块名（`choices[].unconfirmedImports`，最多 16 个）。若曾发现所需模块分散在不同的锁中，且没有新组合可试，`guidance` 会提示按本次安装观察到的导入一起核对。请在同一环境中检查版本与导入，再提供完整的依赖锁。

`venv-setup` 记录无法初始化 `venv` 或 `ensurepip` 的 Python 小版本。CLI 在本次修复中排除这个版本，并在其余已审阅组合中继续筛选。设置了 `DSH_MED_PYTHON` 或指定了单一锁时，遇到初始化故障会停止切换并报告原因。

[本轮安装配置](schemas/paper-install.schema.json)保存在 Formal 库的 `paper/<草稿 ID>/<图谱摘要>.json` 中。`installation.file` 给出路径，`installation.digest` 用于核对内容。只记录本轮实际通过的新建组件、依赖、配置名和证据摘要，配置值留在本地。

[图谱快照](schemas/paper-graph.schema.json)保留逐文件 SHA-256、接口、第三方导入线索、单项安装资格 `installationStatus` 与本轮状态 `runStatus`。动态加载、模型、外部服务与原生扩展需另行核对。`graph.readyForReview` 表示可以送审，正式发布另行处理。

### 只提取运行机制

使用 `create draft --from FILE`，分别检查编排、上下文与记忆、权限治理、评价反馈。每类先给出一个主判断。有独立引文和独立效果时可再保留至多两个动作。用 `mechanisms.mechanisms[].targetId` 区分同角色目标，按 `create checks --draft ID --target TARGET --out FILE` 单独生成检查，再通过 `--checks TARGET=FILE` 绑定。仅修订实现时用 `create revise --draft ID --target TARGET --feedback TEXT`。要重读该角色的原文和重新划分动作时，用 `--role ROLE` 替换 `--target TARGET`。子稿需要独立审阅和验收。

### 一份材料生成多种组件

机制草稿漏读附录时，可以对一个角色补充原文。`--from` 指向提取该草稿的同一原件，`--rule-ranges` 使用和 Skill 复核相同的范围文件。它必须能逐字还原旧摘录，扩展范围必须覆盖旧段落。CLI 保留原摘录，把新增段落单独交给角色评估、插件生成和独立验收。每条引文必须位于一个连续片段内。

```sh
sagemed-cli create revise --draft "$DRAFT" --role "$ROLE" --feedback "核对附录中的触发条件和干预动作" \
  --from "$ORIGINAL" --rule-ranges "$RANGES"
```

新草稿需重新审阅和验收。对已经补读过的子稿直接复核时沿用冻结证据。更换范围时从原稿另建子稿。原有的 `--target` 实现重试不接受新材料。

**只给论文时**，运行 `sagemed-cli create draft --from ./method.pdf --type auto`。CLI 从原文提取作者方法在新输入上执行的操作，保留真实运行条件，逐项列出预期结果、验收条件和原文证据。查目录、生成组件等内部工作不会作为预期功能交给使用者。想限定范围时，增加具体需求，例如 `"仅对已有运行日志评分"`。

用 `--type auto` 让 CLI 先提取功能，逐项查目录，再决定复用、新建或跳过。省略 `--type` 时，文档输入沿用四角色插件分析。只需要一种类型时仍可指定 `cli`、`skill` 或 `dsh-plugin`。MCP 仅供复用。

```bash
sagemed-cli create draft "提取表格核对和缺项提醒流程" --from ./method.md --type auto
sagemed-cli create review --draft "$DRAFT"
sagemed-cli create checks --draft "$DRAFT" --target "$TARGET" --out ./checks.mjs
sagemed-cli create build --draft "$DRAFT" --accept "$DIGEST" --checks "$TARGET=./checks.mjs"
sagemed-cli create revise --draft "$DRAFT" --target "$TARGET" --feedback "补上空表时的处理"
```

1. 从起草结果取 `draft.draftId` 和 `review.digest`。看 `routingPlan.needs` 的输入、操作、输出和完成条件，再对照 `routingPlan.items` 的目标 ID、依赖、引文和版本。复用项不重复登记。`requires` 表示必需依赖，`uses` 仅记录关联。
2. 对照 `outcomes` 审阅实际文件、警告、失败和阻塞原因。`generation.generated / generation.planned` 只计算新建进度。确认前检查工具名、参数、版本和正反例。模型给出的能力与审查线索仍需复核。
3. 只给新建 Skill 和插件生成独立检查。只有一个待检目标时，`--out` 指定文件。多个待检目标时可逐个指定 `--target`，也可省略它并用 `--out ./checks` 指定目录。审阅文件后按返回的 `buildArgs` 重复传入 `--checks ID=FILE`。
4. 构建后看 `admissions` 和 `jointCheck`。临时 DSH Profile 核对实际挂载、Skill 可见性、工具注册和冲突。CLI 的 `hostVisible` 只证明宿主提供命令执行工具。要核对具体任务，请在独立检查中提供调用样例和预期结果。
5. `--target` 可使用唯一匹配的类型或角色。修订会复查该目标和必需依赖它的部分，保留原稿与无关制品。用子稿自己的摘要重新确认。更换原始材料时重新起草。

**同一篇材料可以交付多种组件。** `--type auto` 先按可独立验收的结果整理功能。同一结果下合并的操作和引文可在 `routingPlan.needs[].parts` 查看。然后在 `routingPlan.typeAssessments` 为每个功能分别评估 CLI、MCP、Skill 和 DSH Plugin，并记录可选引用与理由。MCP 仅复用。再看 `primaryId` 和 `supportIds`，每项结果由一个主项交付，支持项通过依赖关系提供不同的工作。最终采用的组件以 `routingPlan.items` 为准。未选中的备选类型不计入组件总数。

**查看未完成的功能。** 先查 `routingPlan.pending`，再按功能 ID 核对四类评估。四栏都没有可选入口时保留原始理由，省去该功能的组合规划。整稿纠错后仍存在可隔离的局部冲突时，查 `routingPlan.planningIssues` 中的 `functionId` 和 `reason`。独立目标通过统一复验后继续。自动生成的 Skill 用目标 ID 作为安装名，单步可按不同条件调用已绑定的多个工具。

**长材料会分批处理。** CLI 给选中的原文片段统一编号，按约 48,000 个 UTF-16 代码单元分批并行提取。相邻批次共享边界上下文。合并功能后，每批最多评估 4 个功能的组件类型，最后统一检查依赖和遗漏。提取失败只重试出错批次。类型评估在同一次调用流程内保留有效行，只补缺漏、重复或无效行。遇到未知 ID 或外层结构错误时重试当前请求。若重试仍失败，CLI 会报告错误。单进程的并发请求上限由 `DSH_MED_MODEL_CONCURRENCY` 控制，默认 4，设为 1 可串行运行。同一进程中，使用相同服务地址、模型和凭据环境变量名的请求共享 HTTP 429 退避时间。每个请求仍受自己的超时限制。跨进程并发由批测调度方控制。分批会重复发送部分材料，可能增加总用量。

**论文中的模型如何选择**　给定文本和量表时，LLM-as-judge 默认由当前 DSH Profile 配置的模型直接评分。配置 DeepSeek 即可，无需额外接入论文实验使用的评委模型。保留评分维度、等级、判据、汇总与格式，注明结果可能不同。若用户要求使用指定模型、复现实验或评测该模型本身，须核对相应入口。专用权重、嵌入、原始概率、独立会话、真人评审和实际工具调用仍要满足各自条件。

Skill 的 `external-tool` 须与实际的 `toolRefs` 匹配。声明联网或启动进程却没有绑定工具时，CLI 会指出缺项。生成测试用例前还会核对原文中的执行条件。若缺少必需入口，反馈会列出具体操作和引文，便于修订。旧稿的安装记录保留，这类组件及依赖它的必需下游从 `usableEntryIds` 排除。主项被跳过、生成失败、缺执行入口或必需依赖未产出时，`routingPlan.pending` 按功能 ID 列出缺口。即使辅助工具全部安装成功，仍会返回 `ready=false`。有新材料时按 `draft-with-sources` 的提示重做规划，传入原材料并为每份补充材料追加 `--from`。实现本身需要修改时用 `create revise`。安装与加载通过后，真实任务的结果仍需另外验证。

**从论文准备实测用例**　无工具绑定的自动 Skill 可用 `sagemed-cli create checks --draft ID --target TARGET --cases cases.json --paper-cases --out checks.mjs --repair --repair-rounds 10`。生成 `cases.json` 前，独立请求根据原文和相同的两份输入复算全部字段。最多三次推导中至少两份完整结果一致才冻结。后续重验去掉 `--paper-cases`，沿用该文件。[PDF 批处理](./examples/metaharness/README.zh.md#pdf-批量生成与验证)默认执行这一步，审阅最终草稿和检查后再串行构建。

**只重做有问题的步骤**　公开字段复核出错时，CLI 尽可能指出具体子字段和问题类别。针对同一目标修订时，自动汇总同一份材料上的整稿意见与这项目标的历史反馈。复杂固定用例按输入独立推导和复算，比较时每份结果必须包含两条输入的全部字段。开放式任务逐条复核实际交付物，至少两份独立的完整判定全部通过。详见[用例复核与执行额度](../tests/paper2component/logic/termination-analysis/fixed-cases.md#跨批次继续时还剩几轮)。

**补读原件**　若草稿只收录一份文本摘录，首次 `create checks --paper-cases --repair` 可同时传 `--from 本地原件 --rule-ranges 范围文件.json`。CLI 会核对原件、提取正文、已冻结的摘录及允许使用的范围。用例一旦含有补读段落，重跑 `--cases` 或用 `--previous` 复算时也要传同一原件和范围文件。CLI 在调用 DSH 前重新提取并逐段比对，缺少材料或不一致时保留原用例。未补读的旧用例按原命令执行。详见[范围格式与验收记录](../tests/paper2component/logic/03-schema-prompts.md#补读同一份原件)。

定向补读时，沿用功能 ID 核对原文已有的必需输出、操作与规则。附录中的相邻指标及独立实验观察只在确属本功能交付时纳入验收。独立统计功能可处理调用者已持有的原始记录，真正需要执行或生成的操作仍须完成。

**只重建验收条件**　使用 `create checks --draft ID --target ID --cases NEW.json --paper-cases --repair --keep-inputs --out CHECK.mjs` 时，CLI 固定当前草稿的正常和边界输入，重新核对原文、字段和交付要求。若需要修改输入，在修订或实跑前返回缺口。此参数只适用于新建用例文件，不能与 `--previous` 同用。已有用例只需重验时直接使用 `--cases FILE`。

**修订已有用例**　若两次独立复核都支持另一组完整答案，可运行 `sagemed-cli create checks --draft ID --target TARGET --paper-cases --previous cases.json --feedback "复核原文规则" --cases reviewed.json --out reviewed.mjs --repair`。DSH 在独立会话中推导预期，CLI 保持原输入和字段，另存并复核新版。原件不会被覆盖。仅复验旧用例时去掉 `--paper-cases`、`--previous` 和 `--feedback`，沿用原 `--cases`。见[完整流程](../tests/paper2component/logic/termination-analysis/fixed-cases.md#修订已有用例)。

**开放式用例的输入补齐**　冻结后的两份独立原文复核均确认同一输入缺口时，CLI 将该缺口写入原任务的准备反馈。显式运行 `create checks --paper-cases --repair` 并为 `--cases` 指定新文件路径，5-03 先独立复核原输入，再按原功能补足用例。保留旧文件、审查和执行记录。在批处理内继续扣除此前实测轮次。

**插件预检失败时**　每个目标最多生成 5 次，含首次。CLI 反馈模块名、行号和失败原因，去掉当前工作目录在堆栈中的路径前缀。仍有可修复问题的版本保留为 `candidate`。自动选型或四维机制入口可查 `outcomes[].precheckWarning`，单角色入口看草稿摘要。新插件的 `paper.json` 只携带材料与证据等组件信息。安装报告和原始堆栈留在本机，安装仍需独立验收。

**插件已运行，但后续动作缺失**　若报告出现 `sessionReentry` 或 `tasksWithReentry`，说明宿主记录了会话事件回调再次写入同一会话的告警。应在 `session/event` 中记录结果，另选合适的通知发送后续指令。会话中的 `calls` 和 `results` 是日志条数，`dispatches` 和 `dispatchErrors` 来自同一 Agent 的工具执行通知。内部派发可能使两者不同。按具体调用和返回值核对功能。

**由谁修改**　初次只读分析可直连配置的模型。交付方案、正文、插件、独立检查、用例和修订由指定 DSH Profile 的独立会话生成。提案会话不使用工具，实跑只允许加载指定 Skill。CLI 校验、封装和验收。缺少 DSH 时保留原稿。

**实跑自备测试用例（可选）**　如果自动草稿里的目标是无需外部工具的 Skill，可以用 `sagemed-cli create checks --draft ID --cases cases.json --out checks.mjs`。选择单个目标时加 `--target ID`。例如，检查一个“统计每行缺项数”的 Skill 时，`cases.json` 可以写成下面这样。

```json
{
  "input": "两行合成数据分别为 [1,null] 和 [1,2]，按行输出 missingCount。",
  "expected": [{"missingCount": 1}, {"missingCount": 0}]
}
```

DSH 在临时 Profile 中实际加载草稿正文，只把 `input` 交给任务模型。CLI 在本地逐项核对 `expected` 中声明的字段。可多返回说明字段，数组长度、顺序、值类型和空值须一致，数值绝对误差最多为 `1e-8`。结果不符时看 `taskCheck.differences`，命令以 2 退出，本次不生成文件或构建参数。按返回的 `nextActions` 修订后，用相同用例重新核对。此命令不改变组件准入结果。默认的 Skill 检查独立核对加载的正文和工具调用，无需运行上述合成任务。

**共用验收和重验流程**　所有类型都支持 `create build --draft ID --accept DIGEST --repair`。在线构建复核版本、安装及启动或加载，复用项保留原 ID。离线复用只记录目录依据。CLI 和 MCP 遇到临时故障可按原版本重试，缺配置时暂停。新建 Skill 和插件按目标追加 `--checks TARGET=FILE`。插件可根据独立验收结果修复实现。多个宿主组件还要通过适用的联合验收。

对单个无需外部工具的 Skill，在上面的 `create checks --cases` 命令加 `--target TARGET --repair`，首次不符且剩余至少两次重验时，先用字段与差异类别提示 DSH 重算一次。通过后必须在无提示的新会话再验一次。两次均计入重验。仍不符时再检查计划和实现是否误读原文。 若盲评未能定位原因，独立核对实际固定用例结果或开放式交付的验收意见，只将要求编号和失败类别交回盲评，再依据原文决定修订。参考答案与实际测试内容留在验收和独立诊断环节。已有论文用例出现争议时查看 `repair.history[].caseAudit`，原断言保持只读。查看 `repair.history[].review` 中的旧假设、原文引文、修正规则和区分新旧规则的反例。依据不足时停止该项，否则修订子稿并用相同用例重验。检查返回的 `draftId` 和 `review.digest`，审阅新稿后用其摘要及 `buildArgs` 构建。修订和安装共用计数规则。每次命令每项首次验收不计入重验次数，之后最多重验 10 次，`--repair-rounds N` 可指定 1 到 10 次。需要改写时一轮最多 6 份提案。没有有效方案即停。中断后重新调用需指定剩余额度。

模型服务明确返回 `QUOTA` 表示当前额度不足。批处理将 `providerPaused` 记为真，暂停新的模型调用。补齐后显式重启原批次，沿用原稿和已完成的检查。已有部分输出或工具操作时须先核对中断记录。

Skill 每轮实跑、诊断与修订的摘要保存在当前库存的 `repairs/skill-feedback/`。再次使用相同草稿、目标、验收摘要和固定用例时自动读取最近 11 次观察，`repair.feedbackSummary` 返回这些记录。规则复核与修订可使用历史诊断，独立复算和实跑仍只读取各自的当次输入。

维护批次可恢复同稿、同用例且两次实际执行均命中冻结预期的记录。第二次仅因缺少独立原文判据暂停时，CLI 核对原报告后重做独立复算及覆盖审查，复用两次实际执行的回执及次数，随后按原安装流程验收。

开放式任务完成实际交付后，CLI 在本地库存保存交付回执与独立审查。遇到 `pendingRuleReview` 时可用原稿和原 `--cases` 继续，复用同一制品的实际交付及已核对的独立审查。

DSH 执行 Skill 测试用例时，只有明确返回 `RATE_LIMIT`、尚未给出答案，且没有调用工具或仅成功加载了 Skill，才会在原超时内自动重试。最多重试 5 次，等待上限依次为 12、24、48、96、120 秒，每次随机缩短最多四分之一。`taskCheck.attempts` 记录本次执行的请求次数。限流重试不占 10 轮修复额度。中断时先看 `repair.retryable`。`draftId` 表示可重验的草稿，`repair.interruptedDraftId` 只用于查看未完成的子稿。只有明确可恢复且 `remainingRechecks` 大于零时，才沿用当前草稿和原用例。首次实跑已经完成时，恢复后的第一次实跑也占一轮。按 `repair.resumeRepairRounds` 传入 `--repair-rounds`。若该值为零且只剩最后一次，先确认原用例有独立支持，再仅用 `--cases` 无提示重验。

**模型预算**　`metaharness setup` 默认预留 131,072 个输出 token。模型和服务支持时，可指定 `--context-window 1000000 --max-tokens 393216`。CLI 允许 256 至 393,216 个输出 token。总窗口包含输入、历史、工具结果和预留输出。输出上限还受服务端约束。未显式配置总窗口时，旧配置优先沿用同一 Profile 里匹配的模型参数，否则取 131,072 与两倍输出上限中的较大值。自动规划按可用空间和来源数选段，每份最多 131,072 个 UTF-16 代码单元。可用 `routingPlan.materialWindows` 和 `routingPlan.evidenceSpans` 复查原文位置。

`--offline` 禁止外部材料检索。只给需求时仅查本地目录。给了本地材料并要求模型分析时仍会调用已配置的模型服务。请勿传入密钥、患者数据或未经授权的材料。

### 组件状态与重验

**组件只有 `candidate` 和 `formal` 两种状态。** `components[].status` 表示这个组件在本次组合中的验收结果。`draft` 保存草稿和审阅材料，`endpoint` 记录整轮结果。论文只提供需求与原文证据。

| 状态 | 什么时候进入 | 下一步 |
|---|---|---|
| `candidate` | 生成了可审阅的制品或选定了复用 ID，尚未通过本次验收。重验未通过也回到此状态 | 读 `reason` 和 `nextActions`，按原因确认、补条件、重验或修订。未确认前不会登记到用户库存 |
| `formal` | 本项工程验收通过，必需依赖可用，适用的联合验收通过 | 使用 `usableEntryIds` 中的 ID。真实任务效果另行验证 |

**同一状态可以有不同的下一步。**

- **待审阅**　`reason` 为“待审阅确认”时先核对制品、引用和验收条件，再按 `accept` 确认摘要。准备检查不会改变组件状态。
- **原稿可重验**　MCP 暂不可用或临时 Profile 看不到必需工具时，按 `jointCheck.bindings` 核对 `owner`、`required`、`tool` 与 `hostVisible`。恢复后用 `retry-checks` 重验。仅凭一次探测无法断定接口已删除。
- **需要修订**　绑定或制品与审阅内容不符，或 `jointCheck.conflicts` 确认同名冲突时，`revisionTarget` 指出需要修改的目标。按 `revise` 生成子稿，重新审阅后验收。仅冲突项和必需调用方保留 `candidate`，独立通过项仍可用。

**只缺运行资源时保留组件。** `requiredResources` 记录名称、类型、是否必需和本机配置名。`missingResources` 只列本次检查中缺失或不可用的必需配置名。仅缺资源时组件保持 `candidate`，不进入 `usableEntryIds`，也不消耗实现修复次数。按 `nextActions` 中的 `configure-resources` 在本机完成配置后，运行 `sagemed-cli create build --draft ID --accept DIGEST` 重验原稿。已有的独立检查会沿用，尚未绑定的按提示追加 `--checks TARGET=FILE`。补配置本身不会自动晋级。复用项的状态只描述本次验收，共享目录的资格不变。

**组件进度和功能缺口分开看。** `componentCounts` 只含 `candidate` 和 `formal`，两项之和为 `totalCount`。`readyCount / totalCount` 的分母只含已生成组件和有明确 ID 的复用项。未生成的目标看 `generation` 和 `outcomes`，未交付的功能看 `routingPlan.pending`。没有组件时计数全为零，材料问题看 `blockedReason` 和 `draft.missing`。有登记记录时 `completed=true`。只有全部必需项交付、组件均可用且适用的联合验收通过时，才返回 `ready=true`。

**本轮结果看 `endpoint`。** 仍待审阅或首次构建时为 `null`。收尾时返回 `{code, label}`，根据实际组件数、通过数、本轮验收进度和 `ready` 判定。`med_cli` 精简长响应时保留本轮终点和组件计数，检查内容过长时从 `fullOutputPath` 读取完整结果。`create history` 按已保存的草稿和验收记录回看，不给论文新增状态。

| 编号 | 本轮结果 | 先查哪里 |
|---|---|---|
| E01 | 未产出组件 | 没有新制品和复用入口，跳过安装。无计划先查材料、`blockedReason` 和 `draft.error`，有计划查 `outcomes` 和 `routingPlan.pending` |
| E02 | 全部候选 | 有组件，检查、登记或验收已停下，零通过。查脚本、安装、配置、依赖或联合验收 |
| E03 | 部分交付 | 已有 `formal`，但 `ready=false`。核对 `usableEntryIds` 和未交付功能 |
| E04 | 完整交付 | `ready=true`，核对验收范围和可用 ID |

单独运行 `install` 时，安装回执描述该入口。整稿交付范围由 `create` 汇总。[查看安装与验收测试](../tests/install/README.md)

自动草稿批量运行 `create checks` 时，插件脚本校验连续 3 次无效会记录在 `checkFailures`。CLI 继续处理其他项，返回退出码 2。审阅 `generated` 中的成功脚本，按失败项的 `retryArgs` 单独重做。`buildArgs` 只含有效脚本。检查生成不改写草稿的验收记录，全部失败时本次检查受阻。

例如，计划新建两个插件，其中一个生成失败，另一个验收通过。生成进度为 1/2，组件进度为 1/1，已通过的插件是 `formal`，本轮判为 E03 部分交付，`ready=false`。若两个插件合装时工具重名，只阻断冲突项和经 `requires` 依赖它们的组件。可选的 `uses` 关系不传递阻断。

`create build --repair` 每项最多重验 10 次，首次验收不计。每轮最多提交 6 份提案，全部无效就停止。用 `--repair-rounds N` 可降低上限。多角色检查可重复传入 `--checks ROLE=FILE`，缺检查的角色不能按通过统计。多插件均通过单项验收时，还会在临时命名 DSH Profile 中核对配置、实际挂载、工具名和替换冲突。

自动检查只有在同稿、文件路径和摘要与 `create checks` 的生成记录一致时，才允许独立裁判直接勘误已知 DSH 调用错误。每个目标最多两次独立裁决，每次重验计入该目标的重验次数。人工检查和加 `--freeze-checks` 的检查仍可接受独立裁决，确认错误后使用 `create checks --previous FILE --feedback ...` 另存新检查，重新审阅并按剩余次数重验。

### 配置 Skill 所需的 API

生成或安装的组件如需外部业务 API，按其配置要求填写真实服务地址和密钥环境变量名：

```bash
sagemed-cli metaharness edit api configure example --base-url https://api.example.org/v1 --key-env EXAMPLE_API_KEY
```

`example` 与 URL 是占位值。配置只记录变量名，密钥由调用进程的环境提供。`create` 统一使用 `metaharness setup` 配置的模型设置。

## 组件评估

准备组件清单、模型接口和[评估环境](evaluate.zh.md)，再运行评分：

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

结果包含六维质量分数、理由和证据。这评估的是组件质量；任务中的智能体改进见 [Meta Harness](metaharness.zh.md#从执行到改进)。

## 参数与进阶操作

- `sagemed-cli --help`：常用入口；`sagemed-cli --help-all`：完整帮助。
- `sagemed-cli install --help`：安装、查看已安装与卸载的全部参数。
- [参数参考](cli.zh.md)：参数范围、材料读取、脚本调用。
- [CLI 操作参考](cli.zh.md)：手工装配、兼容流程、目录维护。
- [Meta Harness 配置与命令参考](metaharness.zh.md)：运行环境、模型配置与排错。

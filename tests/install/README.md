<!-- LOCKED: false -->

# Paper2Component 安装与验收测试

[完整流程图](../paper2component/logic/diagrams/01-overview/paper2component-flow.svg) · [验收和修复循环](../paper2component/logic/diagrams/02-steps/step-5-review.png) · [终点判据](../paper2component/logic/04-termination-points.md) · [12 月 15 日的 100 篇回放](../paper2component/runs/d01-trajectory-20261215T1312Z/README.md)

`create` 的 `endpoint` 描述一次生成与验收的结果。组件只用 `candidate` 和 `formal`。单独执行 `install verify`、查看安装回执或修复单个入口时，只核对该入口的结果。`create` 汇总组件、必需依赖和计划覆盖，才能判定整轮交付情况。

## 论文来源的组件

[本地安装与 QA 记录](../paper2component/domain_resources/README.md) · [安装规格](../paper2component/domain_resources/install/specs/) · [QA 观察](../paper2component/domain_resources/policies/entry-qa-policy.json) · [候选原因与复验结果](../paper2component/domain_resources/README.md#本轮候选缺口)

### 安装记录放在哪里

一次实验用一个私有根目录。批次放在 `paper-components/<批次>/` 下，供多批共用的已审阅依赖放在 `paper-components/wheel-store/`。库存与回执路径相互绑定，第一次生成前就选好位置。将 `INSTALL_ROOT` 设为固定的私有绝对路径（例如 `$HOME/.sage-install`），`BATCH_ID` 使用不含路径分隔符的唯一批次名。继续同一批次时沿用原来的值。

```bash
umask 077
ROOT="${INSTALL_ROOT:?请设置安装记录根目录的绝对路径}/paper-components"
PRIVATE="$ROOT/${BATCH_ID:?请设置本批次名称}"
mkdir -p "$PRIVATE" "$ROOT/wheel-store"
export DSH_MED_USER_INVENTORY="$PRIVATE/inventory"
export DSH_MED_FORMAL_INVENTORY="$PRIVATE/formal"
export DSH_MED_PYTHON_WHEEL_STORE="$ROOT/wheel-store"
```

| 文件位置 | 用途 |
|---|---|
| `output/`、`recheck-1/` | [批处理](../../docs/examples/metaharness/README.zh.md)的逐篇输出与选定的复验材料 |
| `inventory/checks/<入口标识>/<本次检查>/result.json` | 实际检查报告，关联同次隔离安装的回执 |
| `inventory/python-wheels/<锁摘要>/` | 保存复验锁。普通离线安装检查可以保留 wheel，使用只读环境或 `recorded` 恢复时只写锁。只有同版本已通过的报告可指定复用 |
| `formal/paper/<草稿 ID>/<图谱摘要>.json` | [论文组件安装快照](../../docs/schemas/paper-install.schema.json)，只记录本轮新建并通过的入口。CLI 回读核对后返回 `installation.file` 和摘要。相同内容可重复保存，同名不同内容会报错并保留原件 |
| `current/install/`、`current/policies/`、`current/inputs/` | 按原目录格式存放安装规格、依赖锁与 QA。`inputs/` 留存已授权的最小复现材料，`runtime/replay/` 存放空库存复验报告和回执 |
| [`tests/paper2component/domain_resources/`](../paper2component/domain_resources/README.md) | 通过项有 YAML 安装规格。QA 保留有证据的安装观察，包含待配置和失败。总表保留全部新建组件，候选复测详见 `observations/`。不导出安装包、原始日志、主机路径或配置值 |

重放 D01 时先到 `$PRIVATE/current` 执行 `sha256sum -c SHA256SUMS`，用 `DSH_MED_PYTHON_WHEEL_STORE="$PRIVATE/current/install/pinned_deps"` 选择已通过的锁。需要恢复文件时显式设置 `DSH_MED_PYTHON_WHEEL_FETCH=recorded`。已指定 `DSH_MED_PYTHON_WHEEL_LOCK` 时只使用那一组。机器上需有匹配的 Python 和 `venv`，可用 `DSH_MED_PYTHON` 指定解释器。见[仅靠安装信息恢复](../paper2component/domain_resources/README.md#安装反馈实验)。

### 哪些内容可以复用

1. **同一批、同一组依赖。** Linux 的 [paper-recheck.mjs](../../docs/examples/metaharness/paper-recheck.mjs) 先准备一次环境，再将它只读挂入隔离检查。锁、解释器、清单摘要、文件内容或只读属性发生变化时不能沿用。每个入口依然独立安装、启动和核对回执。普通用户安装会创建自己的运行目录。 若批次启动器已挂载一组只读环境，用 `DSH_MED_PYTHON_CHECK_BASES` 传入清单的绝对路径并用 `DSH_MED_PYTHON_CHECK_BASES_SHA256` 固定清单摘要。离线修复可凭匹配的锁、解释器与 `wheel-sources.json` 筛选现成环境，使用前再次查验完整目录。
2. **新的一批。** 清理临时环境后，用已审阅的锁和 `wheel-sources.json` 按需重新下载。`imports` 是从核验过的 wheel 目录提取的顶层名称，只辅助筛选，真正导入要由启动和检查确认。仅有摘要不能在断网时还原文件。离线时需另外提供对应文件。
3. **同一缺失接口或子模块。** 当两个已审阅的环境提供同一个报错版本，优先试约束内未试过的版本。顶层包可导入不保证子模块存在。缺子模块本身不能解除上游的精确版本约束。没有其他版本时才考虑间接依赖不同的组合。只有实际运行了原精确版本并出现对应导入错误，才可在已有规则允许时尝试另一个已审阅版本。始终保留同一份独立检查。
4. **不同组件。** 仅复用满足条件的运行环境。固定用例、报告、版本和 QA 各自核对。`openai` 版本跟随组件的实装锁。启动时若明确报缺密钥，只记配置名。见[固定用例的复算例子](../paper2component/logic/termination-analysis/fixed-cases.md)。
5. **同一套 QA。** 目录与本地组件共用 `entryQaOutcome`。官方目录的 `install verify --install-only` 只检查安装阶段。`install repair run --install-only` 成功时保留原资格。`user/added` 的两条命令都会提前拒绝 `--install-only`，以免在请求仅安装时启动代码。修复也不能临时替换已审阅的入口。只有安装器确认符合已声明的凭据延期条件才可标记 `requires-credentials`。

### 大文件如何复装

大文件沿用普通 Python 依赖的安装和复验流程。安装器先核对锁和来源清单，再分段下载或从已核对的本地文件流式复制，核实大小和 SHA-256 后再解包。在 Linux 批次中，只读挂入需要的依赖文件。安装结束仍须检查依赖关系、按原入口启动并执行已有用例。

| 核对项 | 普通依赖 | 含大文件的完整清单 |
|---|---:|---:|
| 单个 wheel 下载大小 | 256 MiB | 3 GiB |
| 整组下载大小 | 1 GiB | 6 GiB |
| 单个 wheel 解压大小 | 1 GiB | 大文件 8 GiB，其余 1 GiB |
| 整组解压大小 | 4 GiB | 16 GiB |

只有锁中包含超过 256 MiB 的文件，并且 `wheel-sources.json` 能逐项对应整组依赖时，才使用右列上限。大文件仅接受 PyPI 或 PyTorch 官方的直接下载地址。PyTorch 的 `cuNNN` 渠道须与版本的 `+cuNNN` 后缀一致。普通文件仍走已有来源检查。超限、内容或渠道不符都保留失败记录。

启动时若发现新的模块缺口，先查固定提交里的本地目录、同版声明和上次实际选择的锁。核实匹配的完整组合后交给 DSH 复验。不要把导入名直接当成公开发行包名。锁中包含 GPU 依赖并不证明机器具备 GPU、已下载模型或有访问授权。

### 如何交接仓内编译的扩展

1. 扫描阶段只定位仓内源文件。维护者先从同一固定提交核对构建声明、扩展源码与许可条件。确认来源和构建依赖后，将 `setup.py`、`<module>.pyx` 和 `reviewed.json` 放在同一独立目录。按[构建字段](../../docs/schemas/paper-wheel-sources.schema.json)填写 `repository`、`revision`、`module`、`setupSha256`、`sourceSha256` 和 `buildLockSha256`。保留审阅时计算的 `reviewed.json` 摘要。
2. [维护者构建工具](../../docs/examples/metaharness/paper-build-extension.mjs)只处理 Linux x86_64 上可静态识别的单个 Cython 加 NumPy 扩展。构建锁和对应下载清单、文件都要在本地，锁中仅含 Cython、NumPy、setuptools。构建进程只读取声明，在无网络的 Bubblewrap 环境中编译两次，文件名和字节完全一致才输出。构建时使用本机解释器、编译器和系统库，换机器重编译仍可能得到不同摘要。

```bash
node docs/examples/metaharness/paper-build-extension.mjs \
  --source "$REVIEWED_DIR" --accept "$REVIEW_SHA256" \
  --lock "$BUILD_LOCK" --out "$NEW_DIR"
```

3. 审阅生成的 `build-inputs/artifact.json`，将扩展纳入完整的运行依赖锁，和其他依赖一起交给 DSH 安装、启动和复验。通过后，安装清单在 `install/pinned_deps/wheels/` 保留扩展，在 `wheel-sources.json` 的 `build` 中列出依据。构建依赖锁单独保存。发布或转交二进制前需另行确认再分发许可。
4. 换环境复装时保留整个 `install/pinned_deps/`。CLI 会核对文件名、大小、平台、源码提交和 SHA-256。缺件时从原安装记录恢复该文件。即使允许联网，也不会按本地扩展名查询 PyPI。用 pip 单独预取时，工作目录应为 `install/pinned_deps/`，其中的 `./wheels/` 路径相对于当前工作目录。

### 缺少 Python 包时怎么处理

先核对失败阶段。GitHub 源码构建、依赖安装、离线 wheel 安装或 `pip check` 触及时间或输出上限时，CLI 单独保留子进程管理器给出的原因和上限，避免长日志遮住终止原因。中断的解析结果不足以证明缺包或版本冲突，不能据此改写依赖或降低 QA 要求。若固定 Python 入口报告 `ModuleResolutionError`，核对脚本上级目录与已安装包是否同名，走原提交的定向复扫和重新验收。

先看导入位置和固定提交，区分三类问题。

- 仓库缺文件、本地模块没有所需符号，或只找到编译缓存时，回到源码和入口复核。只有完整目录树和明确的异常回退都支持可选导入，才允许带着缺口试启动。缓存不会下载或执行。
- 启动缺配置时，记录经源码核实的相对文件名或异常明确要求的变量名。补齐后重验。程序声明的空目录可按 `startupDirectories` 创建。非空目录、链接或清单外的文件会中止验收。
- 第三方发行包缺失或不兼容时，才按下列规则选择已审阅的环境。

1. **定位第一处实际报错。** 启动或固定用例出现 `ModuleNotFoundError` 时按模块筛选，缺发行包元数据时按 `missingPythonDistribution` 筛选。`missingPythonModules` 第一项是异常指出的模块，其余是对直接导入的缺项探测。同一提交中的源码由扫描器只读收集，改动冻结文件要重新审阅。
2. **选择完整的依赖组合。** 每组放在 `$DSH_MED_PYTHON_WHEEL_STORE/<名称>/wheel-digests`，也可直接复用导出的 `<锁摘要>.txt`。每行写 `<64 位小写 SHA-256>  wheels/<文件名>.whl`，摘要后有两个空格。可用 `DSH_MED_PYTHON_WHEEL_LOCK` 指定唯一一份锁，优先级高于从目录选用其他锁。选择时核对解释器、平台和已知版本约束，先覆盖实际报错，再优先覆盖其他导入。限用已审阅的组合。
3. **在隔离环境补装。** [安装器](../../cli/commands/create/python-wheels.ts)核对文件摘要和归档路径，用独立 `venv` 执行 `--no-index --no-deps --only-binary=:all:` 安装和 `pip check`。默认使用本地文件。`DSH_MED_PYTHON_WHEEL_FETCH=recorded` 可为明确选择的锁或同版本成功锁恢复固定来源。启用修复且设置 `DSH_MED_PYTHON_WHEEL_FETCH=pypi` 后，可按锁中固定的发行版、文件名与 SHA-256 取回缺失文件。离线草稿或 `DSH_MED_OFFLINE=1` 禁用下载。单独的 `venv` 不限制网络或主机文件访问。[隔离复验示例](../../docs/examples/metaharness/paper-recheck.mjs)额外使用 Linux Bubblewrap、断网和库存副本。
4. **重验同一版本。** 首次检查后每个组件最多重验 10 次。临时故障退避，遇到新缺包或 `pip check` 冲突再换下一组。`venv` 或 `ensurepip` 初始化失败时，排除使用相同 Python 小版本的环境，再从其他兼容组合中选择。已设置 `DSH_MED_PYTHON` 或指定单锁时，初始化错误会终止自动切换。无新组合、文件摘要不符或需要人工补充资源时停止该项。上游恢复后，CLI 重新核对并使用原来已审阅的下游检查。保留 `attempts`、`failures` 和 `actualRechecks`。`--help` 通常限时 20 秒，使用依赖锁时 60 秒，仍受外层超时限制。
5. **记录验收结果。** 批量补装入表时核对单项复验、整稿复验、对应版本的审批与图谱。两次检查应有不同的报告摘要。`installationStatus` 和 `runStatus` 都通过才计入 `formal`。新批次额外校验归档的磁盘回执和安装快照。导出使用 [paper-components.mjs](../../docs/examples/metaharness/paper-components.mjs) 的 `--out tests/paper2component/domain_resources --update-readme`，同步生成目录 YAML、依赖锁、QA 和总表。说明文档仅更新标记内的统计表。

**项目声明与实际版本怎么处理。** 每个入口优先使用符合自身声明的组合。对 `requirements.txt` 中直接依赖的精确数字版本，只有在实装该版本后证实无法导入所需接口，且没有其他符合声明的组合可试时，修复循环才会尝试同一发行包的其他已审阅版本。`pyproject.toml`、`setup.cfg` 中的约束、版本范围、排除项和显式指定的单锁不走此路径。成功后用 `installation.pythonPinChanges` 核对上游声明和实测版本，并用 `wheelLockSha256` 复现该入口的环境。不会改动上游文件或设置全局包版本。

在原库存下，整稿恢复和单项修复按需选用。单项修复的文本输出列出 `rechecks=已用次数/上限` 和可用的排查建议。单项修复后还需整稿验收，才能更新这篇论文的依赖与组合结果。

```bash
sagemed-cli install repair run "$ENTRY_ID" --max-rounds 10 --json
sagemed-cli create build --draft "$DRAFT" --resume --repair --repair-rounds 10 --json
```

**复验与交付时核对三件事**

1. 有 `pythonVerification.formalWithCases` 的入口按 `pythonCheck.sha256` 核对原用例。用 `create checks --draft ID --target TARGET --out cases.json` 生成时，DSH 独立设计和复算，文件通过审阅后才用于 `--checks`。批次加 `--python-cases` 强制函数和方法提供用例，命令脚本保留原启动检查。
2. 配置缺口先查 `pythonStartupConfigRefs` 或 `pythonStartupFile`。Pydantic 的必填字段可按报错位置与固定源码中的字面配置核对实际环境变量名。对确需传入本机变量的已审阅代码，使用[按 ID 和版本授权的本地文件](../../docs/cli.zh.md#从-python-仓库生成-cli)。安装信息只记录名称。共享安装记录、草稿或锁不会授权传递变量。
3. 同一轮先选符合本入口约束、且在同一提交与包根验证过的锁。仅复用环境选择与可校验的材料。每个目标重新安装、独立验收。按 `dependencyRecovery` 优先复验上游，沿用原稿已审阅的检查。需要修改源码时使用 `create revise --target` 复核同一提交的新材料，审阅子稿后再构建。

**启动后才暴露的版本冲突**　`pip check` 通过后，某些包还会在导入时校验实际版本。只有包名和已装版本都能对应当前锁，CLI 才把诊断整理成 `import-version`，只记录 `owner`、`required`、`installed` 和 `observedAt=import`。DSH 从已审阅的组合选择下一次重验环境。版本冲突不能覆盖上游固定声明，也不允许直接执行模型写的安装命令。

**同仓库包与独立脚本**　静态扫描按入口记录最近一层可核对的依赖声明。包外脚本若明确导入同一项目 `src/` 下的唯一包，把实际需要的文件和摘要一起冻结。启动器仅加载已审阅的文件。不同子项目的依赖声明不互相借用。

**复用项**　`offline: true` 的来源默认保留 `catalog` 证据。要测本机安装，批量验证时显式传 `--verify-reuse`。该选项不能解除进程级离线设置。复用条目单独统计，不计入新组件安装数。

普通 Python 命令的启动检查验证加载与帮助入口。只有提供并通过固定用例的入口才有相应的功能证据。清单不写入官方目录，不改个人库存，也不据此调整整批运行的 E01–E04。

## 按四个终点核对安装行为

| 终点 | 安装测试场景 | 预期结果和恢复动作 |
|---|---|---|
| [E01 未产出组件](../paper2component/logic/termination-analysis/E01.md) | 缺材料、无有效计划，或有计划但没有生成制品和复用 ID | `totalCount=0`，两种组件计数都为零。跳过安装。无计划查材料与规划，有计划核对选项、跳过理由和生成结果 |
| [E02 全部候选](../paper2component/logic/termination-analysis/E02.md) | 已有组件，检查、登记或验收停下，`readyCount=0` | 保留制品和原因。缺资源时补齐后重验，同名冲突时先修订再合装。检查脚本全部失败时仅报告本次检查结果 |
| [E03 部分交付](../paper2component/logic/termination-analysis/E03.md) | 至少一个 `formal`，`ready=false` | 保留 `usableEntryIds`。缺工具只影响依赖它的目标。计划两个插件、只生成一个且通过时，组件进度为 1/1，仍有功能缺口 |
| [E04 完整交付](../paper2component/logic/termination-analysis/E04.md) | `ready=true` | 核对功能覆盖、必需依赖、适用的联合验收和可用 ID。说明实际检查范围，工程验收不代表科研效果或临床有效性 |

**仍在进行时**　已有组件，正在等待审阅或首次验收，`endpoint=null`。仅凭组件都是 `candidate` 无法判定本轮已停下。`create checks` 的临时失败不覆盖草稿原有验收记录。

**重验同一制品**　缺资源时为 E02，补齐后保留摘要与制品并重验，全部通过且功能完整后为 E04。移除必要资源再验，若无其他通过项则回到 E02。核对 `create review`、`create history` 最新一轮与构建结果一致。

**提案和验收**　DSH 按指定 Profile 提交修订，CLI 做确定性筛选、格式校验、封装和验收。已安装或显式指定的锁可直接重放。自动修复中选用新锁须由 DSH 提交编号，即使只有一个选项也一样。同项目已验证的可用环境优先列出。DSH 不选、离线或服务不可用时保持原配置。无解时，`repairHistory[].versionConflicts` 对照声明与锁内版本，`uncoveredModules` 指出在兼容组合中仍未找到的导入。两者均不修改原锁。同一固定用例的修复始终沿用原摘要。若要[纠正旧预期](../paper2component/logic/termination-analysis/fixed-cases.md#修订已有用例)，须明确指定新文件并重新审阅、实跑和安装。

**修复次数**　开启 `--repair` 后，每个目标最多实际重验 10 次，首次验收单列。每轮最多 6 份修复提案，无有效提案即停止该目标。其他独立目标继续，最后按通过数和交付范围汇总。

## 批量生成与安装

[批量流程图](../paper2component/logic/diagrams/04-batch/paper-batch.svg) · [清单、审阅与恢复命令](../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证)

自动选型和四角色机制共用 `create build` 及各类型原有的安装检查。分别报告新建与复用、启动与功能用例、单项与联合验收。机制插件需要命名的 `positive`、`negative` 自测和独立宿主检查。`precheckWarning` 随草稿保留，实际验收失败的目标仍为 `candidate`。

批量脚本优先使用配置的 DSH 运行目录解析宿主入口。Linux 安装了 `/usr/bin/bwrap` 时，默认以 Bubblewrap 启动 Python 适配器的 `--help` 和固定用例。系统运行时与适配器只读，提供临时工作目录并隔离网络。可在进程环境指定 `DSH_MED_PYTHON`。显式选择 `DSH_MED_PYTHON_PROBE_SANDBOX=bwrap` 时，无法隔离会报错，禁止静默改用普通启动。其他环境请先确认执行条件，`off` 使用常规启动。这个设置仅作用于 Python 探测，不覆盖整个 CLI，也不能代替代码审阅。

先运行 `generate`。无工具绑定的自动 Skill 从论文要求制定正常和边界用例，在本机 DSH 加载并核对返回值。核对草稿和检查后，只将审阅过的记录交给 `validate` 串行验收。脚本或用例被替换时原审批失效。缺检查的目标暂缓登记，其他独立目标可继续。检查准备失败时重试生成阶段，运行资源补齐后重试验收阶段。

### 生成的 Skill 怎样核对

**已绑定命令的 Skill**　先检查原审阅摘要和脚本 SHA-256，再对同一草稿执行 `create build --draft ID --target TARGET --accept DIGEST --checks TARGET=FILE --freeze-checks`。本批生成的 Python CLI 依赖需要分别核对三处记录。

1. `bindings` 的 `entryId`、入口名和制品版本与审阅稿一致。
2. `requires` 指向实际安装的版本，每项依赖的安装报告、Python 运行环境和依赖锁都能查回。依赖重新安装时的报告单独保存，沿用依赖原有的正式记录。
3. Skill 的原检查通过，`jointCheck` 同时确认配置、运行和每个必需入口的可见性。原检查失败或合装不通过时，Skill 保持 candidate。安装或调用方式发生变更需重新审阅。

1. 自动生成和 `--type skill` 都通过[清单检查](../../cli/core/installer/engine/skill-manifest.ts)。核对 YAML 名称、描述、调用策略和正文，安装时再次校验。固定版本导入的清单继续按原有规则处理。
2. 无工具绑定的自动 Skill 在临时 Profile 实跑。确认每次 `skill` 调用都对应宿主返回的工具结果，目标目录与审阅的正文完全匹配。首次调用报错时可纠正一次。只看到工具调用、目录不符、正文缺失或替换，均不能通过。
3. 实跑失败时按 `differences` 和 `mismatchKinds` 逐项复核。固定用例的 SHA-256 在修复过程中保持不变。能被 DSH 发现与加载只说明格式满足宿主要求，组件还要通过适用的独立检查、安装和联合验收。

## Python 仓库与图谱验收

带功能用例的 Python 入口在空目录复装时仍要提供 `install verify --checks FILE.json`。作者文件按原始字节核对 `sha256`，安装时按完整 JSON 核对 `policySha256` 和 `checksSha256`。运行报告里的 `pythonCheck.cases` 必须逐项对应原输入和预期，任何一条缺失、调序或实测不符都无法通过。用例数量写在 `fresh-inventory.json` 的 `pythonCases` 中。只有启动检查的旧条目保留原验证范围。

复核 `pythonProject.functionPrefix` 时，先验证历史启动失败属于相同的入口和安装版本。完整文件、依赖声明、所有签名不变。单文件顶层读入在独立函数之后，且 DSH 同意只交付该函数时，安装器才按前段摘要加载并重新检查语法树。测试包括旧入口真实失败、普通与边界参数、改动源码或行号、使用全局变量、装饰器和自定义调用的反例。`install verify` 重放已绑定的固定用例。报告按实际证据区分启动成功与功能用例通过。

1. **扫描与审阅**　使用[固定提交的单文件及多文件样例](../../cli/tests/test-paper-python.mjs)。确认扫描不执行上游代码。多文件样例包含 `src/`、相对导入、跨目录导入和包初始化文件。核对收集的源码清单，排除无关模块。
2. **共用安装验收**　审阅全部源码后执行 `create build --draft ID --accept DIGEST`，再用 `install verify ENTRY_ID` 重验。两者都走 [`runStagedInstallAndVerify`](../../cli/core/installer/engine/install-execution.ts)。实际安装后调用命令，核对 JSON 输出，修改间接导入的文件后再调用应报错。
3. **保留可恢复项**　缺少外部包时保留 `candidate`，补齐后重验同一入口。仓库源码缺失或是符号链接时，核对 `pythonProject.missing` 与 `reviewGaps`，重新获取源码并审阅新草稿。确认不影响无关入口。
4. **图谱复核**　用 `create review --draft ID --graph` 检查[快照 Schema](../../docs/schemas/paper-graph.schema.json)、接口、逐文件摘要、安装报告摘要和联合验收。单项安装通过但本轮工具不可用时，检查 `installationStatus=formal`、`runStatus=candidate`、`readyForReview=false` 同时成立。
5. **固定功能检查**　生成的 Python 函数或方法用 `create build --draft ID --accept DIGEST --checks cases.json` 验收。故意提供错误预期，应得 E02。`install verify ENTRY_ID` 无需再提供文件，也必须重现失败。明确提交修正的用例并通过后，用 `create build --draft ID --resume` 更新本轮结果。核对 `pythonCheck`、历史摘要、原 ID 和版本。
6. **依赖恢复**　缺包时核对 `missingPythonModules`。可用 `DSH_MED_PYTHON_WHEEL_LOCK` 提供经过审阅的离线 wheel 清单，核对安装计划中的 `dependencyIntegrities`。校验摘要不符时必须中止。详见[命令示例](../../docs/cli.zh.md#从-python-仓库生成-cli)与[扫描器回归](../../cli/tests/test-repository-discovery.mjs)。
7. **核对循环反馈**　将 `DSH_MED_PYTHON_WHEEL_STORE` 指向已审阅的整组依赖，可使用 `<名称>/wheel-digests` 或[按摘要命名的锁](../paper2component/domain_resources/install/pinned_deps/)。本地重验需备齐相应 wheel。执行 `install repair run ENTRY_ID --max-rounds 10`，核对 `repairHistory[].issue` 是否随缺模块、接口不匹配、`venv-setup` 或 `pip check` 冲突变化。锁编号必须在已筛选集合内，原入口版本、已确认的检查和预期值保持不变。失败后查看 `guidance`。
8. **多个解释器和版本**　在默认解释器与 wheel 的 CPython ABI 不同的环境运行同一入口，确认 CLI 找到本机匹配解释器，且 `pythonRuntime` 与实测一致。只提供不同版本且没有原版本接口失败证据时应保留候选。补入原锁后，输入相同的用例，核对失败模块与名称、`repairHistory[].pinChanges`、原声明和成功记录的 `config.pythonPinChanges`。
9. **独立复验**　保留离线 wheel 的测试，成功后移去外部目录与下载设置。只保留安装记录的测试，指定归档的依赖目录并开启 `recorded`。在同一库存再次执行 `install verify ENTRY_ID` 和 `create build --draft ID --resume`。核对 `installation.file` 中的版本、`wheelLockSha256` 及各自的回执摘要。[本轮实验](../paper2component/domain_resources/README.md#安装反馈实验)分别记录了隔离重放和模型选项验证。

离线锁应覆盖该解释器环境中的整套依赖。`missingPythonModules` 只描述本次启动或固定用例发现的缺项。换成独立环境后，系统解释器原先能导入的包也可能需要补进锁。请核对上游声明、直接依赖和传递依赖，再执行 `install verify` 和 `create build --resume`。如果缺的是文件或本地配置，先核对报错中的入口与行号。

若两个环境都能匹配 5 个导入中的 4 个，各自遗漏的可能是不同模块。修复请求的 `choices[].unconfirmedImports` 逐个环境列出尚未匹配的导入，最多 16 个，只使用本次观察到的模块名。若尝试后已无可用组合，`guidance` 仍会说明此前发现的依赖分散问题。请在同一个隔离环境中核对整套依赖，先试导入，再用原审批重验。不要直接拼接两份锁。

## 回归测试

在仓库根目录运行。常规测试覆盖[终点与恢复动作](../../cli/tests/test-create-contracts.mjs)及[单入口安装、回执与修复](../../cli/tests/test-unified-install-verify-pipeline.mjs)。

```bash
pnpm run build
node --import tsx --test cli/tests/test-create-contracts.mjs cli/tests/test-unified-install-verify-pipeline.mjs cli/tests/test-paper-python.mjs cli/tests/test-paper-batch.mjs
```

在安装了 `bwrap`、Python 3、`venv` 并配置了具名 DSH Profile 的 Linux 环境中，可单独验证从缺包到补装、原稿复验、回执防篡改和库存隔离。测试使用本地构造的 wheel，涉及选锁时由实际 DSH 进程读取本地预设响应，不下载依赖，也不调用线上模型。

```bash
DSH_MED_TEST_PAPER_WHEELS=1 node --import tsx --test --test-name-pattern='a real offline wheel|automatic repair uses|a missing import discovered|pip feedback|installation feedback|changed import API|exact ABI|reviewed alternate pin|venv bootstrap|explicitly selected paper' cli/tests/test-paper-python.mjs
```

在已配置 DSH 的本机单独启用[宿主验收](../../cli/tests/test-create-dsh.mjs)。[原生 CLI 测试](../../cli/tests/test-bound-cli-runtime.mjs)还需将 `SAGEMED_TEST_DSH_PACKAGES` 指向本机 DSH 的 `node_modules/@deepseek-ai` 目录。

```bash
DSH_MED_TEST_CREATE_DSH=1 node --import tsx --test cli/tests/test-create-dsh.mjs
DSH_MED_TEST_CREATE_DSH=1 node --import tsx --test cli/tests/test-paper-batch.mjs
# 原生测试从临时目录加载脚本。若宿主会隔离 /tmp，将 PRIVATE 指向 /tmp 之外的私有工作目录。
fixture_dir="$(mktemp -d "${PRIVATE:?请先设置本批次私有目录}/.local-dsh-fixture.XXXXXXXX")"
TMPDIR="$fixture_dir" SAGEMED_TEST_CLI_NODE=/usr/bin/node \
  node --import tsx --test --test-name-pattern="^native DSH sandbox" cli/tests/test-bound-cli-runtime.mjs
find "$fixture_dir" -depth -type d -empty -delete
```

### 12 月 18 日按候选原因复验

沿用 D01 同一批 100 篇论文的 420 个组件，复核结果见[逐项统计](../paper2component/runs/d01-feedback-20261216T1405Z/README.md)。本次选取候选复验，保留此前 227 个通过版本及其报告。

- Linux x86_64、Node.js 24.11.1、Python 3.12.3、DSH 0.2.2-rc.2。对 19 个固定提交静态复核后，将安装过程与扫描分开。在断网的 Bubblewrap 环境复验 8 个原入口和 17 份重新收集的制品，按锁复用 8 个只读 Python 环境。第 2241 篇另一个脚本入口两次通过安装和启动探测，结果只计为一次脚本预览。
- 用 DSH 的 `deepseek-v4.1-flash-1017` 复查论文任务。第 2241 和 2462 篇各有 1 个 Skill 完成首次用例冻结、盲跑、独立复验、`create build`、`install verify` 和 `--resume`。两项都从空库存重新登记为 `candidate`，用相同检查摘要获得新的通过报告与回执。该轮结束时有 229 个通过项。
- 将 1 个已审阅的 MCP 服务装入单独的 DSH Profile，仅核对工具清单，没有调用工具。原绑定名称不可见，修订还需覆盖原需求，未新增通过项。
- 本轮取回的 161 个 wheel 和 8 个临时 Python 环境在验证后清理。离线重新导出时，[清单](../paper2component/domain_resources/SHA256SUMS)的 306 个文件逐字节一致，原有 309 条论文 QA 记录未变，新增 2 条。离线导出只核对已保存的证据，重装时仍需可用的固定来源或本地包。
- 在 Linux 执行完整测试，698 项通过、0 项失败、5 项跳过。其中原生 DSH 沙箱项另行启用后通过，4 项依赖本机没有的桌面环境。连续两次构建的 929 个文件相同。目录校验、`npm pack --dry-run` 与独立安装包冒烟测试通过。

### 12 月 18 日用 DSH 验证安装修复

在 Linux x86_64、Node.js 24.11.1、Python 3.12.3、DSH 0.2.2-rc.2 上，用 `paper-feedback` Profile 和 `deepseek-v4.1-flash-1017` 验证[安装反馈流程](../../cli/commands/create/python-install-feedback.ts)。这项测试使用本地构造的 Python 包和真实模型调用，单独统计。没有把测试项目加入论文安装表。

运行 `install repair run ID --max-rounds 10`，CLI 只列出当前可试的锁和上次失败原因。每轮新选择都由新的 DSH 会话返回。CLI 核对选择序号与锁摘要，再隔离安装并探测入口。

| 轮次 | 上次失败原因 | 合格锁数 | DSH 选择及实测结果 |
|---|---|---:|---|
| 1 | 找不到 `paper_api` | 1 | 选取声明的 1.0.0，缺少入口使用的符号 |
| 2 | 导入符号失败 | 2 | 选择 2.0.0，仍缺同一符号 |
| 3 | 导入符号失败 | 1 | 选择 3.0.0，入口通过，测试项升为 `formal` |

三轮的选择均可从 `repairHistory` 的候选摘要、序号和 DSH 响应摘要复核。期间触发一次限流，重试没有占用新的修复轮次。移除临时选锁目录后，`install verify` 与 `create build --resume` 均通过。安装记录保留最终锁摘要及 `paper-api` 从声明 1.0.0 到实装 3.0.0 的变化，组件 ID 和制品版本未变。这一例只验证已有安装环境的复用，空库存重装另验。

本轮完整回归启用了 DSH 宿主和离线 wheel 测试。713 项通过，4 项因缺少桌面宿主跳过，0 项失败。两次构建的 932 个文件逐字节一致。目录校验、`npm pack --dry-run` 与独立安装包冒烟测试均通过。冒烟测试期间 Node.js 提示 `url.parse()` 已弃用。

### DSH 修订中断与恢复

- 用测试时钟让已发出的调用延迟返回。旧版本提前释放名额，返回时抛出 `lost model quota reservation`，已报告的用量丢失。修复后，排队超时的请求会让位，在途请求只结算一次。用独立子进程验证了退出后名额可回收。
- 在真实 DSH 宿主中用固定响应模拟 5-04 已完成、3-02 准备修订时耗尽预算。首次执行后已重验 1 轮，上限为 4 轮。CLI 正确保留原用例和可重验的草稿，剩余 3 轮中首次恢复占 1 轮，另有 2 轮可修复。未完成子稿没有生成验收文件。

### D01 本轮安装与重装核验

对[这批 420 个组件](../paper2component/runs/d01-feedback-20261216T1405Z/README.md)复查后，新通过 16 个 Skill，共 245 个 `formal` 和 175 个 `candidate`。新通过项逐个使用隔离环境执行构建和验收。在空库存中用相同的输入重新登记为候选，再用统一的 `install verify` 做独立重装验收。每项通过都要求两份不同的报告和对应回执。临时选锁测试项目未计入。

- 核对 245 个通过项的 490 份报告、490 份回执。原 229 个通过项的安装文件逐字节一致，原 311 条 QA 记录保持不变。论文侧新增 16 条 QA，主目录 9,916 条未改。
- 两次独立导出的 [322 份文件](../paper2component/domain_resources/SHA256SUMS)逐字节相同。写入后用归档证据再次导出，结果一致。[批量回归](../../cli/tests/test-paper-batch.mjs)在更新后的清单上重跑，39 项全部通过。
- 核对 312 个固定下载地址和摘要，未重新下载这些依赖。公开的安装记录不含本地路径、密钥或安装包。
- 预检 27 个组件的 67 条依赖和绑定。已登记依赖都能匹配。移除用户入口后，21 个依赖这些入口的组件在下载前提示缺项。预检不代替宿主加载和联合验收。

### D01 跨机器复用前的检查

以本轮修复前的 229 份安装记录为基准，核对首次验收与空库存重装的 458 份报告、458 份回执和 QA 资格。检查了 296 个 wheel、16 个解释器相关归档的 HTTPS 下载地址和摘要字段。这里只核对记录，未重新下载这批文件。

[复用入口](../../docs/examples/metaharness/paper-reuse.mjs)检查了 27 个组件的 67 条关系。模拟目录缺项时，下载前就能列出全部缺失目标。读入已登记的依赖后，67 条均匹配。`requires[].version` 核对登记版本。新建工具的 `bindings[].version` 是制品摘要，在联合验收时核对。其余组件没有需要预先登记的图谱关系。

### D01 复核固定用例修订范围

在同一轮 100 篇论文的 420 个新建组件中，对 179 个 Skill 做了只读回放。检查使用原草稿、执行步骤和实际绑定列表，未调用模型或重新安装。

- **143 个没有实际绑定。** 逐份把原步骤交给修订校验，回传计划与原计划完全相同。另加输入、输出、完成条件、工具、关系或资源字段时，CLI 全部拒绝。
- **其中 15 个有必需依赖。** 不能靠独立用例晋级。另有 2 个只声明了可选工具，实际绑定为空。原声明保留，执行时不得调用该工具。
- **36 个已绑定工具。** 全部拒绝按无绑定 Skill 修订。对应能力需按实际接口和依赖验收。

### D01 前次从空库存重新安装

- 论文组件与原目录使用同一套 YAML 安装规格和 Entry QA 判定。原目录 9,916 项的资格保持一致，9,742 项 `formal`、174 项 `candidate`。论文的 420 个新建组件在[独立清单](../paper2component/domain_resources/README.md)统计。原 184 个通过项保持原安装配置，前次 189 条 QA 和 23 份锁全部匹配。
- 以 Linux x86_64 为目标，使用 Node.js 24.11.1、Python 3.12.3 或 3.10.12、DSH 0.2.2-rc.2。在全新用户库存中按依赖顺序恢复 227 个已审阅版本，登记时全部为 `candidate`。153 个 Python CLI 从固定 GitHub 提交重新取回 234 个去重文件，逐件核对 SHA-256。另一个 GitHub 命令按原安装入口验证。另用文档里的交付命令对 Python CLI、GitHub 命令、Skill 和 DSH 插件各完成一次导出、预览与登记。Skill、插件和独立检查从获授权材料恢复。
- 针对新库存逐项执行 `install verify`。227 项均得到新的成功报告和磁盘回执，其中 73 项核对了独立检查。104 个入口复用了 28 套与解释器和依赖锁匹配的只读环境。入口之间不共用验收结果。这里只统计单项复验。原稿的固定用例、工具可见性和联合验收仍按各自的审阅版本核对。
- 实测下载 322 个 wheel 和 16 个系统包，核验地址、文件大小及摘要。在兼容解释器中，28 组通过项的锁和 7 组候选复验锁分别通过 pip 检查，覆盖 1,783 条包引用。通过项用到 296 个不同的 wheel，候选复测再用到 17 个，其余 9 个仅留在本机的备选清单中。记录中包含系统包的获取信息，CLI 不自动安装系统解释器。安装包可按需获取，无需保留在安装记录中。
- 第 2022 篇的两项 Skill 均通过单项检查和联合验收，6 个必需绑定均可见。还有 3 项功能待补，整稿为 `E03`。第 2485 篇的原绑定不可见，保留候选。必需工具是否可用和安装器是否通过分别记录。

### 清理安装包后怎样验证可恢复

移除本批次的下载包与临时检查环境后，在原审批下选取第 2274 篇的 3 个 CLI。将 `DSH_MED_PYTHON_WHEEL_LOCK` 指向 `013d06db` 开头的完整依赖锁，启用 `DSH_MED_PYTHON_WHEEL_FETCH=recorded`。使用[批量复验命令](../../docs/examples/metaharness/paper-recheck.mjs)重新获取 56 个 wheel，逐件核验文件大小及摘要，在断网的 Bubblewrap 中只准备一次环境。

3 项的 `install verify` 和 `create build --resume` 均通过，6 份报告和相应的磁盘回执分别校验。结束后未留下 wheel 或虚拟环境。清理后从私有记录再次导出，`SHA256SUMS` 中的 304 个文件与仓库记录逐字节相同。

### 共用 QA 和安装复验回归

- `DSH_MED_TEST_CREATE_DSH=1 DSH_MED_TEST_PAPER_WHEELS=1 node --import tsx --test --test-concurrency=3 --test-timeout=420000 cli/tests/test-*.mjs` 共 693 项，通过 688 项，失败 0 项，跳过 5 项。按前文单独补跑原生 DSH 沙箱后累计通过 689 项，另 4 项需要 DSH Desktop 环境。
- [共用的 QA Schema](../../docs/schemas/entry-qa-policy.schema.json)通过正式目录与论文批次两份策略文件的检查。另用 168 种状态组合核对 Schema、策略读取和 CLI 资格判定。已验证门槛包括凭据延期、只安装、必需资源补齐、真实工具可见性、合装冲突、单轮无有效提案和第 10 轮的成败边界。
- Linux x86_64，Node.js 24.11.1，DSH 0.2.2-rc.2。类型检查、提示词同步、目录校验、独立包校验和与冒烟检查通过。重复构建的 929 份文件逐一相同。`npm pack --dry-run --ignore-scripts` 的 7,279 个文件包含共用 QA Schema，排除了测试清单和安装包。独立包构建时仍有 Node.js 的 `DEP0169` 弃用提示。

### 12 月 17 日安装反馈回归

- 常规与集成用例在 Linux x86_64、Node.js 24.11.1 和 DSH 0.2.2-rc.2 下运行。`DSH_MED_TEST_CREATE_DSH=1 DSH_MED_TEST_PAPER_WHEELS=1 node --import tsx --test --test-concurrency=3 --test-timeout=420000 cli/tests/test-*.mjs` 共 667 项，662 项通过，0 项失败，5 项跳过。另行设置上面的原生沙箱环境后补验通过 1 项。合计 663 项通过，余下 4 项需要 Desktop 集成环境。
- 两次构建的 923 份文件逐项相同。类型检查、提示词同步、目录校验、npm 打包范围和带 SHA-256 的独立包冒烟测试通过。`npm pack --dry-run --ignore-scripts` 列出的 7,271 个文件包括运行时代码与 Schema，未含论文实测目录或私有依赖包。 打包时 Node.js 提示 `DEP0169`（`url.parse()` 已弃用），校验和冒烟测试均通过。
- 在断网 Bubblewrap 内提供 Python 3.12.3 和单独准备的 3.10.12。3.12 为默认解释器时，重验可以根据 wheel 标签选择 3.10。测试依赖先单独联网取材和核验，安装时从本地按锁读取。CLI 不会自行下载解释器。
- 解释器故障对照使用第 796 篇的 9 个新建组件。测试沙箱将 3.10 的引导包挂到共享目录，Python 3.12 的 `ensurepip` 因此失败，3.10 仍能初始化。相同故障下，加入 `venv-setup` 反馈后通过数从 2 恢复为 5。修正沙箱挂载后两种解释器均能创建虚拟环境，仍有 5 个通过。每次回放沿用同一审批和同一组 21 份锁。 同一旧环境中第 387 篇的额外对照进程中断，未计入结果。该篇的独立安装和原稿复验均已完成。
- 当时的实测使用旧版排序逻辑。合并锁目录后，从空库存重放 5 篇论文的 39 个新建组件。36 次额外重验中，17 次按本地排序选择，19 次优先使用同稿内已经实测成功的组合。33 个通过项和 6 个候选的状态均与归档相同，包括本轮新增的全部 21 个通过项。
- 另用 DSH 配置中的 `deepseek-v4.1-flash-1017` 验证版本反馈。测试包固定在 1.0.0 时，CLI 先重现导入名称不匹配。模型在 2.0.0 和 3.0.0 两个已审阅选项里选中 3.0.0，第二次重验通过。移去外部目录续跑，仍得到相同的依赖锁与版本变化记录。该测试包不参与论文统计。
- [论文实装与候选缺项](../paper2component/domain_resources/README.md#安装反馈实验)按真实制品单独记录。`formal` 表示适用的本地工程检查通过。安装和加载结果不评价模型效果、研究结论或临床适用性。

### 12 月 17 日较早的安装回归

- Linux x86_64、Node.js 24.11.1、Python 3.12.3、DSH 0.2.2-rc.2。论文回放在断网的 Bubblewrap 环境中运行。宿主测试使用真实 DSH 和脚本化模型回复，单独的按锁下载测试才访问 PyPI。
- `DSH_MED_TEST_PAPER_WHEELS=1 DSH_MED_TEST_CREATE_DSH=1 node --import tsx --test --test-concurrency=3 --test-timeout=420000 cli/tests/test-*.mjs` 共 653 项，648 项通过，0 项失败，5 项跳过。按上面的命令另行启用原生 DSH 沙箱后，该项通过。剩余 4 项需要 DSH Desktop。
- 验证第 10 轮修复成功与第 10 轮仍失败两种边界。缺包、安装冲突和临时故障共用重验次数。核对过子模块缺失、用例中延迟导入、无可用依赖锁、摘要变化、同稿多套依赖、配置补齐和独立下游继续验收。
- 两次构建的 920 份输出逐文件一致。类型、提示词同步、目录验证、npm 包文件范围和独立包冒烟测试通过。官方目录仍为 9,916 个入口，含 9,742 个 `formal` 和 174 个 `candidate`，与上面的论文组件清单分开统计。

### 12 月 16 日安装回归

- **本机环境**　Linux x86_64，Node.js 24.11.1，离线复验使用系统 Python 3.12.3，DSH 的 Skill 加载检查使用 `0.2.2-rc.2`。
- **常规测试**　`node --import tsx --test --test-concurrency=3 --test-timeout=320000 cli/tests/test-*.mjs` 共 647 项，629 项通过，18 项按环境跳过。与打包并发执行时，有一项 MCP 参数检查超过其内置的 20 秒时限。未改动该测试，单独重跑与降低并发后的全套重跑均通过。
- **另行开启集成测试**　启用 `DSH_MED_TEST_PAPER_WHEELS=1 DSH_MED_TEST_CREATE_DSH=1` 后，`test-paper-batch.mjs` 和 `test-paper-python.mjs` 的 25 项均通过，包含部分常规用例。另有 10 项 DSH 宿主测试和 1 项原生 CLI 测试通过。
- **安装与发布检查**　重复构建的 914 个文件逐一核对一致。类型检查、提示词同步检查、`npm pack --dry-run`、独立包校验和与冒烟测试均通过。`catalog validate` 核对的主目录共 9,916 项，含 9,742 项 `formal`、174 项 `candidate`。这个数字未并入论文生成的本地组件。

### 早期安装回归记录

2026-12-16 在 Linux、Node.js 24.11.1、Python 3.14.7 上通过类型检查、重复构建摘要对比、目录校验和 `npm pack --dry-run`。常规测试 622 项，以 `--test-concurrency=10` 运行通过 605 项，另有 17 项需特定环境。在本机 DSH 上单独通过 10 项宿主验收、2 项批处理宿主测试和 1 项原生 CLI 测试。合计通过 618 项。其余 4 项依赖 DSH Desktop，当前环境未运行。

- 独立安装包通过校验和检查和冒烟测试。解压后再次加载图谱 Schema，确认拒绝无效快照，并验证 Python 扫描器能收集入口导入的本地模块。
- [Python 仓库回归](../../cli/tests/test-paper-python.mjs)使用固定提交的模拟 GitHub 响应，在本机实际安装和调用普通计算函数、`argparse` 脚本和含 5 个源码文件的包。多文件函数输入 `{"x":7}` 返回 `{"result":9}`。修改间接依赖后调用被拒绝。另核对 `inspect --section interfaces`、循环导入、缺失和链接文件，未运行完整 Biomni 仓库。
- 宿主验收使用真实本机 DSH、隔离目录和脚本化模型回复。原生测试使用 `/usr/bin/node` 作为子进程入口。缺少必需工具时还比对了快照中两项 Skill 的安装资格和本次可用性。
- [批处理回归](../../cli/tests/test-paper-batch.mjs)覆盖重复编号、单篇材料失败、断点恢复、跨进程限流、预算暂停和续跑、脚本与用例变更、主项统计和验收结果。
- 20 份合成 PDF 并发演练中，预设无选项的 18 份到 E01，1 个 Skill 和 1 个插件到 E04。注入的 429 经退避恢复。另用 2 份输入核对预算耗尽、提高预算和续跑。
- [2026-12-16 D01 重新实测](../paper2component/runs/d01-foundation-20261216T0957Z/README.md)使用 5 个隔离库存。100 篇中 55 篇进入安装验收，17 篇已有组件但缺少通过的独立检查，28 篇没有组件。共导出 55 份图谱快照并核对 Schema 和摘要。第 1738 篇插件在不改动独立检查的情况下经 2 次重验通过。第 0391 篇的两个 Python CLI 另做 8 个固定用例，自动回放结果一致。第 2546 篇的两个 CLI 补齐离线依赖后沿用原 ID 与版本通过重验。第 3061 篇补齐同一模块后仍缺本地文件，保留为 `candidate`。
- 2026-12-15 的两批 100 篇论文和 8 篇复测均使用保存的验收记录回放。其中 13:12 UTC 批次的 100 篇共 658 组功能，其中 124 组主项通过。另对其中有联合验收记录的 53 份构建[重新校验图谱](../paper2component/logic/03-schema-prompts.md#graph-snapshot)，覆盖 118 个新建组件。53 份通过结构与摘要检查，1 份可送审。没有重新安装这批组件或调用在线模型。

[2026-12-07 目录安装核查](./组件安装问题核查与解决方案.md)保留当时的环境、计数和安装证据。

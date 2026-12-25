<!-- LOCKED: false -->

# 论文组件的安装与 QA 记录

**全量论文**　[本机批次目录](../runs/recovery-20261220T0520Z/README.md)保存全量复验结果。查[组件表](../runs/recovery-20261220T0520Z/domain_resources/paper-components.json)、[安装规格](../runs/recovery-20261220T0520Z/domain_resources/install/specs/)、[依赖锁](../runs/recovery-20261220T0520Z/domain_resources/install/pinned_deps/)、[QA 资格](../runs/recovery-20261220T0520Z/domain_resources/policies/entry-qa-policy.json)和[候选缺口](../runs/recovery-20261220T0520Z/domain_resources/observations/candidates.json)。[机制清单](../runtime_controls/inventory.json)是同批通过项的子集。批次目录和隔离库存仅保存在跑批机器上。

**D01 的 100 篇样本**　[批次总表](./paper-components.json) · [安装规格](./install/specs/) · [QA 记录](./policies/entry-qa-policy.json) · [候选缺口](./observations/candidates.json) · [安装测试](../../install/README.md) · [返回流程](../logic/README.md)

从 `paper-components.json` 里的 `entryId` 找组件。`status` 只有 `candidate` 和 `formal`。论文编号用于追溯来源，整稿交付结果见[四个终点](../logic/04-termination-points.md)。

## 论文来源的组件

移交时保留 `SHA256SUMS`。`paper-reuse.mjs` 在读取安装规格时核对同一清单中的组件表、YAML、QA 策略和所需的依赖锁、来源、安装要求及本地扩展。读取前后清单必须一致。批量读取共用一次核验，遇到重复 ID、重复规格或跨目录选择时整批退出。私有移交包可以另列收据，操作只访问选中规格引用的安装材料。摘要用于核对一致性，接收方仍从 candidate 开始本地验收。

**缺失的 Python 模块**　`attempt.missingImports` 取自沙盒实际报错及同一环境中的缺包探测。只有当前版本、安装报告和缺失列表都吻合时，才从固定提交中经摘要核对的文件重建 `importSites`。按缺失顺序检查前 32 项，每项保留一处绝对导入的文件、行号、源码摘要和实际模块名。`direct` 仅表示模块顶层语句。静态位置用于查找源码和依赖声明，不能证明该分支执行过，也不能推出发行包名。复验仍需完整、经审阅的依赖锁。

**启动时缺少输入文件**　`inputBinding` 只记录 `FileNotFoundError` 对应的读取接口、固定仓库版本、报错位置和源码摘要。若能唯一定位路径变量，`declaration` 给出变量名、源码文件、行号和文件摘要。程序不求值、不打开输入文件，也不把观察到的变量名当作授权。直接写在源码里的路径不进入交接记录。修订稿的观察只属于该版本。

安装记录和机制清单各有一份 `SHA256SUMS`。中断后请用同一份试验清单重放导出。写入器先检查旧版和预期新版的摘要，逐个回读新文件后才清理已替换的历史记录并提交摘要。遇到无法对应任一版本的文件会停止。交付前核对两份清单，不能根据目录是否存在判断安装成功。

<!-- paper-components-begin -->

共 100 篇论文，88 篇有新建组件。复用已有入口不计入下表。

| 类型 | 新建 | 初次 formal | 复验 | 新增 formal | 当前 formal | 当前 candidate |
|---|---:|---:|---:|---:|---:|---:|
| Skill | 179 | 53 | 35 | 35 | 88 | 91 |
| CLI | 238 | 48 | 122 | 106 | 154 | 84 |
| DSH 插件 | 3 | 3 | 0 | 0 | 3 | 0 |
| 合计 | 420 | 104 | 157 | 141 | 245 | 175 |

复验 157 个，141 个通过，16 个保留为候选。其中 10 个是上游恢复后新登记的下游入口，已计入复验总数。

<details>
<summary>逐篇查看复验结果、Python 导入缺项和所用依赖锁</summary>

| 论文编号 | 初次缺少的模块 | 复验数 | 新增 formal | 复验仍缺的模块 | 依赖锁摘要前 12 位 |
|---:|---|---:|---:|---|---|
| 53 | `openai` | 1 | 0 | — | `074138ff9413` |
| 153 | `numpy`、`pandas`、`torch`、`tqdm` | 3 | 3 | — | `c1382021dc27` |
| 220 | — | 1 | 1 | — | — |
| 258 | `dotenv`、`langchain`、`langchain_core`、`langgraph`、`pydantic` | 6 | 0 | — | `e7b15226dcd4` |
| 281 | — | 1 | 1 | — | — |
| 292 | `pydantic` | 6 | 6 | — | `9ab95bde4dbb`、`afd49a277042`、`c1382021dc27` |
| 306 | — | 1 | 1 | — | — |
| 329 | — | 1 | 1 | — | — |
| 371 | — | 1 | 1 | — | — |
| 387 | `SimpleITK`、`dashscope`、`faiss`、`monai`、`numpy`、`openai`、`pandas`、`scipy`、`sentence_transformers`、`torch`、`torchvision` | 13 | 13 | — | `79a11b80a202`、`8bc930f23b99` |
| 391 | — | 4 | 4 | — | `e3bb88972b1a` |
| 423 | `dashscope`、`pydantic`、`pydantic_settings`、`sqlalchemy` | 4 | 4 | — | `441353c6d15b` |
| 434 | — | 1 | 1 | — | — |
| 482 | — | 1 | 1 | — | — |
| 493 | `httpx` | 1 | 0 | — | `9ab95bde4dbb` |
| 576 | — | 1 | 1 | — | — |
| 624 | `langchain`、`langchain_core`、`langgraph` | 10 | 10 | — | `40bed787c93b`、`acb3b312bdc8` |
| 637 | — | 1 | 1 | — | — |
| 676 | `modelscope` | 1 | 1 | — | `c6d9cd54c384` |
| 681 | — | 2 | 2 | — | — |
| 796 | `networkx`、`numpy`、`obonet`、`pandas`、`tqdm` | 5 | 5 | — | `090d35fa0b8f`、`36028f36dd78` |
| 2022 | — | 2 | 2 | — | — |
| 2185 | — | 1 | 1 | — | — |
| 2201 | — | 1 | 1 | — | — |
| 2217 | `medmem_agent` | 5 | 5 | — | `afd49a277042` |
| 2233 | — | 2 | 2 | — | — |
| 2241 | — | 6 | 6 | — | `f79af3506b0e` |
| 2251 | — | 1 | 1 | — | — |
| 2257 | — | 2 | 2 | — | — |
| 2274 | `datasets`、`httpx`、`openai`、`torch`、`tqdm`、`transformers` | 6 | 6 | — | `013d06dbbc6a`、`64596557d072` |
| 2289 | `matplotlib`、`numpy`、`pandas`、`sklearn`、`timm`、`torch`、`torchvision`、`tqdm` | 3 | 3 | — | `465d95bec6cb` |
| 2371 | `accelerate`、`datasets`、`faiss`、`numpy`、`retrying`、`torch`、`tqdm`、`transformers`、`wandb` | 8 | 8 | — | `554d28f30872`、`876e4528503a` |
| 2379 | `datasets`、`docstring_parser`、`jsonlines`、`openai`、`tenacity`、`tqdm`、`utils` | 13 | 13 | — | `813ff29e99bc`、`f88c80d225dc` |
| 2382 | `gymnasium`、`matplotlib`、`numpy`、`peft`、`sklearn`、`stable_baselines3`、`torch`、`tqdm`、`transformers` | 4 | 4 | — | `592c41948a17` |
| 2389 | `cohere`、`filelock`、`numpy`、`openai`、`torch`、`transformers` | 4 | 4 | — | `22f9fe305e81` |
| 2396 | `numpy`、`openai`、`sentence_transformers`、`tqdm` | 5 | 0 | — | `d57c2014d6de` |
| 2451 | — | 2 | 2 | — | — |
| 2462 | — | 1 | 1 | — | — |
| 2463 | `dotenv`、`llava`、`torch`、`transformers`、`videollama2` | 1 | 1 | — | `d57c2014d6de` |
| 2474 | `Bio`、`bs4`、`datasets`、`faiss`、`numpy`、`torch`、`transformers` | 9 | 9 | — | `876e4528503a`、`b135a1740b0d` |
| 2505 | — | 1 | 1 | — | — |
| 2515 | — | 1 | 1 | — | — |
| 2522 | `openai`、`pandas`、`ratelimit`、`tenacity`、`torch`、`transformers` | 1 | 1 | — | `439537fcbe3e` |
| 2530 | `datasets`、`dotenv`、`numpy`、`pandas`、`sklearn`、`torch`、`transformers` | 3 | 3 | — | `0ccc472e77b7` |
| 2547 | — | 1 | 1 | — | — |
| 2672 | — | 1 | 1 | — | — |
| 3018 | — | 2 | 2 | — | — |
| 3046 | `agents_helper`、`autogen`、`pandas` | 2 | 2 | — | `514b740396e3`、`c1382021dc27` |
| 3057 | `numpy`、`openai` | 3 | 0 | — | `afd49a277042` |
| 3175 | `faiss`、`numpy`、`scispacy`、`spacy`、`torch`、`tqdm`、`transformers` | 1 | 1 | — | `a44de956ed90` |

缺项只列导入时实际报告的模块。没有模块报错的入口仍可能缺文件、配置或其他条件。用锁摘要在 [组件清单](./paper-components.json) 的 `wheelLocks` 中查找所选包的文件名、版本和 SHA-256。

</details>

### 本轮候选缺口

73 篇论文有通过项。QA 共 327 条，覆盖 245 个通过项和 82 个有安装观察的候选。另有 93 个候选没有匹配的安装观察。

按下一步操作去重计数。每个候选只列一次，具体原因见[候选记录](./observations/candidates.json)。

| 下一步 | CLI | Skill | DSH 插件 | 合计 |
|---|---:|---:|---:|---:|
| 补齐必需资源或端点 (`configure-resource`) | 14 | 4 | 0 | 18 |
| 核对输入和预期的依据 (`review-cases`) | 0 | 63 | 0 | 63 |
| 核对启动所需的配置 (`review-configuration`) | 23 | 0 | 0 | 23 |
| 核对缺失的包和适用版本 (`review-lock`) | 11 | 0 | 0 | 11 |
| 审阅重新收集的源码 (`review-rescan`) | 2 | 0 | 0 | 2 |
| 核对规程和执行结果 (`review-skill`) | 0 | 2 | 0 | 2 |
| 核对固定提交、源码根目录和缺失文件 (`review-source`) | 24 | 0 | 0 | 24 |
| 核对启动时读取的文件或资源 (`review-startup`) | 3 | 0 | 0 | 3 |
| 复验安装、工具名与可见性 (`verify-profile`) | 0 | 1 | 0 | 1 |
| 先验收必需依赖 (`verify-upstream`) | 7 | 21 | 0 | 28 |

<!-- paper-components-end -->

## 怎样核对一条记录

| 查什么 | 查哪里 |
|---|---|
| 当前版本与原始版本 | 总表中的 `version`、`initial`、`recheck`。若修订产生新身份，`originalEntryId` 和 `revisionOf` 指回旧稿。只统计当前入口一次 |
| 安装来源与证据 | `distribution.file` 指向原目录格式的 YAML。`install.specifier` 固定入口，`source` 固定来源，`verification` 记录实测范围。`distribution.sha256` 校验文件 |
| 具体安装条件 | 总表的 `installation` 记录必需配置名、工具、版本、依赖和报告摘要。解释器的补测结果见 `distribution.supplementaryRuntime`。从空库存复验的时间、平台和摘要见 `distribution.replay` |
| 第三方依赖 | [原始锁](./install/pinned_deps/)与 [pip 约束文件](./install/requirements/)共用 `wheelLockSha256`。前者列文件名和摘要，后者供 pip 下载。补充系统包由 `runtimeLockSha256` 关联到同目录下的 JSON |
| 资格依据 | 总表 `distribution.qaIdentity` 或候选记录 `qaIdentity` 对应 `policies/entry-qa-policy.json` 中的 `records`。核对状态、安装、启动、时间和证据摘要 |
| 还缺什么 | [候选记录](./observations/candidates.json)的 `reasonCode` 和 `nextAction` 指向首要缺口。`pendingDependencies` 列出直接依赖，`pendingRootDependencies` 列出应优先复验的上游。额外试装的锁在 [observations/pinned_deps/](./observations/pinned_deps/)，与通过项相同的锁只存一次 |

### 同一套判定

安装规格由[目录解析器](../../../cli/core/catalog/catalog.ts)读取。批次专有的复现信息放在[总表的交接字段](../../../docs/schemas/paper-install.schema.json#/$defs/handoff)。`user-*` 入口需要同一个用户库存身份和版本。公开目录对固定上游来源的要求保持不变。

- [原目录 QA](../../../cli/core/catalog/entry-qa-policy.ts)统一计算身份、安装资格和凭据条件。两处策略文件遵循[共用 QA Schema](../../../docs/schemas/entry-qa-policy.schema.json)。安装与启动适用的阶段必须通过，`not-applicable` 表示该阶段对该类型不适用。
- 已有策略允许部分明确声明必需凭据、安装成功且入口标记为 `configure` 的受支持来源延后启动。缺模块、模型、数据集，或导入时异常退出，都不能据此获得资格。只存配置名。 `--install-only` 只检查安装，主动跳过启动不具备升级资格。
- 通过项的 `evidenceSha256` 指向磁盘回执。安装失败或待配置时指向报告，单项通过但合装失败时指向联合验收图谱。没有匹配安装观察的草稿只记缺口。
- 修订会重新核对审阅摘要、原始材料、版本和验收证据。原审批只对原制品有效。独立用例与联合验收仍须按目标通过。结果仅用于本地工程验收，正式发布还需目录维护者审查。

### 如何使用候选证据

1. 先核对入口、版本和 `reviewDigest`。`attempt` 是该版本的观察。`rescan.failedCheck` 属于重新收集的独立制品，`rescan.preview` 保存替代入口的试装记录。它们都不能直接让原入口通过。
2. 本地模块、字节码提示或符号缺失先查源码。确认为第三方依赖时按平台、解释器、版本和锁选择可复用的环境。`startupFile` 只给出相对文件名，`startupConfigRefs` 只给出配置名。
3. `cases.audit` 为 `unresolved` 时，可按 `cases.issues` 区分原文缺依据、输入条件不足、返回不合规、答案分歧和精度差异。[固定用例说明](../logic/termination-analysis/fixed-cases.md)列出处理方法。观察中不保存预期答案或模型自由文本。
4. 完成配置或修复上游后，复验相同绑定。调用方自身缺少用例或独立检查时，`nextAction` 先指向这项缺口。`pendingRootDependencies` 仍保留，未完成的检查与依赖它的下游不计入可立即重验的数量。组件身份改变时检查 `originalEntryId` 与 `revisionOf`，按新摘要重验。重验沿用同一用例和摘要。首次生成用例要独立核对并冻结。显式[修订旧预期](../logic/termination-analysis/fixed-cases.md#修订已有用例)由 DSH 另存新版，保留原文件。回填前核对新旧摘要、推导和实跑会话、审批与安装证据。
5. 已安装或指定的原锁可直接重放。修复中，CLI 优先列出同项目已通过的匹配环境，哪怕只有一项也由 DSH 结合真实报错和安装历史选择编号。CLI 只安装已审阅的组合。没有有效提案就保留原配置。


### 分清启动证据和功能证据

本批 154 个 CLI 通过项中，153 个 Python 入口只有启动证据，包括 141 个函数或方法和 12 个脚本。另 1 个使用仓库声明的命令。[按当前版本复核](../runs/d01-feedback-20261216T1405Z/README.md#12-月-18-日按当前版本复核验收范围)列出其余候选的情况。

- 要实测函数或方法，先用 `create checks --draft ID --target TARGET --out FILE.json` 准备用例。审阅后用原 `--checks TARGET=FILE.json` 验收。`config.checksSha256` 对 Python 校验 JSON 内容，对独立脚本校验文件字节。两种检查材料都保留在私有交付目录。
- `config.requiredEnvRefs` 记录运行条件。`config.pythonGrantedRefs` 仅记录已授权给 Python 启动探测和固定用例的名称。接收方需要[按本机入口版本授权](../../../docs/cli.zh.md#从-python-仓库生成-cli)。配置值不进入安装记录。配置文件缺失须另外核对原仓库。
- `dependencyRecovery` 列出优先复验的上游和受影响的调用方。`create build --resume` 只重放原稿及已审阅的检查。若修改绑定或补扫源码，需在子稿上另行审阅。

## 安装反馈实验

从仓库根目录执行 `pnpm run build`。将 `SPEC` 设为 `distribution.file` 在本仓库的路径，`INPUTS` 设为有权交付的私有材料目录，`ENTRY_ID` 设为对应的入口 ID。复制记录时保留相对路径，先核验清单。

```bash
ROOT=tests/paper2component/domain_resources
(cd "$ROOT" && sha256sum --check --quiet SHA256SUMS)
REUSE=docs/examples/metaharness/paper-reuse.mjs
```

### 交给另一台机器

1. 提供方用同版本库存导出必要材料。按总表的 `entryId` 和 `version` 查找来源用户库存和正式库存，`INVENTORY` 指向包含这两个值的那份 `index.json`。有独立检查时加 `--checks "$CHECK_FILE"`。批次的独立脚本或 Python 用例见 `generate.json` 中对应的 `checks[].file`，文件在该篇的 `checks/` 下。`checks/<目标名>.json` 保存索引和会话摘要。导出时核对用例内容与 `config.checksSha256`。只向有权限的接收方交付所需的 `inputs.entry` 和 `inputs.checks`。公开记录不含生成正文、访问令牌和用户库存。
2. 接收方先登记依赖，再预览目标。`paper-reuse.mjs` 会在下载前列出未登记或版本不符的关系目标。`requires` 是必需依赖。已写进图谱的 `uses` 也需要找到原引用，登记时无需它先通过安装。Python 入口可用 `--fetch` 从固定提交恢复已记录文件并逐个验摘要，或改用 `--checkout "$CHECKOUT"`。其他类型省略这两个参数。复验前核对当前环境和工具权限。
3. 确认预览后加 `--apply` 写入用户库存。新恢复的入口从 `candidate` 开始。用原安装器验证，再按原流程检查用例、合装和交付范围。以前机器的通过记录不能替代本机验收。

```bash
# 提供方。INVENTORY 指向库存的 index.json。无独立用例时省略 --checks 及路径。
node "$REUSE" --spec "$SPEC" --inputs "$INPUTS" --inventory "$INVENTORY" --checks "$CHECK_FILE"

# 接收方。以下为 Python 入口。
node "$REUSE" --spec "$SPEC" --inputs "$INPUTS" --fetch
node "$REUSE" --spec "$SPEC" --inputs "$INPUTS" --fetch --apply
```

读接收方返回的 `entryId`、`checks` 和 `wheelLock`。后两项按需出现。`checks` 相对本次收到的 `INPUTS`，`wheelLock` 相对本批次的 `ROOT`。先核对摘要并审阅交付内容，再在本机运行检查。插件和 Skill 要配置可用的 DSH 运行时与具名 Profile。只传 `--apply` 不会执行独立检查。

```bash
# ENTRY_ID、CHECKS、WHEEL_LOCK 分别取上述返回值。未返回的字段留空。
(
  args=()
  if [[ -n "${CHECKS:-}" ]]; then args+=(--checks "$INPUTS/$CHECKS"); fi
  if [[ -n "${WHEEL_LOCK:-}" ]]; then
    export DSH_MED_PYTHON_WHEEL_LOCK="$ROOT/$WHEEL_LOCK"
    export DSH_MED_PYTHON_WHEEL_FETCH=recorded
  fi
  sagemed-cli install verify "$ENTRY_ID" "${args[@]}" --json
)
```

使用 `--checks` 时，目录项和用户库存的 Skill、插件共用独立行为检查和最小集成回合。安装机要有版本匹配的本地 DSH CLI 和 SDK。优先使用已配置的运行时。没有模型配置时，可设置 `DSH_FORGE_DSH_ENTRY` 为已安装的 `@deepseek-ai/dsh/lib/bin.js` 绝对路径，或使用全局 DSH。集成回合使用独立的 `probe` Profile 和确定性适配器，不需要把提供方的模型密钥交给接收方。

有 `requires` 的组件还要按原清单联合验收。单项检查不会替代组合的工具可见性检查。

### 复用已有环境

已有共享目录时，可以全程离线复装。`STORE` 里须有与所选锁完全相同的 `<摘要>.txt` 以及该锁列出的文件。安装器先读所选锁旁的 wheel，只从共享目录补缺失的文件。已有字节与摘要不一致时停止。缺少锁或共享目录时，先按下文核对公开下载来源。

```bash
DSH_MED_OFFLINE=1 \
DSH_MED_PYTHON_WHEEL_LOCK="$ROOT/install/pinned_deps/$LOCK.txt" \
DSH_MED_PYTHON_WHEEL_STORE="$STORE" \
sagemed-cli install verify "$ENTRY_ID" --json
```

按 YAML 的 `install.lock_file` 选定精确的锁。`recorded` 仅按[下载清单](./install/pinned_deps/wheel-sources.json)中已审阅的 HTTPS 地址取回文件，核对文件名、大小、平台和 SHA-256。不能联网时需提供相同文件或已验明的只读环境。没有 Python 锁的入口省略下面两个环境变量。有独立检查时带上验证所需的 `--checks`。

```bash
DSH_MED_PYTHON_WHEEL_LOCK="$ROOT/install/pinned_deps/$LOCK.txt" \
DSH_MED_PYTHON_WHEEL_FETCH=recorded \
sagemed-cli install verify "$ENTRY_ID" --json
```

`LOCK` 取总表中的 `installation.wheelLockSha256`，不含扩展名。轮到同一批的其他入口时，只有解释器、平台、锁、只读挂载与环境摘要都匹配才共用准备好的环境。每个入口在独立目录中写入自己的报告和回执。依赖版本跟随实装记录，`pythonPinChanges` 单列上游精确声明与实测版本的差异。

如需在相同平台预取，把 `ROOT` 和 `WHEELS` 设为绝对路径。执行 `(cd "$ROOT/install/pinned_deps" && python -m pip download --only-binary=:all: --no-deps --require-hashes -r "../requirements/$LOCK.txt" -d "$WHEELS")`。带 `build` 的本地扩展走 `./wheels/` 相对路径。请随锁保留原文件，核对[扩展交接步骤](../../install/README.md#如何交接仓内编译的扩展)。`WHEELS` 是临时下载目录，命令见 [pip download 文档](https://pip.pypa.io/en/stable/cli/pip_download/)。下载成功仅说明这些文件可获取。按[安装测试](../../install/README.md)核对解释器、原生库、必需配置和实装结果后可清理下载文件。

## 刷新记录

按[批量复验示例](../../../docs/examples/metaharness/README.zh.md#离线补装后更新论文组件清单)在私有位置生成并核对。使用 `--out tests/paper2component/domain_resources --update-readme` 更新记录和标记内统计。原始材料、安装报告和磁盘回执留在私有批次。导出到这里不会改动仓库根目录的正式记录。

```bash
node --import tsx --test --test-name-pattern='staged paper records' cli/tests/test-paper-batch.mjs
```

[历次实验与验证边界](../runs/d01-feedback-20261216T1405Z/README.md) · [怎样复核固定用例](../logic/termination-analysis/fixed-cases.md) · [候选复验 Schema](../../../docs/schemas/paper-candidate-observations.schema.json)

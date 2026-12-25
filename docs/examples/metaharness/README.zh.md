<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# Meta Harness 可复现实例

本目录提供合成 EHR 队列审计任务、上下文机制示例，以及论文批量生成与组件修复脚本。所有数据为人工构造，不对应真实患者。任务强调时间窗、重复记录、缺失值和分母定义，便于独立核对结果。

从零安装与完整步骤见 [逐步使用指南](../../metaharness.zh.md)。

| 文件 | 用途 |
| --- | --- |
| `cohort/data.json` | 合成输入，两组使用同一份字节 |
| `cohort/task.md` | 两组共用的计算规则与输出约定 |
| `cohort/plugin-spec.md` | 从论文方法出发填补能力缺口的实现规格，不含答案 |
| `cohort/conformance.test.mjs` | 独立编写的脏值、去重、缺失和时间边界检查 |
| `cohort/independent.mjs` | 宿主行为与完整 Agent 工具回合检查，复用 check 准入 |
| `cohort/reference.mjs` | 不调用生成插件的九字段独立评分 |
| `context/` | 上下文机制的方法笔记、独立验收、Harness 审阅补丁和合成任务 |
| `import-ecosystem.mjs` | 导入固定上下文与队列示例，并分别执行三层准入，不调用生成模型 |
| `mechanism.patch.json` | 修改编排和上下文提示的示例 |
| `benchmark.mjs` | 相同模型、数据与预算的原生/增强 DSH 对照及独立评分 |
| `paper-batch.mjs`、`paper-batch-report.mjs` | 批量生成论文组件并汇总验收结果 |
| `paper-recheck.mjs`、`paper-components.mjs`、`paper-reuse.mjs` | 离线补装 Python 依赖，导出和复现[论文来源的组件安装清单](../../../tests/paper2component/domain_resources/README.md) |
| `paper2plugin-repair-demo.mjs` | 以真实模型修复两种准入失败，并核对 Formal 检索与命名 Profile 安装 |
| `repair-plugin.mjs` | 用真实 DSH Agent 搭配 `med_cli` 修复未通过检查的组件 |
| `major-medical/` | 公开医学任务的批量执行与评分脚本，见其 [README](major-medical/README.zh.md) |

```mermaid
flowchart LR
  D["合成数据与任务"] --> N["原生 DSH"]
  D --> E["CLI 装配的 DSH"]
  P["论文与能力规格"] --> G["生成并测试 Plugin"]
  G --> E
  N --> V["独立结果核对"]
  E --> V
```

## 原生与增强 DSH 对照

完成指南中的模型配置、插件生成和独立验证后，在仓库根目录执行。输出目录与 Harness ID 必须尚不存在。

```bash
cd "$MED_REPO"
export DSH_PERMISSION_MODE=danger-full-access
node docs/examples/metaharness/benchmark.mjs \
  --out runs/my-cohort-pair \
  --id my-cohort-pair \
  --entry "$MED_ENTRY_ID"
```

该命令启动两个真实模型会话，会消耗 token。两组固定相同的模型、数据、用户提示、输出预算与权限，并保存答案、逐字段评分和用量。增强组增加专用工具及分析提示，因此比较的是完整 Harness。若工具失败但最终答对，反馈记为部分成功；不要只依据最终准确率判定某个插件成功或失败。

`context/` 可从方法笔记生成机制，在真实 DSH 中验收、入库并装配后执行任务：[完整示例](../../../README.zh.md#创造新组件)。

## PDF 批量生成与验证

[批处理流程图](../../../tests/paper2component/logic/diagrams/04-batch/paper-batch.svg) · [四个终点与恢复方法](../../../tests/paper2component/logic/04-termination-points.md) · [安装与验收回归](../../../tests/install/README.md)

首次使用新版批处理时请新建输出目录。旧版插件批次缺少自动分流、逐项检查和审阅记录，不能用作续跑断点。

先用 `metaharness setup` 配置 DSH 的运行目录、具名 Profile、模型和密钥环境变量名。在当前进程提供密钥。准备 `pdfinfo` 和 `pdftotext`。仅使用允许处理的公开材料和合成输入。批量生成会调用模型，并在本机 DSH 运行适用的 Skill 用例。

批次清单、检查点和安装记录使用严格 JSON。同一对象内的字段名必须唯一，Unicode 转义与解码后的同名字段算重复。不同记录可以使用相同的字段名。数值须为有限数。安装规格中的 YAML 另行校验。

输入清单包含 `items` 数组。每篇的 `number` 为唯一非负整数，`name` 用于说明来源。`artifact` 示例为 `{"format":"pdf","path":"papers/example.pdf","sha256":"完整的64位小写摘要","pages":8}`。复测同一份正文时可用 `{"format":"text","path":"papers/methods.txt","sha256":"完整的64位小写摘要"}`，按原文件字节核对摘要，再走同一套生成和验收。仅 PDF 需要 `pages`、`pdfinfo` 和 `pdftotext`。相对路径从清单目录解析。重复编号在派发前拒绝，单篇缺 PDF、摘要错误或页数不符会单独记录，其他论文继续。

| 清单中每项的 `route` | 对应的单篇命令 | 生成范围 |
|---|---|---|
| `"auto"` 或省略 | `create draft --from FILE --type auto` | 先提取功能，再检索、选型、判断复用或新建。同一篇可有多种组件。 |
| `"mechanisms"` | `create draft --from FILE` | 3-03 分别核对编排、上下文与记忆、权限治理、评价反馈。只为有原文依据且能在宿主内观察效果的角色生成插件。 |

同一角色可以有多个目标。每个角色保留一个主判断，有独立引文、触发动作和开关对照时可再保留至多两个独立目标。额外动作有误时，3-03 只让 DSH 补交这些动作，不重写已核对的主项。用 `mechanisms[].targetId` 匹配检查与制品。用 `create revise --draft ID --target ID --feedback TEXT` 修订已有依据的单个实现。CLI 重核原引文和计划，DSH 只重做这一个实现。重新评估论文证据用 `--role ROLE`。子稿需要单独审阅和验收。

只有本轮新拆出的动作才进 `3-03-effects`。独立会话只读已有动作和新增动作的宿主行为及已核实引文，不看拆分理由、实现和测试。逐项判断移除后消失的效果和仍保留的行为。只有 `distinct` 且引文匹配的才进入 4-05。`covered`、`uncertain` 或无法核对的答复记入 `evidenceDowngrades`，不改主项和沿用项。`--target` 重做实现时沿用已冻结的分工。

批次按计划中的目标 ID 逐一核对角色、原文依据和生成回执。每个目标绑定自己的组件 ID 和独立验收脚本。某个动作生成失败时，同一角色的其他已生成动作仍能验收。重放时，若出现目标丢失、多个目标共用一个制品或检查指向其他组件，先停止并核对记录。

`offline` 为可选布尔值。`true` 只使用已提供的材料，跳过自动探查关联仓库。模型生成与验收仍按配置调用具名 DSH Profile。清单、来源摘要和设置参与断点校验，修改后请用新的输出目录。两条路径共用生成、独立检查、审阅、安装与 QA。`summary.json` 的 `byRoute` 分开统计论文数、生成数、复用数及各自通过数。同一组件可能被多篇论文使用，去重数另看 `uniqueGenerated` 和 `uniqueFormalGenerated`。

材料来自本地时，`offline: true` 还会让复用项默认沿用目录结论，记录为 `verification.source = catalog`。它不能证明本机的工具可用。完成摘要审阅后，批量验收加 `--stage validate --verify-reuse`，单稿用 `create build --verify-reuse`。CLI 只为复用项恢复安装验证，保留原始材料和计划。遇到 `DSH_MED_OFFLINE=1` 时拒绝该选项。查看 `admissions[].verification` 区分本次安装和已有目录证据。

多个批次共用同一模型服务时，可在生成与验收命令中传入相同的 `--rpm 19 --pace-dir "$PRIVATE/pace"`。这里的 19 是请求频率示例。留空时沿用现有并发控制。指定 `--rpm` 后，CLI 按每分钟请求数均匀分配开始时间，未指定共享目录时只控制当前批次。共用目录时，各批按排队先后发起请求。共享队列只保存随机编号、进程号和到期时间，超时、退出或本地等待出错会让位。令牌预算、批内并发、审批摘要和安装结果仍按批次分别记录。排队超时不占实际模型请求次数。遇到 429，CLI 将下一次允许请求的时间写入共享目录。已在等候的请求醒来后也要复查，较短的等待时间不会覆盖较长的退避。已经发出的请求照常结算。只有共用配额的批次才需指定同一个目录。

批量脚本优先使用配置的 DSH 运行目录解析宿主入口。Linux 安装了 `/usr/bin/bwrap` 时，默认以 Bubblewrap 启动 Python 适配器的 `--help` 和固定用例。系统运行时与适配器只读，提供临时工作目录并隔离网络。可在进程环境指定 `DSH_MED_PYTHON`。选用 `/usr` 外的独立 Linux CPython 时，只读提供同版本标准库和对应的共享运行库（如有），遮蔽基础解释器的 `site-packages` 和 `dist-packages`，复制的虚拟环境使用自身已审阅的依赖。目录结构不符合要求时，保留失败原因。显式选择 `DSH_MED_PYTHON_PROBE_SANDBOX=bwrap` 时，无法隔离会报错，禁止静默改用普通启动。其他环境请先确认执行条件，`off` 使用常规启动。这个设置仅作用于 Python 探测，不覆盖整个 CLI，也不能代替代码审阅。

### 第一次运行

同一批次的输出、安装记录和回执放在同一个私有目录。将 `INSTALL_ROOT` 设为固定的安装记录根目录绝对路径，例如 `$HOME/.sage-install`。将 `BATCH_ID` 设为不含路径分隔符的新批次名。续跑时沿用这两个值和同一套库存。

```bash
umask 077
ROOT="${INSTALL_ROOT:?请设置安装记录根目录的绝对路径}/paper-components"
PRIVATE="$ROOT/${BATCH_ID:?请设置本批次名称}"
mkdir -p "$PRIVATE" "$ROOT/wheel-store"
export DSH_MED_USER_INVENTORY="$PRIVATE/inventory"
export DSH_MED_FORMAL_INVENTORY="$PRIVATE/formal"
export DSH_MED_PYTHON_WHEEL_STORE="$ROOT/wheel-store"
pnpm run build
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out "$PRIVATE/output" --stage generate --jobs 3
node docs/examples/metaharness/paper-batch-report.mjs --out "$PRIVATE/output"
```

新批次可在 `--stage generate` 时加 `--python-cases`。批次文件会记住该选项。函数和方法走[同一套 DSH 用例生成与重放](../../cli.zh.md#从-python-仓库生成-cli)。`generate` 绑定两个独立会话的复算结果、文件摘要和用例内容摘要。`validate` 校验通过后才交给已安装的命令执行。没有合格用例的目标暂缓登记，其他目标继续。已有批次沿用原验收要求。`summary.json` 的 `pythonCases` 分别统计请求、备妥、执行和通过的目标数。`pythonVerification` 单列正式组件的启动检查与功能实测数量。

安装完成后，图谱或安装配置若导出失败，批次返回非零退出码。修复导出环境后，在同一批次用原审批文件运行 `--stage validate --retry-failed errors`。对仅导出失败的项，CLI 复核原稿、检查摘要和安装证据，只重建导出文件，保留原验收时间和修复轮数。若原稿或库存变动，导出会停止。

使用 `--stage validate --retry-failed yes` 时，CLI 仅重试本次获准的批次项。优先处理能带动更多调用方的必需上游，同一草稿内按依赖顺序重验。原用例和版本继续生效，存在其他未解决条件的调用方单列。

只复测指定论文时，为原命令追加 `--retry-failed yes --retry-only 38,942`。也可把 `yes` 换成 `errors`，只恢复可重试的错误。每个编号都须在当前阶段有过尝试。先核对整组选项，编号未知、重复、缺记录或验收审批不匹配时停止。保留完整清单与审批文件，仅缩小本轮队列。验收仍逐项核对草稿、独立检查和版本，统计覆盖原批次。

1. **生成并准备检查。** 按每份材料的 `route` 选择上表入口。批量路径使用单篇 CLI 的提取、规划和审阅规则。
2. **核对验收依据。** 新建插件和 Skill 逐项准备独立脚本。无工具绑定的 Skill 还会使用 `--cases FILE --paper-cases --repair --repair-rounds 10`。按功能 ID 和原文先定义字段，再给出 4-01 的两份输入推导预期，独立复算一致后冻结。DSH 加载正文执行，CLI 在本地核对。收到字段反馈后重算通过的，还要由无反馈的新会话确认。原文不足时保留原因。发生修订时重新读取子稿，审批绑定最终摘要。绑定工具的 Skill 检查加载与必需接口，CLI 和复用项沿用各自的验收流程。
   提案由指定 DSH Profile 的独立会话提供，CLI 校验并执行。首次冻结前，若规则明确而输入无法区分结果，可返回原生成步骤一次。批量重试沿用旧文件。需要修订已有预期时，用[独立命令](../../../tests/paper2component/logic/termination-analysis/fixed-cases.md#修订已有用例)另存新版，复核通过后再审阅。
3. **审阅后采纳。** 原文证据不足时，`checks[].error` 直接保留复核指出的缺口，`differences` 给出不符的字段路径，`mismatchKinds` 按相同顺序给出缺键、类型、长度或值的差异。`loadRetries` 只统计在会话中纠正加载错误并读到完整正文的 Skill 数。先核对 `summary.json` 中的 `documents`、每篇的 `generate.output.json`、`generate.json` 和 `checks/` 下的用例及脚本。从 `reviewQueue` 中逐项选择已审阅的对象，原样放入 `approved.json` 的 JSON 数组，每项包含 `number`、`draftId`、`digest`、`checksSha256`。检查清单、脚本、用例或草稿变化都会阻止原审批继续使用。未选择的草稿不登记。
4. **串行验收。** 执行下列命令。共享库存由一个写入进程操作。`create build` 带已核实的逐项检查、`--defer-unchecked --repair --repair-rounds 10`。独立检查未通过的目标暂缓登记，其他目标仍可验收。每项每次命令最多实际重验 10 次，沿用原有提案和独立勘误限制。

Python 依赖目录可放 `<组名>/wheel-digests`，也可直接指向[安装记录中的锁](../../../tests/paper2component/domain_resources/install/pinned_deps/)。锁需要配套 wheel 或显式允许按锁下载。已安装或显式指定的原锁直接重放。自动修复中，即使只剩一组可用环境，仍由 DSH 根据包版本、导入或依赖冲突和尝试历史选择编号。同项目已通过的可用环境优先列出。 DSH 不选、`DSH_MED_OFFLINE=1` 或服务不可用均保留原配置。`installationChecks[].repairHistory` 保存各轮决策，`actualRechecks` 只统计实际重验。

离线安装已审阅的 wheel 时，pip 解包使用统一安装器的剩余预算。单独准备环境仍限 120 秒。哈希校验、依赖一致性检查和启动检查照常执行。固定源码的 Python 包若遇到 `ResolutionImpossible`，安装器从 pip 的依赖冲突段提取可识别的包名和约束。项目与约束文件要求同一确切版本时，提示先核对该版本在所用环境和索引中的可用性。构建工具指出作者邮箱格式错误时只报告元数据字段。两类错误都不能通过改写固定提交或跳过依赖得到正式资格。

对未收录的固定 GitHub Python 命令，安装器只在构建副本里处理一种能独立验证的元数据错误。若 setuptools 清单中一位已署名的作者或维护者填了没有 `@` 的值，CLI 先核对原清单摘要，再用隔离解释器的 `tomllib` 比较移除该项前后的完整结构。只有姓名和其他全部字段保持一致，且目标脚本已声明时才允许继续。遇到动态项目、已有打包策略、多处歧义或缺少解析器时沿用原构建。变更路径、原始摘要和构建摘要记在 `dsh-med-build-adaptation.json`，并由安装回执校验。通过仍需完成正常安装、依赖检查和入口启动。

重放 `github-command` 时，`paper-reuse.mjs` 校验命令名、子目录、固定提交及原清单摘要。已有本地 Git 镜像的隔离环境可同时设 `DSH_MED_OFFLINE=1` 和 `DSH_GITHUB_SOURCE_TRANSPORT=git`，从固定提交读取构建清单并核对 Git 对象。断网由外层沙盒执行。实测的 Python 版本、依赖摘要、构建记录和 wheel 来源随复验结果保存。

新装未经过目录审阅的 Python 源码 CLI 时，统一安装器会检查 `pyproject.toml` 中的直接 Git 依赖，包括选中的可选依赖组。主仓库固定提交后，依赖本身仍须提供 HTTPS 地址和完整的 40 位提交号。分支和标签不通过。诊断不展示 URL。此检查只覆盖当前选中清单的直接声明，不证明所有传递依赖可复现。

入口导入时若 Pydantic 报告缺少必填配置，安装器只提示能在已审阅代码中核对的配置字段，保留字段原有大小写。字段别名、前缀和实际环境变量名需要单独核实。诊断不传递输入值，也不根据字段名自动授权凭据。

Bubblewrap 内的 Python 探测为 Hugging Face Hub、Transformers 和 Datasets 开启离线模式，减少断网等待。只有报错与已审阅源码的模型加载位置相符时，CLI 才提示核对离线资源。它不下载权重，不挂载用户缓存，也不改变普通运行环境。此类启动失败保留 `candidate`，补齐条件后按原版本重验。

对于使用同目录绝对导入的脚本，若直接上层包的 `__init__.py` 为空、仓库树完整、依赖声明和上层模块均无冲突，CLI 可在冻结时将脚本目录选作导入根。新版本逐文件记录摘要，已验收版本保留原来的根目录。

父包加载失败时，先定位是哪一层引入缺失模块。若父包先导出目标函数，再加载依赖缺失的同级模块，且目标文件只使用自身定义、标准库和已声明的直接依赖，可用 `create revise --draft ID --target TARGET --feedback TEXT --refresh-source` 离线核对原快照。CLI 只为单个入口调整导入根目录，保留所有源码、固定提交、函数签名和依赖。若入口也依赖缺失模块、依赖父包状态，或有同名模块冲突，保留候选并反馈具体缺口。重新审阅后按原条件隔离安装和复验。只有启动记录时，验收范围限于安装和入口加载。

遇到明确的 CPython ABI 标签时，复用 `install` 的选择逻辑查找本机已有的匹配解释器，优先检查 `DSH_MED_PYTHON`。纯 Python 和 `abi3` 包不单独指定小版本，仍须满足平台标签。先尝试符合上游声明的整套依赖。若已按 `requirements.txt` 中的精确数字版本安装，实测该直接依赖无法导入所需名称，且符合声明的组合都用过或不适用，`--repair` 才可从已审阅的组合中试该包的其他版本。版本范围、排除项、特定构建、项目元数据和其他包的约束仍生效。显式指定单一锁时只验该锁。导出后核对 `config.pythonPinChanges` 和实际依赖锁。

```bash
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out "$PRIVATE/output" --stage validate \
  --approved "$PRIVATE/output/approved.json" --jobs 1
```

### 核对插件预检结果

自动选型和机制路线对每个插件最多生成 5 次，含首次。保留的版本若仍有可修复问题，先在草稿的 `outcomes[].precheckWarning` 核对模块位置和失败断言。该警告不能当作安装通过的证明。独立验收失败时，在修复请求中查看 `independentCheck.failureLine` 和 `sameLineRounds`，对照同一版脚本、同一阶段中哪些修改仍停在原行。行号相同只提示复查调用过程，不改变判据和轮次。新生成插件把本机预检诊断与 `paper.json` 分开，安装时的原始输出保留在本机 `verification.json`。对已经审批的旧稿，移交前检查文件中有无本机诊断。若需修改，交由 DSH 提交新稿，重新审阅和验收，不能直接改写已批准的输入。

跨进程复测固定用例时，取同一稿件已核实的通过记录，调用 `paper-task-confirmation.mjs` 的 `confirmationEnvironment(task, target, casesSha256, settings, requested)`。函数核对目标、用例摘要、Profile 和模型，只返回该子进程的推理设置。确认使用独立 DSH 会话。若手动指定的设置与上次冲突，在发起新执行前停下。更换模型需重新实跑，开放式任务仍按已记录的执行配置验收。

### 复核独立验收脚本

同一目标若曾因静态实现故障停止，可用 `create revise --draft ID --target TARGET --feedback` 提交新的实现修订。反馈应保留上次实际安装报错和已拒绝的修复结果。与父稿的来源、角色、完整公开计划及其他目标核对一致后，原独立脚本可按同一文件摘要继续验收。新实现仍以其审阅摘要、实际安装及原判据检查确定资格，批次复验须扣除已执行的轮次。

承诺拦截、派发或交付的机制应在执行端留有证据。检查同一个无害动作在两种条件下的实际记录。若只要求返回决策或变换后的内容，则核对返回值。审阅中发现实现和检查同时偏离要求时，先保留原稿和脚本摘要。仅在该稿尚未提交验收时，才按原计划定向修订实现并独立生成新检查。已冻结的验收脚本继续执行原有规则。核对原稿用 `verifyPreApprovalTarget`，核对新稿的目标、材料、分工和其他动作是否保持一致用 `verifyMechanismRevision`。

开启 `--freeze-checks` 时，5-06 仍对实际失败的检查作独立裁决。确认检查错误后，按 `create checks --draft ID --target TARGET --previous FILE --feedback ...` 生成新检查，保留原文件、审阅摘要、真实失败记录及裁决会话，再用原要求复核新检查。原先的实际安装和重验占用已有额度。独立集成用例可在 `responses` 的一项中使用 `{tools:[{tool,arguments},...]}` 驱动同一次模型响应中的多个真实工具调用，启用与未挂载的对照使用相同结构。

1. 已尝试验收的候选插件若缺独立检查或脚本有静态错误，给生成命令追加 `--retry-failed errors`。`yes` 还会重试其他可恢复项。只有原审批清单、生成记录和验收记录一致，且确认原来生成失败、从未形成脚本时，DSH 才能为同一目标补出首份检查。已有脚本必须能复现静态错误且有匹配的 DSH 生成凭据。脚本能正常运行、仅断言失败或由用户提交时，不进入这条修订路径。
2. 检查 `<编号>/checks/proposal-<旧检查清单摘要>.json` 中的 `previous` 和 `checks`。`revision.previous = null` 表示首次补齐。按原需求核对输入、触发条件、断言和预期。修订时还须比对原文件。`unresolved` 中的项仍沿用原文件。保留原始审批可继续使用原脚本。无有效提案时不会切换版本。
3. 同意修订后，将提案的 `approval` 对象放入新的 JSON 数组，用该文件运行 `--stage validate --approved FILE`。首次应用新审批不要带 `--retry-only`，本轮范围由审批文件限定。CLI 先复核原稿与文件摘要，归档旧检查清单，重新安装并验证。新审批只允许补齐原先缺失的检查，或修订已确认有静态错误的独立脚本。再次复验时使用新审批。

同一审批重新安装时，对上次通过的插件修订版核对版本、来源、绑定和独立脚本，按当前安装逻辑复验。若宿主拒绝该版本，DSH 直接读取这次失败的实现与报告。此操作仅涉及本轮指定的草稿。

若独立验收指出缺少定义，可先调用 [`locatePreparationRules`](./paper-batch-checks.mjs)。提供原稿 `draft`、原件 `document`、范围表 `rangeMap`、原失败报告路径和摘要 `reportFile` 与 `reportSha256`、目标 `target` 以及报告中出现的术语 `reference`。先核对目标、原稿、要求及材料摘要，再在本地查找未读段落。返回 UTF-16 起止位置、原文摘要和命中信息。逐段核对上下文后，按原有 `--from` 与 `--rule-ranges` 入口补入已审阅范围。原用例、实际执行次数和修复上限继续保留。

实跑后，`reference` 也可以取最终一次独立复核明确列出的争议字段。读取同一次试验中的原用例，核对审阅摘要、加载目标、会话和差异路径。查找只用字段定义及经核实的引文。`anchorSource` 区分用例字段、复核时的字段定位和整个目标的引文。`citation` 的 `split` 表示引文横跨缺段，`adjacent` 表示引文紧邻缺段。`wholeGap` 表示这一条正好覆盖缺段。以上都只是位置线索。补读之前，先核对段落是否直接定义判据，尤其要回看 PDF 中的公式符号。

历史固定用例只核对过字段，或没有覆盖复核时，若判据仍有争议，`skillRecheckPlan` 会补充 `review-coverage` 提示。沿用同一试验的两份输入，核对总体与逐对象结果。旧报告本身不证明漏项。已有独立范围复核时保留该记录。

跨库存合并多轮反馈时，同一记录保留原观察时间较新的一份。可重试中断单独留在失败报告和断点中，避免挤掉先前的用例准备诊断。迁移答复前核对目标工作目录，已有其他轮次或多余答复时拒绝合并。

### 断点、限流与统计

若模型服务明确返回 `QUOTA`，`providerPaused` 会提示本批暂停新的模型请求。额度恢复后按原审批和参数重新启动，先核对已返回内容或发生工具操作的中断记录。服务在执行前拒绝请求时不占提案次数。对同一稿使用 `--resume --repair`，先核对上次报告的摘要、入口、版本和原检查。再次执行原稿占用一次重验，沿用已消耗的重验与提案次数。

重试时若本地请求数或 token 预算用完，`prior attempts` 按顺序保留前几次请求的错误代码。其中 `SERVER` 表示服务端未返回内容，无法据此判断账号余额。增加本地预算后，可用 `--retry-failed errors` 继续尚未完成的检查准备。已完成的检查、没有可重试中断凭据的冻结任务和失败断言均保留原结论。

多个批次共用同一个付费账户时，给这些批次单独设置同一个限速目录、共享并发上限和 `DSH_MED_BATCH_SHARED_ACCOUNT=1`。任一请求收到明确的 `QUOTA` 后，其他批次停止新请求，已发出的请求继续结算。未发送的请求不计次数。额度补齐且队列排空后，以原并发上限和 0 调用 `initBatchQuota(join(paceDir, "provider-quota"), maximum, 0)`，再续跑原批次。不同账户共享限速时保持此变量未设置。

具名 Profile 的认证和组件自身的配置分开核对。缺少模型密钥或服务拒绝认证时，当前批次记录 `authenticationRequired` 并暂停，其他密钥所在的独立批次可继续。先核对服务地址、`keyEnv` 和密钥状态。遇到明确的密钥或账户额度错误，核对单独的用量上限和总余额。单凭 HTTP 429 仍按临时限流处理。恢复时沿用原批准记录和重验次数。

- 跨库存续跑时，`retainInterruptedPreparation` 只复制可重试中断中已核对的完整答复。源目录保留原失败报告，目标目录独立写入后续结果。原路径只用于计算摘要，CLI 从新库存读取。修订沿用同批次的独立审查时，`retainCaseAuthorReceipts` 核对外层请求、答复、对应行及摘要，按需保留原回执。脚本检查、实际执行、独立验收和入账仍各自需要通过。

- 同一输出目录绑定清单摘要、库存和模型设置，使用单写入锁。变更输入或更换配置时使用新目录。中断后重跑原命令。已结束项默认跳过。`--retry-failed errors` 重试本阶段可恢复的顶层异常。若 E01 来自规划异常或新建项的生成失败，复用原草稿重试规划或定向修订。没有可支持的机制、主动跳过的项和缺少原件的记录保持原样。生成阶段还会续做因配额、限流或明确允许恢复的中断而未完成的检查，保留同一摘要下其他检查的结论。`--retry-failed yes` 可重试其他 `retryable=true` 的记录。已有验收记录的草稿不会被生成阶段覆盖。同一次准备检查中，同一 Skill 只启动一次修复循环。如果其他目标的修订改变了全稿摘要，用已有复核支持的原用例核对最终稿，不再分配一套修复轮数。未能冻结或未获独立支持的用例保留原因，其他目标的成功不会让它通过。`checks[].interruption` 记录任务是否已实跑和能否恢复。重跑时沿用已用轮数，已完成首次实跑时再跑也占一轮。若只剩一轮，仅对已获独立支持的用例做一次无提示重验。准备检查失败时重新运行 `generate`，保留成功脚本和固定用例。补齐运行资源后重跑 `validate`。若摘要改变，先审阅再更新批准项。纯功能缺口需补充材料或修订，反复安装无法补齐。
- 定向修订后，已通过的其他目标按原稿、制品、需求和依赖绑定核对范围。完全一致就沿用原检查文件、真实会话和已用轮次，并以 `reusedCheck` 将原审阅与检查摘要绑定到新的审批。批量安装和导出核对原稿链及当前范围，受影响的目标重新检查。
- 机制实现生成失败时，用原草稿和失败目标的完整 ID 做定向重试。批处理核对父稿、原文、补读材料、角色、计划和同稿其他目标的制品摘要。只在这些内容一致时继续，生成的新稿仍要单独审阅。
- 用例准备取得精确一致的计算或独立确认的原文规则后，本地库存的 `repairs/case-proofs/` 保存原回执。恢复同一任务或修订正文时核对原稿、输入、原文、验收条件、依赖、Profile 与模型。旧固定用例已有精确计算支持、缺少完整覆盖时只补查覆盖，保存新回执和原计算；覆盖缺口明确后停止任务执行。范围一致且各项都通过时复用准备结果，实跑组件并走原安装流程。后续独立审查发现判据争议，保留原证据并重新核查。
- 修订中途耗尽预算时，`create checks` 返回的 `draftId` 仍指向上次可重验的草稿。`repair.interruptedDraftId` 仅供核对未完成子稿。按原 `--cases` 和 `repair.resumeRepairRounds` 恢复，不重新领取 10 轮。每轮诊断摘要保存在库存的 `repairs/skill-feedback/`，后续使用相同草稿、目标和固定用例时自动载入，供规则复核与修订。

- 较早的检查记录缺少反馈日志时，批处理核对原执行报告及累计轮次，用同一摘要函数恢复实际失败字段和原诊断，并保存恢复摘要。恢复同一批准草稿的安装时，组件版本、检查摘要和依赖安装回执一致的已通过入口沿用既有安装回执，运行资源和受影响入口按原流程实测。
- 同稿两次无提示实际执行均符合冻结用例、第二次仅因独立原文依据不足暂停时，维护批次只重做独立复算和覆盖审查，关联原执行会话及旧审查摘要。通过后沿用原实际执行次数和安装验收流程。同一具名 Profile 和服务配置的模型升级允许采用新模型完成独立审查，原执行模型保留。若独立审查确认旧字段遗漏必需结果，保留原用例和实际执行记录，按完整原文要求与同一输入制备新版用例，并承接原剩余验收轮次。
- 跨批次补审前，用 [`matchingExecutionSummary`](./paper-task-confirmation.mjs) 合并已经核对的前后两版记录。按批次列出全部实际执行会话，逐行执行的两个独立会话算同一次任务。记录缺失、出现额外执行、会话重复或重验额度不符时停止复用。摘要只保存累计次数、剩余次数、执行记录摘要和上一版用例摘要。旧版结果占用额度，补审只针对当前版。
- 开放式任务完成实际交付后即保存 `repairs/rule-deliveries/` 回执。 同时保存原执行提示词及审查提示词的快照。提示词版本变化时，先按原提示词核对原任务、实际交付及设置摘要，再继续当前独立验收。已产生且仍满足当前证据校验的独立结果保持原样。 新审查提供逐输入、逐交付物的原始片段编号，支持按 `quoteId` 与 `inputQuoteId` 精确定位，仍核对全部冻结要求。 合并审查出现结构错误时按记录分开执行，保存各自的独立回执并核对成完整判定。独立判定中断或格式校验失败时，`pendingRuleReview` 关联原实际交付。恢复完全相同的任务时沿用有效的独立审查，未完成的审查继续使用本项校验反馈。完整判定后仍按原规则验收。
- 首次无提示实跑及交付评审都通过后，若原文复核遇到可重试中断，用同一制品、具名 Profile、模型、推理设置和原 `--cases` 路径继续 `--repair`。CLI 核对交付物及每份独立评审，`repair.resumedSourceAuditSha256` 需与上一次 `repair.pendingSourceAuditSha256` 一致。仅补原文复核时保留首次会话、时间及实际轮次，复核有分歧时仍保留 candidate。
- 生成并发为 1–4，默认为 3。该批子进程共享 `quota.json`。先排队的请求优先获得空闲名额。等候计入超时时间，队列中的请求超时后让位。已经发出的请求等到 SDK 返回并完成清理才释放名额和结算用量，避免较慢的响应丢失。进程退出后回收名额。收到 429 时整批按本次退避时间暂停新请求，降低并发，连续成功后逐步恢复。限流前已报告的用量计入预算。可选 `--token-budget N` 约束同一目录内累计已报告的输入与输出 Token。达到预算后暂停新请求和未派发项。调高预算并带 `--retry-failed yes` 恢复，`0` 取消上限。在途请求可能超出预算，缺少服务端用量的调用和外部工具费用不在统计内。
- `--max-requests N` 限制同一批次目录累计向模型派发的次数。首次省略时不设次数上限，重启时省略则沿用历史上限。设为 `0` 会暂停新调用，已批准的本地验收仍可运行。若已用 8 次，想再派发 2 次，就带 `--max-requests 10 --retry-failed yes`。并发任务在派发前加锁占位，CLI 重新派发也占一次。DSH 在单次会话内可能发出多次网络请求。`summary.json` 记录 `usage.requests`、`usage.maxRequests` 和触发的 `budgetLimit`。
- `generate` 批次配置多个 `--jobs` 时，共享同一具名 Profile 的 5-03 作者请求可以合并为最多四个不同目标。每批限制实际提示大小，只有同阶段、不同目标的请求共用一次真实 DSH 会话。每项结果放入独立编号的 JSON 块，按原字段结构校验，缺失、重复编号或错误的块独立重试。完整批次的提示、响应和会话摘要保存在目标的 `checks/author-batches/`，复验回查各自的行。每个目标的两次独立复算仍使用不同会话，Skill 实跑和安装依旧逐项执行。
- 论文草稿的 DSH 作者提案在返回完整回复后即时保存到草稿下的 `author-checkpoints/`。固定用例准备复用同一断点机制，在本地库存的 `repairs/case-preparation/` 内按审阅范围和用例文件路径保存。可重试中断后继续完全相同的请求时复用完整答复及原会话凭据，仍执行当前解析和校验。回执以 `resumedAuthorSessions` 记录这些会话。材料、语义反馈、模型设置或请求内容变化时重新生成。独立验收及固定用例确认仍按原规则实跑。
- 已准备好用例而执行中断时，归档复核可沿原始中断报告恢复出题回执。核对原稿及子稿、固定用例摘要、原文覆盖和独立作者后，继续使用相同用例与剩余轮次。记录中分开保留用例准备、实际失败以及后续确认。
- 多个批次共用同一个模型服务时，可用 `DSH_MED_BATCH_PACE_DIR` 指定共同的本地排队目录，用 `DSH_MED_BATCH_RPM` 约束请求启动速率。另设 `DSH_MED_BATCH_PROVIDER_CONCURRENCY`（1–32）时，所有共享目录的批次在派发前先取得同一服务的并发名额，实际 429 后自动缩小该名额。连续限流继承共享退避，每次延长至当前配置的重试上限 120 秒，同时保留更长的服务端等待要求。成功返回后重置共享退避，连续成功后恢复并发至配置上限。 同时设置并发上限与请求启动速率时，共用配额的各批次使用相同的上限配置，CLI 按共享服务当前并发占配置上限的比例调整请求启动速率（最低每分钟 1 次，最高为配置值）。不同批次的待发请求遵循最新的共享限流时间。共享服务降为单个名额并由 Skill 独占时，允许宿主在同一会话内重试只读加载后的失败模型步骤，保持原加载回执。长材料提取、分批评估以及其他独立模型任务在每组请求结束后重新读取并发额度，恢复时补充任务，额度降低时等待在途任务完成。各批次的模型用量与预算仍单独统计。排队失败或中断会归还未派发的名额。
- 同一次规划或验收包含多个独立模型任务时，分批调度同时采用本地并发和共享服务的当前并发上限。分行、独立复算与输出核对的任务计时从各自开始执行时算起，进入请求队列后的等待仍遵循原有截止时间。结果保持输入顺序和独立会话凭据。
- 自动选型及机制专用选型产生的全部新建目标没有依赖和工具绑定时，制品生成复用相同的分批调度。个别目标的生成失败也保留其他目标的输出，按原计划顺序写入草稿。
- 记录自动汇总到 `summary.json`，可随时用 `paper-batch-report.mjs --out DIR` 重算。`endpoints` 统计 E01 未产出组件、E02 全部候选、E03 部分交付、E04 完整交付。等待首次验收时 `endpoint=null`。`notStarted`、`unfinished`、`errors` 是调度统计，错误数可能与结果重叠。单篇处理异常或预算耗尽时批命令退出码为 2。
- `componentCounts` 只含 `candidate / formal`。`byType` 统计新建和复用次数，`uniqueGenerated` 和 `uniqueFormalGenerated` 按新建入口 ID 去重。`coverage.formalPrimary / coverage.total` 衡量有通过主项的功能占比，辅助项不计入分子。`tasks` 分列可实跑、已执行、通过用例的 Skill 数。工程验收和合成用例均不能证明论文结论或临床效果。

成功生成图谱材料时，每篇目录保存 `graph-<digest>.json`。`summary.json` 的 `graphs` 分别统计快照数、可送审数和准备失败数。CLI 输出前校验[图谱 Schema](../../schemas/paper-graph.schema.json)与快照内容摘要，报告读取时重复校验并核对草稿 ID 与审阅摘要。Python 源码入口的 `nodes[].pythonProject` 列出路径、逐文件摘要和缺失模块。快照可包含源码，保存在本地供复核。

筛选还有可选环境时，5-05 也会收到 `uncoveredModules`。它列出本轮检查过的兼容组合都未确认能提供的导入。`choices[].unconfirmedImports` 只说明某一个选项的缺口。新环境仍要在沙盒实装并核对原检查。

候选记录的 `lockSearch` 来自同版本、同报告、同依赖锁的最后一次失败筛选。`by` 区分没有选项、DSH 放弃选择、提案无效或服务不可用。`uncoveredModules` 只保留本次仍缺的导入。`versionConflicts` 按模块列出与固定声明冲突的版本，回查声明文件后再准备完整锁。单次安装观察不能授予 QA 资格。

如果没有可选环境，查看 `repairHistory` 最后一项。`excluded.versions` 统计因版本或发行包不符被排除的环境数，一套环境只计一次。`versionConflicts` 按上游声明合并，优先保留各环境的首个冲突，最多列 8 条声明和每条 6 个实际版本。`uncoveredModules` 列出在已检查环境中仍未找到的导入。区分缺包和版本不符，能减少只修复一个包后再次失败的情况。

验收时会使用 `$ROOT/wheel-store/<名称>/wheel-digests` 中已审阅的依赖组合。遇到真实缺模块异常，按异常路径、依赖声明和平台筛选，按原检查重验，最多 10 次。默认从本机读取 wheel。联网修复可显式选择 `DSH_MED_PYTHON_WHEEL_FETCH=pypi`。有固定来源清单时，可选择 `DSH_MED_PYTHON_WHEEL_FETCH=recorded` 恢复已审阅的文件。详见[依赖锁与验收规则](../../../tests/install/README.md#缺少-python-包时怎么处理)。

5-05 的 `choices[].unconfirmedImports` 按环境列出最多 16 个尚未匹配的导入。若依赖分散在多份锁中，先在同一个隔离环境中验证它们，再交给 DSH 选择。即使依赖匹配完整，也需要实际安装和启动才能通过。

每篇的 `validate.output.json` 返回 `installation.file`。它指向 `$PRIVATE/formal/paper/<草稿 ID>/<图谱摘要>.json`，保存本轮通过的新建组件的[安装配置](../../schemas/paper-install.schema.json)。批次检查点记录 `installationDigest`。合并清单时，`formal` 必须有可核对的报告。复验时沿用相同版本和已确认的检查。

### 离线补装后更新论文组件清单

复验旧版 Python 入口前，先查 `observations/candidates.json` 的 `sourceRestriction`。唯一匹配固定项目时，导出器逐文件核对摘要，复用安装器的源码检查。若发现疑似硬编码凭据，保留原 `reasonCode` 和安装回执，`nextAction` 改为 `review-source`。告警只附固定提交和受限文件摘要。不要使用其中的值或转发文件，换用已清理的固定提交重新审阅。同稿其他入口按各自依赖单独判断，含受限文件的整份草稿不能输出。

同时发布安装记录和机制目录时，先在暂存目录生成并校验两套清单，用 `preflightPaperSnapshot` 逐一核对目标目录，再由原写入器加锁落盘。已完成试验回放的维护批次同时保存 `snapshot-seal.json`，核对上次目录摘要、本次两套清单及各报告。新增项隔离重装、完整安装回执和移交校验通过后，直接发布同一份封存内容。中途退出时可沿用该已核对的快照继续发布。每个文件只能是上次登记的内容或本次要写入的内容。遇到其他版本会停止并指出路径。所有替换内容回读一致后，才按上次清单移除已退出的文件，最后提交 `SHA256SUMS`。读取发布结果时应重新校验两个目录，两个目录分别提交。

移交时保留 `SHA256SUMS`。`paper-reuse.mjs` 在读取安装规格时核对同一清单中的组件表、YAML、QA 策略和所需的依赖锁、来源、安装要求及本地扩展。读取前后清单必须一致。批量读取共用一次核验，遇到重复 ID、重复规格或跨目录选择时整批退出。私有移交包可以另列收据，操作只访问选中规格引用的安装材料。摘要用于核对一致性，接收方仍从 candidate 开始本地验收。

从完成验收的批次选择明确记录了 `missingPythonModules` 的新建 CLI。先核对固定版本的源码、包声明及实际导入名。由维护者审阅整组离线 wheel，锁文件每行写 `<64 位小写 SHA-256>  wheels/<文件名>.whl`，中间有两个空格。包要匹配本机 Python 和平台。不要按导入名直接安装同名包。

下例在 Linux 上使用 `bwrap`、系统 Python 3 和 `venv`。沿用生成时的 `PRIVATE` 和两个库存路径。`REVIEWED_LOCK` 是锁文件绝对路径。使用没有其他写入者的批次。`DRAFT` 和 `ENTRY` 取自该篇 `validate.output.json`，同一草稿可重复给出 `--entry`。每次复验选一个新子目录。

```bash
DSH_MED_PYTHON_WHEEL_LOCK="$REVIEWED_LOCK" node docs/examples/metaharness/paper-recheck.mjs \
  --draft "$DRAFT" --entry "$ENTRY" --out "$PRIVATE/recheck-1"
node docs/examples/metaharness/paper-components.mjs \
  --batch "$PRIVATE/output" --recheck "$PRIVATE/recheck-1" --out "$PRIVATE/report" --jobs 100
```

`paper-components.mjs --jobs N` 控制本地候选证据的并发读取，默认 8，范围 1 到 100。程序会在系统负载高、可用内存低或文件描述符不足时降低并发，恢复后逐步提高。结果按输入顺序汇总，有一条校验失败就停止导出。安装沙盒、模型请求和写入库存各自沿用原有的调度方式。

独立安装批次可用 `sagemed-cli install verify "$ENTRY_A" --id "$ENTRY_B" --jobs 100 --json`。它只安排本地 `user/added/*` 组件，默认串行。安装目录隔离，写入逐条加锁。同一批中，Python 锁内压缩包合计达到 256 MiB 或本地大小未知的安装依次运行，等候时不占用轻量任务的名额。参数不改变论文生成的模型配额和草稿内的依赖顺序。[查看逐项验收规则](../../cli.zh.md)

从 GitHub 新下载或读缓存、复用 Python 安装材料、启动 Python 安装前，CLI 都检查源码中是否有疑似明文凭据。命中后不复制、执行或改写该文件。受影响的入口需要上游提供移除凭据的固定版本，运行时按声明的环境变量配置。历史回执仅证明当时该版本实际通过的检查。

1. `paper-recheck.mjs` 在临时库存副本上验证。若本地缺包且显式启用 `DSH_MED_PYTHON_WHEEL_FETCH=recorded`，先从锁旁的 `wheel-sources.json` 按固定位置和摘要临时下载。然后断开网络，清空继承环境，使用空的临时主目录，在单独的准备步骤里按锁创建一次环境，以只读方式挂载，逐项核验解释器和文件摘要。再调用现有的 `install verify` 和 `create build --draft ID --resume`。如果原先等待依赖的 Python CLI 首次通过，再将这些入口一起独立复验一次。结束时打印 `checked`、`formal` 和 `candidate` 数量，`candidates` 列出未通过的入口、剩余模块和可识别的启动错误。缺少 `bwrap`、无法隔离或两次回执不一致时直接报错。复验目录含源码、私有路径和完整回执，请留在本机。
2. `paper-components.mjs` 从同轮一个或多个 `--batch` 读取完成的检查点。省略 `--recheck` 得到初次验收结果。每个复验目录用一个 `--recheck`，同一入口只选一份。程序核对材料、草稿、审阅摘要、组件版本、图谱和两份安装回执。安装成功的有依赖入口还须匹配锁内各个包的 SHA-256。只补配置时，走已审批批次的 `--stage validate --retry-failed yes`。离线补包脚本会清空环境。另行归档 `install verify` 与 `create build --resume` 时，两份报告中的授权名称和已审阅的用例摘要必须一致。补扫产生新版本时，原文件及依赖声明须完整保留，新记录通过 `originalEntryId` 和 `revisionOf` 关联原稿。
   同一份材料经过重新筛选而在两个批次出现时，默认拒绝重复编号。仅当旧稿从未进入验收，且两份清单中 `materialSha256` 和路由一致、摘录哈希不同，才允许在汇总时指定 `--superseded FILE`。文件为 `[{"number":1,"from":"旧清单的 SHA-256","to":"保留清单的 SHA-256"}]`。原始批次及其审阅证据保留不变。
3. 输出 `paper-components.json` 只统计论文新建的组件，保留 `initial` 和最新 `status`。`rechecked` 含本次复验的所有入口，`downstream` 是其中原先等待登记的子集。`installation` 保留通过项的安装配置与回执摘要，`wheelLocks` 保留包文件名与哈希。同一草稿的各个 CLI 可以使用不同的隔离环境，逐项核对实际使用的锁。失败时锁表示本次尝试采用的依赖集合。其他组件沿用原观察值。多次隔离复验不能据此推断整个草稿能联合运行，四个终点仍按原批次统计。

导出到[论文组件目录](../../../tests/paper2component/domain_resources/README.md)时，`install/specs/` 直接采用目录 YAML。`paper-components.json` 的 `installation` 保存入口配置，`distribution` 记录文件摘要、QA 身份与[交接信息](../../schemas/paper-install.schema.json#/$defs/handoff)。`policies/entry-qa-policy.json` 按同一资格规则保留成功、失败与待配置的安装观察。`observations/` 记录候选缺口。`install/pinned_deps/` 和 `install/requirements/` 记录原锁、下载位置和可核验的依赖清单。报告、回执和受限材料留在私有根目录，确认后清理安装包。

核对后可用 `--out tests/paper2component/domain_resources --update-readme` 刷新测试记录和标记内统计。`--runtime-evidence DIR` 从 `DIR/reports/`、`DIR/receipts/` 读取同版本解释器补测证据，从 `DIR/replay/` 核对空库存复验的报告、回执与补充系统包。使用 `sha256sum -c SHA256SUMS` 验证文件。导出器拒绝覆盖正式目录。

[跨机器复现](../../../tests/paper2component/domain_resources/README.md#交给另一台机器)时，`paper-reuse.mjs` 读取同一组文件，先核对来源版本和检查摘要。下载前列出已记录的 `requires` 和 `uses` 中缺少或不匹配的目标。`uses` 只要求能登记原引用。最后调用现有库存写入逻辑。默认仅预览。预览和写入都按需返回相对路径 `checks`（相对材料目录）和 `wheelLock`（相对本批资源根目录），供 `install verify` 复验。接收方按依赖顺序用 `--apply` 登记后重新验收。

离线复装时，用 `DSH_MED_PYTHON_WHEEL_LOCK` 指定原锁，用 `DSH_MED_PYTHON_WHEEL_STORE` 指定已审阅的共享目录。只允许逐字节相同的 `<锁摘要>.txt` 补齐缺失的 wheel。已有文件损坏时直接报错。目录与用户库存的 Skill 和插件共用独立宿主检查。未配置模型时，可通过 `DSH_FORGE_DSH_ENTRY` 或全局 DSH 提供本地 CLI 与 SDK。独立的 `probe` Profile 使用确定性适配器，仍须通过真实行为和完整回合检查。生成和修订仍要求具名 Profile。

**核对复装结果**

使用 `paper-reuse.mjs` 恢复 Python 项目时，先对照固定项目清单核对路径和摘要。公开模型资源沿用原代码明确引用的模型仓库，固定公开版本和文件摘要。缓存路径通过运行库的固定版本声明核对。若较旧运行库读取不同的缓存变量，复用同一组文件及其校验和，按实际变量名授权，再沿原制品和锁重验。此前缓存尝试及实测轮次保留。随代码发布的小型标签表沿用首次安装的文件名、内容和引用校验。普通配置、数据文件和未登记的路径均不能加入。用宿主 Python 启动的入口按实际探测结果记录解释器版本。使用依赖锁时仍须核对专用环境和依赖摘要。

已有按论文隔离的复装快照时，可用 `node docs/examples/metaharness/paper-inventory-proof.mjs --ledger DIR --snapshot DIR --out FILE` 重新计算复装记录。`--ledger` 指向本轮的 `domain_resources`，`--snapshot` 可按时间顺序重复提供。快照须包含 `transfer.json`、原安装目录、`inputs`、必要的 `sources` 和 `verified` 下的原始命令输出及回执。若沿用通过项，同时提供对应的 `--baseline DIR` 和 `--previous FILE`。核对不完整时保留上一份报告。该命令仅核对证据，不能授予 QA 资格。

**重放与导出只保留安装信息**

如果复验用了多份已审阅的来源清单，按文件重复传入 `--wheel-sources FILE`。导出时逐份校验，合并完全相同的记录。同名包的哈希、网址、文件大小或导入声明冲突时停止导出。随包分发的扩展必须能在声明它的清单旁找到并核对内容。最终索引只收录已核实的依赖锁引用的包，失败记录留在 `observations/`。

- `--wheel-sources FILE` 接受 `{"schemaVersion":1,"wheels":[...]}`。每个文件给出 `filename`、`sha256`、`bytes`、`url`，可选 `imports` 为按字典序排列的唯一顶层导入名。名称来自核实后的 wheel 文件目录，供筛选使用。锁本身只写文件名和摘要。下载仅接受支持的公开固定 HTTPS 地址。不会从导入名拼包名，也不会执行仓库的安装脚本。
- 缺少模块且无法对应源码声明时，安装反馈会按顶层模块查阅已有依赖锁的来源索引。文件名和 SHA-256 均匹配才列出相关发行包。多个包可能提供同一命名空间，子模块和版本是否可用仍须通过同一环境里的隔离实测。索引不会自动改写依赖或新增安装选项。
- GitHub Release 的模型包或其他 wheel 需要另附 `releaseCommit` 和 `assetPath`。前者是核对发布版本时的 40 位提交，后者是资产服务上的固定路径。只保存仓库公开版本地址和校验值。CLI 只接受这一路径的一次临时跳转，禁止继续跳转，复核大小与 SHA-256。PyPI、PyTorch CPU 和 piwheels 仍要求直连。记录见 [wheel 来源 Schema](../../schemas/paper-wheel-sources.schema.json)。
  同一发布版本可以包含多个构建。文件版本带本地构建标记时，例如 `2.1.0+cpu`，标签可写 `v2.1.0`。文件名、下载地址和记录的版本仍须保留完整标记。每个构建都要核对提交、资产路径和 SHA-256。
- 若加载器明确指出缺少可安装的模型包，且固定源码对应行确实加载同名包，才将名字交给原有的依赖锁筛选。缺少运行数据时不会自动复制文件或将路径猜作发行包。
- `--candidate-evidence FILE` 可补充[候选观察](../../schemas/paper-candidate-observations.schema.json)。文件须有 `schemaVersion: 1`、`scope: "local-verification"` 和 `entries`。每项给出 `entryId`、`version`、`reviewDigest`、`basisReportSha256`（原报告不存在时为 `null`）以及 `attempt`、`rescan`、`cases` 中的已有证据。用例按原 `sha256` 关联，原差异由批次提取。恢复材料不得包含密钥、主机路径或模型返回正文。 初次验收和重验都只公开已识别的 Python 启动错误类别。`ModuleResolutionError` 提示核对导入根。若同一提交已有独立复装通过的新版，下一步为 `review-rescan`。原版本的失败原因和资格保持不变。
- 补充 `attempt` 必须给出 `status`（`failed` 或 `configure`），并在同级 `reports/<reportSha256>.json` 放入相应的安装报告。导出器会核对原入口、版本、状态、依赖锁和结构化诊断。 重新收集的同一命令以 `rescan.failedCheck` 记录新入口、版本及失败证据，`attempt` 仍属于原件。复验依赖项时，先看 `pendingRootDependencies`，再按原绑定重验直接下游。
- 额外试装成功的修订稿保留独立身份。按 `rescan.preview.checks` 将两次报告和回执放到同级 `reports/<摘要>.json`、`receipts/<摘要>.json`。未通过的替代脚本提供对应的失败报告。补充试装和修订稿的额外锁均放在同级 `pinned_deps/<摘要>.txt`，固定来源随 `--wheel-sources` 提供。补充证据写入 `observations/`，原地刷新只继承仍与原记录一致的观察。

**如何查启动时加载的模型**　`observations/candidates.json` 的 `modelLoad` 只在启动报告指向已核实源码的模型加载调用时生成。按 `attempt.location`、`repositoryRevision` 与 `sourceSha256` 查原文。`literal` 只保留明确写出的模型标识，`revision` 只记录源码指定的完整模型提交。`reviewCode` 提醒复核可能执行的远端代码。字段缺失时要核对源码或配置，不能据此下载模型或启用远端代码。实际使用的环境变量仍由 `requiredResources` 声明。

若名称来自同一固定项目的静态配置模块，`modelLoad.importedSource` 保留该文件的相对路径、摘要及行号。存在多个可能的模块、重复赋值或动态取值时，不据此填写名称。

若一次启动实际发现下一个模型加载位置，按原审阅稿补充新资源。此前授权的文件相对路径、固定来源、字节数和摘要全部沿用。多个模型共用缓存环境变量时，复装工具组合各份已核实的资源清单，使用独立文件构成同一个缓存目录。安装器逐文件复核并指出路径、文件身份、大小、复制或摘要失败。各次实际安装重验从原额度累计。暂未分类的启动报错也可保留其源码定位的 `modelLoad` 观察。

对尚未归类的 CLI，先核对报告摘要、组件 ID、版本和来源。对于固定提交的 Python 包，`python-packaging` 区分项目元数据或 Git 依赖缺少固定提交（`review-source`）、版本约束冲突（`review-constraints`），以及版本相同但仍未解析成功（`review-platform`，核对 Python、平台和索引）。CLI 和记录导出会共用解析器，核对报错中的依赖版本和约束版本。同名包的大小写、短横线、下划线和点按包名规范比较。原始日志和依赖要求保持不变。适配器启动失败时，即使无可定位的行号也提示 `review-startup`。只导出复核方向，不写入构建日志，不修改源码或放宽版本约束。

**缺失的 Python 模块**　`attempt.missingImports` 取自沙盒实际报错及同一环境中的缺包探测。只有当前版本、安装报告和缺失列表都吻合时，才从固定提交中经摘要核对的文件重建 `importSites`。按缺失顺序检查前 32 项，每项保留一处绝对导入的文件、行号、源码摘要和实际模块名。`direct` 仅表示模块顶层语句。静态位置用于查找源码和依赖声明，不能证明该分支执行过，也不能推出发行包名。复验仍需完整、经审阅的依赖锁。

对绝对导入 `from … import …`，`importSites.sites[].members` 按源码顺序列出该语句所需的原名，忽略本地别名并去重。遇到星号、超过 16 个不同的名称或不可报告的名称时，省略整个字段。核对固定项目文件或已声明的依赖是否提供这些名称。配置值留在本地，环境变量要求另行核实。

`importSites.sites[].pretrainedLine` 记录同一文件中经由该顶层导入调用 `from_pretrained` 的行号。核对导入时可一起查阅模型或配套文件的来源和版本。此字段仅是固定源码中的线索，不包含加载参数、模型名或目录。无法确认绑定关系时省略它。实际须配置的资源仍以审阅后的 `requiredResources` 为准。

缺少 JSON 配置文件时，先看 `configRead.origin`。`working-directory` 表示相对工作目录读取，`module-directory` 表示相对模块目录读取。`fields` 逐项记录源码中明确读取的字段名、相对位置和文件摘要。应先核对运行分支是否需要这些字段。记录不含值，也不授予访问权限。补齐资源后仍需按照原条件复验。

**仓库内的导入失败**　`importBinding` 关联 `attempt.failedImport`、调用行和同一提交下唯一的提供方文件。`declared` 时核对实际加载文件和初始化顺序，`indirect` 时核对条件、间接或动态定义，`unseen` 时对照两端接口。两份源码均按摘要校验，检查过程不导入模块，不安装同名包。只有重新审阅和验收才能改变资格。

**启动时缺少输入文件**　`inputBinding` 只记录 `FileNotFoundError` 对应的读取接口、固定仓库版本、报错位置和源码摘要。若能唯一定位路径变量，`declaration` 给出变量名、源码文件、行号和文件摘要。程序不求值、不打开输入文件，也不把观察到的变量名当作授权。直接写在源码里的路径不进入交接记录。修订稿的观察只属于该版本。

当 `inputBinding.reader` 为 `relative-python` 时，`argumentLines` 按顺序列出同一调用传入相对 Python 脚本路径的位置。首行对应实际的 `FileNotFoundError`。后续行只在固定源码中出现，不能据此断定执行过或文件也缺失。复查启动时的工作目录、同一提交中的脚本、相对导入和外部资源。这里只记录行号，不回填路径、不下载或运行脚本。

**启动时路径为空**　当 `attempt.startupCondition` 为 `unset-path`，先查 `pathSetting`。只有固定源码能将报错处唯一关联到配置读取时，才记录变量名 `configRef`、读取行号 `line`、使用位置 `location` 和源码摘要。不会读取配置值、扩大授权或自动更改 `requiredResources`。

**导入依赖时缺少属性**　当 `attempt.startupCondition` 记录 `dependency-attribute`，按 `location` 回查原始导入语句，对照安装报告和依赖锁。在同一解释器单独导入该包，再核对与原版本声明相符的环境。复装时保留旧锁、失败报告和累计次数。不得据此推断需要新凭据或自动放宽版本约束。

原生 Python 命令导出时可给 `paper-components.mjs` 指定 `--source-cache DIR`，其中 `trees/<完整提交>.json` 是已核实的完整 GitHub 文件树，`repositories/<Git blob ID>` 是对应的公开文件。导出器按已安装模块的相对路径摘要唯一匹配，校验文件长度与 Git 对象编号。只读本地缓存，不打开异常中的路径，不执行仓库代码，也不自动下载。重放时需要同样的文件。缺文件、变量动态计算或同名来源不清时，保留启动诊断，省略变量名。

生成和修复宿主插件时，CLI 检查 `index.mjs` 是否命名导出 `apply`。如果看到 `entryIssue`，请让 DSH 核对实际注册函数和导出名。若语法有误，先解决解析错误。审阅独立检查时，把工具和服务名与注册代码逐一核对，拒绝按位置或模糊名称挑选工具的脚本。

**怎样看插件的修复用量**　候选记录中的 `pluginRepair` 以 `reportSha256` 和 `checksSha256` 关联修复报告和原验收脚本。`actualRechecks` 与 `maxRounds` 是截至该报告的累计重验次数和上限。`proposalAttempts` 统计该份报告中的提案，`pendingProposals` 记录未触发重验的当前轮已用提案。`reason` 说明为什么停止。`round-limit` 要核对上限，`checks-disputed` 要独立核对判据，`no-progress` 要先复核提案被拒的原因。`interrupted` 要先处理执行中断，`review-required` 和 `error` 要核对实际报错。后续重验可能已经用掉余量，继续时按当前草稿核算。没有可核对的修复报告时省略该字段。

安装汇总把 `configure-resource` 中缺失的必需字段名、资源类型全部相同的组件归到一组，方便批量排查。`candidateActionBreakdown(entries).resourceGroups` 也包含只有一个组件的组，用 `entryId`、`version` 和 `reviewDigest` 标识每个目标。分组不导出配置值。逐组件确认具体资源和授权，补齐后分别重验。只有启动报错、没有资源声明的条目不参加分组。

候选插件已进入安装时，`reasonCode` 和 `nextAction` 取自最后一次安装报告。CLI 先核对报告摘要、组件 ID 和版本。修复轮次记录的是当时要修的故障，重验后可能已经走到另一阶段。资源或依赖缺口优先保留。检查脚本生成失败、没有有效脚本和安装报告时，标记 `check-preparation`，回到 5-02 重新生成并审阅。

| 最后失败的阶段 | 复核方向 |
|---|---|
| `plugin-verification` | `review-plugin` 核对安装、加载和插件自测 |
| `independent-behavior` | `review-behavior` 对照独立脚本核对观察到的行为与预期 |
| `independent-integration` | `review-integration` 核对宿主任务、工具可见性与集成结果 |

若 5-02 在独立审阅场景时遇到额度限制或可重试的服务错误，保留原库存和输出目录，恢复后运行同一条检查命令。CLI 复查脚本，逐份核对已完成答复的提示、阶段和具名模型设置，只请求未完成的答复。同一会话的用量只记一次。完成审阅即结束该次尝试，修订后的检查仍须独立复核。

原脚本争议复核和修订稿复核分别保存进度。对已批准脚本，如果精确编辑的 JSON 无法解析，反馈会标明 `format` 和 `applied=false`。作者按未改动的原稿重交，在三次提交上限内纠正格式。单凭格式错误不会重启场景审阅或允许重建脚本。

展示多次 Python 修订时，先校验报告，再用 `paper-candidates.mjs` 的 `pythonRevisionHistory` 对齐原入口 ID、论文和目标。按完成时间倒序列出修订版本和报告摘要。同一时间完成的复测并列显示。同仓库的其他入口各自保留证据。补齐条件后，先核对要重验的版本，原稿的命令只适用于原稿。

汇总 Skill 时，`skillRecheckPlan(candidate, history, reviews)` 会保留已实跑、仍需补验的用例。先核对原稿、试验稿、用例、检查和独立审阅回执。`pendingReviews` 按摘要记录该次的稿件、未覆盖的要求编号与已用次数。只有同一用例的明确续跑记录可以取代原提示。多套用例分开复核，互不借用通过结果。汇总只决定复核起点，执行前仍须核实原有额度和审批。

当一个 Skill 对应多套用例时，先检查整体依赖，再按 `byPair[].casesSha256` 分别核对报告、下一步和中断提示。只有同一套用例的明确后续报告才能接续此前的反馈。

检查中断后，`interruption.lastCompleted` 只说明中断前最后一次实测与冻结用例是否相符。先核对 `draftId` 和 `casesSha256`。`earlierDraft: true` 表示当时运行的是旧稿。`comparison: matched` 仍可能缺少独立确认，不能据此升级组件。

对照原文规则验收的 Skill，`reviewSignals` 按公开要求编号区分停止条件分歧、交付判断分歧、分支与原判据不符、各次复核均未通过。5-04 读取本轮及前轮摘要，先回查对应原文。摘要不包含执行输入、实际交付内容、评审原话或正确答案。检测到分歧不会改变判分或重置已用次数。

开放式任务的最后一次独立复核若已逐条标明两份输入走到的分支，可用 `reviewedDeliveryBranches` 在本机重放原交付判定。两份独立审阅应按各自的输入顺序得出相同结论。随后核实载入的用例、原验收摘要、交付内容与独立判定会话。每次必需的确认都要通过，保留原用例和累计次数。另行提交过的待定或否决意见仍按其原结论处理。

对配置缺失的 Python 入口，批次和 `create review` 共用 `inspectPythonResources`。先确认目标、制品版本和来源，再看 `resourceReviews.sites`。`fallback` 只表示存在默认参数或回退分支。`environmentNumbers` 为 3-02 指向需核对的引文。`numericPathRefs` 记录数值读取与路径声明的冲突，`reviewNotes` 提醒核对变量覆盖和模块导入。它们只能提示先审阅，不能代替资源授权、修订或复验。

`resourceReviews` 把 `requiredArguments` 和 `optionalArguments` 分开列出。若环境变量名是表达式，`dynamicReads` 最多显示 8 处文件、行号及读取方式，不保存表达式或配置值。仅当选中入口直接用签名参数读取环境变量，才会在 `argument` 标出参数路径。传入环境变量名，勿传凭据本身。先分别核对显式传参和默认路径。只解析配置的入口可以用本地普通样例检查，调用服务的入口仍须按原声明配置和验收。动态读取位置不用于授权。

`environmentGuard.related[]` 最多列出同一顶层导入链中的四个其他配置检查。对照行号和配置项之间的关系检查源码。只有实际触发的检查进入本次启动缺项统计。额外提示不会申请或授予读取权限。

若固定函数只通过调用参数接收数据，`resourceReviews.inputDataset` 会给出可回查的函数行号、原数据集配置名和参数顺序。人工核对全流程资源与选定函数的差异后，可在 `create revise --draft ID --target TARGET --feedback TEXT` 中加 `--dataset-inputs REF=ARG,ARG`。仅支持初次安装只缺一个数据集、无关联目标且未绑定独立检查的入口。新稿需要重新审阅和隔离安装。保留原证据和原输入条件，安装时复核调用链，调用时检查必填参数的 JSON 形状。 入口按固定相对位置加载的同目录辅助文件也要核对。`helpers` 记录辅助文件摘要和函数行号。`fields` 标出直接传给带类型声明的辅助函数的嵌套集合字段。集合使用数组表示，元组元素按固定长度和顺序填写，缺字段或类型冲突时拒绝执行。

用 `latestPythonRevisions` 从核对过的记录中选出每个入口的最近报告，并列的报告全部保留。`sharedWith` 只关联仓库提交、声明路径、文件摘要、变量和行号都相同的其他入口报告。共用声明允许合并排查，安装、授权、重验次数和验收结论仍按版本分别处理。

复验 CLI 修订稿时，用 `pythonRevisionPlans(entries, latest)` 查看下一步。`lineage.json` 中的 `pythonRechecks` 按 `reportSha256` 关联实测记录，保留该修订稿的依赖锁、启动变量名和累计重验次数。并列最新的报告分别保留。使用资源前仍须核实授权和版本。

调用方自身的用例或独立脚本还没准备好时，先处理这项检查。`pendingDependencies` 与 `pendingRootDependencies` 继续列出需要核对的上游。批次报告、重试排序和候选导出的 `dependencyRecovery` 只列出上游恢复后能按原检查重验的调用方。排序前核对本次批准的检查清单摘要，排序不改变审批、组件版本和验收资格。

如果调用方因必需依赖停下且没有自身的失败报告，导出时会按论文、目标、制品版本和安装回执核对上游。所有必需依赖均已通过时，`recoveredDependencies` 保留恢复依据，`nextAction` 标为 `recheck-caller`。调用方在自身原检查通过前保留 `candidate`。仍缺依赖、版本变动或证据不足时，先处理对应缺口。

在空白库存复验绑定 Python CLI 的 Skill 时，先取各上游通过验收的依赖锁摘要。共用一个依赖锁时，`boundPythonEnvironment` 校验文件后同时指定轮子目录与锁文件，防止同一目录下另一个能启动的环境被误选。依赖锁不同时，按各条安装记录分别复装上游。联合验收仍逐项核对锁摘要、版本、工具可见性和原始检查。

Skill 的用例还没冻结时，先看候选记录里的 `nextAction`。同一项出现多种问题，先核对判定依据，再核对输入，最后比较计算过程。只有 CLI 可识别的诊断才能给出具体方向。导出记录不复制模型说明和预期答案。

| 下一步 | 复核方法 |
|---|---|
| `review-evidence` | 回查原文，确认能否确定结果字段、单位及判定条件。缺少依据时保留候选 |
| `review-entrypoint` | 重审输入时发现当前目标缺必需的执行入口。回查 3-02 的分工和可用工具绑定，重新审阅后再验收 |
| `review-inputs` | 回到 4-01，检查正常和边界输入能否区分核心结果。按原规则交给 DSH 重审 |
| `review-coverage` | 按功能编号逐项核对 `output` 和 `success`。保留已冻结的判据，单独补验未覆盖的交付结果 |
| `review-load` | 按原名称和参数重新加载指定 Skill，核验正文回执，用原用例复验 |
| `review-calculation` | 回到 5-03，核对两次独立复算有分歧的字段、适用条件和精度 |
| `review-cases` | 核对完整用例记录，包括未明确归类的故障和已冻结用例的复审问题 |

重审输入时，4-01 若明确指出同一目标缺执行规则或入口，优先提示核对原文或工具。只识别 CLI 的直接诊断或完整报错对象，忽略进度事件和模型说明。这些提示不改变审批、冻结或验收条件。已有用例摘要时继续按原摘要验收。缺工具、依赖或资源时先按对应提示处理。

## create 自动修复 Demo

构建仓库并通过 `metaharness setup` 配置 DSH 和模型，导出配置中的密钥环境变量后运行。也可用 `--settings FILE` 提供另一份 MetaHarness 配置，文件中仅保存密钥变量名。

```bash
node docs/examples/metaharness/paper2plugin-repair-demo.mjs --out runs/paper2plugin-repair-demo
```

Demo 分别制造插件自测失败和独立集成失败。两例都从 `create review` 选择 `accept-with-repair`，追加独立检查路径后调用 `create build`。它核对默认最多重验 10 次的限制、检查文件摘要、真实 Agent 回合重放、修复后返回的 Formal ID，以及用 `install` 装入命名 DSH Profile 的回执。修复使用配置的模型 API，独立集成使用真实 DSH 回合和确定性模型响应。

每次运行使用独立库存与 Profile。输出目录下的 `run-*/summary.json` 汇总实际失败阶段、修复轮数、模型用量和 Formal Entry ID，各步骤 JSON 保存原始回执。两例均通过时退出 0，有失败时退出 2。

## 组件修复

`repair-plugin.mjs` 用真实 DSH 主 Agent 调用常驻 `med_cli`，读取固定源码和失败证据，在工作副本中修复后，经 `create draft` 导入并用 `create build --checks` 验收。调度器只准备上下文、执行会话并核对回执。

先用 `sagemed-cli inspect ID --section configuration` 定位固定源码，再用 `sagemed-cli metaharness check --scope entry --id ID` 获取失败报告，然后准备任务文件：

```json
{
  "entryId": "dsh-plugin:user/added/实际ID",
  "workspace": "/你的CLI仓库/data/user-inventory/workspaces/本次修复",
  "paper": "/你的论文目录/source.pdf",
  "failure": "/你的CLI仓库/data/user-inventory/checks/身份/检查编号/result.json"
}
```

```bash
node docs/examples/metaharness/repair-plugin.mjs --job repair-job.json --out runs/repair-attempt-1
node docs/examples/metaharness/repair-plugin.mjs --jobs jobs.json --out runs/repair-batch-1 --concurrency 2
```

可选 `checks` 指向已有的独立宿主检查；没有时，先由独立 DSH 会话编写检查，再冻结给修复会话。每个输出目录只执行一次，重试使用新目录和工作区。完成状态来自当前 Inventory 与独立检查回执，不采用模型自报。不得手工删除共享锁或事务日志；中断后通过原 `check` 重新执行准入。

独立检查作者的分批调度同时覆盖 Skill 固定用例和插件验收脚本。插件的首次源码、精确编辑、场景覆盖与独立反证各用独立的请求批次。每项记录原始编号块、真实会话和摘要，随检查文件一起复核。

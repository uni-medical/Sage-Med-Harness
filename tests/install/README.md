<!-- LOCKED: false -->

# Paper2Component 安装与验收测试

[完整流程图](../paper2component/logic/diagrams/01-overview/paper2component-flow.svg) · [验收和修复循环](../paper2component/logic/diagrams/02-steps/step-5-review.png) · [终点判据](../paper2component/logic/04-termination-points.md) · [100 篇实测回放](../paper2component/runs/d01-trajectory-20261215T1312Z/README.md)

`create` 的 `endpoint` 描述一次生成与验收的结果。组件只用 `candidate` 和 `formal`。单独执行 `install verify`、查看安装回执或修复单个入口时，只核对该入口的结果。`create` 汇总组件、必需依赖和计划覆盖，才能判定整轮交付情况。

## 按四个终点核对安装行为

| 终点 | 安装测试场景 | 预期结果和恢复动作 |
|---|---|---|
| [E01 未产出组件](../paper2component/logic/termination-analysis/E01.md) | 缺材料、无有效计划，或有计划但没有生成制品和复用 ID | `totalCount=0`，两种组件计数都为零。跳过安装。无计划查材料与规划，有计划核对选项、跳过理由和生成结果 |
| [E02 全部候选](../paper2component/logic/termination-analysis/E02.md) | 已有组件，检查、登记或验收停下，`readyCount=0` | 保留制品和原因。缺资源时补齐后重验，同名冲突时先修订再合装。检查脚本全部失败时仅报告本次检查结果 |
| [E03 部分交付](../paper2component/logic/termination-analysis/E03.md) | 至少一个 `formal`，`ready=false` | 保留 `usableEntryIds`。缺工具只影响依赖它的目标。计划两个插件、只生成一个且通过时，组件进度为 1/1，仍有功能缺口 |
| [E04 完整交付](../paper2component/logic/termination-analysis/E04.md) | `ready=true` | 核对功能覆盖、必需依赖、适用的联合验收和可用 ID。说明实际检查范围，工程验收不代表科研效果或临床有效性 |

**仍在进行时**　已有组件，正在等待审阅或首次验收，`endpoint=null`。仅凭组件都是 `candidate` 无法判定本轮已停下。`create checks` 的临时失败不覆盖草稿原有验收记录。

**重验同一制品**　缺资源时为 E02，补齐后保留摘要与制品并重验，全部通过且功能完整后为 E04。移除必要资源再验，若无其他通过项则回到 E02。核对 `create review`、`create history` 最新一轮与构建结果一致。

**修复次数**　开启 `--repair` 后，每个目标最多实际重验 10 次，首次验收单列。每轮最多 6 份修复提案，无有效提案即停止该目标。其他独立目标继续，最后按通过数和交付范围汇总。

## 批量生成与安装

[批量流程图](../paper2component/logic/diagrams/04-batch/paper-batch.svg) · [清单、审阅与恢复命令](../../docs/examples/metaharness/README.zh.md#pdf-批量生成与验证)

先运行 `generate`。无工具绑定的自动 Skill 从论文要求制定正常和边界用例，在本机 DSH 加载并核对返回值。核对草稿和检查后，只将审阅过的记录交给 `validate` 串行验收。脚本或用例被替换时原审批失效。缺检查的目标暂缓登记，其他独立目标可继续。检查准备失败时重试生成阶段，运行资源补齐后重试验收阶段。

## Python 仓库与图谱验收

1. **扫描与审阅**　使用[固定提交的单文件及多文件样例](../../cli/tests/test-paper-python.mjs)。确认扫描不执行上游代码。多文件样例包含 `src/`、相对导入、跨目录导入和包初始化文件。核对收集的源码清单，排除无关模块。
2. **共用安装验收**　审阅全部源码后执行 `create build --draft ID --accept DIGEST`，再用 `install verify ENTRY_ID` 重验。两者都走 [`runStagedInstallAndVerify`](../../cli/core/installer/engine/install-execution.ts)。实际安装后调用命令，核对 JSON 输出，修改间接导入的文件后再调用应报错。
3. **保留可恢复项**　缺少外部包时保留 `candidate`，补齐后重验同一入口。仓库源码缺失或是符号链接时，核对 `pythonProject.missing` 与 `reviewGaps`，重新获取源码并审阅新草稿。确认不影响无关入口。
4. **图谱复核**　用 `create review --draft ID --graph` 检查[快照 Schema](../../docs/schemas/paper-graph.schema.json)、接口、逐文件摘要、安装报告摘要和联合验收。单项安装通过但本轮工具不可用时，检查 `installationStatus=formal`、`runStatus=candidate`、`readyForReview=false` 同时成立。

## 回归测试

在仓库根目录运行。常规测试覆盖[终点与恢复动作](../../cli/tests/test-create-contracts.mjs)及[单入口安装、回执与修复](../../cli/tests/test-unified-install-verify-pipeline.mjs)。

```bash
pnpm run build
node --import tsx --test cli/tests/test-create-contracts.mjs cli/tests/test-unified-install-verify-pipeline.mjs cli/tests/test-paper-python.mjs cli/tests/test-paper-batch.mjs
```

在已配置 DSH 的本机单独启用[宿主验收](../../cli/tests/test-create-dsh.mjs)。[原生 CLI 测试](../../cli/tests/test-bound-cli-runtime.mjs)还需将 `SAGEMED_TEST_DSH_PACKAGES` 指向本机 DSH 的 `node_modules/@deepseek-ai` 目录。

```bash
DSH_MED_TEST_CREATE_DSH=1 node --import tsx --test cli/tests/test-create-dsh.mjs
DSH_MED_TEST_CREATE_DSH=1 node --import tsx --test cli/tests/test-paper-batch.mjs
fixture_dir="$(mktemp -d "$PWD/.local-dsh-fixture.XXXXXXXX")"
TMPDIR="$fixture_dir" SAGEMED_TEST_CLI_NODE=/usr/bin/node \
  node --import tsx --test --test-name-pattern="^native DSH sandbox" cli/tests/test-bound-cli-runtime.mjs
find "$fixture_dir" -depth -type d -empty -delete
```

2026-12-16 在 Linux、Node.js 24.11.1、Python 3.14.7 上通过类型检查、重复构建摘要对比、目录校验和 `npm pack --dry-run`。常规测试 622 项，以 `--test-concurrency=10` 运行通过 605 项，另有 17 项需特定环境。在本机 DSH 上单独通过 10 项宿主验收、2 项批处理宿主测试和 1 项原生 CLI 测试。合计通过 618 项。其余 4 项依赖 DSH Desktop，当前环境未运行。

- 独立安装包通过校验和检查和冒烟测试。解压后再次加载图谱 Schema，确认拒绝无效快照，并验证 Python 扫描器能收集入口导入的本地模块。
- [Python 仓库回归](../../cli/tests/test-paper-python.mjs)使用固定提交的模拟 GitHub 响应，在本机实际安装和调用普通计算函数、`argparse` 脚本和含 5 个源码文件的包。多文件函数输入 `{"x":7}` 返回 `{"result":9}`。修改间接依赖后调用被拒绝。另核对 `inspect --section interfaces`、循环导入、缺失和链接文件，未运行完整 Biomni 仓库。
- 宿主验收使用真实本机 DSH、隔离目录和脚本化模型回复。原生测试使用 `/usr/bin/node` 作为子进程入口。缺少必需工具时还比对了快照中两项 Skill 的安装资格和本次可用性。
- [批处理回归](../../cli/tests/test-paper-batch.mjs)覆盖重复编号、单篇材料失败、断点恢复、跨进程限流、预算暂停和续跑、脚本与用例变更、主项统计和验收结果。
- 20 份合成 PDF 并发演练中，预设无选项的 18 份到 E01，1 个 Skill 和 1 个插件到 E04。注入的 429 经退避恢复。另用 2 份输入核对预算耗尽、提高预算和续跑。
- 两批 100 篇论文和 8 篇复测均使用保存的验收记录回放。最近 100 篇共 658 组功能，其中 124 组主项通过。另对其中有联合验收记录的 53 份构建[重新校验图谱](../paper2component/logic/03-schema-prompts.md#graph-snapshot)，覆盖 118 个新建组件。53 份通过结构与摘要检查，1 份可送审。没有重新安装这批组件或调用在线模型。

[2026-12-07 目录安装核查](./组件安装问题核查与解决方案.md)保留当时的环境、计数和安装证据。

// LOCKED: false

export const organizedHelp = `sagemed-cli：发现、安装、使用、创造与评估

  1. sagemed-cli search QUERY                  搜索组件
  2. sagemed-cli inspect ID                    查看详情
  3. sagemed-cli neighbors ID                  探索关系
  4. sagemed-cli install ID|SOURCE             统一安装、三阶段验证（verify / --checks）与本地修复（repair / --repair）
  5. sagemed-cli create "需求" [--from FILE|PMC|URL] 从需求、论文或仓库创造组件
  6. sagemed-cli metaharness "任务"            按任务检索、组合并执行
  7. sagemed-cli evaluate                      评估组件质量

子命令帮助：sagemed-cli <命令> --help
高级功能与完整参数：sagemed-cli --help-all（run、check，以及维护开发入口）。
create 生成后使用 review、revise 或 build，完整参数见 create --help。
`

const detailedHelp = `sagemed-cli：完整帮助（日常、高级及维护功能）

日常功能：

1. search
  sagemed-cli search export          # 全量导出到固定 runs/search/all-entries/
  sagemed-cli search QUERY [--type TYPE] [--source native|added]
                 [--limit N]

2. inspect
  sagemed-cli inspect ID [--section overview|capabilities|interfaces|interface-sources|materials|configuration|edits]
  sagemed-cli inspect --api [NAME] [--json]

3. neighbors
  sagemed-cli neighbors ID [--mode dependencies|producers|consumers|alternatives|complements] [--depth N] [--limit N]
  sagemed-cli neighbors ID --mode relations

4. install / uninstall：统一安装、三阶段验证与用户侧循环修复
  sagemed-cli install ID|SOURCE [--profile NAME] [--checks FILE] [--repair] [--sandbox DIR] [--dry-run] [--install-only] [--allow-unreviewed] [--json]
  sagemed-cli install verify ID [--checks FILE] [--diagnostic] [--sandbox DIR] [--json]
  sagemed-cli install repair status|run|demote|promote|reset [ID] [--json]
  sagemed-cli install --list [--json]
  sagemed-cli install --status INSTALLATION_ID [--json]
  sagemed-cli uninstall INSTALLATION_ID [--dry-run] [--json]

5. create：创造组件
  sagemed-cli create "需求" [--from FILE|PMC_ID|URL] [--search-papers] [--offline]
  sagemed-cli create review --draft ID
  sagemed-cli create revise --draft ID --feedback TEXT
  sagemed-cli create build --draft ID --accept DIGEST [--checks FILE] [--repair]
  sagemed-cli create history [ID]

6. metaharness：组件编辑与智能体组合
  sagemed-cli metaharness "任务"
  sagemed-cli metaharness --prompt-file task.md
  sagemed-cli metaharness edit api configure NAME --base-url URL (--key-env ENV | --public)
  sagemed-cli metaharness edit api remove NAME
  sagemed-cli metaharness edit update ID [--name TEXT] [--description TEXT] [--tags A,B]
  sagemed-cli metaharness edit exclude ID
  sagemed-cli metaharness edit restore ID

   Harness 组合与运行
  sagemed-cli metaharness generate --id ID --query TEXT [--entry ENTRY_ID] [--preset ID]
  sagemed-cli metaharness show --id ID [--json]
  sagemed-cli metaharness list [--json]
  sagemed-cli metaharness edit --id ID --revision N --reason TEXT [--patch FILE] [--add-entry ID]
  sagemed-cli metaharness assemble --id ID
  sagemed-cli metaharness run --id ID [--prompt-file FILE] [--cwd DIR]
  其他命令见 sagemed-cli metaharness --help

inspect 完整读取方式
  sagemed-cli inspect ID [--section overview|capabilities|interfaces|interface-sources|materials|configuration|edits]
  sagemed-cli inspect --api [NAME] [--json]   # 查看个人 API 配置状态
  sagemed-cli inspect --section edits          # 读取全部本地编辑策略
  sagemed-cli inspect ID --material ID [--start N --length N] [--query TASK]
  sagemed-cli inspect --evidence EVIDENCE_ID [TO_ID] [--json]

search 返回 queryId，记录在 runs/search/queries/。
组件安装、查看已安装与卸载：sagemed-cli install --help（install --list 列出回执与安装路径）。
search 统一检索原生与用户 Formal Entry，包含准入后的论文生成组件。
queryId/total/entries 对应同一 Entry 集合，能力用 metaharness edit --add-entry 接入。
用户目录默认 ~/.dsh-med/user-inventory/，可用 DSH_MED_USER_INVENTORY 指定。
search 的 --source 仅为 native/added，指定时只检索对应 Entry。--type 也过滤论文插件，--limit 分别限制两类结果。
neighbors 默认 dependencies，支持 --depth 1..3（默认 1）；relations 含配套建议。
create draft 可检索并复用现有能力。使用 --interactive 时在终端审阅与确认。build 返回 ready 表示准入状态。
metaharness edit update 只带 ID 查看字段，带 name/description/tags 修改；修改、exclude/restore 直接生效并记录操作。子命令帮助：sagemed-cli <命令> --help。
完整帮助：sagemed-cli --help-all（维护、开发、独立安装与兼容入口）。
`

const advancedHelp = `高级功能：
  sagemed-cli run [原 workflow 参数；真实执行需 --install --execute --contract --dsh-profile 等]
  sagemed-cli run api NAME --path PATH [--query JSON --method GET|POST --input FILE]
  sagemed-cli run tool --installed-manifest FILE --entry ID --args FILE --workdir EMPTY_DIR --runtime-root DIR
  sagemed-cli run context|result|assessment STATE.json [对应原参数]
  sagemed-cli run trajectory analyze --trace FILE --out NEW_DIRECTORY [--json]
  sagemed-cli check --contract FILE --report FILE --manifest FILE --artifact-root DIR [--json]
  sagemed-cli check --scope evidence [原 verify-evidence 参数]
  sagemed-cli check --scope entry --id ENTRY_ID [--id ENTRY_ID] [--checks FILE]
  sagemed-cli check --scope metaharness [--runtime DIR] [--id ID]   # 基础闭环或当前 Preset 修订试跑

`

export const organizedFullHelp = `${detailedHelp}
组件评估：
  sagemed-cli evaluate init/check/run/package/convert-paper
  完整参数：sagemed-cli evaluate --help；可选 Python 引擎按需准备。

维护与开发（独立入口，仅在完整帮助展示）：
  sagemed-cli catalog validate [--json]
  sagemed-cli catalog rebind [--apply] [--json]
  sagemed-cli catalog recover --apply [--json]
  sagemed-cli catalog recover --scope intake --workspace FILE --apply
  sagemed-cli catalog promote --api-url URL --id ID [--token-env NAME]
  sagemed-cli repair status|demote|promote|run|reset|sync-official ...（别名 receipt；双层安装回执与 Formal↔Candidate 修复）
  sagemed-cli forge github|build|verify|ecosystem [原 biomed-forge 参数]

兼容映射（保留已有脚本调用）：
  api configure/remove → metaharness edit api configure/remove
  api status → inspect --api；api request → run api
  check catalog validate → catalog validate
  read → inspect；execute → run；runs → run context/result/assessment/trajectory
  discover/capabilities/query → 独立目录协议
  relations/companions/compose/evidence/plan/workflow 等仍沿用已有七类映射

neighbors 完整参数见 neighbors --help-all；inspect 参数见 inspect --help。
neighbors 默认 dependencies，支持 --depth 1..3；relations 含配套建议。
API 配置编辑用 metaharness edit api，查看用 inspect --api，执行用 run api。
query --action JSON 仍是单步只读接口，不启动内部模型。
装配、实际执行、程序检查和科学评价分别记录。

${advancedHelp}
`

export const neighborsHelp = `sagemed-cli neighbors：查看 Entry 关系
  sagemed-cli neighbors ID [--mode MODE] [--depth N] [--limit N]

  dependencies  依赖与资源要求（默认）
  producers     能提供本 Entry 输入的上游候选
  consumers     能使用本 Entry 输出的下游候选
  alternatives  任务相同的替代候选
  complements   上、下游候选合集
  relations     已有关系、来源及配套信息

depth 仅用于 dependencies，1..3，默认 1。limit 为结果数量上限，1..50，默认 50。
参数说明：sagemed-cli neighbors --help-all
`
export const neighborsFullHelp = `${neighborsHelp}
  --mode MODE    关系类型，默认 dependencies
  --depth N      依赖展开层数，1..3，默认 1
  --limit N      最多返回 N 条完整结果，1..50，默认 50
relations 返回固定概览，不接 depth/limit。其他模式的分页由程序处理。
`

export const inspectHelp = `sagemed-cli inspect：读取详情、配置、来源材料和证据

先运行 sagemed-cli inspect 查看可选 section，再按需读取：
  sagemed-cli inspect ID                     # 默认查看 overview
  sagemed-cli inspect ID --section SECTION   # 查看指定内容

可选 section：
  overview           Entry 概览：名称、描述、类型与来源（默认）
  capabilities       已登记的能力
  interfaces         已收录的接口输入与输出
  interface-sources  接口定义的来源快照
  materials          可读材料列表及材料 ID
  configuration      Entry 的安装与支持信息
  edits              本地修改、搜索排除状态与历史

以上为支持的查看类型；具体 Entry 未收录资料时可能返回空结果。
例如：sagemed-cli inspect ID --section materials

其他查看方式与完整参数：
  sagemed-cli inspect --api [NAME] [--json]   # 查看 API 地址、密钥引用和配置状态
  sagemed-cli inspect ID [--section overview|capabilities|interfaces|interface-sources|materials|configuration|edits]
  sagemed-cli inspect --section edits
  sagemed-cli inspect ID --material MATERIAL_ID [--start N --length N] [--query TASK]
  sagemed-cli inspect --evidence EVIDENCE_ID [TO_ID] [--json]

默认 overview；--section materials 列出材料，再用 --material 读取指定材料的原文窗口。
--material 与 --section 分别使用；--start/--length 仅用于材料窗口。
详情与材料读取可选 --task-spec FILE --limit N --max-bytes N --next JSON。
自带材料可用 --material-manifest FILE --material-root DIR；来源和快照检查沿用原实现。
--evidence 只接受一个证明 ID 或两个 Entry/能力 ID，以及可选 --json。
read 是原读取入口，继续兼容。
`

export const installationHelp = `sagemed-cli install / uninstall：统一安装、三阶段验证（Install & Verify）、本地修复与卸载
  sagemed-cli install ID|SOURCE [--type TYPE --profile NAME --skill NAME --bin NAME]
              [--asset ID --entrypoint PATH --version VERSION --sha256 SHA --strip-components N]
              [--server-name NAME --header-env Header=ENV --header-prefix Header=PREFIX]
              [--checks FILE --diagnostic --repair --sandbox DIR]
              [--no-user-path --install-only --dry-run --allow-unreviewed --json]
  sagemed-cli install verify ID [--id ID ...] [--checks FILE] [--diagnostic] [--sandbox DIR] [--json]
  sagemed-cli install repair status|run|demote|promote|reset [ID] [...] [--json]
  sagemed-cli install --list [--json]            列出已安装组件、安装路径是否仍在、安装时间
  sagemed-cli install --status INSTALLATION_ID   查看单个已安装组件的磁盘回执
  sagemed-cli uninstall INSTALLATION_ID [--dry-run --json]

说明：
  - verify（别名 check）统一支持用户新增组件（user/added/* 三层准入）与官方目录组件（零残留沙箱三阶段校验）。
  - repair（别名 receipt）管理用户侧双层安装回执与本地循环修复（官方只读基线保持不变；维护者回写官方策略见 --help-all 的 repair sync-official）。
  - --list 和 --status 读取 DSH_HOME/dsh-med/receipts 回执。任务 Harness 使用 metaharness assemble 装配。
`

export const catalogValidationHelp = `sagemed-cli catalog validate [--json]
只读校验当前目录与固定来源。修改派生绑定使用 catalog rebind/recover。
`

export const catalogHelp = `sagemed-cli catalog：目录校验、维护与产物晋级
  sagemed-cli catalog validate [--json]
  sagemed-cli catalog rebind [--apply] [--json]
  sagemed-cli catalog recover --apply [--json]
  sagemed-cli catalog recover --scope intake --workspace FILE --apply
  sagemed-cli catalog promote --api-url URL --id ID [--token-env NAME] [--json]
rebind 维护派生绑定，recover 恢复目录或补录，promote 沿用原产物晋级审核条件。
只读目录校验用 validate；修改派生绑定或晋级沿用原审核条件。
`

export const trajectoryHelp = `sagemed-cli run trajectory analyze --trace FILE [--trace FILE ...] [--prior LEDGER.json] --out NEW_DIRECTORY [--model NAME] [--json]
读取本地调用轨迹，生成待核实的关系候选和来源核查计划；不执行工具或更新活动目录。
`

export const runRecordHelp: Record<string, string> = {
  context: 'sagemed-cli run context STATE.json [--out NEW_DIRECTORY] [--artifact ID | --field KEY] [--pointer JSON_POINTER] [--assessment FILE --sha256 HASH] [--json]\n读取停止后的运行上下文和已登记制品；--out 仅写新导航目录，不重放任务。\n',
  result: 'sagemed-cli run result STATE.json [--assessment FILE --sha256 HASH] [--delivery FILE --delivery-sha256 HASH] [--json]\n读取执行、证据、外部评价和本地交付状态；引用文件必须同时提供摘要。\n',
  assessment: 'sagemed-cli run assessment STATE.json [--template | --assessment FILE --sha256 HASH | --input DRAFT.json --out NEW_DIRECTORY] [--json]\n生成模板、读取或保存外部评价；这三项分别调用，不执行任务或修改原记录。\n',
}

export const runHelp = `sagemed-cli run：执行工具或任务，读取运行记录
  sagemed-cli run api NAME --path PATH [--query JSON --method GET|POST --input FILE]
  sagemed-cli run --contract FILE --install --execute --dsh-home DIR --dsh-profile NAME
              --artifact-root DIR --evidence-report FILE --evidence-manifest FILE --out FILE [原 workflow 参数]
  sagemed-cli run tool --installed-manifest FILE --entry ID --args FILE --workdir EMPTY_DIR --runtime-root DIR
  sagemed-cli run context STATE.json [--field KEY | --artifact ID] [--pointer JSON_POINTER] [--out NEW_DIRECTORY] [--json]
  sagemed-cli run result STATE.json [--assessment FILE --sha256 HASH] [--delivery FILE --delivery-sha256 HASH] [--json]
  sagemed-cli run assessment STATE.json [--template | --assessment FILE --sha256 HASH | --input FILE --out NEW_DIRECTORY] [--json]
  ${trajectoryHelp.trim()}

tool、context、result、assessment 和 trajectory analyze 可各自使用 --help。
context/result 读取已有记录；assessment 接入外部评价；trajectory 生成本地分析。
执行、程序检查和科学评价分别记录。execute 和 runs 的旧调用继续兼容。
`

export type CliRoute = { kind: 'help' | 'legacy' | 'graph' | 'entry-edit' | 'create' | 'forge' | 'meta' | 'execute' | 'check' | 'search' | 'api' | 'evaluate' | 'repair'; args: string[] }

/** 数据：run 或旧 runs 的参数；算法：识别记录子命令，保留原执行参数和各读取服务的协议。 */
function runRoute(args: string[], recordsOnly = false): CliRoute {
  if (!args.length || args.length === 1 && ['--help', '-h'].includes(args[0]!)) return {kind: 'help', args: ['run']}
  if (!recordsOnly && args[0] === 'api') return {kind: 'api', args: ['request', ...args.slice(1)]}
  const names: Record<string, string> = {context: 'workflow-context', result: 'workflow-result', assessment: 'workflow-assessment', trajectory: 'trajectory'}
  const target = Object.hasOwn(names, args[0]!) ? names[args[0]!] : undefined
  if (target && Object.hasOwn(runRecordHelp, args[0]!) && args.length === 2 && ['--help', '-h'].includes(args[1]!)) return {kind: 'help', args: [args[0]!]}
  if (target === 'trajectory' && (args.length === 1 || args.length === 2 && ['--help', '-h'].includes(args[1]!) || args.length === 3 && args[1] === 'analyze' && ['--help', '-h'].includes(args[2]!))) return {kind: 'help', args: ['trajectory']}
  if (target) return {kind: 'legacy', args: [target, ...args.slice(1)]}
  if (recordsOnly) throw Error('runs requires context, result, assessment or trajectory; use run for execution')
  return {kind: 'execute', args}
}

/** 数据：用户 argv；算法：只归并功能入口，原参数原样交给已有解析器。 */
export function resolveCliRoute(argv: string[]): CliRoute {
  const [command, ...args] = argv
  if (!command || ['--help', '-h'].includes(command)) return {kind: 'help', args: []}
  if (command === '--help-all') {if (args.length) throw Error('--help-all does not accept arguments'); return {kind: 'help', args: ['all']}}
  if (command === 'api') return {kind: 'api', args}
  if (command === 'repair' || command === 'receipt') return {kind: 'repair', args}
  if (command === 'evaluate') return {kind: 'evaluate', args}
  if (command === 'create') return {kind: 'create', args}
  if (command === 'paper2plugin') throw Error('论文组件操作使用 sagemed-cli create --help')
  if (command === 'legacy') return {kind: 'legacy', args}
  if (['entryedit', 'entry_edit', 'entry-edit'].includes(command)) throw Error('创造组件使用 create，编辑已有 Entry 使用 metaharness edit')
  if (['metaharness', 'meta_harness', 'meta-harness'].includes(command)) {
    if (args[0] === 'edit' && args[1] === 'api') {
      if (args[2] && !['configure', 'remove', '--help', '-h'].includes(args[2])) throw Error('API 状态使用 inspect --api，调用使用 run api')
      return {kind: 'api', args: args.slice(2)}
    }
    if (args[0] === 'edit' && (args.length === 1 || args.length === 2 && ['--help', '-h', '--help-all'].includes(args[1]!))) return {kind: 'entry-edit', args: args.slice(1)}
    if (args[0] === 'paper2plugin' || args[0] === 'edit' && args[1] === 'add') throw Error('组件创造和验收使用 sagemed-cli create --help')
    if (args[0] === 'edit' && ['update', 'exclude', 'restore'].includes(args[1] ?? '')) return {kind: 'entry-edit', args: args.slice(1)}
    if (['install', 'uninstall'].includes(args[0] ?? '')) {
      if (args.length === 1 || args.length === 2 && ['--help', '-h'].includes(args[1]!)) return {kind: 'help', args: ['installation']}
      return {kind: 'legacy', args}
    }
    return {kind: 'meta', args}
  }
  if (command === 'execute' || command === 'run') return runRoute(args)
  if (command === 'check') {
    if (args[0] === 'catalog') {
      if (args.length === 1 || args.includes('--help') || args.includes('-h')) return {kind: 'help', args: ['catalog-validation']}
      if (args[1] && !['validate', '--help', '-h'].includes(args[1])) throw Error('check catalog 只做 validate；目录修改使用 catalog')
      return {kind: 'legacy', args: ['catalog', 'validate', ...args.slice(args[1] === 'validate' ? 2 : 1)]}
    }
    return {kind: 'check', args}
  }
  if (command === 'catalog' && args[0] === 'validate' && args.length === 2 && ['--help', '-h'].includes(args[1]!)) return {kind: 'help', args: ['catalog-validation']}
  if (command === 'catalog' && (!args.length || args.length === 1 && ['--help', '-h'].includes(args[0]!))) return {kind: 'help', args: ['catalog']}
  if (command === 'forge') return {kind: 'forge', args}
  if (command === 'inspect' && args.includes('--api')) {
    if (args.filter(value => value === '--api').length !== 1) throw Error('duplicate --api')
    return {kind: 'api', args: ['status', ...args.filter(value => value !== '--api')]}
  }
  if (['neighbors', 'inspect', 'read'].includes(command)) return {kind: 'graph', args: [command, ...args]}
  if (command === 'runs') return runRoute(args, true)
  if (command === 'search') return {kind:'search',args}
  if (['install', 'uninstall'].includes(command) && (args.length === 0 || args.length === 1 && ['--help', '-h'].includes(args[0]!))) return {kind: 'help', args: ['installation']}
  return {kind: 'legacy', args: argv}
}

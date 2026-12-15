// LOCKED: false

export const organizedHelp = `sagemed-cli：发现、理解、连接、安装、任务编排、创造与评估

  1. sagemed-cli search QUERY                  发现组件（支持 --type、--role、--limit）
  2. sagemed-cli inspect ID                    查看详情、接口、配置与证据
  3. sagemed-cli neighbors ID                  探索依赖、上下游、替代与互补关系
  4. sagemed-cli install ID|SOURCE             安装、三阶段验证（verify / --checks）、本地修复（repair / --repair）与回执管理
  5. sagemed-cli metaharness "任务"            按任务发现、装配、运行与迭代（含 metaharness check）
  6. sagemed-cli create "需求" [--from ...]    从需求、论文、PMCID 或仓库创造可验证插件
  7. sagemed-cli evaluate                      六维质量评估并生成质量卡片

子命令帮助：sagemed-cli <命令> --help
完整参数：sagemed-cli --help-all
仓库维护命令（catalog / repair sync-official / forge / run-tool / run-api）：sagemed-cli-dev --help
`

export const organizedFullHelp = `${organizedHelp}
详细命令示例：

1. search（发现）
  sagemed-cli search QUERY [--type skill|mcp|cli|dsh-plugin] [--source native|added] [--limit N]
  sagemed-cli search export

2. inspect（理解）
  sagemed-cli inspect ID [--section overview|capabilities|interfaces|interface-sources|materials|configuration|edits]
  sagemed-cli inspect ID --material MATERIAL_ID [--start N --length N] [--query TASK]
  sagemed-cli inspect --evidence EVIDENCE_ID [TO_ID] [--json]
  sagemed-cli inspect --api [NAME] [--json]

3. neighbors（连接）
  sagemed-cli neighbors ID [--mode dependencies|producers|consumers|alternatives|complements|relations] [--depth 1..3] [--limit 1..50]

4. install / uninstall（统一安装、三阶段验证与本地循环修复）
  sagemed-cli install ID|SOURCE [--profile NAME] [--checks FILE] [--repair] [--sandbox DIR] [--dry-run] [--install-only] [--allow-unreviewed] [--json]
  sagemed-cli install verify ID [--checks FILE] [--diagnostic] [--sandbox DIR] [--json]
  sagemed-cli install repair status|run|demote|promote|reset [ID] [--json]
  sagemed-cli install --list [--json]
  sagemed-cli install --status INSTALLATION_ID [--json]
  sagemed-cli uninstall INSTALLATION_ID [--dry-run] [--json]

5. metaharness（任务编排与迭代）
  sagemed-cli metaharness "任务"
  sagemed-cli metaharness generate --id ID --query TEXT [--entry ENTRY_ID] [--preset ID]
  sagemed-cli metaharness assemble --id ID
  sagemed-cli metaharness run --id ID [--prompt-file FILE] [--cwd DIR]
  sagemed-cli metaharness check [--runtime DIR] [--id ID]
  sagemed-cli metaharness edit update|exclude|restore ID ...
  sagemed-cli metaharness edit api configure|remove NAME ...

6. create（创造组件）
  sagemed-cli create "需求" [--from FILE|PMC_ID|URL] [--search-papers] [--offline]
  sagemed-cli create review|revise|build|history ...

7. evaluate（质量评估）
  sagemed-cli evaluate init|check|run|package|convert-paper ...
`

export const devHelp = `sagemed-cli-dev：维护者与开发辅助命令

  sagemed-cli-dev catalog validate [--json]           校验目录索引、安装目标与 Entry QA 门禁
  sagemed-cli-dev catalog rebind [--apply] [--json]   重绑定派生能力/接口索引摘要
  sagemed-cli-dev catalog recover [--apply] [--json]  恢复未完成的目录或补录事务
  sagemed-cli-dev catalog promote ...                 晋级已验证产物
  sagemed-cli-dev repair sync-official ID [--apply]   将已验证的用户安装回执同步回官方 entry-qa-policy.json（兼容全套 repair 子命令）
  sagemed-cli-dev check-entry --id ID [--checks FILE] 兼容别名（等价于 sagemed-cli install verify --id ID --json）
  sagemed-cli-dev forge github|build|verify|ecosystem 目录锻造与生态提取工具
  sagemed-cli-dev run-tool --installed-manifest ...   直接调用已安装工具进行调试
  sagemed-cli-dev run-api NAME --path PATH ...        调用已配置的个人 HTTP API

日常用户命令（search / inspect / neighbors / install / metaharness / create / evaluate）请使用 sagemed-cli。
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

其他查看方式：
  sagemed-cli inspect --api [NAME] [--json]
  sagemed-cli inspect --section edits
  sagemed-cli inspect ID --material MATERIAL_ID [--start N --length N] [--query TASK]
  sagemed-cli inspect --evidence EVIDENCE_ID [TO_ID] [--json]
`

export const installationHelp = `sagemed-cli install / uninstall：统一安装、三阶段验证（Install & Verify）、本地修复与卸载
  sagemed-cli install ID|SOURCE [--type TYPE --profile NAME --skill NAME --bin NAME]
              [--asset ID --entrypoint PATH --version VERSION --sha256 SHA --strip-components N]
              [--server-name NAME --header-env Header=ENV --header-prefix Header=PREFIX]
              [--checks FILE --diagnostic --repair --sandbox DIR]
              [--no-user-path --install-only --dry-run --allow-unreviewed --json]
  sagemed-cli install verify ID [--id ID ...] [--checks FILE] [--diagnostic] [--sandbox DIR] [--json]
  sagemed-cli install repair status|run|demote|promote|reset [ID] [...] [--json]
  sagemed-cli install --list [--json]            列出已安装组件、路径存在状态与安装时间
  sagemed-cli install --status INSTALLATION_ID   查看单个已安装组件的磁盘回执
  sagemed-cli uninstall INSTALLATION_ID [--dry-run --json]

说明：
  - verify（别名 check）统一支持用户新增组件（user/added/* 三层准入）与官方目录组件（零残留沙箱三阶段校验）。
  - repair（别名 receipt）管理用户本地双层安装回执与循环修复（官方只读文件保持不变；维护者回写官方策略用 sagemed-cli-dev repair sync-official）。
  - --list 和 --status 读取 DSH_HOME/dsh-med/receipts 回执。任务 Harness 使用 metaharness assemble 装配。
`

export const catalogValidationHelp = `sagemed-cli-dev catalog validate [--json]
只读校验当前目录索引、安装规格与 Entry QA 门禁。修改派生绑定使用 catalog rebind/recover。
`

export const catalogHelp = `sagemed-cli-dev catalog：目录校验与派生绑定维护
  sagemed-cli-dev catalog validate [--json]
  sagemed-cli-dev catalog rebind [--apply] [--json]
  sagemed-cli-dev catalog recover --apply [--json]
  sagemed-cli-dev catalog recover --scope intake --workspace FILE --apply
`

export type PublicCliRoute =
  | { kind: 'help'; topic: 'summary' | 'all' | 'installation' }
  | { kind: 'search' | 'inspect' | 'neighbors' | 'install' | 'uninstall' | 'metaharness' | 'entry-edit' | 'api' | 'create' | 'evaluate'; args: string[] }

/** 数据：公开 CLI argv；算法：只分发 7 类公开用户命令，拒绝已移除的维护/兼容入口。 */
export function resolvePublicCliRoute(argv: string[]): PublicCliRoute {
  const [command, ...args] = argv
  if (!command || ['--help', '-h'].includes(command)) return { kind: 'help', topic: 'summary' }
  if (command === '--help-all') {
    if (args.length) throw Error('--help-all does not accept arguments')
    return { kind: 'help', topic: 'all' }
  }
  if (command === 'search') return { kind: 'search', args }
  if (command === 'inspect') return { kind: 'inspect', args }
  if (command === 'neighbors') return { kind: 'neighbors', args }
  if (command === 'install') return { kind: 'install', args }
  if (command === 'uninstall') return { kind: 'uninstall', args }
  if (command === 'create') return { kind: 'create', args }
  if (command === 'evaluate') return { kind: 'evaluate', args }
  if (['metaharness', 'meta_harness', 'meta-harness'].includes(command)) {
    if (args[0] === 'edit' && args[1] === 'api') {
      if (args[2] && !['configure', 'remove', '--help', '-h'].includes(args[2])) throw Error('API 状态使用 inspect --api，调用使用 sagemed-cli-dev run-api')
      return { kind: 'api', args: args.slice(2) }
    }
    if (args[0] === 'edit' && (args.length === 1 || args.length === 2 && ['--help', '-h', '--help-all'].includes(args[1]!))) return { kind: 'entry-edit', args: args.slice(1) }
    if (args[0] === 'edit' && ['update', 'exclude', 'restore'].includes(args[1] ?? '')) return { kind: 'entry-edit', args: args.slice(1) }
    if (args[0] === 'install') return { kind: 'install', args: args.slice(1) }
    if (args[0] === 'uninstall') return { kind: 'uninstall', args: args.slice(1) }
    return { kind: 'metaharness', args }
  }
  if (command === 'check' && args[0] === '--scope' && args[1] === 'entry') {
    const rest = args.slice(2)
    const addJson = !rest.includes('--help') && !rest.includes('-h') && !rest.includes('--json')
    return { kind: 'install', args: ['verify', ...(addJson ? ['--json'] : []), ...rest] }
  }
  if (command === 'check' && args[0] === '--scope' && args[1] === 'metaharness') {
    return { kind: 'metaharness', args: ['check', ...args.slice(2)] }
  }
  if (command === 'repair' || command === 'receipt') {
    throw Error(`'${command}' is unified under 'sagemed-cli install repair ...' (for maintainer sync-official, run 'sagemed-cli-dev repair sync-official ...')`)
  }
  if (command === 'check-entry') {
    throw Error(`'check-entry' is unified under 'sagemed-cli install verify <ENTRY_ID> [--checks FILE]'`)
  }
  if (['catalog', 'forge', 'run-tool', 'run-api'].includes(command)) {
    throw Error(`'${command}' is a maintainer command; run 'sagemed-cli-dev ${command} ...'`)
  }
  throw Error(`unknown command '${command}'. Run 'sagemed-cli --help' for the 7 public commands.`)
}

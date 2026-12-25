// LOCKED: false
import assert from 'node:assert/strict'
import {createDirectoryAgentTools, parseDirectoryAgentAction} from '../directory/directory-agent-tools.js'
import {parseDirectoryJson, parseDirectoryTaskSpec, readDirectoryJson} from '../directory/directory-task-spec.js'
import {neighborsHelp, neighborsFullHelp, inspectHelp} from './cli-routing.js'
import type {DirectoryActionPage, DirectoryPageOptions} from '../directory/directory-action-page.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'

/** 数据：只读分页函数与结果上限；算法：核对快照并重组完整记录，到达数量上限即停止，不向普通调用暴露游标或分片。 */
export async function collectNeighborResults(read: (options: DirectoryPageOptions) => Promise<DirectoryActionPage>, maximum = 50): Promise<DirectoryActionPage> {
  assert(Number.isSafeInteger(maximum) && maximum >= 1 && maximum <= 50, 'neighbors limit must be 1..50')
  const rows: unknown[] = []
  let first: DirectoryActionPage | undefined, cursor: DirectoryActionPage['next'] = null
  let fragment: {index: number; text: string; characters: number; total: number; digest: string} | undefined
  while (true) {
    const page = await read({limit:maximum-rows.length,maxBytes:32768,...cursor})
    first ??= page
    assert(page.snapshotId === first.snapshotId && page.total === first.total, 'neighbors snapshot changed during collection')
    assert(Number.isSafeInteger(first.total) && first.total >= 0, 'invalid advertised neighbor result count')
    const expected = Math.min(maximum, first.total)
    for (const item of page.items) {
      assert(rows.length < first.total, 'neighbors returned more than its advertised result count')
      assert(item.index === rows.length, 'neighbors record order changed')
      if (item.kind === 'record') {
        assert(!fragment, 'neighbors fragment is incomplete');rows.push(item.value)
      } else {
        assert(Number.isSafeInteger(item.totalCharacters) && Number.isSafeInteger(item.start) && Number.isSafeInteger(item.length) &&
          item.start >= 0 && item.length > 0 && item.start + item.length <= item.totalCharacters, 'invalid neighbor fragment range')
        fragment ??= {index:item.index,text:'',characters:0,total:item.totalCharacters,digest:item.itemSha256}
        assert(item.index === fragment.index && item.start === fragment.characters && item.totalCharacters === fragment.total && item.itemSha256 === fragment.digest && item.offsetUnit === 'unicode-code-point', 'neighbors fragment changed')
        assert(Array.from(item.content).length === item.length, 'neighbors fragment length mismatch')
        fragment.text += item.content;fragment.characters += item.length
        if (fragment.characters === fragment.total) {
          const value: unknown = JSON.parse(fragment.text);assert(snapshotDigest(value) === fragment.digest, 'neighbors fragment digest mismatch')
          rows.push(value);fragment=undefined
        }
      }
      if (rows.length === maximum) break
    }
    if (rows.length === expected || !page.next) {
      assert(!fragment, 'neighbors fragment is incomplete')
      assert(rows.length === expected, 'neighbors ended before the advertised result count')
      break
    }
    assert(page.items.length > 0 && page.next.offset === rows.length && page.next.itemOffset === (fragment?.characters ?? 0) &&
      page.next.snapshotId === first.snapshotId, 'neighbors continuation does not match the current result position')
    cursor = page.next
  }
  assert(first,'neighbors returned no page')
  return {...first,items:rows.map((value,index)=>({kind:'record' as const,index,value})),total:rows.length,next:null,
    context:{...first.context,resultLimit:maximum,availableRecords:first.total,resultsTruncated:rows.length<first.total}}
}

/** 数据：短命令参数；算法：严格解析为原生目录动作，复用原分页和来源验证。 */
export async function organizedDirectoryCommand(argv: string[]): Promise<void> {
  const [originalCommand, ...args] = argv, command = originalCommand === 'read' ? 'inspect' : originalCommand
  if (originalCommand === 'inspect' && args.length === 0) {process.stdout.write(inspectHelp); return}
  if (args.length === 1 && ['--help', '-h', '--help-all'].includes(args[0]!) || command === 'inspect' && args.length === 2 && args[0] === '--evidence' && ['--help', '-h', '--help-all'].includes(args[1]!)) {process.stdout.write(command === 'inspect' ? inspectHelp : args[0] === '--help-all' ? neighborsFullHelp : neighborsHelp); return}
  if (command === 'inspect' && args.includes('--evidence')) {
    const evidence = args.slice(1), ids = evidence.filter(value => value !== '--json')
    if (args[0] !== '--evidence' || ids.length < 1 || ids.length > 2 || ids.some(value => value.startsWith('--'))) throw Error('inspect --evidence requires one evidence ID or two Entry/capability IDs, and optional --json; do not mix material or section options')
    const {relationEvidenceCommand} = await import('../relations/relation-evidence-cli.js'); await relationEvidenceCommand(evidence); return
  }
  const options = new Map<string, string>(), positional: string[] = []
  const allowed = ['--id', '--query', '--task-spec', '--section', '--mode', '--depth', '--material', '--start', '--length', '--limit', '--max-bytes', '--next', '--material-manifest', '--material-root']
  for (let n = 0; n < args.length; n++) {
    const value = args[n]!
    if (value === '--json') continue
    if (!value.startsWith('--')) {positional.push(value); continue}
    if (!allowed.includes(value) || options.has(value)) throw Error('unknown or duplicate option: ' + value)
    const next = args[++n]; if (!next || next.startsWith('--')) throw Error(value + ' requires a value')
    options.set(value, next)
  }
  if (options.has('--id')) {
    if (positional.length > 0) throw Error('provide either positional Entry ID or --id, not both')
    positional.push(options.get('--id')!)
    options.delete('--id')
  }
  const {resolveNativeEntryId} = await import('../catalog/dsh-native-entries.js')
  if (positional.length === 1) positional[0] = resolveNativeEntryId(positional[0]!)
  if (originalCommand === 'read' && !options.has('--material')) throw Error('read requires --material; use inspect ID for Entry details')
  if (command === 'inspect') {
    if (options.has('--material') && options.has('--section')) throw Error('use --section or --material, not both')
    if (!options.has('--material') && (options.has('--start') || options.has('--length'))) throw Error('--start and --length require --material')
  }
  if (command === 'inspect' && options.get('--section') === 'edits') {
    if (positional.length > 1 || options.size !== 1) throw Error('inspect --section edits accepts at most one Entry ID and no action options')
    const {loadEntryEditPolicy, matchingEntryEdit} = await import('../entry/entry-edit-policy.js'), policy = await loadEntryEditPolicy()
    if (!positional.length) {process.stdout.write(JSON.stringify(policy) + '\n'); return}
    const {findEntry} = await import('../entry/entry-index.js'), {loadCliEntryIndex: loadEntryIndex} = await import('../catalog/cli-inventory.js'), entry = findEntry(await loadEntryIndex(), positional[0]!)
    if (!entry) throw Error('unknown Entry ID')
    const edit = matchingEntryEdit(policy, entry.id, entry.source.revision, entry.componentId, entry.source.repository) ?? null
    process.stdout.write(JSON.stringify({entryId: entry.id, searchExcluded: edit?.excluded ?? false, edit, history: policy.history.filter(row => row.id === entry.id)}) + '\n'); return
  }
  if (positional.length !== 1) throw Error(command + ' requires one quoted query or Entry ID')
  const id = positional[0]!
  const valid = new Set(['--query', '--task-spec', '--limit', '--max-bytes', '--next', ...(command === 'neighbors' ? ['--mode', '--depth'] : command === 'inspect' ? ['--section', '--material', '--start', '--length', '--material-manifest', '--material-root'] : [])])
  for (const key of options.keys()) if (!valid.has(key)) throw Error(command + ' does not accept ' + key)
  if (options.has('--query') && options.has('--task-spec')) throw Error('use --query or --task-spec, not both')
  const view = process.env.SAGEMED_DIRECTORY_VIEW === 'compact' ? 'compact' : undefined
  const collectResults = command === 'neighbors' && !view && !options.has('--next') && !options.has('--max-bytes')
  const maximum = Number(options.get('--limit') ?? 50)
  if (collectResults && (!/^\d+$/.test(options.get('--limit') ?? '50') || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 50)) throw Error('neighbors limit must be 1..50')
  if (command === 'neighbors' && options.get('--mode') === 'relations') {
    if (options.size !== 1) throw Error('neighbors --mode relations 只接受一个 Entry ID')
    const {capabilityCommand} = await import('../relations/capability-cli.js'); await capabilityCommand('relations', [id, '--json']); return
  }
  if (options.has('--depth') && ((options.get('--mode') ?? 'dependencies') !== 'dependencies' || !/^[1-3]$/.test(options.get('--depth')!))) throw Error('--depth is supported only for dependencies and must be 1..3')
  if (command === 'inspect' && options.get('--section') === 'configuration') {
    if (options.size !== 1) throw Error('inspect --section configuration accepts only an Entry ID and optional --json')
    const {dirname, resolve} = await import('node:path'), {fileURLToPath} = await import('node:url')
    const {findEntry} = await import('../entry/entry-index.js'), {loadOfficialCliEntryIndex} = await import('../catalog/cli-inventory.js'), {loadEntrySupport} = await import('../entry/entry-support.js')
    const {loadCatalog} = await import('../catalog/catalog.js'), {loadEntryQaPolicy} = await import('../entry/entry-qa-policy.js')
    const {applyUserInstallOverridesToEntry, defaultUserInstallOverridesPath, loadUserInstallOverrides, matchingUserInstallOverride, resolveSystemInstallRecord} = await import('../entry/user-install-overrides.js')
    const officialEntry = findEntry(await loadOfficialCliEntryIndex(), id)
    if (!officialEntry) throw Error('unknown Entry ID')
    const root = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..')
    const [catalog, qaPolicy, overrides] = await Promise.all([loadCatalog(), loadEntryQaPolicy(root).catch(() => undefined), loadUserInstallOverrides()])
    const systemLayer = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
    const userInstallOverride = matchingUserInstallOverride(overrides, officialEntry) ?? null
    const entry = applyUserInstallOverridesToEntry(officialEntry, overrides)
    const {nativePluginBinding} = await import('../catalog/dsh-native-entries.js'), native = nativePluginBinding(entry.install?.source ?? '')
    const {hostCompactionConfig} = await import('../metaharness/runtime.js')
    const {loadUserInventory, defaultUserInventoryRoot} = await import('../inventory/user-inventory.js'), {userPluginDirectory} = await import('../authoring/user-plugin-files.js')
    const {formalInventoryRoot,isFormalAdmission}=await import('../inventory/formal-inventory.js')
    const user = id.startsWith('dsh-plugin:user/added/') ? (await loadUserInventory()).entries.find(row => row.id === id) : undefined
    process.stdout.write(JSON.stringify({entryId: id, officialTrust: officialEntry.trust, effectiveTrust: entry.trust, systemLayer, requiredEnvRefs: entry.install?.requiredEnvRefs ?? [], userInstallOverride, userOverridesPath: defaultUserInstallOverridesPath(), harness: entry.harness ?? null, install: entry.install ?? null, support: loadEntrySupport(entry) ?? null, ...(user ? {sourceDirectory: userPluginDirectory(user, isFormalAdmission(user)?formalInventoryRoot(defaultUserInventoryRoot()):defaultUserInventoryRoot()), entryVersion: user.version} : {}), ...(native ? {nativeRuntime: {package: native.name, version: native.version, binding: 'reuse-base-profile-instance', documentedParameters: native.configurationKeys, configurationPath: 'mechanisms.' + native.role + '.entryConfig.' + id, ...(native.name === '@deepseek-ai/dsh-compaction-basic' ? {inheritedChildDefaults: hostCompactionConfig} : {})}} : {}), runtimeVerified: false}) + '\n'); return
  }
  const taskSpec = options.get('--task-spec')
  const task = parseDirectoryTaskSpec(taskSpec ? await readDirectoryJson(taskSpec) : options.get('--query') ?? id)
  const raw: Record<string, unknown> = command === 'search' ? {kind: 'search'} : command === 'neighbors' ? {kind: 'neighbors', entryId: id, mode: options.get('--mode') ?? 'dependencies'} : options.has('--material') ? {kind: 'read-material', entryId: id, materialId: options.get('--material')} : {kind: 'inspect-entry', entryId: id, section: options.get('--section') ?? 'overview'}
  if (command === 'neighbors' && raw.mode === 'dependencies') raw.depth = Number(options.get('--depth') ?? 1)
  for (const [key, field] of [['--limit', 'limit'], ['--max-bytes', 'maxBytes'], ['--start', 'start'], ['--length', 'length']]) if (options.has(key!)) {
    const text = options.get(key!)!; if (!/^\d+$/.test(text)) throw Error(key + ' must be an integer'); raw[field!] = Number(text)
  }
  if (options.has('--next')) {
    const next = await parseDirectoryJson(options.get('--next')!)
    if (!next || typeof next !== 'object' || Array.isArray(next) || Object.keys(next).some(key => !['offset', 'itemOffset', 'snapshotId'].includes(key))) throw Error('invalid continuation cursor')
    if (Object.keys(next).length !== 3) throw Error('incomplete continuation cursor')
    Object.assign(raw, next)
  }
  const action = parseDirectoryAgentAction(raw)
  const tools = await createDirectoryAgentTools({includeGenerated: true, ...(view ? {view} : {}), ...(options.has('--material-manifest') ? {materialManifest: options.get('--material-manifest')!} : {}), ...(options.has('--material-root') ? {materialRoot: options.get('--material-root')!} : {})})
  try {
    const result=collectResults ? await collectNeighborResults(page=>tools.act(task,{...action,...page}),maximum) : await tools.act(task,action)
    process.stdout.write(JSON.stringify(result) + '\n')
  }
  finally {await tools.close()}
}

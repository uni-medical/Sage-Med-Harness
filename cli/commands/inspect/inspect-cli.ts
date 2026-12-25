// LOCKED: false
import {createDirectoryAgentTools, parseDirectoryAgentAction} from '../../core/graph/directory-agent-tools.js'
import {parseDirectoryJson, parseDirectoryTaskSpec, readDirectoryJson} from '../../core/graph/directory-task-spec.js'
import {inspectHelp} from '../../bin/cli-routing.js'

/** 数据：inspect 命令参数；算法：解析 section / material / evidence / api 参数并读取只读目录详情。 */
export async function inspectCommand(args: string[]): Promise<void> {
  if (args.length === 0) {process.stdout.write(inspectHelp); return}
  if (args.length === 1 && ['--help', '-h', '--help-all'].includes(args[0]!) || args.length === 2 && args[0] === '--evidence' && ['--help', '-h', '--help-all'].includes(args[1]!)) {
    process.stdout.write(inspectHelp); return
  }
  if (args.includes('--api')) {
    const rest = args.filter(value => value !== '--api')
    const {apiCommand} = await import('./api-config-cli.js')
    await apiCommand(['status', ...rest])
    return
  }
  if (args.includes('--evidence')) {
    const evidence = args.slice(1), ids = evidence.filter(value => value !== '--json')
    if (args[0] !== '--evidence' || ids.length < 1 || ids.length > 2 || ids.some(value => value.startsWith('--'))) {
      throw Error('inspect --evidence requires one evidence ID or two Entry/capability IDs, and optional --json; do not mix material or section options')
    }
    const {relationEvidenceCommand} = await import('../../core/graph/relation-evidence-cli.js')
    await relationEvidenceCommand(evidence)
    return
  }
  const options = new Map<string, string>(), positional: string[] = []
  const allowed = ['--id', '--query', '--task-spec', '--section', '--material', '--start', '--length', '--limit', '--max-bytes', '--next', '--material-manifest', '--material-root']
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
  const {resolveNativeEntryId} = await import('../../core/catalog/dsh-native-entries.js')
  if (positional.length === 1) positional[0] = resolveNativeEntryId(positional[0]!)
  if (options.has('--material') && options.has('--section')) throw Error('use --section or --material, not both')
  if (!options.has('--material') && (options.has('--start') || options.has('--length'))) throw Error('--start and --length require --material')
  if (options.get('--section') === 'edits') {
    if (positional.length > 1 || options.size !== 1) throw Error('inspect --section edits accepts at most one Entry ID and no action options')
    const {loadEntryEditPolicy, matchingEntryEdit} = await import('../../core/catalog/entry-edit-policy.js'), policy = await loadEntryEditPolicy()
    if (!positional.length) {process.stdout.write(JSON.stringify(policy) + '\n'); return}
    const {findEntry} = await import('../../core/catalog/entry-index.js'), {loadCliEntryIndex: loadEntryIndex} = await import('../../core/catalog/cli-inventory.js'), entry = findEntry(await loadEntryIndex(), positional[0]!)
    if (!entry) throw Error('unknown Entry ID')
    const edit = matchingEntryEdit(policy, entry.id, entry.source.revision, entry.componentId, entry.source.repository) ?? null
    process.stdout.write(JSON.stringify({entryId: entry.id, searchExcluded: edit?.excluded ?? false, edit, history: policy.history.filter(row => row.id === entry.id)}) + '\n'); return
  }
  if (positional.length !== 1) throw Error('inspect requires one quoted query or Entry ID')
  const id = positional[0]!
  if (options.has('--query') && options.has('--task-spec')) throw Error('use --query or --task-spec, not both')
  const view = process.env.SAGEMED_DIRECTORY_VIEW === 'compact' ? 'compact' : undefined
  if (options.get('--section') === 'configuration') {
    if (options.size !== 1) throw Error('inspect --section configuration accepts only an Entry ID and optional --json')
    const {findEntry} = await import('../../core/catalog/entry-index.js'), {loadOfficialCliEntryIndex} = await import('../../core/catalog/cli-inventory.js'), {loadEntrySupport} = await import('../../core/catalog/entry-support.js')
    const {loadCatalog} = await import('../../core/catalog/catalog.js'), {loadEntryQaPolicy} = await import('../../core/catalog/entry-qa-policy.js'), {PACKAGE_ROOT} = await import('../../core/shared/paths.js')
    const {applyUserInstallOverridesToEntry, defaultUserInstallOverridesPath, loadUserInstallOverrides, matchingUserInstallOverride, resolveSystemInstallRecord} = await import('../../core/catalog/user-install-overrides.js')
    const officialEntry = findEntry(await loadOfficialCliEntryIndex(), id)
    if (!officialEntry) throw Error('unknown Entry ID')
    const [catalog, qaPolicy, overrides] = await Promise.all([loadCatalog(), loadEntryQaPolicy(PACKAGE_ROOT).catch(() => undefined), loadUserInstallOverrides()])
    const systemLayer = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
    const userInstallOverride = matchingUserInstallOverride(overrides, officialEntry) ?? null
    const entry = applyUserInstallOverridesToEntry(officialEntry, overrides)
    const {nativePluginBinding} = await import('../../core/catalog/dsh-native-entries.js'), native = nativePluginBinding(entry.install?.source ?? '')
    const {hostCompactionConfig} = await import('../metaharness/runtime.js')
    const {loadUserInventory, defaultUserInventoryRoot} = await import('../../core/catalog/user-inventory.js'), {userPluginDirectory} = await import('../create/user-plugin-files.js')
    const {formalInventoryRoot, isFormalAdmission} = await import('../../core/catalog/formal-inventory.js')
    const user = id.startsWith('dsh-plugin:user/added/') ? (await loadUserInventory()).entries.find(row => row.id === id) : undefined
    process.stdout.write(JSON.stringify({entryId: id, officialTrust: officialEntry.trust, effectiveTrust: entry.trust, systemLayer, requiredEnvRefs: entry.install?.requiredEnvRefs ?? [], userInstallOverride, userOverridesPath: defaultUserInstallOverridesPath(), harness: entry.harness ?? null, install: entry.install ?? null, support: loadEntrySupport(entry) ?? null, ...(user ? {sourceDirectory: userPluginDirectory(user, isFormalAdmission(user) ? formalInventoryRoot(defaultUserInventoryRoot()) : defaultUserInventoryRoot()), entryVersion: user.version} : {}), ...(native ? {nativeRuntime: {package: native.name, version: native.version, binding: 'reuse-base-profile-instance', documentedParameters: native.configurationKeys, configurationPath: 'mechanisms.' + native.role + '.entryConfig.' + id, ...(native.name === '@deepseek-ai/dsh-compaction-basic' ? {inheritedChildDefaults: hostCompactionConfig} : {})}} : {}), runtimeVerified: false}) + '\n'); return
  }
  const taskSpec = options.get('--task-spec')
  const task = parseDirectoryTaskSpec(taskSpec ? await readDirectoryJson(taskSpec) : options.get('--query') ?? id)
  const raw: Record<string, unknown> = options.has('--material')
    ? {kind: 'read-material', entryId: id, materialId: options.get('--material')}
    : {kind: 'inspect-entry', entryId: id, section: options.get('--section') ?? 'overview'}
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
  const tools = await createDirectoryAgentTools({includeGenerated: true, includeRuntimeControls: true, ...(view ? {view} : {}), ...(options.has('--material-manifest') ? {materialManifest: options.get('--material-manifest')!} : {}), ...(options.has('--material-root') ? {materialRoot: options.get('--material-root')!} : {})})
  try {
    const result = await tools.act(task, action)
    process.stdout.write(JSON.stringify(result) + '\n')
  }
  finally {await tools.close()}
}

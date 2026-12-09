// LOCKED: false
import {missingPublishedImplementations, nativePluginEntries, nativeSourcePath, withNativePluginRegistry} from './dsh-native-entries.js'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {lstat} from 'node:fs/promises'
import {dirname, resolve} from 'node:path'
import {statDataFile} from '../shared/data-file.js'
import {defaultEntryIndexPath, loadEntryIndex, type EntryIndex} from './entry-index.js'
import {defaultCapabilityRegistryPath, loadCapabilityRegistry, parseCapabilityRegistry, type CapabilityRegistry} from '../graph/capability-registry.js'
import {INTAKE_DECISIONS, assertNoIntakePublication, publishedIntakeIds} from './entry-intake-state.js'
import {assertIntakePath, readIntakeFile} from '../shared/fs-lock.js'
import {defaultUserInventoryRoot, loadUserInventory, userInventoryPath, withUserInventory, type UserInventory, type UserInventoryReadOptions} from './user-inventory.js'
import {applyUserInstallOverridesToIndex, defaultUserInstallOverridesPath, loadUserInstallOverrides} from './user-install-overrides.js'
import {snapshotDigest, freezeDigestSnapshot} from '../shared/snapshot-digest.js'
import {PACKAGE_ROOT, REPO_PATHS} from '../shared/paths.js'

/** Embedded callers require this marker before relying on explicit Formal scope. */
export const inventoryScopeVersion = 1

/** 数据：原生能力档案和当前产品；算法：只接受来源/具体实现/能力完全一致的当前版本，信任与安装资格另读当前产品。 */
export async function loadCliNativeRegistry(path = defaultCapabilityRegistryPath()): Promise<CapabilityRegistry> {
  if (resolve(path) !== defaultCapabilityRegistryPath()) return loadCapabilityRegistry(path)
  return (await loadValidatedNativeRegistry(path)).native
}
async function loadValidatedNativeRegistry(path: string, productIndex?: EntryIndex) {
  const root = resolve(dirname(path), '../..')
  await (await import('../../dev-commands/catalog/catalog-maintenance.js')).assertNoCliCatalogPublication(root)
  await assertNoIntakePublication(root)
  const bytes = (await readIntakeFile(path))!, native = parseCapabilityRegistry(JSON.parse(bytes.toString('utf8')))
  const semantics = (await readIntakeFile(resolve(root, REPO_PATHS.semanticsEntriesJsonl)))!
  assert(createHash('sha256').update(semantics).digest('hex') === native.semanticsSha256, 'CLI semantic data changed; rebuild the capability registry')
  const index = productIndex ?? await loadEntryIndex(resolve(root, REPO_PATHS.entryIndex)), products = new Map(index.entries.map(entry => [entry.id, entry]))
  const intakeIds = publishedIntakeIds(index, await readIntakeFile(resolve(root, INTAKE_DECISIONS), true))
  const intake = missingPublishedImplementations(native, index.entries, intakeIds)
  const claims = new Map<string, CapabilityRegistry['capabilities']>()
  for (const capability of native.capabilities) {const list = claims.get(capability.implementationId) ?? []; list.push(capability); claims.set(capability.implementationId, list)}
  assert(products.size === native.implementations.length + intake.length, 'CLI inventory scope changed; rebuild the capability registry')
  for (const entry of native.implementations) {
    const product = products.get(entry.id)
    assert(product && entry.type === product.type && entry.componentId === product.componentId && entry.source.repository.toLowerCase() === product.source.repository.toLowerCase() && entry.source.revision === product.source.revision && entry.selection === (product.selection ?? null), 'CLI native source identity changed: ' + entry.id)
    for (const capability of claims.get(entry.id) ?? []) {
      const repository = product.source.repository.toLowerCase().replace(/\.git\/?$/, '').replace(/\/$/, '')
      assert(capability.id === 'cap:' + snapshotDigest([product.id, product.type, repository, product.source.revision, product.componentId, product.selection ?? null, product.sourceName ?? product.name, capability.task]).slice(0, 40), 'CLI native Tool/capability identity changed: ' + entry.id)
    }
  }
  // Preserve the archived registry bytes/digest for all historical relation and interface proofs.
  return {native, intake}
}
/** 数据：标准目录与用户独立集合；算法：只在读取时联合，两份源文件和原生关系均不写回。 */
export async function loadCliCapabilityRegistry(path = defaultCapabilityRegistryPath(), userRoot = defaultUserInventoryRoot(), options: UserInventoryReadOptions = {}): Promise<CapabilityRegistry> {
  if (resolve(path) !== defaultCapabilityRegistryPath()) return loadCapabilityRegistry(path)
  const {native, intake} = await loadValidatedNativeRegistry(path)
  return withUserInventory(withNativePluginRegistry(native, undefined, intake), await loadUserInventory(userRoot, options), userInventoryPath(userRoot))
}
/** 数据：标准 Entry 索引与用户新增集合（不含用户 install-overrides 信任覆写）；算法：用于对照官方信任基线。 */
export async function loadOfficialCliEntryIndex(path = defaultEntryIndexPath(), userRoot = defaultUserInventoryRoot(), options: UserInventoryReadOptions = {}): Promise<EntryIndex> {
  const native = await loadEntryIndex(path), added = await loadUserInventory(userRoot, options)
  const runtime = resolve(path) === defaultEntryIndexPath() ? nativePluginEntries() : []
  return mergeCliEntries(native, added, runtime)
}
/** 数据：标准 Entry 索引和用户集合；算法：联合详情/安装/规划查找范围，叠加用户本地 install-overrides.json。此视图不能交给目录发布写入器。 */
export async function loadCliEntryIndex(path = defaultEntryIndexPath(), userRoot = defaultUserInventoryRoot(), options: UserInventoryReadOptions = {}): Promise<EntryIndex> {
  const official = await loadOfficialCliEntryIndex(path, userRoot, options)
  const overrides = await loadUserInstallOverrides(defaultUserInstallOverridesPath(userRoot))
  return applyUserInstallOverridesToIndex(official, overrides)
}
function mergeCliEntries(native: EntryIndex, added: Pick<UserInventory, 'entries'>, runtime: EntryIndex['entries'] = []): EntryIndex {
  const additions = [...runtime, ...added.entries.map(row => row.entry)]
  if (!additions.length) return native
  const ids = new Set(native.entries.map(entry => entry.id))
  assert(additions.every(row => !ids.has(row.id)) && new Set(additions.map(row => row.id)).size === additions.length, 'user Entry ID collides with the native inventory')
  const entries = [...native.entries, ...additions].sort((a, b) => a.id.localeCompare(b.id)), counts = structuredClone(native.counts)
  for (const entry of additions) {counts.entries++; counts.byType[entry.type].entries++; if (entry.trust === 'formal') {counts.formalEntries++; counts.byType[entry.type].formal++} else {counts.candidateEntries++; counts.byType[entry.type].candidate++}}
  const mcp = entries.filter(entry => entry.type === 'mcp'), specialized = mcp.filter(entry => entry.mcpInventory?.mode === 'specialized')
  counts.mcp.toolEntries = mcp.length; counts.mcp.providersWithEntries = new Set(mcp.map(entry => entry.componentId)).size
  counts.mcp.formalToolEntries = mcp.filter(entry => entry.trust === 'formal').length; counts.mcp.formalProviders = new Set(mcp.filter(entry => entry.trust === 'formal').map(entry => entry.componentId)).size
  counts.mcp.providers = counts.mcp.providersWithEntries + counts.mcp.staticEmptyProviders + counts.mcp.unknownProviders
  counts.mcp.specializedToolEntries = specialized.length; counts.mcp.specializedProviders = new Set(specialized.map(entry => entry.componentId)).size
  counts.mcp.genericToolEntries = mcp.length - specialized.length; counts.mcp.genericProviders = counts.mcp.providers - counts.mcp.specializedProviders
  return {...native, entries, counts}
}

/** Long-lived readers cache only validated native catalog/runtime projections.
 * User candidate/Formal stores and their evidence are revalidated every call. */
export function createCliInventoryReader(root = PACKAGE_ROOT) {
  root = resolve(root)
  const registryPath = resolve(root, REPO_PATHS.graphCapabilitiesIndex), entryPath = resolve(root, REPO_PATHS.entryIndex)
  const files = [registryPath, resolve(root, REPO_PATHS.semanticsEntriesJsonl), entryPath, resolve(root, REPO_PATHS.devOverrides), resolve(root, REPO_PATHS.entryAliases), nativeSourcePath(root)]
  type EntriesSnapshot = {fingerprint: string; entries: EntryIndex; runtime: EntryIndex['entries']; view: EntryIndex}
  type Snapshot = {fingerprint: string; registry: CapabilityRegistry}
  let cached: Snapshot | undefined, pending: Promise<Snapshot> | undefined
  let cachedEntries: EntriesSnapshot | undefined, pendingEntries: Promise<EntriesSnapshot> | undefined
  async function fingerprint(entryOnly = false) {
    await (await import('../../dev-commands/catalog/catalog-maintenance.js')).assertNoCliCatalogPublication(root)
    await assertNoIntakePublication(root)
    const identities = await Promise.all(files.map(async (path, i) => {
      if (entryOnly && i < 2) return 'independent-entry-reader'
      await assertIntakePath(path)
      try {
        const stat = (await statDataFile(path)).info
        assert(stat.isFile(), 'CLI inventory requires a regular file: ' + path)
        const maximum = i === 2 ? 64 : i === 3 ? 8 : i === 4 ? 4 : i === 5 ? 1 : 512
        assert(stat.size <= maximum * 1024 * 1024, 'CLI inventory file exceeds its size bound: ' + path)
        return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].map(String).join(':')
      } catch (error) {
        if (i >= 3 && (error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
        throw error
      }
    }))
    return identities.join('|')
  }
  function entriesSnapshot(): Promise<EntriesSnapshot> {
    return pendingEntries ??= (async () => {
      try {
        const before = await fingerprint(true)
        if (cachedEntries?.fingerprint === before) return cachedEntries
        cachedEntries = undefined
        const entries = await loadEntryIndex(entryPath), runtime = nativePluginEntries(root)
        const view = mergeCliEntries(entries, {entries: []}, runtime)
        assert(await fingerprint(true) === before, 'CLI Entry inventory changed while loading; retry against the current catalog')
        cachedEntries = {fingerprint: before, entries: freezeDigestSnapshot(entries), runtime: freezeDigestSnapshot(runtime), view: freezeDigestSnapshot(view)}
        return cachedEntries
      } catch (error) {cachedEntries = undefined; throw error}
    })().finally(() => {pendingEntries = undefined})
  }
  function snapshot(): Promise<Snapshot> {
    return pending ??= (async () => {
      try {
        const before = await fingerprint()
        if (cached?.fingerprint === before) return cached
        cached = undefined
        const {entries, runtime} = await entriesSnapshot()
        const {native, intake} = await loadValidatedNativeRegistry(registryPath, entries)
        const registry = withNativePluginRegistry(native, runtime, intake)
        assert(await fingerprint() === before, 'CLI inventory changed while loading; retry against the current catalog')
        cached = {fingerprint: before, registry: freezeDigestSnapshot(registry)}
        return cached
      } catch (error) {cached = undefined; throw error}
    })().finally(() => {pending = undefined})
  }
  return {
    async loadCliCapabilityRegistry(_path?: string, userRoot = defaultUserInventoryRoot(), options: UserInventoryReadOptions = {}) {
      assert(_path === undefined, 'cached CLI reader uses its configured catalog root')
      return withUserInventory((await snapshot()).registry, await loadUserInventory(userRoot, options), userInventoryPath(userRoot))
    },
    async loadCliEntryIndex(_path?: string, userRoot = defaultUserInventoryRoot(), options: UserInventoryReadOptions = {}) {
      assert(_path === undefined, 'cached CLI reader uses its configured catalog root')
      // Entry fallback has its own sources; broken derived capabilities do not disable it.
      const merged = mergeCliEntries((await entriesSnapshot()).view, await loadUserInventory(userRoot, options))
      const overrides = await loadUserInstallOverrides(defaultUserInstallOverridesPath(userRoot))
      return applyUserInstallOverridesToIndex(merged, overrides)
    },
  }
}

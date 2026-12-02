// LOCKED: false
import {loadCliEntryIndex as loadEntryIndex, loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {type CapabilityRegistry} from '../relations/capability-registry.js'
import {planProfile, type ProfileCandidate, type ProfileComponent, type ScientificTask} from '../workflow/profile-planner.js'
import {readTaskContract, taskFromContract} from './task-contract.js'
import {createDirectoryQueryServices} from '../directory/directory-query-services.js'
import {parseDirectoryTaskSpec} from '../directory/directory-task-spec.js'
import {entryInstallRequest} from '../entry/entry-index.js'
import {installComponent, type InstallOptions, type InstallOutcome} from '../install/index.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {my_logger} from '../shared/my-logger.js'
import {applyRegistryEdits} from '../entry/entry-edit-policy.js'
import {record} from '../directory/directory-task-spec.js'
import {assertIntakePath} from '../entry/entry-intake-state.js'
import {buildCapabilityRetrievalIndex, retrieveCapabilities} from '../search/capability-retrieval.js'
import {loadSearchSnapshot} from '../search/search-cli.js'
import {assertSearchId, assertSearchRecordCurrent, loadSearchRecord} from '../search/search-record.js'
import {dailyHarnessCommand, metaHarnessHelp, usesDailyHarness} from './meta-harness-plan.js'

export interface MetaHarness {
  _locked: false; schemaVersion: 1; kind: 'dsh-med-meta-harness'
  registryDigest: string; contractSha256: string | null
  entryEditDigest: string | null
  status: 'planned' | 'blocked' | 'installed'; profile: ProfileCandidate
  entryIds: string[]; composition: unknown; relations: unknown[]; gaps: string[]
  environment: {home: string; profile: string} | null
  installations: Array<{entryId: string; outcome: InstallOutcome}>
  dependencyDecisions?: Record<string, boolean>
  searchOrigin?: {queryId: string; recordDigest: string; dataSnapshotId: string; selectedEntryIds: string[]}
}

/** 数据：能力候选与最少组件要求；算法：贪心覆盖必需能力，再删除冗余 Entry，保留独立来源约束。 */
export function minimizeProfile(plan: ProfileCandidate, userEntryIds: ReadonlySet<string> = new Set()): ProfileCandidate {
  const required = plan.candidates.filter(g => g.capability.required), selected = new Set<string>()
  const all = new Map<string, ProfileComponent>()
  for (const group of required) for (const item of group.matches) if (item.installability !== 'unsupported' && item.trust !== 'candidate' || userEntryIds.has(item.entryId)) all.set(item.entryId, item)
  const count = (group: typeof required[number], ids: Set<string>): number => {
    const matches = group.matches.filter(m => ids.has(m.entryId))
    return group.capability.independentCrossCheck ? new Set(matches.map(m => m.provider)).size : matches.length
  }
  const need = (group: typeof required[number]) => Math.max(group.capability.minComponents, group.capability.independentCrossCheck ? 2 : 1)
  while (true) {
    const missing = required.filter(g => count(g, selected) < need(g))
    let best: string | undefined, gain = 0
    for (const id of all.keys()) {
      if (selected.has(id)) continue
      const withId = new Set([...selected, id]), score = missing.filter(g => count(g, withId) > count(g, selected)).length
      if (score > gain) {gain = score; best = id}
    }
    if (!best) break
    selected.add(best)
  }
  for (const id of [...selected].reverse()) {
    const without = new Set([...selected].filter(v => v !== id))
    if (required.every(g => count(g, without) >= Math.min(need(g), count(g, selected)))) selected.delete(id)
  }
  const next = structuredClone(plan)
  next.components = [...selected].map(id => all.get(id)!)
  next.candidates = next.candidates.map(g => ({...g, matches: g.matches.filter(m => selected.has(m.entryId))}))
  next.unresolved = required.filter(g => count(g, selected) < need(g)).map(g => g.capability.id)
  next.coverage = {...next.coverage, covered: required.length - next.unresolved.length, fraction: required.length ? (required.length - next.unresolved.length) / required.length : 0, unresolved: next.unresolved}
  return next
}

/** 数据：已保存选集和当前索引；算法：逐项核对任务、源版本、修改策略及候选封闭性，拒绝漂移和扩大执行范围。 */
export function validateMetaHarness(raw: unknown, registry: CapabilityRegistry, contractSha256?: string): MetaHarness {
  assert(raw && typeof raw === 'object', 'invalid Harness')
  const h = raw as MetaHarness
  assert(h._locked === false && h.schemaVersion === 1 && h.kind === 'dsh-med-meta-harness' && ['planned', 'blocked', 'installed'].includes(h.status), 'invalid Harness header')
  assert(h.registryDigest === snapshotDigest(registry), 'Harness catalog or Entry policy changed; plan again')
  assert(h.entryEditDigest === (applyRegistryEdits(registry).entryEditDigest ?? null), 'Harness Entry edit policy changed; plan again')
  assert(h.profile?.kind === 'dsh-profile-candidate' && Array.isArray(h.entryIds) && h.entryIds.length && new Set(h.entryIds).size === h.entryIds.length && Array.isArray(h.gaps) && Array.isArray(h.profile.candidates) && Array.isArray(h.profile.components), 'invalid Harness selection')
  assert(JSON.stringify([...h.entryIds].sort()) === JSON.stringify(h.profile.components.map(e => e.entryId).sort()), 'Harness selection differs from plan')
  if (contractSha256 !== undefined) assert(h.contractSha256 === contractSha256, 'Harness task contract changed')
  if (h.searchOrigin !== undefined) {
    assert(record(h.searchOrigin), 'invalid Harness search origin')
    assertSearchId(h.searchOrigin.queryId)
    assert(/^[a-f0-9]{64}$/.test(h.searchOrigin.recordDigest) && /^[a-f0-9]{64}$/.test(h.searchOrigin.dataSnapshotId) && Array.isArray(h.searchOrigin.selectedEntryIds) && h.searchOrigin.selectedEntryIds.length <= 20 && new Set(h.searchOrigin.selectedEntryIds).size === h.searchOrigin.selectedEntryIds.length, 'invalid Harness search origin')
    assert(h.status === 'blocked' || h.searchOrigin.selectedEntryIds.every(id => h.entryIds.includes(id)), 'Harness dropped an explicitly selected search Entry')
    assert(h.searchOrigin.queryId === 'q-' + h.searchOrigin.recordDigest.slice(0, 20) && h.searchOrigin.selectedEntryIds.every(id => typeof id === 'string' && id.length <= 1200), 'invalid Harness search identity')
  }
  for (const item of h.profile.components) {
    const entry = registry.implementations.find(e => e.id === item.entryId)
    assert(entry && entry.type === item.type && entry.source.revision === item.sourceRevision && !applyRegistryEdits(registry).searchExcludedEntryIds?.includes(entry.id), 'Harness Entry is stale or excluded')
  }
  for (const group of h.profile.candidates) for (const match of group.matches) assert(h.entryIds.includes(match.entryId), 'Harness candidate escapes selection')
  for (const requirement of h.profile.task.capabilityRequirements ?? []) {
    const group = h.profile.candidates.find(g => g.capability.id === requirement.id)
    assert(group && group.capability.required === requirement.required && snapshotDigest(group.capability.evidenceFields) === snapshotDigest(requirement.evidenceFields) && snapshotDigest(group.capability.acceptableSources) === snapshotDigest(requirement.acceptableSources) && snapshotDigest(group.capability.fieldConstraints ?? null) === snapshotDigest(requirement.fieldConstraints ?? null), 'Harness task requirement changed or missing')
    if (!requirement.required || h.status === 'blocked') continue
    const count = requirement.independentCrossCheck ? new Set(group.matches.map(m => m.provider)).size : new Set(group.matches.map(m => m.entryId)).size
    assert(count >= Math.max(requirement.minComponents ?? 1, requirement.independentCrossCheck ? 2 : 1), 'Harness does not cover required components')
  }
  return h
}

/** 数据：计划与显式环境；算法：先预演全部安装，再复用原安装器逐项搭建，失败保留之前的真实收据。 */
export async function buildMetaHarness(harness: MetaHarness, environment: {home: string; profile: string}, install: typeof installComponent = installComponent): Promise<MetaHarness> {
  const registry = await loadCapabilityRegistry(), h = structuredClone(validateMetaHarness(harness, registry))
  if (h.searchOrigin) {
    const saved = await loadSearchRecord(h.searchOrigin.queryId), snapshot = await loadSearchSnapshot()
    assert(saved.digest === h.searchOrigin.recordDigest && saved.dataSnapshotId === h.searchOrigin.dataSnapshotId, 'Harness search record changed')
    assert(saved.query === h.profile.task.question, 'Harness task differs from the original search query')
    assertSearchRecordCurrent(saved, snapshot); await snapshot.assertCurrent()
    assert(h.searchOrigin.selectedEntryIds.every(id => saved.candidates.some(candidate => candidate.entryId === id)), 'Harness selected Entry is outside the search record')
  }
  assert(h.status !== 'blocked' && !h.gaps.length, 'Harness has unresolved requirements')
  assert(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(environment.profile), 'invalid Harness profile')
  const products = await loadEntryIndex(), selected = h.entryIds.map(id => {
    const entry = products.entries.find(e => e.id === id)
    assert(entry?.trust === 'formal', 'Harness installation requires current Formal Entry: ' + id)
    const request = entryInstallRequest(entry)
    const options: InstallOptions = {...request, entryTrust: entry.trust, dshHome: environment.home, profile: environment.profile, configureUserPath: false}
    return {entry, request, options}
  })
  for (const {request, options} of selected) assert((await install(request.source, {...options, dryRun: true})).status === 'planned', 'installation preflight failed')
  const {initializeDedicatedDshHome} = await import('../cli/dsh-med-main.js'), {dirname, resolve} = await import('node:path')
  environment = {home: resolve(environment.home), profile: environment.profile}
  await initializeDedicatedDshHome({dshHome: environment.home, dshProfile: environment.profile, artifactRoot: dirname(environment.home)})
  h.environment = environment; h.installations = []; h.status = 'blocked'
  const logger = new my_logger('metaharness')
  for (const {entry, request, options} of selected) {
    try {
      const outcome = await install(request.source, {...options, dryRun: false})
      h.installations.push({entryId: entry.id, outcome})
      if (outcome.status !== 'installed') {h.gaps.push(entry.id + ': installation requires configuration'); break}
      logger.info('installed', {entryId: entry.id, installationId: outcome.installationId})
    } catch (error) {h.gaps.push(entry.id + ': ' + (error instanceof Error ? error.message : String(error))); break}
  }
  if (!h.gaps.length && h.installations.length === h.entryIds.length) h.status = 'installed'
  return h
}

/** Route task shorthand to the configured Agent while preserving explicit planning and installation operations. */
export async function metaHarnessCommand(args: string[]): Promise<void> {
  const {newHarnessCommands, newHarnessHelp, singleManifestCommand, normalizeHarnessArgs} = await import('./cli.js')
  args = normalizeHarnessArgs(args)
  if (newHarnessCommands.includes(args[0]!)) return singleManifestCommand(args)
  if (!args.length || args.length === 1 && ['--help', '-h', '--help-all'].includes(args[0]!)) {process.stdout.write(newHarnessHelp + metaHarnessHelp); return}
  if (!args.length || args.length === 1 && ['--help', '-h', '--help-all'].includes(args[0]!) || args.length === 2 && ['plan', 'build'].includes(args[0]!) && ['--help', '-h', '--help-all'].includes(args[1]!)) {process.stdout.write(metaHarnessHelp); return}
  if (usesDailyHarness(args)) return dailyHarnessCommand(args)
  const [action, ...rest] = args
  if (action === 'compose') {const {capabilityCommand} = await import('../relations/capability-cli.js'); await capabilityCommand('compose', rest); return}
  if (!['plan', 'build'].includes(action!)) throw Error('metaharness requires plan or build')
  const options = new Map<string, string>(), questions: string[] = [], selectedEntryIds: string[] = []; let install = false
  for (let n = 0; n < rest.length; n++) {
    const key = rest[n]!
    if (key === '--json') continue
    if (key === '--install') {if (install) throw Error('duplicate --install'); install = true; continue}
    if (key === '--entry') {
      const id = rest[++n]; assert(id && !id.startsWith('--') && id.length <= 1200 && !/[\u0000-\u001f\u007f-\u009f]/.test(id) && !selectedEntryIds.includes(id) && selectedEntryIds.length < 20, '--entry requires up to 20 unique Entry IDs')
      selectedEntryIds.push(id); continue
    }
    if (!key.startsWith('--')) {questions.push(key); continue}
    if (!['--contract', '--task-spec', '--from', '--search-id', '--out', '--dsh-home', '--dsh-profile', '--limit', '--dependency-decisions'].includes(key) || options.has(key)) throw Error('invalid metaharness option: ' + key)
    const value = rest[++n]; if (!value || value.startsWith('--')) throw Error(key + ' requires a value'); options.set(key, value)
  }
  if (action === 'plan' && (install || options.has('--dsh-home') || options.has('--dsh-profile'))) throw Error('plan has no installation side effects')
  if (action === 'build' && (!install || !options.has('--dsh-home') || !options.has('--dsh-profile') || !options.has('--out'))) throw Error('build requires --install --dsh-home --dsh-profile --out')
  if (options.has('--search-id')) {
    assertSearchId(options.get('--search-id')!)
    assert(!questions.length && !options.has('--contract') && !options.has('--task-spec') && !options.has('--from'), '--search-id reuses the original query; do not mix task inputs or --from')
  }
  assert(!selectedEntryIds.length || options.has('--search-id'), '--entry requires --search-id')
  if (options.has('--out')) {
    const {access} = await import('node:fs/promises'), {resolve} = await import('node:path')
    await assertIntakePath(resolve(options.get('--out')!))
    try {await access(options.get('--out')!); throw Error('Harness output already exists')} catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error}
  }
  const searchRecord = options.has('--search-id') ? await loadSearchRecord(options.get('--search-id')!) : undefined
  const searchSnapshot = searchRecord ? await loadSearchSnapshot() : undefined
  if (searchRecord && searchSnapshot) {
    assertSearchRecordCurrent(searchRecord, searchSnapshot)
    assert(searchRecord.candidates.length, 'search record has no candidates; refine the query')
    assert(selectedEntryIds.every(id => searchRecord.candidates.some(candidate => candidate.entryId === id)), '--entry is outside the recorded search results')
  }
  const registry = await loadCapabilityRegistry()
  const initialPolicyDigest = applyRegistryEdits(registry).entryEditDigest ?? null
  let harness: MetaHarness
  if (options.has('--from')) {
    if (questions.length || options.has('--contract') || options.has('--task-spec') || options.has('--limit') || options.has('--dependency-decisions') || options.has('--search-id') || selectedEntryIds.length) throw Error('--from reuses a saved task; do not supply a new task, limit or decisions')
    harness = validateMetaHarness(JSON.parse(await readFile(options.get('--from')!, 'utf8')), registry)
  } else {
    if (Number(Boolean(questions.length)) + Number(options.has('--contract')) + Number(options.has('--task-spec')) + Number(Boolean(searchRecord)) !== 1) throw Error('provide one task question, --task-spec, --contract or --search-id')
    const contract = options.has('--contract') ? await readTaskContract(options.get('--contract')!) : undefined
    const directoryTask = options.has('--task-spec') ? parseDirectoryTaskSpec(JSON.parse(await readFile(options.get('--task-spec')!, 'utf8'))) : parseDirectoryTaskSpec(contract?.task.question ?? searchRecord?.query ?? questions.join(' '))
    const task: ScientificTask = contract ? taskFromContract(contract) : {question: directoryTask.question, capabilityRequirements: directoryTask.goals.map(g => ({id: g.id, required: g.required, evidenceFields: [], acceptableSources: [], ...(selectedEntryIds.length ? {candidateEntryIds: [...selectedEntryIds]} : {})}))}
    for (const id of selectedEntryIds) task.capabilityRequirements!.push({id: 'selected_entry_' + snapshotDigest(id).slice(0, 12), required: true, evidenceFields: [], acceptableSources: [], candidateEntryIds: [id]})
    const limit = Number(options.get('--limit') ?? 20)
    const products = await loadEntryIndex(), retrieval = buildCapabilityRetrievalIndex(registry), goalQueries = new Map(directoryTask.goals.map(g => [g.id.replaceAll('_', ' '), g.query]))
    const {entryIndexResult} = await import('../entry/entry-index.js'), {editedSearchResults, loadEntryEditPolicy} = await import('../entry/entry-edit-policy.js')
    const currentProducts = new Map(editedSearchResults(products.entries.map(entryIndexResult), await loadEntryEditPolicy()).map(e => [e.id, e]))
    const recorded = new Map(searchRecord?.candidates.map(candidate => [candidate.entryId, candidate]) ?? [])
    const profile = minimizeProfile(await planProfile(task, {limit, resolveEntry: async id => {
      const item = currentProducts.get(id), candidate = recorded.get(id)
      return item && (!searchRecord || candidate) ? {...item, score: candidate?.score ?? item.score} : undefined
    }, search: async (query, opts) => {
      const actual = contract ? query : goalQueries.get(query) ?? query
      if (searchRecord) return {query: searchRecord.query, types: ['mcp', 'cli', 'skill', 'dsh-plugin'], warnings: [], results: searchRecord.candidates.flatMap(candidate => {
        const item = currentProducts.get(candidate.entryId); return item ? [{...item, score: candidate.score}] : []
      })}
      const found = retrieveCapabilities(retrieval, actual, {limit: opts?.limit ?? 100, domains: directoryTask.domains, subdomains: directoryTask.subdomains, excludedEntryIds: directoryTask.excludedEntryIds})
      return {query: actual, types: ['mcp', 'cli', 'skill', 'dsh-plugin'], warnings: [], results: found.hits.flatMap(hit => {
        const item = currentProducts.get(hit.entryId)
        return item ? [{...item, score: hit.score}] : []
      })}
    }}), new Set(registry.userInventory?.entryIds ?? []))
    const decisions: unknown = options.has('--dependency-decisions') ? JSON.parse(await readFile(options.get('--dependency-decisions')!, 'utf8')) : {}
    assert(record(decisions) && Object.values(decisions).every(value => typeof value === 'boolean'), 'dependency decisions must map observed relation IDs to booleans')
    const services = await createDirectoryQueryServices({registry})
    const gaps = [...profile.unresolved], relations: unknown[] = []
    for (const component of profile.components) if (registry.userInventory?.entryIds.includes(component.entryId)) {
      gaps.push('user Entry is Candidate; Harness execution requires a reviewed installation binding: ' + component.entryId)
      if (component.installability === 'unsupported') gaps.push('user Entry has no installation route: ' + component.entryId)
    }
    for (const id of selectedEntryIds) if (!profile.components.some(component => component.entryId === id)) gaps.push('selected search Entry requires a current Formal installation route: ' + id)
    let composition: unknown = null
    try {
      const selected = new Set(profile.components.map(c => c.entryId)), observed = new Set<string>()
      for (let n = 0; n < profile.components.length; n++) {
        const component = profile.components[n]!
        const observation = await services.inspectRelations(component.entryId)
        relations.push(observation)
        if (!record(observation.context) || !record(observation.context.dependencyContext)) throw Error('invalid relation context')
        const graph = observation.context.dependencyContext
        for (const raw of Array.isArray(graph.edges) ? graph.edges : []) {
          if (!record(raw) || raw.from !== component.entryId || typeof raw.id !== 'string' || typeof raw.to !== 'string') continue
          observed.add(raw.id)
          if (selected.has(raw.to)) continue
          const mandatory = raw.origin === 'source-declaration' && raw.necessity === 'required' && !raw.condition
          if (mandatory && decisions[raw.id] === false) throw Error('cannot omit an unconditional required dependency: ' + raw.id)
          const include = mandatory || decisions[raw.id] === true
          if (!include) {
            if (decisions[raw.id] === undefined && (raw.relation === 'requires' || raw.necessity === 'required')) gaps.push('needs-dependency-decision: ' + raw.id)
            continue
          }
          const entry = products.entries.find(e => e.id === raw.to)
          if (!entry || applyRegistryEdits(registry).searchExcludedEntryIds?.includes(entry.id)) {gaps.push('dependency unavailable or excluded: ' + raw.to); continue}
          const match: ProfileComponent = {entryId: entry.id, type: entry.type, name: entry.name, provider: entry.provider, verification: entry.install?.verification ?? 'listed', installability: entry.install?.installability ?? 'unsupported', score: 0, sourceRevision: entry.source.revision, trust: entry.trust, ...(entry.install ? {installTarget: entry.install.source, installSource: entry.id} : {})}
          const capability = {id: 'dependency-' + snapshotDigest(entry.id).slice(0, 12), query: entry.id, reason: 'Selected through relation ' + raw.id, required: true, evidenceFields: [], acceptableSources: [], minComponents: 1, independentCrossCheck: false}
          profile.components.push(match); profile.capabilities.push(capability); profile.candidates.push({capability, matches: [match], warnings: []}); selected.add(entry.id)
          if (match.installability === 'unsupported') gaps.push('dependency has no installation route: ' + entry.id)
        }
      }
      for (const id of Object.keys(decisions)) if (!observed.has(id)) throw Error('dependency decision names an unobserved relation: ' + id)
      if (profile.components.length) composition = await services.compose(directoryTask, profile.components.map(c => c.entryId))
      await services.checkSnapshot()
    } catch (error) {gaps.push('relation/combination inspection: ' + (error instanceof Error ? error.message : String(error)))}
    finally {await services.close?.()}
    if (!profile.components.length) gaps.push('no selected Entry; provide explicit capabilities in a task contract')
    profile.coverage.required = profile.candidates.filter(g => g.capability.required).length
    profile.coverage.covered = profile.coverage.required - profile.unresolved.length
    profile.coverage.fraction = profile.coverage.required ? profile.coverage.covered / profile.coverage.required : 0
    assert(initialPolicyDigest === (applyRegistryEdits(registry).entryEditDigest ?? null) && snapshotDigest(await loadCapabilityRegistry()) === snapshotDigest(registry), 'catalog or Entry edit policy changed during Harness planning')
    if (searchRecord && searchSnapshot) {await searchSnapshot.assertCurrent(); assert((await loadSearchRecord(searchRecord.queryId)).digest === searchRecord.digest, 'search record changed during Harness planning')}
    harness = {_locked: false, schemaVersion: 1, kind: 'dsh-med-meta-harness', registryDigest: snapshotDigest(registry), entryEditDigest: initialPolicyDigest, contractSha256: contract ? createHash('sha256').update(await readFile(options.get('--contract')!)).digest('hex') : null, status: gaps.length ? 'blocked' : 'planned', profile, entryIds: profile.components.map(c => c.entryId), composition, relations, gaps, environment: null, installations: [], dependencyDecisions: decisions as Record<string, boolean>}
    if (searchRecord) harness.searchOrigin = {queryId: searchRecord.queryId, recordDigest: searchRecord.digest, dataSnapshotId: searchRecord.dataSnapshotId, selectedEntryIds: [...selectedEntryIds]}
  }
  if (action === 'build') harness = await buildMetaHarness(harness, {home: options.get('--dsh-home')!, profile: options.get('--dsh-profile')!})
  const content = JSON.stringify(harness, null, 2) + '\n'
  if (options.has('--out')) await writeFile(options.get('--out')!, content, {flag: 'wx'})
  process.stdout.write(content)
  if (harness.status === 'blocked') process.exitCode = 2
}

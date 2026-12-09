/** Read-only adapters over the configured DSH-Med native APIs and bundled atlas. */
import { join, resolve } from 'node:path'
import { lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import {cliSetupError} from './cli-readiness.js'
import {inventoryScope,assertInventoryPaths} from './inventory-scope.js'
import {cliDistFile} from './cli-dist.js'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u
export const taskError = (status, message) => Object.assign(new Error(message), { status })

export function validateTaskQuery(raw) {
  if (typeof raw !== 'string' || raw.length > 1200) throw taskError(400, 'q must contain 2..1200 characters')
  // Accept multiline tasks, but never silently strip other control characters.
  if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(raw)) throw taskError(400, 'q must not contain control characters other than line breaks')
  const query = raw.replace(/ *(?:\r\n|[\r\n]) */g, ' ').trim()
  if (query.length < 2 || CONTROL.test(query)) throw taskError(400, 'q must contain 2..1200 characters without control characters')
  return query
}
export function validateTaskLimit(raw = '10') {
  if (!/^(?:[1-9]|[1-3][0-9]|40)$/.test(String(raw))) throw taskError(400, 'limit must be an integer from 1 to 40')
  return Number(raw)
}
export function validateTaskId(id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 1200 || CONTROL.test(id)) throw taskError(400, 'Invalid component id')
  return id
}

/** Each registerServer lifecycle owns one lazy module/registry/index promise.
 * importModule is a test seam; production always imports cfg.catalogDir/dist. */
export function createTaskRetrieval(cfg, catalog, { importModule, inventoryRoot } = {}) {
  const customImporter = typeof importModule === 'function'
  const loadModule = importModule ?? (url => import(url))
  const scopedInventory = inventoryRoot === undefined ? undefined : resolve(inventoryRoot)
  const scope = scopedInventory === undefined ? null : inventoryScope(scopedInventory)
  const formalOptions = scope ? {formalRoot:scope.formal} : {formalRoot:resolve(cfg.catalogDir||'.','runtime_controls')}
  let modulesPromise, queryPlannerPromise, indexPromise, currentIndex, snapshot
  const DEFAULT_WARMUP_QUERY = '检索神经肿瘤相关论文，读取摘要并追踪引用'
  const INDEX_FAST_TTL_MS = 15_000
  const statToken = filePath => {
    try { const s = lstatSync(filePath); return `${s.size}:${Math.trunc(s.mtimeMs)}` }
    catch { return 'missing' }
  }
  const indexStatSignature = () => {
    const root = resolve(cfg.catalogDir || '.')
    const userRoot = scopedInventory ?? resolve(process.env.DSH_MED_USER_INVENTORY || join(homedir(), '.dsh-med', 'user-inventory'))
    const paths = [
      join(root, 'graph', 'capabilities', 'index.json'),
      join(root, 'graph', 'capabilities', 'index.json.gz'),
      join(root, 'graph', 'capabilities', 'retrieval-quality.json'),
      join(root, 'graph', 'capabilities', 'retrieval-quality.json.gz'),
      join(root, 'domain_resources', 'entry-index.json'),
      join(root, 'domain_resources', 'entry-index.json.gz'),
      join(root, 'domain_resources', 'semantics', 'entries.jsonl'),
      join(root, 'domain_resources', 'semantics', 'entries.jsonl.gz'),
      formalOptions.formalRoot,
      join(formalOptions.formalRoot, 'index.json'),
      userRoot,
      join(userRoot, 'index.json'),
      join(userRoot, 'edits.json'),
    ]
    return paths.map(statToken).join('|')
  }
  const planCache = new Map(), retrieveCache = new Map()
  const rememberCache = (cache, key, value, max = 64) => {
    if (cache.has(key)) cache.delete(key)
    else if (cache.size >= max) cache.delete(cache.keys().next().value)
    cache.set(key, value)
    return value
  }
  const projectPlan = (question, plan) => ({ originalQuery: question, context: question, method: 'dsh-med-planProfile', modelUsed: false, planId: plan.id,
    steps: plan.capabilities.map(c => ({ id: c.id, label: c.reason || c.id, reason: c.reason, query: c.query, required: c.required })),
    unresolved: plan.capabilities.some(c => c.id === 'unresolved-task') })
  function modules() {
    return modulesPromise ??= (async () => {
      if (typeof cfg.catalogDir !== 'string' || !cfg.catalogDir.trim()) throw cliSetupError()
      const names = ['cli-inventory.js', 'capability-retrieval.js', 'search.js', 'profile-planner.js', 'entry-edit-policy.js', 'entry-index.js']
      const [registry, retrieval, search, planner, edits, entries] = await Promise.all(names.map(name => loadModule(pathToFileURL(cliDistFile(resolve(cfg.catalogDir), name)).href)))
      if(scope&&registry.inventoryScopeVersion!==1)throw Object.assign(cliSetupError(),{
        message:'DSH-Med CLI 需要升级：此版本未声明 inventoryScopeVersion=1，无法保证当前 Profile 的 Formal 库存隔离。请构建或使用同一生态发行包的 sagemed-cli 后重试。',
        operationPerformed:false,
      })
      // The native reader caches validated public files only. Older CLI builds
      // keep the same uncached loaders; user state is still checked each call.
      const inventory = registry.createCliInventoryReader?.(resolve(cfg.catalogDir)) ?? registry
      return { registry: inventory, retrieval, search, planner, edits, entries }
    })().catch(error=>{
      // An initial missing/unbuilt CLI must not poison Retry for this lifecycle.
      modulesPromise=undefined
      if(['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ENOENT','ENOTDIR'].includes(error?.code))throw cliSetupError(error)
      throw error
    })
  }
  function index() {
    if (!customImporter && currentIndex && Date.now() - currentIndex.checkedAt < INDEX_FAST_TTL_MS && currentIndex.statSig === indexStatSignature()) {
      return Promise.resolve(currentIndex)
    }
    return indexPromise ??= modules().then(async m => {
      if(scope)await assertInventoryPaths(scope)
      // Use the same identity checks and read-time user-inventory union as the
      // native CLI. Its archival registry stays untouched when product metadata
      // changes without changing the source/tool/capability identities.
      const statSig = customImporter ? null : indexStatSignature()
      const [registry, policy, entries] = await Promise.all([
        m.registry.loadCliCapabilityRegistry(undefined, scopedInventory,formalOptions),
        m.edits.loadEntryEditPolicy(scopedInventory === undefined ? undefined : join(scopedInventory, 'edits.json')),
        scopedInventory === undefined ? undefined : m.registry.loadCliEntryIndex(undefined, scopedInventory,formalOptions),
      ])
      // The same native prior is used by CLI and UI. Missing/invalid metadata
      // contributes no boost; its status/digest still invalidates this build.
      const quality = await m.retrieval.loadRetrievalQuality?.(registry)
      const digest = createHash('sha256').update(JSON.stringify([registry, policy, entries ?? null, quality?.diagnostics?.bindingDigest ?? null])).digest('hex')
      if (currentIndex?.digest === digest) {
        currentIndex.checkedAt = Date.now()
        currentIndex.statSig = statSig
        return currentIndex
      }
      const built = m.retrieval.buildCapabilityRetrievalIndex(registry, policy, quality)
      const documents = new Map((built.baselineDocuments ?? []).map(row => [row.id, row]))
      const rows = entries ? m.edits.editedSearchResults(entries.entries.map(row => {
        const result = m.entries.entryIndexResult(row), document = documents.get(row.id)
        return document ? { ...result, standardized: document.standardized } : result
      }), policy) : null
      currentIndex = { digest, built, rows, checkedAt: Date.now(), statSig }
      return currentIndex
    }).finally(() => {
      // Recheck native state on the next call; unchanged snapshots reuse their
      // immutable build, while concurrent callers share the in-flight check.
      indexPromise = undefined
    })
  }
  async function searchCurrent(query, options = {}, state) {
    const m = await modules()
    if (scopedInventory !== undefined) {
      const current = state ?? await index()
      return { query, types: ['skill', 'mcp', 'cli', 'dsh-plugin'], warnings: [],
        results: m.search.rankSearchResults(current.rows.filter(row => !options.types?.length || options.types.includes(row.type)), query, 'task-relevance').slice(0, options.limit ?? 20) }
    }
    return m.search.searchComponents(query, { ...options, remote: false, groupMcpProviders: false, configuredEnvRefs: [] })
  }
  async function scopedFallback(query, limit) {
    const m = await modules()
    await assertInventoryPaths(scope)
    const [entries, policy] = await Promise.all([
      m.registry.loadCliEntryIndex(undefined, scopedInventory,formalOptions),
      m.edits.loadEntryEditPolicy(join(scopedInventory, 'edits.json')),
    ])
    const rows = m.edits.editedSearchResults(entries.entries.map(m.entries.entryIndexResult), policy)
    return { results: m.search.rankSearchResults(rows, query, 'task-relevance').slice(0, limit), warnings: [] }
  }
  function relationSnapshot() {
    if (snapshot) return snapshot
    if (!catalog.atlas) throw taskError(503, 'atlas snapshot unavailable')
    const atlasEntries = new Map(catalog.atlas.nodes.filter(n => n.kind === 'entry').map(n => [n.id, n]))
    const nodes = catalog.entries.map(row => ({ ...atlasEntries.get(row.id), id: row.id, kind: 'entry',
      name: row.name, type: row.type, provider: row.provider, desc: row.desc, stars: row.stars,
      categories: row.categories, tags: row.tags, trust: row.trust, repo: row.repo, revision: row.revision }))
    const byId = new Map(nodes.map(n => [n.id, n]))
    const seen = new Set(), edges = [], adjacent = new Map()
    const relationTypes = new Set(['uses', 'requires', 'composes_with', 'alternative_to', 'contains'])
    for (const edge of catalog.atlas.edges) {
      if (!relationTypes.has(edge.type) || !byId.has(edge.from) || !byId.has(edge.to) || !atlasEntries.has(edge.from) || !atlasEntries.has(edge.to) || seen.has(edge.id)) continue
      seen.add(edge.id)
      edges.push(edge)
      for (const id of new Set([edge.from, edge.to])) {
        if (!adjacent.has(id)) adjacent.set(id, [])
        adjacent.get(id).push(edge)
      }
    }
    snapshot = { nodes, byId, edges, adjacent }
    return snapshot
  }
  const api = {
    async warmup() {
      await index()
      try {
        const plan = await api.queryPlan(DEFAULT_WARMUP_QUERY)
        const rewritten = (Array.isArray(plan?.steps) ? plan.steps : [])
          .filter(step => step?.id !== 'unresolved-task')
          .map(step => typeof step?.query === 'string' ? step.query.trim() : '')
          .filter(Boolean)
        const queries = [...new Set([DEFAULT_WARMUP_QUERY, ...rewritten])].slice(0, 5)
        for (const q of queries) await api.retrieve(q, 40)
      } catch { /* Warmup pre-population is best-effort only. */ }
      return { ok: true }
    },
    async queryPlan(raw) {
      const question = validateTaskQuery(raw)
      if (planCache.has(question)) return planCache.get(question)
      if (typeof cfg.catalogDir !== 'string' || !cfg.catalogDir.trim()) throw cliSetupError()
      const planner = await (queryPlannerPromise ??= loadModule(pathToFileURL(cliDistFile(resolve(cfg.catalogDir), 'profile-planner.js')).href).catch(error => {
        queryPlannerPromise = undefined
        if (['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ENOENT', 'ENOTDIR'].includes(error?.code)) throw cliSetupError(error)
        throw error
      }))
      // The UI consumes task-derived capability queries, not component selection
      // or coverage. Reuse native inference without building an unused index.
      const plan = await planner.planProfile({ question }, { mode: 'all', limit: 1, capabilityInference: 'task-only',
        search: async query => ({ query, types: ['skill', 'mcp', 'cli', 'dsh-plugin'], warnings: [], results: [] }) })
      return rememberCache(planCache, question, projectPlan(question, plan))
    },
    catalog() {
      const { nodes, edges } = relationSnapshot()
      return { nodes, edges, meta: catalog.atlas.meta, source: 'bundled-relation-snapshot', total: nodes.length, truncated: false }
    },
    neighbors(rawId) {
      const id = validateTaskId(rawId)
      const { byId, adjacent } = relationSnapshot()
      if (!byId.has(id)) throw taskError(404, 'Component not present in this relation snapshot')
      const groups = new Map()
      for (const e of adjacent.get(id) ?? []) {
        const other = e.from === id ? e.to : e.from
        if (other === id) continue
        if (!groups.has(other)) groups.set(other, { node: byId.get(other), relations: [] })
        // Preserve bundled provenance verbatim; absent verification stays absent.
        groups.get(other).relations.push({ ...e })
      }
      const neighbors = [...groups.values()].sort((a, b) => a.node.id.localeCompare(b.node.id))
      return { entryId: id, source: 'bundled-relation-snapshot', neighbors, total: neighbors.length, truncated: false }
    },
    attributes(rawId) {
      const id=validateTaskId(rawId),{byId}=relationSnapshot(),entry=byId.get(id)
      if(!entry)throw taskError(404,'Component not present in this relation snapshot')
      const normalize=value=>String(value??'').trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i,'').replace(/\.git\/?$/,'').replace(/\/$/,'').toLowerCase()
      const original=catalog.atlas.nodes.find(node=>node.kind==='entry'&&node.id===id)
      const bound=!!entry.revision&&original?.revision===entry.revision&&!!entry.repo&&normalize(original.repository)===normalize(entry.repo)
      const io=values=>(Array.isArray(values)?values:[]).filter(v=>Array.isArray(v)&&typeof v[0]==='string'&&v[0].trim()).map(([type,format])=>({type,format:typeof format==='string'?format:null}))
      const capabilities=bound?catalog.atlas.nodes.filter(node=>node.kind==='capability'&&node.implementationId===id).map(node=>({id:node.id,task:node.task,domain:node.domain,subdomain:node.subdomain,inputs:io(node.inputs),outputs:io(node.outputs),database:(node.database??[]).filter(v=>typeof v==='string'&&v.trim()),contractDigest:node.contractDigest})):[]
      return {entryId:id,source:'bundled-standardized-attributes',binding:bound?'exact-source-version':'unavailable',repository:entry.repo,revision:entry.revision??null,capabilities,evidenceKind:'standardized-claim',runtimeVerified:false}
    },
    async plan(raw) {
      const question = validateTaskQuery(raw)
      const { planner } = await modules()
      // All capability queries in one plan must describe the same validated
      // inventory. Recheck on the next request so edits take effect immediately.
      let planSnapshot
      const plan = await planner.planProfile({ question }, {
        mode: 'all', limit: 1, capabilityInference: 'task-only',
        search: async (query, options) => searchCurrent(query, options,
          scopedInventory === undefined ? undefined : await (planSnapshot ??= index())),
      })
      return projectPlan(question, plan)
    },
    async retrieve(raw, rawLimit = '10') {
      const query = validateTaskQuery(raw), limit = validateTaskLimit(rawLimit)
      const started = performance.now()
      const { search, retrieval } = await modules()
      let state, indexError
      try { state = await index() } catch (error) { indexError = error }
      const cacheKey = state ? `${state.digest}:${limit}:${query}` : null
      if (cacheKey && retrieveCache.has(cacheKey)) {
        const cached = retrieveCache.get(cacheKey)
        return { ...cached, timingMs: Number((performance.now() - started).toFixed(2)) }
      }
      const baseline = state ? await searchCurrent(query, { ranking: 'task-relevance', limit: Math.max(20, limit) }, state)
        : scopedInventory !== undefined ? await scopedFallback(query, Math.max(20, limit))
          : await search.searchComponents(query, { ranking: 'task-relevance', limit: Math.max(20, limit), remote: false, groupMcpProviders: false, configuredEnvRefs: [] })
      if (!Array.isArray(baseline.results)) throw taskError(503, '组件目录返回异常，请重试')
      if (!baseline.results.length && baseline.warnings?.length) throw taskError(503, '组件目录暂不可用，请重试')
      if (indexError) {
        const error = indexError
        // Keep native integrity checks. Only an unavailable derived index permits
        // the independent native search path; never label its scores as RRF.
        const stale = error?.message === 'capability registry is stale; rebuild it against current product data'
        const missing = error?.code === 'ENOENT' && /[\\/]data[\\/]capabilities[\\/]index\.json$/.test(error?.path ?? '')
        if (!stale && !missing) throw taskError(503, '能力索引无法读取，请检查 DSH-Med 目录后重试')
        const rows = baseline.results.slice(0, limit)
        return {
          protocol: 'dsh-med-native-search-v1', query, catalogDigest: null,
          hits: rows.map(row => ({ entryId: row.id, score: row.score, meaning: 'retrieval-candidate-only' })),
          records: rows.map(row => ({ entryId: row.id, name: row.name, type: row.type, description: row.description,
            source: { repository: row.source, revision: row.metadata?.revision ?? null }, evidenceKind: 'catalog-claim' })),
          diagnostics: { retrievalMode: 'native-search', capabilityIndex: stale ? 'stale' : 'missing',
            notice: '基础检索 · 能力索引待更新', warnings: baseline.warnings ?? [], executable: false, runtimeVerified: false },
          timingMs: Number((performance.now() - started).toFixed(2)),
        }
      }
      const options = { limit, baseline: baseline.results }
      const result = retrieval.retrieveCapabilities(state.built, query, options)
      // Guarded baseline order is authoritative even where scores are nonmonotonic.
      const payload = { protocol: result.protocol, catalogDigest: result.catalogDigest, query: result.query, expandedQuery: result.expandedQuery,
        hits: result.hits, records: result.records,
        diagnostics: { ...result.diagnostics, retrievalMode: 'capability-rrf', capabilityIndex: 'ready', totalMatches: result.totalMatches, truncated: result.truncated,
          fusionOrder: result.fusionOrder, guardedBaselineIds: result.guardedBaselineIds, executable: result.executable, runtimeVerified: result.runtimeVerified },
        timingMs: Number((performance.now() - started).toFixed(2)) }
      return cacheKey ? rememberCache(retrieveCache, cacheKey, payload) : payload
    },
  }
  return api
}

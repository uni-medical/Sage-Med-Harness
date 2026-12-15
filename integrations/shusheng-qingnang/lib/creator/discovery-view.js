import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

const SEARCH_PAGE_SIZE = 10
const SEARCH_PAGE_BYTES = 10 * 1024
const MAX_SEARCH_WINDOWS = 32
export const SEARCH_CURSOR = /^(c-[a-f0-9]{32})\.([1-9][0-9]?)$/

const short = (value, limit = 160) => typeof value === 'string' ? Array.from(value).slice(0, limit).join('') : undefined
const facts = values => Array.isArray(values) ? values.slice(0, 5).map(({type, format}) => ({type: short(type, 80), format: short(format, 80)})) : []
const texts = (values, count, limit) => Array.isArray(values) ? values.flatMap(value => short(value, limit) ?? []).slice(0, count) : []
const sha = /^[a-f0-9]{40}$/i
const repo = value => typeof value === 'string' ? value.toLowerCase().replace(/^https?:\/\/(?:www\.)?github\.com\//, '').replace(/\/$/, '').replace(/\.git$/, '') : undefined

export function loadDiscoveryMarket(market) {
  try { return market?.() } catch { return undefined }
}

const MAX_LEGACY_INTERFACE_CHARACTERS = 256 * 1024

export async function restoreLegacyInterface(first, entryId, read, digest) {
  const start = first.items[0]
  assert(first.protocol === 'dsh-med-directory-action-v1' && /^[a-f0-9]{64}$/.test(first.snapshotId) &&
    first.total === 1 && /^[a-f0-9]{64}$/.test(start.itemSha256) &&
    Number.isSafeInteger(start.totalCharacters) && start.totalCharacters > 0 &&
    start.totalCharacters <= MAX_LEGACY_INTERFACE_CHARACTERS, 'Invalid interface fragment metadata')
  let page = first, offset = 0
  const parts = []
  for (let pageCount = 0; pageCount < 16; pageCount++) {
    const item = page.items?.[0]
    assert(page.snapshotId === first.snapshotId && page.total === 1 && page.items.length === 1 &&
      item?.kind === 'json-fragment' && item.index === 0 && item.start === offset &&
      item.itemSha256 === start.itemSha256 && item.totalCharacters === start.totalCharacters &&
      item.offsetUnit === 'unicode-code-point' && typeof item.content === 'string' &&
      item.length > 0 && Array.from(item.content).length === item.length, 'Invalid interface fragment continuation')
    parts.push(item.content)
    offset += item.length
    if (page.next === null) {
      assert(offset === start.totalCharacters, 'Incomplete interface contract')
      const value = JSON.parse(parts.join(''))
      assert(value?.entryId === entryId && typeof value.contractDigest === 'string' && digest(value) === start.itemSha256,
        'Interface contract identity or digest changed')
      return {...first, items: [{kind:'record',index:0,value}], next:null}
    }
    assert(offset < start.totalCharacters && page.next?.offset === 0 &&
      page.next.itemOffset === offset && page.next.snapshotId === first.snapshotId, 'Invalid interface continuation cursor')
    page = await read(page.next)
  }
  throw new Error('Interface contract exceeds continuation budget')
}

const SHARED_PACKAGE_TOOL_THRESHOLD = 30

function matchedMarketRow(entry, market) {
  if (!entry || !market || market.status?.auditDataAvailable === false) return null
  const row = market.detail?.(entry.id ?? entry.entryId)
  if (!row) return null
  const source = entry.source
  if (!source?.revision || !source.repository || repo(source.repository) !== repo(row.repo) || source.revision !== row.revision || (entry.type && entry.type !== row.type)) {
    return null
  }
  return row
}

function isKeylessReady(entry, row) {
  if (entry?.availability?.installationRoute !== 'ready') return false
  const compatibility = entry.runtimeCompatibility?.status
  if (compatibility === 'requires-gpu' || compatibility === 'missing-deps') return false
  if (!row || row.install?.requires?.includes('configuration') || row.integrable === 'configure' || row.integrable === 'unsupported') return false
  if (row.integrable === 'ready') return true
  if (row.install?.installability === 'ready') {
    const spec = String(row.install.specifier ?? '')
    if (entry.type === 'skill') return true
    if (entry.type === 'mcp') {
      return (entry.id ?? entry.entryId) !== 'mcp:aks129/healthclawguardrails/care_gaps' &&
        (!spec || spec.startsWith('pypi:') || spec.startsWith('npm:') || spec.startsWith('mcp+https:') || spec.startsWith('github:'))
    }
    if (entry.type === 'cli') return !spec || spec.startsWith('npm:')
  }
  return false
}

function runtimeConstraintFacts(entry, row, card, {keylessPlan = undefined, stdioTransport = false} = {}) {
  const threats = Array.isArray(card?.risk?.threats) ? card.risk.threats.map(value => typeof value === 'string' ? value : value?.type) : []
  const authBehaviors = Array.isArray(card?.behaviour?.['账号与权限']) ? card.behaviour['账号与权限'] : []
  const runBehaviors = Array.isArray(card?.behaviour?.['运行方式']) ? card.behaviour['运行方式'] : []
  const netBehaviors = Array.isArray(card?.behaviour?.['联网']) ? card.behaviour['联网'] : []
  const staticCredentials = threats.includes('凭据与授权') || authBehaviors.includes('需要 API 密钥或账号')
  const staticHttpExposure = threats.includes('服务暴露') || runBehaviors.includes('对外开放本地服务')
  const route = entry?.availability?.installationRoute
  const keylessByCatalog = Boolean(
    row &&
    !row.install?.requires?.includes('configuration') &&
    row.integrable !== 'configure' &&
    row.integrable !== 'unsupported' &&
    (route === 'ready' || (route === undefined && (row.integrable === 'ready' || row.install?.installability === 'ready'))),
  )
  const effectiveKeyless = keylessPlan === undefined ? keylessByCatalog : Boolean(keylessPlan)
  const optionalCredentials = Boolean(staticCredentials && effectiveKeyless)
  const type = entry?.type ?? row?.type
  const managedStdio = type === 'mcp' && Boolean(stdioTransport || row?.integrable === 'ready' || entry?.transport === 'stdio')
  const stdioSuppressesHttpExposure = Boolean(staticHttpExposure && managedStdio)
  const serverUnitId = card?.binding?.source?.serverUnitId
  const unitId = card?.binding?.source?.unitId
  const sharedPackage = Boolean(
    card?.binding?.normalizedScope === 'tool' && (
      (row?.serverToolCount ?? 0) >= SHARED_PACKAGE_TOOL_THRESHOLD ||
      card?.binding?.sharedPackage === true ||
      (serverUnitId && unitId && serverUnitId !== unitId && netBehaviors.length >= 4)
    ),
  )
  return {optionalCredentials, stdioSuppressesHttpExposure, sharedPackage}
}

function selectionHint(entry, market) {
  const route = entry.availability?.installationRoute
  const compatibility = entry.runtimeCompatibility?.status
  const row = matchedMarketRow(entry, market)
  if (route === 'unsupported') return {kind: 'unsupported-installation', basis: 'catalog'}
  if (route === 'configure') return {kind: 'configuration-required', basis: 'catalog'}
  if (compatibility === 'requires-gpu') return {kind: 'gpu-required', basis: 'environment-estimate'}
  if (compatibility === 'missing-deps') return {kind: 'local-dependencies-not-detected', basis: 'environment-estimate'}
  if (row?.integrable === 'unsupported') return {kind: 'unsupported-installation', basis: 'adapter'}
  if (row?.integrable === 'configure') return {kind: 'configuration-required', basis: 'catalog'}
  if (isKeylessReady(entry, row)) return {kind: 'ready-keyless'}
}

function auditHint(entry, market) {
  const row = matchedMarketRow(entry, market)
  const audit = auditSummary(entry, market)
  if (audit.status !== 'current') return undefined
  const {optionalCredentials, stdioSuppressesHttpExposure, sharedPackage} = runtimeConstraintFacts(entry, row, row?.userCard)
  const scope = sharedPackage ? {scope: 'shared-package'} : {}
  const runtime = {
    ...(optionalCredentials ? {credentials: 'optional'} : {}),
    ...(stdioSuppressesHttpExposure ? {inactiveInStdio: ['服务暴露']} : {}),
  }
  if (audit.risk === 'green') {
    const greenBehaviors = audit.disclosedBehaviors.filter(value =>
      ['外部通信', '凭据与授权'].includes(value) && !(optionalCredentials && value === '凭据与授权'))
    return {
      risk: 'green',
      verdict: 'verified-low-risk',
      ...(greenBehaviors.length ? {behaviors: greenBehaviors} : {}),
      ...scope,
      ...runtime,
    }
  }
  const activeDisclosed = audit.disclosedBehaviors.filter(value =>
    !(optionalCredentials && value === '凭据与授权') &&
    !(stdioSuppressesHttpExposure && value === '服务暴露'))
  const highlighted = activeDisclosed.filter(value => ['外部通信', '凭据与授权'].includes(value))
  const behaviors = highlighted.length ? highlighted : activeDisclosed.slice(0, 3)
  if (audit.risk === 'red' || audit.risk === 'amber') {
    return {
      risk: audit.risk,
      ...(behaviors.length ? {behaviors} : {}),
      reason: audit.reason,
      ...scope,
      ...runtime,
    }
  }
  if (!behaviors.length && !Object.keys(runtime).length) return undefined
  return {risk: audit.risk, ...(behaviors.length ? {behaviors} : {}), reason: audit.reason, ...scope, ...runtime}
}

/** Prefer focused verified-green packages over monolithic shared red/amber bundles
 * when relevance is comparable, preserving original order on ties or unranked fixtures. */
export function rankSearchEntriesForLeastPrivilege(entries, market) {
  if (!Array.isArray(entries) || entries.length <= 1 || !market || market.status?.auditDataAvailable !== true) return entries
  if (
    !entries.every(entry => typeof entry?.match?.score === 'number' && Number.isFinite(entry.match.score) && entry.match.score >= 0) ||
    !entries.some(entry => entry.match.score > 0)
  ) {
    return entries
  }
  const annotated = entries.map((entry, index) => {
    const row = matchedMarketRow(entry, market)
    const audit = auditSummary(entry, market)
    const facts = audit.status === 'current' ? runtimeConstraintFacts(entry, row, row?.userCard) : {optionalCredentials: false, stdioSuppressesHttpExposure: false, sharedPackage: false}
    const keyless = isKeylessReady(entry, row)
    const toolCount = row?.serverToolCount ?? 1
    let factor = 1
    if (audit.status === 'current') {
      if (audit.risk === 'green') factor += facts.sharedPackage ? 0.08 : 0.18
      else if (audit.risk === 'red') factor -= facts.sharedPackage ? (toolCount >= 200 ? 0.28 : 0.22) : 0.14
      else if (audit.risk === 'amber' && facts.sharedPackage) factor -= toolCount >= 200 ? 0.14 : 0.06
    }
    if (row?.integrable === 'unsupported') factor -= 0.24
    else if (row?.integrable === 'ready') factor += 0.08
    if (keyless) factor += audit.risk === 'green' ? 0.04 : facts.optionalCredentials ? 0.02 : 0.01
    factor = Math.max(0.55, Math.min(1.38, factor))
    const packageKey = facts.sharedPackage
      ? (row?.userCard?.binding?.source?.serverUnitId ?? repo(row?.repo ?? entry.source?.repository) ?? null)
      : null
    return {entry, index, baseScore: entry.match.score, factor, packageKey, adjustedScore: entry.match.score * factor}
  })
  // Apply gentle crowding dampening on repeated tools from the same monolithic shared package.
  const prelim = [...annotated].sort((a, b) => b.adjustedScore - a.adjustedScore || a.index - b.index)
  const seenShared = new Map()
  for (const item of prelim) {
    if (!item.packageKey) continue
    const seen = seenShared.get(item.packageKey) ?? 0
    seenShared.set(item.packageKey, seen + 1)
    if (seen >= 1) item.adjustedScore *= Math.max(0.80, 1 - seen * 0.05)
  }
  prelim.sort((a, b) => b.adjustedScore - a.adjustedScore || a.index - b.index)
  return prelim.map(item => item.entry)
}

export function deduplicateCanonicalEntries(entries, market) {
  if (!Array.isArray(entries) || entries.length <= 1 || !market || market.status?.auditDataAvailable !== true) return entries
  const byCanonical = new Map(), ordered = []
  for (const entry of entries) {
    const row = matchedMarketRow(entry, market)
    const key = row?.canonicalId
    if (!key) { ordered.push({entry, row}); continue }
    const existing = byCanonical.get(key)
    if (!existing) {
      const slot = {entry, row}
      byCanonical.set(key, slot)
      ordered.push(slot)
    } else if (row.id === key && existing.row?.id !== key && (entry.match?.score ?? 0) >= (existing.entry.match?.score ?? 0) * 0.92) {
      existing.entry = entry
      existing.row = row
    }
  }
  return ordered.map(slot => slot.entry)
}

function neighborHint(entry, market) {
  const ns = entry.match?.neighborSummary
  const row = matchedMarketRow(entry, market)
  const relationsList = Array.isArray(row?.relations) ? row.relations : []
  const curated = relationsList.length
  let composesCurated = 0, altCurated = 0, depCurated = 0
  for (const rel of relationsList) {
    const kind = rel?.type ?? rel?.kind
    if (kind === 'composes_with' || kind === 'complements') composesCurated++
    else if (kind === 'alternative_to' || kind === 'alternatives') altCurated++
    else if (kind === 'requires' || kind === 'contains' || kind === 'dependencies') depCurated++
    else composesCurated++
  }
  const upstream = Number.isInteger(ns?.upstream) && ns.upstream >= 0 ? ns.upstream : 0
  const downstream = Number.isInteger(ns?.downstream) && ns.downstream >= 0 ? ns.downstream : 0
  const complements = Number.isInteger(ns?.complements) && ns.complements >= 0 ? ns.complements : (upstream + downstream)
  const alternatives = Number.isInteger(ns?.alternatives) && ns.alternatives >= 0 ? ns.alternatives : 0
  const siblings = Number.isInteger(ns?.packageSiblings) && ns.packageSiblings > 0
    ? ns.packageSiblings
    : (entry.type === 'mcp' && (row?.serverToolCount ?? 1) >= 2 && (row?.serverToolCount ?? 1) < SHARED_PACKAGE_TOOL_THRESHOLD ? row.serverToolCount - 1 : 0)
  const total = complements + curated
  if (!total && !alternatives && !siblings) return undefined
  const mode = (complements > 0 || composesCurated > 0)
    ? 'complements'
    : (alternatives > 0 || altCurated > 0)
      ? 'alternatives'
      : depCurated > 0
        ? 'dependencies'
        : null
  const targetId = entry.id ?? entry.entryId
  return {
    upstream,
    downstream,
    total,
    ...(alternatives > 0 ? {alternatives} : {}),
    ...(curated > 0 ? {relations: curated} : {}),
    ...(siblings > 0 ? {siblings} : {}),
    ...(mode && typeof targetId === 'string' && targetId ? {expand: `neighbors ${targetId} --mode ${mode}`} : {}),
  }
}

function compactEntries(entries, market) {
  return entries.map(entry => {
    const matched = new Set(entry.match?.capabilityIds ?? [])
    const capabilities = entry.capabilities ?? []
    const selected = capabilities.filter(capability => matched.has(capability.id))
    const channels = (entry.match?.channels ?? []).map(channel => channel.channel)
    const neighbors = entry.match?.neighbors ?? []
    const relations = neighbors.filter(relation => typeof relation.seedEntryId === 'string').slice(0, 2)
      .map(relation => ({kind: relation.kind, fromEntryId: relation.seedEntryId}))
    const graphHint = neighborHint(entry, market)
    const row = matchedMarketRow(entry, market)
    const displayName = row?.disambiguated_zh && row.disambiguated_zh !== entry.name ? short(row.disambiguated_zh) : undefined
    return {
      id: entry.id, type: entry.type, name: short(entry.name), ...(displayName ? {displayName} : {}), description: short(entry.description),
      source: entry.source?.repository ? {repository: entry.source.repository} : undefined,
      hint: selectionHint(entry, market),
      auditHint: auditHint(entry, market),
      ...(graphHint ? {neighborHint: graphHint} : {}),
      capabilities: (selected.length ? selected : capabilities.slice(0, 1)).slice(0, 2).map(capability => ({
        id: capability.id, task: short(capability.task, 80), inputs: facts(capability.inputs), outputs: facts(capability.outputs),
      })),
      capabilityBasis: selected.length ? 'matched' : 'catalog',
      match: {direct: !neighbors.length || channels.some(channel => typeof channel === 'string' && !channel.startsWith('neighbors-')),
        ...(relations.length ? {relations} : {})},
    }
  })
}

function searchPage(window, id, offset) {
  const {queryId, entries, auditCoverage} = window
  const cursorAt = index => id && index < entries.length ? `${id}.${index}` : null
  const page = {projection: 'compact-search', queryId, auditCoverage, candidateCount: entries.length, returnedCount: 0, entries: [], nextCursor: null}
  // Page boundaries stay stable if an installation appears or disappears
  // between reads. Budget the actual entry ID and a SHA-256 operation ID.
  let bindingBytes=0
  for (const entry of entries.slice(offset, offset + SEARCH_PAGE_SIZE)) {
    if (/^(skill|mcp|cli):/.test(entry.id)) {
      bindingBytes+=Buffer.byteLength(JSON.stringify({preparedBinding:{entryId:entry.id,operationId:'0'.repeat(64)}}))-1
    }
    const next = offset + page.returnedCount + 1
    const candidate = {...page, returnedCount: page.returnedCount + 1, entries: [...page.entries, entry], nextCursor: cursorAt(next)}
    if (Buffer.byteLength(JSON.stringify(candidate)) + bindingBytes <= SEARCH_PAGE_BYTES) Object.assign(page, candidate)
    else if (page.entries.length) break
    else Object.assign(page, {...candidate, entries: [{id: entry.id, type: entry.type, details: 'inspect-required'}]})
  }
  return page
}

/** Retain only compact entries from one fixed CLI result, scoped to the native conversation. */
export function createSearchPages() {
  const windows = new Map()
  return {
    start(result, owner, market) {
      if (result.status !== 'completed' || !Array.isArray(result.data?.entries)) return result
      const id = owner ? `c-${randomUUID().replaceAll('-', '')}` : null
      const {data, ...receipt} = result
      const rankedEntries = deduplicateCanonicalEntries(rankSearchEntriesForLeastPrivilege(data.entries, market), market)
      const window = {owner, queryId: data.queryId, auditCoverage: market?.status?.auditDataAvailable === true ? 'catalog-checked' : 'unavailable', entries: compactEntries(rankedEntries, market)}
      const page = searchPage(window, id, 0)
      if (page.nextCursor) {
        if (windows.size >= MAX_SEARCH_WINDOWS) windows.delete(windows.keys().next().value)
        windows.set(id, window)
      }
      return {...receipt, data: page}
    },
    next(cursor, owner) {
      const [, id, rawOffset] = SEARCH_CURSOR.exec(cursor) ?? []
      const window = windows.get(id), offset = Number(rawOffset)
      if (!owner || !window || window.owner !== owner || offset >= window.entries.length) return {
        status: 'search-cursor-unavailable', executable: false, runtimeVerified: false,
        next: 'Run the original search again in the current conversation to get a new cursor.',
      }
      windows.delete(id)
      windows.set(id, window)
      return {status: 'completed', executable: false, runtimeVerified: false, data: searchPage(window, id, offset)}
    },
    clear() { windows.clear() },
  }
}

// Bindings are live installation facts. Look them up after reading any
// cached catalog view, and keep them out of that cache.
export async function withPreparedBindings(result, jobs, signal, request) {
  const lookup=async id=>{
    signal?.throwIfAborted()
    jobs.signal.throwIfAborted()
    const binding=await jobs.preparedBinding(id).catch(()=>undefined)
    signal?.throwIfAborted()
    jobs.signal.throwIfAborted()
    return binding
  }
  if (result.status!=='completed') return result
  if (result.data?.projection!=='compact-search') {
    const entryId=request?.defaultInterfaceInspection ? request.inspectEntry :
      request?.install?.dryRun && result.adapter?.supported ? request.install.entryId : undefined
    if (!entryId) return result
    const preparedBinding=await lookup(entryId)
    if (!preparedBinding) return result
    return {...result,preparedBinding,
      next:'Use preparedBinding unchanged with the matching spec.entries ID. Import rechecks it. Use the actual mounted interface for calls. No new installation or local source scan is needed.'}
  }
  const page=structuredClone(result.data)
  for (const entry of page.entries) {
    const binding=await lookup(entry.id)
    if (!binding) continue
    entry.preparedBinding=binding
    if (Buffer.byteLength(JSON.stringify(page))>SEARCH_PAGE_BYTES) delete entry.preparedBinding
  }
  return {...result,data:page}
}

function auditSummary(entry, market, detailed = false, runtimeOptions = {}) {
  if (!market || market.status?.auditDataAvailable === false) return {status: 'unavailable'}
  const row = market.detail(entry.id ?? entry.entryId)
  if (!row) return {status: 'missing'}
  const source = entry.source
  if (!source?.revision || !source.repository || repo(source.repository) !== repo(row.repo) || source.revision !== row.revision || entry.type && entry.type !== row.type) return {status: 'source-mismatch'}
  const card = row.userCard
  const license = row.license?.expression ? {expression: short(row.license.expression), scope: row.license.scope} : undefined
  if (!card) return {status: 'missing', license}
  const current = card.classification === 'current' && card.binding?.verified === true
  const facts = current ? runtimeConstraintFacts(entry, row, card, runtimeOptions) : {optionalCredentials: false, stdioSuppressesHttpExposure: false, sharedPackage: false}
  const threats = Array.isArray(card.risk?.threats) ? card.risk.threats : []
  const behaviors = texts(threats.map(value => typeof value === 'string' ? value : value?.type), threats.length, 80)
  const projectBehaviorValues = (category, values) => {
    const items = texts(values, 4, 140)
    if (facts.optionalCredentials && category === '账号与权限') {
      return items.map(item => item === '需要 API 密钥或账号' ? '可选 API 密钥（免密钥可调用公开接口）' : item)
    }
    if (facts.stdioSuppressesHttpExposure && category === '运行方式') {
      return items.map(item => item === '对外开放本地服务' ? '可选本地 HTTP 服务（托管 stdio 模式下不启用）' : item)
    }
    return items
  }
  const auditDetails = detailed ? {
    evaluatedUnit: short(card.binding?.source?.unitId, 240),
    findings: texts(card.risk?.lines, 8, 240),
    threats: threats.slice(0, 8).map(value => ({
      type: short(typeof value === 'string' ? value : value?.type, 80),
      details: texts(value?.sub_labels ?? value?.subLabels, 4, 140),
    })),
    behaviors: Object.fromEntries(Object.entries(card.behaviour ?? {}).slice(0, 8)
      .map(([category, values]) => [short(category, 80), projectBehaviorValues(category, values)])),
    quality: Array.isArray(card.quality) ? card.quality.filter(item => typeof item?.key === 'string').slice(0, 6).map(({key, label, score, reason}) => ({
      key: short(key, 80), label: short(label, 80), score: Number.isFinite(score) ? score : undefined, reason: short(reason, 360),
    })) : [],
    reviewStatus: short(card.review?.status, 80),
    provenance: {source: short(card.provenance?.source), revision: short(card.provenance?.commit ?? card.provenance?.referenceCommit, 80)},
  } : undefined
  return {
    status: current ? 'current' : 'historical',
    risk: card.risk?.level, verdict: short(card.risk?.verdict), reason: short(card.risk?.subcategory),
    scope: card.binding?.normalizedScope,
    ...(facts.sharedPackage ? {packageScope: 'shared-package'} : {}),
    ...(facts.optionalCredentials ? {credentials: 'optional'} : {}),
    ...(facts.stdioSuppressesHttpExposure ? {inactiveInStdio: ['服务暴露']} : {}),
    verificationScope: card.binding?.verificationScope,
    evaluatedRevision: short(card.binding?.source?.revision, 80),
    disclosedBehaviors: [...new Set(behaviors)].slice(0, 6),
    license, details: auditDetails,
  }
}

function preflightAudit(data, entryId, market, runtimeOptions = {}) {
  const plan = data.plan
  if (data.entry?.id !== entryId || plan?.type !== entryId.split(':', 1)[0]) return {status: 'source-unverified'}
  // A registry package or release asset can name a repository without installing from that commit.
  const git = /^github:([\w.-]+\/[\w.-]+)(?:\?(?:path|bin)=[^&#]+(?:&(?:path|bin)=[^&#]+)?)?#([a-f0-9]{40})$/i.exec(plan.resolvedSource ?? '')
  const pinned = git && typeof plan.revision === 'string' && plan.revision.toLowerCase() === git[2].toLowerCase() &&
    (!plan.details?.repository || repo(plan.details.repository) === repo(git[1]))
  const source = data.entry.source ?? (pinned ? {repository: git[1], revision: git[2]} : undefined)
  if (!repo(source?.repository) || !sha.test(source?.revision ?? '')) return {status: 'source-unverified'}
  const audit = auditSummary({id: entryId, type: plan.type, source}, market, false, runtimeOptions)
  if (git && (!pinned || repo(git[1]) !== repo(source.repository) || git[2].toLowerCase() !== source.revision.toLowerCase())) {
    return {status: 'source-mismatch', catalogAudit: audit}
  }
  if (audit.status !== 'current') return audit
  if (pinned) return {...audit, coverage: 'planned-git-source', installArtifactBinding: 'unverified'}
  return {...audit, status: 'source-only', coverage: 'catalog-source', installArtifactBinding: 'unverified'}
}

/** Project only model-facing discovery. CLI JSON, query records and native install receipts stay intact. */
export function discoveryView(result, request, {market} = {}) {
  if (request.help) return result
  const data = result.data
  if (request.install?.dryRun && ['completed','requires-configuration'].includes(result.status) && ['planned', 'configure'].includes(data?.status) && data.plan) {
    const resolvedMarket = loadDiscoveryMarket(market)
    const keylessPlan = result.status === 'completed' && data.status === 'planned' &&
      (result.adapter ? result.adapter.supported === true : true) &&
      !(data.plan.details?.requiredEnvRefs?.length)
    const stdioTransport = data.plan.type === 'mcp' && data.plan.details?.transport === 'stdio'
    return {
      ...result,
      ...(keylessPlan ? {hint: {kind: 'ready-keyless'}} : {}),
      audit: preflightAudit(data, request.install.entryId, resolvedMarket, {keylessPlan, stdioTransport}),
    }
  }
  if (result.status !== 'completed') return result
  if (!request.inspectEntry || !Array.isArray(data?.items)) return result
  const entry = data.items.find(item => item.kind === 'record')?.value
  if (!entry?.source || (entry.id ?? entry.entryId) !== request.inspectEntry) {
    if (request.inspectSection === 'interfaces' && data.context?.availability === 'unavailable') {
      const selection = request.inspectEntry.startsWith('skill:')
        ? 'For a Skill chosen for its guidance, use catalog I/O to shortlist it and the install dry-run to decide how to prepare it.'
        : 'For a selected unmounted component, use install dry-run, then inspect the mounted contract before calling it.'
      if (request.view === 'full') return {...result, next: 'No static interface is recorded for this Entry.'}
      return {...result, interfaceStatus: 'no-static-contract',
        next: 'No static interface is recorded at this catalog snapshot. ' + selection +
          ' Check the live contract on the mounted tool. Adding --json does not change the contract.'}
    }
    return result
  }
  if (request.inspectSection === 'audit') {
    return {...result, data: {entryId: request.inspectEntry, audit: auditSummary(entry, loadDiscoveryMarket(market), true)}}
  }
  // Native compact pages already contain projected contracts. Keep the projection
  // for complete records returned by independently installed older CLIs.
  if (request.inspectSection === 'interfaces' && data.context?.view === 'compact') return result
  const audit = auditSummary(entry, loadDiscoveryMarket(market))
  if (request.view === 'full') return {...result, audit}
  if (request.inspectSection === 'overview') {
    const {id, name, type, source, selection, runtimeBinding} = entry
    const items = data.items.map(item => item.value === entry ? {...item, value: {id, name, type, source, selection, runtimeBinding}} : item)
    return {...result, data: {...data, items}, audit}
  }
  if (request.inspectSection !== 'interfaces' || !entry.contractDigest) return {...result, audit}
  const {inputs, outputs, outputEnvelope, ...summary} = entry
  const fields = values => values.map(({evidence, ...field}) => field)
  const contract = {...summary, inputs: fields(inputs), outputs: outputs.map(({evidence, fields: outputFields, ...variant}) => ({...variant, fields: fields(outputFields)})),
    ...(outputEnvelope ? {outputEnvelope: {kind: outputEnvelope.kind, path: outputEnvelope.path}} : {})}
  const items = data.items.map(item => item.value === entry ? {...item, value: contract} : item)
  return {...result, data: {...data, items}, audit}
}

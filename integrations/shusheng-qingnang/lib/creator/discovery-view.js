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

function selectionHint(entry) {
  const route = entry.availability?.installationRoute
  const compatibility = entry.runtimeCompatibility?.status
  if (route === 'unsupported') return {kind: 'unsupported-installation', basis: 'catalog'}
  if (route === 'configure') return {kind: 'configuration-required', basis: 'catalog'}
  if (compatibility === 'requires-gpu') return {kind: 'gpu-required', basis: 'environment-estimate'}
  if (compatibility === 'missing-deps') return {kind: 'local-dependencies-not-detected', basis: 'environment-estimate'}
}

function auditHint(entry, market) {
  const audit = auditSummary(entry, market)
  if (audit.status !== 'current') return undefined
  const behaviors = audit.disclosedBehaviors.filter(value => ['外部通信', '凭据与授权'].includes(value))
  if (audit.risk === 'red' || audit.risk === 'amber') {
    return {risk: audit.risk, behaviors: behaviors.length ? behaviors : audit.disclosedBehaviors.slice(0, 3), reason: audit.reason}
  }
  if (!behaviors.length) return undefined
  return {risk: audit.risk, behaviors, reason: audit.reason}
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
    return {
      id: entry.id, type: entry.type, name: short(entry.name), description: short(entry.description),
      source: entry.source?.repository ? {repository: entry.source.repository} : undefined,
      hint: selectionHint(entry),
      auditHint: auditHint(entry, market),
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
  for (const entry of entries.slice(offset, offset + SEARCH_PAGE_SIZE)) {
    const next = offset + page.returnedCount + 1
    const candidate = {...page, returnedCount: page.returnedCount + 1, entries: [...page.entries, entry], nextCursor: cursorAt(next)}
    if (Buffer.byteLength(JSON.stringify(candidate)) <= SEARCH_PAGE_BYTES) Object.assign(page, candidate)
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
      const window = {owner, queryId: data.queryId, auditCoverage: market?.status?.auditDataAvailable === true ? 'catalog-checked' : 'unavailable', entries: compactEntries(data.entries, market)}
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

function auditSummary(entry, market, detailed = false) {
  if (!market || market.status?.auditDataAvailable === false) return {status: 'unavailable'}
  const row = market.detail(entry.id ?? entry.entryId)
  if (!row) return {status: 'missing'}
  const source = entry.source
  if (!source?.revision || !source.repository || repo(source.repository) !== repo(row.repo) || source.revision !== row.revision || entry.type && entry.type !== row.type) return {status: 'source-mismatch'}
  const card = row.userCard
  const license = row.license?.expression ? {expression: short(row.license.expression), scope: row.license.scope} : undefined
  if (!card) return {status: 'missing', license}
  const threats = Array.isArray(card.risk?.threats) ? card.risk.threats : []
  const behaviors = texts(threats.map(value => typeof value === 'string' ? value : value?.type), threats.length, 80)
  const auditDetails = detailed ? {
    evaluatedUnit: short(card.binding?.source?.unitId, 240),
    findings: texts(card.risk?.lines, 8, 240),
    threats: threats.slice(0, 8).map(value => ({
      type: short(typeof value === 'string' ? value : value?.type, 80),
      details: texts(value?.sub_labels ?? value?.subLabels, 4, 140),
    })),
    behaviors: Object.fromEntries(Object.entries(card.behaviour ?? {}).slice(0, 8)
      .map(([category, values]) => [short(category, 80), texts(values, 4, 140)])),
    quality: Array.isArray(card.quality) ? card.quality.filter(item => typeof item?.key === 'string').slice(0, 6).map(({key, label, score, reason}) => ({
      key: short(key, 80), label: short(label, 80), score: Number.isFinite(score) ? score : undefined, reason: short(reason, 360),
    })) : [],
    reviewStatus: short(card.review?.status, 80),
    provenance: {source: short(card.provenance?.source), revision: short(card.provenance?.commit ?? card.provenance?.referenceCommit, 80)},
  } : undefined
  return {
    status: card.classification === 'current' && card.binding?.verified === true ? 'current' : 'historical',
    risk: card.risk?.level, verdict: short(card.risk?.verdict), reason: short(card.risk?.subcategory),
    scope: card.binding?.normalizedScope,
    verificationScope: card.binding?.verificationScope,
    evaluatedRevision: short(card.binding?.source?.revision, 80),
    disclosedBehaviors: [...new Set(behaviors)].slice(0, 6),
    license, details: auditDetails,
  }
}

function preflightAudit(data, entryId, market) {
  const plan = data.plan
  if (data.entry?.id !== entryId || plan?.type !== entryId.split(':', 1)[0]) return {status: 'source-unverified'}
  // A registry package or release asset can name a repository without installing from that commit.
  const git = /^github:([\w.-]+\/[\w.-]+)(?:\?(?:path|bin)=[^&#]+(?:&(?:path|bin)=[^&#]+)?)?#([a-f0-9]{40})$/i.exec(plan.resolvedSource ?? '')
  const pinned = git && typeof plan.revision === 'string' && plan.revision.toLowerCase() === git[2].toLowerCase() &&
    (!plan.details?.repository || repo(plan.details.repository) === repo(git[1]))
  const source = data.entry.source ?? (pinned ? {repository: git[1], revision: git[2]} : undefined)
  if (!repo(source?.repository) || !sha.test(source?.revision ?? '')) return {status: 'source-unverified'}
  const audit = auditSummary({id: entryId, type: plan.type, source}, market)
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
    return {...result, audit: preflightAudit(data, request.install.entryId, loadDiscoveryMarket(market))}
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
          ' If an exact parameter still matters, inspect the live contract when mounted or locate the specific source. Adding --json does not change the contract.'}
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

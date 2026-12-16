import fs from 'node:fs'
import { ensure } from './contracts.js'

export const ALLOWED_EVIDENCE_CAPABILITIES = Object.freeze([
  'mcp',
  'cli',
  'bundle',
  'http-api',
  'web',
])

const GENERIC_NON_DOMAIN_TOOLS = new Set([
  'read', 'write', 'edit', 'glob', 'grep', 'find', 'ls', 'list',
  'todo_write', 'read_image', 'med_calc', 'skill', 'medical_mcp_connect',
])

const WEB_BUILTIN_TOOLS = new Set(['web_search', 'web_fetch'])
const HTTP_API_TOOLS = new Set(['med_http_query'])

export function validateToolEvidenceSpec(value) {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'Invalid task toolEvidence')
  const allowedKeys = ['required', 'minCalls', 'minDistinctTools', 'allowedTools', 'allowedCapabilities', 'requiredHosts', 'requiredSubjects', 'requiredRecords', 'requireResultMatch']
  ensure(Object.keys(value).every(k => allowedKeys.includes(k)), 'task.toolEvidence contains unsupported fields')
  ensure(typeof value.required === 'boolean', 'task.toolEvidence.required must be boolean')
  const out = { required: value.required }
  if (value.minCalls !== undefined) {
    ensure(Number.isSafeInteger(value.minCalls) && value.minCalls >= 1 && value.minCalls <= 50, 'Invalid task.toolEvidence.minCalls')
    out.minCalls = value.minCalls
  } else if (value.required) {
    out.minCalls = 1
  }
  if (value.minDistinctTools !== undefined) {
    ensure(Number.isSafeInteger(value.minDistinctTools) && value.minDistinctTools >= 1 && value.minDistinctTools <= 20, 'Invalid task.toolEvidence.minDistinctTools')
    out.minDistinctTools = value.minDistinctTools
  }
  if (value.allowedTools !== undefined) {
    ensure(Array.isArray(value.allowedTools) && value.allowedTools.length > 0 && value.allowedTools.length <= 50 && value.allowedTools.every(x => typeof x === 'string' && x.trim() && x.length <= 200), 'Invalid task.toolEvidence.allowedTools')
    out.allowedTools = [...new Set(value.allowedTools.map(x => x.trim()))]
  }
  if (value.allowedCapabilities !== undefined) {
    ensure(Array.isArray(value.allowedCapabilities) && value.allowedCapabilities.length > 0 && value.allowedCapabilities.every(x => ALLOWED_EVIDENCE_CAPABILITIES.includes(x)), 'Invalid task.toolEvidence.allowedCapabilities')
    out.allowedCapabilities = [...new Set(value.allowedCapabilities)]
  }
  if (value.requiredHosts !== undefined) {
    ensure(Array.isArray(value.requiredHosts) && value.requiredHosts.length > 0 && value.requiredHosts.length <= 20 && value.requiredHosts.every(x => typeof x === 'string' && /^[a-z0-9.-]+$/i.test(x) && x.length <= 253), 'Invalid task.toolEvidence.requiredHosts')
    out.requiredHosts = [...new Set(value.requiredHosts.map(x => x.toLowerCase()))]
  }
  if (value.requiredSubjects !== undefined) {
    ensure(Array.isArray(value.requiredSubjects) && value.requiredSubjects.length > 0 && value.requiredSubjects.length <= 30 && value.requiredSubjects.every(x => typeof x === 'string' && x.trim() && x.length <= 200), 'Invalid task.toolEvidence.requiredSubjects')
    out.requiredSubjects = [...new Set(value.requiredSubjects.map(x => x.trim()))]
  }
  if (value.requiredRecords !== undefined) {
    const ids = value.requiredRecords
    ensure(value.required && value.requireResultMatch !== false && Array.isArray(ids) && ids.length > 0 &&
      ids.length <= 30 && new Set(ids).size === ids.length &&
      ids.every(id => typeof id === 'string' && /^[1-9][0-9]{0,11}$/.test(id)), 'Invalid task.toolEvidence.requiredRecords')
    out.requiredRecords = [...ids]
  }
  if (value.requireResultMatch !== undefined) {
    ensure(typeof value.requireResultMatch === 'boolean', 'task.toolEvidence.requireResultMatch must be boolean')
    out.requireResultMatch = value.requireResultMatch
  }
  return out
}

export function validateCapabilityBindings(value) {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'Invalid contract capabilityBindings')
  const allowedKeys = ['mcps', 'clis', 'bundle', 'web', 'allowedTools']
  ensure(Object.keys(value).every(k => allowedKeys.includes(k)), 'contract.capabilityBindings contains unsupported fields')
  const out = {}
  if (value.mcps !== undefined) {
    ensure(Array.isArray(value.mcps) && value.mcps.length <= 20 && value.mcps.every(x => typeof x === 'string' && x.trim() && x.length <= 300), 'Invalid capabilityBindings.mcps')
    out.mcps = [...new Set(value.mcps)]
  }
  if (value.clis !== undefined) {
    ensure(Array.isArray(value.clis) && value.clis.length <= 20 && value.clis.every(x => typeof x === 'string' && x.trim() && x.length <= 300), 'Invalid capabilityBindings.clis')
    out.clis = [...new Set(value.clis)]
  }
  if (value.bundle !== undefined) {
    ensure(typeof value.bundle === 'boolean', 'Invalid capabilityBindings.bundle')
    out.bundle = value.bundle
  }
  if (value.web !== undefined) {
    ensure(typeof value.web === 'boolean', 'Invalid capabilityBindings.web')
    out.web = value.web
  }
  if (value.allowedTools !== undefined) {
    ensure(Array.isArray(value.allowedTools) && value.allowedTools.length <= 50 && value.allowedTools.every(x => typeof x === 'string' && x.trim() && x.length <= 200), 'Invalid capabilityBindings.allowedTools')
    out.allowedTools = [...new Set(value.allowedTools)]
  }
  return out
}

export function deriveCapabilityBindingsFromSpec(spec) {
  if (!spec || typeof spec !== 'object') return undefined
  const mcps = (spec.mcps ?? []).map(m => m.entryId).filter(Boolean)
  const clis = (spec.clis ?? []).map(c => c.entryId).filter(Boolean)
  const bundle = (spec.customPlugins ?? []).some(p => p?.name === '$bundle' && p?.phase === 'agent')
  const tools = Array.isArray(spec.tools) ? spec.tools : []
  const web = tools.includes('@deepseek-ai/dsh-tool-web') || tools.includes('web')
  return {
    ...(mcps.length ? { mcps } : {}),
    ...(clis.length ? { clis } : {}),
    bundle,
    web,
  }
}

function readSettlementEvents(eventsPath) {
  if (!eventsPath) return null
  try {
    if (!fs.existsSync(eventsPath)) return null
    const raw = fs.readFileSync(eventsPath, 'utf8')
    const calls = new Map()
    const results = new Map()
    let eventCount = 0
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      eventCount++
      const ev = entry?.event ?? entry
      if (ev?.type === 'tool/call' && ev.data?.callId) {
        calls.set(ev.data.callId, {
          seq: ev.seq,
          name: ev.data.name,
          argumentsText: typeof ev.data.arguments === 'string' ? ev.data.arguments : JSON.stringify(ev.data.arguments ?? ''),
        })
      } else if (ev?.type === 'tool/result' && (ev.data?.message?.toolCallId || ev.data?.message?.source?.callId)) {
        const msg = ev.data.message
        const callId = msg.toolCallId ?? msg.source?.callId
        // Never overwrite an original unpruned result with a compaction/prune replacement.
        if (ev.surfaceOp?.op === 'replace' && results.has(callId)) continue
        const text = Array.isArray(msg.content) ? msg.content.filter(c => c?.type === 'text').map(c => String(c.text ?? '')).join('\n') : ''
        results.set(callId, {
          seq: ev.seq,
          isError: Boolean(msg.isError),
          text,
          ...(ev.data?.meta ? { meta: ev.data.meta } : {}),
        })
      }
    }
    return { calls, results, eventCount }
  } catch {
    return null
  }
}

function classifyToolCapability(name, bundleEvidence, bindings) {
  if (!name || GENERIC_NON_DOMAIN_TOOLS.has(name)) return 'generic'
  if (name.startsWith('mcp__')) return 'mcp'
  if (/^cli_[A-Za-z0-9_-]+_[a-f0-9]{12}$/.test(name)) return 'cli'
  if (HTTP_API_TOOLS.has(name)) return 'http-api'
  if (WEB_BUILTIN_TOOLS.has(name)) return 'web'
  const mcpPublicTools = new Set((bundleEvidence?.mcps ?? []).flatMap(m => m.publicTools ?? []))
  if (mcpPublicTools.has(name)) return 'mcp'
  const cliPublicTools = new Set((bundleEvidence?.clis ?? []).map(c => c.publicTool).filter(Boolean))
  if (cliPublicTools.has(name)) return 'cli'
  if (bindings?.allowedTools?.includes(name)) return 'bundle'
  return 'bundle'
}

function isCallToolAllowed(name, capability, evidenceSpec, bindings, bundleEvidence) {
  if (Array.isArray(evidenceSpec.allowedTools) && evidenceSpec.allowedTools.length > 0) {
    return evidenceSpec.allowedTools.includes(name)
  }
  if (Array.isArray(bindings?.allowedTools) && bindings.allowedTools.length > 0 && bindings.allowedTools.includes(name)) {
    return true
  }
  const caps = evidenceSpec.allowedCapabilities ?? ALLOWED_EVIDENCE_CAPABILITIES
  if (!caps.includes(capability)) return false
  if (capability === 'mcp' && Array.isArray(bindings?.mcps) && bindings.mcps.length > 0 && Array.isArray(bundleEvidence?.mcps)) {
    const allowedMcpTools = new Set(
      bundleEvidence.mcps.filter(m => bindings.mcps.includes(m.entryId)).flatMap(m => m.publicTools ?? []),
    )
    if (allowedMcpTools.size > 0 && !allowedMcpTools.has(name)) return false
  }
  if (capability === 'cli' && Array.isArray(bindings?.clis) && bindings.clis.length > 0 && Array.isArray(bundleEvidence?.clis)) {
    const allowedCliTools = new Set(
      bundleEvidence.clis.filter(c => bindings.clis.includes(c.entryId)).map(c => c.publicTool).filter(Boolean),
    )
    if (allowedCliTools.size > 0 && !allowedCliTools.has(name)) return false
  }
  return true
}

const REQUEST_ECHO_KEYS = new Set([
  'query', 'request', 'requested', 'requestedid', 'requestedkey', 'requestedsubject',
  'requesteditem', 'requestedrecord', 'params', 'parameters', 'arguments', 'args',
  'input', 'inputs', 'search', 'searchterm', 'term', 'filter', 'filters',
  'url', 'uri', 'endpoint', 'href', 'headers', 'requestheaders', 'method',
  'callid', 'toolcallid', 'requestid', 'traceid', 'correlationid', 'prompt', 'expected',
])

const META_NON_IDENTITY_KEYS = new Set([
  'sessionid', 'runid', 'operationid', 'jobid', 'childid', 'presetid',
  'experimentid', 'versionid', 'attemptid', 'snapshotid', 'schemaid',
  'batchid', 'pageid', 'cursorid', 'tokenid', 'clientid', 'serverid',
  'providerid', 'modelid', 'userid', 'accountid', 'orgid', 'tenantid', 'taskid',
])

const PRIMARY_IDENTITY_KEYS = new Set([
  'id', 'ids', 'idlist', 'itemid', 'recordid', 'entityid', 'objectid',
  'documentid', 'docid', 'caseid', 'sampleid', 'subject', 'subjectid',
  'key', 'recordkey', 'itemkey', 'identifier', 'uid', 'uids', 'entryid',
  'accession', 'primaryaccession', 'uniprotkbid', 'uniprot', 'uniprotid',
  'uniparc', 'uniparcid', 'gene', 'genesymbol', 'genename', 'symbol',
  'hgnc', 'hgncid', 'nct', 'nctid', 'studyid', 'trialid',
  'variationid', 'clinvarid', 'vcv', 'rsid', 'variant', 'variantid',
  'proteinchange', 'hgvs', 'pmid', 'pmcid', 'doi', 'chemblid', 'drugbankid',
  'ensemblid', 'sequence',
])

const SECONDARY_IDENTITY_KEYS = new Set(['code', 'title', 'name', 'label'])

const TEXT_CONTAINER_KEYS = new Set(['body', 'payload', 'stdout', 'content', 'text', 'raw', 'output'])
const PARSEABLE_CONTAINER_KEYS = new Set([...TEXT_CONTAINER_KEYS, 'data', 'response', 'result'])

// Allowlisted envelope keys that wrap the primary returned record or primary result collection.
// Associative/nested sub-records (e.g. relatedItem, linked, references, neighbors, parent, similar)
// are deliberately excluded so they can never masquerade as the primary returned record.
const ENVELOPE_RECORD_KEYS = Object.freeze([
  'primary', 'main', 'record', 'item', 'entry', 'document', 'doc', 'entity',
  'subject', 'study', 'gene', 'variant', 'protein', 'compound', 'drug', 'case', 'sample',
  'esearchresult', 'data', 'result', 'response', 'payload',
])
const ENVELOPE_COLLECTION_KEYS = Object.freeze([
  'items', 'records', 'entries', 'results', 'studies', 'hits', 'matches',
  'documents', 'docs', 'entities', 'variants', 'genes', 'proteins', 'compounds', 'drugs',
  'cases', 'samples', 'rows',
])

function normalizeFieldKey(key) {
  return String(key ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function isRequestEchoKey(key) {
  return REQUEST_ECHO_KEYS.has(normalizeFieldKey(key))
}

const RELATIONAL_ID_PATTERN = /(?:related|linked|parent|child|neighbor|neighbour|similar|prev|previous|next|fallback|ref|reference|cited|source|origin|other|alt|alternate|alternative|associated|assoc|peer|sibling|upstream|downstream|crossref|seealso)/

function classifyStructuredIdentityKey(rawKey) {
  const nk = normalizeFieldKey(rawKey)
  if (!nk || REQUEST_ECHO_KEYS.has(nk) || META_NON_IDENTITY_KEYS.has(nk)) return null
  if (PRIMARY_IDENTITY_KEYS.has(nk)) return 'canonical-primary'
  if (RELATIONAL_ID_PATTERN.test(nk)) return null
  if (/(?:id|key|accession|symbol|identifier)$/.test(nk)) return 'domain-primary'
  if (SECONDARY_IDENTITY_KEYS.has(nk)) return 'secondary'
  return null
}

function tryParseStructuredJson(rawText) {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {}
  }
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fenced?.[1]) {
    try {
      const parsed = JSON.parse(fenced[1].trim())
      if (parsed && typeof parsed === 'object') return parsed
    } catch {}
  }
  return null
}

/** Extract ONLY a single primary record object's own direct identity fields
 * (plus explicit self-identification blocks of canonical biomedical schemas:
 * ClinicalTrials.gov protocolSection.identificationModule, UniProt/ClinVar self genes,
 * and { value } leaf wrappers). Never walks arbitrary nested sub-records such as
 * relatedItem, linked, parent, neighbors, references, or crossReferences. */
function extractOwnRecordIdentities(rec) {
  const canonicalPrimary = []
  const domainPrimary = []
  const secondary = []
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { primary: [], secondary: [] }

  const pushScalarOrLeaf = (bucket, val) => {
    if (typeof val === 'string' && val.trim()) {
      bucket.push(val.trim())
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      bucket.push(String(val))
    } else if (Array.isArray(val)) {
      for (const elem of val) {
        if (typeof elem === 'string' && elem.trim()) bucket.push(elem.trim())
        else if (typeof elem === 'number' && Number.isFinite(elem)) bucket.push(String(elem))
      }
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      if (typeof val.value === 'string' && val.value.trim()) bucket.push(val.value.trim())
      else if (typeof val.value === 'number' && Number.isFinite(val.value)) bucket.push(String(val.value))
    }
  }

  for (const [rawKey, val] of Object.entries(rec)) {
    const nk = normalizeFieldKey(rawKey)
    if (REQUEST_ECHO_KEYS.has(nk)) continue
    const tier = classifyStructuredIdentityKey(rawKey)
    if (tier === 'canonical-primary') pushScalarOrLeaf(canonicalPrimary, val)
    else if (tier === 'domain-primary') pushScalarOrLeaf(domainPrimary, val)
    else if (tier === 'secondary') pushScalarOrLeaf(secondary, val)
  }

  const primary = canonicalPrimary.length > 0 ? canonicalPrimary : domainPrimary

  // Canonical self-identification blocks of the primary record itself (never related/cross-ref blocks):
  // 1) ClinicalTrials.gov v2 study record: protocolSection.identificationModule.nctId
  const ctIdent = rec.protocolSection?.identificationModule
  if (ctIdent && typeof ctIdent === 'object' && !Array.isArray(ctIdent)) {
    if (typeof ctIdent.nctId === 'string' && ctIdent.nctId.trim()) primary.push(ctIdent.nctId.trim())
    if (typeof ctIdent.orgStudyIdInfo?.id === 'string' && ctIdent.orgStudyIdInfo.id.trim()) primary.push(ctIdent.orgStudyIdInfo.id.trim())
  }
  // 2) UniProt / ClinVar self gene annotations on the primary entry itself: genes[].geneName.value / genes[].symbol
  if (Array.isArray(rec.genes) && (primary.length > 0 || rec.primaryAccession || rec.uniProtkbId || rec.accession || rec.uid || rec.sequence)) {
    for (const g of rec.genes) {
      if (!g || typeof g !== 'object') continue
      if (typeof g.geneName?.value === 'string' && g.geneName.value.trim()) primary.push(g.geneName.value.trim())
      if (typeof g.symbol === 'string' && g.symbol.trim()) primary.push(g.symbol.trim())
    }
  }

  return { primary, secondary }
}

// Numeric record ids are database-local. Only a ClinVar record endpoint or
// a bound ClinVar tool gives an otherwise unqualified uid its meaning.
function isClinvarEndpoint(url) {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname === 'eutils.ncbi.nlm.nih.gov' && u.searchParams.getAll('db').join() === 'clinvar' &&
      /^\/entrez\/eutils\/(?:esummary|efetch)\.fcgi$/.test(u.pathname)
  } catch { return false }
}

function collectClinvarText(text, ids) {
  // Match record headers, never a query URL or an arbitrary mention in prose.
  for (const [,id] of text.matchAll(/<VariationArchive\b[^>]*\bAccession=["']VCV0*([1-9]\d{0,11})(?:\.\d+)?["']/gi)) ids.add(id)
  const page = text.match(/^[ \t]*(?:ClinVar\s+(?:record|accession)|Accession(?:\s+ID)?)\s*[:#]?\s*VCV0*([1-9]\d{0,11})\b/im)
  if (page) ids.add(page[1])
}

/** Resolve the primary record or primary result collection from a settled JSON
 * tool result according to response envelope contracts, and extract ONLY the
 * primary record(s)' own identity fields. */
function extractStructuredIdentities(root, clinvar) {
  const primaryIdentities = []
  const secondaryIdentities = []
  const textBodies = []
  // A returned record is stronger evidence than a list of search hits or
  // mentions in prose. Only collect identifiers on the primary records.
  const recordIds = new Set()
  const collectRecord = record => {
    if (record.error || record.ok === false || record.success === false) return
    const accession = record.accession ?? record.vcv
    const vcv = typeof accession==='string' && /^VCV0*([1-9]\d{0,11})(?:\.\d+)?$/i.exec(accession)
    if (vcv) return recordIds.add(vcv[1])
    const id = record.clinvar_id ?? (clinvar ? record.variation_id ?? record.variationId ?? record.uid ?? record.id : null)
    if ((typeof id==='string' || Number.isSafeInteger(id)) && /^[1-9]\d{0,11}$/.test(id)) recordIds.add(String(id))
  }
  const seen = new WeakSet()

  const collectFromPrimaryCollection = (list, depth) => {
    for (const elem of list) {
      if (typeof elem === 'string' && elem.trim()) {
        primaryIdentities.push(elem.trim())
      } else if (typeof elem === 'number' && Number.isFinite(elem)) {
        primaryIdentities.push(String(elem))
      } else if (elem && typeof elem === 'object' && !Array.isArray(elem)) {
        const own = extractOwnRecordIdentities(elem)
        if (own.primary.length > 0 || own.secondary.length > 0) {
          collectRecord(elem)
          primaryIdentities.push(...own.primary)
          secondaryIdentities.push(...own.secondary)
        } else if (depth < 4) {
          // Allow single-level wrapper element inside a collection (e.g. [{ record: { id: ... } }]).
          resolveNode(elem, depth + 1)
        }
      }
    }
  }

  const resolveNode = (node, depth = 0) => {
    if (depth > 4 || node === null || node === undefined || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)

    if (Array.isArray(node)) {
      collectFromPrimaryCollection(node, depth)
      return
    }

    // Step 1: If this node itself directly owns primary identity fields, it IS the primary record.
    // Stop unwrapping immediately — never descend into relatedItem or any nested sub-objects.
    const own = extractOwnRecordIdentities(node)
    if (own.primary.length > 0) {
      collectRecord(node)
      primaryIdentities.push(...own.primary)
      secondaryIdentities.push(...own.secondary)
      // NCBI E-utilities esummary map: { uids: ["44762"], "44762": { uid, accession, title, genes } }
      if (Array.isArray(node.uids)) {
        for (const uid of node.uids) {
          const keyed = node[String(uid)]
          if (keyed && typeof keyed === 'object' && !Array.isArray(keyed)) {
            if (String(keyed.uid) === String(uid)) collectRecord(keyed)
            const subOwn = extractOwnRecordIdentities(keyed)
            primaryIdentities.push(...subOwn.primary)
            secondaryIdentities.push(...subOwn.secondary)
          }
        }
      }
      return
    }

    // Step 2: Transport container holding stringified JSON (e.g. med_http_query { url, body: "{...}" }).
    const byNormKey = new Map()
    for (const [rawKey, val] of Object.entries(node)) {
      const nk = normalizeFieldKey(rawKey)
      if (REQUEST_ECHO_KEYS.has(nk)) continue
      if (!byNormKey.has(nk)) byNormKey.set(nk, val)
    }

    for (const key of PARSEABLE_CONTAINER_KEYS) {
      const val = byNormKey.get(key)
      if (typeof val === 'string' && val.trim()) {
        const nestedJson = tryParseStructuredJson(val)
        if (nestedJson !== null) {
          resolveNode(nestedJson, depth + 1)
          if (primaryIdentities.length > 0 || secondaryIdentities.length > 0 || textBodies.length > 0) return
        } else if (TEXT_CONTAINER_KEYS.has(key)) {
          textBodies.push(val.trim())
        }
      }
    }

    // Step 3: Allowlisted singular primary-record envelope keys (in strict precedence).
    for (const key of ENVELOPE_RECORD_KEYS) {
      const val = byNormKey.get(key)
      if (val && typeof val === 'object') {
        resolveNode(val, depth + 1)
        if (primaryIdentities.length > 0 || secondaryIdentities.length > 0 || textBodies.length > 0) return
      }
    }

    // Step 4: Allowlisted primary-collection envelope keys.
    for (const key of ENVELOPE_COLLECTION_KEYS) {
      const val = byNormKey.get(key)
      if (Array.isArray(val)) {
        collectFromPrimaryCollection(val, depth + 1)
        if (primaryIdentities.length > 0 || secondaryIdentities.length > 0) return
      }
    }

    // Step 5: Direct secondary identity fields on the node itself (only if no primary record/identity found).
    if (own.secondary.length > 0) {
      secondaryIdentities.push(...own.secondary)
    }
  }

  resolveNode(root, 0)
  return { primaryIdentities, secondaryIdentities, textBodies, recordIds }
}

function tokenMatchesIdentity(value, subjectToken) {
  const val = String(value ?? '').trim()
  const tok = String(subjectToken ?? '').trim()
  if (!val || !tok) return false
  if (val.toLowerCase() === tok.toLowerCase()) return true
  if (tok.length >= 20 && /^[ACDEFGHIKLMNPQRSTVWY]+$/i.test(tok)) {
    return val.toLowerCase().includes(tok.toLowerCase())
  }
  const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, 'i').test(val)
}

function extractTaskSubjectTokens(task, evidenceSpec) {
  if (Array.isArray(evidenceSpec.requiredSubjects) && evidenceSpec.requiredSubjects.length > 0) {
    return evidenceSpec.requiredSubjects
  }
  const tokens = new Set()
  const addFromText = str => {
    if (typeof str !== 'string') return
    for (const m of str.matchAll(/\b(?:VCV\d{5,}|NCT\d{5,}|UPI[0-9A-F]{10}|rs\d{4,}|HGNC:\d+|PMID:\d+|PMC\d+|[A-Z][A-Z0-9]{1,15}(?:[-_][A-Z0-9]{1,16})+|[A-Z][0-9]{1,4}[A-Z])\b/g)) {
      tokens.add(m[0])
    }
    for (const m of str.matchAll(/[ACDEFGHIKLMNPQRSTVWY]{25,}/g)) {
      tokens.add(m[0].slice(0, 25))
    }
  }
  addFromText(task?.input)
  if (tokens.size === 0) {
    for (const check of task?.checks ?? []) {
      if (typeof check?.value === 'string' && check.value.trim().length >= 3 && !['true', 'false', 'yes', 'no', 'benign', 'pathogenic', 'completed'].includes(check.value.trim().toLowerCase())) {
        tokens.add(check.value.trim())
      }
    }
  }
  return [...tokens]
}

// Share the same explicit failure signals between live receipts and scoring.
// A successfully delivered error envelope is still a failed operation.
export function reportsFailure(result) {
  return Boolean(result && typeof result==='object' && !Array.isArray(result) &&
    (result.ok===false || result.success===false || result.status==='failed' ||
     result.status==='error' || typeof result.error==='string' && result.error.trim()))
}

export function isBusinessSuccess(call, settledResult) {
  if (call?.status !== 'completed') return false
  if (call?.dispatchDisposition === 'not-dispatched' || call?.dispatchDisposition === 'outcome-unknown' || call?.dispatchDisposition === 'failed') return false
  if (call?.isError === true || settledResult?.isError === true || settledResult?.meta?.truncated === true) return false
  if (call?.observation?.reportedOutcome === 'failure' || call?.observation?.reportedOutcome === 'unverified') return false
  if (call?.observation?.contentState === 'tool-error' || call?.observation?.contentState === 'challenge-page-suspected') return false
  const text = settledResult ? settledResult.text : (call?.privateEvidence?.resultText ?? (typeof call?.result === 'string' ? call.result : call?.result !== undefined ? JSON.stringify(call.result) : null))
  if (text !== null) {
    const trimmed = String(text).trim()
    if (!trimmed) return false
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (reportsFailure(parsed)) return false
        if (HTTP_API_TOOLS.has(call.name) && parsed.truncated === true) return false
      }
    } catch { /* non-JSON text body is acceptable */ }
  }
  return true
}

/** Verify that the SETTLED tool result itself corresponds to the frozen task
 * subject(s). Never accepts a call based on request arguments or echoed query
 * fields; when structured identity fields exist in a JSON result, strictly
 * verifies the frozen subject against those structured identity fields. */
function callCorrespondsToTask(call, settledResult, subjectTokens, requireResultMatch, pendingRecords, clinvarTool) {
  if (!requireResultMatch) return true
  const resultText = settledResult
    ? settledResult.text
    : (call?.privateEvidence?.resultText ?? (typeof call?.result === 'string' ? call.result : call?.result !== undefined ? JSON.stringify(call.result) : ''))
  const trimmed = String(resultText ?? '').trim()
  if (!trimmed) return false

  let parsed = tryParseStructuredJson(trimmed)
  if (parsed !== null) {
    // The built-in HTTP tool returns a transport envelope. Never count the
    // query URL, error bodies, or partial payloads as a retrieved record.
    const http = HTTP_API_TOOLS.has(call.name)
    const clinvar = clinvarTool || (http && pendingRecords.size > 0 && isClinvarEndpoint(parsed.finalUrl))
    if (http && (Object.hasOwn(parsed,'json') || Object.hasOwn(parsed,'text'))) {
      if (parsed.ok !== true || parsed.truncated === true || !Number.isInteger(parsed.status) || parsed.status < 200 || parsed.status >= 300) return false
      if (Object.hasOwn(parsed,'json')) {
        parsed = parsed.json
        if (!parsed || typeof parsed !== 'object' || parsed.error || parsed.result?.error || parsed.ok === false || parsed.success === false) return false
      } else {
        parsed = {text:parsed.text}
      }
    }
    const { primaryIdentities, secondaryIdentities, textBodies, recordIds } = extractStructuredIdentities(parsed,clinvar)
    if (pendingRecords.size) for (const text of textBodies) collectClinvarText(text,recordIds)
    const remaining = pendingRecords.size
    for (const id of recordIds) pendingRecords.delete(id)
    if (pendingRecords.size < remaining) return true
    if (!subjectTokens.length) {
      return primaryIdentities.length > 0 || secondaryIdentities.length > 0 || textBodies.length > 0
    }
    if (primaryIdentities.length > 0) {
      return primaryIdentities.some(val => subjectTokens.some(tok => tokenMatchesIdentity(val, tok)))
    }
    if (secondaryIdentities.length > 0) {
      return secondaryIdentities.some(val => subjectTokens.some(tok => tokenMatchesIdentity(val, tok)))
    }
    if (textBodies.length > 0) {
      return textBodies.some(body => subjectTokens.some(tok => tokenMatchesIdentity(body, tok)))
    }
    return false
  }

  if (pendingRecords.size) {
    const found=new Set()
    collectClinvarText(trimmed,found)
    const remaining=pendingRecords.size
    for (const id of found) pendingRecords.delete(id)
    if (pendingRecords.size < remaining) return true
  }
  if (!subjectTokens.length) return trimmed.length > 0
  return subjectTokens.some(tok => tokenMatchesIdentity(trimmed, tok))
}

/** Verify per-cell tool evidence against frozen contract requirements and native
 * call/settlement events. Closed-book tasks and legacy contracts without
 * task.toolEvidence retain original semantics (`required: false, passed: true`). */
export function evaluateCellToolEvidence({ task, contract, bundleEvidence, run, eventsPath } = {}) {
  const evidenceSpec = task?.toolEvidence
  if (!evidenceSpec || evidenceSpec.required !== true) {
    return {
      required: false,
      status: 'not-required',
      passed: true,
      reasons: [],
      requiredMinCalls: 0,
      qualifyingCallCount: 0,
      qualifyingTools: [],
      failedConnectionCount: 0,
      irrelevantCallCount: 0,
      failedBusinessCallCount: 0,
      unmatchedResultCallCount: 0,
      settlementVerified: true,
    }
  }
  const calls = Array.isArray(run?.toolCalls) ? run.toolCalls : []
  const eventLedger = readSettlementEvents(eventsPath)
  const bindings = contract?.capabilityBindings ?? null
  const requiredMinCalls = evidenceSpec.minCalls ?? 1
  const requiredMinDistinct = evidenceSpec.minDistinctTools ?? 1
  const requireResultMatch = evidenceSpec.requireResultMatch !== false
  const subjectTokens = extractTaskSubjectTokens(task, evidenceSpec)

  // Count distinct records in settled results, not requests. One batch may
  // cover several records. Retries of the same record cannot fill the gap.
  const pendingRecords = new Set(evidenceSpec.requiredRecords ?? [])
  const qualifyingTools = new Set()
  let qualifyingCallCount = 0
  let failedConnectionCount = 0
  let irrelevantCallCount = 0
  let failedBusinessCallCount = 0
  let unmatchedResultCallCount = 0
  let unsettledCallCount = 0

  for (const call of calls) {
    const name = String(call?.name ?? '')
    const callId = call?.callId
    if (name === 'medical_mcp_connect') {
      const connStatus = call?.observation?.connectionStatus
      if (call?.status !== 'completed' || (connStatus && connStatus !== 'ready')) {
        failedConnectionCount++
      }
      continue
    }
    const capability = classifyToolCapability(name, bundleEvidence, bindings)
    const allowed = isCallToolAllowed(name, capability, evidenceSpec, bindings, bundleEvidence)
    if (!allowed) {
      if (capability !== 'generic') irrelevantCallCount++
      continue
    }
    // Verify host allowlist for web/http-api tools when frozen on the task.
    if (Array.isArray(evidenceSpec.requiredHosts) && evidenceSpec.requiredHosts.length > 0 && (capability === 'http-api' || capability === 'web')) {
      const host = String(call?.observation?.sourceHost ?? '').toLowerCase()
      if (!host || !evidenceSpec.requiredHosts.includes(host)) {
        irrelevantCallCount++
        continue
      }
    }
    // Cross-check native dispatch & settlement events when eventsPath or sequence numbers are present.
    const settledCall = callId && eventLedger ? eventLedger.calls.get(callId) : null
    const settledResult = callId && eventLedger ? eventLedger.results.get(callId) : null
    if (eventLedger && eventLedger.eventCount > 0) {
      if (!settledCall || !settledResult || settledCall.name !== name || (Number.isInteger(settledCall.seq) && Number.isInteger(settledResult.seq) && settledResult.seq <= settledCall.seq)) {
        unsettledCallCount++
        continue
      }
    } else if (call?.settled === false || (Number.isInteger(call?.callSeq) && (!Number.isInteger(call?.resultSeq) || call.resultSeq <= call.callSeq))) {
      unsettledCallCount++
      continue
    }
    if (!isBusinessSuccess(call, settledResult)) {
      failedBusinessCallCount++
      continue
    }
    const clinvarTool = capability==='mcp' && bundleEvidence?.mcps?.some(m =>
      m.publicTools?.includes(name) && /(?:^|\/)clinvar[_-]record$/i.test(m.entryId))
    if (!callCorrespondsToTask(call, settledResult, subjectTokens, requireResultMatch, pendingRecords, clinvarTool)) {
      unmatchedResultCallCount++
      continue
    }
    qualifyingCallCount++
    qualifyingTools.add(name)
  }

  const reasons = []
  if (pendingRecords.size) reasons.push('incomplete-record-coverage')
  if (qualifyingCallCount < requiredMinCalls) {
    if (failedConnectionCount > 0 && qualifyingCallCount === 0) reasons.push('tool-connection-failed')
    if (failedBusinessCallCount > 0 && qualifyingCallCount === 0) reasons.push('tool-business-call-failed')
    if (unsettledCallCount > 0 && qualifyingCallCount === 0) reasons.push('tool-call-unsettled')
    if (unmatchedResultCallCount > 0 && qualifyingCallCount === 0) reasons.push('tool-result-does-not-correspond-to-task')
    if (irrelevantCallCount > 0 && qualifyingCallCount === 0) reasons.push('only-irrelevant-tool-calls')
    if (!reasons.length) reasons.push('insufficient-verified-domain-tool-calls')
  }
  if (qualifyingTools.size < requiredMinDistinct) {
    reasons.push('insufficient-distinct-verified-tools')
  }
  const passed = reasons.length === 0
  return {
    required: true,
    status: passed ? 'passed' : 'failed',
    passed,
    reasons,
    requiredMinCalls,
    qualifyingCallCount,
    qualifyingTools: [...qualifyingTools],
    failedConnectionCount,
    irrelevantCallCount,
    failedBusinessCallCount,
    unmatchedResultCallCount,
    settlementVerified: unsettledCallCount === 0,
  }
}

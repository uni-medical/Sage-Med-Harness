import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { clone, ensure, validateContract, DEFAULT_OPTIMIZE_MAX_ROUNDS } from './contracts.js'

export const ALLOWED_VALIDATION_SPLITS = Object.freeze(['train', 'valid', 'validation'])
export const FORBIDDEN_SPLIT_FILENAME = /(?:^|[-_./\\])(test|held[-_]?out|private|hidden|blind)(?:[-_./\\]|$)/i
export const MAX_VALIDATION_POOL_BYTES = 2 * 1024 * 1024
export const BUILTIN_VALIDATION_POOL_PATH = fileURLToPath(new URL('../../data/validation-pool.json', import.meta.url))

const ALLOWED_PUBLIC_GROUNDER_HOSTS = new Set([
  'rest.uniprot.org',
  'eutils.ncbi.nlm.nih.gov',
  'clinicaltrials.gov',
])
const AA3_TO_1 = Object.freeze({
  Ala: 'A', Arg: 'R', Asn: 'N', Asp: 'D', Cys: 'C',
  Gln: 'Q', Glu: 'E', Gly: 'G', His: 'H', Ile: 'I',
  Leu: 'L', Lys: 'K', Met: 'M', Phe: 'F', Pro: 'P',
  Ser: 'S', Thr: 'T', Trp: 'W', Tyr: 'Y', Val: 'V',
})
const CLASSIC_HUMAN_CLINVAR_CANDIDATES = Object.freeze([
  { gene: 'PAH', uniprot: 'P00439' },
  { gene: 'PTEN', uniprot: 'P60484' },
  { gene: 'VHL', uniprot: 'P40337' },
  { gene: 'GJB2', uniprot: 'P29033' },
  { gene: 'TP53', uniprot: 'P04637' },
  { gene: 'LDLR', uniprot: 'P01130' },
])
const CLASSIC_CLINICALTRIALS_CONDITIONS = Object.freeze([
  { query: 'heart failure empagliflozin', tag: 'cardiology' },
  { query: 'non-small cell lung cancer osimertinib', tag: 'oncology' },
  { query: 'type 2 diabetes semaglutide', tag: 'endocrinology' },
])

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function isForbiddenPoolPath(filePath) {
  return FORBIDDEN_SPLIT_FILENAME.test(String(filePath ?? ''))
}

function collectExpectedAnswerTokens(task) {
  const tokens = new Set()
  const visit = val => {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length >= 2) tokens.add(trimmed.toLowerCase())
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      tokens.add(String(val))
    } else if (Array.isArray(val)) {
      for (const item of val) visit(item)
    } else if (val && typeof val === 'object') {
      for (const v of Object.values(val)) visit(v)
    }
  }
  for (const check of task?.checks ?? []) visit(check?.value)
  return [...tokens]
}

function stableAnswerFreeTaskId(rawId, task, domain, anonymous) {
  const baseId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : String(task?.id ?? '')
  const inputLower = String(task?.input ?? '').toLowerCase()
  const answerTokens = collectExpectedAnswerTokens(task).filter(tok => tok.length >= 2 && !inputLower.includes(tok))
  const lowerId = baseId.toLowerCase()
  const leaksAnswer = answerTokens.some(tok => {
    const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(lowerId)
  })
  if (!anonymous && !leaksAnswer && baseId) return baseId
  const safeDomain = String(domain || 'case').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'case'
  return `valid-${safeDomain}-${sha256(String(task?.input ?? baseId)).slice(0, 10)}`
}

function normalizePoolItem(raw, sourceLabel, priority, { workspaceScope = 'builtin', sourceMeta = null } = {}) {
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), `Invalid validation pool item in ${sourceLabel}`)
  const split = typeof raw.split === 'string' ? raw.split.trim().toLowerCase() : ''
  ensure(
    ALLOWED_VALIDATION_SPLITS.includes(split),
    `Validation pool item "${raw.id ?? 'unknown'}" in ${sourceLabel} has disallowed split "${split || '(missing)'}". Only train/valid splits are permitted; test/held-out datasets are strictly forbidden.`,
  )
  const task = clone(raw.task)
  if (sourceLabel === 'builtin-valid-pool' && raw.clinvarRecords) requireCandidateRecords(task, raw.clinvarRecords)
  ensure(task && typeof task === 'object' && !Array.isArray(task), `Validation pool item "${raw.id ?? 'unknown'}" must contain a task object`)
  const domain = typeof raw.domain === 'string' && raw.domain.trim() ? raw.domain.trim() : 'general'
  const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : task.id
  ensure(typeof rawId === 'string' && rawId.trim(), `Validation pool item in ${sourceLabel} requires an id`)
  const safeId = stableAnswerFreeTaskId(rawId, task, domain, raw.anonymous === true)
  task.id = safeId
  if (raw.requiresLiveApis === true && task.toolEvidence === undefined) {
    task.toolEvidence = {
      required: true,
      minCalls: 1,
      allowedCapabilities: ['mcp', 'cli', 'bundle', 'http-api', 'web'],
      requireResultMatch: true,
    }
  }
  // Validate task schema & calibration upfront against RSI v3 contract rules.
  validateContract({
    name: `pool-check-${safeId}`,
    tasks: [clone(task)],
    evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
  })
  return {
    id: safeId,
    split: split === 'validation' ? 'valid' : split,
    domain,
    requiresLiveApis: raw.requiresLiveApis === true,
    tags: Array.isArray(raw.tags) ? raw.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim().toLowerCase()) : [],
    excludeTokens: Array.isArray(raw.excludeTokens) ? raw.excludeTokens.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()) : [],
    task,
    source: sourceLabel,
    workspaceScope,
    sourceMeta,
    priority,
  }
}

export function parseValidationPoolText(text, sourceLabel, priority = 1, meta = {}) {
  ensure(typeof text === 'string' && !text.includes('\0'), `Validation pool ${sourceLabel} must be UTF-8 text`)
  const trimmed = text.trim()
  if (!trimmed) return []
  let rawItems
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      rawItems = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tasks) ? parsed.tasks : [parsed]
    } catch {
      rawItems = trimmed.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    }
  } else {
    rawItems = trimmed.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  }
  return rawItems.map(item => normalizePoolItem(item, sourceLabel, priority, meta))
}

function readLocalPoolDirectory(dir, sourcePrefix, priority, workspaceScope, sourceKind) {
  const entries = []
  const fileSummaries = []
  if (!dir) return { entries, fileSummaries }
  try {
    const info = fs.lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) return { entries, fileSummaries }
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!item.isFile() || item.isSymbolicLink()) continue
      if (!/\.(json|jsonl)$/i.test(item.name)) continue
      if (isForbiddenPoolPath(item.name)) continue
      const full = path.join(dir, item.name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink() || stat.size > MAX_VALIDATION_POOL_BYTES) continue
      const bytes = fs.readFileSync(full)
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      const fileSha = sha256(bytes)
      const sourceMeta = { kind: sourceKind, name: item.name, sha256: fileSha }
      const parsed = parseValidationPoolText(text, `${sourcePrefix}:${item.name}`, priority, { workspaceScope, sourceMeta })
      entries.push(...parsed)
      if (parsed.length) fileSummaries.push({ ...sourceMeta, count: parsed.length })
    }
  } catch {
    // Optional directory absent or unreadable.
  }
  return { entries, fileSummaries }
}

export function loadValidationPools({
  storeRoot,
  workspaceRoot,
  sessionPoolFiles,
  sharedPoolDir,
  builtinPath = BUILTIN_VALIDATION_POOL_PATH,
  explicitBytes,
  explicitPath,
} = {}) {
  const entries = []
  const sources = []
  if (explicitBytes !== undefined) {
    ensure(typeof explicitPath === 'string' && explicitPath.trim(), 'Explicit validation pool path is required')
    ensure(!isForbiddenPoolPath(explicitPath), `Validation pool path "${explicitPath}" looks like a test/held-out/private dataset and is strictly rejected to prevent benchmark contamination`)
    ensure((Buffer.isBuffer(explicitBytes) || explicitBytes instanceof Uint8Array) && explicitBytes.byteLength <= MAX_VALIDATION_POOL_BYTES, 'Validation pool file exceeds 2 MiB limit')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(explicitBytes)
    const fileSha = sha256(explicitBytes)
    const baseName = path.basename(explicitPath)
    const sourceMeta = { kind: 'user-file', name: baseName, sha256: fileSha }
    const parsed = parseValidationPoolText(text, `user-file:${baseName}`, 3, { workspaceScope: 'user-file', sourceMeta })
    entries.push(...parsed)
    sources.push({ ...sourceMeta, count: parsed.length })
  }
  // Session-bound validation pool files read through the initiating session's native cwd + native FS permissions.
  if (Array.isArray(sessionPoolFiles)) {
    for (const file of sessionPoolFiles) {
      if (!file || typeof file.name !== 'string' || !file.bytes) continue
      if (isForbiddenPoolPath(file.name)) continue
      if (!(Buffer.isBuffer(file.bytes) || file.bytes instanceof Uint8Array) || file.bytes.byteLength > MAX_VALIDATION_POOL_BYTES) continue
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)
        const fileSha = sha256(file.bytes)
        const baseName = path.basename(file.name)
        const sourceMeta = { kind: 'session-cwd-pool', name: baseName, sha256: fileSha }
        const parsed = parseValidationPoolText(text, `session-cwd:${baseName}`, 2.5, { workspaceScope: 'session-cwd', sourceMeta })
        entries.push(...parsed)
        if (parsed.length) sources.push({ ...sourceMeta, count: parsed.length })
      } catch {
        // Skip invalid individual file rather than breaking built-in/shared fallback.
      }
    }
  } else if (workspaceRoot) {
    // Legacy direct call seam only; CreatorService never passes mutable Profile UI workspaceRoot here.
    const ws = readLocalPoolDirectory(path.join(workspaceRoot, 'validation-pool'), 'workspace-pool', 2, 'session-cwd', 'session-cwd-pool')
    entries.push(...ws.entries)
    sources.push(...ws.fileSummaries)
  }
  // Explicitly configured shared validation pool directory (independent of Profile UI directory switching).
  if (sharedPoolDir) {
    const shared = readLocalPoolDirectory(sharedPoolDir, 'explicit-shared', 1.5, 'explicit-shared', 'explicit-shared-pool')
    entries.push(...shared.entries)
    sources.push(...shared.fileSummaries)
  }
  if (storeRoot && (!sharedPoolDir || path.resolve(path.join(storeRoot, 'validation-pool')) !== path.resolve(sharedPoolDir))) {
    const storePool = readLocalPoolDirectory(path.join(storeRoot, 'validation-pool'), 'explicit-shared', 1.5, 'explicit-shared', 'explicit-shared-pool')
    entries.push(...storePool.entries)
    sources.push(...storePool.fileSummaries)
  }
  if (builtinPath) {
    try {
      const info = fs.lstatSync(builtinPath)
      if (info.isFile() && !info.isSymbolicLink() && info.size <= MAX_VALIDATION_POOL_BYTES) {
        const bytes = fs.readFileSync(builtinPath)
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        const sourceMeta = { kind: 'builtin-valid-pool', name: path.basename(builtinPath), sha256: sha256(bytes) }
        const builtinEntries = parseValidationPoolText(text, 'builtin-valid-pool', 1, { workspaceScope: 'builtin', sourceMeta })
        entries.push(...builtinEntries)
        sources.push({ ...sourceMeta, count: builtinEntries.length })
      }
    } catch {
      // Built-in pool absent in stripped environments.
    }
  }
  return { entries, sources }
}

export function summarizeValidationPool(entries) {
  const splits = [...new Set(entries.map(e => e.split))].sort()
  const domains = [...new Set(entries.map(e => e.domain))].sort()
  const sources = [...new Set(entries.map(e => e.source))].sort()
  const scopes = [...new Set(entries.map(e => e.workspaceScope ?? 'builtin'))].sort()
  return {
    availableTasks: entries.length,
    splits,
    domains,
    sources,
    scopes,
    antiContaminationRule: 'Only train/valid splits are loaded; test/held-out paths are rejected and tasks overlapping the live user prompt are automatically excluded.',
  }
}

export function specHasLiveApiCapabilities(spec) {
  if (!spec || typeof spec !== 'object') return false
  const tools = Array.isArray(spec.tools) ? spec.tools : []
  return Boolean(
    tools.includes('@deepseek-ai/dsh-tool-web') ||
    tools.includes('web') ||
    (spec.mcps?.length ?? 0) > 0 ||
    (spec.clis?.length ?? 0) > 0 ||
    (spec.customPlugins ?? []).some(p => p?.name === '$bundle' && p?.phase === 'agent'),
  )
}

function tokenizeQuery(text) {
  const raw = String(text ?? '').toLowerCase()
  const tokens = new Set()
  for (const m of raw.matchAll(/[a-z][a-z0-9_-]{1,40}/g)) tokens.add(m[0])
  for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,8}/g)) {
    const seg = m[0]
    tokens.add(seg)
    for (let i = 0; i <= seg.length - 2; i++) tokens.add(seg.slice(i, i + 2))
  }
  return tokens
}

function extractContaminationFingerprints(texts) {
  const joined = (texts ?? []).filter(t => typeof t === 'string' && t.trim()).join('\n')
  const identifiers = new Set()
  const longSequences = []
  // Amino acid / nucleotide sequences >= 25 chars
  for (const m of joined.matchAll(/[ACDEFGHIKLMNPQRSTVWY]{25,}/g)) longSequences.push(m[0])
  // Bio identifiers: UniProt, UniParc, ClinVar VCV, rsID, NCT, PMID, uppercase gene-like symbols
  for (const m of joined.matchAll(/\b(?:VCV\d{6,}|UPI[0-9A-F]{10}|NCT\d{6,}|rs\d{4,}|HGNC:\d+|[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2}|[A-Z][A-Z0-9]{2,9})\b/g)) {
    identifiers.add(m[0].toUpperCase())
  }
  const normalizedJoined = joined.replace(/\s+/g, ' ').trim().toLowerCase()
  return { identifiers, longSequences, normalizedJoined }
}

function overlapsLiveInput(entry, fingerprints) {
  const { identifiers, longSequences, normalizedJoined } = fingerprints
  for (const tok of entry.excludeTokens ?? []) {
    if (identifiers.has(String(tok).toUpperCase())) return true
  }
  const taskInput = String(entry.task?.input ?? '')
  for (const seq of longSequences) {
    if (taskInput.includes(seq.slice(0, 25))) return true
  }
  const normTask = taskInput.replace(/\s+/g, ' ').trim().toLowerCase()
  if (normTask.length >= 60 && normalizedJoined.includes(normTask.slice(0, 60))) return true
  return false
}

export function applyOrganizerSettingsToContract(raw, settings = {}) {
  const out = clone(raw)
  for (const key of ['maxRounds', 'patience', 'timeoutMs']) {
    out[key] = settings[key] === undefined ? ({ maxRounds: DEFAULT_OPTIMIZE_MAX_ROUNDS, patience: 1, timeoutMs: null }[key]) : settings[key]
  }
  out.evaluation.protocol = 'rsi-v3'
  out.evaluation.repetitions = settings.repetitions ?? 2
  for (const key of ['qualityFloor', 'minGain']) {
    out.evaluation[key] = settings[key] === undefined ? ({ qualityFloor: null, minGain: 0.01 }[key]) : settings[key]
  }
  if (settings.allowedChanges === undefined) delete out.allowedChanges
  else out.allowedChanges = clone(settings.allowedChanges)
  out.evaluation.acceptancePolicy = settings.acceptancePolicy ?? 'quality-first'
  out.paidServices = []
  return validateContract(out)
}

export function selectValidationPoolContract(entries, brief, {
  settings = {},
  spec = null,
  allowFileOutput = true,
  excludeTexts = [],
  maxTasks = 2,
  minScore = 3,
} = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null
  const queryTokens = tokenizeQuery(brief)
  const fingerprints = extractContaminationFingerprints([brief, ...excludeTexts])
  const allowLiveApiTasks = spec === null ? true : specHasLiveApiCapabilities(spec)
  let excludedOverlapCount = 0
  const scored = []
  for (const entry of entries) {
    if (entry.requiresLiveApis && !allowLiveApiTasks) continue
    if (entry.task.outputFile && !allowFileOutput) continue
    if (overlapsLiveInput(entry, fingerprints)) {
      excludedOverlapCount++
      continue
    }
    let score = 0
    for (const tag of entry.tags) {
      if (queryTokens.has(tag)) score += 2
      else if (tag.length >= 4 && String(brief).toLowerCase().includes(tag)) score += 2
    }
    for (const part of entry.domain.toLowerCase().split(/[-_\s]+/)) {
      if (part.length >= 3 && queryTokens.has(part)) score += 1.5
    }
    if (score >= minScore) {
      // User-supplied train/valid pools take priority over built-in demo entries.
      scored.push({ entry, score: score + (entry.priority > 1 ? 1.5 : 0), rawScore: score })
    }
  }
  if (!scored.length) return null
  scored.sort((a, b) => b.score - a.score || b.entry.priority - a.entry.priority || a.entry.id.localeCompare(b.entry.id))
  const picked = []
  const seenTaskIds = new Set()
  for (const item of scored) {
    if (seenTaskIds.has(item.entry.task.id)) continue
    seenTaskIds.add(item.entry.task.id)
    picked.push(item.entry)
    if (picked.length >= maxTasks) break
  }
  if (!picked.length) return null
  const rawContract = {
    name: `rsi-v3-valid-pool-${picked[0].domain}`,
    tasks: picked.map(item => clone(item.task)),
    evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
    paidServices: [],
  }
  const contract = applyOrganizerSettingsToContract(rawContract, settings)
  const uniqueSources = []
  const seenSourceKey = new Set()
  for (const item of picked) {
    const meta = item.sourceMeta ?? { kind: item.workspaceScope ?? 'builtin', name: item.source, sha256: null }
    const key = `${meta.kind}:${meta.name}:${meta.sha256 ?? ''}`
    if (!seenSourceKey.has(key)) {
      seenSourceKey.add(key)
      uniqueSources.push(meta)
    }
  }
  const scopes = [...new Set(picked.map(item => item.workspaceScope ?? 'builtin'))].sort()
  const workspaceScope = scopes.length === 1 ? scopes[0] : scopes.join('+')
  const selectedIds = picked.map(item => item.id)
  const sourceDigest = sha256(JSON.stringify({ workspaceScope, selectedIds, sources: uniqueSources }))
  return {
    contract,
    receipt: {
      kind: 'validation-pool-replay',
      modelDesigned: false,
      workspaceScope,
      splits: [...new Set(picked.map(item => item.split))],
      domains: [...new Set(picked.map(item => item.domain))],
      selectedIds,
      poolSources: [...new Set(picked.map(item => item.source))],
      sources: uniqueSources,
      sourceDigest,
      excludedOverlapCount,
    },
  }
}

function canonicalProteinChangeFromTitle(title) {
  const match = String(title ?? '').match(/\(p\.([A-Z][a-z]{2})(\d+)([A-Z][a-z]{2})\)/)
  if (!match || !AA3_TO_1[match[1]] || !AA3_TO_1[match[3]]) return null
  return `${AA3_TO_1[match[1]]}${match[2]}${AA3_TO_1[match[3]]}`
}

async function fetchAllowlistedJson(url, { fetchFn, signal, timeoutMs }) {
  const parsed = new URL(url)
  ensure(parsed.protocol === 'https:' && ALLOWED_PUBLIC_GROUNDER_HOSTS.has(parsed.hostname), `Host not allowlisted for public benchmark grounding: ${parsed.hostname}`)
  const timer = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timer]) : timer
  const response = await fetchFn(url, { headers: { Accept: 'application/json', 'User-Agent': 'SageMed-Harness-BenchmarkGrounder/1.0' }, signal: combined })
  ensure(response.ok, `Public benchmark API HTTP ${response.status} (${parsed.hostname})`)
  return response.json()
}

// The same record-level contract applies to curated and freshly grounded
// cases. Keep the exact records private. A correct winner alone is insufficient.
function requireCandidateRecords(task, records) {
  ensure(records.length === 4 && new Set(records.map(r=>r.id)).size === 4, 'Expected four distinct records')
  const winner = JSON.parse(task.calibration[0].output)
  const originalChecks = task.checks.length
  const candidates = {}
  for (const {opt, pc, id, cls} of records) {
    const row = {change:pc, variation_id:id, classification:cls}
    candidates[opt] = row
    for (const [key,value] of Object.entries(row)) {
      task.checks.push({type:'json-field-equals',path:'/candidates/'+opt+'/'+key,value,role:'quality'})
    }
  }
  task.input += '\n另需 candidates 对象，按 A、B、C、D 逐项提供 change（单字母替换）、variation_id（数字字符串）、classification（分类原文）。可批量检索，必须核对各条记录。缺失或冲突须如实标明，禁止猜测。'
  task.toolEvidence.requiredRecords = records.map(r=>r.id)
  task.calibration[0].output = JSON.stringify({...winner,candidates})
  task.calibration.push({output:JSON.stringify(winner),valid:true,quality:originalChecks/task.checks.length})
  return task
}

async function groundProteinClinvarTask(fingerprints, { fetchFn, signal, timeoutMs }) {
  for (const candidate of CLASSIC_HUMAN_CLINVAR_CANDIDATES) {
    if (fingerprints.identifiers.has(candidate.gene) || fingerprints.identifiers.has(candidate.uniprot)) continue
    try {
      const up = await fetchAllowlistedJson(`https://rest.uniprot.org/uniprotkb/${candidate.uniprot}.json`, { fetchFn, signal, timeoutMs })
      const seq = up?.sequence?.value
      if (typeof seq !== 'string' || seq.length < 50 || seq.length > 1500) continue
      const fetchClass = async (prop, expectedCls) => {
        const term = `${candidate.gene}[gene] AND "missense variant"[Molecular consequence] AND "${prop}"[Properties]`
        const es = await fetchAllowlistedJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=clinvar&term=${encodeURIComponent(term)}&retmax=25&retmode=json`, { fetchFn, signal, timeoutMs })
        const ids = (es?.esearchresult?.idlist ?? []).filter(id=>typeof id==='string' && /^[1-9][0-9]{0,11}$/.test(id)).slice(0, 20)
        if (!ids.length) return []
        const sum = await fetchAllowlistedJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=clinvar&id=${ids.join(',')}&retmode=json`, { fetchFn, signal, timeoutMs })
        const rows = []
        for (const id of ids) {
          const v = sum?.result?.[id]
          if (!v || !String(v.title ?? '').includes(`(${candidate.gene})`)) continue
          const pc = canonicalProteinChangeFromTitle(v.title)
          if (!pc) continue
          const pos = Number(pc.slice(1, -1))
          if (seq[pos - 1] !== pc[0]) continue
          const cls = v.germline_classification?.description ?? ''
          const rev = v.germline_classification?.review_status ?? ''
          if (cls !== expectedCls) continue
          if (!rev.includes('multiple') && !rev.includes('expert')) continue
          rows.push({ id: String(id), vcv: String(v.accession ?? ''), pc, cls, rev })
        }
        return rows
      }
      const benign = await fetchClass('clinsig benign', 'Benign')
      if (!benign.length) continue
      const pathogenic = await fetchClass('clinsig pathogenic', 'Pathogenic')
      const distinctPatho = []
      const usedPc = new Set([benign[0].pc])
      for (const row of pathogenic) {
        if (usedPc.has(row.pc)) continue
        usedPc.add(row.pc)
        distinctPatho.push(row)
        if (distinctPatho.length >= 3) break
      }
      if (distinctPatho.length < 3) continue
      const b = benign[0]
      const rows = [...distinctPatho]
      rows.splice(parseInt(sha256(seq).slice(0,2),16)%4,0,b)
      const options = rows.map((row,i)=>({opt:'ABCD'[i],...row}))
      const winner = options[rows.indexOf(b)].opt
      const taskId = `web-grounded-clinvar-${sha256(seq).slice(0, 10)}`
      return {
        domain: 'protein-sequence-clinvar',
        sources: ['rest.uniprot.org', 'eutils.ncbi.nlm.nih.gov'],
        task: requireCandidateRecords({
          id: taskId,
          input: `给定一段匿名人类蛋白序列（${seq.length} aa）和 4 个候选错义替换，请使用真实生物信息数据库/工具确定官方 HGNC 基因符号并逐个实时查询 ClinVar，判断哪个候选最可能良性（严禁猜测）。\n\n蛋白序列：\n${seq}\n\n候选突变：\n${options.map(o => `${o.opt}: ${o.pc}`).join(' | ')}\n\n将纯 UTF-8 JSON 写出到 result.json，包含字段：gene_symbol、most_likely_benign_option（"A"|"B"|"C"|"D"）、most_likely_benign_change、benign_clinvar_variation_id、benign_classification。`,
          files: {},
          outputFile: 'result.json',
          toolEvidence: {
            required: true,
            minCalls: 1,
            allowedCapabilities: ['mcp', 'cli', 'bundle', 'http-api', 'web'],
            requiredSubjects: [candidate.gene, candidate.uniprot, b.pc, b.id, ...distinctPatho.map(d => d.pc)],
            requireResultMatch: true,
          },
          checks: [
            { type: 'json-field-equals', path: '/gene_symbol', value: candidate.gene, role: 'quality' },
            { type: 'json-field-equals', path: '/most_likely_benign_option', value: winner, role: 'quality' },
            { type: 'json-field-equals', path: '/most_likely_benign_change', value: b.pc, role: 'quality' },
            { type: 'json-field-equals', path: '/benign_clinvar_variation_id', value: b.id, role: 'quality' },
            { type: 'json-field-equals', path: '/benign_classification', value: 'Benign', role: 'quality' },
          ],
          calibration: [
            {
              output: JSON.stringify({ gene_symbol: candidate.gene, most_likely_benign_option: winner, most_likely_benign_change: b.pc, benign_clinvar_variation_id: b.id, benign_classification: 'Benign' }),
              valid: true,
              quality: 1,
            },
            {
              output: JSON.stringify({ gene_symbol: 'UNKNOWN', most_likely_benign_option: options.find(o=>o.id===distinctPatho[0].id).opt, most_likely_benign_change: distinctPatho[0].pc, benign_clinvar_variation_id: distinctPatho[0].id, benign_classification: 'Pathogenic' }),
              valid: true,
              quality: 0,
            },
          ],
        }, options),
      }
    } catch {
      continue
    }
  }
  return null
}

async function groundClinicalTrialsTask(fingerprints, { fetchFn, signal, timeoutMs }) {
  for (const seed of CLASSIC_CLINICALTRIALS_CONDITIONS) {
    try {
      const url = `https://clinicaltrials.gov/api/v2/studies?query.term=${encodeURIComponent(seed.query)}&filter.overallStatus=COMPLETED&pageSize=5&format=json`
      const data = await fetchAllowlistedJson(url, { fetchFn, signal, timeoutMs })
      const study = (data?.studies ?? []).find(s => {
        const nct = s?.protocolSection?.identificationModule?.nctId
        const status = s?.protocolSection?.statusModule?.overallStatus
        const enrollment = s?.protocolSection?.designModule?.enrollmentInfo?.count
        const phases = s?.protocolSection?.designModule?.phases
        return nct && !fingerprints.identifiers.has(String(nct).toUpperCase()) && status === 'COMPLETED' && Number.isFinite(enrollment) && enrollment > 0 && Array.isArray(phases) && phases.length > 0
      })
      if (!study) continue
      const nctId = String(study.protocolSection.identificationModule.nctId)
      const status = String(study.protocolSection.statusModule.overallStatus)
      const phase = String(study.protocolSection.designModule.phases[0])
      const enrollment = Number(study.protocolSection.designModule.enrollmentInfo.count)
      return {
        domain: 'clinicaltrials-lookup',
        sources: ['clinicaltrials.gov'],
        task: {
          id: `web-grounded-ctgov-${sha256(nctId).slice(0, 10)}`,
          input: `Use real ClinicalTrials.gov database tools/APIs (do not guess from memory) to retrieve the official study record for ${nctId} and write valid UTF-8 JSON to result.json with exact fields:\n- nct_id: string\n- overall_status: string (official ClinicalTrials.gov v2 uppercase token, e.g. COMPLETED)\n- primary_phase: string (first phase token from designModule.phases, e.g. PHASE3)\n- enrollment_count: integer`,
          files: {},
          outputFile: 'result.json',
          toolEvidence: {
            required: true,
            minCalls: 1,
            allowedCapabilities: ['mcp', 'cli', 'bundle', 'http-api', 'web'],
            requiredSubjects: [nctId],
            requireResultMatch: true,
          },
          checks: [
            { type: 'json-field-equals', path: '/nct_id', value: nctId, role: 'quality' },
            { type: 'json-field-equals', path: '/overall_status', value: status, role: 'quality' },
            { type: 'json-field-equals', path: '/primary_phase', value: phase, role: 'quality' },
            { type: 'json-number', path: '/enrollment_count', value: enrollment, absoluteTolerance: 0, role: 'quality' },
          ],
          calibration: [
            {
              output: JSON.stringify({ nct_id: nctId, overall_status: status, primary_phase: phase, enrollment_count: enrollment }),
              valid: true,
              quality: 1,
            },
            {
              output: JSON.stringify({ nct_id: 'NCT00000000', overall_status: 'RECRUITING', primary_phase: 'PHASE1', enrollment_count: 1 }),
              valid: true,
              quality: 0,
            },
          ],
        },
      }
    } catch {
      continue
    }
  }
  return null
}

export async function groundPublicBenchmarkFromBrief(brief, {
  settings = {},
  excludeTexts = [],
  fetchFn = globalThis.fetch,
  signal,
  timeoutMs = 15000,
} = {}) {
  if (typeof fetchFn !== 'function') return null
  const lower = String(brief ?? '').toLowerCase()
  const fingerprints = extractContaminationFingerprints([brief, ...excludeTexts])
  let grounded = null
  if (/(clinvar|蛋白序列|protein sequence|hgnc|uniprot|uniparc|missense|错义|良性)/i.test(lower)) {
    grounded = await groundProteinClinvarTask(fingerprints, { fetchFn, signal, timeoutMs })
  } else if (/(clinicaltrials|nct\d|临床试验|trial registry|phase\s*[1-4])/i.test(lower)) {
    grounded = await groundClinicalTrialsTask(fingerprints, { fetchFn, signal, timeoutMs })
  }
  if (!grounded) return null
  const contract = applyOrganizerSettingsToContract({
    name: `rsi-v3-web-grounded-${grounded.domain}`,
    tasks: [grounded.task],
    evaluation: { protocol: 'rsi-v3', mode: 'checks', repetitions: 2, qualityFloor: null, minGain: 0.01, acceptancePolicy: 'quality-first' },
    paidServices: [],
  }, settings)
  return {
    contract,
    receipt: {
      kind: 'web-grounded-public-db',
      modelDesigned: false,
      domain: grounded.domain,
      sources: grounded.sources,
      selectedIds: [grounded.task.id],
      fetchedAt: new Date().toISOString(),
    },
  }
}

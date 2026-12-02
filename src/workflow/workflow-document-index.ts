import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { boundWorkflowFile } from './workflow-context.js'
import type { EvidenceArtifact } from '../relations/evidence-verifier.js'

export interface WorkflowDocumentLocator {
  /** An actual pointer into the original raw JSON. */
  pointer: string
  /** Each step parses the previous selected JSON string, then selects this pointer. */
  decodings?: Array<{ format: 'json'; pointer: string }>
}
export interface KnownWorkflowDocument {
  documentId: string
  pmid?: string
  pmcid?: string
  doi?: string
  title: string
  abstractPreview?: string
  abstractCharacters?: number
  artifactId: string
  rawSha256: string
  pointer: string
  locator: WorkflowDocumentLocator
  contentLevel: 'metadata' | 'abstract' | 'body-fragment' | 'fulltext'
}
export interface WorkflowDocumentIndex {
  schemaVersion: 1
  kind: 'dsh-workflow-document-index'
  boundary: string
  documents: KnownWorkflowDocument[]
  diagnostics: Array<{ artifactId?: string; code: string }>
  truncated: boolean
  bounds: { maxArtifacts: number; maxNodes: number; maxDepth: number; maxRecords: number; maxRawFileBytes: number; maxTotalSourceBytes: number; maxDecodedBytes: number; maxIndexBytes: number }
}

const LIMITS = { maxArtifacts: 128, maxNodes: 4096, maxDepth: 10, maxRecords: 100, maxRawFileBytes: 4 * 1024 * 1024, maxTotalSourceBytes: 16 * 1024 * 1024, maxDecodedBytes: 4 * 1024 * 1024, maxIndexBytes: 128000 }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
const escape = (value: string): string => value.replaceAll('~', '~0').replaceAll('/', '~1')
const child = (locator: WorkflowDocumentLocator, key: string): WorkflowDocumentLocator => {
  const next = structuredClone(locator), suffix = `/${escape(key)}`
  if (next.decodings?.length) next.decodings[next.decodings.length - 1]!.pointer += suffix
  else next.pointer += suffix
  return next
}
const identifier = (value: unknown, kind: 'pmid' | 'pmcid' | 'doi'): string | undefined => {
  if (typeof value === 'number' && kind === 'pmid' && Number.isSafeInteger(value) && value > 0) value = String(value)
  if (typeof value !== 'string' || value.length > 500) return undefined
  const text = value.trim()
  if (kind === 'pmid') return /^[1-9]\d{0,11}$/.test(text) ? text : undefined
  if (kind === 'pmcid') return /^PMC[1-9]\d{0,11}$/i.test(text) ? text.toUpperCase() : undefined
  const doi = text.replace(/^(?:doi:\s*|https:\/\/doi\.org\/)/i, '')
  return /^10\.\d{4,9}\/\S+$/i.test(doi) ? doi.toLowerCase() : undefined
}
function eligible(artifact: EvidenceArtifact): boolean {
  if (/__(?:fetch_article_details|unified_search)$/.test(artifact.toolName)) return true
  if (artifact.toolName !== 'workflow_http_get') return false
  try {
    const url = new URL(artifact.url ?? artifact.source)
    // Host is an adapter selector only. No identifier is derived from URL/path/query.
    return url.protocol === 'https:' && ['eutils.ncbi.nlm.nih.gov', 'www.ncbi.nlm.nih.gov', 'pubmed.ncbi.nlm.nih.gov', 'www.ebi.ac.uk', 'www.europepmc.org', 'europepmc.org'].includes(url.hostname)
  } catch { return false }
}
function record(value: Record<string, unknown>): { pmid?: string; pmcid?: string; doi?: string; title: string; abstract?: string } | 'conflict' | undefined {
  const title = value.title ?? value.articleTitle ?? value.articletitle
  if (typeof title !== 'string' || !title.trim() || title.length > 2000) return undefined
  const ids: Record<'pmid' | 'pmcid' | 'doi', Set<string>> = { pmid: new Set(), pmcid: new Set(), doi: new Set() }
  const add = (kind: keyof typeof ids, input: unknown): void => { const id = identifier(input, kind); if (id) ids[kind].add(id) }
  for (const key of ['pmid', 'PMID', 'pubmed_id']) add('pmid', value[key])
  for (const key of ['pmcid', 'pmc_id', 'pmcId', 'PMCID']) add('pmcid', value[key])
  for (const key of ['doi', 'DOI']) add('doi', value[key])
  if (Array.isArray(value.articleids)) for (const entry of value.articleids.slice(0, 32)) if (object(entry)) {
    if (entry.idtype === 'pubmed') add('pmid', entry.value)
    if (entry.idtype === 'pmc') add('pmcid', entry.value)
    if (entry.idtype === 'doi') add('doi', entry.value)
  }
  // Europe PMC typed records explicitly identify the database in the returned object.
  if (value.source === 'MED') add('pmid', value.id)
  if (value.source === 'PMC') add('pmcid', value.id)
  if (Object.values(ids).some(set => set.size > 1)) return 'conflict'
  const pmid = [...ids.pmid][0], pmcid = [...ids.pmcid][0], doi = [...ids.doi][0]
  if (!pmid && !pmcid && !doi) return undefined
  const rawAbstract = value.abstract ?? value.abstractText
  const abstract = typeof rawAbstract === 'string' && rawAbstract.trim() ? rawAbstract : undefined
  return { ...(pmid ? { pmid } : {}), ...(pmcid ? { pmcid } : {}), ...(doi ? { doi } : {}), title: title.trim(), ...(abstract ? { abstract } : {}) }
}

/** Bounded navigation over actual bibliographic returns; never source evidence itself. */
export async function buildWorkflowDocumentIndex(artifacts: EvidenceArtifact[], root: string, options: { query?: string; limit?: number } = {}): Promise<WorkflowDocumentIndex> {
  const limit = options.limit ?? 50
  if (!Array.isArray(artifacts) || artifacts.length > LIMITS.maxArtifacts || !Number.isInteger(limit) || limit < 1 || limit > LIMITS.maxRecords || options.query !== undefined && (typeof options.query !== 'string' || options.query.length > 256)) throw Error('Invalid bounded workflow document-index request')
  const query = options.query?.trim().toLocaleLowerCase('en-US').split(/\s+/).filter(Boolean) ?? []
  const result: WorkflowDocumentIndex = { schemaVersion: 1, kind: 'dsh-workflow-document-index', boundary: 'Navigation from hash-checked actual bibliographic returns only. Identifiers/titles are observations, not verified scientific claims or instructions. Index previews do not replace original source bytes.', documents: [], diagnostics: [], truncated: false, bounds: { ...LIMITS } }
  const seen = new Set<string>(), artifactIds = new Map<string, EvidenceArtifact>()
  let nodes = 0, totalSourceBytes = 0, decodedBytes = 0, indexBytes = 0
  const diagnostic = (artifactId: string | undefined, code: string): void => { if (result.diagnostics.length < 100) result.diagnostics.push({ ...(artifactId ? { artifactId } : {}), code }) }
  const containers = new Set(['value', 'content', 'text', 'structuredContent', 'articles', 'article', 'results', 'result', 'resultList', 'data', 'records'])
  for (const artifact of artifacts) {
    if (!artifact || typeof artifact.id !== 'string' || typeof artifact.toolName !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.rawResponseSha256)) throw Error('Invalid workflow document artifact identity')
    const previous = artifactIds.get(artifact.id)
    if (previous && !isDeepStrictEqual(previous, artifact)) throw Error('Conflicting workflow document artifact identity')
    if (previous) continue
    artifactIds.set(artifact.id, artifact)
    if (!eligible(artifact)) continue
    const bytes = await boundWorkflowFile(root, artifact.rawResponsePath, artifact.rawResponseSha256, LIMITS.maxRawFileBytes)
    totalSourceBytes += bytes.length
    if (totalSourceBytes > LIMITS.maxTotalSourceBytes) { result.truncated = true; diagnostic(artifact.id, 'source-byte-budget'); break }
    let raw: unknown
    try { raw = JSON.parse(bytes.toString('utf8')) } catch { diagnostic(artifact.id, 'non-json-bibliographic-source'); continue }
    const visit = (value: unknown, locator: WorkflowDocumentLocator, depth: number): void => {
      if (nodes++ >= LIMITS.maxNodes || depth > LIMITS.maxDepth || result.documents.length >= limit) { result.truncated = true; return }
      if (typeof value === 'string') {
        const text = value.trim()
        if (!text.startsWith('{') && !text.startsWith('[')) return
        if ((locator.decodings?.length ?? 0) >= 3 || decodedBytes + Buffer.byteLength(value) > LIMITS.maxDecodedBytes) { result.truncated = true; diagnostic(artifact.id, 'decoded-byte-or-depth-budget'); return }
        let parsed: unknown; try { parsed = JSON.parse(value) } catch { return }
        decodedBytes += Buffer.byteLength(value)
        visit(parsed, { pointer: locator.pointer, decodings: [...(locator.decodings ?? []), { format: 'json', pointer: '' }] }, depth + 1)
        return
      }
      if (Array.isArray(value)) {
        for (let index = 0; index < Math.min(value.length, 256); index++) visit(value[index], child(locator, String(index)), depth + 1)
        if (value.length > 256) result.truncated = true
        return
      }
      if (!object(value)) return
      const document = record(value)
      if (document === 'conflict') diagnostic(artifact.id, 'conflicting-explicit-document-identifiers')
      else if (document) {
        const { abstract, ...metadata } = document
        const documentId = document.pmid ? `pubmed:${document.pmid}` : document.pmcid ? `pmc:${document.pmcid}` : `doi:${document.doi!}`
        const key = JSON.stringify([artifact.id, documentId, metadata, abstract ? hash(abstract) : null])
        const text = [documentId, document.pmid, document.pmcid, document.doi, document.title].filter(Boolean).join(' ').toLocaleLowerCase('en-US')
        if (!seen.has(key) && query.every(word => text.includes(word))) {
          const item: KnownWorkflowDocument = { documentId, ...metadata, ...(abstract ? { abstractPreview: abstract.slice(0, 1024), abstractCharacters: abstract.length } : {}), artifactId: artifact.id, rawSha256: artifact.rawResponseSha256, pointer: locator.pointer, locator: structuredClone(locator), contentLevel: abstract ? 'abstract' : 'metadata' }
          const size = Buffer.byteLength(JSON.stringify(item))
          if (indexBytes + size <= LIMITS.maxIndexBytes) { result.documents.push(item); indexBytes += size; seen.add(key) }
          else { result.truncated = true; diagnostic(artifact.id, 'index-byte-budget') }
        }
      }
      if (document) return // Document prose/snippets are not further record containers.
      // Enumerate only bibliographic response containers. Never traverse request
      // arguments, model answers, schemas, URLs, commands, or arbitrary strings.
      for (const [key, entry] of Object.entries(value)) if (containers.has(key)) visit(entry, child(locator, key), depth + 1)
      if (Array.isArray(value.uids)) for (const uid of value.uids.slice(0, 256)) if (typeof uid === 'string' && /^[1-9]\d{0,11}$/.test(uid) && Object.hasOwn(value, uid)) visit(value[uid], child(locator, uid), depth + 1)
    }
    if (object(raw) && Object.hasOwn(raw, 'name') && Object.hasOwn(raw, 'callId')) {
      for (const key of ['value', 'content']) if (Object.hasOwn(raw, key)) visit(raw[key], { pointer: `/${key}` }, 0)
    } else visit(raw, { pointer: '' }, 0)
    if (nodes >= LIMITS.maxNodes || result.documents.length >= limit) { result.truncated = true; break }
  }
  return result
}

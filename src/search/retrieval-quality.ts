import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readIntakeFile} from '../entry/entry-intake-state.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import type {CapabilityRegistry} from '../relations/capability-registry.js'

export const RETRIEVAL_QUALITY_DIMENSIONS = ['safety_disclosure', 'completeness', 'static_executability', 'maintainability', 'cost'] as const
export const RETRIEVAL_QUALITY_MAX_BOOST = 0.02
export interface RetrievalQualityEntry {
  id: string; componentId: string; repository: string; revision: string
  scores: number[]
}
export interface RetrievalQualityArtifact {
  schemaVersion: 1; artifact: 'dsh-med-retrieval-quality-prior'; dimensions: string[]
  source: {repository: string; revision: string; cardsSha256: string; profilesSha256: string; unitsSha256: string; alignmentSha256: string; inputCardsSha256: string; inputCatalogSha256: string}
  entriesDigest: string; entries: RetrievalQualityEntry[]
}
export interface RetrievalQualityDiagnostics {
  status: 'not-loaded' | 'ready' | 'partial' | 'missing' | 'stale' | 'invalid'
  artifactDigest: string | null; bindingDigest: string
  registryIdentityDigest: string
  matchedEntries: number; missingEntries: number; staleEntries: number
  maxBoost: number; meaning: 'ordinal-material-metadata-only'
}
export interface RetrievalQualityState {
  entries: ReadonlyMap<string, {scores: number[]; mean: number; boost: number}>
  diagnostics: RetrievalQualityDiagnostics
}

const sha = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
const validText = (value: unknown, maximum = 1200): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameKeys = (value: Record<string, unknown>, keys: string[]): boolean => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
export const defaultRetrievalQualityPath = (): string => resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data/capabilities/retrieval-quality.json')

function state(status: RetrievalQualityDiagnostics['status'], registry: CapabilityRegistry, artifactDigest: string | null = null, entries: RetrievalQualityState['entries'] = new Map(), staleEntries = 0): RetrievalQualityState {
  const values = [...entries].sort(([a],[b])=>a.localeCompare(b)).map(([id, value]) => [id, value.scores])
  const registryIdentityDigest = snapshotDigest(registry.implementations.map(entry=>[entry.id,entry.type,entry.componentId,entry.source.repository,entry.source.revision,entry.selection,!!entry.userEntry]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))))
  const diagnostics: RetrievalQualityDiagnostics = {status, artifactDigest,
    registryIdentityDigest, bindingDigest: snapshotDigest({protocol: 'ordinal-material-quality-prior-v1', status, artifactDigest, registryIdentityDigest, values}),
    matchedEntries: entries.size, missingEntries: registry.implementations.length - entries.size, staleEntries,
    maxBoost: RETRIEVAL_QUALITY_MAX_BOOST, meaning: 'ordinal-material-metadata-only'}
  return {entries, diagnostics}
}

export function unloadedRetrievalQuality(registry: CapabilityRegistry): RetrievalQualityState {return state('not-loaded', registry)}

/** Public callers cannot accidentally reuse another source generation or an
 * edited score map. Recompute the bounded factor instead of trusting a boost. */
export function copyBoundRetrievalQuality(registry: CapabilityRegistry, quality?: RetrievalQualityState): RetrievalQualityState {
  if (!quality) return unloadedRetrievalQuality(registry)
  const artifactDigest = typeof quality.diagnostics?.artifactDigest === 'string' && /^[a-f0-9]{64}$/.test(quality.diagnostics.artifactDigest) ? quality.diagnostics.artifactDigest : null
  try {
    const diagnostic = quality.diagnostics, empty = state('not-loaded',registry)
    if (diagnostic.registryIdentityDigest !== empty.diagnostics.registryIdentityDigest) return state('stale',registry,artifactDigest,new Map(),quality.entries.size)
    assert(['not-loaded','ready','partial','missing','stale','invalid'].includes(diagnostic.status) && quality.entries instanceof Map && quality.entries.size <= 20000, 'invalid retrieval quality state')
    const allowed = new Set(registry.implementations.filter(entry=>!entry.userEntry).map(entry=>entry.id)), entries = new Map<string,{scores:number[];mean:number;boost:number}>()
    for (const [id,value] of quality.entries) {
      assert(allowed.has(id) && Array.isArray(value.scores) && value.scores.length===5 && value.scores.every((score:unknown)=>typeof score==='number'&&Number.isInteger(score)&&score>=1&&score<=5), 'invalid bound retrieval quality scores')
      const scores=[...value.scores] as number[],mean=scores.reduce((sum,score)=>sum+score,0)/5,boost=RETRIEVAL_QUALITY_MAX_BOOST*(mean-1)/4
      assert(value.mean===mean && value.boost===boost, 'retrieval quality state was modified')
      entries.set(id,{scores,mean,boost})
    }
    const copied=state(diagnostic.status,registry,artifactDigest,entries,diagnostic.staleEntries)
    assert(diagnostic.bindingDigest===copied.diagnostics.bindingDigest && diagnostic.matchedEntries===entries.size && diagnostic.missingEntries===copied.diagnostics.missingEntries && diagnostic.maxBoost===RETRIEVAL_QUALITY_MAX_BOOST && diagnostic.meaning==='ordinal-material-metadata-only', 'retrieval quality binding changed')
    return copied
  } catch {return state('invalid',registry,artifactDigest)}
}

/** The five ordinal documentation/interface/transparency scores are a bounded
 * material prior. They are not task correctness, clinical quality, API price,
 * runtime safety, or a replacement for capability relevance. */
export function bindRetrievalQuality(raw: unknown, registry: CapabilityRegistry, artifactDigest?: string): RetrievalQualityState {
  assert(record(raw) && sameKeys(raw, ['schemaVersion', 'artifact', 'dimensions', 'source', 'entriesDigest', 'entries']), 'invalid retrieval quality artifact')
  assert(raw.schemaVersion === 1 && raw.artifact === 'dsh-med-retrieval-quality-prior', 'invalid retrieval quality version')
  assert(JSON.stringify(raw.dimensions) === JSON.stringify(RETRIEVAL_QUALITY_DIMENSIONS), 'invalid retrieval quality dimensions')
  const source = raw.source
  assert(record(source) && sameKeys(source, ['repository', 'revision', 'cardsSha256', 'profilesSha256', 'unitsSha256', 'alignmentSha256', 'inputCardsSha256', 'inputCatalogSha256']), 'invalid retrieval quality provenance')
  assert(source.repository === 'uni-medical/awesome-dsh-med-plugin' && typeof source.revision === 'string' && /^[a-f0-9]{40}$/.test(source.revision), 'invalid retrieval quality source')
  for (const key of ['cardsSha256', 'profilesSha256', 'unitsSha256', 'alignmentSha256', 'inputCardsSha256', 'inputCatalogSha256']) assert(typeof source[key] === 'string' && /^[a-f0-9]{64}$/.test(source[key] as string), 'invalid retrieval quality source digest')
  assert(Array.isArray(raw.entries) && raw.entries.length <= 20000 && raw.entriesDigest === snapshotDigest(raw.entries), 'invalid retrieval quality records digest')
  const implementations = new Map(registry.implementations.map(entry => [entry.id, entry])), seen = new Set<string>()
  const entries = new Map<string, {scores: number[]; mean: number; boost: number}>()
  let staleEntries = 0
  for (const value of raw.entries) {
    assert(record(value) && sameKeys(value, ['id', 'componentId', 'repository', 'revision', 'scores']), 'invalid retrieval quality record')
    assert(validText(value.id) && validText(value.componentId) && validText(value.repository) && typeof value.revision === 'string' && /^[a-f0-9]{40}$/.test(value.revision), 'invalid retrieval quality identity')
    assert(!seen.has(value.id), 'duplicate retrieval quality identity'); seen.add(value.id)
    assert(Array.isArray(value.scores) && value.scores.length === 5 && value.scores.every(score => Number.isInteger(score) && score >= 1 && score <= 5), 'invalid retrieval quality ordinal scores')
    const current = implementations.get(value.id)
    if (!current || current.userEntry || current.componentId !== value.componentId || current.source.repository !== value.repository || current.source.revision !== value.revision) {staleEntries++; continue}
    const scores = [...value.scores] as number[], mean = scores.reduce((sum, score) => sum + score, 0) / scores.length
    entries.set(value.id, {scores, mean, boost: RETRIEVAL_QUALITY_MAX_BOOST * (mean - 1) / 4})
  }
  const status = entries.size === 0 && raw.entries.length > 0 ? 'stale' : entries.size === registry.implementations.length && staleEntries === 0 ? 'ready' : 'partial'
  return state(status, registry, artifactDigest ?? snapshotDigest(raw), entries, staleEntries)
}

/** Optional metadata can fail independently; it must never disable retrieval. */
export async function loadRetrievalQuality(registry: CapabilityRegistry, path = defaultRetrievalQualityPath()): Promise<RetrievalQualityState> {
  let artifactDigest: string | null = null
  try {
    const bytes = await readIntakeFile(path, true, 16 * 1024 * 1024)
    if (!bytes) return state('missing', registry)
    if (bytes.length > 16 * 1024 * 1024) return state('invalid', registry)
    artifactDigest = sha(bytes)
    return bindRetrievalQuality(JSON.parse(bytes.toString('utf8')), registry, artifactDigest)
  } catch {return state('invalid', registry, artifactDigest)}
}

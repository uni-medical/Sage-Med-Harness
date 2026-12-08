// LOCKED: false
import {nativeRegistry} from '../inventory/user-inventory.js'
import {verifyModelCandidateSelection} from '../dependencies/dependency-candidate-selection.js'
import {validateRegistryAncestors,type RegistryAncestor} from './capability-registry-extension.js'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { readDataText } from '../shared/data-file.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeCapabilities, type CapabilityRegistry, type CapabilityRelation, type CompositionBinding } from './capability-registry.js'
import { companionPlan, dependencyDigest, parseDependencyAnnotation, proposedDependencyId, visibleDependencyClaims, type DependencyBundle, type DependencyAnalysis, type ProposedDependency } from '../dependencies/dependency-inference.js'
import {verifyRetainedDependencyClaims,verifyRetainedDependencyBundleClaims,registerVerifiedReviewRegistries} from '../dependencies/retained-dependency-claims.js'
import { dependencyRequestDocumentsMatch } from '../dependencies/dependency-fragments.js'
import type { EcosystemUnitInventory } from '../ecosystem/ecosystem-extract.js'
import { parseEcosystemEntry, type EcosystemEntry } from '../ecosystem/ecosystem-entry.js'

export const evidenceTextDigest = (content: string): string => createHash('sha256').update(content, 'utf8').digest('hex')
export interface SourceSnapshot {
  id: string; repository: string; revision: string; sourceUrl: string; originalReferences: string[]; locator: string | null
  content: string; sha256: string; coverage: 'captured-text'; truncationRisk: boolean
}
export interface ModelArtifact { id: string; kind: 'prompt-text' | 'assistant-json'; sha256: string; content: string }
export interface RelationEvidenceStore {
  schemaVersion: 1; artifact: 'dsh-med-relation-evidence'; registryDigest: string; dependencyBundleDigest: string | null
  sourceSnapshots: SourceSnapshot[]; modelArtifacts: ModelArtifact[]
  registryAncestors?: RegistryAncestor[]
}
export interface EvidenceCheck { name: string; status: 'passed' | 'failed' | 'missing'; detail?: string }
export interface SourceCitation {
  snapshotId: string; sourceUrl: string; repository: string; revision: string; locator: string | null
  snapshotSha256: string; digestEncoding: 'raw-utf8'; quote: string; quoteSha256: string
  snapshotLocation: { startOffset: number; endOffset: number; startLine: number; endLine: number } | null
  upstreamLineRange: null; truncationRisk: boolean
}
export interface RelationEvidence {
  id: string; kind: string; from: string; to: string | null; generation: { method: string; rationale: string; condition: string | null }
  sourceCitations: SourceCitation[]; annotationReference: { artifact: string; sha256: string; semanticEntryId: string; task: string; capabilityId: string; contractDigest: string; upstreamSource: { repository: string; revision: string; reference: string } } | null
  modelProvenance: (DependencyAnalysis['provenance'] & { promptArtifactId: string; responseArtifactId: string; contextDigest: string }) | null
  checks: EvidenceCheck[]; integrityStatus: 'passed' | 'failed' | 'incomplete'; verifyCommand: string
  verificationScope: 'offline-artifact-integrity-only'; semanticSupport: 'unverified'; runtimeVerification: 'unverified'
}

export const modelEvidenceArtifact = (kind: ModelArtifact['kind'], content: string): ModelArtifact => {
  const sha256 = evidenceTextDigest(content)
  return { id: `model:${sha256}`, kind, sha256, content }
}
function sourceUrl(reference: string, locator: string | undefined, source: { repository: string; revision: string }): string {
  const prefix = `${source.repository}/blob/${source.revision}/`
  if (reference.toLowerCase().startsWith(prefix.toLowerCase())) return reference.split('#')[0]!
  const path = locator ?? reference
  if (/^(?:[\w.-]+\/)*[\w.-]+$/.test(path) && !path.split('/').includes('..')) return `${prefix}${path}`
  throw new Error(`source evidence has no pinned file locator: ${reference}`)
}

/** Capture existing source and model material. No upstream calls or model requests are made. */
export function buildRelationEvidenceStore(registry: CapabilityRegistry, bundle: DependencyBundle | undefined, units: EcosystemUnitInventory[], artifacts: ModelArtifact[], registryAncestors?:RegistryAncestor[]): RelationEvidenceStore {
  const snapshots = new Map<string, SourceSnapshot>()
  const capture = (reference: string, locator: string | undefined, content: string, source: { repository: string; revision: string }, risk: boolean): void => {
    const url = sourceUrl(reference, locator, source), sha256 = evidenceTextDigest(content), id = `src:${dependencyDigest([url, sha256]).slice(0, 40)}`
    const previous = snapshots.get(id)
    if (previous) { if (!previous.originalReferences.includes(reference)) previous.originalReferences.push(reference); return }
    snapshots.set(id, { id, repository: source.repository, revision: source.revision, sourceUrl: url, originalReferences: [reference], locator: locator ?? null,
      content, sha256, coverage: 'captured-text', truncationRisk: risk })
  }
  const facts = new Map<string, Array<{ unit: EcosystemUnitInventory; fact: EcosystemUnitInventory['facts'][number] }>>()
  for (const unit of units) for (const fact of unit.facts) facts.set(fact.source, [...(facts.get(fact.source) ?? []), { unit, fact }])
  const needed = [...registry.relations.filter(r => r.type !== 'provides').map(r => r.evidence), ...registry.bindings.flatMap(b => b.evidence)]
  for (const evidence of needed) {
    const found = facts.get(evidence.source)?.find(x => evidenceTextDigest(x.fact.content) === evidence.contentSha256 && x.fact.content.includes(evidence.quote))
    if (!found) throw new Error(`missing captured source or quotation: ${evidence.source}`)
    capture(evidence.source, found.fact.locator, found.fact.content, found.unit.source, Buffer.byteLength(found.fact.content) >= 4000)
  }
  for (const analysis of bundle?.analyses ?? []) for (const doc of analysis.context.documents) capture(doc.source, doc.locator ?? undefined, doc.content, analysis.context.entry.source, doc.truncated)
  const requiredModels = new Set(bundle?.analyses.flatMap(a => [a.provenance.promptSha256, a.provenance.responseSha256,
    ...(a.provenance.discovery ? [a.provenance.discovery.promptSha256, a.provenance.discovery.responseSha256] : []), ...(a.provenance.candidateSelection?.rounds.flatMap(r=>[r.provenance.promptSha256,r.provenance.responseSha256])??[]),
    ...(a.publication?.claims.flatMap(w=>[w.inputRef,w.resultRef,w.recordRef,w.stateRef])??[])]) ?? [])
  const modelArtifacts = [...new Map(artifacts.filter(a => requiredModels.has(a.sha256)).map(a => [a.id, a])).values()].sort((a, b) => a.id.localeCompare(b.id))
  for (const sha of requiredModels) if (!modelArtifacts.some(a => a.sha256 === sha)) throw new Error(`missing model generation artifact: ${sha}`)
  const store: RelationEvidenceStore = { schemaVersion: 1, artifact: 'dsh-med-relation-evidence', registryDigest: dependencyDigest(registry), dependencyBundleDigest: bundle ? dependencyDigest(bundle) : null,
    sourceSnapshots: [...snapshots.values()].map(s => ({ ...s, originalReferences: s.originalReferences.sort() })).sort((a, b) => a.id.localeCompare(b.id)), modelArtifacts,...(registryAncestors?{registryAncestors}:{}) }
  return parseRelationEvidenceStore(store, registry, bundle)
}

export function parseRelationEvidenceStore(raw: unknown, registry: CapabilityRegistry, bundle: DependencyBundle | undefined): RelationEvidenceStore {
  if (!raw || typeof raw !== 'object') throw new Error('invalid relation evidence store')
  const s = raw as RelationEvidenceStore
  if (s.schemaVersion !== 1 || s.artifact !== 'dsh-med-relation-evidence' || s.registryDigest !== dependencyDigest(registry) || s.dependencyBundleDigest !== (bundle ? dependencyDigest(bundle) : null)) throw new Error('stale relation evidence store; rebuild against current registry and dependency bundle')
  if (!Array.isArray(s.sourceSnapshots) || !Array.isArray(s.modelArtifacts)) throw new Error('invalid evidence archive arrays')
  const ids = new Set<string>()
  for (const snapshot of s.sourceSnapshots) {
    if (!snapshot || typeof snapshot.content !== 'string' || typeof snapshot.sourceUrl !== 'string' || typeof snapshot.repository !== 'string' || !/^[a-f0-9]{40}$/.test(snapshot.revision) || !snapshot.sourceUrl.toLowerCase().startsWith(`${snapshot.repository}/blob/${snapshot.revision}/`.toLowerCase()) || snapshot.sha256 !== evidenceTextDigest(snapshot.content) || snapshot.id !== `src:${dependencyDigest([snapshot.sourceUrl, snapshot.sha256]).slice(0, 40)}` || snapshot.coverage !== 'captured-text' || typeof snapshot.truncationRisk !== 'boolean' || !Array.isArray(snapshot.originalReferences) || !snapshot.originalReferences.every(x => typeof x === 'string') || !snapshot.originalReferences.length || ids.has(snapshot.id)) throw new Error('invalid or tampered source snapshot')
    ids.add(snapshot.id)
  }
  for (const artifact of s.modelArtifacts) {
    if (!artifact || !['prompt-text', 'assistant-json'].includes(artifact.kind) || typeof artifact.content !== 'string' || artifact.sha256 !== evidenceTextDigest(artifact.content) || artifact.id !== `model:${artifact.sha256}` || ids.has(artifact.id)) throw new Error('invalid or tampered model artifact')
    ids.add(artifact.id)
  }
  registerVerifiedReviewRegistries(s,validateRegistryAncestors(s.registryAncestors,registry))
  verifyRetainedDependencyBundleClaims(s,bundle?.analyses??[])
  return s
}
export const defaultRelationEvidencePath = (): string => resolve(dirname(dirname(fileURLToPath(import.meta.url))), '../data/capabilities/evidence.json')
export async function loadRelationEvidenceStore(registry: CapabilityRegistry, bundle: DependencyBundle | undefined, path = defaultRelationEvidencePath()): Promise<RelationEvidenceStore | undefined> {
  let content: string
  try { content = await readDataText(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  return parseRelationEvidenceStore(JSON.parse(content), nativeRegistry(registry), bundle)
}

function citation(snapshot: SourceSnapshot, quote: string, selectedOffset?: number): SourceCitation {
  const startOffset = selectedOffset === undefined ? snapshot.content.indexOf(quote)
    : snapshot.content.slice(selectedOffset, selectedOffset + quote.length) === quote ? selectedOffset : -1
  const endOffset = startOffset + quote.length
  return { snapshotId: snapshot.id, sourceUrl: snapshot.sourceUrl, repository: snapshot.repository, revision: snapshot.revision, locator: snapshot.locator,
    snapshotSha256: snapshot.sha256, digestEncoding: 'raw-utf8', quote, quoteSha256: evidenceTextDigest(quote),
    snapshotLocation: startOffset < 0 ? null : { startOffset, endOffset, startLine: snapshot.content.slice(0, startOffset).split('\n').length, endLine: snapshot.content.slice(0, endOffset).split('\n').length },
    upstreamLineRange: null, truncationRisk: snapshot.truncationRisk }
}
const status = (checks: EvidenceCheck[]): RelationEvidence['integrityStatus'] => checks.some(x => x.status === 'failed') ? 'failed' : checks.some(x => x.status === 'missing') ? 'incomplete' : 'passed'
function finish(proof: Omit<RelationEvidence, 'integrityStatus' | 'verificationScope' | 'semanticSupport' | 'runtimeVerification' | 'verifyCommand'>): RelationEvidence {
  return { ...proof, integrityStatus: status(proof.checks), verifyCommand: `dsh-med evidence '${proof.id}' --json`, verificationScope: 'offline-artifact-integrity-only', semanticSupport: 'unverified', runtimeVerification: 'unverified' }
}
function sourceProof(evidence: Array<{ source: string; contentSha256: string; quote: string }>, store: RelationEvidenceStore | undefined) {
  const sourceCitations: SourceCitation[] = [], checks: EvidenceCheck[] = []
  for (const e of evidence) {
    const snapshot = store?.sourceSnapshots.find(s => s.originalReferences.includes(e.source) && s.sha256 === e.contentSha256)
    if (!snapshot) { checks.push({ name: 'captured-source', status: 'missing', detail: e.source }); continue }
    const c = citation(snapshot, e.quote); sourceCitations.push(c)
    checks.push({ name: 'source-quotation-and-digest', status: c.snapshotLocation ? 'passed' : 'failed', detail: snapshot.id })
  }
  return { sourceCitations, checks }
}

export function relationEvidence(registry: CapabilityRegistry, store: RelationEvidenceStore | undefined, relation: CapabilityRelation): RelationEvidence {
  if (relation.evidence.kind === 'user-declaration') {
    const declaration = registry.userInventory?.declarations.find(row => row.id === relation.id)
    const passed = declaration && evidenceTextDigest(declaration.content) === declaration.sha256 && declaration.sha256 === relation.evidence.contentSha256 && declaration.content.includes(relation.evidence.quote)
    return finish({id: relation.id, kind: 'user-declared-relation', from: relation.from, to: relation.to,
      generation: {method: 'user-inventory-declaration', rationale: 'User-supplied declaration and captured content; independent source review and execution remain unverified.', condition: relation.condition},
      sourceCitations: [], annotationReference: null, modelProvenance: null, checks: [{name: 'user-declaration-content-and-quote', status: passed ? 'passed' : 'failed', ...(declaration ? {detail: declaration.source} : {})}]})
  }
  if (relation.type === 'provides') {
    const capability = registry.capabilities.find(c => c.id === relation.to)!, owner = registry.implementations.find(i => i.id === relation.from)!
    return finish({ id: relation.id, kind: 'standardized-capability-claim', from: relation.from, to: relation.to,
      generation: { method: 'standardization-projection', rationale: 'Capability fields were projected from a standardized annotation; they are not a verbatim upstream quotation.', condition: null }, sourceCitations: [],
      annotationReference: { artifact: 'data/standardization/entries.jsonl', sha256: registry.semanticsSha256, semanticEntryId: owner.semanticId, task: capability.task, capabilityId: capability.id, contractDigest: capability.contractDigest, upstreamSource: { ...owner.source, reference: relation.evidence.source } },
      modelProvenance: null, checks: [{ name: 'standardization-row-and-contract', status: 'missing', detail: 'Run the evidence command to check the local annotation file. Upstream semantic support remains unverified.' }] })
  }
  return finish({ id: relation.id, kind: 'source-declared-relation', from: relation.from, to: relation.to,
    generation: { method: relation.evidence.kind, rationale: relation.type === 'requires' ? 'Task-scoped source-reviewed dependency rule.' : 'Explicit source reference matched to a unique same-repository, same-revision Tool.', condition: relation.condition },
    ...sourceProof([relation.evidence], store), annotationReference: null, modelProvenance: null })
}
export function bindingEvidence(store: RelationEvidenceStore | undefined, binding: CompositionBinding): RelationEvidence {
  return finish({ id: binding.id, kind: 'source-reviewed-field-mapping', from: binding.from, to: binding.to,
    generation: { method: 'static-source-reviewed', rationale: JSON.stringify({ mappings: binding.mappings, externalInputs: binding.externalInputs, optionalInputs: binding.optionalInputs, fromContractDigest: binding.fromContractDigest, toContractDigest: binding.toContractDigest }), condition: 'Subject to task inputs, preconditions and runtime verification.' },
    ...sourceProof(binding.evidence, store), annotationReference: null, modelProvenance: null })
}

export function dependencyEvidence(store: RelationEvidenceStore | undefined, analysis: DependencyAnalysis, dependency: ProposedDependency): RelationEvidence {
  const sourceCitations: SourceCitation[] = [], checks: EvidenceCheck[] = []
  if (analysis.publication) {
    try {
      if (!store || !visibleDependencyClaims(analysis).some(d => proposedDependencyId(analysis,d) === proposedDependencyId(analysis,dependency))) throw Error('claim is quarantined')
      verifyRetainedDependencyClaims(store,analysis)
      checks.push({name:'independent-retained-claim-publication',status:'passed'})
    } catch (error) { checks.push({name:'independent-retained-claim-publication',status:'failed',detail:error instanceof Error?error.message:String(error)}) }
  }
  for (const e of dependency.evidence) {
    const doc = analysis.context.documents.find(d => d.id === e.documentId)!
    const snapshot = store?.sourceSnapshots.find(s => s.originalReferences.includes(doc.source) && s.sha256 === evidenceTextDigest(doc.content))
    if (!snapshot) { checks.push({ name: 'captured-source', status: 'missing', detail: doc.source }); continue }
    const c = citation(snapshot, e.quote, e.selection?.start); sourceCitations.push(c)
    checks.push({ name: 'source-quotation-and-digest', status: c.snapshotLocation ? 'passed' : 'failed', detail: snapshot.id })
  }
  const p = analysis.provenance, prompt = store?.modelArtifacts.find(x => x.kind === 'prompt-text' && x.sha256 === p.promptSha256), response = store?.modelArtifacts.find(x => x.kind === 'assistant-json' && x.sha256 === p.responseSha256)
  checks.push({ name: 'model-prompt-and-response-digests', status: prompt && response ? 'passed' : 'missing' })
  if (prompt && response) {
    try {
      const parsed = parseDependencyAnnotation(JSON.parse(response.content), analysis.context)
      checks.push({ name: 'accepted-response-matches-annotation', status: dependencyDigest(parsed) === dependencyDigest(analysis.annotation) ? 'passed' : 'failed' })
      const match = prompt.content.match(/\nENTRY: ([^\n]+)\nDOCUMENTS: ([^\n]+)\nCANDIDATES: ([^\n]+)\n/)
      const requestMatches = match && dependencyDigest(JSON.parse(match[1]!)) === dependencyDigest(analysis.context.entry)
        && dependencyRequestDocumentsMatch(JSON.parse(match[2]!), analysis.context.documents)
        && dependencyDigest(JSON.parse(match[3]!)) === dependencyDigest(analysis.context.candidates)
      checks.push({ name: 'model-request-matches-source-context', status: requestMatches ? 'passed' : 'failed' })
    } catch { checks.push({ name: 'accepted-model-artifact-content', status: 'failed' }) }
  }
  if (p.discovery) {
    const dp = store?.modelArtifacts.find(x => x.kind === 'prompt-text' && x.sha256 === p.discovery!.promptSha256)
    const dr = store?.modelArtifacts.find(x => x.kind === 'assistant-json' && x.sha256 === p.discovery!.responseSha256)
    checks.push({ name: 'discovery-model-artifacts', status: dp && dr ? 'passed' : 'missing' })
    if (dp && dr && prompt) {
      try {
        const discovery = parseDependencyAnnotation(JSON.parse(dr.content), { ...analysis.context, candidates: [] })
        const input = dp.content.match(/\nENTRY: ([^\n]+)\nDOCUMENTS: ([^\n]+)\nCANDIDATES: ([^\n]+)\n/)
        const passedContext = input && dependencyDigest(JSON.parse(input[1]!)) === dependencyDigest(analysis.context.entry)
          && dependencyRequestDocumentsMatch(JSON.parse(input[2]!), analysis.context.documents)
          && dependencyDigest(JSON.parse(input[3]!)) === dependencyDigest([])
        const output = prompt.content.match(/\nDISCOVERY_JSON: ([^\n]+)\n/)
        checks.push({ name: 'discovery-request-and-matching-handoff', status: passedContext && output && dependencyDigest(JSON.parse(output[1]!)) === dependencyDigest(discovery) ? 'passed' : 'failed' })
      } catch { checks.push({ name: 'discovery-model-artifact-content', status: 'failed' }) }
    }
  }
  if (p.candidateSelection) {
    try { if (!store) throw new Error('missing candidate selection evidence store'); verifyModelCandidateSelection(store, analysis); checks.push({ name: 'model-selected-candidate-trace', status: 'passed' }) }
    catch (error) { checks.push({ name: 'model-selected-candidate-trace', status: 'failed', detail: error instanceof Error ? error.message : String(error) }) }
  }
  return finish({ id: proposedDependencyId(analysis, dependency), kind: dependency.relation === 'contains' || dependency.relation === 'exposes' ? 'llm-proposed-resource-membership' : 'llm-proposed-dependency', from: analysis.context.entry.id, to: dependency.targetId,
    generation: { method: analysis.publication?.claims.some(w=>w.proposalId===proposedDependencyId(analysis,dependency)&&w.protocol==='source-recommendation-v1')?'source-recommended-optional-companion':`llm-${dependency.basis}`, rationale: dependency.reason, condition: dependency.condition }, sourceCitations, checks, annotationReference: null,
    modelProvenance: { ...p, promptArtifactId: `model:${p.promptSha256}`, responseArtifactId: `model:${p.responseSha256}`, contextDigest: analysis.contextDigest } })
}

export function compositionEvidence(registry: CapabilityRegistry, store: RelationEvidenceStore | undefined, result: ReturnType<typeof composeCapabilities>) {
  return result.connections.map(c => {
    const claims = registry.relations.filter(r => r.type === 'provides' && (r.to === c.from || r.to === c.to)).map(r => relationEvidence(registry, store, r))
    return { from: c.from, to: c.to, decision: c.contractStatus,
      method: 'Exact standardized I/O type/format comparison; explicit field binding when available. No semantic entailment or execution inferred.',
      claimEvidence: claims, bindingEvidence: c.binding ? bindingEvidence(store, c.binding) : null,
      missingChecks: c.missingChecks, verifyCommand: `dsh-med evidence '${c.from}' '${c.to}' --json`, semanticSupport: 'unverified', runtimeVerification: 'unverified' }
  })
}

export function withCompanionEvidence(registry: CapabilityRegistry, bundle: DependencyBundle | undefined, store: RelationEvidenceStore | undefined, plan: ReturnType<typeof companionPlan>) {
  const analysis = bundle?.analyses.find(a => a.context.entry.id === plan.entry.id)
  const originals = new Map(analysis ? visibleDependencyClaims(analysis).map(d => [proposedDependencyId(analysis, d), d]) : [])
  return { ...plan,
    declaredRelations: plan.declaredRelations.map(r => ({ ...r, evidenceTrace: relationEvidence(registry, store, r) })),
    proposedDependencies: plan.proposedDependencies.map(d => ({ ...d, evidenceTrace: analysis && originals.has(d.id) ? dependencyEvidence(store, analysis, originals.get(d.id)!) : null })) }
}

/** Only validates local captured artifacts. Fresh upstream retrieval and semantic review are separate. */
export async function verifyRelationEvidence(registry: CapabilityRegistry, bundle: DependencyBundle | undefined, store: RelationEvidenceStore | undefined, id: string, standardizationPath = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '../data/standardization/entries.jsonl')) {
  const relation = registry.relations.find(r => r.id === id), binding = registry.bindings.find(b => b.id === id)
  let proof: RelationEvidence | undefined = relation ? relationEvidence(registry, store, relation) : binding ? bindingEvidence(store, binding) : undefined
  if (!proof) for (const analysis of bundle?.analyses ?? []) {
    const d = visibleDependencyClaims(analysis).find(x => proposedDependencyId(analysis, x) === id)
    if (d) { proof = dependencyEvidence(store, analysis, d); break }
  }
  if (!proof) throw new Error(`unknown relation evidence ID: ${id}`)
  let standardizationRecord: unknown = null
  if (proof.annotationReference) {
    const ref = proof.annotationReference, raw = await readFile(standardizationPath, 'utf8')
    const sameFile = evidenceTextDigest(raw) === ref.sha256
    const row = sameFile ? raw.split(/\r?\n/).filter(x => x.trim()).map(x => JSON.parse(x) as { id?: string }).find(x => x.id === ref.semanticEntryId) : undefined
    const annotation: EcosystemEntry | undefined = row ? parseEcosystemEntry(row) : undefined
    standardizationRecord = row ?? null
    const c = registry.capabilities.find(x => x.id === ref.capabilityId)!
    const sameContract = annotation?.capabilities.some(x => dependencyDigest({ domain: x.domain, subdomain: x.subdomain, task: x.task, inputs: x.inputs, outputs: x.outputs, database: x.dataSources }) === c.contractDigest)
    proof.checks = [{ name: 'standardization-file-digest', status: sameFile ? 'passed' : 'failed' }, { name: 'standardization-row-and-contract', status: sameContract ? 'passed' : 'failed' }]
    proof.integrityStatus = status(proof.checks)
  }
  const snapshotIds = new Set(proof.sourceCitations.map(c => c.snapshotId)), modelIds = new Set(proof.modelProvenance ? [proof.modelProvenance.promptArtifactId, proof.modelProvenance.responseArtifactId,
    ...(proof.modelProvenance.discovery ? [`model:${proof.modelProvenance.discovery.promptSha256}`, `model:${proof.modelProvenance.discovery.responseSha256}`] : []),
    ...(proof.modelProvenance.candidateSelection?.rounds.flatMap(r => [`model:${r.provenance.promptSha256}`, `model:${r.provenance.responseSha256}`]) ?? [])] : [])
  return { ...proof, standardizationRecord, snapshots: store?.sourceSnapshots.filter(s => snapshotIds.has(s.id)) ?? [], modelArtifacts: store?.modelArtifacts.filter(a => modelIds.has(a.id)) ?? [],
    upstreamAuthenticity: 'captured-source-only; fresh upstream verification not performed',
    verificationNextSteps: ['Review whether quoted source entails the proposed dependency and task condition.', 'Verify selected tools and configuration in the intended DSH Profile.', 'Run a fixed-input pair experiment with independent result assertions.'] }
}

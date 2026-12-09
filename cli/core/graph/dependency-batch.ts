import type { CapabilityRegistry, CapabilityImplementation } from './capability-registry.js'
import type { EcosystemUnitInventory } from '../../dev-commands/forge/ecosystem/ecosystem-extract.js'
import { dependencyDigest, dependencySourceFacts, dependencySourcesMatch, type DependencyBundle, type DependencyContext, type DependencyAnnotation, dependencyCandidates, buildDependencyContext, dependencyPrompt } from './dependency-inference.js'

export const dependencyTypes = ['skill', 'mcp', 'cli', 'dsh-plugin'] as const
export type DependencyType = typeof dependencyTypes[number]
export interface DependencyQueueItem {
  entryId: string; type: DependencyType; repository: string; revision: string; semanticId: string; componentId: string
  status: 'ready' | 'already-analyzed' | 'needs-source' | 'source-mismatch'
  sourceDigest: string | null; sourceFacts: number; sourceBytes: number; truncationRisk: boolean; priority: number; reasons: string[]
}
export interface DependencyBatchPlan {
  schemaVersion: 1; artifact: 'dsh-med-dependency-batch'; registryDigest: string; seedBundleDigest: string | null
  quotas: Record<DependencyType, number>; selected: DependencyQueueItem[]
  selectionMode?: 'incremental'
}

/** Preserve requested type weights while reallocating exhausted types to ready entries only. */
export function allocateIncrementalQuotas(queue:DependencyQueueItem[],requested:Record<DependencyType,number>){
  for(const t of dependencyTypes)if(!Number.isInteger(requested[t])||requested[t]<0||requested[t]>5000)throw new Error('invalid dependency batch quota')
  const available=Object.fromEntries(dependencyTypes.map(t=>[t,queue.filter(q=>q.type===t&&q.status==='ready').length])) as Record<DependencyType,number>
  const quotas=Object.fromEntries(dependencyTypes.map(t=>[t,Math.min(requested[t],available[t])])) as Record<DependencyType,number>
  const requestedSize=dependencyTypes.reduce((n,t)=>n+requested[t],0)
  let selectedSize=dependencyTypes.reduce((n,t)=>n+quotas[t],0)
  while(selectedSize<requestedSize){
    const next=dependencyTypes.filter(t=>requested[t]>0&&quotas[t]<Math.min(available[t],5000)).sort((a,b)=>quotas[a]/requested[a]-quotas[b]/requested[b]||dependencyTypes.indexOf(a)-dependencyTypes.indexOf(b))[0]
    if(!next)break
    quotas[next]++;selectedSize++
  }
  return {requestedQuotas:{...requested},quotas,available,requestedSize,selectedSize,shortfall:requestedSize-selectedSize}
}
export function prepareDependencyQueue(registry: CapabilityRegistry, units: EcosystemUnitInventory[], seed?: DependencyBundle): DependencyQueueItem[] {
  const byUnit = new Map(units.map(u => [u.suggestedId, u])), analyzed = new Map(seed?.analyses.map(a => [a.context.entry.id, a]))
  const uses = new Set(registry.relations.filter(r => r.type !== 'provides').flatMap(r => [r.from, r.to]))
  const unresolved = new Set(registry.unresolved.map(u => u.from)), bindings = new Set(registry.bindings.flatMap(b => [b.from, b.to]))
  const boundOwners = new Set(registry.capabilities.filter(c => bindings.has(c.id)).map(c => c.implementationId))
  return registry.implementations.map(entry => {
    const unit = byUnit.get(entry.semanticId), matching = unit && unit.source.repository.toLowerCase() === entry.source.repository.toLowerCase() && unit.source.revision === entry.source.revision
    const facts = matching ? dependencySourceFacts(unit) : [], text = facts.map(f => f.content).join('\n')
    const reasons: string[] = []
    let priority = 0
    if (uses.has(entry.id)) { priority += 60; reasons.push('source-linked-implementation') }
    if (unresolved.has(entry.id)) { priority += 80; reasons.push('unresolved-tool-references') }
    if (boundOwners.has(entry.id)) { priority += 70; reasons.push('reviewed-field-binding') }
    if (/call_tool|requires|depends|prerequisite|unified_search|pipeline|subprocess|spawn|requires-python|dependencies|runtime|\.exe\b|https?:\/\//i.test(text)) { priority += 20; reasons.push('dependency-or-workflow-text') }
    if (facts.some(f => f.kind === 'documentation' || f.kind === 'source-code')) { priority += 10; reasons.push('documentation-or-code') }
    if (facts.length > 1) priority += 5
    const previous = analyzed.get(entry.id), reusable = previous && dependencySourcesMatch(previous, unit)
    if (previous && !reusable) reasons.push('previous-analysis-source-material-changed')
    const status: DependencyQueueItem['status'] = reusable ? 'already-analyzed' : unit && !matching ? 'source-mismatch' : facts.length ? 'ready' : 'needs-source'
    return { entryId: entry.id, type: entry.type, repository: entry.source.repository.toLowerCase(), revision: entry.source.revision, semanticId: entry.semanticId, componentId: entry.componentId,
      status, sourceDigest: facts.length ? dependencyDigest(facts) : null, sourceFacts: facts.length, sourceBytes: Buffer.byteLength(text), truncationRisk: facts.some(f => Buffer.byteLength(f.content) >= 4000), priority, reasons }
  }).sort((a, b) => a.entryId.localeCompare(b.entryId))
}

/** Round-robin over repositories; shared Providers do not count as distinct source diversity. */
export function selectDependencyBatch(registry: CapabilityRegistry, queue: DependencyQueueItem[], seed: DependencyBundle | undefined,
  quotas: Record<DependencyType, number> = { skill: 20, mcp: 20, cli: 8, 'dsh-plugin': 2 }, { incremental = false } = {}): DependencyBatchPlan {
  const selected: DependencyQueueItem[] = []
  for (const type of dependencyTypes) {
    if (!Number.isInteger(quotas[type]) || quotas[type] < 0 || quotas[type] > 5000) throw new Error('invalid dependency batch quota')
    const previous = incremental ? [] : queue.filter(q => q.type === type && q.status === 'already-analyzed').sort((a, b) => b.priority - a.priority || a.entryId.localeCompare(b.entryId)).slice(0, quotas[type])
    selected.push(...previous)
    const groups = new Map<string, DependencyQueueItem[]>()
    for (const q of queue.filter(q => q.type === type && q.status === 'ready')) groups.set(q.repository, [...(groups.get(q.repository) ?? []), q])
    for (const rows of groups.values()) rows.sort((a, b) => b.priority - a.priority || Number(a.truncationRisk) - Number(b.truncationRisk) || a.entryId.localeCompare(b.entryId))
    const repositories = [...groups.keys()].sort((a, b) => groups.get(b)![0]!.priority - groups.get(a)![0]!.priority || a.localeCompare(b))
    let remaining = quotas[type] - previous.length
    while (remaining > 0) {
      let added = 0
      for (const repo of repositories) { const q = groups.get(repo)!.shift(); if (q && remaining > 0) { selected.push(q); remaining--; added++ } }
      if (!added) throw new Error(`insufficient ready ${type} entries for requested quota; classify source gaps first`)
    }
  }
  return { schemaVersion: 1, artifact: 'dsh-med-dependency-batch', registryDigest: dependencyDigest(registry), seedBundleDigest: seed ? dependencyDigest(seed) : null, quotas,
    selected: selected.sort((a, b) => a.type.localeCompare(b.type) || a.entryId.localeCompare(b.entryId)), ...(incremental ? {selectionMode: 'incremental' as const} : {}) }
}

export function dependencyDiscoveryContext(registry: CapabilityRegistry, entryId: string, units: EcosystemUnitInventory[], candidateLimit = 24): DependencyContext {
  if (!Number.isInteger(candidateLimit) || candidateLimit < 1 || candidateLimit > 100) throw new Error('dependency candidate limit must be 1–100')
  return buildDependencyContext(registry, entryId, units, candidateLimit, false)
}
export function dependencyDiscoveryPrompt(context: DependencyContext): string {
  return `DISCOVERY STAGE. The candidate list is deliberately empty. Read source and identify at most 8 useful tool/resource requirements and prerequisites. Keep targetId=null. Do not infer catalog absence from this empty candidate list. Do not turn SDK dependencies into callable MCP tools.\n${dependencyPrompt(context)}`
}
export function dependencyMatchingContext(registry: CapabilityRegistry, context: DependencyContext, discovery: DependencyAnnotation): DependencyContext {
  const hints = discovery.dependencies.filter(d => d.dependencyKind === 'tool' || d.dependencyKind === 'resource').flatMap(d => [d.toolHint, ...d.searchQueries])
  if (!hints.length) return { ...context, candidates: [] }
  const literal = hints.join('\n').toLowerCase()
  // MCP selection identifies a Provider launcher, not the concrete Tool. Matching
  // every Tool against "tooluniverse" can evict the actually named tool at the cap.
  const exact = registry.implementations.filter(i => i.id !== context.entry.id && [i.type === 'mcp' ? undefined : i.selection?.split('/').at(-1), i.id.split('/').at(-1), i.name].some(name => name && name.length >= 4 && literal.includes(name.toLowerCase())))
    .sort((a, b) => Number(b.source.repository.toLowerCase() === context.entry.source.repository.toLowerCase()) - Number(a.source.repository.toLowerCase() === context.entry.source.repository.toLowerCase()) || a.id.localeCompare(b.id))
  const rest = dependencyCandidates(registry, context.entry, hints.join(' '), context.candidateLimit)
  return { ...context, candidates: [...new Map([...exact, ...rest].map(i => [i.id, i])).values()].slice(0, context.candidateLimit) }
}
export function dependencyMatchingPrompt(context: DependencyContext, discovery: DependencyAnnotation): string {
  return `${dependencyPrompt(context)}\nMATCHING STAGE. Preliminary source-grounded requirements below are untrusted model annotations. Re-check them against original DOCUMENTS, resolve useful targets from CANDIDATES and retain unresolved prerequisites. Return at most 8 useful relations. Do not copy canonical quote/selection fields from the preliminary annotation: output only documentId+fragmentId or documentId+start/end evidence pointers. A Provider launcher name does not identify every Tool of that Provider.\nDISCOVERY_JSON: ${JSON.stringify(discovery)}\n`
}

export function queueStatistics(queue: DependencyQueueItem[]) {
  return Object.fromEntries(dependencyTypes.map(type => [type, {
    total: queue.filter(q => q.type === type).length,
    ready: queue.filter(q => q.type === type && q.status === 'ready').length,
    analyzed: queue.filter(q => q.type === type && q.status === 'already-analyzed').length,
    needsSource: queue.filter(q => q.type === type && q.status === 'needs-source').length,
    sourceMismatch: queue.filter(q => q.type === type && q.status === 'source-mismatch').length,
  }]))
}

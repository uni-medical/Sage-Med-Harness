// LOCKED: false
import {parseEntryHarness, type EntryHarness} from '../../commands/create/entry-harness.js'
import { createHash } from 'node:crypto'
import {applyRegistryEdits} from '../catalog/entry-edit-policy.js'
import { readFile } from 'node:fs/promises'
import { readDataBytes, readDataText } from '../shared/data-file.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CatalogUnitEntry } from '../catalog/entry-index.js'
import type { EcosystemEntry, SemanticDataType } from '../../dev-commands/forge/ecosystem/ecosystem-entry.js'
import type { EcosystemUnitInventory } from '../../dev-commands/forge/ecosystem/ecosystem-extract.js'
import { matchStandardizedEntries } from '../../commands/search/local-search-index.js'
import { explicitPlannedScope } from '../../dev-commands/forge/ecosystem/ecosystem-semantic-quality.js'
import { expandSearchQuery } from '../../commands/search/search-query.js'
import { stableJson } from '../shared/stable-json.js'
import { PACKAGE_ROOT, REPO_PATHS, repoPath } from '../shared/paths.js'
import { checkInterfaceConnection, type InterfaceContractStore } from './interface-contracts.js'

const digest = (value: unknown): string => createHash('sha256').update(stableJson(value)).digest('hex')
const repositoryKey = (value: string): string => value.toLowerCase().replace(/\.git\/?$/, '').replace(/\/$/, '')
function pythonFunction(content:string,name:string):string|undefined{
  const lines=content.split(/\r?\n/),start=lines.findIndex(line=>new RegExp(`^\\s*def ${name}\\(`).test(line))
  if(start<0)return undefined
  const indentation=lines[start]!.match(/^\s*/)![0].length;let end=start+1
  while(end<lines.length){const line=lines[end]!;if(line.trim()&&line.match(/^\s*/)![0].length<=indentation)break;end++}
  return lines.slice(start,end).join('\n')
}
export interface CapabilityImplementation {
  harness?: EntryHarness
  /** User-side content binding; a 64-digit local version is never a Git revision. */
  userEntry?: {stableId: string; version: string; paperAdmission?: string}
  /** Read-only sibling generated_components projection; never a writable user-inventory entry. */
  generatedEntry?: {snapshotId: string; paperNumber: number; targetId: string; version: string; specFile: string; inputFile: string}
  /** Read-only runtime_controls paper mechanism snapshot; artifacts/ is absent so it is never installable or editable here. */
  runtimeControlEntry?: {
    snapshotId: string; version: string; admissionReportSha256: string
    source: {kind: 'literature'; number: number; label: string; title: string; url: string; pdf_sha256: string}
    locator: {definition_file: string; manifest: string}
    evidence: {admission_version: number; status: string; checked_at: string; report: string; report_sha256: string; independent_policy: string; independent_policy_sha256: string; native_session_replay: boolean}
    artifactsIncluded: false
  }
  id: string; semanticId: string; type: CatalogUnitEntry['type']; name: string; description: string; tags: string[]
  source: { repository: string; revision: string }; componentId: string; selection: string | null
  callable: boolean; planned: boolean; capabilities: string[]
}
export interface CapabilityRecord {
  id: string; implementationId: string; domain: string; subdomain: string; task: string
  inputs: SemanticDataType[]; outputs: SemanticDataType[]; database: string[]; contractDigest: string
}
/** A task can have several interfaces. Only ambiguous task names require
 * a contract digest in the ID. Identical claims still collide and fail validation. */
export function capabilityIdentity(entry: CatalogUnitEntry, claims: readonly {task: string}[]) {
  const seen = new Set<string>(), overloaded = new Set<string>()
  for (const {task} of claims) {
    if (seen.has(task)) overloaded.add(task)
    seen.add(task)
  }
  const source = [entry.id, entry.type, repositoryKey(entry.source.repository), entry.source.revision,
    entry.componentId, entry.selection ?? null, entry.sourceName ?? entry.name]
  return (task: string, contractDigest: string) => 'cap:' + digest(overloaded.has(task)
    ? [...source, task, contractDigest] : [...source, task]).slice(0, 40)
}
export interface CapabilityRelation {
  id: string; type: 'provides' | 'uses' | 'requires'; from: string; to: string
  evidence: { kind: 'standardized-claim' | 'declared-tool-call' | 'documented-tool-reference' | 'reviewed-task-requirement' | 'user-declaration';
    source: string; contentSha256: string; locator: string | null; quote: string }
  condition: string | null; observed: false
}
export interface CapabilityRegistry {
  runtimeEntries?: {entryIds: string[]; digest: string; baseDigest: string; intakeIds?: string[]}
  userInventory?: {path: string; digest: string; scope?: 'formal' | 'all'; entryIds: string[]; nativeDigest: string; declarations: Array<{id: string; source: string; content: string; sha256: string}>}
  generatedComponents?: {path: string; digest: string; snapshotId: string; entryIds: string[]; nativeDigest: string}
  runtimeControls?: {inventoryPath: string; relationsPath: string; inventoryDigest: string; relationsDigest: string; snapshotId: string; entryIds: string[]; nativeDigest: string}
  /** Local, version-bound discovery policy; never a source or trust assertion. */
  searchExcludedEntryIds?: string[]
  entryEditDigest?: string
  schemaVersion: 1; artifact: 'dsh-med-capability-registry'; productIndexSha256: string; semanticsSha256: string
  implementations: CapabilityImplementation[]; capabilities: CapabilityRecord[]; relations: CapabilityRelation[]
  unresolved: Array<{ from: string; tool: string; source: string; reason: string }>
  bindings: CompositionBinding[]
}
export interface CompositionBinding {
  id: string; from: string; to: string; fromContractDigest: string; toContractDigest: string
  mappings: Array<{ outputPath: string; inputArgument: string }>; externalInputs: string[]; optionalInputs: string[]
  source: { repository: string; revision: string }; evidence: Array<{ source: string; contentSha256: string; quote: string }>
  verification: 'static-source-reviewed'; runtimeVerified: false
}
interface Digests { productIndexSha256: string; semanticsSha256: string }

/** Build version-bound claims and conservative same-repository tool references. Never infer cross-provider bindings. */
export function buildCapabilityRegistry(products: CatalogUnitEntry[], semantics: EcosystemEntry[], units: EcosystemUnitInventory[], hashes: Digests): CapabilityRegistry {
  const matches = matchStandardizedEntries(products, semantics)
  const byUnit = new Map(units.map(u => [u.suggestedId, u]))
  const implementations: CapabilityImplementation[] = [], capabilities: CapabilityRecord[] = [], relations: CapabilityRelation[] = []
  const unresolved: CapabilityRegistry['unresolved'] = []
  const tools = new Map<string, CatalogUnitEntry[]>()
  for (const p of products.filter(p => p.type === 'mcp')) {
    const key = `${repositoryKey(p.source.repository)}\0${p.source.revision}\0${p.sourceName ?? p.name}`
    tools.set(key, [...(tools.get(key) ?? []), p])
  }
  const relate = (type: CapabilityRelation['type'], from: string, to: string, evidence: CapabilityRelation['evidence'], condition: string | null = null): void => {
    const id = `rel:${digest([type, from, to, evidence.source, condition]).slice(0, 40)}`
    if (!relations.some(r => r.id === id)) relations.push({ id, type, from, to, evidence, condition, observed: false })
  }
  for (const p of products) {
    const s = matches.get(p.id)
    if (s === undefined) throw new Error(`missing standardized Entry: ${p.id}`)
    const unit = byUnit.get(s.id)
    if (unit !== undefined && (repositoryKey(unit.source.repository) !== repositoryKey(p.source.repository) || unit.source.revision !== p.source.revision)) throw new Error(`source revision mismatch: ${p.id}`)
    if (s.mechanismRole !== undefined && (p.harness?.role !== s.mechanismRole || unit?.mechanismRole !== s.mechanismRole)) throw new Error(`source mechanism role mismatch: ${p.id}`)
    const implementation: CapabilityImplementation = { id: p.id, semanticId: s.id, type: p.type, name: s.name, description: s.description, tags: s.tags,
      source: p.source, componentId: p.componentId, selection: p.selection ?? null, callable: s.callable,
      ...(s.mechanismRole === undefined ? {} : { harness: p.harness! }),
      planned: explicitPlannedScope(unit?.facts ?? []) !== undefined || /\bplanned (?:workflow|implementation|search method)\b|\bnot yet implemented\b/i.test(s.description), capabilities: [] }
    const identify = capabilityIdentity(p, s.capabilities)
    for (const c of s.capabilities) {
      const contract = { domain: c.domain, subdomain: c.subdomain, task: c.task, inputs: c.inputs, outputs: c.outputs, database: c.dataSources }
      const contractDigest = digest(contract), id = identify(c.task, contractDigest)
      implementation.capabilities.push(id)
      capabilities.push({ id, implementationId: p.id, ...contract, contractDigest })
      relate('provides', p.id, id, { kind: 'standardized-claim', source: s.sourceRef, contentSha256: contractDigest, locator: null, quote: c.task })
    }
    implementations.push(implementation)
    if (p.type !== 'skill' || unit === undefined) continue
    for (const fact of unit.facts) {
      const references = new Map<string, { position: number; kind: CapabilityRelation['evidence']['kind'] }>()
      for (const match of fact.content.matchAll(/\bcall_tool\s*\(\s*["']([A-Za-z0-9_.-]+)["']/g)) references.set(match[1]!, { position: match.index, kind: 'declared-tool-call' })
      if (fact.kind === 'documentation') {
        for (const match of fact.content.matchAll(/^\s*\|\s*\*{0,2}`([A-Za-z0-9_.-]+)`/gm)) references.set(match[1]!, { position: match.index, kind: 'documented-tool-reference' })
        for (const match of fact.content.matchAll(/^\s*([A-Za-z][A-Za-z0-9_]+)\s+\{/gm)) references.set(match[1]!, { position: match.index, kind: 'declared-tool-call' })
      }
      for (const [tool, reference] of references) {
        const targets = tools.get(`${repositoryKey(p.source.repository)}\0${p.source.revision}\0${tool}`) ?? []
        if (targets.length !== 1) {
          // Ignore ordinary table labels; keep explicit calls as unresolved declarations.
          if (reference.kind === 'declared-tool-call') unresolved.push({ from: p.id, tool, source: fact.source, reason: targets.length ? 'ambiguous-tool-at-fixed-source' : 'no-exact-tool-in-same-repository-and-revision' })
          continue
        }
        const quote = fact.content.slice(Math.max(0, reference.position - 60), reference.position + 250)
        const evidence = { kind: reference.kind, source: fact.source, contentSha256: createHash('sha256').update(fact.content).digest('hex'), locator: fact.locator ?? null, quote }
        relate('uses', p.id, targets[0]!.id, evidence)
      }
      // Source-reviewed, task-scoped pilot: this source explicitly instructs assembly QC via this Tool.
      if (repositoryKey(p.source.repository) === 'https://github.com/mims-harvard/tooluniverse' && p.sourceName?.includes('tooluniverse-microbial-genome-characterization')) {
        const section = fact.content.match(/### Phase 3[^\n]*\n([\s\S]*?)(?=\n###|$)/)?.[0]
        if (section?.includes('NCBIDatasets_get_genome_assembly')) {
          const target = tools.get(`${repositoryKey(p.source.repository)}\0${p.source.revision}\0NCBIDatasets_get_genome_assembly`)
          if (target?.length === 1) relate('requires', p.id, target[0]!.id, { kind: 'reviewed-task-requirement', source: fact.source,
            contentSha256: createHash('sha256').update(fact.content).digest('hex'), locator: fact.locator ?? null, quote: section.slice(0, 1000) }, 'When performing the documented assembly QC task (Phase 3); not a dependency of every Skill task.')
        }
      }
    }
  }
  const bindings:CompositionBinding[]=[]
  // Bounded, source-reviewed adapter pilot. These exact functions return/pass index_id explicitly.
  for(const [fromName,toName,externalInputs,optionalInputs] of [
    ['citation_create','citation_add',['url'],['title','source']],['citation_add','citation_export',[],[]],
  ] as const){
    const from=products.find(p=>p.type==='mcp'&&repositoryKey(p.source.repository)==='https://github.com/0xmariowu/autosearch'&&p.sourceName===fromName)
    const to=products.find(p=>p.type==='mcp'&&repositoryKey(p.source.repository)==='https://github.com/0xmariowu/autosearch'&&p.sourceName===toName)
    if(!from||!to||from.source.revision!==to.source.revision)continue
    const fromUnit=byUnit.get(matches.get(from.id)!.id),toUnit=byUnit.get(matches.get(to.id)!.id)
    const fromFact=fromUnit?.facts.find(f=>f.kind==='source-code'&&/return\s+\{["']index_id["']\s*:/.test(pythonFunction(f.content,fromName)??''))
    const toFact=toUnit?.facts.find(f=>f.kind==='source-code'&&new RegExp(`def ${toName}\\(index_id: str`).test(pythonFunction(f.content,toName)??''))
    const a=capabilities.filter(c=>c.implementationId===from.id),b=capabilities.filter(c=>c.implementationId===to.id)
    if(!fromFact||!toFact||a.length!==1||b.length!==1)continue
    bindings.push({id:`binding:${digest([a[0]!.id,b[0]!.id,'index_id']).slice(0,40)}`,from:a[0]!.id,to:b[0]!.id,
      fromContractDigest:a[0]!.contractDigest,toContractDigest:b[0]!.contractDigest,mappings:[{outputPath:'index_id',inputArgument:'index_id'}],
      externalInputs:[...externalInputs],optionalInputs:[...optionalInputs],source:from.source,
      evidence:[{fact:fromFact,name:fromName},{fact:toFact,name:toName}].map(({fact,name})=>({source:fact.source,contentSha256:createHash('sha256').update(fact.content).digest('hex'),quote:pythonFunction(fact.content,name)!})),
      verification:'static-source-reviewed',runtimeVerified:false})
  }
  const registry: CapabilityRegistry = { schemaVersion: 1, artifact: 'dsh-med-capability-registry', ...hashes,
    implementations: implementations.sort((a,b) => a.id.localeCompare(b.id)), capabilities: capabilities.sort((a,b) => a.id.localeCompare(b.id)),
    relations: relations.sort((a,b) => a.id.localeCompare(b.id)), unresolved: unresolved.sort((a,b) => `${a.from}:${a.tool}`.localeCompare(`${b.from}:${b.tool}`)),bindings }
  return parseCapabilityRegistry(registry)
}

/** Validate external JSON and references before exposing a graph or composition. */
export function parseCapabilityRegistry(raw: unknown): CapabilityRegistry {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid capability registry')
  const r = raw as CapabilityRegistry
  if (r.schemaVersion !== 1 || r.artifact !== 'dsh-med-capability-registry' || ![r.productIndexSha256,r.semanticsSha256].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x))) throw new Error('invalid capability registry header')
  for (const key of ['implementations','capabilities','relations','unresolved','bindings'] as const) if (!Array.isArray(r[key])) throw new Error(`invalid registry ${key}`)
  if (r.runtimeEntries !== undefined) {
    const b = r.runtimeEntries
    if (!b || typeof b !== 'object' || ![b.digest, b.baseDigest].every(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s))
      || !Array.isArray(b.entryIds) || (b.intakeIds !== undefined && !Array.isArray(b.intakeIds))) {
      throw Error('invalid native runtime projection')
    }
    const intake = new Set(b.intakeIds), projected = new Set(b.entryIds)
    if ((b.intakeIds && intake.size !== b.intakeIds.length) || projected.size !== b.entryIds.length
      || b.intakeIds?.some(id => typeof id !== 'string' || !/^(?:mcp|cli|skill|dsh-plugin):[a-z0-9_.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(id) || !projected.has(id))
      || b.entryIds.some(id => typeof id !== 'string' || (!intake.has(id) && !/^dsh-plugin:deepseek-ai\/deepseek-harness\/dsh-[a-z-]+$/.test(id)))) {
      throw Error('invalid native runtime projection')
    }
  }
  if (r.userInventory) {
    const u = r.userInventory
    if (u.scope !== undefined && u.scope !== 'formal' && u.scope !== 'all') throw Error('invalid user inventory scope')
    if (typeof u.path !== 'string' || !u.path || ![u.digest, u.nativeDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) || !Array.isArray(u.entryIds) || u.entryIds.some(id => typeof id !== 'string' || !/^(?:mcp|cli|skill|dsh-plugin):user\/added\/[a-f0-9]{24}$/.test(id)) || new Set(u.entryIds).size !== u.entryIds.length || !Array.isArray(u.declarations)) throw Error('invalid user inventory view binding')
    for (const declaration of u.declarations) if (!declaration || typeof declaration.id !== 'string' || typeof declaration.source !== 'string' || typeof declaration.content !== 'string' || createHash('sha256').update(declaration.content).digest('hex') !== declaration.sha256) throw Error('invalid user declaration content')
  }
  if (r.generatedComponents) {
    const g = r.generatedComponents
    if (typeof g.path !== 'string' || !g.path || typeof g.snapshotId !== 'string' || !g.snapshotId || ![g.digest, g.nativeDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) || !Array.isArray(g.entryIds) || g.entryIds.some(id => typeof id !== 'string' || !/^(?:mcp|cli|skill|dsh-plugin):user\/added\/[a-f0-9]{24}$/.test(id)) || new Set(g.entryIds).size !== g.entryIds.length) throw Error('invalid generated components view binding')
  }
  if (r.runtimeControls) {
    const rc = r.runtimeControls
    if (typeof rc.inventoryPath !== 'string' || !rc.inventoryPath || typeof rc.relationsPath !== 'string' || !rc.relationsPath || typeof rc.snapshotId !== 'string' || !rc.snapshotId || ![rc.inventoryDigest, rc.relationsDigest, rc.nativeDigest].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) || !Array.isArray(rc.entryIds) || rc.entryIds.some(id => typeof id !== 'string' || !/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(id)) || new Set(rc.entryIds).size !== rc.entryIds.length) throw Error('invalid runtime controls view binding')
  }
  const ids = new Set<string>(), impl = new Set<string>(), caps = new Set<string>()
  for (const i of r.implementations) {
    if (i?.harness !== undefined) parseEntryHarness(i.harness, i.type)
    const pinned = i?.source && /^[a-f0-9]{40}$/.test(i.source.revision) && /^https:\/\/github.com\/[\w.-]+\/[\w.-]+\/?$/.test(i.source.repository)
    const local = i?.userEntry && r.userInventory?.entryIds.includes(i.id) && /^[a-f0-9]{64}$/.test(i.userEntry.version) && i.source?.revision === i.userEntry.version && /^user-inventory:[a-f0-9]{24}$/.test(i.source.repository)
    const generated = i?.generatedEntry && r.generatedComponents?.entryIds.includes(i.id) && /^[a-f0-9]{64}$/.test(i.generatedEntry.version)
    const generatedLocal = generated && i.source?.revision === i.generatedEntry!.version && /^user-inventory:[a-f0-9]{24}$/.test(i.source.repository)
    const rc = i?.runtimeControlEntry && r.runtimeControls?.entryIds.includes(i.id) && /^[a-f0-9]{64}$/.test(i.runtimeControlEntry.version) && /^[a-f0-9]{64}$/.test(i.runtimeControlEntry.admissionReportSha256) && i.runtimeControlEntry.artifactsIncluded === false
    const rcLocal = rc && i.source?.revision === i.runtimeControlEntry!.version && /^user-inventory:[a-f0-9]{24}$/.test(i.source.repository)
    if (i?.userEntry && (!r.userInventory?.entryIds.includes(i.id) || typeof i.userEntry.stableId !== 'string' || !/^[a-f0-9]{64}$/.test(i.userEntry.version))) throw Error('invalid user Entry version binding')
    if (i?.generatedEntry && (!r.generatedComponents?.entryIds.includes(i.id) || typeof i.generatedEntry.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(i.generatedEntry.version))) throw Error('invalid generated component version binding')
    if (i?.generatedEntry && i?.userEntry) throw Error('generated component cannot also carry userEntry binding')
    if (i?.runtimeControlEntry && (!r.runtimeControls?.entryIds.includes(i.id) || typeof i.runtimeControlEntry.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(i.runtimeControlEntry.version) || i.runtimeControlEntry.artifactsIncluded !== false)) throw Error('invalid runtime control version binding')
    if (i?.runtimeControlEntry && (i?.userEntry || i?.generatedEntry)) throw Error('runtime control entry cannot also carry userEntry or generatedEntry binding')
    if (i?.userEntry?.paperAdmission !== undefined && (!local || i.type !== 'dsh-plugin' || !i.harness || i.harness.role === 'environment' || typeof i.userEntry.paperAdmission !== 'string' || !/^[a-f0-9]{64}$/.test(i.userEntry.paperAdmission))) throw Error('invalid paper mechanism admission binding')
    if (!i || typeof i.id !== 'string' || !['skill','mcp','cli','dsh-plugin'].includes(i.type) || !i.id.startsWith(`${i.type}:`) || typeof i.semanticId !== 'string' || !(pinned || local || generatedLocal || rcLocal) || typeof i.componentId !== 'string' || !Array.isArray(i.tags) || !i.tags.every(x=>typeof x==='string') || !Array.isArray(i.capabilities) || typeof i.description !== 'string' || typeof i.name !== 'string' || typeof i.callable !== 'boolean' || typeof i.planned !== 'boolean') throw new Error('invalid capability implementation')
    if (ids.has(i.id)) throw new Error('duplicate registry id'); ids.add(i.id); impl.add(i.id)
  }
  for (const c of r.capabilities) {
    if (!c || !/^cap:[a-f0-9]{40}$/.test(c.id) || !impl.has(c.implementationId) || ![c.domain,c.subdomain,c.task].every(x=>typeof x==='string'&&x.length>0) || !Array.isArray(c.database) || !c.database.every(x=>typeof x==='string') || !/^[a-f0-9]{64}$/.test(c.contractDigest)) throw new Error('invalid capability record')
    for(const io of [c.inputs,c.outputs]) if(!Array.isArray(io)||!io.every(x=>x&&typeof x.type==='string'&&(x.format===undefined||typeof x.format==='string'))) throw new Error('invalid capability IO')
    const { id:_id,implementationId:_implementationId,contractDigest:_contractDigest,...contract }=c
    if(digest(contract)!==c.contractDigest) throw new Error('capability contract digest mismatch')
    if(ids.has(c.id))throw new Error('duplicate registry id');ids.add(c.id);caps.add(c.id)
  }
  const capById=new Map(r.capabilities.map(c=>[c.id,c])),implById=new Map(r.implementations.map(i=>[i.id,i]))
  for(const i of r.implementations) for(const id of i.capabilities) if(capById.get(id)?.implementationId!==i.id)throw new Error('implementation capability binding mismatch')
  for(const c of r.capabilities)if(!implById.get(c.implementationId)!.capabilities.includes(c.id))throw new Error('orphan capability')
  for(const rel of r.relations){
    if(!rel||!/^rel:[a-f0-9]{40}$/.test(rel.id)||!['provides','uses','requires'].includes(rel.type)||!impl.has(rel.from)||!ids.has(rel.to)||rel.observed!==false||!rel.evidence||!['standardized-claim','declared-tool-call','documented-tool-reference','reviewed-task-requirement','user-declaration'].includes(rel.evidence.kind)||typeof rel.evidence.source!=='string'||!rel.evidence.source||typeof rel.evidence.quote!=='string'||!rel.evidence.quote||!/^[a-f0-9]{64}$/.test(rel.evidence.contentSha256)) throw new Error('invalid capability relation or endpoint')
    if (rel.evidence.kind === 'user-declaration' && !r.userInventory?.entryIds.includes(rel.from)) throw Error('user relation must originate in the user inventory')
    if(rel.type==='provides' ? !caps.has(rel.to)||capById.get(rel.to)!.implementationId!==rel.from : !impl.has(rel.to))throw new Error('invalid relation target type or ownership')
    if(rel.type==='requires'&&(typeof rel.condition!=='string'||!rel.condition))throw new Error('requires needs an explicit applicability condition')
    if(ids.has(rel.id))throw new Error('duplicate registry id');ids.add(rel.id)
  }
  for(const x of r.unresolved) if(!x||!impl.has(x.from)||![x.tool,x.source,x.reason].every(v=>typeof v==='string'&&v.length>0))throw new Error('invalid unresolved tool reference')
  for(const b of r.bindings){
    if(!b||!/^binding:[a-f0-9]{40}$/.test(b.id)||ids.has(b.id)||!caps.has(b.from)||!caps.has(b.to)||b.fromContractDigest!==capById.get(b.from)!.contractDigest||b.toContractDigest!==capById.get(b.to)!.contractDigest||b.verification!=='static-source-reviewed'||b.runtimeVerified!==false||!Array.isArray(b.mappings)||!b.mappings.length||!b.mappings.every(m=>m&&/^[A-Za-z_][A-Za-z0-9_.]*$/.test(m.outputPath)&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(m.inputArgument))||!Array.isArray(b.externalInputs)||!b.externalInputs.every(x=>typeof x==='string')||!Array.isArray(b.optionalInputs)||!b.optionalInputs.every(x=>typeof x==='string')||!Array.isArray(b.evidence)||!b.evidence.length||!b.evidence.every(e=>e&&typeof e.source==='string'&&typeof e.quote==='string'&&e.quote.length>0&&/^[a-f0-9]{64}$/.test(e.contentSha256)))throw new Error('invalid or stale composition binding')
    for(const endpoint of [b.from,b.to]){const i=implById.get(capById.get(endpoint)!.implementationId)!;if(!b.source||repositoryKey(i.source.repository)!==repositoryKey(b.source.repository)||i.source.revision!==b.source.revision)throw new Error('composition binding source mismatch')}
    ids.add(b.id)
  }
  return r
}

export const defaultCapabilityRegistryPath=():string=>repoPath('graphCapabilitiesIndex')
export async function loadCapabilityRegistry(path=defaultCapabilityRegistryPath()):Promise<CapabilityRegistry>{
  if(path===defaultCapabilityRegistryPath()) await (await import('../../dev-commands/catalog/catalog-maintenance.js')).assertNoCliCatalogPublication()
  const r=parseCapabilityRegistry(JSON.parse(await readDataText(path)))
  if(path===defaultCapabilityRegistryPath()){
    for(const [file,expected] of [[REPO_PATHS.entryIndex,r.productIndexSha256],[REPO_PATHS.semanticsEntriesJsonl,r.semanticsSha256]]) if(createHash('sha256').update(await readDataBytes(resolve(PACKAGE_ROOT,file!))).digest('hex')!==expected)throw new Error('capability registry is stale; rebuild it against current product data')
  }
  return r
}
export function searchCapabilities(registry:CapabilityRegistry,query:string,limit=20,type?:string){
  registry = applyRegistryEdits(registry)
  if(query.trim().length<2||/[\u0000-\u001f\u007f-\u009f]/.test(query)||!Number.isInteger(limit)||limit<1||limit>100)throw new Error('capability search needs a query of at least 2 characters without control characters and limit 1–100')
  const terms=[...new Set(expandSearchQuery(query).toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]+/gu)??[])]
  const byId=new Map(registry.implementations.filter(i=>!registry.searchExcludedEntryIds?.includes(i.id)).map(i=>[i.id,i]))
  return registry.capabilities.flatMap(c=>{const i=byId.get(c.implementationId);if(!i||type&&i.type!==type)return[]
    const specific=`${c.task} ${c.domain} ${c.subdomain} ${c.inputs.map(x=>x.type).join(' ')} ${c.outputs.map(x=>x.type).join(' ')} ${c.database.join(' ')}`.replaceAll('-',' ').toLowerCase()
    const text=`${i.name} ${i.description} ${i.tags.join(' ')}`.toLowerCase();const matched=terms.filter(t=>specific.includes(t)||text.includes(t))
    const task=c.task.replaceAll('-',' ');const taskMatches=terms.filter(t=>task.includes(t));const score=matched.reduce((a,t)=>a+(specific.includes(t)?4:1),0)+taskMatches.length*5
    return score?[{...c,name:i.name,type:i.type,source:i.source,planned:i.planned,score,matched}]:[]
  }).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,limit)
}
export function inspectRelations(registry:CapabilityRegistry,id:string){
  const i=registry.implementations.find(i=>i.id===id);const c=registry.capabilities.find(c=>c.id===id)
  if(!i&&!c)throw new Error(`unknown Entry or capability: ${id}`)
  const ids=new Set([id,...(i?.capabilities??[])])
  return {implementation:i??registry.implementations.find(i=>i.id===c!.implementationId),capabilities:registry.capabilities.filter(c=>ids.has(c.id)),
    relations:registry.relations.filter(r=>ids.has(r.from)||ids.has(r.to)),unresolved:registry.unresolved.filter(r=>r.from===(i?.id??c!.implementationId))}
}
/** Check a selected chain without assuming semantic labels are sufficient API contracts. */
export function composeCapabilities(registry:CapabilityRegistry,requested:string[],interfaces?:InterfaceContractStore){
  if(requested.length<2||requested.length>12||new Set(requested).size!==requested.length)throw new Error('compose requires 2–12 distinct capability or single-capability Entry IDs')
  const steps=requested.map(id=>{
    const cap=registry.capabilities.find(c=>c.id===id);if(cap)return cap
    const impl=registry.implementations.find(i=>i.id===id);if(!impl)throw new Error(`unknown Entry or capability: ${id}`)
    if(impl.capabilities.length!==1)throw new Error(`Entry has ${impl.capabilities.length} capabilities; choose an explicit capability ID: ${id}`)
    return registry.capabilities.find(c=>c.id===impl.capabilities[0])!
  })
  if(new Set(steps.map(c=>c.id)).size!==steps.length)throw new Error('compose contains duplicate resolved capabilities')
  const implementations=steps.map(c=>registry.implementations.find(i=>i.id===c.implementationId)!)
  const connections=steps.slice(1).map((next,index)=>{
    const previous=steps[index]!;const matches=previous.outputs.flatMap(output=>next.inputs.filter(input=>input.type===output.type).map(input=>({output,input,
      status:output.format&&input.format&&output.format!==input.format?'format-conflict':output.format&&input.format?'exact-type-and-format':'exact-type-only'})))
    const conflicts=matches.length>0&&matches.every(m=>m.status==='format-conflict')
    const binding=registry.bindings.find(b=>b.from===previous.id&&b.to===next.id)
    const interfaceCheck=checkInterfaceConnection(interfaces,previous.implementationId,next.implementationId,binding)
    return {from:previous.id,to:next.id,semanticMatches:matches,contractStatus:conflicts||interfaceCheck.status==='conflict'?'conflict':binding?'source-bound':'unknown',binding:binding??null,interfaceCheck,
      missingChecks:[...new Set([...(binding?[]:['required-parameter-mapping']),'organism-and-reference-version',...interfaceCheck.missingChecks])]}
  })
  const ids=new Set(implementations.map(i=>i.id));const taskDependencies=registry.relations.filter(r=>r.type==='requires'&&ids.has(r.from))
  return {schemaVersion:1,kind:'dsh-med-composition-candidate',status:implementations.some(i=>i.planned)||connections.some(c=>c.contractStatus==='conflict')?'blocked':'candidate',executable:false,
    steps:steps.map((c,index)=>({capability:c,implementation:implementations[index]})),connections,
    taskDependencies:taskDependencies.map(r=>({...r,inSelectedChain:ids.has(r.to),applicability:'check-the-declared-task-condition'})),
    unresolvedToolReferences:registry.unresolved.filter(r=>ids.has(r.from)),
    externalInputs:connections.flatMap(c=>c.binding?.externalInputs.map(argument=>({step:c.to,argument}))??[]),
    requiredExternalInputs:steps.flatMap((c,index)=>{
      const paths=index===0?interfaces?.interfaces.find(i=>i.entryId===c.implementationId)?.inputs.filter(f=>f.required===true).map(f=>f.path)??[]:connections[index-1]!.interfaceCheck.requiredExternalInputs
      return paths.map(path=>({step:c.id,path,origin:'captured-interface-contract',valueProvided:false}))
    }),
    issues:[...(implementations.some(i=>i.planned)?['selected-implementation-declared-planned']:[]),
      ...(connections.some(c=>!c.binding)?['semantic-similarity-does-not-establish-parameter-compatibility']:[]),
      ...(connections.some(c=>c.binding?.externalInputs.length)?['external-input-values-required']:[]),
      'execution-requires-workflow-task-contract-and-runtime-verification']}
}

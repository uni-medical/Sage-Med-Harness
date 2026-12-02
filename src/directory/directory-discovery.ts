// LOCKED: false
import type {CapabilityRegistry} from '../relations/capability-registry.js'
import {applyRegistryEdits} from '../entry/entry-edit-policy.js'
import {companionPlan, type DependencyBundle} from '../dependencies/dependency-inference.js'
import {composeDependencyContext} from '../dependencies/dependency-composition.js'
import {withCompanionEvidence, type RelationEvidenceStore} from '../relations/relation-evidence.js'
import {requireDirectoryReference} from './directory-reference.js'
import type {SearchReport,SearchResult} from '../catalog/marketplace-types.js'

export interface DiscoveryLimits {limit:number;maxDepth:number;maxEntries:number;maxEdges:number}
export const defaultDiscoveryLimits:DiscoveryLimits={limit:3,maxDepth:1,maxEntries:12,maxEdges:64}
/** 数据：调用方读取边界；算法：合并默认值并校验整数范围。 */
export function discoveryLimits(options:Partial<DiscoveryLimits>={}):DiscoveryLimits {
 const value={...defaultDiscoveryLimits,...options}
 for(const [name,low,high] of [['limit',1,10],['maxDepth',0,3],['maxEntries',1,24],['maxEdges',1,96]] as const){if(!Number.isInteger(value[name])||value[name]<low||value[name]>high)throw Error(`discover ${name} must be ${low}-${high}`)}
 return value
}

/** 数据：原关系档案、读取范围和本地编辑策略；算法：保留来源验证，过滤排除候选并返回静态目录上下文。 */
export function directoryDiscovery(registry:CapabilityRegistry,bundle:DependencyBundle|undefined,store:RelationEvidenceStore|undefined,input:{query:string;mode:'query'|'exact-reference';rootIds:string[];search?:SearchReport;installation?:Map<string,SearchResult>;limits?:Partial<DiscoveryLimits>}) {
 const limits=discoveryLimits(input.limits),view=applyRegistryEdits(registry),excluded=new Set(view.searchExcludedEntryIds??[])
 if(input.rootIds.length>limits.limit||new Set(input.rootIds).size!==input.rootIds.length)throw Error('discover root scope exceeds limit or contains duplicate IDs')
 const roots=input.rootIds.map(id=>{
  const entry=requireDirectoryReference(view,id).entry,context=composeDependencyContext(registry,bundle,entry.id,limits)
  if(excluded.has(entry.id))throw Error('Entry excluded from search: '+entry.id)
  const evidence=new Map<string,ReturnType<typeof withCompanionEvidence>['declaredRelations'][number]['evidenceTrace']>()
  for(const node of context.nodes){
   const plan=withCompanionEvidence(registry,bundle,store,companionPlan(registry,bundle,node.entry.id))
   for(const r of plan.declaredRelations)evidence.set(r.id,r.evidenceTrace)
   for(const d of plan.proposedDependencies)if(d.evidenceTrace)evidence.set(d.id,d.evidenceTrace)
  }
  const verifiedEdges=context.edges.filter(e=>!excluded.has(e.from)&&!excluded.has(e.to)&&evidence.get(e.id)?.integrityStatus==='passed'),reachable=new Set([entry.id])
  for(let changed=true;changed;){changed=false;for(const e of verifiedEdges)if(reachable.has(e.from)&&!reachable.has(e.to)){reachable.add(e.to);changed=true}}
  const edges=verifiedEdges.filter(e=>reachable.has(e.from)),requirements=context.requirements.filter(r=>reachable.has(r.from)&&evidence.get(r.id)?.integrityStatus==='passed')
  const holds=[...context.edges,...context.requirements].filter(e=>evidence.get(e.id)?.integrityStatus!=='passed').map(e=>({id:e.id,from:e.from,reason:'source-or-model-integrity-not-passed',integrityStatus:evidence.get(e.id)?.integrityStatus??'incomplete',evidenceCommand:e.evidenceCommand}))
  const nodes=context.nodes.filter(n=>reachable.has(n.entry.id)).map(n=>{
   const route=input.installation?.get(n.entry.id)
   return {...n,entry:view.implementations.find(e=>e.id===n.entry.id)!,retrievalHints:n.retrievalHints.filter(h=>!excluded.has(h.id)),installation:{status:route?.installability??'not-recorded',meaning:'installation-route-only',command:route?.installSource&&route.installability!=='unsupported'?['dsh-med','install',n.entry.id]:null,requiresAllowUnreviewed:route?.requiresAllowUnreviewed??null},configuration:{status:'not-assessed-in-profile',requiredEnvRefs:route?.requiredEnvRefs??[],requirements:route?.configuration?.requirements??[],referencesOnly:true}}
  })
  const includedIds=new Set([...edges,...requirements].map(e=>e.id))
  const evidenceIndex=[...includedIds].sort().map(id=>{
   const p=evidence.get(id)!
   return {id,integrityStatus:p.integrityStatus,verificationScope:p.verificationScope,semanticSupport:p.semanticSupport,runtimeVerification:p.runtimeVerification,method:p.generation.method,checks:p.checks,command:['dsh-med','evidence',id,'--json'],citations:p.sourceCitations.map(c=>({source:c.sourceUrl,revision:c.revision,snapshotId:c.snapshotId,snapshotSha256:c.snapshotSha256,quoteExcerpt:c.quote.slice(0,900),quoteSha256:c.quoteSha256,excerptOnly:c.quote.length>900,snapshotLocation:c.snapshotLocation,truncationRisk:c.truncationRisk}))}
  })
  const tools=nodes.filter(n=>n.entry.type==='mcp').map(n=>({entryId:n.entry.id,componentId:n.entry.componentId,source:n.entry.source,selectionRequired:true,exposure:'not-assessed-in-profile',claims:edges.filter(e=>e.to===n.entry.id).map(e=>({id:e.id,from:e.from,relation:e.relation,necessity:e.necessity,condition:e.condition,supportRole:e.supportRole??null}))}))
  const companions=nodes.filter(n=>n.entry.id!==entry.id).map(n=>({entryId:n.entry.id,name:n.entry.name,type:n.entry.type,source:n.entry.source,viaClaimIds:edges.filter(e=>e.to===n.entry.id).map(e=>e.id),selectionRequired:true}))
  return {entry,companions,tools,dependencyContext:{...context,nodes,edges,requirements,frontier:context.frontier.filter(f=>reachable.has(f.from)),cycles:context.cycles.filter(c=>c.every(id=>reachable.has(id))),analysisCoverage:{analyzed:nodes.filter(n=>n.analysisStatus==='llm-proposed').length,notAnalyzed:nodes.filter(n=>n.analysisStatus==='not-analyzed').length}},evidenceIndex,integrityHolds:holds,checks:[{kind:'task-applicability',status:'not-assessed'},{kind:'profile-tool-exposure',status:'not-assessed'},{kind:'configuration-and-inputs',status:'not-assessed'},{kind:'functional-pair-experiment',status:'not-performed'}],commands:{companions:['dsh-med','companions',entry.id,'--json'],relations:['dsh-med','relations',entry.id,'--json'],compose:['dsh-med','compose','--dependencies',entry.id,'--max-depth',String(limits.maxDepth),'--max-entries',String(limits.maxEntries),'--max-edges',String(limits.maxEdges),'--json']}}
 })
 return {schemaVersion:1,kind:'dsh-med-directory-discovery',query:input.query,mode:input.mode,status:roots.length?'requires-task-selection-and-profile-checks':'no-local-matches',limits,search:{source:'local-catalog-only',matches:input.search?.results.map(r=>({id:r.id,name:r.name,type:r.type,score:r.score}))??[],warnings:input.search?.warnings??[]},roots,summary:{roots:roots.length,companionEntries:new Set(roots.flatMap(r=>r.companions.map(c=>c.entryId))).size,evidenceClaims:new Set(roots.flatMap(r=>r.evidenceIndex.map(e=>e.id))).size,integrityHolds:roots.reduce((n,r)=>n+r.integrityHolds.length,0),truncated:roots.some(r=>r.dependencyContext.truncated)},selectionRequired:true,executionOrder:'not-inferred',parameterMappings:'not-inferred',executable:false,runtimeVerified:false,notice:'Search rank and retrieval hints do not establish dependencies. Artifact integrity does not prove task applicability or execution. Conditions and optionality remain attached to each claim. Unanalysed or bounded results do not establish absence of dependencies.'}
}

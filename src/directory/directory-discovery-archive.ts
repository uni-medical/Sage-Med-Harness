// LOCKED: false
import {readFile} from 'node:fs/promises'
import {nativeRegistry} from '../inventory/user-inventory.js'
import type {CapabilityRegistry} from '../relations/capability-registry.js'
import {dependencyDigest,defaultDependencyBundlePath,parseDependencyBundle,type DependencyBundle} from '../dependencies/dependency-inference.js'
import {composeDependencyContext} from '../dependencies/dependency-composition.js'
import {defaultRelationEvidencePath,evidenceTextDigest,parseRelationEvidenceStore,type RelationEvidenceStore} from '../relations/relation-evidence.js'
import type {DiscoveryLimits} from './directory-discovery.js'
import {openDirectoryRecordIndex} from './directory-record-index.js'

/** Validate the current archive binding, then replay only the returned context's sources and actors. */
export function selectDiscoveryEvidence(registry:CapabilityRegistry,bundle:DependencyBundle|undefined,raw:RelationEvidenceStore|undefined,rootIds:string[],limits:DiscoveryLimits,originalBundleDigest=bundle?dependencyDigest(bundle):null){
 const entryIds=new Set(rootIds.flatMap(id=>composeDependencyContext(registry,bundle,id,limits).nodes.map(n=>n.entry.id))),scopedBundle=bundle?{...bundle,analyses:bundle.analyses.filter(a=>entryIds.has(a.context.entry.id))}:undefined
 if(!raw)return {bundle:scopedBundle,store:undefined,entryIds:[...entryIds]}
 if(raw.registryDigest!==dependencyDigest(registry)||raw.dependencyBundleDigest!==originalBundleDigest||!Array.isArray(raw.modelArtifacts)||!Array.isArray(raw.sourceSnapshots))throw Error('stale discovery evidence archive')
 const models=new Set<string>(),references=new Map<string,Set<string>>(),source=(ref:string,digest:string)=>{const values=references.get(ref)??new Set<string>();values.add(digest);references.set(ref,values)}
 for(const a of scopedBundle?.analyses??[]){
  const p=a.provenance;for(const ref of [p.promptSha256,p.responseSha256,...(p.discovery?[p.discovery.promptSha256,p.discovery.responseSha256]:[]),...(p.candidateSelection?.rounds.flatMap(r=>[r.provenance.promptSha256,r.provenance.responseSha256])??[]),...(a.publication?.claims.flatMap(w=>[w.inputRef,w.resultRef,w.recordRef,w.stateRef])??[])])models.add(ref)
  for(const doc of a.context.documents)source(doc.source,evidenceTextDigest(doc.content))
 }
 for(const r of registry.relations)if(entryIds.has(r.from)&&r.type!=='provides')source(r.evidence.source,r.evidence.contentSha256)
 const selected={...raw,dependencyBundleDigest:scopedBundle?dependencyDigest(scopedBundle):null,modelArtifacts:raw.modelArtifacts.filter(a=>models.has(a?.sha256)),sourceSnapshots:raw.sourceSnapshots.filter(s=>Array.isArray(s?.originalReferences)&&s.originalReferences.some(ref=>references.get(ref)?.has(s.sha256)))}
 return {bundle:scopedBundle,store:parseRelationEvidenceStore(selected,registry,scopedBundle),entryIds:[...entryIds]}
}
export async function loadDiscoveryEvidence(registry:CapabilityRegistry,bundle:DependencyBundle|undefined,rootIds:string[],limits:DiscoveryLimits,path=defaultRelationEvidencePath()){
 let raw:RelationEvidenceStore|undefined
 try{raw=JSON.parse(await readFile(path,'utf8')) as RelationEvidenceStore}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
 return selectDiscoveryEvidence(registry,bundle,raw,rootIds,limits)
}

/** Parse only analyses reached by bounded traversal, while hashing the entire unchanged archive binding. */
export async function loadDiscoveryBundle(registry:CapabilityRegistry,rootIds:string[],limits:DiscoveryLimits,path=defaultDependencyBundlePath(),expectedDigest?:string){
 let raw:DependencyBundle,text:string
 try{text=await readFile(path,'utf8');raw=JSON.parse(text) as DependencyBundle}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return {bundle:undefined,originalBundleDigest:null};throw e}
 if(raw.schemaVersion!==1||raw.artifact!=='dsh-med-llm-dependencies'||raw.registryDigest!==dependencyDigest(registry)||!Array.isArray(raw.analyses))throw Error('stale discovery dependency archive')
 // Published archives use canonical stableJson bytes. Other formatting still uses the full semantic digest.
 const byteDigest=evidenceTextDigest(text),originalBundleDigest=byteDigest===expectedDigest?byteDigest:dependencyDigest(raw),entries=new Set(rootIds)
 let bundle:DependencyBundle
 for(let pass=0;;pass++){
  bundle=parseDependencyBundle({...raw,analyses:raw.analyses.filter(a=>entries.has(a?.context?.entry?.id))},registry)
  const reached=rootIds.flatMap(id=>composeDependencyContext(registry,bundle,id,limits).nodes.map(n=>n.entry.id)),additional=reached.filter(id=>!entries.has(id))
  if(!additional.length)return {bundle,originalBundleDigest}
  if(pass>limits.maxDepth)throw Error('discovery archive traversal exceeded bounded depth')
  for(const id of additional)entries.add(id)
 }
}
export async function loadDiscoveryArchive(registry:CapabilityRegistry,rootIds:string[],limits:DiscoveryLimits,options:{bundlePath?:string;evidencePath?:string;indexPath?:string|false;reader?:NonNullable<Awaited<ReturnType<typeof openDirectoryRecordIndex>>>}={}):Promise<{bundle:DependencyBundle|undefined;store:RelationEvidenceStore|undefined;entryIds:string[]}>{
 if(registry.userInventory || registry.runtimeEntries){
  const native=nativeRegistry(registry),ids=new Set(native.implementations.map(entry=>entry.id))
  const roots=[...new Set(rootIds.flatMap(id=>composeDependencyContext(registry,undefined,id,limits).nodes.map(node=>node.entry.id)).filter(id=>ids.has(id)))]
  const read=await loadDiscoveryArchive(native,roots,limits,options)
  return {...read,entryIds:[...new Set([...read.entryIds,...rootIds.flatMap(id=>composeDependencyContext(registry,read.bundle,id,limits).nodes.map(node=>node.entry.id))])]}
 }
 const {bundlePath=defaultDependencyBundlePath(),evidencePath=defaultRelationEvidencePath()}=options
 const indexed=options.reader??(options.indexPath===false||((options.bundlePath||options.evidencePath)&&options.indexPath===undefined)?undefined:await openDirectoryRecordIndex(dependencyDigest(registry),bundlePath,evidencePath,options.indexPath))
 if(indexed){try{
  const entries=new Set(rootIds),analyses=new Map<string,DependencyBundle['analyses'][number]>()
  let bundle:DependencyBundle
  for(let pass=0;;pass++){
   for(const a of await indexed.read('dependency','analyses',[...entries].filter(id=>!analyses.has(id))))analyses.set(a.context.entry.id,a)
   // Preserve original order so the scoped bundle digest/output matches the full reader.
   bundle=parseDependencyBundle({...indexed.index.dependency.header,analyses:[...analyses.values()].sort((a,b)=>indexed.index.dependency.groups.analyses![a.context.entry.id]!.order-indexed.index.dependency.groups.analyses![b.context.entry.id]!.order)},registry)
   const reached=rootIds.flatMap(id=>composeDependencyContext(registry,bundle,id,limits).nodes.map(n=>n.entry.id)),additional=reached.filter(id=>!entries.has(id))
   if(!additional.length)break
   if(pass>limits.maxDepth)throw Error('indexed traversal exceeded bounded depth');for(const id of additional)entries.add(id)
  }
  const models=new Set<string>(),sources=new Set<string>(),source=(ref:string,digest:string)=>{for(const id of indexed.index.sourceLookup[JSON.stringify([ref,digest])]??[])sources.add(id)}
  for(const a of bundle.analyses){const p=a.provenance;for(const ref of [p.promptSha256,p.responseSha256,...(p.discovery?[p.discovery.promptSha256,p.discovery.responseSha256]:[]),...(p.candidateSelection?.rounds.flatMap(r=>[r.provenance.promptSha256,r.provenance.responseSha256])??[]),...(a.publication?.claims.flatMap(w=>[w.inputRef,w.resultRef,w.recordRef,w.stateRef])??[])])models.add(ref);for(const doc of a.context.documents)source(doc.source,evidenceTextDigest(doc.content))}
  for(const r of registry.relations)if(entries.has(r.from)&&r.type!=='provides')source(r.evidence.source,r.evidence.contentSha256)
  const raw={...indexed.index.evidence.header,modelArtifacts:await indexed.read('evidence','modelArtifacts',[...models]),sourceSnapshots:await indexed.read('evidence','sourceSnapshots',[...sources])} as RelationEvidenceStore
  return selectDiscoveryEvidence(registry,bundle,raw,rootIds,limits,indexed.index.dependency.sha256)
 }finally{if(!options.reader)await indexed.close()}}
 let raw:RelationEvidenceStore|undefined
 try{raw=JSON.parse(await readFile(evidencePath,'utf8')) as RelationEvidenceStore}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
 const {bundle,originalBundleDigest}=await loadDiscoveryBundle(registry,rootIds,limits,bundlePath,raw?.dependencyBundleDigest??undefined)
 return selectDiscoveryEvidence(registry,bundle,raw,rootIds,limits,originalBundleDigest)
}

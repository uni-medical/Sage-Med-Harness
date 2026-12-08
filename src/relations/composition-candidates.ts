// LOCKED: false
import {nativeRegistry} from '../inventory/user-inventory.js'
import {readFile} from 'node:fs/promises'
import {readDataText} from '../shared/data-file.js'
import {dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseCapabilityRegistry,type CapabilityRegistry} from './capability-registry.js'
import {interfaceDigest,parseInterfaceContractStore,type InterfaceContractStore} from './interface-contracts.js'
import {parseAgentAction,parseAgentReview,validateAgentProposal,proposalKind,type AgentProposal,type RelationAgentPlan} from './relation-agent.js'
import {parseCompositionQuality,latestCompositionDecision,openCompositionReviews,type CompositionQuality} from './composition-decisions.js'
import {nccnIndexAdapter} from '../adapters/nccn-index-adapter.js'

export interface CompositionCandidate {
  id:string; case:RelationAgentPlan['cases'][number]; proposal:AgentProposal
  interfaceStoreRef:string; actorInputRef:string; actorResultRef:string; reviewerInputRef:string; reviewerResultRef:string
}
export interface CompositionCandidateStore {
  schemaVersion:1;artifact:'dsh-med-composition-candidates';registryDigest:string
  candidates:CompositionCandidate[]; interfaces:Array<{digest:string;store:InterfaceContractStore}>; artifacts:Array<{digest:string;value:unknown}>
  contexts?:CompositionProofContext[]
  quality?:CompositionQuality
}
export interface CompositionProofContext {interfaceStoreRef:string;sourceRegistryDigest:string;scopeDigest:string;registry:CapabilityRegistry}
export const compositionCandidateId=(c:Omit<CompositionCandidate,'id'>)=>`composition:${interfaceDigest(c).slice(0,40)}`
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
function proofContext(ref:string,store:CompositionCandidateStore,registry:CapabilityRegistry){
  const interfaces=store.interfaces.find(s=>s.digest===ref)?.store
  if(!interfaces)throw Error('missing composition interface proof')
  const context=store.contexts?.find(c=>c.interfaceStoreRef===ref)
  if(!context)return {registry,interfaces}
  const scope=parseCapabilityRegistry(context.registry)
  if(typeof context.sourceRegistryDigest!=='string'||!/^[a-f0-9]{64}$/.test(context.sourceRegistryDigest)||context.sourceRegistryDigest!==interfaces.registryDigest||context.scopeDigest!==interfaceDigest(scope)||scope.capabilities.length||scope.relations.length||scope.unresolved.length||scope.bindings.length||scope.implementations.some(i=>i.capabilities.length))throw Error('invalid composition proof context')
  // Only the catalog header is projected for validation; archived bytes and their
  // original global digest remain untouched and hash-checked above.
  return {registry:scope,interfaces:{...interfaces,registryDigest:context.scopeDigest}}
}
export function captureCompositionContexts(store:CompositionCandidateStore,registry:CapabilityRegistry):CompositionCandidateStore{
  const digest=interfaceDigest(registry),contexts=[...(store.contexts??[])]
  for(const proof of store.interfaces){
    if(contexts.some(c=>c.interfaceStoreRef===proof.digest))continue
    if(proof.store.registryDigest!==digest)throw Error('original registry required to capture an unscoped legacy proof')
    parseInterfaceContractStore(proof.store,registry)
    const ids=new Set(proof.store.interfaces.map(i=>i.entryId)),scope:CapabilityRegistry={schemaVersion:1,artifact:'dsh-med-capability-registry',productIndexSha256:registry.productIndexSha256,semanticsSha256:registry.semanticsSha256,implementations:registry.implementations.filter(i=>ids.has(i.id)).map(i=>({...structuredClone(i),capabilities:[]})),capabilities:[],relations:[],unresolved:[],bindings:[]}
    parseCapabilityRegistry(scope);contexts.push({interfaceStoreRef:proof.digest,sourceRegistryDigest:digest,scopeDigest:interfaceDigest(scope),registry:scope})
  }
  return {...store,contexts:contexts.sort((a,b)=>a.interfaceStoreRef.localeCompare(b.interfaceStoreRef))}
}
export function compositionApplicability(c:CompositionCandidate,store:CompositionCandidateStore,registry:CapabilityRegistry){
  const context=proofContext(c.interfaceStoreRef,store,registry),reasons:string[]=[]
  const identity=(e:CapabilityRegistry['implementations'][number])=>({id:e.id,semanticId:e.semanticId,type:e.type,repository:e.source.repository.toLowerCase().replace(/\/$/,''),revision:e.source.revision,componentId:e.componentId,selection:e.selection,callable:e.callable,planned:e.planned})
  for(const id of [c.proposal.from,c.proposal.to]){
    const old=context.registry.implementations.find(e=>e.id===id),current=registry.implementations.find(e=>e.id===id)
    if(!current)reasons.push(`endpoint removed: ${id}`)
    else if(!old||interfaceDigest(identity(old))!==interfaceDigest(identity(current)))reasons.push(`endpoint identity changed: ${id}`)
  }
  const sourceIdentityStatus=reasons.length?'needs-revalidation' as const:'active' as const
  const decision=latestCompositionDecision(store,c.id),qualityStatus=decision?.action==='withdraw'?'withdrawn' as const:decision?.action==='supersede'?'superseded' as const:null,holds=openCompositionReviews(store,c.proposal.from,c.proposal.to).filter(e=>e.candidateId!==c.id)
  if(qualityStatus)reasons.push(`quality review ${decision!.id}: ${decision!.reason}`)
  for(const h of holds)reasons.push(`unresolved quality issue for this endpoint pair: ${h.id}`)
  return {status:qualityStatus??(reasons.length?'needs-revalidation' as const:'active' as const),sourceIdentityStatus,reasons,qualityHolds:holds.map(h=>h.id),qualityDecision:decision?{id:decision.id,action:decision.action,replacementId:decision.replacementId??null,origin:decision.origin.kind}:null,sourceRegistryDigest:store.contexts?.find(x=>x.interfaceStoreRef===c.interfaceStoreRef)?.sourceRegistryDigest??store.registryDigest}
}
export function verifyCompositionCandidate(c:CompositionCandidate,store:CompositionCandidateStore,registry:CapabilityRegistry){
  const {id,...body}=c
  if(id!==compositionCandidateId(body)||c.proposal.status!=='candidate')throw Error('invalid composition candidate identity')
  parseAgentAction({action:'propose_binding',proposal:c.proposal},c.case)
  const context=proofContext(c.interfaceStoreRef,store,registry),interfaces=context.interfaces
  parseInterfaceContractStore(interfaces,context.registry)
  const validation=validateAgentProposal(c.proposal,c.case,context.registry,interfaces)
  if(validation.status!=='passed')throw Error(`composition source/field validation failed: ${validation.errors.join('; ')}`)
  const get=(ref:string)=>{const item=store.artifacts.find(a=>a.digest===ref);if(!item||interfaceDigest(item.value)!==ref)throw Error('missing/tampered composition model archive');return item.value}
  const model=(ref:string)=>{
    const value=get(ref)
    if(!object(value)||value.httpStatus!==200||typeof value.content!=='string'||typeof value.raw!=='string'||typeof value.reportedModel!=='string')throw Error('invalid archived composition model response')
    const raw=JSON.parse(value.raw)
    if(raw?.choices?.[0]?.message?.content!==value.content||raw?.model!==value.reportedModel)throw Error('composition model response disagrees with raw envelope')
    return {value,content:JSON.parse(value.content) as unknown}
  }
  const actorInput=get(c.actorInputRef),actor=model(c.actorResultRef),reviewerInput=get(c.reviewerInputRef),reviewer=model(c.reviewerResultRef)
  if(!object(actorInput)||typeof actorInput.user!=='string'||typeof actorInput.system!=='string'||typeof actorInput.model!=='string'||actorInput.caseId!==c.case.id||actorInput.purpose!=='act'||!object(reviewerInput)||typeof reviewerInput.user!=='string'||typeof reviewerInput.system!=='string'||typeof reviewerInput.model!=='string'||reviewerInput.caseId!==c.case.id||typeof reviewerInput.purpose!=='string'||!reviewerInput.purpose.startsWith('review-'))throw Error('invalid composition model request association')
  const action=parseAgentAction(actor.content,c.case),review=parseAgentReview(reviewer.content,c.proposal,interfaces)
  if(action.action!=='propose_binding'||interfaceDigest(action.proposal)!==interfaceDigest(c.proposal)||interfaceDigest(JSON.parse(actorInput.user)?.context?.case)!==interfaceDigest(c.case)||interfaceDigest(JSON.parse(reviewerInput.user)?.proposal)!==interfaceDigest(c.proposal)||review.verdict!=='supported')throw Error('composition candidate does not match archived actor/reviewer exchange')
  return {validation,review,interfaces,requestedModel:actorInput.model,reportedModel:actor.value.reportedModel,reviewModel:reviewer.value.reportedModel}
}
export function parseCompositionCandidateStore(raw:unknown,registry:CapabilityRegistry):CompositionCandidateStore{
  if(!object(raw)||raw.schemaVersion!==1||raw.artifact!=='dsh-med-composition-candidates'||typeof raw.registryDigest!=='string'||!/^[a-f0-9]{64}$/.test(raw.registryDigest)||!Array.isArray(raw.candidates)||raw.candidates.length>1000||!Array.isArray(raw.interfaces)||!Array.isArray(raw.artifacts)||(raw.contexts===undefined&&raw.registryDigest!==interfaceDigest(registry)))throw Error('invalid/stale composition candidate store')
  const s=raw as unknown as CompositionCandidateStore,refs=new Set<string>(),ids=new Set<string>()
  if(s.contexts!==undefined){if(!Array.isArray(s.contexts)||s.contexts.length!==s.interfaces.length)throw Error('composition proof contexts must cover every archive');for(const c of s.contexts){if(!c||typeof c.interfaceStoreRef!=='string'||refs.has(c.interfaceStoreRef)||!s.interfaces.some(i=>i.digest===c.interfaceStoreRef))throw Error('duplicate or orphan composition proof context');refs.add(c.interfaceStoreRef)}refs.clear()}
  for(const i of s.interfaces){if(refs.has(i.digest)||interfaceDigest(i.store)!==i.digest)throw Error('tampered/duplicate composition interface archive');const context=proofContext(i.digest,s,registry);parseInterfaceContractStore(context.interfaces,context.registry);refs.add(i.digest)}
  refs.clear();for(const a of s.artifacts){if(refs.has(a.digest)||interfaceDigest(a.value)!==a.digest)throw Error('tampered/duplicate composition model archive');refs.add(a.digest)}
  for(const c of s.candidates){if(ids.has(c.id))throw Error('duplicate composition candidate');verifyCompositionCandidate(c,s,registry);ids.add(c.id)}
  if(s.quality!==undefined)parseCompositionQuality(s.quality,s)
  return s
}
export const defaultCompositionCandidatePath=()=>resolve(dirname(dirname(fileURLToPath(import.meta.url))),'../data/capabilities/compositions.json')
export async function loadCompositionCandidates(registry:CapabilityRegistry,path=defaultCompositionCandidatePath()){
  let text:string;try{text=await readDataText(path)}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error}
  return parseCompositionCandidateStore(JSON.parse(text),nativeRegistry(registry))
}
export function compositionCandidateView(c:CompositionCandidate,store:CompositionCandidateStore,registry:CapabilityRegistry){
  const checked=verifyCompositionCandidate(c,store,registry)
  const evidence=[...c.proposal.mappings.flatMap(m=>m.evidence),...(c.proposal.relationEvidence??[]),...(c.proposal.inputLinks??[]).flatMap(l=>l.evidence),...checked.review.evidence]
  const citations=[...new Map(evidence.map(e=>[interfaceDigest(e),e])).values()].map(e=>{const s=checked.interfaces.snapshots.find(s=>s.id===e.snapshotId)!,offset=s.content.indexOf(e.quote);return {snapshotId:s.id,source:s.source,revision:s.revision,sha256:s.sha256,quote:e.quote,startLine:s.content.slice(0,offset).split('\n').length}})
  const qualityView=(d:NonNullable<CompositionCandidateStore['quality']>['events'][number])=>({...d,evidenceScope:'declared source-review policy; not runtime verification',sourceCitations:d.evidence.map(e=>{const related=store.candidates.find(c=>c.id===e.candidateId)!,proof=store.interfaces.find(p=>p.digest===related.interfaceStoreRef)!.store,s=proof.snapshots.find(s=>s.id===e.snapshotId)!;return {...e,source:s.source,revision:s.revision,sha256:s.sha256,startLine:s.content.slice(0,s.content.indexOf(e.quote)).split('\n').length}})})
  const latest=latestCompositionDecision(store,c.id)
  const adapterPolicies=c.proposal.mappings.some(m=>m.decode?.kind==='source-adapter')?[nccnIndexAdapter]:[]
  return {id:c.id,from:c.proposal.from,to:c.proposal.to,relationKind:proposalKind(c.proposal),status:'source-reviewed-model-candidate',applicability:compositionApplicability(c,store,registry),qualityReview:latest?qualityView(latest):null,qualityHoldReviews:openCompositionReviews(store,c.proposal.from,c.proposal.to).filter(d=>d.candidateId!==c.id).map(qualityView),task:c.case.task,mappings:c.proposal.mappings,inputLinks:c.proposal.inputLinks??[],externalInputs:c.proposal.externalInputs,preconditions:c.proposal.preconditions,adapterPolicies,reason:c.proposal.reason,sourceCitations:citations,model:{requested:checked.requestedModel,reported:checked.reportedModel,review:checked.reviewModel,inputRef:c.actorInputRef,responseRef:c.actorResultRef,reviewInputRef:c.reviewerInputRef,reviewResponseRef:c.reviewerResultRef},validation:checked.validation,review:checked.review,verifyCommand:`dsh-med evidence '${c.id}' --json`,executable:false,runtimeVerified:false,semanticSupport:'unverified'}
}
export function findCompositionCandidates(store:CompositionCandidateStore|undefined,registry:CapabilityRegistry,entryId:string,to?:string){
  return (store?.candidates??[]).filter(c=>to?c.proposal.from===entryId&&c.proposal.to===to:c.proposal.from===entryId||c.proposal.to===entryId).map(c=>compositionCandidateView(c,store!,registry))
}

/** Read-only assembly from exact archived candidates, without selecting semantic capabilities. */
export function composeCandidateChain(ids:string[],store:CompositionCandidateStore|undefined,registry:CapabilityRegistry,{directions=ids.map(()=>'forward' as 'forward'|'reverse-shared-input')}={}){
  if(!store||ids.length<1||ids.length>8||new Set(ids).size!==ids.length)throw Error('compose --candidate requires 1-8 distinct archived candidate IDs')
  const candidates=ids.map(id=>{const c=store.candidates.find(c=>c.id===id);if(!c)throw Error(`unknown composition candidate: ${id}`);return c})
  if(directions.length!==ids.length||directions.some(d=>!['forward','reverse-shared-input'].includes(d)))throw Error('invalid candidate traversal directions')
  const proposals=candidates.map((c,i)=>{const state=compositionApplicability(c,store,registry);if(state.status!=='active')throw Error(`composition candidate ${state.status==='needs-revalidation'?'needs revalidation':state.status}: ${c.id}`);if(directions[i]==='forward')return c.proposal;if(c.proposal.relationKind!=='shared-input')throw Error('only shared-input candidates can be traversed in reverse');return {...c.proposal,from:c.proposal.to,to:c.proposal.from,inputLinks:c.proposal.inputLinks.map(l=>({...l,fromInputPath:l.toInputPath,toInputPath:l.fromInputPath}))}})
  for(let i=1;i<candidates.length;i++)if(proposals[i-1]!.to!==proposals[i]!.from)throw Error('composition candidates must form a contiguous directed chain')
  const views=candidates.map(c=>compositionCandidateView(c,store,registry))
  const entryIds=[proposals[0]!.from,...proposals.map(p=>p.to)]
  if(new Set(entryIds).size!==entryIds.length)throw Error('composition candidate chain contains an Entry cycle')
  const contracts=candidates.map(c=>store.interfaces.find(s=>s.digest===c.interfaceStoreRef)!.store)
  const interfaceConflicts:Array<{step:string;entryId:string;contractDigests:string[]}>=[]
  const steps=entryIds.map((entryId,index)=>{
    const contract=contracts[Math.max(0,index-1)]!.interfaces.find(c=>c.entryId===entryId)
    const proofs=[...new Map(contracts.flatMap(s=>s.interfaces.filter(i=>i.entryId===entryId)).map(i=>[i.contractDigest,i])).values()]
    const shapes=new Set(proofs.map(i=>interfaceDigest({inputCoverage:i.inputCoverage,parameterCoverage:i.parameterCoverage??i.inputCoverage,inputs:i.inputs.map(({evidence,...f})=>f).sort((a,b)=>a.path.localeCompare(b.path))})))
    if(shapes.size>1)interfaceConflicts.push({step:`step-${index+1}`,entryId,contractDigests:proofs.map(p=>p.contractDigest)})
    const incoming=index?proposals[index-1]!:null
    const assigned=new Set([...(incoming?.mappings.map(m=>m.inputPath)??[]),...(incoming?.inputLinks??[]).map(l=>l.toInputPath)])
    const external=new Set(incoming?.externalInputs??[])
    for(const f of contract?.inputs??[])if(!assigned.has(f.path)&&f.required!==false&&!Object.hasOwn(f,'default'))external.add(f.path)
    return {id:`step-${index+1}`,entryId,source:registry.implementations.find(e=>e.id===entryId)!.source,inputCoverage:contract?.inputCoverage??'missing',parameterCoverage:contract?.parameterCoverage??contract?.inputCoverage??'missing',interfaceContractDigest:contract?.contractDigest??null,
      arguments:(contract?.inputs??[]).map(f=>{const mapping=incoming?.mappings.find(m=>m.inputPath===f.path),link=incoming?.inputLinks?.find(l=>l.toInputPath===f.path);return {path:f.path,type:f.type,itemType:f.itemType,nullable:f.nullable,required:f.required,...(Object.hasOwn(f,'default')?{default:f.default}:{}),...(f.enum?{enum:f.enum}:{}),...(f.constraints?{constraints:f.constraints}:{}),...(f.unresolvedConstraints?{unresolvedConstraints:f.unresolvedConstraints}:{}),assignment:mapping?{kind:'previous-result' as const,step:`step-${index}`,outputPath:mapping.outputPath,transform:mapping.transform,condition:mapping.condition,decode:mapping.decode??null,selection:mapping.selection??null,coercion:mapping.coercion??'none'}:link?{kind:'shared-step-input' as const,step:`step-${index}`,inputPath:link.fromInputPath,condition:link.condition}:external.has(f.path)?{kind:'external-input' as const}:{kind:'default-or-optional' as const}}}),
      inputProofs:proofs.map(p=>({contractDigest:p.contractDigest,inputCoverage:p.inputCoverage,inputs:p.inputs})),after:incoming&&proposalKind(incoming)!=='shared-input'?[`step-${index}`]:[],externalInputs:[...external],preconditions:incoming?.preconditions??[],runtimeVerified:false as const}
  })
  const unresolvedInputReferences:string[]=[]
  const inputDependencies=(stepId:string,path:string,seen=new Set<string>(),valueNeeded=false):string[]=>{
    const key=stepId+':'+path;if(seen.has(key)){unresolvedInputReferences.push(`input alias cycle: ${key}`);return []}
    const arg=steps.find(s=>s.id===stepId)?.arguments.find(a=>a.path===path)
    if(!arg){unresolvedInputReferences.push(`missing input alias target: ${key}`);return []}
    const a=arg.assignment
    if(a.kind==='previous-result')return [a.step]
    if(a.kind==='shared-step-input')return inputDependencies(a.step,a.inputPath,new Set([...seen,key]),true)
    if(valueNeeded&&a.kind==='default-or-optional'&&!Object.hasOwn(arg,'default')){
      arg.assignment={kind:'external-input'};const source=steps.find(s=>s.id===stepId)!
      if(!source.externalInputs.includes(path))source.externalInputs.push(path)
    }
    return []
  }
  for(const s of steps)s.after=[...new Set([...s.after,...s.arguments.flatMap(a=>inputDependencies(s.id,a.path))])].sort((a,b)=>Number(a.slice(5))-Number(b.slice(5)))
  const selectionRequirements=proposals.flatMap((p,index)=>p.mappings.filter(m=>m.selection!==undefined).map(m=>({fromStep:`step-${index+1}`,toStep:`step-${index+2}`,inputPath:m.inputPath,...m.selection!,requiredFields:['category','title'],scope:'local-adapter-selection; not consumer API parameters'})))
  return {schemaVersion:1,kind:'dsh-med-source-composition-draft',status:interfaceConflicts.length?'requires-interface-reconciliation':unresolvedInputReferences.length?'requires-input-reconciliation':'requires-task-and-runtime-validation',candidateIds:ids,steps,selectionRequirements,connections:views.map((v,index)=>({...v,fromStep:`step-${index+1}`,toStep:`step-${index+2}`,traversal:{direction:directions[index]!,from:proposals[index]!.from,to:proposals[index]!.to}})),interfaceConflicts,unresolvedInputReferences:[...new Set(unresolvedInputReferences)],externalInputs:steps.flatMap(s=>s.externalInputs.map(path=>({step:s.id,entryId:s.entryId,path}))),gaps:[...interfaceConflicts.map(c=>`${c.step}: input contracts disagree between candidate proofs`),...new Set(unresolvedInputReferences),...steps.filter(s=>s.parameterCoverage!=='complete').map(s=>`${s.id}: incomplete input contract`),'task-specific preconditions and identifier selection require validation','MCP runtime envelopes and tool errors require runtime validation','execution requires an explicit task contract and DSH Profile'],executable:false,runtimeVerified:false,semanticSupport:'unverified'}
}

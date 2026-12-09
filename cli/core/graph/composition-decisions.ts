import type {CompositionCandidateStore} from './composition-candidates.js'
import {interfaceDigest} from './interface-contracts.js'

export interface DecisionEvidence {candidateId:string;snapshotId:string;quote:string}
type Origin={kind:'maintainer-source-review'}|{kind:'llm-source-review';inputRef:string;resultRef:string}
interface DecisionBase {reviewId:string;candidateId:string;reason:string;evidence:DecisionEvidence[];origin:Origin}
export type CompositionDecisionInput=DecisionBase&({action:'withdraw'|'restore'|'confirm';replacementId?:never}|{action:'supersede';replacementId:string})
export type CompositionDecision=CompositionDecisionInput&{id:string;previous:string|null;registryDigest:string}
export interface CompositionQuality {schemaVersion:1;artifact:'dsh-med-composition-quality';events:CompositionDecision[]}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const keys=(v:Record<string,unknown>,allowed:string[])=>{if(Object.keys(v).some(k=>!allowed.includes(k)))throw Error('unknown composition decision field')}
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.trim().length>0&&v.length<=max
const pair=(a:string,b:string)=>[a,b].sort().join('\n')

export function parseCompositionDecisionInput(raw:unknown,store:CompositionCandidateStore):CompositionDecisionInput{
  if(!object(raw))throw Error('invalid composition decision')
  keys(raw,['reviewId','candidateId','action','reason','evidence','origin','replacementId'])
  if(!text(raw.reviewId,100)||!/^[A-Za-z0-9._:-]+$/.test(raw.reviewId)||!['withdraw','restore','supersede','confirm'].includes(String(raw.action))||!text(raw.reason,2000)||!Array.isArray(raw.evidence)||raw.evidence.length<1||raw.evidence.length>8)throw Error('invalid composition decision identity/reason/evidence')
  const candidate=store.candidates.find(c=>c.id===raw.candidateId)
  if(!candidate)throw Error('decision must reference an archived candidate')
  const replacement=raw.action==='supersede'?store.candidates.find(c=>c.id===raw.replacementId):undefined
  if(raw.action==='supersede'&&(!replacement||replacement.id===candidate.id||pair(replacement.proposal.from,replacement.proposal.to)!==pair(candidate.proposal.from,candidate.proposal.to)))throw Error('replacement must be another proof for the same exact endpoint pair')
  if(raw.action!=='supersede'&&raw.replacementId!==undefined)throw Error('only supersede can specify replacementId')
  for(const e of raw.evidence){
    if(!object(e)||!text(e.quote,1200)||e.quote.length<8||![candidate.id,replacement?.id].includes(String(e.candidateId)))throw Error('decision evidence must reference the reviewed or replacement proof')
    keys(e,['candidateId','snapshotId','quote'])
    const c=store.candidates.find(c=>c.id===e.candidateId)!,proof=store.interfaces.find(p=>p.digest===c.interfaceStoreRef)?.store,s=proof?.snapshots.find(s=>s.id===e.snapshotId)
    const owners=proof?.interfaces.filter(i=>[c.proposal.from,c.proposal.to].includes(i.entryId)).map(i=>i.source)??[]
    if(!s||!s.content.includes(e.quote)||!owners.some(o=>o.repository.toLowerCase()===s.repository.toLowerCase()&&o.revision===s.revision))throw Error('decision quote must match captured endpoint source')
  }
  const origin=raw.origin
  if(!object(origin)||!['maintainer-source-review','llm-source-review'].includes(String(origin.kind)))throw Error('invalid composition review origin')
  keys(origin,origin.kind==='llm-source-review'?['kind','inputRef','resultRef']:['kind'])
  if(origin.kind==='llm-source-review'){
    if(!sha(origin.inputRef)||!sha(origin.resultRef))throw Error('quality review needs archived model references')
    const get=(ref:string)=>{const a=store.artifacts.find(a=>a.digest===ref);if(!a||interfaceDigest(a.value)!==ref)throw Error('missing/tampered quality model archive');return a.value}
    const request=get(origin.inputRef),result=get(origin.resultRef)
    if(!object(request)||request.purpose!=='composition-quality-review'||request.candidateId!==candidate.id||request.proposalDigest!==interfaceDigest(candidate.proposal)||request.interfaceStoreRef!==candidate.interfaceStoreRef||!text(request.user,200000)||!text(request.system,20000)||!text(request.model,100)||interfaceDigest(JSON.parse(request.user).proposal)!==interfaceDigest(candidate.proposal))throw Error('quality review request does not match candidate/proposal/source')
    if(!object(result)||result.httpStatus!==200||typeof result.content!=='string'||typeof result.raw!=='string'||typeof result.reportedModel!=='string')throw Error('invalid quality model response')
    const envelope=JSON.parse(result.raw),review=JSON.parse(result.content)
    if(envelope?.choices?.[0]?.message?.content!==result.content||envelope?.model!==result.reportedModel||review.verdict!==(['restore','confirm'].includes(String(raw.action))?'keep':'withdraw')||review.reason!==raw.reason||interfaceDigest(review.evidence)!==interfaceDigest(raw.evidence)||(raw.action==='supersede'?review.replacementId!==raw.replacementId:review.replacementId!=null))throw Error('quality decision does not match archived model verdict')
  }
  return raw as unknown as CompositionDecisionInput
}

export function parseCompositionQuality(raw:unknown,store:CompositionCandidateStore):CompositionQuality{
  if(!object(raw)||raw.schemaVersion!==1||raw.artifact!=='dsh-med-composition-quality'||!Array.isArray(raw.events)||raw.events.length>10000)throw Error('invalid composition quality ledger')
  keys(raw,['schemaVersion','artifact','events']);let previous:string|null=null
  const seen=new Set<string>(),latest=new Map<string,CompositionDecision>()
  for(const value of raw.events){
    if(!object(value))throw Error('invalid composition decision event')
    const {id,previous:link,registryDigest,...input}=value
    if(id!==interfaceDigest({previous:link,registryDigest,...input})||link!==previous||!sha(registryDigest)||seen.has(String(input.reviewId)))throw Error('invalid composition quality event chain')
    const event=parseCompositionDecisionInput(input,store)
    if(event.action==='restore'&&!['withdraw','supersede'].includes(latest.get(event.candidateId)?.action??''))throw Error('restore must follow a withdrawal or supersession')
    if(event.action==='confirm'&&['withdraw','supersede'].includes(latest.get(event.candidateId)?.action??''))throw Error('confirm cannot bypass a withdrawal or supersession; use restore')
    seen.add(event.reviewId);latest.set(event.candidateId,value as unknown as CompositionDecision);previous=String(id)
  }
  for(const start of latest.keys()){
    const visited=new Set<string>();let at:string|undefined=start
    while(at){if(visited.has(at))throw Error('composition replacement chain contains a cycle');visited.add(at);const event=latest.get(at);at=event?.action==='supersede'?event.replacementId:undefined}
  }
  return raw as unknown as CompositionQuality
}
export function latestCompositionDecision(store:CompositionCandidateStore,id:string){return store.quality?.events.findLast(e=>e.candidateId===id)}
export function openCompositionReviews(store:CompositionCandidateStore,from:string,to:string){
  const latest=new Map((store.quality?.events??[]).map(e=>[e.candidateId,e]))
  return [...latest.values()].filter(e=>{const c=store.candidates.find(c=>c.id===e.candidateId);return e.action==='withdraw'&&c&&pair(c.proposal.from,c.proposal.to)===pair(from,to)})
}

/** Same reviewId is consumed once, even if a later review restored the candidate. */
export function appendCompositionDecision(store:CompositionCandidateStore,raw:unknown,registryDigest:string){
  const input=parseCompositionDecisionInput(raw,store),quality=store.quality??{schemaVersion:1 as const,artifact:'dsh-med-composition-quality' as const,events:[]}
  parseCompositionQuality(quality,store)
  const old=quality.events.find(e=>e.reviewId===input.reviewId)
  if(old){const {id,previous,registryDigest:oldRegistry,...prior}=old;if(interfaceDigest(prior)!==interfaceDigest(input))throw Error('reviewId already names a different decision');return {store,decision:old,newEvents:0}}
  if(!sha(registryDigest))throw Error('invalid decision registry digest')
  const body={...input,previous:quality.events.at(-1)?.id??null,registryDigest},decision={id:interfaceDigest(body),...body},next={...store,quality:{...quality,events:[...quality.events,decision]}}
  parseCompositionQuality(next.quality,next)
  return {store:next,decision,newEvents:1}
}

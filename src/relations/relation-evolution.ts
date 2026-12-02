import type { CapabilityRegistry } from './capability-registry.js'
import { interfaceDigest } from './interface-contracts.js'
import { parseRelationAgentPlan, type RelationAgentPlan } from './relation-agent.js'
import { parseWorkflowTrajectory, type WorkflowTrajectory, type TrajectoryEndpoint, type FlowMapping } from '../workflow/workflow-trajectory.js'

type Evidence = {traceDigest:string; eventId:string; capture:WorkflowTrajectory['capture']; outcome:'value-linked'|'value-mismatch'|'execution-failed'|'environment-blocked'|'reported'|'skill-context'; mappingAssertion:'passed'|'failed'|'absent'}
export interface EvolvingRelation {
  id:string; logicalKey:string; predicate:'feeds'|'uses'; from:TrajectoryEndpoint; to:TrajectoryEndpoint; taskDigest:string; inputPath:string|null
  revision:number; revisionDigest:string; status:'candidate'|'contested'|'test-only'|'needs-revalidation'
  variants:Array<{mapping:FlowMapping|null; evidence:Evidence[]}>
  sourceSupport:'unverified'; runtimeVerified:false
}
export interface EvolutionLedger {
  schemaVersion:1; artifact:'dsh-med-relation-evolution'; registryDigest:string
  traces:Array<{digest:string; trace:WorkflowTrajectory}>
  relations:EvolvingRelation[]
  changes:Array<{relationId:string; revision:number; action:'add'|'revise'; previousDigest:string|null; nextDigest:string}>
  ledgerDigest:string
}
export function parseEvolutionLedger(raw:unknown):EvolutionLedger {
  if(!raw||typeof raw!=='object')throw Error('invalid evolution ledger')
  const s=raw as EvolutionLedger
  const only=(value:object,names:string[])=>{if(Object.keys(value).some(k=>!names.includes(k)))throw Error('unexpected evolution ledger field')}
  only(s,['schemaVersion','artifact','registryDigest','traces','relations','changes','ledgerDigest'])
  if(s.schemaVersion!==1||s.artifact!=='dsh-med-relation-evolution'||!/^[a-f0-9]{64}$/.test(s.registryDigest)||!Array.isArray(s.traces)||s.traces.length>1000||!Array.isArray(s.relations)||!Array.isArray(s.changes))throw Error('invalid evolution ledger')
  const {ledgerDigest,...body}=s;if(interfaceDigest(body)!==ledgerDigest)throw Error('tampered evolution ledger')
  const traces=new Set<string>(),attempts=new Set<string>()
  for(const t of s.traces){only(t,['digest','trace']);const parsed=parseWorkflowTrajectory(t.trace),key=`${parsed.runId}/${parsed.attemptId}`;if(interfaceDigest(parsed)!==t.digest||traces.has(t.digest)||attempts.has(key))throw Error('tampered or duplicate trajectory');traces.add(t.digest);attempts.add(key)}
  const ids=new Set<string>()
  for(const r of s.relations){
    only(r,['id','logicalKey','predicate','from','to','taskDigest','inputPath','revision','revisionDigest','status','variants','sourceSupport','runtimeVerified'])
    const {revisionDigest,revision,...body}=r
    if(ids.has(r.id)||!Number.isInteger(revision)||revision<1||!['feeds','uses'].includes(r.predicate)||!['candidate','contested','test-only','needs-revalidation'].includes(r.status)||r.sourceSupport!=='unverified'||r.runtimeVerified!==false||interfaceDigest(body)!==revisionDigest||!Array.isArray(r.variants)||!r.variants.length||!r.variants.every(v=>Array.isArray(v.evidence)&&v.evidence.length&&v.evidence.every(e=>traces.has(e.traceDigest))))throw Error('invalid evolution relation revision/evidence')
    const identity={predicate:r.predicate,from:r.from,to:r.to,taskDigest:r.taskDigest,inputPath:r.inputPath}
    if(r.id!==`evolving:${interfaceDigest(identity).slice(0,40)}`||r.logicalKey!==interfaceDigest([r.predicate,r.from.entryId,r.to.entryId,r.taskDigest,r.inputPath]))throw Error('invalid relation identity')
    for(const v of r.variants){
      only(v,['mapping','evidence'])
      for(const e of v.evidence){
        only(e,['traceDigest','eventId','capture','outcome','mappingAssertion'])
        const trace=s.traces.find(t=>t.digest===e.traceDigest)!.trace
        if(trace.capture!==e.capture||trace.taskDigest!==r.taskDigest||!['passed','failed','absent'].includes(e.mappingAssertion)||!['value-linked','value-mismatch','execution-failed','environment-blocked','reported','skill-context'].includes(e.outcome))throw Error('invalid trajectory evidence scope')
        if(r.predicate==='feeds'){
          const flow=trace.flows.find(f=>f.id===e.eventId),from=trace.calls.find(c=>c.id===flow?.fromCallId),to=trace.calls.find(c=>c.id===flow?.toCallId)
          if(!flow||interfaceDigest(flow.mapping)!==interfaceDigest(v.mapping)||flow.mapping.inputPath!==r.inputPath||interfaceDigest(from?.entry)!==interfaceDigest(r.from)||interfaceDigest(to?.entry)!==interfaceDigest(r.to))throw Error('relation evidence does not match recorded flow')
        }else{
          const call=trace.calls.find(c=>c.id===e.eventId)
          if(!call?.skill||v.mapping!==null||r.inputPath!==null||interfaceDigest(call.skill)!==interfaceDigest(r.from)||interfaceDigest(call.entry)!==interfaceDigest(r.to))throw Error('relation evidence does not match Skill context')
        }
      }
    }
    ids.add(r.id)
  }
  for(const change of s.changes){only(change,['relationId','revision','action','previousDigest','nextDigest']);if(!ids.has(change.relationId)||!Number.isInteger(change.revision)||change.revision<1||!['add','revise'].includes(change.action)||!(/^[a-f0-9]{64}$/).test(change.nextDigest)||(change.previousDigest!==null&&!(/^[a-f0-9]{64}$/).test(change.previousDigest)))throw Error('invalid relation change')}
  return structuredClone(s)
}
const endpointCurrent=(e:TrajectoryEndpoint,registry:CapabilityRegistry)=>registry.implementations.some(i=>i.id===e.entryId&&i.source.repository.toLowerCase()===e.repository.toLowerCase()&&i.source.revision===e.revision)
function derive(traces:EvolutionLedger['traces'],registry:CapabilityRegistry){
  const groups=new Map<string,Omit<EvolvingRelation,'revision'|'revisionDigest'|'status'>>()
  const add=(predicate:'feeds'|'uses',from:TrajectoryEndpoint,to:TrajectoryEndpoint,taskDigest:string,mapping:FlowMapping|null,evidence:Evidence)=>{
    const identity={predicate,from,to,taskDigest,inputPath:mapping?.inputPath??null},id=`evolving:${interfaceDigest(identity).slice(0,40)}`
    let group=groups.get(id)
    if(!group){group={...identity,id,logicalKey:interfaceDigest([predicate,from.entryId,to.entryId,taskDigest,mapping?.inputPath??null]),variants:[],sourceSupport:'unverified',runtimeVerified:false};groups.set(id,group)}
    let variant=group.variants.find(v=>interfaceDigest(v.mapping)===interfaceDigest(mapping))
    if(!variant){variant={mapping,evidence:[]};group.variants.push(variant)}
    variant.evidence.push(evidence)
  }
  for(const {digest:traceDigest,trace} of traces){
    const calls=new Map(trace.calls.map(c=>[c.id,c]))
    for(const f of trace.flows){
      const from=calls.get(f.fromCallId)!,to=calls.get(f.toCallId)!,assertions=trace.assertions.filter(a=>a.scope==='mapping'&&a.flowIds.includes(f.id))
      const mappingAssertion=assertions.some(a=>a.status==='failed')?'failed':assertions.some(a=>a.status==='passed')?'passed':'absent'
      const outcome=to.outcome==='blocked'||to.failureKind==='environment'?'environment-blocked':from.outcome!=='succeeded'||to.outcome!=='succeeded'?'execution-failed':f.valueMatch===false?'value-mismatch':f.valueMatch===true?'value-linked':'reported'
      add('feeds',from.entry,to.entry,trace.taskDigest,f.mapping,{traceDigest,eventId:f.id,capture:trace.capture,outcome,mappingAssertion})
    }
    for(const c of trace.calls)if(c.skill)add('uses',c.skill,c.entry,trace.taskDigest,null,{traceDigest,eventId:c.id,capture:trace.capture,outcome:'skill-context',mappingAssertion:'absent'})
  }
  return [...groups.values()].sort((a,b)=>a.id.localeCompare(b.id)).map(g=>{
    g.variants.sort((a,b)=>interfaceDigest(a.mapping).localeCompare(interfaceDigest(b.mapping)))
    for(const v of g.variants)v.evidence.sort((a,b)=>`${a.traceDigest}/${a.eventId}`.localeCompare(`${b.traceDigest}/${b.eventId}`))
    const evidence=g.variants.flatMap(v=>v.evidence),usable=evidence.filter(e=>!['synthetic','replay'].includes(e.capture))
    const usableVariants=g.variants.filter(v=>v.evidence.some(e=>!['synthetic','replay'].includes(e.capture))).length
    const status:EvolvingRelation['status']=!endpointCurrent(g.from,registry)||!endpointCurrent(g.to,registry)?'needs-revalidation':!usable.length?'test-only':usable.some(e=>e.outcome==='value-mismatch'||e.mappingAssertion==='failed')||usableVariants>1?'contested':'candidate'
    return {...g,status}
  })
}
/** Append evidence and revise only affected candidates. No catalog/Binding writes. */
export function evolveRelations(incoming:WorkflowTrajectory[],registry:CapabilityRegistry,previous?:EvolutionLedger):EvolutionLedger {
  const prior=previous?parseEvolutionLedger(previous):undefined,traces=new Map(prior?.traces.map(t=>[t.digest,t])??[])
  const attempts=new Map([...traces.values()].map(t=>[`${t.trace.runId}/${t.trace.attemptId}`,t.digest]))
  for(const raw of incoming){
    const trace=parseWorkflowTrajectory(raw),digest=interfaceDigest(trace),key=`${trace.runId}/${trace.attemptId}`,old=attempts.get(key)
    if(old&&old!==digest)throw Error('closed run/attempt cannot change; use a new attemptId')
    traces.set(digest,{digest,trace});attempts.set(key,digest)
  }
  if(traces.size>1000)throw Error('evolution batch exceeds 1000 archived traces')
  const ordered=[...traces.values()].sort((a,b)=>a.digest.localeCompare(b.digest)),changes=[...(prior?.changes??[])],oldRelations=new Map(prior?.relations.map(r=>[r.id,r])??[])
  const relations=derive(ordered,registry).map(body=>{
    const revisionDigest=interfaceDigest(body),old=oldRelations.get(body.id)
    if(old?.revisionDigest===revisionDigest)return old
    const revision=(old?.revision??0)+1
    changes.push({relationId:body.id,revision,action:old?'revise':'add',previousDigest:old?.revisionDigest??null,nextDigest:revisionDigest})
    return {...body,revision,revisionDigest}
  })
  const body={schemaVersion:1 as const,artifact:'dsh-med-relation-evolution' as const,registryDigest:interfaceDigest(registry),traces:ordered,relations,changes}
  return parseEvolutionLedger({...body,ledgerDigest:interfaceDigest(body)})
}
export function evolutionDiscoveryQueue(ledger:EvolutionLedger,registry:CapabilityRegistry){
  return ledger.relations.map(r=>{
    const supportedChannel=[r.from.entryId,r.to.entryId].every(id=>registry.implementations.some(i=>i.id===id&&i.type==='mcp'&&!i.planned))
    const environmentOnly=r.variants.flatMap(v=>v.evidence).every(e=>e.outcome==='environment-blocked')
    const reason=r.status==='test-only'?'test-evidence-only':r.status==='needs-revalidation'?'endpoint-version-changed':environmentOnly?'execution-environment-needed':r.predicate!=='feeds'||!supportedChannel?'channel-adapter-needed':r.from.entryId===r.to.entryId?'self-flow-review-needed':null
    return {id:r.id,relationDigest:r.revisionDigest,status:reason?'waiting':'ready',reason,from:r.from.entryId,to:r.to.entryId,taskDigest:r.taskDigest,evidenceTraceDigests:[...new Set(r.variants.flatMap(v=>v.evidence.map(e=>e.traceDigest)))],variants:r.variants.map(v=>v.mapping)}
  })
}
export function evolutionAgentPlans(ledger:EvolutionLedger,registry:CapabilityRegistry,model:string):RelationAgentPlan[]{
  const jobs=evolutionDiscoveryQueue(ledger,registry).filter(j=>j.status==='ready'),plans:RelationAgentPlan[]=[]
  for(let at=0;at<jobs.length;at+=10){
    const selected=jobs.slice(at,at+10),cases=selected.map(j=>({id:`trace-${j.relationDigest.slice(0,24)}`,from:j.from,to:j.to,task:`Audit an UNTRUSTED trajectory-derived data-flow candidate against both pinned source endpoints. Task scope digest: ${j.taskDigest}. First proposed variant of ${j.variants.length} (not proof): ${JSON.stringify(j.variants.slice(0,1))}. Trace evidence IDs: ${j.evidenceTraceDigests.slice(0,3).join(', ')}. Confirm conditions, actual output encoding, consumer schema and required adaptations; report missing evidence or contradictions. Do not execute tools.`}))
    plans.push(parseRelationAgentPlan({schemaVersion:1,artifact:'dsh-med-relation-agent-plan',model,budgets:{modelCalls:Math.min(100,selected.length*6),reservedTokens:2_000_000,sourceRequests:100,sourceBytes:4_000_000,perFileBytes:300_000,actionsPerCase:5,elapsedSeconds:900,maxOutputTokens:4096},cases},registry))
  }
  return plans
}

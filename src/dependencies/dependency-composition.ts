// LOCKED: false
import {nativeRegistry} from '../inventory/user-inventory.js'
import type {CapabilityRegistry} from '../relations/capability-registry.js'
import {companionPlan,type DependencyBundle} from './dependency-inference.js'
import {interfaceDigest,interfaceTextDigest} from '../relations/interface-contracts.js'
import {requireDirectoryReference} from '../directory/directory-reference.js'

type Citation={source:string;revision:string;quoteExcerpt:string;quoteLength:number;quoteSha256:string;excerptOnly:boolean;contentSha256:string;contentDigestEncoding:string;sourceTruncationRisk:boolean|null}
export interface ContextEdge {id:string;from:string;to:string;relation:'uses'|'requires';origin:'source-declaration'|'llm-proposal'|'user-declaration';basis:'explicit'|'inferred';necessity:'required'|'conditional'|'optional'|'unknown';condition:string|null;reason:string;sourceCitations:Citation[];omittedCitations:number;evidenceCommand:string;runtimeVerified:false;supportRole?:string;invocationVerified?:false;requirednessEstablished?:false}
const citation=(source:string,revision:string,quote:string,contentSha256:string,contentDigestEncoding:string,sourceTruncationRisk:boolean|null=null):Citation=>({source,revision,quoteExcerpt:quote.slice(0,900),quoteLength:quote.length,quoteSha256:interfaceTextDigest(quote),excerptOnly:quote.length>900,contentSha256,contentDigestEncoding,sourceTruncationRisk})

/** Bounded reading of archived dependency claims. No inferred execution order, field mapping or tool call. */
export function composeDependencyContext(registry:CapabilityRegistry,bundle:DependencyBundle|undefined,id:string,{maxDepth=1,maxEntries=12,maxEdges=64}={}){
  if(!Number.isInteger(maxDepth)||maxDepth<0||maxDepth>3||!Number.isInteger(maxEntries)||maxEntries<1||maxEntries>24||!Number.isInteger(maxEdges)||maxEdges<1||maxEdges>96)throw Error('dependency composition limits: depth 0-3, entries 1-24, edges 1-96')
  if(bundle&&bundle.registryDigest!==interfaceDigest(nativeRegistry(registry)))throw Error('stale dependency composition bundle')
  const root=requireDirectoryReference(registry,id).entry
  const queue=[{id:root.id,depth:0}],seen=new Set([root.id]),edges:ContextEdge[]=[],edgeIds=new Set<string>()
  const nodes:Array<{entry:typeof root;depth:number;analysisStatus:string;role:string|null;usageInstructions:string|null;analysisProvenance:ReturnType<typeof companionPlan>['analysisProvenance'];sourceReferences:string[];suggestedQueries:string[];unresolvedToolReferences:CapabilityRegistry['unresolved'];commands:{companions:string[];relations:string[]};retrievalHints:Array<{id:string;type:string;source:typeof root.source;status:'retrieval-candidate-only'}>}>=[]
  const requirements:Array<{from:string;id:string;origin:'llm-proposal';dependencyKind:string;toolHint:string;relation:string;necessity:string;basis:string;condition:string;reason:string;searchQueries:string[];evidenceCommand:string;sourceCitations:Citation[];omittedCitations:number}>=[]
  const frontier:Array<{from:string;targetId:string|null;relation:string;reason:'depth-limit'|'entry-limit'|'edge-limit'|'unresolved-target'|'planned-entry';evidenceId:string}>=[]
  let omittedFrontier=0,omittedRequirements=0
  const pending=(item:typeof frontier[number])=>{if(frontier.length<64)frontier.push(item);else omittedFrontier++}
  for(let index=0;index<queue.length;index++){
    const current=queue[index]!,plan=companionPlan(registry,bundle,current.id),entry=plan.entry
    nodes.push({entry,depth:current.depth,analysisStatus:plan.analysisStatus,role:plan.role,usageInstructions:plan.usageInstructions,analysisProvenance:plan.analysisProvenance,sourceReferences:plan.sourceReferences,suggestedQueries:plan.suggestedQueries,unresolvedToolReferences:registry.unresolved.filter(r=>r.from===entry.id),commands:{companions:['dsh-med','companions',entry.id,'--json'],relations:['dsh-med','relations',entry.id,'--json']},retrievalHints:plan.retrievalCandidates.slice(0,5).map(e=>({id:e.id,type:e.type,source:e.source,status:'retrieval-candidate-only'}))})
    const claims:ContextEdge[]=[]
    for(const r of plan.declaredRelations.filter(r=>registry.implementations.some(e=>e.id===r.to))){
      if(r.type==='provides')continue
      claims.push({id:r.id,from:entry.id,to:r.to,relation:r.type,origin:r.evidence.kind==='user-declaration'?'user-declaration':'source-declaration',basis:'explicit',necessity:r.type==='requires'?'conditional':'unknown',condition:r.condition,reason:r.evidence.kind==='user-declaration'?'User-supplied relation; applicability and independent source review remain unverified.':r.type==='requires'?'Task-scoped source dependency; check the declared condition.':'Source reference does not establish necessity, call order or data flow.',sourceCitations:[citation(r.evidence.source,entry.source.revision,r.evidence.quote,r.evidence.contentSha256,'raw-utf8')],omittedCitations:0,evidenceCommand:`dsh-med evidence '${r.id}' --json`,runtimeVerified:false})
    }
    for(const d of plan.proposedDependencies.filter(d=>d.dependencyKind==='tool'&&d.targetId!==null)){
      if(d.relation!=='uses'&&d.relation!=='requires')throw Error('resource membership cannot be a tool dependency edge')
      claims.push({id:d.id,from:entry.id,to:d.targetId!,relation:d.relation,origin:'llm-proposal',basis:d.basis,necessity:d.necessity,condition:d.condition,reason:d.reason,sourceCitations:d.evidence.slice(0,3).map(e=>citation(e.source,e.revision,e.quote,e.contentSha256,e.contentDigestEncoding,e.truncationRisk)),omittedCitations:Math.max(0,d.evidence.length-3),evidenceCommand:d.evidenceCommand,runtimeVerified:false,...(d.supportRole?{supportRole:d.supportRole,invocationVerified:false,requirednessEstablished:false}:{})})
    }
    for(const d of plan.proposedDependencies.filter(d=>d.dependencyKind!=='tool'||d.targetId===null)){
      if(requirements.length<96)requirements.push({from:entry.id,id:d.id,origin:'llm-proposal',dependencyKind:d.dependencyKind,toolHint:d.toolHint,relation:d.relation,necessity:d.necessity,basis:d.basis,condition:d.condition,reason:d.reason,searchQueries:d.searchQueries,evidenceCommand:d.evidenceCommand,sourceCitations:d.evidence.slice(0,3).map(e=>citation(e.source,e.revision,e.quote,e.contentSha256,e.contentDigestEncoding,e.truncationRisk)),omittedCitations:Math.max(0,d.evidence.length-3)});else omittedRequirements++
      if(d.dependencyKind==='tool')pending({from:entry.id,targetId:null,relation:d.relation,reason:'unresolved-target',evidenceId:d.id})
    }
    for(const claim of claims){
      if(edgeIds.has(claim.id))continue
      const target=registry.implementations.find(e=>e.id===claim.to)
      if(!target){pending({from:entry.id,targetId:claim.to,relation:claim.relation,reason:'unresolved-target',evidenceId:claim.id});continue}
      const isNew=!seen.has(target.id)
      const reason=entry.planned?'planned-entry':isNew&&current.depth>=maxDepth?'depth-limit':isNew&&seen.size>=maxEntries?'entry-limit':edges.length>=maxEdges?'edge-limit':null
      if(reason){pending({from:entry.id,targetId:target.id,relation:claim.relation,reason,evidenceId:claim.id});continue}
      if(isNew){seen.add(target.id);queue.push({id:target.id,depth:current.depth+1})}
      edges.push(claim);edgeIds.add(claim.id)
    }
  }
  const cycles:string[][]=[],done=new Set<string>(),active:string[]=[]
  const visit=(id:string)=>{const at=active.indexOf(id);if(at>=0){if(cycles.length<24)cycles.push([...active.slice(at),id]);return}if(done.has(id))return;active.push(id);for(const e of edges.filter(e=>e.from===id))visit(e.to);active.pop();done.add(id)}
  visit(root.id)
  return {schemaVersion:1,kind:'dsh-med-dependency-composition-context',requestedId:id,rootId:root.id,registryDigest:interfaceDigest(registry),dependencyBundleDigest:bundle?interfaceDigest(bundle):null,status:'requires-task-selection-and-runtime-validation',scope:'bounded archive of dependency claims; not an execution plan',limits:{maxDepth,maxEntries,maxEdges},nodes,edges,requirements,frontier,omittedFrontier,omittedRequirements,truncated:omittedFrontier>0||omittedRequirements>0||frontier.some(f=>f.reason.endsWith('limit')),cycles,analysisCoverage:{analyzed:nodes.filter(n=>n.analysisStatus==='llm-proposed').length,notAnalyzed:nodes.filter(n=>n.analysisStatus==='not-analyzed').length},selectionRequired:true,executionOrder:'not-inferred',parameterMappings:'not-inferred',checks:['Check every edge condition against the intended task; optional/conditional uses are not mandatory requirements.','Source-declared claims, LLM explicit interpretations, inferred proposals and retrieval hints retain their separate origins.','Resolve runtime, configuration, data/resource and repository prerequisites; verify selected tools in the intended DSH Profile.','Membership contains/exposes does not establish task order or output-to-input mappings.','Use evidence commands for full quotations and integrity checks; the excerpts here may be clipped.'],executable:false,runtimeVerified:false,semanticSupport:'unverified'}
}

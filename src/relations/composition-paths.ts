import type {CapabilityRegistry} from './capability-registry.js'
import {compositionApplicability,composeCandidateChain,type CompositionCandidateStore} from './composition-candidates.js'

export interface CompositionPathOptions {maxHops?:number;limit?:number;maxExpansions?:number}
type Edge={candidateId:string;from:string;to:string;direction:'forward'|'reverse-shared-input'}
export interface CompositionPathResult {
  schemaVersion:1;kind:'dsh-med-composition-paths';from:string;to:string;status:'found'|'no-route-within-bounds'
  bounds:{maxHops:number;limit:number;maxExpansions:number};expansions:number;truncated:boolean;stopReason:string|null
  routes:Array<{edges:Edge[];draft:ReturnType<typeof composeCandidateChain>}>;unavailableCandidates:Array<{candidateId:string;reasons:string[]}>
  evidenceScope:string;executable:false;runtimeVerified:false
}
/** Bounded enumeration over the exact archived candidate graph; no fuzzy matching or execution. */
export function findCompositionPaths(from:string,to:string,store:CompositionCandidateStore|undefined,registry:CapabilityRegistry,{maxHops=4,limit=5,maxExpansions=2000}:CompositionPathOptions={}):CompositionPathResult{
  if(!Number.isInteger(maxHops)||maxHops<1||maxHops>8||!Number.isInteger(limit)||limit<1||limit>20||!Number.isInteger(maxExpansions)||maxExpansions<1||maxExpansions>10000)throw Error('composition path bounds: hops 1-8, limit 1-20, expansions 1-10000')
  if(from===to)throw Error('composition path endpoints must be distinct')
  for(const id of [from,to])if(!registry.implementations.some(e=>e.id===id&&!e.planned))throw Error(`unknown or planned composition Entry: ${id}`)
  const adjacency=new Map<string,Edge[]>(),unavailable:Array<{candidateId:string;reasons:string[]}>=[]
  const add=(edge:Edge)=>adjacency.set(edge.from,[...(adjacency.get(edge.from)??[]),edge])
  for(const c of store?.candidates??[]){
    const state=compositionApplicability(c,store!,registry)
    if(state.status!=='active'){unavailable.push({candidateId:c.id,reasons:state.reasons});continue}
    add({candidateId:c.id,from:c.proposal.from,to:c.proposal.to,direction:'forward'})
    if(c.proposal.relationKind==='shared-input')add({candidateId:c.id,from:c.proposal.to,to:c.proposal.from,direction:'reverse-shared-input'})
  }
  for(const edges of adjacency.values())edges.sort((a,b)=>{const x=a.to+'\n'+a.candidateId+'\n'+a.direction,y=b.to+'\n'+b.candidateId+'\n'+b.direction;return x<y?-1:x>y?1:0})
  const queue:Array<{at:string;visited:Set<string>;edges:Edge[]}>=[{at:from,visited:new Set([from]),edges:[]}]
  const routes:Array<{edges:Edge[];draft:ReturnType<typeof composeCandidateChain>}>=[]
  let cursor=0,expansions=0,truncated=false,stopReason:string|null=null
  search:while(cursor<queue.length){
    const path=queue[cursor++]!
    if(path.edges.length>=maxHops)continue
    for(const edge of adjacency.get(path.at)??[]){
      if(expansions>=maxExpansions){truncated=true;stopReason='expansion-limit';break search}
      expansions++
      if(path.visited.has(edge.to))continue
      const edges=[...path.edges,edge]
      if(edge.to===to){
        const draft=composeCandidateChain(edges.map(e=>e.candidateId),store,registry,{directions:edges.map(e=>e.direction)})
        routes.push({edges,draft})
        if(routes.length>=limit){truncated=true;stopReason='route-limit';break search}
      }else if(edges.length<maxHops)queue.push({at:edge.to,visited:new Set([...path.visited,edge.to]),edges})
    }
  }
  return {schemaVersion:1,kind:'dsh-med-composition-paths',from,to,status:routes.length?'found':'no-route-within-bounds',bounds:{maxHops,limit,maxExpansions},expansions,truncated,stopReason,routes,unavailableCandidates:unavailable,evidenceScope:'exact archived candidates; dependency hints and semantic matches are not edges',executable:false,runtimeVerified:false}
}

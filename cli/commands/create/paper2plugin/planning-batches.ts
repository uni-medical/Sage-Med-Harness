// LOCKED: false
import assert from 'node:assert/strict'
import type {Need,Proof} from './routing.js'
import {maxConcurrentModelCalls} from '../../metaharness/settings.js'
import {readBatchConcurrency} from '../../metaharness/batch-quota.js'
import {settleLimited} from '../../../core/shared/parallel.js'

// A batch bounds work per response, independently of the model's context limit.
// Leave two adjacent passages on both sides for rules spanning a cut.
export function passageBatches(passages: (Proof & {passageId:number})[], targetChars=48_000) {
  assert(Number.isSafeInteger(targetChars) && targetChars>0)
  const weights = passages.map(p=>JSON.stringify(p).length+1)
  const total = weights.reduce((a,b)=>a+b,0)
  const count = Math.max(1,Math.min(passages.length, Math.ceil(total / targetChars)))
  const batches = []
  let start = 0, consumed = 0
  for (let i=1;i<=count;i++) {
    let end = start
    while (end < passages.length - (count-i) && (end===start || consumed < total*i/count)) {
      consumed += weights[end++]!
    }
    const left = Math.max(0,start-2), right = Math.min(passages.length,end+2)
    batches.push({start,end,left,right,passages:passages.slice(left,right)})
    start = end
  }
  return batches
}

export function assessmentBatches(needs: Need[]) {
  const size = Math.ceil(needs.length / Math.max(1,Math.ceil(needs.length / 4)))
  const batches: Need[][] = []
  for (let i=0;i<needs.length;i+=size) batches.push(needs.slice(i,i+size))
  return batches
}

// Start only as many independent requests as the current local quota can
// actually run. Otherwise windows wait under their own request deadlines
// and a valid long source may look incomplete before a model has read it.
export async function settleBatches<T,U>(batches:T[],run:(batch:T,index:number)=>Promise<U>,maximum=32) {
  assert(Number.isSafeInteger(maximum) && maximum>=1 && maximum<=32,'invalid model batch concurrency')
  if (!batches.length) return []
  const root=process.env.DSH_MED_BATCH_QUOTA_DIR
  const ceiling=Math.min(batches.length,maximum,maxConcurrentModelCalls())
  return settleLimited(batches,run,ceiling,root?()=>readBatchConcurrency(root):undefined)
}

export async function mapBatches<T,U>(batches:T[],run:(batch:T,index:number)=>Promise<U>) {
  return (await settleBatches(batches,run)).map(answer=>{
    if (answer.status==='rejected') throw answer.reason
    return answer.value
  })
}

export async function collectBatches<T,U>(batches:T[],run:(batch:T,index:number)=>Promise<U[]>) {
  return (await mapBatches(batches,run)).flat()
}

function finding(need:Need) {
  return JSON.stringify([need.input,need.operation,need.output,need.success,need.constraints,need.evidence,need.supplementaryEvidence])
}

// Keep different findings even if two independent calls chose the same ID.
// The grouping pass handles semantic overlap using the complete set of IDs.
export function mergeExtracted(needs: Need[]) {
  const used = new Set<string>(), seen = new Set<string>()
  const reserved = new Set(needs.map(n=>n.id))
  const result: Need[]=[]
  for (const n of needs) {
    const key = finding(n)
    if (seen.has(key)) continue
    seen.add(key)
    let id = n.id
    if (used.has(id)) {
      for(let index=2; ;index++){
        const suffix = '-' + index
        id = n.id.slice(0,64-suffix.length).replace(/-+$/,'')+suffix
        if (!used.has(id) && !reserved.has(id)) break
      }
    }
    used.add(id)
    result.push(id===n.id ? n : {...n,id})
  }
  return result
}

// Resolve the two independently checked passages through both renaming and
// grouping. A member ID is not another assignment. These are reading aids,
// never authorizations to generate a plugin or a source of new quotations.
export function controlFindings(needs:readonly Need[],controls:readonly Need[]) {
  if(!controls.length)return []
  const matches=new Set(controls.map(finding))
  return needs.flatMap(need=>(need.parts??[need]).flatMap(part=>{
    if(!matches.has(finding(part)))return []
    const when=part.evidence,change=part.supplementaryEvidence?.[0]??when
    assert(when.sourceRef.startsWith('paper:') && when.sourceRef===change.sourceRef &&
      (part.supplementaryEvidence?.length??0)<=1,'invalid control reading')
    return [{functionId:need.id,sourceRef:when.sourceRef,triggerPassage:when.quote,
      actionPassage:change.quote,effect:part.output,check:part.success}]
  }))
}

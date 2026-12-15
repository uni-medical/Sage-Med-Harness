// LOCKED: false
import assert from 'node:assert/strict'
import type {Need,Proof} from './routing.js'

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

// The model gateway applies DSH_MED_MODEL_CONCURRENCY across stages. Await
// siblings even on error. A failed batch must never look like an empty result.
export async function collectBatches<T,U>(batches: T[], run:(batch:T,index:number)=>Promise<U[]>) {
  const answers = await Promise.allSettled(batches.map(run))
  return answers.flatMap(answer=>{
    if (answer.status==='rejected') throw answer.reason
    return answer.value
  })
}

// Keep different findings even if two independent calls chose the same ID.
// The grouping pass handles semantic overlap using the complete set of IDs.
export function mergeExtracted(needs: Need[]) {
  const used = new Set<string>(), seen = new Set<string>()
  const reserved = new Set(needs.map(n=>n.id))
  const result: Need[]=[]
  for (const n of needs) {
    const key = JSON.stringify([n.input,n.operation,n.output,n.success,n.constraints,n.evidence,n.supplementaryEvidence])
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

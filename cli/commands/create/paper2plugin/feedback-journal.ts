// LOCKED: false
import assert from 'node:assert/strict'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {readIntakeFile,withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {atomicWrite} from '../../metaharness/store.js'

export interface FeedbackObservation<T> {
  id:string
  observedAt:number
  feedback:T
}

// Several rows recovered from one archived execution can share its timestamp.
// Preserve their within-run round order. For unrelated observations at the same
// time the ID is only a stable tie-breaker, never proof of which ran last.
function feedbackRound(value:unknown) {
  return value && typeof value==='object' && 'round' in value &&
    typeof value.round==='number' && Number.isSafeInteger(value.round) ? value.round : 0
}

export function mergeFeedbackObservations<T>(limit:number,...groups:readonly (readonly FeedbackObservation<T>[])[]) {
  const observations=new Map<string,FeedbackObservation<T>>()
  for(const group of groups)for(const row of group){
    const existing=observations.get(row.id)
    // An older inventory may be imported after a newer local observation.
    if(!existing||existing.observedAt<=row.observedAt)observations.set(row.id,row)
  }
  return [...observations.values()].sort((a,b)=>a.observedAt-b.observedAt ||
    feedbackRound(a.feedback)-feedbackRound(b.feedback) || (a.id<b.id?-1:a.id>b.id?1:0)).slice(-limit)
}

export async function readFeedbackJournal<T>(path:string,scope:unknown,limit:number,label:string,
    readObservation:(raw:unknown)=>FeedbackObservation<T>) {
  const bytes=await readIntakeFile(path,true,64*1024)
  if(!bytes)return []
  const record=object(parseUnambiguousJson(bytes.toString('utf8')),['schemaVersion','scope','observations','sha256'])
  assert(record.schemaVersion===1 && snapshotDigest(record.scope)===snapshotDigest(scope) &&
    Array.isArray(record.observations) && record.observations.length<=limit &&
    record.sha256===snapshotDigest({scope,observations:record.observations}),label+' feedback record changed')
  const rows=record.observations.map(readObservation)
  assert(new Set(rows.map(r=>r.id)).size===rows.length,'duplicate '+label+' feedback observations')
  return rows
}

export async function writeFeedbackJournal<T>(path:string,scope:unknown,limit:number,label:string,
    readObservation:(raw:unknown)=>FeedbackObservation<T>,rows:readonly FeedbackObservation<T>[]) {
  await withManagedProcessLock(path+'.lock',async owned=>{
    const observations=mergeFeedbackObservations(limit,
      await readFeedbackJournal(path,scope,limit,label,readObservation),rows)
    observations.forEach(readObservation)
    await atomicWrite(path,JSON.stringify({schemaVersion:1,scope,observations,
      sha256:snapshotDigest({scope,observations})})+'\n',owned)
  },10000)
}

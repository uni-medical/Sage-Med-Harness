// LOCKED: false
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import {object} from '../../metaharness/manifest.js'
import {readFeedbackJournal,writeFeedbackJournal,type FeedbackObservation} from './feedback-journal.js'

export interface CheckFeedbackScope {
  draftId:string
  targetId:string
  contextSha256:string
  previousSha256?:string
}
export interface CheckFeedbackRound {
  attempt:number
  stage:'format'|'syntax'|'fields'|'scenarios'|'edits'|'review'
  scriptSha256:string
  diagnostics:string[]
}
// Keep the recorded diagnostics in the journal. In a new author's prompt,
// only references to the exact current script can be used as edit anchors.
export function checkFeedbackDiagnostics(diagnostics:readonly string[],current:boolean) {
  if(current)return [...diagnostics]
  return diagnostics.filter(note=>!/^Edit \d+ anchor, line \d+:/.test(note)).map(note=>{
    const start=note.lastIndexOf(' 核对位置 {')
    return (start<0?note:note.slice(0,start)).replace(/\b[PTC][1-9]\d{0,6}-[a-f0-9]{10}\b/g,'（旧脚本位置）')
  })
}

export function checkFeedbackSummary(rounds:readonly CheckFeedbackRound[],scriptSha256?:string) {
  return rounds.map(round=>{
    const currentScript=round.scriptSha256===scriptSha256
    return {...round,currentScript,diagnostics:checkFeedbackDiagnostics(round.diagnostics,currentScript)}
  })
}

const retainedRounds=6
const hash=(value:unknown)=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)
function readObservation(value:unknown):FeedbackObservation<CheckFeedbackRound> {
  const row=object(value,['id','observedAt','feedback'])
  const f=object(row.feedback,['attempt','stage','scriptSha256','diagnostics'])
  assert(hash(row.id) && Number.isSafeInteger(row.observedAt) && Number(row.observedAt)>=0 &&
    Number.isSafeInteger(f.attempt) && Number(f.attempt)>=1 && Number(f.attempt)<=3 &&
    ['format','syntax','fields','scenarios','edits','review'].includes(String(f.stage)) && hash(f.scriptSha256) &&
    Array.isArray(f.diagnostics) && f.diagnostics.length<=6 &&
    f.diagnostics.every(s=>typeof s==='string' && s.length<=400 && !/[\u0000-\u001f\u007f]/.test(s)),
  'invalid checks feedback observation')
  return row as unknown as FeedbackObservation<CheckFeedbackRound>
}
function fileFor(scope:CheckFeedbackScope,root:string) {
  assert(/^a-[a-f0-9]{20}$/.test(scope.draftId) && typeof scope.targetId==='string' &&
    scope.targetId.length>0 && scope.targetId.length<=200 && hash(scope.contextSha256) &&
    (scope.previousSha256===undefined || hash(scope.previousSha256)),'invalid checks feedback scope')
  return join(root,'repairs','check-feedback',snapshotDigest(scope)+'.json')
}

export async function loadCheckFeedback(scope:CheckFeedbackScope,root=defaultUserInventoryRoot()) {
  const rows=await readFeedbackJournal(fileFor(scope,root),scope,retainedRounds,'checks',readObservation)
  return rows.map(row=>row.feedback)
}

export async function saveCheckFeedback(scope:CheckFeedbackScope,round:CheckFeedbackRound,root=defaultUserInventoryRoot()) {
  const feedback={...round,diagnostics:round.diagnostics.slice(0,6).map(value=>
    redactInstallDiagnostic(value).replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,400))}
  const row={id:snapshotDigest({run:randomUUID(),feedback}),observedAt:Date.now(),feedback}
  await writeFeedbackJournal(fileFor(scope,root),scope,retainedRounds,'checks',readObservation,[row])
  return feedback
}

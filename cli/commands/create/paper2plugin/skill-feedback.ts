// LOCKED: false
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import {object} from '../../metaharness/manifest.js'
import {maxProposals,maxRechecks} from './admission-loop.js'
import {readRuleFailures,reviewSignalKinds,ruleReviewSignals,type SkillFeedbackRound} from './plan-review.js'
import {fixedResultPatterns,focusDifferences,skillResponseIssues} from './skill-cases.js'
import {maxCaseFields} from './skill-coverage.js'
import {mergeFeedbackObservations,readFeedbackJournal,writeFeedbackJournal,type FeedbackObservation} from './feedback-journal.js'
import type {SkillHistoryRun} from './skill-recheck.js'

// Only diagnostic summaries cross a process boundary. The frozen case file
// and the actual execution, independent audit and repair budgets are unchanged.
export interface SkillFeedbackScope {
  draftId:string
  acceptanceSha256:string
  targetId:string
  casesSha256:string
}
export type SkillFeedbackObservation=FeedbackObservation<SkillFeedbackRound>
const limit=maxRechecks+1
const hash=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)
const count=(v:unknown,maximum=Number.MAX_SAFE_INTEGER)=>typeof v==='number' &&
  Number.isSafeInteger(v) && v>=0 && v<=maximum
const draftId=(v:unknown)=>typeof v==='string' && /^a-[a-f0-9]{20}$/.test(v)
const stringList=(v:unknown,items:number,length:number)=>Array.isArray(v) && v.length<=items &&
  v.every(s=>typeof s==='string' && s.length<=length && !/[\u0000-\u001f\u007f]/.test(s))

function readObservation(value:unknown):SkillFeedbackObservation {
  const row=object(value,['id','observedAt','feedback'])
  const f=object(row.feedback,['round','draftId','action','failedFields','failedFieldCount','mismatchKinds','diagnosis',
    'rejections','rejectionCount','proposals','responseIssues','ruleFailures','reviewSignals','pattern'])
  assert(hash(row.id) && count(row.observedAt) && count(f.round,limit) && f.round!==0 && draftId(f.draftId) &&
    ['initial','execute','confirm','revise'].includes(String(f.action)) &&
    stringList(f.failedFields,6,60) && count(f.failedFieldCount) &&
    (f.mismatchKinds===undefined || Array.isArray(f.mismatchKinds) && f.mismatchKinds.length<=6 &&
      f.mismatchKinds.every(k=>['missing','type','length','value'].includes(k))) &&
    (f.responseIssues===undefined || Array.isArray(f.responseIssues) && f.responseIssues.length>0 &&
      new Set(f.responseIssues).size===f.responseIssues.length && f.responseIssues.every(k=>skillResponseIssues.includes(k))) &&
    stringList(f.rejections,2,120) && count(f.rejectionCount,maxProposals) && count(f.proposals,maxProposals),
  'invalid Skill feedback observation')
  if(f.diagnosis!==undefined) {
    const d=object(f.diagnosis,['cause','reason','rule'])
    assert(d.cause==='unclear' ? d.rule===undefined && stringList([d.reason],1,200) :
      ['plan','implementation'].includes(String(d.cause)) && d.reason===undefined && stringList([d.rule],1,240),
    'invalid Skill feedback diagnosis')
  }
  if(f.pattern!==undefined) {
    assert(fixedResultPatterns.some(pattern=>pattern===f.pattern)&&Number(f.failedFieldCount)>0&&
      f.responseIssues===undefined&&f.ruleFailures===undefined&&f.reviewSignals===undefined,
      'invalid fixed result pattern')
  }
  if(f.reviewSignals!==undefined){
    assert(Array.isArray(f.reviewSignals) && f.reviewSignals.length>0 && f.reviewSignals.length<=6 &&
      f.reviewSignals.length<=Number(f.failedFieldCount),'invalid Skill review signals')
    const seen=new Set<string>()
    for(const item of f.reviewSignals){
      const {id,kind}=object(item,['id','kind'])
      assert(count(id,maxCaseFields) && id!==0 && reviewSignalKinds.some(name=>name===kind) &&
        !seen.has(id+':'+kind),'invalid Skill review signal')
      seen.add(id+':'+kind)
    }
  }
  if(f.ruleFailures!==undefined){
    assert(Array.isArray(f.ruleFailures)&&f.ruleFailures.length>0&&f.ruleFailures.length<=6,'invalid Skill rule-failure summary')
    const ids=f.ruleFailures.map(value=>object(value,['id','kind']).id)
    assert(ids.every(id=>Number.isSafeInteger(id)&&Number(id)>0&&Number(id)<=maxCaseFields),'invalid public requirement ID')
    readRuleFailures({failures:f.ruleFailures},ids as number[])
  }
  return row as unknown as SkillFeedbackObservation
}

function fileFor(scope:SkillFeedbackScope,root:string) {
  assert(draftId(scope.draftId) && hash(scope.acceptanceSha256) && hash(scope.casesSha256) &&
    typeof scope.targetId==='string' && scope.targetId.length>0 && scope.targetId.length<=200,'invalid Skill feedback scope')
  return join(root,'repairs','skill-feedback',snapshotDigest(scope)+'.json')
}

export function mergeSkillFeedback(...groups:readonly (readonly SkillFeedbackObservation[])[]) {
  return mergeFeedbackObservations(limit,...groups)
}

// Current executions and recovered execution reports use the same bounded
// diagnostic summary. Only a verified archive supplies a fallback timestamp.
export function skillFeedbackObservations(rows:readonly SkillHistoryRun[],archiveTime?:number):SkillFeedbackObservation[] {
  const safe=(value:string,max:number)=>redactInstallDiagnostic(value).slice(0,max)
  return rows.map((row,index)=>{
    const focused=focusDifferences(row.differences,row.mismatchKinds,6)
    const reviewSignals=ruleReviewSignals(row.ruleObservation?.ruleVerification,row.differences).slice(0,6)
    const feedback:SkillFeedbackRound={
      round:index+1,draftId:row.draftId,action:row.action,
      failedFields:focused.fields.map(field=>safe(field,60)),failedFieldCount:row.differences.length,
      ...(focused.mismatchKinds?{mismatchKinds:focused.mismatchKinds}:{}),
      ...(row.responseIssues?{responseIssues:row.responseIssues}:{}),
      ...(row.pattern!==undefined?{pattern:row.pattern}:{}),
      ...(reviewSignals.length?{reviewSignals}:{}),
      ...(row.ruleFailures?.length?{ruleFailures:row.ruleFailures.slice(0,6)}:{}),
      ...(row.review?{diagnosis:row.review.cause==='unclear'?{cause:row.review.cause,reason:safe(row.review.reason,200)}:
        {cause:row.review.cause,rule:safe(row.review.rule,240)}}:{}),
      rejections:[...new Set(row.rejections)].slice(-2).map(reason=>safe(reason,120)),rejectionCount:row.rejections.length,
      proposals:row.proposals.length
    }
    const observedAt=row.observedAt??archiveTime
    assert(observedAt!==undefined&&Number.isSafeInteger(observedAt)&&observedAt>=0,'invalid feedback observation time')
    return readObservation({id:snapshotDigest({session:row.sessionId,draft:feedback.draftId,action:feedback.action}),
      observedAt,feedback})
  })
}

export function skillFeedbackSummary(rows:readonly SkillFeedbackObservation[]): SkillFeedbackRound[] {
  return rows.map(({feedback},i)=>({...feedback,round:i+1}))
}

export async function loadSkillFeedback(scope:SkillFeedbackScope,root=defaultUserInventoryRoot()) {
  return readFeedbackJournal(fileFor(scope,root),scope,limit,'Skill',readObservation)
}

export async function saveSkillFeedback(scope:SkillFeedbackScope,rows:readonly SkillFeedbackObservation[],root=defaultUserInventoryRoot()) {
  await writeFeedbackJournal(fileFor(scope,root),scope,limit,'Skill',readObservation,rows)
}

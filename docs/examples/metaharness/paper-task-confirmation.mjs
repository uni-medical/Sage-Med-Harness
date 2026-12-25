// LOCKED: false
import assert from 'node:assert/strict'
import {basename,join} from 'node:path'
import {stat,readdir} from 'node:fs/promises'
import {readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {snapshotDigest} from '../../../dist/core/shared/snapshot-digest.js'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {maxRechecks} from '../../../dist/commands/create/paper2plugin/admission-loop.js'
import {fixedSkillReasoning} from '../../../dist/commands/create/paper2plugin/dsh-session.js'
import {stoppedAtCoverage} from '../../../dist/commands/create/paper2plugin/skill-coverage.js'
import {read,hash,digest,validDraft,validTarget,validHash,verifyFile} from './paper-batch-io.mjs'
import {taskDeliveryEvidence,taskExecutionIds,taskReplaySummary,verifyAuthors,verifyCaseAuthors,verifyCaseAuthorReceipts,verifyReusedCasePreparation,skillExecutionInterruption} from './paper-batch-checks.mjs'
import {executionFeedback,matchedFrozenObservation,parseSkillCases,retryableFixedAudit,skillExecutionSessionIds,taskResultDifferences} from '../../../dist/commands/create/paper2plugin/skill-cases.js'
import {taskRevisionChain} from './paper-components.mjs'

// Apply only to the child command's environment. Never mutate a shared
// environment or forward the rest of the receipt into a blind session.
export function confirmationEnvironment(task,target,casesSha256,settings,requested) {
  assert(task?.passed===true && !task.invalidResponse && !task.ruleVerification &&
    validTarget(target) && validHash(casesSha256) && task.casesSha256===casesSha256 &&
    task.profile && task.model && task.model===settings.model,'expected the same reviewed fixed Skill and model')
  assert.deepEqual(task.loaded,[target])
  const effort=fixedSkillReasoning(task,settings,requested)
  return effort?{DSH_MED_CREATE_REASONING:effort}:{}
}

// The first observation is free. Every subsequent execution inside a
// repair cycle, including a fresh command on an earlier child, consumes
// one slot. Reserve its initial run before passing rounds to the CLI.
export function remainingConfirmationRounds(history,maxRounds=maxRechecks) {
  assert(Number.isSafeInteger(maxRounds)&&maxRounds>=1&&maxRounds<=maxRechecks&&
    Array.isArray(history)&&history.length&&history.length<=maxRounds+1)
  return Math.max(0,maxRounds-history.length)
}

function checkedRun(result,first,target,sha,stopped,model=first.taskCheck.model) {
  const {draftId,repair,taskCheck,generated,entryId}=result
  assert(result.kind==='create-checks' && validDraft(draftId) && Array.isArray(generated) &&
    taskCheck?.casesSha256===sha && taskCheck.profile && taskCheck.model &&
    taskCheck.profile===first.taskCheck.profile && taskCheck.model===model)
  assert.deepEqual(taskCheck.loaded,[target])
  const history=repair.history
  assert(history.length===repair.actualRechecks+1 && history[0].action==='initial' &&
    Number.isSafeInteger(repair.maxRounds) && repair.maxRounds<=maxRechecks && repair.actualRechecks<=repair.maxRounds)
  const run=history.at(-1)
  assert(run.draftId===draftId && run.sessionId===taskCheck.sessionId && !run.feedback &&
    run.action!=='execute','blind execution required')
  assert.deepEqual(run.differences,taskCheck.differences)
  assert.deepEqual(run.rowSessions,taskCheck.rowSessions,'blind row sessions changed')
  if (stopped) {
    assert(repair.status==='exhausted' && repair.actualRechecks===repair.maxRounds &&
      run.action==='revise' && run.differences.length && taskCheck.passed===false && !taskCheck.invalidResponse &&
      !generated.length && validHash(result.review?.digest),'only a failed revision at a shorter limit can resume')
  } else {
    assert(repair.status==='passed' && taskCheck.passed===true && !run.differences.length &&
      result.target===target && typeof entryId==='string' && entryId && generated.length===1 &&
      generated[0].entryId===entryId && generated[0].target===target && generated[0].draftId===draftId &&
      validHash(generated[0].sha256))
  }
  return history
}

// When a diagnostic run succeeds on the unchanged artifact, it is never
// itself a pass. The CLI must already have verified a new blind session
// and an independent audit. Reserve room for a second blind session too.
function unchangedCheck(first,second,initial,part,reusedPreparation=false,maxRounds=maxRechecks) {
  const [miss,focused,blind]=part
  assert(part.length===3 && miss.differences.length && !miss.feedback &&
    focused.action==='execute' && focused.feedback?.length && !focused.differences.length &&
    blind.action==='confirm' && !blind.feedback && !blind.differences.length && (blind.caseAudit||reusedPreparation) &&
    part.every(h=>h.draftId===first.draftId && !h.proposals?.length && !h.rejections?.length &&
      !h.review && !h.sessions?.length),'expected one diagnostic run followed by a blind confirmation')
  assert(first.entryId===second.entryId && validHash(first.review?.digest) &&
    first.review.digest===second.review?.digest && first.generated[0].sha256===second.generated[0].sha256 &&
    first.generated[0].out && second.generated[0].out && first.generated[0].out!==second.generated[0].out,
    'diagnostic run changed the reviewed artifact')
  assert(initial.length+part.length<=maxRounds && second.repair.maxRounds<=remainingConfirmationRounds(initial,maxRounds),
    'no remaining slot for an independent confirmation')
}

// A blind confirmation may discover a defect. If it produced a child,
// the first observation of that child cannot double as confirmation.
// A shorter, explicitly exhausted repair can continue exactly once.
function joinRuns(first,second,target,sha,stopped,continuation,pair,maxRounds=maxRechecks) {
  assert(validTarget(target) && validHash(sha) && first.caseReview?.casesSha256===sha &&
    first.caseReview.status==='consistent' && !first.caseReview.previousSha256)
  const initial=checkedRun(first,first,target,sha,false)
  assert(first.caseReview.sourceDraftId===initial[0].draftId && !initial.some(h=>h.caseAudit))
  const history=[...initial],audits=[]
  let reusedPreparation=false
  const unchanged=!stopped && first.draftId===second.draftId
  function append(result,paused) {
    const part=checkedRun(result,first,target,sha,paused)
    const [start,...later]=part
    assert(result.repair.maxRounds<=remainingConfirmationRounds(history,maxRounds),'confirmation exceeds its remaining budget')
    const reused=Boolean(result.caseReview)
    if(reused){
      // A frozen, independently calculated pair need not be calculated
      // again when the confirmation uses exactly the original preparation.
      // The revised artifact still owes a separate unguided execution.
      assert(pair&&!pair.acceptance&&!part.some(run=>run.caseAudit),'expected the original fixed preparation')
      assert.deepEqual(result.caseReview,first.caseReview,'confirmation changed the frozen preparation')
      verifyReusedCasePreparation(first.caseReview,result.caseReview,pair)
      assert(!taskResultDifferences(pair.expected,first.taskCheck.results,first.taskCheck.invalidResponse).length)
      if(!paused)assert(!taskResultDifferences(pair.expected,result.taskCheck.results,result.taskCheck.invalidResponse).length)
      reusedPreparation=true
    }
    assert(start.draftId===history.at(-1).draftId && !start.feedback,'confirmation detached from prior artifact')
    if (unchanged) unchangedCheck(first,result,initial,part,reused,maxRounds)
    else if (result===second) assert(start.differences.length && later.some(h=>h.action==='revise') &&
      first.draftId!==result.draftId,'confirmation did not revise a failed draft')
    if(!reused){
      const verified=part.filter(h=>h.caseAudit)
      assert(verified.length===1 && verified[0].draftId===start.draftId &&
        verified[0].caseAudit.status==='consistent' && verified[0].caseAudit.casesSha256===sha &&
        [start.draftId,first.caseReview.sourceDraftId].includes(verified[0].caseAudit.sourceDraftId),
        'confirmation needs an independent audit of the original pair')
      audits.push(verified[0].caseAudit)
    }
    history.push({...start,action:'confirm'},...later)
  }
  append(second,stopped)
  const remaining=remainingConfirmationRounds(history,maxRounds)
  if (stopped) assert(remaining>0,'no remaining repair rounds')
  if (continuation) {
    assert(stopped && continuation.repair.maxRounds===remaining,'incorrect continuation budget')
    append(continuation,false)
  }
  if (!unchanged && (!stopped || continuation)) assert(first.entryId!==(continuation??second).entryId)
  assert(history.length<=maxRounds && history.every(h=>h.sessionId && validDraft(h.draftId)),
    'confirmation exceeds the original repair budget')
  const seen=taskExecutionIds(history)
  verifyCaseAuthors(first.caseReview,seen,true)
  for (const audit of audits) verifyCaseAuthors(audit,seen,false)
  for (const run of history) for (const {sessionId} of run.sessions??[]) {
    assert(sessionId && !seen.has(sessionId),'author session reused')
    seen.add(sessionId)
  }
  return {history,audit:audits.at(-1),seen,remaining,maxRounds,...(reusedPreparation?{reusedPreparation:true}:{})}
}

export function confirmationHistory(first,second,target,sha,continuation,pair,maxRounds=maxRechecks) {
  return joinRuns(first,second,target,sha,Boolean(continuation),continuation,pair,maxRounds)
}

export function pendingConfirmation(first,second,target,sha,pair,maxRounds=maxRechecks) {
  return joinRuns(first,second,target,sha,true,undefined,pair,maxRounds)
}

// A stopped confirmation may have a closed transport failure or an
// inconclusive source audit after an otherwise matching blind execution.
// Both consume a slot. A substantive comparison failure, changed artifact
// or contradicted expectation must follow the ordinary repair workflow.
export function reviewedInterruption(first,stopped,target,sha,totalRounds) {
  assert(validTarget(target) && validHash(sha) && first.caseReview?.casesSha256===sha &&
    first.caseReview.status==='consistent' && !first.caseReview.previousSha256 && !first.caseReview.mode)
  const history=[...checkedRun(first,first,target,sha,false)]
  assert(history.length && first.caseReview.sourceDraftId===history[0].draftId &&
    !history.some(run=>run.caseAudit) && !first.revised && validHash(first.review?.digest))
  const budget=totalRounds??first.repair.maxRounds
  assert(totalRounds===undefined||totalRounds===first.repair.maxRounds+1,'changed reviewed task budget')
  const previousAuthors=seen=>{
    verifyCaseAuthors(first.caseReview,seen,true)
    for(const run of history)for(const {sessionId} of run.sessions??[]){
      assert(sessionId&&!seen.has(sessionId),'author session reused')
      seen.add(sessionId)
    }
  }
  assert(stopped.kind==='create-checks' && stopped.draftId===first.draftId &&
    !stopped.caseReview && !stopped.revised && !stopped.out && !stopped.entryId)
  assert.deepEqual(stopped.generated,[])
  assert.deepEqual(stopped.buildArgs,[])
  assert.deepEqual(stopped.review,first.review)
  assert.deepEqual(stopped.components,first.components)
  const r=stopped.repair
  if(r.status==='no-progress'){
    const task=stopped.taskCheck,run=r.history?.[0],audit=run?.caseAudit
    assert(task?.passed===false && !task.invalidResponse && !task.differences.length &&
      !task.mismatchKinds?.length && !task.feedback?.length && task.casesSha256===sha &&
      task.profile===first.taskCheck.profile && task.model===first.taskCheck.model,
      'source-audit retry requires an otherwise matching blind execution')
    assert.deepEqual(task.loaded,[target])
    assert(r.actualRechecks===0 && r.history.length===1 && Number.isSafeInteger(r.maxRounds) &&
      r.maxRounds>0 && r.maxRounds<=remainingConfirmationRounds(history,budget) &&
      run.draftId===first.draftId && run.sessionId===task.sessionId && run.action==='initial' &&
      !run.differences.length && !run.feedback && !run.proposals.length && !run.rejections.length && !run.review)
    assert.deepEqual(run.rowSessions,task.rowSessions,'stopped blind row sessions changed')
    assert(retryableFixedAudit(audit) && audit.casesSha256===sha && audit.sourceDraftId===first.draftId &&
      audit.sessions.every(session=>
        session.profile===task.profile && session.model===task.model),
      'only an unresolved source audit without a conflicting expectation may retry')
    history.push({...run,action:'confirm'})
    const seen=taskExecutionIds(history)
    previousAuthors(seen)
    verifyCaseAuthors(audit,seen,false)
    const remaining=remainingConfirmationRounds(history,budget)
    assert(remaining>0,'no remaining confirmation budget')
    return {history,seen,remaining}
  }
  assert(!stopped.taskCheck,'transport interruption cannot contain a completed task check')
  assert(r.status==='interrupted' && r.interruptionKind==='provider' && r.retryable===false &&
    ['',' (SERVER)',' (TRANSPORT)'].some(kind=>r.reason==='DSH task ended with error'+kind+', attempts: '+r.attempts) && Number.isSafeInteger(r.attempts) &&
    r.attempts>=1 && r.attempts<=6 && r.actualRechecks===0 && Number.isSafeInteger(r.maxRounds) &&
    r.maxRounds<=remainingConfirmationRounds(history,budget) &&
    r.remainingRechecks===r.maxRounds && r.resumeRepairRounds===r.maxRounds && r.maxRounds>1,
    'not an empty closed confirmation with remaining budget')
  assert.deepEqual(r.history,[])
  const seen=taskExecutionIds(history)
  previousAuthors(seen)
  return {history,seen,remaining:r.maxRounds-1}
}

function verifiedAuditModel(first,confirmation,audit,reused){
  const auditModel=confirmation.repair.reusedAuditModel
  assert(auditModel===undefined||reused&&typeof auditModel==='string'&&auditModel.length>0&&auditModel!==first.taskCheck.model,
    'invalid independent audit model change')
  assert([...audit.sessions,...(audit.coverage?.sessions??[]),...(audit.ruleLookup?.sessions??[])].every(
    session=>session.profile===first.taskCheck.profile&&session.model===(auditModel??first.taskCheck.model)),
    'independent audit used an unrecorded Profile or model')
}

export function confirmedInterruption(first,stopped,confirmation,target,sha,pair,totalRounds) {
  const reviewed=reviewedInterruption(first,stopped,target,sha,totalRounds)
  const next=checkedRun(confirmation,first,target,sha,false)
  const reused=confirmation.repair.reusedInitialSessionId!==undefined
  assert(next.length===1 && !confirmation.caseReview && !confirmation.revised &&
    confirmation.repair.maxRounds===reviewed.remaining && confirmation.draftId===first.draftId &&
    confirmation.entryId===first.entryId && confirmation.review?.digest===first.review.digest &&
    confirmation.generated[0].sha256===first.generated[0].sha256 &&
    confirmation.generated[0].out!==first.generated[0].out)
  if(reused){
    const prior=stopped.repair.history[0]?.caseAudit
    assert(pair&&prior&&confirmation.repair.reusedInitialSessionId===stopped.taskCheck?.sessionId&&
      confirmation.repair.reusedAuditSha256===snapshotDigest(prior)&&
      confirmation.taskCheck.sessionId===stopped.taskCheck.sessionId&&
      reviewed.seen.has(confirmation.taskCheck.sessionId),'reused source-audit observation changed')
    assert.deepEqual(confirmation.taskCheck,matchedFrozenObservation(pair,stopped.taskCheck))
    assert(!taskResultDifferences(pair.expected,first.taskCheck.results,first.taskCheck.invalidResponse).length,
      'original blind result does not match the frozen case')
  }else{
    assert(!confirmation.repair.reusedAuditSha256)
    for(const id of skillExecutionSessionIds(confirmation.taskCheck)){
      assert(!reviewed.seen.has(id),'repeated blind execution session')
      reviewed.seen.add(id)
    }
  }
  const audit=next[0].caseAudit
  assert(audit?.status==='consistent' && audit.casesSha256===sha && audit.sourceDraftId===first.draftId &&
    audit.computations===2 && audit.sessions?.length>=2,'independent recomputation missing')
  verifiedAuditModel(first,confirmation,audit,reused)
  verifyCaseAuthors(audit,reviewed.seen,false)
  return {history:reviewed.history,audit,revision:first,proposal:first.caseReview}
}

async function storedObservation(dir,name,optional=false) {
  const bytes=await readIntakeFile(join(dir,name),optional,16*1024*1024)
  if (bytes) return {sha256:hash(bytes),result:parseUnambiguousJson(bytes.toString('utf8'))}
}

async function confirmedScript(dir,result,target) {
  if (!result.generated.length) return
  const [script]=result.generated
  const file=basename(script.out)
  assert(file.startsWith(target+'-') && /^[-0-9a-f]{36}\.mjs$/.test(file.slice(target.length+1)))
  await verifyFile(join(dir,'checks',file),script.sha256)
}

export async function reviewConfirmationStop(dir,target,sha,completed=false,totalRounds) {
  const initial=await storedObservation(dir,'checks.output.json')
  const stopped=await storedObservation(dir,'confirm.output.json')
  const {remaining,history}=reviewedInterruption(initial.result,stopped.result,target,sha,totalRounds)
  await confirmedScript(dir,initial.result,target)
  const pair=parseSkillCases((await verifyFile(join(dir,'checks',target+'.cases.json'),sha)).toString('utf8'))
  await verifyCaseAuthorReceipts(dir,initial.result)
  await verifyCaseAuthorReceipts(dir,stopped.result)
  const review={initialSha256:initial.sha256,interruptedSha256:stopped.sha256,remaining}
  for(const file of ['continue.output.json','reconfirm.output.json'])
    assert(!await storedObservation(dir,file,true),'confirmation already continued')
  const fresh=await storedObservation(dir,'retry-confirm.output.json',true)
  if(!completed) {
    assert(!fresh,'already checked')
    const task=stopped.result.taskCheck
    if(task?.matchesFrozen===true&&!pair.acceptance){
      matchedFrozenObservation(pair,task)
      assert(!taskResultDifferences(pair.expected,initial.result.taskCheck.results,initial.result.taskCheck.invalidResponse).length,
        'original blind result does not match the frozen case')
      const run=history.at(-1)
      const observedAt=run.observedAt??Math.floor((await stat(join(dir,'confirm.output.json'))).mtimeMs)
      return {review,continuation:{kind:'matching-audit',task,observedAt,
        previousHistory:history.slice(0,-1),priorAudit:run.caseAudit}}
    }
    return {review}
  }
  assert(fresh,'missing independent confirmation')
  const verified=confirmedInterruption(initial.result,stopped.result,fresh.result,target,sha,pair,totalRounds)
  await confirmedScript(dir,fresh.result,target)
  await verifyCaseAuthorReceipts(dir,fresh.result)
  return {...verified,review:{...review,confirmationSha256:fresh.sha256,
    ...(fresh.result.repair.reusedAuditSha256?{reusedExecutionSessionId:fresh.result.repair.reusedInitialSessionId}:{}),
    ...(fresh.result.repair.reusedAuditModel?{auditModel:fresh.result.repair.reusedAuditModel}:{})},
    confirm:fresh.result}
}

// Called after reviewing the case lineage and both reports. This can reserve
// an audit of an existing delivery. It cannot qualify a task or mint a run.
export function matchingExecutionSummary({first,stop,observed,basis,earlier}) {
  const {task,previousHistory,priorAudit,kind}=stop.continuation
  const sha=task.casesSha256
  assert(kind==='matching-audit'&&validHash(sha)&&task.matchesFrozen===true&&task.passed===false&&
    priorAudit?.casesSha256===sha&&retryableFixedAudit(priorAudit)&&
    first.taskCheck?.casesSha256===sha&&first.taskCheck.passed===true&&first.taskCheck.profile===task.profile)
  assert.deepEqual(previousHistory,first.repair.history,'changed pre-confirmation history')
  assert.deepEqual(task.loaded,[first.target])
  const current=[...previousHistory,{...task,action:'confirm',caseAudit:priorAudit}]
  const prior=earlier?.history??[]
  assert(Boolean(basis)===Boolean(earlier),'incomplete case replacement history')
  if(basis){
    assert(['fixed-inputs','fixed-audit','fixed-coverage'].includes(basis.kind)&&
      validHash(basis.previousSha256)&&basis.previousSha256!==sha&&
      earlier.first.target===first.target&&earlier.first.taskCheck.profile===task.profile&&
      earlier.first.taskCheck.casesSha256===basis.previousSha256&&
      earlier.audit?.casesSha256===basis.previousSha256&&snapshotDigest(earlier.audit)===basis.auditSha256&&
      Array.isArray(prior)&&prior.length>0&&prior.length===basis.priorExecutions&&
      Number.isSafeInteger(basis.repairLimit)&&basis.repairLimit>=1&&
      basis.repairLimit===first.repair.maxRounds&&prior.length+1+basis.repairLimit===maxRechecks,
      'unverified case replacement or changed execution budget')
  }
  const history=[...prior,...current],executions=history.length,remaining=stop.review.remaining
  assert(Number.isSafeInteger(remaining)&&remaining>0&&remaining+executions<=maxRechecks&&
    current.length+remaining<=first.repair.maxRounds+1,'invalid cumulative execution count')
  const seen=taskExecutionIds(history)
  assert(observed instanceof Set,'missing actual execution inventory')
  assert.deepEqual(seen,observed,'actual executions differ from reviewed history')
  // Writers and reviewers cannot double as task executions, even if the
  // two observations were collected by different commands or batches.
  for(const proof of [first.caseReview,earlier?.first.caseReview,...history.flatMap(run=>[run,run.caseAudit])]){
    for(const {sessionId} of proof?.sessions??[]){
      assert(typeof sessionId==='string'&&sessionId&&!seen.has(sessionId),'reused review or execution session')
      seen.add(sessionId)
    }
  }
  return {executions,remaining,executionSha256:snapshotDigest(history.map(skillExecutionSessionIds)),
    ...(basis?{priorExecutions:prior.length,priorCasesSha256:basis.previousSha256}:{})}
}

// The existing two real executions can expose an inadequate fixed field
// contract when a new independent review identifies missing public results.
// Preserve both observations and the adverse source review before preparing
// a replacement case file. This report cannot itself qualify a component.
export async function matchingCaseReviewGap(dir,target,sha,kind){
  assert(kind==='coverage'||kind==='audit')
  const initial=await storedObservation(dir,'checks.output.json')
  const stopped=await storedObservation(dir,'confirm.output.json')
  const retry=await storedObservation(dir,'retry-confirm.output.json')
  const first=initial.result,previous=stopped.result,failed=retry.result
  const retained=reviewedInterruption(first,previous,target,sha)
  const pair=parseSkillCases((await verifyFile(join(dir,'checks',target+'.cases.json'),sha)).toString('utf8'))
  assert(!pair.acceptance&&failed.kind==='create-checks'&&failed.draftId===first.draftId&&
    !failed.caseReview&&!failed.revised&&!failed.generated.length&&!failed.buildArgs.length,
    'coverage revision requires the original unchanged fixed task')
  assert.deepEqual(failed.review,first.review)
  assert.deepEqual(failed.components,first.components)
  const repair=failed.repair,task=failed.taskCheck,observation=repair.history[0]
  const prior=previous.repair.history[0].caseAudit,audit=observation?.caseAudit
  assert(repair.status==='no-progress'&&repair.maxRounds===retained.remaining&&repair.actualRechecks===0&&
    repair.history.length===1&&observation.action==='initial'&&!observation.feedback&&!observation.proposals.length&&
    !observation.rejections.length&&observation.draftId===first.draftId&&observation.sessionId===task.sessionId&&
    repair.reusedInitialSessionId===previous.taskCheck.sessionId&&repair.reusedAuditSha256===snapshotDigest(prior),
    'coverage review did not retain the actual blind execution')
  assert.deepEqual(matchedFrozenObservation(pair,task),matchedFrozenObservation(pair,previous.taskCheck))
  assert(!taskResultDifferences(pair.expected,first.taskCheck.results,first.taskCheck.invalidResponse).length)
  assert(audit?.status==='unresolved'&&audit.casesSha256===sha&&audit.sourceDraftId===first.draftId&&
    (audit.computations===2||kind==='coverage'&&stoppedAtCoverage(audit))&&(kind==='coverage'?
      audit.issues.includes('coverage')&&audit.coverage?.assignments.some(row=>row.missing.length):
      retryableFixedAudit(audit)&&audit.issues.some(issue=>issue==='unavailable'||issue==='disagreement')),
    'independent source review did not establish the retained case-contract gap')
  verifiedAuditModel(first,failed,audit,true)
  verifyCaseAuthors(audit,retained.seen,false,pair)
  await confirmedScript(dir,first,target)
  for(const result of [first,previous,failed])await verifyCaseAuthorReceipts(dir,result)
  return {first,failed,pair,audit,history:retained.history,
    review:{initialSha256:initial.sha256,interruptedSha256:stopped.sha256,reviewSha256:retry.sha256}}
}

// A completed initial run and an adverse independent source review can
// justify preparing a new case. Neither observation qualifies the replacement
// for admission, and the original executions remain charged to its budget.
export async function preparedCaseReviewGap(dir,target,sha,kind){
  assert(kind==='input'||kind==='audit')
  const initial=await storedObservation(dir,'checks.output.json'),stopped=await storedObservation(dir,'confirm.output.json')
  const first=initial.result,failed=stopped.result
  const pair=parseSkillCases((await verifyFile(join(dir,'checks',target+'.cases.json'),sha)).toString('utf8'))
  assert(!pair.acceptance&&first.caseReview?.status==='consistent'&&first.caseReview.casesSha256===sha&&
    !first.caseReview.previousSha256,'input review requires an independently prepared fixed case')
  const history=[...checkedRun(first,first,target,sha,false)]
  assert(first.caseReview.sourceDraftId===history[0].draftId&&!history.some(run=>run.caseAudit),
    'original case preparation changed its source')
  assert(failed.kind==='create-checks'&&failed.draftId===first.draftId&&!failed.caseReview&&!failed.revised&&
    !failed.generated.length&&!failed.buildArgs.length,'input review changed the original artifact')
  assert.deepEqual(failed.review,first.review)
  assert.deepEqual(failed.components,first.components)
  const repair=failed.repair,task=failed.taskCheck,run=repair.history[0],audit=run?.caseAudit
  assert(repair.status==='no-progress'&&repair.actualRechecks===0&&repair.history.length===1&&
    Number.isSafeInteger(repair.maxRounds)&&repair.maxRounds>0&&repair.maxRounds<=remainingConfirmationRounds(history)&&
    run.action==='initial'&&!run.feedback?.length&&!run.proposals.length&&!run.rejections.length&&
    run.draftId===first.draftId&&run.sessionId===task.sessionId&&task.passed===false&&task.casesSha256===sha&&
    task.profile===first.taskCheck.profile&&task.model===first.taskCheck.model,
    'expected the actual stopped confirmation of the prepared case')
  assert.deepEqual(task.loaded,[target])
  assert.deepEqual(run.differences,task.differences)
  assert.deepEqual(run.rowSessions,task.rowSessions,'stopped blind row sessions changed')
  assert.deepEqual(taskResultDifferences(pair.expected,task.results,task.invalidResponse),task.differences)
  assert(audit?.status==='unresolved'&&audit.computations===2&&audit.casesSha256===sha&&
    audit.sourceDraftId===first.draftId&&audit.disputed.length&&
    (kind==='input'?audit.issues.includes('inputIssue'):
      retryableFixedAudit(audit)&&audit.issues.some(issue=>issue==='unavailable'||issue==='disagreement')),
    'independent review did not establish the case preparation gap')
  verifiedAuditModel(first,failed,audit,false)
  const confirmed=[...history,{...run,action:'confirm'}],seen=taskExecutionIds(confirmed)
  verifyCaseAuthors(first.caseReview,seen,true,pair)
  for(const step of history)for(const author of step.sessions??[]){
    assert(!seen.has(author.sessionId),'duplicate actual revision author')
    seen.add(author.sessionId)
  }
  verifyCaseAuthors(audit,seen,false,pair)
  await confirmedScript(dir,first,target)
  for(const result of [first,failed])await verifyCaseAuthorReceipts(dir,result)
  return {first,failed,pair,audit,history:confirmed,review:{initialSha256:initial.sha256,reviewSha256:stopped.sha256}}
}

async function confirmationFiles(dir,target,sha,pending,maxRounds=maxRechecks) {
  const read=(name,optional=false)=>storedObservation(dir,name,optional)
  const initial=await read('checks.output.json'), revised=await read('confirm.output.json')
  const resumed=await read('continue.output.json',true)
  if (pending) assert(!resumed,'confirmation already continued')
  const pair=parseSkillCases((await verifyFile(join(dir,'checks',target+'.cases.json'),sha)).toString('utf8'))
  const joined=pending ? pendingConfirmation(initial.result,revised.result,target,sha,pair,maxRounds) :
    confirmationHistory(initial.result,revised.result,target,sha,resumed?.result,pair,maxRounds)
  for (const {result} of [initial,revised,...(resumed?[resumed]:[])]) {
    await confirmedScript(dir,result,target)
    await verifyCaseAuthorReceipts(dir,result)
  }
  return {...joined,pair,revision:(resumed??revised).result,proposal:initial.result.caseReview,
    review:{initialSha256:initial.sha256,revisionSha256:revised.sha256,...(resumed?{continuationSha256:resumed.sha256}:{}),
      ...(joined.reusedPreparation?{reusedPreparationSha256:snapshotDigest(initial.result.caseReview)}:{})}}
}
export const revisedConfirmation=(dir,target,sha,maxRounds)=>confirmationFiles(dir,target,sha,false,maxRounds)
export const exhaustedConfirmation=(dir,target,sha,maxRounds)=>confirmationFiles(dir,target,sha,true,maxRounds)

// A completed blind disagreement consumes its original slot. It can
// be the diagnostic input to another revision of the same frozen pair.
export function failedBlindObservation(joined,failed,pair,target,sha) {
  const task=failed.taskCheck,previous=joined.revision
  assert(failed.kind==='create-checks' && failed.draftId===previous.draftId &&
    !failed.repair && !failed.caseReview && !failed.revised && !failed.entryId &&
    !failed.generated.length && !failed.buildArgs.length &&
    task?.passed===false && !task.invalidResponse && !pair.acceptance && task.casesSha256===sha &&
    task.profile===previous.taskCheck.profile && task.model===previous.taskCheck.model &&
    typeof task.sessionId==='string' && task.sessionId && !joined.seen.has(task.sessionId) &&
    Number.isSafeInteger(task.attempts) && task.attempts>=1 && task.attempts<=(task.rowSessions?12:6),
    'continuation requires an actual failed blind execution of the reviewed draft')
  assert(skillExecutionSessionIds(task).every(id=>!joined.seen.has(id)),'repeated blind execution session')
  assert.deepEqual(task.loaded,[target])
  const kinds=[]
  assert.deepEqual(taskResultDifferences(pair.expected,task.results,task.invalidResponse,kinds),task.differences)
  assert(task.differences.length && task.feedback?.length,'blind execution must have a substantive disagreement')
  assert.deepEqual(kinds,task.mismatchKinds)
  assert.deepEqual(task.feedback,executionFeedback(pair.input,task.differences,kinds))
  taskDeliveryEvidence(task,pair.expected.length)
  return task
}

export async function failedReconfirmation(dir,target,sha,maxRounds=maxRechecks) {
  const joined=await revisedConfirmation(dir,target,sha,maxRounds)
  const failed=await storedObservation(dir,'reconfirm.output.json')
  const pair=parseSkillCases((await verifyFile(join(dir,'checks',target+'.cases.json'),sha)).toString('utf8'))
  const task=failedBlindObservation(joined,failed.result,pair,target,sha)
  const remaining=remainingConfirmationRounds([...joined.history,task],maxRounds)
  assert(remaining>0,'no remaining repair and confirmation budget')
  return {...joined,task,pair,remaining,maxRounds,review:{...joined.review,failedSha256:failed.sha256}}
}

export function continuedBlindHistory(pending,result,observedAt,target,sha) {
  const {task,pair,history,revision,remaining}=pending
  const {repair,taskCheck}=result
  const auditModel=repair?.reusedAuditModel
  assert(auditModel===undefined||typeof auditModel==='string'&&auditModel.trim()&&auditModel.length<=200&&auditModel!==task.model,
    'invalid independent review model for the earlier blind failure')
  const model=auditModel??task.model
  assert(Number.isSafeInteger(observedAt) && observedAt>=0 && result.kind==='create-checks' &&
    validDraft(result.draftId) && !result.caseReview && repair?.maxRounds===remaining &&
    repair.reusedInitialSessionId===task.sessionId && Array.isArray(repair.history) &&
    repair.history.length===repair.actualRechecks+1 && repair.actualRechecks<=remaining,
    'failed confirmation repair budget changed')
  const part=repair.history,first=part[0]
  assert(first.draftId===revision.draftId && first.sessionId===task.sessionId && first.action==='initial' &&
    first.observedAt===observedAt && first.attempts===task.attempts && !first.feedback,
    'continued repair did not reuse the original blind failure')
  assert.deepEqual(first.differences,task.differences)
  assert.deepEqual(first.mismatchKinds,task.mismatchKinds)
  assert.deepEqual(first.responseIssues,task.responseIssues)
  assert.deepEqual(first.rowSessions,task.rowSessions,'continued blind row sessions changed')
  const {deliverySha256,criteriaSha256}=taskDeliveryEvidence(task,pair.expected.length)
  assert(first.deliverySha256===deliverySha256 && first.criteriaSha256===criteriaSha256,'blind delivery changed')
  const seen=new Set(pending.seen)
  for(const id of taskExecutionIds(part)){
    assert(!seen.has(id),'continued repair reuses an earlier execution')
    seen.add(id)
  }
  const audits=part.filter(run=>run.caseAudit)
  assert(audits.length<=1,'unexpected repeated source audit')
  for(const {caseAudit:audit} of audits){
    assert(audit.casesSha256===sha &&
      [revision.draftId,pending.proposal.sourceDraftId].includes(audit.sourceDraftId),'continued source audit changed')
    verifiedAuditModel(revision,result,audit,true)
    verifyCaseAuthors(audit,seen,false,pair)
  }
  for(const run of part)for(const author of run.sessions??[]){
    assert(['5-04','3-02','4-01','4-02','4-03'].includes(author.stage)&&
      author.profile===task.profile&&author.model===model,'changed continued author scope')
    verifyAuthors([author],seen,[author.stage])
  }
  const combined=[...history,{...first,action:'confirm'},...part.slice(1)]
  assert(combined.length<=(pending.maxRounds??maxRechecks),'no slot reserved for fresh confirmation')
  if(repair.status==='passed'){
    checkedRun(result,revision,target,sha,false,model)
    assert(result.draftId!==revision.draftId && result.entryId!==revision.entryId &&
      part.some(run=>run.action==='revise') && first.caseAudit?.status==='consistent',
      'continued repair needs an independently audited changed Skill')
  }else{
    assert(['no-progress','exhausted','interrupted'].includes(repair.status)&&!result.generated.length&&!result.buildArgs.length,
      'invalid stopped continuation')
    if(repair.status==='interrupted')assert(!taskCheck)
    else {
      const kinds=[]
      assert(taskCheck?.passed===false&&taskCheck.casesSha256===sha&&taskCheck.profile===task.profile&&
        taskCheck.model===(part.length===1?task.model:model)&&taskCheck.sessionId===part.at(-1).sessionId&&result.draftId===part.at(-1).draftId)
      assert.deepEqual(taskCheck.loaded,[target])
      assert.deepEqual(taskResultDifferences(pair.expected,taskCheck.results,taskCheck.invalidResponse,kinds),taskCheck.differences)
      assert.deepEqual(kinds,taskCheck.mismatchKinds)
    }
  }
  return {history:combined,audit:audits[0]?.caseAudit,seen}
}

export async function continuedFailedReconfirmation(dir,target,sha,completed=false,maxRounds=maxRechecks) {
  const pending=await failedReconfirmation(dir,target,sha,maxRounds)
  return continuedResponse(dir,target,sha,pending,completed)
}

async function continuedResponse(dir,target,sha,pending,completed) {
  const request=await storedObservation(dir,'after-reconfirm.request.json')
  const observedAt=request.result.observedAt
  assert.deepEqual(request.result,{...pending.review,remaining:pending.remaining,observedAt})
  const next=await storedObservation(dir,'after-reconfirm.output.json')
  const resumed=continuedBlindHistory(pending,next.result,observedAt,target,sha)
  const auditModel=next.result.repair.reusedAuditModel
  const joined={...pending,...resumed,revision:next.result,review:{...pending.review,
    ...(auditModel?{auditModel}:{}),requestSha256:request.sha256,afterFailureSha256:next.sha256}}
  await verifyCaseAuthorReceipts(dir,next.result)
  await confirmedScript(dir,next.result,target)
  if(!completed)return joined
  const final=await storedObservation(dir,'after-reconfirm-confirm.output.json')
  verifyReconfirmation(joined,final.result)
  await confirmedScript(dir,final.result,target)
  return {...joined,confirm:final.result,review:{...joined.review,afterFailureConfirmSha256:final.sha256}}
}

// A failed blind confirmation belongs to the ledger once, including when
// its results are later used to check the public fields. Retain the last
// reviewed implementation, never the unsuccessful continuation as a pass.
export async function reconfirmationCoverageGap(dir,target,sha) {
  const pending=await failedReconfirmation(dir,target,sha)
  const joined=await continuedResponse(dir,target,sha,pending,false)
  const {pair,audit,revision:failed,history,review}=joined,first=pending.revision
  const {repair}=failed,run=repair.history[0]
  assert(!pair.acceptance&&stoppedAtCoverage(audit)&&audit.sourceDraftId===first.draftId&&
    repair.status==='no-progress'&&repair.actualRechecks===0&&run.caseAudit===audit&&
    !run.sessions?.length&&!run.proposals.length&&!run.rejections.length&&
    !failed.entryId&&!failed.revised&&failed.draftId===first.draftId&&validHash(first.review?.digest)&&
    failed.review.digest===first.review.digest&&
    history.length===pending.history.length+1&&history.at(-1).sessionId===pending.task.sessionId,
    'expected an unchanged blind failure stopped at an independent coverage check')
  assert.deepEqual(failed.components,first.components)
  // Findings can be annotated by the new review. The observed execution
  // (including feedback, row sessions and costs) cannot change.
  const execution=({findings,...task})=>task
  assert.deepEqual(execution(failed.taskCheck),execution(pending.task))
  return {first,failed,pair,audit,history,review,proposal:pending.proposal,lineage:pending.history}
}

// An explicitly corrected discovery configuration can repeat an incomplete
// read-only load. Preserve its report and every completed task observation.
// A scope violation or a completed delivery must use the ordinary repair path.
export function verifyConfirmationLoadFailure(joined,failed) {
  assert(joined.history.length<=(joined.maxRounds??maxRechecks),
    'no remaining independent confirmation slot')
  assert(skillExecutionInterruption(failed)==='skill-load' && !failed.repair &&
    !failed.caseReview && !failed.revised && !failed.target && !failed.entryId &&
    failed.draftId===joined.revision.draftId,'expected an incomplete load of the reviewed Skill')
  assert.deepEqual(failed.components,joined.revision.components,'interrupted load changed the reviewed components')
}

export async function confirmationLoadFailure(dir,joined) {
  const saved=await storedObservation(dir,'reconfirm.output.json',true)
  if(!saved||skillExecutionInterruption(saved.result)!=='skill-load')return joined
  verifyConfirmationLoadFailure(joined,saved.result)
  return {...joined,review:{...joined.review,loadFailureSha256:saved.sha256}}
}

export function verifyReconfirmation(joined,confirm) {
  const {revision,seen,pair}=joined
  assert(joined.history.length<=(joined.maxRounds??maxRechecks),'no remaining independent confirmation slot')
  const check=confirm.taskCheck
  assert(confirm.kind==='create-checks' && !confirm.repair && !confirm.caseReview &&
    confirm.draftId===revision.draftId && confirm.target===revision.target && confirm.entryId===revision.entryId &&
    confirm.generated?.length===1 && confirm.generated[0].sha256===revision.generated[0].sha256 &&
    confirm.generated[0].entryId===revision.entryId && confirm.generated[0].draftId===revision.draftId &&
    confirm.generated[0].target===revision.target,'independent confirmation changed the revised artifact')
  assert(check.passed===true && !check.differences.length && check.casesSha256===revision.taskCheck.casesSha256 &&
    check.profile===revision.taskCheck.profile && check.model===revision.taskCheck.model &&
    check.sessionId && !seen.has(check.sessionId),'missing independent confirmation of the revised artifact')
  assert(skillExecutionSessionIds(check).every(id=>!seen.has(id)),'repeated blind execution session')
  assert.deepEqual(check.loaded,[revision.target])
  if(pair)assert(!taskResultDifferences(pair.expected,check.results,check.invalidResponse).length,
    'final independent output does not satisfy its frozen case')
}

export async function verifyConfirmationLineage(dir,draft,test) {
  if (!test.replay.parentDraftId) {
    const {history,proposal}=test.replay
    assert(!test.replay.parentEntryId && proposal?.sourceDraftId===draft.draftId && !proposal.probeRevision &&
      history.length && history.every(h=>h.draftId===draft.draftId && h.action!=='revise') &&
      test.replay.draftId===draft.draftId,'unverified direct confirmation')
    return
  }
  const chain=await taskRevisionChain(draft,test,async id=>{
    assert(validDraft(id))
    const file=join(dir,'inventory/drafts',id,'draft.json')
    return parseUnambiguousJson((await readIntakeFile(file,false,16*1024*1024)).toString('utf8'))
  })
  assert(chain && chain.origin===test.replay.parentDraftId,'missing revision lineage')
}


// A prior batch could name a settings directory from the requested timeout
// before persisting the actual normalized batch timeout. Authenticate that
// exact transformation while keeping both recorded model configurations.
export async function recordedModelConfigurations(dir,original) {
  const {parseSettings}=await import('../../../dist/commands/metaharness/settings.js')
  const stored=await read(join(dir,'model/_settings.json'),true)
  const prior=original&&await read(join(original.working,'model/_settings.json'),true)
  const configurations=[...(stored?[parseSettings(stored)]:[]),...(prior?[parseSettings(prior)]:[])]
  const revisions=join(dir,'model/revisions')
  for(const name of await readdir(revisions).catch(error=>{
    if(error.code==='ENOENT')return []
    throw error
  })){
    assert(validHash(name),'invalid model configuration revision')
    const config=parseSettings(await read(join(revisions,name,'_settings.json')))
    const requested=stored&&{...config,timeoutMs:stored.timeoutMs??2400000}
    assert(digest(config)===name||config.timeoutMs===2400000&&requested&&digest(requested)===name,
      'model configuration revision changed')
    configurations.push(config)
  }
  return configurations
}

export async function verifyReconfirmationRecord(dir,test,totalRounds,original) {
  const proof=test.replay
  assert(proof?.reconfirmation && proof.confirmed===true && proof.audit==='consistent' &&
    proof.casesSha256===test.casesSha256 && proof.entryId===test.entryId && proof.target===test.target &&
    proof.checks?.length===2 && !proof.original && !proof.resumedFrom && test.taskPassed)
  const interrupted=Object.hasOwn(proof.reconfirmation,'interruptedSha256')
  const retried=Object.hasOwn(proof.reconfirmation,'failedSha256')
  assert(!interrupted||!retried,'ambiguous confirmation continuation')
  let joined=interrupted ? await reviewConfirmationStop(dir,test.target,test.casesSha256,true,totalRounds) :
    retried ? await continuedFailedReconfirmation(dir,test.target,test.casesSha256,true,totalRounds) :
    await revisedConfirmation(dir,test.target,test.casesSha256,totalRounds)
  if(!interrupted&&!retried)joined=await confirmationLoadFailure(dir,joined)
  const confirm=joined.confirm??await read(join(dir,joined.review.loadFailureSha256?'reconfirm-after-load.output.json':'reconfirm.output.json'))
  if (!interrupted) verifyReconfirmation(joined,confirm)
  else {
    assert(proof.reviewDigest===joined.revision.review.digest)
    const origin=joined.proposal.probeRevision?.parentDraftId??joined.proposal.sourceDraftId
    if(origin===proof.draftId)assert(!proof.parentDraftId&&!proof.parentEntryId)
    else assert(proof.parentDraftId===origin&&typeof proof.parentEntryId==='string'&&proof.parentEntryId)
  }
  for (const [i,session] of [joined.revision.taskCheck,confirm.taskCheck].entries()) {
    assert.deepEqual(proof.checks[i],taskReplaySummary(session,i===0?'blind':'confirm'))
  }
  assert.deepEqual(proof.reconfirmation,joined.review)
  if(proof.reconfirmation.auditModel){
    const {sameDshDeployment}=await import('../../../dist/commands/metaharness/settings.js')
    const first=await read(join(dir,'checks.output.json'))
    const configurations=await recordedModelConfigurations(dir,original)
    const before=configurations.find(
      settings=>settings.model===first.taskCheck.model&&settings.profile===first.taskCheck.profile)
    const after=configurations.find(settings=>settings.model===proof.reconfirmation.auditModel&&
      settings.profile===first.taskCheck.profile)
    assert(before&&after&&sameDshDeployment(before,after),
      'new independent audit must retain the recorded named DSH deployment')
  }
  assert.deepEqual(proof.history,joined.history)
  assert.deepEqual(proof.proposal,joined.proposal)
  assert.deepEqual(test.caseReview,joined.proposal)
  assert.deepEqual(test.caseAudit,joined.audit)
  assert(proof.rechecks===joined.history.length-1 && test.rechecks===proof.rechecks &&
    joined.revision.draftId===proof.draftId && joined.revision.entryId===test.entryId &&
    joined.revision.generated[0].sha256===test.sha256 && test.taskSessionId===joined.revision.taskCheck.sessionId &&
    proof.checks[0].sessionId===test.taskSessionId && proof.checks[1].sessionId===confirm.taskCheck.sessionId)
}

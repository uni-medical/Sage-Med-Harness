// LOCKED: false
// Replay evidence for a stopped paper task after a change to the execution
// protocol. A row diagnostic is never a replacement for a blind task run.
import assert from 'node:assert/strict'
import {basename,join,resolve} from 'node:path'
import {assertIntakePath} from '../../../dist/core/shared/fs-lock.js'
import {compareSkillResults,executionFeedback,parseSkillCases,reviewedPaperPair,skillResponseIssues,taskResultDifferences} from '../../../dist/commands/create/paper2plugin/skill-cases.js'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {supplementReceipt} from '../../../dist/commands/create/paper2plugin/case-source.js'
import {maxRechecks,taskRecoveryBudget} from '../../../dist/commands/create/paper2plugin/admission-loop.js'
import {admissionScope} from '../../../dist/commands/create/entry-auto-admission.js'
import {digest,read,validDraft,validHash,validTarget,verifyFile} from './paper-batch-io.mjs'
import {initialCaseEvidence,taskDeliveryEvidence,taskExecutionIds,verifyAuthors,verifyCaseAuthors,verifyCaseSessions,verifyRuleLookup,verifyCheck} from './paper-batch-checks.mjs'
import {verifyConfirmationLineage} from './paper-task-confirmation.mjs'

// A format change or a retryable interruption may justify re-executing the
// exact frozen task. A stopped report with no returned taskCheck owns only
// its recorded diagnoses, never an invented result for the lost response.
export function protocolStoppedTask(first,stopped,pair,{draftId,target,casesSha256,stage,extraDigest}) {
  const repair=stopped.repair
  const format=stage==='checks' && repair?.status==='no-progress' && stopped.taskCheck?.invalidResponse
  const interrupted=stage==='confirm' && repair?.status==='interrupted' && repair.retryable===true
  if(!format&&!interrupted)return
  assert(!extraDigest && validDraft(draftId) && validTarget(target) && validHash(casesSha256) &&
    first.draftId===draftId && stopped.draftId===draftId && stopped.kind==='create-checks' &&
    !stopped.generated.length && !repair.interruptedDraftId && Array.isArray(repair.history) &&
    repair.history.length && repair.actualRechecks===repair.history.length-1 &&
    Number.isSafeInteger(repair.maxRounds) && repair.maxRounds<=maxRechecks && repair.actualRechecks<=repair.maxRounds &&
    repair.history.every(run=>run.draftId===draftId && !run.proposals.length &&
      (!run.caseAudit || run.caseAudit.status==='consistent') && !run.review),
    'protocol retry requires the unchanged reviewed task')
  const last=repair.history.at(-1)
  assert(last.differences.length && Array.isArray(last.mismatchKinds) &&
    last.differences.length===last.mismatchKinds.length &&
    last.mismatchKinds.every(kind=>['missing','type','length','value'].includes(kind)),
    'missing actual failure diagnostics')
  const feedback=executionFeedback(pair.input,last.differences,last.mismatchKinds)
  assert(feedback.length)
  const responseIssues=last.responseIssues
  if(responseIssues)assert(Array.isArray(responseIssues) && responseIssues.length &&
    new Set(responseIssues).size===responseIssues.length && responseIssues.every(issue=>skillResponseIssues.includes(issue)),
    'invalid previous response format')
  function checkTask(task,profile,model){
    assert(task.passed===false && !task.matchesFrozen && task.casesSha256===casesSha256 &&
      task.profile===profile && task.model===model && task.sessionId===last.sessionId && task.attempts===last.attempts)
    assert.deepEqual(task.rowSessions,last.rowSessions)
    assert.deepEqual(task.loaded,[target])
    const kinds=[]
    assert.deepEqual(taskResultDifferences(pair.expected,task.results,task.invalidResponse,kinds),last.differences)
    assert.deepEqual(task.differences,last.differences)
    assert.deepEqual(task.mismatchKinds,kinds)
    assert.deepEqual(kinds,last.mismatchKinds)
    assert.deepEqual(task.feedback,feedback)
    assert.deepEqual(task.responseIssues,responseIssues)
    if(task.invalidResponse)assert(!task.deliverables && !task.deliverySha256 && !task.criteriaSha256)
    else taskDeliveryEvidence(task,pair.expected.length)
  }
  const previousDiagnostics=(profile,model)=>{
    const fields=[...feedback],formats=new Set(responseIssues??[])
    for(const run of [...repair.history].reverse()){
      assert(Array.isArray(run.differences) && (!run.mismatchKinds || run.mismatchKinds.length===run.differences.length))
      for(const issue of run.responseIssues??[]){
        assert(skillResponseIssues.includes(issue),'invalid preceding format feedback')
        formats.add(issue)
      }
      for(const issue of executionFeedback(pair.input,run.differences,run.mismatchKinds??[]))
        if(fields.length<12 && !fields.some(f=>f.field===issue.field&&f.kind===issue.kind))fields.push(issue)
    }
    return {profile,model,feedback:fields,...(formats.size?{responseIssues:[...formats]}:{})}
  }
  if(format){
    const task=stopped.taskCheck
    assert(responseIssues?.length && task.profile && task.model)
    checkTask(task,task.profile,task.model)
    taskExecutionIds(repair.history)
    return {previous:previousDiagnostics(task.profile,task.model)}
  }
  const task=first.taskCheck
  assert(!stopped.taskCheck && !stopped.caseReview && first.repair?.status==='passed' &&
    first.repair.actualRechecks===0 && first.repair.history.length===1 && first.generated.length===1 &&
    first.target===target && task?.passed===true && !task.invalidResponse && !task.differences.length &&
    !task.mismatchKinds.length && !task.feedback && !task.rowSessions &&
    task.casesSha256===casesSha256 && task.profile && task.model &&
    validHash(first.review?.digest) && first.review.digest===stopped.review?.digest &&
    ['quota','provider-quota','provider-auth','timeout','rate-limit'].includes(repair.interruptionKind) &&
    Number.isSafeInteger(repair.attempts) && repair.attempts>=0 && repair.attempts<=6 &&
    repair.maxRounds<=maxRechecks-first.repair.history.length,'invalid interrupted confirmation')
  assert.deepEqual(task.loaded,[target])
  assert.deepEqual(compareSkillResults(pair.expected,task.results),[])
  const budget=taskRecoveryBudget(repair.maxRounds,repair.actualRechecks,true)
  assert(repair.remainingRechecks===budget.remainingRechecks && repair.resumeRepairRounds===budget.resumeRepairRounds)
  taskExecutionIds([...first.repair.history,...repair.history])
  if(repair.lastCompletedTask)checkTask(repair.lastCompletedTask,task.profile,task.model)
  return {interrupted:true,previous:previousDiagnostics(task.profile,task.model)}
}

// The batch can run an unassisted confirmation after the first command
// audited an existing pair. Preserve its failure even without a repair trace.
// Only an exact, independently supported pair and an untouched first pass
// may enter the same one-shot row diagnostic as the regular CLI.
export function failedConfirmation(first,stopped,pair,{draftId,target,entryId,casesSha256,stage,extraDigest}) {
  const start=first.taskCheck,end=stopped.taskCheck,history=first.repair?.history
  assert(stage==='confirm' && !extraDigest && validDraft(draftId) && validTarget(target) && validHash(casesSha256) &&
    first.kind==='create-checks' && first.draftId===draftId && first.target===target && first.entryId===entryId &&
    first.generated?.length===1 && first.generated[0].draftId===draftId && first.generated[0].target===target &&
    first.generated[0].entryId===entryId && validHash(first.generated[0].sha256) &&
    first.repair?.status==='passed' && first.repair.actualRechecks===0 && history.length===1)
  const [run]=history,audit=run.caseAudit
  assert(run.draftId===draftId && run.action==='initial' && run.sessionId===start.sessionId &&
    !run.differences.length && !run.proposals.length && !run.feedback && !run.rowSessions &&
    !run.sessions?.length && !run.review && run.attempts===start.attempts &&
    audit?.status==='consistent' && audit.casesSha256===casesSha256 && audit.sourceDraftId===draftId && !audit.reviewSource)
  assert(start.passed===true && !start.differences.length && !start.mismatchKinds.length && !start.feedback &&
    start.profile && start.model && stopped.kind==='create-checks' && stopped.draftId===draftId &&
    !stopped.repair && !stopped.caseReview && !stopped.generated.length && end.passed===false &&
    end.profile===start.profile && end.model===start.model && end.differences.length && end.feedback?.length)
  for(const task of [start,end]) {
    assert(task.casesSha256===casesSha256 && !task.invalidResponse && !task.matchesFrozen && !task.rowSessions &&
      Number.isSafeInteger(task.attempts) && task.attempts>0 && task.attempts<=6)
    assert.deepEqual(task.loaded,[target])
    const kinds=[]
    assert.deepEqual(compareSkillResults(pair.expected,task.results,'results',kinds),task.differences)
    assert.deepEqual(task.mismatchKinds,kinds)
  }
  assert.deepEqual(end.feedback,executionFeedback(pair.input,end.differences,end.mismatchKinds))
  const failed={action:'confirm',draftId,sessionId:end.sessionId,attempts:end.attempts,differences:end.differences,
    ...(end.rateLimitRetries?{rateLimitRetries:end.rateLimitRetries}:{}),
    proposals:[],rejections:[]}
  const ids=taskExecutionIds([run,failed])
  verifyCaseSessions(audit,pair,ids)
  const proposal=first.caseReview
  if(proposal) {
    assert(proposal.casesSha256===casesSha256 && proposal.sourceDraftId===draftId && proposal.status==='corrected')
    verifyCaseSessions(proposal,pair,ids,!proposal.previousSha256)
  }
  return {failed,audit}
}

// A later execution protocol may justify one more row diagnostic after a
// real failed one. Both remain part of the original budget and public
// feedback history. No prior result value is sent to the execution agent.
export function previousRowHistory(tasks,pair,previous,{draftId,target,casesSha256}) {
  const feedback=[...previous.feedback??[]],history=[],formatIssues=new Set(previous.responseIssues??[])
  assert(tasks.length<=maxRechecks && (tasks.length===0 || feedback.length))
  assert([...formatIssues].every(issue=>skillResponseIssues.includes(issue)),'unknown preceding response format diagnostic')
  let confirmations=0
  for(const task of tasks) {
    const isolated=task.rowSessions!==undefined
    assert(task.casesSha256===casesSha256 && !task.matchesFrozen &&
      task.profile===previous.profile && task.model===previous.model &&
      Number.isSafeInteger(task.attempts)&&task.attempts>0&&task.attempts<=(isolated?12:6)&&
      (isolated ? !confirmations && task.rowSessions?.length===2 : confirmations>0),
      'invalid prior execution or confirmation')
    assert.deepEqual(task.loaded,[target])
    const kinds=[]
    assert.deepEqual(taskResultDifferences(pair.expected,task.results,task.invalidResponse,kinds),task.differences)
    assert.deepEqual(task.mismatchKinds,kinds)
    assert.equal(task.passed,!task.differences.length)
    assert(!task.invalidResponse || task.deliverables===undefined && task.deliverySha256===undefined && task.criteriaSha256===undefined,
      'invalid response claims a valid delivery')
    if(task.responseIssues!==undefined){
      assert(task.invalidResponse && Array.isArray(task.responseIssues) && task.responseIssues.length>0 &&
        new Set(task.responseIssues).size===task.responseIssues.length && task.responseIssues.every(issue=>skillResponseIssues.includes(issue)),
        'invalid prior response format diagnostics')
      task.responseIssues.forEach(issue=>formatIssues.add(issue))
    }
    const observed=executionFeedback(pair.input,task.differences,kinds)
    if(task.passed)assert(!task.feedback)
    else assert.deepEqual(task.feedback,observed)
    history.push({draftId,action:isolated?'execute':'confirm',sessionId:task.sessionId,attempts:task.attempts,
      differences:task.differences,mismatchKinds:kinds,proposals:[],rejections:[],
      ...(task.responseIssues?{responseIssues:task.responseIssues}:{}),
      ...(task.rateLimitRetries?{rateLimitRetries:task.rateLimitRetries}:{}),
      ...(isolated?{rowSessions:task.rowSessions,feedback:feedback.slice()}:{}),
      ...taskDeliveryEvidence(task,pair.expected.length)})
    // A passed isolated diagnostic needs two succeeding blind runs. If a
    // blind run fails, preserve both receipts and all observed public fields.
    if(task.passed){
      confirmations++
      assert(confirmations<=2,'completed blind confirmations cannot be reopened as a failure')
    }else confirmations=0
    for(const issue of observed)if(feedback.length<12 &&
      !feedback.some(f=>f.field===issue.field && f.kind===issue.kind))feedback.push(issue)
  }
  assert(!confirmations,'unfinished previous confirmation')
  taskExecutionIds(history)
  return {history,feedback,formatIssues:[...formatIssues]}
}

export async function readPreviousRowScreens(dir,ref,target,reviewDigest) {
  const {previousScreens,...basis}=ref
  if(previousScreens===undefined)return []
  assert(Array.isArray(previousScreens) && previousScreens.length>0 && previousScreens.length<=maxRechecks &&
    !ref.extraDigest && ref.slot===basename(dir))
  const seen=new Set(),tasks=[]
  for(const [i,record] of previousScreens.entries()) {
    assert(Object.keys(record).every(k=>['batch','sha256','confirmations'].includes(k)) &&
      /^rows[1-9]\d*$/.test(record.batch) && validHash(record.sha256) && !seen.has(record.batch))
    seen.add(record.batch)
    const root=resolve(dir,'..','..',record.batch,ref.slot)
    assert(root!==resolve(dir))
    await assertIntakePath(root)
    const screen=parseUnambiguousJson((await verifyFile(join(root,'screen.json'),record.sha256)).toString('utf8'))
    assert.deepEqual(screen.ref,{...basis,...(i?{previousScreens:previousScreens.slice(0,i)}:{})})
    assert(screen.target===target && screen.reviewDigest===reviewDigest,'previous screen scope changed')
    tasks.push(screen.task)
    const started=await read(join(root,'confirming.json'),true)
    if(record.confirmations===undefined){
      assert(screen.task.passed===false&&!started,'previous screen cannot be repeated')
      continue
    }
    const refs=record.confirmations
    assert(screen.task.passed===true&&Array.isArray(refs)&&[1,2].includes(refs.length)&&refs.every(validHash),
      'previous screen requires its failed confirmation receipts')
    assert.deepEqual(started,{ref:screen.ref,target,reviewDigest,expectedRuns:2})
    for(const [j,sha] of refs.entries()){
      const name=j?'confirm.output.json':'checks.output.json'
      const response=parseUnambiguousJson((await verifyFile(join(root,name),sha)).toString('utf8'))
      const task=response.taskCheck
      assert(response.kind==='create-checks'&&response.draftId===ref.draftId&&!response.repair&&!response.caseReview&&
        task?.casesSha256===ref.casesSha256&&!task.rowSessions&&task.passed===(j<refs.length-1)&&
        Array.isArray(response.generated)&&response.generated.length===(task.passed?1:0),
        'previous blind confirmation changed')
      tasks.push(task)
    }
    if(refs.length===1)assert(!await read(join(root,'confirm.output.json'),true),'unaccounted previous confirmation')
  }
  return tasks
}

export function confirmedRecheck({first,stopped,screen,blind,confirmation,audit,observations,previousScreens=[]},pair,identity) {
  const {draftId,target,entryId,casesSha256,stage,extraDigest}=identity
  const expanded=extraDigest!==undefined
  const protocol=protocolStoppedTask(first,stopped,pair,identity)
  const previous=protocol?.previous??stopped.taskCheck,repair=stopped.repair,last=repair?.history.at(-1)
  assert(['checks','confirm'].includes(stage) && validDraft(draftId) && validTarget(target) &&
    validHash(casesSha256) && first.draftId===draftId && stopped.draftId===draftId)
  const plain=stage==='confirm' && !repair ? failedConfirmation(first,stopped,pair,identity) : undefined
  if(plain) assert.deepEqual(plain.audit,audit)
  else if(!protocol) {
    assert(repair?.status==='no-progress' && !stopped.generated.length && !repair.interruptedDraftId &&
      last && !last.proposals.length && previous?.passed===false && previous.casesSha256===casesSha256 &&
      !previous.invalidResponse && previous.sessionId===last.sessionId)
    if(expanded) {
      assert(validHash(extraDigest) && Boolean(screen)===Boolean(observations) && !pair.ruleSupplement && validHash(audit?.reviewSource?.digest) &&
        last.caseAudit?.status==='unresolved' && !last.caseAudit.reviewSource &&
        last.caseAudit.casesSha256===casesSha256 && last.caseAudit.sourceDraftId===audit.sourceDraftId)
      assert.deepEqual(previous.loaded,[target])
      assert.equal(Boolean(previous.matchesFrozen),previous.differences.length===0)
    }else assert(last.review?.cause==='unclear' && /^产物与原文一致[：:]/u.test(last.review.reason) &&
      previous.differences.length && previous.feedback?.length && !audit?.reviewSource)
    const kinds=[]
    assert.deepEqual(compareSkillResults(pair.expected,previous.results,'results',kinds),previous.differences)
    assert.deepEqual(previous.mismatchKinds,kinds)
    if(previous.differences.length)assert.deepEqual(previous.feedback,executionFeedback(pair.input,previous.differences,kinds))
    else assert(!previous.feedback)
  }
  const old=[]
  for(const item of stage==='checks'?[first]:[first,stopped]) {
    if(plain && item===stopped) { old.push(plain.failed); continue }
    const {history,actualRechecks}=item.repair
    assert(item.kind==='create-checks' && history[0].action==='initial' && history.length===actualRechecks+1 &&
      history.at(-1).draftId===draftId)
    if(!(protocol?.interrupted && item===stopped))assert(item.taskCheck.sessionId===history.at(-1).sessionId &&
      item.taskCheck.casesSha256===casesSha256 && item.taskCheck.profile===previous.profile &&
      item.taskCheck.model===previous.model)
    if(old.length) old.push({...history[0],action:'confirm'},...history.slice(1))
    else old.push(...history)
  }
  if(stage==='confirm') {
    assert(first.repair.status==='passed' && first.taskCheck.passed && first.generated.length===1 &&
      first.generated[0].sha256===blind.generated[0].sha256 && !stopped.caseReview)
  } else assert.deepEqual(first,stopped)
  const proposal=first.caseReview
  if(proposal && protocol){
    const evidence=initialCaseEvidence(first,target,pair,casesSha256)
    assert(evidence.exactAgreement && evidence.coverageChecked,'protocol retry requires the original independently derived pair')
  }else if(proposal && !plain)assert(proposal.status==='consistent' && !proposal.previousSha256 &&
    proposal.casesSha256===casesSha256 && [1,2].includes(proposal.computations) && proposal.sourceDraftId===old[0].draftId)
  assert(audit?.status==='consistent' && audit.casesSha256===casesSha256 && audit.computations===2 &&
    validDraft(audit.sourceDraftId) && old.some(h=>h.draftId===audit.sourceDraftId))
  assert(old.every((h,i)=>!h.caseAudit || h.caseAudit.status==='consistent' || (expanded && i===old.length-1)))
  const reporting=(task,action,feedback)=>{
    assert(task?.passed===true && task.casesSha256===casesSha256 && !task.differences.length &&
      !task.mismatchKinds.length && !task.invalidResponse && !task.feedback && !task.matchesFrozen &&
      previous.profile && previous.model && task.profile===previous.profile && task.model===previous.model &&
      Number.isSafeInteger(task.attempts) && task.attempts>0 && task.attempts<=(action==='execute'?12:6))
    assert.deepEqual(task.loaded,[target])
    assert.deepEqual(compareSkillResults(pair.expected,task.results),[])
    const {sessionId,attempts,rowSessions}=task
    const result={draftId,action,sessionId,attempts,differences:[],proposals:[],rejections:[],
      ...(task.rateLimitRetries?{rateLimitRetries:task.rateLimitRetries}:{}),
      ...taskDeliveryEvidence(task,pair.expected.length)}
    if(action==='execute')return {...result,rowSessions,feedback}
    assert(!rowSessions,'full unassisted execution required')
    return result
  }
  const history=[...old]
  let feedback=previous.feedback
  if(previousScreens.length) {
    assert(!expanded && !observations)
    const prior=previousRowHistory(previousScreens,pair,previous,identity)
    history.push(...prior.history)
    feedback=prior.feedback
  }
  if(observations) {
    // A consistent source audit may be followed by a failing blind run.
    // Preserve both prior executions when the second one is the failure.
    assert(expanded && Array.isArray(observations) && [1,2].includes(observations.length) &&
      !old.some(h=>h.action==='execute' && h.draftId===draftId))
    const observed=observations.at(-1),task=observed.taskCheck
    assert(observed.kind==='create-checks' && observed.draftId===draftId && !observed.generated.length &&
      !observed.repair && !observed.caseReview && task.passed===false && task.casesSha256===casesSha256 &&
      !task.invalidResponse && !task.rowSessions && !task.matchesFrozen && task.differences.length &&
      task.model===previous.model && task.profile===previous.profile &&
      Number.isSafeInteger(task.attempts) && task.attempts>0 && task.attempts<=6)
    assert.deepEqual(task.loaded,[target])
    const keys=[]
    assert.deepEqual(compareSkillResults(pair.expected,task.results,'results',keys),task.differences)
    assert.deepEqual(task.mismatchKinds,keys)
    feedback=executionFeedback(pair.input,task.differences,keys)
    assert(feedback.length)
    assert.deepEqual(task.feedback,feedback)
    if(observations.length===2)history.push(reporting(observations[0].taskCheck,'confirm'))
    history.push({draftId,action:'confirm',sessionId:task.sessionId,attempts:task.attempts,
      differences:task.differences,proposals:[],rejections:[]})
  }
  if(!expanded || observations) {
    assert(screen.task.rowSessions?.length===2)
    history.push(reporting(screen.task,'execute',feedback))
  }
  history.push(reporting(blind.taskCheck,'confirm'))
  reporting(confirmation.taskCheck,'confirm')
  for(const item of [...(observations??[]).slice(0,-1),blind,confirmation]) {
    assert(item.kind==='create-checks' && item.draftId===draftId && !item.repair && !item.caseReview &&
      item.target===target && item.entryId===entryId && item.generated.length===1 &&
      item.generated[0].target===target && item.generated[0].entryId===entryId && item.generated[0].draftId===draftId &&
      validHash(item.generated[0].sha256) && item.generated[0].sha256===blind.generated[0].sha256)
  }
  // Charge the focused execution and both full confirmations, plus every
  // attempt after the original observation. A stopped budget cannot reopen.
  assert(history.length<=maxRechecks,'recheck exceeds the original repair budget')
  const ids=taskExecutionIds([...history,{...confirmation.taskCheck,action:'confirm'}])
  if(proposal)verifyCaseAuthors(proposal,ids,!proposal.previousSha256)
  if(expanded) {
    verifyCaseAuthors(last.caseAudit,ids,false)
    assert(audit.sessions.every(s=>s.model===previous.model && s.profile===previous.profile))
    verifyCaseSessions(audit,pair,ids)
  }else if(protocol){
    assert(audit.sessions.every(s=>s.model===previous.model && s.profile===previous.profile))
    verifyCaseSessions(audit,pair,ids)
  }else{
    verifyCaseAuthors(audit,ids,false)
    if(!plain)verifyAuthors(last.sessions,ids,['5-04'])
  }
  return history
}

export async function isolatedTaskRecord(dir,ref,view,grant,target,original,additional) {
  const {draftId,casesSha256,stage,batch,slot}=ref
  assert(/^[a-z]+[0-9]+$/.test(batch) && /^[1-9]\d*$/.test(slot) && slot===basename(dir) &&
    ['checks','confirm'].includes(stage) && draftId===view.draft.draftId && validTarget(target))
  const source=resolve(dir,'..','..',batch,slot)
  assert(resolve(dir)!==source)
  await assertIntakePath(source)
  const name=target+'.cases.json'
  const pair=parseSkillCases((await verifyFile(join(dir,'checks',name),casesSha256)).toString('utf8'))
  await verifyFile(join(source,'checks',name),casesSha256)
  const prior=async(which,sha)=>{
    const file=join(source,which+'.output.json')
    await verifyFile(file,sha)
    const value=await read(file)
    await verifyFile(file,sha)
    return value
  }
  const first=await prior('checks',ref.firstSha256),stopped=await prior(stage,ref.fileSha256)
  assert.equal(Boolean(additional),Object.hasOwn(ref,'extraDigest'))
  const screen=await read(join(dir,'screen.json'),Boolean(additional)),request=await read(join(dir,'requested.json'))
  const reviewDigest=view.review.digest
  const expansion=additional?{reviewSource:supplementReceipt(additional)}:{}
  assert.deepEqual(request,{ref,target,approval:grant,reviewDigest,...expansion})
  assert.deepEqual(await read(join(dir,'confirming.json')),{ref,target,reviewDigest,expectedRuns:2})
  if(!additional) {
    assert.deepEqual(screen.ref,ref)
    assert(screen.target===target && screen.reviewDigest===reviewDigest)
  }
  const plain=stage==='confirm' && !stopped.repair
  const corrected=plain && first.caseReview?.status==='corrected' && first.caseReview.previousSha256
  assert(original.mode==='task' && !original.sha256 && (corrected ?
    validHash(corrected) && corrected===original.casesSha256 && corrected!==casesSha256 :
    original.casesSha256 ? original.casesSha256===casesSha256 && !first.caseReview : first.caseReview && !first.caseReview.previousSha256))
  if(plain) {
    const script=first.generated[0],filename=basename(script.out)
    assert(script.out===join(source,'checks',filename) && filename.startsWith(target+'-') && filename.endsWith('.mjs'))
    await verifyFile(script.out,script.sha256)
  }
  const outcome=view.outcomes.find(o=>o.id===target)
  assert(outcome?.outcome==='generated' && !outcome.bindings?.length && admissionScope(view.draft.receipt,target).size===1)
  const entryId=outcome.entryId
  const initial=await read(join(dir,'checks.output.json'))
  let observations
  if(additional && screen){
    observations=initial.taskCheck.passed?[initial,await read(join(dir,'confirm.output.json'))]:[initial]
    const selection={ref,target,reviewDigest,attempts:observations.map(s=>digest(s))}
    assert.deepEqual(screen,{...selection,task:screen.task})
    assert.deepEqual(await read(join(dir,'focusing.json')),selection)
    assert.deepEqual(await read(join(dir,'rechecking.json')),{ref,target,reviewDigest,expectedRuns:2,screenSha256:digest(screen.task)})
  }
  const blind=observations?await read(join(dir,'repeat-checks.output.json')):initial
  const confirmation=await read(join(dir,observations?'repeat-confirm.output.json':'confirm.output.json'))
  const audit=(!additional?(plain?first:stopped).repair.history.findLast(h=>h.caseAudit)?.caseAudit:undefined) ?? await read(join(dir,'audit.json'))
  if(additional) {
    const paper=await reviewedPaperPair(view.draft,outcome,pair,join(dir,'inventory/drafts'),additional)
    assert(paper && paper.sourceDraftId===audit.sourceDraftId)
    assert.deepEqual(audit.reviewSource,expansion.reviewSource)
    assert.equal(Boolean(audit.ruleLookup),Boolean(paper.lookup))
    if(paper.lookup)verifyRuleLookup(audit.ruleLookup,new Set(),paper.lookup.index,pair)
  }
  const previousScreens=await readPreviousRowScreens(dir,ref,target,reviewDigest)
  const history=confirmedRecheck({first,stopped,screen,blind,confirmation,audit,observations,previousScreens},pair,
    {draftId,target,entryId,casesSha256,stage,extraDigest:ref.extraDigest})
  for(const item of [...(observations??[]).slice(0,-1),blind,confirmation]){
    const {out,sha256}=item.generated[0]
    assert(out===join(dir,'checks',basename(out)) && basename(out).startsWith(target+'-') && out.endsWith('.mjs'))
    await verifyFile(out,sha256)
  }
  assert.notEqual(blind.generated[0].out,confirmation.generated[0].out)
  const script=blind.generated[0],proposal=first.caseReview
  const replay={original:Boolean(original.casesSha256 && !corrected),entryId,draftId,target,reviewDigest,confirmed:true,
    casesSha256,audit:audit.status,history,rechecks:history.length-1,
    checks:[blind,confirmation].map(({taskCheck},i)=>({action:i?'confirm':'blind',sessionId:taskCheck.sessionId,
      attempts:taskCheck.attempts,...taskDeliveryEvidence(taskCheck,pair.expected.length)})),
    isolation:{ref,...expansion,...(screen?{screenSha256:digest(screen)}:{}),auditSha256:digest(audit)},...(proposal?{proposal}:{}),
    ...(draftId===grant.draftId?{}:{parentEntryId:original.entryId,parentDraftId:grant.draftId})}
  const test={target,entryId,mode:'task',key:digest([reviewDigest,target,entryId]),file:basename(script.out),sha256:script.sha256,
    taskSessionId:blind.taskCheck.sessionId,taskPassed:true,rechecks:history.length,casesSha256,
    ...taskDeliveryEvidence(blind.taskCheck,pair.expected.length),
    ...(proposal?{caseReview:proposal}:{}),caseAudit:audit,replay}
  if(replay.parentDraftId)await verifyConfirmationLineage(dir,view.draft,test)
  await verifyCheck(dir,test)
  return test
}

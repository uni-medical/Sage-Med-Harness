// LOCKED: false
// Public diagnostics are derived from the selected batch. Secondary runs
// may explain gaps but never create an installation or confer eligibility.
import {pythonStartupError,pythonStartupLocation,pythonStartupCondition,startupServiceRef} from '../../../dist/commands/create/python-startup.js'
import {pythonPackagingProblem,sourcePythonStartup} from '../../../dist/core/installer/runtime/python-resolution.js'
import assert from 'node:assert/strict'
import {basename,join} from 'node:path'
import {withDependencyRoots} from '../../../dist/commands/create/component-status.js'
import {previousRepair} from '../../../dist/commands/create/paper2plugin/repair-resume.js'
import {parseUserInventory} from '../../../dist/core/catalog/user-inventory.js'
import {maxCaseFields} from '../../../dist/commands/create/paper2plugin/skill-coverage.js'
import {auditIssues} from '../../../dist/commands/create/paper2plugin/skill-cases.js'
import {maxRechecks} from '../../../dist/commands/create/paper2plugin/admission-loop.js'
import {verifyRequirementFailure} from './paper-batch-checks.mjs'
import {probeIssueCodes} from '../../../dist/commands/create/paper2plugin/route-skill.js'
import {assertShareableSource,RepositoryCredentialError} from '../../../dist/commands/create/paper2plugin/github-snapshot.js'
import {localImportEvidence,missingSourceRoot,pythonImportRequirements,startupGuardContext} from '../../../dist/commands/create/paper2plugin/python-project.js'
import {importSiteEvidence,startupConfigEvidence} from '../../../dist/commands/create/paper2plugin/python-entries.js'
import {readRequiredResources,resourceFields} from '../../../dist/core/catalog/required-resources.js'
import {entryQaIdentity} from '../../../dist/core/catalog/entry-qa-policy.js'
import {isDeepStrictEqual} from 'node:util'
import {readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {checkDiagnostic,hash,read,validDraft,validHash,validTarget,mapPaperInputs} from './paper-batch-io.mjs'

export const candidatePath='observations/candidates.json'

// A surviving sibling does not make a cycle in another lineage trustworthy.
// Traverse each frozen pair separately, including the pre-freeze group. A
// replay can return byte-identical evidence, which is not a new predecessor.
function latestReports(rows) {
  const parents=new Map(rows.map(r=>[r.reportSha256,new Set()]))
  const counts=new Map([...parents.keys()].map(id=>[id,0]))
  for(const row of rows){
    const seen=parents.get(row.reportSha256)
    const prior=row.continuation?.delivery==='separate'?undefined:row.continuation?.priorReportSha256
    for(const id of [prior,row.priorReportSha256,row.loadFailureSha256]){
      if(id===undefined)continue
      assert(validHash(id),'invalid review predecessor')
      if(id===row.reportSha256 || !parents.has(id) || seen.has(id))continue
      seen.add(id)
      counts.set(id,counts.get(id)+1)
    }
  }
  const active=rows.filter(r=>counts.get(r.reportSha256)===0)
  const queue=[...new Set(active.map(r=>r.reportSha256))]
  for(const id of queue)for(const parent of parents.get(id)){
    counts.set(parent,counts.get(parent)-1)
    if(!counts.get(parent))queue.push(parent)
  }
  assert(queue.length===parents.size,'cyclic review history')
  return active
}

// A frozen pair can pass its initial run yet still need a separate review.
// Keep those receipts distinct from failed runs. The caller verifies each
// receipt and its parent before projecting the identifiers below.
const reviewActions={
  coverage:'review-coverage',fixed:'review-cases',inputs:'review-inputs',rules:'review-evidence',
}
function pendingSkillReviews(candidate,reviews,groups) {
  const holds=new Map()
  for(const r of reviews){
    const {entryId,reviewDigest,casesSha256,checksSha256,receiptSha256,kind,rechecks,missingResults,priorReportSha256}=r
    assert(r.previousId===candidate.entryId && r.parentDigest===candidate.reviewDigest && validHash(r.parentDigest) &&
      r.paperNumber===candidate.paperNumber && r.targetId===candidate.targetId &&
      typeof entryId==='string' && /^skill:user\/added\/[a-f0-9]{24}$/.test(entryId) &&
      typeof kind==='string' && Object.hasOwn(reviewActions,kind) &&
      [reviewDigest,casesSha256,checksSha256,receiptSha256].every(validHash) &&
      Number.isSafeInteger(rechecks) && rechecks>=0 && rechecks<=maxRechecks,'invalid pending Skill review')
    if(kind==='coverage'){
      assert(Array.isArray(missingResults) && missingResults.length && missingResults.every(n=>Number.isSafeInteger(n)&&n>0)
        && new Set(missingResults).size===missingResults.length,'invalid missing results')
    }else assert(missingResults===undefined,'unexpected missing results')
    if(priorReportSha256!==undefined)assert(validHash(priorReportSha256) &&
      groups.get(casesSha256)?.some(o=>o.reportSha256===priorReportSha256),'unbound prior Skill execution')
    const hold={entryId,reviewDigest,casesSha256,checksSha256,receiptSha256,kind,rechecks,
      ...(missingResults?{missingResults}:{}),...(priorReportSha256?{priorReportSha256}:{})}
    if(holds.has(receiptSha256))assert.deepEqual(holds.get(receiptSha256),hold,'ambiguous pending Skill review')
    holds.set(receiptSha256,hold)
    if(!groups.has(casesSha256))groups.set(casesSha256,[])
  }
  return [...holds.keys()].sort().map(id=>holds.get(id))
}

// Summarize validated evidence only. A new report can continue one earlier
// attempt, but its batch label cannot establish recency or supersede a sibling.
// These hints confer no permission to retry, change a pair or reset a budget.
export function skillRecheckPlan(candidate,history,reviews=[]) {
  assert(candidate.type==='skill' && validTarget(candidate.targetId),'expected a candidate Skill')
  const rows=history?.observations??[]
  if(history)assert(['entryId','version','reviewDigest','paperNumber','targetId']
    .every(k=>history[k]===candidate[k]) && Array.isArray(history.observations),'different Skill evidence')
  const groups=new Map()
  if(candidate.cases){
    assert(validHash(candidate.cases.sha256),'invalid baseline cases')
    groups.set(candidate.cases.sha256,[])
  }
  for(const row of rows){
    assert(validHash(row.reportSha256),'invalid reviewed failure')
    if(row.casesSha256!==undefined)assert(validHash(row.casesSha256),'invalid reviewed cases')
    if(!groups.has(row.casesSha256))groups.set(row.casesSha256,[])
    groups.get(row.casesSha256).push(row)
  }
  const pendingReviews=pendingSkillReviews(candidate,reviews,groups)
  const pairs=[...groups.keys()].filter(k=>k!==undefined).sort()
  const frozen={pairs,...(pendingReviews.length?{pendingReviews}:{})}
  for(const [key,group] of groups)groups.set(key,latestReports(group))
  // A different pair may use different inputs or cover different requirements.
  // Keep each branch's feedback even when a prerequisite blocks execution.
  if(pairs.length>1)frozen.byPair=pairs.map(casesSha256=>({
    casesSha256,...skillPairFeedback(groups.get(casesSha256),
      pendingReviews.filter(r=>r.casesSha256===casesSha256),
      candidate.cases?.sha256===casesSha256?candidate.nextAction:undefined)
  }))
  if(candidate.missingResourceRefs?.length)return {step:'configure-resource',...frozen}
  if(candidate.pendingDependencies?.length || candidate.recoveredDependencies?.length)
    return {step:candidate.pendingDependencies?.length?'verify-upstream':'recheck-caller',...frozen}
  if(pairs.length>1)return {step:'compare-cases',...frozen}
  return {step:pairs.length?'check-frozen':'prepare-cases',...frozen,
    ...skillPairFeedback(groups.get(pairs[0])??[],pendingReviews,candidate.nextAction)}
}

function skillPairFeedback(rows,pendingReviews,fallback) {
  // Retain all competing lines of evidence. A correction that didn't finish
  // preparing a new pair never supersedes the earlier frozen checks.
  const resumed=new Set(pendingReviews.map(r=>r.priorReportSha256).filter(Boolean))
  const active=rows.filter(row=>!resumed.has(row.reportSha256))
  const evidence=[...new Set(active.map(r=>r.reportSha256))].sort()
  const directions=new Set(active.map(r=>r.action))
  // A negative comparison can include a disagreement about the scope of a
  // stop. Revisit the source before attributing it to the implementation.
  for(const row of active){
    const sameDraft=row.lastCompleted?.earlierDraft?undefined:row.lastCompleted
    const last=row.completedReview??row.trace??(row.pendingRuleReview?undefined:sameDraft)
    if(last?.reviewSignals?.some(s=>['stop-disputed','unconfirmed-branch'].includes(s.kind)))
      directions.add('review-evidence')
  }
  for(const review of pendingReviews)directions.add(reviewActions[review.kind])
  // A historical fields-only review says nothing about the number of
  // independent results inside an input. Reuse a scoped check of the same
  // pair when present. Never infer a defect from a missing receipt alone.
  const scoped=rows.some(r=>r.trace?.mode==='fixed' &&
    ['scoped','incomplete'].includes(r.trace.coverage))
  if(!scoped && active.some(row=>row.trace?.mode==='fixed' &&
    ['fields-only','unreviewed'].includes(row.trace.coverage) &&
    ['review-calculation','review-cases','review-evidence'].includes(row.action)))
    directions.add('review-coverage')
  const actions=[...directions].sort()
  if(!actions.length && fallback)actions.push(fallback)
  return {actions,evidence,
    ...(active.some(r=>r.interrupted&&!r.completedReview)?{checkInterruption:true}:{})}
}

// Input is the set of digest-verified trial records. A different entry can
// explain a follow-up failure but cannot change the original installation.
// Group by the exact former identity. Batch labels need not be chronological.
export function pythonRevisionHistory(entries,attempts) {
  const history=new Map(),seen=new Map()
  for(const trial of attempts) {
    if(!trial.startupObservation || trial.selected)continue
    const parent=entries.get(trial.previousId)
    if(parent?.status!=='candidate')continue
    assert(parent.entryId===trial.previousId && trial.type==='cli' && parent.type==='cli' &&
      trial.status==='candidate' && parent.entryId!==trial.entryId &&
      parent.targetId===trial.targetId && parent.paperNumber===trial.paperNumber &&
      validTarget(trial.targetId) && validHash(trial.version) && validHash(trial.reportSha256))
    assert(trial.startupObservation.reportSha256===trial.reportSha256 && trial.startupObservation.status==='failed')
    if(trial.environmentGuard)verifyEnvironmentGuard(trial.startupObservation,trial.environmentGuard)
    if(trial.inputBinding)verifyInputBinding(trial.startupObservation,trial.inputBinding)
    const at=Date.parse(trial.finishedAt)
    assert(Number.isFinite(at) && new Date(at).toISOString()===trial.finishedAt,'invalid revision time')
    const existing=seen.get(trial.reportSha256)
    if(existing){
      assert.deepEqual(existing,trial,'inconsistent revision for the same report')
      continue
    }
    seen.set(trial.reportSha256,trial)
    if(!history.has(parent.entryId))history.set(parent.entryId,[])
    history.get(parent.entryId).push(trial)
  }
  for(const group of history.values())group.sort((a,b)=>{
    if(a.finishedAt!==b.finishedAt)return a.finishedAt>b.finishedAt?-1:1
    return a.reportSha256<b.reportSha256?-1:1
  })
  return history
}

// A shared declaration can be inspected once. It grants no access and is
// never a reason to carry installation results between different entries.
export function latestPythonRevisions(history) {
  const current=new Map(),byDeclaration=new Map()
  for(const [previousId,trials] of history){
    for(const trial of trials){
      if(trial.finishedAt!==trials[0].finishedAt)break
      const {inputBinding,reportSha256}=trial
      assert(previousId===trial.previousId&&!current.has(reportSha256),'conflicting revision history')
      const row={trial,sharedWith:[]}
      current.set(reportSha256,row)
      if(!inputBinding?.declaration)continue
      const {path,sha256,symbol,line}=inputBinding.declaration
      assert(validHash(sha256)&&typeof path==='string'&&path.endsWith('.py')&&
        !path.includes('\\')&&!path.split('/').some(p=>!p||p==='.'||p==='..')&&
        typeof symbol==='string'&&/^[A-Za-z_]\w{0,79}$/.test(symbol)&&Number.isSafeInteger(line)&&line>0,
        'invalid reviewed Python input declaration')
      const key=JSON.stringify([inputBinding.repositoryRevision,path,sha256,symbol,line])
      if(!byDeclaration.has(key))byDeclaration.set(key,[])
      byDeclaration.get(key).push(row)
    }
  }
  for(const group of byDeclaration.values()) {
    for(const row of group)row.sharedWith=group.filter(other=>other.trial.previousId!==row.trial.previousId)
      .map(other=>other.trial.reportSha256).sort()
  }
  return current
}

export function assertRevisionEnvironment({actualRechecks,chargedBeforeRepair,startupObservation:{lockSha256}}) {
  assert(Number.isSafeInteger(actualRechecks)&&actualRechecks>=0&&actualRechecks<=maxRechecks,'invalid revision recheck count')
  if(chargedBeforeRepair!==undefined)assert(Number.isSafeInteger(chargedBeforeRepair)&&
    chargedBeforeRepair>=0&&chargedBeforeRepair<=actualRechecks,'invalid previous recheck count')
  if(lockSha256!==undefined)assert(validHash(lockSha256),'invalid revision wheel lock')
}

// The latest revision may have solved a missing import and reached a different
// startup error. Keep its action, lock and cumulative count on that revision.
// A tie remains two reports. Neither timestamp nor task name permits a retry.
export function pythonRevisionPlans(entries,latest) {
  const plans=[]
  for(const [reportSha256,{trial}] of latest){
    const {previousId,parentDigest,entryId,version,reviewDigest,actualRechecks,
      startupObservation:attempt,environmentGuard}=trial
    const parent=entries.get(previousId)
    assert(parent?.status==='candidate'&&parent.type==='cli'&&parent.entryId===previousId&&
      parent.reviewDigest===parentDigest&&validHash(parentDigest)&&parent.paperNumber===trial.paperNumber&&
      parent.targetId===trial.targetId&&trial.status==='candidate'&&!trial.selected&&trial.type==='cli'&&
      typeof entryId==='string'&&/^cli:user\/added\/[a-f0-9]{24}$/.test(entryId)&&entryId!==previousId&&
      validHash(version)&&validHash(reviewDigest)&&validHash(reportSha256)&&reportSha256===trial.reportSha256&&
      reportSha256===attempt.reportSha256&&attempt.status==='failed','unbound Python revision')
    assertRevisionEnvironment(trial)
    if(environmentGuard)verifyEnvironmentGuard(attempt,environmentGuard)
    const refs=environmentGuard?.bindings.map(b=>b.configRef)??attempt.startupConfigRefs
    const anyOf=environmentGuard?.anyOf??attempt.startupAnyOf??false
    if(refs!==undefined||anyOf)assert(Array.isArray(refs)&&refs.length>0&&refs.length<=8&&
      refs.every(ref=>typeof ref==='string'&&startupServiceRef(ref))&&new Set(refs).size===refs.length&&
      typeof anyOf==='boolean'&&(!anyOf||refs.length===2),'invalid Python startup references')
    const [reasonCode,nextAction]=classify({type:'cli',attempt,environmentGuard},{})
    plans.push({previousId,parentDigest,entryId,version,reviewDigest,reportSha256,
      actualRechecks,...(attempt.lockSha256?{lockSha256:attempt.lockSha256}:{}),reasonCode,nextAction,
      ...(refs?{startupConfigRefs:refs,startupAnyOf:anyOf}:{})})
  }
  return plans.sort((a,b)=>a.reportSha256<b.reportSha256?-1:1)
}

// Installation failures belong to the exact revision and check that ran.
// Keep each observed branch. Ordering, elapsed time and a later failure
// stage confer neither approval nor a new allowance of repair rounds.
export function pluginRevisionPlans(entries,observations,attempts) {
  const proofs=new Map(observations.map(o=>[o.entryId,o]))
  assert.equal(proofs.size,observations.length,'duplicate candidate observation')
  const byTrial=new Map(),byReport=new Map(),plans=[]
  const key=(id,r)=>JSON.stringify([id,r.batch,r.slot])
  for(const r of attempts){
    if(r.type!=='dsh-plugin'||r.selected||!r.pluginProgress||!r.previousId)continue
    const root=entries.get(r.previousId)
    if(root?.status!=='candidate')continue
    const proof=proofs.get(root.entryId)
    assert(root.entryId===r.previousId&&root.type===r.type&&r.status==='candidate'&&r.selected===false&&
      (r.entryId!==r.previousId||r.version===root.version)&&
      (r.parentDigest===r.reviewDigest||r.pluginRevision)&&
      r.previousStatus==='candidate'&&r.targetId===root.targetId&&r.paperNumber===root.paperNumber&&
      validHash(root.sourceSha256)&&root.sourceSha256===r.sourceSha256&&
      proof?.targetId===r.targetId&&proof.paperNumber===r.paperNumber&&proof.type===r.type&&
      proof.version===root.version&&proof.reviewDigest===root.reviewDigest&&
      proof.basisReportSha256===(root.recheck??root.initial).reportSha256&&
      [root.reviewDigest,root.version,proof.basisReportSha256,proof.pluginRepair?.checksSha256,r.reportSha256,r.version,r.reviewDigest,
        r.parentDigest,r.checksSha256].every(validHash)&&
      typeof r.entryId==='string'&&/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(r.entryId)&&
      typeof r.batch==='string'&&r.batch.length>0&&typeof r.slot==='string'&&r.slot.length>0&&
      Number.isSafeInteger(r.actualRechecks)&&r.actualRechecks>=0&&r.actualRechecks<=maxRechecks,'unbound mechanism observation')
    const id=key(r.previousId,r)
    assert(!byTrial.has(id)&&!byReport.has(r.reportSha256),'duplicate mechanism observation')
    byTrial.set(id,r)
    byReport.set(r.reportSha256,r)
  }
  const linked=new Set(),visiting=new Set()
  function link(r){
    if(linked.has(r))return
    assert(!visiting.has(r),'cyclic mechanism revision')
    visiting.add(r)
    const {previousId,entryId,version,reviewDigest,parentDigest,reportSha256,checksSha256,
      actualRechecks,pluginProgress,invocationReview,pluginRevision}=r
    const ref=pluginRevision?.parentTrial??invocationReview?.parentTrial??r.resumedFrom??
      (invocationReview?.original?undefined:invocationReview??pluginRevision)
    const prior=ref&&byTrial.get(key(previousId,ref))
    if(ref) {
      assert(prior,'missing mechanism revision parent')
      link(prior)
    }
    const root=proofs.get(previousId)
    const parentReportSha256=prior?.reportSha256??root.basisReportSha256
    const original=prior?.checksSha256??root.pluginRepair.checksSha256
    assert(parentDigest===(prior?.reviewDigest??root.reviewDigest)&&reportSha256!==parentReportSha256&&
      (invocationReview?invocationReview.previousSha256===original:checksSha256===original),
      'mechanism revision lost its parent or independent check')
    const stage=pluginProgress==='syntax'||pluginProgress==='self-test'?'plugin-verification':pluginProgress
    const nextAction=pluginFailureAction(stage)
    assert(nextAction&&pluginProgress!=='plugin-verification','unknown mechanism failure stage')
    plans.push({previousId,parentReportSha256,entryId,version,reviewDigest,reportSha256,
      checksSha256,actualRechecks,pluginProgress,nextAction})
    visiting.delete(r)
    linked.add(r)
  }
  for(const r of byReport.values())link(r)
  return plans.sort((a,b)=>a.reportSha256<b.reportSha256?-1:1)
}

function pluginFailureAction(stage) {
  if(stage==='plugin-verification')return 'review-plugin'
  if(stage==='independent-behavior')return 'review-behavior'
  if(stage==='independent-integration')return 'review-integration'
}

// A repair round names the failure it started from. Only the latest
// digest-checked installation report tells us which check failed last.
export function installationFailureAction(row,observed) {
  // Source review can take precedence over retry without erasing the reason
  // that is only available in the verified installation report.
  const restricted=row.type==='cli' && row.sourceRestriction && row.nextAction==='review-source'
  if (!observed || row.reasonCode!=='unverified' || (!restricted && row.nextAction!=='review-report') ||
      !['cli','dsh-plugin'].includes(row.type)) return row
  assert(validHash(row.basisReportSha256) && row.basisReportSha256===observed.reportSha256 &&
    row.entryId===observed.entryId && row.version===observed.version,'installation observation changed')
  if (row.type==='cli') {
    // Only interpret known installer summaries. Never export stderr, a source
    // path, or an unverified package name. A separate attempt keeps its own result.
    const {source,reason}=observed
    if (row.attempt?.reportSha256!==observed.reportSha256 || typeof reason!=='string' || typeof source!=='string') return row
    // The source digest identifies the adapter. Its entry version also
    // includes the reviewed metadata and is checked separately above.
    const prefix='user-cli:'+row.entryId.split('/').at(-1)+'@'
    if (source.startsWith(prefix) && validHash(source.slice(prefix.length)) &&
        reason.startsWith('Python adapter startup failed ('))
      return {...row,reasonCode:'python-startup',nextAction:restricted?'review-source':'review-startup'}
    if (!source.startsWith('github:') || !/#[a-f0-9]{40}$/.test(source)) return row
    const issue=pythonPackagingProblem(reason)
    if(issue)return {...row,reasonCode:'python-packaging',nextAction:restricted?'review-source':issue.action}
    return row
  }
  const stage=observed.repairStage
  const nextAction=pluginFailureAction(stage)
  return nextAction?{...row,reasonCode:stage,nextAction}:row
}

function dependencies(view,id) {
  const required=new Set(view.routingPlan?.items.find(t=>t.id===id)?.requires ?? [])
  return view.components.filter(c=>required.has(c.id)).map(c=>{
    const outcome=view.outcomes?.find(o=>o.id===c.id && o.entryId===c.entryId)
    return {entryId:c.entryId,status:c.status,...(outcome?.version?{artifactVersion:outcome.version}:{})}
  })
}

// A caller can have no failure report at all if an upstream stopped first.
// Revisit that caller only when the approved artifact is the same one.
// Never transfer the provider's trust, run result or installation to it.
function dependencyState(item,required,current) {
  const pending=new Set(),recovered=new Set()
  for (const dep of required) {
    const now=current.get(dep.entryId)
    if((now?.status??dep.status)!=='formal' ||
        now && dep.artifactVersion && dep.artifactVersion!==now.artifactVersion) {
      pending.add(dep.entryId)
      continue
    }
    if(dep.status==='candidate' && now && now.paperNumber===item.paperNumber &&
       now.sourceSha256===item.sourceSha256 && validHash(item.sourceSha256) &&
       dep.artifactVersion && dep.artifactVersion===now.artifactVersion &&
       validHash(now.installation?.reportSha256) && validHash(now.installation?.receiptSha256))
      recovered.add(dep.entryId)
  }
  const complete=required.every(dep=>dep.status==='formal' || recovered.has(dep.entryId))
  return {pending:[...pending].sort(),recovered:complete?[...recovered].sort():[]}
}

// Only local enums may enter a candidate or a diagnostics export. Keep the
// two independent readings separate, without copying raw replies or inputs.
export function caseAuditDetails({status,issues,inputIssues}) {
  if (status!==undefined) assert(['consistent','unresolved','disputed'].includes(status),'invalid case audit')
  if (issues!==undefined) assert(status==='unresolved' && Array.isArray(issues) && issues.length>0 &&
    issues.length<=Object.keys(auditIssues).length && issues.every(i=>typeof i==='string' && Object.hasOwn(auditIssues,i)) &&
    new Set(issues).size===issues.length,'invalid case audit issues')
  if(inputIssues!==undefined) assert(issues?.includes('inputIssue') && Array.isArray(inputIssues) &&
    inputIssues.length>0 && inputIssues.length<=2 && inputIssues.every(fields=>
      fields && typeof fields==='object' && !Array.isArray(fields) &&
      Object.keys(fields).length>0 && Object.keys(fields).length<=maxCaseFields && Object.entries(fields).every(([key,code])=>
        /^[a-z][a-z0-9_]{0,47}$/.test(key) && probeIssueCodes.includes(code))),'invalid input issue details')
  return {...(status?{audit:status}:{}),...(issues?{issues}:{}),...(inputIssues?{inputIssues}:{})}
}

// Before cases freeze there is no case audit. Only the CLI's leading
// diagnostic is useful for triage. Never export an author's explanation,
// a field name or an answer, or use this hint to authorize a revision.
export function preparationAction(message,target) {
  if (typeof message!=='string') return
  if (message.startsWith('公开字段未覆盖全部必需结果。请核对要求编号 ')) return 'review-coverage'
  if (message.startsWith('无法从原文核实任务预期。')) return 'review-evidence'
  const revision='输入重审未通过，保留原稿。'
  if (message.startsWith(revision)) {
    // A second preflight may have identified a missing rule or binding.
    // Accept only the selected target's own leading CLI diagnosis.
    if (validTarget(target)) {
      const prefix=revision+target
      if (message.startsWith(prefix+' 当前材料缺少必需的执行规则。')) return 'review-evidence'
      if (message.startsWith(prefix+' 缺少必需的外部执行入口。')) return 'review-entrypoint'
    }
    return 'review-inputs'
  }
  if (['测试输入无法区分核心结果。','两个输入都缺少可核对的结果 ',
       '两行 expected 完全相同，'].some(prefix=>message.startsWith(prefix))) return 'review-inputs'
  const prefix='用例独立复算未达成一致。'
  if (!message.startsWith(prefix)) return
  // Several issues can co-occur. The source rule must exist before the
  // inputs can be fixed, and only then can two calculations be compared.
  const issues=new Set()
  const tags=Object.entries(auditIssues)
  let rest=message.slice(prefix.length)
  while (issues.size<tags.length) {
    const match=tags.find(([,text])=>rest.startsWith(text))
    if (!match || issues.has(match[0])) break
    issues.add(match[0])
    rest=rest.slice(match[1].length)
  }
  if (!rest.startsWith('核对字段 ')) return
  if (issues.has('unavailable')) return 'review-evidence'
  if (issues.has('inputIssue')) return 'review-inputs'
  if (issues.has('disagreement') || issues.has('precision')) return 'review-calculation'
}

// Public observations keep a pointer to the reviewed child, never text
// supplied by the paper, a proposed credential or an inferred tool name.
function preparationGap(test,component) {
  if(test?.precheckGap===undefined)return
  const {kind,sourceRef,start,end,quoteSha256,gapDraftId}=test.precheckGap
  assert(component.type==='skill' && test.mode==='task' && test.target===component.id &&
    test.entryId===component.entryId && !test.sha256 && !test.casesSha256 && test.taskPassed===undefined &&
    validDraft(gapDraftId) && (kind==='missingRule' || kind==='missingExecution') &&
    typeof sourceRef==='string' && /^(paper|repo):[1-9]\d{0,7}$/.test(sourceRef) &&
    Number.isSafeInteger(start) && start>=0 && Number.isSafeInteger(end) && end-start>=6 &&
    end-start<=1200 && validHash(quoteSha256),'invalid recorded precheck gap')
  const gap={kind,sourceRef,start,end,quoteSha256,gapDraftId}
  assert.deepEqual(test.precheckGap,gap,'unexpected precheck data')
  return gap
}

// Only a repair carried in the validation output for this exact target
// can explain the stop. Do not infer unused rounds from filenames, the
// most recent attempt, or a different draft of the same paper.
export async function pluginRepairObservation(row,facts,installation) {
  const {repairProof,qaProof}=facts
  if(!repairProof || !qaProof?.inventory || row.recheck || installation?.status!=='failed' || installation.preconditionOnly)return
  const {target,report,subject,checksSha256}=repairProof
  if(report.checksCorrections!==0 || checksSha256!==report.checksSha256)return
  assert(/^dsh-plugin:user\/added\/[0-9a-f]{24}$/.test(subject) && validHash(checksSha256) &&
    report.initialEntryId===subject && target.id===row.targetId && report.entryId===row.entryId &&
    installation.entryId===row.entryId && installation.entryVersion===row.version &&
    target.entryId===row.entryId && target.entryVersion===row.version,'mismatched Plugin repair subject')
  const policy=installation.independentPolicy
  if(!policy)return
  assert(policy.sha256===checksSha256 && (policy.subjectEntryId??row.entryId)===subject,'Plugin check identity changed')
  const {inventory}=qaProof
  const dir=join(inventory,'repairs',subject.split('/').at(-1))
  const name=basename(report.reportPath)
  assert(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/.test(name),'invalid Plugin report filename')
  const bytes=await readIntakeFile(join(dir,name),false,16*1024*1024)
  const reportSha256=hash(bytes)
  assert.deepEqual(parseUnambiguousJson(bytes.toString('utf8')),report,'stored Plugin repair differs from validation')
  const verification=target.verification
  assert(verification && (verification.repairReportSha256===undefined || verification.repairReportSha256===reportSha256),
    'Plugin repair digest changed')
  const entries=parseUserInventory(await read(join(inventory,'index.json'))).entries
  assert(entries.find(e=>e.id===subject)?.version===report.initialEntryVersion &&
    entries.find(e=>e.id===row.entryId)?.installationCheck?.reportSha256===qaProof.node.reportSha256,
    'Plugin repair does not match the installed version')
  // For a historical build the byte-identical report embedded in validation
  // identifies the file for this read-only projection. No draft is rewritten.
  const {status,carry}=await previousRepair(dir,report,{...target,verification:{...verification,repairReportSha256:reportSha256}})
  assert.equal(carry.reportSha256,reportSha256)
  const reasons=new Map([['exhausted','round-limit'],['no-progress','no-progress'],['checks-disputed','checks-disputed'],
    ['blocked','review-required'],['interrupted','interrupted'],['error','error']])
  const reason=reasons.get(status)
  assert(reason,'unexpected Plugin repair outcome')
  return {reportSha256,checksSha256,reason,actualRechecks:carry.used,maxRounds:carry.limit,
    proposalAttempts:report.proposalAttempts,pendingProposals:carry.proposals}
}

// An older reviewed project can predate the present installation guard.
// Only inspect its own pinned files. Never put the matching text in a report.
function reviewedPythonSources(project,probe) {
  const sources={...probe.pythonProjects.sources}
  if(Object.hasOwn(probe.samples ?? {},project.entry))sources[project.entry]=probe.samples[project.entry]
  const held=new Set()
  for(const file of project.files){
    const text=Object.hasOwn(sources,file.path) ? sources[file.path] : undefined
    assert(typeof text==='string' && validHash(file.sha256) && hash(text)===file.sha256,
      'reviewed Python source does not match the frozen project')
    try{assertShareableSource(text)}
    catch(error){
      if(!(error instanceof RepositoryCredentialError))throw error
      held.add(file.sha256)
    }
  }
  if(held.size)return {sourceRestriction:{reason:'possible-embedded-credential',
    repositoryRevision:probe.revision,sourceSha256:[...held].sort()}}
  return {
    async inspectSource(location,readSource) {
      const hint=await readSource(project,sources,location)
      if(hint)return {repositoryRevision:probe.revision,...hint}
    },
  }
}

export function candidateFacts(view,component,node,test) {
  const {id,entryId}=component
  const declarations=readRequiredResources(node?.requiredResources ?? component.requiredResources)
  if(node?.requiredResources && component.requiredResources)
    assert.deepEqual(declarations,readRequiredResources(component.requiredResources),'resource declarations changed after review')
  const required=dependencies(view,id)
  const bindings=view.jointCheck?.bindings?.filter(b=>b.owner===entryId && b.required && b.hostVisible===false) ?? []
  const tools=bindings.map(b=>b.tool)
  for (const {entryId} of bindings) required.push({entryId,status:'candidate'})
  const check=view.draft.localInventory?.installationChecks?.find(r=>r.entryId===entryId)
  const project=node?.pythonProject
  const files=project?.missing
  const paper=view.draft.paper
  const probes=project ? [...paper?.materials?.flatMap(m=>!m.referenceOnly && m.repoProbe ? [m.repoProbe] : []) ?? [],
    ...paper?.linkedProbes ?? []] : []
  const matching=probes.filter(p=>Object.values(p.pythonProjects?.projects ?? {}).some(v=>isDeepStrictEqual(v,project)))
  const revisions=new Set(matching.map(p=>p.revision))
  const cases=test?.casesSha256
  if (cases!==undefined) assert(validHash(cases),'invalid fixed-case digest')
  const differences=test?.differences ?? []
  const mismatches=differences.map((path,i)=>({path,kind:test.mismatchKinds?.[i]}))
    .filter(m=>/^results(?:\.length|\[\d+\](?:\.[a-z][a-z0-9_]{0,47})?)?$/.test(m.path) && m.kind)
  const pythonIssue=test?.mode==='python' && !test.sha256 ? 'unprepared' :
    node?.pythonCheck?.passed===false ?
      (node.pythonCheck.cases.some(c=>!c.passed && c.actualSha256) ? 'mismatch' : 'execution') : undefined
  const gap=preparationGap(test,component)
  const resultGap=test?.resultGap!==undefined ? verifyRequirementFailure(view.draft,test) : undefined
  if(resultGap)assert(component.type==='skill' && test.target===id && test.entryId===entryId,
    'result gap target changed')
  const executionFailure=['skill-load','skill-scope'].includes(test?.interruption?.kind)?test.interruption.kind:undefined
  const repair=test?.mode==='plugin' && test.sha256 && view.repairs?.find(r=>r.entryId===entryId && !r.ready)
  const admission=repair && view.admissions?.find(a=>a.id===id && a.entryId===entryId && !a.available)
  if(executionFailure)assert(test.mode==='task' && validHash(cases) && !test.sha256 &&
    test.taskPassed===undefined && test.interruption.retryable===false && typeof test.interruption.started==='boolean',
    'unbound Skill execution failure')
  return {required,tools,files,check,revisions,project,pythonIssue,...resourceFields(declarations),
    ...(admission && test.entryId && test.target===id && repair.initialEntryId===test.entryId?
      {repairProof:{target:admission,report:repair,subject:test.entryId,checksSha256:test.sha256}}:{}),
    ...(matching.length===1 && /^[a-f0-9]{40}$/.test(matching[0].revision)
      ? reviewedPythonSources(project,matching[0]) : {}),
    ...(executionFailure?{executionFailure}:{}),
    ...(test?.mode==='plugin' && test.error && !test.sha256 ? {missingPluginCheck:true} : {}),
    ...(test?.mode==='task' && !test.taskPassed ? {
      ...(resultGap?{resultGap,preparationAction:resultGap.kind==='evidence'?'review-evidence':'review-coverage'}:
        gap?{precheckGap:gap,preparationAction:gap.kind==='missingRule'?'review-evidence':'review-entrypoint'}:
        !cases && test.taskPassed===undefined ? {preparationAction:preparationAction(checkDiagnostic(test.error),id)} : {}),
      cases:validHash(cases) ? {sha256:cases,mismatches,
        ...(test.caseAudit?.status?{audit:test.caseAudit.status}:{}),
        ...(test.caseAudit?.issues?{issues:test.caseAudit.issues}:{}),
        ...(test.caseAudit?.inputIssues!==undefined?{inputIssues:test.caseAudit.inputIssues}:{})} : undefined,
      caseIssue:gap?'unverified':resultGap?'oracle-unclear':validHash(cases)?'assertion-mismatch':
        /两行 expected 完全相同/.test(test.error ?? '')?'same-assertions':'oracle-unclear',
    }:{})}
}

// Export only installer-defined error classes. Keep the raw message and
// local paths out of both the first observation and subsequent rechecks.
export {pythonStartupError,pythonStartupLocation,pythonStartupCondition}

// The native launcher has no reviewed adapter project. Keep its observations
// tied to the pinned Git source. A frame alone cannot identify a source file.
export function nativeStartup(report) {
  if(report?.status!=='failed' || typeof report.source!=='string')return
  const source=/^github:([A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*)(?:\?[^#\s]+)?#([a-f0-9]{40})$/.exec(report.source)
  const issue=source && sourcePythonStartup(report.reason)
  if(issue)return {...issue,repository:source[1],revision:source[2]}
}

// The exact entry version and report digest select a diagnosis. This same
// projection is used for both registered candidates and separate revisions.
function initialPythonFailure(item,facts) {
  const {version}=item
  const latest=item.recheck ?? item.initial
  const source=item.recheck ? undefined : facts.check
  const observation=source?.check
  return observation?.status==='failed' && observation.entryVersion===version &&
    (!item.entryId || [source.entryId,observation.entryId].every(id=>id===undefined || id===item.entryId)) &&
    validHash(latest.reportSha256) && observation.reportSha256===latest.reportSha256 ? source : undefined
}

// Only the final, unsuccessful search for this installation can explain
// why the installer stopped. A different version, a supplemental check,
// and an earlier round all have their own evidence. Never copy prompts,
// paths or free text. History may also mention modules fixed on a retry.
function lockSearch(item,facts,attempt) {
  if(attempt.status || !attempt.missingImports?.length)return
  const check=initialPythonFailure(item,facts)
  const last=check?.repairHistory?.at(-1)
  if(!last || check.entryId!==item.entryId || check.check.reportSha256!==attempt.reportSha256 ||
    !isDeepStrictEqual(attempt.missingImports,check.missingPythonModules) ||
    last.issue?.kind!=='missing-module' || last.issue.module!==attempt.missingImports[0] ||
    last.to!==undefined || last.from!==attempt.lockSha256)return
  const {by,choices,importCoverage,splitImports}=last
  if(!['local','declined','rejected','unavailable'].includes(by))return
  assert(Number.isSafeInteger(choices) && choices>=0 && choices<=16 && (by==='local')===(choices===0),
    'invalid Python repair choices')
  const search={by,choices}
  if(by==='local') {
    const counts={}
    for(const key of ['files','platform','modules','versions','metadata']) {
      const n=last.excluded?.[key]
      assert(Number.isSafeInteger(n) && n>=0,'invalid Python exclusion count')
      counts[key]=n
    }
    assert(Object.values(counts).reduce((a,b)=>a+b,0)<=256,'invalid Python lock count')
    search.excluded=counts
  }
  if(importCoverage){
    const {total,perChoice}=importCoverage
    assert(choices && Number.isSafeInteger(total) && Number.isSafeInteger(perChoice) && total>1 &&
      perChoice>=0 && perChoice<=total,'invalid Python coverage')
    search.importCoverage={total,perChoice}
  }
  if(splitImports===true)search.splitImports=true
  if(last.uncoveredModules?.length) {
    assert(!splitImports && Array.isArray(last.uncoveredModules) && last.uncoveredModules.length<=32,
      'invalid Python coverage gap')
    const uncovered=attempt.missingImports.filter(m=>last.uncoveredModules.includes(m))
    if(uncovered.length)search.uncoveredModules=uncovered
  }
  if(last.versionConflicts?.length && facts.project?.dependencies && facts.revisions?.size===1) {
    assert(search.excluded?.versions && Array.isArray(last.versionConflicts) && last.versionConflicts.length<=8,
      'invalid Python version conflicts')
    const deps=facts.project.dependencies
    const conflicts=last.versionConflicts.map(({declared,available})=>{
      const dep=deps.find(d=>d.declaration && d.declaration.requirement===declared)
      assert(dep && pythonImportRequirements(deps,[dep.module])[0].requirement===declared &&
        Array.isArray(available) && available.length && available.length<=6 && new Set(available).size===available.length &&
        available.every(v=>typeof v==='string' && /^[0-9][a-zA-Z0-9.+!_]{0,99}$/.test(v)),
        'unverified Python version conflict')
      return {module:dep.module,available}
    })
    search.versionConflicts=conflicts
  }
  return search
}

// Historical reports remain byte-identical. A new source observation is
// tied to that report's failing location, not inserted into its fields.
function verifyEnvironmentGuard(attempt,guard){
  assert(guard.error===attempt.startupError && ['ValueError','RuntimeError'].includes(guard.error) &&
    guard.location===attempt.location && typeof guard.location==='string' &&
    validHash(guard.sourceSha256) && /^[a-f0-9]{40}$/.test(guard.repositoryRevision) &&
    Array.isArray(guard.bindings) && guard.bindings.length>=1 && guard.bindings.length<=8 &&
    typeof guard.anyOf==='boolean' && (!guard.anyOf || guard.bindings.length===2) &&
    guard.bindings.every(({configRef,line},i,rows)=>typeof configRef==='string' && startupServiceRef(configRef) &&
      (!i || rows[i-1].configRef<configRef) && Number.isSafeInteger(line) && line>0 && line<Number(guard.location.split('#L')[1])),
    'startup environment guard does not match the reported failure')
  if(guard.related!==undefined){
    assert(Array.isArray(guard.related) && guard.related.length>=1 && guard.related.length<=4)
    const seen=new Set([guard.location])
    for(const site of guard.related){
      assert(site && !Object.hasOwn(site,'related') && !Object.hasOwn(site,'repositoryRevision') &&
        !seen.has(site.location),'invalid related configuration check')
      verifyEnvironmentGuard({location:site.location,startupError:site.error},{...site,repositoryRevision:guard.repositoryRevision})
      seen.add(site.location)
    }
  }
}

export async function environmentGuardObservation(facts,attempt){
  if(!attempt?.location || !validHash(attempt.reportSha256) ||
      !['ValueError','RuntimeError'].includes(attempt.startupError))return
  const guard=await facts.inspectSource?.(attempt.location,(project,sources,location)=>
    startupGuardContext(project,sources,location,attempt.startupError))
  if(guard)verifyEnvironmentGuard(attempt,guard)
  return guard
}

export function verifyInputBinding(attempt,binding){
  const {location,reader,argumentLines,sourceSha256,repositoryRevision,declaration}=binding
  const scripts=reader==='relative-python'
  assert(location&&location===attempt.location && attempt.startupError==='FileNotFoundError' &&
    (attempt.startupCondition==='input-file'||scripts&&attempt.startupCondition===undefined) &&
    validHash(sourceSha256)&&/^[a-f0-9]{40}$/.test(repositoryRevision),'input binding does not match the revised failure')
  if(scripts)assert(!declaration&&Array.isArray(argumentLines)&&argumentLines.length>0&&argumentLines.length<=32&&
    location.endsWith('#L'+argumentLines[0])&&argumentLines.every((line,i)=>Number.isSafeInteger(line)&&
      line>0&&line<=999999999&&(!i||line>argumentLines[i-1])),'invalid script argument locations')
  else assert(argumentLines===undefined && ['open','pandas.read_csv','pandas.read_json','pandas.read_excel','pandas.read_parquet'].includes(reader),
    'invalid input binding')
}

export async function inputFileObservation(facts,attempt){
  if(!attempt?.location || attempt.startupError!=='FileNotFoundError' ||
    attempt.startupCondition!==undefined && attempt.startupCondition!=='input-file')return
  const {inputBindingEvidence}=await import('../../../dist/commands/create/paper2plugin/python-entries.js')
  const binding=await facts.inspectSource?.(attempt.location,inputBindingEvidence)
  if(!binding||!attempt.startupCondition&&binding.reader!=='relative-python')return
  verifyInputBinding(attempt,binding)
  return binding
}

export function pythonAttempt(item,facts) {
  const latest=item.recheck ?? item.initial
  const check=initialPythonFailure(item,facts)
  // A stale local record cannot supply the previous attempt's lock,
  // imported symbol, configuration file or retry count either.
  const reason=check?.check.reason
  const native=nativeStartup(check?.check)
  const location=pythonStartupLocation(reason)
  const resource=facts.resourceObservation
  if(resource)assert(check && resource.reportSha256===latest.reportSha256 &&
    validHash(resource.lockSha256) && Number.isSafeInteger(resource.rechecks) &&
    resource.rechecks>=0 && resource.rechecks<=10,'resource observation does not match this installation')
  return {
    reportSha256:latest.reportSha256,lockSha256:resource?.lockSha256 ?? item.recheck?.lockSha256 ?? check?.attemptedWheelLockSha256,
    missingImports:latest.missingPythonModules,missingDistribution:latest.missingPythonDistribution,
    startupCondition:latest.pythonStartupCondition ?? native?.condition ?? pythonStartupCondition(reason),
    startupError:latest.startupError ?? native?.error ?? pythonStartupError(reason),startupConfigRefs:latest.pythonStartupConfigRefs,startupAnyOf:latest.pythonStartupAnyOf,failedImport:check?.failedImport,
    ...(location && facts.project?.files?.some(f=>f.path===location.split('#')[0])?{location}:{}),
    sourceReview:check?.pythonSourceReview,startupFile:check?.pythonStartupFile,
    rechecks:resource?.rechecks ?? check?.actualRechecks,
  }
}

export function assertPythonAttempt({entryId,version,attempt},report) {
  assert(attempt && ['failed','configure'].includes(attempt.status) && validHash(attempt.reportSha256),
    'missing candidate installation report')
  assert(report.kind==='dsh-med-user-entry-install-check' && report.entryId===entryId &&
    report.entryVersion===version && report.status===attempt.status &&
    report.preconditionOnly===(attempt.status==='configure') &&
    report.attemptedWheelLockSha256===attempt.lockSha256,'supplementary report identity changed')
  const native=nativeStartup(report)
  if (attempt.startupCondition) assert.equal(attempt.startupCondition,native?.condition ?? pythonStartupCondition(report.reason),'supplementary startup condition changed')
  if (attempt.location) assert.equal(attempt.location,pythonStartupLocation(report.reason),'supplementary startup location changed')
  if (attempt.startupError) assert.equal(attempt.startupError,native?.error ?? pythonStartupError(report.reason),'supplementary startup error changed')
  for (const [key,source] of Object.entries({failedImport:'failedImport',missingImports:'missingPythonModules',
    startupConfigRefs:'pythonStartupConfigRefs',startupAnyOf:'pythonStartupAnyOf',sourceReview:'pythonSourceReview',startupFile:'pythonStartupFile',
    missingDistribution:'missingPythonDistribution'})) {
    assert.deepEqual(attempt[key],report[source],'supplementary observation changed')
  }
}

function classify(row,facts) {
  const {missingResourceRefs,missingTools,missingFiles,pendingDependencies,rescan}=row
  const failed=rescan?.failedCheck?.attempt
  const attempt=failed ?? row.attempt
  if (missingResourceRefs) return ['runtime-resource','configure-resource']
  if (rescan?.proposedScript) return [missingFiles?'source-files':'python-modules','review-entrypoint']
  if (failed && rescan.remainingMissing) return ['source-files','review-source']
  if (!failed && missingFiles) return ['source-files',rescan?.remainingMissing===0?'review-rescan':'review-source']
  if ((!failed && row.environmentGuard) || attempt?.startupConfigRefs || attempt?.startupFile || attempt?.startupCondition==='settings-field' || attempt?.startupCondition==='model-assets') return ['startup-config','review-configuration']
  if (attempt?.sourceReview) return [attempt.failedImport?'python-api':'source-files','review-source']
  if (attempt?.failedImport) return ['python-api','review-import']
  if (attempt?.startupError==='ModuleResolutionError' || missingSourceRoot(facts.project,attempt?.missingImports ?? []))
    return ['source-root','review-source']
  if (attempt?.missingDistribution || attempt?.missingImports)
    return ['python-modules',!failed && rescan?.resolvedImports?.length?'review-rescan':'review-lock']
  if (attempt?.location || attempt?.startupError) return ['python-startup','review-startup']
  if (missingTools) return ['tool-visibility','verify-profile']
  // Classify installation and configuration errors first. Without the
  // component's own case evidence, retrying an upstream alone cannot help.
  if (facts.pythonIssue==='unprepared') return ['unverified','review-cases']
  if (facts.pythonIssue==='mismatch') return ['assertion-mismatch','review-checks']
  if (facts.pythonIssue==='execution') return ['unverified','review-checks']
  if (facts.missingPluginCheck && row.type==='dsh-plugin' && !row.basisReportSha256)
    return ['check-preparation','prepare-checks']
  // Missing cases can mean preparation failed. Keep the pending edges, but
  // only queue the caller if its own checks have no unresolved issue.
  if (pendingDependencies && (!facts.caseIssue || row.cases?.replay?.confirmation)) return ['dependency','verify-upstream']
  if (facts.caseIssue) {
    if(facts.executionFailure && row.type==='skill' && row.cases && !row.cases.replay && !row.basisReportSha256)
      return ['unverified',facts.executionFailure==='skill-scope'?'review-entrypoint':'review-load']
    if (row.type==='skill' && !row.cases && !row.basisReportSha256 && facts.preparationAction)
      return [facts.caseIssue,facts.preparationAction]
    const replay=row.cases?.replay
    if (row.cases?.audit==='unresolved' && row.cases.issues?.includes('coverage')) return [facts.caseIssue,'review-coverage']
    const action=row.cases?.audit!=='consistent' ? 'review-cases'
      : replay?.confirmation===true ? 'review-checks' : 'review-skill'
    return [facts.caseIssue,action]
  }
  return ['unverified','review-report']
}

// Carry forward only matching observations. An operator-supplied supplemental
// file must match this cohort. Old output may also contain since-promoted IDs.
export async function candidateObservations(ledger,contexts,file,previous=false,sourceCache,jobs) {
  const current=new Map(ledger.entries.map(row=>[row.entryId,row]))
  const supplements=new Map(),previews=new Map()
  const bytes=file && await readIntakeFile(file,previous,16*1024*1024)
  if (bytes) {
    const source=parseUnambiguousJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
    assert(source.schemaVersion===1 && source.scope==='local-verification' && Array.isArray(source.entries),'invalid paper observations')
    const seen=new Set()
    for (const row of source.entries) {
      const {entryId,version,reviewDigest,attempt,rescan,cases}=row
      assert(!seen.has(entryId),'duplicate candidate observation')
      seen.add(entryId)
      const selected=current.get(entryId)
      if (selected?.status!=='candidate' || version!==selected.version || reviewDigest!==selected.reviewDigest ||
          row.basisReportSha256!==((selected.recheck ?? selected.initial).reportSha256 ?? null)) {
        assert(previous,'candidate observation does not match this version and report')
        continue
      }
      if (attempt && !previous) assert(['failed','configure'].includes(attempt.status),
        'missing or invalid supplementary check status')
      // An earlier export of the primary observation cannot replace the live report.
      supplements.set(entryId,{attempt:attempt?.status ? attempt : undefined,rescan,cases})
    }
  }
  const entries=await mapPaperInputs(ledger.entries.filter(item=>item.status==='candidate'),async item=>{
    const {paperNumber,entryId,targetId,type,version,reviewDigest}=item
    const facts=contexts.get(entryId)
    assert(facts,'missing paper candidate facts')
    const latest=item.recheck ?? item.initial
    const {pending,recovered}=dependencyState(item,facts.required,current)
    const row={paperNumber,entryId,targetId,type,version,reviewDigest,basisReportSha256:latest.reportSha256 ?? null}
    if(type==='cli' && facts.sourceRestriction)row.sourceRestriction=facts.sourceRestriction
    if(facts.precheckGap && !row.basisReportSha256) row.precheckGap=facts.precheckGap
    if(facts.resultGap && !row.basisReportSha256) row.resultGap=facts.resultGap
    if (facts.requiredResources?.length) row.requiredResources=readRequiredResources(facts.requiredResources)
    if (facts.qaProof) row.qaIdentity=entryQaIdentity(facts.qaProof.implementation)
    if (facts.qaProof?.precondition) row.preconditionSha256=facts.qaProof.precondition.reportSha256
    if (pending.length) row.pendingDependencies=pending
    if (facts.files?.length) row.missingFiles=[...new Set(facts.files)].sort()
    if (facts.tools.length) row.missingTools=[...new Set(facts.tools)].sort()
    if (latest.missingResourceRefs?.length) row.missingResourceRefs=latest.missingResourceRefs
    const extra=supplements.get(entryId)
    const attempt=extra?.attempt ?? pythonAttempt(item,facts)
    if (type==='cli' && attempt.reportSha256) {
      row.attempt=attempt
      const search=lockSearch(item,facts,attempt)
      if(search)row.lockSearch=search
      if(attempt.missingImports?.length && !attempt.status && attempt.reportSha256===row.basisReportSha256) {
        const verified=initialPythonFailure(item,facts)
        if(verified?.entryId===entryId && isDeepStrictEqual(verified.missingPythonModules,attempt.missingImports)) {
          const hint=await facts.inspectSource?.(attempt.missingImports.slice(0,32),importSiteEvidence)
          if(hint)row.importSites=hint
        }
      }
      // This is reconstructed from the reviewed file, never carried from
      // an older observation or inferred from a URL in a traceback.
      if (attempt.location && attempt.startupError==='ImportError' && attempt.failedImport && attempt.sourceReview &&
          validHash(row.basisReportSha256) && attempt.reportSha256===row.basisReportSha256 &&
          initialPythonFailure(item,facts)?.entryId===entryId) {
        const hint=await facts.inspectSource?.(attempt.location,(project,sources,location)=>
          localImportEvidence(project,sources,location,attempt.failedImport))
        if(hint)row.importBinding=hint
      }
      const inputBinding=await inputFileObservation(facts,attempt)
      if(inputBinding)row.inputBinding=inputBinding
      const environmentGuard=await environmentGuardObservation(facts,attempt)
      if(environmentGuard)row.environmentGuard=environmentGuard
      if(attempt.startupFile && attempt.location && attempt.startupError==='FileNotFoundError' &&
          attempt.reportSha256===row.basisReportSha256 && !attempt.status &&
          initialPythonFailure(item,facts)?.entryId===entryId) {
        const hint=await facts.inspectSource?.(attempt.location,(project,sources,location)=>
          startupConfigEvidence(project,sources,location,attempt.startupFile))
        if(hint)row.configRead=hint
      }
      if(attempt.location && (!attempt.startupCondition ||
          ['model-assets','offline-connection'].includes(attempt.startupCondition))) {
        const {modelLoadEvidence}=await import('../../../dist/commands/create/paper2plugin/python-entries.js')
        const hint=await facts.inspectSource?.(attempt.location,modelLoadEvidence)
        if(hint)row.modelLoad=hint
      }
      if(attempt.startupCondition==='unset-path' && attempt.startupError==='TypeError' &&
        attempt.reportSha256===row.basisReportSha256 && validHash(row.basisReportSha256)){
        const {pathSettingEvidence}=await import('../../../dist/commands/create/paper2plugin/python-entries.js')
        const verified=initialPythonFailure(item,facts)
        const native=sourceCache && verified?.entryId===entryId && nativeStartup(verified.check)
        const {cachedPathSetting}=await import('../../../dist/commands/create/paper2plugin/github-snapshot.js')
        const hint=attempt.location ? await facts.inspectSource?.(attempt.location,pathSettingEvidence) :
          native?.frame && await cachedPathSetting(sourceCache,native.repository,native.revision,native.frame)
        if(hint)row.pathSetting=hint
      }
    }
    if (extra?.rescan) {
      const {revision,remainingMissing,preview,proposedScript,failedCheck}=extra.rescan
      assert(type==='cli' && facts.revisions.has(revision),'rescan does not match a frozen Python project')
      const proposal=preview ?? proposedScript ?? failedCheck
      if (proposal) {
        assert([preview,proposedScript,failedCheck].filter(Boolean).length===1 && (!remainingMissing || failedCheck) &&
          !current.has(proposal.entryId) && proposal.version!==version,'not a separate rescan proposal')
        if (failedCheck) assert(failedCheck.attempt?.status==='failed' && validHash(failedCheck.attempt.reportSha256) &&
          failedCheck.attempt.reportSha256!==row.attempt?.reportSha256,'invalid failed rescan observation')
        if (preview) assert(preview.source?.startsWith('user-cli:'+preview.entryId.split('/').at(-1)+'@') &&
          preview.checks?.length===2 && preview.checks[0].reportSha256!==preview.checks[1].reportSha256 &&
          preview.checks[0].receiptSha256!==preview.checks[1].receiptSha256,
          'invalid separate preview or duplicate check')
        // Superseded function targets can share one proposed script.
        const prior=previews.get(proposal.entryId)
        const identity={paperNumber,revision,proposal}
        if (prior) assert.deepEqual(prior,identity,'conflicting paper preview identity')
        previews.set(proposal.entryId,identity)
      }
      row.rescan=extra.rescan
    }
    if (extra?.cases) assert(type==='skill' && facts.cases && facts.cases.sha256===extra.cases.sha256,
      'case observation does not match frozen inputs')
    if (facts.cases) {
      // The issue codes belong to the same audit. A later audit replaces
      // them along with its conclusion and never exports raw model text.
      const {audit,issues,inputIssues}=extra?.cases?.audit ? extra.cases : facts.cases
      row.cases={sha256:facts.cases.sha256,mismatches:facts.cases.mismatches,
        ...caseAuditDetails({status:audit,issues,inputIssues}),...(extra?.cases?.replay?{replay:extra.cases.replay}:{})}
    }
    if (extra?.attempt) assert(type==='cli' && validHash(extra.attempt.reportSha256) && extra.attempt.status!=='passed',
      'invalid supplementary install attempt')
    const replay=row.cases?.replay
    if (replay?.confirmation) assert(row.cases.audit==='consistent' &&
      (replay.blind || replay.feedback) && !replay.mismatches?.length,'invalid case confirmation')
    const [reasonCode,action]=classify(row,facts)
    // Keep the actual installation failure. A new source review must precede
    // retry, including when the old report only requested a runtime setting.
    if(row.sourceRestriction)return {...row,reasonCode,nextAction:'review-source'}
    if (action==='review-report' && !row.basisReportSha256 && !row.attempt && !row.rescan &&
        !pending.length && recovered.length && !facts.precheckGap && !facts.resultGap) {
      return {...row,reasonCode:'dependency',nextAction:'recheck-caller',recoveredDependencies:recovered}
    }
    // A verified replacement is reviewed as a separate version. Keep
    // reporting why the original failed, even if only its import root changed.
    const nextAction=row.rescan?.preview && !row.missingResourceRefs ? 'review-rescan' : action
    return {...row,reasonCode,nextAction}
  },jobs)
  return {schemaVersion:1,scope:'local-verification',entries:withDependencyRoots(entries)}
}

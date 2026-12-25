// LOCKED: false
import {section} from './prompt-section.js'
import {paperPrompts} from './prompt-text.js'
import assert from 'node:assert/strict'
import {intakeHash,readIntakeFile} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {loadSettings,parseSettings,sameDshDeployment,type HarnessSettings} from '../../metaharness/settings.js'
import {autoReceipt, targetFiles, type Outcome} from '../entry-add-auto.js'
import {entryAddAcceptanceDigest, EntryAddDraftOperationError, reviseEntryAddDraft, type EntryAddDraft} from '../entry-add-draft.js'
import {authorReply} from './plan.js'
import {DshTaskInterruption, SkillExecutionInterruption, SkillRuleReviewInterruption,type AuthorSession} from './dsh-session.js'
import {readRuleReview,ruleReviewPrompt,ruleReviewSignals,ruleFailurePrompt,fixedRuleFailurePrompt,readRuleFailures,ruleFailureGuidance,type RuleFailure,type RuleReviewInput} from './plan-review.js'
import {routeSources} from './route-sources.js'
import {admissionLoop, maxProposals, maxRechecks,taskRecoveryBudget} from './admission-loop.js'
import {skillPassages,skillProcedure} from './route-skill.js'
import {captureRuleSupplement,verifyRuleSupplement,type RuleFiles,type RuleSupplement} from './case-source.js'
import {auditIssues, auditFrozenPaperCases, executionFeedback, executionFieldDetails, failedCaseFields, failedRulePassages, fixedResultPattern,focusDifferences,matchedFrozenObservation,maxSkillCaseBytes, parseSkillCases,probeRevisionIdentity, reviewedPaperPair, retryableFixedAudit,runSkillCases,skillExecutionSessionIds,taskResultDifferences, type ExecutionFeedback, type isolatedSkillRows,type MismatchKind,type SkillResponseIssue} from './skill-cases.js'
import {explainedSourceRules,type SourceRuleDesign} from './skill-rule-contract.js'
import {loadSkillFeedback,mergeSkillFeedback,saveSkillFeedback,skillFeedbackObservations,skillFeedbackSummary} from './skill-feedback.js'

function instructions(draft: EntryAddDraft, target: Outcome) {
  const skill = targetFiles(draft, target).find(f => f.filename === 'SKILL.md')
  assert(skill, 'missing Skill')
  return skill.content
}

export type SkillHistoryRun={draftId:string; observedAt?:number; differences:string[]; mismatchKinds?:MismatchKind[]; sessionId:string; attempts:number; proposals:string[]
    action:'initial'|'execute'|'confirm'|'revise'; rejections:string[]; feedback?:ExecutionFeedback;
    pattern?:ReturnType<typeof fixedResultPattern>;
    responseIssues?:SkillResponseIssue[];rateLimitRetries?:number;
    deliverySha256?:string;criteriaSha256?:string;
    ruleObservation?:Pick<Awaited<ReturnType<typeof runSkillCases>>,'results'|'deliverables'|'ruleVerification'|'profile'|'model'>
    ruleFailures?:RuleFailure[];
    rowSessions?:Awaited<ReturnType<typeof isolatedSkillRows>>['session']['rowSessions']
    sessions?:AuthorSession[]; caseAudit?:Awaited<ReturnType<typeof auditFrozenPaperCases>>; review?:ReturnType<typeof readRuleReview>|{cause:'unclear';reason:string}}

// Compare consecutive drafts, not a single retry with its predecessor.
// A malformed response or mismatching parent container can hide child
// differences. Neither is evidence that those children previously passed.
export function revisionDifferences(rows:readonly Pick<SkillHistoryRun,'draftId'|'sessionId'|'action'|'differences'>[]) {
  const current=rows.at(-1)
  const split=rows.findLastIndex(row=>row.draftId!==current?.draftId)
  const changed:string[]=[],uncertain:string[]=[]
  if(!current||split<0)return {changed,uncertain}
  const before=rows.slice(0,split+1)
  const last=before.at(-1)!
  const prior=before.slice(before.findLastIndex(row=>row.draftId!==last.draftId)+1)
  const after=rows.slice(split+1)
  const known=new Set(prior.flatMap(row=>row.differences))
  const previous=new Set(last.differences)
  const observed=after.map(row=>new Set(row.differences))
  const repeated=new Set(after.map(row=>row.sessionId)).size>=2&&
    after.some(row=>row.action!=='execute')&&prior.some(row=>row.action!=='execute')
  for(const path of current.differences){
    if(previous.has(path))continue
    const masked=[...path.matchAll(/[.\[]/g)].some(m=>{
      const parent=path.slice(0,m.index)
      return known.has(parent)||m[0]==='['&&known.has(parent+'.length')
    })
    if(repeated&&!known.has(path)&&!masked&&observed.every(set=>set.has(path)))changed.push(path)
    else uncertain.push(path)
  }
  return {changed,uncertain}
}

// A maintenance continuation can reuse a verified blind failure or a
// matching observation with an interrupted independent source audit.
export type SkillRecheckContinuation = {
  task:Awaited<ReturnType<typeof runSkillCases>>&{matchesFrozen?:boolean}
  observedAt:number
  previousHistory:SkillHistoryRun[]
  previousSettings?:HarnessSettings
} & ({kind?:'blind-failure';priorAudit?:never}|{kind:'matching-audit';priorAudit:NonNullable<SkillHistoryRun['caseAudit']>})

// The earlier session stays a diagnostic. It cannot count as a passing
// execution of a new implementation or as the new independent audit.
export function continuedAuditModel(task:{profile:string;model:string;passed:boolean},current:HarnessSettings,previous?:HarnessSettings) {
  assert(task.passed===false&&task.profile===current.profile,'expected a failed observation under the named DSH Profile')
  if(task.model===current.model&&!previous)return
  const recorded=previous&&parseSettings(previous)
  assert(recorded&&recorded.model===task.model&&sameDshDeployment(recorded,current),
    'reusing an older model observation requires the same recorded DSH deployment')
  if(task.model!==current.model)return current.model
}

/** A change to reviewed instructions produces a child draft. The expected results never go to the model. */
export async function recheckSkill(initial: EntryAddDraft, selected: Outcome, file: string, limit: number, prepared?:{casesSha256:string;status:'single'|'consistent'|'corrected';previousSha256?:string;ruleDesign?:SourceRuleDesign[]},files?:RuleFiles,reused?:SkillRecheckContinuation) {
  let draft = initial, target = selected
  const seen = new Set([intakeHash(skillProcedure(instructions(initial, selected)))])
  const caseBytes=(await readIntakeFile(file,false,maxSkillCaseBytes))!
  const caseSha256=intakeHash(caseBytes)
  assert(!prepared || prepared.casesSha256===caseSha256,'synthetic cases changed during repair')
  const scope=(d:EntryAddDraft,t:Outcome)=>({draftId:d.draftId,acceptanceSha256:entryAddAcceptanceDigest(d),
    targetId:t.id,casesSha256:caseSha256})
  const savedPrior=await loadSkillFeedback(scope(initial,selected))
  const history:SkillHistoryRun[]=[]
  let lastCompletedTask:Awaited<ReturnType<typeof runSkillCases>>|undefined
  let reusedTask=reused?.task
  let reusedAuditModel:string|undefined
  // Summarize observed disagreement and earlier diagnoses for the repairer.
  // The isolated Skill executor and independent case author receive none of these records.
  const observations=(rows:typeof history)=>skillFeedbackObservations(rows,reused?.observedAt)
  if(reused){
    const {task,previousHistory,observedAt}=reused
    const settings=await loadSettings()
    const pair=parseSkillCases(caseBytes.toString('utf8'))
    assert(!prepared&&previousHistory.length>0&&previousHistory.length+limit+1<=maxRechecks&&
      Number.isSafeInteger(observedAt)&&observedAt>=0&&task.passed===false&&!task.invalidResponse&&!pair.acceptance&&
      task.casesSha256===caseSha256&&task.profile===settings.profile&&
      task.sessionId&&Number.isSafeInteger(task.attempts)&&task.attempts>=1&&task.attempts<=(task.rowSessions?12:6)&&
      previousHistory.at(-1)?.draftId===initial.draftId,
      'invalid reused blind Skill failure')
    reusedAuditModel=continuedAuditModel(task,settings,reused.previousSettings)
    await verifyRuleSupplement(pair.ruleSupplement,files,initial.paper?.materials??[])
    const source=await reviewedPaperPair(initial,selected,pair)
    assert(!selected.bindings?.length&&source,'reused failure requires the reviewed paper pair')
    assert.deepEqual(task.loaded,[selected.id])
    const kinds:MismatchKind[]=[]
    assert.deepEqual(taskResultDifferences(pair.expected,task.results,task.invalidResponse,kinds),task.differences)
    assert.deepEqual(kinds,task.mismatchKinds)
    // A previously recorded clue must still follow from the same sealed
    // results. Earlier observations without it keep their original shape.
    if(task.pattern!==undefined)assert.equal(task.pattern,fixedResultPattern(pair.expected,task.results))
    const ids=previousHistory.flatMap(skillExecutionSessionIds)
    const currentIds=skillExecutionSessionIds(task)
    assert(new Set([...ids,...currentIds]).size===ids.length+currentIds.length,'reused execution session')
    if(reused.kind==='matching-audit'){
      const audit=reused.priorAudit
      assert(!pair.acceptance&&retryableFixedAudit(audit)&&
        audit.casesSha256===caseSha256&&audit.sourceDraftId===source.sourceDraftId&&
        !previousHistory.at(-1)?.feedback&&previousHistory.at(-1)?.differences.length===0,
        'only an inconclusive independent audit may reuse the matching execution')
      const authors=new Set([...ids,...currentIds])
      for(const session of audit.sessions){
        assert(session.sessionId&&!authors.has(session.sessionId)&&session.profile===task.profile&&session.model===task.model,
          'previous independent audit session changed')
        authors.add(session.sessionId)
      }
      reusedTask=matchedFrozenObservation(pair,task)
    }else{
      assert(task.differences.length&&task.feedback?.length)
      assert.deepEqual(task.feedback,executionFeedback(pair.input,task.differences,kinds))
    }
    // All previously executed implementations must be ancestors of this
    // target. Their procedures remain in the ordinary repeated-proposal set.
    const remaining=new Set(previousHistory.map(run=>run.draftId))
    const identity=probeRevisionIdentity(initial,selected)
    const {loadEntryAddDraft}=await import('../entry-add-draft.js')
    let current=initial
    for(let depth=0;remaining.size&&depth<64;depth++){
      if(remaining.delete(current.draftId)){
        const outcome=autoReceipt(current)?.outcomes.find(t=>t.id===selected.id)
        assert(outcome&&probeRevisionIdentity(current,outcome)===identity,'reused Skill task changed')
        seen.add(intakeHash(skillProcedure(instructions(current,outcome))))
      }
      if(!remaining.size)break
      assert(current.parentDraftId,'reused Skill history is not an ancestor')
      current=await loadEntryAddDraft(current.parentDraftId)
    }
    assert(!remaining.size,'incomplete reused Skill history')
  }
  const prior=mergeSkillFeedback(savedPrior,...(reused?[observations(reused.previousHistory)]:[]))
  const sourceRuleDelivery=Boolean(parseSkillCases(caseBytes.toString('utf8')).acceptance)
  const taskIdentity={draftId:initial.draftId,targetId:selected.id,reviewDigest:entryAddAcceptanceDigest(initial),casesSha256:caseSha256}
  const pending=sourceRuleDelivery&&!reused?await (await import('./skill-output.js')).loadPendingRuleExecution(
    taskIdentity,prepared||files?undefined:file):undefined
  let pendingSourceAuditSha256:string|undefined
  const reusedReceipt=reused?{reusedInitialSessionId:reused.task.sessionId,
    ...(reused.kind==='matching-audit'?{reusedAuditSha256:snapshotDigest(reused.priorAudit)}:{}),
    ...(reusedAuditModel?{reusedAuditModel}:{})}:pending?.audit?{resumedSourceAuditSha256:pending.audit.taskSha256}:{}
  const feedbackSummary=(rows:typeof history)=>skillFeedbackSummary(mergeSkillFeedback(prior,observations(rows)))
  let retry:ExecutionFeedback|undefined=pending?.recipe.feedback
  let fieldDetails:ReturnType<typeof executionFieldDetails>|undefined
  let formatFeedback:SkillResponseIssue[]|undefined=pending?.recipe.formatIssues?.slice(),formatRetries=pending?.recipe.formatRetries??0
  let isolatedDelivery=pending?.recipe.isolatedDelivery??sourceRuleDelivery
  // Newly corrected cases also require an independent audit of the new
  // bytes before either a pass or a change to the Skill.
  let confirming=pending?.recipe.action==='confirm', oracleReviewed=prepared?.status==='consistent' && !prepared.previousSha256 &&
    (!sourceRuleDelivery||explainedSourceRules(prepared.ruleDesign))
  let frozen=prepared?.casesSha256??reused?.task.casesSha256, beforeSteps: string[] | undefined
  let additional:RuleSupplement|undefined
  if (files && !prepared && !reused) {
    const bytes=(await readIntakeFile(file,false,maxSkillCaseBytes))!
    const original=parseSkillCases(bytes.toString('utf8'))
    if(!original.ruleSupplement) {
      // Verify the old input and citations before opening wider spans. The
      // execution sessions continue to use only the original file.
      assert(await reviewedPaperPair(initial,selected,original),'additional evidence requires the original reviewed paper pair')
      additional=await captureRuleSupplement(files,initial.paper!.materials)
      frozen=intakeHash(bytes)
    }
  }
  const step=async (round:number,exhausted:boolean)=>{
    const action=round===0&&pending?pending.recipe.action:retry?'execute':confirming?'confirm':round?'revise':'initial'
    const taskCheck=round===0&&reusedTask?reusedTask:await runSkillCases(draft,[target],file,frozen,retry,files,
      formatFeedback,retry?fieldDetails:undefined,
      sourceRuleDelivery?{mode:'rule',isolatedDelivery,step:{action,formatRetries,...(round===0&&pending?{pending}:{})}}:
        lastCompletedTask?{mode:'fixed',previous:lastCompletedTask}:undefined)
    assert(taskCheck.casesSha256===caseSha256,'synthetic cases changed during repair')
    lastCompletedTask=taskCheck
    frozen = taskCheck.casesSha256
    const proposals: string[] = []
    const rejections:string[]=[]
    const observedAt=(round===0?(reused?.observedAt??pending?.audit?.observedAt):undefined)??Date.now()
    history.push({draftId:draft.draftId,observedAt,differences:taskCheck.differences, mismatchKinds:taskCheck.mismatchKinds,sessionId:taskCheck.sessionId, attempts:taskCheck.attempts, proposals,
      action, rejections, ...(retry?{feedback:retry}:{}),
      ...(taskCheck.pattern?{pattern:taskCheck.pattern}:{}),
      ...(taskCheck.responseIssues?{responseIssues:taskCheck.responseIssues}:{}),
      ...(taskCheck.rateLimitRetries?{rateLimitRetries:taskCheck.rateLimitRetries}:{}),
      ...(taskCheck.rowSessions?{rowSessions:taskCheck.rowSessions}:{}),
      ...(taskCheck.deliverySha256?{deliverySha256:taskCheck.deliverySha256,criteriaSha256:taskCheck.criteriaSha256}:{}),
      ...(taskCheck.ruleVerification?{ruleObservation:{results:taskCheck.results,deliverables:taskCheck.deliverables!,
        ruleVerification:taskCheck.ruleVerification,profile:taskCheck.profile,model:taskCheck.model}}:{})})
    const finish = (status: 'passed' | 'no-progress' | 'exhausted') =>
      ({draft, target, taskCheck, repair:{status, maxRounds:limit, actualRechecks:round, history,
        feedbackSummary:feedbackSummary(history),...reusedReceipt}})
    if (taskCheck.passed && retry) {
      // A hint can change an answer without fixing the Skill. Require a new,
      // unguided session against exactly the same bytes before accepting it.
      retry=undefined
      formatFeedback=undefined
      confirming=true
      return
    }
    if (!taskCheck.passed && exhausted) return finish('exhausted')
    // A malformed envelope is a response-format failure. Allow at most
    // two focused format retries for this artifact and leave room for an
    // unassisted confirmation. Never diagnose or revise the rule from it.
    if(taskCheck.invalidResponse && taskCheck.responseIssues?.length && taskCheck.feedback?.length &&
        formatRetries<2 && round+2<=limit){
      if(sourceRuleDelivery)isolatedDelivery=true
      retry=taskCheck.feedback
      fieldDetails=executionFieldDetails(parseSkillCases(caseBytes.toString('utf8')).input,taskCheck.differences,taskCheck.mismatchKinds)
      formatFeedback=[...new Set([...(formatFeedback??[]),...taskCheck.responseIssues])]
      formatRetries++
      confirming=false
      return
    }
    // Separate a possible execution/format error from a change of the Skill.
    // Each distinct artifact gets at most one focused, still blind execution.
    if (!taskCheck.passed && (!reused||round>0) && !retry && !confirming && round+2<=limit && taskCheck.feedback?.length) {
      retry=taskCheck.feedback
      fieldDetails=executionFieldDetails(parseSkillCases(caseBytes.toString('utf8')).input,taskCheck.differences,taskCheck.mismatchKinds)
      return
    }
    if (taskCheck.invalidResponse) return finish('no-progress')
    retry=undefined
    formatFeedback=undefined
    confirming=false
    // Matching an old answer is not independent evidence for that answer.
    // Validate a native frozen pair before acceptance or a change of the Skill.
    // Manual cases that do not map to the two paper inputs remain untouched.
    if (!oracleReviewed) {
      let audit:Awaited<ReturnType<typeof auditFrozenPaperCases>>
      try{
        audit=await auditFrozenPaperCases(initial,selected,file,frozen,undefined,prepared?.status==='corrected',additional,
          reused?.kind==='matching-audit')
      }catch(error){
        if(error instanceof DshTaskInterruption&&error.retryable&&round===0&&action==='initial'&&
          !prepared&&!files&&!reused&&taskCheck.passed&&taskCheck.ruleVerification&&!taskCheck.ruleVerification.reusedDelivery){
          const {setInterruptedRuleAudit}=await import('./skill-output.js')
          pendingSourceAuditSha256=await setInterruptedRuleAudit(taskIdentity,file,taskCheck,observedAt,'pause')
        }
        throw error
      }
      assert(!prepared&&!pending?.audit||audit,'cannot independently verify the prepared paper cases')
      if(pending?.audit){
        const {setInterruptedRuleAudit}=await import('./skill-output.js')
        await setInterruptedRuleAudit(taskIdentity,file,taskCheck,observedAt,'finish')
      }
      oracleReviewed=true
      if (audit) {
        history.at(-1)!.caseAudit=audit
        if (audit.status!=='consistent') {
          const stop=finish('no-progress')
          const execution=taskCheck.passed
            ? sourceRuleDelivery?'实际交付通过了本次规则检查。':'执行结果与冻结预期一致。'
            : '实际交付与验收要求存在差异，尚不能归因于 Skill。'
          const advice=audit.status==='disputed'
            ? '两次独立复算一致，但与冻结预期有分歧。请对照原文复核争议字段，保留原答案和实跑记录。'
            : audit.issues?.map(key=>auditIssues[key]).join('') || '请回查原文依据。'
          return {...stop,taskCheck:{...taskCheck,passed:false,...(taskCheck.passed?{matchesFrozen:true}:{}),
            findings:execution+advice}}
        }
      }
    }
    if (taskCheck.passed) return finish('passed')
    const {differences} = taskCheck
    const previous = [...(reused?.previousHistory??[]),...history.slice(0,-1)].findLast(h => h.review && h.differences.some(key => differences.includes(key)))?.review
    const {changed:added,uncertain}=revisionDifferences(history)
    const paths = (keys:string[]) => focusDifferences(keys,undefined,12).fields.map(path=>path.slice(0,80))
    const focused=focusDifferences(differences,taskCheck.mismatchKinds,12)
    const fields=focused.fields.map(path=>path.slice(0,80))
    const mismatchKinds=focused.mismatchKinds!
    const routing=autoReceipt(draft)!.routingPlan
    const plan = routing.items.find(t => t.id === target.id)!
    const sources=routeSources(draft.paper!).sources
    const needs=routing.needs.filter(need=>plan.functionIds.includes(need.id))
    const {passages:anchors}=skillPassages(needs,plan.evidence,sources)
    const bytes=(await readIntakeFile(file,false,maxSkillCaseBytes))!
    assert(intakeHash(bytes)===frozen,'synthetic cases changed during diagnosis')
    const fixed=parseSkillCases(bytes.toString('utf8'))
    const pair=await reviewedPaperPair(initial,selected,fixed)
    const fieldDefinitions=pair ? failedCaseFields(fixed,pair.inputs,fields) : {}
    const pattern=pair&&!fixed.acceptance ? fixedResultPattern(fixed.expected,taskCheck.results) : undefined
    const reviewSignals=ruleReviewSignals(taskCheck.ruleVerification,differences).slice(0,6)
    const observationsForReview={failedFieldCount:differences.length,...(pattern?{pattern}:{}),
      ...(reviewSignals.length?{reviewSignals}:{}),
      ...(uncertain.length?{unconfirmedChanges:paths(uncertain)}:{})}
    const audit=history.find(h=>h.caseAudit)?.caseAudit
    const reviewInput:RuleReviewInput={
      fieldDefinitions,anchors,rulePassages:pair?failedRulePassages(fixed,fieldDefinitions,pair,frozen,audit):{},
      query:draft.query, sources, steps:plan.skill!.steps,
      requirements:needs.map(({id,input,operation,output,success,constraints})=>({id,input,operation,output,success,constraints})),
      declaredContract:{input:plan.skill!.input,output:plan.skill!.output,success:plan.skill!.success},
      instructions:instructions(draft, target), fields, mismatchKinds,...observationsForReview,
      ...(added.length && beforeSteps ? {regression:{fields:paths(added), beforeSteps}} : {}),
      ...(previous && previous.cause !== 'unclear' ? {previous:previous.rule} : {}),
      previousFeedback:feedbackSummary(history.slice(0,-1)),
    }
    const sessions:AuthorSession[]=[]
    const run=history.at(-1)!
    run.sessions=sessions
    const diagnose=(input:RuleReviewInput,preferReasoning=false)=>{
      const {prompt,passages,skillMd}=ruleReviewPrompt(input)
      return authorReply('5-04',sessions)(prompt,(raw,last)=>{
        try {
          const row=readRuleReview(raw,passages,skillMd,plan.skill!.steps.length)
          if(row.cause!=='unclear'&&draft.paper?.ruleSupplement)
            assert(row.evidence.filter(e=>e.sourceRef==='paper:2').every(e=>
              draft.paper!.ruleSupplement!.pieces.some(piece=>piece.quote.includes(e.quote))),
              '复核引文必须来自同一已审阅原文片段。')
          return row
        }catch(error){
          if(!last)throw error
          return {cause:'unclear',reason:'复核意见或引文未通过校验，未采用本次修正。'} as const
        }
      },preferReasoning)
    }
    let review=await diagnose(reviewInput)
    // When the blind diagnosis cannot locate a rule, independently classify
    // the actual failed delivery or fixed result. The next blind review and
    // the implementation author receive only public IDs and categories.
    if(review.cause==='unclear'&&pair){
      const classification=fixed.acceptance
        ? taskCheck.ruleVerification&&ruleFailurePrompt(fixed.acceptance.criteria,taskCheck.ruleVerification,differences)
        : fixedRuleFailurePrompt(reviewInput,pair.criteria,fixed.input,taskCheck.results)
      if(classification){
        const failures=await authorReply('5-04',sessions)(classification.prompt,(raw,last)=>{
          try{return readRuleFailures(raw,classification.ids)}
          catch(error){if(!last)throw error;return undefined}
        },true)
        if(failures){
          run.ruleFailures=failures
          if(failures.some(f=>!['missing-resource','missing-rule','missing-input','unclear'].includes(f.kind)))
            review=await diagnose({...reviewInput,ruleFailures:failures},true)
        }
      }
    }
    run.review=review
    if (review.cause === 'unclear') {
      const stop=finish('no-progress')
      const hint=ruleFailureGuidance(run.ruleFailures??[])
      if(!hint)return stop
      return {...stop,taskCheck:{...taskCheck,findings:[taskCheck.findings,hint.guidance].filter(Boolean).join(' ')}}
    }
    for (let attempt = 0; attempt < maxProposals; attempt++) {
      const feedback = [paperPrompts['5-04-feedback'], ...(attempt ? [paperPrompts['5-04-again']] : []),
        section('diagnosis',{failedFields:fields, mismatchKinds,...observationsForReview, newRegressionFailures:paths(added),review,rejections,
          ...(run.ruleFailures?{ruleFailures:run.ruleFailures}:{}),
          previousFeedback:feedbackSummary(history.slice(0,-1))})].join('\n')
      const next = (await reviseEntryAddDraft(draft.draftId, feedback, undefined, target.id, {
        scope:review.cause,probes:pair?.review ?? selected.skillReview,feedbackOrigin:initial,sessions,
      })).draft
      proposals.push(next.draftId)
      const receipt = autoReceipt(next)
      const outcome = receipt?.outcomes.find(o => o.id === target.id)
      if (!outcome || outcome.outcome !== 'generated' || outcome.bindings?.length) {
        rejections.push(outcome?.bindings?.length ? '新增了工具绑定，重验要求保持原有无绑定范围。' :
          '未生成可验收正文。'+(outcome?.reason ?? '请检查所选目标和引用。').slice(0,240))
        continue
      }
      const hash = intakeHash(skillProcedure(instructions(next, outcome)))
      if (seen.has(hash)) {
        rejections.push('执行步骤与已检查版本相同。请根据原文和失败字段修正操作、条件或失败分支。仅修改描述或自检示例不会触发重验。')
        continue
      }
      seen.add(hash)
      beforeSteps = plan.skill!.steps
      draft = next
      target = outcome
      formatRetries=0
      return
    }
    return finish('no-progress')
  }
  return admissionLoop(limit,async(round,exhausted)=>{
    const before=draft,beforeTarget=target
    try {return await step(round,exhausted)}
    finally {
      if(history.length) {
        const rows=mergeSkillFeedback(prior,observations(history))
        await saveSkillFeedback(scope(before,beforeTarget),rows)
        if(draft!==before)await saveSkillFeedback(scope(draft,target),rows)
      }
    }
  }).catch((error:unknown)=>{
    // Saving a partial child wraps the original failure. Resume only an
    // identified DSH interruption, never the unfinished proposal itself.
    const child=error instanceof EntryAddDraftOperationError ? error : undefined
    const interruption=child ? child.cause : error
    if (!(interruption instanceof DshTaskInterruption || interruption instanceof SkillExecutionInterruption ||
      interruption instanceof SkillRuleReviewInterruption)) throw error
    const actualRechecks=Math.max(0,history.length-1)
    return {draft, target, taskCheck:undefined, repair:{status:'interrupted' as const, maxRounds:limit, actualRechecks,
      ...taskRecoveryBudget(limit,actualRechecks,history.length>0),history,feedbackSummary:feedbackSummary(history),
      ...(lastCompletedTask?{lastCompletedTask}:{}),
      ...(pendingSourceAuditSha256?{pendingSourceAuditSha256}:{}),
      ...reusedReceipt,
      ...(child?{interruptedDraftId:child.draftId}:{}),
      ...(interruption instanceof SkillRuleReviewInterruption?{pendingRuleReview:interruption.pending}:{}),
      reason:interruption.message,interruptionKind:interruption.kind,retryable:interruption.retryable,attempts:interruption.attempts}}
  })
}

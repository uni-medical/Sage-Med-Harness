// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {reconfirmationCoverageGap,failedReconfirmation} from '../../docs/examples/metaharness/paper-task-confirmation.mjs'
import {snapshotDigest} from '../../dist/core/shared/snapshot-digest.js'
import {continuedAuditModel} from '../../dist/commands/create/paper2plugin/skill-recheck.js'
import {fixedSkillReasoning} from '../../dist/commands/create/paper2plugin/dsh-session.js'
import {confirmationEnvironment} from '../../docs/examples/metaharness/paper-task-confirmation.mjs'
import {reviewedInterruption,confirmedInterruption,matchingExecutionSummary} from '../../docs/examples/metaharness/paper-task-confirmation.mjs'
import {confirmationHistory,verifyReconfirmation,pendingConfirmation,remainingConfirmationRounds,failedBlindObservation,continuedBlindHistory,verifyConfirmationLoadFailure} from '../../docs/examples/metaharness/paper-task-confirmation.mjs'

const sha='a'.repeat(64),target='review-table'
const before='a-'+'1'.repeat(20), after='a-'+'2'.repeat(20)
function session(stage,sessionId){
  return {sessionId,stage,model:'model',profile:'named',attempts:1,promptSha256:sha,responseSha256:sha}
}
function report(draftId,sessionId) {
  const entryId='skill:example/'+draftId
  return {kind:'create-checks',target,draftId,entryId,generated:[{target,entryId,draftId,sha256:sha}],
    taskCheck:{profile:'named',model:'model',sessionId,passed:true,differences:[],loaded:[target],casesSha256:sha}}
}
function reports(){
  const first=report(before,'run')
  const proof={status:'consistent',casesSha256:sha,sourceDraftId:before}
  first.caseReview={...proof,sessions:[session('5-03-cases','choose'),session('5-03-recompute','compute')]}
  first.repair={status:'passed',actualRechecks:0,maxRounds:10,history:[
    {action:'initial',draftId:before,sessionId:'run',differences:[]}]}
  const second=report(after,'repaired')
  second.repair={status:'passed',actualRechecks:1,maxRounds:1,history:[
    {action:'initial',draftId:before,sessionId:'miss',differences:['n'],
      caseAudit:{...proof,sessions:[session('5-03-recompute','forward'),session('5-03-recompute','reverse')]}},
    {action:'revise',draftId:after,sessionId:'repaired',differences:[]}]}
  return {first,second,final:report(after,'new')}
}

test('a matching audit charges both case revisions and checks isolated rows and independent authors',()=>{
  const {first}=reports()
  const old='b'.repeat(64)
  const earlier={first:{...report(before,'old'),taskCheck:{...first.taskCheck,casesSha256:old,sessionId:'old'}},
    history:[{sessionId:'old'},{sessionId:'old-repeat',action:'confirm',attempts:2,
      rowSessions:['old-repeat','second-row'].map((sessionId,index)=>({index,sessionId,attempts:1,loadRetries:0}))}],
    audit:{casesSha256:old,status:'unresolved',sessions:[session('5-03-recompute','prior-review')]}}
  earlier.history.at(-1).caseAudit=earlier.audit
  const basis={kind:'fixed-inputs',previousSha256:old,priorExecutions:2,repairLimit:7,auditSha256:snapshotDigest(earlier.audit)}
  first.repair.maxRounds=basis.repairLimit
  const stop={review:{remaining:6},continuation:{kind:'matching-audit',previousHistory:structuredClone(first.repair.history),
    task:{...first.taskCheck,sessionId:'blind',passed:false,matchesFrozen:true},
    priorAudit:{status:'unresolved',computations:2,issues:['unavailable'],casesSha256:sha,
      sessions:[session('5-03-recompute','left'),session('5-03-recompute','right')]}}}
  const observed=new Set(['old','old-repeat','second-row','run','blind'])
  const record={first,stop,observed,basis,earlier}
  const receipt=matchingExecutionSummary(record)
  assert.deepEqual(receipt,{executions:4,remaining:6,priorExecutions:2,priorCasesSha256:old,
    executionSha256:snapshotDigest([['old'],['old-repeat','second-row'],['run'],['blind']])})
  assert.equal(matchingExecutionSummary({first,stop,observed:new Set(['run','blind'])}).executions,2)
  for(const change of [
    x=>delete x.earlier,x=>delete x.basis,x=>x.basis.priorExecutions--,x=>x.basis.previousSha256=sha,
    x=>x.basis.repairLimit++,x=>x.earlier.first.target='other',x=>x.earlier.audit.status='consistent',
    x=>x.stop.review.remaining++,x=>x.stop.review.remaining=0,x=>x.stop.continuation.task.matchesFrozen=false,
    x=>x.stop.continuation.previousHistory[0].sessionId='other',x=>x.observed.add('unaccounted'),
    x=>x.observed.delete('second-row'),x=>x.stop.continuation.task.sessionId='second-row',
    x=>x.first.caseReview.sessions[0].sessionId='second-row',
    x=>x.stop.continuation.priorAudit.sessions[1].sessionId='prior-review',
  ]){
    const changed=structuredClone(record)
    change(changed)
    assert.throws(()=>matchingExecutionSummary(changed))
  }
})

test('a reviewed closed provider error spends one slot and requires the exact pair and a fresh blind audit',()=>{
  const {first,second}=reports()
  first.generated[0].out='first.mjs'
  first.review={digest:sha}
  first.components=[{entryId:first.entryId}]
  const stop={kind:first.kind,draftId:before,buildArgs:[],generated:[],review:{...first.review},
    components:structuredClone(first.components),repair:{maxRounds:9,actualRechecks:0,remainingRechecks:9,resumeRepairRounds:9,
      status:'interrupted',interruptionKind:'provider',retryable:false,attempts:1,history:[],
      reason:'DSH task ended with error, attempts: 1'}}
  const repeat=report(before,'repeat')
  repeat.generated[0].out='second.mjs'
  repeat.review={digest:sha}
  const caseAudit={...second.repair.history[0].caseAudit,computations:2}
  repeat.repair={...first.repair,maxRounds:8,history:[{...first.repair.history[0],sessionId:'repeat',caseAudit}]}
  assert.equal(reviewedInterruption(first,stop,target,sha).remaining,8)
  assert.deepEqual(confirmedInterruption(first,stop,repeat,target,sha).audit,caseAudit)
  for(const change of [x=>x.stop.repair.interruptionKind='timeout',x=>x.stop.repair.history=[{}],
    x=>x.stop.repair.attempts=0,x=>x.stop.repair.status='exhausted',x=>x.stop.repair.maxRounds=10,
    x=>x.stop.repair.reason='unconfirmed dispatch',x=>x.stop.taskCheck={passed:false},x=>x.stop.generated=[{}],
    x=>x.stop.review.digest='b'.repeat(64),x=>x.stop.components=[],x=>x.first.repair.maxRounds=9,
    x=>x.repeat.repair.maxRounds=9,x=>x.repeat.repair.history[0].caseAudit.status='unclear',
    x=>x.repeat.repair.history[0].caseAudit.sessions[1].sessionId='run',x=>x.repeat.taskCheck.casesSha256='b'.repeat(64),
    x=>x.repeat.generated[0].out='first.mjs',x=>x.repeat.generated[0].sha256='c'.repeat(64),
    x=>x.repeat.repair.history[0].sessionId=x.repeat.taskCheck.sessionId='run']) {
    const copy=structuredClone({first,stop,repeat})
    change(copy)
    assert.throws(()=>confirmedInterruption(copy.first,copy.stop,copy.repeat,target,sha))
  }
})

test('matching executions can repeat an inconclusive independent audit within the original budget',()=>{
  const {first,second}=reports()
  first.generated[0].out='first.mjs'
  first.review={digest:sha}
  first.components=[{entryId:first.entryId}]
  const failedAudit={status:'unresolved',computations:2,casesSha256:sha,sourceDraftId:before,issues:['unavailable'],disputed:['n'],
    sessions:[session('5-03-recompute','unavailable-1'),session('5-03-recompute','unavailable-2')]}
  const taskCheck={...first.taskCheck,sessionId:'unresolved-run',passed:false,mismatchKinds:[]}
  const stop={kind:first.kind,draftId:before,buildArgs:[],generated:[],review:{...first.review},taskCheck,
    components:structuredClone(first.components),repair:{maxRounds:1,actualRechecks:0,status:'no-progress',
      history:[{...first.repair.history[0],sessionId:taskCheck.sessionId,caseAudit:failedAudit,proposals:[],rejections:[]}]}}
  const repeat=report(before,'repeat')
  repeat.generated[0].out='second.mjs'
  repeat.review={digest:sha}
  const caseAudit={...second.repair.history[0].caseAudit,computations:2}
  repeat.repair={...first.repair,maxRounds:8,history:[{...first.repair.history[0],sessionId:'repeat',caseAudit}]}
  const reviewed=reviewedInterruption(first,stop,target,sha)
  assert.equal(reviewed.remaining,8)
  assert.deepEqual(reviewed.history.map(run=>run.sessionId),['run','unresolved-run'])
  const verified=confirmedInterruption(first,stop,repeat,target,sha)
  assert.deepEqual(verified.audit,caseAudit)
  assert.deepEqual(verified.history[1].caseAudit,failedAudit)
  // The same original task can supply the matching delivery while the
  // independent audit receives new, distinct sessions.
  const pair={input:'fixed input',expected:[{n:1},{n:2}]}
  const reused=structuredClone({first,stop,repeat})
  reused.first.taskCheck.results=pair.expected
  reused.stop.taskCheck={...reused.stop.taskCheck,results:pair.expected,matchesFrozen:true}
  reused.repeat.taskCheck={...reused.stop.taskCheck,passed:true}
  delete reused.repeat.taskCheck.matchesFrozen
  reused.repeat.repair.history[0].sessionId=reused.stop.taskCheck.sessionId
  reused.repeat.repair.reusedInitialSessionId=reused.stop.taskCheck.sessionId
  reused.repeat.repair.reusedAuditSha256=snapshotDigest(failedAudit)
  const retained=confirmedInterruption(reused.first,reused.stop,reused.repeat,target,sha,pair)
  assert.deepEqual(retained.history.map(run=>run.sessionId),['run','unresolved-run'])
  assert.deepEqual(retained.audit,caseAudit)
  const migrated=structuredClone(reused)
  migrated.repeat.repair.reusedAuditModel='new-model'
  for(const author of migrated.repeat.repair.history[0].caseAudit.sessions)author.model='new-model'
  const migratedProof=confirmedInterruption(migrated.first,migrated.stop,migrated.repeat,target,sha,pair)
  assert.equal(migrated.repeat.taskCheck.model,'model')
  assert(migratedProof.audit.sessions.every(author=>author.model==='new-model'))
  for(const change of [
    trial=>delete trial.repeat.repair.reusedAuditModel,
    trial=>trial.repeat.repair.reusedAuditModel='model',
    trial=>trial.repeat.repair.history[0].caseAudit.sessions[0].profile='other',
    trial=>trial.repeat.repair.history[0].caseAudit.sessions[0].model='model',
  ]){
    const trial=structuredClone(migrated)
    change(trial)
    assert.throws(()=>confirmedInterruption(trial.first,trial.stop,trial.repeat,target,sha,pair))
  }
  const earlier=structuredClone(migrated)
  earlier.first.repair.actualRechecks=2
  earlier.first.repair.history=[
    {action:'initial',draftId:before,sessionId:'initial-miss',differences:['n']},
    {action:'execute',draftId:before,sessionId:'focused',differences:[],feedback:[{field:'n',kind:'value'}]},
    {...earlier.first.repair.history[0],action:'confirm'},
  ]
  earlier.repeat.repair.maxRounds=6
  const resumed=confirmedInterruption(earlier.first,earlier.stop,earlier.repeat,target,sha,pair)
  assert.deepEqual(resumed.history.map(run=>run.sessionId),['initial-miss','focused','run','unresolved-run'])
  const split=structuredClone(earlier)
  for(const [task,run] of [[split.first.taskCheck,split.first.repair.history.at(-1)],
    [split.stop.taskCheck,split.stop.repair.history[0]],[split.repeat.taskCheck,split.repeat.repair.history[0]]]){
    task.attempts=run.attempts=2
    task.rowSessions=run.rowSessions=[0,1].map(index=>({index,sessionId:index?task.sessionId+'-right':task.sessionId,
      attempts:1,loadRetries:0}))
  }
  assert.deepEqual(confirmedInterruption(split.first,split.stop,split.repeat,target,sha,pair).audit,
    split.repeat.repair.history[0].caseAudit)
  const badRow=structuredClone(split)
  badRow.repeat.repair.history[0].caseAudit.sessions[0].sessionId='unresolved-run-right'
  assert.throws(()=>confirmedInterruption(badRow.first,badRow.stop,badRow.repeat,target,sha,pair))
  const capped=structuredClone(reused)
  capped.first.repair.maxRounds=5
  capped.stop.repair.maxRounds=5
  capped.repeat.repair.maxRounds=4
  assert.equal(reviewedInterruption(capped.first,capped.stop,target,sha,6).remaining,4)
  assert.throws(()=>reviewedInterruption(capped.first,capped.stop,target,sha,7))
  for(const change of [
    trial=>trial.repeat.taskCheck.results=[{n:100},{n:2}],
    trial=>trial.repeat.repair.reusedInitialSessionId='other-run',
    trial=>trial.repeat.repair.reusedAuditSha256='b'.repeat(64),
    trial=>trial.stop.taskCheck.matchesFrozen=false,
    trial=>trial.first.taskCheck.results=[{n:100},{n:2}],
    trial=>trial.repeat.repair.history[0].caseAudit.sessions[0].sessionId='unresolved-run'
  ]){
    const trial=structuredClone(reused)
    change(trial)
    assert.throws(()=>confirmedInterruption(trial.first,trial.stop,trial.repeat,target,sha,pair))
  }
  for(const issues of [['disagreement'],['invalid'],['precision'],['unavailable','disagreement']]){
    const trial=structuredClone({first,stop,repeat})
    trial.stop.repair.history[0].caseAudit.issues=issues
    assert.equal(confirmedInterruption(trial.first,trial.stop,trial.repeat,target,sha).audit.status,'consistent')
  }
  for(const change of [
    trial=>trial.stop.taskCheck.differences=['results.n'],
    trial=>trial.stop.repair.history[0].caseAudit.issues=['coverage'],
    trial=>trial.stop.repair.history[0].caseAudit.issues=['inputIssue'],
    trial=>trial.stop.repair.history[0].caseAudit.inputIssues=[{n:'missing-input'}],
    trial=>trial.stop.repair.history[0].caseAudit.reviewSource={digest:sha},
    trial=>trial.stop.repair.history[0].caseAudit.proposalSha256='b'.repeat(64),
    trial=>trial.repeat.repair.history[0].caseAudit.sessions[0].sessionId='unavailable-1',
    trial=>trial.repeat.repair.maxRounds=9,
  ]) {
    const trial=structuredClone({first,stop,repeat})
    change(trial)
    assert.throws(()=>confirmedInterruption(trial.first,trial.stop,trial.repeat,target,sha))
  }
})

function stopped() {
  const {first,second}=reports()
  second.generated=[]
  second.review={digest:sha}
  second.repair.status='exhausted'
  second.taskCheck.passed=false
  second.taskCheck.differences=['n']
  second.repair.history.at(-1).differences=['n']
  const child=report(after,'resumed')
  child.repair={maxRounds:7,actualRechecks:0,status:'passed',history:[
    {action:'initial',draftId:after,sessionId:'resumed',differences:[],
      caseAudit:{status:'consistent',casesSha256:sha,sourceDraftId:after,
        sessions:[session('5-03-recompute','review-1'),session('5-03-recompute','review-2')]}}
  ]}
  return {first,second,child}
}

test('confirmation charges earlier attempts and the new invocation to the original limit',()=>{
  const {first,second,child}=stopped()
  assert.equal(remainingConfirmationRounds(first.repair.history),9)
  assert.equal(remainingConfirmationRounds(Array(10).fill({})),0)
  assert.equal(remainingConfirmationRounds(Array(11).fill({})),0)
  assert.throws(()=>remainingConfirmationRounds(Array(12).fill({})))
  const plan=pendingConfirmation(first,second,target,sha)
  assert.equal(plan.remaining,7)
  const joined=confirmationHistory(first,second,target,sha,child)
  assert.deepEqual(joined.history.map(x=>x.action),['initial','confirm','revise','confirm'])
  assert.equal(joined.audit.sourceDraftId,after)
  assert.equal(joined.seen.has('review-2'),true)
  assert.equal(joined.seen.has('reverse'),true)
  assert.throws(()=>confirmationHistory(first,second,target,sha))
})

test('a different case, disputed audit, no progress or duplicate session cannot continue',()=>{
  for (const edit of [
    ({second:s})=>s.repair.status='no-progress',
    ({second:s})=>s.repair.maxRounds=2,
    ({second:s})=>s.repair.history[0].caseAudit.status='unresolved',
    ({second:s})=>s.taskCheck.invalidResponse=true,
    ({second:s})=>s.taskCheck.differences=[],
    ({second:s})=>s.repair.history[1].action='execute',
    ({child:c})=>c.repair.maxRounds=8,
    ({child:c})=>c.taskCheck.casesSha256='b'.repeat(64),
    ({child:c})=>c.repair.history[0].caseAudit.sessions[1].sessionId='forward',
    ({child:c})=>c.repair.history[0].caseAudit.sourceDraftId='a-'+'3'.repeat(20),
    ({child:c})=>c.repair.history[0].caseAudit.status='disputed',
    ({child:c})=>c.repair.history[0].feedback=[{kind:'value',field:'n'}],
  ]) {
    const trial=stopped()
    edit(trial)
    assert.throws(()=>confirmationHistory(trial.first,trial.second,target,sha,trial.child))
  }
})

test('a changed Skill must be confirmed again with the same pair and a new blind session',()=>{
  const {first,second,final}=reports()
  const joined={...confirmationHistory(first,second,target,sha),revision:second}
  assert.deepEqual(joined.history.map(h=>h.action),['initial','confirm','revise'])
  assert.equal(second.repair.history[0].action,'initial')
  verifyReconfirmation(joined,final)
  for (const edit of [
    c=>c.draftId=before,c=>c.repair={},c=>c.taskCheck.casesSha256='b'.repeat(64),
    c=>c.taskCheck.passed=false,c=>c.taskCheck.sessionId='forward',c=>c.taskCheck.sessionId='repaired',
    c=>c.taskCheck.profile='another',c=>c.generated[0].sha256='b'.repeat(64),c=>c.taskCheck.loaded=['other'],
  ]) {
    const candidate=structuredClone(final)
    edit(candidate)
    assert.throws(()=>verifyReconfirmation(joined,candidate))
  }
})

test('a revised case contract reserves its final blind observation inside the remaining shared budget',()=>{
  const {first,second,final}=reports()
  second.repair.maxRounds=2
  const joined={...confirmationHistory(first,second,target,sha,undefined,undefined,3),revision:second}
  assert.equal(joined.history.length,3)
  assert.equal(joined.remaining,0)
  const pair={expected:[{n:1},{n:2}]}
  const completed={...final,taskCheck:{...final.taskCheck,results:pair.expected}}
  verifyReconfirmation({...joined,pair},completed)
  assert.throws(()=>verifyReconfirmation({...joined,maxRounds:2,pair},completed),/no remaining independent confirmation slot/)
  assert.throws(()=>verifyReconfirmation({...joined,pair},
    {...completed,taskCheck:{...completed.taskCheck,results:[{n:1},{n:3}]}}),/does not satisfy/)
  assert.throws(()=>confirmationHistory(first,second,target,sha,undefined,undefined,2))
})

function unchanged(){
  const {first,second}=reports()
  const {caseAudit,...miss}=second.repair.history[0]
  const same=report(before,'blind')
  first.review=same.review={digest:sha}
  first.generated[0].out='first.mjs'
  same.generated[0].out='second.mjs'
  same.repair={status:'passed',actualRechecks:2,maxRounds:9,history:[miss,
    {action:'execute',sessionId:'focused',differences:[],draftId:before,feedback:[{field:'n',kind:'value'}]},
    {action:'confirm',sessionId:'blind',differences:[],draftId:before,caseAudit}]}
  return {first,same}
}

test('one focused execution of the same artifact needs two later blind passes and an independent audit',()=>{
  const {first,same}=unchanged()
  const joined={...confirmationHistory(first,same,target,sha),revision:same}
  assert.deepEqual(joined.history.map(h=>h.action),['initial','confirm','execute','confirm'])
  verifyReconfirmation(joined,report(before,'fresh'))
  for(const id of ['blind','focused','miss','run','forward','reverse'])
    assert.throws(()=>verifyReconfirmation(joined,report(before,id)))
  for(const change of [
    r=>r.repair.history[1].differences=['n'], r=>delete r.repair.history[1].feedback,
    r=>r.repair.history[2].caseAudit.status='disputed', r=>r.repair.history[0].differences=[],
    r=>r.repair.history[2].feedback=['n'],r=>r.repair.history[0].proposals=['new'],
    r=>r.repair.history[1].draftId=after,r=>r.review.digest='b'.repeat(64),
    r=>r.generated[0].sha256='b'.repeat(64),r=>r.generated[0].out='first.mjs',r=>r.repair.maxRounds=10,
  ]) {
    const trial=structuredClone(same)
    change(trial)
    assert.throws(()=>confirmationHistory(first,trial,target,sha))
  }
})

test('a repaired child reuses exactly the frozen independent preparation and still needs a new blind confirmation',()=>{
  const {first,second,final}=reports()
  const fields={n:'number。count'}
  const pair={input:JSON.stringify([{input:'one',fields},{input:'two',fields}]),expected:[{n:1},{n:2}]}
  const assignments=[{id:1,fields:['n'],missing:[]},{id:2,fields:['n'],missing:[]}]
  first.caseReview={...first.caseReview,computations:1,sessions:[
    session('5-03-cases','schema'),
    {...session('5-03-recompute','forward'),promptSha256:'b'.repeat(64),jsonSha256:snapshotDigest({expected:pair.expected})},
    {...session('5-03-recompute','reverse'),promptSha256:'c'.repeat(64),jsonSha256:snapshotDigest({expected:[...pair.expected].reverse()})}],
    coverage:{assignments,criteriaSha256:sha,fieldsSha256:snapshotDigest(fields),inputsSha256:snapshotDigest(['one','two']),
      sessions:[{...session('5-03-cases','coverage'),jsonSha256:snapshotDigest({coverage:assignments})}]}}
  second.caseReview=structuredClone(first.caseReview)
  delete second.repair.history[0].caseAudit
  first.taskCheck.results=pair.expected
  second.taskCheck.results=pair.expected
  const joined={...confirmationHistory(first,second,target,sha,undefined,pair),revision:second}
  assert(joined.reusedPreparation)
  assert.equal(joined.audit,undefined)
  assert.deepEqual(joined.history.map(run=>run.action),['initial','confirm','revise'])
  verifyReconfirmation(joined,final)
  for(const edit of [
    trial=>trial.caseReview.sessions[1].sessionId='changed',
    trial=>delete trial.caseReview.coverage,
    trial=>trial.taskCheck.results=[{n:1},{n:3}],
    trial=>trial.repair.history.at(-1).feedback=['n'],
  ]){
    const trial=structuredClone(second)
    edit(trial)
    assert.throws(()=>confirmationHistory(first,trial,target,sha,undefined,pair))
  }
  assert.throws(()=>verifyReconfirmation(joined,{...final,taskCheck:{...final.taskCheck,sessionId:'repaired'}}))
})

test('confirmation cannot reset the original budget, replace a disputed audit or detach a new draft',()=>{
  for (const edit of [
    (a,b)=>b.repair.history[0].caseAudit.status='disputed',
    (a,b)=>b.repair.history[0].differences=[],
    (a,b)=>b.repair.history[0].draftId=after,
    (a,b)=>b.repair.history[0].sessionId='compute',
    (a,b)=>b.repair.history[1].feedback=[{kind:'value',field:'n'}],
    a=>{a.repair.actualRechecks=9
      a.repair.history.push(...Array.from({length:9},(_,i)=>({
        action:'confirm',draftId:before,differences:[],sessionId:i===8?'run':'prior-'+i})))
      a.repair.history[0].sessionId='initial'},
  ]) {
    const {first,second}=reports()
    edit(first,second)
    assert.throws(()=>confirmationHistory(first,second,target,sha))
  }
})

test('fixed Skill confirmation preserves the named execution setting without sharing history or changing fresh defaults',async()=>{
  const current=Object.freeze({profile:'named',model:'deepseek-v4.1-flash'})
  const task=Object.freeze({...current,passed:true,loaded:[target],casesSha256:sha,results:[1,2],reasoningEffort:'high'})
  const launch=(row=task,config=current,request)=>confirmationEnvironment(row,target,sha,config,request)
  assert.deepEqual(launch(),{DSH_MED_CREATE_REASONING:'high'})
  assert.deepEqual(launch(task,current,'high'),launch())
  assert.throws(()=>launch(task,current,'off'),/conflicts/)
  assert.throws(()=>launch(task,current,'invalid'),/off or high/)
  assert.throws(()=>launch(task,{...current,profile:'other'}),/Profile/)
  assert.throws(()=>launch(task,{...current,model:'deepseek-v4-other'}),/same reviewed/)
  for(const row of [{passed:false},{invalidResponse:true},{ruleVerification:{}},{loaded:['other']},
    {casesSha256:'f'.repeat(64)},{reasoningEffort:'unknown'},{reasoningEffort:null}])
    assert.throws(()=>launch({...task,...row}))
  const legacy={...task,reasoningEffort:undefined}
  assert.deepEqual(launch(legacy),{DSH_MED_CREATE_REASONING:'off'})
  assert.deepEqual(launch(legacy,current,'high'),{DSH_MED_CREATE_REASONING:'high'})
  const other={...current,model:'other'}
  assert.deepEqual(launch({...legacy,...other},other),{})
  assert.throws(()=>launch({...task,...other},other),/DeepSeek V4/)
  // A verified migration of a prior failure can start a new repair. A
  // different model never silently inherits a request for high reasoning.
  assert.equal(fixedSkillReasoning(task,{...current,model:'deepseek-v4-new'}),'off')
  assert.equal(fixedSkillReasoning(task,other),undefined)
  const original=process.env.DSH_MED_CREATE_REASONING
  const patches=await Promise.all(Array.from({length:100},async(_,i)=>{
    const reasoningEffort=i%2?'off':'high'
    const patch=launch({...task,reasoningEffort})
    await Promise.resolve()
    assert.deepEqual(patch,{DSH_MED_CREATE_REASONING:reasoningEffort})
    return patch
  }))
  assert.equal(new Set(patches).size,100)
  assert.equal(process.env.DSH_MED_CREATE_REASONING,original)
})

test('a prior blind failure can transfer only within a recorded DSH deployment',()=>{
  const old={schemaVersion:1,runtime:'/opt/runner',home:'/opt/runner-home',profile:'named',model:'first',
    baseUrl:'https://example.org/v1',keyEnv:'TEST_KEY',maxTokens:2048,timeoutMs:10000}
  const current={...old,model:'next',maxTokens:4096,timeoutMs:30000}
  const task={profile:old.profile,model:old.model,passed:false}
  assert.equal(continuedAuditModel(task,old),undefined)
  assert.equal(continuedAuditModel(task,current,old),current.model)
  assert.throws(()=>continuedAuditModel(task,current))
  assert.throws(()=>continuedAuditModel({...task,passed:true},current,old))
  assert.throws(()=>continuedAuditModel({...task,profile:'other'},current,old))
  for(const change of [{runtime:'/other'},{home:'/elsewhere'},{profile:'other'},{keyEnv:'OTHER_KEY'},
    {baseUrl:'https://other.example.org/v1'},{model:'some-model'},{timeoutMs:-1}]){
    assert.throws(()=>continuedAuditModel(task,current,{...old,...change}))
    assert.throws(()=>continuedAuditModel(task,old,{...old,...change}))
  }
})

test('an independently observed field gap retains the prior child and charges the blind task exactly once',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'reconfirmation-'))
  t.after(()=>rm(dir,{force:true,recursive:true}))
  await mkdir(join(dir,'checks'))
  async function save(name,data){
    const bytes=typeof data==='string'?data:JSON.stringify(data)
    await writeFile(join(dir,name),bytes)
    return createHash('sha256').update(bytes).digest('hex')
  }
  const {first,second,final}=reports(),fields={n:'number。count'},inputs=['one','two']
  const pair={input:JSON.stringify(inputs.map(input=>({input,fields}))),expected:[{n:1},{n:2}]}
  const digest=await save('checks/'+target+'.cases.json',pair)
  const file=target+'-11111111-1111-1111-1111-111111111111.mjs'
  const script=await save('checks/'+file,'export {}')
  for(const r of [first,second,final])r.taskCheck.casesSha256=digest
  for(const r of [first,second])Object.assign(r.generated[0],{out:file,sha256:script})
  first.caseReview.casesSha256=second.repair.history[0].caseAudit.casesSha256=digest
  second.components=[{entryId:second.entryId}]
  second.review={digest:sha}
  const task={...final.taskCheck,passed:false,results:[{n:1},{n:3}],differences:['results[1].n'],
    mismatchKinds:['value'],feedback:[{field:'n',kind:'value'}],attempts:1}
  const stopped={kind:'create-checks',draftId:after,generated:[],buildArgs:[],taskCheck:task}
  await save('checks.output.json',first)
  await save('confirm.output.json',second)
  await save('reconfirm.output.json',stopped)
  const pending=await failedReconfirmation(dir,target,digest)
  const observedAt=42,remaining=pending.remaining
  await save('after-reconfirm.request.json',{...pending.review,remaining,observedAt})
  const assignments=[{id:1,fields:['n'],units:'overall',missing:[]},
    {id:2,fields:[],units:'uncovered',missing:['item names']}]
  const coverage={assignments,criteriaSha256:snapshotDigest([{id:1,text:'Count'},{id:2,text:'List item names'}]),
    fieldsSha256:snapshotDigest(fields),inputsSha256:snapshotDigest(inputs),
    sessions:[{...session('5-03-cases','coverage'),jsonSha256:snapshotDigest({coverage:assignments})}]}
  const audit={status:'unresolved',computations:0,issues:['coverage'],disputed:['n'],sessions:[],
    casesSha256:digest,sourceDraftId:after,coverage}
  const negative={...stopped,review:second.review,components:second.components,
    repair:{status:'no-progress',maxRounds:remaining,actualRechecks:0,reusedInitialSessionId:task.sessionId,
      history:[{draftId:after,sessionId:task.sessionId,action:'initial',differences:task.differences,
        mismatchKinds:task.mismatchKinds,attempts:1,observedAt,caseAudit:audit,proposals:[],rejections:[]}]}}
  const check=async report=>{
    await save('after-reconfirm.output.json',report)
    return reconfirmationCoverageGap(dir,target,digest)
  }
  const gap=await check(negative)
  assert.deepEqual(gap.first,second)
  assert.deepEqual(gap.pair,pair)
  assert.deepEqual(gap.history.map(r=>r.sessionId),['run','miss','repaired','new'])
  assert.equal(gap.lineage.length,3)
  for(const change of [
    r=>r.components=[],r=>r.entryId=second.entryId,r=>r.revised=true,r=>r.review.digest=digest,
    r=>r.taskCheck.feedback=[],r=>r.taskCheck.results[1].n=4,r=>r.repair.history[0].proposals.push({}),
    r=>r.repair.history[0].caseAudit.sourceDraftId=before,r=>r.repair.history[0].caseAudit.disputed=[],
    r=>r.repair.history[0].caseAudit.coverage.sessions[0].sessionId='new',
    r=>r.repair.history[0].caseAudit.coverage.inputsSha256=sha,
    r=>r.repair.history[0].caseAudit.coverage.assignments[1].missing=[],
  ]){
    const copy=structuredClone(negative)
    change(copy)
    await assert.rejects(check(copy))
  }
  await save('checks/'+file,'changed')
  await assert.rejects(check(negative))
})

test('a failed final blind run is charged once and can lead to a fresh independently confirmed child',()=>{
  const {first,second,final}=reports(),child='a-'+'3'.repeat(20)
  const pair={input:JSON.stringify([{input:'one',fields:{n:'number。count'}},{input:'two',fields:{n:'number。count'}}]),
    expected:[{n:1},{n:2}]}
  const joined={...confirmationHistory(first,second,target,sha),revision:second,proposal:first.caseReview}
  const task={...final.taskCheck,passed:false,results:[{n:1},{n:3}],differences:['results[1].n'],
    mismatchKinds:['value'],feedback:[{field:'n',kind:'value'}],attempts:1}
  const stopped={kind:'create-checks',draftId:second.draftId,generated:[],buildArgs:[],taskCheck:task}
  assert.deepEqual(failedBlindObservation(joined,stopped,pair,target,sha),task)
  assert.throws(()=>failedBlindObservation(joined,{...stopped,taskCheck:{...task,differences:['results[0].n']}},pair,target,sha))
  const remaining=remainingConfirmationRounds([...joined.history,task]),observedAt=42
  assert.equal(remaining,6)
  const pending={...joined,task,pair,remaining}
  const next=report(child,'repaired-again')
  const audit={status:'consistent',casesSha256:sha,sourceDraftId:before,
    sessions:[session('5-03-recompute','new-forward'),session('5-03-recompute','new-reverse')]}
  next.repair={status:'passed',maxRounds:remaining,actualRechecks:1,reusedInitialSessionId:task.sessionId,history:[
    {draftId:after,sessionId:task.sessionId,action:'initial',differences:task.differences,
      mismatchKinds:task.mismatchKinds,attempts:task.attempts,observedAt,caseAudit:audit},
    {draftId:child,sessionId:next.taskCheck.sessionId,action:'revise',differences:[]}
  ]}
  const continued={...continuedBlindHistory(pending,next,observedAt,target,sha),revision:next}
  assert.deepEqual(continued.history.map(h=>h.sessionId),['run','miss','repaired','new','repaired-again'])
  assert.deepEqual(continued.history.map(h=>h.action),['initial','confirm','revise','confirm','revise'])
  assert.deepEqual(continued.audit,audit)
  verifyReconfirmation(continued,report(child,'fresh'))
  assert.throws(()=>verifyReconfirmation(continued,report(child,'new')))
  const moved=structuredClone(next)
  moved.repair.reusedAuditModel=moved.taskCheck.model='new-model'
  for(const author of moved.repair.history[0].caseAudit.sessions)author.model='new-model'
  moved.repair.history[0].sessions=[{...session('5-04','rewrite'),model:'new-model'}]
  const current={...continuedBlindHistory(pending,moved,observedAt,target,sha),revision:moved}
  assert.deepEqual(current.history.map(run=>run.sessionId),continued.history.map(run=>run.sessionId))
  assert.equal(pending.task.model,'model')
  const confirmed=report(child,'independent-current')
  assert.throws(()=>verifyReconfirmation(current,confirmed))
  confirmed.taskCheck.model='new-model'
  verifyReconfirmation(current,confirmed)
  for(const edit of [
    r=>delete r.repair.reusedAuditModel,
    r=>r.repair.history[0].caseAudit.sessions[1].model='model',
    r=>r.repair.history[0].caseAudit.sessions[0].profile='other',
    r=>r.repair.history[0].sessions[0].model='model',
    r=>r.taskCheck.model='model',
  ]){
    const changed=structuredClone(moved);edit(changed)
    assert.throws(()=>continuedBlindHistory(pending,changed,observedAt,target,sha))
  }
  for(const edit of [
    r=>r.repair.reusedInitialSessionId='different',
    r=>r.repair.maxRounds=remaining+1,
    r=>r.repair.history[0].caseAudit.sessions[0].sessionId='forward',
    r=>r.repair.history[0].caseAudit.status='unresolved',
    r=>r.repair.history[0].observedAt=43,
    r=>r.repair.history[0].differences=[],
    r=>r.repair.history[1].action='confirm',
  ]){
    const changed=structuredClone(next);edit(changed)
    assert.throws(()=>continuedBlindHistory(pending,changed,observedAt,target,sha))
  }
})


test('a corrected Skill discovery can repeat only an incomplete blind load of the same reviewed artifact',()=>{
  const {second}=reports()
  second.components=[{id:target,entryId:second.entryId,status:'candidate'}]
  const joined={revision:second,history:Array.from({length:4},(_,i)=>({sessionId:'run-'+i})),maxRounds:4}
  const failed={kind:'create-checks',draftId:second.draftId,components:structuredClone(second.components),
    generated:[],buildArgs:[],interruptionKind:'skill-load',retryable:false,attempts:1}
  assert.doesNotThrow(()=>verifyConfirmationLoadFailure(joined,failed))
  for(const mutate of [x=>x.failed.interruptionKind='skill-scope',x=>x.failed.taskCheck={passed:false},
    x=>x.failed.draftId=before,x=>x.failed.components=[],x=>x.failed.generated=[{}],
    x=>x.failed.attempts=0,x=>x.failed.retryable=true,x=>x.joined.maxRounds=3]){
    const copy=structuredClone({joined,failed})
    mutate(copy)
    assert.throws(()=>verifyConfirmationLoadFailure(copy.joined,copy.failed))
  }
})

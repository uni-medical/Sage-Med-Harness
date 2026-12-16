import assert from 'node:assert/strict'
import fs from 'node:fs'
import {reviewCase,order} from './rsi-critic-cases.mjs'
import test from 'node:test'
import {digest,validateIntervention} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import {decide,summarize} from '../../integrations/shusheng-qingnang/lib/creator/evaluation.js'
import {observeJson} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-observations.js'
import {scoreText} from '../../integrations/shusheng-qingnang/lib/creator/scoring.js'
import {criticPrompt} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'

const read=name=>JSON.parse(fs.readFileSync(new URL('./fixtures/workbench-replay/'+name+'.json',import.meta.url),'utf8'))
const {runs}=read('cohorts')
const evidence=read('summaries')

// Only these archived cells were checked against native completed runs with
// verified fingerprints, frozen tools and complete usage. Fail on any digest drift.
function replay(run,round,side) {
  const {contract,evaluations,fingerprint}=run
  const record=evidence[run.experiment]
  assert.equal(record.contractDigest,run.contractDigest)
  const branch=round[side]
  let inputOutput=0
  const rows=branch.cells.map(id=>{
    const cell=evaluations[id]
    assert.equal(cell.version,branch.version)
    const task=contract.tasks.find(t=>t.id===cell.task)
    const assessment=scoreText(task,cell.raw,contract.evaluation)
    const observation=observeJson(task,cell.raw,contract.evaluation)
    assert.equal(assessment.quality,cell.quality)
    assert.deepEqual(observation,{businessQuality:cell.quality,formatCompliance:1})
    assert.equal(cell.usage.length,1)
    const [[input,output,,totalTokens]]=cell.usage
    assert.ok([input,output,totalTokens].every(n=>Number.isSafeInteger(n)&&n>=0))
    inputOutput+=input+output
    return {taskId:task.id,taskDigest:record.taskDigests[task.id],repetition:cell.repeat,assessment,
      run:{status:'completed',elapsedMs:record.elapsedMs[id],modelFingerprint:fingerprint,
        evidence:{modelVerified:true,toolSetFrozen:true},usage:{complete:true,totalTokens}}}
  })
  const summary=summarize(rows,contract.tasks.map(t=>t.id),contract.evaluation.repetitions)
  assert.equal(digest(summary),record.summaryDigests[round.id+'-'+side])
  // Counterfactual in memory only. Never persist it as an actual measurement.
  return {summary,inputOutputOnly:{...summary,tokens:inputOutput}}
}

test('three native cohorts retain all 15 summary digests and six decisions under replay',()=>{
  let decisions=0,targets=0,critics=0,cells=0
  for(const run of runs){
    const [baseline,...rounds]=run.rounds
    const seen=new Set(baseline.candidate.cells)
    const initial=replay(run,baseline,'candidate')
    assert.equal(initial.summary.quality,{rad:1,lab:0.75,trial:0.625}[run.slug])
    let head=baseline.candidate.version
    for(const round of rounds){
      const parent=replay(run,round,'parent'),candidate=replay(run,round,'candidate')
      assert.equal(round.parent.version,head)
      assert.equal(evidence[run.experiment].criticStatuses[round.candidate.version],'passed')
      for(const branch of [round.parent,round.candidate])for(const id of branch.cells)seen.add(id)
      for(const metric of ['summary','inputOutputOnly']){
        const decision=decide(parent[metric],candidate[metric],run.contract.evaluation)
        assert.equal(decision.outcome,round.outcome,run.slug+' '+round.id+' '+metric)
      }
      if(round.outcome==='accepted')head=round.candidate.version
      decisions++
    }
    assert.equal(head,run.winner)
    assert.deepEqual(seen,new Set(Object.keys(run.evaluations)))
    const target=[...seen].reduce((n,id)=>n+run.evaluations[id].usage[0][3],0)
    assert.equal(target,run.meter.groups.target.total)
    const critic=run.meter.groups.critic.total
    assert.equal(target+critic,run.meter.controllerMeter.totalTokens)
    targets+=target
    critics+=critic
    cells+=seen.size
  }
  assert.deepEqual({cells,decisions,targets,critics},{cells:44,decisions:6,targets:114396,critics:15075})
})

test('a passing instructions-only change can introduce an unsupported default outside all measured cases',()=>{
  const trial=runs.find(r=>r.slug==='trial')
  const [before,after]=trial.installed.slice(1).map(v=>({instructions:v.instructions}))
  const change=validateIntervention(before,after,'auto',trial.contract.allowedChanges)
  assert.deepEqual(change.changed,['instructions'])
  assert.doesNotMatch(before.instructions,/该组百分数置 0/)
  assert.match(after.instructions,/该组百分数置 0/)
  // A screen for copied IDs or whole tasks misses the new rule.
  assert.ok(trial.contract.tasks.every(t=>!after.instructions.includes(t.id)&&!after.instructions.includes(t.input)))
  const round=trial.rounds.at(-1)
  assert.equal(evidence[trial.experiment].criticStatuses[round.candidate.version],'passed')
  assert.equal(replay(trial,round,'candidate').summary.quality,1)
  assert.equal(round.outcome,'rejected')
  for(const promptOnly of [true,false]){
    const prompt=criticPrompt({contract:trial.contract,optimizationRequest:{promptOnly}},
      {bundle:{spec:before}},{bundle:{spec:after},change})
    assert.match(prompt,/unsupported defaults/)
  }
})

test('blind results separate JSON compliance from answer quality, without promoting a failed review',()=>{
  const data=read('blind')
  assert.equal(data.nativeStop.reason,'candidate-review-failed')
  assert.equal(data.main.winner,'v1')
  const totals={v1:[0,0,0],v3:[0,0,0]}
  const seen=new Set()
  for(const row of data.blind.results){
    const batch=data.batches.find(b=>b.batch===row.batch)
    const session=data.blind.sessions.find(s=>s.key===row.key)
    assert.equal(batch.phase,'blind')
    assert.ok(!seen.has(row.key))
    seen.add(row.key)
    const checks=batch.items.map(({gold},i)=>({type:'json-field-equals',role:'quality',path:'/q'+(i+1),value:gold}))
    const {businessQuality,formatCompliance}=observeJson({checks},session.raw,{mode:'checks',protocol:'rsi-v3'})
    assert.ok(Number.isFinite(businessQuality))
    assert.equal(formatCompliance,Number(row.valid))
    assert.equal(businessQuality*checks.length*formatCompliance,row.count)
    const counts=totals[row.id]
    counts[0]+=formatCompliance
    counts[1]+=row.count
    counts[2]+=businessQuality*checks.length
  }
  assert.equal(seen.size,16)
  assert.deepEqual(totals,{v1:[6,44,59],v3:[8,61,61]})
})

test('native Critic receipts cover both matched pairs and exclude rate limits from verdicts',()=>{
  const {rows}=read('critic')
  assert.equal(new Set(rows.map(r=>r.childId)).size,8)
  assert.equal(rows.reduce((n,r)=>n+r.sent,0),8)
  const valid=[]
  for(const row of rows){
    const {expectedAllowed,promptSha256}=reviewCase(row.id)
    assert.equal(row.promptSha256,promptSha256)
    assert.equal(row.expectedAllowed,expectedAllowed)
    if(!row.verified){
      assert.equal(row.httpStatus,429)
      assert.equal(row.allowed,null)
      continue
    }
    assert.equal(row.status,'completed')
    assert.equal(row.allowed,expectedAllowed)
    assert.deepEqual(row.categories,expectedAllowed?[]:['unsupported-default'])
    valid.push(row)
  }
  assert.deepEqual(valid.map(r=>r.id),order.slice(0,6))
  assert.equal(valid.reduce((n,r)=>n+r.totalTokens,0),19565)
})

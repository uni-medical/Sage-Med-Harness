import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {digest} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import {summarize} from '../../integrations/shusheng-qingnang/lib/creator/evaluation.js'
import {experimentUsage,publicAttempt} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import {aggregateUsage,observeResources,observeJson,observeAttempt} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-observations.js'
import {scoreText} from '../../integrations/shusheng-qingnang/lib/creator/scoring.js'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import {modelReceipt} from '../../integrations/shusheng-qingnang/lib/creator/tools.js'

const evaluation={protocol:'rsi-v3',mode:'checks',strictJson:true,repetitions:2}
const task={id:'t1',checks:[
  {type:'json-field-equals',path:'/label',role:'quality',value:'private'},
  {type:'json-number',path:'/count',role:'quality',value:3,absoluteTolerance:0.1},
  {type:'json-field-equals',path:'/stamp',role:'gate',value:'required'}
]}
const raw='{"label":"private","count":3.01,"stamp":"required"}'
const fence='```json\n'+raw+'\n```'
test('typed answer scores are independent of fences, JSON gates and strict acceptance',()=>{
  const read=text=>observeJson(task,text,evaluation)
  assert.deepEqual(read(raw),{formatCompliance:1,businessQuality:1})
  assert.deepEqual(read(fence),{formatCompliance:0,businessQuality:1})
  assert.deepEqual(read('Result\n'+fence),read(fence))
  assert.deepEqual(read('{"count":3}'),{formatCompliance:1,businessQuality:0.5})
  assert.deepEqual(read('{}'),{formatCompliance:1,businessQuality:0})
  assert.deepEqual(read(fence+'\n'+fence),{formatCompliance:0,businessQuality:null})
  assert.deepEqual(read('{"count":1e999}'),{formatCompliance:0,businessQuality:null})
  assert.equal(read('  '),null)
  assert.equal(observeJson(task,raw,{...evaluation,mode:'rubric'}),null)
  assert.equal(observeJson({checks:[{type:'contains',value:'x'}]},raw,evaluation),null)
  assert.equal(scoreText(task,fence,evaluation).valid,false)
  assert.equal(scoreText(task,fence,{...evaluation,strictJson:false}).valid,true)
  assert.equal(scoreText(task,'{"count":3}',evaluation).valid,false)
})

test('replay archived native answers with matching frozen contracts and no inferred empty answer',()=>{
  const trace=name=>JSON.parse(fs.readFileSync(new URL('./fixtures/workbench-replay/'+name+'.json',import.meta.url),'utf8'))
  const original=trace('ledger')
  let cells=0
  for(const record of [original,trace('ledger-autonomous')]){
    assert.equal(record.contractDigest,original.contractDigest)
    for(const result of record.results??record.comparisons) for(const cell of result.candidate.measurements){
      const observed=observeJson(original.contract.tasks[0],cell.raw,original.contract.evaluation)
      if(!cell.raw?.trim()){assert.equal(observed,null);continue}
      assert.equal(observed.businessQuality,cell.score)
      assert.equal(observed.formatCompliance,Number(cell.strictJSON??cell.strictJson))
      cells++
    }
  }
  assert.equal(cells,11)
})

const makeRows=()=>[0,1].map(repetition=>({taskId:'t1',taskDigest:'task',repetition,assessmentStatus:'completed',
  assessment:{valid:true,quality:0.25},run:{status:'completed',elapsedMs:10,modelFingerprint:'fp',
    evidence:{toolSetFrozen:true,modelVerified:true},usage:{complete:true,totalTokens:50}}}))
test('frozen pre-P3 summary remains byte-compatible and a failed baseline remains repairable',()=>{
  const candidate=makeRows()
  const candidateSummary=summarize(candidate,['t1'],2)
  // Locked before adding observations. Do not update this hash to mask a change in recovery semantics.
  assert.equal(digest(candidateSummary),'7fa4fd430f50b25ccb24c13d6cd78225aa62d6d6d86a098c6cf178b36be69241')
  const baseline={kind:'baseline',status:'completed',candidateId:'v1',candidate,candidateSummary,decision:{outcome:'baseline',accepted:false},
    mcpSchemaCheck:{valid:true},frozenDocuments:{candidate:'doc'},modelSnapshot:{fingerprint:'fp'}}
  const e={mode:'optimize',baseline,contract:{tasks:[task],evaluation,patience:2},versions:[{id:'v1',parentId:null,change:{kind:'initial'}}]}
  const service=Object.create(CreatorService.prototype)
  assert.equal(service.comparisonParent(e).id,'v1')
  candidate[0].jsonObservation=observeJson(task,fence,evaluation)
  candidate[1].jsonObservation=observeJson(task,raw,evaluation)
  baseline.observations=observeAttempt(baseline,e.contract)
  assert.equal(service.comparisonParent(e).id,'v1')
  candidate[0].assessment.quality=0.75
  assert.equal(service.comparisonParent(e),null)
})

test('partial observations never report a perfect aggregate and private fields stay private',()=>{
  const candidate=makeRows(),contract={tasks:[task],evaluation}
  const attempt={candidate,candidateSummary:summarize(candidate,['t1'],2)}
  candidate[0].jsonObservation={...observeJson(task,raw,evaluation),debug:'private'}
  const partial=observeAttempt(attempt,contract).candidate
  assert.equal(partial.observedJsonCells,1)
  assert.equal(partial.businessQuality,null)
  assert.equal(partial.formatCompliance,null)
  candidate[1].jsonObservation=observeJson(task,fence,evaluation)
  attempt.observations=observeAttempt(attempt,contract)
  attempt.observations.candidate.resources.internal='private'
  const view=publicAttempt(attempt,contract)
  assert.ok(!JSON.stringify(view).includes('private'))
  const compact=modelReceipt({action:'evaluate'},{attempt:view})
  assert.equal(compact.attempt.observations.candidate.formatCompliance,0.5)
  assert.equal(compact.attempt.observations.candidate.businessQuality,1)
  assert.equal(view.candidateSummary.quality,0.25)
})

const usage={complete:true,inputTokens:10,outputTokens:5,cacheReadTokens:3,cacheWriteTokens:2,reasoningTokens:2,totalTokens:20,cost:0.125,currency:'USD'}
const run=()=>({usage:{...usage},elapsedMs:10})
test('costs require actual amounts in one currency and counters have independent coverage',()=>{
  const full=aggregateUsage([usage,usage])
  assert.equal(full.cost,0.25)
  assert.equal(full.currency,'USD')
  assert.equal(full.totalTokens,40)
  assert.equal(full.inputTokens,20)
  assert.equal(full.outputTokens,10)
  assert.equal(full.cacheReadTokens,6)
  assert.equal(full.cacheWriteTokens,4)
  for(const override of [{currency:'CNY'},{currency:null},{cost:null},{cost:-1},{cost:Infinity}]){
    assert.equal(aggregateUsage([usage,{...usage,...override}]).cost,null)
  }
  const partial=aggregateUsage([usage,{...usage,cacheWriteTokens:null}])
  assert.equal(partial.cacheWriteTokens,null)
  assert.equal(partial.totalTokens,40)
  assert.equal(aggregateUsage([{...usage,cost:0}]).cost,0)
  assert.equal(observeResources([{usage:{...usage,complete:false}}]).cost,null)
})

test('experiment metering counts direct repair time, empty retry, rejected Critic and reviews exactly once',()=>{
  const repair={usage:{...usage,totalTokens:40},elapsedMs:20,directUsage:usage,directElapsedMs:10}
  const retry={usage:{...usage,totalTokens:40},elapsedMs:20,emptyAnswerRetry:{usage,secondUsage:usage}}
  const exp={baseline:{candidate:[{run:run()}]},versions:[{critic:{status:'blocked',run:run()}}],
    attempts:[{parent:[{run:run()}],reusedBaselineParent:'base',candidate:[{run:retry},{run:repair,review:run(),reviewRetries:[run()]}]}]}
  const result=experimentUsage(exp)
  const {byRole,...all}=result.observations
  assert.equal(result.totalTokens,140)
  assert.equal(all.totalTokens,140)
  assert.equal(all.elapsedMs,70)
  assert.equal(all.cost,0.875)
  assert.equal(byRole.target.totalTokens,80)
  assert.equal(byRole.critic.totalTokens,20)
  assert.equal(byRole.reviewer.totalTokens,40)
  delete repair.directElapsedMs
  assert.equal(experimentUsage(exp).observations.elapsedMs,null)
})

test('role subtotals stay provisional during execution and price rounding is display-only',()=>{
  const source=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  const detail={}
  const render=vm.runInNewContext(source.slice(source.indexOf('const resourceDetails ='),source.indexOf('const attemptEvidenceText ='))+';resourceDetails',{
    detail,uiText:key=>key,h:(_tag,_props,...children)=>children.flat(Infinity).join('|')
  })
  const row=cost=>({run:{usage:{...usage,cost},elapsedMs:1}})
  const e={operation:{status:'running'},baseline:{candidate:[row(0.1),row(0.2)]},
    versions:[{critic:{run:row(0).run}}]}
  detail.usage=experimentUsage(e)
  const observation=detail.usage.observations
  const pending=render('Total',observation)
  assert.equal(observation.cost,null)
  assert.equal(observation.byRole.target.cost,0.1+0.2)
  assert.match(pending,/用量记录不完整.*报告费用\|未报告.*任务执行 · 局部汇总.*0\.3 USD.*候选审查 · 局部汇总.*0 USD/)
  assert.doesNotMatch(pending,/00000004|轨迹诊断/)
  e.operation.status='completed'
  detail.usage=experimentUsage(e)
  const settled=render('Total',detail.usage.observations)
  assert.doesNotMatch(settled,/局部汇总|用量记录不完整/)
  assert.match(settled,/报告费用\|0\.3 USD/)
  e.baseline.candidate[0].run.usage.complete=false
  detail.usage=experimentUsage(e)
  const missing=render('Total',detail.usage.observations)
  assert.match(missing,/任务执行 · 用量记录不完整.*候选审查 · 局部汇总/)
  assert.doesNotMatch(missing,/任务执行 · 局部汇总/)
  assert.match(render('Tiny',{runs:1,cost:1e-9,currency:'USD'}),/0\.000000001 USD/)
})

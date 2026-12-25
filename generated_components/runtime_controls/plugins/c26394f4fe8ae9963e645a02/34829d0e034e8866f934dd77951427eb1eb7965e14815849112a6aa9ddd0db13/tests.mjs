// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initRun, consumeSubmit, recordMetric, finish, checkBudget, advanceTime, validateStepOutput, chatOfOutput, stepPrompt } from './index.mjs';

export async function runtimeCheck(ctx, a) {
  const stes = ['Data Exploration', 'Training'];
  const r = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'c' + crypto.randomUUID(), name: 'medOrchRun', arguments: JSON.stringify({ steps: stes, maxIterations: 1 }) }], signal: new AbortController().signal });
  a.ok(r);
  const start = r.results[0].result
  a.equal(start.isError,false,start.error?.message)
  a.ok(start.value.runId)
  a.deepEqual(start.value.steps,stes)
  const submit=async (output)=>{
    const id='submit-'+crypto.randomUUID()
    const batch=await ctx.tools.execute({calls:[{type:'tool-call',id,name:'medOrchSubmitStepResult',
      arguments:JSON.stringify({runId:start.value.runId,output})}],signal:new AbortController().signal})
    const hit=batch.results.find(row=>row.callId===id)
    a.ok(hit);a.equal(hit.result.isError,false,hit.result.error?.message)
    return hit.result.value
  }
  const retry=await submit({})
  a.equal(retry.accepted,false)
  a.equal(retry.stepIndex,0)
  a.ok(retry.validationErrors.length)
  const next=await submit({statistics:{count:4},featureAnalysis:'columns',insights:['complete']})
  a.equal(next.accepted,true)
  a.equal(next.stepIndex,1)
  a.equal(JSON.parse(next.next).validatedOutputs[0].output.statistics.count,4)
}
test('positive',()=>{
  const s=initRun('one',['Data Splitting','Training'],{maxIterations:2})
  assert.equal(consumeSubmit(s,{submitted:true,output:{}}).event,'retry')
  assert.match(stepPrompt(s.steps[0],s,s.feedback,chatOfOutput(s)),/trainingPath/)
  assert.equal(s.stepIndex,0)
  assert.deepEqual(chatOfOutput(s),[])
  const paths={trainingPath:'train.json',validationPath:'val.json'}
  assert.equal(consumeSubmit(s,{submitted:true,output:paths}).event,'advance')
  assert.equal(chatOfOutput(s).length,1)
  assert.equal(consumeSubmit(s,{submitted:true,output:{summary:'a',scriptPath:'x',artefactsPath:'y'}}).event,'iteration-complete')
  assert.equal(recordMetric(s,0.8).event,'new-iteration')
  assert.equal(chatOfOutput(s).length,0)
  consumeSubmit(s,{submitted:true,output:paths})
  consumeSubmit(s,{submitted:true,output:{summary:'b',scriptPath:'u',artefactsPath:'v'}})
  const last=recordMetric(s,0.5)
  assert.equal(last.fallbackIter,1)
  assert.equal(last.output[1].summary,'a')
})
test('negative',()=>{
  assert.throws(()=>initRun('bad',[1],{}))
  const s=initRun('no',['Example'],{maxStepRetries:0})
  assert.equal(recordMetric(s,1).event,'ignore')
  const r=consumeSubmit(s,{submitted:false})
  assert.equal(r.event,'terminate')
  assert.equal(r.output,null)
  assert.equal(s.stepIndex,0)
  assert.equal(consumeSubmit(s,{submitted:true,output:{}}).event,'ignore')
  assert.equal(validateStepOutput('Training',[]).ok,false)
  assert.equal(finish(s,'again').event,'ignore')
  const timed=initRun('time',['Example'],{maxTimeMs:100,maxIterations:3})
  consumeSubmit(timed,{submitted:true,output:{value:'previous'}})
  recordMetric(timed,1)
  advanceTime(timed,100)
  assert.ok(checkBudget(timed))
  assert.equal(consumeSubmit(timed,{submitted:true,output:{}}).output[0].value,'previous')
})

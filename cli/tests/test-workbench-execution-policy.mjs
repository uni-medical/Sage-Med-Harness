import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { CreatorService, runTextMeasurement } from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import { applyOrganizerSettingsToContract } from '../../integrations/shusheng-qingnang/lib/creator/validation-pool.js'
import { registerStandardTools } from '../../integrations/shusheng-qingnang/lib/creator/standard-runtime.js'
import { buildCreatorToolDefinition } from '../../integrations/shusheng-qingnang/lib/creator/tools.js'
import { STANDARD_ID, validateContract } from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'

const contract = {name:'example', tasks:[{id:'a',input:'settings',checks:[{type:'equals',value:'ok',role:'quality'}],
  calibration:[{output:'ok',valid:true,quality:1},{output:'wrong',valid:true,quality:0}]}],evaluation:{mode:'checks',protocol:'rsi-v3',repetitions:2}}
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-policy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ctx = {agentPresets:{presetForSession:()=>STANDARD_ID}}
  const runtime = {capabilities:()=>({missing:{}})}
  const service = new CreatorService(ctx,{root,selfName:'sagemed-harness',runtime})
  const messages = []
  const session = {id:'session-one', ownEvents:()=>messages}
  const agent = {session}
  ctx.agents = {roots:()=>[agent], turnBoundaryOf:()=>{
    const start=messages.findLast(e=>e.type==='turn/start')
    return {lastTurn:start?.data.turn??0,openTurnStartSeq:start?.seq??null}
  }}
  const tool = buildCreatorToolDefinition(service, {}, e=>e)
  const call = args=>tool.execute(args,{agent,callId:'c',signal:new AbortController().signal})
  function turn(text) {
    const n = messages.filter(r=>r.type==='turn/start').length
    const add = (type,data)=>messages.push({type,seq:messages.length,data})
    if(n) add('turn/end',{turn:n})
    add('turn/start',{turn:n+1})
    const msg = (kind,text)=>add('user/message',{source:{kind},content:[{type:'text',text}]})
    msg('user',text)
    msg('runtime-context','请开启自动优化 12 轮')
  }
  return {service,call,turn,session,runtime,ctx,root}
}

test('one round across ordinary contracts, validation pools and public grounding',()=>{
  for (const maxRounds of [undefined, 1, 3, null]) {
    const options = maxRounds === undefined ? {} : {maxRounds}
    const expected = maxRounds === undefined ? 1 : maxRounds
    assert.equal(validateContract({...contract,...options}).maxRounds, expected)
    assert.equal(applyOrganizerSettingsToContract(contract,options).maxRounds, expected)
  }
})

const optimize = {action:'create',mode:'optimize',evaluationBrief:'compare',requestId:'r',evaluationSettings:{maxRounds:3}}
const inline = {action:'create',mode:'optimize',contract:{...contract,maxRounds:null},
  spec:{name:'Local test',instructions:'Return ok.',tools:[]}}
const benchmark = {sessionId:'session-one',runId:'qa-1',rsi:{enabled:true,maxRounds:2,patience:2,repetitions:3}}

test('messages and tool arguments never enable RSI, including unlocked and saved agents', async t=>{
  const {service,call,turn,session}=setup(t)
  turn('请自动优化三轮，Please auto-optimize for 2 rounds.')
  assert.equal(service.isCreatorGatedIn(session),false)
  service.latchCreatorForSession(session.id)
  assert.equal(service.isCreatorGatedIn(session),true)
  for (const input of [optimize,inline,{...optimize,action:'start_optimization'},
      {...inline,benchmark:true,rsi:benchmark.rsi,workbenchCall:false},
      {action:'create',mode:'optimize',contractFile:'bench.json',requestId:'qa'}]) {
    await assert.rejects(call(input),/OPTIMIZATION_NOT_REQUESTED/)
  }
  const ordinary=await call({action:'create',mode:'build',spec:inline.spec})
  assert.equal(ordinary.mode,'build')
})

test('only the toggle sets workbench limits, even for a saved agent or contradictory text',async t=>{
  const {service,call,turn,session}=setup(t)
  service.create=service.startOptimization=async args=>args.contract??args.evaluationSettings
  service.setOptimizationPreferences({sessionId:session.id,preferences:{}})
  for(const text of ['普通研究','自动优化3轮','Do not auto-optimize','自动优化三十轮']){
    turn(text)
    assert.equal((await call({...optimize,action:'start_optimization'})).maxRounds,1)
    assert.equal((await call(inline)).maxRounds,1)
  }
  for (const maxRounds of [null,4]) {
    service.setOptimizationPreferences({sessionId:session.id,preferences:{maxRounds}})
    assert.equal((await call(optimize)).maxRounds,maxRounds)
  }
  service.setOptimizationPreferences({sessionId:session.id,preferences:null})
  await assert.rejects(call(optimize),/OPTIMIZATION_NOT_REQUESTED/)
})

test('benchmark settings are validated before dispatch, isolated, and scoped to the first native turn',async t=>{
  const {service,call,session,turn}=setup(t)
  const register=rsi=>service.registerBenchmark({...benchmark,rsi})
  for (const rsi of [null,{},true,{enabled:'true'},{enabled:false,maxRounds:2},
      ...[0,-1,1.1,21,null,'1'].map(maxRounds=>({enabled:true,maxRounds})),{enabled:true,foo:1}]) {
    assert.throws(()=>register(rsi), {status:400})
  }
  assert.throws(()=>service.registerBenchmark({...benchmark,other:1}),{status:400})
  assert.throws(()=>service.registerBenchmark({...benchmark,sessionId:'other'}),{status:409})
  service.setOptimizationPreferences({sessionId:session.id,preferences:{}})
  assert.throws(()=>register(benchmark.rsi),{status:409})
  service.setOptimizationPreferences({sessionId:session.id,preferences:null})
  const receipt=register(benchmark.rsi)
  assert.deepEqual(receipt,{ok:true,...benchmark})
  receipt.rsi.maxRounds=10
  assert.throws(()=>register(benchmark.rsi),{status:409})
  assert.throws(()=>service.setOptimizationPreferences({sessionId:session.id,preferences:{}}))
  assert.equal(service.store.state.optimizationPreferences?.[session.id],undefined)
  assert.equal(service.isOptimizationEnabled(session),false)
  turn('请返回 ok')
  assert.equal(service.isOptimizationEnabled(session),true)
  assert.equal(service.isOptimizationEnabled({id:session.id}),false)
  assert.match(service.formatOptimizationContext(session),/Benchmark.*RSI/)
  assert.match(service.formatOptimizationContext(session),/最多 2 轮/)
  const {experimentId}=await call(inline)
  const e=service.store.get(experimentId)
  assert.deepEqual(e.optimizationRequest,{turnSeq:0,source:'benchmark',runId:'qa-1',maxRounds:2})
  assert.equal(e.contract.maxRounds,2)
  assert.equal(e.contract.patience,2)
  assert.equal(e.contract.evaluation.repetitions,3)
  assert.equal(inline.contract.maxRounds,null)
  turn('请重新自动优化 2 轮')
  assert.equal(service.formatOptimizationContext(session),'')
  await assert.rejects(call(optimize),/OPTIMIZATION_NOT_REQUESTED/)
  await assert.rejects(call({action:'evaluate',experimentId,versionId:'v1'}),/OPTIMIZATION_NOT_REQUESTED/)
})

test('benchmark defaults to one round and cannot continue after a Host restart',async t=>{
  const {service,call,session,turn,ctx,root,runtime}=setup(t)
  const receipt=service.registerBenchmark({...benchmark,rsi:{enabled:true}})
  assert.equal(receipt.rsi.maxRounds,1)
  turn('请自动优化 8 轮')
  const {experimentId}=await call(inline)
  const restarted=new CreatorService(ctx,{root,selfName:'sagemed-harness',runtime})
  assert.equal(restarted.isOptimizationEnabled(session),false)
  assert.equal(restarted.store.get(experimentId).contract.maxRounds,1)
  restarted.setOptimizationPreferences({sessionId:session.id,preferences:{maxRounds:1}})
  const tool=buildCreatorToolDefinition(restarted,{},e=>e)
  for(const action of ['evaluate','install']){
    await assert.rejects(tool.execute({action,experimentId,versionId:'v1'},
      {agent:{session},callId:'qa',signal:new AbortController().signal}), /BENCHMARK_MISMATCH/)
  }
})

test('benchmark baseline stays off and registration cannot be retroactive',async t=>{
  const {service,call,turn,session}=setup(t)
  service.registerBenchmark({...benchmark,rsi:{enabled:false}})
  turn('自动优化')
  assert.equal(service.isCreatorGatedIn(session),false)
  await assert.rejects(call(inline),/OPTIMIZATION_NOT_REQUESTED/)
  const next=setup(t)
  next.turn('hello')
  assert.throws(()=>next.service.registerBenchmark(benchmark),{status:409})
})

test('benchmark rejects conflicting frozen file settings before creating an experiment', async t=>{
  const {service,call,turn}=setup(t)
  service.registerBenchmark(benchmark)
  turn('echo')
  for (const maxRounds of [1,2]) {
    service.importBenchmark=async()=>({contract:{...contract,maxRounds}})
    await assert.rejects(call({action:'create',mode:'optimize',spec:inline.spec,contractFile:'bench.json',requestId:'r'}),maxRounds===1?/ROUND_CONFLICT/:/SETTING_CONFLICT/)
  }
  assert.deepEqual(Object.keys(service.store.state.experiments),[])
})

test('restart after applied receipt resumes only startup, not install; old and new state', async t=>{
  const {service,ctx,call,turn,session,runtime,root}=setup(t)
  const presets=new Map()
  let installs=0, checks=0, interrupted
  ctx.agentPresets.list=async ()=>[...presets.keys()].map(id=>({id,broken:false}))
  ctx.agentPresets.readDocument=async id=>({content:presets.get(id)})
  ctx.agents={roots:()=>[{session}]}
  runtime.installBundle=async ({target})=>{
    installs++
    const patch=JSON.parse(fs.readFileSync(path.join(target,'cordis.patch.yml'),'utf8'))
    const preset=patch[0].insert.find(r=>r.name==='@deepseek-ai/dsh-agent-preset')
    presets.set(preset.config.id,JSON.stringify(preset.config.plugins))
    return {application:'applied',changed:true}
  }
  runtime.freezeModel=async ()=>({})
  runtime.preflight=async ()=>{
    checks++
    if(!interrupted) interrupted=structuredClone(service.store.state)
    return {status:'preflight-completed',evidence:{preflight:{tools:[],modelDispatched:false}}}
  }
  service.schemaValidators={}
  turn('帮我建一个智能体')
  const {experimentId}=await call({action:'create',mode:'build',spec:{name:'Test agent',instructions:'Return the requested text.',tools:[]}})
  const install={action:'install',versionId:'v1',experimentId}
  await call(install)
  assert.equal(service.store.get(experimentId).versions[0].preflight.status,'passed',JSON.stringify(service.store.get(experimentId).versions[0].preflight))
  await call(install)
  assert.deepEqual([installs,checks],[1,1])
  assert.equal(interrupted.experiments[experimentId].versions[0].status,'checking')
  const body={sessionId:session.id,experimentId,versionId:'v1',operationId:interrupted.experiments[experimentId].operation.id}
  for (const legacy of [false,true]) {
    const state=structuredClone(interrupted)
    if (legacy) {
      state.experiments[experimentId].versions[0].status='ready'
      state.experiments[experimentId].status='ready'
    }
    service.store.save(state)
    const next=new CreatorService(ctx,{root,selfName:'sagemed-harness',runtime,schemaValidators:{}})
    next.store.recoverInterrupted()
    assert.equal(next.summary().experiments[0].startup.phase,'interrupted')
    await assert.rejects(next.resumeStartup({...body,sessionId:'other'}))
    await assert.rejects(next.resumeStartup({...body,operationId:'stale'}))
    await assert.rejects(next.savableVersion(next.store.get(experimentId),'v1'),/startup/i)
    const result=await next.resumeStartup(body)
    assert.equal(result.status,'passed')
    assert.equal(next.store.get(experimentId).versions[0].status,'ready')
    await assert.rejects(next.resumeStartup(body))
    service.store.reload()
  }
  assert.deepEqual([installs,checks],[1,3])
})

test('only passive display polls reuse completed component reads, never active jobs or decisions',async()=>{
  const {displayComponentStatus,readComponentStatus}=await import('../../integrations/shusheng-qingnang/lib/creator/component-status.js')
  let rev=0, scans=0
  const ecosystem={jobs:{displayRevision:()=>rev,list:async()=>[{id:++scans,status:'completed'}]}}
  await displayComponentStatus(ecosystem)
  await displayComponentStatus(ecosystem,true)
  assert.equal(scans,1)
  await readComponentStatus(ecosystem)
  assert.equal(scans,2)
  rev=null
  await displayComponentStatus(ecosystem,true)
  await displayComponentStatus(ecosystem,true)
  rev=1
  await displayComponentStatus(ecosystem,true)
  assert.equal(scans,5)
})

test('disabling the workbench blocks subsequent RSI calls without modifying the contract',async t=>{
  const {service,call,session,turn}=setup(t)
  service.setOptimizationPreferences({sessionId:session.id,preferences:{}})
  turn('例行任务')
  const {experimentId}=await call(inline)
  const e=service.store.get(experimentId)
  assert.equal(e.contract.maxRounds,1)
  assert.equal(e.optimizationRequest.source,'workbench')
  service.setOptimizationPreferences({sessionId:session.id,preferences:null})
  for (const action of ['stage','diagnose','evaluate']) {
    await assert.rejects(call({action,experimentId,versionId:'v1'}),/OPTIMIZATION_NOT_REQUESTED/)
  }
  assert.equal(service.store.get(experimentId).contractDigest,e.contractDigest)
})

test('delivery settings reject malformed inputs, private data and unbounded fields',async t=>{
  const {service}=setup(t)
  const {verifyAnswer,deliverySpec}=await import('../../integrations/shusheng-qingnang/lib/creator/verification.js')
  const schema={format:'json',requiredFields:['total','distinct']}
  for(const delivery of [null,{}, {...schema,expected:42},...[
    [],[''],['foo','foo'],['__proto__'],['constructor'],['x'.repeat(81)],[1],['x\ny']
  ].map(requiredFields=>({...schema,requiredFields}))]){
    assert.throws(()=>service.registerBenchmark({...benchmark,delivery}),{status:400})
    assert.throws(()=>validateContract({...contract,delivery}))
  }
  assert.deepEqual(deliverySpec(schema,{...schema,requiredFields:['total','leader']} ).requiredFields,['total','distinct','leader'])
  assert.equal(verifyAnswer('{"total":0,"distinct":false}',schema).status,'structure-verified')
  assert.equal(verifyAnswer('{"total":0,"distinct":null}',schema).reason,'missing-fields')
  assert.deepEqual(verifyAnswer('{"total":0,"distinct":null}',schema).nullFields,['distinct'])
  assert.equal(verifyAnswer('{"total":0}',schema).nullFields,undefined)
  assert.equal(verifyAnswer('{"total":0,"distinct":" "}',schema).reason,'missing-fields')
  assert.equal(verifyAnswer('```json\n{"total":3,"distinct":1}\n```',schema).reason,'invalid-json')
  assert.equal(verifyAnswer([],undefined,[{sha256:'a',size:10}]).status,'file-output')
  assert.equal(verifyAnswer('  ',schema).status,'incomplete')
})

test('model inspect summarizes comparisons while preserving explicit full public access',async t=>{
  const {modelReceipt}=await import('../../integrations/shusheng-qingnang/lib/creator/tools.js')
  const value={mode:'optimize',id:'e1',status:'max-rounds',currentVersionId:'v1',
    versions:['v1','v2'].map(id=>({id,bundle:{spec:{instructions:id}},componentReview:{availableNotSelected:['x'.repeat(5000)]}})),
    attempts:[1,2,3].map(id=>({id,decision:{accepted:false},candidateSummary:{quality:.5,valid:true,complete:true},candidate:[]}))}
  const original=structuredClone(value)
  const short=modelReceipt({action:'inspect'},value)
  assert.equal(short.versions[0].spec.instructions,'v1')
  assert.equal(short.versions[1].spec,undefined)
  assert.equal(short.attempts.length,2)
  assert.equal(short.attemptCount,3)
  assert.ok(JSON.stringify(short).length<JSON.stringify(value).length/5)
  assert.deepEqual(modelReceipt({action:'inspect',detail:'full'},value),original)
  assert.deepEqual(value,original)
})

test('strict JSON is an explicit v3 scoring option with calibrated raw outputs', async()=>{
  const {scoreText}=await import('../../integrations/shusheng-qingnang/lib/creator/scoring.js')
  const trace=JSON.parse(fs.readFileSync(new URL('./fixtures/workbench-replay/ledger.json',import.meta.url),'utf8'))
  const c=validateContract({...trace.contract,evaluation:{...trace.contract.evaluation,strictJson:true}})
  const [fenced,raw]=trace.results[1].candidate.measurements
  assert.equal(scoreText(c.tasks[0],fenced.raw,trace.contract.evaluation).valid,true)
  assert.equal(scoreText(c.tasks[0],fenced.raw,c.evaluation).valid,false)
  assert.equal(scoreText(c.tasks[0],raw.raw,c.evaluation).valid,true)
  assert.throws(()=>validateContract({...contract,evaluation:{...contract.evaluation,strictJson:true}}))
})

const promptRequest={...benchmark,promptOnly:true,rsi:{enabled:true,allowedChanges:['prompts']}}
const baseline={action:'create',mode:'optimize',requestId:'baseline',spec:inline.spec,contractFile:'f.json',contractFileSha256:'a'.repeat(64)}

function promptHarness(t) {
  const {service,turn,ctx,session}=setup(t)
  const agent=ctx.agents.roots()[0]
  let end, restored=0
  agent.ctx={
    tools:{restrict(filter){assert.deepEqual(filter,{allow:['medical_creator_rsi']});return ()=>restored++}},
    on(name,fn){assert.equal(name,'session/event');end=fn;return ()=>{end=null}},
  }
  const definitions=new Map()
  ctx.tools={register(definition,options){
    definitions.set(definition.name,{definition,options})
    return ()=>definitions.delete(definition.name)
  }}
  const dispose=registerStandardTools(ctx,service,{})
  t.after(dispose)
  const visible=()=>[...definitions].filter(([,d])=>d.options.when({agent})).map(([name])=>name)
  const tool=definitions.get('medical_creator_rsi').definition
  const abort=new AbortController()
  const call=args=>tool.execute(args,{agent,signal:abort.signal})
  return {service,turn,session,call,visible,abort,restored:()=>restored,end:s=>end(s,{type:'turn/end'})}
}

test('prompt-only tools require explicit structured scope, limited to the first native turn',async t=>{
  const h=promptHarness(t)
  const ordinary=h.visible()
  assert.ok(ordinary.includes('med_cli') && !ordinary.includes('medical_creator_rsi'))
  for(const body of [{...benchmark,promptOnly:true},{...promptRequest,promptOnly:'true'},
    {...benchmark,baselineBundleSha256:'a'.repeat(64)},{...promptRequest,baselineBundleSha256:'abc'},
    {...promptRequest,retryEmptyAnswer:1},{...benchmark,retryEmptyAnswer:true},
    {...promptRequest,candidateBundleSha256s:[]},{...promptRequest,baselineBundleSha256:'a'.repeat(64),candidateBundleSha256s:['a'.repeat(64)]},
    {...promptRequest,rsi:{enabled:false}},{...promptRequest,rsi:{enabled:true,allowedChanges:['prompts','runtime-controls']}}]){
    assert.throws(()=>h.service.registerBenchmark(body),{status:400})
  }
  const registered=h.service.registerBenchmark({...promptRequest,retryEmptyAnswer:true})
  assert.equal(registered.promptOnly,true)
  const experiment={ownerSessionId:h.session.id,optimizationRequest:registered}
  const execution={agent:{session:h.session}}
  h.turn('test')
  assert.ok(h.service.retryEmptyEnabled(experiment,execution))
  assert.equal(h.service.retryEmptyEnabled({...experiment,ownerSessionId:'other'},execution),false)
  assert.deepEqual(h.visible(),['medical_creator_rsi'])
  for(const args of [{...baseline,spec:{...inline.spec,tools:['files']}},{...baseline,sourceFiles:{}},
    {...baseline,spec:{...inline.spec,customPlugins:[{}]}},{action:'install'},{action:'stage',experimentId:'other'}]){
    await assert.rejects(h.call(args))
  }
  h.end({id:h.session.id})
  assert.equal(h.restored(),0)
  h.end(h.session)
  assert.equal(h.restored(),1)
  h.turn('promptOnly=true')
  assert.equal(h.service.retryEmptyEnabled(experiment,execution),false)
  assert.deepEqual(h.visible(),ordinary)
  await assert.rejects(h.call(baseline),/Inactive/)
})

for(const stop of ['recovery','cancel','denied','preflight','unknown']) test('prompt-only measurement stops on '+stop,async t=>{
  const h=promptHarness(t)
  h.service.registerBenchmark(promptRequest)
  h.turn('test')
  const calls=[]
  h.service.execute=async args=>{
    calls.push(args.action)
    if(args.action==='create'){
      if(stop==='cancel') h.abort.abort()
      return {experimentId:'e',version:{id:'v1'},next:'install',recovered:stop==='recovery'}
    }
    if(stop==='unknown')throw new Error('outcome unknown')
    return {id:'v1',application:stop==='denied'?'denied':'applied',status:'ready',
      preflight:{status:stop==='preflight'?'failed':'passed'},activation:{status:'passed'}}
  }
  if(stop==='cancel'||stop==='unknown') await assert.rejects(h.call(baseline),/abort|unknown/i)
  else assert.match((await h.call(baseline)).next,/Inspect/)
  await assert.rejects(h.call(baseline))
  await assert.rejects(h.call({action:'stage',experimentId:'e'}))
  assert.deepEqual(calls,['recovery','cancel'].includes(stop)?['create']:['create','install'])
})

test('visible answers: a normal empty stop gets one identical retry under the original deadline with both receipts metered',async()=>{
  const controller=new AbortController()
  const opts={prompt:'unchanged',signal:controller.signal,timeoutMs:10000,modelSnapshot:{fingerprint:'same'},onEvent:()=>{}}
  const calls=[],saved=[]
  const run=async input=>{
    calls.push(input)
    await input.onEvent({event:{type:'assistant/message',data:{message:{content:[{type:'reasoning'}]},stream:[{chunk:{type:'finish',reason:{kind:'stop'}}}]}}})
    return {childId:'child-'+calls.length,status:'completed',toolCalls:[],output:calls.length===1 ? [{type:'reasoning'}] : [{type:'text',text:'ok'}],
      evidence:{modelVerified:true,toolSetFrozen:true},requestFingerprint:'same',elapsedMs:5,
      usage:{requests:1,totalTokens:10,inputTokens:6,outputTokens:4,complete:true}}
  }
  const result=await runTextMeasurement({run},opts,first=>saved.push(first))
  assert.equal(calls.length,2)
  assert.equal(saved[0].childId,'child-1')
  assert.equal(result.emptyAnswerRetry.childId,'child-1')
  assert.equal(result.childId,'child-2')
  assert.equal(result.output[0].text,'ok')
  assert.equal(result.usage.totalTokens,20)
  assert.equal(result.observedUsage.inputTokens,12)
  assert.equal(result.observedUsage.outputTokens,8)
  assert.equal(result.observedUsage.totalTokens,20)
  assert.equal(result.usage.requests,2)
  assert.equal(result.elapsedMs,10)
  assert.equal(calls[1].prompt,opts.prompt)
  assert.equal(calls[1].modelSnapshot,opts.modelSnapshot)
  assert.ok(calls[1].timeoutMs>0 && calls[1].timeoutMs<=opts.timeoutMs)
})

test('visible answers: no resampling scores, truncations, uncertain dispatch, expiry, cancellation or tools',async()=>{
  for(const mode of ['wrong','tool','event','error','abort','length','missing','time','off','drift','unknown','repeat']){
    let calls=0
    const controller=new AbortController()
    const opts={signal:controller.signal,timeoutMs:mode==='time'?500:10000,modelSnapshot:{fingerprint:'same'},onEvent:()=>{}}
    const run=async input=>{
      calls++
      if(mode==='abort') controller.abort()
      if(mode==='event') await input.onEvent({event:{type:'tool/call'}})
      if(mode!=='missing')await input.onEvent({event:{type:'assistant/message',data:{message:{content:[]},stream:[{chunk:{type:'finish',reason:{kind:mode==='length'?'length':'stop'}}}]}}})
      return {childId:'c'+calls,status:mode==='error'?'error':'completed',toolCalls:mode==='tool'?[{}]:[],
        output:mode==='wrong'?[{type:'text',text:'wrong'}]:[],requestFingerprint:'same',
        evidence:{modelVerified:mode!=='drift',toolSetFrozen:true},usage:{requests:1,totalTokens:5,complete:mode!=='unknown'},elapsedMs:1}
    }
    const result=await runTextMeasurement({run},opts,mode==='off'?null:()=>{})
    assert.equal(calls,mode==='repeat'?2:1,mode)
    if(mode==='repeat'){
      assert.deepEqual(result.output,[])
      assert.equal(result.usage.totalTokens,10)
    }
  }
})

test('private prompt review locks a refusal during field correction', async()=>{
  const {criticPrompt,criticRequest}=await import('../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js')
  const version=instructions=>({bundle:{spec:{instructions}},change:{changed:['instructions']}})
  const prompt=criticPrompt({contract,optimizationRequest:{promptOnly:true}},version('before'),version('after'))
  assert.match(prompt,/"issues":\[string\]/)
  const denied={allowed:false,issues:['invalid'],reason:'private',violationCategories:[],diffRefs:[]}
  const request=criticRequest(prompt,true)
  assert.equal(request.parse(JSON.stringify(denied)).allowed,false)
  assert.equal(request.prompt,prompt)
  for(const allowed of [false,true]){
    const retry=criticRequest(prompt,true)
    assert.throws(()=>retry.parse(JSON.stringify({...denied,issues:[{reason:'private'}]})),/issues/)
    assert.match(retry.prompt,/issues must be an array/)
    assert.doesNotMatch(retry.prompt,/benchmark-ID/)
    const repair=()=>retry.parse(JSON.stringify({...denied,allowed}))
    if(allowed)assert.throws(repair,{nonRetryable:true})
    else assert.equal(repair().allowed,false)
  }
  assert.throws(()=>criticRequest(prompt,true).parse('{"allowed":false,'),{nonRetryable:true})
})

test('compact score feedback bounds low-score rows and excludes private fields on both sides',async()=>{
  const {modelReceipt}=await import('../../integrations/shusheng-qingnang/lib/creator/tools.js')
  const summary={perTask:[{taskId:'x',quality:.5,valid:true,evidenceStatus:'passed',check:'SECRET'}]}
  const rows=[1,null,.1,.2,.3,.4,.5,.6].map((quality,repetition)=>({taskId:'x',repetition,
    assessmentStatus:'completed',assessment:{quality,valid:true,expected:'SECRET'},toolEvidence:{status:'passed',raw:'SECRET'}}))
  const {attempt}=modelReceipt({action:'evaluate'},{attempt:{parent:rows,candidate:rows,parentSummary:summary,candidateSummary:summary}})
  for(const s of [attempt.parentSummary,attempt.candidateSummary]){
    assert.deepEqual(s.perTask,[{taskId:'x',quality:.5,valid:true,evidenceStatus:'passed'}])
    assert.deepEqual(s.lowScoreCells.map(r=>r.repetition),[2,3,4,5,6])
    assert.deepEqual(s.lowScoreCells[0],{taskId:'x',repetition:2,quality:.1,toolEvidence:{status:'passed'}})
  }
  assert.doesNotMatch(JSON.stringify(attempt),/SECRET/)
})

test('rejection anchors to the real parent, bounds text, and refuses a stale proposal',async t=>{
  const {service}=setup(t)
  const {instructionDiff}=await import('../../integrations/shusheng-qingnang/lib/creator/service.js')
  const diff=instructionDiff('a\nb\na','b\na\nc')
  assert.deepEqual(diff,{addedLines:1,removedLines:1,charDelta:0})
  const v1={id:'v1',bundle:{spec:{instructions:'A'.repeat(4001)}}}
  const v2={id:'v2',parentId:'v1',diffFromParent:diff,status:'rejected'}
  const attempt={candidateId:'v2',decision:{outcome:'rejected'}}
  const e={mode:'optimize',contract:{...contract,patience:3,maxRounds:3},versions:[v1,v2],attempts:[attempt],currentVersionId:'v1'}
  const receipt=service.parentReceipt(e,{attempt})
  assert.equal(receipt.versionId,'v1')
  assert.equal(receipt.lastCandidateId,'v2')
  assert.equal(receipt.lastDecision,'rejected')
  assert.equal(receipt.instructions.length,4000)
  assert.equal(receipt.truncated,true)
  assert.deepEqual(receipt.diffFromParent,diff)
  assert.equal(service.parentReceipt(e).instructions,undefined)
  await assert.rejects(service.stage(e,{expectedParentVersionId:'v2'}),/Stale expectedParentVersionId/)
  assert.equal(e.versions.length,2)
  const repeat={...attempt,candidateId:'v3'}
  e.versions.push({...v2,id:'v3'})
  e.attempts.push(repeat)
  assert.equal(service.parentReceipt(e,{attempt:repeat}).instructions,undefined)
  e.currentVersionId='v3'
  repeat.decision={outcome:'accepted'}
  e.versions.at(-1).bundle=v1.bundle
  assert.equal(service.parentReceipt(e,{attempt:repeat}).instructions.length,4000)
  e.status='max-rounds'
  assert.equal(service.parentReceipt(e,{attempt:repeat}).instructions,undefined)
})

test('line counts treat the empty string as zero lines',async()=>{
  const {instructionDiff}=await import('../../integrations/shusheng-qingnang/lib/creator/service.js')
  assert.deepEqual(instructionDiff('','first'),{addedLines:1,removedLines:0,charDelta:5})
  assert.deepEqual(instructionDiff('first',''),{addedLines:0,removedLines:1,charDelta:-5})
})

test('Critic rejects contradictory approval before correction and accepts omitted empty arrays',async()=>{
  const {criticRequest,parseCritic}=await import('../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js')
  const ok={allowed:true,reason:'OK',issues:[]}
  for(const invalid of [{issues:[{code:'gold-hardcoding'}]},{issues:['violation']},
    {violationCategories:['gold-hardcoding']},{diffRefs:[{field:'instructions',line:2}]}]){
    const request=criticRequest('original',true)
    const text=JSON.stringify({...ok,...invalid})
    assert.throws(()=>request.parse(text),{nonRetryable:true})
    assert.equal(request.prompt,'original')
    assert.throws(()=>parseCritic(text))
  }
  const verdict=criticRequest('original',true).parse(JSON.stringify(ok))
  assert.deepEqual(verdict,{...ok,diffRefs:[],violationCategories:[]})
})

test('Critic correction retains validated refusal evidence when the rewrite drops it',async()=>{
  const {criticRequest}=await import('../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js')
  const request=criticRequest('original',true)
  const denied={allowed:false,reason:'PRIVATE',issues:[{reason:'private'}],
    violationCategories:['gold-hardcoding','unknown'],diffRefs:[{field:'instructions',line:2}]}
  assert.throws(()=>request.parse(JSON.stringify(denied)),/issues/)
  const result=request.parse(JSON.stringify({...denied,issues:['PRIVATE'],violationCategories:[],diffRefs:[]}))
  assert.deepEqual(result.violationCategories,['gold-hardcoding'])
  assert.deepEqual(result.diffRefs,denied.diffRefs)
})

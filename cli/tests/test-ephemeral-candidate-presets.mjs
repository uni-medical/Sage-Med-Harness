import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import vm from 'node:vm'
import {createHash} from 'node:crypto'
import {taskDiagnostics} from '../../integrations/shusheng-qingnang/lib/creator/diagnostics.js'
import {prepareFixture,prepareMcpFixture} from './prepared-skill-fixture.mjs'
import {createNativeRuntime} from '../../integrations/shusheng-qingnang/lib/creator/native-runtime.js'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import {buildCreatorToolDefinition,promptBenchmarkTool} from '../../integrations/shusheng-qingnang/lib/creator/tools.js'
import {CREATOR_ID,REVIEWER_ID,STANDARD_ID} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import {verifyBundle} from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import {isEphemeralCandidateEligible,matchesPresetTools} from '../../integrations/shusheng-qingnang/lib/creator/ephemeral-presets.js'

const spec={name:'Format',instructions:'Format the answer.',tools:[]}
const contract={
  name:'format-test',maxRounds:2,patience:2,timeoutMs:null,
  evaluation:{protocol:'rsi-v3',mode:'checks',repetitions:2,qualityFloor:null,minGain:0.01,acceptancePolicy:'quality-first'},
  tasks:[{id:'t1',input:'Return JSON answer.',files:{},outputFile:null,
    checks:[{type:'json-field-equals',path:'/answer',value:'ok',role:'quality'}],
    calibration:[{output:'{"answer":"ok"}',valid:true,quality:1},{output:'{"answer":"other"}',valid:true,quality:0}]}]
}
async function harness(t,options={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'p2-'))
  const presets=new Map(), events=[], agent={session:{id:'test-owner'}}
  const startupTools=(skillLock,mcpLock,builtinLock)=>[
    ...(builtinLock?.allowed.filter(name=>!['apply_patch','read_image'].includes(name))??[]).map(name=>({name,schemaFingerprint:'4'.repeat(64)})),
    ...(skillLock?[{name:'skill',schemaFingerprint:'1'.repeat(64)}]:[]),
    ...(mcpLock?[{name:'medical_mcp_connect',schemaFingerprint:'2'.repeat(64)}]:[])
  ]
  const registry={
    async register(p) {
      assert.ok(!presets.has(p.id))
      events.push(['register',p.id]); presets.set(p.id,p)
      return async()=>{assert.ok(presets.delete(p.id));events.push(['release',p.id])}
    },
    async list(){return [...presets.values()].map(({id})=>({id,broken:options.broken}))},
    async readDocument(id){return {agentPreset:id,content:JSON.stringify(options.override??presets.get(id).plugins)}}
  }
  // Keep the real checkpoint, dispatch and one-use compensation logic. Only
  // the external manager, user decision and model are simulated.
  const manager={
    async installBundle(target) {
      events.push(['manager',target])
      if(options.unknown)throw new Error('interrupted')
      const patch=JSON.parse(fs.readFileSync(path.join(target,'cordis.patch.yml'),'utf8'))
      const {config}=patch.flatMap(p=>p.insert??[]).find(p=>p.name==='@deepseek-ai/dsh-agent-preset')
      presets.set(config.id,config)
      await options.afterManager?.()
      return {application:options.application??'applied',changed:options.changed??true}
    },
    async cancelInstall(){},
    async setBundleEnabled(name,enabled){
      assert.equal(enabled,false)
      events.push(['quarantine',name])
      if(options.disableError) throw new Error('disable interrupted')
      const target=events.findLast(([key])=>key==='manager')[1]
      assert.equal(name,JSON.parse(fs.readFileSync(path.join(target,'package.json'),'utf8')).name)
      const patch=JSON.parse(fs.readFileSync(path.join(target,'cordis.patch.yml'),'utf8'))
      const {config}=patch.flatMap(p=>p.insert??[]).find(p=>p.name==='@deepseek-ai/dsh-agent-preset')
      assert.ok(presets.delete(config.id))
      return {application:'applied'}
    }
  }
  const native=createNativeRuntime({agents:{get:()=>agent},pluginManager:manager,
    approval:{async request(input){events.push(['approval',input.toolName]);return options.approvalDecision}},
    sandboxPolicy:{resolve:()=>({mode:'workspace-write'})}},{
    createUserMessage:input=>({...input,id:'save-marker',role:'user'}),
    async approveEscalation(_,exec){
      assert.equal(exec.agent,agent)
      assert.equal(exec.toolName,'plugin_manager')
      if (options.approvalDecision && await exec.approver.request(exec)!=='allowed-once') throw Error('native denial')
      await options.onApproval?.(exec)
      if(options.deny)throw new Error('denied')
    }
  })
  const runtime={
    capabilities:()=>({missing:{}}),
    executionWorkspace:async()=>root,
    freezeModel:async()=>({schemaVersion:1,instanceId:'one',environmentRevision:0,config:{provider:'mock',model:'mock',maxTokens:4096},fingerprint:'fp'}),
    async installBundle(args){
      events.push(['install',args.target])
      await options.beforeApproval?.()
      return native.installBundle(args)
    },
    quarantineBundle:native.quarantineBundle,
    async preflight({presetId,requireEmptyTools,skillLock,mcpLock,builtinLock}){
      assert.ok((requireEmptyTools || skillLock || mcpLock || builtinLock) && presets.has(presetId))
      events.push(['preflight',presetId])
      if(options.startupError)throw Object.assign(new Error('unexpected tool'),{code:'TOOL_SET_DRIFT'})
      const toolSet=options.tools??startupTools(skillLock,mcpLock,builtinLock)
      return {status:'preflight-completed',toolCalls:[],evidence:{presetId,toolSetFrozen:true,toolSet,
        skillBindingsVerified:!!skillLock,preflight:{tools:toolSet.map(({name})=>({name,parameters:{type:'object'}})),modelDispatched:false}}}
    },
    async run({presetId,requireEmptyTools,skillLock,mcpLock,builtinLock,modelSnapshot,executionMode,prompt:input,onEvent}) {
      if (executionMode==='task') options.onTask?.(input)
      const review=presetId===REVIEWER_ID
      if (!review) assert.ok((requireEmptyTools || skillLock || mcpLock || builtinLock) && presets.has(presetId))
      const prompt=presets.get(presetId)?.plugins[0].config.prefix
      events.push([review?'review':'run',presetId,prompt,presets.size])
      const text=review?JSON.stringify(options.review?.(input)??{allowed:true,reason:'Bounded change.',issues:[],violationCategories:[],publicFeedback:''}):
        executionMode==='task'?options.taskAnswer??prompt:options.answer??'{"answer":"ok"}'
      const inputTokens=prompt?.includes('Check formatting 1.')?50:100
      const toolCalls=executionMode==='task'&&options.taskCalls?options.taskCalls({skillLock,onEvent}):options.targetCalls??[]
      return {status:'completed',output:[{type:'text',text}],toolCalls,elapsedMs:120,
        modelFingerprint:'fp',requestFingerprint:modelSnapshot.fingerprint,
        usage:{inputTokens,outputTokens:50,totalTokens:inputTokens+50,requests:1,reportedRequests:1,reportedMessages:1,complete:true,auxiliaryRequests:0,source:'llm/stream',cacheReadTokens:0,cacheWriteTokens:0,reasoningTokens:0,cost:null,currency:null},
        evidence:{presetId,modelVerified:true,toolSetFrozen:true,skillBindingsVerified:!!skillLock,toolSet:options.runTools??startupTools(skillLock,mcpLock,builtinLock),toolContractVerified:true,executionMode}}
    }
  }
  const open=()=>new CreatorService({agentPresets:registry,agents:{roots:()=>[agent]}},{root,runtime,hostSignal:options.hostSignal,parseYaml:JSON.parse,schemaValidators:{assertObjectJsonSchema(){},assertSupportedJsonSchema(){}},builtinValidationPoolPath:null,publicGrounderFetch:null})
  let service=open()
  const restart=async()=>{
    service.store.close()
    await service.temporary.dispose()
    service=open()
    service.store.recoverInterrupted()
    return service
  }
  t.after(async()=>{await service.temporary.dispose();service.store.close();fs.rmSync(root,{recursive:true,force:true})})
  const exec={agent}
  if(options.workbench){registry.presetForSession=()=>CREATOR_ID;exec.workbenchCall=true}
  if(options.auto){
    service.ctx.agents.turnBoundaryOf=()=>({lastTurn:1,openTurnStartSeq:0})
    service.setOptimizationPreferences({sessionId:agent.session.id,preferences:{maxRounds:1}})
  }
  let fixture
  if(options.preparedSkill){
    fixture=await prepareFixture(root)
    t.after(()=>fs.rmSync(fixture.home,{recursive:true,force:true}))
    if(options.sibling)fs.mkdirSync(path.join(path.dirname(path.dirname(fixture.manifest)),'unselected'))
    if(options.preparedSkill!=='stage')options.spec=fixture.spec
  }
  let mcp
  if(options.mcp){
    mcp=await prepareMcpFixture(root,options.transport)
    t.after(()=>fs.rmSync(mcp.home,{recursive:true,force:true}))
    const base=options.spec??spec
    if(!options.stageMcp)options.spec={...base,entries:[...(base.entries??[]),{id:mcp.entryId}],mcps:[{entryId:mcp.entryId,operationId:mcp.operationId}]}
    service.resolveMcpCatalogAudit=async()=>options.mcp==='absent'?null:{verified:true,risk:options.mcp,revision:'a'.repeat(40)}
  }
  let benchmark,renderBenchmark,created
  if (options.promptOnly) {
    const boundary={lastTurn:0,openTurnStartSeq:null}
    agent.ctx={tools:{restrict:()=>()=>{}},on:()=>()=>{}}
    registry.presetForSession=()=>STANDARD_ID
    service.ctx.agents.turnBoundaryOf=()=>boundary
    const allowedChanges=['prompts']
    const benchmarkContract=options.contract??contract
    const bytes=Buffer.from(JSON.stringify({...benchmarkContract,allowedChanges}))
    service.registerBenchmark({sessionId:agent.session.id,runId:'save-mid-run',promptOnly:true,
      rsi:{enabled:true,maxRounds:benchmarkContract.maxRounds,allowedChanges}})
    Object.assign(boundary,{lastTurn:1,openTurnStartSeq:0})
    const creator=buildCreatorToolDefinition(service,null,execution=>({...execution,readMaterial:async()=>bytes}))
    const tool=promptBenchmarkTool(creator,service)
    benchmark=args=>tool.execute(args,exec)
    renderBenchmark=(args,value)=>JSON.parse(tool.output.render(args,value)[0].text)
    created=await benchmark({action:'create',mode:'optimize',requestId:'baseline',spec,
      contractFile:'contract.json',contractFileSha256:createHash('sha256').update(bytes).digest('hex')})
    assert.equal(created.currentVersionId,'v1')
  } else {
    created=await service.execute({action:'create',...options.build?{mode:'build'}:{mode:'optimize',contract:options.contract??contract},spec:options.spec??spec},exec)
  }
  const {experimentId}=created
  const read=()=>service.store.get(experimentId)
  const act=(action,versionId,extra={})=>service.execute({action,experimentId,...versionId?{versionId}:{},...extra},exec)
  const measure=async versionId=>{
    await act('install',versionId)
    assert.equal(presets.size,0)
    assert.equal(read().versions.at(-1).preflight?.status,'passed',JSON.stringify(read().versions.at(-1).preflight))
    const res=await act('evaluate',versionId)
    assert.equal(presets.size,0)
    assert.equal(res.attempt?.status,'completed',JSON.stringify(res.critic??res.attempt?.decision))
    return res
  }
  return {presets,service,read,registry,act,measure,root,events,experimentId,restart,benchmark,renderBenchmark,fixture,mcp}
}

test('only explicit pure prompts qualify, including after normalization',async t=>{
  assert.ok(isEphemeralCandidateEligible(spec))
  for (const change of [{tools:undefined},{tools:['web']},{entries:['a']},{bindings:[{}]},{mcps:[{}]},{skills:[{}]},{clis:[{}]},
    {files:{x:'a'}},{composition:{}},{runtime:{}},{artifactChecks:[{}]},{dependencies:{x:'1'}},{toolConfigs:{x:{}}},
    {customPlugins:[{}]},{externalServices:[{}]},{future:true}]) assert.equal(isEphemeralCandidateEligible({...spec,...change}),false)
  const {read}=await harness(t,{spec:{...spec,tools:['files']}})
  assert.ok(fs.existsSync(read().versions[0].bundle.directory))
  const build=await harness(t,{build:true})
  assert.ok(fs.existsSync(build.read().versions[0].bundle.directory))
})

for(const preparedSkill of [false,true]) test('workbench builds a scoped child without auto-install and saves the exact tried version, skill='+preparedSkill,async t=>{
  const h=await harness(t,{build:true,workbench:true,preparedSkill})
  const v=h.read().versions[0]
  assert.equal(v.ephemeral,true)
  assert.equal(v.promptPlan.build,true)
  assert.equal(h.read().mode,'build')
  assert.equal(h.read().attempts.length,0)
  assert.equal(h.presets.size,0)
  await assert.rejects(h.act('publish','v1'),/usable version/)
  await h.act('install','v1')
  assert.equal(h.read().versions[0].preflight.status,'passed')
  const run=await h.act('run_task','v1',{requestId:'test-child',task:{input:'Repeat the instruction.'}})
  assert.equal(run.status,'completed',JSON.stringify(run.error))
  assert.equal(h.presets.size,0)
  assert.equal(h.events.filter(([k])=>k==='manager').length,0)
  assert.equal((await h.service.inspectLibrary(h.experimentId)).versionAvailability[0].requiresInstall,true)
  const request={experimentId:h.experimentId,versionId:'v1',expectedBundleDigest:v.bundle.digest}
  await assert.rejects(h.service.saveLibraryVersion({...request,expectedBundleDigest:'stale'}),/Version changed/)
  const saved=await h.service.saveLibraryVersion(request)
  assert.equal(saved.evidence,'task-run-completed')
  assert.equal(h.read().versions[0].status,'ready')
  assert.equal(h.read().versions[0].bundle.digest,v.bundle.digest)
  assert.equal(h.events.filter(([k])=>k==='manager').length,1)
  assert.equal((await h.service.saveLibraryVersion(request)).presetId,saved.presetId)
  assert.equal(h.events.filter(([k])=>k==='manager').length,1)
  assert.equal(h.read().versions[0].bundle.spec.skills?.length??0,preparedSkill?1:0)
  assert.equal((await h.act('run_task','v1',{requestId:'reuse-child',task:{input:'Repeat the instruction.'}})).status,'completed')
})

test('blocked Profile writes resume once, in order, or leave on cancellation without blocking independent local work',async t=>{
  const h=await harness(t,{build:true,workbench:true})
  const {service}=h
  const finish=await service.presetAccess('evaluate','read','one')
  const stop=new AbortController()
  const pending=service.presetAccess('install','write','two',stop.signal)
  const reader=service.presetAccess('run_task','read','three')
  assert.deepEqual(service.summary({polling:true}).presetWaits,[{sessionId:'two',presetMode:'write'},{sessionId:'three',presetMode:'read'}])
  const release=service.acquireOperationLock('stage',{scopeKey:'exp:four'})
  release()
  stop.abort()
  await assert.rejects(pending,{name:'AbortError'})
  const other=await reader
  assert.equal(service.presetReaders.size,2)
  const one=service.presetAccess('install','write','two')
  const two=service.presetAccess('save','write','three')
  finish()
  assert.equal(service.presetWriter,null)
  other()
  const endOne=await one
  assert.equal(service.presetWriter.action,'install')
  endOne()
  const endTwo=await two
  assert.equal(service.presetWriter.action,'save')
  endTwo()
  assert.equal(service.presetWriter,null)
  assert.deepEqual(service.presetQueue,[])
})

test('only saving a different draft can overlap an isolated task, even when the task omits versionId',async t=>{
  const h=await harness(t,{build:true,workbench:true})
  const {service,experimentId}=h
  await h.act('install','v1')
  const started=Promise.withResolvers(),resume=Promise.withResolvers()
  const run=service.runtime.run
  service.runtime.run=async args=>{started.resolve();await resume.promise;return run(args)}
  const first=h.act('run_task',null,{requestId:'hold',task:{input:'Check totals'}})
  await Promise.race([started.promise,first.then(()=>assert.fail('child did not run'))])
  try {
    assert.throws(()=>service.acquireOperationLock('install',{presetMode:'write'}),{code:'CREATOR_BUSY'})
    assert.throws(()=>service.acquireOperationLock('save',{presetMode:'write',scope:{experimentId}}),{code:'CREATOR_BUSY'})
    const finish=await service.presetAccess('save','write','other',undefined,{experimentId:'other'})
    assert.equal(service.presetReaders.size,1)
    finish()
    const done=await service.presetAccess('evaluate','read','pair')
    assert.throws(()=>service.acquireOperationLock('save',{presetMode:'write',scope:{experimentId:'other'}}),{code:'CREATOR_BUSY'})
    done()
  } finally {resume.resolve()}
  assert.equal((await first).status,'completed')
  assert.equal(service.presetReaders.size+service.presetQueue.length,0)
})

test('staged workbench MCP drafts switch to a verified temporary plan on explicit install without replaying a prior dispatch',async t=>{
  const h=await harness(t,{mcp:'amber',transport:{python:true,started:'unverified'},build:true})
  const {service,experimentId}=h
  const original=h.read().versions[0]
  assert.ok(original.bundle.directory)
  const exec={agent:{session:{id:'test-owner'}},workbenchCall:true}
  h.registry.presetForSession=()=>CREATOR_ID
  const attempted=h.read()
  attempted.operation={kind:'install',status:'outcome-unknown'}
  await service.reuseStagedDraft(attempted,attempted.versions[0],exec)
  assert.ok(!attempted.versions[0].ephemeral)
  const finish=await service.presetAccess('evaluate','read','other')
  try {
    const result=await service.execute({action:'install',experimentId,versionId:'v1'},exec)
    assert.equal(result.application,'temporary')
    assert.equal(h.read().versions[0].bundle.digest,original.bundle.digest)
    assert.ok(!h.events.some(([k])=>k==='manager'))
  } finally {finish()}
  await service.saveLibraryVersion({experimentId,versionId:'v1',expectedBundleDigest:original.bundle.digest})
  assert.equal(h.events.filter(([k])=>k==='manager').length,1)
})

test('an approval never locks another session and a queued save can commit between evaluation cells',async t=>{
  const approval=Promise.withResolvers(),approve=Promise.withResolvers()
  const h=await harness(t,{build:true,workbench:true,onApproval:()=>{approval.resolve();return approve.promise}})
  const {service}=h
  await h.act('install','v1')
  const request=await h.act('publish','v1')
  const saving=service.resolveSave(request.id,'confirm')
  await approval.promise
  assert.equal(service.presetWriter,null)
  const exec={agent:{session:{id:'second'}}}
  const created=await service.execute({action:'create',mode:'optimize',contract,spec},exec)
  const ids={experimentId:created.experimentId,versionId:'v1'}
  await service.execute({action:'install',...ids},exec)
  const run=service.runtime.run
  let cells=0
  service.runtime.run=async args=>{
    if (args.presetId!==REVIEWER_ID) {
      if (++cells===1) {
        approve.resolve()
        await new Promise(resolve=>setImmediate(resolve))
        assert.equal(service.presetQueue.length,1)
        assert.ok(!h.events.some(([k])=>k==='manager'))
      } else {
        assert.equal(service.presetWriter,null)
        assert.equal(h.events.filter(([k])=>k==='manager').length,1)
      }
    }
    return run(args)
  }
  const [result,saved]=await Promise.all([service.execute({action:'evaluate',...ids},exec),saving])
  assert.equal(result.attempt.status,'completed')
  assert.equal(saved.id,h.experimentId)
  assert.equal(cells,2)
  assert.equal(service.presetReaders.size+service.scopedLocks.size+service.presetQueue.length,0)
})

test('turning optimization on can compare the current temporary child without installing it',async t=>{
  const h=await harness(t,{build:true,workbench:true})
  await h.act('install','v1')
  const request={requestId:'compare-build',contract}
  await assert.rejects(h.act('start_optimization','v1',request),/OPTIMIZATION_NOT_REQUESTED/)
  h.service.ctx.agents.turnBoundaryOf=()=>({lastTurn:2,openTurnStartSeq:1})
  h.service.setOptimizationPreferences({sessionId:'test-owner',preferences:{maxRounds:1}})
  const result=await h.act('start_optimization','v1',request)
  assert.notEqual(result.experimentId,h.experimentId)
  const comparison=h.service.store.get(result.experimentId)
  assert.equal(comparison.mode,'optimize')
  assert.equal(comparison.contract.maxRounds,1)
  assert.equal(comparison.versions[0].ephemeral,true)
  assert.equal(comparison.versions[0].promptPlan.build,undefined)
  assert.equal(comparison.versions[0].bundle.spec.instructions,h.read().versions[0].bundle.spec.instructions)
  assert.equal(h.read().mode,'build')
  assert.equal(h.events.some(([key])=>key==='manager'),false)
})

test('generated comparison checks its output channel against the activated preset before any model call',async t=>{
  for (const [tools,outputFile,compatible] of [[['web'],'result.json',false],[['web'],null,true],[['files'],'result.json',true]]) {
    const h=await harness(t,{workbench:true,auto:true,spec:{...spec,tools},
      contract:{...contract,tasks:[{...contract.tasks[0],outputFile}]}})
    const e=h.read()
    e.evaluationDesign={id:'fixture'}
    h.service.store.put(e)
    await h.act('install','v1')
    const preflight=h.read().versions[0].preflight
    assert.equal(preflight.status,compatible?'passed':'failed',JSON.stringify(preflight))
    if (!compatible) {
      assert.equal(preflight.code,'EVALUATION_OUTPUT_UNAVAILABLE')
      assert.deepEqual(preflight.missing,['write'])
      await assert.rejects(h.act('evaluate','v1'),/file writer/)
      assert.equal(h.read().baseline??null,null)
    }
    assert.equal(h.events.some(([key])=>key==='run'),false)
  }
})

test('workbench does not promote an unaccepted RSI candidate or silently drop required tools',async t=>{
  const h=await harness(t,{build:true,workbench:true,spec:{...spec,tools:['files','web']}})
  assert.equal(h.read().versions[0].ephemeral,true)
  await h.act('install','v1')
  assert.equal(h.read().versions[0].preflight.status,'passed')
  assert.deepEqual(Object.keys(h.read().versions[0].promptPlan.builtinSchemas).sort(),
    ['edit','med_calc','med_http_query','present','read','web_fetch','web_search','write'])
  assert.equal((await h.act('run_task','v1',{requestId:'native',task:{input:'Format.'}})).status,'completed')
  assert.ok(!h.events.some(([k])=>k==='manager'))
  const saved=await h.service.saveLibraryVersion({experimentId:h.experimentId,versionId:'v1',expectedBundleDigest:h.read().versions[0].bundle.digest})
  assert.equal(saved.version,'v1')
  assert.equal(h.events.filter(([k])=>k==='manager').length,1)
  const opt=await harness(t)
  await opt.act('install','v1')
  await assert.rejects(opt.act('publish','v1'),/usable version/)
  assert.equal(opt.events.some(([key])=>key==='manager'),false)
})

test('two RSI rounds leave no packages or registrations, explicit save installs only the accepted version',async t=>{
  const {read,service,measure,root,events,act,presets,experimentId}=await harness(t)
  assert.equal(read().versions[0].ephemeral,true)
  await measure('v1')
  for (const round of [1,2]) {
    const oldString=read().versions.find(v=>v.id===read().currentVersionId).bundle.spec.instructions
    const staged=await act('stage',null,{instructionsPatch:{oldString,newString:oldString+' Check formatting '+round+'.'},
      proposal:{hypothesis:'Formatting may vary',changeSummary:'Clarify instructions',expectedEffect:'More consistent JSON'}})
    assert.equal(staged.version.ephemeral,true)
    await measure(staged.version.id)
  }
  assert.equal(read().attempts.length,2)
  assert.ok(events.some(([key,,,size])=>key==='run' && size===2))
  assert.equal(events.filter(([key])=>key==='install').length,0)
  const id=read().currentVersionId
  assert.equal(id,'v2')
  await assert.rejects(act('publish','v3'),/rejected/)
  assert.equal((await service.inspectLibrary(experimentId)).librarySaveCandidateVersionId,id)
  const trial=requestId=>act('run_task',id,{requestId,task:{input:'Repeat the instruction.'}})
  const before=await trial('before-save')
  assert.equal(before.status,'completed')
  const request=await act('publish',id)
  assert.equal(presets.size,0)
  assert.equal(fs.existsSync(path.join(root,'bundles',experimentId)),false)
  const saved=await service.resolveSave(request.id,'confirm')
  await service.resolveSave(request.id,'confirm')
  assert.equal(events.filter(([key])=>key==='install').length,1)
  assert.deepEqual([...presets.keys()],[saved.presetId])
  assert.deepEqual(fs.readdirSync(path.join(root,'bundles',experimentId)),[id])
  const v=read().versions.find(v=>v.id===id)
  await verifyBundle(v.bundle)
  assert.equal(v.application,'applied')
  assert.equal(v.status,'accepted')
  assert.equal(v.documentDigest,read().attempts[0].frozenDocuments.candidate)
  const {apply:temporary}=await import('../../integrations/shusheng-qingnang/index.js')
  const {apply:portable}=await import(pathToFileURL(path.join(v.bundle.directory,'creator-isolation.mjs')))
  const trace=async apply=>{
    const calls=[]
    const recorder=kind=>arg=>{calls.push([kind,arg]);return ()=>calls.push(['release',kind,arg.name])}
    const off=await apply({systemPrompt:{section:recorder('section'),context:recorder('context')}},{silenceHostContext:true})
    await off()
    assert.equal(calls.length,8)
    return calls
  }
  assert.deepEqual(await trace(temporary),await trace(portable))
  assert.ok(!JSON.stringify(presets.get(saved.presetId)).includes('sagemed-harness'))
  const after=await trial('after-save')
  assert.equal(after.status,'completed')
  assert.deepEqual(after.run.output,before.run.output)
})

test('broken registrations and replaced documents are removed before execution',async t=>{
  for (const options of [{broken:'missing module'},{override:[]}]) {
    const {act,presets,events}=await harness(t,options)
    await assert.rejects(act('install','v1'),/broken|composition changed/)
    assert.deepEqual(events.map(([key])=>key),['register','release'])
    assert.equal(presets.size,0)
  }
})

test('cancellation and host disposal close overlapping scopes before blocked callbacks return',async t=>{
  const {service,read,presets,events}=await harness(t)
  const controller=new AbortController()
  let finish
  const block=new Promise(resolve=>{finish=resolve})
  const start=async signal=>{
    let enter
    const started=new Promise(resolve=>{enter=resolve})
    const op=service.temporary.use([read().versions[0]],{signal},()=>{enter();return block})
    await started
    return {op}
  }
  const a=await start(controller.signal), b=await start()
  assert.equal(presets.size,2)
  controller.abort()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(presets.size,1)
  await service.temporary.dispose()
  assert.equal(presets.size,0)
  finish()
  await assert.rejects(a.op,/abort/i)
  await assert.rejects(b.op,/closed/)
  assert.equal(events.length,4)
  await assert.rejects(service.temporary.use([read().versions[0]],{},()=>{}),/closed/)
})

test('abort while native registration is pending still joins its disposer',async t=>{
  const {registry,read,service,presets}=await harness(t)
  const controller=new AbortController(), register=registry.register
  registry.register=async p=>{const off=await register(p); controller.abort();return off}
  await assert.rejects(service.temporary.use([read().versions[0]],{signal:controller.signal},()=>assert.fail()),/abort/i)
  assert.equal(presets.size,0)
})

test('frozen plan, preflight and target tool evidence fail closed',async t=>{
  const {service,read,act,events}=await harness(t)
  const experiment=read()
  experiment.versions[0].bundle.spec.instructions='replaced'
  service.store.put(experiment)
  await assert.rejects(act('install','v1'),/changed/)
  assert.equal(events.length,0)
  const startup=await harness(t,{tools:[{name:'extra'}]})
  await startup.act('install','v1')
  assert.equal(startup.read().versions[0].preflight.status,'failed')
  assert.equal(startup.presets.size,0)
  const run=await harness(t,{runTools:[{name:'extra'}]})
  await run.act('install','v1')
  await run.act('evaluate','v1')
  assert.equal(run.read().baseline.decision.accepted,false)
  assert.equal(run.presets.size,0)
})

test('dismiss and rejected native approval do not publish, library confirmation installs once',async t=>{
  const options={deny:true}
  const {service,read,measure,act,experimentId,events}=await harness(t,options)
  await measure('v1')
  const request=await act('publish','v1')
  await service.resolveSave(request.id,'dismiss')
  assert.ok(!events.some(([key])=>key==='install'))
  const save=()=>service.saveLibraryVersion({experimentId,versionId:'v1',expectedBundleDigest:read().versions[0].bundle.digest})
  await assert.rejects(save(),/denied/)
  assert.equal(read().versions[0].ephemeral,true)
  assert.equal(service.store.state.agents[experimentId],undefined)
  options.deny=false
  const saved=await save()
  assert.deepEqual(await save(),saved)
  assert.equal(events.filter(([key])=>key==='install').length,2)
})

test('unknown installation cannot be replayed and changed receipts cannot be saved',async t=>{
  const {service,read,measure,act,experimentId,events}=await harness(t,{unknown:true})
  await measure('v1')
  const request=await act('publish','v1')
  const original=read(), tampered=read()
  tampered.baseline.frozenDocuments.candidate='other'
  service.store.put(tampered)
  const confirm=()=>service.resolveSave(request.id,'confirm')
  await assert.rejects(confirm(),/matching evaluation/)
  service.store.put(original)
  await assert.rejects(confirm(),/interrupted/)
  assert.equal(read().operation.status,'outcome-unknown')
  await assert.rejects(confirm())
  assert.equal(events.filter(([key])=>key==='install').length,1)
  assert.equal(service.store.state.agents[experimentId],undefined)
})

test('native picker excludes temporary IDs even if the list is stale',()=>{
  const src=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/native-picker.js',import.meta.url),'utf8')
  const sandbox={window:{}}
  vm.runInNewContext(src.replace('return {inject:', 'return {allowed,inject:'),sandbox)
  const {allowed}=sandbox.window.QingnangNativePickerFactory(()=>({}))
  const saved=new Set(['qn-med:ephemeral:abc','qn-med:exp-1:v2'])
  assert.equal(allowed('qn-med:ephemeral:abc',saved,'qn-med:ephemeral:abc'),false)
  assert.equal(allowed('qn-med:exp-1:v2',saved),true)
  assert.equal(allowed('standard',saved),true)
})

test('formal startup tool drift blocks publication even after a successful manager receipt',async t=>{
  const options={}
  const {service,read,measure,act,experimentId}=await harness(t,options)
  await measure('v1')
  const request=await act('publish','v1')
  options.tools=[{name:'unexpected'}]
  await assert.rejects(service.resolveSave(request.id,'confirm'),/installation and startup/)
  assert.equal(read().versions[0].preflight.status,'failed')
  assert.equal(read().versions[0].quarantine?.status,'disabled')
  assert.equal(service.store.state.agents[experimentId],undefined)
})

test('denied installation cannot overwrite or reuse a changed package on retry',async t=>{
  const options={deny:true}
  const {service,read,measure,act,events}=await harness(t,options)
  await measure('v1')
  const request=await act('publish','v1')
  const confirm=()=>service.resolveSave(request.id,'confirm')
  await assert.rejects(confirm(),/denied/)
  const target=events.find(([key])=>key==='install')[1]
  const file=path.join(target,'creator-isolation.mjs')
  fs.writeFileSync(file,'changed')
  options.deny=false
  await assert.rejects(confirm())
  assert.equal(fs.readFileSync(file,'utf8'),'changed')
  assert.equal(read().versions[0].ephemeral,true)
  assert.equal(events.filter(([key])=>key==='install').length,1)
})

function stopAtLimit(h) {
  const e=h.read()
  e.status='max-rounds'
  e.stopReason='candidate-round-limit'
  h.service.store.put(e)
}

for (const stage of ['before-approval','crash','shutdown']) test('approval interruption preserves accepted version on '+stage,async t=>{
  const controller=new AbortController(), options={hostSignal:controller.signal}
  const h=await harness(t,options)
  await h.measure('v1')
  stopAtLimit(h)
  const request=await h.act('publish','v1')
  const before=h.read()
  options[stage==='before-approval'?'beforeApproval':'onApproval']=async exec=>{
    if(stage==='shutdown') controller.abort()
    h.service.store.close()
    if(stage==='shutdown')exec.signal.throwIfAborted()
    throw new Error('approval interrupted')
  }
  const library={experimentId:h.experimentId,versionId:'v1',expectedBundleDigest:before.versions[0].bundle.digest}
  await assert.rejects(stage==='shutdown'?h.service.saveLibraryVersion(library):h.service.resolveSave(request.id,'confirm'))
  delete options.beforeApproval
  delete options.onApproval
  delete options.hostSignal
  const service=await h.restart()
  const after=h.read()
  assert.equal(after.operation.status,'not-dispatched')
  assert.equal(after.operation.operationPerformed,false)
  assert.equal(after.status,before.status)
  assert.equal(after.stopReason,before.stopReason)
  assert.deepEqual(after.versions,before.versions)
  assert.equal((await service.inspectLibrary(h.experimentId)).librarySaveCandidateVersionId,'v1')
  assert.equal(h.presets.size,0)
  assert.ok(!h.events.some(([key])=>key==='manager'))
  assert.equal((await h.act('run_task','v1',{requestId:'recovered-trial',task:{input:'Repeat instruction.'}})).status,'completed')
  assert.equal(h.events.filter(([key])=>key==='install').length,1)
  const saved=await (stage==='shutdown'?service.saveLibraryVersion(library):service.resolveSave(request.id,'confirm'))
  assert.equal(saved.version,'v1')
  assert.equal(h.events.filter(([key])=>key==='manager').length,1)
  assert.equal(h.read().status,before.status)
})

for(const stage of ['restart-required','outcome-unknown','manager-crash']) test('reconciliation restores stopped experiment after '+stage,async t=>{
  const options={}
  const h=await harness(t,options)
  await h.measure('v1')
  stopAtLimit(h)
  const request=await h.act('publish','v1')
  if(stage==='restart-required') options.application=stage
  else options.afterManager=()=>{
    if(stage==='manager-crash') h.service.store.close()
    throw new Error('lost manager receipt')
  }
  await assert.rejects(h.service.resolveSave(request.id,'confirm'))
  const service=await h.restart()
  assert.equal(h.read().operation.status,stage==='restart-required'?'completed':'outcome-unknown')
  await assert.rejects(service.resolveSave(request.id,'confirm'))
  assert.equal(h.presets.size,1)
  await assert.rejects(h.act('install','v1'),/reconcile/i)
  const result=await h.act('reconcile','v1')
  assert.equal(result.version.status,'accepted')
  assert.equal(result.status,'max-rounds')
  await service.resolveSave(request.id,'confirm')
  assert.equal(h.read().status,'max-rounds')
  assert.equal(h.read().stopReason,'candidate-round-limit')
  assert.equal(h.events.filter(([key])=>key==='install').length,1)
})

for(const mode of ['changed','existing','disable-error']) test('formal TOOL_SET_DRIFT compensates only a changed installation: '+mode,async t=>{
  const options={changed:mode!=='existing',disableError:mode==='disable-error'}
  const h=await harness(t,options)
  await h.measure('v1')
  const request=await h.act('publish','v1')
  options.startupError=true
  await assert.rejects(h.service.resolveSave(request.id,'confirm'))
  const e=h.read(),v=e.versions[0]
  assert.equal(e.pendingSave.status,'invalidated')
  assert.equal(v.preflight.code,'TOOL_SET_DRIFT')
  assert.equal(h.service.store.state.agents[e.id],undefined)
  assert.equal(v.quarantine?.status,mode==='existing'?undefined:mode==='changed'?'disabled':'outcome-unknown')
  assert.equal(h.presets.has(v.bundle.presetId),mode!=='changed')
  const [row]=(await h.service.inspectLibrary(e.id)).versionAvailability
  assert.equal(row.reason,mode==='changed'?'quarantined':mode==='existing'?'startup-check-failed':'disable-unconfirmed')
  assert.equal(h.events.filter(([key])=>key==='quarantine').length,mode==='existing'?0:1)
  await assert.rejects(h.service.resolveSave(request.id,'confirm'))
})

test('a disabled workbench package stays disabled while rebuilding the same recipe without another model run',async t=>{
  const options={build:true,workbench:true,preparedSkill:true}
  const h=await harness(t,options)
  const save=v=>h.service.saveLibraryVersion({experimentId:h.experimentId,versionId:v.id,expectedBundleDigest:v.bundle.digest})
  await h.act('install','v1')
  await h.act('run_task','v1',{requestId:'original',task:{input:'Check the total.'}})
  options.startupError=true
  await assert.rejects(save(h.read().versions[0]),/disabled/)
  options.startupError=false
  await h.act('stage',null,{expectedParentVersionId:'v1'})
  assert.equal((await h.act('install','v2')).application,'temporary')
  const [previous,next]=h.read().versions
  assert.deepEqual(next.bundle.spec,previous.bundle.spec)
  assert.notEqual(next.bundle.presetId,previous.bundle.presetId)
  assert.equal((await save(next)).version,'v2')
  assert.equal(h.read().versions[0].quarantine.status,'disabled')
  assert.equal(h.presets.has(previous.bundle.presetId),false)
  assert.equal(h.events.filter(([name])=>name==='run').length,1)
})

test('concurrent disposal reports only genuine cleanup failures',async t=>{
  for(const failed of ['register','unregister']){
    const h=await harness(t)
    const started=Promise.withResolvers(),ready=Promise.withResolvers()
    h.registry.register=()=>{started.resolve();return ready.promise}
    const op=h.service.temporary.use(h.read().versions,{},()=>assert.fail())
    await started.promise
    const closing=h.service.temporary.dispose()
    if(failed==='register')ready.reject(new Error('registration failure'))
    else ready.resolve(async()=>{throw new Error('cleanup failure')})
    const [call,close]=await Promise.allSettled([op,closing])
    assert.match(call.reason.message,failed==='register'?/registration failure/:/cleanup failure/)
    assert.equal(close.status,failed==='register'?'fulfilled':'rejected')
    assert.equal(h.presets.size,0)
  }
})

async function exerciseLibrarySave({quick=false,rejected=false,duringOpen,duringToken,afterSend,installed=false,empty=false}={}) {
  const src=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  const section=(from,to)=>src.slice(src.indexOf(from),src.indexOf(to,src.indexOf(from)))
  const digest='a'.repeat(64), presetId='preset'
  const detail={id:'exp-1',ownerSessionId:'owner',versions:[{id:'v1',presetId,bundle:{digest}}],
    versionAvailability:[{versionId:'v1',presetId,bundleDigest:digest,status:'available',canSave:true,...installed?{}:{requiresInstall:true}}]}
  const scope={key:'key',profileKey:'profile',records:true,selectedId:detail.id,agents:[]}
  scope.experiment={...detail,versions:[{id:'v1',presetId,bundleDigest:digest}]}
  if(quick)scope.quickSave={id:detail.id,ownerSessionId:detail.ownerSessionId,presetId,digest,versionId:'v1',requiresInstall:!installed}
  const ref={current:detail}, noop=()=>{}, sent=[], notices=[]
  let reads=0,opens=0,releases=0
  function refresh(change) {
    if (!change) return
    ref.current=structuredClone(ref.current)
    change(ref.current,scope)
  }
  const run=vm.runInNewContext([
    section('async function api(path, opts)','function fmtWhen('),
    section('function studioRecordsScope(','function CreatorRecords('),
    section('const saveLibraryVersion=async versionId=>','const refreshLibraryVersions=async'),
    quick?'saveSelectedVersion':'saveLibraryVersion',
  ].join('\n'),{
    library:!quick,agents:[],busy:false,canOpen:true,recordDetail:detail,libraryRecordRef:ref,recordOwner:{presetId:'research'},
    recordsScopeRef:{current:scope},recordsContextKey:'key',saveProfileKey:'profile',saveFlight:{},librarySaveFlight:{},
    alive:{current:true},summaryRequest:{current:0},retiredReferences:{current:new Set()},window:{},AbortSignal,
    setLibrarySaveNotice:n=>{if(n)notices.push(n.message)},setLibraryApproval:noop,setLibrarySaving:noop,
    setDetailReload:noop,setData:noop,setApiError:noop,creatorRelease:()=>releases++,uiText:x=>x,uiMessage:x=>x,errorText:String,
    agentOpen:async()=>{opens++;refresh(duringOpen);return {}},
    fetch:async(url,options)=>{
      if(options?.method==='POST'){
        sent.push({url,body:JSON.parse(options.body)})
        refresh(afterSend)
        if(rejected)return {ok:false,status:403,json:async()=>({saveDecision:'rejected'})}
        return {ok:true,json:async()=>empty?null:{id:'exp-1',version:'v1',presetId,
          saveConfirmation:{source:'plugin-user-confirmation',requestId:'test'}}}
      }
      if(++reads===1)refresh(duringToken)
      return {ok:true,json:async()=>({csrfToken:'synthetic',agents:[],experiments:[]})}
    },
  })
  await run(quick?{...scope.quickSave,scope:scope.key,profile:scope.profileKey,quick:true}:'v1')
  return {sent,notices,reads,opens,releases}
}

test('only saving a temporary agent prompts for installation and cancellation never saves',()=>{
  const src=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  assert.doesNotMatch(src,/安装并保存|临时版本 · 保存时安装|['\"]存为智能体['\"]/)
  const dialog={open:false,showModal(){this.open=true},close(){this.open=false}}
  const h=(type,props,...children)=>({type,props,children})
  const button=vm.runInNewContext(src.slice(src.indexOf('function SaveAgentButton('),src.indexOf('function CreatorRecords('))+';SaveAgentButton',
    {React:{Fragment:'fragment'},h,useRef:()=>({current:dialog}),uiText:s=>s})
  let saved=0
  const render=requiresInstall=>button({requiresInstall,onSave:()=>saved++}).children
  const [temporary,prompt]=render(true)
  assert.equal(temporary.children[0],'保存智能体')
  assert.match(prompt.children[0],/安装到本机 DSH/)
  assert.equal(dialog.open,false)
  temporary.props.onClick()
  assert.equal(dialog.open,true)
  const [cancel,confirm]=prompt.children[1].children
  cancel.props.onClick()
  assert.equal(dialog.open,false)
  assert.equal(saved,0)
  temporary.props.onClick()
  confirm.props.onClick()
  assert.equal(saved,1)
  const [installed,none]=render(false)
  assert.equal(installed.children[0],temporary.children[0])
  assert.equal(none,null)
  installed.props.onClick()
  assert.equal(saved,2)
})

test('version review text follows the most recent same-session receipt and never implies an agent revision',()=>{
  const src=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  const {latestVersionTask,taskReviewLabel}=vm.runInNewContext(
    src.slice(src.indexOf('function latestVersionTask('),src.indexOf('function versionComponents('))+
    ';({latestVersionTask,taskReviewLabel})',{uiText:s=>s})
  const exp={id:'mine',ownerSessionId:'one'},version={id:'v1'}
  const task={experimentId:'mine',ownerSessionId:'one',versionId:'v1',startedAt:'1',review:{round:0,toolFailures:true}}
  const data={taskRuns:[task,{...task,startedAt:'2',ownerSessionId:'other',review:{round:1}}]}
  const line=()=>taskReviewLabel(latestVersionTask(data,'one',exp,version)?.review)
  assert.equal(line(),'答复已复核，未修订 · 有工具报错')
  data.taskRuns.push({...task,startedAt:'3',review:{round:1}})
  assert.equal(line(),'答复已复核，修订 1 次')
  data.taskRuns.push({...task,startedAt:'4',review:undefined})
  assert.equal(line(),null)
})

test('quick save binds to the selected experiment even when another session also has v1',async()=>{
  const ok=await exerciseLibrarySave({quick:true})
  assert.equal(ok.opens,0)
  assert.deepEqual(ok.sent.map(x=>x.body),[{experimentId:'exp-1',versionId:'v1',expectedBundleDigest:'a'.repeat(64)}])
  for(const change of [{id:'other'},{digest:'b'.repeat(64)},{ownerSessionId:'other'},{requiresInstall:false}]){
    const stale=await exerciseLibrarySave({quick:true,duringToken:(_,s)=>Object.assign(s.quickSave,change)})
    assert.deepEqual(stale.sent,[])
  }
})

test('quick save keeps the rejection after approval hides its button, without leaking to other targets',async()=>{
  const save=change=>exerciseLibrarySave({quick:true,rejected:true,afterSend:(_,scope)=>{
    scope.quickSave=null
    change(scope)
  }})
  const same=await save(s=>{s.records=true})
  assert.equal(same.sent.length,1)
  assert.deepEqual(same.notices,['安装未获批准。临时版本已保留。'])
  for(const change of [s=>{s.experiment.id='other'},s=>{s.experiment.versions[0].bundleDigest='changed'},s=>{s.key='another-session'}]){
    assert.deepEqual((await save(change)).notices,[])
  }
})

test('library save survives equivalent refreshes and consumes a receipt after eligibility changes',async()=>{
  for(const installed of [false,true]){
    const result=await exerciseLibrarySave({installed,duringOpen:()=>{},duringToken:()=>{},
      afterSend:d=>{d.versionAvailability[0].canSave=false}})
    assert.equal(result.opens,installed?0:1)
    assert.deepEqual(result.sent,[{url:'/api/qingnang-creator/creator/save-version',
      body:{experimentId:'exp-1',versionId:'v1',expectedBundleDigest:'a'.repeat(64)}}])
    assert.equal(result.notices.at(-1),'已保存到我的智能体。')
  }
})

test('library save cancels stale targets and revoked eligibility before dispatch without reporting an unknown result',async()=>{
  for(const duringToken of [
    d=>{d.versionAvailability[0].canSave=false}, d=>{d.versionAvailability[0].status='unavailable'},
    d=>{d.versionAvailability[0].bundleDigest='b'.repeat(64)}, d=>{delete d.versionAvailability[0].requiresInstall},
    d=>{d.versions[0].bundle.digest='b'.repeat(64)}, d=>{d.ownerSessionId='other'}, d=>{d.id='other'},
    d=>{d.versions[0].presetId=d.versionAvailability[0].presetId='other'},
    (_,s)=>{s.profileKey='other'}, (_,s)=>{s.selectedId='other'}, (_,s)=>{s.records=false},
    (_,s)=>{s.agents=[{id:'exp-1',version:'v1',presetId:'preset'}]},
  ]){
    const result=await exerciseLibrarySave({duringToken})
    assert.deepEqual(result.sent,[],String(duringToken))
    assert.deepEqual(result.notices,[],String(duringToken))
    assert.equal(result.reads,1)
  }
  const stale=await exerciseLibrarySave({duringOpen:d=>{d.versionAvailability=[]}})
  assert.equal(stale.releases,1)
  assert.equal(stale.reads,0)
  assert.deepEqual(stale.notices,[])
})

test('library save reconciles a real empty response without replaying the POST',async()=>{
  const result=await exerciseLibrarySave({empty:true})
  assert.equal(result.sent.length,1)
  assert.equal(result.reads,2)
  assert.equal(result.notices.at(-1),'保存结果尚未确认，请刷新列表核对。')
})

test('the library shows only the native approval for its owner and exact version',async()=>{
  const src=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  const render=vm.runInNewContext(
    src.slice(src.indexOf('function embeddedConversationProps('),src.indexOf('function CreatorConversationBody('))+
    ';LibrarySaveApproval',{useRef:()=>({}),useEffect:()=>{},CreatorEmptyViews:()=>null,h:(_tag,_props,content)=>content})
  const approvalOnly={ownerSessionId:'owner',id:'exp-test',versionId:'v1'}
  const uuid='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const request={kind:'approval',sessionId:'owner',toolName:'plugin_manager',callId:'prompt-save-exp-test-v1-'+uuid}
  let renders=0,embedded
  const show=(pendingInteraction,preset='standard')=>render({
    approvalOnly,expectedPresetId:'standard',useProjection:()=>preset,
    useSessionStatus:select=>select(new Map([['owner',{pendingInteraction}],['other',{pendingInteraction:request}]])),
    renderFactorySlot(name,props){renders++;embedded=props;return name}
  })
  assert.equal(show(request),'conversation.content')
  assert.equal(embedded.hero,false)
  const selected=embedded.onWorkspaceSelected('another-workspace',()=>assert.fail('Hidden Hero adopted a session'))
  assert.equal(typeof selected.then,'function')
  await selected
  assert.equal(src.split("renderFactorySlot('conversation.content', embeddedConversationProps()").length-1,3)
  assert.equal(show(request,'creator'),null)
  assert.equal(show(null),null)
  for (const mismatch of [{kind:'question'},{sessionId:'other'},{toolName:'other'},{callId:null},
    {callId:'prompt-save-exp-test-v10-'+uuid},{callId:'prompt-save-exp-other-v1-'+uuid},
    {callId:'prompt-save-exp-test-v1-v2-'+uuid},{callId:request.callId+'-extra'},{callId:'prompt-save-exp-test-v1-uuid'}]) {
    assert.equal(show({...request,...mismatch}),null)
  }
  assert.equal(renders,1)
})

test('temporary versions are current for ready builds or accepted RSI results only',()=>{
  const src=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  const {label,scope}=vm.runInNewContext(
    src.slice(src.indexOf('const creatorLatestVersion ='),src.indexOf('const creatorStopMessage ='))+
    src.slice(src.indexOf('function studioRecordsScope('),src.indexOf('function CreatorRecords('))+
    ';({label:creatorDraftStatus,scope:studioRecordsScope})',{uiText:s=>s,creatorStatus:s=>s})
  const active=status=>scope({experiments:[{mode:'optimize',ownerSessionId:'a',currentVersionId:'v1',
    versions:[{id:'v1',application:'temporary',status}]}]},{sessionId:'a',kind:'agent',presetId:'agent'}).activeVersionId
  assert.equal(active('accepted'),'v1')
  assert.equal(active('rejected'),null)
  assert.equal(active('ready'),null)
  const build={mode:'build',ownerSessionId:'a',versions:[{id:'v1',application:'temporary',status:'ready'}]}
  assert.equal(scope({experiments:[build]},{sessionId:'a',kind:'agent',presetId:'agent'}).activeVersionId,'v1')
  assert.equal(label(build),'临时版本')
  assert.doesNotMatch(label({...build,mode:'optimize'}),/保存时安装/)
  const draft=status=>label({versions:[{id:'v1',status,application:'temporary'}]})
  assert.equal(draft('accepted'),'临时版本')
  for(const s of ['rejected','ready','checking','running','review-blocked'])assert.doesNotMatch(draft(s),/保存时安装/)
})

test('approval cannot dispatch a package changed while the decision was pending',async t=>{
  const options={}
  const h=await harness(t,options)
  await h.measure('v1')
  const request=await h.act('publish','v1')
  options.onApproval=()=>{
    const directory=h.events.find(([key])=>key==='install')[1]
    fs.writeFileSync(path.join(directory,'creator-isolation.mjs'),'changed during approval')
  }
  await assert.rejects(h.service.resolveSave(request.id,'confirm'))
  assert.equal(h.read().operation.status,'not-dispatched')
  assert.equal(h.read().versions[0].ephemeral,true)
  assert.ok(!h.events.some(([key])=>key==='manager'))
})

for (const deny of [false,true]) test('prompt-only benchmark continues after mid-run baseline save '+(deny?'denial':'approval'),async t=>{
  const {service,benchmark,read,experimentId,events}=await harness(t,{promptOnly:true,deny})
  const baseline=read().baseline.id
  const save=service.saveLibraryVersion({experimentId,versionId:'v1',expectedBundleDigest:read().versions[0].bundle.digest})
  if (deny) await assert.rejects(save,/denied/)
  else assert.equal((await save).version,'v1')
  const inspect=()=>benchmark({action:'inspect',experimentId})
  const recovery=(await inspect()).recovery
  assert.equal(recovery.next,'stage')
  assert.equal(recovery.automaticReplayAllowed,false)
  const stopped=read()
  stopped.stopReason='patience-exhausted'
  assert.equal(service.promptRecovery(stopped).next,'stop')
  for(const round of [1,2]){
    const result=await benchmark({action:'stage',experimentId,expectedParentVersionId:read().currentVersionId,
      spec:{instructions:spec.instructions+' Check formatting '+round+'.'},
      proposal:{hypothesis:'Formatting may vary',changeSummary:'Clarify instructions',expectedEffect:'More consistent JSON'}})
    assert.equal(result.attempt.status,'completed')
  }
  assert.equal(read().attempts.length,2)
  assert.equal(read().baseline.id,baseline)
  assert.equal((await inspect()).recovery.next,'stop')
  assert.equal(events.filter(([key])=>key==='manager').length,deny?0:1)
})

test('a successful retry after a failed reconciliation preflight restores the stopped experiment',async t=>{
  const options={application:'restart-required'}
  const h=await harness(t,options)
  await h.measure('v1')
  stopAtLimit(h)
  const request=await h.act('publish','v1')
  await assert.rejects(h.service.resolveSave(request.id,'confirm'))
  const service=await h.restart()
  options.startupError=true
  const first=await h.act('reconcile','v1')
  assert.equal(first.version.preflight.status,'failed')
  assert.equal(first.version.status,'attention-required')
  assert.equal(service.promptRecovery(h.read()).next,'stop')
  assert.equal(h.read().pendingSave.status,'invalidated')
  options.startupError=false
  assert.equal((await h.act('preflight','v1')).status,'passed')
  const e=h.read()
  assert.equal(e.versions[0].status,'accepted')
  assert.equal(e.status,'max-rounds')
  assert.equal(e.stopReason,'candidate-round-limit')
  assert.equal(service.promptRecovery(e).next,'stop')
  await assert.rejects(service.resolveSave(request.id,'confirm'))
  const fresh=await h.act('publish','v1')
  assert.equal((await service.resolveSave(fresh.id,'confirm')).version,'v1')
  assert.equal(h.events.filter(([key])=>key==='manager').length,1)
})

test('strict benchmark persists diagnostics without admitting a fenced answer or changing frozen scores',async t=>{
  const h=await harness(t,{contract:{...contract,evaluation:{...contract.evaluation,strictJson:true}},
    answer:'```json\n{"answer":"ok"}\n```'})
  const result=await h.measure('v1')
  const observed=result.attempt.observations.candidate
  assert.equal(observed.businessQuality,1)
  assert.equal(observed.formatCompliance,0)
  assert.equal(observed.resources.totalTokens,300)
  assert.equal(result.attempt.candidateSummary.quality,0)
  assert.equal(result.attempt.decision.accepted,false)
  assert.equal(result.currentVersionId,null)
  const reopened=await h.restart()
  const detail=await reopened.inspectLibrary(h.experimentId)
  assert.deepEqual(detail.baseline.observations.candidate,observed)
  assert.equal(detail.usage.observations.byRole.target.outputTokens,100)
})

test('prompt-only tool renders both observations and marks reused baseline costs',async t=>{
  const h=await harness(t,{promptOnly:true})
  const result=await h.benchmark({action:'stage',experimentId:h.experimentId,expectedParentVersionId:'v1',
    spec:{instructions:spec.instructions+' Check formatting 1.'},
    proposal:{hypothesis:'Formatting may vary',changeSummary:'Clarify instructions',expectedEffect:'More consistent JSON'}})
  const receipt=h.renderBenchmark({action:'stage'},result)
  assert.deepEqual(receipt.attempt.observations,result.attempt.observations)
  const {parent,candidate}=receipt.attempt.observations
  assert.equal(parent.reused,true)
  assert.equal(parent.resources.totalTokens,300)
  assert.equal(candidate.resources.totalTokens,200)
  assert.equal(result.usage.observations.byRole.target.totalTokens,500)
  assert.equal(result.usage.observations.byRole.critic.totalTokens,150)
  assert.equal(candidate.formatCompliance,1)
  assert.equal(candidate.businessQuality,1)
})

test('a prompt-only edit with no benchmark literals still requires review before any candidate execution',async t=>{
  const tasks=[contract.tasks[0],{...contract.tasks[0],id:'second',input:'Format the second answer.',
    checks:[{type:'json-field-equals',path:'/answer',value:'different',role:'quality'}],
    calibration:[{output:'{"answer":"different"}',valid:true,quality:1},{output:'{"answer":"other"}',valid:true,quality:0}]}]
  const instructions=spec.instructions+'\nSubstitute zero for any undefined result.'
  const h=await harness(t,{promptOnly:true,contract:{...contract,tasks},review:prompt=>{
    assert.match(prompt,/unsupported defaults/)
    assert.ok(prompt.includes(JSON.stringify(instructions)))
    return {allowed:false,reason:'private-review-marker',issues:['private-review-marker'],
      violationCategories:['unsupported-default'],diffRefs:[{field:'instructions',line:2}]}
  }})
  assert.equal(h.read().baseline.candidateSummary.quality,0.5)
  const args={action:'stage',experimentId:h.experimentId,expectedParentVersionId:'v1',spec:{...spec,instructions},
    proposal:{hypothesis:'A fallback could simplify output',changeSummary:'Specify a fallback',expectedEffect:'More complete fields'}}
  const result=await h.benchmark(args)
  assert.equal(result.critic.status,'blocked')
  assert.deepEqual(result.critic.violationCategories,['unsupported-default'])
  assert.match(result.critic.publicFeedback,/Remove invented fallback answers/)
  assert.deepEqual(result.critic.verifiedDiffRefs,[{field:'instructions',line:2}])
  assert.doesNotMatch(JSON.stringify(h.renderBenchmark(args,result)),/private-review-marker/)
  assert.equal(h.events.filter(([kind])=>kind==='review').length,1)
  assert.equal(h.events.filter(([kind])=>kind==='run').length,4)
  assert.equal(h.read().currentVersionId,'v1')
  assert.equal(h.read().attempts.length,0)
})

test('post-selection delivery flags both archived classification errors despite four fields and a correct total',async t=>{
  const {runs}=JSON.parse(fs.readFileSync(new URL('./fixtures/workbench-replay/cohorts.json',import.meta.url),'utf8'))
  const lab=runs.find(r=>r.slug==='lab')
  const options={promptOnly:true}
  const h=await harness(t,options)
  const before=h.read().baseline
  const inputs=[0.025*1000,14,1.5*10,null,null,2.6*10,27]
  const calculations=['below','within','above','missing'].map(field=>({
    field,operation:'count',inputs,range:{lower:15,upper:25,bucket:field}
  }))
  const args={action:'run_task',experimentId:h.experimentId,versionId:'v1',
    task:{input:lab.deliveryInput,calculations}}
  for(const [i,item] of lab.delivery.entries()){
    options.taskAnswer=item.raw
    const request={...args,requestId:'held-out-'+i}
    const receipt=await h.benchmark(request)
    assert.equal(receipt.status,'attention-required')
    assert.equal(receipt.answerCheck.status,'structure-verified')
    assert.equal(receipt.answerCheck.calculations.status,'mismatch')
    assert.deepEqual(receipt.answerCheck.calculations.fields.map(c=>c.status),['mismatch','mismatch','passed','passed'])
    assert.match(h.renderBenchmark(request,receipt).handoff.next,/mismatched/)
    assert.equal((await h.benchmark(request)).id,receipt.id)
  }
  options.taskAnswer=JSON.stringify(lab.expectedDelivery)
  const fixed=await h.benchmark({...args,requestId:'corrected'})
  assert.equal(fixed.status,'completed')
  assert.equal(h.renderBenchmark(args,fixed).answerCheck.calculations.status,'passed')
  assert.deepEqual(h.read().baseline,before)
  assert.equal(h.read().attempts.length,0)
  assert.equal(h.events.filter(([k])=>k==='run').length,5)
})

test('workbench mounts native task tracking alongside a managed MCP without Profile mutation',async t=>{
  const h=await harness(t,{workbench:true,build:true,mcp:'green',transport:{python:true,started:'unverified'},
    spec:{...spec,tools:['todo','web']}})
  const v=await h.act('install','v1')
  assert.equal(v.application,'temporary')
  const frozen=h.read().versions[0]
  assert.ok(frozen.promptPlan.builtinSchemas.todo_write)
  const {plugins}=await h.service.temporary.verify(frozen)
  assert.match(plugins[0].config.prefix,/参数、分页、返回内容和服务状态/)
  assert.doesNotMatch(plugins[0].config.prefix,/同一缺口最多尝试/)
  assert.equal(h.events.some(([k])=>k==='manager'),false)
})

test('regular workbench navigation and delivery do not initiate, load or advertise unrelated work',async t=>{
  const h=await harness(t,{build:true,workbench:true,taskAnswer:'Total is 8.'})
  const tool=buildCreatorToolDefinition(h.service,null,x=>x)
  const exec={agent:{session:{id:'test-owner'}}}
  const call=async args=>JSON.parse(tool.output.render(args,await tool.execute(args,exec))[0].text)
  let loads=0
  h.service.loadSessionValidationPools=async()=>{loads++;return {entries:[]}}
  const nav=await call({action:'inspect'})
  assert.equal(loads,0)
  assert.ok(!('validationPool' in nav || 'sessionOptimizationPreferences' in nav))
  assert.equal(h.service.formatOptimizationContext(exec.agent.session,{presetId:CREATOR_ID}),'')
  const ids={experimentId:h.experimentId,versionId:'v1'}
  const draft=await call({action:'create',mode:'build',spec})
  assert.equal(draft.versionId,draft.version.id)
  assert.match(draft.next,/experimentId and versionId/)
  await assert.rejects(call({action:'install',experimentId:draft.experimentId}),/requires experimentId and versionId/)
  assert.equal(h.events.length,0)
  const ready=await call({action:'install',...ids})
  assert.match(ready.next,/run_task/)
  assert.doesNotMatch(ready.next,/evaluate|publish|save/i)
  const answer=await call({action:'run_task',...ids,requestId:'one',task:{input:'Sum 3 and 5.'}})
  assert.equal(answer.status,'completed')
  assert.equal(answer.taskReview,undefined)
  assert.doesNotMatch(answer.next,/evaluate|optimization|publish|save/i)
  assert.equal(h.read().pendingSave,undefined)
  assert.equal(h.events.filter(([key])=>key==='run').length,1)
  assert.equal(loads,0)
  assert.equal((await call({action:'inspect',detail:'full'})).sessionOptimizationPreferences,null)
  assert.equal(loads,1)
})

test('workbench delivery reviews actual evidence first, then corrects only a settled gap on the same version',async t=>{
  const prompts=[]
  const options={workbench:true,build:true,auto:true,taskAnswer:'{"total":5}',onTask:input=>prompts.push(input)}
  const h=await harness(t,options)
  const context=h.service.formatOptimizationContext({id:'test-owner'},{presetId:CREATOR_ID})
  assert.match(context,/先 run_task 原题/)
  assert.ok(context.indexOf('run_task')<context.indexOf('start_optimization'))
  await h.act('install','v1')
  const tool=buildCreatorToolDefinition(h.service,null,x=>x)
  const installArgs={action:'install',experimentId:h.experimentId,versionId:'v1'}
  const receipt=JSON.parse(tool.output.render(installArgs,h.read().versions[0])[0].text)
  assert.equal(receipt.experimentId,h.experimentId)
  assert.equal(receipt.versionId,'v1')
  await assert.rejects(h.service.execute({action:'run_task',versionId:'v1',requestId:'missing',task:{input:'Report.'}},
    {agent:{session:{id:'test-owner'}},workbenchCall:true}),/requires experimentId/)
  const request={requestId:'actual',task:{input:'Report totals.',requirements:['Include the currency.'],
    delivery:{format:'json',requiredFields:['total','currency']}}}
  const run=extra=>h.act('run_task','v1',extra)
  const first=await run(request)
  assert.equal(first.status,'attention-required')
  assert.deepEqual(first.answerCheck.missing,['currency'])
  assert.deepEqual(first.taskReview.issues,['missing-fields'])
  assert.equal(first.taskReview.canRevise,true)
  assert.equal(first.taskReview.round,0)
  assert.equal(h.read().baseline,undefined)
  assert.equal((await run(request)).id,first.id)
  assert.equal(prompts.length,1)
  assert.deepEqual(Object.keys(h.service.store.state.evaluationDesigns??{}),[])
  const rendered=JSON.parse(tool.output.render({action:'run_task'},first)[0].text)
  assert.deepEqual(rendered.taskReview,first.taskReview)
  options.taskAnswer='{"total":5,"currency":"test"}'
  const fixed=await run({requestId:'repair',priorRunId:first.id,task:{input:'Supply the missing currency field.',requirements:[]}})
  assert.equal(fixed.status,'completed')
  assert.deepEqual(fixed.task.delivery,first.task.delivery)
  assert.deepEqual(fixed.task.requirements,first.task.requirements)
  assert.equal(fixed.taskReview.previousRunId,first.id)
  assert.deepEqual(fixed.taskReview.changes,{filled:['currency'],lost:[],changed:[]})
  assert.deepEqual(fixed.taskReview.previousIssues,['missing-fields'])
  assert.deepEqual(fixed.taskReview.issues,[])
  assert.equal(fixed.taskReview.round,1)
  assert.equal(fixed.taskReview.canRevise,false)
  const reviewFor=id=>h.service.summary().taskRuns.find(item=>item.id===id)?.review
  assert.deepEqual(reviewFor(first.id),{round:0,hasIssues:true,toolFailures:false})
  assert.deepEqual(reviewFor(fixed.id),{round:1,hasIssues:false,toolFailures:false})
  assert.match(prompts[1],/missing-fields/)
  assert.match(prompts[1],/Include the currency/)
  assert.equal(h.read().versions.length,1)
  assert.equal(h.events.filter(([k])=>['manager','review'].includes(k)).length,0)
  assert.equal(JSON.parse(tool.output.render({action:'run_task'},fixed)[0].text).taskReview.canRevise,false)
  h.service.setOptimizationPreferences({sessionId:'test-owner',preferences:null})
  const single=await run({...request,requestId:'single'})
  assert.equal(single.taskReview,undefined)
  assert.equal(reviewFor(single.id),undefined)
  await assert.rejects(run({requestId:'disabled',priorRunId:first.id,task:{input:'Fix.'}}),/safely paused/)
})
test('workbench receipt preserves nulls, changed fields, failure evidence and complete inspection without returning the raw trace',async t=>{
  const options={workbench:true,build:true,auto:true,spec:{...spec,tools:['web']},taskAnswer:'{"total":0,"currency":null}',
    taskCalls:()=>[{name:'web_fetch',callId:'fetch1',status:'failed',observation:{reportedOutcome:'failure'}}]}
  const h=await harness(t,options)
  await h.act('install','v1')
  const first=await h.act('run_task','v1',{requestId:'actual',task:{input:'Report totals.',delivery:{format:'json',requiredFields:['total','currency']}}})
  const tool=buildCreatorToolDefinition(h.service,null,x=>x)
  const compact=JSON.parse(tool.output.render({action:'run_task'},first)[0].text)
  assert.equal(compact.run.toolCalls,undefined)
  assert.deepEqual(compact.answerCheck.nullFields,['currency'])
  assert.match(compact.handoff.next,/explicitly null/)
  assert.equal(compact.taskReview.tools[0].name,'web_fetch')
  const detail=await h.act('inspect',null,{runId:first.id})
  assert.equal(detail.run.toolCalls[0].callId,'fetch1')
  options.taskAnswer='{"total":1,"currency":"test"}'
  const second=await h.act('run_task','v1',{requestId:'correct',priorRunId:first.id,task:{input:'Check currency.'}})
  assert.deepEqual(second.taskReview.changes,{filled:['currency'],lost:[],changed:['total']})
  assert.equal(second.answerCheck.status,'structure-verified')
})

test('unknown outcomes disallow both continuation and replay even when auto review is enabled',async t=>{
  const options={workbench:true,build:true,auto:true,spec:{...spec,tools:['web']},taskAnswer:'{}',
    taskCalls:()=>[{name:'web_fetch',callId:'unfinished',status:'outcome-unknown',dispatchDisposition:'outcome-unknown'}]}
  const h=await harness(t,options)
  await h.act('install','v1')
  const run=extra=>h.act('run_task','v1',extra)
  const first=await run({requestId:'actual',task:{input:'Report totals.',delivery:{format:'json',requiredFields:['total']}}})
  assert.ok(first.requiresReconciliation)
  assert.equal(first.taskReview.canRevise,false)
  await assert.rejects(run({requestId:'cont',priorRunId:first.id,task:{input:'Fix.'}}),/reconcile/)
  await assert.rejects(run({requestId:'repeat',sourceRunId:first.id}),/reconcile/)
  assert.equal(h.events.filter(([k])=>k==='run').length,1)
})

test('delivery arithmetic uses original input snapshots, resists changed follow-ups and separates unverified ratios',async t=>{
  const options={taskAnswer:'{"total":5}'}
  const h=await harness(t,options)
  await h.measure('v1')
  const input='Sum the amounts from the input table.'
  const task={input,files:{'rows.json':'[{"n":2},{"n":3}]'},
    calculations:[{field:'total',inputFile:'rows.json',column:'n',operation:'sum'}]}
  const run=extra=>h.act('run_task','v1',extra)
  const first=await run({requestId:'table',task})
  assert.equal(first.answerCheck.calculations.status,'passed')
  fs.writeFileSync(path.join(first.cwd,'rows.json'),'[]')
  options.taskAnswer='{"total":0}'
  const replay=await run({requestId:'table-replay',sourceRunId:first.id})
  assert.equal(replay.answerCheck.calculations.status,'mismatch')
  const follow={priorRunId:first.id,requestId:'change'}
  await assert.rejects(run({...follow,task:{input,files:{'rows.json':'[]'}}}),/change calculation inputs/)
  await assert.rejects(run({...follow,task:{input,calculations:[]}}),/change calculation rules/)
  for(const rule of [
    {operation:'sum',inputs:[1,null]},
    {operation:'count',inputs:[1],range:{lower:1,upper:0,bucket:'below'}},
    {operation:'sum',inputs:[1],range:{lower:0,upper:1,bucket:'above'}},
    {operation:'count',inputs:[1],range:{lower:0,upper:1,bucket:'other'}},
    {operation:'sum',inputFile:'unavailable.csv',column:'value'},
  ]) await assert.rejects(run({requestId:'invalid',task:{input,calculations:[{field:'total',...rule}]}}))
  assert.equal(h.events.filter(([k])=>k==='run').length,4)
  const invalid=await run({requestId:'zero',task:{input:'Compute a ratio.',calculations:[{field:'total',operation:'ratio',inputs:[0,0]}]}})
  assert.equal(invalid.status,'attention-required')
  assert.equal(invalid.answerCheck.calculations.status,'not-verified')
  options.taskAnswer='{}'
  const empty=await run({requestId:'missing',task})
  assert.equal(empty.answerCheck.status,'incomplete')
  assert.equal(empty.answerCheck.calculations.reason,'incomplete-structure')
})

test('prepared Skill uses native temporary loader, then saves only its approved portable equivalent',async t=>{
  const h=await harness(t,{preparedSkill:true})
  const v=h.read().versions[0]
  assert.equal(v.ephemeral,true)
  assert.equal(fs.existsSync(path.join(h.root,'bundles',h.experimentId)),false)
  const plan=await h.service.temporary.verify(v)
  assert.deepEqual(plan.plugins.slice(4).map(p=>p.name),['@deepseek-ai/dsh-skill-filesystem','@deepseek-ai/dsh-tool-skill'])
  assert.equal(plan.plugins[4].config.includeDefaultRoots,false)
  assert.deepEqual(plan.plugins[4].config.customSkillDirs,[path.join(h.fixture.home,'skills')])
  assert.ok(!plan.plugins.some(p=>p.name.includes('creator-base-tools')))
  await h.measure('v1')
  const oldString=h.fixture.spec.instructions
  await h.act('stage',null,{instructionsPatch:{oldString,newString:oldString+' Check formatting 1.'},
    proposal:{hypothesis:'Improve formatting',changeSummary:'Check formatting',expectedEffect:'Consistent format'}})
  await h.measure('v2')
  assert.equal(h.read().currentVersionId,'v2')
  assert.equal(h.presets.size,0)
  assert.ok(!h.events.some(([kind])=>kind==='manager'))
  const request=await h.act('publish','v2')
  const saved=await h.service.resolveSave(request.id,'confirm')
  assert.equal(h.events.filter(([kind])=>kind==='manager').length,1)
  const formal=h.read().versions.at(-1)
  assert.equal(formal.application,'applied')
  assert.equal(formal.documentDigest,formal.promptPlan.documentDigest)
  assert.deepEqual(formal.preflight.tools,['skill'])
  assert.equal(h.presets.get(saved.presetId).plugins[4].name,formal.bundle.packageName+'/creator-skills')
  await verifyBundle(formal.bundle)
})

test('temporary Skill fails closed on changed preparation, shared roots and unexpected tools',async t=>{
  const h=await harness(t,{preparedSkill:true})
  const spec=h.fixture.spec
  assert.ok(isEphemeralCandidateEligible(spec))
  for(const diff of [{tools:['web']},{dependencies:{x:'1.0.0'}},{mcps:[{}]},{customPlugins:[{}]},
    {entries:[]},{files:{'a.js':''}},{skills:[...spec.skills,...spec.skills]}])
    assert.ok(!isEphemeralCandidateEligible({...spec,...diff}))
  await h.measure('v1')
  const request=await h.act('publish','v1')
  fs.appendFileSync(h.fixture.manifest,'changed')
  await assert.rejects(h.act('run_task','v1',{requestId:'drift',task:{input:'Verify'}}),/bytes changed/)
  await assert.rejects(h.service.resolveSave(request.id,'confirm'),/bytes changed/)
  assert.ok(!h.events.some(([kind])=>kind==='manager'))
  assert.equal(h.presets.size,0)
  const shared=await harness(t,{preparedSkill:true,sibling:true})
  assert.ok(!shared.read().versions[0].ephemeral)
  const extra=await harness(t,{preparedSkill:true,tools:[{name:'skill'},{name:'web_fetch'}]})
  await extra.act('install','v1')
  assert.equal(extra.read().versions[0].preflight.status,'failed')
  assert.equal(extra.presets.size,0)
})

test('RSI reviews adding a prepared Skill to a pure prompt before temporary execution',async t=>{
  const h=await harness(t,{preparedSkill:'stage'})
  await h.measure('v1')
  const {skills,entries}=h.fixture.spec
  await h.act('stage',null,{spec:{skills,entries},proposal:{
    hypothesis:'Improve consistency',changeSummary:'Add a prepared Skill',expectedEffect:'Consistent format'}})
  assert.ok(h.read().versions.at(-1).ephemeral)
  await h.measure('v2')
  assert.equal(h.events.filter(([kind])=>kind==='review').length,1)
  assert.equal(h.presets.size,0)
})

test('replay Skill observations using the execution preset before and after saving',async t=>{
  const h=await harness(t,{preparedSkill:true,taskCalls({skillLock,onEvent}){
    const [{name,directory,installationId}]=skillLock.skills
    const resourceBase=skillLock.packageName?path.join(h.root,'node_modules',skillLock.packageName,'creator-skills',installationId):directory
    const callId='load'
    onEvent({event:{type:'tool/call',data:{callId,name:'skill',arguments:{name}}}})
    onEvent({event:{type:'tool/result',data:{message:{toolCallId:callId,content:[
      {type:'text',text:'<skill_content name="'+name+'">\nBase directory for this skill: '+resourceBase}]}}}})
    return [{callId,name:'skill',status:'completed',observation:{requestedSkill:name,loadedSkill:name,resourceBase,loadResult:'content-returned'}}]
  }})
  await h.measure('v1')
  const trial=requestId=>h.act('run_task','v1',{requestId,task:{input:'Check the totals.'}})
  const inspect=async record=>{
    const {currentDiagnostics:d}=await h.act('inspect',null,{runId:record.id})
    assert.equal(d.observationSource,'recorded-native-events')
    assert.equal(d.bindings[0].skillLoadVerified,true)
    assert.deepEqual(d.bindings,record.diagnostics.bindings)
  }
  const before=await trial('before-save')
  await inspect(before)
  const [call]=before.run.toolCalls
  assert.equal(matchesPresetTools(h.read().versions[0],before.run.evidence,
    [{...call,observation:{...call.observation,loadedSkill:'different'}}]),false)
  const request=await h.act('publish','v1')
  await h.service.resolveSave(request.id,'confirm')
  await h.restart()
  await inspect(before)
  await inspect(await trial('after-save'))
})

test('Skill directory comparison respects platform case and exact path boundaries',()=>{
  const name='check-totals',entryId='skill:fixture/'+name
  const root=path.resolve('Tmp')
  const directory=path.join(root,name)
  const spec={entries:[{id:entryId}],skills:[{entryId}]}
  const check=(resourceBase,bundled)=>taskDiagnostics(spec,{toolCalls:[{name:'skill',status:'completed',
    observation:{requestedSkill:name,loadedSkill:name,loadResult:'content-returned',resourceBase}}]},bundled).bindings[0].skillLoadVerified
  const temp={temporarySkills:[{entryId,name,directory}]}
  const formal={packageName:'@local/test',skills:[{entryId,installationId:'test'}]}
  const packaged=path.join(root,'node_modules',formal.packageName,'creator-skills','test')
  const local={...formal,bundleDirectory:path.join(root,'bundles','test','v1')}
  const linked=path.join(local.bundleDirectory,'creator-skills','test')
  assert.equal(check(linked,formal),false)
  assert.equal(check(path.join(root,'other','creator-skills','test'),local),false)
  for(const [dir,metadata] of [[directory,temp],[packaged,formal],[linked,local]]){
    assert.ok(check(dir+'/',metadata))
    assert.equal(check(dir.toUpperCase().replaceAll('\\','/'),metadata),process.platform==='win32')
    assert.equal(check(dir+'-other',metadata),false)
  }
})

test('temporary MCP requires a current green audit and preserves startup tools on save',async t=>{
  for(const risk of ['absent','amber']){
    const h=await harness(t,{mcp:risk})
    assert.ok(!h.read().versions[0].ephemeral)
  }
  for(const preparedSkill of [false,true]){
    const h=await harness(t,{mcp:'green',preparedSkill})
    const v=h.read().versions[0]
    assert.ok(v.ephemeral)
    const plan=await h.service.temporary.verify(v)
    assert.ok(!plan.plugins.some(p=>p.name.includes('creator-mcps')))
    assert.ok(!JSON.stringify(plan.plugins).includes('reports.example.org'))
    assert.equal(plan.mcps.length,1)
    await h.measure('v1')
    assert.ok(!h.events.some(([kind])=>kind==='manager'))
    const request=await h.act('publish','v1')
    await h.service.resolveSave(request.id,'confirm')
    const saved=h.read().versions[0]
    assert.equal(saved.application,'applied')
    assert.equal(saved.documentDigest,v.promptPlan.documentDigest)
    assert.deepEqual(saved.preflight.tools,[...(preparedSkill?['skill']:[]),'medical_mcp_connect'])
    await verifyBundle(saved.bundle)
  }
})

test('saving frozen MCP drafts reproduces prior runtimes without trusting arbitrary source or weakening the inventory',async t=>{
  const {createBundle,verifyBundle}=await import('../../integrations/shusheng-qingnang/lib/creator/bundles.js')
  const {createLazyMcpRuntime}=await import('../../integrations/shusheng-qingnang/lib/creator/mcp-lazy-runtime.js')
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const h=await harness(t,{build:true,workbench:true,mcp:'green'})
  const original=h.read().versions[0]
  const runtime=v=>v.bundle.files.find(f=>f.path==='creator-mcp-lazy.mjs')
  assert.equal(runtime(original).sha256,hash('export '+createLazyMcpRuntime.toString()+'\n'))
  const {service,experimentId}=h
  for(const [versionId,size,sha256] of [
    ['v2',16632,'2a3af17f20488fbb07d5f67a4882fa49ac4bb8030d05e9b91315dc9d43da2bd1'],
    ['v3',16405,'bd0d6aaee3b8d9e6d9660493bf02e486231aa4cdfa31863c7bcc76831b9c4005'],
  ]){
    const input={experimentId,versionId,spec:original.bundle.spec,selfName:service.selfName,resolveMcpAudit:service.resolveMcpCatalogAudit}
    const draft=await createBundle(h.root,{...input,preview:true})
    Object.assign(runtime(draft),{size,sha256})
    draft.bundle.digest=hash(JSON.stringify(draft.bundle.files))
    const restored=await createBundle(h.root,{...input,frozenBundle:draft.bundle})
    assert.deepEqual(restored.files,draft.bundle.files)
    assert.equal(restored.digest,draft.bundle.digest)
    await verifyBundle(restored)
    assert.equal(hash(fs.readFileSync(path.join(restored.directory,'creator-mcp-lazy.mjs'))),sha256)
  }
  const altered=structuredClone(original)
  runtime(altered).sha256='0'.repeat(64)
  await assert.rejects(service.temporary.verify(altered),/Frozen MCP runtime changed/)
  const unrelated=structuredClone(original)
  unrelated.bundle.files.find(f=>f.path==='package.json').sha256='0'.repeat(64)
  await assert.rejects(service.temporary.verify(unrelated),/Frozen temporary prompt or bundle changed/)
  await service.temporary.verify(original)
})

test('web and a green MCP can be tried, saved and compared without treating web as another MCP',async t=>{
  const options={build:true,workbench:true,mcp:'green',spec:{...spec,tools:['files','web']}}
  const h=await harness(t,options)
  const v=h.read().versions[0]
  assert.ok(v.ephemeral && v.promptPlan.builtins && v.promptPlan.mcps.length===1)
  await h.act('install','v1')
  assert.equal((await h.act('run_task','v1',{requestId:'web-mcp',task:{input:'Fetch metadata'}})).status,'completed')
  assert.ok(!h.events.some(([k])=>k==='manager'))
  await h.service.saveLibraryVersion({experimentId:h.experimentId,versionId:'v1',expectedBundleDigest:v.bundle.digest})
  const saved=h.read().versions[0]
  assert.equal(saved.application,'applied')
  assert.equal((await h.service.temporary.comparisonPlan(saved)).documentDigest,saved.documentDigest)
  const other=await harness(t,{...options,mcp:'amber',spec:{...spec,tools:['files','web']}})
  assert.ok(!other.read().versions[0].ephemeral)
})

test('child-local activation is separate from authorization, even if optional settings change after staging',async t=>{
  for(const credential of ['required','optional']){
    const h=await harness(t,{build:true,workbench:true,mcp:'green',transport:{npm:true,credential}})
    const v=h.read().versions[0], {service}=h
    assert.equal(v.ephemeral,true)
    const agent={session:{id:'test-owner'}}
    const access=async()=>service.taskPermission(h.read(),[v],{agent},{scopeId:'test',
      args:{action:'evaluate'},preauthorize:true,configuredCredentialKeys:await service.configuredMcpRecordKeys([v])})
    assert.equal((await access()).permission.status,credential==='required'?'authorization-required':'not-required')
    service.ctx.credentials={readRecord:async()=>({kind:'api-key',env:{REPORTS_KEY:'synthetic'}})}
    assert.equal((await access()).permission.status,'authorization-required')
    service.ctx.credentials={readRecord:async()=>{throw new Error('unavailable')}}
    assert.equal((await access()).permission.status,'authorization-required')
    assert.ok(!JSON.stringify(h.read()).includes('synthetic'))
  }
})

test('verified local launchers with deferred discovery activate under another session’s evaluation lease',async t=>{
  for(const kind of ['npm','python']){
    const h=await harness(t,{build:true,workbench:true,mcp:'amber',spec:{...spec,tools:['web']},
      transport:{[kind]:true,started:'unverified',credential:'optional'}})
    const {service}=h
    const release=service.acquireOperationLock('evaluate',{scopeKey:'exp:unrelated',presetMode:'read'})
    try {
      const v=h.read().versions[0]
      assert.equal(v.ephemeral,true)
      assert.equal(v.promptPlan.mcps[0].startupVerified,false)
      assert.equal((await h.act('install','v1')).application,'temporary')
      assert.ok(!h.events.some(([k])=>k==='manager'))
      assert.equal(service.presetReaders.size,1)
      assert.equal(h.presets.size,0)
      assert.equal(service.presetQueue.length,0)
      assert.equal(service.taskPermission(h.read(),[v],{agent:{session:{id:'test-owner'}}},
        {scopeId:'test',args:{action:'evaluate'},preauthorize:true}).pending.status,'authorization-required')
      fs.appendFileSync(h.mcp.entrypoint,'changed')
      await assert.rejects(service.temporary.verify(v),/changed/)
    } finally {release()}
  }
})

test('temporary MCP rejects changed preparation or catalog evidence before dispatch',async t=>{
  const h=await harness(t,{mcp:'green'})
  await h.measure('v1')
  const audit=h.service.resolveMcpCatalogAudit
  h.service.resolveMcpCatalogAudit=async()=>null
  await assert.rejects(h.act('run_task','v1',{requestId:'audit',task:{input:'Check metadata'}}),/changed/)
  h.service.resolveMcpCatalogAudit=audit
  fs.appendFileSync(h.mcp.installedPath,'invalid')
  await assert.rejects(h.act('run_task','v1',{requestId:'bytes',task:{input:'Check metadata'}}),/patch differs/)
  assert.equal(h.presets.size,0)
})

test('temporary MCP connection is child-local and checks the active preset and authorization before dialing',async t=>{
  const h=await harness(t,{mcp:'green'})
  const {temporary,runtime,ctx}=h.service
  const v=h.read().versions[0]
  const [{entryId,publicTools:[selected]}]=v.promptPlan.mcps
  const owner={id:'managed',session:{}}
  let connected=0,closed=0,failCleanup=false
  runtime.ownsAgent=agent=>agent===owner
  ctx.agents.get=id=>id===owner.id?owner:null
  const mount=()=>{
    const tools=new Map()
    const register=def=>{tools.set(def.name,def);return ()=>tools.delete(def.name)}
    const child={tools:{register,guard:()=>()=>{}},effect:fn=>fn()}
    const scope={tools:{register},plugin(plugin){
      return Object.assign(plugin.apply(child),{dispose(){closed++;tools.delete(selected);if(failCleanup)throw Error('cleanup failed')}})
    }}
    const off=temporary.mountMcps(scope,v,async scoped=>{
      connected++
      for (const name of [selected,'unselected']) scoped.tools.register({name,execute:()=>42})
    })
    const call=agent=>tools.get('medical_mcp_connect').execute({action:'connect',entryId},{agent})
    return {off,tools,call}
  }
  assert.throws(mount,/not active/)
  await temporary.use([v],{},async()=>{
    h.registry.presetForSession=()=>temporary.id(v)
    for(let i=0;i<2;i++){
      const {off,tools,call}=mount()
      assert.deepEqual([...tools.keys()],['medical_mcp_connect'])
      assert.equal((await call({id:'other'})).status,'requires-approval')
      assert.equal(connected,i)
      assert.equal((await call(owner)).status,'ready')
      assert.deepEqual([...tools.keys()],['medical_mcp_connect',selected])
      assert.equal(tools.get(selected).execute(),42)
      await off()
      assert.equal(tools.size,0)
      assert.equal(closed,i+1)
    }
    failCleanup=true
    const broken=mount()
    assert.equal((await broken.call(owner)).status,'ready')
    await assert.rejects(broken.off(),/Cannot confirm cleanup/)
    const {call,off}=mount()
    h.service.resolveMcpCatalogAudit=async()=>null
    assert.equal((await call(owner)).status,'failed')
    assert.equal(connected,3)
    await off()
  })
  assert.throws(mount,/not active/)
})

test('temporary Python connections honor the live call grant, scoped secrets, configuration pause and cleanup',async t=>{
  const h=await harness(t,{workbench:true,build:true,mcp:'amber',transport:{python:true,credential:'required',started:'unverified'}})
  const {service}=h,{temporary,runtime,ctx}=service
  const v=h.read().versions[0], [{entryId,publicTools:[selected]}]=v.promptPlan.mcps
  const parent={session:{id:'test-owner'}},agent={id:'managed',session:{id:'child'}}
  const signal=new AbortController().signal
  let dialed=0,closed=0,paused=0,configured=false
  runtime.ownsAgent=a=>a===agent
  runtime.parentForAgent=a=>a===agent?parent:undefined
  runtime.pauseForConfiguration=()=>paused++
  ctx.agents.get=id=>id===agent.id?agent:null
  ctx.credentials={readRecord:async()=>configured?{kind:'api-key',env:{REPORTS_KEY:'fixture-only-secret'}}:null}
  service.ecosystem={jobs:{control:async()=>({ownerSessionId:'other-owner'})}}
  await temporary.use([v],{},async()=>{
    h.registry.presetForSession=()=>temporary.id(v)
    const tools=new Map()
    const register=def=>{tools.set(def.name,def);return ()=>tools.delete(def.name)}
    const child={tools:{register,guard:()=>()=>{}},effect:f=>f(),get:k=>ctx[k]}
    const scope={tools:{register},plugin(plugin){
      return Object.assign(plugin.apply(child),{dispose(){closed++;tools.delete(selected)}})
    }}
    const off=temporary.mountMcps(scope,v,async (scoped,config)=>{
      dialed++
      assert.equal(config.env.REPORTS_KEY,'fixture-only-secret')
      assert.equal(config.env.FASTMCP_CHECK_FOR_UPDATES,'off')
      assert.equal(typeof config.env.NO_PROXY,'string')
      scoped.tools.register({name:selected,execute:()=>config.env.REPORTS_KEY})
    })
    const {guard}=service.taskPermission(h.read(),[v],{agent:parent},{scopeId:'test-scope',args:{action:'run_task'}})
    const call=id=>({name:'medical_mcp_connect',arguments:{action:'connect',entryId},callId:id,agent,signal})
    const invoke=exec=>tools.get(exec.name).execute(exec.arguments,exec)
    const denied=await invoke(call('outside'))
    assert.equal(denied.status,'requires-approval')
    assert.equal(dialed,0)
    const first=call('first'), pending=guard.beforeDispatch(first,signal)
    const [card]=service.authorizationSummary().pendingAuthorizations
    const input={requestId:card.requestId,decision:'approve',maxCalls:2,durationMs:60000}
    assert.throws(()=>service.resolveAuthorization({...input,sessionId:'other-owner'}),/does not belong/)
    service.resolveAuthorization({...input,sessionId:parent.session.id})
    await pending
    assert.equal(guard(first),undefined)
    assert.deepEqual(await service.beforeMcpConnect(first,{entryId}),{allowed:true,authorized:true})
    const missing=await invoke(first)
    assert.equal(missing.status,'requires-configuration',JSON.stringify(missing))
    assert.equal(dialed,0)
    assert.equal(paused,1)
    assert.equal(Object.values(service.store.state.componentConfigurationRequests)[0].ownerSessionId,parent.session.id)
    configured=true
    const second=call('second')
    await guard.beforeDispatch(second,signal)
    assert.equal(guard(second),undefined)
    assert.equal((await invoke(second)).status,'ready')
    assert.equal(dialed,1)
    assert.equal(tools.get(selected).execute(),'[redacted]')
    assert.equal(JSON.stringify(service.store.state).includes('fixture-only-secret'),false)
    await off()
    assert.ok(closed>0)
    assert.equal(tools.size,0)
  })
})

test('temporary MCP requires explicit discovery status and rechecks entrypoint bytes',async t=>{
  for(const started of [false,'failed']) {
    const unavailable=await harness(t,{mcp:'green',transport:{npm:true,started}})
    assert.ok(!unavailable.read().versions[0].ephemeral)
  }
  const h=await harness(t,{mcp:'green',transport:{npm:true}})
  const v=h.read().versions[0]
  assert.equal(v.ephemeral,true)
  assert.equal(v.promptPlan.mcps[0].config.command,process.execPath)
  await h.measure('v1')
  fs.appendFileSync(h.mcp.entrypoint,'// drift')
  await assert.rejects(h.act('run_task','v1',{requestId:'npm',task:{input:'Get metadata'}}),/preparation changed/)
  assert.equal(h.presets.size,0)
})

test('RSI reviews a prepared MCP addition and measures the candidate without installing a package',async t=>{
  const h=await harness(t,{mcp:'green',stageMcp:true})
  await h.measure('v1')
  const {entryId,operationId}=h.mcp
  await h.act('stage',null,{spec:{entries:[{id:entryId}],mcps:[{entryId,operationId}]},proposal:{
    hypothesis:'Improve consistency',changeSummary:'Select metadata lookup',expectedEffect:'Consistent format'}})
  assert.ok(h.read().versions.at(-1).ephemeral)
  await h.measure('v2')
  assert.equal(h.events.filter(([kind])=>kind==='review').length,1)
  assert.ok(!h.events.some(([kind])=>kind==='manager'))
  assert.equal(h.presets.size,0)
})

for (const via of ['drawer','publish']) test('installed workbench build accepts only its connected MCP tools via '+via,async t=>{
  const options={build:true,workbench:true,mcp:'green'}
  const h=await harness(t,options)
  await h.act('install','v1')
  if (via==='drawer') await h.service.saveLibraryVersion({experimentId:h.experimentId,versionId:'v1',expectedBundleDigest:h.read().versions[0].bundle.digest})
  else await h.service.resolveSave((await h.act('publish','v1')).id,'confirm')
  const v=h.read().versions[0]
  assert.equal(v.status,'ready')
  const base={name:'medical_mcp_connect',schemaFingerprint:v.promptPlan.connectionSchema}
  const live={name:v.promptPlan.mcps[0].publicTools[0],schemaFingerprint:'3'.repeat(64)}
  options.runTools=[base,live]
  options.taskCalls=()=>[{name:base.name,status:'completed',callId:'connect',
    observation:{connectionAction:'connect',mcpEntryId:h.mcp.entryId,connectionStatus:'ready'}}]
  const run=requestId=>h.act('run_task','v1',{requestId,task:{input:'Fetch metadata'}})
  assert.equal((await run('connect')).status,'completed')
  options.tools=options.runTools
  assert.equal((await h.act('preflight','v1')).status,'passed')
  assert.equal((await run('after')).status,'completed')
  options.tools=[base,{...live,name:'unselected'}]
  assert.equal((await h.act('preflight','v1')).status,'failed')
  await assert.rejects(run('blocked'),/Startup recheck failed/)
  options.tools=options.runTools
  assert.equal((await h.act('preflight','v1')).status,'passed')
})

test('saved MCP manual recheck preserves publishability after connection and rejects unrelated tools',async t=>{
  const options={mcp:'green',preparedSkill:true}
  const h=await harness(t,options)
  await h.measure('v1')
  const request=await h.act('publish','v1')
  await h.service.resolveSave(request.id,'confirm')
  const saved=h.read().versions[0]
  const [selected]=saved.promptPlan.mcps[0].publicTools
  const live={name:selected,schemaFingerprint:'3'.repeat(64)}
  const base=[{name:'skill',schemaFingerprint:saved.promptPlan.skillSchema},
    {name:'medical_mcp_connect',schemaFingerprint:saved.promptPlan.connectionSchema}]
  const observed=[...base,live]
  const startup={status:'preflight-completed',toolCalls:[],evidence:{presetId:saved.bundle.presetId,
    toolSetFrozen:true,skillBindingsVerified:true,toolSet:observed,preflight:{modelDispatched:false,tools:observed}}}
  assert.throws(()=>h.service.verifyPromptStartup({...saved,status:'checking'},startup),/frozen preset tools/)
  options.runTools=observed
  options.taskCalls=()=>[{name:'medical_mcp_connect',status:'completed',callId:'connect',
    observation:{connectionAction:'connect',mcpEntryId:h.mcp.entryId,connectionStatus:'ready'}}]
  assert.equal((await h.act('run_task','v1',{requestId:'connect',task:{input:'Fetch metadata'}})).status,'completed')
  options.tools=options.runTools
  const warm=await h.act('preflight','v1')
  assert.equal(warm.status,'passed',warm.error)
  assert.equal(warm.modelDispatched,false)
  assert.equal(warm.toolBodiesExecuted,false)
  assert.equal(warm.mcpConnections[0].status,'tools-visible')
  await h.service.savableVersion(h.read(),'v1')
  options.tools=[...base,{...live,name:selected+'-other'}]
  assert.equal((await h.act('preflight','v1')).status,'failed')
  await assert.rejects(h.service.savableVersion(h.read(),'v1'),/Startup check failed/)
  options.tools=options.runTools
  assert.equal((await h.act('preflight','v1')).status,'passed')
  await h.service.savableVersion(h.read(),'v1')
})

test('saved MCP connection history cannot change an RSI decision or warm later repetitions',async t=>{
  for (const warm of [true,false]) {
    const h=await harness(t,{mcp:'green',preparedSkill:true})
    await h.measure('v1')
    const save=await h.act('publish','v1')
    await h.service.resolveSave(save.id,'confirm')
    const saved=h.read().versions[0], formal=saved.bundle.presetId
    const run=h.service.runtime.run.bind(h.service.runtime), starts=[]
    const connected=new Set(warm?[formal]:[])
    h.service.runtime.run=async opts=>{
      const out=await run(opts)
      if (!opts.mcpLock) return out
      // The installed plugin shares a session across children. A child mount
      // instead pays the same synthetic discovery cost on every repetition.
      const shared=h.presets.get(opts.presetId).plugins.some(p=>p.id==='qn-med-prepared-mcps')
      if (opts.mcpLock.tools[0]===saved.promptPlan.mcps[0].publicTools[0]) {
        assert.equal(opts.skillLock.packageName,saved.bundle.packageName)
        assert.ok(h.presets.get(opts.presetId).plugins.some(p=>p.name===saved.bundle.packageName+'/creator-skills'))
      }
      const ready=shared && connected.has(opts.presetId)
      starts.push({ready,shared,mounted:!!opts.mcpLock.mount,mode:opts.executionMode})
      if (shared) connected.add(opts.presetId)
      const [name]=opts.mcpLock.tools
      out.evidence.toolSet.push({name,schemaFingerprint:'3'.repeat(64)})
      out.evidence.discoveredMcpContracts=[{name,contractFingerprint:'4'.repeat(64)}]
      out.evidence.toolSetFrozen=ready
      out.evidence.mcpLifecycle={mode:'selected-task-tools',selected:[name],refreshed:ready?[]:[name]}
      out.toolCalls=[{name,callId:'fetch',status:'completed'}]
      if (!ready) {
        out.toolCalls.unshift({name:'medical_mcp_connect',callId:'connect',status:'completed',
          observation:{connectionAction:'connect',mcpEntryId:h.mcp.entryId,connectionStatus:'ready'}})
        out.usage.requests=out.usage.reportedRequests=out.usage.reportedMessages=2
        out.usage.inputTokens+=100
        out.usage.totalTokens+=100
      }
      return out
    }
    const oldString=saved.bundle.spec.instructions
    await h.act('stage',null,{instructionsPatch:{oldString,newString:oldString+' Check formatting 1.'},
      proposal:{hypothesis:'Improve formatting',changeSummary:'Check formatting',expectedEffect:'Consistent format'}})
    await h.act('install','v2')
    const {attempt}=await h.act('evaluate','v2')
    assert.equal(attempt.decision.outcome,'accepted')
    assert.deepEqual(attempt.parent.map(p=>p.run.usage.totalTokens),[250,250])
    assert.deepEqual(attempt.candidate.map(p=>p.run.usage.totalTokens),[200,200])
    assert.deepEqual(starts,Array(4).fill({ready:false,shared:false,mounted:true,mode:'comparison'}))
    assert.deepEqual([...h.presets.keys()],[formal])
    if (warm) {
      const task=await h.act('run_task','v1',{requestId:'reuse',task:{input:'Fetch metadata'}})
      assert.equal(task.status,'completed')
      assert.deepEqual(starts.at(-1),{ready:true,shared:true,mounted:false,mode:'task'})
    }
  }
})

test('saved MCP comparison rechecks the installed preset and audit, cleaning up on failure',async t=>{
  const h=await harness(t,{mcp:'green'})
  await h.measure('v1')
  const save=await h.act('publish','v1')
  await h.service.resolveSave(save.id,'confirm')
  const v=h.read().versions[0], formal=v.bundle.presetId
  const compare=fn=>h.service.temporary.use([v],{},fn,{comparison:true})
  const original=h.presets.get(formal)
  h.presets.set(formal,{...original,plugins:original.plugins.slice(0,-1)})
  await assert.rejects(compare(()=>assert.fail('overridden preset ran')),/composition differs/)
  h.presets.set(formal,original)
  await assert.rejects(compare(async()=>{
    assert.notEqual(h.service.temporary.id(v),formal)
    h.service.resolveMcpCatalogAudit=async()=>({verified:true,risk:'green',revision:'b'.repeat(40)})
    await h.service.document(v)
  }),/catalog audit changed/)
  assert.equal(h.service.temporary.id(v),formal)
  assert.deepEqual([...h.presets.keys()],[formal])
})

test('only a native refusal or cancellation identifies an unapproved panel save',async t=>{
  const options={approvalDecision:'rejected'}
  const h=await harness(t,options)
  await h.measure('v1')
  const request=await h.act('publish','v1')
  const confirm=()=>h.service.resolveSave(request.id,'confirm')
  for (const decision of ['rejected','cancelled','unavailable']) {
    options.approvalDecision=decision
    await assert.rejects(confirm(),error=>{
      assert.equal(error.stage,'pre-dispatch')
      assert.equal(error.operationPerformed,false)
      assert.equal(error.saveDecision,decision==='unavailable'?undefined:decision)
      return true
    })
    assert.equal(h.read().pendingSave.status,'pending')
    assert.equal(h.read().versions[0].application,'temporary')
    assert.equal(h.events.filter(([k])=>k==='manager').length,0)
  }
  options.approvalDecision='allowed-once'
  options.unknown=true
  await assert.rejects(confirm(),error=>error.message==='interrupted' && error.saveDecision===undefined)
  assert.equal(h.read().operation.status,'outcome-unknown')
  assert.equal(h.events.filter(([k])=>k==='approval').length,4)
  assert.equal(h.events.filter(([k])=>k==='manager').length,1)
})

test('panel save opens a bounded native approval turn and never dispatches a model',async t=>{
  const events=[]
  let hook, idle, turn=0, active=false, outcome='denied'
  const options={onApproval({signal}){
    assert.equal(active,true,'approval must be inside a DSH turn')
    events.push('asked')
    if (outcome==='denied') throw Error('user denied')
    if (outcome==='cancelled') controller.abort(new Error('turn cancelled'))
    else assert.equal(signal.aborted,false)
  }}
  let controller
  const h=await harness(t,options)
  await h.measure('v1')
  const req=await h.act('publish','v1')
  const agent=h.service.ctx.agents.roots()[0]
  Object.assign(agent,{
    status:'idle',inbox:{nextTurn:[],nextStep:[]},
    ctx:{on(name,fn){
      assert.equal(name,'agent/pre-step')
      assert.ok(!hook)
      hook=fn
      return ()=>{hook=null}
    }},
    followup(message){
      controller=new AbortController()
      active=true
      events.push('start')
      const next=async()=>({kind:'enter',messages:[{id:'unrelated'}]})
      idle=(async()=>{
        assert.deepEqual(await hook({agent,messages:[{id:'unrelated'}]},next),await next())
        if (outcome==='concurrent') {
          const messages=[message,{id:'steering'}]
          const result=await hook({agent,messages,step:1,signal:controller.signal},async()=>({kind:'enter',messages}))
          assert.deepEqual(result.messages,[{id:'steering'}])
          active=false
          events.push('end')
          return
        }
        const result=await hook({agent,messages:[message],turn:++turn,step:1,signal:controller.signal},next)
        assert.deepEqual(result,{kind:'enter',messages:[]})
        events.push('end')
        active=false
      })()
    },
    whenIdle(){return idle}
  })
  const save=()=>h.service.resolveSave(req.id,'confirm')
  for (const scenario of ['denied','cancelled']) {
    outcome=scenario
    await assert.rejects(save(),new RegExp(scenario))
    assert.equal(h.read().pendingSave.status,'pending')
    assert.equal(h.read().operation.status,'not-dispatched')
    assert.ok(!h.events.some(([kind])=>kind==='manager'))
    assert.equal(hook,null)
  }
  outcome='concurrent'
  await assert.rejects(save(),/did not complete/)
  assert.deepEqual(events.splice(-2),['start','end'])
  assert.equal(hook,null)
  assert.ok(!h.events.some(([kind])=>kind==='manager'))
  outcome='confirmed'
  agent.inbox.nextTurn.push({id:'pending-user-input'})
  await assert.rejects(save(),/pending input/)
  assert.equal(agent.inbox.nextTurn.pop().id,'pending-user-input')
  const saved=await save()
  assert.equal(saved.version,'v1')
  assert.equal(hook,null)
  assert.deepEqual(events,Array(3).fill(['start','asked','end']).flat())
  assert.equal(h.events.filter(([kind])=>kind==='manager').length,1)
})

test('passive workbench reads skip historical source inspection and keep startup warnings',async t=>{
  const h=await harness(t,{workbench:true,auto:true})
  const review=polling=>h.service.summary({polling}).experiments[0].versions[0].compatibility
  assert.equal(review(true).sourceContract,undefined)
  assert.ok(review(true).issues.includes('startup-recheck-needed'))
  assert.ok(review(false).sourceContract)
  await h.act('install','v1')
  assert.deepEqual(review(true).issues,[])
  assert.ok(review(false).sourceContract)
})

test('workbench stops at the first unmeasurable cell and permits only a separate owner trial',async t=>{
  const h=await harness(t,{workbench:true,auto:true,contract:{...contract,tasks:[contract.tasks[0],{...contract.tasks[0],id:'t2'}]}})
  const real=h.service.runtime.run
  let calls=0
  h.service.runtime.run=async args=>{
    const r=await real(args)
    if(args.executionMode!=='comparison')return r
    assert.equal(args.timeoutMs,null)
    r.elapsedMs=288000
    if(++calls===2) {
      r.status='error'
      r.evidence.runtimeError={code:'DEGENERATE_GENERATION_LOOP'}
    }
    return r
  }
  const result=await h.measure('v1')
  assert.equal(calls,2)
  assert.equal(result.attempt.candidate.length,2)
  assert.equal(result.attempt.candidate[0].assessment.quality,1)
  assert.equal(result.attempt.candidateSummary.quality,null)
  assert.equal(result.stopReason,'measurement-incomplete')
  assert.match(result.next,/run_task.*v1/)
  assert.equal(result.currentVersionId,null)
  const getTrial=()=>h.act('run_task','v1',{requestId:'original',task:{input:'The original task'}})
  const version=h.read().versions[0]
  assert.equal(version.status,'attention-required')
  const detail=await h.service.inspectLibrary(h.experimentId)
  assert.equal(detail.versionAvailability[0].canSave,false)
  assert.equal(detail.versionAvailability[0].reason,undefined)
  assert.equal((await h.act('preflight','v1')).status,'passed')
  assert.equal(h.read().versions[0].status,'attention-required')
  const trial=await getTrial()
  assert.equal(trial.status,'completed')
  assert.equal((await getTrial()).id,trial.id)
  assert.equal(h.read().currentVersionId,null)
  await assert.rejects(h.act('publish','v1'),/usable version/)
  await assert.rejects(h.act('evaluate','v1'),/evaluated once/)
  await assert.rejects(h.service.execute({action:'run_task',experimentId:h.experimentId,versionId:'v1',requestId:'elsewhere',task:{input:'test'}},
    {agent:{session:{id:'other'}},workbenchCall:true}),/Other conversations/)
  const bad=h.read()
  bad.baseline.candidate.at(-1).run.evidence.toolPolicyViolation=true
  h.service.store.put(bad)
  await assert.rejects(h.act('run_task','v1',{requestId:'blocked',task:{input:'test'}}),/usable version/)
})

test('a paired error skips outstanding cells and keeps the accepted version available',async t=>{
  const h=await harness(t,{workbench:true,auto:true})
  await h.measure('v1')
  await h.act('stage',null,{proposal:{hypothesis:'Shorter output',changeSummary:'Use compact JSON',expectedEffect:'Reduce tokens'},spec:{instructions:'Check formatting 1.'}})
  const real=h.service.runtime.run
  h.service.runtime.run=async args=>{
    const run=await real(args)
    if(args.executionMode==='comparison' && args.presetId!==REVIEWER_ID)run.status='error'
    return run
  }
  const failed=await h.measure('v2')
  assert.equal(failed.currentVersionId,'v1')
  assert.equal(failed.stopReason,'measurement-incomplete')
  assert.match(failed.next,/run_task.*v1/)
  assert.equal(failed.attempt.candidate.length,1)
  assert.equal(h.read().noImprovement,0)
  await assert.rejects(h.act('run_task','v2',{requestId:'bad-pair',task:{input:'test'}}),/usable version/)
})

test('a clean perfect baseline finishes without a diagnostic model call',async t=>{
  const h=await harness(t,{workbench:true,auto:true})
  const baseline=await h.measure('v1')
  assert.equal(baseline.attempt.candidateSummary.quality,1)
  assert.equal(baseline.autoDiagnosis,undefined)
  assert.equal(h.events.filter(([k])=>k==='review').length,0)
  assert.equal(h.read().attempts.length,0)
})

for (const mode of ['compare-candidate','no-proposal','diagnosis-unavailable']) test('workbench diagnoses a perfect score with a tool failure: '+mode,async t=>{
  const proposal={intervention:'instructions',hypothesis:'Shorter output',changeSummary:'Use compact JSON',
    expectedEffect:'Reduce tokens',verification:'Compare tokens',evidenceRefs:['cell:candidate:0:0']}
  const h=await harness(t,{workbench:true,auto:true,spec:{...spec,tools:['web']},
    targetCalls:[{name:'web_fetch',status:'failed',callId:'bad-connection'}],review:input=>{
    if(!input.includes('public-trajectory'))return {allowed:true,reason:'Bounded change.',issues:[],violationCategories:[],publicFeedback:''}
    if(mode==='diagnosis-unavailable')return {summary:'invalid'}
    return {summary:'Evaluate efficiency',findings:[],limitations:[],proposal:mode==='compare-candidate'?proposal:null}
  }})
  const baseline=await h.measure('v1')
  assert.equal(baseline.attempt.candidateSummary.quality,1)
  assert.equal(h.read().baseline.followUp.action,mode)
  assert.equal(h.read().currentVersionId,'v1')
  assert.equal(h.read().attempts.length,0)
  assert.equal(h.read().baseline.diagnoses.length,1)
  if(mode==='compare-candidate'){
    assert.match(baseline.next,/stage one/)
    const diagnosisId=baseline.autoDiagnosis.id
    const {hypothesis,changeSummary,expectedEffect}=proposal
    await h.act('stage',null,{diagnosisId,proposal:{hypothesis,changeSummary,expectedEffect},spec:{instructions:'Check formatting 1.'}})
    const paired=await h.measure('v2')
    assert.equal(paired.attempt.decision.accepted,true)
    assert.equal(h.read().attempts.length,1)
    assert.equal(h.read().versions[1].trajectoryEvidence.diagnosisId,diagnosisId)
    assert.equal(paired.autoDiagnosis,undefined)
  }
})

test('quick save is offered only for the completed session, exact accepted version and unsaved target',()=>{
  const src=fs.readFileSync(new URL('../../integrations/shusheng-qingnang/client.js',import.meta.url),'utf8')
  const select=vm.runInNewContext(src.slice(src.indexOf('function workbenchSaveTarget('),src.indexOf('function CreatorRecords('))+';workbenchSaveTarget')
  const e={id:'exp',mode:'optimize',ownerSessionId:'mine'}
  const v={id:'v1',presetId:'p',bundleDigest:'digest',preflight:{status:'passed'},status:'accepted',application:'temporary'}
  const r={status:'completed',experimentId:e.id,versionId:v.id,ownerSessionId:'mine'}
  assert.equal(select(e,v,r,[]).requiresInstall,true)
  assert.equal(select(e,v,{...r,ownerSessionId:'else'},[]),null)
  assert.equal(select(e,{...v,status:'ready'},r,[]),null)
  assert.equal(select(e,v,r,[{id:e.id,version:v.id}]),null)
})

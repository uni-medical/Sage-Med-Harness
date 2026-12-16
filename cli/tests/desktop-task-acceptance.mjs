// Run via test-workbench-desktop.mjs under ELECTRON_RUN_AS_NODE, with no active Profile.
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {STANDARD_ID} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import {registerStandardTools,createTaskContext} from '../../integrations/shusheng-qingnang/lib/creator/standard-runtime.js'
import {registerTaskRefinement} from '../../integrations/shusheng-qingnang/lib/creator/task-refinement.js'
import {scopedExecution} from '../../integrations/shusheng-qingnang/lib/creator/tools.js'

assert.ok(process.env.DSH_ASAR_ROOT || process.versions.electron && process.env.ELECTRON_RUN_AS_NODE==='1','Use the Desktop test launcher or specify an isolated runtime root')
const asar=process.env.DSH_ASAR_ROOT || path.join(path.dirname(process.execPath),'resources','app.asar')
const load=name=>import(pathToFileURL(path.join(asar,'node_modules','@deepseek-ai',name,'lib','index.js')).href)
const {Context}=await load('cordis')
const sessions=await load('dsh-session')
async function createSession(id,events) {
  if (sessions.Session?.create) return sessions.Session.create(id,events)
  const {ArraySessionData}=await load('dsh-session-data')
  const {Session}=await load('dsh-session-store')
  const log=sessions.checkSessionLog(id,undefined,events,undefined,'snapshot')
  return Session.fromData(new ArraySessionData(log,{}),{mode:'create'})
}
const {ToolsService}=await load('dsh-tools')
const modern=typeof ToolsService.prototype.getAll==='function'
const registry=await load(modern?'dsh-tool-registry-native':'dsh-tool-executor-native')
const {createScope}=await load('dsh-scope')

const calc={field:'mg',operation:'product',inputs:[2.5,1000]}
const numeric={requiredFields:['mg'],calculations:[calc]}
const lookup='mcp__fixture__lookup'
const scenarios=[
  {id:'conversion',request:'Convert 2.5 g to mg. Return JSON with mg.',answer:numeric,
    draft:{mg:250},revision:{mg:2500},dimension:'calculation'},
  {id:'references',request:'List the PMID and versioned VCV identifier in the supplied synthetic result.',
    answer:{requiredFields:['pmid','variant'],verifySources:true},
    draft:{pmid:12345,variant:'VCV000000123.3',otherPmid:99999},
    revision:{pmid:12345,variant:'VCV000000123.2'},dimension:'sources'},
  {id:'rollback',request:'Write report.json with 2.5 g in mg and a note.',
    files:[{path:'report.json',requiredFields:['mg','note'],calculations:[calc]}],
    draft:{mg:2500},revision:{mg:250,note:'Added a note'},dimension:'structure'},
  {id:'first-pass',request:'Convert 2.5 g to mg. Label mass below 2500 mg A, otherwise B. Return mg and band.',
    answer:{...numeric,requiredFields:['mg','band']},draft:{mg:2500,band:'B'},dimension:'calculation'},
]

async function exercise(scenario,managed,root) {
  const {id,request,answer,files,draft,revision,dimension}=scenario
  const preset=managed?'qn-med:offline':STANDARD_ID
  const session=await createSession('fixture-'+id,[
    {type:'turn/start',seq:0,time:1,data:{turn:1}},
    {type:'user/message',seq:1,time:2,surfaceOp:'append',data:{id:'user-1',role:'user',source:{kind:'user'},
      content:[{type:'text',text:request}]}}
  ])
  const agent={session},ctx=new Context()
  const report=path.join(root,'report.json')
  let writes=0,installs=0,models=0
  const guard=file=>{assert.equal(file,report);return file}
  ctx.provide('agents',{roots:()=>[agent]})
  ctx.provide('agentPresets',{presetForSession:()=>preset})
  ctx.provide('systemPrompt',{tools:()=>()=>{}})
  ctx.provide('workingDirectory',{ensure:async()=>root})
  ctx.provide('sandboxPolicy',{resolve:()=>({mode:'workspace-write',workspaceRoot:root})})
  ctx.provide('fs',{resolve:guard,processPath:guard,readBytes:file=>readFileSync(guard(file)),
    writeText(file,text){writeFileSync(guard(file),text);return {version:++writes}}})
  const tools=new ToolsService(ctx)
  const scope=createScope(ctx,agent)
  agent.ctx=scope.ctx
  const service=new CreatorService(ctx,{root:path.join(root,'state'),selfName:'sagemed-harness',runtime:{
    ownsAgent:()=>false,capabilities:()=>({missing:{}}),
    installBundle(){installs++;assert.fail('Unexpected installation')},
    run(){models++;assert.fail('Unexpected model dispatch')},
  }})
  const dispose=[]
  try {
    dispose.push(modern ? tools.setRoot(new registry.NativeToolRegistry()) : tools.setExecutor(new registry.NativeToolExecutor(ctx)))
    if (managed) {
      service.store.put({id:'saved',name:'Offline',ownerSessionId:'other',mode:'build',attempts:[],contract:{},versions:[
        {id:'v1',status:'accepted',application:'applied',bundle:{presetId:preset,spec:{tools:['@deepseek-ai/dsh-tool-fs']}}}]})
      dispose.push(registerTaskRefinement(agent.ctx.tools,service,exec=>scopedExecution(ctx,exec),createTaskContext,agent))
    } else dispose.push(registerStandardTools(agent.ctx,service,{}))
    if (id==='references') {
      // The native executor settles this fixture. No connection to an MCP server is opened.
      dispose.push(agent.ctx.tools.register({name:lookup,description:'Return a synthetic record',
        parameters:{type:'object',properties:{}},output:{schema:{type:'object'},render:(_,v)=>[{type:'text',text:JSON.stringify(v)}]},
        execute:async()=>({requestedId:'PMID:99999',records:[{pmid:12345,variant:'VCV000000123.2'}]})}))
    }
    const experiments=structuredClone(service.store.state.experiments)
    const signal=new AbortController().signal
    const resolve=()=>modern ? undefined : tools.resolve({agent,signal})
    const visible=async()=>(modern ? tools.getAll(agent) : tools.definitions(agent,await resolve())).some(t=>t.name==='med_task_refine')
    const guidance=()=>service.formatOptimizationContext(session,{presetId:preset,isManagedAgent:managed,experimentId:managed?'saved':null})
    assert.equal(await visible(),false)
    assert.equal(guidance(),'')
    service.setOptimizationPreferences({sessionId:session.id,preferences:{}})
    assert.equal(await visible(),true)
    assert.match(guidance(),/默认只改进本轮任务成果.*med_task_refine/)
    let step=0
    const call=async(args,name='med_task_refine',expectStop=false)=>{
      const callId='qa-'+(++step)
      const batch=await tools.execute({agent,signal,toolSet:await resolve(),log:{turn:1,step},
        calls:[{id:callId,name,arguments:JSON.stringify(args)}]})
      const [start,end]=session.ownEvents().slice(-2)
      assert.equal(start.type,'tool/call')
      assert.equal(start.data.callId,callId)
      assert.equal(end.type,'tool/result')
      const msg=end.data.message
      assert.equal(msg.toolCallId,callId)
      assert.equal(batch.results.length,1)
      const text=msg.content.map(c=>c.text).join('')
      if (expectStop) {
        assert.equal(msg.isError,true)
        assert.match(text,/Refinement stopped/)
        return
      }
      assert.ok(!msg.isError,text)
      return JSON.parse(text)
    }
    const started=performance.now()
    const begin=await call({action:'begin',...(files?{files}:{answer})})
    assert.equal(begin.maxRounds,1)
    if(id==='references') await call({},lookup)
    const verify=(round,value)=>{
      const text=JSON.stringify(value)
      if(files)writeFileSync(report,text)
      return call({action:'verify',round,...(files?{}:{text})})
    }
    const initial=await verify(0,draft)
    assert.equal(initial.verification[dimension],revision?'incomplete':'passed')
    assert.equal(initial.next,revision?'repair-and-verify':'review-and-verify')
    if(id==='conversion')assert.equal(initial.checks.find(c=>c.dimension==='calculation').expected,2500)
    if(id==='references')assert.deepEqual(initial.checks.at(-1).matches.filter(m=>!m.receipt).map(m=>m.id),['VCV000000123.3','PMID:99999'])
    const final=revision?await verify(1,revision):await call({action:'verify',round:1,review:{checked:'Checked the conversion and the inclusive boundary against the request.'}})
    const rollback=id==='rollback'
    const best=revision && !rollback?1:0
    assert.equal(final.bestRevision,best)
    assert.equal(final.next,'return-best')
    assert.equal(final.status,rollback?'round-limit':'checks-passed')
    assert.equal(final.verification[dimension],rollback?'incomplete':'passed')
    if(rollback){
      assert.equal(final.latest.kept,false)
      assert.equal(final.verification.calculation,'passed')
      assert.equal(final.latest.checks.find(c=>c.dimension==='calculation').passed,false)
    }
    assert.equal(final.round,1)
    if(id==='references'){
      const cited=final.checks.at(-1).matches
      assert.equal(cited.length,2)
      assert.ok(cited.every(m=>m.receipt?.tool===lookup && m.receipt.callId==='qa-2'))
    }
    const delivery=await call({action:'deliver'})
    const elapsedMs=Math.round(performance.now()-started)
    assert.equal(files?readFileSync(report,'utf8'):delivery.bestText,JSON.stringify(best?revision:draft))
    if(id==='first-pass'){
      // Test oracle only. The workbench verifier does not infer the meaning of a label.
      const {mg,band}=JSON.parse(delivery.bestText)
      assert.equal(band,mg<2500?'A':'B')
    }
    assert.equal(writes,rollback?1:0)
    await call({action:'verify',round:2},'med_task_refine',true)
    const progress=service.summary().taskRefinements[session.id]
    assert.equal(progress.round,final.round)
    assert.equal(progress.status,final.status)
    assert.equal(progress.bestRevision,best)
    assert.deepEqual(progress.verification,delivery.verification)
    assert.deepEqual(service.store.state.experiments,experiments)
    assert.equal(installs,0)
    assert.equal(models,0)
    const calls=session.ownEvents().filter(e=>e.type==='tool/call')
    assert.equal(calls.length,step)
    assert.deepEqual(calls.filter(e=>e.data.name!=='med_task_refine').map(e=>e.data.name),id==='references'?[lookup]:[])
    service.setOptimizationPreferences({sessionId:session.id,preferences:null})
    assert.equal(await visible(),false)
    assert.equal(guidance(),'')
    return {entry:managed?'managed':'standard',id,elapsedMs,round:progress.round,bestRevision:progress.bestRevision,
      status:progress.status,initial:initial.verification[dimension],verification:progress.verification,
      restoredFiles:writes,installs,models}
  } finally {
    for(const off of dispose.reverse())await off()
    service.store.close()
    await scope.dispose()
  }
}

const rows=[]
for (const managed of [false,true]) for (const scenario of scenarios) {
  const root=mkdtempSync(path.join(tmpdir(),'qn-single-task-'))
  try { rows.push(await exercise(scenario,managed,root)) }
  finally { rmSync(root,{recursive:true,force:true}) }
}
console.log(JSON.stringify({mode:'offline-native-executor',electron:process.versions.electron,rows}))

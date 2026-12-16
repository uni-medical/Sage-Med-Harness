// Local, opt-in test against installed Desktop modules. No live Profile, LLM or network.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import {tmpdir} from 'node:os'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import {registerTaskRefinement} from '../../integrations/shusheng-qingnang/lib/creator/task-refinement.js'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { restrictCreatorDiscovery } from '../../integrations/shusheng-qingnang/lib/creator/host.js'
import { STANDARD_ID } from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import { optimizationPolicy } from '../../integrations/shusheng-qingnang/lib/creator/optimization-policy.js'

const exe = process.env.DSH_DESKTOP_EXE || 'C:/Program Files/DSH Desktop/DSH Desktop.exe'
if (!process.versions.electron) {
  const runDesktop = url => {
    const env = {...process.env, ELECTRON_RUN_AS_NODE:'1'}
    delete env.NODE_TEST_CONTEXT
    return execFileSync(exe,[fileURLToPath(url)],{env,timeout:30000,windowsHide:true,encoding:'utf8'})
  }
  test('Desktop tool registration and active-turn integration', {skip:!existsSync(exe)}, () => {
    assert.match(runDesktop(import.meta.url),/DESKTOP_WORKBENCH_OK/)
  })
  test('Desktop native executor settles single-task revisions without a live Profile', {skip:!existsSync(exe)}, t => {
    const report=JSON.parse(runDesktop(new URL('./desktop-task-acceptance.mjs',import.meta.url)))
    assert.equal(report.mode,'offline-native-executor')
    assert.equal(report.rows.length,8)
    for(const entry of ['standard','managed']){
      const rows=report.rows.filter(r=>r.entry===entry)
      assert.deepEqual(rows.map(r=>[r.id,r.round,r.bestRevision]),[
        ['conversion',1,1],['references',1,1],['rollback',1,0],['first-pass',1,0],
      ])
      t.diagnostic(entry+' · '+rows.map(r=>r.id+' '+r.elapsedMs+' ms').join(' · '))
    }
  })
} else {
  const asar = process.env.DSH_ASAR_ROOT || path.join(path.dirname(process.execPath),'resources','app.asar')
  const load = name => import(pathToFileURL(path.join(asar,'node_modules','@deepseek-ai',name,'lib','index.js')).href)
  const {Context} = await load('cordis')
  const {ToolsService} = await load('dsh-tools')
  const {createScope} = await load('dsh-scope')
  const {Session} = await load('dsh-session')
  const ctx = new Context()
  ctx.provide('systemPrompt',{tools:()=>()=>{}})
  ctx.provide('agentPresets',{presetForSession:()=>STANDARD_ID})
  const tools = new ToolsService(ctx)
  const session = Session.create('qa-local',[
    {type:'turn/start',time:1,seq:0,data:{turn:1}},
    {type:'user/message',time:2,seq:1,surfaceOp:'append',data:{id:'msg-1',role:'user',source:{kind:'user'},content:[{type:'text',text:'自动优化两轮'}]}},
    {type:'tool/call',time:3,seq:2,data:{callId:'fixture-call',name:'med_http_query',arguments:{}}},
    {type:'tool/result',time:4,seq:3,surfaceOp:'append',data:{message:{id:'msg-2',role:'tool',source:{kind:'tool',callId:'fixture-call'},toolCallId:'fixture-call',content:[{type:'text',text:JSON.stringify({ok:true,status:200,json:{pmid:12345}})}]}}},
  ])
  assert.throws(()=>optimizationPolicy(session,ctx,null), /OPTIMIZATION_NOT_REQUESTED/)
  assert.equal(optimizationPolicy(session,ctx,{preferences:{maxRounds:1}}).maxRounds,1)
  const agent = {session}
  const scope = createScope(ctx,agent)
  agent.ctx = scope.ctx
  const definition = name=>({name,description:name,parameters:{type:'object',properties:{}},
    output:{schema:{type:'object',properties:{}},render:()=>[]},execute:async()=>({})})
  const disposers = []
  let changes=0
  ctx.on('tools/change',()=>{changes++})
  const offNoise = tools.register(definition('foreign_global'))
  const offAllowed = tools.register(definition('working_directory'))
  const offTeam = agent.ctx.tools.register(definition('spawn_teammate'))
  try {
    restrictCreatorDiscovery(ctx,{agent},disposers,new AbortController().signal)
    for(let i=0;i<100;i++) {
      const dispose = tools.register(definition('reloaded_global'))
      await new Promise(resolve=>setImmediate(resolve))
      assert.deepEqual(tools.definitions(agent).map(x=>x.name).sort(),['spawn_teammate','working_directory'])
      dispose()
    }
    await new Promise(resolve=>setImmediate(resolve))
    const settled=changes
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(changes,settled)
    assert.ok(changes>=200 && changes<=205,'Unexpected event amplification: '+changes)
    const root=mkdtempSync(path.join(tmpdir(),'qn-native-refine-'))
    try {
      const service=new CreatorService(ctx,{root,selfName:'sagemed-harness',runtime:{}})
      const off=registerTaskRefinement(agent.ctx.tools,service,x=>x,undefined,agent)
      const refine=async()=>tools.definitions(agent,await tools.resolve({agent,signal:new AbortController().signal})).find(d=>d.name==='med_task_refine')
      assert.equal(await refine(),undefined)
      service.setOptimizationPreferences({sessionId:session.id,preferences:{}})
      const tool=await refine()
      assert.ok(tool)
      await tool.execute({action:'begin',answer:{requiredFields:['name'],requiredIds:['PMID:12345'],calculations:[{field:'sum',operation:'sum',inputs:[1,2]}]}},{agent})
      const draft=await tool.execute({action:'verify',round:0,text:'{"name":"demo","sum":3,"pmid":12345}'},{agent})
      assert.equal(draft.next,'review-and-verify')
      const result=await tool.execute({action:'verify',round:1,review:{checked:'Compared the sum and PMID against the original data.'}},{agent})
      assert.equal(result.round,1)
      assert.equal(result.next,'return-best')
      assert.equal(result.maxRounds,1)
      assert.equal(result.verification.calculation,'passed')
      assert.equal(result.verification.sources,'passed')
      off()
      service.store.close()
    } finally {rmSync(root,{recursive:true,force:true})}
    console.log('DESKTOP_WORKBENCH_OK',changes)
  } finally {
    for (const off of disposers.reverse()) off()
    offTeam(); offNoise(); offAllowed()
    await scope.dispose()
  }
}

/** Opt-in smoke test. Run with a DSH runtime directory and a standalone SageMed archive. */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, readFileSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

const [runtime, archive] = process.argv.slice(2)
assert(runtime && archive, 'Expected <runtime directory> <standalone.tgz>')
const modules = resolve(runtime, 'node_modules', '@deepseek-ai')
const profile = 'web'
if (!process.env.SAGEMED_SMOKE_CHILD) {
  const home = mkdtempSync(join(tmpdir(), 'sagemed-host-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|home|appdata|localappdata|programdata|systemdrive|programfiles)$/i.test(k)))
  Object.assign(env,{DSH_HOME:home, DSH_TELEMETRY_DISABLED:'1', SAGEMED_SMOKE_CHILD:home, NPM_CONFIG_USERCONFIG:join(home,'empty.npmrc')})
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE='1'
  const run = args => execFileSync(process.execPath,args,{env,cwd:home,windowsHide:true,timeout:120000,encoding:'utf8'})
  try {
    // DSH client HMR watches ctime. Adding or deleting a pnpm hard link in
    // this disposable profile can otherwise unload another profile's panel.
    run([join(modules,'dsh','lib','bin.js'),'plugin','--profile',profile,'add','--offline','--ignore-scripts',
      '--config.package-import-method=copy',resolve(archive)])
    const client=join(home,'profiles',profile,'node_modules','sagemed-harness','client.js')
    assert.equal(statSync(client).nlink,1,'The test client must not share a pnpm hard link with a live profile')
    if(process.platform==='win32') env.USERPROFILE=home // Isolate short component paths too.
    const result = run([fileURLToPath(import.meta.url),resolve(runtime),resolve(archive)])
    const receipt = result.split(/\r?\n/).find(s=>s.startsWith('SAGEMED_SMOKE '))
    assert.ok(receipt,'Missing smoke receipt')
    console.log(receipt)
  } finally { rmSync(home,{recursive:true,force:true}) }
} else {
  assert.equal(process.cwd(),process.env.SAGEMED_SMOKE_CHILD)
  assert.equal(process.env.DSH_HOME,process.cwd())
  const load=(name,file='index.js')=>import(pathToFileURL(join(modules,name,'lib',file)).href)
  const {runProfile}=await load('dsh','profile-boot.js')
  const {createLaunchEnvironmentSnapshot}=await load('dsh-launch-environment')
  const {LlmAdapter,createUserMessage}=await load('dsh-llm')
  const pkg=join(process.cwd(),'profiles',profile,'node_modules','sagemed-harness')
  const {CreatorService}=await import(pathToFileURL(join(pkg,'lib/creator/service.js')).href)
  // Observe the installed service on first agent creation, leaving the lifecycle hook intact.
  const original=CreatorService.prototype.skipWorkbenchHooks
  let service
  CreatorService.prototype.skipWorkbenchHooks=function (...args) {
    service=this
    return original.apply(this,args)
  }
  const environment=createLaunchEnvironmentSnapshot([{source:'process',values:process.env}])
  const {ctx,shutdown}=await runProfile({environment,profile,patchFiles:[],args:['--no-open','--host','127.0.0.1','--port','0']})
  let success=false
  try {
    let reviews=0, targets=0, testingBuiltins=false, repeatStep=0, repeatNoticed=false
    let mcp,gated,stdioReceipt=false,parallelConnect=false,fullAccessStep=0
    const held=Promise.withResolvers(),release=Promise.withResolvers()
    class Synthetic extends LlmAdapter {
      async *stream(options) {
        if (testingBuiltins) assert.ok(options.tools?.length>0)
        else assert.equal(options.tools?.length??0,0)
        const prompt=JSON.stringify(options.messages)
        if (prompt.includes('hold-synthetic-original')) {
          held.resolve()
          await release.promise
        }
        const fullAccess=prompt.includes('check-dsh-full-access')
        if (fullAccess || prompt.includes('check-progress-feedback')) {
          if(fullAccess) fullAccessStep++
          else repeatStep++
          if(repeatStep===3) repeatNoticed=prompt.includes('same text for the same input')
          const next=fullAccess ? [
            ['medical_mcp_connect',{action:'connect',entryId:gated.entryId}],
            [gated.publicTool,{}]
          ][fullAccessStep-1] : [
            ['med_calc',{code:'38+26'}],
            ['med_calc',{code:'38+26'}],
            ['medical_mcp_connect',{action:'connect',entryId:mcp.entryId}],
            [mcp.publicTool,{}]
          ][repeatStep-1]
          if(next){
            const calls=!fullAccess && repeatStep===3?[
              ['medical_mcp_connect',{action:'connect',entryId:gated.entryId}],next
            ]:[next]
            for (const [index,[name,args]] of calls.entries()) {
              assert.ok(options.tools.some(t=>t.name===name),'Expected active tool '+name)
              assert.ok(!options.tools.some(t=>t.name.endsWith('__not_selected')))
              const block={type:'tool-call',id:fullAccess?'access-'+fullAccessStep:'compute-'+repeatStep+'-'+index,name,arguments:JSON.stringify(args)}
              yield {type:'block-start',index,blockType:block.type}
              yield {type:'tool-call-delta',index,id:block.id,name:block.name,argumentsDelta:block.arguments}
              yield {type:'block-end',index,block}
            }
            yield {type:'usage',usage:{inputTokens:12,outputTokens:6,totalTokens:18}}
            yield {type:'finish',reason:'tool-calls'}
            return
          }
          stdioReceipt=prompt.includes('synthetic-stdio-receipt')
        }
        const review=prompt.includes('pre-measurement Critic')
        // Force a gain and then a regression. Ties legitimately depend on wall time.
        const answer=prompt.includes('Check the operands.') && !prompt.includes('Avoid formatting.') ? 65 : 64
        if (review) reviews++
        else targets++
        const text=JSON.stringify(review ? {allowed:true,issues:[],reason:'Synthetic fixture',violationCategories:[],diffRefs:[]} : prompt.includes('include-the-unit') ? {answer,unit:'items'} : {answer})
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'text-delta',index:0,text}
        yield {type:'block-end',index:0,block:{type:'text',text}}
        yield {type:'usage',usage:{inputTokens:12,outputTokens:6,totalTokens:18}}
        yield {type:'finish',reason:'stop'}
      }
    }
    ctx.llm.registerAdapter(['synthetic'],new Synthetic())
    const agentPreset='qingnang-creator:medical-create'
    const handle=await ctx.agents.create({sessionId:randomUUID(),meta:{cwd:process.cwd(),agentPreset},
      setup:async c=>{await ctx.agentPresets.mount(c,agentPreset)},agentOptions:{provider:'synthetic',model:'fixture'}})
    CreatorService.prototype.skipWorkbenchHooks=original
    const {agent}=handle
    assert.ok(service)
    assert.ok(!service.summary().environmentWarnings.some(value=>value.includes('dsh-experimental-agent-team-profile')))
    const lookup = async name => {
      const step = ctx.tools.resolve && await ctx.tools.resolve({agent,modelSelection:agent.model.current(),signal:new AbortController().signal})
      return ctx.tools.get(name,agent,step)
    }
    assert.ok(await lookup('med_cli'))
    assert.ok(await lookup('medical_creator'))
    assert.ok(await lookup('skill'))
    for(const name of ['med_task_refine','med_http_query','med_calc','web_fetch','web_search','med_activate_component','pwsh','bash'])
      assert.equal(await lookup(name),undefined,name)
    service.setOptimizationPreferences({sessionId:agent.session.id,preferences:{}})
    assert.ok(await lookup('medical_creator'))
    assert.equal(await lookup('med_task_refine'),undefined)
    assert.match(service.formatOptimizationContext(agent.session,{presetId:agentPreset}),/RSI/)
    service.setOptimizationPreferences({sessionId:agent.session.id,preferences:null})
    // The parent bounds the whole smoke. Do not share an expiring signal across independent tasks.
    const exec={agent,signal:new AbortController().signal,callId:'smoke',cwd:process.cwd()}
    const list=async()=> (await ctx.agentPresets.list()).map(x=>x.id).sort()
    const before=await list()
    const contract={name:'Synthetic addition',maxRounds:2,patience:2,timeoutMs:30000,
      evaluation:{protocol:'rsi-v3',mode:'checks',repetitions:2,qualityFloor:null,minGain:0.01,acceptancePolicy:'quality-first'},
      tasks:[{id:'t1',input:'Add 38 and 27. Return JSON with key answer.',files:{},outputFile:null,
        checks:[{type:'json-field-equals',path:'/answer',value:65,role:'quality'}],
        calibration:[{output:'{"answer":65}',valid:true,quality:1},{output:'{"answer":11}',valid:true,quality:0}]}]}
    const spec={name:'Addition',instructions:'Solve the arithmetic task. Return one JSON object.',tools:[]}
    const ordinary={...exec,workbenchCall:true}
    const draft=await service.execute({action:'create',mode:'build',spec},ordinary)
    const id={experimentId:draft.experimentId,versionId:'v1'}
    assert.equal((await service.execute({...id,action:'install'},ordinary)).application,'temporary')
    const task=await service.execute({...id,action:'run_task',requestId:'plain-task',task:{input:'Add 38 and 26.'}},ordinary)
    assert.equal(task.status,'completed',JSON.stringify(task.error))
    assert.deepEqual(await list(),before)
    assert.equal(targets,1)
    assert.equal(reviews,0)
    testingBuiltins=true
    const built=await service.execute({action:'create',mode:'build',spec:{...spec,tools:['files','web','todo']}},ordinary)
    const builtId={experimentId:built.experimentId,versionId:'v1'}
    const active=await service.execute({...builtId,action:'install'},ordinary)
    assert.equal(active.application,'temporary')
    assert.equal(active.preflight.status,'passed',JSON.stringify(active.preflight))
    for(const name of ['med_calc','med_http_query','web_fetch','read','write','present','todo_write'])
      assert.ok(active.preflight.tools.includes(name),name)
    const builtRun=await service.execute({...builtId,action:'run_task',requestId:'builtin-task',task:{input:'Add 38 and 26.'}},ordinary)
    assert.equal(builtRun.status,'completed',JSON.stringify(builtRun.run?.evidence?.runtimeError??builtRun.error))
    assert.deepEqual(await list(),before)
    const defaults=await service.execute({action:'create',mode:'build',spec:{name:'Files',instructions:spec.instructions}},ordinary)
    const defaultActivation=await service.execute({experimentId:defaults.experimentId,versionId:'v1',action:'install'},ordinary)
    assert.equal(defaultActivation.application,'temporary')
    assert.equal(defaultActivation.preflight.status,'passed',JSON.stringify(defaultActivation.preflight))
    for(const name of ['read','glob','grep','med_calc']) assert.ok(defaultActivation.preflight.tools.includes(name))
    assert.deepEqual(await list(),before)
    // Hold A inside its native model call. B must be able to build, activate
    // and finish a separate task before A is released on the very same Host.
    service.setOptimizationPreferences({sessionId:agent.session.id,preferences:{maxRounds:1}})
    const second=await ctx.agents.create({sessionId:randomUUID(),meta:{cwd:process.cwd(),agentPreset},
      setup:async c=>{await ctx.agentPresets.mount(c,agentPreset)},agentOptions:{provider:'synthetic',model:'fixture'}})
    const other={...ordinary,agent:second.agent,callId:'independent'}
    const audit=service.resolveMcpCatalogAudit
    const connected=Promise.withResolvers()
    const stopProbe=ctx.on('tools/execute',async(exec,next)=>{
      const result=await next()
      if(exec.name==='medical_mcp_connect' && exec.arguments.entryId===mcp?.entryId && !result.isError)
        connected.resolve()
      return result
    },{global:true})
    const originalRun=service.execute({experimentId:builtId.experimentId,action:'run_task',requestId:'start-a',
      task:{input:'hold-synthetic-original',delivery:{format:'json',requiredFields:['answer','unit']}}},ordinary)
    try {
      await Promise.race([held.promise,originalRun.then(()=>{throw Error('The first child did not wait.')})])
      const {prepareFixture,prepareMcpFixture}=await import('./prepared-skill-fixture.mjs')
      const {spec:skill}=await prepareFixture(service.store.root)
      mcp=await prepareMcpFixture(service.store.root,{npm:true,started:'unverified',serve:true})
      gated=await prepareMcpFixture(service.store.root,{npm:true,started:'unverified',serve:true,secondServer:true})
      service.resolveMcpCatalogAudit=async id=>[mcp.entryId,gated.entryId].includes(id)?
        {verified:true,risk:id===mcp.entryId?'green':'amber',revision:'a'.repeat(40)}:audit.call(service,id)
      const otherBuild=await service.execute({action:'create',mode:'build',spec:{...spec,tools:['web','files'],skills:skill.skills,
        mcps:[mcp,gated].map(({entryId,operationId})=>({entryId,operationId})),entries:[...skill.entries,...[mcp,gated].map(c=>({id:c.entryId}))]}},other)
      const otherId={experimentId:otherBuild.experimentId,versionId:'v1'}
      assert.equal((await service.execute({...otherId,action:'install'},other)).application,'temporary')
      const selected=service.store.get(otherId.experimentId).versions[0].promptPlan.mcps[0].publicTools
      assert.equal(selected.length,1)
      mcp.publicTool=selected[0]
      // Model order is gated, then free. The free local server must finish
      // connecting while the first local server is still awaiting consent.
      const secondRun=service.execute({...otherId,action:'run_task',requestId:'second-session',
        task:{input:'check-progress-feedback'}},other)
      let timer
      try {
        await Promise.race([connected.promise,secondRun.then(()=>{throw Error('Second task ended before both connections')}),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Pending approval blocked the independent connection')),20000)})])
        const cards=service.authorizationSummary().pendingAuthorizations
        assert.equal(cards.length,1)
        assert.equal(cards[0].ownerSessionId,second.agent.session.id)
        assert.equal(cards[0].experimentId,otherId.experimentId)
        assert.ok(JSON.stringify(cards[0]).includes(gated.entryId))
        service.resolveAuthorization({requestId:cards[0].requestId,sessionId:second.agent.session.id,decision:'approve',maxCalls:1,durationMs:60000})
        parallelConnect=true
      } finally {clearTimeout(timer)}
      const parallel=await secondRun
      assert.equal(parallel.status,'completed',JSON.stringify({
        status:parallel.run?.status,error:parallel.run?.evidence?.runtimeError??parallel.error,
        calls:parallel.run?.toolCalls?.map(c=>[c.name,c.status,c.observation?.connectionCode,c.observation?.connectionStatus])
      }))
      assert.equal(parallel.taskReview,undefined)
      assert.deepEqual(parallel.run.toolCalls.filter(t=>t.name==='medical_mcp_connect').map(t=>t.observation?.connectionStatus),['ready','ready'])
      assert.equal(parallel.run.toolCalls.length,5,JSON.stringify(parallel.run.toolCalls.map(t=>[t.name,t.observation?.connectionStatus,t.observation?.connectionCode])))
      assert.ok(stdioReceipt,'Missing native stdio tool receipt')
      assert.equal(parallel.run.toolCalls[1].observation?.repeatKind,'unchanged')
      assert.ok(repeatNoticed,'Repeat evidence did not reach the child')
      // Change the real owning session. A new task must both connect and call
      // the previously gated fixture without reusing its one-call grant.
      const session=second.agent.session
      const switchTo=name=>ctx.permissionPresets.apply(session,name,p=>ctx.approval.setPolicy(second.agent,p))
      const requestCount=()=>Object.keys(service.store.state.taskAuthorizations.requests).length
      const requests=requestCount()
      gated.publicTool=service.store.get(otherId.experimentId).versions[0].promptPlan.mcps[1].publicTools[0]
      switchTo('danger-full-access')
      assert.equal(ctx.permissionPresets.current(session),'danger-full-access')
      assert.equal(ctx.approval.effectivePolicy(session),'never')
      assert.equal(ctx.sandboxPolicy.resolve({session}).mode,'danger-full-access')
      stdioReceipt=false
      const direct=await service.execute({...otherId,action:'run_task',requestId:'full-access',
        task:{input:'check-dsh-full-access'}},{...other,signal:AbortSignal.timeout(20000)})
      assert.equal(requestCount(),requests,'Full access unexpectedly opened another card')
      assert.equal(direct.status,'completed')
      assert.equal(direct.run.toolCalls[0].observation?.connectionStatus,'ready')
      assert.equal(direct.run.toolCalls[1].name,gated.publicTool)
      assert.ok(stdioReceipt,'Expected a real invocation of the second stdio fixture')
      // B must finish a real local Skill + MCP save while A is still
      // running. A subsequently checks its frozen tools and finishes.
      const digest=service.store.get(otherId.experimentId).versions[0].bundle.digest
      const saved=await service.saveLibraryVersion({...otherId,expectedBundleDigest:digest})
      assert.equal(saved.application.status,'applied')
      assert.equal(service.store.get(otherId.experimentId).versions[0].preflight.status,'passed')
      before.push(saved.presetId)
      before.sort()
      switchTo('workspace-write')
      assert.equal(ctx.permissionPresets.current(session),'workspace-write')
      assert.equal(service.presetReaders.size,1)
    } finally {
      stopProbe()
      service.resolveMcpCatalogAudit=audit
      release.resolve()
      await second.dispose()
    }
    const incomplete=await originalRun
    assert.equal(incomplete.status,'attention-required')
    assert.deepEqual(incomplete.taskReview.issues,['missing-fields'])
    const corrected=await service.execute({...builtId,action:'run_task',requestId:'correct-a',
      priorRunId:incomplete.id,task:{input:'include-the-unit'}},ordinary)
    assert.equal(corrected.status,'completed')
    assert.deepEqual(corrected.taskReview.changes,{filled:['unit'],lost:[],changed:[]})
    assert.equal(service.presetQueue.length+service.presetReaders.size,0)
    assert.deepEqual(await list(),before)
    service.setOptimizationPreferences({sessionId:agent.session.id,preferences:null})
    testingBuiltins=false
    targets=0
    const {experimentId}=await service.execute({action:'create',mode:'optimize',contract,spec},exec)
    const read=()=>service.store.get(experimentId)
    for (const edit of ['', 'Check the operands.', 'Avoid formatting.']) {
      const parent = read().versions.find(v=>v.id===read().currentVersionId)?.bundle.spec.instructions
      if (edit) await service.execute({action:'stage',experimentId,
        instructionsPatch:{oldString:parent,newString:parent+' '+edit},
        proposal:{hypothesis:'A reminder may reduce errors.',changeSummary:edit,expectedEffect:'Fewer errors.'}},exec)
      const version=read().versions.at(-1)
      assert.equal(version.ephemeral,true)
      const request={experimentId,versionId:version.id}
      const activation=await service.execute({...request,action:'install'},exec)
      assert.equal(activation.application,'temporary')
      assert.equal(activation.preflight.status,'passed')
      await service.execute({...request,action:'evaluate'},exec)
      const result=edit ? read().attempts.at(-1) : read().baseline
      assert.equal(result.status,'completed')
      assert.equal(result.decision.outcome, ['baseline','accepted','rejected'][read().attempts.length])
      for (const {run} of [...result.parent,...result.candidate]) {
        assert.ok(run.evidence.modelVerified && run.evidence.toolSetFrozen)
        assert.equal(run.evidence.toolSet.length,0)
      }
      assert.deepEqual(await list(),before)
    }
    assert.equal(read().currentVersionId,'v2')
    assert.equal(read().attempts.length,2)
    assert.equal(reviews,2)
    // Two baseline samples, two first-round samples, then remeasure both sides after promotion.
    assert.equal(targets,8)
    // Only answer the exact synthetic bundle in this throwaway profile.
    // Keep DSH's native approval and plugin manager in the test path.
    const save=await service.execute({action:'publish',experimentId,versionId:'v2'},exec)
    const target=join(service.store.root,'bundles',experimentId,'v2')
    const decisions=[]
    const prefix=`prompt-save-${experimentId}-v2-`
    const off=ctx.on('approval/request',async req=>{
      if (req.agent!==agent || req.toolName!=='plugin_manager' ||
          typeof req.callId!=='string' || !req.callId.startsWith(prefix) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.callId.slice(prefix.length)) ||
          !req.reason.includes('Install bundle '+JSON.stringify(target)+'.') ||
          decisions.length>=2) return 'rejected'
      const answer=decisions.length===0?'rejected':'allowed-once'
      decisions.push(answer)
      return answer
    },{prepend:true})
    try {
      await assert.rejects(service.resolveSave(save.id,'confirm'),err=>{
        assert.equal(err.saveDecision,'rejected',err.message)
        assert.equal(err.operationPerformed,false)
        return true
      })
      assert.equal(read().pendingSave.status,'pending')
      assert.equal(read().operation.status,'not-dispatched')
      assert.deepEqual(await list(),before)
      const saved=await service.resolveSave(save.id,'confirm')
      assert.equal(saved.version,'v2')
      assert.equal(saved.application.status,'applied')
      assert.deepEqual(decisions,['rejected','allowed-once'])
      assert.deepEqual(await list(),[...before,saved.presetId].sort())
      assert.equal(read().versions[1].preflight.status,'passed')
      assert.equal(targets,8)
      assert.equal(reviews,2)
    } finally { off() }
    const builtPrefix='prompt-save-'+built.experimentId+'-v1-'
    const builtDir=join(service.store.root,'bundles',built.experimentId,'v1')
    const approveBuilt=ctx.on('approval/request',async req=>
      req.agent===agent && req.toolName==='plugin_manager' && req.callId?.startsWith(builtPrefix) &&
      req.reason.includes('Install bundle '+JSON.stringify(builtDir)+'.') ? 'allowed-once' : 'rejected',{prepend:true})
    try {
      const digest=service.store.get(built.experimentId).versions[0].bundle.digest
      const saved=await service.saveLibraryVersion({...builtId,expectedBundleDigest:digest})
      assert.equal(saved.application.status,'applied')
      assert.equal((await service.execute({...builtId,action:'preflight'},ordinary)).status,'passed')
    } finally { approveBuilt() }
    await handle.dispose()

    // Simulate a model trying to finish immediately after a passing draft.
    // Only the native turn-stopping hook can bring it back for the review.
    let steps=0
    class PassingDraft extends LlmAdapter {
      async *stream(options) {
        // The host may also ask this adapter for a tool-free session title.
        const step=options.tools?.some(t=>t.name==='med_task_refine') ? ++steps : 0
        const args=[
          {action:'begin',answer:{requiredText:['Total']}},
          {action:'verify',round:0,text:'Total 3'},
          null,
          {action:'verify',round:1,review:{checked:'Compared 2+2 with the total',correction:'Corrected the sum to 4'},text:'Total 4'},
        ][step-1]
        const text=step===0?'Addition':step===3?'Total 3':'Total 4'
        const block=args ? {type:'tool-call',id:'review-'+step,name:'med_task_refine',arguments:JSON.stringify(args)} : {type:'text',text}
        yield {type:'block-start',index:0,blockType:block.type}
        yield args ? {type:'tool-call-delta',index:0,id:block.id,name:block.name,argumentsDelta:block.arguments} : {type:'text-delta',index:0,text}
        yield {type:'block-end',index:0,block}
        yield {type:'usage',usage:{inputTokens:12,outputTokens:6,totalTokens:18}}
        yield {type:'finish',reason:args?'tool-calls':'stop'}
      }
    }
    ctx.llm.registerAdapter(['passing-draft'],new PassingDraft())
    const legacyPreset='qingnang-creator:medical-research'
    const chat=await ctx.agents.create({sessionId:randomUUID(),meta:{cwd:process.cwd(),agentPreset:legacyPreset},
      setup:async c=>{await ctx.agentPresets.mount(c,legacyPreset)},agentOptions:{provider:'passing-draft',model:'fixture'}})
    try {
      const sessionId=chat.agent.session.id
      service.setOptimizationPreferences({sessionId,preferences:{maxRounds:1}})
      chat.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Add 2 and 2. Include Total.'}]}))
      await chat.agent.whenIdle()
      const row=Object.values(service.store.state.taskRefinements??{}).find(r=>r.sessionId===sessionId)
      const events=chat.agent.session.ownEvents()
      assert.equal(events.filter(e=>e.type==='user/message' && e.data.source?.kind==='qingnang-review').length,1)
      assert.equal(events.filter(e=>e.type==='tool/result' && e.data.message.isError).length,0)
      assert.equal(steps,5)
      assert.equal(row?.turn,1)
      assert.equal(row.revisions.length,2)
      assert.equal(row.revisions[1].selfReviewed,true)
      assert.equal(row.best.text,'Total 4')
      const history=service.answerHistory({sessionId})
      assert.equal(service.summary().taskRefinements[sessionId]?.bestRevision,1)
      assert.deepEqual(history.turns,[1])
      assert.deepEqual(history.versions.map(v=>v.text),['Total 3','Total 4'])
      assert.equal(history.versions[1].correction,'Corrected the sum to 4')
      assert.equal(history.bestRevision,1)
    } finally { await chat.dispose() }
    const version=dir=>JSON.parse(readFileSync(join(dir,'package.json'),'utf8')).version
    console.log('SAGEMED_SMOKE '+JSON.stringify({dsh:version(join(modules,'dsh')),plugin:version(pkg),workbench:agentPreset,plainChild:task.status,builtinChild:builtRun.status,builtinSave:true,concurrent:true,concurrentSkillSave:true,parallelConnect,fullAccessStep,stdioReceipt,repeatNoticed,correction:corrected.taskReview.round,targets,reviews,rounds:2,decisions,reviewSteps:steps}))
    success=true
  } finally {
    CreatorService.prototype.skipWorkbenchHooks=original
    await shutdown.shutdown(success?0:1)
  }
}

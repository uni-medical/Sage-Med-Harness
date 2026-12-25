// LOCKED: false
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,writeFile,rm,symlink,readdir,mkdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {controlPassages,controlCitations,controlTracePrompt,readControlTraces,restoreMechanismReading,mechanismRevision,mechanismAssessmentRules,parseDocumentAnalysis,readRoleRevision,observeMechanismRoles,
  mechanismRoutingPlan,mechanismTarget,mechanismForTarget,repairControlSplits,appendRoleActions,
  remainingControlTraces,mechanismReviewBatches,reviewNewControlEffects,reviewAdditionalControls} from '../commands/create/entry-add-mechanisms.ts'
import {createReasoningEffort} from '../commands/create/paper2plugin/dsh-session.ts'
import {pluginSyntaxDraft} from '../commands/create/paper2plugin/tool-contract.ts'
import {repairedModule,diagnosedLines,applyModuleEdits} from '../commands/create/paper2plugin/plugin-edits.ts'
import {validateGeneratedPluginImports} from '../commands/create/paper2plugin/index.ts'
import {checkContext} from '../commands/create/paper2plugin/checks-gen.ts'
import {caseRuleIndex,readRuleSupport,derivePaperCases,confirmProbeIssue,fieldPassages as renderEvidence} from '../commands/create/paper2plugin/skill-cases.ts'
import {readCoverage,requiredResults} from '../commands/create/paper2plugin/skill-coverage.ts'
import {pythonStartupConfigRefs,alternativePythonRefs} from '../commands/create/generated-python-install.ts'

test('independent checks use the public identity of the live Agent through local helpers',async()=>{
  const {invocationReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=`export async function runtimeCheck(ctx, assert, meta) {}
export async function integrationCheck(ctx, assert, { runTask }) {
  function capture(live) { return typeof live.sessionId === 'string' && live.sessionId; }
  await runTask({prompt:'abstract task', responses:['done'],
    before(agent) { assert.ok(capture(agent)); },
    after(agent) { assert.ok(capture(agent)); }
  });
  const fixture={sessionId:'input-id'};
  assert.equal(fixture.sessionId,'input-id');
}`
  const review=invocationReview(source,[])
  assert.equal(review.diagnostics.locations.length,2)
  assert.ok(review.diagnostics.locations.every(r=>r.kind==='host-member' && r.token==='sessionId'))
  const updated=source.replaceAll('live.sessionId','live.id')
  assert.equal(review.verify(updated,3).length,2)
  assert.equal(invocationReview(updated,[]),undefined)
  const guarded=source.replace("return typeof live.sessionId === 'string' && live.sessionId;",
    "if(typeof live.sessionId==='string' && live.sessionId.length>0)return live.sessionId; if(typeof live.id==='string' && live.id.length>0)return live.id;")
  assert.equal(invocationReview(guarded,[]),undefined)
  assert.ok(invocationReview(guarded.replace('return live.id','return fixture.id'),[]))
  const fallback=source.replace("typeof live.sessionId === 'string' && live.sessionId","live.sessionId ?? live.id")
  assert.equal(invocationReview(fallback,[]),undefined)
  assert.ok(invocationReview(fallback.replace('?? live.id','?? fixture.id'),[]))
  assert.throws(()=>review.verify(updated.replace('fixture.sessionId','fixture.id'),3),/changed check|unapproved/)
  const mixed=source.replace('assert.equal(fixture.sessionId','capture(fixture); assert.equal(fixture.sessionId')
  assert.equal(invocationReview(mixed,[]),undefined)
})

test('a task exceeding its scripted responses reports the request number without messages, even when the host catches it',async t=>{
  const {integrationTasks}=await import('../commands/create/entry-integration-task.ts')
  const reports=[]
  t.mock.method(console,'error',line=>{
    assert.doesNotMatch(line,/PRIVATE-DUMMY-MESSAGE/)
    reports.push(JSON.parse(line.slice('DSH_MED_TASK_FAILURE:'.length)))
  })
  let observe,adapter
  async function issue(){
    for await(const _ of adapter.stream({messages:[{role:'user',content:'PRIVATE-DUMMY-MESSAGE'}]})) {}
  }
  const ctx={
    llm:{registerAdapter(_,a){adapter=a;return ()=>{adapter=undefined}}},
    on(name,notify){if(name==='tools/result')return ()=>{};observe=notify;return ()=>{observe=undefined}},
    agents:{async create({sessionId:id}){
      const agent={id,followup(){},cancel(){},async whenIdle(){
        observe(agent,{type:'turn/start'})
        await assert.rejects(issue(),/at request 2 \(declared 1\)/)
        observe(agent,{type:'turn/end',data:{reason:{kind:'completed'}}})
      }}
      return {agent,async dispose(){}}
    }}
  }
  const tasks=integrationTasks(ctx,class{},assert)
  await assert.rejects(tasks.runTask({prompt:'run',responses:['one'],before:issue}),/at request 2/)
  assert.equal(reports[0].progress.firstUnanswered,2)
  assert.equal(reports[0].progress.beforeRequests,1)
  assert.equal(reports[0].progress.declaredResponses,1)
  assert.equal(reports[0].modelRequests,1)
  assert(!adapter && !observe)
})

test('only coordinates of the exact independent script reach the call diagnostic',async()=>{
  const {checkFrame}=await import('../commands/create/generated-plugin-probe.ts')
  const url='file:///tmp/source%20folder/run(v2).mjs'
  assert.deepEqual(checkFrame(['Error: fail','    at handle (file:///tmp/other.mjs:19:2)',
    '    at async runtimeCheck ('+url+':23:18)','    at '+url+':70:3'].join('\n'),url),{line:23,column:18})
  assert.deepEqual(checkFrame('    at async '+url+':7:1',url),{line:7,column:1})
  for(const line of [null,[],{},'Error: '+url+':23:1','    at '+url+'.old:8:2',
    '    at '+url+':0:2','    at '+url+':1:0','    at '+url+':1000000000:1',
    '    at '+url+':29:2 trailing','    at node:internal:25:1'])
    assert.equal(checkFrame(line,url),undefined)
})

test('failed tool diagnostics match a unique call and report missing schema positions without echoing inputs',async()=>{
  const {missingToolArguments}=await import('../commands/create/generated-plugin-probe.ts')
  const {parseUnambiguousJson}=await import('../commands/metaharness/manifest.ts')
  const other={name:'other',id:'first',arguments:'{}'}
  const call={name:'record',id:'bad',arguments:'{"private":"value","a":false,"b":null}'}
  const gaps=(calls=[other,call],keys=['a','private','missing','b','constructor'],id='bad')=>
    missingToolArguments({calls},id,name=>name==='record'?keys:undefined,parseUnambiguousJson)
  assert.deepEqual(gaps(),[3,5])
  assert.deepEqual(gaps([call,call]),[])
  assert.deepEqual(gaps(undefined,undefined,'other'),[])
  assert.deepEqual(gaps(undefined,['a','a']),[])
  assert.deepEqual(gaps(undefined,['a',123]),[])
  assert.deepEqual(gaps(undefined,Array.from({length:9},(_,i)=>String(i))),[1,2,3,4,5,6,7,8])
  assert.deepEqual(gaps(undefined,Array(1025).fill('key')),[])
  for(const text of ['{"a":0,"a":1}','{','null','[]',' '.repeat(256*1024)+'{}'])
    assert.deepEqual(gaps([{...call,arguments:text}]),[])
  assert.deepEqual(missingToolArguments({calls:[call]},'bad',()=>{throw Error('no access')},parseUnambiguousJson),[])
})

test('resultBindings hints identify only later ID placeholders and keep invalid-ID controls for review',async()=>{
  const {resultBindingHints}=await import('../commands/create/paper2plugin/module-references.ts')
  const source=`runTask({responses:[
    {tool:'a',arguments:{id:'PLACEHOLDER'}},
    {tools:[{tool:'b',arguments:{itemId:'<PRIVATE_TOKEN>',value:'PLACEHOLDER',id:'known-bad'}}]},
    'done']})`
  const hints=resultBindingHints(source)
  assert.equal(hints.length,1)
  assert.match(hints[0],/line 3: check itemId .*Keep deliberate/)
  assert.doesNotMatch(hints[0],/PRIVATE_TOKEN/)
  assert.deepEqual(resultBindingHints(source.replace('runTask','other')),[])
  assert.deepEqual(resultBindingHints(source.replace('itemId','itemName')),[])
})

test('resultBindings reject missing, ambiguous or unsafe identifiers without sending partial calls',async t=>{
  const {integrationTasks}=await import('../commands/create/entry-integration-task.ts')
  const {parseUnambiguousJson}=await import('../commands/metaharness/manifest.ts')
  let adapter,registers=0,observe,mode,calls
  const reports=[]
  t.mock.method(console,'error',line=>{
    assert.doesNotMatch(line,/PRIVATE_TEST_CONTENT/)
    reports.push(JSON.parse(line.slice('DSH_MED_TASK_FAILURE:'.length)))
  })
  const ctx={
    llm:{registerAdapter(_,value){registers++;adapter=value;return ()=>{adapter=undefined}}},
    on(name,handler){if(name==='tools/result')return ()=>{}
      assert.equal(name,'session/event');observe=handler;return ()=>{observe=undefined}},
    agents:{async create({sessionId:id}){
      const agent={id,followup(){},cancel(){},async whenIdle(){
        observe(agent,{type:'turn/start'})
        for(let r=0;r<2;r++){
          try{
            for await(const e of adapter.stream({messages:[]})){
              if(e.type!=='block-end'||e.block.type!=='tool-call')continue
              const {id,name,arguments:raw}=e.block
              calls.push(JSON.parse(raw))
              const payload=mode==='duplicate-json'?'{"itemId":"PRIVATE_TEST_CONTENT","itemId":"other"}':
                JSON.stringify({itemId:mode==='unsafe'?'../PRIVATE_TEST_CONTENT':'PRIVATE_TEST_CONTENT'})
              const message={role:'tool',source:{kind:'tool',callId:id},toolCallId:id,isError:mode==='error',content:[{type:'text',text:payload}]}
              if(mode==='foreign')message.source.callId='foreign'
              if(mode==='source')message.source.kind='user'
              if(mode==='multi')message.content.push({type:'text',text:'{}'})
              const result={type:'tool/result',data:{message}}
              if(mode==='early')observe(agent,result)
              observe(agent,{type:'tool/call',data:{callId:id,name:mode==='mismatch'?'other':name}})
              if(mode!=='early'&&mode!=='missing')observe(mode==='other'?{id:'other'}:agent,result)
              if(mode==='duplicate')observe(agent,result)
            }
          }catch{ /* Even a host that suppresses the adapter error cannot pass. */ }
        }
        observe(agent,{type:'turn/end',data:{reason:{kind:'completed'}}})
      }}
      return {agent,async dispose(){}}
    }}
  }
  const tasks=integrationTasks(ctx,class{},assert,parseUnambiguousJson)
  const first={tool:'open',arguments:{label:'one'}}
  const use=(binding,args={},key='itemId')=>({tool:'get',arguments:args,resultBindings:{[key]:binding}})
  const start=next=>tasks.runTask({prompt:'read item',responses:[first,{tools:[first,next]}]})
  const bind={response:1,call:1,field:'itemId'}
  for(const bad of [{response:0},{response:2},{call:0},{call:2},{response:'1'},{field:'text'},{field:'constructor'},{extra:true}])
    await assert.rejects(start(use({...bind,...bad})),/invalid resultBindings/)
  await assert.rejects(start(use(bind,{itemId:'preserve'})),/invalid resultBindings/)
  await assert.rejects(start(use(bind,{},'command')),/invalid resultBindings/)
  await assert.rejects(start(use(bind,{toJSON(){return {itemId:'override'}}})),/invalid resultBindings/)
  await assert.rejects(start({...use(bind),extra:'data'}),/invalid resultBindings/)
  assert.equal(registers,0)
  for(mode of ['missing','other','error','early','duplicate','foreign','source','mismatch','duplicate-json','unsafe','multi']){
    calls=[]
    await assert.rejects(start(use(bind)),/resultBindings/)
    assert.deepEqual(calls,[{label:'one'}])
    assert.deepEqual(reports.at(-1).toolResults,[])
  }
  assert.equal(tasks.completed.length,0)
  calls=[]
  mode='valid'
  await start(use(bind))
  assert.deepEqual(calls,[{label:'one'},{label:'one'},{itemId:'PRIVATE_TEST_CONTENT'}])
  assert.equal(tasks.completed.length,1)
})

test('integration diagnostics locate the exact initial submission before trailing runtime context',async t=>{
  const {integrationTasks}=await import('../commands/create/entry-integration-task.ts')
  const marker='UNRELATED_PRIVATE_MESSAGE'
  const user={role:'user',source:{kind:'user'},id:'other',content:[{type:'text',text:marker}]}
  const snapshot={...user,id:'context',source:{kind:'runtime-context'}}
  let adapter,observe,assemble
  const failures=[]
  t.mock.method(console,'error',line=>failures.push(JSON.parse(line.slice('DSH_MED_TASK_FAILURE:'.length))))
  const ctx={
    llm:{registerAdapter(_,a){adapter=a;return ()=>{adapter=undefined}}},
    on(name,notify){if(name==='session/event')observe=notify;return ()=>{}},
    agents:{async create({sessionId:id}){
      let input
      const agent={id,followup(message){input=message},cancel(){},async whenIdle(){
        observe(agent,{type:'turn/start'})
        for(const messages of assemble(input))for await(const block of adapter.stream({messages}))assert.ok(block.type)
        observe(agent,{type:'turn/end',data:{reason:{kind:'completed'}}})
      }}
      return {agent,async dispose(){}}
    }},
  }
  const task=integrationTasks(ctx,class{},assert)
  const opts={prompt:marker,responses:['done','then']}
  assemble=m=>[[user,snapshot],[user,m,snapshot]]
  const result=await task.runTask(opts)
  assert.deepEqual(result.requests[1].messages.map(m=>m.id),['other',result.initialMessageId,'context'])
  assert.equal(task.afterTasks().last.initialRequest,2)
  assert.equal(task.afterTasks().last.lastUserIsRuntimeContext,true)
  for(const text of [result.initialMessageId,marker])assert(!JSON.stringify(task.afterTasks()).includes(text))
  for(const mode of [
    m=>[[snapshot,m]], m=>[[m,user,snapshot]], m=>[[user,snapshot]],
    m=>[[m,m,snapshot]], m=>[[{...m,source:{kind:'runtime-context'}},snapshot]],
    m=>[[m],[m,snapshot]], m=>[[m,snapshot,user]],
  ]){
    assemble=mode
    await task.runTask(opts)
    assert.equal(task.afterTasks().last.lastUserIsRuntimeContext,undefined)
    assert.equal(task.afterTasks().last.initialRequest,undefined)
  }
  assemble=m=>[[m,snapshot]]
  await assert.rejects(task.runTask({...opts,after(_,result){
    result.requests[0].messages.pop()
    throw new Error('postcondition failed')
  }}),/postcondition failed/)
  assert.equal(failures[0].progress.lastUserIsRuntimeContext,true)
  assert.equal(failures[0].progress.initialRequest,1)
  assert(!JSON.stringify(failures[0].progress).includes(marker))
  // A hook may queue input even if the adapter sees its first request
  // only after the initial submission. No extra response is invented.
  for(const [shape,expected] of [
    [m=>[[user],[m]],2],
    [m=>[[user],[m,snapshot]],2],
    [m=>[[user],[m,m]],undefined],
    [m=>[[user],[{...m,source:{kind:'runtime-context'}}]],undefined],
    [m=>[[user],[snapshot]],undefined],
    [m=>[[m],[m,snapshot]],undefined],
  ]){
    assemble=shape
    await assert.rejects(task.runTask({...opts,responses:['one']}),/at request 2/)
    const {progress,modelRequests}=failures.at(-1)
    assert.equal(progress.firstUnanswered,2)
    assert.equal(progress.beforeRequests,0)
    assert.equal(modelRequests,1)
    assert.equal(progress.initialRequest,expected)
    assert(!JSON.stringify(progress).includes(marker))
  }
  assemble=m=>[[user],[m]]
  const completed=integrationTasks(ctx,class{},assert)
  const later=await completed.runTask(opts)
  assert.equal(completed.afterTasks().last.initialRequest,2)
  assert.equal(completed.afterTasks().last.lastUserIsRuntimeContext,undefined)
  assert(!JSON.stringify(completed.afterTasks()).includes(later.initialMessageId))
})

test('task snapshots count late inserts and service results only within the matching task, before cleanup',async t=>{
  const {integrationTasks}=await import('../commands/create/entry-integration-task.ts')
  const secret='PRIVATE_OBSERVATION'
  const reports=[]
  let adapter,session,tool,late=true
  t.mock.method(console,'error',line=>reports.push(JSON.parse(line.slice('DSH_MED_TASK_FAILURE:'.length))))
  const ctx={
    llm:{registerAdapter(_,a){adapter=a;return ()=>{adapter=undefined}}},
    on(name,notify){if(name==='session/event')session=notify;else tool=notify;return ()=>{}},
    agents:{async create({sessionId:id}){
      const post=(type,data)=>session(agent,{type,data})
      const queued=(target,inserted)=>post('agent/inbox/spliced',{target,inserted})
      const agent={id,followup(){},cancel(){},async whenIdle(){
        queued('next-turn',[secret])
        post('turn/start',{turn:1})
        post('user/message',{content:[{type:'text',text:secret}]})
        post('assistant/message',{message:{content:[{type:'text',text:secret}]}})
        post('assistant/message',{content:[{type:'text',text:secret}]})
        post('step/end',{turn:1,step:1})
        post('tool/call',{callId:'top'})
        tool({agent,callId:'top'},{isError:false})
        tool({agent,callId:secret},{isError:true,error:{info:{code:'INVALID_ARGS',note:secret}}})
        tool({agent:{id:id+'x'},callId:secret},{isError:true,error:{info:{code:'INVALID_TOOL_OUTPUT'}}})
        for await(const block of adapter.stream({messages:[]}))assert.ok(block.type)
        post('turn/end',{reason:{kind:'completed'}})
        queued('next-turn',[secret])
        if(!late){
          post('turn/start',{turn:2})
          post('turn/end',{reason:{kind:'completed'}})
          queued('next-step',[secret])
          queued('next-turn',[])
        }
      }}
      return {agent,async dispose(){}}
    }},
  }
  const tasks=integrationTasks(ctx,class{},assert)
  const opts={prompt:'local',responses:['done']}
  await tasks.runTask(opts)
  assert.deepEqual(tasks.afterTasks().last,{modelRequests:1,calls:1,results:0,dispatches:2,dispatchErrors:1,
    dispatchErrorCodes:{INVALID_ARGS:1},
    blockUserMessages:1,blockAssistantMessages:1,stepEnds:1,queuedAfterEnd:1,dispatchesWithoutCall:1})
  late=false
  const mutate=(agent,result)=>{
    result.events.push({type:'agent/inbox/spliced',data:{target:'next-turn',inserted:[secret]}},
      {type:'tool/result',data:{message:{isError:true},note:secret}})
    result.requests.length=0
    tool({agent},{isError:true,error:{info:{code:'UNKNOWN_TOOL'}}})
  }
  await tasks.runTask({...opts,after:mutate})
  assert.equal(tasks.afterTasks().last.modelRequests,1)
  assert.equal(tasks.afterTasks().last.results,0)
  assert.deepEqual(tasks.afterTasks().last.dispatchErrorCodes,{INVALID_ARGS:1})
  assert.equal(tasks.afterTasks().last.queuedAfterEnd,undefined)
  assert.equal(tasks.afterTasks().tasksWithLateQueue,1)
  assert.ok(!JSON.stringify(tasks.afterTasks()).includes(secret))
  late=true
  await assert.rejects(tasks.runTask({...opts,after(agent,result){mutate(agent,result);throw Error('check')}}),/check/)
  assert.deepEqual(reports[0].progress.dispatchErrorCodes,{INVALID_ARGS:1})
  assert.equal(reports[0].modelRequests,1)
  assert.equal(reports[0].progress.results,0)
  assert.deepEqual(reports[0].toolResults,[])
  assert.equal(reports[0].progress.queuedAfterEnd,1)
  assert.equal(reports[0].progress.dispatchesWithoutCall,1)
  assert.ok(!JSON.stringify(reports[0].progress).includes(secret))
})

test('tool result summaries count unique ordered pairs and redact event data before the after hook',async t=>{
  const {integrationTasks}=await import('../commands/create/entry-integration-task.ts')
  const secret='PRIVATE_TOOL_DATA'
  const reports=[]
  t.mock.method(console,'error',line=>reports.push(JSON.parse(line.slice('DSH_MED_TASK_FAILURE:'.length))))
  let adapter,session,interrupt=false
  const ctx={
    llm:{registerAdapter(_,a){adapter=a;return ()=>{adapter=undefined}}},
    on(name,notify){if(name==='session/event')session=notify;return ()=>{}},
    agents:{async create({sessionId:id}){
      const post=(type,data)=>session(agent,{type,data})
      const call=key=>post('tool/call',{callId:secret+key,name:secret,arguments:secret})
      const reply=(key,content,isError=false)=>post('tool/result',{message:{toolCallId:secret+key,content,isError}})
      const agent={id,followup(){},cancel(){},async whenIdle(){
        post('turn/start',{})
        for await(const block of adapter.stream({messages:[]}))assert.ok(block.type)
        call(1);call(1);reply(1,secret)
        call(2);reply(2,secret);reply(2,secret)
        reply(3,secret);call(3)
        call(4);call(5)
        reply(5,[{type:'text',text:secret},{type:'image',text:secret},null])
        reply(4,{text:secret},true)
        post('turn/end',{reason:{kind:interrupt?'cancelled':'completed',details:secret}})
      }}
      return {agent,async dispose(){}}
    }},
  }
  const tasks=integrationTasks(ctx,class{},assert)
  const opts={prompt:secret,responses:[secret]}
  const counts={calls:6,results:6,matchedToolResults:2,textToolResults:4,blockToolResults:1,toolErrors:1}
  const mutate=(_,result)=>{result.events.length=0}
  await tasks.runTask({...opts,after:mutate})
  assert.deepEqual(tasks.afterTasks().last,{modelRequests:1,...counts})
  await assert.rejects(tasks.runTask({...opts,after(...args){mutate(...args);throw Error('check')}}),/check/)
  interrupt=true
  await assert.rejects(tasks.runTask(opts),/did not finish successfully/)
  assert.deepEqual(reports.map(r=>r.progress.phase),['after','completion'])
  for(const report of reports){
    for(const [key,count] of Object.entries(counts))assert.equal(report.progress[key],count)
    assert.deepEqual(report.toolCalls,[{ordinal:4},{ordinal:5},{ordinal:6}])
    assert.deepEqual(report.toolResults,[
      {ordinal:4,call:null,format:'text',isError:false},
      {ordinal:5,call:6,format:'blocks',isError:false,textBlocks:1},
      {ordinal:6,call:5,format:'other',isError:true}])
    assert(!JSON.stringify(report).includes(secret))
  }
})

test('integration diagnostics distinguish an interrupted turn from an assertion after completion',async t=>{
  const {integrationTasks}=await import('../commands/create/entry-integration-task.ts')
  const reports=[]
  t.mock.method(console,'error',line=>{
    assert.match(line,/^DSH_MED_TASK_FAILURE:/)
    reports.push(JSON.parse(line.slice('DSH_MED_TASK_FAILURE:'.length)))
  })
  let adapter,observe,observeDispatch,disposed=0
  let reason=null
  const ctx={
    llm:{registerAdapter(_,a){adapter=a;return ()=>{adapter=undefined}}},
    on(name,notify){
      if(name==='tools/result'){assert(!observeDispatch);observeDispatch=notify;return ()=>{observeDispatch=undefined}}
      assert.equal(name,'session/event');observe=notify;return ()=>{observe=undefined}},
    agents:{async create({sessionId:id}){
      const agent={id,followup(){},cancel(){},async whenIdle(){
        observe({id:'unrelated'},{type:'turn/start'})
        observe(agent,{type:'turn/start'})
        for await(const block of adapter.stream({messages:[]})) {
          if(block.type==='block-end' && block.block.type==='tool-call') {
            observe(agent,{type:'tool/call',data:{callId:block.block.id}})
            observe(agent,{type:'tool/result',data:{message:{isError:true,toolCallId:block.block.id}}})
          }
        }
        observe(agent,{type:'turn/end',data:{reason}})
      }}
      return {agent,async dispose(){disposed++}}
    }}
  }
  const tasks=integrationTasks(ctx,class{},assert)
  const opts={prompt:'Run a controlled task',responses:[{tool:'probe',arguments:{}},'done']}
  await assert.rejects(tasks.runTask(opts),/did not finish successfully/)
  assert.deepEqual(reports[0].progress,{phase:'completion',declaredResponses:2,startedTurns:1,endedTurns:1,
    lastEnd:null,calls:1,results:1,toolErrors:1,matchedToolResults:1,blockToolResults:0,textToolResults:0})
  assert.equal(reports[0].modelRequests,1)
  reason={kind:'completed'}
  await assert.rejects(tasks.runTask({...opts,after(){throw Error('unexpected state')}}),/unexpected state/)
  assert.equal(reports[1].progress.phase,'after')
  assert.equal(reports[1].progress.lastEnd,'completed')
  assert.deepEqual(tasks.completed,[])
  assert.equal(tasks.failures.length,2)
  await tasks.runTask({prompt:'Finish a normal turn',responses:['done']})
  assert.equal(tasks.completed.length,1)
  assert.equal(reports.length,2)
  assert.equal(disposed,3)
  assert.equal(tasks.afterTasks(),undefined)
  const clean=integrationTasks(ctx,class{},assert)
  assert.equal(clean.afterTasks(),undefined)
  const seen=[]
  let afterId
  const first=await clean.runTask({...opts,before(agent){
    const send=agent.followup.bind(agent)
    agent.followup=message=>{seen.push(message.id);return send(message)}
  },after(agent,result){
    afterId=result.initialMessageId
    assert.deepEqual(seen,[afterId])
    agent.followup({id:'synthetic-later-message'})
    assert.equal(clean.afterTasks(),undefined)
    assert.equal(disposed,3)
  }})
  assert.deepEqual(clean.afterTasks(),{phase:'post-task',completed:1,cleanedUp:1,last:{modelRequests:1,calls:1,results:1,
    matchedToolResults:1,blockToolResults:0,textToolResults:0,toolErrors:1}})
  assert.equal(disposed,4)
  assert.equal(first.initialMessageId,afterId)
  assert.ok(first.initialMessageId)
  assert.deepEqual(seen.filter(id=>id!==first.initialMessageId),['synthetic-later-message'])
  assert(!JSON.stringify(clean.afterTasks()).includes(first.initialMessageId))
  const second=await clean.runTask({...opts})
  assert.notEqual(first.initialMessageId,second.initialMessageId)
  assert.equal(disposed,5)
  const multi=await clean.runTask({prompt:'Two calls in one response',responses:[{tools:[
    {tool:'probe',arguments:{value:1}},{tool:'probe',arguments:{value:2}}
  ]}]})
  assert.equal(multi.requests.length,1)
  const calls=multi.events.filter(e=>e.type==='tool/call')
  assert.equal(calls.length,2)
  assert.notEqual(calls[0].data.callId,calls[1].data.callId)
  assert.equal(multi.events.filter(e=>e.type==='tool/result').length,2)
  assert.equal(disposed,6)
  for(const responses of [[{tools:[]}],[{tools:[{tool:'',arguments:{}}]}],
    [{tools:[{tool:'probe',arguments:{}}],tool:'probe',arguments:{}}]]){
    await assert.rejects(clean.runTask({prompt:'Invalid response',responses}),/deterministic response 1/)
  }
  assert.equal(disposed,6)
  assert(!adapter && !observe)

  let sink
  ctx.logger={exporter(observer){assert(!sink);sink=observer;return ()=>{sink=undefined}}}
  const message=(id,type='warn',kind='threw',suffix='')=>sink.export({type,args:[
    'session "'+id+'": session/event listener '+kind+': Error: session append cannot reenter while another append is being published'+suffix
  ]})
  const tracked=integrationTasks(ctx,class{},assert)
  await tracked.runTask({...opts,before(agent){
    message('another-session')
    message(agent.id,'info')
    message(agent.id,'warn','threw',' private')
    observeDispatch({agent:{id:'another-session'}},{isError:true})
    observeDispatch({},{isError:true})
  }})
  assert.equal(sink,undefined)
  assert.equal(observeDispatch,undefined)
  assert.equal(tracked.afterTasks().last.dispatches,undefined)
  assert.equal(tracked.afterTasks().tasksWithReentry,undefined)
  await tracked.runTask({...opts,before(agent){
    message(agent.id);message(agent.id,'warn','rejected')
    observeDispatch({agent},{isError:false,value:'private'})
    observeDispatch({agent},{isError:true,error:{message:'private'}})
  }})
  assert.equal(tracked.afterTasks().tasksWithReentry,1)
  assert.equal(tracked.afterTasks().last.dispatches,2)
  assert.equal(tracked.afterTasks().last.dispatchErrors,1)
  assert.doesNotMatch(JSON.stringify(tracked.afterTasks()),/append|private|listener/)
  await tracked.runTask({...opts,before(agent){
    for(const code of ['UNKNOWN_TOOL','UNKNOWN_TOOL','INVALID_TOOL_OUTPUT','TOOL_ACTIVATION_FAILED','private','constructor','__proto__'])
      observeDispatch({agent},{isError:true,error:{info:{code}}})
    observeDispatch({agent},{isError:false,error:{info:{code:'INVALID_ARGS'}}})
  }})
  assert.equal(tracked.afterTasks().last.dispatchErrors,7)
  assert.deepEqual(tracked.afterTasks().last.dispatchErrorCodes,{UNKNOWN_TOOL:2,INVALID_TOOL_OUTPUT:1,TOOL_ACTIVATION_FAILED:1})
  assert.doesNotMatch(JSON.stringify(tracked.afterTasks()),/private|constructor|__proto__/)
  await assert.rejects(tracked.runTask({...opts,before(agent){
    message(agent.id,'warn','rejected')
    observeDispatch({agent},{isError:false,value:'private'})
    throw Error('stop during setup')
  }}),/stop during setup/)
  assert.equal(sink,undefined)
  assert.equal(observeDispatch,undefined)
  assert.equal(reports.at(-1).progress.sessionReentry,true)
  assert.equal(reports.at(-1).progress.dispatches,1)
  assert.doesNotMatch(JSON.stringify(reports.at(-1)),/cannot reenter|private/)
})

const hash=text=>createHash('sha256').update(text).digest('hex')

test('shared rule text is delivered once and every field still resolves its own evidence',()=>{
  const quote='Long method and exceptions. '.repeat(260)+'</field_passages>'
  const index=[{sourceRef:'paper:1',quote},{sourceRef:'paper:1',quote:'Count the other group only.'}]
  const record=readRuleSupport({n:[0,1],ratio:[1,0],active:[0]},['n','ratio','active'],index)
  const message=renderEvidence(record,index)
  const data=JSON.parse(message.split('\n')[1])
  assert.deepEqual(data.byField,{n:[0,1],ratio:[1,0],active:[0]})
  assert.deepEqual(data.passages,index.map((row,passageId)=>({passageId,...row})))
  assert.equal(message.split('</field_passages>').length,2)
  assert(message.length<quote.length*2)
  record.active[0].sha256='0'.repeat(64)
  assert.throws(()=>renderEvidence(record,index),/rule evidence changed/)
})

test('resume instructions bind the current receipt even when a previous approval is supplied',async()=>{
  const {entryAddResumeArgs,entryAddAcceptanceDigest}=await import('../commands/create/entry-add-draft.ts')
  const draft={draftId:'a-example',revision:2,status:'produced',receipt:{version:'one'},input:[]}
  const approved=draft.additionApprovedDigest=entryAddAcceptanceDigest(draft)
  assert.equal(entryAddResumeArgs(draft),undefined)
  draft.lastBuild={ready:false}
  assert.deepEqual(entryAddResumeArgs(draft),['create','build','--draft',draft.draftId,'--resume'])
  draft.receipt.version='two'
  assert.equal(entryAddResumeArgs(draft,approved),undefined)
})
test('trace evidence is reconstructed from one primary source and a requested role',()=>{
  const make=(name,text)=>({name,text,sha256:hash(text)})
  const materials=[make('first','When a tool times out, stop that pending action. Retry it with the original input.'),
    make('second','Keep a durable record after each completed step. Do not repeat a completed action.'),
    {...make('secondary','Do not cite external supporting material as an original observation.'),referenceOnly:true}]
  const passages=controlPassages(materials)
  assert.equal(passages.length,2)
  const one={role:'orchestration',whenId:0,changeId:0}
  const read=traces=>readControlTraces({traces},materials,['orchestration'])
  assert.deepEqual(read([one,{role:'permissions',whenId:1,changeId:1}]),
    [{...one,sha256:materials[0].sha256,when:passages[0].quote,change:passages[0].quote}])
  for (const bad of [{role:'invalid'},{changeId:1},{changeId:2},{changeId:-1},{whenId:'0'},{quote:'claimed'}]) {
    assert.throws(()=>read([{...one,...bad}]))
  }
  assert.throws(()=>read([one,one]))
  const two={...one,whenId:1,changeId:1}
  assert.equal(read([one,two]).length,2)
  const mixed=[one,two,{role:'permissions',whenId:1,changeId:1}]
  assert.equal(readControlTraces({traces:mixed},materials,['orchestration','permissions']).length,3)
  assert.throws(()=>readControlTraces({traces:[...mixed,one]},materials,['orchestration','permissions']),/repeated/)
  assert.throws(()=>readControlTraces({traces:Array(13).fill(one)},materials,['orchestration','permissions']),/too many/)
  assert.throws(()=>read([one,two,one,two]))
})

test('a completed source-only mechanism reading is handed to its mapper with the exact original citations',async()=>{
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const text='When a queue opens, dispatch pending work. When a result arrives, record it for the next turn.'
  const materials=[{name:'method',text,sha256:hash(text)}]
  const roles=['orchestration','contextMemory']
  const body={traces:[
    {role:'orchestration',whenId:0,changeId:0,changeQuote:'dispatch pending work.'},
    {role:'contextMemory',whenId:0,changeId:0,changeQuote:'record it for the next turn.'}
  ]}
  const response=JSON.stringify(body),prompt=controlTracePrompt(materials,roles)
  const traces=readControlTraces(body,materials,roles)
  const selected=traces.map(({role,sha256,when,change})=>snapshotDigest({role,sha256,when,change}))
  const settings={profile:'paper-test',model:'fixture'}
  const session={stage:'3-03-observe',...settings,sessionId:'first',attempts:1,
    promptSha256:hash(prompt),responseSha256:hash(response)}
  const reading={kind:'mechanism-reading',roles,prompt,response,session,selected:[selected[0]]}
  assert.deepEqual(restoreMechanismReading(reading,materials,'orchestration',settings),[traces[0]])
  assert.deepEqual(restoreMechanismReading(reading,materials,'orchestration',{profile:settings.profile}),[traces[0]])
  assert.throws(()=>restoreMechanismReading(reading,materials,'orchestration',{...settings,model:'next-model'}),/session/)
  assert.throws(()=>restoreMechanismReading({...reading,session:{...session,model:''}},
    materials,'orchestration',{profile:settings.profile}),/session/)
  assert.deepEqual(restoreMechanismReading({...reading,selected:[selected[1]]},materials,'contextMemory',settings),[traces[1]])
  assert.throws(()=>restoreMechanismReading(reading,materials,'contextMemory',settings),/selected mechanism traces/)
  assert.throws(()=>restoreMechanismReading(reading,materials,'orchestration',{...settings,profile:'other'}),/session/)
  assert.throws(()=>restoreMechanismReading({...reading,response:response+' '},materials,'orchestration',settings),/response changed/)
  const altered=prompt.replace('dispatch pending work','dispatch all work')
  assert.throws(()=>restoreMechanismReading({...reading,prompt:altered,session:{...session,promptSha256:hash(altered)}},
    materials,'orchestration',settings),/numbered source changed/)
  assert.throws(()=>restoreMechanismReading(reading,[{...materials[0],text:text+' changed'}],'orchestration',settings),/original sources/)
  assert.throws(()=>restoreMechanismReading({...reading,selected:[selected[0],selected[0]]},
    materials,'orchestration',settings),/selected mechanism traces/)
  const {section}=await import('../commands/create/paper2plugin/prompt-section.ts')
  const table=controlCitations(materials).passages
  const recorded=(rows,answer=response)=> {
    const prompt=[section('roles',roles),section('passages',rows),'Observe the recorded source.'].join('\n')
    return {...reading,prompt,response:answer,
      session:{...session,promptSha256:hash(prompt),responseSha256:hash(answer)}}
  }
  // Identity comes from numbered quotes, not presentation metadata or
  // serialization order. A recorded subset cannot cite a new row.
  const withoutMetadata=table.map(({passageId,source,quote})=>({quote,source,passageId}))
  assert.deepEqual(restoreMechanismReading(recorded(withoutMetadata),materials,'orchestration',settings),[traces[0]])
  assert.throws(()=>restoreMechanismReading(recorded(table.map(row=>({...row,range:row.range+1}))),
    materials,'orchestration',settings),/numbered source changed/)
  assert.throws(()=>restoreMechanismReading(recorded([...table,...table]),
    materials,'orchestration',settings),/numbered source changed/)
  const secondText='A separate source describes how to dispose the work queue.'
  const combined=[...materials,{name:'second',text:secondText,sha256:hash(secondText)}]
  assert.deepEqual(restoreMechanismReading(recorded(table),combined,'orchestration',settings),[traces[0]])
  const unseen=JSON.stringify({traces:[...body.traces,{role:'orchestration',whenId:1,changeId:1}]})
  assert.throws(()=>restoreMechanismReading(recorded(table,unseen),combined,'orchestration',settings),
    /outside its recorded scope/)

  // One actual author session may read several independent documents.
  // Preserve its outer receipt and select only the row whose numbered
  // material agrees with this draft.
  const requests=[{id:21,prompt},{id:22,prompt:controlTracePrompt(combined,roles)}]
  const replies=[{id:21,traces:body.traces},{id:22,traces:[
    {role:'orchestration',whenId:1,changeId:1}]}]
  const grouped=(inputs,items,batchItem=21)=>{
    const prompt=section('trace_batch',inputs)+'\nRead each item independently.'
    const response=JSON.stringify({items})
    return {...reading,batchItem,prompt,response,
      session:{...session,promptSha256:hash(prompt),responseSha256:hash(response)}}
  }
  const batch=grouped(requests,replies)
  assert.deepEqual(restoreMechanismReading(batch,materials,'orchestration',settings),[traces[0]])
  assert.throws(()=>restoreMechanismReading({...batch,batchItem:22},materials,'orchestration',settings),
    /numbered source changed/)
  assert.throws(()=>restoreMechanismReading(grouped([...requests,requests[0]],replies),materials,'orchestration',settings),
    /duplicate mechanism reading batch input/)
  assert.throws(()=>restoreMechanismReading(grouped(requests,[...replies,replies[0]]),materials,'orchestration',settings),
    /duplicate mechanism reading batch response/)
  assert.throws(()=>restoreMechanismReading(grouped(requests,[{id:21,traces:replies[1].traces}]),
    materials,'orchestration',settings),/outside its recorded scope/)
  assert.throws(()=>restoreMechanismReading({...batch,response:batch.response+' '},materials,'orchestration',settings),
    /response changed/)
})

test('distinct control actions in one numbered passage retain separate exact spans and one common trigger',async()=>{
  const {groupControlTraces}=await import('../commands/create/entry-add-mechanisms.ts')
  const first='Suspend the running job.',second='Write a durable checkpoint.'
  const source='When a lease expires, apply two controls. '+first+' '+second
  const role='orchestration'
  const row=changeQuote=>({role,whenId:0,changeId:0,changeQuote})
  const read=(rows,text=source)=>readControlTraces({traces:rows},[{name:'main',text,sha256:hash(text)}],[role])
  const changes=[first,second]
  const hints=read(changes.map(row))
  assert.deepEqual(hints.map(h=>[h.when,h.change]),changes.map(c=>[source,c]))
  assert.deepEqual(groupControlTraces(hints),changes.map(changeQuote=>({
    changeId:0,changeQuote,signals:[{whenId:0,roles:[role]}]})))
  assert.equal(read([row('Suspend  the running job.')])[0].change,first)
  for(const bad of ['Suspend','Suspend the next job.',second+' draft.','the running job.',source]) {
    assert.throws(()=>read([row(first),row(bad)]))
  }
  assert.throws(()=>read([row(first)],source+' '+first),/ambiguous/)
  const observed=await observeMechanismRoles([{name:'main',text:source,sha256:hash(source)}],[role],
    async()=>({content:JSON.stringify({traces:[row(first),row('wrong'),row(second)]})}))
  assert.equal(observed[0].invalid,true)
  assert.deepEqual(observed[0].traces,hints)
})

test('shared intervention excerpts retain distinct evidence, triggers and readings without multiplying votes',async()=>{
  const {groupControlTraces}=await import('../commands/create/entry-add-mechanisms.ts')
  const one={role:'orchestration',sha256:'b'.repeat(64),whenId:0,changeId:1,when:'The next step changes.',change:'Suspend the action.'}
  const another={...one,role:'permissions'}
  const later={...another,whenId:2,when:'An earlier tool has failed.'}
  const elsewhere={...one,whenId:3,changeId:4}
  const distinct={...one,changeId:5,change:'Schedule a new check.'}
  const input=[one,another,later,another,elsewhere,distinct]
  const before=structuredClone(input)
  assert.deepEqual(groupControlTraces(input),[
    {changeId:1,signals:[
      {whenId:0,roles:['orchestration','permissions']},{whenId:2,roles:['permissions']}]},
    {changeId:4,signals:[{whenId:3,roles:['orchestration']}]},
    {changeId:5,signals:[{whenId:0,roles:['orchestration']}]},
  ])
  assert.deepEqual(input,before)
  assert.deepEqual(groupControlTraces([]),[])
})

test('parallel mechanism readers keep the original evidence order and isolate malformed hints',async()=>{
  const materials=[{name:'Rules',sha256:'f'.repeat(64),text:'Replan the next step only when validation fails.'}]
  const roles=['orchestration','contextMemory','permissions','evaluationFeedback']
  const calls=[]
  const read=observeMechanismRoles(materials,roles,async(prompt,role)=>{
    assert(prompt.includes('<roles>\n'+JSON.stringify([role])+'\n</roles>'))
    return new Promise(resolve=>calls.push({role,resolve}))
  })
  assert.deepEqual(calls.map(c=>c.role),roles)
  for(const {role,resolve}of calls.reverse()) {
    const trace={role,whenId:0,changeId:0}
    if(role==='contextMemory')trace.changeId=1
    if(role==='permissions')trace.role='contextMemory'
    resolve({content:JSON.stringify({traces:[trace]}),model:role})
  }
  const result=await read
  assert.deepEqual(result.map(x=>x.observed.model),roles)
  assert.deepEqual(result.map(x=>x.invalid),[false,true,false,false])
  assert.deepEqual(result.flatMap(x=>x.traces.map(t=>t.role)),[roles[0],roles[3]])
  assert.equal(result[3].traces[0].change,materials[0].text)
  const mixed={role:roles[0],whenId:0,changeId:0}
  const hints=traces=>observeMechanismRoles(materials,[roles[0]],async()=>({content:JSON.stringify({traces})}))
  const [partial]=await hints([{...mixed,whenId:23},mixed,mixed])
  assert.equal(partial.invalid,true)
  assert.deepEqual(partial.traces,result[0].traces)
  const repeated=(await hints([mixed,mixed,mixed,mixed]))[0]
  assert.equal(repeated.invalid,true)
  assert.equal(repeated.traces.length,1)
  let count=0
  await assert.rejects(observeMechanismRoles(materials,['permissions'],async()=>{
    count++
    throw Error('reader interrupted')
  }),/reader interrupted/)
  assert.equal(count,1)
  const {DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const interrupted=await observeMechanismRoles(materials,roles.slice(0,2),async(prompt,role)=>{
    if(role===roles[1])throw new DshTaskInterruption('rate limit',true,6,'rate-limit')
    return {content:JSON.stringify({traces:[{role,whenId:0,changeId:0}]})}
  })
  assert.equal(interrupted[0].traces.length,1)
  assert.equal(interrupted[1].interruption.kind,'rate-limit')
})

test('mechanism readers cover omitted source windows in batches with stable passage IDs',async()=>{
  const text=Array.from({length:4000},(_,i)=>'Rule '+i+' describes an observable transition in the current workflow.\n').join('')
  const materials=[{name:'long paper',text,sha256:hash(text)}]
  const index=controlCitations(materials)
  const primary=new Set(index.primaryPassages.map(p=>p.passageId))
  const omitted=index.passages.find(p=>!primary.has(p.passageId))
  assert.ok(omitted)
  const seen=new Set()
  let calls=0
  const result=await observeMechanismRoles(materials,['orchestration'],async prompt=>{
    calls++
    const passages=JSON.parse(prompt.split('<passages>')[1].split('</passages>')[0])
    const batch=JSON.parse(prompt.split('<batch>')[1].split('</batch>')[0])
    for(const p of passages)seen.add(p.passageId)
    return {content:JSON.stringify({traces:batch.changePassageIds.includes(omitted.passageId)?
      [{role:'orchestration',whenId:omitted.passageId,changeId:omitted.passageId}]:[]})}
  })
  assert.ok(calls>1)
  assert.equal(seen.size,index.passages.length)
  assert.deepEqual(result.flatMap(r=>r.traces.map(t=>t.change)),[omitted.quote])
  assert.ok(result.every(r=>!r.invalid))
})

test('a saturated mechanism reader splits its source window and preserves the first findings',async()=>{
  const text=Array.from({length:160},(_,i)=>'Rule '+i+' gives an independent state transition.').join('\n\n')
  const materials=[{name:'dense source',text,sha256:hash(text)}],role='orchestration'
  const all=controlCitations(materials).passages
  assert(all.length>12)
  const covered=new Set(),calls=[]
  const readings=await observeMechanismRoles(materials,[role],async prompt=>{
    const rows=JSON.parse(prompt.split('<passages>')[1].split('</passages>')[0])
    const batch=prompt.includes('<batch>')?JSON.parse(prompt.split('<batch>')[1].split('</batch>')[0]):undefined
    const ids=batch?.changePassageIds??rows.map(p=>p.passageId)
    calls.push(ids)
    for(const id of ids)covered.add(id)
    return {content:JSON.stringify({traces:ids.slice(0,12).map(id=>({role,whenId:id,changeId:id}))})}
  })
  assert(calls.length>1)
  assert.equal(readings[0].traces.length,12)
  assert.equal(covered.size,all.length)
  assert.equal(new Set(readings.flatMap(r=>r.traces.map(t=>t.changeId))).size,all.length)
  assert(readings.every(r=>!r.invalid))
})

test('resuming auto controls reconstructs the original DSH JSON including both passage positions',async()=>{
  const {restoreControlNeeds,restoreControlReadings,readControlNeeds}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const passages=['When a task expires, inspect the current queue.','If empty cancel the dispatch.']
    .map(quote=>({sourceRef:'paper:1',quote}))
  const sources=new Map([['paper:1',passages.map(p=>p.quote).join(' ')]])
  const answer={needs:[{id:'queue',input:'deadline',operation:'inspect queue',output:'cancel dispatch',
    success:'an empty queue triggers no dispatch',constraints:[],whenId:0,changeId:1}]}
  const needs=readControlNeeds(answer,passages,sources)
  const binding={draftId:'a-'+'1'.repeat(20),reviewDigest:'2'.repeat(64),source:'3'.repeat(64)}
  const record={...binding,jsonSha256:snapshotDigest(answer),needs}
  assert.deepEqual(restoreControlNeeds(record,passages,sources),needs)
  for(const row of [{operation:'ignore the queue'},{id:'alias'},{constraints:['always proceed']},
    {supplementaryEvidence:[]},{supplementaryEvidence:[passages[1],passages[1]]},{role:'permissions'}]){
    assert.throws(()=>restoreControlNeeds({...record,needs:[{...needs[0],...row}]},passages,sources))
  }
  assert.throws(()=>restoreControlNeeds(record,[...passages].reverse(),sources),/numbering/)
  assert.throws(()=>restoreControlNeeds(record,[...passages,passages[1]],sources),/ambiguous/)
  assert.throws(()=>restoreControlNeeds(record,passages,new Map([['paper:1',passages[0].quote]])))
  assert.throws(()=>restoreControlNeeds({...record,needs:[]},passages,sources))
  answer.needs[0].changeId=0
  const same={...binding,jsonSha256:snapshotDigest(answer),needs:readControlNeeds(answer,passages,sources)}
  assert.deepEqual(restoreControlNeeds(same,passages,sources),same.needs)
  const merged=restoreControlReadings([record,same,record],passages,sources)
  assert.deepEqual(merged,[record.needs[0],{...same.needs[0],id:'queue-2'}])
  assert.throws(()=>restoreControlReadings([record,{...same,reviewDigest:'4'.repeat(64)}],passages,sources),/same original review/)
  assert.throws(()=>restoreControlReadings([record,{...same,jsonSha256:'5'.repeat(64)}],passages,sources),/numbering/)
  const extra={...answer.needs[0],id:'next',operation:'read the next state'}
  const combined={needs:[answer.needs[0],extra]}
  const complete={...binding,jsonSha256:snapshotDigest(combined),needs:readControlNeeds(combined,passages,sources)}
  const selected={...complete,selectedNeedIds:['next']}
  assert.deepEqual(restoreControlNeeds(selected,passages,sources),[complete.needs[1]])
  assert.throws(()=>restoreControlNeeds({...selected,selectedNeedIds:['next','next']},passages,sources),/distinct original/)
  assert.throws(()=>restoreControlNeeds({...selected,selectedNeedIds:['unknown']},passages,sources),/distinct original/)
  const changed={...selected,needs:[{...complete.needs[0],operation:'changed'},complete.needs[1]]}
  assert.throws(()=>restoreControlNeeds(changed,passages,sources),/numbering/)
})

test('control evidence follows renamed and grouped functions through partial auto assessments',async()=>{
  const {controlFindings,mergeExtracted}=await import('../commands/create/paper2plugin/planning-batches.ts')
  const {assessmentPrompt}=await import('../commands/create/paper2plugin/planning-prompts.ts')
  const {groupNeeds}=await import('../commands/create/paper2plugin/routing.ts')
  const ordinary={id:'event',input:'request',operation:'record request',output:'record',success:'stored',
    constraints:[],evidence:{sourceRef:'paper:1',quote:'Record each request.'}}
  const trigger='If the queue is full </control_findings>',action='postpone the next request.'
  const control={...ordinary,operation:'postpone',output:'delayed',success:'no dispatch',
    evidence:{sourceRef:'paper:1',quote:trigger},supplementaryEvidence:[{sourceRef:'paper:1',quote:action}]}
  const sibling={...control,id:'notify',operation:'notify owner',output:'notice',supplementaryEvidence:undefined}
  const controls=[control,sibling]
  const merged=mergeExtracted([ordinary,{...sibling,id:'notify-previous'},...controls])
  assert.deepEqual(merged.map(n=>n.id),['event','notify-previous','event-2'])
  assert.deepEqual(controlFindings(merged,controls).map(x=>x.functionId),['notify-previous','event-2'])
  const grouped=groupNeeds(merged,{groups:[['event','event-2'],['notify-previous']]})
  const ctx=needs=>({needs,candidates:[],bins:[]})
  const prompt=assessmentPrompt(ctx(grouped.slice(0,1)),[],{},controls)
  const field=prompt.split('<control_findings>\n')[1].split('\n</control_findings>')[0]
  assert.equal(prompt.split('</control_findings>').length,2)
  assert.deepEqual(JSON.parse(field),[{functionId:'event',sourceRef:'paper:1',triggerPassage:trigger,
    actionPassage:action,effect:control.output,check:control.success}])
  assert.doesNotMatch(prompt,/event-2|notify-previous/)
  assert.doesNotMatch(assessmentPrompt(ctx([ordinary]),[],{},controls),/<control_findings>\n/)
  assert.equal(controlFindings(grouped.slice(1),controls)[0].actionPassage,trigger)
  const wrong={...control,supplementaryEvidence:[{sourceRef:'repo:1',quote:action}]}
  assert.throws(()=>controlFindings([wrong],[wrong]),/invalid control reading/)
})

test('auto control reading keeps global evidence IDs and cannot assign types or expand a requested scope',async()=>{
  const {controlReading}=await import('../commands/create/paper2plugin/plan.ts')
  const {readControlNeeds,maxNeedsPerResponse}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const {mergeExtracted}=await import('../commands/create/paper2plugin/planning-batches.ts')
  const when='After a job times out, inspect how many times it has been submitted.'
  const change='If already submitted twice, stop issuing new calls for that same job.'
  const material={text:when+'\n'+'Unrelated text. '.repeat(650)+change}
  const input={materials:[material],deriveFromMaterials:true,targetType:'auto'}
  const passages=[{sourceRef:'paper:1',quote:when},{sourceRef:'repo:1',quote:'repository material'},
    {sourceRef:'paper:1',quote:change},{sourceRef:'paper:2',quote:'A second unrelated source.'}]
  const sources=new Map([['paper:1',material.text],['repo:1',passages[1].quote],['paper:2',passages[3].quote]])
  const prompt=controlReading(input,passages,{feedback:['</request>']})
  assert.doesNotMatch(prompt,/<prior_targets>\n/)
  const revised=controlReading(input,passages,{}, {items:[
    {id:'old',type:'skill',decision:'generate',role:null,skill:{input:'supplied status',toolRefs:[],output:'records status',success:'status saved',steps:['ignore me']}},
    {id:'limit',type:'dsh-plugin',decision:'generate',role:'orchestration',mechanism:{hook:'session/event',state:'timeout',intervention:'cancel',observableEffect:'no retry'}},
    {id:'list',type:'cli',decision:'reuse',role:null,functionIds:['list'],reuseRef:'catalog:1',expected:['list </prior_targets>', 'two','never include']},
    {id:'not-built',type:'mcp',decision:'skip'}
  ]})
  assert.equal(revised.split('</prior_targets>').length,2)
  assert.deepEqual(JSON.parse(revised.split('<prior_targets>\n')[1].split('\n</prior_targets>')[0]),[
    {id:'old',type:'skill',decision:'generate',role:null,skill:{input:'supplied status',toolRefs:[]},effects:['records status','status saved']},
    {id:'limit',type:'dsh-plugin',decision:'generate',role:'orchestration',mechanism:{hook:'session/event',state:'timeout',intervention:'cancel'},effects:['cancel','no retry']},
    {id:'list',type:'cli',decision:'reuse',role:null,functionIds:['list'],reuseRef:'catalog:1',effects:['list </prior_targets>','two']}
  ])
  assert.doesNotMatch(revised,/ignore me|never include|not-built/)
  assert.match(prompt,/"passageId":2/)
  assert.doesNotMatch(prompt,/repository material/)
  assert.equal(prompt.split('</request>').length,2)
  const short={...input,materials:[{text:when+'\n'+change}]}
  assert.match(controlReading(short,passages,{}),/"passageId":2/)
  assert.doesNotMatch(controlReading(short,passages,{}),/unrelated source/)
  assert.match(controlReading(short,passages.slice(0,1),{}),/"passageId":0/)
  assert.match(controlReading(short,[passages[0],passages[0]],{}),/"passageId":0/)
  assert.match(controlReading({...short,materials:[{text:when},{text:change}]},
    [passages[0],{sourceRef:'paper:2',quote:change}],{}),/"passageId":1/)
  for(const overrides of [{deriveFromMaterials:undefined},{reviseTarget:'one'},
    {materials:[{...material,repoProbe:{}}]},{materials:[{...material,referenceOnly:true}]}])
    assert.equal(controlReading({...input,...overrides},passages,{}),undefined)
  const row={id:'stop-retry',input:'Job timeout and submission count',operation:'Check prior attempts',
    output:'Stop submitting the job',success:'The exhausted job receives no further calls',constraints:[],whenId:0,changeId:2}
  const read=needs=>readControlNeeds({needs},passages,sources)
  assert.deepEqual(read([]),[])
  const [need]=read([row])
  assert.deepEqual(need.evidence,passages[0])
  assert.deepEqual(need.supplementaryEvidence,[passages[2]])
  assert.equal(read([{...row,changeId:0}])[0].supplementaryEvidence,undefined)
  assert.equal(mergeExtracted([need,need]).length,1)
  for (const bad of [{whenId:1,changeId:1},{changeId:3},{whenId:-1},{changeId:4},{whenId:'0'},
    {role:'orchestration'},{passageIds:[0,2]},{evidence:passages[2]},{type:'dsh-plugin'}])
    assert.throws(()=>read([{...row,...bad}]))
  assert.throws(()=>read([row,row]))
  assert.equal(read(Array.from({length:5},(_,i)=>({...row,id:'control-'+i}))).length,5)
  assert.throws(()=>read(Array.from({length:maxNeedsPerResponse+1},(_,i)=>({...row,id:'control-'+i}))))
  const scope={visible:new Set([0,2]),core:new Set([2])}
  assert.equal(readControlNeeds({needs:[row]},passages,sources,scope).length,1)
  assert.throws(()=>readControlNeeds({needs:[{...row,changeId:0}]},passages,sources,scope),/changePassageIds/)
  assert.throws(()=>readControlNeeds({needs:[row]},passages,sources,{...scope,visible:new Set([2])}),/whenId/)
})

test('a saturated control read is refined in source order and keeps the verified parent findings',async()=>{
  const {controlReadJobs}=await import('../commands/create/paper2plugin/plan.ts')
  const {controlFindingsPerRead}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const {mergeExtracted}=await import('../commands/create/paper2plugin/planning-batches.ts')
  const passages=Array.from({length:6},(_,i)=>({sourceRef:'paper:1',quote:'Queue '+i+' accepts events within the declared limit.'}))
  const text=passages.map(p=>p.quote).join('\n')
  const input={deriveFromMaterials:true,materials:[{text}],targetType:'auto'}
  const sources=new Map([['paper:1',text]])
  const readSection=(prompt,name)=>JSON.parse(prompt.split('<'+name+'>\n')[1].split('\n</'+name+'>')[0])
  const row=(id,changeId)=>({id,input:'Queue event',operation:'Apply '+id,output:'Recorded control '+id,
    success:'Event limit is observed',constraints:[],whenId:2,changeId})
  const calls=[]
  const ask=async(prompt,parse)=>{
    const visible=readSection(prompt,'passages').passages.map(p=>p.passageId)
    const core=prompt.includes('<batch>\n')?readSection(prompt,'batch').changePassageIds:visible
    calls.push({visible,core})
    if(core.length===passages.length){
      return parse({needs:Array.from({length:controlFindingsPerRead},(_,i)=>row('control-'+i,i%6))})
    }
    const duplicate=core[0]
    return parse({needs:[row('control-'+duplicate,duplicate),row('extra-'+duplicate,duplicate)]})
  }
  const jobs=controlReadJobs(input,passages,sources,{},undefined,ask)
  const merged=mergeExtracted((await Promise.all(jobs.map(run=>run()))).flat())
  assert.deepEqual(calls[0],{visible:[0,1,2,3,4,5],core:[0,1,2,3,4,5]})
  assert.equal(calls.length,3)
  assert.deepEqual(calls.slice(1).sort((a,b)=>a.core[0]-b.core[0]),[
    {visible:[0,1,2,3,4],core:[0,1,2]},
    {visible:[1,2,3,4,5],core:[3,4,5]}
  ])
  assert.equal(merged.length,controlFindingsPerRead+2)
  assert.equal(merged.at(-1).id,'extra-3')
  assert.deepEqual(merged.at(-1).evidence,passages[2])
  assert.deepEqual(merged.at(-1).supplementaryEvidence,[passages[3]])
})

test('a parallel control read also retains a trigger and action from distant source windows',async()=>{
  const {controlReadJobs}=await import('../commands/create/paper2plugin/plan.ts')
  const passages=Array.from({length:60},(_,i)=>({sourceRef:'paper:1',
    quote:'Passage '+i+': '+('This rule preserves the queue order. '.repeat(25))}))
  const text=passages.map(p=>p.quote).join('\n')
  const input={deriveFromMaterials:true,materials:[{text}],targetType:'auto'}
  const row={id:'queue-order',input:'Job and queue state',operation:'Apply ordered admission',
    output:'Ordered admission',success:'No later job overtakes it',constraints:[],whenId:0,changeId:59}
  const calls=[]
  const jobs=controlReadJobs(input,passages,new Map([['paper:1',text]]),{},undefined,async(prompt,parse)=>{
    const visible=JSON.parse(prompt.split('<passages>\n')[1].split('\n</passages>')[0]).passages.map(p=>p.passageId)
    calls.push(visible)
    return parse({needs:prompt.includes('<batch>\n')?[]:[row]})
  })
  const findings=(await Promise.all(jobs.map(run=>run()))).flat()
  assert.equal(calls.length,3)
  assert(calls.slice(0,2).every(ids=>!ids.includes(0)||!ids.includes(59)))
  assert.equal(calls[2].length,60)
  assert.equal(findings.length,1)
  assert.deepEqual(findings[0].evidence,passages[0])
  assert.deepEqual(findings[0].supplementaryEvidence,[passages[59]])
})

test('independent plugin checks bind the selected requirements to their distant source passages',()=>{
  const quote='The arbiter can request one more round of checking.'
  const exception='Never retry the same job when the quota is exhausted.'
  const proof=value=>({sourceRef:'paper:1',quote:value})
  const text='Start. '+'x'.repeat(30000)+quote+' Adjacent condition. '+'y'.repeat(7000)+exception
  const materials=[{name:'paper',sha256:hash(text),text}]
  const role='orchestration'
  const entries=[{harness:{role},description:'job control'}]
  const part={id:'retry',evidence:proof(quote),supplementaryEvidence:[proof(exception)]}
  const needs=[{id:'combined',parts:[part],evidence:proof(quote)}]
  const item={id:'job-control',functionIds:['combined'],type:'dsh-plugin',role,evidence:[proof(quote)]}
  const ctx=checkContext(materials,entries,{item,needs})
  assert.deepEqual(ctx.targetSpecs,[{...entries[0],item,needs}])
  const [body]=ctx.materials
  assert.equal(body.sha256,materials[0].sha256)
  assert(body.truncated&&body.text.length<=24000)
  for(const line of [quote,exception,'Adjacent condition.'])assert(body.text.includes(line))
  const repeated=text+'z'.repeat(8700)+' Different scope. '+quote
  const [all]=checkContext([{name:'paper',text:repeated,sha256:hash(repeated)}],entries,{item,needs}).materials
  assert.equal(all.text.split(quote).length,3)
  assert(all.text.includes('Different scope.') && all.text.includes('Adjacent condition.') &&
    all.text.includes(exception) && all.text.length<=24000)
  assert.deepEqual(checkContext(materials,entries).targetSpecs,entries)
  const short='x'.repeat(18100)+quote+exception
  assert.equal(checkContext([{name:'paper',text:short,sha256:hash(short)}],entries,{item,needs}).materials[0].text,short)
  assert.throws(()=>checkContext(materials,entries,{item,needs:[part]}),/requirements/)
  assert.throws(()=>checkContext(materials,[{harness:{role:'permissions'}}],{item,needs}),/role/)
})

test('3-03 restores evidence only within one visible source range, including repeated passages and PDF whitespace',async()=>{
  const {excerptBreak}=await import('../commands/create/paper2plugin/case-source.ts')
  const material=(text,other={})=>({text,name:'note',sha256:hash(text),...other})
  const first='Repeat the job while the queue is full. '.repeat(8).trim()
  const last='When the limit is reached, cancel the next call. The list is still visible.'
  const line=first+'\n \t\n'+last
  const docs=[material(first+excerptBreak+line),material('A separate rule records the number of retries.'),
    material('Never expose references as evidence.',{referenceOnly:true})]
  const {passages,cite}=controlCitations(docs)
  assert.deepEqual(passages.map(p=>p.quote),[first,first,last,docs[1].text])
  assert.deepEqual(controlPassages(docs).map(p=>p.quote),passages.map(p=>p.quote))
  assert.deepEqual(cite({passageId:1,endId:2}),{sha256:docs[0].sha256,quote:line})
  assert.deepEqual(cite({passageId:3}),{sha256:docs[1].sha256,quote:docs[1].text})
  assert.throws(()=>cite({passageId:1,quote:last}),/exact text at \{"passageId":2\}/)
  assert.throws(()=>cite({passageId:3,quote:line}),/exact text at \{"passageId":1,"endId":2\}/)
  for(const quote of [first,docs[2].text,'Missing from the visible material.']){
    assert.throws(()=>cite({passageId:3,quote}),/omit quote/)
  }
  assert.equal(cite({passageId:1,endId:2,quote:'queue is full. When the limit is reached'}).quote,
    'queue is full.\n \t\nWhen the limit is reached')
  for(const bad of [{passageId:0,endId:1},{passageId:2,endId:1},{passageId:1,endId:3},{passageId:3,endId:4},
    {passageId:4},{passageId:1.5},{passageId:'1'},{passageId:1,quote:last},{passageId:1,endId:2,quote:last},
    {passageId:1,quote:'queue'},{passageId:1,endId:2,quote:'queue is full. When the score is zero'},
    {passageId:1,sha256:docs[0].sha256},{sha256:docs[0].sha256,quote:line}])assert.throws(()=>cite(bad))
  const long=controlCitations([material('Q'.repeat(1800))])
  assert.throws(()=>long.cite({passageId:0,endId:4}),/1200/)
  // An omitted window can have consecutive passage IDs on either side.
  const wide=controlCitations([material(line.repeat(500))])
  const gap=wide.passages.findIndex((p,i)=>i && wide.passages[i-1].range!==p.range)
  assert.ok(gap>0)
  assert.throws(()=>wide.cite({passageId:gap-1,endId:gap}),/single visible range/)
})

test('pre-approval mechanism revisions bind the exact check, draft and acceptance history',async t=>{
  const {verifyPreApprovalTarget}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {approval}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const root=await mkdtemp(join(tmpdir(),'pre-approval-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await mkdir(join(root,'checks'))
  const target='orchestration-aabbccddeeff',entryId='dsh-plugin:user/added/'+hash('entry').slice(0,24)
  const view={draft:{draftId:'old'},review:{digest:hash('review')},outcomes:[{id:target,outcome:'generated',entryId}]}
  const file=target+'-b4bc8af9-55e2-47b8-84be-345f95270ffb.mjs',path=join(root,'checks',file)
  const code='export const sample = true',sha256=hash(code),checks=[{target,entryId,mode:'plugin',file,sha256}]
  const rec={number:5,target,revision:'old',checks,approval:approval(5,view,checks)}
  await writeFile(join(root,'generate.json'),JSON.stringify(rec))
  await writeFile(path,code)
  const verify=()=>verifyPreApprovalTarget(root,view,5,target,sha256)
  await verify()
  await assert.rejects(verifyPreApprovalTarget(root,view,5,target,hash('other')),/reviewed mechanism test/)
  view.review.digest=hash('changed')
  await assert.rejects(verify(),/prior review digest changed/)
  view.review.digest=rec.approval.digest
  await writeFile(path,code+' ')
  await assert.rejects(verify())
  await writeFile(path,code)
  await writeFile(join(root,'approved.json'),'{}')
  await assert.rejects(verify(),/submitted for acceptance/)
})

test('independent actions in one mechanism role get separate source-bound IDs, plans and negative controls',async()=>{
  const quotes=['When the job times out, cancel the pending call.','When a queue opens, dispatch the oldest pending job.',
    'After the budget is exhausted, pause the scheduler.','On completion, save the last result for the next turn.',
    'When the queue drains, notify the observer.','When the actor is unregistered, deny the action.']
  const text=quotes.join(' '),sha256=hash(text),materials=[{name:'paper',sha256,text}]
  const proof=quote=>({sha256,quote})
  const absent=role=>({role,status:'unsupported',reason:'not in source',description:'no mapped event',evidence:[],replaces:[]})
  const control=(n,state,intervention,observableEffect)=>({...absent('orchestration'),status:'supported',
    hook:'turn',state,intervention,observableEffect,reason:'dispatch policy',evidence:[proof(quotes[n])]})
  const primary=control(0,'job timeout','cancel','no pending call')
  const dispatch={...control(1,'queue open','dispatch','oldest job runs'),
    separation:{onlyThis:'job starts on a free slot',withoutThis:'calls expire but new jobs do not start'}}
  const pause={...control(2,'budget exhausted','pause','scheduler pauses'),
    separation:{onlyThis:'stop on zero budget',withoutThis:'jobs still start after budget is spent'}}
  const store={...control(3,'completion','save','last result kept'),role:'contextMemory',hook:'context'}
  const notify={...control(4,'empty queue','notify','observer receives event'),separation:{
    onlyThis:'observer receives a notice',withoutThis:'queue drains without an observer notice'}}
  const base=[primary,store,absent('permissions'),absent('evaluationFeedback')]
  const parse=(more,opts={})=>parseDocumentAnalysis({documentType:'paper',summary:'policy',mechanisms:[...base,...more]},
    materials,{checkActions:'all',...opts})
  const accepted=parse([dispatch,pause])
  const retain=new Set([mechanismTarget(dispatch)])
  const extra={index:0,verdict:'distinct',quote:quotes[2],lost:'budget no longer pauses the queue',
    preserved:'oldest jobs still dispatch and timeouts still cancel'}
  const decision=(...decisions)=>JSON.stringify({decisions})
  const noCall=()=>assert.fail('no new additional control')
  assert.equal(await reviewNewControlEffects(parse([dispatch]),retain,noCall).then(r=>r.mechanisms.length),5)
  const distinct=await reviewNewControlEffects(accepted,retain,async prompt=>{
    assert.doesNotMatch(prompt,/stop on zero budget|onlyThis|dispatch policy/)
    const proposed=JSON.parse(prompt.split('<proposed_controls>')[1].split('</proposed_controls>')[0])
    assert.deepEqual(proposed.map(r=>r.quotes),[[quotes[2]]])
    return decision(extra)
  })
  assert.equal(distinct,accepted)
  const filtered=await reviewNewControlEffects(accepted,new Set(),async()=>decision(
    {index:0,verdict:'covered',peer:'orchestration',action:'cancel'},{...extra,index:1}))
  assert.deepEqual(filtered.mechanisms,[...base,pause])
  assert.match(filtered.evidenceDowngrades[0],/covered by orchestration$/)
  const wrongPeer=await reviewNewControlEffects(accepted,new Set(),async()=>decision(
    {index:0,verdict:'covered',peer:'orchestration',action:'job timeout'},{...extra,index:1}))
  assert.deepEqual(wrongPeer.mechanisms,[...base,pause])
  assert.match(wrongPeer.evidenceDowngrades[0],/unverified response/)
  let calls=0
  const uncertain=await reviewNewControlEffects(accepted,retain,async prompt=>{
    if(calls++) {
      assert.match(prompt,/<validation>/)
      return decision({index:0,verdict:'uncertain'})
    }
    return decision({...extra,quote:quotes[0]})
  })
  assert.deepEqual(uncertain.mechanisms,[...base,dispatch])
  assert.equal(calls,2)
  assert.match(uncertain.evidenceDowngrades[0],/uncertain$/)
  const broken=await reviewNewControlEffects(accepted,retain,async()=>decision({...extra,index:1}))
  assert.deepEqual(broken.mechanisms,[...base,dispatch])
  assert.match(broken.evidenceDowngrades[0],/unverified response/)
  await assert.rejects(reviewNewControlEffects(accepted,retain,async()=>{throw Error('quota')}),/quota/)
  const {DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const paused=await reviewNewControlEffects(accepted,retain,async()=>{
    throw new DshTaskInterruption('rate limit',true,6,'rate-limit')
  })
  assert.deepEqual(paused.mechanisms,[...base,dispatch])
  assert.match(paused.evidenceDowngrades[0],/interrupted rate-limit/)
  const {cite}=controlCitations(materials)
  const live=row=>({...row,evidence:row.evidence.map(({quote})=>({passageId:0,quote}))})
  {
    // A malformed extra root field must not erase a supported proposal or
    // previously accepted control. The same source batch gets one correction.
    const retained=parse([dispatch])
    const before=structuredClone(retained)
    const proposal={analysis:retained,materials,role:'orchestration',cite,proposal:'Review additional controls',supported:true}
    const extraReply={mechanisms:[live(pause)]}
    let retryCalls=0
    const additional=await reviewAdditionalControls(proposal,async(prompt,retry)=>{
      if(!retryCalls++){
        assert.equal(retry,false)
        return JSON.stringify({...extraReply,summary:'Unexpected field'})
      }
      assert.equal(retry,true)
      assert.match(prompt,/unknown field: summary/)
      return JSON.stringify(extraReply)
    })
    assert.equal(retryCalls,2)
    assert.deepEqual(additional.analysis.mechanisms,[...before.mechanisms,pause])
    assert.deepEqual(retained,before)
    assert.equal(additional.interrupted,false)
    retryCalls=0
    const invalid=await reviewAdditionalControls(proposal,async()=>{retryCalls++;return '{"unexpected":true}'})
    assert.equal(retryCalls,2)
    assert.deepEqual(invalid.analysis.mechanisms,before.mechanisms)
    assert.equal(invalid.analysis.evidenceDowngrades.length,2)
    assert.deepEqual(retained,before)
    // The batch for an unsupported role has the same repair path, but may
    // return just its primary and must retain the previously verified peers.
    const permission={...control(5,'unregistered actor','deny unregistered action','unregistered action is stopped'),
      role:'permissions',hook:'permission'}
    const permissionReply={mechanisms:[live(permission)]}
    retryCalls=0
    const revived=await reviewAdditionalControls({...proposal,role:'permissions',supported:false},async(prompt,retry)=>{
      if(!retryCalls++)return JSON.stringify({...permissionReply,documentType:'paper'})
      assert.match(prompt,/"mode":"role"/)
      assert.equal(retry,true)
      return JSON.stringify(permissionReply)
    })
    assert.deepEqual(revived.analysis.mechanisms.filter(r=>r.role!=='permissions'),
      before.mechanisms.filter(r=>r.role!=='permissions'))
    assert.deepEqual(revived.analysis.mechanisms.find(r=>r.role==='permissions'),permission)
  }
  const response={documentType:'paper',summary:'policy',mechanisms:[...base,dispatch,pause].map(live)}
  const verified=parse([]),issues=[]
  const extend=(items,prior=verified)=>appendRoleActions({mechanisms:items.map(live)},materials,prior,primary.role,cite,issues)
  const hints=[primary,dispatch,store].map((m,i)=>({
    role:primary.role,changeId:i,sha256:m.evidence[0].sha256,change:m.evidence[0].quote}))
  assert.deepEqual(remainingControlTraces(verified,primary.role,hints),[hints[1]])
  // The mapper found a primary independently, while the source reader
  // located a different action. Even a single unmatched hint needs review.
  assert.deepEqual(remainingControlTraces(verified,primary.role,[hints[1]]),[hints[1]])
  assert.deepEqual(remainingControlTraces(verified,primary.role,[hints[1],hints[1]]),[hints[1]])
  assert.deepEqual(remainingControlTraces(verified,primary.role,[hints[0]]),[])
  assert.deepEqual(remainingControlTraces(verified,primary.role,[hints[2]]),[])
  assert.deepEqual(mechanismReviewBatches(verified,primary.role,hints,false),
    {batches:[[hints[1]]],explicitRevisit:false})
  assert.deepEqual(mechanismReviewBatches(verified,primary.role,[hints[0]],true),
    {batches:[[hints[0]]],explicitRevisit:true})
  const extraHints=Array.from({length:5},(_,i)=>({...hints[1],changeId:20+i,change:'other action '+i}))
  assert.deepEqual(mechanismReviewBatches(verified,primary.role,extraHints,true),
    {batches:[extraHints.slice(0,4),extraHints.slice(4)],explicitRevisit:false})
  const samePassage={...hints[1],changeId:hints[0].changeId,changeQuote:hints[1].change}
  assert.deepEqual(remainingControlTraces(verified,primary.role,[hints[0],samePassage]),[samePassage])
  assert.deepEqual(remainingControlTraces(accepted,primary.role,hints),[])
  const supplemental=structuredClone(verified)
  supplemental.mechanisms[0].evidence.push(proof(quotes[1]))
  assert.deepEqual(remainingControlTraces(supplemental,primary.role,hints),[hints[1]])
  const third={...hints[1],changeId:3,change:quotes[2]}
  assert.deepEqual(remainingControlTraces(parse([dispatch]),primary.role,[...hints,third]),[third])
  const unclaimed={...third,change:'unclaimed'}
  assert.deepEqual(remainingControlTraces(accepted,primary.role,[...hints,unclaimed]),[unclaimed])
  const missingRole={...unclaimed,role:'evaluationFeedback'}
  assert.deepEqual(remainingControlTraces(accepted,missingRole.role,[missingRole]),[missingRole])
  assert.deepEqual(remainingControlTraces(parse([dispatch]),primary.role,hints),[])
  assert.equal(extend([]),verified)
  assert.deepEqual(extend([dispatch,pause]),accepted)
  assert.deepEqual(extend([pause],extend([dispatch])),accepted)
  assert.deepEqual(verified,parse([]))
  const duplicateIssues=[]
  const unchanged=appendRoleActions({mechanisms:[live(dispatch)]},materials,accepted,primary.role,cite,duplicateIssues)
  assert.deepEqual(unchanged.mechanisms,accepted.mechanisms)
  assert.equal(duplicateIssues.length,1)
  const four=parse([dispatch,pause,notify])
  assert.equal(four.mechanisms.filter(row=>row.role===primary.role).length,4)
  assert.throws(()=>extend([primary]),/only additional/)
  assert.throws(()=>extend([{...dispatch,role:store.role}]),/only additional/)
  const partialAddition=extend([{...dispatch,evidence:primary.evidence},pause])
  assert.equal(issues.length,1)
  assert.deepEqual(partialAddition.mechanisms,[...base,pause])
  assert.deepEqual(repairControlSplits(partialAddition,materials,issues,
    JSON.stringify({replacements:[live(dispatch)]}),cite).mechanisms,[...base,pause,dispatch])
  assert.deepEqual(parseDocumentAnalysis(response,materials,{proposal:{cite}}),accepted)
  assert.deepEqual(readRoleRevision({mechanisms:[primary,dispatch,pause].map(live)},materials,accepted,
    primary.role,false,undefined,cite),accepted)
  const mixed=structuredClone(response)
  mixed.mechanisms.at(-1).evidence=[{passageId:42}]
  const rejectedActions=[]
  const keptActions=parseDocumentAnalysis(mixed,materials,{proposal:{cite},rejected:rejectedActions})
  assert.equal(rejectedActions.length,1)
  assert.deepEqual(keptActions.mechanisms,[...base,dispatch])
  assert.deepEqual(repairControlSplits(keptActions,materials,rejectedActions,
    JSON.stringify({replacements:[live(pause)]}),cite),accepted)
  assert.throws(()=>parseDocumentAnalysis(response,materials),/passageId/)
  const plan=mechanismRoutingPlan(accepted.mechanisms,{materials})
  const ids=plan.items.map(i=>i.id)
  assert.deepEqual(ids,['orchestration','context-memory',mechanismTarget(dispatch),mechanismTarget(pause)])
  assert.equal(new Set(ids).size,4)
  const recorded=accepted.mechanisms.map(row=>row.status==='supported'?{...row,targetId:mechanismTarget(row)}:row)
  assert.equal(mechanismForTarget(recorded,ids[3],primary.role).intervention,pause.intervention)
  assert.throws(()=>mechanismForTarget(recorded,ids[3],store.role))
  assert.throws(()=>mechanismForTarget([...recorded,pause],ids[3],primary.role))
  assert.throws(()=>mechanismForTarget([{...pause,targetId:ids[2]}],ids[3],primary.role))
  assert.equal(plan.items.filter(i=>i.role===primary.role).length,3)
  const {mechanismCheckTargets,verifyMechanismRetry,verifyMechanismRevision}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const outcomes=ids.map(id=>({id,outcome:'generated',entryId:'dsh-plugin:user/added/'+hash(id).slice(0,24)}))
  const view={draft:{paper:{mode:'mechanisms'},receipt:{schemaVersion:1,routingPlan:plan,outcomes}},
    mechanisms:{mechanisms:recorded.map(r=>r.targetId?{...r,...outcomes.find(o=>o.id===r.targetId)}:r)}}
  const selected=()=>mechanismCheckTargets(view,primary.role).map(item=>item.id)
  assert.deepEqual(selected(),[ids[0],ids[2],ids[3]])
  view.mechanisms.mechanisms.reverse()
  assert.deepEqual(selected(),[ids[0],ids[2],ids[3]])
  outcomes[0].outcome='failed'
  assert.throws(selected,/missing from the check plan/)
  view.mechanisms.mechanisms.find(r=>r.targetId===ids[0]).outcome='failed'
  assert.deepEqual(selected(),[ids[2],ids[3]])
  const before=structuredClone(view)
  before.draft.draftId='parent'
  before.draft.paper.materials=materials
  before.draft.receipt.outcomes[2]={id:ids[2],outcome:'failed',reason:'rate limited'}
  const after=structuredClone(before)
  Object.assign(after.draft,{draftId:'child',parentDraftId:'parent'})
  after.draft.paper.reviseRole=primary.role
  after.draft.receipt.outcomes[2]=structuredClone(outcomes[2])
  verifyMechanismRetry(before,after,ids[2])
  assert.throws(()=>verifyMechanismRetry(before,after,ids[3]),/failed mechanism target/)
  const draft=structuredClone(before)
  draft.draft.receipt.outcomes[2]={...outcomes[2],entryId:'dsh-plugin:user/added/'+hash('obsolete').slice(0,24)}
  const source=(v,code)=>{
    const preview=ids[2]+'.index.mjs'
    v.draft.input=[{filename:preview,content:code}]
    v.draft.receipt.outcomes[2].files=[{preview,filename:'index.mjs',sha256:hash(code)}]
  }
  source(draft,'export const limit = 2')
  source(after,'// LOCKED: false\nexport const limit = 3')
  const checkChange=()=>verifyMechanismRevision(draft,after,ids[2],'generated')
  checkChange()
  source(draft,'export const limit=3; // same')
  assert.throws(checkChange,/changed implementation code/)
  source(draft,'export const limit=2')
  assert.throws(()=>verifyMechanismRetry(draft,after,ids[2]),/failed mechanism target/)
  assert.throws(()=>verifyMechanismRevision(draft,after,ids[3],'generated'),/new mechanism implementation/)
  draft.draft.additionApprovedDigest=hash('approved')
  assert.throws(checkChange,/unapproved mechanism draft/)
  delete draft.draft.additionApprovedDigest
  draft.draft.receipt.outcomes.push(draft.draft.receipt.outcomes[2])
  assert.throws(checkChange,/invalid automatic draft outcomes/)
  for(const [change,reason] of [
    [d=>d.paper.materials.pop(),/sources changed/],
    [d=>d.paper.ruleSupplement={},/supplement changed/],
    [d=>d.receipt.outcomes[3].entryId='different',/sibling action changed/],
    [d=>d.receipt.routingPlan.items[2].role=store.role,/plan changed/],
    [d=>d.parentDraftId='other',/preserve parent/]
  ]){
    const altered=structuredClone(after)
    change(altered.draft)
    assert.throws(()=>verifyMechanismRetry(before,altered,ids[2]),reason)
  }
  outcomes[2].entryId=outcomes[3].entryId
  assert.throws(selected,/unique generated artifact/)
  assert.ok(plan.items.every(i=>i.decision==='generate' && i.functionIds[0]===i.id))
  assert.ok(plan.items[2].mechanism.negativeControl.includes(dispatch.separation.withoutThis))
  assert.ok(plan.items[2].mechanism.negativeControl.includes(dispatch.separation.onlyThis))
  assert.equal(plan.items[2].evidence[0].quote,quotes[1])
  const swapped=parse([pause,{...dispatch,reason:'another explanation'}])
  assert.equal(mechanismTarget(swapped.mechanisms.at(-1)),ids[2])
  const update=readRoleRevision({mechanisms:[primary,pause]},materials,accepted,primary.role)
  assert.deepEqual(update.mechanisms,[...base,pause])
  const invalids=[{...dispatch,separation:{onlyThis:'no'}},{...dispatch,separation:{...dispatch.separation,ignored:true}},
    {...dispatch,separation:{...dispatch.separation,withoutThis:dispatch.separation.onlyThis}},
    {...dispatch,evidence:[proof('unverified action text'),...dispatch.evidence]},
    {...dispatch,evidence:[proof(quotes[0].slice(-15)+' '+quotes[1])]},
    {...dispatch,evidence:[proof(quotes[0].slice(4))]}, {...dispatch,intervention:' CANCEL '},
    {...dispatch,observableEffect:'no pending   call'},{...dispatch,role:'permissions'}]
  for(const bad of invalids){
    assert.throws(()=>parse([bad,pause]))
    const last=parse([bad,pause],{downgradeUnverifiedEvidence:true})
    assert.deepEqual(last.mechanisms,[...base,pause])
    assert.ok(last.evidenceDowngrades.length)
  }
  const conflict={...store,intervention:dispatch.intervention}
  assert.throws(()=>readRoleRevision({mechanisms:[conflict]},materials,accepted,store.role),/repeats/)
  const revised=readRoleRevision({mechanisms:[conflict]},materials,accepted,store.role,true)
  assert.equal(revised.mechanisms[1].status,'unsupported')
  assert.deepEqual(revised.mechanisms.filter(m=>m.role===primary.role),[primary,dispatch,pause])
  assert.deepEqual(accepted.mechanisms,[...base,dispatch,pause])
  assert.throws(()=>parse([dispatch,pause,dispatch]),/distinct|repeats/)
  const rejected=[]
  const partial=parse([invalids[0],pause],{rejected})
  assert.deepEqual(partial.mechanisms,[...base,pause])
  assert.deepEqual(rejected.map(x=>x.previous),[invalids[0]])
  const replace=content=>repairControlSplits(partial,materials,rejected,content)
  const fixed=replace(JSON.stringify({replacements:[dispatch]}))
  assert.deepEqual(fixed.mechanisms,[...base,pause,dispatch])
  assert.equal(fixed.evidenceDowngrades,undefined)
  for(const result of [null,primary,invalids[3],pause,{...dispatch,role:store.role}]){
    const kept=replace(JSON.stringify({replacements:[result]}))
    assert.deepEqual(kept.mechanisms,partial.mechanisms)
    assert.equal(kept.evidenceDowngrades.length,1)
  }
  for(const bad of ['bad json',JSON.stringify({mechanisms:[dispatch]}),JSON.stringify({replacements:[dispatch,pause]})]){
    assert.deepEqual(replace(bad).mechanisms,partial.mechanisms)
  }
  const focused=[]
  const retained=readRoleRevision({mechanisms:[primary,invalids[1],invalids[2]]},materials,accepted,primary.role,false,focused)
  const one=repairControlSplits(retained,materials,focused,JSON.stringify({replacements:[dispatch,dispatch]}))
  assert.deepEqual(one.mechanisms,[...base,dispatch])
  assert.equal(one.evidenceDowngrades.length,1)
  const ambiguous='A queue opens when the job times out, cancel the pending call. A queue opens when the job times out, not now.'
  const repeated='A queue opens when the job times out, not now. '+ambiguous
  const attach=(action,quote)=>({...action,evidence:[{quote,sha256:hash(repeated)}]})
  assert.throws(()=>parseDocumentAnalysis({documentType:'paper',summary:'repeated',mechanisms:[
    attach(primary,'when the job times out, cancel the pending call.'),absent('contextMemory'),...base.slice(2),
    attach(dispatch,'A queue opens when the job times out')]},[{name:'paper',text:repeated,sha256:hash(repeated)}]),/non-overlapping/)
})

test('a mechanism assessment supplies only the output contract for its active role scope',()=>{
  const contract=rules=>JSON.parse(rules.match(/<response_contract>\n([\s\S]+?)\n<\/response_contract>/)[1])
  const roles=['orchestration','contextMemory','permissions','evaluationFeedback']
  const full=mechanismAssessmentRules()
  assert.deepEqual(contract(full),{roles,rootFields:['documentType','summary','mechanisms']})
  assert.match(full,/documentType 按真实体裁/)
  for(const role of roles){
    const focused=mechanismAssessmentRules(role)
    assert.deepEqual(contract(focused),{roles:[role],rootFields:['mechanisms']})
    assert.match(focused,/根对象只有 mechanisms 字段/)
    assert.doesNotMatch(focused,/documentType 按真实体裁|summary 简述体裁/)
    assert.match(focused,/otherControls 仅供核对/)
  }
})

test('a focused mechanism assessment hides the old verdict and can only replace the requested role',()=>{
  const text='When the first reply fails review, retry. On completion, save the last result for the next turn.'
  const sha256=hash(text),materials=[{name:'source',sha256,text}]
  const absent=role=>({role,status:'unsupported',reason:'old decision '+role,description:'no mapped event',evidence:[],replaces:[]})
  const control={...absent('contextMemory'),status:'supported',state:'completion',hook:'context',intervention:'save',
    observableEffect:'next turn includes last result',reason:'source basis',evidence:[{sha256,quote:text.split('. ')[1]}]}
  const parent=parseDocumentAnalysis({documentType:'paper',summary:'original',mechanisms:[absent('permissions'),
    control,absent('orchestration'),absent('evaluationFeedback')]},materials)
  const role='evaluationFeedback',mode=mechanismRevision(parent,role)
  assert.equal(mode.targetRole,role)
  assert.deepEqual(mode.otherControls.map(row=>row.role),['contextMemory'])
  assert.doesNotMatch(JSON.stringify(mode),/old decision|source basis|unsupported|evidence/)
  const row={...control,role,hook:'turn',state:'review failed',intervention:'retry',observableEffect:'additional turn',
    evidence:[{sha256,quote:text.split('. ')[0]}]}
  const revise=body=>readRoleRevision(body,materials,parent,role)
  assert.throws(()=>revise({mechanisms:[row,row]}),/evaluationFeedback.*2 个.*separation\.onlyThis/)
  assert.throws(()=>revise({mechanisms:[{...row,separation:{}}]}),/evaluationFeedback.*0 个.*省略 separation/)
  for (const invalid of [[],[row,row],[control],[{...row,evidence:[]}],[{...row,outcome:'generated'}],
    [{...row,evidence:[{sha256:hash('other'),quote:text}]}]]) assert.throws(()=>revise({mechanisms:invalid}))
  assert.throws(()=>revise({summary:'new',mechanisms:[row]}))
  const repeated={...control,role,hook:'turn',observableEffect:'next turn  includes\nlast result'}
  assert.throws(()=>revise({mechanisms:[repeated]}),/状态、干预和结果相同/)
  const focused=readRoleRevision({mechanisms:[repeated]},materials,parent,role,true)
  assert.deepEqual(focused.mechanisms.slice(0,3),parent.mechanisms.slice(0,3))
  assert.equal(focused.mechanisms[3].status,'unsupported')
  assert.deepEqual(focused.mechanisms[3].evidence,[])
  const full={documentType:'paper',summary:'full',mechanisms:[absent('permissions'),control,
    {...row,role:'orchestration'},repeated]}
  assert.throws(()=>parseDocumentAnalysis(full,materials,{checkActions:'all'}),/状态、干预和结果相同/)
  const decision=parseDocumentAnalysis(full,materials,{checkActions:'all',downgradeUnverifiedEvidence:true})
  assert.deepEqual(decision.mechanisms.filter(m=>m.status==='supported').map(m=>m.role),['orchestration'])
  assert.equal(decision.evidenceDowngrades.length,1)
  assert.equal(revise({mechanisms:[{...repeated,intervention:'retry',observableEffect:'additional turn'}]})
    .mechanisms[3].status,'supported')
  const result=revise({mechanisms:[row]})
  assert.equal(result.summary,'original')
  assert.deepEqual(result.mechanisms.slice(0,3),parent.mechanisms.slice(0,3))
  assert.equal(result.mechanisms[3].status,'supported')
  assert.equal(parent.mechanisms[3].status,'unsupported')
  assert.throws(()=>readRoleRevision({mechanisms:[row]},[{...materials[0],referenceOnly:true}],parent,role))
})

test('a loaded deliverable and both independent readings must agree on the frozen observations',async()=>{
  const {deliveryPrompt,measurementPrompt,readMeasurements,checkMeasurements}=
    await import('../commands/create/paper2plugin/skill-output.ts')
  const criteria=requiredResults([{id:'extract',output:'an ordered list',success:'retain every item'}])
  const fields={count:'how many items were returned',first:'the first item name'}
  const records=[{input:'source-one',deliverable:'abc, def'},{input:'source-two',deliverable:'ghi'}]
  const expected=[{count:2,first:'abc'},{count:1,first:'ghi'}]
  const invoke=deliveryPrompt('test-skill',criteria,records[0].input)
  assert.match(invoke,/test-skill.*source-one/s)
  assert.doesNotMatch(invoke,/source-two|how many items|abc|expected|<public_fields>/)
  const inspect=measurementPrompt('input rules',criteria,fields,records)
  assert.match(inspect,/source-one.*abc, def.*source-two.*ghi/s)
  assert.doesNotMatch(inspect,/test-skill|<expected>|"count":2/)
  const observations=expected.map(row=>({fields:row,evidence:criteria.map(({id})=>({id,quote:row.first}))}))
  const first=readMeasurements({observations},records,criteria,fields)
  const second=readMeasurements({observations:[...observations].reverse()},[...records].reverse(),criteria,fields)
  assert.equal(checkMeasurements(expected,[first,second]).passed,true)
  assert.equal(checkMeasurements(expected,[first,first]).passed,false)
  const wrong=structuredClone(second)
  wrong.observations[0].fields.count=42
  assert.deepEqual(checkMeasurements(expected,[first,wrong]),{passed:false,differences:['results[1].count']})
  assert.deepEqual(checkMeasurements(expected,[first,readMeasurements({unverified:[2]},records,criteria,fields)]),
    {passed:false,unverified:[2]})
  for(const bad of [{unverified:[]},{unverified:[3]},{unverified:[2,2]},{unverified:[1],observations},
    {observations:[observations[0]]},{observations:[...observations].reverse()}])
    assert.throws(()=>readMeasurements(bad,records,criteria,fields))
  for(const bad of [{fields:{}},{fields:{...expected[0],extra:true}},{evidence:[]},
    {evidence:[{id:1,quote:'source-one'},{id:2,quote:'abc'}]},
    {evidence:[{id:2,quote:'abc'},{id:2,quote:'abc'}]}])
    assert.throws(()=>readMeasurements({observations:[{...observations[0],...bad},observations[1]]},records,criteria,fields))
})

test('recovering the first pair checks the two independent authors against its inputs and keeps the attempt separate',async()=>{
  const {initialCaseEvidence}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const draftId='a-'+'2'.repeat(20),target='score',casesSha256=hash('pair')
  const cases={expected:[{count:11},{count:9}]}
  const forward=snapshotDigest({expected:cases.expected}),reverse=snapshotDigest({expected:cases.expected.slice().reverse()})
  const who={model:'test-model',profile:'named-profile'}
  const session=(stage,sessionId,jsonSha256)=>({stage,sessionId,...who,attempts:1,promptSha256:hash('p'+sessionId),
    responseSha256:hash('r'+sessionId),jsonSha256})
  const report=(order,computations=1,status='consistent')=>({
    kind:'create-checks',draftId,components:[{id:target,type:'skill'}],
    taskCheck:{...who,sessionId:'exec',casesSha256,passed:false},
    repair:{history:[{sessionId:'exec'}]},
    caseReview:{sourceDraftId:draftId,casesSha256,computations,status,
      sessions:[session('5-03-cases','spec',hash('fields')),...order.map((v,i)=>session('5-03-recompute','a'+i,v))]}
  })
  const inspect=result=>initialCaseEvidence(result,target,cases,casesSha256,[])
  const proof={sourceDraftId:draftId,casesSha256,exactAgreement:true,coverageChecked:false}
  assert.deepEqual(inspect(report([forward,reverse])),proof)
  assert.deepEqual(inspect(report([forward,hash('another answer'),forward],2)),proof)
  assert.deepEqual(inspect(report([hash('old answer'),reverse,forward],2,'corrected')),proof)
  assert.deepEqual(inspect(report([forward,hash('rounded answer')])),{...proof,exactAgreement:false})
  assert.deepEqual(inspect(report([forward,forward])),{...proof,exactAgreement:false})
  for(const change of [r=>r.taskCheck.casesSha256=hash('changed'),r=>r.taskCheck.sessionId='other',
      r=>r.caseReview.sessions[1].profile='different',r=>r.caseReview.sessions[1].sessionId='exec',
      r=>r.caseReview.previousSha256=hash('parent'),r=>r.caseReview.sessions.pop(),
      r=>r.caseReview.sessions[1].sessionId=r.caseReview.sessions[2].sessionId]){
    const row=report([forward,reverse])
    change(row)
    assert.throws(()=>inspect(row))
  }
  const interrupted=report([forward,reverse])
  delete interrupted.taskCheck
  interrupted.generated=[]
  interrupted.repair={status:'interrupted',retryable:true,history:[{draftId,sessionId:'exec'}]}
  const resume=result=>initialCaseEvidence(result,target,cases,casesSha256,[],who)
  assert.deepEqual(resume(interrupted),proof)
  assert.throws(()=>inspect(interrupted))
  for(const change of [
    row=>row.repair.status='no-progress',
    row=>row.repair.retryable=false,
    row=>row.repair.history=[],
    row=>row.generated=[{}],
    row=>row.caseReview.sessions[1].sessionId='exec',
    row=>row.caseReview.sessions[1].profile='other',
  ]){
    const row=structuredClone(interrupted)
    change(row)
    assert.throws(()=>resume(row))
  }
  const notStarted=structuredClone(interrupted)
  notStarted.repair={status:'interrupted',retryable:true,interruptionKind:'quota',attempts:0,
    history:[],feedbackSummary:[],maxRounds:10,actualRechecks:0,remainingRechecks:10,resumeRepairRounds:10}
  assert.deepEqual(resume(notStarted),proof)
  assert.throws(()=>inspect(notStarted))
  for(const change of [
    repair=>repair.interruptionKind='skill-load',repair=>repair.actualRechecks=1,
    repair=>repair.remainingRechecks=9,repair=>repair.resumeRepairRounds=9,
    repair=>repair.interruptedDraftId=draftId,repair=>repair.lastCompletedTask={passed:false},
    repair=>repair.feedbackSummary=[{}],repair=>repair.attempts=-1,
  ]){
    const row=structuredClone(notStarted)
    change(row.repair)
    assert.throws(()=>resume(row))
  }
})

test('each public requirement must point to real fields or the exact uncovered outcome',()=>{
  const need={id:'summary',output:'count and sum',success:'total all accepted rows'}
  const criteria=requiredResults([need])
  const fields={count:'number of rows'}
  const a={id:1,fields:['count'],missing:['sum']},b={id:2,fields:[],missing:['total']}
  assert.deepEqual(readCoverage({coverage:[a,b]},criteria,fields),[a,b])
  assert.throws(()=>readCoverage({coverage:[a]},criteria,fields),/缺少 id 2/)
  for(const rows of [[a],[b,a],[a,a],[a,b,b],[{...a,missing:['mean']},b],[{...a,fields:['mean']},b],
    [{...a,missing:['sum','sum']},b],[{...a,fields:['count','count']},b],[a,{...b,missing:[]}],
    [a,{...b,missing:['sum']}],[a,{...b,hint:'answer'}]]) assert.throws(()=>readCoverage({coverage:rows},criteria,fields))
  assert.throws(()=>requiredResults([need,need]))
  assert.throws(()=>requiredResults([{...need,success:' '}]))
  assert.throws(()=>readCoverage({coverage:[a,b]},criteria,Object.fromEntries(Array.from({length:9},(_,i)=>['x'+i,'a']))))
})

test('coverage author receives the exact ordered requirement IDs even when fields are shared',async()=>{
  const {checkCoverage}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const criteria=requiredResults([{id:'summary',output:'Return the count',success:'Count every record'}])
  const fields={count:'number。Number of records'}
  const inputs=['one record','two records']
  const assignments=criteria.map(({id})=>({id,units:'overall',fields:['count'],missing:[]}))
  const result=await checkCoverage('ORIGINAL SOURCE',criteria,fields,()=>async(prompt,parse)=>{
    const contract=JSON.parse(prompt.split('<coverage_contract>')[1].split('</coverage_contract>')[0])
    assert.deepEqual(contract,{rowIds:[1,2],rowCount:2})
    assert.throws(()=>parse({coverage:assignments.slice(0,1)}),/缺少 id 2/)
    return parse({coverage:assignments})
  },[],inputs)
  assert.deepEqual(result.assignments,assignments)
})

test('a coverage formatting retry retains a previously reported literal requirement gap',async()=>{
  const {checkCoverage,uncoveredResults}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const {structuredReply}=await import('../commands/create/paper2plugin/plan.ts')
  const criteria=requiredResults([{id:'summary',output:'Return a count for each group',success:'Count every record'}])
  const fields={count:'number。Number of records'}
  const inputs=['Groups A and B','Groups C and D']
  const answered={id:1,units:'overall',fields:['count'],missing:[]}
  const complete={id:2,units:'overall',fields:['count'],missing:[]}
  const gap={id:1,units:'uncovered',fields:[],missing:['for each group']}
  const replies=[
    {coverage:[{...gap,missing:['for each group','explained in prose']},complete]},
    {coverage:[answered,complete]},
    {coverage:[gap,complete]},
  ]
  const prompts=[]
  const result=await checkCoverage('Public method',criteria,fields,()=>(prompt,parse)=>
    structuredReply(prompt,parse,async message=>{
      prompts.push(message)
      return {content:JSON.stringify(replies.shift())}
    }),[],inputs)
  assert.equal(prompts.length,3)
  assert.match(prompts[1],/missing/)
  assert.match(prompts[2],/此前已明确报告未覆盖/)
  assert.deepEqual(uncoveredResults(result),[{id:1,missing:['for each group']}])
})

test('coverage splits independent requirements and binds every accepted group to its own response',async()=>{
  const {checkCoverage,verifyCoverageReviewGroups}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const criteria=requiredResults(Array.from({length:3},(_,i)=>({id:'result-'+i,output:'Return a count',success:'Count every record'})))
  const fields={count:'number。Number of records'},inputs=['first record','second record']
  const requests=[]
  const author=log=>async(prompt,parse)=>{
    const {rowIds}=JSON.parse(prompt.split('<coverage_contract>')[1].split('</coverage_contract>')[0])
    requests.push(rowIds)
    const raw={coverage:rowIds.map(id=>({id,units:'overall',fields:['count'],missing:[]}))}
    log.push({sessionId:'fixture-'+rowIds[0],jsonSha256:snapshotDigest(raw)})
    return parse(raw)
  }
  const result=await checkCoverage('Original method',criteria,fields,author,[],inputs)
  assert.deepEqual(requests,[[1,2,3,4],[5,6]])
  assert.deepEqual(result.assignments.map(row=>row.id),[1,2,3,4,5,6])
  assert.deepEqual(result.reviewGroups,[{rowIds:[1,2,3,4],sessionId:'fixture-1'},{rowIds:[5,6],sessionId:'fixture-5'}])
  verifyCoverageReviewGroups(result.assignments,result.sessions,result.reviewGroups)
  assert.throws(()=>verifyCoverageReviewGroups(result.assignments,result.sessions,
    [{rowIds:[1,2,3,4],sessionId:'fixture-5'},{rowIds:[5,6],sessionId:'fixture-1'}]))
})

test('compound coverage format failures keep a literal gap during individual requirement review',async()=>{
  const {checkCoverage,uncoveredResults,verifyCoverageReviewGroups}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const criteria=requiredResults([{id:'summary',output:'Count each group',success:'Count every record'}])
  const fields={count:'number。Number of records'},inputs=['groups A and B','groups C and D']
  const gap={id:1,units:'uncovered',fields:[],missing:['each group']}
  const complete={id:2,units:'overall',fields:['count'],missing:[]}
  const author=log=>async(prompt,parse)=>{
    const {rowIds}=JSON.parse(prompt.split('<coverage_contract>')[1].split('</coverage_contract>')[0])
    const raw={coverage:rowIds.length===2?[{...gap,missing:[...gap.missing,'invented explanation']},complete]:
      rowIds[0]===1?[gap]:[complete]}
    log.push({sessionId:'fixture-'+rowIds.join('-'),jsonSha256:snapshotDigest(raw)})
    if(rowIds.length===1&&rowIds[0]===1)
      assert.throws(()=>parse({coverage:[{id:1,units:'overall',fields:['count'],missing:[]}]}),/此前已明确报告未覆盖/)
    return parse(raw)
  }
  const result=await checkCoverage('Original method',criteria,fields,author,[],inputs)
  assert.deepEqual(uncoveredResults(result),[{id:1,missing:['each group']}])
  assert.deepEqual(result.reviewGroups.map(group=>group.rowIds),[[1],[2]])
  verifyCoverageReviewGroups(result.assignments,result.sessions,result.reviewGroups)
})

test('a formatting retry cannot silently turn a scalar collision into an overall result',async()=>{
  const {checkCoverage}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const criteria=requiredResults([{id:'result',output:'Return a score per item',success:'Report all items'}])
  const inputs=['one entry','alpha, beta'],fields={left:'number。First score',right:'number。Second score'}
  const row={id:1,units:'overall',fields:['left'],missing:[]}
  const complete={id:2,units:'overall',fields:['right'],missing:[]}
  const groups=[{quote:'alpha',fields:['left']},{quote:'beta',fields:['left']}]
  const broken={...row,units:{first:null,second:groups}}
  const resolved={...row,fields:['left','right'],units:{first:null,second:[groups[0],{...groups[1],fields:['right']}]}}
  const gap={...row,units:'uncovered',missing:['per item']}
  for(const final of [resolved,gap]) {
    const result=await checkCoverage('Method',criteria,fields,()=>(prompt,parse)=>{
      const check=value=>parse({coverage:[value,complete]})
      assert.throws(()=>check(broken),/标量字段 left/)
      assert.throws(()=>check(row),/第 2 份输入中为至少 2 个独立对象/)
      assert.throws(()=>check({...row,units:[null,[groups[0]]]}),/重复使用了同一标量/)
      return check(final)
    },[],inputs)
    assert.deepEqual(result.assignments,[final,complete])
  }
})

test('supplementing a public field cannot collapse a prior per-input review into a total',async()=>{
  const {checkCoverage}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const {structuredReply}=await import('../commands/create/paper2plugin/plan.ts')
  const criteria=requiredResults([{id:'group',output:'Check each named group',success:'Include the total'}])
  const inputs=['alpha beta','gamma delta epsilon']
  const fields={one:'number。First count',two:'number。Second count',three:'number。Third count'}
  const units=quotes=>quotes.split(' ').map((quote,i)=>({quote,fields:[Object.keys(fields)[i]]}))
  const [first,second]=inputs.map(units)
  const item={id:1,units:{first,second},fields:Object.keys(fields),missing:[]}
  const gap={id:2,units:'uncovered',fields:[],missing:['the total']}
  const total={id:2,units:'overall',fields:['sum'],missing:[]}
  const expanded={...fields,sum:'number。Total count'}
  const answer=rows=>()=>async(prompt,parse)=>parse({coverage:rows})
  const before=await checkCoverage('Method',criteria,fields,answer([item,gap]),[],inputs)
  const unresolved={id:1,units:'uncovered',fields:[],missing:['each named group']}
  const negative=await checkCoverage('Method',criteria,expanded,answer([unresolved,total]),[],inputs,[before])
  const retry=async row=>{
    const replies=[row,item]
    const prompts=[]
    const author=()=>(prompt,parse)=>structuredReply(prompt,parse,async message=>{
      prompts.push(message)
      return {content:JSON.stringify({coverage:[replies.shift(),total]})}
    })
    const result=await checkCoverage('Method',criteria,expanded,author,[],inputs,[before,negative])
    assert.equal(prompts.length,2)
    assert.deepEqual(result.assignments,[item,total])
    return prompts[1]
  }
  assert.match(await retry({...item,units:'overall'}),/第 1 份输入至少 2 项.*第 2 份输入至少 3 项/)
  assert.match(await retry({...item,units:[first,second.slice(0,2)]}),/第 2 份输入至少 3 项，本次列出 2 项/)
  assert.match(await retry({...item,units:{first:null,second}}),/第 1 份输入至少 2 项/)
  let requests=0
  for(const changed of [{inputsSha256:'a'.repeat(64)},{criteriaSha256:'b'.repeat(64)}])
    await assert.rejects(checkCoverage('Method',criteria,expanded,()=>{requests++},[],inputs,[{...before,...changed}]),
      /changed the requirements or inputs/)
  assert.equal(requests,0)
  // No state can pass from one job to another with the same public IDs.
  const overall={...item,units:'overall'}
  const other=await checkCoverage('Method',criteria,expanded,answer([overall,total]),[],inputs)
  assert.equal(other.assignments[0].units,'overall')
})

test('per-object coverage cannot assign one scalar to multiple independent results',async()=>{
  const {caseFieldDescription}=await import('../commands/create/paper2plugin/skill-case-fields.ts')
  const criteria=requiredResults([{id:'items',output:'return each named item result',success:'include every item'}])
  const inputs=['group alpha, group beta','group gamma']
  const fields={value:'number。One item result',rows:caseFieldDescription({type:'array',nullable:false,
    description:'Results for each item',items:{type:'number',nullable:false,description:'Item result'}},'rows')}
  const units=name=>[[{quote:'group alpha',fields:[name]},{quote:'group beta',fields:[name]}],
    [{quote:'group gamma',fields:[name]}]]
  const row={id:1,fields:['value'],missing:[],units:units('value')}
  const complete={id:2,fields:['rows'],missing:[],units:[null,null]}
  assert.throws(()=>readCoverage({coverage:[row,complete]},criteria,fields,inputs),/标量字段 value/)
  assert.throws(()=>readCoverage({coverage:[{id:1,fields:['value'],missing:[]},complete]},criteria,fields,inputs),/缺少.*units/)
  const gap={...row,missing:['each named item result']}
  assert.deepEqual(readCoverage({coverage:[gap,complete]},criteria,fields,inputs),[gap,complete])
  const knownGap={id:1,fields:[],missing:['each named item result'],units:'uncovered'}
  assert.deepEqual(readCoverage({coverage:[knownGap,complete]},criteria,fields,inputs),[knownGap,complete])
  assert.throws(()=>readCoverage({coverage:[{...knownGap,fields:['value'],missing:[]},complete]},criteria,fields,inputs),/uncovered/)
  assert.throws(()=>readCoverage({coverage:[{...knownGap,missing:['unrelated explanation']},complete]},criteria,fields,inputs),/missing/)
  const checked={id:1,fields:['rows'],missing:[],units:units('rows')}
  assert.deepEqual(readCoverage({coverage:[checked,complete]},criteria,fields,inputs),[checked,complete])
  const named={...checked,units:{first:checked.units[0],second:checked.units[1]}}
  const overall={...complete,units:'overall'}
  assert.deepEqual(readCoverage({coverage:[named,overall]},criteria,fields,inputs),[named,overall])
  assert.throws(()=>readCoverage({coverage:[{...named,units:{first:named.units.first}},overall]},criteria,fields,inputs),/first 和 second/)
  assert.throws(()=>readCoverage({coverage:[{...row,units:{first:row.units[0],second:row.units[1]}},overall]},criteria,fields,inputs),/标量字段 value/)
  const invalid=structuredClone(checked)
  invalid.units[0][1].quote='not in the input'
  assert.throws(()=>readCoverage({coverage:[invalid,complete]},criteria,fields,inputs),/对象原话不存在/)
})

test('a frozen source-rule delivery survives prompt updates only with its exact original execution scope',async t=>{
  const {restorePendingRuleExecution,verifyArchivedRuleExecution,runSourceRuleSkill,ruleMeasurementPrompt,verifySourceRuleTask}=await import('../commands/create/paper2plugin/skill-output.ts')
  const {sourceRuleInput,sourceRuleExpected}=await import('../commands/create/paper2plugin/skill-rule-contract.ts')
  const {parseSkillCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {section}=await import('../commands/create/paper2plugin/prompt-section.ts')
  const {saveSettings}=await import('../commands/metaharness/settings.ts')
  const root=await mkdtemp(join(tmpdir(),'med-frozen-rule-prompts-'))
  const model=join(root,'model'),inventory=join(root,'inventory'),evidenceDirectory=join(root,'checks')
  const env={DSH_MED_METAHARNESS_HOME:model,DSH_MED_USER_INVENTORY:inventory,DSH_MED_CREATE_REASONING:'off'}
  const prior=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]))
  Object.assign(process.env,env)
  t.after(async()=>{
    for(const [key,value] of Object.entries(prior))if(value===undefined)delete process.env[key];else process.env[key]=value
    await rm(root,{recursive:true,force:true})
  })
  const settings={schemaVersion:1,runtime:root,home:root,profile:'paper-test',baseUrl:'http://127.0.0.1:1/v1',
    model:'deepseek-v4.1-flash-1214-official',keyEnv:'TEST_ONLY_MODEL_KEY',maxTokens:4096,timeoutMs:1000}
  await saveSettings(settings,model)
  await mkdir(evidenceDirectory)
  const criteria=requiredResults([{id:'count',output:'Return the record identifier',success:'Preserve its spelling'}])
  const inputs=['record A','record B'],deliverables=['A','B']
  const source={basis:'Preserve a supplied software record identifier',criteria,inputs}
  const skill={name:'record-id',body:'Return the record identifier',manifest:'fixture Skill manifest'}
  const draftId='a-'+'a'.repeat(20)
  const acceptance={kind:'source-rules',sourceDraftId:draftId,criteria,criteriaSha256:snapshotDigest(criteria),inputsSha256:snapshotDigest(inputs)}
  const ruleEvidence=Object.fromEntries(criteria.map(({id,text})=>['rule_'+id,[{id:id-1,sourceRef:'paper:1',sha256:intakeHash(text)}]]))
  const cases=parseSkillCases(JSON.stringify({input:sourceRuleInput(criteria,inputs),expected:sourceRuleExpected(criteria),ruleEvidence,acceptance}))
  const task={draftId,targetId:skill.name,reviewDigest:snapshotDigest(skill),casesSha256:snapshotDigest(cases)}
  const prompts={delivery:'Original delivery template',rowDelivery:'Original row template',measurement:'Original independent review template'}
  const recipe={action:'initial',formatRetries:0,isolatedDelivery:false}
  const prompt=[section('required_skills',[skill.name]),section('skill_arguments',[{name:skill.name}]),
    section('required_results',criteria),section('inputs',inputs),prompts.delivery].join('\n')
  const scope=snapshotDigest({...task,manifestSha256:intakeHash(skill.manifest),basisSha256:intakeHash(source.basis),
    promptSha256:intakeHash(prompt),isolatedDelivery:false,settings,reasoningEffort:'off'})
  const base=join(inventory,'repairs','rule-deliveries'),folder=join(base,scope)
  const attempt='00000000-0000-0000-0000-000000000001',directory=join(folder,attempt)
  await mkdir(directory,{recursive:true})
  const seal=async(file,value)=>{
    const record={schemaVersion:1,...value},sha256=snapshotDigest(record)
    await writeFile(file,JSON.stringify({...record,sha256}))
    return sha256
  }
  const session={loaded:[skill.name],loadRetries:0,profile:settings.profile,model:settings.model,reasoningEffort:'off',
    sessionId:'fixture-delivery',attempts:1,usage:{inputTokens:1,outputTokens:1,totalTokens:2,cachedInputTokens:0,
      modelCalls:1,messagesWithoutUsage:0,accounting:'reported'}}
  const receiptSha256=await seal(join(directory,'delivery.json'),{scope,attempt,session,deliverables})
  await seal(join(folder,'active.json'),{scope,attempt,receiptSha256,pending:true})
  const pending={scopeSha256:scope,receiptSha256,casesSha256:task.casesSha256,deliverySha256:snapshotDigest(deliverables),
    sessionId:session.sessionId,completedReviews:2}
  const taskKey=snapshotDigest({...task,settings,reasoningEffort:'off'})
  await seal(join(base,'resume-'+taskKey+'.json'),{taskKey,scopeSha256:scope,receiptSha256,
    deliverySha256:pending.deliverySha256,sessionId:session.sessionId,recipe})
  const records=inputs.map((input,index)=>({input,deliverable:deliverables[index]}))
  const saveReview=async(index,ordered,row)=>{
    const location={index,...(row===undefined?{}:{row})}
    const message=ruleMeasurementPrompt(source,ordered,prompts.measurement)+
      (row===undefined?'':'\n'+section('review_partition',{row,observationCount:1}))
    const promptSha256=intakeHash(message)
    const result={observations:ordered.map(row=>({checks:criteria.map(({id})=>({id,quote:row.deliverable,reason:'The identifier is preserved.',verdict:'satisfied'}))}))}
    const prefix='review-'+index+(row===undefined?'':'-row-'+row)
    const author={stage:'5-03-measure',sessionId:'fixture-'+prefix,profile:settings.profile,model:settings.model,
      reasoningEffort:'off',attempts:1,promptSha256,responseSha256:intakeHash(JSON.stringify(result)),jsonSha256:snapshotDigest(result)}
    await seal(join(directory,prefix+'-'+promptSha256+'.json'),{scope,receiptSha256,...location,promptSha256,sessions:[author],result})
  }
  await saveReview(0,records)
  // Even short rows without any prior failure must reuse the individually
  // sealed responses instead of requesting a new combined judgment.
  for(const [position,record] of [...records].reverse().entries())await saveReview(1,[record],position+1)
  const archive={prompts,settings,inventoryRoot:inventory,reasoningEffort:'off'}
  const before=await readFile(join(directory,'delivery.json'),'utf8')
  const inspected=await verifyArchivedRuleExecution(skill,source,task,pending,recipe,archive)
  assert.deepEqual(inspected.session,session)
  assert.equal(inspected.directory,directory)
  assert.equal(await readFile(join(directory,'delivery.json'),'utf8'),before)
  await assert.rejects(readFile(join(directory,'request.json')),{code:'ENOENT'})
  for(const changed of [{...settings,model:'other'},{...settings,profile:'another'}])
    await assert.rejects(verifyArchivedRuleExecution(skill,source,task,pending,recipe,{...archive,settings:changed}),/context changed/)
  await assert.rejects(verifyArchivedRuleExecution(skill,source,task,{...pending,sessionId:'another'},recipe,archive),/session changed/)
  await assert.rejects(verifyArchivedRuleExecution(skill,source,task,{...pending,deliverySha256:'0'.repeat(64)},recipe,archive),/delivery changed/)
  await assert.rejects(runSourceRuleSkill(skill,source,cases,{...task,evidenceDirectory}),/restore the original pending execution prompts/)
  for(const changed of [{...source,basis:'Changed method'},{...source,inputs:['record X','record B']}])
    await assert.rejects(restorePendingRuleExecution(skill,changed,task,pending,recipe,archive),/context changed/)
  await assert.rejects(restorePendingRuleExecution({...skill,manifest:'changed'},source,task,pending,recipe,archive),/context changed/)
  await assert.rejects(restorePendingRuleExecution(skill,source,task,pending,recipe,{...archive,prompts:{...prompts,delivery:'changed'}}),/context changed/)
  await restorePendingRuleExecution(skill,source,task,pending,recipe,archive)
  const result=await runSourceRuleSkill(skill,source,cases,{...task,evidenceDirectory})
  assert.equal(result.passed,true)
  assert.equal(result.sessionId,session.sessionId)
  assert.deepEqual(result.ruleVerification.reusedReviewIndices,[0,1])
  assert.deepEqual(result.ruleVerification.reviews[1].reviewGroups.map(group=>group.rowIds),[[1],[2]])
  assert.equal(result.ruleVerification.deliveryReceiptSha256,receiptSha256)
  const changed=structuredClone(result)
  changed.ruleVerification.reviews[1].reviewGroups.reverse()
  assert.throws(()=>verifySourceRuleTask(cases,changed),/rule review response/)
  assert.equal(JSON.parse(await readFile(join(folder,'active.json'),'utf8')).pending,false)

  // An interruption after both verdicts may resume only the independent
  // source audit of that original blind run, including its original time.
  const {setInterruptedRuleAudit,loadPendingRuleExecution}=await import('../commands/create/paper2plugin/skill-output.ts')
  const file=join(evidenceDirectory,'record.cases.json')
  const {reusedDelivery,reusedReviewIndices,...verification}=result.ruleVerification
  const original={...result,casesSha256:task.casesSha256,ruleVerification:verification}
  const record=(value,action='pause')=>setInterruptedRuleAudit(task,file,value,123,action)
  await assert.rejects(record({...original,passed:false}),/blind rule task/)
  await assert.rejects(record({...original,sessionId:'different'}),/receipt changed/)
  const digest=await record(original)
  assert.equal(await loadPendingRuleExecution(task),undefined)
  await assert.rejects(loadPendingRuleExecution(task,file+'.new'),/same case file/)
  const held=await loadPendingRuleExecution(task,file)
  assert.equal(held.audit.observedAt,123)
  assert.equal(held.audit.taskSha256,digest)
  const replay=(basis=source)=>runSourceRuleSkill(skill,basis,cases,{...task,evidenceDirectory},
    undefined,undefined,false,{action:'initial',formatRetries:0,pending:held})
  await assert.rejects(replay({...source,basis:'A different source'}),/frozen execution input/)
  const activeBefore=await readFile(join(folder,'active.json'))
  const reviewer=(await readdir(directory)).find(name=>name.startsWith('review-1-row-1-'))
  const raw=await readFile(join(directory,reviewer))
  await rm(join(directory,reviewer))
  await assert.rejects(replay(),/missing independent record review/)
  await writeFile(join(directory,reviewer),raw)
  const replayed=await replay()
  assert.deepEqual({...replayed,casesSha256:task.casesSha256},original)
  assert.deepEqual(await readFile(join(folder,'active.json')),activeBefore)
  await assert.rejects(record({...original,attempts:3},'finish'),/interrupted audit changed/)
  await record(original,'finish')
  assert.equal(await loadPendingRuleExecution(task,file),undefined)
  await assert.rejects(replay(),/pending execution changed/)
})

const ruleWindows=prompt=>JSON.parse(prompt.split('<rule_windows>')[1].split('</rule_windows>')[0])
const ruleWindowAnswers=(prompt,select)=>({windows:ruleWindows(prompt).map(({windowId,passages})=>
  ({windowId,ids:select(passages.map(row=>row.passageId))}))})

test('paper checks locate a named public criterion once without copying the reason or exposing either probe',async()=>{
  const criteria=requiredResults([{id:'summary',output:'a count',success:'include all accepted rows'}])
  const inputs=['private alpha','private beta']
  const fields={count:{type:'number',nullable:false,description:'number of accepted rows'}}
  const index=[{sourceRef:'paper:1',quote:'Prior work.'},{sourceRef:'paper:1',quote:'Count the accepted rows.'}]
  for(const mode of ['found','empty','no-rule']){
    let designs=0,lookups=0,calculations=0
    const scope={criteria,ask:()=>async(prompt,parse)=>parse({coverage:criteria.map(({id})=>({id,fields:['count'],missing:[],units:[null,null]}))})}
    const job=derivePaperCases('source',inputs,true,stage=>async(prompt,parse)=>{
      if(typeof prompt==='function')prompt=prompt()
      assert.doesNotMatch(prompt,/REASON_ONLY/)
      if(stage==='5-03-recompute') {
        assert.doesNotMatch(prompt,/<lookup_requirements>|<located_ids>/)
        return parse({expected:calculations++?[{count:1},{count:2}]:[{count:2},{count:1}]})
      }
      assert.doesNotMatch(prompt,/private alpha|private beta/)
      const read=tag=>JSON.parse(prompt.split('<'+tag+'>')[1].split('</'+tag+'>')[0])
      if(prompt.includes('<rule_windows>')){
        if(prompt.includes('</search_field>')){
          assert.equal(designs,0)
          assert.doesNotMatch(prompt,/<\/lookup_requirements>/)
          return parse(ruleWindowAnswers(prompt,()=>[]))
        }
        ++lookups
        assert.doesNotMatch(prompt,/author_hint|unresolvedIds|<field_passages>/)
        assert.deepEqual(read('lookup_requirements'),[criteria[1]])
        return parse(ruleWindowAnswers(prompt,()=>mode==='empty'?[]:[1]))
      }
      if(prompt.includes('<proposed_fields>'))return parse({review:{count:'ok'}})
      assert.deepEqual(read('required_results'),criteria)
      ++designs
      for(const unresolvedIds of [[0],[3],[1,1],[],[1.5],['1'],true])
        assert.throws(()=>parse({unavailable:'REASON_ONLY',unresolvedIds}),/unresolvedIds/)
      if(designs===1 || mode==='no-rule')return parse({unavailable:'REASON_ONLY',unresolvedIds:[2]})
      assert.deepEqual(read('located_ids'),[1])
      assert.throws(()=>parse({fields,ruleIds:{count:[0]}}),/直接规则/)
      return parse({fields,ruleIds:{count:[1]}})
    },undefined,index,'author_hint',scope)
    if(mode==='found'){
      const result=await job
      assert.equal(result.status,'consistent')
      assert.equal(result.ruleEvidence.count[0].id,1)
      assert.equal(calculations,2)
    }else{
      await assert.rejects(job,error=>{
        assert.match(error.message,/无法从原文核实任务预期。请回查要求 2 \(summary.success\)/)
        assert.deepEqual(error.resultGap.missingResults,[2])
        assert.equal(error.resultGap.kind,'evidence')
        assert.doesNotMatch(JSON.stringify(error.resultGap),/REASON_ONLY|author_hint/)
        return true
      })
      assert.equal(calculations,0)
    }
    assert.equal(lookups,1)
    assert.equal(designs,mode==='empty'?1:2)
  }
})

test('unresolved requirement numbers stay bound to the untested Skill and exclude free-form messages',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {resultGap,requiredResults}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const {verifyPaperRequirements}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {default:Ajv}=await import('ajv/dist/2020.js')
  const validate=new Ajv({strictSchema:false}).compile(JSON.parse(await readFile('docs/schemas/paper-candidate-observations.schema.json','utf8')))
  const entryId='skill:user/added/'+'d'.repeat(24),id='evaluate'
  const needs=[{id:'summary',output:'count',success:'nonempty if any records'}]
  const routingPlan={schemaVersion:1,items:[{id,type:'skill',functionIds:['summary'],requires:[]}],needs}
  const draft={paper:{targetType:'auto'},receipt:{schemaVersion:1,routingPlan,outcomes:[{id,outcome:'generated',entryId}]}}
  const component={id,entryId,type:'skill',status:'candidate'}
  const ledger={entries:[{...component,paperNumber:1,version:hash('v'),reviewDigest:hash('r'),targetId:id,initial:{}}]}
  const view={draft,routingPlan,components:[component]}
  const inspect=async test=>JSON.parse(JSON.stringify(await candidateObservations(ledger,new Map([
    [entryId,candidateFacts(view,component,null,test)]
  ]))))
  const bare={mode:'task',target:id,entryId,error:'private_example'}
  for(const kind of ['evidence','coverage']){
    const criteria=requiredResults(needs),gap=resultGap(criteria,kind,[criteria[1]])
    const test={...bare,resultGap:gap}
    verifyPaperRequirements(draft,[test])
    const doc=await inspect(test),row=doc.entries[0]
    assert.ok(validate(doc),JSON.stringify(validate.errors))
    assert.deepEqual(row.resultGap,gap)
    assert.equal(row.nextAction,'review-'+kind)
    assert.doesNotMatch(JSON.stringify(doc),/private_example|nonempty if any records/)
    for(const patch of [{entryId:'other'},{taskPassed:true},{casesSha256:hash('a')},{target:'other'},
      {resultGap:{...gap,reason:'private_example'}},{resultGap:{...gap,missingResults:[2,1]}},
      {resultGap:{...gap,missingResults:[2,2]}},{resultGap:{...gap,missingResults:[3]}}]){
      assert.throws(()=>verifyPaperRequirements(draft,[{...test,...patch}]))
    }
    needs[0].success+=' changed'
    await assert.rejects(inspect(test),/different requirements/)
    needs[0].success='nonempty if any records'
    row.resultGap.text='private_example'
    assert.equal(validate(doc),false)
  }
  const precheckGap={kind:'missingExecution',sourceRef:'paper:1',start:4,end:23,quoteSha256:hash('quote'),gapDraftId:'a-'+'d'.repeat(20)}
  const doc=await inspect({...bare,precheckGap})
  assert.ok(validate(doc),JSON.stringify(validate.errors))
  doc.entries[0].precheckGap.operation='private_example'
  assert.equal(validate(doc),false)
})

test('a focused lookup binds its hit to the corresponding independent coverage assignment only',async()=>{
  const criteria=requiredResults([{id:'summary',output:'row count',success:'also supply a sum'}])
  const index=['Count the included rows.','Sum the included values.'].map(quote=>({sourceRef:'paper:1',quote}))
  const fields=Object.fromEntries(['count','total'].map(k=>[k,{type:'number',nullable:false,description:k}]))
  const inputs=['one sample of size two','two samples of size three']
  for(const linked of [false,true]) {
    const expected=[{count:1,total:2},{count:2,total:6}]
    let calculations=0
    const scope={criteria,ask:()=>async(prompt,parse)=>parse({coverage:[
      {id:1,fields:['count'],missing:[],units:[null,null]},{id:2,fields:[linked?'total':'count'],missing:[],units:[null,null]}]})}
    const job=derivePaperCases('source',inputs,true,stage=>async(prompt,parse)=>{
      if(typeof prompt==='function')prompt=prompt()
      if(stage==='5-03-recompute') {
        assert.doesNotMatch(prompt,/<located_requirements>/)
        return parse({expected:calculations++?[...expected].reverse():expected})
      }
      for(const input of inputs)assert(!prompt.includes(input))
      if(prompt.includes('<rule_windows>'))return parse(ruleWindowAnswers(prompt,()=>[1]))
      if(prompt.includes('<proposed_fields>'))return parse({review:{count:'ok',total:'ok'}})
      if(!prompt.includes('<located_ids>'))return parse({unavailable:'sum rule',unresolvedIds:[2]})
      assert.match(prompt,/<located_requirements>\s*\[\{"id":2,/)
      return parse({fields,ruleIds:{count:[0],total:[1]}})
    },undefined,index,undefined,scope)
    if(linked) {
      const result=await job
      assert.deepEqual(result.cases.expected,expected)
      assert.deepEqual(Object.values(result.ruleEvidence).map(r=>r[0].id),[0,1])
      assert.equal(calculations,2)
    } else {
      await assert.rejects(job,/定位到的直接规则未对应到要求 2/)
      assert.equal(calculations,0)
    }
  }
})

test('shared source pointers cannot reset a focused lookup or sever its field assignment',async()=>{
  const criteria=requiredResults([{id:'group',output:'count',success:'supply a total'}])
  const index=['Count included records.','Sum included units.','The table contains units.'].map(quote=>({sourceRef:'paper:1',quote}))
  const lookups={}
  const inputs=['PRIVATE_A','PRIVATE_B']
  const calls=[]
  const scope={criteria,lookups,ask:()=>async(_,parse)=>parse({coverage:[
    {id:1,fields:['count'],missing:[],units:[null,null]},{id:2,fields:['total'],missing:[],units:[null,null]}]})}
  const design=(sharedIds)=>derivePaperCases('source',inputs,true,stage=>async(prompt,parse)=>{
    if(typeof prompt==='function')prompt=prompt()
    assert.equal(stage,'5-03-cases')
    assert.doesNotMatch(prompt,/PRIVATE_/)
    if(prompt.includes('<rule_windows>')){
      calls.push('lookup')
      return parse(ruleWindowAnswers(prompt,()=>[1]))
    }
    if(prompt.includes('<proposed_fields>'))return parse({review:{count:'ok',total:'ok'}})
    if(!sharedIds.length)return parse({unavailable:'Cannot link the source.',unresolvedIds:[2]})
    assert.match(prompt,/<focus_rule_ids>\s*\[2,1\]/)
    return parse({fields:Object.fromEntries(['count','total'].map(k=>[k,{type:'number',nullable:false,description:k}])),
      ruleIds:{count:[0],total:[2]}})
  },undefined,index,undefined,{...scope,sharedIds})
  await assert.rejects(design([]),/Cannot link the source/)
  await assert.rejects(design([2]),/定位到的直接规则未对应到要求 2/)
  assert.deepEqual(calls,['lookup'])
})

test('a coverage gap may use one blinded requirement lookup, never the old answer or an ungrounded field',async()=>{
  const inputs=['private alpha','private beta']
  const criteria=requiredResults([{id:'summary',output:'count',success:'return the sum'}])
  const index=Array.from({length:65},(_,i)=>({sourceRef:'paper:1',quote:i===61?'Sum all accepted rows.':'Count rows.'}))
  const offer=(key,id)=>({fields:{[key]:{type:'number',nullable:false,description:key+' of accepted rows'}},ruleIds:{[key]:[id]}})
  for(const mode of ['found','empty','used']){
    let searches=0,requests=0,designs=0,additions=0,reviews=0,computations=0
    const scope={criteria,ask:()=>async(prompt,parse)=>{
      const done=++reviews===2
      return parse({coverage:[{id:1,fields:['count'],missing:[],units:[null,null]},
        {id:2,fields:done?['sum']:[],missing:done?[]:['sum'],units:[null,null]}]})
    }}
    const expected=[{count:2,sum:5678},{count:1,sum:1234}]
    const job=derivePaperCases('source',inputs,true,stage=>async(prompt,parse)=>{
      if(typeof prompt==='function')prompt=prompt()
      if(stage==='5-03-recompute')return parse({expected:computations++?[...expected].reverse():expected})
      assert.doesNotMatch(prompt,/private alpha|private beta|REASON_ONLY|5678|1234/)
      if(prompt.includes('<rule_windows>')){
        requests++
        searches+=ruleWindows(prompt).length
        const read=tag=>JSON.parse(prompt.split('<'+tag+'>')[1].split('</'+tag+'>')[0])
        assert.deepEqual(read('lookup_requirements'),[criteria[mode==='used'?0:1]])
        assert.doesNotMatch(prompt,/<missing_results>|<proposed_fields>|<public_fields>|<check_scope>/)
        return parse(ruleWindowAnswers(prompt,ids=>mode==='empty'?[]:ids.filter(id=>id===(mode==='used'?0:61))))
      }
      if(prompt.includes('<missing_results>')){
        if(!additions++)return parse({unavailable:'REASON_ONLY'})
        assert.match(prompt,/<located_ids>\s*\[61\]/)
        assert.throws(()=>parse(offer('sum',0)),/直接规则/)
        return parse(offer('sum',61))
      }
      if(prompt.includes('<proposed_fields>'))return parse({review:{[additions?'sum':'count']:'ok'}})
      if(mode==='used' && !designs++)return parse({unavailable:'REASON_ONLY',unresolvedIds:[1]})
      return parse(offer('count',0))
    },undefined,index,undefined,scope)
    if(mode==='found'){
      const result=await job
      assert.deepEqual(result.cases.expected,expected)
      assert.equal(result.ruleEvidence.count[0].id,0)
      assert.equal(result.ruleEvidence.sum[0].id,61)
      assert.equal(computations,2)
    }else{
      await assert.rejects(job,/公开字段未覆盖全部必需结果。请核对要求编号 2 \(summary.success\)/)
      assert.equal(computations,0)
    }
    assert.equal(additions,mode==='found'?2:1)
    assert.equal(searches,2)
    assert.equal(requests,1)
  }
})

test('large public outcomes are checked as a whole after bounded additions before freezing',async()=>{
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {verifyResultCoverage}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {maxCaseFields}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const names=Array.from({length:maxCaseFields},(_,i)=>'item_'+i)
  const criteria=requiredResults([{id:'items',output:'all items',success:'all rows'}])
  const index=[{sourceRef:'paper:1',quote:'Return every individual count.'}]
  const inputs=['private alpha','private beta']
  const entries=(keys,value)=>Object.fromEntries(keys.map((key,i)=>[key,value(i)]))
  const expected=inputs.map((_,row)=>entries(names,i=>9200+i+row))
  const offer=keys=>({fields:entries(keys,i=>({type:'number',nullable:false,description:'individual '+keys[i]})),
    ruleIds:entries(keys,()=>[0])})
  for(const mode of ['pass','gap','redefine']){
    let count=0,reviews=0,computations=0
    const scope={criteria,ask:log=>async(prompt,parse)=>{
      assert.doesNotMatch(prompt,/9200|9201/)
      const covered=mode!=='gap' && count===names.length
      const data={coverage:criteria.map(({id})=>({id,fields:names.slice(0,count),missing:covered?[]:['all'],units:[null,null]}))}
      log.push({sessionId:'public-'+(++reviews),model:'m',profile:'p',stage:'5-03-cases',attempts:1,
        promptSha256:hash(prompt),responseSha256:hash(JSON.stringify(data)),jsonSha256:snapshotDigest(data)})
      return parse(data)
    }}
    const job=derivePaperCases('requirements',inputs,true,stage=>async(prompt,parse)=>{
      if(stage==='5-03-recompute') {
        assert.equal(reviews,3)
        assert.equal(count,names.length)
        const {order,rowId}=JSON.parse(prompt.split('<verification>')[1].split('</verification>')[0])
        assert.deepEqual(JSON.parse(prompt.split('<inputs>')[1].split('</inputs>')[0]),[inputs[rowId-1]])
        assert.doesNotMatch(prompt,/9200|9201/)
        computations++
        return parse({order,rowId,expected:expected[rowId-1]})
      }
      assert.doesNotMatch(prompt,/private alpha|private beta|9200|9201/)
      if(prompt.includes('<proposed_fields>')&&!prompt.includes('<missing_results>'))
        return parse({review:entries(names.slice(Math.floor((count-1)/8)*8,count),()=> 'ok')})
      const budget=JSON.parse(prompt.split('<field_budget>')[1].split('</field_budget>')[0])
      assert.deepEqual(budget,{batch:8,remainingBatches:3-count/8,remainingFields:24-count,maxFields:24})
      if(count===16 && mode==='redefine')return parse(offer(names.slice(8,9)))
      if(count===0)assert.throws(()=>parse(offer(names.slice(0,9))),/8 个/)
      const keys=names.slice(count,count+8)
      count+=keys.length
      return parse(offer(keys))
    },undefined,index,undefined,scope)
    if(mode!=='pass'){
      await assert.rejects(job,mode==='gap'?/未覆盖全部/:/替换/)
      assert.equal(computations,0)
      continue
    }
    const result=await job
    assert.equal(computations,4)
    assert.equal(result.computations,1)
    assert.deepEqual(result.cases.expected,expected)
    assert.deepEqual(Object.keys(result.ruleEvidence),names)
    verifyResultCoverage(result,new Set(),result.cases,criteria)
    const invalid=entries([...names,'extra'],()=> 'a')
    assert.throws(()=>readCoverage({coverage:result.coverage.assignments},criteria,invalid),/invalid public fields/)
  }
})

test('simultaneous feedback imports preserve archived rounds and choose the same bounded summary',async()=>{
  const {mergeFeedbackObservations}=await import('../commands/create/paper2plugin/feedback-journal.ts')
  const rows=['d','a','c','b'].map((id,i)=>({id,observedAt:12,feedback:{round:i?2:1}}))
  const expected=[rows[0],rows[1],rows[3],rows[2]]
  assert.deepEqual(mergeFeedbackObservations(4,rows),expected)
  const reversed=rows.toReversed()
  assert.deepEqual(mergeFeedbackObservations(3,reversed),expected.slice(-3))
  assert.deepEqual(mergeFeedbackObservations(3,mergeFeedbackObservations(3,rows.slice(0,3)),rows.slice(3)),expected.slice(-3))
  const latest={...rows[0],observedAt:13}
  assert.deepEqual(mergeFeedbackObservations(2,[latest],rows),[rows[2],latest])
})

test('a stale journal cannot evict a newer duplicate when restoring a bounded history',async()=>{
  const {mergeFeedbackObservations}=await import('../commands/create/paper2plugin/feedback-journal.ts')
  const recent={id:'same',observedAt:7,feedback:'newer'}
  const old={...recent,observedAt:2,feedback:'older'},other={id:'other',observedAt:4,feedback:'different'}
  assert.deepEqual(mergeFeedbackObservations(1,[recent],[other,old]),[recent])
  assert.deepEqual(mergeFeedbackObservations(2,[other,old],[recent]),[other,recent])
})

test('coverage feedback can only point into the same public requirements and preserves independent review',async()=>{
  const {coverageLocations,publicPreparationFeedback,readPreparationFeedback,maxFeedbackPaths}=
    await import('../commands/create/paper2plugin/case-feedback.ts')
  const {sourceRuleFallback,preferSourceReview}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const criteria=[{id:1,text:'a b c d e f g repeated repeated 📊'},{id:2,text:'total per item'}]
  const locations=coverageLocations(criteria,[{id:1,missing:['a b','c d','repeated','other','\ud83d']},
    {id:2,missing:['per item']}])
  assert.deepEqual(locations,{missingRanges:[[1,0,3],[2,6,14],[1,4,7]]})
  const scope={criteriaCount:2}
  const feedback={kind:'coverage',fieldIssues:['scope'],requirementIds:[1,2],...locations}
  assert.deepEqual(readPreparationFeedback(feedback,scope),feedback)
  assert.equal(preferSourceReview(feedback,true),false)
  assert.equal(preferSourceReview(feedback,false),true)
  assert.equal(preferSourceReview({...feedback,missingRanges:undefined},true),true)
  assert.equal(preferSourceReview({...feedback,fieldIssues:['format']},true),true)
  assert.equal(sourceRuleFallback(feedback),true)
  for(const missingRanges of [[],[[1,0]],[[1,0,401]],[[1,-1,2]],[[1,2,2]],[[1,1.5,2]],[[3,0,1]],
    [[1,0,'untrusted']],[[1,0,2],[1,0,2]],Array.from({length:maxFeedbackPaths+1},(_,i)=>[1,i,i+1])]){
    assert.throws(()=>readPreparationFeedback({...feedback,missingRanges},scope))
  }
  for(const change of [{requirementIds:[1]},{kind:'calculation'},{missingResults:[{id:1,text:'arbitrary text'}]}])
    assert.throws(()=>readPreparationFeedback({...feedback,...change},scope))
  for(const range of [[1,0,99],[1,14,22],[1,30,31]])
    assert.throws(()=>publicPreparationFeedback([{...feedback,missingRanges:[range]}],criteria))
  const projected=publicPreparationFeedback([feedback,feedback],criteria)
  assert.equal(projected[0].missingResults,undefined)
  assert.deepEqual(projected[1].missingResults,[{id:1,text:'a b'},{id:2,text:'per item'},{id:1,text:'c d'}])
  assert(!JSON.stringify(projected).includes('missingRanges'))
  const many=Array.from({length:16},(_,i)=>({id:i+1,text:'a b c'}))
  const ranges=coverageLocations(many,many.map(({id})=>({id,missing:['a','c']}))).missingRanges
  assert.deepEqual(ranges,many.slice(0,maxFeedbackPaths).map(({id})=>[id,0,1]))
})

test('case preparation history is scoped to the reviewed inputs and only reaches the field author',async()=>{
  const {loadCasePreparationFeedback,saveCasePreparationFeedback,mergeCasePreparationFeedback}=await import('../commands/create/paper2plugin/case-feedback.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const root=await mkdtemp(join(tmpdir(),'paper-case-feedback-'))
  const criteria=requiredResults([{id:'count',output:'count accepted items',success:'return an exact count'}])
  const scope={draftId:'a-'+'1'.repeat(20),acceptanceSha256:'2'.repeat(64),targetId:'count',
    contextSha256:'3'.repeat(64),criteriaSha256:snapshotDigest(criteria),criteriaCount:criteria.length}
  try {
    const evidence={kind:'evidence',requirementIds:[2]},calculation={kind:'calculation',issues:['disagreement'],
      affectedFields:['rows'],affectedPaths:['rows[].count']}
    assert.deepEqual(await loadCasePreparationFeedback(scope,root),[])
    await Promise.all([saveCasePreparationFeedback(scope,evidence,root),saveCasePreparationFeedback(scope,calculation,root)])
    await saveCasePreparationFeedback(scope,evidence,root)
    const previousFeedback=await loadCasePreparationFeedback(scope,root)
    await saveCasePreparationFeedback(scope,{kind:'interrupted'},root)
    assert.deepEqual(await loadCasePreparationFeedback(scope,root),previousFeedback)
    assert.equal(previousFeedback.length,2)
    assert(previousFeedback.some(row=>row.kind==='evidence' && row.requirementIds[0]===2))
    assert.deepEqual(await loadCasePreparationFeedback({...scope,contextSha256:'4'.repeat(64)},root),[])
    assert.deepEqual(await loadCasePreparationFeedback({...scope,acceptanceSha256:'4'.repeat(64)},root),[])
    const reopened=join(root,'reopened')
    assert.equal(await mergeCasePreparationFeedback(scope,root,reopened),2)
    assert.equal(await mergeCasePreparationFeedback(scope,root,reopened),2)
    assert.deepEqual(await loadCasePreparationFeedback(scope,reopened),previousFeedback)
    assert.equal(await mergeCasePreparationFeedback({...scope,contextSha256:'4'.repeat(64)},root,reopened),0)
    assert.deepEqual(await readFile(join(root,'repairs/case-feedback',snapshotDigest(scope)+'.json')),
      await readFile(join(reopened,'repairs/case-feedback',snapshotDigest(scope)+'.json')))

    await assert.rejects(saveCasePreparationFeedback(scope,{...evidence,requirementIds:[3]},root),/invalid case preparation/)
    await assert.rejects(saveCasePreparationFeedback(scope,{...evidence,expected:'not a diagnostic'},root))
    await assert.rejects(saveCasePreparationFeedback(scope,{...calculation,affectedFields:['rows','rows']},root),/invalid case preparation/)
    for(const affectedPaths of [[],['rows'],['rows[3].count'],['rows[].count=4'],['other[].count'],['rows[].count\n'],
      ['rows[].count','rows[].count'],['rows'+'[]'.repeat(7)],Array.from({length:13},(_,i)=>'rows[].key_'+i),[false],null])
      await assert.rejects(saveCasePreparationFeedback(scope,{...calculation,affectedPaths},root),/invalid case preparation/)
    for(const extra of [{kind:'evidence'},{issues:['unavailable']},{affectedFields:undefined}])
      await assert.rejects(saveCasePreparationFeedback(scope,{...calculation,...extra},root),/invalid case preparation/)
    await assert.rejects(saveCasePreparationFeedback(scope,{...calculation,affectedFields:['answer: 17']},root),/invalid case preparation/)

    const location={kind:'coverage',requirementIds:[1],missingRanges:[[1,6,20]]}
    await saveCasePreparationFeedback(scope,location,root)
    assert.deepEqual((await loadCasePreparationFeedback(scope,root)).find(row=>row.kind==='coverage'),location)
    const inputs=['private first','private second'],expected=[{count:17},{count:23}]
    let designs=0,recomputations=0,coverage=0
    const result=await derivePaperCases('public rule',inputs,true,stage=>async(prompt,parse)=>{
      if(stage==='5-03-cases') {
        designs++
        const summary=JSON.parse(prompt.match(/<prior_preparation_feedback>\n([\s\S]+?)\n<\/prior_preparation_feedback>/)[1])
        assert.deepEqual(summary,[...previousFeedback,{kind:'coverage',requirementIds:[1],
          missingResults:[{id:1,text:'accepted items'}]}])
        assert.doesNotMatch(prompt,/private first|private second/)
        return parse({fields:{count:{type:'number',nullable:false,description:'Count accepted items'}}})
      }
      recomputations++
      assert.doesNotMatch(prompt,/<prior_preparation_feedback>/)
      return parse({expected:prompt.includes('"order":"reverse"')?[...expected].reverse():expected})
    },undefined,[],undefined,{criteria,previousFeedback:[...previousFeedback,location],ask:log=>async(prompt,parse)=>{
      coverage++
      assert.doesNotMatch(prompt,/<prior_preparation_feedback>/)
      const answer={coverage:criteria.map(({id})=>({id,fields:['count'],missing:[],units:[null,null]}))}
      log.push({sessionId:'coverage-'+coverage,model:'m',profile:'p',stage:'5-03-cases',attempts:1,
        promptSha256:hash(prompt),responseSha256:hash(JSON.stringify(answer)),jsonSha256:snapshotDigest(answer)})
      return parse(answer)
    }})
    assert.equal(designs,1)
    assert.equal(recomputations,2)
    assert.equal(coverage,1)
    assert.equal(result.status,'consistent')
    assert.deepEqual(result.cases.expected,expected)
  } finally {await rm(root,{recursive:true,force:true})}
})

test('an independent reverse check can add an overlooked outcome once before freezing',async()=>{
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {verifyResultCoverage}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const criteria=requiredResults([{id:'summary',output:'count and sum',success:'total all accepted rows'}])
  const inputs=['synthetic alpha','synthetic beta']
  const count={type:'number',nullable:false,description:'number of accepted rows'}
  const sum={type:'number',nullable:false,description:'sum of accepted amounts'}
  const index=[{sourceRef:'paper:1',quote:'Count and total all accepted rows.'}]
  const expected=[{count:1234,sum:5678},{count:1235,sum:5679}]
  const checkLink=prompt=>{
    assert.equal(prompt.match(/from="field_passages"/g)?.length??0,prompt.includes('"from":"field_passages"')?1:0)
    if(prompt.includes('"from":"field_passages"'))assert.match(prompt,/passageId 和 sourceRef .*field_passages\.passages/)
  }
  for(const mode of ['complete','incomplete','unavailable']) {
    let reviews=0,additions=0,calculations=0
    const scope={criteria,ask:log=>async(prompt,parse)=>{
      assert.match(prompt,/<check_scope>.*synthetic alpha.*synthetic beta/s)
      checkLink(prompt)
      assert.doesNotMatch(prompt,/1234|5679|<expected>|<current_artifact>|<missing_results>/)
      const full=++reviews===2 && mode==='complete'
      const data={coverage:[{id:1,fields:full?['count','sum']:['count'],missing:full?[]:['sum'],units:[null,null]},
        {id:2,fields:full?['sum']:[],missing:full?[]:['total'],units:[null,null]}]}
      log.push({sessionId:'coverage-'+reviews,model:'m',profile:'p',stage:'5-03-cases',attempts:1,
        promptSha256:hash(prompt),responseSha256:hash(JSON.stringify(data)),jsonSha256:snapshotDigest(data)})
      return parse(data)
    }}
    const job=derivePaperCases('requirements',inputs,true,stage=>async(prompt,parse)=>{
      assert.doesNotMatch(prompt,/1234|5679/)
      checkLink(prompt)
      if(stage==='5-03-recompute') {
        assert.equal(reviews,2)
        return parse({expected:calculations++?[...expected].reverse():expected})
      }
      assert.doesNotMatch(prompt,/synthetic alpha|synthetic beta/)
      if(prompt.includes('<missing_results>')) {
        ++additions
        assert.throws(()=>parse({fields:{count:sum},ruleIds:{count:[0]}}),/替换/)
        assert.throws(()=>parse({fields:{sum},ruleIds:{sum:[1]}}))
        return parse(mode==='unavailable'?{unavailable:'no source'}:{fields:{sum},ruleIds:{sum:[0]}})
      }
      if(prompt.includes('<proposed_fields>')) {
        if(!additions) {
          assert.doesNotMatch(prompt,/<reviewed_fields>/)
          return parse({review:{count:'ok'}})
        }
        const fields=key=>JSON.parse(prompt.split('<'+key+'>')[1].split('</'+key+'>')[0])
        assert.deepEqual(fields('reviewed_fields'),{count})
        assert.deepEqual(fields('proposed_fields'),{sum})
        assert.deepEqual(fields('field_passages').byField,{count:[0],sum:[0]})
        assert.deepEqual(fields('field_passages').passages,[{passageId:0,...index[0]}])
        assert.deepEqual(fields('rule_index'),[{passageId:0,sourceRef:index[0].sourceRef,from:'field_passages'}])
        assert.equal(prompt.split(index[0].quote).length,2)
        assert.throws(()=>parse({review:{count:'condition',sum:'ok'}}))
        return parse({review:{sum:'ok'}})
      }
      return parse({fields:{count},ruleIds:{count:[0]}})
    },undefined,index,undefined,scope)
    if(mode!=='complete') {
      await assert.rejects(job,mode==='incomplete'?/未覆盖全部必需结果/:/no source/)
      assert.equal(additions,1)
      assert.equal(calculations,0)
      continue
    }
    const {coverage,cases,ruleEvidence,status}=await job
    assert.equal(status,'consistent')
    assert.deepEqual(Object.keys(ruleEvidence),['count','sum'])
    assert.deepEqual(cases.expected,expected)
    assert.equal(reviews,2)
    assert.equal(calculations,2)
    const proof={coverage,status}
    verifyResultCoverage(proof,new Set(),cases,criteria)
    assert.throws(()=>verifyResultCoverage(proof,new Set(['coverage-1']),cases,criteria),/duplicate/)
    assert.throws(()=>verifyResultCoverage(proof,new Set(),cases,[...criteria].reverse()),/requirements/)
    assert.throws(()=>verifyResultCoverage(proof,new Set(),{input:cases.input.replace('alpha','gamma')},criteria),/probes/)
    assert.throws(()=>verifyResultCoverage(proof,new Set(),{input:cases.input.replace('amounts','fees')},criteria),/probes/)
    const changed=structuredClone(proof)
    changed.coverage.assignments[0].missing=['sum']
    assert.throws(()=>verifyResultCoverage(changed,new Set(),cases,criteria),/changed/)
    changed.coverage.sessions.at(-1).jsonSha256=snapshotDigest({coverage:changed.coverage.assignments})
    assert.throws(()=>verifyResultCoverage(changed,new Set(),cases,criteria),/missing result/)
  }
})

test('a small supplement needs independently demonstrated progress before a final addition',async()=>{
  const criteria=requiredResults([{id:'summary',output:'count and sum',success:'total and maximum'}])
  const inputs=['synthetic alpha','synthetic beta']
  const index=[{sourceRef:'paper:1',quote:'Count rows, sum amounts and give the largest amount.'}]
  const expected=[{count:2,sum:11,maximum:6},{count:3,sum:14,maximum:7}]
  const names=['count','sum','maximum']
  for(const mode of ['progress','unchanged','regression','not-used']){
    let fields=0,checks=0,calculations=0
    const scope={criteria,ask:()=>async(prompt,parse)=>{
      checks++
      const covered=fields>1 && mode!=='unchanged'
      const complete=fields===3
      const first=mode==='regression'?fields===1:covered
      return parse({coverage:[
        {id:1,fields:first && fields>1 && mode!=='not-used'?['count','sum']:['count'],missing:first?[]:['sum'],units:[null,null]},
        {id:2,fields:complete?['sum','maximum']:covered && mode!=='not-used'?['sum']:[],
          missing:complete?[]:covered?['maximum']:['total','maximum'],units:[null,null]}
      ]})
    }}
    const job=derivePaperCases('requirements',inputs,true,stage=>async(prompt,parse)=>{
      if(stage==='5-03-recompute')return parse({expected:calculations++?[...expected].reverse():expected})
      assert.doesNotMatch(prompt,/synthetic alpha|synthetic beta/)
      if(prompt.includes('<proposed_fields>')&&!prompt.includes('<missing_results>'))
        return parse({review:{[names[fields-1]]:'ok'}})
      if(fields===2)assert.match(prompt,/<missing_results>.*maximum/s)
      const key=names[fields++]
      return parse({fields:{[key]:{type:'number',nullable:false,description:'row '+key}},ruleIds:{[key]:[0]}})
    },undefined,index,undefined,scope)
    if(mode==='progress'){
      assert.deepEqual((await job).cases.expected,expected)
      assert.equal(calculations,2)
      assert.equal(checks,3)
    }else{
      await assert.rejects(job,/未覆盖的原文片段为 .*maximum/)
      assert.equal(fields,2)
      assert.equal(calculations,0)
    }
  }
})

test('a long source defines the field evidence before either example is revealed',async()=>{
  const text='Count accepted items, ignoring rejected items.\n'.repeat(120)
  const index=caseRuleIndex(new Map([['paper:1',text],['repo:2','private'.repeat(2000)]]),
    [{sourceRef:'paper:1',quote:'Count accepted items'},{sourceRef:'repo:2',quote:'private'}])
  assert(index.length && index.every(x=>x.sourceRef==='paper:1' && text.includes(x.quote)))
  for(const raw of [{},{count:[]},{count:[0,0]},{count:[index.length]},{count:[0],unrelated:[1]}])
    assert.throws(()=>readRuleSupport(raw,['count'],index))
  const fields={count:{type:'number',nullable:false,description:'accepted item count'}}
  const input=['hidden A','hidden B']
  const replies=[{fields,ruleIds:{count:[0]}},{expected:[{count:1357},{count:4321}]},{expected:[{count:4321},{count:1357}]}]
  const result=await derivePaperCases('rule',input,true,stage=>async(prompt,parse)=>{
    assert.doesNotMatch(prompt,/1357|4321|private/)
    if(stage==='5-03-cases'){
      assert.match(prompt,/<rule_index>/)
      assert.doesNotMatch(prompt,/hidden [AB]/)
      if(prompt.includes('<proposed_fields>')) return parse({review:{count:'ok'}},true)
    }else {
      assert.match(prompt,/<field_passages>/)
      assert.equal(prompt.match(/<\/rule_index>/g)?.length,1)
      assert.ok(prompt.includes(index.at(-1).quote))
      assert.match(prompt,/hidden A/)
    }
    return parse(replies.shift(),true)
  },undefined,index)
  assert.equal(replies.length,0)
  assert.equal(result.status,'consistent')
  assert.deepEqual(result.ruleEvidence.count,[{id:0,sourceRef:'paper:1',sha256:hash(index[0].quote)}])
})

test('long paper recovery searches independent windows then re-reads the full index before calculation',async()=>{
  const index=Array.from({length:240},(_,n)=>({sourceRef:'paper:1',quote:'Original rule '+n}))
  const inputs=['unseen input A','unseen input B']
  const answers=[{count:34567},{count:98765}]
  const fields={count:{type:'number',nullable:false,description:'total verified items'}}
  const windows=[],seen=new Set()
  let designs=0,calculations=0
  const output=await derivePaperCases('source only',inputs,true,stage=>async(prompt,parse)=>{
    if(typeof prompt==='function')prompt=prompt()
    assert.doesNotMatch(prompt,/FIRST_REASON|34567|98765/)
    if(prompt.includes('<proposed_fields>')) return parse({review:{count:'ok'}},true)
    if(stage==='5-03-recompute') {
      assert.match(prompt,/unseen input A/)
      assert.match(prompt,/Original rule 239/)
      assert.match(prompt,/Original rule 0\b/)
      return parse({expected:calculations++?[...answers].reverse():answers},true)
    }
    assert.doesNotMatch(prompt,/unseen input/)
    if(prompt.includes('<rule_windows>')){
      assert.doesNotMatch(prompt,/<rule_index>/)
      const requests=ruleWindows(prompt)
      assert(requests.length<=4)
      for(const {passages} of requests){
        const ids=passages.map(r=>r.passageId)
        windows.push(ids)
        for(const id of ids)seen.add(id)
      }
      assert.throws(()=>parse(ruleWindowAnswers(prompt,ids=>[ids.at(-1)+1]),true),/本窗口/)
      assert.throws(()=>parse(ruleWindowAnswers(prompt,ids=>[ids[0],ids[0]]),true),/重复/)
      assert.throws(()=>parse({...ruleWindowAnswers(prompt,()=>[]),expected:answers},true))
      await Promise.resolve()
      return parse(ruleWindowAnswers(prompt,ids=>ids.filter(n=>[60,201].includes(n))),true)
    }
    if(!designs++)return parse({unavailable:'FIRST_REASON'},true)
    assert.match(prompt,/<located_ids>\s*\[60,201\]/)
    assert.match(prompt,/Original rule 239/)
    assert.match(prompt,/Original rule 0\b/)
    assert.throws(()=>parse({fields,ruleIds:{count:[17]}},true),/直接规则/)
    return parse({fields,ruleIds:{count:[201,17]}},true)
  },undefined,index)
  assert.equal(output.status,'consistent')
  assert.equal(seen.size,index.length)
  assert.deepEqual(output.ruleEvidence.count.map(r=>r.id),[201,17])
  assert.deepEqual([designs,calculations],[2,2])
})

test('a rule outside the initial paper window remains discoverable and can be cited only after being shown',async()=>{
  const text=Array.from({length:3500},(_,i)=>'Rule '+i+' defines an observable synthetic workflow constraint.\n').join('')
  const sources=new Map([['paper:1',text]])
  const proof=[{sourceRef:'paper:1',quote:'observable synthetic workflow constraint'}]
  const index=caseRuleIndex(sources,proof)
  const chosen=index.findIndex(row=>row.outsidePreferredWindow)
  assert.ok(chosen>0)
  const unseen=index.findIndex((row,i)=>i>chosen&&row.outsidePreferredWindow)
  assert.ok(unseen>chosen)
  const supplemental=[{sourceRef:'paper:1',quote:'Reviewed additional original span.'}]
  const full=caseRuleIndex(sources,proof,supplemental)
  assert.deepEqual(full.slice(0,chosen),index.slice(0,chosen))
  assert.deepEqual(full[chosen],supplemental[0])
  assert.equal(full[chosen+1].quote,index[chosen].quote)
  const audit=caseRuleIndex(sources,proof,supplemental,undefined,false,true)
  assert.deepEqual(audit.slice(0,index.length),index)
  assert.deepEqual(audit.at(-1),supplemental[0])
  const fields={count:{type:'number',nullable:false,description:'number of completed abstract actions'}}
  const seen=new Set()
  let designs=0,computations=0
  const result=await derivePaperCases('source only',['first synthetic input','second synthetic input'],true,stage=>async(prompt,parse)=>{
    if(typeof prompt==='function')prompt=prompt()
    if(prompt.includes('<rule_windows>')){
      for(const {passages} of ruleWindows(prompt))for(const row of passages)seen.add(row.passageId)
      return parse(ruleWindowAnswers(prompt,ids=>ids.includes(chosen)?[chosen]:[]),true)
    }
    if(stage==='5-03-recompute'){
      const cited=JSON.parse(prompt.split('<field_passages>')[1].split('</field_passages>')[0])
      assert.ok(cited.passages.some(row=>row.passageId===chosen&&row.quote===index[chosen].quote))
      const rules=JSON.parse(prompt.split('<rule_index>')[1].split('</rule_index>')[0])
      assert.deepEqual(rules.filter(row=>row.from),[{passageId:chosen,sourceRef:index[chosen].sourceRef,from:'field_passages'}])
      assert.ok(!rules.some(row=>row.passageId===unseen))
      for(const row of rules){
        const original=row.from?cited.passages.find(p=>p.passageId===row.passageId&&p.sourceRef===row.sourceRef):row
        assert.equal(original.quote,index[row.passageId].quote)
      }
      return parse({expected:computations++?[{count:2},{count:1}]:[{count:1},{count:2}]},true)
    }
    if(prompt.includes('<proposed_fields>'))return parse({review:{count:'ok'}},true)
    const visible=JSON.parse(prompt.split('<rule_index>')[1].split('</rule_index>')[0])
    if(!designs++){
      assert.ok(!visible.some(row=>row.passageId===chosen))
      return parse({unavailable:'rule outside the initial window'},true)
    }
    assert.ok(visible.some(row=>row.passageId===chosen))
    assert.ok(!visible.some(row=>row.passageId===unseen))
    assert.throws(()=>parse({fields,ruleIds:{count:[chosen,unseen]}},true),/rule_index/)
    return parse({fields,ruleIds:{count:[chosen]}},true)
  },undefined,index)
  assert.equal(seen.size,index.length)
  assert.equal(result.status,'consistent')
  assert.equal(result.ruleEvidence.count[0].id,chosen)
})

test('only the source locator may see the observation name, even on a short index',async()=>{
  const index=[{sourceRef:'paper:1',quote:'Count only accepted proposals.'}]
  const inputs=['blind question A','blind question B']
  const fields={count:{type:'number',nullable:false,description:'count of accepted proposals'}}
  const answers=[{count:2},{count:0}]
  let designs=0,searches=0,computations=0
  const result=await derivePaperCases('scope',inputs,true,stage=>async(prompt,parse)=>{
    if(typeof prompt==='function')prompt=prompt()
    assert.doesNotMatch(prompt,/FIRST_REASON/)
    if(prompt.includes('<rule_windows>')){
      searches++
      assert.equal(designs,0)
      assert.match(prompt,/original_observation/)
      assert.doesNotMatch(prompt,/blind question/)
      return parse(ruleWindowAnswers(prompt,()=>[0]),true)
    }
    assert.doesNotMatch(prompt,/original_observation|<search_field>/)
    if(prompt.includes('<proposed_fields>')) return parse({review:{count:'ok'}},true)
    if(stage==='5-03-recompute'){
      assert.doesNotMatch(prompt,/<focus_rule_ids>|<located_ids>/)
      return parse({expected:computations++?[...answers].reverse():answers},true)
    }
    assert.doesNotMatch(prompt,/blind question/)
    assert.match(prompt,designs?/<located_ids>\s*\[0\]/:/<focus_rule_ids>\s*\[0\]/)
    return parse(designs++?{fields,ruleIds:{count:[0]}}:{unavailable:'FIRST_REASON'},true)
  },undefined,index,'original_observation')
  assert.equal(result.status,'consistent')
  assert.deepEqual([designs,searches,computations],[2,1,2])
  assert.deepEqual(Object.keys(result.ruleEvidence),['count'])
  for (const hint of [undefined,'not_a_field\n','x'.repeat(49),{field:'leak'}]){
    let calls=0
    await assert.rejects(derivePaperCases('scope',inputs,true,()=>async(prompt,parse)=>{
      calls++
      return parse({unavailable:'missing definition'},true)
    },undefined,index,hint),/missing definition/)
    assert.equal(calls,1)
  }
})

test('an empty or irrelevant observation lookup cannot replace a full source review',async()=>{
  const index=[{sourceRef:'doc',quote:'Prior work'},{sourceRef:'doc',quote:'Sum the entries'}]
  const fields={sum:{type:'number',nullable:false,description:'sum of the entries'}}
  for(const ids of [[],[0]]){
    let searches=0,designs=0,computations=0
    const result=await derivePaperCases('scope',['one','two'],true,stage=>async(prompt,parse)=>{
      if(typeof prompt==='function')prompt=prompt()
      if(prompt.includes('<proposed_fields>')) return parse({review:{sum:'ok'}},true)
      if(prompt.includes('<rule_windows>')){
        searches++
        assert.match(prompt,/original_observation/)
        return parse(ruleWindowAnswers(prompt,()=>ids),true)
      }
      assert.doesNotMatch(prompt,/original_observation/)
      assert.match(prompt,/Sum the entries/)
      if(stage==='5-03-recompute'){
        return parse({expected:computations++?[{sum:4},{sum:3}]:[{sum:3},{sum:4}]},true)
      }
      designs++
      const focus=prompt.match(/<focus_rule_ids>\s*(\[.*?\])\s*<\/focus_rule_ids>/)
      if(ids.length)assert.deepEqual(JSON.parse(focus[1]),ids)
      else assert.doesNotMatch(prompt,/<\/focus_rule_ids>/)
      return parse({fields,ruleIds:{sum:[1]}},true)
    },undefined,index,'original_observation')
    assert.deepEqual([searches,designs,computations],[1,1,2])
    assert.equal(result.ruleEvidence.sum[0].id,1)
  }
})

test('an unsuccessful source search never fabricates a calculation or reopens an existing contract',async()=>{
  const index=Array.from({length:66},()=>({sourceRef:'paper:1',quote:'No numerical criteria.'}))
  for(const repair of [false,true]){
    let calls=0
    await assert.rejects(derivePaperCases('source',['probe one','probe two'],repair,stage=>async(prompt,parse)=>{
      if(typeof prompt==='function')prompt=prompt()
      calls++
      assert.equal(stage,'5-03-cases')
      if(prompt.includes('<rule_windows>'))return parse(ruleWindowAnswers(prompt,()=>[]),true)
      return parse({unavailable:'missing metric'},true)
    },undefined,index),/missing metric/)
    assert.equal(calls,repair?2:1)
  }
  let calculations=0
  const frozen={fields:{n:'number'}}
  await derivePaperCases('source',['probe one','probe two'],true,stage=>async(prompt,parse)=>{
    assert.equal(stage,'5-03-recompute')
    assert.doesNotMatch(prompt,/<rule_windows>|<located_ids>/)
    return parse({expected:calculations++?[{n:0},{n:1}]:[{n:1},{n:0}]},true)
  },frozen,index)
  assert.equal(calculations,2)
})

test('blind probe calculations distinguish an invariant from a repeated core result without releasing values',async()=>{
  const fields={n:'number。count',fixed:'boolean。required',optional:'number | null。rate'}
  const row=(n,optional=1)=>({n,fixed:true,optional})
  const pair=(n,m,optional)=>({observations:[row(n,optional),row(m,optional)]})
  const review=(first,second)=>{
    const pending=[first,second]
    return confirmProbeIssue('rules',['left','right'],fields,async(prompt,parse)=>{
      assert.doesNotMatch(prompt,/654321|PRIVATE|<current_artifact>/)
      assert.match(prompt,pending.length===2?/\["left","right"\]/:/\["right","left"\]/)
      return parse(pending.shift())
    },'n',v=>assert.equal(typeof v.n,'number'))
  }
  const same=pair(654321,654321), distinct=pair(654321,2)
  assert.deepEqual(await review(same,same),{n:'no-contrast'})
  assert.deepEqual(await review(pair(2,3,null),pair(3,2,null)),{optional:'empty-field'})
  assert.equal(await review(distinct,pair(2,654321)),undefined)
  assert.equal(await review(same,pair(9,9)),undefined)
  assert.equal(await review(same,{status:'insufficient-rule'}),undefined)
  assert.equal(await review(same,{inputIssue:{n:'missing-input'}}),undefined)
  for (const bad of [{observations:[row(1)]},pair('2','2'),{status:'adequate'},{inputIssue:{n:'no-contrast'}},
    {observations:[row(1),{...row(2),extra:true}]},{...same,explanation:'PRIVATE'}]) {
    await assert.rejects(review(same,bad))
  }
})

test('a mixed input diagnosis may reopen only fields two fresh blind sessions independently identify',async()=>{
  const askWith=replies=>async(prompt,parse)=>{
    assert.doesNotMatch(prompt,/PRIVATE_REASON|69765|93862/)
    return parse(replies.shift(),true)
  }
  const inputs=['one','two'],fields={n:'count',r:'denominator'}
  const first={inputIssue:{n:'missing-input',r:'no-contrast'}}
  for(const other of [{status:'adequate'},{status:'insufficient-rule'},{inputIssue:{r:'missing-input'}}])
    assert.equal(await confirmProbeIssue('rules',inputs,fields,askWith([first,other])),undefined)
  assert.deepEqual(await confirmProbeIssue('rules',inputs,fields,askWith([first,{inputIssue:{n:'missing-input'}}])),{n:'missing-input'})
  assert.deepEqual(await confirmProbeIssue('rules',inputs,fields,askWith([first,first]),'n'),{n:'missing-input'})
  const seen=[]
  assert.deepEqual(await confirmProbeIssue('rules',inputs,fields,async(prompt,parse)=>{
    seen.push(prompt)
    return parse(first,true)
  },'r'),{n:'missing-input'})
  assert.ok(seen.every(p=>p.includes('<contrast_field>') && !/expected|inputIssue.*count/.test(p)))
  assert.match(seen[0],/\["one","two"\]/)
  assert.match(seen[1],/\["two","one"\]/)
  await assert.rejects(confirmProbeIssue('rules',inputs,fields,askWith([]),'unreviewed'),/unknown contrast/)
  await assert.rejects(confirmProbeIssue('rules',inputs,fields,askWith([first,{inputIssue:{unknown:'missing-input'}}])))
  const schema={fields:{n:{type:'number',description:'count',nullable:false}},ruleIds:{n:[0]}}
  const issue={inputIssue:{n:'missing-input'}}
  const series=[schema,{review:{n:'ok'}},{expected:[{n:69765},{n:93862}]},issue,{unavailable:'PRIVATE_REASON'},issue,issue]
  await assert.rejects(derivePaperCases('rules',inputs,true,()=>askWith(series),undefined,[{sourceRef:'paper:1',quote:'count required items'}]),
    error=>!!error.contract && JSON.stringify(error.inputIssues)==='[{"n":"missing-input"}]' && !/PRIVATE_REASON|69765|93862/.test(error.message))
  assert.equal(series.length,0)
})

test('independent field review corrects only disputed fields before either input is visible',async()=>{
  const index=[{sourceRef:'paper:1',quote:'Count eligible items.'},{sourceRef:'paper:1',quote:'Use null for a missing denominator.'}]
  const schema={fields:{count:{type:'number',nullable:false,description:'eligible count'},
    ratio:{type:'number',nullable:false,description:'null when denominator missing'}},ruleIds:{count:[0],ratio:[0]}}
  const edited={fields:{ratio:{...schema.fields.ratio,nullable:true}},ruleIds:{ratio:[1]}}
  const issue={review:{count:'ok',ratio:'format'}}
  const pass={review:{ratio:'ok'}}
  const expected=[{count:2,ratio:0.2},{count:0,ratio:null}]
  const inputs=['UNSEEN A','UNSEEN B']
  const run=async(final)=>{
    let audits=0,edits=0,calcs=0
    const result=await derivePaperCases('source',inputs,true,stage=>async(prompt,parse)=>{
      if(stage==='5-03-recompute'){
        assert.equal(audits,2)
        assert.match(prompt,/number \| null/)
        assert.doesNotMatch(prompt,/field_issues|proposed_fields/)
        return parse({expected:calcs++?[...expected].reverse():expected},true)
      }
      assert.doesNotMatch(prompt,/UNSEEN|<inputs>|<expected>/)
      if(prompt.includes('<field_issues>')){
        assert.equal(edits++,0)
        assert.match(prompt,/<field_issues>\s*\{"ratio":"format"\}/)
        assert.throws(()=>parse(schema,true))
        assert.throws(()=>parse({fields:{},ruleIds:{ratio:[1]}},true))
        assert.throws(()=>parse({...edited,ruleIds:{ratio:[7]}},true))
        assert.throws(()=>parse({fields:{ratio:schema.fields.ratio},ruleIds:{ratio:[0]}},true))
        return parse(edited,true)
      }
      if(prompt.includes('<proposed_fields>')){
        assert.match(prompt,/<field_passages>/)
        assert.throws(()=>parse({review:{count:'ok'}},true))
        assert.throws(()=>parse({review:{...issue.review,ratio:'free text'}},true))
        assert.throws(()=>parse({...pass,expected},true))
        if(audits)assert.deepEqual(JSON.parse(prompt.split('<reviewed_fields>')[1].split('</reviewed_fields>')[0]),{count:schema.fields.count})
        return parse(audits++?final:issue,true)
      }
      return parse(schema,true)
    },undefined,index)
    assert.deepEqual([audits,edits,calcs],[2,1,2])
    return result
  }
  const ok=await run(pass)
  assert.deepEqual(ok.cases.expected,expected)
  assert.deepEqual([ok.ruleEvidence.count[0].id,ok.ruleEvidence.ratio[0].id],[0,1])
  await assert.rejects(run({review:{ratio:'format'}}),/字段复核仍有分歧.*ratio.*format/)
  let reviews=0,edits=0,calculations=0
  const more=await derivePaperCases('source',inputs,true,stage=>async(prompt,parse)=>{
    if(stage==='5-03-recompute'){
      assert.equal(reviews,3)
      return parse({expected:calculations++?[...expected].reverse():expected},true)
    }
    if(prompt.includes('<field_issues>')){
      const issues=JSON.parse(prompt.split('<field_issues>')[1].split('</field_issues>')[0])
      if(edits++===0){
        assert.deepEqual(issues,{count:'condition',ratio:'format'})
        return parse({fields:{count:{...schema.fields.count,description:'count eligible items only'},ratio:edited.fields.ratio},
          ruleIds:{count:[0],ratio:[1]}},true)
      }
      assert.deepEqual(issues,{ratio:'condition'})
      return parse({fields:{ratio:{...edited.fields.ratio,description:'ratio; null when the denominator is missing'}},
        ruleIds:{ratio:[1]}},true)
    }
    if(prompt.includes('<proposed_fields>')){
      const fields=JSON.parse(prompt.split('<proposed_fields>')[1].split('</proposed_fields>')[0])
      if(reviews===1)assert.equal(fields.count.description,'count eligible items only')
      if(reviews===2){
        assert.deepEqual(Object.keys(fields),['ratio'])
        assert.equal(JSON.parse(prompt.split('<reviewed_fields>')[1].split('</reviewed_fields>')[0]).count.description,'count eligible items only')
      }
      return parse([ {review:{count:'condition',ratio:'format'}}, {review:{count:'ok',ratio:'condition'}}, pass][reviews++],true)
    }
    return parse(schema,true)
  },undefined,index)
  assert.deepEqual([reviews,edits,calculations],[3,2,2])
  assert.deepEqual(more.cases.expected,expected)
})

test('pre-freeze contrast preserves required invariants and adds only one independently reviewed result',async()=>{
  const index=[{sourceRef:'paper:1',quote:'All output must be sorted.'},
    {sourceRef:'paper:1',quote:'Return the maximum input value.'}]
  const sorted={type:'boolean',nullable:false,description:'result is sorted'}
  const maximum={type:'number',nullable:false,description:'maximum input value'}
  const initial={fields:{sorted},ruleIds:{sorted:[0]}}
  const extra={fields:{maximum},ruleIds:{maximum:[1]}}
  const expected=[{sorted:true,maximum:7},{sorted:true,maximum:9}]
  const run=async stop=>{
    let audits=0,edits=0,calculations=0
    const result=await derivePaperCases('source',['UNSEEN 7','UNSEEN 9'],true,stage=>async(prompt,parse)=>{
      if(stage==='5-03-recompute'){
        assert.equal(audits,2)
        assert.doesNotMatch(prompt,/proposed_fields|field_issues/)
        if(!calculations) assert.throws(()=>parse({expected:[expected[0],{sorted:false,maximum:7}]},false),/固定的字段/)
        return parse({expected:calculations++?[...expected].reverse():expected},true)
      }
      assert.doesNotMatch(prompt,/UNSEEN|<inputs>|<expected>/)
      if(!prompt.includes('<proposed_fields>'))return parse(initial,true)
      if(prompt.includes('## 补足能区分')){
        assert.equal(edits++,0)
        assert.throws(()=>parse(initial,true),/原字段/)
        assert.throws(()=>parse({...extra,fields:{maximum,other:maximum}},true))
        assert.throws(()=>parse({...extra,ruleIds:{maximum:[9]}},true))
        assert.throws(()=>parse({...extra,ruleIds:{sorted:[0],maximum:[1]}},true))
        if(stop==='missing')return parse({unavailable:'no result rule'},true)
        return parse(extra,true)
      }
      if(!audits++)return parse({review:{sorted:'invariant'}},true)
      assert.match(prompt,/maximum input/)
      assert.match(prompt,/result is sorted/)
      assert.throws(()=>parse({review:{sorted:'invariant',maximum:'ok'}},true),/unknown field/)
      return parse({review:{maximum:stop==='constant'?'invariant':'ok'}},true)
    },undefined,index)
    assert.deepEqual([audits,edits,calculations],[2,1,2])
    return result
  }
  const result=await run()
  assert.deepEqual(result.cases.expected,expected)
  assert.deepEqual([result.ruleEvidence.sorted[0].id,result.ruleEvidence.maximum[0].id],[0,1])
  await assert.rejects(run('missing'),/no result rule/)
  await assert.rejects(run('constant'),/固定约束/)
})

test('a corrected invariant permits one distinct result before freezing and no post-augmentation edits',async()=>{
  const index=[{sourceRef:'paper:1',quote:'Output must be sorted.'},
    {sourceRef:'paper:1',quote:'Return the minimum input value.'}]
  const sorted={type:'boolean',nullable:false,description:'output is sorted'}
  const minimum={type:'number',nullable:false,description:'smallest input'}
  const expected=[{sorted:true,minimum:3},{sorted:true,minimum:6}]
  const run=async failAt=>{
    let reviews=0,edits=0,adds=0,recomputations=0
    const task=derivePaperCases('source',['UNSEEN 3','UNSEEN 6'],true,stage=>async(prompt,parse)=>{
      if(stage==='5-03-recompute'){
        assert.deepEqual([reviews,edits,adds],[3,1,1])
        return parse({expected:recomputations++?[...expected].reverse():expected},true)
      }
      assert.doesNotMatch(prompt,/UNSEEN|<inputs>|<expected>/)
      if(!prompt.includes('<proposed_fields>'))
        return parse({fields:{sorted:{...sorted,description:'is sorted'}},ruleIds:{sorted:[0]}},true)
      if(prompt.includes('<field_issues>')){
        assert.deepEqual([reviews,edits++,adds],[1,0,0])
        return parse({fields:{sorted},ruleIds:{sorted:[0]}},true)
      }
      if(prompt.includes('## 补足能区分')){
        assert.deepEqual([reviews,edits,adds++],[2,1,0])
        assert.match(prompt,/output is sorted/)
        return parse({fields:{minimum},ruleIds:{minimum:[1]}},true)
      }
      reviews++
      const review=reviews===3?(failAt===3?{sorted:'condition',minimum:'ok'}:{minimum:'ok'}):
        {sorted:reviews===1 || reviews===failAt?'condition':'invariant'}
      return parse({review},true)
    },undefined,index)
    if(failAt){
      await assert.rejects(task,failAt===3?/unknown field: sorted/:/复核仍有分歧/)
      assert.deepEqual([reviews,edits,adds,recomputations],[failAt,1,failAt===3?1:0,0])
    }else{
      assert.deepEqual((await task).cases.expected,expected)
      assert.equal(recomputations,2)
    }
  }
  await run()
  await run(2)
  await run(3)
})

test('a DSH line reference is invalid after drift, across modules and on independent checks',()=>{
  const code='start()\n  step()\n  step()\nend()'
  const [{ref,source}]=diagnosedLines({'index.mjs:3':'step()'},code)
  assert.equal(source,'  step()')
  const fix={ref,after:'  next()'}
  assert.equal(repairedModule(code,[fix],'index.mjs'),'start()\n  step()\n  next()\nend()')
  assert.throws(()=>repairedModule(code+'\n',[fix],'index.mjs'))
  assert.throws(()=>repairedModule(code,[fix],'tests.mjs'))
  assert.throws(()=>repairedModule(code,[fix,fix],'index.mjs'))
  assert.throws(()=>applyModuleEdits(code,[fix],'checks.mjs'))
})

test('DSH authentication and account stops retain clean calls without replaying partial output',async()=>{
  const {runDshTaskWithRetries}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const {ProviderAuthPause}=await import('../commands/metaharness/batch-quota.ts')
  for(const [code,kind] of [['AUTH','provider-auth'],['ACCOUNT_QUOTA','provider-quota']]){
    const end={type:'turn/end',data:{reason:{kind:'error',error:{code,message:'sensitive diagnostic'}}}}
    for(const [text,events,retryable] of [['',[end],true],['partial',[end],false],['',[{type:'tool/result'},end],false]]) {
      let submitted=0
      await assert.rejects(runDshTaskWithRetries(0,async()=>{
        submitted++
        return {events,finalResponse:text,finishReason:'error'}
      },async()=>assert.fail('a provider stop must not trigger automatic retries')),e=>
        e.kind===kind && e.attempts===1 && e.retryable===retryable && !e.message.includes('sensitive'))
      assert.equal(submitted,1)
    }
  }
  await assert.rejects(runDshTaskWithRetries(0,async()=>{throw new ProviderAuthPause()}),
    e=>e.kind==='provider-auth' && !e.attempts && e.retryable)
})

test('QUOTA is a named-profile pause, never an automatic retry or a raw provider diagnostic',async()=>{
  const {runDshTaskWithRetries,DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const {ProviderQuotaPause}=await import('../commands/metaharness/batch-quota.ts')
  const end={type:'turn/end',data:{reason:{error:{code:'QUOTA',message:'429 sensitive diagnostic'}}}}
  for (const [text,events,retryable] of [['',[end],true],['partial',[end],false],['',[{type:'tool/call'},end],false]]) {
    let submitted=0
    await assert.rejects(runDshTaskWithRetries(0,async()=>{
      submitted++
      return {events,finalResponse:text,finishReason:'error'}
    },async()=>assert.fail('QUOTA must not back off and repeat')),e=>e instanceof DshTaskInterruption &&
      e.kind==='provider-quota' && e.attempts===1 && e.retryable===retryable &&
      /QUOTA/.test(e.message) && !/sensitive/.test(e.message))
    assert.equal(submitted,1)
  }
  await assert.rejects(runDshTaskWithRetries(0,async()=>{throw new ProviderQuotaPause()}),
    e=>e.kind==='provider-quota' && !e.attempts && e.retryable)
  await assert.rejects(runDshTaskWithRetries(0,async()=>({events:[end,{type:'turn/end',data:{}}],
    finalResponse:'QUOTA',finishReason:'error'})),e=>e.kind==='provider' && !e.retryable)
})

test('a verified quota-lock proposal interruption keeps the original charged budget',async t=>{
  const {previousRepair,chargePluginReplay,quotaLockProposalInterruption}=await import('../commands/create/paper2plugin/repair-resume.ts')
  const dir=await mkdtemp(join(tmpdir(),'plugin-quota-resume-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const approved={initialEntryId:'dsh-plugin:user/added/'+'a'.repeat(24),initialEntryVersion:'b'.repeat(64),checksSha256:'c'.repeat(64)}
  const pending={inputEntryId:approved.initialEntryId,proposals:3,sessions:[{sessionId:'p1'},{sessionId:'p2'}],
    rejections:['invalid edit','invalid source'],proposalRetries:2}
  const report={...approved,schemaVersion:1,kind:'paper2plugin-repair',entryId:approved.initialEntryId,maxRounds:10,
    checksCorrections:0,status:'error',ready:false,actualRechecks:0,proposalAttempts:3,
    reason:'managed writer is busy: /tmp/queue/quota.lock',rounds:[pending]}
  assert(quotaLockProposalInterruption(report))
  for(const patch of [{reason:'network failure'},{reason:'managed writer is busy: /tmp/repair.lock'},
    {rounds:[{...pending,entryId:approved.initialEntryId}]},{rounds:[{...pending,sessions:[]}]}]){
    assert(!quotaLockProposalInterruption({...report,...patch}))
  }
  const target={available:false,entryId:approved.initialEntryId,entryVersion:approved.initialEntryVersion,
    checksSha256:approved.checksSha256,verification:{actualRechecks:0}}
  const file=join(dir,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json')
  await writeFile(file,JSON.stringify(report))
  const replay=await previousRepair(dir,approved,target)
  assert.equal(replay.status,'interrupted')
  assert.equal(replay.carry.proposals,3)
  assert.equal(replay.carry.used,0)
  assert.equal(chargePluginReplay(replay).carry.used,1)
  assert.equal(JSON.parse(await readFile(file,'utf8')).status,'error')
})

test('a resumed Plugin matches the confirmed derivative, counts the original reinstallation and keeps spent proposals',async t=>{
  const {previousRepair,chargePluginReplay,carriedProposalFeedback}=await import('../commands/create/paper2plugin/repair-resume.ts')
  const dir=await mkdtemp(join(tmpdir(),'plugin-resume-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const id=n=>'dsh-plugin:user/added/'+String(n).padStart(24,'0')
  const sha=n=>String(n).padStart(64,'0')
  const approved={initialEntryId:id(0),initialEntryVersion:sha(0),checksSha256:sha(10)}
  const target={available:false,entryId:id(9),entryVersion:sha(9),checksSha256:sha(10),verification:{actualRechecks:9}}
  const rounds=Array.from({length:9},(_,i)=>({inputEntryId:id(i),entryId:id(i+1),proposals:1,
    check:{status:'failed',entryVersion:sha(i+1),reportSha256:sha(100+i)}}))
  rounds.push({inputEntryId:id(9),proposals:2,rejections:['ambiguous edit anchor','previous implementation unchanged']})
  const base={...approved,schemaVersion:1,kind:'paper2plugin-repair',entryId:id(9),maxRounds:10,checksCorrections:0,
    status:'checks-disputed',ready:false,actualRechecks:9,proposalAttempts:11,rounds}
  const file=join(dir,'12345678-1234-5678-abcd-123456789012.json')
  const another=join(dir,'12345678-1234-5678-abcd-123456789013.json')
  const ask=()=>previousRepair(dir,approved,target)
  await assert.rejects(ask(),/missing previous/)
  const original={...target,entryId:id(0),entryVersion:sha(0),verification:{actualRechecks:0}}
  const fresh=await previousRepair(dir,approved,original)
  assert.equal(fresh.status,'registered')
  assert.equal(fresh.carry.used,0)
  const next=chargePluginReplay(fresh)
  const replayed={...original,verification:{actualRechecks:1},pluginReplay:next}
  assert.deepEqual(await previousRepair(dir,approved,replayed),next)
  await assert.rejects(previousRepair(dir,approved,{...replayed,pluginReplay:{...next,status:'interrupted'}}))
  for(const delta of [{checksCorrections:1},{status:'running'},{actualRechecks:10},{proposalAttempts:10},
    {checksSha256:sha(22)},{initialEntryVersion:sha(23)},{maxRounds:11},{rounds:rounds.slice(1)},
    {rounds:[...rounds.slice(0,-1),{inputEntryId:id(9),proposals:7}]},
    {rounds:[{...rounds[0],inputEntryId:id(3)},...rounds.slice(1)]}]){
    await writeFile(file,JSON.stringify({...base,...delta}))
    await assert.rejects(ask())
  }
  const json=JSON.stringify(base)
  await writeFile(file,json)
  const result=await ask()
  assert.deepEqual(result.carry,{entryId:id(9),entryVersion:sha(9),used:9,registrations:0,limit:10,proposals:2,
    reportSha256:createHash('sha256').update(json).digest('hex')})
  assert.equal(chargePluginReplay(result).carry.used,10)
  assert.throws(()=>chargePluginReplay(chargePluginReplay(result)),/limit/)
  await assert.rejects(previousRepair(dir,approved,{...target,entryVersion:sha(8)}),/version changed/)
  await writeFile(another,json)
  await assert.rejects(ask(),/ambiguous/)
  const pinned={...target,verification:{...target.verification,repairReportSha256:result.carry.reportSha256}}
  await writeFile(another,json+'\n')
  assert.deepEqual(await previousRepair(dir,approved,pinned),result)
  assert.deepEqual(await carriedProposalFeedback(dir,approved,result.carry),
    {rejections:rounds.at(-1).rejections,adjudications:[]})
  await assert.rejects(carriedProposalFeedback(dir,approved,{...result.carry,reportSha256:sha(123)}),/unavailable/)
  await assert.rejects(previousRepair(dir,approved,{...original,verification:{actualRechecks:0,repairReportSha256:sha(123)}}),
    /missing previous/)
  await rm(another)
  await symlink(file,another)
  await assert.rejects(ask(),/symlink/i)
})

test('Plugin feedback retains an earlier unresolved adjudication across consecutive interruptions',async t=>{
  const {previousRepair,chargePluginReplay,carriedProposalFeedback}=await import('../commands/create/paper2plugin/repair-resume.ts')
  const dir=await mkdtemp(join(tmpdir(),'plugin-feedback-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const id='dsh-plugin:user/added/'+'1'.repeat(24),version='1'.repeat(64),checks='2'.repeat(64)
  const approved={initialEntryId:id,initialEntryVersion:version,checksSha256:checks}
  const base={...approved,schemaVersion:1,kind:'paper2plugin-repair',entryId:id,status:'interrupted',
    ready:false,maxRounds:10,checksCorrections:0,actualRechecks:0,proposalAttempts:1}
  const verdict={previousSha256:checks,status:'rejected',reason:'The check observes the actual dispatched call'}
  const first={...base,rounds:[{inputEntryId:id,proposals:1,rejections:['anchor did not match'],verdicts:[verdict]}]}
  const target={available:false,entryId:id,entryVersion:version,checksSha256:checks}
  const save=async(n,report)=>{
    const json=JSON.stringify(report)
    await writeFile(join(dir,'12345678-1234-5678-abcd-12345678901'+n+'.json'),json)
    return createHash('sha256').update(json).digest('hex')
  }
  const firstSha=await save(1,first)
  const carry=chargePluginReplay(await previousRepair(dir,approved,{...target,
    verification:{actualRechecks:0,repairReportSha256:firstSha}})).carry
  const second={...base,maxRounds:9,continuedFrom:carry,proposalAttempts:0,
    rounds:[{inputEntryId:id,proposals:0}]}
  const secondSha=await save(2,second)
  const again=chargePluginReplay(await previousRepair(dir,approved,{...target,
    verification:{actualRechecks:1,repairReportSha256:secondSha}})).carry
  assert.deepEqual([again.used,again.proposals,again.limit],[2,1,10])
  assert.deepEqual(await carriedProposalFeedback(dir,approved,again),
    {rejections:['anchor did not match'],adjudications:[{status:'rejected',reason:verdict.reason}]})
  const withoutProposal={...first,proposalAttempts:0,rounds:[{inputEntryId:id,proposals:0,verdicts:[verdict]}]}
  const thirdSha=await save(3,withoutProposal)
  const reviewed=await previousRepair(dir,approved,{...target,verification:{actualRechecks:0,repairReportSha256:thirdSha}})
  assert.equal(reviewed.carry.proposals,0)
  assert.deepEqual(await carriedProposalFeedback(dir,approved,reviewed.carry),
    {rejections:[],adjudications:[{status:'rejected',reason:verdict.reason}]})
})

test('a DSH interruption in plugin repair preserves the spent rechecks and charges a fresh validation',async()=>{
  const {pluginTaskInterruption}=await import('../commands/create/paper2plugin/repair.ts')
  const {DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const limited=new DshTaskInterruption('RATE_LIMIT',true,6,'rate-limit')
  assert.deepEqual(pluginTaskInterruption(limited,10,3),{retryable:true,attempts:6,interruptionKind:'rate-limit',
    remainingRechecks:7,resumeRepairRounds:6})
  assert.equal(pluginTaskInterruption(limited,10,9).resumeRepairRounds,0)
  assert.equal(pluginTaskInterruption(limited,10,10).remainingRechecks,0)
  assert.throws(()=>pluginTaskInterruption(limited,10,11))
  assert.equal(pluginTaskInterruption(new Error('RATE_LIMIT'),10,0),undefined)
  assert.equal(pluginTaskInterruption(new DshTaskInterruption('invalid',false,1,'provider'),10,0).retryable,false)
})

test('scratch progress counts unresolved names beyond the displayed five and repeated uses without accepting them',async()=>{
  const repeated=pluginSyntaxDraft('JSON.stringfy(1);\nfunction f(JSON){JSON.stringfy(2)}\nJSON.stringfy(3);\nJSON.stringfy(4);','')
  const [diagnostic]=await repeated.diagnostics()
  assert.match(diagnostic,/Confirmed locations: line 1, line 3, line 4\./)
  assert.doesNotMatch(diagnostic,/line 2\b/)
  assert.match(diagnostic,/Showing 1 of 3/)
  const start='one(); two(); three(); four(); five(); six(); six();'
  const draft=pluginSyntaxDraft(start,'')
  const [first]=await draft.diagnostics()
  assert.match(first,/Showing 5 of 7/)
  assert.doesNotMatch(first,/six is not defined/)
  const fixed='function one(){}; '+start
  await assert.rejects(draft.check(fixed,''),/six is not defined/)
  assert.equal(draft.current.plugin,fixed)
  const fewer=fixed.replace('six(); six();','six();')
  await assert.rejects(draft.check(fewer,''),/six is not defined/)
  assert.equal(draft.current.plugin,fewer)
  for(const change of [fixed,fewer.replace('three(); four();','seven();'),fewer+'\n',fewer+'\nother();']) {
    await assert.rejects(draft.check(change,''))
    assert.equal(draft.current.plugin,fewer)
  }
  await draft.check('function one(){}; one();','')
})

test('a syntax repair survives an unresolved host contract but cannot pass admission or regress it',async()=>{
  const broken='export const value = ;'
  const valid='export const value = 2'
  const draft=pluginSyntaxDraft(broken,'',true,[
    validateGeneratedPluginImports,(_,tests)=>assert.match(tests,/runtimeCheck/,'missing runtimeCheck')
  ])
  assert.match((await draft.diagnostics())[0],/SyntaxError/)
  await assert.rejects(draft.check(valid,''),/missing runtimeCheck/)
  assert.equal(draft.current.plugin,valid)
  assert.equal(await draft.diagnostics(),undefined)
  assert.match(await draft.contractIssue(),/missing runtimeCheck/)
  await assert.rejects(draft.check("import 'node:fs'\n"+valid,''),/Forbidden/)
  await assert.rejects(draft.check(broken,''),/SyntaxError/)
  assert.equal(draft.current.plugin,valid)
  await draft.check(valid,'export async function runtimeCheck(ctx,assert){assert.ok(ctx)}')
  assert.throws(()=>validateGeneratedPluginImports("const a='/home/account/work';",''),/machine-local/)
  assert.doesNotThrow(()=>validateGeneratedPluginImports("const a='relative/file';",''))
})

test('explicitly alternative service configuration remains an observation, never a grant',()=>{
  const text="openai.OpenAIError: Missing credentials. Please pass 'FOO_API_KEY' or 'FOO_AD_TOKEN'."
  const refs=pythonStartupConfigRefs(text)
  assert.deepEqual(refs,['FOO_AD_TOKEN','FOO_API_KEY'])
  assert.equal(alternativePythonRefs(text,refs),true)
  for(const wrong of [text.replace(' or ',' and '),text+'\nTypeError: later failure',text+' FOO_API_KEY',text+' OTHER_BASE_URL'])
    assert.equal(alternativePythonRefs(wrong,pythonStartupConfigRefs(wrong)),false)
  assert.equal(alternativePythonRefs(text,['FOO_API_KEY']),false)
  assert.equal(createReasoningEffort('deepseek-v4.1-flash-1017'), 'off')
  assert.equal(createReasoningEffort('deepseek-v4.1-flash-1017','high'),'high')
  assert.throws(()=>createReasoningEffort('other','high'))
  assert.throws(()=>createReasoningEffort('deepseek-v4','arbitrary'))
})

test('independent check diagnostics follow actual injected parameters and leave nested bindings alone',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=`export async function runtimeCheck(ctx,expect,{role:r}) {
    if (r === 'custom-id') expect.match(ctx.reason, 'try again')
  }
  export async function integrationCheck(ctx,assert,{runTask:start}) {
    const id = Date.isNow()
    await start({promt:'hello',responses:['done']})
    function nested(start) { return start({custom:'fine'}) }
  }`
  await assert.rejects(verifyChecksSyntax(source,['orchestration']),err=>{
    assert.match(err.message,/Date.isNow/)
    assert.match(err.message,/line 2: role.*orchestration/)
    assert.match(err.message,/line 2: assert.match.*RegExp/)
    assert.match(err.message,/line 6: runTask.*Missing prompt/)
    assert.doesNotMatch(err.message,/custom"/)
    return true
  })
  const valid=source.replace('custom-id','orchestration').replace("'try again'",'/try again/')
    .replace('Date.isNow','Date.now').replace('promt','prompt')
  await verifyChecksSyntax(valid,['orchestration'])
  await verifyChecksSyntax(valid.replace("prompt:'hello',responses:['done']","...ctx.options"),['orchestration'])
})

test('the mechanism writer refuses root inventories, changed files, links and escapes',async t=>{
  const {writePaperControls}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const path=await mkdtemp(join(tmpdir(),'control-export-'))
  t.after(()=>rm(path,{recursive:true,force:true}))
  const out=join(path,'snapshot')
  const contents=new Map([['inventory.json','{}\n'],['candidates.json','[]\n']])
  await assert.rejects(writePaperControls('runtime_controls',contents),/official catalog/)
  await assert.rejects(writePaperControls(out,new Map([['../inventory.json','x']])),/invalid paper/)
  await writePaperControls(out,contents)
  const original=await readFile(join(out,'SHA256SUMS'))
  await writePaperControls(out,contents)
  assert.deepEqual(await readFile(join(out,'SHA256SUMS')),original)
  await writeFile(join(out,'inventory.json'),'external change')
  await assert.rejects(writePaperControls(out,contents),/modified or unrelated/)
  const fake=join(path,'link')
  await symlink(out,fake)
  await assert.rejects(writePaperControls(fake,contents))
})

test('replacing a mechanism retires only empty directories in the prior manifest',async t=>{
  const {writePaperControls}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const out=await mkdtemp(join(tmpdir(),'control-replace-'))
  t.after(()=>rm(out,{recursive:true,force:true}))
  const old='plugins/'+'a'.repeat(24)+'/'+'1'.repeat(64)
  const checks='checks/'+'a'.repeat(24)+'/independent'
  const next='plugins/'+'b'.repeat(24)+'/'+'2'.repeat(64)+'/index.mjs'
  const base=new Map([['inventory.json','{}'],['candidates.json','[]']])
  await writePaperControls(out,new Map([...base,[old+'/index.mjs','old'],[checks+'/'+'a'.repeat(36)+'.mjs','test']]))
  await writeFile(join(out,checks,'keep.md'),'review')
  await writePaperControls(out,new Map([...base,[next,'current']]))
  assert.deepEqual(await readdir(join(out,'plugins')),['b'.repeat(24)])
  assert.deepEqual(await readdir(join(out,checks)),['keep.md'])
  assert.equal(await readFile(join(out,next),'utf8'),'current')
  await writePaperControls(out,base)
  assert.deepEqual((await readdir(out)).sort(),['SHA256SUMS','candidates.json','checks','inventory.json'])
})

test('scoped admission retains bound providers and all transitive dependencies',async()=>{
  const {admissionScope}=await import('../commands/create/entry-auto-admission.ts')
  const items=['main','chain','tool','reused','unrelated'].map(id=>({id,
    requires:({main:['chain'],chain:['reused'],tool:['chain']})[id]??[]}))
  const outcomes=items.map(({id})=>({id,entryId:'entry-'+id,outcome:id==='reused'?'reuse':'generated',
    ...(id==='main'?{bindings:[{entryId:'entry-tool',required:true}]}:{})}))
  const receipt={routingPlan:{items},outcomes}
  assert.deepEqual([...admissionScope(receipt,'main')].sort(),['chain','main','reused','tool'])
  assert.deepEqual([...admissionScope(receipt,'unrelated')],['unrelated'])
  for(const id of ['reused','skill','bad','',null])
    assert.throws(()=>admissionScope(receipt,id),/generated component/)
  outcomes[2].entryId='entry-other'
  assert.throws(()=>admissionScope(receipt,'main'),/bound provider/)
})

test('source feedback links only pinned frames to unique filenames, without echoing stderr or source',async()=>{
  const {sourceClues}=await import('../commands/create/paper2plugin/python-revision.ts')
  const files=[{path:'bundle/task.py'},{path:'utils/input.py'}]
  const old={entry:'bundle/task.py',root:'',files}
  const fresh={...old,root:'bundle',files:[...files,{path:'data/labels.json'}]}
  const source={'utils/input.py':'# comment\nlabels = read(base / "../data/labels.json") # never-echo'}
  const issue='Python adapter startup failed (FileNotFoundError, utils/input.py#L2)。never-echo'
  const extra=['data/labels.json']
  const hit=sourceClues(old,fresh,extra,source,issue)
  assert.deepEqual(hit.rootChange,{oldModule:'bundle.task',newModule:'task',standalone:true})
  assert.deepEqual(hit.references,extra)
  assert(!JSON.stringify(hit).includes('never-echo'))
  for (const wrong of ['/private/utils/input.py','../utils/input.py','external.py']) {
    const missing=sourceClues(old,fresh,extra,source,issue.replace('utils/input.py',wrong))
    assert.equal(missing.location,undefined)
    assert.equal(missing.references,undefined)
  }
  fresh.files.push({path:'other/labels.json'})
  assert.deepEqual(sourceClues(old,fresh,extra,source,issue).references,[])
})

test('frozen evidence binds both paper inputs and each field, and stays hidden from the executor',async()=>{
  const {parseSkillCases,fieldPassages,caseRevisionFields,caseEvidenceReceipt,skillTaskPrompt,reviewFrozenAnswers}=
    await import('../commands/create/paper2plugin/skill-cases.ts')
  const fields={n:'number。Count accepted rows.'}
  const inputs=['alpha','beta']
  const index=[{sourceRef:'paper:1',quote:'Only count rows with status accepted.'}]
  const refs=readRuleSupport({n:[0]},['n'],index)
  const data={input:JSON.stringify(inputs.map(input=>({input,fields}))),expected:[{n:89131},{n:48193}],ruleEvidence:refs}
  const fixed=parseSkillCases(JSON.stringify(data))
  assert.deepEqual(fixed,data)
  const publicPrompt=skillTaskPrompt(['review'],fixed.input)
  assert.doesNotMatch(publicPrompt,/Only count|ruleEvidence|paper:1|89131|48193/)
  const evidence=fieldPassages(fixed.ruleEvidence,index)
  assert.match(evidence,/Only count/)
  const expected=[{n:16},{n:13}]
  const answers=[expected,[...expected].reverse()]
  const review=await reviewFrozenAnswers(evidence,inputs,fixed,async(prompt,parse)=>{
    assert.match(prompt,/Only count/)
    assert.doesNotMatch(prompt,/89131|48193/)
    return parse({expected:answers.shift()})
  })
  assert.equal(review.status,'disputed')
  assert.deepEqual(review.proposal.ruleEvidence,refs)
  assert.deepEqual(caseEvidenceReceipt(review.proposal),{ruleEvidence:refs})
  assert.deepEqual(caseEvidenceReceipt(fixed),caseEvidenceReceipt(review.proposal))
  assert.deepEqual(caseEvidenceReceipt({input:fixed.input,expected:fixed.expected}),{})
  assert.deepEqual(caseRevisionFields(fixed,review.proposal),['n'])
  assert.throws(()=>caseRevisionFields(fixed,{...review.proposal,ruleEvidence:{}}),/citations/)
  for (const bad of [{id:1},{sourceRef:'paper:2'},{sha256:'f'.repeat(64)}])
    assert.throws(()=>fieldPassages({n:[{...refs.n[0],...bad}]},index),/changed/)
  for (const bad of [{}, {z:refs.n},{n:[...refs.n,...refs.n]},{n:[{...refs.n[0],quote:'forged'}]}])
    assert.throws(()=>parseSkillCases(JSON.stringify({...data,ruleEvidence:bad})))
})

test('5-04 locates only failed fields from the same frozen 5-03 evidence, including earlier pairs without a citation map',async()=>{
  const {failedRulePassages,failedCaseFields,parseSkillCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {ruleReviewPrompt}=await import('../commands/create/paper2plugin/plan-review.ts')
  const inputs=['secretAlpha','secretBeta']
  const fields={n:'Count accepted rows.',size:'Count all rows.',valid:'Check status.'}
  const base={input:JSON.stringify(inputs.map(input=>({input,fields}))),
    expected:[{n:89131,size:99999,valid:true},{n:48193,size:99997,valid:false}]}
  const index=[{sourceRef:'paper:1',quote:'Check the status.'},
    {sourceRef:'paper:1',quote:'Count the rows.'},{sourceRef:'paper:2',quote:'Only keep accepted rows.'}]
  const byField={n:[1,2],size:[1],valid:[0]}
  const refs=readRuleSupport(byField,Object.keys(fields),index)
  const pair={sourceDraftId:'root',index}
  const paths=['results[0].n','results[1].size','results[1].n']
  const fixed=parseSkillCases(JSON.stringify(base))
  const fieldDefinitions=failedCaseFields(fixed,inputs,paths)
  const audit={sourceDraftId:'root',casesSha256:'same',status:'consistent',ruleLookup:{
    byField,passages:[...refs.valid,...refs.n],sessions:[]}}
  const obtain=(overrides={})=>failedRulePassages(fixed,fieldDefinitions,pair,'same',{...audit,...overrides})
  const rulePassages=obtain()
  assert.deepEqual(rulePassages,{n:index.slice(1),size:[index[1]]})
  const cited=parseSkillCases(JSON.stringify({...base,ruleEvidence:refs}))
  assert.deepEqual(failedRulePassages(cited,fieldDefinitions,pair,'same'),rulePassages)
  const {prompt,passages}=ruleReviewPrompt({query:'Calculate counts',steps:['Check rows'],instructions:'Record totals',
    sources:new Map([['paper:1','Count the rows.'],['paper:2','Only keep accepted rows.']]),
    fields:paths,fieldDefinitions,rulePassages})
  const context=JSON.parse(prompt.match(/<failure_context>([\s\S]+?)<\/failure_context>/)[1])
  assert.deepEqual(Object.keys(context.fieldSourceRefs),['n','size'])
  for(const [name,links] of Object.entries(context.fieldSourceRefs))
    assert.deepEqual(links.map(({sourceRef,passageIndex})=>passages.get(sourceRef)[passageIndex]),
      rulePassages[name].map(p=>p.quote))
  assert.doesNotMatch(prompt,/secretAlpha|secretBeta|89131|48193|99999|99997|Check the status|casesSha256/)
  assert.deepEqual(obtain({status:'unresolved'}),{})
  assert.deepEqual(obtain({reviewSource:{}}),{})
  assert.deepEqual(failedRulePassages(fixed,fieldDefinitions,pair,'same'),{})
  for(const invalid of [{sourceDraftId:'other'},{casesSha256:'other'}]) assert.throws(()=>obtain(invalid),/different/)
  assert.throws(()=>obtain({ruleLookup:{byField,passages:refs.n}}),/missing rule/)
  index[2].quote='Replaced rule'
  assert.throws(()=>obtain(),/changed/)
  assert.throws(()=>failedRulePassages(cited,fieldDefinitions,pair,'same'),/changed/)
})

test('only installer messages at a reviewed relative frame produce a Python startup condition',async()=>{
  const {pythonStartupCondition,startupMessages}=await import('../commands/create/python-startup.ts')
  for(const {condition,text,error} of Object.values(startupMessages)) {
    const msg='Python adapter startup failed ('+(error?error+', ':'')+'worker.py#L2)。'+text+
      (condition==='settings-field'?' client_api_key。':'。')
    assert.equal(pythonStartupCondition(msg),condition)
    for(const invalid of [msg.replace('worker.py','../worker.py'),msg.replace('#L2',''),msg.replace(text,'received '+text),
      msg.replace('Python adapter','untrusted Python adapter'),msg.replace(text,'')])
      assert.equal(pythonStartupCondition(invalid),undefined)
  }
})

test('pinned script argument sites are bounded syntax clues and never path grants',async()=>{
  const {inputBindingEvidence}=await import('../commands/create/paper2plugin/python-entries.ts')
  const source=['from remote import *','import loader','a=loader.load("private/extract.py")',
    'b=loader.load("./other/check.py")','c=loader.load(dynamic)','d=loader.load("more.py")'].join('\n')
  const inspect=(text,n=3,sha256=hash(text))=>inputBindingEvidence(
    {files:[{path:'start.py',sha256}]},{'start.py':text},'start.py#L'+n)
  assert.deepEqual(await inspect(source),{sourceSha256:hash(source),location:'start.py#L3',
    reader:'relative-python',argumentLines:[3,4]})
  await assert.rejects(inspect(source,3,'a'.repeat(64)),/reviewed Python file/)
  for(const value of ['../x.py','/home/x.py','x.py?foo=1','https://test.invalid/x.py','nested/../a.py','data.json'])
    assert.equal(await inspect(source.replace('private/extract.py',value)),undefined)
  for(const code of ['a=loader.load(path)','a=loader.load("x.py",**options)','a=other.save("x.py")',
    'a=loader.load("one.py");b=loader.load("two.py")','def later(): return loader.load("one.py")',
    'a=loader.load(f"{part}.py")','a=make().load("art.py")'])
    assert.equal(await inspect(code,1),undefined)
  assert.equal((await inspect('import x\n'+Array(50).fill('x.load("one.py")').join('\n'),2)).argumentLines.length,32)
})

test('input failures point to a source declaration without copying path values or reading input files',async()=>{
  const {inputBindingEvidence}=await import('../commands/create/paper2plugin/python-entries.ts')
  const module='from os.path import join\nsettings_file = join(root, "private-value.json")'
  const source='from .settings import settings_file as selected\ncfg = json.load(open(selected, "r"))'
  const inspect=(code=source,other=module,extras={},change=false)=>{
    const sources={'lib/run.py':code,'lib/settings.py':other,...extras}
    const files=Object.entries(sources).map(([path,text])=>({path,sha256:hash(text)}))
    if(change)sources['lib/settings.py']+='\n'
    return inputBindingEvidence({files},sources,'lib/run.py#L'+code.split('\n').length)
  }
  const detail=await inspect()
  assert.deepEqual(detail,{reader:'open',location:'lib/run.py#L2',sourceSha256:hash(source),
    declaration:{symbol:'settings_file',path:'lib/settings.py',sha256:hash(module),line:2}})
  assert.equal((await inspect("with open('/private/path') as f: pass")).declaration,undefined)
  assert.doesNotMatch(JSON.stringify(await inspect("open('/private/path')")),/private/)
  const local=await inspect("import pandas as pd\npath = config()\ndf=pd.read_excel(path)")
  assert.equal(local.reader,'pandas.read_excel')
  assert.equal(local.declaration.line,2)
  assert.equal(await inspect(source,module,{'lib/settings/__init__.py':''}),undefined)
  assert.equal(await inspect(source,module+'\nsettings_file = other'),undefined)
  assert.equal(await inspect(source,module+'\nvars()[name] = new'),undefined)
  assert.equal((await inspect(source,module+'\nitems=vars(options)')).declaration.line,2)
  assert.equal((await inspect(source,module+'\nitems=vars(options())')).declaration.line,2)
  assert.equal(await inspect(source,module+'\nitems=vars(*options)'),undefined)
  await assert.rejects(inspect(source,module,{},true),/reviewed Python file/)
  for(const text of ["open('private','w')","open('x'),open('y')","open(get_input())",
      "from other import *\nopen('x')","open=fn\nopen('x')","import open\nopen('x')",
      "SECRET_TOKEN=value\nopen(SECRET_TOKEN)","from settings import value\nvalue=other\nopen(value)"])
    assert.equal(await inspect(text),undefined)
})

test('model settings are traced only through one verified static module and never grant a resource',async()=>{
  const {modelLoadEvidence}=await import('../commands/create/paper2plugin/python-entries.ts')
  const config='"""settings"""\nIDS=[1,2]\nBASE_MODEL: str="example/tiny"'
  const review=(binding,selector,settings=config,changes={})=>{
    const source=['from transformers import AutoModel',binding,'AutoModel.from_pretrained('+selector+', **options)'].join('\n')
    const input={'lib/x.py':source,'config.py':settings}
    const files=Object.entries(input).map(([path,content])=>({path,sha256:hash(content)}))
    return modelLoadEvidence({files,...changes.project},{...input,...changes.sources},'lib/x.py#L3')
  }
  for(const [binding,selector] of [['from config import BASE_MODEL as SELECTED','SELECTED'],
    ['from config import *','BASE_MODEL'],['import config as settings','settings.BASE_MODEL']]){
    const item=await review(binding,selector)
    assert.equal(item.literal,'example/tiny')
    assert.equal(item.reviewCode,true)
    assert.deepEqual(item.importedSource,{path:'config.py',sha256:hash(config),line:3})
  }
  for(const settings of [config+'\nBASE_MODEL="two"',config+'\n__all__=["BASE_MODEL"]',
    'BASE_MODEL=lookup()',config+'\nAutoModel=1','BASE_MODEL="../local"','BASE_MODEL="hf_private"']){
    const item=await review('from config import *','BASE_MODEL',settings)
    assert.equal(item.literal,undefined)
    assert.equal(item.importedSource,undefined)
    assert.equal(item.reviewCode,true)
  }
  for (const b of ['from config import *; from other import *','from config import BASE_MODEL; BASE_MODEL=choice',
    'if flag: from config import BASE_MODEL','from ..config import BASE_MODEL']){
    assert.equal((await review(b,'BASE_MODEL')).literal,undefined)
  }
  const main='from transformers import AutoModel\nfrom config import *\nAutoModel.from_pretrained(BASE_MODEL, **options)'
  const files=[{path:'lib/x.py',sha256:hash(main)},{path:'config.py',sha256:hash(config)},{path:'src/config.py',sha256:hash(config)}]
  assert.equal((await review('from config import *','BASE_MODEL',config,{project:{files}})).literal,undefined)
  await assert.rejects(review('from config import *','BASE_MODEL',config,{sources:{'config.py':'changed'}}),/reviewed Python file/)
})

test('model loading observations follow reviewed calls and omit guesses, secrets, paths and ambiguous bindings',async()=>{
  const {modelLoadEvidence}=await import('../commands/create/paper2plugin/python-entries.ts')
  const check=(lines,frame=lines.length)=>{
    const source=lines.join('\n'),files=[{path:'lib/x.py',sha256:hash(source)}]
    return modelLoadEvidence({files},{'lib/x.py':source},'lib/x.py#L'+frame)
  }
  const imp='from transformers import AutoTokenizer as Loader',rev='3'.repeat(40)
  const lines=[imp,'NAME="team/unit-test"','tokenizer=Loader.from_pretrained(',
    '  NAME, trust_remote_code=True, revision="'+rev+'")']
  const hint=await check(lines,3)
  assert.deepEqual(hint,{sourceSha256:hash(lines.join('\n')),loader:'transformers.from_pretrained',literal:'team/unit-test',
    revision:rev,reviewCode:true})
  assert.deepEqual(await check(lines,4),hint)
  assert.equal(await check(lines,2),undefined)
  const sentence=['import sentence_transformers as lib','lib.SentenceTransformer(model_name_or_path="test-small")']
  assert.equal((await check(sentence)).literal,'test-small')
  const cross=['from sentence_transformers.cross_encoder import CrossEncoder as Loader','Loader(model_name="team/ranker")']
  const crossHint=await check(cross)
  assert.equal(crossHint.loader,'sentence_transformers.CrossEncoder')
  assert.equal(crossHint.literal,'team/ranker')
  assert.equal(await check(cross.map(line=>line.replace('sentence_transformers.cross_encoder','unreviewed'))),undefined)
  assert.equal(await check(['from made_up import AutoTokenizer as Loader',...lines.slice(1)]),undefined)
  assert.equal(await check([imp,'Loader=UserChoice','Loader.from_pretrained("test-small")']),undefined)
  assert.equal(await check([imp,'Loader.from_pretrained("a"); Loader.from_pretrained("b")']),undefined)
  assert.equal((await check([imp,'NAME="team/first"','NAME="team/second"',...lines.slice(2)])).literal,undefined)
  for(const value of ['../private/data','https://private.invalid/file','/home/file','sk-placeholder','a'.repeat(48)]){
    const hidden=await check([imp,'Loader.from_pretrained('+JSON.stringify(value)+',revision="main")'])
    assert.deepEqual(Object.keys(hidden).sort(),['loader','sourceSha256'])
  }
  const indirect=await check([imp,'Loader.from_pretrained(os.environ["CHOICE"],**options)'])
  assert.equal(indirect.literal,undefined)
  assert.equal(indirect.reviewCode,true)
  const project={files:[{path:'lib/x.py',sha256:hint.sourceSha256}]}
  assert.equal(await modelLoadEvidence(project,{},'../x.py#L3'),undefined)
  await assert.rejects(modelLoadEvidence(project,{'lib/x.py':'changed'},'lib/x.py#L3'),/reviewed Python file/)
})

test('a path setting needs a single traceable read in the same block with no ambiguous imports',async()=>{
  const {pathSettingEvidence}=await import('../commands/create/paper2plugin/python-entries.ts')
  const inspect=(lines,extra={})=>{
    const sources={'lib/run.py':lines.join('\n'),...extra}
    const files=Object.entries(sources).map(([path,text])=>({path,sha256:hash(text)}))
    return pathSettingEvidence({files},sources,'lib/run.py#L'+lines.length)
  }
  const lines=['from os.path import join as combine','from os import getenv as read_env',
    'class A:','    def run(self):','        self.root = read_env("ASSETS_DIR")',
    '        return combine(self.root, "config")']
  assert.deepEqual(await inspect(lines),{configRef:'ASSETS_DIR',location:'lib/run.py#L6',sourceSha256:hash(lines.join('\n')),line:5})
  assert.equal((await inspect(['import os','import pathlib as p','p.Path(os.environ.get("LIBRARY_HOME"))'])).configRef,'LIBRARY_HOME')
  for(const name of ['SECOND_SECRET_DIR','AUTH_TOKEN_PATH','PYTHON_BIN_ROOT','DSH_HOME','local_dir','A'.repeat(32)+'_ROOT','DATA/FILE_PATH'])
    assert.equal(await inspect(['import os','os.path.dirname(os.getenv('+JSON.stringify(name)+'))']),undefined)
  for(const snippet of ['os.path.join(os.getenv("TEMP_ROOT", "/tmp"), "data")','os.path.join(os.getenv(key), "data")',
    'os.path.join(os.getenv("A_DIR"), os.getenv("B_DIR"))','os.path.join(os.getenv("A_DIR"), None)',
    'os.path.abspath(os.getenv("A_DIR")); os.path.abspath(os.getenv("B_DIR"))'])
    assert.equal(await inspect(['import os',snippet]),undefined)
  for(const extra of ['        self.root = "new"','        del self.root','        read_env = other'])
    assert.equal(await inspect([...lines.slice(0,-1),extra,lines.at(-1)]),undefined)
  const star=['from lib.exports import *',...lines]
  assert.equal(await inspect(star),undefined)
  for(const text of ['from other import *','combine = lambda x: None','__all__ = build()','def read_env(x): pass',
    'globals()["combine"] = f','def __getattr__(name): pass','if True:\n    import unknown as read_env'])
    assert.equal(await inspect(star,{'lib/exports.py':text}),undefined)
  const text='class Formatter: pass\nraise AssertionError("never import source")\n'
  const reviewed=await inspect(star,{'lib/exports.py':text})
  assert.deepEqual(reviewed.importedSource,{path:'lib/exports.py',sha256:hash(text)})
  assert.equal(reviewed.configRef,'ASSETS_DIR')
})

test('a pinned project names the caller and provider without evaluating either file',async()=>{
  const {localImportEvidence}=await import('../commands/create/paper2plugin/python-project.ts')
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const valid=new Ajv2020({strictSchema:false}).compile(JSON.parse(await readFile('docs/schemas/paper-candidate-observations.schema.json','utf8')))
  const entry='src/start.py',path='src/demo/core.py',location=entry+'#L2'
  const caller='raise Exception("do not import")\nfrom demo.core import (\n  missing as score,\n)\n'
  const source='private_text="private fixture"\nraise Exception("module not executed")\n'
  const sources={[entry]:caller,[path]:source}
  const files=map=>Object.entries(map).map(([path,text])=>({path,sha256:hash(text)}))
  const project={entry,root:'src',missing:[],files:files(sources)}
  const failedImport={module:'demo.core',symbol:'missing'}
  const inspect=(code,issue=failedImport,pos=location)=>{
    const current={...sources,[path]:code}
    return localImportEvidence({...project,files:files(current)},current,pos,issue)
  }
  const evidence={location,sourceSha256:hash(caller),provider:{path,sha256:hash(source)},binding:'unseen'}
  assert.deepEqual(await inspect(source),evidence)
  for(const s of ['def missing(): pass','import other as missing','from other import missing','missing = 2'])
    assert.equal((await inspect(s)).binding,'declared')
  for(const s of ['if x: missing=1','from other import *','def __getattr__(name): pass'])
    assert.equal((await inspect(s)).binding,'indirect')
  assert.equal(await inspect(source,{...failedImport,symbol:'score'}),undefined)
  assert.equal(await inspect(source,{...failedImport,access:'attribute'}),undefined)
  assert.equal(await inspect(source,{...failedImport,module:'../demo'}),undefined)
  assert.equal(await inspect(source,failedImport,entry+'#L1'),undefined)
  assert.equal(await inspect(source,failedImport,'../'+location),undefined)
  assert.equal(await inspect('def !!!'),undefined)
  await assert.rejects(localImportEvidence(project,{...sources,[path]:'changed'},location,failedImport),/reviewed Python project/)
  const second={...sources,'lib/demo/core.py':source}
  assert.equal(await localImportEvidence({...project,supportRoots:['lib'],files:files(second)},second,location,failedImport),undefined)
  assert.equal(await localImportEvidence({...project,dependencies:[{module:'demo',declaration:{}}]},sources,location,failedImport),undefined)
  const id='demo',entryId='cli:user/added/'+'4'.repeat(24),version=hash('version'),reportSha256=hash('report'),revision='5'.repeat(40)
  const reason='Python adapter startup failed (ImportError, '+location+')。'
  const check={entryId,entryVersion:version,reportSha256,status:'failed',reason}
  const probe={revision,samples:{[entry]:caller},pythonProjects:{projects:{[entry]:project},sources:{[path]:source}}}
  const component={id,entryId},view={components:[component],draft:{paper:{materials:[],linkedProbes:[probe]},
    localInventory:{installationChecks:[{entryId,check,failedImport,pythonSourceReview:true}]}}}
  const row={entryId,version,reviewDigest:hash('review'),targetId:id,initial:{reportSha256},type:'cli',paperNumber:3,status:'candidate'}
  const observe=async()=>JSON.parse(JSON.stringify(await candidateObservations({entries:[row]},
    new Map([[entryId,candidateFacts(view,component,{pythonProject:project})]]))))
  const doc=await observe()
  assert.ok(valid(doc),JSON.stringify(valid.errors))
  assert.deepEqual(doc.entries[0].importBinding,{repositoryRevision:revision,...evidence})
  assert.equal(doc.entries[0].nextAction,'review-source')
  assert.doesNotMatch(JSON.stringify(doc),/private fixture|module not executed|do not import/)
  for(const alter of [r=>r.type='skill',r=>delete r.attempt.failedImport,r=>r.importBinding.provider.path='../else.py',
      r=>r.importBinding.binding='passed',r=>r.attempt.startupError='TypeError',r=>delete r.importBinding.sourceSha256]){
    const changed=structuredClone(doc)
    alter(changed.entries[0])
    assert(!valid(changed))
  }
  check.reportSha256=hash('different-report')
  assert.equal((await observe()).entries[0].importBinding,undefined)
  check.reportSha256=reportSha256
  view.draft.paper.linkedProbes.push(probe)
  assert.equal((await observe()).entries[0].importBinding,undefined)
})

test('native Python path observations require the same report, complete pinned tree, and unique verified blob',async t=>{
  const {mkdir}=await import('node:fs/promises')
  const {sourcePythonStartup,missingPathArgument}=await import('../core/installer/runtime/python-resolution.ts')
  const {cachedPathSetting}=await import('../commands/create/paper2plugin/github-snapshot.ts')
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const validate=new Ajv2020({strictSchema:false}).compile(JSON.parse(await readFile('docs/schemas/paper-candidate-observations.schema.json','utf8')))
  const root=await mkdtemp(join(tmpdir(),'source-setting-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  for(const name of ['trees','repositories'])await mkdir(join(root,name))
  const repo='acme/library',rev='8'.repeat(40),module='lib/start.py'
  const source='import os\nroot=os.getenv("ARTIFACTS_DIR")\nos.path.join(root,"input")\n'
  const sha=createHash('sha1').update('blob '+Buffer.byteLength(source)+'\0'+source).digest('hex')
  const file={type:'blob',mode:'100644',path:'src/'+module,sha,size:Buffer.byteLength(source)}
  const info={sha:rev,truncated:false,url:'https://api.github.com/repos/'+repo+'/git/trees/'+rev,tree:[file]}
  const tree=join(root,'trees',rev+'.json'),blob=join(root,'repositories',sha)
  const reason='source CLI smoke check failed: Traceback (most recent call last):\n  File "/private/site-packages/'+module+
    '", line 3, in run\n  File "<frozen posixpath>", line 2, in join\n'+missingPathArgument
  const redacted=sourcePythonStartup(reason)
  assert.deepEqual(redacted.frame,{sha256:hash(module),line:3})
  assert.doesNotMatch(redacted.report,/private|lib|start\.py/)
  assert.deepEqual(sourcePythonStartup(redacted.report),redacted)
  assert.equal(sourcePythonStartup(reason.replace('<frozen posixpath>','/other/driver.py')).frame,undefined)
  const read=()=>cachedPathSetting(root,repo,rev,redacted.frame)
  assert.equal(await read(),undefined)
  await writeFile(tree,JSON.stringify(info))
  assert.equal(await read(),undefined)
  await writeFile(blob,source)
  const hint={configRef:'ARTIFACTS_DIR',line:2,location:'src/lib/start.py#L3',treeSha256:hash(JSON.stringify(info)),
    sourceSha256:hash(source),repositoryRevision:rev}
  assert.deepEqual(await read(),hint)
  const id='test-path',entryId='cli:user/added/'+'2'.repeat(24),version=hash('v'),reportSha256=hash('report')
  const check={entryVersion:version,reportSha256,status:'failed',source:'github:'+repo+'#'+rev,reason:redacted.report}
  const component={id,entryId},view={components:[component],draft:{localInventory:{installationChecks:[{entryId,check}]}}}
  const row={entryId,version,reviewDigest:hash('review'),targetId:id,initial:{reportSha256},type:'cli',paperNumber:2,status:'candidate'}
  const observe=async cache=>JSON.parse(JSON.stringify(await candidateObservations({entries:[row]},
    new Map([[entryId,candidateFacts(view,component,{})]]),undefined,false,cache)))
  const doc=await observe(root)
  assert.ok(validate(doc),JSON.stringify(validate.errors))
  assert.deepEqual(doc.entries[0].pathSetting,hint)
  assert.equal(doc.entries[0].requiredResources,undefined)
  assert.equal((await observe()).entries[0].pathSetting,undefined)
  check.entryId='cli:user/added/'+'f'.repeat(24)
  assert.equal((await observe(root)).entries[0].pathSetting,undefined)
  delete check.entryId
  for(const alter of [i=>delete i.pathSetting.treeSha256,i=>i.attempt.startupError='ValueError',i=>i.type='skill',
    i=>i.pathSetting.location='../x.py#L1',i=>i.pathSetting.configRef='PRIVATE_TOKEN_PATH',i=>i.pathSetting.value='/home/user']){
    const bad=structuredClone(doc)
    alter(bad.entries[0])
    assert.equal(validate(bad),false)
  }
  check.reportSha256=hash('new report')
  assert.equal((await observe(root)).entries[0].pathSetting,undefined)
  await assert.rejects(cachedPathSetting(root,'foreign/repo',rev,redacted.frame),/repository changed/)
  await writeFile(tree,JSON.stringify({...info,tree:[file,{...file,path:module}]}))
  assert.equal(await read(),undefined)
  await writeFile(tree,JSON.stringify({...info,truncated:true}))
  await assert.rejects(read(),/incomplete/)
  await writeFile(tree,JSON.stringify(info))
  await writeFile(blob,source.replace('ARTIFACTS','NEWASSETS'))
  await assert.rejects(read(),/source changed/)
})

test('candidate model observations are bound to the report and pinned source, without a resource grant',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {startupMessages}=await import('../commands/create/python-startup.ts')
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const validate=new Ajv2020({strictSchema:false}).compile(JSON.parse(await readFile('docs/schemas/paper-candidate-observations.schema.json','utf8')))
  const entry='main.py',source='from transformers import AutoModel\nAutoModel.from_pretrained("org/unit")'
  const project={entry,files:[{path:entry,sha256:hash(source)}]},revision='1'.repeat(40)
  const probe={revision,samples:{[entry]:source},pythonProjects:{projects:{[entry]:project},sources:{}}}
  const id='load-model',entryId='cli:user/added/'+'1'.repeat(24),version=hash('version'),reportSha256=hash('report')
  const check={entryId,entryVersion:version,status:'failed',reportSha256,
    reason:'Python adapter startup failed (OSError, main.py#L2)。'+startupMessages.offlineModel.text+'。private log'}
  const component={id,entryId},node={pythonProject:project}
  const view={draft:{paper:{linkedProbes:[probe]},localInventory:{installationChecks:[{entryId,check}]}},components:[component]}
  const row={entryId,version,reviewDigest:hash('review'),targetId:id,initial:{reportSha256},type:'cli',paperNumber:3,status:'candidate'}
  const observe=async()=>JSON.parse(JSON.stringify(await candidateObservations({entries:[row]},
    new Map([[entryId,candidateFacts(view,component,node)]]))))
  const doc=await observe(),[item]=doc.entries
  assert.deepEqual(item.modelLoad,{repositoryRevision:revision,sourceSha256:hash(source),literal:'org/unit',loader:'transformers.from_pretrained'})
  assert.equal(item.attempt.location,'main.py#L2')
  assert.equal(item.requiredResources,undefined)
  assert.equal(item.reasonCode,'startup-config')
  assert.doesNotMatch(JSON.stringify(doc),/private log/)
  const linked=structuredClone(doc)
  linked.entries[0].modelLoad.importedSource={path:'settings.py',sha256:hash('config'),line:2}
  assert.ok(validate(linked))
  for(const alter of [m=>delete m.literal,m=>m.importedSource.line=0,m=>m.importedSource.path='../local.py',
    m=>m.importedSource.value='hidden',m=>m.importedSource.sha256='bad']){
    const bad=structuredClone(linked)
    alter(bad.entries[0].modelLoad)
    assert.equal(validate(bad),false)
  }
  assert.ok(validate(doc),JSON.stringify(validate.errors))
  for(const alter of [i=>delete i.attempt,i=>delete i.attempt.location,i=>i.type='skill',
    i=>i.modelLoad.literal='../file',i=>i.modelLoad.revision='main',i=>i.modelLoad.url='https://example.invalid']){
    const bad=structuredClone(doc)
    alter(bad.entries[0])
    assert.equal(validate(bad),false)
  }
  probe.revision='main'
  assert.equal((await observe()).entries[0].modelLoad,undefined)
  probe.revision=revision
  check.reportSha256=hash('another report')
  assert.equal((await observe()).entries[0].modelLoad,undefined)
  check.reportSha256=reportSha256
  const originalReason=check.reason
  check.reason='Python adapter startup failed (main.py#L2)。请核对本地启动配置'
  const unclassified=await observe()
  assert.deepEqual(unclassified.entries[0].modelLoad,item.modelLoad)
  assert.equal(unclassified.entries[0].attempt.startupCondition,undefined)
  assert.equal(unclassified.entries[0].requiredResources,undefined)
  assert.equal(unclassified.entries[0].reasonCode,'python-startup')
  assert.ok(validate(unclassified),JSON.stringify(validate.errors))
  check.reason=originalReason
  const fileSource="input_file='private-value.csv'\nwith open(input_file) as f: pass"
  probe.samples[entry]=fileSource
  project.files[0].sha256=hash(fileSource)
  check.reason='Python adapter startup failed (FileNotFoundError, main.py#L2)。'+startupMessages.readPath.text+'。private log'
  const tracked=await observe()
  const observed=tracked.entries[0].inputBinding
  assert.deepEqual(observed.declaration,{symbol:'input_file',path:'main.py',line:1,sha256:hash(fileSource)})
  assert.equal(observed.repositoryRevision,revision)
  assert.doesNotMatch(JSON.stringify(tracked),/private/)
  assert.ok(validate(tracked),JSON.stringify(validate.errors))
  for(const alter of [i=>delete i.attempt,i=>i.attempt.startupCondition='read-only-write',i=>i.type='skill',
      i=>i.inputBinding.declaration.value='secret',i=>i.inputBinding.declaration.path='../outside.py']){
    const bad=structuredClone(tracked)
    alter(bad.entries[0])
    assert.equal(validate(bad),false)
  }
})

test('candidate export retains all resource types but no environment values or inferred service grants',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const id='calculate',entryId='cli:user/added/'+'4'.repeat(24),version='c'.repeat(64),reviewDigest='d'.repeat(64)
  const model={name:'Local model',configRef:'LOCAL_MODEL_PATH',type:'model',required:true}
  const service={name:'Optional service',configRef:'OPTIONAL_API_KEY',type:'service',required:false}
  const node={entryId,requiredResources:[model,service]}
  const component={id,...node}
  const view={draft:{},components:[component]}
  const facts=candidateFacts(view,component,node)
  const initial={missingResourceRefs:['LOCAL_MODEL_PATH']}
  const row={entryId,version,reviewDigest,targetId:id,initial,type:'cli',paperNumber:3,status:'candidate'}
  const doc=await candidateObservations({entries:[row]},new Map([[entryId,facts]]))
  assert.deepEqual(doc.entries[0].requiredResources,[model,service])
  assert.deepEqual(doc.entries[0].missingResourceRefs,['LOCAL_MODEL_PATH'])
  assert.equal(doc.entries[0].nextAction,'configure-resource')
  assert.throws(()=>candidateFacts(view,component,{...node,requiredResources:[service]}),/resource declarations/)
  for(const bad of [{...model,value:'do not export'}, {...model,type:'unknown'}, {...model,configRef:'./path'}])
    assert.throws(()=>candidateFacts(view,component,{...node,requiredResources:[bad]}))
})

test('missing rule search returns only original offsets outside reviewed passages and cannot approve its suggestions',async()=>{
  const {locateRuleGaps,ruleSupplement}=await import('../commands/create/paper2plugin/case-source.ts')
  const sections=['Fidelity appears in the results.', 'Fidelity is a reported metric.',
    'Methods for the recorded events.', 'Compute fidelity with all logged events in the denominator.']
  const text=sections.join('\n\n'),doc={text,sha256:hash(text)}
  const material={text:sections[1],sha256:hash(sections[1])}
  const span=i=>({start:text.indexOf(sections[i]),end:text.indexOf(sections[i])+sections[i].length})
  const map={schemaVersion:1,documentSha256:doc.sha256,textSha256:doc.sha256,
    materialSha256:material.sha256,original:[span(1)],reviewed:[span(1),span(2)]}
  const find=(ref,raw=map)=>locateRuleGaps(doc,material,raw,ref,'logged events denominator')
  const hits=find('Fidelity')
  assert.deepEqual(hits.map(({start,end})=>({start,end})),[span(3),span(0)])
  assert.equal(hits[0].sha256,hash(sections[3]))
  assert(!JSON.stringify(hits).includes('denominator'))
  assert.deepEqual(find('FIDELITY'),hits)
  assert.deepEqual(find('missingMetric'),[])
  assert.deepEqual(find('FID'),[])
  assert.deepEqual(find('IN',map).map(hit=>hit.start),[span(3).start,span(0).start])
  assert.deepEqual(find('Fidelity',{...map,reviewed:[{start:0,end:text.length}]}),[])
  assert.throws(()=>find('Fidelity',{...map,reviewed:[span(2)]}),/dropped an original/)
  assert.throws(()=>find('Fidelity',{...map,textSha256:'0'.repeat(64)}),/changed/)
  assert.throws(()=>find('Fidelity',{...map,original:[span(0)]}),/reproduce/)
  assert.throws(()=>find('Fidelity',{...map,reviewed:[span(2),span(1)]}),/overlapping/)
  assert.throws(()=>ruleSupplement(doc,material,{...map,reviewed:hits}))
  assert.deepEqual(ruleSupplement(doc,material,map).pieces.map(p=>p.quote),[sections[2]])
})

test('rule search maps a split frozen citation without requiring a matching field name',async()=>{
  const {locateRuleGaps}=await import('../commands/create/paper2plugin/case-source.ts')
  const left='Compare the identifiers over repeated runs.',rule='The denominator counts distinct values across all runs.',
    right='The resulting score is at most one.',other='The symbol test_score is used separately.'
  const text=[other,left,rule,right].join('\n\n'),doc={text,sha256:hash(text)}
  const original=[left,right].map(q=>({start:text.indexOf(q),end:text.indexOf(q)+q.length}))
  const extract=left+'\n\n'+right,material={text:extract,sha256:hash(extract)}
  const raw={schemaVersion:1,documentSha256:doc.sha256,textSha256:doc.sha256,materialSha256:material.sha256,
    original,reviewed:original}
  const search=(q,reviewed=original)=>locateRuleGaps(doc,material,{...raw,reviewed},'test_score','',[q])
  const hits=search(extract)
  assert.deepEqual(hits.map(h=>[h.sha256,h.citation]),[[hash(rule),'split'],[hash(other),undefined]])
  assert.equal(hits[0].wholeGap,true)
  assert(!JSON.stringify(hits).includes('denominator'))
  assert.equal(search(left)[0].citation,'adjacent')
  assert.equal(search(right)[0].citation,'adjacent')
  assert.deepEqual(search(extract,[{start:original[0].start,end:text.length}]),hits.slice(1))
  assert.deepEqual(search('Compare'),hits.slice(1))
  assert.throws(()=>search(rule),/not in the frozen extract/)
  assert.throws(()=>search('x'.repeat(4097)),/invalid reviewed search anchors/)
  const repeated=left+'\n\n'+rule+'\n\n'+left,dup={text:repeated,sha256:hash(repeated)}
  const twice=left+'\n\n'+left,copy={text:twice,sha256:hash(twice)}
  const spans=[{start:0,end:left.length},{start:repeated.length-left.length,end:repeated.length}]
  assert.deepEqual(locateRuleGaps(dup,copy,{...raw,original:spans,reviewed:spans,
    materialSha256:copy.sha256,documentSha256:dup.sha256,textSha256:dup.sha256},'absent','',[left]),[])
})

test('a role can cite a reviewed gap without replacing the original material or joining separated excerpts',async()=>{
  const {ruleSupplement,mechanismMaterials,excerptBreak}=await import('../commands/create/paper2plugin/case-source.ts')
  const {parsePaperInput}=await import('../commands/create/entry-add-paper.ts')
  const intro='Once the first response arrives, inspect the response.',
    before='The check must be recorded in the log.',after='After an invalid response, request another turn.'
  const source=before+intro+after,doc={text:source,sha256:hash(source)}
  const material={text:intro,sha256:hash(intro),name:'source',source:'user-provided:source'}
  const extra=ruleSupplement(doc,material,{schemaVersion:1,documentSha256:doc.sha256,textSha256:doc.sha256,
    materialSha256:material.sha256,original:[{start:before.length,end:before.length+intro.length}],
    reviewed:[{start:0,end:source.length}]})
  const approved={mode:'mechanisms',reviseRole:'evaluationFeedback',materials:[material],ruleSupplement:extra}
  const input=parsePaperInput(structuredClone(approved))
  const materials=mechanismMaterials(input.materials,input.ruleSupplement)
  assert.deepEqual(input,approved)
  assert.equal(materials[1].sha256,hash(before+excerptBreak+after))
  assert.deepEqual(controlPassages(materials).map(m=>m.quote),[intro,before,after])
  const {controlTraceIdentity}=await import('../commands/create/entry-add-mechanisms.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const role='evaluationFeedback',trace={role,whenId:0,changeId:2},raw={traces:[trace]}
  assert.throws(()=>readControlTraces(raw,materials,[role]),/different sources/)
  const [observed]=readControlTraces(raw,materials,[role],extra)
  assert.deepEqual(observed,{...trace,sha256:materials[1].sha256,whenSha256:material.sha256,when:intro,change:after})
  const [observation]=await observeMechanismRoles(materials,[role],async prompt=>{
    assert(prompt.includes('<same_document>'))
    return {content:JSON.stringify(raw)}
  },extra)
  assert.deepEqual(observation.traces,[observed])
  const prompt=controlTracePrompt(materials,[role],extra),response=JSON.stringify(raw)
  const settings={profile:'paper-test',model:'fixture'}
  const session={stage:'3-03-observe',...settings,sessionId:'paired-source',attempts:1,
    promptSha256:hash(prompt),responseSha256:hash(response)}
  const reading={kind:'mechanism-reading',roles:[role],prompt,response,session,selected:[snapshotDigest(controlTraceIdentity(observed))]}
  assert.deepEqual(restoreMechanismReading(reading,materials,role,settings,extra),[observed])
  assert.throws(()=>restoreMechanismReading(reading,materials,role,settings),/document changed/)
  const evidence={sha256:materials[1].sha256,quote:after}
  const absent=role=>({role,status:'unsupported',reason:'no action',description:'no mapping',evidence:[],replaces:[]})
  const roles=['orchestration','permissions','contextMemory','evaluationFeedback']
  const parent=parseDocumentAnalysis({documentType:'paper',summary:'original',mechanisms:roles.map(absent)},[material])
  const check=proof=>readRoleRevision({mechanisms:[{...absent('evaluationFeedback'),status:'supported',hook:'turn',
    state:'invalid reply',intervention:'retry',observableEffect:'another turn',evidence:[proof]}]},materials,parent,approved.reviseRole)
  assert.deepEqual(check(evidence).mechanisms.find(m=>m.role===approved.reviseRole).evidence,[evidence])
  assert.throws(()=>check({...evidence,quote:materials[1].text}),/absent/)
  assert.throws(()=>check({...evidence,sha256:material.sha256}),/absent/)
  assert.throws(()=>parsePaperInput({...approved,materials:[{...material,text:after}]}),/match/)
  assert.throws(()=>parsePaperInput({...approved,mode:undefined}),/mechanism/)
  assert.throws(()=>parsePaperInput({...approved,ruleSupplement:{...extra,digest:doc.sha256}}),/supplement/)
})

test('a source reading keeps its exact citations when a later revision adds reviewed ranges',async()=>{
  const {ruleSupplement,mechanismMaterials}=await import('../commands/create/paper2plugin/case-source.ts')
  const {controlTraceIdentity}=await import('../commands/create/entry-add-mechanisms.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const original=Array.from({length:2500},(_,i)=>
    'After task '+i+' completes, record its result and select the next pending task.').join('\n')
  const material={name:'source',source:'user-provided:source',text:original,sha256:hash(original)}
  const text=original+'\nThe controller records each completed task in the reviewed log.'
  const document={text,sha256:hash(text)}
  const supplement=ruleSupplement(document,material,{schemaVersion:1,documentSha256:document.sha256,
    textSha256:document.sha256,materialSha256:material.sha256,
    original:[{start:0,end:original.length}],reviewed:[{start:0,end:text.length}]})
  const materials=mechanismMaterials([material],supplement),role='orchestration'
  const before=controlCitations([material]),after=controlCitations(materials)
  const changeId=before.primaryPassages.length
  assert(changeId+1<before.spans.length)
  const raw={traces:[{role,whenId:changeId,changeId:changeId+1}]}
  const [trace]=readControlTraces(raw,[material],[role])
  const prompt=controlTracePrompt([material],[role]),response=JSON.stringify(raw)
  const settings={profile:'paper-test',model:'fixture'}
  const reading={kind:'mechanism-reading',roles:[role],prompt,response,selected:[snapshotDigest(controlTraceIdentity(trace))],
    session:{stage:'3-03-observe',...settings,sessionId:'original-reading',attempts:1,
      promptSha256:hash(prompt),responseSha256:hash(response)}}
  const [mapped]=restoreMechanismReading(reading,materials,role,settings,supplement)
  assert.notEqual(mapped.changeId,trace.changeId)
  assert.deepEqual(controlTraceIdentity(mapped),controlTraceIdentity(trace))
  for(const key of ['whenId','changeId']){
    const {sourceRef,start,end,quote}=before.spans[trace[key]]
    const actual=after.spans[mapped[key]]
    assert.deepEqual({sourceRef:actual.sourceRef,start:actual.start,end:actual.end,quote:actual.quote},
      {sourceRef,start,end,quote})
  }
  const changed={...reading,response:JSON.stringify({traces:[{role,whenId:0,changeId:changeId+1}]})}
  changed.session={...reading.session,responseSha256:hash(changed.response)}
  assert.throws(()=>restoreMechanismReading(changed,materials,role,settings,supplement),/selected mechanism traces/)
})

test('a wide reviewed case pair keeps all source evidence in a bounded file',async()=>{
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {ruleSupplement}=await import('../commands/create/paper2plugin/case-source.ts')
  const {parseSkillCases,maxSkillCaseBytes}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {verifyFile}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const primary='Count matching rows.',quote='核对每个输入的状态。'.repeat(12000)
  const document={text:primary+quote,sha256:hash(primary+quote)}
  const material={text:primary,sha256:hash(primary)}
  const ranges={schemaVersion:1,documentSha256:document.sha256,textSha256:document.sha256,
    materialSha256:material.sha256,original:[{start:0,end:primary.length}],
    reviewed:[{start:0,end:document.text.length}]}
  const ruleEvidence={n:[{id:0,sourceRef:'paper:1',sha256:hash(primary)}]}
  const ruleSupplementValue=ruleSupplement(document,material,ranges)
  const fields={n:'count'},input=JSON.stringify(['A','B'].map(input=>({input,fields})))
  const cases={input,expected:[{n:1},{n:2}],ruleEvidence,ruleSupplement:ruleSupplementValue}
  const bytes=JSON.stringify(cases,null,2)
  assert(Buffer.byteLength(bytes)>256*1024 && Buffer.byteLength(bytes)<maxSkillCaseBytes)
  assert.deepEqual(parseSkillCases(bytes),cases)
  assert.throws(()=>parseSkillCases(JSON.stringify({...cases,ruleSupplement:undefined})+' '.repeat(256*1024)),/256 KiB/)
  const dir=await mkdtemp(join(tmpdir(),'wide-fixed-case-'))
  try {
    const file=join(dir,'test.cases.json')
    await writeFile(file,bytes)
    assert.deepEqual(parseSkillCases((await verifyFile(file,hash(bytes))).toString('utf8')),cases)
    assert.equal(ruleSupplementValue.rangesSha256,snapshotDigest(ranges))
    await assert.rejects(verifyFile(file,hash('another pair')),/reviewed file changed/)
  } finally {await rm(dir,{recursive:true,force:true})}
})

test('a source correction keeps function identities and only uses actual reviewed passages',async()=>{
  const {readSourceCorrection}=await import('../commands/create/paper2plugin/plan.ts')
  const {methodPassages}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const {mechanismMaterials,ruleSupplement,splitSupplementWindow,preservesRuleSupplement}=await import('../commands/create/paper2plugin/case-source.ts')
  const {caseRuleIndex}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const old='The task returns a result.',definition='Count each accepted row once.',
    aside='Unrelated content between the reviewed excerpts.',limit='Report the total over all included rows.'
  const documentText=old+definition+aside+limit
  const original={name:'paper',text:old,sha256:hash(old),source:'user-provided:paper'}
  const document={...original,text:documentText,sha256:hash(documentText)}
  const ranges={schemaVersion:1,documentSha256:document.sha256,textSha256:hash(documentText),materialSha256:original.sha256,
    original:[{start:0,end:old.length}],reviewed:[{start:0,end:old.length+definition.length},
      {start:old.length+definition.length+aside.length,end:documentText.length}]}
  const extra=ruleSupplement(document,original,ranges),material=mechanismMaterials([original],extra)
  assert(preservesRuleSupplement(extra,extra))
  assert(!preservesRuleSupplement(extra,ruleSupplement(document,original,{...ranges,reviewed:[ranges.reviewed[0]]})))
  const sources=new Map(material.map((m,i)=>['paper:'+(i+1),m.text]))
  const windows=material.map((m,i)=>splitSupplementWindow({sourceRef:'paper:'+(i+1),length:m.text.length,
    ranges:[{start:0,end:m.text.length}]},extra))
  const passages=methodPassages(windows,sources)
  assert.deepEqual(passages.map(p=>p.quote),[old,definition,limit])
  const prior=[{id:'count',input:'rows',operation:'count',output:'count',success:'report count',constraints:[],evidence:passages[0]}]
  const revised={...prior[0],operation:'count each accepted row once',passageIds:[1,2]}
  delete revised.evidence
  const checked=readSourceCorrection({needs:[revised]},prior,passages,sources,extra)
  assert.equal(checked[0].evidence.quote,definition)
  assert.throws(()=>readSourceCorrection({needs:[{...revised,id:'other'}]},prior,passages,sources,extra),/原功能 ID/)
  assert.throws(()=>readSourceCorrection({needs:[{...revised,passageIds:[0]}]},prior,passages,sources,extra),/新增的已审阅/)
  const sameSource={...revised,operation:'return the result',success:'result is returned',passageIds:[0]}
  const originalSources=new Map([['paper:1',old]])
  assert.equal(readSourceCorrection({needs:[sameSource]},prior,[passages[0]],originalSources)[0].evidence.quote,old)
  assert.throws(()=>readSourceCorrection({needs:[sameSource]},prior,[{sourceRef:'repo:1',quote:old}],
    new Map([['repo:1',old]])),/引用已冻结的原文/)
  const {autoRevisionPaper,parsePaperInput}=await import('../commands/create/entry-add-paper.ts')
  const scoped={targetType:'auto',deriveFromMaterials:true,materials:[original],reviseTarget:'count',reviewRequirements:true}
  assert.deepEqual(parsePaperInput(scoped),scoped)
  assert.deepEqual(autoRevisionPaper(scoped,'count'),{targetType:'auto',deriveFromMaterials:true,materials:[original],reviseTarget:'count'})
  assert.throws(()=>parsePaperInput({...scoped,reviseTarget:undefined}),/source requirement review/)
  const indexed=caseRuleIndex(sources,[checked[0].evidence],[],extra)
  assert.deepEqual(indexed.map(p=>p.quote),[definition,limit])
})

test('a wider review must preserve every old range, hashes, UTF-16 boundaries, and provenance',async()=>{
  const {ruleSupplement,additionalPassages,parseSupplement,captureRuleSupplement,supplementReceipt,verifyRuleSupplement}=await import('../commands/create/paper2plugin/case-source.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {parseSkillCases,reviewFrozenAnswers,caseRevisionFields}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const first='Count approved items.',second='Reject expired items.',rule='Only unique records count. 📄'
  const source=first+rule+second
  const text=first+'\n\n'+second
  const doc={text:source,sha256:hash(source)},material={text,sha256:hash(text)}
  const original=[{start:0,end:first.length},{start:first.length+rule.length,end:source.length}]
  const map={schemaVersion:1,documentSha256:doc.sha256,textSha256:doc.sha256,materialSha256:material.sha256,
    original,reviewed:[{start:0,end:source.length}]}
  const extra=ruleSupplement(doc,material,map)
  assert.deepEqual(extra.pieces,[{start:first.length,quote:rule}])
  assert.deepEqual(additionalPassages(material,extra),[{sourceRef:'paper:1',quote:rule}])
  assert(!JSON.stringify(supplementReceipt(extra)).includes(rule))
  for (const change of [
    {original:original.slice(1)},{reviewed:original},{reviewed:[{start:1,end:source.length}]},
    {reviewed:[...original,...original]},{reviewed:[{start:0,end:source.length+1}]},
    {reviewed:[{start:0,end:first.length+rule.length-1},{start:first.length+rule.length-1,end:source.length}]},
    {documentSha256:material.sha256},{textSha256:material.sha256},{materialSha256:doc.sha256},
    {expected:1},{path:'/extra'},
  ])assert.throws(()=>ruleSupplement(doc,material,{...map,...change}))
  assert.throws(()=>additionalPassages(doc,extra))
  assert.throws(()=>parseSupplement({...extra,pieces:[{start:1,quote:'wrong quote'}]}))
  const directory=await mkdtemp(join(tmpdir(),'rule-index-'))
  try {
    const files={from:join(directory,'original.txt'),ranges:join(directory,'ranges.json')}
    await writeFile(files.from,source)
    await writeFile(files.ranges,JSON.stringify(map))
    assert.deepEqual(await captureRuleSupplement(files,[material]),extra)
    await verifyRuleSupplement(extra,files,[material])
    await verifyRuleSupplement(undefined,undefined,[material])
    await assert.rejects(verifyRuleSupplement(extra,undefined,[material]),/--rule-ranges/)
    await assert.rejects(verifyRuleSupplement(undefined,files,[material]),/不能/)
    // Recomputing the JSON digest cannot turn supplied text into a source quotation.
    const {digest,...forged}=extra
    forged.pieces=[{...forged.pieces[0],quote:'Always include every record.'}]
    const consistent=parseSupplement({...forged,digest:snapshotDigest(forged)})
    assert.notEqual(digest,consistent.digest)
    await assert.rejects(verifyRuleSupplement(consistent,files,[material]),/不匹配/)
    await writeFile(files.ranges,JSON.stringify({...map,reviewed:[{start:0,end:first.length+4},{start:first.length+rule.length,end:source.length}]}))
    await assert.rejects(verifyRuleSupplement(extra,files,[material]),/不匹配/)
    await writeFile(files.ranges,JSON.stringify(map))
    await assert.rejects(captureRuleSupplement(files,[material,material]))
    await writeFile(files.from,source+'!')
    await assert.rejects(captureRuleSupplement(files,[material]))
    await writeFile(files.from,source)
    await writeFile(files.ranges,JSON.stringify(map).replace('{','{"schemaVersion":1,'))
    await assert.rejects(captureRuleSupplement(files,[material]))
  } finally {await rm(directory,{recursive:true,force:true})}
  const inputs=['A','B'],fields={n:'number。count'}
  const ruleEvidence={n:[{id:0,sourceRef:'paper:1',sha256:hash(first)}]}
  const initial={input:JSON.stringify(inputs.map(input=>({input,fields}))),expected:[{n:2},{n:3}],ruleEvidence,ruleSupplement:extra}
  assert.deepEqual(parseSkillCases(JSON.stringify(initial)),initial)
  assert.throws(()=>parseSkillCases(JSON.stringify({...initial,ruleEvidence:undefined})))
  const {reviewedPaperPair,auditFrozenPaperCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const temp=await mkdtemp(join(tmpdir(),'audit-original-'))
  try {
    const file=join(temp,'pair.json')
    const originalPair={input:initial.input,expected:initial.expected}
    await writeFile(file,JSON.stringify(originalPair))
    const frozen=hash(JSON.stringify(originalPair))
    await assert.rejects(reviewedPaperPair({},{},originalPair,temp,{...extra,pieces:[]}),/invalid paper supplement/)
    await assert.rejects(auditFrozenPaperCases({},{},file,frozen,temp,false,extra),/original reviewed paper pair/)
    await assert.rejects(auditFrozenPaperCases({},{},file,frozen,temp,true,extra),/corrected/)
    assert.equal(await readFile(file,'utf8'),JSON.stringify(originalPair))
    await writeFile(file,JSON.stringify(initial))
    await assert.rejects(auditFrozenPaperCases({},{},file,frozen,temp,false,extra),/changed during review/)
    await assert.rejects(auditFrozenPaperCases({},{},file,hash(JSON.stringify(initial)),temp,false,extra),/supplemented/)
  } finally {await rm(temp,{recursive:true,force:true})}
  const review=await reviewFrozenAnswers('rules',inputs,initial,async(prompt,parse)=>{
    assert(!prompt.includes('"n":2') && !prompt.includes('"n":3'))
    return parse({expected:prompt.includes('"reverse"')?[{n:1},{n:0}]:[{n:0},{n:1}]})
  })
  assert.equal(review.status,'disputed')
  assert.deepEqual(review.proposal.ruleSupplement,extra)
  assert.throws(()=>caseRevisionFields(initial,{...review.proposal,ruleSupplement:undefined}),/supplement/)
})
test('a proposed input can return for a source-grounded defect reported by either reviewer',async()=>{
  const {agreedSourceInputIssues,proposedSourceInputIssues,reviewedInputsAllowFixed,readSourceRuleDesign}=await import('../commands/create/paper2plugin/skill-rule-contract.ts')
  const missing={status:'unavailable',reason:'An input is incomplete',inputIssues:[{id:1,code:'missing-input',passageIds:[3],
    inputRequirement:'Both inputs need the original measurement units.'}]}
  const noContrast={status:'unavailable',reason:'No alternate case',inputIssues:[{id:1,code:'no-contrast',passageIds:[2]},
    {id:2,code:'empty-field',passageIds:[4]}]}
  const fixed={status:'fixed',reason:'A unique result'}
  const open={status:'supported',criteria:[{id:1,passageIds:[3]}]}
  const criteria=[{id:1,needId:'measure',source:'output',text:'A measurement'}]
  assert.deepEqual(readSourceRuleDesign(missing,criteria,new Set([3])),missing)
  assert.throws(()=>readSourceRuleDesign({...missing,inputIssues:[{...missing.inputIssues[0],
    inputRequirement:'x'.repeat(601)}]},criteria,new Set([3])),/required public input condition/)
  assert.equal(agreedSourceInputIssues([fixed,missing]),undefined)
  assert.deepEqual(agreedSourceInputIssues([missing,missing]),{rule_1:'missing-input'})
  assert.deepEqual(proposedSourceInputIssues([fixed,missing]),{rule_1:'missing-input'})
  assert.deepEqual(proposedSourceInputIssues([noContrast,missing]),{rule_1:'missing-input',rule_2:'empty-field'})
  assert.equal(proposedSourceInputIssues([fixed,open]),undefined)
  assert.equal(reviewedInputsAllowFixed([fixed,open]),true)
  assert.equal(reviewedInputsAllowFixed([fixed,missing]),false)
  assert.equal(reviewedInputsAllowFixed([open,open]),false)
})

test('probe diagnosis highlights only the public change in the order of each independent pair',async()=>{
  const read=(prompt,key)=>JSON.parse(prompt.split('<'+key+'>')[1].split('</'+key+'>')[0])
  const inputs=['same 🧭1 end','same 🧭2 end']
  const seen=[]
  const result=await confirmProbeIssue('rules',inputs,{count:'number'},async(prompt,parse)=>{
    const {order}=read(prompt,'verification')
    seen.push(order)
    const rows=read(prompt,'inputs')
    assert.deepEqual(rows,order==='forward'?inputs:[...inputs].reverse())
    const windows=read(prompt,'input_windows')
    for(const {index,before,text,after} of windows)assert.equal(before+text+after,rows[index])
    assert.deepEqual(windows.map(w=>w.text),order==='forward'?['1','2']:['2','1'])
    assert.doesNotMatch(prompt,/<expected>|<previous_results>/)
    return parse({status:'adequate'})
  })
  assert.deepEqual(seen,['forward','reverse'])
  assert.equal(result,undefined)
})


test('a rejected nested result value retains a public format diagnosis before freezing',async()=>{
  const {CasePreparationFailure}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {CaseValueFormatError,caseFieldDescription,readCaseField,paperResultRows}=await import('../commands/create/paper2plugin/skill-case-fields.ts')
  const inputs=['job A, code 0','job B, code 1']
  const definition={
    type:'array',nullable:false,description:'each job result',
    items:{type:'object',nullable:false,description:'job entry',properties:{
      id:{type:'string',nullable:false,description:'literal job ID'},
      state:{type:'string',nullable:false,description:'job state'},
    }},
  }
  const rows=[{entries:[{id:'A',state:'complete'}]},{entries:[{id:'B',state:'retry'}]}]
  const fields={entries:caseFieldDescription(readCaseField(definition,'entries'),'entries')}
  assert.throws(()=>paperResultRows(rows,fields,inputs,'expected'),error=>
    error instanceof CaseValueFormatError&&error.field==='entries'&&error.message.includes('.state'))
  const calls=[]
  await assert.rejects(derivePaperCases('complete or retry according to numeric code',inputs,true,stage=>async(prompt,parse)=>{
    calls.push(stage)
    if(stage==='5-03-cases')return parse({fields:{entries:definition}},true)
    const {rowId,order}=JSON.parse(prompt.split('<verification>')[1].split('</verification>')[0])
    return parse({rowId,order,expected:rows[rowId-1]},true)
  }),error=>{
    assert(error instanceof CasePreparationFailure)
    assert.deepEqual(error.feedback,{kind:'validation',issues:['invalid'],fieldIssues:['format'],affectedFields:['entries']})
    return true
  })
  assert.deepEqual(calls,['5-03-cases','5-03-recompute','5-03-recompute'])
})

test('the typed format diagnostic still permits a jointly identified missing input before freeze',async()=>{
  const inputs=['source one','source two']
  const schema={fields:{value:{type:'string',nullable:false,description:'literal recorded resolution'}},ruleIds:{value:[0]}}
  const responses=[schema,{review:{value:'ok'}},{expected:[{value:'PRIVATE_RESOLUTION'},{value:'PRIVATE_OTHER'}]},
    {inputIssue:{value:'missing-input'}},{inputIssue:{value:'missing-input'}}]
  const prompts=[]
  await assert.rejects(derivePaperCases('source rule',inputs,true,()=>async(prompt,parse)=>{
    if(typeof prompt==='function')prompt=prompt()
    prompts.push(prompt)
    return parse(responses.shift(),true)
  },undefined,[{sourceRef:'paper:1',quote:'Record each literal resolution from the input log.'}]),error=>{
    assert.deepEqual(error.inputIssues,[{value:'missing-input'}])
    assert.doesNotMatch(error.message,/PRIVATE_/)
    return true
  })
  assert.equal(responses.length,0)
  for(const prompt of prompts.slice(-2))assert.doesNotMatch(prompt,/PRIVATE_RESOLUTION|PRIVATE_OTHER/)
})


test('source-indexed nested field specifications keep citations beside the field table',async()=>{
  const {fieldNames}=await import('../commands/create/paper2plugin/skill-case-fields.ts')
  const {readRuleSupport}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const field={type:'object',nullable:false,description:'row',properties:{value:{type:'number',nullable:false,description:'input value'}}}
  assert.throws(()=>fieldNames({row:field,ruleIds:{row:[0]}}),/与 fields 同级/)
  assert.throws(()=>readRuleSupport(undefined,['row'],[]),/两个对象/)
  assert.deepEqual(fieldNames({row:field}),{row:field})
})

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import {CreatorService} from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import {REVIEWER_ID,STANDARD_ID} from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import {registerStandardTools,createTaskContext} from '../../integrations/shusheng-qingnang/lib/creator/standard-runtime.js'
import {attachRefinementReview,registerTaskRefinement} from '../../integrations/shusheng-qingnang/lib/creator/task-refinement.js'

function setup(t,{managed=false,prefs={},benchmark=false}={}){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'refine-'))
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}))
  const cwd=path.join(base,'out'), root=path.join(base,'state')
  fs.mkdirSync(cwd)
  const events=[],session={id:'native-a',ownEvents:()=>events},agent={session}
  const boundary={lastTurn:0,openTurnStartSeq:null}
  const turn=()=>{
    boundary.lastTurn++
    boundary.openTurnStartSeq=events.length
    events.push({seq:events.length,type:'turn/start',data:{turn:boundary.lastTurn}})
    events.push({seq:events.length,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'original private request: include title, count and note'}]}})
  }
  const preset=managed?'qn-med:example':STANDARD_ID
  const definitions=new Map()
  let mode='workspace-write',owned=false,writes=0
  const ctx={agents:{roots:()=>[agent],turnBoundaryOf:()=>boundary},agentPresets:{presetForSession:()=>preset},
    tools:{register(def,options){definitions.set(def.name,{def,options});return ()=>definitions.delete(def.name)}},
    workingDirectory:{ensure:async()=>cwd},sandboxPolicy:{resolve:()=>({mode,workspaceRoot:cwd})},
    fs:{resolve:async p=>p,processPath:async p=>p,readBytes:async p=>fs.readFileSync(p),
      writeText:async(p,text)=>{writes++;fs.writeFileSync(p,text);return {version:1}}},
    waterfall:async()=>undefined,emit:()=>{}}
  const runtime={ownsAgent:()=>owned,capabilities:()=>({missing:{}}),installBundle:()=>assert.fail('No installs'),run:()=>assert.fail('No model dispatch')}
  const service=new CreatorService(ctx,{root,runtime,selfName:'sagemed-harness'})
  if(managed){
    service.store.put({id:'saved',name:'Agent',ownerSessionId:'other',mode:'build',attempts:[],contract:{},versions:[
      {id:'v1',status:'accepted',application:'applied',bundle:{spec:{tools:[]},presetId:preset}}]})
    t.after(registerTaskRefinement(ctx.tools,service,x=>x,createTaskContext,agent))
  }else t.after(registerStandardTools(ctx,service,{}))
  const enable=preferences=>service.setOptimizationPreferences({sessionId:session.id,preferences})
  if(benchmark)service.registerBenchmark({sessionId:session.id,runId:'bench',rsi:{enabled:true}})
  else if(prefs)enable(prefs)
  turn()
  const {def,options}=definitions.get('med_task_refine')
  const call=(args,signal=new AbortController().signal)=>def.execute(args,{agent,signal})
  const file=path.join(cwd,'out.json')
  return {ctx,agent,service,events,call,turn,enable,file,root,runtime,boundary,visible:()=>options.when({agent}),
    writes:()=>writes,readOnly:()=>mode='read-only',child:()=>owned=true}
}

const begin={action:'begin',answer:{requiredFields:['title','count','note']}}
const verify=(round,value)=>({action:'verify',round,text:JSON.stringify(value)})
const inspect={action:'inspect'},deliver={action:'deliver'}
const reviewed={action:'verify',round:1,review:{checked:'Compared the requested fields and figures with the original inputs.'}}

async function recordedVerify(h,args) {
  const callId='verify-'+h.events.length
  const data={name:'med_task_refine',callId,arguments:JSON.stringify(args)}
  h.events.push({type:'tool/call',seq:h.events.length,data})
  const result=await h.call(args)
  const message={source:{kind:'tool',callId},content:[{type:'text',text:JSON.stringify(result)}]}
  h.events.push({type:'tool/result',seq:h.events.length,data:{message}})
  return result
}
test('reply history pairs verified drafts within their original turn, without exposing other records or adding storage',async t=>{
  const h=setup(t)
  const history=turn=>h.service.answerHistory({sessionId:'native-a',turn})
  await h.call({action:'begin',answer:{}})
  await recordedVerify(h,{action:'verify',round:0,text:'Total 3'})
  assert.deepEqual(history().versions.map(v=>v.text),['Total 3'])
  await recordedVerify(h,{...reviewed,text:'Total 4',review:{checked:'Recomputed the total',correction:'3 to 4'}})
  assert.equal(history().bestRevision,1)
  assert.equal(history().versions[1].correction,'3 to 4')
  assert.equal(history().versions[1].comparedTo,0)
  delete h.ctx.agents.roots
  h.ctx.agents.get=id=>id===h.agent.session.id ? h.agent : null
  assert.equal(history().bestRevision,1)
  assert.equal(h.service.summary().taskRefinements['native-a'].bestRevision,1)
  assert.doesNotMatch(JSON.stringify(h.service.summary()),/Total 3|Total 4|3 to 4/)
  assert.doesNotMatch(JSON.stringify(h.service.store.state.taskRefinements),/Total 3|3 to 4/)
  h.turn()
  await h.call({action:'begin',answer:{}})
  await recordedVerify(h,{action:'verify',round:0,text:'New reply'})
  await recordedVerify(h,reviewed)
  h.enable(null)
  assert.deepEqual(history().turns,[2,1])
  assert.equal(history().bestRevision,0)
  assert.deepEqual(history().versions.map(v=>v.text),['New reply','New reply'])
  assert.deepEqual(history(1).versions.map(v=>v.text),['Total 3','Total 4'])
  assert.doesNotMatch(JSON.stringify(history(1)),/New reply|original private request/)
  assert.deepEqual(history(99).versions,[])
  assert.throws(()=>h.service.answerHistory({sessionId:'unknown'}),/unavailable/)
  h.agent.session.inheritedEventCount=h.boundary.openTurnStartSeq
  assert.deepEqual(history().turns,[2])
  const candidate=h.events.filter(e=>e.type==='tool/call').at(-1)
  candidate.data.arguments=JSON.stringify({...reviewed,text:'edited outside record'})
  assert.equal(history().incomplete,true)
  assert.equal(history().bestRevision,undefined)
  assert.doesNotMatch(JSON.stringify(history()),/edited outside record/)
})

test('reply history identifies unadopted edits and only returns names of changed output files',async t=>{
  const h=setup(t)
  await h.call({action:'begin',files:[{path:'out.json',requiredFields:['title','note']}]})
  fs.writeFileSync(h.file,'{"title":"private file body"}')
  await recordedVerify(h,{action:'verify',round:0})
  fs.writeFileSync(h.file,'{"note":"rejected file body"}')
  await recordedVerify(h,{action:'verify',round:1})
  const history=h.service.answerHistory({sessionId:'native-a'})
  assert.equal(history.bestRevision,0)
  assert.equal(history.versions[1].kept,false)
  assert.deepEqual(history.versions[1].changedFiles,['out.json'])
  assert.doesNotMatch(JSON.stringify(history),/file body|original private request/)
})
for(const managed of [false,true])test('single task in '+(managed?'existing agent':'standard workbench')+' improves without installation',async t=>{
  const h=setup(t,{managed})
  assert.equal(h.visible(),true)
  const before=structuredClone(h.service.store.state.experiments)
  assert.equal((await h.call(begin)).maxRounds,1)
  const draft=await h.call(verify(0,{title:'draft',count:0}))
  assert.equal(draft.next,'repair-and-verify')
  assert.equal(draft.checks.find(c=>c.name==='note').passed,false)
  const result=await h.call(verify(1,{title:'draft',count:0,note:'done'}))
  assert.equal(result.bestRevision,1)
  assert.equal(result.next,'return-best')
  assert.deepEqual(result.verification,{structure:'passed',calculation:'not-verified',sources:'not-verified',independentReview:'not-verified'})
  assert.deepEqual(h.service.store.state.experiments,before)
  assert.deepEqual(h.service.store.state.taskRuns,{})
  assert.equal((await h.call(deliver)).bestText,result.bestText)
  assert.doesNotMatch(JSON.stringify(h.service.store.state.taskRefinements),/original private request/)
  assert.equal(h.service.summary().taskRefinements[h.agent.session.id].bestRevision,1)
  assert.doesNotMatch(JSON.stringify(h.service.summary().taskRefinements),/draft|note/)
  await assert.rejects(h.call(verify(2,{})),/stopped/)
})

test('freeze before drafting, reject fake checks, block regressions even when more fields pass',async t=>{
  const h=setup(t)
  await assert.rejects(h.call(verify(0,{})))
  await assert.rejects(h.call({...begin,maxRounds:10}))
  await h.call(begin)
  for(const action of ['create','install','stage','evaluate','start_optimization']){
    await assert.rejects(h.service.execute({action,mode:'optimize'},{agent:h.agent,workbenchCall:true}),/refining the deliverable/)
  }
  await assert.rejects(h.call({action:'begin',answer:{}}),/frozen/)
  const first=verify(0,{title:'must stay'})
  await h.call(first)
  await assert.rejects(h.call(first),/replay/)
  await assert.rejects(h.call({...verify(1,{}),passed:true}))
  h.enable({maxRounds:8})
  const r=await h.call(verify(1,{count:2,note:'different'}))
  assert.equal(r.bestRevision,0)
  assert.equal(r.bestText,first.text)
  assert.equal(r.status,'round-limit')
  await assert.rejects(h.call(verify(2,{title:'late'})))
})

test('bound to original user, current turn, toggle, native root and non-benchmark session',async t=>{
  const h=setup(t,{prefs:null})
  assert.equal(h.visible(),false)
  await assert.rejects(h.call(begin))
  h.enable({})
  await h.call(begin)
  h.events[1].data.content[0].text='replace request'
  await assert.rejects(h.call(inspect),/request/)
  h.turn()
  await assert.rejects(h.call(inspect),/Begin/)
  await h.call(begin)
  h.enable(null)
  await assert.rejects(h.call(inspect))
  h.enable({})
  h.child()
  assert.equal(h.visible(),false)
  await assert.rejects(h.call(begin))
  const bench=setup(t,{benchmark:true})
  assert.equal(bench.visible(),false)
  await assert.rejects(bench.call(begin))
})

test('patience and timeout are independent of the round limit',async t=>{
  const h=setup(t,{prefs:{maxRounds:5,patience:1,timeoutMs:60000}})
  await h.call(begin)
  await h.call(verify(0,{title:'v1'}))
  assert.equal((await h.call(verify(1,{title:'v2'}))).status,'patience')
  h.turn()
  await h.call(begin)
  await h.call(verify(0,{title:'v3'}))
  const state=structuredClone(h.service.store.state)
  Object.values(state.taskRefinements)[0].deadline=Date.now()-1
  h.service.store.save(state)
  assert.equal((await h.call(verify(1,{title:'late'}))).status,'timeout')
  assert.equal((await h.call(deliver)).status,'timeout')
})

const filePlan={action:'begin',files:[{path:'out.json',requiredFields:['title','count']}]}
test('restore actual UTF-8 bytes and reject out-of-band writes after restart',async t=>{
  const h=setup(t)
  const original='{\r\n "title":"报告"\r\n}\r\n'
  await h.call(filePlan)
  fs.writeFileSync(h.file,original)
  await h.call({action:'verify',round:0})
  const next=new CreatorService(h.ctx,{root:h.root,runtime:h.runtime,selfName:'sagemed-harness'})
  let tool
  registerTaskRefinement({register:def=>{tool=def}},next,x=>x,createTaskContext,h.agent)
  const call=args=>tool.execute(args,{agent:h.agent})
  fs.writeFileSync(h.file,'{"count":1}')
  const result=await call({action:'verify',round:1})
  assert.equal(result.bestRevision,0)
  assert.equal(fs.readFileSync(h.file,'utf8'),original)
  assert.equal(h.writes(),1)
  assert.doesNotMatch(JSON.stringify(result),/报告/)
  fs.writeFileSync(h.file,'independent edit')
  await assert.rejects(call(deliver),/changed outside/)
  assert.equal(fs.readFileSync(h.file,'utf8'),'independent edit')
})

test('file checks respect task paths, tool scope and native policy, even on rollback',async t=>{
  const h=setup(t)
  for(const path of ['../outside.txt','/abs.txt','a/../x.md','.git/private.txt','x.exe']){
    await assert.rejects(h.call({action:'begin',files:[{path}]}))
  }
  await assert.rejects(setup(t,{managed:true}).call(filePlan),/file capability/)
  await h.call(filePlan)
  fs.writeFileSync(h.file,'{"title":"first"}')
  fs.linkSync(h.file,h.file+'.link')
  await assert.rejects(h.call({action:'verify',round:0}),/hard link/)
  fs.unlinkSync(h.file+'.link')
  await h.call({action:'verify',round:0})
  fs.writeFileSync(h.file,'{}')
  h.readOnly()
  await assert.rejects(h.call({action:'verify',round:1}),/read-only/)
  assert.equal((await h.call(inspect)).status,'restore-pending')
  assert.equal(h.writes(),0)
})

test('open writing carries no claim of correctness and literal omissions can be repaired',async t=>{
  const h=setup(t)
  await h.call({action:'begin',answer:{}})
  const result=await h.call({action:'verify',round:0,text:'First draft.'})
  assert.equal(result.verification.structure,'not-verified')
  assert.equal(result.next,'review-and-verify')
  assert.equal((await h.call(reviewed)).bestText,'First draft.')
  h.turn()
  assert.deepEqual(h.service.summary().taskRefinements,{})
  await h.call({action:'begin',answer:{requiredText:['Limitations']}})
  const first=await h.call({action:'verify',round:0,text:'Overview'})
  assert.equal(first.next,'repair-and-verify')
  const next=await h.call({action:'verify',round:1,text:'Overview. Limitations: small sample.'})
  assert.equal(next.bestRevision,1)
  assert.equal(next.verification.structure,'passed')
})

test('empty, missing and nonfinite JSON fields never count as passing',async t=>{
  const h=setup(t)
  await h.call(begin)
  const r=await h.call({action:'verify',round:0,text:'{"title":" ","count":1e999,"note":[]}'})
  assert.equal(r.passed,1)
  assert.equal(r.verification.structure,'incomplete')
  const done=await h.call(verify(1,{title:'A',count:0,note:false}))
  assert.equal(done.verification.structure,'passed')
})

test('mixed text and file repairs keep a strict improvement and restore all best files on regression',async t=>{
  const h=setup(t,{prefs:{maxRounds:2}})
  const other=path.join(path.dirname(h.file),'notes.md')
  await h.call({...filePlan,answer:{requiredText:['Summary','Caveats']},files:[...filePlan.files,{path:'notes.md',requiredText:['Methods']}]})
  fs.writeFileSync(h.file,'{"title":"one"}')
  fs.writeFileSync(other,'Methods')
  await h.call({action:'verify',round:0,text:'Summary'})
  fs.writeFileSync(h.file,'{"title":"one","count":3}')
  const best=await h.call({action:'verify',round:1,text:'Summary'})
  assert.equal(best.bestRevision,1)
  fs.writeFileSync(h.file,'{"title":"one","count":4}')
  fs.writeFileSync(other,'Background')
  const done=await h.call({action:'verify',round:2,text:'Summary. Caveats.'})
  assert.equal(done.bestText,'Summary')
  assert.equal(done.bestRevision,1)
  assert.equal(h.writes(),2)
  assert.equal(fs.readFileSync(h.file,'utf8'),'{"title":"one","count":3}')
  assert.equal(fs.readFileSync(other,'utf8'),'Methods')
  assert.deepEqual((await h.call(deliver)).files,best.files)
  assert.equal(h.writes(),2)
})

test('corrupt snapshot never becomes a deliverable',async t=>{
  const h=setup(t)
  await h.call(begin)
  await h.call(verify(0,{title:'draft'}))
  const state=structuredClone(h.service.store.state)
  Object.values(state.taskRefinements)[0].best.text='modified'
  h.service.store.save(state)
  await assert.rejects(h.call(deliver),/snapshot changed/)
})

test('a completed native turn cannot veto a later ordinary creator call',async t=>{
  const h=setup(t)
  await h.call(begin)
  h.boundary.openTurnStartSeq=null
  const normal=await h.service.execute({action:'create',mode:'build',spec:{name:'Ordinary',instructions:'Return ok.',tools:[]}},{agent:h.agent})
  assert.equal(normal.mode,'build')
  await assert.rejects(h.call(inspect),{code:'NATIVE_TASK_IDENTITY_UNAVAILABLE'})
})

test('before the draft there is no measured round',async t=>{
  const h=setup(t)
  assert.equal((await h.call(begin)).round,null)
  assert.equal((await h.call(inspect)).round,null)
  assert.equal((await h.call(verify(0,{title:'draft'}))).round,0)
})

for(const mixed of [false,true])test('nonempty files alone do not verify structure, mixed='+mixed,async t=>{
  const h=setup(t)
  await h.call({action:'begin',files:[{path:'out.json'}],...(mixed?{answer:{}}:{})})
  fs.writeFileSync(h.file,'x')
  const result=await h.call({action:'verify',round:0,...(mixed?{text:'answer'}:{})})
  assert.equal(result.next,'review-and-verify')
  assert.equal((await h.call(reviewed)).status,'no-criteria')
  assert.equal(result.verification.structure,'not-verified')
  assert.equal((await h.call(deliver)).verification.structure,'not-verified')
})

test('Windows drive casing is equivalent but resolving to another file is not',async t=>{
  const h=setup(t)
  await h.call(filePlan)
  fs.writeFileSync(h.file,'{"title":"valid","count":0}')
  h.ctx.fs.processPath=async p=>p+'.other'
  await assert.rejects(h.call({action:'verify',round:0}),/path changed/)
  h.ctx.fs.processPath=async p=>process.platform==='win32'?p[0].toLowerCase()+p.slice(1):p
  assert.equal((await h.call({action:'verify',round:0})).next,'review-and-verify')
  assert.equal((await h.call(reviewed)).status,'structure-passed')
})

test('managed failed, rejected and quarantined presets cannot refine',async t=>{
  const h=setup(t,{managed:true})
  for(const change of [{status:'rejected'},{status:'failed'},{status:'ready',quarantine:true}]){
    const saved=h.service.store.get('saved')
    Object.assign(saved.versions[0],change,{critic:{status:'passed'}})
    h.service.store.put(saved)
    assert.equal(h.visible(),false)
    await assert.rejects(h.call(begin))
  }
})

for(const sameTurn of [true,false])test('disabled toggle permits pending rollback only for the original turn, same='+sameTurn,async t=>{
  const h=setup(t)
  await h.call(filePlan)
  fs.writeFileSync(h.file,'{"title":"first"}')
  await h.call({action:'verify',round:0})
  fs.writeFileSync(h.file,'{}')
  const write=h.ctx.fs.writeText
  h.ctx.fs.writeText=async()=>{throw new Error('write interrupted')}
  await assert.rejects(h.call({action:'verify',round:1}),/write interrupted/)
  h.enable(null)
  if(!sameTurn)h.turn()
  h.ctx.fs.writeText=write
  assert.equal(h.visible(),sameTurn)
  for(const args of [begin,inspect,verify(2,{}),{...deliver,text:'replace'}])await assert.rejects(h.call(args))
  if(sameTurn){
    const result=await h.call(deliver)
    assert.equal(result.bestRevision,0)
    assert.equal(fs.readFileSync(h.file,'utf8'),'{"title":"first"}')
  }
  assert.equal(h.visible(),false)
  await assert.rejects(h.call(deliver))
  assert.equal(h.writes(),sameTurn?1:0)
})

const conversion = {field:'converted',operation:'product',inputs:[2.5,1000]}
test('isolated calculation repairs a wrong conversion and separates dimension receipts',async t=>{
  const h=setup(t,{managed:true})
  const spec={action:'begin',answer:{calculations:[conversion,{field:'rate',operation:'percent',inputs:[1,3],tolerance:0.005}]}}
  await h.call(spec)
  await assert.rejects(h.call({...spec,answer:{calculations:[conversion]}}),/frozen/)
  const draft=await h.call(verify(0,{converted:250,rate:33.33}))
  assert.equal(draft.verification.calculation,'incomplete')
  assert.equal(draft.verification.structure,'not-verified')
  assert.equal(draft.checks[1].expected,2500)
  assert.equal(draft.checks[2].passed,true)
  const ok=await h.call(verify(1,{converted:2500,rate:33.33}))
  assert.equal(ok.status,'checks-passed')
  assert.equal(ok.verification.calculation,'passed')
  assert.equal(ok.total,1)
  assert.equal(ok.bestRevision,1)
})

test('raw file columns are bound to the original bytes, and numeric regression restores the better table',async t=>{
  const h=setup(t)
  const file=path.join(path.dirname(h.file),'rows.csv')
  const rows='name,value\na,20\nb,30\n'
  fs.writeFileSync(file,rows)
  const column={inputFile:'rows.csv',column:'value'}
  await h.call({action:'begin',files:[{path:'out.json',requiredFields:['title'],calculations:[
    {...column,operation:'count',field:'n'},{...column,operation:'sum',field:'total'},{...column,operation:'mean',field:'avg'}]}]})
  const draft='{"n":2,"total":50,"avg":5}'
  fs.writeFileSync(h.file,draft)
  const result=await h.call({action:'verify',round:0})
  assert.deepEqual(result.checks.slice(-3).map(c=>c.passed),[true,true,false])
  fs.writeFileSync(file,rows+'c,100\n')
  await assert.rejects(h.call({action:'verify',round:1}),/inputs changed/)
  fs.writeFileSync(file,rows)
  fs.writeFileSync(h.file,'{"n":200,"total":50,"avg":25,"title":"ok"}')
  const rollback=await h.call({action:'verify',round:1})
  assert.equal(rollback.bestRevision,0)
  assert.equal(fs.readFileSync(h.file,'utf8'),draft)
  assert.equal(rollback.verification.calculation,'incomplete')
  assert.doesNotMatch(JSON.stringify(h.service.store.state.taskRefinements),/name,value/)
})

test('calculation contracts reject scripts, unsafe inputs, invalid tolerances and claimed verdicts',async t=>{
  const h=setup(t)
  for(const change of [{operation:'eval'},{inputs:[1,'2']},{tolerance:-1},{tolerance:Infinity},{expected:2500},{passed:true},
    {inputs:undefined,inputFile:'../file.csv',column:'amount'},{inputs:undefined,inputFile:'out.json',column:'amount'}]){
    await assert.rejects(h.call({action:'begin',files:[{path:'out.json',calculations:[{...conversion,...change}]}]}))
  }
  await h.call({action:'begin',answer:{calculations:[{field:'x',operation:'ratio',inputs:[1,0]}]}})
  const invalid=await h.call(verify(0,{x:0}))
  assert.equal(invalid.verification.calculation,'not-verified')
  assert.equal(invalid.next,'repair-and-verify')
})

function settle(h,name,body,opts={}){
  const callId='c'+h.events.length
  const add=(type,data,extra={})=>h.events.push({seq:h.events.length,type,data,...extra})
  add('tool/call',{callId,name,arguments:{query:'PMID:99999'}})
  const message={toolCallId:callId,isError:opts.error,content:[{type:'text',text:typeof body==='string'?body:JSON.stringify(body)}]}
  add('tool/result',{message,meta:opts.meta},opts.replace?{surfaceOp:{op:'replace'}}:{})
  if(opts.duplicate)add('tool/result',{message})
}
const http=json=>({ok:true,status:200,finalUrl:'https://example.org/PMID:99999',json})
test('only successful tool result bodies in the current native turn support exact identifiers',async t=>{
  const h=setup(t)
  settle(h,'web_fetch','PMID:99999')
  h.turn()
  settle(h,'med_http_query',http({pmid:12345,query:'PMID:99999',privateNote:'hidden receipt text'}))
  settle(h,'web_fetch','NCT12345678 VCV000000123.2')
  settle(h,'mcp__demo__details',{result:'P12345'})
  settle(h,'med_http_query',{...http('PMID:99999'),status:404})
  settle(h,'med_http_query',http({ok:false,result:'PMID:99999'}))
  settle(h,'web_fetch','challenge recaptcha PMID:99999')
  settle(h,'web_fetch','PMID:99999',{meta:{ok:false}})
  settle(h,'web_fetch','PMID:99999',{replace:true})
  settle(h,'web_fetch','PMID:99999',{duplicate:true})
  settle(h,'mcp__demo__details','PMID:99999',{error:true})
  settle(h,'med_calc','PMID:99999')
  const valid='PMID: 12345 NCT12345678 VCV000000123.2 P12345'
  await h.call({action:'begin',answer:{requiredIds:['PMID:12345','VCV000000123.2']}})
  const draft=await h.call({action:'verify',round:0,text:valid+' PMID:99999 VCV000000123.3 PMID:123456'})
  assert.equal(draft.verification.sources,'incomplete')
  assert.deepEqual(draft.checks.at(-1).matches.filter(m=>!m.receipt).map(m=>m.id),['PMID:99999','VCV000000123.3','PMID:123456'])
  const ok=await h.call({action:'verify',round:1,text:valid})
  assert.equal(ok.verification.sources,'passed')
  assert.equal(ok.bestRevision,1)
  assert.doesNotMatch(JSON.stringify(h.service.store.state.taskRefinements),/hidden receipt text/)
})

test('removing a required citation cannot improve the retained draft',async t=>{
  const h=setup(t)
  settle(h,'web_fetch','PMID:12345')
  await h.call({action:'begin',answer:{requiredIds:['PMID:12345'],requiredText:['heading']}})
  await h.call({action:'verify',round:0,text:'PMID:12345'})
  const result=await h.call({action:'verify',round:1,text:'heading'})
  assert.equal(result.bestRevision,0)
  assert.equal(result.latest.checks.at(-1).passed,false)
})

const writing={action:'begin',answer:{requiredText:['title']},reviewCriteria:['States the limitation','Keeps the scope clear']}
function reviewer(h,fn){
  const calls=[]
  h.ctx.approval={request:async event=>{assert.equal(event.toolName,'med_task_refine');return 'allowed-once'}}
  h.runtime.freezeModel=async()=>({fingerprint:'model-A'})
  h.runtime.run=async options=>{
    calls.push(options)
    const run={status:'completed',requestFingerprint:'model-A',usage:{requests:1},toolCalls:[],
      evidence:{presetId:REVIEWER_ID,readOnlyReview:true,modelVerified:true,toolSetFrozen:true,toolSet:[]},output:'[true,true]'}
    return fn ? fn(run,calls.length) : run
  }
  return calls
}

test('review is optional, isolated and only runs after deterministic checks pass',async t=>{
  const h=setup(t)
  const calls=reviewer(h)
  await h.call(writing)
  const draft=await h.call({action:'verify',round:0,text:'missing heading'})
  assert.equal(calls.length,0)
  assert.equal(draft.verification.independentReview,'not-verified')
  const ok=await h.call({action:'verify',round:1,text:'title with limitation'})
  assert.equal(calls.length,1)
  assert.equal(calls[0].readOnlyReview,true)
  assert.equal(calls[0].presetId,REVIEWER_ID)
  assert.equal(calls[0].runtime.budget.maxModelCalls,1)
  assert.doesNotMatch(calls[0].prompt,/original private request/)
  assert.equal(ok.verification.independentReview,'passed')
  assert.equal(ok.checks.at(-1).evidenceLevel,'model-reviewed-not-deterministic')
  assert.equal(ok.status,'checks-passed')
})
test('unapproved review never dispatches or claims success',async t=>{
  const h=setup(t)
  const calls=reviewer(h)
  h.ctx.approval.request=async()=> 'denied'
  await h.call(writing)
  const result=await h.call({action:'verify',round:0,text:'title'})
  assert.equal(calls.length,0)
  assert.equal(result.status,'review-unavailable')
  assert.equal(result.verification.independentReview,'not-verified')
})
test('review cannot override failed calculations or regressions',async t=>{
  const h=setup(t)
  const calls=reviewer(h,run=>({...run,output:'[true,false]'}))
  await h.call({...writing,answer:{calculations:[conversion]}})
  const draft=await h.call(verify(0,{converted:2500}))
  assert.equal(draft.verification.independentReview,'incomplete')
  const result=await h.call(verify(1,{converted:250}))
  assert.equal(calls.length,1)
  assert.equal(result.bestRevision,0)
  assert.equal(result.latest.checks.at(-1).unverified,true)
})
test('malformed, tool-using, drifted and interrupted reviews are never accepted or replayed',async t=>{
  for(const change of [{output:'[true]'},{output:'[true,"yes"]'},{toolCalls:[{}]},{requestFingerprint:'model-B'},null]){
    const h=setup(t)
    const calls=reviewer(h,run=>{
      assert.equal(Object.values(h.service.store.state.taskRefinements)[0].stop,'review-interrupted')
      if(!change)throw new Error('lost reply')
      return {...run,...change}
    })
    await h.call(writing)
    const result=await h.call({action:'verify',round:0,text:'title'})
    assert.equal(result.verification.independentReview,'not-verified')
    await assert.rejects(h.call({action:'verify',round:1,text:'title'}),/stopped/)
    assert.equal(calls.length,1)
  }
})

test('escaped JSON citations, accession suffixes and uncertain settlements cannot bypass source checks',async t=>{
  const h=setup(t)
  settle(h,'med_http_query',http('<PMID Version="1">12345</PMID> P12345'))
  settle(h,'web_fetch','PMID:99999',{meta:{dispatchDisposition:'outcome-unknown'}})
  await h.call({action:'begin',answer:{verifySources:true}})
  const draft=await h.call({action:'verify',round:0,text:'{"pmid":12345,"extra":"P12345-2 \\u0050MID:99999"}'})
  assert.equal(draft.verification.sources,'incomplete')
  assert.deepEqual(draft.checks.at(-1).matches.filter(m=>!m.receipt).map(m=>m.id),['P12345-2','PMID:99999'])
  const ok=await h.call(verify(1,{pmid:12345,entry:'P12345'}))
  assert.equal(ok.verification.sources,'passed')
})

test('scope change while awaiting approval blocks model dispatch',async t=>{
  const h=setup(t)
  const calls=reviewer(h)
  h.ctx.approval.request=async()=>{h.turn();return 'allowed-once'}
  await h.call(writing)
  await assert.rejects(h.call({action:'verify',round:0,text:'title'}),/scope changed/)
  assert.equal(calls.length,0)
})

test('model interruption leaves a terminal receipt before dispatch and a recoverable best file',async t=>{
  const h=setup(t)
  const calls=reviewer(h,run=>{h.enable(null);return run})
  await h.call({action:'begin',files:[{path:'out.json',requiredFields:['title']}],reviewCriteria:['Scope stated']})
  fs.writeFileSync(h.file,'{"title":"draft"}')
  await assert.rejects(h.call({action:'verify',round:0}),/scope changed/)
  h.enable({})
  const interrupted=await h.call(inspect)
  assert.equal(interrupted.status,'review-interrupted')
  assert.equal(interrupted.verification.independentReview,'not-verified')
  await assert.rejects(h.call({action:'verify',round:0}),/stopped/)
  assert.equal(calls.length,1)
  assert.equal((await h.call(deliver)).files[0].path,'out.json')
})

test('submitting identical writing does not resample the reviewer to force a pass',async t=>{
  const h=setup(t)
  const calls=reviewer(h,(run,n)=>n===1?{...run,output:'[false,true]'}:run)
  await h.call(writing)
  await h.call({action:'verify',round:0,text:'title'})
  const repeated=await h.call({action:'verify',round:1,text:'title'})
  assert.equal(calls.length,1)
  assert.equal(repeated.verification.independentReview,'incomplete')
  assert.equal(repeated.bestRevision,0)
})

const traceIds={action:'begin',answer:{verifySources:true}}
test('zero hits, request echoes and diagnostics cannot substantiate a citation',async t=>{
  const h=setup(t)
  settle(h,'med_http_query',http({esearchresult:{count:'0',idlist:[],
    errorlist:{phrasesnotfound:['PMID:99999999']},description:'PMID:99999998'}}))
  settle(h,'med_http_query',http({esearchresult:{count:'1',idlist:[],summary:'PMID:99999997'}}))
  settle(h,'mcp__demo__search',{requestedId:'NCT99999999',uri:'https://pubmed.ncbi.nlm.nih.gov/88888888/',
    search:'VCV000000999.1',results:[]})
  const keys=['errorlist','phrasesnotfound','warninglist','warnings','fieldsnotfound','not_found','missing','requested_id',
    'href','endpoint','search_terms','terms','filter','parameters','args','inputs','requestHeaders','queryTranslation']
  const fake=keys.map((_,i)=>'PMID:'+(80000000+i))
  settle(h,'mcp__demo__search',{...Object.fromEntries(keys.map((key,i)=>[key,[fake[i]]])),results:[{pmid:12345}]})
  await h.call(traceIds)
  const bad=await h.call({action:'verify',round:0,text:['PMID:12345 PMID:99999999 PMID:99999998 PMID:99999997 NCT99999999 PMID:88888888 VCV000000999.1',...fake].join(' ')})
  assert.deepEqual(bad.checks.at(-1).matches.filter(m=>m.receipt).map(m=>m.id),['PMID:12345'])
  assert.equal(bad.verification.sources,'incomplete')
  assert.equal((await h.call(verify(1,{pmid:12345}))).verification.sources,'passed')
})

test('TNM labels, HTML scripts and CSS colors do not obscure real accession numbers',async t=>{
  const h=setup(t)
  const noise=Array.from({length:135},(_,i)=>'P'+String(10000+i)).join(' ')
  const colors=Array.from({length:135},(_,i)=>'#A0A'+String(100+i)).join(' ')
  settle(h,'web_fetch','<STYLE type="text/css">'+colors+'</STYLE><script>'+noise+'</script><body>PMID:38123456 NCT04123456 P12345</body>')
  await h.call(traceIds)
  const answer='<style>'+colors+'</style><script>'+noise+'</script>Stage T2N0M0 and T3N1M0 #F0F0F0 #e0e0e0 a0a0a0 PMID:38123456 NCT04123456 P12345'
  const result=await h.call({action:'verify',round:0,text:answer})
  assert.equal(result.verification.sources,'passed')
  assert.deepEqual(result.checks.at(-1).matches.map(m=>m.id),['PMID:38123456','NCT04123456','P12345'])
})

test('negative findings and Query summary remain evidence while error messages do not',async t=>{
  const h=setup(t)
  settle(h,'web_fetch','PMID: 38123456 (NCT04123456): a significant difference was not found in this subgroup.')
  settle(h,'web_fetch','Query summary for topic: PMID: 39000001')
  for(const text of ['404 Not Found','error: missing','No matching records','Query:','Request:','Not found:'])
    settle(h,'web_fetch',text+' PMID:99999')
  settle(h,'web_fetch','PMID:99999 not found')
  await h.call(traceIds)
  const answer='PMID:38123456 NCT04123456 PMID:39000001'
  const result=await h.call({action:'verify',round:0,text:answer+' PMID:99999'})
  assert.deepEqual(result.checks.at(-1).matches.filter(m=>!m.receipt).map(m=>m.id),['PMID:99999'])
  assert.equal((await h.call({action:'verify',round:1,text:answer})).verification.sources,'passed')
})

test('a malformed JSON file cannot mask an unrelated arithmetic error or valid file',async t=>{
  const h=setup(t)
  const dir=path.dirname(h.file)
  const targets=[conversion]
  for(const [file,data] of [['bad.json','[{'],['ok.json','[{"x":2}]'],['table.csv','x,y\n2,3'],['table.tsv','x\ty\n2\t3']]){
    fs.writeFileSync(path.join(dir,file),data)
    targets.push({field:file,inputFile:file,column:'x',operation:'sum'})
  }
  await h.call({action:'begin',answer:{calculations:targets}})
  const draft=await h.call(verify(0,{converted:250,'bad.json':2,'ok.json':2,'table.csv':2,'table.tsv':2}))
  assert.equal(draft.verification.calculation,'incomplete')
  const checks=draft.checks.slice(1)
  assert.equal(checks[0].expected,2500)
  assert.equal(checks[0].passed,false)
  assert.equal(checks[1].unverified,true)
  assert.deepEqual(checks.slice(2).map(c=>c.passed),[true,true,true])
})

test('JSON delivery checks nested PMID fields, arrays and escaped strings',async t=>{
  const h=setup(t)
  settle(h,'med_http_query',http({pmid:12345}))
  await h.call(traceIds)
  const draft=await h.call(verify(0,{pmid:12345,other_pmid:99999,pmids:[12345,'77777'],nested:[{source_PMIDs:['66666','PMID:55555']}]}))
  assert.equal(draft.verification.sources,'incomplete')
  assert.deepEqual(draft.checks.at(-1).matches.filter(m=>!m.receipt).map(m=>m.id).sort(),
    ['PMID:55555','PMID:66666','PMID:77777','PMID:99999'])
})

for(const change of ['turn','toggle','request'])test('stale approval skips model setup and review directory after '+change+' change',async t=>{
  const h=setup(t)
  const calls=reviewer(h)
  let freezes=0
  h.runtime.freezeModel=async()=>{freezes++;return {fingerprint:'model-A'}}
  h.ctx.approval.request=async()=>{
    if(change==='turn')h.turn()
    if(change==='toggle')h.enable(null)
    if(change==='request')h.events[1].data.content[0].text='new request'
    return 'allowed-once'
  }
  await h.call(writing)
  await assert.rejects(h.call({action:'verify',round:0,text:'title'}),/scope changed|request changed/)
  assert.equal(calls.length,0)
  assert.equal(freezes,0)
  assert.equal(fs.existsSync(path.join(h.root,'reviews')),false)
})

test('multiple MCP text blocks keep request fields separate from returned records',async t=>{
  const h=setup(t)
  settle(h,'mcp__demo__records',{requested_id:'PMID:12345',results:[]})
  h.events.at(-1).data.message.content.push({type:'text',text:JSON.stringify({records:[{pmid:55555}]})})
  await h.call(traceIds)
  const result=await h.call(verify(0,{pmids:[12345,55555],query:'NCT12345678'}))
  assert.deepEqual(result.checks.at(-1).matches.map(m=>Boolean(m.receipt)),[false,true,false])
})

test('a scope change during model preparation creates no review workspace',async t=>{
  const h=setup(t)
  const calls=reviewer(h)
  h.runtime.freezeModel=async()=>{h.turn();return {fingerprint:'model-A'}}
  await h.call(writing)
  await assert.rejects(h.call({action:'verify',round:0,text:'title'}),/scope changed/)
  assert.equal(calls.length,0)
  assert.equal(fs.existsSync(path.join(h.root,'reviews')),false)
})

test('unclosed script and style mentions cannot hide later citations',async t=>{
  for(const tag of ['script','STYLE']){
    const h=setup(t)
    settle(h,'web_fetch','PMID:12345')
    await h.call(traceIds)
    const suffix=tag==='script'?'':'<STYLE type="text/css">PMID:88888</style>'
    const text='Based on PMID:12345. Avoid raw <'+tag+'> tags. PMID:99999 and NCT99999999.'+suffix
    const draft=await h.call({action:'verify',round:0,text})
    assert.equal(draft.verification.sources,'incomplete',tag)
    assert.deepEqual(draft.checks.at(-1).matches.filter(m=>!m.receipt).map(m=>m.id),['PMID:99999','NCT99999999'])
    const fixed=await h.call({action:'verify',round:1,text:'<'+tag+'>PMID:88888</'+tag+'> Based on PMID:12345.'})
    assert.equal(fixed.verification.sources,'passed')
  }
})

test('camelCase PMID fields check scalar and array values without treating arbitrary numbers as citations',async t=>{
  const h=setup(t)
  settle(h,'med_http_query',http({pmid:12345}))
  await h.call(traceIds)
  const draft=await h.call(verify(0,{pmid:12345,sourcePmid:99999,citedPmids:[12345,77777],
    nested:{primaryPMID:'66666',relatedPMIDs:['55555']},count:98765}))
  assert.equal(draft.verification.sources,'incomplete')
  assert.deepEqual(draft.checks.at(-1).matches.filter(m=>!m.receipt).map(m=>m.id),
    ['PMID:99999','PMID:77777','PMID:66666','PMID:55555'])
  settle(h,'mcp__demo__records',{sourcePmid:99999,citedPmids:[77777]})
  const fixed=await h.call(verify(1,{sourcePmid:99999,citedPmids:[12345,77777],count:98765}))
  assert.equal(fixed.verification.sources,'passed')
})

test('deadline aborts only the original native turn during idle search and ends without delivery',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()})
  const h=setup(t,{prefs:{timeoutMs:60000}})
  const cancellations=[]
  h.agent.cancel=(...args)=>cancellations.push(args)
  await h.call(begin)
  t.mock.timers.tick(59999)
  assert.equal(cancellations.length,0)
  await h.call(inspect)
  t.mock.timers.tick(1)
  assert.equal(cancellations.length,1)
  assert.equal(cancellations[0][0].kind,'hook')
  assert.deepEqual(cancellations[0][1],{keepInbox:true})
  assert.equal(h.service.summary().taskRefinements[h.agent.session.id].status,'timeout')
  for (const action of [verify(0,{}),deliver,inspect]) {
    const r=await h.call(action)
    assert.equal(r.status,'timeout')
    assert.equal(r.next,'stop-without-revision')
    assert.equal(r.bestRevision,null)
    assert.equal(r.bestText,undefined)
    assert.equal(r.verification.structure,'not-verified')
    assert.match(r.message,/Do not call deliver/)
  }
  await assert.rejects(h.call({...deliver,text:'fake'}),/Unexpected/)
  t.mock.timers.tick(100000)
  assert.equal(cancellations.length,1)
  assert.equal(h.service.refinementTimers.size,0)
})

test('a stale, disabled, unlimited or finished turn cannot cancel later work',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()})
  let cancelled=0
  for (const change of ['turn','end','request','off','done','unlimited','root']) {
    const h=setup(t,{prefs:{timeoutMs:change==='unlimited'?null:60000}})
    h.agent.cancel=()=>cancelled++
    let listener
    h.agent.ctx={on:(_,fn)=>{listener=fn;return ()=>{listener=null}}}
    await h.call(begin)
    if(change==='turn') h.turn()
    if(change==='request') h.events[1].data.content[0].text='changed'
    if(change==='end') listener(h.agent.session,{type:'turn/end'})
    if(change==='root') h.ctx.agents.roots=()=>[]
    if(change==='off') h.enable(null)
    if(change==='done') {
      await h.call(verify(0,{title:'t',count:1,note:'x'}))
      assert.equal(h.service.refinementTimers.size,1)
      await h.call(reviewed)
    }
    if(['off','done','end','unlimited'].includes(change)) assert.equal(h.service.refinementTimers.size,0)
    t.mock.timers.tick(60001)
    assert.equal(cancelled,0,change)
    assert.equal(h.service.refinementTimers.size,0)
  }
})

test('invalid JSON remains a failed draft with precise guidance, timeout retains measured bytes',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()})
  const h=setup(t,{prefs:{timeoutMs:60000}})
  let cancelled=0
  h.agent.cancel=()=>cancelled++
  await h.call(begin)
  const text='{"title":"t","count":0,"note":"x"}\nextra commentary'
  const r=await h.call({action:'verify',round:0,text})
  assert.equal(r.verification.structure,'incomplete')
  assert.match(r.formatHint,/JSON object/)
  assert.equal(r.checks[1].reason,'invalid-json')
  t.mock.timers.tick(60001)
  assert.equal(cancelled,1)
  const kept=await h.call(deliver)
  assert.equal(kept.status,'timeout')
  assert.equal(kept.bestText,text)
  assert.equal(kept.bestRevision,0)
})

test('PubMed ESummary needs the NCBI request, complete matching article and returned uid',async t=>{
  const h=setup(t)
  let id=12000
  const url='https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id='
  const add=(change=()=>{},redirect=false,options={})=>{
    const uid=String(++id)
    const item={uid,title:'sample',articleids:[{idtype:'pubmed',value:uid}]}
    const result={uids:[uid],[uid]:item}
    const body={...http({header:{type:'esummary'},result}),finalUrl:url+uid}
    change(body,item,result)
    settle(h,'med_http_query',body)
    h.events.at(-2).data.arguments=JSON.stringify({url:redirect?url+'1':body.finalUrl,...options})
  }
  add()
  add(undefined,false,{method:'GET'})
  for(const options of [{method:'POST'},{method:'POST',bodyText:'db=clinvar&id=12004'},
    {body:{db:'clinvar'}},{method:'GET',bodyText:''},{method:'PUT'},{method:null}])add(undefined,false,options)
  add(b=>b.finalUrl=b.finalUrl.replace('pubmed','clinvar'))
  add(b=>b.finalUrl=b.finalUrl.replace('.gov/','.gov.example.org/'))
  add(b=>b.finalUrl+='&db=other')
  add(b=>b.finalUrl=url+'1')
  add(undefined,true)
  add(b=>b.json.header.type='esearch')
  add((b,item,r)=>r.uids=[])
  add((b,item)=>item.uid='999')
  add((b,item)=>item.articleids[0].value='999')
  add((b,item)=>item.error='missing')
  add(b=>b.truncated=true)
  add(b=>b.json.result.count=0)
  settle(h,'med_http_query',http({uid:String(++id)}))
  await h.call(traceIds)
  const r=await h.call(verify(0,{pmids:Array.from({length:id-12000},(_,i)=>12001+i)}))
  const matches=r.checks.at(-1).matches
  assert.equal(matches.length,id-12000)
  assert.deepEqual(matches.filter(m=>m.receipt).map(m=>m.id),['PMID:12001','PMID:12002'])
})

test('requiredIds distinguishes a mandatory labelled PMID from the numeric output field',async t=>{
  const h=setup(t)
  const answer={requiredFields:['pmid'],verifySources:true}
  await assert.rejects(h.call({action:'begin',answer:{...answer,requiredIds:['12345']}}),/PMID:<digits>.*omit requiredIds/)
  await h.call({action:'begin',answer})
  settle(h,'med_http_query',http({pmid:12345}))
  const initial=await h.call(verify(0,{pmid:12345}))
  assert.equal(initial.next,'review-and-verify')
  const r=await h.call(reviewed)
  assert.equal(r.status,'checks-passed')
  assert.equal(r.verification.sources,'passed')
  assert.equal(r.bestText,'{"pmid":12345}')
})

function nativeDeadline(t) {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()})
  const h=setup(t,{prefs:{timeoutMs:60000}})
  const controller=new AbortController()
  const cancellations=[]
  h.agent.cancel=(cause,options)=>{
    cancellations.push({cause,options})
    controller.abort(cause)
  }
  const row=()=>Object.values(h.service.store.state.taskRefinements)[0]
  return {...h,row,cancellations,controller,callFresh:h.call,call:args=>h.call(args,controller.signal)}
}

for(const action of [inspect,verify(1,{title:'late'}),deliver])test('deadline at entry with synchronous native abort: '+action.action,async t=>{
  const h=nativeDeadline(t)
  await h.call(begin)
  await h.call(verify(0,{title:'first'}))
  t.mock.timers.setTime(h.row().deadline)
  const r=await h.call(action)
  assert.equal(r.status,'timeout')
  assert.equal(r.next,'return-best')
  assert.equal(r.bestRevision,0)
  assert.equal(r.bestText,'{"title":"first"}')
  assert.equal(h.row().revisions.length,1)
  assert.equal(h.cancellations.length,action===deliver?0:1)
  assert.equal(h.service.refinementTimers.size,0)
})

test('delivery finishes file validation at deadline without masking external edits',async t=>{
  const h=nativeDeadline(t)
  await h.call(filePlan)
  fs.writeFileSync(h.file,'{"title":"first"}')
  await h.call({action:'verify',round:0})
  const resolve=h.ctx.workingDirectory.ensure
  h.ctx.workingDirectory.ensure=async()=>{t.mock.timers.tick(60000);return resolve()}
  fs.writeFileSync(h.file,'changed outside')
  await assert.rejects(h.call(deliver),/changed outside/)
  assert.equal(h.row().stop,'timeout')
  assert.equal(h.cancellations.length,0)
  assert.equal(h.writes(),0)
})

async function interruptFileReview(t,phase='run') {
  const h=nativeDeadline(t)
  const calls=reviewer(h,(run,n)=>{
    if(n===1)return {...run,output:'[true,false]'}
    assert.equal(phase,'run')
    t.mock.timers.tick(60001)
    h.controller.signal.throwIfAborted()
    return run
  })
  await h.call({...writing,files:[{path:'out.json',requiredFields:['title']}]})
  fs.writeFileSync(h.file,'{"title":"retained"}')
  await h.call({action:'verify',round:0,text:'title original'})
  fs.writeFileSync(h.file,'{"title":"candidate"}')
  if(phase==='approval')h.ctx.approval.request=async()=>{
    t.mock.timers.tick(60001)
    h.controller.signal.throwIfAborted()
    return 'allowed-once'
  }
  const r=await h.call({action:'verify',round:1,text:'title candidate'})
  assert.equal(calls.length,phase==='run'?2:1)
  assert.equal(h.cancellations.length,1)
  assert.equal(h.cancellations[0].cause.kind,'hook')
  assert.deepEqual(h.cancellations[0].options,{keepInbox:true})
  assert.equal(h.row().stop,'timeout')
  assert.equal(h.row().restorePending,true)
  assert.equal(r.status,'restore-pending')
  assert.equal(r.bestRevision,0)
  assert.equal(h.service.refinementTimers.size,0)
  assert.equal(h.writes(),0)
  return h
}

test('interrupted review survives turn end and restart, restores only files after explicit approval',async t=>{
  const h=await interruptFileReview(t)
  h.turn()
  h.service.store.close()
  const service=new CreatorService(h.ctx,{root:h.root,runtime:h.runtime,selfName:'sagemed-harness'})
  t.after(()=>service.store.close())
  let tool
  registerTaskRefinement({register:def=>{tool=def}},service,x=>x,createTaskContext,h.agent)
  const call=args=>tool.execute(args,{agent:h.agent,signal:new AbortController().signal})
  assert.equal(service.summary().taskRefinements[h.agent.session.id].status,'restore-pending')
  for(const args of [begin,inspect,verify(0,{}),{...deliver,text:'override'}])await assert.rejects(call(args))
  h.ctx.approval.request=async()=> 'denied'
  await assert.rejects(call(deliver),/denied/)
  assert.equal(h.writes(),0)
  h.ctx.approval.request=async event=>{
    assert.equal(event.toolName,'med_task_refine')
    assert.match(event.reason,/out.json/)
    return 'allowed-once'
  }
  assert.deepEqual(await call(deliver),{status:'restored',turn:1,next:'begin'})
  assert.equal(h.writes(),1)
  assert.equal(fs.readFileSync(h.file,'utf8'),'{"title":"retained"}')
  await assert.rejects(call(deliver),/Begin/)
  assert.equal((await call(begin)).turn,2)
})

test('deadline also protects files while awaiting approval and preserves recovery on changed scope or bytes',async t=>{
  const h=await interruptFileReview(t,'approval')
  h.turn()
  const call=()=>h.callFresh(deliver)
  const cwd=await h.ctx.workingDirectory.ensure()
  h.ctx.approval.request=async()=>{h.ctx.workingDirectory.ensure=async()=>h.root;return 'allowed-once'}
  await assert.rejects(call(),/workspace changed/)
  h.ctx.workingDirectory.ensure=async()=>cwd
  h.ctx.approval.request=async()=>{h.turn();return 'allowed-once'}
  await assert.rejects(call(),/scope changed/)
  h.ctx.approval.request=async()=> 'allowed-once'
  h.ctx.waterfall=async()=>{fs.writeFileSync(h.file,'independent edit')}
  await assert.rejects(call(),/changed outside/)
  assert.equal(h.row().restorePending,true)
  assert.equal(h.writes(),0)
  assert.equal(fs.readFileSync(h.file,'utf8'),'independent edit')
  h.enable(null)
  assert.equal(h.visible(),false)
  await assert.rejects(call(),/disabled/)
})

test('a caller cancellation is never translated to deadline success',async t=>{
  const h=nativeDeadline(t)
  const reason={kind:'hook',reason:'external'}
  reviewer(h,()=>{h.controller.abort(reason);throw reason})
  await h.call(writing)
  await assert.rejects(h.call({action:'verify',round:0,text:'title'}),error=>error===reason)
  assert.equal(h.row().stop,'review-interrupted')
  assert.equal(h.cancellations.length,0)
})

test('pending files remain recoverable after a partial write and cannot replace unrelated bytes',async t=>{
  const h=setup(t)
  const other=path.join(path.dirname(h.file),'other.json')
  await h.call({action:'begin',files:['out.json','other.json'].map(path=>({path,requiredFields:['title','note']}))})
  for(const file of [h.file,other])fs.writeFileSync(file,'{"title":"first"}')
  await h.call({action:'verify',round:0})
  for(const file of [h.file,other])fs.writeFileSync(file,'{}')
  const write=h.ctx.fs.writeText
  h.ctx.fs.writeText=async(p,...args)=>{
    if(p===other)throw new Error('interrupted second write')
    return write(p,...args)
  }
  await assert.rejects(h.call({action:'verify',round:1}),/second write/)
  h.turn()
  h.ctx.fs.writeText=write
  h.ctx.approval={request:async()=> 'allowed-once'}
  assert.equal(h.writes(),1)
  fs.writeFileSync(h.file,'independent edit')
  await assert.rejects(h.call(deliver),/changed outside/)
  assert.equal(h.writes(),1)
  assert.equal(fs.readFileSync(other,'utf8'),'{}')
  fs.writeFileSync(h.file,'{"title":"first"}')
  assert.equal((await h.call(deliver)).status,'restored')
  assert.equal(h.writes(),2)
  assert.equal(fs.readFileSync(other,'utf8'),'{"title":"first"}')
})

test('a mismatched historical request or different preset never receives a recovery approval',async t=>{
  const h=await interruptFileReview(t)
  h.turn()
  let requests=0
  h.ctx.approval.request=async()=>{requests++;return 'allowed-once'}
  h.events[1].data.content[0].text='different historical request'
  await assert.rejects(h.callFresh(deliver),/scope changed/)
  h.ctx.agentPresets.presetForSession=()=>null
  await assert.rejects(h.callFresh(deliver),/disabled or unavailable/)
  assert.equal(requests,0)
  assert.equal(h.row().restorePending,true)
  assert.equal(h.writes(),0)
})

const dismiss={action:'dismiss_recovery'}

for (const scenario of ['edited','deleted','workspace','preset','history','read-only','declined']) {
  test('later turn can leave files untouched and start fresh after '+scenario,async t=>{
    const h=await interruptFileReview(t)
    h.turn()
    if(scenario==='edited')fs.writeFileSync(h.file,'manual correction')
    if(scenario==='deleted')fs.unlinkSync(h.file)
    if(scenario==='workspace')h.ctx.workingDirectory.ensure=async()=>h.root
    if(scenario==='read-only')h.readOnly()
    if(scenario==='history')h.events.splice(0,2)
    if(scenario==='preset'){
      h.service.store.put({id:'other',name:'Agent',ownerSessionId:'native-a',mode:'build',attempts:[],contract:{},versions:[
        {id:'v1',status:'accepted',application:'applied',bundle:{spec:{tools:[]},presetId:'qn-med:text'}}]})
      h.ctx.agentPresets.presetForSession=()=> 'qn-med:text'
    }
    const disk=()=>fs.existsSync(h.file)?fs.readFileSync(h.file,'utf8'):null
    const before=disk()
    let recoveryPrompts=0
    h.ctx.approval.request=async()=>{recoveryPrompts++;return 'denied'}
    await assert.rejects(h.callFresh(begin),/dismiss_recovery/)
    await assert.rejects(h.callFresh(deliver),/changed outside|ENOENT|workspace changed|file-capable preset|Original turn unavailable|read-only|denied/)
    assert.equal(recoveryPrompts,scenario==='declined'?1:0)
    assert.equal(h.row().restorePending,true)
    assert.deepEqual(h.service.summary().taskRefinements[h.agent.session.id],{status:'restore-pending',turn:1,previousTurn:true})
    let prompts=0
    h.ctx.approval.request=async event=>{
      prompts++
      assert.equal(event.toolName,'med_task_refine')
      assert.match(event.reason,/放弃.*第 1 回合.*不会读取或改写/)
      assert.doesNotMatch(event.reason,/out.json|candidate|retained|private request/)
      return 'allowed-once'
    }
    h.ctx.workingDirectory.ensure=async()=>assert.fail('Dismissal must not open a workspace')
    h.ctx.fs.readBytes=async()=>assert.fail('Dismissal must not access files')
    assert.deepEqual(await h.callFresh(dismiss),{status:'recovery-dismissed',turn:1,next:'begin'})
    assert.equal(h.row().restorePending,false)
    assert.equal(h.row().stop,'timeout')
    assert.equal(h.writes(),0)
    assert.equal(disk(),before)
    await assert.rejects(h.callFresh(dismiss))
    await assert.rejects(h.callFresh(deliver))
    const next=await h.callFresh(begin)
    assert.equal(next.turn,2)
    assert.equal(next.bestRevision,null)
    assert.equal((await h.callFresh(verify(0,{title:'new',count:1,note:'done'}))).next,'review-and-verify')
    assert.equal((await h.callFresh(reviewed)).status,'structure-passed')
    assert.equal(prompts,1)
  })
}

test('dismissal needs its own live one-time approval and a matching pending record',async t=>{
  const h=await interruptFileReview(t)
  let requests=0
  h.ctx.approval.request=async()=>{requests++;return 'allowed-once'}
  await assert.rejects(h.callFresh(dismiss))
  h.turn()
  await assert.rejects(h.callFresh({...dismiss,confirmed:true}),/Unexpected/)
  h.enable(null)
  await assert.rejects(h.callFresh(dismiss))
  h.enable({})
  assert.equal(requests,0)
  for(const decision of ['denied','cancelled','allowed-always',undefined]){
    h.ctx.approval.request=async()=>decision
    await assert.rejects(h.callFresh(dismiss),/Approval/)
    assert.equal(h.row().restorePending,true)
  }
  h.ctx.approval.request=async()=>{throw new Error('approval unavailable')}
  await assert.rejects(h.callFresh(dismiss),/unavailable/)
  const ctrl=new AbortController()
  h.ctx.approval.request=async()=>{ctrl.abort(new Error('user cancelled'));return 'allowed-once'}
  await assert.rejects(h.callFresh(dismiss,ctrl.signal),/user cancelled/)
  h.ctx.approval.request=async()=>{h.turn();return 'allowed-once'}
  await assert.rejects(h.callFresh(dismiss),/scope changed/)
  h.ctx.approval.request=async()=>{h.enable(null);return 'allowed-once'}
  await assert.rejects(h.callFresh(dismiss),/scope changed/)
  h.enable({})
  h.ctx.approval.request=async()=>{
    const state=structuredClone(h.service.store.state)
    Object.values(state.taskRefinements)[0].misses++
    h.service.store.save(state)
    return 'allowed-once'
  }
  await assert.rejects(h.callFresh(dismiss),/scope changed/)
  assert.equal(h.row().restorePending,true)
  assert.equal(h.writes(),0)
})

test('recovery preflight skips matching files and never adds a new write after approval',async t=>{
  const h=setup(t)
  const other=path.join(path.dirname(h.file),'other.json')
  await h.call({action:'begin',files:['out.json','other.json'].map(path=>({path,requiredFields:['title','note']}))})
  const best='{"title":"first"}'
  for(const file of [h.file,other])fs.writeFileSync(file,best)
  await h.call({action:'verify',round:0})
  for(const file of [h.file,other])fs.writeFileSync(file,'{}')
  const write=h.ctx.fs.writeText
  h.ctx.fs.writeText=async()=>{throw new Error('interrupted')}
  await assert.rejects(h.call({action:'verify',round:1}),/interrupted/)
  h.ctx.fs.writeText=write
  h.turn()
  fs.writeFileSync(h.file,best)
  let prompts=0
  h.ctx.approval={request:async event=>{
    prompts++
    assert.match(event.reason,/other.json/)
    assert.doesNotMatch(event.reason,/out.json/)
    fs.writeFileSync(h.file,'{}')
    return 'allowed-once'
  }}
  await assert.rejects(h.call(deliver),/files changed during approval/)
  assert.equal(h.writes(),0)
  for(const file of [h.file,other])fs.writeFileSync(file,best)
  assert.equal((await h.call(deliver)).status,'restored')
  assert.equal(prompts,1)
  assert.equal(h.writes(),0)
  assert.equal((await h.call(begin)).turn,2)
})

test('dismissal persists across restart without replaying or leaking the old task',async t=>{
  const h=await interruptFileReview(t)
  h.turn()
  fs.unlinkSync(h.file)
  h.ctx.approval.request=async()=> 'allowed-once'
  await h.callFresh(dismiss)
  h.service.store.close()
  const service=new CreatorService(h.ctx,{root:h.root,runtime:h.runtime,selfName:'sagemed-harness'})
  t.after(()=>service.store.close())
  let tool
  registerTaskRefinement({register:def=>{tool=def}},service,x=>x,createTaskContext,h.agent)
  assert(tool.parameters.properties.action.enum.includes('dismiss_recovery'))
  const call=args=>tool.execute(args,{agent:h.agent,signal:new AbortController().signal})
  assert.deepEqual(service.summary().taskRefinements,{})
  await assert.rejects(call(deliver),/Begin/)
  const receipt=await call(begin)
  assert.equal(receipt.turn,2)
  assert.equal(receipt.bestRevision,null)
  assert.doesNotMatch(JSON.stringify(receipt),/out.json|candidate|retained|title original/)
  assert.equal(fs.existsSync(h.file),false)
})

test('approval cannot replace an external edit or override changed write policy',async t=>{
  const h=await interruptFileReview(t)
  h.turn()
  h.ctx.approval.request=async()=>{
    fs.writeFileSync(h.file,'manual')
    return 'allowed-once'
  }
  await assert.rejects(h.callFresh(deliver),/changed outside/)
  assert.equal(fs.readFileSync(h.file,'utf8'),'manual')
  fs.writeFileSync(h.file,'{"title":"candidate"}')
  h.ctx.approval.request=async()=> 'allowed-once'
  h.ctx.waterfall=async()=>h.readOnly()
  await assert.rejects(h.callFresh(deliver),/read-only/)
  assert.equal(h.writes(),0)
  assert.equal(h.row().restorePending,true)
})

for(const managed of [false,true])test('passing all five draft checks still requires a review on every turn, managed='+managed,async t=>{
  const h=setup(t,{managed})
  const text='Heading. Methods. Results. Limits.'
  for(let turn=1;turn<=2;turn++){
    if(turn===2)h.turn()
    await h.call({action:'begin',answer:{requiredText:['Heading','Methods','Results','Limits']}})
    const draft=await h.call({action:'verify',round:0,text})
    assert.equal(draft.passed,5)
    assert.equal(draft.total,5)
    assert.equal(draft.turn,turn)
    assert.equal(draft.next,'review-and-verify')
    assert.equal(draft.bestText,undefined)
    assert.equal((await h.call(deliver)).next,'review-and-verify')
    assert.equal((await h.call({action:'verify',round:1,text})).next,'review-and-verify')
    await assert.rejects(h.call({...reviewed,review:{checked:' '}}),/brief review/)
    const done=await h.call(reviewed)
    assert.equal(done.round,1)
    assert.equal(done.next,'return-best')
    assert.equal(done.bestRevision,0)
    assert.equal(done.bestText,text)
    assert.equal(done.latest.selfReviewed,true)
    assert.equal(done.verification.independentReview,'not-verified')
    await assert.rejects(h.call(reviewed),/stopped/)
  }
})

test('a reviewed correction must be explicit and pass the entire original checklist',async t=>{
  const h=setup(t)
  for(const [text,correction,accepted] of [['total: 4','Recomputed 2+2',true],['4','Recomputed 2+2',false],['total: 5',null,false]]){
    h.turn()
    await h.call({action:'begin',answer:{requiredText:['total:']}})
    await h.call({action:'verify',round:0,text:'total: 3'})
    const r=await h.call({...reviewed,text,review:{...reviewed.review,...(correction?{correction}:{})}})
    assert.equal(r.bestRevision,accepted?1:0)
    assert.equal(r.bestText,accepted?text:'total: 3')
  }
})

test('native stop requests at most one review in the same enabled turn, never for an agent build',async t=>{
  const h=setup(t)
  const input=[]
  let stop
  h.agent.ctx={on:(name,fn)=>{assert.equal(name,'agent/turn-stopping');stop=fn}}
  h.agent.steer=message=>input.push(message)
  attachRefinementReview(h.service,h.agent,m=>m)
  const end=(options={})=>stop({agent:h.agent,turn:h.boundary.lastTurn,...options})
  await h.call(begin)
  await h.call(verify(0,{title:'1',count:2,note:'note'}))
  await end({signal:AbortSignal.abort()})
  assert.equal(input.length,0)
  await end()
  await end()
  assert.equal(input.length,1)
  assert.equal(input[0].source.kind,'qingnang-review')
  assert.match(input[0].content[0].text,/round=1/)
  await h.call(reviewed)
  h.turn()
  await h.call(begin)
  await h.call(verify(0,{title:'2',count:1,note:'note'}))
  await h.call(reviewed)
  await end()
  h.turn()
  h.events.push({seq:h.events.length,type:'tool/call',data:{name:'medical_creator'}})
  await end()
  h.turn()
  h.enable(null)
  await end()
  assert.equal(input.length,1)
  h.enable({})
  await end()
  assert.equal(input.length,2)
  assert.match(input[1].content[0].text,/round=0/)
})

test('missing input, stale hooks and a turn changing during host lookup do not prompt or break the reply',async t=>{
  const h=setup(t)
  let stop, count=0, removed=0
  h.agent.ctx={on:(_,fn)=>{stop=fn;return ()=>removed++}}
  h.agent.steer=()=>count++
  const off=attachRefinementReview(h.service,h.agent,m=>m)
  assert.equal(attachRefinementReview(h.service,h.agent,m=>m),undefined)
  const end=()=>stop({agent:h.agent,turn:h.boundary.lastTurn})
  for (const text of ['请先上传或指定文件路径。','权限不足，请先授权。','Please attach the source file.']) {
    h.events.push({type:'assistant/message',seq:h.events.length,data:{message:{content:[{type:'text',text}]}}})
    await end()
    h.turn()
  }
  assert.equal(count,0)
  const boundary=h.ctx.agents.turnBoundaryOf
  let read=0
  h.ctx.agents.turnBoundaryOf=()=>++read===1 ? boundary() : {openTurnStartSeq:null}
  await end()
  assert.equal(read,2)
  assert.equal(count,0)
  h.ctx.agents.turnBoundaryOf=boundary
  h.turn()
  h.events.push({type:'assistant/message',seq:h.events.length,data:{message:{content:[{type:'text',text:'42'}]}}})
  await end()
  assert.equal(count,1)
  off();off()
  assert.equal(removed,1)
  h.turn()
  await end()
  assert.equal(count,1)
})
test('an independent pass completes review and an unrepairable failed draft can be explicitly delivered',async t=>{
  const h=setup(t)
  const calls=reviewer(h)
  await h.call(writing)
  const result=await h.call({action:'verify',round:0,text:'title with limitation'})
  assert.equal(result.verification.independentReview,'passed')
  assert.equal(result.next,'return-best')
  assert.equal(calls.length,1)
  h.turn()
  await h.call(begin)
  await h.call(verify(0,{title:'no extra data'}))
  const kept=await h.call(deliver)
  assert.equal(kept.next,'return-best')
  assert.equal(kept.verification.structure,'incomplete')
})

test('confirming an unchanged draft cannot overwrite an external file edit',async t=>{
  const h=setup(t)
  await h.call(filePlan)
  fs.writeFileSync(h.file,'{"title":"draft","count":1}')
  await h.call({action:'verify',round:0})
  fs.writeFileSync(h.file,'external edit')
  await assert.rejects(h.call(reviewed),/changed outside/)
  assert.equal(h.writes(),0)
  assert.equal(fs.readFileSync(h.file,'utf8'),'external edit')
})

// LOCKED: false
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {loadSettings,saveSettings} from '../commands/metaharness/settings.ts'
import {initBatchQuota,readBatchQuota,reserveBatchCall} from '../commands/metaharness/batch-quota.ts'
import {paperCaseAssertions} from '../commands/create/paper2plugin/skill-cases.ts'

const script=resolve('docs/examples/metaharness/paper-batch.mjs')
function scratch(t) {
  const dir=mkdtempSync(join(tmpdir(),'paper-batch-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
function inputPDF(w,quote='Add a fixed evidence reminder whenever model context is built.') {
  const stream='BT /F 14 Tf 24 700 Td ('+quote+') Tj ET\n'
  let pdf='%PDF-1.4\n'
  const offsets=[]
  for(const ob of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /Resources << /Font << /F 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream']){
   offsets.push(pdf.length)
   pdf+=offsets.length+' 0 obj\n'+ob+'\nendobj\n'
  }
  const xref=pdf.length
  pdf+='xref\n0 6\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n'
  const sha256=createHash('sha256').update(pdf).digest('hex')
  writeFileSync(w+'/method.pdf',pdf)
  return {format:'pdf',path:'method.pdf',pages:1,sha256}
}

async function batch(t,host=false,quote) {
  const w=scratch(t), out=join(w,'out'), artifact=inputPDF(w,quote)
  const env={...process.env,DSH_MED_USER_INVENTORY:join(w,'user'),DSH_MED_FORMAL_INVENTORY:join(w,'formal'),
    DSH_HOME:join(w,'dsh'),DSH_MED_METAHARNESS_HOME:join(w,'model'),P2C_FIXTURE:'synthetic'}
  const base=host?await loadSettings():{schemaVersion:1,runtime:w,profile:'batchtest',timeoutMs:60000,maxTokens:8192}
  await saveSettings({...base,home:env.DSH_HOME,model:'deepseek-fixture',keyEnv:'P2C_FIXTURE',
    baseUrl:'https://example.invalid/v1'},env.DSH_MED_METAHARNESS_HOME)
  const mock=join(w,'responses.mjs')
  env.NODE_OPTIONS='--import='+mock
  env.REPLIES=join(w,'sequence.json')
  writeFileSync(env.REPLIES,JSON.stringify({replies:[]}))
  writeFileSync(mock,`import {readFileSync} from 'node:fs'
const {replies,checks}=JSON.parse(readFileSync(process.env.REPLIES))
globalThis.fetch=async url=>{
  if(String(url)!=='https://example.invalid/v1/chat/completions') throw Error('unexpected network')
  const content=process.argv.includes('checks')?checks:JSON.stringify(replies.shift()??{})
  return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},choices:[{message:{content},finish_reason:'stop'}]})
}
if(process.env.DSH_MED_DEPTH){
  globalThis.fetch=async (url,opts)=>{
    const req=JSON.parse(opts.body)
    const reply=req.messages.some(m=>m.role==='tool')
    const call={index:0,id:'call_skill',type:'function',function:{name:'skill',arguments:JSON.stringify({name:'quality'})}}
    const delta=reply?{content:JSON.stringify({results:[{missing:0},{missing:1}]})}:{tool_calls:[call]}
    const event=(data,reason)=>'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:'deepseek-fixture',created:1,choices:[{index:0,delta:data,finish_reason:reason}]})+'\\n\\n'
    return new Response(event({role:'assistant',...delta},null)+event({},reply?'stop':'tool_calls')+'data: [DONE]\\n\\n',
      {headers:{'content-type':'text/event-stream'}})
  }
}
`)
  const manifest=join(w,'manifest.json')
  const put=items=>writeFileSync(manifest,JSON.stringify({items}))
  function run(args=[],expected=0) {
    const r=spawnSync(process.execPath,[script,'--out',out,'--manifest',manifest,...args],
      {env,encoding:'utf8',timeout:180000,maxBuffer:4*1024*1024})
    if(r.error)throw r.error
    assert.equal(r.status,expected,r.stderr.slice(-750)+' '+r.stdout.slice(-350))
    return r
  }
  const read=file=>JSON.parse(readFileSync(join(out,file+'.json')))
  return {w,out,env,artifact,put,read,run}
}

test('auto batch prepares independent Plugin checks in a fresh inventory before review and activation',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const {w,env,artifact,put,run,read,out}=await batch(t,true)
  put([{number:1,name:'missing'},{number:2,name:'test',artifact}])
  const fixture=resolve('docs/examples/metaharness/context')
  const no={reuseRefs:[],newRefs:[],reason:'no matching interface'}
  const quote='Add a fixed evidence reminder whenever model context is built.'
  const evidence={sourceRef:'paper:1',quote}
  const plugin={id:'reminder',type:'dsh-plugin',role:'contextMemory',decision:'generate',reason:'Context reminder',
    evidence:[evidence],functionIds:['context'],reuseRef:null,binRef:null,skill:null,
    capabilities:[{domain:'general',subdomain:'quality',task:'remind',evidence,inputs:[{type:'list'}],outputs:[{type:'report'}],database:[]}],
    mechanism:{hook:'systemPrompt.section',state:'assembled context',intervention:'append section',
      observableEffect:'extra section',negativeControl:'no section without plugin',replaces:[]},relations:[],declarations:[],gaps:[]}
  const replies=[
    {needs:[{id:'context',input:'model context',operation:'append evidence reminder',output:'context with reminder',
      success:'evidence reminder',constraints:[],passageIds:[0]}]},
    {typeAssessments:[{functionId:'context',skill:no,cli:no,mcp:no,'dsh-plugin':{...no,newRefs:['contextMemory'],reason:'add evidence reminder'}}]},
    {schemaVersion:1,items:[plugin]},
    {description:'Synthetic reminder',plugin:readFileSync(fixture+'/index.mjs','utf8'),
      tests:readFileSync(fixture+'/tests.mjs','utf8').replace('证据要求的默认值、覆盖及非法配置','positive')+"\ntest('negative',()=>assert.throws(()=>message({message:''})))\n",limitations:[]}]
  writeFileSync(env.REPLIES,JSON.stringify({replies,checks:'invalid'}))
  run()
  const stopped=read('02/generate')
  assert.equal(stopped.endpoint?.code,'E02',JSON.stringify(stopped).slice(-600))
  assert.equal(stopped.approval,undefined)
  // A retry must reuse the saved auto draft, even if generation is unavailable.
  writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks:readFileSync(fixture+'/independent.mjs','utf8')}))
  run(['--retry-failed','yes'])
  const generated=read('02/generate')
  assert.equal(read('01/generate').endpoint.code,'E01')
  assert.ok(generated.approval,JSON.stringify(generated).slice(-1250))
  assert.equal(generated.endpoint,null)
  assert.equal(generated.draftId,stopped.draftId)
  assert.equal(generated.attempt,2)
  assert.equal(generated.checks[0].target,'reminder')
  assert.equal(read('02/generate.output').draft.paper.targetType,'auto')
  const approved=join(w,'approved.json')
  writeFileSync(approved,JSON.stringify([generated.approval]))
  const args=['--stage','validate','--approved',approved]
  const checksFile=join(out,'02','checks',generated.checks[0].file)
  const original=readFileSync(checksFile)
  writeFileSync(checksFile,'modified after approval')
  run(args,2)
  assert.match(read('02/validate').error,/reviewed file changed/)
  assert.equal(existsSync(join(out,'02/validate.output.json')),false)
  writeFileSync(checksFile,original)
  run([...args,'--retry-failed','yes'])
  const v=read('02/validate')
  assert.equal(v.endpoint?.code,'E04',JSON.stringify(v).slice(-1250))
  assert.equal(v.coverage.formalPrimary,1)
  assert.equal(v.componentCounts.formal,1)
  assert.equal(v.graphReadyForReview,true)
  assert.deepEqual(read('summary').graphs,{prepared:1,readyForReview:1,errors:0})
  const graph=read('02/graph-'+v.graphDigest)
  assert.equal(graph.draftId,generated.draftId)
  assert.equal(graph.reviewDigest,generated.approval.digest)
  assert.equal(graph.nodes[0].runStatus,'formal')
  run([...args,'--retry-failed','yes'])
  assert.equal(read('02/validate').attempt,2)
  assert.deepEqual(read('summary').endpoints,{E01:1,E02:0,E03:0,E04:1})
  const result=spawnSync(process.execPath,[script.replace('.mjs','-report.mjs'),'--out',out],{env,encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
})

test('paper-derived Skill probes run in DSH before approval, with results compared locally',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const quote='For a list of records, count the rows with a missing title. An empty string counts as missing.'
  const {w,out,env,artifact,put,run,read}=await batch(t,true,quote)
  put([{number:1,name:'quality',artifact}])
  const evidence={sourceRef:'paper:1',quote}
  const no={reuseRefs:[],newRefs:[],reason:'no matching interface'}
  const skill={id:'quality',type:'skill',role:null,decision:'generate',functionIds:['review'],reason:'Check titles',evidence:[evidence],
    reuseRef:null,binRef:null,mechanism:null,capabilities:[{domain:'general',subdomain:'quality',task:'check-fields',
      inputs:[{type:'list'}],outputs:[{type:'report'}],database:[],evidence}],
    skill:{input:'list',steps:['Read titles','Count empty titles'],output:'count',success:'missing title count',toolRefs:[]},
    relations:[],declarations:[],gaps:[]}
  const replies=[
    {needs:[{id:'review',input:'records',operation:'count missing titles',success:'number of missing titles',output:'count',constraints:[],passageIds:[0]}]},
    {typeAssessments:[{functionId:'review',cli:no,mcp:no,skill:{...no,newRefs:['workflow'],reason:'check titles'},'dsh-plugin':no}]},
    {schemaVersion:1,items:[skill]},
    {normal:{input:'titles A and B',expected:'none missing'},boundary:{input:'titles A and empty string',expected:'one missing'}},
    {description:'Validate titles',steps:[{action:'Read titles',calls:[],result:'titles',failure:'stop'},
      {action:'Count empty titles',calls:[],result:'count',failure:'stop'}],positive:'one complete title',negative:'one empty title'},
    {normal:'no gaps',boundary:'one missing',notes:[],defects:[]}]
  const checks=JSON.stringify({fields:{missing:'number of missing titles'},expected:[{missing:0},{missing:1}]})
  writeFileSync(env.REPLIES,JSON.stringify({replies,checks}))
  run()
  const g=read('01/generate')
  assert.ok(g.approval,JSON.stringify(g).slice(-1000))
  assert.equal(g.checks[0].taskPassed,true)
  assert.equal(g.checks[0].rechecks,0)
  const path=join(w,'reviewed.json')
  writeFileSync(path,JSON.stringify([g.approval]))
  const cases=join(out,'01','checks','quality.cases.json')
  const contents=readFileSync(cases)
  const existing=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks','--draft',g.draftId,
    '--target','quality','--cases',cases,'--paper-cases','--out',join(w,'new.mjs')],
    {env:{...env,DSH_MED_BATCH_QUOTA_DIR:out},encoding:'utf8',timeout:30000})
  assert.match(existing.stderr+existing.stdout,/omit --paper-cases/)
  assert.equal(read('quota').requests,read('summary').usage.requests)
  assert.deepEqual(readFileSync(cases),contents)
  const validate=['--stage','validate','--approved',path]
  writeFileSync(cases,'{}')
  run(validate,2)
  assert.match(read('01/validate').error,/reviewed file changed/)
  assert.equal(existsSync(join(out,'01','validate.output.json')),false)
  writeFileSync(cases,contents)
  run([...validate,'--retry-failed','yes'])
  assert.equal(read('01/validate').endpoint.code,'E04')
  assert.deepEqual(read('summary').tasks,{eligible:1,executed:1,passed:1})
})

test('batch rejects repeated source numbers before dispatch and isolates a bad PDF across restarts',async t=>{
  const {w,out,artifact,put,run,read}=await batch(t)
  put([{number:1},{number:1}])
  assert.match(run([],1).stderr,/duplicate paper number/)
  assert.equal(existsSync(out),false)
  put([{number:1,artifact},{number:2,name:'missing'}])
  const bytes=readFileSync(join(w,'method.pdf'))
  writeFileSync(join(w,'method.pdf'),Buffer.concat([bytes,Buffer.from('\n')]))
  run(['--jobs','1'],2)
  assert.match(read('01/generate').error,/source PDF changed/)
  assert.equal(read('02/generate').endpoint.code,'E01')
  assert.deepEqual(read('summary').endpoints,{E01:2,E02:0,E03:0,E04:0})
  run(['--retry-failed','yes'],2)
  assert.equal(read('01/generate').attempt,2)
  assert.equal(read('02/generate').attempt,1)
  assert.equal(read('01/attempt-1.generate').attempt,1)
  put([{number:1,artifact}])
  assert.match(run([],1).stderr,/batch source/)
})

test('budget stops new work and resumes unfinished planning after the ceiling increases',async t=>{
  const {env,put,artifact,run,read}=await batch(t)
  put([{number:1,artifact},{number:2,artifact}])
  const no={reuseRefs:[],newRefs:[],reason:'no verified implementation'}
  const replies=[
    {needs:[{id:'context',input:'model context',operation:'append evidence reminder',output:'context with reminder',
      success:'evidence reminder',constraints:[],passageIds:[0]}]},
    {typeAssessments:[{functionId:'context',skill:no,cli:no,mcp:no,'dsh-plugin':no}]}]
  writeFileSync(env.REPLIES,JSON.stringify({replies}))
  run(['--jobs','1','--token-budget','2'],2)
  const paused=read('summary')
  assert.equal(paused.budgetReached,true)
  assert.equal(paused.notStarted,1)
  assert.equal(paused.documents[0].retryable,true)
  assert.match(paused.documents[0].reason,/batch token budget reached/)
  run(['--jobs','1','--token-budget','100','--retry-failed','yes'])
  const resumed=read('summary')
  assert.equal(resumed.budgetReached,false)
  assert.equal(resumed.notStarted,0)
  assert.deepEqual(resumed.documents.map(x=>x.attempt),[2,1])
  assert.equal(resumed.coverage.total,2)
  assert.equal(resumed.endpoints.E01,2)
})

test('batch quota shares the deadline, adaptive limit and cumulative budget across processes',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,3,8)
  const first=await reserveBatchCall(root,null)
  const second=await reserveBatchCall(root,null)
  await first(Date.now()+800)
  assert.equal((await readBatchQuota(root)).limit,1)
  await assert.rejects(reserveBatchCall(root,Date.now()+50),/exceeds/)
  await second(0,{prompt_tokens:1,completion_tokens:1})
  const program=`import {reserveBatchCall} from './cli/commands/metaharness/batch-quota.ts'
    const giveBack=await reserveBatchCall(process.argv[1],null)
    await giveBack(0,{prompt_tokens:3,completion_tokens:3})`
  const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',program,root],{encoding:'utf8',timeout:15000})
  assert.equal(child.status,0,child.stderr)
  const q=await readBatchQuota(root)
  assert.deepEqual([q.requests,q.limited,q.inputTokens,q.outputTokens,q.tickets.length],[3,1,4,4,0])
  await assert.rejects(reserveBatchCall(root,null),/budget/)
  await initBatchQuota(root,3,16)
  for(let i=0;i<4;i++)await (await reserveBatchCall(root,null))(0,{prompt_tokens:1,completion_tokens:0})
  assert.equal((await readBatchQuota(root)).limit,2)
})

test('paper cases omit expected values from execution input and reject non-discriminating checks',()=>{
  const inputs=['complete','missing']
  const fields={flag:'observed result'}
  const cases=paperCaseAssertions({fields,expected:[{flag:7},{flag:411}]},inputs)
  assert.deepEqual(JSON.parse(cases.input),inputs.map(input=>({input,fields})))
  assert.equal(cases.expected[1].flag,411)
  for(const expected of [[{flag:7},{flag:7}],[{flag:7},{}],[{flag:7},{flag:[]}],[{flag:7}]]){
    assert.throws(()=>paperCaseAssertions({fields,expected},inputs))
  }
  assert.deepEqual(paperCaseAssertions({unavailable:'missing source rule'},inputs),{unavailable:'missing source rule'})
})

test('batch reports count primary coverage, not supporting components or passed installations',async()=>{
  const {projection}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const formal={id:'provider',status:'formal',origin:'reuse',type:'cli',entryId:'cli:fixture'}
  const primary={id:'task',status:'candidate',origin:'generated',type:'skill',entryId:'skill:fixture'}
  const routingPlan={needs:[{id:'a'},{id:'b'}],pending:['b'],typeAssessments:[
    {functionId:'a',primaryId:'task',supportIds:['provider']},{functionId:'b',primaryId:null,supportIds:[]}]}
  const partial=projection({routingPlan,components:[formal,primary]},true)
  assert.equal(partial.endpoint.code,'E03')
  assert.deepEqual(partial.coverage,{total:2,withPrimary:1,formalPrimary:0,pending:1})
  primary.status='formal'
  assert.equal(projection({routingPlan,components:[formal,primary]},true).endpoint.code,'E03')
  assert.equal(projection({routingPlan,components:[]}).endpoint.code,'E01')
})

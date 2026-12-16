// LOCKED: false
import {test} from 'node:test'
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {loadSettings,saveSettings} from '../commands/metaharness/settings.ts'
import {checkPluginCombination,observeDraftTool} from '../commands/create/paper2plugin/joint.ts'
import {paperGraph} from '../commands/create/paper-graph.ts'
import {componentProgress,creationEndpoint} from '../commands/create/component-status.ts'
import {generatedPluginArtifact} from '../commands/create/generated-plugin-install.ts'

// Enable explicitly on a configured DSH host. Only model responses are scripted.
// All verification, Profile mounting, runtime checks and task replay use the installed DSH.
const skip = process.env.DSH_MED_TEST_CREATE_DSH !== '1'
async function fixtureRun(t) {
  const tmp=await mkdtemp(join(tmpdir(),'p2c-e2e-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const fixture=resolve('docs/examples/metaharness/context')
  const s=await loadSettings()
  const env={...process.env,DSH_MED_USER_INVENTORY:join(tmp,'user'),DSH_MED_FORMAL_INVENTORY:join(tmp,'formal'),DSH_MED_METAHARNESS_HOME:join(tmp,'settings'),DSH_HOME:join(tmp,'dsh'),P2C_SYNTHETIC:'synthetic'}
  await saveSettings({...s,model:'deepseek-fixture',home:env.DSH_HOME,baseUrl:'https://example.invalid/v1',keyEnv:'P2C_SYNTHETIC'},env.DSH_MED_METAHARNESS_HOME)
  const mock=join(tmp,'model.mjs')
  await writeFile(mock,`import {appendFileSync} from 'node:fs'
  let i=0;globalThis.fetch=async(url,opts)=>{
   if(url!=='https://example.invalid/v1/chat/completions')throw Error('unexpected network request')
   if(process.env.P2C_TRUNCATION_LOG){
    const request=JSON.parse(opts.body)
    const thinking=request.thinking?.type!=='disabled'
    appendFileSync(process.env.P2C_TRUNCATION_LOG,JSON.stringify({thinking,maxTokens:request.max_tokens})+'\\n')
    if(thinking)return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},choices:[{message:{content:''},finish_reason:'length'}]})
   }
   const content=process.env.SYNTHETIC_SEQUENCE ? JSON.parse(process.env.SYNTHETIC_SEQUENCE)[i++] : process.env.SYNTHETIC_REPLY || 'invalid json'
   return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},choices:[{message:{content},finish_reason:'stop'}]})
  }`)
  function command(...args){
   const r=spawnSync(process.execPath,['--import','tsx','--import',mock,'cli/bin/sagemed-cli.ts','create',...args],{env,encoding:'utf8',timeout:480000,maxBuffer:8000000})
   if(r.error)throw r.error
   if(![0,2].includes(r.status))throw Error(r.stderr.slice(-1200))
   const output=JSON.parse(r.stdout)
   assert.equal(Object.hasOwn(output,'status'),false)

   return output
  }
  const d=command('draft','Review a synthetic context mechanism','--from',join(fixture,'method-note.md'),'--role','contextMemory','--module',join(fixture,'index.mjs'),'--tests',join(fixture,'tests.mjs'))
  const base=['build','--draft',d.draft.draftId,'--accept',d.review.digest]
  return {fixture,command,base,d,env,tmp}
}

test('DSH stops after six rejected proposals and accepts reviewed role checks', {skip}, async t=>{
  const {fixture,command,base,d,tmp}=await fixtureRun(t)
  const failed=command('checks','--draft',d.draft.draftId,'--out',join(tmp,'invalid.mjs'))
  assert.equal(failed.endpoint.code,'E02')
  assert.deepEqual(failed.components,d.components)
  assert.deepEqual(failed.buildArgs,[])
  assert.equal(failed.checkFailures.length,1)
  assert.equal(command('review','--draft',d.draft.draftId).endpoint,null)
  const invalid=command(...base,'--checks',join(fixture,'repair-demo/independent.mjs'),'--repair')
  assert.equal(invalid.components[0].status, 'candidate')
  assert.equal(invalid.endpoint.code,'E02')
  assert.equal(invalid.repairs[0]?.status,'no-progress')
  assert.equal(invalid.repairs[0]?.proposalAttempts,6)
  assert.equal(invalid.repairs[0]?.actualRechecks,0)
  const valid=command(...base,'--checks','contextMemory='+join(fixture,'independent.mjs'),'--freeze-checks','--repair')
  assert.equal(valid.ready,true)
  assert.deepEqual(valid.endpoint,{code:'E04',label:'完整交付'})
  assert.equal(valid.components[0].status,'formal')
  assert.equal(command('history',d.draft.draftId).rounds.at(-1).components[0].status,'formal')
  assert.equal(command('review','--draft',d.draft.draftId).ready,true)
})

test('DSH rechecks a corrected generated module without changing the input file', {skip}, async t=>{
  const {fixture,command,base,d,env,tmp}=await fixtureRun(t)
  const wrong=(await readFile(join(fixture,'independent.mjs'),'utf8')).replace("  const assembled =", "  assert.ok(Array.isArray(ctx.tools.list()))\n  const assembled =")
  env.SYNTHETIC_REPLY=wrong
  const output=join(tmp,'checks.mjs')
  assert.equal(command('checks','--draft',d.draft.draftId,'--out',output).components[0].status,'candidate')
  env.SYNTHETIC_REPLY=JSON.stringify({decision:'correct',line:wrong.split('\n').findIndex(line=>line.includes('ctx.tools.list'))+1,before:'ctx.tools.list()',after:'ctx.tools.definitions()',reason:'Use documented DSH API'})
  const fixed=command(...base,'--checks',output,'--repair-rounds','1')
  assert.equal(fixed.ready,true)
  assert.equal(fixed.repairs[0].actualRechecks,1)
  assert.equal(fixed.checksCorrections,1)
  assert.equal(await readFile(output,'utf8'),wrong)
  assert.equal(command('review','--draft',d.draft.draftId).ready,true)
})

for (const success of [true, false]) test('DSH ' + (success ? 'admits a repaired implementation' : 'stops exhausted') + ' on recheck ten', {skip}, async t=>{
  const {fixture,command,base,env}=await fixtureRun(t)
  const plugin = await readFile(join(fixture,'index.mjs'),'utf8')
  const versions=Array.from({length:10},(_,i)=>JSON.stringify({
    plugin:plugin.replace('text: message(config)})','text: message(config)})\n  ctx.systemPrompt.section({name:"trial", order:43, text:' + JSON.stringify(success && i===9 ? '复现记录应包含运行版本和参数摘要。' : 'Synthetic trial ' + i) + '})'),
    reason:'verify the final allowed attempt',
  }))
  env.SYNTHETIC_SEQUENCE=JSON.stringify(versions)
  if(success)env.P2C_TRUNCATION_LOG=join(env.DSH_MED_METAHARNESS_HOME,'attempts.jsonl')
  const last=command(...base,'--checks',join(fixture,'repair-demo/independent.mjs'),'--repair-rounds','10')
  assert.equal(last.repairs[0].actualRechecks,10,JSON.stringify(last.repairs[0].reason))
  assert.equal(last.repairs[0].proposalAttempts,10)
  assert.equal(last.repairs[0].status,success ? 'formal' : 'exhausted')
  assert.equal(last.ready,success)
  assert.equal(last.endpoint.code,success ? 'E04' : 'E02')
  if(success){
    const calls=(await readFile(env.P2C_TRUNCATION_LOG,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(calls.map(c=>c.thinking),[false,false,true,...Array(8).fill(false)])
    assert.equal(new Set(calls.map(c=>c.maxTokens)).size,1)
  }
})

test('DSH mounts both artifacts in one Profile and detects runtime registration conflicts', {skip}, async ()=>{
  function artifact(key,name) {
  return generatedPluginArtifact({id:'dsh-plugin:user/added/'+key.repeat(24),version:key.repeat(64),entry:{type:'dsh-plugin'},materials:[{source:'index.mjs',content:`export const inject=['tools'];export function apply(ctx){ctx.tools.register({name:'${name}',description:'probe',parameters:{type:'object',properties:{}},execute(){return {}},output:{schema:{},render:()=>[{type:'text',text:'{}'}]}})}`},{source:'paper.json',content:JSON.stringify({materials:[{text:'Synthetic test',sha256:key.repeat(64)}]})},{source:'tests.mjs',content:'// synthetic'}]})
  }
  const a=artifact('a','joint_a')
  assert.equal(await observeDraftTool(a),'joint_a')
  const ok=await checkPluginCombination([a,artifact('b','joint_b')])
  assert.equal(ok.status,'passed',ok.reason)
  assert.ok(ok.configurationVerified && ok.runtimeVerified)
  const conflict=await checkPluginCombination([a,artifact('b','joint_a')])
  assert.equal(conflict.status,'failed',conflict.reason)
  assert.deepEqual(conflict.conflicts.map(c=>[c.kind,c.name]),[['tool','joint_a']])
  const ids=conflict.participants.map(p=>p.entryId)
  const progress=componentProgress({localInventory:{status:'added',entryIds:ids},
    lastBuild:{entryIds:ids,formalEntryIds:ids,totalCount:2,jointCheck:conflict}})
  assert.deepEqual(progress.componentCounts,{candidate:2,formal:0})
  assert.equal(creationEndpoint({...progress,ready:false,admissionStopped:true}).code,'E02')
  assert.deepEqual(progress.candidateEntryIds,ids)
  assert.ok(progress.components.every(c=>c.revisionTarget===c.id && c.reason.includes('joint_a')))
  assert.deepEqual(progress.usableEntryIds,[])
})


test('DSH keeps one usable role when another failed generation, also after a local revision', {skip}, async t=>{
  const {fixture,command,env}=await fixtureRun(t)
  const {createHash}=await import('node:crypto')
  const source=join(fixture,'method-note.md')
  const sha256=createHash('sha256').update(await readFile(source)).digest('hex')
  const mechanisms=['contextMemory','evaluationFeedback','permissions','orchestration'].map((role,i)=>({
    role,status:i<2?'supported':'unsupported',reason:'synthetic',description:'synthetic',
    evidence:i<2?[{sha256,quote:'在每次构建模型上下文时，加入固定的证据要求。'}]:[],
    ...(i<2?{hook:'systemPrompt.section',state:'history',intervention:'append a reminder',observableEffect:'extra section'}:{}),
  }))
  const analysis=JSON.stringify({documentType:'report',summary:'synthetic',mechanisms})
  const implementation=JSON.stringify({description:'Synthetic reminder',plugin:await readFile(join(fixture,'index.mjs'),'utf8'),
    tests:await readFile(join(fixture,'tests.mjs'),'utf8'),limitations:[]})
  env.DSH_MED_ROLE_CONCURRENCY='1'
  env.SYNTHETIC_SEQUENCE=JSON.stringify([analysis,'bad generation',implementation,'bad','bad','bad'])
  const d=command('draft','Synthetic reminder','--from',source)
  assert.equal(d.generation.planned,2)
  assert.equal(d.generation.generated,1)
  assert.equal(d.generation.failed,1)
  const partial=command('build','--draft',d.draft.draftId,'--accept',d.review.digest,'--checks','contextMemory='+join(fixture,'independent.mjs'))
  assert.deepEqual([partial.ready,partial.readyCount,partial.totalCount],[false,1,1])
  assert.deepEqual(partial.endpoint,{code:'E03',label:'部分交付'})
  assert.equal(partial.components[0].status,'formal')
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,partial.components)
  env.SYNTHETIC_SEQUENCE=JSON.stringify([analysis])
  const child=command('revise','--draft',d.draft.draftId,'--role','permissions','--feedback','Check for additional evidence')
  assert.equal(child.componentCounts.candidate,child.totalCount)
  assert.equal(child.generation.blocked,1)
  assert.deepEqual(child.mechanisms.mechanisms.slice(0,2),d.mechanisms.mechanisms.slice(0,2))
  assert.deepEqual(child.review.entries,d.review.entries)
})

test('DSH auto binds one reuse, one Skill and one Plugin, then revises the Skill independently', {skip}, async t=>{
  const {fixture,command,env,tmp}=await fixtureRun(t)
  const source=join(tmp,'method.txt')
  const quote='Review a synthetic title list for empty fields, then list the missing rows.'
  const context='在每次构建模型上下文时，加入固定的证据要求。'
  await writeFile(source,quote+'\n'+context)
  const entryId='cli:0xmariowu/autosearch/autosearch-ai-ac1681d6'
  const evidence={sourceRef:'paper:1',quote}, reminder={sourceRef:'paper:1',quote:context}
  const need={id:'review',input:'titles',operation:'review titles',success:'list missing titles',output:'list',constraints:[entryId],evidence}
  const needs={needs:[need,{...need,id:'context',operation:'append evidence reminder',constraints:[],success:'evidence reminder',evidence:reminder}]}
  const capability={domain:'general',subdomain:'quality',task:'check-fields',inputs:[{type:'list'}],outputs:[{type:'report'}],database:[],evidence}
  const reuse={id:'search',type:'cli',role:null,decision:'reuse',reason:'Use explicitly requested existing CLI',evidence:[{sourceRef:'catalog:1',quote:entryId}],
    reuseRef:'catalog:1',binRef:null,skill:null,mechanism:null,capabilities:[],relations:[],declarations:[],gaps:[]}
  const skill={...reuse,id:'quality',type:'skill',decision:'generate',reason:'Check missing rows',evidence:[evidence],reuseRef:null,capabilities:[capability],
    skill:{input:'list',steps:['Read titles','Check and return missing values'],output:'report',success:'list missing',toolRefs:['bin:search']},
    relations:[{type:'requires',targetRef:'item:search',condition:'need titles',evidence}],
    declarations:[{kind:'external-tool',resourceRef:'bin:search',evidence}]}
  const plugin={...reuse,id:'reminder',type:'dsh-plugin',role:'contextMemory',decision:'generate',reason:'Context reminder',evidence:[reminder],reuseRef:null,
    capabilities:[{...capability,task:'remind',evidence:reminder}],mechanism:{hook:'systemPrompt.section',state:'assembled context',intervention:'append section',
    observableEffect:'extra section',negativeControl:'no section without plugin',replaces:[]}}
  const plan={schemaVersion:1,items:[skill,reuse,plugin].map(t=>({...t,functionIds:[t.id==='reminder'?'context':'review']}))}
  const content={description:'Validate titles',steps:[
    {action:'Read titles',calls:[{when:'always',parameters:'--help',toolRef:'bin:search'}],result:'titles',failure:'stop'},
    {action:'Check each title',calls:[],result:'list',failure:'stop'}],positive:'two titles, no gaps',negative:'missing row, report missing'}
  const implementation={description:'Synthetic reminder',plugin:await readFile(join(fixture,'index.mjs'),'utf8'),
    tests:(await readFile(join(fixture,'tests.mjs'),'utf8')).replace('证据要求的默认值、覆盖及非法配置','positive')+"\ntest('negative',()=>assert.throws(()=>message({message:''})))\n",limitations:[]}
  const script=(...replies)=>{env.SYNTHETIC_SEQUENCE=JSON.stringify(replies.map(r=>JSON.stringify(r)))}
  const cases={normal:{input:'two complete titles',expected:'no gaps'},boundary:{input:'second title absent',expected:'list row 2'}}
  const audit={normal:'no gaps',boundary:'row 2 missing',notes:[],defects:[]}
  const wrong={...content,steps:[content.steps[0],{...content.steps[1],action:'Always return zero'}]}
  const no={reuseRefs:[],newRefs:[],reason:'No matching interface or independent behavior'}
  const assessment={typeAssessments:[
    {functionId:'review',cli:{newRefs:[],reuseRefs:['catalog:1'],reason:'explicitly requested search command'},mcp:no,skill:{reuseRefs:[],newRefs:['workflow'],reason:'Check results'},'dsh-plugin':no},
    {functionId:'context',cli:no,mcp:no,skill:no,'dsh-plugin':{reuseRefs:[],newRefs:['contextMemory'],reason:'add evidence reminder on context assembly'}}
  ]}
  script(needs,{groups:[['review'],['context']]},{typeAssessments:[assessment.typeAssessments[0]]},
    {typeAssessments:[assessment.typeAssessments[1]]},plan,cases,{...content,negative:content.positive},wrong,{...audit,defects:[{quote:'list the missing rows',problem:'always zero misses row 2'}]},content,audit,implementation)
  const d=command('draft','Check title quality and remind users. Use '+entryId,'--type','auto','--from',source,'--offline')
  assert.equal(d.componentCounts.candidate,3,d.draft.error)
  assert.equal(d.endpoint,null)
  assert.deepEqual([d.generation.planned,d.generation.generated,d.generation.reused,d.generation.warnings],[2,2,1,0],JSON.stringify(d.outcomes))
  assert.deepEqual(d.routingPlan.typeAssessments.map(a=>[a.functionId,a.primaryId,a.supportIds]),[['review','quality',['search']],['context','reminder',[]]])
  assert.equal(d.outcomes.find(o=>o.id==='quality').bindings[0].tool,'bash')
  const reviewed=d.outcomes.find(o=>o.id==='quality').skillReview
  assert.equal(reviewed.kind,'model-review')
  assert.equal(reviewed.boundary.expected,cases.boundary.expected)
  assert.ok(!JSON.stringify(d.draft.input).includes('Always return zero'))
  script({}, {}, {})
  const batch=command('checks','--draft',d.draft.draftId,'--out',join(tmp,'batch'))
  assert.equal(batch.endpoint,null)
  assert.deepEqual(batch.generated.map(g=>g.target),['quality'])
  assert.deepEqual(batch.buildArgs,['--checks','quality='+join(tmp,'batch','quality.mjs')])
  assert.deepEqual(batch.checkFailures.map(g=>g.target),['reminder'])
  const retry=batch.checkFailures[0].retryArgs
  assert.deepEqual(retry,['create','checks','--draft',d.draft.draftId,'--target','reminder','--out',join(tmp,'batch','reminder.mjs')])
  const stopped=command(...retry.slice(1))
  assert.equal(stopped.endpoint.code,'E02')
  assert.deepEqual(stopped.buildArgs,[])
  assert.deepEqual(stopped.components,d.components)
  await assert.rejects(readFile(retry.at(-1)),{code:'ENOENT'})
  assert.equal(command('review','--draft',d.draft.draftId).review.digest,d.review.digest)
  const checks=command('checks','--draft',d.draft.draftId,'--target','quality','--out',join(tmp,'quality.mjs'))
  const args=['build','--draft',d.draft.draftId,'--accept',d.review.digest,...checks.buildArgs,'--checks','reminder='+join(fixture,'independent.mjs')]
  const built=command(...args)
  assert.deepEqual([built.ready,built.componentCounts.formal,built.totalCount],[true,3,3],JSON.stringify(built.admissions))
  assert.equal(built.draft.localInventory.addedEntryIds.length,2)
  assert.equal(built.plugins.length,1)
  assert.equal(built.jointCheck.status,'passed')
  assert.equal(built.endpoint.code,'E04')
  assert.equal(built.jointCheck.participants.length,2)
  assert.equal(built.jointCheck.bindings[0].hostVisible,true)
  const repeated=command(...args)
  assert.equal(repeated.ready,true)
  assert.deepEqual(repeated.draft.localInventory.addedEntryIds,[])
  assert.deepEqual(repeated.draft.localInventory.installationChecks.map(r=>r.check.report),built.draft.localInventory.installationChecks.map(r=>r.check.report))
  script({...plan,items:[plan.items[0]]},cases,{...content,positive:'three titles, no gaps'},audit)
  const child=command('revise','--draft',d.draft.draftId,'--target','skill','--feedback','Update the positive example')
  assert.deepEqual(child.routingPlan.typeAssessments,d.routingPlan.typeAssessments)
  assert.deepEqual(child.outcomes.find(o=>o.id==='reminder'),d.outcomes.find(o=>o.id==='reminder'))
  assert.notEqual(child.outcomes.find(o=>o.id==='quality').entryId,d.outcomes.find(o=>o.id==='quality').entryId)
  assert.equal(child.componentCounts.candidate,child.totalCount)
  const partial=command('build','--draft',child.draft.draftId,'--accept',child.review.digest)
  assert.deepEqual([partial.componentCounts.candidate,partial.readyCount,partial.totalCount],[1,2,3],JSON.stringify(partial.admissions))
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,built.components)
  assert.equal(partial.components.find(c=>c.id==='quality').status,'candidate')
  assert.equal(partial.endpoint.code,'E03')
  const history=command('history',child.draft.draftId)
  assert.deepEqual(history.rounds.at(-1).components, partial.components)
  assert.deepEqual(history.rounds.at(-1).endpoint,partial.endpoint)
  assert.equal(history.rounds.some(r=>Object.hasOwn(r,'status')),false)
  const session=command('history').sessions.find(row=>row.draftId===child.draft.draftId)
  assert.deepEqual(session.endpoint,partial.endpoint)
  assert.equal(Object.hasOwn(session,'status'),false)
  assert.deepEqual(session.componentCounts,partial.componentCounts)
})

test('DSH Skill probe calls only the reviewed local CLI launcher and rejects a changed file', {skip: skip || process.platform==='win32'}, async t=>{
  const {mkdir}=await import('node:fs/promises')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {verifiedCommandPaths,runIndependentCheck}=await import('../commands/create/user-entry-independent-check.ts')
  const root=await mkdtemp(join(tmpdir(),'p2c-local-cli-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const name='synthetic-label-count',relative='checks/cli/attempt/result.json',home=join(root,'checks/cli/attempt/home')
  const bin=join(home,'dsh-med','bin'),file=join(bin,name),installed=join(root,'skill')
  await mkdir(bin,{recursive:true});await mkdir(installed)
  const launcher='#!/bin/sh\nprintf "%s\\n" "$#"\n'
  await writeFile(file,launcher,{mode:0o700})
  const cli={id:'cli:user/added/'+'a'.repeat(24),version:'a'.repeat(64),entry:{type:'cli',trust:'formal',selection:name,source:{repository:'https://github.com/example/labels',revision:'a'.repeat(40)},componentId:'example'}}
  const report=JSON.stringify({entryId:cli.id,entryVersion:cli.version,status:'passed',outcome:{plan:{details:{commandName:name,shimPath:file,shimSha256:intakeHash(launcher)}}}})
  await writeFile(join(root,relative),report)
  cli.installationCheck={status:'passed',entryVersion:cli.version,report:relative,reportSha256:intakeHash(report)}
  const row={id:'skill:user/added/'+'b'.repeat(24),entry:{type:'skill'},relations:[{type:'requires',to:cli.id,target:cli.entry}]}
  const paths=await verifiedCommandPaths(root,row,[cli])
  assert.deepEqual(paths,[bin])
  await writeFile(join(installed,'SKILL.md'),'---\nname: synthetic-count\ndescription: Count the supplied labels\n---\nCount two labels with the verified local command.\n')
  const checks=`import {execFileSync} from 'node:child_process'
export async function runtimeCheck(ctx,assert){
  assert.ok((await ctx.skills.list({})).some(s=>s.name==='synthetic-count'))
  assert.equal(execFileSync('synthetic-label-count',['x','y'],{encoding:'utf8'}).trim(),'2')
}
export async function integrationCheck(ctx,assert,{runTask}){
  const turn=await runTask({prompt:'How many labels?',responses:['two']})
  assert.ok(turn.requests.length>0)
}`
  await writeFile(join(root,'checks.mjs'),checks)
  const result=await runIndependentCheck(root,row,installed,{file:'checks.mjs',sha256:intakeHash(checks)},paths)
  assert.equal(result.passed,true,result.result.stderr)
  await writeFile(file,launcher+'# changed')
  await assert.rejects(verifiedCommandPaths(root,row,[cli]),/changed required CLI/)
})

test('DSH auto holds a resource-dependent component as candidate, then verifies the same artifact', {skip}, async t=>{
  const {fixture,command,env,tmp}=await fixtureRun(t)
  const resource={type:'model',name:'Fixture checkpoint',configRef:'P2C_FIXTURE_MODEL_PATH',required:true}
  const source=join(tmp,'note.txt'), quote='Append the evidence reminder at context assembly. The service requires a checkpoint at P2C_FIXTURE_MODEL_PATH.'
  const evidence={sourceRef:'paper:1',quote}
  await writeFile(source,quote)
  delete env[resource.configRef]
  const need={id:'context',input:'context',operation:'append reminder',success:'evidence reminder',output:'context',constraints:[],evidence}
  const no={reuseRefs:[],newRefs:[],reason:'No matching interface or independent behavior'}
  const row={functionId:need.id,cli:no,mcp:no,skill:no,'dsh-plugin':{reuseRefs:[],newRefs:['contextMemory'],reason:'append evidence reminder'}}
  const item={id:'reminder',functionIds:[need.id],type:'dsh-plugin',role:'contextMemory',decision:'generate',reason:'Context reminder',evidence:[evidence],
    reuseRef:null,binRef:null,skill:null,relations:[],gaps:[],requiredResources:[resource],declarations:[{kind:'environment-ref',resourceRef:'paper:1',evidence}],
    capabilities:[{domain:'general',subdomain:'quality',task:'remind',inputs:[{type:'context'}],outputs:[{type:'context'}],database:[],evidence}],
    mechanism:{hook:'systemPrompt.section',state:'assembled context',intervention:'append section',observableEffect:'extra section',negativeControl:'no section without plugin',replaces:[]}}
  // This fixture tests the local prerequisite and real DSH admission separately. No model inference is claimed.
  const implementation={description:'Synthetic reminder',plugin:await readFile(join(fixture,'index.mjs'),'utf8'),
    tests:(await readFile(join(fixture,'tests.mjs'),'utf8')).replace('证据要求的默认值、覆盖及非法配置','positive')+"\ntest('negative',()=>assert.throws(()=>message({message:''})))\n",limitations:[]}
  env.SYNTHETIC_SEQUENCE=JSON.stringify([{needs:[need]},{typeAssessments:[row]},{schemaVersion:1,items:[item]},implementation].map(r=>JSON.stringify(r)))
  const d=command('draft','Append the evidence reminder','--type','auto','--from',source,'--offline')
  assert.equal(d.componentCounts.candidate,1,JSON.stringify([d.draft.error,d.outcomes]))
  assert.deepEqual(d.components[0].requiredResources,[resource])
  assert.deepEqual(d.review.entries[0].requiredResources,[resource])
  assert.deepEqual(JSON.parse(d.draft.input.find(f=>f.filename==='reminder.paper.json').content).requiredResources,[resource])
  const args=['build','--draft',d.draft.draftId,'--accept',d.review.digest]
  const pending=command(...args,'--repair','--checks','reminder='+join(fixture,'independent.mjs'))
  assert.deepEqual(pending.componentCounts,{candidate:1,formal:0},JSON.stringify(pending.admissions))
  assert.deepEqual(pending.endpoint,{code:'E02',label:'全部候选'})
  assert.equal(pending.ready,false)
  assert.equal(pending.added,true)
  assert.deepEqual(pending.usableEntryIds,[])
  assert.deepEqual(pending.components[0].missingResources,[resource.configRef])
  assert.deepEqual(pending.repairs,[])
  assert.equal(pending.admissions[0].verification.actualRechecks,0)
  const resume=pending.nextActions.find(a=>a.action==='configure-resources')
  assert.deepEqual(resume.args,['create',...args])
  const path=join(tmp,'local-fixture-checkpoint')
  env[resource.configRef]=path
  const absent=command(...args)
  assert.deepEqual(absent.components,pending.components)
  assert.ok(!JSON.stringify(absent).includes(path))
  await writeFile(path,'local prerequisite only')
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,pending.components)
  const built=command(...resume.args.slice(1))
  assert.equal(built.ready,true,JSON.stringify(built.admissions))
  assert.equal(built.endpoint.code,'E04')
  assert.equal(built.components[0].status,'formal')
  assert.equal(built.components[0].entryId,pending.components[0].entryId)
  assert.equal(built.components[0].missingResources,undefined)
  assert.deepEqual(built.components[0].requiredResources,[resource])
  assert.deepEqual(built.draft.localInventory.addedEntryIds,[])
  assert.ok(!JSON.stringify(built).includes(path))
  delete env[resource.configRef]
  const unavailable=command(...args)
  assert.deepEqual(unavailable.components,pending.components)
  assert.deepEqual(unavailable.endpoint,pending.endpoint)
  assert.deepEqual(command('review','--draft',d.draft.draftId).endpoint,pending.endpoint)
  assert.deepEqual(command('history',d.draft.draftId).rounds.at(-1).endpoint,pending.endpoint)
  assert.deepEqual(unavailable.plugins,[])
})

test('DSH mounts the Skill but a missing bound MCP tool defers only its caller', {skip},async()=>{
  const skills=['dependent','independent'].map(name=>({name,entryId:'skill:'+name,entryVersion:'b'.repeat(64),
    files:[{path:'SKILL.md',content:'---\nname: '+name+'\ndescription: Test tool visibility\n---\nCheck the input.'}]}))
  const ids=skills.map(s=>s.entryId)
  const binding={ref:'tool:lookup',owner:ids[0],entryId:'mcp:example/lookup',version:'a'.repeat(40),required:true,tool:'mcp__fixture__unavailable'}
  const jointCheck=await checkPluginCombination([],skills,[binding])
  assert.equal(jointCheck.status,'failed')
  assert.ok(jointCheck.configurationVerified,jointCheck.reason)
  assert.match(jointCheck.reason,/mcp__fixture__unavailable/)
  assert.equal(jointCheck.bindings[0].hostVisible,false)
  assert.deepEqual(jointCheck.conflicts,[])
  const progress=componentProgress({receipt:{entries:skills.map(s=>({type:'skill',stable_id:s.name}))},
    localInventory:{status:'added',entryIds:ids},lastBuild:{entryIds:ids,formalEntryIds:ids,totalCount:2,jointCheck}})
  assert.deepEqual(progress.candidateEntryIds,[ids[0]])
  assert.deepEqual(progress.componentCounts,{candidate:1,formal:1})
  assert.equal(creationEndpoint({...progress,ready:false,admissionStopped:true}).code,'E03')
  assert.deepEqual(progress.usableEntryIds,[ids[1]])

  // The graph carries both observations. A missing host tool only affects its caller.
  const rows=skills.map(s=>({id:s.entryId,version:s.entryVersion,entry:{type:'skill',trust:'formal'},
    installationCheck:{reportSha256:'c'.repeat(64)}}))
  const implementations=rows.map(({id,version})=>({id,userEntry:{version}}))
  const graph=await paperGraph({...progress,ready:false,draft:{draftId:'a-'+'e'.repeat(20)},review:{digest:'d'.repeat(64)}},
    jointCheck,{implementations,capabilities:[],relations:[],unresolved:[]},rows)
  assert.deepEqual(graph.nodes.map(n=>[n.entryId,n.installationStatus,n.runStatus]),
    [[ids[0],'formal','candidate'],[ids[1],'formal','formal']])
  assert.equal(graph.readyForReview,false)
  assert.equal(graph.jointCheck.bindings[0].hostVisible,false)
  assert.ok(graph.reviewGaps.includes('unavailable-in-run:'+ids[0]))
})

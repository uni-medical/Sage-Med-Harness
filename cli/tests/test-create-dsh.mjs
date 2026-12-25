// LOCKED: false
import {test} from 'node:test'
import {mkdir,mkdtemp,rm,writeFile,readFile,symlink} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {scriptedDsh} from './fixtures/paper-dsh.mjs'
import {mcpManagedBlock} from '../core/installer/engine/mcp.ts'
import {checkPluginCombination,observeDraftTool,withJointProfile} from '../commands/create/paper2plugin/joint.ts'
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
  const {env:settings,mock}=await scriptedDsh(tmp)
  const env={...process.env,DSH_MED_USER_INVENTORY:join(tmp,'user'),DSH_MED_FORMAL_INVENTORY:join(tmp,'formal'),...settings}
  let serial=0
  function command(...args){
   env.P2C_SEQUENCE_POSITION=join(tmp,'cursor-'+serial++)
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

test('DSH exposes no authoring tools and sends the configured maximum with thinking off to a DeepSeek V4 gateway',{skip},async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'p2c-settings-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const {env:settings}=await scriptedDsh(tmp)
  const env={...process.env,...settings,P2C_SETTINGS_LOG:join(tmp,'requests'),P2C_SEQUENCE_POSITION:join(tmp,'cursor'),
    SYNTHETIC_REPLY:'{"value":true}'}
  const script=`import {runDshSession} from './cli/commands/create/paper2plugin/dsh-session.ts'
    import {loadSettings} from './cli/commands/metaharness/settings.ts'
    const cfg=await loadSettings()
    for (const model of ['deepseek-v4.1-flash-1017','deepseek-fixture']) {
      await runDshSession('Return a JSON object',[],{...cfg,model,maxTokens:393216,contextWindow:1000000})
    }`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:60000})
  assert.equal(proc.status,0,proc.stderr.slice(-500))
  const rows=(await readFile(env.P2C_SETTINGS_LOG,'utf8')).trim().split('\n').map(r=>JSON.parse(r))
  assert.deepEqual(rows,[{dsh:true,tools:[],model:'deepseek-v4.1-flash-1017',maxTokens:393216,thinking:{type:'disabled'}},
    {dsh:true,tools:[],model:'deepseek-fixture',maxTokens:393216}])
})

test('a DSH paper task discovers only the supplied Skill even with an unrelated bundled root',{skip},async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'p2c-skill-root-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const {env:settings}=await scriptedDsh(tmp)
  const bundled=join(tmp,'bundled')
  await mkdir(join(bundled,'unrelated-probe'),{recursive:true})
  await writeFile(join(bundled,'unrelated-probe','SKILL.md'),
    '---\nname: unrelated-probe\ndescription: An unrelated bundled Skill.\n---\nDo not use this.\n')
  const env={...process.env,...settings,DSH_BUNDLED_SKILL_DIR:bundled,P2C_SETTINGS_LOG:join(tmp,'requests'),
    P2C_EXPECT_SKILL_NAME:'scope-probe',P2C_SEQUENCE_POSITION:join(tmp,'cursor'),
    SYNTHETIC_REPLY:'{"results":[{"count":1}]}'}
  const script=`import assert from 'node:assert/strict'
    import {runDshSession} from './cli/commands/create/paper2plugin/dsh-session.ts'
    const name='scope-probe',body='Count the supplied synthetic items.'
    const manifest='---\\nname: '+name+'\\ndescription: Count synthetic items.\\n---\\n'+body+'\\n'
    const result=await runDshSession('Call skill with {"name":"scope-probe"} once, then count one item.',[{name,manifest,body}])
    assert.deepEqual(result.loaded,[name])
    assert.equal(result.response,'{"results":[{"count":1}]}')
    assert.equal(result.loadRetries,0)`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:120000})
  assert.equal(proc.status,0,proc.stderr.slice(-800))
  const rows=(await readFile(env.P2C_SETTINGS_LOG,'utf8')).trim().split('\n').map(r=>JSON.parse(r))
  assert.equal(rows.length,2)
  assert(rows.every(row=>row.dsh&&row.tools.length===1&&row.tools[0]==='skill'))
})

test('concurrent DSH drafts keep separate private author reports',{skip},async t=>{
  const {env,tmp}=await fixtureRun(t)
  env.P2C_SEQUENCE_POSITION=join(tmp,'parallel')
  env.SYNTHETIC_REPLY='{"generated":true}'
  const script=`import assert from 'node:assert/strict'
    import {callDshAuthor,recordDshAuthors} from './cli/commands/create/paper2plugin/dsh-session.ts'
    import {intakeHash} from './cli/core/shared/fs-lock.ts'
    const create=prompt=>recordDshAuthors(()=>callDshAuthor('4-04',prompt))
    const ids=new Set()
    for (const [index,record] of (await Promise.all(['draftA','draftB'].map(create))).entries()) {
      assert.deepEqual(record.authorSessions,[record.result.session])
      const [author]=record.authorSessions
      assert.equal(author.stage,'4-04')
      assert.equal(author.promptSha256,intakeHash(index===0?'draftA':'draftB'))
      ids.add(author.sessionId)
    }
    assert.equal(ids.size,2)
    const untouched=await recordDshAuthors(async()=>null)
    assert.deepEqual(untouched.authorSessions,[])`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:60000})
  assert.equal(proc.status,0,proc.stderr.slice(-500))
})

test('DSH resumes an interrupted original check review without borrowing the vote for the replacement',{skip},async t=>{
  const {env,tmp}=await fixtureRun(t)
  const previous="export async function runtimeCheck(ctx,assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx,assert,{runTask}){\n"+
    "  const second='first'\n  assert.notEqual(second,'first')\n"+
    "  await runTask({prompt:second,responses:['ok']})\n}\n"
  const source=previous.replace("second='first'","second='second'")
  const coverage=[{id:1,assertions:[4],missing:[]}]
  const answers=[{edits:[]},{issues:[{line:4,relatedLine:3,kind:'state-overlap'}],coverage},
    {reviews:[{line:4,verdict:'defect',evidence:[3,4]}]},{checksMjs:source},{issues:[],coverage}]
  Object.assign(env,{P2C_SEQUENCE_POSITION:join(tmp,'original'),DSH_MED_BATCH_QUOTA_DIR:join(tmp,'quota'),
    P2C_STREAM_USAGE:'1',P2C_SCRIPT_SCENARIOS:'1',SYNTHETIC_SEQUENCE:JSON.stringify(answers.map(x=>JSON.stringify(x)))})
  const script=`import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {readFile} from 'node:fs/promises'
    import {generateChecksForDraft} from './cli/commands/create/paper2plugin/checks-gen.ts'
    import {initBatchQuota,readBatchQuota} from './cli/commands/metaharness/batch-quota.ts'
    const quota=process.env.DSH_MED_BATCH_QUOTA_DIR
    const objective='Observe the second action independently.'
    const item={type:'dsh-plugin',id:'scope-check',role:'permissions',functionIds:[],expected:[objective],evidence:[],
      mechanism:{intervention:objective,observableEffect:objective,negativeControl:objective}}
    const draft={draftId:'a-'+'2'.repeat(20),status:'produced',query:objective,
      input:['index.mjs','tests.mjs'].map(filename=>({filename,content:'export const v=true'})),
      receipt:{entries:[{type:item.type,harness:{role:item.role}}]},selectedChecksTarget:{item,needs:[]}}
    const out=join(${JSON.stringify(tmp)},'revised.mjs')
    const run=()=>generateChecksForDraft(draft,out,{previous:${JSON.stringify(previous)},feedback:['Review overlapping state']})
    await initBatchQuota(quota,1,0,2)
    await assert.rejects(run(),error=>error.retryable&&error.kind==='quota')
    assert.equal((await readBatchQuota(quota)).requests,2)
    await assert.rejects(readFile(out),{code:'ENOENT'})
    await initBatchQuota(quota,1,0,5)
    const checked=await run()
    assert.equal((await readBatchQuota(quota)).requests,5)
    assert.equal(await readFile(out,'utf8'),${JSON.stringify(source)})
    assert.equal(checked.sessions.length,4)
    assert.equal(new Set(checked.sessions.map(s=>s.sessionId)).size,4)
    assert.equal(checked.usage.totalTokens,8)`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:135000})
  assert.equal(proc.status,0,proc.stderr.slice(-1400))
})

test('DSH resumes independent scenario readers after two quota pauses without charging earlier replies again',{skip},async t=>{
  const {env,tmp,fixture}=await fixtureRun(t)
  const source="export async function runtimeCheck(ctx,assert){\n  assert.ok(ctx)\n}\n"+
    "export async function integrationCheck(ctx,assert,{runTask}){\n  await runTask({prompt:'probe',responses:['ok']})\n}\n"
  const answers=[source,JSON.stringify({issues:[{line:2,relatedLine:1,kind:'state-overlap'}]}),
    JSON.stringify({reviews:[{line:2,verdict:'refuted',evidence:[1,2]}]}),
    JSON.stringify({reviews:[{line:2,verdict:'refuted',evidence:[1,5]}]})]
  Object.assign(env,{P2C_SEQUENCE_POSITION:join(tmp,'readers'),DSH_MED_BATCH_QUOTA_DIR:join(tmp,'quota'),
    P2C_STREAM_USAGE:'1',P2C_SCRIPT_SCENARIOS:'1',SYNTHETIC_SEQUENCE:JSON.stringify([...answers,...answers])})
  const script=`import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {readFile} from 'node:fs/promises'
    import {generateChecksForDraft} from './cli/commands/create/paper2plugin/checks-gen.ts'
    import {initBatchQuota,readBatchQuota} from './cli/commands/metaharness/batch-quota.ts'
    const quota=process.env.DSH_MED_BATCH_QUOTA_DIR
    const draft={draftId:'a-'+'1'.repeat(20),status:'produced',query:'Check an independent action',input:[],
      receipt:{entries:[{type:'dsh-plugin',harness:{role:'contextMemory'}}]},
      materialFiles:['index.mjs','tests.mjs'].map(name=>({path:join(${JSON.stringify(fixture)},name)}))}
    const out=join(${JSON.stringify(tmp)},'checks.mjs')
    const run=()=>generateChecksForDraft(draft,out)
    for(const limit of [2,3]){
      await initBatchQuota(quota,1,0,limit)
      await assert.rejects(run(),error=>error.retryable&&error.kind==='quota')
      assert.equal((await readBatchQuota(quota)).requests,limit)
      await assert.rejects(readFile(out),{code:'ENOENT'})
    }
    const receipts=new Set()
    for(const limit of [4,8]){
      await initBatchQuota(quota,1,0,limit)
      const checked=await run()
      assert.equal((await readBatchQuota(quota)).requests,limit)
      assert.equal(await readFile(out,'utf8'),${JSON.stringify(source)})
      assert.equal(checked.sessions.length,4)
      assert.equal(checked.usage.totalTokens,8)
      for(const s of checked.sessions)receipts.add(s.sessionId)
      assert.equal(receipts.size,limit)
    }`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:130000})
  assert.equal(proc.status,0,proc.stderr.slice(-1400))
})

test('an unfinished research draft replays only its own complete author replies with distinct occurrences',{skip},async t=>{
  const {env,tmp}=await fixtureRun(t)
  env.P2C_SEQUENCE_POSITION=join(tmp,'resume-authors')
  env.SYNTHETIC_REPLY='{"needs":[]}'
  const script=`import assert from 'node:assert/strict'
    import {readdir,readFile,writeFile} from 'node:fs/promises'
    import {join} from 'node:path'
    import {callDshAuthor,recordDshAuthors,DshTaskInterruption} from './cli/commands/create/paper2plugin/dsh-session.ts'
    const directory=${JSON.stringify(tmp)},checkpoint={directory,scope:'unchanged draft'}
    const prior=[]
    const once=()=>callDshAuthor('1-02','Read the frozen source exactly.')
    await assert.rejects(recordDshAuthors(async()=>{
      prior.push(await once(),await once())
      throw new DshTaskInterruption('batch deadline',true,0,'quota')
    },checkpoint), /batch deadline/)
    const resumed=await recordDshAuthors(async()=>[await once(),await once(),await once()],checkpoint)
    assert.deepEqual(resumed.result.slice(0,2),prior)
    assert.deepEqual(resumed.resumedAuthorSessions,prior.map(r=>r.session.sessionId))
    assert.equal(new Set(resumed.authorSessions.map(r=>r.sessionId)).size,3)
    const completed=await recordDshAuthors(once,checkpoint)
    assert.deepEqual(completed.resumedAuthorSessions,[])
    assert(!resumed.authorSessions.some(s=>s.sessionId===completed.result.session.sessionId))
    const edited=await recordDshAuthors(once,{...checkpoint,scope:'new feedback'})
    assert.deepEqual(edited.resumedAuthorSessions,[])
    assert(!resumed.authorSessions.some(s=>s.sessionId===edited.result.session.sessionId))
    const root=join(directory,'author-checkpoints')
    const pending={...checkpoint,scope:'interrupted response to verify'}
    let observation
    await assert.rejects(recordDshAuthors(async()=>{
      observation=await once()
      throw new DshTaskInterruption('rate limited',true,6,'rate-limit')
    },pending),/rate limited/)
    const state=JSON.parse(await readFile(join(root,'active.json'),'utf8'))
    assert.equal(state.open,true)
    const attempt=join(root,state.attempt),files=await readdir(attempt)
    const path=join(attempt,files[0])
    const saved=JSON.parse(await readFile(path,'utf8'))
    assert.equal(saved.session.sessionId,observation.session.sessionId)
    await writeFile(path,JSON.stringify({...saved,content:'different reply'}))
    await assert.rejects(recordDshAuthors(once,pending),/author checkpoint changed/)`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:120000})
  assert.equal(proc.status,0,proc.stderr.slice(-800))
})

test('DSH grouped case author replies replay exact rows after a preparation pause',{skip},async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'p2c-batch-authors-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const {env:settings}=await scriptedDsh(tmp)
  const env={...process.env,...settings,P2C_SEQUENCE_POSITION:join(tmp,'cursor'),P2C_SETTINGS_LOG:join(tmp,'requests'),
    SYNTHETIC_REPLY:'<answer id="1">\n{"value":1}\n</answer>\n<answer id="2">\n{"value":2}\n</answer>'}
  const script=`import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {callDshAuthor,recordDshAuthors,DshTaskInterruption} from './cli/commands/create/paper2plugin/dsh-session.ts'
    import {createCaseAuthorBatch,verifyCaseAuthorBatchRecord} from './cli/commands/create/paper2plugin/case-author-batch.ts'
    import {preparationOrigin,preparationCheckpoint} from './cli/commands/create/paper2plugin/case-feedback.ts'
    import {entryAddAcceptanceDigest} from './cli/commands/create/entry-add-draft.ts'
    import {requiredResults} from './cli/commands/create/paper2plugin/skill-coverage.ts'
    import {snapshotDigest} from './cli/core/shared/snapshot-digest.ts'
    import {retainInterruptedPreparation} from './docs/examples/metaharness/paper-batch-checks.mjs'
    const root=${JSON.stringify(tmp)},group=createCaseAuthorBatch(),observations=new Map()
    const scopes=['first','second']
    const entryId='skill:user/added/'+'a'.repeat(24)
    const needs=[{id:'total',output:'return sum',success:'all terms included'}]
    const draft={draftId:'a-'+'2'.repeat(20),revision:1,paper:{targetType:'auto'},input:[],receipt:{
      schemaVersion:1,routingPlan:{schemaVersion:1,needs,items:[{id:'second',type:'skill',functionIds:['total']}]},
      outcomes:[{id:'second',entryId,outcome:'generated'}]}}
    const basis={draftId:draft.draftId,acceptanceSha256:entryAddAcceptanceDigest(draft),targetId:'second',
      contextSha256:'a'.repeat(64),criteriaSha256:snapshotDigest(requiredResults(needs)),criteriaCount:2}
    const checkpoint=async(scope,dir)=>{
      const evidenceDirectory=join(dir,'checks')
      if(scope==='first')return {directory:join(dir,'preparation'),scope:'scope '+scope,evidenceDirectory}
      const file=join(evidenceDirectory,'second.cases.json')
      const directory=join(dir,'inventory/repairs/case-preparation',preparationCheckpoint(basis,file))
      return {directory,scope:(await preparationOrigin(directory,basis,file)).key,evidenceDirectory}
    }
    const attempt=async(scope,paused,dir=join(root,scope))=>recordDshAuthors(async()=>{
      const reply=await callDshAuthor('5-03-cases','Read only '+scope)
      if(paused){
        observations.set(scope,reply)
        throw new DshTaskInterruption('batch deadline',true,0,'quota')
      }
      return reply
    },await checkpoint(scope,dir))
    await Promise.all(scopes.map(scope=>group.run(scope,join(root,scope,'checks'),()=>assert.rejects(attempt(scope,true),/batch deadline/))))
    const prior=scopes.map(scope=>observations.get(scope))
    assert.equal(prior[0].session.sessionId,prior[1].session.sessionId)
    assert.notEqual(prior[0].session.batch.item,prior[1].session.batch.item)
    const failure={target:'second',entryId,casePreparation:{scope:basis,failure:{kind:'interrupted'},priorFeedback:[],
      sessions:[prior[1].session],interruption:{kind:'quota',retryable:true,attempts:0}}}
    const moved=join(root,'moved')
    await retainInterruptedPreparation(join(root,'second'),moved,draft,failure)
    await assert.rejects(attempt('second',true,moved),/batch deadline/)
    await retainInterruptedPreparation(moved,join(root,'resumed'),draft,failure)
    for(const [i,scope] of scopes.entries()){
      const dir=join(root,i===0?scope:'resumed')
      const result=await attempt(scope,false,dir)
      assert.deepEqual(result.result,prior[i])
      assert.deepEqual(result.resumedAuthorSessions,[prior[i].session.sessionId])
      assert.equal(JSON.parse(result.result.content).value,prior[i].session.batch.item)
      await verifyCaseAuthorBatchRecord(join(dir,'checks'),result.result.session,'Read only '+scope,result.result.content)
    }`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:120000})
  assert.equal(proc.status,0,proc.stderr.slice(-1800))
  const requests=(await readFile(env.P2C_SETTINGS_LOG,'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(requests.length,1)
  assert(requests[0].dsh&&requests[0].tools.length===0)
})

test('DSH chooses an existing Python lock and a failed author cannot trigger an arbitrary switch',{skip},async t=>{
  const {env,tmp}=await fixtureRun(t)
  const script=`import {chooseEnvironment} from './cli/commands/create/python-install-feedback.ts'
    const locks=[1,2].map(n=>({path:'/private/lock',digest:String(n).repeat(64),
      wheels:[{name:'demo-'+n+'.0-py3-none-any.whl',sha256:'0'.repeat(64)}]}))
    const ctx={issue:{kind:'missing-module',module:'demo'},required:['demo'],dependencies:[],locks,prior:[]}
    const {decision,lock}=await chooseEnvironment(ctx,locks,false)
    console.log(JSON.stringify({decision,selected:lock?.digest}))`
  env.P2C_SEQUENCE_POSITION=join(tmp,'python')
  env.SYNTHETIC_SEQUENCE=JSON.stringify(['{"choice":9}','{"choice":2}'])
  const run=()=>{
    const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:60000})
    assert.equal(proc.status,0,proc.stderr.slice(-300))
    assert.doesNotMatch(proc.stdout,/private\/lock|P2C_SYNTHETIC/)
    return JSON.parse(proc.stdout)
  }
  const changed=run()
  assert.equal(changed.selected,'2'.repeat(64))
  assert.equal(changed.decision.rejections,1)
  assert.deepEqual(changed.decision.sessions.map(s=>s.stage),['5-05-environment','5-05-environment'])
  assert.equal(new Set(changed.decision.sessions.map(s=>s.sessionId)).size,2)
  delete env.P2C_SYNTHETIC
  const missing=run()
  assert.equal(missing.decision.by,'unavailable')
  assert.equal(missing.selected,undefined)
})

test('DSH stops after six rejected proposals and accepts reviewed role checks', {skip}, async t=>{
  const {fixture,command,base,d,tmp,env}=await fixtureRun(t)
  const failed=command('checks','--draft',d.draft.draftId,'--out',join(tmp,'invalid.mjs'))
  assert.equal(failed.endpoint.code,'E02')
  assert.deepEqual(failed.components,d.components)
  assert.deepEqual(failed.buildArgs,[])
  assert.equal(failed.checkFailures.length,1)
  const preparation=failed.checkFailures[0].checkPreparation
  assert.equal(preparation.scope.draftId,d.draft.draftId)
  assert.deepEqual(preparation.priorFeedback,[])
  assert.equal(preparation.feedback.length,3)
  assert.equal(preparation.sessions.length,3)
  assert(preparation.sessions.every(s=>s.stage==='5-02'))
  const failedAgain=command('checks','--draft',d.draft.draftId,'--out',join(tmp,'invalid-again.mjs'))
  const again=failedAgain.checkFailures[0].checkPreparation
  assert.deepEqual(again.scope,preparation.scope)
  assert.deepEqual(again.priorFeedback,preparation.feedback)
  assert.equal(new Set([...preparation.sessions,...again.sessions].map(s=>s.sessionId)).size,6)
  await assert.rejects(readFile(join(tmp,'invalid-again.mjs')),{code:'ENOENT'})
  assert.deepEqual(failedAgain.buildArgs,[])
  assert.equal(command('review','--draft',d.draft.draftId).endpoint,null)
  // Five malformed responses, then valid ESM with only a default export.
  // None may consume a host recheck or replace the approved implementation.
  const plugin=await readFile(join(fixture,'index.mjs'),'utf8')
  const wrongEntry=plugin.replace('export function apply(', 'export default function apply(')
  assert.notEqual(wrongEntry,plugin)
  env.SYNTHETIC_SEQUENCE=JSON.stringify([...Array(5).fill('invalid json'),
    JSON.stringify({plugin:wrongEntry,reason:'test a missing named host entry'})])
  const invalid=command(...base,'--checks',join(fixture,'repair-demo/independent.mjs'),'--repair')
  assert.equal(invalid.components[0].status, 'candidate')
  assert.equal(invalid.endpoint.code,'E02')
  assert.equal(invalid.repairs[0]?.status,'no-progress')
  assert.equal(invalid.repairs[0]?.proposalAttempts,6)
  assert.equal(invalid.repairs[0]?.actualRechecks,0)
  assert.match(invalid.repairs[0].reason,/named export apply/)
  delete env.SYNTHETIC_SEQUENCE
  const valid=command(...base,'--checks','contextMemory='+join(fixture,'independent.mjs'),'--freeze-checks','--repair')
  assert.equal(valid.ready,true)
  assert.deepEqual(valid.endpoint,{code:'E04',label:'完整交付'})
  assert.equal(valid.components[0].status,'formal')
  assert.equal(command('history',d.draft.draftId).rounds.at(-1).components[0].status,'formal')
  assert.equal(command('review','--draft',d.draft.draftId).ready,true)
})

test('DSH rechecks a corrected generated module without changing the input file', {skip}, async t=>{
  const {fixture,command,base,d,env,tmp}=await fixtureRun(t)
  const clean=await readFile(join(fixture,'independent.mjs'),'utf8')
  const output=join(tmp,'checks.mjs')
  // Unknown tool methods are rejected before a generated check is frozen.
  env.SYNTHETIC_REPLY=clean.replace("  const assembled =", "  assert.ok(Array.isArray(ctx.tools.list()))\n  const assembled =")
  assert.equal(command('checks','--draft',d.draft.draftId,'--out',output).components[0].status,'candidate')
  await assert.rejects(readFile(output),{code:'ENOENT'})
  // Keep a real runtime defect in a DSH-produced check with its own receipt.
  // Only the method name may be corrected, never the assertion or input.
  const wrong=clean.replace('runTask({prompt:', 'runTask({after:async agent=>{assert.ok(await ctx.sessionQuery.getSession(agent.id))},prompt:')
  env.SYNTHETIC_REPLY=wrong
  assert.equal(command('checks','--draft',d.draft.draftId,'--out',output).components[0].status,'candidate')
  assert.equal(await readFile(output,'utf8'),wrong)
  env.SYNTHETIC_REPLY=JSON.stringify({decision:'correct',line:wrong.split('\n').findIndex(line=>line.includes('ctx.sessionQuery.getSession'))+1,before:'ctx.sessionQuery.getSession(',after:'ctx.sessionQuery.readSession(',reason:'Use documented DSH API'})
  const fixed=command(...base,'--checks',output,'--repair-rounds','1')
  assert.equal(fixed.ready,true,fixed.blockedReason)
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
    assert.ok(calls.every(c=>c.dsh))
    assert.deepEqual(calls.map(c=>c.truncated),[false,false,true,...Array(8).fill(false)])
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


async function reminderGeneration(fixture,supportedRoles) {
  const source=join(fixture,'method-note.md')
  const mechanisms=['contextMemory','evaluationFeedback','permissions','orchestration'].map((role,i)=>({
    role,status:i<supportedRoles?'supported':'unsupported',reason:'synthetic',description:'synthetic',
    evidence:i<supportedRoles?[{passageId:0,quote:i===0?'在每次构建模型上下文时，加入固定的证据要求。':'拒绝空字符串和超过 2000 字符的配置。'}]:[],
    ...(i<supportedRoles?{hook:'systemPrompt.section',...(i===0
      ?{state:'history',intervention:'append a reminder',observableEffect:'extra section'}
      :{state:'proposed message length',intervention:'reject empty or overlong messages',observableEffect:'invalid override rejected'})}:{}),
  }))
  const analysis=JSON.stringify({documentType:'report',summary:'synthetic',mechanisms})
  const implementation=JSON.stringify({description:'Synthetic reminder',plugin:await readFile(join(fixture,'index.mjs'),'utf8'),
    tests:await readFile(join(fixture,'tests.mjs'),'utf8'),limitations:[]})
  return {source,analysis,implementation}
}

test('DSH installs two independent actions in one role, checks by target and revises just one implementation', {skip}, async t=>{
  const {fixture,command,env,tmp}=await fixtureRun(t)
  const {createHash}=await import('node:crypto')
  const {source,analysis,implementation}=await reminderGeneration(fixture,1)
  const note=join(tmp,'two.md'),quote='另设可单独开关的格式约束，在提示中要求输出合法 JSON。'
  const text=await readFile(source,'utf8')+'\n'+quote
  await writeFile(note,text)
  const sha256=createHash('sha256').update(text).digest('hex')
  const plan=JSON.parse(analysis),main=plan.mechanisms[0]
  plan.mechanisms.push({...main,description:'independent format constraint',state:'requested output format',
    intervention:'specify the output format',observableEffect:'context requires JSON',evidence:[{passageId:0,quote}],
    separation:{onlyThis:'only the format section appears',withoutThis:'the evidence section remains without the format section'}})
  const format=s=>s.replaceAll('medical-evidence','reply-format').replaceAll('结果应包含证据来源、日期和未解决项。','输出合法 JSON。')
  const second=format(implementation).replace('Synthetic reminder','Format constraint')
  env.DSH_MED_ROLE_CONCURRENCY='1'
  const extra=plan.mechanisms.at(-1)
  const invalid={...plan,mechanisms:[...plan.mechanisms.slice(0,-1),{...extra,evidence:main.evidence}]}
  const decisions=[{index:0,verdict:'distinct',quote,lost:'no JSON formatting constraint',preserved:'the original evidence reminder remains'}]
  env.SYNTHETIC_SEQUENCE=JSON.stringify([JSON.stringify(invalid),JSON.stringify({replacements:[extra]}),
    JSON.stringify({decisions}),implementation,second])
  const d=command('draft','Two independent context rules','--from',note)
  assert.equal(d.generation.generated,2,JSON.stringify(d.generation))
  const [a,b]=d.outcomes
  assert.equal(a.id,'context-memory')
  assert.match(b.id,/^context-memory-[0-9a-f]{12}$/)
  assert.notEqual(a.entryId,b.entryId)
  assert.deepEqual(d.mechanisms.mechanisms.filter(m=>m.status==='supported').map(m=>m.targetId),[a.id,b.id])
  assert.deepEqual(d.mechanisms.mechanisms.find(m=>m.targetId===b.id).evidence,[{sha256,quote}])
  const sourceChecks=await readFile(join(fixture,'independent.mjs'),'utf8')
  const previousChecks=join(tmp,'previous-checks.mjs'),firstChecks=join(tmp,'revised-checks.mjs')
  const otherChecks=join(tmp,'format-checks.mjs')
  const expectation="assert.equal(section.text, '结果应包含证据来源、日期和未解决项。')"
  const incorrect="assert.equal(section.text, '不符的预期')"
  assert.equal(sourceChecks.split(expectation).length,2)
  const previousSource=sourceChecks.replace(expectation,incorrect)
  await writeFile(previousChecks,previousSource)
  await writeFile(otherChecks,format(sourceChecks))
  env.SYNTHETIC_SEQUENCE=JSON.stringify([JSON.stringify({edits:[{before:incorrect,after:expectation}]})])
  const checks=command('checks','--draft',d.draft.draftId,'--target',a.id,'--out',firstChecks,
    '--previous',previousChecks,'--feedback','Compare the context requirement with the source')
  assert.equal(checks.generated.length,1)
  const [script]=checks.generated
  assert.equal(script.revised,true)
  assert.equal(script.sessions.length,2)
  assert.ok(script.sessions.every(s=>s.stage==='5-02'))
  assert.equal(new Set(script.sessions.map(s=>s.sessionId)).size,2)
  assert.equal(await readFile(previousChecks,'utf8'),previousSource)
  assert.equal(await readFile(firstChecks,'utf8'),sourceChecks)
  // A caller may disappear after the check has been written. Retry the
  // same request from a new CLI process and recover the actual DSH receipt.
  env.SYNTHETIC_SEQUENCE=JSON.stringify(['an unexpected additional author request'])
  const resumed=command('checks','--draft',d.draft.draftId,'--target',a.id,'--out',firstChecks,
    '--previous',previousChecks,'--feedback','Compare the context requirement with the source')
  assert.deepEqual(resumed.generated,checks.generated)
  assert.equal(await readFile(firstChecks,'utf8'),sourceChecks)
  const v=command('build','--draft',d.draft.draftId,'--accept',d.review.digest,'--freeze-checks',
    '--checks',b.id+'='+otherChecks,'--checks',a.id+'='+firstChecks)
  assert.equal(v.ready,true,JSON.stringify({reason:v.blockedReason,checks:v.components?.map(c=>c.reason)}))
  assert.deepEqual(v.componentCounts,{candidate:0,formal:2})
  assert.equal(v.jointCheck.status,'passed')
  const resumedBuild=command('build','--draft',d.draft.draftId,'--resume')
  assert.equal(resumedBuild.ready,true)
  assert.deepEqual(resumedBuild.graph.nodes.map(n=>[n.entryId,n.reportSha256]),
    v.graph.nodes.map(n=>[n.entryId,n.reportSha256]))
  env.SYNTHETIC_SEQUENCE=JSON.stringify([second.replace('order: 42','order: 43')])
  const revised=command('revise','--draft',d.draft.draftId,'--target',b.id,'--feedback','Adjust only the format section order')
  assert.deepEqual(revised.outcomes[0],a)
  assert.deepEqual(revised.draft.receipt.routingPlan,d.draft.receipt.routingPlan)
  assert.equal(revised.outcomes[1].id,b.id)
  assert.equal(revised.outcomes[1].outcome,'generated')
  assert.notEqual(revised.outcomes[1].entryId,b.entryId)
  // No scripted model replies remain. Reuse the exact reviewed plan,
  // including the other mechanism of the same role.
  env.SYNTHETIC_SEQUENCE='[]'
  const moduleFile=join(tmp,'local.mjs'),testFile=join(tmp,'local-tests.mjs')
  const supplied=JSON.parse(second)
  await writeFile(moduleFile,supplied.plugin.replace('order: 42','order: 44'))
  await writeFile(testFile,supplied.tests)
  const local=command('revise','--draft',revised.draft.draftId,'--target',b.id,'--feedback','Use the supplied order',
    '--module',moduleFile,'--tests',testFile)
  assert.deepEqual(local.outcomes[0],a)
  assert.deepEqual(local.draft.receipt.routingPlan,d.draft.receipt.routingPlan)
  assert.equal(local.outcomes[1].outcome,'generated')
  assert.notEqual(local.outcomes[1].entryId,revised.outcomes[1].entryId)
  assert.equal(local.draft.parentDraftId,revised.draft.draftId)
  assert.match(local.draft.feedback.join(' '),/Adjust only the format section order/)
  assert.equal(local.draft.feedback.at(-1),'Use the supplied order')
  assert.equal(local.draft.input.find(f=>f.filename===b.id+'.paper.json').content,
    revised.draft.input.find(f=>f.filename===b.id+'.paper.json').content)
  assert.throws(()=>command('revise','--draft',local.draft.draftId,'--target',b.id,'--feedback','Again',
    '--module',moduleFile,'--tests',testFile),/no implementation or self-test change/)
  assert.throws(()=>command('revise','--draft',d.draft.draftId,'--target',b.id,'--feedback','Incomplete',
    '--module',moduleFile),/local revision requires/)
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,v.components)
})

test('DSH recovers two malformed first drafts using only the framed output and the prior generation summary', {skip}, async t=>{
  const {fixture,command,env,tmp}=await fixtureRun(t)
  const {source,analysis,implementation}=await reminderGeneration(fixture,1)
  const {description,limitations,plugin,tests}=JSON.parse(implementation)
  const framed=[JSON.stringify({description,limitations}),plugin,tests].map((s,i)=>
    '<answer id="'+(i+1)+'">\n'+s+'\n</answer>').join('\n')
  env.P2C_PLUGIN_RETRY_LOG=join(tmp,'retries')
  env.SYNTHETIC_SEQUENCE=JSON.stringify([analysis,'{','{',framed])
  const d=command('draft','Synthetic reminder','--from',source)
  assert.equal(d.generation.generated,1)
  assert.equal(d.generation.warnings,0)
  assert.deepEqual(d.componentCounts,{candidate:1,formal:0})
  const log=(await readFile(env.P2C_PLUGIN_RETRY_LOG,'utf8')).trim().split('\n').map(row=>JSON.parse(row))
  assert.deepEqual(log,[
    {dsh:true,mode:'json',prior:[[1,'json',false,true]],blocks:[],json:true},
    {dsh:true,mode:'complete-source',prior:[[1,'json',false,true],[2,'json',false,true]],blocks:['1','2','3'],json:false},
  ])
})

test('DSH keeps failed unit checks on the draft and out of portable plugin evidence', {skip}, async t=>{
  const {fixture,command,env,tmp}=await fixtureRun(t)
  const {source,analysis,implementation}=await reminderGeneration(fixture,1)
  const scratch=await mkdtemp(join(tmp,'预检 #20% '))
  env.TMPDIR=scratch
  const failing=JSON.parse(implementation)
  failing.tests=failing.tests.replace('assert.equal(message(),', "assert.equal('mismatch',")
  env.SYNTHETIC_SEQUENCE=JSON.stringify([analysis,JSON.stringify(failing),'invalid','invalid','invalid','invalid'])
  const d=command('draft','Synthetic reminder','--from',source)
  assert.equal(d.generation.generated,1)
  assert.equal(d.generation.warnings,1)
  assert.deepEqual(d.componentCounts,{candidate:1,formal:0})
  const warning=d.outcomes[0].precheckWarning
  assert.match(warning,/pre-freeze unit test failed/)
  assert.match(warning,/tests\.mjs:\d+/)
  assert.doesNotMatch(warning,/med-prefreeze-|%20%23|预检 #/)
  assert.equal(d.mechanisms.mechanisms[0].precheckWarning,warning)
  const {targetFiles}=await import('../commands/create/entry-add-auto.ts')
  const files=targetFiles(d.draft,d.draft.receipt.outcomes[0])
  const paper=JSON.parse(files.find(f=>f.filename==='paper.json').content)
  assert.ok(paper.evidence.length)
  assert.equal(Object.hasOwn(paper,'precheckWarning'),false)
  assert.ok(!JSON.stringify(files).includes('pre-freeze unit test failed'))
})

test('DSH keeps one usable role when another failed generation, also after a local revision', {skip}, async t=>{
  const {fixture,command,env}=await fixtureRun(t)
  const {source,analysis,implementation}=await reminderGeneration(fixture,2)
  env.DSH_MED_ROLE_CONCURRENCY='1'
  env.SYNTHETIC_SEQUENCE=JSON.stringify([analysis,'bad generation',implementation,'bad','bad','bad'])
  const d=command('draft','Synthetic reminder','--from',source)
  assert.equal(d.generation.planned,2)
  assert.notEqual(d.mechanisms.mechanisms[0].intervention,d.mechanisms.mechanisms[1].intervention)
  assert.equal(d.generation.generated,1)
  assert.equal(d.generation.failed,1)
  const partial=command('build','--draft',d.draft.draftId,'--accept',d.review.digest,'--checks','contextMemory='+join(fixture,'independent.mjs'))
  assert.deepEqual([partial.ready,partial.readyCount,partial.totalCount],[false,1,1])
  assert.deepEqual(partial.endpoint,{code:'E03',label:'部分交付'})
  assert.equal(partial.components[0].status,'formal')
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,partial.components)
  // Revisiting a role first locates its trigger and effect. No supporting
  // trace exists for permissions here. DSH only reassesses that role.
  const permissions=JSON.parse(analysis).mechanisms.find(row=>row.role==='permissions')
  env.SYNTHETIC_SEQUENCE=JSON.stringify([JSON.stringify({traces:[]}),JSON.stringify({mechanisms:[permissions]})])
  const child=command('revise','--draft',d.draft.draftId,'--role','permissions','--feedback','Check for additional evidence')
  assert.equal(child.componentCounts.candidate,child.totalCount)
  assert.equal(child.generation.blocked,1)
  assert.deepEqual(child.mechanisms.mechanisms.slice(0,2),d.mechanisms.mechanisms.slice(0,2))
  assert.deepEqual(child.review.entries,d.review.entries)
  // A failed implementation can be resumed with just one authoring response, no repeat analysis.
  env.SYNTHETIC_SEQUENCE=JSON.stringify([implementation])
  const recovered=command('revise','--draft',d.draft.draftId,'--target','evaluation-feedback','--feedback','Retry after a queue timeout')
  assert.deepEqual(recovered.draft.receipt.routingPlan,d.draft.receipt.routingPlan)
  assert.deepEqual(recovered.routingPlan.pending,[])
  assert.deepEqual(recovered.mechanisms.mechanisms[0],d.mechanisms.mechanisms[0])
  assert.equal(recovered.generation.generated,2)
  assert.deepEqual(recovered.outcomes[0],d.outcomes[0])
  assert.equal(recovered.outcomes[1].outcome,'generated')
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,partial.components)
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
    tests:await readFile(join(fixture,'tests.mjs'),'utf8'),limitations:[]}
  const script=(...replies)=>{env.SYNTHETIC_SEQUENCE=JSON.stringify(replies.map(r=>JSON.stringify(r)))}
  const cases={normal:{input:'two complete titles',expected:'no gaps'},boundary:{before:'two complete titles',after:'second title absent',expected:'list row 2'}}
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
  // A missing module switches the next two attempts to structured source.
  env.P2C_EXPECT_CHECK_HISTORY=JSON.stringify(['runtimeCheck','complete checksMjs source','complete checksMjs source'])
  const stopped=command(...retry.slice(1))
  delete env.P2C_EXPECT_CHECK_HISTORY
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

test('DSH resumes the source audit after the original two deliveries and four measurements',{skip},async t=>{
  const {command,env,tmp}=await fixtureRun(t)
  const {initBatchQuota,readBatchQuota}=await import('../commands/metaharness/batch-quota.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {requiredResults}=await import('../commands/create/paper2plugin/skill-coverage.ts')
  const {sourceRuleExpected,sourceRuleInput}=await import('../commands/create/paper2plugin/skill-rule-contract.ts')
  const source=join(tmp,'method.txt'),quote='Summarize each supplied list of titles in your own words, preserving every title.'
  await writeFile(source,quote)
  const evidence={sourceRef:'paper:1',quote},no={reuseRefs:[],newRefs:[],reason:'no matching interface'}
  const need={id:'describe',input:'a list of titles',operation:'summarize titles',output:'a short summary',
    success:'preserve every title',constraints:[],evidence}
  const skill={id:'summary',type:'skill',role:null,decision:'generate',functionIds:[need.id],reason:'Describe titles',evidence:[evidence],
    reuseRef:null,binRef:null,mechanism:null,capabilities:[{domain:'general',subdomain:'quality',task:'describe-titles',
      inputs:[{type:'list'}],outputs:[{type:'report'}],database:[],evidence}],
    skill:{input:'list',steps:['Read the titles','Write a summary'],output:need.output,success:need.success,toolRefs:[]},
    relations:[],declarations:[],gaps:[]}
  const script=(...rows)=>{env.SYNTHETIC_SEQUENCE=JSON.stringify(rows.map(row=>typeof row==='string'?row:JSON.stringify(row)))}
  script({needs:[need]},{typeAssessments:[{functionId:need.id,cli:no,mcp:no,
    skill:{...no,newRefs:['workflow'],reason:'summarize titles'},'dsh-plugin':no}]},{schemaVersion:1,items:[skill]},
    {normal:{input:'titles Alpha and Beta',expected:'mention Alpha and Beta'},
      boundary:{before:' and Beta',after:'',expected:'mention Alpha only',observation:{needId:need.id,field:'titles',normal:2,boundary:1}}},
    {description:'Summarize titles',steps:[{action:'Read the titles',calls:[],result:'titles',failure:'stop'},
      {action:'Write a summary',calls:[],result:'summary',failure:'stop'}],positive:'one title',negative:'missing list'},
    {normal:'mentions Alpha and Beta',boundary:'mentions Alpha only',notes:[],defects:[]})
  const draft=command('draft','Summarize the list of titles','--type','auto','--from',source,'--offline')
  assert.equal(draft.componentCounts.candidate,1,JSON.stringify(draft.outcomes))
  const draftId=draft.draft.draftId,review=draft.outcomes[0].skillReview
  const cases=join(tmp,'summary.cases.json'),criteria=requiredResults([need]),inputs=[review.normal.input,review.boundary.input]
  const reference=[{id:0,sourceRef:evidence.sourceRef,sha256:intakeHash(quote)}]
  await writeFile(cases,JSON.stringify({input:sourceRuleInput(criteria,inputs),expected:sourceRuleExpected(criteria),
    ruleEvidence:{rule_1:reference,rule_2:reference},acceptance:{kind:'source-rules',sourceDraftId:draftId,criteria,
      criteriaSha256:snapshotDigest(criteria),inputsSha256:snapshotDigest(inputs)}}))
  const quota=join(tmp,'quota')
  await mkdir(quota)
  env.DSH_MED_BATCH_QUOTA_DIR=quota
  env.P2C_MIXED_SKILL_NAME=skill.id
  env.P2C_STREAM_USAGE='1'
  await initBatchQuota(quota,1,0,6)
  const answers=['There are two titles, Alpha and Beta.','There is one title, Alpha.']
  const measure=quote=>({observations:[{checks:criteria.map(({id})=>({id,quote,
    verdict:'satisfied',reason:'The summary preserves the supplied titles.'}))}]})
  script('',answers[0],'',answers[1],...answers.map(measure),...[...answers].reverse().map(measure))
  const args=['checks','--draft',draftId,'--target',skill.id,'--out',join(tmp,'summary.mjs'),'--cases',cases,'--repair']
  const stopped=command(...args)
  assert.equal(stopped.repair?.interruptionKind,'quota',JSON.stringify(stopped).slice(-750))
  const task=stopped.repair.lastCompletedTask
  assert.equal(stopped.repair.pendingSourceAuditSha256,snapshotDigest(task))
  assert.equal(task.rowSessions.length,2)
  assert.deepEqual(task.ruleVerification.reviews.map(r=>r.sessions.length),[2,2])
  assert.equal((await readBatchQuota(quota)).requests,6)
  await initBatchQuota(quota,1,0,8)
  const design=rows=>({status:'supported',criteria:criteria.map(({id})=>({id,passageIds:[0],
    openReason:'The wording of the summary is open.',probes:rows.map((quote,i)=>({
      inputId:i+1,mode:'perform',quote,operation:'Summarize the given titles.'}))}))})
  script(design(inputs),design([...inputs].reverse()))
  const completed=command(...args)
  assert.equal(completed.repair?.status,'passed',JSON.stringify(completed).slice(-750))
  assert.equal(completed.repair.resumedSourceAuditSha256,snapshotDigest(task))
  assert.deepEqual(completed.taskCheck,task)
  assert.equal(completed.repair.actualRechecks,0)
  const [{caseAudit,...initial}]=completed.repair.history
  assert.deepEqual(initial,stopped.repair.history[0])
  assert.equal(caseAudit.status,'consistent')
  assert.equal(caseAudit.sessions.length,2)
  assert.equal((await readBatchQuota(quota)).requests,8)
})

test('DSH keeps pre-freeze Skill preparation failures for a new checks invocation',{skip},async t=>{
  const {command,env,tmp}=await fixtureRun(t)
  const source=join(tmp,'count.txt'),quote='For a list of records, count rows with an empty title.'
  await writeFile(source,quote)
  const evidence={sourceRef:'paper:1',quote},no={reuseRefs:[],newRefs:[],reason:'no matching interface'}
  const skill={id:'quality',type:'skill',role:null,decision:'generate',functionIds:['review'],reason:'Count titles',evidence:[evidence],
    reuseRef:null,binRef:null,mechanism:null,capabilities:[{domain:'general',subdomain:'quality',task:'check-fields',
      inputs:[{type:'list'}],outputs:[{type:'report'}],database:[],evidence}],
    skill:{input:'list',steps:['Read titles','Count empty titles'],output:'count',success:'missing title count',toolRefs:[]},
    relations:[],declarations:[],gaps:[]}
  const script=(...replies)=>{env.SYNTHETIC_SEQUENCE=JSON.stringify(replies.map(r=>JSON.stringify(r)))}
  script({needs:[{id:'review',input:'records',operation:'count missing titles',success:'number of missing titles',output:'count',constraints:[],evidence}]},
    {typeAssessments:[{functionId:'review',cli:no,mcp:no,skill:{...no,newRefs:['workflow'],reason:'check titles'},'dsh-plugin':no}]},
    {schemaVersion:1,items:[skill]},
    {normal:{input:'titles A and B',expected:'none missing'},boundary:{before:'B',after:'empty string',expected:'one missing',
      observation:{needId:'review',field:'missing_count',normal:0,boundary:1}}},
    {description:'Validate titles',steps:[{action:'Read titles',calls:[],result:'titles',failure:'stop'},
      {action:'Count empty titles',calls:[],result:'count',failure:'stop'}],positive:'one complete title',negative:'one empty title'},
    {normal:'no gaps',boundary:'one missing',notes:[],defects:[]})
  const draft=command('draft','Count empty titles in the supplied list','--type','auto','--from',source,'--offline')
  assert.equal(draft.componentCounts.candidate,1,JSON.stringify(draft.outcomes))
  const cases=join(tmp,'quality.cases.json'),checks=join(tmp,'quality.mjs')
  const args=['checks','--draft',draft.draft.draftId,'--target','quality','--out',checks,'--cases',cases,'--paper-cases','--repair']
  const lookup={windows:[{windowId:1,ids:[]}]}
  const missing={unavailable:'cannot establish the result from the current source'}
  const fixed={status:'fixed',reason:'The request requires the exact count of missing titles.'}
  // On the first evidence gap two readers check whether the request can use
  // open rules. A prior gap puts those readers before the next fixed attempt.
  script(lookup,missing,fixed,fixed)
  const first=command(...args),prep=first.checkFailures[0].casePreparation
  assert.deepEqual(prep.failure,{kind:'evidence'})
  assert.deepEqual(prep.priorFeedback,[])
  assert.equal(prep.sessions.length,4)
  assert.equal(new Set(prep.sessions.map(s=>s.sessionId)).size,4)
  assert.deepEqual(first.generated,[])
  assert.equal(first.componentCounts.formal,0)
  await assert.rejects(readFile(cases),{code:'ENOENT'})
  env.P2C_EXPECT_CASE_HISTORY='1'
  script(fixed,fixed,lookup,missing)
  const second=command(...args),next=second.checkFailures[0].casePreparation
  delete env.P2C_EXPECT_CASE_HISTORY
  assert.deepEqual(next.scope,prep.scope)
  assert.deepEqual(next.priorFeedback,[prep.failure])
  assert.equal(next.sessions.length,4)
  assert.deepEqual(next.failure,prep.failure)
  assert(next.sessions.every(s=>!prep.sessions.some(p=>p.sessionId===s.sessionId)))
  assert.deepEqual(second.generated,[])
  await assert.rejects(readFile(cases),{code:'ENOENT'})
  await assert.rejects(readFile(checks),{code:'ENOENT'})

  const {initBatchQuota,readBatchQuota}=await import('../commands/metaharness/batch-quota.ts')
  const pausedCases=join(tmp,'paused.cases.json'),quota=join(tmp,'case-preparation-quota')
  const pausedArgs=['checks','--draft',draft.draft.draftId,'--target','quality','--out',checks,'--cases',pausedCases,'--paper-cases','--repair']
  await initBatchQuota(quota,1,2)
  env.DSH_MED_BATCH_QUOTA_DIR=quota
  env.P2C_STREAM_USAGE='1'
  script(fixed)
  const stopped=command(...pausedArgs).checkFailures[0].casePreparation
  assert.deepEqual(stopped.failure,{kind:'interrupted'})
  assert.equal(stopped.interruption.retryable,true)
  assert.equal(stopped.sessions.length,1)
  assert.equal((await readBatchQuota(quota)).requests,1)
  await assert.rejects(readFile(pausedCases),{code:'ENOENT'})

  await initBatchQuota(quota,1,0)
  script(fixed,lookup,missing)
  const resumed=command(...pausedArgs).checkFailures[0].casePreparation
  assert.deepEqual(resumed.failure,{kind:'evidence'})
  assert.deepEqual(resumed.resumedAuthorSessions,[stopped.sessions[0].sessionId])
  assert.equal(resumed.sessions.length,4)
  assert.equal(new Set(resumed.sessions.map(s=>s.sessionId)).size,4)
  assert.equal(resumed.sessions.filter(s=>s.sessionId===stopped.sessions[0].sessionId).length,1)
  assert.equal((await readBatchQuota(quota)).requests,4)
  await assert.rejects(readFile(pausedCases),{code:'ENOENT'})

  script(fixed,fixed,lookup,missing)
  const fresh=command(...pausedArgs).checkFailures[0].casePreparation
  assert.equal(fresh.resumedAuthorSessions,undefined)
  assert(fresh.sessions.every(s=>!resumed.sessions.some(p=>p.sessionId===s.sessionId)))
  assert.equal(fresh.sessions.length,4)
  assert.deepEqual(fresh.failure,prep.failure)
  assert.equal((await readBatchQuota(quota)).requests,8)
  delete env.DSH_MED_BATCH_QUOTA_DIR
  delete env.P2C_STREAM_USAGE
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

test('catalog and user checks share the local DSH runtime and require a complete independent turn without model setup', {skip}, async t=>{
  const {mkdir}=await import('node:fs/promises')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {runIndependentCheck}=await import('../commands/create/user-entry-independent-check.ts')
  const {runAdhocContractCheck}=await import('../commands/install/install-contract-check.ts')
  const root=await mkdtemp(join(tmpdir(),'p2c-host-only-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const {runtime}=await loadSettings()
  for(const [key,value] of Object.entries({
    DSH_MED_METAHARNESS_HOME:join(root,'no-settings'),
    DSH_FORGE_DSH_ENTRY:join(runtime,'node_modules/@deepseek-ai/dsh/lib/bin.js'),
  })) {
    const previous=process.env[key]
    process.env[key]=value
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous})
  }
  const installed=join(root,'skill'), checksPath=join(root,'checks.mjs')
  await mkdir(installed)
  await writeFile(join(installed,'SKILL.md'),'---\nname: count-items\ndescription: Count the supplied items\n---\nCount the items.\n')
  const row={id:'skill:user/added/'+'a'.repeat(24),entry:{type:'skill'}}
  const checks=`export async function runtimeCheck(ctx,assert){
    assert.ok((await ctx.skills.list({})).some(s=>s.name==='count-items'))
  }
  export async function integrationCheck(ctx,assert,{runTask}){
    let preparedTool
    const turn=await runTask({prompt:'Observe two synthetic labels',responses:[
      {tool:'__med_probe__',arguments:{value:'label-one'}},
      {tool:'__med_probe__',arguments:{value:'label-two',fail:true}},'Done'],before(agent,context){
        assert.ok(agent.id)
        preparedTool=context.probeTool
      }})
    assert.ok(turn.requests.length>0)
    assert.match(turn.probeTool,/^med_check_probe_[a-f0-9]{32}$/)
    assert.equal(preparedTool,turn.probeTool)
    assert.ok(turn.requests[0].tools.some(t=>t.name===turn.probeTool))
    const calls=turn.events.filter(e=>e.type==='tool/call'&&e.data.name===turn.probeTool)
    assert.equal(calls.length,2)
    const outcomes=calls.map(call=>turn.events.find(e=>e.type==='tool/result'&&e.data.message?.toolCallId===call.data.callId)?.data.message)
    assert.equal(outcomes[0].isError,false)
    assert.deepEqual(JSON.parse(outcomes[0].content[0].text),{observation:'label-one'})
    assert.equal(outcomes[1].isError,true)
    assert.ok(!(await ctx.tools.definitions()).some(t=>t.name===turn.probeTool))
    const next=await runTask({prompt:'Observe one new label',responses:[{tool:'__med_probe__',arguments:{value:'label-three'}},'Done']})
    assert.notEqual(next.probeTool,turn.probeTool)
    assert.ok(!next.requests[0].tools.some(t=>t.name===turn.probeTool))
    assert.ok(next.events.some(e=>e.type==='tool/call'&&e.data.name===next.probeTool))
    assert.ok(!(await ctx.tools.definitions()).some(t=>t.name===next.probeTool))
    const multi=await runTask({prompt:'Observe two labels in one response',responses:[{tools:[
      {tool:'__med_probe__',arguments:{value:'same-response-one'}},
      {tool:'__med_probe__',arguments:{value:'same-response-two',fail:true}}
    ]},'Done']})
    assert.equal(multi.requests.length,2)
    const simultaneous=multi.events.filter(e=>e.type==='tool/call'&&e.data.name===multi.probeTool)
    assert.equal(simultaneous.length,2)
    assert.notEqual(simultaneous[0].data.callId,simultaneous[1].data.callId)
    for(const call of simultaneous){
      const args=JSON.parse(call.data.arguments)
      const outcome=multi.events.find(e=>e.type==='tool/result'&&e.data.message?.toolCallId===call.data.callId)?.data.message
      assert.ok(outcome)
      assert.equal(outcome.isError,Boolean(args.fail))
      if(!args.fail)assert.deepEqual(JSON.parse(outcome.content[0].text),{observation:args.value})
    }
    assert.ok(!(await ctx.tools.definitions()).some(t=>t.name===multi.probeTool))
  }`
  const user=content=>runIndependentCheck(root,row,installed,{file:'checks.mjs',sha256:intakeHash(content)})
  const catalog=()=>runAdhocContractCheck({checksPath,entryId:'skill:example/count-items',type:'skill',installedPath:installed})
  await writeFile(checksPath,checks)
  for (const outcome of [await user(checks),await catalog()]) {
    assert.equal(outcome.passed,true)
    assert.equal(outcome.integration.observation.modelMode,'deterministic-adapter')
    assert.equal(outcome.integration.passed,true)
  }
  const invalid=checks.replace('turn.requests.length>0','turn.requests.length===0')
  await writeFile(checksPath,invalid)
  const failed=await catalog()
  assert.equal(failed.runtime.passed,true)
  assert.equal(failed.integration.passed,false)
  assert.equal(failed.passed,false)
  assert.equal((await user(invalid)).passed,false)
  await assert.rejects(user(checks),/source changed/)
  process.env.DSH_FORGE_DSH_ENTRY=checksPath
  await assert.rejects(user(invalid),/DSH_FORGE_DSH_ENTRY/)
  await assert.rejects(catalog(),/DSH_FORGE_DSH_ENTRY/)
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
    tests:await readFile(join(fixture,'tests.mjs'),'utf8'),limitations:[]}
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
  assert.deepEqual(resume.args,['create','build','--draft',d.draft.draftId,'--resume'])
  assert.match(resume.description,/未设置/)
  const path=join(tmp,'local-fixture-checkpoint')
  env[resource.configRef]=path
  const absent=command(...args)
  assert.deepEqual(absent.components,pending.components)
  assert.match(absent.next,/路径不存在/)
  assert.ok(!JSON.stringify(absent).includes(path))
  await writeFile(path,'local prerequisite only')
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,pending.components)
  const built=command(...resume.args.slice(1))
  const again=command(...resume.args.slice(1))
  assert.equal(again.components[0].status,'formal')
  assert.notEqual(again.graph.nodes[0].reportSha256,built.graph.nodes[0].reportSha256)
  assert.equal(again.review.digest,built.review.digest)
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
  // An operator changes the implementation offline. The new proposal
  // cannot clear the prerequisite or inherit a previously passed receipt.
  env.SYNTHETIC_SEQUENCE='[]'
  const code=join(tmp,'revision.mjs'),tests=join(tmp,'revision-tests.mjs')
  const revise=(target='reminder',module=code)=>command('revise','--draft',d.draft.draftId,
    '--target',target,'--feedback','Change the prompt section order','--module',module,'--tests',tests)
  await writeFile(tests,implementation.tests)
  await writeFile(code,Buffer.from([0xc3,0x28]))
  assert.throws(()=>revise(),/utf-?8|encoded data/i)
  await writeFile(code,'x'.repeat(600001))
  assert.throws(()=>revise(),/bounded regular file/)
  await writeFile(code,implementation.plugin.replace('order: 42','order: 44'))
  if(process.platform!=='win32'){
    const pointer=join(tmp,'linked.mjs')
    await symlink(code,pointer)
    assert.throws(()=>revise('reminder',pointer),/symlink/)
  }
  assert.throws(()=>revise('different-target'),/exact ID|unknown revision target|revision target/)
  const local=revise()
  assert.equal(local.draft.parentDraftId,d.draft.draftId)
  assert.equal(local.components[0].status,'candidate')
  assert.deepEqual(local.components[0].requiredResources,[resource])
  assert.deepEqual(local.draft.receipt.routingPlan,d.draft.receipt.routingPlan)
  assert.notEqual(local.components[0].entryId,d.components[0].entryId)
  assert.notEqual(local.review.digest,d.review.digest)
  assert.deepEqual(command('review','--draft',d.draft.draftId).components,pending.components)
  assert.deepEqual(unavailable.plugins,[])
})

test('joint Profile registers a real stdio tool with an absent optional environment setting', {skip},async()=>{
  const plan={type:'mcp',requestedSource:'mcp:example/fixture/report',resolvedSource:'pypi:example@1.0.0',
    details:{serverName:'fixture-11111111',transport:'stdio',providerKind:'pypi',envRefs:['EXAMPLE_OPTIONAL_URL']}}
  const args=['-e',`
    const rl=require('node:readline').createInterface({input:process.stdin})
    if ('EXAMPLE_OPTIONAL_URL' in process.env) process.exit(3)
    rl.on('line',line=>{
      const r=JSON.parse(line)
      if (r.id===undefined) return
      const result=r.method==='initialize' ?
        {protocolVersion:r.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}} :
        r.method==='tools/list' ? {tools:[{name:'report',inputSchema:{type:'object',properties:{}}}]} : {}
      console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}))
    })`]
  const {block}=mcpManagedBlock(plan,{command:process.execPath,args,tools:['report']})
  const bindings=[{owner:'skill:dependent',entryId:'mcp:example/fixture/report',required:true,
    version:'b'.repeat(40),ref:'tool:report',tool:'mcp__fixture-11111111__report'}]
  let home
  await withJointProfile(bindings,false,async joint=>{
    home=joint.home
    await writeFile(join(home,'cordis.patch.yml'),block,{flag:'wx'})
    const checked=await checkPluginCombination([],[],bindings,joint)
    assert.equal(checked.status,'passed',checked.reason)
    assert.equal(checked.bindings[0].hostVisible,true)
    assert.ok(checked.runtimeVerified && checked.configurationVerified)
  })
  await assert.rejects(readFile(join(home,'cordis.patch.yml')),{code:'ENOENT'})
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

test('DSH identifies the agent invocation that failed even when a negative check caught the rejection',{skip},async t=>{
  const {probeGeneratedMechanism}=await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {pathToFileURL}=await import('node:url')
  const folder=await mkdtemp(join(tmpdir(),'p2c-handle-location-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const modules=join((await loadSettings()).runtime,'node_modules')
  await writeFile(join(folder,'cordis.patch.yml'),'- insert:\n    - id: handle-fixture\n      name: '+pathToFileURL(join(folder,'index.mjs')).href+'\n')
  await writeFile(join(folder,'index.mjs'),"export const name='handle-fixture';export function apply(){}")
  const path=join(folder,'independent.mjs')
  async function run(action){
    await writeFile(path,`export async function runtimeCheck(ctx,assert) {
      const id='PRIVATE_AGENT_FIXTURE-'+globalThis.crypto.randomUUID()
      const first=await ctx.agents.create({sessionId:id})
      assert.ok(first.agent)
      try {
        ${action}
      } finally { await first.dispose() }
    }`)
    return probeGeneratedMechanism(folder,modules,{path,entryId:'dsh-plugin:user/added/'+'7'.repeat(24),
      role:'orchestration',type:'dsh-plugin',phase:'runtime'})
  }
  const invalid=await run("try{await ctx.agents.create({sessionId:''})}catch(err){assert.ok(err)}")
  assert.notEqual(invalid.exitCode,0)
  assert.match(invalid.stderr,/AgentFactory contract violations: agents\.create at check line 6, column \d+.*non-empty string id/)
  assert.doesNotMatch(invalid.stderr,/PRIVATE_AGENT_FIXTURE|at check line 3,/)
  const missing=await run("await ctx.agents.resume({sessionId:id})")
  assert.notEqual(missing.exitCode,0)
  assert.match(missing.stderr,/agents\.resume at check line 6, column \d+ \(check resumeSessionId/)
  assert.doesNotMatch(missing.stderr,/PRIVATE_AGENT_FIXTURE|at check line 3,/)
  const rejected=await run("await assert.rejects(ctx.agents.create({sessionId:null}))")
  assert.equal(rejected.exitCode,0,rejected.stderr)
  assert.doesNotMatch(rejected.stderr,/agents\.create at check line/)
})

test('DSH reports the tool failure and only reads source lines from the approved check', {skip}, async t => {
  const {probeGeneratedMechanism} = await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings} = await import('../commands/metaharness/settings.ts')
  const {pathToFileURL} = await import('node:url')
  const folder = await mkdtemp(join(tmpdir(), 'p2c-failed-call-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const modules = join((await loadSettings()).runtime, 'node_modules')
  const url = name => pathToFileURL(join(folder,name)).href
  await writeFile(join(folder,'cordis.patch.yml'), '- insert:\n    - id: test-diagnostics\n      name: '+url('index.mjs')+'\n')
  await writeFile(join(folder,'index.mjs'),"export const name = 'test-diagnostics'; export function apply() {}")
  await writeFile(join(folder,'hidden.txt'),'unrelated-secret-line')
  const tests = join(folder,'tests.mjs')
  await writeFile(tests,`export async function runtimeCheck(ctx, assert) {
    const batch = await ctx.tools.execute({calls:[{type:'tool-call',id:'t1',name:'not_registered_p2c',arguments:'{}'}],signal:new AbortController().signal})
    const item = batch.results[0].result
    assert.equal(item.isError, false)
  }`)
  const result = await probeGeneratedMechanism(folder, modules)
  assert.notEqual(result.exitCode,0)
  assert.match(result.stderr,/Latest ctx.tools.execute returned isError=true/)
  assert.match(result.stderr,/failing check line 4: assert.equal/)
  await writeFile(tests,`export async function runtimeCheck(ctx, assert) {
    let effects=0
    ctx.tools.register({name:'observe_argument',description:'project a declared argument',
      parameters:{type:'object',properties:{label:{type:'string'},requiredItem:{type:'string'}},required:['label','requiredItem']},
      output:{schema:{},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
      execute:async args=>{effects++;return {value:args.requiredItem}}})
    const batch=await ctx.tools.execute({calls:[{type:'tool-call',id:'t2',name:'observe_argument',
      arguments:JSON.stringify({label:'private-fixture-value'})}],signal:new AbortController().signal})
    assert.equal(batch.results[0].result.isError,true)
    assert.equal(effects,0)
  }`)
  const missing = await probeGeneratedMechanism(folder, modules)
  assert.notEqual(missing.exitCode,0)
  assert.match(missing.stderr,/INVALID_TOOL_OUTPUT.*missing top-level parameters\.required positions \(1-based\): 2\]/)
  assert.match(missing.stderr,/failing check line 10: assert.equal\(effects,0\)/)
  assert.doesNotMatch(missing.stderr,/private-fixture-value|requiredItem/)
  await writeFile(tests,`export async function runtimeCheck(ctx, assert) {
    const batch=await ctx.tools.execute({calls:[{type:'tool-call',id:'read-one',name:'read',
      arguments:JSON.stringify({unknown:'private-input-example'})}],signal:new AbortController().signal})
    assert.equal(batch.results[0].result.isError,false)
  }`)
  const invalid=await probeGeneratedMechanism(folder, modules)
  assert.notEqual(invalid.exitCode,0)
  assert.match(invalid.stderr,/INVALID_ARGS.*missing top-level parameters\.required positions \(1-based\): 1\]/)
  assert.match(invalid.stderr,/failing check line 4: assert.equal/)
  assert.doesNotMatch(invalid.stderr,/private-input-example/)
  await writeFile(tests,`export async function runtimeCheck(ctx, assert) {
    const e=new Error("failed")
    e.stack="Error: failed\\n    at test ("+`+JSON.stringify(url('hidden.txt'))+`+":1:1)"
    throw e
  }`)
  const other = await probeGeneratedMechanism(folder, modules)
  assert.notEqual(other.exitCode,0)
  assert.match(other.stderr,/Error: failed/)
  assert.doesNotMatch(other.stderr,/unrelated-secret-line/)
  await writeFile(tests,`export async function runtimeCheck(ctx, assert) {
    ctx.emit('sample/custom', {})
    const name = ['session','event'].join('/')
    try { ctx.emit(name, {}, {}) } catch {}
    assert.ok(true)
  }`)
  const fabricated = await probeGeneratedMechanism(folder, modules)
  assert.notEqual(fabricated.exitCode,0)
  assert.match(fabricated.stderr,/runTask/)
  assert.doesNotMatch(fabricated.stderr,/SessionLogOffset/)
})

test('DSH integration binds a returned identifier from the selected call of an earlier response',{skip},async t=>{
  const {probeGeneratedMechanism}=await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {pathToFileURL}=await import('node:url')
  const folder=await mkdtemp(join(tmpdir(),'p2c-tool-link-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  await writeFile(join(folder,'cordis.patch.yml'),'- insert:\n    - id: tool-link-fixture\n      name: '+pathToFileURL(join(folder,'index.mjs')).href+'\n')
  await writeFile(join(folder,'index.mjs'),`export const name='tool-link-fixture';export const inject=['tools']
    export function apply(ctx){
      const items=new Map()
      const output={schema:{},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]}
      ctx.tools.register({name:'openItem',description:'create a temporary work item',output,
        parameters:{type:'object',properties:{label:{type:'string'}},required:['label']},
        execute:async ({label})=>{const itemId=globalThis.crypto.randomUUID();items.set(itemId,label);return {itemId}}})
      ctx.tools.register({name:'readItem',description:'get the label for an existing work item',output,
        parameters:{type:'object',properties:{itemId:{type:'string'}},required:['itemId']},
        execute:async ({itemId})=>{if(!items.has(itemId))throw Error('unknown item');return {label:items.get(itemId)}}})
    }`)
  const path=join(folder,'independent.mjs')
  await writeFile(path,`export async function integrationCheck(ctx,assert,{runTask}){
    const {events}=await runTask({prompt:'Read the label of the second item',responses:[
      {tools:[{tool:'openItem',arguments:{label:'first'}},{tool:'openItem',arguments:{label:'second'}}]},
      {tool:'readItem',arguments:{},resultBindings:{itemId:{response:1,call:2,field:'itemId'}}},'done']})
    const calls=events.filter(e=>e.type==='tool/call')
    const read=call=>JSON.parse(events.find(e=>e.type==='tool/result'&&e.data.message.toolCallId===call.data.callId).data.message.content[0].text)
    assert.equal(calls.length,3)
    assert.equal(JSON.parse(calls[2].data.arguments).itemId,read(calls[1]).itemId)
    assert.notEqual(read(calls[1]).itemId,read(calls[0]).itemId)
    assert.equal(read(calls[2]).label,'second')
  }`)
  const modules=join((await loadSettings()).runtime,'node_modules')
  const response=await probeGeneratedMechanism(folder,modules,{path,entryId:'dsh-plugin:user/added/'+'b'.repeat(24),
    role:'contextMemory',type:'dsh-plugin',phase:'integration'})
  assert.equal(response.exitCode,0,response.stderr)
})

test('DSH keeps the initial input distinct from the runtime context in an integration diagnostic',{skip},async t=>{
  const {probeGeneratedMechanism}=await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {pathToFileURL}=await import('node:url')
  const folder=await mkdtemp(join(tmpdir(),'p2c-input-order-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  await writeFile(join(folder,'cordis.patch.yml'),'- insert:\n    - id: input-order-fixture\n      name: '+pathToFileURL(join(folder,'index.mjs')).href+'\n')
  await writeFile(join(folder,'index.mjs'),`export const name='input-order-fixture'
    export const inject=['systemPrompt']
    export function apply(ctx){
      ctx.systemPrompt.context({name:'diagnostic-context',text:'PRIVATE_RUNTIME_NOTE'})
    }`)
  const path=join(folder,'independent.mjs')
  await writeFile(path,`export async function integrationCheck(ctx,assert,{runTask}){
    const prompt='PRIVATE_TASK_INPUT'
    const {requests,initialMessageId}=await runTask({prompt,responses:['Complete']})
    const messages=requests[0].messages
    assert.ok(messages.find(m=>m.id===initialMessageId).content.some(b=>b.text===prompt))
    const tail=messages.filter(m=>m.role==='user').at(-1)
    assert.equal(tail.source.kind,'runtime-context')
    assert.notEqual(tail.id,initialMessageId)
    assert.fail('controlled assertion after input identity check')
  }`)
  const result=await probeGeneratedMechanism(folder,join((await loadSettings()).runtime,'node_modules'),
    {path,entryId:'dsh-plugin:user/added/'+'2'.repeat(24),role:'contextMemory',type:'dsh-plugin',phase:'integration'})
  assert.notEqual(result.exitCode,0)
  assert.match(result.stderr,/controlled assertion after input identity check/)
  assert.match(result.stderr,/"initialRequest":1,"lastUserIsRuntimeContext":true/)
  assert.match(result.stderr,/"blockAssistantMessages":[1-9]/)
  assert.match(result.stderr,/"stepEnds":[1-9]/)
  assert.doesNotMatch(result.stderr,/PRIVATE_RUNTIME_NOTE|PRIVATE_TASK_INPUT/)
  await writeFile(path,`export async function integrationCheck(ctx,assert,{runTask}){
    const prompt='PRIVATE_TASK_INPUT'
    await runTask({prompt,responses:['one'],async before(agent){
      agent.followup({id:globalThis.crypto.randomUUID(),role:'user',source:{kind:'user'},
        content:[{type:'text',text:'PRIVATE_EARLY_MESSAGE'}]})
      await agent.whenIdle()
    }})
  }`)
  const short=await probeGeneratedMechanism(folder,join((await loadSettings()).runtime,'node_modules'),
    {path,entryId:'dsh-plugin:user/added/'+'2'.repeat(24),role:'contextMemory',type:'dsh-plugin',phase:'integration'})
  assert.notEqual(short.exitCode,0)
  assert.match(short.stderr,/"initialRequest":2/)
  assert.match(short.stderr,/"firstUnanswered":2/)
  assert.match(short.stderr,/"beforeRequests":1/)
  assert.doesNotMatch(short.stderr,/PRIVATE_RUNTIME_NOTE|PRIVATE_TASK_INPUT|PRIVATE_EARLY_MESSAGE/)
})

test('DSH delivers result-dependent feedback only to the next request of the matching agent',{skip},async t=>{
  const {probeGeneratedMechanism}=await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {pathToFileURL}=await import('node:url')
  const folder=await mkdtemp(join(tmpdir(),'p2c-feedback-scope-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  await writeFile(join(folder,'cordis.patch.yml'),'- insert:\n    - id: feedback-scope-fixture\n      name: '+pathToFileURL(join(folder,'index.mjs')).href+'\n')
  await writeFile(join(folder,'index.mjs'),`export const name='feedback-scope-fixture'
    export const inject=['systemPrompt']
    export function apply(ctx){
      const feedback=new Set()
      ctx.on('session/event',(session,event)=>{
        if(event.type!=='tool/result')return
        const msg=event.data.message
        if(msg.isError===false&&Array.isArray(msg.content)&&msg.content.some(b=>
          b.type==='text'&&JSON.parse(b.text).observation==='revise'))feedback.add(session.id)
      })
      ctx.systemPrompt.section({name:'feedback-fixture',order:120,text:({agent})=>
        feedback.has(agent?.id)?'SCOPED_NEXT_STEP':''})
    }`)
  const path=join(folder,'independent.mjs')
  await writeFile(path,`export async function integrationCheck(ctx,assert,{runTask}){
    const hasNote=value=>JSON.stringify(value).includes('SCOPED_NEXT_STEP')
    for(const value of ['accept','revise']){
      const expected=value==='revise'
      const {events,requests}=await runTask({prompt:'Use the observation',responses:[
        {tool:'__med_probe__',arguments:{value}},'done'],async after(agent){
        assert.equal(hasNote((await ctx.systemPrompt.assemble({agent,scope:agent})).sections),expected)
        assert.equal(hasNote((await ctx.systemPrompt.assemble({})).sections),false)
        const other=await runTask({prompt:'Separate session',responses:['done']})
        assert.equal(hasNote(other.requests),false)
      }})
      const calls=events.filter(e=>e.type==='tool/call')
      assert.equal(calls.length,1)
      const matches=events.filter(e=>e.type==='tool/result'&&e.data.message.toolCallId===calls[0].data.callId)
      assert.equal(matches.length,1)
      const message=matches[0].data.message
      assert.equal(message.isError,false)
      assert.deepEqual(JSON.parse(message.content[0].text),{observation:value})
      assert.equal(requests.length,2)
      assert.equal(hasNote(requests[0].messages),false)
      assert.equal(hasNote(requests[1].messages),expected)
    }
  }`)
  const result=await probeGeneratedMechanism(folder,join((await loadSettings()).runtime,'node_modules'),
    {path,entryId:'dsh-plugin:user/added/'+'3'.repeat(24),role:'evaluationFeedback',type:'dsh-plugin',phase:'integration'})
  assert.equal(result.exitCode,0,result.stderr)
})

test('DSH distinguishes an unavailable tool from a registered probe before post-task assertions',{skip},async t=>{
  const {probeGeneratedMechanism}=await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {pathToFileURL}=await import('node:url')
  const folder=await mkdtemp(join(tmpdir(),'p2c-dispatch-codes-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  await writeFile(join(folder,'cordis.patch.yml'),'- insert:\n    - id: dispatch-codes\n      name: '+pathToFileURL(join(folder,'index.mjs')).href+'\n')
  await writeFile(join(folder,'index.mjs'),"export const name='dispatch-codes'; export function apply(){}")
  const path=join(folder,'independent.mjs')
  await writeFile(path,`export async function integrationCheck(ctx,assert,{runTask}){
    const {events}=await runTask({prompt:'PRIVATE_TASK',responses:[
      {tool:'not_registered_by_fixture',arguments:{value:'PRIVATE_TEXT'}},
      {tool:'__med_probe__',arguments:{value:'ok'}},'done']})
    const results=events.filter(e=>e.type==='tool/result')
    assert.equal(results.length,2)
    assert.equal(results[0].data.message.isError,true)
    assert.ok(!results[1].data.message.isError)
    assert.fail('controlled post-task failure')
  }`)
  const result=await probeGeneratedMechanism(folder,join((await loadSettings()).runtime,'node_modules'),
    {path,entryId:'dsh-plugin:user/added/'+'b'.repeat(24),role:'contextMemory',type:'dsh-plugin',phase:'integration'})
  assert.notEqual(result.exitCode,0)
  assert.match(result.stderr,/controlled post-task failure/)
  assert.match(result.stderr,/"matchedToolResults":2,"blockToolResults":2,"textToolResults":0,"toolErrors":1/)
  assert.match(result.stderr,/"dispatches":2,"dispatchErrors":1,"dispatchErrorCodes":\{"UNKNOWN_TOOL":1\}/)
  assert.doesNotMatch(result.stderr,/PRIVATE_TEXT|PRIVATE_TASK|not_registered_by_fixture/)
})

test('DSH follows a successful terminal tool result with a separate turn on the same agent',{skip},async t=>{
  const {probeGeneratedMechanism}=await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {pathToFileURL}=await import('node:url')
  const folder=await mkdtemp(join(tmpdir(),'p2c-session-switch-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  await writeFile(join(folder,'cordis.patch.yml'),'- insert:\n    - id: switch-step-fixture\n      name: '+pathToFileURL(join(folder,'index.mjs')).href+'\n')
  const plugin=(insideEvent,late)=>`export const name='switch-step-fixture'
    export const inject=['tools','agents']
    export function apply(ctx){
      const pending=new Map()
      ctx.tools.register({name:'saveUnit',description:'record work',
        parameters:{type:'object',properties:{}},
        output:{schema:{},render:(_,v)=>[{type:'text',text:JSON.stringify(v)}]},
        execute:async()=>({saved:true})})
      ctx.tools.register({name:'switchStep',description:'finish a work unit and start the next one',
        parameters:{type:'object',properties:{}},
        output:{schema:{},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]},
        execute:async (_,exec)=>{
          const {agent,callId}=exec
          const id=globalThis.crypto.randomUUID()
          const batch=await ctx.tools.execute({agent,toolSet:exec.toolSet,signal:exec.signal,
            calls:[{type:'tool-call',id,name:'saveUnit',arguments:'{}'}]})
          if(!batch.results.some(r=>r.callId===id && !r.result.isError && r.result.value.saved===true))
            throw Error('work unit did not save')
          pending.set(agent.id,{agent,callId})
          exec.concludeTurn()
          return {changed:true}
        }})
      ctx.on('session/event',(session,event)=>{
        const active=pending.get(session.id)
        if(!active)return
        if(event.type==='tool/result'){
          const {message}=event.data
          if(message.toolCallId===active.callId && !message.isError)active.turn=event.data.turn
        }
        if(event.type==='turn/end'){
          if(${late}){
            queueMicrotask(()=>deliver(active.agent,event.data.turn))
            return
          }
          if(${insideEvent})deliver(active.agent,event.data.turn)
          pending.delete(session.id)
        }
      },{global:true})
      if(!${insideEvent})ctx.on('agent/turn-stopping',({agent,turn,signal})=>{
        if(!signal.aborted)deliver(agent,turn)
      },{global:true})
      function deliver(agent,turn){
        const active=pending.get(agent.id)
        if(!active || active.turn!==turn)return
        pending.delete(agent.id)
        agent.followup({id:globalThis.crypto.randomUUID(),role:'user',
          source:{kind:'tool',callId:active.callId},content:[{type:'text',text:'Continue the next work unit'}]})
      }
    }`
  const path=join(folder,'independent.mjs')
  await writeFile(path,`export async function integrationCheck(ctx,assert,{runTask}){
    const {events,requests}=await runTask({prompt:'Begin a work unit',
      responses:[{tool:'switchStep',arguments:{}},'done']})
    assert.deepEqual(events.filter(e=>e.type==='turn/end').map(e=>e.data.reason.kind),['completed','completed'])
    assert.equal(requests.length,2)
    assert.ok(requests[1].messages.some(m=>m.role==='user' &&
      m.content.some(block=>block.text==='Continue the next work unit')))
  }`)
  const modules=join((await loadSettings()).runtime,'node_modules')
  const probe=async (insideEvent,late=false)=>{
    await writeFile(join(folder,'index.mjs'),plugin(insideEvent,late))
    return probeGeneratedMechanism(folder,modules,{path,entryId:'dsh-plugin:user/added/'+'d'.repeat(24),
      role:'orchestration',type:'dsh-plugin',phase:'integration'})
  }
  const blocked=await probe(true)
  assert.notEqual(blocked.exitCode,0)
  assert.match(blocked.stderr,/"tasksWithReentry":1/)
  assert.match(blocked.stderr,/"calls":1,"results":1,"dispatches":2,"dispatchErrors":0/)
  assert.match(blocked.stderr,/"dispatchesWithoutCall":1/)
  assert.match(blocked.stderr,/"blockUserMessages":[1-9]/)
  assert.doesNotMatch(blocked.stderr,/queuedAfterEnd/)
  assert.doesNotMatch(blocked.stderr,/session append cannot reenter|Continue the next work unit/)
  const late=await probe(true,true)
  assert.notEqual(late.exitCode,0)
  assert.match(late.stderr,/"tasksWithLateQueue":1/)
  assert.match(late.stderr,/"queuedAfterEnd":1/)
  assert.doesNotMatch(late.stderr,/tasksWithReentry|Continue the next work unit/)
  const response=await probe(false)
  assert.equal(response.exitCode,0,response.stderr)
})

test('DSH independent integration observes an enabled mechanism and its real unloaded baseline',{skip},async t=>{
  const {probeIndependentContract}=await import('../commands/create/user-entry-independent-check.ts')
  const {probeGeneratedMechanism}=await import('../commands/create/generated-plugin-probe.ts')
  const {loadSettings}=await import('../commands/metaharness/settings.ts')
  const {pathToFileURL}=await import('node:url')
  const folder=await mkdtemp(join(tmpdir(),'p2c-baseline-'))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const marker='Only the mounted control adds this synthetic evidence rule.'
  await writeFile(join(folder,'cordis.patch.yml'),'- insert:\n    - id: baseline-fixture\n      name: '+pathToFileURL(join(folder,'index.mjs')).href+'\n')
  await writeFile(join(folder,'index.mjs'),`export const name='baseline-fixture';export const inject=['systemPrompt'];
    export function apply(ctx){ ctx.systemPrompt.section({name:'fixture-evidence',order:42,text:${JSON.stringify(marker)}}) }`)
  const path=join(folder,'independent.mjs')
  const runtime=`export async function runtimeCheck(ctx,assert){
    const actual=await ctx.systemPrompt.assemble({});
    assert.ok(actual.sections.some(row=>row.name==='fixture-evidence'))
  }`
  const task=`const input={prompt:'Summarize this synthetic work item',responses:[{tools:[
    {tool:'__med_probe__',arguments:{value:'observation'}},
    {tool:'__med_probe__',arguments:{value:'failed-observation',fail:true}}
  ]},'done']}`
  await writeFile(path,runtime+`\nexport async function integrationCheck(ctx,assert,{runTask,runBaselineTask}){
    ${task};
    const active=await runTask(input),baseline=await runBaselineTask(input);
    assert.ok(JSON.stringify(active.requests[0].messages).includes(${JSON.stringify(marker)}));
    assert.ok(!JSON.stringify(baseline.requests[0].messages).includes(${JSON.stringify(marker)}));
    assert.notEqual(active.initialMessageId,baseline.initialMessageId);
    for(const result of [active,baseline]){
      assert.equal(result.requests.length,2);
      const calls=result.events.filter(event=>event.type==='tool/call');
      assert.equal(calls.length,2);
      const observations=calls.map(call=>result.events.find(event=>event.type==='tool/result'&&event.data.message.toolCallId===call.data.callId)?.data.message);
      assert.ok(observations.every(Boolean));
      assert.equal(observations.filter(observation=>observation.isError===false).length,1);
      assert.equal(observations.filter(observation=>observation.isError===true).length,1);
    }
  }`)
  const parameters={path,entryId:'dsh-plugin:user/added/'+'a'.repeat(24),role:'contextMemory',type:'dsh-plugin'}
  const observed=await probeIndependentContract(folder,parameters)
  assert.equal(observed.passed,true,observed.integration?.result.stderr??observed.runtime.result.stderr)
  const receipt=observed.integration.observation
  assert.equal(receipt.tasks.length,1)
  assert.equal(receipt.baselineTasks.length,1)
  assert.notEqual(receipt.tasks[0].sessionId,receipt.baselineTasks[0].sessionId)
  assert.equal(receipt.baselineTasks[0].sessionReplay.validated,true)
  // A disabled comparison alone cannot satisfy the active integration check.
  await writeFile(path,runtime+`\nexport async function integrationCheck(ctx,assert,{runBaselineTask}){
    ${task};assert.ok((await ctx.systemPrompt.assemble({})).sections.length);
    const result=await runBaselineTask(input);assert.ok(result.requests.length)
  }`)
  const modules=join((await loadSettings()).runtime,'node_modules')
  const missing=await probeGeneratedMechanism(folder,modules,{...parameters,phase:'integration'})
  assert.notEqual(missing.exitCode,0)
  assert.match(missing.stderr,/must complete a real Agent task using runTask/)
})

test('DSH corrects a rejected ambiguous edit without using an extra installation round', {skip}, async t=>{
  const {fixture,command,base,env}=await fixtureRun(t)
  const before='text: message(config)})'
  const after=before+'\n  ctx.systemPrompt.section({name:"trial",order:43,text:"复现记录应包含运行版本和参数摘要。"})'
  env.SYNTHETIC_SEQUENCE=JSON.stringify([
    {plugin:[{before:'function',after:'function x'}],reason:'ambiguous'},
    {plugin:[{before,after}],tests:[],reason:'cannot write a frozen test'},
    {plugin:[{before,after}],reason:'supply the requested section'},
  ].map(p=>JSON.stringify(p)))
  const result=command(...base,'--checks',join(fixture,'repair-demo/independent.mjs'),'--repair-rounds','1')
  assert.equal(result.repairs[0].proposalAttempts,3,JSON.stringify(result.repairs[0]))
  assert.equal(result.repairs[0].actualRechecks,1)
  assert.equal(result.ready,true)
  assert.equal(result.endpoint.code,'E04')
})

test('DSH plugin check batch replays its exact source rows after an interruption',{skip},async t=>{
  const tmp=await mkdtemp(join(tmpdir(),'p2c-check-batch-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const {env:settings}=await scriptedDsh(tmp)
  const env={...process.env,...settings,P2C_SEQUENCE_POSITION:join(tmp,'cursor'),P2C_SETTINGS_LOG:join(tmp,'requests'),
    SYNTHETIC_REPLY:'<answer id="1">\nexport async function runtimeCheck(ctx) { return ctx }\n</answer>\n<answer id="2">\nexport async function runtimeCheck(ctx) { return ctx }\n</answer>'}
  const script=`import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {callDshAuthor,recordDshAuthors,DshTaskInterruption} from './cli/commands/create/paper2plugin/dsh-session.ts'
    import {createCaseAuthorBatch,verifyCaseAuthorBatchRecord} from './cli/commands/create/paper2plugin/case-author-batch.ts'
    const root=${JSON.stringify(tmp)},group=createCaseAuthorBatch(),observations=new Map()
    const scopes=['first','second']
    const attempt=(scope,paused)=>recordDshAuthors(async()=>{
      const reply=await callDshAuthor('5-02','Check source '+scope,undefined,undefined,'source')
      if(paused){
        observations.set(scope,reply)
        throw new DshTaskInterruption('batch deadline',true,0,'quota')
      }
      return reply
    },{directory:join(root,scope,'preparation'),scope:'scope '+scope,evidenceDirectory:join(root,scope,'checks')})
    await Promise.all(scopes.map(scope=>group.run(scope,join(root,scope,'checks'),()=>assert.rejects(attempt(scope,true),/batch deadline/))))
    const prior=scopes.map(scope=>observations.get(scope))
    assert.equal(prior[0].session.sessionId,prior[1].session.sessionId)
    assert.notEqual(prior[0].session.batch.item,prior[1].session.batch.item)
    for(const [i,scope] of scopes.entries()){
      const result=await attempt(scope,false)
      assert.deepEqual(result.result,prior[i])
      assert.deepEqual(result.resumedAuthorSessions,[prior[i].session.sessionId])
      assert.equal(result.result.content,'export async function runtimeCheck(ctx) { return ctx }')
      await verifyCaseAuthorBatchRecord(join(root,scope,'checks'),result.result.session,'Check source '+scope,result.result.content)
    }`
  const proc=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',script],{env,encoding:'utf8',timeout:120000})
  assert.equal(proc.status,0,proc.stderr.slice(-1800))
  const requests=(await readFile(env.P2C_SETTINGS_LOG,'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(requests.length,1)
  assert(requests[0].dsh&&requests[0].tools.length===0)
})

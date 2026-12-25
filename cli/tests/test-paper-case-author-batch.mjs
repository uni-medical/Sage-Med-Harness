// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,rm,readFile,writeFile,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createCaseAuthorBatch,batchCaseAuthor,caseAuthorBatchActive,verifyCaseAuthorBatchRecord} from '../commands/create/paper2plugin/case-author-batch.ts'
import {intakeHash} from '../core/shared/fs-lock.ts'
import {snapshotDigest} from '../core/shared/snapshot-digest.ts'
import {structuredReply} from '../commands/create/paper2plugin/plan.ts'
import {preparationCheckpoint,preparationOrigin} from '../commands/create/paper2plugin/case-feedback.ts'
import {requiredResults} from '../commands/create/paper2plugin/skill-coverage.ts'
import {entryAddAcceptanceDigest} from '../commands/create/entry-add-draft.ts'

test('locate preparation evidence only from a verified failure and the same reviewed issue',async t=>{
  const {locatePreparationRules}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const root=await mkdtemp(join(tmpdir(),'source-lookup-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const first='Report the throughput.',definition='Throughput equals processed requests per second.'
  const text=first+'\n'+definition,document={text,sha256:intakeHash(text)}
  const span={start:0,end:first.length},material={text:first,sha256:intakeHash(first)}
  const target='event-throughput',entryId='skill:user/added/'+'b'.repeat(24)
  const needs=[{id:'events',output:'return throughput',success:'all events included',evidence:{sourceRef:'paper:1',quote:first}}]
  const draft={draftId:'a-'+'1'.repeat(20),revision:1,paper:{targetType:'auto',materials:[material]},input:[],receipt:{
    schemaVersion:1,routingPlan:{schemaVersion:1,needs,items:[{id:target,type:'skill',functionIds:['events']}]},
    outcomes:[{id:target,entryId,outcome:'generated'}]}}
  const scope={draftId:draft.draftId,acceptanceSha256:entryAddAcceptanceDigest(draft),targetId:target,
    contextSha256:'a'.repeat(64),criteriaSha256:snapshotDigest(requiredResults(needs)),criteriaCount:2}
  const sessions=[{stage:'5-03-cases',sessionId:'one',profile:'named',model:'fixture',attempts:1,
    promptSha256:intakeHash('prompt'),responseSha256:intakeHash('response')}]
  const failure={target,entryId,reason:'Throughput could not be derived',casePreparation:{
    scope,failure:{kind:'evidence'},priorFeedback:[],sessions}}
  const raw=JSON.stringify({kind:'create-checks',draftId:draft.draftId,checkFailures:[failure]})
  const reportFile=join(root,'checks.output.json')
  await writeFile(reportFile,raw)
  const input={document,draft,reportFile,reportSha256:intakeHash(raw),target,reference:'throughput',rangeMap:{
    schemaVersion:1,original:[span],reviewed:[span],materialSha256:material.sha256,
    documentSha256:document.sha256,textSha256:document.sha256}}
  const [located]=await locatePreparationRules(input)
  assert.equal(located.sha256,intakeHash(definition))
  assert.equal(text.slice(located.start,located.end),definition)
  await assert.rejects(locatePreparationRules({...input,reference:'requests'}),/reference missing/)
  await assert.rejects(locatePreparationRules({...input,target:'other-target'}),/target failure/)
  await assert.rejects(locatePreparationRules({...input,draft:{...draft,draftId:'a-'+'3'.repeat(20)}}),/original reviewed draft/)
  await writeFile(reportFile,raw+' ')
  await assert.rejects(locatePreparationRules(input))
})

test('interrupted preparation moves only complete scoped author replies into a new inventory',async t=>{
  const {retainInterruptedPreparation}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const base=await mkdtemp(join(tmpdir(),'p2c-transfer-authors-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const src=join(base,'original'),next=join(base,'next'),again=join(base,'again')
  const target='sum-values',entryId='skill:user/added/'+'a'.repeat(24)
  const needs=[{id:'sum',output:'return sum',success:'all terms included'}]
  const draft={draftId:'a-'+'1'.repeat(20),revision:1,paper:{targetType:'auto'},input:[],receipt:{
    schemaVersion:1,routingPlan:{schemaVersion:1,needs,items:[{id:target,type:'skill',functionIds:['sum']}]},
    outcomes:[{id:target,entryId,outcome:'generated'}]}}
  const scope={draftId:draft.draftId,acceptanceSha256:entryAddAcceptanceDigest(draft),targetId:target,
    contextSha256:'a'.repeat(64),criteriaSha256:snapshotDigest(requiredResults(needs)),criteriaCount:2}
  const file=root=>join(root,'checks',target+'.cases.json')
  const key=root=>preparationCheckpoint(scope,file(root),true)
  const dir=root=>join(root,'inventory/repairs/case-preparation',key(root))
  const attempt=randomUUID(),checkpoint=join(dir(src),'author-checkpoints')
  const state={schemaVersion:1,scope:key(src),attempt,open:true}
  const content='{"fields":["sum"]}'
  const session={stage:'5-03-cases',sessionId:'one',profile:'named',model:'fixture',attempts:1,
    promptSha256:intakeHash('prompt'),responseSha256:intakeHash(content)}
  const failure={target,entryId,casePreparation:{scope,failure:{kind:'interrupted'},priorFeedback:[],sessions:[session],
    interruption:{kind:'provider-quota',retryable:true,attempts:1}}}
  const body={schemaVersion:1,key:'c'.repeat(64),session,content,
    usage:{inputTokens:1,outputTokens:1,totalTokens:2,cachedInputTokens:null}}
  const name=body.key+'-0.json',saved=record=>JSON.stringify({...record,sha256:snapshotDigest(record)})+'\n'
  await mkdir(join(checkpoint,attempt),{recursive:true})
  await writeFile(join(checkpoint,'active.json'),saved(state))
  await writeFile(join(checkpoint,attempt,name),saved(body))
  const transfer=(a,b)=>retainInterruptedPreparation(a,b,draft,failure,true)
  const answer=await transfer(src,next)
  assert.deepEqual(answer.restored,['one'])
  assert.deepEqual(await transfer(src,next),answer)
  assert.deepEqual(await transfer(next,again),answer)
  const spare=join(dir(next),'author-checkpoints',attempt,body.key+'-1.json')
  await writeFile(spare,saved(body))
  await assert.rejects(transfer(src,next),/unexpected reply in destination/)
  await rm(spare)
  const changed=join(dir(again),'author-checkpoints','active.json')
  await writeFile(changed,saved({...state,attempt:randomUUID()}))
  await assert.rejects(transfer(next,again),/another preparation attempt/)
  await writeFile(changed,saved(state))
  assert.deepEqual(await preparationOrigin(dir(again),scope,file(again),true),{file:file(src),key:key(src)})
  await assert.rejects(preparationOrigin(dir(again),scope,file(again),false),/origin changed/)
  await assert.rejects(preparationOrigin(dir(again),{...scope,contextSha256:'1'.repeat(64)},file(again),true),/origin changed/)
  await assert.rejects(preparationOrigin(dir(again),scope,file(next),true),/origin changed/)
  await assert.rejects(transfer(src,src))
  await writeFile(join(checkpoint,attempt,name),saved({...body,content:'edited'}))
  await assert.rejects(transfer(src,join(base,'tamper')))
  await writeFile(join(checkpoint,attempt,name),saved({...body,session:{...session,model:'other'}}))
  await assert.rejects(transfer(src,join(base,'other')),/absent/)
  await rm(join(checkpoint,attempt,name))
  await symlink(join(dir(next),'author-checkpoints',attempt,name),join(checkpoint,attempt,name))
  await assert.rejects(transfer(src,join(base,'link')))
  await writeFile(join(checkpoint,'active.json'),saved({...state,open:false}))
  await assert.rejects(transfer(src,join(base,'closed')),/inactive/)
  assert.equal(await readFile(join(dir(next),'author-checkpoints',attempt,name),'utf8'),saved(body))
  await assert.rejects(readFile(file(again)),{code:'ENOENT'})
})

function batchRows(prompt){
  const text=/^<case_author_batch>\n([\s\S]*?)\n<\/case_author_batch>\n/.exec(prompt)?.[1]
  return text?JSON.parse(text):undefined
}
function frames(items){
  return items.map(({id,answer})=>'<answer id="'+id+'">\n'+JSON.stringify(answer,null,2)+'\n</answer>').join('\n')
}
function fixture(stage,answer,calls){
  return async prompt=>{
    const rows=batchRows(prompt)
    calls.push({prompt,rows})
    const value=answer(prompt,rows,calls.length)
    const content=typeof value==='string'?value:JSON.stringify(value)
    const session={stage,sessionId:randomUUID(),profile:'named',model:'fixture',
      attempts:1,promptSha256:intakeHash(prompt),responseSha256:intakeHash(content)}
    return {prompt,reply:{content,session,usage:{inputTokens:7,outputTokens:3,totalTokens:10,cachedInputTokens:null}}}
  }
}

test('a revision carries only its verified shared author receipts and never overwrites an existing receipt',async t=>{
  const {retainCaseAuthorReceipts}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const root=await mkdtemp(join(tmpdir(),'p2c-retain-authors-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const send=fixture('1-02-controls',(_,rows)=>frames(rows.map(({id})=>({id,answer:{id}}))),calls)
  const [first]=await Promise.all(['first','second'].map(id=>group.run(id,join(root,id,'checks'),
    ()=>batchCaseAuthor('1-02-controls',id,'shared',send))))
  const dir=join(root,'first'),copy=join(root,'copy'),row={sessions:[first.session,first.session]}
  const sha=first.session.batch.recordSha256
  for(let i=0;i<2;i++)assert.deepEqual(await retainCaseAuthorReceipts(dir,copy,row),[sha])
  await verifyCaseAuthorBatchRecord(join(copy,'checks'),first.session,'first',first.content)
  const forged={...first.session,batch:{...first.session.batch,item:2}}
  await assert.rejects(retainCaseAuthorReceipts(dir,copy,{sessions:[forged]}))
  const path=join(copy,'checks','author-batches',sha+'.json')
  await writeFile(path,'changed')
  await assert.rejects(retainCaseAuthorReceipts(dir,copy,row),/differs/)
  assert.equal(await readFile(path,'utf8'),'changed')
})

test('case authors batch distinct targets but keep a target’s independent reads in different real sessions',async t=>{
  const root=await mkdtemp(join(tmpdir(),'p2c-author-batch-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const send=fixture('5-03-recompute',(_,rows)=>frames(rows.map(row=>({id:row.id,answer:{echo:row.prompt}}))),calls)
  const targets=['alpha','beta','gamma']
  const results=await Promise.all(targets.map(scope=>group.run(scope,join(root,scope),async()=>{
    assert(caseAuthorBatchActive('5-03-recompute',join(root,scope)))
    assert(!caseAuthorBatchActive('4-05'))
    return Promise.all(['forward','reverse'].map(order=>batchCaseAuthor('5-03-recompute',scope+' '+order,'same-settings',send)))
  })))
  assert.equal(calls.length,2)
  assert(calls.every(call=>call.rows?.length===3))
  for(const [i,pair] of results.entries()){
    assert.notEqual(pair[0].session.sessionId,pair[1].session.sessionId)
    for(const [j,reply] of pair.entries()){
      const prompt=targets[i]+' '+(j?'reverse':'forward')
      assert.deepEqual(JSON.parse(reply.content),{echo:prompt})
      assert.deepEqual(reply.session.batch.promptSha256,intakeHash(prompt))
      assert.equal(reply.session.promptSha256,intakeHash(calls[j].prompt))
      reply.session.jsonSha256=snapshotDigest(JSON.parse(reply.content))
      await verifyCaseAuthorBatchRecord(join(root,targets[i]),reply.session,prompt,reply.content)
    }
    assert.equal(pair[0].session.sessionId,results[0][0].session.sessionId)
  }
  const session=results[0][0].session
  await assert.rejects(verifyCaseAuthorBatchRecord(join(root,'alpha'),{...session,batch:{...session.batch,item:session.batch.item%3+1}}),/row changed/)
  const file=join(root,'alpha','author-batches',session.batch.recordSha256+'.json')
  const original=await readFile(file,'utf8')
  await writeFile(file,original+' ')
  await assert.rejects(verifyCaseAuthorBatchRecord(join(root,'alpha'),session),/digest changed/)
})

test('grouped validation retains valid rows and submits only unanswered or rejected rows again',async t=>{
  const root=await mkdtemp(join(tmpdir(),'p2c-author-batch-retry-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const send=fixture('5-03-cases',(prompt,rows,attempt)=>{
    if(!rows)return {value:prompt.slice(0,1)}
    const valid=rows.map(row=>({id:row.id,answer:{value:row.prompt.slice(0,1)}}))
    if(attempt===1)return frames([valid[0],valid[1],valid[1]])+
      '\n<answer id="3">\n{"value":"C"}}'
    return frames(valid)
  },calls)
  const targets=['A','B','C']
  const results=await Promise.all(targets.map(scope=>group.run(scope,join(root,scope),async()=>{
    const answers=[]
    const result=await structuredReply(scope,raw=>{
      assert.equal(raw.value,scope)
      return raw.value
    },prompt=>batchCaseAuthor('5-03-cases',prompt,'same-settings',send).then(reply=>{answers.push(reply);return reply}))
    for(const reply of answers)if(reply.session.batch)await verifyCaseAuthorBatchRecord(join(root,scope),reply.session)
    return {result,answers}
  })))
  assert.deepEqual(results.map(row=>row.result),targets)
  assert.equal(calls.length,3)
  assert.equal(calls[0].rows.length,3)
  assert(calls.slice(1).every(call=>!call.rows))
  const retryTargets=calls[0].rows.slice(1).map(row=>row.prompt[0]).sort()
  assert.deepEqual(calls.slice(1).map(call=>call.prompt[0]).sort(),retryTargets)
  for(const row of results){
    const retried=retryTargets.includes(row.result)
    assert.equal(row.answers.length,retried?2:1)
    if(retried)assert.equal(row.answers[1].session.batch,undefined)
  }
})

test('a malformed framed answer does not invalidate either neighboring result',async t=>{
  const root=await mkdtemp(join(tmpdir(),'p2c-author-batch-frames-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const send=fixture('5-03-cases',(_,rows)=>frames([{id:1,answer:{value:rows[0].prompt}}])+
    '\n<answer id="2">\n{"value":"broken"}}\n'+frames([{id:3,answer:{value:rows[2].prompt}}]),calls)
  const targets=['a','b','c']
  const replies=await Promise.all(targets.map(scope=>group.run(scope,join(root,scope),()=>
    batchCaseAuthor('5-03-cases',scope,'same',send))))
  for(const [i,reply] of replies.entries()){
    assert.equal(reply.content,reply.session.batch.item===2?'':JSON.stringify({value:targets[i]}))
    await verifyCaseAuthorBatchRecord(join(root,targets[i]),reply.session)
  }
  const first=calls[0].rows[0].prompt
  const oldPrompt=calls[0].prompt.split('</case_author_batch>\n')[0]+'</case_author_batch>\nOriginal envelope'
  const oldResponse=JSON.stringify({items:[{id:1,answer:{value:first}}]})
  const oldSession={...replies[targets.indexOf(first)].session,promptSha256:intakeHash(oldPrompt),responseSha256:intakeHash(oldResponse)}
  delete oldSession.batch
  const bytes=JSON.stringify({schemaVersion:1,prompt:oldPrompt,response:oldResponse,session:oldSession})+'\n'
  const recordSha256=intakeHash(bytes)
  await writeFile(join(root,first,'author-batches',recordSha256+'.json'),bytes)
  const content=JSON.stringify({value:first})
  const old={...oldSession,batch:{item:1,promptSha256:intakeHash(first),responseSha256:intakeHash(content),recordSha256}}
  await verifyCaseAuthorBatchRecord(join(root,first),old,first,content)
})

test('an invalid entire batch falls back to individual author requests with actual initial receipts',async t=>{
  const root=await mkdtemp(join(tmpdir(),'p2c-author-batch-invalid-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const send=async prompt=>{
    const rows=batchRows(prompt)
    calls.push(rows?.length??1)
    const content=rows?'<answer id="1">\n{"value":"A"}}\n</answer>':JSON.stringify({value:prompt[0]})
    const session={stage:'5-03-cases',sessionId:randomUUID(),profile:'named',model:'fixture',
      attempts:1,promptSha256:intakeHash(prompt),responseSha256:intakeHash(content)}
    return {prompt,reply:{content,session,usage:{inputTokens:7,outputTokens:3,totalTokens:10,cachedInputTokens:null}}}
  }
  const targets=['A','B']
  const results=await Promise.all(targets.map(scope=>group.run(scope,join(root,scope),async()=>{
    const replies=[]
    const result=await structuredReply(scope,raw=>{
      assert.equal(raw.value,scope)
      return raw.value
    },prompt=>batchCaseAuthor('5-03-cases',prompt,'same-settings',send).then(reply=>{replies.push(reply);return reply}))
    assert.equal(replies.length,2)
    assert.equal(replies[0].content,'')
    assert(!replies[1].session.batch)
    await verifyCaseAuthorBatchRecord(join(root,scope),replies[0].session,scope,'')
    return result
  })))
  assert.deepEqual(results,targets)
  assert.deepEqual(calls,[2,1,1])
})

test('case author batching never mixes different settings or a target with itself',async t=>{
  const root=await mkdtemp(join(tmpdir(),'p2c-author-batch-settings-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const send=fixture('5-03-cases',(prompt,rows)=>({prompt,rows}),calls)
  const [a,b]=await Promise.all(['first','second'].map((scope,i)=>group.run(scope,join(root,scope),()=>
    batchCaseAuthor('5-03-cases',scope,'settings-'+i,send))))
  assert.equal(calls.length,2)
  assert(!a.session.batch&&!b.session.batch)
  await group.run('same',join(root,'same'),async()=>{
    await assert.rejects(group.run('same',join(root,'duplicate'),async()=>null),/duplicate case author batch target/)
  })
})

test('a truncated combined reply is split into smaller independent batches',async t=>{
  const {DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const root=await mkdtemp(join(tmpdir(),'p2c-author-batch-split-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),sizes=[]
  const send=async prompt=>{
    const rows=batchRows(prompt)
    sizes.push(rows?.length??1)
    if(rows?.length===4)throw new DshTaskInterruption('truncated',false,1,'truncated')
    const content=frames(rows.map(row=>({id:row.id,answer:{value:row.prompt}})))
    return {prompt,reply:{content,session:{stage:'5-03-cases',profile:'p',model:'m',attempts:1,sessionId:randomUUID(),
      promptSha256:intakeHash(prompt),responseSha256:intakeHash(content)},usage:{inputTokens:1,outputTokens:1,totalTokens:2,cachedInputTokens:null}}}
  }
  const targets=['a','b','c','d']
  const replies=await Promise.all(targets.map(scope=>group.run(scope,join(root,scope),()=>
    batchCaseAuthor('5-03-cases',scope,'same',send))))
  assert.deepEqual(sizes,[4,2,2])
  assert.deepEqual(replies.map(reply=>JSON.parse(reply.content).value),targets)
  assert.equal(new Set(replies.map(reply=>reply.session.sessionId)).size,2)
})

test('independent plugin check authors preserve source text and keep scenario readers in separate calls',async t=>{
  const root=await mkdtemp(join(tmpdir(),'p2c-check-author-batch-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const source='export async function runtimeCheck(ctx) {\n  return ctx\n}\nexport async function integrationCheck(ctx) { return ctx }'
  const send=fixture('5-02',(prompt,rows)=>{
    assert(rows&&rows.length===2)
    const phases=new Set(rows.map(row=>row.prompt.split(':')[0]))
    assert.equal(phases.size,1)
    const phase=[...phases][0]
    return rows.map(row=>'<answer id="'+row.id+'">\n'+
      (phase==='source'?source+'\n// '+row.prompt:JSON.stringify({issues:[]}))+'\n</answer>').join('\n')
  },calls)
  const run=scope=>group.run(scope,join(root,scope),async()=>{
    const script=await batchCaseAuthor('5-02','source:'+scope,'same',send,undefined,'source')
    assert.equal(script.content,source+'\n// source:'+scope)
    const review=await batchCaseAuthor('5-02','coverage:'+scope,'same',send,undefined,'coverage')
    assert.deepEqual(JSON.parse(review.content),{issues:[]})
    assert.notEqual(script.session.sessionId,review.session.sessionId)
    await verifyCaseAuthorBatchRecord(join(root,scope),script.session,'source:'+scope,script.content)
    await verifyCaseAuthorBatchRecord(join(root,scope),review.session,'coverage:'+scope,review.content)
    return {script,review}
  })
  const [first,second]=await Promise.all(['a','b'].map(run))
  assert.equal(calls.length,2)
  assert.equal(first.script.session.sessionId,second.script.session.sessionId)
  assert.equal(first.review.session.sessionId,second.review.session.sessionId)
  assert.notEqual(first.script.session.batch.item,second.script.session.batch.item)
  await assert.rejects(verifyCaseAuthorBatchRecord(join(root,'a'),first.script.session,'source:b'),/row changed/)
})


for(const stage of ['1-02-controls','5-03-measure'])test(stage+' independent requests share a structured batch and retain the exact source row',async t=>{
  const root=await mkdtemp(join(tmpdir(),'p2c-control-batch-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const group=createCaseAuthorBatch(),calls=[]
  const send=fixture(stage,(_,rows)=>frames(rows.map(row=>({id:row.id,answer:{needs:[{id:row.prompt}]}}))),calls)
  const targets=['alpha','beta','gamma']
  const sessions=new Map()
  const results=await Promise.all(targets.map(scope=>group.run(scope,join(root,scope),async()=>{
    assert(caseAuthorBatchActive(stage,join(root,scope)))
    return structuredReply(scope,raw=>raw.needs,async message=>{
      const reply=await batchCaseAuthor(stage,message,'same-settings',send)
      sessions.set(scope,reply)
      return reply
    })
  })))
  assert.equal(calls.length,1)
  assert.deepEqual(results,targets.map(id=>[{id}]))
  // The underlying transport can restore the exact saved response row; a
  // different target's row cannot authenticate the source's answer.
  for(const [i,id] of targets.entries()){
    const reply=sessions.get(id)
    await verifyCaseAuthorBatchRecord(join(root,id),reply.session,id,reply.content)
    await assert.rejects(verifyCaseAuthorBatchRecord(join(root,id),reply.session,targets[(i+1)%targets.length]),/row changed/)
  }
})

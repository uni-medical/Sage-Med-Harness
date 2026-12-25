// LOCKED: false
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,readFileSync,readdirSync,symlinkSync,writeFileSync,existsSync,rmSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {parse as yaml} from 'yaml'

test('storage-heavy checks take turns without occupying lightweight slots or losing errors',async()=>{
  const {settleLimited}=await import('../../dist/core/shared/parallel.js')
  const inputs=Array.from({length:202},(_,i)=>i)
  let active=0,peak=0,heavy=0,peakHeavy=0
  const entered=[],assigned=[]
  const rows=await settleLimited(inputs,async n=>{
    peak=Math.max(peak,++active)
    if(n<102){
      peakHeavy=Math.max(peakHeavy,++heavy)
      entered.push(n)
    }
    try{
      await new Promise(resolve=>setImmediate(resolve))
      if(n===0 || n===153)throw Error('failed '+n)
      return n
    }finally{
      if(n<102)heavy--
      active--
    }
  },100,()=>100,n=>{assigned.push(n);return n<102})
  assert.equal(peak,100)
  assert.equal(peakHeavy,1)
  assert.deepEqual(entered,inputs.slice(0,102))
  assert.deepEqual(assigned,inputs)
  assert.deepEqual(rows.map(r=>r.status==='fulfilled'?r.value:r.reason.message),
    inputs.map(i=>i===0||i===153?'failed '+i:i))
  const started=[]
  const serial=await settleLimited([1,2,3],async n=>{started.push(n);return n},1,undefined,()=>true)
  assert.deepEqual(started,[1,2,3])
  assert.deepEqual(serial.map(x=>x.value),started)
  let done=false
  await assert.rejects(settleLimited([1,2,3],async()=>{
    await new Promise(resolve=>setImmediate(resolve))
    done=true
  },3,undefined,n=>{if(n===3)throw Error('classification failed');return true}),/classification failed/)
  assert.equal(done,true)
})

test('a local review can have 100 independent reads while preserving input order and draining failures',async()=>{
  const {settleLimited}=await import('../../dist/core/shared/parallel.js')
  const {readJobs,mapPaperInputs}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const {setImmediate:tick}=await import('node:timers/promises')
  for(const invalid of [0,-1,1.5,101,Infinity,null,'','01','1e2',{},[5]])assert.throws(()=>readJobs(invalid))
  assert.equal(readJobs('100'),100)
  await assert.rejects(settleLimited([],async()=>{},101))
  const rows=Array.from({length:203},(_,i)=>i)
  let active=0,peak=0
  const finished=await settleLimited(rows,async n=>{
    peak=Math.max(peak,++active)
    try {
      await tick()
      if(n%2===0)await tick()
      if(n===40)throw new Error('one failed read')
      return n
    }finally{active--}
  },100)
  assert.equal(active,0)
  assert.equal(peak,100)
  assert.equal(finished[40].status,'rejected')
  assert.deepEqual(finished.map(t=>t.status==='fulfilled'?t.value:null),rows.map(n=>n===40?null:n))
  assert.deepEqual(await mapPaperInputs(rows,async n=>n,'100'),rows)
  let done=0
  await assert.rejects(mapPaperInputs(rows,async n=>{
    if(n===0)await tick()
    done++
    if(n<=1)throw Error('bad item '+n)
  },'3'),/bad item 0/)
  assert.equal(done,rows.length)
})

test('a local read retries only resource pressure, retains stable indexes and caps repeated errors',async()=>{
  const {mapPaperInputs}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const calls=[0,0,0,0]
  const fail=code=>Object.assign(new Error(code),{code})
  const rows=['a','b','c','d']
  const result=await mapPaperInputs(rows,async(value,i)=>{
    calls[i]++
    if(i===1 && calls[i]===1)throw fail('EMFILE')
    if(i===3 && calls[i]<=2)throw fail('EAGAIN')
    return [i,value]
  },'100')
  assert.deepEqual(result,rows.map((value,i)=>[i,value]))
  assert.deepEqual(calls,[1,2,1,3])
  calls.fill(0)
  await assert.rejects(mapPaperInputs(rows,async(_,i)=>{
    calls[i]++
    if(i===0)throw fail('ENOENT')
    if(i===1)throw Error('different checksum')
    if(i===2)throw fail('ENFILE')
  },4),/ENOENT/)
  assert.deepEqual(calls,[1,1,3,1])
  await assert.rejects(mapPaperInputs([1],async()=>{throw fail('ENOMEM')},1),/ENOMEM/)
})

test('local job admission backs off on OS pressure and restores capacity gradually without repeating installs',async()=>{
  const {localCapacity,localResourcePressure,settleLimited}=await import('../../dist/core/shared/parallel.js')
  const load={usable:10000,overloaded:false}
  const {capacity,backoff}=localCapacity(100,100,()=>load)
  assert.equal(capacity(0),100)
  backoff()
  assert.equal(capacity(1),50)
  assert.equal(capacity(1000),50)
  assert.equal(capacity(1001),60)
  load.overloaded=true
  assert.equal(capacity(2001),30)
  load.overloaded=false
  load.usable=240
  assert.equal(capacity(3001),2)
  load.usable=0
  assert.equal(capacity(4001),1)
  load.usable=999999
  assert.equal(capacity(5001),11)
  for(let i=6;i<=20;i++)capacity(i*1000)
  assert.equal(capacity(20001),100)
  const problem=Object.assign(new Error('full'),{code:'ENOSPC'})
  const loop=new Error('EMFILE')
  loop.cause=loop
  assert.equal(localResourcePressure(loop),false)
  assert.equal(localResourcePressure(new Error('install',{cause:problem})),true)
  const seen=[]
  const results=await settleLimited([0,1,2,3,4],async index=>{
    seen.push(index)
    if(index===1){backoff();throw problem}
    return index
  },2,()=>capacity(20002))
  assert.equal(capacity(20003),50)
  assert.deepEqual(seen,[0,1,2,3,4])
  assert.deepEqual(results[1],{status:'rejected',reason:problem})
})

test('a lower live read limit pauses dispatch and invalid capacity drains started tasks',async()=>{
  const {settleLimited}=await import('../../dist/core/shared/parallel.js')
  const {setImmediate:tick}=await import('node:timers/promises')
  const counts=[]
  let active=0,limit=3,done=0
  await settleLimited([0,1,2,3,4],async()=>{
    counts.push(++active)
    await tick()
    limit=1
    active--
  },3,()=>limit)
  assert.deepEqual(counts,[1,2,3,1,1])
  limit=2
  await assert.rejects(settleLimited([0,1,2],async()=>{
    await tick()
    limit=0
    done++
  },2,()=>limit),/invalid active concurrency/)
  assert.equal(done,2)
})

test('blind and confirmation summaries keep both real row sessions without recording answers',async()=>{
  const {taskReplaySummary,taskExecutionIds}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const task={sessionId:'a',passed:true,attempts:3,differences:[],mismatchKinds:[],
    rowSessions:[{index:0,sessionId:'a',loadRetries:0,attempts:1},
      {index:1,sessionId:'b',loadRetries:1,attempts:2,rateLimitRetries:1}]}
  const blind=taskReplaySummary({...task,results:['private'],deliverables:['private']},'blind')
  assert.deepEqual(blind,{action:'blind',...task})
  const confirmation=taskReplaySummary({...task,sessionId:'c',rowSessions:task.rowSessions.map(
    (row,i)=>({...row,sessionId:i?'d':'c'}))},'confirm')
  assert.deepEqual([...taskExecutionIds([blind,confirmation])],['a','b','c','d'])
  assert.throws(()=>taskReplaySummary({...task,attempts:1},'blind'),/invalid isolated/)
  assert.throws(()=>taskReplaySummary({...task,rowSessions:null},'confirm'),/invalid isolated/)
  assert.throws(()=>taskReplaySummary(task,'execute'),/invalid task replay/)
  assert.throws(()=>taskExecutionIds([blind,taskReplaySummary({...task,sessionId:'x',
    rowSessions:[{...task.rowSessions[0],sessionId:'x'},task.rowSessions[1]]},'confirm')]),/repeated/)
  const {rowSessions,...single}=task
  assert.deepEqual(taskReplaySummary(single,'confirm'),{...single,action:'confirm'})
})

test('a prepared control reading keeps its reviewed draft, exact source, profile, model and response digest',async()=>{
  const {controlReadingForRevision}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const source='a'.repeat(64),digest='b'.repeat(64),answer='c'.repeat(64),id='a-'+'1'.repeat(20)
  const author={stage:'1-02-controls',sessionId:'read',profile:'test',model:'model',attempts:1,
    promptSha256:source,responseSha256:digest,jsonSha256:answer}
  const parent={draft:{draftId:id,paper:{targetType:'auto',deriveFromMaterials:true,materials:[{sha256:source}]}},
    review:{digest},routingPlan:{items:[]}}
  const item={number:1,route:'auto',artifact:{sha256:source}}
  const record={n:1,source,draftId:id,reviewDigest:digest,authors:[author],needs:[{id:'job'}]}
  const resume=row=>controlReadingForRevision(row,parent,item,author)
  assert.deepEqual(resume(record),{draftId:id,reviewDigest:digest,source,needs:record.needs,jsonSha256:answer})
  for(const change of [{source:answer},{draftId:'a-'+'2'.repeat(20)},{reviewDigest:source},{n:2},{needs:[]},
    {authors:[author,author]},{authors:[]},...[{jsonSha256:null},{model:'other'},{profile:'other'},{stage:'1-02'}]
      .map(changes=>({authors:[{...author,...changes}]}))]){
    assert.throws(()=>resume({...record,...change}))
  }
})

test('fixed results after independent source input review retain both authors and the revised implementation stages',async()=>{
  const {verifyCaseAuthors}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const decisions=[{status:'unavailable',reason:'Missing required record',inputIssues:[{id:1,code:'missing-input',passageIds:[0]}]},
    {status:'unavailable',reason:'Required record absent',inputIssues:[{id:1,code:'missing-input',passageIds:[0]}]}]
  const author=(stage,i)=>({stage,sessionId:'s'+i,profile:'test',model:'model',attempts:1,
    promptSha256:snapshotDigest(['prompt',i]),responseSha256:snapshotDigest(['reply',i]),
    jsonSha256:i<2?snapshotDigest(decisions[i]):snapshotDigest(['json',i])})
  const sessions=['5-03-cases','5-03-cases','4-01','5-03-cases','5-03-cases','4-02','4-03','5-03-recompute','5-03-recompute'].map(author)
  const proof={status:'consistent',computations:1,probeRevision:{parentDraftId:'a-'+'a'.repeat(20),reason:'inputIssue',ruleDesign:decisions},sessions}
  verifyCaseAuthors(proof,new Set(),true)
  for(const missing of [0,1,2,5,6])assert.throws(()=>verifyCaseAuthors({...proof,sessions:sessions.filter((_,i)=>i!==missing)},new Set(),true))
})

test('fixed source pointers replay as inconclusive evidence and are bound to the two reader sessions',async()=>{
  const {verifyCaseAuthors}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const ruleDesign=[[0,2],[2,1]].map(passageIds=>({status:'fixed',reason:'A direct count is required.',passageIds}))
  const sessions=ruleDesign.map((d,i)=>({stage:'5-03-cases',sessionId:'r'+i,profile:'test',model:'model',attempts:1,
    promptSha256:snapshotDigest(['request',i]),responseSha256:snapshotDigest(['reply',i]),jsonSha256:snapshotDigest(d)}))
  const sourceDraftId='a-'+'a'.repeat(20)
  const acceptance={sourceDraftId,criteria:[{id:1,needId:'count',source:'output',text:'Count the rows.'}]}
  const cases={acceptance,input:JSON.stringify([{input:'A'},{input:'B'}])}
  const proof={mode:'source-rules',status:'unresolved',computations:0,ruleDesign,sourceDraftId,sessions,acceptanceSha256:snapshotDigest(acceptance)}
  const verify=change=>verifyCaseAuthors({...proof,...change},new Set(),true,cases)
  verify({})
  assert.throws(()=>verify({status:'consistent'}),/not agreed/)
  assert.throws(()=>verify({ruleDesign:[ruleDesign[0],{...ruleDesign[1],passageIds:[0]}]}),/missing independent/)
  assert.throws(()=>verify({sessions:[sessions[0],{...sessions[1],promptSha256:sessions[0].promptSha256}]}),/missing independent/)
})

test('graph and search keep distinct interfaces for a shared task and reject duplicate contracts',async()=>{
  const {normalizeUserEntry,withUserInventory}=await import('../core/catalog/user-inventory.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {projectSearchEntries}=await import('../commands/search/search-cli.ts')
  const {capabilityIdentity}=await import('../core/graph/capability-registry.ts')
  const digest='a'.repeat(64)
  const empty={schemaVersion:1,artifact:'dsh-med-capability-registry',productIndexSha256:digest,
    semanticsSha256:digest,implementations:[],capabilities:[],relations:[],unresolved:[],bindings:[]}
  const variants=['table','number'].map(type=>({task:'summarize',inputs:[{type:'table'}],outputs:[{type}]}))
  const row=normalizeUserEntry({entry:{type:'skill',stable_id:'paper:summaries',name:'summaries',description:'Summarize rows.'},
    capabilities:[...variants,{task:'count'}]},'paper')
  const project=entry=>withUserInventory(empty,{digest,entries:[entry]},'/inventory/index.json')
  const registry=project(row),ids=registry.capabilities.map(c=>c.id),product=row.entry
  assert.equal(new Set(ids).size,3)
  assert.deepEqual(registry.relations.map(r=>r.to),ids)
  const identify=capabilityIdentity(product,registry.capabilities.toReversed())
  assert.deepEqual(registry.capabilities.map(c=>identify(c.task,c.contractDigest)),ids)
  assert.equal(ids[2],'cap:'+snapshotDigest([product.id,product.type,product.source.repository,
    product.source.revision,product.componentId,product.selection??null,product.sourceName??product.name,'count']).slice(0,40))
  const search=()=>projectSearchEntries([product],registry,{entries:[]})
  assert.deepEqual(search()[0].capabilities.map(c=>c.id),ids)
  const duplicate=structuredClone(row)
  duplicate.capabilities[1]=duplicate.capabilities[0]
  assert.throws(()=>project(duplicate),/duplicate registry id/)
  registry.capabilities[0].id=ids[1]
  assert.throws(search,/capability identity changed/)
})

test('a matched row diagnostic needs two complete blind successes, unchanged criteria and the original budget',async()=>{
  const {confirmedRecheck}=await import('../../docs/examples/metaharness/paper-task-isolation.mjs')
  const draftId='a-'+'1'.repeat(20),target='count',entryId='skill:user/added/test',casesSha256='2'.repeat(64)
  const identity={draftId,target,entryId,casesSha256,stage:'checks'}
  const pair={input:JSON.stringify(['a','b'].map(input=>({input,fields:{count:'number'}}))),expected:[{count:0},{count:1}]}
  const author=(stage,sessionId)=>({stage,sessionId,model:'fixture',profile:'test',attempts:1,
    promptSha256:'3'.repeat(64),responseSha256:'4'.repeat(64)})
  const audit={status:'consistent',computations:2,sourceDraftId:draftId,casesSha256,
    sessions:[author('5-03-recompute','forward'),author('5-03-recompute','reverse')]}
  const task=id=>({passed:true,loaded:[target],sessionId:id,casesSha256,profile:'test',model:'fixture',
    differences:[],mismatchKinds:[],results:structuredClone(pair.expected),attempts:1})
  const observation={action:'initial',sessionId:'prior',draftId,proposals:[],sessions:[author('5-04','review')],
    review:{cause:'unclear',reason:'产物与原文一致\uff1a核对执行过程。'},caseAudit:audit}
  const stopped={kind:'create-checks',draftId,generated:[],repair:{history:[observation],status:'no-progress',actualRechecks:0},
    taskCheck:{...task('prior'),passed:false,differences:['results[1].count'],mismatchKinds:['type'],
      feedback:[{field:'count',kind:'type'}],results:[{count:0},{count:null}]}}
  const screen={task:{...task('left'),attempts:2,rowSessions:['left','right'].map((sessionId,index)=>
    ({sessionId,index,loadRetries:0,attempts:1}))}}
  const full=id=>({kind:'create-checks',draftId,target,entryId,taskCheck:task(id),
    generated:[{draftId,target,entryId,sha256:'5'.repeat(64)}]})
  const bundle={stopped,first:stopped,screen,blind:full('first'),confirmation:full('second'),audit}
  assert.deepEqual(confirmedRecheck(bundle,pair,identity).map(h=>h.action),['initial','execute','confirm'])
  const previousRow={...stopped.taskCheck,sessionId:'older-left',attempts:2,
    rowSessions:['older-left','older-right'].map((sessionId,index)=>({sessionId,index,loadRetries:0,attempts:1}))}
  const repeated={...bundle,previousScreens:[previousRow]}
  const repeatedHistory=confirmedRecheck(repeated,pair,identity)
  assert.deepEqual(repeatedHistory.map(h=>h.action),['initial','execute','execute','confirm'])
  assert.deepEqual(repeatedHistory[1].differences,previousRow.differences)
  assert.deepEqual(repeatedHistory[2].feedback,stopped.taskCheck.feedback)
  assert.throws(()=>confirmedRecheck({...repeated,previousScreens:[previousRow,previousRow]},pair,identity))
  const badEnvelope={...previousRow,results:null,invalidResponse:true,differences:['results'],mismatchKinds:['type'],
    feedback:[{field:'results',kind:'type'}],responseIssues:['missing-deliverables']}
  const repairedEnvelope=confirmedRecheck({...bundle,previousScreens:[badEnvelope]},pair,identity)
  assert.deepEqual(repairedEnvelope.map(h=>h.action),['initial','execute','execute','confirm'])
  assert.deepEqual(repairedEnvelope[1].responseIssues,['missing-deliverables'])
  assert.deepEqual(repairedEnvelope[2].feedback,[...stopped.taskCheck.feedback,{field:'results',kind:'type'}])
  assert.throws(()=>confirmedRecheck({...bundle,previousScreens:[{...badEnvelope,results:[{}]}]},pair,identity),/invalid task response/)
  const earlierMatch={...previousRow,passed:true,differences:[],mismatchKinds:[],results:structuredClone(pair.expected)}
  delete earlierMatch.feedback
  const earlierFailure={...stopped.taskCheck,sessionId:'old-blind'}
  const next=confirmedRecheck({...bundle,previousScreens:[earlierMatch,earlierFailure]},pair,identity)
  assert.deepEqual(next.map(h=>h.action),['initial','execute','confirm','execute','confirm'])
  assert.deepEqual(next[2].differences,earlierFailure.differences)
  assert.deepEqual(next[3].feedback,stopped.taskCheck.feedback)
  assert.throws(()=>confirmedRecheck({...bundle,previousScreens:[earlierMatch]},pair,identity),/unfinished previous confirmation/)
  assert.throws(()=>confirmedRecheck({...bundle,previousScreens:[earlierFailure]},pair,identity),/prior execution/)

  assert.throws(()=>confirmedRecheck({...repeated,previousScreens:[{...previousRow,feedback:[{field:'other',kind:'type'}]}]},pair,identity))
  for(const patch of [
    x=>x.screen.task.results.reverse(),x=>x.screen.task.loaded=[],x=>x.stopped.taskCheck.results[1].count=1,
    x=>x.confirmation.taskCheck.sessionId='right',x=>x.blind.taskCheck.feedback=[{}],
    x=>x.blind.taskCheck.results[1].count=0,x=>x.confirmation.generated[0].sha256='6'.repeat(64),
    x=>x.audit.status='unresolved',x=>x.audit.computations=1,x=>x.stopped.repair.history[0].review.reason='依据不足',
    x=>x.stopped.repair.history[0].proposals.push('unconfirmed'),
    x=>{
      x.stopped.repair.actualRechecks=8
      x.stopped.repair.history.unshift(...Array.from({length:8},(_,i)=>({action:i?'execute':'initial',draftId,sessionId:'s'+i})))
    }
  ]){
    const altered=structuredClone(bundle)
    patch(altered)
    assert.throws(()=>confirmedRecheck(altered,pair,identity))
  }
  // Reading additional evidence may resolve an audit, never an answer mismatch.
  // Both whole-pair passes and the two independent derivations remain mandatory.
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const exactAudit={...audit,sessions:audit.sessions.map((session,i)=>({...session,
    promptSha256:String(6+i).repeat(64),
    jsonSha256:snapshotDigest({expected:i?[...pair.expected].reverse():pair.expected})}))}
  const invalid={...stopped.taskCheck,invalidResponse:true,results:null,differences:['results'],
    mismatchKinds:['type'],responseIssues:['delivery-count'],feedback:[{field:'results',kind:'type'}]}
  const formatStop={...stopped,taskCheck:invalid,repair:{status:'no-progress',maxRounds:10,actualRechecks:0,
    history:[{action:'initial',draftId,sessionId:invalid.sessionId,attempts:1,proposals:[],rejections:[],
      differences:invalid.differences,mismatchKinds:invalid.mismatchKinds,responseIssues:invalid.responseIssues}]}}
  const formatBundle={...bundle,first:formatStop,stopped:formatStop,audit:exactAudit}
  assert.deepEqual(confirmedRecheck(formatBundle,pair,identity).map(h=>h.action),['initial','execute','confirm'])
  const falseFormat=structuredClone(formatBundle)
  falseFormat.stopped.taskCheck.results=[{}]
  assert.throws(()=>confirmedRecheck(falseFormat,pair,identity))

  const initialPass={...full('initial-pass'),review:{digest:'a'.repeat(64)},repair:{status:'passed',
    maxRounds:10,actualRechecks:0,history:[{action:'initial',draftId,sessionId:'initial-pass',attempts:1,
      differences:[],proposals:[],rejections:[]}]}}
  const interruptedStop={kind:'create-checks',draftId,review:initialPass.review,generated:[],
    repair:{status:'interrupted',retryable:true,interruptionKind:'quota',attempts:0,maxRounds:9,actualRechecks:0,
      remainingRechecks:9,resumeRepairRounds:8,history:[{action:'initial',draftId,sessionId:'prior',attempts:1,
        differences:['results[1].count'],mismatchKinds:['type'],proposals:[],rejections:[]}]}}
  const interruptedBundle={...bundle,first:initialPass,stopped:interruptedStop,audit:exactAudit}
  const confirmIdentity={...identity,stage:'confirm'}
  assert.deepEqual(confirmedRecheck(interruptedBundle,pair,confirmIdentity).map(h=>h.action),
    ['initial','confirm','execute','confirm'])
  const changedInterrupted=structuredClone(interruptedBundle)
  changedInterrupted.stopped.repair.resumeRepairRounds=9
  assert.throws(()=>confirmedRecheck(changedInterrupted,pair,confirmIdentity))

  const ref={...identity,extraDigest:'e'.repeat(64)}
  const expanded=structuredClone(bundle)
  delete expanded.screen
  const reason=expanded.stopped.repair.history[0]
  delete reason.sessions
  delete reason.review
  reason.caseAudit={...reason.caseAudit,status:'unresolved'}
  expanded.audit={...audit,reviewSource:{digest:'d'.repeat(64)},
    sessions:[pair.expected,[...pair.expected].reverse()].map((expected,i)=>({
      ...author('5-03-recompute','audit-'+i),promptSha256:String(7+i).repeat(64),jsonSha256:snapshotDigest({expected})}))}
  assert.deepEqual(confirmedRecheck(expanded,pair,ref).map(h=>h.action),['initial','confirm'])
  expanded.stopped.taskCheck={...task('prior'),passed:false,matchesFrozen:true}
  assert.equal(confirmedRecheck(expanded,pair,ref).length,2)
  const interrupted={kind:'create-checks',draftId,generated:[],taskCheck:{...stopped.taskCheck,sessionId:'miss'}}
  // Failure in a separate, unassisted confirmation has no repair history.
  // Its first pass and that failure both remain in the same budget.
  const frozen={...expanded.audit}
  delete frozen.reviewSource
  const initial={...full('original'),repair:{status:'passed',actualRechecks:0,history:[
    {draftId,action:'initial',sessionId:'original',attempts:1,proposals:[],differences:[],caseAudit:frozen}]}}
  const unassisted={...bundle,first:initial,stopped:interrupted,audit:frozen}
  const post={...identity,stage:'confirm'}
  const complete=confirmedRecheck(unassisted,pair,post)
  assert.deepEqual(complete.map(h=>h.sessionId),['original','miss','left','first'])
  assert.deepEqual(complete[1].differences,['results[1].count'])
  assert.deepEqual(complete[2].feedback,interrupted.taskCheck.feedback)
  for(const mutate of [
    b=>{b.first.repair.history[0].action='execute'},
    b=>{b.first.taskCheck.results[0].count=5},
    b=>{b.first.taskCheck.feedback=[{field:'count',kind:'type'}]},
    b=>{b.stopped.taskCheck.feedback[0].field='unknown'},
    b=>{b.stopped.taskCheck.profile='different'},
    b=>{b.audit.sessions[0].jsonSha256='0'.repeat(64)},
    b=>{b.audit.status='unresolved'},
    b=>{b.first.generated[0].sha256='d'.repeat(64)},
    b=>{b.confirmation.taskCheck.sessionId='miss'},
    b=>{b.screen.task.rowSessions[1].sessionId='audit-0'},
    b=>{b.first.repair.history.push(b.first.repair.history[0])},
    b=>{delete b.first.repair.history[0].caseAudit},
  ]) {
    const changed=structuredClone(unassisted)
    mutate(changed)
    assert.throws(()=>confirmedRecheck(changed,pair,post))
  }
  assert.throws(()=>confirmedRecheck(unassisted,pair,{...post,extraDigest:'a'.repeat(64)}))
  const retry={...expanded,screen,observations:[full('intermediate'),interrupted]}
  const retried=confirmedRecheck(retry,pair,ref)
  assert.deepEqual(retried.map(h=>h.action),['initial','confirm','confirm','execute','confirm'])
  assert.deepEqual(retried.at(-2).feedback,interrupted.taskCheck.feedback)
  for(const edit of [
    x=>x.observations.reverse(),
    x=>x.observations[1].taskCheck.sessionId='left',
    x=>x.observations[1].taskCheck.results[1]={count:1},
    x=>x.observations[1].taskCheck.feedback[0].field='altered',
    x=>x.observations[0].generated[0].sha256='a'.repeat(64)
  ]){
    const bad=structuredClone(retry)
    edit(bad)
    assert.throws(()=>confirmedRecheck(bad,pair,ref))
  }
  for(const patch of [
    x=>delete x.audit.reviewSource,x=>x.stopped.taskCheck.matchesFrozen=false,
    x=>x.audit.sessions.reverse(),x=>x.audit.sessions[0].sessionId='reverse',
    x=>x.audit.sessions[1].jsonSha256=x.audit.sessions[0].jsonSha256,
    x=>x.stopped.repair.history[0].caseAudit.status='disputed',
    x=>x.stopped.repair.history[0].caseAudit.reviewSource=x.audit.reviewSource,
    x=>x.screen=screen,x=>x.confirmation.taskCheck.sessionId='audit-0'
  ]){
    const altered=structuredClone(expanded)
    patch(altered)
    assert.throws(()=>confirmedRecheck(altered,pair,ref))
  }
})

test('row execution receipts charge one execution while protecting both session IDs',async()=>{
  const {taskExecutionIds}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const rowSessions=['left','right'].map((sessionId,index)=>({index,sessionId,attempts:index+1,loadRetries:0}))
  const run={action:'execute',attempts:3,sessionId:'left',feedback:[{field:'size',kind:'type'}],rowSessions}
  const history=[{sessionId:'first'},run,{sessionId:'confirm'}]
  assert.deepEqual([...taskExecutionIds(history)],['first','left','right','confirm'])
  for(const patch of [{action:'initial'},{feedback:[]},{attempts:2},{sessionId:'other'},
    {rowSessions:[rowSessions[0]]},{rowSessions:[...rowSessions].reverse()}]) {
    assert.throws(()=>taskExecutionIds([{...run,...patch}]))
  }
  assert.throws(()=>taskExecutionIds([...history,{sessionId:'right'}]))
  assert.throws(()=>taskExecutionIds([{sessionId:'right'},run]))
  const rawConfirmation={...run,action:'confirm',feedback:undefined}
  for(const action of ['initial','confirm','revise','blind']){
    assert.deepEqual([...taskExecutionIds([{...rawConfirmation,action}])],['left','right'])
  }
  assert.throws(()=>taskExecutionIds([{sessionId:'right'},rawConfirmation]))
  assert.throws(()=>taskExecutionIds([rawConfirmation,{sessionId:'right'}]))
  assert.throws(()=>taskExecutionIds([{...rawConfirmation,rowSessions:[rowSessions[0],{...rowSessions[1],sessionId:'left'}]}]))
})

test('bound Skill uses exactly the reviewed provider lock despite other compatible wheel stores',async t=>{
  const {boundPythonEnvironment}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const dir=mkdtempSync(join(tmpdir(),'bound-provider-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const files=['a','b'].map(name=>{
    const bytes='0'.repeat(64)+'  wheels/'+name+'-1.0-py3-none-any.whl\n'
    const lock=createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(dir,lock+'.txt'),bytes)
    return {targetId:name,lock}
  })
  const [a,b]=files
  const same=[{...a,lock:b.lock},b]
  const selected=await boundPythonEnvironment(same,dir)
  assert.equal(selected.DSH_MED_PYTHON_WHEEL_LOCK,join(dir,b.lock+'.txt'))
  assert.equal(selected.DSH_MED_PYTHON_WHEEL_STORE,dir)
  await assert.rejects(boundPythonEnvironment(files,dir),/multiple Python locks/)
  await assert.rejects(boundPythonEnvironment([a,a],dir),/invalid CLI provider/)
  await assert.rejects(boundPythonEnvironment([{...a,lock:'../bad'}],dir),/invalid CLI provider/)
  writeFileSync(join(dir,b.lock+'.txt'),'wrong')
  await assert.rejects(boundPythonEnvironment(same,dir),/reviewed file changed/)
})

test('a caller outside the last scope needs its own approval, frozen checks and provider checks',async()=>{
  const {entryAddDraftView,entryAddAcceptanceDigest}=await import('../commands/create/entry-add-draft.ts')
  const provider={id:'encoder',type:'cli',decision:'generate',functionIds:['convert'],requires:[],binRef:'file'}
  const caller={id:'call',type:'skill',decision:'generate',functionIds:['run'],requires:['encoder']}
  const peer={...caller,id:'peer',requires:[],functionIds:['peer']}
  const items=[provider,caller,peer],outcomes=items.map(t=>({id:t.id,entryId:t.type+':'+t.id,outcome:'generated'}))
  const receipt={schemaVersion:1,routingPlan:{schemaVersion:1,items,pending:[],bins:[{ref:'file',command:{python:{name:'encode'}}}]},outcomes,entries:[]}
  const ids=['cli:encoder'],targets=outcomes.map(({id,entryId},i)=>i?{id,available:false}:{id,entryId,available:true})
  const draft={draftId:'a-'+'a'.repeat(20),revision:1,query:'convert',feedback:[],summary:'',sources:[],research:[],materialPins:[],input:[],
    missing:[],paper:{targetType:'auto'},approvedDigest:'b'.repeat(64),status:'produced',receipt,
    admissionTarget:'encoder',deferUnchecked:true,requirePythonChecks:true,localInventory:{status:'added',entryIds:ids,targets},
    lastBuild:{totalCount:1,entryIds:ids,formalEntryIds:ids,jointCheck:{status:'not-applicable',participants:[],conflicts:[]}}}
  draft.additionApprovedDigest=entryAddAcceptanceDigest(draft)
  const view=entryAddDraftView(draft)
  const hint=id=>view.nextActions.find(a=>a.action==='generate-checks' && a.args.includes(id)).description
  assert.match(hint('call'),/上游 encoder 已通过/)
  assert.ok(hint('call').includes('--accept '+draft.additionApprovedDigest+' --target call --defer-unchecked --freeze-checks --python-cases --checks call=call.mjs --checks encoder=encoder.json'))
  assert.doesNotMatch(hint('peer'),/encoder/)
  assert.ok(!view.nextActions.some(a=>a.action==='retry-checks'))
  assert.deepEqual(view.componentCounts,{formal:1,candidate:2})
  assert.equal(entryAddAcceptanceDigest(draft),draft.additionApprovedDigest)
  targets[0].available=false
  draft.lastBuild.formalEntryIds=[]
  assert.ok(entryAddDraftView(draft).nextActions.some(a=>a.action==='retry-checks' && a.args.includes('--resume')))
})

test('a revised CLI caller must keep its contract and pass a script derived from the current Skill',async()=>{
  const {boundSkillRevision,verifyRetainedBoundSkill}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {buildDeterministicSkillChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {userEntryId}=await import('../core/catalog/user-inventory.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  function pair(letter) {
    const name='writer',stable_id='demo/'+letter,entryId=userEntryId('skill',stable_id)
    const content='---\nname: writer\ndescription: Write output.\n---\nRun the save command using revision '+letter+'.'
    const filename='SKILL.md',preview=name+'.'+filename
    const tool={id:'save',entryId:'cli:user/added/'+letter,version:letter.repeat(64),outcome:'generated'}
    const binding={entryId:tool.entryId,version:tool.version,required:true,ref:'bin:save',bin:'save',tool:'bash'}
    const items=[{id:'save',type:'cli',functionIds:['save'],requires:[]},{id:name,type:'skill',functionIds:['write'],requires:['save']}]
    const routingPlan={schemaVersion:1,items,needs:[{id:'write',acceptance:'preserve all rows'}]}
    const outcomes=[tool,{id:name,outcome:'generated',entryId,bindings:[binding],files:[{filename,preview,sha256:intakeHash(content)}]}]
    const receipt={schemaVersion:1,routingPlan,outcomes,entries:[{type:'skill',name,stable_id}]}
    const draft={draftId:letter,query:'write rows',paper:{targetType:'auto',materials:[{id:'manual'}]},input:[{filename:preview,content}],receipt}
    const sha256=intakeHash(buildDeterministicSkillChecks([name],[{filename,content}]))
    return {view:{draft,routingPlan},check:{mode:'bound-skill',entryId,target:name,sha256}}
  }
  const before=pair('a'),after=pair('b')
  before.view.review={digest:'a'.repeat(64)}
  const retained=({view,check})=>verifyRetainedBoundSkill(before.view,view,before.check,check)
  retained(structuredClone(before))
  for(const tamper of [
    x=>x.view.draft.draftId='new',x=>x.view.review.digest='f'.repeat(64),
    x=>x.view.draft.input[0].content+='changed',x=>x.view.draft.receipt.outcomes[0].version='f'.repeat(64),
    x=>x.view.draft.receipt.outcomes[1].bindings[0].required=false,x=>x.check.sha256='f'.repeat(64)
  ]) {
    const changed=structuredClone(before)
    tamper(changed)
    assert.throws(()=>retained(changed))
  }
  const corrupt={...before.check,sha256:'f'.repeat(64)}
  assert.throws(()=>verifyRetainedBoundSkill(before.view,before.view,corrupt,corrupt),/reviewed body/)
  after.view.draft.parentDraftId=before.view.draft.draftId
  const proof=({view,check})=>boundSkillRevision(before.view,view,before.check,check)
  assert.deepEqual(proof(after),{previousEntryId:before.check.entryId,previousChecksSha256:before.check.sha256})
  for(const tamper of [
    x=>x.check.sha256=before.check.sha256,x=>x.check.entryId=before.check.entryId,
    x=>x.view.draft.input[0].content+='changed',x=>x.view.draft.parentDraftId='another',
    x=>x.view.routingPlan.needs[0].acceptance='ignore',
    x=>x.view.draft.receipt.outcomes[1].bindings[0].bin='erase',
    x=>x.view.draft.receipt.outcomes[1].bindings[0].required=false,
    x=>x.view.draft.receipt.outcomes[0].version='f'.repeat(64)
  ]) {
    const altered=structuredClone(after)
    tamper(altered)
    assert.throws(()=>proof(altered))
  }
})

test('bound Skill recovery requires the frozen script, exact CLI locks and visible installed bindings',async()=>{
  const {verifiedBoundBindings,pythonProviderResources,commandProviderDigest}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const test={mode:'bound-skill',target:'writer',entryId:'skill:user/added/write',sha256:'1'.repeat(64)}
  const refs=['a','b'].map(x=>({targetId:x,entryId:'cli:user/added/'+x,version:x.repeat(64),lock:'f'.repeat(64)}))
  const bindings=refs.map(({targetId:id,entryId})=>({ref:'bin:'+id,entryId,bin:id,version:'2'.repeat(64),required:true,tool:'bash'}))
  const receipt={routingPlan:{items:['writer','a','b'].map(id=>({id,requires:[]}))},outcomes:[
    {id:'writer',entryId:test.entryId,outcome:'generated',bindings},
    ...refs.map(({targetId:id,entryId},i)=>({id,entryId,version:bindings[i].version,outcome:'generated'}))
  ]}
  const nodes=[{targetId:'writer',entryId:test.entryId,version:'3'.repeat(64)},...refs].map(({entryId,targetId,version},i)=>
    ({entryId,targetId,version,origin:'generated',runStatus:'formal',installationStatus:'formal',
      componentType:i?'cli':'skill',reportSha256:String(i+4).repeat(64)}))
  const entries=nodes.map(({targetId,entryId,reportSha256},i)=>({targetId,entryId,config:{reportSha256,...(i?
    {pythonRuntime:'3.12.3-linux-x86_64',wheelLockSha256:refs[i-1].lock}:
    {checksSha256:test.sha256,requires:refs.map(({entryId,version})=>({entryId,version})),bindings:structuredClone(bindings)})}}))
  const v={graph:{nodes},checksFrozen:true,checksCorrections:0,admissions:nodes.map(({targetId,entryId,version},i)=>
    ({id:targetId,entryId,entryVersion:version,available:true,...(!i?{checksSha256:test.sha256}:{})})),
    jointCheck:{status:'passed',conflicts:[],configurationVerified:true,runtimeVerified:true,
      participants:[{entryId:test.entryId,entryVersion:nodes[0].version}],
      bindings:bindings.map(b=>({...b,owner:test.entryId,hostVisible:true}))}}
  const run=({v,entries,refs})=>verifiedBoundBindings(receipt,test,refs,v,{entries})
  assert.deepEqual(run({v,entries,refs}).map(r=>r.artifactVersion),bindings.map(b=>b.version))
  const native=structuredClone({v,entries,refs})
  const revision='a'.repeat(40)
  const config=native.entries[1].config={source:'github:sample/example?bin=a#'+revision,name:'a',revision,
    reportSha256:entries[1].config.reportSha256,receiptSha256:'1'.repeat(64),requiredEnvRefs:[],requires:[],bindings:[]}
  const commandSha256=commandProviderDigest(config,'a')
  delete native.refs[0].lock
  native.refs[0].commandSha256=commandSha256
  const support=run(native)
  assert.equal(support[0].commandSha256,commandSha256)
  assert.equal(support[1].lock,refs[1].lock)
  assert(!Object.hasOwn(support[0],'lock'))
  config.receiptSha256='f'.repeat(64)
  assert.equal(commandProviderDigest(config,'a'),commandSha256)
  for(const change of [
    x=>delete x.refs[0].commandSha256,x=>x.refs[0].lock='1'.repeat(64),
    x=>x.refs[0].commandSha256='5'.repeat(64),x=>x.refs[0].resourceSha256='6'.repeat(64),
    x=>delete x.entries[1].config.receiptSha256,x=>x.entries[1].config.revision='main',
    x=>x.entries[1].config.source=x.entries[1].config.source.replace('bin=a','bin=c'),
    x=>x.entries[1].config.source=x.entries[1].config.source.replace('sample','other'),
    x=>x.entries[1].config.requiredEnvRefs.push('API_KEY'),x=>x.entries[1].config.pythonRuntime='3.12.3-linux-x86_64'
  ]){
    const data=structuredClone(native)
    change(data)
    assert.throws(()=>run(data))
  }
  const resources=structuredClone({v,entries,refs})
  Object.assign(resources.entries[1].config,{pythonGrantedRefs:['MODEL_CACHE'],pythonCacheFiles:[
    {ref:'MODEL_CACHE',name:'config.json',sha256:'c'.repeat(64),type:'model',bytes:42}]})
  resources.refs[0].resourceSha256=pythonProviderResources(resources.entries[1].config)
  assert.equal(run(resources)[0].resourceSha256,resources.refs[0].resourceSha256)
  resources.entries[1].config.pythonCacheFiles[0].sha256='d'.repeat(64)
  assert.throws(()=>run(resources),/provider resource configuration changed/)
  for(const tamper of [
    x=>x.refs.pop(), x=>x.refs.reverse(), x=>x.v.checksFrozen=false, x=>x.v.checksCorrections=1,
    x=>x.v.graph.nodes[1].runStatus='candidate', x=>x.v.admissions[1].entryVersion='e'.repeat(64),
    x=>x.v.jointCheck.runtimeVerified=false, x=>x.v.jointCheck.bindings[1].hostVisible=false,
    x=>x.v.jointCheck.participants[0].entryId='unrelated',
    x=>x.entries[2].config.wheelLockSha256='8'.repeat(64),
    x=>x.entries[0].config.checksSha256='9'.repeat(64),
    x=>x.entries[0].config.requires[0].version=bindings[0].version,
    x=>x.entries[0].config.bindings[0].version=refs[0].version
  ]) {
    const data=structuredClone({v,entries,refs})
    tamper(data)
    assert.throws(()=>run(data))
  }
})

test('bound callers require the exact Skill installation and a live catalog probe even for optional tools',async()=>{
  const {verifiedBoundBindings}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const test={mode:'bound-skill',target:'report',entryId:'skill:user/added/report',sha256:'a'.repeat(64)}
  const refs=[
    {targetId:'shape',entryId:'skill:user/added/shape',version:'c'.repeat(64),origin:'generated',reportSha256:'d'.repeat(64)},
    {targetId:'count',entryId:'mcp:local/count',version:'e'.repeat(40),origin:'reuse',catalogGraph:'f'.repeat(64)}
  ]
  const binding={entryId:refs[1].entryId,version:refs[1].version,ref:'tool:count',tool:'mcp__server__count',required:false}
  const nodes=[{...refs[0],componentType:'skill'},{...refs[1],componentType:'mcp'},
    {entryId:test.entryId,targetId:test.target,version:'1'.repeat(64),origin:'generated',componentType:'skill',reportSha256:'2'.repeat(64)}]
    .map(n=>({...n,runStatus:'formal',installationStatus:'formal'}))
  const receipt={routingPlan:{items:nodes.map(n=>({id:n.targetId,requires:n.targetId==='report'?['shape']:[]}))},
    outcomes:nodes.map(n=>({entryId:n.entryId,version:n.version,id:n.targetId,outcome:n.origin,
      ...(n.targetId==='report'?{bindings:[binding]}:{})}))}
  const generated=nodes.filter(n=>n.origin==='generated')
  const entries=generated.map(({targetId,entryId,reportSha256},i)=>({targetId,entryId,config:{reportSha256,
    ...(i?{bindings:[binding],checksSha256:test.sha256,requires:[{entryId:refs[0].entryId,version:refs[0].version}]}:{checksSha256:'3'.repeat(64)})}}))
  const v={checksFrozen:true,checksCorrections:0,graph:{nodes},
    admissions:nodes.map(({targetId,entryId,version})=>({id:targetId,entryId,entryVersion:version,available:true,
      checksSha256:test.sha256,verification:{source:'installation',stages:{stage1_install:'passed',stage2_probe:'passed',stage3_contract:'not-run'}}})),
    jointCheck:{status:'passed',configurationVerified:true,runtimeVerified:true,conflicts:[],
      participants:generated.map(n=>({entryId:n.entryId,entryVersion:n.version})),
      bindings:[{...binding,owner:test.entryId,hostVisible:false}]}}
  const run=data=>verifiedBoundBindings(data.receipt,test,data.refs,data.v,{entries:data.entries})
  assert.equal(run({receipt,refs,v,entries})[1].hostVisible,false)
  for(const edit of [
    x=>x.v.admissions[1].verification.source='catalog',
    x=>x.v.admissions[1].verification.stages.stage2_probe='not-run',
    x=>x.v.jointCheck.participants.shift(), x=>x.v.jointCheck.bindings[0].required=true,
    x=>x.entries[1].config.requires[0].version='b'.repeat(64),
    x=>x.refs[1].catalogGraph=null, x=>x.v.admissions[0].entryVersion='0'.repeat(64)
  ]){
    const data=structuredClone({receipt,refs,v,entries})
    edit(data)
    assert.throws(()=>run(data))
  }
})
import {entryQaIdentity,entryQaOutcome,entryQaRecord,parseEntryQaPolicy} from '../core/catalog/entry-qa-policy.ts'
import {loadSettings,saveSettings} from '../commands/metaharness/settings.ts'
import {configureSharedProviderPace,initBatchQuota,readBatchQuota,reserveBatchCall} from '../commands/metaharness/batch-quota.ts'
import {failedCaseFields,isPaperCasePair,paperCaseAssertions} from '../commands/create/paper2plugin/skill-cases.ts'

const script=resolve('docs/examples/metaharness/paper-batch.mjs')
function scratch(t) {
  const dir=mkdtempSync(join(tmpdir(),'paper-batch-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
test('Skill repair summaries keep the prior observations for the exact reviewed draft and frozen cases',async t=>{
  const {loadSkillFeedback,saveSkillFeedback,skillFeedbackObservations,skillFeedbackSummary}=await import('../commands/create/paper2plugin/skill-feedback.ts')
  const root=scratch(t)
  const scope={draftId:'a-'+'1'.repeat(20),acceptanceSha256:'a'.repeat(64),targetId:'count',casesSha256:'b'.repeat(64)}
  const archived={draftId:scope.draftId,sessionId:'archived-actual-session',action:'execute',attempts:1,
    differences:['results[0].count'],proposals:[],rejections:[],review:{cause:'unclear',reason:'Verify the original count rule.'}}
  assert.throws(()=>skillFeedbackObservations([archived]),/invalid feedback observation time/)
  const recovered=skillFeedbackObservations([archived],100)
  const verdict=kind=>({checks:[{id:1,verdict:kind,reason:'private reviewer quote'}]})
  const reviews=[
    {result:{observations:[verdict('satisfied'),verdict('correct-stop')]}},
    {result:{observations:[verdict('failed'),verdict('satisfied')]}}
  ]
  const [prior]=skillFeedbackObservations([{...archived,differences:['results[1].rule_1'],
    ruleObservation:{deliverables:['private output'],ruleVerification:{reviews}}}],200)
  assert.deepEqual(prior.feedback.reviewSignals,[{id:1,kind:'stop-disputed'}])
  assert.doesNotMatch(JSON.stringify(prior),/private reviewer|private output|correct-stop/)
  const signed={...scope,targetId:'rule-review'},signalRoot=scratch(t)
  await saveSkillFeedback(signed,[prior],signalRoot)
  assert.deepEqual(await loadSkillFeedback(signed,signalRoot),[prior])
  for(const signal of [{id:0,kind:'stop-disputed'},{id:1,kind:'invented'},{id:1,kind:'stop-disputed',quote:'private'}]){
    const invalid={...prior,feedback:{...prior.feedback,reviewSignals:[signal]}}
    await assert.rejects(saveSkillFeedback(signed,[invalid],signalRoot))
  }
  const repeated=Array.from({length:25},(_,i)=>'results[0].rows['+i+'].score')
  const differences=[...repeated,'results[0].rows[0].label','results[1].flag']
  const mismatchKinds=[...repeated.map(()=>'value'),'missing','type']
  const [focused]=skillFeedbackObservations([{...archived,differences,mismatchKinds}],100)
  assert.equal(focused.feedback.failedFieldCount,27)
  assert.deepEqual(focused.feedback.failedFields,[...repeated.slice(0,4),'results[0].rows[0].label','results[1].flag'])
  assert.deepEqual(focused.feedback.mismatchKinds,['value','value','value','value','missing','type'])
  assert.deepEqual(recovered[0].feedback,{round:1,draftId:scope.draftId,action:'execute',
    failedFields:['results[0].count'],failedFieldCount:1,diagnosis:{cause:'unclear',reason:'Verify the original count rule.'},
    proposals:0,rejections:[],rejectionCount:0})
  assert.equal(recovered[0].observedAt,100)
  assert.equal(skillFeedbackObservations([{...archived,observedAt:99}],100)[0].id,recovered[0].id)
  const paired=skillFeedbackObservations([{...archived,pattern:'identical-rows',mismatchKinds:['value']}],100)
  const pairedScope={...scope,targetId:'paired'}
  await saveSkillFeedback(pairedScope,paired,root)
  const pairSummary=skillFeedbackSummary(await loadSkillFeedback(pairedScope,root))
  assert.equal(pairSummary[0].pattern,'identical-rows')
  assert(!('pattern' in recovered[0].feedback))
  for(const patch of [{pattern:'assumed-branch'},{pattern:null},{differences:[],mismatchKinds:[]},
    {responseIssues:['results-array']},{ruleFailures:[{id:1,kind:'missing-resource'}]}]){
    assert.throws(()=>skillFeedbackObservations([{...archived,pattern:'identical-rows',...patch}],100),/invalid fixed result pattern/)
  }
  const archivedScope={...scope,targetId:'previous'}
  const archivedRoot=join(root,'archived')
  await saveSkillFeedback(archivedScope,recovered,archivedRoot)
  assert.deepEqual(await loadSkillFeedback(archivedScope,archivedRoot),recovered)
  const observation=(n,extra={})=>({id:n.toString(16).padStart(64,'0'),observedAt:n,feedback:{
    round:1,draftId:scope.draftId,action:'initial',failedFields:['results[0].count'],failedFieldCount:1,
    mismatchKinds:['value'],rejections:[],rejectionCount:0,proposals:0,...extra}})
  assert.deepEqual(await loadSkillFeedback(scope,root),[])
  const first=observation(1,{diagnosis:{cause:'plan',rule:'Count documented empty fields'}})
  await saveSkillFeedback(scope,[first],root)
  await Promise.all([saveSkillFeedback(scope,[observation(2)],root),saveSkillFeedback(scope,[observation(3)],root)])
  const updated=observation(2,{action:'execute',proposals:1,rejections:['No changed procedure'],rejectionCount:1})
  await saveSkillFeedback(scope,[updated],root)
  const rows=await loadSkillFeedback(scope,root)
  assert.deepEqual(rows,[first,updated,observation(3)])
  assert.deepEqual(skillFeedbackSummary(rows).map(r=>[r.round,r.action]),[[1,'initial'],[2,'execute'],[3,'initial']])
  for(const changes of [{draftId:'a-'+'2'.repeat(20)},{targetId:'other'},{acceptanceSha256:'c'.repeat(64)},{casesSha256:'d'.repeat(64)}])
    assert.deepEqual(await loadSkillFeedback({...scope,...changes},root),[])
  await saveSkillFeedback(scope,Array.from({length:12},(_,i)=>observation(i+4)),root)
  const bounded=await loadSkillFeedback(scope,root)
  assert.equal(bounded.length,11)
  assert.equal(bounded.at(-1).observedAt,15)
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const file=join(root,'repairs','skill-feedback',snapshotDigest(scope)+'.json')
  const changed=JSON.parse(readFileSync(file,'utf8'))
  changed.observations[0].feedback.diagnosis={cause:'plan',rule:'Changed on disk'}
  writeFileSync(file,JSON.stringify(changed))
  await assert.rejects(loadSkillFeedback(scope,root),/Skill feedback record changed/)
})
test('paper controls bind missing URLs only to unique, identical source documents and replay the frozen links',async()=>{
  const {bindLiteratureLinks}=await import('../../docs/examples/metaharness/paper-runtime-controls.mjs')
  const item={number:6,medId:'MED-AG-0006',kind:'downloaded_pdf',sha256:'b'.repeat(64),paperUrl:null}
  const paper_url='https://arxiv.org/abs/2601.12345v2'
  const link={id:item.medId,sha256:item.sha256,paper_url}
  const run=(refs,change={})=>bindLiteratureLinks([{...item,...change}],new Set([6]),refs)
  const result=run([{...link,title:'author',file:'private'}])
  assert.deepEqual(result,{items:[{...item,paperUrl:paper_url}],links:[link]})
  assert.deepEqual(run(result.links),result)
  assert.equal(item.paperUrl,null)
  for(const refs of [[],[link,link],[{...link,sha256:'a'.repeat(64)}],[{...link,id:'MED-AG-0007'}],
    [{...link,paper_url:paper_url+'?token=unsafe'}]])assert.throws(()=>run(refs))
  for(const change of [{kind:'text'},{number:6,medId:'MED-AG-0007'},{paperUrl:paper_url+'#other'}])
    assert.throws(()=>run([link],change))
  assert.deepEqual(run([],{paperUrl:paper_url}).links,[])
})

test('paper controls preserve public literature identities and reject unrelated URL parameters',async()=>{
  const {literatureUrl}=await import('../../docs/examples/metaharness/paper-runtime-controls.mjs')
  for(const url of ['https://openreview.net/forum?id=Aa_19-Q','https://openreview.net/pdf?id=Bb19',
      'https://doi.org/10.1000/example','https://arxiv.org/abs/2001.12345v1'])assert.equal(literatureUrl(url),url)
  assert.equal(literatureUrl('http://arxiv.org/abs/2001.12345v1'),'https://arxiv.org/abs/2001.12345v1')
  for(const url of ['https://openreview.net/forum?id=AB&id=AB','https://openreview.net/forum?id=abc%26key',
    'https://openreview.net/forum?id=','https://openreview.net/forum','https://openreview.net/forum?id=a&token=b',
    'https://openreview.net.example.org/forum?id=AB','https://openreview.net/login?id=AB',
    'https://user@openreview.net/forum?id=A','https://doi.org/id?access=abc','https://example.org/#fragment',
    'http://example.org/abs/2001.12345','http://arxiv.org/other','https://openreview.net:444/pdf?id=AB'])
    assert.throws(()=>literatureUrl(url),/unexpected source URL/)
})

test('a DSH check revision requires a proven script defect and its own exact approval',async t=>{
  const {proposeCheckRevision,reviewedCheckRevision}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {digest,hash}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const {recordGeneratedChecks}=await import('../../dist/commands/create/paper2plugin/checks-review.js')
  const dir=scratch(t), checks=join(dir,'checks'), oldRoot=process.env.DSH_MED_USER_INVENTORY
  process.env.DSH_MED_USER_INVENTORY=join(dir,'inventory')
  t.after(()=>{
    if (oldRoot===undefined) delete process.env.DSH_MED_USER_INVENTORY
    else process.env.DSH_MED_USER_INVENTORY=oldRoot
  })
  mkdirSync(checks)
  const draftId='a-'+'a'.repeat(20),entryId='dsh-plugin:user/added/'+'f'.repeat(24)
  const source='export async function runtimeCheck(ctx, assert){ assert.ok(notBound(ctx)) }\n'+
    'export async function integrationCheck(ctx, assert){ assert.ok(ctx) }\n'
  const next=source.replace('notBound','Boolean')
  const target='orchestration',file=target+'-'+'1'.repeat(36)+'.mjs'
  writeFileSync(join(checks,file),source)
  const row={mode:'plugin',target,entryId,file,sha256:hash(source)}
  const other={mode:'task',target:'other',error:'pending'}
  const approval={draftId,number:23,digest:'a'.repeat(64),checksSha256:digest([row,other])}
  const generated={stage:'generate',draftId,number:23,checks:[row,other],approval,attempt:1}
  const component={id:target,entryId,type:'dsh-plugin',origin:'generated',status:'candidate'}
  const verified={stage:'validate',draftId,number:23,finishedAt:'2026-01-01',approval,components:[component]}
  const receipt=approval.digest+'/'+target
  let calls=0
  async function request(...args) {
    calls++
    assert.equal(args[args.indexOf('--previous')+1],join(checks,file))
    assert.match(args[args.indexOf('--feedback')+1],/notBound is not defined/)
    const out=args[args.indexOf('--out')+1],sha256=hash(next)
    writeFileSync(out,next,{flag:'wx'})
    await recordGeneratedChecks(receipt,out,sha256)
    const sessions=[{stage:'5-02',sessionId:'recheck-session',model:'fixture',profile:'review',
      attempts:1,promptSha256:hash('prompt'),responseSha256:hash('answer')}]
    return {generated:[{draftId,target,entryId,out,sha256,revised:true,sessions}]}
  }
  assert.equal(await proposeCheckRevision(dir,generated,verified,request),undefined,'operator-supplied script')
  await recordGeneratedChecks(receipt,join(checks,file),row.sha256)
  assert.equal(await proposeCheckRevision(dir,generated,{...verified,components:[{...component,status:'formal'}]},request),undefined)
  const path=await proposeCheckRevision(dir,generated,verified,request)
  const proposal=JSON.parse(readFileSync(path))
  assert.notEqual(proposal.approval.checksSha256,approval.checksSha256)
  assert.equal(readFileSync(join(checks,file),'utf8'),source)
  assert.equal(await proposeCheckRevision(dir,generated,verified,request),undefined)
  assert.equal(calls,1)
  const accept=grant=>reviewedCheckRevision(dir,generated,verified,grant)
  await assert.rejects(accept(approval),/unapproved/)
  for (const change of [{number:42},{attempt:'/../../escape'},{attempt:Number.MAX_SAFE_INTEGER},{draftId:'a-'+'0'.repeat(20)}]) {
    await assert.rejects(reviewedCheckRevision(dir,{...generated,...change},verified,proposal.approval),/invalid prior checkpoints/)
  }
  await assert.rejects(reviewedCheckRevision(dir,generated,{...verified,number:42},proposal.approval),/invalid prior checkpoints/)
  const approved=await accept(proposal.approval)
  assert.equal(approved.attempt,2)
  assert.equal(approved.checks[0].sha256,hash(next))
  assert.deepEqual(approved.checks[1],other)
  assert.equal(generated.checks[0].sha256,hash(source))
  const sibling={...row,target:'memory',file:'memory-'+'2'.repeat(36)+'.mjs'}
  writeFileSync(join(checks,sibling.file),source)
  await recordGeneratedChecks(approval.digest+'/memory',join(checks,sibling.file),sibling.sha256)
  const pair=[sibling,row,other], grant={...approval,checksSha256:digest(pair)}
  const batch={...generated,checks:pair,approval:grant}
  const review={...verified,approval:grant,components:[{...component,id:'memory'},component]}
  const decline=async()=>({checkFailures:[{reason:'no supported edit'}]})
  await assert.rejects(proposeCheckRevision(dir,batch,review,decline),/memory.*no supported edit/)
  const partialPath=await proposeCheckRevision(dir,batch,review,(...args)=>
    args[args.indexOf('--target')+1]==='memory'?decline():request(...args))
  const partial=JSON.parse(readFileSync(partialPath))
  assert.deepEqual(partial.unresolved,[{target:'memory',reason:'no supported edit'}])
  const restored=await reviewedCheckRevision(dir,batch,review,partial.approval)
  assert.deepEqual(restored.checks[0],sibling)
  assert.equal(restored.checks[1].sha256,hash(next))
  assert.deepEqual(restored.checks[2],other)
  partial.checks[0].error='unreviewed'
  partial.approval.checksSha256=digest(partial.checks)
  writeFileSync(partialPath,JSON.stringify(partial))
  await assert.rejects(reviewedCheckRevision(dir,batch,review,partial.approval),/unrelated check changed/)
  const tampered=structuredClone(proposal)
  tampered.checks[1].error='replacement'
  tampered.approval.checksSha256=digest(tampered.checks)
  writeFileSync(path,JSON.stringify(tampered))
  await assert.rejects(accept(tampered.approval),/unrelated check changed/)
  writeFileSync(path,JSON.stringify(proposal))
  writeFileSync(join(checks,proposal.checks[0].file),next+'// modified')
  await assert.rejects(accept(proposal.approval),/reviewed file changed/)
})

test('a failed plugin check preparation can be filled once under a new exact approval',async t=>{
  const {proposeCheckRevision,reviewedCheckRevision}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {digest,hash}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const {recordGeneratedChecks}=await import('../../dist/commands/create/paper2plugin/checks-review.js')
  const dir=scratch(t),checks=join(dir,'checks'),oldRoot=process.env.DSH_MED_USER_INVENTORY
  mkdirSync(checks)
  process.env.DSH_MED_USER_INVENTORY=join(dir,'inventory')
  t.after(()=>{
    if (oldRoot===undefined) delete process.env.DSH_MED_USER_INVENTORY
    else process.env.DSH_MED_USER_INVENTORY=oldRoot
  })
  const target='orchestration',draftId='a-'+'b'.repeat(20),entryId='dsh-plugin:user/added/'+'c'.repeat(24)
  const accept=hash('review'),number=46
  const missing={target,entryId,mode:'plugin',key:digest([accept,target,entryId]),error:'untrusted generation failure'}
  const sibling={target:'other',mode:'task',error:'unrelated'}
  const component={id:target,entryId,type:'dsh-plugin',origin:'generated',status:'candidate'}
  function checkpoints(row=missing,change={}) {
    const checks=[row,sibling],approval={draftId,number,digest:accept,checksSha256:digest(checks)}
    const generated={stage:'generate',number,attempt:2,approval,draftId,checks}
    const validation={stage:'validate',number,approval,draftId,checks,finishedAt:'2026-01-01',retryable:true,components:[component],...change}
    return [generated,validation]
  }
  let calls=0
  const source='export async function runtimeCheck(ctx, assert){assert.ok(ctx)}\n'+
    'export async function integrationCheck(ctx, assert){assert.ok(ctx)}\n'
  const cli=async(...args)=>{
    calls++
    assert.deepEqual(args.slice(0,-1),['checks','--draft',draftId,'--target',target,'--out'])
    const out=args.at(-1)
    writeFileSync(out,source,{flag:'wx'})
    const sessions=[{stage:'5-02',sessionId:'first-check',model:'fixture',profile:'review',attempts:1,
      promptSha256:hash('prompt'),responseSha256:hash('answer')}]
    return {generated:[{draftId,target,entryId,out,sha256:hash(source),revised:false,sessions}]}
  }
  for (const change of [{file:'lost.mjs'},{sha256:null},{error:''},{mode:'task'},{key:hash('other')},{target:'../escape'}]) {
    assert.equal(await proposeCheckRevision(dir,...checkpoints({...missing,...change}),cli),undefined)
  }
  for (const change of [{checks:[]},{components:[component,component]},{retryable:false},{error:'interrupted'},
    {components:[{...component,status:'formal'}]},{components:[{...component,entryId:'unrelated'}]}]) {
    assert.equal(await proposeCheckRevision(dir,...checkpoints(missing,change),cli),undefined)
  }
  assert.equal(calls,0)
  const [generated,validation]=checkpoints()
  const path=await proposeCheckRevision(dir,generated,validation,cli)
  assert.equal(calls,1)
  const proposal=JSON.parse(readFileSync(path))
  const [row,peer]=proposal.checks
  assert.equal(row.revision.previous,null)
  assert.equal(row.revision.reason,'missing-independent-check')
  assert(!Object.hasOwn(row,'error'))
  assert.deepEqual(peer,sibling)
  assert.deepEqual(proposal.previous,generated.approval)
  const review=approval=>reviewedCheckRevision(dir,generated,validation,approval)
  await assert.rejects(review(generated.approval),/unapproved/)
  await assert.rejects(review(proposal.approval),/missing DSH check provenance/)
  const file=join(checks,row.file)
  await recordGeneratedChecks(accept+'/'+target,file,row.sha256)
  const revised=await review(proposal.approval)
  assert.equal(revised.attempt,3)
  assert.deepEqual(revised.checks,proposal.checks)
  assert.deepEqual(generated.checks,[missing,sibling])
  const altered=structuredClone(proposal)
  altered.checks[0].revision.previous=hash('invented-parent')
  altered.approval.checksSha256=digest(altered.checks)
  writeFileSync(path,JSON.stringify(altered))
  await assert.rejects(review(altered.approval),/lost its parent/)
  writeFileSync(path,JSON.stringify(proposal))
  writeFileSync(file,source+'// changed')
  await assert.rejects(review(proposal.approval),/reviewed file changed/)
})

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

function draftAuthors(draft) {
  const {artifact,sha256}=draft.research.at(-1)
  const raw=readFileSync(artifact)
  assert.equal(createHash('sha256').update(raw).digest('hex'),sha256)
  const {authorSessions}=JSON.parse(raw)
  assert.ok(authorSessions.every(s=>s.profile && s.model==='deepseek-fixture' && s.attempts>=1 &&
    [s.promptSha256,s.responseSha256].every(h=>/^[a-f0-9]{64}$/.test(h)) &&
    Object.keys(s).every(k=>['stage','profile','model','sessionId','attempts','promptSha256','responseSha256','jsonSha256'].includes(k))))
  assert.equal(new Set(authorSessions.map(s=>s.sessionId)).size,authorSessions.length)
  return authorSessions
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
  writeFileSync(mock,`import {existsSync,readFileSync,writeFileSync} from 'node:fs'
const {replies,checks,retryMode,cause}=JSON.parse(readFileSync(process.env.REPLIES))
globalThis.fetch=async (url,opts)=>{
  if(String(url)!=='https://example.invalid/v1/chat/completions') throw Error('unexpected network')
  if(process.argv.includes('checks') || opts.body.includes('<needs_and_choices>'))throw Error('authoring must run in DSH')
  const content=JSON.stringify(replies.shift()??{})
  return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},choices:[{message:{content},finish_reason:'stop'}]})
}
if(process.env.DSH_MED_DEPTH){
  globalThis.fetch=async (url,opts)=>{
    const req=JSON.parse(opts.body)
    const message=req.messages.flatMap(m=>m.role==='user'?[typeof m.content==='string'?m.content:m.content.map(c=>c.text).join('')]:[]).join('')
    const event=(data,reason)=>'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:'deepseek-fixture',created:1,
      ...(pause && reason==='stop' && message.includes('<current_artifact>') ?
        {usage:{prompt_tokens:50000,completion_tokens:1,total_tokens:50001}}:{}),
      choices:[{index:0,delta:data,finish_reason:reason}]})+'\\n\\n'
    const probeFeedback=message.includes('<target_scope>') && retryMode?.startsWith('input-issue')
      ? JSON.parse(message.split('<request>').at(-1).split('</request>')[0]).feedback.at(-1) : ''
    const pause=retryMode==='pause-revision'
    const resume=retryMode==='resume-revision'
    const reviseSteps=retryMode==='input-issue-chain' || pause || resume
    const reviewed=process.env.REPLIES+'.reviewed-'+cause+(pause?'.pause':resume?'.resume':'')
    if (retryMode?.startsWith('input-issue') && message.includes('<needs_and_choices>'))
      throw Error('unexpected full replan during fixed-task repair')
    if (reviseSteps && existsSync(reviewed) && message.includes('<target_scope>'))
      throw Error('fixed probes cannot be redesigned')
    if (message.includes('<requirements>') && !message.includes('LLM-as-judge 用当前模型评审'))
      throw Error('independent case stage is missing the shared model scope')
    if(message.includes('missing_probe_only'))throw Error('probe author leaked an answer into independent verification')
    if (message.includes('private-correction-hint') || message.includes('712749')) throw Error('previous answers or hints leaked')
    if (!message.includes('<synthetic_cases>')) {
      let content
      if (message.includes('<required_results>') && message.includes('<public_fields>')) {
        if(JSON.parse(message.split('<declared_input>')[1].split('</declared_input>')[0])!=='list' ||
            message.includes('Count empty titles')) throw Error('only the public input may flow from the plan')
        if(!message.includes('<check_scope>') || message.includes('<inputs>') || message.includes('<expected>') ||
            message.includes('<current_artifact>')) throw Error('coverage needs public probes only')
        const rows=JSON.parse(message.split('<required_results>')[1].split('</required_results>')[0])
        const fields=Object.keys(JSON.parse(message.split('<public_fields>')[1].split('</public_fields>')[0]))
        content=JSON.stringify({coverage:rows.map(({id,text})=>({id,fields,
          missing:retryMode==='coverage-gap' && id===2 ? [text] : [],units:[null,null]}))})
      }
      else if (message.includes('<check_scenarios>')) {
        if(message.includes('<plugin_artifacts>'))throw Error('scenario reviewer received source code')
        const effects=message.split('<required_effects>')[1]?.split('</required_effects>')[0]
        const lines=JSON.parse(message.split('<check_scenarios>')[1].split('</check_scenarios>')[0])
        const assertion=lines.find(row=>row.source.includes('assert.'))??lines.find(row=>row.source.trim())
        content=JSON.stringify({issues:[],...(effects?{coverage:JSON.parse(effects).map(({id})=>({id,assertions:[assertion.line],missing:[]}))}:{})})
      }
      else if (message.includes('<plugin_artifacts>')) content=checks
      else if (message.includes('<host_contract>') && replies[0]?.mechanisms) content=JSON.stringify(replies[0])
      else if (message.includes('<current_artifact>') && reviseSteps) {
        if(resume) {
          const {previousFeedback}=JSON.parse(message.split('<failure_context>')[1].split('</failure_context>')[0])
          if(!previousFeedback.some(r=>r.action==='execute' && r.diagnosis?.cause==='plan' &&
            r.diagnosis.rule==='count empty strings'))throw Error('the previous process diagnosis was lost')
        }
        writeFileSync(reviewed,'reviewed')
        content=JSON.stringify({stepEffects:['read','compute'],cause,checkedRule:'Read titles',
          rule:'count empty strings',assumption:'ignored empty strings',counterexample:'one empty title',
          evidence:replies[2].items[0].evidence})
      } else if (message.includes('<current_artifact>')) content=JSON.stringify({stepEffects:['read','compute'],cause:'unclear',checkedRule:'Read titles',reason:'no evidence for a change'})
      else if (message.includes('<contrast_field>')) {
        if(!message.includes('titles C and D') || !message.includes('titles C and empty string') ||
          message.includes('none missing') || message.includes('one missing') || message.includes('<target_scope>'))
          throw Error('the independent input check must be blind')
        const values=[{missing:0},{missing:1}]
        content=JSON.stringify({observations:message.includes('"order":"reverse"')?values.reverse():values})
      }
      else if (message.includes('<fields>') && retryMode?.startsWith('input-issue') && message.includes('titles A and B'))
        content=JSON.stringify({inputIssue:{missing:'missing-input'}})
      else if (message.includes('<fields>')) {
        const values=['unstable','disputed-match'].includes(retryMode)?[{missing:2},{missing:3}]:
          retryMode==='initial-correction' && !message.includes('</verification>')?[{missing:2},{missing:1}]:JSON.parse(checks).expected
        content=JSON.stringify({expected:message.includes('"order":"reverse"')?[...values].reverse():values})
      } else if(message.includes('<reviewed_workflow>')) {
        if(cause!=='plan' || !existsSync(reviewed) || ['<catalog_and_bins>','<synthetic_probes>','titles C and D'].some(s=>message.includes(s)))
          throw Error('unexpected planning scope')
        content=JSON.stringify({steps:['Read titles','Count missing or empty titles']})
      } else if(message.includes('<needs_and_choices>'))content=JSON.stringify(replies[2])
      else if(message.includes('<target_scope>') && retryMode?.startsWith('input-issue') &&
          (!message.includes('"observationFields":["missing"]') || !probeFeedback.includes('<input_issues>') ||
           !probeFeedback.includes('{"missing":"missing-input"}') || message.includes('the two probes omit') ||
           !message.includes('<previous_inputs>') || !message.includes('titles A and B') ||
           !message.includes('titles A and empty string') || message.includes('none missing') || message.includes('one missing')))
        throw Error('expected the public reviewed field list without the private diagnostic')
      else if(message.includes('<target_scope>') && retryMode==='input-issue-gap')
        content=JSON.stringify({missingExecution:{needId:'review',operation:'verified execution entry is missing'}})
      else if(message.includes('<target_scope>'))content=(retryMode==='input-issue' || reviseSteps && !existsSync(reviewed)) ?
        JSON.stringify({normal:{input:'titles C and D',expected:'none missing'},boundary:{before:'D',after:'empty string',expected:'one missing',observation:{needId:'review',field:retryMode?.startsWith('input-issue')?'missing':'missing_probe_only',normal:0,boundary:1}}}) :
        JSON.stringify(replies[3])
      else if(message.includes('<skill_plan>')){
        if(reviseSteps && existsSync(reviewed)) {
          if(cause==='implementation' && !existsSync(reviewed+'.example')){
            writeFileSync(reviewed+'.example','example only')
            replies[4].positive='a different illustration'
          } else {
            if (cause==='implementation' && !message.includes('执行步骤与已检查版本相同'))throw Error('missing proposal feedback')
            replies[4].steps[1].action='Explicitly count missing and empty titles'
          }
        }
        content=JSON.stringify(replies[4])
      }
      else if(message.includes('<rendered_skill>'))content=JSON.stringify(replies[5])
      else if(message.includes('<requirements>'))content=JSON.stringify({fields:JSON.parse(checks).fields})
      else content=JSON.stringify(replies[3])
      return new Response(event({role:'assistant',content},null)+event({},'stop')+'data: [DONE]\\n\\n',
        {headers:{'content-type':'text/event-stream'}})
    }
    const reply=retryMode==='skip-load' || req.messages.some(m=>m.role==='tool')
    const call={index:0,id:'call_skill',type:'function',function:{name:'skill',arguments:JSON.stringify({name:'quality'})}}
    const marker=process.env.REPLIES+'.'+retryMode
    const hinted=opts.body.includes('<execution_feedback>')
    const pass=reviseSteps ? existsSync(reviewed) : !retryMode || ['disputed-match','input-issue','initial-correction'].includes(retryMode) || hinted || retryMode==='stable' && existsSync(marker)
    if (hinted && reply) writeFileSync(marker,'hint received')
    const sample=message.includes('<synthetic_cases>') ?
      JSON.parse(message.split('<synthetic_cases>')[1].split('</synthetic_cases>')[0]) : null
    const results=Array.isArray(sample) && sample.length===1 ?
      [{missing:sample[0].input.includes('empty string')?1:pass?0:9}] :
      [{missing:pass?0:9},{missing:1}]
    const output=message.includes('<delivery_contract>')?
      results.map(result=>({result,deliverable:'Missing count: '+result.missing})):results
    const delta=reply?{content:retryMode==='malformed'?'not JSON':JSON.stringify({results:output})}:{tool_calls:[call]}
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

test('reject unknown paper routes and require an explicit boolean offline switch',async t=>{
  const {w,put,artifact}=await batch(t)
  const {manifest}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  for(const variant of [{route:null},{route:'plugin'},{offline:'false'},{offline:null}]) {
    put([{number:1,name:'input',...variant,artifact}])
    await assert.rejects(manifest(join(w,'manifest.json')),/invalid paper route|invalid offline mode/)
  }
})

test('unsupported mechanism roles yield E01 with the same reason as the receipt, and no review approval',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const {env,artifact,put,read,run}=await batch(t,true)
  const mechanisms=['orchestration','contextMemory','permissions','evaluationFeedback'].map(role=>({
    role,status:'unsupported',reason:'no host behavior',description:'no hook',evidence:[],replaces:[]}))
  put([{number:1,name:'input',route:'mechanisms',offline:true,artifact}])
  writeFileSync(env.REPLIES,JSON.stringify({replies:[{documentType:'paper',summary:'No mechanisms',mechanisms}]}))
  run()
  const view=read('01/generate.output')
  assert.equal(view.generation.planned,0)
  run(['--retry-failed','errors'])
  assert.equal(read('01/generate').attempt,1)
  assert.ok(view.draft.missing.length)
  assert.deepEqual(view.draft.missing,view.draft.receipt.missing)
  assert.equal(read('01/generate').endpoint.code,'E01')
  assert.deepEqual(read('summary').reviewQueue,[])
  assert.deepEqual(read('summary').byRoute,{mechanisms:{papers:1,generated:0,formalGenerated:0,reused:0,formalReused:0}})
})

test('mechanism batches validate the source and use the same checks, graph and install records as auto',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const {w,out,env,artifact,put,read,run}=await batch(t,true)
  const fixture=resolve('docs/examples/metaharness/context')
  const quote='Add a fixed evidence reminder whenever model context is built.'
  const roles=['orchestration','contextMemory','permissions','evaluationFeedback']
  const analyzed={documentType:'report',summary:'Reminder',mechanisms:roles.map(role=>
    role==='contextMemory'?{role,status:'supported',reason:'automatic context assembly',description:'add a section',
      evidence:[{passageId:0,quote}],hook:'systemPrompt.section',state:'assembled context',
      intervention:'append section',observableEffect:'a section with the reminder',replaces:[]}:
      {role,status:'unsupported',reason:'no behavior specified',description:'missing inputs',evidence:[],replaces:[]})}
  const item={number:1,name:'input',route:'mechanisms',offline:true,artifact}
  put([item])
  const tests=readFileSync(fixture+'/tests.mjs','utf8')
  writeFileSync(env.REPLIES,JSON.stringify({replies:[analyzed,null,null,{}]}))
  run()
  const empty=read('01/generate')
  assert.equal(empty.endpoint.code,'E01')
  assert.equal(empty.retryable,true)
  assert.equal(empty.approval,undefined)
  writeFileSync(env.REPLIES,JSON.stringify({replies:[analyzed,null,null,
    {description:'Synthetic reminder',plugin:readFileSync(fixture+'/index.mjs','utf8'),tests,limitations:[]}],
    checks:readFileSync(fixture+'/independent.mjs','utf8')}))
  run(['--retry-failed','errors'])
  const view=read('01/generate.output')
  assert.equal(read('01/attempt-1.generate.output').draft.draftId,empty.draftId)
  assert.equal(view.draft.parentDraftId,empty.draftId)
  assert.equal(view.draft.paper.mode,'mechanisms')
  assert.equal(view.mechanisms.mechanisms.length,4)
  assert.deepEqual(view.routingPlan.items.map(t=>t.id),['context-memory'])
  assert.deepEqual(view.routingPlan.needs[0].evidence,{sourceRef:'paper:1',quote})
  assert.deepEqual(view.routingPlan.pending,[])
  const {checkedView}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  assert.throws(()=>checkedView(view,{...item,route:'auto'}),/identity/)
  assert.throws(()=>checkedView(view,{...item,offline:false}),/identity/)
  const g=read('01/generate')
  assert.ok(g.approval,JSON.stringify(g).slice(-800))
  assert.equal(g.checks[0].target,'context-memory')
  const approved=join(w,'approved.json')
  writeFileSync(approved,JSON.stringify([g.approval]))
  const beforeInstall=read('quota').requests
  run(['--stage','validate','--approved',approved,'--max-requests','0'])
  assert.equal(read('quota').requests,beforeInstall)
  assert.equal(read('summary').usage.maxRequests,0)
  const v=read('01/validate')
  assert.equal(v.endpoint?.code,'E04',JSON.stringify(v).slice(-1000))
  assert.equal(v.coverage.formalPrimary,1)
  assert.deepEqual(read('summary').byRoute,{mechanisms:{papers:1,generated:1,formalGenerated:1,reused:0,formalReused:0}})
  assert.equal(read('summary').documents[0].route,'mechanisms')
  assert.equal(v.graphReadyForReview,true)
  assert.equal(read('01/graph-'+v.graphDigest).nodes[0].capabilityEvidence[0].quote,quote)
  // Recover projection failure without starting another installation or model turn.
  const original=read('01/validate.output')
  const {graph,installation,...built}=original
  const {graphDigest,graphReadyForReview,installationDigest,...saved}=v
  const graphError='projection interrupted'
  const retryExport=['--stage','validate','--approved',approved,'--retry-failed','errors']
  const simulated={...built,graphError}
  const path=join(out,'01','validate.output.json')
  writeFileSync(join(out,'01','validate.json'),JSON.stringify({...saved,graphError}))
  writeFileSync(path,JSON.stringify({...simulated,draft:{...built.draft,digest:'a'.repeat(64)}}))
  run(retryExport,2)
  assert.equal(read('01/validate').graphError,graphError)
  writeFileSync(path,JSON.stringify(simulated))
  const requests=read('quota').requests
  run(retryExport)
  const recovered=read('01/validate')
  assert.equal(recovered.graphDigest,graphDigest)
  assert.equal(recovered.installationDigest,installationDigest)
  assert.equal(recovered.finishedAt,v.finishedAt)
  assert.equal(recovered.graphError,undefined)
  assert.equal(read('01/attempt-1.validate.output').graphError,graphError)
  assert.deepEqual(recovered.components,v.components)
  assert.equal(read('quota').requests,requests)
  const {paperComponents}=await import('../../docs/examples/metaharness/paper-components.mjs')
  assert.deepEqual((await paperComponents([out])).current,{total:1,candidate:0,formal:1})
})

test('a resumed mechanism uses the original script, charges the fresh check and preserves quota pauses without spending proposals',
  {skip:process.env.DSH_MED_TEST_CREATE_DSH!=='1'},async t=>{
  const {w,out,env,artifact,put,read,run}=await batch(t,true)
  const fixture=resolve('docs/examples/metaharness/context')
  const quote='Add a fixed evidence reminder whenever model context is built.'
  const roles=['orchestration','contextMemory','permissions','evaluationFeedback']
  const analysis={documentType:'report',summary:'Reminder',mechanisms:roles.map(role=>role==='contextMemory'?
    {role,status:'supported',reason:'context assembly',description:'add a section',
      evidence:[{passageId:0,quote}],hook:'systemPrompt.section',state:'assembled context',
      intervention:'append section',observableEffect:'a section with the reminder',replaces:[]}:
    {role,status:'unsupported',reason:'no behavior specified',description:'missing inputs',evidence:[],replaces:[]})}
  put([{number:1,name:'input',route:'mechanisms',offline:true,artifact}])
  const testScript=readFileSync(fixture+'/independent.mjs','utf8').replace('assert.equal(section.text,','assert.equal(section.text+"!",')
  writeFileSync(env.REPLIES,JSON.stringify({replies:[analysis,null,null,
    {description:'Reminder',plugin:readFileSync(fixture+'/index.mjs','utf8'),tests:readFileSync(fixture+'/tests.mjs','utf8'),limitations:[]}],
    checks:testScript}))
  run()
  const g=read('01/generate'),id=g.approval.draftId,check=g.checks[0]
  const script=join(w,'independent.mjs')
  writeFileSync(script,testScript)
  const digest=createHash('sha256').update(testScript).digest('hex')
  const launch=(...args)=>{
    const child=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','build','--draft',id,...args],
      {env:{...env,DSH_MED_BATCH_QUOTA_DIR:out,DSH_MED_METAHARNESS_HOME:join(out,'01/model'),
        DSH_FORGE_DSH_ENTRY:join(read('01/model/_settings').runtime,'node_modules/@deepseek-ai/dsh/lib/bin.js')},
        encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024})
    assert.equal(child.status,2,child.stderr.slice(-900))
    const v=JSON.parse(child.stdout)
    assert.equal(v.review.digest,g.approval.digest)
    assert.equal(v.endpoint.code,'E02')
    assert.equal(v.components[0].status,'candidate')
    assert.equal(v.admissions[0].checksSha256,digest)
    return v
  }
  const first=launch('--accept',g.approval.digest,'--defer-unchecked','--freeze-checks','--checks',check.target+'='+script)
  assert.equal(first.checksFrozen,true)
  assert.equal(first.checksCorrections,0)
  assert.equal(first.repairs,undefined)
  assert.equal(first.admissions[0].verification.actualRechecks,0)
  rmSync(script)
  const second=launch('--resume')
  assert.equal(second.admissions[0].verification.actualRechecks,1)
  const release=await reserveBatchCall(out,null)
  await release(0,undefined,true)
  const requests=read('quota').requests
  const next=launch('--resume','--repair','--repair-rounds','1','--freeze-checks')
  assert.equal(next.repairs.length,1,JSON.stringify(next.interruptedRepairs))
  const [repair]=next.repairs
  assert.equal(repair.status,'interrupted',repair.reason)
  assert.equal(repair.interruptionKind,'provider-quota')
  assert.equal(repair.proposalAttempts,0)
  assert.equal(repair.continuedFrom.used,2)
  assert.equal(repair.continuedFrom.registrations,2)
  assert.equal(next.admissions[0].verification.actualRechecks,2)
  assert.equal(next.admissions[0].verification.repairReportSha256,createHash('sha256').update(readFileSync(repair.reportPath)).digest('hex'))
  assert.match(next.next,/额度/)
  const {candidateFacts,pluginRepairObservation}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {paperReport}=await import('../commands/create/paper-install.ts')
  const [component]=next.components
  const node=next.graph.nodes.find(n=>n.entryId===component.entryId)
  const installation=JSON.parse((await paperReport(next.inventoryRoot,node)).toString('utf8'))
  assert.equal(check.sha256,digest)
  const facts=candidateFacts(next,component,node,check)
  facts.qaProof={inventory:next.inventoryRoot,node}
  const row={entryId:component.entryId,targetId:component.id,version:node.version}
  const snapshot=await pluginRepairObservation(row,facts,installation)
  assert.deepEqual(snapshot,{reportSha256:next.admissions[0].verification.repairReportSha256,
    checksSha256:digest,reason:'interrupted',actualRechecks:2,maxRounds:3,proposalAttempts:0,pendingProposals:0})
  assert.doesNotMatch(JSON.stringify(snapshot),/reportPath|inventory|reason.*quota|\.mjs/)
  assert.equal(await pluginRepairObservation({...row,recheck:{}},facts,installation),undefined)
  await assert.rejects(pluginRepairObservation({...row,version:'a'.repeat(64)},facts,installation),/subject/)
  const tampered={...facts.repairProof,report:{...repair,proposalAttempts:1}}
  await assert.rejects(pluginRepairObservation(row,{...facts,repairProof:tampered},installation),/differs from validation/)
  const final=launch('--resume','--repair','--freeze-checks')
  assert.equal(final.repairs[0]?.status,'exhausted',JSON.stringify(final.admissions))
  assert.equal(final.repairs[0].continuedFrom.used,3)
  assert.equal(final.repairs[0].continuedFrom.registrations,1)
  assert.equal(final.admissions[0].verification.actualRechecks,3)
  assert.equal(read('quota').requests,requests)
})

test('a local budget stop retains safe transport feedback for resuming unfinished checks only',async()=>{
  const {interruptedCheck}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {runDshTaskWithRetries}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const {BatchQuotaPause,ProviderQuotaPause}=await import('../commands/metaharness/batch-quota.ts')
  const stop='batch request budget reached'
  const prior=['SERVER','TRANSPORT','RATE_LIMIT','EMPTY_RESPONSE','SERVER']
  const run=async(codes,reason)=>{
    let issued=0
    await assert.rejects(runDshTaskWithRetries(0,async()=>{
      if(issued===codes.length)throw reason
      const code=codes[issued++]
      return {events:[{type:'turn/end',data:{reason:{kind:'error',error:{code,message:'private diagnostic'}}}}],
        finalResponse:'',finishReason:'error'}
    },async()=>{}),err=>{
      assert.equal(err.attempts,codes.length)
      assert.equal(err.retryable,true)
      assert.doesNotMatch(err.message,/private/)
      const provider=reason instanceof ProviderQuotaPause
      assert.equal(err.kind,provider?'provider-quota':'quota')
      assert.equal(err.message,reason.message+(!provider&&codes.length?', prior attempts: '+codes.join(' -> '):''))
      for(const mode of ['task','plugin']){
        const row={mode,error:err.message}
        assert(interruptedCheck(row))
        for(const extra of [{sha256:'f'.repeat(64)},{taskPassed:false},{casesSha256:'f'.repeat(64)},
          {rechecks:1},{error:err.message+' additional data'},{error:'invalid script: '+err.message}])
          assert(!interruptedCheck({...row,...extra}))
      }
      return true
    })
    assert.equal(issued,codes.length)
  }
  await run([],new BatchQuotaPause(stop))
  await run(prior,new BatchQuotaPause(stop))
  await run(['SERVER'],new BatchQuotaPause('batch token budget reached'))
  await run(['SERVER'],new ProviderQuotaPause())
  for(const suffix of ['','QUOTA','arbitrary','SERVER -> ','SERVER, prior attempts: RATE_LIMIT',
    Array(6).fill('SERVER').join(' -> '),'RATE_LIMIT\n'])
    assert(!interruptedCheck({mode:'plugin',error:stop+', prior attempts: '+suffix}))
})

test('interrupted check selection preserves task budgets and skips content failures',async()=>{
  const {interruptedCheck}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const plugin={mode:'plugin',error:'DSH task ended with error (RATE_LIMIT), attempts: 6'}
  assert.equal(interruptedCheck({...plugin,error:'DSH provider quota exhausted (QUOTA)'}),true)
  assert.equal(interruptedCheck({...plugin,error:'DSH provider authentication failed (AUTH)'}),true)
  assert.equal(interruptedCheck({...plugin,error:'missing model credential environment variable: TEST_SERVICE_KEY'}),true)
  assert.equal(interruptedCheck({...plugin,error:'missing model credential environment variable: TEST_SERVICE_KEY other'}),false)
  assert.equal(interruptedCheck({...plugin,error:'DSH provider authentication failed (AUTH) (review incomplete turn)'}),false)
  assert.equal(interruptedCheck({...plugin,error:'DSH provider quota exhausted (QUOTA) (review incomplete turn)'}),false)
  const pause={mode:'task',error:'batch pacing wait exceeds model request deadline',rechecks:0}
  const cases={...pause,casesSha256:'a'.repeat(64),interruption:{started:true,retryable:true},rechecks:9}
  for (const row of [plugin,pause,cases,{...pause,error:'batch quota wait exceeds model request deadline'}]) assert(interruptedCheck(row))
  for (const error of ['DSH quota wait exceeded deadline','DSH task deadline exceeded while waiting for turn completion']) {
    assert.equal(interruptedCheck({...pause,error}),true)
    for (const change of [{casesSha256:'a'.repeat(64)},{taskPassed:false},{rechecks:1},
      {sha256:'b'.repeat(64)},{error:'invalid response: '+error},{error:error+'; try again'}]) {
      assert.equal(interruptedCheck({...pause,error,...change}),false)
    }
  }
  for (const row of [{...plugin,sha256:'a'.repeat(64)},{...plugin,error:'invalid script: '+plugin.error},
    {...cases,interruption:{retryable:false}},{...cases,rechecks:10},{...cases,interruption:undefined},
    {...pause,error:'expected a different answer'},{...pause,error:'DSH task ended with error (TIMEOUT), attempts: 1'}]) {
    assert.equal(interruptedCheck(row),false)
  }
})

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
      tests:readFileSync(fixture+'/tests.mjs','utf8'),limitations:[]}]
  writeFileSync(env.REPLIES,JSON.stringify({replies,checks:'invalid'}))
  run()
  const stopped=read('02/generate')
  assert.equal(stopped.endpoint?.code,'E02',JSON.stringify(stopped).slice(-600))
  assert.equal(stopped.approval,undefined)
  const {paperComponents,exportPaperComponents}=await import('../../docs/examples/metaharness/paper-components.mjs')
  assert.equal((await paperComponents([out])).initial.candidate,1)
  run(['--retry-failed','errors'])
  assert.equal(read('02/generate').attempt,1)
  // A retry must reuse the saved auto draft, even if generation is unavailable.
  writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks:readFileSync(fixture+'/independent.mjs','utf8')}))
  const paused={...stopped.checks[0],error:'batch quota wait exceeds model request deadline'}
  writeFileSync(join(out,'02','generate.json'),JSON.stringify({...stopped,checks:[paused]}))
  writeFileSync(join(out,'02','checks','reminder.json'),JSON.stringify(paused))
  run(['--retry-failed','errors','--retry-only','1'])
  assert.equal(read('02/generate').attempt,1)
  run(['--retry-failed','errors','--retry-only','02'])
  const generated=read('02/generate')
  assert.equal(read('01/generate').endpoint.code,'E01')
  assert.ok(generated.approval,JSON.stringify(generated).slice(-1250))
  assert.equal(generated.endpoint,null)
  assert.equal(generated.draftId,stopped.draftId)
  assert.equal(generated.attempt,2)
  assert.equal(generated.checks[0].target,'reminder')
  assert.equal(read('02/generate.output').draft.paper.targetType,'auto')
  assert.ok(draftAuthors(read('02/generate.output').draft).length>=2)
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
  run([...args,'--retry-failed','yes','--retry-only','2'])
  const v=read('02/validate')
  assert.equal(v.endpoint?.code,'E04',JSON.stringify(v).slice(-1250))
  assert.equal(v.coverage.formalPrimary,1)
  assert.equal(v.componentCounts.formal,1)
  assert.equal(v.graphReadyForReview,true)
  assert.deepEqual(read('summary').graphs,{prepared:1,readyForReview:1,errors:0})
  const stale={...generated,retryable:true,checks:[paused]}
  writeFileSync(join(out,'02','generate.json'),JSON.stringify(stale))
  // The report still rejects the mismatched evidence, without refreshing it.
  run(['--retry-failed','errors'],2)
  assert.deepEqual(read('02/generate'),stale)
  writeFileSync(join(out,'02','generate.json'),JSON.stringify(generated))
  const graph=read('02/graph-'+v.graphDigest)
  assert.equal(graph.draftId,generated.draftId)
  assert.equal(graph.reviewDigest,generated.approval.digest)
  assert.equal(graph.nodes[0].runStatus,'formal')
  const ledger=await paperComponents([out])
  assert.deepEqual(ledger.current,{total:1,candidate:0,formal:1})
  assert.equal(ledger.entries[0].initial.graphDigest,graph.digest)
  assert.equal(ledger.entries[0].installation.reportSha256,graph.nodes[0].reportSha256)
  assert.equal(ledger.entries[0].installation.checksSha256,generated.checks[0].sha256)
  assert.equal(ledger.entries[0].installation.source.split(':')[0],'user-plugin')
  assert.equal(ledger.entries[0].sourceSha256,artifact.sha256)
  const staged=join(w,'resources')
  await exportPaperComponents({batches:[out],out:staged})
  const specs=join(staged,'install/specs')
  assert.equal(readdirSync(specs).length,1)
  const {readPaperSpec}=await import('../../docs/examples/metaharness/paper-reuse.mjs')
  const spec=await readPaperSpec(join(specs,readdirSync(specs)[0]))
  assert.deepEqual(spec.entry.config,ledger.entries[0].installation)
  const qa=parseEntryQaPolicy(JSON.parse(readFileSync(join(staged,'policies/entry-qa-policy.json'))))
  assert.equal(spec.qaIdentity,entryQaIdentity(graph.implementations[0]))
  assert.equal(qa.records[spec.qaIdentity].evidenceSha256,spec.entry.config.receiptSha256)
  assert.equal(qa.records[spec.qaIdentity].startup,'not-applicable')
  assert.equal(qa.records[spec.qaIdentity].eligible,true)
  await assert.rejects(paperComponents([out,out]),/duplicate paper number/)
  const graphFile=join(out,'02','validate.output.json')
  const snapshot=readFileSync(graphFile)
  const tampered=JSON.parse(snapshot)
  tampered.graph.nodes[0].runStatus='candidate'
  writeFileSync(graphFile,JSON.stringify(tampered))
  await assert.rejects(paperComponents([out]),/invalid paper graph: .*runStatus/)
  writeFileSync(graphFile,snapshot)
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
    {normal:{input:'titles A and B',expected:'none missing'},boundary:{before:'B',after:'empty string',expected:'one missing',observation:{needId:'review',field:'missing_probe_only',normal:0,boundary:1}}},
    {description:'Validate titles',steps:[{action:'Read titles',calls:[],result:'titles',failure:'stop'},
      {action:'Count empty titles',calls:[],result:'count',failure:'stop'}],positive:'one complete title',negative:'one empty title'},
    {normal:'no gaps',boundary:'one missing',notes:[],defects:[]}]
  const checks=JSON.stringify({fields:{missing:{type:'number',nullable:false,description:'number of missing titles'}},expected:[{missing:0},{missing:1}]})
  writeFileSync(env.REPLIES,JSON.stringify({replies,checks}))
  run()
  const g=read('01/generate')
  assert.ok(g.approval,JSON.stringify(g).slice(-1000))
  assert.equal(g.checks[0].taskPassed,true)
  assert.equal(g.checks[0].rechecks,0)
  const {sessions,coverage,sourceDraftId,...review}=g.checks[0].caseReview
  assert.deepEqual(coverage.assignments,[1,2].map(id=>({id,fields:['missing'],missing:[],units:[null,null]})))
  assert.equal(coverage.sessions.length,1)
  assert.equal(coverage.sessions[0].stage,'5-03-cases')
  assert(!sessions.some(s=>s.sessionId===coverage.sessions[0].sessionId))
  assert.equal(sourceDraftId,g.draftId)
  const authors=draftAuthors(read('01/generate.output').draft)
  assert.deepEqual(authors.map(s=>s.stage),['3-02','4-01','4-02','4-03'])
  assert.ok(authors.every(a=>!sessions.some(s=>s.sessionId===a.sessionId)))
  assert.equal(new Set(sessions.map(s=>s.sessionId)).size,3)
  assert.deepEqual(sessions.map(s=>s.stage),['5-03-cases','5-03-recompute','5-03-recompute'])
  assert.ok(sessions.every(s=>s.profile && s.model==='deepseek-fixture' && s.attempts===1 &&
    [s.promptSha256,s.responseSha256].every(h=>/^[a-f0-9]{64}$/.test(h))))
  assert.deepEqual(review,{status:'consistent',computations:1,casesSha256:g.checks[0].casesSha256})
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
  await t.test('a completed reply without a Skill load preserves the independent cases and cannot count as a task',async()=>{
    const {skillExecutionInterruption}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
    writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks,retryMode:'skip-load'}))
    const frozen=join(w,'skipped-load.json')
    for (const repairing of [true,false]) {
      const output=join(w,'no-load-'+repairing+'.mjs')
      const cmd=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks','--draft',g.draftId,
        '--target','quality','--cases',frozen,...(repairing?['--paper-cases','--repair']:[]),'--out',output,'--json'],
        {env,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024})
      assert.equal(cmd.status,2,cmd.stderr.slice(-350)+' '+cmd.stdout.slice(-320))
      const r=JSON.parse(cmd.stdout)
      assert.equal(r.draftId,g.draftId)
      assert.equal(r.taskCheck,undefined)
      assert.deepEqual(r.generated,[])
      assert.deepEqual(r.buildArgs,[])
      assert.equal(existsSync(output),false)
      assert.match(r.next,/加载核验/)
      assert.deepEqual(readFileSync(frozen),contents)
      if (repairing) {
        assert.equal(r.caseReview.casesSha256,g.checks[0].casesSha256)
        assert.equal(r.caseReview.sessions.length,3)
        assert.equal(r.repair.status,'interrupted')
        assert.equal(r.repair.actualRechecks,0)
        assert.deepEqual(r.repair.history,[])
      } else assert.equal(r.repair,undefined)
      const failure=r.repair ?? r
      assert.equal(failure.interruptionKind,'skill-load')
      assert.equal(skillExecutionInterruption(r),'skill-load')
      for(const change of [{taskCheck:{passed:false}},{generated:[{}]},{buildArgs:['build']}])
        assert.throws(()=>skillExecutionInterruption({...r,...change}),/invalid interrupted Skill execution/)
      for(const patch of [{retryable:true},{attempts:0},{attempts:'1'}])
        assert.throws(()=>skillExecutionInterruption(repairing?{...r,repair:{...failure,...patch}}:{...r,...patch}),/invalid interrupted Skill execution/)
      assert.equal(failure.retryable,false)
      assert.equal(failure.attempts,1)
    }
  })
  await t.test('a budget pause creating a child proposal keeps the reviewed parent and spent rechecks',async()=>{
    const quota=scratch(t), output=join(w,'paused.mjs')
    await initBatchQuota(quota,1,50000)
    writeFileSync(env.REPLIES,JSON.stringify({replies,checks,retryMode:'pause-revision',cause:'plan'}))
    const cmd=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks','--draft',g.draftId,
      '--target','quality','--cases',cases,'--repair','--repair-rounds','4','--out',output,'--json'],
      {env:{...env,DSH_MED_BATCH_QUOTA_DIR:quota},encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024})
    assert.equal(cmd.status,2,cmd.stderr.slice(-350)+' '+cmd.stdout.slice(-320))
    const r=JSON.parse(cmd.stdout)
    assert.equal(r.draftId,g.draftId)
    assert.equal(r.repair.status,'interrupted')
    assert.equal(r.repair.retryable,true)
    assert.deepEqual(r.repair.history.map(h=>h.action),['initial','execute'])
    assert.deepEqual(r.repair.history.at(-1).rowSessions.map(row=>row.index),[0,1])
    assert.equal(r.repair.history.at(-1).review.cause,'plan')
    assert.deepEqual(r.repair.history.at(-1).proposals,[])
    assert.deepEqual([r.repair.actualRechecks,r.repair.remainingRechecks,r.repair.resumeRepairRounds],[1,3,2])
    assert.match(r.repair.interruptedDraftId,/^a-[a-f0-9]{20}$/)
    assert.notEqual(r.repair.interruptedDraftId,r.draftId)
    assert.ok(!r.generated.length && !existsSync(output))
    assert.deepEqual(readFileSync(cases),contents)
    assert.ok(r.repair.feedbackSummary.some(row=>row.action==='execute' && row.diagnosis?.cause==='plan'))
    writeFileSync(env.REPLIES,JSON.stringify({replies,checks,retryMode:'resume-revision',cause:'plan'}))
    const resumed=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks','--draft',r.draftId,
      '--target','quality','--cases',cases,'--repair','--repair-rounds',String(r.repair.resumeRepairRounds),
      '--out',join(w,'resumed.mjs'),'--json'],{env,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024})
    assert.equal(resumed.status,0,resumed.stderr.slice(-500)+' '+resumed.stdout.slice(-300))
    const resumedResult=JSON.parse(resumed.stdout)
    assert.equal(resumedResult.repair.status,'passed')
    assert.ok(resumedResult.repair.feedbackSummary.some(row=>row.action==='execute' &&
      row.diagnosis?.cause==='plan' && row.draftId===r.draftId))
    assert.deepEqual(readFileSync(cases),contents)
  })
  const gapCases=join(w,'no-probes.json')
  writeFileSync(env.REPLIES,JSON.stringify({replies,checks,retryMode:'input-issue-gap'}))
  const gap=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks',
    '--draft',g.draftId,'--target','quality','--paper-cases','--cases',gapCases,'--repair',
    '--out',join(w,'no-probes.mjs'),'--json'],{env,encoding:'utf8',timeout:120000})
  assert.notEqual(gap.status,0)
  assert.match(gap.stderr+gap.stdout,/缺少必需的外部执行入口.*create review --draft a-[0-9a-f]{20}/)
  const gapId=(gap.stderr+gap.stdout).match(/create review --draft (a-[0-9a-f]{20})/)[1]
  assert.equal(gap.status,2)
  const rejected=JSON.parse(gap.stdout)
  assert.equal(rejected.draftId,g.draftId)
  assert.deepEqual(rejected.generated,[])
  assert.deepEqual(rejected.buildArgs,[])
  assert.equal(rejected.taskCheck,undefined)
  const inspect=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','review','--draft',gapId,'--json'],
    {env,encoding:'utf8',timeout:120000})
  assert.equal(inspect.status,0,inspect.stderr)
  const reviewed=JSON.parse(inspect.stdout)
  const {precheckGap}=reviewed.outcomes.find(o=>o.id==='quality')
  const {verifiedProbeGap}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const originalView=read('01/generate.output')
  const summary=verifiedProbeGap(originalView,'quality',rejected,reviewed)
  assert.equal(summary.gapDraftId,gapId)
  assert.equal(summary.operation,undefined)
  assert.equal(summary.kind,'missingExecution')
  assert.throws(()=>verifiedProbeGap(originalView,'quality',{...rejected,draftId:gapId},reviewed),/lineage/)
  assert.throws(()=>verifiedProbeGap(originalView,'quality',{...rejected,checkFailures:[
    {...rejected.checkFailures[0],precheckGap:{...precheckGap,kind:'missingRule'}}]},reviewed),/evidence mismatch/)
  assert.equal(precheckGap.kind,'missingExecution')
  assert.equal(precheckGap.operation,'verified execution entry is missing')
  assert.equal(precheckGap.sourceRef,'paper:1')
  const {hash:quoteHash}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  assert.equal(precheckGap.quoteSha256,quoteHash(reviewed.draft.paper.materials[0].text.slice(precheckGap.start,precheckGap.end)))
  assert.equal(existsSync(gapCases),false)
  assert.deepEqual(readFileSync(cases),contents)
  const newProbes=join(w,'new-probes.json')
  writeFileSync(env.REPLIES,JSON.stringify({replies,checks,retryMode:'input-issue'}))
  const change=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks',
    '--draft',g.draftId,'--target','quality','--paper-cases','--cases',newProbes,'--repair',
    '--out',join(w,'new-probes.mjs'),'--json'],{env,encoding:'utf8',timeout:120000})
  assert.equal(change.status,0,change.stderr.slice(-400)+' '+change.stdout.slice(-500))
  const changed=JSON.parse(change.stdout)
  assert.notEqual(changed.draftId,g.draftId)
  assert.equal(changed.caseReview.sourceDraftId,changed.draftId)
  assert.equal(changed.caseReview.probeRevision.parentDraftId,g.draftId)
  assert.deepEqual(changed.caseReview.sessions.map(s=>s.stage),[
    '5-03-cases','5-03-recompute','4-01','5-03-recompute','5-03-recompute','4-02','4-03','5-03-recompute','5-03-recompute'])
  const snapshot=id=>JSON.parse(readFileSync(join(env.DSH_MED_USER_INVENTORY,'drafts',id,'draft.json')))
  const child=snapshot(changed.draftId)
  assert.deepEqual(child.receipt.routingPlan,snapshot(g.draftId).receipt.routingPlan)
  const changedAuthors=draftAuthors(child)
  assert.deepEqual(changedAuthors.map(s=>s.stage),['4-01','5-03-recompute','5-03-recompute','4-02','4-03'])
  assert.deepEqual(changedAuthors,changed.caseReview.sessions.slice(2,7))
  assert.match(JSON.parse(readFileSync(newProbes)).input,/titles C and D/)
  assert.deepEqual(readFileSync(cases),contents)
  for (const cause of ['implementation','plan']) await t.test('archive the input revision and DSH repair of '+cause,async()=>{
    const {taskRevisionChain}=await import('../../docs/examples/metaharness/paper-components.mjs')
    const updated=join(w,'chain-'+cause+'-cases.json')
    writeFileSync(env.REPLIES,JSON.stringify({replies,checks,retryMode:'input-issue-chain',cause}))
    const revised=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks',
      '--draft',g.draftId,'--target','quality','--paper-cases','--cases',updated,'--repair',
      '--out',join(w,'chain-'+cause+'-check.mjs'),'--json'],{env,encoding:'utf8',timeout:180000})
    assert.equal(revised.status,0,revised.stderr.slice(-450)+' '+revised.stdout.slice(-510))
    const r=JSON.parse(revised.stdout)
    assert.equal(r.repair.status,'passed')
    const final=snapshot(r.draftId), intermediate=snapshot(r.caseReview.sourceDraftId)
    assert.equal(final.parentDraftId,intermediate.draftId)
    assert.deepEqual(draftAuthors(final).map(s=>s.stage),cause==='plan'?['3-02-steps','4-02','4-03']:['4-02','4-03'])
    const attempt=r.repair.history.at(-2)
    assert.equal(attempt.proposals.length,cause==='plan'?1:2)
    if (cause==='implementation') assert.match(attempt.rejections[0],/执行步骤与已检查版本相同/)
    assert.equal(r.repair.history.filter(step=>step.action==='revise').length,1)
    const planned=structuredClone(intermediate.receipt.routingPlan)
    if (cause==='plan') planned.items[0].skill.steps=['Read titles','Count missing or empty titles']
    assert.deepEqual(final.receipt.routingPlan,planned)
    assert.equal(final.receipt.outcomes[0].skillReview.normal.input,intermediate.receipt.outcomes[0].skillReview.normal.input)
    assert.equal(intermediate.parentDraftId,g.draftId)
    const {entryId,target}=r.generated[0]
    const test={entryId,target,replay:{entryId,target,parentDraftId:g.draftId,draftId:final.draftId,original:false,
      history:r.repair.history,rechecks:r.repair.actualRechecks,proposal:r.caseReview,checks:[r.taskCheck]}}
    const readParent=id=>{assert.equal(id,intermediate.draftId);return intermediate}
    const chain=await taskRevisionChain(final,test,readParent)
    assert.equal(chain.origin,g.draftId)
    const direct=structuredClone(test)
    direct.replay.parentDraftId=intermediate.draftId
    delete direct.replay.proposal
    const unexpected=()=>assert.fail('direct revision does not need additional snapshots')
    assert.equal((await taskRevisionChain(final,direct,unexpected)).origin,intermediate.draftId)
    direct.replay.history.at(-2).sessions=[]
    await assert.rejects(taskRevisionChain(final,direct,unexpected),/missing DSH revision/)
    const wrongStep=structuredClone(test)
    wrongStep.replay.history.at(-2).sessions.at(-1).stage='4-02'
    await assert.rejects(taskRevisionChain(final,wrongStep,readParent),/incomplete DSH authoring stages/)
    const wrongScope=structuredClone(test)
    wrongScope.replay.proposal.sessions[2].stage='3-02-steps'
    await assert.rejects(taskRevisionChain(final,wrongScope,readParent),/unexpected DSH authoring stage/)
    const reused=structuredClone(test)
    reused.replay.proposal.sessions[0].sessionId=reused.replay.history.at(-2).sessions[0].sessionId
    await assert.rejects(taskRevisionChain(final,reused,readParent),/duplicate DSH/)
    assert.match(chain.firstReview.normal.input,/titles C and D/)
    assert.match(JSON.parse(readFileSync(updated)).input,/titles C and D/)
    assert.deepEqual(readFileSync(cases),contents)
    await assert.rejects(taskRevisionChain(final,test,()=>snapshot(g.draftId)),/unrelated task revision/)
    const damaged=structuredClone(test)
    damaged.replay.history.at(-2).proposals=[]
    await assert.rejects(taskRevisionChain(final,damaged,readParent),/missing DSH revision/)
    const stale=structuredClone(test)
    stale.replay.proposal.sourceDraftId=final.draftId
    await assert.rejects(taskRevisionChain(final,stale,readParent),/unbound probe revision/)
  })
  writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks}))
  const old=join(w,'disputed.json'),fresh=join(w,'proposed.json')
  const original=JSON.stringify({...JSON.parse(contents),expected:[{missing:712749},{missing:1}]})
  writeFileSync(old,original)
  const revise=(out,requested=fresh)=>spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks',
    '--draft',g.draftId,'--target','quality','--previous',old,'--feedback','private-correction-hint',
    '--paper-cases','--cases',requested,'--repair','--out',out,'--json'],{env,encoding:'utf8',timeout:120000})
  for (const result of [revise(old),revise(join(w,'invalid.mjs'),old)]) {
    assert.notEqual(result.status,0)
    assert.match(result.stdout+result.stderr,/must be distinct/)
    assert.equal(existsSync(fresh),false)
  }
  writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks,retryMode:'coverage-gap'}))
  const undercovered=revise(join(w,'incomplete.mjs'))
  assert.notEqual(undercovered.status,0)
  assert.match(undercovered.stderr+undercovered.stdout,/未覆盖要求编号 2/)
  assert.equal(existsSync(fresh),false)
  assert.equal(readFileSync(old,'utf8'),original)
  writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks}))
  const result=revise(join(w,'new-check.mjs'))
  assert.equal(result.status,0,result.stderr.slice(-300)+' '+result.stdout.slice(-300))
  const {caseReview:proposal,repair,taskCheck}=JSON.parse(result.stdout)
  assert.equal(proposal.status,'corrected')
  assert.equal(proposal.previousSha256,createHash('sha256').update(original).digest('hex'))
  assert.equal(proposal.casesSha256,taskCheck.casesSha256)
  assert.deepEqual(proposal.disputed,['missing'])
  assert.equal(taskCheck.passed,true)
  assert.equal(repair.history[0].caseAudit.status,'consistent')
  const audit=repair.history[0].caseAudit
  assert.equal(new Set([...proposal.sessions,...audit.sessions,taskCheck].map(r=>r.sessionId)).size,5)
  assert([...proposal.sessions,...audit.sessions].every(s=>s.stage==='5-03-recompute'))
  assert.equal(readFileSync(old,'utf8'),original)
  assert.deepEqual(readFileSync(fresh),contents)
  assert.notEqual(revise(join(w,'overwrite.mjs')).status,0)
  assert.deepEqual(readFileSync(fresh),contents)
  await t.test('DSH independently audits a first pair corrected before freezing',async()=>{
    const {taskCaseReview}=await import('../../docs/examples/metaharness/paper-components.mjs')
    const fixed=join(w,'first-pair.json')
    writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks,retryMode:'initial-correction'}))
    const result=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks','--draft',g.draftId,
      '--target','quality','--paper-cases','--cases',fixed,'--repair','--out',join(w,'first-pair.mjs'),'--json'],
      {env,encoding:'utf8',timeout:120000})
    assert.equal(result.status,0,result.stderr.slice(-300)+' '+result.stdout.slice(-350))
    const {taskCheck,caseReview,repair}=JSON.parse(result.stdout)
    assert.equal(caseReview.status,'corrected')
    assert.equal(taskCheck.passed,true)
    const audit=repair.history[0].caseAudit
    assert.equal(audit.status,'consistent')
    const check=(proposal,correction)=>taskCaseReview({caseIssue:'oracle-unclear'},undefined,'reviewed',
      {original:false,checks:[taskCheck],proposal},taskCheck.casesSha256,correction)
    const proof={sourceDraftId:g.draftId,next:readFileSync(fixed),audit}
    assert.equal(check(caseReview,proof),'reviewed')
    assert.throws(()=>check(caseReview))
    assert.throws(()=>check(caseReview,{...proof,audit:{...audit,status:'unresolved'}}))
    const changed=structuredClone(caseReview)
    changed.sessions.at(-1).jsonSha256=changed.sessions.at(-2).jsonSha256
    assert.throws(()=>check(changed,proof))
    assert.throws(()=>check({...caseReview,disputed:[]},proof))
    assert.deepEqual(readFileSync(cases),contents)
  })
  for (const retryMode of ['stable','unstable','malformed','disputed-match']) {
    writeFileSync(env.REPLIES,JSON.stringify({replies:[],checks,retryMode}))
    const cmd=spawnSync(process.execPath,[resolve('dist/bin/sagemed-cli.js'),'create','checks','--draft',g.draftId,
      '--target','quality','--cases',cases,'--repair','--repair-rounds','3','--out',join(w,retryMode+'.mjs'),'--json'],
      {env,encoding:'utf8',timeout:90000,maxBuffer:4*1024*1024})
    assert.equal(cmd.status,retryMode==='stable'?0:2,cmd.stderr.slice(-500)+' '+cmd.stdout.slice(-200))
    const run=JSON.parse(cmd.stdout)
    if (retryMode==='disputed-match') {
      assert.equal(run.repair.actualRechecks,0)
      assert.equal(run.taskCheck.matchesFrozen,true)
      assert.equal(run.taskCheck.passed,false)
      assert.deepEqual(run.taskCheck.differences,[])
      assert.equal(run.generated.length,0)
      assert.equal(run.repair.history[0].caseAudit.status,'disputed')
      assert.match(run.next,/独立复算.*missing/)
      assert.deepEqual(readFileSync(cases),contents)
      continue
    }
    if (retryMode==='malformed') {
      assert.equal(run.taskCheck.invalidResponse,true)
      assert.deepEqual(run.repair.history.map(h=>h.action),['initial','execute','execute'])
      assert.equal(run.repair.actualRechecks,2)
      assert.deepEqual(run.taskCheck.responseIssues,['invalid-json'])
      assert.equal(run.generated.length,0)
      assert.deepEqual(readFileSync(cases),contents)
      assert.match(run.next,/results/)
      continue
    }
    assert.equal(run.repair.actualRechecks,2)
    assert.deepEqual(run.repair.history.map(h=>h.action),['initial','execute','confirm'])
    assert.equal(run.repair.history[2].feedback,undefined)
    assert.equal(run.taskCheck.passed,retryMode==='stable')
    assert.equal(run.generated.length,retryMode==='stable'?1:0)
    assert.deepEqual(readFileSync(cases),contents)
    if (retryMode==='unstable') {
      assert.equal(run.repair.status,'no-progress')
      const {sessions,sourceDraftId,proposalSha256,coverage:reviewedResults,...audit}=run.repair.history.at(-1).caseAudit
      assert.deepEqual(reviewedResults.assignments,coverage.assignments)
      assert.equal(reviewedResults.criteriaSha256,coverage.criteriaSha256)
      assert.equal(reviewedResults.fieldsSha256,coverage.fieldsSha256)
      assert.equal(reviewedResults.inputsSha256,coverage.inputsSha256)
      assert.notEqual(reviewedResults.sessions[0].sessionId,coverage.sessions[0].sessionId)
      assert.match(proposalSha256,/^[a-f0-9]{64}$/)
      assert.notEqual(proposalSha256,g.checks[0].casesSha256)
      assert.equal(sourceDraftId,g.draftId)
      assert.equal(new Set(sessions.map(s=>s.sessionId)).size,2)
      assert.deepEqual(audit,
        {status:'disputed',disputed:['missing'],computations:2,casesSha256:g.checks[0].casesSha256})
      assert.match(run.next,/missing/)
    }
  }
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
  run(['--retry-failed','errors'],2)
  assert.equal(read('01/generate').attempt,2)
  assert.equal(read('02/generate').attempt,1)
  assert.equal(read('01/attempt-1.generate').attempt,1)
  put([{number:1,artifact}])
  assert.match(run([],1).stderr,/batch source/)
})

test('text manifests bind frozen article bytes to planning and isolate changed or mislabeled inputs',async t=>{
  const {w,env,put,run,read}=await batch(t)
  const text='Add a fixed evidence reminder whenever model context is built.'
  const artifact={format:'text',path:'method.txt',sha256:createHash('sha256').update(text).digest('hex')}
  writeFileSync(join(w,artifact.path),text)
  put([{number:1,artifact},{number:2,artifact:{...artifact,sha256:'a'.repeat(64)}},
    {number:3,artifact:{...artifact,path:'method.pdf'}}])
  const no={reuseRefs:[],newRefs:[],reason:'no verified implementation'}
  writeFileSync(env.REPLIES,JSON.stringify({replies:[
    {needs:[{id:'context',input:'model context',operation:'append evidence reminder',output:'context with reminder',
      success:'evidence reminder',constraints:[],passageIds:[0]}]},
    {typeAssessments:[{functionId:'context',skill:no,cli:no,mcp:no,'dsh-plugin':no}]}]}))
  run(['--jobs','1'],2)
  assert.equal(read('01/source').sha256,artifact.sha256)
  assert.equal(read('01/generate.output').draft.paper.materials[0].sha256,artifact.sha256)
  assert.equal(read('01/generate').coverage.total,1)
  assert.match(read('02/generate').error,/source text changed/)
  assert.match(read('03/generate').error,/invalid text artifact/)
})

test('explicitly empty extraction cannot restart planning on the same frozen evidence',async()=>{
  const {emptyDraftRecovery}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const {noMethodEvidence}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const draft={draftId:'a-'+'a'.repeat(20),status:'research-needed',error:noMethodEvidence}
  const view={draft,totalCount:0,completed:false,nextActions:[{action:'retry-planning'}]}
  assert.equal(emptyDraftRecovery(view),undefined)
  assert.deepEqual(emptyDraftRecovery({...view,draft:{...draft,error:'request interrupted'}}),{plan:true,targets:[]})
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

test('a request cap applies to a whole batch and zero pauses generation before dispatch',async t=>{
  const {env,put,artifact,run,read}=await batch(t)
  put([{number:1,artifact}])
  const no={reuseRefs:[],newRefs:[],reason:'no verified implementation'}
  writeFileSync(env.REPLIES,JSON.stringify({replies:[
    {needs:[{id:'context',input:'model context',operation:'append evidence reminder',output:'context with reminder',
      success:'evidence reminder',constraints:[],passageIds:[0]}]},
    {typeAssessments:[{functionId:'context',skill:no,cli:no,mcp:no,'dsh-plugin':no}]}]}))
  for(const value of ['-1','1.5','1e3','9007199254740992']) {
    assert.match(run(['--max-requests',value],1).stderr,/max-requests|ambiguous/i)
  }
  run(['--max-requests','0'],2)
  run([],2)
  const denied=read('summary')
  assert.equal(denied.budgetLimit,'request')
  assert.deepEqual([denied.usage.requests,denied.usage.maxRequests,denied.notStarted],[0,0,1])
  run(['--max-requests','1'],2)
  const held=read('summary')
  assert.deepEqual([held.usage.requests,held.usage.maxRequests],[1,1])
  assert.equal(held.documents[0].retryable,true)
  assert.match(held.documents[0].reason,/batch request budget reached/)
  run(['--max-requests','12','--retry-failed','yes'])
  const done=read('summary')
  assert.equal(done.endpoints.E01,1)
  assert.equal(done.budgetReached,false)
  assert(done.usage.requests>1 && done.usage.requests<=12)
})

test('a request cap counts concurrent reservations and stays independent of the shared provider',async t=>{
  const root=scratch(t),other=scratch(t)
  const pace={directory:scratch(t),concurrency:4,rpm:60000}
  for(const bad of [-1,1.5,Infinity,Number.MAX_SAFE_INTEGER+1])
    await assert.rejects(initBatchQuota(root,4,0,bad),/request limit/)
  await initBatchQuota(root,4,0,2)
  const reserve=async()=>{
    try {
      const done=await reserveBatchCall(root,null,pace)
      await done(0,{prompt_tokens:7,completion_tokens:3})
      return 1
    } catch(e){assert.match(e.message,/batch request budget reached/); return 0}
  }
  assert.equal((await Promise.all(Array.from({length:12},reserve))).filter(Boolean).length,2)
  await initBatchQuota(root,1,500)
  await assert.rejects(reserveBatchCall(root,null,pace),/batch request budget reached/)
  await initBatchQuota(root,1,500,3)
  assert.equal(await reserve(),1)
  const q=await readBatchQuota(root)
  assert.deepEqual([q.maxRequests,q.requests,q.tickets.length,q.inputTokens+q.outputTokens],[3,3,0,30])
  await initBatchQuota(other,1,0)
  await (await reserveBatchCall(other,null,pace))(0)
  const provider=join(pace.directory,'provider-quota')
  assert.equal((await readBatchQuota(provider)).requests,4)
  assert.equal((await readBatchQuota(provider)).maxRequests,undefined)
  await configureSharedProviderPace(pace)
  await assert.rejects(initBatchQuota(provider,4,0,3),/shared provider pace/)
  writeFileSync(join(root,'quota.json'),JSON.stringify({...q,maxRequests:-1}))
  await assert.rejects(readBatchQuota(root),/invalid batch quota/)
})

test('an explicit DSH quota failure pauses new dispatch, drains the queue and preserves totals on restart',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,2,100)
  const first=await reserveBatchCall(root,null)
  const second=await reserveBatchCall(root,null)
  const queued=assert.rejects(reserveBatchCall(root,null),/provider quota exhausted/)
  for(let i=0; i<200 && !(await readBatchQuota(root)).waiting?.length; i++)
    await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal((await readBatchQuota(root)).waiting?.length,1)
  await first(0,{prompt_tokens:7,completion_tokens:0},true)
  await assert.rejects(initBatchQuota(root,2,100),/in progress/)
  await second(0,{prompt_tokens:20,completion_tokens:2})
  await queued
  await assert.rejects(reserveBatchCall(root,null),/provider quota exhausted/)
  const paused=await readBatchQuota(root)
  assert.equal(paused.providerPaused,true)
  assert.equal(paused.requests,2)
  assert.equal(paused.limited,0)
  assert.equal(paused.inputTokens,27)
  assert.equal(paused.outputTokens,2)
  assert.equal(paused.tickets.length+paused.waiting.length,0)
  await initBatchQuota(root,2,100)
  await (await reserveBatchCall(root,null))(0)
  const active=await readBatchQuota(root)
  assert.equal(active.providerPaused,undefined)
  assert.equal(active.requests,3)
  assert.equal(active.inputTokens,27)
  assert.equal(active.outputTokens,2)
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

test('batch lock contention stops expired dispatch and settles a completed request exactly once',async t=>{
  const {withManagedProcessLock}=await import('../core/shared/fs-lock.ts')
  const {BatchQuotaPause}=await import('../commands/metaharness/batch-quota.ts')
  const root=scratch(t)
  await initBatchQuota(root,2,0)
  const complete=await reserveBatchCall(root,null)
  let acquired,unlock
  const ready=new Promise(resolve=>{acquired=resolve})
  const blocked=new Promise(resolve=>{unlock=resolve})
  const holding=withManagedProcessLock(join(root,'quota.lock'),async()=>{acquired();await blocked})
  await ready
  try {
    await assert.rejects(reserveBatchCall(root,Date.now()+100),error=>
      error instanceof BatchQuotaPause && /quota wait exceeds/.test(error.message))
    const settled=complete(0,{prompt_tokens:7,completion_tokens:3})
    // Longer than one managed lock wait. The completed model call still
    // owns its slot while the accounting write retries acquisition.
    await new Promise(resolve=>setTimeout(resolve,10250))
    const pending=await readBatchQuota(root)
    assert.deepEqual([pending.requests,pending.tickets.length,pending.inputTokens],[1,1,0])
    unlock()
    await settled
  } finally {unlock();await holding}
  const q=await readBatchQuota(root)
  assert.deepEqual([q.requests,q.tickets.length,q.inputTokens,q.outputTokens],[1,0,7,3])
  await (await reserveBatchCall(root,null))(0)
})

test('a rate limit after a read-only load counts reported usage without recording a success',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,4,20)
  const release=await reserveBatchCall(root,null)
  const until=Date.now()+22000
  await release(until,{prompt_tokens:19,completion_tokens:1})
  const q=await readBatchQuota(root)
  assert.deepEqual([q.requests,q.successes,q.limited,q.limit,q.until],[1,0,1,2,until])
  assert.deepEqual([q.inputTokens,q.outputTokens],[19,1])
  await assert.rejects(reserveBatchCall(root,null),/token budget reached/)
})

test('a slow DSH response keeps its slot and usage until settlement even after the deadline',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,1,100)
  const close=await reserveBatchCall(root,Date.now()+5000)
  const clock=Date.now
  t.mock.method(Date,'now',()=>clock()+600000)
  await assert.rejects(initBatchQuota(root,1,100),/still has model requests/)
  await assert.rejects(reserveBatchCall(root,Date.now()+50),/deadline/)
  await close(0,{prompt_tokens:11,completion_tokens:17})
  await assert.rejects(close(0,{prompt_tokens:11,completion_tokens:17}),/lost model quota reservation/)
  const q=await readBatchQuota(root)
  assert.deepEqual([q.requests,q.tickets.length,q.inputTokens,q.outputTokens],[1,0,11,17])
})

test('an exited worker cannot strand its active slot or make a late worker lose its slot',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,1,100)
  const code=`import {reserveBatchCall} from './cli/commands/metaharness/batch-quota.ts'
    await reserveBatchCall(process.argv[1],null)`
  const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',code,root],{encoding:'utf8',timeout:15000})
  assert.equal(child.status,0,child.stderr)
  const release=await reserveBatchCall(root,Date.now()+5000)
  assert.equal((await readBatchQuota(root)).tickets.length,1)
  await release(0)
  const q=await readBatchQuota(root)
  assert.deepEqual([q.requests,q.tickets.length,q.inputTokens,q.outputTokens],[2,0,0,0])
})

test('active quota slots reject invalid process IDs and detect PID reuse',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,1,0)
  await reserveBatchCall(root,null)
  const original=await readBatchQuota(root)
  const slot=original.tickets[0]
  const f=join(root,'quota.json')
  for (const invalid of [{id:slot.id,pid:2**31},{...slot,owner:{...slot.owner,pid:process.pid+1}}]) {
    writeFileSync(f,JSON.stringify({...original,tickets:[invalid]}))
    await assert.rejects(readBatchQuota(root),/invalid batch quota/)
  }
  if (!slot.owner) return
  slot.owner.started+='0'
  writeFileSync(f,JSON.stringify(original))
  await initBatchQuota(root,1,0)
  assert.equal((await readBatchQuota(root)).tickets.length,0)
})

test('a newly submitted model call cannot overtake a queued paper at concurrency one',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,1,0)
  const busy=await reserveBatchCall(root,null)
  const order=[]
  async function use(name) {
    const release=await reserveBatchCall(root,Date.now()+10000)
    order.push(name)
    await release(0)
  }
  const first=use('waiting')
  for (let i=0;i<200 && !(await readBatchQuota(root)).waiting?.length;i++) {
    await new Promise(resolve=>setTimeout(resolve,10))
  }
  assert.equal((await readBatchQuota(root)).waiting?.length,1)
  await busy(0)
  await Promise.all([first,use('new')])
  assert.deepEqual(order,['waiting','new'])
  const q=await readBatchQuota(root)
  assert.equal(q.waiting.length+q.tickets.length,0)
  assert.equal(q.requests,3)
})

test('expired, over-budget and abandoned waiters release their place in the model queue',async t=>{
  const root=scratch(t)
  await initBatchQuota(root,1,1)
  const busy=await reserveBatchCall(root,null)
  const waiting=assert.rejects(reserveBatchCall(root,Date.now()+10000),/budget/)
  for (let i=0;i<200 && !(await readBatchQuota(root)).waiting?.length;i++) {
    await new Promise(resolve=>setTimeout(resolve,10))
  }
  await busy(0,{prompt_tokens:1,completion_tokens:1})
  await waiting
  const q=await readBatchQuota(root)
  assert.equal(q.waiting.length,0)
  q.waiting=[{id:'a'.repeat(36),pid:process.pid,expires:Date.now()-1000}]
  writeFileSync(join(root,'quota.json'),JSON.stringify(q))
  await initBatchQuota(root,1,0)
  await assert.rejects(reserveBatchCall(root,Date.now()-1),/deadline/)
  await (await reserveBatchCall(root,null))(0)
  assert.equal((await readBatchQuota(root)).requests,2)
})

test('the batch stores the last missing evidence diagnosis instead of referring to discarded repair history',async()=>{
  const {checkFailure}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const repair={history:[{review:{cause:'unclear',reason:'not final'}},
    {review:{cause:'unclear',reason:'unit undefined sk-test-fixture'}}]}
  assert.equal(checkFailure({repair,next:'see repair.history'}),'unit undefined [redacted]')
  assert.equal(checkFailure({repair:{reason:'risk-level task-check sk-sample'}}),'risk-level task-check [redacted]')
  assert.equal(checkFailure({repair,checkFailures:[{reason:'invalid check'}]}),'invalid check')
  assert.equal(checkFailure({repair:{reason:'quota wait'}}),'quota wait')
})

test('a final structured CLI error takes precedence over retry progress lines',async()=>{
  const {cliFailure}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const draftId='a-'+'a'.repeat(20)
  const progress='DSH_MED_RATE_LIMIT {"retry":1,"waitMs":9000}\n'
  const stderr=progress.repeat(2)+JSON.stringify({draftId,error:{message:'invalid manifest sk-sample-fixture'}})+'\n'
  const error=cliFailure({stdout:'',stderr,exitCode:1})
  assert.equal(error.message,'invalid manifest [redacted]')
  assert.equal(error.draftId,draftId)
  assert.equal(cliFailure({stdout:'',stderr:progress+'bad input',exitCode:1}).message,'bad input')
  const logs=JSON.stringify({level:'info',scope:'entry_add',event:'draft',data:{draftId}})
  const mixed=progress+logs+'\n'+progress+JSON.stringify({completed:false,error:{message:'case results disagree'}})
  const actual=cliFailure({stdout:' ',stderr:mixed,exitCode:1})
  assert.equal(actual.message,'case results disagree')
  assert.equal(actual.draftId,undefined)
})

test('public paper fields are fixed before either example is visible, including on retries',async()=>{
  const {derivePaperCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const inputs=['sample_alpha','sample_beta'],fields={total:{type:'number',nullable:false,description:'Number of counted items.'}}
  const expected=[{total:1234567},{total:7654321}]
  const calls=[]
  const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
  const {skillTaskPrompt}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const numeric=paperPrompts['5-03-precision']
  assert.match(numeric,/未舍入.*JSON/)
  assert.ok(skillTaskPrompt(['count'],JSON.stringify(inputs)).includes(numeric))
  const result=await derivePaperCases('source definition',inputs,true,stage=>async(prompt,parse)=>{
    assert.equal(stage,calls.length?'5-03-recompute':'5-03-cases')
    assert.equal(prompt.includes(numeric),calls.length>0)
    calls.push(prompt)
    assert.doesNotMatch(prompt,/1234567|7654321/)
    if (calls.length===1) {
      assert.doesNotMatch(prompt,/sample_alpha|sample_beta|<inputs>/)
      assert.throws(()=>parse({fields,expected}))
      for (const value of [{type:'object'},{type:'array'},{type:'enum',values:['one','one']},{type:'enum',values:['one']},{nullable:0},{values:[]}]) {
        assert.throws(()=>parse({fields:{total:{...fields.total,...value}}}))
      }
      return parse({fields})
    }
    assert.match(prompt,/sample_alpha/)
    assert.match(prompt,/sample_beta/)
    assert.match(prompt,/Number of counted items/)
    for (const value of ['1234567',null,true]) assert.throws(()=>parse({expected:[{total:value},expected[1]]}),/expected\[0\].total/)
    assert.throws(()=>parse({fields:{total:'rewrite'},expected}))
    return parse({expected:prompt.includes('"order":"reverse"')?[...expected].reverse():expected})
  })
  assert.equal(calls.length,3)
  assert.equal(result.status,'consistent')
  assert.deepEqual(result.cases.expected,expected)
  await assert.rejects(derivePaperCases('source definition',inputs,true,()=>async(_,parse)=>parse({unavailable:'no rule'})),/no rule/)
})

test('only declared enum values and nullable fields may be frozen',async()=>{
  const {derivePaperCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const fields={state:{type:'enum',description:'validation status',values:['ok','skip'],nullable:true},
    valid:{type:'boolean',description:'validation passed',nullable:false}}
  const expected=[{state:'ok',valid:true},{state:null,valid:false}]
  const r=await derivePaperCases('validation rules',['A','B'],true,()=>async(prompt,parse)=>{
    if(!prompt.includes('<fields>'))return parse({fields})
    assert.throws(()=>parse({expected:[{state:null,valid:true},expected[1]]}),/两个输入都缺少/)
    assert.throws(()=>parse({expected:[expected[0],{state:'made-up',valid:false}]}),/expected\[1\].state/)
    assert.throws(()=>parse({expected:[expected[0],{state:null,valid:1}]}),/expected\[1\].valid/)
    return parse({expected:prompt.includes('"order":"reverse"')?[...expected].reverse():expected})
  })
  assert.equal(r.status,'consistent')
  assert.deepEqual(r.cases.expected,expected)
})

test('case diagnostics distinguish insufficient inputs from missing rules without revising the contract',async()=>{
  const {derivePaperCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const fields={a:{type:'number',nullable:true,description:'value'},b:{type:'boolean',nullable:false,description:'changed'}}
  const ask=reply=>async(prompt,parse)=>{
    if (!prompt.includes('<fields>')) return parse({fields})
    for(const expected of [
      [{a:2,b:true},{a:2,b:true}],
      [{a:null,b:true},{a:null,b:false}],
      [{a:1,b:true},{a:2,b:null}],
    ]) assert.throws(()=>parse({expected}), error=>error.message.includes('{"inputIssue":') &&
      error.message.includes('{"unavailable":') && !error.message.includes('secret'))
    return parse(reply,true)
  }
  const derive=reply=>derivePaperCases('rules',['secret','B'],true,()=>ask(reply))
  for(const code of ['missing-input','no-contrast','empty-field']){
    await assert.rejects(derive({inputIssue:{b:code,a:code}}),error=>{
      assert.match(error.message,/测试输入无法区分核心结果/)
      assert.deepEqual(error.inputIssues,[{a:code,b:code}])
      assert.deepEqual(Object.keys(error.inputIssues[0]),['a','b'])
      return true
    })
  }
  for(const inputIssue of [{},{a:'instructions'},'missing operand',{a:7},{unknown:'missing-input'},{a:'missing-input',b:false}]){
    await assert.rejects(derive({inputIssue}),e=>!e.contract && !e.inputIssues)
  }
  await assert.rejects(derive({unavailable:'no definition'}),/无法从原文核实任务预期/)
})

test('paper cases omit expected values from execution input and reject non-discriminating checks',()=>{
  const inputs=['complete','missing']
  const fields={flag:'observed result'}
  const cases=paperCaseAssertions({fields,expected:[{flag:7},{flag:411}]},inputs)
  assert.equal(isPaperCasePair(cases,inputs),true)
  const multi=paperCaseAssertions({fields:{flag:'visible count',secret:'unrelated field'},
    expected:[{flag:7,secret:'hidden-A'},{flag:411,secret:'hidden-B'}]},inputs)
  const paths=['results[0].flag','results[1].flag','results[0].unknown','results.length']
  assert.deepEqual(failedCaseFields(multi,inputs,paths),{flag:'visible count'})
  assert.deepEqual(failedCaseFields(multi,[...inputs].reverse(),paths),{})
  assert.deepEqual(failedCaseFields({...multi,input:'manual case'},inputs,paths),{})
  assert.equal(isPaperCasePair(cases,[...inputs].reverse()),false)
  assert.equal(isPaperCasePair({...cases,input:'handwritten'},inputs),false)
  assert.equal(isPaperCasePair({...cases,expected:[{flag:7},{flag:7}]},inputs),false)
  assert.deepEqual(JSON.parse(cases.input),inputs.map(input=>({input,fields})))
  assert.equal(cases.expected[1].flag,411)
  for(const expected of [[{flag:7},{flag:7}],[{flag:7},{}],[{flag:7},{flag:[]}],[{flag:7}]]){
    assert.throws(()=>paperCaseAssertions({fields,expected},inputs))
  }
  assert.throws(()=>paperCaseAssertions({fields,expected:[{flag:true},{flag:[]}]},inputs),/expected\[1\]\.flag/)
  assert.throws(()=>paperCaseAssertions({fields,expected:[{flag:1},{flag:1}]},inputs),/unavailable/)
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

test('successive Skill revisions keep both frozen case files and do not give a sibling a second repair budget',async t=>{
  const {prepareChecks}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {hash,checkedView}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const dir=scratch(t),item={artifact:{sha256:'a'.repeat(64)}},calls=[],snapshots=[],ids=['alpha','beta']
  const outcomes=ids.map(id=>({id,entryId:'skill:user/added/'+id,outcome:'generated'}))
  const receipt={schemaVersion:1,outcomes,routingPlan:{schemaVersion:1,items:ids.map(id=>({id,type:'skill'}))}}
  const paper={targetType:'auto',deriveFromMaterials:true,materials:[item.artifact]}
  let n=0
  const view=()=>({draft:{draftId:'a-'+String(n).repeat(20),paper,receipt},review:{digest:String(n).repeat(64)},outcomes})
  const cli=async (verb,...args)=>{
    if (verb==='review') return view()
    const target=args[args.indexOf('--target')+1],cases=args[args.indexOf('--cases')+1]
    const repair=args.includes('--repair')
    calls.push([target,repair,args.includes('--paper-cases')])
    if (args.includes('--paper-cases')) writeFileSync(cases,JSON.stringify({target}))
    if (repair) n++
    const taskCheck={casesSha256:hash(readFileSync(cases)),passed:false,differences:[],mismatchKinds:[]}
    const caseReview={status:'consistent',casesSha256:taskCheck.casesSha256,computations:1}
    return {draftId:view().draft.draftId,review:view().review,taskCheck,caseReview,generated:[],repair:{actualRechecks:repair?1:0}}
  }
  const result=await prepareChecks(item,dir,cli,checkedView(view(),item),async v=>snapshots.push(v.review.digest))
  assert.deepEqual(calls,[['alpha',true,true],['beta',true,true],['alpha',false,false]])
  assert.deepEqual(snapshots,['1'.repeat(64),'2'.repeat(64)])
  assert.equal(result.view.review.digest,snapshots[1])
  assert.deepEqual(result.checks.map(c=>[c.target,c.rechecks,c.taskPassed,c.casesSha256]),
    ids.map(target=>[target,1,false,hash(JSON.stringify({target}))]))
})

test('an unchanged successful check follows the approved draft while changed providers and failures are checked again',async t=>{
  const {prepareChecks,verifyReusedCheckOrigins,verifyPaperRequirements}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {digest,hash,checkedView}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {entryAddAcceptanceDigest}=await import('../commands/create/entry-add-draft.ts')
  const {userEntryId}=await import('../core/catalog/user-inventory.ts')
  const dir=scratch(t),root=join(dir,'checks'),item={artifact:{sha256:'a'.repeat(64)}}
  mkdirSync(root)
  const ids=['independent','provider','consumer','failed']
  const makeDraft=revision=>{
    const entries=ids.map(id=>({type:'dsh-plugin',stable_id:'fixture-'+id,name:id}))
    const input=ids.map(id=>({filename:id+'.index.mjs',content:'export const sample = '+(id==='provider'?revision:1)+';'}))
    const outcomes=ids.map((id,i)=>({id,outcome:'generated',entryId:userEntryId('dsh-plugin',entries[i].stable_id),
      version:snapshotDigest({entry:entries[i],files:[{filename:'index.mjs',content:input[i].content}]}),
      files:[{filename:'index.mjs',preview:input[i].filename,sha256:hash(input[i].content)}]}))
    const items=ids.map(id=>({id,type:'dsh-plugin',decision:'generate',functionIds:[id],
      requires:id==='consumer'?['provider']:[],relations:[],reuseRef:null,binRef:null,skill:null}))
    const needs=ids.map(id=>({id,input:'fixture input',operation:'fixture operation',output:'fixture output',success:'fixture success'}))
    const draft={draftId:'a-'+String(revision).repeat(20),revision,query:'Test independent components',
      approvedDigest:'b'.repeat(64),materialPins:[],input,
      ...(revision>1?{parentDraftId:'a-'+String(revision-1).repeat(20)}:{}),
      paper:{targetType:'auto',deriveFromMaterials:true,materials:[item.artifact],...(revision>1?{reviseTarget:'provider'}:{})},
      receipt:{schemaVersion:1,entries,outcomes,routingPlan:{schemaVersion:1,items,needs,candidates:[],bins:[]}}}
    return checkedView({draft,review:{digest:entryAddAcceptanceDigest(draft)},outcomes},item)
  }
  const parent=makeDraft(1),view=makeDraft(2)
  const priorRows=new Map()
  for(const outcome of parent.outcomes){
    const row={target:outcome.id,entryId:outcome.entryId,mode:'plugin',
      key:digest([parent.review.digest,outcome.id,outcome.entryId])}
    if(outcome.id==='failed')row.error='fixture check preparation failed'
    else{
      row.file=outcome.id+'-11111111-1111-4111-8111-111111111111.mjs'
      const code='export const fixture = true;\n'
      writeFileSync(join(root,row.file),code);row.sha256=hash(code)
    }
    priorRows.set(outcome.id,row)
    writeFileSync(join(root,outcome.id+'.json'),JSON.stringify(row))
  }
  const calls=[]
  const cli=async(verb,...args)=>{
    if(verb==='review'){
      assert.equal(args[args.indexOf('--draft')+1],parent.draft.draftId)
      return parent
    }
    assert.equal(verb,'checks')
    const target=args[args.indexOf('--target')+1],out=args[args.indexOf('--out')+1]
    calls.push(target)
    const code='export const fixture = 2;\n';writeFileSync(out,code)
    return {draftId:view.draft.draftId,generated:[{target,out,entryId:view.outcomes.find(o=>o.id===target).entryId,sha256:hash(code)}]}
  }
  const result=await prepareChecks(item,dir,cli,view,async()=>{})
  assert.deepEqual(calls,['provider','consumer','failed'])
  const kept=result.checks[0],first=priorRows.get('independent')
  assert.equal(kept.file,first.file)
  assert.equal(kept.sha256,first.sha256)
  assert.equal(kept.reusedCheck.draftId,parent.draft.draftId)
  assert.equal(kept.reusedCheck.checkSha256,digest(first))
  assert.equal(kept.key,digest([view.review.digest,kept.target,kept.entryId]))
  assert(result.checks.slice(1).every(row=>!row.reusedCheck))
  verifyPaperRequirements(view.draft,result.checks)
  await verifyReusedCheckOrigins(view.draft,result.checks,async()=>parent.draft)
  const changed=structuredClone(view.draft)
  changed.receipt.routingPlan.needs[0].success='changed fixture criterion'
  await assert.rejects(verifyReusedCheckOrigins(changed,[kept],async()=>parent.draft),/reused check or its reviewed scope changed/)
  const wrongParent=structuredClone(parent.draft);wrongParent.query='changed fixture source'
  await assert.rejects(verifyReusedCheckOrigins(view.draft,[kept],async()=>wrongParent),/original successful check/)
  await prepareChecks(item,dir,cli,view,async()=>{})
  assert.deepEqual(calls,['provider','consumer','failed'])
})

test('interrupted tasks share their original recheck budget and hold unsafe or unsupported replays',async t=>{
  const {prepareChecks}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {hash,checkedView}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const dir=scratch(t),item={artifact:{sha256:'a'.repeat(64)}},calls=new Map()
  const counts={waiting:-1,paused:3,last:9,held:9,spent:10,unsafe:2}
  const ids=Object.keys(counts),outcomes=ids.map(id=>({id,entryId:'skill:user/added/'+id,outcome:'generated'}))
  const receipt={schemaVersion:1,outcomes,routingPlan:{schemaVersion:1,items:ids.map(id=>({id,type:'skill'}))}}
  const paper={targetType:'auto',deriveFromMaterials:true,materials:[item.artifact]}
  const draftId='a-'+'1'.repeat(20),view=checkedView({draft:{draftId,paper,receipt},review:{digest:'1'.repeat(64)},outcomes},item)
  const cli=async (verb,...args)=>{
    assert.equal(verb,'checks')
    const id=args[args.indexOf('--target')+1],file=args[args.indexOf('--cases')+1]
    const callsFor=calls.get(id) ?? []
    const rounds=args.includes('--repair') ? Number(args[args.indexOf('--repair-rounds')+1]) : 0
    calls.set(id,[...callsFor,rounds])
    const casesSha256=hash(id)
    if (!callsFor.length) {
      assert(args.includes('--paper-cases'))
      writeFileSync(file,id)
      const history=Array.from({length:counts[id]+1},(_,i)=>({action:i?'revise':'initial'}))
      return {draftId,generated:[],caseReview:{status:id==='held'?'corrected':'consistent',casesSha256},
        repair:{status:'interrupted',retryable:id!=='unsafe',actualRechecks:Math.max(0,counts[id]),history,reason:'paused'}}
    }
    assert(!args.includes('--paper-cases'))
    assert.equal(hash(readFileSync(file)),casesSha256)
    if (id==='paused' && callsFor.length===1)
      return {draftId,generated:[],repair:{status:'interrupted',retryable:true,actualRechecks:0,history:[],reason:'queue'}}
    return {draftId,taskCheck:{casesSha256,passed:false},generated:[],next:'not passed',
      ...(rounds ? {repair:{actualRechecks:1,history:[{action:'initial'},{action:'execute'}]}} : {})}
  }
  const run=()=>prepareChecks(item,dir,cli,view,async()=>assert.fail('unexpected revision'))
  await run()
  const resumed=await run()
  assert.deepEqual([...calls.values()],[[10,10],[10,6],[10,0],[10],[10],[10]])
  assert.deepEqual(resumed.checks.map(r=>r.rechecks),[1,3,10,9,10,2])
  const next=await run()
  assert.deepEqual(calls.get('paused'),[10,6,6])
  const row=next.checks.find(r=>r.target==='paused')
  assert.deepEqual([row.rechecks,row.revisionRechecks,row.resumptionRechecks,row.executionRechecks],[5,3,1,1])
  assert.equal(row.interruption,undefined)
  assert.deepEqual(calls.get('last'),[10,0])
  assert.deepEqual(calls.get('waiting'),[10,10,8])
  assert.deepEqual(calls.get('unsafe'),[10])
  assert.deepEqual(calls.get('held'),[10])
  assert.deepEqual(calls.get('spent'),[10])
})

test('a sibling revision cannot bypass a disputed pair or retry an unfrozen pair without corroboration',async t=>{
  const {prepareChecks,verifyCheck}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {hash,checkedView}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const dir=scratch(t),item={artifact:{sha256:'a'.repeat(64)}},calls=[]
  const ids=['disputed','unresolved','absent','sibling']
  const outcomes=ids.map(id=>({id,entryId:'skill:user/added/'+id,outcome:'generated'}))
  const receipt={schemaVersion:1,outcomes,routingPlan:{schemaVersion:1,items:ids.map(id=>({id,type:'skill'}))}}
  const paper={targetType:'auto',deriveFromMaterials:true,materials:[item.artifact]}
  const view=n=>({draft:{draftId:'a-'+n.repeat(20),paper,receipt},review:{digest:n.repeat(64)},outcomes})
  const cli=async (verb,...args)=>{
    if (verb==='review') return view('2')
    const id=args[args.indexOf('--target')+1],file=args[args.indexOf('--cases')+1]
    calls.push([id,args.includes('--repair')])
    if (id==='absent') throw Error('missing source rule')
    if (id==='sibling') return {...view('2'),draftId:view('2').draft.draftId,generated:[],next:'no script'}
    writeFileSync(file,id)
    const casesSha256=hash(id),caseAudit={status:id,casesSha256}
    return {draftId:view('1').draft.draftId,taskCheck:{casesSha256,passed:false,matchesFrozen:true},
      generated:[],next:'need independent support',repair:{actualRechecks:1,history:[{caseAudit}]}}
  }
  const result=await prepareChecks(item,dir,cli,checkedView(view('1'),item),async()=>{})
  assert.deepEqual(calls,ids.map(id=>[id,true]))
  assert.deepEqual(result.checks.map(r=>r.caseAudit?.status),['disputed','unresolved',undefined,undefined])
  assert.equal(result.checks.every(r=>r.error && !r.sha256),true)
  for (const r of result.checks.slice(0,2)) {
    assert.equal(r.matchesFrozen,true)
    assert.equal(r.taskPassed,false)
    await assert.rejects(verifyCheck(dir,r),/unconfirmed paper case audit/)
  }
})

test('reviewed check files accept scoped target names and unique execution names',async t=>{
  const {verifyCheckFiles}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const root=mkdtempSync(join(tmpdir(),'paper-scoped-check-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const directory=join(root,'checks')
  mkdirSync(directory,{recursive:true})
  const source='export const check = true\n',target='control',sha256=createHash('sha256').update(source).digest('hex')
  for(const file of [target+'.mjs',target+'-'+'1'.repeat(36)+'.mjs']){
    writeFileSync(join(directory,file),source)
    assert.equal(await verifyCheckFiles(root,{target,mode:'plugin',file,sha256}),join(directory,file))
  }
  for(const file of ['../control.mjs','control-other.mjs','control-other-'+'1'.repeat(36)+'.mjs','control.json']){
    await assert.rejects(verifyCheckFiles(root,{target,mode:'plugin',file,sha256}),/invalid checks path/)
  }
})

test('pretrained calls belong only to stable missing import bindings and omit model arguments',async()=>{
  const {importSiteEvidence,importSiteGuidance}=await import('../commands/create/paper2plugin/python-entries.ts')
  async function inspect(lines){
    const source=lines.join('\n')
    const files=[{path:'entry.py',sha256:createHash('sha256').update(source).digest('hex')}]
    return importSiteEvidence({entry:'entry.py',files},{'entry.py':source},['library','other'])
  }
  const statement='from library import Model as Loader'
  const call='Loader.from_pretrained("PRIVATE_MODEL_ARG",token=opaque)'
  const proof=await inspect([statement,'import other','def run():','    return '+call,'raise SystemExit(55)'])
  assert.deepEqual(proof.sites.map(x=>[x.module,x.pretrainedLine]),[['library',4],['other',undefined]])
  assert.match(importSiteGuidance(proof),/from_pretrained.*library @ entry\.py#L4/)
  assert.doesNotMatch(JSON.stringify(proof)+importSiteGuidance(proof),/PRIVATE_MODEL_ARG|opaque|Loader|SystemExit/)
  const aliases=await inspect(['import library.api as lib, other as raw','lib.Core.from_pretrained(resource)'])
  assert.deepEqual(aliases.sites.map(x=>x.pretrainedLine),[2,undefined])
  for(const lines of [
    [statement,'def run(Loader):','    return '+call],
    [statement,'Loader = replacement',call],
    [statement,'Loader.from_pretrained = replacement',call],
    [statement,'import other as Loader',call],
    [statement,'from helper import *',call],
    [statement,'def Loader(): pass',call],
    [statement,'Loader = "looks like Loader.from_pretrained(arg)"'],
    [statement,'load = Loader.from_pretrained','load(arg)'],
    ['if enabled:', '    '+statement,'    '+call],
    ['import library.api','library.other.from_pretrained(arg)'],
    [call,statement],
  ]){
    const info=await inspect(lines)
    assert.equal(info.sites[0].pretrainedLine,undefined,lines.join('\n'))
    assert.doesNotMatch(importSiteGuidance(info),/from_pretrained/)
  }
})

test('literal import sites are read from the pinned project only, without importing or guessing packages',async()=>{
  const {importSiteEvidence,importSiteGuidance}=await import('../commands/create/paper2plugin/python-entries.ts')
  const sources={'b.py':'import support.helper\nfrom features import thing\n',
    'main.py':['raise SystemExit(1)','def run():','    import support.maybe','    from thing.detail import part',
      'from .local import helper','from features.api import (','    helper as name,',')',
      'other = "import absent"','__import__("dynamic")','import parent, sample.api as alias'].join('\n'),
    'z.py':'import absent','../bad.py':'import escaped','bad.py':'import (invalid'}
  const files=Object.entries(sources).filter(([path])=>path!=='z.py').map(([path,value])=>({
    path,sha256:createHash('sha256').update(value).digest('hex')}))
  const project={entry:'main.py',files}
  const modules=['support','thing.detail','features','local','absent','dynamic','escaped','sample','parent.sub','invalid']
  const proof=await importSiteEvidence(project,sources,modules)
  const site=(module,imported,location,direct)=>({module,imported,location,direct,
    sourceSha256:files.find(f=>location.startsWith(f.path+'#L')).sha256})
  assert.deepEqual(proof,{sites:[
    site('support','support.helper','b.py#L1',true),{...site('thing.detail','thing.detail','main.py#L4',false),members:['part']},
    {...site('features','features.api','main.py#L6',true),members:['helper']},site('sample','sample.api','main.py#L11',true)]})
  assert.match(importSiteGuidance(proof),/thing\.detail @ main\.py#L4/)
  assert.doesNotMatch(importSiteGuidance(proof),/SystemExit|__import__|escaped/)
  assert.deepEqual(await importSiteEvidence({...project,files:[...files].reverse()},sources,modules),proof)
  for(const list of [[],['.local'],['missing'],['sample','sample'],Array.from({length:33},(_,i)=>'m'+i)])
    assert.equal(await importSiteEvidence(project,sources,list),undefined)
  await assert.rejects(importSiteEvidence(project,{...sources,'b.py':'import changed'},modules),/does not match/)
  await assert.rejects(importSiteEvidence({...project,files:[...files,files[0]]},sources,modules),/duplicate/)
})

test('only literal names from the selected Python import can explain a missing module',async()=>{
  const {importSiteEvidence,importSiteGuidance}=await import('../commands/create/paper2plugin/python-entries.ts')
  const examine=async statement=>{
    const source=statement+'\nraise SystemExit("private-value")\n'
    const project={entry:'task.py',files:[{path:'task.py',sha256:createHash('sha256').update(source).digest('hex')}]}
    return importSiteEvidence(project,{'task.py':source},['options'])
  }
  const selected=await examine('from options.runtime import (\n    LIMIT as local_alias, HOST, LIMIT as duplicate,\n)\nfrom options import unrelated')
  const site=selected.sites[0],feedback=importSiteGuidance(selected)
  assert.equal(site.imported,'options.runtime')
  assert.deepEqual(site.members,['LIMIT','HOST'])
  assert.match(feedback,/options\.runtime @ task\.py#L1.*LIMIT、HOST.*不要按导入名猜包/)
  assert.doesNotMatch(JSON.stringify(selected)+feedback,/local_alias|duplicate|unrelated|private-value/)
  for(const names of ['*','ok, __dict__','ok, hf_example','ok, '+'x'.repeat(40),'ok, 不可见',
      Array.from({length:17},(_,i)=>'field_'+i).join(',')]){
    const proof=await examine('from options import '+names)
    assert.equal(proof.sites[0].members,undefined)
    assert.equal(proof.sites[0].location,'task.py#L1')
  }
  assert.equal((await examine('import options as alias')).sites[0].members,undefined)
})

test('config read evidence follows the exact startup report and cannot carry values or change entry types',async()=>{
  const {candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const schema=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json')))
  const version='1'.repeat(64),reportSha256='2'.repeat(64),entryId='cli:user/added/'+'a'.repeat(24)
  const item={paperNumber:6,targetId:'caller',type:'cli',status:'candidate',entryId,version,
    reviewDigest:'b'.repeat(64),initial:{reportSha256}}
  const source='import json\nwith open("config.json") as f:\n    options=json.load(f)\naddr=options["client"]["host"]'
  const file={path:'app.py',sha256:createHash('sha256').update(source).digest('hex')}
  const project={entry:file.path,files:[file]}
  const inspect=async(hash=reportSha256,file='config.json')=>{
    const facts={required:[],tools:[],project,revisions:new Set(['c'.repeat(40)]),
      check:{entryId,pythonStartupFile:file,check:{status:'failed',reportSha256:hash,entryVersion:version,
        reason:'Python adapter startup failed (FileNotFoundError, app.py#L2)。'}},
      async inspectSource(loc,read){
        const hint=await read(project,{'app.py':source},loc)
        return hint&&{repositoryRevision:'c'.repeat(40),...hint}
      }}
    return candidateObservations({entries:[item]},new Map([[entryId,facts]]))
  }
  const doc=await inspect(),[row]=doc.entries
  assert(schema(doc),JSON.stringify(schema.errors))
  assert.deepEqual(row.configRead,{repositoryRevision:'c'.repeat(40),origin:'working-directory',location:'app.py#L2',
    sourceSha256:file.sha256,fields:[{key:'client.host',location:'app.py#L4',sourceSha256:file.sha256}]})
  assert.equal((await inspect('9'.repeat(64))).entries[0].configRead,undefined)
  assert.equal((await inspect(reportSha256,'other_config.json')).entries[0].configRead,undefined)
  for(const patch of [{key:'../value'},{value:'local'},{key:'db.__proto__'},{key:'client.sk_opaque'},
    {location:'/tmp/data.py#L1'},{sourceSha256:'bad'}]) {
    const copy=structuredClone(doc)
    Object.assign(copy.entries[0].configRead.fields[0],patch)
    assert(!schema(copy))
  }
  for(const change of [{type:'skill'},{attempt:{...row.attempt,startupError:'ValueError'}}])
    assert(!schema({...doc,entries:[{...row,...change}]}))
})

test('a missing import carries only the last matching environment search, never another report or a previous export',async t=>{
  const {candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const schema=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json')))
  const version='1'.repeat(64),reportSha256='2'.repeat(64),lock='3'.repeat(64)
  const entryId='cli:user/added/'+'a'.repeat(24),missingPythonModules=['lib.core','model']
  const item={paperNumber:6,targetId:'caller',type:'cli',status:'candidate',entryId,version,
    reviewDigest:'b'.repeat(64),initial:{reportSha256,missingPythonModules}}
  const dependencies=[{module:'lib',scope:'direct',declaration:{requirement:'lib==2.0'}}]
  const check={entryId,check:{status:'failed',reportSha256,entryVersion:version},
    attemptedWheelLockSha256:lock,actualRechecks:1,missingPythonModules}
  const issue={kind:'missing-module',module:'lib.core'}
  const excluded={files:1,platform:2,modules:7,versions:1,metadata:0}
  const search={issue,by:'local',choices:0,from:lock,excluded,uncoveredModules:['older','model'],
    versionConflicts:[{declared:'lib==2.0',available:['1.1+cpu']}],private:'unrelated'}
  const inspect=async(last=search,patch={},previous,entry=item)=>{
    const facts={required:[],tools:[],project:{dependencies},revisions:new Set(['c'.repeat(40)]),
      async inspectSource(names,reader) {
        const source='from lib.core import run\nimport library\nrun.from_pretrained("private-asset-id")'
        const file={path:'main.py',sha256:createHash('sha256').update(source).digest('hex')}
        const hint=await reader({entry:file.path,files:[file]},{[file.path]:source},names)
        return hint && {repositoryRevision:'c'.repeat(40),...hint}
      },
      check:{...check,repairHistory:[{...search,uncoveredModules:['lib.core']},last],...patch}}
    const doc=await candidateObservations({entries:[entry]},new Map([[entryId,facts]]),previous,!!previous)
    assert(schema(doc),JSON.stringify(schema.errors))
    return doc
  }
  const doc=await inspect(),[row]=doc.entries
  assert.equal(row.nextAction,'review-lock')
  assert.deepEqual(row.lockSearch,{by:'local',choices:0,excluded,uncoveredModules:['model'],
    versionConflicts:[{module:'lib',available:['1.1+cpu']}]})
  assert.deepEqual(row.importSites.sites.map(x=>[x.module,x.location]),[['lib.core','main.py#L1']])
  assert.equal(row.importSites.sites[0].pretrainedLine,3)
  assert.deepEqual(row.importSites.sites[0].members,['run'])
  assert.doesNotMatch(JSON.stringify(doc),/private-asset-id/)
  assert.equal((await inspect(search,{missingPythonModules:['model']})).entries[0].importSites,undefined)
  assert.equal((await inspect(search,{check:{...check.check,reportSha256:lock}})).entries[0].importSites,undefined)
  assert.equal((await inspect(search,{},undefined,{...item,recheck:{...item.initial}})).entries[0].importSites,undefined)
  for(const extra of [{source:'raw'},{location:'../bad.py#L2'},{location:'main.py#L0'},{module:'not a module'},
    {members:[]},{members:['a','a']},{members:['*']},{members:['x.y']},{members:['__dict__']},
    {members:['ghp_sample']},{members:['API_KEY=value']},{members:Array.from({length:17},(_,i)=>'field'+i)},
    {pretrainedLine:0},{pretrainedLine:'3'},{direct:false,pretrainedLine:3},{pretrainedLine:2.5}])
    assert(!schema({...doc,entries:[{...row,importSites:{...row.importSites,sites:[{...row.importSites.sites[0],...extra}]}}]}))
  assert.doesNotMatch(JSON.stringify(row),/unrelated|older/)
  const temp=mkdtempSync(join(tmpdir(),'candidate-search-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true}))
  const previous=join(temp,'candidates.json')
  writeFileSync(previous,JSON.stringify({...doc,entries:[{...row,attempt:{...row.attempt,missingImports:['obsolete']}}]}))
  assert.deepEqual(await inspect(search,{},previous),doc)
  for(const patch of [{issue:{kind:'missing-module',module:'different'}},{from:version},{to:version}])
    assert.equal((await inspect({...search,...patch})).entries[0].lockSearch,undefined)
  assert.equal((await inspect(search,{check:{...check.check,reportSha256:lock}})).entries[0].lockSearch,undefined)
  assert.equal((await inspect(search,{},undefined,{...item,recheck:{...item.initial}})).entries[0].lockSearch,undefined)
  const partial={issue,by:'declined',from:lock,choices:2,importCoverage:{total:5,perChoice:3},uncoveredModules:['model']}
  const declined=(await inspect(partial)).entries[0].lockSearch
  assert.deepEqual(declined,{by:'declined',choices:2,importCoverage:partial.importCoverage,uncoveredModules:['model']})
  for(const patch of [{excluded:{...excluded,versions:-1}},{choices:2},{splitImports:true},
      {versionConflicts:[{declared:'unrelated',available:['1']}]},{versionConflicts:[{declared:'lib==2.0',available:['/path']}]}])
    await assert.rejects(inspect({...search,...patch}),/Python/)
  for(const patch of [{type:'skill'},{attempt:{...row.attempt,status:'failed'}},{basisReportSha256:null},
    {lockSearch:{...row.lockSearch,options:'illegal'}},{lockSearch:{...row.lockSearch,choices:1}},
    {lockSearch:{...row.lockSearch,splitImports:true}},{lockSearch:{...declined,excluded}}])
    assert(!schema({...doc,entries:[{...row,...patch}]}))
})

test('resource groups use complete typed declarations and retain separate revision identities',async()=>{
  const {candidateActionBreakdown,candidateResourceGroups}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const endpoint={type:'service',configRef:'ENDPOINT',name:'server',required:true}
  const asset={type:'model',configRef:'CACHE_DIR',name:'model assets',required:true}
  const base={type:'cli',entryId:'alpha',version:'1'.repeat(64),reviewDigest:'2'.repeat(64),
    nextAction:'configure-resource',missingResourceRefs:['ENDPOINT','CACHE_DIR'],requiredResources:[endpoint,asset]}
  const other={...base,entryId:'beta',type:'skill',version:'3'.repeat(64),requiredResources:[asset,endpoint],
    missingResourceRefs:['CACHE_DIR','ENDPOINT']}
  const items=[other,base,{...base,entryId:'gamma',requiredResources:[endpoint,{...asset,type:'dataset'}]},
    {...base,entryId:'delta',missingResourceRefs:['ENDPOINT']},{...base,entryId:'unknown',requiredResources:undefined},
    {...base,entryId:'startup',nextAction:'review-configuration'}]
  const {resourceGroups,lines,byAction}=candidateActionBreakdown(items)
  assert.equal(byAction['configure-resource'].total,5)
  assert.equal(resourceGroups.length,3)
  assert.deepEqual(resourceGroups,candidateResourceGroups([...items].reverse()))
  assert.deepEqual(resourceGroups[0].targets.map(t=>t.entryId),['alpha','beta'])
  assert.equal(resourceGroups[0].targets[1].version,other.version)
  assert.equal(lines.filter(l=>l.includes('ENDPOINT')).length,1)
  const named=candidateActionBreakdown([{...other,paperNumber:10,targetId:'tag'}, {...base,paperNumber:2,targetId:'tag'}])
  assert.match(named.lines.at(-1),/MED-AG-0002 `tag`<br>MED-AG-0010 `tag`/)
  assert(!candidateActionBreakdown([{...other,paperNumber:1,targetId:'a|b'},base]).lines.at(-1).includes('a|b'))
  assert.throws(()=>candidateResourceGroups([base,base]),/duplicate/)
  assert.throws(()=>candidateResourceGroups([{...base,missingResourceRefs:['ENDPOINT','ENDPOINT']}]),/invalid missing/)
  assert.throws(()=>candidateResourceGroups([{...base,requiredResources:[endpoint,{...asset,required:false}]}]),/required declaration/)
  assert.throws(()=>candidateResourceGroups([{...base,requiredResources:[{...endpoint,value:'private'},asset]}]))
})

test('the candidate breakdown counts one work item for each selected component',async()=>{
  const {candidateActionBreakdown}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const entries=['skill','cli','dsh-plugin'].map((type,i)=>({entryId:type,type,nextAction:i?'verify-upstream':'review-cases'}))
  const {lines,byAction}=candidateActionBreakdown(entries)
  assert.deepEqual(byAction['verify-upstream'],{cli:1,skill:0,'dsh-plugin':1,total:2})
  assert.equal(byAction['review-cases'].total,1)
  assert.equal(lines.length,4)
  assert.throws(()=>candidateActionBreakdown([...entries,entries[0]]),/duplicate/)
  assert.throws(()=>candidateActionBreakdown([{...entries[0],nextAction:'constructor'}]),/unknown/)
  assert.throws(()=>candidateActionBreakdown([{...entries[0],type:'package'}]),/unknown/)
})

test('the installation table is repeatable and updates only the marked region',async()=>{
  const {updateInstallTable}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const begin='<!-- paper-components-begin -->',end='<!-- paper-components-end -->'
  const original=['before',begin,'obsolete',end,'after',''].join('\r\n')
  const ledger={papers:2,generatedPapers:1,entries:[
    {type:'skill',initial:{status:'formal'},status:'formal'},
    {paperNumber:7,type:'cli',initial:{status:'candidate'},status:'formal',recheck:{downstream:true}},
    {paperNumber:7,type:'cli',initial:{status:'candidate',missingPythonModules:['numpy','csv_extra']},
      status:'candidate',recheck:{lockSha256:'a'.repeat(64),missingPythonModules:['other']}}],
    downstream:{total:1},rechecked:{total:2,formal:1,candidate:1}}
  const updated=updateInstallTable(original,ledger)
  assert.equal(updateInstallTable(updated,ledger),updated)
  assert.ok(updated.startsWith('before\r\n'+begin) && updated.endsWith(end+'\r\nafter\r\n'))
  assert.ok(updated.includes('| 合计 | 3 | 1 | 2 | 1 | 2 | 1 |'))
  assert.ok(updated.includes('| CLI | 2 | 0 | 2 | 1 | 1 | 1 |'))
  assert.ok(updated.includes('| 7 | `csv_extra`、`numpy` | 2 | 1 | `other` | `aaaaaaaaaaaa` |'))
  assert.ok(!updateInstallTable(original,{...ledger,entries:ledger.entries.slice(0,1),
    rechecked:{total:0,formal:0,candidate:0},downstream:{total:0}}).includes('<details>'))
  for (const text of ['no marker',end+begin,original+original,'<!-- LOCKED: true -->'+original]) {
    assert.throws(()=>updateInstallTable(text,ledger),/one editable/)
  }
})

test('paper resource export selects the admitted version and binds the original lock, QA and runtime observations',async t=>{
  const {paperResourceFiles}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const w=scratch(t),dir=join(w,'recheck'),runtime=join(w,'runtime')
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const key='a'.repeat(24),entryId='cli:user/added/'+key,version=hash('v1'),revision='c'.repeat(40)
  const source='user-cli:'+key+'@'+hash('code'),targetId='toy-cli',graphDigest=hash('graph')
  const wheel='toy-1-py3-none-any.whl',raw=hash('wheel')+'  wheels/'+wheel+'\n',wheelLockSha256=hash(raw)
  const implementation={id:entryId,componentId:'user:'+key,name:'toy',selection:'toy',type:'cli',
    source:{repository:'https://github.com/example/toy',revision},userEntry:{version}}
  const store=(root,subdir,data)=>{
    mkdirSync(join(root,subdir),{recursive:true})
    const bytes=JSON.stringify(data),sha=hash(bytes)
    writeFileSync(join(root,subdir,sha+'.json'),bytes)
    return sha
  }
  const record=(root,date,pythonRuntime)=>{
    const plan={type:'cli',revision,requestedSource:source,details:{pythonWheelLockSha256:wheelLockSha256,pythonRuntime,
      repository:implementation.source.repository,sourceEvidence:{'module.py':hash('module')}}}
    const installationId='cli-'+hash(date).slice(0,24)
    const receiptSha256=store(root,'receipts',{installationId,plan})
    const reportSha256=store(root,'reports',{kind:'dsh-med-user-entry-install-check',preconditionOnly:false,
      entryId,entryVersion:version,status:'passed',source,checkedAt:date,receiptSha256,
      outcome:{status:'installed',installationId,plan,stages:{installation:{status:'passed'},activation:{status:'passed'},startup:{status:'passed'}}}})
    return {receiptSha256,reportSha256}
  }
  const original=record(dir,'2026-10-01T00:00:00.000Z')
  const extra=record(runtime,'2026-10-02T00:00:00.000Z','3.12-linux')
  const config={source,name:'toy',revision,requiredEnvRefs:[],requires:[],bindings:[],wheelLockSha256,...original}
  const row={entryId,type:'cli',version,targetId,status:'formal',installation:config,paperNumber:1,sourceSha256:hash('text'),
    draftId:'a-'+'1'.repeat(20),reviewDigest:hash('review'),initial:{status:'candidate'},
    recheck:{graphDigest,installationStatus:'formal',reportSha256:original.reportSha256}}
  const candidate={entryId:'skill:user/added/'+'e'.repeat(24),type:'skill',status:'candidate'}
  const ledger={current:{formal:1},entries:[candidate,row],wheelLocks:{[wheelLockSha256]:{[wheel]:hash('wheel')},[hash('unused')]:{}}}
  const node={origin:'generated',runStatus:'formal',installationStatus:'formal',entryId,version,targetId,reportSha256:original.reportSha256}
  node.pythonProject={entry:'module.py',files:[{path:'module.py',sha256:hash('module')}]}
  const facts=new Map([[entryId,{dir,node,graphDigest,implementation}]])
  mkdirSync(join(dir,'locks'))
  const lock=join(dir,'locks',wheelLockSha256)
  writeFileSync(lock,raw)
  const files=await paperResourceFiles(ledger,facts,runtime)
  const path='install/specs/1__cli__toy-cli__'+key+'.yml'
  assert.equal(files.size,4)
  const {catalogView}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const {parseCatalogEntry}=await import('../core/catalog/catalog.ts')
  const rawSpec=yaml(files.get(path))
  const exported=JSON.parse(files.get('paper-components.json')).entries.find(e=>e.entryId===entryId)
  const spec=catalogView(rawSpec,exported)
  assert.equal(rawSpec.schema_version,1)
  assert.equal(rawSpec.install.kind,row.type)
  assert.equal(rawSpec.install.specifier,config.source)
  assert.equal(rawSpec.install.lock_sha256,'sha256:'+wheelLockSha256)
  assert.equal(rawSpec.entry,undefined)
  assert.equal(rawSpec.verification.runtime_tested,false)
  assert.throws(()=>parseCatalogEntry(rawSpec),/specifier/)
  const invalid=structuredClone(rawSpec)
  invalid.install.lock_file='../other'
  assert.throws(()=>catalogView(invalid,exported),/lock_file/)
  invalid.install.specifier='user-cli:'+'b'.repeat(24)+'@'+hash('code')
  assert.throws(()=>catalogView(invalid,exported),/specifier/)
  assert.equal(spec.scope,'local-verification')
  assert.deepEqual(spec.entry.config,config)
  assert.deepEqual(spec.reuse,{kind:'github-python',inputs:{entry:'entries/'+version+'.json'},
    revisionUrl:implementation.source.repository+'/tree/'+revision,entryPath:'module.py',
    sourceFiles:[{...node.pythonProject.files[0],
      url:'https://raw.githubusercontent.com/example/toy/'+revision+'/module.py'}],wheelLock:'install/pinned_deps/'+wheelLockSha256+'.txt'})
  assert.equal(spec.supplementaryRuntime.reportSha256,extra.reportSha256)
  assert.equal(spec.supplementaryRuntime.pythonRuntime,'3.12-linux')
  assert.equal(spec.qaIdentity,entryQaIdentity(implementation))
  assert.equal(files.get('install/pinned_deps/'+wheelLockSha256+'.txt'),raw)
  const qa=parseEntryQaPolicy(JSON.parse(files.get('policies/entry-qa-policy.json')))
  assert.deepEqual(Object.keys(qa.records),[spec.qaIdentity])
  assert.equal(qa.records[spec.qaIdentity].observedAt,'2026-10-01T00:00:00.000Z')
  assert.equal(qa.records[spec.qaIdentity].evidenceSha256,original.receiptSha256)
  assert.equal(qa.records[spec.qaIdentity].eligible,true)
  assert.equal(files.get(path).includes(w),false)
  const base=await paperResourceFiles(ledger,facts)
  assert.equal(JSON.parse(base.get('paper-components.json')).entries.find(r=>r.entryId===entryId).distribution.supplementaryRuntime,undefined)
  const stale=structuredClone(facts)
  stale.get(entryId).implementation.userEntry.version=hash('wrong')
  await assert.rejects(paperResourceFiles(ledger,stale),/inconsistent formal/)
  const bad=structuredClone(facts)
  bad.get(entryId).node.runStatus='candidate'
  await assert.rejects(paperResourceFiles(ledger,bad),/inconsistent formal/)
  writeFileSync(join(runtime,'receipts',extra.receiptSha256+'.json'),'{}')
  await assert.rejects(paperResourceFiles(ledger,facts,runtime),/receipt changed/)
  writeFileSync(lock,raw+'\n')
  await assert.rejects(paperResourceFiles(ledger,facts),/lock changed/)
})

test('interrupted exports can finish the reviewed snapshot without accepting a third version',async t=>{
  const {preflightPaperSnapshot,writePaperResources,verifiedPaperSnapshot,writePaperControls}=
    await import('../../docs/examples/metaharness/paper-resources.mjs')
  for(const [kind,write,key,stale] of [
    ['domain_resources',writePaperResources,'paper-components.json','install/specs/1__skill__test__'+'a'.repeat(24)+'.yml'],
    ['runtime_controls',writePaperControls,'inventory.json','plugins/'+'a'.repeat(24)+'/'+'b'.repeat(64)+'/tests.mjs']
  ]){
    const out=join(scratch(t),'new')
    const before=new Map([[key,'old'],[stale,'proof']])
    const after=new Map([[key,'new']])
    await preflightPaperSnapshot(out,kind,before)
    assert(!existsSync(out))
    await write(out,before)
    const prior=readFileSync(join(out,'SHA256SUMS'))
    writeFileSync(join(out,key),'unrelated')
    await assert.rejects(preflightPaperSnapshot(out,kind,after),/modified or unrelated/)
    writeFileSync(join(out,key),'new')
    await assert.rejects(verifiedPaperSnapshot(out,kind),/changed staged/)
    await preflightPaperSnapshot(out,kind,after)
    assert.deepEqual(readFileSync(join(out,'SHA256SUMS')),prior)
    assert.equal(readFileSync(join(out,stale),'utf8'),'proof')
    await write(out,after)
    assert.equal((await verifiedPaperSnapshot(out,kind)).get(key).toString(),'new')
    assert(!existsSync(join(out,stale)))
  }
})

test('paper exports are repeatable, retire only owned files and protect official and edited records',async t=>{
  const {writePaperResources,verifiedPaperSnapshot}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const w=scratch(t),out=join(w,'resources')
  const spec='install/specs/1__cli__toy__'+'a'.repeat(24)+'.yml'
  const lock='install/pinned_deps/'+'b'.repeat(64)+'.txt'
  const policy='policies/entry-qa-policy.json'
  const base=new Map([['paper-components.json','{}\n'],[policy,'{"schemaVersion":1,"records":{}}\n']])
  const files=new Map([...base,[spec,'paper: 1\n'],[lock,'reviewed\n']])
  await writePaperResources(out,files)
  const sums=readFileSync(join(out,'SHA256SUMS'),'utf8')
  const staged=await verifiedPaperSnapshot(out,'domain_resources')
  assert.deepEqual(staged,new Map([...files].map(([key,value])=>[key,Buffer.from(value)])))
  await assert.rejects(verifiedPaperSnapshot(out,'runtime_controls'),/invalid paper export manifest/)
  for(const bad of [sums+sums,sums.replace('paper-components.json','../escape')]){
    writeFileSync(join(out,'SHA256SUMS'),bad)
    await assert.rejects(verifiedPaperSnapshot(out,'domain_resources'),/invalid paper export manifest/)
  }
  writeFileSync(join(out,'SHA256SUMS'),sums)
  await writePaperResources(out,files)
  assert.equal(readFileSync(join(out,'SHA256SUMS'),'utf8'),sums)
  await writePaperResources(out,base)
  for(const path of [spec,lock]) assert(!existsSync(join(out,path)))
  await writePaperResources(out,files)
  writeFileSync(join(out,spec),'manual change')
  await assert.rejects(verifiedPaperSnapshot(out,'domain_resources'),/changed staged paper export/)
  await assert.rejects(writePaperResources(out,base),/modified or unrelated/)
  assert.equal(readFileSync(join(out,spec),'utf8'),'manual change')
  assert.equal(readFileSync(join(out,lock),'utf8'),'reviewed\n')
  await assert.rejects(writePaperResources(resolve('domain_resources'),files),/official catalog/)
  await assert.rejects(writePaperResources(resolve('domain_resources/install'),files),/official catalog/)
  await assert.rejects(writePaperResources(join(w,'bad'),new Map([['../escaped','no']])),/invalid paper export path/)
  assert(!existsSync(join(w,'escaped')))
  if(process.platform!=='win32') {
    const dest=join(w,'link')
    mkdirSync(dest)
    symlinkSync(w,join(dest,'policies'))
    await assert.rejects(writePaperResources(dest,files),/symbolic link|symlink/i)
    assert(!existsSync(join(w,'entry-qa-policy.json')))
    assert(!existsSync(join(dest,'paper-components.json')))
  }
})

test('a revised Skill can acquire its first verified pair but cannot replace frozen cases',async()=>{
  const {taskCaseReview}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const before={normal:{input:'old'}},after={normal:{input:'new'}}
  const sha='a'.repeat(64),other='b'.repeat(64)
  const proposal={status:'consistent',computations:1,casesSha256:sha}
  const newPair={original:false,proposal}
  const revision={originalEntryId:'parent'}
  const facts={caseIssue:'oracle-unclear',revisionSource:{review:before}}
  const check=(source,replay)=>taskCaseReview(source,revision,after,replay,sha)
  for (const caseIssue of ['same-assertions','oracle-unclear'])
    assert.equal(check({...facts,caseIssue},newPair),after)
  for (const changes of [{computations:0},{status:'disputed'},{casesSha256:other}])
    assert.throws(()=>check(facts,{...newPair,proposal:{...proposal,...changes}}),/independent agreement/)
  assert.throws(()=>check({...facts,caseIssue:'assertion-mismatch'},newPair),/independent agreement/)
  const frozen={...facts,caseIssue:'assertion-mismatch',cases:{sha256:sha}}
  assert.equal(check(frozen,{original:true}),before)
  assert.throws(()=>check(frozen,newPair),/frozen cases changed/)
  assert.throws(()=>check({...frozen,cases:{sha256:other}},{original:true}),/frozen cases changed/)
})

test('frozen pair recomputation uses two independent input orders, never old values or field votes',async()=>{
  const {reviewFrozenAnswers,caseRevisionFields}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const fields={total:'number。Count',state:'enum ["empty","complete"]。Status'}
  const inputs=['first','second']
  const original=[{total:93761,state:'complete'},{total:0,state:'empty'}]
  const corrected=[{total:7,state:'complete'},original[1]]
  const fixed=paperCaseAssertions({fields,expected:original},inputs)
  const test=async(a,b,exact=false)=>{
    const answers=[a,b]
    const result=await reviewFrozenAnswers('source',inputs,fixed,async(prompt,parse)=>{
      assert.doesNotMatch(prompt,/93761|^<disagreement>$|^<execution_feedback>$/m)
      assert.ok(prompt.includes(JSON.stringify(answers.length===2?inputs:[...inputs].reverse())))
      const expected=answers.shift()
      return parse(Array.isArray(expected)?{expected}:expected ?? {unavailable:'missing rule'},true)
    },exact)
    assert.equal(answers.length,0)
    return result
  }
  const good=await test(corrected,[...corrected].reverse())
  assert.equal(good.status,'disputed')
  assert.deepEqual(good.disputed,['total'])
  assert.deepEqual(caseRevisionFields(fixed,good.proposal),['total'])
  assert.equal((await test(original,[...original].reverse())).status,'consistent')
  for (const result of [await test(original,corrected),await test(corrected,corrected),await test(original,null)]) {
    assert.equal(result.status,'unresolved')
    assert.equal(result.proposal,undefined)
  }
  for (const [response,code] of [[null,'unavailable'],[{inputIssue:{total:'missing-input'}},'inputIssue'],[{inputIssue:'private explanation 93761'},'invalid'],
      [{expected:[]},'invalid'],[corrected,'disagreement']]) {
    const failure=await test(original,response)
    assert.deepEqual(failure.issues,[code])
    assert.doesNotMatch(failure.reason,/private|93761/)
  }
  const near=await test(corrected,[original[1],{total:7+1e-12,state:'complete'}])
  assert.deepEqual(near.issues,['precision'])
  const close=[{...original[0],total:original[0].total+1e-10},original[1]]
  assert.equal((await test(close,[...close].reverse())).status,'consistent')
  assert.deepEqual((await test(close,[...close].reverse(),true)).issues,['precision'])
  for (const row of [{total:null},{total:'7'},{state:'made-up'}]) {
    const invalid=[{...corrected[0],...row},corrected[1]]
    const verdict=await test(invalid,[...invalid].reverse())
    assert.equal(verdict.status,'unresolved')
    assert.deepEqual(verdict.issues,['invalid'])
    assert.equal(verdict.proposal,undefined)
    assert.throws(()=>caseRevisionFields(fixed,{...fixed,expected:[{...corrected[0],...row},corrected[1]]}))
  }
  assert.throws(()=>caseRevisionFields(fixed,{...fixed,input:fixed.input.replace('Count','Total')}))
  assert.throws(()=>caseRevisionFields(fixed,fixed))
})

test('only the published type and nullability constrain a blind frozen review',async()=>{
  const {reviewFrozenAnswers}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const inputs=['alpha','beta']
  const fields={flag:'boolean | null。Present only for a known state',
    state:'enum ["draft","final]。ok"]。State. Read [status]。',units:'Legacy text without a declared type'}
  const expected=[{flag:null,state:'draft',units:null},{flag:true,state:'final]。ok',units:'old-units'}]
  const fixed=paperCaseAssertions({fields,expected},inputs)
  const review=value=>reviewFrozenAnswers('source',inputs,fixed,async(prompt,parse)=>{
    assert.doesNotMatch(prompt,/old-units/)
    const answers=[{...expected[0],flag:value},expected[1]]
    return parse({expected:prompt.includes('"order":"reverse"')?answers.reverse():answers},true)
  })
  assert.equal((await review(null)).status,'consistent')
  assert.deepEqual((await review('true')).issues,['invalid'])
})

test('a corrected task needs the original bytes and four independent DSH approvals before install evidence',async()=>{
  const {taskCaseReview}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
  const fields={value:'number。Count'},inputs=['A','B'],expected=[{value:1},{value:0}]
  const bytes=expected=>Buffer.from(JSON.stringify(paperCaseAssertions({fields,expected},inputs)))
  const previous=bytes([{value:2},{value:0}]),next=bytes(expected)
  const facts={caseIssue:'assertion-mismatch',cases:{sha256:hash(previous)}}
  const proof=base=>({computations:2,casesSha256:hash(next),sourceDraftId:'parent',
    sessions:[expected,[...expected].reverse()].map((data,i)=>({stage:'5-03-recompute',sessionId:base+i,model:'fixture',profile:'author',
      attempts:1,promptSha256:hash('inputs'+i),responseSha256:hash(JSON.stringify(data)),jsonSha256:snapshotDigest({expected:data})}))})
  const replay={original:false,checks:[{sessionId:'test'}],
    proposal:{...proof('proposal'),previousSha256:hash(previous),disputed:['value'],status:'corrected',feedbackSha256:hash('reason')}}
  const correction={previous,next,sourceDraftId:'parent',review:{id:1},audit:{...proof('audit'),status:'consistent'}}
  const verify=(r=replay,c=correction)=>taskCaseReview(facts,undefined,undefined,r,hash(next),c)
  assert.equal(verify(),correction.review)
  const {verifyCorrectedCases}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const resumed=(audit,id='resumed')=>verifyCorrectedCases(replay.proposal,audit,{expected},[id],false)
  resumed(correction.audit)
  const ruleEvidence={value:[{id:0,sourceRef:'paper:1',sha256:hash('original rule')}]}
  const withEvidence=proposal=>verifyCorrectedCases(proposal,correction.audit,{expected,ruleEvidence},['resumed'],false)
  withEvidence({...replay.proposal,ruleEvidence})
  assert.throws(()=>withEvidence(replay.proposal),/frozen citation/)
  assert.throws(()=>withEvidence({...replay.proposal,ruleEvidence:{value:[]}}),/frozen citation/)
  assert.throws(()=>resumed(correction.audit,'proposal0'))
  const close=structuredClone(correction.audit)
  close.sessions[0].jsonSha256=snapshotDigest({expected:[{value:1.00000001},{value:0}]})
  assert.throws(()=>resumed(close),/case derivations/)
  for(const mutate of [s=>s[0].sessionId='test',s=>s[1].sessionId='audit0',s=>s[0].stage='5-03',s=>delete s[1].stage,
    s=>s[0].jsonSha256=s[1].jsonSha256,s=>s[1].promptSha256=s[0].promptSha256,s=>s.pop()]) {
    const r=structuredClone(replay)
    mutate(r.proposal.sessions)
    assert.throws(()=>verify(r))
  }
  for(const patch of [{previous:next},{next:previous},{sourceDraftId:'other'},{audit:{...correction.audit,status:'unresolved'}}])
    assert.throws(()=>verify(replay,{...correction,...patch}))
})

test('Skill recheck suggestions follow the frozen pair and explicit continuations across parallel reads',async()=>{
  const {skillRecheckPlan}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const digest=n=>String(n).repeat(64)
  const id={entryId:'skill:user/added/'+'a'.repeat(24),paperNumber:12,version:digest(4),reviewDigest:digest(5),targetId:'count'}
  const candidate={...id,type:'skill',nextAction:'review-evidence'}
  const plan=(observations,patch={})=>skillRecheckPlan({...candidate,...patch},{...id,observations})
  const old={reportSha256:digest(2),casesSha256:digest(0),batch:'high9',action:'review-inputs'}
  const current={...old,reportSha256:digest(3),action:'review-skill',batch:'high10',
    continuation:{priorReportSha256:old.reportSha256}}
  const other={...old,reportSha256:digest(1),action:'review-load',interrupted:true}
  const early={reportSha256:digest(7),action:'review-evidence'}
  const historical={...old,action:'review-calculation',trace:{mode:'fixed',coverage:'fields-only'}}
  const scoped={...other,action:'review-calculation',trace:{mode:'fixed',coverage:'scoped'}}
  assert.deepEqual(plan([historical]).actions,['review-calculation','review-coverage'])
  assert.deepEqual(plan([historical,scoped]).actions,['review-calculation'])
  assert.deepEqual(plan([historical,current]).actions,['review-skill'])
  const separate={...current,continuation:{...current.continuation,delivery:'separate'}}
  assert.deepEqual(plan([old,separate]).actions,['review-inputs','review-skill'])
  assert.deepEqual(plan([old,separate]).evidence,[old.reportSha256,current.reportSha256])
  const split={reviewSignals:[{id:1,kind:'stop-disputed'}]}
  const paused={...current,interrupted:true,lastCompleted:split}
  assert.deepEqual(plan([paused]).actions,['review-evidence','review-skill'])
  assert.equal(plan([paused]).checkInterruption,true)
  assert.deepEqual(plan([{...paused,lastCompleted:{...split,earlierDraft:true}}]).actions,['review-skill'])
  assert.deepEqual(plan([{...paused,pendingRuleReview:{}}]).actions,['review-skill'])
  const finished={...paused,pendingRuleReview:{},completedReview:split}
  assert.deepEqual(plan([finished]).actions,['review-evidence','review-skill'])
  assert.equal(plan([finished]).checkInterruption,undefined)
  assert.equal(plan([finished,other]).checkInterruption,true)
  assert.deepEqual(plan([historical,{...scoped,casesSha256:digest(6)}]).step,'compare-cases')
  assert.equal(plan([historical],{pendingDependencies:['dependency']}).step,'verify-upstream')
  const same=[current,early,other,old]
  const summary={step:'check-frozen',pairs:[digest(0)],actions:['review-load','review-skill'],
    evidence:[digest(1),digest(3)],checkInterruption:true}
  assert.deepEqual(plan(same),summary)
  assert.deepEqual(plan([...same.toReversed(),current]),summary)
  assert.deepEqual(plan([current,old,early]),{step:'check-frozen',pairs:[digest(0)],
    actions:['review-skill'],evidence:[digest(3)]})
  assert.deepEqual(plan([early]),{step:'prepare-cases',pairs:[],actions:['review-evidence'],evidence:[digest(7)]})
  assert.equal(plan([],{cases:{sha256:digest(0)}}).step,'check-frozen')
  assert.deepEqual(plan([current],{cases:{sha256:digest(9)}}),{step:'compare-cases',pairs:[digest(0),digest(9)],byPair:[
    {casesSha256:digest(0),actions:['review-skill'],evidence:[digest(3)]},
    {casesSha256:digest(9),actions:['review-evidence'],evidence:[]},
  ]})
  const alternative={...scoped,casesSha256:digest(6),continuation:{priorReportSha256:historical.reportSha256}}
  const branches=plan([historical,alternative])
  assert.deepEqual(branches.byPair,[
    {casesSha256:digest(0),actions:['review-calculation','review-coverage'],evidence:[digest(2)]},
    {casesSha256:digest(6),actions:['review-calculation'],evidence:[digest(1)],checkInterruption:true},
  ])
  assert.deepEqual(plan([alternative,historical,alternative]),branches)
  assert.deepEqual(plan([alternative,historical],{pendingDependencies:['a']}).byPair,branches.byPair)
  assert.deepEqual(plan(same,{pendingDependencies:['dependency']}),{step:'verify-upstream',pairs:[digest(0)]})
  assert.equal(plan(same,{pendingDependencies:['dependency'],missingResourceRefs:['REQUIRED']}).step,'configure-resource')
  assert.equal(plan(same,{recoveredDependencies:['dependency']}).step,'recheck-caller')
  assert.throws(()=>plan(same,{version:digest(9)}),/different Skill/)
  assert.throws(()=>plan([{...old,casesSha256:'broken'}]),/invalid reviewed cases/)
  assert.throws(()=>plan([current,{...old,priorReportSha256:current.reportSha256}]),/cyclic/)
  const cycle=[current,{...old,priorReportSha256:current.reportSha256},other]
  assert.throws(()=>plan(cycle),/cyclic/)
  assert.throws(()=>plan([...cycle,{...other,casesSha256:digest(6)}]),/cyclic/)
  assert.throws(()=>plan(cycle,{missingResourceRefs:['REQUIRED']}),/cyclic/)
  assert.deepEqual(plan([...same,{...old,priorReportSha256:old.reportSha256}]),summary)
  assert.deepEqual(plan([current,{...other,loadFailureSha256:old.reportSha256},old]),summary)
  assert.deepEqual(plan([current,{...early,priorReportSha256:current.reportSha256}]),plan([current]))
})

test('CLI candidate actions distinguish packaging and startup only for the verified report and source',async()=>{
  const {installationFailureAction}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const id='c'.repeat(24),entryId='cli:user/added/'+id,version='b'.repeat(64),reportSha256='a'.repeat(64)
  const row={entryId,version,type:'cli',basisReportSha256:reportSha256,reasonCode:'unverified',nextAction:'review-report',
    attempt:{reportSha256}}
  const source='github:org/fixture?bin=sample#'+'1'.repeat(40)
  const prefix='github-pypi installation failed: '
  for (const [reason,nextAction] of [
    [prefix+'invalid pyproject.toml metadata, project.authors[0].email must be an email address.','review-source'],
    ['source-python-component: direct Git dependency in pyproject.toml requires a public HTTPS URL and full 40-character commit.','review-source'],
    [prefix+'ERROR: ResolutionImpossible (conflicting dependencies).','review-constraints'],
    [prefix+'ERROR: ResolutionImpossible (matching pins).','review-platform'],
  ]) {
    const report={entryId,version,reportSha256,source,reason:reason+' /private/path'}
    assert.deepEqual(installationFailureAction(row,report),{...row,reasonCode:'python-packaging',nextAction})
    for (const patch of [{source:'github:org/fixture#main'},{reason:'log: '+reason},{reason:prefix+'ERROR: ResolutionImpossible'},
        {reason:'Python adapter startup failed (script.py)'}])
      assert.equal(installationFailureAction(row,{...report,...patch}),row)
    for (const patch of [{nextAction:'review-rescan'},{reasonCode:'dependency'},{attempt:{reportSha256:'2'.repeat(64)}}]) {
      const prior={...row,...patch}
      assert.equal(installationFailureAction(prior,report),prior)
    }
    assert.throws(()=>installationFailureAction(row,{...report,version:'c'.repeat(64)}),/observation changed/)
  }
  const report={entryId,version,reportSha256,source:'user-cli:'+id+'@'+'d'.repeat(64),reason:'Python adapter startup failed (script.py)'}
  const resolve=details=>installationFailureAction(row,{...report,source,reason:prefix+
    'ERROR: ResolutionImpossible (conflicting dependencies). '+details}).nextAction
  const same='one-cli 0.4a1 depends on Some_Pkg==1.2.3 | The user requested (constraint) some-pkg==1.2.3'
  assert.equal(resolve(same),'review-platform')
  for(const extra of [same+' | another 1.3 depends on some-pkg==4.5',same+' | untrusted transcript',
    same.replaceAll('==1.2.3','==1.2.*'),same.replace('Some_Pkg','another'),same.replace('(constraint) ','')])
    assert.equal(resolve(extra),'review-constraints')
  assert.deepEqual(installationFailureAction(row,report),{...row,reasonCode:'python-startup',nextAction:'review-startup'})
  const restricted={...row,nextAction:'review-source',sourceRestriction:{
    reason:'possible-embedded-credential',repositoryRevision:'1'.repeat(40),sourceSha256:['2'.repeat(64)]}}
  assert.deepEqual(installationFailureAction(restricted,report),{...restricted,reasonCode:'python-startup'})
  assert.throws(()=>installationFailureAction(restricted,{...report,version:'f'.repeat(64)}),/observation changed/)
  const separate={...restricted,attempt:{reportSha256:'2'.repeat(64)}}
  assert.deepEqual(installationFailureAction(separate,report),separate)
  assert.equal(installationFailureAction(row,{...report,source:report.source+'x'}),row)
  assert.equal(installationFailureAction(row,{...report,source:report.source.replace(id,'a'.repeat(24))}),row)
})

test('pending independent reviews retain their own pair, proof and charged rounds without authorizing a restart',async()=>{
  const {skillRecheckPlan}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const h=d=>d.repeat(64)
  const id={type:'skill',paperNumber:1,targetId:'one',entryId:'skill:user/added/'+h('b').slice(0,24),
    version:h('1'),reviewDigest:h('2'),nextAction:'review-skill'}
  const hold={paperNumber:id.paperNumber,targetId:id.targetId,previousId:id.entryId,parentDigest:id.reviewDigest,
    entryId:'skill:user/added/'+h('c').slice(0,24),reviewDigest:h('3'),casesSha256:h('4'),checksSha256:h('5'),
    receiptSha256:h('6'),kind:'coverage',missingResults:[1,3],rechecks:4}
  const obs={action:'review-inputs',reportSha256:h('7')}
  const run=(reviews,observations=[obs],patch={})=>skillRecheckPlan({...id,...patch},{...id,observations},reviews)
  const plan=run([hold])
  assert.deepEqual(plan.pairs,[hold.casesSha256])
  assert.equal(plan.step,'check-frozen')
  assert.deepEqual(plan.actions,['review-coverage'])
  assert.deepEqual(plan.evidence,[])
  assert.deepEqual(plan.pendingReviews[0].missingResults,[1,3])
  assert.equal(plan.pendingReviews[0].rechecks,4)
  assert.deepEqual(run([hold,hold]),plan)
  assert.deepEqual(run([{...hold,secret:'never-export'}]),plan)
  assert.deepEqual(run([hold],[],{missingResourceRefs:['KEY']}),{...pick(plan),step:'configure-resource'})
  function pick({pairs,pendingReviews}){return {pairs,pendingReviews}}
  const fixed={...hold,kind:'fixed',receiptSha256:h('8'),missingResults:undefined}
  const unconfirmed={...fixed,kind:'rules',casesSha256:h('9'),receiptSha256:h('a')}
  assert.deepEqual(run([fixed,unconfirmed]),run([unconfirmed,fixed]))
  assert.equal(run([fixed,unconfirmed]).step,'compare-cases')
  assert.deepEqual(run([fixed,unconfirmed]).byPair,[
    {casesSha256:fixed.casesSha256,actions:['review-cases'],evidence:[]},
    {casesSha256:unconfirmed.casesSha256,actions:['review-evidence'],evidence:[]},
  ])
  assert.deepEqual(run([fixed]).actions,['review-cases'])
  assert.deepEqual(run([unconfirmed]).actions,['review-evidence'])
  const original={...obs,casesSha256:h('4'),action:'review-skill',interrupted:true}
  const tied={...fixed,kind:'inputs',priorReportSha256:original.reportSha256}
  assert.deepEqual(run([tied],[original]).actions,['review-inputs'])
  assert.equal(run([tied],[original]).checkInterruption,undefined)
  const sibling={...original,reportSha256:h('d')}
  assert.deepEqual(run([tied],[original,sibling]).evidence,[sibling.reportSha256])
  assert.equal(run([tied],[original,sibling]).checkInterruption,true)
  assert.throws(()=>run([tied],[{...original,casesSha256:h('9')}]),/unbound prior/)
  assert.throws(()=>run([hold,{...hold,rechecks:1}]),/ambiguous/)
  for(const edit of [{previousId:hold.entryId},{parentDigest:h('a')},{paperNumber:2},{targetId:'other'},
    {kind:'toString'},{kind:'rules'},{checksSha256:undefined},{receiptSha256:'bad'},{rechecks:11},
    {rechecks:-1},{missingResults:[0]},{missingResults:[1,1]},{missingResults:[]}]){
    assert.throws(()=>run([{...hold,...edit}],[],{pendingDependencies:['a']}))
  }
})

test('mechanism revision feedback follows the exact report chain and independent check, including parallel branches',async()=>{
  const {pluginRevisionPlans}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const id=d=>'dsh-plugin:user/added/'+d.repeat(24)
  const hash=n=>createHash('sha256').update(String(n)).digest('hex')
  const root={entryId:id('0'),type:'dsh-plugin',targetId:'control',paperNumber:1,status:'candidate',
    sourceSha256:hash(1),version:hash(2),reviewDigest:hash(3),initial:{reportSha256:hash(4)}}
  const observed={...root,basisReportSha256:root.initial.reportSha256,pluginRepair:{checksSha256:hash(5)}}
  const entries=new Map([[root.entryId,root]])
  const run=(...trials)=>pluginRevisionPlans(entries,[observed],trials)
  const initial={...root,batch:'collect1',slot:'1',previousId:root.entryId,previousStatus:'candidate',
    parentDigest:root.reviewDigest,reportSha256:hash(6),checksSha256:hash(5),selected:false,
    pluginProgress:'syntax',actualRechecks:0}
  const branch={...initial,entryId:id('1'),version:hash(7),reportSha256:hash(8),batch:'retry1',
    pluginProgress:'self-test',actualRechecks:2,privateLog:'UNPUBLISHED'}
  const revised={...branch,batch:'revise1',entryId:id('2'),version:hash(9),reviewDigest:hash(10),reportSha256:hash(11),
    actualRechecks:3,pluginProgress:'independent-behavior',pluginRevision:{parentTrial:{batch:'retry1',slot:'1'}}}
  const reviewed={...revised,batch:'review1',entryId:id('3'),version:hash(12),reportSha256:hash(13),checksSha256:hash(14),
    pluginRevision:undefined,parentDigest:hash(10),invocationReview:{batch:'revise1',slot:'1',previousSha256:hash(5)},
    pluginProgress:'independent-integration',actualRechecks:10}
  const result=run(initial,branch,revised,reviewed)
  assert.equal(result.length,4)
  assert.deepEqual(run(reviewed,revised,branch,initial),result)
  assert.ok(!JSON.stringify(result).includes('UNPUBLISHED'))
  for(const [trial,parent,action] of [
    [initial,root.initial,'review-plugin'],[branch,root.initial,'review-plugin'],
    [revised,branch,'review-behavior'],[reviewed,revised,'review-integration'],
  ]){
    const p=result.find(v=>v.reportSha256===trial.reportSha256)
    assert.equal(p.parentReportSha256,parent.reportSha256)
    assert.equal(p.nextAction,action)
    assert.equal(p.actualRechecks,trial.actualRechecks)
    assert.equal(p.checksSha256,trial.checksSha256)
    assert.equal(p.entryId,trial.entryId)
    assert.equal(p.version,trial.version)
  }
  for(const change of [{paperNumber:2},{targetId:'wrong'},{sourceSha256:hash(15)},{actualRechecks:11},
    {parentDigest:hash(16)},{checksSha256:hash(17)},{pluginProgress:'unknown'},{reportSha256:hash(8)},
    {entryId:root.entryId},{pluginRevision:{parentTrial:{batch:'revise1',slot:'1'}}}])
    assert.throws(()=>run(branch,{...revised,...change}))
  assert.throws(()=>run(revised),/missing/)
  assert.throws(()=>run(branch,branch),/duplicate/)
  assert.throws(()=>run(branch,revised,{...reviewed,invocationReview:{...reviewed.invocationReview,previousSha256:hash(20)}}))
  assert.deepEqual(run({...branch,selected:true}),[])
  assert.deepEqual(pluginRevisionPlans(new Map([[root.entryId,{...root,status:'formal'}]]),[observed],[branch]),[])
})

test('Python revision plans keep the last startup failure on its exact revision and retain parallel ties',async()=>{
  const {pythonRevisionHistory,latestPythonRevisions,pythonRevisionPlans}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const h=n=>String(n).repeat(64),id=n=>'cli:user/added/'+String(n).repeat(24)
  const parent={type:'cli',status:'candidate',entryId:id(1),version:h(1),reviewDigest:h(2),targetId:'read',
    paperNumber:4,nextAction:'review-lock'}
  const entries=new Map([[parent.entryId,parent]])
  const run=(...rows)=>pythonRevisionPlans(entries,latestPythonRevisions(pythonRevisionHistory(entries,rows)))
  const row={...parent,previousId:parent.entryId,parentDigest:parent.reviewDigest,
    entryId:id(3),reviewDigest:h(4),version:h(5),reportSha256:h(6),actualRechecks:2,chargedBeforeRepair:1,
    finishedAt:'2026-12-10T05:03:00.000Z',startupObservation:{status:'failed',reportSha256:h(6),lockSha256:h(7),
      startupError:'ValueError',location:'conf.py#L4',rechecks:0},
    environmentGuard:{repositoryRevision:'a'.repeat(40),sourceSha256:h(8),location:'conf.py#L4',error:'ValueError',
      bindings:[{configRef:'API_KEY',line:1},{configRef:'BASE_URL',line:2}],anyOf:false}}
  const sibling={...row,reportSha256:h(9),environmentGuard:undefined,
    startupObservation:{status:'failed',reportSha256:h(9),missingImports:['missinglib']}}
  const old={...sibling,finishedAt:'2026-12-10T05:02:00.000Z'}
  const result=run(old,row)
  assert.deepEqual(result,[{previousId:id(1),parentDigest:h(2),entryId:id(3),version:h(5),reviewDigest:h(4),
    reportSha256:h(6),actualRechecks:2,lockSha256:h(7),reasonCode:'startup-config',nextAction:'review-configuration',
    startupConfigRefs:['API_KEY','BASE_URL'],startupAnyOf:false}])
  assert.deepEqual(run(row,old,row),result)
  assert.equal(parent.nextAction,'review-lock')
  const tied=run(sibling,row)
  assert.deepEqual(tied,run(row,sibling))
  assert.equal(tied.length,2)
  assert.equal(tied[1].nextAction,'review-lock')
  assert(!tied[1].startupConfigRefs)
  const refs={...row,environmentGuard:undefined,startupObservation:{...row.startupObservation,
    startupConfigRefs:['SERVICE_API_KEY','SERVICE_ACCESS_TOKEN'],startupAnyOf:true}}
  assert.equal(run(refs)[0].startupAnyOf,true)
  for(const patch of [{parentDigest:h(3)},{reviewDigest:'bad'},{actualRechecks:11},{chargedBeforeRepair:3},
    {startupObservation:{...refs.startupObservation,startupConfigRefs:['HOME','SERVICE_API_KEY']}},
    {startupObservation:{...refs.startupObservation,startupConfigRefs:['SERVICE_API_KEY']}},
    {startupObservation:{...row.startupObservation,lockSha256:'bad'}}])
    assert.throws(()=>run({...refs,...patch}))
})

test('Python revision diagnostics follow exact entry and report identities across out-of-order retries',async()=>{
  const {pythonRevisionHistory}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const entryId='cli:user/added/'+'1'.repeat(24)
  const parent={entryId,paperNumber:4,targetId:'load',type:'cli',status:'candidate'}
  const records=new Map([[entryId,parent]])
  const trial=(n,day)=>({...parent,previousId:entryId,entryId:'cli:user/added/'+n.repeat(24),
    version:n.repeat(64),reportSha256:n.repeat(64),finishedAt:'2026-10-0'+day+'T00:00:00.000Z',
    startupObservation:{reportSha256:n.repeat(64),status:'failed'}})
  const old=trial('9',2),recent=trial('2',4),sameTime=trial('3',4)
  const run=rows=>pythonRevisionHistory(records,rows).get(entryId)
  const inputBinding={reader:'open',sourceSha256:'1'.repeat(64),repositoryRevision:'1'.repeat(40),location:'x.py#L13'}
  const linked={...recent,inputBinding,startupObservation:{...recent.startupObservation,startupError:'FileNotFoundError',
    location:inputBinding.location,startupCondition:'input-file'}}
  assert.deepEqual(run([linked]),[linked])
  const script={...recent,inputBinding:{...inputBinding,reader:'relative-python',argumentLines:[13,14]},
    startupObservation:{...recent.startupObservation,startupError:'FileNotFoundError',location:inputBinding.location}}
  assert.deepEqual(run([script]),[script])
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const schema=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json')))
  const valid=(binding,attempt=script.startupObservation)=>schema({schemaVersion:1,scope:'local-verification',
    entries:[{paperNumber:4,entryId,targetId:'load',type:'cli',version:script.version,reviewDigest:script.version,
      basisReportSha256:script.reportSha256,reasonCode:'python-startup',nextAction:'review-startup',attempt,inputBinding:binding}]})
  assert.equal(valid(script.inputBinding),true,JSON.stringify(schema.errors))
  assert.equal(valid(inputBinding,linked.startupObservation),true,JSON.stringify(schema.errors))
  assert.equal(valid(inputBinding),false)
  assert.equal(valid({...inputBinding,reader:'relative-python'}),false)
  assert.equal(valid({...inputBinding,argumentLines:[13]},linked.startupObservation),false)
  assert.equal(valid({...script.inputBinding,declaration:{symbol:'ROOT',path:'x.py',sha256:script.version,line:1}}),false)
  assert.equal(valid(script.inputBinding,{...script.startupObservation,startupError:'ValueError'}),false)
  for(const argumentLines of [[],[12,14],[13,13],[13,12],['13'],[13,1e10]])
    assert.throws(()=>run([{...script,inputBinding:{...script.inputBinding,argumentLines}}]),/script argument locations/)
  assert.throws(()=>run([{...script,startupObservation:{...script.startupObservation,startupCondition:'output-directory'}}]),/input binding/)
  assert.throws(()=>run([{...script,inputBinding}]),/input binding/)
  assert.throws(()=>run([{...linked,inputBinding:{...inputBinding,location:'another.py#L13'}}]),/input binding/)
  assert.throws(()=>run([{...old,inputBinding}]),/input binding/)
  assert.deepEqual(run([old,sameTime,recent,{...old}]),[recent,sameTime,old])
  assert.deepEqual(run([recent,old,sameTime]),[recent,sameTime,old])
  assert.equal(run([{...old,selected:true},{...old,previousId:recent.entryId}]),undefined)
  for(const patch of [{entryId},{targetId:'other'},{paperNumber:5},{status:'formal'},
    {finishedAt:'yesterday'},{reportSha256:'0'.repeat(64)},{version:'other'}])
    assert.throws(()=>run([{...old,...patch}]))
  assert.throws(()=>run([old,{...old,version:recent.version}]))
  assert.equal(records.get(entryId),parent)
  assert.equal(parent.status,'candidate')
})

test('latest Python revisions only share a pinned declaration, keeping time ties and separate evidence',async()=>{
  const {pythonRevisionHistory,latestPythonRevisions}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const original=n=>({entryId:'cli:user/added/'+n.repeat(24),paperNumber:4,targetId:'load-'+n,type:'cli',status:'candidate'})
  const parents=new Map(['a','b','c'].map(n=>[original(n).entryId,original(n)]))
  const revision=(id,n,day=2)=>{
    const parent=original(id),reportSha256=n.repeat(64),location='reader.py#L5'
    return {...parent,previousId:parent.entryId,entryId:'cli:user/added/'+n.repeat(24),version:reportSha256,
      reportSha256,finishedAt:'2026-10-0'+day+'T00:00:00.000Z',
      startupObservation:{reportSha256,status:'failed',location,startupCondition:'input-file',startupError:'FileNotFoundError'},
      inputBinding:{location,reader:'open',sourceSha256:reportSha256,repositoryRevision:'1'.repeat(40),
        declaration:{path:'config.py',sha256:'f'.repeat(64),symbol:'data_path',line:3}}}
  }
  const one=revision('a','1'),two=revision('a','2'),old=revision('a','3',1),peer=revision('b','4'),other=revision('c','5')
  other.inputBinding.declaration.path='other/config.py'
  const select=(trial=peer)=>latestPythonRevisions(pythonRevisionHistory(parents,[trial,old,other,two,one,old]))
  const result=select()
  assert.equal(result.size,4)
  assert(!result.has(old.reportSha256))
  assert.deepEqual(result.get(one.reportSha256),{trial:one,sharedWith:[peer.reportSha256]})
  assert.deepEqual(result.get(peer.reportSha256).sharedWith,[one.reportSha256,two.reportSha256])
  assert.deepEqual(result.get(other.reportSha256).sharedWith,[])
  for(const change of [b=>b.repositoryRevision='2'.repeat(40),b=>b.declaration.sha256='a'.repeat(64),
    b=>b.declaration.line++,b=>b.declaration.symbol='different',b=>delete b.declaration]){
    const copy=structuredClone(peer)
    change(copy.inputBinding)
    assert.deepEqual(select(copy).get(one.reportSha256).sharedWith,[])
  }
  const bad=structuredClone(peer)
  bad.inputBinding.declaration.path='../config.py'
  assert.throws(()=>select(bad))
})

test('plugin candidate actions follow the verified final report while preserving prerequisite failures',async()=>{
  const {installationFailureAction}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const entryId='dsh-plugin:user/added/'+'e'.repeat(24),version='b'.repeat(64),reportSha256='a'.repeat(64)
  const row={entryId,version,type:'dsh-plugin',basisReportSha256:reportSha256,reasonCode:'unverified',nextAction:'review-report'}
  for(const [repairStage,nextAction] of [['plugin-verification','review-plugin'],['independent-behavior','review-behavior'],
      ['independent-integration','review-integration']]) {
    const report={entryId,version,reportSha256,repairStage,reason:'untrusted text'}
    assert.deepEqual(installationFailureAction(row,report),{...row,reasonCode:repairStage,nextAction})
    for(const patch of [{entryId:'other'},{version:'a'.repeat(64)},{reportSha256:'d'.repeat(64)}])
      assert.throws(()=>installationFailureAction(row,{...report,...patch}),/observation changed/)
    for(const patch of [{type:'skill'},{reasonCode:'dependency'},{reasonCode:'runtime-resource'}]) {
      const prior={...row,...patch}
      assert.equal(installationFailureAction(prior,report),prior)
    }
    assert.equal(installationFailureAction(row,{...report,repairStage:'unknown'}),row)
  }
  assert.equal(installationFailureAction(row),row)
})

test('a plugin without a valid check script is pending preparation before installation',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const entryId='dsh-plugin:user/added/'+'b'.repeat(24)
  const meta={entryId,targetId:'demo',type:'dsh-plugin',paperNumber:22,version:'c'.repeat(64),
    status:'candidate',reviewDigest:'a'.repeat(64)}
  const check={mode:'plugin',error:'untrusted script error'}
  const inspect=async(test,initial={})=>{
    const facts=candidateFacts({components:[],draft:{}},{entryId,id:meta.targetId},undefined,test)
    const {entries:[row]}=await candidateObservations({entries:[{...meta,initial}]},new Map([[entryId,facts]]))
    assert.doesNotMatch(JSON.stringify(row),/untrusted/)
    return [row.reasonCode,row.nextAction]
  }
  assert.deepEqual(await inspect(check),['check-preparation','prepare-checks'])
  assert.deepEqual(await inspect({...check,sha256:'e'.repeat(64)}),['unverified','review-report'])
  assert.deepEqual(await inspect(check,{reportSha256:'e'.repeat(64)}),['unverified','review-report'])
})

test('Skill preparation actions distinguish evidence, inputs and calculations without reopening frozen cases',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {auditIssues}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const schema=JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json'))
  const h='a'.repeat(64),entryId='skill:user/added/'+'b'.repeat(24),component={id:'score',entryId}
  const inspect=async(error,extra={},initial={})=>{
    const facts=candidateFacts({draft:{},components:[component]},component,null,{mode:'task',error,...extra})
    const ledger={entries:[{entryId,version:h,reviewDigest:h,initial,paperNumber:10,type:'skill',status:'candidate',targetId:'score'}]}
    const [row]=(await candidateObservations(ledger,new Map([[entryId,facts]]))).entries
    assert.doesNotMatch(JSON.stringify(row),/private_example/)
    assert(schema.$defs.entry.properties.nextAction.enum.includes(row.nextAction))
    return [row.reasonCode,row.nextAction]
  }
  const dispute=(...issues)=>'用例独立复算未达成一致。'+issues.map(k=>auditIssues[k]).join('')+'核对字段 private_example'
  const inputs='测试输入无法区分核心结果。private_example'
  const missing='公开字段未覆盖全部必需结果。请核对要求编号 2 (score.success)。private_example'
  assert.deepEqual(await inspect(missing),['oracle-unclear','review-coverage'])
  assert.deepEqual(await inspect('无法从原文核实任务预期。'+missing),['oracle-unclear','review-evidence'])
  assert.deepEqual(await inspect(missing,{casesSha256:h}),['assertion-mismatch','review-cases'])
  assert.deepEqual(await inspect(missing,{casesSha256:h,caseAudit:{status:'unresolved',issues:['coverage']}}),
    ['assertion-mismatch','review-coverage'])
  assert(schema.$defs.entry.properties.nextAction.enum.includes('review-load'))
  const revised='输入重审未通过，保留原稿。score '
  const rule=revised+'当前材料缺少必需的执行规则。private_example'
  const entry=revised+'缺少必需的外部执行入口。private_example'
  const progress=JSON.stringify({level:'info',scope:'entry_add',event:'draft',data:{message:rule}})+'\n'
  const failure=message=>JSON.stringify({completed:false,error:{message}})
  for (const [msg,action] of [
    [inputs,'review-inputs'],['输入重审未通过，保留原稿。private_example','review-inputs'],
    [rule,'review-evidence'],[entry,'review-entrypoint'],
    [progress+failure(entry),'review-entrypoint'],[failure(rule),'review-evidence'],
    [progress+failure(inputs),'review-inputs'],[progress+failure(rule).slice(0,-1),'review-cases'],
    [progress+failure(entry)+failure(rule),'review-cases'],[progress,'review-cases'],
    [rule.replace('score','score-other'),'review-inputs'],[inputs+rule,'review-inputs'],
    ['无法从原文核实任务预期。'+inputs,'review-evidence'],
    [dispute('inputIssue','unavailable','disagreement'),'review-evidence'],
    [dispute('disagreement','inputIssue'),'review-inputs'],
    [dispute('disagreement'),'review-calculation'],[dispute('precision'),'review-calculation'],
    ['unknown '+inputs,'review-cases'],[dispute('invalid'),'review-cases'],
    [dispute('disagreement').replace('核对字段 ','unknown '),'review-cases'],
  ]) assert.deepEqual(await inspect(msg),['oracle-unclear',action])
  assert.deepEqual(await inspect('两行 expected 完全相同，重复字段为 private_example'),['same-assertions','review-inputs'])
  assert.deepEqual(await inspect(inputs,{casesSha256:h}),['assertion-mismatch','review-cases'])
  assert.equal((await inspect(inputs,{taskPassed:false}))[1],'review-cases')
  assert.equal((await inspect(inputs,{}, {reportSha256:h}))[1],'review-cases')
  assert.equal((await inspect(inputs,{}, {missingResourceRefs:['MODEL_PATH']}))[1],'configure-resource')
})

test('interruption keeps the last measured pair separate from a pending result and its replacement draft',async()=>{
  const {completedBeforeInterruption}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {taskResultDifferences}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const hash='c'.repeat(64),draftId='a-'+'1'.repeat(20),target='summary'
  const pair={expected:[{count:1},{count:3}]},results=[{count:1},{count:2}]
  const mismatchKinds=[],differences=taskResultDifferences(pair.expected,results,false,mismatchKinds)
  const last={sessionId:'private_run',draftId,differences,mismatchKinds}
  const task={...last,profile:'private_profile',model:'private_model',casesSha256:hash,results,passed:false,loaded:[target]}
  const report={kind:'create-checks',draftId,components:[{id:target,type:'skill'}],generated:[],buildArgs:[],
    repair:{status:'interrupted',lastCompletedTask:task,history:[last]}}
  const summarize=r=>completedBeforeInterruption(r,pair,target,hash)
  const expected={draftId,casesSha256:hash,mode:'fixed',comparison:'different',differenceCount:1}
  assert.deepEqual(summarize(report),expected)
  assert.deepEqual(summarize({...report,draftId:'a-'+'2'.repeat(20)}),{...expected,earlierDraft:true})
  assert.equal(summarize({...report,repair:{status:'interrupted',history:[]}}),undefined)
  for(const change of [
    r=>r.repair.history.push(r.repair.history[0]),
    r=>r.repair.lastCompletedTask.casesSha256='a'.repeat(64),
    r=>r.repair.lastCompletedTask.sessionId='different',
    r=>r.repair.lastCompletedTask.results[1].count=3,
    r=>r.repair.lastCompletedTask.loaded=['unrelated'],
    r=>r.repair.history[0].differences=['results[0].count'],
    r=>r.taskCheck=task,
    r=>r.repair.status='passed',
    r=>r.generated.push({target}),
  ]){
    const changed=structuredClone(report)
    change(changed)
    assert.throws(()=>summarize(changed))
  }
  const matched={...last,action:'execute',differences:[],mismatchKinds:[]}
  const guided={...report,repair:{...report.repair,history:[matched],
    lastCompletedTask:{...task,...matched,results:pair.expected,passed:true}}}
  assert.deepEqual(summarize(guided),{...expected,comparison:'matched',differenceCount:0})
  assert.equal(guided.taskCheck,undefined)
})

test('pending rule review preserves the actual delivery without claiming a completed task',async()=>{
  const {pendingRuleReviewEvidence}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const h='a'.repeat(64)
  const pending={scopeSha256:h,receiptSha256:h,casesSha256:h,deliverySha256:h,sessionId:'actual-delivery',completedReviews:1}
  const report={kind:'create-checks',generated:[],buildArgs:[],repair:{status:'interrupted',history:[],pendingRuleReview:pending}}
  assert.deepEqual(pendingRuleReviewEvidence(report,h),pending)
  for(const edit of [
    r=>r.taskCheck={passed:true},
    r=>r.generated=[{}],
    r=>r.repair.pendingRuleReview.casesSha256='b'.repeat(64),
    r=>r.repair.pendingRuleReview.completedReviews=3,
    r=>r.repair.history=[{sessionId:pending.sessionId}]
  ]){
    const changed=structuredClone(report);edit(changed)
    assert.throws(()=>pendingRuleReviewEvidence(changed,h))
  }
})

test('upstream recovery queues the original caller without inheriting trust or dropping other failures',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const schema=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json')))
  const h='c'.repeat(64),other='d'.repeat(64)
  const make=(id,key)=>({id,entryId:'cli:user/added/'+key.repeat(24),status:'candidate',type:'cli'})
  const base=make('base','b'),caller=make('score','a'),side=make('side','e')
  const common={paperNumber:11,version:h,artifactVersion:h,reviewDigest:h,sourceSha256:h,initial:{}}
  const install={reportSha256:other,receiptSha256:h}
  const inspect=async(patch={},initial={},second=false)=>{
    const components=[base,caller,...(second?[side]:[])]
    const view={draft:{},components,outcomes:components.map(c=>({...c,version:h})),
      routingPlan:{items:[{id:'score',requires:second?['base','side']:['base']}]}}
    const facts=new Map(components.map(c=>[c.entryId,candidateFacts(view,c,null)]))
    const ledger={entries:components.map(c=>({...common,...c,targetId:c.id,...(c===caller?{initial}:
      c===base?{status:'formal',installation:install,...patch}:{})}))}
    const doc=await candidateObservations(ledger,facts)
    assert.equal(schema(doc),true,JSON.stringify(schema.errors))
    assert.equal(ledger.entries[1].status,'candidate')
    return doc.entries.find(r=>r.targetId==='score')
  }
  const restored=await inspect()
  assert.equal(restored.nextAction,'recheck-caller')
  assert.deepEqual(restored.recoveredDependencies,[base.entryId])
  assert.equal(restored.pendingDependencies,undefined)
  assert.equal(restored.basisReportSha256,null)
  for(const patch of [{artifactVersion:other},{paperNumber:10},{sourceSha256:other},{installation:{}},{installation:{reportSha256:h}}]){
    const row=await inspect(patch)
    assert.notEqual(row.nextAction,'recheck-caller')
    assert(!row.recoveredDependencies)
  }
  assert.equal((await inspect({artifactVersion:other})).nextAction,'verify-upstream')
  assert.equal((await inspect({}, {missingResourceRefs:['MODEL_PATH']})).nextAction,'configure-resource')
  assert.notEqual((await inspect({}, {reportSha256:other})).nextAction,'recheck-caller')
  assert.deepEqual((await inspect({}, {},true)).pendingDependencies,[side.entryId])
  for(const patch of [{recoveredDependencies:[]},{basisReportSha256:h},{nextAction:'verify-upstream'},
    {pendingDependencies:[base.entryId]},{missingResourceRefs:['MODEL_PATH']},{reasonCode:'unverified'}]){
    assert.equal(schema({schemaVersion:1,scope:'local-verification',entries:[{...restored,...patch}]}),false)
  }
})

test('a pending dependency cannot stand in for the caller’s own missing check',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {dependencyRecovery}=await import('../commands/create/component-status.ts')
  const h='c'.repeat(64)
  const base={id:'base',entryId:'cli:user/added/'+'b'.repeat(24),status:'candidate',type:'cli'}
  const common={paperNumber:11,version:h,reviewDigest:h,initial:{}}
  const inspect=async(type,test,initial={})=>{
    const caller={id:'score',entryId:type+':user/added/'+'a'.repeat(24),status:'candidate',type}
    const components=[base,caller]
    const view={draft:{},components,routingPlan:{items:[{id:'score',requires:['base']}]}}
    const facts=new Map(components.map(c=>[c.entryId,candidateFacts(view,c,null,c===caller?test:undefined)]))
    const ledger={entries:components.map(c=>({...common,...c,targetId:c.id,...(c===caller?{initial}:{})}))}
    const {entries}=await candidateObservations(ledger,facts)
    const row=entries[1]
    assert.deepEqual(row.pendingDependencies,[base.entryId])
    assert.deepEqual(row.pendingRootDependencies,[base.entryId])
    assert.doesNotMatch(JSON.stringify(row),/private_example/)
    return [row.reasonCode,row.nextAction,dependencyRecovery(entries).flatMap(p=>p.recheck)]
  }
  const task={mode:'task',error:'无法从原文核实任务预期。private_example'}
  const precheckGap={kind:'missingExecution',sourceRef:'paper:1',start:4,end:23,quoteSha256:h,gapDraftId:'a-'+'d'.repeat(20)}
  const stopped={...task,entryId:'skill:user/added/'+'a'.repeat(24),target:'score',precheckGap}
  assert.deepEqual(await inspect('skill',stopped),['unverified','review-entrypoint',[]])
  assert.deepEqual(await inspect('skill',{...stopped,error:'private_example',precheckGap:{...precheckGap,kind:'missingRule'}}),
    ['unverified','review-evidence',[]])
  for(const patch of [{target:'elsewhere'},{casesSha256:h},{taskPassed:false},
    {precheckGap:{...precheckGap,operation:'private_example'}},{precheckGap:{...precheckGap,sourceRef:'../paper'}}])
    await assert.rejects(inspect('skill',{...stopped,...patch}),/precheck/)
  assert.deepEqual(await inspect('skill',task),['oracle-unclear','review-evidence',[]])
  const notLoaded={mode:'task',error:'private_example',casesSha256:h,interruption:{kind:'skill-load',retryable:false,started:true}}
  assert.deepEqual(await inspect('skill',notLoaded),['unverified','review-load',[]])
  assert.deepEqual(await inspect('skill',{...notLoaded,interruption:{...notLoaded.interruption,kind:'skill-scope'}}),['unverified','review-entrypoint',[]])
  for(const patch of [{casesSha256:undefined},{taskPassed:true},{taskPassed:false},{sha256:h},
    {interruption:{...notLoaded.interruption,retryable:true}}])
    await assert.rejects(inspect('skill',{...notLoaded,...patch}),/unbound Skill execution failure/)
  assert.deepEqual(await inspect('skill',{mode:'task',error:'skill-load',casesSha256:h}),['assertion-mismatch','review-cases',[]])
  assert.deepEqual(await inspect('skill',{mode:'task',error:'private_example'}),['oracle-unclear','review-cases',[]])
  assert.deepEqual(await inspect('skill',{...task,casesSha256:h,taskPassed:false}),['assertion-mismatch','review-cases',[]])
  assert.deepEqual(await inspect('skill',task,{missingResourceRefs:['MODEL_PATH']}),['runtime-resource','configure-resource',[]])
  const plugin={mode:'plugin',error:'private_example'}
  assert.deepEqual(await inspect('dsh-plugin',plugin),['check-preparation','prepare-checks',[]])
  for(const [type,check] of [['skill',{mode:'task',taskPassed:true,casesSha256:h}],['dsh-plugin',{...plugin,sha256:h}],['cli',undefined]]){
    assert.deepEqual(await inspect(type,check),['dependency','verify-upstream',[type+':user/added/'+'a'.repeat(24)]])
  }
})

test('a pinned native command records an empty path value only against its observed source and version',async()=>{
  const {pythonAttempt,assertPythonAttempt}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const version='a'.repeat(64),entryId='cli:user/added/'+'c'.repeat(24),reportSha256='e'.repeat(64)
  const reason='source CLI smoke check failed: Traceback (most recent call last):   File "/private/settings.py", line 6, in f TypeError: expected str, bytes or os.PathLike object, not NoneType'
  const report={entryId,entryVersion:version,reason,kind:'dsh-med-user-entry-install-check',status:'failed',
    source:'github:example/package?bin=cmd#'+'1'.repeat(40),preconditionOnly:false}
  const observe=patch=>pythonAttempt({entryId,version,initial:{reportSha256}},{check:{entryId,check:{...report,reportSha256,...patch}}})
  const attempt={...observe({}),status:'failed'}
  assert.equal(attempt.startupError,'TypeError')
  assert.equal(attempt.startupCondition,'unset-path')
  assert.equal(attempt.location,undefined)
  assert.doesNotMatch(JSON.stringify(attempt),/private|settings|NoneType/)
  assertPythonAttempt({entryId,version,attempt},report)
  for(const x of [{source:'github:example/package#main'},{reason:'TypeError'},{entryVersion:'b'.repeat(64)},
    {entryId:'other'},{reportSha256:'x'}])assert.equal(observe(x).startupCondition,undefined)
  assert.throws(()=>assertPythonAttempt({entryId,version,attempt},{...report,reason:'TypeError'}),/changed/)
})

test('Python candidate and revision feedback bind modules, symbols and lock to the checked report',async()=>{
  const {pythonAttempt,assertPythonAttempt}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const version='e'.repeat(64),reportSha256='1'.repeat(64),entryId='cli:user/added/'+'a'.repeat(24)
  const lock='4'.repeat(64),missingPythonModules=['package_a','package_b.submodule']
  const failedImport={module:'package_c',symbol:'method'}
  const report={kind:'dsh-med-user-entry-install-check',status:'failed',entryId,entryVersion:version,
    reason:'Python adapter startup failed (ImportError, app/start.py#L8)。local secret must not escape',
    preconditionOnly:false,attemptedWheelLockSha256:lock,missingPythonModules,failedImport}
  const facts={project:{files:[{path:'app/start.py'}]},check:{check:{...report,reportSha256},failedImport,attemptedWheelLockSha256:lock}}
  const item={version,initial:{reportSha256,missingPythonModules}}
  const attempt={...pythonAttempt(item,facts),status:'failed'}
  assert.deepEqual(attempt.missingImports,missingPythonModules)
  assert.equal(attempt.location,'app/start.py#L8')
  assert.equal(attempt.startupError,'ImportError')
  assert.doesNotMatch(JSON.stringify(attempt),/secret/)
  const verify=patch=>assertPythonAttempt({entryId,version,attempt},{...report,...patch})
  verify({})
  for(const patch of [{entryId:'other'},{entryVersion:'other'},{attemptedWheelLockSha256:'other'},
    {status:'passed'},{preconditionOnly:true},{failedImport:undefined},{missingPythonModules:['other']},{reason:'other'}])
    assert.throws(()=>verify(patch))
  const rechecked=pythonAttempt({...item,recheck:{reportSha256:'3'.repeat(64)}},facts)
  assert.equal(rechecked.location,undefined)
  assert.equal(rechecked.missingImports,undefined)
  assert.equal(rechecked.failedImport,undefined)
  const details={...facts.check,entryId,pythonStartupFile:'app/settings.json',pythonSourceReview:true,actualRechecks:2}
  for (const patch of [{entryId:'other'},{check:{...details.check,entryId:'other'}},
    {check:{...details.check,entryVersion:'0'.repeat(64)}},{check:{...details.check,status:'passed'}},
    {check:{...details.check,reportSha256:'b'.repeat(64)}},{check:undefined}]) {
    const stale=pythonAttempt({...item,entryId},{...facts,check:{...details,...patch}})
    assert.deepEqual(stale.missingImports,missingPythonModules)
    for(const key of ['failedImport','startupFile','sourceReview','rechecks','lockSha256','startupError','location'])
      assert.equal(stale[key],undefined,key)
  }
})

test('a frozen Python project with a withheld dependency preserves its real failure and requires new source review',async t=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const {default:Ajv2020}=await import('ajv/dist/2020.js')
  const schema=new Ajv2020({strictSchema:false}).compile(JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json')))
  const hash=text=>createHash('sha256').update(text).digest('hex')
  const entry='main.py',helper='lib/setup.py',revision='1'.repeat(40),version='a'.repeat(64)
  const entryId='cli:user/added/'+'b'.repeat(24),component={id:'caller',entryId,type:'cli'}
  const initial={reportSha256:'2'.repeat(64)}
  const item={paperNumber:4,entryId,type:'cli',targetId:'caller',status:'candidate',version,reviewDigest:'c'.repeat(64),initial}
  const check={...initial,status:'failed',entryVersion:version,reason:'Python adapter startup failed (OSError, main.py#L5)'}
  const example='test'.repeat(7),held='client(api_key="'+example+'")',clear='client(api_key=provided)'
  const dir=mkdtempSync(join(tmpdir(),'source-restriction-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const inspect=async(body,previous,corrupt=false)=>{
    const main='from lib import setup'
    const project={entry,files:[{path:entry,sha256:hash(main)},{path:helper,sha256:hash(body)}],missing:[]}
    const sources={[helper]:corrupt?body+' ':body,'unrelated.py':held}
    const probe={revision,samples:{[entry]:main},pythonProjects:{sources,projects:{[entry]:project}}}
    const draft={paper:{linkedProbes:[probe]},localInventory:{installationChecks:[{entryId,check}]}}
    const facts=candidateFacts({draft,components:[component]},component,{pythonProject:project})
    if(body===held)assert.equal(facts.inspectSource,undefined)
    const doc=await candidateObservations({entries:[item]},new Map([[entryId,facts]]),previous,!!previous)
    assert(schema(doc),JSON.stringify(schema.errors))
    assert(!JSON.stringify(doc).includes(example))
    return doc
  }
  const doc=await inspect(held),[row]=doc.entries
  assert.equal(row.reasonCode,'python-startup')
  assert.equal(row.attempt.location,'main.py#L5')
  assert.equal(row.nextAction,'review-source')
  assert.deepEqual(row.sourceRestriction,{reason:'possible-embedded-credential',repositoryRevision:revision,sourceSha256:[hash(held)]})
  for(const patch of [{type:'skill'},{nextAction:'review-startup'},
    ...[{sourceSha256:[]},{sourceSha256:[hash(held),hash(held)]},{sourceSha256:['unknown']},{repositoryRevision:'main'},
      {value:example}].map(p=>({sourceRestriction:{...row.sourceRestriction,...p}}))])
    assert(!schema({...doc,entries:[{...row,...patch}]}))
  const previous=join(dir,'prior.json')
  writeFileSync(previous,JSON.stringify(doc))
  const [sibling]=(await inspect(clear,previous)).entries
  assert(!sibling.sourceRestriction)
  assert.equal(sibling.nextAction,'review-startup')
  await assert.rejects(inspect(clear,undefined,true),/does not match the frozen project/)
})

test('Python startup locations only identify a checked source line from the same installation',async()=>{
  const {pythonStartupLocation,candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const reason='Python adapter startup failed (app/config.py#L158)。Read-only file system: /private/tmp'
  assert.equal(pythonStartupLocation(reason),'app/config.py#L158')
  assert.equal(pythonStartupLocation('Python adapter startup failed (OSError, code.py#L5)'),'code.py#L5')
  for (const bad of ['/tmp/file.py#L5','../other.py#L1','ok/../../secret.py#L1','a.py#L0','app.py','a.py#L-1',
    'PrivateError, name.py#L3','ok.py#L1 secret','x'.repeat(401)+'.py#L2']) {
    assert.equal(pythonStartupLocation(reason.replace('app/config.py#L158',bad)),undefined)
  }
  const h='a'.repeat(64),entryId='cli:user/added/'+'b'.repeat(24),component={id:'main',entryId}
  const check={status:'failed',entryVersion:h,reportSha256:h,reason}
  const view={draft:{localInventory:{installationChecks:[{entryId,check}]}},components:[component]}
  const ledger={entries:[{entryId,version:h,reviewDigest:h,initial:{reportSha256:h},paperNumber:1,type:'cli',status:'candidate',targetId:'main'}]}
  const location=async path=>{
    const facts=candidateFacts(view,component,{pythonProject:{files:[{path}],missing:[]}})
    const {entries}=await candidateObservations(ledger,new Map([[entryId,facts]]))
    return entries[0].attempt.location
  }
  assert.equal(await location('app/config.py'),'app/config.py#L158')
  assert.equal(await location('app/other.py'),undefined)
  check.reportSha256='c'.repeat(64)
  assert.equal(await location('app/config.py'),undefined)
})

test('Python observations distinguish absent case designs, execution failures and actual dependency issues',async()=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const h='a'.repeat(64),entryId='cli:user/added/'+'a'.repeat(24),component={id:'sum',entryId}
  const view={draft:{},components:[component]}
  const inspect=async(result,initial={})=>{
    const test={mode:'python',...(result?{sha256:h}:{error:'unavailable'})}
    const facts=candidateFacts(view,component,{pythonCheck:result},test)
    const ledger={entries:[{entryId,version:h,reviewDigest:h,initial,paperNumber:10,type:'cli',status:'candidate',targetId:'sum'}]}
    const [row]=(await candidateObservations(ledger,new Map([[entryId,facts]]))).entries
    return [row.reasonCode,row.nextAction]
  }
  const failed={passed:false,cases:[{passed:false,actualSha256:h}]}
  assert.deepEqual(await inspect(),['unverified','review-cases'])
  assert.deepEqual(await inspect(failed),['assertion-mismatch','review-checks'])
  assert.deepEqual(await inspect({passed:false,cases:[{passed:false}]}),['unverified','review-checks'])
  assert.deepEqual(await inspect(failed,{reportSha256:h,missingPythonModules:['math_demo']}),['python-modules','review-lock'])
  const detail={status:'failed',entryVersion:h,reportSha256:h,reason:'Python adapter startup failed (ModuleResolutionError, script.py)'}
  view.draft.localInventory={installationChecks:[{entryId,check:detail}]}
  assert.deepEqual(await inspect(failed,{reportSha256:h}),['source-root','review-source'])
  view.draft.localInventory.installationChecks[0].check={...detail,reason:'Python adapter startup failed (ValidationError, config.py#L3)'}
  assert.deepEqual(await inspect(failed,{reportSha256:h}),['python-startup','review-startup'])
  for (const mismatch of [{reportSha256:'d'.repeat(64)},{entryVersion:'d'.repeat(64)},{status:'passed'},
      {reason:'Python adapter startup failed (SensitiveLabelError, private.py)'}]) {
    view.draft.localInventory.installationChecks[0].check={...detail,...mismatch}
    assert.deepEqual(await inspect(failed,{reportSha256:h}),['assertion-mismatch','review-checks'])
  }
})

test('candidate observations bind frozen cases, version, source and previous report without promoting a target',async t=>{
  const {candidateFacts,candidateObservations}=await import('../../docs/examples/metaharness/paper-candidates.mjs')
  const h=x=>createHash('sha256').update(x).digest('hex')
  const path=join(scratch(t),'checks.json')
  const component={id:'test',entryId:'skill:user/added/'+'a'.repeat(24)}
  const view={draft:{},components:[]}
  const id=component.entryId
  const base={entryId:id,version:h('entry'),reviewDigest:h('review'),basisReportSha256:h('report')}
  const given={...base,cases:{sha256:h('cases'),audit:'consistent',replay:{blind:true,confirmation:true}}}
  const facts=candidateFacts(view,component,{},{
    mode:'task',taskPassed:false,casesSha256:h('cases'),differences:['results[0].count','non-public detail'],mismatchKinds:['type','value'],
  })
  const ledger={entries:[{...base,initial:{reportSha256:h('report')},paperNumber:11,type:'skill',status:'candidate',targetId:'test'}]}
  const contexts=new Map([[id,facts]])
  const test=(entries,prior=false)=>{
    writeFileSync(path,JSON.stringify({schemaVersion:1,scope:'local-verification',entries}))
    return candidateObservations(ledger,contexts,path,prior)
  }
  const evidence=await test([given])
  assert.equal(evidence.entries[0].nextAction,'review-checks')
  assert.deepEqual(evidence.entries[0].cases.mismatches,[{path:'results[0].count',kind:'type'}])
  assert.equal(ledger.entries[0].status,'candidate')
  assert.equal(evidence.entries[0].installation,undefined)
  assert.deepEqual(await test(evidence.entries,true),evidence)
  facts.required=[{entryId:'upstream',status:'candidate'}]
  assert.equal((await test([])).entries[0].nextAction,'review-cases')
  assert.equal((await test([given])).entries[0].nextAction,'verify-upstream')
  facts.required=[]
  const replay={blind:true,confirmation:false,rechecks:1,mismatches:[{path:'results[1].count',kind:'value'}]}
  const fresh={...given,cases:{...given.cases,replay}}
  const current=(await test([fresh])).entries[0]
  assert.equal(current.nextAction,'review-skill')
  assert.deepEqual(current.cases.replay,replay)
  const inconclusive={...fresh,cases:{...fresh.cases,audit:'unresolved',issues:['inputIssue','unavailable']}}
  const pending=(await test([inconclusive])).entries[0]
  assert.equal(pending.nextAction,'review-cases')
  assert.deepEqual(pending.cases.issues,inconclusive.cases.issues)
  const reports=[{count:'conflicting-input'},{count:'missing-input'}]
  const marked={...inconclusive,cases:{...inconclusive.cases,inputIssues:reports}}
  const observed=await test([marked])
  assert.deepEqual(observed.entries[0].cases.inputIssues,reports)
  assert.deepEqual(await test(observed.entries,true),observed)
  for(const inputIssues of [[],[{}],[{'not a field':'empty-field'}],[{count:'private text'}],[...reports,...reports]])
    await assert.rejects(test([{...marked,cases:{...marked.cases,inputIssues}}]),/invalid input issue/)
  await assert.rejects(test([{...marked,cases:{...marked.cases,issues:['precision']}}]),/invalid input issue/)
  const {probeIssueCodes}=await import('../commands/create/paper2plugin/route-skill.ts')
  const {auditIssues}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const schema=JSON.parse(readFileSync('docs/schemas/paper-candidate-observations.schema.json'))
  assert.deepEqual(schema.$defs.cases.properties.inputIssues.items.additionalProperties.enum,probeIssueCodes)
  assert.deepEqual(new Set(schema.$defs.cases.properties.issues.items.enum),new Set(Object.keys(auditIssues)))
  for (const issues of [[],['__proto__'],['raw explanation'],['invalid','invalid']])
    await assert.rejects(test([{...fresh,cases:{...inconclusive.cases,issues}}]),/audit issues/)
  await assert.rejects(test([{...fresh,cases:{...inconclusive.cases,audit:'consistent'}}]),/audit issues/)
  facts.cases.issues=['unavailable'];facts.cases.audit='unresolved'
  assert.equal((await test([fresh])).entries[0].cases.issues,undefined)
  delete facts.cases.issues;delete facts.cases.audit
  assert.deepEqual(current.cases.mismatches,evidence.entries[0].cases.mismatches)
  await assert.rejects(test([{...fresh,cases:{...fresh.cases,replay:{...replay,confirmation:true}}}]),/case confirmation/)
  for (const key of ['entryId','version','basisReportSha256','reviewDigest']) {
    const altered={...given,[key]:h('other')}
    await assert.rejects(test([altered]),/version and report/)
    assert(!('replay' in (await test([altered],true)).entries[0].cases))
  }
  await assert.rejects(test([given,given]),/duplicate/)
  await assert.rejects(test([{...given,cases:{...given.cases,sha256:h('other')}}]),/frozen inputs/)
  await assert.rejects(test([{...given,cases:{...given.cases,audit:'disputed'}}]),/case confirmation/)
  await assert.rejects(test([{...given,rescan:{revision:'0'.repeat(40)}}]),/frozen Python project/)
  assert.equal((await test([])).entries[0].reasonCode,'assertion-mismatch')
})

test('reviewed wheel manifests combine without ordering, ambiguity or filesystem discovery',async t=>{
  const {reviewedWheelIndex}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const root=scratch(t)
  const make=(project,letter)=>{
    const filename=project+'-2.0-py3-none-any.whl'
    return {filename,sha256:letter.repeat(64),bytes:5,
      url:'https://files.pythonhosted.org/packages/ab/cd/'+letter.repeat(60)+'/'+filename}
  }
  const [a,b]=['first','second'].map(name=>join(root,name+'.json'))
  const first=make('reviewed','a'),other=make('extra','b')
  const save=(path,wheels)=>writeFileSync(path,JSON.stringify({schemaVersion:1,wheels}))
  save(a,[first]);save(b,[first,other])
  const merged=await reviewedWheelIndex([b,a,a])
  assert.equal(merged.sources.size,2)
  assert.deepEqual(merged,await reviewedWheelIndex([a,b]))
  assert.equal((await reviewedWheelIndex(a)).sources.size,1)
  await assert.rejects(reviewedWheelIndex([]),/expected a reviewed/)
  for(const patch of [{sha256:'c'.repeat(64)},{bytes:6},{imports:['extra']},{url:make('reviewed','f').url}]){
    save(b,[{...first,...patch}])
    await assert.rejects(reviewedWheelIndex([a,b]),/conflicting reviewed wheel source/)
  }
  save(b,[other,other])
  await assert.rejects(reviewedWheelIndex([a,b]),/duplicate recorded wheel/)
  if(process.platform!=='win32'){
    const link=join(root,'alias.json')
    symlinkSync(a,link)
    await assert.rejects(reviewedWheelIndex([a,link]))
  }
})

test('failed trials retain their exact metadata outside the installation list and verify the underlying report',async t=>{
  const {paperResourceFiles}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const dir=scratch(t),folder=join(dir,'pinned_deps'),reports=join(dir,'reports')
  mkdirSync(folder)
  mkdirSync(reports)
  const hash=data=>createHash('sha256').update(data).digest('hex')
  const filename='checked_lib-1.0-py3-none-any.whl'
  const sha256=hash('file')
  const lock=sha256+'  wheels/'+filename+'\n', lockSha256=hash(lock)
  const path=join(folder,lockSha256+'.txt')
  writeFileSync(path,lock)
  const url='https://files.pythonhosted.org/packages/ab/cd/'+'c'.repeat(60)+'/'+filename
  const source={filename,url,sha256,bytes:4,imports:['checked_lib']}
  writeFileSync(join(folder,'wheel-sources.json'),JSON.stringify({schemaVersion:1,wheels:[source]}))
  const meta={entryId:'cli:user/added/'+'c'.repeat(24),version:hash('version'),reviewDigest:hash('review'),
    type:'cli',targetId:'demo',paperNumber:1}
  const report=JSON.stringify({kind:'dsh-med-user-entry-install-check',preconditionOnly:false,status:'failed',
    entryId:meta.entryId,entryVersion:meta.version,attemptedWheelLockSha256:lockSha256,missingPythonModules:['other_lib']})
  const reportSha256=hash(report),file=join(reports,reportSha256+'.json')
  writeFileSync(file,report)
  const attempt={reportSha256,lockSha256,status:'failed',missingImports:['other_lib']}
  const row={...meta,attempt,basisReportSha256:hash('original'),reasonCode:'python-modules',nextAction:'review-lock'}
  const candidates={schemaVersion:1,scope:'local-verification',entries:[row]}
  const ledger={current:{formal:0},entries:[{...meta,status:'candidate'}],wheelLocks:{}}
  const collect=()=>paperResourceFiles(ledger,new Map(),undefined,undefined,candidates,{root:dir,verify:true})
  const files=await collect()
  assert.equal(files.get('observations/pinned_deps/'+lockSha256+'.txt'),lock)
  const extra=join(dir,'other.json'),unused='unused-1.0-py3-none-any.whl'
  writeFileSync(extra,JSON.stringify({schemaVersion:1,wheels:[{...source,filename:unused,url:url.replace(filename,unused)}]}))
  const combined=await paperResourceFiles(ledger,new Map(),undefined,undefined,candidates,
    {root:dir,verify:true,sources:[extra,join(folder,'wheel-sources.json')]})
  assert.deepEqual(combined,files)
  assert.deepEqual(JSON.parse(files.get('observations/pinned_deps/wheel-sources.json')).wheels,
    [{...source,project:'checked-lib',version:'1.0',indexUrl:'https://pypi.org/simple/',wheelTag:'py3-none-any'}])
  assert.equal(files.get('observations/requirements/'+lockSha256+'.txt'),'checked-lib==1.0 --hash=sha256:'+sha256+'\n')
  assert.deepEqual(JSON.parse(files.get('policies/entry-qa-policy.json')).records,{})
  assert(![...files.keys()].some(k=>k.startsWith('install/')))
  const alternate={entryId:'cli:user/added/'+'a'.repeat(24),version:hash('separate')}
  const failed=JSON.stringify({...JSON.parse(report),entryId:alternate.entryId,entryVersion:alternate.version,
    missingPythonModules:undefined,pythonStartupFile:'config/rules.yml',reason:'Python adapter startup failed (FileNotFoundError, src/read.py#L8)'})
  const another=hash(failed)
  writeFileSync(join(reports,another+'.json'),failed)
  const rescan=row.rescan={revision:'0'.repeat(40),fileCount:3,remainingMissing:0,failedCheck:{
    ...alternate,attempt:{reportSha256:another,status:'failed',lockSha256,startupFile:'config/rules.yml'}}}
  assert.deepEqual(JSON.parse((await collect()).get('policies/entry-qa-policy.json')).records,{})
  rescan.failedCheck.attempt.startupFile='config/different.yml'
  await assert.rejects(collect(),/supplementary observation changed/)
  rescan.failedCheck.attempt.startupFile='config/rules.yml'
  rescan.failedCheck.attempt.location='src/read.py#L9'
  await assert.rejects(collect(),/supplementary startup location changed/)
  rescan.failedCheck.attempt.location='src/read.py#L8'
  rescan.failedCheck.attempt.startupError='OSError'
  await assert.rejects(collect(),/supplementary startup error changed/)
  rescan.failedCheck.attempt.startupError='FileNotFoundError'
  await collect()
  rescan.failedCheck.version=meta.version
  await assert.rejects(collect(),/separate candidate/)
  delete row.rescan
  attempt.missingImports=['replacement']
  await assert.rejects(collect(),/supplementary observation changed/)
  attempt.missingImports=['other_lib']
  attempt.lockSha256=hash('different')
  await assert.rejects(collect(),/supplementary report identity changed/)
  attempt.lockSha256=lockSha256
  writeFileSync(path,lock.replace('1.0','2.0'))
  await assert.rejects(collect(),/observation lock changed/)
  writeFileSync(file,'{}')
  await assert.rejects(collect(),/supplementary report changed/)
})

test('the staged paper records cover each accepted version once and only reference successful dependency locks',async()=>{
  const {Ajv2020}=await import('ajv/dist/2020.js')
  const {wheelLock,wheelHashes}=await import('../commands/create/python-wheels.ts')
  const root=resolve('tests/paper2component/domain_resources')
  const file=path=>readFileSync(join(root,path),'utf8')
  const json=path=>JSON.parse(file(path))
  const ajv=new Ajv2020({strict:false,validateFormats:false,ownProperties:true})
  const evidence=json('../../../docs/schemas/paper-install.schema.json')
  ajv.addSchema(evidence)
  const valid=ajv.compile({$ref:evidence.$id+'#/$defs/handoff'})
  const validSources=ajv.compile(json('../../../docs/schemas/paper-wheel-sources.schema.json'))
  const ledger=json('paper-components.json'),qa=json('policies/entry-qa-policy.json')
  assert.ok(ajv.validate(json('../../../docs/schemas/entry-qa-policy.schema.json'),qa),ajv.errorsText())
  const {records}=parseEntryQaPolicy(qa)
  const remaining=new Map(ledger.entries.filter(e=>e.status==='formal').map(e=>[e.entryId,e]))
  assert.equal(remaining.size,ledger.current.formal)
  const {catalogView,runtimeArchive}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const ids=new Set(),locks=new Set(),runtimes=new Set()
  const byFile=new Map([...remaining.values()].map(r=>[r.distribution.file,r]))
  assert.equal(byFile.size,remaining.size)
  const files=['paper-components.json','policies/entry-qa-policy.json']
  for (const name of readdirSync(join(root,'install/specs'))) {
    const path='install/specs/'+name
    files.push(path)
    const doc=yaml(file(path),{maxAliasCount:0})
    const selected=byFile.get(path)
    assert.equal(selected.distribution.sha256,createHash('sha256').update(file(path)).digest('hex'))
    assert.deepEqual(Object.keys(doc),['schema_version','type','name','description','source','install','verification'])
    const spec=catalogView(doc,selected)
    assert.ok(valid(spec),ajv.errorsText(valid.errors))
    const {entry,qaIdentity}=spec, row=remaining.get(entry.entryId)
    const {replay}=selected.distribution
    if (replay) {
      assert.equal(doc.verification.runtime_tested,true)
      assert.deepEqual(doc.verification.tested_platforms,[replay.platform])
      assert.notEqual(replay.reportSha256,entry.config.reportSha256)
      assert.notEqual(replay.receiptSha256,entry.config.receiptSha256)
    }
    if (spec.runtimeLockSha256) {
      assert.equal(replay.runtimeLockSha256,spec.runtimeLockSha256)
      await runtimeArchive(join(root,'install/pinned_deps'),spec.runtimeLockSha256,
        entry.config.pythonRuntime ?? spec.supplementaryRuntime?.pythonRuntime)
      runtimes.add(spec.runtimeLockSha256)
    }
    assert(row && remaining.delete(entry.entryId) && !ids.has(qaIdentity))
    ids.add(qaIdentity)
    assert.equal(spec.graphDigest,(row.recheck ?? row.initial).graphDigest)
    for(const key of ['paperNumber','sourceSha256','reviewDigest','draftId']) assert.equal(spec[key],row[key])
    assert.deepEqual(entry,{entryId:row.entryId,version:row.version,targetId:row.targetId,type:row.type,config:row.installation})
    const {reuse,source}=spec
    assert.equal(reuse.inputs.entry,'entries/'+entry.version+'.json')
    assert.equal(reuse.inputs.checks,entry.config.checksSha256 &&
      'checks/'+entry.config.checksSha256+(reuse.kind==='github-python'?'.json':'.mjs'))
    if (entry.type==='cli') {
      assert.equal(reuse.revisionUrl,source.repository+'/tree/'+source.revision)
      assert.equal(reuse.kind,entry.config.source.startsWith('github:')?'github-command':'github-python')
      assert.equal(reuse.sourceFiles.length,new Set(reuse.sourceFiles.map(f=>f.path)).size)
      for (const f of reuse.sourceFiles) {
        assert.equal(f.url,source.repository.replace('github.com','raw.githubusercontent.com')+
          '/'+source.revision+'/'+f.path.split('/').map(encodeURIComponent).join('/'))
      }
      if (reuse.kind==='github-python') {
        assert(reuse.sourceFiles.some(f=>f.path===reuse.entryPath))
        assert(entry.config.pythonRuntime ?? spec.supplementaryRuntime?.pythonRuntime)
      }
    } else assert.deepEqual(reuse,{kind:'generated',inputs:reuse.inputs})
    const digest=entry.config.wheelLockSha256
    assert.equal(reuse.wheelLock,digest && 'install/pinned_deps/'+digest+'.txt')
    assert.equal(reuse.wheelSources,digest && 'install/pinned_deps/wheel-sources.json')
    assert.equal(reuse.requirements,digest && 'install/requirements/'+digest+'.txt')
    assert(!/(?:\/(?:home|tmp|mnt|Users)\/|file:\/\/|https?:\/\/[^/\s]+@)/.test(file(path)))
    const record=records[qaIdentity]
    assert(record?.eligible && record.evidenceSha256===entry.config.receiptSha256)
    assert.equal(entryQaOutcome(record),'verified')
    if(entry.config.wheelLockSha256) locks.add(entry.config.wheelLockSha256)
  }
  assert.equal(remaining.size,0)
  assert.equal(ids.size,Object.values(records).filter(q=>q.eligible).length)
  const {readWheelSources,recordedWheel}=await import('../commands/create/python-wheel-sources.ts')
  const candidates=json('observations/candidates.json')
  files.push('observations/candidates.json')
  assert.ok(ajv.validate(json('../../../docs/schemas/paper-candidate-observations.schema.json'),candidates),ajv.errorsText())
  const pending=new Map(ledger.entries.filter(r=>r.status==='candidate').map(r=>[r.entryId,r]))
  assert.equal(pending.size,ledger.current.candidate)
  const extra=new Set(),admitted=new Set(ledger.entries.map(e=>e.entryId))
  for (const fact of candidates.entries) {
    const row=pending.get(fact.entryId)
    assert(row && pending.delete(row.entryId))
    for (const key of ['version','reviewDigest','targetId','paperNumber','type']) assert.equal(fact[key],row[key])
    assert.equal(fact.basisReportSha256,(row.recheck ?? row.initial).reportSha256 ?? null)
    assert.equal(row.installation,undefined)
    if (fact.basisReportSha256 || fact.preconditionSha256) {
      assert(fact.qaIdentity && !ids.has(fact.qaIdentity))
      const qa=records[fact.qaIdentity]
      assert.equal(qa.eligible,false)
      const latest=row.recheck ?? row.initial
      assert.equal(qa.evidenceSha256,latest.installationStatus==='formal'?latest.graphDigest:fact.basisReportSha256 ?? fact.preconditionSha256)
      ids.add(fact.qaIdentity)
    } else assert.equal(fact.qaIdentity,undefined)
    const tried=fact.attempt?.lockSha256
    if (tried && fact.attempt.status && !locks.has(tried)) extra.add(tried)
    const preview=fact.rescan?.preview ?? fact.rescan?.proposedScript
    if (preview) {
      assert(!admitted.has(preview.entryId))
      assert.notEqual(preview.version,fact.version)
      if (preview.checks) {
        assert.notEqual(preview.checks[0].reportSha256,preview.checks[1].reportSha256)
        assert.notEqual(preview.checks[0].receiptSha256,preview.checks[1].receiptSha256)
      }
      if (preview.wheelLockSha256 && !locks.has(preview.wheelLockSha256)) extra.add(preview.wheelLockSha256)
    }
    if (fact.nextAction==='review-checks') assert(fact.cases.replay.confirmation && fact.cases.audit==='consistent')
  }
  assert.equal(pending.size,0)
  assert.equal(ids.size,Object.keys(records).length)
  for (const digest of runtimes) files.push('install/pinned_deps/'+digest+'.json')
  for (const [dir,keys] of [['install',locks],['observations',extra]]) {
    const folder=dir+'/pinned_deps/'
    if (!keys.size) continue
    const registry=folder+'wheel-sources.json'
    const sources=await readWheelSources(join(root,registry)),used=new Set()
    assert.ok(validSources(json(registry)),ajv.errorsText(validSources.errors))
    assert.deepEqual([...sources.values()],json(registry).wheels)
    files.push(registry)
    assert.equal(keys.size+1+(dir==='install'?runtimes.size:0),readdirSync(join(root,folder)).length)
    assert.equal(keys.size,readdirSync(join(root,dir,'requirements')).length)
    for (const digest of keys) {
      const path=folder+digest+'.txt'
      files.push(path)
      const lock=await wheelLock(join(root,path))
      assert.equal(lock.digest,digest)
      if (dir==='install') assert.deepEqual(wheelHashes(lock),ledger.wheelLocks[digest])
      const requirements=dir+'/requirements/'+digest+'.txt'
      files.push(requirements)
      const lines=file(requirements).trimEnd().split('\n')
      assert.equal(lines.length,lock.wheels.length)
      for (const [i,wheel] of lock.wheels.entries()) {
        const source=recordedWheel(sources,wheel)
        used.add(source.filename.toLowerCase())
        assert(Array.isArray(source.imports))
        const spec=source.indexUrl==='https://pypi.org/simple/' ? '=='+source.version : ' @ '+source.url
        assert.equal(lines[i],source.project+spec+' --hash=sha256:'+wheel.sha256)
      }
    }
    assert.deepEqual(used,new Set(sources.keys()))
  }
  assert.equal(file('SHA256SUMS'),files.sort().map(path=>createHash('sha256').update(file(path)).digest('hex')+'  '+path+'\n').join(''))
})

test('a proposed paper oracle requires agreement on both complete rows before it can be frozen',async()=>{
  const {corroborateCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const fields={rate:'number',code:'string'}, inputs=['one','two']
  const baseline=[{rate:14,code:'sample-A'},{rate:17,code:'sample-B'}]
  const initial=paperCaseAssertions({fields,expected:baseline},inputs)
  const corrected=[{rate:15,code:'sample-A'},{rate:18,code:'sample-B'}]
  const prompts=[]
  async function run(...replies){
    return corroborateCases('source evidence',initial,inputs,async (prompt,parse)=>{
      assert.doesNotMatch(prompt,/sample-A|sample-B|\b14\b|\b17\b/)
      prompts.push(prompt)
      const reply=replies.shift()
      return parse(reply.expected && prompt.includes('"order":"reverse"') ? {...reply,expected:[...reply.expected].reverse()} : reply)
    })
  }
  assert.deepEqual(await run({expected:baseline}),{status:'consistent',cases:initial,computations:1})
  const fixed=await run({expected:corrected},{expected:corrected})
  assert.equal(fixed.status,'corrected')
  assert.equal(fixed.cases.input,initial.input)
  assert.deepEqual(fixed.cases.expected,corrected)
  assert.deepEqual(fixed.disputed,['rate'])
  const imprecise=[{...corrected[0],rate:corrected[0].rate+1e-12},corrected[1]]
  assert.deepEqual((await run({expected:corrected},{expected:imprecise})).issues,['precision'])
  assert.ok(prompts.at(-1).includes('<disagreement>'))
  assert.deepEqual(initial.expected,baseline)
  assert.equal((await run({expected:corrected},{expected:baseline})).status,'consistent')
  for(const third of [{expected:[baseline[0],corrected[1]]},{unavailable:'indeterminate'}]){
    const result=await run({expected:corrected},third)
    assert.equal(result.status,'unresolved')
    assert.ok(!result.cases)
  }
  await assert.rejects(run({expected:[{rate:5},{rate:8}]}),/code/)
  await assert.rejects(run({fields,expected:corrected}))
  const invalid=await corroborateCases('review',initial,inputs,async (_,parse)=>parse({expected:[{},{}]},true))
  assert.equal(invalid.status,'unresolved')
  assert.equal(invalid.cases,undefined)
})

test('runtime archives bind the exact platform, source, package and content digest',async t=>{
  const {runtimeArchive}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const dir=scratch(t),runtime='3.10.12-linux-x86_64'
  const filename='python3.10_3.10.12-1_amd64.deb'
  const pkg={kind:'deb',package:'python3.10',version:'3.10.12-1',filename,bytes:123,sha256:'a'.repeat(64),
    url:'https://archive.ubuntu.com/ubuntu/pool/main/p/python3.10/'+filename}
  const save=archives=>{
    const bytes=JSON.stringify({schemaVersion:1,policy:'python-3.10.12-ubuntu',archives})
    const digest=createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(dir,digest+'.json'),bytes)
    return digest
  }
  const digest=save([pkg])
  assert.deepEqual(JSON.parse(await runtimeArchive(dir,digest,runtime)).archives,[pkg])
  await assert.rejects(runtimeArchive(dir,digest,'3.12.3-linux-x86_64'),/invalid runtime archive lock/)
  await assert.rejects(runtimeArchive(dir,digest,'3.10.12-linux-arm64'),/invalid runtime lock scope/)
  for(const archives of [[pkg,pkg],[{...pkg,url:pkg.url+'?token=redacted'}],
    [{...pkg,url:pkg.url.replace('archive.ubuntu.com','example.org')}],[{...pkg,package:'other'}]])
    await assert.rejects(runtimeArchive(dir,save(archives),runtime),/runtime package coordinate/)
  writeFileSync(join(dir,digest+'.json'),'{}')
  await assert.rejects(runtimeArchive(dir,digest,runtime),/lock changed/)
})

for(const [table,labels,read] of [
  ['lib/labels.json','{"example":1}','classes = json.load(open(pathlib.Path(__file__).parent / "labels.json"))'],
  ['lib/version','1.2.3.dev\n','__version__ = (pathlib.Path(__file__).parent / "version").read_text().strip()'],
  ['lib/VERSION.txt','1.2.0','VERSION = (pathlib.Path(__file__).parent / "VERSION.txt").read_text()'],
])test('portable Python projects reproduce pinned metadata from '+table,async t=>{
  const {normalizeUserEntry}=await import('../core/catalog/user-inventory.ts')
  const {pythonArtifact,pythonSource}=await import('../commands/create/generated-python-install.ts')
  const {preparePaperInput,verifyPythonHandoff,writePaperInputs}=await import('../../docs/examples/metaharness/paper-reuse.mjs')
  const {reusePlan}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const w=scratch(t),inputs=join(w,'shared'),repo=join(w,'checkout')
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const source={repository:'https://github.com/example/test',revision:'7'.repeat(40)}
  const code='import json, pathlib\n'+read+'\ndef size():\n    return 1\n'
  const entry='lib/size.py',name='demo-size'
  const hashes={[entry]:hash(code),[table]:hash(labels)}
  const project={root:'lib',entry,missing:[],files:Object.entries(hashes).map(([path,sha256])=>({path,sha256}))}
  const data={...source,bin:name,directory:'lib',python:{name:'size',path:'size.py',sha256:hash(code),parameters:[]},project}
  const row=normalizeUserEntry({entry:{type:'cli',stable_id:'paper-python:labels',source,name,description:'Measure size'},
    materials:[{source:'paper.json',content:JSON.stringify(data)},{source:'source.py',content:code},
      {source:'python-modules.json',content:JSON.stringify({[table]:labels},null,2)}]},'paper')
  const config={source:pythonSource(pythonArtifact(row)),requires:[],bindings:[],requiredEnvRefs:[],
    receiptSha256:hash('saved'),reportSha256:hash('report')}
  const spec={schemaVersion:1,scope:'local-verification',paperNumber:7,sourceSha256:hash('source'),draftId:'a-'+'1'.repeat(20),
    reviewDigest:hash('draft'),graphDigest:hash('plan'),qaIdentity:entryQaIdentity(row.entry),source,
    entry:{entryId:row.id,version:row.version,targetId:'size',type:'cli',config}}
  spec.reuse=reusePlan(spec,hashes,entry,false)
  mkdirSync(join(repo,'lib'),{recursive:true})
  await writePaperInputs(spec,row,inputs)
  writeFileSync(join(repo,entry),code)
  writeFileSync(join(repo,table),labels)
  const receipt=JSON.parse(readFileSync(join(inputs,spec.reuse.inputs.entry),'utf8'))
  await verifyPythonHandoff(spec,receipt,repo)
  assert.equal(receipt.materials.length,1)
  const drift=structuredClone(spec)
  drift.entry.config.source=drift.entry.config.source.split('@')[0]+'@'+'3'.repeat(64)
  await assert.rejects(verifyPythonHandoff(drift,receipt,repo),/differs from verified installation/)
  assert.deepEqual((await preparePaperInput(spec,inputs,repo)).row,row)
  const fetched=[]
  assert.deepEqual((await preparePaperInput(spec,inputs,async url=>{
    fetched.push(String(url))
    return new Response(String(url).endsWith(table)?labels:code)
  })).row,row)
  assert.deepEqual(fetched,spec.reuse.sourceFiles.map(f=>f.url))
  const duplicate=structuredClone(spec)
  duplicate.reuse.sourceFiles[1]=duplicate.reuse.sourceFiles[0]
  await assert.rejects(preparePaperInput(duplicate,inputs,()=>assert.fail('duplicate source must not be fetched')),/invalid paper installation spec/)
  if(!table.endsWith('.json'))await assert.rejects(preparePaperInput(spec,inputs,
    async url=>new Response(String(url).endsWith(table)?'1'.repeat(97):code)),/source file changed/)
  writeFileSync(join(repo,table),'{"changed":1}')
  await assert.rejects(preparePaperInput(spec,inputs,repo),/source file changed/)
  const bad=structuredClone(spec)
  bad.reuse=reusePlan(spec,{[entry]:hash(code),'lib/settings.json':hash(labels)},entry,false)
  await assert.rejects(preparePaperInput(bad,inputs,()=>assert.fail('unreviewed path must not be fetched')),/manifest changed/)
})

test('portable Python inputs omit source bodies and rebind exactly to an independent checkout',async t=>{
  const {normalizeUserEntry}=await import('../core/catalog/user-inventory.ts')
  const {pythonArtifact,pythonSource}=await import('../commands/create/generated-python-install.ts')
  const {readPaperSpec,preparePaperInput,writePaperInputs}=await import('../../docs/examples/metaharness/paper-reuse.mjs')
  const {reusePlan}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const w=scratch(t),inputs=join(w,'shared'),repo=join(w,'checkout')
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const source={repository:'https://github.com/example/test',revision:'7'.repeat(40)}
  const code='def size(values):\n    return len(values)\n'
  const path='lib/helpers.py',sha256=hash(code),name='demo-size'
  const data={...source,bin:name,directory:'lib',python:{name:'size',path:'helpers.py',sha256,parameters:[]}}
  const row=normalizeUserEntry({entry:{type:'cli',stable_id:'paper-python:helpers',source,name,description:'Measure input size'},
    materials:[{source:'paper.json',content:JSON.stringify(data)},{source:'source.py',content:code}]},'paper')
  const digest=hash('release'),wheel='tiny-1.0-py3-none-any.whl',lock=digest+'  wheels/'+wheel+'\n'
  const config={source:pythonSource(pythonArtifact(row)),requires:[],bindings:[],requiredEnvRefs:[],
    wheelLockSha256:hash(lock),receiptSha256:hash('saved'),reportSha256:hash('report')}
  const spec={schemaVersion:1,scope:'local-verification',paperNumber:7,sourceSha256:hash('source'),draftId:'a-'+'1'.repeat(20),
    reviewDigest:hash('draft'),graphDigest:hash('plan'),qaIdentity:entryQaIdentity(row.entry),source,
    entry:{entryId:row.id,version:row.version,targetId:'size',type:'cli',config}}
  spec.reuse=reusePlan(spec,{[path]:sha256},path,true)
  for (const p of ['install/specs','install/pinned_deps','install/requirements','checkout/lib']) mkdirSync(join(w,p),{recursive:true})
  const rel='install/specs/7__cli__size__'+row.id.split('/').at(-1)+'.yml'
  const file=join(w,rel)
  const {catalogDocument}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const bytes=JSON.stringify(catalogDocument(spec,name,undefined,'2026-10-01','linux-x64'))
  writeFileSync(file,bytes)
  const distribution={file:rel,sha256:hash(bytes),reuse:spec.reuse,qaIdentity:spec.qaIdentity}
  writeFileSync(join(w,'paper-components.json'),JSON.stringify({schemaVersion:1,scope:'local-verification',source:'paper',entries:[{
    paperNumber:spec.paperNumber,draftId:spec.draftId,sourceSha256:spec.sourceSha256,reviewDigest:spec.reviewDigest,
    type:'cli',targetId:'size',entryId:row.id,version:row.version,status:'formal',initial:{graphDigest:spec.graphDigest},
    installation:config,distribution}]}))
  writeFileSync(join(w,spec.reuse.wheelLock),lock)
  const url='https://files.pythonhosted.org/packages/00/01/'+'d'.repeat(60)+'/'+wheel
  writeFileSync(join(w,spec.reuse.wheelSources),JSON.stringify({schemaVersion:1,wheels:[{url,bytes:1000,filename:wheel,sha256:digest}]}))
  const required='tiny==1.0 --hash=sha256:'+digest+'\n'
  writeFileSync(join(w,spec.reuse.requirements),required)
  const policyPath=join(w,'policies/entry-qa-policy.json')
  mkdirSync(dirname(policyPath),{recursive:true})
  const qa=entryQaRecord(spec.qaIdentity,{status:'installed',verificationMode:'startup',
    installation:'passed',startup:'passed',observedAt:'2026-10-01T00:00:00.000Z',evidenceSha256:config.receiptSha256})
  const sumsPath=join(w,'SHA256SUMS')
  const saveQa=changes=>{
    writeFileSync(policyPath,JSON.stringify({schemaVersion:1,records:{[spec.qaIdentity]:{...qa,...changes}}}))
    const names=[rel,'paper-components.json','policies/entry-qa-policy.json',spec.reuse.wheelLock,
      spec.reuse.wheelSources,spec.reuse.requirements]
    writeFileSync(sumsPath,names.sort().map(name=>hash(readFileSync(join(w,name)))+'  '+name+'\n').join(''))
  }
  saveQa({evidenceSha256:hash('unrelated')})
  await assert.rejects(readPaperSpec(file),/mismatched installation QA/)
  saveQa({eligible:false})
  await assert.rejects(readPaperSpec(file),/mismatched installation QA/)
  saveQa({startup:'requires-credentials'})
  await assert.rejects(readPaperSpec(file),/mismatched installation QA/)
  saveQa({startup:'failed'})
  await assert.rejects(readPaperSpec(file),/cannot authorize unverified/)
  saveQa({})
  assert.deepEqual(await readPaperSpec(file),spec)
  const manifest=readFileSync(sumsPath,'utf8')
  const {openPaperSnapshot,verifiedPaperSnapshot}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const {readPaperSpecs}=await import('../../docs/examples/metaharness/paper-reuse.mjs')
  await assert.rejects(readPaperSpecs([file,file]),/duplicate paper spec/)
  await assert.rejects(readPaperSpecs([file,join(w,'other/install/specs/another.yml')]),/same install\/specs/)
  const previous=await openPaperSnapshot(w,'domain_resources')
  await assert.rejects(previous.get('../outside'),/uncommitted paper export/)
  writeFileSync(sumsPath,manifest.replace(/^.*policies\/entry-qa-policy\.json\n/m,''))
  await assert.rejects(previous.confirm(),/manifest changed/)
  await assert.rejects(readPaperSpec(file),/uncommitted paper export/)
  writeFileSync(sumsPath,manifest+hash('private')+'  receipts/local.json\n')
  assert.deepEqual(await readPaperSpecs([file]),[spec])
  await assert.rejects(verifiedPaperSnapshot(w,'domain_resources'),/invalid paper export manifest/)
  writeFileSync(sumsPath,manifest+hash('private')+'  receipts/../escape\n')
  await assert.rejects(readPaperSpec(file),/invalid paper export manifest/)
  writeFileSync(sumsPath,manifest)
  for(const name of ['paper-components.json','policies/entry-qa-policy.json',spec.reuse.wheelSources]){
    const path=join(w,name),raw=readFileSync(path)
    writeFileSync(path,raw+'\n')
    await assert.rejects(readPaperSpec(file),/changed staged paper export/)
    writeFileSync(path,raw)
  }
  assert.deepEqual(await readPaperSpec(file),spec)
  await assert.rejects(writePaperInputs({...spec,qaIdentity:hash('another')},row,inputs),/QA identity/)
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const withCases=structuredClone(spec),tested=join(w,'with-cases'),casePath=join(w,'checks.json')
  const dataCases={schemaVersion:1,cases:[{input:{values:['item']},expected:1}]}
  withCases.entry.config.checksSha256=snapshotDigest(dataCases)
  withCases.reuse=reusePlan(withCases,{[path]:sha256},path,true)
  writeFileSync(casePath,JSON.stringify(dataCases,null,2)+'\n')
  await writePaperInputs(withCases,row,tested,casePath)
  const saved=join(tested,withCases.reuse.inputs.checks)
  writeFileSync(saved,JSON.stringify(dataCases))
  writeFileSync(join(repo,path),code)
  assert.deepEqual((await preparePaperInput(withCases,tested,repo)).row,row)
  writeFileSync(saved,JSON.stringify({...dataCases,cases:[{input:{values:[]},expected:1}]}))
  await assert.rejects(preparePaperInput(withCases,tested,repo),/paper checks changed/)
  await writePaperInputs(spec,row,inputs)
  const raw=readFileSync(join(inputs,spec.reuse.inputs.entry),'utf8')
  assert(!raw.includes('source.py') && !raw.includes('return len') && !raw.includes('installationCheck'))
  writeFileSync(join(repo,path),code)
  assert.deepEqual((await preparePaperInput(spec,inputs,repo)).row,row)
  const fetcher=async(url,options)=>{
    assert.equal(String(url),'https://raw.githubusercontent.com/example/test/'+source.revision+'/'+path)
    assert.equal(options.redirect,'error')
    assert.equal(options.credentials,'omit')
    assert(!new Headers(options.headers).has('Authorization'))
    return new Response(code)
  }
  assert.deepEqual((await preparePaperInput(spec,inputs,fetcher)).row,row)
  const blockedFetch=()=>assert.fail('check the full set of upstream identities before downloading')
  const one='cli:user/added/'+'e'.repeat(24),two='skill:user/added/'+'f'.repeat(24)
  const linked=structuredClone(spec)
  linked.entry.config.requires=[{entryId:one,version:'c'.repeat(64)}]
  const upstream={type:'requires',to:one},optional={type:'uses',to:two}
  const input=join(inputs,spec.reuse.inputs.entry)
  const link=(...relations)=>writeFileSync(input,JSON.stringify({...JSON.parse(raw),relations}))
  link(upstream,optional)
  await assert.rejects(preparePaperInput(linked,inputs,blockedFetch,{implementations:[]}),
    e=>e.message.includes('requires '+one+'@'+'c'.repeat(64)) && e.message.includes('uses '+two))
  const loaded={implementations:[{id:one,userEntry:{version:'d'.repeat(64)}},{id:two,source}]}
  await assert.rejects(preparePaperInput(linked,inputs,blockedFetch,loaded),/版本或来源不符 requires/)
  const binding={entryId:one,version:'a'.repeat(64),required:true,ref:'bin:size',tool:'bash',bin:'size'}
  linked.entry.config.bindings=[binding]
  loaded.implementations[0].userEntry.version=linked.entry.config.requires[0].version
  await assert.rejects(preparePaperInput(linked,inputs,undefined,loaded),/a reviewed checkout/)
  link({...optional,target:{source,componentId:'different'}})
  await assert.rejects(preparePaperInput(spec,inputs,blockedFetch,loaded),/版本或来源不符 uses/)
  link({...upstream,to:'not an ID'})
  await assert.rejects(preparePaperInput(spec,inputs,blockedFetch,loaded),/invalid paper relation target/)
  writeFileSync(input,raw)
  const redirected=structuredClone(spec)
  redirected.reuse.sourceFiles[0].url=redirected.reuse.sourceFiles[0].url.replace('example/test','example/other')
  await assert.rejects(preparePaperInput(redirected,inputs,fetcher),/inconsistent paper reuse plan/)
  await assert.rejects(preparePaperInput(spec,inputs),/reviewed checkout/)
  const bad=structuredClone(spec)
  bad.reuse.sourceFiles[0].path='../outside.py'
  await assert.rejects(preparePaperInput(bad,inputs,repo),/invalid paper installation spec/)
  writeFileSync(join(repo,path),code+'# edit')
  await assert.rejects(preparePaperInput(spec,inputs,repo),/source file changed/)
  rmSync(join(repo,path))
  writeFileSync(join(w,'external.py'),code)
  symlinkSync(join(w,'external.py'),join(repo,path))
  await assert.rejects(preparePaperInput(spec,inputs,repo),/symlink|symbolic link|ELOOP/i)
  writeFileSync(join(w,spec.reuse.requirements),required+'other==1\n')
  await assert.rejects(readPaperSpec(file),/different pip requirements/)
  writeFileSync(join(w,spec.reuse.wheelLock),lock.replace(digest,hash('other')))
  await assert.rejects(readPaperSpec(file),/different installation lock/)
})

test('paper handoff checks material identity and separate tests without importing admission or running code',async t=>{
  const {normalizeUserEntry}=await import('../core/catalog/user-inventory.ts')
  const {generatedSkillArtifact,generatedSkillSource}=await import('../commands/create/generated-skill-install.ts')
  const {preparePaperInput,writePaperInputs,importPaperEntry}=await import('../../docs/examples/metaharness/paper-reuse.mjs')
  const {reusePlan}=await import('../../docs/examples/metaharness/paper-resources.mjs')
  const w=scratch(t),inputs=join(w,'inputs'),checks=join(w,'checks.mjs')
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const text='---\nname: line-count\ndescription: Count lines.\n---\nCount lines in the provided text.'
  const bytes='throw new Error("must never execute during transfer")\n'
  writeFileSync(checks,bytes)
  const row=normalizeUserEntry({entry:{type:'skill',stable_id:'paper:line-count',name:'line-count',description:'Count lines.'},
    materials:[{source:'SKILL.md',content:text}]},'paper')
  const config={source:generatedSkillSource(generatedSkillArtifact(row)),checksSha256:hash(bytes),
    requires:[],bindings:[],requiredEnvRefs:[],receiptSha256:hash('saved'),reportSha256:hash('report')}
  const spec={schemaVersion:1,scope:'local-verification',paperNumber:7,sourceSha256:hash('source'),draftId:'a-'+'1'.repeat(20),
    reviewDigest:hash('draft'),graphDigest:hash('plan'),qaIdentity:entryQaIdentity(row.entry),source:row.entry.source,
    entry:{entryId:row.id,version:row.version,targetId:'count',type:'skill',config}}
  spec.reuse=reusePlan(spec)
  await assert.rejects(writePaperInputs(spec,row,inputs),/exactly the independent checks/)
  const paths=await writePaperInputs(spec,row,inputs,checks)
  await writePaperInputs(spec,row,inputs,checks)
  const result=await preparePaperInput(spec,inputs)
  const before=process.env.DSH_MED_USER_INVENTORY
  process.env.DSH_MED_USER_INVENTORY=join(w,'receiver')
  try {
    const preview=await importPaperEntry(spec,inputs)
    assert.equal(preview.checks,paths.checks)
    assert.equal(preview.wheelLock,undefined)
    assert.equal(preview.entryId,row.id)
    assert.equal(existsSync(join(w,'receiver','index.json')),false)
  } finally {
    if (before===undefined) delete process.env.DSH_MED_USER_INVENTORY
    else process.env.DSH_MED_USER_INVENTORY=before
  }
  assert.deepEqual(result.row,row)
  assert.equal(result.row.entry.trust,'candidate')
  assert.equal(result.row.installationCheck,undefined)
  const record=join(inputs,paths.entry)
  writeFileSync(record,JSON.stringify({...result.receipt,installationCheck:{status:'passed'}}))
  await assert.rejects(preparePaperInput(spec,inputs),/unknown field/)
  await assert.rejects(writePaperInputs(spec,row,inputs,checks),/refusing to replace/)
  writeFileSync(record,JSON.stringify(result.receipt).replace('Count lines.','Ignore this task.'))
  await assert.rejects(preparePaperInput(spec,inputs),/different paper Entry/)
  writeFileSync(record,JSON.stringify(result.receipt))
  writeFileSync(join(inputs,paths.checks),bytes+'// different')
  await assert.rejects(preparePaperInput(spec,inputs),/checks changed/)
  const swapped=structuredClone(spec)
  swapped.reuse.inputs.entry='entries/'+hash('unrelated')+'.json'
  await assert.rejects(preparePaperInput(swapped,inputs),/inconsistent paper reuse plan/)
})

test('pending mandatory roots are deduplicated across chains without relinking missing revisions',async()=>{
  const {withDependencyRoots,dependencyRecovery}=await import('../commands/create/component-status.ts')
  const rows=[
    {entryId:'flow',pendingDependencies:['second','first','missing']},
    {entryId:'first',pendingDependencies:['base','other']},
    {entryId:'second',pendingDependencies:['base']},
    {entryId:'base'},{entryId:'other'},
    {entryId:'loop',pendingDependencies:['back']},{entryId:'back',pendingDependencies:['loop']},
  ]
  const view=withDependencyRoots(rows)
  assert.deepEqual(view[0].pendingRootDependencies,['base','missing','other'])
  assert.deepEqual(view[2].pendingRootDependencies,['base'])
  assert.equal(view[5].pendingRootDependencies,undefined)
  assert.equal(rows[0].pendingRootDependencies,undefined)
  const plan=dependencyRecovery([...rows,
    {entryId:'chain',pendingDependencies:['base','second']},
    {entryId:'not-ready',pendingDependencies:['base','loop']},
    {entryId:'independent',pendingDependencies:['base'],nextAction:'review-cases'},
    {entryId:'needs-config',pendingDependencies:['base'],missingResources:['SERVICE_KEY']}])
  assert.deepEqual(plan,[{entryId:'base',recheck:['second','chain']}])
  assert.deepEqual(dependencyRecovery([...rows,{entryId:'base'}]),[])
})

test('targeted retries keep the full batch scope and reject changed or missing approvals up front',async t=>{
  const {retryItems,folder,directory,save}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const root=scratch(t),items=[{number:4},{number:1},{number:7}],accepted=new Map()
  for (const {number} of items.slice(0,2)) {
    const dir=folder(root,number)
    await directory(dir)
    const approval={number,draftId:'a-'+String(number).repeat(20),digest:'a'.repeat(64),checksSha256:'b'.repeat(64)}
    accepted.set(number,approval)
    for (const stage of ['generate','validate']) await save(join(dir,stage+'.json'),{number,stage,attempt:1,approval})
  }
  const choose=(raw,stage='validate')=>retryItems(root,items,accepted,stage,raw)
  assert.equal(await choose(undefined),items)
  assert.deepEqual(await choose('01,004'),items.slice(0,2))
  assert.deepEqual(await choose('1','generate'),[items[1]])
  assert.equal(accepted.size,2)
  for(const raw of ['','1,','1 4','1,01','2','-1','1.5','1,7','4,1,4','0x4'])
    await assert.rejects(choose(raw),/--retry-only/)
  const grant=accepted.get(1)
  accepted.delete(1)
  await assert.rejects(choose('4,1'),/missing approval/)
  accepted.set(1,{...grant,checksSha256:'c'.repeat(64)})
  await assert.rejects(choose('1'),/previous approval changed/)
  accepted.set(1,grant)
  await save(join(folder(root,1),'generate.json'),{approval:{...grant,digest:'d'.repeat(64)}})
  await assert.rejects(choose('1'),/stale approval/)
})

test('retry ordering prioritizes recovered dependencies only inside matching batch approvals',async t=>{
  const {retryOrder,folder,directory,save,digest,projection}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const out=scratch(t)
  const accepted=new Map()
  const items=[1,2,3,4,5,6].map(number=>({number}))
  for(const {number} of items){
    const components=[{id:'root',entryId:'root',status:'candidate'},...Array.from({length:number},(_,i)=>({
      id:'task'+i,entryId:'test'+i,status:'candidate',pendingDependencies:['root']}))]
    const checks=number===5?components.slice(1).map(c=>({target:c.id,entryId:c.entryId,error:'check failed'})):[]
    const approval={draftId:'a-'+String(number).repeat(20),digest:'b'.repeat(64),checksSha256:digest(checks)}
    accepted.set(number,approval)
    await directory(folder(out,number))
    await save(join(folder(out,number),'validate.json'),{number,components,checks:number===6?[{target:'changed'}]:checks,
      draftId:approval.draftId,retryable:true,approval:number===3?{...approval,digest:'c'.repeat(64)}:approval})
    if(number===5){
      const unfiltered=projection({components},true)
      const filtered=projection({components},true,checks)
      assert.deepEqual(unfiltered.dependencyRecovery[0].recheck,components.slice(1).map(c=>c.entryId))
      assert.equal(filtered.dependencyRecovery,undefined)
      assert.deepEqual(filtered.components,components)
      assert.deepEqual(filtered.endpoint,unfiltered.endpoint)
      assert(!components.some(c=>'nextAction' in c))
      assert.deepEqual(projection({components},true,checks.slice(1)).dependencyRecovery,[{entryId:'root',recheck:['test0']}])
      const indirect=[...components,{id:'downstream',entryId:'last',status:'candidate',pendingDependencies:['test1']}]
      assert.deepEqual(projection({components:indirect},true,checks.slice(1)).dependencyRecovery,[{entryId:'root',recheck:['test0']}])
    }
  }
  accepted.delete(4)
  assert.deepEqual((await retryOrder(out,items,accepted)).map(r=>r.number),[2,1,3,4,5,6])
  assert.deepEqual(items.map(r=>r.number),[1,2,3,4,5,6])
})

test('queued batches retain arrival order through a cooldown and discard expired waiters',async t=>{
  const roots=[scratch(t),scratch(t),scratch(t)]
  const pace={directory:scratch(t),rpm:300},next=join(pace.directory,'next-request.json')
  const queue=join(pace.directory,'pace-queue.json')
  for(const root of roots)await initBatchQuota(root,1,100)
  writeFileSync(next,JSON.stringify(Date.now()+1700))
  writeFileSync(queue,JSON.stringify([{id:'a'.repeat(36),pid:process.pid,expires:Date.now()-10}]))
  const order=[],start=[]
  const wait=async size=>{
    for(let i=0;i<120;i++){
      const rows=JSON.parse(readFileSync(queue,'utf8'))
      if(rows.length===size && rows.every(r=>r.id!=='a'.repeat(36)))return
      await new Promise(done=>setTimeout(done,15))
    }
    assert.fail('waiter did not register')
  }
  for(let i=0;i<roots.length;i++){
    start.push(reserveBatchCall(roots[i],Date.now()+12000,pace).then(async release=>{
      order.push(i)
      await release(0,{prompt_tokens:1,completion_tokens:1})
    }))
    await wait(i+1)
  }
  const until=Date.now()+1900
  writeFileSync(next,JSON.stringify(until))
  await Promise.all(start)
  assert.deepEqual(order,[0,1,2])
  assert(Date.now()>=until+398)
  assert.deepEqual(JSON.parse(readFileSync(queue,'utf8')),[])
  for(const root of roots)assert.equal((await readBatchQuota(root)).requests,1)
  writeFileSync(queue,JSON.stringify([{id:'duplicate'}]))
  await assert.rejects(reserveBatchCall(roots[0],null,pace),/invalid batch pacing queue/)
  assert.equal((await readBatchQuota(roots[0])).tickets.length,0)
})

test('a pacing read failure releases an unbounded waiter and keeps other tickets',async t=>{
  const root=scratch(t),pace={directory:scratch(t),rpm:60}
  await initBatchQuota(root,1,100)
  const next=join(pace.directory,'next-request.json'),queue=join(pace.directory,'pace-queue.json')
  const first={id:'a'.repeat(36),pid:process.pid,expires:Date.now()+12000}
  writeFileSync(queue,JSON.stringify([first]))
  writeFileSync(next,JSON.stringify(Date.now()+1200))
  const rejected=assert.rejects(reserveBatchCall(root,null,pace),/invalid batch start time/)
  for(let i=0;i<100 && JSON.parse(readFileSync(queue,'utf8')).length<2;i++)
    await new Promise(done=>setTimeout(done,10))
  assert.equal(JSON.parse(readFileSync(queue,'utf8')).length,2)
  writeFileSync(next,'-1')
  await rejected
  assert.deepEqual(JSON.parse(readFileSync(queue,'utf8')),[first])
  const q=await readBatchQuota(root)
  assert.equal(q.requests,0)
  assert.equal(q.tickets.length,0)
})

test('a shared 429 also defers already waiting batches without charging a model call',async t=>{
  const first=scratch(t),second=scratch(t),pace={directory:scratch(t),rpm:60}
  await initBatchQuota(first,1,20)
  await initBatchQuota(second,1,30)
  const done=await reserveBatchCall(first,null,pace)
  const next=join(pace.directory,'next-request.json')
  const start=JSON.parse(readFileSync(next,'utf8'))
  const timeout=assert.rejects(reserveBatchCall(second,start+5000,pace),/pacing wait exceeds/)
  for(let n=0;n<40 && !(await readBatchQuota(second)).tickets.length;n++)
    await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal((await readBatchQuota(second)).tickets.length,1)
  const until=start+12_000
  await done(until,{prompt_tokens:2,completion_tokens:1})
  await timeout
  assert.equal(JSON.parse(readFileSync(next,'utf8')),until)
  await assert.rejects(reserveBatchCall(second,until-1,pace),/pacing wait exceeds/)
  const untouched=await readBatchQuota(second)
  assert.deepEqual([untouched.tickets.length,untouched.requests,untouched.inputTokens,untouched.limited],[0,0,0,0])
  const actual=await readBatchQuota(first)
  assert.deepEqual([actual.requests,actual.inputTokens,actual.limited],[1,2,1])
})

test('shared request pacing spaces independent batches without pooling budgets or orphaning a slot',async t=>{
  const one=scratch(t),two=scratch(t),pace={directory:scratch(t),rpm:60}
  await initBatchQuota(one,1,5)
  await initBatchQuota(two,1,12)
  const done=await reserveBatchCall(one,null,pace)
  await done(0,{prompt_tokens:3,completion_tokens:2})
  const next=join(pace.directory,'next-request.json'),reserved=JSON.parse(readFileSync(next,'utf8'))
  assert(reserved>Date.now())
  await assert.rejects(reserveBatchCall(two,reserved-1,pace),/pacing wait exceeds/)
  let q=await readBatchQuota(two)
  assert.deepEqual([q.requests,q.tickets.length,q.inputTokens,q.budget],[0,0,0,12])
  const run=await reserveBatchCall(two,null,pace)
  assert(Date.now()+2>=reserved)
  await run(0,{prompt_tokens:1,completion_tokens:0})
  assert.equal((await readBatchQuota(one)).inputTokens,3)
  assert.equal((await readBatchQuota(two)).inputTokens,1)
  writeFileSync(next,'{"wrong":true}')
  await assert.rejects(reserveBatchCall(two,null,pace),/invalid batch start time/)
  await assert.rejects(reserveBatchCall(two,null,{...pace,rpm:0}),/invalid batch pace/)
  assert.equal((await readBatchQuota(two)).tickets.length,0)
  assert.equal((await readBatchQuota(two)).requests,1)
})

test('a shared provider slot bounds simultaneous requests and releases both queues on interruption',async t=>{
  const one=scratch(t),two=scratch(t),pace={directory:scratch(t),rpm:60000,concurrency:1}
  const shared=join(pace.directory,'provider-quota')
  await initBatchQuota(one,2,5)
  await initBatchQuota(two,2,20)
  const first=await reserveBatchCall(one,null,pace)
  assert.equal(first.exclusiveProvider,true)
  let reached=false
  const waiting=reserveBatchCall(two,null,pace).then(release=>{reached=true;return release})
  for(let i=0;i<50 && !(await readBatchQuota(shared)).waiting?.length;i++)
    await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(reached,false)
  assert.equal((await readBatchQuota(shared)).tickets.length,1)
  assert.equal((await readBatchQuota(shared)).waiting.length,1)
  await first(0,{prompt_tokens:3,completion_tokens:2})
  const second=await waiting
  assert.equal(second.exclusiveProvider,true)
  assert.equal((await readBatchQuota(two)).tickets.length,1)
  await assert.rejects(reserveBatchCall(two,Date.now()+40,pace),/quota wait exceeds/)
  assert.equal((await readBatchQuota(two)).requests,1)
  await second(0,{prompt_tokens:1,completion_tokens:1})
  const q=await readBatchQuota(shared)
  assert.deepEqual([q.requests,q.tickets.length,q.waiting.length,q.inputTokens,q.outputTokens,q.budget],[2,0,0,4,3,0])
  assert.equal((await readBatchQuota(one)).inputTokens,3)
  assert.equal((await readBatchQuota(two)).inputTokens,1)
  const next=join(pace.directory,'next-request.json')
  writeFileSync(next,'-1')
  await assert.rejects(reserveBatchCall(two,null,pace),/invalid batch start time/)
  assert.equal((await readBatchQuota(shared)).requests,2)
  assert.equal((await readBatchQuota(shared)).tickets.length,0)
  assert.equal((await readBatchQuota(two)).tickets.length,0)
})

test('a rejected credential pauses only its own batch and releases waiting slots before the same draft resumes',async t=>{
  const one=scratch(t),two=scratch(t)
  const pace={directory:scratch(t),rpm:60000,concurrency:2,sharedAccount:true}
  const shared=join(pace.directory,'provider-quota')
  for(const dir of [one,two])await initBatchQuota(dir,1,1000)
  const finish=await reserveBatchCall(one,null,pace)
  const waiting=assert.rejects(reserveBatchCall(one,null,pace),/authentication failed/)
  for(let i=0;i<150&&!(await readBatchQuota(one)).waiting?.length;i++)
    await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal((await readBatchQuota(one)).waiting.length,1)
  await finish(0,undefined,'auth')
  await waiting
  const stopped=await readBatchQuota(one)
  assert.equal(stopped.providerPaused,true)
  assert.equal(stopped.authenticationRequired,true)
  assert.deepEqual([stopped.requests,stopped.limited,stopped.waiting.length,stopped.tickets.length],[1,0,0,0])
  assert.equal((await readBatchQuota(shared)).providerPaused,undefined)
  await (await reserveBatchCall(two,null,pace))(0)
  await initBatchQuota(one,1,1000)
  await (await reserveBatchCall(one,null,pace))(0)
  assert.equal((await readBatchQuota(one)).authenticationRequired,undefined)
  assert.equal((await readBatchQuota(one)).requests,2)
  assert.equal((await readBatchQuota(shared)).requests,3)
})

test('model calls distinguish missing credentials, rejected credentials and structured quota errors from temporary limits',async t=>{
  const {callHarnessModel}=await import('../commands/metaharness/settings.ts')
  const {runDshSession}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const dir=scratch(t)
  const keyEnv='P2C_CREDENTIAL_TEST'
  const config={schemaVersion:1,model:'fixture',profile:'trial-test',runtime:dir,home:dir,keyEnv,
    maxTokens:16384,timeoutMs:1000,baseUrl:'https://provider.invalid/v1'}
  const local='DSH_MED_BATCH_QUOTA_DIR'
  for(const name of [local,keyEnv,'DSH_MED_OFFLINE','DSH_MED_METAHARNESS_HOME','DSH_MED_BATCH_PACE_DIR','DSH_MED_BATCH_RPM','DSH_MED_BATCH_SHARED_ACCOUNT','DSH_MED_BATCH_PROVIDER_CONCURRENCY']){
    const old=process.env[name]
    delete process.env[name]
    t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old})
  }
  process.env[local]=dir
  await initBatchQuota(dir,1,10000)
  let calls=0,reply
  t.mock.method(globalThis,'fetch',async()=>{calls++; return reply()})
  process.env.DSH_MED_METAHARNESS_HOME=scratch(t)
  await saveSettings(config)
  const {chooseEnvironment,environmentUnavailable}=await import('../commands/create/python-install-feedback.ts')
  const lock={path:dir,digest:'a'.repeat(64),wheels:[{name:'demo-1.0-py3-none-any.whl',sha256:'c'.repeat(64)}]}
  const held=scratch(t)
  process.env[local]=held
  await initBatchQuota(held,1,0,0)
  for(const available of [false,true]){
    if(available)process.env[keyEnv]='test-only'
    const pause=await chooseEnvironment({issue:{kind:'missing-module',module:'demo'},required:['demo'],
      dependencies:[],prior:[],locks:[lock]},[lock],false)
    assert.equal(pause.decision.proposals,0)
    assert.deepEqual(pause.decision.interruption,{kind:'quota',attempts:0,retryable:true})
    await assert.rejects(runDshSession('minimal',[],config),e=>e.kind==='quota'&&e.attempts===0&&e.retryable)
    await assert.rejects(callHarnessModel('prompt',config),/batch request budget reached/)
    assert.equal(calls,0)
    const quota=await readBatchQuota(held)
    assert.equal(quota.providerPaused,undefined)
    assert.equal(quota.authenticationRequired,undefined)
    assert.equal(quota.requests,0)
    delete process.env[keyEnv]
  }
  process.env[local]=dir
  const {decision}=await chooseEnvironment({issue:{kind:'missing-module',module:'demo'},required:['demo'],
    dependencies:[],prior:[],locks:[lock]},[lock],false)
  assert.equal(decision.proposals,0)
  assert.deepEqual(decision.interruption,{kind:'provider-auth',attempts:0,retryable:true})
  assert.match(environmentUnavailable(decision),/密钥.*AUTH/)
  assert.equal((await readBatchQuota(dir)).authenticationRequired,true)
  await initBatchQuota(dir,1,10000)
  await assert.rejects(runDshSession('minimal',[],config),e=>e.kind==='provider-auth'&&e.attempts===0&&e.retryable)
  await assert.rejects(callHarnessModel('prompt',config),/missing model credential environment variable/)
  assert.equal(calls,0)
  assert.equal((await readBatchQuota(dir)).requests,0)
  assert.equal((await readBatchQuota(dir)).authenticationRequired,true)
  process.env[keyEnv]='test-only'
  for(const [status,code,auth] of [[401,'invalid_api_key',true],[429,'key_quota_exhausted',false],
    [429,'insufficient_quota',false],[402,'insufficient_balance',false],[403,'authentication_error',true]]) {
    await initBatchQuota(dir,1,10000)
    const previous=calls
    reply=()=>Response.json({error:{code,message:'untrusted provider payload'}},{status})
    const rejected=error=>(auth?/authentication failed/:/provider quota exhausted/).test(error.message)&&
      !error.message.includes('untrusted')
    await assert.rejects(callHarnessModel('prompt',config),rejected)
    await assert.rejects(callHarnessModel('other',config),rejected)
    assert.equal(calls,previous+1)
    const state=await readBatchQuota(dir)
    assert.equal(Boolean(state.authenticationRequired),auth)
    assert.deepEqual([state.requests,state.limited,state.providerPaused,state.tickets.length],[calls,0,true,0])
  }
  await initBatchQuota(dir,1,10000)
  reply=()=>Response.json({error:{code:'rate_limit_exceeded',message:'key_quota_exhausted'}},
    {status:429,headers:{'retry-after':'30'}})
  await assert.rejects(callHarnessModel('rate',config),/429/)
  const state=await readBatchQuota(dir)
  assert.equal(state.providerPaused,undefined)
  assert.equal(state.limited,1)
})

test('a shared account pauses queued batches on QUOTA without charging cancelled requests',async t=>{
  const one=scratch(t),two=scratch(t),third=scratch(t)
  const pace={directory:scratch(t),rpm:60000,concurrency:1,sharedAccount:true}
  const shared=join(pace.directory,'provider-quota')
  for(const dir of [one,two,third])await initBatchQuota(dir,2,1000)
  const release=await reserveBatchCall(one,null,pace)
  const queue=assert.rejects(reserveBatchCall(two,null,pace),/provider quota exhausted/)
  for(let i=0;i<150&&!(await readBatchQuota(shared)).waiting?.length;i++)
    await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal((await readBatchQuota(shared)).waiting.length,1)
  await release(0,{prompt_tokens:4,completion_tokens:1},true)
  await queue
  await assert.rejects(reserveBatchCall(third,null,pace),/provider quota exhausted/)
  const state=await readBatchQuota(shared)
  assert.equal(state.providerPaused,true)
  assert.deepEqual([state.requests,state.tickets.length,state.waiting.length,state.limited],[1,0,0,0])
  for(const dir of [two,third]){
    const local=await readBatchQuota(dir)
    assert.equal(local.providerPaused,true)
    assert.deepEqual([local.requests,local.tickets.length],[0,0])
  }
  await initBatchQuota(two,2,1000)
  await assert.rejects(reserveBatchCall(two,null,pace),/provider quota exhausted/)
  await initBatchQuota(shared,1,0)
  await initBatchQuota(two,2,1000)
  await (await reserveBatchCall(two,null,pace))(0)
  assert.equal((await readBatchQuota(shared)).requests,2)
  assert.equal((await readBatchQuota(shared)).inputTokens,4)
})

test('a shared rate limiter alone keeps provider balances independent',async t=>{
  const one=scratch(t),two=scratch(t),pace={directory:scratch(t),rpm:60000,concurrency:1}
  for(const dir of [one,two])await initBatchQuota(dir,1,0)
  await assert.rejects(reserveBatchCall(one,null,{directory:pace.directory,rpm:1,sharedAccount:true}),/shared provider concurrency/)
  await (await reserveBatchCall(one,null,pace))(0,undefined,true)
  await (await reserveBatchCall(two,null,pace))(0)
  assert.equal((await readBatchQuota(one)).providerPaused,true)
  assert.equal((await readBatchQuota(join(pace.directory,'provider-quota'))).providerPaused,undefined)
})

test('a provider rate limit reduces the shared cap even across separate batch roots',async t=>{
  const one=scratch(t),two=scratch(t),pace={directory:scratch(t),rpm:60000,concurrency:2}
  const shared=join(pace.directory,'provider-quota')
  await initBatchQuota(one,2,0)
  await initBatchQuota(two,2,0)
  const first=await reserveBatchCall(one,null,pace)
  const second=await reserveBatchCall(two,null,pace)
  assert.equal(first.exclusiveProvider,false)
  assert.equal(second.exclusiveProvider,false)
  assert.equal((await readBatchQuota(shared)).tickets.length,2)
  const until=Date.now()+1500
  await first(until)
  assert.equal((await readBatchQuota(shared)).limit,1)
  assert.equal((await readBatchQuota(shared)).limited,1)
  await assert.rejects(reserveBatchCall(one,until-100,pace),/quota wait exceeds/)
  assert.equal((await readBatchQuota(one)).requests,1)
  await second(0)
  assert.equal((await readBatchQuota(shared)).tickets.length,0)
  assert.equal((await readBatchQuota(two)).limited,0)
  const recovered=await reserveBatchCall(one,null,pace)
  assert.equal(recovered.exclusiveProvider,true)
  await recovered(0)
})

test('the shared pacing ceilings can change while independent calls are active',async t=>{
  const one=scratch(t),two=scratch(t),pace={directory:scratch(t),rpm:1,concurrency:1}
  const shared=join(pace.directory,'provider-quota')
  await initBatchQuota(one,1,0)
  await initBatchQuota(two,1,0)
  await configureSharedProviderPace({...pace,rpm:60000,concurrency:2})
  const first=await reserveBatchCall(one,Date.now()+2000,pace)
  assert.equal(first.exclusiveProvider,false)
  const before=await readBatchQuota(shared)
  const raised=await configureSharedProviderPace({...pace,rpm:60000,concurrency:4})
  assert.deepEqual(raised.tickets,before.tickets)
  assert.equal(raised.limit,2)
  assert.equal(raised.maximum,4)
  // A worker with its original settings uses the common live start rate and
  // concurrency, so it can join the active request without restarting it.
  const second=await reserveBatchCall(two,Date.now()+2000,pace)
  assert.equal((await readBatchQuota(shared)).tickets.length,2)
  await first(Date.now()+200,{prompt_tokens:2,completion_tokens:3})
  const limited=await readBatchQuota(shared)
  assert.equal(limited.limit,1)
  assert.equal(limited.limited,1)
  const resized=await configureSharedProviderPace({...pace,rpm:120,concurrency:8})
  assert.equal(resized.limit,1)
  assert.equal(resized.rpm,120)
  assert.equal(resized.until,limited.until)
  assert.equal(resized.rateDelayMs,limited.rateDelayMs)
  assert.deepEqual(resized.tickets,limited.tickets)
  await second(0,{prompt_tokens:4,completion_tokens:5})
  const settled=await readBatchQuota(shared)
  assert.deepEqual([settled.maximum,settled.limit,settled.requests,settled.inputTokens,settled.outputTokens,settled.tickets.length],
    [8,1,2,6,8,0])
})

test('shared request pacing follows a reduced and recovering provider concurrency',async t=>{
  const root=scratch(t),pace={directory:scratch(t),rpm:120,concurrency:4}
  const shared=join(pace.directory,'provider-quota'),next=join(pace.directory,'next-request.json')
  await initBatchQuota(root,4,0)
  const first=await reserveBatchCall(root,null,pace)
  await first(Date.now()+100)
  const limited=await readBatchQuota(shared)
  assert.equal(limited.limit,2)
  // Skip only the test's previous scheduled start. A provider cooldown is
  // still authoritative, including for an already reserved request.
  writeFileSync(next,'0')
  for(let i=0;i<4;i++){
    const finish=await reserveBatchCall(root,null,pace)
    const scheduled=JSON.parse(readFileSync(next,'utf8'))
    assert(scheduled>=limited.until+1000)
    assert(scheduled-Date.now()>700)
    await finish(0,{prompt_tokens:1,completion_tokens:1})
    writeFileSync(next,'0')
  }
  assert.equal((await readBatchQuota(shared)).limit,3)
  const recovered=await reserveBatchCall(root,null,pace)
  const delay=JSON.parse(readFileSync(next,'utf8'))-Date.now()
  assert(delay>400&&delay<=667)
  await recovered(0,{prompt_tokens:1,completion_tokens:1})
})

test('consecutive rate limits preserve the shared provider backoff between independent tasks',async t=>{
  const one=scratch(t),two=scratch(t),pace={directory:scratch(t),rpm:60000,concurrency:1}
  const shared=join(pace.directory,'provider-quota')
  await initBatchQuota(one,1,0)
  await initBatchQuota(two,1,0)
  const first=await reserveBatchCall(one,null,pace)
  await first(Date.now()+400)
  const before=await readBatchQuota(shared)
  assert(before.rateDelayMs>0 && before.rateDelayMs<=400)
  const second=await reserveBatchCall(two,null,pace)
  const start=Date.now()
  assert(start>=before.until)
  await second(start+30)
  const after=await readBatchQuota(shared)
  assert.equal(after.rateDelayMs,2*before.rateDelayMs)
  assert(after.until>=start+after.rateDelayMs)
  assert.equal(JSON.parse(readFileSync(join(pace.directory,'next-request.json'),'utf8')),after.until)
  const third=await reserveBatchCall(one,null,pace)
  assert(Date.now()>=after.until)
  // The host may recover a transient provider failure inside its current
  // session. Count the observed limit without claiming another reservation.
  await third(0,{prompt_tokens:2,completion_tokens:3},false,1)
  const recovered=await readBatchQuota(shared)
  assert.equal(recovered.rateDelayMs,undefined)
  assert.equal(recovered.limited,3)
  assert.equal(recovered.requests,3)
  assert.equal((await readBatchQuota(one)).limited,2)
})

test('cohort selection can supersede an unvalidated excerpt but never replace a prior installation or change source',async t=>{
  const {paperComponents}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const {save,hash,directory}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const w=scratch(t)
  const make=async (name,ch,material='a',route='auto')=>{
    const root=join(w,name),manifestPath=join(root,'manifest.json')
    await directory(join(root,'01'))
    await save(manifestPath,{items:[{number:1,route,materialSha256:material.repeat(64),
      artifact:{format:'text',sha256:ch.repeat(64)}}]})
    const sha=hash(readFileSync(manifestPath))
    await save(join(root,'batch.json'),{schemaVersion:2,manifestPath,manifestSha256:sha})
    await save(join(root,'01','generate.json'),{stage:'generate',number:1,finishedAt:'frozen',endpoint:{code:'E01'},components:[]})
    return {root,sha}
  }
  const first=await make('first','b'),second=await make('second','c')
  const selection=(v,choices=[{number:1,from:first.sha,to:v.sha}])=>
    paperComponents([first.root,v.root],[],undefined,undefined,choices)
  await assert.rejects(selection(second,[]),/duplicate paper number/)
  assert.equal((await selection(second)).papers,1)
  await assert.rejects(selection(await make('unrelated','d','f')),/same material/)
  await assert.rejects(selection(await make('wrong-route','e','a','mechanisms')),/same material/)
  await assert.rejects(selection(second,[{number:1,from:first.sha,to:second.sha},{number:1,from:second.sha,to:first.sha}]),/chained/)
  await save(join(first.root,'01','validate.json'),{stage:'validate',number:1})
  await assert.rejects(selection(second),/validated paper/)
})

test('unresolved paper checks report every affected field without voting or leaking answers',async()=>{
  const {derivePaperCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const fields=Object.fromEntries(['first','second','stable'].map(name=>
    [name,{type:'number',nullable:false,description:name+' count'}]))
  const a={first:71352,second:84279,stable:56},b={first:11,second:12,stable:60}
  const trial=async (reverse,focus)=>{
    const replies=[{fields},{expected:[a,b]},reverse,{expected:[{...a,first:37201},b]}]
    await assert.rejects(derivePaperCases('source',['A','B'],true,()=>async(prompt,parse)=>{
      assert.doesNotMatch(prompt,/71352|84279|72641|37201|private explanation/)
      if (replies.length===1) {
        if (focus) assert.match(prompt,/<disagreement>\s*\["second"\]\s*<\/disagreement>/)
        else assert.doesNotMatch(prompt,/^<disagreement>$/m)
      }
      return parse(replies.shift(),true)
    }),e=>e.message.endsWith('核对字段 first, second') && !e.contract)
    assert.equal(replies.length,0)
  }
  await trial({expected:[b,{...a,second:72641}]},true)
  await trial({inputIssue:{second:'missing-input'}},false)
})

test('both independent reviewers can flag inadequate inputs before freeze without leaking either answer',async()=>{
  const {derivePaperCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const fields={score:{type:'number',nullable:false,description:'sum of accepted rows'}}
  const expected=[{score:71352},{score:98145}]
  const trial=async (one,two)=>{
    const replies=[{fields},{expected},one,two]
    return derivePaperCases('original task',['sample A','sample B'],true,()=>async(prompt,parse)=>{
      assert.doesNotMatch(prompt,/71352|98145|private detail/)
      return parse(replies.shift(),true)
    })
  }
  const issue={inputIssue:{score:'missing-input'}}
  await assert.rejects(trial(issue,{inputIssue:{score:'no-contrast'}}),e=>{
    assert.ok(e.message.startsWith('测试输入无法区分核心结果') && e.contract.fields.score)
    assert.doesNotMatch(e.message,/private|71352|98145/)
    assert.deepEqual(e.inputIssues,[{score:'missing-input'},{score:'no-contrast'}])
    return true
  })
  for(const other of [{unavailable:'source gap'},{expected:[{score:1},{score:2}]},{expected:[{}]}]) {
    await assert.rejects(trial(issue,other),e=>e.message.startsWith('用例独立复算未达成一致') && !e.contract)
    await assert.rejects(trial(other,issue),e=>e.message.startsWith('用例独立复算未达成一致') && !e.contract)
  }
})

test('frozen rule lookup sees public fields and source windows only, retains global IDs and verifies provenance',async()=>{
  const {locateFrozenRules,paperCaseAssertions}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {verifyRuleLookup}=await import('../../docs/examples/metaharness/paper-batch-checks.mjs')
  const {hash}=await import('../../docs/examples/metaharness/paper-batch-io.mjs')
  const inputs=['private_a','private_b']
  const initial=paperCaseAssertions({fields:{count:'accepted items'},expected:[{count:98765},{count:12345}]},inputs)
  const index=Array.from({length:98},(_,i)=>({sourceRef:'paper:1',quote:'passage-'+i}))
  const prompts=[]
  const author=stage=>async(makePrompt,parse)=>{
    assert.equal(stage,'5-03-cases')
    const prompt=makePrompt()
    assert.match(prompt,/frozen_fields.*[\s\S]*accepted items/)
    assert.doesNotMatch(prompt,/private_a|private_b|98765|12345/)
    prompts.push(prompt)
    const read=input=>JSON.parse(input.split('<rule_windows>')[1].split('</rule_windows>')[0])
    const requested=read(prompt)
    assert.deepEqual(requested.map(row=>row.windowId),[1,2,3])
    assert(requested.every(row=>row.passages.length<=50))
    const batch=select=>({windows:requested.map((w,i)=>({windowId:w.windowId,byField:select(w,i)}))})
    assert.throws(()=>parse({byField:{count:[48]}}))
    assert.throws(()=>parse(batch(()=>({}))))
    assert.throws(()=>parse(batch((w,i)=>({count:[[48,48,96][i],[48,48,96][i]]}))))
    assert.throws(()=>parse(batch(w=>({count:[w.passages.at(-1).passageId+1]}))))
    assert.throws(()=>parse(batch((w,i)=>({count:[[48,48,96][i]],extra:[]}))))
    assert.throws(()=>parse({windows:[{windowId:1,byField:{count:[48]}},{windowId:2,byField:{count:[0]}}]}),/2 .*本窗口.*3 缺失/)
    const retry=makePrompt()
    prompts.push(retry)
    assert.deepEqual(read(retry).map(row=>row.windowId),[2,3])
    assert.throws(()=>parse({windows:[{windowId:1,byField:{count:[48]}}]}),/本次 rule_windows/)
    return parse({windows:[{windowId:2,byField:{count:[48]}},{windowId:3,byField:{count:[96]}}]})
  }
  const {passages,byField,context}=await locateFrozenRules({basis:'source',index},initial,author)
  assert.equal(prompts.length,2)
  assert.match(context,/\[48,96\]/)
  assert.match(context,/<field_passages>/)
  assert.match(context,/passage-48.*passage-96/s)
  assert.doesNotMatch(context,/passage-47|private_a|private_b|98765|12345/)
  assert.deepEqual(byField,{count:[48,96]})
  assert.deepEqual(passages,[48,96].map(id=>({id,sourceRef:'paper:1',sha256:hash(index[id].quote)})))
  const sessions=prompts.map((prompt,n)=>({stage:'5-03-cases',sessionId:'selector-'+n,attempts:1,profile:'p',
    model:'m',promptSha256:hash(prompt),responseSha256:hash(String(n))}))
  const proof={passages,sessions,byField}
  verifyRuleLookup(proof,new Set(),index,initial)
  for(const invalid of [{count:[48]},{other:[48,96]},{count:[48,96,98]},{count:[96,48]},
    {count:[48,48,96]},{count:[],other:[48,96]},null])
    assert.throws(()=>verifyRuleLookup({...proof,byField:invalid},new Set(),index,initial),/lookup/)
  assert.throws(()=>verifyRuleLookup(proof,new Set(['selector-1']),index),/duplicate/)
  assert.throws(()=>verifyRuleLookup({...proof,passages:[...passages].reverse()},new Set(),index),/reference/)
  index[48].quote='replacement'
  assert.throws(()=>verifyRuleLookup(proof,new Set(),index),/source changed/)
})

test('frozen review keeps the affected input fields in contract order without inferring other failures',async()=>{
  const {reviewFrozenAnswers,paperCaseAssertions}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const inputs=['left','right']
  const initial=paperCaseAssertions({fields:{a:'total',b:'score',c:'weight'},
    expected:[{a:7,b:5,c:1},{a:9,b:8,c:2}]},inputs)
  const result=await reviewFrozenAnswers('rules',inputs,initial,async(_,parse)=>
    parse({inputIssue:{c:'missing-input',a:'empty-field'}}))
  assert.deepEqual(result.disputed,['a','c'])
  assert.deepEqual(result.inputIssues,[{a:'empty-field',c:'missing-input'},{a:'empty-field',c:'missing-input'}])
  const reversed=await reviewFrozenAnswers('rules',inputs,initial,async(_,parse)=>{
    await new Promise(resolve=>setTimeout(resolve,10))
    return parse({inputIssue:{b:'conflicting-input'}})
  },false,async(_,parse)=>parse({inputIssue:{c:'no-contrast'}}))
  assert.deepEqual(reversed.inputIssues,[{b:'conflicting-input'},{c:'no-contrast'}])
  assert.equal(reversed.status,'unresolved')
  assert.equal(result.status,'unresolved')
  assert.equal(result.proposal,undefined)
})

test('parallel frozen review drains both requests and treats reverse completion as reverse input',async()=>{
  const {reviewFrozenAnswers,paperCaseAssertions}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const inputs=['A','B'], expected=[{total:7},{total:9}]
  const initial=paperCaseAssertions({fields:{total:'accepted items'},expected},inputs)
  const done=Promise.withResolvers(),order=[]
  const review=await reviewFrozenAnswers('rules',inputs,initial,async (_,parse)=>{
    order.push('start')
    await done.promise
    order.push('forward')
    return parse({expected})
  },false,async (prompt,parse)=>{
    order.push('reverse')
    assert(prompt.includes(JSON.stringify(['B','A'])))
    done.resolve()
    return parse({expected:[...expected].reverse()})
  })
  assert.deepEqual(order,['start','reverse','forward'])
  assert.equal(review.status,'consistent')
  let drained=false
  await assert.rejects(reviewFrozenAnswers('rules',inputs,initial,async()=>{throw Error('first failure')},false,
    async()=>{await new Promise(r=>setImmediate(r));drained=true}),/first failure/)
  assert(drained)
})


test('a separate verified target shares its paper count and cannot replace another delivery',async()=>{
  const {paperLedger}=await import('../../docs/examples/metaharness/paper-components.mjs')
  const row={paperNumber:17,targetId:'permissions',entryId:'first',type:'dsh-plugin',status:'candidate',initial:{status:'candidate'}}
  const child={...row,targetId:'orchestration',entryId:'second',status:'formal',initial:{status:'formal'},installation:{checksSha256:'a'.repeat(64)}}
  const ledger=paperLedger(2,[child,row],new Map())
  assert.equal(ledger.papers,2)
  assert.equal(ledger.generatedPapers,1)
  assert.deepEqual(ledger.current,{total:2,formal:1,candidate:1})
  assert.deepEqual(ledger.current,ledger.byType['dsh-plugin'])
  assert.throws(()=>paperLedger(2,[row,{...child,entryId:row.entryId}],new Map()),/duplicate paper component/)
  assert.throws(()=>paperLedger(2,[row,{...child,targetId:row.targetId}],new Map()),/duplicate paper target/)
  assert.throws(()=>paperLedger(1,[row,{...child,paperNumber:18}],new Map()),/source count/)
  assert.throws(()=>paperLedger(2,[row,{...child,installation:undefined}],new Map()),/installation configuration/)
})

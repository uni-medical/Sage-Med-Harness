// LOCKED: false
import assert from 'node:assert/strict'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {randomUUID} from 'node:crypto'
import {capturePaper} from '../../../dist/commands/create/paper2plugin/index.js'
import {checkTargets} from '../../../dist/commands/create/entry-auto-admission.js'
import {autoReceipt} from '../../../dist/commands/create/entry-add-auto.js'
import {initBatchQuota,readBatchQuota} from '../../../dist/commands/metaharness/batch-quota.js'
import {loadSettings,saveSettings} from '../../../dist/commands/metaharness/settings.js'
import {atomicWrite} from '../../../dist/commands/metaharness/store.js'
import {defaultUserInventoryRoot} from '../../../dist/core/catalog/user-inventory.js'
import {readIntakeFile,withManagedProcessLock} from '../../../dist/core/shared/fs-lock.js'
import {run} from '../../../dist/core/shared/process.js'
import {my_logger} from '../../../dist/core/shared/my-logger.js'
import {approval,approvals,diagnostic,digest,directory,folder,hash,manifest,projection,read,save,validDraft,validHash,validTarget,verifyFile} from './paper-batch-io.mjs'
import {report} from './paper-batch-report.mjs'

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..')
const logger=new my_logger('paper_batch')
const string={type:'string'}
const {values,tokens}=parseArgs({tokens:true, options:{manifest:string,out:string,stage:string,jobs:string,
  approved:string,'retry-failed':string,'token-budget':string}})
assert(tokens.length===Object.keys(values).length && values.manifest && values.out,'provide one --manifest FILE --out DIRECTORY')
const stage=values.stage ?? 'generate', jobs=Number(values.jobs ?? (stage==='generate'?3:1))
assert(['generate','validate'].includes(stage) && Number.isSafeInteger(jobs) && jobs>=1 && jobs<=4,'invalid stage/jobs')
assert(stage!=='validate' || jobs===1 && values.approved,'validate requires --approved FILE and one writer')
assert(stage!=='generate' || !values.approved,'review approvals apply to validate only')
const retry=values['retry-failed']==='yes'
assert(['yes','no'].includes(values['retry-failed'] ?? 'no'),'--retry-failed must be yes or no')
const out=resolve(values.out), manifestPath=resolve(values.manifest)
const {items,sha256}=await manifest(manifestPath)
const accepted=approvals(values.approved ? await read(resolve(values.approved)):[],items)
const inventory=defaultUserInventoryRoot(), settings=await loadSettings()
const batch={schemaVersion:2,manifestPath,manifestSha256:sha256,inventory,settings,scope:items.map(i=>i.number)}
const date=()=>new Date().toISOString()
const fileLimit=64*1024*1024

async function source(item,dir) {
  const {artifact}=item
  assert(typeof artifact.path==='string' && !artifact.path.split(/[\\/]/).includes('..') &&
    artifact.path.toLowerCase().endsWith('.pdf') && (!artifact.format || artifact.format==='pdf') &&
    Number.isSafeInteger(artifact.pages) && artifact.pages>0 && validHash(artifact.sha256),'invalid PDF artifact')
  const pdf=resolve(dirname(manifestPath),artifact.path)
  const material=await capturePaper(pdf)
  assert.equal(material.sha256,artifact.sha256,'source PDF changed')
  const info=await run(['pdfinfo',pdf],{cwd:repo,timeoutMs:60000})
  assert.equal(info.exitCode,0,'pdfinfo failed')
  assert.equal(Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1]),artifact.pages,'source page count changed')
  await atomicWrite(join(dir,'fulltext.txt'),material.text)
  await save(join(dir,'source.json'),{number:item.number,pdf,pdfSha256:material.sha256,pages:artifact.pages,
    textCharacters:material.text.length,textSha256:hash(material.text),imageUnderstanding:false})
  return pdf
}

function checkedView(view,item) {
  assert(validDraft(view?.draft?.draftId) && validHash(view.review?.digest) &&
    view.draft.paper?.targetType==='auto' && view.draft.paper.deriveFromMaterials &&
    view.draft.paper.materials[0].sha256===item.artifact.sha256,'unexpected draft or PDF identity')
  return view
}

// No shell, model answers or secrets in the batch journal. CLI exit 2 is a
// structured result, including successful generation awaiting review.
async function invoke(env,...args) {
  const res=await run([process.execPath,join(repo,'dist/bin/sagemed-cli.js'),'create',...args],
    {cwd:repo,env,timeoutMs:0,maxOutputBytes:fileLimit})
  if (![0,2].includes(res.exitCode)) {
    let error
    try {error=JSON.parse(res.stdout || res.stderr)} catch { /* use a bounded diagnostic */ }
    const id=error?.draft?.draftId ?? error?.draftId
    throw Object.assign(Error(diagnostic(error?.error ?? (res.stderr || 'create failed '+res.exitCode))),
      {draftId:validDraft(id)?id:undefined})
  }
  let result
  try {result=JSON.parse(res.stdout)} catch {throw Error('create returned invalid JSON')}
  assert(result?.kind==='create-'+args[0],'unexpected create response')
  return result
}

const taskFile=(dir,id)=>join(dir,'checks',id+'.cases.json')
function script(dir,row) {
  assert(validTarget(row.target) && /^[a-z][a-z0-9-]{0,63}-[0-9a-f-]{36}\.mjs$/.test(row.file)
    && row.file.startsWith(row.target+'-'),'invalid checks path')
  return join(dir,'checks',row.file)
}
async function verifyCheck(dir,row) {
  await verifyFile(script(dir,row),row.sha256)
  if (row.casesSha256) await verifyFile(taskFile(dir,row.target),row.casesSha256)
}

// Cases are frozen before the first DSH execution. Keep the same file across
// repairs and never recycle an unreviewed child as an approved parent.
async function prepare(item,dir,cli,initial,checkpoint) {
  let view=initial
  const root=join(dir,'checks')
  await directory(root)
  const tried=new Set()
  for (;;) {
    const receipt=autoReceipt(view.draft)
    const checks=[]
    let changed=false
    for (const target of checkTargets(receipt)) {
      const id=target.id
      assert(validTarget(id),'invalid target ID')
      const outcome=receipt.outcomes.find(o=>o.id===id)
      const key=digest([view.review.digest,id,outcome.entryId])
      const path=join(root,id+'.json'), prior=await read(path,true)
      if (prior?.key===key && (prior.sha256 || tried.has(key))) {
        if (prior.sha256) await verifyCheck(dir,prior)
        checks.push(prior)
        continue
      }
      const mode=target.type==='dsh-plugin'?'plugin':outcome.bindings?.length?'bound-skill':'task'
      const row={target:id,entryId:outcome.entryId,mode,key}
      const file=id+'-'+randomUUID()+'.mjs', output=join(root,file)
      const args=['checks','--draft',view.draft.draftId,'--target',id,'--out',output]
      const cases=taskFile(dir,id)
      if (mode==='task') {
        args.push('--cases',cases,'--repair','--repair-rounds','10')
        if (prior?.casesSha256) await verifyFile(cases,prior.casesSha256)
        else if (!await readIntakeFile(cases,true,256*1024)) args.push('--paper-cases')
      }
      let result
      try {
        result=await cli(...args)
      } catch (e) {row.error=diagnostic(e)}
      if (mode==='task') {
        const raw=await readIntakeFile(cases,true,256*1024)
        if (raw) row.casesSha256=hash(raw)
        if (result?.taskCheck) {
          assert(row.casesSha256 && row.casesSha256===result.taskCheck.casesSha256,'task cases changed')
          row.taskPassed=result.taskCheck.passed
          row.differences=result.taskCheck.differences
          row.taskUsage=result.taskCheck.usage
        }
        row.rechecks=result?.repair?.actualRechecks ?? 0
      }
      if (result && result.draftId!==view.draft.draftId) {
        assert(mode==='task' && validDraft(result.draftId) && !tried.has(id),'unexpected repeated revision')
        const child=checkedView(await cli('review','--draft',result.draftId),item)
        assert.equal(result.review?.digest,child.review.digest,'revision changed')
        const childOutcome=child.outcomes.find(o=>o.id===id)
        assert(childOutcome?.entryId,'repaired target missing')
        row.entryId=childOutcome.entryId
        view=child
        row.key=digest([view.review.digest,id,row.entryId])
        tried.add(id)
        changed=true
      }
      const generated=result?.generated?.[0]
      if (generated) {
        assert(result.generated.length===1 && generated.target===id && generated.entryId===row.entryId &&
          resolve(generated.out)===output && (mode!=='task' || row.taskPassed===true),'invalid generated checks')
        Object.assign(row,{file,sha256:generated.sha256})
        await verifyCheck(dir,row)
      } else {
        row.error ??= diagnostic(result?.checkFailures?.[0]?.reason ?? result?.repair?.reason ?? result?.next ?? 'check unavailable')
      }
      tried.add(row.key)
      await save(path,row)
      if (changed) {await checkpoint(view); break}
      checks.push(row)
    }
    if (!changed) return {view,checks}
  }
}

async function generate(item,dir,prior,cli) {
  if (!item.artifact) return {...projection({}),reason:'missing PDF artifact',retryable:false}
  const pdf=await source(item,dir)
  const output=join(dir,'generate.output.json')
  const checkpoint=view=>save(output,view)
  let view=await read(output,true)
  if (view) checkedView(view,item)
  if (!view || view.nextActions?.some(a=>a.action==='retry-planning')) {
    const resume=view?.draft.draftId ?? prior?.draftId
    try {
      view=checkedView(await cli('draft',...validDraft(resume)?['--draft',resume]:['--from',pdf,'--type','auto']),item)
    } catch (e) {
      if (!validDraft(e.draftId)) throw e
      view=checkedView(await cli('review','--draft',e.draftId),item)
    }
    await checkpoint(view)
  }
  if (!view.totalCount) return {...projection(view),draftId:view.draft.draftId,
    reason:view.blockedReason ?? view.draft.error ?? 'no generated or reused component',
    retryable:Boolean(view.nextActions?.some(a=>a.action==='retry-planning'))}
  const prepared=await prepare(item,dir,cli,view,checkpoint)
  const checks=prepared.checks, failed=checks.filter(c=>c.error)
  const stopped=failed.length===prepared.view.totalCount
  return {...projection(prepared.view,stopped),draftId:prepared.view.draft.draftId,checks,
    ...(!stopped?{approval:approval(item.number,prepared.view,checks)}:{}),retryable:failed.length>0}
}

async function validate(item,dir,generated,cli,approved) {
  const view=checkedView(await cli('review','--draft',approved.draftId),item)
  const {checks}=generated
  assert.deepEqual(approval(item.number,view,checks),approved,'approval does not match current draft or checks')
  const args=['build','--draft',approved.draftId,'--accept',approved.digest,'--defer-unchecked','--repair','--repair-rounds','10']
  for (const row of checks) {
    if (!row.sha256) continue
    await verifyCheck(dir,row)
    args.push('--checks',row.target+'='+script(dir,row))
  }
  const result=checkedView(await cli(...args),item)
  assert.equal(result.draft.draftId,approved.draftId)
  await save(join(dir,'validate.output.json'),result)
  const current=projection(result,true)
  assert.deepEqual(current.endpoint,result.endpoint)
  const graph=result.graph
  if (graph) {
    assert(graph.draftId===approved.draftId && graph.reviewDigest===approved.digest && validHash(graph.digest),'unexpected graph identity')
    await save(join(dir,'graph-'+graph.digest+'.json'),graph)
  }
  return {...current,approval:approved,draftId:approved.draftId,checks,
    ...(graph?{graphDigest:graph.digest,graphReadyForReview:graph.readyForReview}:{graphError:diagnostic(result.graphError ?? 'missing graph')}),
    retryable:current.componentCounts.candidate>0,reason:result.blockedReason}
}

async function processDocument(item) {
  const number=item.number, dir=folder(out,number)
  await directory(dir)
  const path=join(dir,stage+'.json'), prior=await read(path,true)
  if (prior) assert(prior.number===number && prior.stage===stage && Number.isSafeInteger(prior.attempt) && prior.attempt>0,'invalid checkpoint')
  const approved=accepted.get(number)
  if (stage==='validate' && !approved) return
  const generated=stage==='validate'?await read(join(dir,'generate.json')):undefined
  if (generated) assert.deepEqual(approved,generated.approval,'stale approval for '+number)
  const same=stage==='generate'||prior?.approval?.checksSha256===approved.checksSha256 && prior?.draftId===approved.draftId && prior?.approval?.digest===approved.digest
  if (prior?.finishedAt && same && !(retry && prior.retryable)) return
  const record={number,stage,attempt:(prior?.attempt ?? 0)+1,startedAt:date(),draftId:prior?.draftId,
    ...(approved?{approval:approved,draftId:approved.draftId}:{})}
  if (prior) await save(join(dir,'attempt-'+prior.attempt+'.'+stage+'.json'),prior)
  await save(path,record)
  let result
  try {
    const modelHome=join(dir,'model')
    await saveSettings(settings,modelHome)
    const env={...process.env,DSH_MED_METAHARNESS_HOME:modelHome,DSH_MED_USER_INVENTORY:inventory,DSH_MED_BATCH_QUOTA_DIR:out}
    const cli=(...args)=>invoke(env,...args)
    result=stage==='generate'?await generate(item,dir,prior,cli):await validate(item,dir,generated,cli,approved)
  } catch (error) {
    // Infrastructure errors are not evidence that a paper lacks a method.
    const saved=stage==='generate' && await read(join(dir,'generate.output.json'),true)
    result={...(saved?projection(saved):stage==='generate'?projection({}):{endpoint:null,ready:false}),
      error:diagnostic(error),retryable:true,draftId:error.draftId ?? saved?.draft?.draftId ?? record.draftId}
  }
  await save(path,{...record,...result,finishedAt:date()})
  logger.info('finished',{number,stage,attempt:record.attempt,endpoint:result.endpoint?.code,failed:Boolean(result.error)})
  return result.error
}

await directory(out)
await withManagedProcessLock(join(out,'batch.lock'),async()=>{
  const previous=await read(join(out,'batch.json'),true)
  if (previous) assert.deepEqual(previous,batch,'batch source, inventory or settings changed; use a new output directory')
  else await save(join(out,'batch.json'),batch)
  const budget=Number(values['token-budget'] ?? (await readBatchQuota(out))?.budget ?? 0)
  await initBatchQuota(out,jobs,budget)
  let cursor=0, errors=0
  await Promise.all(Array.from({length:jobs},async()=>{
    while (cursor<items.length) {
      if (budget) {
        const quota=await readBatchQuota(out)
        if (quota.inputTokens+quota.outputTokens>=budget) break
      }
      const item=items[cursor++]
      if (!item) break
      try {if (await processDocument(item)) errors++}
      catch (error) {errors++; logger.warning('item_error',{number:item.number,error:diagnostic(error)})}
    }
  }))
  const summary=await report(out)
  logger.info('stage_finished',{stage,errors,endpoints:summary.endpoints,directory:out})
  if (errors || summary.errors || summary.budgetReached) process.exitCode=2
})

// LOCKED: false
import assert from 'node:assert/strict'
import {dirname, join, resolve} from 'node:path'
import {existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {maxRechecks} from '../../../dist/commands/create/paper2plugin/admission-loop.js'
import {createCaseAuthorBatch} from '../../../dist/commands/create/paper2plugin/case-author-batch.js'
import {collectCreateChecks} from '../../../dist/commands/create/create-cli.js'
import {capturePaper} from '../../../dist/commands/create/paper2plugin/index.js'
import {batchBudgetLimit,initBatchQuota,readBatchQuota} from '../../../dist/commands/metaharness/batch-quota.js'
import {loadSettings,saveSettings} from '../../../dist/commands/metaharness/settings.js'
import {atomicWrite} from '../../../dist/commands/metaharness/store.js'
import {defaultUserInventoryRoot} from '../../../dist/core/catalog/user-inventory.js'
import {withManagedProcessLock} from '../../../dist/core/shared/fs-lock.js'
import {run} from '../../../dist/core/shared/process.js'
import {my_logger} from '../../../dist/core/shared/my-logger.js'
import {interruptedCheck,prepareChecks,recoverPaperProjection,proposeCheckRevision,reviewedCheckRevision,retryFailedGeneration,verifyCheck,verifyPaperRequirements,verifyPythonTargets,verifyReusedCheckOrigins} from './paper-batch-checks.mjs'
import {approval,approvals,checkedView,cliFailure,diagnostic,directory,emptyDraftRecovery,folder,hash,manifest,projection,read,retryItems,retryOrder,save,validDraft,validHash} from './paper-batch-io.mjs'
import {report} from './paper-batch-report.mjs'

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..')
const logger=new my_logger('paper_batch')
const string={type:'string'}
const {values,tokens}=parseArgs({tokens:true, options:{manifest:string,out:string,stage:string,jobs:string,
  approved:string,'verify-reuse':{type:'boolean'},'python-cases':{type:'boolean'},'retry-failed':string,'retry-only':string,
  'token-budget':string,'max-requests':string,rpm:string,'pace-dir':string}})
assert(tokens.length===Object.keys(values).length && values.manifest && values.out,'provide one --manifest FILE --out DIRECTORY')
const stage=values.stage ?? 'generate', jobs=Number(values.jobs ?? (stage==='generate'?3:1))
assert(['generate','validate'].includes(stage) && Number.isSafeInteger(jobs) && jobs>=1 && jobs<=4,'invalid stage/jobs')
assert(stage!=='validate' || jobs===1 && values.approved,'validate requires --approved FILE and one writer')
assert(stage!=='generate' || !values.approved,'review approvals apply to validate only')
assert(!values['verify-reuse'] || stage==='validate' && process.env.DSH_MED_OFFLINE!=='1',
  '--verify-reuse needs approved validation and network access')
const retry=values['retry-failed'] ?? 'no'
assert(['yes','no','errors'].includes(retry),'--retry-failed must be yes, no or errors')
const only=values['retry-only']
assert(only===undefined || retry!=='no','--retry-only requires --retry-failed yes or errors')
const out=resolve(values.out), manifestPath=resolve(values.manifest)
const rawLimit=values['max-requests']
assert(rawLimit===undefined || /^(?:0|[1-9]\d*)$/.test(rawLimit) && Number.isSafeInteger(Number(rawLimit)),
  '--max-requests must be a nonnegative integer')
const maxRequests=rawLimit===undefined?undefined:Number(rawLimit)
const rpm=values.rpm===undefined?undefined:Number(values.rpm)
assert(!values['pace-dir'] || rpm,'--pace-dir requires --rpm')
assert(rpm===undefined || Number.isSafeInteger(rpm) && rpm>=1 && rpm<=60000,'--rpm must be between 1 and 60000')
const pace=rpm?resolve(values['pace-dir'] ?? out):undefined
const {items,sha256}=await manifest(manifestPath)
const accepted=approvals(values.approved ? await read(resolve(values.approved)):[],items)
const inventory=defaultUserInventoryRoot(), settings=await loadSettings()
const caseAuthors=stage==='generate'&&jobs>1?createCaseAuthorBatch():undefined
const batch={schemaVersion:2,manifestPath,manifestSha256:sha256,inventory,settings,scope:items.map(i=>i.number)}
const date=()=>new Date().toISOString()
const fileLimit=64*1024*1024

async function source(item,dir) {
  const {artifact}=item
  assert(typeof artifact.path==='string' && !artifact.path.split(/[\\/]/).includes('..'),'invalid source path')
  if (artifact.format==='text') {
    assert(artifact.path.toLowerCase().endsWith('.txt') && validHash(artifact.sha256),'invalid text artifact')
    const path=resolve(dirname(manifestPath),artifact.path)
    const material=await capturePaper(path)
    assert.equal(material.sha256,artifact.sha256,'source text changed')
    await atomicWrite(join(dir,'fulltext.txt'),material.text)
    await save(join(dir,'source.json'),{number:item.number,format:'text',path,sha256:material.sha256,
      textCharacters:material.text.length,textSha256:hash(material.text),imageUnderstanding:false})
    return path
  }
  assert(artifact.path.toLowerCase().endsWith('.pdf') && (!artifact.format || artifact.format==='pdf') &&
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

// No shell, model answers or secrets in the batch journal. CLI exit 2 is a
// structured result, including successful generation awaiting review.
async function invoke(env,...args) {
  const res=await run([process.execPath,join(repo,'dist/bin/sagemed-cli.js'),'create',...args],
    {cwd:repo,env,timeoutMs:0,maxOutputBytes:fileLimit})
  if (![0,2].includes(res.exitCode)) throw cliFailure(res)
  let result
  try {result=JSON.parse(res.stdout)} catch {throw Error('create returned invalid JSON')}
  assert(result?.kind==='create-'+args[0],'unexpected create response')
  return result
}

async function generate(item,dir,prior,cli,recovery) {
  if (!item.artifact) return {...projection({}),reason:'missing PDF artifact',retryable:false}
  const input=await source(item,dir)
  const output=join(dir,'generate.output.json')
  const checkpoint=view=>save(output,view)
  let view=await read(output,true)
  if (view) checkedView(view,item)
  if (recovery) {
    assert(view.draft.draftId===prior.draftId,'recovery draft changed')
    await save(join(dir,'attempt-'+prior.attempt+'.generate.output.json'),view)
  }
  if (recovery?.targets.length) {
    // Use the normal revision workflow with a typed target. Never execute
    // action arguments or treat free-form diagnostics as user instructions.
    for (const id of recovery.targets) {
      const failed=view.outcomes?.find(o=>o.id===id && o.outcome==='failed')
      if (!failed) continue
      const child=await retryFailedGeneration(item,cli,view,id)
      await checkpoint(child)
      view=child
    }
  } else if (!view || view.nextActions?.some(a=>a.action==='retry-planning')) {
    const resume=view?.draft.draftId ?? prior?.draftId
    try {
      view=checkedView(await cli('draft',...validDraft(resume)?['--draft',resume]:['--from',input,
        ...item.route==='mechanisms'?[]:['--type','auto'],...item.offline?['--offline']:[]]),item)
    } catch (e) {
      if (!validDraft(e.draftId)) throw e
      view=checkedView(await cli('review','--draft',e.draftId),item)
    }
    await checkpoint(view)
  }
  if (!view.totalCount) return {...projection(view),draftId:view.draft.draftId,
    reason:view.blockedReason ?? view.draft.error ?? 'no generated or reused component',
    retryable:Boolean(emptyDraftRecovery(view))}
  const interruptedOnly=retry==='errors' && prior?.finishedAt && !prior.error && !recovery
  const prepared=await prepareChecks(item,dir,cli,view,checkpoint,batch.pythonCases,interruptedOnly)
  const checks=prepared.checks, failed=checks.filter(c=>c.error)
  const stopped=failed.length===prepared.view.totalCount
  return {...projection(prepared.view,stopped,checks),draftId:prepared.view.draft.draftId,checks,
    ...(!stopped?{approval:approval(item.number,prepared.view,checks)}:{}),retryable:failed.length>0}
}

async function validate(item,dir,generated,cli,approved) {
  const view=checkedView(await cli('review','--draft',approved.draftId),item)
  const {checks}=generated
  verifyPythonTargets(view.draft,checks,batch.pythonCases)
  verifyPaperRequirements(view.draft,checks)
  await verifyReusedCheckOrigins(view.draft,checks,async id=>checkedView(await cli('review','--draft',id),item).draft)
  assert.deepEqual(approval(item.number,view,checks),approved,'approval does not match current draft or checks')
  const args=['build','--draft',approved.draftId,'--accept',approved.digest,'--defer-unchecked','--repair','--repair-rounds',String(maxRechecks)]
  if (batch.pythonCases) args.push('--python-cases')
  if (values['verify-reuse'] && generated.components.some(c=>c.origin==='reuse')) args.push('--verify-reuse')
  for (const row of checks) {
    if (!row.sha256) continue
    args.push('--checks',row.target+'='+await verifyCheck(dir,row))
  }
  const result=checkedView(await cli(...args),item)
  assert.equal(result.draft.draftId,approved.draftId)
  await save(join(dir,'validate.output.json'),result)
  return await verifiedResult(dir,generated,approved,result)
}

async function verifiedResult(dir,generated,approved,result) {
  const {checks}=generated
  const current=projection(result,true,checks)
  assert.deepEqual(current.endpoint,result.endpoint)
  const graph=result.graph
  const exportError=result.graphError || result.installationError
  if (!exportError && graph) {
    assert(graph.draftId===approved.draftId && graph.reviewDigest===approved.digest && validHash(graph.digest),'unexpected graph identity')
    await save(join(dir,'graph-'+graph.digest+'.json'),graph)
    assert(validHash(result.installation?.digest) && !result.installationError &&
      result.installation.entries===graph.nodes.filter(n=>n.origin==='generated' && n.runStatus==='formal').length,
      'missing or incomplete paper installation configuration')
  }
  return {...current,approval:approved,draftId:approved.draftId,checks,
    ...(!exportError && graph?{graphDigest:graph.digest,graphReadyForReview:graph.readyForReview,installationDigest:result.installation.digest}:{graphError:diagnostic(exportError ?? 'missing graph')}),
    retryable:current.componentCounts.candidate>0,reason:result.blockedReason}
}

async function retryExport(item,dir,generated,approved,prior,path) {
  const {output,original,result}=await recoverPaperProjection({item,dir,generated,approved,prior,inventory,pythonCases:batch.pythonCases})
  const current=await verifiedResult(dir,generated,approved,result)
  assert.deepEqual(current.components,prior.components,'export must not change component status')
  const prefix=join(dir,'attempt-'+prior.attempt+'.validate')
  await save(prefix+'.json',prior)
  await save(prefix+'.output.json',original)
  await save(output,result)
  const {graphError:previousError,...checkpoint}=prior
  await save(path,{...checkpoint,...current,attempt:prior.attempt+1,exportRecoveredAt:date()})
}

async function documentCli(dir) {
  const modelHome=join(dir,'model')
  await saveSettings(settings,modelHome)
  const env={...process.env,DSH_MED_METAHARNESS_HOME:modelHome,DSH_MED_USER_INVENTORY:inventory,DSH_MED_BATCH_QUOTA_DIR:out}
  if (pace) {
    env.DSH_MED_BATCH_PACE_DIR=pace
    env.DSH_MED_BATCH_RPM=String(rpm)
  }
  // A named DSH installation may be private to this profile and absent from PATH.
  // Leave the standard installer's explicit runtime override intact.
  env.DSH_FORGE_DSH_ENTRY ??= join(settings.runtime,'node_modules','@deepseek-ai','dsh','lib','bin.js')
  if (process.platform==='linux' && existsSync('/usr/bin/bwrap')) env.DSH_MED_PYTHON_PROBE_SANDBOX ??= 'bwrap'
  if (env.DSH_MED_PYTHON_PROBE_SANDBOX==='bwrap' && existsSync('/usr/bin/python3')) env.DSH_MED_PYTHON ??= '/usr/bin/python3'
  return async(...args)=>{
    if(caseAuthors&&args[0]==='checks'&&args.includes('--target')&&
      (args.includes('--cases')||args[args.indexOf('--out')+1]?.endsWith('.mjs'))){
      const id=args[args.indexOf('--draft')+1],target=args[args.indexOf('--target')+1]
      const output=args[args.indexOf('--out')+1]
      const cases=args.includes('--cases')?args[args.indexOf('--cases')+1]:undefined
      assert(validDraft(id)&&typeof target==='string'&&typeof output==='string'&&dirname(resolve(output))===join(dir,'checks')&&
        (cases===undefined||cases===join(dir,'checks',target+'.cases.json')),'grouped checks scope changed')
      const collected=await caseAuthors.run(id+'/'+target,join(dir,'checks'),()=>collectCreateChecks(args.slice(1)))
      assert([0,2].includes(collected.exitCode)&&collected.result.kind==='create-checks','unexpected grouped checks response')
      return collected.result
    }
    return invoke(env,...args)
  }
}

async function processDocument(item) {
  const number=item.number, dir=folder(out,number)
  await directory(dir)
  const path=join(dir,stage+'.json'), prior=await read(path,true)
  if (prior) assert(prior.number===number && prior.stage===stage && Number.isSafeInteger(prior.attempt) && prior.attempt>0,'invalid checkpoint')
  const approved=accepted.get(number)
  if (stage==='validate' && !approved) return
  let generated=stage==='validate'?await read(join(dir,'generate.json')):undefined
  if (generated?.approval && approved.checksSha256!==generated.approval.checksSha256) {
    // Switching to different checks requires a new, exact authorization
    // and a fresh review of the unchanged source draft before activation.
    const next=await reviewedCheckRevision(dir,generated,prior,approved)
    const cli=await documentCli(dir)
    const view=checkedView(await cli('review','--draft',approved.draftId),item)
    assert.deepEqual(approval(number,view,next.checks),approved,'check revision no longer matches draft')
    for (const row of next.checks) if (row.sha256) await verifyCheck(dir,row)
    await save(join(dir,'attempt-'+generated.attempt+'.generate.json'),generated)
    generated={...next,startedAt:date(),finishedAt:date()}
    await save(join(dir,'generate.json'),generated)
  }
  if (generated) assert.deepEqual(approved,generated.approval,'stale approval for '+number)
  const explicitVerify=stage==='validate' && item.offline && generated.components?.some(c=>c.origin==='reuse') && values['verify-reuse']===true
  const same=stage==='generate'||(!explicitVerify || prior?.verifyReuse===true) && prior?.approval?.checksSha256===approved.checksSha256 && prior?.draftId===approved.draftId && prior?.approval?.digest===approved.digest
  if (stage==='validate' && same && prior?.finishedAt && prior.graphError && retry!=='no') {
    return await retryExport(item,dir,generated,approved,prior,path)
  }
  const recovery=stage==='generate' && retry!=='no' && prior?.finishedAt && prior.endpoint?.code==='E01' &&
    validDraft(prior.draftId) && !prior.error && !prior.approval && item.artifact
    ? emptyDraftRecovery(checkedView(await read(join(dir,'generate.output.json')),item)) : undefined
  const interrupted=stage==='generate' && prior?.checks?.some(interruptedCheck)
  const retryable=recovery || prior?.retryable && (retry==='yes' || retry==='errors' && (prior.error || interrupted))
  const validation=stage==='generate' && await read(join(dir,'validate.json'),true)
  if (validation) {
    assert(prior?.finishedAt && prior.approval,'missing generation for reviewed draft')
    // Request a separate proposal for an absent script or a proven static
    // defect. Keep the reviewed batch unchanged until a new exact approval.
    if (retry!=='no' && validation.finishedAt && validation.retryable && !validation.error && !validation.graphError &&
        prior.checks?.some(row=>row.mode==='plugin')) {
      let cli
      const path=await proposeCheckRevision(dir,prior,validation,async(...args)=>{
        cli??=await documentCli(dir)
        return cli(...args)
      })
      if (path) logger.info('check_revision_proposed',{number,path})
    }
    return
  }
  if (prior?.finishedAt && same && !retryable) return
  const record={number,stage,...(pace?{rpm}:{}),...(explicitVerify?{verifyReuse:true}:{}),attempt:(prior?.attempt ?? 0)+1,startedAt:date(),draftId:prior?.draftId,
    ...(approved?{approval:approved,draftId:approved.draftId}:{})}
  if (prior) await save(join(dir,'attempt-'+prior.attempt+'.'+stage+'.json'),prior)
  await save(path,record)
  let result
  try {
    const cli=await documentCli(dir)
    result=stage==='generate'?await generate(item,dir,prior,cli,recovery):await validate(item,dir,generated,cli,approved)
  } catch (error) {
    // Infrastructure errors are not evidence that a paper lacks a method.
    const saved=stage==='generate' && await read(join(dir,'generate.output.json'),true)
    result={...(saved?projection(saved):stage==='generate'?projection({}):{endpoint:null,ready:false}),
      error:diagnostic(error),retryable:true,draftId:error.draftId ?? saved?.draft?.draftId ?? record.draftId}
  }
  await save(path,{...record,...result,finishedAt:date()})
  logger.info('finished',{number,stage,attempt:record.attempt,endpoint:result.endpoint?.code,failed:Boolean(result.error)})
  return result.error || result.graphError
}

await directory(out)
await withManagedProcessLock(join(out,'batch.lock'),async()=>{
  const previous=await read(join(out,'batch.json'),true)
  assert(only===undefined || previous,'--retry-only requires an existing batch')
  if (values['python-cases'] || previous?.pythonCases===true) batch.pythonCases=true
  if (previous) assert.deepEqual(previous,batch,'batch source, inventory or settings changed; use a new output directory')
  else await save(join(out,'batch.json'),batch)
  const selected=await retryItems(out,items,accepted,stage,only)
  const budget=Number(values['token-budget'] ?? (await readBatchQuota(out))?.budget ?? 0)
  if (pace) await directory(pace)
  await initBatchQuota(out,jobs,budget,maxRequests)
  if(caseAuthors){
    const modelHome=join(out,'model')
    await saveSettings(settings,modelHome)
    Object.assign(process.env,{DSH_MED_METAHARNESS_HOME:modelHome,DSH_MED_USER_INVENTORY:inventory,DSH_MED_BATCH_QUOTA_DIR:out,
      ...(pace?{DSH_MED_BATCH_PACE_DIR:pace,DSH_MED_BATCH_RPM:String(rpm)}:{})})
  }
  const queue=stage==='validate' && retry==='yes' ? await retryOrder(out,selected,accepted) : selected
  let cursor=0, errors=0
  await Promise.all(Array.from({length:jobs},async()=>{
    while (cursor<queue.length) {
      const quota=await readBatchQuota(out)
      // Validation may use only locally approved scripts. Its actual model
      // calls still take a ticket under the same budget lock.
      const limit=batchBudgetLimit(quota)
      if (limit==='token' || stage==='generate' && (limit||quota.providerPaused)) break
      const item=queue[cursor++]
      if (!item) break
      try {if (await processDocument(item)) errors++}
      catch (error) {errors++; logger.warning('item_error',{number:item.number,error:diagnostic(error)})}
    }
  }))
  const summary=await report(out)
  logger.info('stage_finished',{stage,errors,endpoints:summary.endpoints,directory:out})
  // A planning interruption can produce a retryable E01 even on the last
  // document. Finishing a local validation at a zero cap is still success.
  const held=summary.budgetLimit==='token' || summary.budgetLimit==='request' &&
    (cursor<queue.length || stage==='generate' && summary.documents.some(d=>d.stage===stage&&d.retryable))
  if (errors || summary.errors || summary.graphs.errors || summary.providerPaused || held) process.exitCode=2
})

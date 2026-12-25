// LOCKED: false
// Reconcile installation observations with the exact catalog that was transferred.
// The output is a secondary audit. It cannot add entries, import trust or grant QA.
import assert from 'node:assert/strict'
import {relative,resolve} from 'node:path'
import {readdir} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'
import {parseArgs} from 'node:util'
import {parseDocument} from 'yaml'
import {assertIntakePath,intakeChild,readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {snapshotDigest} from '../../../dist/core/shared/snapshot-digest.js'
import {parsePythonCases} from '../../../dist/commands/create/python-checks.js'
import {sourcePythonContractLedgers} from '../../../dist/core/installer/engine/python.js'
import {parseWheelSources} from '../../../dist/commands/create/python-wheel-sources.js'
import {hash,save,validHash} from './paper-batch-io.mjs'
import {catalogView,verifyCommandSource} from './paper-resources.mjs'
import {entryQaOutcome,parseEntryQaPolicy} from '../../../dist/core/catalog/entry-qa-policy.js'

const identity=['entryId','targetId','paperNumber','type','version']
const keyFields=(row,fields)=>Object.fromEntries(fields.map(field=>[field,row[field]]))
const unique=(list,key='entryId')=>{
  const index=new Map(list.map(item=>[item[key],item]))
  assert(index.size===list.length&&!index.has(undefined),'missing or duplicate '+key)
  return index
}
const child=(root,name)=>intakeChild(root,name)
const parse=bytes=>parseUnambiguousJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
const readBytes=(root,name,optional=false)=>readIntakeFile(child(root,name),optional,64*1024*1024)
async function verify(root,name,expected) {
  const bytes=await readBytes(root,name)
  assert(validHash(expected)&&hash(bytes)===expected,'changed '+name)
  return bytes
}
async function catalog(root) {
  const bytes=await readBytes(root,'paper-components.json')
  const data=parse(bytes)
  assert(data.schemaVersion===1&&data.scope==='local-verification'&&data.source==='paper')
  unique(data.entries)
  assert(data.entries.every(x=>['formal','candidate'].includes(x.status)))
  const entries=data.entries.filter(x=>x.status==='formal')
  const rows=unique(entries)
  const qa=parseEntryQaPolicy(parse(await readBytes(root,'policies/entry-qa-policy.json')))
  for (const row of entries) {
    assert(Number.isSafeInteger(row.paperNumber)&&row.paperNumber>0&&validHash(row.version)&&validHash(row.sourceSha256))
    assert(['skill','cli','dsh-plugin'].includes(row.type)&&new RegExp('^'+row.type+':user/added/[a-f0-9]{24}$').test(row.entryId))
    assert(validHash(row.installation.reportSha256)&&validHash(row.installation.receiptSha256))
    assert(validHash(row.distribution.sha256))
    const test=qa.records[row.distribution.qaIdentity]
    assert(test?.eligible&&test.evidenceSha256===row.installation.receiptSha256&&entryQaOutcome(test)==='verified')
  }
  return {rows,indexSha256:hash(bytes)}
}

export function checkFreshObservation(row,observation) {
  assert(row.status==='formal')
  assert.deepEqual(keyFields(observation,identity),keyFields(row,identity))
  const install=row.installation
  const build=observation.commandBuild
  if (build!==undefined) {
    assert(row.type==='cli'&&row.distribution.reuse.kind==='github-command'&&build.revision===install.revision)
    assert(build.bin===install.name&&row.distribution.reuse.sourceFiles.some(f=>f.path===build.manifest&&f.sha256===build.sha256))
    assert(validHash(build.receiptSha256)&&/^sha256:[a-f0-9]{64}$/.test(build.dependencyDigest)&&
      /^\d+\.\d+\.\d+$/.test(observation.python)&&Array.isArray(build.ledgers))
    assert.deepEqual(build,keyFields(build,['revision','bin','manifest','sha256','receiptSha256','dependencyDigest','ledgers','wheelSources']))
    parseWheelSources(Buffer.from(JSON.stringify(build.wheelSources)))
    unique(build.ledgers,'path')
    assert(build.ledgers.every(x=>/^dsh-med-[a-z0-9-]+\.json$/.test(x.path)&&validHash(x.sha256)))
    for (const record of build.ledgers)assert.deepEqual(record,keyFields(record,['path','sha256']))
  }
  assert(observation.specSha256===row.distribution.sha256&&validHash(observation.inputSha256))
  assert(observation.installed===true&&observation.activated===true)
  for (const k of ['receiptSha256','reportSha256']) {
    assert(validHash(observation[k])&&observation[k]!==install[k],'not a new installation '+k)
  }
  if (row.type==='cli') {
    assert.equal(observation.startup,'passed')
    assert.equal(observation.checksSha256,install.checksSha256)
    if(install.checksSha256!==undefined){
      assert(validHash(install.checksSha256) && Number.isSafeInteger(observation.pythonCases) &&
        observation.pythonCases>=1 && observation.pythonCases<=16,'missing Python case observations')
    }else assert.equal(observation.pythonCases,undefined)
    assert.equal(observation.lockSha256,install.wheelLockSha256)
    if (install.wheelLockSha256) assert(validHash(install.wheelLockSha256))
    if (install.wheelLockSha256) assert(observation.python,'wheel evidence needs an interpreter')
    if(install.pythonCacheFiles)assert(observation.resourceSha256===snapshotDigest({
      granted:install.pythonGrantedRefs,files:install.pythonCacheFiles}),'fresh Python resource files changed')
    if (observation.python!==undefined) {
      assert(/^\d+\.\d+\.\d+$/.test(observation.python))
      if (install.pythonRuntime) assert.equal(observation.python,install.pythonRuntime.split('-')[0])
    }
  } else {
    assert(['skill','dsh-plugin'].includes(row.type))
    assert(validHash(install.checksSha256)&&observation.checksSha256===install.checksSha256)
    assert(observation.independent===true&&observation.integration===true)
    assert(['passed','not-applicable'].includes(observation.startup))
  }
  const fields=[...identity,'inputSha256','specSha256','reportSha256','receiptSha256','installed','activated','startup',
    ...(row.type==='cli'?[...(observation.python?['python']:[]),...(install.wheelLockSha256?['lockSha256']:[]),
      ...(install.pythonCacheFiles?['resourceSha256']:[]),...(install.checksSha256?['checksSha256','pythonCases']:[])]:['checksSha256','independent','integration'])]
  return {...keyFields(observation,fields),...(build?{commandBuild:build}:{}),sourceSha256:row.sourceSha256,reviewDigest:row.reviewDigest,
    admissionReportSha256:install.reportSha256,admissionReceiptSha256:install.receiptSha256}
}

async function staged(root,row,claim) {
  assert.deepEqual(keyFields(claim,identity),keyFields(row,identity))
  const base=child(root,'domain_resources'),inputs=child(root,'inputs')
  const raw=await verify(base,row.distribution.file,row.distribution.sha256)
  const doc=parseDocument(new TextDecoder('utf-8',{fatal:true}).decode(raw),{uniqueKeys:true,strict:true})
  assert(!doc.errors.length&&!doc.warnings.length)
  const spec=catalogView(doc.toJS({maxAliasCount:0}),row)
  assert(spec.entry.entryId===row.entryId&&spec.entry.version===row.version)
  assert(spec.entry.config.reportSha256===row.installation.reportSha256)
  const reuse=spec.reuse
  assert.equal(reuse.kind,claim.kind)
  const receipt=parse(await verify(inputs,'entries/'+row.version+'.json',claim.inputSha256))
  const refs=[...new Set(receipt.relations.map(r=>r.to).filter(key=>key.includes(':user/')))].sort()
  assert.deepEqual(refs,[...claim.requires].sort())
  if (reuse.kind==='github-python') {
    const checkout=child(root,'sources/'+row.version)
    for(const file of reuse.sourceFiles)await verify(checkout,file.path,file.sha256)
  } else if (reuse.kind==='github-command') {
    verifyCommandSource(spec,receipt)
    assert.equal(row.type,'cli')
    assert(!row.installation.checksSha256&&!row.installation.wheelLockSha256,'unexpected adapter policy on a GitHub command')
  } else assert.equal(reuse.kind,'generated')
  assert.equal(Boolean(row.installation.checksSha256),Boolean(reuse.inputs.checks))
  if(row.installation.checksSha256 && reuse.kind!=='github-python')
    await verify(inputs,reuse.inputs.checks,row.installation.checksSha256)
  if(row.installation.wheelLockSha256)await verify(base,reuse.wheelLock,row.installation.wheelLockSha256)
  return reuse
}

export function verifyFreshPythonCases(policy,expected,report,observed) {
  const cases=parsePythonCases(policy)
  assert.equal(snapshotDigest(policy),expected,'changed Python case policy')
  assert.equal(report.pythonPolicySha256,expected)
  assert.deepEqual(report.pythonCheck,observed)
  assert.deepEqual(observed,{sha256:expected,passed:true,cases:cases.map(({input,expected})=>({
    inputSha256:snapshotDigest(input),expectedSha256:snapshotDigest(expected),
    actualSha256:snapshotDigest(expected),passed:true
  }))},'the new Python run did not reproduce every approved input and result')
  return cases.length
}

// A command runs through the ordinary source installer. Recheck its own
// provider receipt and adaptation ledger, independent of the adapter cases.
export async function verifyFreshCommand(owner,install,reuse,details,environment,out) {
  assert.equal(child(owner,relative(owner,details.providerPath)),details.providerPath)
  assert(details.revision===install.revision&&details.bin===install.name&&
    details.repository+'/tree/'+details.revision===reuse.revisionUrl)
  assert.equal(details.providerKind,'github-pypi')
  const raw=await readBytes(details.providerPath,'dsh-med-receipt.json')
  const receipt=parse(raw)
  for(const key of ['repository','revision','packageName','version'])assert.equal(receipt[key],details[key])
  const proof=receipt.dependencyContractProof
  const file=reuse.sourceFiles.find(f=>f.path===details.sourceManifest)
  assert(file&&details.sourceEvidence[file.path]===file.sha256&&receipt.sourceEvidence[file.path]===file.sha256)
  assert(proof.type==='cli'&&proof.sourceManifest===file.path&&proof.manifestSha256==='sha256:'+file.sha256)
  assert(proof.python===environment.python&&proof.declarationsPreserved===true&&proof.pipCheckPassed===true)
  assert.deepEqual(proof.runtimeRequirements,receipt.runtimeRequirements)
  const ledgers=await sourcePythonContractLedgers(details.providerPath)
  assert.deepEqual(ledgers,proof.adaptationLedger,'changed build adaptation evidence')
  const sources=await readBytes(out,'wheel-sources.json')
  parseWheelSources(sources)
  return {revision:details.revision,bin:details.bin,manifest:file.path,sha256:file.sha256,
    receiptSha256:hash(raw),dependencyDigest:environment.dependencyDigest,ledgers,wheelSources:parse(sources)}
}

async function observe(root,row,claim,reuse) {
  const {entryId,type,paperNumber,version,installation:install}=row
  const owner=child(root,'verified/'+paperNumber),out=child(owner,'logs/'+version)
  const result=await readBytes(out,'result.json',true)
  if(!result)return undefined
  const log=parse(result)
  assert.deepEqual(keyFields(log,['entryId','type','version','paperNumber']),{entryId,type,version,paperNumber})
  if(log.passed===false){
    return failedObservation(out,row,claim,result,log)
  }
  assert(log.passed===true&&log.phase==='verified','unsuccessful fresh installation')
  const importBytes=await readBytes(out,'import.json')
  const reply=parse(importBytes)
  assert(reply.entryId===entryId&&reply.version===version&&reply.status==='added'&&reply.reused===false)
  assert.equal(reply.checks,reuse.inputs.checks)
  assert.equal(reply.wheelLock,reuse.wheelLock)
  const verification=await readBytes(out,'verify.json')
  const run=parse(verification)
  assert(run.ready===true&&Array.isArray(run.interrupted)&&!run.interrupted.length&&run.checks.length===1)
  const [{evidenceRoot,entryId:id,trust,check}]=run.checks
  assert(id===entryId&&trust==='formal'&&check.entryVersion===version&&check.status==='passed')
  assert([child(owner,'inventory'),child(owner,'formal')].includes(evidenceRoot))
  assert.equal(check.reportSha256,log.reportSha256)
  const report=parse(await verify(evidenceRoot,check.report,log.reportSha256))
  assert(report.entryId===entryId&&report.entryVersion===version&&report.status==='passed'&&report.preconditionOnly===false)
  assert(report.source===install.source&&report.source===check.source&&report.checkedAt===check.checkedAt)
  assert.equal(report.receiptSha256,log.receiptSha256)
  const local=relative(owner,report.receiptPath)
  assert.equal(child(owner,local),report.receiptPath)
  const receipt=parse(await verify(owner,local,log.receiptSha256))
  assert(receipt.installationId===check.installationId&&receipt.installedPath===check.installedPath)
  assert.equal(receipt.plan.type,type)
  const {stages,plan:{details}}=report.outcome
  const {warnings,...installedPlan}=receipt.plan
  const {warnings:observed,...checkedPlan}=report.outcome.plan
  assert.deepEqual(installedPlan,checkedPlan)
  assert.deepEqual(warnings,observed.slice(0,warnings.length))
  if(type==='cli'&&install.pythonRuntime&&!stages.environment?.python){
    // An older installer could finish startup and then look for a non-existent
    // venv. Keep the original observation, but require a separate reinstallation.
    return {...keyFields(row,identity),failedPhase:'environment',resultSha256:hash(result),
      reportSha256:log.reportSha256,inputSha256:claim.inputSha256,specSha256:row.distribution.sha256}
  }
  assert.deepEqual(warnings,observed)
  assert(stages.installation.status==='passed'&&stages.activation.status==='passed'&&stages.startup.status===log.startup)
  if(type==='cli'){
    if(install.checksSha256){
      const policy=parse(await readBytes(child(root,'inputs'),reuse.inputs.checks))
      const count=verifyFreshPythonCases(policy,install.checksSha256,report,run.checks[0].pythonCheck)
      assert.equal(log.pythonCases,count)
    }else assert(!report.pythonPolicySha256&&!report.pythonCheck&&!run.checks[0].pythonCheck)
    assert.deepEqual(report.pythonGrantedRefs,install.pythonGrantedRefs,'fresh Python resource grant changed')
    assert.deepEqual(report.pythonCacheFiles,install.pythonCacheFiles,'fresh Python resource files changed')
    assert.equal(details.pythonWheelLockSha256,install.wheelLockSha256)
    assert.equal(details.pythonRuntime,install.pythonRuntime)
    if(install.pythonRuntime)assert.equal(stages.environment.python,install.pythonRuntime.split('-')[0])
    if(install.wheelLockSha256)assert(/^sha256:[a-f0-9]{64}$/.test(stages.environment.dependencyDigest))
  }else{
    const {independentCheck:audit}=report
    assert(audit.passed===true&&audit.integration.passed===true&&audit.policy.sha256===log.checksSha256)
  }
  const commandBuild=reuse.kind==='github-command'
    ? await verifyFreshCommand(owner,install,reuse,details,stages.environment,out) : undefined
  return {...checkFreshObservation(row,{...log,commandBuild,targetId:row.targetId,inputSha256:claim.inputSha256,
    specSha256:row.distribution.sha256,lockSha256:details.pythonWheelLockSha256,python:stages.environment?.python,
    ...(report.pythonCacheFiles?{resourceSha256:snapshotDigest({granted:report.pythonGrantedRefs,files:report.pythonCacheFiles})}:{})}),
    ...(type==='cli'&&stages.environment.dependencyDigest?{dependencyDigest:stages.environment.dependencyDigest}:{}),
    importSha256:hash(importBytes),verifySha256:hash(verification),resultSha256:hash(result)}
}

async function failedObservation(out,row,claim,result,log) {
  assert(log.passed===false && ['materials','import','lock','checks','verify','proof'].includes(log.phase))
  assert.deepEqual(keyFields(log,['entryId','type','version','paperNumber']),
    keyFields(row,['entryId','type','version','paperNumber']))
  const error=await readBytes(out,'error.txt')
  return {...keyFields(row,identity),failedPhase:log.phase,resultSha256:hash(result),
    errorSha256:hash(error),inputSha256:claim.inputSha256,specSha256:row.distribution.sha256}
}

async function archivedFailures(root,row,claim) {
  const history=child(root,'verification-history/'+row.paperNumber)
  await assertIntakePath(history)
  const directories=await readdir(history,{withFileTypes:true}).catch(error=>{
    if(error.code==='ENOENT')return []
    throw error
  })
  const failures=[]
  for(const directory of directories.sort((a,b)=>Number(a.name)-Number(b.name))){
    assert(directory.isDirectory() && /^[1-9]\d*$/.test(directory.name),'invalid archived installation attempt')
    const out=child(history,directory.name+'/logs/'+row.version)
    const result=await readBytes(out,'result.json',true)
    if(!result)continue
    const log=parse(result)
    if(log.passed===false)failures.push({...await failedObservation(out,row,claim,result,log),
      verificationAttempt:Number(directory.name)})
  }
  return failures
}

export function sameAdmission(left,right) {
  return Boolean(left&&right&&left.status==='formal'&&right.status==='formal'&&
    [...identity,'sourceSha256','reviewDigest','artifactVersion'].every(key=>left[key]===right[key])&&
    left.distribution.sha256===right.distribution.sha256&&
    ['reportSha256','receiptSha256','checksSha256','wheelLockSha256'].every(key=>left.installation[key]===right.installation[key])&&
    ['requiredEnvRefs','pythonGrantedRefs','pythonCacheFiles'].every(key=>
      snapshotDigest(left.installation[key]??null)===snapshotDigest(right.installation[key]??null)))
}

// Check the complete local dependency chain in each empty inventory.
// Evidence from a previous recipient cannot satisfy a missing prerequisite.
export function freshClosure(claims,verified) {
  const pending=new Set(),complete=new Map()
  function visit(id) {
    assert(!pending.has(id),'cyclic fresh prerequisite')
    if(complete.has(id))return complete.get(id)
    const claim=claims.get(id)
    assert(claim,'unknown fresh prerequisite')
    pending.add(id)
    const dependencies=claim.requires.map(visit)
    pending.delete(id)
    const ok=verified.has(id)&&dependencies.every(Boolean)
    complete.set(id,ok)
    return ok
  }
  return new Set([...claims.keys()].filter(visit))
}

export async function freshInventory({ledger,baseline,previous,snapshot=[]}) {
  const current=await catalog(ledger),records=new Map(),runs=[],failedAttempts=[]
  const include=(row,proof,source)=>{
    if(!sameAdmission(current.rows.get(row.entryId),row))return
    if (records.has(row.entryId)) {
      const prior=records.get(row.entryId)
      assert.equal(prior.inputSha256,proof.inputSha256,'different inputs claim the same admission')
      if (prior.importSha256) return
    }
    records.set(row.entryId,{...proof,source})
  }
  assert(Boolean(baseline)===Boolean(previous),'supply both baseline and previous')
  if(previous) {
    const old=await catalog(baseline),bytes=await readIntakeFile(resolve(previous),false,64*1024*1024)
    const proof=parse(bytes)
    assert(proof.schemaVersion===1&&proof.indexSha256===old.indexSha256)
    assert(proof.inventoryPerPaper===true)
    assert(proof.verified===old.rows.size&&proof.entries.length===proof.verified&&proof.expected===proof.verified)
    unique(proof.entries,'reportSha256')
    unique(proof.entries,'receiptSha256')
    const source=hash(bytes)
    for(const [id,entry] of unique(proof.entries)) {
      const row=old.rows.get(id)
      assert(row)
      if(proof.scope==='local-install-verify'){
        assert.equal(row.sourceSha256,entry.sourceSha256)
        assert.equal(row.reviewDigest,entry.reviewDigest)
        assert.equal(row.installation.receiptSha256,entry.admissionReceiptSha256)
        assert.equal(row.installation.reportSha256,entry.admissionReportSha256)
      }
      const checked=checkFreshObservation(row,entry)
      await verify(baseline,row.distribution.file,entry.specSha256)
      if(!row.installation.pythonRuntime||checked.python)include(row,checked,source)
    }
    runs.push({kind:'previous-inventory',source,indexSha256:old.indexSha256,verified:proof.verified})
  }
  const seen=new Set()
  for(const dir of snapshot){
    const root=resolve(dir),raw=await readBytes(root,'transfer.json'),source=hash(raw)
    assert(!seen.has(source),'duplicate transfer')
    seen.add(source)
    const transfer=parse(raw),local=await catalog(child(root,'domain_resources'))
    assert(transfer.schemaVersion===1&&transfer.indexSha256===local.indexSha256)
    const claims=unique(transfer.entries)
    assert(transfer.verified===claims.size&&transfer.selected===transfer.entries.filter(x=>!x.prerequisite).length)
    const verified=new Map()
    for(const [id,claim]of claims){
      const row=local.rows.get(id)
      assert(row&&claim.requires.every(k=>claims.get(k)?.paperNumber===row.paperNumber&&k!==id))
      if(!sameAdmission(current.rows.get(id),row))continue
      const reuse=await staged(root,row,claim)
      const earlier=await archivedFailures(root,row,claim)
      if(earlier.length){
        records.delete(id)
        failedAttempts.push(...earlier.map(failure=>({...failure,source})))
      }
      const result=await observe(root,row,claim,reuse)
      if(result?.failedPhase){
        records.delete(id)
        failedAttempts.push({...result,source})
      }else if(result)verified.set(id,result)
    }
    const closed=freshClosure(claims,verified)
    for(const id of closed){
      include(local.rows.get(id),verified.get(id),source)
    }
    runs.push({kind:'empty-inventory',source,indexSha256:local.indexSha256,verified:closed.size})
  }
  const entries=[],pending=[]
  for(const [key,row]of current.rows){
    await verify(ledger,row.distribution.file,row.distribution.sha256)
    if(records.has(key))entries.push(records.get(key))
    else pending.push(keyFields(row,identity))
  }
  unique(entries,'reportSha256')
  unique(entries,'receiptSha256')
  for(const attempt of failedAttempts){
    const recovered=records.get(attempt.entryId)
    if(recovered){
      assert(recovered.inputSha256===attempt.inputSha256&&recovered.specSha256===attempt.specSha256)
      attempt.retestedIn=recovered.source
    }
  }
  const byType=Object.fromEntries(['skill','cli','dsh-plugin'].map(type=>[type,entries.filter(x=>x.type===type).length]))
  for(const run of runs)run.retained=entries.filter(row=>row.source===run.source).length
  return {schemaVersion:1,scope:'local-install-verify',inventoryPerPaper:true,indexSha256:current.indexSha256,
    expected:current.rows.size,verified:entries.length,byType,fixedWheelLocks:entries.filter(x=>x.lockSha256).length,
    independentAndIntegration:entries.filter(x=>x.independent&&x.integration).length,runs,failedAttempts,pending,entries}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  const path={type:'string'}
  const {values:v}=parseArgs({options:{ledger:path,baseline:path,previous:path,
    snapshot:{type:'string',multiple:true},out:path}})
  assert(v.ledger&&v.out)
  const proof=await freshInventory(v)
  const {entries,pending,failedAttempts,...summary}=proof
  console.log(JSON.stringify({...summary,pending:pending.length,failedAttempts:failedAttempts.length}))
  assert(!pending.length,'incomplete fresh inventory, leaving the previous report intact')
  await save(resolve(v.out),proof)
}

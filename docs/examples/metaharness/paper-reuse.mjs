// LOCKED: false
// Transfer a reviewed Entry between inventories, without copying its trust,
// local reports, install tree, interpreter, wheel cache or user configuration.
import assert from 'node:assert/strict'
import {writeFile} from 'node:fs/promises'
import {basename,dirname,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {parseDocument} from 'yaml'
import {intakeChild,readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {addUserEntries,normalizeUserEntry,parseUserInventory,verifyUserInventoryRows} from '../../../dist/core/catalog/user-inventory.js'
import {isEntryId} from '../../../dist/core/catalog/entry-index.js'
import {parsePythonCases} from '../../../dist/commands/create/python-checks.js'
import {stableJsonLine} from '../../../dist/core/shared/stable-json.js'
import {snapshotDigest} from '../../../dist/core/shared/snapshot-digest.js'
import {entryQaIdentity,entryQaOutcome,parseEntryQaPolicy} from '../../../dist/core/catalog/entry-qa-policy.js'
import {loadCliCapabilityRegistry} from '../../../dist/core/catalog/cli-inventory.js'
import {assertSecretFreeInstallSource,readEntryChecks} from '../../../dist/core/installer/engine/install-execution.js'
import {defaultFetch} from '../../../dist/core/installer/engine/shared.js'
import {githubRaw} from '../../../dist/core/installer/engine/github.js'
import {object,parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {pythonArtifact,pythonSource,pythonSourceManifest} from '../../../dist/commands/create/generated-python-install.js'
import {pythonMetadataLimit} from '../../../dist/commands/create/paper2plugin/python-project.js'
import {assertShareableSource} from '../../../dist/commands/create/paper2plugin/github-snapshot.js'
import {generatedSkillArtifact,generatedSkillSource} from '../../../dist/commands/create/generated-skill-install.js'
import {generatedPluginArtifact,generatedPluginSource} from '../../../dist/commands/create/generated-plugin-install.js'
import {directory,hash,read,mapPaperInputs} from './paper-batch-io.mjs'
import {wheelLock} from '../../../dist/commands/create/python-wheels.js'
import {isBundledWheel,parseWheelSources,recordedWheel} from '../../../dist/commands/create/python-wheel-sources.js'
import {bindExtensions,bundleExtensions,catalogView,openPaperSnapshot,requirementsText,reusePlan,runtimeArchive,validSpec,verifyCommandSource} from './paper-resources.mjs'

function validatePlan(spec) {
  assert(validSpec(spec),'invalid paper installation spec')
  const {reuse}=spec
  const files=reuse.sourceFiles && Object.fromEntries(reuse.sourceFiles.map(({path,sha256})=>[path,sha256]))
  assert.deepEqual(reuse,reusePlan(spec,files,reuse.entryPath,Boolean(reuse.wheelSources)),'inconsistent paper reuse plan')
}

export async function readPaperSpec(path) {
  return (await readPaperSpecs([path]))[0]
}

// Open the ledger and QA policy once per handoff. Never carry a cached
// snapshot across separate requests or return a partially checked set.
export async function readPaperSpecs(paths,jobs) {
  assert(Array.isArray(paths) && paths.length>0 && paths.every(path=>typeof path==='string'),'missing paper specs')
  const root=resolve(dirname(paths[0]),'../..')
  assert(paths.every(path=>resolve(dirname(path))===intakeChild(root,'install/specs')),'expected specs under the same install/specs')
  const selected=paths.map(path=>'install/specs/'+basename(path))
  assert.equal(new Set(selected).size,selected.length,'duplicate paper spec')
  const snapshot=await openPaperSnapshot(root,'domain_resources')
  const decoder=new TextDecoder('utf-8',{fatal:true})
  const ledger=parseUnambiguousJson(decoder.decode(await snapshot.get('paper-components.json')))
  assert(ledger.schemaVersion===1 && ledger.scope==='local-verification' && ledger.source==='paper' &&
    Array.isArray(ledger.entries),'invalid paper ledger')
  const rows=new Map(),ids=new Set()
  for(const row of ledger.entries) {
    assert(row?.entryId && !ids.has(row.entryId),'missing or duplicate ledger entry')
    ids.add(row.entryId)
    if(row.status==='candidate' && !row.distribution)continue
    const file=row.distribution?.file
    assert(row.status==='formal' && file && !rows.has(file),'missing or duplicate installation spec')
    rows.set(file,row)
  }
  const policy=parseEntryQaPolicy(parseUnambiguousJson(decoder.decode(await snapshot.get('policies/entry-qa-policy.json'))))
  const context={root,snapshot,policy,decoder,sources:new Map()}
  const result=await mapPaperInputs(selected,name=>readOneSpec(context,name,rows.get(name)),jobs)
  await snapshot.confirm()
  return result
}

async function readOneSpec(context,name,row) {
  const {root,snapshot,policy,decoder}=context
  const bytes=await snapshot.get(name,2*1024*1024)
  assert(row && row.distribution.sha256===hash(bytes),'unregistered or changed installation spec')
  const doc=parseDocument(decoder.decode(bytes),{uniqueKeys:true,strict:true})
  assert(!doc.errors.length && !doc.warnings.length,'invalid or ambiguous paper installation YAML')
  const spec=catalogView(doc.toJS({maxAliasCount:0}),row)
  validatePlan(spec)
  const {reuse}=spec
  const qa=policy.records[spec.qaIdentity]
  // A portable user-inventory receipt proves completed checks. It cannot
  // defer startup under the catalog's credential-gated provider contract.
  assert(qa?.eligible && entryQaOutcome(qa)==='verified' &&
    qa.evidenceSha256===spec.entry.config.receiptSha256,'missing or mismatched installation QA')
  if (spec.runtimeLockSha256) {
    assert(reuse.kind==='github-python','unexpected runtime archive')
    await runtimeArchive(intakeChild(root,'install/pinned_deps'),spec.runtimeLockSha256,
      spec.entry.config.pythonRuntime ?? spec.supplementaryRuntime?.pythonRuntime)
    snapshot.verifyDigest('install/pinned_deps/'+spec.runtimeLockSha256+'.json',spec.runtimeLockSha256)
  }
  if (reuse.wheelLock) {
    const lock=await wheelLock(intakeChild(root,reuse.wheelLock))
    assert(lock.digest===spec.entry.config.wheelLockSha256,'different installation lock')
    snapshot.verifyDigest(reuse.wheelLock,lock.digest)
    assert(reuse.wheelSources || !lock.wheels.some(w=>isBundledWheel(w.name)),'missing bundled extension provenance')
    if (reuse.wheelSources) {
      const path=intakeChild(root,reuse.wheelSources)
      if(!context.sources.has(reuse.wheelSources)){
        const reading=snapshot.get(reuse.wheelSources,4*1024*1024).then(bytes=>parseWheelSources(bytes))
        context.sources.set(reuse.wheelSources,reading)
        // A failed read must not poison a later retry of the same approved path.
        void reading.catch(()=>{
          if(context.sources.get(reuse.wheelSources)===reading)context.sources.delete(reuse.wheelSources)
        })
      }
      const sources=await context.sources.get(reuse.wheelSources)
      const records=lock.wheels.map(w=>recordedWheel(sources,w))
      bindExtensions(records,reuse)
      const bundled=new Map()
      await bundleExtensions(bundled,'install',path,records)
      for(const [name,bytes] of bundled)snapshot.verifyDigest(name,hash(bytes))
      const requirements=requirementsText(records)
      const saved=await readIntakeFile(intakeChild(root,reuse.requirements),false,256*1024)
      assert(saved.equals(Buffer.from(requirements)),'different pip requirements')
      snapshot.verifyDigest(reuse.requirements,hash(saved))
    }
  }
  return spec
}

function verifyIdentity(spec,row) {
  const {entry:{entryId,version,config,type},source,reuse}=spec
  assert(row.id===entryId && row.version===version && row.entry.type===type,'different paper Entry or version')
  assert.deepEqual(row.entry.source,source,'different paper source')
  assert.equal(entryQaIdentity(row.entry),spec.qaIdentity,'different installation QA identity')
  let locator
  if (reuse.kind==='github-python') {
    const artifact=pythonArtifact(row)
    const manifest=pythonSourceManifest(artifact.spec)
    assert.deepEqual(reuse,reusePlan(spec,Object.fromEntries(manifest.files.map(f=>[f.path,f.sha256])),
      manifest.entry,Boolean(reuse.wheelSources)),'Python source manifest changed')
    locator=pythonSource(artifact)
  } else if (type==='skill') locator=generatedSkillSource(generatedSkillArtifact(row))
  else if (type==='dsh-plugin') locator=generatedPluginSource(generatedPluginArtifact(row))
  else {
    verifyCommandSource(spec,row)
    locator=row.entry.install?.source
  }
  assert(locator===config.source,'installed source differs from input')
}

function checkedBytes(bytes) {
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  assertSecretFreeInstallSource(text)
  assert(!/(?:\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|https?:\/\/[^\s/"@]+:[^\s/"@]+@)/i.test(text),
    'possible embedded credential in handoff material')
  return bytes
}

export async function readPaperCheckBytes(spec,path) {
  assert(Boolean(path)===Boolean(spec.reuse.inputs.checks),'provide exactly the independent checks named in the spec')
  if (!path) return
  const data=checkedBytes(await readEntryChecks(path))
  if (spec.reuse.kind==='github-python') {
    const policy=parseUnambiguousJson(new TextDecoder('utf-8',{fatal:true}).decode(data))
    parsePythonCases(policy)
    assert(snapshotDigest(policy)===spec.entry.config.checksSha256,'paper checks changed')
    const bytes=checkedBytes(Buffer.from(stableJsonLine(policy)+'\n'))
    assert(data.length<=192*1024 && bytes.length<=192*1024,'Python cases exceed 192 KiB')
    return bytes
  }
  assert(hash(data)===spec.entry.config.checksSha256,'paper checks changed')
  return data
}

async function put(root,name,bytes) {
  const file=intakeChild(root,name)
  await directory(dirname(file))
  const prior=await readIntakeFile(file,true,32*1024*1024)
  if (prior) assert(prior.equals(bytes),'refusing to replace non-identical material')
  else await writeFile(file,bytes,{mode:0o600,flag:'wx'})
}

// Only the original component inputs cross this boundary. In particular,
// upstream Python files are recovered by hash from a separate pinned checkout.
export async function writePaperInputs(spec,row,root,checks) {
  validatePlan(spec)
  verifyUserInventoryRows([row])
  verifyIdentity(spec,row)
  const {kind,inputs}=spec.reuse
  const materials=kind==='github-python' ? row.materials.filter(m=>m.source==='paper.json') : row.materials
  const receipt={entry:row.raw,capabilities:row.capabilities,relations:row.relations,materials}
  const data=checkedBytes(Buffer.from(JSON.stringify(receipt,null,2)+'\n'))
  const test=await readPaperCheckBytes(spec,checks)
  if (test) await put(root,inputs.checks,test)
  await put(root,inputs.entry,data)
  return inputs
}

// The installer already knows how to bound and retry GitHub reads. Rebuild
// its URL from the pinned coordinates and disallow any redirect or credential.
async function publicFile(fetcher,source,file) {
  assert(process.env.DSH_MED_OFFLINE!=='1','cannot download in offline mode')
  const [owner,repo]=source.repository.split('/').slice(3)
  const text=await githubRaw((url,{signal,headers})=>{
    assert(String(url)===file.url,'different pinned file URL')
    return fetcher(url,{signal,headers,credentials:'omit',redirect:'error'})
  },{owner,repo,revision:source.revision},file.path)
  return Buffer.from(text)
}

async function restorePython(receipt,{reuse,source},checkout) {
  assert(checkout && receipt.materials.length===1 && receipt.materials[0].source==='paper.json',
    'a reviewed checkout and the Python entry description are required')
  const spec=parseUnambiguousJson(receipt.materials[0].content)
  const {project}=spec
  const manifest=pythonSourceManifest(spec)
  assert.equal(manifest.entry,reuse.entryPath,'different Python entry')
  const expected=new Map(manifest.files.map(({path,sha256})=>[path,sha256]))
  assert(expected.size===manifest.files.length && expected.size===reuse.sourceFiles.length &&
    new Set(reuse.sourceFiles.map(f=>f.path)).size===expected.size &&
    reuse.sourceFiles.every(({path,sha256})=>expected.get(path)===sha256 &&
      (path.endsWith('.py') || project && pythonMetadataLimit(path))),'Python source manifest changed')
  const files=new Map()
  let total=0
  for (const file of reuse.sourceFiles) {
    const {path,sha256}=file
    const limit=pythonMetadataLimit(path)??8*1024*1024
    const bytes=typeof checkout==='function' ? await publicFile(checkout,source,file)
      : await readIntakeFile(intakeChild(checkout,path),false,limit)
    total+=bytes.length
    // pythonArtifact verifies metadata contents, paths and hashes with checkPythonProject
    // after reconstruction. Installation checks the actual static references.
    assert(total<=16*1024*1024 && bytes.length<=limit &&
      hash(bytes)===sha256,'Python source file changed')
    files.set(path,new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes))
  }
  receipt.materials.push({source:'source.py',content:files.get(reuse.entryPath)})
  if (project) {
    const modules=project.files.filter(f=>f.path!==reuse.entryPath).map(f=>[f.path,files.get(f.path)])
    receipt.materials.push({source:'python-modules.json',content:JSON.stringify(Object.fromEntries(modules),null,2)})
  }
}

// A complete byte inventory alone cannot detect a change in a generated
// launcher. Reconstruct it without installing dependencies, running Python
// or depending on a recipient's current inventory or catalog relations.
export async function verifyPythonHandoff(spec,receipt,checkout) {
  validatePlan(spec)
  const {entryId,version,type,config}=spec.entry
  assert(typeof checkout==='string'&&resolve(checkout)===checkout&&type==='cli'&&
    spec.reuse.kind==='github-python'&&receipt.entry?.type===type&&Array.isArray(receipt.materials))
  const materials=[...receipt.materials]
  await restorePython({materials},spec,checkout)
  const artifact=pythonArtifact({id:entryId,version,entry:receipt.entry,materials})
  assert.equal(pythonSource(artifact),config.source,'Python launcher or input differs from verified installation')
}

// Registration must reproduce every recorded graph edge. A uses edge
// needs a known identity, but its provider need not have passed installation.
function checkRecordedTargets(relations,config,registry) {
  assert(relations.length<=100,'invalid user relations')
  const current=new Map(registry.implementations.map(row=>[row.id,row]))
  // requires pins the registered Entry. A generated binding instead names
  // the provider's artifact digest, which is checked during joint QA.
  const pins=new Map(config.requires.map(r=>[r.entryId,r.version]))
  const problems=new Set()
  for (const rel of relations) {
    assert(['requires','uses'].includes(rel?.type) && typeof rel.to==='string' && isEntryId(rel.to),'invalid paper relation target')
    const found=current.get(rel.to)
    const expected=pins.get(rel.to)
    const label=rel.type+' '+rel.to+(expected?'@'+expected:'')
    if (!found) problems.add('未登记 '+label)
    else if (expected && expected!==(found.userEntry?.version ?? found.source.revision) ||
      rel.target && snapshotDigest(rel.target)!==snapshotDigest({source:found.source,componentId:found.componentId}))
      problems.add('版本或来源不符 '+label)
  }
  assert(!problems.size,'请先核对当前目录中的关系目标。'+[...problems].join('，')+
    '。requires 是必需依赖，uses 只要求登记原引用，不要求预先通过安装。')
}

// Normalize against the recipient's actual targets before any inventory write.
// No supplied trust flag, report, or check result can promote a new Entry.
export async function preparePaperInput(spec,root,checkout,registry) {
  validatePlan(spec)
  const {reuse}=spec
  const data=await readIntakeFile(intakeChild(root,reuse.inputs.entry),false,32*1024*1024)
  const receipt=object(parseUnambiguousJson(checkedBytes(data).toString('utf8')),['entry','capabilities','relations','materials'])
  assert(Array.isArray(receipt.relations) && Array.isArray(receipt.materials),'missing paper input')
  await readPaperCheckBytes(spec,reuse.inputs.checks && intakeChild(root,reuse.inputs.checks))
  if (receipt.relations.length) {
    registry??=await loadCliCapabilityRegistry()
    checkRecordedTargets(receipt.relations,spec.entry.config,registry)
  }
  if (reuse.kind==='github-python') {
    await restorePython(receipt,spec,checkout)
    for(const file of receipt.materials){
      if(file.source==='source.py')assertShareableSource(file.content)
      if(file.source==='python-modules.json')
        for(const text of Object.values(parseUnambiguousJson(file.content)))assertShareableSource(text)
    }
  }
  else assert(!checkout,'unexpected Python checkout')
  const row=normalizeUserEntry(receipt,'paper',registry)
  verifyIdentity(spec,row)
  return {receipt,row,registry}
}

export async function importPaperEntry(spec,root,checkout,apply=false) {
  const {receipt,registry}=await preparePaperInput(spec,root,checkout)
  const add=async write=>{
    const result=await addUserEntries(receipt,{origin:'paper',registry,apply:write})
    assert.deepEqual(result.entryIds,[spec.entry.entryId],'another Entry already provides that capability')
    // The recipient must bind these exact inputs to install verify. No local paths or admission cross the boundary.
    const {inputs,wheelLock}=spec.reuse
    return {status:result.status,entryId:result.entryIds[0],version:spec.entry.version,reused:!!result.reusedEntryIds.length,
      ...(inputs.checks && {checks:inputs.checks}),...(wheelLock && {wheelLock})}
  }
  const preview=await add(false)
  return apply ? add(true) : preview
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values:v}=parseArgs({options:{spec:{type:'string'},inputs:{type:'string'},inventory:{type:'string'},
    checks:{type:'string'},checkout:{type:'string'},fetch:{type:'boolean'},apply:{type:'boolean'}}})
  assert(v.spec && v.inputs,'provide --spec FILE --inputs DIR')
  const spec=await readPaperSpec(v.spec)
  if (v.inventory) {
    assert(!v.apply && !v.checkout && !v.fetch,'do not combine import and export')
    const store=parseUserInventory(await read(resolve(v.inventory)))
    const row=store.entries.find(r=>r.id===spec.entry.entryId && r.version===spec.entry.version)
    assert(row,'selected version is absent from inventory: '+spec.entry.entryId+'@'+spec.entry.version+
      '. Check the source user and formal inventories and pass the index.json containing this exact version.')
    console.log(JSON.stringify(await writePaperInputs(spec,row,resolve(v.inputs),v.checks)))
  } else {
    assert(!v.checks,'import reads checks from the material directory')
    assert(!v.checkout || !v.fetch,'choose a local checkout or public downloads')
    const source=v.fetch ? defaultFetch() : v.checkout && resolve(v.checkout)
    console.log(JSON.stringify(await importPaperEntry(spec,resolve(v.inputs),source,v.apply)))
  }
}

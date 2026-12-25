// LOCKED: false
// Linux, maintainer-side only. Run the installed CLI against disposable copies
// of an explicitly selected batch's inventories. Do not resolve dependencies.
import assert from 'node:assert/strict'
import {cp,lstat,mkdir,mkdtemp,rename,rm,writeFile} from 'node:fs/promises'
import {basename,dirname,isAbsolute,join,relative,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {wheelLock} from '../../../dist/commands/create/python-wheels.js'
import {fetchRecordedWheel,readWheelSources,recordedWheelBudget,regularWheelLimit} from '../../../dist/commands/create/python-wheel-sources.js'
import {assertPaperGraph} from '../../../dist/core/graph/paper-graph-schema.js'
import {assertIntakePath,readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {run} from '../../../dist/core/shared/process.js'
import {applyRecheck,checkInstallManifest,taskRevisionChain} from './paper-components.mjs'
import {verifyReconfirmationRecord} from './paper-task-confirmation.mjs'
import {directory,downstreamTargets,hash,read,save,validDraft,validHash} from './paper-batch-io.mjs'

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'../../..')
const inventory=process.env.DSH_MED_USER_INVENTORY
const formal=process.env.DSH_MED_FORMAL_INVENTORY
const mounts=['dist','node_modules','domain_resources','runtime_controls','graph','docs/schemas','package.json']
const cliId=/^cli:user\/added\/[a-f0-9]{24}$/

async function copyInventory(root,dest) {
  await assertIntakePath(root)
  const bytes=await readIntakeFile(join(root,'index.json'),true)
  if (!bytes) {
    assert(root===formal,'expected the original batch inventory')
    await directory(dest)
    return
  }
  await cp(root,dest,{recursive:true,force:false,errorOnExist:true,filter:async path=>{
    // Prior check receipts must remain readable. Disposable provider venvs
    // can contain symlinks and are never reused for a new check.
    const name=relative(root,path)
    if (!name) return true
    if (basename(path).startsWith('.') || basename(path).endsWith('.lock') ||
      /^checks\/[^/]+\/[^/]+\/home\/dsh-med\/(providers|staging)$/.test(name)) return false
    const s=await lstat(path)
    assert(s.isFile() || s.isDirectory(),'unexpected link or device in the selected inventory')
    return true
  }})
  for (const path of [root,dest]) assert(bytes.equals(await readIntakeFile(join(path,'index.json'))),'inventory changed')
}

// Restore only a lock the operator selected. No project code or model runs
// during retrieval, and the subsequent provider checks cannot use the network.
async function wheelMounts(temp,lock) {
  const base=dirname(lock.path)
  const files=[]
  for (const wheel of lock.wheels) {
    await assertIntakePath(wheel.file)
    const info=await lstat(wheel.file).catch(error=>{if(error.code!=='ENOENT') throw error})
    assert(!info || info.isFile(),'expected a regular wheel')
    files.push({wheel,local:!!info,size:info?.size})
  }
  const missing=files.filter(row=>!row.local)
  let sources,stage
  if (missing.length) {
    assert(process.env.DSH_MED_PYTHON_WHEEL_FETCH==='recorded' && process.env.DSH_MED_OFFLINE!=='1',
      'missing local wheel, provide its bytes or explicitly enable recorded downloads')
    stage=await mkdtemp(join(temp,'wheels-'))
  }
  const mounts=[]
  if(missing.length || files.some(r=>r.size>regularWheelLimit)){
    sources=await readWheelSources(join(base,'wheel-sources.json'))
    const {large,records}=recordedWheelBudget(sources,lock.wheels)
    if(large){
      const selected=join(temp,'wheel-sources.json')
      await writeFile(selected,JSON.stringify({schemaVersion:1,wheels:records}),{flag:'wx',mode:0o600})
      mounts.push('--ro-bind',selected,'/packages/wheel-sources.json')
    }
  }
  for (const {wheel,local} of files) {
    const file=local ? wheel.file : await fetchRecordedWheel(wheel,sources,stage)
    mounts.push('--ro-bind',file,join('/packages',relative(base,wheel.file)))
  }
  return mounts
}

async function sandbox(temp,lock) {
  const user=join(temp,'inventory'),local=join(temp,'formal')
  await copyInventory(inventory,user)
  await copyInventory(formal,local)
  const identity=join(temp,'passwd')
  await writeFile(identity,'runner:x:'+process.getuid()+':'+process.getgid()+':runner:/tmp/home:/usr/sbin/nologin\n')
  const args=['bwrap','--die-with-parent','--new-session','--unshare-all','--clearenv','--cap-drop','ALL',
    '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/etc','--ro-bind','/etc/ld.so.cache','/etc/ld.so.cache',
    '--ro-bind',identity,'/etc/passwd','--ro-bind',process.execPath,'/opt/bin/node','--dir','/tmp/home','--dir','/tmp/work',
    '--ro-bind',join(temp,'wheel-digests'),'/packages/wheel-digests']
  for (const name of mounts) args.push('--ro-bind',join(repo,name),join(repo,name))
  const env={PATH:'/opt/bin:/usr/bin:/bin',HOME:'/tmp/home',LANG:'C.UTF-8',DSH_HOME:'/tmp/dsh',
    DSH_MED_METAHARNESS_HOME:'/tmp/model',DSH_MED_USER_INVENTORY:inventory,DSH_MED_FORMAL_INVENTORY:formal,
    DSH_MED_PYTHON_WHEEL_LOCK:'/packages/wheel-digests'}
  for (const [k,v] of Object.entries(env)) args.push('--setenv',k,v)
  const cli=['--chdir','/tmp/work','--','/opt/bin/node',join(repo,'dist/bin/sagemed-cli.js')]
  const mountsForCheck=['--bind',user,inventory,'--bind',local,formal]
  let ready=false
  return async (...command)=>{
    // Prewarm only after the draft, eligibility and selected IDs were checked.
    // No inventory or reviewed source is writable during wheel preparation.
    if (!ready && command[0]==='install') {
      const bases=join(temp,'bases')
      await mkdir(bases,{mode:0o700})
      const prepare=[
        "import {prepareCheckBase} from './dist/commands/create/python-check-base.js'",
        "import {wheelLock} from './dist/commands/create/python-wheels.js'",
        "console.log(JSON.stringify(await prepareCheckBase('/bases',await wheelLock())))",
      ].join('\n')
      const step=await run([...args,...await wheelMounts(temp,lock),'--bind',bases,'/bases','--chdir',repo,'--','/opt/bin/node','--input-type=module','-e',prepare],
        {env:{PATH:'/usr/bin:/bin'},cwd:repo,timeoutMs:360000,maxOutputBytes:65536})
      assert(step.exitCode===0,'isolated Python dependency preparation failed')
      const manifest=JSON.stringify({schemaVersion:1,bases:[parseUnambiguousJson(step.stdout)]})
      await writeFile(join(bases,'index.json'),manifest,{flag:'wx',mode:0o600})
      mountsForCheck.push('--ro-bind',bases,'/bases','--setenv','DSH_MED_PYTHON_CHECK_BASES','/bases/index.json',
        '--setenv','DSH_MED_PYTHON_CHECK_BASES_SHA256',hash(manifest))
      ready=true
    }
    const res=await run([...args,...mountsForCheck,...cli,...command,'--json'],{env:{PATH:'/usr/bin:/bin'},cwd:repo,
      timeoutMs:3600000,maxOutputBytes:64*1024*1024})
    assert([0,2].includes(res.exitCode) && res.stdout,'isolated CLI failed during '+command.slice(0,2).join(' '))
    return parseUnambiguousJson(res.stdout)
  }
}

async function recheck(temp,draft,ids) {
  const lock=await wheelLock()
  assert(lock,'set DSH_MED_PYTHON_WHEEL_LOCK to a reviewed local lock')
  const raw=await readIntakeFile(process.env.DSH_MED_PYTHON_WHEEL_LOCK,false,128*1024)
  assert(hash(raw)===lock.digest,'wheel lock changed')
  await writeFile(join(temp,'wheel-digests'),raw)
  const cli=await sandbox(temp,lock)
  const view=await cli('create','review','--draft',draft,'--graph')
  assertPaperGraph(view.graph)
  assert(view.graph.draftId===draft && view.graph.reviewDigest===view.draft.additionApprovedDigest,
    'only a previously reviewed build can be resumed')
  const before=new Map(view.graph.nodes.map(n=>[n.entryId,n]))
  assert(before.size===view.graph.nodes.length || ids.every(id=>view.graph.nodes.filter(n=>n.entryId===id).length===1),
    'ambiguous source entry')
  for (const id of ids) {
    const n=before.get(id)
    assert(n?.origin==='generated' && n.runStatus==='candidate' && (n.missingPythonModules?.length || n.missingPythonDistribution) &&
      !n.pythonProject.missing.length && !n.missingResources.length,'expected a Python candidate missing an import or distribution')
  }
  // An upstream repair can admit previously unregistered CLI dependencies.
  // Give those entries a separate verify run before recording their promotion.
  const affected=downstreamTargets(view,ids.map(id=>before.get(id).targetId))
  let verification,resumed
  for (let pass=0;pass<2;pass++) {
    verification=await cli('install','verify',ids[0],...ids.slice(1).flatMap(id=>['--id',id]))
    assert(!verification.interrupted.length && verification.checks.length===ids.length &&
      ids.every(id=>verification.checks.some(c=>c.entryId===id)),'incomplete verification')
    resumed=await cli('create','build','--draft',draft,'--resume')
    assertPaperGraph(resumed.graph)
    assert(resumed.graph.draftId===draft && resumed.graph.reviewDigest===view.graph.reviewDigest,'resumed draft changed')
    if (pass) break
    const added=resumed.graph.nodes.filter(n=>n.origin==='generated' && n.pythonProject && n.runStatus==='formal' &&
      before.get(n.entryId)?.installationStatus===null && affected.has(n.targetId) && cliId.test(n.entryId))
    if (!added.length) break
    ids.push(...added.map(n=>n.entryId))
  }
  const archive=await archiveRecheck(temp,join(temp,'inventory'),join(temp,'formal'),resumed,verification)
  const index=new Map(ids.map(id=>{
    const n=before.get(id)
    return [id,{draftId:draft,reviewDigest:view.graph.reviewDigest,targetId:n.targetId,type:n.componentType,
      initial:{...n,status:n.runStatus},version:n.version,artifactVersion:n.version}]
  }))
  await applyRecheck(index,resumed,verification,lock,temp,{archive})
  const formal=ids.filter(id=>index.get(id).status==='formal')
  const candidates=ids.filter(id=>!formal.includes(id)).map(entryId=>{
    const {recheck}=index.get(entryId)
    return {entryId,verification:recheck.verify,installation:recheck.installationStatus,
      missingPythonModules:recheck.missingPythonModules,missingPythonDistribution:recheck.missingPythonDistribution,
      pythonStartupConfigRefs:recheck.pythonStartupConfigRefs,startupError:recheck.startupError}
  })
  return {draft,checked:ids.length,formal:formal.length,candidate:candidates.length,candidates}
}

// Preserve the two observations before the isolated inventory is removed.
export async function archiveRecheck(dir,root,formalRoot,resumed,verification) {
  const {graph}=resumed
  assertPaperGraph(graph)
  await assertIntakePath(dir)
  const retain=async (subdir,digest,bytes)=>{
    const target=join(dir,subdir,digest+'.json')
    const prior=await readIntakeFile(target,true,subdir==='parents'?32*1024*1024:16*1024*1024)
    if (prior) assert(prior.equals(bytes),'archived evidence changed')
    else await writeFile(target,bytes,{flag:'wx',mode:0o600})
  }
  const draft=graph.draftId
  assert(validDraft(draft) && graph.reviewDigest===resumed.review.digest && graph.draftId===resumed.draft.draftId,'invalid recheck identity')
  const tasks=await read(join(dir,'task-checks.json'),true)
  for (const test of tasks?.checks ?? []) {
    if (test.replay?.reconfirmation) await verifyReconfirmationRecord(dir,test)
    await taskRevisionChain(resumed.draft,test,async id=>{
      const bytes=await readIntakeFile(join(root,'drafts',id,'draft.json'),false,32*1024*1024)
      const parent=parseUnambiguousJson(bytes.toString('utf8'))
      await directory(join(dir,'parents'))
      await retain('parents',id,bytes)
      return parent
    })
  }
  // Independent host checks can move the entry into the Formal inventory.
  const stock=[...((await read(join(root,'index.json'),true))?.entries ?? []),
    ...((await read(join(formalRoot,'index.json'),true))?.entries ?? [])]
  await directory(join(dir,'reports'))
  await directory(join(dir,'receipts'))
  for (const {entryId,check} of verification.checks) {
    const entries=stock.filter(e=>e.id===entryId)
    assert(entries.length===1,'ambiguous recheck inventory entry')
    const final=entries[0].installationCheck
    assert(final && final.reportSha256===resumed.graph.nodes.find(n=>n.entryId===entryId)?.reportSha256,
      'missing resumed installation report')
    for (const report of [check,final]) {
      assert(/^checks\/[0-9a-f]{24}\/[0-9a-f-]{36}\/result\.json$/.test(report.report) &&
        validHash(report.reportSha256),'invalid installation report')
      const bytes=await readIntakeFile(join(root,report.report),false,16*1024*1024)
      assert(hash(bytes)===report.reportSha256,'installation report changed')
      await retain('reports',report.reportSha256,bytes)
      const data=parseUnambiguousJson(bytes.toString('utf8'))
      if (report.status==='passed') {
        assert(data.status==='passed' && validHash(data.receiptSha256) &&
          /^(?:cli|skill)-[a-f0-9]{24}$/.test(report.installationId) &&
          data.outcome?.installationId===report.installationId,'missing installation receipt')
        const path=data.receiptFile==='receipt.json' ? join(root,dirname(report.report),'receipt.json')
          : join(root,dirname(report.report),'home','dsh-med','receipts',report.installationId+'.json')
        const receipt=await readIntakeFile(path,false,16*1024*1024)
        assert(hash(receipt)===data.receiptSha256,'installation receipt changed')
        await retain('receipts',data.receiptSha256,receipt)
      }
    }
  }
  assert(resumed.installation && !resumed.installationError,'missing Formal installation configuration')
  const config=await read(join(formalRoot,'paper',draft,resumed.graph.digest+'.json'))
  checkInstallManifest(config,resumed)
  // Manual rechecks already have one explicit wheel-digests file. With
  // automatic repair each entry can have its own content-addressed lock.
  if (!await readIntakeFile(join(dir,'wheel-digests'),true,128*1024)) {
    const selected=new Set(verification.checks.map(row=>row.entryId))
    const digests=new Set(config.entries.filter(e=>selected.has(e.entryId)).map(e=>e.config.wheelLockSha256).filter(Boolean))
    if (digests.size) await directory(join(dir,'locks'))
    for (const digest of digests) {
      const bytes=await readIntakeFile(join(root,'python-wheels',digest,'wheel-digests'),false,128*1024)
      assert(hash(bytes)===digest,'cached Python wheel lock changed')
      await writeFile(join(dir,'locks',digest),bytes,{flag:'wx',mode:0o600})
    }
  }
  await save(join(dir,'paper-install.json'),config)
  await save(join(dir,'verify.json'),verification)
  await save(join(dir,'resume.json'),resumed)
  return config
}

async function main() {
  const {values:{out,entry,draft}}=parseArgs({options:{out:{type:'string'},draft:{type:'string'},
    entry:{type:'string',multiple:true}}})
  assert(process.platform==='linux' && inventory && formal && out && validDraft(draft) &&
    entry?.length && entry.every(id=>cliId.test(id)) && new Set(entry).size===entry.length,
    'specify Linux batch inventories, --draft ID, --entry ID (repeatable) and --out NEW_DIRECTORY')
  const dest=resolve(out)
  const locations=[inventory,formal,dest]
  for (const path of locations) {
    assert(isAbsolute(path) && resolve(path)===path && path!=='/' &&
      !locations.some(other=>other!==path && path.startsWith(other+'/')),'use separate absolute inventory and output paths')
  }
  assert(new Set(locations).size===3,'overlapping inventory and output paths')
  process.umask(0o077)
  await directory(dirname(dest))
  await mkdir(dest)
  const temp=await mkdtemp(join(dest,'.trial-'))
  try {
    const result=await recheck(temp,draft,entry)
    for (const file of ['wheel-digests','reports','receipts','paper-install.json','verify.json','resume.json']) await rename(join(temp,file),join(dest,file))
    console.log(JSON.stringify(result))
  } finally {await rm(temp,{recursive:true,force:true})}
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) await main()

// LOCKED: false
// Stage only verified local installations. No catalog, inventory or profile writes.
import assert from 'node:assert/strict'
import {readdir,rmdir,unlink} from 'node:fs/promises'
import {dirname,join,resolve,sep} from 'node:path'
import {stringify} from 'yaml'
import {Ajv2020} from 'ajv/dist/2020.js'
import {parseCatalogEntry} from '../../../dist/core/catalog/catalog.js'
import {entryQaIdentity,entryQaRecord,parseEntryQaPolicy,validateFormalEntryQa} from '../../../dist/core/catalog/entry-qa-policy.js'
import {assertIntakePath,intakeChild,readIntakeFile,withIntakeFileLock} from '../../../dist/core/shared/fs-lock.js'
import {PACKAGE_ROOT,repoPath} from '../../../dist/core/shared/paths.js'
import {buildInstallQaObservation} from '../../../dist/core/installer/engine/install-execution.js'
import {paperReport} from '../../../dist/commands/create/paper-install.js'
import {parseGithubLocator} from '../../../dist/core/installer/engine/github.js'
import {inspectWheelZip} from '../../../dist/core/installer/engine/cli-zip.js'
import {parseWheelSources,readWheelSources,recordedWheel} from '../../../dist/commands/create/python-wheel-sources.js'
import {wheelHashes,wheelLock} from '../../../dist/commands/create/python-wheels.js'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {atomicWrite} from '../../../dist/commands/metaharness/store.js'
import {directory,hash,read,validHash,validTarget} from './paper-batch-io.mjs'

import {candidatePath,installationFailureAction,assertPythonAttempt,pluginRepairObservation} from './paper-candidates.mjs'

const ajv=new Ajv2020({strictSchema:false,ownProperties:true})
const schema=name=>read(join(PACKAGE_ROOT,'docs/schemas/'+name+'.schema.json'))
const evidenceSchema=await schema('paper-install')
ajv.addSchema(evidenceSchema)
const validCandidates=ajv.compile(await schema('paper-candidate-observations'))
export const validSpec=ajv.compile({$ref:evidenceSchema.$id+'#/$defs/handoff'})
const validWheelSources=ajv.compile(await schema('paper-wheel-sources'))
const asJson=value=>JSON.stringify(value,null,2)+'\n'
const policyPath='policies/entry-qa-policy.json'
const formats=['install/specs','install/pinned_deps','install/requirements','observations/pinned_deps','observations/requirements']
const maxBytes=16*1024*1024

// Do not follow inventory or receipt paths from an archived CLI response.
async function archivedReport(root,sha) {
  assert(validHash(sha),'invalid paper report digest')
  const bytes=await readIntakeFile(join(root,'reports',sha+'.json'),false,maxBytes)
  assert(hash(bytes)===sha,'paper report changed')
  const report=parseUnambiguousJson(bytes.toString('utf8'))
  if (['failed','configure'].includes(report.status)) return report
  assert(validHash(report.receiptSha256),'missing paper receipt')
  const raw=await readIntakeFile(join(root,'receipts',report.receiptSha256+'.json'),false,maxBytes)
  assert(hash(raw)===report.receiptSha256,'paper receipt changed')
  const receipt=parseUnambiguousJson(raw.toString('utf8'))
  assert(receipt.installationId===report.outcome.installationId && receipt.plan.requestedSource===report.source &&
    receipt.plan.type===report.outcome.plan.type,'paper receipt identity changed')
  return report
}

function checkReport(row,report) {
  assert.deepEqual(report.pythonCacheFiles,row.installation.pythonCacheFiles,'different approved Python cache digests')
  if (report.pythonGrantedRefs || row.installation.pythonGrantedRefs) {
    assert(row.type==='cli' && report.outcome.plan.details.providerKind==='generated-python')
    assert.deepEqual(report.pythonGrantedRefs,row.installation.pythonGrantedRefs,'different Python configuration names')
    assert.deepEqual(report.pythonGrantedRefs,report.outcome.plan.details.requiredEnvRefs,'unbound Python configuration')
  }
  assert(report.kind==='dsh-med-user-entry-install-check' && report.preconditionOnly===false &&
    report.status==='passed' && report.entryId===row.entryId && report.entryVersion===row.version &&
    report.source===row.installation.source && report.outcome.status==='installed' &&
    report.outcome.plan.type===row.type && report.outcome.plan.requestedSource===report.source &&
    typeof report.checkedAt==='string' && new Date(report.checkedAt).toISOString()===report.checkedAt,
    'unverified paper installation')
}

// Older reports did not store interpreter versions. Preserve the second
// observation separately from the one that actually established admission.
async function runtimeEvidence(root,entries) {
  const result=new Map()
  if (!root) return result
  const dir=join(root,'reports')
  await assertIntakePath(dir)
  const index=new Map(entries.map(e=>[e.entryId,e]))
  for (const file of await readdir(dir)) {
    assert(/^[a-f0-9]{64}\.json$/.test(file),'invalid runtime report name')
    const reportSha256=file.slice(0,-5),report=await archivedReport(root,reportSha256)
    const row=index.get(report.entryId),config=row?.installation
    assert(row?.type==='cli' && row.status==='formal' && config.source.startsWith('user-cli:') &&
      !result.has(row.entryId) && !config.pythonRuntime && config.reportSha256!==reportSha256 &&
      config.receiptSha256!==report.receiptSha256 && report.outcome.plan.revision===config.revision &&
      report.outcome.plan.details.pythonWheelLockSha256===config.wheelLockSha256 &&
      report.outcome.stages.startup.status==='passed','unrelated or duplicate runtime observation')
    checkReport(row,report)
    result.set(row.entryId,{pythonRuntime:report.outcome.plan.details.pythonRuntime,
      checkedAt:report.checkedAt,reportSha256,receiptSha256:report.receiptSha256})
  }
  return result
}

async function addLock(files,ledger,config,evidence) {
  const digest=config.wheelLockSha256
  if (!digest) return
  assert(validHash(digest),'invalid paper lock digest')
  const file='install/pinned_deps/'+digest+'.txt'
  if (files.has(file)) return
  const path=evidence.inventory ? join(evidence.inventory,'python-wheels',digest,'wheel-digests')
    : evidence.lockPath ?? join(evidence.dir,'locks',digest)
  const lock=await wheelLock(path)
  assert(lock.digest===digest,'paper lock changed')
  assert.deepEqual(wheelHashes(lock),ledger.wheelLocks[digest],'unexpected wheel hashes')
  const raw=await readIntakeFile(path,false,128*1024)
  assert(hash(raw)===digest,'paper lock changed during export')
  files.set(file,raw.toString('utf8'))
}

export const wheelSourcePath='install/pinned_deps/wheel-sources.json'
export const cacheSourcePath='install/pinned_deps/cache-sources.json'

// Older verified cache grants bind bytes by digest without recording where
// the provider obtained them. Supplement only that exact data and installed
// provider. Do not change the grants, follow links or authorize a download.
export function cacheSourceRecords(ledger,review) {
  assert.deepEqual(Object.keys(review).sort(),['files','schemaVersion'])
  assert(review.schemaVersion===1&&Array.isArray(review.files)&&review.files.length<=4096)
  const identity=file=>[file.ref,file.name,file.sha256].join('\n')
  const sha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
  const path=value=>typeof value==='string'&&value.length<=512&&value.split('/').every(segment=>
    /^[a-zA-Z0-9_+-][a-zA-Z0-9._+-]{0,239}$/.test(segment))
  const reviewed=new Map()
  for(const file of review.files){
    const {ref,name,sha256,bytes,url,provider,providerSha256,pinSource,loader}=file
    assert.deepEqual(Object.keys(file).sort(),
      ['bytes','loader','name','pinSource','provider','providerSha256','ref','sha256','url'])
    assert(typeof ref==='string'&&/^[A-Z][A-Z0-9_]{0,111}_(?:CACHE|CACHE_DIR)$/.test(ref)&&
      sha(sha256)&&sha(providerSha256)&&Number.isSafeInteger(bytes)&&bytes>0&&path(name)&&
      path(provider)&&!provider.includes('/')&&provider.endsWith('.whl')&&path(pinSource)&&path(loader))
    assert(typeof url==='string'&&url.length<=2048)
    const link=new URL(url)
    assert(link.protocol==='https:'&&!link.username&&!link.password&&!link.port&&!link.search&&!link.hash&&
      link.href===url&&path(link.pathname.slice(1)),'expected a public, credential-free HTTPS cache source')
    const key=identity(file)
    assert(!reviewed.has(key),'duplicate cache source')
    reviewed.set(key,{ref,name,sha256,bytes,url,provider,providerSha256,pinSource,loader})
  }
  const used=new Set()
  for(const row of ledger.entries){
    if(row.status!=='formal')continue
    const config=row.installation
    for(const file of config.pythonCacheFiles??[]){
      if(file.source)continue
      const key=identity(file),reviewedFile=reviewed.get(key)
      if(!reviewedFile)continue
      assert(row.type==='cli'&&config.pythonGrantedRefs.includes(file.ref)&&
        (file.bytes===undefined||file.bytes===reviewedFile.bytes)&&
        ledger.wheelLocks?.[config.wheelLockSha256]?.[reviewedFile.provider]===reviewedFile.providerSha256,
        'cache source does not match the approved provider')
      used.add(key)
    }
  }
  return {schemaVersion:1,files:[...used].sort().map(key=>reviewed.get(key))}
}

// The installer receives the reviewed binary, never a build command.
// Only the normalized, pinned extension filename may be carried alongside
// the lock. Both the selected lock and the source manifest bind its bytes.
export function bindExtensions(records,reuse) {
  for (const {build} of records) if (build) {
    assert(reuse?.kind==='github-python' && reuse.revisionUrl===build.repository+'/tree/'+build.revision,
      'extension must come from the reviewed CLI revision')
  }
}

// Installation and failed-attempt locks may have been reviewed in separate
// stores. Never infer sources by looking for a matching filename on disk.
export async function reviewedWheelIndex(input) {
  const paths=Array.isArray(input)?input:[input]
  assert(paths.length && paths.every(p=>typeof p==='string' && p.trim()),'expected a reviewed wheel source file')
  const sources=new Map(),origins=new Map()
  for(const path of [...new Set(paths.map(p=>resolve(p)))].sort()){
    for(const [key,wheel] of await readWheelSources(path)){
      if(sources.has(key))assert.deepEqual(sources.get(key),wheel,'conflicting reviewed wheel source for '+wheel.filename)
      else sources.set(key,wheel)
      if(wheel.build){
        if(!origins.has(key))origins.set(key,[])
        origins.get(key).push(path)
      }
    }
  }
  return {sources,origins}
}

function selectedWheelSources(records){
  const body=asJson({schemaVersion:1,wheels:records})
  parseWheelSources(Buffer.from(body))
  return body
}

export async function bundleExtensions(files,scope,sourcesPath,records) {
  assert(['install','observations'].includes(scope))
  for (const wheel of records) {
    if (!wheel.build) continue
    const path='wheels/'+wheel.filename
    assert(/^[a-z][a-z0-9_]*-0\+g[a-f0-9]{40}-cp31[0-3]-cp31[0-3]-linux_x86_64\.whl$/.test(wheel.filename) &&
      validHash(wheel.sha256),'invalid extension wheel coordinate')
    const origins=typeof sourcesPath==='string'?[sourcesPath]:sourcesPath.get(wheel.filename.toLowerCase())
    assert(origins?.length,'missing reviewed extension source')
    let bytes
    for(const manifest of origins){
      const file=intakeChild(dirname(resolve(manifest)),path)
      const data=await readIntakeFile(file,true,maxBytes)
      if(!data)continue
      assert(data.length===wheel.bytes && hash(data)===wheel.sha256,'bundled extension wheel changed')
      await inspectWheelZip(file)
      bytes=data
    }
    assert(bytes,'missing reviewed extension wheel')
    files.set(scope+'/pinned_deps/'+path,bytes)
  }
}

// Generate a standard pip input alongside the original byte-exact lock.
// PyPI pins can come from a user's mirror. Other registries use the verified
// direct URL, never an extra index that changes resolution for every package.
export function requirementsText(wheels) {
  const labels=new Set()
  const lines=wheels.map(({project,version,indexUrl,url,sha256,build,filename})=>{
    assert(!labels.has(project),'duplicate distribution in lock')
    labels.add(project)
    if(build)assert(/^[a-z][a-z0-9_]*-0\+g[a-f0-9]{40}-cp31[0-3]-cp31[0-3]-linux_x86_64\.whl$/.test(filename) &&
      !url && !indexUrl && validHash(sha256),'invalid bundled requirement')
    const requirement=build ? './wheels/'+filename :
      indexUrl==='https://pypi.org/simple/' ? project+'=='+version : project+' @ '+url
    return requirement+' --hash=sha256:'+sha256
  })
  return lines.join('\n')+'\n'
}

function portableRequirements(files) {
  for (const scope of ['install','observations']) {
    const prefix=scope+'/pinned_deps/'
    const raw=files.get(prefix+'wheel-sources.json')
    if (!raw) continue
    const manifest=parseUnambiguousJson(raw)
    assert(validWheelSources(manifest),'invalid portable wheel source manifest')
    const sources=new Map(manifest.wheels.map(w=>[w.filename,w]))
    for (const [path,contents] of files) {
      if (!path.startsWith(prefix) || !path.endsWith('.txt')) continue
      const wheels=contents.trimEnd().split(/\r?\n/).map(line=>{
        const [sha256,relative]=line.split('  ')
        const filename=relative.replace(/^wheels\//,'')
        const source=sources.get(filename)
        assert(source?.sha256===sha256,'different distribution in lock')
        if(source.build)assert(relative==='wheels/'+filename && hash(files.get(prefix+relative))===sha256,'missing bundled extension')
        return source
      })
      files.set(scope+'/requirements/'+path.slice(prefix.length),requirementsText(wheels))
    }
  }
}

// Supplementary failed attempts explain the candidate. A successful preview
// belongs to a separate Entry. Neither can supply an accepted installation.
async function observationFiles(files,entries,root,providedSources,verify,ledger,sharedIndex) {
  const checked=new Set(),packages=new Map(),locks=new Map()
  async function addObservedLock(digest) {
    if (!digest) return
    const name=digest+'.txt'
    if (files.has('install/pinned_deps/'+name)) return ledger.wheelLocks[digest]
    if (locks.has(digest)) return locks.get(digest)
    const path=join(root,'pinned_deps',name)
    const lock=await wheelLock(path)
    const bytes=await readIntakeFile(path,false,128*1024)
    assert(lock.digest===digest && hash(bytes)===digest,'observation lock changed')
    const hashes=wheelHashes(lock)
    if (ledger.wheelLocks[digest]) assert.deepEqual(hashes,ledger.wheelLocks[digest],'unexpected observation lock')
    locks.set(digest,hashes)
    files.set('observations/pinned_deps/'+name,bytes.toString('utf8'))
    for (const [filename,sha] of Object.entries(hashes)) {
      assert(!packages.has(filename) || packages.get(filename)===sha,'conflicting observation wheel digest')
      packages.set(filename,sha)
    }
    return hashes
  }
  async function observeFailure({entryId,version,attempt}) {
    if (!attempt?.status) {
      // A lock from the original failed probe may also be archived. It
      // stays in observations unless the exact digest is already formal.
      const sha=attempt?.lockSha256
      if (sha && await readIntakeFile(join(root,'pinned_deps',sha+'.txt'),true,128*1024)) await addObservedLock(sha)
      return
    }
    if (verify) {
      const raw=await readIntakeFile(join(root,'reports',attempt.reportSha256+'.json'),false,maxBytes)
      assert(hash(raw)===attempt.reportSha256,'supplementary report changed')
      const report=parseUnambiguousJson(raw.toString('utf8'))
      assertPythonAttempt({entryId,version,attempt},report)
    }
    await addObservedLock(attempt.lockSha256)
  }
  for (const row of entries) {
    // Original checks and rescanned artifacts never share an identity or QA.
    await observeFailure(row)
    if (row.rescan?.failedCheck) {
      const check=row.rescan.failedCheck
      assert(check.attempt?.status==='failed' && check.entryId!==row.entryId && check.version!==row.version,
        'failed rescan must refer to a separate candidate')
      await observeFailure(check)
    }
    const preview=row.rescan?.preview
    const proposal=preview ?? row.rescan?.proposedScript
    if (!proposal || checked.has(proposal.entryId)) continue
    checked.add(proposal.entryId)
    const digest=proposal.wheelLockSha256
    const hashes=await addObservedLock(digest)
    if (!verify) continue
    if (!preview) {
      const buf=await readIntakeFile(join(root,'reports',proposal.reportSha256+'.json'),false,maxBytes)
      assert(hash(buf)===proposal.reportSha256,'script report changed')
      const failure=parseUnambiguousJson(buf.toString('utf8'))
      assert(failure.status==='failed' && failure.entryId===proposal.entryId && failure.entryVersion===proposal.version &&
        failure.attemptedWheelLockSha256===digest,'script report identity changed')
      continue
    }
    for (const check of preview.checks) {
      const report=await archivedReport(root,check.reportSha256)
      checkReport({...preview,type:'cli',installation:preview},report)
      const {details,revision}=report.outcome.plan
      assert(report.checkedAt===check.checkedAt && report.receiptSha256===check.receiptSha256 &&
        details.pythonRuntime===preview.pythonRuntime && details.pythonWheelLockSha256===digest &&
        revision===row.rescan.revision && details.bin===preview.name,'preview report changed')
      assert.deepEqual(details.dependencyIntegrities,hashes,'preview packages changed')
    }
  }
  if (packages.size) {
    const {sources,origins}=sharedIndex??await reviewedWheelIndex(providedSources??join(root,'pinned_deps/wheel-sources.json'))
    const wheels=[...packages.keys()].sort().map(name=>recordedWheel(sources,{name,sha256:packages.get(name)}))
    await bundleExtensions(files,'observations',origins,wheels)
    files.set('observations/pinned_deps/wheel-sources.json',selectedWheelSources(wheels))
  }
}

// As in install/pinned_deps, a system archive lock is a list of immutable
// package coordinates. This records the environment, never executes a package.
export async function runtimeArchive(dir,digest,pythonRuntime) {
  assert(validHash(digest) && /^\d+\.\d+\.\d+-linux-x86_64$/.test(pythonRuntime),'invalid runtime lock scope')
  const bytes=await readIntakeFile(join(dir,digest+'.json'),false,1024*1024)
  assert(hash(bytes)===digest,'runtime archive lock changed')
  const data=parseUnambiguousJson(bytes.toString('utf8'))
  assert(data.schemaVersion===1 && typeof data.policy==='string' && /^[a-z0-9][a-z0-9.-]{1,95}$/.test(data.policy) &&
    data.policy.startsWith('python-'+pythonRuntime.split('-')[0]+'-') &&
    Object.keys(data).every(k=>['schemaVersion','policy','archives'].includes(k)) &&
    Array.isArray(data.archives) && data.archives.length && data.archives.length<=256,'invalid runtime archive lock')
  const names=new Set()
  for (const a of data.archives) {
    assert(Object.keys(a).every(k=>['kind','package','version','filename','bytes','url','sha256'].includes(k)) &&
      a.kind==='deb' && typeof a.package==='string' && /^[a-z0-9][a-z0-9+.-]{1,119}$/.test(a.package) &&
      !names.has(a.package) && typeof a.version==='string' && /^[A-Za-z0-9][A-Za-z0-9.+~-]{0,127}$/.test(a.version) &&
      ['amd64','all'].some(arch=>a.filename===a.package+'_'+a.version+'_'+arch+'.deb') &&
      Number.isSafeInteger(a.bytes) && a.bytes>0 && validHash(a.sha256) && typeof a.url==='string' &&
      /^https:\/\/archive\.ubuntu\.com\/ubuntu\/pool\/(?:[a-z0-9][a-z0-9.+-]*\/){3}[a-zA-Z0-9_~+.-]+$/.test(a.url) &&
      a.url.endsWith('/'+a.filename),'unverified or unsafe runtime package coordinate')
    names.add(a.package)
  }
  return bytes
}

// Source reviews do not establish a platform. An optional fresh-inventory
// replay proves it without changing the report that established admission.
async function replayEvidence(root,entries,files) {
  const result=new Map()
  if (!root) return result
  const dir=join(root,'replay')
  const manifest=await read(join(dir,'replay.json'),true)
  if (!manifest) return result
  assert(manifest.schemaVersion===1 && manifest.scope==='single-entry-install-verify' &&
    Array.isArray(manifest.entries),'invalid replay evidence')
  const byId=new Map(entries.map(r=>[r.entryId,r]))
  for (const observation of manifest.entries) {
    const {entryId,version,reportSha256}=observation
    const row=byId.get(entryId),config=row?.installation
    assert(config && version===row.version && !result.has(entryId) &&
      reportSha256!==config.reportSha256,'duplicate, stale or unrelated replay')
    const report=await archivedReport(dir,reportSha256)
    checkReport(row,report)
    const details=report.outcome.plan.details
    assert(report.receiptSha256===observation.receiptSha256 && report.receiptSha256!==config.receiptSha256 &&
      report.platform && report.checkedAt===observation.checkedAt && observation.status==='passed' &&
      report.outcome.stages.installation.status==='passed' &&
      ['passed','not-applicable'].includes(report.outcome.stages.startup.status) &&
      details.pythonWheelLockSha256===config.wheelLockSha256 &&
      (!config.pythonRuntime || details.pythonRuntime===config.pythonRuntime) &&
      (report.independentPolicy?.sha256 ?? report.pythonPolicySha256)===config.checksSha256 &&
      (!config.checksSha256 || (report.independentCheck ?? report.pythonCheck)?.passed===true),
      'replay does not match admitted configuration')
    const {runtimeLockSha256}=observation
    if (runtimeLockSha256!==undefined) {
      assert(config.source.startsWith('user-cli:') && report.platform==='linux-x64','unexpected system dependency')
      const lock=await runtimeArchive(join(dir,'archives'),runtimeLockSha256,details.pythonRuntime)
      files.set('install/pinned_deps/'+runtimeLockSha256+'.json',lock.toString('utf8'))
    }
    result.set(entryId,{platform:report.platform,checkedAt:report.checkedAt,reportSha256,receiptSha256:report.receiptSha256,
      ...(runtimeLockSha256?{runtimeLockSha256}:{})})
  }
  return result
}

// The pinned executable and its manifest are a single approval. Do not
// substitute a sibling command from the same package during transfer.
export function verifyCommandSource(spec,receipt) {
  const {source,reuse,entry}=spec
  assert(entry.type==='cli'&&reuse.kind==='github-command'&&entry.config.source===receipt.entry.install?.source)
  const locator=parseGithubLocator(entry.config.source)
  const material=receipt.materials.filter(item=>item.source==='paper.json')
  assert.equal(material.length,1,'missing pinned command description')
  const paper=parseUnambiguousJson(material[0].content)
  assert(locator?.bin&&locator.bin===paper.bin&&!locator.skill&&locator.ref===paper.revision&&
    'https://github.com/'+locator.owner+'/'+locator.repo===paper.repository&&
    (locator.subpath??'')===(paper.subdirectory??''),'command locator does not identify the approved entry')
  assert(paper.repository===source.repository&&paper.revision===source.revision&&/^[0-9a-f]{40}$/.test(source.revision)&&
    reuse.sourceFiles.length>0&&reuse.sourceFiles.every(file=>validHash(file.sha256)&&paper.reads[file.path]===file.sha256),
    'pinned command source changed')
  return paper
}

// All installation file references are relative to the exported resources.
// Private input references use the separately supplied material directory.
// No sender-specific inventory, sandbox or cache paths are needed.
export function reusePlan({entry,source},sourceFiles,entryPath,hasSources) {
  const {config,version}=entry
  const {repository,revision}=source
  const lock=config.wheelLockSha256
  const python=config.source.startsWith('user-cli:')
  const kind=python?'github-python':config.source.startsWith('github:')?'github-command':'generated'
  const inputs={entry:'entries/'+version+'.json'}
  if (config.checksSha256) inputs.checks='checks/'+config.checksSha256+(python?'.json':'.mjs')
  const result={kind,inputs}
  if (kind==='generated') {
    assert(repository.startsWith('user-inventory:') && revision===version && !lock,'unexpected generated source')
  } else {
    assert(repository.startsWith('https://github.com/') && !repository.split('/').slice(3).some(s=>s==='.'||s==='..') &&
      /^[0-9a-f]{40}$/.test(revision) && sourceFiles && Object.keys(sourceFiles).length,'missing immutable Git source')
    result.revisionUrl=repository+'/tree/'+revision
    result.sourceFiles=Object.keys(sourceFiles).sort().map(path=>{
      intakeChild('/',path)
      assert(validHash(sourceFiles[path]),'invalid source file digest')
      const url=repository.replace('https://github.com/','https://raw.githubusercontent.com/')+
        '/'+revision+'/'+path.split('/').map(encodeURIComponent).join('/')
      return {path,sha256:sourceFiles[path],url}
    })
    if (python) {
      assert(Object.hasOwn(sourceFiles,entryPath) && entryPath.endsWith('.py'),'missing reviewed Python entry')
      result.entryPath=entryPath
    }
  }
  if (lock) {
    result.wheelLock='install/pinned_deps/'+lock+'.txt'
    if (hasSources) {
      result.wheelSources=wheelSourcePath
      result.requirements='install/requirements/'+lock+'.txt'
    }
  }
  return result
}

// The installation directory holds catalog YAML only. Extra provenance and
// download addresses are joined from the batch ledger when transferring inputs.
export function catalogDocument(view,name,profile,checkedAt,platform,replay) {
  const {entry:{config,type},source}=view
  const lock=config.wheelLockSha256,refs=config.requiredEnvRefs
  const install={kind:type,specifier:config.source,
    ...(type==='dsh-plugin'?{profile}:{}),
    ...(refs.length?{env_refs:refs,required_env_refs:[...refs]}:{}),
    ...(lock?{lock_file:'pinned_deps/'+lock+'.txt',lock_sha256:'sha256:'+lock}:{})}
  const tested=replay?.platform ?? platform
  return {schema_version:1,type,name,description:{en:name,zh:name},source,install,
    verification:{status:tested?'runtime-tested':'source-reviewed',checked_at:(replay?.checkedAt ?? checkedAt).slice(0,10),
      runtime_tested:Boolean(tested),...(tested?{tested_platforms:[tested]}:{}),
      evidence:['report sha256 '+config.reportSha256,'receipt sha256 '+config.receiptSha256,
        ...(replay?['replay report sha256 '+replay.reportSha256,'replay receipt sha256 '+replay.receiptSha256]:[]),
        ...(replay?.runtimeLockSha256?['runtime lock sha256 '+replay.runtimeLockSha256]:[])]}}
}

export function catalogView(document,row) {
  const {entryId,version,type,targetId,paperNumber,sourceSha256,draftId,reviewDigest,installation:config,
    distribution:{qaIdentity,reuse,supplementaryRuntime,replay}}=row
  const catalog=parseCatalogEntry(document,entryId,{entryId,version,specifier:config.source})
  assert(row.status==='formal' && catalog.type===type && catalog.install.specifier===config.source &&
    (catalog.install.lockSha256 ?? null)===(config.wheelLockSha256?'sha256:'+config.wheelLockSha256:null) &&
    catalog.verification.evidence.includes('receipt sha256 '+config.receiptSha256) &&
    catalog.verification.evidence.includes('report sha256 '+config.reportSha256),'installation record differs from the admitted version')
  assert.deepEqual(catalog.install.requiredEnvRefs ?? [],config.requiredEnvRefs,'different environment references')
  if (replay) {
    assert(validHash(replay.reportSha256) && validHash(replay.receiptSha256) &&
      catalog.verification.evidence.includes('replay report sha256 '+replay.reportSha256) &&
      catalog.verification.evidence.includes('replay receipt sha256 '+replay.receiptSha256) &&
      (!replay.runtimeLockSha256 || catalog.verification.evidence.includes('runtime lock sha256 '+replay.runtimeLockSha256)) &&
      catalog.verification.testedPlatforms?.includes(replay.platform),'unbound replay')
  }
  const view={schemaVersion:1,scope:'local-verification',paperNumber,sourceSha256,draftId,reviewDigest,
    graphDigest:(row.recheck ?? row.initial).graphDigest,source:catalog.source,qaIdentity,
    entry:{entryId,version,type,targetId,config},reuse,...(replay?.runtimeLockSha256?{runtimeLockSha256:replay.runtimeLockSha256}:{}),
    ...(supplementaryRuntime?{supplementaryRuntime}:{})}
  assert(validSpec(view),'invalid paper installation evidence: '+ajv.errorsText(validSpec.errors))
  return view
}

// Build the same QA observation for every registered component. A joint failure
// keeps the actual single-entry stages and binds the decision to the joint graph.
async function addQaRecord(records,row,proof) {
  const {implementation:impl,node,graphDigest,precondition}=proof
  // A missing resource produces a precondition report only. The graph deliberately
  // leaves its installation report blank until an actual installation attempt.
  const reportSha256=node?.reportSha256 ?? precondition?.reportSha256
  const last=row.recheck ?? row.initial
  assert(impl.id===row.entryId && impl.type===row.type && impl.userEntry?.version===row.version &&
    node?.origin==='generated' && node.targetId===row.targetId && node.entryId===row.entryId &&
    node.version===row.version && node.runStatus===row.status && graphDigest===last.graphDigest &&
    node.reportSha256===last.reportSha256 && validHash(reportSha256),'missing or inconsistent QA evidence')
  const report=proof.inventory ? parseUnambiguousJson((await paperReport(proof.inventory,{...node,reportSha256})).toString('utf8'))
    : await archivedReport(proof.dir,reportSha256)
  if (precondition) {
    assert(!node.reportSha256 && node.missingResources?.length && report.preconditionOnly===true &&
      report.status==='configure' && precondition.entryVersion===row.version,'invalid resource precondition')
    assert.deepEqual(report.missingResources,node.missingResources,'resource precondition changed')
  }
  const identity=entryQaIdentity(impl)
  assert(!records.has(identity),'duplicate QA identity')
  const passed=report.status==='passed'
  assert(report.kind==='dsh-med-user-entry-install-check' && report.entryId===row.entryId &&
    report.entryVersion===row.version && ['passed','failed','configure'].includes(report.status) &&
    (passed ? node.installationStatus==='formal' && report.preconditionOnly===false && report.outcome?.status==='installed'
      : node.installationStatus==='candidate' && row.status==='candidate'),'inconsistent QA report')
  const jointFailure=passed && row.status!=='formal'
  if (passed) assert(['installation','activation','startup'].every(key=>typeof report.outcome.stages?.[key]?.status==='string'),
    'incomplete installation stages')
  const qa=passed ? buildInstallQaObservation({entryId:row.entryId,outcome:report.outcome,layer:'user',
    verificationMode:'startup',credentialGatedStartupDeferred:false,missingEnvRefs:[],diskReceiptSha256:report.receiptSha256})
    : {status:report.status,verificationMode:'startup',installation:report.outcome?.stages?.installation?.status ?? 'unverified',
        startup:report.outcome?.stages?.startup?.status ?? 'unverified'}
  const record=entryQaRecord(identity,{...qa,status:jointFailure?'failed':qa.status,observedAt:report.checkedAt,
    evidenceSha256:jointFailure?graphDigest:passed?report.receiptSha256:reportSha256})
  assert(record.eligible===(row.status==='formal'),'QA policy and selected installation disagree')
  records.set(identity,record)
  return {report,identity}
}

export async function paperResourceFiles(ledger,evidence,runtimeRoot,wheelSources,candidates,observations) {
  const runtime=await runtimeEvidence(runtimeRoot,ledger.entries)
  const exported={...ledger,entries:ledger.entries.map(row=>({...row}))}
  const files=new Map(),records=new Map(),admitted=[]
  const failures=new Map()
  const replays=await replayEvidence(runtimeRoot,ledger.entries,files)
  const seen=new Set()
  for (const row of exported.entries) {
    const {entryId,version,type,targetId,paperNumber,installation:config}=row
    if (row.status!=='formal') {
      assert(row.status==='candidate' && !config,'unexpected candidate installation')
      const proof=observations?.contexts?.get(entryId)?.qaProof
      if (proof) {
        const {report}=await addQaRecord(records,row,proof)
        if (report.status==='failed' && report.preconditionOnly===false && (type==='cli' || type==='dsh-plugin')) {
          const pluginRepair=type==='dsh-plugin' && await pluginRepairObservation(row,observations.contexts.get(entryId),report)
          failures.set(entryId,{entryId:report.entryId,version:report.entryVersion,reportSha256:proof.node.reportSha256,repairStage:report.repairStage,
            ...(pluginRepair?{pluginRepair}:{}),
            source:report.source,reason:report.reason})
        }
      } else assert(!(row.recheck ?? row.initial)?.reportSha256,'missing candidate QA report')
      continue
    }
    const proof=evidence.get(entryId)
    const {implementation:impl,node}=proof ?? {}
    const last=row.recheck ?? row.initial
    assert(config && validTarget(targetId) && !seen.has(entryId) && validHash(config.reportSha256) &&
      last.installationStatus==='formal' && last.reportSha256===config.reportSha256 &&
      node?.origin==='generated' && node.runStatus==='formal' && node.installationStatus==='formal' &&
      node.entryId===entryId && node.targetId===targetId && node.version===version && node.reportSha256===config.reportSha256 &&
      proof.graphDigest===last.graphDigest && impl?.type===type && impl.id===entryId &&
      impl.userEntry?.version===version,'missing or inconsistent formal evidence')
    seen.add(entryId)
    const key=entryId.split('/').at(-1)
    const {repository,revision}=impl.source
    assert(impl.componentId==='user:'+key && (repository==='user-inventory:'+key
      ? revision===version : /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository) &&
        /^[a-f0-9]{40}$/.test(revision) && (!config.revision || config.revision===revision)),
      'paper source identity changed')
    const {report,identity:qaIdentity}=await addQaRecord(records,row,proof)
    checkReport(row,report)
    assert(report.receiptSha256===config.receiptSha256,'installation receipt does not match the selected report')
    admitted.push({...impl,trust:'formal'})
    const supplement=runtime.get(entryId)
    if (supplement) assert(supplement.checkedAt>=report.checkedAt,'runtime observation predates installation')
    const spec={source:{repository,revision},entry:{entryId,version,type,targetId,config}}
    const {details}=report.outcome.plan
    if (type==='cli') {
      assert(details.repository===repository && report.outcome.plan.revision===revision,'CLI source differs from installation')
      if (node.pythonProject) assert.deepEqual(details.sourceEvidence,
        Object.fromEntries(node.pythonProject.files.map(f=>[f.path,f.sha256])),'Python files changed after review')
    }
    const reuse=reusePlan(spec,details.sourceEvidence,node.pythonProject?.entry,Boolean(wheelSources))
    const file='install/specs/'+[paperNumber,type,targetId,key].join('__')+'.yml'
    const replay=replays.get(entryId)
    if (replay) assert(replay.checkedAt>=report.checkedAt,'replay predates admission')
    const document=catalogDocument(spec,config.name ?? impl.name,report.outcome.plan.profile,report.checkedAt,report.platform,replay)
    const yaml=stringify(document,{lineWidth:0})
    row.distribution={file,sha256:hash(yaml),qaIdentity,reuse,...(supplement?{supplementaryRuntime:supplement}:{}),...(replay?{replay}:{})}
    catalogView(document,row)
    files.set(file,yaml)
    await addLock(files,ledger,config,proof)
  }
  assert(seen.size===ledger.current.formal && seen.size===evidence.size,'incomplete paper installations')
  const policy=parseEntryQaPolicy({schemaVersion:1,records:Object.fromEntries([...records].sort(([a],[b])=>a<b?-1:1))})
  validateFormalEntryQa(admitted,policy)
  // One export must use a single reviewed view of the explicitly supplied
  // manifests. Automatic fallbacks for the two directories stay separate.
  const wheelIndex=wheelSources ? await reviewedWheelIndex(wheelSources) : undefined
  if (wheelIndex) {
    const {sources,origins}=wheelIndex
    const selected=new Map()
    for (const path of files.keys()) {
      const id=/^install\/pinned_deps\/([a-f0-9]{64})\.txt$/.exec(path)?.[1]
      if (!id) continue
      for (const [name,sha256] of Object.entries(ledger.wheelLocks[id])) {
        selected.set(name,recordedWheel(sources,{name,sha256}))
      }
    }
    for(const row of exported.entries) {
      const lock=row.installation?.wheelLockSha256
      if(!lock)continue
      bindExtensions(Object.keys(ledger.wheelLocks[lock]).map(name=>selected.get(name)),row.distribution?.reuse)
    }
    await bundleExtensions(files,'install',origins,selected.values())
    if (selected.size) files.set(wheelSourcePath,selectedWheelSources([...selected.keys()].sort().map(name=>selected.get(name))))
  }
  if (observations?.cacheSources) {
    const cache=cacheSourceRecords(ledger,observations.cacheSources)
    if(cache.files.length)files.set(cacheSourcePath,asJson(cache))
  }
  if (candidates?.entries.length) {
    candidates={...candidates,entries:candidates.entries.map(row=>{
      assert(!Object.hasOwn(row,'pluginRepair'),'Plugin repair observations must be derived from the selected report')
      const observed=failures.get(row.entryId)
      const current=installationFailureAction(row,observed)
      if(observed?.pluginRepair){
        assert(current.basisReportSha256===observed.reportSha256 && current.version===observed.version)
        return {...current,pluginRepair:observed.pluginRepair}
      }
      return current
    })}
    assert(validCandidates(candidates),'invalid candidate observation: '+ajv.errorsText(validCandidates.errors))
    const remaining=new Map(ledger.entries.filter(e=>e.status==='candidate').map(e=>[e.entryId,e]))
    for (const row of candidates.entries) {
      const original=remaining.get(row.entryId)
      const proof=observations?.contexts?.get(row.entryId)?.qaProof
      assert.deepEqual(row.requiredResources,observations?.contexts?.get(row.entryId)?.requiredResources,
        'resource declarations differ from reviewed component')
      assert(row.preconditionSha256===proof?.precondition?.reportSha256 && row.qaIdentity===(proof && entryQaIdentity(proof.implementation)) &&
        (!row.qaIdentity || policy.records[row.qaIdentity]?.eligible===false),'candidate QA identity changed')
      assert(original && remaining.delete(row.entryId) && ['paperNumber','type','targetId','reviewDigest','version']
        .every(k=>original[k]===row[k]),'candidate version changed')
    }
    assert(!remaining.size,'incomplete candidate observations')
    if (candidates.entries.some(r=>r.attempt?.status || observations && r.attempt?.lockSha256 || r.rescan?.failedCheck || r.rescan?.preview || r.rescan?.proposedScript)) {
      assert(observations,'missing candidate evidence')
      await observationFiles(files,candidates.entries,observations.root,observations.sources,observations.verify,ledger,
        observations.sources===wheelSources ? wheelIndex : undefined)
    }
    files.set(candidatePath,asJson(candidates))
  }
  portableRequirements(files)
  files.set(policyPath,asJson(policy))
  files.set('paper-components.json',asJson(exported))
  return files
}

const generated=/^(?:(?:install|observations)\/pinned_deps\/wheels\/[a-z][a-z0-9_]{0,79}-0\+g[a-f0-9]{40}-cp31[0-3]-cp31[0-3]-linux_x86_64\.whl|(?:install|observations)\/requirements\/[a-f0-9]{64}\.txt|observations\/(?:candidates\.json|pinned_deps\/(?:[a-f0-9]{64}\.txt|wheel-sources\.json))|paper-components\.json|policies\/entry-qa-policy\.json|install\/(?:specs\/\d+__(?:skill|cli|dsh-plugin)__[a-z][a-z0-9-]{0,63}__[a-f0-9]{24}\.yml|pinned_deps\/(?:[a-f0-9]{64}\.(?:txt|json)|(?:wheel|cache)-sources\.json)))$/

// Only retire files owned by the previous successful export. Keep handwritten
// notes out of the checksum list and reject edits or symlinks before writing.
function resourceLayout(files) {
  const dirs=['install','observations'].map(scope=>scope+'/pinned_deps/wheels')
  const create=dirs.filter(dir=>[...files.keys()].some(k=>dirname(k)===dir))
  return {allowed:generated,managedDirs:formats.concat(dirs),createDirs:formats.concat('policies','observations',create)}
}

export function writePaperResources(out,files,readme) {
  return writeSnapshot(out,files,readme,resourceLayout(files))
}

const controlPath=/^(?:inventory\.json|candidates\.json|plugins\/[a-f0-9]{24}\/[a-f0-9]{64}\/(?:index\.mjs|tests\.mjs|manifest\.json)|checks\/[a-f0-9]{24}\/(?:[a-f0-9-]{36}\/(?:result|receipt)\.json|independent\/[a-f0-9-]{36}\.mjs))$/
function controlLayout(files) {
  const dirs=[...new Set([...files.keys()].map(name=>dirname(name)).filter(s=>s!=='.'))]
  return {allowed:controlPath,managedDirs:dirs,createDirs:dirs}
}
export function writePaperControls(out,files) {
  return writeSnapshot(out,files,undefined,controlLayout(files))
}

// Only retire ancestors of a previously published file. Never enumerate
// unrelated subtrees or remove a directory that still contains anything.
async function retireEmptyDirs(out,previous,createDirs) {
  const retained=new Set(createDirs.map(d=>intakeChild(out,d)))
  const dirs=new Set()
  for (const name of previous.keys()) {
    let dir=dirname(intakeChild(out,name))
    while (dir!==out && !retained.has(dir)) {
      dirs.add(dir)
      dir=dirname(dir)
    }
  }
  for (const dir of [...dirs].sort((a,b)=>b.length-a.length)) {
    await assertIntakePath(dir)
    await rmdir(dir).catch(error=>{
      if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code)) throw error
    })
  }
}

function snapshotManifest(raw,allowed) {
  const entries=new Map()
  if(raw)for(const line of raw.toString().trimEnd().split(/\r?\n/)) {
    const match=/^([0-9a-f]{64})  (\S+)$/.exec(line)
    assert(match && allowed.test(match[2]) && !entries.has(match[2]),'invalid paper export manifest')
    entries.set(match[2],match[1])
  }
  return entries
}

// Both bulk staging and single-entry reuse read from one committed manifest.
// The latter need not load the entire catalog of unrelated locks and checks.
export async function openPaperSnapshot(root,kind) {
  assert(kind==='domain_resources' || kind==='runtime_controls')
  const path=join(root,'SHA256SUMS')
  const raw=await readIntakeFile(path,false,16*1024*1024)
  // Private handoffs can also checksum receipts and other evidence. Parse
  // every path for traversal and duplicates, but never open those sidecars
  // as installation inputs or accept them in a writer-owned snapshot.
  const entries=snapshotManifest(raw,/^[A-Za-z0-9][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_+.-]*)*$/)
  const allowed=kind==='domain_resources'?generated:controlPath
  const verifyDigest=(name,digest)=>{
    assert(allowed.test(name),'invalid paper export manifest')
    assert(entries.has(name),'uncommitted paper export path: '+name)
    assert.equal(digest,entries.get(name),'changed staged paper export: '+name)
  }
  return {
    names:[...entries.keys()],
    verifyDigest,
    async get(name,limit=64*1024*1024) {
      assert(entries.has(name),'uncommitted paper export path: '+name)
      assert(allowed.test(name),'invalid paper export manifest')
      const bytes=await readIntakeFile(intakeChild(root,name),false,limit)
      verifyDigest(name,hash(bytes))
      return bytes
    },
    async confirm(){
      assert(raw.equals(await readIntakeFile(path,false,16*1024*1024)),'paper export manifest changed')
    }
  }
}

export async function verifiedPaperSnapshot(root,kind) {
  const snapshot=await openPaperSnapshot(root,kind)
  const files=new Map()
  for(const name of snapshot.names)files.set(name,await snapshot.get(name))
  await snapshot.confirm()
  return files
}

function assertOutput(out,files,allowed) {
  const protectedRoots=[dirname(repoPath('entryIndex')),join(PACKAGE_ROOT,'runtime_controls')]
  assert(out!==PACKAGE_ROOT && !protectedRoots.some(dir=>out===dir || out.startsWith(dir+sep)),'refusing to write the official catalog')
  for (const name of files.keys()) assert(allowed.test(name),'invalid paper export path')
}

// A previous run can stop between two file renames and the manifest commit.
// A destination may contain bytes of the last manifest or of the exact new
// snapshot. Anything else, including an unrelated file, fails before writing.
export async function preflightPaperSnapshot(root,kind,files) {
  assert(kind==='domain_resources'||kind==='runtime_controls')
  const layout=kind==='domain_resources'?resourceLayout(files):controlLayout(files)
  const out=resolve(root)
  assertOutput(out,files,layout.allowed)
  await assertIntakePath(out)
  await planSnapshot(out,files,layout)
}

async function planSnapshot(out,files,{allowed,managedDirs}) {
  const sums=join(out,'SHA256SUMS')
  const prior=await readIntakeFile(sums,true,16*1024*1024)
  const previous=snapshotManifest(prior,allowed)
  const managed=new Set(managedDirs)
  for (const dir of managed) {
    const target=join(out,dir)
    await assertIntakePath(target)
    for (const name of await readdir(target).catch(error=>{if(error.code==='ENOENT')return [];throw error})) {
      const file=dir+'/'+name
      if(managed.has(file) && [...previous.keys(),...files.keys()].some(k=>dirname(k)===file))continue
      assert(previous.has(file) || files.has(file),'unexpected file in paper installation output')
    }
  }
  const changed=new Map(),stale=[]
  for (const name of new Set([...previous.keys(),...files.keys()])) {
    assert(allowed.test(name),'invalid paper export path')
    const path=intakeChild(out,name)
    const raw=await readIntakeFile(path,true,64*1024*1024)
    const next=files.get(name)
    if (raw && next!==undefined && raw.equals(Buffer.from(next))) continue
    assert(!raw || previous.get(name)===hash(raw),'refusing to overwrite a modified or unrelated file: '+name)
    if (next!==undefined) changed.set(path,{next,expected:raw?hash(raw):undefined})
    else if (raw) stale.push({path,expected:previous.get(name)})
  }
  return {sums,prior,previous,changed,stale}
}

async function writeSnapshot(out,files,readme,layout) {
  out=resolve(out)
  assertOutput(out,files,layout.allowed)
  const {createDirs}=layout
  await directory(out)
  await withIntakeFileLock(join(out,'.paper-export.lock'),async assertOwned=>{
    const {sums,prior,previous,changed,stale}=await planSnapshot(out,files,layout)
    const verifyManifest=async()=>{
      await assertOwned()
      const current=await readIntakeFile(sums,true,16*1024*1024)
      assert(prior?current?.equals(prior):!current,'paper export manifest changed')
    }
    const verifyNotes=async()=>{
      if (readme) assert(readme.prior.equals(await readIntakeFile(join(out,'README.md'),false,2*1024*1024)),
        'installation README changed during export')
    }
    await verifyNotes()
    await assertOwned()
    for (const dir of createDirs) await directory(join(out,dir))
    for (const [path,{next,expected}] of changed) await atomicWrite(path,next,async()=>{
      await assertOwned()
      const raw=await readIntakeFile(path,true,64*1024*1024)
      assert.equal(raw?hash(raw):undefined,expected,'paper export file changed during write')
    })
    // Verify the replacement bytes on disk before retiring a single old
    // spec, lock or check. Publish SHA256SUMS only after this succeeds.
    for(const [name,bytes] of files) {
      const raw=await readIntakeFile(intakeChild(out,name),false,64*1024*1024)
      assert(raw.equals(Buffer.from(bytes)),'paper export failed read-back: '+name)
    }
    await verifyManifest()
    for (const {path,expected} of stale) {
      const bytes=await readIntakeFile(path,false,64*1024*1024)
      assert.equal(hash(bytes),expected,'retired file changed during export')
      await unlink(path)
    }
    if (previous.size) await retireEmptyDirs(out,previous,createDirs)
    const content=[...files.keys()].sort().map(k=>hash(files.get(k))+'  '+k+'\n').join('')
    if (prior?.toString()!==content) await atomicWrite(sums,content,verifyManifest)
    if (readme && readme.prior.toString()!==readme.updated) await atomicWrite(join(out,'README.md'),readme.updated,verifyNotes)
  })
}

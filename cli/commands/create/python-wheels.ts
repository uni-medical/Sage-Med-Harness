// LOCKED: false
import assert from 'node:assert/strict'
import {copyFile, lstat, mkdir, mkdtemp, rename, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,isAbsolute,join,relative} from 'node:path'
import {assertIntakePath,intakeHash,readIntakeFile} from '../../core/shared/fs-lock.js'
import {remainingProcessTimeout,run} from '../../core/shared/process.js'
import type {PythonDependency} from './paper2plugin/python-project.js'
import {pythonExecutable} from './paper2plugin/python-entries.js'
import {normalizePythonName,pythonCommand,venvPython,venvPipCommand} from '../../core/installer/engine/python.js'
import {inspectWheelZip} from '../../core/installer/engine/cli-zip.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'
import {object,parseUnambiguousJson} from '../metaharness/manifest.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {copyExtensionLibraries} from './python-grants.js'

export type WheelLock=NonNullable<Awaited<ReturnType<typeof wheelLock>>>

export function restoreRecordedWheels() {
  return process.env.DSH_MED_PYTHON_WHEEL_FETCH==='recorded' && process.env.DSH_MED_OFFLINE!=='1' &&
    Boolean(process.env.DSH_MED_PYTHON_WHEEL_LOCK || process.env.DSH_MED_PYTHON_WHEEL_STORE)
}

// A user-supplied lock is an explicit choice of runtime. Never build packages
// or turn import names, upstream requirements, URLs or pip directives into argv.
export async function wheelLock(path=process.env.DSH_MED_PYTHON_WHEEL_LOCK) {
  if (!path) return
  assert(isAbsolute(path),'expected absolute DSH_MED_PYTHON_WHEEL_LOCK')
  const raw=(await readIntakeFile(path,false,128*1024))!
  const lines=raw.toString('utf8').trimEnd().split(/\r?\n/)
  assert(lines.length>=1 && lines.length<=256,'invalid wheel lock size')
  const names=new Set<string>()
  const wheels=lines.map(line=>{
    const match=/^([a-f0-9]{64})  ((?:wheels\/)?([A-Za-z0-9][a-zA-Z0-9_+.-]{1,215}\.whl))$/.exec(line)
    assert(match && !names.has(match[3]!.toLowerCase()),'expected unique SHA-256 and local .whl filename')
    names.add(match[3]!.toLowerCase())
    return {sha256:match[1]!,name:match[3]!,file:join(dirname(path),match[2]!)}
  })
  return {digest:intakeHash(raw),wheels,path}
}

export const wheelHashes=(lock:WheelLock)=>Object.fromEntries(lock.wheels.map(w=>[w.name,w.sha256]))

// Dispatch hint only. No archive is opened, restored or authorized here.
// Missing local files may require a large recorded-source download. Let the
// installer diagnose them normally, reserving the busy slot in the meantime.
export async function storageIntensiveWheels(lock:WheelLock) {
  const {regularWheelLimit}=await import('./python-wheel-sources.js')
  const directories=new Set<string>()
  let total=0
  for(const {file} of lock.wheels){
    const directory=dirname(file)
    if(!directories.has(directory)){
      await assertIntakePath(directory)
      directories.add(directory)
    }
    const info=await lstat(file).catch(error=>{
      if(error.code!=='ENOENT')throw error
    })
    if(!info?.isFile() || !Number.isSafeInteger(info.size) || info.size<=0)return true
    total+=info.size
    if(total>=regularWheelLimit)return true
  }
  return false
}

// Only compare an unambiguous distribution whose normalized name equals
// the observed import. A different distribution can expose the same module.
export function wheelRelease(module:string,files:string[]) {
  return distributionRelease(module.split('.')[0]!,files)
}

// Distribution metadata may name a dotted project. A dot in an import
// separates modules, while a dot in a distribution is normalized as a dash.
export function distributionRelease(distribution:string,files:string[]) {
  const key=normalizePythonName(distribution)
  const releases=files.filter(file=>normalizePythonName(file.split('-')[0]!)===key)
  if (releases.length!==1) return
  const version=releases[0]!.split('-')[1]
  if (version && /^[0-9][\w.+!]{0,99}$/.test(version)) return version
}

// An exact numeric pin in a requirements file describes a source snapshot.
// Project metadata, bounds, exclusions and explicit builds remain mandatory.
function sourcePin(dep:PythonDependency,files:string[]) {
  const d=dep.declaration
  if (!d || !/(?:^|\/)requirements\.txt$/.test(d.file)) return
  const pin=/^([\w.-]+)\s*==\s*(\d+(?:\.\d+)*)$/.exec(d.requirement)
  if (!pin || normalizePythonName(pin[1]!)!==normalizePythonName(dep.module)) return
  const version=wheelRelease(dep.module,files)
  if (!version) return
  const release=(v:string)=>v.split('+')[0]!.replace(/(?:\.0)+$/,'')
  return {declared:d.requirement,installed:version,same:release(pin[2]!)===release(version)}
}

export function failedSourcePin(dependencies:PythonDependency[],module:string,prior:WheelLock) {
  const dep=dependencies.find(d=>d.module===module.split('.')[0])
  if (dep?.scope==='direct' && sourcePin(dep,prior.wheels.map(w=>w.name))?.same) return dep.module
}

export function pythonPinChanges(dependencies:PythonDependency[],files:string[]) {
  return dependencies.flatMap(dep=>{
    const pin=sourcePin(dep,files)
    return pin && !pin.same ? [{declared:pin.declared,installed:pin.installed}] : []
  })
}

// Exact CPython ABI tags can require an older installed interpreter. The
// stable ABI (abi3) and pure wheels impose no such exact minor restriction.
// The full set of platform tags is still checked by packaging and pip.
export function wheelMinor(lock:Pick<WheelLock,'wheels'>) {
  const minors=new Set<string>()
  for (const w of lock.wheels) {
    const tag=/-cp3(1[0-4])-cp3\1t?-[a-zA-Z0-9_.]+\.whl$/.exec(w.name)
    if (tag) minors.add('3.'+tag[1])
  }
  if (minors.size===1) return [...minors][0]
}

// Run the shared installer's discovery in an empty directory, away from
// repository files. No package or model response can supply an executable.
export async function wheelInterpreter(minor?:string) {
  // Bare python3 on PATH may resolve into an unrelated Conda home.
  // Use the installer's interpreter selection in the restricted probe.
  if (!minor && process.env.DSH_MED_PYTHON===undefined && process.env.DSH_MED_PYTHON_PROBE_SANDBOX!=='bwrap') return [pythonExecutable()]
  const cwd=await mkdtemp(join(tmpdir(),'paper-python-'))
  try {
    return await pythonCommand(run,cwd,undefined,minor ? '=='+minor+'.*' : undefined)
  } finally {await rm(cwd,{recursive:true,force:true})}
}

// Recover receipt-only and exported locks from an explicitly selected
// store. Only a byte-identical lock can supply its local wheel paths.
async function externalLock(lock:WheelLock) {
  const store=process.env.DSH_MED_PYTHON_WHEEL_STORE
  if (!store) return lock
  // An explicitly selected recovery store must not shadow a complete cache.
  let missing=false
  for (const wheel of lock.wheels) {
    await assertIntakePath(wheel.file)
    const info=await lstat(wheel.file).catch(error=>{if(error.code!=='ENOENT') throw error})
    if (!info) missing=true
    else assert(info.isFile(),'invalid installed Python wheel')
  }
  if (!missing) return lock
  assert(isAbsolute(store),'expected absolute DSH_MED_PYTHON_WHEEL_STORE')
  const file=join(store,lock.digest+'.txt')
  if (!await readIntakeFile(file,true,128*1024)) return lock
  const external=await wheelLock(file)
  assert(external?.digest===lock.digest,'exported Python wheel lock changed')
  return external
}

// A cache never grants permission to use a wheel set. Only an explicit lock
// or the last successful report for this exact Entry version selects one.
export async function installedWheelLock(row:UserEntry,root:string) {
  const check=row.installationCheck
  if (!check || check.status!=='passed' || check.entryVersion!==row.version) return
  const bytes=(await readIntakeFile(join(root,check.report),false,16*1024*1024))!
  assert(intakeHash(bytes)===check.reportSha256,'installation report changed')
  const report=object(parseUnambiguousJson(bytes.toString()))
  assert(report.kind==='dsh-med-user-entry-install-check' && report.entryId===row.id && report.entryVersion===row.version &&
    report.status==='passed' && report.preconditionOnly===false,'unexpected installation report')
  const {pythonWheelLockSha256:digest,dependencyIntegrities}=object(object(object(report.outcome).plan).details)
  if (!digest) return
  assert(typeof digest==='string' && /^[0-9a-f]{64}$/.test(digest),'invalid recorded Python wheel lock')
  const lock=await wheelLock(join(root,'python-wheels',digest,'wheel-digests'))
  assert(lock?.digest===digest && snapshotDigest(wheelHashes(lock))===snapshotDigest(dependencyIntegrities),'recorded Python lock changed')
  return externalLock(lock)
}

// Batch checks and recorded-source recovery keep only the lock. Ordinary
// offline checks can keep verified wheels for a later disconnected install.
async function cacheWheels(root:string,lock:WheelLock,stage?:string,records?:readonly unknown[]) {
  const dest=join(root,lock.digest), file=join(dest,'wheel-digests')
  const prior=await readIntakeFile(file,true,128*1024)
  if (prior) {
    assert(intakeHash(prior)===lock.digest,'cached Python wheel lock changed')
    return
  }
  const raw=(await readIntakeFile(lock.path,false,128*1024))!
  assert(intakeHash(raw)===lock.digest,'Python wheel lock changed during installation')
  await assertIntakePath(root)
  await mkdir(root,{recursive:true,mode:0o700})
  await assertIntakePath(root)
  const temp=await mkdtemp(join(root,'.prepare-'))
  try {
    if(records)await writeFile(join(temp,'wheel-sources.json'),JSON.stringify({schemaVersion:1,wheels:records}),{flag:'wx',mode:0o600})
    if (stage) await mkdir(join(temp,'wheels'),{mode:0o700})
    if (stage) for(const w of lock.wheels) {
      const target=join(temp,relative(dirname(lock.path),w.file))
      await copyFile(join(stage,w.name),target)
    }
    await writeFile(join(temp,'wheel-digests'),raw,{flag:'wx',mode:0o600})
    await assertIntakePath(dest)
    try {await rename(temp,dest)}
    catch (error) {
      if (!['EEXIST','ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      assert(intakeHash((await readIntakeFile(file,false,128*1024))!)===lock.digest,'concurrent wheel store changed')
    }
  } finally {await rm(temp,{recursive:true,force:true})}
}

export type WheelConflict={owner:string;required:string;installed:string|null;observedAt?:'import'}

// Only structured distribution and version fields cross the pip boundary.
// Unexpected output still fails the check but is never forwarded to a model.
export function pipConflicts(stdout:string): WheelConflict[] {
  const conflicts:WheelConflict[]=[]
  const name=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/
  const version=/^[0-9][a-zA-Z0-9_.+!-]{0,49}$/
  for (const line of stdout.split(/\r?\n/)) {
    if (conflicts.length>=8) break
    if (line.length>512 || /\bsk-[a-zA-Z0-9_-]+/i.test(line)) continue
    const missing=/^(\S+) (\S+) requires (\S+), which is not installed\.$/.exec(line)
    const incompatible=/^(\S+) (\S+) has requirement (\S+), but you have (\S+) (\S+)\.$/.exec(line)
    const fields=missing ?? incompatible
    if (!fields) continue
    const [,pkg,v,required,installed,actual]=fields
    if (!pkg || !v || !required || !name.test(pkg) || !version.test(v)) continue
    const dependency=required.split(/[<>=!~]/,1)[0]!
    if (!name.test(dependency)) continue
    if (incompatible) {
      if (!installed || !actual || !name.test(installed) || !version.test(actual) ||
          normalizePythonName(dependency)!==normalizePythonName(installed)) continue
      const rules=required.slice(dependency.length).split(',')
      if (rules.length>8 || rules.some(rule=>!/^(?:==|!=|~=|[<>]=?)[0-9][a-zA-Z0-9_.+!*-]{0,49}$/.test(rule))) continue
    } else if (dependency!==required) continue
    conflicts.push({owner:pkg+'=='+v,required,installed:installed ? installed+'=='+actual : null})
  }
  return conflicts
}

// Some binary extensions only check versions at import time. Do not send
// raw exception text to the author. Both releases must match the active lock.
export function importVersionConflict(stderr:string,files:string[]):WheelConflict|undefined {
  const last=stderr.trimEnd().split(/\r?\n/).at(-1)
  if (!last || last.length>300) return
  const match=/^(?:ImportError|RuntimeError): ([A-Za-z0-9][A-Za-z0-9_.-]{0,99}) requires ([A-Za-z0-9][A-Za-z0-9_.-]{0,99})(?: ([0-9][\w.+!]{0,49}) or (newer|higher|later)|\s*(>=|<=|==|!=|<|>)\s*([0-9][\w.+!]{0,49})), (?:but )?found ([0-9][\w.+!]{0,49})$/.exec(last)
  if (!match) return
  const owner=normalizePythonName(match[1]!), dependency=normalizePythonName(match[2]!)
  if (owner===dependency || owner.includes('.') || dependency.includes('.')) return
  const release=wheelRelease(owner,files),installed=wheelRelease(dependency,files)
  if (!release || !installed || installed!==match[7]) return
  return {owner:owner+'=='+release,required:dependency+(match[5] ?? '>=')+(match[3] ?? match[6]),
    installed:dependency+'=='+installed,observedAt:'import'}
}

export class WheelDependencyConflict extends Error {
  constructor(readonly conflicts:WheelConflict[]) {
    const issue=conflicts[0]
    super(issue?.observedAt==='import' ? 'Python 启动时依赖版本不兼容。'+issue.owner+' 要求 '+issue.required+'，当前为 '+issue.installed+'。'
      : '已核验的 Python 依赖组合未通过 pip check，请核对缺失的间接依赖和版本约束。')
  }
}

// Only the interpreter's own venv bootstrap can rule out its Python version.
// Do not forward its output, which may contain private installation paths.
export class WheelBootstrapFailure extends Error {
  constructor(readonly python:string) {
    super('Python '+python+' 无法初始化虚拟环境。请核对该解释器的 venv 和 ensurepip，或提供其他兼容的本地解释器。')
  }
}

export async function preparePythonWheels(root:string,host:{path:string;runtime:string},lock:WheelLock,cache?:string,fetchMissing=false,onReuse?:(digest:string)=>void) {
  const reviewed=(await wheelLock(lock.path))!
  assert(reviewed.digest===lock.digest && snapshotDigest(reviewed.wheels)===snapshotDigest(lock.wheels),'reviewed Python lock changed')
  const env={PATH:process.env.PATH,PIP_CONFIG_FILE:process.platform==='win32'?'NUL':'/dev/null',
    ...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}
  const python=venvPython(root)
  const marker=join(root,'venv','.reviewed-wheels')
  const prior=await readIntakeFile(marker,true,128)
  if (prior) {
    assert(prior.toString()===lock.digest,'Python wheel lock changed')
    await assertIntakePath(python)
    return python
  }
  if (cache && onReuse) {
    const base=await (await import('./python-check-base.js')).checkedPythonBase(host,lock)
    if (base) {
      await cacheWheels(cache,lock)
      onReuse(base.sha256)
      return base.python
    }
  }
  const recorded=fetchMissing && process.env.DSH_MED_PYTHON_WHEEL_FETCH==='recorded'
  const catalogue=await import('./python-wheel-sources.js')
  const shared=await externalLock(lock)
  const locals=await Promise.all(lock.wheels.map(async (wheel,index)=>{
    const local=await lstat(wheel.file).catch(e=>{if(e.code!=='ENOENT')throw e})
    const file=local?wheel.file:shared.wheels[index]!.file
    await assertIntakePath(file)
    const info=local??await lstat(file).catch(e=>{if(e.code!=='ENOENT')throw e})
    if(info)assert(info.isFile() && info.size<=catalogue.recordedWheelLimit,'invalid local wheel')
    return {file,size:info?.size}
  }))
  const largeLocal=locals.some(r=>(r.size??0)>catalogue.regularWheelLimit)
  // A complete local cache may predate the source manifest. Enabling
  // recorded recovery must not disable it or authorize another registry.
  let sources:Awaited<ReturnType<typeof catalogue.readWheelSources>>|undefined
  const bundled=lock.wheels.some(w=>catalogue.isBundledWheel(w.name))
  if(recorded || largeLocal || bundled)for(const path of new Set([lock.path,shared.path])){
    const manifest=join(dirname(path),'wheel-sources.json')
    if(!await lstat(manifest).catch(error=>{if(error.code!=='ENOENT') throw error}))continue
    sources=await catalogue.readWheelSources(manifest)
    break
  }
  const budget=sources && catalogue.recordedWheelBudget(sources,lock.wheels)
  assert(!bundled || budget,'bundled extensions require a complete reviewed wheel-sources.json')
  assert(!largeLocal || budget?.large,'large wheels require a complete reviewed wheel-sources.json')
  if(budget)for(const [index,{size}] of locals.entries()){
    assert(size===undefined || size===budget.records[index]!.bytes,'Python wheel size or SHA-256 mismatch')
  }
  const stage=await mkdtemp(join(tmpdir(),'paper-wheels-'))
  try {
    let sum=0,extracted=0
    for (const [index,wheel] of lock.wheels.entries()) {
      const {file,size}=locals[index]!
      const large=(budget?.records[index]?.bytes??0)>catalogue.regularWheelLimit
      if(large){
        assert(sources)
        if(size!==undefined)await catalogue.stageRecordedWheel(file,stage,wheel,sources)
        else {
          assert(recorded,'missing large recorded wheel '+wheel.name)
          await catalogue.fetchRecordedWheel(wheel,sources,stage)
        }
        sum+=budget!.records[index]!.bytes
        extracted+=await inspectWheelZip(join(stage,wheel.name),true)
        assert(extracted<=16*1024**3,'recorded Python wheel set exceeds 16 GiB after extraction')
        continue
      }
      let local=await readIntakeFile(wheel.file,true,catalogue.regularWheelLimit)
      if(!local && file!==wheel.file)local=await readIntakeFile(file,true,catalogue.regularWheelLimit)
      assert(local || fetchMissing,'missing reviewed wheel file '+wheel.name+
        '。请在 DSH_MED_PYTHON_WHEEL_STORE 提供同一锁 '+lock.digest+'.txt 及其依赖文件，或核对锁旁的 wheel-sources.json。')
      const download=async()=>{
        if (!recorded) return (await import('./python-wheel-recovery.js')).fetchLockedWheel(wheel,stage)
        assert(sources,'missing wheel-sources.json for recorded Python wheel recovery')
        return catalogue.fetchRecordedWheel(wheel,sources,stage)
      }
      const bytes=local ?? (await readIntakeFile(await download(),false,catalogue.regularWheelLimit))!
      sum+=bytes.length
      assert(sum<=(budget?.total??1024**3) && (!sources || sources.get(wheel.name.toLowerCase())?.bytes===bytes.length) &&
        intakeHash(bytes)===wheel.sha256,'Python wheel size or SHA-256 mismatch')
      if (local) await writeFile(join(stage,wheel.name),bytes,{mode:0o600,flag:'wx'})
      extracted+=await inspectWheelZip(join(stage,wheel.name))
      assert(extracted<=(budget?.large?16:4)*1024**3,'Python wheel set exceeds the extraction limit')
    }
    const folder=join(root,'venv')
    await assertIntakePath(folder)
    await mkdir(folder,{mode:0o700})
    try {
      const created=await run([host.path,'-I','-B','-m','venv','--copies',folder],{cwd:stage,env,timeoutMs:90000})
      if (created.limitError) throw new Error('unable to create isolated Python environment: '+created.limitError)
      if (created.exitCode!==0 && /No module named ['"]?venv\b|\bensurepip\b/.test(created.stderr+'\n'+created.stdout)) {
        const minor=/^(3\.\d+)\./.exec(host.runtime)?.[1]
        if (minor) throw new WheelBootstrapFailure(minor)
      }
      assert(created.exitCode===0,'unable to create isolated Python environment')
      await assertIntakePath(python)
      await copyExtensionLibraries(host,folder)
      const cmd=venvPipCommand(python,['install','--disable-pip-version-check','--no-input','--no-index','--only-binary=:all:',
        '--no-deps','--no-compile',...lock.wheels.map(w=>w.name)])
      // Installation can spend the remaining shared budget on unpacking
      // verified wheels. Standalone preparation retains its two-minute cap.
      const installed=await run([python,'-I','-B',...cmd.slice(1)],
        {cwd:stage,env,timeoutMs:remainingProcessTimeout() || 120_000})
      if (installed.limitError) throw new Error('unable to install verified offline Python wheels: '+installed.limitError)
      assert(installed.exitCode===0,'unable to install verified offline Python wheels')
      const check=await run([python,'-I','-B','-m','pip','check'],{cwd:stage,env,timeoutMs:30000})
      if (check.limitError) throw new Error('unable to check verified offline Python dependencies: '+check.limitError)
      if (check.exitCode!==0) throw new WheelDependencyConflict(pipConflicts(check.stdout))
      if (cache) await cacheWheels(cache,lock,recorded ? undefined : stage,budget?.large ? budget.records : undefined)
      await writeFile(marker,lock.digest,{flag:'wx',mode:0o600})
    } catch (error) {
      await rm(folder,{recursive:true,force:true})
      throw error
    }
    return python
  } finally {await rm(stage,{recursive:true,force:true})}
}

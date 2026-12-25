// LOCKED: false
import assert from 'node:assert/strict'
import {lstat, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, isAbsolute, join} from 'node:path'
import {assertIntakePath,readIntakeFile} from '../../core/shared/fs-lock.js'
import {run} from '../../core/shared/process.js'
import {boundedJson,defaultFetch} from '../../core/installer/engine/shared.js'
import {downloadReviewedPythonArtifact} from '../../core/installer/runtime/reviewed-python-wheels.js'
import type {PythonDependency} from './paper2plugin/python-project.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {pythonCheckBases} from './python-check-base.js'
import {isBundledWheel,parseWheelSources,readWheelSources,recordedWheel,recordedWheelLimit,regularWheelLimit,recordedWheelBudget} from './python-wheel-sources.js'
import {wheelLock,wheelHashes,wheelInterpreter,wheelMinor,wheelRelease,type WheelLock} from './python-wheels.js'

// An index is a diagnostic aid only. Keep all distinct provider names for
// each observed root. Do not treat a top-level hint as a submodule check or
// create a new distribution requirement, version constraint or download.
export async function recordedImportProviders(locks:readonly WheelLock[],modules:readonly string[]) {
  const roots=new Set(modules.map(m=>m.split('.')[0]!))
  const hints=new Map<string,Set<string>>()
  if(!roots.size)return []
  const grouped=new Map<string,WheelLock[]>()
  for(const lock of locks){
    const path=join(dirname(lock.path),'wheel-sources.json')
    if(!grouped.has(path))grouped.set(path,[])
    grouped.get(path)!.push(lock)
  }
  for(const [path,group] of grouped){
    const bytes=await readIntakeFile(path,true,4*1024*1024)
    if(!bytes)continue
    const catalogue=parseWheelSources(bytes)
    const seen=new Set<string>()
    for(const lock of group)for(const wheel of lock.wheels){
      const source=catalogue.get(wheel.name.toLowerCase())
      if(!source || source.filename!==wheel.name || source.sha256!==wheel.sha256 || seen.has(source.filename))continue
      seen.add(source.filename)
      if(isBundledWheel(wheel.name))continue
      for(const root of source.imports??[]){
        if(!roots.has(root))continue
        if(!hints.has(root))hints.set(root,new Set())
        hints.get(root)!.add(source.project)
      }
    }
  }
  return [...roots].flatMap(root=>{
    const projects=hints.get(root)
    return projects?.size?[{root,projects:[...projects].sort()}]:[]
  })
}

// Only complete, explicitly approved environments are candidates. Import names
// are never package specifiers, pip arguments or URLs. No dependency solving.
export async function reviewedLocks(root:string) {
  assert(isAbsolute(root),'expected absolute DSH_MED_PYTHON_WHEEL_STORE')
  await assertIntakePath(root)
  const children=(await readdir(root,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
  assert(children.length<=256,'too many Python wheel sets')
  const locks=new Map<string,WheelLock>()
  for (const child of children) {
    if (child.name.startsWith('.')) continue
    // The same explicitly selected store may contain exported receipt locks.
    // A stray text file, a symlink or a renamed lock is never a new approval.
    const exported=/^([a-f0-9]{64})\.txt$/.exec(child.name)?.[1]
    if (!exported && child.isFile()) continue
    assert(exported ? child.isFile() : child.isDirectory() && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(child.name),
      'invalid wheel set directory or exported lock')
    const path=exported ? join(root,child.name) : join(root,child.name,'wheel-digests')
    const file=await lstat(path).catch(e=>{if(e.code!=='ENOENT') throw e})
    if (!file) continue
    assert(file.isFile(),'invalid wheel lock file')
    const lock=(await wheelLock(path))!
    if (exported) assert(exported===lock.digest,'exported Python wheel lock changed')
    const identity=snapshotDigest(wheelHashes(lock))
    if (!locks.has(identity)) locks.set(identity,lock)
  }
  return [...locks.values()]
}

// Inspect archive member names, never import the packages. A real exception
// is mandatory. Other absent direct imports only help rank compatible locks.
const maxVersionConflicts=8
const matchScript=String.raw`
import importlib.machinery as machinery
import json,platform,sys,sysconfig,zipfile
try:
 from packaging.requirements import Requirement
 from packaging.tags import sys_tags
 from packaging.utils import canonicalize_name,parse_wheel_filename
except ImportError:
 from pip._vendor.packaging.requirements import Requirement
 from pip._vendor.packaging.tags import sys_tags
 from pip._vendor.packaging.utils import canonicalize_name,parse_wheel_filename
with open(sys.argv[1],encoding='utf8') as f: data=json.load(f)
required=set(data['required'])
distributions={canonicalize_name(n) for n in data['distributions']}
roots={m.split('.')[0] for m in required}
observed=set(data['observed'])
wanted=set(data['wanted']) | required | observed
tops={m.split('.')[0] for m in wanted}
rules={d['module']:(i,Requirement(d['declaration']['requirement'])) for i,d in enumerate(data['dependencies']) if 'declaration' in d}
# Optional standard modules depend on the interpreter build. Only inspect
# top-level names in its own library directories. A same-named wheel or
# site package cannot establish that an interpreter includes the module.
standard=wanted.intersection(getattr(sys,'stdlib_module_names',sys.builtin_module_names)).difference(rules)
libdirs=[p for p in (sysconfig.get_path('stdlib'),sysconfig.get_path('platstdlib'),sysconfig.get_config_var('DESTSHARED')) if p]
def included(name):
 return (machinery.BuiltinImporter.find_spec(name) or machinery.FrozenImporter.find_spec(name)
         or machinery.PathFinder.find_spec(name,libdirs))
provided={name for name in standard if included(name)}
compatible=set(sys_tags())
seen={}
covered=set()
combined=False
def provides(w):
 key=w['sha256']
 if key not in seen:
  found=set()
  with zipfile.ZipFile(w['file']) as z:
   if len(z.infolist())>50000: raise ValueError('too many wheel files')
   for file in z.namelist():
    if not file.endswith(('.py','.so','.pyd')): continue
    parts=file.split('/')
    if len(parts)>2 and parts[0].endswith('.data') and parts[1] in ('purelib','platlib'): parts=parts[2:]
    if parts[0].split('.')[0] not in tops: continue
    leaf=parts.pop().split('.')[0]
    if leaf!='__init__': parts.append(leaf)
    for i in range(1,len(parts)+1):
     module='.'.join(parts[:i])
     if module in wanted: found.add(module)
  seen[key]=found
 return seen[key]
minor='%d.%d'%sys.version_info[:2]
runtime='-'.join([platform.python_version(),sys.platform,platform.machine()])
def score(lock):
 global combined
 if minor in data['unavailable'] or lock.get('runtime',runtime)!=runtime: return 'platform'
 versions={}
 found=set()
 for w in lock['wheels']:
  name,ver,_,tags=parse_wheel_filename(w['name'])
  if name in versions: return 'metadata'
  if not tags.intersection(compatible): return 'platform'
  versions[name]=ver
  if w.get('metadataOnly'):
   if 'imports' in w:
    found.update(mod for mod in wanted if mod.split('.')[0] in w['imports'])
   else:
    found.update(mod for mod,(_,r) in rules.items() if canonicalize_name(r.name)==name)
  else:
   found.update(provides(w))
 found.difference_update(standard)
 # An interpreter problem on its own never justifies unrelated wheels.
 if required and required.issubset(standard) and not found and not distributions: return 'modules'
 found.update(provided)
 covered.update(found)
 if (required|observed).issubset(found): combined=True
 if not required.issubset(found): return 'modules'
 if not distributions.issubset(versions): return 'versions'
 conflicts=[]
 missing=False
 for mod,(i,req) in rules.items():
  name=canonicalize_name(req.name)
  if req.url or (mod in roots and name not in versions): missing=True
  elif name in versions and not req.specifier.contains(versions[name],prereleases=True):
   conflicts.append(i)
   if len(conflicts)==${maxVersionConflicts}: break
 if conflicts: return conflicts
 if missing: return 'versions'
 # Report only positions from the caller's list. Never emit a module name
 # read from an archive, or conflate package and Python import names.
 gaps=[i for i,m in enumerate(data['observed']) if m not in found][:16]
 return (-len(found.intersection(observed)),-len(found.intersection(wanted)),len(versions),lock['digest'],gaps)
matches=[]
excluded=[]
for n,lock in enumerate(data['locks']):
 try: s=score(lock)
 except (ValueError,zipfile.BadZipFile,OSError): s='metadata'
 if isinstance(s,str): excluded.append(s)
 elif isinstance(s,list): excluded.append([n,s])
 else: matches.append(s)
print(json.dumps([matches,excluded,[i for i,m in enumerate(data['required']+data['observed']) if m in covered],combined]))
`

const exclusionNames={files:'缺少本地 wheel 文件',platform:'平台或 Python 环境不符',modules:'缺少所需模块路径',
  versions:'发行包或声明版本不符',metadata:'包名或归档元数据无效'}
export type VersionConflict={declared:string;available:string[]}
export type WheelExclusions=Record<keyof typeof exclusionNames,number>
export function exclusionSummary(counts:WheelExclusions,missingInterpreters:readonly string[]=[]) {
  const reasons=(Object.keys(exclusionNames) as Array<keyof WheelExclusions>)
    .filter(k=>counts[k]).map(k=>exclusionNames[k]+' '+counts[k]+' 组').join('，')
  if(!missingInterpreters.length)return reasons
  // Report only the ABI from the reviewed filename. Interpreter discovery
  // errors include private paths and unrelated diagnostics from the host.
  assert(counts.platform>=missingInterpreters.length && missingInterpreters.every(m=>/^3\.1[0-4]$/.test(m)),
    'invalid Python interpreter gap')
  return reasons+'。部分依赖锁需要本机尚未找到的 Python '+[...new Set(missingInterpreters)].sort().join('、')+
    '。请用 DSH_MED_PYTHON 指定匹配的解释器绝对路径，再用原锁复验'
}

export async function matchingLocks(locks:WheelLock[],dependencies:PythonDependency[],required:string[],wanted:string[],allowFetch:boolean,observed:string[]=[],unavailable:ReadonlySet<string>=new Set(),distributions:ReadonlySet<string>=new Set()) {
  const candidates:Array<{digest:string;runtime?:string;wheels:Array<WheelLock['wheels'][number] & {metadataOnly?:boolean;imports?:string[]}>}>=[]
  const prepared=allowFetch ? undefined : (await pythonCheckBases())?.entries
  const catalogues=new Map<string,Awaited<ReturnType<typeof readWheelSources>>>()
  const excluded:WheelExclusions={files:0,platform:0,modules:0,versions:0,metadata:0}
  const missingInterpreters:string[]=[]
  // Many locks reference the same absolute path. Inspect it once for ranking
  // in this call only. Installation reads and checks the actual bytes again.
  const localFiles=new Map<string,number>()
  for (const lock of locks) {
    const wheels=[]
    let runtime:string|undefined
    for (const w of lock.wheels) {
      let size=localFiles.get(w.file)
      if (size===undefined) {
        await assertIntakePath(w.file)
        const info=await lstat(w.file).catch(e=>{if(e.code!=='ENOENT') throw e})
        if (info) assert(info.isFile() && info.size>0 && info.size<=recordedWheelLimit,'invalid reviewed wheel file')
        size=info?.size??0
        localFiles.set(w.file,size)
      }
      const file=size>0
      if (!file && !allowFetch) {
        // A prebuilt, mounted environment can be selected without storing
        // wheel bytes. Only matching source records can supply import hints.
        runtime=prepared?.get(lock.digest)?.runtime
        if (!runtime) break
      }
      if (size>regularWheelLimit || !file && (runtime || process.env.DSH_MED_PYTHON_WHEEL_FETCH==='recorded')) {
        const path=join(dirname(lock.path),'wheel-sources.json')
        let catalogue=catalogues.get(path)
        if (!catalogue) {
          if (!await lstat(path).catch(e=>{if(e.code!=='ENOENT') throw e})) break
          catalogue=await readWheelSources(path)
          catalogues.set(path,catalogue)
        }
        if (!catalogue.has(w.name.toLowerCase())) break
        const {imports,bytes}=recordedWheel(catalogue,w)
        if(size>regularWheelLimit){
          assert(size===bytes,'recorded Python wheel size changed')
          recordedWheelBudget(catalogue,lock.wheels)
          wheels.push(w)
          continue
        }
        wheels.push({...w,metadataOnly:true,...(imports?{imports}:{})})
      } else wheels.push(file ? w : {...w,metadataOnly:true})
    }
    if (wheels.length===lock.wheels.length) candidates.push({digest:lock.digest,wheels,...(runtime?{runtime}:{})})
  }
  excluded.files=locks.length-candidates.length
  const versionConflicts:VersionConflict[]=[]
  const first:Array<{declared:string;version:string}>=[],additional:typeof first=[]
  const requested=[...required,...observed],uncovered=new Set(requested)
  let combined=false
  const unconfirmedImports=new Map<string,string[]>()
  if (!candidates.length) return {matches:[] as WheelLock[],excluded,missingInterpreters,versionConflicts,uncoveredModules:[] as string[],unconfirmedImports}
  const stage=await mkdtemp(join(tmpdir(),'paper-wheel-match-'))
  try {
    const groups=new Map<string|undefined,typeof candidates>()
    for (const c of candidates) {
      const minor=wheelMinor(c)
      const group=groups.get(minor)
      if (group) group.push(c)
      else groups.set(minor,[c])
    }
    const scores:Array<{lock:WheelLock;observed:number;wanted:number}>=[]
    let size=0
    for (const [minor,members] of groups) {
      let interpreter:string[]
      try {interpreter=await wheelInterpreter(minor)}
      catch (error) {
        if (!minor || !(error instanceof Error) || !error.message.startsWith('No compatible Python interpreter')) throw error
        missingInterpreters.push(minor)
        excluded.platform+=members.length
        continue
      }
      const path=join(stage,'inputs-'+(minor ?? 'default')+'.json')
      const bytes=JSON.stringify({locks:members,dependencies,required,wanted,observed,unavailable:[...unavailable],distributions:[...distributions]})
      size+=Buffer.byteLength(bytes)
      assert(size<=16*1024*1024,'wheel store index too large')
      await writeFile(path,bytes,{flag:'wx',mode:0o600})
      const res=await run([...interpreter,'-I','-B','-c',matchScript,path],{cwd:stage,timeoutMs:60000,maxOutputBytes:65536,
        env:{PATH:process.env.PATH,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}})
      if (res.exitCode!==0 && minor && /ModuleNotFoundError: No module named '(?:packaging|pip)(?:\.[\w.]+)?'/.test(res.stderr)) {
        excluded.platform+=members.length
        continue
      }
      assert(res.exitCode===0,'cannot inspect wheel compatibility, check Python packaging or pip')
      const result:unknown=JSON.parse(res.stdout)
      assert(Array.isArray(result) && result.length===4 && typeof result[3]==='boolean','invalid wheel selection')
      const [matched,reasons,covered,together]=result
      combined ||= together
      assert(Array.isArray(covered) && covered.length<=requested.length &&
        covered.every((i,n)=>Number.isSafeInteger(i) && i>=0 && i<requested.length && (!n || i>covered[n-1])),
        'invalid wheel coverage indexes')
      for (const i of covered) uncovered.delete(requested[i]!)
      assert(Array.isArray(matched) && Array.isArray(reasons) && matched.length+reasons.length===members.length,'invalid wheel selection counts')
      const eligible=new Set(members.map(c=>c.digest))
      for (const reason of reasons) {
        // Count an excluded environment once. Only the reviewed caller
        // inputs supply declaration text and version strings for feedback.
        if (Array.isArray(reason)) {
          const [index,indices]=reason
          assert(reason.length===2 && Number.isSafeInteger(index) && Array.isArray(indices) && indices.length>0 &&
            indices.length<=maxVersionConflicts && indices.every((i,n)=>Number.isSafeInteger(i) &&
              i>=0 && i<dependencies.length && (!n || i>indices[n-1])),'invalid version conflict')
          const lock=members[index]
          assert(lock && eligible.delete(lock.digest),'unknown version conflict')
          excluded.versions++
          const files=lock.wheels.map(w=>w.name)
          for (const [position,i] of indices.entries()) {
            const dep=dependencies[i]!
            assert(dep.declaration,'missing version conflict declaration')
            const version=wheelRelease(dep.module,files)
            if (version) (position===0 ? first : additional).push({declared:dep.declaration.requirement,version})
          }
          continue
        }
        assert(typeof reason==='string' && reason!=='files' && Object.hasOwn(exclusionNames,reason),'invalid wheel exclusion')
        excluded[reason as keyof WheelExclusions]++
      }
      for (const row of matched) {
        assert(Array.isArray(row) && row.length===5 && Number.isSafeInteger(row[0]) && Number.isSafeInteger(row[1]) &&
          row[0]<=0 && row[0]>=-observed.length && row[1]<=row[0] && row[1]>=-(wanted.length+required.length+observed.length),
          'invalid wheel coverage')
        const lock=locks.find(l=>l.digest===row[3])
        assert(lock && eligible.delete(lock.digest) && row[2]===lock.wheels.length,'unexpected wheel lock')
        const gaps:unknown=row[4]
        assert(Array.isArray(gaps) && gaps.length<=16 &&
          gaps.every((index,i)=>Number.isSafeInteger(index) && index>=0 && index<observed.length && (!i || index>gaps[i-1])),
          'invalid wheel import indexes')
        if (gaps.length) unconfirmedImports.set(lock.digest,gaps.map(i=>observed[i]!))
        scores.push({lock,observed:row[0],wanted:row[1]})
      }
    }
    // One large lock must not crowd out the first failure of another.
    for (const {declared,version} of [...first,...additional]) {
      const conflict=versionConflicts.find(c=>c.declared===declared)
      if (!conflict && versionConflicts.length<maxVersionConflicts) versionConflicts.push({declared,available:[version]})
      if (conflict && conflict.available.length<6 && !conflict.available.includes(version)) conflict.available.push(version)
    }
    // Rank across all available interpreters, retaining the same global
    // coverage preference even when only one set needs a different runtime.
    scores.sort((a,b)=>a.observed-b.observed || a.wanted-b.wanted || a.lock.wheels.length-b.lock.wheels.length ||
      (a.lock.digest<b.lock.digest?-1:a.lock.digest>b.lock.digest?1:0))
    const matches=scores.filter(s=>s.observed===scores[0]!.observed && s.wanted===scores[0]!.wanted).map(s=>s.lock)
    // These are observed imports with no provider visible in any inspected
    // compatible set. Missing files and unsupported interpreters alone
    // cannot establish a missing import.
    const uncoveredModules=excluded.modules || excluded.versions || scores.length ? [...uncovered].slice(0,32) : []
    // All shortlisted locks tie on observed import coverage. A union across
    // locks or interpreters is diagnostic only, never an installable lock.
    const total=new Set(observed).size
    const importCoverage=total>1 && scores.length ? {total,perChoice:Math.abs(scores[0]!.observed)} : undefined
    const splitImports=!combined && !uncovered.size && new Set(requested).size>1
    return {matches,excluded,missingInterpreters,versionConflicts,uncoveredModules,unconfirmedImports,
      ...(importCoverage?{importCoverage}:{}),...(splitImports?{splitImports:true as const}:{})}
  } finally {await rm(stage,{recursive:true,force:true})}
}

// Registry metadata can locate a missing file, never authorize a different
// release, filename or digest. Only the private installation stage is writable.
export async function fetchLockedWheel(wheel:WheelLock['wheels'][number],stage:string,fetcher=defaultFetch()) {
  const {name,sha256}=wheel
  const parsed=/^([a-zA-Z0-9][\w.]*)-([0-9][\w.+!]*)-[a-zA-Z0-9_.+-]+\.whl$/.exec(name)
  assert(parsed && /^[a-f0-9]{64}$/.test(sha256),'invalid pinned wheel')
  assert(!isBundledWheel(name),'missing bundled extension wheel. Restore the reviewed file alongside the lock')
  const path=encodeURIComponent(parsed[1]!)+'/'+encodeURIComponent(parsed[2]!)
  const res=await fetcher('https://pypi.org/pypi/'+path+'/json',{redirect:'error',signal:AbortSignal.timeout(15000)})
  assert(res.ok,'PyPI returned HTTP '+res.status)
  const data=await boundedJson(res,'PyPI') as {urls?:unknown[]}
  assert(Array.isArray(data?.urls) && data.urls.length<=4096,'invalid PyPI wheel metadata')
  const matches=data.urls.filter(file=>file && typeof file==='object' && 'filename' in file && file.filename===name)
  const file=matches[0] as {packagetype:string;yanked:boolean;size:number;digests?:{sha256?:string};url:string}
  assert(matches.length===1 && file.packagetype==='bdist_wheel' && file.yanked===false &&
    Number.isSafeInteger(file.size) && file.size>0 && file.size<=256*1024*1024 && file.digests?.sha256===sha256 &&
    typeof file.url==='string' && /^https:\/\/files\.pythonhosted\.org\/packages\/[a-f0-9/]+\/[\w.%+-]+\.whl$/.test(file.url) &&
    decodeURIComponent(file.url.split('/').at(-1)!)===name,'missing or mismatched pinned PyPI wheel')
  return downloadReviewedPythonArtifact({filename:name,url:file.url,integrity:'sha256:'+sha256,bytes:file.size},stage,fetcher)
}

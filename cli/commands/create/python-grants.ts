// LOCKED: false
import assert from 'node:assert/strict'
import {basename,dirname,isAbsolute,join,normalize} from 'node:path'
import {lstat,readdir,realpath,mkdir,mkdtemp,rm,writeFile,copyFile,chmod} from 'node:fs/promises'
import {constants,createReadStream} from 'node:fs'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {run} from '../../core/shared/process.js'
import {assertIntakePath,intakeHash,readIntakeFile} from '../../core/shared/fs-lock.js'
import {missingResources,readRequiredResources,withServiceRefs} from '../../core/catalog/required-resources.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'
import {object,parseUnambiguousJson} from '../metaharness/manifest.js'
import {reservedPythonEnvironment as reserved,startupServiceRef} from './python-startup.js'

// A resource declaration or an exception is never permission. The only input
// to this parser is the local operator's explicitly selected grant file.
const cacheResourceTypes=['dataset','knowledge-base','model'] as const
export interface PythonCacheFile {
  ref:string
  name:string
  sha256:string
  bytes?:number
  type?:typeof cacheResourceTypes[number]
  source?:{url:string;revision:string}
}
export interface PythonGrant {entryId:string; version:string; envRefs:string[];cacheFiles?:PythonCacheFile[]}

// Local authority cannot be supplied by a serialized draft, install plan or
// replay record. Make it non-transferable even if deserialized as InstallOptions.
const authorized=new WeakSet<PythonGrant>()
const service=/^[A-Z][A-Z0-9_]{0,63}_(?:API_KEY|ACCESS_TOKEN|AD_TOKEN|API_TOKEN|ENDPOINT|BASE_URL|API_VERSION)$/

// Read only explicit file identities. A grant specifies the complete local
// subset to copy; directory listings, symlinks and model-provided paths
// never extend that subset. A portable source, when present, is a fixed
// public revision and is not a command or an instruction to download.
const cacheRef=/^[A-Z][A-Z0-9_]{0,111}_(?:CACHE|CACHE_DIR)$/
const hashName=/^(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/
const hash=/^[0-9a-f]{64}$/
function cacheRelativePath(name:string) {
  return name.length<=512&&name.split('/').every(piece=>piece!=='.'&&piece!=='..'&&/^[A-Za-z0-9_.+-]{1,160}$/.test(piece))
}

export function readPythonCacheFiles(value:unknown,refs:readonly string[]):PythonCacheFile[]|undefined {
  if(value===undefined)return
  assert(Array.isArray(value)&&value.length>0&&value.length<=256,'invalid Python cache grant')
  const seen=new Map<string,Map<string,typeof cacheResourceTypes[number]>>()
  const files=value.map(file=>{
    const {ref,name,sha256,bytes,type,source}=object(file,['ref','name','sha256','bytes','type','source'])
    assert(typeof ref==='string'&&/^[A-Z][A-Z0-9_]{1,127}$/.test(ref)&&!reserved.test(ref)&&refs.includes(ref)&&
      typeof name==='string'&&cacheRelativePath(name)&&
      typeof sha256==='string'&&hash.test(sha256),'invalid Python cache file')
    const resource=cacheResourceTypes.find(t=>t===type)
    if(bytes===undefined)assert(typeof type==='undefined'&&source===undefined&&
      /^[A-Z][A-Z0-9_]{0,63}_CACHE_DIR$/.test(ref)&&hashName.test(name),'small cache files require a cache directory and digest name')
    else assert(Number.isSafeInteger(bytes)&&Number(bytes)>0&&resource,'pinned files require exact bytes and a resource type')
    let provenance:PythonCacheFile['source']
    if(source!==undefined){
      const {url,revision}=object(source,['url','revision'])
      assert(typeof url==='string'&&url.length<=2048&&typeof revision==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision),
        'invalid fixed resource source')
      const address=new URL(url)
      assert(address.protocol==='https:'&&!address.username&&!address.password&&!address.search&&!address.hash&&
        address.href===url&&address.pathname.split('/').includes(revision),'resource source must name the immutable HTTPS revision')
      provenance={url,revision}
    }
    const paths=seen.get(ref)??new Map<string,typeof cacheResourceTypes[number]>()
    assert(!paths.has(name)&&[...paths.values()].every(t=>t===(resource??'dataset')),'duplicate cache file or inconsistent resource type')
    paths.set(name,resource??'dataset')
    seen.set(ref,paths)
    return {ref,name,sha256,...(bytes!==undefined?{bytes:Number(bytes),type:resource!}:{}),...(provenance?{source:provenance}:{})}
  })
  for(const paths of seen.values())for(const name of paths.keys()){
    const pieces=name.split('/')
    for(let i=1;i<pieces.length;i++)assert(!paths.has(pieces.slice(0,i).join('/')),'cache file cannot contain another approved file')
  }
  return files
}

export function parsePythonGrants(data:unknown):PythonGrant[] {
  const {schemaVersion,entries}=object(data,['schemaVersion','entries'])
  assert(schemaVersion===1 && Array.isArray(entries) && entries.length>0 && entries.length<=256,'invalid Python grants')
  const ids=new Set<string>()
  return entries.map(value=>{
    const {entryId,version,envRefs,cacheFiles}=object(value,['entryId','version','envRefs','cacheFiles'])
    assert(typeof entryId==='string' && /^cli:user\/added\/[a-f0-9]{24}$/.test(entryId) &&
      !ids.has(entryId) && typeof version==='string' && /^[a-f0-9]{64}$/.test(version),'invalid or repeated Python grant identity')
    ids.add(entryId)
    assert(Array.isArray(envRefs) && envRefs.length>0 && envRefs.length<=32 && new Set(envRefs).size===envRefs.length &&
      envRefs.every(name=>typeof name==='string' && /^[A-Z][A-Z0-9_]{1,127}$/.test(name) && !reserved.test(name)),
    'invalid or repeated Python environment reference')
    const grant:PythonGrant={entryId,version,envRefs:[...envRefs].sort() as string[]}
    const files=readPythonCacheFiles(cacheFiles,grant.envRefs)
    if(files)grant.cacheFiles=files
    return grant
  })
}

// Unqualified service names are easy to confuse across applications.
// Require both the local versioned grant and a direct read in this adapter.
async function reviewedServiceReads(row:Partial<Pick<UserEntry,'entry'|'materials'>> & Pick<UserEntry,'id'|'version'>,refs:string[]) {
  if(!row.entry || !row.materials || !refs.every(startupServiceRef))return false
  const {pythonArtifact,pythonSourceManifest}=await import('./generated-python-install.js')
  const {pythonResourceSites}=await import('./paper2plugin/python-entries.js')
  const {spec,source,modules}=pythonArtifact({...row,entry:row.entry,materials:row.materials})
  const project=pythonSourceManifest(spec)
  const sources={...modules,[project.entry]:source}
  const sites=await pythonResourceSites(project.files.map(({path})=>({path,source:sources[path]!})),refs)
  return refs.every(name=>sites?.some(s=>s.configRef===name && (s.access==='getenv'||s.access==='environ.get') &&
    !s.fallback && !s.conversion) && !sites.some(s=>s.configRef===name && s.access==='environ-write'))
}

export async function pythonGrant(row:Pick<UserEntry,'id'|'version'|'raw'> & Partial<Pick<UserEntry,'entry'|'materials'>>) {
  const file=process.env.DSH_MED_PYTHON_GRANTS
  if (file===undefined) return
  let grant:PythonGrant|undefined
  try {
    assert(isAbsolute(file) && normalize(file)===file && !file.split(/[\\/]/).includes('..'))
    const info=await lstat(file)
    assert(info.isFile() && info.size<=128*1024)
    const bytes=await readIntakeFile(file,false,128*1024)
    const entries=parsePythonGrants(parseUnambiguousJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes)))
    grant=entries.find(e=>e.entryId===row.id && e.version===row.version)
  } catch {
    throw Error('Invalid DSH_MED_PYTHON_GRANTS. Use an absolute path to a local JSON file with entryId, version, envRefs and optional pinned cacheFiles.')
  }
  if (!grant) return
  const resources=readRequiredResources(row.raw.requiredResources)
  const caches=new Set(grant.cacheFiles?.map(f=>f.ref))
  for(const file of grant.cacheFiles??[]){
    const declared=resources.find(resource=>resource.configRef===file.ref)
    assert(declared?declared.type===(file.type??'dataset'):cacheRef.test(file.ref),
      'cache grants require reviewed data or model directories or an explicit library cache reference')
  }
  // Explicit local declarations for startup-only service settings are valid
  // even for an older frozen artifact. Other names must be reviewed resources.
  const extra=grant.envRefs.filter(ref=>!service.test(ref) && !caches.has(ref) && !resources.some(r=>r.configRef===ref))
  assert(!extra.length || await reviewedServiceReads(row,extra),
    'Python grant requires reviewed resources or service configuration names')
  withServiceRefs(resources,grant.envRefs) // enforce the shared count bound
  if (grant.cacheFiles) {
    grant.cacheFiles.forEach(f=>{if(f.source)Object.freeze(f.source);Object.freeze(f)})
    Object.freeze(grant.cacheFiles)
  }
  Object.freeze(grant.envRefs)
  authorized.add(Object.freeze(grant))
  return grant
}

// Discard child diagnostics that echo any granted value, before extracting
// even a module name. Do not hash or log the configuration itself.
export function pythonDiagnostic(text:string,grant?:PythonGrant) {
  return grant?.envRefs.some(name=>process.env[name] && text.includes(process.env[name]!)) ? '' : text
}

export function pythonProbeEnvironment(grant?:PythonGrant) {
  const env:NodeJS.ProcessEnv={PATH:process.env.PATH,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}
  if (grant) {
    assert(authorized.has(grant),'unverified local Python grant')
    assert(!missingResources(withServiceRefs([],grant.envRefs)).length,'missing approved Python configuration')
    // Never expose the original cache path. runPythonProbe supplies a
    // private snapshot containing just the approved file(s).
    for(const name of grant.envRefs) if (!grant.cacheFiles?.some(f=>f.ref===name)) env[name]=process.env[name]
  }
  return env
}

export type ProbeHost = Awaited<ReturnType<typeof import('./python-check-base.js').pythonHost>>

// Standalone CPython builds can ship private shared objects alongside
// libpython. Inspect the interpreter's own extension headers, never a wheel
// or project binary. Membership can only filter pre-existing regular files
// in the runtime's lib directory. Do not evaluate ldd or follow aliases.
async function extensionLibraries(lib:string,stdlib:string,shared:string) {
  const extensions=join(stdlib,'lib-dynload'), reader='/usr/bin/readelf'
  const info=await lstat(extensions).catch((error:NodeJS.ErrnoException)=>{
    if (error.code!=='ENOENT') throw error
  })
  if (!info) return []
  assert(info.isDirectory(),'unexpected CPython extension directory')
  const files=(await readdir(extensions,{withFileTypes:true})).filter(f=>f.isFile() && /^[\w.-]{1,160}\.so$/.test(f.name))
  if (!files.length || files.length>256) return []
  const libraries=(await readdir(lib,{withFileTypes:true})).filter(f=>f.isFile() &&
    /^lib[\w.+-]{1,120}\.so(?:\.\d+)*$/.test(f.name) && join(lib,f.name)!==shared)
  if (!libraries.length) return []
  const result=await run([reader,'-Wd','--',...files.map(f=>f.name)],{
    cwd:extensions,env:{LC_ALL:'C',PATH:'/usr/bin:/bin'},timeoutMs:5000,maxOutputBytes:1024*1024
  }).catch((error:NodeJS.ErrnoException)=>{
    if (error.code!=='ENOENT') throw error
  })
  if (!result || result.exitCode!==0) return []
  const needed=new Set([...result.stdout.matchAll(/^\s*0x0*1\s+\(NEEDED\)\s+Shared library: \[([^\]\r\n]+)\]\s*$/gm)].map(m=>m[1]))
  const selected=libraries.filter(f=>needed.has(f.name))
  if (selected.length>32) return []
  const paths=selected.map(f=>join(lib,f.name))
  let bytes=0
  for (const path of paths) {
    await assertIntakePath(path)
    const entry=await lstat(path)
    assert(entry.isFile() && (bytes+=entry.size)<=128*1024*1024,'invalid CPython extension library')
  }
  return paths
}

// --copies moves the executable, including the base of its $ORIGIN/../lib
// lookup. Keep private runtime dependencies with it on disk, so a normal
// launch after installation does not depend on a temporary loader setting.
export async function copyExtensionLibraries(host:ProbeHost,venv:string) {
  if (process.platform!=='linux') return
  const bin=await realpath(host.path)
  if (bin.startsWith('/usr/')) return
  const minor=/^(3\.\d+)\.\d+-linux-/.exec(host.runtime)?.[1]
  const prefix=dirname(dirname(bin))
  if (!minor || prefix==='/' || basename(dirname(bin))!=='bin' || !/^python(?:3(?:\.\d+)?)?$/.test(basename(bin))) return
  const lib=join(prefix,'lib'),stdlib=join(lib,'python'+minor)
  await assertIntakePath(stdlib)
  const paths=await extensionLibraries(lib,stdlib,join(lib,'libpython'+minor+'.so.1.0'))
  for (const file of paths) {
    const bytes=(await readIntakeFile(file,false,128*1024*1024))!
    assert(bytes.subarray(0,4).equals(Buffer.from('\x7fELF')),'expected CPython shared object')
    const out=join(venv,'lib',basename(file))
    await assertIntakePath(out)
    await writeFile(out,bytes,{flag:'wx',mode:0o500})
  }
}

// Resolve only the interpreter that the installer already selected. Never
// take mount paths from an adapter, pyvenv.cfg, wheel, shim or subprocess log.
// A copied venv still needs the matching stdlib of its base interpreter.
async function mountPythonRuntime(host:ProbeHost,mounts:string[]) {
  const bin=await realpath(host.path)
  if (bin.startsWith('/usr/')) return bin
  const minor=/^(3\.\d+)\.\d+-linux-/.exec(host.runtime)?.[1]
  const prefix=dirname(dirname(bin))
  assert(minor && basename(dirname(bin))==='bin' && /^python(?:3(?:\.\d+)?)?$/.test(basename(bin)) &&
    prefix!=='/' && (await lstat(bin)).isFile(),'expected a dedicated CPython runtime')
  const lib=join(prefix,'lib'), stdlib=join(lib,'python'+minor)
  for (const marker of ['encodings/__init__.py','os.py']) {
    const file=join(stdlib,marker)
    await assertIntakePath(file)
    assert((await lstat(file)).isFile(),'missing CPython standard library')
  }
  mounts.push('--ro-bind',stdlib,stdlib)
  for (const leaf of ['site-packages','dist-packages']) {
    const path=join(stdlib,leaf)
    const info=await lstat(path).catch((error:NodeJS.ErrnoException)=>{
      if (error.code!=='ENOENT') throw error
    })
    if (!info) continue
    assert(info.isDirectory(),'unexpected CPython package directory')
    mounts.push('--tmpfs',path,'--remount-ro',path)
  }
  const shared=join(lib,'libpython'+minor+'.so.1.0')
  const so=await lstat(shared).catch((error:NodeJS.ErrnoException)=>{
    if (error.code!=='ENOENT') throw error
  })
  if (so) {
    assert(so.isFile(),'unexpected CPython shared library')
    mounts.push('--ro-bind',shared,shared)
  }
  for (const path of await extensionLibraries(lib,stdlib,shared)) mounts.push('--ro-bind',path,path)
  return bin
}

// Local opt-in only. No URLs, commands, package installation or directory
// mounts from a draft. Check the bytes actually copied, even on a repeat run.
export async function runPythonProbe(argv:string[],adapter:string|undefined,options:Parameters<typeof run>[1],host?:ProbeHost,grant?:PythonGrant) {
  if (!grant?.cacheFiles) return probe(argv,adapter,options,host)
  assert(authorized.has(grant),'unverified local Python grant')
  // Keep temporary snapshots alongside an installed adapter when available.
  // Large pinned model files can be copied on the same disk or reflinked.
  const parent=adapter?dirname(adapter):tmpdir()
  await assertIntakePath(parent)
  const root=await mkdtemp(join(parent,'paper-probe-input-'))
  try {
    const env:NodeJS.ProcessEnv={...options.env}
    const mounts:string[]=[]
    const prepared=new Set<string>()
    let smallBytes=0
    for (const {ref,name,sha256,bytes:size} of grant.cacheFiles) {
      const dir=process.env[ref], copy=join(root,ref)
      let failure='invalid cache directory'
      try {
        assert(dir && isAbsolute(dir) && normalize(dir)===dir && dir!==dirname(dir))
        const file=join(dir,...name.split('/')),snapshot=join(copy,...name.split('/'))
        failure='file unavailable or unsafe path'
        await assertIntakePath(file)
        const st=await lstat(file)
        failure='expected an independent nonempty regular file'
        assert(st.isFile()&&st.nlink===1&&st.size>0)
        failure='could not prepare the private cache directory'
        if (!prepared.has(ref)) {
          await mkdir(copy,{mode:0o700})
          const target=process.env.DSH_MED_PYTHON_PROBE_SANDBOX==='bwrap'?'/tmp/approved/'+ref:copy
          env[ref]=target
          mounts.push('--ro-bind',copy,target)
          prepared.add(ref)
        }
        await mkdir(dirname(snapshot),{recursive:true,mode:0o700})
        if(size===undefined){
          failure='small cache size limit exceeded'
          assert(st.size<=16*1024*1024)
          const bytes=(await readIntakeFile(file,false,16*1024*1024))!
          smallBytes+=bytes.length
          assert(smallBytes<=32*1024*1024)
          failure='SHA-256 mismatch'
          assert(intakeHash(bytes)===sha256)
          failure='could not write the private cache copy'
          await writeFile(snapshot,bytes,{flag:'wx',mode:0o400})
        }else{
          // The explicitly approved size and digest apply to the private
          // copy, not a mutable path. Hash large files without buffering
          // model weights in the CLI's memory.
          failure='recorded file size mismatch'
          assert(st.size===size)
          failure='could not copy the pinned file'
          await copyFile(file,snapshot,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE)
          const copied=await lstat(snapshot)
          failure='private copy size or identity mismatch'
          assert(copied.isFile()&&copied.nlink===1&&copied.size===size)
          failure='could not verify the private cache copy'
          const digest=createHash('sha256')
          for await(const chunk of createReadStream(snapshot))digest.update(chunk)
          failure='SHA-256 mismatch'
          assert(digest.digest('hex')===sha256)
          failure='could not make the private cache copy read-only'
          await chmod(snapshot,0o400)
        }
      } catch {
        throw new Error('Missing or invalid approved Python cache file for '+ref+': '+failure+'. Check the directory, file name, size and SHA-256.')
      }
    }
    return await probe(argv,adapter,{...options,env},host,mounts)
  } finally {await rm(root,{recursive:true,force:true})}
}

/** Probe a reviewed adapter with no external network and a private working
 * directory when a Linux batch explicitly selects Bubblewrap. Never retry a
 * failed sandbox launch directly on the host. Only the active adapter and the
 * verified command, Python runtime and any explicitly pinned cache snapshots
 * are exposed in addition to /usr. */
async function probe(argv: string[], adapter: string | undefined, options: Parameters<typeof run>[1], host?: ProbeHost, inputs:string[]=[]) {
  const mode=process.env.DSH_MED_PYTHON_PROBE_SANDBOX
  if (!mode || mode==='off') return run(argv,options)
  assert(mode==='bwrap' && process.platform==='linux','unexpected Python probe sandbox')
  assert(adapter && isAbsolute(adapter) && normalize(adapter)===adapter && adapter!=='/' && adapter.split('/').length>3,
    'expected installed Python adapter path')
  await assertIntakePath(adapter)
  let executable=argv[0]!
  assert(isAbsolute(executable),'expected verified Python executable')
  const env={...options.env,PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/tmp/home',USER:'probe',LANG:'C.UTF-8',
    // The probe has no network. Ask compatible libraries to check local
    // resources directly instead of retrying an unreachable model hub.
    HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_DATASETS_OFFLINE:'1',
    OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',MKL_NUM_THREADS:'1'}
  const mounts=['--ro-bind',adapter,adapter,...inputs]
  if (host) {
    const bin=await mountPythonRuntime(host,mounts)
    if (executable===host.path) {
      executable=bin
      argv=[bin,...argv.slice(1)]
    }
  }
  if (!executable.startsWith('/usr/') && !executable.startsWith(adapter+'/')) {
    await assertIntakePath(executable)
    assert((await lstat(executable)).isFile(),'expected verified Python launcher')
    mounts.push('--ro-bind',executable,executable)
  }
  return run(['/usr/bin/bwrap','--unshare-all','--die-with-parent','--new-session','--cap-drop','ALL',
    '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tmp/home','--dir','/tmp/work',
    '--ro-bind-try','/etc/ld.so.cache','/etc/ld.so.cache',...mounts,'--chdir','/tmp/work','--',...argv],{...options,env})
}

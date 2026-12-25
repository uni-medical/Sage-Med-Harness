// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {assertIntakePath,intakeHash,readIntakeFile} from '../../core/shared/fs-lock.js'
import {run} from '../../core/shared/process.js'
import {venvPython} from '../../core/installer/engine/python.js'
import {object,parseUnambiguousJson} from '../metaharness/manifest.js'
import {preparePythonWheels,wheelInterpreter,wheelMinor,type WheelLock} from './python-wheels.js'

type Host={path:string;runtime:string}
const hash=/^[a-f0-9]{64}$/

export async function pythonHost(argv:string[],cwd:string) {
  const env={PATH:process.env.PATH,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}
  const executable=await run([...argv,'-I','-S','-c','import sys,platform,json; print(json.dumps([sys.executable,platform.python_version(),sys.platform,platform.machine()]))'],{cwd,env,timeoutMs:10000})
  assert(executable.exitCode===0,'missing Python 3 interpreter')
  const info:unknown=parseUnambiguousJson(executable.stdout)
  assert(Array.isArray(info) && info.length===4 && info.every(v=>typeof v==='string') &&
    resolve(info[0]!)===info[0] && /^3\.\d+\.\d+$/.test(info[1]!), 'invalid Python interpreter')
  return {path:info[0] as string,runtime:info.slice(1).join('-')}
}

// Hash the environment with the host interpreter, before executing anything in
// it. The optional lib64 alias is created by venv itself on 64-bit Linux.
const fingerprint=String.raw`
import hashlib,os,sys,stat
base=sys.argv[1]
readonly=sys.argv[2]=='check'
def digest(path):
 h=hashlib.sha256()
 with open(path,'rb') as f:
  for b in iter(lambda:f.read(1024*1024),b''):h.update(b)
 return h.digest()
h=hashlib.sha256(digest(sys.executable))
def visit(path,rel):
 st=os.lstat(path)
 h.update(os.fsencode(rel)+b'\0'+str(st.st_mode).encode()+b'\0')
 if stat.S_ISLNK(st.st_mode):
  if rel!='lib64' or os.readlink(path)!='lib':raise ValueError('invalid link')
  return
 if readonly and not os.statvfs(path).f_flag & os.ST_RDONLY:raise ValueError('writable check base')
 if stat.S_ISDIR(st.st_mode):
  for name in sorted(os.listdir(path)):visit(os.path.join(path,name),os.path.join(rel,name))
 elif stat.S_ISREG(st.st_mode):h.update(digest(path))
 else:raise ValueError('invalid file type')
visit(base,'')
print(h.hexdigest())
`
async function fingerprintBase(dir:string,host:Host,mode:'create'|'check') {
  const python=venvPython(dir)
  await assertIntakePath(python)
  const result=await run([host.path,'-I','-S','-B','-c',fingerprint,join(dir,'venv'),mode],
    {cwd:dir,env:{PATH:process.env.PATH},timeoutMs:120000,maxOutputBytes:4096})
  assert(result.exitCode===0 && hash.test(result.stdout.trim()),'invalid or writable Python check base')
  return result.stdout.trim()
}

// Called once in an isolated, offline preparation step. No CLI, source tree,
// untrusted check result or model response can nominate a preinstalled venv.
export async function prepareCheckBase(parent:string,lock:WheelLock) {
  assert(process.platform==='linux' && hash.test(lock.digest) && resolve(parent)===parent,'invalid check base location')
  await assertIntakePath(parent)
  const dir=join(parent,lock.digest)
  await mkdir(dir,{mode:0o700})
  const host=await pythonHost(await wheelInterpreter(wheelMinor(lock)),dir)
  const interpreter=await preparePythonWheels(dir,host,lock)
  assert((await pythonHost([interpreter],dir)).runtime===host.runtime,'check base interpreter changed')
  return {lockSha256:lock.digest,runtime:host.runtime,sha256:await fingerprintBase(dir,host,'create')}
}

// Verification-only, explicitly selected by the batch owner. The caller pins
// the manifest outside the sandbox and mounts the whole directory read-only.
// A normal install always constructs an independent, persistent provider.
export async function pythonCheckBases() {
  const file=process.env.DSH_MED_PYTHON_CHECK_BASES
  const pin=process.env.DSH_MED_PYTHON_CHECK_BASES_SHA256
  if (!file && !pin) return
  assert(process.platform==='linux' && file && resolve(file)===file && pin && hash.test(pin),'expected a pinned absolute Python check base manifest')
  const bytes=(await readIntakeFile(file,false,128*1024))!
  assert(intakeHash(bytes)===pin,'Python check base manifest changed')
  const {schemaVersion,bases}=object(parseUnambiguousJson(bytes.toString('utf8')),['schemaVersion','bases'])
  assert(schemaVersion===1 && Array.isArray(bases) && bases.length>0 && bases.length<=256,'invalid Python check base manifest')
  const entries=new Map<string,{runtime:string;sha256:string}>()
  for (const raw of bases) {
    const {lockSha256,runtime,sha256}=object(raw,['lockSha256','runtime','sha256'])
    assert(typeof lockSha256==='string' && hash.test(lockSha256) && !entries.has(lockSha256) &&
      typeof runtime==='string' && /^3\.\d+\.\d+-linux-[\w.-]{1,64}$/.test(runtime) &&
      typeof sha256==='string' && hash.test(sha256),'invalid or duplicate Python check base')
    entries.set(lockSha256,{runtime,sha256})
  }
  return {file,entries}
}

// Ranking a lock is only a hint. Re-read the pinned manifest and verify the
// marker, interpreter and every file on the read-only mount before each use.
export async function checkedPythonBase(host:Host,lock:WheelLock) {
  const manifest=await pythonCheckBases()
  const base=manifest?.entries.get(lock.digest)
  if (!manifest || !base || base.runtime!==host.runtime) return
  const expected=base.sha256
  const dir=join(dirname(manifest.file),lock.digest)
  const marker=await readIntakeFile(join(dir,'venv','.reviewed-wheels'),false,128)
  assert(marker?.toString()===lock.digest && await fingerprintBase(dir,host,'check')===expected,'Python check base changed')
  return {python:venvPython(dir),sha256:expected}
}

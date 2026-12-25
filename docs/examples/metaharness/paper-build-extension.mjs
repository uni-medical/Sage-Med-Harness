// LOCKED: false
// Maintainer-only preparation. The installer only accepts reviewed wheels.
// This is deliberately separate from repository discovery and installation.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {parseArgs,promisify} from 'node:util'
import {mkdir,mkdtemp,readdir,rm,writeFile} from 'node:fs/promises'
import {basename,dirname,join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {intakeHash,assertIntakePath,readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {extensionSpec,readWheelSources,recordedWheel} from '../../../dist/commands/create/python-wheel-sources.js'
import {parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {inspectWheelZip} from '../../../dist/core/installer/engine/cli-zip.js'
import {preparePythonWheels,wheelLock,wheelMinor} from '../../../dist/commands/create/python-wheels.js'

const execute=promisify(execFile)

// Parse the pinned setup file as data. Only the simple single-extension
// declaration below is supported. No imports or calls from setup.py run.
const build=String.raw`
import ast,os,resource,sys
from pathlib import Path
resource.setrlimit(resource.RLIMIT_CPU,(100,110))
resource.setrlimit(resource.RLIMIT_AS,(3*1024**3,3*1024**3))
resource.setrlimit(resource.RLIMIT_FSIZE,(64*1024**2,64*1024**2))
module,revision=sys.argv[1:]
def require(condition):
    if not condition:
        raise ValueError("unsupported extension declaration")
def render(node):
    return ast.dump(node,include_attributes=False)
def expression(code):
    return render(ast.parse(code,mode="eval").body)
decl=ast.parse(Path('/source/setup.py').read_text(encoding='utf-8'))
imports={"from setuptools import setup, Extension","from Cython.Build import cythonize","import numpy as np"}
require(len(decl.body)==5 and {ast.unparse(n) for n in decl.body[:3]}==imports)
spec,setup=decl.body[-2:]
require(isinstance(spec,ast.Assign) and len(spec.targets)==1 and isinstance(spec.targets[0],ast.Name))
require(isinstance(spec.value,ast.List) and len(spec.value.elts)==1)
ext=spec.value.elts[0]
require(isinstance(ext,ast.Call) and render(ext.func)==expression("Extension"))
require([render(a) for a in ext.args]==[expression(repr(module)),expression(repr([module+".pyx"]))])
opts={k.arg:render(k.value) for k in ext.keywords}
require(len(opts)==len(ext.keywords) and opts.get("include_dirs")==expression("[np.get_include()]"))
flags={expression("['-O"+n+"']"):"-O"+n for n in "0123"}
require(all(key=="include_dirs" or key in ("extra_compile_args","extra_link_args") and val in flags for key,val in opts.items()))
require(isinstance(setup,ast.Expr) and render(setup.value)==expression("setup(ext_modules=cythonize("+spec.targets[0].id+"))"))
source=Path('/source/module.pyx').read_bytes()
import re
require(not re.search(rb"(?im)^\s*#\s*distutils\s*:|\binclude\s*['\x22]|\bextern\s+from\b",source))
Path(module+'.pyx').write_bytes(source)
from setuptools import Extension,setup
from Cython.Build import cythonize
import numpy as np
options={k:[flags[v]] for k,v in opts.items() if k!="include_dirs"}
extension=Extension(module,[module+'.pyx'],include_dirs=[np.get_include()],**options)
setup(name=module,version='0+g'+revision,ext_modules=cythonize([extension],language_level=3),
      script_name='build.py',script_args=['bdist_wheel','--dist-dir','/out'])
`

async function compile(dir,out,spec,minor) {
  const args=['--unshare-all','--new-session','--die-with-parent','--clearenv','--cap-drop','ALL',
    '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--dev','/dev','--proc','/proc','--tmpfs','/tmp','--dir','/tmp/work','--chdir','/tmp/work',
    '--ro-bind',join(dir,'venv'),'/tools','--ro-bind',join(dir,'source'),'/source','--bind',out,'/out',
    '--setenv','PATH','/usr/bin:/bin','--setenv','HOME','/tmp','--setenv','LC_ALL','C.UTF-8',
    '--setenv','SOURCE_DATE_EPOCH','1704067200','--setenv','CFLAGS','-g0','--setenv','OPENBLAS_NUM_THREADS','1',
    '--','/tools/bin/python','-I','-B','-c',build,spec.module,spec.revision]
  await execute('/usr/bin/bwrap',args,{env:{},timeout:180000,maxBuffer:1024*1024,killSignal:'SIGKILL'})
    .catch(()=>{throw Error('isolated extension build failed or unsupported declaration')})
  const names=await readdir(out)
  const abi='cp'+minor.replace('.','')
  const name=spec.module+'-0+g'+spec.revision+'-'+abi+'-'+abi+'-linux_x86_64.whl'
  assert.deepEqual(names,[name],'unexpected extension output')
  const file=join(out,name)
  const bytes=await readIntakeFile(file,false,16*1024*1024)
  await inspectWheelZip(file)
  return {name,bytes}
}

export async function prepareExtension({source,accept,lock,out}) {
  for(const input of [source,lock,out])
    assert(typeof input==='string' && input===resolve(input),'expected explicit absolute source, lock and output paths')
  assert(process.platform==='linux' && process.arch==='x64','requires Linux x86_64 and bubblewrap')
  assert(typeof accept==='string' && /^[a-f0-9]{64}$/.test(accept),'expected accepted review digest')
  const raw=await readIntakeFile(join(source,'reviewed.json'),false,8192)
  assert.equal(intakeHash(raw),accept,'reviewed source or build inputs changed')
  const spec=extensionSpec(parseUnambiguousJson(raw.toString('utf8')))
  const wheels=await wheelLock(lock)
  assert.equal(wheels?.digest,spec.buildLockSha256)
  assert.deepEqual(wheels.wheels.map(w=>w.name.split('-')[0].toLowerCase()).sort(),['cython','numpy','setuptools'])
  const manifest=await readWheelSources(join(dirname(lock),'wheel-sources.json'))
  const tools=wheels.wheels.map(wheel=>recordedWheel(manifest,wheel))
  assert(tools.every(tool=>tool.indexUrl==='https://pypi.org/simple/'),'expected pinned PyPI build tools')
  const lockBytes=await readIntakeFile(lock,false,128*1024)
  assert.equal(intakeHash(lockBytes),spec.buildLockSha256)
  for(const [index,tool] of tools.entries()){
    const bytes=await readIntakeFile(wheels.wheels[index].file,false,256*1024**2)
    assert(bytes.length===tool.bytes && intakeHash(bytes)===tool.sha256,'build tool does not match the reviewed lock')
  }
  const minor=wheelMinor(wheels)
  assert(/^3\.1[0-3]$/.test(minor))
  const python='/usr/bin/python'+minor
  const dir=await mkdtemp(join(tmpdir(),'reviewed-build-'))
  try {
    await mkdir(join(dir,'source'),{mode:0o700})
    for(const [name,local,expected] of [['setup.py','setup.py',spec.setupSha256],[spec.module+'.pyx','module.pyx',spec.sourceSha256]]) {
      const data=await readIntakeFile(join(source,name),false,512*1024)
      assert.equal(intakeHash(data),expected,'reviewed source changed')
      await writeFile(join(dir,'source',local),data,{flag:'wx',mode:0o400})
    }
    await preparePythonWheels(dir,{path:python,runtime:minor},wheels)
    // Only distribute a repeatable build. An installation alone cannot
    // establish that two archives with the same source are identical.
    const runs=[]
    for(const attempt of ['a','b']) {
      const dest=join(dir,attempt)
      await mkdir(dest,{mode:0o700})
      runs.push(await compile(dir,dest,spec,minor))
    }
    const [{bytes,name},again]=runs
    assert(name===again.name && bytes.equals(again.bytes),'non-deterministic extension build')
    const facts={filename:name,sha256:intakeHash(bytes),bytes:bytes.length,imports:[spec.module],build:spec}
    await assertIntakePath(dirname(out))
    assert(basename(out) && out!==dirname(out))
    await mkdir(out,{mode:0o700})
    await writeFile(join(out,name),bytes,{flag:'wx',mode:0o600})
    const receipt=join(out,'build-inputs')
    await mkdir(receipt,{mode:0o700})
    const json=value=>JSON.stringify(value,null,2)+'\n'
    for(const [file,value] of [
      ['artifact.json',json(facts)],['reviewed.json',raw],[wheels.digest+'.txt',lockBytes],
      ['wheel-sources.json',json({schemaVersion:1,wheels:tools})],
    ])await writeFile(join(receipt,file),value,{flag:'wx',mode:0o600})
    return {name,sha256:facts.sha256}
  } finally {await rm(dir,{recursive:true,force:true})}
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values}=parseArgs({options:Object.fromEntries(['source','lock','accept','out'].map(k=>[k,{type:'string'}]))})
  for (const key of ['source','lock','out'])values[key]=resolve(values[key])
  console.log(JSON.stringify(await prepareExtension(values)))
}

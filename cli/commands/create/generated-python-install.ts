// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir, readdir, writeFile} from 'node:fs/promises'
import {isAbsolute, join} from 'node:path'
import {assertIntakePath, intakeHash, readIntakeFile} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {run} from '../../core/shared/process.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'
import type {InstallOptions, InstallPlan} from '../../core/installer/engine/types.js'
import {beginStartupCheck, completeStartupCheck, dshHome} from '../../core/installer/engine/shared.js'
import {parseUnambiguousJson} from '../metaharness/manifest.js'
import {inspectPythonFiles, pythonBin, pythonExecutable, type PythonEntry} from './paper2plugin/python-entries.js'
import {checkPythonProject, type PythonProject} from './paper2plugin/python-project.js'
import {safeRepoPath} from './paper2plugin/repo-manifests.js'

interface PythonSpec {repository:string; revision:string; directory:string; bin:string; python:PythonEntry; project?:PythonProject}
export interface GeneratedPythonArtifact {
  entryId:string; entryVersion:string; spec:PythonSpec; source:string; modules?:Record<string,string>; digest:string
}

// The only executable input is the exact reviewed source. Never interpolate task
// strings into a shell or select a module/function from invocation arguments.
const packageLoader=String.raw`import importlib.util
base = pathlib.Path(__file__).with_name("modules")
files = {item["path"]:item["sha256"] for item in project["files"]}
parents = {parent for name in files for parent in pathlib.PurePosixPath(name).parents}
def check_tree(folder):
    if folder.is_symlink() or not folder.is_dir(): raise SystemExit("invalid Python module directory")
    for child in folder.iterdir():
        rel=child.relative_to(base)
        if child.is_symlink(): raise SystemExit("unexpected Python module link")
        if rel in parents: check_tree(child)
        elif rel.as_posix() not in files or not child.is_file(): raise SystemExit("unexpected Python module")
check_tree(base)
for path,digest in files.items():
    if hashlib.sha256((base/path).read_bytes()).hexdigest()!=digest:
        raise SystemExit("reviewed Python module changed: "+path)
source=base/project["entry"]
root=base/project["root"]
sys.path.insert(0,str(root))
if source.parent!=root and not (source.parent/"__init__.py").is_file():
    sys.path.insert(1,str(source.parent))
module=".".join(source.relative_to(root).with_suffix("").parts)
def load_entry(name):
    resolved=importlib.util.find_spec(module)
    if resolved is None or resolved.origin!=str(source):
        raise SystemExit("Python entry did not resolve to reviewed source")
    return runpy.run_module(module,run_name=name,alter_sys=True)
`

function launcher(spec:PythonSpec) {
  const load=spec.project?'load_entry(':'runpy.run_path(str(source),run_name='
  const verify=spec.project?packageLoader:String.raw`source = pathlib.Path(__file__).with_name("source.py")
if hashlib.sha256(source.read_bytes()).hexdigest() != spec["sha256"]:
    raise SystemExit("reviewed Python source changed")
`
  return String.raw`# LOCKED: false
import argparse, contextlib, hashlib, inspect, json, pathlib, runpy, sys
${verify}if spec["name"] is None:
    ${load}"__main__")
else:
    with contextlib.redirect_stdout(sys.stderr):
        func = ${load}"__paper_component__").get(spec["name"])
    if not inspect.isfunction(func) or inspect.iscoroutinefunction(func) or inspect.isgeneratorfunction(func):
        raise SystemExit("missing synchronous function")
    signature = inspect.signature(func)
    declared = [(p.name,p.default is inspect.Parameter.empty) for p in signature.parameters.values()]
    if declared != [(p["name"],p["required"]) for p in spec["parameters"]]:
        raise SystemExit("reviewed function signature changed")
    def fields(pairs):
        if len(dict(pairs)) != len(pairs): raise ValueError("duplicate JSON key")
        return dict(pairs)
    def invalid(value): raise ValueError("non-finite number")
    parser = argparse.ArgumentParser(prog=command, description=spec["name"]+str(signature))
    parser.add_argument("--json", required=True, help="JSON object of named arguments, or - for stdin")
    raw = parser.parse_args().json
    if raw == "-": raw = sys.stdin.read(1048577)
    if len(raw)>1048576: parser.error("input exceeds 1 MiB")
    try:
        args=json.loads(raw,object_pairs_hook=fields,parse_constant=invalid)
        if not isinstance(args,dict): raise ValueError("expected JSON object")
        signature.bind(**args)
    except (ValueError,TypeError) as error: parser.error(str(error))
    with contextlib.redirect_stdout(sys.stderr):
        result=func(**args)
    print(json.dumps({"result":result},allow_nan=False,ensure_ascii=False))
`
}

function program(spec:PythonSpec) {
  return 'import json\ncommand = '+JSON.stringify(spec.bin)+'\nspec = json.loads('+JSON.stringify(JSON.stringify(spec.python))+')\n'+
    (spec.project?'project = json.loads('+JSON.stringify(JSON.stringify(spec.project))+')\n':'')+launcher(spec)
}

function verifyModules(spec:PythonSpec,source:string,modules?:Record<string,string>) {
  const project=spec.project
  if (!project) {assert(!modules,'unexpected Python modules');return}
  assert(modules && typeof modules==='object' && !Array.isArray(modules),'missing Python module sources')
  checkPythonProject(project,(spec.directory?spec.directory+'/':'')+spec.python.path,source,modules)
  assert(Object.keys(modules).length===project.files.length-1 && !Object.hasOwn(modules,project.entry) &&
    project.files.every(f=>f.path===project.entry || Object.hasOwn(modules,f.path)),'unexpected Python modules')
}

export function pythonArtifact(row:Pick<UserEntry,'entry'|'id'|'version'|'materials'>):GeneratedPythonArtifact {
  const source=row.materials.find(f=>f.source==='source.py')?.content
  const paper=row.materials.find(f=>f.source==='paper.json')
  assert(row.entry.type==='cli' && source && paper,'missing frozen Python adapter files')
  const {repository,revision,directory,bin,python,project}=parseUnambiguousJson(paper.content) as PythonSpec
  assert(row.materials.length===(project?3:2),'unexpected Python adapter materials')
  const payload=row.materials.find(f=>f.source==='python-modules.json')
  const modules=payload ? parseUnambiguousJson(payload.content) as Record<string,string> : undefined
  assert(row.entry.name===bin && row.entry.source.repository===repository && row.entry.source.revision===revision,
    'Python source identity differs from the reviewed Entry')
  const spec={repository,revision,directory,bin,python,...(project?{project}:{})}
  verifyModules(spec,source,modules)
  const body={entryId:row.id,entryVersion:row.version,spec,source,...(modules?{modules}:{})}
  return {...body,digest:snapshotDigest({...body,launcher:launcher(spec)})}
}

export const pythonSource=(a:GeneratedPythonArtifact)=>'user-cli:'+a.entryId.split('/').at(-1)+'@'+a.digest

async function resolvePython(input:string, options:InstallOptions) {
  const match=/^user-cli:([a-f0-9]{24})@([a-f0-9]{64})$/.exec(input)
  assert(match,'invalid Python artifact locator')
  let artifact=options.generatedPythonArtifact
  if (!artifact) {
    const {loadUserInventory}=await import('../../core/catalog/user-inventory.js')
    const row=(await loadUserInventory()).entries.find(e=>e.id==='cli:user/added/'+match[1])
    assert(row,'Python adapter not in current inventory')
    artifact=pythonArtifact(row)
  }
  const {digest,...body}=artifact
  const {repository,revision,directory,bin,python}=body.spec
  assert(body.entryId==='cli:user/added/'+match[1] && /^[a-f0-9]{64}$/.test(body.entryVersion) &&
    digest===match[2] && digest===snapshotDigest({...body,launcher:launcher(body.spec)}) &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository) && /^[a-f0-9]{40}$/.test(revision) &&
    typeof directory==='string' && (!directory || safeRepoPath(directory)) && safeRepoPath(python.path) &&
    bin===pythonBin(repository,directory,python) && intakeHash(body.source)===python.sha256,'invalid frozen Python adapter')
  verifyModules(body.spec,body.source,body.modules)
  return artifact
}

// Both the install report and the graph identify files relative to the repository root.
export function pythonSourceManifest(spec:PythonSpec):PythonProject {
  if (spec.project) return spec.project
  const entry=(spec.directory ? spec.directory+'/' : '')+spec.python.path
  return {entry,root:spec.directory,files:[{path:entry,sha256:spec.python.sha256}],missing:[]}
}

export async function planGeneratedPython(input:string,options:InstallOptions):Promise<InstallPlan> {
  const {spec,digest}=await resolvePython(input,options)
  assert((!options.type || options.type==='cli') && (!options.bin || options.bin===spec.bin) && !options.asset &&
    !options.entrypoint && !options.version && !options.sha256 && options.stripComponents===undefined && !options.serverName &&
    !options.skill && !options.profile && !options.headerBindings && !options.mcpToolSelection,'unsupported Python adapter override')
  const providerId='cli-python-'+digest.slice(0,24)
  const providerPath=join(dshHome(options),'dsh-med','providers','cli',providerId)
  return {type:'cli',requestedSource:input,resolvedSource:input,revision:spec.revision,destination:providerPath,
    installability:'ready',verification:'provider-metadata',requiresAllowUnreviewed:true,
    actions:['verify the frozen Python entry and activate '+spec.bin],
    warnings:['Startup executes the reviewed Python file. Interpreter and optional imports must already be available.'],
    details:{providerKind:'generated-python',bin:spec.bin,providerId,providerPath,repository:spec.repository,
      sha256:digest,sourceEvidence:Object.fromEntries(pythonSourceManifest(spec).files.map(f=>[f.path,f.sha256]))}}
}

export async function prepareGeneratedPython(plan:InstallPlan,options:InstallOptions) {
  const artifact=await resolvePython(plan.resolvedSource,options)
  const {spec,source}=artifact
  const expected=await planGeneratedPython(plan.resolvedSource,{...options,generatedPythonArtifact:artifact})
  const dir=expected.destination!
  assert(dir===plan.details.providerPath && spec.bin===plan.details.bin && expected.revision===plan.revision,'Python installation plan changed')
  const python=spec.python
  assert(!spec.project?.missing.length,'incomplete pinned Python modules: '+spec.project?.missing.join(', '))
  const entries=await inspectPythonFiles({[python.path]:source})
  assert(entries.some(e=>snapshotDigest(e)===snapshotDigest(python)),'unverified Python entry')
  await assertIntakePath(dir)
  await mkdir(dir,{recursive:true,mode:0o700})
  await assertIntakePath(dir)
  const files=new Map<string,string>([['invoke.py',program(spec)]])
  if (spec.project) {
    for (const {path} of spec.project.files) {
      files.set('modules/'+path,path===spec.project.entry ? source : artifact.modules![path]!)
    }
  } else files.set('source.py',source)
  const folders=new Set<string>([''])
  for (const [name,content] of files) {
    const parts=name.split('/')
    for (let i=1;i<parts.length;i++) {
      const relative=parts.slice(0,i).join('/')
      if (folders.has(relative)) continue
      const parent=join(dir,relative)
      await assertIntakePath(parent)
      await mkdir(parent,{recursive:true,mode:0o700})
      await assertIntakePath(parent)
      folders.add(relative)
    }
    const file=join(dir,name), prior=await readIntakeFile(file,true,1024*1024)
    if (!prior) await writeFile(file,content,{flag:'wx',mode:0o600})
    else assert(prior.equals(Buffer.from(content)),'installed Python adapter differs from reviewed files')
  }
  async function checkTree() {
    for (const folder of folders) {
      await assertIntakePath(join(dir,folder))
      for(const child of await readdir(join(dir,folder),{withFileTypes:true})) {
        const rel=folder?folder+'/'+child.name:child.name
        assert(child.isDirectory()?folders.has(rel):child.isFile() && files.has(rel),'unexpected files in Python adapter')
      }
    }
  }
  await checkTree()
  const env={PATH:process.env.PATH,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}
  const executable=await run([pythonExecutable(),'-I','-S','-c','import sys; print(sys.executable)'],{cwd:dir,env,timeoutMs:10000})
  const command=executable.stdout.trim()
  assert(executable.exitCode===0 && isAbsolute(command),'missing Python 3 interpreter')
  const target=join(dir,'invoke.py')
  const args=['-I','-B',target]
  if (options.verificationMode!=='installation') {
    beginStartupCheck()
    const check=await run([command,...args,'--help'],{cwd:dir,env,timeoutMs:20000,maxOutputBytes:65536})
    const missing=/ModuleNotFoundError: No module named '([\w.]+)'/.exec(check.stderr)
    assert(check.exitCode===0 && check.stdout.trim(),missing?'missing Python module '+missing[1]:'Python adapter startup failed')
    for (const [name,content] of files) assert((await readIntakeFile(join(dir,name),false,1024*1024))?.equals(Buffer.from(content)),'Python adapter changed during startup')
    await checkTree()
    completeStartupCheck('frozen-python-help:'+spec.bin)
  }
  return {target,command,args}
}

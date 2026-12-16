// LOCKED: false
import assert from 'node:assert/strict'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {run} from '../../../core/shared/process.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {parseUnambiguousJson, object} from '../../metaharness/manifest.js'
import {safeRepoPath, repoCommands, type RepoCommand} from './repo-manifests.js'
import type {GitHubRepoProbe} from './literature.js'

export interface PythonEntry {
  path: string; sha256: string; name: string | null; signature: string; description: string
  parameters: {name:string; annotation:string; required:boolean}[]
  returns: string
}

export const pythonExecutable = () => process.platform === 'win32' ? 'python' : 'python3'

// Parse only. No imports from the checkout, evaluation of defaults or build backend.
const scanner = String.raw`
import ast,json,sys
files=json.load(open(sys.argv[1],encoding="utf-8"))
result=[]
def annotation(n):
    return ast.unparse(n)[:160] if n and hasattr(ast,"unparse") else ""
def guarded(n):
    return isinstance(n,ast.If) and isinstance(n.test,ast.Compare) and isinstance(n.test.left,ast.Name) and n.test.left.id=="__name__" and len(n.test.ops)==1 and isinstance(n.test.ops[0],ast.Eq) and isinstance(n.test.comparators[0],ast.Constant) and n.test.comparators[0].value=="__main__"
for path,code in files.items():
    try: tree=ast.parse(code,filename=path)
    except (ValueError,SyntaxError,RecursionError): continue
    functions=[n for n in tree.body if isinstance(n,ast.FunctionDef)]
    if len(result)>=48: break
    if any(guarded(n) for n in tree.body) and any(isinstance(n,ast.ImportFrom) and n.module=="argparse" or isinstance(n,ast.Import) and any(a.name=="argparse" for a in n.names) for n in tree.body):
        result.append([path,None,"__main__", (ast.get_docstring(tree) or "")[:240], [], ""])
        continue
    for n in functions:
        a=n.args
        if n.name.startswith("_") or not n.name.isascii() or n.decorator_list or a.posonlyargs or a.vararg or a.kwarg: continue
        if sum(f.name==n.name for f in functions)!=1 or any(isinstance(k,(ast.Yield,ast.YieldFrom)) for k in ast.walk(n)): continue
        args=a.args+a.kwonlyargs
        if len(args)>32 or any(not k.arg.isascii() or k.arg in ("self","cls","__proto__","constructor","prototype") for k in args): continue
        defaults=[None]*(len(a.args)-len(a.defaults))+a.defaults+a.kw_defaults
        params=[[k.arg,annotation(k.annotation),default is None] for k,default in zip(args,defaults)]
        end=(n.returns or (args[-1] if args else n))
        lines=code.splitlines(keepends=True)
        signature="".join(lines[n.lineno-1:min(end.end_lineno,n.body[0].lineno)]).rstrip()[:1200]
        if not signature: continue
        result.append([path,n.name,signature,(ast.get_docstring(n) or "")[:240],params,annotation(n.returns)])
        if len(result)>=48: break
    if len(result)>=48: break
print(json.dumps(result,ensure_ascii=True))
`

async function readPythonAst(code:string, files:Record<string,string>):Promise<unknown> {
  const dir=await mkdtemp(join(tmpdir(),'paper-python-ast-'))
  try {
    const file=join(dir,'input.json')
    await writeFile(file,JSON.stringify(files),{flag:'wx',mode:0o600})
    const res=await run([pythonExecutable(),'-I','-S','-B','-c',code,file],{cwd:dir,timeoutMs:10000,maxOutputBytes:1024*1024})
    assert(res.exitCode===0,'Python AST inspection failed')
    return parseUnambiguousJson(res.stdout)
  } finally {await rm(dir,{recursive:true,force:true})}
}

export async function inspectPythonFiles(files:Record<string,string>):Promise<PythonEntry[]> {
  if (!Object.keys(files).length) return []
  assert(Object.keys(files).length<=12 && Object.entries(files).every(([p,s])=>safeRepoPath(p) && p.endsWith('.py') &&
    typeof s==='string' && Buffer.byteLength(s)<=128000 && !s.includes('\0')), 'invalid Python source set')
  const found=await readPythonAst(scanner,files)
  assert(Array.isArray(found) && found.length<=48)
  return found.map(row=>{
    assert(Array.isArray(row) && row.length===6)
    const [path,name,signature,description,params,returns]=row
    assert(typeof path==='string' && Object.hasOwn(files,path) && (name===null || typeof name==='string' && /^[A-Za-z]\w*$/.test(name)) &&
      typeof signature==='string' && typeof description==='string' && typeof returns==='string' && Array.isArray(params))
    const parameters=params.map(p=>{
      assert(Array.isArray(p) && typeof p[0]==='string' && typeof p[1]==='string' && typeof p[2]==='boolean')
      return {name:p[0],annotation:p[1],required:p[2]}
    })
    return {path,sha256:intakeHash(files[path]!),name,signature,description,parameters,returns}
  })
}

// Parse imports, including function-local ones, without importing the package.
const imports=String.raw`
import ast,json,sys
out=[]
for path,src in json.load(open(sys.argv[1],encoding="utf-8")).items():
    try: tree=ast.parse(src,filename=path)
    except (ValueError,SyntaxError,RecursionError):
        out.append([path,None])
        continue
    refs=[]
    for node in ast.walk(tree):
        if isinstance(node,ast.Import):
            refs.extend([0,n.name,[]] for n in node.names)
        if isinstance(node,ast.ImportFrom):
            refs.append([node.level,node.module or "",[n.name for n in node.names]])
    out.append([path,refs if len(refs)<=256 else None])
print(json.dumps(out))
`
export type ImportRef=[number,string,string[]]
export async function importRefs(files:Record<string,string>) {
  const rows=await readPythonAst(imports,files)
  assert(Array.isArray(rows) && rows.length===Object.keys(files).length,'invalid Python import list')
  const results=new Map<string,ImportRef[]|null>()
  for (const row of rows) {
    assert(Array.isArray(row) && typeof row[0]==='string' && Object.hasOwn(files,row[0]) && !results.has(row[0]))
    const refs=row[1]
    assert(refs===null || Array.isArray(refs) && refs.length<=256 && refs.every(r=>Array.isArray(r) &&
      Number.isSafeInteger(r[0]) && r[0]>=0 && typeof r[1]==='string' && Array.isArray(r[2]) &&
      r[2].every(n=>typeof n==='string')),'invalid Python imports')
    results.set(row[0],refs)
  }
  return results
}

// An adapter command has its own deterministic name, never an invented upstream bin.
export function pythonBin(repository:string, directory:string, entry:PythonEntry) {
  const base=(entry.name ?? entry.path.split('/').at(-1)!.slice(0,-3)).toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,42)
  return 'py-'+base+'-'+snapshotDigest([repository.toLowerCase(),directory,entry.path,entry.name]).slice(0,12)
}
export function validatePythonProbe(probe:GitHubRepoProbe) {
  if (probe.pythonFile!==undefined) assert(typeof probe.pythonFile==='string' && safeRepoPath(probe.pythonFile) &&
    probe.pythonFile.endsWith('.py') && !probe.pythonFile.includes('/'),'invalid Python file')
  if (probe.pythonScanIssue!==undefined) assert(typeof probe.pythonScanIssue==='string' && probe.pythonScanIssue.length<=500)
  const entries=probe.pythonEntries
  if (entries===undefined) return
  assert(probe.revision && Array.isArray(entries) && entries.length<=48,'invalid frozen Python entries')
  const ids=new Set<string>()
  for (const e of entries) {
    assert(e && typeof e.path==='string' && safeRepoPath(e.path) && e.path.endsWith('.py') &&
      (!probe.pythonFile || e.path===probe.pythonFile) && Object.hasOwn(probe.samples,e.path) &&
      Buffer.byteLength(probe.samples[e.path]!)<=128000 && probe.reads[e.path]===e.sha256 &&
      typeof e.signature==='string' && e.signature.length>0 && probe.samples[e.path]!.includes(e.signature) &&
      (e.name===null || typeof e.name==='string' && /^[a-zA-Z]\w*$/.test(e.name)) &&
      typeof e.description==='string' && typeof e.returns==='string' && Array.isArray(e.parameters) &&
      e.parameters.length<=32 && e.parameters.every(p=>p && typeof p.name==='string' && /^[a-zA-Z_]\w*$/.test(p.name) &&
        typeof p.required==='boolean' && typeof p.annotation==='string'),'invalid frozen Python entry')
    const id=pythonBin(probe.repository,probe.subdirectory,e)
    assert(!ids.has(id),'duplicate Python command')
    ids.add(id)
  }
}

export function probeCommands(probe:GitHubRepoProbe):RepoCommand[] {
  const declared=repoCommands(probe.manifests)
  if (!probe.pythonFile && declared.length) return declared
  return (probe.pythonEntries ?? []).map(python=>{
    const path=python.path
    assert(safeRepoPath(path) && path.endsWith('.py') && Object.hasOwn(probe.samples,path) &&
      intakeHash(probe.samples[path]!)===python.sha256 && probe.reads[path]===python.sha256,'frozen Python source mismatch')
    const project=probe.pythonProjects?.projects[path]
    return {kind:'python-adapter',bin:pythonBin(probe.repository,probe.subdirectory,python),paths:[path],python,
      ...(project?{pythonProject:{fileCount:project.files.length,missing:project.missing,digest:snapshotDigest(project)}}:{})}
  })
}

export function pythonPaths(tree:unknown,prefix:string) {
  const items=object(tree).tree
  assert(Array.isArray(items) && items.length<=100000)
  return [...new Set(items.flatMap(i=>{
    if (i?.type!=='blob' || !['100644','100755'].includes(i.mode) || typeof i.path!=='string' || !i.path.startsWith(prefix)) return []
    const path:string=i.path.slice(prefix.length)
    if (!safeRepoPath(path) || !path.endsWith('.py') || /(^|\/)(\.|_|tests?\/|examples?\/|docs?\/|venv\/|test_|setup\.py$|conftest\.py$)/.test(path)) return []
    return [path]
  }))].sort().slice(0,8)
}

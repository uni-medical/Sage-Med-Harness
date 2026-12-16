// LOCKED: false
import assert from 'node:assert/strict'
import {posix} from 'node:path'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {object} from '../../metaharness/manifest.js'
import {importRefs, type ImportRef, type PythonEntry} from './python-entries.js'
import type {GitHubRepoProbe} from './literature.js'
import {safeRepoPath} from './repo-manifests.js'

export interface PythonProject {
  entry: string
  root: string
  files: {path:string; sha256:string}[]
  missing: string[]
}
export interface PythonProjects {
  projects: Record<string,PythonProject>
  sources: Record<string,string>
}

const maxFiles=32, maxBytes=768*1024
const sourcePath=(s:string)=>typeof s==='string' && safeRepoPath(s) && s.endsWith('.py') &&
  !s.split('/').some(segment=>segment.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))

function moduleRoot(entry:string,paths:Set<string>) {
  const dirs=entry.split('/').slice(0,-1)
  const src=dirs.lastIndexOf('src')
  if (src>=0) return dirs.slice(0,src+1).join('/')
  const parents=[...dirs]
  while (parents.length && paths.has([...parents,'__init__.py'].join('/'))) parents.pop()
  return parents.length<dirs.length ? parents.join('/') : ''
}

// Resolve only modules present in the pinned tree. An external import never
// becomes an inferred package installation or an executable setup command.
function resolveImports(path:string,root:string,refs:ImportRef[],paths:Set<string>) {
  const files=new Set<string>(), missing=new Set<string>()
  const prefix=root ? root+'/' : ''
  const dirs=path.slice(prefix.length).split('/').slice(0,-1)
  const addParents=(parts:string[])=>{
    for (let n=1;n<=parts.length;n++) {
      const init=prefix+parts.slice(0,n).join('/')+'/__init__.py'
      if (paths.has(init)) files.add(init)
    }
  }
  addParents(dirs)
  const locate=(parts:string[])=>{
    if (!parts.length) return false
    const base=prefix+parts.join('/')
    const init=base+'/__init__.py', file=base+'.py'
    if (!paths.has(init) && !paths.has(file)) return false
    addParents(parts.slice(0,-1))
    files.add(paths.has(init)?init:file)
    return true
  }
  for (const [level,module,names] of refs) {
    if (level>dirs.length) {missing.add(path+' (relative import)');continue}
    const parts=[...(level?dirs.slice(0,dirs.length-level+1):[]),...(module?module.split('.'):[])]
    const base=locate(parts)
    let children=false
    for (const name of names) if (name!=='*' && locate([...parts,name])) children=true
    const local=level>0 || paths.has(prefix+parts[0]+'/__init__.py')
    if (local && !base && !children) missing.add(prefix+parts.join('/')+'.py')
    // Loose scripts often import a sibling by name.
    if (!local && !base && !children && dirs.length && !paths.has(prefix+dirs.join('/')+'/__init__.py')) {
      locate([...dirs,...parts])
    }
  }
  return {files,missing}
}

export async function freezePythonProjects(tree:unknown,prefix:string,entries:PythonEntry[],samples:Record<string,string>,
  read:(path:string)=>Promise<string|undefined>):Promise<PythonProjects|undefined> {
  const paths=new Set<string>(), links=new Set<string>()
  if (tree) {
    const rows=object(tree).tree
    assert(Array.isArray(rows) && rows.length<=100000,'invalid repository tree')
    for (const row of rows) {
      if (row?.type!=='blob' || !sourcePath(row.path)) continue
      assert(!paths.has(row.path),'duplicate Python path')
      paths.add(row.path)
      if (!['100644','100755'].includes(row.mode)) links.add(row.path)
    }
  }
  const states=[...new Set(entries.map(e=>e.path))].sort().map(path=>{
    const entry=prefix+path
    assert(sourcePath(entry) && !links.has(entry) && (!tree || paths.has(entry)),'unsafe or unlisted Python entry path')
    return {path,entry,root:moduleRoot(entry,paths),needed:new Set([entry]),seen:new Set<string>(),missing:new Set<string>()}
  })
  const contents=new Map(states.map(s=>[s.entry,samples[s.path]!]))
  const parsed=new Map<string,ImportRef[]|null>()
  let bytes=[...contents.values()].reduce((sum,s)=>sum+Buffer.byteLength(s),0)
  for (let round=0;round<8;round++) {
    const pending=[...new Set(states.flatMap(s=>[...s.needed].filter(p=>!parsed.has(p))))].sort()
    if (!pending.length) break
    const requested=pending.filter(p=>!contents.has(p) && !links.has(p)).slice(0,maxFiles-contents.size)
    for(let i=0;i<requested.length;i+=4) {
      const batch=requested.slice(i,i+4)
      const got=await Promise.all(batch.map(read))
      for(const [index,path] of batch.entries()) {
        const src=got[index]
        if (src===undefined || src.includes('\0') || bytes+Buffer.byteLength(src)>maxBytes) continue
        contents.set(path,src)
        bytes+=Buffer.byteLength(src)
      }
    }
    const available=pending.filter(p=>contents.has(p))
    const refs=available.length ? await importRefs(Object.fromEntries(available.map(p=>[p,contents.get(p)!]))) : undefined
    for(const path of pending) parsed.set(path,refs?.get(path) ?? null)
    for (const state of states) {
      for (const path of state.needed) {
        if (state.seen.has(path) || !parsed.has(path)) continue
        state.seen.add(path)
        const refs=parsed.get(path)
        if (!refs) {state.missing.add(path);continue}
        if (!tree && refs.length) state.missing.add(path+' (repository tree unavailable)')
        const resolved=resolveImports(path,state.root,refs,paths)
        for(const gap of resolved.missing) state.missing.add(gap)
        for(const file of resolved.files) state.needed.add(file)
      }
    }
  }
  const projects:Record<string,PythonProject>={}, sources:Record<string,string>={}
  for (const s of states) {
    const files=[]
    for(const path of [...s.needed].sort()) {
      const content=contents.get(path)
      if (!s.seen.has(path) || content===undefined) {s.missing.add(path);continue}
      files.push({path,sha256:intakeHash(content)})
      if (path!==s.entry) sources[path]=content
    }
    if (files.length>1 || s.missing.size) projects[s.path]={entry:s.entry,root:s.root,files,missing:[...s.missing].sort()}
  }
  return Object.keys(projects).length ? {projects,sources} : undefined
}

export function checkPythonProject(project:PythonProject,entry:string,source:string,modules:Record<string,string>) {
  object(project,['root','entry','files','missing'])
  assert(project && project.entry===entry && sourcePath(entry) && typeof project.root==='string' &&
    (!project.root || safeRepoPath(project.root)) && Array.isArray(project.files) && project.files.length<=maxFiles &&
    Array.isArray(project.missing) && project.missing.every(p=>typeof p==='string' && p.length>0 && p.length<=300),
    'invalid Python project')
  const seen=new Set<string>()
  let bytes=0
  for(const file of project.files) {
    object(file,['path','sha256'])
    assert(file && sourcePath(file.path) && (!project.root || file.path.startsWith(project.root+'/')) &&
      !seen.has(file.path.toLowerCase()),'unsafe or duplicate Python module')
    seen.add(file.path.toLowerCase())
    const value=file.path===entry ? source : modules[file.path]
    assert(typeof value==='string' && !value.includes('\0') && Buffer.byteLength(value)<=128000 &&
      intakeHash(value)===file.sha256,'Python module digest mismatch')
    bytes+=Buffer.byteLength(value)
  }
  assert(project.files.some(f=>f.path===entry) && bytes<=maxBytes,'incomplete Python project')
}

export function validatePythonProjects(probe:GitHubRepoProbe,frozen:PythonProjects) {
  object(frozen,['projects','sources'])
  const {projects,sources}=frozen
  object(projects)
  object(sources)
  assert(Object.keys(projects).length<=8 && Object.keys(sources).length<=maxFiles,'too many Python sources')
  const used=new Set<string>()
  for (const [path,project] of Object.entries(projects)) {
    assert(probe.pythonEntries?.some(e=>e.path===path),'unknown Python project entry')
    checkPythonProject(project,(probe.subdirectory ? probe.subdirectory+'/' : '')+path,probe.samples[path]!,sources)
    for (const file of project.files) if (file.path!==project.entry) used.add(file.path)
  }
  assert(Object.keys(sources).length===used.size && Object.keys(sources).every(path=>used.has(path)),
    'unexpected Python support files')
}

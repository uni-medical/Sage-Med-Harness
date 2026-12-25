// LOCKED: false
import {checkStartupGroups, startupPathPart, type StartupGroup} from './python-startup-groups.js'
import {readFunctionPrefix,type PythonFunctionPrefix} from './python-function-prefix.js'
import {readImportSelection,type PythonImportSelection} from './python-import-selection.js'
import assert from 'node:assert/strict'
import {assertPublicSource,assertShareableSource} from './github-snapshot.js'
import {posix} from 'node:path'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {environmentGuardEvidence, importBinding, importRefs, maxPythonBytes, startupGroups, type ImportRef, type ImportScan, type PythonEntry} from './python-entries.js'
import type {GitHubRepoProbe} from './literature.js'
import {safeRepoPath} from './repo-manifests.js'

export interface PythonDependency {
  module:string
  scope:'direct'|'conditional'
  bytecodePath?:string
  cythonSourcePath?:string
  declaration?: {file:string;sha256:string;requirement:string}
}
type Declaration=NonNullable<PythonDependency['declaration']>
const simpleSpec=/^([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:\[[\w,.-]+\])?(?:\s*(?:==|~=|>=|<=|!=|>|<)\s*[\w.*+-]+(?:\s*,\s*(?:==|~=|>=|<=|!=|>|<)\s*[\w.*+-]+)*)?$/
const normalize=(s:string)=>s.replace(/[._-]+/g,'-').toLowerCase()

// Preserve the full failing import in feedback. A manifest declaration
// belongs to its Python root, and is not proof of a submodule or a symbol.
export function pythonImportRequirements(dependencies:readonly PythonDependency[],modules:readonly string[]) {
  const byRoot=new Map(dependencies.map(d=>[d.module,d.declaration]))
  assert(byRoot.size===dependencies.length,'duplicate Python dependency')
  return [...new Set(modules)].map(module=>{
    assert(typeof module==='string' && module.length<=240 && /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(module),
      'invalid Python import')
    const name=module.split('.')[0]!
    const declaration=byRoot.get(name)
    const requirement=declaration?.requirement
    if (declaration)assert(typeof requirement==='string' && requirement.length<=240 &&
      !/[\r\n]/.test(requirement) && normalize(simpleSpec.exec(requirement)?.[1]??'')===normalize(name),
      'Python import does not match the declared distribution')
    return {module,requirement}
  })
}

// Only attach a literal upstream declaration with a matching distribution name.
// Imports with different names remain visible without inferring a package to install.
export async function dependencyDeclarations(files:Record<string,string>,entry?:string) {
  const {pyprojectDependencySpecs}=await import('../../../core/installer/engine/python.js')
  const declarations=new Map<string,Declaration>()
  // A monorepo may pin different versions in sibling projects. Only consider
  // enclosing declarations, nearest first, preserving manifest priority on ties.
  const relevant=Object.entries(files).filter(([path])=>!entry || entry.startsWith(path.slice(0,path.lastIndexOf('/')+1)))
  relevant.sort(([x],[y])=>y.lastIndexOf('/')-x.lastIndexOf('/'))
  for (const [file,src] of relevant) {
    const name=posix.basename(file)
    const lines=name==='pyproject.toml' ? pyprojectDependencySpecs(src)
      : name==='requirements.txt' ? src.split(/\r?\n/).map(line=>line.split(/\s+#/)[0]!)
      : name==='setup.cfg' ? (/^install_requires\s*=[ \t]*((?:\r?\n[ \t]+[^\r\n]*)+)/m.exec(src)?.[1] ?? '').split(/\r?\n/) : []
    for (const line of lines) {
      const requirement=line.trim()
      const match=requirement.length<=240 && simpleSpec.exec(requirement)
      if (!match) continue
      const key=normalize(match[1]!)
      if (!declarations.has(key)) declarations.set(key,{file,sha256:intakeHash(src),requirement})
    }
  }
  return declarations
}

export interface PythonProject {
  // Explicit import directories outside the entry package but within the
  // pinned repository. Only files listed by hash can be materialized there.
  supportRoots?: string[]
  // One reviewed source root, in addition to the entry's normal package.
  srcRoot?: string
  dependencies?: PythonDependency[]
  entry: string
  root: string
  files: {path:string; sha256:string}[]
  missing: string[]
  guardedMissing?: string[]
  startupDirectories?: string[]
  startupGroups?: StartupGroup[]
  startupLogDirectories?: string[]
  importArgumentReaders?: string[]
  importOutputDirectories?: string[]
  functionPrefix?: PythonFunctionPrefix
  importSelection?: PythonImportSelection
}

export function singleFileProject(directory:string,python:Pick<PythonEntry,'path'|'sha256'>):PythonProject {
  const entry=(directory ? directory+'/' : '')+python.path
  return {entry,root:directory,files:[{path:entry,sha256:python.sha256}],missing:[]}
}

function sourceForBytecode(file:string) {
  const item=/^(.*\/)?__pycache__\/([a-zA-Z]\w{0,119})\.cpython-\d{2,3}(?:\.opt-[12])?\.pyc$/.exec(file)
  if (item) return (item[1] ?? '')+item[2]+'.py'
}

// An unresolved import can name the repository's own package (e.g. a
// partial source tree meant to overlay another project). Treat the overlap
// as a diagnostic only. It is not authority to install a namesake package.
export function missingSourceRoot(project:PythonProject|undefined, imports:readonly string[]) {
  if (!project?.root || !project.entry.startsWith(project.root+'/')) return
  const missing=new Set(imports.map(name=>name.split('.')[0]))
  // Namespace packages may lack __init__.py at one or more ancestor levels.
  // Report the closest matching directory. Do not reinterpret a declared dependency.
  return project.root.split('/').reverse().find(root=>missing.has(root) &&
    project.dependencies?.some(d=>d.module===root && !d.declaration))
}

function importRoots(project:Pick<PythonProject,'root'|'supportRoots'|'srcRoot'|'entry'|'files'>) {
  const roots=[project.root,...(project.supportRoots ?? [])]
  const dir=posix.dirname(project.entry)
  if (dir!=='.' && !project.files.some(f=>f.path===dir+'/__init__.py')) roots.push(dir)
  if (project.srcRoot) roots.push(project.srcRoot)
  return roots
}

// Reconstruct both files from the reviewed project. The sandbox's
// traceback provides only a line number and a module name, never a path
// to read from the developer's machine.
export async function localImportEvidence(project:PythonProject,sources:Record<string,string>,location:string,
    failure:{module:string;symbol:string;access?:'attribute'}) {
  const {module,symbol}=failure
  if (failure.access!==undefined || typeof module!=='string' || module.length>240 ||
    !/^[a-zA-Z_]\w{0,119}(?:\.[a-zA-Z_]\w{0,119})*$/.test(module) ||
    typeof symbol!=='string' || !/^[a-zA-Z_]\w{0,119}$/.test(symbol))return
  const frame=/^((?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.py)#L([1-9][0-9]{0,8})$/.exec(location)
  if (!frame || location.length>400 || !safeRepoPath(frame[1]!) ||
    project.dependencies?.some(d=>d.module===module.split('.')[0] && d.declaration))return
  const caller=frame[1]!
  const roots=new Set(importRoots(project))
  const paths=[...roots].flatMap(root=>{
    const stem=(root?root+'/':'')+module.replaceAll('.','/')
    return [stem+'.py',stem+'/__init__.py']
  })
  const providers=project.files.filter(f=>paths.includes(f.path))
  const provider=providers[0]?.path
  if(providers.length!==1 || !provider || provider===caller || provider.endsWith('/__init__.py') ||
    !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z_]\w*\.py$/.test(provider) || !safeRepoPath(provider))return
  function checked(path:string) {
    const rows=project.files.filter(f=>f.path===path)
    if(rows.length!==1 || !Object.hasOwn(sources,path))return
    const source=sources[path]
    assert(typeof source==='string' && Buffer.byteLength(source)<=maxPythonBytes &&
      intakeHash(source)===rows[0]!.sha256,'import source does not match the reviewed Python project')
    return {source,sha256:rows[0]!.sha256}
  }
  const from=checked(caller),to=checked(provider)
  if(!from || !to)return
  const binding=await importBinding(from.source,to.source,frame[2]!,module,symbol)
  if(binding)return {location,sourceSha256:from.sha256,provider:{path:provider,sha256:to.sha256},binding}
}

export function importBindingGuidance(hint:NonNullable<Awaited<ReturnType<typeof localImportEvidence>>>) {
  const advice={
    declared:'找到同名顶层声明。请核对实际加载的模块、初始化顺序与循环导入。',
    indirect:'未找到明确的同名顶层声明。请核对间接导入、条件定义或动态导出。',
    unseen:'未找到同名顶层声明或显式导入。请核对该提交中调用方与提供方的接口。'
  }
  return hint.location+' 请求的名称在 '+hint.provider.path+' 中'+advice[hint.binding]+'保留原版本和原验收要求。'
}

// A matching .pyx can explain an unresolved import, but does not identify
// a distribution. Keep this read-only even when revisiting an older draft.
export function cythonSourceIndex(tree:unknown) {
  const sources=new Set<string>()
  if (!tree || object(tree).truncated!==false) return sources
  const rows=object(tree).tree
  assert(Array.isArray(rows) && rows.length<=100000,'invalid repository tree')
  const seen=new Set<string>()
  for (const row of rows) {
    if (typeof row?.path!=='string' || !row.path.endsWith('.pyx') || !safeRepoPath(row.path)) continue
    assert(!seen.has(row.path),'duplicate Cython path')
    seen.add(row.path)
    if (row.type==='blob' && ['100644','100755'].includes(row.mode)) sources.add(row.path)
  }
  return sources
}

export function cythonSourceFor(project:Pick<PythonProject,'root'|'supportRoots'|'srcRoot'|'entry'|'files'>,
    dependency:PythonDependency,sources:ReadonlySet<string>) {
  if (!sources.size || dependency.declaration || dependency.bytecodePath) return
  const roots=new Set(importRoots(project))
  const hits=[...roots].map(base=>(base?base+'/':'')+dependency.module+'.pyx').filter(p=>sources.has(p))
  if (hits.length!==1) return
  for (const root of roots) {
    const prefix=(root?root+'/':'')+dependency.module
    if (project.files.some(f=>f.path===prefix+'.py' || f.path===prefix+'/__init__.py')) return
  }
  return hits[0]
}

// Limit automatic recovery to distribution failures. An explicit operator
// lock can still be tested against the exact same source and cases.
export function pythonImportGuidance(project:PythonProject|undefined,module:string) {
  if (!project) return
  const name=module.split('.')[0]!
  const missing=missingSourceRoot(project,[module])
  if (missing) return missing+' 与入口所在源码目录同名，缺少对应的发行包声明。先核对仓库的包根目录、子模块或配套项目的固定版本，再按原命令重验。'
  const dependency=project.dependencies?.find(d=>d.module===name)
  const cached=dependency?.bytecodePath
  if (cached) return '仓库中发现字节码缓存 '+cached+'，未找到对应的 '+sourceForBytecode(cached)+'。请补齐源码后重新审阅。不会执行缓存或自动安装同名包。'
  if (dependency?.cythonSourcePath) return '固定提交的导入目录中有同名 Cython 源文件 '+dependency.cythonSourcePath+
    '。请核对扩展的构建声明，提供与该提交、Python 和平台匹配的已审阅 wheel 锁后重验。不会执行构建脚本或自动安装同名包。'
  for (const root of importRoots(project)) {
    const prefix=(root?root+'/':'')+name
    const declared=project.dependencies?.some(d=>d.module===name && d.declaration)
    const base=project.files.find(f=>f.path===prefix+'.py' || f.path===prefix+'/__init__.py')
    // A declared distribution may share a namespace with the checked-out
    // project. Only refine a match we would already classify as local.
    const branch=module.includes('.') && !declared ? project.files.find(f=>f.path.startsWith(prefix+'/')) : undefined
    if (!base && !branch) continue
    const exact=(root?root+'/':'')+module.replaceAll('.','/')
    const local=project.files.find(f=>f.path===exact+'/__init__.py') ??
      project.files.find(f=>f.path===exact+'.py') ?? base ?? branch
    if (local) return '导入指向固定提交内的模块 '+module+'（'+local.path+'）。请核对同版本文件、导出符号与导入根目录，修订后重新审阅。'
  }
}

export interface PythonProjects {
  projects: Record<string,PythonProject>
  sources: Record<string,string>
}

// Bound each entry independently. A wide import graph must not enlarge
// a single parser subprocess or the set of directories granted at startup.
// Count the transitive files separately from discovery candidates. A
// package initializer can import many small modules in a single step.
const maxProjects=8, maxFiles=512, maxBytes=maxPythonBytes
const importBatchSize=64, maxStartupDirectories=64
const sourcePath=(s:string)=>typeof s==='string' && safeRepoPath(s) && s.endsWith('.py') &&
  !s.split('/').some(segment=>segment.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))

// Metadata shares the pinned manifest. It never enters the module index
// or Python parser. Use one path and size policy for scans and transfers.
export const maxTableBytes=16*1024
export const maxVersionBytes=96
function publicMetadataPath(path:string){
  return typeof path==='string' && safeRepoPath(path) &&
    !path.split('/').some(p=>p.startsWith('.') || /(?:^|[-_.])(?:patients?|private|credentials?|secrets?|tokens?|config|settings|users?|records?)(?:[-_.]|$)/i.test(p))
}
export function labelTablePath(path:string) {
  return typeof path==='string' && path.endsWith('.json') && publicMetadataPath(path) && sourcePath(path.slice(0,-5)+'.py') &&
    /(?:^|[-_])(?:labels|classes|categories|enums)\.json$/.test(posix.basename(path))
}
export function versionFilePath(path:string) {
  return typeof path==='string' && /(?:^|\/)(?:version|VERSION)(?:\.txt)?$/.test(path) && publicMetadataPath(path) && sourcePath(path+'.py')
}
export function pythonMetadataLimit(path:string){
  return versionFilePath(path)?maxVersionBytes:labelTablePath(path)?maxTableBytes:undefined
}
function versionText(content:string){
  return Buffer.byteLength(content)<=maxVersionBytes &&
    /^v?\d{1,8}(?:\.\d{1,8}){1,4}(?:[-_.]?(?:dev|post|rc|a|alpha|b|beta|pre|preview)[-_.]?\d{0,8})?(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?(?:\r?\n)?$/i.test(content)
}
function labelDictionary(content:string) {
  if (Buffer.byteLength(content)>maxTableBytes) return false
  try {
    assertPublicSource(content)
    const rows=Object.entries(object(parseUnambiguousJson(content)))
    const label=(v:unknown)=>typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9 _().-]{0,79}$/.test(v) &&
      !/\d{7}|^(?:__proto__|prototype|constructor)$/i.test(v)
    const code=(v:unknown)=>typeof v==='number' && Number.isSafeInteger(v) && v>=0 && v<=65535
    return rows.length>0 && rows.length<=512 && rows.every(([k,v])=>label(k) &&
      (code(v) || label(v) || Array.isArray(v) && v.length>0 && v.length<=64 && v.every(code)))
  } catch {return false}
}

// A directory named src can itself be an importable package. Keep its
// initializer and its parents whenever the tree says so. In namespace layouts
// the entry's absolute imports can identify a single different import root.
function moduleRoot(entry:string,paths:Set<string>,refs:ImportRef[]) {
  const dirs=entry.split('/').slice(0,-1)
  const parents=[...dirs]
  while (parents.length && paths.has([...parents,'__init__.py'].join('/'))) parents.pop()
  const src=parents.lastIndexOf('src')
  const fallback=src>=0 ? parents.slice(0,src+1).join('/') : parents.length<dirs.length ? parents.join('/') : ''
  const candidates=new Set<string>()
  for (const [level,module,names,scope] of refs) {
    if (level || !module || scope==='stdlib') continue
    const base=module.replaceAll('.','/')
    const found=new Set<string>()
    for (let n=0;n<=parents.length;n++) {
      const root=parents.slice(0,n).join('/')
      const path=root ? root+'/'+base : base
      const exists=(file:string)=>paths.has(file+'.py') || paths.has(file+'/__init__.py')
      if (exists(path) || names.some(name=>name!=='*' && exists(path+'/'+name))) found.add(root)
    }
    // Conflicting or ambiguous paths do not authorize a different root.
    if (found.size>1) return fallback
    for (const root of found) candidates.add(root)
  }
  // The launcher also exposes the entry directory for a loose script.
  // A sibling import can coexist with one unique parent namespace.
  if (candidates.size>1 && !paths.has([...dirs,'__init__.py'].join('/'))) candidates.delete(dirs.join('/'))
  return candidates.size===1 ? [...candidates][0]! : fallback
}

// Some repositories ship command scripts inside an otherwise empty package.
// Only choose the script directory when the sibling is unambiguous and the
// command uses neither relative imports nor a module from the parent layout.
function usesScriptDirectory(entry:string,root:string,refs:ImportRef[],paths:Set<string>,declarations:Map<string,Declaration>) {
  const dir=posix.dirname(entry), prefix=root?root+'/':''
  if (dir==='.' || dir.slice(prefix.length).includes('/')) return false
  let sibling=false
  for (const [level,module,,scope] of refs) {
    if (level) return false
    if (!module) continue
    const name=module.split('.')[0]!
    if (paths.has(prefix+name+'.py') || paths.has(prefix+name+'/__init__.py') ||
        paths.has(prefix+module.replaceAll('.','/')+'.py')) return false
    if (!paths.has(dir+'/'+name+'.py')) continue
    if (scope==='stdlib' || declarations.has(normalize(name)) || paths.has(dir+'/'+name+'/__init__.py')) return false
    if (scope==='direct' && name===module && name+'.py'!==posix.basename(entry)) sibling=true
  }
  return sibling
}

// A script or root-level command package can import a sibling src/ tree.
// Its own __init__.py only controls whether to expose the script directory;
// it does not turn off the project's separately declared source layout.
// Require a complete tree, a real build manifest and a unique matching
// absolute import. Never fetch or execute setup.py to discover a package.
function sourceLayout(entry:string,refs:ImportRef[],paths:Set<string>,markers:Set<string>) {
  const dirs=entry.split('/').slice(0,-1)
  const candidates=new Set<string>()
  for (let n=0;n<=dirs.length;n++) {
    const root=[...dirs.slice(0,n),'src'].join('/')
    if (!markers.has(root) || entry.startsWith(root+'/') || paths.has(root+'/__init__.py')) continue
    for (const [level,module,,scope] of refs) {
      if (level || !module || scope==='stdlib') continue
      const top=module.split('.')[0]!
      const exists=(file:string)=>paths.has(file+'.py') || paths.has(file+'/__init__.py')
      if (exists(top) || exists([...dirs,top].join('/'))) continue
      if (exists(root+'/'+top)) candidates.add(root)
    }
  }
  if (candidates.size===1) return [...candidates][0]
}

// A package initializer may import its own driver, which uses an absolute
// import of a neighbouring package. Preserve the qualified entry and its
// initializer. Only expose a second search root for a direct, unambiguous
// dotted import with a complete path of regular files in the pinned tree.
function packageSourceLayout(entry:string,caller:string,refs:ImportRef[],paths:Set<string>,
    regular:Set<string>,declarations:Map<string,Declaration>) {
  const dir=posix.dirname(caller)
  if(!/^[a-zA-Z_]\w*$/.test(dir)||!entry.startsWith(dir+'/')||
      !regular.has(dir+'/__init__.py')||!regular.has(caller)||!regular.has(entry)||
      paths.has(dir+'.py'))return
  let linked=false
  for(const [level,name,,scope] of refs) {
    if(level||!name)continue
    const parts=name.split('.'),top=parts[0]!
    const base=dir+'/'+top
    if(!paths.has(base+'/__init__.py')&&!paths.has(base+'.py'))continue
    if(scope==='stdlib'||declarations.has(normalize(top))||paths.has(top+'.py')||
        paths.has(top+'/__init__.py')||paths.has(base+'.py')||
        !regular.has(base+'/__init__.py')||top===dir)return
    if(scope!=='direct'||parts.length<2)continue
    for(let i=1;i<parts.length-1;i++){
      const parent=dir+'/'+parts.slice(0,i+1).join('/')
      if(!regular.has(parent+'/__init__.py')||paths.has(parent+'.py'))return
    }
    const leaf=dir+'/'+parts.join('/')
    if(!regular.has(leaf+'.py')||paths.has(leaf+'/__init__.py')||paths.has(parts.join('/')+'.py'))return
    linked=true
  }
  return linked?dir:undefined
}

export function validSourceLayout({entry,root,srcRoot,files}:Pick<PythonProject,'entry'|'root'|'srcRoot'>&{files:{path:string}[]}) {
  if (srcRoot===undefined) return true
  if (root || typeof srcRoot!=='string' || !safeRepoPath(srcRoot)) return false
  if(entry.startsWith(srcRoot+'/')){
    const paths=new Set(files.map(f=>f.path))
    return /^[a-zA-Z_]\w*$/.test(srcRoot)&&paths.has(srcRoot+'/__init__.py')&&!paths.has(srcRoot+'.py')&&
      files.some(({path})=>{
        if(!path.startsWith(srcRoot+'/')||path.endsWith('/__init__.py')||!path.endsWith('.py'))return false
        const parts=path.split('/'),name=parts[1]!
        return parts.length>=3&&name!==srcRoot&&paths.has(srcRoot+'/'+name+'/__init__.py')&&
          !paths.has(name+'.py')&&!paths.has(name+'/__init__.py')&&!paths.has(srcRoot+'/'+name+'.py')
      })
  }
  if(posix.basename(srcRoot)!=='src')return false
  const parent=srcRoot.slice(0,-3)
  return entry.startsWith(parent) && !entry.startsWith(srcRoot+'/') &&
    files.some(f=>f.path.startsWith(srcRoot+'/')) && !files.some(f=>f.path===srcRoot+'/__init__.py')
}

// Resolve only modules present in the pinned tree. An external import never
// becomes an inferred package installation or an executable setup command.
// A loose script may append its working directory's parent to sys.path.
// The hint cannot grant access to that directory. Widen the package root
// only inside a complete pinned tree with an actual unambiguous import.
// Keep the original script directory on the normal loose-script path.
function scriptParent(root:string,prefix:string,entry:string,path:string,refs:ImportRef[],
    paths:Set<string>,links:Set<string>,parsed:Map<string,ImportScan|null>,seen:Set<string>) {
  if (!root || posix.dirname(entry)!==root || posix.dirname(path)!==root ||
      paths.has(root+'/__init__.py')) return
  const parent=posix.dirname(root)
  if (parent==='.' || !safeRepoPath(parent) || !(parent+'/').startsWith(prefix) ||
      paths.has(parent+'/__init__.py')) return
  // Widening must not change the identity of a previously selected file.
  const exists=(name:string)=>paths.has(name+'.py') || paths.has(name+'/__init__.py')
  const local=new Set<string>()
  for(const file of seen) {
    const scan=parsed.get(file)
    if (!scan || posix.dirname(file)!==root || scan.roots.length) return
    for(const [level,name,,scope] of scan.refs) {
      if (level) return
      const top=name.split('.')[0]!
      if (!top || scope==='stdlib' && exists(parent+'/'+top)) return
      if (exists(root+'/'+top)) {
        if (exists(parent+'/'+top)) return
        local.add(top)
      }
    }
  }
  for(const [,name,,scope] of refs) {
    if (scope==='stdlib' || !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(name) ||
        local.has(name.split('.')[0]!)) continue
    const module=name.replaceAll('.','/')
    if (exists(root+'/'+module)) continue
    const hits=[parent+'/'+module+'.py',parent+'/'+module+'/__init__.py'].filter(file=>paths.has(file))
    if (hits.length===1 && !links.has(hits[0]!)) return parent
  }
}

function resolveImports(path:string,root:string,refs:ImportRef[],paths:Set<string>,roots:string[],regular?:Set<string>) {
  const files=new Set<string>(), missing=new Set<string>(), guarded=new Set<string>(), external=new Map<string,PythonDependency['scope']>()
  const eager=new Set<string>()
  let unconditional=true
  const include=(file:string)=>{
    files.add(file)
    if(unconditional)eager.add(file)
  }
  const prefix=root ? root+'/' : ''
  assert(!root || path.startsWith(prefix),'Python file outside its import root')
  const dirs=path.slice(prefix.length).split('/').slice(0,-1)
  const addParents=(parts:string[],base=prefix)=>{
    for (let n=1;n<=parts.length;n++) {
      const init=base+parts.slice(0,n).join('/')+'/__init__.py'
      if (paths.has(init)) include(init)
    }
  }
  addParents(dirs)
  const locate=(parts:string[],dir=prefix)=>{
    if (!parts.length) return false
    const base=dir+parts.join('/')
    const init=base+'/__init__.py', file=base+'.py'
    if (!paths.has(init) && !paths.has(file)) return false
    addParents(parts.slice(0,-1),dir)
    include(paths.has(init)?init:file)
    return true
  }
  for (const [level,module,names,scope,fallback,retry] of refs) {
    unconditional=scope!=='conditional'
    if (level>dirs.length) {
      const base=prefix+module.replaceAll('.','/')
      const candidates=[base+'.py',base+'/__init__.py'].filter(file=>paths.has(file))
      if (retry==='absolute' && candidates.length===1 && regular?.has(candidates[0]!)) {
        // The handler is also scanned normally. Including the file here
        // makes read failures, syntax errors and its own imports mandatory.
        locate(module.split('.'))
      } else missing.add(path+' (relative import)')
      continue
    }
    const parts=[...(level?dirs.slice(0,dirs.length-level+1):[]),...(module?module.split('.'):[])]
    const base=locate(parts)
    let children=false
    for (const name of names) if (name!=='*' && locate([...parts,name])) children=true
    const local=level>0 || paths.has(prefix+parts[0]+'/__init__.py')
    if (local && !base && !children) (fallback?guarded:missing).add(prefix+parts.join('/')+'.py')
    // Loose scripts often import a sibling by name.
    if (!local && !base && !children && dirs.length && !paths.has(prefix+dirs.join('/')+'/__init__.py')) {
      if (locate([...dirs,...parts])) continue
    }
    if (!local && !base && !children && scope!=='stdlib' && roots.some(dir=>{
      let found=locate(parts,dir+'/')
      for (const name of names) if (name!=='*' && locate([...parts,name],dir+'/')) found=true
      return found
    })) continue
    const top=parts[0]
    if (!local && !base && !children && scope!=='stdlib' && top && /^[a-zA-Z]\w{0,119}$/.test(top) &&
      external.get(top)!=='direct') external.set(top,scope)
  }
  return {files,missing,guarded,external,eager}
}

// Freeze every path, including the branches. A dependency is direct only
// if it is reachable through an unbroken chain of top-level imports. Walk
// after discovery so a later unconditional path can promote a shared child.
type ImportEdges={eager:Set<string>;external:Map<string,PythonDependency['scope']>}
function eagerModules(entry:string,imports:ReadonlyMap<string,ImportEdges>){
  const queue=new Set([entry])
  for(const path of queue){
    for(const child of imports.get(path)?.eager??[])queue.add(child)
  }
  return queue
}
function eagerDependencies(entry:string,imports:ReadonlyMap<string,ImportEdges>){
  const required=new Set<string>()
  for(const path of eagerModules(entry,imports))
    for(const [name,scope]of imports.get(path)?.external??[])if(scope==='direct')required.add(name)
  return required
}

type StartupGuard=NonNullable<Awaited<ReturnType<typeof environmentGuardEvidence>>>

// Inspect the same frozen eager imports as the dependency scan. A second
// guard may never run. Keep it separate from the observed error and grants.
async function relatedGuards(project:PythonProject,sources:Record<string,string>,observed:StartupGuard) {
  const related:StartupGuard[]=[]
  const files=project.files.filter(f=>f.path.endsWith('.py'))
  if(typeof project.root!=='string'||files.length>importBatchSize||project.missing.length||project.startupGroups?.length||
      project.importSelection||project.functionPrefix||project.supportRoots?.length||project.srcRoot)return related
  const inputs:Record<string,string>=Object.create(null)
  const prefix=project.root?project.root+'/':''
  let bytes=0
  for(const {path,sha256} of files){
    const source=sources[path]
    if(!path.startsWith(prefix)||!safeRepoPath(path)||Object.hasOwn(inputs,path)||!Object.hasOwn(sources,path)||
        typeof source!=='string')return related
    const length=Buffer.byteLength(source)
    bytes+=length
    if(length>maxPythonBytes||bytes>2*1024*1024||intakeHash(source)!==sha256)return related
    inputs[path]=source
  }
  const paths=new Set(Object.keys(inputs))
  if(!paths.has(project.entry))return related
  const imports=new Map<string,ImportEdges>()
  for(const [path,scan] of await importRefs(inputs)){
    if(!scan||scan.roots.length||scan.repositoryFirst||scan.parentSearch)return related
    imports.set(path,resolveImports(path,project.root,scan.refs,paths,[]))
  }
  const modules=eagerModules(project.entry,imports)
  if(!modules.has(observed.location.split('#')[0]!))return related
  const signature=(g:StartupGuard)=>JSON.stringify([g.anyOf,g.bindings.map(b=>b.configRef)])
  const seen=new Set([signature(observed)])
  let inspected=0
  for(const path of modules){
    const source=inputs[path]!
    if(!source.includes('getenv'))continue
    // Text only selects candidate lines. Reuse the AST guard reader for
    // top-level bindings, exact conditions and the reviewed file digest.
    const lines=source.split(/\r\n?|\n/)
    for(const [i,text] of lines.entries()){
      const error=/^[ \t]*raise\s+(ValueError|RuntimeError)\s*\(/.exec(text)?.[1]
      const location=path+'#L'+(i+1)
      if(!error||location===observed.location)continue
      if(++inspected>12)return related
      const guard=await environmentGuardEvidence(project,inputs,location,error)
      if(!guard||seen.has(signature(guard)))continue
      seen.add(signature(guard))
      related.push(guard)
      if(related.length===4)return related
    }
  }
  return related
}

export async function startupGuardContext(project:PythonProject,sources:Record<string,string>,location:string,failure:string)
    :Promise<(StartupGuard&{related?:StartupGuard[]})|undefined>{
  const observed=await environmentGuardEvidence(project,sources,location,failure)
  if(!observed)return
  const related=await relatedGuards(project,sources,observed).catch(()=>[])
  return related.length?{...observed,related}:observed
}

export function relatedGuardGuidance(related:readonly StartupGuard[]|undefined) {
  if(!related?.length)return ''
  return ' 同一入口的顶层导入还发现其他配置检查，尚未证实缺失。请核对 '+
    related.map(g=>g.location+'（'+g.bindings.map(b=>b.configRef).join(g.anyOf?' 或 ':'、')+'）').join('，')+
    '。仅记录名称，未追加授权。'
}

// Compare two already validated projects, using the same named-import
// check as the scanner. A missing module in an old report is not necessarily
// a requirement for the new wheel environment.
export async function addedImportBindings(before:PythonProject,after:PythonProject,
    sources:Record<string,string>,missing:readonly string[]) {
  const bindings:{module:string;provider:string;callers:string[];symbols:string[]}[]=[]
  if(!missing.length || missing.length>32 || before.entry!==after.entry || !after.root ||
      after.missing.length || after.guardedMissing || !after.supportRoots?.length)return bindings
  const prior=new Map(before.files.map(f=>[f.path,f.sha256]))
  const wanted=new Set(missing.filter(name=>/^[a-zA-Z_]\w{0,119}$/.test(name) &&
    before.dependencies?.some(d=>d.module===name && d.scope==='direct' && !d.declaration) &&
    !after.dependencies?.some(d=>d.module===name)))
  if(!wanted.size)return bindings
  const hashes=new Map(after.files.map(f=>[f.path,f.sha256]))
  if([...prior].some(([path,sha])=>hashes.get(path)!==sha))return bindings
  const paths=new Set(hashes.keys())
  const inputs:Record<string,string>=Object.create(null)
  for(const {path,sha256} of after.files) {
    if(!path.endsWith('.py'))continue
    const body=sources[path]
    assert(Object.hasOwn(sources,path)&&typeof body==='string'&&intakeHash(body)===sha256,
      'unverified Python import source')
    assertShareableSource(body)
    inputs[path]=body
  }
  const scans=new Map<string,ImportScan|null>()
  const files=Object.keys(inputs)
  for(let i=0;i<files.length;i+=importBatchSize){
    const batch=files.slice(i,i+importBatchSize)
    const rows=await importRefs(Object.fromEntries(batch.map(p=>[p,inputs[p]!])),true)
    for(const [path,scan] of rows) {
      if(!scan)return bindings
      scans.set(path,scan)
    }
  }
  const declared=new Map((after.dependencies??[]).flatMap(d=>d.declaration?
    [[normalize(d.module),d.declaration] as const]:[]))
  if(!files.some(path=>packageBoundary(path,after.entry,scans,paths,paths,declared)===after.root))return bindings
  for(const module of wanted) {
    const provider=after.root+'/'+module+'.py'
    if(prior.has(provider)||!paths.has(provider)||paths.has(module+'.py')||paths.has(module+'/__init__.py')||
        after.supportRoots.some(dir=>paths.has(dir+'/'+module+'.py')||paths.has(dir+'/'+module+'/__init__.py'))||
        paths.has(after.root+'/'+module+'/__init__.py'))continue
    const candidates=files.filter(path=>scans.get(path)?.refs.some(([level,mod])=>!level&&mod===module))
    if(!candidates.some(path=>prior.has(path)))continue
    const symbols=namedImports(module,candidates,scans,scans.get(provider))
    if(symbols)bindings.push({module,provider,callers:candidates.sort(),symbols})
  }
  return bindings
}

function namedImports(module:string,callers:Iterable<string>,parsed:Map<string,ImportScan|null>,provider?:ImportScan|null) {
  const symbols=new Set<string>()
  for(const caller of callers) {
    const refs=parsed.get(caller)?.refs.filter(([level,name])=>!level&&name===module)
    if(!refs?.length)return
    for(const [,,names,scope] of refs) {
      if(scope!=='direct'||!names.length)return
      for(const name of names) {
        if(!provider?.definitions?.includes(name))return
        symbols.add(name)
      }
    }
  }
  if(symbols.size && symbols.size<=256)return [...symbols].sort()
}

// A regular package may insert the repository before importing another
// top-level package. Keep the normal package boundary as a possible second
// search root. An arbitrary directory name or a parent literal is not proof.
function packageBoundary(path:string,entry:string,parsed:Map<string,ImportScan|null>,paths:Set<string>,
    regular:Set<string>,declarations:Map<string,Declaration>) {
  const scan=parsed.get(path)
  if(!scan?.repositoryFirst || scan.roots.length || scan.parentSearch)return
  const pkg=posix.dirname(path),parent=posix.dirname(pkg)
  if(parent==='.' || !safeRepoPath(parent) || posix.dirname(entry)!==pkg ||
      parent.split('/').some(p=>!/^[a-zA-Z_]\w*$/.test(p)) ||
      paths.has(parent+'/__init__.py') || paths.has(pkg+'.py') ||
      !regular.has(pkg+'/__init__.py') || !regular.has(path) || !regular.has(entry))return
  const stem=posix.basename(pkg)
  if(!/^[a-zA-Z_]\w*$/.test(stem) || paths.has(stem+'.py') || paths.has(stem+'/__init__.py') ||
      declarations.has(normalize(stem)))return
  const exports=parsed.get(pkg+'/__init__.py')?.refs
  if(!exports?.some(([level,name,,scope])=>level===1&&scope==='direct'&&pkg+'/'+name+'.py'===path))return
  let linked=false
  for(const [level,name,,scope] of scan.refs) {
    if(level || scope!=='direct')continue
    const top=name.split('.')[0]!
    if(!/^[a-zA-Z_]\w*$/.test(top)||!regular.has(top+'/__init__.py'))continue
    const base=name.replaceAll('.','/')
    if(!regular.has(base+'.py')&&!regular.has(base+'/__init__.py'))continue
    if(declarations.has(normalize(top)) || paths.has(top+'.py') ||
        paths.has(parent+'/'+top+'.py') || paths.has(parent+'/'+top+'/__init__.py'))return
    linked=true
  }
  return linked?parent:undefined
}

// Only complete a missing named import from the package parent. Check every
// requested symbol against a literal definition in that exact file. The
// file must be a leaf of the local graph; its external dependencies still
// participate in ordinary wheel matching and in the launch check.
async function completePackageImports(parent:string,imports:Map<string,ImportEdges>,files:PythonProject['files'],
    parsed:Map<string,ImportScan|null>,contents:Map<string,string>,paths:Set<string>,regular:Set<string>,
    declarations:Map<string,Declaration>,read:(path:string)=>Promise<string|undefined>,bytes:number) {
  const outside=new Set<string>(),wanted=new Map<string,Set<string>>()
  for(const {path} of files) {
    const scan=parsed.get(path)
    if(!scan||scan.roots.length||scan.parentSearch)return
    if(!path.startsWith(parent+'/')) {
      const top=path.split('/')[0]!
      if(!path.includes('/')||!regular.has(top+'/__init__.py')||outside.size>=32&&!outside.has(top))return
      outside.add(top)
    }
    for(const [level,mod,names,scope] of scan.refs) {
      if(level)continue
      const top=mod.split('.')[0]!,file=parent+'/'+top+'.py'
      if(!paths.has(file)&&!paths.has(parent+'/'+top+'/__init__.py'))continue
      if(scope==='stdlib'||mod!==top||!regular.has(file)||paths.has(parent+'/'+top+'/__init__.py')||
          paths.has(top+'.py')||paths.has(top+'/__init__.py')||declarations.has(normalize(top))||
          !names.length||names.includes('*')||!imports.get(path)?.external.has(top))return
      const callers=wanted.get(top)??new Set<string>()
      callers.add(path)
      wanted.set(top,callers)
    }
  }
  if(!outside.size || !wanted.size || wanted.size>8 || files.length+wanted.size>maxFiles)return
  const additions=new Map<string,{path:string;source:string;scan:ImportScan;edges:ImportEdges}>()
  for(const [name,callers] of wanted) {
    const path=parent+'/'+name+'.py'
    if([...outside].some(dir=>paths.has(dir+'/'+name+'.py')||paths.has(dir+'/'+name+'/__init__.py')) ||
        files.some(f=>f.path.toLowerCase()===path.toLowerCase()))return
    const source=contents.get(path)??await read(path)
    if(source===undefined||source.includes('\0')||(bytes+=Buffer.byteLength(source))>maxBytes)return
    assertShareableSource(source)
    const scan=(await importRefs({[path]:source},true)).get(path)
    if(!scan||scan.roots.length||scan.repositoryFirst||scan.parentSearch||scan.scripts.length||
        scan.refs.some(([level,module])=>level || wanted.has(module.split('.')[0]!)))return
    const edges=resolveImports(path,parent,scan.refs,paths,[],regular)
    if(edges.files.size||edges.missing.size||edges.guarded.size||
        [...edges.external.keys()].some(n=>paths.has(n+'.py')||paths.has(n+'/__init__.py')))return
    if(!namedImports(name,callers,parsed,scan))return
    additions.set(name,{path,source,scan,edges})
  }
  // Mutate the per-entry graph only after every provider has been verified.
  for(const [name,{path,source,scan,edges}] of additions) {
    for(const caller of wanted.get(name)!) {
      const link=imports.get(caller)!
      link.external.delete(name)
      link.eager.add(path)
    }
    imports.set(path,edges)
    contents.set(path,source)
    parsed.set(path,scan)
  }
  return {outside,additions,bytes}
}

export async function freezePythonProjects(tree:unknown,prefix:string,entries:PythonEntry[],samples:Record<string,string>,
  read:(path:string)=>Promise<string|undefined>,declarationFiles:Record<string,string>={}):Promise<PythonProjects|undefined> {
  const paths=new Set<string>(), links=new Set<string>(), caches=new Map<string,string>()
  const markers=new Set<string>()
  const cythonSources=cythonSourceIndex(tree)
  const dataPaths=new Set<string>()
  const fullTree=!!tree && object(tree).truncated===false
  if (tree) {
    const rows=object(tree).tree
    assert(Array.isArray(rows) && rows.length<=100000,'invalid repository tree')
    for (const row of rows) {
      if (row?.type!=='blob') continue
      if (fullTree && typeof row.path==='string' && safeRepoPath(row.path) && ['100644','100755'].includes(row.mode) &&
          ['pyproject.toml','setup.cfg','setup.py'].includes(posix.basename(row.path))) markers.add(row.path.slice(0,row.path.lastIndexOf('/')+1)+'src')
      if (typeof row.path==='string' && row.path.endsWith('.pyc') && safeRepoPath(row.path) && ['100644','100755'].includes(row.mode)) {
        // A compiled cache can explain a missing local module. Never fetch
        // it, execute it or treat it as an approved dependency.
        const name=sourceForBytecode(row.path)
        if (name && (!caches.has(name) || row.path<caches.get(name)!)) caches.set(name,row.path)
      }
      const maxData=pythonMetadataLimit(row.path)
      if (fullTree && maxData && row.mode==='100644' &&
          // A Git tree can omit byte counts. Its exact blob ID is still
          // required and the reader enforces the limit on the pinned bytes.
          (row.size===undefined ? typeof row.sha==='string' && /^[0-9a-f]{40}$/.test(row.sha)
            : Number.isSafeInteger(row.size) && row.size>0 && row.size<=maxData)) {
        assert(!dataPaths.has(row.path),'duplicate Python metadata path')
        dataPaths.add(row.path)
      }
      if (!sourcePath(row.path)) continue
      assert(!paths.has(row.path),'duplicate Python path')
      paths.add(row.path)
      if (!['100644','100755'].includes(row.mode)) links.add(row.path)
    }
  }
  const regular=fullTree ? new Set([...paths].filter(path=>!links.has(path))) : undefined
  const states=[...new Set(entries.map(e=>e.path))].sort().map(path=>{
    const entry=prefix+path
    assert(sourcePath(entry) && !links.has(entry) && (!tree || paths.has(entry)),'unsafe or unlisted Python entry path')
    const needed=new Set([entry])
    const init=posix.dirname(entry)+'/__init__.py'
    if (fullTree && paths.has(init)) needed.add(init)
    return {path,entry,root:'',packageParent:undefined as string|undefined,srcRoot:undefined as string|undefined,roots:new Set<string>(),needed,seen:new Set<string>(),bytes:0,missing:new Set<string>(),guarded:new Set<string>(),imports:new Map<string,ImportEdges>()}
  })
  // Limits are per entry. Share downloads and AST results, never a shrinking
  // quota that lets one project silently starve unrelated entry points.
  assert(states.length<=maxProjects,'too many Python projects')
  const contents=new Map(states.map(s=>[s.entry,samples[s.path]!]))
  const parsed=new Map<string,ImportScan|null>()
  for (let round=0;round<16;round++) {
    // Snapshot one level of imports per entry. A cached module still has
    // to be visited for this entry, and must not advance it an extra level.
    const level=states.map(state=>({state,files:new Set([...state.needed].filter(
      p=>!state.seen.has(p) && !state.missing.has(p)))}))
    const requested=[...new Set(level.flatMap(item=>[...item.files]))].sort()
    if (!requested.length) break
    const pending:string[]=[]
    for(let i=0;i<requested.length;i+=4) {
      const batch=requested.slice(i,i+4)
      const got=await Promise.all(batch.map(p=>contents.get(p) ?? (links.has(p)?undefined:read(p))))
      for(const [index,path] of batch.entries()) {
        const src=got[index]
        const size=src===undefined || src.includes('\0') ? Infinity : Buffer.byteLength(src)
        // Charge bytes before storing the batch. A wide import list must
        // not retain hundreds of oversized files until the AST pass.
        for (const {state,files} of level) {
          if (!files.has(path)) continue
          if (src===undefined || size>maxPythonBytes || state.bytes+size>maxBytes) {
            state.missing.add(path)
            continue
          }
          state.bytes+=size
          state.seen.add(path)
          contents.set(path,src)
        }
        if (contents.has(path) && !parsed.has(path)) pending.push(path)
      }
    }
    for (let i=0;i<pending.length;i+=importBatchSize) {
      const subset=pending.slice(i,i+importBatchSize)
      const refs=await importRefs(Object.fromEntries(subset.map(p=>[p,contents.get(p)!])))
      for(const path of subset) parsed.set(path,refs.get(path) ?? null)
    }
    for (const {state,files} of level) {
      for (const path of files) {
        if (!state.seen.has(path)) continue
        const scan=parsed.get(path)
        if (!scan) {state.missing.add(path);continue}
        const {refs,roots,scripts}=scan
        if (!tree && refs.length) state.missing.add(path+' (repository tree unavailable)')
        if (path===state.entry) {
          state.root=moduleRoot(path,paths,refs)
          const dir=posix.dirname(path)
          if (fullTree && contents.get(dir+'/__init__.py')==='' && !roots.length &&
              usesScriptDirectory(path,state.root,refs,paths,await dependencyDeclarations(declarationFiles,path))) state.root=dir
          if (!state.root) {
            state.srcRoot=sourceLayout(path,refs,paths,markers)
            if (state.srcRoot) state.roots.add(state.srcRoot)
          }
        }
        if(regular && !state.root && !state.srcRoot && !state.roots.size && !state.packageParent &&
           !scan.repositoryFirst && !scan.parentSearch && !roots.length && refs.some(([level,name,,scope])=>
             !level&&scope==='direct'&&name.includes('.')&&regular.has(posix.dirname(path)+'/'+name.replaceAll('.','/')+'.py'))) {
          state.srcRoot=packageSourceLayout(state.entry,path,refs,paths,regular,
            await dependencyDeclarations(declarationFiles,state.entry))
          if(state.srcRoot)state.roots.add(state.srcRoot)
        }
        if (scan.repositoryFirst && regular && !prefix && !state.srcRoot && !state.roots.size && !state.packageParent) {
          const parent=packageBoundary(path,state.entry,parsed,paths,regular,
            await dependencyDeclarations(declarationFiles,state.entry))
          if(parent && (!state.root||state.root===parent)) {
            state.packageParent=parent
            state.root=''
          }
        }
        if (scan.parentSearch && fullTree && !state.srcRoot && !state.roots.size) {
          state.root=scriptParent(state.root,prefix,state.entry,path,refs,paths,links,parsed,state.seen) ?? state.root
        }
        for (const dir of roots) if (state.roots.size<32 && dir!==state.root) state.roots.add(dir)
        const base=state.srcRoot && !paths.has(state.srcRoot+'/__init__.py') && path.startsWith(state.srcRoot+'/') ? state.srcRoot
          : state.root && !path.startsWith(state.root+'/')
          ? [...state.roots].find(dir=>path.startsWith(dir+'/')) : state.root
        assert(base!==undefined,'unlisted Python import root')
        const search=[...state.roots].filter(dir=>dir!==base)
        if (base!==state.root && state.root) search.push(state.root)
        const resolved=resolveImports(path,base,refs,paths,search,regular)
        state.imports.set(path,resolved)
        for(const gap of resolved.missing) state.missing.add(gap)
        for(const gap of resolved.guarded) {
          if (fullTree && sourcePath(gap) && !paths.has(gap)) state.guarded.add(gap)
          else state.missing.add(gap)
        }
        for(const script of scripts) {
          if (paths.has(script) && (!state.root || script.startsWith(state.root+'/') ||
              [...state.roots].some(root=>script.startsWith(root+'/')))) {
            resolved.files.add(script)
            resolved.eager.add(script)
          }
          else state.missing.add(script)
        }
        for(const file of resolved.files) {
          if (state.needed.has(file)) continue
          if (state.needed.size<maxFiles) state.needed.add(file)
          else state.missing.add(file)
        }
      }
    }
  }
  const projects:Record<string,PythonProject>={}, sources:Record<string,string>={}
  const dataFiles=new Map<string,string|undefined>()
  for (const s of states) {
    const files:PythonProject['files']=[]
    for(const path of [...s.needed].sort()) {
      const content=contents.get(path)
      if (!s.seen.has(path) || content===undefined) {s.missing.add(path);continue}
      files.push({path,sha256:intakeHash(content)})
      if (path!==s.entry) sources[path]=content
    }
    const declarations=await dependencyDeclarations(declarationFiles,s.entry)
    if(s.packageParent && regular && !s.root && !s.roots.size && !s.missing.size && !s.guarded.size) {
      const linked=await completePackageImports(s.packageParent,s.imports,files,parsed,contents,
        paths,regular,declarations,read,s.bytes)
      if(linked) {
        s.root=s.packageParent
        s.bytes=linked.bytes
        for(const dir of linked.outside)s.roots.add(dir)
        for(const {path,source} of linked.additions.values()) {
          files.push({path,sha256:intakeHash(source)})
          sources[path]=source
        }
        files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
      }
    }
    // A loose, self-contained file is imported from its own directory. A
    // dotted path via a namespace-only ancestor can resolve into a regular
    // package from the wheel environment instead. Decide while freezing,
    // never change how an already reviewed project is launched.
    const parent=posix.dirname(s.entry)
    if (!s.root && !s.srcRoot && parent!=='.' && files.length===1 && !s.missing.size &&
        !s.guarded.size && !paths.has(parent+'/__init__.py') &&
        parsed.get(s.entry)?.refs.every(([level])=>level===0)) s.root=parent
    const supportRoots=s.root ? [...s.roots].filter(dir=>!dir.startsWith(s.root+'/') &&
      files.some(f=>!f.path.startsWith(s.root+'/') && f.path.startsWith(dir+'/'))).sort() : []
    // An unavailable leaf stays in missing. Do not publish a search root
    // supported only by paths in the remote listing, without their bytes.
    const layout=s.srcRoot && validSourceLayout({entry:s.entry,root:s.root,srcRoot:s.srcRoot,files})
      ? {srcRoot:s.srcRoot} : {}
    const projectLayout={root:s.root,supportRoots,entry:s.entry,files,...layout}
    const search=importRoots(projectLayout)
    const direct=eagerDependencies(s.entry,s.imports)
    const external=new Set<string>()
    for(const {external:modules}of s.imports.values())for(const module of modules.keys())external.add(module)
    const dependencies=[...external].sort().map(module=>{
      const declaration=declarations.get(normalize(module))
      const bytecodePath=fullTree && !declaration && search.map(base=>(base?base+'/':'')+module+'.py')
        .filter(file=>!paths.has(file)).map(file=>caches.get(file)).find(Boolean)
      const scope:PythonDependency['scope']=direct.has(module)?'direct':'conditional'
      const dependency={module,scope,...(declaration?{declaration}:{}),...(bytecodePath?{bytecodePath}:{})}
      const cythonSourcePath=cythonSourceFor(projectLayout,dependency,cythonSources)
      return cythonSourcePath ? {...dependency,cythonSourcePath} : dependency
    })
    const guardedMissing=[...s.guarded].filter(path=>!s.missing.has(path)).sort()
    // Use only literal references from the selected code closure and the
    // complete Git tree. A failed read still leaves the original Python
    // entry available for an ordinary (possibly unsuccessful) startup test.
    const requests=[...new Set(files.flatMap(f=>parsed.get(f.path)?.tables ?? []))].sort()
    const versions=[...new Set(files.flatMap(f=>parsed.get(f.path)?.versions ?? []))].sort()
    if(requests.length+versions.length<=8)requests.push(...versions)
    if (requests.length<=8) for (const path of requests) {
      if (files.length>=maxFiles || !dataPaths.has(path) ||
          s.root && ![s.root,...supportRoots].some(root=>path.startsWith(root+'/'))) continue
      if (!dataFiles.has(path)) {
        const raw=await read(path)
        const valid=versionFilePath(path)?versionText:labelDictionary
        dataFiles.set(path,raw!==undefined && valid(raw)?raw:undefined)
      }
      const data=dataFiles.get(path)
      if (!data || s.bytes+Buffer.byteLength(data)>maxBytes) continue
      s.bytes+=Buffer.byteLength(data)
      sources[path]=data
      files.push({path,sha256:intakeHash(data)})
    }
    const directories=[...new Set(files.flatMap(f=>parsed.get(f.path)?.directories ?? []))].sort()
    const empty=directories.filter(dir=>!files.some(f=>f.path.toLowerCase().startsWith(dir.toLowerCase()+'/')))
    const logs=[...new Set(files.flatMap(f=>parsed.get(f.path)?.logs ?? []))].sort()
    let startupLogDirectories=validStartupLogs(files,logs,empty) ? logs : undefined
    const named=entries.some(e=>e.path===s.path && e.name!==null)
    const importArgumentReaders=files.filter(f=>(f.path!==s.entry || named) && parsed.get(f.path)?.readsArguments).map(f=>f.path).sort()
    const outputs=[...new Set(parsed.get(s.entry)?.outputLines?.map(([,dir])=>dir))].sort()
    const importOutputDirectories=named && validImportOutputs(outputs) ? outputs : undefined
    const leaves=files.flatMap(f=>parsed.get(f.path)?.emptyLeaves??[])
    const combined=[...new Set([...empty,...leaves])].sort()
    let startupDirectories=validStartupDirectories(files,combined,startupLogDirectories)?combined:empty
    const groups=await startupGroups(Object.fromEntries(files.filter(f=>f.path.endsWith('.py')).map(f=>[f.path,contents.get(f.path)!])),s.entry,parsed)
    let declared:StartupGroup[]|undefined
    if (groups.length) {
      const sinks=[...new Set([...logs,...groups.flatMap(g=>g.logs)])].sort()
      const dirs=[...new Set([...startupDirectories,...groups.flatMap(g=>g.paths).filter(p=>!sinks.includes(p))])].sort()
      // Only add complete, mutually disjoint sets. A failed match cannot
      // remove any declaration discovered by the single-call scanner.
      if ((!sinks.length || validStartupLogs(files,sinks,dirs)) && (!dirs.length || validStartupDirectories(files,dirs,sinks,groups))) {
        declared=groups
        if (sinks.length) startupLogDirectories=sinks
        startupDirectories=dirs
      }
    }
    if (files.length>1 || s.missing.size || dependencies.length || guardedMissing.length || startupDirectories.length || startupLogDirectories || importArgumentReaders.length || importOutputDirectories)
      projects[s.path]={entry:s.entry,root:s.root,files,...layout,
      ...(validStartupDirectories(files,startupDirectories,startupLogDirectories,declared)?{startupDirectories}:{}),
      ...(declared?{startupGroups:declared}:{}),
      ...(startupLogDirectories?{startupLogDirectories}:{}),
      ...(importArgumentReaders.length?{importArgumentReaders}:{}),
      ...(importOutputDirectories?{importOutputDirectories}:{}),
      ...(guardedMissing.length?{guardedMissing}:{}),
      ...(supportRoots.length?{supportRoots}:{}),
      missing:[...s.missing].sort(),...(dependencies.length?{dependencies}:{})}
  }
  return Object.keys(projects).length ? {projects,sources} : undefined
}

/**
 * Freeze candidate projects in independent file batches. Shared source
 * bytes must agree and each accepted path consumes only its incremental
 * snapshot size. A large or invalid sibling cannot discard smaller ones.
 */
export async function freezePythonCandidateBatches(tree:unknown,prefix:string,entries:PythonEntry[],samples:Record<string,string>,
  read:(path:string)=>Promise<string|undefined>,declarationFiles:Record<string,string>,budget:number) {
  assert(Number.isSafeInteger(budget)&&budget>=0,'invalid Python project snapshot budget')
  const paths=[...new Set(entries.map(entry=>entry.path))]
  const accepted=new Set<string>()
  const deferred=new Map<string,'project-budget'|'project-unavailable'>()
  const frozen:PythonProjects={projects:{},sources:{}}
  const selectedSamples:Record<string,string>={}
  let bytes=0
  async function freeze(batch:string[]):Promise<void> {
    const scope=new Set(batch)
    const candidates=entries.filter(entry=>scope.has(entry.path))
    let result:PythonProjects|undefined
    try{
      result=await freezePythonProjects(tree,prefix,candidates,samples,read,declarationFiles)
    }catch{
      if(batch.length===1){deferred.set(batch[0]!,'project-unavailable');return}
      const middle=Math.floor(batch.length/2)
      await freeze(batch.slice(0,middle))
      await freeze(batch.slice(middle))
      return
    }
    for(const path of batch){
      const project=result?.projects[path]
      const additions:Record<string,string>={}
      for(const file of project?.files??[]){
        if(file.path===project?.entry)continue
        const source=result!.sources[file.path]
        assert(typeof source==='string','missing frozen Python support source')
        if(Object.hasOwn(frozen.sources,file.path))
          assert(frozen.sources[file.path]===source,'conflicting frozen Python support source')
        else additions[file.path]=source
      }
      const content=samples[path]!
      const cost=Buffer.byteLength(JSON.stringify({path,content,project,additions,entries:candidates.filter(entry=>entry.path===path)}))
      if(bytes+cost>budget){deferred.set(path,'project-budget');continue}
      bytes+=cost
      accepted.add(path)
      selectedSamples[path]=content
      if(project)frozen.projects[path]=project
      Object.assign(frozen.sources,additions)
    }
  }
  for(let start=0;start<paths.length;start+=maxProjects)await freeze(paths.slice(start,start+maxProjects))
  return {entries:entries.filter(entry=>accepted.has(entry.path)),samples:selectedSamples,deferred,
    projects:Object.keys(frozen.projects).length?frozen:undefined}
}

export function validImportOutputs(dirs:readonly string[]) {
  return Array.isArray(dirs) && dirs.length>0 && dirs.length<=8 &&
    dirs.every((dir,i)=>typeof dir==='string' && safeRepoPath(dir) && (!i || dirs[i-1]!<dir) &&
      dir.split('/').length<=4 && dir.split('/').every(part=>/^(?!__)[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(part))) &&
    new Set(dirs.map(dir=>dir.toLowerCase())).size===dirs.length
}

// Permit a new empty subtree below a source directory. No source file
// may be beneath its first new segment or share a module name with it.
function validEmptySubtree(files:{path:string}[],dir:string,dirs:readonly string[]) {
  const parts=dir.split('/')
  if (!files.length || !parts.every((part,i)=>startupPathPart(part,i>0 && i===parts.length-1))) return false
  const leaf=dir.toLowerCase()
  if (dirs.some(other=>typeof other!=='string' || other.toLowerCase().startsWith(leaf+'/'))) return false
  for (let i=0;i<parts.length;i++) {
    const prefix=parts.slice(0,i+1).join('/')
    const lower=prefix.toLowerCase()
    if (files.some(f=>[lower,lower+'.py'].includes(f.path.toLowerCase()))) return false
    if (!files.some(f=>f.path.toLowerCase().startsWith(lower+'/'))) {
      return parts.length-i<=4 && (!parts.at(-1)!.startsWith('.') || parts.length-i>=2)
    }
    if (!files.some(f=>f.path.startsWith(prefix+'/'))) return false
  }
  return false
}

export function validStartupDirectories(files:{path:string}[],dirs:readonly string[],logs?:readonly string[],groups?:StartupGroup[]) {
  return Array.isArray(dirs) && dirs.length>0 && dirs.length<=maxStartupDirectories &&
    dirs.every(dir=>{
      if (typeof dir!=='string' || !safeRepoPath(dir)) return false
      if (groups?.some(g=>g.paths.includes(dir))) return validEmptySubtree(files,dir,dirs)
      if (!/^(?!__)[A-Za-z_]\w{0,63}$/.test(posix.basename(dir))) return false
      const parent=posix.dirname(dir),base=posix.dirname(parent)
      const prefix=base==='.'?'':base+'/'
      const sibling=files.some(f=>posix.dirname(f.path)===parent)
      // An idempotent mkdir can also share an already verified runtime
      // tree with diagnostic output. Keep the whole container disjoint
      // from Python sources and all writable leaves, including aliases.
      if (!sibling && logs?.length && validStartupLogs(files,logs,dirs) && dir.length<=240 &&
          dir.split('/').every(part=>/^(?!__)[A-Za-z_]\w{0,63}$/.test(part)) &&
          logs.some(path=>{
            const top=posix.dirname(path)
            if (top==='.' || !dir.startsWith(top+'/') || dir.slice(top.length+1).split('/').length>3) return false
            const base=top.toLowerCase()
            return !files.some(f=>f.path.toLowerCase().startsWith(base+'/') || f.path.toLowerCase()===base+'.py')
          })) return !dirs.some(other=>typeof other!=='string' || other.toLowerCase().startsWith(dir.toLowerCase()+'/'))
      if (!sibling && (posix.basename(parent)!=='cache' || !files.some(f=>f.path.startsWith(prefix)))) return false
      const leaf=dir.toLowerCase(),container=parent.toLowerCase()
      return !files.some(({path})=>{
        const f=path.toLowerCase()
        return f.startsWith(leaf+'/') || f===leaf+'.py' || !sibling && (f.startsWith(container+'/') || f===container+'.py')
      }) && !dirs.some(other=>other.toLowerCase().startsWith(leaf+'/'))
    }) &&
    new Set(dirs.map(dir=>dir.toLowerCase())).size===dirs.length
}

// Only an empty, distinct leaf can receive short-lived diagnostic logs.
// Neither Python module names nor any existing source or cache is writable.
export function validStartupLogs(files:{path:string}[],logs:readonly string[],empty:readonly string[]=[]) {
  if (!Array.isArray(logs) || !logs.length || logs.length>8 ||
      !logs.every(p=>typeof p==='string' && p.length<=240 && safeRepoPath(p) &&
        p.split('/').every(part=>/^(?!__)[A-Za-z_]\w{0,63}$/.test(part)))) return false
  const dirs=[...logs,...empty].map(d=>d.toLowerCase())
  if (new Set(dirs).size!==dirs.length) return false
  return logs.every(path=>{
    const leaf=path.toLowerCase()
    if (dirs.some(d=>d.startsWith(leaf+'/') || leaf.startsWith(d+'/'))) return false
    const parent=posix.dirname(leaf)
    const base=posix.dirname(parent)
    return files.some(f=>base==='.' || f.path.toLowerCase().startsWith(base+'/')) &&
      files.every(f=>{
        const name=f.path.toLowerCase()
        return !name.startsWith(leaf+'/') && name!==leaf+'.py' && name!==parent+'.py'
      })
  })
}

export function checkPythonProject(project:PythonProject,entry:string,source:string,modules:Record<string,string>) {
  object(project,['root','entry','files','missing','guardedMissing','startupDirectories','startupGroups','startupLogDirectories','importArgumentReaders','importOutputDirectories','dependencies','supportRoots','srcRoot','functionPrefix','importSelection'])
  if(project.functionPrefix!==undefined){
    readFunctionPrefix(project.functionPrefix,source)
    assert(project.files?.length===1&&!project.missing?.length&&!project.startupDirectories&&!project.startupLogDirectories&&
      !project.importOutputDirectories&&!project.importArgumentReaders&&!project.guardedMissing,
      'Python function isolation requires a complete standalone module')
  }
  if (project.dependencies!==undefined) {
    assert(Array.isArray(project.dependencies) && project.dependencies.length<=8192,'invalid Python dependencies')
    const names=new Set<string>()
    for (const dep of project.dependencies) {
      object(dep,['module','scope','declaration','bytecodePath','cythonSourcePath'])
      assert(typeof dep.module==='string' && /^[a-zA-Z]\w{0,119}$/.test(dep.module) && !names.has(dep.module) &&
        ['direct','conditional'].includes(dep.scope),'invalid Python dependency')
      names.add(dep.module)
      if (dep.cythonSourcePath!==undefined) {
        assert(typeof dep.cythonSourcePath==='string' && safeRepoPath(dep.cythonSourcePath) &&
          !dep.declaration && !dep.bytecodePath && posix.basename(dep.cythonSourcePath)===dep.module+'.pyx',
          'invalid Python Cython source hint')
      }
      if (dep.bytecodePath!==undefined) {
        const src=typeof dep.bytecodePath==='string' && safeRepoPath(dep.bytecodePath) && sourceForBytecode(dep.bytecodePath)
        assert(!dep.declaration && src && posix.basename(src)===dep.module+'.py','invalid Python bytecode hint')
      }
      if (dep.declaration!==undefined) {
        const d=dep.declaration
        object(d,['file','sha256','requirement'])
        assert(typeof d.file==='string' && safeRepoPath(d.file) && ['pyproject.toml','requirements.txt','setup.cfg'].includes(posix.basename(d.file)) &&
          typeof d.sha256==='string' && /^[0-9a-f]{64}$/.test(d.sha256) && typeof d.requirement==='string' && d.requirement.length<=240 &&
          normalize(simpleSpec.exec(d.requirement)?.[1] ?? '')===normalize(dep.module),'invalid Python requirement declaration')
      }
    }
  }
  assert(project && project.entry===entry && sourcePath(entry) && typeof project.root==='string' &&
    (!project.root || safeRepoPath(project.root) && entry.startsWith(project.root+'/')) && Array.isArray(project.files) && project.files.length<=maxFiles &&
    Array.isArray(project.missing) && project.missing.every(p=>typeof p==='string' && p.length>0 && p.length<=300),
    'invalid Python project')
  const guarded=project.guardedMissing
  assert(guarded===undefined || Array.isArray(guarded) && guarded.length>0 && guarded.length<=8192 &&
    guarded.length===new Set(guarded).size && guarded.every(f=>sourcePath(f) && !project.missing.includes(f) &&
      !project.files.some(file=>file?.path===f)), 'invalid guarded Python import')
  const roots=project.supportRoots ?? []
  assert(project.supportRoots===undefined || project.root && Array.isArray(project.supportRoots) && roots.length>0 &&
    roots.length<=32 && roots.length===new Set(roots).size && roots.every(dir=>typeof dir==='string' &&
      safeRepoPath(dir) && !dir.split('/').some(p=>!/^[a-zA-Z0-9_@.-]+$/.test(p)) &&
      project.files.some(f=>typeof f?.path==='string' && !f.path.startsWith(project.root+'/') && f.path.startsWith(dir+'/'))),
    'invalid Python support roots')
  const seen=new Set<string>()
  let bytes=0
  for(const file of project.files) {
    object(file,['path','sha256'])
    assert(file && (sourcePath(file.path) || pythonMetadataLimit(file.path)) && (!project.root || file.path.startsWith(project.root+'/') || roots.some(r=>file.path.startsWith(r+'/'))) &&
      !seen.has(file.path.toLowerCase()),'unsafe or duplicate Python module')
    seen.add(file.path.toLowerCase())
    const value=file.path===entry ? source : modules[file.path]
    assert(typeof value==='string' && !value.includes('\0') && Buffer.byteLength(value)<=maxPythonBytes &&
      intakeHash(value)===file.sha256,'Python module digest mismatch')
    assertPublicSource(value)
    if (file.path.endsWith('.json')) assert(labelDictionary(value),'invalid Python label dictionary')
    if (versionFilePath(file.path)) assert(versionText(value),'invalid Python package version text')
    bytes+=Buffer.byteLength(value)
  }
  assert(project.files.filter(f=>!f.path.endsWith('.py')).length<=8 && project.files.some(f=>f.path===entry) && bytes<=maxBytes,'incomplete Python project')
  if(project.importSelection!==undefined)readImportSelection(project.importSelection,project,{...modules,[entry]:source})
  const readers=project.importArgumentReaders
  if (readers!==undefined) {
    assert(Array.isArray(readers) && readers.length && readers.length<=project.files.length &&
      readers.every((file,i)=>typeof file==='string' && file.endsWith('.py') &&
        (!i || readers[i-1]!<file) && project.files.some(f=>f.path===file) &&
        (file===entry || Object.hasOwn(modules,file)) && /\bparse_(?:known_)?args\b/.test(file===entry?source:modules[file]!)),
      'invalid Python argument readers')
  }
  assert(project.importOutputDirectories===undefined || validImportOutputs(project.importOutputDirectories),
    'invalid Python import output directories')
  checkStartupGroups(project)
  assert(project.startupDirectories===undefined || validStartupDirectories(project.files,project.startupDirectories,project.startupLogDirectories,project.startupGroups),
    'invalid Python startup directories')
  assert(project.startupLogDirectories===undefined || validStartupLogs(project.files,project.startupLogDirectories,project.startupDirectories),
    'invalid Python logging directories')
  assert(validSourceLayout(project),'invalid Python src import root')
  const search=importRoots(project)
  for (const dep of project.dependencies ?? []) {
    if (dep.cythonSourcePath) assert(cythonSourceFor(project,dep,new Set([dep.cythonSourcePath]))===dep.cythonSourcePath,
      'invalid Python Cython source location')
    if (!dep.bytecodePath) continue
    const source=sourceForBytecode(dep.bytecodePath)!
    assert(!seen.has(source.toLowerCase()) && search.some(base=>(base?base+'/':'')+dep.module+'.py'===source),
      'invalid Python bytecode location')
  }
}

export function validatePythonProjects(probe:GitHubRepoProbe,frozen:PythonProjects) {
  object(frozen,['projects','sources'])
  const {projects,sources}=frozen
  object(projects)
  object(sources)
  assert(Object.keys(sources).length<=maxFiles*Object.keys(projects).length,'too many Python sources')
  const used=new Set<string>()
  for (const [path,project] of Object.entries(projects)) {
    assert(probe.pythonEntries?.some(e=>e.path===path),'unknown Python project entry')
    if(project.functionPrefix!==undefined)assert(probe.pythonEntries?.some(e=>e.path===path&&
      !e.method&&e.name===project.functionPrefix?.name),'unknown isolated Python function')
    checkPythonProject(project,(probe.subdirectory ? probe.subdirectory+'/' : '')+path,probe.samples[path]!,sources)
    if(project.importArgumentReaders?.includes(project.entry))
      assert(probe.pythonEntries?.some(e=>e.path===path && e.name!==null),'argument isolation requires a named entry')
    for (const file of project.files) if (file.path!==project.entry) used.add(file.path)
  }
  assert(Object.keys(sources).length===used.size && Object.keys(sources).every(path=>used.has(path)),
    'unexpected Python support files')
}

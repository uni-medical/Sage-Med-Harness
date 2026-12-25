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
import {groupScanner,parseStartupGroups} from './python-startup-groups.js'
import {startupScanner,importScanner,importSiteScanner,environmentScanner,serviceCallScanner,standaloneModuleScan} from './python-startup-source.js'
import {configReadScanner} from './python-config-read.js'
import {functionPrefixScan,readFunctionPrefix} from './python-function-prefix.js'
import {resultModelScanner,validateResultModel,type PythonResultModel} from './python-result-model.js'
import {jsonTypeScanner,validateTypeImports,type TypeImport,type PythonJsonType} from './python-json-types.js'
import {datasetArgumentScan,readInputDataset,type InputDataset} from './python-input-data.js'
import type {RequiredResource} from '../../../core/catalog/required-resources.js'
import {importSelectionScan,readImportSelection} from './python-import-selection.js'
import type {GitHubRepoProbe} from './literature.js'
import type {ProposalItem} from './routing.js'
import {startupServiceRef} from '../python-startup.js'

export interface PythonParameter {name:string; annotation:string; required:boolean}
// A source observation for selection and review, separate from the
// executable signature. A plain property read never implies a method call.
export type PythonInputCall = {path:string; line:number; nested:boolean} &
  ({method?:string; attribute?:never} | {attribute:string; method?:never})

export function pythonInputUse(use:PythonInputCall) {
  return use.path+(use.attribute?'.'+use.attribute:(use.method?'.'+use.method:'')+'()')
}
// Several providers may implement different operations for the same need.
// Carry only the selected component's public ports, never quoted source,
// draft justifications, or the other implementations, into independent QA.
export function pythonComponentScope(item:ProposalItem,items:readonly ProposalItem[]) {
  assert(item.type==='cli'&&item.decision==='generate','expected a generated Python CLI')
  const ids=new Set(item.functionIds)
  return {target:item.id,functionIds:item.functionIds,
    capabilities:item.capabilities.map(({task,inputs,outputs})=>({task,inputs,outputs})),
    dependencies:item.relations.map(({type,targetRef})=>({type,targetRef})),
    callers:items.filter(other=>other.id!==item.id&&other.decision!=='skip'&&
      other.relations.some(edge=>edge.targetRef==='item:'+item.id)).map(other=>other.id),
    sharedRequirements:items.some(other=>other.id!==item.id&&other.decision!=='skip'&&
      other.functionIds.some(id=>ids.has(id)))}
}
export interface PythonEntry {
  method?: {kind:'instance'|'static'|'class'; constructorParameters:PythonParameter[]; constructorSignature:string}
  path: string; sha256: string; name: string | null; signature: string; description: string
  parameters: PythonParameter[]
  returns: string
  resultModel?: PythonResultModel
  typeImports?: TypeImport[]
}

// A source may use the complete per-project budget. Independent discovery
// files share that budget per AST subprocess, never per row in a batch.
export const maxPythonBytes=2*1024*1024
export const pythonExecutable = () => process.platform === 'win32' ? 'python' : 'python3'

// Parse only. No imports from the checkout, evaluation of defaults or build backend.
const argumentScan=String.raw`
def guarded(n):
    return isinstance(n,ast.If) and isinstance(n.test,ast.Compare) and isinstance(n.test.left,ast.Name) and n.test.left.id=="__name__" and len(n.test.ops)==1 and isinstance(n.test.ops[0],ast.Eq) and isinstance(n.test.comparators[0],ast.Constant) and n.test.comparators[0].value=="__main__"
# Only recognize parser factories on direct argparse imports.
def argv_parser(body,imports=None,owner=None):
    modules,constructors=(set(),set()) if imports is None else (set(imports[0]),set(imports[1]))
    parsers,local={},{}
    for n in body:
        if imports is None and isinstance(n,(ast.FunctionDef,ast.ClassDef)) and not n.decorator_list:
            local[n.name]=n
        if isinstance(n,ast.Import):
            modules.update(a.asname or a.name for a in n.names if a.name=="argparse")
        if isinstance(n,ast.ImportFrom) and not n.level and n.module=="argparse":
            constructors.update(a.asname or a.name for a in n.names if a.name=="ArgumentParser")
        if isinstance(n,(ast.Import,ast.ImportFrom)):
            for a in n.names: local.pop(a.asname or a.name.split(".")[0],None)
        if not isinstance(n,(ast.Assign,ast.AnnAssign,ast.Expr,ast.Return)): continue
        call=n.value
        if isinstance(call,ast.Call) and isinstance(call.func,ast.Name) and call.func.id=="vars" and len(call.args)==1 and not call.keywords:
            call=call.args[0]
        fn=call.func if isinstance(call,ast.Call) else None
        if isinstance(fn,ast.Attribute) and isinstance(fn.value,ast.Name) and fn.value.id in parsers and fn.attr in ("parse_args","parse_known_args") and not call.args and not call.keywords:
            # Track the parsing statement and its module-level caller. Log
            # inference must not borrow defaults from some unrelated parser.
            return fn.attr,parsers[fn.value.id],(body,fn.value.id,n,n)
        # Follow only an unconditional zero-argument call at module scope,
        # then at most one direct self.method() from a plain constructor.
        if fn and not call.args and not call.keywords:
            invoked=cls=None
            if imports is None and isinstance(fn,ast.Name) and fn.id in local and unique(body,fn.id):
                invoked=local[fn.id]
                if isinstance(invoked,ast.ClassDef):
                    cls=invoked
                    custom=any(getattr(s,"name",None) in ("__new__","__getattribute__") for s in cls.body)
                    invoked=plain_method(cls,"__init__") if not (cls.bases or cls.keywords or custom) else None
                elif not no_args(invoked,False): invoked=None
            elif owner and isinstance(fn,ast.Attribute) and isinstance(fn.value,ast.Name) and fn.value.id=="self":
                invoked=plain_method(owner,fn.attr)
            if invoked:
                found=argv_parser(invoked.body,(modules,constructors),cls)
                if found:
                    if imports is None:
                        mode="__main__" if any(guarded(s) for s in body) else found[0]
                        return mode,found[1],(*found[2][:3],n)
                    return found
        if isinstance(n,ast.Return): return
        targets=n.targets if isinstance(n,ast.Assign) else [n.target] if isinstance(n,ast.AnnAssign) else []
        factory=isinstance(fn,ast.Name) and fn.id in constructors or isinstance(fn,ast.Attribute) and isinstance(fn.value,ast.Name) and fn.value.id in modules and fn.attr=="ArgumentParser"
        for target in targets:
            if not isinstance(target,ast.Name): continue
            local.pop(target.id,None)
            modules.discard(target.id)
            constructors.discard(target.id)
            parsers.pop(target.id,None)
            if factory: parsers[target.id]=not any(k.arg in ("add_help",None) and not (isinstance(k.value,ast.Constant) and k.value.value is True) for k in call.keywords)
def unique(body,name):
    return sum(getattr(n,"name",None)==name for n in body)==1
def no_args(fn,method):
    a=fn.args
    if a.posonlyargs or a.kwonlyargs or a.vararg or a.kwarg or a.defaults: return False
    return [p.arg for p in a.args]==(["self"] if method else []) and not any(isinstance(n,(ast.Yield,ast.YieldFrom)) for n in ast.walk(fn))
def plain_method(cls,name):
    if not unique(cls.body,name): return
    for n in cls.body:
        if isinstance(n,ast.FunctionDef) and n.name==name and not n.decorator_list and no_args(n,True):
            return n
`
// The catalog preview participates in pinned identities. A case author can
// read the selected callable's full docstring without changing that preview.
const docPreview=240
const scanner = String.raw`
import ast,json,sys
files=json.load(open(sys.argv[1],encoding="utf-8"))
result=[]
def annotation(n):
    return ast.unparse(n)[:160] if n and hasattr(ast,"unparse") else ""
json_methods=set().union(*(set(dir(t)) for t in (str,dict,list,float,int,bool,type(None))))
def parameter_calls(n,params):
    required={name for name,_,mandatory in params if mandatory and len(name)<=128}
    if not required: return
    seen,reads={},{}
    stack=[(stmt,False) for stmt in n.body]
    while stack:
        node,nested=stack.pop()
        if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):
            required.discard(node.name)
            continue
        if isinstance(node,(ast.Lambda,ast.ListComp,ast.DictComp,ast.SetComp,ast.GeneratorExp)): continue
        if isinstance(node,ast.Name) and isinstance(node.ctx,(ast.Store,ast.Del)): required.discard(node.id)
        if isinstance(node,ast.ExceptHandler): required.discard(node.name)
        if isinstance(node,ast.alias): required.discard(node.asname or node.name.split(".")[0])
        if type(node).__name__ in ("MatchAs","MatchStar"): required.discard(node.name)
        if type(node).__name__=="MatchMapping": required.discard(node.rest)
        if isinstance(node,ast.Call):
            target=node.func
            method=None
            if isinstance(target,ast.Attribute):
                method=target.attr
                target=target.value
            # JSON values already support operations such as dict.get().
            if isinstance(target,ast.Name) and target.id in required and (method is None or (
                method not in json_methods and method.isascii() and len(method)<=128)):
                prev=seen.get(target.id)
                if prev is None or (nested,node.lineno)<(prev[2],prev[0]):
                    seen[target.id]=[node.lineno,method,nested]
        elif (isinstance(node,ast.Attribute) and isinstance(node.ctx,ast.Load)
              and isinstance(node.value,ast.Name) and node.value.id in required and node.attr not in json_methods
              and node.attr.isascii() and len(node.attr)<=128):
            # A JSON object supplies keys, not Python attributes. Keep the
            # established call site if an input has both kinds of use.
            name=node.value.id
            order=(nested,node.lineno,node.col_offset)
            if name not in reads or order<reads[name][0]:
                reads[name]=(order,[node.lineno,None,nested,node.attr])
        nested=nested or isinstance(node,(ast.If,ast.IfExp,ast.BoolOp,ast.While,ast.For,ast.With,ast.Try)) or type(node).__name__ in ("Match","TryStar")
        stack.extend((child,nested) for child in ast.iter_child_nodes(node))
    for param in params:
        use=seen.get(param[0]) or (reads[param[0]][1] if param[0] in reads else None)
        if param[0] in required and use: param.append(use)
${argumentScan}
${resultModelScanner}
${jsonTypeScanner}
def parse(n,receiver=None):
    a=n.args
    if not n.name.isascii() or a.posonlyargs or a.vararg or a.kwarg: return
    if any(isinstance(k,(ast.Yield,ast.YieldFrom)) for k in ast.walk(n)): return
    args=a.args+a.kwonlyargs
    if receiver and (not a.args or a.args[0].arg!=receiver): return
    skip=1 if receiver else 0
    if len(args)-skip>32 or any(not k.arg.isascii() or k.arg in ("self","cls","__proto__","constructor","prototype") for k in args[skip:]): return
    defaults=[None]*(len(a.args)-len(a.defaults))+a.defaults+a.kw_defaults
    params=[[k.arg,annotation(k.annotation),default is None] for k,default in list(zip(args,defaults))[skip:]]
    parameter_calls(n,params)
    end=n.returns or (args[-1] if args else n)
    signature="".join(lines[n.lineno-1:min(end.end_lineno,n.body[0].lineno)]).rstrip()[:1200]
    if signature: return [signature,params]

def methods(body,cls=None):
    for n in body:
        if not isinstance(n,ast.FunctionDef) or n.name.startswith("_") or not unique(body,n.name): continue
        receiver=None
        method=None
        name=n.name
        if cls:
            if not n.decorator_list:
                kind,receiver="instance","self"
            elif len(n.decorator_list)==1 and isinstance(n.decorator_list[0],ast.Name) and n.decorator_list[0].id in ("staticmethod","classmethod"):
                kind="static" if n.decorator_list[0].id=="staticmethod" else "class"
                receiver=None if kind=="static" else "cls"
            else: continue
            ctor=["",[]]
            if kind=="instance":
                if any(getattr(f,"name",None)=="__new__" for f in body): continue
                init=[f for f in body if getattr(f,"name",None)=="__init__"]
                if init:
                    if len(init)!=1 or not isinstance(init[0],ast.FunctionDef) or init[0].decorator_list: continue
                    ctor=parse(init[0],"self")
                    if not ctor: continue
            method=[kind,*ctor]
            name=cls.name+"."+name
        elif n.decorator_list: continue
        parsed=parse(n,receiver)
        if parsed:
            signature,params=parsed
            doc=ast.get_docstring(n) or ""
            model=models.get(n.returns.id) if isinstance(n.returns,ast.Name) else None
            result.append([path,name,signature,doc if sys.argv[2]=="contract:"+name else doc[:${docPreview}],params,annotation(n.returns),method,model,resolved_types(n,params,method)])
for path,code in files.items():
    try: tree=ast.parse(code,filename=path)
    except (ValueError,SyntaxError,RecursionError): raise SystemExit(2)
    lines=code.splitlines(keepends=True)
    parser=argv_parser(tree.body)
    if parser:
        if parser[1]: result.append([path,None,parser[0],(ast.get_docstring(tree) or "")[:240], [], "",None,None,[]])
        if sys.argv[2]=="entrypoints": continue
    if (not parser or parser[0]!="__main__") and any(guarded(n) for n in tree.body) and any(isinstance(n,ast.ImportFrom) and n.module=="argparse" or isinstance(n,ast.Import) and any(a.name=="argparse" for a in n.names) for n in tree.body):
        result.append([path,None,"__main__", (ast.get_docstring(tree) or "")[:240], [], "",None,None,[]])
    bindings=binding_counts(tree) if any(word in code for word in ("pathlib","pandas","pydantic")) else {}
    aliases=json_type_imports(tree,bindings) if bindings else {}
    models=plain_result_models(tree,lines,bindings) if "pydantic" in code else {}
    methods(tree.body)
    for c in tree.body:
        if isinstance(c,ast.ClassDef) and not c.name.startswith("_") and c.name.isascii() and unique(tree.body,c.name) and not (c.bases or c.keywords or c.decorator_list):
            methods(c.body,c)
print(json.dumps(result,ensure_ascii=True))
`

type Inspection='entrypoints'|'declarations'|'module-definitions'|'dataset-arguments'|'config-file'|'resource-review'|`contract:${string}`
async function readPythonAst(code:string, files:Record<string,string>|[string|string[],Record<string,string>],purpose:Inspection|'path-setting'|'environment-guard'|'settings-fields'|'model-load'|'input-binding'|'standalone-module'|'import-binding'|'import-sites'|'function-prefix'|'import-selection'|'environment'='entrypoints',maxOutputBytes=2*1024*1024):Promise<unknown> {
  const dir=await mkdtemp(join(tmpdir(),'paper-python-ast-'))
  try {
    const file=join(dir,'input.json')
    await writeFile(file,JSON.stringify(files),{flag:'wx',mode:0o600})
    const res=await run([pythonExecutable(),'-I','-S','-B','-c',code,file,purpose],{cwd:dir,timeoutMs:10000,maxOutputBytes,
      env:{PATH:process.env.PATH,...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}})
    assert(res.exitCode===0,'Python AST inspection failed')
    return parseUnambiguousJson(res.stdout)
  } finally {await rm(dir,{recursive:true,force:true})}
}

export type PythonResourceSite = {configRef:string;path:string;line:number} & (
  | {access:'getenv'|'environ.get'|'environ[]';fallback:boolean;conversion:'int'|'float'|null}
  | {access:'module-import'|'environ-write'}
)

export async function pythonResourceSites(sources:readonly {path:string;source:string}[],names:string[]):Promise<PythonResourceSite[]|undefined> {
  return (await inspectPythonEnvironment(sources,names,'environment'))?.sites
}

export interface PythonServiceCall {path:string;line:number;method:string}

// Only the frozen entry is inspected. Sibling methods may use unrelated
// providers, and a static method name never proves gateway support.
export async function inspectServiceCalls(entry:PythonEntry,source:{path:string;source:string}):Promise<PythonServiceCall[]> {
  if (!entry.name || !/\b(?:api_key|api_base|base_url|endpoint|api_token|access_token)\s*=/.test(source.source))return []
  assert(safeRepoPath(source.path)&&source.path.endsWith('.py')&&Buffer.byteLength(source.source)<=maxPythonBytes&&
    intakeHash(source.source)===entry.sha256,'invalid service entry source')
  let calls:unknown
  try{calls=await readPythonAst(serviceCallScanner,[entry.name,{[source.path]:source.source}],'resource-review')}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT'||error instanceof Error&&error.message==='Python AST inspection failed')return []
    throw error
  }
  assert(Array.isArray(calls)&&calls.length<=8,'invalid service call count')
  const lines=source.source.split(/\r\n?|\n/).length
  return calls.map(row=>{
    assert(Array.isArray(row)&&row.length===2,'invalid service call')
    const [line,method]=row
    assert(Number.isSafeInteger(line)&&line>=1&&line<=lines&&typeof method==='string'&&
      /^[a-zA-Z]\w{0,23}(?:\.[a-zA-Z]\w{0,23}){0,3}$/.test(method)&&
      !/(?:secret|password|token|api_key|sk_)/i.test(method),'invalid service method')
    return {path:source.path,line,method}
  })
}

export interface PythonDynamicRead {path:string;line:number;access:'getenv'|'environ.get'|'environ[]';argument?:string}
export interface PythonUnboundCall {path:string;line:number;name:string;via?:number[]}

// Grants can use named sites only. The review additionally looks at files
// that construct an environment key at runtime, even if no name is literal.
export async function inspectPythonEnvironment(sources:readonly {path:string;source:string}[],names:string[],
    purpose:'environment'|'resource-review',entry?:PythonEntry):Promise<{
      sites:PythonResourceSite[];dynamicReads:PythonDynamicRead[];unboundCalls?:PythonUnboundCall[]}|undefined> {
  assert(names.length<=64&&new Set(names).size===names.length&&names.every(k=>/^[A-Z][A-Z0-9_]{1,127}$/.test(k)),
    'invalid Python resource references')
  const empty={sites:[],dynamicReads:[]}
  const target=purpose==='resource-review'&&entry?.name&&sources[0]&&intakeHash(sources[0].source)===entry.sha256?entry.name:''
  if(!names.length&&!target)return empty
  const subset=sources.filter((s,i)=>(i===0&&target!=='')||names.some(name=>s.source.includes(name))||
    purpose==='resource-review'&&/\b(?:environ|getenv)\b/.test(s.source))
  if(!subset.length)return empty
  const files:Record<string,string>=Object.create(null)
  for(const {path,source} of subset){
    assert(safeRepoPath(path)&&path.endsWith('.py')&&!Object.hasOwn(files,path)&&Buffer.byteLength(source)<=maxPythonBytes,
      'invalid Python resource source')
    files[path]=source
  }
  let parsed:unknown
  try { parsed=await readPythonAst(environmentScanner,[[target,...names],files],purpose) }
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT'||error instanceof Error&&error.message==='Python AST inspection failed')return
    throw error
  }
  if(parsed===null)return
  assert(Array.isArray(parsed)&&parsed.length===3,'invalid Python environment scan')
  const [rows,indirect,unbound]=parsed
  assert(Array.isArray(rows)&&rows.length<=20*names.length,'invalid Python environment observations')
  const seen=new Set<string>()
  const lines=subset.map(f=>f.source.split(/\r\n?|\n/).length)
  assert(Array.isArray(unbound)&&unbound.length<=(target?8:0),'invalid unbound call count')
  const unboundCalls:PythonUnboundCall[]=unbound.map(row=>{
    assert(Array.isArray(row)&&row.length===2,'invalid unbound call')
    const [route,name]=row
    assert(Array.isArray(route)&&route.length>=1&&route.length<=9&&
      route.every(n=>Number.isSafeInteger(n)&&n>=1&&n<=lines[0]!)&&typeof name==='string'&&
      /^[a-zA-Z]\w{0,47}$/.test(name)&&!/(?:password|secret|token|api_key|(?:^|_)sk_|sk_\w{20}|ghp_|github_pat_|[a-z0-9]{25})/i.test(name)&&
      !seen.has(name),'invalid unbound call site')
    seen.add(name)
    return {path:subset[0]!.path,line:route.at(-1),name,...(route.length>1?{via:route.slice(0,-1)}:{})}
  })
  assert(Array.isArray(indirect)&&indirect.length<=(purpose==='resource-review'?8:0),'invalid dynamic read count')
  const dynamicReads:PythonDynamicRead[]=indirect.map(row=>{
    assert(Array.isArray(row)&&row.length===5)
    const [index,line,access,owner,name]=row
    assert(Number.isSafeInteger(index)&&index>=0&&index<subset.length&&
      Number.isSafeInteger(line)&&line>=1&&line<=lines[index]!&&
      typeof owner==='string'&&owner.length<=256&&typeof name==='string'&&name.length<=256&&
      ((!owner&&!name)||/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)?$/.test(owner)&&/^[a-zA-Z_]\w*$/.test(name))&&
      (access==='getenv'||access==='environ.get'||access==='environ[]'),'invalid dynamic read')
    const key=JSON.stringify(row)
    assert(!seen.has(key),'duplicate dynamic read')
    seen.add(key)
    const file=subset[index]!
    const argument=entry?.name&&file===sources[0]&&intakeHash(file.source)===entry.sha256?
      pythonInputs(entry).find(p=>p.name===name&&owner===(p.path.startsWith('init/')?
        entry.name!.split('.')[0]+'.__init__':entry.name))?.path:undefined
    return {path:file.path,line,access,...(argument?{argument}:{})}
  })
  const sites:PythonResourceSite[]=rows.map(row=>{
    assert(Array.isArray(row)&&row.length===6)
    const [configRef,reader,fallback,conversion,index,line]=row
    assert(names.includes(configRef)&&
      typeof fallback==='boolean'&&(conversion===null||conversion==='int'||conversion==='float')&&
      Number.isSafeInteger(index)&&index>=0&&index<subset.length&&
      Number.isSafeInteger(line)&&line>=1&&line<=lines[index]!,'invalid Python environment observation')
    const key=JSON.stringify([configRef,reader,fallback,conversion])
    assert(!seen.has(key),'duplicate Python environment observation')
    seen.add(key)
    const site={configRef,path:subset[index]!.path,line}
    if(reader==='environ-write'||reader==='module-import'){
      assert(fallback===false&&conversion===null)
      return {...site,access:reader}
    }
    assert(reader==='getenv'||reader==='environ.get'||reader==='environ[]')
    return {...site,access:reader,fallback,conversion}
  })
  return {sites,dynamicReads,...(unboundCalls.length?{unboundCalls}:{})}
}

export async function inspectImportSelection(project:import('./python-project.js').PythonProject,
    texts:Record<string,string>,location:string,provider:string,module:string,symbol:string) {
  const [caller,line]=location.split('#L')
  if(!caller || !line || !/^[1-9]\d{0,5}$/.test(line) || project.importSelection || project.functionPrefix ||
    project.missing.length || project.guardedMissing || project.srcRoot || project.supportRoots ||
    project.startupDirectories || project.startupLogDirectories || project.importOutputDirectories ||
    project.importArgumentReaders || project.entry===provider ||
    provider!==(project.root?project.root+'/':'')+module.replaceAll('.','/')+'.py')return
  const files:Record<string,string>={}
  for(const file of project.files){
    if(!file.path.endsWith('.py') || !Object.hasOwn(texts,file.path) || intakeHash(texts[file.path]!)!==file.sha256)return
    files[file.path]=texts[file.path]!
  }
  const result=await readPythonAst(importSelectionScan,[[caller,provider,module,line],files],'import-selection',8192)
  if(!result)return
  const selection=readImportSelection(result,project,files)
  if(selection.omitted[0]===symbol)return selection
}

export async function inspectInputDataset(entry:PythonEntry,source:string,resource:RequiredResource,
    project?:import('./python-project.js').PythonProject,modules?:Record<string,string>):Promise<InputDataset|undefined> {
  const {parameters,name}=entry
  if(resource.type!=='dataset'||!resource.required||!name||entry.method||!/^[A-Za-z]\w{0,127}$/.test(name)||
    !/^[A-Z][A-Z0-9_]{1,127}$/.test(resource.configRef)||
    Buffer.byteLength(source)>maxPythonBytes||intakeHash(source)!==entry.sha256||!parameters.length||
    !parameters.some(p=>/^(list|dict|set|frozenset)\[/.test(p.annotation))||
    parameters.some(p=>!p.required||!/^[A-Za-z]\w{0,127}$/.test(p.name)||
      !/^(?:(?:list|dict)\[.+\]|(?:set|frozenset)\[(?:str|int|bool)\]|int|float|bool)$/.test(p.annotation)))return
  const args=parameters.map(p=>p.name)
  // Only closed, reviewed projects. Do not infer the import path, allow
  // extra files, implicit package initialization, SDKs or a partial capture.
  if(!project&&(modules||source.includes(resource.configRef)))return
  const path=project?.entry??'entry.py'
  if(project&&(!modules||project.missing.length||project.files.length<2||project.files.length>17||
      Object.keys(project).some(k=>!['entry','root','files','missing'].includes(k))||
      Object.keys(modules).length!==project.files.length-1||Object.hasOwn(modules,path)))return
  const files=project?reviewedPythonSources(project,{...modules,[path]:source}):{[path]:source}
  if(project&&(!Object.hasOwn(files,path)||Object.keys(files).length!==project.files.length))return
  const result=await readPythonAst(datasetArgumentScan,[[path,name,resource.configRef,args.join(',')],files],'dataset-arguments')
  if(result===null)return
  assert(Array.isArray(result)&&result.length===2&&Array.isArray(result[1]),'invalid dataset argument review')
  const [lines,fields]=result
  assert.deepEqual(Object.keys(lines).sort(),Object.keys(files).sort(),'dataset source review incomplete')
  const helpers=modules&&Object.keys(modules).sort().map(path=>({path,sha256:intakeHash(modules[path]!),functionLines:lines[path]}))
  return readInputDataset({name:resource.name,previousConfigRef:resource.configRef,arguments:args,functionLines:lines[path],
    ...(helpers?{helpers}:{}),...(fields.length?{fields}:{})},entry,source,modules)
}

export async function inspectFunctionPrefix(text:string,name:string,line:string) {
  if(!/^[a-zA-Z]\w{0,127}$/.test(name)||!/^[1-9]\d{0,5}$/.test(line)||
    Buffer.byteLength(text)>maxPythonBytes)return
  const result=await readPythonAst(functionPrefixScan,{text,name,line},'function-prefix',2048)
  if(result===null)return
  const checked=readFunctionPrefix(result,text)
  assert(checked.name===name&&checked.inputLine===Number(line),'Python function boundary differs from the review')
  return checked
}

export async function importBinding(caller:string,source:string,line:string,module:string,symbol:string):
    Promise<'declared'|'indirect'|'unseen'|undefined> {
  const result=await readPythonAst(importScanner,{caller,source,line,module,symbol},'import-binding')
  if(result===null)return
  assert(result==='declared'||result==='indirect'||result==='unseen','invalid Python import observation')
  return result
}

type SourceReview={files:{path:string;sha256:string}[]}
function reviewedPythonSources(project:SourceReview,sources:Record<string,string>) {
  const files:Record<string,string>=Object.create(null)
  const seen=new Set<string>()
  let size=0
  for(const {path,sha256} of project.files) {
    if(!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.py$/.test(path) ||
      path.length>388 || !safeRepoPath(path))continue
    assert(!seen.has(path),'duplicate Python import source')
    seen.add(path)
    if(!Object.hasOwn(sources,path))continue
    const text=sources[path]
    assert(typeof text==='string' && Buffer.byteLength(text)<=maxPythonBytes && intakeHash(text)===sha256,
      'import source does not match the reviewed Python file')
    size+=Buffer.byteLength(text)
    assert(size<=maxPythonBytes,'Python import sources too large')
    files[path]=text
  }
  return files
}

// Recover the exact path from the pinned parent package to a missing
// sibling dependency. The exception supplies no new file or import root.
export async function standaloneModuleEvidence(project:SourceReview & {entry:string;root:string;
    dependencies?:{module:string;scope:string}[]},sources:Record<string,string>,name:string,missing:string) {
  const {entry}=project
  const rel=entry.slice(project.root?project.root.length+1:0)
  if(!/^(?:[A-Za-z_]\w*\/)+[A-Za-z]\w*\.py$/.test(rel)||!name||!Array.isArray(project.files)||
    project.files.length>512||project.files.some(f=>!f.path.endsWith('.py'))||
    project.files.reduce((n,f)=>n+Buffer.byteLength(sources[f.path]??''),0)>maxPythonBytes)return
  const root=entry.slice(0,entry.lastIndexOf('/')),init=root+'/__init__.py'
  const pkg=rel.slice(0,rel.lastIndexOf('/')).replaceAll('/','.')
  const part=missing.slice(pkg.length+1)
  if(!missing.startsWith(pkg+'.') || !/^[a-zA-Z_]\w*$/.test(part))return
  const files=reviewedPythonSources(project,sources)
  if(Object.keys(files).length!==project.files.length || !files[init] || !files[entry] ||
    Object.hasOwn(files,root+'/'+part+'.py') || Object.hasOwn(files,root+'/'+part+'/__init__.py'))return
  const scans=await importRefs(files)
  const leaf=scans.get(entry),parent=scans.get(init)
  if(!parent||!leaf||leaf.roots.length||leaf.scripts.length||leaf.readsArguments)return
  // Running at a narrower root must never turn an external import into a
  // different local file. Retain the exact original dependency requirements.
  const localNames=Object.keys(files).filter(f=>f.startsWith(root+'/'))
    .map(f=>f.slice(root.length+1).split('/')[0]!.replace(/\.py$/,'').toLowerCase())
  if(leaf.refs.some(([level,mod,,scope])=>level || !mod || localNames.includes(mod.toLowerCase()) ||
    scope!=='stdlib'&&!(scope==='direct'&&project.dependencies?.some(d=>d.module===mod&&d.scope==='direct'))))return
  const candidates=parent.refs.flatMap(([level,mod,,scope])=>{
    if(level!==1||scope!=='direct'||!/^[A-Za-z_]\w*$/.test(mod))return []
    const other=root+'/'+mod+'.py'
    return other!==entry && scans.get(other)?.refs.some(([l,path,,how])=>
      how==='direct' && (l===0&&path===missing || l===1&&path===part))?[other]:[]
  })
  if(candidates.length!==1)return
  const sibling=candidates[0]!
  const ok=await readPythonAst(standaloneModuleScan,[[entry,name,pkg,init,sibling,missing],files],'standalone-module',256)
  assert(typeof ok==='boolean','invalid standalone module observation')
  if(ok)return {root,init,sibling,missing}
}

function importMemberList(value:unknown):value is string[] {
  return Array.isArray(value) && value.length>0 && value.length<=16 && new Set(value).size===value.length &&
    value.every(name=>typeof name==='string' && /^[a-zA-Z_]\w{0,79}$/.test(name))
}

// These are source-level names only. Never treat them as settings,
// distribution names or proof of execution of a conditional import.
export function validImportMembers(value:unknown):value is string[] {
  const unsafe=/^(?:__|sk_|hf_|gh[pousr]_|github_pat_|AKIA|prototype$|constructor$)|[a-z0-9]{32}|[0-9]{7}/i
  return importMemberList(value) && value.every(name=>!unsafe.test(name))
}

export async function importSiteEvidence(project:SourceReview & {entry:string},sources:Record<string,string>,
    missing:readonly string[]) {
  const validName=(s:unknown):s is string=>typeof s==='string' && s.length<=240 && /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(s)
  if(!Array.isArray(missing) || !missing.length || missing.length>32 || !missing.every(validName) ||
    new Set(missing).size!==missing.length || project.files.length>512)return
  const files=reviewedPythonSources(project,sources)
  const paths=Object.keys(files).sort()
  if(!paths.length)return
  if(paths.includes(project.entry))paths.unshift(...paths.splice(paths.indexOf(project.entry),1))
  const raw=await readPythonAst(importSiteScanner,[missing,Object.fromEntries(paths.map(p=>[p,files[p]!]))],'import-sites')
  assert(Array.isArray(raw) && raw.length<=missing.length,'invalid Python import locations')
  let previous=-1
  const sites=raw.map(row=>{
    assert(Array.isArray(row) && row.length===7,'invalid Python import location')
    const [module,path,line,imported,direct,pretrainedLine,members]=row
    assert(validName(module) && missing.indexOf(module)>previous && validName(imported) &&
      (module===imported || imported.startsWith(module+'.')) && typeof direct==='boolean' &&
      typeof path==='string' && Object.hasOwn(files,path) && Number.isSafeInteger(line) && line>0 &&
      line<=files[path]!.split(/\r\n?|\n/).length,'unverified Python import location')
    previous=missing.indexOf(module)
    assert(pretrainedLine===null || direct && Number.isSafeInteger(pretrainedLine) && pretrainedLine>line &&
      pretrainedLine<=files[path]!.split(/\r\n?|\n/).length,'unverified pretrained load location')
    assert(members===null || importMemberList(members),'invalid Python import members')
    return {module,imported,direct,location:path+'#L'+line,sourceSha256:intakeHash(files[path]!),
      ...(validImportMembers(members)?{members}:{}),
      ...(pretrainedLine===null?{}:{pretrainedLine:pretrainedLine as number})}
  })
  if(sites.length)return {sites}
}

// A missing file locates an open() statement. Only the frozen sources are
// read here. A subscript is a review hint, never a grant or a required field.
export async function startupConfigEvidence(project:SourceReview,sources:Record<string,string>,location:string,filename:string) {
  const frame=/^([a-zA-Z0-9_./-]+\.py)#L([1-9][0-9]{0,8})$/.exec(location)
  const unsafe=/(?:^|[./])(?:sk[-_]|hf_|gh[pousr]_|github_pat_|__|prototype\b|constructor\b)|[0-9]{7}|[a-zA-Z0-9]{25}/i
  if(!frame || location.length>400 || unsafe.test(location) || !safeRepoPath(frame[1]!) ||
    filename.length>240 || !safeRepoPath(filename) || unsafe.test(filename) || project.files.length>512 ||
    !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*(?:[a-zA-Z][a-zA-Z0-9_]{0,79}_)?(?:config|settings)\.json$/.test(filename))return
  const files=reviewedPythonSources(project,sources)
  const path=frame[1]!,line=frame[2]!
  if(!Object.hasOwn(files,path) || Number(line)>files[path]!.split(/\r\n?|\n/).length)return
  const raw=await readPythonAst(configReadScanner,[[path,line,filename],files],'config-file',65536)
  if(raw===null)return
  assert(Array.isArray(raw)&&raw.length===2,'invalid Python config observation')
  const [origin,rows]=raw
  assert((origin==='module-directory'||origin==='working-directory')&&Array.isArray(rows),'invalid Python config location')
  if(!rows.length||rows.length>64)return
  const keys=new Set<string>()
  const fields:{key:string;location:string;sourceSha256:string}[]=[]
  for(const row of rows) {
    assert(Array.isArray(row)&&row.length===3,'invalid Python config field')
    const [key,file,n]=row
    assert(typeof key==='string' && /^[_a-zA-Z]\w{0,39}(?:\.[_a-zA-Z]\w{0,39}){0,7}$/.test(key) &&
      typeof file==='string'&& Object.hasOwn(files,file) && Number.isSafeInteger(n) && n>0 &&
      n<=files[file]!.split(/\r\n?|\n/).length,'unverified Python config field')
    if(unsafe.test(key)||unsafe.test(file)||keys.has(key))continue
    keys.add(key)
    fields.push({key,location:file+'#L'+n,sourceSha256:intakeHash(files[file]!)})
  }
  if(fields.length)return {origin,location,sourceSha256:intakeHash(files[path]!),fields}
}

export function startupConfigGuidance(hint:Awaited<ReturnType<typeof startupConfigEvidence>>) {
  if(!hint)return ''
  const base=hint.origin==='working-directory'?'工作目录':'模块目录'
  const refs=hint.fields.slice(0,8).map(f=>f.key+' @ '+f.location)
  return ' 文件相对'+base+'读取。固定源码引用的字段有 '+refs.join('、')+
    '。请核对实际分支和授权。不要在修复反馈、制品或安装记录中填写配置值。'
}

export function importSiteGuidance(proof:Awaited<ReturnType<typeof importSiteEvidence>>) {
  if(!proof)return ''
  const examples=proof.sites.slice(0,4).map(s=>s.imported+' @ '+s.location+(s.direct?'':'（嵌套）')+
    (s.members?'（导入 '+s.members.slice(0,5).join('、')+(s.members.length>5?' 等':'')+'）':''))
  const calls=proof.sites.filter(s=>s.pretrainedLine).slice(0,4)
  return ' 固定源码中的导入位置 '+examples.join('、')+'。这些语句不能证明实际执行路径或发行包名。'+
    (proof.sites.some(s=>s.members)?'核对固定源码或已声明依赖是否提供这些名称。缺少项目文件时补齐来源，不要按导入名猜包、创建占位模块或把成员名当作环境变量。':'')+
    (calls.length?' 同一导入还用于 from_pretrained（'+calls.map(s=>s.module+' @ '+s.location.split('#')[0]+'#L'+s.pretrainedLine).join('、')+
      '）。核实加载分支、模型或配套文件及其版本，不能仅凭调用推定资源缺失或下载权限。':'')
}

async function inspectStartupSource(project:SourceReview,sources:Record<string,string>,location:string,
  purpose:'path-setting'|'environment-guard'|'settings-fields'|'model-load'|'input-binding') {
  const frame=/^([a-zA-Z0-9_./-]+\.py)#L([1-9][0-9]{0,8})$/.exec(location)
  if (!frame || location.length>400 || !safeRepoPath(frame[1]!)) return
  const path=frame[1]!,file=project.files.filter(f=>f.path===path)
  if(file.length!==1 || !Object.hasOwn(sources,path))return
  const source=sources[path]!
  assert(typeof source==='string' && Buffer.byteLength(source)<=maxPythonBytes &&
    intakeHash(source)===file[0]!.sha256,'startup source does not match the reviewed Python file')
  const result=await readPythonAst(startupScanner,[frame[2]!,{[path]:source}],purpose)
  if(result!==null)return {result,sourceSha256:file[0]!.sha256}
}

/** A guard identifies required names, not which values are absent or whether access is allowed. */
export async function environmentGuardEvidence(project:SourceReview,sources:Record<string,string>,location:string,
    failure:string) {
  if(failure!=='ValueError' && failure!=='RuntimeError')return
  const found=await inspectStartupSource(project,sources,location,'environment-guard')
  if(!found)return
  const {error,anyOf,reads}=object(found.result,['error','anyOf','reads'])
  if(error!==failure || typeof anyOf!=='boolean')return
  const sites=object(reads)
  const refs=Object.keys(sites).sort()
  if(!refs.length || refs.length>8 || (anyOf && refs.length!==2) || !refs.every(startupServiceRef))return
  const bindings=refs.map(configRef=>{
    const line=sites[configRef]
    assert(typeof line==='number' && Number.isSafeInteger(line) && line>0 && line<Number(location.split('#L')[1]),
      'invalid environment read location')
    return {configRef,line}
  })
  return {location,sourceSha256:found.sourceSha256,error,anyOf,bindings}
}

/** A missing field can be mapped to a name only from a reviewed settings declaration. */
export async function settingsFieldRefs(project:SourceReview,sources:Record<string,string>,location:string,
    model:string,missing:readonly string[]) {
  const found=await inspectStartupSource(project,sources,location,'settings-fields')
  if(!found)return []
  const {model:name,fields}=object(found.result,['model','fields'])
  if(name!==model)return []
  const mapping=object(fields)
  return [...new Set(missing.flatMap(field=>{
    const ref=Object.hasOwn(mapping,field)?mapping[field]:undefined
    return typeof ref==='string' && /^[A-Z][A-Z0-9_]{0,39}_(?:API_KEY|AD_TOKEN|ACCESS_TOKEN|API_TOKEN|ENDPOINT|BASE_URL|API_VERSION)$/.test(ref)?[ref]:[]
  }))].sort()
}

/** A setting name is a source observation. Never inspect its value. */
export async function pathSettingEvidence(project:SourceReview,sources:Record<string,string>,location:string,
  readPinnedModule?:(path:string)=>Promise<string|undefined>) {
  const found=await inspectStartupSource(project,sources,location,'path-setting')
  if(!found)return
  let result:unknown=found.result,importedSource:{path:string;sha256:string}|undefined
  const {inspectImport}=object(result)
  if(inspectImport!==undefined) {
    if(typeof inspectImport!=='string' || inspectImport.length>300 ||
      !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)+$/.test(inspectImport))return
    const [entry,frame]=location.split('#L') as [string,string]
    const path=(entry.startsWith('src/')?'src/':'')+inspectImport.replaceAll('.','/')+'.py'
    const root=path.slice(0,path.lastIndexOf('/')+1)
    if(!entry.startsWith(root) || entry===path || !safeRepoPath(path))return
    const matches=project.files.filter(f=>f.path===path)
    const text=readPinnedModule ? await readPinnedModule(path) :
      matches.length===1 && Object.hasOwn(sources,path) ? sources[path] : undefined
    if(text===undefined)return
    assert(typeof text==='string' && Buffer.byteLength(text)<=maxPythonBytes &&
      (readPinnedModule || intakeHash(text)===matches[0]!.sha256),'import does not match the reviewed Python file')
    result=await readPythonAst(startupScanner,[frame,{[entry]:sources[entry]!,[path]:text}],'path-setting')
    if(result===null)return
    importedSource={path,sha256:intakeHash(text)}
  }
  const {configRef,line}=object(result,['configRef','line'])
  assert(typeof line==='number' && Number.isSafeInteger(line) && line>0 && line<=Number(location.split('#L')[1]))
  if(typeof configRef!=='string' || !/^[A-Z][A-Z_0-9]{0,62}_(DIR|PATH|ROOT|HOME)$/.test(configRef) ||
      /(?:SECRET|PASSWORD|TOKEN|API_KEY|[A-Z0-9]{25}|^(?:PYTHON|NODE_|GIT_|DSH_|SAGEMED_|PIP_|UV_|LD_|DYLD_|SSH_))/.test(configRef))return
  return {location,sourceSha256:found.sourceSha256,configRef,line,...(importedSource?{importedSource}:{})}
}

function reviewedSettingsFile(project:SourceReview,entry:string,raw:unknown) {
  const {name,relative}=object(raw,['name','relative'])
  if(typeof relative!=='boolean' || typeof name!=='string' || name.length>300 ||
      !/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(name))return
  const stem=name.replaceAll('.','/')
  const prefix=entry.slice(0,entry.lastIndexOf('/')+1)
  if(relative && !prefix)return
  // Never pick the first of two possible import roots or a package
  // initializer. Stay inside the exact project snapshot, including src/.
  const bases=new Set((relative?[prefix]:['','src/',prefix]).map(p=>p+stem))
  const candidates=project.files.filter(f=>[...bases].some(b=>f.path===b+'.py' || f.path===b+'/__init__.py'))
  if(candidates.length!==1)return
  const file=candidates[0]!
  if(file.path===entry || file.path.endsWith('/__init__.py') || file.path.length>320 || !safeRepoPath(file.path))return
  return file
}

/** Pin the file-reading expression or relative script argument to the failed frame.
 * The setting value and the file contents must stay out of this report. */
export async function inputBindingEvidence(project:SourceReview,sources:Record<string,string>,location:string) {
  const found=await inspectStartupSource(project,sources,location,'input-binding')
  if(!found)return
  const [entry,frame]=location.split('#L') as [string,string]
  if(object(found.result).reader==='relative-python'){
    const {argumentLines}=object(found.result,['reader','argumentLines'])
    const count=sources[entry]!.split('\n').length
    assert(Array.isArray(argumentLines)&&argumentLines.length>0&&argumentLines.length<=32&&
      argumentLines[0]===Number(frame)&&argumentLines.every((n,i)=>Number.isSafeInteger(n)&&
        n>0&&n<=count&&(!i||n>argumentLines[i-1])),'invalid script argument locations')
    return {location,sourceSha256:found.sourceSha256,reader:'relative-python' as const,argumentLines:argumentLines as number[]}
  }
  const {settingsModule,...local}=object(found.result,['reader','settingsModule','symbol','line'])
  const {reader}=local
  assert(reader==='open' || reader==='pandas.read_csv' || reader==='pandas.read_json' ||
    reader==='pandas.read_excel' || reader==='pandas.read_parquet','invalid input reader')
  const hint={location,sourceSha256:found.sourceSha256,reader} as const
  let path=entry,sha256=found.sourceSha256,details=local
  if(settingsModule!==undefined){
    const file=reviewedSettingsFile(project,entry,settingsModule)
    if(!file || !Object.hasOwn(sources,file.path))return
    path=file.path
    sha256=file.sha256
    const source=sources[path]!
    assert(typeof source==='string' && Buffer.byteLength(source)<=maxPythonBytes && intakeHash(source)===sha256,
      'input binding does not match the reviewed Python file')
    const result=await readPythonAst(startupScanner,[frame,{[entry]:sources[entry]!,[path]:source}],'input-binding')
    if(!result)return
    details=object(result,['reader','symbol','line'])
    assert(details.reader===reader)
  }
  const {symbol,line}=details
  if(symbol===undefined && line===undefined)return hint
  if(typeof symbol!=='string' || !/^[a-zA-Z_]\w{0,79}$/.test(symbol) ||
    /(?:secret|password|token|api_?key|[a-z0-9]{32}|^(?:sk_|hf_|gh[pousr]_|github_pat_|AKIA))/i.test(symbol))return
  assert(typeof line==='number' && Number.isSafeInteger(line) && line>0 && line<=sources[path]!.split('\n').length)
  return {...hint,declaration:{symbol,path,sha256,line}}
}

/** A loader at the reported source location is a review hint. It cannot
 * grant a model, specify a download, or change the approved project. */
export async function modelLoadEvidence(project:SourceReview,sources:Record<string,string>,location:string) {
  const found=await inspectStartupSource(project,sources,location,'model-load')
  if(!found)return
  const {sourceSha256}=found
  const {settingsModule,...local}=object(found.result,['loader','literal','revision','reviewCode','settingsModule'])
  let observation=local,importedSource:{path:string;sha256:string;line:number}|undefined
  if(settingsModule!==undefined) {
    const [entry,frame]=location.split('#L') as [string,string]
    const settings=reviewedSettingsFile(project,entry,settingsModule)
    if(settings && Object.hasOwn(sources,settings.path)) {
      const {path,sha256}=settings,source=sources[path]!
      assert(typeof source==='string' && Buffer.byteLength(source)<=maxPythonBytes && intakeHash(source)===sha256,
        'model settings do not match the reviewed Python file')
      const result=await readPythonAst(startupScanner,[frame,{[entry]:sources[entry]!,[path]:source}],'model-load')
      const {settingsLine,...detail}=object(result,['loader','literal','revision','reviewCode','settingsLine'])
      assert(detail.loader===local.loader && detail.revision===local.revision && detail.reviewCode===local.reviewCode)
      if(typeof settingsLine==='number' && Number.isSafeInteger(settingsLine) &&
        settingsLine>0 && settingsLine<=source.split('\n').length) {
        importedSource={path,sha256,line:settingsLine}
        observation=detail
      }
    }
  }
  const {loader,literal,revision,reviewCode}=observation
  assert(loader==='transformers.from_pretrained' || loader==='sentence_transformers.SentenceTransformer' || loader==='sentence_transformers.CrossEncoder')
  assert(reviewCode===undefined || reviewCode===true)
  assert(revision===undefined || typeof revision==='string' && /^[a-f0-9]{40}$/.test(revision))
  // No local paths, endpoints, credentials, dynamic values or executable instructions.
  const name=typeof literal==='string' && /^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}\/)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(literal) &&
    !/(?:\.\.|--|\.\/|\.$|(?:^|\/)(?:sk-|hf_|gh[pousr]_|github_pat_|AKIA)|[a-zA-Z0-9]{32}|(?:password|secret|api[_-]?key|token)(?:$|[_-]))/i.test(literal)
    ? literal : undefined
  return {loader,sourceSha256,...(name?{literal:name,...(revision?{revision}:{})}:{}),
    ...(name && importedSource?{importedSource}:{}),
    ...(reviewCode?{reviewCode}:{})}
}

export async function startupGroups(sources:Record<string,string>,entry:string,scans?:ReadonlyMap<string,ImportScan|null>) {
  const files=Object.fromEntries(Object.entries(sources).filter(([file])=>file.endsWith('.py')))
  if(!Object.hasOwn(files,entry))return []
  const groups=Object.values(files).some(s=>s.includes('makedirs') && /\bfor\b/.test(s)) ?
    parseStartupGroups(await readPythonAst(groupScanner,[entry,files]),files):[]
  // A literal recursive mkdir creates an empty tree. It never entails
  // write permission, including when a logger uses a similar path.
  const paths=Object.keys(files).filter(file=>files[file]!.includes('mkdir'))
  if(!paths.length || Object.keys(files).some(file=>/(?:^|\/)pathlib(?:\.py|\/__init__\.py)$/i.test(file)))return groups
  const rows=scans??await importRefs(Object.fromEntries(paths.map(file=>[file,files[file]!])))
  const added=paths.flatMap(file=>(rows.get(file)?.recursiveMkdir??[]).map(([line,path])=>({file,line,paths:[path],logs:[]})))
  return groups.length+added.length>64 ? groups : parseStartupGroups([...groups,...added],files)
}

// Graphs record declarations. A targeted rescan may revisit an exact
// declaration after the adapter isolates a proven import-time argv read.
export async function inspectPythonFiles(files:Record<string,string>,purpose:Inspection='entrypoints',
    inputCalls?:Map<PythonEntry,PythonInputCall[]>,reviewed?:readonly PythonEntry[]):Promise<PythonEntry[]> {
  if (!Object.keys(files).length) return []
  assert(Object.keys(files).length<=12 && Object.entries(files).every(([p,s])=>safeRepoPath(p) && p.endsWith('.py') &&
    typeof s==='string' && Buffer.byteLength(s)<=maxPythonBytes && !s.includes('\0')), 'invalid Python source set')
  if(Object.values(files).reduce((size,text)=>size+Buffer.byteLength(text),0)>maxPythonBytes){
    const rows=Object.entries(files),mid=Math.floor(rows.length/2)
    const left=await inspectPythonFiles(Object.fromEntries(rows.slice(0,mid)),purpose,inputCalls,reviewed)
    const right=await inspectPythonFiles(Object.fromEntries(rows.slice(mid)),purpose,inputCalls,reviewed)
    return left.concat(right)
  }
  const found=await readPythonAst(scanner,files,purpose,16*1024*1024)
  assert(Array.isArray(found),'invalid Python symbol index')
  function fields(params:unknown,prefix:string,uses:PythonInputCall[]):PythonParameter[] {
    assert(Array.isArray(params) && params.length<=32)
    return params.map(p=>{
      assert(Array.isArray(p) && (p.length===3 || p.length===4) &&
        typeof p[0]==='string' && typeof p[1]==='string' && typeof p[2]==='boolean')
      if(p.length===4){
        assert(p[2] && Array.isArray(p[3]) && (p[3].length===3 ||
          p[3].length===4 && p[3][1]===null && typeof p[3][3]==='string'))
        const [line,method,nested,attribute]=p[3]
        uses.push({path:prefix+p[0],line,nested,...(attribute!==undefined?{attribute}:method===null?{}:{method})})
      }
      return {name:p[0],annotation:p[1],required:p[2]}
    })
  }
  return found.map(row=>{
    assert(Array.isArray(row) && row.length===9 && Array.isArray(row[8]))
    const [path,name,signature,description,params,returns,meta,model,imports]=row
    assert(typeof path==='string' && Object.hasOwn(files,path) && validName(name,!!meta) &&
      typeof signature==='string' && typeof description==='string' && typeof returns==='string')
    if (meta!==null) assert(Array.isArray(meta) && ['static','instance','class'].includes(meta[0]) && typeof meta[1]==='string')
    const uses:PythonInputCall[]=[]
    const method=meta && {kind:meta[0],constructorSignature:meta[1],constructorParameters:fields(meta[2],'init/',uses)}
    const parameters=fields(params,method?.kind==='instance'?'args/':'',uses)
    const entry:PythonEntry={path,sha256:intakeHash(files[path]!),name,signature,description,parameters,returns,...(method?{method}:{})}
    // Rediscover the fields from source, never from the supplied contract.
    // Rescanning a signed entry cannot opt it into a new wire format.
    if(model!==null && (!reviewed || reviewed.some(e=>e.path===path && e.name===name && e.resultModel))){
      entry.resultModel=model
      validateResultModel(entry)
    }
    if(imports.length && (!reviewed || reviewed.some(e=>e.path===path && e.name===name && e.typeImports))){
      entry.typeImports=imports
      validateTypeImports(entry)
    }
    if(uses.length){
      validateInputCalls(uses,entry)
      // Supported native parameters already have a JSON conversion. Keep
      // previous call observations but do not flag their normal properties.
      const adapters=pythonArgumentAdapters(entry)
      const observed=uses.filter(u=>!u.attribute || !adapters?.some(a=>a.path===u.path))
      if(observed.length)inputCalls?.set(entry,observed)
    }
    return entry
  })
}

// Python counts Unicode code points, not JavaScript UTF-16 code units.
// Re-parse only a full-length preview. Never import the project or use
// documentation from a similarly named method in a different class.
export async function pythonContractDescription(python:PythonEntry,source:string) {
  assert(python.name && validName(python.name,!!python.method) && python.sha256===intakeHash(source),
    'Python source changed')
  if(Array.from(python.description).length!==docPreview)return python.description
  const rows=await inspectPythonFiles({[python.path]:source},`contract:${python.name}`,undefined,[python])
  const matches=rows.filter(row=>row.name===python.name)
  const expanded=matches[0]
  assert(matches.length===1 && expanded && expanded.description.startsWith(python.description) &&
    snapshotDigest({...expanded,description:python.description})===snapshotDigest(python),
    'Python contract does not match the reviewed declaration')
  return expanded.description
}

// Review the exact declaration even when an earlier scan did not retain
// a complete discovery index. A sibling script still needs its own review.
export async function reviewPythonInputs(entry:PythonEntry,source:string) {
  if(!entry.name || !pythonInputs(entry).some(p=>p.required))return
  assert(intakeHash(source)===entry.sha256,'Python source changed')
  const uses=new Map<PythonEntry,PythonInputCall[]>()
  const rows=await inspectPythonFiles({[entry.path]:source},'declarations',uses,[entry])
  const matches=rows.filter(row=>row.name===entry.name)
  const fn=matches[0]
  if(!fn || matches.length!==1 || snapshotDigest(fn)!==snapshotDigest(entry))return
  const inputCalls=uses.get(fn)
  if(inputCalls)return {inputCalls,...(rows.some(row=>row.name===null && row.signature==='__main__')?{sameFileScript:true as const}:{})}
}

export function validateInputCalls(uses:PythonInputCall[],entry?:PythonEntry) {
  assert(Array.isArray(uses)&&uses.length>0&&uses.length<=64,'invalid Python input call list')
  const paths=new Set<string>()
  const params=entry && pythonInputs(entry)
  for(const use of uses){
    object(use,['path','line','method','attribute','nested'])
    assert(typeof use.nested==='boolean' && typeof use.path==='string' && /^(?:(?:args|init)\/)?[a-zA-Z_]\w{0,127}$/.test(use.path) &&
      !paths.has(use.path) && Number.isSafeInteger(use.line) && use.line>0 && use.line<=maxPythonBytes &&
      (use.method===undefined || typeof use.method==='string' && /^[a-zA-Z_]\w{0,127}$/.test(use.method)) &&
      (use.attribute===undefined || use.method===undefined && typeof use.attribute==='string' && /^[a-zA-Z_]\w{0,127}$/.test(use.attribute)) &&
      (!params || params.some(p=>p.path===use.path && p.required)),'invalid Python input call')
    paths.add(use.path)
  }
}

function validName(name:unknown,method:boolean) {
  return method ? typeof name==='string' && /^[a-zA-Z]\w*\.[a-zA-Z]\w*$/.test(name)
    : name===null || typeof name==='string' && /^[a-zA-Z]\w*$/.test(name)
}

export function pythonInputs(entry:PythonEntry) {
  const m=entry.method
  if (m?.kind!=='instance') return entry.parameters.map(p=>({...p,path:p.name,signature:entry.signature}))
  return [...m.constructorParameters.map(p=>({...p,path:'init/'+p.name,signature:m.constructorSignature})),
    ...entry.parameters.map(p=>({...p,path:'args/'+p.name,signature:entry.signature}))]
}

export type PythonArgumentAdapter =
  | {path:string; collection:'set'|'frozenset'; element:'str'|'int'|'bool'}
  | {path:string; nativeType:PythonJsonType}

// Keep JSON conversions tied to the reviewed signature and direct imports.
// Never evaluate annotations or import the project during discovery.
export function pythonArgumentAdapters(entry:PythonEntry):PythonArgumentAdapter[]|undefined {
  if(!entry.name)return
  const adapters:PythonArgumentAdapter[]=[]
  for(const {path,annotation} of pythonInputs(entry)){
    const m=/^(set|frozenset)\[(str|int|bool)\]$/.exec(annotation)
    const nativeType=entry.typeImports?.find(row=>row.annotation===annotation)?.type
    if(nativeType)adapters.push({path,nativeType})
    else if(m)adapters.push({path,collection:m[1] as 'set'|'frozenset',element:m[2] as 'str'|'int'|'bool'})
  }
  return adapters.length?adapters:undefined
}

export function readPythonArgumentAdapters(entry:PythonEntry,value:unknown) {
  validateTypeImports(entry)
  if(value===undefined&&!entry.typeImports)return
  const expected=pythonArgumentAdapters(entry)
  if(value===undefined&&!expected)return
  assert(expected,'unexpected Python argument adapters')
  assert.deepEqual(value,expected,'Python argument adapters differ from the reviewed signature')
  return expected
}

export function pythonInputAnnotation(path:string,annotation:string,adapters?:readonly PythonArgumentAdapter[]) {
  const match=adapters?.find(a=>a.path===path)
  if(match&&'nativeType' in match)return match.nativeType==='pathlib.Path'?'str':'list[dict]'
  return match?'list['+match.element+']':annotation
}

// Parse imports, including function-local ones, without importing the package.
const imports=String.raw`
import ast,json,sys
${argumentScan}
out=[]
for path,src in json.load(open(sys.argv[1],encoding="utf-8")).items():
    try: tree=ast.parse(src,filename=path)
    except (ValueError,SyntaxError,RecursionError):
        out.append([path,None])
        continue
    refs=[]
    # A literal path relative to the source file authorizes a tree lookup
    # only. Never evaluate expressions or add paths to this Python process.
    aliases={}
    stores={}
    for term in ast.walk(tree):
        if isinstance(term,ast.Name) and isinstance(term.ctx,(ast.Store,ast.Del)):
            stores[term.id]=stores.get(term.id,0)+1
        elif isinstance(term,ast.arg):
            stores[term.arg]=stores.get(term.arg,0)+1
        elif isinstance(term,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):
            stores[term.name]=stores.get(term.name,0)+1
        elif isinstance(term,ast.alias):
            name=term.asname or term.name.split(".")[0]
            stores[name]=stores.get(name,0)+1
    def literal_path(expr,script=False,table=False,version=False,repository=False):
        parts=[]
        up=0
        count=0
        for depth in range(16):
            if isinstance(expr,ast.Name) and expr.id in aliases:
                expr=aliases[expr.id]
                continue
            if table and isinstance(expr,ast.Call) and isinstance(expr.func,ast.Attribute) and expr.func.attr=="resolve" and not expr.args and not expr.keywords:
                expr=expr.func.value
                continue
            if isinstance(expr,ast.Attribute) and expr.attr=="parent":
                expr=expr.value
                count+=1
                continue
            if isinstance(expr,ast.Subscript) and isinstance(expr.value,ast.Attribute) and expr.value.attr=="parents":
                index=expr.slice
                if not (isinstance(index,ast.Constant) and type(index.value) is int and 0<=index.value<64): return
                count+=index.value+1
                expr=expr.value.value
                continue
            # Once climbing parents, do not collapse a literal subpath
            # followed by .parent, which may resolve through a symlink.
            if count or not (isinstance(expr,ast.BinOp) and isinstance(expr.op,ast.Div)): break
            rhs=expr.right
            if not (isinstance(rhs,ast.Constant) and isinstance(rhs.value,str) and rhs.value.isascii()): return
            if not (script or table or version) and not rhs.value.isidentifier(): return
            if up: return
            segments=rhs.value.split("/")
            # Permit a leading parent relative to the module, never relative
            # to a literal child. No parent component leaves this parser.
            if table:
                while segments and segments[0]=="..":
                    up+=1
                    segments=segments[1:]
                if not segments: return
            if any(not s or s.startswith(".") or not all(c.isalnum() or c in "_.-" for c in s) for s in segments): return
            parts.extend(reversed(segments))
            expr=expr.left
        else: return
        if isinstance(expr,ast.Call) and isinstance(expr.func,ast.Attribute) and expr.func.attr=="resolve" and not expr.args and not expr.keywords:
            expr=expr.func.value
        if not (isinstance(expr,ast.Call) and isinstance(expr.func,ast.Name) and expr.func.id=="Path" and not expr.keywords
            and len(expr.args)==1 and isinstance(expr.args[0],ast.Name) and expr.args[0].id=="__file__"): return
        here=path.split("/")
        if table and (count<1 or not parts or not parts[0].endswith(".json")): return
        count+=up
        if repository: return count==len(here) and not parts
        if 1<=count<=len(here) and parts:
            result="/".join(here[:-count]+parts[::-1])
            if len(result)<=240 and (not script or result.endswith(".py")): return result
    path_modules=set()
    # Match only source-anchored, literal directory names. No realpath,
    # module execution or external paths during discovery.
    def os_directory(expr,log=False,max_parts=2,version=False,repository=False):
        parts=[]
        up=0
        if "os" not in path_modules or "__file__" in stores: return
        for depth in range(16):
            if isinstance(expr,ast.Name) and expr.id in aliases:
                expr=aliases[expr.id]
                continue
            if isinstance(expr,ast.Name) and expr.id=="__file__":
                here=path.split("/")
                if repository: return up==len(here) and not parts
                if 1<=up<=len(here) and parts:
                    result="/".join(here[:-up]+parts)
                    if len(result)<=240: return result
                return
            # A logger can wrap a module-relative path in pathlib. A
            # parent is accepted only before any underlying child joins.
            if log and path_reader and isinstance(expr,ast.Attribute) and expr.attr=="parent":
                up+=1
                expr=expr.value
                continue
            if not isinstance(expr,ast.Call) or expr.keywords: return
            fn=expr.func
            if log and path_reader:
                if isinstance(fn,ast.Name) and (fn.id=="Path" or fn.id=="str" and "str" not in stores) and len(expr.args)==1:
                    expr=expr.args[0]
                    continue
                if isinstance(fn,ast.Attribute) and fn.attr=="absolute" and not expr.args:
                    expr=fn.value
                    continue
            if not (isinstance(fn,ast.Attribute) and isinstance(fn.value,ast.Attribute) and fn.value.attr=="path"
                    and isinstance(fn.value.value,ast.Name) and fn.value.value.id=="os"): return
            if (log or version) and fn.attr=="join" and len(expr.args)==1:
                expr=expr.args[0]
                continue
            if version and fn.attr=="join" and 2<=len(expr.args)<=1+max_parts:
                if up: return
                joined=[]
                for arg in expr.args[1:]:
                    if not (isinstance(arg,ast.Constant) and isinstance(arg.value,str) and arg.value.isascii()): return
                    joined.extend(arg.value.split("/"))
                if any(not s or s.startswith(".") or not all(c.isalnum() or c in "_.-" for c in s) for s in joined): return
                parts=joined+parts
                if len(parts)>max_parts: return
                expr=expr.args[0]
                continue
            if fn.attr=="join" and not up and 2<=len(expr.args)<=1+max_parts:
                if any(not isinstance(x,ast.Constant) or not isinstance(x.value,str) or not x.value.isascii()
                       or not x.value.isidentifier() or x.value.startswith("__") for x in expr.args[1:]): return
                parts=[x.value for x in expr.args[1:]]+parts
                if len(parts)>max_parts: return
            elif fn.attr=="dirname" and len(expr.args)==1: up+=1
            elif fn.attr!="abspath" or len(expr.args)!=1: return
            expr=expr.args[0]
    def search_path(expr,repository=False):
        if "sys" not in path_modules: return
        if isinstance(expr,ast.Call) and isinstance(expr.func,ast.Name) and expr.func.id=="str" and len(expr.args)==1 and not expr.keywords:
            if "str" in stores: return
            expr=expr.args[0]
            return ((not repository or path_reader) and literal_path(expr,repository=repository)) or os_directory(expr,repository=repository)
        return os_directory(expr,repository=repository)
    def sys_path(expr):
        return (isinstance(expr,ast.Attribute) and expr.attr=="path"
            and isinstance(expr.value,ast.Name) and expr.value.id=="sys")
    roots=[]
    parent_search=False
    repository_first=False
    before_imports=True
    scripts=set()
    tables=set()
    versions=set()
    # Only module constants loaded as text from a literal file next to the
    # package. An open() by itself is never permission to capture a file.
    def version_read(node):
        if "__file__" in stores: return
        handle=None
        if isinstance(node,ast.With) and len(node.body)==len(node.items)==1:
            item=node.items[0]
            if not isinstance(item.optional_vars,ast.Name): return
            handle=item.optional_vars.id
            node=node.body[0]
        if not (isinstance(node,ast.Assign) and len(node.targets)==1 and isinstance(node.targets[0],ast.Name)
            and node.targets[0].id in ("__version__","VERSION")): return
        read=node.value
        if (isinstance(read,ast.Call) and not read.args and not read.keywords and
            isinstance(read.func,ast.Attribute) and read.func.attr in ("strip","rstrip")):
            read=read.func.value
        if not (isinstance(read,ast.Call) and isinstance(read.func,ast.Attribute) and not read.args): return
        reader=read.func.value
        if read.func.attr=="read_text" and handle is None and path_reader:
            if not all(k.arg=="encoding" and isinstance(k.value,ast.Constant) and k.value.value=="utf-8" for k in read.keywords): return
            expr=reader
        elif read.func.attr=="read" and not read.keywords and "open" not in stores:
            if handle is not None:
                if not isinstance(reader,ast.Name) or reader.id!=handle: return
                reader=item.context_expr
            if not (isinstance(reader,ast.Call) and isinstance(reader.func,ast.Name) and reader.func.id=="open"
                and len(reader.args) in (1,2) and (len(reader.args)==1 or isinstance(reader.args[1],ast.Constant) and reader.args[1].value in ("r","rt"))
                and all(k.arg=="encoding" and isinstance(k.value,ast.Constant) and k.value.value=="utf-8" for k in reader.keywords)): return
            expr=reader.args[0]
        else: return
        found=(literal_path(expr,version=True) if path_reader else None) or os_directory(expr,version=True,max_parts=4)
        if found and found.split("/")[-1] in ("VERSION","VERSION.txt","version","version.txt"):
            versions.add(found)
    json_reader=False
    path_reader=False
    recursive_mkdir=[]
    libraries=set()
    loaders=set()
    for node in tree.body:
        # Treat a top-level literal import_module just like an import.
        # Require a prior, unshadowed import of the standard loader. Never
        # evaluate a string expression or treat a file path as a module.
        if isinstance(node,(ast.Import,ast.ImportFrom)):
            names=[node.module or ""] if isinstance(node,ast.ImportFrom) else [item.name for item in node.names]
            if (getattr(node,"level",0) or any(name.split(".")[0] not in
                    getattr(sys,"stdlib_module_names",sys.builtin_module_names) for name in names)):
                before_imports=False
            for item in node.names:
                name=item.asname or item.name
                if stores.get(name)!=1: continue
                if isinstance(node,ast.Import) and not item.asname and name in ("os","sys","logging"): path_modules.add(name)
                if isinstance(node,ast.Import) and item.name==name=="json": json_reader=True
                if isinstance(node,ast.ImportFrom) and not node.level and node.module=="pathlib" and item.name==name=="Path": path_reader=True
                if isinstance(node,ast.Import) and item.name=="importlib": libraries.add(name)
                if isinstance(node,ast.ImportFrom) and not node.level and node.module=="importlib" and item.name=="import_module": loaders.add(name)
        if isinstance(node,(ast.Assign,ast.AnnAssign,ast.Expr)) and isinstance(node.value,ast.Call):
            call=node.value
            f=call.func
            loader=isinstance(f,ast.Name) and f.id in loaders or (isinstance(f,ast.Attribute)
                and f.attr=="import_module" and isinstance(f.value,ast.Name) and f.value.id in libraries)
            if loader and len(call.args)==1 and not call.keywords:
                arg=call.args[0]
                if isinstance(arg,ast.Name): arg=aliases.get(arg.id)
                if isinstance(arg,ast.Constant) and isinstance(arg.value,str):
                    name=arg.value
                    if len(name)<=240 and name.isascii() and all(part.isidentifier() for part in name.split(".")):
                        system=name.split(".")[0] in getattr(sys,"stdlib_module_names",sys.builtin_module_names)
                        refs.append([0,name,[],"stdlib" if system else "direct",False])
        version_read(node)
        # Only module constants initialized by a direct standard JSON
        # read. Never inspect data passed to a function or dynamic paths.
        if (json_reader and path_reader and not stores.get("open") and isinstance(node,ast.Assign)
            and len(node.targets)==1 and isinstance(node.targets[0],ast.Name) and node.targets[0].id.isupper()
            and isinstance(node.value,ast.Call) and len(node.value.args)==1 and not node.value.keywords):
            loader=node.value.func
            stream=node.value.args[0]
            if (isinstance(loader,ast.Attribute) and loader.attr=="load" and isinstance(loader.value,ast.Name) and loader.value.id=="json"
                and isinstance(stream,ast.Call) and isinstance(stream.func,ast.Name) and stream.func.id=="open"
                and len(stream.args) in (1,2) and (len(stream.args)==1 or isinstance(stream.args[1],ast.Constant) and stream.args[1].value in ("r","rt"))
                and all(k.arg=="encoding" and isinstance(k.value,ast.Constant) and k.value.value=="utf-8" for k in stream.keywords)):
                table=literal_path(stream.args[0],table=True)
                if table: tables.add(table)
        # A loader in a helper can run during module initialization.
        # Trace only a literal companion .py, never a function argument,
        # an input document or arbitrary function-local file reads.
        helper=isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef))
        for stmt in (node.body if helper else [node]):
            if not isinstance(stmt,(ast.Assign,ast.AnnAssign,ast.Expr,ast.Return)) or not isinstance(stmt.value,ast.Call): continue
            call=stmt.value
            fn=call.func
            if not isinstance(fn,ast.Attribute): continue
            expr=None
            if not helper and fn.attr in ("read_text","read_bytes"): expr=fn.value
            if fn.attr=="spec_from_file_location" and len(call.args)>=2: expr=call.args[1]
            if expr:
                script=literal_path(expr,True)
                if script: scripts.add(script)
        # Accept one unambiguous, already-defined literal alias and a single
        # conventional membership guard. Do not evaluate either expression.
        if isinstance(node,ast.Assign) and len(node.targets)==1 and isinstance(node.targets[0],ast.Name):
            name=node.targets[0].id
            if stores.get(name)==1: aliases[name]=node.value
        if (path_reader and "__file__" not in stores and "*" not in stores and
                isinstance(node,ast.Expr) and isinstance(node.value,ast.Call)):
            op=node.value
            if (isinstance(op.func,ast.Attribute) and op.func.attr=="mkdir" and not op.args and
                    len(op.keywords)==2 and {k.arg for k in op.keywords}=={"parents","exist_ok"} and
                    all(isinstance(k.value,ast.Constant) and k.value.value is True for k in op.keywords)):
                declared=literal_path(op.func.value)
                if declared: recursive_mkdir.append([op.lineno,declared])
        guard=None
        if isinstance(node,ast.If) and len(node.body)==1 and not node.orelse:
            test=node.test
            if not (isinstance(test,ast.Compare) and len(test.ops)==1 and isinstance(test.ops[0],ast.NotIn)
                and sys_path(test.comparators[0])): continue
            guard=test.left
            node=node.body[0]
        if not isinstance(node,ast.Expr) or not isinstance(node.value,ast.Call): continue
        call=node.value
        f=call.func
        if not (isinstance(f,ast.Attribute) and sys_path(f.value) and not call.keywords): continue
        if ((f.attr=="insert" and len(call.args)==2 and isinstance(call.args[0],ast.Constant) and type(call.args[0].value) is int and call.args[0].value==0)
             or (f.attr=="append" and len(call.args)==1)):
            if guard and ast.dump(guard)!=ast.dump(call.args[-1]): continue
            # A literal parent is only a layout hint. Never forward it
            # as a filesystem path or use it to open a host directory.
            if ("sys" in path_modules and "*" not in stores and f.attr=="append" and guard is None
                and isinstance(call.args[-1],ast.Constant) and call.args[-1].value in ("..","../")):
                parent_search=True
            found=search_path(call.args[-1])
            if found and found not in roots and len(roots)<4: roots.append(found)
            # The empty repository root is deliberately not a path token.
            # Record only the exact ancestor, never an escaped or partial one.
            if (f.attr=="insert" and before_imports and "__file__" not in stores and "*" not in stores
                and search_path(call.args[-1],repository=True)):
                repository_first=True
    # A path alone grants no storage. Keep just a module-level logging
    # sink and explicit mkdir of the same source-relative directory.
    def log_parent(filename):
        if isinstance(filename,ast.Name): filename=aliases.get(filename.id)
        if not isinstance(filename,ast.Call) or filename.keywords or len(filename.args)!=2: return
        fn=filename.func
        if not (isinstance(fn,ast.Attribute) and fn.attr=="join" and isinstance(fn.value,ast.Attribute)
            and fn.value.attr=="path" and isinstance(fn.value.value,ast.Name) and fn.value.value.id=="os"): return
        leaf=filename.args[1]
        if isinstance(leaf,ast.Call) and isinstance(leaf.func,ast.Attribute) and leaf.func.attr=="format": leaf=leaf.func.value
        if not (isinstance(leaf,ast.Constant) and isinstance(leaf.value,str) and leaf.value.endswith((".log",".txt"))
            and len(leaf.value)<=128 and not leaf.value.startswith(".")
            and all(c.isascii() and (c.isalnum() or c in "-_.{}") for c in leaf.value)): return
        return os_directory(filename.args[0],True)
    sinks=set()
    if "logging" in path_modules:
        for statement in tree.body:
            if not isinstance(statement,(ast.Expr,ast.Assign)) or not isinstance(statement.value,ast.Call): continue
            call=statement.value
            fn=call.func
            if not (isinstance(fn,ast.Attribute) and isinstance(fn.value,ast.Name) and fn.value.id=="logging"
                and fn.attr in ("basicConfig","FileHandler")): continue
            dest=next((k.value for k in call.keywords if k.arg=="filename"),None)
            if fn.attr=="FileHandler" and call.args: dest=call.args[0]
            found=log_parent(dest)
            if found: sinks.add(found)
    directories=set()
    logs=set()
    creation_lines=[]
    empty_leaves=set()
    for statement in ast.walk(tree):
        if not isinstance(statement,ast.Expr) or not isinstance(statement.value,ast.Call): continue
        call=statement.value
        fn=call.func
        if not isinstance(fn,ast.Attribute): continue
        if any(k.arg!="exist_ok" or not isinstance(k.value,ast.Constant) or k.value.value is not True for k in call.keywords): continue
        if fn.attr in ("makedirs","mkdir") and isinstance(fn.value,ast.Name) and fn.value.id=="os" and len(call.args)==1:
            expr=call.args[0]
        elif fn.attr=="mkdir" and not call.args:
            expr=fn.value
        else: continue
        if sinks and os_directory(expr,True) in sinks:
            logs.add(os_directory(expr,True))
            creation_lines.append([call.lineno,os_directory(expr,True)])
            continue
        folder=literal_path(expr) or os_directory(expr)
        # Only idempotent, module-level directory creation. A second
        # project-level check must confirm an isolated parent namespace.
        if statement in tree.body and fn.attr=="makedirs" and call.keywords:
            candidate=os_directory(expr,max_parts=4)
            if candidate and not folder:
                empty_leaves.add(candidate)
                creation_lines.append([call.lineno,candidate])
        if not folder or len(folder)>240: continue
        base=folder.split("/")[:-1]
        source=path.split("/")[:-1]
        # A shared cache can sit below a directory containing the source,
        # with exactly one named, empty leaf. No arbitrary nested paths.
        shared=base and base[-1]=="cache" and base[:-1]==source[:len(base)-1]
        if base!=source and not shared: continue
        name=folder.split("/")[-1]
        if len(name)<=64 and name.isidentifier() and not name.startswith("__"):
            directories.add(folder)
            creation_lines.append([call.lineno,folder])
    # A caught import is optional only when this function returns a
    # fallback on failure. A lazy import or a handler that raises still counts.
    guarded_imports=set()
    for fn in ast.walk(tree):
        if not isinstance(fn,(ast.FunctionDef,ast.AsyncFunctionDef)): continue
        for index,node in enumerate(fn.body):
            if not isinstance(node,ast.Try) or node.finalbody or node.orelse or len(node.handlers)!=1: continue
            handler=node.handlers[0]
            if not isinstance(handler.type,ast.Name) or handler.type.id not in ("ImportError","ModuleNotFoundError","Exception"): continue
            # Only a literal return after pass or a diagnostic print is
            # conclusive. Never assume an arbitrary call can supply a fallback.
            exits=handler.body[:]
            if not isinstance(exits[-1],ast.Return): exits+=fn.body[index+1:index+2]
            if not isinstance(exits[-1],ast.Return) or not (exits[-1].value is None or isinstance(exits[-1].value,ast.Constant)): continue
            def diagnostic(stmt):
                if isinstance(stmt,ast.Pass): return True
                if not isinstance(stmt,ast.Expr) or not isinstance(stmt.value,ast.Call): return False
                f=stmt.value.func
                return isinstance(f,ast.Name) and f.id=="print" and not stmt.value.keywords and not any(
                    isinstance(n,(ast.Call,ast.Await,ast.Yield,ast.YieldFrom)) for a in stmt.value.args for n in ast.walk(a))
            if not all(diagnostic(stmt) for stmt in exits[:-1]): continue
            used={n.id for expr in exits for n in ast.walk(expr) if isinstance(n,ast.Name) and isinstance(n.ctx,ast.Load)}
            for n in node.body:
                if isinstance(n,(ast.ImportFrom,ast.Import)) and not any(a.name=="*" or (a.asname or a.name.split(".")[0]) in used for a in n.names):
                    guarded_imports.add(id(n))
    # An import beyond the package root raises ImportError. Only a matching
    # absolute re-import can resolve that layout ambiguity. Both branches
    # remain in the scan and the resolver still has to find a real file.
    retries=set()
    def imports_from(body,relative):
        pairs=[]
        for stmt in body:
            if not isinstance(stmt,ast.ImportFrom) or not stmt.module or bool(stmt.level)!=relative: return
            for a in stmt.names:
                if a.name=="*": return
                pairs.append((a.asname or a.name,stmt.module,a.name))
        if pairs and len({key for key,_,_ in pairs})==len(pairs): return sorted(pairs)
    for stmt in ast.walk(tree):
        if not isinstance(stmt,ast.Try) or stmt.orelse or stmt.finalbody or len(stmt.handlers)!=1: continue
        handler=stmt.handlers[0]
        if handler.name or not isinstance(handler.type,ast.Name) or handler.type.id!="ImportError": continue
        pairs=imports_from(stmt.body,True)
        if pairs and not ({"ImportError","__package__","*"} & stores.keys()) and pairs==imports_from(handler.body,False):
            retries.update(id(n) for n in stmt.body)
    direct={id(n) for n in tree.body}
    def scope(node,module):
        if module.split(".")[0] in getattr(sys,"stdlib_module_names",sys.builtin_module_names): return "stdlib"
        return "direct" if id(node) in direct else "conditional"
    for node in ast.walk(tree):
        if isinstance(node,ast.Import):
            refs.extend([0,n.name,[],scope(node,n.name),id(node) in guarded_imports] for n in node.names)
        if isinstance(node,ast.ImportFrom):
            ref=[node.level,node.module or "",[n.name for n in node.names],scope(node,node.module or ""),id(node) in guarded_imports]
            if id(node) in retries: ref.append("absolute")
            refs.append(ref)
    locations=creation_lines if len(creation_lines)<=72 and len(directories)<=64 and len(logs)<=8 and len(empty_leaves)<=64 else []
    # Only literal, unconditional writes at import time. Neither a read,
    # a dynamic path nor an append/update permits creating an output folder.
    writes=[]
    if "open" not in stores and "*" not in stores:
        for stmt in tree.body:
            if isinstance(stmt,ast.With):
                expressions=[item.context_expr for item in stmt.items]
            elif isinstance(stmt,(ast.Assign,ast.AnnAssign,ast.Expr)) and isinstance(stmt.value,ast.Call):
                expressions=[stmt.value]
            else: continue
            for expr in expressions:
                call=expr
                if not isinstance(call,ast.Call): continue
                # A file object passed to a writer, or open(...).write(...).
                args=[a for a in call.args if isinstance(a,ast.Call)]
                if isinstance(call.func,ast.Attribute) and call.func.attr=="write": args.append(call.func.value)
                for op in [call]+args:
                    if not (isinstance(op,ast.Call) and isinstance(op.func,ast.Name) and op.func.id=="open"): continue
                    if len(op.args) not in (1,2) or any(k.arg not in ("mode","encoding","newline") for k in op.keywords): continue
                    modes=op.args[1:]+[k.value for k in op.keywords if k.arg=="mode"]
                    if len(modes)!=1 or not isinstance(modes[0],ast.Constant) or modes[0].value not in ("w","wt","wb"): continue
                    name=op.args[0]
                    if not isinstance(name,ast.Constant) or not isinstance(name.value,str) or len(name.value)>240: continue
                    parts=name.value.split("/")
                    if not 2<=len(parts)<=5 or any(not p or not p.isascii() or p.startswith((".","__")) or
                        not all(c.isalnum() or c in "-_." for c in p) or p.endswith(".") for p in parts): continue
                    if any("." in p or len(p)>64 for p in parts[:-1]): continue
                    writes.append([op.lineno,"/".join(parts[:-1])])
    reader=argv_parser(tree.body)
    reads_argv=bool(reader)
    # A write-only diagnostic log can be opened before the target function.
    # Record only the literal parent. Never evaluate an expression, permit a
    # computed directory, or pass a flag value into a filesystem operation.
    if "logging" in path_modules and stores.get("logging")==1 and "*" not in stores:
        def simple_name(value):
            return isinstance(value,str) and 1<=len(value)<=128 and value[0]!="." and value[-1]!="." and all(
                c.isascii() and (c.isalnum() or c in "-_.") for c in value)
        defaults={}
        namespace=None
        if reader:
            scope,receiver,parsed,outer=reader[2]
            targets=outer.targets if isinstance(outer,ast.Assign) else [outer.target] if isinstance(outer,ast.AnnAssign) else []
            if (len(targets)==1 and isinstance(targets[0],ast.Name) and stores.get(targets[0].id)==1
                and stores.get(receiver)==1 and isinstance(parsed.value,ast.Call)
                and isinstance(parsed.value.func,ast.Attribute) and parsed.value.func.attr=="parse_args"):
                namespace=targets[0].id
            for statement in scope:
                if statement is parsed: break
                if not isinstance(statement,ast.Expr): continue
                n=statement.value
                if not (isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute) and n.func.attr=="add_argument"
                    and isinstance(n.func.value,ast.Name) and n.func.value.id==receiver
                    and len(n.args)==1 and isinstance(n.args[0],ast.Constant) and isinstance(n.args[0].value,str)
                    and n.args[0].value.startswith("--")): continue
                key=n.args[0].value[2:].replace("-","_")
                args={k.arg:k.value for k in n.keywords}
                value=args.get("default")
                scalar="type" not in args or isinstance(args["type"],ast.Name) and args["type"].id=="str" and "str" not in stores
                ok=set(args).issubset({"default","type","help"}) and scalar and isinstance(value,ast.Constant) and simple_name(value.value)
                defaults[key]=ok and key not in defaults
        for stmt in tree.body:
            if not isinstance(stmt,ast.Expr) or not isinstance(stmt.value,ast.Call): continue
            op=stmt.value
            fn=op.func
            if not (isinstance(fn,ast.Attribute) and isinstance(fn.value,ast.Name) and fn.value.id=="logging"
                and fn.attr=="basicConfig" and not op.args and all(k.arg for k in op.keywords)): continue
            args={k.arg:k.value for k in op.keywords}
            mode=args.get("filemode")
            if not isinstance(mode,ast.Constant) or mode.value!="w": continue
            filename=args.get("filename")
            segments=filename.values if isinstance(filename,ast.JoinedStr) else [filename]
            name=""
            for term in segments:
                if isinstance(term,ast.Constant) and isinstance(term.value,str):
                    name+=term.value
                elif (isinstance(term,ast.FormattedValue) and term.conversion==-1 and term.format_spec is None
                    and isinstance(term.value,ast.Attribute) and isinstance(term.value.value,ast.Name)
                    and term.value.value.id==namespace and stmt.lineno>outer.lineno and defaults.get(term.value.attr)):
                    name+="?"
                else: break
            else:
                parts=name.removeprefix("./").split("/")
                if (2<=len(parts)<=5 and len(name)<=240 and parts[-1].endswith((".log",".txt"))
                    and simple_name(parts[-1].replace("?","x"))
                    and all(len(p)<=64 and simple_name(p) and "." not in p and not p.startswith("__") for p in parts[:-1])):
                    writes.append([op.lineno,"/".join(parts[:-1])])
    definitions=[]
    if sys.argv[2]=="module-definitions" and "*" not in stores and "__getattr__" not in stores:
        for node in tree.body:
            if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):
                names=[node.name]
            elif isinstance(node,(ast.Assign,ast.AnnAssign)) and node.value is not None:
                targets=node.targets if isinstance(node,ast.Assign) else [node.target]
                names=[item.id for item in targets if isinstance(item,ast.Name)]
            else: continue
            definitions.extend(n for n in names if n.isascii() and len(n)<=120 and stores.get(n)==1)
    out.append([path,refs if len(refs)<=256 and len(scripts)<=64 else None,roots,sorted(scripts)[:64],sorted(directories) if len(directories)<=64 else [],sorted(tables) if len(tables)<=8 else [],sorted(logs) if len(logs)<=8 else [],locations,sorted(empty_leaves) if len(empty_leaves)<=64 else [],reads_argv,writes if len(writes)<=32 else [],parent_search,sorted(versions) if len(versions)<=2 else [],recursive_mkdir if len(recursive_mkdir)<=64 else [],repository_first,definitions if len(definitions)<=256 else []])
print(json.dumps(out))
`
// Declaration ownership is a navigation hint, never a call graph. Skip
// overloaded names and do not count imports, docstrings or nested definitions
// as calls executed by the selected function.
const scopeScan=String.raw`
import ast,json,sys
from collections import Counter
out={}
remaining=2*1024*1024-64
functions=(ast.FunctionDef,ast.AsyncFunctionDef)
for digest,text in json.load(open(sys.argv[1],encoding='utf-8')).items():
    try:
        tree=ast.parse(text)
    except (ValueError,SyntaxError,RecursionError):
        continue
    methods={}
    repeated=set()
    owners=Counter(node.name for node in tree.body if isinstance(node,functions+(ast.ClassDef,)))
    for node in tree.body:
        if isinstance(node,functions+(ast.ClassDef,)) and owners[node.name]!=1: continue
        group=[(node.name+'.'+fn.name,fn) for fn in node.body if isinstance(fn,functions)] if isinstance(node,ast.ClassDef) else (
            [(node.name,node)] if isinstance(node,functions) else [])
        for name,fn in group:
            if name in methods: repeated.add(name)
            methods[name]=fn
    for name in repeated: methods.pop(name)
    if len(methods)<2: continue
    rows=[]
    for name,fn in methods.items():
        owner=name.rpartition('.')[0]
        args=fn.args.posonlyargs+fn.args.args
        receiver=args[0].arg if owner and args else None
        calls=set()
        pending=list(fn.body)
        while pending:
            part=pending.pop()
            if isinstance(part,functions+(ast.Lambda,ast.ClassDef)): continue
            pending.extend(ast.iter_child_nodes(part))
            if not isinstance(part,ast.Call): continue
            callee=part.func
            match=callee.id if isinstance(callee,ast.Name) else None
            if owner and isinstance(callee,ast.Attribute) and isinstance(callee.value,ast.Name) and callee.value.id==receiver:
                match=owner+'.'+callee.attr
            if match!=name and match in methods: calls.add(match)
        rows.append([name,fn.lineno,fn.end_lineno,sorted(calls)])
    # Hints are optional. A file with an oversized list of symbols must
    # not truncate the scanner response or change the available commands.
    size=len(json.dumps(rows))+len(digest)+8
    if size<=remaining:
        out[digest]=rows
        remaining-=size
print(json.dumps(out))
`

export interface PythonFunctionScope {name:string; first:number; last:number; callNames:string[]}
export async function pythonFunctionScopes(sources:Iterable<string>):Promise<Map<string,PythonFunctionScope[]>> {
  const scopes=new Map<string,PythonFunctionScope[]>()
  const seen=new Set<string>()
  let batch:Record<string,string>={},bytes=0
  async function inspect() {
    if(!bytes)return
    const raw=object(await readPythonAst(scopeScan,batch))
    for(const [key,rows] of Object.entries(raw)){
      assert(Object.hasOwn(batch,key)&&Array.isArray(rows),'unknown function source')
      const lines=batch[key]!.split(/\r\n?|\n/).length
      const names=new Set<string>()
      const parsed=rows.map(row=>{
        assert(Array.isArray(row)&&row.length===4,'invalid function span')
        const [name,first,last,callNames]=row
        assert(typeof name==='string'&&name.length>0&&!names.has(name)&&Number.isSafeInteger(first)&&Number.isSafeInteger(last)&&
          first>0&&last>=first&&last<=lines&&Array.isArray(callNames)&&callNames.every(n=>typeof n==='string'),'invalid function span')
        names.add(name)
        return {name,first,last,callNames} as PythonFunctionScope
      })
      assert(parsed.every(row=>row.callNames.every(name=>names.has(name))),'unknown call target')
      scopes.set(key,parsed)
    }
    batch={};bytes=0
  }
  for(const text of sources){
    const size=Buffer.byteLength(text)
    if(!size||size>maxPythonBytes)continue
    const key=intakeHash(text)
    if(seen.has(key))continue
    seen.add(key)
    if(bytes+size>maxPythonBytes)await inspect()
    batch[key]=text
    bytes+=size
  }
  await inspect()
  return scopes
}

export type ImportRef=[number,string,string[],'direct'|'conditional'|'stdlib',boolean,'absolute'?]
export type ImportScan={definitions?:string[]; repositoryFirst?:true; parentSearch?:true; refs:ImportRef[]; roots:string[]; scripts:string[]; directories:string[]; tables?:string[]; versions?:string[]; logs?:string[]; creationLines?:[number,string][]; emptyLeaves?:string[]; readsArguments?:true; outputLines?:[number,string][]; recursiveMkdir?:[number,string][]}
export async function importRefs(files:Record<string,string>,withDefinitions=false) {
  const rows=await readPythonAst(imports,files,withDefinitions?'module-definitions':'entrypoints')
  assert(Array.isArray(rows) && rows.length===Object.keys(files).length,'invalid Python import list')
  const results=new Map<string,ImportScan|null>()
  for (const row of rows) {
    assert(Array.isArray(row) && typeof row[0]==='string' && Object.hasOwn(files,row[0]) && !results.has(row[0]))
    const refs=row[1]
    assert(refs===null || Array.isArray(refs) && refs.length<=256 && refs.every(r=>Array.isArray(r) &&
      Number.isSafeInteger(r[0]) && r[0]>=0 && typeof r[1]==='string' && Array.isArray(r[2]) &&
      r[2].every(n=>typeof n==='string') && ['direct','conditional','stdlib'].includes(r[3]) && typeof r[4]==='boolean' &&
      (r.length===5 || r.length===6 && r[5]==='absolute' && r[0]>0 && r[1]!=='')),'invalid Python imports')
    const roots=row[2] ?? []
    assert(Array.isArray(roots) && roots.length<=4 && roots.every(r=>typeof r==='string' && safeRepoPath(r)),
      'invalid Python import roots')
    const scripts=row[3] ?? []
    assert(Array.isArray(scripts) && scripts.length<=64 && scripts.every(s=>typeof s==='string' && safeRepoPath(s) && s.endsWith('.py')),
      'invalid Python script references')
    const directories=row[4] ?? []
    assert(Array.isArray(directories) && directories.length<=64 && directories.every(d=>typeof d==='string' && safeRepoPath(d)),
      'invalid Python directory references')
    const tables=row[5] ?? []
    assert(Array.isArray(tables) && tables.length<=8 && tables.every(t=>typeof t==='string' && safeRepoPath(t) && t.endsWith('.json')),
      'invalid Python lookup paths')
    const logs=row[6] ?? []
    assert(Array.isArray(logs) && logs.length<=8 && logs.every(d=>typeof d==='string' && safeRepoPath(d)),
      'invalid Python logging directories')
    const creationLines=row[7] ?? []
    const emptyLeaves=row[8] ?? []
    assert(refs===null || typeof row[9]==='boolean','invalid Python argument scan')
    assert(Array.isArray(emptyLeaves) && emptyLeaves.length<=64 && emptyLeaves.every(d=>typeof d==='string' && safeRepoPath(d)),
      'invalid nested directory references')
    assert(Array.isArray(creationLines) && creationLines.length<=72 &&
      creationLines.every(pair=>Array.isArray(pair) && pair.length===2 && Number.isSafeInteger(pair[0]) &&
        pair[0]>0 && (logs.includes(pair[1]) || directories.includes(pair[1]) || emptyLeaves.includes(pair[1]))),'invalid Python directory locations')
    assert(row[11]===undefined || typeof row[11]==='boolean','invalid Python parent search hint')
    assert(row[14]===undefined || typeof row[14]==='boolean','invalid Python repository search hint')
    const definitions=row[15]??[]
    assert(Array.isArray(definitions) && definitions.length<=256 && new Set(definitions).size===definitions.length &&
      definitions.every(n=>typeof n==='string'&&/^[a-zA-Z_]\w{0,119}$/.test(n)),'invalid Python definitions')
    const outputLines=row[10] ?? []
    assert(Array.isArray(outputLines) && outputLines.length<=32 && outputLines.every(pair=>Array.isArray(pair) &&
      pair.length===2 && Number.isSafeInteger(pair[0]) && pair[0]>0 && typeof pair[1]==='string' && safeRepoPath(pair[1])),
      'invalid Python import outputs')
    const versions=row[12] ?? []
    assert(Array.isArray(versions) && versions.length<=2 && versions.every(p=>typeof p==='string' && safeRepoPath(p) &&
      /(?:^|\/)(?:version|VERSION)(?:\.txt)?$/.test(p)),'invalid Python version files')
    const recursive=row[13]??[]
    assert(Array.isArray(recursive)&&recursive.length<=64&&recursive.every(pair=>Array.isArray(pair)&&pair.length===2&&
      Number.isSafeInteger(pair[0])&&pair[0]>0&&typeof pair[1]==='string'&&safeRepoPath(pair[1])),
      'invalid Python recursive directory declaration')
    results.set(row[0],refs ? {refs,roots,scripts,directories,...(tables.length?{tables}:{}),...(versions.length?{versions}:{}),...(logs.length?{logs}:{}),
      ...(recursive.length?{recursiveMkdir:recursive}:{}),
      ...(row[14]?{repositoryFirst:true as const}:{}),
      ...(withDefinitions?{definitions}:{}),
      ...(row[11]?{parentSearch:true as const}:{}),...(outputLines.length?{outputLines}:{}),
      ...(creationLines.length?{creationLines}:{}),...(emptyLeaves.length?{emptyLeaves}:{}),...(row[9]?{readsArguments:true as const}:{})} : null)
  }
  return results
}

// An adapter command has its own deterministic name, never an invented upstream bin.
export function pythonBin(repository:string, directory:string, entry:Pick<PythonEntry,'path'|'name'>) {
  const base=(entry.name ?? entry.path.split('/').at(-1)!.slice(0,-3)).toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,42)
  return 'py-'+base+'-'+snapshotDigest([repository.toLowerCase(),directory,entry.path,entry.name]).slice(0,12)
}
export function validatePythonProbe(probe:GitHubRepoProbe) {
  if (probe.pythonFile!==undefined) assert(typeof probe.pythonFile==='string' && safeRepoPath(probe.pythonFile) &&
    probe.pythonFile.endsWith('.py') && !probe.pythonFile.includes('/'),'invalid Python file')
  if (probe.pythonScanIssue!==undefined) assert(typeof probe.pythonScanIssue==='string' && probe.pythonScanIssue.length<=500)
  const scan=probe.pythonScan
  if (scan) {
    const fields=['eligibleFiles','scannedFiles','skippedFiles','discovered','frozen','modelBatches','failedBatches'] as const
    object(scan,fields)
    assert(fields.every(k=>Number.isSafeInteger(scan[k]) && scan[k]>=0) &&
      scan.eligibleFiles===scan.scannedFiles+scan.skippedFiles && scan.frozen<=scan.discovered &&
      scan.failedBatches<=scan.modelBatches,'invalid Python scan coverage')
  }
  const index=probe.pythonIndex
  if(index){
    object(index,['entries','skipped'])
    assert(probe.revision && scan && Array.isArray(index.entries) && Array.isArray(index.skipped) &&
      index.entries.length===scan.discovered && index.skipped.length===scan.skippedFiles,'invalid complete Python index')
    const commands=new Set<string>(),skipped=new Set<string>()
    for(const row of index.skipped){
      object(row,['path','reason'])
      assert(typeof row.path==='string' && safeRepoPath(row.path) && row.path.endsWith('.py') &&
        (!probe.pythonFile || row.path===probe.pythonFile) && !skipped.has(row.path) &&
        ['source-unavailable','source-too-large','invalid-python'].includes(row.reason),'invalid skipped Python file')
      skipped.add(row.path)
    }
    for(const row of index.entries){
      object(row,['path','name','command','sha256','selected','frozen','deferred','inputCalls'])
      if(row.inputCalls!==undefined){
        assert(typeof row.name==='string','Python script cannot declare parameter calls')
        validateInputCalls(row.inputCalls)
      }
      assert(typeof row.path==='string' && safeRepoPath(row.path) && row.path.endsWith('.py') && !skipped.has(row.path) &&
        (!probe.pythonFile || row.path===probe.pythonFile) && validName(row.name,typeof row.name==='string'&&row.name.includes('.')) &&
        typeof row.sha256==='string' && /^[a-f0-9]{64}$/.test(row.sha256) && typeof row.selected==='boolean' && typeof row.frozen==='boolean' &&
        row.command===pythonBin(probe.repository,probe.subdirectory,row) && !commands.has(row.command) &&
        (row.frozen ? row.selected && row.deferred===undefined : row.selected
          ? ['source-budget','source-unavailable','project-budget','project-unavailable'].includes(row.deferred!)
          : row.deferred===undefined),'invalid indexed Python entry')
      commands.add(row.command)
    }
    assert(index.entries.filter(row=>row.frozen).length===scan.frozen,'frozen Python index count changed')
  }
  const entries=probe.pythonEntries
  if (entries===undefined) {
    assert(!index || scan!.frozen===0,'frozen Python entries are missing')
    return
  }
  assert(probe.revision && Array.isArray(entries),'invalid frozen Python entries')
  const ids=new Set<string>()
  const frozen=index?new Map(index.entries.filter(row=>row.frozen).map(row=>[row.command,row])):undefined
  for (const e of entries) {
    assert(e && typeof e.path==='string' && safeRepoPath(e.path) && e.path.endsWith('.py') &&
      (!probe.pythonFile || e.path===probe.pythonFile) && Object.hasOwn(probe.samples,e.path) &&
      Buffer.byteLength(probe.samples[e.path]!)<=maxPythonBytes && probe.reads[e.path]===e.sha256 &&
      typeof e.signature==='string' && e.signature.length>0 && probe.samples[e.path]!.includes(e.signature) &&
      validName(e.name,!!e.method) && (!e.method || ['static','instance','class'].includes(e.method.kind) &&
        typeof e.method.constructorSignature==='string' && probe.samples[e.path]!.includes(e.method.constructorSignature) &&
        Array.isArray(e.method.constructorParameters) && e.method.constructorParameters.length<=32 &&
        (!e.method.constructorParameters.length || e.method.kind==='instance' && e.method.constructorSignature.length>0)) &&
      typeof e.description==='string' && typeof e.returns==='string' && Array.isArray(e.parameters) &&
      e.parameters.length<=32 && [...e.parameters,...e.method?.constructorParameters ?? []].every(p=>p && typeof p.name==='string' && /^[a-zA-Z_]\w*$/.test(p.name) &&
        typeof p.required==='boolean' && typeof p.annotation==='string'),'invalid frozen Python entry')
    validateResultModel(e)
    validateTypeImports(e)
    const id=pythonBin(probe.repository,probe.subdirectory,e)
    assert(!ids.has(id),'duplicate Python command')
    if(frozen)assert(frozen.get(id)?.sha256===e.sha256,'frozen Python command differs from complete index')
    const calls=frozen?.get(id)?.inputCalls
    if(calls)validateInputCalls(calls,e)
    ids.add(id)
  }
  if(index)assert(entries.length===scan!.frozen,'frozen Python index count changed')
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
  // Installed environments sometimes appear in a committed tree under an
  // arbitrary directory name. Their package files are dependencies rather
  // than upstream entry points. Explicit pinned-file intake still uses its
  // own normal source checks.
  const environmentRoots=items.flatMap(row=>
    row?.type==='blob'&&['100644','100755'].includes(row.mode)&&typeof row.path==='string'&&
    safeRepoPath(row.path)&&/(?:^|\/)pyvenv\.cfg$/i.test(row.path)?
      [row.path.slice(0,row.path.lastIndexOf('/')+1)]:[])
  return [...new Set(items.flatMap(i=>{
    if (i?.type!=='blob' || !['100644','100755'].includes(i.mode) || typeof i.path!=='string' || !i.path.startsWith(prefix)) return []
    if (/(?:^|\/)(?:site-packages|dist-packages)\//i.test(i.path) ||
        environmentRoots.some(root=>i.path.startsWith(root)))return []
    const path:string=i.path.slice(prefix.length)
    if (!safeRepoPath(path) || !path.endsWith('.py') || /(^|\/)(\.|_|tests?\/|examples?\/|docs?\/|venv\/|test_|setup\.py$|conftest\.py$)/.test(path)) return []
    return [path]
  }))].sort()
}

// LOCKED: false
import {nestedModelCacheFailure,pythonStartupLocation,pythonStartupCondition,startupMessages,startupServiceRef} from './python-startup.js'
import {missingPathArgument} from '../../core/installer/runtime/python-resolution.js'
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join,posix} from 'node:path'
import {assertIntakePath, intakeHash, readIntakeFile} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {pythonDiagnostic,pythonGrant,pythonProbeEnvironment,runPythonProbe} from './python-grants.js'
import type {UserEntry} from '../../core/catalog/user-inventory.js'
import type {InstallOptions, InstallPlan} from '../../core/installer/engine/types.js'
import {beginStartupCheck, completeStartupCheck, dshHome} from '../../core/installer/engine/shared.js'
import {parseUnambiguousJson} from '../metaharness/manifest.js'
import {importRefs, inspectInputDataset, inspectPythonFiles, startupGroups, settingsFieldRefs, pythonBin, pythonArgumentAdapters, readPythonArgumentAdapters, type PythonArgumentAdapter, type PythonEntry} from './paper2plugin/python-entries.js'
import {resultModelConversion,validateResultModel} from './paper2plugin/python-result-model.js'
import {nativeConversions,frameResultConversion,returnsRecords} from './paper2plugin/python-json-types.js'
import {priorDataset,readInputDataset,type InputDataset} from './paper2plugin/python-input-data.js'
import {assertShareableSource} from './paper2plugin/github-snapshot.js'
import {startupConfigEvidence, startupConfigGuidance, inputBindingEvidence} from './paper2plugin/python-entries.js'
import {checkPythonProject, importBindingGuidance, localImportEvidence, pythonImportGuidance, relatedGuardGuidance, singleFileProject, startupGuardContext, type PythonProject} from './paper2plugin/python-project.js'
import {functionBlockCheck,functionPrefixCheck} from './paper2plugin/python-function-prefix.js'
import {importSelectionCheck} from './paper2plugin/python-import-selection.js'
import {importVersionConflict, WheelDependencyConflict, preparePythonWheels, restoreRecordedWheels, wheelInterpreter, wheelMinor, wheelLock, installedWheelLock, wheelHashes, wheelRelease} from './python-wheels.js'
import {pythonHost} from './python-check-base.js'
import {safeRepoPath} from './paper2plugin/repo-manifests.js'

interface PythonSpec {repository:string; revision:string; directory:string; bin:string; python:PythonEntry; project?:PythonProject; argumentAdapters?:PythonArgumentAdapter[];inputDataset?:InputDataset}
export interface GeneratedPythonArtifact {
  entryId:string; entryVersion:string; spec:PythonSpec; source:string; modules?:Record<string,string>; digest:string
}

const selectedImport=importSelectionCheck+String.raw`_log_dirs=frozenset()
_selection=project["importSelection"]
_texts={path:(original/path).read_bytes().decode("utf-8") for path in files}
if any(hashlib.sha256(text.encode("utf-8")).hexdigest()!=files[path] for path,text in _texts.items()):
    raise SystemExit("Python import selection source changed")
_derived=_import_selection(_texts,_selection["caller"],_selection["provider"],_selection["module"],_selection["line"])
if not _derived or _derived[0]!=_selection:
    raise SystemExit("unverified Python import selection")
`
const selectedCopy=String.raw`    if path==_selection["caller"]:
        data=_derived[1].encode("utf-8")
        files[path]=_selection["sha256"]
`

// Keep the installed tree read-only. Apply an approved import selection
// only in a private copy and audit every file again before disposal.
const temporaryModules=(selection:boolean)=>String.raw`original=base
base=pathlib.Path(_invocation_root)/"modules"
${selection?selectedImport:'_log_dirs=frozenset(project["startupLogDirectories"])\n'}_known_dirs=set(parents)
for directory in _log_dirs:
    leaf=pathlib.PurePosixPath(directory)
    _known_dirs.add(leaf)
    _known_dirs.update(leaf.parents)
for directory in _known_dirs:
    (base/directory).mkdir(parents=True,exist_ok=True)
for path,digest in files.items():
    data=(original/path).read_bytes()
    if hashlib.sha256(data).hexdigest()!=digest:
        raise SystemExit("reviewed Python module changed: "+path)
${selection?selectedCopy:''}    with (base/path).open("xb") as handle: handle.write(data)
    (base/path).chmod(0o400)
for directory in _known_dirs:
    if directory.as_posix() not in _log_dirs: (base/directory).chmod(0o500)
def _audit_snapshot():
    for directory in _known_dirs:
        folder=base/directory
        if folder.is_symlink() or not folder.is_dir():
            raise SystemExit("invalid temporary module directory")
        for child in folder.iterdir():
            rel=child.relative_to(base)
            if child.is_symlink(): raise SystemExit("unexpected temporary module link")
            if rel in _known_dirs: continue
            if not child.is_file(): raise SystemExit("unexpected temporary filesystem entry")
            if rel.as_posix() in files: continue
            if directory.as_posix() not in _log_dirs or child.suffix not in (".txt",".log"):
                raise SystemExit("unexpected Python startup output")
    for path,digest in files.items():
        if hashlib.sha256((base/path).read_bytes()).hexdigest()!=digest:
            raise SystemExit("temporary Python module changed: "+path)
_after_call.callback(_audit_snapshot)
`

// The only executable input is the exact reviewed source. Never interpolate task
// strings into a shell or select a module/function from invocation arguments.
// Re-inspect the pinned file before loading it. The boundary is never supplied
// by a caller or selected from an error message at execution time.
const prefixLoader=(block:boolean)=>String.raw`boundary=project["functionPrefix"]
text=source.read_bytes().decode("utf-8")
if ${block?'_function_block':'_function_prefix'}(text,spec["name"],boundary["inputLine"]) != boundary:
    raise SystemExit("unverified Python function boundary")
${block?String.raw`offset=boundary["importLine"]-1
prefix='\n'*offset+'\n'.join(text.split('\n')[offset:boundary["lastLine"]])+'\n'`:
String.raw`prefix='\n'.join(text.split('\n')[:boundary["lastLine"]])+'\n'`}
def load_entry(name):
    namespace={"__name__":name,"__file__":str(source),"__package__":module.rpartition(".")[0]}
    exec(compile(prefix,str(source),"exec",dont_inherit=True),namespace)
    return namespace
`
const packageLoader=(project:PythonProject,selected:string|null)=>String.raw`import importlib.util
base = pathlib.Path(__file__).with_name("modules")
files = {item["path"]:item["sha256"] for item in project["files"]}
parents = {parent for name in files for parent in pathlib.PurePosixPath(name).parents}
${project.startupDirectories?.length?`# The reviewed installer creates only these empty leaves. Walk their
# parents too so unexpected contents and links fail on every invocation.
for name in project["startupDirectories"]:
    leaf=pathlib.PurePosixPath(name)
    parents.add(leaf)
    parents.update(leaf.parents)
`:''}def check_tree(folder):
    if folder.is_symlink() or not folder.is_dir(): raise SystemExit("invalid Python module directory")
    for child in folder.iterdir():
        rel=child.relative_to(base)
        if child.is_symlink(): raise SystemExit("unexpected Python module link")
        if rel in parents: check_tree(child)
        elif rel.as_posix() not in files or not child.is_file(): raise SystemExit("unexpected Python module")
check_tree(base)
${project.startupDirectories?.length?`for name in project["startupDirectories"]:
    if not (base/name).is_dir(): raise SystemExit("missing Python startup directory")
`:''}for path,digest in files.items():
    if hashlib.sha256((base/path).read_bytes()).hexdigest()!=digest:
        raise SystemExit("reviewed Python module changed: "+path)
${project.startupLogDirectories?.length||project.importSelection?temporaryModules(!!project.importSelection):''}${project.functionPrefix?.name===selected?(project.functionPrefix.importLine?functionBlockCheck:functionPrefixCheck):''}source=base/project["entry"]
root=base/project["root"]
sys.path.insert(0,str(root))
if source.parent!=root and not (source.parent/"__init__.py").is_file():
    sys.path.insert(1,str(source.parent))
${project.srcRoot ? 'sys.path.insert(2,str(base/project["srcRoot"]))\n' : ''}module=".".join(source.relative_to(root).with_suffix("").parts)
${project.functionPrefix?.name===selected?prefixLoader(Boolean(project.functionPrefix.importLine)):String.raw`def load_entry(name):
    resolved=importlib.util.find_spec(module)
    if resolved is None or resolved.origin!=str(source):
        raise SystemExit("Python entry did not resolve to reviewed source")
    return runpy.run_module(module,run_name=name,alter_sys=True)
`}`

// A loose script directory is also on sys.path. A module there may mask
// the first namespace of its own dotted name. Execute that script by its
// already verified path, preserving normal package loading in other cases.
function shadowsNamespace(project:PythonProject) {
  const prefix=project.root ? project.root+'/' : ''
  const parts=project.entry.slice(prefix.length).split('/')
  if (parts.length<2) return false
  const dir=project.entry.slice(0,project.entry.lastIndexOf('/')+1)
  const paths=new Set(project.files.map(f=>f.path))
  const top=parts[0]!
  return !paths.has(dir+'__init__.py') && !paths.has(prefix+top+'/__init__.py') &&
    (paths.has(dir+top+'.py') || paths.has(dir+top+'/__init__.py'))
}

// Keep incidental module-level writes out of both the installation and the
// caller's working directory. The actual function runs in its normal cwd.
const importWorkspace=String.raw`import os, tempfile
@contextlib.contextmanager
def _import_workspace():
    previous=os.getcwd()
    with tempfile.TemporaryDirectory(prefix="paper-import-") as root:
        for name in project["importOutputDirectories"]:
            (pathlib.Path(root)/name).mkdir(parents=True,exist_ok=True)
        os.chdir(root)
        try:
            yield
        finally:
            os.chdir(previous)
`

function launcher(spec:PythonSpec) {
  // The reviewed manifest opts into this conversion. The bytes of older
  // launchers (and their install identities) must remain unchanged.
  const adapters=readPythonArgumentAdapters(spec.python,spec.argumentAdapters)
  const native=spec.python.typeImports
  const records=returnsRecords(spec.python)
  const checkedScalars=spec.python.parameters.some(p=>['int','float','bool'].includes(p.annotation))?String.raw`
            annotation = p["annotation"]
            if annotation in ("int", "float", "bool"):
                value = args[p["name"]]
                valid = type(value) is {"int":int, "float":float, "bool":bool}[annotation]
                if annotation == "float" and type(value) is int: valid = True
                if not valid or type(value) is int and abs(value)>9007199254740991 or type(value) is float and not -float("inf")<value<float("inf"):
                    raise ValueError(p["name"]+" requires a JSON "+annotation)
                continue`:''
  const nested=spec.inputDataset?.fields
  const convertFields=nested?String.raw`
        def checked_cell(value, typ):
            return type(value) is {"int": int, "bool": bool, "str": str}[typ] and (typ != "int" or abs(value)<=9007199254740991)
        for field in json.loads(${JSON.stringify(JSON.stringify(nested))}):
            obj, key = args[field["argument"]], field["key"]
            label = field["argument"]+"."+key
            if key not in obj: raise ValueError(label+" is required")
            if obj[key] is None and field["nullable"]: continue
            kinds = field["elements"]
            if type(obj[key]) is not list: raise ValueError(label+" requires a JSON array")
            converted = []
            for cell in obj[key]:
                cells = [cell] if len(kinds)==1 else cell
                if type(cells) is not list or len(cells)!=len(kinds) or not all(checked_cell(v,t) for v,t in zip(cells,kinds)):
                    raise ValueError(label+" has invalid elements")
                converted.append(cell if len(kinds)==1 else tuple(cells))
            obj[key] = {"set": set, "frozenset": frozenset}[field["collection"]](converted)`:''
  const requiredData=spec.inputDataset?String.raw`
        for p in spec["parameters"]:${checkedScalars}
            shape = dict if p["annotation"].startswith("dict[") else list
            if type(args[p["name"]]) is not shape:
                raise ValueError(p["name"]+" requires a dataset supplied as a JSON "+("object" if shape is dict else "array"))${convertFields}`:''
  const shapes=nested?.map(f=>f.argument+'.'+f.key+' as '+(f.elements.length===1?f.elements[0]+'[]':
    '['+f.elements.join(', ')+'][]')+(f.nullable?' or null':''))
  const help=spec.inputDataset?' Supply '+spec.inputDataset.name+' in '+spec.inputDataset.arguments.join(', ')+'.'+
    (shapes?' Use '+shapes.join(', ')+'.':''):!native?'':[
      ...(adapters??[]).flatMap(a=>'nativeType' in a?[' '+a.path+(a.nativeType==='pathlib.Path'?
        ' needs an existing relative path under the working directory.':' needs a nonempty array of records with identical columns.')]:[]),
      ...(records?[' Returns an array of records.']:[])].join('')
  const adapt=adapters?String.raw`
        for adapter in json.loads(${JSON.stringify(JSON.stringify(adapters))}):
            path = adapter["path"]
            name = path.split("/")[-1]
            values = ${spec.python.method?.kind==='instance'?'init if path.startswith("init/") else args':'args'}
            if name not in values:
                continue
            ${native?String.raw`if "nativeType" in adapter:
                target = ${spec.python.method?.kind==='instance'?'owner.__init__ if path.startswith("init/") else func':'func'}
                values[name]=convert_native(values[name],target,name,adapter["nativeType"])
                continue
            `:''}collection, element = adapter["collection"], adapter["element"]
            target = ${spec.python.method?.kind==='instance'?'owner.__init__ if path.startswith("init/") else func':'func'}
            collection_type = {"set": set, "frozenset": frozenset}[collection]
            element_type = {"str": str, "int": int, "bool": bool}[element]
            scope = getattr(target, "__globals__", {})
            if scope.get(collection, collection_type) is not collection_type or scope.get(element, element_type) is not element_type:
                raise ValueError(path+" shadows a built-in collection or element type")
            items = values[name]
            if type(items) is not list or any(type(x) is not element_type or (element == "int" and abs(x) > 9007199254740991) for x in items):
                raise ValueError(path+" requires a JSON array of "+element+" values for "+collection+"["+element+"]")
            values[name] = collection_type(items)`:''
  const module=spec.project && (spec.python.name!==null || !shadowsNamespace(spec.project))
  const load=module?'load_entry(':'runpy.run_path(str(source),run_name='
  const verify=spec.project?packageLoader(spec.project,spec.python.name):String.raw`source = pathlib.Path(__file__).with_name("source.py")
if hashlib.sha256(source.read_bytes()).hexdigest() != spec["sha256"]:
    raise SystemExit("reviewed Python source changed")
`
  const method=spec.python.method
  // A dependency which calls argparse at import must see only its own
  // defaults. Keep the caller arguments private to the function adapter.
  // Script entry points still receive their native command line.
  const isolate=spec.python.name!==null && !!spec.project?.importArgumentReaders?.length
  const temporary=spec.python.name!==null && !!spec.project?.importOutputDirectories?.length
  const instance=method?.kind==='instance'
  const initialize=method ? String.raw`namespace = ${load}"__paper_component__")
        class_name, method_name = spec["name"].split(".")
        owner = namespace.get(class_name)
        if not inspect.isclass(owner):
            raise SystemExit("reviewed class missing")
        descriptor = vars(owner).get(method_name)
        kind = spec["method"]["kind"]
        if kind == "static" and type(descriptor) is not staticmethod or kind == "class" and type(descriptor) is not classmethod or kind == "instance" and not inspect.isfunction(descriptor):
            raise SystemExit("reviewed method changed")
        func = getattr(owner,method_name)
    if inspect.iscoroutinefunction(func) or inspect.isgeneratorfunction(func):
        raise SystemExit("expected synchronous method")
    signature = inspect.signature(func)${instance ? String.raw`
    signature = signature.replace(parameters=list(signature.parameters.values())[1:])
    constructor = inspect.signature(owner)
    if [(p.name,p.default is inspect.Parameter.empty) for p in constructor.parameters.values()] != [(p["name"],p["required"]) for p in spec["method"]["constructorParameters"]]:
        raise SystemExit("reviewed constructor signature changed")` : ''}` : String.raw`func = ${load}"__paper_component__").get(spec["name"])
    if not inspect.isfunction(func) or inspect.iscoroutinefunction(func) or inspect.isgeneratorfunction(func):
        raise SystemExit("missing synchronous function")
    signature = inspect.signature(func)`
  const body=String.raw`# LOCKED: false
import argparse, contextlib, hashlib, inspect, json, pathlib, runpy, sys
${native?'_call_root=pathlib.Path.cwd()\n':''}${temporary?importWorkspace:''}${verify}if spec["name"] is None:
    ${load}"__main__")
else:
    ${isolate?'_adapter_args = sys.argv[1:]\n    sys.argv = sys.argv[:1]\n    ':''}with contextlib.redirect_stdout(sys.stderr)${temporary?', _import_workspace()':''}:
        ${initialize}
    declared = [(p.name,p.default is inspect.Parameter.empty) for p in signature.parameters.values()]
    if declared != [(p["name"],p["required"]) for p in spec["parameters"]]:
        raise SystemExit("reviewed function signature changed")
    def fields(pairs):
        if len(dict(pairs)) != len(pairs): raise ValueError("duplicate JSON key")
        return dict(pairs)
    def invalid(value): raise ValueError("non-finite number")${native?nativeConversions:''}
    parser = argparse.ArgumentParser(prog=command, description=spec["name"]+str(signature)${instance?'+" init"+str(constructor)+" JSON: {init: {...}, args: {...}}"':''})
    parser.add_argument("--json", required=True, help=${JSON.stringify('JSON object of named arguments, or - for stdin'+help)})
    raw = parser.parse_args(${isolate?'_adapter_args':''}).json
    if raw == "-": raw = sys.stdin.read(1048577)
    if len(raw)>1048576: parser.error("input exceeds 1 MiB")
    try:
        args=json.loads(raw,object_pairs_hook=fields,parse_constant=invalid)
        if not isinstance(args,dict): raise ValueError("expected JSON object")
        ${instance ? String.raw`if set(args)-{"init","args"} or not isinstance(args.get("args"),dict) or not isinstance(args.get("init",{}),dict):
            parser.error("expected init and args objects")
        init,args=args.get("init",{}),args["args"]
        constructor.bind(**init)
        ` : ''}signature.bind(**args)${requiredData}${adapt}
    except (ValueError,TypeError) as error: parser.error(str(error))
    with contextlib.redirect_stdout(sys.stderr):
        result=${instance?'func(owner(**init),**args)':'func(**args)'}${spec.python.resultModel?resultModelConversion:records?frameResultConversion:''}
    print(json.dumps({"result":result},allow_nan=False,ensure_ascii=False))
`
  if (!spec.project?.startupLogDirectories?.length && !spec.project?.importSelection) return body
  // The temporary tree is part of the reviewed launcher digest, including
  // outside of bwrap. Never mount a location taken from a draft on the host.
  return 'import tempfile, contextlib\nwith tempfile.TemporaryDirectory(prefix="paper-invoke-") as _invocation_root, contextlib.ExitStack() as _after_call:\n'+
    body.trimEnd().split('\n').map(line=>'    '+line).join('\n')+'\n'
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

export function pythonMaterials(materials:readonly {source:string;content:string}[]) {
  const source=materials.find(f=>f.source==='source.py')?.content
  const paper=materials.find(f=>f.source==='paper.json')
  assert(source && paper,'missing frozen Python adapter files')
  const {repository,revision,directory,bin,python,project,argumentAdapters,inputDataset}=parseUnambiguousJson(paper.content) as PythonSpec
  readPythonArgumentAdapters(python,argumentAdapters)
  validateResultModel(python)
  if(inputDataset!==undefined)assert.deepEqual(argumentAdapters,pythonArgumentAdapters(python),'missing dataset argument adapters')
  assert(materials.length===(project?3:2),'unexpected Python adapter materials')
  const payload=materials.find(f=>f.source==='python-modules.json')
  const modules=payload ? parseUnambiguousJson(payload.content) as Record<string,string> : undefined
  const spec={repository,revision,directory,bin,python,...(argumentAdapters?{argumentAdapters}:{}),...(project?{project}:{}),
    ...(inputDataset!==undefined?{inputDataset:readInputDataset(inputDataset,python,source,modules)}:{})}
  verifyModules(spec,source,modules)
  return {spec,source,modules}
}

export function pythonArtifact(row:Pick<UserEntry,'entry'|'id'|'version'|'materials'>):GeneratedPythonArtifact {
  assert(row.entry.type==='cli','missing frozen Python adapter files')
  const {spec,source,modules}=pythonMaterials(row.materials)
  assert(row.entry.name===spec.bin && row.entry.source.repository===spec.repository && row.entry.source.revision===spec.revision,
    'Python source identity differs from the reviewed Entry')
  const body={entryId:row.id,entryVersion:row.version,spec,source,...(modules?{modules}:{})}
  return {...body,digest:snapshotDigest({...body,launcher:launcher(spec)})}
}

export const pythonSource=(a:GeneratedPythonArtifact)=>'user-cli:'+a.entryId.split('/').at(-1)+'@'+a.digest

// Resolve an explicit lock before installation so even a failed startup
// can identify the exact attempted environment. Never apply a process-wide
// override to an adapter without captured project dependencies.
export async function pythonArtifactLock(artifact:GeneratedPythonArtifact,inventory?:{row:UserEntry;root:string}) {
  if (inventory) assert(inventory.row.id===artifact.entryId && inventory.row.version===artifact.entryVersion,
    'Python lock selection requires the reviewed entry version')
  if (!process.env.DSH_MED_PYTHON_WHEEL_LOCK && inventory)
    return installedWheelLock(inventory.row,inventory.root)
  return artifact.spec.project?.dependencies?.length ? wheelLock() : undefined
}

async function resolvePython(input:string, options:InstallOptions) {
  const match=/^user-cli:([a-f0-9]{24})@([a-f0-9]{64})$/.exec(input)
  assert(match,'invalid Python artifact locator')
  let artifact=options.generatedPythonArtifact
  let inventory:{row:UserEntry;root:string}|undefined
  let grant=options.pythonGrant
  if (!artifact) {
    const {loadUserInventory,defaultUserInventoryRoot}=await import('../../core/catalog/user-inventory.js')
    const row=(await loadUserInventory()).entries.find(e=>e.id==='cli:user/added/'+match[1])
    assert(row,'Python adapter not in current inventory')
    artifact=pythonArtifact(row)
    grant=await pythonGrant(row)
    inventory={row,root:defaultUserInventoryRoot()}
  }
  const {digest,...body}=artifact
  const {repository,revision,directory,bin,python}=body.spec
  assert(body.entryId==='cli:user/added/'+match[1] && /^[a-f0-9]{64}$/.test(body.entryVersion) &&
    digest===match[2] && digest===snapshotDigest({...body,launcher:launcher(body.spec)}) &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository) && /^[a-f0-9]{40}$/.test(revision) &&
    typeof directory==='string' && (!directory || safeRepoPath(directory)) && safeRepoPath(python.path) &&
    bin===pythonBin(repository,directory,python) && intakeHash(body.source)===python.sha256,'invalid frozen Python adapter')
  verifyModules(body.spec,body.source,body.modules)
  assertShareableSource(body.source)
  for(const file of Object.values(body.modules??{}))assertShareableSource(file)
  if(body.spec.inputDataset){
    const binding=readInputDataset(body.spec.inputDataset,python,body.source,body.modules)
    assert.deepEqual(await inspectInputDataset(python,body.source,priorDataset(binding),body.spec.project,body.modules),binding,
      'dataset arguments are not supported by the pinned function')
  }
  const lock=options.pythonWheelLock ?? await pythonArtifactLock(artifact,inventory)
  return {artifact,lock,grant}
}

// Both the install report and the graph identify files relative to the repository root.
export function pythonSourceManifest(spec:PythonSpec):PythonProject {
  if (spec.project) return spec.project
  return singleFileProject(spec.directory,spec.python)
}

export async function planGeneratedPython(input:string,options:InstallOptions):Promise<InstallPlan> {
  const {artifact:{spec,digest,entryId,entryVersion},lock,grant}=await resolvePython(input,options)
  if (grant) assert(grant.entryId===entryId && grant.version===entryVersion,'Python runtime grant subject changed')
  assert((!options.type || options.type==='cli') && (!options.bin || options.bin===spec.bin) && !options.asset &&
    !options.entrypoint && !options.version && !options.sha256 && options.stripComponents===undefined && !options.serverName &&
    !options.skill && !options.profile && !options.headerBindings && !options.mcpToolSelection,'unsupported Python adapter override')
  const providerId='cli-python-'+(lock?snapshotDigest([digest,lock.digest]):digest).slice(0,24)
  const providerPath=join(dshHome(options),'dsh-med','providers','cli',providerId)
  return {type:'cli',requestedSource:input,resolvedSource:input,revision:spec.revision,destination:providerPath,
    installability:'ready',verification:'provider-metadata',requiresAllowUnreviewed:true,
    actions:[...(lock?['install reviewed offline wheels in an isolated Python environment']:[]),'verify the frozen Python entry and activate '+spec.bin],
    warnings:['Startup executes the reviewed Python file. Interpreter and optional imports must already be available.'],
    details:{providerKind:'generated-python',bin:spec.bin,providerId,providerPath,repository:spec.repository,
      ...(grant?{requiredEnvRefs:grant.envRefs,envRefs:grant.envRefs}:{}),
      ...(lock?{pythonWheelLockSha256:lock.digest,dependencyIntegrities:wheelHashes(lock)}:{}),
      ...(spec.project?.dependencies?{pythonRequirements:spec.project.dependencies.map(d=>d.declaration?.requirement ?? d.module)}:{}),
      sha256:digest,sourceEvidence:Object.fromEntries(pythonSourceManifest(spec).files.map(f=>[f.path,f.sha256]))}}
}

// Only accept the final exception. Earlier tracebacks can be handled by
// optional imports and arbitrary stderr must stay out of the repair loop.
export function missingPythonModule(stderr:string) {
  const last=stderr.trimEnd().split(/\r?\n/).at(-1) ?? ''
  const module=/^ModuleNotFoundError: No module named '([a-zA-Z_]\w{0,119}(?:\.[a-zA-Z_]\w{0,119})*)'$/.exec(last)?.[1]
  if (module && module.length<=240) return module
}

// Metadata lookups use distribution names, which need not be importable
// modules. Only a known final diagnostic can constrain a reviewed lock.
export function missingPythonDistribution(stderr:string) {
  const last=stderr.trimEnd().split(/\r?\n/).at(-1) ?? ''
  const name=/^(?:(?:importlib\.metadata|importlib_metadata)\.)?PackageNotFoundError: No package metadata was found for ([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(last)?.[1]
  if (name && !/^(?:sk-|gh[pousr]_|github_pat_)/i.test(name) && /[A-Za-z0-9]$/.test(name)) return name
}

export class MissingPythonDistribution extends Error {
  constructor(readonly distribution:string) {
    super('缺少 Python 发行包元数据 '+distribution+'。请核对包含该发行包的完整依赖锁。')
  }
}

export interface ImportFailure {module:string; symbol:string; access?:'attribute'}

// A dependency can be present but expose the wrong API. Parse only the final
// exception, never a traceback, file path or arbitrary message for the model.
export function pythonImportFailure(stderr:string):ImportFailure|undefined {
  const last=stderr.trimEnd().split(/\r?\n/).at(-1) ?? ''
  // CPython can append an alternative spelling. It is not evidence
  // that this alternative exists in the approved component's contract.
  const match=/^ImportError: cannot import name '([a-zA-Z_]\w{0,119})' from '([a-zA-Z_]\w{0,119}(?:\.[a-zA-Z_]\w{0,119})*)'(?: \([^\r\n]*\))?(?:\. Did you mean: '[a-zA-Z_]\w{0,119}'\?)?$/.exec(last)
  if (match && match[2]!.length<=240) return {module:match[2]!,symbol:match[1]!}
  // A missing module member can be due to the caller using another API
  // version. Ignore object-specific errors, circular imports and suggestions.
  const member=/^AttributeError: module '([a-zA-Z_]\w{0,119}(?:\.[a-zA-Z_]\w{0,119})*)' has no attribute '([a-zA-Z_]\w{0,119})'(?:\. Did you mean: '[a-zA-Z_]\w{0,119}'\?)?$/.exec(last)
  if(member && member[1]!.length<=240)return {module:member[1]!,symbol:member[2]!,access:'attribute'}
}

export class IncompatiblePythonImport extends Error {
  constructor(readonly failedImport:ImportFailure,context:string,project?:PythonProject,hint?:Awaited<ReturnType<typeof localImportEvidence>>) {
    const guidance=hint ? importBindingGuidance(hint) : pythonImportGuidance(project,failedImport.module)
    const reason=failedImport.access==='attribute'
      ? ' 模块 '+failedImport.module+' 缺少属性 '+failedImport.symbol+'。'
      : ' 无法从 '+failedImport.module+' 导入 '+failedImport.symbol+'。'
    super(context+reason+(guidance ?? '请核对调用方和提供方的版本与接口。'))
  }
}

export class MissingPythonModules extends Error {
  constructor(readonly modules:string[], project?:PythonProject,standard:string[]=[]) {
    const guidance=modules.map(m=>pythonImportGuidance(project,m)).find(Boolean)
    const hint=standard.length ? '当前解释器缺少标准库模块 '+standard.join('、')+'。请用 DSH_MED_PYTHON 指定含这些模块的兼容解释器，不要安装同名第三方包。' : ''
    const packages=standard.length===modules.length ? '' :
      '核对固定提交的本地模块与依赖声明。可用 DSH_MED_PYTHON_WHEEL_STORE 提供已审阅的环境并开启修复，或指定 DSH_MED_PYTHON_WHEEL_LOCK 后重验。'
    super('missing Python module '+modules.join(', ')+'。'+hint+(guidance ?? packages))
  }
}

// Only show configuration names from a final missing-configuration exception.
// These are diagnostic hints, never a declaration or permission to pass secrets.
function missingConfigurationMessage(stderr:string) {
  const tail=stderr.trimEnd().slice(-8192).split(/\r?\n/)
  const last=tail.at(-1) ?? ''
  const validation=tail.findLastIndex(line=>/^(?:[\w.]+\.)?ValidationError: \d+ validation errors? for /.test(line))
  const message=/^(?:[\w.]+\.)?(?:ValueError|RuntimeError|EnvironmentError|OpenAIError|ConfigurationError): /.test(last)
    ? last : validation>=0 && !tail.slice(validation+1).some(line=>/^\S/.test(line))
      ? tail.slice(validation+1).filter(line=>/^\s+(?:Value error, |Field required)/.test(line))
        .map(line=>line.split(' [type=')[0]).join(' ') : ''
  return /\b(?:missing credentials|must be set|not (?:found|set|provided)|environment variables? (?:is |are )?required)\b/i.test(message) ? message : ''
}

export function pythonStartupConfigRefs(stderr:string) {
  // Some SDKs offer either explicit parameters or one environment name.
  // Only the final exception and its single named environment alternative
  // qualify, never the argument names, earlier stack or user-supplied data.
  const tail=stderr.trimEnd()
  const last=tail.slice(tail.lastIndexOf('\n')+1)
  const request=/^(?:[A-Za-z_]\w*\.){0,8}(?:ValueError|ConfigurationError): Must provide (.+) or the `([A-Z][A-Z0-9_]{1,63})` environment variable\.?$/.exec(last)
  const alternative=request && (/^either the `[a-z][a-z0-9_]{0,47}` argument$/.test(request[1]!)||
    /^one of the `[a-z][a-z0-9_]{0,47}` or `[a-z][a-z0-9_]{0,47}` arguments,$/.test(request[1]!))?request[2]:undefined
  if(alternative&&startupServiceRef(alternative))return [alternative]
  const message=missingConfigurationMessage(stderr)
  const refs=message.match(/\b[A-Z][A-Z0-9_]{0,39}_(?:API_KEY|AD_TOKEN|ACCESS_TOKEN|API_TOKEN|ENDPOINT|BASE_URL|API_VERSION)\b/g) ?? []
  return [...new Set(refs)].sort().slice(0,8)
}

// Record an alternative only for a direct, unambiguous pair. An error
// mentioning two names does not in itself authorize either variable.
export function alternativePythonRefs(stderr:string,refs:readonly string[]) {
  if (refs.length!==2) return false
  const message=missingConfigurationMessage(stderr).replace(/['"`]/g,'')
  const words=message.match(/\b[A-Z][A-Z0-9_]{0,39}_(?:API_KEY|AD_TOKEN|ACCESS_TOKEN|API_TOKEN|ENDPOINT|BASE_URL|API_VERSION)\b/g)
  if (!words || words.length!==2 || !refs.every(r=>words.includes(r))) return false
  const [first,second]=words
  const start=message.indexOf(first!)+first!.length,end=message.lastIndexOf(second!)
  return /^\s+or\s+$/i.test(message.slice(start,end))
}

const weightFile=/\.(?:pt|pth|ckpt|safetensors|onnx)$/
export class PythonStartupConfiguration extends Error {
  constructor(readonly refs:string[],context:string,readonly file?:string,readonly anyOf=false,hint='') {
    super(context+(file ? '缺少启动时使用的文件 '+file : (anyOf?'可选一项配置 ':'配置项 ')+refs.join(anyOf?' 或 ':'、'))+
      (file && weightFile.test(file) ? '。请核对模型文件的来源、版本、校验值和加载时机。此文件名仅供核对，未授权下载或加载。' :
        file?'。请核对固定提交中的文件读取时机与位置。运行输入应在调用时传入，不应在导入时读取。':'。仅在已审阅且需要传入时，用 DSH_MED_PYTHON_GRANTS 按入口 ID 和版本授权变量名。')+hint)
  }
}

// Resolve aliases only for the verified per-invocation copy. A frame
// never supplies a path to open, and cannot name an unreviewed module.
function startupFrames(stderr:string,dir:string,spec:PythonSpec) {
  const project=pythonSourceManifest(spec)
  const files=new Map(project.files.map(({path})=>[spec.project?join(dir,'modules',path):join(dir,'source.py'),path]))
  const frames=[]
  for (const frame of stderr.matchAll(/^  File "([^"\r\n]+)", line ([1-9][0-9]{0,8})\b/gm)) {
    const path=frame[1]!
    const relative=spec.project?.startupLogDirectories?.length ?
      /(?:^|\/)paper-invoke-[a-z0-9_]{8}\/modules\/([^"\r\n]+)$/.exec(path)?.[1] : undefined
    const file=files.get(path) ?? (relative && project.files.some(f=>f.path===relative)?relative:undefined)
    if (file) frames.push({file,line:Number(frame[2]),offset:frame.index})
  }
  return frames
}

// Match an observation to the exact line in a reviewed source frame. Do
// not forward runtime arguments, file system paths or exception text.
function startupLine(stderr:string,dir:string,artifact:GeneratedPythonArtifact) {
  const {spec,source,modules}=artifact
  const project=pythonSourceManifest(spec)
  const frame=startupFrames(stderr,dir,spec).at(-1)
  if (frame) return (frame.file===project.entry ? source : modules?.[frame.file])?.split(/\r?\n/)[frame.line-1]
}

// A model loader can explicitly report the absence of an installable
// Python package. Never turn a remote identifier or directory into a package.
export function missingStartupPackage(stderr:string,dir:string,artifact:GeneratedPythonArtifact) {
  const last=stderr.trimEnd().split(/\r?\n/).at(-1) ?? ''
  const name=/^OSError: (?:\[[A-Z][0-9]{2,5}\] )?Can't find model '([a-zA-Z_]\w{0,119})'\. It doesn't seem to be a Python package or a valid path to a data directory\.$/.exec(last)?.[1]
  if (!name || /^(?:sk_|gh[pousr]_|github_pat_)/i.test(name)) return
  const line=startupLine(stderr,dir,artifact)
  if (line && /\bload\s*\(\s*(['"])([A-Za-z_]\w*)\1\s*[,)]/.exec(line)?.[2]===name) return name
}

const missingLocalFile=/^FileNotFoundError: \[Errno 2\] No such file or directory: '([^'\r\n]+)'$/

// A relative subdirectory in the probe's working directory is not a
// repository path. Report only the direction of the failed operation.
function startupFileAccess(last:string,line:string|undefined) {
  const path=missingLocalFile.exec(last)?.[1]
  if (!line || !path) return
  // Record the operation, never the path or a grant. A data reader may
  // receive an absolute filename computed relative to the module.
  if (/^\s*(?:[a-zA-Z_]\w*\s*=\s*)?(?:pd|pandas)\.read_(?:csv|table|excel|json|parquet|feather|orc|xml)\s*\(\s*[a-zA-Z_]\w*\s*[,)]/.test(line)) return 'table'
  // The argument may be an absolute path assembled in an imported module.
  // Identify the read operation only, without resolving or exposing its value.
  const document=/^\s*(?:[a-zA-Z_]\w*\s*=\s*)?(?:(?:json|tomllib|tomli)\.load|yaml\.safe_load)\s*\(\s*open\s*\(\s*[a-zA-Z_]\w*\s*/.exec(line)
  if (document && /^(?:\)|,\s*(?:(?:mode\s*=\s*)?(['"])r[bt]?\1\s*[,)]|encoding\s*=\s*(['"])[\w.-]+\2\s*\)))/.test(line.slice(document[0].length))) return 'document'
  if (!path.includes('/') || !safeRepoPath(path.replace(/^\.\//,''))) return
  const call=/(?:^|[\s(,=])open\s*\(\s*(['"])([A-Za-z0-9_./-]+)\1\s*(?:\)|,\s*(?:mode\s*=\s*)?(['"])([rwax])[+bt]*\3\s*[,)])/.exec(line)
  if (call?.[2]!==path) return
  return !call[4] || call[4]==='r' ? 'read' : 'write'
}

// Only report missing inputs tied to reviewed code. A bare model filename
// is an observation, never a source location or a grant to download it.
function missingStartupFile(stderr:string,dir:string,artifact:GeneratedPythonArtifact) {
  const last=stderr.trimEnd().split(/\r?\n/).at(-1) ?? ''
  const missing=missingLocalFile.exec(last)
  const path=missing?.[1] ?? /^FileNotFoundError: (?:Config(?:uration)? )?[Ff]ile not found: ([^\r\n]+)$/.exec(last)?.[1]
  if (!path) return
  if (missing?.[1] && weightFile.test(path) && /^[A-Za-z_][A-Za-z0-9_.-]{0,95}\.[a-z]+$/.test(path) &&
    !/^(?:sk[-_]|hf_|gh[pousr]_|github_pat_)/i.test(path)) {
    const line=startupLine(stderr,dir,artifact)
    if (line && /\b(?:open|Path|load|load_file|load_model|safe_open|InferenceSession)\s*\(\s*[rRuU]?(['"])([A-Za-z0-9_.-]+)\1\s*[,)]/.exec(line)?.[2]===path) return path
  }
  if (missing?.[1] && /^[A-Za-z_][A-Za-z0-9_.-]{0,95}\.(?:ya?ml|json|toml|ini|cfg)$/.test(path) &&
    !/^(?:sk-|gh[pousr]_|github_pat_)/i.test(path)) {
    // Relative paths refer to the empty probe cwd. Do not invent a
    // repository location or copy inputs to satisfy module-level I/O.
    const line=startupLine(stderr,dir,artifact)
    if (line && /\b(?:open|Path)\s*\(\s*[fFrRuU]{0,2}(['"])([A-Za-z0-9_.-]+)\1\s*[,)]/.exec(line)?.[2]===path) return path
  }
  const name=/[\\/]([A-Za-z0-9_][A-Za-z0-9_.-]{0,95}\.(?:ya?ml|json|toml|ini|cfg))$/.exec(path)?.[1]
  if (!name) return
  const {spec,source,modules}=artifact
  const project=pythonSourceManifest(spec)
  const frames=new Set([...stderr.matchAll(/^  File "([^"\r\n]+)", line [1-9][0-9]{0,8}\b/gm)].map(m=>m[1]))
  for (const {path:file} of project.files) {
    const location=spec.project ? join(dir,'modules',file) : join(dir,'source.py')
    if (!frames.has(location) || path!==join(dirname(location),name)) continue
    const content=file===project.entry ? source : modules?.[file]
    if (!content?.includes('"'+name+'"') && !content?.includes("'"+name+"'")) continue
    const relative=posix.join(posix.dirname(file),name)
    if (safeRepoPath(relative)) return relative
  }
}

// Pydantic reports model fields, not necessarily the environment names:
// aliases, prefixes and case sensitivity may differ. Use only exact names
// from the reviewed source. Never copy input_value or grant a variable.
function missingSettingsError(stderr:string) {
  const tail=stderr.trimEnd().slice(-8192).split(/\r?\n/)
  const header=/^(?:pydantic_core\._pydantic_core|pydantic\.error_wrappers)\.ValidationError: [1-9]\d{0,3} validation errors? for ([A-Za-z_]\w{0,79})$/
  const start=tail.findLastIndex(line=>header.test(line))
  if (start<0) return
  const lines=tail.slice(start+1)
  const fields=new Set<string>()
  for (const [i,line] of lines.entries()) {
    if (!line || /^\s/.test(line)) continue
    if (!/^[a-z_]\w{0,79}$/i.test(line)) return
    if (/^\s+field required (?:\[type=missing[,\]]|\(type=value_error\.missing\))/i.test(lines[i+1] ?? '')) fields.add(line)
    if (fields.size>64) return
  }
  return {model:header.exec(tail[start]!)![1]!,fields:[...fields].sort()}
}

export function missingSettingsFields(stderr:string,source:string) {
  if (!/\bBaseSettings\b/.test(source)) return []
  const failure=missingSettingsError(stderr)
  if (!failure?.model.endsWith('Settings')) return []
  const fields=failure.fields.filter(line=>
    /^(?:[a-z][a-z0-9_]{0,39}_)?(?:api_key|access_token|api_token|ad_token|base_url|endpoint|api_version)$/i.test(line) &&
    new RegExp('^[ \\t]+'+line+'[ \\t]*:', 'm').test(source))
  return fields.length<=8?fields:[]
}

export async function verifiedEnvironmentGuard(stderr:string,dir:string,artifact:GeneratedPythonArtifact) {
  if(stderr.length>65536)return
  const type=/^(ValueError|RuntimeError)(?::|$)/.exec(stderr.trimEnd().split(/\r?\n/).at(-1)??'')?.[1]
  if(!type)return
  const {spec,source,modules}=artifact
  const frame=startupFrames(stderr,dir,spec).at(-1)
  if(!frame || !/^  File "[^"\r\n]+", line \d+, in <module>\r?\n(?:[ \t]+[^\n]*\n){0,3}(?:ValueError|RuntimeError)(?::[^\r\n]*)?$/.test(
    stderr.slice(frame.offset).trimEnd()) || /\n  File /.test(stderr.slice(frame.offset)))return
  const project=pythonSourceManifest(spec)
  return startupGuardContext(project,{...modules,[project.entry]:source},frame.file+'#L'+frame.line,type)
}

async function verifiedSettingsRefs(stderr:string,dir:string,artifact:GeneratedPythonArtifact) {
  const missing=missingSettingsError(stderr)
  if (!missing?.fields.length) return
  const {spec,source,modules}=artifact
  const frame=startupFrames(stderr,dir,spec).at(-1)
  if (!frame) return
  const project=pythonSourceManifest(spec)
  const location=frame.file+'#L'+frame.line
  const refs=await settingsFieldRefs(project,{...modules,[project.entry]:source},location,missing.model,missing.fields)
  if (refs.length && refs.length<=8) return {refs,location}
}

function importOwner(line:string|undefined,runtime:string,files:string[]) {
  if (!line || line.length>1024 || !files.length) return
  const root=/^\s*(?:from|import)\s+([a-zA-Z_]\w{0,119})(?=\.|\s|$)/.exec(line)?.[1]
  if (!root || !/^\s*(?:import\s+\w+(?:\.\w+)*|from\s+\w+(?:\.\w+)*\s+import\s+\w+)(?:\s+as\s+\w+)?\s*(?:#.*)?$/.test(line)) return
  const version=wheelRelease(root,files)
  const python=/^(3\.[0-9]{1,2})\.[0-9]{1,3}(?=-|$)/.exec(runtime)?.[1]
  if (!version || !python) return
  return {root,version,python}
}

function wheelMember(terminal:string|undefined,venv:string,owner:NonNullable<ReturnType<typeof importOwner>>) {
  const prefix=join(venv,'lib','python'+owner.python,'site-packages')+'/'
  if (!terminal?.startsWith(prefix)) return
  const path=terminal.slice(prefix.length)
  if (path===owner.root+'.py' || (path.startsWith(owner.root+'/') && /^(?:\w+\/)+\w+\.py$/.test(path))) return path
}

// A reviewed single import, the terminal frame in its installed package, and
// a unique wheel release must agree. The exception's object and member names
// are arbitrary input. Do not forward them, paths or source lines.
export function lockedImportAttribute(trace:string,line:string|undefined,venv:string,runtime:string,files:string[]) {
  const owner=importOwner(line,runtime,files)
  if (!owner || trace.length>65536) return
  const frames=trace.trimEnd().split(/\r?\n/)
  const last=frames.pop()??''
  if (!/^AttributeError: '[a-zA-Z_]\w{0,119}' object has no attribute '[a-zA-Z_]\w{0,119}'(?:\. Did you mean: '[a-zA-Z_]\w{0,119}'\?)?$/.test(last)) return
  let terminal:string|undefined
  for (const text of frames) {
    if (/^[^\s]/.test(text)) return
    if (text.startsWith('  File ')) terminal=/^  File "([^"\r\n]+)", line [1-9][0-9]{0,8}(?:, in [a-zA-Z0-9_<>.]+)?$/.exec(text)?.[1]
  }
  if(wheelMember(terminal,venv,owner))return owner
}

// A handled import is usually optional. Only consider a direct rethrow in
// the very same locked module, reached from the reviewed import statement.
export function wrappedImportSite(trace:string,offset:number,line:string|undefined,venv:string,runtime:string,files:string[]) {
  if(trace.length>65536 || !Number.isSafeInteger(offset) || offset<1 || trace[offset-1]!=='\n' ||
      !trace.startsWith('  File "',offset))return
  const owner=importOwner(line,runtime,files)
  if(!owner || pythonImportFailure(trace))return
  const frames=trace.trimEnd().split(/\r?\n/)
  const markers=frames.filter(s=>s==='Traceback (most recent call last):')
  if(markers.length!==2 || !/^ImportError: /.test(frames.at(-1)??''))return
  const start=frames.indexOf(markers[0]!),second=frames.lastIndexOf(markers[0]!)
  if(start!==0 || second!==7 || frames[4]!=='' || frames[6]!=='' ||
     !['During handling of the above exception, another exception occurred:',
       'The above exception was the direct cause of the following exception:'].includes(frames[5]!))return
  const missing=missingPythonModule(frames[3]!)
  if(!missing || missing.includes('.') || /^(?:sk_|gh[pousr]_|github_pat_)/i.test(missing) ||
      !/^[A-Za-z_]\w{0,79}$/.test(missing) || wheelRelease(missing,files))return
  const inner=/^  File "([^"\r\n]+)", line ([1-9][0-9]{0,8}), in <module>$/.exec(frames[1]!)
  const member=wheelMember(inner?.[1],venv,owner)
  if(!member || !/^    (?:import|from) /.test(frames[2]!))return
  const caller=trace.slice(0,offset).split(/\r?\n/).length-1
  if(caller<=second)return
  const end=frames.length-3
  if(end<=caller || !/^    raise ImportError\b/.test(frames[end+1]!))return
  let raised
  for(let i=caller+1;i<=end;i++){
    const part=frames[i]!
    if(part.startsWith('    '))continue
    const frame=/^  File "([^"\r\n]+)", line ([1-9][0-9]{0,8}), in <module>$/.exec(part)
    if(!wheelMember(frame?.[1],venv,owner))return
    if(i===end && frame![1]===inner![1])raised=Number(frame![2])
  }
  const imported=Number(inner![2])
  if(raised && raised>imported)return {owner,member,imported,raised,missing}
}

// No path or exception message from stderr is opened. Select a matching
// .py member of the installed distribution's own RECORD, verify its hash
// and inspect the try/except without importing either module.
const verifyWrappedImport=String.raw`
import ast,base64,hashlib,importlib.metadata as metadata,importlib.util,json,sys,sysconfig
from pathlib import Path
def check(site):
    name=site['missing']
    if name in getattr(sys,'stdlib_module_names',sys.builtin_module_names) or importlib.util.find_spec(name) is not None: return
    dist=metadata.distribution(site['owner']['root'])
    if dist.version!=site['owner']['version']: return
    files=[f for f in (dist.files or []) if str(f)==site['member']]
    if len(files)!=1 or not files[0].hash or files[0].hash.mode!='sha256': return
    file=files[0]
    path=Path(file.locate())
    if path!=Path(sysconfig.get_path('purelib'))/file or path.resolve()!=path or not path.is_file(): return
    if not 0<path.stat().st_size<=1048576: return
    content=path.read_bytes()
    if base64.urlsafe_b64encode(hashlib.sha256(content).digest()).decode().rstrip('=')!=file.hash.value: return
    for block in ast.parse(content).body:
        if not isinstance(block,ast.Try) or block.finalbody or block.orelse or len(block.handlers)!=1: continue
        handler=block.handlers[0]
        caught=handler.type.elts if isinstance(handler.type,ast.Tuple) else [handler.type]
        if not caught or not all(isinstance(t,ast.Name) and t.id in ('ImportError','ModuleNotFoundError') for t in caught): continue
        if len(handler.body)!=1 or not isinstance(handler.body[0],ast.Raise): continue
        exc=handler.body[0].exc
        if handler.body[0].lineno!=site['raised'] or not isinstance(exc,ast.Call) or not isinstance(exc.func,ast.Name) or exc.func.id!='ImportError': continue
        for node in block.body:
            if node.lineno!=site['imported']: continue
            if isinstance(node,ast.ImportFrom) and not node.level and node.module and node.module.split('.')[0]==name: return True
            if isinstance(node,ast.Import) and len(node.names)==1 and node.names[0].name.split('.')[0]==name: return True
if check(json.loads(sys.argv[1])): print('verified')
`

export async function verifiedWrappedImport(trace:string,offset:number,line:string|undefined,dir:string,command:string,
    host:import('./python-grants.js').ProbeHost,files:string[]) {
  if(process.env.DSH_MED_PYTHON_PROBE_SANDBOX!=='bwrap')return
  const site=wrappedImportSite(trace,offset,line,dirname(dirname(command)),host.runtime,files)
  if(!site)return
  const probe=await runPythonProbe([command,'-I','-B','-c',verifyWrappedImport,JSON.stringify(site)],dir,
    {cwd:dir,env:pythonProbeEnvironment(),timeoutMs:10000,maxOutputBytes:16384},host)
  if(probe.exitCode===0 && probe.stdout.trim()==='verified')return site.missing
}

// Keep the exception class and a reviewed source location. The exception
// message and arbitrary stderr may include data or paths outside this project.
function startupFailure(stderr:string,last:string,dir:string,artifact:GeneratedPythonArtifact,cacheRefs:readonly string[]=[],
  environment?:{venv:string;runtime:string;files:string[]}) {
  const {spec}=artifact
  const timeout=/^process timed out after ([1-9][0-9]{0,8}) ms$/.exec(last)
  const type=/^(FileNotFoundError|PermissionError|NotADirectoryError|IsADirectoryError|ImportError|AttributeError|TypeError|ValueError|KeyError|IndexError|RuntimeError|SyntaxError|OSError|ConnectionError|TimeoutError)(?::|$)/.exec(last)?.[1]
  const frame=startupFrames(stderr,dir,spec).at(-1)
  const location=frame?frame.file+'#L'+frame.line:pythonSourceManifest(spec).entry
  if (frame && type==='AttributeError' && environment) {
    const imported=lockedImportAttribute(stderr.slice(frame.offset),startupLine(stderr,dir,artifact),environment.venv,environment.runtime,environment.files)
    if (imported) return 'Python adapter startup failed (AttributeError, '+location+')。'+startupMessages.dependencyMember.text+
      '。当前使用 '+imported.root+' '+imported.version+' 与 Python '+imported.python+
      '。请在同一隔离环境单独导入该依赖，核对解释器和依赖版本。换锁前先确认原版本约束，保留上次报告。'
  }
  if (frame && last===missingPathArgument)
    return 'Python adapter startup failed (TypeError, '+location+')。'+startupMessages.missingPath.text+
      '。请核对该行读取的必填配置、参数和工作目录。不要凭报错推断变量名或自动创建目录。'
  if (!type && spec.python.name!==null && /^usage: /m.test(stderr)) {
    if (spec.project?.importArgumentReaders?.length && /: error: the following arguments are required: /m.test(stderr))
      return 'Python adapter startup failed ('+location+')。加载依赖模块时要求额外的命令行参数。请检查模块的必填选项，选择已核实的脚本或可独立导入的函数。'
    if (/^\s*-h, --help\s+/m.test(stderr))
      return 'Python adapter startup failed ('+location+')。导入时输出了命令行帮助，函数适配器未能启动。请检查模块的参数解析位置并复扫固定版本。'
  }
  const refusedMkdir=type==='PermissionError' && spec.project?.startupLogDirectories?.length &&
    /\/paper-invoke-[a-z0-9_]{8}\/modules\//.test(last) &&
    /^\s*os\.(?:mkdir|makedirs)\s*\(/.test(startupLine(stderr,dir,artifact)??'')
  if (process.env.DSH_MED_PYTHON_PROBE_SANDBOX==='bwrap' && (refusedMkdir || /Read-only file system/.test(stderr)))
    return 'Python adapter startup failed ('+location+')。'+startupMessages.readOnly.text+'。请将临时输出写到工作目录，保持已审阅的程序目录只读。'
  if (type==='FileNotFoundError') {
    const access=startupFileAccess(last,startupLine(stderr,dir,artifact))
    if (access==='table') return 'Python adapter startup failed ('+type+', '+location+')。'+
      startupMessages.readTable.text+'。请核对输入来源和加载时机，避免导入模块时读取任务数据。'
    if (access==='document') return 'Python adapter startup failed ('+type+', '+location+')。'+
      startupMessages.readDocument.text+'。请核对文件的来源和加载时机。若包含服务配置，单独声明配置引用，勿将凭据写入组件。'
    if (access) return 'Python adapter startup failed ('+type+', '+location+')。'+(access==='read'
      ? startupMessages.readPath.text+'。请核对工作目录和输入来源，将运行数据的读取推迟到实际调用。'
      : startupMessages.writePath.text+'。请核对输出目录，将目录创建和写入推迟到实际调用。')
  }
  // Report the failure class, not a URL or payload. An import that tries
  // to reach a service is not proof that a particular resource is missing.
  if (process.env.DSH_MED_PYTHON_PROBE_SANDBOX==='bwrap') {
    const localMissing=/^huggingface_hub\.(?:utils\._errors|errors)\.LocalEntryNotFoundError(?::|$)/m.test(stderr)
    const offlineError=/^OSError:/m.test(stderr) &&
      (localMissing || /^huggingface_hub\.(?:utils\._errors|errors)\.OfflineModeIsEnabled(?::|$)/m.test(stderr) ||
       /^OSError: .*\b(?:offline|cached files)\b/im.test(stderr))
    const offline=offlineError||localMissing
    const connection=/^(?:requests\.exceptions\.ConnectionError|urllib3\.exceptions\.(?:NewConnectionError|MaxRetryError|NameResolutionError)|socket\.gaierror|urllib\.error\.URLError|httpx\.ConnectError|ConnectionError)(?::|$)/m.test(stderr)
    const origin=startupLine(stderr,dir,artifact)
    const direct=origin && /\b(?:from_pretrained|SentenceTransformer|CrossEncoder|snapshot_download|hf_hub_download)\s*\(/.test(origin)
    const nested=offline && frame && origin?.trim() && nestedModelCacheFailure(stderr.slice(frame.offset))
    if ((offline || connection) && (direct || nested)) {
      const issue=offlineError?startupMessages.offlineModel:localMissing?startupMessages.missingModelCache:startupMessages.remoteModel
      return 'Python adapter startup failed ('+issue.error+', '+location+')。'+issue.text+
        (cacheRefs.length?'。本轮已提供固定文件的缓存引用 '+cacheRefs.join('、')+'。请核对固定版本库实际读取的缓存变量与目录结构。':'。')+
        '请核对固定版本、访问条件与离线加载方式，补齐已核实的本地资源后重验。'
    }
    if (connection)
      return 'Python adapter startup failed (ConnectionError, '+location+')。'+startupMessages.connection.text+'。请核对导入时的联网或下载操作。若只需本地缓存，可按版本授权已核验的 cacheFiles 后重验。需要在线服务时保留候选。'
  }
  const file=location.split('#')[0]!
  const missing=missingSettingsFields(stderr,!spec.project || file===spec.project.entry ? artifact.source : artifact.modules?.[file] ?? '')
  if (missing.length) return 'Python adapter startup failed (ValidationError, '+location+')。'+startupMessages.settings.text+' '+missing.join('、')+'。请核对字段别名、前缀与大小写后再配置环境变量。'
  if (spec.project && last==='Python entry did not resolve to reviewed source')
    return 'Python adapter startup failed (ModuleResolutionError, '+location+')。导入未解析到审核过的源码，请核对导入根和同名包，使用 create revise --target 在原提交上复扫。'
  if (timeout) return 'Python adapter startup failed (TimeoutError, '+location+')。--help 在 '+timeout[1]+' ms 内未完成，请检查导入和初始化耗时。'
  return 'Python adapter startup failed ('+[type,location].filter(Boolean).join(', ')+')。请检查入口模块加载时依赖的文件和初始化条件。'
}

// The case runner receives the same in-process runtime as the startup
// check. A serialized inventory or receipt cannot grant filesystem access.
const probeHosts=new WeakMap<GeneratedPythonArtifact,Awaited<ReturnType<typeof pythonHost>>>()
export function installedProbeHost(artifact:GeneratedPythonArtifact) {return probeHosts.get(artifact)}

export async function prepareGeneratedPython(plan:InstallPlan,options:InstallOptions) {
  const {artifact,lock,grant}=await resolvePython(plan.resolvedSource,options)
  const {spec,source}=artifact
  const expected=await planGeneratedPython(plan.resolvedSource,{...options,generatedPythonArtifact:artifact,...(grant?{pythonGrant:grant}:{}),...(lock?{pythonWheelLock:lock}:{})})
  const dir=expected.destination!
  assert(dir===plan.details.providerPath && spec.bin===plan.details.bin && expected.revision===plan.revision,'Python installation plan changed')
  assert(plan.details.pythonWheelLockSha256===lock?.digest && snapshotDigest(plan.details.dependencyIntegrities ?? {})===snapshotDigest(lock?wheelHashes(lock):{}),
    'Python dependency lock changed during installation')
  const python=spec.python
  assert(!spec.project?.missing.length,'incomplete pinned Python modules: '+spec.project?.missing.join(', '))
  if (spec.project && (spec.project.startupDirectories || spec.project.startupLogDirectories ||
      spec.project.importOutputDirectories || spec.project.importArgumentReaders || spec.project.files.some(f=>!f.path.endsWith('.py')))) {
    const modules=Object.entries({...artifact.modules,[spec.project.entry]:source}).filter(([path])=>path.endsWith('.py'))
    const scans=await importRefs(Object.fromEntries(modules))
    if (spec.project.importOutputDirectories) {
      const outputs=new Set(scans.get(spec.project.entry)?.outputLines?.map(([,path])=>path))
      assert(spec.project.importOutputDirectories.every(dir=>outputs.has(dir)),
        'Python import output directory not declared by reviewed entry')
    }
    assert(spec.project.importArgumentReaders?.every(path=>scans.get(path)?.readsArguments) ?? true,
      'Python argument parsing not declared by reviewed source')
    const groups=spec.project.startupGroups?await startupGroups(Object.fromEntries(modules),spec.project.entry,scans):[]
    assert(snapshotDigest(groups)===snapshotDigest(spec.project.startupGroups??[]),'Python startup groups do not match reviewed sources')
    const found=new Set([...scans.values()].flatMap(s=>[...s?.directories??[],...s?.emptyLeaves??[]]))
    const logs=new Set([...scans.values()].flatMap(s=>s?.logs ?? []))
    for (const group of groups) {
      for (const path of group.paths) (group.logs.includes(path)?logs:found).add(path)
    }
    assert(spec.project.startupDirectories?.every(dir=>found.has(dir)) ?? true,'Python startup directory not declared by reviewed source')
    assert(spec.project.startupLogDirectories?.every(dir=>logs.has(dir)) ?? true,'Python log directory not declared by reviewed source')
    const referenced=new Set([...scans.values()].flatMap(s=>s?.tables ?? []))
    assert(spec.project.files.every(f=>!f.path.endsWith('.json') || referenced.has(f.path)),
      'Python label table not declared by reviewed source')
    const versions=new Set([...scans.values()].flatMap(s=>s?.versions ?? []))
    assert(spec.project.files.every(f=>f.path.endsWith('.py') || f.path.endsWith('.json') || versions.has(f.path)),
      'Python version file not declared by reviewed source')
  }
  // The scanner above has proved an actual read in the entry module.
  // Recover only the exact pinned function; its caller argv stays isolated.
  const isolatedEntry=spec.project?.importArgumentReaders?.includes(spec.project.entry)
  assert(!isolatedEntry || python.name!==null,'argument isolation requires a named entry')
  const entries=await inspectPythonFiles({[python.path]:source},isolatedEntry?'declarations':'entrypoints',undefined,[python])
  assert(entries.some(e=>snapshotDigest(e)===snapshotDigest(python)),
    python.name!==null && entries.length===1 && entries[0]!.name===null
      ? 'unverified Python entry。固定源码仅识别到脚本入口。请复核原生命令、参数及验收用例，不能沿用函数的 JSON 接口。'
      : 'unverified Python entry。请核对固定源码、导出名称和参数签名。')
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
  async function ensureDirectory(path:string) {
    const parts=path.split('/')
    for (let i=1;i<=parts.length;i++) {
      const relative=parts.slice(0,i).join('/')
      if (folders.has(relative)) continue
      const parent=join(dir,relative)
      await assertIntakePath(parent)
      await mkdir(parent,{recursive:true,mode:0o700})
      await assertIntakePath(parent)
      folders.add(relative)
    }
  }
  for (const [name,content] of files) {
    if (name.includes('/')) await ensureDirectory(posix.dirname(name))
    const file=join(dir,name), prior=await readIntakeFile(file,true,1024*1024)
    if (!prior) await writeFile(file,content,{flag:'wx',mode:0o600})
    else assert(prior.equals(Buffer.from(content)),'installed Python adapter differs from reviewed files')
  }
  // Keep the adapter read-only during the probe. Empty directories are
  // part of the reviewed layout, never a grant for caches or writable code.
  for (const path of spec.project?.startupDirectories ?? []) await ensureDirectory('modules/'+path)
  async function checkTree() {
    for (const folder of folders) {
      await assertIntakePath(join(dir,folder))
      for(const child of await readdir(join(dir,folder),{withFileTypes:true})) {
        const rel=folder?folder+'/'+child.name:child.name
        if (lock && rel==='venv' && child.isDirectory()) continue
        assert(child.isDirectory()?folders.has(rel):child.isFile() && files.has(rel),'unexpected files in Python adapter')
      }
    }
  }
  await checkTree()
  assert.deepEqual(expected.details.requiredEnvRefs,plan.details.requiredEnvRefs,'Python runtime grant changed')
  const interpreter=await wheelInterpreter(lock && wheelMinor(lock))
  const host=await pythonHost(interpreter,dir)
  // Restoring an already selected lock does not select a different environment.
  const fetchMissing=options.fetchPythonWheels ?? restoreRecordedWheels()
  const command=lock ? await preparePythonWheels(dir,host,lock,options.pythonWheelCache,fetchMissing,
    digest=>{plan.details.pythonCheckBaseSha256=digest}) : host.path
  // A reused venv can outlive a change to the system interpreter.
  plan.details.pythonRuntime=lock ? (await pythonHost([command],dir)).runtime : host.runtime
  const target=join(dir,'invoke.py')
  const args=['-I','-B',target]
  if (options.verificationMode!=='installation') {
    if (process.env.DSH_MED_PYTHON_PROBE_SANDBOX==='bwrap') probeHosts.set(artifact,host)
    beginStartupCheck()
    // Fresh wheel environments have cold imports. Keep the original limit
    // for ordinary adapters and respect the enclosing process deadline.
    // Like the fixed cases, exercise the absolute launcher from an empty
    // caller directory. Never mix logs or other relative output with code.
    const cwd=await mkdtemp(join(tmpdir(),'paper-python-start-'))
    const check=await runPythonProbe([command,...args,'--help'],dir,{cwd,env:pythonProbeEnvironment(grant),timeoutMs:lock?60_000:20_000,maxOutputBytes:65536},host,grant)
      .finally(()=>rm(cwd,{recursive:true,force:true}))
    const stderr=pythonDiagnostic(check.stderr,grant)
    const distribution=missingPythonDistribution(stderr)
    if (check.exitCode!==0 && distribution) throw new MissingPythonDistribution(distribution)
    const directMissing=missingPythonModule(stderr) ?? missingStartupPackage(stderr,dir,artifact)
    const caller=lock && !directMissing && check.exitCode!==0 ? startupFrames(stderr,dir,spec).at(-1) : undefined
    const missing=directMissing ?? (lock && caller ? await verifiedWrappedImport(stderr,caller.offset,
      startupLine(stderr,dir,artifact),dir,command,host,lock.wheels.map(w=>w.name)) : undefined)
    if (check.exitCode!==0 && missing) {
      const direct=spec.project?.dependencies?.filter(d=>d.scope==='direct').map(d=>d.module).slice(0,128) ?? []
      // The scanner normally omits the standard library. Include the actual
      // exception, without ever resolving a child by importing its parent.
      const modules=[...new Set([missing,...direct].filter(m=>!m.includes('.')))]
      const probe=await runPythonProbe([command,'-I','-B','-c',
        `import importlib.util,sys
absent=[m for m in sys.argv[1:] if importlib.util.find_spec(m) is None]
standard=getattr(sys,"stdlib_module_names",sys.builtin_module_names)
print(*absent)
print(*(m for m in absent if m in standard))`,
        ...modules],dir,{cwd:dir,env:pythonProbeEnvironment(),timeoutMs:10000,maxOutputBytes:16384},host)
      const [names='',builtin='']=probe.exitCode===0 ? probe.stdout.split(/\r?\n/) : []
      const absent=names.split(' ').filter(m=>modules.includes(m))
      const standard=builtin.split(' ').filter(m=>absent.includes(m))
      if(directMissing || absent.includes(missing) && !standard.includes(missing))
        throw new MissingPythonModules([...new Set([missing,...absent])],spec.project,standard)
    }
    if (check.exitCode!==0 || !check.stdout.trim()) {
      const cacheRefs=[...new Set(grant?.cacheFiles?.map(file=>file.ref)??[])].sort()
      const why=startupFailure(stderr,stderr.trimEnd().split(/\r?\n/).at(-1) ?? '',dir,artifact,cacheRefs,
        lock?{venv:dirname(dirname(command)),runtime:host.runtime,files:lock.wheels.map(w=>w.name)}:undefined)
      const conflict=lock && check.exitCode!==0 && importVersionConflict(stderr,lock.wheels.map(w=>w.name))
      if (conflict) throw new WheelDependencyConflict([conflict])
      const failed=check.exitCode!==0 && pythonImportFailure(stderr)
      if (failed) {
        const location=pythonStartupLocation(why)
        const hint=location && spec.project && pythonImportGuidance(spec.project,failed.module) ?
          await localImportEvidence(spec.project,{...artifact.modules,[spec.project.entry]:source},location,failed) : undefined
        throw new IncompatiblePythonImport(failed,why,spec.project,hint)
      }
      const guard=check.exitCode!==0 && await verifiedEnvironmentGuard(stderr,dir,artifact)
      if(guard)throw new PythonStartupConfiguration(guard.bindings.map(b=>b.configRef),why,undefined,guard.anyOf,
        ' 固定源码中的配置读取和失败分支已核对。请核实这些变量是否满足启动要求，无需提供变量值。'+relatedGuardGuidance(guard.related))
      const refs=pythonStartupConfigRefs(stderr)
      const settings=check.exitCode!==0 && !refs.length ? await verifiedSettingsRefs(stderr,dir,artifact).catch(()=>undefined) : undefined
      const file=missingStartupFile(stderr,dir,artifact)
      if (settings) throw new PythonStartupConfiguration(settings.refs,'Python adapter startup failed (ValidationError, '+settings.location+')。'+
        startupMessages.settings.text+' '+settings.refs.join('、')+'。固定源码中的环境变量映射已核对。')
      if (check.exitCode!==0 && (refs.length || file)) {
        const location=pythonStartupLocation(why)
        const project=pythonSourceManifest(spec)
        const hint=file&&location ? await startupConfigEvidence(project,{...artifact.modules,[project.entry]:source},
          location,file).catch(()=>undefined) : undefined
        throw new PythonStartupConfiguration(refs,why,file,alternativePythonRefs(stderr,refs),startupConfigGuidance(hint))
      }
      const location=pythonStartupLocation(why)
      if(location&&why.startsWith('Python adapter startup failed (FileNotFoundError, ')&&!pythonStartupCondition(why)){
        const project=pythonSourceManifest(spec)
        const input=await inputBindingEvidence(project,{...artifact.modules,[project.entry]:source},location).catch(()=>undefined)
        if(input?.reader==='relative-python')throw Error('Python adapter startup failed (FileNotFoundError, '+location+')。'+
          startupMessages.scriptArgument.text+'。核对第 '+input.argumentLines.join('、')+' 行的工作目录、固定提交中的脚本及其依赖。仅首行报错，后续调用未验证。')
      }
      throw Error(why)
    }
    for (const [name,content] of files) assert((await readIntakeFile(join(dir,name),false,1024*1024))?.equals(Buffer.from(content)),'Python adapter changed during startup')
    await checkTree()
    completeStartupCheck('frozen-python-help:'+spec.bin)
  }
  return {target,command,args}
}

// LOCKED: false
import assert from 'node:assert/strict'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {object} from '../../metaharness/manifest.js'
import type {EntryAddDraft} from '../entry-add-draft.js'
import type {AutoReceipt} from '../entry-add-auto.js'
import type {PaperInput} from '../entry-add-paper.js'
import {probeGitHubRepoReadOnly,type GitHubRepoProbe} from './literature.js'
import {pythonStartupCondition,pythonStartupLocation} from '../python-startup.js'
import {authorReply} from './plan.js'
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import {localImportEvidence,addedImportBindings,singleFileProject,validatePythonProjects,type PythonProject} from './python-project.js'
import {routeSources} from './route-sources.js'
import {importRefs,standaloneModuleEvidence,inputBindingEvidence,inspectFunctionPrefix,inspectImportSelection,inspectPythonFiles,modelLoadEvidence,probeCommands,pythonComponentScope,startupGroups,type PythonEntry} from './python-entries.js'

// Use the same append-only rule at selection and when archiving a
// separately verified child. Even an unused old file must still be present.
export function preservesPythonProject(before:PythonProject,after:PythonProject) {
  if (before.entry!==after.entry || before.startupDirectories?.some(p=>!after.startupDirectories?.includes(p))) return false
  if (before.startupGroups?.some(g=>!after.startupGroups?.some(h=>snapshotDigest(g)===snapshotDigest(h)))) return false
  if (before.startupLogDirectories?.some(p=>!after.startupLogDirectories?.includes(p))) return false
  if (before.importArgumentReaders?.some(p=>!after.importArgumentReaders?.includes(p))) return false
  if (before.importOutputDirectories?.some(p=>!after.importOutputDirectories?.includes(p))) return false
  if (before.functionPrefix && snapshotDigest(before.functionPrefix)!==snapshotDigest(after.functionPrefix??null)) return false
  if (before.importSelection && snapshotDigest(before.importSelection)!==snapshotDigest(after.importSelection??null)) return false
  const files=new Map(after.files.map(f=>[f.path,f.sha256]))
  return before.files.every(f=>files.get(f.path)===f.sha256) && (before.dependencies ?? []).every(d=>{
    if (!d.declaration) return true
    const seen=after.dependencies?.find(c=>c.module===d.module)
    return !!seen?.declaration && snapshotDigest(d.declaration)===snapshotDigest(seen.declaration)
  })
}

// A rescan may complete one source closure. Never replace a pinned file,
// entry signature or sibling project, even if the upstream responds differently.
export function sourceOffer(probe:GitHubRepoProbe,fresh:GitHubRepoProbe,python:PythonEntry) {
  const path=python.path, original=probe.pythonProjects, next=fresh.pythonProjects
  const before=original?.projects[path], after=next?.projects[path]
  if (!original || !before || !next || !after || after.missing.length || !probe.revision ||
      fresh.revision!==probe.revision || fresh.repository!==probe.repository || fresh.subdirectory!==probe.subdirectory ||
      probe.samples[path]!==fresh.samples[path] || !fresh.pythonEntries?.some(e=>snapshotDigest(e)===snapshotDigest(python))) return
  validatePythonProjects(probe,original)
  validatePythonProjects(fresh,next)
  if (!preservesPythonProject(before,after)) return
  const added=after.files.filter(f=>!before.files.some(p=>p.path===f.path)).map(f=>f.path)
  const newDirectories=after.startupDirectories?.filter(p=>!before.startupDirectories?.includes(p)) ?? []
  const newLogDirectories=after.startupLogDirectories?.filter(p=>!before.startupLogDirectories?.includes(p)) ?? []
  const newArgumentReaders=after.importArgumentReaders?.filter(p=>!before.importArgumentReaders?.includes(p)) ?? []
  const newImportOutputs=after.importOutputDirectories?.filter(p=>!before.importOutputDirectories?.includes(p)) ?? []
  const previousScopes=new Map(before.dependencies?.map(d=>[d.module,d.scope]))
  const scopeChanges=(after.dependencies??[]).flatMap(({module,scope})=>{
    const from=previousScopes.get(module)
    return from && from!==scope?[{module,from,to:scope}]:[]
  })
  if (!scopeChanges.length && !added.length && !newImportOutputs.length && !newArgumentReaders.length && !newDirectories.length && !newLogDirectories.length && !before.missing.length && before.root===after.root && before.srcRoot===after.srcRoot &&
      snapshotDigest(before.supportRoots ?? [])===snapshotDigest(after.supportRoots ?? [])) return
  const projects={...original.projects,[path]:after}
  const sources={...original.sources}
  for (const file of added) {
    const bytes=next.sources[file]
    if (bytes===undefined || Object.hasOwn(sources,file) && sources[file]!==bytes) return
    sources[file]=bytes
  }
  const revised={projects,sources}
  validatePythonProjects(probe,revised)
  return {revised,summary:{revision:probe.revision,entry:before.entry,previousRoot:before.root,
    root:after.root,...(after.srcRoot?{srcRoot:after.srcRoot}:{}),supportRoots:after.supportRoots ?? [],missingBefore:before.missing.slice(0,32),added,
    ...(newImportOutputs.length?{newImportOutputs}:{}),
    ...(scopeChanges.length?{scopeChanges}:{}),
    ...(newArgumentReaders.length?{newArgumentReaders}:{}),
    ...(newDirectories.length?{newDirectories}:{}),...(newLogDirectories.length?{newLogDirectories}:{}),
    guardedMissing:after.guardedMissing?.slice(0,32) ?? [],projectSha256:snapshotDigest(after)}}
}

// One reported local import can name an absent export without reading it.
// Keep the same module, pin, dependencies and public entry. No fresh reads.
export async function importSelectionOffer(probe:GitHubRepoProbe,python:PythonEntry,reason:string,
    failure:{module:string;symbol:string;access?:'attribute'}) {
  const original=probe.pythonProjects,path=python.path,project=original?.projects[path]
  const location=pythonStartupLocation(reason)
  if(!probe.revision || !original || !project || !location || !python.name ||
    !reason.startsWith('Python adapter startup failed (ImportError, ') ||
    !probe.pythonEntries?.some(e=>snapshotDigest(e)===snapshotDigest(python)))return
  validatePythonProjects(probe,original)
  const texts={...original.sources,[project.entry]:probe.samples[path]!}
  const evidence=await localImportEvidence(project,texts,location,failure)
  if(evidence?.binding!=='unseen')return
  const info=await inspectImportSelection(project,texts,location,evidence.provider.path,failure.module,failure.symbol)
  if(!info)return
  const after={...project,importSelection:info}
  const revised={...original,projects:{...original.projects,[path]:after}}
  validatePythonProjects(probe,revised)
  return {revised,summary:{revision:probe.revision,entry:project.entry,previousRoot:project.root,
    root:project.root,added:[] as string[],importSelection:info,projectSha256:snapshotDigest(after)}}
}

// A package initializer may re-export a complete standalone function and
// then eagerly load an unrelated sibling. Only move the import root after
// proving both sides of that dependency. Keep every byte and dependency.
export async function standaloneModuleOffer(probe:GitHubRepoProbe,python:PythonEntry,missing:readonly string[],reason?:string) {
  const path=python.path,original=probe.pythonProjects,project=original?.projects[path]
  if(!probe.revision||!original||!project||!python.name||python.method||missing.length>1||
    project.missing.length>1||project.guardedMissing||project.srcRoot||project.supportRoots||
    project.startupGroups||project.startupDirectories||project.startupLogDirectories||project.functionPrefix||
    project.importArgumentReaders||project.importOutputDirectories||project.importSelection||
    !probe.pythonEntries?.some(row=>snapshotDigest(row)===snapshotDigest(python)))return
  validatePythonProjects(probe,original)
  const prefix=project.root?project.root+'/':''
  const pending=project.missing[0]
  // A fresh scan can report the exact file before the interpreter runs.
  // Match that canonical, pinned path. Never use exception text as a path.
  let moduleName=missing[0]
  if(pending){
    if(!pending.startsWith(prefix)||!pending.endsWith('.py')||missing.length||
      reason!=='incomplete pinned Python modules: '+pending)return
    moduleName=pending.slice(prefix.length,-3).replaceAll('/','.')
    if(prefix+moduleName.replaceAll('.','/')+'.py'!==pending)return
  }
  if(typeof moduleName!=='string')return
  const sources={...original.sources,[project.entry]:probe.samples[path]!}
  const evidence=await standaloneModuleEvidence(project,sources,python.name,moduleName)
  if(!evidence)return
  const {root}=evidence
  const outside=project.files.filter(f=>!f.path.startsWith(root+'/'))
  if(outside.some(f=>!f.path.includes('/')))return
  const roots=[...new Set(outside.map(f=>f.path.split('/')[0]!))].sort()
  if(roots.length>32)return
  const revised={...project,root,missing:[],...(roots.length?{supportRoots:roots}:{})}
  const offer=sourceOffer(probe,{...probe,pythonProjects:{...original,projects:{...original.projects,[path]:revised}}},python)
  if(!offer)return
  return {...offer,summary:{...offer.summary,standaloneModule:evidence}}
}

// A standalone source may contain a driver after its reusable functions.
// Recover only from a real file-read failure in that driver. The scanner
// receives the already frozen source, never the path of the missing file.
export async function functionPrefixOffer(probe:GitHubRepoProbe,python:PythonEntry,reason:string) {
  const path=python.path,original=probe.pythonProjects??{projects:{},sources:{}}
  const project=original.projects[path]??singleFileProject(probe.subdirectory,python)
  const [file,line]=pythonStartupLocation(reason)?.split('#L')??[]
  if(!probe.revision||!python.name||python.method||!line||
    !reason.startsWith('Python adapter startup failed (FileNotFoundError, ')||
    project.entry!==file||project.functionPrefix||project.missing.length||project.guardedMissing||
    project.files.length!==1||project.startupDirectories||project.startupLogDirectories||
    project.importOutputDirectories||project.importArgumentReaders||
    !probe.pythonEntries?.some(e=>snapshotDigest(e)===snapshotDigest(python)))return
  validatePythonProjects(probe,original)
  const boundary=await inspectFunctionPrefix(probe.samples[path]!,python.name,line)
  if(!boundary)return
  if(boundary.importLine){
    const input=await inputBindingEvidence(project,{[file]:probe.samples[path]!},file+'#L'+line)
    if(!input||input.reader==='relative-python')return
  }
  const after={...project,functionPrefix:boundary}
  const revised={...original,projects:{...original.projects,[path]:after}}
  validatePythonProjects(probe,revised)
  return {revised,summary:{revision:probe.revision,entry:project.entry,previousRoot:project.root,
    root:project.root,added:[] as string[],functionPrefix:boundary,projectSha256:snapshotDigest(after)}}
}

// Show DSH only the intersection of the reported frame, the reviewed file
// set and the new manifest. Do not open a path taken from a traceback.
export function sourceClues(before:PythonProject,after:PythonProject,added:string[],
    sources:Record<string,string>,reason?:string) {
  const location=pythonStartupLocation(reason)
  const moduleName=(p:PythonProject)=>p.entry.slice(p.root ? p.root.length+1 : 0).replace(/\.py$/,'').replaceAll('/','.')
  const oldModule=moduleName(before),newModule=moduleName(after)
  const rootChange=oldModule!==newModule ? {oldModule,newModule,
    standalone:!newModule.includes('.') || !after.files.some(f=>f.path===after.entry.slice(0,after.entry.lastIndexOf('/')+1)+'__init__.py')} : undefined
  const [file,rawLine]=location?.split('#L') ?? []
  if (!file || !before.files.some(f=>f.path===file) || !Object.hasOwn(sources,file)) return {rootChange}
  const line=sources[file]?.split('\n')[Number(rawLine)-1]
  if (!line || line.length>2048) return {rootChange}
  const literals=[...line.matchAll(/(["'])([a-zA-Z0-9_./-]{1,256})\1/g)].map(m=>m[2]!)
  const references=added.filter(path=>after.files.some(f=>f.path===path) && literals.some(raw=>{
    const name=raw.split('/').at(-1)
    if (!name || !name.includes('.') || path.split('/').at(-1)!==name)return false
    return after.files.filter(f=>f.path.split('/').at(-1)===name).length===1
  }))
  return {rootChange,location,references:references.slice(0,12)}
}

// A traceback is untrusted. Join the line number to a pre-existing source
// module and to one new, statically reviewed path. Never read that path.
export async function directoryClue(location:string|undefined,sources:Record<string,string>,
    changes:{newDirectories?:string[];newLogDirectories?:string[];newImportOutputs?:string[];entry?:string}) {
  if (!location || !(changes.newDirectories?.length || changes.newLogDirectories?.length || changes.newImportOutputs?.length)) return
  const [file,line]=location.split('#L')
  if (!file || !file.endsWith('.py') || !Object.hasOwn(sources,file) || !line || !/^[1-9]\d*$/.test(line)) return
  const scan=(await importRefs({[file]:sources[file]!})).get(file)
  if (changes.newImportOutputs?.length && changes.entry===file) {
    const writes=scan?.outputLines?.filter(([n])=>n===Number(line))
    if (writes?.length===1 && changes.newImportOutputs.includes(writes[0]![1]))
      return {path:writes[0]![1],kind:'import-output' as const}
  }
  const matches=scan?.creationLines?.filter(([n])=>n===Number(line))
  if (!matches?.length && changes.entry) {
    const groups=(await startupGroups(sources,changes.entry)).filter(g=>g.file===file && g.line===Number(line))
    if (groups.length!==1) return
    const {paths,logs}=groups[0]!
    if (paths.every(path=>(logs.includes(path)?changes.newLogDirectories:changes.newDirectories)?.includes(path)))
      return {kind:'directory-group' as const,paths,logs}
  }
  if (matches?.length!==1) return
  const path=matches[0]![1]
  if (scan?.logs?.includes(path) && changes.newLogDirectories?.includes(path)) return {path,kind:'diagnostic-log' as const}
  if ((scan?.directories.includes(path) || scan?.emptyLeaves?.includes(path)) && changes.newDirectories?.includes(path)) return {path,kind:'empty-directory' as const}
}

// An old wrapper can pass --help into an imported argument parser. Only
// report that risk for a function and a parser present in the pinned code.
export async function argumentClue(entry:string,files:string[]|undefined,sources:Record<string,string>,namedEntry=false) {
  if (!files?.length || files.some(f=>f===entry && !namedEntry || !Object.hasOwn(sources,f))) return
  const scans=await importRefs(Object.fromEntries(files.map(f=>[f,sources[f]!])))
  if (!files.every(f=>scans.get(f)?.readsArguments)) return
  return {during:'function-import' as const,probeOption:'--help' as const,readers:files}
}

// Discovery stays script-first. Only reopen the exact named declarations
// already present in this draft, and only after proving an argv read.
export async function reviewedFunctionScan(probe:GitHubRepoProbe,python:PythonEntry) {
  const src=probe.samples[python.path]
  if(!src || python.name===null || !probe.revision || !probe.pythonProjects?.projects[python.path])return {}
  const reviewedFunctions=probe.pythonEntries?.filter(e=>e.path===python.path && e.name!==null)
  if(!reviewedFunctions?.some(e=>snapshotDigest(e)===snapshotDigest(python)) ||
     !(await importRefs({[python.path]:src})).get(python.path)?.readsArguments)return {}
  return {reviewedFunctions}
}

// A newer CLI can offer an explicit JSON mapping for a previously opaque
// annotation. Rebuild from the pinned bytes, without importing the source
// or substituting a new declaration for an existing Python function.
export async function refreshedJsonCommand(probe:GitHubRepoProbe,python:PythonEntry) {
  if (!python.name || python.typeImports || !probe.pythonEntries || !probe.revision) return
  const {path,name}=python
  const matches=probe.pythonEntries.filter(e=>e.path===path&&e.name===name)
  if (matches.length!==1 || snapshotDigest(matches[0]!)!==snapshotDigest(python)) return
  const source=probe.samples[path]
  if (!source || !/\b(?:pandas|pathlib)\b/.test(source)) return
  const entries=(await inspectPythonFiles({[path]:source},'declarations')).filter(e=>e.name===name)
  if (entries.length!==1 || !entries[0]?.typeImports) return
  const refreshed=entries[0]
  const {typeImports,...prior}=refreshed
  if (snapshotDigest(prior)!==snapshotDigest(python)) return
  const pythonEntries=probe.pythonEntries.map(e=>e===matches[0]?refreshed:e)
  const command=probeCommands({...probe,pythonEntries}).find(c=>c.python===refreshed)
  if (!command) return
  return {pythonEntries,command}
}

// The existing targeted revision is the only write path. Scanning is
// read-only and uses the same pinned GitHub adapter as the first draft.
// A resource precondition can stop verification before Python has imported
// anything. Only an explicit refresh may revisit the exact unavailable version.
function deferredImport(parent:EntryAddDraft,receipt:AutoReceipt,id:string,project?:PythonProject) {
  const local=parent.localInventory
  if (!local || !('targets' in local) || !('installationChecks' in local) ||
    !project?.dependencies?.some(d=>d.scope==='direct')) return false
  const outcome=receipt.outcomes.find(o=>o.id===id)
  if (outcome?.outcome!=='generated' || !outcome.entryId) return false
  const target=local.targets.find(t=>t.id===id && t.entryId===outcome.entryId)
  const check=local.installationChecks?.find(c=>c.entryId===outcome.entryId)
  return !!(check?.check.status==='configure' && target?.available===false && target.entryVersion &&
    check.check.entryVersion===target.entryVersion && check.missingResources?.length &&
    check.missingResources.every(ref=>target.missingResources?.includes(ref)))
}

export async function revisePythonSource(input:PaperInput,parent:EntryAddDraft,receipt:AutoReceipt,feedback:string[],
    scan=probeGitHubRepoReadOnly,ask:'refresh'|'select-imports'|ReturnType<typeof authorReply>=authorReply('3-02-source')) {
  const target=input.reviseTarget
  const offline=input.offline || process.env.DSH_MED_OFFLINE==='1'
  if (!target || offline && typeof ask==='function') return
  const item=receipt.routingPlan.items.find(t=>t.id===target)
  const outcome=receipt.outcomes.find(o=>o.id===target)
  if (item?.type!=='cli' || !item.binRef || outcome?.outcome!=='generated') return
  const bin=receipt.routingPlan.bins.find(b=>b.ref===item.binRef)
  const python=bin?.command.python
  if (!bin || !python) return
  const probe=routeSources(input).probes[bin.probeIndex]
  if (!probe?.revision) return
  const frozen=probe.pythonProjects?.projects[python.path]
  const project=frozen??singleFileProject(probe.subdirectory,python)
  const local=parent.localInventory
  const check=local && 'installationChecks' in local ? local.installationChecks?.find(c=>c.entryId===outcome.entryId) : undefined
  // A file omitted by the previous scanner may be absent from both files
  // and missing. Only a requested target revision may revisit the pin;
  // never turn the error message into a URL, path, package or command.
  const failed=check?.check.status==='failed'
  const missing=failed ? check.missingPythonModules ?? [] : []
  const missingFile=failed && !check.pythonStartupFile && !check.pythonStartupConfigRefs?.length &&
    /^Python adapter startup failed \(FileNotFoundError(?:,|\))/.test(check.check.reason)
  // A generic startup failure can also arise before a frame is reported
  // (e.g. module shadowing). It can trigger a read-only comparison, never
  // an inferred path, install command or change to a declaration.
  const loadFailure=failed && !check.pythonStartupFile && !check.pythonStartupConfigRefs?.length &&
    (/^Python adapter startup failed \(/.test(check.check.reason) ||
      python.name!==null && /^unverified Python entry(?:。|$)/.test(check.check.reason))
  const unresolvedEntry=loadFailure && /^Python adapter startup failed \(ModuleResolutionError, /.test(check.check.reason)
  const installed=local&&'targets' in local?local.targets.find(row=>row.id===target&&row.entryId===outcome.entryId):undefined
  if (ask==='refresh' && !project.missing.length && !missing.length && !loadFailure && !check?.pythonSourceReview &&
      !project.functionPrefix && !project.importSelection && !item.inputDataset) {
    const mapping=await refreshedJsonCommand(probe,python)
    if (mapping) {
      const {python:updated,...rest}=mapping.command
      assert(snapshotDigest({...rest,python})===snapshotDigest(bin.command),'Python command changed during JSON review')
      probe.pythonEntries=mapping.pythonEntries
      return {...receipt.routingPlan,bins:receipt.routingPlan.bins.map(b=>b===bin?{...b,command:mapping.command}:b)}
    }
  }
  const prefix=typeof ask==='function'&&failed&&installed?.available===false&&installed.entryVersion&&check.check.entryVersion===installed.entryVersion&&
    !check.pythonStartupConfigRefs?.length&&!missing.length
    ? await functionPrefixOffer(probe,python,check.check.reason) : undefined
  const deferred=ask==='refresh' && !offline && deferredImport(parent,receipt,target,frozen)
  if (!prefix && (!frozen||!project.missing.length && !check?.pythonSourceReview && !missing.length && !loadFailure && !deferred)) return
  const standalone=ask!=='select-imports' && failed && installed?.available===false && installed.entryVersion &&
    check.check.entryVersion===installed.entryVersion && check.pythonSourceReview && !check.failedImport &&
    !check.pythonStartupConfigRefs?.length && !check.pythonStartupFile
    ? await standaloneModuleOffer(probe,python,missing,check.check.reason) : undefined
  if(offline && ask==='refresh' && !standalone)return
  const offer=ask==='select-imports' ? failed && installed?.available===false && installed.entryVersion &&
    check.check.entryVersion===installed.entryVersion && check.pythonSourceReview && check.failedImport &&
    !check.pythonStartupConfigRefs?.length && !missing.length
    ? await importSelectionOffer(probe,python,check.check.reason,check.failedImport) : undefined
    : standalone??prefix??sourceOffer(probe,await scan(probe.owner,probe.repo,undefined,
    {revision:probe.revision,subdirectory:probe.subdirectory,pythonPath:python.path},await reviewedFunctionScan(probe,python)),python)
  if (!offer) return
  // Several exposed commands can share a module. Ask DSH to review that
  // exact scope before regenerating the commands bound to the changed pin.
  const related=new Set(receipt.routingPlan.bins.filter(b=>b.probeIndex===bin.probeIndex &&
    b.command.python?.path===python.path).map(b=>b.ref))
  const linkedTargets=receipt.routingPlan.items.filter(t=>t.binRef && related.has(t.binRef)).map(t=>t.id)
  if((prefix||standalone)&&(linkedTargets.length!==1||linkedTargets[0]!==target))return
  const sources={...probe.pythonProjects?.sources,[python.path]:probe.samples[python.path]!}
  const clues=sourceClues(project,offer.revised.projects[python.path]!,offer.summary.added,sources,failed ? check.check.reason : undefined)
  const startupCondition=failed ? pythonStartupCondition(check.check.reason) : undefined
  const importBinding=failed && check.pythonSourceReview && clues.location && check.failedImport ?
    await localImportEvidence(project,sources,clues.location,check.failedImport) : undefined
  const reference=!prefix && clues.location && (startupCondition==='input-file'||!startupCondition&&missingFile) ?
    await inputBindingEvidence(project,sources,clues.location) : undefined
  const inputBinding=startupCondition==='input-file'||reference?.reader==='relative-python'?reference:undefined
  const modelLoad=clues.location && (startupCondition==='model-assets' || startupCondition==='offline-connection')
    ? await modelLoadEvidence(project,sources,clues.location) : undefined
  const directoryCreation=!('functionPrefix' in offer.summary)&&!('importSelection' in offer.summary)&&
    (startupCondition==='read-only-write' || startupCondition==='output-directory' && python.name!==null)
    ? await directoryClue(clues.location,sources,offer.summary) : undefined
  const argumentParsing=loadFailure && python.name!==null && !('functionPrefix' in offer.summary) && !('importSelection' in offer.summary)
    ? await argumentClue(project.entry,offer.summary.newArgumentReaders,{...sources,[project.entry]:probe.samples[python.path]!},true) : undefined
  const addedBindings=typeof ask==='function'&&offer.summary.added.length&&missing.length ?
    await addedImportBindings(project,offer.revised.projects[python.path]!,
      {...offer.revised.sources,[project.entry]:probe.samples[python.path]!},missing) : []
  const scope={target,linkedTargets,feedback,missing,...(addedBindings.length?{addedBindings}:{}),...(!prefix&&loadFailure?{loadFailure:true}:{}),...(!prefix&&missingFile ? {missingFile:true} : {}),...(unresolvedEntry ? {unresolvedEntry:true}:{}),
    ...(prefix?{functionContract:{component:pythonComponentScope(item,receipt.routingPlan.items),
      selectionReason:item.reason,signature:python.signature,description:python.description,returns:python.returns,
      requirements:receipt.routingPlan.needs
      .filter(need=>item.functionIds.includes(need.id)).map(({id,input,operation,output,success})=>({id,input,operation,output,success}))}}:{}),
    startupCondition,modelLoad,inputBinding,directoryCreation,argumentParsing,failedImport:check?.failedImport,importBinding,...offer.summary,...clues}
  const selected=typeof ask==='string' ? 'refresh' : await ask(section('source_review',scope)+'\n'+paperPrompts['3-02-source'],raw=>{
    const {choice}=object(raw,['choice'])
    assert(choice==='refresh' || choice==='plan','choose refresh or plan')
    return choice
  })
  if (selected!=='refresh') return
  let plan=refreshedSourcePlan(receipt,bin,probe,offer)
  if (!deferred || !item.requires.length) return plan
  // A caller and its required providers can import the same pinned package.
  // Recheck each module once. Never propagate a root by name or pull files
  // from outside the caller's newly reviewed source closure.
  const {admissionScope}=await import('../entry-auto-admission.js')
  const requiredScope=admissionScope(receipt,target)
  const seen=new Set([python.path])
  const shared=new Map(offer.revised.projects[python.path]!.files.map(f=>[f.path,f.sha256]))
  for (const peer of plan.items) {
    if (!requiredScope.has(peer.id) || peer.type!=='cli' || !peer.binRef) continue
    const provider=plan.bins.find(b=>b.ref===peer.binRef && b.probeIndex===bin.probeIndex)
    const entry=provider?.command.python
    if (!provider || !entry || seen.has(entry.path)) continue
    seen.add(entry.path)
    const old=probe.pythonProjects?.projects[entry.path]
    if (!old || shared.get(old.entry)!==entry.sha256) continue
    const refs=new Set(plan.bins.filter(b=>b.probeIndex===bin.probeIndex && b.command.python?.path===entry.path).map(b=>b.ref))
    if (plan.items.some(p=>p.binRef && refs.has(p.binRef) && (!requiredScope.has(p.id)||!deferredImport(parent,receipt,p.id,old)))) continue
    const fresh=await scan(probe.owner,probe.repo,undefined,
      {revision:probe.revision,subdirectory:probe.subdirectory,pythonPath:entry.path},await reviewedFunctionScan(probe,entry))
    const joint=sourceOffer(probe,fresh,entry)
    if (!joint || !joint.revised.projects[entry.path]!.files.every(f=>shared.get(f.path)===f.sha256)) continue
    plan=refreshedSourcePlan({...receipt,routingPlan:plan},provider,probe,joint)
  }
  return plan
}

// Apply an already inspected, pinned offer without doing network I/O. The
// caller reuses this for a cached scan only after recomputing sourceOffer.
export function refreshedSourcePlan(receipt:AutoReceipt,bin:AutoReceipt['routingPlan']['bins'][number],
    probe:GitHubRepoProbe,offer:Pick<NonNullable<ReturnType<typeof sourceOffer>>,'revised'> & {summary:{projectSha256:string}}) {
  const python=bin.command.python
  assert(python && receipt.routingPlan.bins.includes(bin),'missing original Python command')
  validatePythonProjects(probe,offer.revised)
  // The project summary participates in pinnedCliReport's command hash.
  // Rebuild it from the new closure without changing any command or bin ID.
  const commands=probeCommands({...probe,pythonProjects:offer.revised})
  const bins=receipt.routingPlan.bins.map(b=>{
    if (b.probeIndex!==bin.probeIndex || b.command.python?.path!==python.path) return b
    const {pythonProject,...signature}=b.command
    const matches=commands.filter(({pythonProject,...c})=>snapshotDigest(c)===snapshotDigest(signature))
    const command=matches[0]
    assert(matches.length===1 && command?.pythonProject?.digest===offer.summary.projectSha256,
      'rescanned Python entry no longer matches the reviewed command')
    return {...b,command}
  })
  probe.pythonProjects=offer.revised
  return {...receipt.routingPlan,bins}
}

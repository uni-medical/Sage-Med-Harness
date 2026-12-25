// LOCKED: false
import assert from 'node:assert/strict'
import {intakeHash} from '../../core/shared/fs-lock.js'
import {pythonMaterials} from './generated-python-install.js'
import {assertShareableSource,RepositoryCredentialError} from './paper2plugin/github-snapshot.js'
import {inspectInputDataset,inspectPythonEnvironment,inspectServiceCalls,type PythonServiceCall,pythonInputs,reviewPythonInputs,type PythonInputCall,type PythonUnboundCall,type PythonDynamicRead,type PythonResourceSite} from './paper2plugin/python-entries.js'
import type {InputDataset} from './paper2plugin/python-input-data.js'
import {safeRepoPath} from './paper2plugin/repo-manifests.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {mergeResources, resourceFields, type RequiredResource} from '../../core/catalog/required-resources.js'
import {normalizeUserEntry,userEntryId} from '../../core/catalog/user-inventory.js'
import {installationDiagnostic} from './user-entry-install-check.js'
import {paperMaterialSource, pinnedCliReport, researchSinglePlugin, type PaperInput} from './entry-add-paper.js'
import {entryAddAcceptanceDigest,entryAddDraftView, loadEntryAddDraft, type EntryAddDraft} from './entry-add-draft.js'
import {affectedTargets, deliveryPlan, dependencyOrder, type RoutingPlan, type Target} from './paper2plugin/routing.js'
import {hasAssessedChoice, types} from './paper2plugin/assess-types.js'
import {observeDraftTool} from './paper2plugin/joint.js'
import {planTargets} from './paper2plugin/plan.js'
import {DshTaskInterruption,type AuthorSession} from './paper2plugin/dsh-session.js'
import {catalogResources, routeSources} from './paper2plugin/route-sources.js'
import {createRouteSkill, refreshSkillBindings, MissingSkillExecution, verifySkillGap, type Binding, type ProbeCheck, type SkillPrecheckGap} from './paper2plugin/route-skill.js'
import {settleBatches} from './paper2plugin/planning-batches.js'

export interface File {filename: string; content: string}
export interface AutoEntry {
  requiredResources?: RequiredResource[]
  stable_id: string; name: string; type: string; description: string; harness?: {role: string}; route?: string
}
export interface Outcome {
  requiredResources?: RequiredResource[]
  precheckGap?:SkillPrecheckGap
  id: string; outcome: 'generated' | 'failed' | 'blocked' | 'reuse' | 'skip'
  entryId?: string; version?: string; bin?: string; tool?: string; reason?: string; precheckWarning?: string
  files?: Array<{preview: string; filename: string; sha256: string}>
  skillReview?: import('./paper2plugin/route-skill.js').SkillReview
  bindingRevision?: {priorEntryId:string;priorVersion:string;priorContentDigest:string;contentDigest:string}
  bindings?: Binding[]; review?: ReturnType<typeof securityReview>
}
export interface AutoReceipt {schemaVersion: 1; routingPlan: RoutingPlan; outcomes: Outcome[]; entries: AutoEntry[]; missing: string[]}

// An old revision may include an unrelated Python module that cannot be
// copied today. Drop its entire project and dependent targets from the new
// artifacts. Never edit source bytes or omit part of a runnable closure.
export function sourceRevisionScope(input:PaperInput,plan:RoutingPlan) {
  assert(input.reviseTarget && input.targetType==='auto','expected a selected source revision')
  const paper=structuredClone(input)
  const withheld=new Set<string>()
  for(const [index,probe] of routeSources(paper).probes.entries()){
    const frozen=probe.pythonProjects
    if(!frozen)continue
    const excluded=new Set<string>()
    for(const [path,text] of Object.entries(frozen.sources)){
      try{assertShareableSource(text)}
      catch(error){
        if(!(error instanceof RepositoryCredentialError))throw error
        excluded.add(path)
      }
    }
    if(!excluded.size)continue
    // The paper itself must remain byte-identical, including any attached
    // repository probe. Only an auxiliary linked source can be narrowed.
    assert(paper.linkedProbes?.includes(probe) && !paper.materials.some(m=>m.repoProbe===probe),
      'the original material includes a withheld repository file')
    const keep=new Set<string>()
    for(const [name,project] of Object.entries(frozen.projects)){
      if(project.files.some(f=>excluded.has(f.path))){
        const refs=new Set(plan.bins.filter(b=>b.probeIndex===index && b.command.python?.path===name).map(b=>b.ref))
        for(const item of plan.items)if(item.binRef && refs.has(item.binRef)){
          for(const id of affectedTargets(plan.items,item.id))withheld.add(id)
        }
        delete frozen.projects[name]
      }else for(const f of project.files)if(f.path!==project.entry)keep.add(f.path)
    }
    for(const name of Object.keys(frozen.sources))if(!keep.has(name))delete frozen.sources[name]
  }
  assert(!withheld.has(input.reviseTarget),'the selected entry requires a withheld repository file')
  return {paper,withheld}
}

export function autoReceipt(draft: EntryAddDraft) {
  if (!draft.receipt || draft.paper?.targetType !== 'auto' && draft.paper?.mode !== 'mechanisms') return
  // Only routed drafts have a plan. A single-entry receipt still follows
  // the original single-entry reader and never qualifies for batch approval.
  if (draft.paper?.mode === 'mechanisms' && typeof draft.receipt === 'object' &&
      !('routingPlan' in draft.receipt) && !('schemaVersion' in draft.receipt)) return
  const receipt = draft.receipt as AutoReceipt
  assert(receipt.schemaVersion === 1 && receipt.routingPlan?.schemaVersion === 1, 'unsupported automatic draft schema')
  const ids = new Set(receipt.routingPlan.items.map(i => i.id))
  assert(ids.size === receipt.routingPlan.items.length && ids.size === receipt.outcomes.length &&
    receipt.outcomes.every(o => ids.delete(o.id)), 'invalid automatic draft outcomes')
  const gaps=receipt.outcomes.filter(o=>o.precheckGap!==undefined)
  if(gaps.length) {
    const {sources}=routeSources(draft.paper)
    const {items,needs}=receipt.routingPlan
    for(const outcome of gaps) {
      const item=items.find(t=>t.id===outcome.id)!
      assert(outcome.outcome==='blocked' && !outcome.entryId && !outcome.files,'unexpected precheck gap')
      verifySkillGap(outcome.precheckGap,needs.filter(n=>item.functionIds.includes(n.id)),item,sources)
    }
  }
  return receipt
}

// No component was proposed for these functions, so they have no target or outcome.
export function unassignedNeeds(plan: RoutingPlan) {
  const assigned = new Set(plan.items.flatMap(t=>t.functionIds))
  const absent = (plan.typeAssessments ?? []).filter(row=>!assigned.has(row.functionId) && !hasAssessedChoice(row))
    .map(row=>({id:row.functionId,reason:types.map(type=>type+' '+row[type].reason).join('，')}))
  return [...(plan.planningIssues ?? []).map(issue=>({id:issue.functionId,reason:issue.reason})),...absent]
}

export function generationProgress(receipt: AutoReceipt) {
  const {outcomes, routingPlan} = receipt
  const planned = routingPlan.items.filter(i => i.decision === 'generate').length
  const count = (state: Outcome['outcome']) => outcomes.filter(o => o.outcome === state).length
  return {planned, generated: count('generated'), warnings: outcomes.filter(o => o.precheckWarning).length,
    failed: count('failed'), blocked: count('blocked'), reused: count('reuse'), skipped: count('skip'), pending: deliveryPlan(routingPlan, outcomes).pending.length}
}

function securityReview(item: Target, plan: RoutingPlan, outcome: Outcome, dependencies: Outcome[]) {
  return {schemaVersion: 1, subject: {itemId: item.id, contentSha256: snapshotDigest(outcome.files),
    sourceSnapshotSha256: snapshotDigest(plan.sourceDigests), dependenciesSha256: snapshotDigest({relations: item.relations, ...resourceFields(outcome.requiredResources),
      bindings: outcome.bindings, dependencies: dependencies.map(d => [d.entryId, d.version])}), declarationsSha256: snapshotDigest(item.declarations)},
    status: 'not-assessed', reviewerRef: null, reviewedAt: null, policySha256: null, evidenceSha256: [],
    unresolved: item.gaps, reason: '仅记录提案与制品摘要，等待独立审查。'}
}

export function targetFiles(draft: EntryAddDraft, outcome: Outcome): File[] {
  assert(Array.isArray(draft.input), 'missing target materials')
  const inputs = draft.input as File[]
  return (outcome.files ?? []).map(({preview, filename, sha256}) => {
    const file = inputs.find(f => f.filename === preview)
    assert(preview === outcome.id + '.' + filename && file && intakeHash(file.content) === sha256, 'target files changed ' + outcome.id)
    return {filename, content: file.content}
  })
}

export function generatedEntry(receipt: AutoReceipt, outcome: Outcome) {
  const row = receipt.entries.find(e => userEntryId(e.type, e.stable_id) === outcome.entryId)
  assert(row && row.type === receipt.routingPlan.items.find(i => i.id === outcome.id)?.type, 'missing generated Entry ' + outcome.id)
  return row
}

// A repository-wide configuration example does not establish use by every
// command. Locate names in the exact approved files without reading the
// environment or executing the project. SDKs may read a name indirectly.
function pythonResourceScope(draft:EntryAddDraft,receipt:AutoReceipt,id:string,missing:string[]) {
  if(!missing.length)return
  const item=receipt.routingPlan.items.find(i=>i.id===id)
  const outcome=receipt.outcomes.find(o=>o.id===id)
  if(item?.type!=='cli'||!item.binRef||outcome?.outcome!=='generated')return
  const py=receipt.routingPlan.bins.find(bin=>bin.ref===item.binRef)?.command.python
  if(!py)return
  const resources=(outcome.requiredResources??item.requiredResources??[]).filter(r=>r.required&&missing.includes(r.configRef))
  const refs=resources.map(r=>r.configRef)
  if(!refs.length)return
  assert(refs.every(ref=>/^[A-Z][A-Z0-9_]{1,127}$/.test(ref)),'invalid resource name')
  const {spec,source,modules}=pythonMaterials(targetFiles(draft,outcome).map(f=>({source:f.filename,content:f.content})))
  assert(safeRepoPath(py.path)&&intakeHash(source)===py.sha256&&snapshotDigest(spec.python)===snapshotDigest(py),
    'resource review requires the reviewed Python entry')
  const path=spec.project?.entry??(spec.directory?spec.directory+'/':'')+py.path
  assert(safeRepoPath(path),'invalid reviewed Python path')
  const sources=[{path,source},
    ...Object.entries(modules??{}).filter(([path])=>path.endsWith('.py')).map(([path,source])=>({path,source}))]
  const references=refs.map(configRef=>{
    const pattern=new RegExp('\\b'+configRef+'\\b')
    for(const file of sources){
      const index=file.source.search(pattern)
      if(index!==-1)return {configRef,path:file.path,line:file.source.slice(0,index).split(/\r\n?|\n/).length}
    }
    return {configRef}
  })
  const inputs=pythonInputs(py)
  const optionalArguments=inputs.filter(p=>!p.required).map(p=>p.path)
  return {sources,resources,spec,modules,review:{id,sourceFiles:sources.length,
    requiredArguments:inputs.filter(p=>p.required).map(p=>p.path),...(optionalArguments.length?{optionalArguments}:{}),references}}
}

type PythonResourceReview=NonNullable<ReturnType<typeof pythonResourceScope>>['review']&{
  inspection?:'unavailable'|'parsed'
  sites?:PythonResourceSite[]
  dynamicReads?:PythonDynamicRead[]
  serviceArgumentHints?:{configRef:string;paths:string[]}[]
  optionalServiceArgumentHints?:{configRef:string;paths:string[]}[]
  serviceCalls?:PythonServiceCall[]
  inputCalls?:PythonInputCall[]
  sameFileScript?:true
  unboundCalls?:PythonUnboundCall[]
  numericPathRefs?:string[]
  inputDataset?:InputDataset
  reviewNotes?:string[]
}

export function pythonResourceReview(draft:EntryAddDraft,receipt:AutoReceipt,id:string,missing:string[]):PythonResourceReview|undefined {
  return pythonResourceScope(draft,receipt,id,missing)?.review
}

// Keep the synchronous draft view usable without a Python installation.
// Explicit review and batch export also locate the literal read expressions.
export async function inspectPythonResources(draft:EntryAddDraft,receipt:AutoReceipt,id:string,missing:string[]):Promise<PythonResourceReview|undefined> {
  const scope=pythonResourceScope(draft,receipt,id,missing)
  if(!scope)return
  const {sources,resources,review}=scope
  const scan=await inspectPythonEnvironment(sources,resources.map(r=>r.configRef),'resource-review',scope.spec.python)
  if(!scan)return {...review,inspection:'unavailable'}
  const {sites,dynamicReads}=scan
  const inputDataset=resources.length===1?
    await inspectInputDataset(scope.spec.python,sources[0]!.source,resources[0]!,scope.spec.project,scope.modules):undefined
  const numericPathRefs=resources.filter(r=>r.type!=='service'&&
    sites.some(s=>s.configRef===r.configRef&&'conversion' in s&&s.conversion!==null)).map(r=>r.configRef)
  // A constructor can still require a public input even if the SDK knows
  // an environment variable. Names are hints, never a credential binding.
  const inputs=pythonInputs(scope.spec.python)
  const matchArguments=(required:boolean)=>resources.flatMap(({type,configRef})=>{
    if(type!=='service')return []
    const paths=inputs.filter(p=>{
      if (p.required!==required) return false
      const name=p.name.replace(/([a-z0-9])([A-Z])/g,'$1_$2').toUpperCase()
      return /^(?:API_KEY|API_TOKEN|ACCESS_TOKEN|AD_TOKEN|BASE_URL|API_BASE|ENDPOINT|API_VERSION)$/.test(name)&&
        (configRef===name||configRef.endsWith('_'+name))
    }).map(p=>p.path)
    return paths.length?[{configRef,paths}]:[]
  })
  const serviceArgumentHints=matchArguments(true),optionalServiceArgumentHints=matchArguments(false)
  const serviceCalls=resources.some(r=>r.type==='service')?await inspectServiceCalls(scope.spec.python,sources[0]!):[]
  const usage=await reviewPythonInputs(scope.spec.python,sources[0]!.source)
  const reviewNotes=resources.flatMap(({configRef})=>{
    const rows=sites.filter(s=>s.configRef===configRef)
    const notes=[]
    if(numericPathRefs.includes(configRef))notes.push(configRef+' 按数值读取，当前声明要求路径。核对默认值与资源类型，勿用占位文件。')
    if(rows.some(s=>s.access==='environ-write'))notes.push(configRef+' 存在环境变量写入。核对实际分支是否覆盖本机提供的值。')
    if(rows.some(s=>s.access==='module-import')&&!rows.some(s=>'conversion' in s))
      notes.push(configRef+' 是模块导入名。核对提供方是否从环境取值，勿把凭据写入源码。')
    return notes
  })
  for(const {configRef,paths} of serviceArgumentHints)reviewNotes.push(
    configRef+' 与必填参数 '+paths.join('、')+' 名称相关。配置环境变量不会自动填写参数。核对服务地址和传参方式，'+
    '敏感输入仅在本机通过 --json - 从标准输入传入，不要写入命令参数、用例或安装记录。')
  if(inputDataset)reviewNotes.push(inputDataset.previousConfigRef+' 的数据可能由调用方逐次提供。核对必填参数 '+
    inputDataset.arguments.join('、')+' 与函数行号 '+inputDataset.functionLines.join('、')+
    (inputDataset.helpers?.map(h=>'，辅助文件 '+h.path+' 第 '+h.functionLines.join('、')+' 行').join('')??'')+
    (inputDataset.fields?'，嵌套集合 '+inputDataset.fields.map(f=>f.argument+'.'+f.key).join('、'):'')+
    '。仍需核对模块启动条件和原文用途。')
  return {...review,inspection:'parsed',sites,...usage,...(inputDataset?{inputDataset}:{}),...(numericPathRefs.length?{numericPathRefs}:{}),
    ...(dynamicReads.length?{dynamicReads}:{}),
    ...(serviceArgumentHints.length?{serviceArgumentHints}:{}),
    ...(optionalServiceArgumentHints.length?{optionalServiceArgumentHints}:{}),
    ...(serviceCalls.length?{serviceCalls}:{}),
    ...(scan.unboundCalls?{unboundCalls:scan.unboundCalls}:{}),
    ...(reviewNotes.length?{reviewNotes}:{})}
}

// A new, separately approved draft is necessary to correct a repository-wide
// data directory attributed to a standalone calculation. No change to a
// caller, approved test, permission, version or installation in the parent.
export async function inputDatasetRevision(parent:EntryAddDraft,id:string,selection:string):Promise<RoutingPlan> {
  const receipt=autoReceipt(parent)
  const item=receipt?.routingPlan.items.find(i=>i.id===id)
  const outcome=receipt?.outcomes.find(o=>o.id===id)
  const [resource,...others]=item?.requiredResources??[]
  assert(parent.status==='produced'&&parent.additionApprovedDigest===entryAddAcceptanceDigest(parent)&&
    !parent.requirePythonChecks&&receipt&&item?.type==='cli'&&item.decision==='generate'&&!item.inputDataset&&
    !item.requires.length&&!item.relations.length&&affectedTargets(receipt.routingPlan.items,id).size===1&&
    !receipt.routingPlan.items.some(t=>t.relations.some(r=>r.targetRef==='item:'+id)||t.skill?.toolRefs.includes('tool:'+id))&&
    outcome?.outcome==='generated'&&outcome.entryId&&outcome.version&&!outcome.bindings?.length&&
    !parent.deferredChecks?.some(c=>c.entryId===outcome.entryId)&&
    resource?.required&&resource.type==='dataset'&&!others.length,'requires a reviewed, independent Python dataset candidate')
  const inventory=parent.localInventory
  assert(inventory&&'installationChecks' in inventory&&inventory.installationChecks,'missing parent installation checks')
  const [record,...extra]=inventory.installationChecks.filter(t=>t.entryId===outcome.entryId)
  assert(!extra.length&&record?.trust==='candidate'&&record.check?.status==='configure'&&
    typeof record.check.reportSha256==='string'&&/^[a-f0-9]{64}$/.test(record.check.reportSha256)&&
    'actualRechecks' in record&&record.actualRechecks===0,
    'requires an initial installation held only for configuration')
  const entry=generatedEntry(receipt,outcome)
  assert.deepEqual(entry.requiredResources,[resource])
  assert.deepEqual(outcome.requiredResources,[resource])
  assert.deepEqual(record.missingResources,[resource.configRef])
  const files=targetFiles(parent,outcome)
  assert.equal(outcome.version,snapshotDigest({entry,files}))
  const {registrationClaims}=await import('./entry-auto-admission.js')
  const claims=registrationClaims(receipt.routingPlan,item,routeSources(parent.paper!,receipt.routingPlan.candidates).sources,[])
  const registered=normalizeUserEntry({entry,materials:files,...claims},'paper')
  assert.equal(registered.id,outcome.entryId)
  assert.equal(record.check.entryVersion,registered.version)
  const review=await inspectPythonResources(parent,receipt,id,[resource.configRef])
  const binding=review?.inputDataset
  assert(binding&&selection===binding.previousConfigRef+'='+binding.arguments.join(','),
    'dataset binding requires the exact verified configuration name and all required collection arguments in order')
  // Keep declarations, original input conditions, gaps and their evidence
  // visible in the new review even when no environment variable is needed.
  const revised:Target={...item,requiredResources:[],inputDataset:binding}
  return {...receipt.routingPlan,items:receipt.routingPlan.items.map(t=>t===item?revised:t)}
}

export type SuppliedPlugin = {module:string; tests:string}
export type PluginRevision = {scope:'plugin'; id:string; files:File[]; entry:AutoEntry}

// A submitted implementation can replace exactly one leaf. It cannot change
// the paper, public contract, dependencies or a separate acceptance check.
export async function preparePluginRevision(parent:EntryAddDraft,id:string,source:SuppliedPlugin):Promise<PluginRevision> {
  const receipt=autoReceipt(parent)
  const item=receipt?.routingPlan.items.find(row=>row.id===id)
  const prior=receipt?.outcomes.find(row=>row.id===id)
  assert(receipt && item?.type==='dsh-plugin' && item.decision==='generate' && item.role && item.mechanism &&
    prior?.outcome==='generated','local revision requires the exact ID of a generated Plugin')
  const items=receipt.routingPlan.items
  assert(affectedTargets(items,id).size===1 && !items.some(row=>row.skill?.toolRefs.includes('tool:'+id)),
    'dependent targets need a joint revision')
  const entry=generatedEntry(receipt,prior)
  const files=targetFiles(parent,prior)
  const {moduleChanged,pluginFile}=await import('./paper2plugin/plugin-edits.js')
  let changed=false
  for(const [name,content] of [['index.mjs',source.module],['tests.mjs',source.tests]] as const){
    const matches=files.filter(f=>f.filename===name)
    assert(matches.length===1 && typeof content==='string' && content.trim() && Buffer.byteLength(content)<=600000,
      'missing or invalid Plugin file '+name)
    const replacement=pluginFile(content)
    changed ||= moduleChanged(matches[0]!.content,replacement)
    matches[0]!.content=replacement
  }
  assert(changed,'no implementation or self-test change')
  const {precheckGeneratedPlugin}=await import('./paper2plugin/index.js')
  await precheckGeneratedPlugin(source.module,source.tests,{role:item.role,replaces:item.mechanism.replaces},true)
  const stable_id='paper-plugin:'+snapshotDigest({query:parent.query,files})
  return {scope:'plugin',id,files,entry:{...entry,stable_id}}
}

function bindTools(item: Target, outcomes: Outcome[]): Binding[] {
  return (item.skill?.toolRefs ?? []).flatMap(ref => {
    const id = ref.slice(ref.indexOf(':') + 1)
    const dep = outcomes.find(o => o.id === id)
    if (!item.requires.includes(id) && (!dep?.entryId || !dep.version || !dep.bin && !dep.tool)) return []
    assert(dep?.entryId && dep.version && (ref.startsWith('bin:') ? dep.bin : dep.tool), '缺少可核对的调用接口 ' + ref)
    return {ref, entryId: dep.entryId, version: dep.version, required: item.requires.includes(id),
      ...(dep.bin ? {tool: 'bash', bin: dep.bin} : {tool: dep.tool!})}
  })
}

async function produce(item: Target, plan: RoutingPlan, draft: EntryAddDraft, input: PaperInput, bindings: Binding[], repair?: FixedTaskRevision | PluginRevision) {
  if(repair?.scope==='plugin') {
    assert(item.id===repair.id && item.type==='dsh-plugin','unexpected local revision target')
    return {files:repair.files,entry:repair.entry}
  }
  const linked = new Set([...item.requires,...bindings.map(b=>b.ref.slice(b.ref.indexOf(':')+1))])
  const peers = plan.items.filter(t => linked.has(t.id) && t.decision !== 'skip')
    .map(t => {
      const python = t.binRef ? plan.bins.find(b => b.ref === t.binRef)?.command.python : undefined
      return {id:t.id, type:t.type, reason:t.reason, outputs:t.capabilities.map(c => c.outputs), expected:t.expected,
        ...(python?.name ? {python:{name:python.name, parameters:python.parameters, method:python.method, returns:python.returns,
          ...(python.resultModel?{resultFields:python.resultModel.fields.map(({name,annotation})=>({name,annotation}))}:{})}} : {})}
    })
  if (item.skill) {
    const unavailable = item.skill.toolRefs.filter(ref => !bindings.some(b => b.ref === ref))
    const effective = unavailable.length ? {...item, skill: {...item.skill, toolRefs: bindings.map(b => b.ref)},
      gaps: [...item.gaps, '可选接口未绑定，不得调用 ' + unavailable.join(', ')]} : item
    const probes=repair && repair.scope!=='probes' && input.reviseTarget===item.id ? repair.probes : undefined
    const review=repair?.scope==='probes' && input.reviseTarget===item.id ?
      {reviewFields:repair.fields,previousInputs:repair.previousInputs,...(repair.probeEvidence?{probeEvidence:repair.probeEvidence}:{}),
        ...(repair.reviewSourceInputs?{reviewSourceInputs:true}:{}),
        ...(repair.checkInputs?{checkInputs:repair.checkInputs}:{})} : {}
    return createRouteSkill(effective, bindings, {...review, ...(repair ? {sessions:repair.sessions} : {}), ...(probes ? {probes} : {}),
      query:draft.query, feedback:draft.feedback, peers,
      needs: plan.needs.filter(n => item.functionIds.includes(n.id)), sources: routeSources(input).sources})
  }
  if (item.binRef) {
    const bin = plan.bins.find(b => b.ref === item.binRef)!
    const probe = routeSources(input).probes[bin.probeIndex]!
    const source = bin.command.paths.map(p => probe.samples[p]).find(Boolean)
    assert(source, '无法核对命令入口源码 ' + bin.command.paths.join(', '))
    const other = plan.bins.filter(b => b.probeIndex === bin.probeIndex && b.command.bin === bin.command.bin)
    assert(other.length === 1, '同名入口对应多个包，需先确定安装方式 ' + bin.command.bin)
    const existing = plan.candidates.find(c => c.type === 'cli' && c.repository.toLowerCase() === probe.repository.toLowerCase() &&
      c.version === probe.revision && !probe.subdirectory && c.bin === bin.command.bin)
    assert(!existing, '此版本的命令已存在，请复核并复用 ' + existing?.entryId)
    const report = pinnedCliReport({...draft, query: item.reason}, input, probe, bin.command, item.requiredResources,item.inputDataset)
    return {files: report.input, entry: report.receipt.entries[0]!, bin: bin.command.bin}
  }
  assert(item.mechanism && item.role, 'missing mechanism')
  const result = await researchSinglePlugin(draft, {materials: input.materials, generatePlugin: true,
    harness: {role: item.role, replaces: item.mechanism.replaces}}, true, {targetSpec:item, bindings, peers})
  const files = result.input
  const entry = result.receipt.entries[0]!
  assert(entry.type === 'dsh-plugin', 'unexpected reuse in generator')
  return {files, entry, ...('precheckWarning' in result && result.precheckWarning ? {precheckWarning: result.precheckWarning} : {})}
}

export type FixedTaskRevision = {
  feedbackOrigin: EntryAddDraft
  sessions: AuthorSession[]
} & ({scope:'probes'; fields:string[]; previousInputs:readonly string[]; probeEvidence?:string; reviewSourceInputs?:boolean; checkInputs?:ProbeCheck} |
  {scope:'plan'|'implementation'; probes:Outcome['skillReview']})

export async function researchAuto(draft: EntryAddDraft, input: PaperInput, repair?: FixedTaskRevision,
  readings?:readonly import('./paper2plugin/paper-scope.js').ControlReading[],sourceChoice?:'refresh'|'select-imports') {
  const parent = draft.parentDraftId ? await loadEntryAddDraft(draft.parentDraftId) : undefined
  const previous = parent && autoReceipt(parent)
  if(sourceChoice)assert(!repair && !readings && input.reviseTarget &&
    previous?.routingPlan.items.some(item=>item.id===input.reviseTarget&&item.type==='cli'&&item.decision==='generate'),
    'source refresh needs the existing Python command')
  if(readings){
    const {autoRevisionPaper}=await import('./entry-add-paper.js')
    assert(!repair&&parent?.paper&&previous&&readings.length,'control readings require the original reviewed draft')
    const digest=entryAddDraftView(parent).review.digest
    assert(readings.every(r=>r.draftId===parent.draftId && r.reviewDigest===digest),
      'control reading is not bound to this review')
    assert.deepEqual(input,autoRevisionPaper(parent.paper),'control revision changed immutable inputs')
  }
  if (!repair && !input.reviewRequirements && parent && previous && input.reviseTarget &&
      input.ruleSupplement?.digest===parent.paper?.ruleSupplement?.digest) {
    const selected=previous.routingPlan.items.find(item=>item.id===input.reviseTarget)
    if(selected?.type==='dsh-plugin' && selected.decision==='generate') {
      const {reviewedFailedPluginRevision}=await import('./paper2plugin/repair.js')
      // An installed candidate with a recorded repair already has a
      // reviewed public contract. Regenerate against that exact plan
      // instead of asking the router to decide its scope again.
      if(await reviewedFailedPluginRevision(parent,selected.id)) {
        const plan=previous.routingPlan
        return produceAutoTargets(draft,input,plan,parent,affectedTargets(plan.items,selected.id))
      }
    }
    const {revisePythonSource}=await import('./paper2plugin/python-revision.js')
    const plan=await revisePythonSource(input,parent,previous,draft.feedback,undefined,sourceChoice)
    if (plan) {
      const {parsePaperInput}=await import('./entry-add-paper.js')
      draft.paper=parsePaperInput(input)
      // A pinned Python module may back several functions. Never pair an
      // updated command hash with an old artifact of that same module.
      const changed=new Set(plan.bins.filter((bin,i)=>bin!==previous.routingPlan.bins[i]).map(b=>b.ref))
      const affected=affectedTargets(plan.items,input.reviseTarget)
      for (const item of plan.items) if (item.binRef && changed.has(item.binRef)) {
        for (const id of affectedTargets(plan.items,item.id)) affected.add(id)
      }
      // A downstream Python command can require this provider without
      // embedding its ID. Rebuild its dependency review, but only against
      // the exact same command, artifact and resource declarations.
      const callers:Outcome[]=[]
      if(sourceChoice)for(const item of plan.items) {
        if(!affected.has(item.id) || item.type==='skill')continue
        assert(item.type==='cli' && item.binRef,'source refresh would require regenerating downstream components')
        if(changed.has(item.binRef))continue
        const bin=plan.bins.find(b=>b.ref===item.binRef)
        const prior=previous.outcomes.find(o=>o.id===item.id)
        assert(bin?.command.python && previous.routingPlan.bins.includes(bin) && item.requires.length &&
          item.decision==='generate' && prior?.outcome==='generated' && !prior.bindings?.length &&
          prior.entryId && prior.version && prior.bin===bin.command.bin,
          'source refresh requires an unchanged pinned Python caller')
        callers.push(prior)
      }
      const result=await produceAutoTargets(draft,input,plan,parent,affected,undefined,!!sourceChoice)
      for(const prior of callers){
        const current=result.receipt.outcomes.find(o=>o.id===prior.id)
        assert(current?.outcome==='generated' && current.review,'could not refresh Python caller dependencies')
        assert.deepEqual({...current,review:prior.review},prior,'source refresh changed a downstream Python command')
      }
      return result
    }
  }
  assert(!sourceChoice,'no eligible change at the pinned Python revision')
  // Only a diagnosed planning error can reopen the selected Skill's steps.
  // Input design and implementation repairs retain the entire reviewed plan.
  const prior = repair && previous?.outcomes.find(o=>o.id===input.reviseTarget)
  if (repair) assert(prior?.outcome==='generated' && !prior.bindings?.length, 'missing unbound fixed task revision target')
  const routingPlan = repair && repair.scope!=='plan' ? previous!.routingPlan :
    await planTargets(draft, input, previous?.routingPlan, repair && {sessions:repair.sessions,bindings:prior?.bindings},readings)
  const affected = input.reviseTarget ? affectedTargets(routingPlan.items, input.reviseTarget) : undefined
  return produceAutoTargets(draft, input, routingPlan, parent, affected, repair)
}

function refreshCaller(item:Target,bindings:Binding[],parent:EntryAddDraft,previous:AutoReceipt,prior:Outcome){
  assert(prior.outcome==='generated' && prior.entryId && prior.version && prior.bindings?.length &&
    prior.bindings.every(b=>previous.outcomes.some(o=>o.id===b.ref.slice(b.ref.indexOf(':')+1) &&
      o.entryId===b.entryId && o.version===b.version)),'missing the prior verified provider bindings')
  const files=targetFiles(parent,prior)
  const entry=generatedEntry(previous,prior)
  const priorContentDigest=prior.skillReview?.contentDigest??prior.bindingRevision?.contentDigest
  assert(priorContentDigest && priorContentDigest===snapshotDigest(files[0]?.content) &&
    prior.version===snapshotDigest({entry,files}),'bound Skill review no longer matches its source')
  const revision=refreshSkillBindings(item,prior.bindings,bindings,files,entry.description)
  assert.deepEqual(revision.previous,entry,'bound Skill entry changed')
  // The previous model's review is evidence about the previous bytes only.
  return {...revision.updated,bindingRevision:{priorEntryId:prior.entryId,priorVersion:prior.version,
    priorContentDigest,contentDigest:snapshotDigest(revision.updated.files[0]!.content)}}
}

/** Generate the artifacts from validated targets, including revisions of an immutable source snapshot. */
export async function produceAutoTargets(draft: EntryAddDraft, input: PaperInput, routingPlan: RoutingPlan,
  parent?: EntryAddDraft, affected?: ReadonlySet<string>, repair?: FixedTaskRevision | PluginRevision, sourceOnly=false) {
  const previous = parent && autoReceipt(parent)
  if(sourceOnly)assert(parent && previous && affected && !repair,'source refresh needs the original plan')
  const held=sourceOnly && parent?.paper && input.reviseTarget && previous ?
    sourceRevisionScope({...parent.paper,reviseTarget:input.reviseTarget},previous.routingPlan).withheld : undefined
  if(held?.size)assert(![...held].some(id=>affected?.has(id)),'source revision depends on a withheld target')
  const references: Outcome[] = routingPlan.items.flatMap(t => {
    const c = routingPlan.candidates.find(c => c.ref === t.reuseRef)
    return c ? [{id: t.id, entryId: c.entryId, version: c.version, outcome: 'reuse' as const, ...resourceFields(catalogResources(c)), ...(c.bin ? {bin: c.bin} : {}), ...(c.tool ? {tool: c.tool} : {})}] : []
  })
  const outcomes: Outcome[] = [], entries: AutoEntry[] = [], previews: File[] = []
  const receipt: AutoReceipt = {schemaVersion: 1, routingPlan, outcomes, entries, missing: []}
  const preview = (id: string, files: File[]) => files.map(file => {
    const name = id + '.' + file.filename
    previews.push({...file, filename: name})
    return {preview: name, filename: file.filename, sha256: intakeHash(file.content)}
  })
  const ordered = dependencyOrder(routingPlan.items)
  // A plan of independent new targets can be authored concurrently. Plans
  // with dependencies keep their reviewed generation order and bindings.
  const fresh=ordered.filter(t=>!affected || affected.has(t.id))
  if(repair?.scope==='plugin'){
    assert(previous && fresh.length===1 && fresh[0]?.id===repair.id,'local revision must have one target')
    assert.deepEqual(routingPlan,previous.routingPlan,'local revision changed the plan')
  }
  let concurrency=32
  if (input.mode === 'mechanisms') {
    const limit = Number(process.env.DSH_MED_ROLE_CONCURRENCY)
    concurrency = Number.isSafeInteger(limit) && limit >= 1 && limit <= 4 ? limit : 2
    assert(fresh.every(t => t.mechanism && t.decision === 'generate' && !t.relations.length), 'expected independent mechanisms')
  }
  const generated=fresh.filter(t=>t.decision==='generate')
  const independentTargets=!repair && !sourceOnly && generated.every(t=>!t.requires.length && !t.skill?.toolRefs.length)?
    generated:[]
  const authored=await settleBatches(independentTargets,t=>produce({
    ...t,...resourceFields(mergeResources(t.requiredResources)),
  },routingPlan,draft,input,[]),concurrency)
  const independent=new Map(independentTargets.map((t,i)=>[t.id,authored[i]!]))
  for (const item of ordered) {
    const id = item.id
    if(held?.has(id)){
      outcomes.push({id,outcome:'blocked',reason:'固定源码疑似含凭据，本次修订不复制该项目及其依赖方。请复核无凭据的上游版本。'})
      continue
    }
    const prior = previous?.outcomes.find(o => o.id === id)
    if (parent && previous && prior && affected && (!affected.has(id) ||
      sourceOnly && item.type==='skill' && prior.outcome!=='generated')) {
      if (prior.outcome === 'generated') {
        entries.push(generatedEntry(previous, prior))
        preview(id, targetFiles(parent, prior))
      }
      outcomes.push(prior)
      continue
    }
    if (item.decision === 'skip') {outcomes.push({id, outcome: 'skip', reason: item.reason}); continue}
    if (item.decision === 'reuse') {outcomes.push(references.find(o => o.id === id)!); continue}
    const dependencies = item.requires.map(key => outcomes.find(o => o.id === key)!)
    let bindings: Binding[]
    try {
      const missing = dependencies.filter(d => !d.entryId)
      assert(!missing.length, '缺少必需依赖 ' + missing.map(d => d.id).join(', '))
      bindings = bindTools(item, [...outcomes, ...references])
    } catch (error) {outcomes.push({id, outcome: 'blocked', reason: installationDiagnostic(error)}); continue}
    try {
      const resources = resourceFields(mergeResources(item.requiredResources, ...dependencies.map(d => d.requiredResources)))
      const ready = independent.get(id)
      if (ready?.status === 'rejected') throw ready.reason
      const next=sourceOnly && item.type==='skill' ?
        refreshCaller({...item,...resources},bindings,parent!,previous!,prior!) :
        ready ? ready.value : await produce({...item, ...resources}, routingPlan, draft, input, bindings, repair)
      const {files, entry, ...interfaces}=next
      const output: Outcome = {id, outcome: 'generated', files: preview(id, files), bindings, ...interfaces, ...resources,
        entryId: userEntryId(entry.type, entry.stable_id), version: snapshotDigest({entry, files})}
      if (entry.type === 'dsh-plugin' && routingPlan.items.some(t => t.skill?.toolRefs.includes('tool:' + id))) {
        const artifact = {schemaVersion: 1 as const, entryId: output.entryId!, entryVersion: output.version!,
          files: files.map(f => ({path: f.filename, content: f.content})).sort((a, b) => a.path.localeCompare(b.path))}
        try {output.tool = await observeDraftTool({...artifact, digest: snapshotDigest(artifact)})}
        catch (error) {output.precheckWarning = [output.precheckWarning, installationDiagnostic(error)].filter(Boolean).join('，')}
      }
      output.review = securityReview(item, routingPlan, output, dependencies)
      outcomes.push(output)
      entries.push(entry)
    } catch (error) {
      if (repair && error instanceof DshTaskInterruption) throw error
      const reason=installationDiagnostic(error)
      if(error instanceof MissingSkillExecution) {
        const precheckGap={...error.gap,operation:installationDiagnostic(error.gap.operation)}
        outcomes.push({id,outcome:'blocked',reason,precheckGap})
      }else outcomes.push({id,outcome:'failed',reason})
    }
  }
  const progress = generationProgress(receipt)
  const summary = ['复用 ' + progress.reused, ...(progress.planned ? ['新建 ' + progress.generated + '/' + progress.planned] : []),
    '警告 ' + progress.warnings, '失败 ' + progress.failed, '阻塞 ' + progress.blocked, '跳过 ' + progress.skipped, '待确认 ' + progress.pending].join('，')
  if (!progress.generated && !progress.reused) {
    receipt.missing.push(...[...outcomes,...unassignedNeeds(routingPlan)].map(o => o.id + ' ' + o.reason))
  }
  const sources = [...input.materials.map(m => ({kind: 'paper', title: m.name, url: paperMaterialSource(m)})),
    ...routeSources(input).probes.flatMap(p => p.revision ? [{kind: 'repository', title: p.repo, url: p.repository, revision: p.revision}] : [])]
  return {route: 'auto', summary, missing: receipt.missing, sources, receipt, input: [
    {filename: 'routing-plan.json', content: JSON.stringify(routingPlan, null, 2)},
    {filename: 'generation-results.json', content: JSON.stringify(outcomes, null, 2)}, ...previews]}
}

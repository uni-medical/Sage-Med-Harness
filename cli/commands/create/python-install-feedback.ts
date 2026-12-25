// LOCKED: false
import type {AuthorSession,DshTaskInterruption} from './paper2plugin/dsh-session.js'
import assert from 'node:assert/strict'
import {readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {assertIntakePath,intakeHash,readIntakeFile} from '../../core/shared/fs-lock.js'
import type {UserInstallationCheck} from '../../core/catalog/user-inventory.js'
import {loadOptionalSettings} from '../metaharness/settings.js'
import {BatchQuotaPause,providerAction,ProviderAuthPause,requireModelKey} from '../metaharness/batch-quota.js'
import {object,parseUnambiguousJson} from '../metaharness/manifest.js'
import {assertSecretFreeInstallSource} from '../../core/installer/engine/install-execution.js'
import {maxProposals} from './paper2plugin/admission-loop.js'
import {section} from './paper2plugin/prompt-section.js'
import {paperPrompts} from './paper2plugin/prompt-text.js'
import {pythonImportRequirements,type PythonDependency} from './paper2plugin/python-project.js'
import type {ImportFailure} from './generated-python-install.js'
import type {WheelExclusions,VersionConflict} from './python-wheel-recovery.js'
import {distributionRelease,pipConflicts,pythonPinChanges,wheelMinor,type WheelConflict,type WheelLock} from './python-wheels.js'

// A project may expose many different modules and functions. Share only
// successful lock identities for this invocation and this immutable package
// scope. Each sibling must still pass matchingLocks and DSH selection itself.
export type VerifiedPythonLocks=Map<string,Set<string>>
export function pythonEnvironmentKey({repository,revision,directory,project}:
    import('./generated-python-install.js').GeneratedPythonArtifact['spec']) {
  return snapshotDigest({repository,revision,directory,root:project?.root ?? directory})
}

export type PythonIssue =
  | {kind:'missing-module';module:string}
  | {kind:'missing-distribution';distribution:string}
  | ({kind:'import-api'} & ImportFailure)
  | {kind:'pip-check'|'import-version';conflicts:WheelConflict[]}
  | {kind:'venv-setup';python:string}

export function pythonIssue(row:{missingPythonModules?:string[];missingPythonDistribution?:string;failedImport?:ImportFailure;wheelConflict?:WheelConflict[];unavailableVenv?:string}):PythonIssue|undefined {
  if (row.missingPythonModules?.length) return {kind:'missing-module',module:row.missingPythonModules[0]!}
  if (row.missingPythonDistribution) return {kind:'missing-distribution',distribution:row.missingPythonDistribution}
  if (row.failedImport) return {kind:'import-api',module:row.failedImport.module,symbol:row.failedImport.symbol,
    ...(row.failedImport.access==='attribute'?{access:'attribute'}:{})}
  if (row.unavailableVenv) return {kind:'venv-setup',python:row.unavailableVenv}
  if (row.wheelConflict) return {kind:row.wheelConflict[0]?.observedAt==='import'?'import-version':'pip-check',conflicts:row.wheelConflict}
}

export interface PythonInstallFailure {
  reportSha256:string
  lockSha256?:string
  issue:PythonIssue
  missingModules?:string[]
}

function readObservedFailure(report:Record<string,unknown>,reportSha256:string):PythonInstallFailure|undefined {
  const {missingPythonModules,missingPythonDistribution,failedImport,unavailableVenv,wheelConflict,
    attemptedWheelLockSha256:lockSha256}=report
  assert(lockSha256===undefined || typeof lockSha256==='string' && /^[a-f0-9]{64}$/.test(lockSha256))
  let issue:PythonIssue|undefined,missingModules:string[]|undefined
  if(missingPythonModules!==undefined){
    assert(Array.isArray(missingPythonModules) && missingPythonModules.length>0 && missingPythonModules.length<=128)
    missingModules=pythonImportRequirements([],missingPythonModules).slice(0,32).map(row=>row.module)
    issue={kind:'missing-module',module:missingModules[0]!}
  }else if(missingPythonDistribution!==undefined){
    assert(typeof missingPythonDistribution==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(missingPythonDistribution))
    issue={kind:'missing-distribution',distribution:missingPythonDistribution}
  }else if(failedImport!==undefined){
    const {module,symbol,access}=object(failedImport,['module','symbol','access'])
    assert(typeof module==='string' && typeof symbol==='string' && /^[a-zA-Z_]\w{0,119}$/.test(symbol) &&
      (access===undefined || access==='attribute'))
    pythonImportRequirements([],[module])
    issue={kind:'import-api',module,symbol,...(access?{access}:{})}
  }else if(unavailableVenv!==undefined){
    assert(typeof unavailableVenv==='string' && /^3\.\d{1,2}$/.test(unavailableVenv))
    issue={kind:'venv-setup',python:unavailableVenv}
  }else if(wheelConflict!==undefined){
    assert(Array.isArray(wheelConflict) && wheelConflict.length>0 && wheelConflict.length<=8)
    const conflicts=wheelConflict.map((value):WheelConflict=>{
      const {owner,required,installed,observedAt}=object(value,['owner','required','installed','observedAt'])
      assert(typeof owner==='string' && typeof required==='string' &&
        (installed===null || typeof installed==='string') && (observedAt===undefined || observedAt==='import'))
      const [name,version]=owner.split('==')
      const [dependency,release]=installed?.split('==')??[]
      // Reuse the installer's closed pip diagnostic parser. Historical
      // reports cannot introduce new package names or free-form messages.
      const parsed=pipConflicts(installed===null ?
        name+' '+version+' requires '+required+', which is not installed.' :
        name+' '+version+' has requirement '+required+', but you have '+dependency+' '+release+'.')
      assert(parsed.length===1 && parsed[0]!.owner===owner && parsed[0]!.required===required &&
        parsed[0]!.installed===installed)
      return {...parsed[0]!,...(observedAt?{observedAt:'import' as const}:{})}
    })
    issue={kind:conflicts[0]!.observedAt==='import'?'import-version':'pip-check',conflicts}
  }
  if(!issue)return
  const result={reportSha256,...(lockSha256?{lockSha256}:{}),issue,...(missingModules?{missingModules}:{})}
  assertSecretFreeInstallSource(JSON.stringify(result))
  return result
}

// Completed installation reports already live in the Entry's check directory.
// Recover the previous observations for the same version and check policy
// before proposing another environment, including after an explicit resume.
export async function previousPythonInstallations(root:string,entryId:string,check:UserInstallationCheck) {
  assert(/^cli:user\/added\/[a-f0-9]{24}$/.test(entryId))
  const base='checks/'+entryId.split('/').at(-1)!
  const attempt=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
  const currentPath=check.report.split('/')
  assert(currentPath.length===4 && currentPath.slice(0,2).join('/')===base &&
    attempt.test(currentPath[2]!) && currentPath[3]==='result.json')
  const read=async(path:string)=> {
    const bytes=await readIntakeFile(path,true,16*1024*1024)
    if(bytes)return {report:object(parseUnambiguousJson(bytes.toString('utf8'))),sha256:intakeHash(bytes)}
  }
  const current=await read(join(root,check.report))
  assert(current?.sha256===check.reportSha256 && current.report.entryId===entryId &&
    current.report.entryVersion===check.entryVersion && current.report.status==='failed')
  const scope=(report:Record<string,unknown>)=>snapshotDigest({
    entryId:report.entryId,version:report.entryVersion,source:report.source,platform:report.platform,
    policy:report.pythonPolicySha256??null,grants:report.pythonGrantedRefs??[],cache:report.pythonCacheFiles??[],
  })
  const identity=scope(current.report),dir=join(root,base)
  await assertIntakePath(dir)
  const observations:Array<{checkedAt:string;failure:PythonInstallFailure}>=[]
  for(const item of await readdir(dir,{withFileTypes:true})){
    if(!item.isDirectory() || !attempt.test(item.name) || item.name===currentPath[2])continue
    try{
      const prior=await read(join(dir,item.name,'result.json'))
      if(!prior || prior.report.kind!=='dsh-med-user-entry-install-check' || prior.report.status!=='failed' ||
        prior.report.preconditionOnly || typeof prior.report.checkedAt!=='string' ||
        !Number.isFinite(Date.parse(prior.report.checkedAt)) || scope(prior.report)!==identity)continue
      const failure=readObservedFailure(prior.report,prior.sha256)
      if(failure)observations.push({checkedAt:prior.report.checkedAt,failure})
    }catch{
      // An unreadable historical observation supplies no repair evidence.
      // The current installation is still independently checked.
    }
  }
  observations.sort((a,b)=>b.checkedAt.localeCompare(a.checkedAt) || a.failure.reportSha256.localeCompare(b.failure.reportSha256))
  const distinct=new Map<string,PythonInstallFailure>()
  for(const {failure} of observations){
    const {reportSha256,...facts}=failure
    const key=snapshotDigest(facts)
    if(!distinct.has(key))distinct.set(key,failure)
  }
  const selected:PythonInstallFailure[]=[]
  let bytes=0
  for(const failure of distinct.values()){
    const size=Buffer.byteLength(JSON.stringify(failure))+1
    if(selected.length>=32 || bytes+size>16*1024)break
    selected.push(failure)
    bytes+=size
  }
  return selected.reverse()
}

type Selection={by:'model'|'local'|'unavailable'|'rejected'|'declined';proposals:number;rejections:number}
export type PythonDecision=Selection & {interruption?:Pick<DshTaskInterruption,'kind'|'attempts'|'retryable'>;sessions?:AuthorSession[];issue:PythonIssue;from?:string;to?:string;choices:number;choiceDigests:string[];selectedChoice?:number;excluded?:WheelExclusions;versionConflicts?:VersionConflict[];uncoveredModules?:string[];splitImports?:true;importCoverage?:{total:number;perChoice:number};pinChanges?:ReturnType<typeof pythonPinChanges>;previousInstallations?:PythonInstallFailure[]}
interface Context {
  issue:PythonIssue
  required:string[]
  observed?:readonly string[]
  dependencies:PythonDependency[]
  prior:PythonDecision[]
  previousInstallations?:PythonInstallFailure[]
  locks:WheelLock[]
  previous?:string
  verified?:string
  importCoverage?:PythonDecision['importCoverage']
  splitImports?:true
  uncoveredModules?:string[]
  unconfirmedImports?:ReadonlyMap<string,string[]>
  recordedProviders?:ReadonlyArray<{root:string;projects:string[]}>
}
type Ask=(prompt:string)=>Promise<unknown>

// No upstream messages, local paths, code, cases, settings, environment values
// or model-written actions. Only the position in this immutable shortlist is actionable.
function releases(lock:WheelLock) {
  return lock.wheels.flatMap(w=>{
    const hit=/^([a-zA-Z0-9][\w.]{0,100})-([0-9][\w.+!]{0,50})-/.exec(w.name)
    return hit ? [hit[1]+'=='+hit[2]] : []
  })
}

// A single lock can cover the immediate exception while all inspected
// environments still miss a later import. Pass the same facts to the
// author and the local decision log, including when DSH declines.
function coverageFacts(context:Context) {
  const {importCoverage,splitImports,uncoveredModules}=context
  if (uncoveredModules?.length) {
    const observed=new Set([...context.required,...(context.observed??[])])
    assert(!splitImports && uncoveredModules.length<=32 && new Set(uncoveredModules).size===uncoveredModules.length &&
      uncoveredModules.every(m=>observed.has(m)),'invalid uncovered Python imports')
    pythonImportRequirements([],uncoveredModules)
  }
  return {...(importCoverage?{importCoverage}:{}),...(splitImports?{splitImports}:{}),
    ...(uncoveredModules?.length?{uncoveredModules}:{})}
}

export function pythonFeedback(context:Context,choices:WheelLock[]) {
  const previous=context.locks.find(l=>l.digest===context.previous)
  const versions=new Set(previous ? releases(previous) : [])
  const roots=new Set(context.required.map(m=>m.split('.')[0]!))
  const applicable=context.dependencies.filter(d=>roots.has(d.module) || d.scope==='direct')
  const observed=pythonImportRequirements(context.dependencies,[...context.required,...(context.observed??[])]).slice(0,32)
  const recordedProviders=context.recordedProviders?.filter(h=>observed.some(row=>
    !row.requirement && row.module.split('.')[0]===h.root)).map(({root,projects})=>({root,projects:projects.slice(0,8)}))
  return {
    issue:context.issue,
    required:context.required,
    ...(observed.length?{observedImports:observed}:{}),
    ...(recordedProviders?.length?{recordedTopLevelImports:recordedProviders}:{}),
    ...coverageFacts(context),
    declared:applicable.flatMap(d=>d.declaration?[d.declaration.requirement]:[]).slice(0,64),
    directImports:applicable.map(d=>d.module).slice(0,64),
    ...(context.previousInstallations?.length?{previousInstallations:context.previousInstallations.map(
      ({reportSha256,lockSha256,...failure})=>({report:reportSha256.slice(0,12),...(lockSha256?{lock:lockSha256.slice(0,12)}:{}),...failure}))}:{}),
    history:context.prior.map((d,i)=>({
      round:i+1,issue:d.issue,attempted:d.to?.slice(0,12),from:d.from?.slice(0,12),
      decision:d.by,rejectedProposals:d.rejections,
      ...(d.to?{nextIssue:context.prior[i+1]?.issue??context.issue}:{})
    })),
    current:previous ? {id:previous.digest.slice(0,12),python:wheelMinor(previous),packages:[...versions].slice(0,128)} : null,
    choices:choices.map((lock,i)=>{
      const names=releases(lock)
      const unconfirmed=context.unconfirmedImports?.get(lock.digest)
      const pinChanges=pythonPinChanges(context.dependencies,lock.wheels.map(w=>w.name))
      // The exact match must remain visible even when the package diff is truncated.
      const metadataVersion=context.issue.kind==='missing-distribution'
        ? distributionRelease(context.issue.distribution,lock.wheels.map(w=>w.name)) : undefined
      return {choice:i+1,python:wheelMinor(lock),count:lock.wheels.length,
        ...(unconfirmed?.length ? {unconfirmedImports:unconfirmed} : {}),
        ...(metadataVersion?{metadataVersion}:{}),
        ...(context.verified===lock.digest?{verifiedForProject:true}:{}),...(pinChanges.length?{pinChanges}:{}),
        addedOrChanged:names.filter(n=>!versions.has(n)).slice(0,128),
        removedOrChanged:[...versions].filter(n=>!names.includes(n)).slice(0,64)}
    })
  }
}

async function configuredModel(sessions:AuthorSession[]):Promise<Ask|undefined> {
  const settings=await loadOptionalSettings()
  if (!settings) return
  // A missing credential stops this batch before a proposal is counted.
  await requireModelKey(settings.keyEnv)
  const {extractJsonObject}=await import('./paper2plugin/index.js')
  const {callDshAuthor}=await import('./paper2plugin/dsh-session.js')
  return async prompt=>{
    const response=await callDshAuthor('5-05-environment',prompt,settings,sessions)
    try {
      const data=extractJsonObject(response.content)
      response.session.jsonSha256=snapshotDigest(data)
      return data
    } catch {return null}
  }
}

// Replaying an installed or explicitly supplied lock does not call this
// function. Any new choice during repair must originate in DSH, including
// a single eligible lock or one previously tested on a sibling entry.
export async function chooseEnvironment(context:Context,matches:WheelLock[],offline:boolean,ask?:Ask) {
  const used=new Set([context.previous,...context.prior.map(p=>p.to)])
  const previousFailures=new Set(context.previousInstallations?.map(row=>row.lockSha256)??[])
  const available=matches.filter(lock=>!used.has(lock.digest))
    .sort((a,b)=>Number(previousFailures.has(a.digest))-Number(previousFailures.has(b.digest)))
  const verified=available.find(lock=>lock.digest===context.verified)
  // Keep a verified environment visible even if the shortlist is full.
  const choices=(verified ? [verified,...available.filter(l=>l!==verified)] : available).slice(0,16)
  const {issue,previous:from}=context
  let proposals=0,rejections=0
  const sessions:AuthorSession[]=[]
  function result(...[by,lock]:['model',WheelLock] | [Exclude<Selection['by'],'model'>]) {
    const decision:PythonDecision={by,proposals,rejections,issue,choices:choices.length,
      ...coverageFacts(context),
      choiceDigests:choices.map(choice=>choice.digest),...(sessions.length?{sessions}:{}),
      ...(context.previousInstallations?.length?{previousInstallations:context.previousInstallations}:{}),
      ...(from?{from}:{}),...(lock?{to:lock.digest,selectedChoice:choices.indexOf(lock)+1}:{})}
    if (lock) {
      const changes=pythonPinChanges(context.dependencies,lock.wheels.map(w=>w.name))
      if (changes.length) decision.pinChanges=changes
    }
    return {lock,decision}
  }
  if (!choices.length) return result('local')
  if (offline || process.env.DSH_MED_OFFLINE==='1') return result('unavailable')
  try {
    ask??=await configuredModel(sessions)
    if (!ask) return result('unavailable')
    const facts=pythonFeedback(context,choices)
    for (let i=0;i<maxProposals;i++) {
      const feedback=section('installation_feedback',{...facts,...(i?{
        rejected:{attempt:i,reason:'只允许 choice 一个键，取值为 1 到 '+choices.length+' 的整数。缺少足够依据时返回 null。'}
      }:{})})
      const prompt=feedback+'\n'+paperPrompts['5-05-environment']
      const data=JSON.stringify(facts)
      assert(data.length<=128*1024 && !/sk-[A-Za-z0-9_-]+/i.test(data),'unsafe model input')
      assertSecretFreeInstallSource(data)
      proposals++
      const response=await ask(prompt)
      try {
        const {choice}=object(response,['choice'])
        if (choice===null) return result('declined')
        assert(typeof choice==='number' && Number.isSafeInteger(choice) && choice>0 && choice<=choices.length)
        return result('model',choices[choice-1]!)
      } catch {rejections++}
    }
    return result('rejected')
  } catch (error) {
    const out=result('unavailable')
    const {DshTaskInterruption}=await import('./paper2plugin/dsh-session.js')
    if (error instanceof ProviderAuthPause) {
      out.decision.interruption={kind:'provider-auth',attempts:0,retryable:true}
    } else if (error instanceof BatchQuotaPause) {
      out.decision.interruption={kind:'quota',attempts:0,retryable:true}
    } else if (error instanceof DshTaskInterruption) {
      const {kind,attempts,retryable}=error
      out.decision.interruption={kind,attempts,retryable}
    }
    return out
  }
}

// A stalled model call is not evidence that a reviewed wheel set failed.
// Never include a provider error string or select a lock on DSH's behalf.
export function environmentUnavailable({choices,interruption}:PythonDecision) {
  const prefix='有 '+choices+' 个可用环境，'
  if (!interruption) return prefix+'DSH 未能完成选择，已保留当前配置。请检查具名 Profile 和服务可用性。'
  const {kind,attempts}=interruption
  const cause={
    'rate-limit':'DSH 请求被限流（RATE_LIMIT）',quota:'DSH 排队或配额等待超过时限',
    'provider-quota':providerAction('provider-quota','（QUOTA）'),
    'provider-auth':providerAction('provider-auth','（AUTH）'),
    timeout:'DSH 请求超时',truncated:'DSH 回复被截断',provider:'DSH 服务未完成请求',
  }[kind]
  return prefix+cause+'。本次请求已尝试 '+attempts+' 次，未切换依赖锁。恢复后对原组件重试安装。'
}

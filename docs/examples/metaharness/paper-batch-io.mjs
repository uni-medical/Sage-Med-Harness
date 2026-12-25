// LOCKED: false
import assert from 'node:assert/strict'
import {join, resolve} from 'node:path'
import {mkdir} from 'node:fs/promises'
import {assertIntakePath, intakeHash, readIntakeFile} from '../../../dist/core/shared/fs-lock.js'
import {localJobs,localCapacity,settleLimited} from '../../../dist/core/shared/parallel.js'
import {setTimeout as delay} from 'node:timers/promises'
import {redactInstallDiagnostic} from '../../../dist/core/installer/engine/install-execution.js'
import {atomicWrite} from '../../../dist/commands/metaharness/store.js'
import {object, parseUnambiguousJson} from '../../../dist/commands/metaharness/manifest.js'
import {evidenceGap} from '../../../dist/commands/create/paper2plugin/paper-scope.js'
import {maxSkillCaseBytes} from '../../../dist/commands/create/paper2plugin/skill-cases.js'
import {affectedTargets} from '../../../dist/commands/create/paper2plugin/routing.js'
import {componentSummary, creationEndpoint} from '../../../dist/commands/create/component-status.js'

export const hash = intakeHash

// Only for independent local reads. Model quotas and the inventory writer
// have separate ownership and are never expanded by this option.
export function readJobs(value=8) {
  return localJobs(value)
}

const pressuredRead=error=>error instanceof Error && ['EMFILE','ENFILE','ENOMEM','EAGAIN'].includes(error.code)

export async function mapPaperInputs(rows,readOne,jobs) {
  const maximum=readJobs(jobs)
  const {capacity,backoff}=localCapacity(maximum)
  // Back off after the running reads drain. Successful entries, missing files
  // and validation failures retain the first result and never enter a retry.
  const answers=new Array(rows.length)
  let pending=rows.map((_,i)=>i)
  for(let round=0;pending.length && round<3;round++){
    if(round)await delay(50*2**(round-1))
    const batch=await settleLimited(pending,async i=>{
      try{return await readOne(rows[i],i)}
      catch(error){
        if(pressuredRead(error))backoff()
        throw error
      }
    },maximum,capacity)
    const retry=[]
    for(const [index,result] of batch.entries()){
      const i=pending[index]
      answers[i]=result
      if(result.status==='rejected' && pressuredRead(result.reason))retry.push(i)
    }
    pending=retry
  }
  return answers.map(answer=>{
    if(answer.status==='rejected')throw answer.reason
    return answer.value
  })
}
export const digest = value => hash(JSON.stringify(value))
export const folder = (root,number) => join(root,String(number).padStart(2,'0'))
export const validHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const validTarget = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)
export const validDraft = value => typeof value === 'string' && /^a-[0-9a-f]{20}$/.test(value)
export const save = (path,value) => atomicWrite(path,JSON.stringify(value,null,2)+'\n')
export async function directory(path) {
  await assertIntakePath(path)
  await mkdir(path,{recursive:true,mode:0o700})
  await assertIntakePath(path)
}
export async function read(path,optional=false) {
  const raw = await readIntakeFile(path,optional,64*1024*1024)
  return raw ? parseUnambiguousJson(raw.toString('utf8')) : undefined
}

export async function manifest(path) {
  const bytes = await readIntakeFile(path,false,32*1024*1024)
  const {items} = object(parseUnambiguousJson(bytes.toString('utf8')))
  assert(Array.isArray(items) && items.length,'empty paper manifest')
  const numbers = new Set()
  for (const item of items) {
    assert(Number.isSafeInteger(item?.number) && item.number>=0,'invalid paper number')
    assert(!numbers.has(item.number),'duplicate paper number '+item.number)
    assert(item.route === undefined || ['auto','mechanisms'].includes(item.route),'invalid paper route')
    assert(item.offline === undefined || typeof item.offline === 'boolean','invalid offline mode')
    numbers.add(item.number)
  }
  return {items,sha256:hash(bytes)}
}

export function approvals(rows,items) {
  const numbers = new Set(items.map(r=>r.number)), byNumber = new Map()
  assert(Array.isArray(rows),'approval file must contain a reviewed array')
  for (const row of rows) {
    object(row,['number','draftId','digest','checksSha256'])
    assert(numbers.has(row.number) && validDraft(row.draftId) && validHash(row.digest) && validHash(row.checksSha256),'invalid approval')
    assert(!byNumber.has(row.number),'duplicate approval '+row.number)
    byNumber.set(row.number,row)
  }
  return byNumber
}

// Restrict only the work queue. Keep the full manifest, approvals, quota
// and report intact, and check the whole selection before starting work.
export async function retryItems(out,items,accepted,stage,only) {
  if (only===undefined) return items
  assert(/^\d{1,16}(?:,\d{1,16})*$/.test(only),'--retry-only requires comma-separated paper numbers')
  const ids=only.split(',').map(Number), selected=new Set(ids)
  assert(selected.size===ids.length,'duplicate paper number in --retry-only')
  const subset=items.filter(item=>selected.has(item.number))
  assert(subset.length===selected.size,'unknown paper number in --retry-only')
  for (const {number} of subset) {
    const dir=folder(out,number)
    const prior=await read(join(dir,stage+'.json'),true)
    assert(prior?.number===number && prior.stage===stage && Number.isSafeInteger(prior.attempt) && prior.attempt>0,
      '--retry-only needs an existing '+stage+' attempt for '+number)
    if (stage==='validate') {
      const grant=accepted.get(number)
      assert(grant,'missing approval for '+number)
      assert.deepEqual(prior.approval,grant,'previous approval changed for '+number)
      assert.deepEqual((await read(join(dir,'generate.json'))).approval,grant,'stale approval for '+number)
    }
  }
  return subset
}

export function checkedView(view,item) {
  assert(validDraft(view?.draft?.draftId) && validHash(view.review?.digest) &&
    (item.route==='mechanisms' ? view.draft.paper?.mode==='mechanisms' && !view.draft.paper.targetType :
      view.draft.paper?.targetType==='auto' && view.draft.paper.deriveFromMaterials) &&
    Boolean(view.draft.paper.offline)===(item.offline ?? false) &&
    view.draft.paper.materials.length===1 && view.draft.paper.materials[0].sha256===item.artifact.sha256,'unexpected draft or source identity')
  return view
}

// A failed implementation differs from an explicitly skipped or unsupported
// capability. Recover only an empty, unapproved draft, never a partial delivery.
export function emptyDraftRecovery(view) {
  const d=view?.draft
  if (!d || d.status!=='research-needed' || view.totalCount!==0 || view.completed ||
      d.lastBuild || d.additionApprovedDigest || !validDraft(d.draftId)) return
  if (evidenceGap(d.error)) return
  if (d.error && view.nextActions?.some(a=>a.action==='retry-planning')) return {plan:true,targets:[]}
  const targets=(view.outcomes ?? []).filter(o=>o.outcome==='failed' && validTarget(o.id) &&
    view.routingPlan?.items.some(t=>t.id===o.id && t.decision==='generate') &&
    view.nextActions?.some(a=>a.action==='revise' && a.args?.[4]==='--target' && a.args[5]===o.id)).map(o=>o.id)
  if (targets.length) return {plan:false,targets:[...new Set(targets)]}
}

// Reuse create revise's transitive dependency traversal for repeat admission.
export function downstreamTargets(view,targets) {
  const items=view.routingPlan?.items
  return new Set(items ? targets.flatMap(id=>[...affectedTargets(items,id)]) : [])
}

// A caller with its own failed check still needs that check repaired. Give
// the shared ranking function this evidence without editing the saved rows.
export function batchComponentSummary(components,checks=[]) {
  const failed=new Map(checks.filter(c=>c.error).map(c=>[c.entryId,c.target]))
  if (!failed.size) return componentSummary(components)
  const observed=components.map(c=>failed.has(c.entryId) && failed.get(c.entryId)===c.id
    ? {...c,nextAction:'prepare-checks'} : c)
  return {...componentSummary(observed),components}
}

// Scheduling never changes approval scope or a draft's admission order.
// Rank only retries of the exact reviewed document, retaining manifest order
// for ties. A missing or corrupt checkpoint still goes through processDocument.
export async function retryOrder(out,items,accepted) {
  const ranks=new Map()
  for (const item of items) {
    const grant=accepted.get(item.number)
    if (!grant) continue
    let prior
    try {prior=await read(join(folder(out,item.number),'validate.json'),true)}
    catch {continue}
    if (!prior?.retryable || !Array.isArray(prior.components) || prior.draftId!==grant.draftId ||
        prior.approval?.digest!==grant.digest || prior.approval?.checksSha256!==grant.checksSha256 ||
        !Array.isArray(prior.checks) || prior.checks.some(c=>!c || typeof c!=='object') ||
        digest(prior.checks)!==grant.checksSha256) continue
    const rows=prior.components.filter(c=>c?.status==='candidate' && typeof c.entryId==='string' &&
      (!c.pendingDependencies || Array.isArray(c.pendingDependencies) && c.pendingDependencies.every(d=>typeof d==='string')))
    const top=batchComponentSummary(rows,prior.checks).dependencyRecovery?.[0]
    if (top) ranks.set(item,top.recheck.length)
  }
  return [...items].sort((a,b)=>(ranks.get(b) ?? 0)-(ranks.get(a) ?? 0))
}

export function approval(number,view,checks) {
  return {number,draftId:view.draft.draftId,digest:view.review.digest,checksSha256:digest(checks)}
}

// Count functions by reviewed primary ID, never by the number of component
// references or by a supporting tool's admission.
export function projection(view,stopped=false,checks=[]) {
  const {components=[],routingPlan,ready=false} = view
  const byId=new Map(components.map(c=>[c.id,c]))
  assert(byId.size===components.length && components.every(c=>validTarget(c.id) &&
    ['candidate','formal'].includes(c.status) && c.entryId),'invalid auto components')
  const progress=batchComponentSummary(components,checks)
  const assessed=new Map(routingPlan?.typeAssessments?.map(a=>[a.functionId,a]))
  const functions=(routingPlan?.needs ?? []).map(n=>{
    const a=assessed.get(n.id)
    const primary=a?.primaryId ? byId.get(a.primaryId) : undefined
    return {id:n.id,primaryId:a?.primaryId ?? null,primaryStatus:primary?.status ?? null,
      pending:routingPlan.pending.includes(n.id)}
  })
  const coverage={total:functions.length,withPrimary:functions.filter(f=>f.primaryStatus).length,
    formalPrimary:functions.filter(f=>f.primaryStatus==='formal').length,pending:functions.filter(f=>f.pending).length}
  const endpoint=creationEndpoint({...progress,ready,admissionStopped:stopped || Boolean(view.endpoint)})
  return {...progress,ready,endpoint,coverage,functions}
}

export function diagnostic(error) {
  return redactInstallDiagnostic(error?.message ?? error).slice(0,900)
}

// Retry notices can precede the CLI's final JSON error on stderr. The
// command and the observation writer must agree on the authoritative body.
function readFailure(stdout,stderr) {
  const lines=stderr.split(/\r?\n/)
  let start=0
  for (const line of lines) {
    if (line.trim() && !/^DSH_MED_RATE_LIMIT \{.*\}$/.test(line)) {
      // A progress event is not an authoritative source of a draft ID.
      let event
      try {event=parseUnambiguousJson(line)} catch {break}
      if (!['info','debug','warn'].includes(event?.level) || !event.scope || !event.event || event.error) break
    }
    start++
  }
  const detail=lines.slice(start).join('\n').trim()
  let error
  for (const body of [stdout,detail]) {
    if (!body.trim()) continue
    try {
      const parsed=parseUnambiguousJson(body)
      if (parsed?.error) {error=parsed;break}
    } catch { /* use a bounded diagnostic */ }
  }
  return {error,detail}
}

export function checkDiagnostic(message) {
  if (typeof message!=='string') return
  if (!message.trimStart().startsWith('{') && !message.startsWith('DSH_MED_RATE_LIMIT ')) return message
  const {error}=readFailure('',message)
  // Only a complete error object can replace a compact diagnostic. Don't
  // search arbitrary log text or nested author data for error substrings.
  if (typeof error?.error?.message==='string') return error.error.message
}

export function cliFailure({stdout,stderr,exitCode}) {
  const {error,detail}=readFailure(stdout,stderr)
  const id=error?.draft?.draftId ?? error?.draftId
  return Object.assign(Error(diagnostic(error?.error ?? (detail || 'create failed '+exitCode))),
    {draftId:validDraft(id)?id:undefined})
}

// The compact batch record omits repair.history. Surface its last diagnosis
// directly so readers need neither model transcripts nor a missing history.
export function checkFailure(result) {
  const {review,caseAudit}=result?.repair?.history?.at(-1) ?? {}
  const reason=caseAudit?.status==='disputed' || caseAudit?.status==='unresolved' ? result?.next :
    review?.cause==='unclear' ? review.reason : undefined
  return diagnostic(result?.checkFailures?.[0]?.reason ?? result?.repair?.reason ?? reason ?? result?.next ?? 'check unavailable')
}

export async function verifyFile(path,expected) {
  const bytes=await readIntakeFile(resolve(path),false,maxSkillCaseBytes)
  assert(validHash(expected) && hash(bytes)===expected,'reviewed file changed '+path)
  return bytes
}

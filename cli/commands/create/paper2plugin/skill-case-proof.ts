// LOCKED: false
// A completed independent case preparation belongs to its reviewed task
// and frozen cases. Actual deliveries must still be run.
import assert from 'node:assert/strict'
import {mkdir} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {assertIntakePath,intakeHash,readIntakeFile,withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {loadSettings} from '../../metaharness/settings.js'
import {atomicWrite} from '../../metaharness/store.js'
import {entryAddAcceptanceDigest,loadEntryAddDraft,type EntryAddDraft} from '../entry-add-draft.js'
import {autoReceipt,type Outcome} from '../entry-add-auto.js'
import {verifyCaseAuthorBatchRecord} from './case-author-batch.js'
import type {AuthorSession} from './dsh-session.js'
import {auditIssues,caseEvidenceReceipt,exactInitialCaseAgreement,maxSkillCaseBytes,parseSkillCases,probeRevisionIdentity,reviewedCasePreparationScope,reviewedPaperPair,sourceRuleSupport} from './skill-cases.js'
import {coverageLocations,loadCasePreparationFeedback,preparationIssues,saveCasePreparationFeedback,maxFeedbackPaths,maxFeedbackPathLength,type CasePreparationFeedback} from './case-feedback.js'
import {declaredCaseField,publishedFieldDefinitions} from './skill-case-fields.js'
import {agreedSourceInputIssues,matchSourceRuleAuthors,readSourceRuleDesign,readSourceProbeRevision,ruleField,sourceRuleProbeModes,type SourceRuleDesign,type SourceProbeRevision} from './skill-rule-contract.js'
import {checkCoverage,readCoverage,stoppedAtCoverage,verifyCoverageReviewGroups,type CoverageReceipt} from './skill-coverage.js'
import type {supplementReceipt} from './case-source.js'

type RuleEvidence=NonNullable<ReturnType<typeof sourceRuleSupport>>
type Profile={profile:string;model:string}
interface ProofOptions {root?:string;profile?:Profile}
interface PreparedCaseReceipt {
  status:'consistent'
  sourceDraftId:string
  casesSha256:string
  ruleEvidence?:RuleEvidence
  sessions:AuthorSession[]
  ruleSource?:ReturnType<typeof supplementReceipt>
  resumedAuthorSessions?:string[]
}

interface PreparedSourceRuleProof extends PreparedCaseReceipt {
  mode:'source-rules'
  computations:0
  acceptanceSha256:string
  ruleEvidence:RuleEvidence
  ruleDesign:SourceRuleDesign[]
  probeRevision?:SourceProbeRevision
}

interface PreparedFixedCaseProof extends PreparedCaseReceipt {
  computations:1|2
  coverage?:CoverageReceipt
  probeRevision?:SourceProbeRevision|{parentDraftId:string;reason:'inputIssue'}
}

export type PreparedCaseProof=PreparedSourceRuleProof|PreparedFixedCaseProof
type UnresolvedCoverage=Omit<PreparedFixedCaseProof,'status'|'coverage'>&{
  status:'unresolved';coverage:CoverageReceipt;issues:['coverage'];disputed:string[];reason:string
}
type CoverageCompletion={receipt:CoverageReceipt;resumedAuthorSessions:string[]}

const hash=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)

async function taskContext(draft:EntryAddDraft,target:Outcome,file:string,root:string) {
  const bytes=(await readIntakeFile(file,false,maxSkillCaseBytes))!
  const cases=parseSkillCases(bytes.toString('utf8'))
  if(!await reviewedPaperPair(draft,target,cases,join(root,'drafts')))return
  const key={targetId:target.id,taskSha256:probeRevisionIdentity(draft,target),casesSha256:intakeHash(bytes)}
  return {draft,target,cases,root,key,path:join(root,'repairs','case-proofs',snapshotDigest(key)+'.json'),directory:dirname(resolve(file))}
}

type TaskContext=NonNullable<Awaited<ReturnType<typeof taskContext>>>

async function proofContext(context:TaskContext,sourceDraftId:unknown) {
  assert(typeof sourceDraftId==='string'&&/^a-[a-f0-9]{20}$/.test(sourceDraftId),'invalid case preparation origin')
  const {draft,target,cases,root,key}=context
  const source=await reviewedPaperPair(draft,target,cases,join(root,'drafts'),undefined,sourceDraftId)
  assert(source&&source.sourceDraftId===sourceDraftId,'case preparation does not belong to the reviewed task')
  const origin=sourceDraftId===draft.draftId?draft:await loadEntryAddDraft(sourceDraftId,join(root,'drafts'))
  return {...context,source,origin,scope:{...key,draftId:sourceDraftId,reviewDigest:entryAddAcceptanceDigest(origin)}}
}
type ProofContext=Awaited<ReturnType<typeof proofContext>>

async function checkSessions(raw:unknown,stages:readonly string[],context:ProofContext,profile:Profile,ids:Set<string>) {
  assert(Array.isArray(raw)&&raw.length,'missing independent case authors')
  const sessions:AuthorSession[]=[]
  for(const value of raw){
    const s=object(value,['stage','sessionId','profile','model','reasoningEffort','attempts','promptSha256','responseSha256','jsonSha256','batch']) as unknown as AuthorSession
    assert(stages.includes(s.stage)&&typeof s.sessionId==='string'&&s.sessionId&&
      !ids.has(s.sessionId)&&s.profile===profile.profile&&s.model===profile.model&&
      (s.reasoningEffort===undefined||['off','high'].includes(s.reasoningEffort))&&
      Number.isSafeInteger(s.attempts)&&s.attempts>=1&&s.attempts<=6&&hash(s.promptSha256)&&hash(s.responseSha256)&&
      (s.jsonSha256===undefined||hash(s.jsonSha256)),'invalid prepared case author')
    if(s.batch!==undefined)await verifyCaseAuthorBatchRecord(context.directory,s)
    ids.add(s.sessionId)
    sessions.push(s)
  }
  return sessions
}

async function checkedCoverage(raw:unknown,context:ProofContext,profile:Profile,ids:Set<string>,complete:boolean,current:boolean) {
  const {cases,source}=context
  const coverage=object(raw,['criteriaSha256','inputsSha256','fieldsSha256','assignments','sessions','reviewGroups'])
  const inputs=parseUnambiguousJson(cases.input) as Array<{input:string;fields:Record<string,string>}>
  const fields=inputs[0]!.fields
  assert(coverage.criteriaSha256===snapshotDigest(source.criteria)&&coverage.inputsSha256===snapshotDigest(source.inputs)&&
    coverage.fieldsSha256===snapshotDigest(fields)&&Array.isArray(coverage.assignments),'prepared result coverage changed')
  const units=coverage.assignments.some(row=>row?.units!==undefined)
  const assignments=readCoverage({coverage:coverage.assignments},source.criteria,fields,current||units?source.inputs:undefined)
  assert.deepEqual(coverage.assignments,assignments)
  const sessions=await checkSessions(coverage.sessions,['5-03-cases'],context,profile,ids)
  assert(!complete||assignments.every(row=>!row.missing.length),'prepared result coverage incomplete')
  verifyCoverageReviewGroups(assignments,sessions,coverage.reviewGroups)
  return coverage as unknown as CoverageReceipt
}

async function rememberPreparationFeedback(context:ProofContext,feedback:CasePreparationFeedback) {
  const outcome=autoReceipt(context.origin)?.outcomes.find(row=>row.id===context.target.id)
  assert(outcome,'missing case preparation target')
  const scope=await reviewedCasePreparationScope(context.origin,outcome,context.cases.ruleSupplement)
  assert(scope.criteriaSha256===snapshotDigest(context.source.criteria),'case feedback requirements changed')
  const previous=await loadCasePreparationFeedback(scope,context.root)
  if(!previous.some(row=>snapshotDigest(row)===snapshotDigest(feedback)))
    await saveCasePreparationFeedback(scope,feedback,context.root)
  return {scope,feedback}
}

// Keep literal missing requirements tied to the same frozen paper and
// field contract. A later preparation can address them without seeing the
// earlier reference answers or a task's actual response.
async function rememberCoverageFeedback(context:ProofContext,coverage:CoverageReceipt) {
  const requirementIds=coverage.assignments.filter(row=>row.missing.length).map(row=>row.id)
  if(!requirementIds.length)return
  return rememberPreparationFeedback(context,{kind:'coverage',requirementIds:requirementIds.slice(0,64),fieldIssues:['scope'],
    ...coverageLocations(context.source.criteria,coverage.assignments)})
}

/** Preserve the diagnoses of a completed independent review of frozen cases. */
export async function rememberReviewedCaseAudit(draft:EntryAddDraft,target:Outcome,file:string,
    raw:unknown,options:ProofOptions={}) {
  const task=await taskContext(draft,target,file,options.root??defaultUserInventoryRoot())
  assert(task,'expected a reviewed case pair')
  if(task.cases.acceptance){
    const audit=object(raw,['status','computations','mode','casesSha256','sourceDraftId','acceptanceSha256',
      'ruleDesign','sessions','probeModes','resumedAuthorSessions','issues','disputed','reason'])
    assert(audit.status==='unresolved'&&audit.mode==='source-rules'&&audit.computations===0&&
      audit.casesSha256===task.key.casesSha256&&audit.acceptanceSha256===snapshotDigest(task.cases.acceptance)&&
      Array.isArray(audit.ruleDesign)&&audit.ruleDesign.length===2,'expected an unresolved review of these source rules')
    assert.deepEqual(audit.issues,['unavailable'])
    assert.deepEqual(audit.disputed,Object.keys(task.cases.ruleEvidence!))
    const context=await proofContext(task,audit.sourceDraftId),{source}=context
    const visible=new Set(source.index.keys())
    const decisions=audit.ruleDesign.map((value,i)=>readSourceRuleDesign(value,
      i?[...source.criteria].reverse():source.criteria,visible,false,i?[...source.inputs].reverse():source.inputs))
    assert.deepEqual(decisions,audit.ruleDesign)
    const profile=options.profile??await loadSettings()
    const sessions=await checkSessions(audit.sessions,['5-03-cases'],context,profile,new Set())
    matchSourceRuleAuthors(decisions,sessions)
    const issues=agreedSourceInputIssues(decisions)
    if(!issues)return
    assert(audit.probeModes===undefined,'an unresolved input review cannot establish execution modes')
    const requirementIds=source.criteria.filter(({id})=>Object.hasOwn(issues,ruleField(id))).map(({id})=>id)
    return rememberPreparationFeedback(context,{kind:'input',issues:['inputIssue'],requirementIds,
      affectedFields:requirementIds.map(ruleField)})
  }
  const audit=object(raw,['status','computations','sourceDraftId','casesSha256','sessions','coverage',
    'issues','reason','disputed','affectedPaths','inputIssues','ruleLookup','resumedAuthorSessions'])
  const scopeOnly=stoppedAtCoverage(audit)
  assert(audit.status==='unresolved'&&(audit.computations===2||scopeOnly)&&audit.casesSha256===task.key.casesSha256,
    'expected an unresolved independent audit of these cases')
  const context=await proofContext(task,audit.sourceDraftId)
  const profile=options.profile??await loadSettings(),ids=new Set<string>()
  if(!scopeOnly){
    const sessions=await checkSessions(audit.sessions,['5-03-recompute'],context,profile,ids)
    assert(sessions.length>=2&&new Set(sessions.map(s=>s.promptSha256)).size>=2,'missing independent calculations')
  }
  const issues=audit.issues as NonNullable<CasePreparationFeedback['issues']>
  assert(Array.isArray(issues)&&issues.length&&new Set(issues).size===issues.length&&
    issues.every(issue=>preparationIssues.includes(issue)),'invalid unresolved audit diagnoses')
  const [{fields}]=parseUnambiguousJson(task.cases.input) as [{fields:Record<string,string>}]
  const names=audit.disputed
  assert(Array.isArray(names)&&names.length&&new Set(names).size===names.length&&
    names.every(name=>typeof name==='string'&&Object.hasOwn(fields,name)),'audit fields changed')
  const paths=audit.affectedPaths
  if(paths!==undefined){
    const definitions=publishedFieldDefinitions(fields)
    assert(issues.length===1&&['disagreement','precision'].includes(issues[0]!)&&
      Array.isArray(paths)&&paths.length&&paths.length<=maxFeedbackPaths&&
      paths.every(path=>typeof path==='string'&&path.length<=maxFeedbackPathLength&&declaredCaseField(definitions,path)),
      'audit paths must be declared calculation columns')
  }
  if(scopeOnly)assert.deepEqual(names,Object.keys(fields),'incomplete coverage must retain the public contract')
  const coverage=audit.coverage===undefined?undefined:await checkedCoverage(audit.coverage,context,profile,ids,false,scopeOnly)
  if(issues.includes('coverage')){
    assert(coverage,'unresolved coverage lacks its independent receipt')
    const feedback=await rememberCoverageFeedback(context,coverage)
    assert(feedback,'unresolved coverage lacks a literal requirement gap')
    return feedback
  }
  const requirementIds=coverage?.assignments.filter(row=>row.fields.some(name=>names.includes(name))).map(row=>row.id)
  const kind=issues.includes('unavailable')?'evidence':issues.includes('inputIssue')?'input':
    issues.includes('invalid')?'validation':'calculation'
  const fieldIssues:CasePreparationFeedback['fieldIssues']=kind==='calculation'&&issues.includes('disagreement')?['condition']:undefined
  return rememberPreparationFeedback(context,{kind,issues,affectedFields:names as string[],...(requirementIds?.length?{requirementIds:requirementIds.slice(0,64)}:{}),
    ...(paths?{affectedPaths:paths}:{}),...(fieldIssues?{fieldIssues}:{})})
}

export async function rememberReviewedCoverageGap(draft:EntryAddDraft,target:Outcome,file:string,
    prepared:unknown,adverse:unknown,options:ProofOptions={}) {
  const task=await taskContext(draft,target,file,options.root??defaultUserInventoryRoot())
  assert(task&&!task.cases.acceptance,'expected a reviewed fixed case pair')
  const context=await proofContext(task,object(prepared).sourceDraftId)
  const profile=options.profile??await loadSettings()
  const proof=await checkProof(prepared,context,profile)
  assert(!('mode' in proof),'expected fixed case calculations')
  const ids=new Set([...proof.sessions,...(proof.coverage?.sessions??[])].map(s=>s.sessionId))
  const coverage=await checkedCoverage(adverse,context,profile,ids,false,true)
  const feedback=await rememberCoverageFeedback(context,coverage)
  assert(feedback,'an independently reported requirement gap is required')
  return feedback
}

async function checkProof(raw:unknown,context:ProofContext,profile:Profile):Promise<PreparedCaseProof> {
  const {cases,source,scope,origin}=context
  const row=object(raw,['status','computations','sourceDraftId','casesSha256','ruleEvidence','sessions','ruleSource',
    'resumedAuthorSessions','probeRevision',...(cases.acceptance?['mode','acceptanceSha256','ruleDesign']:['coverage'])])
  assert(row.status==='consistent'&&row.sourceDraftId===scope.draftId&&row.casesSha256===scope.casesSha256,
    'prepared case scope changed')
  const receipt=caseEvidenceReceipt(cases)
  for(const key of ['acceptanceSha256','ruleEvidence','ruleSource'] as const)
    assert.deepEqual(row[key],receipt[key],'prepared case evidence changed')
  const ids=new Set<string>()
  const stages=['5-03-cases','5-03-recompute']
  let reviewedInput:unknown
  if(row.probeRevision!==undefined){
    const revision=object(row.probeRevision,['parentDraftId','reason','ruleDesign'])
    assert(revision.parentDraftId===origin.parentDraftId&&revision.reason==='inputIssue','input review changed')
    if(cases.acceptance||revision.ruleDesign!==undefined)reviewedInput=row.probeRevision
    stages.push('4-01','4-02','4-03')
  }
  const sessions=await checkSessions(row.sessions,stages,context,profile,ids)
  const visible=new Set(source.index.map((_,i)=>i))
  if(reviewedInput!==undefined){
    const revision=readSourceProbeRevision(reviewedInput,source.criteria,visible,sessions)
    assert.deepEqual(reviewedInput,revision)
    const parent=await loadEntryAddDraft(revision.parentDraftId,join(context.root,'drafts'))
    const prior=autoReceipt(parent)?.outcomes.find(item=>item.id===context.target.id)
    const current=autoReceipt(origin)?.outcomes.find(item=>item.id===context.target.id)
    assert(prior?.skillReview&&current?.skillReview&&
      probeRevisionIdentity(parent,prior)===probeRevisionIdentity(origin,current)&&
      source.inputs.some(input=>![prior.skillReview!.normal.input,prior.skillReview!.boundary.input].includes(input)),
      'source input revision changed the reviewed task')
  }
  if(cases.acceptance){
    assert(row.mode==='source-rules'&&row.computations===0&&Array.isArray(row.ruleDesign)&&row.ruleDesign.length===2,
      'missing prepared source-rule authors')
    const decisions=row.ruleDesign.map((value,i)=>readSourceRuleDesign(value,i?[...source.criteria].reverse():source.criteria,visible,false,i?[...source.inputs].reverse():source.inputs))
    assert.deepEqual(decisions,row.ruleDesign)
    if(cases.acceptance.probeModes)assert.deepEqual(sourceRuleProbeModes(decisions,source.criteria),cases.acceptance.probeModes,'prepared input coverage changed')
    assert.deepEqual(sourceRuleSupport(decisions,source.criteria,source.index),cases.ruleEvidence,'prepared source-rule agreement changed')
    matchSourceRuleAuthors(decisions,sessions)
  }else{
    assert((row.computations===1||row.computations===2)&&exactInitialCaseAgreement(cases,{status:'consistent',computations:row.computations,sessions}),
      'fixed answers lack exact independent agreement')
    if(row.coverage!==undefined)await checkedCoverage(row.coverage,context,profile,ids,true,false)
  }
  if(row.resumedAuthorSessions!==undefined)assert(Array.isArray(row.resumedAuthorSessions)&&row.resumedAuthorSessions.length>0&&
    new Set(row.resumedAuthorSessions).size===row.resumedAuthorSessions.length&&
    row.resumedAuthorSessions.every(id=>typeof id==='string'&&ids.has(id)),'invalid resumed case authors')
  return row as unknown as PreparedCaseProof
}

// A preparation that matched only within numeric tolerance is still checked
// by the original audit. Exact calculations can survive a later coverage gap.
function reusablePreparation(cases:TaskContext['cases'],raw:unknown) {
  const proof=object(raw)
  if(proof.status!=='consistent'||proof.previousSha256!==undefined)return false
  if(cases.acceptance)return proof.mode==='source-rules'
  return (proof.computations===1||proof.computations===2)&&Array.isArray(proof.sessions)&&
    exactInitialCaseAgreement(cases,{status:'consistent',computations:proof.computations,sessions:proof.sessions as AuthorSession[]})
}

async function savePreparation(context:ProofContext,proof:PreparedCaseProof,completion?:CoverageCompletion,owned?:()=>Promise<void>,invalidatedBy?:string) {
  const record={schemaVersion:1,scope:context.scope,proof,...(completion?{completion}:{}),...(invalidatedBy?{invalidatedBy}:{})}
  await atomicWrite(context.path,JSON.stringify({...record,sha256:snapshotDigest(record)})+'\n',owned)
}

// Batch restoration and ordinary preparation use the same receipt validator.
export async function rememberCasePreparation(draft:EntryAddDraft,target:Outcome,file:string,proof:unknown,
    options:ProofOptions={}) {
  const root=options.root??defaultUserInventoryRoot()
  const task=await taskContext(draft,target,file,root)
  if(!task||!reusablePreparation(task.cases,proof))return
  const context=await proofContext(task,object(proof).sourceDraftId)
  const profile=options.profile??await loadSettings()
  const checked=await checkProof(proof,context,profile)
  try{
    await assertIntakePath(context.path)
    await mkdir(dirname(context.path),{recursive:true,mode:0o700})
    return await withManagedProcessLock(context.path+'.lock',async owned=>{
      const previous=await readPreparationRecord(task)
      if(previous&&snapshotDigest(previous.scope)===snapshotDigest(context.scope)&&
          snapshotDigest(previous.proof)===snapshotDigest(checked)){
        if(previous.invalidatedBy!==undefined)return
        if(await readPreparation(task,profile))return checked
      }
      await savePreparation(context,checked,undefined,owned)
      return checked
    })
  }catch(error){
    if(!['EACCES','EPERM','EROFS','ENOSPC','EDQUOT','EBUSY'].includes((error as NodeJS.ErrnoException).code??''))throw error
    // A local caching failure leaves the verified in-memory case review
    // available for the current check.
    return
  }
}

async function readPreparationRecord(task:TaskContext) {
  try{
    const bytes=await readIntakeFile(task.path,true,maxSkillCaseBytes)
    if(!bytes)return
    const {sha256,...record}=object(parseUnambiguousJson(bytes.toString('utf8')),['schemaVersion','scope','proof','completion','invalidatedBy','sha256'])
    assert(record.schemaVersion===1&&snapshotDigest(record)===sha256,'prepared case receipt changed')
    return record
  }catch{return undefined}
}

async function readPreparation(task:TaskContext,profile:Profile) {
  try{
    const record=await readPreparationRecord(task)
    if(!record)return
    if(record.invalidatedBy!==undefined){
      assert(hash(record.invalidatedBy),'invalid case review reference')
      return
    }
    const context=await proofContext(task,object(record.scope).draftId)
    assert.deepEqual(record.scope,context.scope)
    const proof=await checkProof(record.proof,context,profile)
    let completion:CoverageCompletion|undefined
    if(record.completion!==undefined){
      assert(!('mode' in proof),'source-rule preparation already has complete coverage')
      const value=object(record.completion,['receipt','resumedAuthorSessions'])
      const ids=new Set([...proof.sessions,...(proof.coverage?.sessions??[])].map(s=>s.sessionId))
      const receipt=await checkedCoverage(value.receipt,context,profile,ids,false,true)
      assert(Array.isArray(value.resumedAuthorSessions)&&new Set(value.resumedAuthorSessions).size===value.resumedAuthorSessions.length&&
        value.resumedAuthorSessions.every(id=>receipt.sessions.some(s=>s.sessionId===id)),'invalid resumed coverage authors')
      completion={receipt,resumedAuthorSessions:value.resumedAuthorSessions as string[]}
    }
    return {proof,context,completion}
  }catch{return undefined}
}

function covered(proof:PreparedFixedCaseProof,completion:CoverageCompletion):PreparedFixedCaseProof|UnresolvedCoverage {
  const {receipt:coverage}=completion
  const ids=new Set([...proof.sessions,...coverage.sessions].map(s=>s.sessionId))
  const resumedAuthorSessions=[...new Set([...(proof.resumedAuthorSessions??[]),...completion.resumedAuthorSessions])].filter(id=>ids.has(id))
  const {resumedAuthorSessions:_prior,...original}=proof
  const checked={...original,coverage,...(resumedAuthorSessions.length?{resumedAuthorSessions}:{})}
  const missing=coverage.assignments.filter(row=>row.missing.length)
  if(!missing.length)return checked
  return {...checked,status:'unresolved',issues:['coverage'],
    disputed:[...new Set(coverage.assignments.flatMap(row=>row.fields))],
    reason:auditIssues.coverage+'未覆盖要求编号 '+missing.map(row=>row.id).join('、')+'。'}
}

export async function reuseCasePreparation(draft:EntryAddDraft,target:Outcome,file:string,options:ProofOptions={}) {
  const root=options.root??defaultUserInventoryRoot()
  const task=await taskContext(draft,target,file,root)
  if(!task)return
  const profile=options.profile??await loadSettings()
  const saved=await readPreparation(task,profile)
  if(!saved)return
  if('mode' in saved.proof)return saved.proof
  if(saved.proof.coverage?.assignments.every(row=>row.units!==undefined))return saved.proof
  // A verified coverage gap belongs to the same immutable requirements and
  // fields. Retain it as well as a successful review. Reopening the same
  // question until an author changes its verdict would discard evidence.
  if(saved.completion){
    await rememberCoverageFeedback(saved.context,saved.completion.receipt)
    return covered(saved.proof,saved.completion)
  }
  // Finish the missing review using only the public requirements and the
  // two frozen inputs. The exact original calculations stay in the receipt.
  return withManagedProcessLock(task.path+'.lock',async owned=>{
    const current=await readPreparation(task,profile)
    if(!current||'mode' in current.proof)return current?.proof
    const {context,proof,completion}=current
    if(proof.coverage?.assignments.every(row=>row.units!==undefined))return proof
    if(completion){
      await rememberCoverageFeedback(context,completion.receipt)
      return covered(proof,completion)
    }
    const {authorReply}=await import('./plan.js')
    const {recordDshAuthors}=await import('./dsh-session.js')
    const [row]=parseUnambiguousJson(context.cases.input) as Array<{fields:Record<string,string>}>
    assert(row,'missing fixed case fields')
    const sessions:AuthorSession[]=[],resumedAuthorSessions:string[]=[]
    const scope=snapshotDigest({scope:context.scope,preparation:snapshotDigest(proof),phase:'coverage'})
    const directory=join(root,'repairs','case-audit',scope)
    const {result:coverage}=await recordDshAuthors(()=>checkCoverage(context.source.basis,context.source.criteria,row.fields,
      log=>authorReply('5-03-cases',log),sessions,context.source.inputs),
      {directory,scope,evidenceDirectory:task.directory},resumedAuthorSessions)
    await checkedCoverage(coverage,context,profile,
      new Set([...proof.sessions,...(proof.coverage?.sessions??[])].map(s=>s.sessionId)),false,true)
    const verified={receipt:coverage,resumedAuthorSessions}
    await savePreparation(context,proof,verified,owned)
    await rememberCoverageFeedback(context,coverage)
    return covered(proof,verified)
  },10000)
}

// A later independent review can identify a genuine contradiction in a
// previously prepared case. Preserve the original receipt and its reference
// to the actual adverse review, then let the ordinary audit resolve it.
export async function invalidateCasePreparation(draft:EntryAddDraft,target:Outcome,file:string,audit:unknown) {
  const task=await taskContext(draft,target,file,defaultUserInventoryRoot())
  if(!task)return
  const profile=await loadSettings()
  if(!await readPreparation(task,profile))return
  await withManagedProcessLock(task.path+'.lock',async owned=>{
    const saved=await readPreparation(task,profile)
    if(saved)await savePreparation(saved.context,saved.proof,saved.completion,owned,snapshotDigest(audit))
  },10000)
}


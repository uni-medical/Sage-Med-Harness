// LOCKED: false
// Independent measurement of actual Skill deliveries. The caller owns the
// reviewed case, bounded repair loop and installation admission.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {assertIntakePath,intakeHash,readIntakeFile,withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import {readGeneratedSkillManifest} from '../../../core/installer/engine/skill-manifest.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {autoReceipt,generatedEntry,targetFiles,type Outcome} from '../entry-add-auto.js'
import type {EntryAddDraft} from '../entry-add-draft.js'
import {createReasoningEffort,DshTaskInterruption,recordDshAuthors,runDshSession,SkillRuleReviewInterruption,type AuthorSession,type PendingRuleReview} from './dsh-session.js'
import {loadSettings,type HarnessSettings} from '../../metaharness/settings.js'
import {atomicWrite} from '../../metaharness/store.js'
import {verifyCaseAuthorBatchRecord,verifyOrderedReviewGroups,type AuthorReviewGroup} from './case-author-batch.js'
import {section} from './prompt-section.js'
import {paperPrompts} from './prompt-text.js'
import {combineSkillSessions,compareSkillResults,parseSkillCases,reviewedPaperPair,executionFeedback,taskResultDifferences,
  skillResponseIssues,type SkillTaskCheck,type MismatchKind,type ExecutionFeedback,type SkillResponseIssue} from './skill-cases.js'
import {maxCaseFields,type Criterion} from './skill-coverage.js'
import {paperResultRows} from './skill-case-fields.js'
import {mapBatches} from './planning-batches.js'
import {ruleField,type ProbeModes} from './skill-rule-contract.js'
import {jsonObjectResponse} from '../../metaharness/runtime.js'

type Cases=ReturnType<typeof parseSkillCases>
type Source=NonNullable<Awaited<ReturnType<typeof reviewedPaperPair>>>
type Delivered={input:string;deliverable:string}

export function readMeasurements(raw:unknown,records:Delivered[],criteria:Criterion[],fields:Record<string,string>) {
  const value=object(raw,['unverified','observations'])
  assert(records.length===2 && criteria.length,'two complete deliveries required')
  if(Object.hasOwn(value,'unverified')){
    const {unverified}=object(raw,['unverified'])
    assert(Array.isArray(unverified) && unverified.length && new Set(unverified).size===unverified.length &&
      unverified.every(id=>criteria.some(c=>c.id===id)),'unverified 只列不同的原要求编号。')
    return {unverified:unverified as number[]}
  }
  const {observations}=value
  assert(Array.isArray(observations) && observations.length===records.length,'observations 需与 records 逐行对应。')
  const keys=Object.keys(fields)
  assert(keys.length && keys.length<=maxCaseFields,'invalid public assertions')
  const rows=observations.map(item=>object(item,['fields','evidence']))
  const values=paperResultRows(rows.map(row=>row.fields),fields,records.map(record=>record.input),'observations')
  return {observations:rows.map(({evidence},i)=>{
    const measured=values[i]!
    assert(Array.isArray(evidence) && evidence.length===criteria.length,'请逐一核对 required_results，缺少证据时返回 unverified。')
    for(const [j,part] of evidence.entries()){
      const {id,quote}=object(part,['id','quote'])
      assert(id===criteria[j]!.id && typeof quote==='string' && quote.trim() && quote.length<=240 &&
        records[i]!.deliverable.includes(quote),'按要求顺序逐项引用本条输出的连续原话。无法核实时返回 unverified。')
    }
    return {fields:measured,evidence}
  })}
}

export function deliveryPrompt(name:string,criteria:Criterion[],input:string,rules:string=paperPrompts['5-03-deliver']) {
  return [section('required_skills',[name]),section('skill_arguments',[{name}]),section('required_results',criteria),
    section('task_input',input),rules].join('\n')
}

export function measurementPrompt(basis:string,criteria:Criterion[],fields:Record<string,string>,records:Delivered[],rules:string=paperPrompts['5-03-measure']) {
  return [basis,section('required_results',criteria),section('public_fields',fields),section('records',records),
    rules].join('\n')
}

export function checkMeasurements(expected:Cases['expected'],readings:ReturnType<typeof readMeasurements>[]) {
  assert(readings.length===2 && expected.length===2,'two independent measurements required')
  const missing=readings.flatMap(r=>r.unverified??[])
  if(missing.length)return {passed:false,unverified:[...new Set(missing)].sort((a,b)=>a-b)}
  const [a,b]=readings.map((r,i)=>{
    const values=r.observations!.map(o=>o.fields)
    return i===0?values:values.reverse()
  })
  const differences=[...new Set([ ...compareSkillResults(expected,a),...compareSkillResults(expected,b)])]
  return {passed:!differences.length && snapshotDigest(a)===snapshotDigest(b),differences}
}

// Sessions executing the task see neither the fixed field names nor the
// answers. The two reviewers get only the resulting text and public criteria.
export async function verifySkillOutputs(draft:EntryAddDraft,target:Outcome,cases:Cases,root?:string) {
  const source=await reviewedPaperPair(draft,target,cases,root)
  assert(source && !target.bindings?.length,'original paper tasks only')
  const entry=generatedEntry(autoReceipt(draft)!,target)
  assert(entry.type==='skill')
  const manifest=targetFiles(draft,target).find(f=>f.filename==='SKILL.md')!.content
  const {name,body}=readGeneratedSkillManifest(manifest,entry)
  const sessions=await mapBatches(source.inputs,async input=>{
    const prompt=deliveryPrompt(name,source.criteria,input)
    const run=await runDshSession(prompt,[{name,body,manifest}])
    assert.deepEqual(run.loaded,[name])
    assert(run.response.trim() && run.response.length<=32000,'invalid output length')
    return {...run,promptSha256:snapshotDigest(prompt)}
  })
  const records=sessions.map((s,i)=>({input:source.inputs[i]!,deliverable:s.response}))
  const reviews=await measure(source,cases,records)
  const all=[...sessions,...reviews.flatMap(r=>r.sessions)]
  assert(new Set(all.map(s=>s.sessionId)).size===all.length && all.every(s=>s.sessionId &&
    s.profile===all[0]!.profile && s.model===all[0]!.model),'inconsistent delivery evidence')
  const verdict=checkMeasurements(cases.expected,reviews.map(r=>r.result))
  return {sourceDraftId:source.sourceDraftId,criteriaSha256:snapshotDigest(source.criteria),sessions,reviews,verdict}
}

async function measure(source:Source,cases:Cases,records:Delivered[]){
  const {authorReply}=await import('./plan.js')
  const [{fields}]=parseUnambiguousJson(cases.input) as [{fields:Record<string,string>}]
  return mapBatches([records,[...records].reverse()],async ordered=>{
    const sessions:AuthorSession[]=[]
    const prompt=measurementPrompt(source.basis,source.criteria,fields,ordered)
    const result=await authorReply('5-03-measure',sessions)(prompt,raw=>readMeasurements(raw,ordered,source.criteria,fields))
    return {sessions,result}
  })
}

type RuleQuote={quote:string|null;quoteId?:never}|{quoteId:number;quote?:never}
type RuleInputQuote={inputQuote:string;inputQuoteId?:never}|{inputQuoteId:number;inputQuote?:never}
type RuleFindingBase={id:number;reason:string}&RuleQuote
type RuleFinding=RuleFindingBase & (
  {verdict:'satisfied'|'failed'} |
  ({verdict:'correct-stop'}&RuleInputQuote&({condition:string;conditionId?:never}|{conditionId:number;condition?:never})) |
  {passed:boolean}
)
type RuleMeasurement={observations:{checks:RuleFinding[]}[]}
export interface RuleVerification {
  acceptanceSha256:string
  reviews:{sessions:AuthorSession[];result:RuleMeasurement;reviewGroups?:AuthorReviewGroup[]}[]
  deliveryReceiptSha256?:string
  reusedDelivery?:true
  reusedReviewIndices?:number[]
}

// Contiguous, independently addressable excerpts of each actual input and
// delivery. Retain exact spelling and keep the index bounded for long JSON
// documents and multi-line output.
export function ruleEvidenceSpans(value:string) {
  const spans:{id:number;text:string}[]=[]
  for(let start=0;start<value.length;){
    let end=Math.min(start+240,value.length)
    if(end<value.length){
      const newline=value.lastIndexOf('\n',end-1)
      if(newline>=start+120)end=newline+1
      if(/[\uD800-\uDBFF]/.test(value[end-1]!)&&/[\uDC00-\uDFFF]/.test(value[end]!))end--
    }
    const text=value.slice(start,end).trim()
    if(text)spans.push({id:spans.length+1,text})
    start=end
  }
  return spans
}

// A reader can repair a reference using its own row. Do not repeat rejected
// text, suggest a verdict, or reveal evidence selected by another reader.
function referenceError(row:number,area:'input'|'deliverable',count:number,id:unknown,quote:unknown) {
  const key=area==='input'?'inputQuote':'quote',ref=key+'Id'
  const problem=id!==undefined&&quote!==undefined ? `${ref} 和 ${key} 同时出现，请删掉其中一个字段（含 null）。` :
    id!==undefined ? Number.isSafeInteger(id)?`${ref} 超出本行范围。`:`${ref} 必须是整数，不能使用字符串或数组。` :
    quote===undefined?`缺少 ${ref} 或 ${key}。`:`${key} 必须是本行中非空、连续且不超过 400 字符的原话。`
  const index=`evidence_index[${row}].${area}`
  return problem+(count?`按 ${index} 的 text 查找证据，${ref} 取 1 到 ${count} 的整数，省略 ${key}。`:
    `${index} 没有可用编号。`)
}

export function readRuleMeasurements(raw:unknown,records:readonly Delivered[],criteria:readonly Criterion[],archived=false):RuleMeasurement {
  const {observations}=object(raw,['observations'])
  assert(Array.isArray(observations)&&observations.length===records.length,
    `验收结果必须逐条对应真实交付物。本次需要 ${records.length} 条 observations，收到 ${Array.isArray(observations)?observations.length:'非数组'}。请按 records 顺序完整返回。`)
  return {observations:observations.map((value,i)=>{
    const {checks}=object(value,['checks'])
    assert(Array.isArray(checks)&&checks.length===criteria.length,
      `每条交付物均须核对全部冻结要求。第 ${i+1} 条需要 ${criteria.length} 个 checks，按本次 required_results 使用完整 ID。`)
    const seen=new Set<number>()
    const deliverySpans=ruleEvidenceSpans(records[i]!.deliverable),inputSpans=ruleEvidenceSpans(records[i]!.input)
    return {checks:checks.map(value=>{
      const {id,verdict,passed,quote,quoteId,reason,condition,conditionId,inputQuote,inputQuoteId}=object(value,
        ['id','verdict','passed','quote','quoteId','reason','condition','conditionId','inputQuote','inputQuoteId'])
      const criterion=criteria.find(c=>c.id===id)
      assert(criterion&&!seen.has(criterion.id)&&
        typeof reason==='string'&&reason.trim()&&reason.length<=600,'每个冻结要求 ID 必须恰好核对一次。')
      const label='第 '+(i+1)+' 条交付物要求 '+criterion.id+'：'
      const hasReference=quoteId!==undefined
      assert(hasReference?quote===undefined&&Number.isSafeInteger(quoteId)&&deliverySpans.some(span=>span.id===quoteId):
        quote===null || typeof quote==='string'&&quote.trim()&&quote.length<=400&&records[i]!.deliverable.includes(quote),
        label+referenceError(i,'deliverable',deliverySpans.length,quoteId,quote)+
        (verdict==='correct-stop'?'正确停止须引用实际停止结果。':'全文属性可写 quote:null 并说明依据。'))
      seen.add(criterion.id)
      const base:RuleFindingBase={id:criterion.id,reason,...(hasReference?{quoteId:quoteId as number}:{quote:quote as string|null})}
      if(verdict===undefined){
        // Previously completed reviews retain their original answer and digest.
        assert(archived&&typeof passed==='boolean'&&!hasReference&&condition===undefined&&conditionId===undefined&&
          inputQuote===undefined&&inputQuoteId===undefined,
          '请返回本次要求的明确 verdict。')
        return {...base,passed}
      }
      assert(passed===undefined&&['satisfied','correct-stop','failed'].includes(String(verdict)),
        'verdict 必须为 satisfied、correct-stop 或 failed。')
      if(verdict==='correct-stop'){
        const requirements=criteria.filter(c=>c.needId===criterion.needId)
        const reference=requirements.find(c=>c.id===conditionId)
        const stoppedBy=conditionId===undefined?condition:reference?.text
        assert((conditionId===undefined||condition===undefined)&&typeof stoppedBy==='string'&&stoppedBy.trim()&&
          requirements.some(c=>c.text===stoppedBy||stoppedBy.length<=400&&c.text.includes(stoppedBy)),
          label+'正确停止的 condition 须逐字摘自同一 needId 的 required_results.text。'+
          '可引用的要求为 '+JSON.stringify(requirements.map(({id,text})=>({id,...(text.length<=400?{text}:{})})))+
          '。引用整个停止条件要求时，只返回对应的 conditionId，程序按冻结要求核对原文。')
        const hasInputReference=inputQuoteId!==undefined
        assert(hasInputReference?inputQuote===undefined&&Number.isSafeInteger(inputQuoteId)&&inputSpans.some(span=>span.id===inputQuoteId):
          typeof inputQuote==='string'&&inputQuote.trim()&&inputQuote.length<=400&&records[i]!.input.includes(inputQuote),
          label+referenceError(i,'input',inputSpans.length,inputQuoteId,inputQuote))
        assert(hasReference||typeof quote==='string',label+'正确停止须引用本条实际交付物中的停止结果。')
        // Keep the actual author's JSON representation so its independent
        // response digest remains reproducible. The frozen ID binds the whole
        // referenced requirement without changing the author's receipt.
        return {...base,verdict,...(hasInputReference?{inputQuoteId:inputQuoteId as number}:{inputQuote:inputQuote as string}),
          ...(reference?{conditionId:reference.id}:{condition:stoppedBy})}
      }
      assert(condition===undefined&&conditionId===undefined&&inputQuote===undefined&&inputQuoteId===undefined&&
        (verdict==='satisfied'||verdict==='failed'),
        '只有 correct-stop 需要提供 condition 或 conditionId 以及 inputQuote 或 inputQuoteId。')
      return {...base,verdict}
    })}
  })}
}

export function ruleMeasurementPrompt(source:Source,records:readonly Delivered[],rules?:string,evidenceIndex?:string) {
  const indexRules=rules===undefined?paperPrompts['5-03-rule-evidence-index']:evidenceIndex
  return [source.basis,section('required_results',source.criteria),section('records',records),
    ...(indexRules?[section('evidence_index',records.map(({input,deliverable})=>
      ({input:ruleEvidenceSpans(input),deliverable:ruleEvidenceSpans(deliverable)}))),indexRules]:[]),
    section('response_contract',{observationCount:records.length,checksPerObservation:source.criteria.length,
      requiredIds:source.criteria.map(({id})=>id)}),
    rules??paperPrompts['5-03-rule-measure']].join('\n')
}

type RuleVerdict='satisfied'|'correct-stop'|'failed'

function ruleVerdicts(review:RuleMeasurement,criteria:readonly Criterion[],reverse:boolean) {
  assert(review.observations.length===2,'two complete deliveries required')
  const rows=reverse?[...review.observations].reverse():review.observations
  return rows.map(row=>criteria.map(({id}):RuleVerdict=>{
    const finding=row.checks.find(c=>c.id===id)!
    return 'verdict' in finding?finding.verdict:finding.passed?'satisfied':'failed'
  }))
}
const matchesProbe=(value:RuleVerdict,id:number,input:number,modes?:ProbeModes)=>
  value!=='failed'&&(!modes||value===(modes[ruleField(id)]![input]==='perform'?'satisfied':'correct-stop'))
const fullRuleSupport=(verdicts:RuleVerdict[][],criteria:readonly Criterion[],modes?:ProbeModes)=>
  verdicts.every((row,i)=>row.every((value,j)=>matchesProbe(value,criteria[j]!.id,i,modes)))

// Request a third blind review only when at least one complete positive
// assessment exists and the first two disagree. Two negative assessments
// must return to the actual task/repair path.
export function needsRuleAdjudication(reviews:readonly RuleMeasurement[],criteria:readonly Criterion[],modes?:ProbeModes) {
  assert(reviews.length===2,'expected two initial independent reviews')
  const first=ruleVerdicts(reviews[0]!,criteria,false), second=ruleVerdicts(reviews[1]!,criteria,true)
  return (fullRuleSupport(first,criteria,modes)||fullRuleSupport(second,criteria,modes)) && snapshotDigest(first)!==snapshotDigest(second)
}

export function ruleMeasurementResults(reviews:readonly RuleMeasurement[],criteria:readonly Criterion[],modes?:ProbeModes) {
  assert(reviews.length===2||reviews.length===3,'two independent rule measurements, or a third for a disagreement, required')
  const findings=reviews.flatMap(r=>r.observations.flatMap(row=>row.checks))
  assert(findings.every(f=>'verdict' in f)||findings.every(f=>'passed' in f),'mixed rule measurement formats')
  const [first,second,third]=reviews.map((review,i)=>ruleVerdicts(review,criteria,i%2===1))
  let adjudicated=false
  if(third){
    assert(findings.every(f=>'verdict' in f)&&needsRuleAdjudication(reviews.slice(0,2),criteria,modes),
      'third rule review requires a complete positive assessment and initial disagreement')
    // Require two complete, matching and positive verdict matrices. Never
    // assemble a passing delivery from individually favorable fields.
    adjudicated=fullRuleSupport(third,criteria,modes) && [first!,second!].some(previous=>snapshotDigest(previous)===snapshotDigest(third))
  }
  return first!.map((row,i)=>Object.fromEntries(criteria.map(({id},j)=>
    [ruleField(id),adjudicated || matchesProbe(row[j]!,id,i,modes)&&row[j]===second![i]![j]])))
}

function readRuleDeliveries(response:string,count:number):{deliverables:string[]}|{issue:SkillResponseIssue} {
  try{
    const json=jsonObjectResponse(response)
    if(!json)return {issue:'invalid-json'}
    const row=object(parseUnambiguousJson(json),['results'])
    if(!Array.isArray(row.results))return {issue:'results-array'}
    if(row.results.length!==count)return {issue:'result-count'}
    const deliverables=row.results.map(value=>object(value,['deliverable']).deliverable)
    if(!deliverables.every(v=>typeof v==='string'&&v.trim()&&v.length<=32000))return {issue:'delivery-content'}
    return {deliverables:deliverables as string[]}
  }catch{return {issue:'invalid-json'}}
}

type DeliverySession=Omit<Awaited<ReturnType<typeof runDshSession>>,'response'>&Pick<SkillTaskCheck,'rowSessions'>
type RuleReview=RuleVerification['reviews'][number]
type ReviewedTaskScope={draftId:string;targetId:string;reviewDigest:string;casesSha256:string;evidenceDirectory:string}
type RuleTaskIdentity=Omit<ReviewedTaskScope,'evidenceDirectory'>
type RuleExecutionAction='initial'|'execute'|'confirm'|'revise'
interface RuleExecutionRecipe {
  action:RuleExecutionAction
  formatRetries:number
  isolatedDelivery:boolean
  feedback?:ExecutionFeedback
  formatIssues?:readonly SkillResponseIssue[]
}
type RuleExecutionPrompts={delivery:string;rowDelivery:string;measurement:string;evidenceIndex?:string}
const currentRulePrompts:RuleExecutionPrompts={
  delivery:paperPrompts['5-03-rule-delivery'],rowDelivery:paperPrompts['5-03-rule-deliver-one'],
  measurement:paperPrompts['5-03-rule-measure'],evidenceIndex:paperPrompts['5-03-rule-evidence-index']}

function readRuleExecutionPrompts(raw:unknown):RuleExecutionPrompts {
  const {delivery,rowDelivery,measurement,evidenceIndex}=object(raw,['delivery','rowDelivery','measurement','evidenceIndex'])
  assert([delivery,rowDelivery,measurement,...(evidenceIndex===undefined?[]:[evidenceIndex])].every(value=>
    typeof value==='string'&&value.trim()&&value.length<=131072),
    'invalid frozen execution prompts')
  return {delivery:delivery as string,rowDelivery:rowDelivery as string,measurement:measurement as string,
    ...(evidenceIndex===undefined?{}:{evidenceIndex:evidenceIndex as string})}
}

type RuleReasoning=ReturnType<typeof createReasoningEffort>
export interface PendingRuleExecution {
  scopeSha256:string
  receiptSha256:string
  deliverySha256:string
  sessionId:string
  recipe:RuleExecutionRecipe
  audit?:{fileSha256:string;taskSha256:string;observedAt:number}
}
export interface RuleExecutionStep {
  action:RuleExecutionAction
  formatRetries:number
  pending?:PendingRuleExecution
}
const digestValue=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const validCount=(v:unknown,max=Number.MAX_SAFE_INTEGER)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=max
const validSession=(v:unknown)=>typeof v==='string'&&v.length>0&&v.length<=200

async function readDeliveryRecord(file:string,keys:string[],optional=false):Promise<(Record<string,unknown>&{sha256:string})|undefined> {
  const bytes=await readIntakeFile(file,optional,1024*1024)
  if(!bytes)return
  const {sha256,...record}=object(parseUnambiguousJson(bytes.toString('utf8')),[...keys,'sha256'])
  assert(record.schemaVersion===1&&digestValue(sha256)&&snapshotDigest(record)===sha256,'source-rule delivery receipt changed')
  return {...record,sha256:sha256 as string}
}
async function saveDeliveryRecord(file:string,record:Record<string,unknown>,owned:()=>Promise<void>) {
  const body={schemaVersion:1,...record},sha256=snapshotDigest(body)
  await atomicWrite(file,JSON.stringify({...body,sha256})+'\n',owned)
  return sha256
}

// The task locator is stable across guided retries of the same reviewed
// artifact. Individual deliveries still use their exact execution scope.
function ruleExecutionLocator(task:RuleTaskIdentity,settings:HarnessSettings,root=defaultUserInventoryRoot(),
    reasoning=createReasoningEffort(settings.model,process.env.DSH_MED_CREATE_REASONING)) {
  const key=snapshotDigest({...task,settings,reasoningEffort:reasoning??null})
  const base=join(root,'repairs','rule-deliveries')
  return {key,base,file:join(base,'resume-'+key+'.json'),lock:join(base,'resume-'+key+'.lock')}
}

function readExecutionRecipe(raw:unknown):RuleExecutionRecipe {
  const recipe=object(raw,['action','formatRetries','isolatedDelivery','feedback','formatIssues'])
  assert(['initial','execute','confirm','revise'].includes(String(recipe.action))&&validCount(recipe.formatRetries,2)&&
    typeof recipe.isolatedDelivery==='boolean','invalid pending execution step')
  if(recipe.feedback!==undefined){
    assert(Array.isArray(recipe.feedback)&&recipe.feedback.length>0&&recipe.feedback.length<=12,'invalid pending execution feedback')
    for(const item of recipe.feedback){
      const {field,kind}=object(item,['field','kind'])
      assert(typeof field==='string'&&/^[a-z][a-z0-9_]{0,47}$/.test(field)&&
        ['missing','type','length','value'].includes(String(kind)),'invalid pending execution feedback')
    }
  }
  assert(recipe.formatIssues===undefined||Array.isArray(recipe.formatIssues)&&recipe.formatIssues.length>0&&
    new Set(recipe.formatIssues).size===recipe.formatIssues.length&&recipe.formatIssues.every(i=>skillResponseIssues.includes(i)),
    'invalid pending execution format feedback')
  assert((recipe.action==='execute')===Boolean(recipe.feedback),'pending execution action changed')
  return recipe as unknown as RuleExecutionRecipe
}

const activeFields=['schemaVersion','scope','attempt','receiptSha256','pending','audit']
async function executionReceipt(locator:ReturnType<typeof ruleExecutionLocator>) {
  const saved=await readDeliveryRecord(locator.file,
    ['schemaVersion','taskKey','scopeSha256','receiptSha256','deliverySha256','sessionId','recipe'],true)
  if(!saved)return
  assert(saved.taskKey===locator.key&&[saved.scopeSha256,saved.receiptSha256,saved.deliverySha256].every(digestValue)&&
    validSession(saved.sessionId),'pending execution locator changed')
  const recipe=readExecutionRecipe(saved.recipe)
  const file=join(locator.base,saved.scopeSha256 as string,'active.json')
  const active=await readDeliveryRecord(file,activeFields)
  assert(active&&active.scope===saved.scopeSha256&&typeof active.pending==='boolean'&&
    active.receiptSha256===saved.receiptSha256,'pending delivery locator does not match its receipt')
  const reference={scopeSha256:saved.scopeSha256 as string,receiptSha256:saved.receiptSha256 as string,
    deliverySha256:saved.deliverySha256 as string,sessionId:saved.sessionId as string,recipe}
  assert(!active.pending||active.audit===undefined,'an unfinished judgement cannot carry a completed task')
  return {active,file,reference}
}

async function pendingExecution(locator:ReturnType<typeof ruleExecutionLocator>,fileSha256?:string):Promise<PendingRuleExecution|undefined> {
  const receipt=await executionReceipt(locator)
  if(!receipt)return
  const {active,reference}=receipt
  if(active.pending)return reference
  if(!fileSha256||active.audit===undefined)return
  const audit=object(active.audit,['fileSha256','taskSha256','observedAt'])
  assert(audit.fileSha256===fileSha256&&digestValue(audit.taskSha256)&&validCount(audit.observedAt)&&
    reference.recipe.action==='initial'&&!reference.recipe.feedback&&!reference.recipe.formatRetries,
    'interrupted audit requires the same case file and blind execution')
  return {...reference,audit:{fileSha256,taskSha256:String(audit.taskSha256),observedAt:Number(audit.observedAt)}}
}

export async function loadPendingRuleExecution(task:RuleTaskIdentity,file?:string) {
  return pendingExecution(ruleExecutionLocator(task,await loadSettings()),file&&intakeHash(resolve(file)))
}

// Only the final source audit is outstanding. Keep the delivery closed
// and require an exact, read-only replay of all verdicts before resuming.
export async function setInterruptedRuleAudit(task:RuleTaskIdentity,file:string,checked:SkillTaskCheck,observedAt:number,
    action:'pause'|'finish') {
  const settings=await loadSettings(),locator=ruleExecutionLocator(task,settings)
  const audit={fileSha256:intakeHash(resolve(file)),taskSha256:snapshotDigest(checked),observedAt}
  assert(checked.passed&&!checked.invalidResponse&&!checked.feedback&&!checked.differences.length&&
    checked.profile===settings.profile&&checked.model===settings.model&&checked.casesSha256===task.casesSha256&&
    !checked.ruleVerification?.reusedDelivery&&validCount(observedAt),'expected a completed initial blind rule task')
  return withManagedProcessLock(locator.lock,async owned=>{
    const receipt=await executionReceipt(locator)
    assert(receipt,'missing completed rule execution')
    const {active,reference}=receipt,{recipe}=reference
    assert(active.pending===false&&reference.receiptSha256===checked.ruleVerification?.deliveryReceiptSha256&&
      reference.deliverySha256===checked.deliverySha256&&reference.sessionId===checked.sessionId&&
      recipe.action==='initial'&&!recipe.feedback&&!recipe.formatRetries,'completed blind rule receipt changed')
    if(action==='finish'||active.audit!==undefined)assert.deepEqual(active.audit,audit,'interrupted audit changed')
    const {sha256,audit:prior,...record}=active
    await saveDeliveryRecord(receipt.file,action==='pause'?{...record,audit}:record,owned)
    return audit.taskSha256
  },10000)
}

function checkedDeliverySession(raw:unknown,skillName:string,settings:HarnessSettings,isolated:boolean,
    reasoning=createReasoningEffort(settings.model,process.env.DSH_MED_CREATE_REASONING)):DeliverySession {
  const session=object(raw,['loaded','loadRetries','profile','model','reasoningEffort','rateLimitRetries','sessionId','attempts','usage','rowSessions'])
  assert(session.profile===settings.profile&&session.model===settings.model&&validSession(session.sessionId)&&
    session.reasoningEffort===reasoning&&
    validCount(session.attempts,isolated?12:6)&&Number(session.attempts)>0&&validCount(session.loadRetries,isolated?2:1)&&
    (session.rateLimitRetries===undefined||validCount(session.rateLimitRetries)),'stored Skill execution changed')
  assert.deepEqual(session.loaded,[skillName])
  const usage=object(session.usage,['inputTokens','outputTokens','totalTokens','cachedInputTokens','modelCalls','messagesWithoutUsage','accounting'])
  assert(['inputTokens','outputTokens','totalTokens','cachedInputTokens','modelCalls','messagesWithoutUsage'].every(key=>validCount(usage[key]))&&
    Number(usage.inputTokens)+Number(usage.outputTokens)===usage.totalTokens&&
    Number(usage.cachedInputTokens)<=Number(usage.inputTokens)&&
    usage.accounting===(usage.modelCalls?'reported':'unavailable'),'stored Skill usage changed')
  if(isolated){
    assert(Array.isArray(session.rowSessions)&&session.rowSessions.length===2,'missing stored row executions')
    const rows=session.rowSessions.map((value,i)=>{
      const row=object(value,['index','sessionId','attempts','loadRetries','rateLimitRetries'])
      assert(row.index===i&&validSession(row.sessionId)&&validCount(row.attempts,6)&&Number(row.attempts)>0&&
        validCount(row.loadRetries,1)&&(row.rateLimitRetries===undefined||validCount(row.rateLimitRetries)),'invalid stored row execution')
      return row
    })
    assert(rows[0]!.sessionId===session.sessionId&&rows[1]!.sessionId!==session.sessionId&&
      rows.reduce((sum,row)=>sum+Number(row.attempts),0)===session.attempts&&
      rows.reduce((sum,row)=>sum+Number(row.loadRetries),0)===session.loadRetries&&
      rows.reduce((sum,row)=>sum+Number(row.rateLimitRetries??0),0)===(session.rateLimitRetries??0),'stored row executions changed')
  }else assert(session.rowSessions===undefined,'unexpected stored row executions')
  return session as unknown as DeliverySession
}

class RuleMeasurementValidationError extends Error {
  constructor(message:string,readonly attempts:number){super(message)}
}

function ruleExecutionRequest(skill:{name:string;manifest:string},source:Source,task:RuleTaskIdentity,
    settings:HarnessSettings,recipe:RuleExecutionRecipe,prompts=currentRulePrompts,
    reasoning=createReasoningEffort(settings.model,process.env.DSH_MED_CREATE_REASONING)) {
  const {feedback,formatIssues,isolatedDelivery}=recipe
  const prompt=[section('required_skills',[skill.name]),section('skill_arguments',[{name:skill.name}]),
    section('required_results',source.criteria),section('inputs',source.inputs),
    ...(feedback?.length?[section('execution_feedback',feedback)]:[]),
    ...(formatIssues?.length?[section('response_format_feedback',formatIssues)]:[]),
    prompts.delivery].join('\n')
  const scope=snapshotDigest({...task,manifestSha256:intakeHash(skill.manifest),basisSha256:intakeHash(source.basis),
    promptSha256:intakeHash(prompt),isolatedDelivery,
    ...(isolatedDelivery?{rowPromptSha256:intakeHash(prompts.rowDelivery)}:{}),
    settings,reasoningEffort:reasoning??null})
  return {prompt,scope}
}

async function frozenExecutionPrompts(directory:string,scope:string,receiptSha256:string) {
  const saved=await readDeliveryRecord(join(directory,'request.json'),['schemaVersion','scope','receiptSha256','prompts'],true)
  if(!saved)return
  assert(saved.scope===scope&&saved.receiptSha256===receiptSha256,'frozen execution request changed')
  return readRuleExecutionPrompts(saved.prompts)
}

async function rememberExecutionPrompts(directory:string,scope:string,receiptSha256:string,prompts:RuleExecutionPrompts,
    owned:()=>Promise<void>) {
  const saved=await frozenExecutionPrompts(directory,scope,receiptSha256)
  if(saved)assert.deepEqual(saved,prompts,'frozen execution prompts changed')
  else await saveDeliveryRecord(join(directory,'request.json'),{scope,receiptSha256,prompts},owned)
}

type ArchivedExecution={prompts:RuleExecutionPrompts;settings:HarnessSettings;inventoryRoot:string;reasoningEffort:RuleReasoning}

// Read a prior execution without creating a locator, writing to the source
// inventory or treating an unreviewed delivery as a completed task.
export async function verifyArchivedRuleExecution(skill:{name:string;manifest:string},source:Source,
    task:RuleTaskIdentity,pending:PendingRuleReview,rawRecipe:RuleExecutionRecipe,
    archive:ArchivedExecution) {
  const {settings,inventoryRoot,reasoningEffort:reasoning}=archive
  const recipe=readExecutionRecipe(rawRecipe),prompts=readRuleExecutionPrompts(archive.prompts)
  const {scope}=ruleExecutionRequest(skill,source,task,settings,recipe,prompts,reasoning)
  assert(scope===pending.scopeSha256&&task.casesSha256===pending.casesSha256,'archived pending execution context changed')
  const root=join(ruleExecutionLocator(task,settings,inventoryRoot,reasoning).base,scope)
  const active=await readDeliveryRecord(join(root,'active.json'),['schemaVersion','scope','attempt','receiptSha256','pending'])
  assert(active&&active.scope===scope&&active.pending===true&&active.receiptSha256===pending.receiptSha256&&
    typeof active.attempt==='string'&&/^[a-f0-9-]{36}$/.test(active.attempt),'archived pending execution is unavailable')
  const directory=join(root,active.attempt)
  const delivery=await readDeliveryRecord(join(directory,'delivery.json'),
    ['schemaVersion','scope','attempt','session','deliverables'])
  assert(delivery&&delivery.scope===scope&&delivery.attempt===active.attempt&&delivery.sha256===pending.receiptSha256&&
    Array.isArray(delivery.deliverables)&&delivery.deliverables.length===source.inputs.length&&
    delivery.deliverables.every(v=>typeof v==='string'&&v.trim()&&v.length<=32000)&&
    snapshotDigest(delivery.deliverables)===pending.deliverySha256,'archived task delivery changed')
  const session=checkedDeliverySession(delivery.session,skill.name,settings,recipe.isolatedDelivery,reasoning)
  assert(session.sessionId===pending.sessionId,'archived execution session changed')
  const frozen=await frozenExecutionPrompts(directory,scope,pending.receiptSha256)
  if(frozen)assert.deepEqual(frozen,prompts,'frozen execution prompts changed')
  return {directory,session,recipe,prompts,scope}
}

// Restore only after verifying under the lock for this exact task.
export async function restorePendingRuleExecution(skill:{name:string;manifest:string},source:Source,
    task:RuleTaskIdentity,pending:PendingRuleReview,rawRecipe:RuleExecutionRecipe,archive?:ArchivedExecution) {
  const settings=archive?.settings??await loadSettings()
  const context=archive??{settings,inventoryRoot:defaultUserInventoryRoot(),prompts:currentRulePrompts,
    reasoningEffort:createReasoningEffort(settings.model,process.env.DSH_MED_CREATE_REASONING)}
  const locator=ruleExecutionLocator(task,settings,context.inventoryRoot,context.reasoningEffort)
  return withManagedProcessLock(locator.lock,async owned=>{
    const {scope,directory,recipe,prompts}=await verifyArchivedRuleExecution(skill,source,task,pending,rawRecipe,context)
    const existing=await pendingExecution(locator)
    const state={scopeSha256:scope,receiptSha256:pending.receiptSha256,deliverySha256:pending.deliverySha256,
      sessionId:pending.sessionId,recipe}
    if(existing)assert.deepEqual(existing,state,'another reviewed delivery is pending')
    else await saveDeliveryRecord(locator.file,{taskKey:locator.key,...state},owned)
    await rememberExecutionPrompts(directory,scope,pending.receiptSha256,prompts,owned)
    return state
  },10000)
}

// The same local DSH loader and task budget are used for both kinds of
// paper cases. The executing model receives no independent verdict.
export async function runSourceRuleSkill(skill:{name:string;body:string;manifest:string},source:Source,cases:Cases,
    context:ReviewedTaskScope,
    feedback?:ExecutionFeedback,formatIssues?:readonly SkillResponseIssue[],
    isolatedDelivery?:boolean,step?:RuleExecutionStep):Promise<Omit<SkillTaskCheck,'casesSha256'>> {
  const {acceptance}=cases
  assert(acceptance&&acceptance.criteriaSha256===snapshotDigest(source.criteria)&&
    acceptance.inputsSha256===snapshotDigest(source.inputs),'source-rule execution changed')
  const settings=await loadSettings()
  const {evidenceDirectory,...taskScope}=context
  const locator=ruleExecutionLocator(taskScope,settings)
  return withManagedProcessLock(locator.lock,async owned=>{
    const audit=step?.pending?.audit
    const located=await pendingExecution(locator,audit?.fileSha256)
    if(step?.pending)assert.deepEqual(located,step.pending,'pending execution changed before resuming')
    // New open-ended tasks have two independent inputs. Deliver their raw
    // results in parallel, preserving any pending blind execution recipe.
    const resumeBlind=located && !step && isolatedDelivery===undefined &&
      !feedback?.length && !formatIssues?.length && !located.recipe.feedback
    const recipe=resumeBlind?located.recipe:readExecutionRecipe({action:step?.action??(feedback?.length?'execute':'initial'),
      formatRetries:step?.formatRetries??0,isolatedDelivery:isolatedDelivery??true,...(feedback?.length?{feedback}:{}),
      ...(formatIssues?.length?{formatIssues}:{})})
    if(located)assert.deepEqual(recipe,located.recipe,'pending execution recipe changed')
    const {prompt,scope:currentScope}=ruleExecutionRequest(skill,source,taskScope,settings,recipe)
    const execute=async():Promise<{session:DeliverySession;delivery:ReturnType<typeof readRuleDeliveries>}>=>{
      if(recipe.isolatedDelivery){
        const rows=await mapBatches(source.inputs,async input=>{
          const message=[deliveryPrompt(skill.name,source.criteria,input,paperPrompts['5-03-rule-deliver-one']),
            ...(recipe.feedback?.length?[section('execution_feedback',recipe.feedback)]:[]),
            ...(recipe.formatIssues?.length?[section('response_format_feedback',recipe.formatIssues)]:[])].join('\n')
          const {response,...session}=await runDshSession(message,[skill],settings)
          assert.deepEqual(session.loaded,[skill.name])
          return {response,session}
        })
        const deliverables=rows.map(row=>row.response)
        const delivery=deliverables.every(value=>value.trim()&&value.length<=32000)?
          {deliverables}:{issue:'delivery-content' as const}
        return {session:combineSkillSessions(rows.map(row=>row.session)),delivery}
      }
      const {response,...session}=await runDshSession(prompt,[skill],settings)
      assert.deepEqual(session.loaded,[skill.name])
      return {session,delivery:readRuleDeliveries(response,source.inputs.length)}
    }
    const scope=located?.scopeSha256??currentScope,root=join(locator.base,scope)
    await assertIntakePath(root)
    await mkdir(root,{recursive:true,mode:0o700})
    const activePath=join(root,'active.json')
    const active=await readDeliveryRecord(activePath,activeFields,true)
    if(active)assert(active.scope===scope&&typeof active.attempt==='string'&&/^[a-f0-9-]{36}$/.test(active.attempt)&&
      digestValue(active.receiptSha256)&&typeof active.pending==='boolean','pending delivery scope changed')
    let session:DeliverySession,deliverables:string[],attempt:string,receiptSha256:string
    const reusedDelivery=active?.pending===true||Boolean(audit)
    const archivedPrompts=reusedDelivery?await frozenExecutionPrompts(join(root,active!.attempt as string),scope,
      active!.receiptSha256 as string):undefined
    if(audit)assert(archivedPrompts&&active?.pending===false,'missing frozen request for completed audit task')
    if(archivedPrompts)assert(ruleExecutionRequest(skill,source,taskScope,settings,recipe,archivedPrompts).scope===scope,
      'frozen execution input, source, manifest or recipe changed')
    else assert(scope===currentScope,'restore the original pending execution prompts before resuming independent review')
    if(reusedDelivery){
      attempt=active!.attempt as string
      const saved=await readDeliveryRecord(join(root,attempt,'delivery.json'),['schemaVersion','scope','attempt','session','deliverables'])
      assert(saved&&saved.scope===scope&&saved.attempt===attempt&&saved.sha256===active!.receiptSha256&&
        Array.isArray(saved.deliverables)&&saved.deliverables.length===source.inputs.length&&
        saved.deliverables.every(v=>typeof v==='string'&&v.trim()&&v.length<=32000),'stored task delivery changed')
      session=checkedDeliverySession(saved.session,skill.name,settings,recipe.isolatedDelivery)
      deliverables=saved.deliverables as string[]
      receiptSha256=saved.sha256
      if(located)assert(located.receiptSha256===receiptSha256&&located.sessionId===session.sessionId&&
        located.deliverySha256===snapshotDigest(deliverables),'pending execution receipt changed')
    }else{
      assert(!located,'pending execution receipt was not retained')
      const executed=await execute()
      session=executed.session
      if('issue'in executed.delivery)return {...session,passed:false,results:null,invalidResponse:true as const,
        differences:['results'],mismatchKinds:['type' as const],responseIssues:[executed.delivery.issue],
        feedback:[{field:'results',kind:'type' as const}],findings:'实际交付物的 JSON 格式未通过校验 '+executed.delivery.issue}
      deliverables=executed.delivery.deliverables
      attempt=randomUUID()
      await mkdir(join(root,attempt),{mode:0o700})
      receiptSha256=await saveDeliveryRecord(join(root,attempt,'delivery.json'),{scope,attempt,session,deliverables},owned)
      await rememberExecutionPrompts(join(root,attempt),scope,receiptSha256,currentRulePrompts,owned)
      await saveDeliveryRecord(activePath,{scope,attempt,receiptSha256,pending:true},owned)
    }
    if(!audit)await saveDeliveryRecord(locator.file,{taskKey:locator.key,scopeSha256:scope,receiptSha256,
      deliverySha256:snapshotDigest(deliverables),sessionId:session.sessionId,recipe:located?.recipe??recipe},owned)
    const directory=join(root,attempt),records=source.inputs.map((input,i)=>({input,deliverable:deliverables[i]!}))
    const completed=new Set<number>(),reusedReviewIndices:number[]=[]
    const {authorReply}=await import('./plan.js')
    const reviewPart=async(ordered:Delivered[],index:number,row?:number,request=true):
        Promise<{sessions:AuthorSession[];result:RuleMeasurement;reused:boolean}|undefined>=>{
      const prefix='review-'+index+(row===undefined?'':'-row-'+row),location={index,...(row===undefined?{}:{row})}
      const feedbackFile=join(directory,prefix+'-feedback.json')
      const previous=await readDeliveryRecord(feedbackFile,['schemaVersion','scope','receiptSha256','index','row','diagnostic'],true)
      if(previous)assert(previous.scope===scope&&previous.receiptSha256===receiptSha256&&previous.index===index&&previous.row===row&&
        typeof previous.diagnostic==='string'&&previous.diagnostic.length<=1600,'prior review diagnostic changed')
      const measurement=(prompts:RuleExecutionPrompts)=>ruleMeasurementPrompt(source,ordered,prompts.measurement,prompts.evidenceIndex)+
        (row===undefined?'':'\n'+section('review_partition',{row,observationCount:1}))+
        (previous?'\n'+section('prior_review_validation',{diagnostic:previous.diagnostic}):'')
      const message=measurement(currentRulePrompts)
      const promptSha256=intakeHash(message)
      const file=join(directory,prefix+'-'+promptSha256+'.json')
      const readReview=(sha:string)=>readDeliveryRecord(join(directory,prefix+'-'+sha+'.json'),
        ['schemaVersion','scope','receiptSha256','index','row','promptSha256','sessions','result'],true)
      let saved=await readReview(promptSha256),savedPrompt=promptSha256
      if(!saved&&archivedPrompts){
        savedPrompt=intakeHash(measurement(archivedPrompts))
        saved=await readReview(savedPrompt)
      }
      if(saved){
        assert(saved.scope===scope&&saved.receiptSha256===receiptSha256&&saved.index===index&&saved.row===row&&saved.promptSha256===savedPrompt&&
          Array.isArray(saved.sessions)&&saved.sessions.length>0&&saved.sessions.length<=5,'stored independent review scope changed')
        const sessions=saved.sessions.map(raw=>{
          const row=object(raw,['stage','sessionId','profile','model','reasoningEffort','attempts','promptSha256','responseSha256','jsonSha256','batch'])
          assert(row.stage==='5-03-measure'&&row.profile===settings.profile&&row.model===settings.model&&
            validSession(row.sessionId)&&validCount(row.attempts,6)&&Number(row.attempts)>0&&
            digestValue(row.promptSha256)&&digestValue(row.responseSha256)&&
            (row.jsonSha256===undefined||digestValue(row.jsonSha256)),'stored independent reviewer changed')
          return row as unknown as AuthorSession
        })
        assert(sessions.at(-1)!.jsonSha256===snapshotDigest(saved.result),'stored independent verdict changed')
        for(const session of sessions)if(session.batch)await verifyCaseAuthorBatchRecord(evidenceDirectory,session)
        // A complete historical verdict is reusable only if its evidence
        // still passes the current independent review parser unchanged.
        let result:RuleMeasurement|undefined
        try{
          const checked=readRuleMeasurements(saved.result,ordered,source.criteria)
          if(snapshotDigest(checked)===sessions.at(-1)!.jsonSha256)result=checked
          else assert(savedPrompt!==promptSha256,'stored independent verdict changed')
        }catch(error){if(savedPrompt===promptSha256)throw error}
        if(result)return {sessions,result,reused:true}
      }
      if(!request)return
      const sessions:AuthorSession[]=[]
      try{
        const {result}=await recordDshAuthors(()=>authorReply('5-03-measure',sessions,error=>
          new RuleMeasurementValidationError(redactInstallDiagnostic(error).slice(0,1600),sessions.length))(message,
          raw=>readRuleMeasurements(raw,ordered,source.criteria)),
          {directory:join(directory,'judge-'+index+(row===undefined?'':'-row-'+row)),
            scope:snapshotDigest({scope,receiptSha256,...location,promptSha256}),evidenceDirectory})
        assert(snapshotDigest(await loadSettings())===snapshotDigest(settings),'model settings changed during independent review')
        await saveDeliveryRecord(file,{scope,receiptSha256,...location,promptSha256,sessions,result},owned)
        return {sessions,result,reused:false}
      }catch(error){
        if(!(error instanceof RuleMeasurementValidationError))throw error
        const diagnostic=error.message
        await saveDeliveryRecord(join(directory,prefix+'-failure-'+randomUUID()+'.json'),
          {scope,receiptSha256,...location,promptSha256,sessions,diagnostic},owned)
        await saveDeliveryRecord(feedbackFile,{scope,receiptSha256,...location,diagnostic},owned)
        throw error
      }
    }
    const review=async(ordered:Delivered[],index:number):Promise<RuleReview>=>{
      // An already completed review is part of the frozen evidence. Never
      // ask for a new combined verdict: even short, nearly identical inputs
      // can have different constraints, and the other output is not a rubric.
      const part=reusedDelivery?await reviewPart(ordered,index,undefined,false):undefined
      if(part){
        completed.add(index)
        if(part.reused)reusedReviewIndices.push(index)
        return {sessions:part.sessions,result:part.result}
      }
      // Keep both rows in each independent review, including adjudication.
      // No finding may be selected across reviews to assemble a pass.
      const parts=await mapBatches(ordered,async(record,position)=>{
        const reviewed=await reviewPart([record],index,position+1,!audit)
        assert(reviewed,'missing independent record review')
        return reviewed
      })
      const sessions=parts.flatMap(p=>p.sessions),result={observations:parts.flatMap(p=>p.result.observations)}
      const reviewGroups=parts.map((p,position)=>({rowIds:[position+1],sessionId:p.sessions.at(-1)!.sessionId}))
      verifyOrderedReviewGroups(result.observations,[1,2],'observations',sessions,reviewGroups,'rule review response')
      completed.add(index)
      if(parts.every(p=>p.reused))reusedReviewIndices.push(index)
      return {sessions,result,reviewGroups}
    }
    let reviews:RuleReview[]
    try{
      reviews=await mapBatches([records,[...records].reverse()],review)
      if(needsRuleAdjudication(reviews.map(r=>r.result),source.criteria,acceptance.probeModes))reviews.push(await review(records,2))
    }catch(error){
      if(!(error instanceof DshTaskInterruption||error instanceof RuleMeasurementValidationError))throw error
      const cause=error instanceof RuleMeasurementValidationError?{kind:'rule-review' as const,
        message:'独立原文审查答复未通过校验。'+error.message,retryable:true,attempts:error.attempts}:error
      throw new SkillRuleReviewInterruption(cause,{scopeSha256:scope,receiptSha256,casesSha256:context.casesSha256,
        deliverySha256:snapshotDigest(deliverables),sessionId:session.sessionId,completedReviews:completed.size})
    }
    const authors=reviews.flatMap(r=>r.sessions)
    const executions=session.rowSessions?session.rowSessions.map(r=>r.sessionId):[session.sessionId]
    const ids=[...executions,...authors.map(s=>s.sessionId)]
    assert(new Set(ids).size===ids.length&&ids.every(Boolean)&&authors.every(s=>
      s.profile===session.profile&&s.model===session.model),'source-rule reviewers must be independent')
    const results=ruleMeasurementResults(reviews.map(r=>r.result),source.criteria,acceptance.probeModes)
    const mismatchKinds:MismatchKind[]=[]
    const differences=taskResultDifferences(cases.expected,results,false,mismatchKinds)
    const ruleVerification:RuleVerification={acceptanceSha256:snapshotDigest(acceptance),reviews,deliveryReceiptSha256:receiptSha256,
      ...(reusedDelivery&&!audit?{reusedDelivery:true,reusedReviewIndices:reusedReviewIndices.sort((a,b)=>a-b)}:{})}
    const task={...session,results,passed:!differences.length,differences,mismatchKinds,deliverables,
      deliverySha256:snapshotDigest(deliverables),criteriaSha256:acceptance.criteriaSha256,ruleVerification,
      ...(differences.length?{feedback:executionFeedback(cases.input,differences,mismatchKinds),
        findings:'实际交付物未获两份独立原文规则验收一致通过，或未完成冻结输入对应的实际操作。'}:{})}
    verifySourceRuleTask(cases,task)
    if(audit)assert(task.passed&&reviews.length===reusedReviewIndices.length&&
      snapshotDigest({...task,casesSha256:context.casesSha256})===audit.taskSha256,'completed source-rule task changed')
    else await saveDeliveryRecord(activePath,{scope,attempt,receiptSha256,pending:false},owned)
    return task
  },10000)
}

// Archives must reproduce the agreement from the recorded observations.
// The actual task output and the two judge answers are never substituted
// with the author's expectations or the self-reported execution result.
export function verifySourceRuleTask(cases:Cases,task:Pick<SkillTaskCheck,'results'|'deliverables'|'deliverySha256'|
    'criteriaSha256'|'ruleVerification'|'sessionId'|'profile'|'model'|'rowSessions'>,used=new Set<string>()) {
  const {acceptance}=cases,{deliverables,ruleVerification}=task
  assert(acceptance&&deliverables?.length===2&&ruleVerification&&
    ruleVerification.acceptanceSha256===snapshotDigest(acceptance)&&task.criteriaSha256===acceptance.criteriaSha256&&
    task.deliverySha256===snapshotDigest(deliverables)&&[2,3].includes(ruleVerification.reviews.length),'source-rule execution receipt changed')
  if(ruleVerification.deliveryReceiptSha256!==undefined)assert(digestValue(ruleVerification.deliveryReceiptSha256),'invalid delivery receipt reference')
  assert(ruleVerification.reusedDelivery===undefined||ruleVerification.reusedDelivery===true,'invalid delivery reuse flag')
  if(ruleVerification.reusedDelivery){
    assert(digestValue(ruleVerification.deliveryReceiptSha256)&&Array.isArray(ruleVerification.reusedReviewIndices)&&
      new Set(ruleVerification.reusedReviewIndices).size===ruleVerification.reusedReviewIndices.length&&
      ruleVerification.reusedReviewIndices.every(i=>validCount(i,ruleVerification.reviews.length-1)),'invalid reused delivery reviews')
  }else assert(ruleVerification.reusedReviewIndices===undefined,'unexpected reused review references')
  const rows=parseUnambiguousJson(cases.input)
  assert(Array.isArray(rows)&&rows.length===2,'invalid archived source-rule inputs')
  if(task.rowSessions){
    const [first,second]=task.rowSessions
    assert(task.rowSessions.length===2&&first?.sessionId===task.sessionId&&second?.sessionId&&
      second.sessionId!==task.sessionId&&!used.has(second.sessionId),'source-rule delivery sessions changed')
    used.add(second.sessionId)
  }
  const records:Delivered[]=rows.map((row,i)=>({input:String(object(row).input),deliverable:deliverables[i]!}))
  assert(deliverables.every(v=>typeof v==='string'&&v.trim()&&v.length<=32000),'invalid archived delivery')
  const verdicts=ruleVerification.reviews.map(({sessions,result,reviewGroups},i)=>{
    assert(Array.isArray(sessions)&&sessions.length&&sessions.length<=(reviewGroups?10:5),'missing independent rule review')
    const checked=readRuleMeasurements(result,i%2===1?[...records].reverse():records,acceptance.criteria,true)
    verifyOrderedReviewGroups(checked.observations,[1,2],'observations',sessions,reviewGroups,'rule review response')
    for(const s of sessions){
      assert(s.stage==='5-03-measure'&&s.profile===task.profile&&s.model===task.model&&s.sessionId&&
        s.sessionId!==task.sessionId&&!used.has(s.sessionId),'repeated or mismatched rule reviewer')
      used.add(s.sessionId)
    }
    return checked
  })
  const measured=ruleMeasurementResults(verdicts,acceptance.criteria,acceptance.probeModes)
  assert.deepEqual(task.results,measured,'source-rule measurements changed')
  return measured
}

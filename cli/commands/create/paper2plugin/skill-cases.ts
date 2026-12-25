// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {isDeepStrictEqual} from 'node:util'
import {assertIntakePath, intakeHash, readIntakeFile, withManagedProcessLock} from '../../../core/shared/fs-lock.js'
import {defaultUserInventoryRoot} from '../../../core/catalog/user-inventory.js'
import {object, parseUnambiguousJson, text} from '../../metaharness/manifest.js'
import {autoReceipt, generatedEntry, targetFiles, type Outcome,type FixedTaskRevision} from '../entry-add-auto.js'
import {readGeneratedSkillManifest} from '../../../core/installer/engine/skill-manifest.js'
import {dependencyOrder,standaloneSkill,unboundSkill} from './routing.js'
import {probeIssueCodes,skillPassages,type ProbeCheckFeedback,type ProbeIssues} from './route-skill.js'
import {materialWindow,uncoveredMaterialWindows} from './evidence.js'
import {methodPassages} from './paper-scope.js'
import {modelScope} from './plan-review.js'
import {checkCoverage,requiredResults,uncoveredResults,fieldBatchSize,maxCaseFields,maxFieldBatches,resultGap,type CoverageReceipt,type Criterion} from './skill-coverage.js'
import {additionalPassages,captureRuleSupplement,parseSupplement,splitSupplementWindow,supplementReceipt,verifyRuleSupplement,type RuleFiles,type RuleSupplement} from './case-source.js'
import {routeSources} from './route-sources.js'
import {entryAddAcceptanceDigest,type EntryAddDraft} from '../entry-add-draft.js'
import {writeFile} from 'node:fs/promises'
import {dirname,join,resolve} from 'node:path'
import {jsonObjectResponse} from '../../metaharness/runtime.js'
import {DshTaskInterruption,fixedSkillReasoning,recordDshAuthors,runDshSession,type FixedSkillSettings,type AuthorSession} from './dsh-session.js'
import {loadSettings} from '../../metaharness/settings.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {collectBatches,mapBatches} from './planning-batches.js'
import {coverageLocations,publicPreparationFeedback,loadCasePreparationFeedback,maxFeedbackPathLength,maxFeedbackPaths,saveCasePreparationFeedback,preparationCheckpoint,preparationOrigin,type CasePreparationFeedback,type CasePreparationScope} from './case-feedback.js'
import {fieldNames,paperFields,readCaseField,caseFieldDescription,publishedFieldDefinitions,declaredCaseField,validateCaseField,paperResultRow,paperResultRows,sameCaseValue,CaseFieldFormatError,CaseValueFormatError,type CaseField} from './skill-case-fields.js'
import {maxSourceRuleCitations,readSourceRuleContract,readSourceRuleDesign,ruleField,sourceRuleProbeModes,sourceRuleExpected,sourceRuleInput,sourceRuleFields,agreedSourceInputIssues,proposedSourceInputIssues,retainedSourceInputReview,reviewedInputsAllowFixed,sharedFixedPassages,type SourceRuleContract,type SourceRuleDesign,type SourceRuleRow} from './skill-rule-contract.js'

// The fixed pair also preserves reviewed source ranges. Allow their entire
// encoded payload while bounding the inputs and ordinary assertion file.
const maxBaseCaseBytes=256*1024
const maxCaseInputChars=128*1024
export const maxSkillCaseBytes=4*1024*1024

export function parseSkillCases(source: string) {
  assert(Buffer.byteLength(source)<=maxSkillCaseBytes,'case file exceeds 4 MiB')
  const data = object(parseUnambiguousJson(source), ['input','expected','ruleEvidence','ruleSupplement','acceptance'])
  const input = text(data.input, 'synthetic task',maxCaseInputChars)
  assert(Array.isArray(data.expected) && data.expected.length && data.expected.length <= 100, 'provide 1..100 expected results')
  function validate(value: unknown, depth: number) {
    assert(depth <= 12, 'expected result is too deeply nested')
    if (Array.isArray(value)) value.forEach(v => validate(v, depth + 1))
    else if (value && typeof value === 'object') {
      assert(Object.keys(value).length, 'empty result assertions are not allowed')
      for (const v of Object.values(value)) validate(v, depth + 1)
    }
  }
  const expected = data.expected.map(v => {validate(object(v),0); return v})
  const acceptance=data.acceptance===undefined?undefined:readSourceRuleContract(data.acceptance,input,expected)
  const ruleEvidence=data.ruleEvidence===undefined?undefined:parseRuleEvidence(input,data.ruleEvidence,acceptance?maxSourceRuleCitations:6)
  const ruleSupplement=data.ruleSupplement===undefined?undefined:parseSupplement(data.ruleSupplement)
  assert(!ruleSupplement || ruleEvidence,'supplement requires field-level paper citations')
  assert(!acceptance || ruleEvidence,'source-rule acceptance requires a citation for every requirement')
  const base={input,expected,...(ruleEvidence?{ruleEvidence}:{}),...(acceptance?{acceptance}:{})}
  assert(Buffer.byteLength(ruleSupplement?JSON.stringify(base):source)<=maxBaseCaseBytes,
    'case inputs, assertions and citation references exceed 256 KiB')
  return {...base,...(ruleSupplement?{ruleSupplement}:{})}
}

// Object fields are partial assertions. Array lengths, order, value types and null are significant.
export type MismatchKind = 'missing' | 'type' | 'length' | 'value'
export function compareSkillResults(expected: unknown, actual: unknown, path = 'results', kinds?: MismatchKind[]): string[] {
  return compareResults(expected,actual,path,kinds)
}

function compareResults(expected:unknown,actual:unknown,path:string,kinds?:MismatchKind[],
    observe?:(kind:MismatchKind,reference:unknown,returned:unknown)=>void,exact=false):string[] {
  function mismatch(field:string, kind:MismatchKind) {
    kinds?.push(kind)
    observe?.(kind,expected,actual)
    return [field]
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return mismatch(path + '.length','type')
    if (actual.length !== expected.length) return mismatch(path + '.length','length')
    return expected.flatMap((value,i) => compareResults(value,actual[i],path + '[' + i + ']',kinds,observe,exact))
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return mismatch(path,'type')
    return Object.entries(expected).flatMap(([key,value]) => Object.hasOwn(actual,key)
      ? compareResults(value,(actual as Record<string,unknown>)[key],path + '.' + key,kinds,observe,exact)
      : mismatch(path + '.' + key,'missing'))
  }
  if (!exact && typeof expected === 'number' && typeof actual === 'number' && Math.abs(expected-actual) <= 1e-8) return []
  if (expected === actual) return []
  return mismatch(path, expected === null || actual === null || typeof expected !== typeof actual ? 'type' : 'value')
}

// One local clue for the reviewer. Never reorder, round or fill a result
// for admission. The solver gets neither the clue nor any comparison value.
export const fixedResultPatterns=['row-order','display-rounding','null-output','identical-rows'] as const
export type FixedResultPattern=typeof fixedResultPatterns[number]
export function fixedResultPattern(expected:unknown,actual:unknown):FixedResultPattern|undefined {
  if(!Array.isArray(expected)||!Array.isArray(actual)||expected.length!==2||actual.length!==2)return
  let previous:number|undefined,distinct=false,nullOutput=false,onlyValues=true
  let widths=Array.from({length:12},(_,i)=>i)
  const paths=compareResults(expected,actual,'results',undefined,(kind,reference,returned)=>{
    if(kind!=='value')onlyValues=false
    if(kind==='type'&&returned===null)nullOutput=true
    if(!widths.length)return
    if(kind!=='value'||typeof reference!=='number'||typeof returned!=='number'||
        !Number.isFinite(reference)||!Number.isFinite(returned)) {widths=[];return}
    if(previous!==undefined&&Math.abs(reference)!==Math.abs(previous))distinct=true
    previous=reference
    widths=widths.filter(n=>Number(reference.toFixed(n))===returned)
  })
  if(!paths.length)return
  if(!compareSkillResults(expected,[actual[1],actual[0]]).length)return 'row-order'
  if(distinct&&widths.length)return 'display-rounding'
  if(nullOutput)return 'null-output'
  // Partial assertions can describe different subsets of a perfectly valid
  // result. Only compare repeated records with the same full field structure.
  if(onlyValues&&actual[0]&&typeof actual[0]==='object'&&!Array.isArray(actual[0])&&
      isDeepStrictEqual(actual[0],actual[1])&&compareSkillResults(expected[0],expected[1]).length) {
    const reverse:MismatchKind[]=[]
    compareSkillResults(actual,expected,'results',reverse)
    if(reverse.every(kind=>kind==='value'))return 'identical-rows'
  }
}

// Repeated elements of one array must not displace a different failing
// field. Keep original paths and their corresponding kinds in the report.
export function focusDifferences(paths:readonly string[],kinds:readonly MismatchKind[]|undefined,limit:number) {
  assert(Number.isSafeInteger(limit)&&limit>0&&(!kinds||paths.length===kinds.length),'invalid difference summary')
  const take=(indices:number[])=>({fields:indices.map(i=>paths[i]!),
    ...(kinds?{mismatchKinds:indices.map(i=>kinds[i]!)}:{})})
  const indices=paths.map((_,i)=>i)
  if(paths.length<=limit)return take(indices)
  const selected=new Set<number>()
  for(const group of ['root','leaf','index']){
    const seen=new Set<string>()
    for(const i of indices){
      const path=paths[i]!.replace(/\[\d+\]/g,'[]')
      const key=group==='root'?path.split('.',2).join('.'):group==='leaf'?path+' '+kinds?.[i]:String(i)
      if(seen.has(key))continue
      seen.add(key)
      selected.add(i)
      if(selected.size===limit)return take([...selected].sort((a,b)=>a-b))
    }
  }
  return take(indices)
}

// Explain the local comparison without forwarding answers or raw model output.
// A disagreement is evidence about the check, not a diagnosis of the Skill.
export function caseFindings(paths:string[],kinds:MismatchKind[],pattern?:FixedResultPattern) {
  const labels={length:'返回条数不符',missing:'缺少字段',type:'返回类型不符',value:'结果值不符'}
  const fields=new Map<string,number>()
  for (const [i,path] of paths.entries()) {
    const kind=kinds[i]
    if (!kind) continue
    const match=/^results\[(\d+)\](?:\.([a-z][a-z0-9_]{0,47}))?(?:$|\.|\[)/.exec(path)
    const where=match?'第 '+(Number(match[1])+1)+' 条'+(match[2]?'的 '+match[2]:''):'results'
    const issue=where+' '+labels[kind]
    fields.set(issue,(fields.get(issue) ?? 0)+1)
  }
  const examples=[...fields.keys()].slice(0,3)
  const hint=pattern&&{
    'row-order':'两条结果交叉比较时一致，请先核对输入顺序和结果归属',
    'display-rounding':'多项数值差异符合相同位数的舍入，请核对原文与字段是否要求这种显示精度',
    'null-output':'实跑返回了类型不符的空值，请核对输入前提、适用分支和缺失值约定',
    'identical-rows':'两条实跑结果完全相同，请按原文逐条核对输入、独立状态和分支条件，允许有依据的同一结果',
  }[pattern]
  return examples.join('，')+(fields.size>examples.length?' 等 '+fields.size+' 处':'')+(hint?'。'+hint:'')
}

// Never reveal the failing case number, the reference, the prior answer or
// unrequested field names. Feedback can only point at the public task contract.
export type ExecutionFeedback = {field:string; kind:MismatchKind}[]
export function executionFeedback(input:string, differences:string[], kinds:MismatchKind[]):ExecutionFeedback {
  const visible=new Set<string>()
  // A text occurrence (e.g. in the sample data) is not a declared field.
  try {
    const rows=parseUnambiguousJson(input)
    if (Array.isArray(rows)) for (const row of rows) {
      const fields=row?.fields
      if (fields && typeof fields==='object' && !Array.isArray(fields)) {
        for (const name of Object.keys(fields)) visible.add(name)
      }
    }
  } catch { /* Free-text checks receive just the category. */ }
  const feedback:ExecutionFeedback=[]
  for (const [i,path] of differences.entries()) {
    const key=/^results\[\d+\]\.([a-z][a-z0-9_]{0,47})(?:\.|\[|$)/.exec(path)?.[1]
    const field=key && visible.has(key) ? key : 'results'
    const kind=kinds[i]
    if (kind && !feedback.some(f=>f.field===field && f.kind===kind)) feedback.push({field,kind})
    if (feedback.length===12) break
  }
  return feedback
}

// Project only a declared field path from a local comparison. Row
// and item indices, actual results, and reference values never appear in a
// focused execution request. The stored root-field feedback stays the same.
export function executionFieldDetails(input:string,differences:readonly string[],kinds:readonly MismatchKind[]) {
  let rows:unknown
  try {rows=parseUnambiguousJson(input)}catch{return []}
  if(!Array.isArray(rows))return []
  const result: {field:string;kind:MismatchKind;type:CaseField['type'];nullable:boolean}[]=[]
  const cache=new Map<string,ReturnType<typeof publishedFieldDefinitions>>()
  for(const [i,path] of differences.entries()){
    const match=/^results\[(\d+)\]\.([a-z][a-z0-9_]{0,47})(.*)$/.exec(path)
    if(!match||!kinds[i])continue
    const index=match[1]!
    let definitions=cache.get(index)
    if(!definitions){
      try{definitions=publishedFieldDefinitions(paperFields(rows[Number(index)]?.fields))}
      catch{definitions={}}
      cache.set(index,definitions)
    }
    if(match[3]!.includes('[]'))continue
    let name=match[2]!+match[3]!.replace(/\[\d+\]/g,'[]')
    const kind=kinds[i]!
    let field=declaredCaseField(definitions,name)
    // Array comparisons append a synthetic .length on a length or type
    // failure. Resolve it to the array itself, keeping real object properties
    // named length intact. Never salvage an undeclared path by trimming it.
    if(!field&&(kind==='length'||kind==='type')&&name.endsWith('.length')){
      name=name.slice(0,-'.length'.length)
      field=declaredCaseField(definitions,name)
      if(field?.type!=='array')continue
    }
    if(!field||name.length>maxFeedbackPathLength)continue
    if(!result.some(row=>row.field===name&&row.kind===kind))result.push({field:name,kind,type:field.type,nullable:field.nullable})
    if(result.length===maxFeedbackPaths)break
  }
  return result
}
type ExecutionFieldDetails=ReturnType<typeof executionFieldDetails>

// Paper cases are stored as a JSON string for the general --cases contract.
// Expose the two already-public inputs as rows, never a second, escaped JSON
// document or a shape inferred from the hidden expected results.
function publicCaseRows(input:string) {
  try {
    const rows=parseUnambiguousJson(input)
    if (!Array.isArray(rows) || !rows.length || rows.length>100) return
    const keys=[]
    const types=[]
    for (const row of rows) {
      const {input:sample,fields}=object(row,['input','fields'])
      const declared=object(fields)
      const names=Object.keys(declared)
      if (typeof sample!=='string' || !names.length || names.length>maxCaseFields ||
          names.some(name=>!/^[a-z][a-z0-9_]{0,47}$/.test(name) || typeof declared[name]!=='string')) return
      keys.push(names)
      types.push(Object.fromEntries(Object.entries(publishedFieldDefinitions(declared as Record<string,string>))
        .map(([name,{description,...shape}])=>[name,shape])))
    }
    return {rows,shape:{count:rows.length,keys,...(types.some(row=>Object.keys(row).length)?{types}:{})}}
  } catch {return}
}

// Highlight a short, easily missed change between two public inputs. There
// is no comparison of answers, indices in the original order, or field hints.
// Count Unicode code points so a boundary cannot split a surrogate pair.
function inputWindows(inputs:readonly string[]) {
  if (inputs.length!==2 || inputs[0]===inputs[1]) return []
  const left=Array.from(inputs[0]!),right=Array.from(inputs[1]!)
  let start=0,end=0
  const size=Math.min(left.length,right.length)
  while(start<size && left[start]===right[start])start++
  while(start+end<size && left.at(-1-end)===right.at(-1-end))end++
  if (!start && !end || Math.max(left.length,right.length)-start-end>128) return []
  const windows=[left,right].map((row,index)=>({
    index, before:row.slice(Math.max(0,start-12),start).join(''),
    text:row.slice(start,row.length-end).join(''),
    after:row.slice(row.length-end,row.length-end+12).join(''),
  }))
  return [section('input_windows',windows)]
}

export const skillResponseIssues=['invalid-json','missing-results','missing-deliverables','unexpected-keys',
  'results-array','result-count','delivery-array','delivery-count','delivery-content'] as const
export type SkillResponseIssue=typeof skillResponseIssues[number]

export function skillTaskPrompt(names:string[],input:string,feedback?:ExecutionFeedback,reviewed?:readonly string[],includeDelivery=false,
    formatIssues?:readonly SkillResponseIssue[],fieldDetails?:ExecutionFieldDetails) {
  const cases=publicCaseRows(input)
  const verified=reviewed?.length===2 && cases?.rows.length===2 && cases.rows.every((row,i)=>row.input===reviewed[i])
  assert(!includeDelivery||cases,'delivery observations require public paper case rows')
  assert(!formatIssues || formatIssues.length<=skillResponseIssues.length && formatIssues.every(issue=>skillResponseIssues.includes(issue)),
    'unknown task response format diagnostic')
  return [section('required_skills',names),section('skill_arguments',names.map(name=>({name}))),
    section('synthetic_cases',cases?.rows ?? input),
    ...(cases ? [section('result_shape',cases.shape)] : []),...(verified ? inputWindows(reviewed) : []),
    ...(includeDelivery?[section('delivery_contract',{count:cases!.rows.length})]:[]),
    ...(formatIssues?.length?[section('response_format_feedback',formatIssues)]:[]),
    paperPrompts['5-03'],paperPrompts['5-03-precision'],
    ...(feedback?.length ? [section('execution_feedback',feedback),
      ...(fieldDetails?.length?[section('execution_field_details',fieldDetails)]:[]),paperPrompts['5-03-execution']] : []),
    paperPrompts[includeDelivery?'5-03-output-delivery':'5-03-output-results']].join('\n')
}

// A completed session with invalid output can retry the public JSON contract.
// It supplies no evidence that an implementation rule or a frozen case is wrong.
interface SkillResponse {results:unknown[];deliverables?:string[]}
function inspectSkillTaskResponse(text:string,deliveryCount?:number):{result:SkillResponse;issue?:never}|{result:null;issue:SkillResponseIssue} {
  try {
    const json=jsonObjectResponse(text)
    if(!json)return {result:null,issue:'invalid-json'}
    const data=object(parseUnambiguousJson(json)),{results}=data
    if(!Object.hasOwn(data,'results'))return {result:null,issue:'missing-results'}
    if(Object.keys(data).some(key=>key!=='results'))return {result:null,issue:'unexpected-keys'}
    if(!Array.isArray(results))return {result:null,issue:'results-array'}
    if(deliveryCount===undefined)return {result:{results}}
    if(results.length!==deliveryCount)return {result:null,issue:'result-count'}
    const values:unknown[]=[],deliverables:string[]=[]
    for(const raw of results){
      const row=object(raw)
      if(!Object.hasOwn(row,'result'))return {result:null,issue:'missing-results'}
      if(!Object.hasOwn(row,'deliverable'))return {result:null,issue:'missing-deliverables'}
      if(Object.keys(row).some(key=>key!=='result'&&key!=='deliverable'))return {result:null,issue:'unexpected-keys'}
      if(typeof row.deliverable!=='string'||!row.deliverable.trim()||row.deliverable.length>32000)
        return {result:null,issue:'delivery-content'}
      values.push(row.result)
      deliverables.push(row.deliverable)
    }
    return {result:{results:values,deliverables}}
  } catch {return {result:null,issue:'invalid-json'}}
}
export function readSkillTaskResponse(text:string,deliveryCount?:number) {
  return inspectSkillTaskResponse(text,deliveryCount).result
}
export function skillResponse(text:string) {
  return readSkillTaskResponse(text)?.results ?? null
}

type LoadedSkills=NonNullable<Parameters<typeof runDshSession>[1]>
type LoadedSkillSession=Omit<Awaited<ReturnType<typeof runDshSession>>,'response'>

export type SkillTaskCheck=Omit<Awaited<ReturnType<typeof runDshSession>>,'response'> & {
  casesSha256:string
  passed:boolean
  differences:string[]
  mismatchKinds:MismatchKind[]
  results:unknown[]|null
  pattern?:FixedResultPattern
  invalidResponse?:true
  responseIssues?:SkillResponseIssue[]
  deliverables?:string[]
  deliverySha256?:string
  criteriaSha256?:string
  feedback?:ExecutionFeedback
  findings?:string
  rowSessions?:Awaited<ReturnType<typeof isolatedSkillRows>>['session']['rowSessions']
  ruleVerification?:import('./skill-output.js').RuleVerification
}

/** A reviewed pair may use two separate DSH sessions for one complete observation. */
export function skillExecutionSessionIds(run:Pick<SkillTaskCheck,'sessionId'|'rowSessions'> & {attempts?:number}) {
  assert(typeof run.sessionId==='string'&&run.sessionId,'missing Skill execution session')
  if(run.rowSessions===undefined)return [run.sessionId]
  const rows=run.rowSessions
  assert(Array.isArray(rows)&&rows.length===2&&rows[0]?.sessionId===run.sessionId&&
    rows.every((row,index)=>row&&row.index===index&&typeof row.sessionId==='string'&&row.sessionId&&
      Number.isSafeInteger(row.attempts)&&row.attempts>=1&&row.attempts<=6&&
      Number.isSafeInteger(row.loadRetries)&&row.loadRetries>=0&&row.loadRetries<=1&&
      (row.rateLimitRetries===undefined||Number.isSafeInteger(row.rateLimitRetries)&&row.rateLimitRetries>0))&&
    rows[0]!.sessionId!==rows[1]!.sessionId&&run.attempts===rows[0]!.attempts+rows[1]!.attempts,
    'invalid isolated row execution')
  return rows.map(row=>row.sessionId)
}

export function combineSkillSessions(sessions:readonly LoadedSkillSession[]) {
  assert(sessions.length===2,'expected two independent Skill sessions')
  const [a,b]=sessions
  assert(a&&b&&a.sessionId!==b.sessionId && a.profile===b.profile && a.model===b.model &&
    a.reasoningEffort===b.reasoningEffort,'row execution requires independent sessions on the same profile')
  assert.deepEqual(a.loaded,b.loaded,'row execution loaded different Skills')
  const usage={...a.usage}
  for (const key of ['inputTokens','outputTokens','totalTokens','cachedInputTokens','modelCalls','messagesWithoutUsage'] as const) {
    usage[key]+=b.usage[key]
    assert(Number.isSafeInteger(usage[key]) && usage[key]>=0,'invalid row usage')
  }
  usage.accounting=usage.modelCalls?'reported':'unavailable'
  const rowSessions=sessions.map(({sessionId,attempts,loadRetries,rateLimitRetries},index)=>
    ({index,sessionId,attempts,loadRetries,...(rateLimitRetries?{rateLimitRetries}:{})}))
  return {...a,attempts:a.attempts+b.attempts,loadRetries:a.loadRetries+b.loadRetries,
    ...(a.rateLimitRetries||b.rateLimitRetries?{rateLimitRetries:(a.rateLimitRetries??0)+(b.rateLimitRetries??0)}:{}),usage,rowSessions}
}

// The two public paper examples are independent. A manual --cases file can
// describe a joint calculation and must stay in a single session.
export async function isolatedSkillRows(input:string,skills:LoadedSkills,feedback?:ExecutionFeedback,
    execute:typeof runDshSession=runDshSession,includeDelivery=false,formatIssues?:readonly SkillResponseIssue[],fieldDetails?:ExecutionFieldDetails) {
  const cases=publicCaseRows(input)
  assert(cases?.rows.length===2 && skills.length===1,'expected an independent pair for one loaded Skill')
  const name=skills[0]!.name
  const rows=await mapBatches(cases.rows,async(row:unknown)=>{
    const prompt=skillTaskPrompt([name],JSON.stringify([row]),feedback,undefined,includeDelivery,formatIssues,fieldDetails)
    const {response,...session}=await execute(prompt,skills)
    assert(session.loaded.length===1 && session.loaded[0]===name && session.sessionId,'unverified Skill load')
    const parsed=inspectSkillTaskResponse(response,includeDelivery?1:undefined)
    if(parsed.result && parsed.result.results.length!==1)return {session,result:null,issue:'result-count' as const}
    return {session,...parsed}
  })
  const complete=rows.every(r=>r.result)
  const responseIssues=[...new Set(rows.flatMap(r=>r.issue?[r.issue]:[]))]
  return {results:complete?rows.map(r=>r.result!.results[0]):null,
    ...(complete&&includeDelivery?{deliverables:rows.map(r=>r.result!.deliverables![0]!)}:{}),
    ...(responseIssues.length?{responseIssues}:{}),
    session:combineSkillSessions(rows.map(r=>r.session))}
}

type ExecutionStep =
  | {mode:'rule';isolatedDelivery:boolean;step:import('./skill-output.js').RuleExecutionStep}
  | {mode:'fixed';previous:FixedSkillSettings}

/** Explicit live task. Only the synthetic input is shown to the solver, never the reference values. */
export async function runSkillCases(draft: EntryAddDraft, targets: Outcome[], file: string, frozen?: string, feedback?:ExecutionFeedback, files?:RuleFiles,
    formatIssues?:readonly SkillResponseIssue[],fieldDetails?:ExecutionFieldDetails,execution?:ExecutionStep):Promise<SkillTaskCheck> {
  const receipt = autoReceipt(draft)!
  const source = (await readIntakeFile(file, false, maxSkillCaseBytes))!.toString('utf8')
  assert(frozen === undefined || intakeHash(source) === frozen, 'synthetic cases changed during repair')
  const cases=parseSkillCases(source)
  // Only an in-process preparation or a previous checked execution supplies frozen.
  if (!frozen) await verifyRuleSupplement(cases.ruleSupplement,files,draft.paper?.materials??[])
  const {input,expected}=cases
  const pair=targets.length===1 && (cases.ruleEvidence || feedback?.length ||
    targets[0]!.skillReview && draft.paper?.materials.length && publicCaseRows(input)) ?
    await reviewedPaperPair(draft,targets[0]!,cases) : undefined
  if (cases.ruleEvidence) assert(pair,'ruleEvidence requires the original reviewed paper inputs')
  const skills = targets.map(target => {
    const entry = generatedEntry(receipt,target)
    assert(entry.type === 'skill' && !target.bindings?.length, '--cases supports self-contained Skills only')
    const manifest = targetFiles(draft,target).find(f => f.filename === 'SKILL.md')!.content
    const {name,body} = readGeneratedSkillManifest(manifest,entry)
    return {name, manifest, body}
  })
  const names = skills.map(s => s.name)
  assert(new Set(names).size === names.length, 'duplicate Skill name')
  if(cases.acceptance){
    if(execution?.mode==='fixed')throw new Error('fixed Skill settings cannot replace a rule execution recipe')
    assert(pair && targets.length===1 && skills.length===1,'source-rule acceptance requires the original paper task')
    const {runSourceRuleSkill}=await import('./skill-output.js')
    const task=await runSourceRuleSkill(skills[0]!,pair,cases,{draftId:draft.draftId,targetId:targets[0]!.id,
      reviewDigest:entryAddAcceptanceDigest(draft),casesSha256:intakeHash(source),evidenceDirectory:dirname(resolve(file))},
      feedback,formatIssues,execution?.isolatedDelivery,execution?.step)
    return {...task,casesSha256:intakeHash(source)}
  }
  let invoke=runDshSession
  if(execution){
    assert(execution.mode==='fixed','rule execution requires source-rule acceptance')
    const settings=await loadSettings()
    const effort=fixedSkillReasoning(execution.previous,settings,process.env.DSH_MED_CREATE_REASONING)
    invoke=(prompt,loaded)=>runDshSession(prompt,loaded,settings,effort)
  }
  type RowSession=Awaited<ReturnType<typeof isolatedSkillRows>>['session']
  const criteria=pair?.criteria,includeDelivery=Boolean(criteria?.length)
  const execute=async():Promise<{session:Omit<RowSession,'rowSessions'> & Partial<Pick<RowSession,'rowSessions'>>;
    results:unknown[]|null;deliverables?:string[];responseIssues?:SkillResponseIssue[]}>=>{
    // Complex published pairs use the same row isolation on an unguided
    // execution as on a diagnostic retry. Every row still delivers all
    // its fields, and the complete pair is compared to the frozen case.
    if (pair && (feedback?.length || complexCalculation(paperFields(object(publicCaseRows(input)!.rows[0]).fields),pair.inputs)))
      return isolatedSkillRows(input,skills,feedback,invoke,includeDelivery,formatIssues,fieldDetails)
    const review=targets.length===1 ? targets[0]!.skillReview : undefined
    const reviewed=pair?.inputs ?? (review ? [review.normal.input,review.boundary.input] : undefined)
    const {response,...session}=await invoke(skillTaskPrompt(names,input,feedback,reviewed,includeDelivery,formatIssues,fieldDetails),skills)
    const {result,issue}=inspectSkillTaskResponse(response,includeDelivery?pair!.inputs.length:undefined)
    return {session,results:result?.results??null,...(result?.deliverables?{deliverables:result.deliverables}:{}),
      ...(issue?{responseIssues:[issue]}:{})}
  }
  const {results,session,deliverables,responseIssues}=await execute()
  const mismatchKinds: MismatchKind[] = []
  const differences=taskResultDifferences(expected,results,results===null,mismatchKinds)
  const pattern=pair&&differences.length&&!responseIssues?.length?fixedResultPattern(expected,results):undefined
  return {passed: differences.length === 0, differences, mismatchKinds, results, ...(results===null?{invalidResponse:true}:{}), ...session,
    ...(pattern?{pattern}:{}),
    ...(responseIssues?.length?{responseIssues}:{}),
    ...(deliverables?{deliverables,deliverySha256:snapshotDigest(deliverables),criteriaSha256:snapshotDigest(criteria)}:{}),
    ...(differences.length ? {findings:responseIssues?.length?
      '输出格式未通过校验 '+responseIssues.join('，'):caseFindings(differences,mismatchKinds,pattern),
      feedback:executionFeedback(input,differences,mismatchKinds)} : {}),
    casesSha256:intakeHash(source)}
}

// An invalid envelope has no observable result to compare. Keep this
// distinction in both the live execution and replayed diagnostics.
export function taskResultDifferences(expected:unknown,results:unknown,invalidResponse:boolean|undefined,kinds?:MismatchKind[]) {
  if(invalidResponse){
    assert(results===null,'invalid task response contains observable results')
    kinds?.push('type')
    return ['results']
  }
  return compareSkillResults(expected,results,'results',kinds)
}

// Reconstruct the task observation when the execution matched the frozen
// answer but its subsequent independent source audit was inconclusive.
// The caller must still complete that audit before accepting the result.
export function matchedFrozenObservation(cases:ReturnType<typeof parseSkillCases>,
    task:SkillTaskCheck&{matchesFrozen?:boolean}):SkillTaskCheck {
  assert(!cases.acceptance && task.passed===false&&task.matchesFrozen===true&&
    !task.invalidResponse&&!task.responseIssues?.length&&!task.feedback?.length&&
    !task.differences.length&&!task.mismatchKinds?.length&&
    !taskResultDifferences(cases.expected,task.results,false).length,'previous delivery does not match the frozen case')
  skillExecutionSessionIds(task)
  const {matchesFrozen,findings,...observation}=task
  return {...observation,passed:true}
}

// Identical or empty results can be symptoms of either a weak input
// pair or an underspecified rule. Only the independent author decides.
const inputDiagnosis = '保持原文、字段和输入不变。先逐条重算。规则明确、字段有效，仅输入缺少必要条件或无法区分核心结果时，只返回 {"inputIssue":{"受影响的原字段名":"missing-input"}}。缺少必要条件、输入标志的唯一含义，或已定义单值字段在本行的适用对象或汇总范围时用 missing-input。逐字提取字段须区分对象标识、记录标识和原文片段，输入未唯一界定所指对象或片段时不得猜测。同一条输入中的事实或标记定义互相矛盾时用 conflicting-input，两例均不适用用 empty-field，缺少核心对照用 no-contrast。只标出受影响的公开字段，不给出答案或解释。原文规则不足或字段没有唯一可核实的定义时，只返回 {"unavailable":"缺少的判定依据"}。禁止人为改值。'

export type RulePassage={sourceRef:string;quote:string;outsidePreferredWindow?:true}
type RuleSupport=Record<string,{id:number;sourceRef:string;sha256:string}[]>

// Only cited primary sources are eligible. An independently selected
// passage can contain a formula, table or exception far from the initial
// quote. Never ask a model to reconstruct the verbatim text.
export function caseRuleIndex(sources:Map<string,string>,proofs:RulePassage[],supplement:RulePassage[]=[],reviewedSource?:RuleSupplement,
    includeShort=false,preserveOriginalIds=false):RulePassage[] {
  const clip=(window:ReturnType<typeof materialWindow>)=>reviewedSource?splitSupplementWindow(window,reviewedSource):window
  let supplementaryChars=0
  const reviewedSupplement=supplement.map(row=>{
    supplementaryChars+=row.quote.length
    return supplementaryChars<=96_000?row:{...row,outsidePreferredWindow:true as const}
  })
  const refs=[...new Set(proofs.map(p=>p.sourceRef).filter(ref=>/^paper:[1-9]\d*$/.test(ref) && sources.has(ref)))]
  if (!refs.length || refs.length>16)return []
  if(refs.every(ref=>sources.get(ref)!.length<=4096)){
    if(!supplement.length&&!reviewedSource&&!includeShort)return []
    const windows=refs.map(sourceRef=>clip({sourceRef,length:sources.get(sourceRef)!.length,
      ranges:[{start:0,end:sources.get(sourceRef)!.length}]}))
    return [...methodPassages(windows,sources),...reviewedSupplement]
  }
  const windows=refs.map(ref=>clip(materialWindow(ref,sources.get(ref)!,
    proofs.filter(p=>p.sourceRef===ref).map(p=>p.quote).join(' '),Math.floor(56000/refs.length))))
  const preferred=methodPassages(windows,sources)
  const outside=methodPassages(uncoveredMaterialWindows(windows,sources).map(clip),sources)
    .map(p=>({...p,outsidePreferredWindow:true as const}))
  // At design time the reviewed supplement precedes wider search results.
  // A later audit must also preserve IDs found outside the initial window.
  return preserveOriginalIds ? [...preferred,...outside,...reviewedSupplement] : [...preferred,...reviewedSupplement,...outside]
}

export function readRuleSupport(raw:unknown,names:string[],index:RulePassage[],located?:number[],visible?:ReadonlySet<number>):RuleSupport {
  assert(raw&&typeof raw==='object'&&!Array.isArray(raw),
    '顶层需同时返回 fields 和 ruleIds 两个对象。ruleIds 只列 fields 的顶层字段名及其原文编号。')
  const refs=object(raw,names)
  return Object.fromEntries(names.map(name=>{
    const ids=refs[name]
    assert(Array.isArray(ids) && ids.length>0 && ids.length<=6 && new Set(ids).size===ids.length,
      'ruleIds.'+name+' 需要 1 至 6 个互异的原文编号。')
    if (located) assert(ids.some(id=>located.includes(id)),name+' 缺少定位到的直接规则。无充分依据时返回 unavailable。')
    return [name,ids.map((id:unknown)=>{
      assert(typeof id==='number' && Number.isSafeInteger(id) && id>=0 && id<index.length && (!visible||visible.has(id)),
        'ruleIds.'+name+' 只能选 rule_index 内的原文编号。')
      const {sourceRef,quote}=index[id]!
      return {id,sourceRef,sha256:intakeHash(quote)}
    })]
  }))
}

// The execution prompt receives only the public task. A replay needs to
// recover the reviewed citations without trusting text in the case file.
function parseRuleEvidence(input:string,raw:unknown,maxCitations:number):RuleSupport {
  const rows=parseUnambiguousJson(input)
  assert(Array.isArray(rows) && rows.length===2,'ruleEvidence requires two paper inputs')
  const fields=paperFields(object(rows[0]).fields)
  assert.deepEqual(object(rows[1]).fields,fields,'case fields changed')
  const names=Object.keys(fields)
  const map=object(raw,names)
  return Object.fromEntries(names.map(name=>{
    const refs=map[name]
    assert(Array.isArray(refs) && refs.length>=1 && refs.length<=maxCitations,'missing or invalid rule evidence')
    const seen=new Set<number>()
    return [name,refs.map(value=>{
      const {id,sourceRef,sha256}=object(value,['id','sourceRef','sha256'])
      assert(typeof id==='number' && Number.isSafeInteger(id) && id>=0 && !seen.has(id) &&
        typeof sourceRef==='string' && /^paper:[1-9]\d{0,7}$/.test(sourceRef) &&
        typeof sha256==='string' && /^[0-9a-f]{64}$/.test(sha256),'invalid or duplicate rule citation')
      seen.add(id)
      return {id,sourceRef,sha256}
    })]
  }))
}

function verifiedPassage(ref:RuleSupport[string][number],index:RulePassage[]) {
  const row=index[ref.id]
  assert(row && row.sourceRef===ref.sourceRef && intakeHash(row.quote)===ref.sha256,'rule evidence changed')
  return row
}

function fieldPassageData(support:RuleSupport,index:RulePassage[]) {
  const passages=new Map<number,RulePassage>()
  const byField=Object.fromEntries(Object.entries(support).map(([name,refs])=>[name,refs.map(ref=>{
    passages.set(ref.id,verifiedPassage(ref,index))
    return ref.id
  })]))
  return {byField,passages:[...passages].map(([passageId,{sourceRef,quote}])=>({passageId,sourceRef,quote}))}
}

export function fieldPassages(support:RuleSupport,index:RulePassage[]) {
  return section('field_passages',fieldPassageData(support,index))
}

// Use verified source references and the reviewer's separate public-input
// conditions. The reviewer's reasoning and proposed results stay private.
function sourceInputFeedback(decisions:readonly SourceRuleDesign[],issues:ProbeIssues,index:RulePassage[]):ProbeCheckFeedback {
  const cited:RuleSupport=Object.fromEntries(Object.keys(issues).map(field=>{
    const ids=[...new Set(decisions.flatMap(d=>d.status==='unavailable'?
      d.inputIssues?.filter(issue=>ruleField(issue.id)===field).flatMap(issue=>issue.passageIds)??[]:[]))]
    return [field,ids.map(id=>{
      const row=index[id]!
      return {id,sourceRef:row.sourceRef,sha256:intakeHash(row.quote)}
    })]
  }))
  const inputRequirements:Record<string,string[]>={}
  for(const [field,code] of Object.entries(issues)){
    const conditions=decisions.flatMap(decision=>decision.status==='unavailable'?
      (decision.inputIssues??[]).filter(issue=>ruleField(issue.id)===field&&issue.code===code)
        .flatMap(issue=>issue.inputRequirement?[issue.inputRequirement]:[]):[])
    if(conditions.length)inputRequirements[field]=[...new Set(conditions)]
  }
  return {issues,evidence:fieldPassageData(cited,index),
    ...(Object.keys(inputRequirements).length?{inputRequirements}:{})}
}

function visibleRuleIds(index:RulePassage[],support?:RuleSupport,located:readonly number[]=[]):Set<number> {
  const visible=new Set(index.flatMap((row,id)=>row.outsidePreferredWindow?[]:[id]))
  const selected=[...located,...Object.values(support??{}).flat().map(ref=>ref.id)]
  for(const id of selected){
    if(!index[id])continue
    visible.add(id)
  }
  return visible
}

function indexedRules(index:RulePassage[],visible:ReadonlySet<number>,cited:ReadonlySet<number>) {
  return section('rule_index',index.flatMap(({sourceRef,quote},passageId)=>visible.has(passageId)?
    [{passageId,sourceRef,...(cited.has(passageId)?{from:'field_passages'}:{quote})}]:[]))
}

// Selectors can miss a limiting clause on a different page. Use the same
// source scope at design, first calculation, input diagnosis and replay.
// The executor never receives this material or a previous answer.
function ruleContext(basis:string,index:RulePassage[],support?:RuleSupport,located:readonly number[]=[],
    format:'request'|'evidence'='request') {
  // Only reuse evidence verified in this request. Identical wording at a
  // different source position remains a separate rule.
  const evidence=support?fieldPassageData(support,index):undefined
  const cited=new Set(format==='request'?evidence?.passages.map(row=>row.passageId):[])
  return [basis,...(cited.size?[paperPrompts['5-03-citation-link']]:[]),
    ...(evidence?[section('field_passages',evidence)]:[]),
    ...(index.length?[indexedRules(index,visibleRuleIds(index,support,located),cited)]:[])].join('\n')
}

// Compile the public contract before either test input is available. Each
// expected value must satisfy the same explicit shape in all calculations.
function defineFields(fields:unknown,support?:RuleSupport) {
  const definitions=fieldNames(fields)
  const checks=Object.entries(definitions).map(([name,raw])=>{
    const label='fields.'+name
    const spec=readCaseField(raw,label)
    return {name,spec,field:caseFieldDescription(spec,label)}
  })
  return {
    definitions,
    fields:Object.fromEntries(checks.map(c=>[c.name,c.field])),
    ...(support?{support}:{}),
    validate:(row:Record<string,unknown>,i:number,input?:string)=>{
      for(const {name,spec,field} of checks){
        try{validateCaseField(spec,row[name],'expected['+i+'].'+name,input)}
        catch(error){
          const detail=error instanceof Error?error.message:'invalid field'
          throw new CaseValueFormatError(name,'expected['+i+'].'+name+' 不符合预先定义的字段 '+field+'。'+detail+
            ' 不得更改约定或猜测数值。'+(row[name]===null?inputDiagnosis:''))
        }
      }
    },
  }
}

// Construct a local oracle independently of the generated Skill. Only the
// input, field meanings and field names are visible to the execution agent.
export function paperCaseAssertions(raw:Record<string,unknown>, inputs:string[]) {
  if (Object.hasOwn(raw,'unavailable')) {
    object(raw,['unavailable'])
    return {unavailable:text(raw.unavailable,'unavailable',800)}
  }
  const {fields,expected} = object(raw,['fields','expected'])
  const definitions = paperFields(fields)
  const names = Object.keys(definitions)
  assert(inputs.length===2,'inputs 需要两行。')
  const rows=paperResultRows(expected,definitions,inputs,'expected')
  assert(names.some(k=>!sameCaseValue(rows[0]![k],rows[1]![k])), '两行 expected 完全相同，重复字段为 ' + JSON.stringify(names) +
    '。'+inputDiagnosis)
  const input=JSON.stringify(inputs.map(input=>({input,fields:definitions})))
  return parseSkillCases(JSON.stringify({input,expected}))
}

type FixedCases=ReturnType<typeof parseSkillCases>
type CaseAsk=(prompt:string,parse:(raw:Record<string,unknown>,last?:boolean)=>FixedCases|undefined,
  preferReasoning?:boolean)=>Promise<FixedCases|undefined>

function calculationPrompt(context:string,fields:Record<string,string>,disagreement?:CalculationOptions['disagreement'],partition=false) {
  return [context,section('fields',fields),...(disagreement?[section('disagreement',disagreement.fields)]:[]),
    ...(disagreement?.details.length?[section('disagreement_details',disagreement.details)]:[]),
    paperPrompts['5-03-recompute'],...(partition?[paperPrompts['5-03-recompute-row']]:[]),
    paperPrompts['5-03-precision']].join('\n')
}

type FieldValidation=ReturnType<typeof defineFields>['validate']

// A frozen paper pair contains the public contract serialized by defineFields.
// Reuse it before comparing independent calculations, including when BOTH
// authors return the same invalid type. Never infer a type from the answer.
function publishedFieldCheck(fields:Record<string,string>):FieldValidation {
  const typed=publishedFieldDefinitions(fields)
  return Object.keys(typed).length ? defineFields(typed).validate : ()=>{}
}
// Only a public field name and a closed diagnosis may reach a new probe.
// Never forward an answer, a row index or a free-form reviewer explanation.
type InputIssue=import('./route-skill.js').ProbeIssues
function readInputIssue(raw:unknown,fields:Record<string,string>):InputIssue {
  const report=object(raw)
  const names=Object.keys(fields).filter(name=>Object.hasOwn(report,name))
  assert(names.length && names.length===Object.keys(report).length,
    'inputIssue 只能标注一个或多个当前 fields 中的字段。'+inputDiagnosis)
  return Object.fromEntries(names.map(name=>{
    const code=probeIssueCodes.find(value=>value===report[name])
    assert(code,
      'inputIssue.'+name+' 只能使用 missing-input、conflicting-input、empty-field 或 no-contrast。'+inputDiagnosis)
    return [name,code] as const
  }))
}

function readCalculation(raw:Record<string,unknown>,fields:Record<string,string>,inputs:string[],validate?:FieldValidation) {
  if (Object.hasOwn(raw,'inputIssue')) {
    const {inputIssue}=object(raw,['inputIssue'])
    return {unavailable:auditIssues.inputIssue,inputIssue:readInputIssue(inputIssue,fields)}
  }
  if (Object.hasOwn(raw,'unavailable')) return paperCaseAssertions(raw,inputs)
  const {expected}=object(raw,['expected'])
  const result=paperCaseAssertions({fields,expected},inputs)
  if (!('unavailable' in result)) {
    const rows=result.expected.map(row=>object(row))
    if (validate) rows.forEach((row,i)=>validate(row,i,inputs[i]))
    const empty=Object.keys(fields).filter(k=>rows.every(row=>row[k]===null))
    assert(!empty.length,'两个输入都缺少可核对的结果 '+JSON.stringify(empty)+'。'+inputDiagnosis)
  }
  return result
}

// Only emit these local diagnostics. A free-text explanation could include
// answers and must never become feedback for the Skill under test.
export const auditIssues={
  inputIssue:'两条输入不足以检验核心规则，请核对输入条件。',
  coverage:'公开字段未覆盖全部必需结果，请核对要求和验收范围，保留已冻结用例。',
  unavailable:'缺少可唯一确定预期的依据，请核对原文和字段定义。',
  invalid:'复算返回值未通过字段校验，请检查类型、单位和返回格式。',
  disagreement:'两次复算结果不同，请核对分歧字段的适用条件。',
  precision:'两次复算仅在容差内相同，请核对字段精度再修订预期。',
}
type AuditIssue=keyof typeof auditIssues
function unresolved(disputed:string[],issues:Set<AuditIssue>,paths:Pick<CasePreparationFeedback,'affectedPaths'>={}) {
  const codes=issues.size ? [...issues] : ['disagreement' as const]
  return {status:'unresolved' as const,disputed,issues:codes,reason:codes.map(k=>auditIssues[k]).join(''),...paths}
}

type CalculationOrder='forward'|'reverse'|'adjudication'
type CalculationOptions={validate?:FieldValidation;disagreement?:{fields:string[];details:ExecutionFieldDetails};issues:Set<AuditIssue>;
  inputIssues?:InputIssue[];formatFields?:Set<string>;partition?:CalculationOrder;firstPass?:boolean;observationFields?:readonly string[];
  contrastGaps?:InputIssue}

function checkInvariantFields(result:FixedCases,observationFields?:readonly string[]) {
  if(!observationFields)return
  const rows=result.expected.map(row=>object(row))
  for(const k of Object.keys(rows[0]!))
    assert(observationFields.includes(k)||sameCaseValue(rows[0]![k],rows[1]![k]),
      '独立审查判为固定的字段在两例中出现不同值，请核对其适用条件。'+inputDiagnosis)
}

function independentlyCalculate(basis:string,initial:FixedCases,inputs:string[],ask:CaseAsk,
  reverse:boolean,options:CalculationOptions) {
  const {validate,disagreement,issues}=options
  const [{fields}]=parseUnambiguousJson(initial.input) as [{fields:Record<string,string>}]
  if(options.partition)return calculateSeparateRows(basis,inputs,fields,ask,options.partition,options)
  const order=reverse?[...inputs].reverse():inputs
  const context=[basis,section('inputs',order),...inputWindows(order),section('verification',{order:reverse?'reverse':'forward'})].join('\n')
  return ask(calculationPrompt(context,fields,disagreement),(raw,last)=>{
    try {
      const result=readCalculation(raw,fields,order,validate)
      if ('unavailable' in result) {
        if ('inputIssue' in result) options.inputIssues?.push(result.inputIssue)
        issues.add('inputIssue' in result?'inputIssue':'unavailable')
        return
      }
      checkInvariantFields(result,options.observationFields)
      return reverse ? {input:initial.input,expected:[...result.expected].reverse()} : result
    } catch (error) {
      if (!last) throw error
      if(error instanceof CaseValueFormatError)options.formatFields?.add(error.field)
      issues.add('invalid')
      return
    }
  })
}

// Each round derives every field independently for both inputs. Row IDs and
// the round label are part of the actual reply, so retries cannot be combined
// into a majority across independent reference calculations.
async function calculateSeparateRows(basis:string,inputs:string[],fields:Record<string,string>,
    ask:CaseAsk,order:CalculationOrder,options:CalculationOptions) {
  const indexes=order==='reverse'?[1,0]:[0,1]
  const answers=await mapBatches(indexes,async index=>{
    const rowId=index+1,input=inputs[index]!
    const localIssues=new Set<AuditIssue>(),formatFields=new Set<string>()
    let inputIssue:InputIssue|undefined,reconsidered=false
    const context=[basis,section('inputs',[input]),section('verification',{order,rowId})].join('\n')
    const result=await ask(calculationPrompt(context,fields,options.disagreement,true),(raw,last)=>{
      try {
        const {rowId:actual,order:round,...body}=raw
        assert(actual===rowId&&round===order,'原样返回 verification 的 rowId 和 order。')
        if(Object.hasOwn(body,'inputIssue')){
          const report=object(body,['inputIssue'])
          const issue=readInputIssue(report.inputIssue,fields)
          assert(Object.values(issue).every(code=>code==='missing-input'||code==='conflicting-input'),
            '单行只能核对本行的 missing-input 或 conflicting-input。跨行对比由 CLI 完成。')
          inputIssue=issue
          localIssues.add('inputIssue')
          return
        }
        if(Object.hasOwn(body,'unavailable')){
          object(body,['unavailable'])
          text(body.unavailable,'unavailable',800)
          if(options.firstPass&&!last&&!reconsidered){
            reconsidered=true
            assert.fail('第一次无法核实预期。回查本行条件、原文与全部字段，不能删减必需结果。'+inputDiagnosis)
          }
          localIssues.add('unavailable')
          return
        }
        const {expected}=object(body,['expected'])
        const row=paperResultRow(expected,fields,input,'expected')
        options.validate?.(row,index,input)
        return {input:JSON.stringify([{input,fields}]),expected:[row]}
      }catch(error){
        if(!last)throw error
        if(error instanceof CaseValueFormatError)formatFields.add(error.field)
        localIssues.add('invalid')
        return
      }
    },true)
    return {index,result,issues:localIssues,formatFields,inputIssue}
  })
  // A round contributes at most one input diagnosis, even if both independent
  // row requests report a problem. Different diagnoses of the same field are
  // unresolved, rather than a manufactured consensus about the input.
  const combined:InputIssue={}
  for(const answer of answers){
    for(const issue of answer.issues)options.issues.add(issue)
    for(const field of answer.formatFields)options.formatFields?.add(field)
    for(const [name,code] of Object.entries(answer.inputIssue??{})){
      if(combined[name]&&combined[name]!==code)options.issues.add('disagreement')
      combined[name]=code
    }
  }
  if(Object.keys(combined).length)options.inputIssues?.push(combined)
  if(answers.some(answer=>!answer.result))return
  const expected=answers.sort((a,b)=>a.index-b.index).map(answer=>answer.result!.expected[0])
  // Each row is well typed at this point. An unexercised field is a
  // property of the pair, not a malformed response from either author.
  // During preparation, ask two other readers to check it before
  // considering a change to either input. Frozen cases remain immutable.
  if(options.contrastGaps){
    const names=Object.keys(fields),[first,second]=expected.map(row=>object(row))
    const empty=names.filter(k=>first![k]===null&&second![k]===null)
    if(empty.length)for(const key of empty)options.contrastGaps[key]='empty-field'
    else if(names.every(k=>sameCaseValue(first![k],second![k])))
      for(const key of options.observationFields??names)options.contrastGaps[key]='no-contrast'
    if(Object.keys(options.contrastGaps).length)return
  }
  try{
    const result=paperCaseAssertions({fields,expected},inputs)
    assert(!('unavailable' in result))
    checkInvariantFields(result,options.observationFields)
    const empty=Object.keys(fields).filter(name=>expected.every(row=>object(row)[name]===null))
    assert(!empty.length,'两行均缺少可核对的结果 '+JSON.stringify(empty))
    return result
  }catch(error){
    if(!(error instanceof assert.AssertionError||error instanceof CaseValueFormatError))throw error
    options.issues.add('invalid')
    return
  }
}

function complexCalculation(fields:Record<string,string>,inputs:readonly string[]) {
  return Object.values(publishedFieldDefinitions(fields)).some(field=>field.type==='array'||field.type==='object') ||
    Object.keys(fields).length>8 || inputs.reduce((length,input)=>length+input.length,0)>8_000
}

function differentFields(a:FixedCases,b:FixedCases) {
  return [...new Set(compareSkillResults(a.expected,b.expected).map(path=>
    /^results\[\d+\]\.([a-z][a-z0-9_]{0,47})(?:$|\.|\[)/.exec(path)?.[1]??path))]
}

function calculationDetails(a:FixedCases,b:FixedCases,exact=false) {
  const kinds:MismatchKind[]=[]
  const paths=compareResults(a.expected,b.expected,'results',kinds,undefined,exact)
  return executionFieldDetails(a.input,paths,kinds)
}

// A scalar belongs in affectedFields only. Preserve the neutral, public
// column names across rounds without identifying the input or the author.
function calculationPaths(names:string[],details:ExecutionFieldDetails) {
  const paths=[...new Set(details.map(row=>row.field).filter(path=>{
    const [root]=path.split(/\[\]|\./,1)
    return root!==path&&names.includes(root!)
  }))].sort().slice(0,maxFeedbackPaths)
  return paths.length ? {affectedPaths:paths} : {}
}

// Compare complete independently derived answers, never per-field majorities
// or an answer selected because it happens to match the implementation.
export async function corroborateCases(basis:string,initial:FixedCases,inputs:string[],ask:CaseAsk,validate?:FieldValidation,
    observationFields?:readonly string[]) {
  assert(isPaperCasePair(initial,inputs),'fixed paper inputs changed')
  const [{fields}]=parseUnambiguousJson(initial.input) as [{fields:Record<string,string>}]
  const equal=(a:FixedCases,b:FixedCases)=>!differentFields(a,b).length
  const issues=new Set<AuditIssue>()
  const inputIssues:InputIssue[]=[]
  const formatFields=new Set<string>()
  const options={...(validate?{validate}:{}),...(observationFields?{observationFields}:{}),issues,inputIssues,formatFields}
  // The first calculation establishes the pair. Keep the peer's two inputs
  // separate when a structured result or a long record could mix objects,
  // field shapes, or denominators. Compare only complete rounds.
  const split=complexCalculation(fields,inputs)
  const other=await independentlyCalculate(basis,initial,inputs,ask,true,
    split?{...options,partition:'reverse'}:options)
  if (other && equal(initial,other)) return {status:'consistent' as const,cases:initial,computations:1}
  // No competing answer exists when a reviewer cannot compute the pair.
  // Keep that explanation private. The next author still gets every field.
  const disputed=other ? differentFields(initial,other) : []
  const details=other?calculationDetails(initial,other):[]
  const third=await independentlyCalculate(basis,initial,inputs,ask,false,{
    ...options,...(disputed.length?{disagreement:{fields:disputed,details}}:{}),
    ...(split?{partition:'adjudication' as const}:{}),
  })
  if (third && equal(initial,third)) return {status:'consistent' as const,cases:initial,computations:2}
  if (other && third && equal(other,third)) {
    if (snapshotDigest(other.expected)===snapshotDigest(third.expected))
      return {status:'corrected' as const,cases:other,disputed,computations:2}
    issues.add('precision')
  }
  // Preserve the distinction between two independent input objections and
  // an inconclusive mix of an objection and a conflicting numerical result.
  if (other && !third || third && !other) issues.add('disagreement')
  // The last computation can disagree on a different set of fields. Report
  // the union in contract order without ever assembling a per-field answer.
  const affected=new Set([...disputed,...inputIssues.flatMap(issue=>Object.keys(issue))])
  if (third) for (const name of differentFields(initial,third)) affected.add(name)
  const names=Object.keys(fields).filter(name=>!affected.size || affected.has(name))
  const paths=calculationPaths(names,[...details,...(third?calculationDetails(initial,third):[])])
  return {...unresolved(names,issues,paths),computations:2,inputIssues,
    ...(formatFields.size?{formatFields:[...formatFields]}:{})}
}

/** Only accept the exact ordered inputs and field contract for this reviewed pair. */
export function isPaperCasePair(initial:FixedCases, inputs:string[]) {
  try {
    if(initial.acceptance) return initial.acceptance.inputsSha256===snapshotDigest(inputs) &&
      sourceRuleInput(initial.acceptance.criteria,inputs)===initial.input
    const rows=parseUnambiguousJson(initial.input)
    if (!Array.isArray(rows) || rows.length!==2) return false
    const reconstructed=paperCaseAssertions({fields:rows[0]?.fields,expected:initial.expected},inputs)
    return !('unavailable' in reconstructed) && reconstructed.input===initial.input
  } catch {return false} // A manual --cases file is not a paper oracle.
}

// The reviewer may see the same public field definitions as the executor,
// for failed fields only. Never derive a type or an example from the oracle.
export function failedCaseFields(fixed:FixedCases,inputs:string[],paths:string[]):Record<string,string> {
  if (!isPaperCasePair(fixed,inputs)) return {}
  const [{fields}]=parseUnambiguousJson(fixed.input) as [{fields:Record<string,string>}]
  const names=paths.flatMap(path=>{
    const name=/^results\[\d+\]\.([a-z][a-z0-9_]{0,47})(?:$|\.|\[)/.exec(path)?.[1]
    return name && Object.hasOwn(fields,name) ? [name] : []
  })
  const criteria=new Map(fixed.acceptance?.criteria.map(criterion=>[ruleField(criterion.id),criterion.text])??[])
  return Object.fromEntries([...new Set(names)].map(name=>[name,criteria.has(name)?fields[name]+' 原要求 '+criteria.get(name):fields[name]!]))
}

function paperCaseContext(draft:EntryAddDraft,target:Outcome,supplement?:RuleSupplement,includeShort=false,preserveOriginalIds=false) {
  const receipt=autoReceipt(draft)!
  const item=receipt.routingPlan.items.find(t=>t.id===target.id)!
  const review=target.skillReview
  assert(item.type==='skill' && !target.bindings?.length && review, 'paper cases require an unbound auto Skill with reviewed probes')
  const needs=receipt.routingPlan.needs.filter(n=>item.functionIds.includes(n.id))
  assert(needs.length && needs.length===item.functionIds.length,'missing original requirements')
  const inputs=[review.normal.input,review.boundary.input]
  const sources=routeSources(draft.paper!).sources
  const {passages,parts}=skillPassages(needs,item.evidence,sources)
  const proofs=[...item.evidence,...parts.flatMap(p=>[p.evidence,...(p.supplementaryEvidence ?? [])])]
  let supplemental:RulePassage[]=[]
  if (supplement) {
    const materials=draft.paper!.materials
    assert(materials.length===1 && sources.has('paper:1') && !materials[0]!.repoProbe &&
      [...item.evidence,...parts.map(p=>p.evidence)].some(p=>p.sourceRef==='paper:1'),'missing original paper citation')
    supplemental=additionalPassages(materials[0]!,supplement)
    assert(supplemental.length,'additional ranges contained no usable passages')
  }
  const index=caseRuleIndex(sources,proofs,supplemental,draft.paper!.ruleSupplement,includeShort,preserveOriginalIds)
  const focus=review.verifiability?.needId
  assert(!focus || needs.some(n=>n.id===focus),'probe requirement changed')
  // The original needs can abbreviate caller-provided inputs. Include only
  // the scope-bound public input contract, never the steps, example values
  // or the author's proposed success criterion in an independent check.
  assert(item.skill && item.skill.input.trim(),'missing reviewed input contract')
  const basis=[modelScope,section('requirements',needs),section('declared_input',item.skill.input),
    'declared_input 只列 3-02 声明的调用输入。以原文和 requirements 为准，不把声明当作规则或实测值。',
    ...(focus?[section('focus_need',focus)]:[]),section('passages',{passages})].join('\n')
  return {basis,inputs,review,index,criteria:requiredResults(needs),
    originalRequest:{query:draft.query,deriveFromMaterials:draft.paper!.deriveFromMaterials===true}}
}

async function preparationScope(draft:EntryAddDraft,target:Outcome,context:ReturnType<typeof paperCaseContext>,supplement?:RuleSupplement):Promise<CasePreparationScope> {
  return {draftId:draft.draftId,acceptanceSha256:(await import('../entry-add-draft.js')).entryAddAcceptanceDigest(draft),targetId:target.id,
    contextSha256:snapshotDigest({basis:context.basis,index:context.index,inputs:context.inputs,
      criteria:context.criteria,supplement:supplement??null}),
    criteriaSha256:snapshotDigest(context.criteria),criteriaCount:context.criteria.length}
}

export async function reviewedCasePreparationScope(draft:EntryAddDraft,target:Outcome,supplement?:RuleSupplement) {
  return preparationScope(draft,target,paperCaseContext(draft,target,supplement),supplement)
}

// A separate handoff may carry only a standalone Skill. A pre-freeze input
// revision stays inside the draft and can retain pinned upstream Skills.
export function standaloneSkillIdentity(draft:EntryAddDraft,target:Outcome) {
  const item=autoReceipt(draft)!.routingPlan.items.find(t=>t.id===target.id)
  assert(item && standaloneSkill(item,target.bindings),'handoff requires a standalone reviewed Skill')
  return probeRevisionIdentity(draft,target)
}

export function probeRevisionIdentity(draft:EntryAddDraft,target:Outcome) {
  const {routingPlan:plan,outcomes}=autoReceipt(draft)!
  const item=plan.items.find(t=>t.id===target.id)
  assert(item?.skill && unboundSkill(item,target.bindings) && target.skillReview,
    '输入重审要求有已复核用例且未绑定工具的 Skill。')
  const upstream=[]
  if (!standaloneSkill(item,target.bindings)) {
    // Walk consumers before providers. Include the transitive inputs, but
    // unrelated sibling revisions must not invalidate a reviewed pair.
    const needed=new Set([target.id])
    for (const step of dependencyOrder(plan.items).reverse()) {
      if (!needed.has(step.id)) continue
      const refs=step.relations.filter(r=>r.type==='requires').map(r=>r.targetRef)
      assert.deepEqual(refs.sort(),step.requires.map(id=>'item:'+id).sort(),'必需依赖与原计划不一致。')
      step.requires.forEach(id=>needed.add(id))
      if (step.id===target.id) continue
      const source=outcomes.find(o=>o.id===step.id)
      assert(source?.entryId && source.version && !source.bindings?.length,'上游 Skill 缺少固定版本或已有工具绑定。')
      if (source.outcome==='reuse') {
        const ref=plan.candidates.find(c=>c.ref===step.reuseRef)
        assert(step.type==='skill' && step.decision==='reuse' && ref?.type==='skill' && ref.entryId===source.entryId &&
          ref.version===source.version && ref.digest && !ref.tool,'复用 Skill 与目录快照不一致。')
        upstream.push({step,source,digest:ref.digest})
      } else {
        assert(source.outcome==='generated' && source.skillReview && unboundSkill(step,source.bindings) &&
          source.files?.length,'输入重审需要版本固定且无工具绑定的上游 Skill。')
        upstream.push({step,source})
      }
    }
  }
  const {reviseTarget,reviewRequirements,...paper}=draft.paper!
  const {id,functionIds,role,capabilities,declarations,relations,requiredResources,expected,skill:{input,output,toolRefs}}=item
  return snapshotDigest({paper,needs:plan.needs,id,functionIds,role,capabilities,declarations,relations,requiredResources,expected,input,output,toolRefs,
    ...(upstream.length ? {upstream:upstream.sort((a,b)=>a.step.id < b.step.id ? -1 : a.step.id > b.step.id ? 1 : 0)} : {})})
}

export async function reviewedPaperPair(draft:EntryAddDraft,target:Outcome,initial:FixedCases,root?:string,additional?:RuleSupplement,
    originalDraftId?:string) {
  assert(!additional || !initial.ruleSupplement,'a frozen evidence set cannot be replaced')
  assert(!originalDraftId||!initial.acceptance||originalDraftId===initial.acceptance.sourceDraftId,'source-rule draft changed')
  const original=originalDraftId??initial.acceptance?.sourceDraftId
  if(additional)additional=parseSupplement(additional)
  const seen=new Set<string>()
  const {loadEntryAddDraft}=await import('../entry-add-draft.js')
  let identity:string|undefined
  for (;;) {
    const review=target.skillReview
    if (!review || target.bindings?.length || seen.has(draft.draftId)) return
    seen.add(draft.draftId)
    const inputs=[review.normal.input,review.boundary.input]
    if (isPaperCasePair(initial,inputs) && (!original || original===draft.draftId)) {
      const {basis,index,...context}=paperCaseContext(draft,target,initial.ruleSupplement ?? additional,
        Boolean(initial.acceptance),Boolean(additional&&initial.ruleEvidence))
      if(initial.acceptance)assert(initial.acceptance.sourceDraftId===draft.draftId &&
        initial.acceptance.criteriaSha256===snapshotDigest(context.criteria) &&
        initial.acceptance.inputsSha256===snapshotDigest(context.inputs),
        'source-rule contract changed from the reviewed paper task')
      // Digests and measured deliveries bind the complete source text. Keep
      // request instructions and compact references out of the evidence.
      const evidence=ruleContext(basis,index,initial.ruleEvidence,[],'evidence')
      return {...context,basis:evidence,ruleBasis:basis,index,sourceDraftId:draft.draftId,
        ...(!initial.ruleEvidence && index.length ? {lookup:{basis,index}} : {})}
    }
    if (!draft.parentDraftId || seen.size>=64) return
    const parent=await loadEntryAddDraft(draft.parentDraftId,root)
    const old=autoReceipt(parent)?.outcomes.find(t=>t.id===target.id)
    if (draft.query!==parent.query || !old?.skillReview || old.bindings?.length) return
    identity??=probeRevisionIdentity(draft,target)
    if (identity!==probeRevisionIdentity(parent,old)) return
    draft=parent
    target=old
  }
}

// No expected value, execution result, diagnosis or generated Skill appears
// in either request. Reorder the second pair to catch dependence on position.
export async function reviewFrozenAnswers(basis:string,inputs:string[],initial:FixedCases,ask:CaseAsk,exact=false,
    reverseAsk:CaseAsk=ask,partition=false) {
  assert(isPaperCasePair(initial,inputs),'fixed paper inputs changed')
  const [{fields}]=parseUnambiguousJson(initial.input) as [{fields:Record<string,string>}]
  const validate=publishedFieldCheck(fields)
  const forward=new Set<AuditIssue>(), reverse=new Set<AuditIssue>()
  const front:InputIssue[]=[],back:InputIssue[]=[]
  // Collect the two reports in request order, regardless of latency. Only
  // public field names and validated codes can appear in the audit.
  const [first,second]=await mapBatches([
    ()=>independentlyCalculate(basis,initial,inputs,ask,false,{validate,issues:forward,inputIssues:front,
      ...(partition?{partition:'forward' as const}:{})}),
    ()=>independentlyCalculate(basis,initial,inputs,reverseAsk,true,{validate,issues:reverse,inputIssues:back,
      ...(partition?{partition:'reverse' as const}:{})}),
  ],calculate=>calculate())
  const inputIssues=[...front,...back]
  const issues=new Set([...forward,...reverse])
  if (!first || !second) {
    const affected=new Set(inputIssues.flatMap(issue=>Object.keys(issue)))
    const names=Object.keys(fields)
    const result=unresolved(issues.size===1 && issues.has('inputIssue') && affected.size ?
      names.filter(name=>affected.has(name)) : names,issues)
    return inputIssues.length ? {...result,inputIssues} : result
  }
  const inconsistent=differentFields(first,second)
  if (inconsistent.length) return unresolved(inconsistent,issues,
    calculationPaths(inconsistent,calculationDetails(first,second)))
  // Numeric tolerance is not transitive. Both reports must independently
  // match the original, even when they agree within tolerance with each other.
  const disputed=[...new Set([...differentFields(initial,first),...differentFields(initial,second)])]
  // Two values may compare equal within execution tolerance, but a new
  // reference requires two identical derivations of the complete pair.
  if ((disputed.length || exact) && (snapshotDigest(first.expected)!==snapshotDigest(second.expected) ||
      exact && !disputed.length && snapshotDigest(first.expected)!==snapshotDigest(initial.expected))) {
    const names=disputed.length ? disputed : Object.keys(fields)
    const details=calculationDetails(first,second,true)
    if(exact&&!disputed.length)details.push(...calculationDetails(initial,first,true),...calculationDetails(initial,second,true))
    return unresolved(names,issues.add('precision'),calculationPaths(names,details))
  }
  const proposal={...first,...(initial.ruleEvidence?{ruleEvidence:initial.ruleEvidence}:{}),
    ...(initial.ruleSupplement?{ruleSupplement:initial.ruleSupplement}:{})}
  return disputed.length ? {status:'disputed' as const,disputed,proposal} : {status:'consistent' as const}
}

// For a frozen pair without citations, locate applicable clauses in the
// original source. Only public field descriptions go to the locator. Its
// IDs are navigation hints, never a new rule or an edit to the case file.
export async function locateFrozenRules(lookup:{basis:string;index:RulePassage[]},initial:FixedCases,author:CaseAuthor) {
  const {basis,index}=lookup
  const [{fields}]=parseUnambiguousJson(initial.input) as [{fields:Record<string,string>}]
  const {ids,byField}=await locateRules(basis,index,author,{frozen:paperFields(fields)})
  const passages=ids.map(id=>({id,sourceRef:index[id]!.sourceRef,sha256:intakeHash(index[id]!.quote)}))
  const support=locatedSupport({passages,byField})
  // A search result can guide reading but never becomes part of the frozen
  // cases. Resolve actual quotations locally using the same reader as 5-03.
  const context=ids.length?[section('located_ids',ids),fieldPassages(support,index)].join('\n'):''
  return {passages,byField,context}
}

function locatedSupport({passages,byField}:{passages:RuleSupport[string];byField:Record<string,number[]>}):RuleSupport {
  const refs=new Map(passages.map(p=>[p.id,p]))
  return Object.fromEntries(Object.entries(byField).map(([name,selected])=>[name,selected.map(id=>{
    const ref=refs.get(id)
    assert(ref,'missing rule lookup reference')
    return ref
  })]))
}

// A locator supplies reading hints, never a diagnosis. Re-open only the
// failed fields in the original, authenticated scope. Extra material opened
// solely to audit an old answer may not cross into the repair request.
export function failedRulePassages(fixed:FixedCases,fields:Record<string,string>,
    pair:Pick<NonNullable<Awaited<ReturnType<typeof reviewedPaperPair>>>,'index'|'sourceDraftId'>,
    frozen:string,audit?:Awaited<ReturnType<typeof auditFrozenPaperCases>>):Record<string,RulePassage[]> {
  let support=fixed.ruleEvidence
  if (!support && audit?.status==='consistent' && 'ruleLookup' in audit && audit.ruleLookup && !audit.reviewSource) {
    assert(audit.casesSha256===frozen && audit.sourceDraftId===pair.sourceDraftId,'different paper case audit')
    support=locatedSupport(audit.ruleLookup)
  }
  if (!support) return {}
  return Object.fromEntries(Object.entries(support).filter(([k,refs])=>Object.hasOwn(fields,k) && refs.length)
    .map(([k,refs])=>[k,refs.map(ref=>verifiedPassage(ref,pair.index))]))
}

// Keep proof order stable even when the reverse session finishes first.
async function reviewWithAuthors(source:NonNullable<Awaited<ReturnType<typeof reviewedPaperPair>>>,
    initial:FixedCases,sessions:AuthorSession[],exact=false,partition=false) {
  const {authorReply}=await import('./plan.js')
  const locations:AuthorSession[]=[]
  const located=source.lookup && await locateFrozenRules(source.lookup,initial,stage=>authorReply(stage,locations))
  const context=initial.ruleEvidence?ruleContext(source.ruleBasis,source.index,initial.ruleEvidence):source.basis
  const basis=located?.context ? context+'\n'+located.context : context
  const result=await reviewFixedContract(basis,source,initial,sessions,authorReply,exact,partition)
  return {...result,...(located?{ruleLookup:{passages:located.passages,byField:located.byField,sessions:locations}}:{})}
}

// The scope reader sees only the public task. An uncovered requirement
// prevents a verdict regardless of either calculation. Keep the complete
// coverage receipt and never charge a computation that did not take place.
export async function reviewFixedContract(basis:string,source:{inputs:string[];criteria:Criterion[]},
    initial:FixedCases,sessions:AuthorSession[],author:typeof import('./plan.js').authorReply,exact=false,partition=false) {
  const forward:AuthorSession[]=[], reverse:AuthorSession[]=[], auditors:AuthorSession[]=[]
  const [{fields}]=parseUnambiguousJson(initial.input) as [{fields:Record<string,string>}]
  const coverage=await checkCoverage(basis,source.criteria,paperFields(fields),log=>author('5-03-cases',log),auditors,source.inputs)
  const missing=uncoveredResults(coverage)
  if(missing.length)return {computations:0 as const,coverage,review:{
    ...unresolved(Object.keys(fields),new Set<AuditIssue>(['coverage'])),
    reason:auditIssues.coverage+'未覆盖要求编号 '+missing.map(m=>m.id).join('、')+'。未发起答案复算。'}}
  const review=await reviewFrozenAnswers(basis,source.inputs,initial,author('5-03-recompute',forward),exact,
    author('5-03-recompute',reverse),partition||complexCalculation(fields,source.inputs))
  sessions.push(...forward,...reverse)
  return {review,coverage,computations:2 as const}
}

// Both reviewers independently check whether the complete task admits
// genuinely open outputs governed by the paper. A fixed computational or
// categorical result must continue through the existing fixed-case path.
export async function reviewSourceRules(source:{basis:string;ruleBasis?:string;index:RulePassage[];inputs:string[];criteria:Criterion[];
    originalRequest?:{query:string;deriveFromMaterials?:boolean}},
    ask:ReturnType<typeof import('./plan.js').authorReply>,frozen?:RuleSupport,
    navigation?:{requirementIds:number[];affectedFields:string[];affectedPaths?:string[]}) {
  const {basis,index,inputs,criteria}=source
  assert(criteria.length<=maxCaseFields && inputs.length===2,'invalid source-rule review scope')
  const readings:SourceRuleDesign[][]=[]
  const review=async(located:readonly number[]=[],focus:readonly number[]=[])=>{
    const visible=visibleRuleIds(index,frozen,located)
    const context=ruleContext(source.ruleBasis??basis,index,frozen,located)
    const requirementIds=[...new Set([...(navigation?.requirementIds??[]),...focus])]
    const affectedFields=navigation?.affectedFields??[]
    const affectedPaths=navigation?.affectedPaths??[]
    const decisions=await mapBatches([false,true],reverse=>{
      const ordered=reverse?[...criteria].reverse():criteria
      const orderedInputs=reverse?[...inputs].reverse():inputs
      const checked=new Map<number,SourceRuleRow>()
      const prompt=()=>[context,...(source.originalRequest?[section('original_request',source.originalRequest)]:[]),
        section('required_results',ordered),section('inputs',orderedInputs),
        ...(requirementIds.length||affectedFields.length?[section('review_focus',{requirementIds,
          ...(affectedFields.length?{affectedFields}:{}),...(affectedPaths.length?{affectedPaths}:{})})]:[]),
        ...(checked.size?[section('previous_checked_rows',{returnIds:ordered.map(({id})=>id),
          rows:ordered.flatMap(({id})=>checked.has(id)?[checked.get(id)!]:[]),
          remainingIds:ordered.filter(({id})=>!checked.has(id)).map(({id})=>id)})]:[]),
        paperPrompts['5-03-rule-design']].join('\n')
      return ask(prompt,raw=>readSourceRuleDesign(raw,ordered,visible,true,orderedInputs,rows=>{
        for(const row of rows)checked.set(row.id,row)
      }),Boolean(focus.length),()=>checked.size?
        'remainingIds 标出需补查的要求。返回 supported 时，按 returnIds 在同一个 criteria 数组完整交付所有要求，包括已核对的行。每项只写一个 id 字段，两条输入分别放在同一项的 probes 内。仍可按原文返回 fixed 或 unavailable。':undefined)
    })
    const probeModes=sourceRuleProbeModes(decisions,criteria)
    const evidence=probeModes?sourceRuleSupport(decisions,criteria,index,frozen):undefined
    readings.push(decisions)
    const inputDiagnosis=frozen?undefined:retainedSourceInputReview(readings)
    return {decisions,evidence,probeModes,inputDiagnosis}
  }
  const first=await review()
  // When eligibility or branch applicability differs, let both re-read the
  // disputed scope with the complete source and output contract. Require
  // agreement of both new decisions, including on the absence of a fixed
  // core result. No previous answer or reviewer conclusion is exposed.
  const mixedDecision=new Set(first.decisions.map(d=>d.status)).size>1
  const focus=first.evidence||agreedSourceInputIssues(first.decisions)?[]:mixedDecision?criteria.map(c=>c.id):
    first.decisions.some(d=>d.status==='fixed')?[]:
    criteria.filter(criterion=>{
      const {id}=criterion
      const [left,right]=first.decisions
      if(left?.status==='supported'&&right?.status==='supported'){
        const modes=(decision:typeof left,reverse:boolean)=>[1,2].map(inputId=>
          decision.criteria.find(c=>c.id===id)?.probes?.find(p=>p.inputId===(reverse?3-inputId:inputId))?.mode)
        const a=modes(left,false),b=modes(right,true)
        return !a.includes('perform')||a.some((mode,i)=>mode!==b[i])
      }
      return first.decisions.some(d=>d.status==='unavailable'&&d.inputIssues?.some(issue=>issue.id===id))
    }).map(criterion=>criterion.id)
  const result=focus.length?await review([],focus):first
  // The first source window is a navigation aid. A missing rule can be
  // present in another original paragraph. Use the same parallel,
  // read-only locator as fixed calculations before concluding it is absent.
  if(result.evidence||result.inputDiagnosis||agreedSourceInputIssues(result.decisions)||result.decisions.some(d=>d.status==='fixed')||
    !result.decisions.some(d=>d.status==='unavailable')||!index.some(p=>p.outsidePreferredWindow))return result
  const {ids}=await locateRules(source.ruleBasis??basis,index,()=>ask,{requirements:criteria})
  const visible=visibleRuleIds(index,frozen)
  if(!ids.some(id=>!visible.has(id)))return result
  return review(ids)
}

// Exposed for replay of the same independent source decisions and original
// index. No reference outside the two reviewed answers becomes a rule.
export function sourceRuleSupport(decisions:readonly SourceRuleDesign[],criteria:readonly Criterion[],
    index:readonly RulePassage[],frozen?:RuleSupport):RuleSupport|undefined {
  if(decisions.length!==2 || !decisions.every(d=>d.status==='supported'))return
  const rows=decisions as Extract<SourceRuleDesign,{status:'supported'}>[]
  const result:RuleSupport={}
  for(const {id} of criteria){
    const lists=rows.map(row=>row.criteria.find(c=>c.id===id)?.passageIds??[])
    const key=ruleField(id)
    if(lists.some(list=>!list.length))return
    const selected=frozen?frozen[key]?.map(ref=>ref.id)??[]:[...new Set(lists.flat())]
    if(!selected.length || selected.length>maxSourceRuleCitations ||
      frozen&&!lists.every(list=>selected.some(p=>list.includes(p))))return
    result[key]=selected.map(p=>{
      const row=index[p]
      assert(row,'source-rule citation outside original index')
      return {id:p,sourceRef:row.sourceRef,sha256:intakeHash(row.quote)}
    })
  }
  if(frozen)assert.deepEqual(result,frozen,'source-rule citations changed')
  return result
}

// Extended reading is confined to the independent audit. It may establish
// support for the existing pair, never authorize a replacement oracle.
export async function auditFrozenPaperCases(draft:EntryAddDraft,target:Outcome,file:string,frozen:string,root?:string,exact=false,
    additional?:RuleSupplement,partition=false) {
  const read=async()=>{
    const data=(await readIntakeFile(file,false,maxSkillCaseBytes))!
    assert(intakeHash(data)===frozen,'synthetic cases changed during review')
    return data.toString('utf8')
  }
  const initial=parseSkillCases(await read())
  if(additional)assert(!exact && !initial.ruleSupplement,'cannot change the evidence for corrected or supplemented cases')
  const source=await reviewedPaperPair(draft,target,initial,root,additional)
  if (!source) {
    assert(!additional,'additional evidence requires the original reviewed paper pair')
    return
  }
  const sessions:AuthorSession[]=[],resumedAuthorSessions:string[]=[]
  const scope=snapshotDigest({draftId:draft.draftId,targetId:target.id,sourceDraftId:source.sourceDraftId,
    casesSha256:frozen,file:resolve(file),basisSha256:intakeHash(source.basis),exact,
    additional:additional?.digest??null,...(partition?{partition:true}:{}),
    ...(initial.acceptance?{modeReviewPromptSha256:intakeHash(paperPrompts['5-03-rule-design'])}:{})})
  const checkpoint=join(defaultUserInventoryRoot(),'repairs','case-audit',scope)
  if(initial.acceptance){
    assert(!additional,'frozen source rules cannot be replaced by a case audit')
    const {authorReply}=await import('./plan.js')
    const {result}=await withManagedProcessLock(join(checkpoint,'audit.lock'),
      ()=>recordDshAuthors(()=>reviewSourceRules(source,authorReply('5-03-cases',sessions),initial.ruleEvidence),
        {directory:checkpoint,scope,evidenceDirectory:dirname(resolve(file))},resumedAuthorSessions),10000)
    await read()
    const confirmed=Boolean(result.evidence&&(!initial.acceptance.probeModes||
      snapshotDigest(initial.acceptance.probeModes)===snapshotDigest(result.probeModes)))
    const audit={status:confirmed?'consistent' as const:'unresolved' as const,computations:0,
      mode:'source-rules' as const,casesSha256:frozen,sessions,sourceDraftId:source.sourceDraftId,
      acceptanceSha256:snapshotDigest(initial.acceptance),ruleDesign:result.decisions,
      ...(result.probeModes?{probeModes:result.probeModes}:{}),
      ...(resumedAuthorSessions.length?{resumedAuthorSessions}:{}),
      ...(!confirmed?{issues:['unavailable'] as AuditIssue[],disputed:Object.keys(initial.ruleEvidence!),
        reason:'独立复核未确认全部冻结原文规则。'}:{})}
    if(!root&&!confirmed){
      const {invalidateCasePreparation,rememberReviewedCaseAudit}=await import('./skill-case-proof.js')
      if(agreedSourceInputIssues(result.decisions))await rememberReviewedCaseAudit(draft,target,file,audit)
      await invalidateCasePreparation(draft,target,file,audit)
    }
    return audit
  }
  // A retryable interruption may leave a complete independent reading or
  // calculation. Reuse the existing author checkpoint only for this same
  // unfinished audit, then parse and compare the whole pair again.
  const {result:{review,ruleLookup,coverage,computations}}=await withManagedProcessLock(join(checkpoint,'audit.lock'),
    ()=>recordDshAuthors(()=>reviewWithAuthors(source,initial,sessions,exact || Boolean(additional),partition),
      {directory:checkpoint,scope,evidenceDirectory:dirname(resolve(file))},resumedAuthorSessions),10000)
  await read()
  const audit={status:review.status,computations,casesSha256:frozen,sessions,coverage,sourceDraftId:source.sourceDraftId,
    ...(resumedAuthorSessions.length?{resumedAuthorSessions}:{}),
    ...(additional?{reviewSource:supplementReceipt(additional)}:{}),
    ...(ruleLookup?{ruleLookup}:{}),
    ...(review.status==='unresolved'?{issues:review.issues,reason:review.reason}:{}),
    ...('inputIssues' in review?{inputIssues:review.inputIssues}:{}),
    ...(review.status==='unresolved'&&review.affectedPaths?{affectedPaths:review.affectedPaths}:{}),
    ...(review.status==='disputed' && !additional?{proposalSha256:intakeHash(caseBytes(review.proposal))}:{}),
    ...('disputed' in review?{disputed:review.disputed}:{})}
  if(!root&&(review.status==='disputed'||review.status==='unresolved'&&review.issues.some(issue=>issue!=='invalid'))){
    const {invalidateCasePreparation,rememberReviewedCaseAudit}=await import('./skill-case-proof.js')
    if(!additional&&review.status==='unresolved')await rememberReviewedCaseAudit(draft,target,file,audit)
    await invalidateCasePreparation(draft,target,file,audit)
  }
  return audit
}

// Both matching blind deliveries are checked by callers. Only an unresolved
// calculation or source verdict without a proposed correction can be retried.
// Input coverage changes or a new source supplement require their own review.
export function retryableFixedAudit(audit:Awaited<ReturnType<typeof auditFrozenPaperCases>>) {
  return Boolean(audit&&!('mode' in audit)&&audit.status==='unresolved'&&audit.computations===2&&
    Array.isArray(audit.issues)&&audit.issues.length&&new Set(audit.issues).size===audit.issues.length&&
    audit.issues.every(issue=>['unavailable','invalid','disagreement','precision'].includes(issue))&&
    !audit.proposalSha256&&!audit.reviewSource&&
    (audit.inputIssues===undefined||Array.isArray(audit.inputIssues)&&!audit.inputIssues.length)&&
    audit.sessions.length>=2)
}

// Define the public contract before seeing either test input. The only
// subsequent answers are private, local assertions against these fixed keys.
// Only an independent field review can distinguish invariant results.
// Existing contracts must never be sent through field design again.
type CaseContract=ReturnType<typeof defineFields>&{observationFields?:string[];coverage?:CoverageReceipt;ruleNavigation?:number[]}
type CaseDesignGap={unavailable:string;unresolved?:Criterion[];feedback?:CasePreparationFeedback;openOutcome?:true}
export class CasePreparationFailure extends Error {
  preparation?:{scope:CasePreparationScope;failure:CasePreparationFeedback;priorFeedback:CasePreparationFeedback[];sessions:AuthorSession[];
    resumedAuthorSessions?:string[];
    interruption?:Pick<DshTaskInterruption,'kind'|'retryable'|'attempts'>}
  constructor(message:string,readonly feedback:CasePreparationFeedback) {super(message)}
}
class InadequateProbes extends CasePreparationFailure {
  constructor(readonly inputIssues:InputIssue[],readonly contract:CaseContract) {
    super('测试输入无法区分核心结果。'+JSON.stringify(inputIssues),{kind:'input',issues:['inputIssue']})
  }
}

type CaseAuthor=(stage:'5-03-cases'|'5-03-recompute')=>ReturnType<typeof import('./plan.js').authorReply>
// A mixed diagnosis does not grant permission to change the test. Two
// fresh sessions must agree on a specific input defect, without seeing
// previous answers, explanations or the Skill. A retrospective review
// may diagnose a frozen pair, but must never modify it in place.
export async function confirmProbeIssue(basis:string,inputs:string[],fields:Record<string,string>,ask:ReturnType<CaseAuthor>,
  contrast?:string,validate?:FieldValidation) {
  assert(inputs.length===2,'two inputs required')
  if (contrast!==undefined) assert(Object.hasOwn(fields,contrast),'unknown contrast field')
  const orders=[{order:'forward',pair:inputs},{order:'reverse',pair:[...inputs].reverse()}]
  const outcomes=await mapBatches(orders,({order,pair})=>ask([
    basis,section('fields',fields),section('inputs',pair),...inputWindows(pair),
    ...(contrast?[section('contrast_field',contrast)]:[]),
    section('verification',{order}),paperPrompts['5-03-diagnose'],...(contrast?[paperPrompts['5-03-precision']]:[]),
  ].join('\n'),raw=>{
    if (Object.hasOwn(raw,'inputIssue')) {
      const issues=readInputIssue(object(raw,['inputIssue']).inputIssue,fields)
      if (contrast) {
        for (const [key,code] of Object.entries(issues)) if (code==='no-contrast') delete issues[key]
        assert(Object.keys(issues).length,'有 contrast_field 时请计算 observations，数值相同也如实返回。')
      }
      return {issues}
    }
    if (contrast && Object.hasOwn(raw,'observations')) {
      const rows=paperResultRows(object(raw,['observations']).observations,fields,pair,'observations')
      if (validate) rows.forEach((row,i)=>validate(row,i,pair[i]))
      return {rows:order==='forward'?rows:rows.reverse()}
    }
    const {status}=object(raw,['status'])
    assert(status==='insufficient-rule' || !contrast && status==='adequate',
      contrast?'请按本轮输入顺序分别核算 observations。':'status must be adequate or insufficient-rule')
    return undefined
  }))
  const [a,b]=outcomes
  if (contrast && a?.rows && b?.rows) {
    // The values are ephemeral. Even matching categories are insufficient
    // if independent calculations disagree on either input.
    const issues:InputIssue={}
    for (const key of Object.keys(fields)) {
      const value=a.rows[0]![key]
      if (![a.rows[1]![key],b.rows[0]![key],b.rows[1]![key]].every(other=>sameCaseValue(value,other))) continue
      if (value===null) issues[key]='empty-field'
      else if (key===contrast) issues[key]='no-contrast'
    }
    return Object.keys(issues).length?issues:undefined
  }
  const left=a?.issues,right=b?.issues
  if (!left || !right) return
  const same=Object.keys(fields).filter(key=>Object.hasOwn(left,key) && right[key]===left[key] &&
    (!contrast || left[key]!=='no-contrast' || key===contrast))
  return same.length ? Object.fromEntries(same.map(key=>[key,left[key]!])) : undefined
}

// A missed requirement and a bad probe are separate findings. Recheck only
// the exact public requirements omitted by the old assertions. Never expose
// the missing-result explanation, old answers, or prior review to the readers.
export async function diagnoseCoverageInputs(
  source:{basis:string;inputs:string[];criteria:Criterion[]},coverage:CoverageReceipt,ask:ReturnType<CaseAuthor>) {
  const {basis,inputs,criteria}=source
  assert(coverage.criteriaSha256===snapshotDigest(criteria)&&coverage.inputsSha256===snapshotDigest(inputs)&&
    coverage.assignments.length===criteria.length&&coverage.assignments.every((row,i)=>row.id===criteria[i]!.id),
    'coverage diagnosis requires the original public requirements and inputs')
  const missing=criteria.filter((_,i)=>coverage.assignments[i]!.missing.length)
  assert(missing.length&&missing.length<=maxCaseFields,'expected specific uncovered requirements')
  const issues=await confirmProbeIssue(basis,inputs,
    Object.fromEntries(missing.map(c=>[ruleField(c.id),c.text])),ask)
  // Invariance, nulls and absence of a unique rule cannot authorize a new
  // input in an already reviewed task. A new run must still pass all checks.
  const agreed=Object.entries(issues??{}).filter(([,code])=>code==='missing-input'||code==='conflicting-input')
  return agreed.length?Object.fromEntries(agreed):undefined
}

export function preservedInputFailure(reports:readonly InputIssue[]) {
  const names=[...new Set(reports.flatMap(report=>Object.keys(report)))].sort()
  const fields=names.filter(name=>/^[a-z][a-z0-9_]{0,47}$/.test(name)).slice(0,maxCaseFields)
  const summary=fields.map(field=>field+' ('+
    [...new Set(reports.map(report=>report[field]).filter(code=>code&&probeIssueCodes.includes(code)))].join(', ')+')')
  return new CasePreparationFailure(
    '本次要求保留原输入。独立复核发现输入缺口，已在修改用例或实跑前停止。'+
      (summary.length?'请对照原文核对两条输入中的 '+summary.join('、')+'。':'请核对原文要求与现有两条输入。'),
    {kind:'input',issues:['inputIssue'],...(fields.length?{affectedFields:fields}:{})})
}

// A locator never sees the probes, a draft answer or the first refusal.
// Keep global IDs across windows so that a local offset cannot cite an
// unrelated paragraph. A second author must still read the entire index.
async function locateRules(basis:string,index:RulePassage[],author:CaseAuthor,
    {searchField,frozen,requirements}:{searchField?:string;frozen?:Record<string,string>;requirements?:Criterion[]}={}) {
  const names=Object.keys(frozen??{})
  const width=48
  const windows=Array.from({length:Math.ceil(index.length/width)},(_,i)=>{
    const start=Math.max(0,i*width-1),end=Math.min(index.length,(i+1)*width+1)
    return {windowId:i+1,start,end,passages:index.slice(start,end).map(({sourceRef,quote},i)=>({passageId:start+i,sourceRef,quote}))}
  })
  type Window=typeof windows[number]
  const readWindow=(raw:unknown,{windowId,start,end}:Window)=>{
    const row=object(raw,frozen?['windowId','byField']:['windowId','ids'])
    assert(row.windowId===windowId,'当前窗口编号不符。')
    const selected=(value:unknown,path:string)=>{
      assert(Array.isArray(value) && value.length<=8 && new Set(value).size===value.length &&
        value.every(id=>Number.isSafeInteger(id) && id>=start && id<end),
        path+' 只能包含本窗口的 passageId，不能重复，最多 8 个。没有直接依据时返回空数组。')
      return value as number[]
    }
    if (!frozen) return {ids:selected(row.ids,'ids'),byField:new Map<string,number[]>()}
    const groups=object(row.byField,names)
    const byField=new Map(names.map(k=>[k,selected(groups[k],'byField.'+k)]))
    const ids=[...new Set([...byField.values()].flat())]
    assert(ids.length<=8,'整个窗口合计最多选 8 个不同的 passageId。相同编号可对应多个字段。')
    return {ids,byField}
  }
  // Each window retains its own global passage IDs and small result budget.
  // Several short windows can share one read-only request. Retry only
  // missing or invalid rows, without changing the accepted source hints.
  const batches:Window[][]=[]
  let chars=0
  for(const window of windows){
    const size=JSON.stringify(window).length
    if(!batches.length || batches.at(-1)!.length>=4 || chars+size>96_000){batches.push([]);chars=0}
    batches.at(-1)!.push(window)
    chars+=size
  }
  const groups=await collectBatches(batches,async batch=>{
    const accepted=new Map<number,ReturnType<typeof readWindow>>()
    const remaining=()=>batch.filter(w=>!accepted.has(w.windowId))
    return author('5-03-cases')(()=>[basis,...(searchField?[section('search_field',searchField)]:[]),
      ...(frozen?[section('frozen_fields',frozen)]:[]),
      ...(requirements?[section('lookup_requirements',requirements)]:[]),
      section('rule_windows',remaining().map(({windowId,passages})=>({windowId,passages}))),
      paperPrompts['5-03-locate']].join('\n'),raw=>{
      const pending=remaining(),{windows:rows}=object(raw,['windows'])
      assert(Array.isArray(rows) && rows.length<=pending.length &&
        rows.every(row=>pending.some(w=>w.windowId===row?.windowId)),
        'windows 只能返回本次 rule_windows 中的窗口编号。')
      const issues:string[]=[]
      for(const window of pending){
        const matches=rows.filter(row=>row.windowId===window.windowId)
        if(matches.length!==1){issues.push(window.windowId+(matches.length?' 重复':' 缺失'));continue}
        try {accepted.set(window.windowId,readWindow(matches[0],window))}
        catch(error){
          if(!(error instanceof assert.AssertionError))throw error
          issues.push(window.windowId+' '+error.message)
        }
      }
      assert(!issues.length,'只补交本次 rule_windows 中的窗口。'+issues.join('。'))
      return batch.map(window=>accepted.get(window.windowId)!)
    })
  })
  const ordered=(ids:number[])=>[...new Set(ids)].sort((a,b)=>a-b)
  const byField=Object.fromEntries(names.map(name=>[name,ordered(groups.flatMap(g=>g.byField.get(name)!))]))
  return {ids:ordered(groups.flatMap(g=>g.ids)),byField}
}

// A reviewer may point to a part of the public contract, never suggest a
// replacement, an example or a value. Reconstruct paths from validated types.
const fieldAspects={
  format:['type','nullable','enum','literal','shape'],
  condition:['trigger','units','denominator','aggregation','order'],
  scope:['operation','identity','granularity'],
  evidence:['citation']
} as const
type FieldLocations=Record<string,{path:string;aspect:string}>
function fieldPaths(name:string,definition:unknown) {
  const declared=new Map<string,CaseField>()
  function visit(field:CaseField,path:string) {
    declared.set(path,field)
    if(field.type==='array')visit(field.items,path+'[]')
    if(field.type==='object')for(const [key,value]of Object.entries(field.properties))visit(value,path+'.'+key)
  }
  visit(readCaseField(definition,'fields.'+name),name)
  return declared
}
function fieldLocations(raw:unknown,issues:Record<string,keyof typeof fieldAspects>,definitions:Record<string,unknown>):FieldLocations {
  if(raw===undefined)return {}
  return Object.fromEntries(Object.entries(object(raw,Object.keys(issues))).map(([name,value])=>{
    const {path,aspect}=object(value,['path','aspect'])
    const legalPaths=[...fieldPaths(name,definitions[name]).keys()]
    const allowed:readonly string[]=fieldAspects[issues[name]!]
    assert(typeof path==='string'&&legalPaths.includes(path),
      'locations.'+name+'.path 必须指向本字段的公开定义。可用路径包括 '+legalPaths.slice(0,12).join('、')+'。')
    assert(typeof aspect==='string'&&allowed.includes(aspect),
      'locations.'+name+'.aspect 只能取 '+allowed.join('、')+'。')
    return [name,{path,aspect}]
  }))
}

// Review the public specification before it is committed. No example, answer,
// implementation, or free-form feedback from the reviewer may reach the editor.
async function reviewFields(basis:string,index:RulePassage[],author:CaseAuthor,initial:CaseContract,
    reviewed?:CaseContract):Promise<CaseContract|CaseDesignGap> {
  let proposal=initial
  let previousRejected:Set<string>|undefined,augmented=false,nestedRetry=false
  let previous:{locations:FieldLocations;definitions:CaseContract['definitions']}|undefined
  const checked=new Map(Object.keys(reviewed?.fields??{}).map(name=>[name,Boolean(reviewed?.observationFields?.includes(name))]))
  const publicDefinitions=(names:readonly string[])=>Object.fromEntries(names.map(name=>[name,proposal.definitions[name]]))
  const fieldContext=(names:readonly string[],navigation=proposal.ruleNavigation)=>[
    ruleContext(basis,index,proposal.support!,navigation),
    ...(checked.size?[section('reviewed_fields',publicDefinitions([...checked.keys()]))]:[]),
    section('proposed_fields',publicDefinitions(names))]
  for (;;) {
    // Keep independently approved definitions and citations from earlier
    // rounds as well as earlier batches. Only the disputed or newly added
    // fields go to another reader. Coverage and calculation still examine
    // the complete combined contract.
    const names=Object.keys(proposal.fields).filter(name=>!checked.has(name))
    const support=proposal.support!
    const context=fieldContext(names)
    const {issues,observationFields,locations}=await author('5-03-cases')([...context,paperPrompts['5-03-field-review']].join('\n'),raw=>{
      const response=object(raw,['review','locations'])
      const review=object(response.review,names)
      const issues=Object.fromEntries(names.flatMap(name=>{
        const code=review[name]
        assert(Object.hasOwn(review,name) && (code==='ok' || code==='invariant' || code==='format' || code==='condition' ||
          code==='scope' || code==='evidence'),'review.'+name+' 需要按约定给出一项结论。')
        return code==='ok'||code==='invariant'?[]:[[name,code] as const]
      }))
      return {issues,observationFields:names.filter(name=>review[name]==='ok'),
        locations:fieldLocations(response.locations,issues,proposal.definitions)}
    })
    const rejected=Object.keys(issues)
    for(const name of names)if(!Object.hasOwn(issues,name))checked.set(name,observationFields.includes(name))
    const observations=Object.keys(proposal.fields).filter(name=>checked.get(name))
    if (!rejected.length && observations.length) return {...proposal,observationFields:observations}
    // An always-required property can be worth checking, but cannot be
    // the contrast. Keep every original rule and its citations. One extra
    // result may be proposed before seeing either input, then reviewed.
    const augment=!rejected.length
    const fieldIssues:NonNullable<CasePreparationFeedback['fieldIssues']>=augment?['invariant']:[...new Set(Object.values(issues))]
    const kind=fieldIssues.includes('scope')?'coverage':fieldIssues.includes('format')||augment?'validation':
      fieldIssues.includes('condition')?'calculation':'evidence'
    const feedback:CasePreparationFeedback={kind,fieldIssues,...(rejected.length?{affectedFields:rejected}:{})}
    if (augment && (augmented || Object.keys(proposal.fields).length-Object.keys(reviewed?.fields??{}).length>=fieldBatchSize))
      return {unavailable:'所有字段都是固定约束，缺少能随合法输入变化且有原文依据的核心结果。',feedback}
    // One object can contain more than one defect. Allow one extra review
    // when the old leaf changed and the reviewer now identifies a different
    // pre-existing leaf. A repeated location or a renamed key is no progress.
    if(!augment){
      const stop=()=>({unavailable:'公开字段复核仍有分歧。'+JSON.stringify(issues),feedback})
      if(augmented||previousRejected&&rejected.some(name=>!previousRejected!.has(name)))return stop()
      if(previousRejected&&rejected.length===previousRejected.size){
        const moved=!nestedRetry&&previous&&rejected.every(name=>{
          const a=previous!.locations[name]?.path,b=locations[name]?.path
          if(!a||!b||a===b||a===name||b===name)return false
          const before=fieldPaths(name,previous!.definitions[name]),after=fieldPaths(name,proposal.definitions[name])
          const old=before.get(a),changed=after.get(a)
          return old && changed && old.type!=='array' && old.type!=='object' &&
            before.has(b) && snapshotDigest(old)!==snapshotDigest(changed)
        })
        if(!moved)return stop()
        nestedRetry=true
      }
    }
    if (augment) augmented=true
    else previousRejected=new Set(rejected)
    const prior=Object.fromEntries(rejected.flatMap(name=>previous?.locations[name]?[[name,previous.locations[name]]]:[]))
    const task=augment ? [paperPrompts['5-03-field-contrast']] :
      [section('field_issues',issues),...(Object.keys(locations).length?[section('field_diagnostics',locations)]:[]),
        ...(Object.keys(prior).length?[section('previous_field_diagnostics',prior)]:[]),
        paperPrompts['5-03-field-edit']]
    previous={locations,definitions:proposal.definitions}
    const needsLookup=rejected.filter(name=>['condition','scope','evidence'].includes(issues[name]!))
    const located=index.some(row=>row.outsidePreferredWindow)&&(augment||needsLookup.length)
      ? (await locateRules(basis,index,author,augment?{}:{frozen:Object.fromEntries(needsLookup.map(name=>[name,proposal.fields[name]!]))})).ids
      : []
    const navigation=[...new Set([...(proposal.ruleNavigation??[]),...located])]
    const visible=visibleRuleIds(index,support,navigation)
    const editContext=[...fieldContext(rejected,navigation),...(located.length?[section('located_ids',located)]:[])]
    const revised=await author('5-03-cases')([...editContext,...task].join('\n'),raw=>{
      if (Object.hasOwn(raw,'unavailable')) {
        return {unavailable:text(object(raw,['unavailable']).unavailable,'unavailable',800)}
      }
      const {fields,ruleIds}=object(raw,['fields','ruleIds'])
      if (augment) {
        const extra=fieldNames(fields),keys=Object.keys(extra)
        assert(keys.length===1 && !Object.hasOwn(proposal.fields,keys[0]!),
          '只补一个有直接依据的核心结果，原字段和引文不得覆盖。无法核实时返回 unavailable。')
        const next=readRuleSupport(ruleIds,keys,index,undefined,visible)
        return {...defineFields({...proposal.definitions,...extra},{...support,...next}),ruleNavigation:navigation}
      }
      let edits:ReturnType<typeof object>
      try{edits=object(fields,rejected)}
      catch(error){
        if(error instanceof assert.AssertionError)throw new CaseFieldFormatError(error.message)
        throw error
      }
      assert(rejected.every(k=>Object.hasOwn(edits,k)),'逐一修订 field_issues 标明的字段，不能增减字段。')
      const next=readRuleSupport(ruleIds,rejected,index,undefined,visible)
      const result={...defineFields({...proposal.definitions,...edits},{...support,...next}),ruleNavigation:navigation}
      for(const k of rejected) assert(result.fields[k]!==proposal.fields[k] ||
        snapshotDigest(next[k])!==snapshotDigest(support[k]),'字段 '+k+' 及其依据均未改变。无法核实时返回 unavailable。')
      return result
    })
    if ('unavailable' in revised) return {...revised,feedback}
    proposal=revised
  }
}

// Only positions in the original list can cross the session boundary.
// The author's reasons, field choices and suggested answers are never sent.
function unresolvedCriteria(raw:unknown,criteria:Criterion[]) {
  assert(Array.isArray(raw) && raw.length && raw.length<=criteria.length &&
    new Set(raw).size===raw.length && raw.every(id=>Number.isSafeInteger(id) && id>0 && criteria[id-1]?.id===id),
    'unresolvedIds 只能列 required_results 中互异的整数编号。无法定位具体要求时省略此项。')
  return criteria.filter(c=>raw.includes(c.id))
}

function requirementLabels(rows:Criterion[]) {
  return rows.map(c=>c.id+' ('+c.needId+'.'+c.source+')').join('、')
}

type RequirementSearch=(rows:Criterion[])=>Promise<number[]>

// Count the current batch. Unused slots from an earlier authoring step
// cannot be recovered by making a later reply larger.
function fieldBudget(completed:number,defined:number) {
  const remainingBatches=maxFieldBatches-completed
  const remainingFields=Math.min(maxCaseFields-defined,remainingBatches*fieldBatchSize)
  return {batch:Math.min(fieldBatchSize,remainingFields),remainingBatches,remainingFields,maxFields:maxCaseFields}
}

// A second, blind design can use a new source pointer, but cannot reset
// the search budget or drop a requirement-to-passage obligation.
type RuleLookups={focus?:number[];target?:{rows:Criterion[];ids:number[]}}
async function designFields(basis:string,index:RulePassage[],repair:boolean,author:CaseAuthor,searchField?:string,
    criteria?:Criterion[],search?:RequirementSearch,previousFeedback?:readonly CasePreparationFeedback[],
    sharedIds:readonly number[]=[],lookups:RuleLookups={}) {
  // The author choosing the observable must not see the implementation,
  // the probes, or even the prior author's name for that observable.
  // A blinded search can prioritize source IDs before fields are committed.
  const hint=repair && index.length && typeof searchField==='string' && /^[a-z][a-z0-9_]{0,47}$/.test(searchField)
    ?searchField:undefined
  if(!lookups.focus){
    if(hint)lookups.focus=(await locateRules(basis,index,author,{searchField:hint})).ids
    else if(repair && criteria?.length && index.some(row=>row.outsidePreferredWindow))
      lookups.focus=(await locateRules(basis,index,author,{requirements:criteria})).ids
  }
  // Short sources may have a numbered index for eligibility only. Never
  // introduce an ID into an unnumbered contract or confer field support.
  const shared=repair?sharedIds.filter(id=>index[id]):[]
  const priority=[...new Set([...shared,...(lookups.focus??[]),...(lookups.target?.ids??[])])]
  const propose=(located?:number[],focused?:Criterion[])=>{
    const selected=[...new Set([...priority,...(located??[])])]
    const visible=visibleRuleIds(index,undefined,selected)
    const design=[ruleContext(basis,index,undefined,selected),
      ...(criteria?[section('required_results',criteria),
        section('field_budget',fieldBudget(0,0))]:[]),
      ...(previousFeedback?.length?[section('prior_preparation_feedback',publicPreparationFeedback(previousFeedback,criteria??[]))]:[]),
      paperPrompts['5-03-cases'],...(index.length?[paperPrompts['5-03-indexed']]:[])].join('\n')
    return author('5-03-cases')<CaseContract|CaseDesignGap>(located
      ? [design,section('located_ids',located),...(focused?[section('located_requirements',focused)]:[]),
      paperPrompts['5-03-reconsider']].join('\n')
    : priority.length ? [design,section('focus_rule_ids',priority)].join('\n') : design,raw=>{
    if(Object.hasOwn(raw,'openOutcome')){
      assert(object(raw,['openOutcome']).openOutcome===true,'openOutcome 必须为 true。')
      return {openOutcome:true,unavailable:'开放式交付物需要独立核对原文规则。'}
    }
    if (Object.hasOwn(raw,'unavailable')) {
      object(raw,criteria?['unavailable','unresolvedIds']:['unavailable'])
      const unresolved=criteria && Object.hasOwn(raw,'unresolvedIds') ? unresolvedCriteria(raw.unresolvedIds,criteria) : undefined
      return {unavailable:text(raw.unavailable,'unavailable',800),...(unresolved?{unresolved}:{})}
    }
    if (!index.length) return defineFields(fieldNames(object(raw,['fields']).fields,fieldBatchSize))
    const {fields,ruleIds}=object(raw,['fields','ruleIds'])
    // A targeted lookup need not describe unrelated requirements. Validate
    // every field against the source and bind the targeted hits to the
    // independent coverage map below, before either calculation can run.
    const support=readRuleSupport(ruleIds,Object.keys(fieldNames(fields,fieldBatchSize)),index,focused?undefined:located,visible)
    if(focused)assert(Object.values(support).some(refs=>refs.some(ref=>located!.includes(ref.id))),
      '缺少此次要求定位到的直接规则。无充分依据时返回 unavailable。')
    return {...defineFields(fields,support),ruleNavigation:selected}
    })
  }
  let result=await propose()
  if('unavailable' in result && result.openOutcome)return result
  if(!repair) return result
  const first='unavailable' in result ? result.unresolved : undefined
  if(index.length && 'unavailable' in result) {
    // Search at most once for a precise gap. Reuse the initial observation
    // lookup for a general refusal, including a negative lookup.
    const located=first && search ? await search(first) :
      (lookups.focus ??= index.length>=64 ? (await locateRules(basis,index,author)).ids : [])
    if (located.length) result=await propose(located,search?first:undefined)
  }
  if ('unavailable' in result) {
    const rows=result.unresolved ?? first
    return rows ? {unavailable:'请回查要求 '+requirementLabels(rows)+'。'+result.unavailable,unresolved:rows} : result
  }
  return index.length ? reviewFields(basis,index,author,result) : result
}

type CoverageScope={criteria:Criterion[];ask:(sessions:AuthorSession[])=>ReturnType<CaseAuthor>;previousFeedback?:CasePreparationFeedback[];sharedIds?:number[];lookups?:RuleLookups}

type ObservedResultGap=ReturnType<typeof resultGap>
export class ResultPreparationGap extends CasePreparationFailure {
  constructor(message:string,readonly resultGap:ObservedResultGap,fieldIssues?:CasePreparationFeedback['fieldIssues'],
      locations:Pick<CasePreparationFeedback,'missingRanges'>={}) {
    super(message,{kind:resultGap.kind,requirementIds:resultGap.missingResults.slice(0,64),...locations,...(fieldIssues?.length?{fieldIssues}:{})})
  }
}

// A second, short supplement is useful when the independent reviewer has
// actually closed a previous gap. A renamed field or a paraphrase alone
// cannot trigger another round. A frozen pair never enters this branch.
function coverageProgress(previous:CoverageReceipt,current:CoverageReceipt,added:Set<string>) {
  return !current.assignments.some((row,i)=>row.missing.length && !previous.assignments[i]!.missing.length) &&
    current.assignments.some((row,i)=>{
      const before=previous.assignments[i]!.missing
      return before.length>0 && row.fields.some(key=>added.has(key)) &&
        row.missing.length<before.length && row.missing.every(text=>before.includes(text))
    })
}

function coverageGap(missing:ReturnType<typeof uncoveredResults>,rows:Criterion[]) {
  // Only validated, verbatim excerpts of the public requirements.
  const detail=missing.slice(0,4).map(row=>row.id+'「'+row.missing.slice(0,2)
    .map(s=>s.replace(/\s+/g,' ').trim().slice(0,64)).join('、')+'」').join('、')
  return '公开字段未覆盖全部必需结果。请核对要求编号 '+requirementLabels(rows)+'。未覆盖的原文片段为 '+detail+'。'
}

// Only the initial pass can add results. The independent reviewer sees
// public probes. Only literal requirements can flow back to the author.
async function coverResults(basis:string,index:RulePassage[],author:CaseAuthor,initial:CaseContract,
    {criteria,ask}:CoverageScope,inputs:string[],mayAdd:boolean,search:RequirementSearch):Promise<CaseContract> {
  const sessions:AuthorSession[]=[]
  let proposal=initial
  let shortBatch:{coverage:CoverageReceipt;added:Set<string>}|undefined
  const previous:CoverageReceipt[]=[]
  for (let turn=1;;turn++) {
    const context=ruleContext(basis,index,proposal.support,proposal.ruleNavigation)
    const coverage=await checkCoverage(context,criteria,proposal.fields,ask,sessions,inputs,previous)
    const missing=uncoveredResults(coverage)
    if (!missing.length) return {...proposal,coverage}
    const rows=missing.map(({id})=>criteria[id-1]!)
    const gap=coverageGap(missing,rows)
    const stopped=(reason='',fieldIssues?:CasePreparationFeedback['fieldIssues'])=>
      new ResultPreparationGap(gap+reason,resultGap(criteria,'coverage',rows),fieldIssues,coverageLocations(criteria,missing))
    const n=Object.keys(proposal.fields).length
    if (!mayAdd || turn>=maxFieldBatches || n>=maxCaseFields ||
        shortBatch && !coverageProgress(shortBatch.coverage,coverage,shortBatch.added))
      throw stopped()
    const budget=fieldBudget(turn,n),{batch}=budget
    const add=(located?:number[])=>{
      const navigation=[...new Set([...(proposal.ruleNavigation??[]),...(located??[])])]
      return author('5-03-cases')<CaseContract|CaseDesignGap>([ruleContext(basis,index,proposal.support,navigation),section('required_results',criteria),
      section('field_budget',budget),
      section('proposed_fields',proposal.definitions),section('missing_results',missing),
      paperPrompts['5-03-cover-add'],...(located?[section('located_ids',located)]:[])].join('\n'),raw=>{
      if(Object.hasOwn(raw,'unavailable'))return {unavailable:text(object(raw,['unavailable']).unavailable,'unavailable',800)}
      const {fields,ruleIds}=object(raw,index.length?['fields','ruleIds']:['fields'])
      const additions=fieldNames(fields,batch),names=Object.keys(additions)
      assert(names.every(name=>!Object.hasOwn(proposal.fields,name)),
        '只能补遗漏的结果。不得替换原字段。无法核实时返回 unavailable。')
      const extra=index.length?readRuleSupport(ruleIds,names,index,located,visibleRuleIds(index,proposal.support,navigation)):undefined
      const support=extra?{...proposal.support,...extra}:undefined
      return {...defineFields({...proposal.definitions,...additions},support),ruleNavigation:navigation}
      })
    }
    let revised=await add()
    if ('unavailable' in revised && index.length>=64) {
      const located=await search(rows)
      if (located.length) revised=await add(located)
    }
    if ('unavailable' in revised) throw stopped(revised.unavailable)
    const checked=index.length?await reviewFields(basis,index,author,revised,proposal):revised
    if ('unavailable' in checked) throw stopped(checked.unavailable,checked.feedback?.fieldIssues)
    for(const [key,value] of Object.entries(proposal.fields)) {
      if(checked.fields[key]!==value || proposal.support &&
          snapshotDigest(checked.support?.[key])!==snapshotDigest(proposal.support[key]))
        throw stopped('补充结果时原字段或引文发生变化，保留原定义。')
    }
    const added=new Set(Object.keys(checked.fields).filter(key=>!Object.hasOwn(proposal.fields,key)))
    previous.push(coverage)
    shortBatch=added.size<batch?{coverage,added}:undefined
    proposal=checked
  }
}

export async function derivePaperCases(basis:string,inputs:string[],repair:boolean,author:CaseAuthor,
  contract?:CaseContract,index:RulePassage[]=[],searchField?:string,scope?:CoverageScope) {
  const lookups=scope?.lookups??{}
  const search:RequirementSearch=async rows=>{
    if (lookups.target || contract || !repair || !scope || !index.length) return []
    const {ids}=await locateRules(basis,index,author,{requirements:rows})
    lookups.target={rows,ids}
    return ids
  }
  const initial:CaseContract|CaseDesignGap=contract ??
    await designFields(basis,index,repair,author,searchField,repair?scope?.criteria:undefined,search,scope?.previousFeedback,scope?.sharedIds,lookups)
  if ('unavailable' in initial) {
    const message='无法从原文核实任务预期。'+initial.unavailable
    if(scope && initial.unresolved)
      throw new ResultPreparationGap(message,resultGap(scope.criteria,'evidence',initial.unresolved))
    throw new CasePreparationFailure(message,initial.feedback??{kind:'evidence'})
  }
  const proposed:CaseContract=repair && scope ? await coverResults(basis,index,author,initial,scope,inputs,!contract,search) : initial
  if(lookups.target?.ids.length) {
    const {rows,ids}=lookups.target
    const unmatched=rows.filter(c=>!proposed.coverage?.assignments.find(a=>a.id===c.id)?.fields.some(name=>
      proposed.support?.[name]?.some(ref=>ids.includes(ref.id))))
    if(unmatched.length && scope)throw new ResultPreparationGap(
      '无法从原文核实任务预期。定位到的直接规则未对应到要求 '+requirementLabels(unmatched)+' 的验收字段。',
      resultGap(scope.criteria,'evidence',unmatched))
  }
  basis=ruleContext(basis,index,proposed.support,proposed.ruleNavigation)
  const context=[basis,section('inputs',inputs),...inputWindows(inputs)].join('\n')
  const {fields}=proposed
  const ask=author('5-03-recompute')
  // Diagnose ambiguous failures only when the field-to-source binding has
  // already been checked. A second failure on revised inputs is terminal.
  const unresolvedProbe=async(message:string,feedback:CasePreparationFeedback):Promise<never>=>{
    if (repair && !contract && proposed.support) {
      const issue=await confirmProbeIssue(basis,inputs,fields,ask)
      if (issue) throw new InadequateProbes([issue],proposed)
    }
    throw new CasePreparationFailure(message,feedback)
  }
  const fieldNavigation=(names:readonly string[])=>{
    const ids=proposed.coverage?.assignments.filter(row=>row.fields.some(name=>names.includes(name))).map(row=>row.id)
    return {affectedFields:[...new Set(names)],...(ids?.length?{requirementIds:ids.slice(0,64)}:{})}
  }
  const formatFeedback=(names:readonly string[]):CasePreparationFeedback=>({
    kind:'validation',issues:['invalid'],fieldIssues:['format'],...fieldNavigation(names)})
  let reconsidered=false
  const invalidFormat=new Set<string>()
  const initialRows=async():Promise<ReturnType<typeof readCalculation>>=>{
    const issues=new Set<AuditIssue>(),inputIssues:InputIssue[]=[]
    const contrastGaps:InputIssue={}
    const result=await calculateSeparateRows(basis,inputs,fields,ask,'forward',{
      firstPass:true,issues,inputIssues,formatFields:invalidFormat,validate:proposed.validate,
      ...(!contract&&proposed.support?{contrastGaps}:{}),
      ...(proposed.observationFields?{observationFields:proposed.observationFields}:{}),
    })
    if(result)return result
    const affected=Object.keys(contrastGaps)
    if(affected.length){
      const confirmed=await confirmProbeIssue(basis,inputs,fields,ask,affected[0]!,proposed.validate)
      const agreed=affected.filter(k=>confirmed?.[k]===contrastGaps[k])
      if(agreed.length)throw new InadequateProbes([Object.fromEntries(agreed.map(k=>[k,contrastGaps[k]!]))],proposed)
      throw new CasePreparationFailure('两份输入未能检验公开字段，独立复核尚未确认同一缺口。请核对 '+affected.join(', '),
        {kind:'calculation',issues:['disagreement'],affectedFields:affected})
    }
    if(issues.size===1&&issues.has('inputIssue')&&inputIssues.length)
      throw new InadequateProbes(inputIssues,proposed)
    const message=[...issues].map(code=>auditIssues[code]).join('')
    return unresolvedProbe(message,invalidFormat.size?formatFeedback([...invalidFormat]):
      {kind:issues.has('invalid')?'validation':'evidence',issues:[...issues]})
  }
  const cases=repair&&complexCalculation(fields,inputs)?await initialRows():
    await ask<ReturnType<typeof readCalculation>>(calculationPrompt(context,fields),(raw,last)=>{
    let result:ReturnType<typeof readCalculation>
    try {
      result=readCalculation(raw,fields,inputs,proposed.validate)
      if(!('unavailable' in result))checkInvariantFields(result,proposed.observationFields)
    }
    catch (error) {
      if(last && error instanceof CaseValueFormatError){
        invalidFormat.add(error.field)
        if(!(repair && !contract && proposed.support && Array.isArray(raw.expected)))
          throw new CasePreparationFailure(error.message,formatFeedback([error.field]))
      }
      if (last && repair && !contract && proposed.support && Array.isArray(raw.expected)) {
        // Repeated nonconforming values are not evidence that an input
        // should change. Ask about rule coverage, never send those values.
        return {unavailable:auditIssues.invalid}
      }
      throw error
    }
    if (repair && !last && !reconsidered && 'unavailable' in result && !('inputIssue' in result)) {
      reconsidered=true
      assert.fail('第一次无法核实预期。回查功能要求与原文，核对能否直接观察触发条件、计数或完成状态。不得删减必需操作或改测无关字段。'+inputDiagnosis)
    }
    return result
  })
  if ('inputIssue' in cases) throw new InadequateProbes([readInputIssue(cases.inputIssue,fields)],proposed)
  if ('unavailable' in cases) return unresolvedProbe('无法从原文核实任务预期。'+cases.unavailable,
    invalidFormat.size?formatFeedback([...invalidFormat]):{kind:cases.unavailable===auditIssues.invalid?'validation':'evidence'})
  const verified=repair ? await corroborateCases(basis,cases,inputs,ask,proposed.validate,proposed.observationFields) :
    {status:'single' as const,cases,computations:0}
  if (verified.status==='unresolved' && verified.issues.length===1 && verified.issues[0]==='inputIssue') {
    assert(verified.inputIssues.length===2,'expected two independent input diagnoses')
    throw new InadequateProbes(verified.inputIssues,proposed)
  }
  if (!verified.cases) {
    const message='用例独立复算未达成一致。'+verified.reason+'核对字段 '+verified.disputed.join(', ')
    const kind=verified.issues.includes('coverage')?'coverage':verified.issues.includes('unavailable')?'evidence':
      verified.issues.includes('inputIssue')?'input':verified.issues.includes('invalid')?'validation':'calculation'
    const feedback:CasePreparationFeedback='formatFields' in verified&&verified.formatFields?.length&&
      verified.issues.includes('invalid')?{...formatFeedback(verified.formatFields),kind,issues:verified.issues}:
      {kind,issues:verified.issues,...(verified.disputed.length?fieldNavigation(verified.disputed):{}),
        ...(kind==='calculation'&&verified.affectedPaths?{affectedPaths:verified.affectedPaths}:{})}
    if (verified.issues.some(issue=>issue==='inputIssue'||issue==='unavailable')||feedback.fieldIssues?.includes('format'))
      return unresolvedProbe(message,feedback)
    throw new CasePreparationFailure(message,feedback)
  }
  const evidence=proposed.support?{ruleEvidence:proposed.support}:{}
  return {...verified,cases:{...verified.cases,...evidence},...evidence,...(proposed.coverage?{coverage:proposed.coverage}:{})}
}

function caseBytes(cases:FixedCases) {return JSON.stringify(cases,null,2)+'\n'}

// Both the first freeze and a separate correction derive provenance from
// the actual saved pair. No raw passage, input or answer enters a receipt.
export function caseEvidenceReceipt(fixed:FixedCases) {
  return {
    ...(fixed.ruleEvidence?{ruleEvidence:fixed.ruleEvidence}:{}),
    ...(fixed.ruleSupplement?{ruleSource:supplementReceipt(fixed.ruleSupplement)}:{}),
    ...(fixed.acceptance?{acceptanceSha256:snapshotDigest(fixed.acceptance)}:{}),
  }
}

// The original preparation compares complete answers in independent
// sessions. Exact receipts can be reused even if later execution fails.
// A calculation may have returned the whole pair in one session or one
// tagged reply per input. Match complete consecutive rounds, with distinct
// actual prompt and session identities. The last reply must belong to the
// final derivation. This also validates receipts written before row splitting.
export function exactCaseDerivations(cases:FixedCases,authors:readonly AuthorSession[],
    firstOrder:CalculationOrder,lastOrder:CalculationOrder) {
  const sessions=authors.filter(s=>s.stage==='5-03-recompute')
  const match=(order:CalculationOrder,before:number,lastOnly=false):number[]|undefined=>{
    if(before<=0)return
    const full=snapshotDigest({expected:order==='reverse'?[...cases.expected].reverse():cases.expected})
    const whole=sessions.slice(0,before).findLastIndex(s=>s.jsonSha256===full)
    if(whole>=0&&(!lastOnly||whole===before-1))return [whole]
    const rows=cases.expected.map((expected,i)=>snapshotDigest({rowId:i+1,order,expected}))
    const indexes=rows.map(digest=>sessions.slice(0,before).findLastIndex(s=>s.jsonSha256===digest))
    if(indexes.length===2&&indexes.every(i=>i>=0)&&new Set(indexes).size===2&&
        (!lastOnly||indexes.includes(before-1)))return indexes
  }
  if(cases.expected.length!==2||snapshotDigest(cases.expected)===snapshotDigest([...cases.expected].reverse()))return false
  const last=match(lastOrder,sessions.length,true)
  const first=last&&match(firstOrder,Math.min(...last))
  if(!last||!first)return false
  const chosen=[...first,...last].map(i=>sessions[i]!)
  return new Set(chosen.map(s=>s.sessionId)).size===chosen.length&&
    new Set(chosen.map(s=>s.promptSha256)).size===chosen.length
}

export function exactInitialCaseAgreement(cases:FixedCases,proof:{status:string;computations:number;sessions:AuthorSession[]}) {
  const sessions=proof.sessions.slice(proof.sessions.findLastIndex(s=>s.stage==='4-03')+1)
    .filter(s=>s.stage==='5-03-recompute')
  assert(sessions.length>proof.computations&&(proof.status!=='corrected'||proof.computations===2),
    'missing independent computations')
  return exactCaseDerivations(cases,sessions,proof.status==='corrected'?'reverse':'forward',
    proof.computations===1?'reverse':'adjudication')
}

// Use the same checks on creation and on replay. Text contracts written by
// older drafts are immutable too. A new answer cannot discard a non-null
// assertion or change its declared type to make a failing check easier.
export function caseRevisionFields(before:FixedCases,after:FixedCases) {
  assert(before.input===after.input,'case revision changed inputs or fields')
  assert.deepEqual(after.ruleEvidence,before.ruleEvidence,'case revision changed rule citations')
  assert.deepEqual(after.ruleSupplement,before.ruleSupplement,'case revision changed the document supplement')
  const rows=parseUnambiguousJson(before.input)
  assert(Array.isArray(rows) && rows.length===2,'expected two paper inputs')
  const inputs=rows.map(r=>text(object(r).input,'case input',maxCaseInputChars))
  assert(isPaperCasePair(before,inputs) && isPaperCasePair(after,inputs),'invalid paper case pair')
  const fields=paperFields(rows[0].fields)
  const validate=publishedFieldCheck(fields)
  after.expected.map(row=>object(row)).forEach((row,i)=>validate(row,i,inputs[i]))
  for (const name of Object.keys(fields)) {
    const old=before.expected.map(row=>object(row)[name])
    const values=after.expected.map(row=>object(row)[name])
    assert(values.some(v=>v!==null),'no result for '+name)
    for (const [i,value] of values.entries()) {
      if (old[i]!==null) assert(value!==null && typeof value===typeof old[i],'cannot weaken assertion for '+name)
      else if (value!==null) assert(old.every(v=>v===null || typeof value===typeof v),'inconsistent type for '+name)
    }
  }
  const changed=differentFields(before,after)
  assert(changed.length,'new calculations support the original cases')
  return changed
}

interface CaseRevision {file:string; feedback:string[]}

export class ProbePreparationGap extends CasePreparationFailure {
  constructor(message:string,readonly gapDraftId:string,readonly precheckGap:NonNullable<Outcome['precheckGap']>) {
    super(message,{kind:precheckGap.kind==='missingRule'?'evidence':'entrypoint'})
  }
}

// Before the first freeze, an unsuccessful field design or calculation
// can reflect a mistaken assumption that the deliverable is unique.
// Independent source readers decide its acceptance mode. Existing
// immutable cases never enter this path.
export function sourceRuleFallback(feedback:CasePreparationFeedback) {
  return feedback.kind==='evidence'||feedback.kind==='coverage'||
    feedback.kind==='input'&&Boolean(feedback.issues?.includes('inputIssue'))||
    feedback.kind==='validation'&&Boolean(feedback.fieldIssues?.includes('format')||
      feedback.issues?.includes('invalid')&&!feedback.fieldIssues?.includes('invariant'))||
    feedback.kind==='calculation'&&Boolean(feedback.issues?.includes('disagreement'))
}

// For an unchanged fixed pair, repair a concrete coverage hole first.
// This only defers the two eligibility reads. A new failure still goes
// through sourceRuleFallback and every new contract needs full review.
export function preferSourceReview(feedback:CasePreparationFeedback,keepInputs:boolean) {
  if(keepInputs&&feedback.kind==='coverage'&&feedback.missingRanges?.length&&
    feedback.fieldIssues?.length===1&&feedback.fieldIssues[0]==='scope')return false
  return sourceRuleFallback(feedback)
}

export async function preparePaperCases(draft:EntryAddDraft,target:Outcome,file:string,repair=false,revision?:CaseRevision,
    files?:RuleFiles,{keepInputs=false}:{keepInputs?:boolean}={}) {
  assert(!keepInputs||repair&&!revision,'preserving the current inputs requires a fresh independent case preparation')
  assert(!await readIntakeFile(file,true,maxSkillCaseBytes), 'case file exists, omit --paper-cases to reuse it')
  assert(!files || repair,'new rule evidence requires --repair')
  const supplement=files && !revision?await captureRuleSupplement(files,draft.paper!.materials):undefined
  const {authorReply}=await import('./plan.js')
  const initialContext=revision?undefined:paperCaseContext(draft,target,supplement)
  const scope=initialContext && repair ? await preparationScope(draft,target,initialContext,supplement) : undefined
  let priorFeedback:CasePreparationFeedback[]=[]
  const resumedAuthorSessions:string[]=[]
  const sessions:AuthorSession[]=[]
  const coverageLogs=new Set<AuthorSession[]>()
  const validationFailure=(error:unknown)=>error instanceof CasePreparationFailure?error:
    new CasePreparationFailure(error instanceof Error?error.message:String(error),{kind:'validation',issues:['invalid'],
      ...(error instanceof CaseValueFormatError||error instanceof CaseFieldFormatError?{fieldIssues:['format']}:{})})
  function coverageScope(criteria:Criterion[],previousFeedback?:CasePreparationFeedback[]):CoverageScope {
    return {criteria,...(previousFeedback?{previousFeedback}:{}),
      ask:log=>{coverageLogs.add(log);return authorReply('5-03-cases',log,scope?validationFailure:undefined)}}
  }
  const author:CaseAuthor=stage=>authorReply(stage,sessions,scope?validationFailure:undefined)
  async function prepare() {
    if (initialContext) {
      const {basis,inputs,index,review,criteria}=initialContext
      const hint=review.verifiability
      const searchField=hint && 'field' in hint?hint.field:undefined
      let triedRules=false
      let ruleDecisions:SourceRuleDesign[]|undefined
      let ruleReviewFailure:CasePreparationFailure|undefined
      const acceptedRules=(source:ReturnType<typeof paperCaseContext>,reviewed:Awaited<ReturnType<typeof reviewSourceRules>>,draftId:string)=>{
        const {decisions,evidence,probeModes}=reviewed
        if(!evidence||!probeModes)return
        const {criteria,inputs}=source
        const acceptance:SourceRuleContract={kind:'source-rules',sourceDraftId:draftId,criteria,
          criteriaSha256:snapshotDigest(criteria),inputsSha256:snapshotDigest(inputs),probeModes}
        const cases=parseSkillCases(JSON.stringify({input:sourceRuleInput(criteria,inputs),
          expected:sourceRuleExpected(criteria),ruleEvidence:evidence,acceptance}))
        return {status:'consistent' as const,computations:0,mode:'source-rules' as const,cases,
          ruleDesign:decisions,sourceDraftId:draftId}
      }
      const trySourceRules=async(feedback?:CasePreparationFeedback)=>{
        if(triedRules || criteria.length>maxCaseFields)return
        triedRules=true
        const source=paperCaseContext(draft,target,supplement,true)
        if(!source.index.length)return
        const history=[...priorFeedback,...(feedback?[feedback]:[])]
        // Pass only the names of public fields and requirement IDs as
        // navigation. Independent readers never receive an earlier answer,
        // verdict, task output or expected value.
        const latestFirst=[...history].reverse()
        const affectedFields=[...new Set(latestFirst.flatMap(row=>row.affectedFields??[]))].slice(0,maxCaseFields)
        const navigation={requirementIds:[...new Set(history.flatMap(row=>row.requirementIds??[]))],affectedFields,
          affectedPaths:[...new Set(latestFirst.flatMap(row=>row.affectedPaths??[]))]
            .filter(path=>affectedFields.includes(path.split(/\[\]|\./,1)[0]!)).slice(0,maxFeedbackPaths)}
        let reviewed:Awaited<ReturnType<typeof reviewSourceRules>>
        try{reviewed=await reviewSourceRules(source,author('5-03-cases'),undefined,navigation)}
        catch(error){
          if(!(error instanceof CasePreparationFailure)||error.feedback.kind!=='validation')throw error
          // A malformed eligibility response provides no decision about
          // the task. Preserve the authors and allow the fixed-case path.
          ruleReviewFailure=error
          return
        }
        ruleDecisions=reviewed.inputDiagnosis??reviewed.decisions
        if(reviewed.inputDiagnosis)return
        return acceptedRules(source,reviewed,draft.draftId)
      }
      async function reviseProbes(feedback:string,issues:readonly InputIssue[],options:Omit<Extract<FixedTaskRevision,{scope:'probes'}>,
        'scope'|'previousInputs'|'feedbackOrigin'|'sessions'>) {
        if(keepInputs)throw preservedInputFailure(issues)
        const identity=probeRevisionIdentity(draft,target),parentDraftId=draft.draftId
        const {reviseEntryAddDraft,EntryAddDraftOperationError}=await import('../entry-add-draft.js')
        const child=(await reviseEntryAddDraft(parentDraftId,feedback,undefined,target.id,{
          scope:'probes',previousInputs:inputs,feedbackOrigin:draft,sessions,...options,
        }).catch(error=>{
          // The child is saved before the draft writer wraps its failure.
          // Keep a model interruption retryable for the enclosing preparation
          // checkpoint, including already completed independent source reads.
          if(error instanceof EntryAddDraftOperationError&&error.cause instanceof DshTaskInterruption)throw error.cause
          throw error
        })).draft
        const revised=autoReceipt(child)?.outcomes.find(t=>t.id===target.id)
        if (revised?.outcome!=='generated'||!revised.skillReview) {
          const reason=revised?.reason?.slice(0,240)||'未生成可验收的无工具绑定 Skill。'
          const message='输入重审未通过，保留原稿。'+reason+' 请用 create review --draft '+child.draftId+' 核对 '+target.id+'。'
          if(revised?.precheckGap)throw new ProbePreparationGap(message,child.draftId,revised.precheckGap)
          throw new CasePreparationFailure(message,{kind:'input',issues:['inputIssue']})
        }
        assert(probeRevisionIdentity(child,revised)===identity,
          '子稿的原文、任务、接口或上游依赖已变化，保留原稿并停止生成用例。')
        return {child,revised,parentDraftId}
      }
      const reviseReviewedProbes=async()=>{
        if(!repair||!ruleDecisions)return
        const decisions=ruleDecisions,issues=agreedSourceInputIssues(decisions)
        if(!issues)return
        const source=paperCaseContext(draft,target,supplement,true)
        const inputFeedback=sourceInputFeedback(decisions,issues,source.index)
        const feedback=[section('required_results',Object.fromEntries(criteria.map(({id,needId,source})=>[ruleField(id),{needId,source}]))),
          section('input_issues',issues),paperPrompts['5-03-probes-source']].join('\n')
        let checked:{inputs:string[];reviewed:Awaited<ReturnType<typeof reviewSourceRules>>}|undefined
        const {child,revised,parentDraftId}=await reviseProbes(feedback,[issues],{
          fields:Object.keys(sourceRuleFields(criteria)),probeEvidence:[
            section('field_passages',inputFeedback.evidence),
            ...(inputFeedback.inputRequirements?[section('input_requirements',inputFeedback.inputRequirements)]:[]),
          ].join('\n'),reviewSourceInputs:true,
          checkInputs:async pair=>{
            const reviewed=await reviewSourceRules({...source,inputs:pair},author('5-03-cases'))
            const decisions=reviewed.inputDiagnosis??reviewed.decisions
            const inputIssues=proposedSourceInputIssues(decisions)
            if(inputIssues)return sourceInputFeedback(decisions,inputIssues,source.index)
            if((!reviewed.evidence||!reviewed.probeModes)&&!reviewedInputsAllowFixed(reviewed.decisions))
              throw new CasePreparationFailure('原文规则或新输入仍未获一致确认。'+reviewed.decisions.map(d=>
                d.status==='supported'?'已找到规则':d.reason).join('。'),{kind:'evidence'})
            checked={inputs:pair,reviewed}
          },
        })
        const next=paperCaseContext(child,revised,supplement,true)
        assert(checked&&snapshotDigest(checked.inputs)===snapshotDigest(next.inputs)&&
          snapshotDigest(source.criteria)===snapshotDigest(next.criteria)&&snapshotDigest(source.index)===snapshotDigest(next.index)&&
          next.inputs.some(input=>!inputs.includes(input)),'新输入或原文范围与独立复核不一致。')
        const result=acceptedRules(next,checked.reviewed,child.draftId)
        if(!result){
          assert(reviewedInputsAllowFixed(checked.reviewed.decisions),'新输入尚未完成原文验收设计。')
          // Input adequacy is independent of the acceptance mode. Once the
          // reviewers find a complete deterministic input, calculate all
          // its fixed results through the ordinary preparation path.
          const context=paperCaseContext(child,revised,supplement)
          const fixed=await derivePaperCases(context.basis,context.inputs,repair,author,undefined,context.index,undefined,
            {...coverageScope(context.criteria),sharedIds:sharedFixedPassages(checked.reviewed.decisions)})
          draft=child
          target=revised
          return {...fixed,sourceDraftId:child.draftId,
            probeRevision:{parentDraftId,reason:'inputIssue' as const,ruleDesign:decisions}}
        }
        draft=child
        target=revised
        return {...result,probeRevision:{parentDraftId,reason:'inputIssue' as const,ruleDesign:decisions}}
      }
      if((hint && 'unavailable' in hint) || priorFeedback.some(f=>preferSourceReview(f,keepInputs))){
        const rules=await trySourceRules()
        if(rules)return rules
        const revised=await reviseReviewedProbes()
        if(revised)return revised
      }
      const fieldHistory=priorFeedback.filter(f=>f.kind!=='interrupted')
      const lookups:RuleLookups={}
      const fixedFields=async(sharedIds:number[],history=fieldHistory)=>({
        ...await derivePaperCases(basis,inputs,repair,author,undefined,index,searchField,
          {...coverageScope(criteria,history),sharedIds,lookups}),sourceDraftId:draft.draftId})
      const firstHints=sharedFixedPassages(ruleDecisions)
      try {
        return await fixedFields(firstHints)
      } catch (initialError) {
        let error=initialError
        if(initialError instanceof CasePreparationFailure && sourceRuleFallback(initialError.feedback)){
          const {feedback}=initialError
          const rules=await trySourceRules(feedback)
          if(rules)return rules
          const revised=await reviseReviewedProbes()
          if(revised)return revised
          // One pre-freeze handoff only. Both readers located the same
          // source after a blind author could not establish a rule. Never
          // reconsider a failed calculation or an already frozen assertion.
          if(repair&&!firstHints.length&&feedback.kind==='evidence'&&!feedback.fieldIssues?.length){
            const ids=sharedFixedPassages(ruleDecisions)
            const known=new Set([...(lookups.focus??[]),...(lookups.target?.ids??[])])
            if(ids.some(id=>index[id]&&!known.has(id))){
              try{return await fixedFields(ids,[...fieldHistory,feedback].slice(-6))}
              catch(next){error=next}
            }
          }
          if(!(error instanceof CasePreparationFailure))throw error
          if(ruleDecisions){
            // Retain the independent eligibility decisions after both
            // readers have finished. They can identify an input problem
            // obscured by the initial fixed-field preparation failure.
            const reasons=ruleDecisions.map((decision,i)=>'第 '+(i+1)+' 次 '+decision.status+
              ('reason' in decision?'（'+decision.reason+'）':''))
            error.message+='。独立原文规则审查 '+reasons.join('；')+'。'
          }
          if(ruleReviewFailure)error.message+='。独立原文规则审查尚未返回有效结构。'+ruleReviewFailure.message
        }
        // Before the first freeze only. The DSH reviewer has distinguished
        // non-diagnostic inputs from a missing rule. Preserve the contract
        // and use the normal scoped draft revision once, never a test result.
        if (!repair || !(error instanceof InadequateProbes)) throw error
        const evidence=error.contract.support
        // Pass the checked text only to 4-01. Long passages must not be
        // truncated by the draft's feedback limit or forwarded to siblings.
        const feedback=[section('fixed_fields',error.contract.fields),section('input_issues',error.inputIssues),
          paperPrompts['5-03-probes']].join('\n')
        const {child,revised,parentDraftId}=await reviseProbes(feedback,error.inputIssues,{
          fields:error.contract.observationFields??Object.keys(error.contract.fields),
          ...(evidence?{probeEvidence:fieldPassages(evidence,index)}:{}),
          checkInputs:async(pair,field)=>{
            const issues=await confirmProbeIssue(ruleContext(basis,index,evidence,error.contract.ruleNavigation),
              pair,error.contract.fields,author('5-03-recompute'),field,error.contract.validate)
            return issues?{issues}:undefined
          },
        })
        const next=paperCaseContext(child,revised,supplement)
        assert(next.inputs.some(input=>!inputs.includes(input)),'新用例重复了原输入。')
        const fresh=await derivePaperCases(next.basis,next.inputs,repair,author,error.contract,next.index,undefined,
          coverageScope(next.criteria))
        draft=child
        target=revised
        return {...fresh,sourceDraftId:child.draftId,probeRevision:{parentDraftId,reason:'inputIssue' as const}}
      }
    }
    assert(repair && revision?.feedback.length,'case revision requires --repair and --feedback')
    const read=async()=>(await readIntakeFile(revision.file,false,maxSkillCaseBytes))!
    const previous=await read()
    const frozen=parseSkillCases(previous.toString('utf8'))
    assert(!frozen.acceptance,'source-rule cases retain their frozen requirements; rerun the original case file')
    await verifyRuleSupplement(frozen.ruleSupplement,files,draft.paper?.materials??[])
    const source=await reviewedPaperPair(draft,target,frozen)
    assert(source,'--previous must contain the reviewed paper inputs and fields')
    // Feedback is only a local reason for reopening the case. Never leak
    // hints, reference answers or a previous execution to either derivation.
    const {review,ruleLookup,coverage}=await reviewWithAuthors(source,frozen,sessions)
    if(review.status==='unresolved' && review.issues.includes('coverage'))throw Error(review.reason)
    assert(review.status==='disputed',review.status==='consistent'?
      '两次独立复算支持原用例，请继续使用原文件。':'复算未达成一致，已保留原用例。'+(review.status==='unresolved'?review.reason:''))
    const disputed=caseRevisionFields(frozen,review.proposal)
    assert(previous.equals(await read()),'previous cases changed during review')
    return {status:'corrected' as const,cases:review.proposal,computations:2,disputed,coverage,sourceDraftId:source.sourceDraftId,
      ...(ruleLookup?{ruleLookup}:{}),
      previousSha256:intakeHash(previous),feedbackSha256:snapshotDigest(revision.feedback)}
  }
  const checkpoint=scope?preparationCheckpoint(scope,file,keepInputs):undefined
  const directory=checkpoint?join(defaultUserInventoryRoot(),'repairs','case-preparation',checkpoint):undefined
  async function freeze() {
    assert(!await readIntakeFile(file,true,maxSkillCaseBytes),'case file exists, omit --paper-cases to reuse it')
    priorFeedback=scope?await loadCasePreparationFeedback(scope):[]
    // Reuse only complete tool-free replies on an interrupted, identical
    // request. A semantic preparation failure closes the checkpoint.
    const origin=directory&&scope?await preparationOrigin(directory,scope,file,keepInputs):undefined
    const recorded=directory&&origin?await recordDshAuthors(prepare,{directory,scope:origin.key,evidenceDirectory:dirname(resolve(file))},resumedAuthorSessions):undefined
    const prepared=recorded?.result??await prepare()
    const {cases,...proof}=prepared
    if(keepInputs)assert(initialContext&&isPaperCasePair(cases,initialContext.inputs)&&
      proof.sourceDraftId===scope?.draftId&&!('probeRevision' in proof),'case preparation changed the preserved inputs')
    const fixed=supplement?{...cases,ruleSupplement:supplement}:cases
    const bytes=caseBytes(fixed)
    parseSkillCases(bytes)
    const receipt=caseEvidenceReceipt(fixed)
    // Preparation can switch from fixed calculations to open rules after
    // resuming an earlier coverage review. Keep those actual reused
    // authors in the receipt even when the final proof has a different
    // coverage check or no fixed-field coverage at all.
    const covered='coverage' in proof?proof.coverage?.sessions??[]:[]
    const retained=new Set([...sessions,...covered].map(s=>s.sessionId))
    const resumed=new Set(resumedAuthorSessions)
    const earlier=recorded?.authorSessions.filter(s=>resumed.has(s.sessionId)&&!retained.has(s.sessionId))??[]
    await assertIntakePath(file)
    await writeFile(file,bytes,{flag:'wx',mode:0o600})
    const caseReview={...proof,...receipt,casesSha256:intakeHash(bytes),sessions:[...earlier,...sessions],
      ...(resumedAuthorSessions.length?{resumedAuthorSessions}:{})}
    if(caseReview.status==='consistent'&&!('previousSha256' in caseReview)){
      const {rememberCasePreparation}=await import('./skill-case-proof.js')
      await rememberCasePreparation(draft,target,file,caseReview)
    }
    return {draft,target,caseReview}
  }
  try {
    return directory?await withManagedProcessLock(join(directory,'prepare.lock'),freeze):await freeze()
  } catch(error) {
    const failure=error instanceof CasePreparationFailure?error:error instanceof DshTaskInterruption && scope?
      new CasePreparationFailure(error.message,{kind:'interrupted'}):undefined
    if (!failure || !scope) throw error
    const authors=[...sessions,...[...coverageLogs].flat()]
    failure.preparation={scope,failure:failure.feedback,priorFeedback,sessions:authors,
      ...(resumedAuthorSessions.length?{resumedAuthorSessions}:{}),
      ...(error instanceof DshTaskInterruption?{interruption:{kind:error.kind,retryable:error.retryable,attempts:error.attempts}}:{})}
    await saveCasePreparationFeedback(scope,failure.feedback)
    throw failure
  }
}

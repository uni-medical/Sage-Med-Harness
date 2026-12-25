// LOCKED: false
import assert from 'node:assert/strict'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {object} from '../../metaharness/manifest.js'
import {section} from './prompt-section.js'
import {paperPrompts} from './prompt-text.js'
import type {Need} from './routing.js'
import {DshTaskInterruption,type AuthorSession} from './dsh-session.js'
import type {authorReply} from './plan.js'
import {retryableModelFailure} from './index.js'
import {settleBatches} from './planning-batches.js'
import {verifyOrderedReviewGroups,type AuthorReviewGroup} from './case-author-batch.js'

import {maxCaseFields,publishedFieldDefinitions} from './skill-case-fields.js'
export {fieldBatchSize,maxFieldBatches,maxCaseFields} from './skill-case-fields.js'

// A field-by-field review can only find errors in the fields it is shown.
// Walk requirements in the other direction, in a separate session. The
// public inputs determine the granularity of what each field can prove.
// Answers, implementation and execution results never enter this session.
export type Criterion={id:number;needId:string;source:'output'|'success';text:string}
export function requiredResults(needs:Pick<Need,'id'|'output'|'success'>[]):Criterion[] {
  assert(needs.length && new Set(needs.map(n=>n.id)).size===needs.length,'invalid coverage scope')
  return needs.flatMap((n,i)=>(['output','success'] as const).map((source,j)=>{
    assert(n.id && typeof n[source]==='string' && n[source].trim(),'missing public outcome')
    return {id:2*i+j+1,needId:n.id,source,text:n[source]}
  }))
}

// A failed design has no frozen test or expected value. Retain only local
// positions bound to the same ordered public scope as a successful design.
type ResultGapKind='evidence'|'coverage'
export function resultGap(criteria:Criterion[],kind:ResultGapKind,rows:Criterion[]) {
  const missingResults=rows.map(r=>r.id)
  assert((kind==='evidence'||kind==='coverage') && rows.length && rows.every((r,i)=>
    Number.isSafeInteger(r?.id) && r.id>(missingResults[i-1]??0) && criteria[r.id-1]===r),
    'invalid result gap in public requirements')
  return {kind,criteriaSha256:snapshotDigest(criteria),missingResults}
}

export function verifiedResultGap(criteria:Criterion[],raw:unknown) {
  const {kind,missingResults}=object(raw,['kind','criteriaSha256','missingResults'])
  assert((kind==='evidence'||kind==='coverage') && Array.isArray(missingResults) &&
    missingResults.length && missingResults.length<=criteria.length,'invalid result gap')
  const rows=missingResults.map(id=>{
    assert(Number.isSafeInteger(id) && id>=1 && id<=criteria.length,'invalid result gap position')
    return criteria[id-1]!
  })
  const checked=resultGap(criteria,kind,rows)
  assert.deepEqual(raw,checked,'result gap belongs to different requirements')
  return checked
}

type ResultUnit={quote:string;fields:string[]}
type ResultUnitGroup=ResultUnit[]|null
type ResultUnits='overall'|'uncovered'|{first:ResultUnitGroup;second:ResultUnitGroup}|ResultUnitGroup[]
type Assignment={id:number;fields:string[];missing:string[];units?:ResultUnits}
export type CoverageReceipt={
  criteriaSha256:string; inputsSha256:string; fieldsSha256:string; assignments:Assignment[]; sessions:AuthorSession[]
  reviewGroups?:AuthorReviewGroup[]
}

// A reviewer has pointed at multiple real input units but mapped one scalar
// to more than one. Correcting JSON cannot resolve that loss of information.
class ScalarOverlap extends Error {
  constructor(readonly requirement:number,readonly input:number,readonly minimum:number,message:string) {
    super(message)
  }
}

export function readCoverage(raw:unknown,criteria:Criterion[],fields:Record<string,string>,inputs?:readonly string[]):Assignment[] {
  const {coverage}=object(raw,['coverage'])
  const rowIds=criteria.map(row=>row.id)
  assert(criteria.length && Array.isArray(coverage),'coverage 必须是按 required_results 顺序排列的数组。')
  assert(rowIds.every((id,i)=>Number.isSafeInteger(id)&&id>(rowIds[i-1]??0)),'invalid coverage requirement order')
  if(coverage.length!==rowIds.length){
    const returned=new Set(coverage.flatMap(row=>Number.isSafeInteger(row?.id)?[row.id]:[]))
    const missing=rowIds.filter(id=>!returned.has(id))
    assert.equal(coverage.length,rowIds.length,'coverage 按 required_results 的顺序逐行核对，共 '+rowIds.length+
      ' 行，id 依次为 '+rowIds.join('、')+'。'+(missing.length?'缺少 id '+missing.join('、')+'。':'')+
      ' 即使多个要求使用相同字段，也须分别返回。')
  }
  const keys=Object.keys(fields)
  assert(keys.length && keys.length<=maxCaseFields,'invalid public fields')
  assert(inputs===undefined||inputs.length===2,'invalid coverage input scope')
  const scoped=inputs!==undefined||coverage.some(row=>row&&typeof row==='object'&&row.units!==undefined)
  const collections=new Set(scoped?Object.entries(publishedFieldDefinitions(fields)).filter(([,field])=>
    field.type==='array'||field.type==='object').map(([name])=>name):[])
  return criteria.map(({id,text},index)=>{
    const row=object(coverage[index],['id','fields','missing','units'])
    const {fields:tested,missing}=row
    assert(row.id===id,'请按 required_results 逐行返回，第 '+(index+1)+' 行 id 应为 '+id+'。')
    const fieldList='只列不重复的顶层公开字段名 '+keys.join('、')+'。子项归到顶层字段。没有直接检查时给空数组。'
    assert(Array.isArray(tested),'第 '+id+' 行 fields 需要数组。'+fieldList)
    for(const [position,name] of tested.entries()){
      const location='第 '+id+' 行 fields 第 '+(position+1)+' 项'
      assert(typeof name==='string'&&keys.includes(name),location+' 不在公开字段中。'+fieldList)
      assert(tested.indexOf(name)===position,location+' 重复。'+fieldList)
    }
    assert(Array.isArray(missing) && missing.length<=8 && new Set(missing).size===missing.length &&
      missing.every(v=>typeof v==='string' && v.trim() && v.length<=400 && text.includes(v)),
      '第 '+id+' 行 missing 只引用本行中未覆盖结果的连续原话，最多 8 段，每段最多 400 字。')
    assert(tested.length || missing.length,'第 '+id+' 行没有对应字段，请在 missing 中定位缺口。')
    // Retain the recorded representation when verifying previously frozen
    // reviews. The current prompt distinguishes overall results directly.
    const units=row.units
    if(units===undefined){
      assert(inputs===undefined,'第 '+id+' 行缺少 units。两份输入都是总体结果时填写 "overall"，否则分别填写 first 和 second。')
      return {id,fields:tested,missing}
    }
    if(units==='overall')return {id,fields:tested,missing,units}
    // Once the reviewer identifies a literal missing requirement, there is
    // no need to invent assignments for every object just to report a gap.
    if(units==='uncovered'){
      assert(missing.length>0,'第 '+id+' 行 units 为 uncovered 时必须在 missing 引用实际未覆盖的要求。')
      return {id,fields:tested,missing,units}
    }
    let groups:unknown[]
    if(Array.isArray(units)){
      assert(units.length===2,'第 '+id+' 行 units 必须对应两份输入。')
      groups=units
    }else{
      const {first,second}=object(units,['first','second'])
      assert(first!==undefined&&second!==undefined,'第 '+id+' 行 units 需要 first 和 second 两个键。')
      groups=[first,second]
    }
    const mapped=groups.map((group,i)=>{
      if(group===null)return null
      assert(Array.isArray(group)&&group.length<=100,'第 '+id+' 行 units['+i+'] 须为对象列表或 null。')
      assert(group.length||tested.some(name=>collections.has(name))||missing.length,
        '第 '+id+' 行空对象列表须有可核对的集合结果或说明缺口。')
      const counts=new Map<string,number>(),used=new Set<string>()
      return group.map((raw,j)=>{
        const unit=object(raw,['quote','fields'])
        const {quote,fields:assigned}=unit
        const label='第 '+id+' 行 units['+i+']['+j+']'
        assert(typeof quote==='string'&&quote.trim()&&quote.length<=200,label+' 需要输入中的对象原话。')
        const count=(counts.get(quote)??0)+1
        counts.set(quote,count)
        if(inputs)assert(inputs[i]!.split(quote).length-1>=count,label+' 对象原话不存在或出现次数不足。')
        assert(Array.isArray(assigned)&&new Set(assigned).size===assigned.length&&
          assigned.every(name=>typeof name==='string'&&tested.includes(name)),label+' fields 只能列本行直接核对该对象的字段。')
        assert(assigned.length||missing.length,label+' 仍有对象没有检查字段，请在 missing 中引用遗漏的要求。')
        for(const name of assigned){
          if(used.has(name)&&!collections.has(name)&&!missing.length)
            throw new ScalarOverlap(id,i,j+1,label+' 标量字段 '+name+
              ' 已用于另一个独立对象，不能证明该对象的结果。请在 missing 中引用遗漏的要求，或核对已定义的逐对象字段。')
          used.add(name)
        }
        return {quote,fields:assigned as string[]}
      })
    })
    return {id,fields:tested,missing,units:Array.isArray(units)?mapped:{first:mapped[0]!,second:mapped[1]!}}
  })
}

// A partial review has its own accepted author response. Every group must
// point to the exact ordered rows in that response, covering all public
// requirements exactly once.
export function verifyCoverageReviewGroups(assignments:Assignment[],sessions:AuthorSession[],raw:unknown) {
  verifyOrderedReviewGroups(assignments,assignments.map(row=>row.id),'coverage',sessions,raw,'result coverage')
}

type CoverageAuthor=(sessions:AuthorSession[])=>ReturnType<typeof authorReply>

function unitCounts(units:Assignment['units']) {
  const pair=!units||typeof units==='string'?[]:Array.isArray(units)?units:[units.first,units.second]
  return [pair[0]?.length??0,pair[1]?.length??0]
}

// A supplement can introduce additional fields. It cannot change the
// objects in the two inputs. Keep each input's lower bound independently,
// even through an intermediate negative review with units="uncovered".
function previousUnitCounts(reviews:readonly CoverageReceipt[],criteriaSha256:string,inputsSha256:string) {
  const counts=new Map<number,number[]>()
  for(const review of reviews){
    assert(review.criteriaSha256===criteriaSha256&&review.inputsSha256===inputsSha256,
      'coverage supplement changed the requirements or inputs')
    for(const {id,units} of review.assignments){
      const current=unitCounts(units),before=counts.get(id)
      if(before||current.some(n=>n>1))counts.set(id,current.map((n,i)=>Math.max(n,before?.[i]??0)))
    }
  }
  return counts
}

export async function checkCoverage(basis:string,criteria:Criterion[],fields:Record<string,string>,
    author:CoverageAuthor,sessions:AuthorSession[],inputs:string[],previous:readonly CoverageReceipt[]=[]):Promise<CoverageReceipt> {
  assert(criteria.length&&inputs.length===2 && inputs.every(v=>typeof v==='string' && v.trim()) && inputs[0]!==inputs[1],
    'coverage requires the two reviewed public inputs')
  // A formatting retry uses the same requirements, inputs and fields. An
  // already reported literal gap must remain under review in that retry,
  // even when a different row or the shape of the response was invalid.
  const reported=new Map<number,string>()
  const overlapping=new Map<number,number[]>()
  const inputsSha256=snapshotDigest(inputs),criteriaSha256=snapshotDigest(criteria)
  const retained=previousUnitCounts(previous,criteriaSha256,inputsSha256)
  const groupReview=async(rows:Criterion[],log:AuthorSession[]):Promise<{assignments:Assignment[];groups:AuthorReviewGroup[]}>=>{
    const ids=rows.map(row=>row.id)
    const prompt=[basis,section('required_results',rows),section('public_fields',fields),section('check_scope',inputs),
      section('coverage_contract',{rowIds:ids,rowCount:rows.length}),paperPrompts['5-03-coverage']].join('\n')
    let malformed=false
    try{
      const assignments=await author(log)(prompt,raw=>{
        if(Array.isArray(raw.coverage)){
          for(const {id,text} of rows){
            const matches=raw.coverage.filter(row=>row && typeof row==='object' && row.id===id)
            if(matches.length!==1 || !Array.isArray(matches[0].missing))continue
            const quote=matches[0].missing.find((value:unknown)=>typeof value==='string' &&
              value.trim() && value.length<=400 && text.includes(value))
            if(quote && !reported.has(id))reported.set(id,quote)
          }
        }
        try{
          const checked=readCoverage(raw,rows,fields,inputs)
          for(const row of checked){
            const gap=reported.get(row.id)
            assert(!gap||row.missing.length>0,'第 '+row.id+' 行此前已明确报告未覆盖的原文要求「'+gap+
              '」。本轮输入和字段未变，请保留实际缺口并修正输出格式，可使用 units="uncovered"。')
            if(row.missing.length)continue
            const current=unitCounts(row.units)
            overlapping.get(row.id)?.forEach((count,i)=>{
              assert(current[i]! >= count,'第 '+row.id+' 行此前在第 '+(i+1)+' 份输入中为至少 '+count+
                ' 个独立对象重复使用了同一标量。请逐对象核对已有字段，无法覆盖时在 missing 中保留缺口。')
            })
            const lost=retained.get(row.id)?.flatMap((count,i)=>count>1 && current[i]! < count ?
              ['第 '+(i+1)+' 份输入至少 '+count+' 项，本次列出 '+current[i]+' 项']:[])
            assert(!lost?.length,'第 '+row.id+' 行补充字段后遗漏了已定位的独立对象。'+lost?.join('，')+
              '。输入和要求未变，请用 first 和 second 逐项定位对象及对应字段。不能核实时在 missing 中保留原文缺口。')
          }
          return checked
        }catch(error){
          if(error instanceof ScalarOverlap) {
            const counts=overlapping.get(error.requirement)??[0,0]
            counts[error.input]=Math.max(counts[error.input]!,error.minimum)
            overlapping.set(error.requirement,counts)
          }
          malformed=true
          throw error
        }
      })
      const last=log.at(-1)
      return {assignments,groups:last?[{rowIds:ids,sessionId:last.sessionId}]:[]}
    }catch(error){
      if(rows.length===1||!malformed||error instanceof DshTaskInterruption||retryableModelFailure(error))throw error
      // A compound structural failure can be resolved using independent
      // single-requirement responses. Keep the actual prior observations.
      const childLogs=rows.map(()=>[] as AuthorSession[])
      const result=await settleBatches(rows,(row,index)=>groupReview([row],childLogs[index]!))
      log.push(...childLogs.flat())
      const passed=result.map(part=>{
        if(part.status==='rejected')throw part.reason
        return part.value
      })
      return {assignments:passed.flatMap(part=>part.assignments),groups:passed.flatMap(part=>part.groups)}
    }
  }
  // A large per-object contract can have a substantial response even with
  // only two required results. Bound that work, sharing the existing quota.
  const groupSize=inputs.reduce((sum,input)=>sum+input.length,0)>8000?1:4
  const batches:Criterion[][]=[]
  for(let start=0;start<criteria.length;start+=groupSize)batches.push(criteria.slice(start,start+groupSize))
  const logs=batches.map(()=>[] as AuthorSession[])
  const results=await settleBatches(batches,(rows,index)=>groupReview(rows,logs[index]!))
  sessions.push(...logs.flat())
  const completed=results.map(result=>{
    if(result.status==='rejected')throw result.reason
    return result.value
  })
  const assignments=completed.flatMap(result=>result.assignments)
  const reviewGroups=completed.flatMap(result=>result.groups)
  if(reviewGroups.length)verifyCoverageReviewGroups(assignments,sessions,reviewGroups)
  return {inputsSha256,fieldsSha256:snapshotDigest(fields),criteriaSha256,assignments,sessions,
    ...(reviewGroups.length>1?{reviewGroups}:{})}
}

export function uncoveredResults(proof:CoverageReceipt) {
  return proof.assignments.flatMap(({id,missing})=>missing.length?[{id,missing}]:[])
}

// This discriminates a negative observation only. Callers must still
// authenticate the review sessions and bind the coverage to the task.
export function stoppedAtCoverage(raw:unknown):boolean {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return false
  const audit=raw as Record<string,unknown>,coverage=audit.coverage as Partial<CoverageReceipt>|undefined
  return audit.status==='unresolved'&&audit.mode===undefined&&audit.computations===0&&
    Array.isArray(audit.issues)&&audit.issues.length===1&&audit.issues[0]==='coverage'&&
    Array.isArray(audit.sessions)&&!audit.sessions.length&&
    Array.isArray(audit.disputed)&&audit.disputed.length>0&&
    audit.inputIssues===undefined&&audit.affectedPaths===undefined&&audit.proposalSha256===undefined&&
    Array.isArray(coverage?.sessions)&&coverage.sessions.length>0&&
    Array.isArray(coverage.assignments)&&coverage.assignments.every(row=>row?.units!==undefined)&&
    coverage.assignments.some(row=>Array.isArray(row.missing)&&row.missing.length>0)
}

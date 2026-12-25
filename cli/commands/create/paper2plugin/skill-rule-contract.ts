// LOCKED: false
import assert from 'node:assert/strict'
import {object,parseUnambiguousJson,text} from '../../metaharness/manifest.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {maxCaseFields,type Criterion} from './skill-coverage.js'
import type {AuthorSession} from './dsh-session.js'
import {maxPaperProbeChars} from './skill-case-fields.js'
import type {ProbeIssues} from './route-skill.js'

export type ProbeMode='perform'|'stop'
export type ProbeModes=Record<string,ProbeMode[]>
interface ProbeEvidence {inputId:1|2;mode:ProbeMode;quote:string;operation:string}

export interface SourceRuleContract {
  kind:'source-rules'
  sourceDraftId:string
  criteria:Criterion[]
  criteriaSha256:string
  inputsSha256:string
  probeModes?:ProbeModes
}

const maxCitationsPerReviewer=6
export const maxSourceRuleCitations=maxCitationsPerReviewer*2

export type SourceRuleDesign =
  | {status:'supported';criteria:{id:number;passageIds:number[];openReason?:string;probes?:ProbeEvidence[]}[]}
  | {status:'fixed';reason:string;passageIds?:number[]}
  | {status:'unavailable';reason:string;inputIssues?:SourceInputIssue[]}
export type SourceRuleRow=Extract<SourceRuleDesign,{status:'supported'}>['criteria'][number]
type SourceInputIssue={id:number;code:ProbeIssues[string];passageIds:number[];inputRequirement?:string}
export type SourceProbeRevision={parentDraftId:string;reason:'inputIssue';ruleDesign:SourceRuleDesign[]}

// Only agreement about the same public requirement and input defect can
// justify reauthoring the probes before they have been frozen.
export function agreedSourceInputIssues(decisions:readonly SourceRuleDesign[]):ProbeIssues|undefined {
  if(decisions.length!==2||decisions.some(d=>d.status!=='unavailable'))return
  const [first,second]=decisions as Extract<SourceRuleDesign,{status:'unavailable'}>[]
  if(!first?.inputIssues?.length||!second?.inputIssues?.length)return
  const common=first.inputIssues.filter(issue=>second.inputIssues!.some(other=>other.id===issue.id&&other.code===issue.code))
  return common.length?Object.fromEntries(common.map(({id,code})=>[ruleField(id),code])):undefined
}

// Input correction can reuse two agreeing diagnoses from independent
// forward and reverse readings of the same inputs. Eligibility for the
// actual deliverable still requires a complete pair of supported reviews.
export function retainedSourceInputReview(readings:readonly (readonly SourceRuleDesign[])[]) {
  for(const [forward] of readings)for(const [,reverse] of readings){
    if(forward&&reverse&&agreedSourceInputIssues([forward,reverse]))return [forward,reverse]
  }
}

// A proposed replacement has not been frozen. A source-grounded defect
// reported by either independent reader can send it back for another input
// proposal. The original input still requires two agreeing defect decisions.
export function proposedSourceInputIssues(decisions:readonly SourceRuleDesign[]):ProbeIssues|undefined {
  const issues:ProbeIssues={}
  for(const decision of decisions)if(decision.status==='unavailable')for(const issue of decision.inputIssues??[]){
    const field=ruleField(issue.id)
    if(!issues[field]||issues[field]==='no-contrast')issues[field]=issue.code
  }
  return Object.keys(issues).length?issues:undefined
}

// Both readers must find the inputs usable. A disagreement about whether
// the result is unique goes through independent fixed-field derivation.
export function reviewedInputsAllowFixed(decisions:readonly SourceRuleDesign[]) {
  return decisions.length===2&&decisions.every(d=>d.status!=='unavailable')&&decisions.some(d=>d.status==='fixed')
}

// A reader who saw the inputs can only point the blind author back to an
// original passage. Never forward reasoning, a proposed result or row order.
export function sharedFixedPassages(decisions:readonly SourceRuleDesign[]|undefined) {
  if(decisions?.length!==2)return []
  const [left,right]=decisions
  if(left?.status!=='fixed'||right?.status!=='fixed')return []
  const other=new Set(right.passageIds)
  return (left.passageIds??[]).filter(id=>other.has(id)).sort((a,b)=>a-b)
}

// Two independently authored decisions may have identical JSON. Match
// each decision to a different recorded session and request.
export function matchSourceRuleAuthors(decisions:readonly SourceRuleDesign[],sessions:readonly AuthorSession[]) {
  assert(decisions.length===2,'expected two independent source-rule answers')
  const ids=new Set<string>(),prompts=new Set<string>()
  return decisions.map(decision=>{
    const matched=sessions.find(session=>session.stage==='5-03-cases' &&
      session.jsonSha256===snapshotDigest(decision) &&
      !ids.has(session.sessionId) && !prompts.has(session.promptSha256))
    assert(matched,'missing independent source-rule answer')
    ids.add(matched.sessionId)
    prompts.add(matched.promptSha256)
    return matched
  })
}

export function readSourceProbeRevision(raw:unknown,criteria:readonly Criterion[],visible:ReadonlySet<number>,
    sessions:readonly AuthorSession[]):SourceProbeRevision {
  const row=object(raw,['parentDraftId','reason','ruleDesign'])
  assert(typeof row.parentDraftId==='string'&&/^a-[a-f0-9]{20}$/.test(row.parentDraftId)&&row.reason==='inputIssue'&&
    Array.isArray(row.ruleDesign)&&row.ruleDesign.length===2,'invalid source-rule probe revision')
  const decisions=row.ruleDesign.map((decision,i)=>readSourceRuleDesign(decision,i?[...criteria].reverse():criteria,visible))
  assert(agreedSourceInputIssues(decisions),'original input defect needs two independent source decisions')
  const firstProbe=sessions.findIndex(s=>s.stage==='4-01')
  assert(firstProbe>=2&&['4-01','4-02','4-03'].every(stage=>sessions.some(s=>s.stage===stage)),
    'missing scoped input revision authors')
  matchSourceRuleAuthors(decisions,sessions.slice(0,firstProbe))
  return {parentDraftId:row.parentDraftId,reason:'inputIssue',ruleDesign:decisions}
}

export function explainedSourceRules(decisions:readonly SourceRuleDesign[]|undefined) {
  return decisions?.length===2&&decisions.every(decision=>decision.status==='supported'&&
    decision.criteria.length>0&&decision.criteria.every(row=>typeof row.openReason==='string'&&row.openReason.trim()&&row.probes?.length===2))
}

export function sourceRuleProbeModes(decisions:readonly SourceRuleDesign[],criteria:readonly Criterion[]):ProbeModes|undefined {
  if(!explainedSourceRules(decisions))return
  const [first,second]=decisions as Extract<SourceRuleDesign,{status:'supported'}>[]
  const modes:ProbeModes={}
  for(const {id} of criteria){
    const forward=first!.criteria.find(row=>row.id===id)?.probes
    const reverse=second!.criteria.find(row=>row.id===id)?.probes
    const left=[forward?.find(probe=>probe.inputId===1)?.mode,forward?.find(probe=>probe.inputId===2)?.mode]
    const right=[reverse?.find(probe=>probe.inputId===2)?.mode,reverse?.find(probe=>probe.inputId===1)?.mode]
    if(!left.every(mode=>mode==='perform'||mode==='stop')||!left.includes('perform')||
      left.some((mode,i)=>mode!==right[i]))return
    modes[ruleField(id)]=left as ProbeMode[]
  }
  return modes
}

export function ruleField(id:number) { return 'rule_'+id }

export function sourceRuleFields(criteria:readonly Criterion[]) {
  return Object.fromEntries(criteria.map(({id})=>[
    ruleField(id),'boolean。实际交付物满足原文要求 '+id+'，由独立验收者核对。'
  ]))
}

export function sourceRuleExpected(criteria:readonly Criterion[]) {
  return Array.from({length:2},()=>Object.fromEntries(criteria.map(({id})=>[ruleField(id),true])))
}

export function sourceRuleInput(criteria:readonly Criterion[],inputs:readonly string[]) {
  const fields=sourceRuleFields(criteria)
  return JSON.stringify(inputs.map(input=>({input,fields})))
}

export function readSourceRuleContract(raw:unknown,input:string,expected:unknown) {
  const row=object(raw,['kind','sourceDraftId','criteria','criteriaSha256','inputsSha256','probeModes'])
  assert(row.kind==='source-rules' && typeof row.sourceDraftId==='string' &&
    /^a-[a-f0-9]{20}$/.test(row.sourceDraftId) && Array.isArray(row.criteria) &&
    row.criteria.length>0 && row.criteria.length<=maxCaseFields && row.criteria.length%2===0,
    'invalid source-rule contract')
  const criteria:Criterion[]=row.criteria.map((value,i)=>{
    const c=object(value,['id','needId','source','text'])
    assert(c.id===i+1 && c.source===(i%2?'success':'output') && typeof c.needId==='string' &&
      /^[a-z][a-z0-9-]{0,63}$/.test(c.needId),'invalid source-rule requirement')
    return {id:c.id,needId:c.needId,source:c.source as Criterion['source'],text:text(c.text,'source-rule requirement',16000)}
  })
  assert(criteria.every((c,i)=>i%2===0 || c.needId===criteria[i-1]!.needId) &&
    new Set(criteria.map(c=>c.needId)).size===criteria.length/2,'invalid source-rule coverage')
  const rows=parseUnambiguousJson(input)
  assert(Array.isArray(rows) && rows.length===2,'source-rule cases require two public inputs')
  const inputs=rows.map(value=>text(object(value,['input','fields']).input,'source-rule input',maxPaperProbeChars))
  assert(inputs[0]!==inputs[1] && row.inputsSha256===snapshotDigest(inputs) &&
    row.criteriaSha256===snapshotDigest(criteria) && input===sourceRuleInput(criteria,inputs),
    'source-rule inputs or requirements changed')
  assert.deepEqual(expected,sourceRuleExpected(criteria),'source-rule assertions changed')
  let probeModes:ProbeModes|undefined
  if(row.probeModes!==undefined){
    const keys=criteria.map(({id})=>ruleField(id))
    const declared=object(row.probeModes,keys)
    probeModes=Object.fromEntries(keys.map(key=>{
      const pair=declared[key]
      assert(Array.isArray(pair)&&pair.length===2&&pair.every(mode=>mode==='perform'||mode==='stop')&&pair.includes('perform'),
        'every frozen result needs at least one executable public input')
      return [key,pair as ProbeMode[]]
    }))
  }
  return {kind:'source-rules',sourceDraftId:row.sourceDraftId,criteria,
    criteriaSha256:row.criteriaSha256,inputsSha256:row.inputsSha256,...(probeModes?{probeModes}:{})} satisfies SourceRuleContract
}

export function readSourceRuleDesign(raw:unknown,criteria:readonly Criterion[],visible:ReadonlySet<number>,requireOpenReason=false,
    inputs?:readonly string[],onValidatedRows?:(rows:SourceRuleRow[])=>void):SourceRuleDesign {
  const row=object(raw,['status','criteria','reason','inputIssues','passageIds'])
  if(row.status==='fixed' || row.status==='unavailable'){
    object(raw,row.status==='unavailable'?['status','reason','inputIssues']:['status','reason','passageIds'])
    if(typeof row.reason==='string'&&row.reason.length>2400)
      assert.fail('原文资格审查 reason 最长 2400 字，当前 '+row.reason.length+' 字。保留具体缺失判据、输入条件和段落编号。')
    const reason=text(row.reason,'source-rule eligibility reason',2400)
    if(row.status==='fixed'){
      const ids=row.passageIds
      if(ids===undefined)return {status:'fixed',reason}
      assert(Array.isArray(ids)&&ids.length>0&&ids.length<=maxCitationsPerReviewer&&
        new Set(ids).size===ids.length&&ids.every(id=>Number.isSafeInteger(id)&&id>=0&&visible.has(id)),
        'fixed.passageIds 只列 1 至 6 个不同的本轮可见原文编号。没有直接规则时省略。')
      return {status:'fixed',reason,passageIds:ids}
    }
    if(row.inputIssues===undefined)return {status:'unavailable',reason}
    assert(Array.isArray(row.inputIssues)&&row.inputIssues.length>0&&row.inputIssues.length<=criteria.length,
      'inputIssues 须列出受影响的原文要求。')
    const ids=new Set<number>()
    const inputIssues:SourceInputIssue[]=row.inputIssues.map(value=>{
      const {id,code,passageIds,inputRequirement}=object(value,['id','code','passageIds','inputRequirement'])
      const criterion=criteria.find(c=>c.id===id)
      assert(criterion&&!ids.has(criterion.id)&&
        (code==='missing-input'||code==='conflicting-input'||code==='empty-field'||code==='no-contrast')&&
        Array.isArray(passageIds)&&passageIds.length>0&&passageIds.length<=maxCitationsPerReviewer&&
        new Set(passageIds).size===passageIds.length&&passageIds.every(p=>Number.isSafeInteger(p)&&visible.has(p)),
        'inputIssues 每项须引用本次可见的原文编号、唯一的要求 ID 及已定义的输入问题类型。')
      ids.add(criterion.id)
      return {id:criterion.id,code,passageIds,
        ...(inputRequirement===undefined?{}:{inputRequirement:text(inputRequirement,'required public input condition',600)})}
    })
    return {status:'unavailable',reason,inputIssues}
  }
  object(raw,['status','criteria'])
  assert(row.status==='supported' && Array.isArray(row.criteria) && row.criteria.length<=maxCaseFields*2,
    '逐项核对全部原文要求，返回 supported、fixed 或 unavailable。')
  // Keep structurally valid, uniquely identified rows for this reviewer's
  // next attempt. They are navigation material until a complete answer
  // passes the same validation and the other independent reviewer agrees.
  const returned=row.criteria.map(value=>value && typeof value==='object' ? (value as {id?:unknown}).id : undefined)
  const results:SourceRuleRow[]=[], issues:string[]=[]
  for(const [position,value] of row.criteria.entries()){
    try {
      const {id,passageIds,openReason,probes}=object(value,['id','passageIds','openReason','probes'])
      const criterion=criteria.find(c=>c.id===id)
      assert(criterion && returned.filter(value=>value===criterion.id).length===1 && Array.isArray(passageIds) && passageIds.length>0 &&
        passageIds.length<=maxCitationsPerReviewer && new Set(passageIds).size===passageIds.length &&
        passageIds.every(p=>Number.isSafeInteger(p)&&p>=0&&visible.has(p)),
        'criteria['+position+'] 的要求 ID 或 passageIds 无效。按本次 required_results 的 ID 逐项唯一填写，原文编号只能取 rule_index 中当前可见的项。')
      const explanation=requireOpenReason||openReason!==undefined?text(openReason,'open core result justification',800):undefined
      let checked:ProbeEvidence[]|undefined
      if(requireOpenReason||probes!==undefined){
        assert(inputs?.length===2&&Array.isArray(probes)&&probes.length===2,
          '每项原文要求须分别核对两条公开输入的实际条件。')
        const ids=new Set<number>()
        checked=probes.map((raw,position)=>{
          const {inputId,mode,quote,operation}=object(raw,['inputId','mode','quote','operation'])
          const where='要求 '+criterion.id+' 的 probes['+position+']'
          assert((inputId===1||inputId===2)&&!ids.has(inputId)&&(mode==='perform'||mode==='stop'),
            where+' 须分别填写唯一 inputId 1、2 和 perform 或 stop。')
          assert(typeof quote==='string'&&quote.trim()&&quote.length<=400&&inputs[inputId-1]!.includes(quote),
            where+' (inputId '+inputId+') 的 quote 须从对应输入逐字复制真实数据或触发条件中的连续片段，最多 400 字。')
          ids.add(inputId)
          return {inputId,mode,quote,operation:text(operation,'probe operation',600)}
        })
        assert(checked.some(probe=>probe.mode==='perform'),
          '每项必需结果至少有一条输入能够实际执行并产生结果。两例均缺必要条件时返回 unavailable。')
      }
      results.push({id:criterion.id,passageIds:passageIds as number[],
        ...(explanation!==undefined?{openReason:explanation}:{}),
        ...(checked?{probes:checked}:{})})
    } catch(error) {
      issues.push('criteria['+position+']：'+(error instanceof Error?error.message:String(error)).slice(0,280))
    }
  }
  onValidatedRows?.(results)
  const missing=criteria.filter(({id})=>!results.some(row=>row.id===id)).map(row=>row.id)
  assert(!missing.length && !issues.length && results.length===criteria.length,
    '资格审查须完整返回每个 required_results ID 一次。应返回 '+criteria.length+' 项；'
    +(missing.length?'缺失或有误的要求 ID '+missing.join('、')+'。':'')
    +issues.slice(0,5).join('；'))
  return {status:'supported',criteria:results}
}

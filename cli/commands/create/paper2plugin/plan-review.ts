// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {object, parseUnambiguousJson, text} from '../../metaharness/manifest.js'
import type {FixedResultPattern,MismatchKind,RulePassage,SkillResponseIssue} from './skill-cases.js'
import {locateQuote, materialWindow} from './evidence.js'
import type {Need,Target} from './routing.js'
import type {Criterion} from './skill-coverage.js'
import type {RuleVerification} from './skill-output.js'

export const ruleFailureKinds=['missing-output','missing-operation','wrong-branch','unsupported-content','incorrect-content',
  'format','missing-resource','missing-rule','missing-input','unclear'] as const
export type RuleFailureKind=typeof ruleFailureKinds[number]
export interface RuleFailure {id:number;kind:RuleFailureKind}

// These are review directions, never proof that a resource is absent or
// permission to change a case. Retain all reported blockers on mixed runs.
export function ruleFailureGuidance(failures:readonly RuleFailure[]) {
  const kinds=new Set(failures.map(f=>f.kind))
  const directions=[
    ['missing-resource','review-entrypoint','先核对必需的外部资源、执行入口和工具绑定。'],
    ['missing-rule','review-evidence','先补查原文中决定该操作的规则。'],
    ['missing-input','review-inputs','核对原文所需的输入条件，保留已冻结用例。']
  ] as const
  const matches=directions.filter(([kind])=>kinds.has(kind))
  if(matches.length) return {action:matches[0]![1],guidance:matches.map(row=>row[2]).join('')}
  if(kinds.size===1 && kinds.has('unclear'))return {action:'review-report' as const,
    guidance:'复核未能定位原因，先核对原文、输入和实际交付记录。'}
}

function failedRuleRows(ids:readonly number[],verification:RuleVerification,paths:readonly string[]) {
  assert([2,3].includes(verification.reviews.length) &&
    verification.reviews.every(r=>r.result.observations.length===2),'incomplete independent rule reviews')
  const failed=new Set(paths)
  // The second reviewer saw the inputs in reverse order. Only include
  // findings about a failed input, keeping disagreements on that input.
  return ids.map(id=>{
    const rows=[0,1].filter(index=>failed.has('results['+index+'].rule_'+id))
    const failedRows=rows.map(index=>{
      const reviews=verification.reviews.map((review,i)=>{
        const checks=review.result.observations[i===1?1-index:index]!.checks.filter(c=>c.id===id)
        assert(checks.length===1,'missing or duplicate finding for failed requirement')
        const check=checks[0]!
        return {reviewId:i+1,verdict:'verdict' in check?check.verdict:check.passed?'satisfied':'failed',reason:check.reason}
      })
      return {inputId:index+1,reviews}
    })
    return {id,failedRows}
  }).filter(row=>row.failedRows.length)
}

// A disagreement suggests where to look. Never reveal individual votes,
// a delivery, expected branch or reviewer prose to the blind repairer.
export const reviewSignalKinds=['stop-disputed','outcome-disputed','unconfirmed-branch','failed-delivery'] as const
export interface RuleReviewSignal {id:number;kind:typeof reviewSignalKinds[number]}
export function ruleReviewSignals(verification:RuleVerification|undefined,paths:readonly string[]):RuleReviewSignal[] {
  if(!verification || !paths.length)return []
  const ids=new Set<number>()
  for(const path of paths){
    const match=/^results\[[01]\]\.rule_([1-9]\d*)$/.exec(path)
    if(match)ids.add(Number(match[1]))
  }
  const signals:RuleReviewSignal[]=[]
  for(const {id,failedRows} of failedRuleRows([...ids],verification,paths)){
    for(const row of failedRows){
      const verdicts=new Set(row.reviews.map(r=>r.verdict))
      const kind=verdicts.size>1 ? (verdicts.has('correct-stop')?'stop-disputed':'outcome-disputed')
        : verdicts.has('failed')?'failed-delivery':'unconfirmed-branch'
      if(!signals.some(s=>s.id===id&&s.kind===kind))signals.push({id,kind})
    }
  }
  return signals
}

export function ruleFailurePrompt(criteria:readonly Criterion[],verification:RuleVerification,paths:readonly string[]) {
  const observations=failedRuleRows(criteria.map(row=>row.id),verification,paths)
  if(!observations.length)return
  const requirements=criteria.filter(row=>observations.some(o=>o.id===row.id))
  return {ids:requirements.map(r=>r.id),prompt:[section('required_results',requirements),
    section('review_findings',observations),section('failure_kinds',ruleFailureKinds),paperPrompts['5-04-rule-failures']].join('\n')}
}

// A fixed task has a real result and public inputs even when the initial
// blind rule diagnosis cannot locate the cause. A separate reader may
// examine that observation, but only the requirement IDs and categories
// can leave this read-only diagnosis. The expected answers are never sent.
export function fixedRuleFailurePrompt(input:RuleReviewInput,criteria:readonly Criterion[],caseInput:string,results:unknown) {
  if(!Array.isArray(results)||!criteria.length)return
  const observation=section('observed_run',{inputs:parseUnambiguousJson(caseInput),results})
  if(Buffer.byteLength(observation)>256*1024)return
  const {passages}=ruleReviewPrompt(input)
  return {ids:criteria.map(row=>row.id),prompt:[section('passages',Object.fromEntries(passages)),
    section('required_results',criteria),section('failure_context',{failedFieldPaths:input.fields,
      fieldDefinitions:input.fieldDefinitions,mismatchKinds:input.mismatchKinds}),observation,
    section('failure_kinds',ruleFailureKinds),paperPrompts['5-04-fixed-rule-failures']].join('\n')}
}

export function readRuleFailures(value:unknown,ids:readonly number[]):RuleFailure[] {
  const {failures}=object(value,['failures'])
  assert(Array.isArray(failures)&&failures.length===ids.length,'one failure category for each requested requirement')
  const seen=new Set<number>()
  return failures.map(raw=>{
    const {id,kind}=object(raw,['id','kind'])
    assert(typeof id==='number'&&ids.includes(id)&&!seen.has(id)&&ruleFailureKinds.includes(kind as RuleFailureKind),
      'invalid public requirement failure category')
    seen.add(id)
    return {id,kind:kind as RuleFailureKind}
  })
}

// Model identity matters only when it changes the requested deliverable.
// Keep this rule identical for extraction, planning, execution checks and revision.
export const modelScope =
  '区分模型是执行者还是研究对象。文本提取、生成、改写、推理、分类和按量表评分默认由当前 DSH 模型（如 DeepSeek）直接完成。' +
  'LLM-as-judge 用当前模型评审，保留原文的评审输入、评分维度、等级、判据、汇总和输出格式。更换评委可能改变分数，须说明方法差异，不声称复现原分数。' +
  '作者使用了某品牌、专有或闭源模型，或更换模型后答案可能不同，都不能证明依赖特定权重。无需作者明示可替换。' +
  '只有用户明确限定模型、要求原样复现实验、评测对照的对象就是该模型，或操作确实需要专门训练的检查点、专用模态、嵌入向量或原始概率，才将相应模型能力列为必需。' +
  '独立会话、盲评隔离、多评委独立采样和真人评审等明确要求须落实，禁止用一次角色扮演代替。'

export const sourceReviewRule =
  '先从用户需求与原文独立推导规则，再核对计划。需求摘要、旧计划和历史修复都可能出错，不能充当原文依据。' +
  '新增段落中的相邻统计指标、其他功能结果和论文实验观察不能自动扩大本项交付。逐项核对原文明确的操作或用户要求，保留全部必需结果。' +
  '对每个输出核对触发条件、动作顺序和不变项。逐行核对伪代码的作用范围，区分当前动作与下一步的进入条件。' +
  '逐项找直接定义该输出的原句。整体完成、单步完成、相邻事件的条件不能互相借用。用原文其他段落的示例检验反向推断。' +
  '只改变一个条件构造边界反例。若计划与原文冲突，先纠正错误假设，再改实现。没有依据的结论保留为缺项。'

export interface RuleReviewInput {
  query: string
  requirements?: Pick<Need,'id'|'input'|'operation'|'output'|'success'|'constraints'>[]
  declaredContract?: Pick<NonNullable<Target['skill']>,'input'|'output'|'success'>
  sources: Map<string, string>
  steps: string[]
  instructions: string
  anchors?: string[]
  rulePassages?: Record<string,RulePassage[]>
  fields: string[]
  failedFieldCount?:number
  pattern?:FixedResultPattern
  unconfirmedChanges?:string[]
  fieldDefinitions?: Record<string,string>
  mismatchKinds?: MismatchKind[]
  regression?: {fields:string[]; beforeSteps:string[]}
  previous?: string
  previousFeedback?: readonly SkillFeedbackRound[]
  ruleFailures?:readonly RuleFailure[]
  reviewSignals?:readonly RuleReviewSignal[]
}

export interface SkillFeedbackRound {
  round: number
  draftId: string
  action: 'initial'|'execute'|'confirm'|'revise'
  failedFields: string[]
  failedFieldCount: number
  pattern?: FixedResultPattern
  mismatchKinds?: readonly MismatchKind[]
  responseIssues?: readonly SkillResponseIssue[]
  ruleFailures?:readonly RuleFailure[]
  reviewSignals?:readonly RuleReviewSignal[]
  diagnosis?: {cause:string;rule?:string;reason?:string}
  rejections: string[]
  rejectionCount: number
  proposals: number
}

// Only source text and the request can support a correction. No case input, solver output
// or expected values are part of the review request.
export function ruleReviewPrompt({query, requirements=[], declaredContract, sources, steps, instructions, anchors=[], rulePassages={}, fields, fieldDefinitions={}, mismatchKinds, failedFieldCount,pattern,unconfirmedChanges,previous, regression,previousFeedback,ruleFailures,reviewSignals}: RuleReviewInput) {
  const passages = new Map<string, string[]>([['query', [query]]])
  // Lead with the exact passages used for this target's independent checks.
  // Extra context can supply an exception or a worked example elsewhere.
  const limit = Math.max(128, Math.floor(48000 / Math.max(1, sources.size)))
  const search=[query,...requirements.flatMap(need=>[need.input,need.operation,need.output,need.success]),
    ...fields,...Object.values(fieldDefinitions),...steps].join(' ')
  const byField=Object.entries(rulePassages).filter(([name])=>Object.hasOwn(fieldDefinitions,name))
  const rules=byField.flatMap(([,rows])=>rows)
  for (const [ref, source] of sources) {
    const {ranges} = materialWindow(ref, source, search, limit)
    const excerpts=ranges.map(({start,end}) => source.slice(start,end))
    const focus=anchors.filter(t=>t.length && source.includes(t) && !excerpts.some(s=>s.includes(t)))
    const cited=rules.filter(row=>row.sourceRef===ref).map(row=>row.quote)
    passages.set(ref,[...new Set([...cited,...focus,...excerpts])])
  }
  const fieldSourceRefs=Object.fromEntries(byField.map(([name,rows])=>[name,rows.map(({sourceRef,quote})=>{
    const passageIndex=passages.get(sourceRef)?.indexOf(quote)
    assert(passageIndex!==undefined && passageIndex>=0,'missing field source')
    return {sourceRef,passageIndex}
  })]))
  // An illustrative self-test may repeat a frozen case and its answer.
  // Review only the procedure, including its stated limitations.
  const start=instructions.search(/^## 离线自检\r?$/m)
  const end=start<0 ? -1 : instructions.slice(start).search(/^## 限制\r?$/m)
  const skillMd=start<0 ? instructions : instructions.slice(0,start)+(end<0?'':instructions.slice(start+end))
  const prompt = [
    section('passages',Object.fromEntries(passages)),
    ...(requirements.length?[section('requirements',requirements)]:[]),
    section('current_artifact',{planSteps:steps,stepCount:steps.length,skillMd,declaredContract}),
    section('failure_context',{failedFieldPaths:fields,fieldDefinitions,fieldSourceRefs,mismatchKinds,regression:regression ?? null,previousFailedRule:previous ?? null,
      ...(failedFieldCount!==undefined?{failedFieldCount}:{}),...(pattern?{pattern}:{}),
      ...(unconfirmedChanges?.length?{unconfirmedChanges}:{}),
      ...(ruleFailures?.length?{ruleFailures}:{}),
      ...(reviewSignals?.length?{reviewSignals}:{}),
      ...(previousFeedback?.length?{previousFeedback}:{})}),
    sourceReviewRule, modelScope, paperPrompts['5-04'],
    regression ? 'regression.fields 列出换稿后多次观察到的新失败的字段。对照 beforeSteps 回查改动，只有引文支持时才修订，保留其他改进。' : '',
    previous ? '同一字段再次失败。上一修正没有解决它。主动搜索可能推翻旧假设的其他段落与示例，避免反复引用同一句话来证明不同结论。' : '',
  ].join('\n')
  return {prompt, passages, skillMd}
}

export function readRuleReview(data: unknown, passages: Map<string, string[]>, skillMd:string, stepCount:number) {
  const value = object(data)
  assert(Array.isArray(value.stepEffects) && value.stepEffects.length===stepCount,
    'stepEffects 按 skillMd 编号逐步标注，共 '+stepCount+' 项。不能跳过得到初值后的步骤。')
  const stepEffects=value.stepEffects.map((effect,i)=>{
    assert(effect==='read'||effect==='compute'||effect==='change'||effect==='consume'||effect==='none',
      'stepEffects['+i+'] 只能是 read、compute、change、consume 或 none。')
    return effect
  })
  const checkedRule=text(value.checkedRule,'checkedRule',300).trim()
  assert(checkedRule.length>=6 && skillMd.includes(checkedRule),
    'checkedRule 须逐字引用当前 skillMd 中影响输出的连续 6 到 300 字，不能引用计划或自检示例。')
  if (value.cause === 'unclear') {
    object(value, ['stepEffects','cause','checkedRule','reason'])
    return {stepEffects, cause:value.cause, checkedRule, reason:text(value.reason, 'missing evidence', 500)} as const
  }
  object(value, ['stepEffects','cause','checkedRule','assumption','evidence','rule','counterexample'])
  assert(value.cause === 'plan' || value.cause === 'implementation', 'invalid failure cause')
  assert(Array.isArray(value.evidence) && value.evidence.length >= 1 && value.evidence.length <= 3, 'provide 1..3 quotes')
  const evidence = value.evidence.map(item => {
    const proof = object(item, ['sourceRef','quote'])
    const sourceRef = text(proof.sourceRef, 'source reference', 64)
    const quote = text(proof.quote, 'quote', 300).trim()
    assert(quote.length >= 6, 'quote too short')
    for (const passage of passages.get(sourceRef) ?? []) {
      const span = locateQuote(passage, quote)
      if (span) return {sourceRef, quote:passage.slice(span.start, span.end)}
    }
    throw Error('引文须逐字来自所标注的需求或原文片段，不能引用旧方案或推断。')
  })
  return {stepEffects, cause:value.cause, checkedRule, assumption:text(value.assumption,'old assumption',400),
    rule:text(value.rule,'corrected rule',700), counterexample:text(value.counterexample,'counterexample',500), evidence} as const
}

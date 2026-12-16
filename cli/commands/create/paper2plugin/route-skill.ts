// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {loadSettings} from '../../metaharness/settings.js'
import {executionScope} from './paper-scope.js'
import {sourceReviewRule} from './plan-review.js'
import {object, text} from '../../metaharness/manifest.js'
import {normalizeSkillManifest} from '../../../core/installer/engine/skill-manifest.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {resourceFields} from '../../../core/catalog/required-resources.js'
import type {Need, Target} from './routing.js'
import {locateQuote, materialWindow} from './evidence.js'
import {structuredReply} from './plan.js'

export interface Binding {ref: string; entryId: string; version: string; tool: string; bin?: string; required: boolean}

/** The program controls executable bindings and frontmatter. The model supplies only workflow text and examples. */
export function renderSkill(item: Target, bindings: Binding[], raw: Record<string, unknown>) {
  const plan = item.skill!
  const row = object(raw, ['description','steps','positive','negative'])
  const name = item.id, description = text(row.description, 'description', 500)
  assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name), 'invalid Skill name')
  const positive = text(row.positive, 'positive example', 2000), negative = text(row.negative, 'negative example', 2000)
  assert(positive.trim() !== negative.trim(), 'expected distinct positive and negative checks')
  assert(Array.isArray(row.steps) && row.steps.length === plan.steps.length, '每个计划步骤必须恰好对应一个实现，steps 数组长度必须是 ' + plan.steps.length + '，实际为 ' + (Array.isArray(row.steps) ? row.steps.length : 0))
  const used = new Set<string>()
  const steps = row.steps.map((value, idx) => {
    const step = object(value, ['action','calls','result','failure'])
    assert(Array.isArray(step.calls) && step.calls.length <= bindings.length,
      'steps[' + idx + '].calls 必须是调用数组，每个已绑定工具至多一项。无需工具时填 []。')
    const seen = new Set<string>()
    const calls = step.calls.map(value=>{
      const call = object(value,['when','toolRef','parameters'])
      const binding = bindings.find(b=>b.ref===call.toolRef && plan.toolRefs.includes(b.ref))
      assert(binding, 'unknown toolRef ' + String(call.toolRef) +
        '。steps[' + idx + '].calls 只允许 ' + JSON.stringify(plan.toolRefs) + ' 中的绑定 ID。不要填写工具名或命令名。')
      assert(!seen.has(binding.ref), '同一步内合并同一工具的调用条件和参数 ' + binding.ref)
      seen.add(binding.ref)
      used.add(binding.ref)
      return ['调用条件',text(call.when,'when',600),'调用',binding.tool,binding.bin,
        text(call.parameters,'parameters',2000)].filter(Boolean).join(' ')
    })
    // Keep each conditional call with the operation that consumes its output.
    return [String(idx + 1) + '. ' + text(step.action,'action',2000), ...calls,
      '预期 ' + text(step.result,'result',2000), '失败时 ' + text(step.failure,'failure',2000)].filter(Boolean).join('\n   ')
  })
  const unused = plan.toolRefs.filter(ref=>!used.has(ref))
  assert(!unused.length, 'workflow does not use every bound tool。未使用的绑定 ID ' + JSON.stringify(unused) +
    '。保留已覆盖的调用 ' + JSON.stringify([...used]) + '。同一步的不同调用写入 calls，分别说明 when，不能互相替换。')
  for (const match of JSON.stringify([raw,plan]).matchAll(/\bmcp__[\w-]+/g)) assert(bindings.some(b => b.tool === match[0]), 'undeclared MCP tool')
  const md = ['---', 'name: ' + name, 'description: ' + JSON.stringify(description), '---', '', '# ' + name,
    '## 输入', plan.input, '## 固定工具映射', ...bindings.map(b => [b.ref, b.required ? '必需' : '可选',
      b.entryId, b.version, b.tool, b.bin].filter(Boolean).join(' ')),
    bindings.length ? '先核对精确版本和工具名。缺少必需接口时停止，说明缺项。禁止推测或替换调用。' : '无需外部工具。',
    ...(item.requiredResources?.length ? ['## 运行资源', ...item.requiredResources.map(r =>
      '- ' + (r.required ? '必需' : '可选') + ' ' + r.name + '（' + r.type + '），由绑定工具读取 ' + r.configRef)] : []),
    '## 步骤', ...steps, '## 输出', plan.output, '## 完成条件', plan.success, ...item.expected,
    '## 离线自检', '正常输入 ' + positive, '条件不满足 ' + negative,
    '## 限制', ...item.gaps, '仅供研究流程参考。工程检查不证明科学或临床有效性。',''].join('\n')
  const normalized = normalizeSkillManifest(md, name)
  const files = [{filename: 'SKILL.md', content: normalized.content},
    {filename: 'paper.json', content: JSON.stringify({target: item, ...resourceFields(item.requiredResources), bindings, positive, negative}, null, 2)}]
  return {files, entry: {stable_id: 'paper-skill:' + snapshotDigest(files), type: 'skill', ...resourceFields(item.requiredResources), name, description,
    route: 'paper', source: {}, tags: ['paper-derived', 'skill'], limitations: item.gaps}}
}

interface SkillScope {
  query:string; feedback:string[]; needs:Need[]; sources:Map<string,string>
  peers?: Array<Pick<Target,'id'|'type'|'reason'|'expected'> & {outputs:Target['capabilities'][number]['outputs'][]}>
}
interface Probe {input: string; expected: string}
// A repeated probe should change one input condition, not regenerate the same case.
export function changedBoundary(normal: Probe, raw: unknown): Probe {
  const patch = object(raw,['omit','expected'])
  const omit = text(patch.omit,'boundary.omit',1600)
  const at = normal.input.indexOf(omit)
  assert(at>=0 && normal.input.indexOf(omit,at+1)===-1,
    'boundary.omit 必须逐字摘取 fixed_normal.input 中仅出现一次的连续片段。重复时一同摘取相邻字段。')
  const input = text(normal.input.slice(0,at)+normal.input.slice(at+omit.length),'boundary input',1600)
  assert(input.replace(/\s/g,'')!==normal.input.replace(/\s/g,''), '须删除一个影响结果的输入项，不能只删除空白。')
  return {input,expected:text(patch.expected,'observable result',1600)}
}

export interface SkillReview {
  kind: 'model-review'; normal: Probe; boundary: Probe
  analysis: {normal: string; boundary: string}; notes: string[]; contentDigest: string
}

export class MissingSkillExecution extends Error {}

export function readMissingExecution(raw: Record<string,unknown>, passages: string[], proofs: ReadonlyMap<string,string> = new Map()) {
  const key = Object.hasOwn(raw,'missingRule') ? 'missingRule' : 'missingExecution'
  const row = object(raw,[key])
  const missing = object(row[key],['quote','operation','needId'])
  const byId = Object.hasOwn(missing,'needId')
  assert(byId !== Object.hasOwn(missing,'quote'), '缺口仅选一个证据字段 needId 或 quote。')
  const evidence = byId ? proofs.get(text(missing.needId,'needId',128)) : missing.quote
  assert(!byId || evidence, '只能引用当前功能已核对的原文。可用 needId ' + JSON.stringify([...proofs.keys()]))
  const quote = text(evidence,'required operation evidence (6–1200 characters)',1200)
  const operation = text(missing.operation,'missing requirement',400)
  if (quote.trim().length >= 6) for (const p of passages) {
    const span = locateQuote(p,quote)
    if (span) return {operation, quote:p.slice(span.start,span.end)}
  }
  assert.fail('缺口必须有 passages 中的连续原文依据。不得改写或拼接跨栏文本。' +
    (proofs.size ? '若已有引文直接证明该操作，用 needId 代替 quote。可选 ' + JSON.stringify([...proofs.keys()]) : ''))
}

// The same call that designs the probes can flag an impossible prerequisite.
// Do not show the proposed steps or self-tests to this reviewer.
export async function skillChallenge(scope: SkillScope, item: Target, bindings: Binding[]) {
  const {query, feedback, needs, sources} = scope
  const passages = new Set<string>()
  const parts = needs.flatMap(n => n.parts ?? [n])
  const proofs = [...parts.map(p => p.evidence), ...item.evidence, ...parts.flatMap(p=>p.supplementaryEvidence ?? [])]
  for (const {sourceRef, quote} of proofs) {
    const source = sources.get(sourceRef)
    if (!source) continue
    const at = source.indexOf(quote)
    if (at >= 0) passages.add(source.slice(Math.max(0, at - 600), at + quote.length + 900))
    if (passages.size >= 6) break
  }
  // A short quote may state a rule whose worked example or exception is in another section.
  const cited = [...new Set(item.evidence.map(p => p.sourceRef))].filter(ref => ref.startsWith('paper:')).slice(0, 3)
  for (const ref of cited) {
    const source = sources.get(ref)
    if (!source) continue
    const quotes = proofs.filter(p => p.sourceRef === ref).map(p => p.quote)
    const {ranges} = materialWindow(ref, source, quotes.join(' '), Math.floor(8192 / cited.length))
    for (const {start,end} of ranges) passages.add(source.slice(start,end))
  }
  const contract = {passages: [...passages], needs, query, feedback}
  const verified = new Map(parts.filter(p => contract.passages.some(s => s.includes(p.evidence.quote)))
    .map(p => [p.id, p.evidence.quote]))
  // The previous model's proposed implementation and inferred constraints
  // are not source evidence. Check the requested input/output against the
  // actual passages before exposing those hypotheses to the implementation.
  const requirements = needs.map(({id,input,output,success,evidence,parts}) => ({
    id,input,output,success,evidence,
    ...(parts ? {parts:parts.map(p => ({id:p.id, evidence:p.evidence}))} : {})
  }))
  const prompt = [
    section('request',{query, feedback, targetId:item.id, currentModel:(await loadSettings()).model}),
    section('target_scope',{needs:requirements, bindings, ...resourceFields(item.requiredResources), peers:scope.peers ?? [], verifiedNeedIds:[...verified.keys()]}),
    section('passages',{passages:contract.passages}),
    sourceReviewRule, executionScope, paperPrompts['4-01'],
  ].join('\n')
  let fixedNormal: Probe | undefined
  const result = await structuredReply(() => fixedNormal ? prompt + '\n' + section('fixed_normal',{input:fixedNormal.input}) : prompt, raw => {
      if (Object.hasOwn(raw,'missingExecution') || Object.hasOwn(raw,'missingRule')) {
        return {missing:readMissingExecution(raw,contract.passages,verified), rule:Object.hasOwn(raw,'missingRule')}
      }
      const parse = (value: unknown) => {
        const p = object(value, ['input','expected'])
        return {input: text(p.input,'synthetic input',1600), expected: text(p.expected,'observable result',1600)}
      }
      const row = object(raw, fixedNormal ? ['boundary'] : ['normal','boundary'])
      const normal = fixedNormal ?? parse(row.normal)
      const boundary = fixedNormal ? changedBoundary(fixedNormal,row.boundary) : parse(row.boundary)
      if (normal.input.replace(/\s/g,'') === boundary.input.replace(/\s/g,'')) {
        fixedNormal = normal
        assert.fail('两个输入相同。保留 fixed_normal，只返回 boundary 的 omit 和 expected 两个字段。选取一个关键输入项交给 CLI 删除，写明缺失后应产生的可观察变化。')
      }
      return {contract, normal, boundary}
    })
  if (result.missing && result.rule) throw new MissingSkillExecution(item.id + ' 当前材料缺少必需的执行规则。' +
    JSON.stringify(result.missing) + '。请核对原文、附录和用户给定的条件，不能自行补造规则。')
  if (result.missing) throw new MissingSkillExecution(item.id + ' 缺少必需的外部执行入口。' +
    JSON.stringify(result.missing) + '。请重新核对原文与工具分工，绑定能完成该操作的实际入口。无法绑定则保留缺口。')
  return result
}

export function readSkillReview(raw: unknown, evidence: string[]) {
  const r = object(raw, ['normal','boundary','defects','notes'])
  assert(Array.isArray(r.defects) && r.defects.length <= 6, 'invalid skill review defects')
  assert(Array.isArray(r.notes) && r.notes.length <= 6, 'invalid skill review notes')
  const notes = r.notes.map(note => text(note, 'review note', 800))
  const defects = r.defects.map(value => {
    const issue = object(value, ['quote','problem'])
    const problem = text(issue.problem, 'specific defect', 800)
    const quote = text(issue.quote, 'requirement or passage', 400)
    assert(quote.trim().length >= 6 && evidence.some(source => locateQuote(source, quote)),
      '复核指出的问题必须引用用户需求或原文连续短句，不得引用测试假设或模型生成内容。无依据的分歧只记入 notes。')
    return problem
  })
  return {analysis:{normal: text(r.normal,'normal analysis',2000), boundary:text(r.boundary,'boundary analysis',2000)}, defects, notes}
}

export async function createRouteSkill(item: Target, bindings: Binding[], scope: SkillScope) {
  const {contract, normal, boundary} = await skillChallenge(scope, item, bindings)
  const request = {query:contract.query, feedback:contract.feedback, peers:scope.peers ?? []}
  const passages = section('passages',{passages:contract.passages})
  const prompt = [
    section('request',request),
    section('skill_plan',{targetId:item.id, ...resourceFields(item.requiredResources), reason:item.reason, requiredStepCount:item.skill!.steps.length,
      plan:item.skill, needs:contract.needs, expected:item.expected, gaps:item.gaps, allowedToolRefs:bindings.map(b=>b.ref)}),
    passages,
    sourceReviewRule, executionScope, paperPrompts['4-02'],
  ].join('\n')
  return structuredReply(prompt, async raw => {
    const generated = renderSkill(item, bindings, raw)
    const skill = generated.files[0]!.content
    const review = [
      section('request',{...request, bindings}), section('rendered_skill',skill),
      section('synthetic_probes',{normal:{input:normal.input}, boundary:{input:boundary.input}}), passages,
      sourceReviewRule, executionScope, paperPrompts['4-03'],
    ].join('\n')
    const result = await structuredReply(review, value => readSkillReview(value, [contract.query, ...contract.passages]))
    assert(!result.defects.length, 'Skill 功能复核未通过。' + result.defects.join('，'))
    const skillReview: SkillReview = {kind:'model-review', normal, boundary, analysis: result.analysis, notes:result.notes, contentDigest: snapshotDigest(skill)}
    return {...generated, skillReview}
  })
}

export function skillBody(manifest:string) {
  const body = manifest.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, '').trim()
  assert(body,'empty Skill instructions')
  return body
}

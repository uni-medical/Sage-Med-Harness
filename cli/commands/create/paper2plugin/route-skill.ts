// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {section} from './prompt-section.js'
import assert from 'node:assert/strict'
import {loadSettings} from '../../metaharness/settings.js'
import {executionScope} from './paper-scope.js'
import {sourceReviewRule} from './plan-review.js'
import {object, parseUnambiguousJson, text} from '../../metaharness/manifest.js'
import {stringify} from 'yaml'
import {readGeneratedSkillManifest} from '../../../core/installer/engine/skill-manifest.js'
import {redactInstallDiagnostic} from '../../../core/installer/engine/install-execution.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {intakeHash} from '../../../core/shared/fs-lock.js'
import {resourceFields} from '../../../core/catalog/required-resources.js'
import type {Need, Target} from './routing.js'
import {locateQuote, materialWindow, mergeSpans, type Span} from './evidence.js'
import {authorReply} from './plan.js'
import type {AuthorSession} from './dsh-session.js'
import {maxPaperProbeChars} from './skill-case-fields.js'

export interface Binding {ref: string; entryId: string; version: string; tool: string; bin?: string; required: boolean}

const bindingLines=(bindings:Binding[])=>['## 固定工具映射', ...bindings.map(b=>
  [b.ref,b.required?'必需':'可选',b.entryId,b.version,b.tool,b.bin].filter(Boolean).join(' ')),
  bindings.length?'先核对精确版本和工具名。缺少必需接口时停止，说明缺项。禁止推测或替换调用。':'无需外部工具。']

// Only an edit to the instructions can justify another fixed-task run.
// Names, descriptions and illustrative self-tests are not executable steps.
export function skillProcedure(md:string) {
  const rows=md.split(/\r?\n/)
  const start=rows.indexOf('## 步骤'), end=rows.indexOf('## 输出')
  assert(start>=0 && end>start+1 && rows.lastIndexOf('## 步骤')===start && rows.lastIndexOf('## 输出')===end,
    '自动 Skill 须有唯一的步骤和输出章节。不要在字段中重复写入这两个标题。')
  return rows.slice(start+1,end).map(row=>row.trimEnd()).join('\n').trim()
}

/** The program controls executable bindings and frontmatter. The model supplies only workflow text and examples. */
export function renderSkill(item: Target, bindings: Binding[], raw: Record<string, unknown>) {
  const plan = item.skill!
  const row = object(raw, ['description','steps','positive','negative'])
  const name = item.id, description = text(row.description, 'description', 500)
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
  // A legal DSH name such as 'true' or '123' must remain a string in YAML.
  const md = ['---', 'name: ' + stringify(name).trimEnd(), 'description: ' + JSON.stringify(description), '---', '', '# ' + name,
    '## 输入', plan.input, ...bindingLines(bindings),
    ...(item.requiredResources?.length ? ['## 运行资源', ...item.requiredResources.map(r =>
      '- ' + (r.required ? '必需' : '可选') + ' ' + r.name + '（' + r.type + '），由绑定工具读取 ' + r.configRef)] : []),
    '## 步骤', ...steps, '## 输出', plan.output, '## 完成条件', plan.success, ...item.expected,
    '## 离线自检', '正常输入 ' + positive, '条件不满足 ' + negative,
    '## 限制', ...item.gaps, '仅供研究流程参考。工程检查不证明科学或临床有效性。',''].join('\n')
  readGeneratedSkillManifest(md,{name,description})
  skillProcedure(md)
  return skillFiles(item,bindings,md,description,positive,negative)
}

function skillFiles(item:Target,bindings:Binding[],md:string,description:string,positive:string,negative:string){
  const name=item.id
  const files = [{filename: 'SKILL.md', content: md},
    {filename: 'paper.json', content: JSON.stringify({target: item, ...resourceFields(item.requiredResources), bindings, positive, negative}, null, 2)}]
  return {files, entry: {stable_id: 'paper-skill:' + snapshotDigest(files), type: 'skill', ...resourceFields(item.requiredResources), name, description,
    route: 'paper', source: {}, tags: ['paper-derived', 'skill'], limitations: item.gaps}}
}

// Source refresh has already verified the immutable Python declarations.
// Only the two fields generated by the writer may change in a caller. Replay
// the old writer first so unfamiliar documents cannot be silently rewritten.
export function refreshSkillBindings(item:Target,old:Binding[],bindings:Binding[],
  files:{filename:string;content:string}[],description:string){
  assert(item.skill && old.length>0 && old.length===bindings.length && files.length===2 &&
    files[0]?.filename==='SKILL.md' && files[1]?.filename==='paper.json','expected a generated bound Skill')
  const contract=({entryId,version,...rest}:Binding)=>rest
  assert.deepEqual(old.map(contract),bindings.map(contract),'bound tool, command or permission changed')
  const changed=old.filter((b,i)=>b.entryId!==bindings[i]!.entryId||b.version!==bindings[i]!.version)
  assert(changed.length && changed.every(b=>b.ref.startsWith('bin:')&&b.tool==='bash'&&b.bin),
    'expected a refreshed Python CLI binding')
  const prior=files[0].content
  const raw=object(parseUnambiguousJson(files[1].content),['target','requiredResources','bindings','positive','negative'])
  const positive=text(raw.positive,'positive example',2000),negative=text(raw.negative,'negative example',2000)
  const selfCheck=['','## 离线自检','正常输入 '+positive,'条件不满足 '+negative,'## 限制',''].join('\n')
  assert(prior.split(selfCheck).length===2,'bound Skill self-test metadata changed')
  const previous=skillFiles(item,old,prior,description,positive,negative)
  assert.deepEqual(previous.files,files,'bound Skill metadata changed')
  const block='\n'+bindingLines(old).join('\n')+'\n'
  const parts=prior.split(block)
  assert(parts.length===2 && prior.split('\n## 固定工具映射\n').length===2 &&
    !changed.some(b=>parts.some(s=>s.includes(b.entryId)||s.includes(b.version))),
    'expected one generated mapping with no other pinned references')
  const md=parts.join('\n'+bindingLines(bindings).join('\n')+'\n')
  assert.equal(skillProcedure(md),skillProcedure(prior),'bound Skill procedure changed')
  readGeneratedSkillManifest(md,{name:item.id,description})
  const updated=skillFiles(item,bindings,md,description,positive,negative)
  return {previous:previous.entry,updated}
}

export const probeIssueCodes=['missing-input','conflicting-input','empty-field','no-contrast'] as const
export type ProbeIssues=Record<string,(typeof probeIssueCodes)[number]>
export interface ProbeCheckFeedback {
  issues:ProbeIssues
  evidence?:{byField:Record<string,number[]>;passages:{passageId:number;sourceRef:string;quote:string}[]}
  inputRequirements?:Record<string,string[]>
}
export type ProbeCheck=(inputs:[string,string],field?:string)=>Promise<ProbeCheckFeedback|undefined>

interface SkillScope {
  // The two public inputs are local to 4-01. No previous answer or private
  // diagnosis is written into feedback for the subsequent author or executor.
  reviewFields?: readonly string[]
  previousInputs?: readonly string[]
  probeEvidence?: string
  reviewSourceInputs?: boolean
  checkInputs?: ProbeCheck
  sessions?: AuthorSession[]
  probes?: Pick<SkillReview,'normal'|'boundary'|'verifiability'>
  query:string; feedback:string[]; needs:Need[]; sources:Map<string,string>
  peers?: Array<Pick<Target,'id'|'type'|'reason'|'expected'> & {outputs:Target['capabilities'][number]['outputs'][]}>
}
interface Probe {input: string; expected: string}
// Reconstruct both probes from a single source. A correction must replace
// the original condition instead of appending a competing version of it.
export function changedBoundary(normal: Probe, raw: unknown): Probe {
  const patch = object(raw,['before','after','expected'])
  const before = text(patch.before,'boundary.before',maxPaperProbeChars)
  const after = patch.after==='' ? '' : text(patch.after,'boundary.after',maxPaperProbeChars)
  const at = normal.input.indexOf(before)
  assert(at>=0 && normal.input.indexOf(before,at+1)===-1,
    'boundary.before 必须逐字摘取 normal.input 中仅出现一次的连续片段。重复时一同摘取相邻字段。')
  const input = text(normal.input.slice(0,at)+after+normal.input.slice(at+before.length),'boundary input',maxPaperProbeChars)
  const compact=(s:string)=>s.replace(/\s/g,'')
  assert(compact(input)!==compact(normal.input),'需改动一个影响结果的条件，不能只改空白。')
  // Ignore adjoining digits/letters inside a longer value (e.g. 1 → 10).
  const tokens=(s:string)=>s.match(/[\p{L}\p{N}_]+|[^\s]/gu) ?? []
  const tokenSequence=(s:string)=>'\0'+tokens(s).join('\0')+'\0'
  assert(!tokenSequence(after).includes(tokenSequence(before)),
    '不能保留原条件后再补充相反说明。用 after 替换原条件，删除时填写空字符串。')
  return {input,expected:text(patch.expected,'observable result',4096)}
}

// A contrast is a design check, never an oracle. Keep only the requirement
// and the field being exercised; no proposed answer goes to the executor.
export type ProbeReview={needId:string; field:string}|{needId:string; unavailable:string}
export function checkProbeContrast(raw:unknown,needIds:string[],reviewFields?:readonly string[]):ProbeReview {
  const {needId,field,normal,boundary,unavailable}=object(raw,['needId','field','normal','boundary','unavailable'])
  assert(typeof needId==='string' && needIds.includes(needId),
    'boundary.observation.needId 须指向本目标的一项核心需求。可选 '+JSON.stringify(needIds))
  if (unavailable!==undefined) {
    object(raw,['needId','unavailable'])
    return {needId,unavailable:text(unavailable,'缺少的可复核条件',400)}
  }
  assert(typeof field==='string' && /^[a-z][a-z0-9_]{0,47}$/.test(field),'observation.field 需要一个小写英文核心结果字段名。')
  assert(!reviewFields || reviewFields.includes(field),
    '重做输入时 observation.field 必须使用本次 fixed_fields 中的核心结果字段。可选 '+JSON.stringify(reviewFields)+
    '。改变可观察的条件，保留原任务和字段定义。无法区分时如实报告 unavailable。')
  const scalar=(v:unknown)=>typeof v==='boolean' || Number.isFinite(v) ||
    typeof v==='string' && v.trim()===v && v.length>0 && v.length<=100
  assert(scalar(normal) && scalar(boundary) && typeof normal===typeof boundary && normal!==boundary &&
    !(typeof normal==='string' && normal.toLowerCase()===String(boundary).toLowerCase()),
    '两例必须让同一个核心字段 '+field+' 的数值、布尔值或短枚举发生变化。保持正常例，重选有原文依据的边界条件。缺少客观判据时如实填写 unavailable。')
  return {needId,field}
}

export interface SkillReview {
  verifiability?: ProbeReview
  kind: 'model-review'; normal: Probe; boundary: Probe
  analysis: {normal: string; boundary: string}; notes: string[]; contentDigest: string
}

export interface SkillPrecheckGap {
  kind:'missingRule'|'missingExecution'
  operation:string
  sourceRef:string
  start:number
  end:number
  quoteSha256:string
}

export class MissingSkillExecution extends Error {
  constructor(message:string,readonly gap:SkillPrecheckGap) {super(message)}
}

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

// Both reviewers need the original rule and its context. Neither sees
// implementation steps, example solutions or the other reviewer's answer.
export function skillPassages(needs: Need[], evidence: Target['evidence'], sources: Map<string,string>) {
  const locations = new Map<string,{sourceRef:string;start:number}>()
  const parts = needs.flatMap(n => n.parts ?? [n])
  const proofs = [...parts.map(p => p.evidence), ...evidence, ...parts.flatMap(p=>p.supplementaryEvidence ?? [])]
  // Reserve space for the citations before spending context on neighbours.
  // The original requirements retain all their proofs even for a very large group.
  const bySource=new Map<string,Span[]>()
  const budget=32000
  let available=budget
  for (const {sourceRef, quote} of proofs) {
    const source = sources.get(sourceRef)
    if (!source || !quote || quote.length>available) continue
    const start=source.indexOf(quote)
    if (start<0) continue
    const end=start+quote.length
    const spans=bySource.get(sourceRef) ?? []
    if (spans.some(r=>r.start<=start && r.end>=end)) continue
    spans.push({start,end})
    bySource.set(sourceRef,spans)
    available-=quote.length
  }
  // Charge overlapping context once. Reduce margins together only when
  // genuinely disjoint excerpts exceed the budget.
  const windows=(scale:number)=>[...bySource].map(([ref,spans])=>{
    const source=sources.get(ref)!
    const ranges=mergeSpans(spans.map(({start,end})=>({
      start:Math.max(0,start-Math.floor(600*scale)),end:Math.min(source.length,end+Math.floor(900*scale)),
    })))
    return {ref,source,spans,ranges}
  })
  let selected=windows(1)
  const cost=selected.flatMap(x=>x.ranges).reduce((n,r)=>n+r.end-r.start,0)
  if (cost>budget) selected=windows(available/(1500*selected.reduce((n,x)=>n+x.spans.length,0)))
  const cited=[...new Set([...evidence.map(p=>p.sourceRef), ...bySource.keys()])]
    .filter(ref=>ref.startsWith('paper:') && bySource.has(ref)).slice(0,3)
  for (const {ref,source,spans,ranges} of selected) {
    // A worked example or exception can be outside the quoted paragraph.
    if (cited.includes(ref)) {
      const query=spans.map(p=>source.slice(p.start,p.end)).join(' ')
      ranges.push(...materialWindow(ref,source,query,Math.floor(8192/cited.length)).ranges)
    }
    for (let {start,end} of mergeSpans(ranges)) {
      if (/[\uDC00-\uDFFF]/.test(source[start]!)) start++
      if (/[\uD800-\uDBFF]/.test(source[end-1]!)) end--
      const excerpt=source.slice(start,end)
      if (!locations.has(excerpt)) locations.set(excerpt,{sourceRef:ref,start})
    }
  }
  return {parts, passages:[...locations.keys()], locations}
}

// Only the caller's cited windows may support a gap. The author selects
// an excerpt, never a source path, offset, digest, or configuration grant.
function locateGap(quote:string,locations:ReturnType<typeof skillPassages>['locations']) {
  for(const [excerpt,location] of locations) {
    const at=excerpt.indexOf(quote)
    if(at<0)continue
    const start=location.start+at
    return {sourceRef:location.sourceRef,start,end:start+quote.length,quoteSha256:intakeHash(quote)}
  }
  assert.fail('precheck evidence outside target passages')
}

export function verifySkillGap(raw:unknown,needs:Need[],item:Target,sources:Map<string,string>) {
  const gap=object(raw,['kind','operation','sourceRef','start','end','quoteSha256'])
  assert(item.type==='skill' && item.decision==='generate' &&
    (gap.kind==='missingRule' || gap.kind==='missingExecution'),'invalid Skill precheck gap')
  text(gap.operation,'precheck operation',4000)
  const source=sources.get(text(gap.sourceRef,'precheck source',128))
  const {start,end}=gap
  assert(source && typeof start==='number' && typeof end==='number' && Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) && start>=0 && end<=source.length && end-start>=6 && end-start<=1200,
    'invalid precheck span')
  const {locations}=skillPassages(needs,item.evidence,sources)
  const ref=locateGap(source.slice(start,end),locations)
  assert(gap.sourceRef===ref.sourceRef && start===ref.start && end===ref.end &&
    gap.quoteSha256===ref.quoteSha256,'precheck evidence changed')
}

// The same call that designs the probes can flag an impossible prerequisite.
// Do not show the proposed steps or self-tests to this reviewer.
export async function skillChallenge(scope: SkillScope, item: Target, bindings: Binding[], ask=authorReply('4-01',scope.sessions)) {
  const {query, feedback, needs, sources} = scope
  const {parts, passages, locations} = skillPassages(needs,item.evidence,sources)
  const contract = {passages, needs, query, feedback}
  // A fixed task already has a reviewed pair. Keep its inputs for static
  // review, without disclosing either answer to the writer or reviewer.
  if (scope.probes) return {contract,normal:scope.probes.normal,boundary:scope.probes.boundary,verifiability:scope.probes.verifiability}
  const verified = new Map(parts.filter(p => contract.passages.some(s => s.includes(p.evidence.quote)))
    .map(p => [p.id, p.evidence.quote]))
  // The previous model's proposed implementation and inferred constraints
  // are not source evidence. Check the requested input/output against the
  // actual passages before exposing those hypotheses to the implementation.
  const requirements = needs.map(({id,input,output,success,evidence,parts}) => ({
    id,input,output,success,evidence,
    ...(parts ? {parts:parts.map(p => ({id:p.id, evidence:p.evidence}))} : {})
  }))
  // Stage 3 owns the public interface. Keep the implementation, examples,
  // predicted answers, internal constraints and proposed steps out of 4-01.
  // On a recheck this same contract is still bound to the reviewed Skill.
  assert(item.skill,'Skill preflight requires a declared input and output')
  const {input,output,success}=item.skill
  const prompt = [
    section('request',{query, feedback, targetId:item.id, currentModel:(await loadSettings()).model}),
    section('target_scope',{needs:requirements,declaredInterface:{input,output,success},
      checkContrast:!bindings.length, bindings, ...resourceFields(item.requiredResources), peers:scope.peers ?? [], verifiedNeedIds:[...verified.keys()]}),
    section('passages',{passages:contract.passages}),
    ...(scope.reviewFields && scope.previousInputs ? [section('previous_inputs',scope.previousInputs)] : []),
    ...(scope.reviewFields && scope.probeEvidence ? [scope.probeEvidence] : []),
    sourceReviewRule, executionScope, paperPrompts['4-01'],
  ].join('\n')
  let fixedNormal: Probe | undefined
  let gapReview: {kind:'missingRule'|'missingExecution';operation:string;quote:string}|undefined
  const rejected=new Map<string,ProbeCheckFeedback>()
  const required = () => {
    const boundary = ['before','after','expected',...(!bindings.length ? ['observation'] : [])]
    return {topLevel:fixedNormal ? ['boundary'] : ['normal','boundary'], boundary,
      ...(scope.reviewFields ? {observationFields:scope.reviewFields} : {})}
  }
  const result = await ask(() => [
    prompt,
    ...(gapReview ? [section('gap_review',gapReview)] : []),
    ...(fixedNormal ? [section('fixed_normal',{input:fixedNormal.input})] : []),
    ...(rejected.size?[section('input_review_history',[...rejected.values()])]:[]),
    section('executable_fields',required()),
    paperPrompts['4-01-fields'],
  ].join('\n'), async (raw,last) => {
      if (Object.hasOwn(raw,'missingExecution') || Object.hasOwn(raw,'missingRule')) {
        const missing=readMissingExecution(raw,contract.passages,verified),rule=Object.hasOwn(raw,'missingRule')
        if(!gapReview && !last){
          gapReview={kind:rule?'missingRule':'missingExecution',...missing}
          fixedNormal=undefined
          assert.fail('再次核对 gap_review 中的必需操作或规则是否属于本项职责。逐项对照公开输入、原文、已有绑定和分工。若仍缺少条件，请返回核实后的缺口；若可执行，请提交完整用例。')
        }
        return {missing,rule}
      }
      const parse = (value: unknown) => {
        const p = object(value, ['input','expected'])
        return {input: text(p.input,'synthetic input',maxPaperProbeChars), expected: text(p.expected,'observable result',4096)}
      }
      const fields=required()
      assert(Object.keys(raw).every(k=>fields.topLevel.includes(k)), '可执行分支顶层只允许 ' +
        fields.topLevel.join('、') + '。' + (fixedNormal ? '正常例已冻结，省略 normal。' : '') +
        (bindings.length ? '有工具绑定，省略 observation。' : 'observation 必须放进 boundary 对象内。'))
      const row = object(raw,fields.topLevel)
      const normal = fixedNormal ?? parse(row.normal)
      fixedNormal=normal
      if (bindings.length) return {contract,normal,boundary:changedBoundary(normal,row.boundary)}
      const {observation,...patch}=object(row.boundary,fields.boundary)
      const boundary=changedBoundary(normal,patch)
      if(scope.reviewFields && scope.previousInputs &&
        [normal.input,boundary.input].every(s=>scope.previousInputs!.includes(s))) {
        fixedNormal=undefined
        assert.fail('两条输入与 previous_inputs 重复。对照 input_issues 补足缺失条件，重新提交 normal 和 boundary。')
      }
      assert(observation,'缺少 boundary.observation。按当前目标的需要核对同一核心结果，无从判断时列出 unavailable。')
      const verifiability=checkProbeContrast(observation,needs.map(n=>n.id),scope.reviewFields)
      if ('field' in verifiability) assert(normal.expected.replace(/\s+/g,'')!==boundary.expected.replace(/\s+/g,''),
        '两例预期相同。请只重选边界条件并核对核心结果。')
      if (scope.checkInputs && ('field' in verifiability || scope.reviewSourceInputs)) {
        // Only a pre-freeze revision can supply this callback. Never pass
        // the proposed answers or the text of an exception to the other side.
        const inputs:[string,string]=[normal.input,boundary.input]
        const field='field' in verifiability?verifiability.field:undefined
        const key=snapshotDigest([inputs,field??null])
        let finding=rejected.get(key)
        if (!finding) {
          try { finding=await scope.checkInputs(inputs,field) }
          catch (reviewFailure) { return {reviewFailure} }
        }
        if (finding) {
          rejected.set(key,finding)
          if (Object.values(finding.issues).some(v=>v!=='no-contrast')) fixedNormal=undefined
          assert.fail('独立复核发现输入问题 '+JSON.stringify(finding.issues)+(fixedNormal ?
            '。保留正常例，只替换能改变该核心结果的一个条件。' :
            '。两例均须具备原文要求的事实和适用条件，请重新提交 normal 和 boundary。'))
        }
      }
      return {contract,normal,boundary,verifiability}
    })
  if ('reviewFailure' in result) throw result.reviewFailure
  if (result.missing) {
    const {operation,quote}=result.missing
    const message=result.rule?' 当前材料缺少必需的执行规则。':' 缺少必需的外部执行入口。'
    const next=result.rule?'请核对原文、附录和用户给定的条件，不能自行补造规则。':
      '请重新核对原文与工具分工，绑定能完成该操作的实际入口。无法绑定则保留缺口。'
    throw new MissingSkillExecution(item.id+message+JSON.stringify(result.missing)+'。'+next,
      {kind:result.rule?'missingRule':'missingExecution',operation,...locateGap(quote,locations)})
  }
  return result
}

export function readSkillReview(raw: unknown, evidence: string[]) {
  const r = object(raw, ['normal','boundary','defects','notes'])
  assert(Array.isArray(r.defects) && r.defects.length <= 6, 'invalid skill review defects')
  assert(Array.isArray(r.notes) && r.notes.length <= 6, 'invalid skill review notes')
  const notes = r.notes.map(note => text(note, 'review note', 800))
  const findings = r.defects.map(value => {
    const issue = object(value, ['quote','problem'])
    const problem = text(issue.problem, 'specific defect', 800)
    const quote = text(issue.quote, 'requirement or passage', 400)
    assert(quote.trim().length >= 6 && evidence.some(source => locateQuote(source, quote)),
      '复核指出的问题必须引用用户需求或原文连续短句，不得引用测试假设或模型生成内容。无依据的分歧只记入 notes。')
    return {quote,problem}
  })
  return {analysis:{normal: text(r.normal,'normal analysis',2000), boundary:text(r.boundary,'boundary analysis',2000)},
    defects:findings.map(f=>f.problem),findings,notes}
}

export async function createRouteSkill(item: Target, bindings: Binding[], scope: SkillScope, ask?:ReturnType<typeof authorReply>) {
  const {contract, normal, boundary, verifiability} = await skillChallenge(scope, item, bindings, ask)
  const plan = item.skill!
  const steps = plan.steps.map((instruction, index) => ({index: index + 1, instruction}))
  const request = {query:contract.query, feedback:contract.feedback, peers:scope.peers ?? []}
  const passages = section('passages',{passages:contract.passages})
  const prompt = [
    section('request',request),
    section('skill_plan',{targetId:item.id, ...resourceFields(item.requiredResources), reason:item.reason, requiredStepCount:steps.length,
      plan:{...plan,steps}, needs:contract.needs, expected:item.expected, gaps:item.gaps, allowedToolRefs:bindings.map(b=>b.ref)}),
    passages,
    sourceReviewRule, executionScope, paperPrompts['4-02'],
  ].join('\n')
  const write=ask ?? authorReply('4-02',scope.sessions)
  const inspect=ask ?? authorReply('4-03',scope.sessions)
  // Only retain the latest renderable proposal for this target. A broken
  // replacement must not evict it. The reviewer gets a clean request each time.
  let previous=''
  return write(()=>previous ? prompt+'\n'+previous : prompt, async raw => {
    const generated = renderSkill(item, bindings, raw)
    const skill = generated.files[0]!.content
    const review = [
      section('request',{...request, bindings}), section('rendered_skill',skill),
      section('synthetic_probes',{normal:{input:normal.input}, boundary:{input:boundary.input}}), passages,
      sourceReviewRule, executionScope, paperPrompts['4-03'],
    ].join('\n')
    const result = await inspect(review, value => readSkillReview(value, [contract.query, ...contract.passages]))
    if (result.defects.length) {
      const findings=result.findings.map(({quote,problem})=>({
        quote:redactInstallDiagnostic(quote),problem:redactInstallDiagnostic(problem),
      }))
      // Keep the data section well-formed even for a very large implementation.
      // Never copy the reviewer's simulation, probes or private answers.
      const body=JSON.parse(JSON.stringify(raw,(_,v:unknown)=>typeof v==='string'?redactInstallDiagnostic(v):v))
      const context=section('previous_skill',{body,findings})
      previous=Buffer.byteLength(context)<=64*1024?context:section('previous_skill',{findings})
      assert.fail('Skill 功能复核未通过。' + result.defects.join('，'))
    }
    const skillReview: SkillReview = {kind:'model-review', normal, boundary, ...(verifiability?{verifiability}:{}), analysis: result.analysis, notes:result.notes, contentDigest: snapshotDigest(skill)}
    return {...generated, skillReview}
  })
}

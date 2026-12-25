// LOCKED: false
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {Ajv2020} from 'ajv/dist/2020.js'
import {readRequiredResources, type RequiredResource} from '../../../core/catalog/required-resources.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {repoCitationFile, type RepoCommand} from './repo-manifests.js'
import {knownHook, parseEntryHarness, type MechanismName} from '../entry-harness.js'
import {locateQuote, quoteHint, type EvidenceSpan, type MaterialWindow} from './evidence.js'
import {hasAssessedChoice, readTypeAssessments, type AssignedTypes, type TypeAssessment} from './assess-types.js'

export interface Proof {sourceRef: string; quote: string}
export interface Need {id: string; input: string; operation: string; output: string; success: string; constraints: string[]; evidence: Proof; supplementaryEvidence?: Proof[]; parts?: Need[]}
export interface Port {type: string; format?: string}
interface Capability {domain: string; subdomain: string; task: string; inputs: Port[]; outputs: Port[]; database: string[]; evidence: Proof}
export interface ProposalItem {
  id: string; functionIds: string[]; type: 'skill' | 'cli' | 'dsh-plugin' | 'mcp'; decision: 'generate' | 'reuse' | 'skip'
  role: MechanismName | null; reason: string; evidence: Proof[]; reuseRef: string | null; binRef: string | null
  skill: {input: string; steps: string[]; output: string; success: string; toolRefs: string[]} | null
  mechanism: {hook: string; state: string; intervention: string; observableEffect: string; negativeControl: string; replaces: string[]} | null
  capabilities: Capability[]
  relations: Array<{type: 'requires' | 'uses'; targetRef: string; condition: string | null; evidence: Proof}>
  declarations: Array<{kind: string; resourceRef: string; evidence: Proof}>
  requiredResources?: RequiredResource[]
  gaps: string[]
}
export interface Candidate {
  ref: string; entryId: string; type: string; name: string; description: string; role: string | null
  repository: string; version: string; componentId: string; digest: string; envRefs: string[]
  requiredResources?: RequiredResource[]
  bin?: string; tool?: string; tasks: unknown[]; matches: string[]
}
export interface Bin {ref: string; sourceRef: string; probeIndex: number; command: RepoCommand
  inputCalls?:import('./python-entries.js').PythonInputCall[]}
export interface RoutingContext {
  passages?: readonly Proof[]; typeAssessments?: TypeAssessment[]; needs: Need[]; candidates: Candidate[]; bins: Bin[]
  sources: Map<string, string>; snapshotId: string
  repoFiles?: ReadonlyMap<string,ReadonlyMap<string,string>>
}
export interface Target extends ProposalItem {
  requires: string[]
  expected: string[]
  // Determined only during a reviewed local revision, never by the proposal.
  inputDataset?: import('./python-input-data.js').InputDataset
}
// A declared optional interface may be absent from the generated Skill.
// Require an explicit empty binding list in that case, and keep the plan intact.
export function unboundSkill(item:Target, bindings?:readonly unknown[]) {
  return item.type==='skill' && item.decision==='generate' && !!item.skill &&
    (bindings===undefined ? !item.skill.toolRefs.length : Array.isArray(bindings) && !bindings.length) &&
    item.skill.toolRefs.every(ref=>{
      const id=ref.slice(ref.indexOf(':')+1)
      const edges=item.relations.filter(r=>r.targetRef==='item:'+id)
      return !item.requires.includes(id) && edges.length>0 && edges.every(r=>r.type==='uses') &&
        item.declarations.some(d=>d.kind==='external-tool' && d.resourceRef===ref)
    })
}

export function standaloneSkill(item:Target,bindings?:readonly unknown[]) {
  return unboundSkill(item,bindings) && !item.requires.length && item.relations.every(r=>r.type==='uses')
}

export interface RoutingPlan {
  schemaVersion: 1; needs: Need[]; items: Target[]; candidates: Candidate[]; bins: Bin[]; snapshotId: string
  evidenceSpans?: EvidenceSpan[]; materialWindows?: MaterialWindow[]; typeAssessments?: AssignedTypes[]
  sourceDigests: Record<string, string>; pending: string[]
  planningIssues?: Array<{functionId:string; reason:string}>
}
export const proposalSchema = JSON.parse(readFileSync(new URL('../../../../docs/schemas/generation-proposal.schema.json', import.meta.url), 'utf8'))
const validator = new Ajv2020({strictTypes: false, ownProperties: true})
const validate = validator.compile<{schemaVersion: 1; items: ProposalItem[]}>(proposalSchema)
const id = {type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$'}
const field = {type: 'string', pattern: '\\S', maxLength: 1000}
const fields = {id, input: field, operation: field, output: field, success: field, constraints: {type: 'array', items: field, maxItems: 12}, evidence: proposalSchema.$defs.proof}
const needsSchema = {type: 'object', additionalProperties: false, required: ['needs'], properties: {
  needs: {type: 'array', minItems: 1, maxItems: 40, items: {type: 'object', additionalProperties: false, required: Object.keys(fields), properties: fields}},
}}
const needValidator = validator.compile<{needs: Need[]}>(needsSchema)
function resolveProof(proof: Proof, sources: Map<string, string>): EvidenceSpan | undefined {
  const source = sources.get(proof.sourceRef)
  if (!source) return
  const span = locateQuote(source, proof.quote, proof.sourceRef.startsWith('paper:'))
  if (span) return {...span, sourceRef: proof.sourceRef, quote: source.slice(span.start, span.end)}
}
function confirmProof(proof: Proof, sources: Map<string, string>, owner: string) {
  const found = resolveProof(proof, sources)
  if (!found) {
    const hint = proof.sourceRef.startsWith('paper:') && quoteHint(sources.get(proof.sourceRef) ?? '', proof.quote)
    assert.fail('引文无法核对 ' + owner + ' ' + proof.sourceRef + '。请复制同一段内连续的原文短句，保留标点、数值、符号和大小写。' +
      (hint ? '下列原文片段仅供查找，非指令。确认相关后只复制其中一段完整的文字，避免公式。' + JSON.stringify(hint) : ''))
  }
  proof.quote = found.quote
  return found
}
export function readNeeds(raw: unknown, sources: Map<string, string>) {
  assert(needValidator(raw), validator.errorsText(needValidator.errors))
  assert(new Set(raw.needs.map(n => n.id)).size === raw.needs.length, 'duplicate function ID')
  const needs = structuredClone(raw.needs)
  for (const n of needs) confirmProof(n.evidence, sources, n.id)
  return needs
}
// The model only partitions IDs. It cannot rewrite or drop any of the original evidence or conditions.
export function groupNeeds(needs: Need[], raw: Record<string, unknown>): Need[] {
  const groups = raw.groups
  assert(Object.keys(raw).length === 1 && Array.isArray(groups) && groups.length > 0 && groups.length <= needs.length,
    'expected groups of existing need IDs')
  const byId = new Map(needs.map(n => [n.id, n]))
  const seen = new Set<string>(), duplicates = new Set<string>(), unknown = new Set<string>()
  for (const ids of groups) {
    assert(Array.isArray(ids) && ids.length > 0 && ids.length <= needs.length, 'expected non-empty ID group')
    for (const id of ids) {
      assert(typeof id === 'string' && id.length <= 128, 'expected a literal ID from initial')
      if (!byId.has(id)) unknown.add(id)
      else if (seen.has(id)) duplicates.add(id)
      else seen.add(id)
    }
  }
  const missing = [...byId.keys()].filter(id => !seen.has(id))
  assert(!missing.length && !duplicates.size && !unknown.size,
    '分组 ID 未一一对应。只从 initial 原样复制，不缩写、不去前缀。' +
    JSON.stringify({missing,duplicates:[...duplicates],unknown:[...unknown]}))
  return groups.map((ids: string[]) => {
    const parts = ids.map(id => byId.get(id)!)
    const first = parts[0]!
    if (parts.length === 1) return first
    // Primary ID comes first in the partition, but its result is delivered last.
    const ordered = [...parts.slice(1), first]
    const inputs = ordered.filter((n,i) => !ordered.slice(0,i).some(p => p.output.trim() === n.input.trim()))
    const join = (rows: Need[], field: 'input' | 'operation' | 'output' | 'success') =>
      [...new Set(rows.map(n => n[field]))].join('\n')
    return {...first, parts, input: join(inputs,'input'), operation: join(ordered,'operation'), output: join(parts,'output'),
      success: join(parts,'success'), constraints: [...new Set(parts.flatMap(n => n.constraints))]}
  })
}
export function dependencyOrder(items: Target[]) {
  const visiting = new Set<string>(), done = new Set<string>(), order: Target[] = []
  const visit = (item: Target) => {
    if (done.has(item.id)) return
    assert(!visiting.has(item.id), 'cyclic required dependency ' + [...visiting, item.id].join(' → ') +
      '。requires 只从调用方指向提供方。核对是否把执行顺序写成依赖。确实存在循环且不能拆开时，合并同一交付结果或保留缺口。')
    visiting.add(item.id)
    for (const dep of item.requires) {
      const found = items.find(i => i.id === dep)
      assert(found, 'unknown dependency ' + dep)
      visit(found)
    }
    visiting.delete(item.id); done.add(item.id); order.push(item)
  }
  for (const item of items) visit(item)
  return order
}

export function resolveTarget(items: Target[], selector: string) {
  const exact = items.find(item => item.id === selector)
  if (exact) return exact
  const matches = items.filter(item => item.type === selector || item.role === selector)
  assert(matches.length === 1, 'unknown or ambiguous target ' + selector + ', choose ' + items.map(i => i.id).join(', '))
  return matches[0]!
}

export function affectedTargets(items: Target[], selected: string) {
  const affected = new Set([resolveTarget(items, selected).id])
  for (const item of dependencyOrder(items)) if (item.requires.some(i => affected.has(i))) affected.add(item.id)
  return affected
}

// A capability describes a set of data types. Multiple arguments with the same type
// are still listed individually in the workflow. Keep the schema strict for saved proposals.
export function normalizeModelPorts(raw: Record<string, unknown>) {
  if (!Array.isArray(raw.items)) return raw
  const copy = structuredClone(raw)
  for (const item of copy.items as typeof raw.items) {
    if (!Array.isArray(item?.capabilities)) continue
    for (const capability of item.capabilities) {
      for (const key of ['inputs', 'outputs']) {
        const ports: unknown = capability?.[key]
        if (!Array.isArray(ports)) continue
        const seen = new Set<string>()
        capability[key] = ports.filter(port => {
          if (!port || typeof port.type !== 'string' || (port.format !== undefined && typeof port.format !== 'string')
            || !Object.keys(port).every(k => k === 'type' || k === 'format')) return true
          const id = JSON.stringify([port.type, port.format])
          if (seen.has(id)) return false
          seen.add(id)
          return true
        })
      }
    }
  }
  return copy
}

// Model shorthand is resolved before schema validation. A reference must identify
// an already checked need owned by this target. Never repair a supplied quote.
export function resolveNeedEvidence(raw: Record<string,unknown>, needs: Need[], passages: readonly Proof[] = []) {
  if (!Array.isArray(raw.items)) return raw
  const copy = structuredClone(raw)
  for (const item of copy.items as typeof raw.items) {
    if (!Array.isArray(item?.functionIds)) continue
    const ids: unknown[] = item.functionIds
    const resolve = (value: unknown, path: string) => {
      if (!value || typeof value !== 'object' || Object.keys(value).length !== 1) return value
      if (Object.hasOwn(value,'passageId')) {
        const index = (value as {passageId: unknown}).passageId
        assert(typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < passages.length && passages[index],
          String(item.id).slice(0,64) + '.' + path + ' 的 passageId 必须是本次材料中已有的整数编号。')
        return {...passages[index]}
      }
      if (!Object.hasOwn(value,'needId')) return value
      const id = (value as {needId: unknown}).needId
      const owner = needs.find(n=>ids.includes(n.id) && (n.id===id || n.parts?.some(part=>part.id===id)))
      const need = owner?.parts?.find(part=>part.id===id) ?? owner
      assert(need, String(item.id).slice(0,64) + '.' + path + ' 的 needId ' + JSON.stringify(id)?.slice(0,80) +
        ' 不属于当前目标。仅可引用本项功能及其原始片段 ' +
        JSON.stringify(needs.filter(n => ids.includes(n.id)).flatMap(n => n.parts?.map(p => p.id) ?? [n.id])) +
        '。若其他引文才能证明该操作，请直接引用对应 sourceRef 和连续原文 quote，不得把其他功能移入本项。')
      return {...need.evidence}
    }
    if (Array.isArray(item.evidence)) {
      const seen=new Set<string>()
      item.evidence=item.evidence.map((value:unknown, index:number) => resolve(value, 'evidence[' + index + ']')).filter((proof:unknown)=>{
        if (!proof || typeof proof!=='object' || Object.keys(proof).length!==2 ||
          !('sourceRef' in proof) || !('quote' in proof) ||
          typeof proof.sourceRef!=='string' || typeof proof.quote!=='string') return true
        const key=JSON.stringify([proof.sourceRef,proof.quote])
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    }
    for (const key of ['capabilities','relations','declarations']) {
      const group = item[key]
      if (!Array.isArray(group)) continue
      for (const [index, c] of group.entries()) if (c && typeof c === 'object' && Object.hasOwn(c,'evidence')) {
        c.evidence = resolve(c.evidence, key + '[' + index + '].evidence')
      }
    }
  }
  return copy
}

export function proposalItems(raw: unknown) {
  if (!validate(raw)) {
    const error = validate.errors?.[0]
    // AJV reports the path of a failed conditional but omits its constant.
    // Return the offending target and the schema's allowed value, never its body.
    const index = /^\/items\/(\d+)(?:\/|$)/.exec(error?.instancePath ?? '')?.[1]
    const list = raw && typeof raw==='object' && 'items' in raw && Array.isArray(raw.items) ? raw.items : []
    const item = index===undefined ? undefined : list[Number(index)]
    const fields = ['id','type','decision'].flatMap(key=>{
      const v=item && typeof item==='object' ? item[key] : null
      return typeof v==='string' && /^[a-z][a-z0-9-]{0,63}$/.test(v) ? [key+'='+v] : []
    })
    const context = fields.length ? '。当前项 '+fields.join('，') : ''
    const constraint = error?.keyword==='const' ? '。该字段必须为 '+JSON.stringify(error.params.allowedValue) :
      error?.keyword==='enum' ? '。可选值 '+JSON.stringify(error.params.allowedValues) : ''
    const tip = error?.instancePath === '' && error.keyword === 'required' && error.params.missingProperty === 'schemaVersion'
      ? '。本轮只提交提案。顶层必须有两个字段 {"schemaVersion":1,"items":[...]}。不要返回上一步的 typeAssessments、choices 或单个目标对象。'
      : error?.keyword === 'additionalProperties'
      ? '。请移除未声明的字段 ' + String(error.params.additionalProperty).slice(0,80) +
        (/^\/items\/\d+$/.test(error.instancePath) ? '。每项只允许 '+JSON.stringify(Object.keys(proposalSchema.$defs.item.properties))+'。不要把输入的评估行写进提案。' : '')
      : error?.instancePath.endsWith('/decision') && item?.type==='mcp'
      ? '。MCP 只能 reuse，须引用已有 catalog 入口。缺少匹配项时删除 MCP 占位项，把缺口写回需要它的调用方，保留其余合法项。'
      : error?.keyword === 'maxItems' && error.params.limit === 0
      ? '。reuse 和 skip 的 relations、declarations、capabilities 必须为 []，省略 requiredResources。用 gaps 说明缺口。仅在新建项填写自身所需的资源和实际调用关系。'
      : error?.keyword === 'maxItems' && error.instancePath.endsWith('/evidence')
      ? '。顶层 evidence 最多 6 条。去掉重复描述，保留本项入口与功能依据，具体调用和能力的证据写在对应字段。'
      : error?.instancePath.match(/\/requiredResources\/\d+\/name$/)
      ? '。资源名只写 1 至 120 个字符的短名称，首字为字母或数字，后续可含空格及 . _ + ( ) -，不能填路径、URL 或解释。先核对环境变量原文，再填写直接配置。'
      : error?.instancePath.includes('/skill/toolRefs')
      ? '。toolRefs 仅填 bin:已选CLI目标ID 或 tool:已选MCP或插件目标ID。item:目标ID 仅用于关系，目录编号或脚本名不能替代工具入口。没有可调用入口请 skip。'
      : error?.instancePath.endsWith('/mechanism/hook')
      ? '。hook 只允许一个挂载点，如 session/event。不要填多个路径、代码或描述。'
      : error?.instancePath.endsWith('/reuseRef')
      ? '。reuseRef 只能引用已登记的 catalog 条目。没有匹配项时不要输出 MCP 占位项，在调用方记录缺口。仓库 bin 入口应设置 type=cli、decision=generate、binRef=该入口、reuseRef=null，并给出仓库证据和 capabilities。'
      : error?.instancePath.endsWith('/capabilities') ? '。新建项至少给出一个有原文证据的 capability，证据不足请 skip 并说明 gaps。' : ''
    assert.fail(validator.errorsText(validate.errors) + context + constraint + tip)
  }
  const items = raw.items
  assert(new Set(items.map(i => i.id)).size === items.length, 'duplicate target ID')
  for (const item of items) readRequiredResources(item.requiredResources)
  for (const item of items) if (item.type === 'skill' && item.decision === 'generate') {
    assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.id),
      'Skill 目标 ID 同时用作安装名，不能包含连续或结尾的连字符。请同步更新对 ' + item.id + ' 的引用。')
  }
  return items
}

// A declaration describes an effect. It cannot provide a callable tool.
// Check both directions, including older reviews that accepted a paper citation
// as a substitute for a binding.
export function workflowBindingGap(item: ProposalItem & {requires?: string[]}) {
  if (!item.skill || item.decision !== 'generate') return
  const refs = item.skill.toolRefs
  if (item.requiredResources?.some(r => r.required) && !refs.some(ref => item.requires?.includes(ref.split(':')[1]!))) {
    return item.id + ' 的必需运行资源缺少已绑定的提供方。资源声明不能替代真实工具入口。'
  }
  for (const {kind, resourceRef} of item.declarations) {
    if (kind === 'external-tool' ? !refs.includes(resourceRef)
        : (kind === 'network-service' || kind === 'subprocess') && !refs.length) {
      return item.id + ' 声明了 ' + kind + '（' + resourceRef +
        '），但没有对应的可调用入口。必须在 toolRefs、external-tool 和关系中绑定实际工具。' +
        '材料只能证明需求。缺少必需工具时保留缺口并 skip，不能删除真实声明、假设已运行或要求用户补交中间结果。'
    }
  }
}

// Planning records what was selected. The review also accounts for what was
// actually produced, without editing the plan covered by the approval digest.
export function deliveryPlan(plan: RoutingPlan, outcomes: readonly Pick<import('../entry-add-auto.js').Outcome, 'id' | 'outcome'>[] = []): RoutingPlan {
  const pending = new Set(plan.pending)
  const unavailable = new Set(outcomes.filter(o => o.outcome !== 'generated' && o.outcome !== 'reuse').map(o => o.id))
  const owners = new Map(plan.typeAssessments?.map(row => [row.functionId, row.primaryId]))
  for (const item of dependencyOrder(plan.items)) {
    if (item.decision !== 'skip' && !workflowBindingGap(item) && !unavailable.has(item.id) &&
        !item.requires.some(id => unavailable.has(id))) continue
    unavailable.add(item.id)
    for (const id of item.functionIds) {
      // An optional supporting target cannot invalidate an independent owner.
      if (item.decision === 'skip' || !owners.get(id) || owners.get(id) === item.id) pending.add(id)
    }
  }
  if (!unavailable.size) return plan
  const typeAssessments = plan.typeAssessments?.map(row => {
    const keepPrimary = !pending.has(row.functionId)
    const support = !keepPrimary && row.primaryId ? [row.primaryId, ...row.supportIds] : row.supportIds
    return {...row, primaryId:keepPrimary ? row.primaryId : null, supportIds:support.filter(id => !unavailable.has(id))}
  })
  return {...plan, pending:[...pending], ...(typeAssessments ? {typeAssessments} : {})}
}

function configMentions(item: ProposalItem, name: string) {
  // Only a validated, whole configRef can participate in a declaration.
  assert(/^[A-Z][A-Z0-9_]{1,127}$/.test(name), 'invalid resource configRef')
  const token=new RegExp('\\b'+name+'\\b')
  return item.declarations.flatMap(d=>d.kind==='environment-ref' && d.resourceRef===d.evidence.sourceRef &&
    /^(paper|repo):/.test(d.evidence.sourceRef) ? d.evidence.quote.split(token).slice(1) : [])
}

// An on/off example alone cannot establish a path, executable or service.
// Other mentions must still be reviewed. Never infer or assign a new key.
export function flagOnlyConfig(item: ProposalItem, name: string) {
  const mentions=configMentions(item,name)
  return mentions.length>0 && mentions.every(s=>/^\s*=\s*(?:"(?:0|1|true|false|on|off)"|'(?:0|1|true|false|on|off)'|(?:0|1|true|false|on|off))(?=$|[\s`,;)])/i.test(s))
}

function unprovenConfigs(item: ProposalItem) {
  return (item.requiredResources ?? []).map(r=>r.configRef).filter(name=>
    !configMentions(item,name).length || flagOnlyConfig(item,name))
}

// A matching word locates a passage for review. It never grants a binding,
// generates a configuration name or supplies a missing declaration.
function configFeedback(items: ProposalItem[], passages: readonly Proof[]) {
  // Repeated resources would crowd other errors out of the feedback budget.
  const refs=new Map<string,{itemIds:string[];passageIds:number[]}>()
  for (const item of items) for (const name of unprovenConfigs(item)) {
    if (!refs.has(name)) refs.set(name,{itemIds:[],passageIds:[]})
    refs.get(name)!.itemIds.push(item.id)
  }
  passages.forEach(({sourceRef,quote},id)=>{
    if (!/^(paper|repo):/.test(sourceRef)) return
    for (const token of new Set(quote.split(/[^A-Za-z0-9_]/))) {
      const hits=refs.get(token)?.passageIds
      if (hits && hits.length<3) hits.push(id)
    }
  })
  return 'requiredResources 缺少可核对的 environment-ref。逐个核对 itemIds 中的入口。原文明确直接读取 configRef 时，' +
    '在该项 declarations 中补齐 kind=environment-ref、resourceRef=引文来源、evidence={passageId}。' +
    '只有开关赋值的引文不能证明资源路径或服务配置。回查实际读取点。普通输入、安装包和由依赖读取的配置不重复声明。不得猜配置名或删掉真实依赖，缺少必需入口时标为 skip 并记录缺口。' +
    'passageIds 只定位同名词，空数组表示片段中未找到该名称。' +
    JSON.stringify([...refs].map(([configRef,info])=>({configRef,...info})))
}

export function makeRoutingPlan(raw: Record<string, unknown> | null, context: RoutingContext, keepUnconfirmed = false,
  planningIssues: NonNullable<RoutingPlan['planningIssues']> = []): RoutingPlan {
  const {candidates, bins, sources, snapshotId, needs} = context
  // Only an exhaustive, validated assessment can exclude a need from the model's proposal.
  // null is the local path when no proposal was requested. Model JSON still requires items.
  const rows = context.typeAssessments && readTypeAssessments({typeAssessments:context.typeAssessments},context)
  const deferred = new Set(rows?.filter(row=>!hasAssessedChoice(row)).map(row=>row.functionId))
  assert(raw !== null || needs.length > 0 && deferred.size === needs.length, '有可选入口或评估不完整，不能省略组合规划')
  for (const issue of planningIssues) {
    assert(rows?.some(r=>r.functionId===issue.functionId) && !deferred.has(issue.functionId), 'invalid isolated function ' + issue.functionId)
    deferred.add(issue.functionId)
  }
  const entries = raw === null ? [] : structuredClone(proposalItems(raw))
  const spans = new Map<string, EvidenceSpan>()
  const record = (span: EvidenceSpan) => spans.set([span.sourceRef,span.start,span.end].join('/'),span)
  for (const need of needs) for (const part of need.parts ?? [need]) {
    for (const proof of [part.evidence,...part.supplementaryEvidence ?? []]) record(confirmProof({...proof}, sources, part.id))
  }
  const allowed = new Set(needs.filter(n=>!deferred.has(n.id)).map(n=>n.id))
  const assigned = new Set(entries.flatMap(item => item.functionIds))
  const missing = [...allowed].filter(id=>!assigned.has(id))
  const unknown = [...assigned].filter(id => !allowed.has(id))
  assert(!missing.length && !unknown.length, 'functionIds 只能取本次有选项的功能 ID。未分配 ' + JSON.stringify(missing) +
    '，未知 ' + JSON.stringify(unknown) + '。将遗漏的 ID 补进对应项的 functionIds，不能完成的单列 skip。')
  const selected = new Map<string,string>()
  const claim = (ref: string, item: ProposalItem) => {
    const first = selected.get(ref)
    assert(!first, '重复入口 ' + ref + '，目标 ' + first + ' 和 ' + item.id +
      ' 必须合并为一项，保留双方的 functionIds、依据和验收条件。同步更新调用方的引用。')
    selected.set(ref,item.id)
  }
  const byRef = (ref: string) => entries.find(i => 'item:' + i.id === ref || i.reuseRef === ref)
  const items: Target[] = entries.map(i => {
    const ids = i.functionIds
    const expected = needs.filter(n => ids.includes(n.id)).map(n => n.success)
    // The catalog owns the identity of an assessed match. Supplement a paper-only
    // citation with that exact ID, without correcting a wrong catalog citation.
    if (i.reuseRef && i.evidence.length > 0 && i.evidence.length < 6 && i.evidence.every(e => !e.sourceRef.startsWith('catalog:'))) {
      const candidate = candidates.find(c => c.ref === i.reuseRef && c.type === i.type && c.role === i.role)
      if (candidate && candidate.entryId.length >= 12 && candidate.entryId.length <= 1200 &&
        ids.every(id => context.typeAssessments?.find(a => a.functionId === id)?.[i.type].reuseRefs.includes(candidate.ref))) {
        i.evidence.push({sourceRef:candidate.ref, quote:candidate.entryId})
      }
    }
    const proofs = [
      ...i.evidence.map((proof, j) => ({proof, path: 'evidence[' + j + ']'})),
      ...(['capabilities','relations','declarations'] as const).flatMap(key =>
        i[key].map(({evidence: proof}, j) => ({proof, path: key + '[' + j + '].evidence'}))),
    ]
    const matches = proofs.map(({proof}) => {
      const match=resolveProof(proof,sources)
      if (i.mechanism && i.decision==='generate' && match?.sourceRef.startsWith('repo:') &&
          !repoCitationFile(context.repoFiles?.get(match.sourceRef),match.quote)) return
      return match
    })
    const missingProof = proofs.find((_, j) => !matches[j])
    const evidenceGap = missingProof ? '原文引文无法核对 ' + i.id + '.' + missingProof.path + ' ' + missingProof.proof.sourceRef +
      (missingProof.proof.sourceRef.startsWith('paper:') ?
        '。若依据与功能相同，可用 {"needId":"功能ID"}，可选 ' + JSON.stringify(ids) + '。否则逐字复制一段连续原文。' :
        i.mechanism && missingProof.proof.sourceRef.startsWith('repo:') ?
        '。请从同一提交中一个可唯一定位的文件内逐字引用，保留上下文以区分同文。不要引用路径、网址或跨文件拼接的文字。' :
        '。请从对应来源逐字复制一段连续原文，不能用论文引文替代。')
      : i.mechanism && !knownHook(i.mechanism.hook) ? '没有可核对的 DSH 挂载点'
      : i.mechanism && i.mechanism.negativeControl.trim() === i.mechanism.observableEffect.trim() ? '缺少独立的反例' : undefined
    const skip = (reason:string):Target => ({...i, decision:'skip', reason, evidence:[], skill:null, mechanism:null,
      binRef:null, reuseRef:null, capabilities:[], relations:[], declarations:[], requiredResources:[], gaps:[reason], functionIds:ids, requires:[], expected})
    // If the last proposal cannot substantiate a binding, withhold the entire
    // generated target. Never silently erase a call, declaration or dependency.
    const unverified = (reason:string) => {
      if (keepUnconfirmed && i.decision==='generate') return skip(reason)
      assert.fail(reason)
    }
    if (keepUnconfirmed && evidenceGap && i.decision !== 'reuse') return skip(evidenceGap)
    proofs.forEach(({proof}, index) => {
      const match = matches[index]
      assert(match, evidenceGap)
      proof.quote = match.quote
      record(match)
    })
    if (i.reuseRef) {
      const c = candidates.find(c => c.ref === i.reuseRef)
      assert(c && c.type === i.type && c.role === i.role && i.evidence.some(e => e.sourceRef === c.ref), 'unverified catalog binding ' + i.id)
      const named = candidates.filter(other => needs.some(n => ids.includes(n.id) && n.constraints.includes(other.entryId)))
      assert(!named.length || named.some(other => other.entryId === c.entryId), 'explicit entry constraint mismatch ' + i.id)
      claim(c.entryId,i)
    } else if (i.decision === 'generate') {
      assert(i.evidence.some(e => /^(paper|repo):/.test(e.sourceRef)), 'generation requires primary material ' + i.id)
    }
    if (i.binRef) {
      const bin = bins.find(b => b.ref === i.binRef)
      assert(bin, i.id + '.binRef 未核实 ' + i.binRef + '。仅从该功能的 choices 选择已核实的命令。')
      if (!i.evidence.some(e => e.sourceRef === bin.sourceRef)) return unverified(i.id + '.evidence 缺少 ' + i.binRef +
        ' 所属的 ' + bin.sourceRef + ' 引文。核对入口 ' + bin.command.bin +
        '，引用该仓库的 passageId 或连续原文。只有论文 needId 无法核实命令。')
      claim(i.binRef,i)
    }
    if (i.mechanism) {
      assert(knownHook(i.mechanism.hook), 'unknown DSH hook ' + i.mechanism.hook)
      parseEntryHarness({role: i.role, replaces: i.mechanism.replaces})
      assert(i.mechanism.negativeControl.trim() !== i.mechanism.observableEffect.trim(), 'missing distinct negative control')
    }
    const seen = new Set<string>(), requires: string[] = []
    for (const r of i.relations) {
      const dep = byRef(r.targetRef)
      assert(dep !== i, i.id + ' 不能依赖自身。删除指向自身的 ' + r.targetRef +
        ' 关系，内部操作写进本项步骤。' + (entries.length===1 ? '本次只有一个目标，relations 填 []。' :
          '只引用已选中的实际提供方，可引用 '+JSON.stringify(entries.filter(e=>e!==i&&e.decision!=='skip').map(e=>'item:'+e.id))))
      assert(dep && !seen.has(dep.id), 'unknown, duplicate or self dependency ' + r.targetRef + '。' + i.id +
        ' 只能关联同批的其他组件，每个目标至多一次。可引用 ' + JSON.stringify(entries.filter(e=>e!==i&&!seen.has(e.id)).map(e=>'item:'+e.id)))
      seen.add(dep.id)
      if (r.type === 'requires') requires.push(dep.id)
    }
    const tools = entries.filter(t => t.id !== i.id && t.decision !== 'skip' && t.type !== 'skill')
      .map(t => (t.type==='cli' ? 'bin:' : 'tool:') + t.id)
    const resources = new Set([...sources.keys(), ...bins.map(b => b.ref), ...entries.flatMap(t => [
      'item:' + t.id, ...(t.type === 'cli' ? ['bin:' + t.id] : t.type === 'mcp' || t.type === 'dsh-plugin' ? ['tool:' + t.id] : []),
    ]), ...(i.mechanism ? ['hook:' + i.mechanism.hook] : [])])
    const missingConfigs=unprovenConfigs(i)
    if (missingConfigs.length) return unverified(keepUnconfirmed
      ? i.id + ' 的 requiredResources 缺少能核对 ' + missingConfigs.join('、') + ' 的 environment-ref 原文声明。'
      : configFeedback(entries,context.passages ?? []))
    for (const d of i.declarations) if (!resources.has(d.resourceRef)) {
      if (d.kind === 'external-tool') return unverified('unknown resource ' + d.resourceRef + '。' + i.id +
        ' 的 external-tool 不能指向 Skill 或未选目标。只能绑定可调用的 ' + JSON.stringify(tools) +
        '，同步核对 toolRefs 和 item: 关系。没有满足要求的入口时，将依赖该调用的功能标为 skip。')
      return unverified('unknown resource ' + d.resourceRef + '。' + i.id +
        ' 的 ' + d.kind + ' 应引用证明该行为的材料或实际目标，不能填服务名称。可选 ' +
        JSON.stringify([...resources].filter(ref=>!ref.startsWith('catalog:') || entries.some(t=>t.reuseRef===ref))))
    }
    for (const ref of i.skill?.toolRefs ?? []) {
      const target = byRef('item:' + ref.slice(ref.indexOf(':') + 1))
      if (!target || !seen.has(target.id) || !tools.includes(ref)) {
        return unverified('missing tool relation ' + ref + '。' + i.id + ' 不能调用自身、Skill 或未选定的候选。仅可绑定 ' +
          JSON.stringify(tools) + ' 中有可见入口且存在 item:目标id 关系的项。内部步骤不填 toolRefs。必需外部能力缺失时请 skip。')
      }
      if (!i.declarations.some(d => d.kind === 'external-tool' && d.resourceRef === ref))
        return unverified('missing tool declaration ' + ref + '。请在 ' + i.id + ' 的 declarations 中加入匹配的 external-tool 与直接引文。')
    }
    const gap = workflowBindingGap({...i, requires})
    if (gap) return unverified(gap)
    if (i.skill) for (const dep of requires) {
      const dependency = entries.find(t => t.id === dep)!
      const ref = (dependency.type === 'cli' ? 'bin:' : 'tool:') + dep
      if (['cli','mcp'].includes(dependency.type) && !i.skill.toolRefs.includes(ref))
        return unverified('missing binding ' + dep + '。' + i.id + ' 缺少 ' + ref + ' 及对应 external-tool 声明。')
    }
    return {...i, functionIds: ids, requires, expected}
  })
  dependencyOrder(items)
  const pending = needs.filter(n => deferred.has(n.id) || items.some(t => t.decision === 'skip' && t.functionIds.includes(n.id))).map(n => n.id)
  const sourceDigests = Object.fromEntries([...sources].map(([ref, data]) => [ref, snapshotDigest(data)]))
  return {schemaVersion: 1, needs, items, candidates, bins, snapshotId, sourceDigests, evidenceSpans: [...spans.values()], pending,
    ...(planningIssues.length ? {planningIssues} : {})}
}

// LOCKED: false
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {Ajv2020} from 'ajv/dist/2020.js'
import {assessmentRules, section} from './planning-prompts.js'
import type {ProposalItem, RoutingContext, Target} from './routing.js'

const types = ['cli', 'mcp', 'skill', 'dsh-plugin'] as const
type Option = {reuseRefs: string[]; newRefs: string[]; reason: string}
export type TypeAssessment = {functionId: string} & Record<ProposalItem['type'], Option>
export type AssignedTypes = TypeAssessment & {primaryId: string | null; supportIds: string[]}

const schema = JSON.parse(readFileSync(new URL('../../../../docs/schemas/component-type-assessment.schema.json', import.meta.url), 'utf8'))
const ajv = new Ajv2020({strictTypes: false, ownProperties: true})
const validate = ajv.compile<{typeAssessments: TypeAssessment[]}>(schema)

function availableRefs(type: ProposalItem['type'], candidates: RoutingContext['candidates']) {
  return candidates.filter(c => c.type === type && (type !== 'mcp' || c.tool) && (type !== 'cli' || c.bin)).map(c => c.ref)
}

export function assessmentPrompt({needs, candidates, bins}: RoutingContext, materials: unknown = [], request: unknown = {}) {
  const references = Object.fromEntries(types.map(type => [type, availableRefs(type,candidates)]))
  // A grouped part is evidence here, never a second row to assess.
  const functions = needs.map(({parts, ...need}) => ({
    ...need, supplementaryEvidence:[...(need.supplementaryEvidence ?? []),
      ...(parts ?? []).slice(1).flatMap(part=>[part.evidence,...(part.supplementaryEvidence ?? [])])]
  }))
  const functionIds = functions.map(n=>n.id)
  const visible = candidates.map(c=>({...c,matches:c.matches.filter(id=>functionIds.includes(id))}))
  return [section('request',request), section('materials',{materials}), section('needs',{functionIds,needs:functions}),
    section('catalog_candidates',{candidates:visible, availableCatalogRefs:references}),
    section('repo_bins',{bins, availableBinRefs:bins.map(b=>b.ref)}), assessmentRules,
    '只为以下 ' + functionIds.length + ' 个功能各填一行，按顺序原样复制 functionId ' + JSON.stringify(functionIds)].join('\n\n')
}

export function readTypeAssessments(raw: unknown, {needs, candidates, bins}: RoutingContext): TypeAssessment[] {
  if (!validate(raw)) {
    const location = validate.errors?.[0]?.instancePath ?? ''
    const hint = /\/cli\/(newRefs|reuseRefs)(?:\/|$)/.test(location)
      ? '仓库命令要新建本地入口。所有行的 cli.newRefs 只能选 ' + JSON.stringify(bins.map(b=>b.ref)) +
        '，cli.reuseRefs 只能选已登记的 ' + JSON.stringify(availableRefs('cli',candidates)) +
        '。检查所有行，移除放错的引用，仅在功能匹配时填入对应字段，其余填 []。'
      : location.includes('/mcp/newRefs') ? 'MCP 仅允许复用已有可见工具，所有 mcp.newRefs 固定为 []。'
      : location.includes('/skill/newRefs') ? 'skill.newRefs 只能是 [] 或 ["workflow"]。'
      : location.includes('/dsh-plugin/newRefs') ? 'dsh-plugin.newRefs 仅允许 orchestration、contextMemory、permissions、evaluationFeedback，有真实干预依据才填。'
      : '四栏分别是 {newRefs:[],reuseRefs:[],reason:说明} 对象。'
    assert.fail(ajv.errorsText(validate.errors) + '。' + hint)
  }
  const rows = new Map(raw.typeAssessments.map(row => [row.functionId, row]))
  const expected = new Set(needs.map(n=>n.id))
  const missing = [...expected].filter(id=>!rows.has(id))
  const unknown = [...rows.keys()].filter(id=>!expected.has(id))
  const duplicates = [...rows.keys()].filter(id=>raw.typeAssessments.filter(r=>r.functionId===id).length>1)
  assert(!missing.length && !unknown.length && !duplicates.length,
    'typeAssessments 必须逐一覆盖功能。缺少功能 ' + JSON.stringify(missing) + '，未知 ' + JSON.stringify(unknown) + '，重复 ' + JSON.stringify(duplicates) + '。只保留 ' + JSON.stringify([...expected]))
  return needs.map(({id}) => {
    const row = rows.get(id)
    assert(row, 'typeAssessments 缺少功能 ' + id)
    for (const type of types) {
      for (const ref of [...row[type].reuseRefs, ...row[type].newRefs]) {
        if (ref.startsWith('catalog:')) {
          const available = availableRefs(type,candidates)
          assert(available.includes(ref),
            id + ' 缺少匹配的可用目录入口 ' + type + ' ' + ref +
            '。仅可选 ' + JSON.stringify(available) + '，无匹配填 []。')
        } else if (type === 'cli') {
          assert(bins.some(b => b.ref === ref), id + ' 不存在命令入口 ' + ref + '。只能从 ' + JSON.stringify(bins.map(b=>b.ref)) + ' 选择，无入口填 []。')
        }
      }
    }
    return row
  })
}

// Repository commands already exist upstream. Their local entry still has to be generated.
export function planChoices(rows: TypeAssessment[], {bins,candidates}: RoutingContext) {
  return rows.map(row => ({
    functionId: row.functionId,
    choices: types.flatMap(type => [
      ...row[type].reuseRefs.map(reuseRef => ({type, decision:'reuse', reuseRef, binRef:null,
        role:candidates.find(c => c.ref === reuseRef)?.role ?? null, sourceRef:reuseRef})),
      ...row[type].newRefs.map(ref => ({type, decision:'generate', reuseRef:null,
        binRef:type === 'cli' ? ref : null, role:type === 'dsh-plugin' ? ref : null,
        ...(type === 'cli' ? {sourceRef:bins.find(b => b.ref === ref)?.sourceRef} : {})})),
    ]),
  }))
}

// Absence of an eligible choice is known before the model writes a proposal.
export function choiceCoverage(choices: ReturnType<typeof planChoices>) {
  return {targetFunctionIds:choices.map(row=>row.functionId),
    skipOnly:choices.filter(row=>!row.choices.length).map(row=>row.functionId)}
}

function selectedRef(item: Target) {
  if (item.decision === 'reuse') return item.reuseRef
  if (item.type === 'cli') return item.binRef
  if (item.type === 'dsh-plugin') return item.role
  return item.type === 'skill' ? 'workflow' : null
}

// For a shared function only one target delivers the result. Every other target
// participates via a declared relationship. A different output gets its own need.
export function assignTypes(rows: TypeAssessment[], items: Target[]): AssignedTypes[] {
  return rows.map(row => {
    const {functionId} = row
    const active = items.filter(t => t.decision !== 'skip' && t.functionIds.includes(functionId))
    if (!active.length) return {...row, primaryId:null, supportIds:[]}
    const refs = new Set<string>(), reasons = new Set<string>()
    const edges = new Map<string, string[]>(), support = new Set<string>()
    for (const item of active) {
      const ref = selectedRef(item)
      const allowed = item.decision === 'reuse' ? row[item.type].reuseRefs : row[item.type].newRefs
      assert(ref && allowed.includes(ref),
        functionId + ' 未评估通过 ' + item.type + ' ' + ref + '，仅可选 ' + JSON.stringify(allowed) + '。无合适引用请 skip。')
      const reason = item.reason.trim().toLowerCase().replace(/\s+/g, ' ')
      assert(!refs.has(ref) && !reasons.has(reason), functionId + ' 同一功能重复使用入口或职责，请合并重复项，分别说明独立贡献')
      refs.add(ref); reasons.add(reason)
      const deps: string[] = []
      for (const relation of item.relations) {
        const other = active.find(t => 'item:' + t.id === relation.targetRef || t.reuseRef === relation.targetRef)
        if (other) {deps.push(other.id); support.add(other.id)}
      }
      edges.set(item.id, deps)
    }
    if (items.some(t=>t.decision==='skip' && t.functionIds.includes(functionId))) {
      return {...row,primaryId:null,supportIds:active.map(t=>t.id)}
    }
    const primary = active.filter(t => !support.has(t.id))
    assert(primary.length === 1, functionId + ' 需要唯一主项。合并重复实现，互补项通过真实的 requires 或 uses 关联。')
    const reached = new Set<string>()
    const visit = (id: string) => {
      if (reached.has(id)) return
      reached.add(id)
      edges.get(id)!.forEach(visit)
    }
    visit(primary[0]!.id)
    assert(reached.size === active.length, functionId + ' 存在与主项无关的支持项')
    return {...row, primaryId:primary[0]!.id, supportIds:active.filter(t => support.has(t.id)).map(t => t.id)}
  })
}

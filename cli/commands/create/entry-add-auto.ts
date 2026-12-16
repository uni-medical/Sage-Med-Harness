// LOCKED: false
import assert from 'node:assert/strict'
import {intakeHash} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {mergeResources, resourceFields, type RequiredResource} from '../../core/catalog/required-resources.js'
import {userEntryId} from '../../core/catalog/user-inventory.js'
import {installationDiagnostic} from './user-entry-install-check.js'
import {paperMaterialSource, pinnedCliReport, researchSinglePlugin, type PaperInput} from './entry-add-paper.js'
import {loadEntryAddDraft, type EntryAddDraft} from './entry-add-draft.js'
import {affectedTargets, deliveryPlan, dependencyOrder, type RoutingPlan, type Target} from './paper2plugin/routing.js'
import {hasAssessedChoice, types} from './paper2plugin/assess-types.js'
import {observeDraftTool} from './paper2plugin/joint.js'
import {planTargets} from './paper2plugin/plan.js'
import {catalogResources, routeSources} from './paper2plugin/route-sources.js'
import {createRouteSkill, MissingSkillExecution, type Binding} from './paper2plugin/route-skill.js'

export interface File {filename: string; content: string}
export interface AutoEntry {
  requiredResources?: RequiredResource[]
  stable_id: string; name: string; type: string; description: string; harness?: {role: string}; route?: string
}
export interface Outcome {
  requiredResources?: RequiredResource[]
  id: string; outcome: 'generated' | 'failed' | 'blocked' | 'reuse' | 'skip'
  entryId?: string; version?: string; bin?: string; tool?: string; reason?: string; precheckWarning?: string
  files?: Array<{preview: string; filename: string; sha256: string}>
  skillReview?: import('./paper2plugin/route-skill.js').SkillReview
  bindings?: Binding[]; review?: ReturnType<typeof securityReview>
}
export interface AutoReceipt {schemaVersion: 1; routingPlan: RoutingPlan; outcomes: Outcome[]; entries: AutoEntry[]; missing: string[]}

export function autoReceipt(draft: EntryAddDraft) {
  if (draft.paper?.targetType !== 'auto' || !draft.receipt) return
  const receipt = draft.receipt as AutoReceipt
  assert(receipt.schemaVersion === 1 && receipt.routingPlan?.schemaVersion === 1, 'unsupported automatic draft schema')
  const ids = new Set(receipt.routingPlan.items.map(i => i.id))
  assert(ids.size === receipt.routingPlan.items.length && ids.size === receipt.outcomes.length &&
    receipt.outcomes.every(o => ids.delete(o.id)), 'invalid automatic draft outcomes')
  return receipt
}

// No component was proposed for these functions, so they have no target or outcome.
export function unassignedNeeds(plan: RoutingPlan) {
  const assigned = new Set(plan.items.flatMap(t=>t.functionIds))
  const absent = (plan.typeAssessments ?? []).filter(row=>!assigned.has(row.functionId) && !hasAssessedChoice(row))
    .map(row=>({id:row.functionId,reason:types.map(type=>type+' '+row[type].reason).join('，')}))
  return [...(plan.planningIssues ?? []).map(issue=>({id:issue.functionId,reason:issue.reason})),...absent]
}

export function generationProgress(receipt: AutoReceipt) {
  const {outcomes, routingPlan} = receipt
  const planned = routingPlan.items.filter(i => i.decision === 'generate').length
  const count = (state: Outcome['outcome']) => outcomes.filter(o => o.outcome === state).length
  return {planned, generated: count('generated'), warnings: outcomes.filter(o => o.precheckWarning).length,
    failed: count('failed'), blocked: count('blocked'), reused: count('reuse'), skipped: count('skip'), pending: deliveryPlan(routingPlan, outcomes).pending.length}
}

function securityReview(item: Target, plan: RoutingPlan, outcome: Outcome, dependencies: Outcome[]) {
  return {schemaVersion: 1, subject: {itemId: item.id, contentSha256: snapshotDigest(outcome.files),
    sourceSnapshotSha256: snapshotDigest(plan.sourceDigests), dependenciesSha256: snapshotDigest({relations: item.relations, ...resourceFields(outcome.requiredResources),
      bindings: outcome.bindings, dependencies: dependencies.map(d => [d.entryId, d.version])}), declarationsSha256: snapshotDigest(item.declarations)},
    status: 'not-assessed', reviewerRef: null, reviewedAt: null, policySha256: null, evidenceSha256: [],
    unresolved: item.gaps, reason: '仅记录提案与制品摘要，等待独立审查。'}
}

export function targetFiles(draft: EntryAddDraft, outcome: Outcome): File[] {
  assert(Array.isArray(draft.input), 'missing target materials')
  const inputs = draft.input as File[]
  return (outcome.files ?? []).map(({preview, filename, sha256}) => {
    const file = inputs.find(f => f.filename === preview)
    assert(preview === outcome.id + '.' + filename && file && intakeHash(file.content) === sha256, 'target files changed ' + outcome.id)
    return {filename, content: file.content}
  })
}

export function generatedEntry(receipt: AutoReceipt, outcome: Outcome) {
  const row = receipt.entries.find(e => userEntryId(e.type, e.stable_id) === outcome.entryId)
  assert(row && row.type === receipt.routingPlan.items.find(i => i.id === outcome.id)?.type, 'missing generated Entry ' + outcome.id)
  return row
}
function bindTools(item: Target, outcomes: Outcome[]): Binding[] {
  return (item.skill?.toolRefs ?? []).flatMap(ref => {
    const id = ref.slice(ref.indexOf(':') + 1)
    const dep = outcomes.find(o => o.id === id)
    if (!item.requires.includes(id) && (!dep?.entryId || !dep.version || !dep.bin && !dep.tool)) return []
    assert(dep?.entryId && dep.version && (ref.startsWith('bin:') ? dep.bin : dep.tool), '缺少可核对的调用接口 ' + ref)
    return {ref, entryId: dep.entryId, version: dep.version, required: item.requires.includes(id),
      ...(dep.bin ? {tool: 'bash', bin: dep.bin} : {tool: dep.tool!})}
  })
}

async function produce(item: Target, plan: RoutingPlan, draft: EntryAddDraft, input: PaperInput, bindings: Binding[]) {
  const linked = new Set([...item.requires,...bindings.map(b=>b.ref.slice(b.ref.indexOf(':')+1))])
  const peers = plan.items.filter(t => linked.has(t.id) && t.decision !== 'skip')
    .map(t => ({id:t.id, type:t.type, reason:t.reason, outputs:t.capabilities.map(c => c.outputs), expected:t.expected}))
  if (item.skill) {
    const unavailable = item.skill.toolRefs.filter(ref => !bindings.some(b => b.ref === ref))
    const effective = unavailable.length ? {...item, skill: {...item.skill, toolRefs: bindings.map(b => b.ref)},
      gaps: [...item.gaps, '可选接口未绑定，不得调用 ' + unavailable.join(', ')]} : item
    return createRouteSkill(effective, bindings, {query:draft.query, feedback:draft.feedback, peers,
      needs: plan.needs.filter(n => item.functionIds.includes(n.id)), sources: routeSources(input).sources})
  }
  if (item.binRef) {
    const bin = plan.bins.find(b => b.ref === item.binRef)!
    const probe = routeSources(input).probes[bin.probeIndex]!
    const source = bin.command.paths.map(p => probe.samples[p]).find(Boolean)
    assert(source, '无法核对命令入口源码 ' + bin.command.paths.join(', '))
    const other = plan.bins.filter(b => b.probeIndex === bin.probeIndex && b.command.bin === bin.command.bin)
    assert(other.length === 1, '同名入口对应多个包，需先确定安装方式 ' + bin.command.bin)
    const existing = plan.candidates.find(c => c.type === 'cli' && c.repository.toLowerCase() === probe.repository.toLowerCase() &&
      c.version === probe.revision && !probe.subdirectory && c.bin === bin.command.bin)
    assert(!existing, '此版本的命令已存在，请复核并复用 ' + existing?.entryId)
    const report = pinnedCliReport({...draft, query: item.reason}, input, probe, bin.command, item.requiredResources)
    return {files: report.input, entry: report.receipt.entries[0]!, bin: bin.command.bin}
  }
  assert(item.mechanism && item.role, 'missing mechanism')
  const result = await researchSinglePlugin(draft, {materials: input.materials, generatePlugin: true,
    harness: {role: item.role, replaces: item.mechanism.replaces}}, true, {targetSpec:item, bindings, peers})
  const files = result.input
  const entry = result.receipt.entries[0]!
  assert(entry.type === 'dsh-plugin', 'unexpected reuse in generator')
  return {files, entry}
}

export async function researchAuto(draft: EntryAddDraft, input: PaperInput) {
  const parent = draft.parentDraftId ? await loadEntryAddDraft(draft.parentDraftId) : undefined
  const previous = parent && autoReceipt(parent)
  const routingPlan = await planTargets(draft, input, previous?.routingPlan)
  const affected = input.reviseTarget ? affectedTargets(routingPlan.items, input.reviseTarget) : undefined
  const references: Outcome[] = routingPlan.items.flatMap(t => {
    const c = routingPlan.candidates.find(c => c.ref === t.reuseRef)
    return c ? [{id: t.id, entryId: c.entryId, version: c.version, outcome: 'reuse' as const, ...resourceFields(catalogResources(c)), ...(c.bin ? {bin: c.bin} : {}), ...(c.tool ? {tool: c.tool} : {})}] : []
  })
  const outcomes: Outcome[] = [], entries: AutoEntry[] = [], previews: File[] = []
  const receipt: AutoReceipt = {schemaVersion: 1, routingPlan, outcomes, entries, missing: []}
  const preview = (id: string, files: File[]) => files.map(file => {
    const name = id + '.' + file.filename
    previews.push({...file, filename: name})
    return {preview: name, filename: file.filename, sha256: intakeHash(file.content)}
  })
  for (const item of dependencyOrder(routingPlan.items)) {
    const id = item.id
    const prior = previous?.outcomes.find(o => o.id === id)
    if (parent && previous && prior && affected && !affected.has(id)) {
      if (prior.outcome === 'generated') {
        entries.push(generatedEntry(previous, prior))
        preview(id, targetFiles(parent, prior))
      }
      outcomes.push(prior)
      continue
    }
    if (item.decision === 'skip') {outcomes.push({id, outcome: 'skip', reason: item.reason}); continue}
    if (item.decision === 'reuse') {outcomes.push(references.find(o => o.id === id)!); continue}
    const dependencies = item.requires.map(key => outcomes.find(o => o.id === key)!)
    let bindings: Binding[]
    try {
      const missing = dependencies.filter(d => !d.entryId)
      assert(!missing.length, '缺少必需依赖 ' + missing.map(d => d.id).join(', '))
      bindings = bindTools(item, [...outcomes, ...references])
    } catch (error) {outcomes.push({id, outcome: 'blocked', reason: installationDiagnostic(error)}); continue}
    try {
      const resources = resourceFields(mergeResources(item.requiredResources, ...dependencies.map(d => d.requiredResources)))
      const {files, entry, ...interfaces} = await produce({...item, ...resources}, routingPlan, draft, input, bindings)
      const proof = JSON.parse(files.find(f => f.filename === 'paper.json')!.content)
      const output: Outcome = {id, outcome: 'generated', files: preview(id, files), bindings, ...interfaces, ...resources,
        entryId: userEntryId(entry.type, entry.stable_id), version: snapshotDigest({entry, files}),
        ...(proof.precheckWarning ? {precheckWarning: String(proof.precheckWarning)} : {})}
      if (entry.type === 'dsh-plugin' && routingPlan.items.some(t => t.skill?.toolRefs.includes('tool:' + id))) {
        const artifact = {schemaVersion: 1 as const, entryId: output.entryId!, entryVersion: output.version!,
          files: files.map(f => ({path: f.filename, content: f.content})).sort((a, b) => a.path.localeCompare(b.path))}
        try {output.tool = await observeDraftTool({...artifact, digest: snapshotDigest(artifact)})}
        catch (error) {output.precheckWarning = [output.precheckWarning, installationDiagnostic(error)].filter(Boolean).join('，')}
      }
      output.review = securityReview(item, routingPlan, output, dependencies)
      outcomes.push(output)
      entries.push(entry)
    } catch (error) {
      outcomes.push({id, outcome: error instanceof MissingSkillExecution ? 'blocked' : 'failed', reason: installationDiagnostic(error)})
    }
  }
  const progress = generationProgress(receipt)
  const summary = ['复用 ' + progress.reused, ...(progress.planned ? ['新建 ' + progress.generated + '/' + progress.planned] : []),
    '警告 ' + progress.warnings, '失败 ' + progress.failed, '阻塞 ' + progress.blocked, '跳过 ' + progress.skipped, '待确认 ' + progress.pending].join('，')
  const missing = progress.generated || progress.reused ? [] : [...outcomes,...unassignedNeeds(routingPlan)].map(o => o.id + ' ' + o.reason)
  const sources = [...input.materials.map(m => ({kind: 'paper', title: m.name, url: paperMaterialSource(m)})),
    ...routeSources(input).probes.flatMap(p => p.revision ? [{kind: 'repository', title: p.repo, url: p.repository, revision: p.revision}] : [])]
  return {route: 'auto', summary, missing, sources, receipt, input: [
    {filename: 'routing-plan.json', content: JSON.stringify(routingPlan, null, 2)},
    {filename: 'generation-results.json', content: JSON.stringify(outcomes, null, 2)}, ...previews]}
}

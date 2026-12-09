// LOCKED: false
import assert from 'node:assert/strict'
import {loadSearchSnapshot} from '../search/search-cli.js'
import {addUserEntries} from '../../core/catalog/user-inventory.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'

/** 数据：组合用途、成员和最终确认；算法：冻结当前身份及版本，生成带明确依赖的工作流 Skill，用户确认后才登记。 */
async function prepareComposition(query: string, ids: string[], automaticPlan: {summary: string; actions: string[]}) {
  assert(query.trim() && query.length <= 1200 && !query.includes('\0'), '组合用途需要 1—1200 个字符')
  assert(ids.length >= 1 && ids.length <= 20 && new Set(ids).size === ids.length, '自动组合需要 1—20 个不同的 Entry')
  assert(typeof automaticPlan.summary === 'string' && automaticPlan.summary.trim() && automaticPlan.summary.length <= 8000 && automaticPlan.actions.length === ids.length && automaticPlan.actions.every(action => typeof action === 'string' && action.trim() && action.length <= 4000), '自动组合需要覆盖说明及每步用途')
  const scope = await loadSearchSnapshot(), registry = scope.registry
  assert(registry, '组合需要当前原生与用户 Entry 目录')
  const steps = ids.map((id, index) => {
    const entry = scope.entries.find(row => row.id === id && row.trust === 'formal' && row.searchable && !row.planned)
    const implementation = registry.implementations.find(row => row.id === id)
    assert(entry && implementation, '组合成员不存在、已排除或不可读取：' + id)
    return {step: index + 1, entryId: id, name: entry.name, source: implementation.source, componentId: implementation.componentId,
      userVersion: implementation.userEntry?.version ?? null, contentDigest: snapshotDigest(entry)}
  })
  const composition = {_locked: false, schemaVersion: 1, kind: 'dsh-med-entry-composition', skillManifestVersion: 1, question: query, order: 'listed', steps,
    automaticPlan, inputOutputBinding: 'requires-explicit-task-mapping', execution: 'not-executed'}
  const content = JSON.stringify(composition, null, 2), stableId = 'entry:composition:' + snapshotDigest(composition).slice(0, 32)
  const skill = '---\n# LOCKED: false\nname: composed-entry-' + snapshotDigest(composition).slice(0, 20) + '\ndescription: ' + JSON.stringify('组合工作流：' + query) + '\n---\n\n<!-- LOCKED: false -->\n# ' + query + '\n\n按下列固定映射依次装配成员 Entry；每步的实际参数、输入输出连接及安装资格须在具体任务中核对。不得假定前一步输出自动匹配下一步。\n\n' +
    steps.map(row => row.step + '. ' + row.name + '：`' + row.entryId + '`；组件 `' + row.componentId + '`，来源版本 `' + row.source.revision + '`。' + '\n   用途与数据衔接：' + automaticPlan.actions[row.step - 1]).join('\n') +
    '\n\n本说明是待验证的组合工作流，不授予原成员或新 Entry 额外执行资格。具体数据流以 composition.json 及后续任务合同为准。\n'
  const input = {entries: [{entry: {stable_id: stableId, type: 'skill', name: query.slice(0, 500), description: '组合工作流：' + query,
    source: {}, tags: ['composition', 'workflow'], composition},
    relations: steps.map(row => ({type: 'uses', to: row.entryId, evidence: {source: 'composition.json', content, quote: row.entryId}})),
    materials: [{source: 'composition.json', content}, {source: 'SKILL.md', content: skill}]}]}
  const digest = snapshotDigest(input)
  await scope.assertCurrent()
  await addUserEntries(input, {apply:false,registry})
  return {review:{digest,entry:input.entries[0],composition}}
}

/** 数据：模型选出的真实成员及覆盖说明；算法：冻结当前成员版本，包装为一个待确认 Skill，不登记集合。 */
export async function automaticCompositionReport(query: string, decision: unknown) {
  const plan = decision as {entryIds: string[]; summary: string; actions: string[]}
  assert(plan && Array.isArray(plan.entryIds) && Array.isArray(plan.actions), 'invalid automatic composition')
  const preview = await prepareComposition(query, plan.entryIds, {summary:plan.summary,actions:plan.actions})
  const wrapped = preview.review.entry; assert(wrapped)
  return {route:'existing', summary:plan.summary, sources:[], missing:[], input:wrapped.materials.map(material => ({filename:material.source,content:material.content})), receipt:{...(plan.entryIds.length === 1 ? {reuseEntryIds:plan.entryIds} : {}),entries:[{...wrapped.entry,route:'existing',relations:wrapped.relations,limitations:['组合依据当前能力说明生成；成员安装、输入输出参数和实际任务效果仍需验证。']}],missing:[]}}
}
/** 数据：已冻结的自动组合回执；算法：重新核对成员版本，拒绝采纳已经失效的组合。 */
export async function assertAutomaticCompositionCurrent(query: string, receipt: unknown): Promise<void> {
  const entry = (receipt as {entries?: Array<{stable_id?: string;route?: string;composition?: {steps: Array<{entryId:string}>;automaticPlan?: {summary:string;actions:string[]}}}>})?.entries?.[0]
  if (entry?.route !== 'existing') return
  assert(entry.composition?.automaticPlan, 'automatic composition plan is missing')
  const preview = await prepareComposition(query,entry.composition.steps.map(step=>step.entryId),entry.composition.automaticPlan)
  assert(preview.review.entry && preview.review.entry.entry.stable_id === entry.stable_id, '组合成员已变化；需要根据当前成员重新搜索和审阅')
}

// LOCKED: false
import {userEntryId} from '../../core/catalog/user-inventory.js'
import type {AutoEntry, AutoReceipt} from './entry-add-auto.js'
import type {EntryAddDraft} from './entry-add-draft.js'
import {jointPassed} from './paper2plugin/joint.js'
import {dependencyOrder, workflowBindingGap} from './paper2plugin/routing.js'

export type ComponentStatus = 'draft' | 'candidate' | 'formal' | 'blocked'
export interface Component {
  id: string
  entryId: string
  type: string
  origin: 'generated' | 'reuse'
  status: ComponentStatus
  reason?: string
}

export function componentSummary(components: Component[]) {
  const componentCounts = {draft: 0, candidate: 0, formal: 0, blocked: 0}
  for (const component of components) componentCounts[component.status]++
  return {components, componentCounts, totalCount: components.length, readyCount: componentCounts.formal}
}

// Standalone and multi-role receipts have no routing plan. Registration preserves
// receipt order, and a repair replaces the ID at the same position in lastBuild.
function receiptComponents(draft: EntryAddDraft): Component[] {
  const receipt = draft.receipt as {entries?: (AutoEntry | {entry: AutoEntry})[]; reuseEntryIds?: string[]} | undefined
  const local = draft.localInventory
  const registered = local && 'entryIds' in local ? local.entryIds : undefined
  const ids = draft.lastBuild?.entryIds ?? registered
  const reuse = receipt?.reuseEntryIds ?? []
  const entries = (receipt?.entries ?? []).map(row => 'entry' in row ? row.entry : row)
  const proposed = reuse.length ? reuse : entries.flatMap(entry => {
    const stable = entry.stable_id ?? ('id' in entry && typeof entry.id === 'string' ? entry.id : undefined)
    return stable && entry.type ? [userEntryId(entry.type, stable)] : []
  })
  const actual = ids?.length && ids.length !== proposed.length ? ids : proposed
  return actual.map((original, index) => {
    const entryId = ids?.[index] ?? original
    const entry = entries.length === actual.length ? entries[index] : undefined
    const reused = reuse.includes(original)
    return {id: reused ? original : entry?.harness?.role ?? original, entryId,
      type: reused || !entry?.type ? entryId.split(':')[0]! : entry.type,
      origin: reused ? 'reuse' : 'generated', status: 'draft'}
  })
}

// This projection is read-only. Approval binds the original receipt, including
// failed proposals. Only targets with an artifact or a catalog ID have a lifecycle.
export function componentProgress(draft: EntryAddDraft, auto?: AutoReceipt) {
  const local = draft.localInventory, build = draft.lastBuild
  const inventory = local && 'entryIds' in local ? local : undefined
  const targets = local && 'targets' in local ? local.targets : undefined
  const joint = build?.jointCheck
  const components = new Map<string, Component>()
  const standalone = auto ? [] : receiptComponents(draft)
  const assess = (row: Component, gap?: string): Component => {
    const {id, entryId} = row
    const target = targets?.find(t => t.id === id)
    const check = inventory?.installationChecks?.find(r => r.entryId === entryId)
    const blocked = (reason: string): Component => ({...row, status:'blocked', reason})
    if (gap) return blocked(gap)
    if (!local && !build) return row
    if (joint?.blockedEntryIds.includes(entryId)) return blocked(joint.reason || '联合验收存在冲突')
    if (joint && !jointPassed(joint) && !joint.blockedEntryIds.length &&
        joint.participants.some(p => p.entryId === entryId)) return blocked(joint.reason || '联合验收尚未通过')
    if (local?.status === 'registration-blocked' || !(build?.entryIds ?? inventory?.entryIds)?.includes(entryId)) {
      return blocked(target?.reason || local?.reason || '登记或复用未完成')
    }
    if (check?.check.status === 'configure') return blocked(check.check.reason)
    if (targets && !target?.entryId) return blocked(target?.reason || '未完成该目标的登记')
    if (inventory && 'verificationError' in inventory && inventory.verificationError && !check && !target?.available) {
      return blocked(target?.reason || inventory.verificationError)
    }
    const passed = build ? build.formalEntryIds.includes(entryId) && (!target || target.available)
      : !auto && standalone.length === 1 && (check?.trust === 'formal' && check.check.status === 'passed' ||
        row.origin === 'reuse' && inventory?.reusedEntryIds?.includes(entryId))
    if (passed) return {...row, status:'formal'}
    return {...row, status:'candidate', reason:target?.reason || check?.check.reason || '待通过准入检查'}
  }

  if (auto) {
    for (const item of dependencyOrder(auto.routingPlan.items)) {
      const outcome = auto.outcomes.find(o => o.id === item.id)!
      if (!outcome.entryId || (outcome.outcome !== 'generated' && outcome.outcome !== 'reuse')) continue
      const entryId = targets?.find(t => t.id === item.id)?.entryId ?? outcome.entryId
      const missing = item.requires.find(key => {
        const dep = components.get(key)
        return !dep || dep.status === 'blocked' || dep.status === 'candidate'
      })
      const gap = workflowBindingGap(item) ?? (missing ? '必需依赖尚未通过 ' + missing : undefined)
      components.set(item.id, assess({id:item.id, entryId, type:item.type, origin:outcome.outcome, status:'draft'}, gap))
    }
  } else {
    for (const row of standalone) components.set(row.entryId, assess(row))
  }
  const rows = [...components.values()]
  const ids = (status: ComponentStatus) => rows.filter(r => r.status === status).map(r => r.entryId)
  const formalEntryIds = ids('formal')
  return {...componentSummary(rows), formalEntryIds, usableEntryIds: formalEntryIds,
    candidateEntryIds: ids('candidate'), blockedEntryIds: ids('blocked')}
}

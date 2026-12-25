// LOCKED: false
import type {EntryTrust} from '../../core/catalog/entry-index.js'
import {resourceFields, resourceHint, withServiceRefs, type RequiredResource} from '../../core/catalog/required-resources.js'
import {userEntryId} from '../../core/catalog/user-inventory.js'
import type {AutoEntry, AutoReceipt} from './entry-add-auto.js'
import type {EntryAddDraft} from './entry-add-draft.js'
import {pythonStartupCondition, type PythonStartupCondition} from './python-startup.js'
import {jointPassed, type JointCheck} from './paper2plugin/joint.js'
import {dependencyOrder, workflowBindingGap} from './paper2plugin/routing.js'

interface ComponentRef {
  id: string
  entryId: string
  type: string
  origin: 'generated' | 'reuse'
  requiredResources?: RequiredResource[]
}

export interface Component extends ComponentRef {
  status: EntryTrust
  reason?: string
  revisionTarget?: string
  pendingDependencies?: string[]
  pendingRootDependencies?: string[]
  missingResources?: string[]
  missingPythonModules?: string[]
  missingPythonDistribution?: string
  pythonStartupConfigRefs?: string[]
  pythonStartupAnyOf?: true
  pythonSourceReview?: true
  pythonStartupFile?: string
  pythonStartupCondition?: PythonStartupCondition
  pythonCheck?: import('./python-checks.js').PythonCheck
}

// Follow only unverified mandatory edges. An absent binding is a gap in its
// own right: never substitute a different Entry just because its name matches.
export function withDependencyRoots<T extends {entryId:string;pendingDependencies?:string[]}>(rows:T[]):Array<T & {pendingRootDependencies?:string[]}> {
  const edges=new Map(rows.map(r=>[r.entryId,r.pendingDependencies]))
  return rows.map(row=>{
    if (!row.pendingDependencies?.length) return row
    const todo=[...row.pendingDependencies], roots:string[]=[], seen=new Set([row.entryId])
    while (todo.length) {
      const id=todo.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      const upstream=edges.get(id)
      if (!upstream?.length) roots.push(id)
      else for (const next of upstream) if (!seen.has(next)) todo.push(next)
    }
    // A source batch can include cycles across drafts. Keep the direct
    // dependencies visible even if that graph has no resolvable leaf.
    return roots.length ? {...row,pendingRootDependencies:roots.sort()} : row
  })
}

// Rank *rechecks*, never promotions. Walk the actual pending graph. A
// missing version or cyclic branch cannot be satisfied by a single root.
interface Pending {
  entryId:string
  pendingDependencies?:string[]
  nextAction?:string
  revisionTarget?:string
  missingResources?:string[]
}
export function dependencyRecovery(rows:Pending[]) {
  const byId=new Map<string,Pending>()
  const ambiguous=new Set<string>()
  for (const row of rows) {
    if (byId.has(row.entryId)) ambiguous.add(row.entryId)
    byId.set(row.entryId,row)
  }
  const callers=new Map<string,Set<string>>()
  for (const row of rows) for (const dep of row.pendingDependencies ?? []) {
    if (!callers.has(dep)) callers.set(dep,new Set())
    callers.get(dep)!.add(row.entryId)
  }
  const priorities:{entryId:string;recheck:string[]}[]=[]
  for (const [entryId,row] of byId) {
    if (ambiguous.has(entryId) || row.pendingDependencies?.length || !callers.has(entryId)) continue
    const chain=[entryId], seen=new Set(chain)
    for (const id of chain) for (const target of callers.get(id) ?? []) {
      const child=byId.get(target)!
      if (seen.has(target) || ambiguous.has(target) || child.revisionTarget || child.missingResources?.length ||
          child.nextAction && child.nextAction!=='verify-upstream' ||
          !child.pendingDependencies?.every(dep=>seen.has(dep))) continue
      seen.add(target)
      chain.push(target)
    }
    if (chain.length>1) priorities.push({entryId,recheck:chain.slice(1)})
  }
  return priorities.sort((a,b)=>b.recheck.length-a.recheck.length || (a.entryId<b.entryId?-1:1))
}

export function componentSummary(components: Component[]) {
  const componentCounts: Record<EntryTrust, number> = {candidate: 0, formal: 0}
  for (const component of components) componentCounts[component.status]++
  const recovery=dependencyRecovery(components.filter(c=>c.status==='candidate'))
  return {components, componentCounts, totalCount: components.length, readyCount: componentCounts.formal,
    ...(recovery.length?{dependencyRecovery:recovery}:{})}
}

// Only completed attempts have an endpoint. Planning and generation failures
// share the empty result. Their evidence determines which step to retry.
export function creationEndpoint(result: {
  totalCount: number
  readyCount: number
  ready: boolean
  admissionStopped: boolean
}) {
  if (!result.totalCount) return {code:'E01', label:'未产出组件'} as const
  if (result.ready) return {code:'E04', label:'完整交付'} as const
  if (result.readyCount) return {code:'E03', label:'部分交付'} as const
  if (result.admissionStopped) return {code:'E02', label:'全部候选'} as const
  return null
}

// Standalone and multi-role receipts have no routing plan. Registration preserves
// receipt order, and a repair replaces the ID at the same position in lastBuild.
function receiptComponents(draft: EntryAddDraft): ComponentRef[] {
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
      ...resourceFields(entry?.requiredResources), origin: reused ? 'reuse' : 'generated'}
  })
}

// A completed tool probe can be scoped to its callers. An interrupted probe
// leaves all participants waiting. Conflicts have their own revision evidence.
function jointFailure(joint: JointCheck | undefined, entryId: string) {
  if (!joint || jointPassed(joint) || joint.conflicts?.length) return
  if (joint.registeredTools) {
    const missing = joint.bindings?.filter(b => b.required && !b.hostVisible) ?? []
    if (missing.length) {
      const tools = missing.filter(b => b.owner === entryId).map(b => b.tool)
      return tools.length ? '临时 DSH Profile 缺少必需工具 ' + tools.join(', ') : undefined
    }
  }
  if (joint.participants.some(p => p.entryId === entryId)) return joint.reason || '联合验收尚未通过'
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
  const assess = (row: Omit<Component,'status'>, gap?: string, requires: string[] = []): Component => {
    const {id, entryId} = row
    if (local || build) {
      const pending=requires.flatMap(key=>{
        const parent=components.get(key)
        return parent?.status==='candidate' ? [parent.entryId] : []
      })
      if (pending.length) row={...row,pendingDependencies:[...new Set(pending)].sort()}
    }
    const target = targets?.find(t => t.id === id)
    const check = inventory?.installationChecks?.find(r => r.entryId === entryId)
    if (check?.missingPythonModules) row={...row,missingPythonModules:check.missingPythonModules}
    if (check?.missingPythonDistribution) row={...row,missingPythonDistribution:check.missingPythonDistribution}
    if (check?.check.status==='failed' && row.type==='cli') {
      const condition=pythonStartupCondition(check.check.reason)
      if (condition) row={...row,pythonStartupCondition:condition}
    }
    if (check?.pythonStartupFile) row={...row,pythonStartupFile:check.pythonStartupFile}
    if (check?.pythonSourceReview) row={...row,pythonSourceReview:true}
    if (check?.pythonStartupConfigRefs) row={...row,pythonStartupConfigRefs:check.pythonStartupConfigRefs}
    if (check?.pythonStartupAnyOf) row={...row,pythonStartupAnyOf:true}
    if (check?.pythonCheck) row={...row,pythonCheck:check.pythonCheck}
    const candidate = (reason: string, revisionTarget?: string): Component =>
      ({...row, status:'candidate', reason, ...(revisionTarget ? {revisionTarget} : {})})
    // Point callers at the original target to revise instead of suggesting
    // redundant repairs or a retry of the same incompatible combination.
    const conflict = joint?.conflicts?.find(c => c.entryIds.includes(entryId))
    const revision = gap || (target?.requiresRevision ? target.reason || '需重新审阅绑定或制品' : undefined) ||
      (conflict ? '联合验收存在冲突 ' + conflict.name + '，需修订当前组合' : undefined)
    if (revision) return candidate(revision, id)
    for (const key of requires) {
      const origin = components.get(key)?.revisionTarget
      if (origin) return candidate('等待必需依赖修订 ' + key, origin)
    }
    if (!local && !build) return candidate('待审阅确认')
    const waiting = target?.missingResources ?? check?.missingResources ??
      (local && 'missingResources' in local ? local.missingResources : undefined)
    if (waiting?.length) return {...row, status:'candidate', requiredResources:withServiceRefs(row.requiredResources, waiting),
      missingResources:waiting, reason:target?.reason ?? check?.check.reason ?? resourceHint(waiting,row.requiredResources)}
    const failure = jointFailure(joint, entryId)
    if (failure) return candidate(failure)
    const dependency = requires.find(key => components.get(key)?.status !== 'formal')
    if (dependency) {
      const reason=components.get(dependency)?.reason
      return candidate('等待必需依赖通过验收 ' + dependency+(reason?'（'+reason.slice(0,400)+'）':''))
    }
    if (local?.status === 'registration-blocked' || !(build?.entryIds ?? inventory?.entryIds)?.includes(entryId)) {
      return candidate(target?.reason || local?.reason || '登记或复用未完成')
    }
    if (check?.check.status === 'configure') return candidate(check.check.reason)
    if (targets && !target?.entryId) return candidate(target?.reason || '未完成该目标的登记')
    if (inventory && 'verificationError' in inventory && inventory.verificationError && !check && !target?.available) {
      return candidate(target?.reason || inventory.verificationError)
    }
    const passed = build ? build.formalEntryIds.includes(entryId) && (!target || target.available)
      : !auto && standalone.length === 1 && (check?.trust === 'formal' && check.check.status === 'passed' ||
        row.origin === 'reuse' && inventory?.reusedEntryIds?.includes(entryId))
    if (passed) return {...row, status:'formal'}
    return candidate(target?.reason || check?.check.reason || '待通过准入检查')
  }

  if (auto) {
    for (const item of dependencyOrder(auto.routingPlan.items)) {
      const outcome = auto.outcomes.find(o => o.id === item.id)!
      if (!outcome.entryId || (outcome.outcome !== 'generated' && outcome.outcome !== 'reuse')) continue
      const entryId = targets?.find(t => t.id === item.id)?.entryId ?? outcome.entryId
      components.set(item.id, assess({id:item.id, entryId, type:item.type, origin:outcome.outcome,
        ...resourceFields(outcome.requiredResources ?? item.requiredResources)}, workflowBindingGap(item), item.requires))
    }
  } else {
    for (const row of standalone) components.set(row.entryId, assess(row))
  }
  const rows = withDependencyRoots([...components.values()])
  const ids = (status: EntryTrust) => rows.filter(r => r.status === status).map(r => r.entryId)
  const formalEntryIds = ids('formal')
  return {...componentSummary(rows), formalEntryIds, usableEntryIds: formalEntryIds,
    candidateEntryIds: ids('candidate')}
}

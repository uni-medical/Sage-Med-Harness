import type {CapabilityRegistry, CapabilityRecord} from '../../core/graph/capability-registry.js'
import {parseDirectoryTaskSpec, type DirectoryTaskSpec} from '../../core/graph/directory-task-spec.js'
import type {SemanticDataType} from '../../dev-commands/forge/ecosystem/ecosystem-entry.js'

export interface SemanticPort {semanticType: string; format?: string; namespace?: string}
export function semanticCompatibility(produced: SemanticPort, required: SemanticPort): {status: 'compatible' | 'incompatible' | 'unknown'; reasons: string[]} {
  if (produced.semanticType !== required.semanticType) return {status: 'incompatible', reasons: ['semantic-type-mismatch']}
  const reasons: string[] = []
  for (const key of ['format', 'namespace'] as const) {
    if (required[key] && produced[key] && required[key] !== produced[key]) return {status: 'incompatible', reasons: [key + '-mismatch']}
    if (required[key] && !produced[key]) reasons.push(key + '-unknown')
  }
  return {status: reasons.length ? 'unknown' : 'compatible', reasons}
}
export interface SemanticCompositionDraft {
  entryIds: string[]; capabilityIds: string[]
  missingInputs: SemanticPort[]; unresolvedOutputs: SemanticPort[]; unresolved: string[]
  goalCoverage: Array<{goalId: string; required: boolean; status: 'output-unspecified' | 'available-input' | 'catalog-path' | 'conditional-path' | 'not-established'; capabilityIds: string[]}>
  status: 'needs-input-or-interface-evidence' | 'needs-binding-evidence'
  basis: 'catalog-semantic-proposal-only'; executable: false; runtimeVerified: false
}
const semanticPort = (v: SemanticDataType): SemanticPort => ({semanticType: v.type, ...(v.format ? {format: v.format} : {})})
const key = (p: SemanticPort) => JSON.stringify([p.semanticType, p.format ?? null, p.namespace ?? null])

/** Tracks declared artifacts through the forward schedule; missing prerequisites stay conditional. */
function assessGoals(task: DirectoryTaskSpec, forward: CapabilityRecord[], missingInputs: SemanticPort[]) {
  const available: Array<{port: SemanticPort; certain: boolean; capabilityIds: string[]}> = [
    ...task.availableInputs.map(port => ({port, certain: true, capabilityIds: [] as string[]})),
    ...missingInputs.map(port => ({port, certain: false, capabilityIds: [] as string[]})),
  ]
  for (const action of forward) {
    const inputs = action.inputs.map(input => available.filter(p => semanticCompatibility(p.port, semanticPort(input)).status !== 'incompatible'))
    const certain = inputs.every((matches, n) => matches.some(p => p.certain && semanticCompatibility(p.port, semanticPort(action.inputs[n]!)).status === 'compatible'))
    const ancestors = [...new Set(inputs.flatMap(matches => matches.flatMap(p => p.capabilityIds)))]
    for (const out of action.outputs) available.push({port: semanticPort(out), certain, capabilityIds: [...ancestors, action.id]})
  }
  return task.goals.map(goal => {
    if (!goal.output) return {goalId: goal.id, required: goal.required, status: 'output-unspecified' as const, capabilityIds: []}
    // A placeholder for a missing goal is not a produced artifact.
    const matches = available.filter(p => (p.certain || p.capabilityIds.length > 0) && semanticCompatibility(p.port, goal.output!).status !== 'incompatible')
    const proven = matches.find(p => p.certain && semanticCompatibility(p.port, goal.output!).status === 'compatible')
    const witness = proven ?? matches[0]
    return {goalId: goal.id, required: goal.required, status: proven ? (proven.capabilityIds.length ? 'catalog-path' as const : 'available-input' as const) : witness ? 'conditional-path' as const : 'not-established' as const, capabilityIds: witness?.capabilityIds ?? []}
  })
}

/** Backward AND/OR search over catalog claims; it never upgrades them to field bindings. */
export function planTaskComposition(registry: CapabilityRegistry, taskRaw: DirectoryTaskSpec, entryIds: string[], options: {maxSteps?: number; maxExpansions?: number; maxPlans?: number} = {}) {
  const task = parseDirectoryTaskSpec(taskRaw), {maxSteps = 6, maxExpansions = 2000, maxPlans = 5} = options
  if (![maxSteps, maxExpansions, maxPlans].every(Number.isInteger) || maxSteps < 1 || maxSteps > 12 || maxExpansions < 1 || maxExpansions > 10000 || maxPlans < 1 || maxPlans > 20 || entryIds.length > 100 || new Set(entryIds).size !== entryIds.length) throw Error('invalid composition bounds')
  const selected = new Set(entryIds), entries = new Map(registry.implementations.map(e => [e.id, e]))
  for (const id of selected) if (!entries.has(id) || entries.get(id)!.planned || !entries.get(id)!.callable || task.excludedEntryIds.includes(id)) throw Error('unknown, excluded, non-callable or planned composition Entry')
  const actions = registry.capabilities.filter(c => selected.has(c.implementationId))
  const outputs = task.goals.filter(g => g.required && g.output).map(g => g.output!)
  const unresolvedGoalIds = task.goals.filter(g => g.required && !g.output).map(g => g.id)
  type State = {needed: SemanticPort[]; steps: CapabilityRecord[]; missing: SemanticPort[]; unknown: string[]}
  const queue: State[] = [{needed: outputs, steps: [], missing: [], unknown: []}], seen = new Set<string>(), plans: SemanticCompositionDraft[] = []
  let expansions = 0, bound = false
  const enqueue = (s: State) => {
    const identity = JSON.stringify([s.needed.map(key).sort(), s.steps.map(c => c.id).sort(), s.missing.map(key).sort(), [...s.unknown].sort()])
    if (!seen.has(identity)) {seen.add(identity); queue.push(s)}
  }
  while (queue.length && plans.length < maxPlans) {
    if (expansions >= maxExpansions) {bound = true; break}
    queue.sort((a, b) => a.missing.length - b.missing.length || a.needed.length - b.needed.length || a.steps.length - b.steps.length)
    const state = queue.shift()!; expansions++
    if (!state.needed.length) {
      // A backward proof can accidentally close a cycle; require a forward schedule.
      const forward: CapabilityRecord[] = [], remaining = [...state.steps], available: SemanticPort[] = [...task.availableInputs, ...state.missing]
      while (remaining.length) {
        const next = remaining.findIndex(c => c.inputs.every(input => available.some(p => semanticCompatibility(p, semanticPort(input)).status !== 'incompatible')))
        if (next < 0) break
        const action = remaining.splice(next, 1)[0]!
        forward.push(action); available.push(...action.outputs.map(semanticPort))
      }
      if (remaining.length) continue
      const missing = [...new Map(state.missing.map(p => [key(p), p])).values()]
      const missingInputs = missing.filter(p => forward.some(c => c.inputs.some(input => semanticCompatibility(p, semanticPort(input)).status !== 'incompatible')))
      const goalCoverage = assessGoals(task, forward, missingInputs)
      const unresolvedOutputs = task.goals.filter(g => g.output && goalCoverage.some(c => c.goalId === g.id && c.status === 'not-established')).map(g => g.output!)
      plans.push({entryIds: [...new Set(forward.map(c => c.implementationId))], capabilityIds: forward.map(c => c.id), missingInputs, unresolvedOutputs, goalCoverage, unresolved: [...new Set([...state.unknown, ...unresolvedGoalIds.map(id => 'goal-output-not-specified:' + id), ...forward.flatMap(c => ['interface-and-requiredness-not-established:' + c.implementationId, ...(entries.get(c.implementationId)!.type === 'skill' ? ['skill-is-procedural-not-a-proven-callable-action:' + c.implementationId] : [])]), 'field-bindings-guards-and-lineage-require-source-proof'])], status: state.missing.length || state.unknown.length ? 'needs-input-or-interface-evidence' : 'needs-binding-evidence', basis: 'catalog-semantic-proposal-only', executable: false, runtimeVerified: false})
      continue
    }
    const [needed, ...rest] = state.needed
    const supplied = task.availableInputs.map(p => semanticCompatibility(p, needed!))
    if (supplied.some(c => c.status === 'compatible')) {enqueue({...state, needed: rest}); continue}
    if (state.steps.some(c => c.outputs.some(out => semanticCompatibility(semanticPort(out), needed!).status === 'compatible'))) {enqueue({...state, needed: rest}); continue}
    if (supplied.some(c => c.status === 'unknown')) enqueue({...state, needed: rest, unknown: [...state.unknown, 'input-constraint-unknown:' + key(needed!)]})
    if (state.steps.length < maxSteps) {
      for (const action of actions) {
        if (state.steps.some(c => c.id === action.id)) continue
        const matches = action.outputs.map(out => semanticCompatibility(semanticPort(out), needed!)).filter(c => c.status !== 'incompatible')
        if (!matches.length) continue
        const unknown = matches.every(m => m.status === 'unknown') ? ['output-constraint-unknown:' + action.id] : []
        const inputs = action.inputs.map(semanticPort)
        enqueue({needed: [...new Map([...inputs, ...rest].map(p => [key(p), p])).values()], steps: [...state.steps, action], missing: state.missing, unknown: [...state.unknown, ...unknown]})
      }
    } else bound = true
    // Missing input is an explicit alternative, never an invented artifact.
    enqueue({...state, needed: rest, missing: [...state.missing, needed!]})
  }
  return {schemaVersion: 1, kind: 'dsh-med-task-composition-drafts', scope: 'semantic-catalog-search-not-execution', plans, unresolvedGoalIds, expansions, bounds: {maxSteps, maxExpansions, maxPlans}, truncated: bound || queue.length > 0, stopReason: bound ? 'search-bound' : plans.length >= maxPlans && queue.length ? 'plan-limit' : 'search-exhausted', executable: false, runtimeVerified: false}
}

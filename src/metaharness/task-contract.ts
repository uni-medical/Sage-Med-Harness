import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { ScientificTask } from '../workflow/profile-planner.js'

export type FieldConstraintScalar = string | number | boolean | null
/** Declarative task constraints, not a general scientific correctness checker. */
export type EvidenceFieldConstraint = { pointer?: string } & (
  | { equals: FieldConstraintScalar; oneOf?: never }
  | { oneOf: FieldConstraintScalar[]; equals?: never }
)

export interface TaskContract {
  schemaVersion: 1
  kind: 'dsh-scientific-task-contract'
  id: string
  task: {
    question: string
    domain?: string
    clinicalContext?: Record<string, string>
    inputs?: Array<{ id: string; type: string; value: string }>
  }
  requiredCapabilities: Array<{
    id: string
    required: boolean
    evidenceFields: string[]
    acceptableSources: string[]
    minComponents?: number
    independentCrossCheck?: boolean
    acceptance: string
    candidateEntryIds?: string[]
    fieldConstraints?: Record<string, EvidenceFieldConstraint>
  }>
  reportRequirements?: {
    requiredSections?: string[]
    mustNot?: string[]
    alternativeTherapyBoundary?: string
  }
  executionPolicy?: Record<string, unknown>
}

/** Delegated authority, not a claim that a DSH Profile enforces permissions. */
export function workflowDelegationPolicy(contract: TaskContract): { maxRounds: number; maxHttpAttempts: number; operations: 'single-pass' | 'read-only-with-local-artifacts' } {
  const value = contract.executionPolicy?.workflow
  if (value === undefined) return { maxRounds: 1, maxHttpAttempts: 2, operations: 'single-pass' }
  if (!isRecord(value) || value.operations !== 'read-only-with-local-artifacts') throw new Error('executionPolicy.workflow.operations must be read-only-with-local-artifacts')
  if (Object.keys(value).some(key => !['operations', 'maxRounds', 'maxHttpAttempts'].includes(key))) throw new Error('unknown executionPolicy.workflow field')
  const maxRounds = value.maxRounds ?? 3
  const maxHttpAttempts = value.maxHttpAttempts ?? 2
  if (!Number.isSafeInteger(maxRounds) || Number(maxRounds) < 1) throw new Error('executionPolicy.workflow.maxRounds must be a positive safe integer')
  if (!Number.isSafeInteger(maxHttpAttempts) || Number(maxHttpAttempts) < 0) throw new Error('executionPolicy.workflow.maxHttpAttempts must be a nonnegative safe integer')
  return { operations: value.operations, maxRounds: Number(maxRounds), maxHttpAttempts: Number(maxHttpAttempts) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`task contract ${label} must be a non-empty string`)
  return value
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.trim().length === 0)) throw new Error(`task contract ${label} must be an array of non-empty strings`)
  return value
}

export function validateEvidenceFieldConstraints(value: unknown, evidenceFields: string[], label: string): Record<string, EvidenceFieldConstraint> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || Object.keys(value).length > 100) throw new Error(`task contract ${label} must be an object with at most 100 declared fields`)
  const scalar = (item: unknown): item is FieldConstraintScalar => item === null || typeof item === 'boolean' || typeof item === 'string' && item.length <= 10000 || typeof item === 'number' && Number.isFinite(item)
  return Object.fromEntries(Object.entries(value).map(([field, rule]) => {
    if (!evidenceFields.includes(field)) throw new Error(`task contract ${label}.${field} does not name a declared evidence field`)
    if (!isRecord(rule) || Object.keys(rule).some(key => !['pointer', 'equals', 'oneOf'].includes(key))) throw new Error(`task contract ${label}.${field} contains an unsupported rule`)
    if (rule.pointer !== undefined && (typeof rule.pointer !== 'string' || rule.pointer.length > 1024 || rule.pointer !== '' && !rule.pointer.startsWith('/') || /~(?![01])/u.test(rule.pointer) || rule.pointer.split('/').length > 33)) throw new Error(`task contract ${label}.${field}.pointer must be a bounded RFC 6901 JSON pointer`)
    const pointer = rule.pointer === undefined ? {} : { pointer: rule.pointer as string }
    const equals = Object.hasOwn(rule, 'equals'), oneOf = Object.hasOwn(rule, 'oneOf')
    if (equals === oneOf) throw new Error(`task contract ${label}.${field} must define exactly one of equals or oneOf`)
    if (equals) {
      if (!scalar(rule.equals)) throw new Error(`task contract ${label}.${field}.equals must be a finite JSON scalar`)
      return [field, { ...pointer, equals: rule.equals }]
    }
    if (!Array.isArray(rule.oneOf) || !rule.oneOf.length || rule.oneOf.length > 100 || !rule.oneOf.every(scalar)) throw new Error(`task contract ${label}.${field}.oneOf must contain 1..100 finite JSON scalars`)
    return [field, { ...pointer, oneOf: [...rule.oneOf] }]
  }))
}

export function validateTaskContract(value: unknown): TaskContract {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.kind !== 'dsh-scientific-task-contract') throw new Error('unsupported task contract schema')
  const id = requireString(value.id, 'id')
  if (!isRecord(value.task)) throw new Error('task contract task must be an object')
  const question = requireString(value.task.question, 'task.question')
  if (value.executionPolicy !== undefined && !isRecord(value.executionPolicy)) throw new Error('task contract executionPolicy must be an object')
  workflowDelegationPolicy(value as unknown as TaskContract)
  if (!Array.isArray(value.requiredCapabilities) || value.requiredCapabilities.length === 0) throw new Error('task contract must define requiredCapabilities')
  const capabilities = value.requiredCapabilities.map((item, index) => {
    if (!isRecord(item)) throw new Error(`task contract requiredCapabilities[${index}] must be an object`)
    const capabilityId = requireString(item.id, `requiredCapabilities[${index}].id`)
    if (typeof item.required !== 'boolean') throw new Error(`task contract ${capabilityId}.required must be boolean`)
    const evidenceFields = requireStringArray(item.evidenceFields, `requiredCapabilities[${index}].evidenceFields`)
    const acceptableSources = requireStringArray(item.acceptableSources, `requiredCapabilities[${index}].acceptableSources`)
    if (acceptableSources.length === 0) throw new Error(`task contract ${capabilityId}.acceptableSources must contain at least one allowed source`)
    const acceptance = requireString(item.acceptance, `requiredCapabilities[${index}].acceptance`)
    const fieldConstraints = validateEvidenceFieldConstraints(item.fieldConstraints, evidenceFields, `requiredCapabilities[${index}].fieldConstraints`)
    if (item.minComponents !== undefined && (!Number.isInteger(item.minComponents) || Number(item.minComponents) < 1 || Number(item.minComponents) > 10)) throw new Error(`task contract ${capabilityId}.minComponents must be 1..10`)
    if (item.independentCrossCheck !== undefined && typeof item.independentCrossCheck !== 'boolean') throw new Error(`task contract ${capabilityId}.independentCrossCheck must be boolean`)
    return {
      id: capabilityId,
      required: item.required,
      evidenceFields,
      acceptableSources,
      acceptance,
      ...(item.minComponents === undefined ? {} : { minComponents: Number(item.minComponents) }),
      ...(item.independentCrossCheck === undefined ? {} : { independentCrossCheck: item.independentCrossCheck }),
      ...(item.candidateEntryIds === undefined ? {} : { candidateEntryIds: requireStringArray(item.candidateEntryIds, `requiredCapabilities[${index}].candidateEntryIds`) }),
      ...(fieldConstraints === undefined ? {} : { fieldConstraints }),
    }
  })
  const seen = new Set<string>()
  const qualifiedFields = new Set<string>()
  for (const capability of capabilities) {
    if (seen.has(capability.id)) throw new Error(`task contract has duplicate capability id: ${capability.id}`)
    seen.add(capability.id)
    for (const field of capability.evidenceFields) {
      const key = `${capability.id}.${field}`
      if (qualifiedFields.has(key)) throw new Error(`task contract has duplicate or ambiguous field identity: ${key}`)
      qualifiedFields.add(key)
    }
  }
  return {
    schemaVersion: 1,
    kind: 'dsh-scientific-task-contract',
    id,
    task: {
      question,
      ...(value.task.domain === undefined ? {} : { domain: requireString(value.task.domain, 'task.domain') }),
      ...(isRecord(value.task.clinicalContext) ? { clinicalContext: Object.fromEntries(Object.entries(value.task.clinicalContext).map(([key, item]) => [key, requireString(item, `task.clinicalContext.${key}`)])) } : {}),
      ...(Array.isArray(value.task.inputs) ? { inputs: value.task.inputs.map((item, index) => {
        if (!isRecord(item)) throw new Error(`task contract task.inputs[${index}] must be an object`)
        return { id: requireString(item.id, `task.inputs[${index}].id`), type: requireString(item.type, `task.inputs[${index}].type`), value: requireString(item.value, `task.inputs[${index}].value`) }
      }) } : {}),
    },
    requiredCapabilities: capabilities,
    ...(isRecord(value.reportRequirements) ? { reportRequirements: value.reportRequirements as NonNullable<TaskContract['reportRequirements']> } : {}),
    ...(isRecord(value.executionPolicy) ? { executionPolicy: value.executionPolicy } : {}),
  }
}

export async function readTaskContract(path: string): Promise<TaskContract> {
  const target = resolve(path)
  const content = await readFile(target, 'utf8')
  if (Buffer.byteLength(content) > 2_000_000) throw new Error('task contract exceeds 2 MB')
  let parsed: unknown
  try { parsed = JSON.parse(content) } catch (error) { throw new Error(`task contract is not valid JSON: ${error instanceof Error ? error.message : String(error)}`) }
  return validateTaskContract(parsed)
}

export function taskFromContract(contract: TaskContract): ScientificTask {
  return {
    question: contract.task.question,
    ...(contract.task.domain === undefined ? {} : { domain: contract.task.domain }),
    ...(contract.task.inputs === undefined ? {} : { inputs: contract.task.inputs.map(input => `${input.type}: ${input.value}`) }),
    outputs: contract.reportRequirements?.requiredSections ?? [],
    constraints: contract.reportRequirements?.mustNot ?? [],
    capabilityRequirements: contract.requiredCapabilities.map(capability => ({
      id: capability.id,
      required: capability.required,
      evidenceFields: capability.evidenceFields,
      acceptableSources: capability.acceptableSources,
      ...(capability.minComponents === undefined ? {} : { minComponents: capability.minComponents }),
      ...(capability.independentCrossCheck === undefined ? {} : { independentCrossCheck: capability.independentCrossCheck }),
      ...(capability.candidateEntryIds === undefined ? {} : { candidateEntryIds: [...capability.candidateEntryIds] }),
      ...(capability.fieldConstraints === undefined ? {} : { fieldConstraints: structuredClone(capability.fieldConstraints) }),
    })),
  }
}

import {readIntakeFile} from '../shared/fs-lock.js'

export async function parseDirectoryJson(text: string): Promise<unknown> {
  const {parseUnambiguousJson} = await import('../../commands/metaharness/manifest.js')
  return parseUnambiguousJson(text)
}

export async function readDirectoryJson(path: string, maximum = 1024 * 1024): Promise<unknown> {
  const bytes = await readIntakeFile(path, false, maximum)
  return parseDirectoryJson(new TextDecoder('utf-8', {fatal: true}).decode(bytes))
}

export interface TaskArtifact {
  id: string; semanticType: string; format?: string; namespace?: string
}
export interface DirectoryTaskSpec {
  schemaVersion: 1; question: string
  goals: Array<{id: string; query: string; required: boolean; output?: {semanticType: string; format?: string; namespace?: string}}>
  availableInputs: TaskArtifact[]
  domains: string[]; subdomains: string[]
  excludedEntryIds: string[]
}
export const boundedText = (v: unknown, max = 1200): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v)
export function record(v: unknown): v is Record<string, unknown> {return !!v && typeof v === 'object' && !Array.isArray(v)}
export function exactKeys(v: Record<string, unknown>, keys: string[]): void {if (Object.keys(v).some(k => !keys.includes(k))) throw Error('unexpected request field')}
function strings(v: unknown, max: number): string[] {
  if (!Array.isArray(v) || v.length > max || v.some(x => !boundedText(x, 300)) || new Set(v).size !== v.length) throw Error('invalid bounded string list')
  return v as string[]
}
function port(v: unknown): {semanticType: string; format?: string; namespace?: string} {
  if (!record(v) || !boundedText(v.semanticType, 300) || (v.format !== undefined && !boundedText(v.format, 100)) || (v.namespace !== undefined && !boundedText(v.namespace, 100))) throw Error('invalid semantic artifact')
  return {semanticType: v.semanticType, ...(v.format === undefined ? {} : {format: v.format as string}), ...(v.namespace === undefined ? {} : {namespace: v.namespace as string})}
}
export function parseDirectoryTaskSpec(raw: unknown): DirectoryTaskSpec {
  if (typeof raw === 'string') {
    if (!boundedText(raw)) throw Error('invalid task question')
    return {schemaVersion: 1, question: raw.trim(), goals: [{id: 'goal-1', query: raw.trim(), required: true}], availableInputs: [], domains: [], subdomains: [], excludedEntryIds: []}
  }
  if (!record(raw)) throw Error('invalid task spec')
  exactKeys(raw, ['schemaVersion', 'question', 'goals', 'availableInputs', 'domains', 'subdomains', 'excludedEntryIds'])
  if (raw.schemaVersion !== 1 || !boundedText(raw.question) || !Array.isArray(raw.goals) || !raw.goals.length || raw.goals.length > 8) throw Error('invalid task spec goals')
  const goals = raw.goals.map(g => {
    if (!record(g)) throw Error('invalid task goal')
    exactKeys(g, ['id', 'query', 'required', 'output'])
    if (!boundedText(g.id, 100) || !boundedText(g.query) || typeof g.required !== 'boolean') throw Error('invalid task goal')
    if (g.output !== undefined) {if (!record(g.output)) throw Error('invalid output'); exactKeys(g.output, ['semanticType', 'format', 'namespace'])}
    return {id: g.id, query: g.query, required: g.required, ...(g.output === undefined ? {} : {output: port(g.output)})}
  })
  if (new Set(goals.map(g => g.id)).size !== goals.length || !Array.isArray(raw.availableInputs) || raw.availableInputs.length > 32) throw Error('invalid task inputs or duplicate goals')
  const availableInputs = raw.availableInputs.map(v => {
    if (!record(v)) throw Error('invalid task input')
    exactKeys(v, ['id', 'semanticType', 'format', 'namespace'])
    if (!boundedText(v.id, 100)) throw Error('invalid task artifact id')
    return {id: v.id, ...port(v)}
  })
  if (new Set(availableInputs.map(v => v.id)).size !== availableInputs.length) throw Error('duplicate artifact id')
  return {schemaVersion: 1, question: raw.question, goals, availableInputs, domains: strings(raw.domains === undefined ? [] : raw.domains, 32), subdomains: strings(raw.subdomains === undefined ? [] : raw.subdomains, 32), excludedEntryIds: strings(raw.excludedEntryIds === undefined ? [] : raw.excludedEntryIds, 100)}
}

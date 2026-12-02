import { createHash } from 'node:crypto'
import { workflowJsonPointer } from './workflow-context.js'

export const workflowSourceReadByteLimit = 24_000
export const workflowSourceRangeUnit = 'utf16-code-units' as const
export interface WorkflowSourceSelector {
  pointer: string
  decodings?: Array<{ format: 'json'; pointer: string }>
  stringRange?: { start: number; length: number; unit?: typeof workflowSourceRangeUnit }
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const keys = (value: Record<string, unknown>, allowed: string[]) => {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw Error('unknown source selector property')
}
export const workflowSourceSelectionProperties = {
  pointer: { type: 'string', maxLength: 4096 },
  decodings: { type: 'array', maxItems: 4, description: 'Explicit complete JSON-string decode steps after the raw returned-value pointer; no wrapper guessing.', items: { type: 'object', properties: { format: { type: 'string', const: 'json' }, pointer: { type: 'string', maxLength: 4096 } }, required: ['format', 'pointer'], additionalProperties: false } },
  stringRange: { type: 'object', description: 'Exact final returned-string window. Offsets count UTF16 code units; unit defaults to utf16-code-units. Never split a surrogate pair.', properties: { start: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 24000 }, unit: { type: 'string', enum: ['utf16-code-units'], default: 'utf16-code-units' } }, required: ['start', 'length'], additionalProperties: false },
}

/** Resolve only explicitly named source projections. Callers hash-check the raw archive first. */
export function resolveWorkflowSourceSelector(raw: unknown, input: unknown, nativeEnvelope: boolean) {
  if (!object(input)) throw Error('source selector must be an object')
  keys(input, ['pointer', 'decodings', 'stringRange'])
  if (typeof input.pointer !== 'string') throw Error('source selector requires a JSON pointer')
  if (nativeEnvelope && !/^\/(value|content)(\/|$)/.test(input.pointer)) throw Error('source selector must select returned value/content, never request arguments or runtime metadata')
  let value = workflowJsonPointer(raw, input.pointer)
  const selector: WorkflowSourceSelector = { pointer: input.pointer }
  if (input.decodings !== undefined) {
    if (!Array.isArray(input.decodings) || input.decodings.length > 4) throw Error('source decodings must contain at most four explicit JSON steps')
    selector.decodings = input.decodings.map(step => {
      if (!object(step)) throw Error('invalid source decoding')
      keys(step, ['format', 'pointer'])
      if (step.format !== 'json' || typeof step.pointer !== 'string' || typeof value !== 'string' || Buffer.byteLength(value) > 2_000_000) throw Error('source decoding requires bounded complete JSON text and an explicit pointer')
      let decoded: unknown
      try { decoded = JSON.parse(value) } catch { throw Error('source decoding requires complete valid JSON text') }
      value = workflowJsonPointer(decoded, step.pointer)
      return { format: 'json' as const, pointer: step.pointer }
    })
  }
  let range: { start: number; length: number; unit: typeof workflowSourceRangeUnit } | undefined
  if (input.stringRange !== undefined) {
    if (!object(input.stringRange)) throw Error('invalid source stringRange')
    keys(input.stringRange, ['start', 'length', 'unit'])
    const { start, length, unit = workflowSourceRangeUnit } = input.stringRange
    if (!Number.isSafeInteger(start) || Number(start) < 0 || !Number.isSafeInteger(length) || Number(length) < 1 || Number(length) > 24000 || unit !== workflowSourceRangeUnit || typeof value !== 'string') throw Error('stringRange requires a string, safe start/length and utf16-code-units')
    range = { start: Number(start), length: Number(length), unit }
  }
  return { value, selector, range }
}

export function workflowSourceStringWindow(text: string, range: { start: number; length: number; unit: typeof workflowSourceRangeUnit }) {
  if (typeof text !== 'string' || !Number.isSafeInteger(range.start) || range.start < 0 || !Number.isSafeInteger(range.length) || range.length < 0 || range.length > 24000 || range.unit !== workflowSourceRangeUnit) throw Error('invalid exact source string window')
  const end = range.start + range.length
  if (!Number.isSafeInteger(end) || end > text.length) throw Error('source stringRange exceeds returned string')
  const splitsPair = (offset: number) => offset > 0 && offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset]!)
  if (splitsPair(range.start) || splitsPair(end)) throw Error('source stringRange must not split a UTF16 surrogate pair')
  const value = text.slice(range.start, end)
  return { value, selectedSha256: digest(value), stringRange: range, totalCharacters: text.length, windowComplete: range.start === 0 && end === text.length, truncated: range.start !== 0 || end !== text.length, ...(end < text.length ? { nextStart: end } : {}) }
}

export function selectWorkflowSourceValue(raw: unknown, selector: unknown, nativeEnvelope: boolean) {
  const resolved = resolveWorkflowSourceSelector(raw, selector, nativeEnvelope)
  if (!resolved.range) return { value: resolved.value, selector: resolved.selector, selectedSha256: digest(resolved.value) }
  const window = workflowSourceStringWindow(resolved.value as string, resolved.range)
  return { ...window, selector: { ...resolved.selector, stringRange: window.stringRange } }
}

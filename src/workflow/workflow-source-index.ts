import type { WorkflowSourceSelector } from './workflow-source-selection.js'

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const escaped = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1')
const child = (selector: WorkflowSourceSelector, key: string): WorkflowSourceSelector => {
  const suffix = `/${escaped(key)}`
  if (!selector.decodings?.length) return { ...selector, pointer: selector.pointer + suffix }
  return { ...selector, decodings: selector.decodings.map((step, index) => index === selector.decodings!.length - 1 ? { ...step, pointer: step.pointer + suffix } : step) }
}

/** Small structural navigation from actual bytes. No source values or generated answers. */
export function workflowSourceIndex(bytes: Buffer) {
  const boundary = 'Navigation only: selectors point to actual source bytes; types and sizes do not establish scientific support.'
  if (bytes.length > 2_000_000) return { format: 'unindexed', items: [], truncated: true, boundary, byteReadsAvailable: true }
  let raw: unknown
  try { raw = JSON.parse(bytes.toString('utf8')) } catch { return { format: 'text', items: [], truncated: false, boundary, byteReadsAvailable: true } }
  const native = record(raw) && Object.hasOwn(raw, 'name') && Object.hasOwn(raw, 'callId') ? raw : undefined
  const queue: Array<{ value: unknown; selector: WorkflowSourceSelector; depth: number }> = native
    ? ['value', 'content'].filter(key => Object.hasOwn(native, key)).map(key => ({ value: native[key], selector: { pointer: `/${key}` }, depth: 0 }))
    : [{ value: raw, selector: { pointer: '' }, depth: 0 }]
  const items: Array<Record<string, unknown>> = []
  let omitted = false
  while (queue.length && items.length < 32) {
    const { value, selector, depth } = queue.shift()!
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const serializedBytes = Buffer.byteLength(JSON.stringify(value))
    const item = { selector, type, serializedBytes, ...(typeof value === 'string' ? { characters: value.length, stringRangeAvailable: true } : {}), ...(record(value) ? { keys: Object.keys(value).slice(0, 12), keyCount: Object.keys(value).length } : {}), ...(Array.isArray(value) ? { count: value.length } : {}) }
    if (Buffer.byteLength(JSON.stringify({ items: [...items, item] })) > 3600) { omitted = true; break }
    items.push(item)
    if (depth >= 8) { if (record(value) || Array.isArray(value) || typeof value === 'string') omitted = true; continue }
    if (typeof value === 'string' && (selector.decodings?.length ?? 0) < 4 && Buffer.byteLength(value) <= 2_000_000) {
      // A successful full parse establishes an encoding layer; no wrapper name is guessed.
      try { const decoded: unknown = JSON.parse(value); if (record(decoded) || Array.isArray(decoded)) queue.unshift({ value: decoded, selector: { ...selector, decodings: [...(selector.decodings ?? []), { format: 'json', pointer: '' }] }, depth: depth + 1 }) } catch { /* ordinary source text */ }
    } else if (record(value) || Array.isArray(value)) {
      const entries = Object.entries(value), selected = entries.slice(0, Array.isArray(value) ? 2 : 12)
      if (selected.length < entries.length) omitted = true
      // Visit containers before scalar metadata; retain their actual keys and order.
      selected.sort((left, right) => Number(typeof left[1] !== 'object') - Number(typeof right[1] !== 'object'))
      queue.push(...selected.map(([key, childValue]) => ({ value: childValue, selector: child(selector, key), depth: depth + 1 })))
    }
  }
  return { format: 'json', items, truncated: omitted || queue.length > 0, boundary, byteReadsAvailable: true }
}

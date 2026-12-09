import type { DependencyDocument } from './dependency-inference.js'

export interface SourceFragment { id: string; start: number; end: number; text: string }
export interface DependencyQuotation {
  documentId: string; quote: string
  selection?: { start: number; end: number; fragmentId?: string }
}
const isBoundary = (content: string, offset: number): boolean => !(offset > 0 && offset < content.length
  && /[\uD800-\uDBFF]/.test(content[offset - 1]!) && /[\uDC00-\uDFFF]/.test(content[offset]!))

/** Lossless, deterministic snapshot-local UTF-16 ranges; never trim or rewrite source bytes. */
export function dependencyFragments(doc: DependencyDocument): SourceFragment[] {
  const fragments: SourceFragment[] = []
  for (let start = 0; start < doc.content.length;) {
    let end = Math.min(start + 400, doc.content.length)
    if (end < doc.content.length) {
      const newline = doc.content.lastIndexOf('\n', end - 1)
      if (newline >= start + 80) end = newline + 1
      if (!isBoundary(doc.content, end)) end--
    }
    const text = doc.content.slice(start, end)
    // Short document-local ordinals avoid copying long digest strings. The enclosing
    // document ID, content digest and archived request bind them to immutable text.
    fragments.push({ id: `F${String(fragments.length + 1).padStart(3, '0')}`, start, end, text }); start = end
  }
  return fragments
}

export function dependencyPromptDocuments(documents: DependencyDocument[]) {
  return documents.map(({ content: _content, ...doc }) => ({ ...doc, selectionProtocol: 'document-local-numbered-fragments-v1', fragments: dependencyFragments({ ...doc, content: _content }) }))
}

/** Historical prompts carry full documents; new prompts carry lossless numbered fragments. */
export function dependencyRequestDocumentsMatch(raw: unknown, documents: DependencyDocument[]): boolean {
  // Object key order is irrelevant, but every fragment, offset and byte must match.
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
  return canonical(raw) === canonical(documents) || canonical(raw) === canonical(dependencyPromptDocuments(documents))
}

export function restoreDependencyQuotation(raw: unknown, documents: DependencyDocument[]): DependencyQuotation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid source selection')
  const value = raw as Record<string, unknown>
  const doc = documents.find(d => d.id === value.documentId)
  if (!doc) throw new Error('source selection names an unknown document')
  const has = (key: string): boolean => Object.hasOwn(value, key)
  const selected = has('selection')
  const direct = has('fragmentId') || has('start') || has('end')
  if (selected && direct) throw new Error('ambiguous source selection')
  let selection: DependencyQuotation['selection']
  if (selected || direct) {
    const pointer = (selected ? value.selection : value) as Record<string, unknown>
    if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) throw new Error('invalid source range')
    if (selected && Object.keys(pointer).some(k => !['start', 'end', 'fragmentId'].includes(k))) throw new Error('unexpected source range field')
    const fragment = Object.hasOwn(pointer, 'fragmentId') ? dependencyFragments(doc).find(f => f.id === pointer.fragmentId) : undefined
    if (Object.hasOwn(pointer, 'fragmentId') && !fragment) throw new Error('unknown or stale source fragment')
    const start = fragment?.start ?? pointer.start, end = fragment?.end ?? pointer.end
    if (!Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 0 || (end as number) <= (start as number)
      || (end as number) > doc.content.length || (end as number) - (start as number) > 3000
      || !isBoundary(doc.content, start as number) || !isBoundary(doc.content, end as number)) throw new Error('invalid source range')
    if (fragment && ((Object.hasOwn(pointer, 'start') && pointer.start !== start) || (Object.hasOwn(pointer, 'end') && pointer.end !== end))) throw new Error('fragment and source range disagree')
    selection = { start: start as number, end: end as number, ...(fragment ? { fragmentId: fragment.id } : {}) }
  }
  const allowed = selected ? ['documentId', 'quote', 'selection'] : direct ? ['documentId', 'fragmentId', 'start', 'end'] : ['documentId', 'quote']
  // The historical parser ignored unrelated quote-only metadata. Preserve that
  // read contract; fresh model responses must use the strict pointer contract.
  if ((selected || direct) && Object.keys(value).some(key => !allowed.includes(key))) throw new Error('unexpected or mixed source evidence field')
  const quote = selection ? doc.content.slice(selection.start, selection.end) : value.quote
  if (typeof quote !== 'string' || quote.length > 3000 || quote.trim().length < 8
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(quote) || !doc.content.includes(quote)) throw new Error('dependency quotation is absent from supplied source or invalid')
  if (selected && has('quote') && value.quote !== quote) throw new Error('restored source quotation was modified')
  return { documentId: doc.id, quote, ...(selection ? { selection } : {}) }
}

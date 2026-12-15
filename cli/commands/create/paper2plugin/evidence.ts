// LOCKED: false
import assert from 'node:assert/strict'

export interface Span {start: number; end: number}
export interface EvidenceSpan extends Span {sourceRef: string; quote: string}
export interface MaterialWindow {sourceRef: string; length: number; ranges: Span[]}

// Only expand typographic Latin ligatures. NFKC would also rewrite exponents, units and other scientific symbols.
const ligatures: Record<string, string> = {'ﬀ':'ff','ﬁ':'fi','ﬂ':'fl','ﬃ':'ffi','ﬄ':'ffl','ﬅ':'st','ﬆ':'st'}
const typography = /\s+|[ﬀ-ﬆ]/gu
function replacement(token: string, at: number, text: string) {
  if (ligatures[token]) return ligatures[token]!
  // A space immediately inside a bracket is layout. Never merge words or adjacent numbers.
  if ('([{（【'.includes(text[at - 1] ?? ' ') || ')]}）】'.includes(text[at + token.length] ?? ' ')) return ''
  return ' '
}
const fold = (text: string) => text.replace(typography, replacement)

/** Index offsets in the frozen JS string, never in the model's transcription. */
export function locateQuote(source: string, quote: string, allowLayout = true): Span | undefined {
  const exact = source.indexOf(quote)
  if (exact >= 0 && quote.trim()) return {start: exact, end: exact + quote.length}
  if (!allowLayout) return
  const needle = fold(quote).trim()
  if (Array.from(needle).length < 12) return
  const left = fold(source).indexOf(needle)
  if (left < 0) return
  const right = left + needle.length
  let start = left, end = right, delta = 0
  for (const match of source.matchAll(typography)) {
    const at = match.index - delta
    if (at >= right) break
    const width = replacement(match[0], match.index, source).length
    const shift = match[0].length - width
    if (at < left || (at === left && width === 0)) start += shift
    end += shift
    delta += shift
  }
  const original = source.slice(start, end)
  // A match starting inside an expanded ligature is not a complete source span.
  if (original.length <= 1200 && fold(original) === needle) return {start, end}
}

const terms = (text: string) => {
  const words = new Set<string>()
  for (const [token] of text.toLowerCase().matchAll(/[a-z][a-z0-9_-]{2,}|\p{Script=Han}{2,}/gu)) {
    if (/^[a-z]/.test(token)) words.add(token)
    else for (let i = 1; i < token.length; i++) words.add(token.slice(i - 1, i + 1))
  }
  return words
}

/** Reserve part of the budget for coverage even if the request and paper use different languages. */
export function materialWindow(sourceRef: string, source: string, query: string, limit = 48000): MaterialWindow {
  const length = source.length
  assert(Number.isSafeInteger(limit) && limit >= 128)
  if (length <= limit) return {sourceRef, length, ranges: [{start: 0, end: length}]}
  const width = Math.min(2000, Math.floor(limit / 8))
  const wanted = terms(query)
  const chunks: Array<Span & {score: number}> = []
  for (let start = 0; start < length;) {
    let end = Math.min(length, start + width)
    const newline = start + source.slice(start, end).lastIndexOf('\n')
    if (end < length && newline >= start + width * 0.8) end = newline + 1
    if (end < length && /[\uD800-\uDBFF]/.test(source[end - 1]!)) end--
    const text = source.slice(start, end)
    let score = 0
    for (const word of terms(text)) if (wanted.has(word)) score += 2
    if (/\b(?:methods?|algorithm|procedure|protocol|pseudocode|workflow|implementation|steps?|appendix)\b|方法|流程|算法|步骤|附录/iu.test(text)) score += 3
    if (/(?:^|\n)\s*(?:\d+[.)、]|[①-⑩]|(?:step|步骤)\s*\d)/imu.test(text)) score++
    chunks.push({start, end, score})
    start = end
  }
  const picked = new Set<number>()
  let remaining = limit
  function take(index: number) {
    const {start, end} = chunks[index]!
    if (picked.has(index) || end - start > remaining) return
    remaining -= end - start
    picked.add(index)
  }
  for (let i = 0; chunks[i] && chunks[i]!.start < limit / 4; i++) take(i)
  const anchors = Math.floor(limit / width / 4)
  for (let i = 0; i < anchors; i++) take(Math.round(i * (chunks.length - 1) / (anchors - 1)))
  const order = chunks.map((_, i) => i).sort((i, j) => chunks[j]!.score - chunks[i]!.score || i - j)
  for (const i of order) {
    take(i)
    if (chunks[i]!.score && i + 1 < chunks.length) take(i + 1)
    if (remaining === 0) break
  }
  const ranges: Span[] = []
  for (const index of [...picked].sort((a,b) => a - b)) {
    const {start, end} = chunks[index]!, prior = ranges.at(-1)
    if (prior?.end === start) prior.end = end
    else ranges.push({start, end})
  }
  return {sourceRef, length, ranges}
}

// Provide nearby text to the next model attempt only. A hint never counts as verified evidence.
export function quoteHint(source: string, quote: string): string | undefined {
  const fragments = quote.match(/[\p{L}\p{N}][\p{L}\p{N} \t'-]{3,}/gu) ?? []
  for (const part of fragments.sort((a,b) => b.length-a.length).slice(0,8)) {
    const at = source.indexOf(part.trim())
    if (at >= 0 && part.trim().length >= 4) return source.slice(Math.max(0, at-96), at+160)
  }
}

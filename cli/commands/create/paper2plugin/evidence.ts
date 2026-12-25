// LOCKED: false
import assert from 'node:assert/strict'

export interface Span {start: number; end: number}
export interface EvidenceSpan extends Span {sourceRef: string; quote: string}
export interface MaterialWindow {sourceRef: string; length: number; ranges: Span[]}

/** The same frozen material may need a wider reading after the first window.
 * Return only unvisited continuous ranges, in source order. */
export function uncoveredMaterialWindows(windows:MaterialWindow[],sources:ReadonlyMap<string,string>,separator?:string):MaterialWindow[] {
  return windows.map(window=>{
    const source=sources.get(window.sourceRef)
    assert(source!==undefined&&source.length===window.length,'material window source changed')
    const ranges:Span[]=[]
    let offset=0
    const selected=[...window.ranges].sort((a,b)=>a.start-b.start)
    for(const part of separator?source.split(separator):[source]){
      const end=offset+part.length
      let cursor=offset
      for(const range of selected){
        if(range.end<=offset||range.start>=end)continue
        const left=Math.max(offset,range.start),right=Math.min(end,range.end)
        if(cursor<left)ranges.push({start:cursor,end:left})
        cursor=Math.max(cursor,right)
      }
      if(cursor<end)ranges.push({start:cursor,end})
      offset=end+(separator?.length??0)
    }
    return {...window,ranges}
  }).filter(window=>window.ranges.length)
}

/** Spend new reading capacity only on gaps. A fresh greedy pass with a larger
 * budget can consume space originally used by a short, already cited passage. */
export function extendRankedSpans<T extends Span>(ranked: readonly T[], initial: number, expanded = initial): T[] {
  assert(Number.isSafeInteger(initial) && initial >= 0 && Number.isSafeInteger(expanded) && expanded >= initial,
    'invalid evidence budgets')
  const kept:T[]=[], skipped:T[]=[]
  let left=initial
  for(const part of ranked){
    assert(Number.isSafeInteger(part.start) && part.start>=0 && Number.isSafeInteger(part.end) && part.end>part.start,
      'invalid evidence span')
    if(part.end-part.start>left) skipped.push(part)
    else {kept.push(part);left-=part.end-part.start}
  }
  if(expanded>initial){
    left+=expanded-initial
    for(const part of skipped)if(part.end-part.start<=left){kept.push(part);left-=part.end-part.start}
  }
  return kept
}

/** Merge overlapping source offsets, never join text across a gap or between documents. */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const merged:Span[]=[]
  for (const {start,end} of [...spans].sort((a,b)=>a.start-b.start)) {
    const prior=merged.at(-1)
    if (prior && start<=prior.end) prior.end=Math.max(prior.end,end)
    else merged.push({start,end})
  }
  return merged
}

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

// Some PDFs say only "see the appendix" in the body, then lay out a
// succession of lettered headings after the bibliography. A single bare
// initial in a reference is not enough evidence of a section boundary.
function orderedAppendices(source:string,after:number) {
  const headings=/^[ \t]{0,12}([A-Z])(?:[.:]?[ \t]{1,8}|[ \t]{0,8}\r?\n[ \t]{0,8}(?:\r?\n[ \t]{0,8})?)([A-Z][A-Za-z0-9 &/():,-]{2,78})\r?$/gm
  headings.lastIndex=after
  let first=-1,prior=-1,next=-1,count=0
  for(const match of source.matchAll(headings)) {
    if(!/[a-z]{2}|[A-Z]{3}/.test(match[2]!) || /,.*[,]|,[ \t]*$/.test(match[2]!)) continue
    const key=match[1]!.charCodeAt(0)
    if(key===65) {first=match.index;next=key;count=0}
    if(key!==next || (count && match.index-prior<32)) continue
    prior=match.index+match[0].length
    next++
    if(++count===3) return first
  }
  return -1
}

// PDF extractors often split a lettered appendix heading into two lines.
// A specific citation in the body also supports a single bare heading.
export function appendixBoundary(source:string,after:number):number {
  assert(Number.isSafeInteger(after) && after>=0 && after<=source.length)
  const body=source.slice(0,after)
  const labels=new Set([...body.matchAll(/(?:\bappendix\s+|附录\s*)([a-z])\b/gi)].map(m=>m[1]!.toUpperCase()))
  const headings=/^[ \t]{0,24}(?:(?:appendix|appendices|supplementary (?:materials?|methods?|information)|附录|补充材料)(?:[ \t]{0,24}[A-Z0-9](?:[.]\d+)*)?(?:[.：: \t-]{1,6}[^\r\n]{0,96})?|([A-Z])(?:[ \t]{0,24}\r?\n[ \t]{0,24}){1,2}[A-Z][^\r\n]{2,84})[ \t]{0,24}\r?$/gim
  headings.lastIndex=after
  for (const heading of source.matchAll(headings)) {
    const key=heading[1]
    if (!key || (labels.has(key) && /^[A-Z][\w. -]{2,84}$/.test(heading[0].trim().split('\n').at(-1)!.trim())))
      return heading.index
  }
  // A cited anchor takes precedence over a guessed earlier start, as
  // two-column extraction can interleave this page with the bibliography.
  return /\b(?:appendix|appendices|supplementary (?:materials?|methods?|information|tables?))\b|附录|补充材料/i.test(body)
    ?orderedAppendices(source,after):-1
}

// An internal table reference is a navigation hint only. Preserve exact
// offsets, and never infer a rule from the presence of a caption.
export function linkedTableCaptions(source:string,context:string) {
  const references=new Set<string>()
  const mention=/(?:\btables?(?=\s|\d)|表)[ \t\r\n]{0,8}([A-Z]?[0-9]{1,4}(?:[ \t]{0,4}(?:,|、|&|and\b|和|与)[ \t\r\n]{0,6}[A-Z]?[0-9]{1,4}){0,12})(?![a-z0-9]|\.\d)/gi
  const heading=/^[ \t]{0,12}(?:Table(?=\s|\d)|表)[ \t]{0,8}([A-Z]?[0-9]{1,4})[ \t]{0,4}[:.：](?!\d)[ \t]{0,8}\S[^\r\n]{0,180}/gim
  const captions=[...source.matchAll(heading)]
  if(!captions.length) return []
  const collect=(text:string,skip?:Set<number>)=>{
    for(const m of text.matchAll(mention)) {
      if(skip?.has(m.index)) continue
      for(const id of m[1]!.match(/[A-Z]?[0-9]{1,4}/gi)!) references.add(id.toUpperCase())
    }
  }
  const starts=new Set(captions.map(m=>m.index+m[0].length-m[0].trimStart().length))
  collect(source,starts)
  if(context!==source) collect(context)
  return captions.filter(m=>references.has(m[1]!.toUpperCase())).map(m=>({
    id:m[1]!.toUpperCase(),start:m.index,end:m.index+m[0].length,
  }))
}

// A caption can be ineligible as evidence even when the surrounding rows
// are useful. Return locations only, excluding the caption itself. Callers
// must still approve each complete paragraph within these limits.
export function tableNeighborRanges(source:string, captions:readonly Span[]):Span[] {
  return tableRanges(source,captions,2800)
}

function tableRanges(source:string, captions:readonly Span[],radius:number):Span[] {
  if(!captions.length)return []
  const edges=/^[ \t]{0,12}(?:(?:Table|Figure|Fig\.?|表|图)[ \t]{0,8}[A-Z]?[0-9]{1,4}[ \t]{0,4}[:.：](?!\d)|(?:Appendix|Supplementary|References|Example|Instructions|Prompt)\b|[A-Z](?:\.\d{1,3}){1,3}[ \t]{1,6}[A-Z])[^\r\n]*/gim
  const ranges:Span[]=[]
  let cursor=0,priorEnd=0,next=edges.exec(source)
  for(const {start,end} of captions) {
    assert(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&cursor<=start&&start<end&&end<=source.length)
    cursor=end
    while(next && next.index<start) {
      priorEnd=edges.lastIndex
      next=edges.exec(source)
    }
    assert(next?.index===start && edges.lastIndex>=end,'Expected a table caption at this source offset.')
    const lower=Math.max(priorEnd,start-radius)
    if(lower<start)ranges.push({start:lower,end:start})
    priorEnd=edges.lastIndex
    next=edges.exec(source)
    const upper=Math.min(next?.index??source.length,priorEnd+radius)
    if(priorEnd<upper)ranges.push({start:priorEnd,end:upper})
  }
  return mergeSpans(ranges)
}

// PDF columns can place a row heading between two levels of the same
// scale. Locate whole blocks only. Never infer a missing level, attach
// an unrelated sentence, or reorder the original text. Callers still
// have to review content and bind these offsets to the source digest.
export function labelledScaleRanges(source:string,captions:readonly Span[]):Span[] {
  const result:Span[]=[]
  for (const region of tableRanges(source,captions,8192)) {
    const candidates:Array<Span & {label:string;levels:string}>=[]
    let rows:Array<Span & {score:number}>=[],label='',labelAfter=0,invalid=false
    function finish() {
      if (!invalid && label && labelAfter<rows.length && rows.length>=3 && rows.length<=11) {
        const step=rows[1]!.score-rows[0]!.score
        const first=rows[0]!,last=rows.at(-1)!
        if (Math.abs(step)===1 && Math.min(first.score,last.score)<=1 &&
          rows.every((r,i)=>r.score===first.score+i*step)) {
          candidates.push({start:first.start,end:last.end,label,levels:rows.map(r=>r.score).join(',')})
        }
      }
      rows=[];label='';invalid=false
    }
    for (const m of source.slice(region.start,region.end).matchAll(/[^\n]+|\n/g)) {
      if (m[0]==='\n') continue
      const start=region.start+m.index, end=start+m[0].length
      if ((start && source[start-1]!=='\n') || (end!==source.length && source[end]!=='\n')) {
        invalid=true
        continue
      }
      const line=m[0].trim()
      const row=/^(?:[*†‡⋆]\s*)?(10|[0-9])\s*(?:=|:|：|–)\s*[^\d\s].{7,419}[.!?。！？]$/u.exec(line)
      if (row) {
        rows.push({start,end,score:Number(row[1])})
      } else if (!line || /^[*†‡⋆]$/u.test(line)) {
        continue
      } else if (/^[\p{L}][\p{L} \t-]{1,40}[*†‡⋆]?$/u.test(line) && rows.length) {
        if (label) invalid=true
        labelAfter=rows.length
        label=line.replace(/[*†‡⋆]$/u,'').toLowerCase()
      } else {
        if (/^\d{1,2}\s*[=:：–]/u.test(line))invalid=true
        finish()
      }
    }
    finish()
    // A second distinct heading with the exact same level sequence is
    // necessary to disambiguate an ordinal scale from numbered prose.
    if (new Set(candidates.map(c=>c.label)).size<2 || new Set(candidates.map(c=>c.levels)).size!==1)continue
    if (new Set(candidates.map(c=>c.label)).size!==candidates.length)continue
    result.push(...candidates.map(({start,end})=>({start,end})))
  }
  return result
}

export const evidenceTerms = (text: string) => {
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
  const wanted = evidenceTerms(query)
  const chunks: Array<Span & {score: number}> = []
  for (let start = 0; start < length;) {
    let end = Math.min(length, start + width)
    const newline = start + source.slice(start, end).lastIndexOf('\n')
    if (end < length && newline >= start + width * 0.8) end = newline + 1
    if (end < length && /[\uD800-\uDBFF]/.test(source[end - 1]!)) end--
    const text = source.slice(start, end)
    let score = 0
    for (const word of evidenceTerms(text)) if (wanted.has(word)) score += 2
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
  if (sourceRef==='appendix') {
    // Captions may precede or follow a PDF table. Search both sides without
    // consuming the remaining budget for other relevant sections.
    let allowance=remaining-Math.max(width,Math.floor(remaining/3))
    const selected:number[]=[]
    let i=0
    for(const caption of linkedTableCaptions(source,query)) {
      while(chunks[i]!.end<=caption.start)i++
      if(selected.at(-1)!==i)selected.push(i)
    }
    for(const offset of [0,-1,1]) for(const anchor of selected) {
      const index=anchor+offset,chunk=chunks[index]
      if(!chunk || picked.has(index) || chunk.end-chunk.start>allowance)continue
      take(index)
      allowance-=chunk.end-chunk.start
    }
  }
  const order = chunks.map((_, i) => i).sort((i, j) => chunks[j]!.score - chunks[i]!.score || i - j)
  for (const i of order) {
    take(i)
    if (chunks[i]!.score && i + 1 < chunks.length) take(i + 1)
    if (remaining === 0) break
  }
  const ranges=mergeSpans([...picked].map(index=>chunks[index]!))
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

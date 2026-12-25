// LOCKED: false
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {intakeHash,readIntakeFile} from '../../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {object,parseUnambiguousJson} from '../../metaharness/manifest.js'
import {capturePaper, type PaperMaterial} from './index.js'
import {methodPassages,methodPassageSpans} from './paper-scope.js'
import {evidenceTerms,uncoveredMaterialWindows,type MaterialWindow,type Span} from './evidence.js'

// A range map contains offsets, never supplied quotations, code or paths.
// Account for the exact bytes of both the document and the original extract.
const hashes=['documentSha256','textSha256','materialSha256','rangesSha256'] as const
const validHash=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)
export const maxRuleSupplementChars=512*1024

function readSpans(raw:unknown,source:string):Span[] {
  assert(Array.isArray(raw) && raw.length && raw.length<=4096,'expected reviewed source ranges')
  let last=0
  const boundary=(n:unknown):n is number=>typeof n==='number' && Number.isSafeInteger(n) && n>=last &&
    n<=source.length && !(n>0 && /[\uD800-\uDBFF]/.test(source[n-1]!))
  return raw.map(row=>{
    const {start,end}=object(row,['start','end'])
    assert(boundary(start) && boundary(end) && start<end,'invalid, overlapping or unsorted source ranges')
    last=end
    return {start,end}
  })
}

// Only the additional, explicitly reviewed spans can leave the local reader.
// Never silently fill a skipped gap or replace earlier evidence.
function verifiedRanges(document:PaperMaterial,material:PaperMaterial,raw:unknown) {
  const {schemaVersion,documentSha256,textSha256,materialSha256,original,reviewed}=object(raw,
    ['schemaVersion','documentSha256','textSha256','materialSha256','original','reviewed'])
  const {text}=document
  assert(schemaVersion===1 && validHash(document.sha256) && documentSha256===document.sha256 &&
    textSha256===intakeHash(text) && materialSha256===material.sha256 && materialSha256===intakeHash(material.text) &&
    !material.repoProbe && !material.referenceOnly,'paper document or extract changed')
  const earlier=readSpans(original,text),wider=readSpans(reviewed,text)
  assert(earlier.map(r=>text.slice(r.start,r.end)).join('\n\n').trim()===material.text,
    'original ranges do not reproduce the reviewed paper')
  return {earlier,wider,documentSha256,textSha256,materialSha256}
}

// A quote in a frozen extract can span two original fragments joined by
// blank lines. Map each side back independently. A repeated quotation cannot
// identify a unique gap. Only the caller's reviewed citation text is used.
function citationEdges(text:string,earlier:Span[],anchors:readonly string[]) {
  assert(anchors.length<=64 && anchors.every(s=>typeof s==='string' && s.trim() && s.length<=4096),
    'invalid reviewed search anchors')
  const edges:{start:number;end:number;inside:boolean}[]=[]
  if(!anchors.length)return edges
  const projected=earlier.map(({start,end})=>text.slice(start,end)).join('\n\n')
  const quotes=[...new Set(anchors)].flatMap(quote=>{
    const start=projected.indexOf(quote)
    assert(start>=0,'citation is not in the frozen extract')
    return projected.indexOf(quote,start+1)<0?[{start,end:start+quote.length}]:[]
  })
  let offset=0
  for(const [i,fragment] of earlier.entries()){
    const end=offset+fragment.end-fragment.start
    const next=earlier[i+1]
    if(next && fragment.end<next.start){
      const inside=quotes.some(q=>q.start<end && q.end>end+2)
      const adjacent=inside||quotes.some(q=>q.start<end && q.end>=end-16 ||
        q.start<=end+18 && q.end>end+2)
      if(adjacent)edges.push({start:fragment.end,end:next.start,inside})
    }
    offset=end+2
  }
  return edges
}

// Locate missing definitions on the maintainer's machine. An offset is a
// reading suggestion only. The caller must review it before ruleSupplement
// can make any additional text visible to an author or a reviewer.
export function locateRuleGaps(document:PaperMaterial,material:PaperMaterial,raw:unknown,reference:string,context='',
    anchors:readonly string[]=[]) {
  const {earlier,wider}=verifiedRanges(document,material,raw)
  const text=document.text,sourceRef='paper:1',sources=new Map([[sourceRef,text]])
  const needle=reference.trim().toLowerCase()
  assert(needle.length>=2&&needle.length<=100&&context.length<=16_384,'invalid rule search context')
  let index=0
  for(const span of earlier){
    while(index<wider.length&&wider[index]!.end<=span.start)index++
    const covered=wider[index]
    assert(covered&&covered.start<=span.start&&span.end<=covered.end,'review map dropped an original passage')
  }
  const windows=uncoveredMaterialWindows([{sourceRef,length:text.length,ranges:wider}],sources)
  const edges=citationEdges(text,earlier,anchors)
  let edge=0
  const symbol=/^[a-z][a-z0-9_-]*$/.test(needle)
  // A derived field name often has no verbatim equivalent in the paper.
  // Require a majority of at least two terms to avoid broadening a search
  // for short symbols or for a single generic suffix.
  const terms=symbol?evidenceTerms(needle.replace(/[_-]/g,' ')):new Set<string>()
  const focus=terms.size>=2?terms:evidenceTerms(needle),related=evidenceTerms(context)
  const hits=methodPassageSpans(windows,sources).flatMap(({start,end,quote})=>{
    const words=evidenceTerms(quote)
    let matched=0,shared=0
    for(const word of words){
      if(focus.has(word))matched++
      else if(related.has(word))shared++
    }
    // A short metric name should not match unrelated longer words.
    const literal=symbol?quote.toLowerCase().match(/[a-z][a-z0-9_-]*/g)?.includes(needle)===true:
      quote.toLowerCase().includes(needle)
    while(edge<edges.length && edges[edge]!.end<=start)edge++
    const gap=edges[edge]
    // Don't suggest an entire skipped section just because its ends touch
    // a quote. Longer gaps still need search terms away from the edges.
    const citation=gap && start>=gap.start && end<=gap.end &&
      (start-gap.start<360 || gap.end-end<360) ? gap.inside?'split':'adjacent' : undefined
    if(!citation&&!literal&&(!matched||matched<=focus.size/2))return []
    const whole=citation && gap && !text.slice(gap.start,start).trim() && !text.slice(end,gap.end).trim()
    return [{start,end,sha256:intakeHash(quote),literal,matched,shared,...(citation?{citation}:{}),
      ...(whole?{wholeGap:true}:{})}]
  })
  const priority=(v?:string)=>v==='split'?3:v==='adjacent'?1:0
  return hits.sort((a,b)=>priority(b.citation)-priority(a.citation)||Number(b.literal)-Number(a.literal)||
    b.matched-a.matched||Number(!!b.wholeGap)-Number(!!a.wholeGap)||b.shared-a.shared||a.start-b.start)
}

export function ruleSupplement(document:PaperMaterial,material:PaperMaterial,raw:unknown) {
  const {earlier,wider,documentSha256,textSha256,materialSha256}=verifiedRanges(document,material,raw)
  const {text}=document
  let i=0
  const pieces:{start:number;quote:string}[]=[]
  const add=(start:number,end:number)=>{
    if(end>start && text.slice(start,end).trim()) pieces.push({start,quote:text.slice(start,end)})
  }
  for(const range of wider) {
    let pos=range.start
    while(i<earlier.length && earlier[i]!.start<range.end) {
      const prev=earlier[i++]!
      assert(prev.start>=pos && prev.end<=range.end,'expanded source must preserve all original passages')
      add(pos,prev.start)
      pos=prev.end
    }
    add(pos,range.end)
  }
  assert(i===earlier.length,'expanded source dropped original passages')
  const meta={documentSha256,textSha256,materialSha256,rangesSha256:snapshotDigest(raw)}
  return parseSupplement({...meta,pieces,digest:snapshotDigest({...meta,pieces})})
}

export function parseSupplement(raw:unknown) {
  const row=object(raw,[...hashes,'digest','pieces'])
  const {documentSha256,textSha256,materialSha256,rangesSha256,digest}=row
  assert(validHash(documentSha256) && validHash(textSha256) && validHash(materialSha256) && validHash(rangesSha256) &&
    validHash(digest) && Array.isArray(row.pieces) && row.pieces.length>0 && row.pieces.length<=4096,
    'invalid paper supplement')
  let end=0,total=0
  const pieces=row.pieces.map(value=>{
    const {start,quote}=object(value,['start','quote'])
    assert(typeof start==='number' && Number.isSafeInteger(start) && start>=end &&
      typeof quote==='string' && quote.trim() && start+quote.length<=8*1024*1024,'invalid paper source span')
    end=start+quote.length
    total+=quote.length
    return {start,quote}
  })
  const body={documentSha256,textSha256,materialSha256,rangesSha256,pieces}
  assert(total<=maxRuleSupplementChars && snapshotDigest(body)===digest,'changed or oversized paper supplement')
  return {...body,digest}
}

export type RuleSupplement=ReturnType<typeof parseSupplement>
export function supplementReceipt({pieces,...receipt}:RuleSupplement) {
  return {...receipt,characters:pieces.reduce((n,p)=>n+p.quote.length,0)}
}

// The original remains paper:1. Only explicitly reviewed gaps become paper:2.
// The role assessor and independent check author get the same projection.
export const excerptBreak='\n\n[原文不连续]\n\n'
export function mechanismMaterials(materials:PaperMaterial[],supplement?:RuleSupplement):PaperMaterial[] {
  if(!supplement)return materials
  const extra=parseSupplement(supplement),original=materials[0]
  assert(materials.length===1 && original && !original.repoProbe && !original.referenceOnly &&
    original.sha256===extra.materialSha256 && intakeHash(original.text)===original.sha256,
    'mechanism supplement does not match the original extract')
  const text=extra.pieces.map(p=>p.quote).join(excerptBreak)
  const sha256=intakeHash(text)
  assert(sha256!==original.sha256,'duplicate mechanism source')
  return [original,{name:'reviewed-'+extra.rangesSha256+'.txt',sha256,text,source:'user-provided:'+extra.documentSha256}]
}

// Only actual, individually reviewed source spans may furnish a passage.
// The inserted separation marker is never part of evidence.
export function splitSupplementWindow(window:MaterialWindow,extra:RuleSupplement):MaterialWindow {
  if(window.sourceRef!=='paper:2')return window
  let start=0
  const spans:Span[]=[]
  for(const {quote} of extra.pieces){
    const end=start+quote.length
    spans.push({start,end})
    start=end+excerptBreak.length
  }
  const ranges=window.ranges.flatMap(range=>spans.flatMap(span=>{
    const start=Math.max(range.start,span.start),end=Math.min(range.end,span.end)
    return start<end?[{start,end}]:[]
  }))
  assert(spans.at(-1)?.end===window.length,'supplement projection changed')
  return {...window,ranges}
}

export function preservesRuleSupplement(before:RuleSupplement,after:RuleSupplement) {
  return before.documentSha256===after.documentSha256&&before.textSha256===after.textSha256&&
    before.materialSha256===after.materialSha256&&before.pieces.every(piece=>after.pieces.some(next=>{
      const offset=piece.start-next.start
      return offset>=0&&next.quote.slice(offset,offset+piece.quote.length)===piece.quote
    }))
}

export function additionalPassages(material:PaperMaterial,extra:RuleSupplement) {
  assert(material.sha256===extra.materialSha256 && intakeHash(material.text)===extra.materialSha256,
    'supplement belongs to another extract')
  const sourceRef='paper:1'
  return extra.pieces.flatMap(({quote})=>methodPassages(
    [{sourceRef,length:quote.length,ranges:[{start:0,end:quote.length}]}],new Map([[sourceRef,quote]])))
}

export type RuleFiles={from:string;ranges:string}

export async function captureRuleSupplement(files:RuleFiles,materials:PaperMaterial[]) {
  assert(materials.length===1,'additional rule evidence requires a single extracted paper')
  const bytes=await readIntakeFile(resolve(files.ranges),false,512*1024)
  return ruleSupplement(await capturePaper(files.from),materials[0]!,parseUnambiguousJson(bytes!.toString('utf8')))
}

// A consistent digest in an imported cases file does not authenticate a quotation.
// Recover the same ranges before a new execution or a dispute reaches any author.
export async function verifyRuleSupplement(extra:RuleSupplement|undefined,files:RuleFiles|undefined,materials:PaperMaterial[]) {
  if (!extra) {
    assert(!files,'固定用例未引用补读材料，不能变更既有用例的材料。只为核对原判据补读时，请对原 --cases 使用 --repair、--from 和 --rule-ranges。')
    return
  }
  assert(files,'请用 --from 原件 --rule-ranges 原范围文件核对固定用例中的补读段落。')
  const source=await captureRuleSupplement(files,materials)
  assert(isDeepStrictEqual(extra,source),'固定用例的补读引文、原件或范围不匹配。保留原用例，请核对材料。')
}

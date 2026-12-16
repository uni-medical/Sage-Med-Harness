import {digest,ensure} from './contracts.js'
import {observeToolResult} from './observations.js'
import {isBusinessSuccess,isRequestEchoKey} from './tool-evidence.js'

// Accession versions matter. Only a labelled value can be a PMID.
const references = /\b(?:(?:PMID["']?\s*[:：#=]?\s*["']?|(?<=<)PMID(?:\s+Version="\d+")?>\s*|pubmed\.ncbi\.nlm\.nih\.gov\/)([1-9]\d{0,8})|NCT\d{8}|VCV\d{9}(?:\.\d+)?)\b(?!\.\d)/gi
// UniProt accessions are uppercase. Exclude CSS colors and TNM staging labels.
const protein = /\b(?!T[0-4]N[0-3]M[01]\b)(?:[OPQ]\d[A-Z0-9]{3}\d|[A-NR-Z]\d(?:[A-Z][A-Z0-9]{2}\d){1,2})(?:-\d+)?\b(?!\.\d)/g
const patterns = [references,protein]
const MAX_IDS = 128

// Strip only paired tags. A literal opening tag in prose must not hide later
// citations or trigger repeated searches to the end of a large document.
function visibleText(text) {
  if (!text.includes('<')) return text
  const open = new Map(), parts = []
  let start = 0
  for (const tag of text.matchAll(/<(script|style)(?:\s[^<>]*)?>|<\/(script|style)\s*>/gi)) {
    if (tag[1]) {
      open.set(tag[1].toLowerCase(),tag.index)
      continue
    }
    const from = open.get(tag[2].toLowerCase())
    if (from===undefined) continue
    parts.push(text.slice(start,from))
    start = tag.index+tag[0].length
    open.clear()
  }
  parts.push(text.slice(start))
  return parts.join(' ')
}

function identifiers(text) {
  const visible = visibleText(text)
  const positions = new Map()
  for (const pattern of patterns) {
    for (const m of visible.matchAll(pattern)) {
      if (pattern===protein && visible[m.index-1]==='#' && /^[A-F0-9]{6}$/.test(m[0])) continue
      const id = m[1] ? 'PMID:'+m[1] : m[0].toUpperCase()
      if (!positions.has(id)) positions.set(id,m.index)
      if (positions.size>MAX_IDS) break
    }
  }
  return [...positions.keys()].sort((a,b)=>positions.get(a)-positions.get(b))
}

export function sourceRule(input) {
  if (input.verifySources===undefined && input.requiredIds===undefined) return {}
  ensure(input.verifySources===undefined || input.verifySources===true,'Enable source verification or omit it')
  const raw = input.requiredIds ?? []
  ensure(Array.isArray(raw) && raw.length<=32 && (raw.length || input.verifySources===true),'Expected source identifiers')
  const requiredIds = raw.map(id=>{
    ensure(typeof id==='string' && id.length<=64 && patterns.some(p=>id.match(p)?.[0]===id),'Unsupported source identifier. Use PMID:<digits> in requiredIds, never bare numbers. For open searches omit requiredIds and set verifySources:true. The JSON answer may still use a numeric pmid.')
    return identifiers(id)[0]
  })
  ensure(new Set(requiredIds).size===requiredIds.length,'Duplicate source identifier')
  return {verifySources:true,requiredIds}
}

function failed(obj) {
  return obj && typeof obj==='object' && (obj.ok===false || obj.success===false || obj.isError ||
    obj.error || obj.truncated || /^(?:error|failed|cancelled|aborted|timeout|not[-_ ]found|no[-_ ]results?|[45]\d\d)$/i.test(obj.status) ||
    (typeof obj.status==='number' && (obj.status<200 || obj.status>=300)))
}

// Discard request and diagnostic fields only in tool results. The deliverable
// itself must be checked even when an ID appears under one of these names.
function nonEvidenceKey(key) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g,'')
  return isRequestEchoKey(key) || /^(?:requested|search|query|warning|error|missing|notfound)/.test(normalized) ||
    /^(?:finalurl|metadata|meta|echo|terms|phrasesnotfound|fieldsnotfound)$/.test(normalized)
}

function emptyResult(value) {
  return value.count===0 || value.count==='0' || value.found===false ||
    [value.idlist,value.results,value.hits].some(items=>Array.isArray(items) && !items.length)
}

function diagnostic(text) {
  // A statement such as “a difference was not found” is ordinary abstract text.
  return /^\s*(?:404\b|(?:error|failed)(?:\s*[:=-]|$)|(?:failed to|not found|no (?:matching )?(?:records?|results?))\b|(?:query|request)\s*[:=])/i.test(text) ||
    /^\s*(?:PMID\s*[:#]?\s*\d+|NCT\d{8}|VCV\d+(?:\.\d+)?|[A-Z]\d[A-Z0-9]{4,8})\s*[:,-]?\s*(?:was )?not found\b/i.test(text)
}

function collect(value,ids,receipt,depth=0,pmid=false) {
  if (ids.size>MAX_IDS) return
  if (depth>32) {
    ensure(receipt,'Citation data nested too deeply')
    return
  }
  if (pmid && (typeof value==='string' || typeof value==='number') && /^[1-9]\d{0,8}$/.test(String(value).trim())) {
    ids.add('PMID:'+String(value).trim())
  } else if (typeof value==='string') {
    if (receipt && diagnostic(value)) return
    if (/^\s*[\[{]/.test(value)) {
      let parsed
      try { parsed=JSON.parse(value) } catch { /* Markdown may start with a bracket. */ }
      if (parsed) return collect(parsed,ids,receipt,depth+1,pmid)
    }
    for (const id of identifiers(value)) {
      ids.add(id)
      if (ids.size>MAX_IDS) break
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collect(item,ids,receipt,depth+1,pmid)
      if (ids.size>MAX_IDS) break
    }
  } else if (value && typeof value==='object') {
    if (receipt && (failed(value) || emptyResult(value))) return
    for (const [key,item] of Object.entries(value)) {
      if (receipt && nonEvidenceKey(key)) continue
      if (!receipt) for (const id of identifiers(key)) ids.add(id)
      const pmidField = /(?:^|_)pmids?$/i.test(key) || /[a-z0-9](?:Pmids?|PMIDs?)$/.test(key)
      collect(item,ids,receipt,depth+1,pmidField)
      if (ids.size>MAX_IDS) break
    }
  }
}

// A numeric uid alone has no namespace. Bind it to both the original request
// and the final NCBI endpoint, and require a matching PubMed article record.
function pubmedSummary(body,args,ids) {
  const data = body.json, result = data?.result
  if (body.status!==200 || data?.header?.type!=='esummary' || !Array.isArray(result?.uids) ||
      [data,data.header,result].some(v=>failed(v) || emptyResult(v))) return
  let url
  try {
    const request = typeof args==='string' ? JSON.parse(args) : args
    // Only a bodyless GET binds all database and id selectors to this URL.
    if ((request.method!==undefined && request.method!=='GET') ||
        request.body!==undefined || request.bodyText!==undefined) return
    url = new URL(body.finalUrl)
    if (new URL(request.url).href!==url.href) return
  } catch { return }
  const params = url.searchParams
  if (url.origin!=='https://eutils.ncbi.nlm.nih.gov' || url.username || url.password ||
      url.pathname!=='/entrez/eutils/esummary.fcgi' || params.getAll('db').length!==1 ||
      params.get('db')!=='pubmed' || [...params.keys()].some(k=>k!=='db' && k.toLowerCase()==='db')) return
  const requested = new Set(params.getAll('id').flatMap(s=>s.split(',')))
  for (const id of result.uids) {
    if (typeof id!=='string' || !/^[1-9]\d{0,8}$/.test(id) || !requested.has(id)) continue
    const item = result[id]
    if (item?.uid!==id || failed(item) || emptyResult(item) || typeof item.title!=='string' ||
        !item.title.trim() || diagnostic(item.title) || !Array.isArray(item.articleids)) continue
    const pubmed = item.articleids.filter(a=>a?.idtype==='pubmed')
    if (pubmed.length===1 && pubmed[0].value===id && !failed(pubmed[0])) ids.add('PMID:'+id)
    if (ids.size>MAX_IDS) break
  }
}

function receipts(session,seq) {
  const calls = new Map(), results = new Map(), evidence = new Map()
  for (const event of session.ownEvents?.() ?? session.snapshotEvents?.() ?? []) {
    if (!Number.isSafeInteger(event.seq) || event.seq<seq || event.surfaceOp?.op==='replace') continue
    const {message,callId} = event.data ?? {}
    const resultId = message?.toolCallId ?? message?.source?.callId
    if (event.type==='tool/call' && callId) calls.set(callId,calls.has(callId) ? null : event)
    if (event.type==='tool/result' && resultId) results.set(resultId,results.has(resultId) ? null : event)
  }
  for (const [callId,call] of calls) {
    const result = results.get(callId)
    if (!call || !result || result.seq<=call.seq || typeof callId!=='string' || callId.length>256) continue
    const {name} = call.data, {message,meta} = result.data
    const http = name==='med_http_query'
    // Free and managed MCP tools are absent from the paid-service authorization map.
    // Require a native settled call in the MCP namespace, including for those tools.
    if (!http && name!=='web_fetch' && !/^mcp__[\w-]+__[\w-]+$/.test(name)) continue
    if (failed(meta) || failed(result.data) || failed(call.data) || message.isError || (message.source?.callId && message.source.callId!==callId) ||
      (result.data.status && result.data.status!=='completed') ||
      [call.data,meta,result.data].some(d=>['failed','not-dispatched','outcome-unknown'].includes(d?.dispatchDisposition)) ||
      !Array.isArray(message.content) || message.content.some(c=>!c)) continue
    const parts = message.content.filter(c=>c.type==='text' && typeof c.text==='string').map(c=>c.text)
    const text = parts.join('\n')
    if (text.length>524288 || !isBusinessSuccess({status:'completed',observation:observeToolResult({name},message,meta)},
      {text,isError:message.isError})) continue
    // Joining multiple JSON blocks before parsing would turn echo fields back into plain evidence.
    const ids = new Set()
    if (http) {
      let body
      try { body=JSON.parse(text) } catch { continue }
      if (failed(body) || body?.ok!==true || !Number.isInteger(body.status)) continue
      pubmedSummary(body,call.data.arguments,ids)
      collect(body.json ?? body.text,ids,true)
    } else {
      collect(parts,ids,true)
    }
    if (!ids.size) continue
    const receipt = {callId,tool:name,resultDigest:digest(text)}
    for (const id of ids) if (!evidence.has(id)) evidence.set(id,receipt)
  }
  return evidence
}

export function sourceChecks(outputs,session,seq) {
  const targets = outputs.filter(o=>o.rule.verifySources)
  if (!targets.length) return []
  const evidence = receipts(session,seq)
  return targets.flatMap(({source,rule,text})=>{
    const ids = new Set()
    let value = text
    try { value=JSON.parse(text) } catch { /* Plain text */ }
    collect(value,ids,false)
    const checks = rule.requiredIds.map(name=>({source,dimension:'sources',kind:'required-id',name,
      passed:ids.has(name) && evidence.has(name)}))
    const matches = [...ids].map(id=>({id,receipt:evidence.get(id) ?? null}))
    checks.push({source,dimension:'sources',kind:'citations',matches,
      passed:ids.size>0 && ids.size<=MAX_IDS && matches.every(m=>m.receipt)})
    return checks
  })
}

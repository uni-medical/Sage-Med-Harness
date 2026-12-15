import {revisionDigest} from './task-refinement.js'

// Reuse the session's native verify calls. Do not copy earlier drafts into the
// creator store, poll them with the summary, or read the current task files.
function parse(value) {
  if (typeof value!=='string') return value
  try { return JSON.parse(value) } catch { return null }
}

function turnRecords(session) {
  const records = new Map()
  let current
  for (const event of session.ownEvents?.() ?? session.snapshotEvents?.() ?? []) {
    if (!Number.isSafeInteger(event.seq) || event.seq<(session.inheritedEventCount ?? 0) ||
        event.surfaceOp?.op==='replace') continue
    const {type,data,seq} = event
    if (type==='turn/start') {
      current = {seq,turn:data?.turn,calls:new Map(),results:new Map()}
      continue
    }
    if (type==='turn/end') { current=null; continue }
    if (!current || !Number.isSafeInteger(current.turn) || current.turn<1 ||
        (data?.turn!==undefined && data.turn!==current.turn)) continue
    if (type==='user/message' && data?.source?.kind==='user') current.request=true
    if (!current.request) continue
    if (type==='tool/call' && data?.name==='med_task_refine' && data.callId) {
      const args = parse(data.arguments)
      if (args?.action!=='verify' || !Number.isSafeInteger(args.round) || args.round<0) continue
      current.calls.set(data.callId,current.calls.has(data.callId) ? null : {args,seq})
    }
    if (type!=='tool/result') continue
    const msg = data?.message, id = msg?.toolCallId ?? msg?.source?.callId
    const call = current.calls.get(id)
    if (!call || seq<=call.seq || msg?.isError || (msg?.source?.callId && msg.source.callId!==id) ||
        (data.status && data.status!=='completed') || msg?.content?.[0]?.type!=='text') continue
    current.results.set(id,current.results.has(id) ? null : msg.content[0].text)
    records.set(current.turn,current)
  }
  return records
}

const note = value=>typeof value==='string' && value.length<=480 ? value : undefined
export function answerHistory(session,row,selected) {
  const records = turnRecords(session)
  const turns = [...records.keys()].reverse()
  const turn = selected ?? turns[0], record = records.get(turn)
  const versions = []
  if (!record) return {turns,versions}
  const saved = row.turn===turn && row.seq===record.seq ? row : null
  let bestRevision, priorFiles, incomplete=false
  for (const [id,content] of record.results) {
    const args = record.calls.get(id)?.args
    if (!args || !content || content.length>1024*1024) { incomplete=true; continue }
    const result = parse(content), latest = result?.latest
    if (!latest || result.turn!==turn || latest.round!==args.round || result.round!==args.round) continue
    const {round,files,kept} = latest
    const text = args.text ?? (latest.selfReviewed ? versions[bestRevision]?.text : '')
    if (round!==versions.length || typeof text!=='string' || text.length>64000 ||
        typeof kept!=='boolean' || result.bestRevision!==(kept ? round : bestRevision) ||
        !Array.isArray(files) || files.length>8 ||
        files.some(f=>typeof f?.path!=='string' || !/^[a-f0-9]{64}$/.test(f.sha256)) ||
        revisionDigest(text,files)!==latest.digest ||
        (saved && saved.revisions[round]?.digest!==latest.digest)) { incomplete=true; continue }
    const changedFiles = files.filter((f,i)=>priorFiles?.[i]?.sha256!==f.sha256).map(f=>f.path)
    versions.push({round,text,kept,comparedTo:bestRevision,changedFiles,
      failed:latest.checks?.some(c=>!c.passed) ?? false,
      independent:result.verification?.independentReview==='passed' && kept,
      ...(latest.selfReviewed ? {checked:note(args.review?.checked),correction:note(args.review?.correction)} : {})})
    if (kept) { bestRevision=round; priorFiles=files }
  }
  // Never reconstruct missing rounds from the final assistant message.
  if (saved && versions.length!==saved.revisions.length) incomplete=true
  return {turns,turn,versions,bestRevision:incomplete ? undefined : bestRevision,incomplete}
}

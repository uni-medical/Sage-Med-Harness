import {scoreText} from './scoring.js'

// Observations never enter summarize(), the frozen comparison digest or decide().
// Only typed JSON quality checks contribute to the business metric. Evaluate
// the raw scoring target before any legacy extraction of embedded JSON.
const jsonChecks = task => (task.checks ?? []).filter(check=>check.type.startsWith('json-'))
export function observeJson(task,text,evaluation) {
  if (evaluation.mode!=='checks' || typeof text!=='string' || !text.trim()) return null
  const typed=jsonChecks(task)
  if (!typed.length) return null
  const checks=typed.filter(c=>evaluation.protocol!=='rsi-v3'||c.role==='quality')
  // A JSON gate can fail on a well-formed but wrong answer. Exclude gates
  // from parsing validity and never promote a gate to an answer score.
  const input={checks:(checks.length?checks:[typed[0]]).map(c=>({...c,role:'quality'}))}
  const score=raw=>scoreText(input,raw,{protocol:'rsi-v3',strictJson:true})
  try {
    const strict=score(text)
    let decoded=strict
    // A single fenced answer may have a link or prose outside it. Never
    // cherry-pick an answer from multiple blocks or repair invalid JSON.
    if (!strict.valid && text.split('```',4).length===3) {
      const block=text.match(/(?:^|\n)[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*(?:\r?\n|$)/i)
      if (block) decoded=score(block[1])
    }
    return {formatCompliance:strict.valid?1:0,businessQuality:checks.length&&decoded.valid?decoded.quality:null}
  } catch {
    // Diagnostic parsing must not turn a completed trial into a failed trial.
    return null
  }
}

const tokenKeys=['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','totalTokens','reasoningTokens']
const count=n=>Number.isSafeInteger(n)&&n>=0
const amount=n=>Number.isFinite(n)&&n>=0
function sum(values,valid) {
  if (!values.length || !values.every(valid)) return null
  const total=values.reduce((a,b)=>a+b,0)
  return valid(total)?total:null
}

// A missing counter is independent of the others. Preserve a reported total
// even if the provider omitted cache details. Never price tokens locally.
export function aggregateUsage(reports) {
  const out={}
  for (const key of tokenKeys) out[key]=sum(reports.map(u=>u?.[key]),count)
  const currency=reports[0]?.currency
  const cost=typeof currency==='string' && /^[A-Z]{3}$/.test(currency) &&
    reports.every(u=>u?.currency===currency) ? sum(reports.map(u=>u.cost),amount) : null
  return {...out,cost,currency:cost===null?null:currency}
}

export function observeResources(runs) {
  const usage=r=>r.directUsage??r.usage
  const complete=runs.length>0 && runs.every(r=>usage(r)?.complete===true)
  const reports=complete?runs.map(r=>{
    if (r.observedUsage) return r.observedUsage
    const retry=r.emptyAnswerRetry
    return retry?aggregateUsage([retry.usage,retry.secondUsage]):usage(r)
  }):[]
  const elapsedMs=sum(runs.map(r=>r.directUsage?r.directElapsedMs:r.elapsedMs),amount)
  return {runs:runs.length,complete,elapsedMs,...aggregateUsage(reports)}
}

export function observeAttempt(attempt,contract) {
  const jsonTasks=contract.evaluation.mode==='checks'?contract.tasks.filter(t=>jsonChecks(t).length):[]
  const expected=jsonTasks.length*(contract.evaluation.repetitions??1)
  const ids=new Set(jsonTasks.map(t=>t.id))
  function side(rows,summary,reused) {
    const values=rows.filter(r=>ids.has(r.taskId)&&!r.scoringError&&r.assessmentStatus==='completed'&&r.jsonObservation)
      .map(r=>r.jsonObservation)
    const full=expected>0 && summary.complete && values.length===expected
    const mean=key=>full&&values.every(v=>Number.isFinite(v[key]))?
      values.reduce((total,v)=>total+v[key],0)/expected:null
    return {
      ...(expected?{jsonCells:expected,observedJsonCells:values.length,
        formatCompliance:mean('formatCompliance'),businessQuality:mean('businessQuality')}:{}),
      reused,resources:observeResources(rows.map(row=>row.run).filter(Boolean))
    }
  }
  return {
    candidate:side(attempt.candidate,attempt.candidateSummary,false),
    ...(attempt.parentSummary?{parent:side(attempt.parent,attempt.parentSummary,!!attempt.reusedBaselineParent)}:{})
  }
}

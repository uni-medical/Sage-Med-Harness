import { canonical, ensure, digest } from './contracts.js'
import {scoreText} from './scoring.js'
import {repeatEvidence} from './evaluation-v3.js'
export const qualityAtLeast=(value,floor,evaluation={})=>{
  // An absent floor keeps the old default; only explicit null opts out.
  // Neither case turns a missing/invalid measurement into comparable quality.
  if(!Number.isFinite(value)||value<0||value>1)return false
  if(floor===null)return true
  const threshold=floor===undefined?.8:floor
  return Number.isFinite(threshold)&&threshold>=0&&threshold<=1&&value>=threshold-(evaluation.protocol==='rsi-v3'?1e-12:0)
}
export function outputText(output) {
  if (typeof output === 'string') return output
  return Array.isArray(output) ? output.map(x => x.type === 'text' ? x.text : '').join('\n') : ''
}
export function checkOutput(task, output, evaluation={}) {
  return scoreText(task,outputText(output),evaluation)
}
export function parseReview(output) {
  const text = outputText(output).trim()
  let v
  try { v = JSON.parse(text) } catch {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced?.[1]) { try { v = JSON.parse(fenced[1].trim()) } catch {} }
    if (!v) {
      const start = text.indexOf('{'), end = text.lastIndexOf('}')
      if (start >= 0 && end > start) {
        try { v = JSON.parse(text.slice(start, end + 1)) }
        catch { throw new Error('Reviewer returned invalid JSON') }
      } else throw new Error('Reviewer returned invalid JSON')
    }
  }
  ensure(v && typeof v === 'object' && !Array.isArray(v) && typeof v.valid === 'boolean' && Number.isFinite(v.quality) && v.quality >= 0 && v.quality <= 1 && typeof v.reason === 'string', 'Reviewer returned an invalid assessment')
  return { valid: v.valid, quality: v.quality, reason: v.reason, evidenceLevel: 'model-reviewed-not-scientifically-validated' }
}
const EXOGENOUS_TOOL_ERROR_CODES = new Set([
  'RATE_LIMIT', 'QUOTA', 'ACCOUNT_QUOTA', 'STREAM_STALLED',
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT',
  'HTTP_429', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'GATEWAY_TIMEOUT', 'SERVICE_UNAVAILABLE',
])
export function isEndogenousTargetTimeout(run) {
  if (!run || (run.status !== 'timed-out' && run.status !== 'budget-stopped')) return false
  if (run.evidence?.drift || run.evidence?.toolDrift || run.evidence?.toolPolicyViolation) return false
  if (run.evidence?.providerFailure) return false
  if (run.evidence?.modelVerified !== true) return false
  const calls = Array.isArray(run.toolCalls) ? run.toolCalls : []
  if (calls.some(call => typeof call?.errorCode === 'string' && EXOGENOUS_TOOL_ERROR_CODES.has(call.errorCode))) return false
  return true
}
export function summarize(rows,expectedTasks,repetitions=1) {
  const finite = n => Number.isFinite(n) && n >= 0
  const key=r=>JSON.stringify([r.taskId,r.repetition??0])
  const taskIds=expectedTasks??[...new Set(rows.map(r=>r.taskId))]
  const expected=taskIds.flatMap(taskId=>Array.from({length:repetitions},(_,repetition)=>JSON.stringify([taskId,repetition])))
  const cohortValid = rows.length > 0 && new Set(rows.map(key)).size === rows.length && rows.length===expected.length && expected.every(cell=>rows.some(r=>key(r)===cell)) && rows.every(r => typeof r.taskId === 'string' && typeof r.taskDigest === 'string' && typeof r.run.modelFingerprint === 'string') && new Set(rows.map(r => r.run.modelFingerprint)).size === 1 && taskIds.every(taskId=>new Set(rows.filter(r=>r.taskId===taskId).map(r=>r.taskDigest)).size===1)
  const timedOutMeasurable = r => isEndogenousTargetTimeout(r.run)
  const measured = r => !r.scoringError && (r.run.evidence?.toolSetFrozen === true||r.toolContractComparable===true) && ((r.run.status === 'completed' && r.run.evidence?.modelVerified === true) || timedOutMeasurable(r)) && finite(r.run.elapsedMs) && finite(r.assessment.quality) && r.assessment.quality <= 1
  const complete = cohortValid && rows.every(measured)
  const tokens = usage => finite(usage?.totalTokens) ? usage.totalTokens : ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].every(k => finite(usage?.[k])) ? usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : null
  const tokenComplete = rows.length>0&&rows.every(r => r.run.usage?.complete === true && tokens(r.run.usage) !== null)
  const qualities=rows.filter(measured).map(r=>r.assessment.quality)
  const validCells=rows.filter(r=>measured(r)&&r.assessment.valid===true).length
  return {
    complete, valid: complete && rows.every(r => r.assessment.valid === true), validCells,
    quality: complete ? rows.reduce((s, r) => s + r.assessment.quality, 0) / rows.length : null,
    elapsedMs: rows.reduce((s, r) => s + r.run.elapsedMs, 0),
    tokens: tokenComplete ? rows.reduce((s, r) => s + tokens(r.run.usage), 0) : null,
    cost: null, costKnown: false,
    cohortDigest: cohortValid ? digest(rows.map(r => [r.taskId, r.taskDigest,...(repetitions>1?[r.repetition??0]:[])]).sort((a, b) => a[0].localeCompare(b[0])||(a[2]??0)-(b[2]??0))) : null,
    modelFingerprint: cohortValid ? rows[0].run.modelFingerprint : null,
    matrix:{expected:expected.length,observed:rows.length,repetitions,complete:cohortValid},
    repetitionQuality:complete?Array.from({length:repetitions},(_,repetition)=>({repetition,quality:rows.filter(r=>(r.repetition??0)===repetition).reduce((n,r)=>n+r.assessment.quality,0)/taskIds.length})):null,
    perTask:taskIds.map(taskId=>{
      const group=rows.filter(r=>r.taskId===taskId)
      const completeTask=group.length===repetitions&&new Set(group.map(key)).size===repetitions&&Array.from({length:repetitions},(_,i)=>i).every(i=>group.some(r=>(r.repetition??0)===i))&&group.every(measured)&&group.every(r=>typeof r.taskDigest==='string'&&typeof r.run.modelFingerprint==='string')&&new Set(group.map(r=>r.taskDigest)).size===1&&new Set(group.map(r=>r.run.modelFingerprint)).size===1
      return {taskId,quality:completeTask?group.reduce((n,r)=>n+r.assessment.quality,0)/repetitions:null,valid:completeTask?group.every(r=>r.assessment.valid===true):false}
    }),
    variability: {qualityMin:qualities.length?Math.min(...qualities):null,qualityMax:qualities.length?Math.max(...qualities):null,meaning:'Observed repeat spread; not a statistical superiority claim'},
  }
}
/** Frozen contracts without a policy retain conservative Pareto acceptance.
 * New quality-first contracts prioritize measured quality gains under the
 * controller's existing execution limits; equal quality keeps Pareto guards. */
export function decide(parent, candidate, evaluation) {
  const policy=evaluation.acceptancePolicy??'pareto'
  if(!['quality-first','pareto'].includes(policy))return {accepted:false,outcome:'inconclusive',reason:'Unknown acceptance policy'}
  const validMetrics = s => Number.isFinite(s.quality) && s.quality >= 0 && s.quality <= 1 && Number.isFinite(s.elapsedMs) && s.elapsedMs >= 0 && (s.tokens === null || Number.isFinite(s.tokens) && s.tokens >= 0)
  if (!validMetrics(parent) || !validMetrics(candidate)) return { accepted: false, outcome: 'inconclusive', reason: 'Invalid evaluation metrics' }
  if (!parent.cohortDigest || parent.cohortDigest !== candidate.cohortDigest || !parent.modelFingerprint || parent.modelFingerprint !== candidate.modelFingerprint) return { accepted: false, outcome: 'inconclusive', reason: 'Task cohort or model differs between parent and candidate' }
  if (!parent.complete || !candidate.complete) return { accepted: false, outcome: 'inconclusive', reason: 'Incomplete execution or model-freeze evidence' }
  const candidateProgressedValidity = !parent.valid && policy === 'quality-first' && evaluation.qualityFloor === null &&
    (candidate.validCells ?? 0) >= (parent.validCells ?? 0) &&
    !(parent.perTask ?? []).some(pt => pt.valid === true && candidate.perTask?.find(ct => ct.taskId === pt.taskId)?.valid === false)
  if (!candidate.valid && !candidateProgressedValidity) return { accepted: false, outcome: 'rejected', reason: 'Candidate failed validity or quality floor' }
  if(evaluation.protocol==='rsi-v3') {
    // Conflicting repeat directions are insufficient evidence even below the
    // numeric floor; they must not spend no-improvement patience. Hard gates
    // above still reject, and historical protocols keep floor-first behavior.
    const evidence=repeatEvidence(parent,candidate,evaluation.minGain)
    if(evidence.uncertain)return {accepted:false,outcome:'inconclusive',reason:evidence.reason,repeatEvidence:evidence}
  }
  if (!qualityAtLeast(candidate.quality,evaluation.qualityFloor,evaluation)) return { accepted: false, outcome: 'rejected', reason: 'Candidate failed validity or quality floor' }
  if (!qualityAtLeast(candidate.quality,parent.quality,evaluation)) return { accepted: false, outcome: 'rejected', reason: 'Quality regressed' }
  if(evaluation.protocol!=='rsi-v3'&&(evaluation.protocol==='rsi-v2'||policy==='quality-first')&&parent.perTask?.some(task=>candidate.perTask?.find(c=>c.taskId===task.taskId)?.quality<task.quality))return {accepted:false,outcome:'rejected',reason:'A task quality regressed; aggregate gains cannot hide it'}
  const delta=candidate.quality-parent.quality
  const qualityGain = evaluation.protocol==='rsi-v3'?delta>1e-12&&delta+1e-12>=evaluation.minGain:delta>=Math.max(evaluation.minGain, Number.EPSILON)
  if(policy==='quality-first'&&qualityGain)return {accepted:true,outcome:'accepted',reason:'Quality improved; measured resource increases are allowed under the frozen execution limits',acceptancePolicy:policy,resourceEvidence:'Per-run timeout and candidate-attempt limits remain enforced by the controller; no whole-experiment monetary or token cap is implied',costEvidence:'Monetary cost unknown; no cost saving claim',statisticalEvidence:`${candidate.matrix?.repetitions??1} repetition(s) on one frozen cohort; not a statistical superiority claim`}
  if (parent.valid) {
    if (parent.tokens !== null && candidate.tokens !== null) {
      if (candidate.tokens > parent.tokens * 1.05) return { accepted: false, outcome: 'rejected', reason: 'Token use regressed beyond 5% tolerance' }
    } else if (candidate.elapsedMs > parent.elapsedMs * 1.30) {
      return { accepted: false, outcome: 'rejected', reason: 'Latency regressed beyond 30% tolerance' }
    }
  }
  const tokenGain = parent.tokens !== null && candidate.tokens !== null && candidate.tokens < parent.tokens * 0.95
  const timeGain = candidate.elapsedMs < parent.elapsedMs * 0.80 && (parent.tokens === null || candidate.tokens === null || candidate.tokens <= parent.tokens)
  return { accepted: qualityGain || tokenGain || timeGain, outcome: qualityGain || tokenGain || timeGain ? 'accepted' : 'rejected', reason: qualityGain ? 'Quality improved without measured resource regression' : tokenGain || timeGain ? 'Quality preserved with measured resource improvement' : 'No positive improvement', costEvidence: 'Monetary cost unknown; no cost saving claim', statisticalEvidence: `${candidate.matrix?.repetitions??1} repetition(s) on one frozen cohort; not a statistical superiority claim` }
}

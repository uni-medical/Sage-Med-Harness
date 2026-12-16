import {isDeepStrictEqual} from 'node:util'
import {validateDelivery} from './contracts.js'
import {outputText} from './evaluation.js'
import fs from 'node:fs'
import path from 'node:path'
import {guardPath} from './paths.js'
import {observeToolCall, observeToolResult} from './observations.js'

export const usableVersion = v => !v.quarantine && v.application === 'applied' &&
  ['ready','accepted'].includes(v.status) && (!v.critic || v.critic.status === 'passed')

// Re-read native events for old receipts that predate compact observations.
// A read-only view; never replace the original task receipt or execute tools.
export function replayTaskObservations(record, checks = []) {
  try {
    const evidenceDirectory = record.evidenceDirectory ?? record.cwd
    const file = path.join(evidenceDirectory, 'events.jsonl')
    guardPath(file, evidenceDirectory)
    if (fs.statSync(file).size > 64 * 1024 * 1024) throw new Error('Event log exceeds read-only audit limit')
    const calls = new Map()
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const row = JSON.parse(line), event = row.event
      if (!event || record.run?.childId && row.childId !== record.run.childId) continue
      if (event.type === 'tool/call') {
        const {callId, name, arguments: args} = event.data
        if (calls.has(callId)) throw new Error('Duplicate tool call in native event log')
        calls.set(callId, {callId, name, status: 'started', observation: observeToolCall(name, args, checks)})
      } else if (event.type === 'tool/result') {
        const message = event.data.message, call = calls.get(message?.toolCallId)
        if (!call || call.status !== 'started') throw new Error('Unmatched or duplicate tool result in native event log')
        call.status = message.isError ? 'failed' : 'completed'
        call.observation = observeToolResult(call, message) ?? call.observation
      }
    }
    // Empty/truncated event files must not erase a recorded task trajectory.
    if (calls.size !== (record.run?.toolCalls ?? []).length) throw new Error('Native event count differs from the recorded receipt')
    for (const stored of record.run?.toolCalls ?? []) {
      const call = calls.get(stored.callId)
      if (!call || call.name !== stored.name || call.status !== stored.status) throw new Error('Native event identity or completion differs from the recorded receipt')
    }
    return {calls: [...calls.values()], source: 'recorded-native-events'}
  } catch (error) {
    return {calls: record.run?.toolCalls ?? [], source: 'stored-receipt', error: error.code === 'ENOENT' ? 'Native event log unavailable; historical observations cannot be expanded' : error.message}
  }
}

export function taskVerificationInstructions(spec,approvalConnections=[]) {
  const checks = spec.artifactChecks ?? []
  let context = '\nVerification: distinguish original sources, modalities and clinical systems. Loading a Skill establishes method guidance only. '
  if ((spec.skills?.length ?? 0) > 0 || (spec.mcps?.length ?? 0) > 0 || (spec.clis?.length ?? 0) > 0) {
    context += 'Ecosystem-first execution: use the smallest suitable set of mounted Skills, MCPs and CLIs. Connect only what the task needs. Do not test every binding. '
    if (approvalConnections.length) context += 'These connections may require user confirmation: '+JSON.stringify(approvalConnections)+'. Prefer equally suitable mounted tools without a confirmation step. Use a gated service for an explicit requirement or remaining gap. Never bypass a pending or denied permission. '
  }
  context += 'Use each call for a specific missing requirement. Reuse results and batch compatible lookups. When evidence is sufficient, answer now. If a source is pending or an unchanged attempt adds nothing, wait only through its native job mechanism or deliver the supported findings with the gap. Never busy-wait with computation or dummy requests. '
  const tools = spec.tools ?? []
  if (tools.includes('@deepseek-ai/dsh-tool-fs') && tools.some(name=>['@deepseek-ai/dsh-tool-pwsh','@deepseek-ai/dsh-tool-bash'].includes(name))) {
    context += 'For ordinary text or tables, compute with a short inline shell command (or one small script only when multi-step), emit computed values to stdout, and use native write to save the report. Do not write a separate verification script file to disk. Instead, after the final edit, run one short inline read-only shell command that reads the final file bytes, computes its SHA-256, checks every required deliverable item/column/value/disclaimer directly against those bytes, and prints ONLY JSON: {"kind":"task-file-self-check","path":"task-relative file path","artifactSha256":"SHA-256 of the exact bytes checked","ok":true,"checks":[{"id":"expected-values","passed":true}]}. Use concise task-specific check IDs covering each required item and the actual booleans, including failures. Check and hash the same final bytes after edits so the parent can reuse this result. Do not repeat a passing check for unchanged bytes. Use a separate recomputation only when the task calls for it or concrete evidence needs resolving. Keep valid results from a shell write denial and use native write within task permissions. '
  }
  if (!checks.length) return context + 'Deliver the result in the requested form with the evidence and limitations needed to use it. Keep internal workflow and settings out of the answer.'
  const fileChecks = checks.filter(check=>check.pathField)
  const textChecks = checks.filter(check=>check.inputField)
  return context +
    (fileChecks.length ? 'After the final edit, call each file checker once per deliverable with its task-relative path only: ' + JSON.stringify(fileChecks) + '. ' : '') +
    (textChecks.length ? 'These existing checkers require exact UTF-8 text: ' + JSON.stringify(textChecks) + '. Use the original text if available. Native readText can normalize line endings, so do not claim exact-byte coverage when they differ. ' : '') +
    'Check the structured result and required criteria. Repair and recheck a changed or failed deliverable within the task budget. Leave pending checks visible.'
}

// Public requirements are independent of private benchmark checks and the winning spec.
export function deliverySpec(...sources) {
  const fields = new Set()
  for (const source of sources) {
    if (source !== undefined) for (const field of validateDelivery(source).requiredFields) fields.add(field)
  }
  return fields.size ? validateDelivery({format:'json',requiredFields:[...fields]}) : undefined
}

export function verifyAnswer(output, delivery, artifacts = []) {
  const text = outputText(output).trim()
  if (!text && !delivery && artifacts.some(a => a.sha256 && a.size > 0)) return {status:'file-output'}
  if (!text) return {status:'incomplete',reason:'empty-final-answer'}
  if (!delivery) return {status:'not-verified'}
  let value
  try { value = JSON.parse(text) } catch { return {status:'incomplete',reason:'invalid-json'} }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {status:'incomplete',reason:'expected-object'}
  const missing = delivery.requiredFields.filter(k => !Object.hasOwn(value,k) || value[k] == null ||
    (typeof value[k] === 'string' && !value[k].trim()) || (typeof value[k] === 'number' && !Number.isFinite(value[k])))
  const nullFields=missing.filter(k=>Object.hasOwn(value,k) && value[k]===null)
  return missing.length ? {status:'incomplete',reason:'missing-fields',missing,...(nullFields.length?{nullFields}:{})}
    : {status:'structure-verified',scope:'Required fields present. Structure alone does not verify values.'}
}

// Compare only the declared fields. A changed value is not a verified fix.
function deliveryChanges(previous, current) {
  const fields=current.task.delivery?.requiredFields
  if (!previous?.answerCheck || !fields || !current.answerCheck) return
  const read=row=>{
    try {
      const result=JSON.parse(outputText(row.run.output))
      if (result && typeof result==='object' && !Array.isArray(result)) return result
    } catch {}
  }
  const before=read(previous), after=read(current)
  if (!before || !after) return
  const changed=[],filled=[],lost=[]
  for (const key of fields) {
    const known=row=>row.task.delivery?.requiredFields?.includes(key) && !row.answerCheck.missing?.includes(key)
    if (!previous.task.delivery?.requiredFields?.includes(key)) continue
    if (!known(previous) && known(current)) filled.push(key)
    else if (known(previous) && !known(current)) lost.push(key)
    else if (known(current) && !isDeepStrictEqual(before[key],after[key])) changed.push(key)
  }
  return {filled,lost,changed}
}

// The workbench already sees the original request and the actual answer.
// Give it the evidence needed for a focused review, without another search,
// a guessed gold answer or treating an uncalled component as a failure.
export function taskReview(record, prior, preferences) {
  const {answerCheck:answer,diagnostics,requiresReconciliation}=record
  const issues=[]
  if (answer?.status==='incomplete') issues.push(answer.reason)
  if (answer?.calculations && answer.calculations.status!=='passed') issues.push('calculations-'+answer.calculations.status)
  if (diagnostics.delivery.status==='needs-review') issues.push('file-checks')
  const blocked=requiresReconciliation || !answer || !['completed','attention-required'].includes(record.status)
  const round=(prior?.taskReview?.round??-1)+1
  const changes=deliveryChanges(prior,record)
  const canRevise=!blocked && (preferences.maxRounds===null || round<preferences.maxRounds)
  return {
    round, canRevise, issues, ...(changes?{changes}:{}),
    ...(prior?.taskReview ? {previousRunId:prior.id,previousIssues:prior.taskReview.issues} : {}),
    repeatedObservations:record.run.toolCalls?.filter(c=>c.observation?.repeatKind).length??0,
    tools:diagnostics.toolCoverage.filter(t=>t.failed || t.reportedFailures).map(({name,failed,reportedFailures})=>({name,failed,reportedFailures})),
    components:diagnostics.bindings.map(({entryId,status})=>({entryId,status})),
    scope:'Delivery checks and observations only. Verify meaning and citations against the original requirements. Unused tools alone do not justify extra calls. This review does not measure comparative improvement.',
    next:blocked ? 'Resolve the recorded block first. Never replay an unsettled operation.'
      : !canRevise ? 'Deliver the best supported result and report remaining limitations. Do not start another automatic correction.'
      : 'Review the actual output once. Deliver when supported. For a concrete gap only, continue via run_task with priorRunId='+record.id+' and task.input describing the correction. Preserve verified evidence and do not rerun the whole task.'
  }
}

export function taskFileHandoff(record) {
  const artifacts = record.currentArtifacts ?? record.diagnostics?.artifacts ?? []
  const delivery = record.currentDiagnostics?.delivery ?? record.diagnostics?.delivery
  const requirements = Array.isArray(record.task?.requirements) ? record.task.requirements : []
  const selfChecks = artifacts.filter(file => file.selfCheck).map(({path, sha256, selfCheck}) => ({
    path, sha256, status: selfCheck.status, tool: selfCheck.tool, callId: selfCheck.callId, checks: selfCheck.checks,
  }))
  return {cwd:record.cwd, checkedAt:record.currentArtifacts ? artifacts[0]?.checkedAt : record.completedAt,
    requirements,
    ...(record.answerCheck ? {answerCheck:record.answerCheck} : {}),
    declaredChecks:delivery?.status ?? 'not-covered', selfChecks,
    next: record.answerCheck?.status === 'incomplete'
      ? record.answerCheck.nullFields?.length
        ? 'Some required keys are present but explicitly null. Check why the values are unavailable. Report unresolved gaps and never substitute guesses or replay the entire task to fill them.'
        : 'Delivery incomplete. Report the unmet requirements. Do not claim success, invent fields or replay operations.'
      : record.answerCheck?.calculations && record.answerCheck.calculations.status!=='passed'
      ? 'Report mismatched or unverified numerical fields. Do not claim correctness or replay operations.'
      : record.status !== 'completed' || record.requiresReconciliation
      ? 'Resolve the task status and any unsettled operation before relying on delivery evidence.'
      : 'Check every original user requirement and handoff.requirements item against the final deliverable and matched self-checks. A matched SHA-256 proves the self-check ran on the final bytes, not that omitted requirements were satisfied. Deliver directly when every required item is covered; check or repair only items with missing, failed, changed or conflicting evidence, or when the user asks for independent verification.'}
}

import fs from 'node:fs'
import path from 'node:path'
import {guardPath} from './paths.js'
import {observeToolCall, observeToolResult} from './observations.js'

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

export function taskVerificationInstructions(spec) {
  const checks = spec.artifactChecks ?? []
  let context = '\nVerification: distinguish original sources, modalities and clinical systems. Loading a Skill establishes method guidance only. '
  if ((spec.skills?.length ?? 0) > 0 || (spec.mcps?.length ?? 0) > 0 || (spec.clis?.length ?? 0) > 0) {
    context += 'Ecosystem-first execution: prioritize loading bundled Skills and connecting/calling mounted ecosystem MCP and bound CLI tools for domain data and workflows before falling back to custom scripts. '
  }
  const tools = spec.tools ?? []
  if (tools.includes('@deepseek-ai/dsh-tool-fs') && tools.some(name=>['@deepseek-ai/dsh-tool-pwsh','@deepseek-ai/dsh-tool-bash'].includes(name))) {
    context += 'For ordinary text or tables, compute with a short inline shell command (or one small script only when multi-step), emit computed values to stdout, and use native write to save the report. Do not write a separate verification script file to disk. Instead, after the final edit, run one short inline read-only shell command that reads the final file bytes, computes its SHA-256, checks every required deliverable item/column/value/disclaimer directly against those bytes, and prints ONLY JSON: {"kind":"task-file-self-check","path":"task-relative file path","artifactSha256":"SHA-256 of the exact bytes checked","ok":true,"checks":[{"id":"expected-values","passed":true}]}. Use concise task-specific check IDs covering each required item and the actual booleans, including failures. Check and hash the same final bytes after edits so the parent can reuse this result. Do not repeat a passing check for unchanged bytes. Use a separate recomputation only when the task calls for it or concrete evidence needs resolving. Keep valid results from a shell write denial and use native write within task permissions. '
  }
  if (!checks.length) return context + 'Complete the task and describe any checks you actually ran. This preset declares no delivery checker.'
  const fileChecks = checks.filter(check=>check.pathField)
  const textChecks = checks.filter(check=>check.inputField)
  return context +
    (fileChecks.length ? 'After the final edit, call each file checker once per deliverable with its task-relative path only: ' + JSON.stringify(fileChecks) + '. ' : '') +
    (textChecks.length ? 'These existing checkers require exact UTF-8 text: ' + JSON.stringify(textChecks) + '. Use the original text if available. Native readText can normalize line endings, so do not claim exact-byte coverage when they differ. ' : '') +
    'Check the structured result and required criteria. Repair and recheck a changed or failed deliverable within the task budget. Leave pending checks visible.'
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
    declaredChecks:delivery?.status ?? 'not-covered', selfChecks,
    next: record.status !== 'completed' || record.requiresReconciliation
      ? 'Resolve the task status and any unsettled operation before relying on delivery evidence.'
      : 'Check every original user requirement and handoff.requirements item against the final deliverable and matched self-checks. A matched SHA-256 proves the self-check ran on the final bytes, not that omitted requirements were satisfied. Deliver directly when every required item is covered; check or repair only items with missing, failed, changed or conflicting evidence, or when the user asks for independent verification.'}
}

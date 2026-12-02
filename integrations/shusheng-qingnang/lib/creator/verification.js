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
  return '\nVerification contract: distinguish source documents, input modalities and clinical systems; none alone proves independent corroboration. A loaded Skill is method guidance, not proof that its API dependencies work. ' +
    (checks.length ? 'After the FINAL write/edit, read each deliverable and run ALL declared checkers on its exact complete text: ' + JSON.stringify(checks) + '. Native readText normalizes line endings to LF. Prefer LF for newly generated text deliverables (including embedded CSV field newlines) so checker text matches physical UTF-8 bytes. If another byte encoding or CRLF is required, retain it and report exact-byte checks as unverified unless you actually check those bytes. Required criterion ids must appear exactly once in the JSON checks array with a boolean passed; an overall ok cannot override a failed or missing required criterion. Repair within this task budget and recheck after editing; if unfinished, report pending validation. Never weaken or edit checker definitions to pass.'
      : 'No artifact checker is declared for this version. Do not claim final files passed validation. Continue the requested task and report the coverage gap; do not invent a baseline or silently modify the bundle.')
}

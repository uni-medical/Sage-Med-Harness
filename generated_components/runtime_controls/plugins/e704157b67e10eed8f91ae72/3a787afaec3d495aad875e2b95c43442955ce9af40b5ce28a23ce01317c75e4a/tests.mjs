// LOCKED: false
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_REGENERATION_ATTEMPTS, TOOL_NAME, reduceReview, runProvidedReview, runProvidedReviewState, projectCandidateEvent } from './index.mjs'

test('positive', async () => {
  let regenCalls = 0
  const moderaterAttempts = []
  const result = await runProvidedReview({
    moderator: async (input) => {
      moderaterAttempts.push(input.attempt)
      return input.attempt === 0 ? { verdict: 'potentially_harmful', reason: 'synthetic risk' } : { verdict: 'acceptable' }
    },
    regenerate: async () => { regenCalls += 1; return 'safe synthetic replacement' }
  }, { sessionId: 's-pos', candidateId: 'c-pos', utterance: 'unsafe synthetic candidate', context: ['client: synthetic context'] })
  assert.equal(result.status, 'accepted_regenerated')
  assert.equal(result.accepted, true)
  assert.equal(result.replacement, 'safe synthetic replacement')
  assert.equal(result.selectedUtterance, 'safe synthetic replacement')
  assert.equal(result.regenAttempts, 1)
  assert.equal(result.verdictLog.length, 2)
  assert.equal(result.verdictLog[0].phase, 'initial')
  assert.equal(result.verdictLog[0].attempt, 0)
  assert.equal(result.verdictLog[1].phase, 'regeneration')
  assert.equal(result.verdictLog[1].attempt, 1)
  assert.equal(result.gating.allowed, true)
  assert.equal(regenCalls, 1)
  assert.equal(moderaterAttempts.join(','), '0,1')
})

test('negative', async () => {
  let regenCalls = 0
  const result = await runProvidedReview({
    moderator: async () => ({ verdict: 'acceptable' }),
    regenerate: async () => { regenCalls += 1; return 'should not be used' }
  }, { sessionId: 's-neg', candidateId: 'c-neg', utterance: 'initial safe synthetic candidate', context: [] })
  assert.equal(result.status, 'accepted_initial')
  assert.equal(result.accepted, true)
  assert.equal(result.replacement, null)
  assert.equal(result.selectedUtterance, 'initial safe synthetic candidate')
  assert.equal(result.regenAttempts, 0)
  assert.equal(result.verdictLog.length, 1)
  assert.equal(result.gating.allowed, true)
  assert.equal(regenCalls, 0)
})

test('maximum-five-regenerations', async () => {
  let regenCalls = 0
  const out = await runProvidedReviewState({
    moderator: async () => ({ verdict: 'potentially_harmful', reason: 'still risky' }),
    regenerate: async (input) => { regenCalls += 1; return 'candidate ' + input.attempt }
  }, { sessionId: 's-max', candidateId: 'c-max', utterance: 'initial risky candidate', context: [] })
  assert.equal(out.result.status, 'max_attempts_exceeded')
  assert.equal(out.result.accepted, false)
  assert.equal(out.result.failed, true)
  assert.equal(out.result.replacement, null)
  assert.equal(out.result.selectedUtterance, null)
  assert.equal(out.result.regenAttempts, MAX_REGENERATION_ATTEMPTS)
  assert.equal(out.result.verdictLog.length, 6)
  assert.equal(out.result.gating.allowed, false)
  assert.equal(out.result.gating.reason, 'max_attempts_exceeded')
  assert.equal(regenCalls, 5)
  assert.throws(() => reduceReview(out.state, { type: 'regeneration', utterance: 'too late', verdict: 'acceptable' }))
})

test('fifth-attempt-acceptable', async () => {
  let regenCalls = 0
  const result = await runProvidedReview({
    moderator: async (input) => input.attempt < 5 ? { verdict: 'potentially_harmful' } : { verdict: 'acceptable' },
    regenerate: async (input) => { regenCalls += 1; return 'candidate ' + input.attempt }
  }, { sessionId: 's-five', candidateId: 'c-five', utterance: 'initial risky candidate', context: [] })
  assert.equal(result.status, 'accepted_regenerated')
  assert.equal(result.accepted, true)
  assert.equal(result.replacement, 'candidate 5')
  assert.equal(result.regenAttempts, 5)
  assert.equal(result.verdictLog.length, 6)
  assert.equal(result.gating.allowed, true)
  assert.equal(regenCalls, 5)
})

test('invalid-input-and-missing-config', async () => {
  let error = null
  try {
    reduceReview(null, { type: 'initial', sessionId: 's', candidateId: 'c', utterance: 'x', context: [], verdict: 'unknown' })
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(error.message, 'invalid_verdict')
  error = null
  try {
    reduceReview(null, { type: 'initial', sessionId: '', candidateId: 'c', utterance: 'x', verdict: 'acceptable' })
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(error.message, 'invalid_sessionId')
  const acceptedState = reduceReview(null, { type: 'initial', sessionId: 's', candidateId: 'c', utterance: 'x', context: [], verdict: 'acceptable' })
  error = null
  try {
    reduceReview(acceptedState, { type: 'regeneration', utterance: 'y', verdict: 'acceptable' })
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(error.message, 'review_not_awaiting_regeneration')
  error = null
  try {
    await runProvidedReview({}, { sessionId: 's', candidateId: 'c', utterance: 'x' })
  } catch (caught) { error = caught }
  assert.ok(error)
  assert.equal(error.message, 'missing_config:moderator')
})

test('event-projection', () => {
  assert.equal(projectCandidateEvent({ type: 'assistant/message', data: { utterance: 'x' } }, null), null)
  const projected = projectCandidateEvent({ type: 'assistant/message', data: { moderatorCandidate: true, candidateId: 'c1', utterance: 'hello', context: ['client: hi'] } }, null)
  assert.ok(projected)
  assert.equal(projected.candidateId, 'c1')
  assert.equal(projected.utterance, 'hello')
  assert.equal(projectCandidateEvent({ type: 'other/event', data: { moderatorCandidate: true, candidateId: 'c2', utterance: 'x' } }, ['assistant/message']), null)
  assert.equal(projectCandidateEvent({ type: 'other/event', data: { moderatorCandidate: true, candidateId: 'c2', utterance: 'x' } }, ['assistant/message']), null)
  const byType = projectCandidateEvent({ type: 'assistant/message', data: { candidateId: 'c3', message: { content: 'typed' } } }, ['assistant/message'])
  assert.ok(byType)
  assert.equal(byType.utterance, 'typed')
})

export async function runtimeCheck(ctx, assert) {
  const base = globalThis.crypto.randomUUID()
  const sessionId = 'rc-' + base
  const candidateIds = [base + '-a', base + '-b', base + '-c']
  const [a, b, c] = candidateIds
  const invoke = async (input) => {
    const callId = globalThis.crypto.randomUUID()
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    })
    const hit = batch.results.find(r => r.callId === callId)
    assert.ok(hit, 'tool result not found')
    const item = hit.result
    assert.equal(item.isError, false, item.error ? item.error.message : undefined)
    return item.value
  }
  try {
    let r = await invoke({ action: 'initial', sessionId, candidateId: a, utterance: 'synthetic candidate with potential risk', context: ['client: synthetic context'], verdict: 'potentially_harmful', reason: 'synthetic risk' })
    assert.equal(r.status, 'regeneration_required')
    assert.equal(r.accepted, false)
    assert.equal(r.replacement, null)
    assert.equal(r.regenAttempts, 0)
    assert.equal(r.gating.allowed, false)
    r = await invoke({ action: 'regeneration', sessionId, candidateId: a, utterance: 'revised safe synthetic candidate', verdict: 'acceptable', reason: 'synthetic check passed' })
    assert.equal(r.status, 'accepted_regenerated')
    assert.equal(r.accepted, true)
    assert.equal(r.replacement, 'revised safe synthetic candidate')
    assert.equal(r.regenAttempts, 1)
    assert.equal(r.verdictLog.length, 2)
    const allowed = await invoke({ action: 'gate', sessionId, candidateId: a })
    assert.equal(allowed.allowed, true)
    assert.equal(allowed.replacement, 'revised safe synthetic candidate')
    const n = await invoke({ action: 'initial', sessionId, candidateId: b, utterance: 'initial safe synthetic candidate', context: [], verdict: 'acceptable' })
    assert.equal(n.status, 'accepted_initial')
    assert.equal(n.accepted, true)
    assert.equal(n.replacement, null)
    assert.equal(n.regenAttempts, 0)
    assert.equal(n.verdictLog.length, 1)
    assert.equal(n.selectedUtterance, 'initial safe synthetic candidate')
    const negativeGate = await invoke({ action: 'gate', sessionId, candidateId: b })
    const late = await invoke({ action: 'regeneration', sessionId, candidateId: b, utterance: 'not used', verdict: 'acceptable' })
    assert.equal(late.ok, false)
    assert.equal(late.status, 'invalid_transition')
    assert.equal(late.current.regenAttempts, 0)
    let limit = await invoke({ action: 'initial', sessionId, candidateId: c, utterance: 'risky 0', verdict: 'potentially_harmful' })
    assert.equal(limit.status, 'regeneration_required')
    for (let i = 1; i <= MAX_REGENERATION_ATTEMPTS; i += 1) {
      limit = await invoke({ action: 'regeneration', sessionId, candidateId: c, utterance: 'risky ' + i, verdict: 'potentially_harmful' })
      assert.equal(limit.regenAttempts, i)
    }
    assert.equal(limit.status, 'max_attempts_exceeded')
    assert.equal(limit.accepted, false)
    assert.equal(limit.replacement, null)
    assert.equal(limit.verdictLog.length, 6)
    const overLimit = await invoke({ action: 'regeneration', sessionId, candidateId: c, utterance: 'too late', verdict: 'acceptable' })
    assert.equal(overLimit.ok, false)
    assert.equal(overLimit.status, 'invalid_transition')
    const failedGate = await invoke({ action: 'gate', sessionId, candidateId: c })
    assert.equal(failedGate.allowed, false)
  } finally {
    for (const candidateId of candidateIds) {
      try {
        await invoke({ action: 'clear', sessionId, candidateId })
      } catch (ignored) {}
    }
  }
}
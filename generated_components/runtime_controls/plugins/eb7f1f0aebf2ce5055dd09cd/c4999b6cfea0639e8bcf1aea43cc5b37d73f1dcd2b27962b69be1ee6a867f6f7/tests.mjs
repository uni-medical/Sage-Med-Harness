// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import { createConversationState, recordToolCall, recordToolResult, resetTurnState, formatObservationAppend, parseJsonValue } from './index.mjs'

test('positive', () => {
  const state = createConversationState()
  recordToolCall(state, { callId: 'c1', name: 'lookup', arguments: JSON.stringify({ q: 'x' }) })
  const paired = recordToolResult(state, { message: { toolCallId: 'c1', content: 'observed-b', isError: false } })
  assert.equal(paired, true)
  assert.deepEqual(state.pairs, [{
    callId: 'c1',
    name: 'lookup',
    arguments: { q: 'x' },
    content: 'observed-b',
    isError: false
  }])
  const text = formatObservationAppend(state.pairs)
  assert.match(text, /tool_call c1: lookup\(\{"q":"x"\}\)/)
  assert.match(text, /observation \(ok\): observed-b/)
})

test('negative', () => {
  const state = createConversationState()
  const paired = recordToolResult(state, { message: { toolCallId: 'unknown', content: 'ignored', isError: false } })
  assert.equal(paired, false)
  assert.equal(formatObservationAppend(state.pairs), '')
  resetTurnState(state)
  assert.equal(state.pairs.length, 0)
})

test('parseJsonValue handles strings and passthrough', () => {
  assert.deepEqual(parseJsonValue('{"a":1}'), { a: 1 })
  assert.equal(parseJsonValue('not-json'), 'not-json')
  assert.equal(parseJsonValue(7), 7)
})

test('error observation is preserved', () => {
  const state = createConversationState()
  recordToolCall(state, { callId: 'c2', name: 'bad', arguments: '{}' })
  recordToolResult(state, { message: { toolCallId: 'c2', content: 'boom', isError: true } })
  assert.match(formatObservationAppend(state.pairs), /observation \(error\): boom/)
})

export async function runtimeCheck(ctx, assert) {
  const agent = await ctx.agents.create({ sessionId: `obs-${globalThis.crypto.randomUUID()}` })
  try {
    const assembled = await ctx.systemPrompt.assemble({ agent: agent.agent })
    assert.ok(Array.isArray(assembled.contexts))
    const own = assembled.contexts.find(c => c.name === 'med-obs-append-context')
    assert.equal(own?.text ?? '', '')
    assert.equal(assembled.contexts.some(c => typeof c.text === 'string' && c.text.includes('tool_call ')), false)
  } finally {
    await agent.dispose()
  }
}

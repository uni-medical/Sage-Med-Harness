// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveInterpreterTools, parseToolCall, parseToolResult, apply } from './index.mjs'

test('resolveInterpreterTools', () => {
  assert.deepEqual(resolveInterpreterTools({ interpreterTools: [{ name: 'python' }] }), ['python'])
  assert.deepEqual(resolveInterpreterTools({ interpreterTools: ['py', 'py', 'code'] }), ['py', 'code'])
  assert.deepEqual(resolveInterpreterTools({ interpreterTools: 'py' }), ['py'])
  assert.deepEqual(resolveInterpreterTools({}), [])
  assert.deepEqual(resolveInterpreterTools(undefined), [])
})

test('parseToolCall', () => {
  assert.deepEqual(parseToolCall({ callId: 'c1', name: 'python', arguments: '{"code":"1+1"}' }), { callId: 'c1', name: 'python', args: { code: '1+1' } })
  assert.equal(parseToolCall({ name: 'python' }), null)
  assert.equal(parseToolCall({ callId: 'c1', name: 'python', arguments: '{bad' }).args, null)
})

test('parseToolResult', () => {
  assert.deepEqual(parseToolResult({ message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false } }), { toolCallId: 'c1', content: 'ok', isError: false })
  assert.deepEqual(parseToolResult({ message: { toolCallId: 'c1', content: 'boom', isError: true } }), { toolCallId: 'c1', content: 'boom', isError: true })
  assert.equal(parseToolResult({}), null)
})

test('positive', async () => {
  const followups = []
  const agent = { id: 's1', followup: (m) => followups.push(m) }
  const ctx = {
    agents: { get: (id) => (id === 's1' ? agent : null) },
    on: () => () => {},
    effect: () => () => {},
    provide: () => {},
  }
  const { apply } = await import('./index.mjs')
  const listeners = []
  ctx.on = (name, fn) => { if (name === 'session/event') listeners.push(fn); return () => {} }
  apply(ctx, { interpreterTools: [{ name: 'python' }] })
  const session = { id: 's1' }
  listeners[0](session, { type: 'tool/call', data: { callId: 'c1', name: 'python', arguments: '{}' } })
  listeners[0](session, { type: 'tool/result', data: { message: { toolCallId: 'c1', content: 'error', isError: true } } })
  listeners[0](session, { type: 'turn/end', data: {} })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(followups.length, 1)
  assert.match(followups[0].content[0].text, /重新生成/)
})

test('negative', async () => {
  const followups = []
  const agent = { id: 's2', followup: (m) => followups.push(m) }
  const listeners = []
  const ctx = {
    agents: { get: (id) => (id === 's2' ? agent : null) },
    on: (name, fn) => { if (name === 'session/event') listeners.push(fn); return () => {} },
    effect: () => () => {},
    provide: () => {},
  }
  const { apply } = await import('./index.mjs')
  apply(ctx, { interpreterTools: [{ name: 'python' }] })
  const session = { id: 's2' }
  listeners[0](session, { type: 'tool/call', data: { callId: 'c9', name: 'other', arguments: '{}' } })
  listeners[0](session, { type: 'tool/result', data: { message: { toolCallId: 'c9', content: 'ok', isError: false } } })
  listeners[0](session, { type: 'turn/end', data: {} })
  assert.equal(followups.length, 0)
})

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('agentmdBranchOrchestrator')
  assert.ok(svc && typeof svc.configure === 'function' && typeof svc.dispatchReturn === 'function', 'expected agentmd orchestration service')
  const interpreterName = 'agentmd-rt-python-' + globalThis.crypto.randomUUID()
  const sessionId = 'agentmd-rt-' + globalThis.crypto.randomUUID()
  const created = await ctx.agents.create({ sessionId })
  const followups = []
  let agent = null
  let originalFollowup = null
  let previous = null
  try {
    agent = created.agent
    previous = svc.configure({ interpreterTools: [interpreterName], maxAutoFollowups: 1 })
    originalFollowup = agent.followup
    agent.followup = (message) => { followups.push(message) }
    const session = agent.session ?? { id: agent.id }
    const blocked = svc.dispatchReturn(session, { tool: 'agentmd-unlisted-' + globalThis.crypto.randomUUID(), content: 'ignored', isError: false })
    assert.equal(blocked, false)
    assert.equal(followups.length, 0)
    const dispatched = svc.dispatchReturn(session, {
      tool: interpreterName,
      callId: 'rc-' + globalThis.crypto.randomUUID(),
      content: '2',
      isError: false,
    })
    assert.equal(dispatched, true)
    assert.equal(followups.length, 1)
    assert.equal(followups[0].role, 'user')
    assert.equal(followups[0].source.kind, 'user')
    assert.match(followups[0].content[0].text, /风险计算结果/)
  } finally {
    if (agent && originalFollowup) agent.followup = originalFollowup
    if (previous) svc.configure(previous)
    if (typeof created.dispose === 'function') await created.dispose()
  }
}

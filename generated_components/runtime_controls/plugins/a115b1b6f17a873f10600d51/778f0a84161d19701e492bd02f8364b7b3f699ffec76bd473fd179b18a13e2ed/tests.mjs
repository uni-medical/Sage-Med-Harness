// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import { decideToolError, makeToolErrorMiddleware } from './index.mjs'

test('positive', () => {
  const cfg = { maxRetries: 1, fallbackTools: { bloodTest: ['basicPanel'] }, onFallback: 'strong' }
  const st = { retries: 0 }
  assert.deepEqual(decideToolError(cfg, st, { toolName: 'bloodTest', isError: true }), { action: 'retry', retries: 1 })
  assert.deepEqual(decideToolError(cfg, { retries: 1 }, { toolName: 'bloodTest', isError: true }), { action: 'fallback', tool: 'basicPanel', markUnavailable: true })
})

test('negative', () => {
  const cfg = { maxRetries: 1, fallbackTools: { bloodTest: ['basicPanel'] }, onFallback: 'strong' }
  assert.deepEqual(decideToolError(cfg, { retries: 0 }, { toolName: 'bloodTest', isError: false }), { action: 'none' })
  assert.deepEqual(decideToolError(cfg, { retries: 1 }, { toolName: 'unknownTool', isError: true }), { action: 'passthrough' })
})

test('middleware retries then falls back', async () => {
  const cfg = { maxRetries: 1, fallbackTools: { bloodTest: ['basicPanel'] } }
  const store = new Map()
  const mw = makeToolErrorMiddleware(cfg, store)
  let calls = 0
  const next = async (req) => {
    calls += 1
    const calls2 = Array.isArray(req?.calls) ? req.calls : (req?.call ? [req.call] : [])
    const r = calls2[0]
    const isErr = !r || r.name === 'bloodTest'
    return { results: [{ callId: r?.id, result: isErr ? { isError: true, error: { message: 'boom' } } : { isError: false, value: { ok: r.name } } }] }
  }
  const first = await mw({ call: { id: 'c1', name: 'bloodTest' }, agent: { session: { id: 's1' } }, signal: new AbortController().signal }, next)
  assert.equal(first.results[0].result.isError, false)
  assert.equal(first.results[0].result.value.ok, 'basicPanel')
  assert.ok(calls >= 2)
})

test('passthrough on unknown tool', async () => {
  const cfg = { maxRetries: 0, fallbackTools: {} }
  const store = new Map()
  const mw = makeToolErrorMiddleware(cfg, store)
  const next = async (req) => {
    const calls2 = Array.isArray(req?.calls) ? req.calls : (req?.call ? [req.call] : [])
    const r = calls2[0]
    return { results: [{ callId: r?.id, result: { isError: true, error: { message: 'x' } } }] }
  }
  const out = await mw({ call: { id: 'c2', name: 'nope' }, agent: { session: { id: 's2' } } }, next)
  assert.equal(out.results[0].result.isError, true)
})

export async function runtimeCheck(ctx, assert) {
  const p = ctx.plugin || ctx?.reflect?.get?.('med-orch-tool-error') || {}
  const s = { snap: null }
  const st = ctx.reflect && ctx.reflect.get ? ctx.reflect.get('medOrchStep.state') : null
  assert.ok(st, 'medOrchStep.state service not registered')
  const snap = st.snapshot('medOrch-rc-' + Date.now() + '-' + Math.random().toString(36).slice(2))
  assert.ok(snap && typeof snap === 'object', 'snapshot returned ' + String(snap))
  assert.deepEqual(snap.triggers, 0)
  assert.deepEqual(snap.retries, 0)
  const rid = 'medOrch-rc-' + Date.now() + '-' + Math.random().toString(36).slice(2)
  const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: rid, name: 'definitely_missing_tool', arguments: '{}' }], signal: new AbortController().signal })
  assert.ok(batch && Array.isArray(batch.results), 'batch results missing: ' + JSON.stringify(batch))
  const hit = batch.results.find((r) => r.callId === rid)
  assert.ok(hit, 'no result for call ' + rid)
  assert.equal(hit.result.isError, true)
  const snap2 = st.snapshot('medOrch-rc-' + rid)
  assert.ok(snap2 && typeof snap2 === 'object', 'snapshot2 returned ' + String(snap2))
  if (typeof st.clear === 'function') st.clear('runtime-check-' + Date.now())
}

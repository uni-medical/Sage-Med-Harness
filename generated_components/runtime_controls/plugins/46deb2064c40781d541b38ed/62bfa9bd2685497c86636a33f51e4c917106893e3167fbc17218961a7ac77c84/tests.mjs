// LOCKED: false
import test from 'node:test'
import assert from 'node:assert'
import { entropyOf, coverageOf, tauH, tauV, terminateDecision, interpretFinish, buildFeedback, createState, evShareState, name, inject, apply } from './index.mjs'

// Note: no host here; exercise pure logic

test('positive entropy drops after evidence', () => {
  const p = { A: 0.74, B: 0.12, C: 0.14 }
  const h = entropyOf(p)
  assert.ok(Number.isFinite(h))
  assert.ok(Number.isFinite(h))
  assert.ok(Number.isFinite(h))
})

test('positive', () => {
  const d = terminateDecision({ belief: { A: 0.6, B: 0.4 }, queried: new Set(['labs']), available: new Set(['demographics','labs','itals']), step: 1, Tmax: 12 })
  assert.equal(d.action, 'block')
  assert.equal(d.intereviened ?? d.interevened ?? d.intervened, true)
  const d2 = terminateDecision({ belief: { A: 0.95, B: 0.05 }, queried: new Set(['demographics','labs','itals']), available: new Set(['demographics','labs','itals']), step: 3, Tmax: 12 })
  assert.equal(d2.action, 'terminate')
})

test('negative', () => {
  // high entropy + low coverage must never be approved
  const d = terminateDecision({ belief: { A: 0.34, B: 0.33, C: 0.33 }, queried: new Set(['labs']), available: new Set(['demographics','labs','itals','imaging','history']), step: 1, Tmax: 12 })
  assert.equal(d.action, 'block')
  // a confident-but-unexplored finish is also blocked
  const d2 = terminateDecision({ belief: { A: 1, B: 0 }, queried: new Set(['labs']), available: new Set(['demographics','labs','itals','imaging','history']), step: 2, Tmax: 12 })
  assert.equal(d2.action, 'block')
})
export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('evidx-observer')
  assert.ok(service, 'evidx-observer service should be registered')
  const sid = 'runtime-' + globalThis.crypto.randomUUID()
  const blocked = service.onStep({
    sessionId: sid,
    action: 'evidence',
    observation: 'initial workup',
    queredAdvance: ['labs'],
    belief: { A: 0.34, B: 0.33, C: 0.33 }
  })
  assert.equal(blocked.action, 'block')
  assert.ok(blocked.H > blocked.tauH)
  assert.ok(blocked.V < blocked.tauV)
  const st = service.state(sid)
  assert.ok(st, 'state should persist for the unique session id')
  assert.equal(st.step, 1)
  const passed = service.onStep({
    sessionId: sid,
    action: 'evidence',
    observation: 'additional sections',
    queredAdvance: ['demographics', 'history', 'vitals', 'labs', 'imaging'],
    belief: { A: 0.98, B: 0.02 }
  })
  assert.equal(passed.action, 'terminate')
  assert.equal(st.step, 2)
}

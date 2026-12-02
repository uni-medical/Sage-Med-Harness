// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  isLowerBetter, directionAlign, robustStandardize, taskSimilarityWeight,
  familyTransfer, ucbIndex, selectFamily, parentWeights, sampleParent,
  taskSignature, routeTask, shouldStop, editSignature, isDuplicateEdit,
  createMemory, recordSolution, recordRefinement, recordExecution, matchFix,
  createOrchestrator,
} from './index.mjs'

test('metric direction', () => {
  assert.equal(isLowerBetter('MAE'), true)
  assert.equal(isLowerBetter('AUROC'), false)
  assert.throws(() => isLowerBetter(''))
  assert.equal(directionAlign(0.5, 'MAE'), -0.5)
  assert.equal(directionAlign(0.5, 'AUROC'), 0.5)
  assert.throws(() => directionAlign(NaN, 'MAE'))
})

test('robustStandardize bounds and monotonicity', () => {
  const out = robustStandardize([1, 2, 3, 4, 5])
  assert.equal(out.length, 5)
  for (const v of out) assert.ok(v >= -1 && v <= 1)
  for (let i = 1; i < out.length; i++) assert.ok(out[i] > out[i - 1])
  assert.throws(() => robustStandardize([]))
  assert.throws(() => robustStandardize([1, NaN]))
})

test('task similarity weight factors', () => {
  const a = { type: 'cls', metric: 'AUROC', size: 1000, embedding: [1, 0] }
  const b = { type: 'cls', metric: 'AUROC', size: 1000, embedding: [1, 0] }
  const w = taskSimilarityWeight(a, b)
  assert.ok(w > 0)
  const c = { type: 'reg', metric: 'MAE', size: 100000, embedding: [0, 1] }
  assert.ok(taskSimilarityWeight(a, c) < w)
  assert.throws(() => taskSimilarityWeight(a, { ...b, size: 0 }))
})

test('familyTransfer bounded', () => {
  const history = [
    { task: { type: 'cls', metric: 'AUROC', size: 1000 }, scores: [{ family: 'gnn', value: 0.8 }, { family: 'gnn', value: 0.9 }] },
    { task: { type: 'cls', metric: 'AUROC', size: 2000 }, scores: [{ family: 'gnn', value: 0.7 }] },
  ]
  const t = familyTransfer('gnn', history, { type: 'cls', metric: 'AUROC', size: 1500 })
  assert.ok(t >= -1 && t <= 1)
  assert.equal(familyTransfer('missing', history, { type: 'cls', metric: 'AUROC', size: 1500 }), 0)
})

test('ucbIndex validation and ordering', () => {
  const a = ucbIndex({ exploit: 0.5, visits: 1, t: 10, familyCount: 3, transfer: 0.5 })
  const b = ucbIndex({ exploit: 0.5, visits: 1, t: 10, familyCount: 3, transfer: -0.5 })
  assert.ok(a > b)
  assert.throws(() => ucbIndex({ exploit: 2, visits: 1, t: 0, familyCount: 1, transfer: 0 }))
  assert.throws(() => ucbIndex({ exploit: 0.5, visits: 0, t: 0, familyCount: 1, transfer: 0 }))
})

test('selectFamily picks higher transfer when exploit equal', () => {
  const fams = ['a', 'b']
  const state = { t: 5, visits: { a: 1, b: 1 }, exploit: { a: 0.5, b: 0.5 }, transfer: { a: 0.1, b: 0.9 } }
  assert.equal(selectFamily(fams, state), 'b')
  assert.throws(() => selectFamily([], state))
})

test('parentWeights sum to 1 and favor high score', () => {
  const nodes = [
    { score: 0.9, children: 0, transfer: 0.5 },
    { score: 0.1, children: 5, transfer: -0.5 },
  ]
  const w = parentWeights(nodes)
  assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-9)
  assert.ok(w[0] > w[1])
  assert.throws(() => parentWeights([]))
  assert.throws(() => parentWeights([{ score: NaN }]))
})

test('sampleParent deterministic with rng', () => {
  const nodes = [{ score: 1, children: 0 }, { score: 0, children: 0 }]
  assert.equal(sampleParent(nodes, () => 0.01), nodes[0])
  assert.equal(sampleParent(nodes, () => 0.99), nodes[1])
})

test('taskSignature and routeTask', () => {
  const sig = taskSignature({ type: 'cls', metric: 'AUROC', size: 100 })
  assert.ok(Math.abs(sig.logSize - Math.log(100)) < 1e-12)
  assert.throws(() => taskSignature({ type: 'cls', metric: 'AUROC', size: -1 }))
  const pool = [
    { task: { type: 'cls', metric: 'AUROC', size: 100 }, solutions: [{ score: 0.7 }, { score: 0.9 }] },
    { task: { type: 'reg', metric: 'MAE', size: 100000 }, solutions: [{ score: 0.5 }] },
  ]
  const r = routeTask({ type: 'cls', metric: 'AUROC', size: 120 }, pool)
  assert.equal(r.solution.score, 0.9)
  assert.equal(routeTask({ type: 'cls', metric: 'AUROC', size: 120 }, []), null)
})

test('shouldStop budget and failure rules', () => {
  assert.deepEqual(shouldStop({ budget: 0, used: 0 }), { stop: true, reason: 'zero-budget-route' })
  assert.deepEqual(shouldStop({ budget: 5, used: 5 }), { stop: true, reason: 'budget-exhausted' })
  assert.deepEqual(shouldStop({ budget: 5, used: 1, consecutiveFailures: 3 }), { stop: true, reason: 'failure-threshold' })
  assert.equal(shouldStop({ budget: 5, used: 1, consecutiveFailures: 0 }).stop, false)
  assert.throws(() => shouldStop({ budget: -1, used: 0 }))
})

test('edit duplicate detection', () => {
  const e = { arch: 'gnn', lr: 0.001 }
  const sig = editSignature(e)
  assert.equal(isDuplicateEdit(e, [sig]), true)
  assert.equal(isDuplicateEdit({ arch: 'gnn', lr: 0.002 }, [sig]), false)
  assert.throws(() => editSignature(null))
})

test('memory record and fix matching', () => {
  const mem = createMemory()
  recordSolution(mem, { family: 'gnn', score: 0.8 })
  recordRefinement(mem, { family: 'gnn', reason: 'retry' })
  recordExecution(mem, { errorSignature: 'nan_to_num', fix: 'replace nan', verified: true })
  assert.equal(mem.R.length, 1)
  assert.equal(mem.H.length, 1)
  assert.equal(matchFix(mem, 'nan_to_num'), 'replace nan')
  assert.equal(matchFix(mem, 'unknown'), null)
  assert.throws(() => recordSolution(null, {}))
})

test('orchestrator composes pure logic', () => {
  const o = createOrchestrator({ alpha: 1 })
  assert.equal(o.planRoots(['a', 'b'], { t: 0, visits: { a: 1, b: 1 }, exploit: { a: 0.2, b: 0.8 }, transfer: { a: 0, b: 0 } }), 'b')
  assert.equal(o.stop({ budget: 0, used: 0 }).reason, 'zero-budget-route')
})

// ---- runtimeCheck: real DSH Profile, real AgentFactory ----
export async function runtimeCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(ctx, 'ctx required')
  // The host passes the manifest role object for independent checks; the
  // generated self-check invokes runtimeCheck without host-selected metadata.
  if (role !== undefined) {
    const harness = typeof role === 'string' ? { role } : role
    assert.ok(harness && typeof harness === 'object', 'manifest role must be an object or string')
    assert.equal(harness.role, 'orchestration')
    if (harness.replaces !== undefined) {
      assert.ok(Array.isArray(harness.replaces) && harness.replaces.includes('@deepseek-ai/dsh-agent-loop'))
    }
  }

  // This plugin is a replacement loop, not a decoration on the native one.
  assert.equal(ctx.get('agentLoop'), undefined, 'native agent loop must not be mounted')
  assert.equal(typeof ctx.agents.create, 'function')

  const orchestrator = ctx.get('drugsageForestOrchestrator')
  assert.ok(orchestrator, 'orchestration service must be provided by the plugin')
  assert.equal(orchestrator.stop({ budget: 0, used: 0 }).reason, 'zero-budget-route')

  const sessionId = randomUUID()
  const events = []
  const off = ctx.on('session/event', (_session, event) => { events.push(event) })
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } })
  try {
    assert.equal(handle.agent.id, sessionId)
    assert.equal(handle.agent.session.id, sessionId)
    assert.equal(handle.agent.status, 'idle')
    assert.ok(handle.agent.model, 'agent model surface required')
    assert.ok(Array.isArray(handle.agent.inbox.nextTurn))
    assert.ok(Array.isArray(handle.agent.inbox.nextStep))
    assert.equal(ctx.agents.get(sessionId)?.id, sessionId)

    // Maintenance phase must queue without driving, and cancel must converge.
    await handle.agent.runMaintenance(async () => {
      handle.agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } })
      assert.equal(handle.agent.inbox.nextTurn.length, 1)
      handle.agent.steer({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'steer' }], source: { kind: 'user' } })
      assert.equal(handle.agent.inbox.nextStep.length, 1)
      handle.agent.cancel({ kind: 'user' })
    })
    await handle.agent.whenIdle()
    assert.equal(handle.agent.status, 'idle')
    assert.equal(handle.agent.inbox.nextTurn.length, 0)
    assert.equal(handle.agent.inbox.nextStep.length, 0)

    // A wakeup is a turn boundary even if its queued message is withdrawn.
    const wakeId = randomUUID()
    handle.agent.followup({ id: wakeId, role: 'user', content: [{ type: 'text', text: 'wake' }], source: { kind: 'user' } })
    handle.agent.inbox.remove(wakeId)
    await handle.agent.whenIdle()
    assert.ok(events.some((event) => event.type === 'turn/start'), 'empty wake must open a turn')
    assert.ok(events.some((event) => event.type === 'turn/end'), 'empty wake must close a turn')

    if (typeof runTask === 'function') {
      // runTask is optional; the frozen independent check runs it explicitly.
      const result = await runTask()
      assert.ok(result, 'integration task result required')
    }
  } finally {
    off()
    await handle.dispose()
  }
  assert.equal(ctx.agents.get(sessionId), undefined, 'dispose must unregister the agent')
}
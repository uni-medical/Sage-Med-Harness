// LOCKED: false
/**
 * Tests for the biolabEval extension.
 *
 * Two layers:
 * - deterministic `node:test` unit tests drive the exported evaluator directly
 *   with host-shaped session events (`{ type, seq, data }`) and no fake context;
 * - `runtimeCheck(ctx, assert)` is exported for the catalog CLI and asserts the
 *   same contract against the real installed host (real SessionStore, real
 *   event dispatch, real service registry). It never builds a fake ctx.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import plugin, {
  apply,
  computeVerdict,
  createEvaluator,
  DEFAULT_MAX_FAILURES,
  DEFAULT_MAX_REPEATED,
  DEFAULT_MIN_MEAN,
  DEFAULT_RUBRIC_CRITERIA,
  inject,
  name,
  normalizeConfig,
  renderReport,
  sessionIdentifier,
  toolSignature,
} from './index.mjs'

const CRITERIA = [...DEFAULT_RUBRIC_CRITERIA]

/** A host-shaped session event, as delivered on `ctx.on('session/event')`. */
function event(type, data, seq = 0) {
  return { type, seq, time: 0, data }
}

function harness(config) {
  const evaluator = createEvaluator(config)
  const send = (sessionId, type, data) => evaluator.record(sessionId, event(type, data))
  const start = (sessionId, turn, step) => send(sessionId, 'step/start', { turn, step })
  const end = (sessionId, turn, step) => send(sessionId, 'step/end', { turn, step })
  const complete = (sessionId, turn, step) => {
    start(sessionId, turn, step)
    end(sessionId, turn, step)
  }
  return { evaluator, send, start, end, complete }
}

test('module exports the DSH plugin contract without importing a host package', () => {
  assert.equal(name, 'biolabEval')
  assert.deepEqual(inject, ['systemPrompt'])
  assert.equal(typeof apply, 'function')
  assert.equal(plugin.name, name)
  assert.deepEqual(plugin.inject, inject)
  assert.equal(typeof plugin.apply, 'function')
})

test('normalizeConfig falls back to the paper defaults', () => {
  const config = normalizeConfig(undefined)
  assert.deepEqual(config.criteria, CRITERIA)
  assert.equal(config.minMean, DEFAULT_MIN_MEAN)
  assert.equal(config.maxRepeated, DEFAULT_MAX_REPEATED)
  assert.equal(config.maxFailures, DEFAULT_MAX_FAILURES)
})

test('normalizeConfig accepts both paper-facing and legacy names', () => {
  const config = normalizeConfig({
    rubricCriteria: ['  toolCalling  ', 'toolCalling', 'fullLoopReasoning', '', 42],
    minRubricMean: 3.5,
    maxRepeatedToolCalls: 1,
    maxFailures: 2,
  })
  assert.deepEqual(config.criteria, ['toolCalling', 'fullLoopReasoning'])
  assert.equal(config.minMean, 3.5)
  assert.equal(config.maxRepeated, 1)
  assert.equal(config.maxFailures, 2)

  const aliased = normalizeConfig({ criteria: ['toolCalling'], minMean: 4, maxRepeated: 0 })
  assert.deepEqual(aliased.criteria, ['toolCalling'])
  assert.equal(aliased.minMean, 4)
  assert.equal(aliased.maxRepeated, 0)
})

test('toolSignature parses the runtime JSON string and ignores key order', () => {
  const first = toolSignature({ name: 'read', arguments: '{"file_path":"/tmp/a.txt","limit":10}' })
  const reordered = toolSignature({ name: 'read', arguments: '{"limit":10,"file_path":"/tmp/a.txt"}' })
  const other = toolSignature({ name: 'read', arguments: '{"file_path":"/tmp/b.txt","limit":10}' })
  assert.equal(first, reordered)
  assert.notEqual(first, other)
  assert.equal(first, 'read({"file_path":"/tmp/a.txt","limit":10})')
})

test('toolSignature keeps distinct non-JSON argument text distinct', () => {
  const first = toolSignature({ name: 'bash', arguments: 'ls  -la' })
  const second = toolSignature({ name: 'bash', arguments: 'ls -l' })
  assert.equal(first, 'bash(ls -la)')
  assert.notEqual(first, second)
  assert.equal(toolSignature({ name: 'read' }), 'read()')
})

test('completed steps are counted and open steps are reported', () => {
  const { evaluator, start, end } = harness()
  start('s1', 0, 0)
  end('s1', 0, 0)
  start('s1', 0, 1)

  const snapshot = evaluator.snapshot('s1')
  assert.equal(snapshot.completedSteps, 1)
  assert.deepEqual(snapshot.openSteps, ['0:1'])
  assert.deepEqual(snapshot.structuralErrors, [])
  assert.equal(snapshot.status, 'needs-revision')
  assert.ok(snapshot.reasons.some(reason => reason.code === 'open-steps'))
})

test('step/end without step/start and duplicate step/start are structural errors', () => {
  const unmatched = harness()
  unmatched.end('s1', 0, 0)
  const unmatchedVerdict = unmatched.evaluator.verdict('s1')
  assert.equal(unmatchedVerdict.completedSteps, 0)
  assert.equal(unmatchedVerdict.status, 'needs-revision')
  assert.ok(unmatchedVerdict.structuralErrors.some(detail => /without a matching/i.test(detail)))

  const duplicate = harness()
  duplicate.start('s1', 0, 0)
  duplicate.start('s1', 0, 0)
  const duplicateVerdict = duplicate.evaluator.verdict('s1')
  assert.equal(duplicateVerdict.status, 'needs-revision')
  assert.ok(duplicateVerdict.structuralErrors.some(detail => /repeated/i.test(detail)))
})

test('a decreasing turn index is structural even with well-formed step pairs', () => {
  const { evaluator, complete } = harness()
  complete('s1', 0, 0)
  complete('s1', 1, 0)
  complete('s1', 0, 5)

  const verdict = evaluator.verdict('s1')
  assert.equal(verdict.completedSteps, 3)
  assert.equal(verdict.status, 'needs-revision')
  assert.deepEqual(verdict.openSteps, [])
  assert.ok(verdict.structuralErrors.some(detail => /turn index decreased/i.test(detail)))
})

test('identical tool calls above the threshold are reported as repeats', () => {
  const { evaluator, send } = harness()
  const count = DEFAULT_MAX_REPEATED + 1
  for (let index = 0; index < count; index += 1) {
    send('s1', 'tool/call', {
      turn: 0,
      step: 0,
      callId: `call-${index}`,
      name: 'read',
      arguments: '{"file_path":"/tmp/same.txt"}',
    })
  }

  const verdict = evaluator.verdict('s1')
  assert.equal(verdict.toolCalls, count)
  assert.equal(verdict.status, 'needs-revision')
  const reason = verdict.reasons.find(entry => entry.code === 'repeated-tool-calls')
  assert.ok(reason, 'a repeated-call reason must be present')
  assert.equal(reason.threshold, DEFAULT_MAX_REPEATED)
  assert.equal(reason.detail.length, 1)
})

test('identical names with distinct arguments are not repeats', () => {
  const { evaluator, send } = harness()
  for (const filePath of ['/tmp/a.txt', '/tmp/b.txt', '/tmp/c.txt']) {
    send('s1', 'tool/call', { turn: 0, step: 0, callId: filePath, name: 'read', arguments: `{"file_path":"${filePath}"}` })
  }
  const verdict = evaluator.verdict('s1')
  assert.equal(verdict.toolCalls, 3)
  assert.ok(!verdict.reasons.some(entry => entry.code === 'repeated-tool-calls'))
})

test('only a real isError tool result counts as a tool failure', () => {
  const { evaluator, send } = harness()
  send('s1', 'tool/result', { turn: 0, step: 0, message: { role: 'tool', isError: false } })
  send('s1', 'tool/result', { turn: 0, step: 0, message: { role: 'tool' } })
  send('s1', 'tool/result', { turn: 0, step: 0, error: 'legacy field is not the contract' })
  assert.equal(evaluator.verdict('s1').toolFailures, 0)

  send('s1', 'tool/result', { turn: 0, step: 0, message: { role: 'tool', isError: true } })
  const verdict = evaluator.verdict('s1')
  assert.equal(verdict.toolFailures, 1)
  assert.equal(verdict.status, 'needs-revision')
  assert.ok(verdict.reasons.some(entry => entry.code === 'tool-failures'))
})

test('rubric submission validates criterion and score types', () => {
  const { evaluator } = harness()
  assert.throws(() => evaluator.submitRubric('s1', { criterion: CRITERIA[0], score: 0 }), RangeError)
  assert.throws(() => evaluator.submitRubric('s1', { criterion: CRITERIA[0], score: 6 }), RangeError)
  assert.throws(() => evaluator.submitRubric('s1', { criterion: CRITERIA[0], score: Number.NaN }), RangeError)
  assert.throws(() => evaluator.submitRubric('s1', { criterion: CRITERIA[0], score: '4' }), RangeError)
  assert.throws(() => evaluator.submitRubric('s1', { criterion: '', score: 3 }), TypeError)
  assert.throws(() => evaluator.submitRubric('s1', { criterion: 42, score: 3 }), TypeError)
  assert.equal(evaluator.verdict('s1').rubricMean, null)
})

test('a partial rubric is insufficient evidence, not a failure reason', () => {
  const { evaluator, complete } = harness()
  complete('s1', 0, 0)
  evaluator.submitRubric('s1', { criterion: CRITERIA[0], score: 5 })
  const verdict = evaluator.verdict('s1')
  assert.equal(verdict.status, 'insufficient-evidence')
  assert.deepEqual(verdict.missingCriteria, CRITERIA.slice(1))
  assert.deepEqual(verdict.reasons, [])
  assert.equal(verdict.rubricMean, 5)
})

test('a full sub-threshold rubric yields needs-revision with a rubric reason', () => {
  const { evaluator, complete } = harness()
  complete('s1', 0, 0)
  for (const criterion of CRITERIA) evaluator.submitRubric('s1', { criterion, score: 1 })
  const verdict = evaluator.verdict('s1')
  assert.equal(verdict.status, 'needs-revision')
  assert.equal(verdict.rubricMean, 1)
  const reason = verdict.reasons.find(entry => entry.code === 'rubric-below-threshold')
  assert.ok(reason)
  assert.equal(reason.detail.min, DEFAULT_MIN_MEAN)
})

test('a passing trajectory needs a completed step and the full rubric', () => {
  const { evaluator, complete } = harness()
  for (const criterion of CRITERIA) evaluator.submitRubric('s1', { criterion, score: 4 })
  assert.equal(evaluator.verdict('s1').status, 'insufficient-evidence', 'rubric without a step is not evidence of progress')

  complete('s1', 0, 0)
  const verdict = evaluator.verdict('s1')
  assert.equal(verdict.status, 'pass')
  assert.equal(verdict.completedSteps, 1)
})

test('reset clears one session without touching another', () => {
  const { evaluator, complete } = harness()
  complete('kept', 0, 0)
  for (const criterion of CRITERIA) evaluator.submitRubric('kept', { criterion, score: 5 })

  complete('cleared', 0, 0)
  evaluator.submitRubric('cleared', { criterion: CRITERIA[0], score: 5 })
  evaluator.reset('cleared')

  assert.deepEqual(evaluator.snapshot('cleared').rubric, {})
  assert.equal(evaluator.snapshot('cleared').completedSteps, 0)
  assert.equal(evaluator.verdict('cleared').status, 'insufficient-evidence')
  assert.equal(evaluator.verdict('kept').status, 'pass')
})

test('an unknown session reads as insufficient evidence', () => {
  const { evaluator } = harness()
  const verdict = evaluator.verdict('never-seen')
  assert.equal(verdict.status, 'insufficient-evidence')
  assert.equal(verdict.completedSteps, 0)
  assert.deepEqual(verdict.missingCriteria, CRITERIA)
})

test('the report renders measured values as literal text', () => {
  const { evaluator, complete } = harness()
  complete('s1', 0, 0)
  for (const criterion of CRITERIA) evaluator.submitRubric('s1', { criterion, score: 1 })
  const text = renderReport(evaluator.verdict('s1'))
  assert.match(text, /^\[biolabEval\]/m)
  assert.match(text, /status:\s*needs-revision/i)
  assert.match(text, /rubricMean[^\n]*\b1(?:\.0+)?\b/i)
  assert.match(text, /completedSteps:\s*1\b/)
  assert.match(text, /toolCalls:\s*0\b/)
  assert.match(text, /toolFailures:\s*0\b/)
  assert.doesNotMatch(text, /\{\{/)
})

test('sessionIdentifier accepts session-like values only', () => {
  assert.equal(sessionIdentifier({ id: 'session-a' }), 'session-a')
  assert.equal(sessionIdentifier('session-b'), 'session-b')
  assert.equal(sessionIdentifier({ sessionId: 'session-c' }), 'session-c')
  assert.equal(sessionIdentifier(undefined), null)
  assert.equal(sessionIdentifier({}), null)
})

/**
 * Host-facing behavior probe used by the catalog CLI. It exercises the real
 * installed service through the real SessionStore; it never fabricates a
 * context, service or session. `meta` is accepted for signature compatibility
 * with the CLI harness.
 * @param {object} ctx - real DSH host context.
 * @param {object} hostAssert - assertion library (node:assert compatible).
 * @param {object} [meta] - optional harness metadata.
 */
export async function runtimeCheck(ctx, hostAssert, meta = {}) {
  void meta
  const svc = ctx.reflect.get('biolabEval')
  hostAssert.ok(svc, 'biolabEval must be published with ctx.provide')
  for (const method of ['snapshot', 'submitRubric', 'verdict', 'reset', 'record']) {
    hostAssert.equal(typeof svc[method], 'function', `biolabEval.${method} must be callable`)
  }
  hostAssert.ok(Array.isArray(svc.config.criteria) && svc.config.criteria.length >= 1)
  const criteria = svc.config.criteria.slice()
  const minMean = svc.config.minMean
  const maxRepeated = svc.config.maxRepeated

  const makeSession = () => ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const completeStep = (session, turn, step) => {
    session.append('step/start', { turn, step })
    session.append('step/end', { turn, step })
  }

  // Real events are folded into a real session verdict.
  const graded = makeSession()
  svc.reset(graded.id)
  completeStep(graded, 0, 0)
  svc.submitRubric(graded.id, { criterion: criteria[0], score: 5 })
  const partial = svc.verdict(graded.id)
  hostAssert.equal(partial.completedSteps, 1)
  hostAssert.equal(partial.status, 'insufficient-evidence')
  hostAssert.deepEqual(partial.missingCriteria, criteria.slice(1))
  for (const criterion of criteria.slice(1)) svc.submitRubric(graded.id, { criterion, score: 4 })
  const full = svc.verdict(graded.id)
  hostAssert.equal(full.status, 'pass')
  hostAssert.ok(Math.abs(full.rubricMean - (5 + 4 * (criteria.length - 1)) / criteria.length) < 1e-9)
  hostAssert.deepEqual(svc.snapshot(graded.id).rubric[criteria[0]], 5)

  // A real sub-threshold rubric is a machine-readable revision state.
  const weak = makeSession()
  svc.reset(weak.id)
  completeStep(weak, 0, 0)
  for (const criterion of criteria) svc.submitRubric(weak.id, { criterion, score: 1 })
  const weakVerdict = svc.verdict(weak.id)
  hostAssert.equal(weakVerdict.status, 'needs-revision')
  hostAssert.ok(weakVerdict.rubricMean < minMean)
  hostAssert.ok(weakVerdict.reasons.some(reason => reason.code === 'rubric-below-threshold'))

  // Real tool/call events carry the arguments as a JSON string.
  const repeated = makeSession()
  svc.reset(repeated.id)
  for (let index = 0; index < maxRepeated + 1; index += 1) {
    repeated.append('tool/call', {
      turn: 0,
      step: 0,
      callId: `runtime-repeat-${index}`,
      name: 'read',
      arguments: '{"file_path":"/tmp/runtime-same.txt"}',
    })
  }
  const repeatedVerdict = svc.verdict(repeated.id)
  hostAssert.equal(repeatedVerdict.toolCalls, maxRepeated + 1)
  hostAssert.equal(repeatedVerdict.status, 'needs-revision')
  hostAssert.ok(repeatedVerdict.reasons.some(reason => reason.code === 'repeated-tool-calls'))

  // Real validation failures must be typed errors.
  const probe = makeSession()
  hostAssert.throws(() => svc.submitRubric(probe.id, { criterion: criteria[0], score: 0 }), RangeError)
  hostAssert.throws(() => svc.submitRubric(probe.id, { criterion: '', score: 3 }), TypeError)

  // Reset is scoped to one session.
  svc.reset(probe.id)
  hostAssert.equal(svc.verdict(probe.id).status, 'insufficient-evidence')

  // A real decreasing turn index is structural.
  const nonMonotonic = makeSession()
  svc.reset(nonMonotonic.id)
  completeStep(nonMonotonic, 0, 0)
  completeStep(nonMonotonic, 1, 0)
  completeStep(nonMonotonic, 0, 5)
  const nonMonotonicVerdict = svc.verdict(nonMonotonic.id)
  hostAssert.equal(nonMonotonicVerdict.status, 'needs-revision')
  hostAssert.ok(nonMonotonicVerdict.reasons.some(reason => reason.code === 'structural'))
}
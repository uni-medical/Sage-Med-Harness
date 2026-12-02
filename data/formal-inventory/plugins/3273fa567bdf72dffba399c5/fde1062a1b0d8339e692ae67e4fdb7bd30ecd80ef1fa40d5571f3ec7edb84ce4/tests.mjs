// LOCKED: false
// LOCKED: false
/**
 * evomdt-eval-feedback 的测试。
 *
 * 1. 纯确定性统计（node:test，可在任何环境跑）；
 * 2. runtimeCheck：在真实 DSH 宿主里验证服务注册、真实 SessionEvent 折叠、
 *    以及 applyFeedback 确实写入真实 surface 事件（由 generated-plugin-probe 调用）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  apply,
  name,
  inject,
  meanConfidenceInterval,
  aggregateDimension,
  aggregateRubric,
  icc21,
  spearman,
  tukeyFence,
  identifyWeaknesses,
  suggestPromptRevisions,
  suggestWorkflowAdjustments,
  detectRegression,
  __internals,
} from './index.mjs'

const { createAccumulator, applyEvent, callSignature, MIN_LIKERT_SD } = __internals
const SERVICE_KEY = 'evomdtEvalFeedback'

test('插件身份保持稳定，且不注入额外服务依赖', () => {
  assert.equal(name, 'evomdt-eval-feedback')
  assert.deepEqual(inject, [])
  assert.equal(typeof apply, 'function')
})

test('meanConfidenceInterval：空样本、单样本、常规样本', () => {
  assert.equal(meanConfidenceInterval([]).n, 0)
  assert.ok(Number.isNaN(meanConfidenceInterval([]).mean))

  const single = meanConfidenceInterval([4])
  assert.equal(single.mean, 4)
  assert.equal(single.lower, 4)
  assert.equal(single.upper, 4)

  const ci = meanConfidenceInterval([3, 4, 5])
  assert.equal(ci.n, 3)
  assert.equal(ci.mean, 4)
  assert.ok(ci.lower < ci.mean)
  assert.ok(ci.upper > ci.mean)
  // 标准差越大区间越宽
  assert.ok(ci.upper - ci.lower > meanConfidenceInterval([4, 4, 4], 1.96, 0).upper -
    meanConfidenceInterval([4, 4, 4], 1.96, 0).lower)
})

test('meanConfidenceInterval：minSd 只加宽区间，不改均值', () => {
  const raw = meanConfidenceInterval([3, 3, 3, 3], 1.96, 0)
  assert.equal(raw.mean, 3)
  assert.equal(raw.upper - raw.lower, 0)

  const floored = meanConfidenceInterval([3, 3, 3, 3], 1.96, 0.5)
  assert.equal(floored.mean, 3)
  assert.ok(floored.lower < 3)
  assert.ok(floored.upper > 3)
  assert.equal(floored.sd, 0.5)
})

test('meanConfidenceInterval：非法输入直接抛错', () => {
  assert.throws(() => meanConfidenceInterval('nope'), TypeError)
  assert.throws(() => meanConfidenceInterval([1, 'x']), TypeError)
  assert.throws(() => meanConfidenceInterval([1], 0), RangeError)
  assert.throws(() => meanConfidenceInterval([1], 1.96, -1), RangeError)
})

test('aggregateDimension：均值、区间、高分率', () => {
  const weak = aggregateDimension([3, 3, 3, 3])
  assert.equal(weak.n, 4)
  assert.equal(weak.mean, 3)
  assert.equal(weak.highScoreRate, 0)
  assert.ok(weak.lower < weak.mean && weak.upper > weak.mean)
  assert.equal(weak.sd, MIN_LIKERT_SD)

  const strong = aggregateDimension([5, 5, 4, 5])
  assert.equal(strong.mean, 4.75)
  assert.equal(strong.highScoreRate, 1)
})

test('aggregateDimension：越界评分与阈值被拒绝', () => {
  assert.throws(() => aggregateDimension([0]), RangeError)
  assert.throws(() => aggregateDimension([6]), RangeError)
  assert.throws(() => aggregateDimension([1], 9), RangeError)
  assert.throws(() => aggregateDimension('x'), TypeError)
})

test('aggregateRubric：逐维度聚合', () => {
  const agg = aggregateRubric({ clinicalAppropriateness: [3, 3, 3, 3], safetyAndEthics: [5, 5, 4, 5] })
  assert.deepEqual(Object.keys(agg).sort(), ['clinicalAppropriateness', 'safetyAndEthics'])
  assert.equal(agg.clinicalAppropriateness.mean, 3)
  assert.equal(agg.safetyAndEthics.mean, 4.75)
  assert.throws(() => aggregateRubric([]), TypeError)
})

test('icc21：完全一致的评分者接近 1，随机分歧明显更低', () => {
  const perfect = icc21([[3, 3, 3], [4, 4, 4], [5, 5, 5]])
  assert.ok(perfect > 0.99 && perfect <= 1.0000001)

  const noisy = icc21([[1, 5, 2], [5, 1, 4], [3, 4, 1]])
  assert.ok(Number.isFinite(noisy))
  assert.ok(noisy < perfect)
})

test('icc21：结构非法时抛错', () => {
  assert.throws(() => icc21([[1, 2]]), TypeError)
  assert.throws(() => icc21([[1, 2], [3]]), TypeError)
})

test('spearman：单调关系为 1，并列用平均秩', () => {
  assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1)
  assert.equal(spearman([1, 2, 3, 4], [40, 30, 20, 10]), -1)
  const tied = spearman([1, 2, 2, 3], [1, 2, 2, 4])
  assert.ok(tied > 0.9)
  assert.throws(() => spearman([1, 2], [1]), RangeError)
})

test('tukeyFence：识别离群值', () => {
  const out = tukeyFence([2, 2.1, 2.2, 2.3, 9])
  assert.deepEqual(out.outliers, [9])
  assert.equal(out.inliers.length, 4)
  assert.ok(out.upper < 9)

  const empty = tukeyFence([])
  assert.deepEqual(empty.outliers, [])
})

test('identifyWeaknesses：阈值以下按均值升序', () => {
  const agg = aggregateRubric({
    clinicalAppropriateness: [3, 3, 3, 3],
    safetyAndEthics: [5, 5, 4, 5],
    responseEfficiency: [3, 3, 4, 3],
  })
  assert.deepEqual(identifyWeaknesses(agg).map((w) => w.dimension), ['clinicalAppropriateness', 'responseEfficiency'])
  assert.deepEqual(identifyWeaknesses(agg, 3.0).map((w) => w.dimension), [])
})

test('suggestPromptRevisions：每个薄弱维度一条非空建议', () => {
  const revisions = suggestPromptRevisions(identifyWeaknesses(aggregateRubric({
    clinicalAppropriateness: [3, 3, 3, 3],
    safetyAndEthics: [5, 5, 4, 5],
  })))
  assert.equal(revisions.length, 1)
  assert.equal(revisions[0].dimension, 'clinicalAppropriateness')
  assert.ok(revisions[0].hint.length > 0)

  const unknown = suggestPromptRevisions([{ dimension: 'notADimension', mean: 1 }])
  assert.equal(unknown.length, 1)
  assert.ok(unknown[0].hint.length > 0)
  assert.throws(() => suggestPromptRevisions([{}]), TypeError)
})

test('suggestWorkflowAdjustments：重复调用触发去重建议', () => {
  const out = suggestWorkflowAdjustments({ repeatedToolCalls: 1, failedCompactions: 0, weakDimensions: [] })
  assert.ok(out.some((a) => /dedupe/.test(a.action)))
  assert.deepEqual(suggestWorkflowAdjustments({ repeatedToolCalls: 0, failedCompactions: 0, weakDimensions: [] }), [])
  assert.throws(() => suggestWorkflowAdjustments(null), TypeError)
})

test('detectRegression：容差内不算退化', () => {
  const base = { clinicalAppropriateness: 4.0, safetyAndEthics: 4.0 }
  assert.deepEqual(detectRegression({ clinicalAppropriateness: 3.95, safetyAndEthics: 4.0 }, base), [])
  assert.deepEqual(
    detectRegression({ clinicalAppropriateness: 3.85, safetyAndEthics: 4.0 }, base).map((r) => r.dimension),
    ['clinicalAppropriateness'],
  )
})

test('applyEvent：按真实 SessionEvent 形状累加', () => {
  const acc = createAccumulator()
  assert.deepEqual(acc, {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolFailures: 0,
    repeatedToolCalls: 0,
    failedCompactions: 0,
    lastToolSignature: null,
  })

  const args = JSON.stringify({ command: 'printf alpha', description: 'print alpha' })
  applyEvent(acc, { type: 'turn/start', data: { turn: 1 } })
  applyEvent(acc, { type: 'step/start', data: { turn: 1, step: 1 } })
  applyEvent(acc, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: args } })
  applyEvent(acc, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: args } })
  applyEvent(acc, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c3', name: 'bash', arguments: JSON.stringify({ command: 'printf beta', description: 'print beta' }) } })
  applyEvent(acc, { type: 'tool/result', data: { turn: 1, step: 1, message: { isError: true } } })
  applyEvent(acc, { type: 'tool/result', data: { turn: 1, step: 1, message: { isError: false } } })
  applyEvent(acc, { type: 'compaction/end', data: { error: { message: 'x' } } })
  applyEvent(acc, { type: 'compaction/end', data: {} })
  applyEvent(acc, { type: 'unknown/type', data: {} })

  assert.equal(acc.turns, 1)
  assert.equal(acc.steps, 1)
  assert.equal(acc.toolCalls, 3)
  assert.equal(acc.repeatedToolCalls, 1)
  assert.equal(acc.toolFailures, 1)
  assert.equal(acc.failedCompactions, 1)
})

test('callSignature：参数键序不影响去重判定', () => {
  assert.equal(
    callSignature('bash', JSON.stringify({ b: 1, a: { d: 2, c: 3 } })),
    callSignature('bash', JSON.stringify({ a: { c: 3, d: 2 }, b: 1 })),
  )
  assert.notEqual(callSignature('bash', '{"a":1}'), callSignature('bash', '{"a":2}'))
  assert.notEqual(callSignature('bash', '{"a":1}'), callSignature('read', '{"a":1}'))
})

/**
 * 真实宿主行为检查（generated-plugin-probe 以真实 Profile 调用）。
 * 不使用任何伪造 ctx：服务必须由 `ctx.provide` 注册，并通过 `ctx.reflect.get` 读出。
 */
export async function runtimeCheck(ctx, assertFn) {
  const assert = assertFn
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.equal(session.header.cwd, process.cwd(), 'session cwd must come from meta')

  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service === 'object', 'service must be registered under its name')

  const statsOf = service.stats || service.getStats || service.statsFor
  const evaluateOf = service.evaluate || service.evaluateRubric || service.aggregate
  const applyOf = service.applyFeedback || service.applyEvaluationFeedback || service.applyEvalFeedback || service.injectFeedback
  for (const [label, fn] of [['stats', statsOf], ['evaluate', evaluateOf], ['applyFeedback', applyOf]]) {
    assert.equal(typeof fn, 'function', `service must expose ${label}`)
  }

  const args = JSON.stringify({ command: 'printf alpha', description: 'print alpha' })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('tool/call', { turn: 1, step: 1, callId: 'check-call-1', name: 'bash', arguments: args })
  session.append('tool/call', { turn: 1, step: 1, callId: 'check-call-2', name: 'bash', arguments: args })
  session.append('tool/call', { turn: 1, step: 1, callId: 'check-call-3', name: 'bash', arguments: JSON.stringify({ command: 'printf beta', description: 'print beta' }) })
  session.append('step/end', { turn: 1, step: 1 })

  const stats = statsOf.call(service, session.id)
  assert.equal(stats.turns, 1, 'turn count')
  assert.equal(stats.steps, 1, 'step count')
  assert.equal(stats.toolCalls, 3, 'tool call count')
  assert.equal(stats.repeatedToolCalls, 1, 'one repeated call pair')
  assert.equal(stats.toolFailures, 0, 'no failing tool results')

  const other = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.equal(statsOf.call(service, other.id).toolCalls, 0, 'sessions are isolated')
  assert.equal(statsOf.call(service, 'no-such-session').toolCalls, 0, 'unknown session reads as zero')

  const all = service.allStats()
  assert.equal(all[session.id].toolCalls, 3, 'allStats exposes the observed session')

  const rubric = { clinicalAppropriateness: [3, 3, 3, 3], safetyAndEthics: [5, 5, 4, 5] }
  const evaluation = evaluateOf.call(service, rubric)
  const clinical = evaluation.aggregate.clinicalAppropriateness
  const safety = evaluation.aggregate.safetyAndEthics
  assert.equal(clinical.mean, 3, 'clinical mean')
  assert.equal(safety.mean, 4.75, 'safety mean')
  assert.ok(clinical.lower < clinical.mean && clinical.upper > clinical.mean, 'CI brackets the mean')
  assert.equal(safety.highScoreRate, 1, 'safety high score rate')
  assert.equal(clinical.highScoreRate, 0, 'clinical high score rate')
  assert.deepEqual(evaluation.weaknesses.map((w) => w.dimension), ['clinicalAppropriateness'])
  assert.equal(evaluation.promptRevisions.length, 1)
  assert.ok(evaluation.promptRevisions[0].hint.length > 0, 'revision hint must be actionable')

  assert.throws(() => evaluateOf.call(service, { clinicalAppropriateness: [0] }), 'out-of-range Likert must throw')

  service.setBaseline(session.id, { clinicalAppropriateness: { mean: 4.0 }, safetyAndEthics: { mean: 4.0 } })
  const regressions = service.checkRegression(session.id, {
    clinicalAppropriateness: { mean: 3.85 },
    safetyAndEthics: { mean: 3.95 },
  })
  assert.deepEqual(regressions.map((r) => r.dimension), ['clinicalAppropriateness'], 'regression detection')

  const before = session.snapshotEvents().length
  const applied = applyOf.call(service, session, rubric)
  assert.equal(applied.applied, true, 'feedback must be applied')
  const events = session.snapshotEvents().slice(before)
  const normalize = (s) => String(s).replace(/\s+/g, ' ').trim()
  const hint = normalize(evaluation.promptRevisions[0].hint)
  const visible = events.some((event) => {
    if (event.type !== 'user/message' && event.type !== 'developer/message') return false
    const data = event.data || {}
    const content = event.type === 'user/message' ? data.content : data.message && data.message.content
    const text = Array.isArray(content)
      ? content.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('\n')
      : ''
    return normalize(text).includes(hint)
  })
  assert.ok(visible, 'feedback must land as a real surface message the model can read')

  const adjust = service.workflowAdjustments(session.id)
  assert.ok(JSON.stringify(adjust).match(/dedupe|repeat|duplicate/i), 'repeated calls must suggest dedupe')
}
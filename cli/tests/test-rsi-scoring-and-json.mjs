import assert from 'node:assert/strict'
import {test} from 'node:test'
import {candidateAttemptCount, experimentUsage, parseCritic, parseDesign} from '../../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import {decide, parseReview} from '../../integrations/shusheng-qingnang/lib/creator/evaluation.js'
import {scoreText} from '../../integrations/shusheng-qingnang/lib/creator/scoring.js'

test('parseCritic and parseDesign accept fenced JSON with surrounding explanation text', () => {
  const critic = parseCritic('Review summary:\n```json\n{"allowed":true,"reason":"Bounded edit","issues":[]}\n```\nEnd.')
  assert.equal(critic.allowed, true)
  assert.equal(critic.reason, 'Bounded edit')

  const design = parseDesign('Here is the contract:\n{"name":"test","tasks":[{"id":"t1","input":"x","files":{},"outputFile":null,"checks":[{"type":"json-number","path":"/n","value":1,"role":"quality"}],"calibration":[{"output":"{\\"n\\":1}","valid":true,"quality":1},{"output":"{\\"n\\":2}","valid":true,"quality":0}]}],"evaluation":{"mode":"checks","protocol":"rsi-v3","repetitions":2,"acceptancePolicy":"quality-first","qualityFloor":null,"minGain":0.01},"maxRounds":2,"patience":1,"timeoutMs":60000,"paidServices":[]}\nNote: synthetic only.')
  assert.equal(design.evaluation.protocol, 'rsi-v3')
  assert.equal(design.tasks[0].id, 't1')

  const rev = parseReview('Score:\n```json\n{"valid":true,"quality":0.9,"reason":"Accurate"}\n```\n')
  assert.equal(rev.valid, true)
  assert.equal(rev.quality, 0.9)
})

test('scoreText parses fenced JSON blocks while rejecting non-JSON prose', () => {
  const task = {
    id: 't1',
    input: 'calc',
    checks: [{type: 'json-number', path: '/mean_mmol', value: 6.67, absoluteTolerance: 0.05, role: 'quality'}],
  }
  const ev = {protocol: 'rsi-v3'}
  const fenced = scoreText(task, '```json\n{"mean_mmol": 6.67}\n```', ev)
  assert.equal(fenced.valid, true)
  assert.equal(fenced.quality, 1)

  const proseWithExtraText = scoreText(task, 'The result is:\n```json\n{"mean_mmol": 6.67}\n```\nHope this helps!', ev)
  assert.equal(proseWithExtraText.valid, false)

  const bad = scoreText(task, 'not json at all', ev)
  assert.equal(bad.valid, false)
  assert.equal(bad.quality, 0)
})

test('candidateAttemptCount excludes transient failed Critic and experimentUsage avoids double-counting reused baseline', () => {
  const exp = {
    contract: {evaluation: {protocol: 'rsi-v3'}},
    versions: [
      {id: 'v1'},
      {id: 'v2', critic: {status: 'failed'}},
      {id: 'v3', critic: {status: 'blocked'}},
    ],
    baseline: {
      id: 'run-base',
      candidate: [{run: {usage: {complete: true, totalTokens: 1000}}}],
      parent: [],
    },
    attempts: [
      {
        id: 'run-1',
        candidateId: 'v4',
        reusedBaselineParent: 'run-base',
        parent: [{run: {usage: {complete: true, totalTokens: 1000}}}],
        candidate: [{run: {usage: {complete: true, totalTokens: 900}}}],
      },
    ],
  }
  assert.equal(candidateAttemptCount(exp), 2)
  const usage = experimentUsage(exp)
  assert.equal(usage.runs, 2)
  assert.equal(usage.totalTokens, 1900)
})

test('decide ignores latency noise when tokens are present and improves on >5% token savings', () => {
  const base = {
    complete: true, valid: true, quality: 1, elapsedMs: 10000, tokens: 10000,
    cohortDigest: 'd', modelFingerprint: 'm', matrix: {repetitions: 2},
    repetitionQuality: [{repetition: 0, quality: 1}, {repetition: 1, quality: 1}],
  }
  const ev = {protocol: 'rsi-v3', acceptancePolicy: 'quality-first', qualityFloor: null, minGain: 0.01}
  // Candidate uses 10% fewer tokens despite 2x API latency jitter -> should be accepted
  const fasterTokens = {...base, elapsedMs: 22000, tokens: 9000}
  const resAccept = decide(base, fasterTokens, ev)
  assert.equal(resAccept.accepted, true)
  // Candidate uses 10% more tokens at equal quality -> still rejected
  const worseTokens = {...base, elapsedMs: 5000, tokens: 11000}
  const resReject = decide(base, worseTokens, ev)
  assert.equal(resReject.accepted, false)
  assert.match(resReject.reason, /Token use regressed/)
})

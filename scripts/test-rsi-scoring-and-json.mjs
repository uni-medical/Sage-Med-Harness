import assert from 'node:assert/strict'
import {test} from 'node:test'
import {parseCritic, parseDesign} from '../integrations/shusheng-qingnang/lib/creator/evaluation-protocol.js'
import {parseReview} from '../integrations/shusheng-qingnang/lib/creator/evaluation.js'
import {scoreText} from '../integrations/shusheng-qingnang/lib/creator/scoring.js'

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

// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, evaluateOrchestration, apply, normalizeClusters } from './index.mjs';

test('positive', () => {
  const d = evaluateOrchestration('evidence-reasoning', 0.2, 2, ['pattern-recognition', 'evidence-reasoning'], {});
  assert.deepEqual(d, { trigger: true, nextStage: 'corrective-search', appendSearch: true, rereason: null, reason: 'low-confidence-and-unexplained' });
});

test('negative', () => {
  const d = evaluateOrchestration('evidence-reasoning', 0.9, 0, ['pattern-recognition', 'evidence-reasoning'], {});
  assert.deepEqual(d, { trigger: false, nextStage: 'final-adjudication', appendSearch: false, rereason: null, reason: 'confidence-satisfied' });
});

test('low confidence alone triggers', () => {
  const conf = evaluateOrchestration('candidate-generation', 0.3, 0, ['pattern-recognition', 'candidate-generation'], {});
  assert.equal(conf.trigger, true);
});

test('unexplained cluster alone triggers', () => {
  const u = evaluateOrchestration('candidate-generation', 0.95, 1, ['pattern-recognition', 'candidate-generation'], {});
  assert.equal(u.trigger, true);
  assert.equal(u.nextStage, 'corrective-search');
});

test('after corrective search re-visits earlier stage then final', () => {
  const d = evaluateOrchestration('evidence-reasoning', 0.2, 1, ['pattern-recognition', 'evidence-reasoning', 'corrective-search'], {});
  assert.equal(d.trigger, true);
  assert.equal(d.rereason, 'pattern-recognition');
  assert.equal(d.nextStage, 'final-adjudication');
});

test('boundary threshold', () => {
  const d = evaluateOrchestration('evidence-reasoning', 0.7, 0, ['pattern-recognition', 'evidence-reasoning'], { confidenceThreshold: 0.7 });
  assert.equal(d.trigger, false);
  assert.equal(d.nextStage, 'final-adjudication');
});

test('normalizeClusters cleans', () => {
  assert.deepEqual(normalizeClusters([' a ', '', null, 'b']), ['a', 'b']);
});

export { name, inject };
export async function runtimeCheck(ctx, assert) {
  assert.ok(typeof apply === 'function');
  assert.ok(name === 'orchestration-guard');
  assert.deepEqual(inject, ['agents']);
}
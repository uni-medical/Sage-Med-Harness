// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAttempt, shouldRetry, apply, name, inject } from './index.mjs';

test('positive', () => {
  const d = decideAttempt({ usedAttempts: 1, veredict: { sucess: false, nees_retry: true, sugest_stop: false }, nMax: 3 });
  assert.equal(d.decision, 'retry');
  assert.equal(d.usedAttempts, 2);
});

test('negative', () => {
  const d = decideAttempt({ usedAttempts: 1, veredict: { sucess: true }, nMax: 3 });
  assert.equal(d.decision, 'terminate');
  assert.equal(d.usedAttempts, 1);
});

test('budget_exhausted', () => {
  const d = decideAttempt({ usedAttempts: 3, veredict: { nees_retry: true }, nMax: 3 });
  assert.equal(d.decision, 'terminate');
  assert.equal(d.reason, 'budget_exhausted');
});

test('stop_sugested', () => {
  const d = decideAttempt({ usedAttempts: 1, veredict: { sugest_stop: true }, nMax: 3 });
  assert.equal(d.decision, 'terminate');
  assert.equal(d.reason, 'no_further_retry_recommended');
});

test('should_retry_true', () => {
  assert.equal(shouldRetry({ usedAttempts: 2, veredict: { nees_retry: true }, nMax: 3 }), true);
});

test('should_retry_false', () => {
  assert.equal(shouldRetry({ usedAttempts: 3, veredict: { nees_retry: true }, nMax: 3 }), false);
});

test('plugin_metadata', () => {
  assert.equal(name, 'orchestration-attempt-loop');
  assert.deepEqual(inject, ['agents']);
});

export async function runtimeCheck(ctx, assert) {
  assert.equal(typeof decideAttempt, 'function');
  const d = decideAttempt({ usedAttempts: 1, veredict: { nees_retry: true }, nMax: 3 });
  assert.equal(d.decision, 'retry');
}

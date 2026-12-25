// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Conditions, injectRecord, appendNote, closeDay, apply } from './index.mjs';

test('positive', () => {
  let s = {};
  s = appendNote(s, '2024-01-01', 'Meal 60g raised glucose 40mg/dL.');
  const r = injectRecord(s, 'record-only');
  assert.ok(r.active);
  assert.ok(r.text.includes('Meal 60g raised glucose'));
  assert.ok(r.text.includes('2024-01-01'));
  assert.equal(r.hasPlan, false);
});

test('negative', () => {
  let s = {};
  s = appendNote(s, '2024-01-01', 'Meal 60g raised glucose 40mg/dL.');
  const r = injectRecord(s, 'daily-reset');
  assert.equal(r.active, false);
  assert.equal(r.text, undefined);
  const s2 = closeDay(s, '2024-01-01', 'daily-reset', {});
  assert.deepEqual(s2.personalRecord, {});
  assert.equal(s2.plan, null);
});

test('conditions-differ', () => {
  let s = appendNote({}, 'd1', 'note1');
  s = closeDay(s, 'd1', 'record-review-plan', { plan: 'increase basal', feedback: 'good' });
  const only = injectRecord(s, 'record-only');
  const withPlan = injectRecord(s, 'record-review-plan');
  const withFb = injectRecord(s, 'record-plan-feedback');
  assert.equal(only.hasPlan, false);
  assert.equal(withPlan.hasPlan, true);
  assert.ok(withPlan.text.includes('increase basal'));
  assert.ok(withFb.text.includes('good'));
  assert.equal(new Set([only.text, withPlan.text, withFb.text]).size, 3);
});

export async function runtimeCheck(ctx, assert) {
  assert.equal(typeof ctx.systemPrompt.assemble, 'function');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled);
}
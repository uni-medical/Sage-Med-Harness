// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, validateUpdate, applyUpdate, formatContextSection, apply } from './index.mjs';

test('positive', () => {
  const first = applyUpdate(null, { goals: ['reduce blood pressure'], constraints: ['no strenuous exercise'] });
  const confirmed = applyUpdate(first, { confirm: true, feedback: ['touch sore, preferred gentler walking'] });
  const section = formatContextSection(confirmed);
  assert.ok(section.includes('reduce blood pressure'), 'goal text appears');
  assert.ok(section.includes('no strenuous exercise'), 'constraint appears');
  assert.ok(section.includes('touch sore, preferred gentler walking'), 'feedback appears');
});

test('negative', () => {
  assert.equal(formatContextSection(null), '', 'no memory => empty section');
  assert.equal(formatContextSection(undefined), '', 'undefined => empty section');
});

test('applyUpdate caps and deduplicates', () => {
  let m = null;
  for (let i = 0; i < 25; i++) m = applyUpdate(m, { feedback: [`f${i}`] });
  assert.equal(m.feedback.length, 20, 'capped to 20');
  assert.equal(m.feedback[0], 'f5', 'oldest dropped');
  m = applyUpdate(m, { feedback: ['f24'] });
  assert.equal(m.feedback.length, 20, 'duplicate not appended');
});

test('validateUpdate rejects non-string', () => {
  assert.throws(() => validateUpdate({ goals: [1] }), 'must reject non-string');
});

test('inject lists only services', () => {
  assert.deepEqual(inject.sort(), ['systemPrompt', 'tools'].sort());
});

export async function runtimeCheck(ctx, assert) {
  const uid = `hc-mem-${globalThis.crypto.randomUUID()}}`;
  const baseline = await ctx.systemPrompt.assemble({});
  const baselineText = JSON.stringify(baseline.sections?.map?.((s) => s.text) || []);
  assert.ok(!baselineText.includes(uid), 'baseline should not contain fresh uid');
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uid, name: 'hc_context_memory', arguments: JSON.stringify({ action: 'update', goals: [`goal-${uid}`], constraints: [`constraint-${uid}`], feedback: [`feedback-${uid}`] }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === uid);
  assert.ok(hit, 'tool result present');
  assert.equal(hit.result.isError, false, hit.result.error?.message || 'tool error');
  const after = await ctx.systemPrompt.assemble({});
  const afterText = JSON.stringify({ sections: after?.sections ?? [], contexts: after?.contexts ?? [] });
  assert.ok(afterText.includes(`goal-${uid}`), 'goal appears after update in assembled prompt');
  assert.ok(afterText.includes(`feedback-${uid}`), 'feedback appears after update');
}

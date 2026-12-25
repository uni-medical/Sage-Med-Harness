// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSubmission, normalJSON, createRegistry, processEvent, errorText, apply } from './index.mjs';

test('positive', () => {
  const sub = { content: JSON.stringify({ path: 'train.py' }) };
  const res = evaluateSubmission(sub, { stage: 'any' });
  assert.equal(res.passed, true);
  assert.deepEqual(res.errors, []);
  const bad = { content: '{not json' };
  assert.equal(evaluateSubmission(bad, { stage: 'any' }).passed, false);
});

test('negative', () => {
  const bad = { content: '{not-json' };
  const r = evaluateSubmission(bad, { stage: 'any' });
  assert.equal(r.passed, false);
  assert.equal(r.errors[0].slice(0, 10), 'structure:');
});

test('functional-missing-training', () => {
  const r = evaluateSubmission({ content: JSON.stringify({}) }, { stage: 'training' });
  assert.equal(r.passed, false);
  assert.equal(r.errors.some((e) => e.includes('training script path missing')), true);
});

test('functional-passes-inference', () => {
  const r = evaluateSubmission({ content: JSON.stringify({ inference_path: 'infer.py' }) }, { stage: 'inference' });
  assert.equal(r.passed, true);
});

test('json-non-object-rejected', () => {
  assert.equal(normalJSON('[1,2]').ok, false);
});

test('process-event-reject-then-pass', () => {
  const st = createRegistry();
  const s = { id: 'sess-test', append() { return Promise.resolve(); } };
  const evCall = { type: 'tool/call', data: { callId: 'c1', name: 'final_result' } };
  const evBad = { type: 'tool/result', data: { toolCallId: 'c1', message: { content: '{}', stepId: 'st1' } } };
  processEvent(s, evCall, { stage: 'training' });
  const r1 = processEvent(s, evBad, { stage: 'training' });
  assert.equal(r1.action, 'rejected');
  const evGood = { type: 'tool/result', data: { toolCallId: 'c1', message: { content: JSON.stringify({ training_path: 't.py', arifacts_path: 'artifacts' }), stepId: 'st1' } } };
  const r2 = processEvent(s, evGood, { stage: 'training' });
  assert.equal(r2.action, 'passed');
  assert.equal(errorText(['x'], 's').includes('re-submit'), true);
});

export async function runtimeCheck(ctx, assert2) {
  const mkplic = (n) => 're-' + n + '-' + Math.floor(Math.random() * 1e9);
  const svc = ctx.reflect.get('medFeedEval');
  assert2.ok(svc, 'evaluation service not provided');
  const pass = svc.evaluate({ content: JSON.stringify({}) }, { stage: 'inference' });
  assert2.equal(pass.passed, false, 'missing inference script path should fail');
  const pass2 = svc.evaluate({ content: JSON.stringify({ inference_path: 'infer.py' }) }, { stage: 'inference', ctx: null });
  const sid = mkplic('s');
  const stt = svc.status(sid);
  assert2.equal(Array.isArray(stt.passed), true);
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: mkplic('c'), name: 'medFeedEvalStatus', arguments: JSON.stringify({ sessionId: sid }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId && r.callId.includes('c'));
  assert2.ok(hit, 'medFeedEvalStatus tool result missing');
  assert2.equal(hit.result.isError, false);
  assert2.equal(hit.result.value.sessionId, sid);
}

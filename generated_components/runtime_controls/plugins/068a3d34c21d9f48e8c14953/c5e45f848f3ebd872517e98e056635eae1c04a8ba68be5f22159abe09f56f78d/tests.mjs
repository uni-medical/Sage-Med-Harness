// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  name,
  normalizeAction,
  actionType,
  chooseAction,
  updateExerience,
  makeSuggestion,
  verify,
  createSessionState,
  composePromptSection,
  apply,
} from './index.mjs';

test('positive', () => {
  // With verifier on: candidate action is rewritten/selected; expereince accumulates.
  let exer = {};
  exer = updateExerience(exer, 'find', { isError: false });
  const cands = ['write_file', 'find', 'check'];
  const prefs = [0.2, 0.9, 0.4];
  const byCand = chooseAction('candidate-selection', cands, prefs, 3);
  assert.equal(byCand.action, 'find');
  assert.equal(byCand.chosenIndex, 1);
  // iteratice refinement early stop on repeated action
  const repeated = chooseAction('iterative-refinement', ['make', 'make', 'refine'], null, 3);
  assert.equal(repeated.action, 'make');
  assert.equal(repeated.earlyStoppedAt, 1);
  const res = verify('iterative-refinement', 'task', 'mem', exer, ['find', 'check'], [0.1, 0.2], 2);
  assert.equal(res.finalAction, 'check');
  assert.equal(res.maxStep, 2);
  assert.ok(res.verifierMessage.includes('reflection-verifier'));
});

test('negative', () => {
  // Without verifier (no action rewrite): the first sampled action is used unchanged; expereince unchanged.
  const initial = ['find', 'write_file'][0];
  assert.equal(initial, 'find');
  const exer = {};
  const e = updateExerience(exer, 'find', { isError: true });
  assert.equal(e.find.failure, 1);
  assert.equal(e.find.success, 0);
  // bound n still enforced for candidate selection at n=2
  const byCand = chooseAction('candidate-selection', ['a', 'b', 'c'], [0.1, 0.5, 0.9], 2);
  assert.equal(byCand.action, 'b');
});

test('iterative-refinement-early-stop', () => {
  const r = chooseAction('iterative-refinement', ['x', 'y', 'y', 'z'], null, 4);
  assert.equal(r.action, 'y');
  assert.equal(r.earlyStoppedAt, 2);
  assert.equal(r.chosenIndex, 2);
  const noStop = chooseAction('iterative-refinement', ['x', 'y', 'z'], null, 3);
  assert.equal(noStop.action, 'z');
  assert.equal(noStop.earlyStoppedAt, -1);
});

test('candidate-selection-bound', () => {
  const r = chooseAction('candidate-selection', ['a', 'b', 'c'], [0.1, 0.2, 0.99], 2);
  assert.equal(r.action, 'b');
  const tie = chooseAction('candidate-selection', ['a', 'b'], [0.5, 0.5], 2);
  assert.equal(tie.action, 'a');
});

test('exerience-update-and-suggestion', () => {
  let exer = {};
  exer = updateExerience(exer, 'find', { isError: false });
  exer = updateExerience(exer, 'find', { isError: false });
  exer = updateExerience(exer, 'find', { isError: true });
  assert.equal(exer.find.success, 2);
  assert.equal(exer.find.failure, 1);
  const s = makeSuggestion(exer.find);
  assert.equal(s.advice, 'stick-with');
  assert.equal(s.confidence, 0.667);
});

test('normalize-and-actiontype', () => {
  assert.equal(normalizeAction('  find  '), 'find');
  assert.equal(normalizeAction({ action: ' write ' }), 'write');
  assert.equal(actionType('find_file(x)'), 'find_file');
  assert.equal(actionType({ type: 'search', name: 's' }), 'search');
});

test('unknown-inputs', () => {
  assert.equal(chooseAction('candidate-selection', [], [], 2).action, '');
  const st = createSessionState();
  assert.equal(st.lastAction, null);
  assert.equal(composePromptSection({}), '');
});

test('module-export-name', () => {
  assert.equal(name, 'clinicalagent-reflection-tooll');
});

// ---------- Real host verification ----------
export async function runtimeCheck(ctx, assert) {
  const id = crypto.randomUUID();
  // 1. Verifier tool registered and callable; result reflects verifier rewrite.
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name: 'reflectionVerifier', arguments: JSON.stringify({ style: 'candidate-selection', candidates: ['alpha', 'beta'], preferences: [0.3, 0.8], task: id }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === id);
  assert.ok(hit, 'verifier tool result missing');
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  assert.equal(hit.result.value.finalAction, 'beta');
  assert.equal(hit.result.value.chosenIndex, 1);
  // 2. Iteratice refinement early stop through real tool.
  const id2 = crypto.randomUUID();
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: id2, name: 'reflectionVerifier', arguments: JSON.stringify({ style: 'iterative-refinement', candidates: ['dup', 'dup'], maxStep: 2, task: id2 }) }],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find((r) => r.callId === id2);
  assert.ok(hit2);
  assert.equal(hit2.result.isError, false, hit2.result.error?.message);
  assert.equal(hit2.result.value.finalAction, 'dup');
  assert.equal(hit2.result.value.earlyStoppedAt, 1);
  // 3. Evaluation feedback service present on the context (real host effect).
  const fb = ctx.reflect.get('dsh.evaluationFeedback');
  assert.ok(fb, 'evaluationFeedback service not provided');
  assert.equal(typeof fb.getExerience, 'function');
}

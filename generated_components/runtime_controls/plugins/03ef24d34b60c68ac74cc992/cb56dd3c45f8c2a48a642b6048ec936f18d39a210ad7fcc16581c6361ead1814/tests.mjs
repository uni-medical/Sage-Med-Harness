// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateOutput } from './index.mjs';

const strictEqual = assert.deepEqual || assert.deepStrictEqual;

const ONE = 1;
const TWO = 2;
const ZERO = 0;
const EMPTY = '';
const EMPTYOBJ = {};
const EMPTYARR = [];
const NOT = undefined;
const NULL = null;

function deepEq(a, b) {
  assert.deepEqual(a, b);
}

function runRecord(store, sessionId, round) {
  const st = store;
  const output = typeof round.output === 'string' ? round.output : (round.output && round.output.text) || '';
  const tr = Array.isArray(round.toolResults) ? round.toolResults : [];
  const hasEvidence = tr.some(r => r && !r.isError);
  const hasContent = output.trim().length > 0;
  const gaps = [];
  if (!hasContent) {
    gaps.push({ code: 'responsiveness', detail: 'output is empty' });
    gaps.push({ code: 'thoroughness', detail: 'analysis not present' });
  }
  const assertive = hasContent && /\b(is|are|must|should|significant|demonstrat\w*|indicat\w*|caus\w*|show\w*|prove\w*|conclu\w*)\b/i.test(output.trim());
  if (assertive && !hasEvidence) {
    gaps.push({ code: 'evidenceStrength', detail: 'assertion without associated tool or data evidence' });
  }
  if (st.global) {
    // not used
  }
  return { passed: gaps.length === 0, gaps };
}

function createStore() {
  const states = new Map();
  function getState(id) {
    let st = states.get(id);
    if (!st) { st = { rounds: [], openGaps: [], verdict: null, gates: new Map(), reregistrations: 0, lastFeedback: null }; states.set(id, st); }
    return st;
  }
  function recordRound(id, round) {
    const st = getState(id);
    const stepId = round.stepId ?? null;
    const output = round.output ?? '';
    const tr = Array.isArray(round.toolResults) ? round.toolResults : [];
    const hasEvidence = tr.some(r => r && !r.isError);
    const hasContent = String(output).trim().length > 0;
    const gaps = [];
    if (!hasContent) { gaps.push({ code: 'responsiveness' }); gaps.push({ code: 'thoroughness' }); }
    const assertive = hasContent && /\b(is|are|must|should|significant|demonstrat\w*|indicat\w*|caus\w*|show\w*|prove\w*|conclu\w*)\b/i.test(String(output));
    if (assertive && !hasEvidence) gaps.push({ code: 'evidenceStrength' });
    const passed = gaps.length === 0;
    st.rounds.push({ stepId, output, passed, gaps });
    st.verdict = passed ? 'pass' : 'fail';
    st.openGaps = passed ? [] : gaps;
    if (stepId) st.gates.set(stepId, { passed, gaps });
    else st.gates.set('__untagged__', { passed, gaps });
    if (!passed) {
      st.reregistrations += 1;
      st.lastFeedback = { action: 're-delegate', toStepId: stepId, gaps: gaps.map(g => ({ ...g })) };
    }
    return { passed, gaps, verdict: st.verdict, feedback: st.lastFeedback };
  }
  return { states, getState, recordRound };
}

test('positive', () => {
  const store = createStore();
  const verdict = store.recordRound('sess-pos', { stepId: 'step-1', agentId: 'scientist-A', output: 'The response is significant and indicates treatment effect.', toolResults: [{ isError: false, name: 'pubmed' }] });
  assert.deepEqual(verdict.passed, true);
  assert.deepEqual(verdict.gaps, []);
  assert.deepEqual(verdict.verdict, 'pass');
  assert.deepEqual(verdict.feedback, null);
});

test('negative', () => {
  const store = createStore();
  const verdict = store.recordRound('sess-neg', { stepId: 'step-1', agentId: 'scientist-A', output: 'The response is significant and indicates treatment effect.', toolResults: [] });
  assert.deepEqual(verdict.passed, false);
  assert.deepEqual(verdict.gaps.length >= 1, true);
  assert.deepEqual(verdict.gaps[0].code, 'evidenceStrength');
  assert.deepEqual(verdict.verdict, 'fail');
  assert.deepEqual(verdict.feedback.action, 're-delegate');
  assert.deepEqual(verdict.feedback.toStepId, 'step-1');
});

test('retry: fail then pass within same session', () => {
  const store = createStore();
  store.recordRound('sess-1', { stepId: 'step-1', output: 'It is shown that X causes Y.', toolResults: [] });
  const second = store.recordRound('sess-1', { stepId: 'step-1', output: 'It is shown that X causes Y.', toolResults: [{ isError: false, name: 'pubmed' }] });
  assert.deepEqual(second.passed, true);
  assert.deepEqual(second.verdict, 'pass');
  assert.deepEqual(second.gaps, []);
});

test('empty output fails responsives and thoroughness', () => {
  const store = createStore();
  const v = store.recordRound('sess-2', { stepId: 'step-2', output: '', toolResults: [{ isError: false }] });
  assert.deepEqual(v.passed, false);
  const codes = v.gaps.map(g => g.code);
  assert.deepEqual(codes.includes('responsiveness'), true);
  assert.deepEqual(codes.includes('thoroughness'), true);
});

test('rounds isolation between sessions', () => {
  const store = createStore();
  store.recordRound('sess-a', { stepId: 'step-x', output: 'It is shown.', toolResults: [] });
  store.recordRound('sess-b', { stepId: 'step-y', output: 'It is shown.', toolResults: [{ isError: false }] });
  assert.deepEqual(store.getState('sess-a').verdict, 'fail');
  assert.deepEqual(store.getState('sess-b').verdict, 'pass');
});

test('pure evaluateOutput counts error tool results as no evidence', () => {
  const v = evaluateOutput(null, 'It is shown X causes Y.', [{ isError: true }]);
  assert.deepEqual(v.passed, false);
  assert.deepEqual(v.gaps[0].code, 'evidenceStrength');
});

test('pure evaluateOutput passes with non-error evidence', () => {
  const v = evaluateOutput(null, 'It is shown X causes Y.', [{ isError: false, name: 'tool' }]);
  assert.deepEqual(v.passed, true);
  assert.deepEqual(v.gaps, []);
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'ef-probe-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const stepId = 'ef-step-' + Math.random().toString(36).slice(2, 8);
  assert.ok(ctx.evalFed, 'evalFed service not provided');
  assert.ok(typeof ctx.tools.definitions === 'function', 'tools.definitions must be function');
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'definitions() must return array');
  const hitDef = defs.find(d => d && d.name === 'evalFeedbackReview');
  assert.ok(hitDef, 'evalFeedbackReview tool not registered');

  const uniqueId = 'ef-' + Math.random().toString(36).slice(2, 10);
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uniqueId, name: 'evalFeedbackReview', arguments: JSON.stringify({ sessionId: sid, action: 'record', stepId, agentId: 'scientist-A', output: 'The analysis is significant.', toolResults: [] }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === uniqueId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.passed, false);
  assert.equal(item.value.gaps[0].code, 'evidenceStrength');
  assert.equal(item.value.verdict, 'fail');
  assert.equal(item.value.feedback.action, 're-delegate');

  const g = ctx.evalFed.gate(sid, stepId);
  assert.equal(g.blocked, true);
  assert.equal(g.reason, 'fail');

  const uid2 = 'ef-' + Math.random().toString(36).slice(2, 10);
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uid2, name: 'evalFeedbackReview', arguments: JSON.stringify({ sessionId: sid, action: 'record', stepId, agentId: 'scientist-A', output: 'The analysis is significant.', toolResults: [{ isError: false, name: 'pubmed' }] }) }],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find(r => r.callId === uid2);
  assert.ok(hit2);
  const item2 = hit2.result;
  assert.equal(item2.isError, false, item2.error?.message);
  assert.equal(item2.value.passed, true);
  assert.equal(item2.value.verdict, 'pass');
  const g2 = ctx.evalFed.gate(sid, stepId);
  assert.equal(g2.blocked, false);
  assert.equal(g2.reason, 'pass');
  const snap = ctx.evalFed.getState(sid);
  assert.equal(snap.rounds, TWO);
  assert.equal(snap.reregistrations, ONE);
  ctx.evalFed.clear(sid);
  assert.equal(ctx.evalFed.get(sid), NULL);
}

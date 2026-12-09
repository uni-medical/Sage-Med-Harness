// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeWinScore,
  summarizeSuccessRate,
  scoreMcq,
  compareAutoWithManual,
  buildFeedbackSignal,
  apply,
  name,
  inject,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'biomedagent-win-score-eval');
  assert.deepEqual(inject, []);
});

test('computeWinScore: all milestones achieved -> 1 / success', () => {
  const r = computeWinScore(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd']);
  assert.equal(r.winScore, 1);
  assert.equal(r.status, 'success');
  assert.deepEqual(r.missing, []);
});

test('computeWinScore: 1 of 4 -> 0.25 / failed', () => {
  const r = computeWinScore(['a', 'b', 'c', 'd'], ['a']);
  assert.equal(r.winScore, 0.25);
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.missing, ['b', 'c', 'd']);
});

test('computeWinScore: none achieved -> 0', () => {
  const r = computeWinScore(['a', 'b'], []);
  assert.equal(r.winScore, 0);
  assert.equal(r.status, 'failed');
});

test('computeWinScore: object milestones with labels', () => {
  const r = computeWinScore([{ id: 'x', label: 'Align' }, { id: 'y' }], ['x', 'y']);
  assert.equal(r.winScore, 1);
  assert.equal(r.totalCount, 2);
});

test('computeWinScore: rejects unknown achieved id', () => {
  assert.throws(() => computeWinScore(['a'], ['zzz']), RangeError);
});

test('computeWinScore: rejects empty milestones', () => {
  assert.throws(() => computeWinScore([], []), TypeError);
});

test('computeWinScore: rejects duplicate milestone ids', () => {
  assert.throws(() => computeWinScore(['a', 'a'], []), TypeError);
});

test('computeWinScore: rejects non-array achieved', () => {
  assert.throws(() => computeWinScore(['a'], 'a'), TypeError);
});

test('summarizeSuccessRate: mixed records', () => {
  const s = summarizeSuccessRate([
    { winScore: 1 },
    { winScore: 0.25 },
    { winScore: 1 },
    { winScore: 0 },
  ]);
  assert.equal(s.total, 4);
  assert.equal(s.success, 2);
  assert.equal(s.failed, 2);
  assert.equal(s.successRate, 0.5);
  assert.equal(s.meanWinScore, 0.5625);
});

test('summarizeSuccessRate: empty -> zeros', () => {
  const s = summarizeSuccessRate([]);
  assert.deepEqual(s, { total: 0, success: 0, failed: 0, successRate: 0, meanWinScore: 0 });
});

test('summarizeSuccessRate: rejects out-of-range winScore', () => {
  assert.throws(() => summarizeSuccessRate([{ winScore: 1.5 }]), RangeError);
  assert.throws(() => summarizeSuccessRate([{ winScore: -0.1 }]), RangeError);
  assert.throws(() => summarizeSuccessRate([{ winScore: Number.NaN }]), RangeError);
});

test('scoreMcq: single correct answer', () => {
  const qs = [{ id: 'q1', options: ['A', 'B', 'C', 'D', 'E'], correct: ['C'] }];
  const r = scoreMcq(qs, { q1: 'C' });
  assert.equal(r.correct, 1);
  assert.equal(r.accuracy, 1);
});

test('scoreMcq: multi correct requires exact set', () => {
  const qs = [{ id: 'q1', options: ['A', 'B', 'C', 'D', 'E'], correct: ['A', 'D'] }];
  assert.equal(scoreMcq(qs, { q1: ['A', 'D'] }).correct, 1);
  assert.equal(scoreMcq(qs, { q1: ['A'] }).correct, 0);
  assert.equal(scoreMcq(qs, { q1: ['A', 'D', 'E'] }).correct, 0);
});

test('scoreMcq: unanswered counts as wrong', () => {
  const qs = [{ id: 'q1', options: ['A', 'B', 'C', 'D', 'E'], correct: ['B'] }];
  const r = scoreMcq(qs, {});
  assert.equal(r.correct, 0);
  assert.equal(r.accuracy, 0);
});

test('scoreMcq: rejects non-5-option question', () => {
  assert.throws(
    () => scoreMcq([{ id: 'q1', options: ['A', 'B'], correct: ['A'] }], {}),
    RangeError,
  );
});

test('scoreMcq: rejects unknown picked option', () => {
  const qs = [{ id: 'q1', options: ['A', 'B', 'C', 'D', 'E'], correct: ['A'] }];
  assert.throws(() => scoreMcq(qs, { q1: 'Z' }), RangeError);
});

test('compareAutoWithManual: agreement and confusion', () => {
  const r = compareAutoWithManual([
    { autoWinScore: 1, manualWinScore: 1 },
    { autoWinScore: 0.5, manualWinScore: 0.25 },
    { autoWinScore: 1, manualWinScore: 0.5 },
    { autoWinScore: 0.25, manualWinScore: 1 },
  ]);
  assert.equal(r.total, 4);
  assert.equal(r.agree, 2);
  assert.equal(r.agreementRate, 0.5);
  assert.equal(r.autoPosManualNeg, 1);
  assert.equal(r.autoNegManualPos, 1);
});

test('compareAutoWithManual: rejects empty', () => {
  assert.throws(() => compareAutoWithManual([]), TypeError);
});

test('buildFeedbackSignal: lists failed tasks with missing milestones', () => {
  const s = buildFeedbackSignal([
    { taskId: 't1', winScore: 1, missing: [] },
    { taskId: 't2', winScore: 0.5, missing: ['m2', 'm3'] },
  ]);
  assert.equal(s.failedCount, 1);
  assert.equal(s.failed[0].taskId, 't2');
  assert.deepEqual(s.failed[0].missing, ['m2', 'm3']);
});

test('buildFeedbackSignal: rejects missing taskId', () => {
  assert.throws(() => buildFeedbackSignal([{ winScore: 0.5 }]), TypeError);
});

test('apply: registers service and evaluates tasks', () => {
  const provided = {};
  const ctx = {
    provide(k, v) {
      provided[k] = v;
    },
    on() {},
  };
  const svc = apply(ctx, {});
  assert.ok(provided.biomedagentWinScoreEval);
  svc.registerTask('t1', ['a', 'b', 'c', 'd']);
  const rec = svc.evaluate('t1', ['a']);
  assert.equal(rec.winScore, 0.25);
  assert.equal(rec.status, 'failed');
  assert.equal(svc.summary().successRate, 0);
  assert.equal(svc.feedback().failedCount, 1);
});

test('apply: rejects duplicate task registration', () => {
  const ctx = { provide() {}, on() {} };
  const svc = apply(ctx, {});
  svc.registerTask('t1', ['a']);
  assert.throws(() => svc.registerTask('t1', ['b']), RangeError);
});

test('apply: rejects evaluation of unknown task', () => {
  const ctx = { provide() {}, on() {} };
  const svc = apply(ctx, {});
  assert.throws(() => svc.evaluate('nope', []), RangeError);
});

test('apply: maxTasks enforced', () => {
  const ctx = { provide() {}, on() {} };
  const svc = apply(ctx, { maxTasks: 1 });
  svc.registerTask('t1', ['a']);
  assert.throws(() => svc.registerTask('t2', ['a']), RangeError);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.biomedagentWinScoreEval;
  assert.ok(svc, 'evaluation service must be provided on ctx');

  svc.registerTask('runtime-task-1', ['align', 'dedup', 'call', 'annotate']);
  const partial = svc.evaluate('runtime-task-1', ['align']);
  assert.equal(partial.winScore, 0.25);
  assert.equal(partial.status, 'failed');

  svc.registerTask('runtime-task-2', ['align', 'dedup']);
  const full = svc.evaluate('runtime-task-2', ['align', 'dedup']);
  assert.equal(full.winScore, 1);
  assert.equal(full.status, 'success');

  const summary = svc.summary();
  assert.equal(summary.total, 2);
  assert.equal(summary.success, 1);
  assert.equal(summary.successRate, 0.5);

  const fb = svc.feedback();
  assert.equal(fb.failedCount, 1);
  assert.equal(fb.failed[0].taskId, 'runtime-task-1');

  let rejected = false;
  try {
    svc.evaluate('runtime-task-1', ['not-a-milestone']);
  } catch (err) {
    rejected = err instanceof RangeError;
  }
  assert.ok(rejected, 'unknown milestone must be rejected');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const observed = svc.events().filter((e) => e.kind === 'session/observed');
  assert.ok(observed.length >= 1, 'native session events must be observed');
}

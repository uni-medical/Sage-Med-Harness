// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  decomposeVariance,
  answerRateAndSharedScore,
  summarizeProcessDiagnostics,
  pairedAblation,
  summarizeExecutionEvidence,
  buildEnvironmentReport,
  createEvaluationService,
  apply,
} from './index.mjs';

const SERVICE = 'mhEvalFeedbackEvaluation';
const EPS = 1e-9;

function close(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label} must be a number, got ${typeof actual}`);
  assert.ok(Math.abs(actual - expected) <= EPS, `${label}: expected ${expected}, got ${actual}`);
}

test('plugin metadata is stable', () => {
  assert.equal(name, 'mh-eval-feedback');
  assert.deepEqual(inject, []);
});

test('decomposeVariance splits model/harness/interaction/run on a balanced design', () => {
  // 2 model x 2 harness x 2 seed: model effect +-0.1, harness effect +-0.05, no interaction.
  const cells = [];
  for (const [model, m] of [['m1', 0.1], ['m2', -0.1]]) {
    for (const [harness, h] of [['h1', 0.05], ['h2', -0.05]]) {
      for (const seed of ['s1', 's2']) cells.push({ model, harness, seed, value: 0.5 + m + h });
    }
  }
  const out = decomposeVariance(cells);
  close(out.grandMean, 0.5, 'grandMean');
  close(out.ss.model, 0.08, 'SS_model');
  close(out.ss.harness, 0.02, 'SS_harness');
  close(out.ss.interaction, 0, 'SS_interaction');
  close(out.ss.run, 0, 'SS_run');
  close(out.ss.total, 0.1, 'SS_total');
  close(out.shares.model, 0.8, 'model share');
  close(out.shares.harness, 0.2, 'harness share');
  close(out.hv, 0.0025, 'HV');
  close(out.mv, 0.01, 'MV');
  close(out.hvOverMv, 0.25, 'HV/MV');
  assert.deepEqual(out.counts, { models: 2, harnesses: 2, seeds: 2, cells: 8 });
});

test('decomposeVariance rejects duplicates, unbalanced designs and out-of-range values', () => {
  const ok = [
    { model: 'm1', harness: 'h1', seed: 's1', value: 0.5 },
    { model: 'm1', harness: 'h2', seed: 's1', value: 0.5 },
    { model: 'm2', harness: 'h1', seed: 's1', value: 0.5 },
    { model: 'm2', harness: 'h2', seed: 's1', value: 0.5 },
  ];
  assert.throws(() => decomposeVariance([...ok, ok[0]]), /duplicate/);
  assert.throws(() => decomposeVariance(ok.slice(0, 3)), /not balanced/);
  assert.throws(() => decomposeVariance([{ ...ok[0], value: 1.2 }]), /\[0,1\]/);
  const zero = decomposeVariance(ok);
  assert.equal(zero.shares.model, null);
  assert.equal(zero.hvOverMv, null);
});

test('answerRateAndSharedScore scopes matched pairs per model', () => {
  // Both models answer the same task+seed. A task+seed-only key would overwrite m1 with m2.
  const episodes = [
    { model: 'm1', harness: 'h1', task: 't1', seed: 's1', answered: true, score: 0.8 },
    { model: 'm1', harness: 'h2', task: 't1', seed: 's1', answered: true, score: 0.2 },
    { model: 'm2', harness: 'h1', task: 't1', seed: 's1', answered: true, score: 0.6 },
    { model: 'm2', harness: 'h2', task: 't1', seed: 's1', answered: true, score: 0.4 },
  ];
  const out = answerRateAndSharedScore(episodes);
  assert.equal(out.sharedPairCount, 2, 'each model contributes its own matched pair');
  close(out.sharedScore.h1, 0.7, 'h1 averaged over both model-scoped pairs');
  close(out.sharedScore.h2, 0.3, 'h2 averaged over both model-scoped pairs');
  close(out.answerRate.h1, 1, 'answer rate h1');
  assert.deepEqual([...out.harnesses].sort(), ['h1', 'h2']);
});

test('answerRateAndSharedScore excludes pairs where any harness did not answer', () => {
  const episodes = [
    { model: 'm1', harness: 'h1', task: 't1', seed: 's1', answered: true, score: 0.5 },
    { model: 'm1', harness: 'h2', task: 't1', seed: 's1', answered: false, score: 0.0 },
    { model: 'm1', harness: 'h1', task: 't2', seed: 's1', answered: true, score: 1.0 },
    { model: 'm1', harness: 'h2', task: 't2', seed: 's1', answered: true, score: 0.5 },
  ];
  const out = answerRateAndSharedScore(episodes);
  assert.equal(out.sharedPairCount, 1);
  close(out.answerRate.h2, 0.5, 'unanswered episode stays in the denominator');
  close(out.sharedScore.h1, 1.0, 'only the fully answered pair is scored');
  close(out.sharedScore.h2, 0.5, 'answered-with-zero is a real score');
});

test('summarizeProcessDiagnostics aggregates each diagnostic and judge dimension', () => {
  const out = summarizeProcessDiagnostics([
    { harness: 'h1', selectionF1: 0.4, referenceRecall: 0.2, processCheckRate: 0.5, judge: { toolUse: 0.6, grounding: 0.8, recovery: 1.0 } },
    { harness: 'h1', selectionF1: 0.6, referenceRecall: 0.4, processCheckRate: 0.5, judge: { toolUse: 0.0, grounding: 0.2, recovery: 0.0 } },
    { harness: 'h2', selectionF1: 1.0 },
  ]);
  close(out.h1.selectionF1, 0.5, 'selectionF1');
  close(out.h1.referenceRecall, 0.3, 'referenceRecall');
  close(out.h1.processCheckRate, 0.5, 'processCheckRate');
  close(out.h1.judgeMean, 2.6 / 6, 'judgeMean averages every judge dimension');
  assert.equal(out.h1.n.judge, 2);
  close(out.h2.selectionF1, 1.0, 'h2 selectionF1');
  assert.equal(out.h2.judgeMean, null);
  assert.equal(out.h1.n.referenceRecall, 2);
});

test('pairedAblation is deterministic and reports a task-bootstrap interval', () => {
  const pairs = [
    { task: 't1', seed: 's1', full: 0.4, switched: 0.6 },
    { task: 't1', seed: 's2', full: 0.6, switched: 0.8 },
    { task: 't2', seed: 's1', full: 0.5, switched: 0.4 },
  ];
  const a = pairedAblation(pairs, { resamples: 200, seed: 7 });
  const b = pairedAblation(pairs, { resamples: 200, seed: 7 });
  close(a.meanChange, 0.05, 'meanChange is the mean of per-task mean changes');
  assert.deepEqual(a.ci95, b.ci95);
  assert.ok(a.ci95[0] <= a.meanChange && a.meanChange <= a.ci95[1]);
  assert.equal(a.taskCount, 2);
  assert.equal(a.pairCount, 3);
  close(a.perSeedChange.s1, 0.05, 'per-seed mean change');
  assert.throws(() => pairedAblation(pairs, { resamples: 0 }), /resamples/);
});

test('summarizeExecutionEvidence sums counters and takes the median turn count', () => {
  const out = summarizeExecutionEvidence([
    { condition: 'full', overflows: 1, timeouts: 0, rejectedCalls: 2, turns: 3 },
    { condition: 'full', overflows: 0, timeouts: 1, rejectedCalls: 0, turns: 9, noValidSubmission: 1 },
    { condition: 'switched', turns: 4 },
  ]);
  assert.equal(out.full.episodes, 2);
  assert.equal(out.full.overflows, 1);
  assert.equal(out.full.timeouts, 1);
  assert.equal(out.full.rejectedCalls, 2);
  assert.equal(out.full.noValidSubmission, 1);
  close(out.full.medianTurns, 6, 'median of [3,9]');
  assert.equal(out.switched.medianTurns, 4);
});

test('buildEnvironmentReport groups by environment and keeps answer metrics when decomposition fails', () => {
  const episodes = [];
  for (const [model, m] of [['m1', 0.1], ['m2', -0.1]]) {
    for (const [harness, h] of [['h1', 0.05], ['h2', -0.05]]) {
      for (const seed of ['s1', 's2']) {
        episodes.push({ environment: 'MedTool', model, harness, seed, task: 't1', answered: true, score: 0.5 + m + h });
      }
    }
  }
  episodes.push({ environment: 'MedPlanning', model: 'm1', harness: 'h1', seed: 'p1', task: 'pt1', answered: true, score: 0.5, process: { selectionF1: 0.5 } });
  episodes.push({ environment: 'MedPlanning', model: 'm1', harness: 'h2', seed: 'p1', task: 'pt1', answered: true, score: 0.0 });
  const report = buildEnvironmentReport(episodes);
  assert.deepEqual(Object.keys(report), ['MedTool', 'MedPlanning']);
  assert.equal(report.MedTool.decomposition.error, undefined);
  assert.equal(report.MedTool.answer.sharedPairCount, 4);
  close(report.MedTool.answer.sharedScore.h1, 0.55, 'MedTool shared h1');
  close(report.MedPlanning.answer.sharedScore.h2, 0, 'shared score keeps an answered zero');
  close(report.MedPlanning.process.h1.selectionF1, 0.5, 'process is reported per environment');

  episodes.push({ environment: 'MedTool', model: 'm1', harness: 'h1', seed: 's3', task: 't1', answered: true, score: 0.5 });
  const broken = buildEnvironmentReport(episodes).MedTool;
  assert.match(broken.decomposition.error, /balanced/);
  assert.equal(typeof broken.answer.answerRate.h1, 'number', 'answer metrics survive unbalanced decomposition');
});

test('decomposeVariance pools raw run variation across tasks inside a condition', () => {
  // Single model/harness cell with two task runs: 0.5 and 1.0. The cell mean (0.75) hides their
  // spread, so the run SS must come from the raw runs, not from the collapsed cell.
  const cells = [
    { model: 'm1', harness: 'h1', seed: 'p1', value: 0.75 },
    { model: 'm1', harness: 'h2', seed: 'p1', value: 0 },
  ];
  const runs = [
    { model: 'm1', harness: 'h1', score: 0.5 },
    { model: 'm1', harness: 'h1', score: 1.0 },
    { model: 'm1', harness: 'h2', score: 0 },
    { model: 'm1', harness: 'h2', score: 0 },
  ];
  const out = decomposeVariance(cells, { runs });
  close(out.ss.harness, 0.28125, 'SS_harness');
  close(out.ss.run, 0.125, 'SS_run');
  close(out.ss.total, 0.40625, 'SS_total');
  assert.equal(out.hvOverMv, null);
  const withoutRuns = decomposeVariance(cells);
  close(withoutRuns.ss.run, 0, 'without raw runs the collapsed seed cell has no spread');
});

test('buildEnvironmentReport keeps task-level run variance for a single-seed design', () => {
  const episodes = [
    { environment: 'MedPlanning', model: 'm1', harness: 'h1', seed: 'p1', task: 'pt-1', answered: true, score: 0.5 },
    { environment: 'MedPlanning', model: 'm1', harness: 'h1', seed: 'p1', task: 'pt-2', answered: true, score: 1.0 },
    { environment: 'MedPlanning', model: 'm1', harness: 'h2', seed: 'p1', task: 'pt-1', answered: true, score: 0.0 },
    { environment: 'MedPlanning', model: 'm1', harness: 'h2', seed: 'p1', task: 'pt-2', answered: false, score: 0.0 },
  ];
  const plan = buildEnvironmentReport(episodes).MedPlanning;
  close(plan.decomposition.ss.harness, 0.28125, 'SS_harness');
  close(plan.decomposition.ss.run, 0.125, 'SS_run');
  assert.equal(plan.decomposition.hvOverMv, null);
});

test('service validates episodes, notifies once per record and clears all state', () => {
  const svc = createEvaluationService();
  assert.deepEqual(svc.report(), {});
  assert.equal(svc.listEpisodes().length, 0);
  assert.throws(() => svc.recordEpisode({ environment: 'MedTool', model: 'm1', harness: 'h1', seed: 's1', task: 't1', score: 1.5 }), /score/);
  assert.throws(() => svc.recordEpisode({ environment: 'MedTool', harness: 'h1', seed: 's1', task: 't1', score: 0.5 }), /episode\.model/);
  let notified = 0;
  const off = svc.onUpdate(() => { notified += 1; });
  assert.equal(svc.recordEpisode({ environment: 'MedTool', model: 'm1', harness: 'h1', seed: 's1', task: 't1', answered: true, score: 0.5 }), 1);
  assert.equal(notified, 1);
  off();
  assert.equal(svc.listEpisodes()[0].answered, true);
  assert.deepEqual(Object.keys(svc.report()), ['MedTool']);
  svc.clear();
  assert.deepEqual(svc.report(), {});
  assert.equal(svc.listEpisodes().length, 0);
});

test('apply registers the service and observes session/event, with cleanup on effect dispose', () => {
  const provided = new Map();
  let handler;
  const disposers = [];
  const fakeCtx = {
    provide(serviceName, svc) { provided.set(serviceName, svc); },
    on(event, fn) { if (event === 'session/event') handler = fn; },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
  };
  const service = apply(fakeCtx);
  assert.equal(provided.get(SERVICE), service);
  assert.equal(typeof handler, 'function');
  const session = { id: 's-unit' };
  handler(session, { type: 'turn/start' });
  handler(session, { type: 'tool/call' });
  handler(session, { type: 'turn/end' });
  const stats = service.getSessionStats('s-unit');
  assert.equal(stats.turns, 1);
  assert.equal(stats.toolCalls, 1);
  assert.equal(typeof stats.elapsedMs, 'number');
  assert.equal(disposers.length, 1);
  disposers[0]();
  assert.equal(service.getSessionStats('s-unit'), null);
});

/**
 * Host-native self-check. The installer invokes this with a real profile ctx and an empty helper
 * object, so no entryId/role metadata may be required here; the independent check supplies those.
 * Every state change below goes through real DSH services or real session events.
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { role } = helpers ?? {};
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'this check targets the evaluationFeedback role');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `the installed plugin must provide ${SERVICE}`);
  for (const method of ['recordEpisode', 'observeSessionEvent', 'getSessionStats', 'listEpisodes', 'report', 'clear', 'onUpdate']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} must be callable`);
  }
  assert.deepEqual(svc.report(), {}, 'a service without episodes must expose an empty report');

  // Real host session events must drive the observer; no fake emitter is used.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(typeof session.id, 'string', 'the host must create a real session');
  assert.equal(svc.getSessionStats(session.id), null, 'an unobserved session must have no statistics');
  session.append('turn/start', { turn: 0 });
  session.append('tool/call', { turn: 0, step: 0, callId: 'mh-selfcheck-call-1', name: 'todo_write', arguments: '{"todos":[]}' });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const stats = svc.getSessionStats(session.id);
  assert.ok(stats, 'the real session/event listener must observe the appended turn');
  assert.equal(stats.turns, 1, 'one turn/start must count exactly one turn');
  assert.equal(stats.toolCalls, 1, 'one tool/call must count exactly one tool call');
  assert.equal(stats.rejected, 0, 'no rejected call was emitted');
  assert.equal(typeof stats.elapsedMs, 'number', 'turn/end must close the elapsed-time window');

  let notified = 0;
  const off = svc.onUpdate(() => { notified += 1; });
  assert.throws(
    () => svc.recordEpisode({ environment: 'MedTool', model: 'm1', harness: 'h1', seed: 's1', task: 't1', score: 1.5 }),
    /score/,
    'an out-of-range score must be rejected instead of stored'
  );
  assert.equal(svc.listEpisodes().length, 0, 'rejected episodes must not be stored');

  // Balanced 2 model x 2 harness x 2 seed design with hand-computable sums of squares.
  const cells = [];
  for (const [model, m] of [['m1', 0.1], ['m2', -0.1]]) {
    for (const [harness, h] of [['h1', 0.05], ['h2', -0.05]]) {
      for (const seed of ['s1', 's2']) cells.push({ model, harness, seed, score: 0.5 + m + h });
    }
  }
  for (const c of cells) {
    svc.recordEpisode({ environment: 'MedTool', model: c.model, harness: c.harness, seed: c.seed, task: 'mt-1', answered: true, score: c.score });
  }
  assert.equal(svc.listEpisodes().length, 8, 'recording must retain every accepted episode');
  assert.equal(notified, 8, 'onUpdate must fire once per accepted episode');
  off();

  const tool = svc.report().MedTool;
  assert.equal(tool.decomposition.error, undefined);
  close(tool.decomposition.ss.model, 0.08, 'SS_model');
  close(tool.decomposition.ss.harness, 0.02, 'SS_harness');
  close(tool.decomposition.ss.run, 0, 'SS_run');
  assert.equal(tool.answer.sharedPairCount, 4, 'matched pairs are per model: 2 models x 2 seeds');
  close(tool.answer.sharedScore.h1, 0.55, 'shared score h1');
  close(tool.answer.sharedScore.h2, 0.45, 'shared score h2');

  // Single-model environment: an unanswered episode leaves the pair out but stays in the rate.
  const planning = [
    { harness: 'h1', task: 'pt-1', answered: true, score: 0.5, selectionF1: 0.4, referenceRecall: 0.2 },
    { harness: 'h1', task: 'pt-2', answered: true, score: 1.0, selectionF1: 0.6, referenceRecall: 0.4 },
    { harness: 'h2', task: 'pt-1', answered: true, score: 0.0, selectionF1: 0.2, referenceRecall: 0.6 },
    { harness: 'h2', task: 'pt-2', answered: false, score: 0.0, selectionF1: 0.8, referenceRecall: 0.6 },
  ];
  for (const item of planning) {
    const { harness, task, answered, score, ...process } = item;
    svc.recordEpisode({ environment: 'MedPlanning', model: 'm1', harness, seed: 'p1', task, answered, score, process });
  }
  const plan = svc.report().MedPlanning;
  close(plan.answer.answerRate.h2, 0.5, 'answer rate counts the unanswered episode');
  assert.equal(plan.answer.sharedPairCount, 1, 'only pt-1 is answered by every harness');
  close(plan.answer.sharedScore.h1, 0.5, 'shared score h1');
  close(plan.answer.sharedScore.h2, 0, 'an answered zero is a real shared score');
  close(plan.process.h1.selectionF1, 0.5, 'process diagnostics reach the report');
  close(plan.decomposition.ss.harness, 0.28125, 'SS_harness uses the per-condition means');
  close(plan.decomposition.ss.run, 0.125, 'SS_run must pool raw within-condition variance, not average tasks away');
  assert.equal(plan.decomposition.hvOverMv, null, 'HV/MV must stay null when MV is zero');

  // Unbalanced design must surface an explicit error, not silently invent a decomposition.
  svc.recordEpisode({ environment: 'MedTool', model: 'm1', harness: 'h1', seed: 's3', task: 'mt-1', answered: true, score: 0.5 });
  const broken = svc.report().MedTool;
  assert.match(broken.decomposition.error, /balanced/, 'an unbalanced design must report an explicit error');
  assert.equal(typeof broken.answer.answerRate.h1, 'number', 'answer metrics survive unbalanced decomposition');

  svc.clear();
  assert.deepEqual(svc.report(), {}, 'clear must remove recorded episodes');
  assert.equal(svc.getSessionStats(session.id), null, 'clear must remove observed session statistics');
}
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTaskList,
  setMetrics,
  levenshtein,
  normalizedLevenshtein,
  scorePlanning,
  scoreRankedCandidates,
  aggregateExpertRatings,
  QA_DIMENSIONS,
  name,
  inject,
  apply,
} from './index.mjs';

test('normalizeTaskList trims and rejects bad input', () => {
  assert.deepEqual(normalizeTaskList([' a ', 'b']), ['a', 'b']);
  assert.throws(() => normalizeTaskList('x'), TypeError);
  assert.throws(() => normalizeTaskList([1]), TypeError);
  assert.throws(() => normalizeTaskList(['  ']), TypeError);
});

test('setMetrics exact match gives perfect scores', () => {
  const m = setMetrics(['a', 'b', 'c'], ['a', 'b', 'c']);
  assert.equal(m.precision, 1);
  assert.equal(m.recall, 1);
  assert.equal(m.f1, 1);
  assert.equal(m.accuracy, 1);
  assert.equal(m.truePositives, 3);
});

test('setMetrics partial overlap', () => {
  const m = setMetrics(['a', 'b', 'x'], ['a', 'b', 'c']);
  assert.equal(m.truePositives, 2);
  assert.equal(m.precision, 2 / 3);
  assert.equal(m.recall, 2 / 3);
  assert.equal(m.f1, 2 / 3);
  assert.equal(m.accuracy, 2 / 4);
});

test('setMetrics disjoint sets', () => {
  const m = setMetrics(['x'], ['y']);
  assert.equal(m.precision, 0);
  assert.equal(m.recall, 0);
  assert.equal(m.f1, 0);
  assert.equal(m.accuracy, 0);
});

test('setMetrics empty predicted vs non-empty gold', () => {
  const m = setMetrics([], ['a']);
  assert.equal(m.precision, 0);
  assert.equal(m.recall, 0);
  assert.equal(m.f1, 0);
  assert.equal(m.accuracy, 0);
});

test('levenshtein basic distances', () => {
  assert.equal(levenshtein('', ''), 0);
  assert.equal(levenshtein('abc', 'abc'), 0);
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('abc', ''), 3);
  assert.throws(() => levenshtein(1, 'a'), TypeError);
});

test('normalizedLevenshtein identical sequences is 0', () => {
  assert.equal(normalizedLevenshtein(['a', 'b'], ['a', 'b']), 0);
  assert.equal(normalizedLevenshtein([], []), 0);
});

test('normalizedLevenshtein reordered sequence is positive', () => {
  const d = normalizedLevenshtein(['b', 'a'], ['a', 'b']);
  assert.ok(d > 0 && d <= 1);
});

test('scorePlanning combines set metrics and distance', () => {
  const r = scorePlanning(['a', 'b'], ['a', 'b']);
  assert.equal(r.f1, 1);
  assert.equal(r.normalizedLevenshteinDistance, 0);
});

test('scoreRankedCandidates weights primary 2 secondary 1', () => {
  const r = scoreRankedCandidates(['x', 'y'], ['x', 'y']);
  assert.equal(r.score, 3);
  assert.equal(r.maxScore, 3);
  assert.equal(r.normalized, 1);
});

test('scoreRankedCandidates partial hit', () => {
  const r = scoreRankedCandidates(['x', 'z'], ['x', 'y']);
  assert.equal(r.score, 2);
  assert.equal(r.maxScore, 3);
});

test('scoreRankedCandidates secondary only', () => {
  const r = scoreRankedCandidates(['z', 'y'], ['x', 'y']);
  assert.equal(r.score, 1);
});

test('scoreRankedCandidates rejects bad weights', () => {
  assert.throws(() => scoreRankedCandidates(['a'], ['a'], { primaryWeight: -1 }), TypeError);
  assert.throws(() => scoreRankedCandidates(['a'], ['a'], { secondaryWeight: 'x' }), TypeError);
});

test('aggregateExpertRatings computes means and sd', () => {
  const r = aggregateExpertRatings([
    { accuracy: 5, reasoningAndAction: 4, completeness: 3, conciseness: 2 },
    { accuracy: 3, reasoningAndAction: 4, completeness: 5, conciseness: 4 },
  ]);
  assert.equal(r.expertCount, 2);
  assert.equal(r.dimensions.accuracy.mean, 4);
  assert.equal(r.dimensions.accuracy.n, 2);
  assert.ok(r.dimensions.accuracy.sd > 0);
  assert.equal(r.dimensions.reasoningAndAction.mean, 4);
  assert.equal(r.dimensions.reasoningAndAction.sd, 0);
  assert.equal(r.overallMean, (4 + 4 + 4 + 3) / 4);
});

test('aggregateExpertRatings rejects out of range and missing dims', () => {
  assert.throws(() => aggregateExpertRatings([]), TypeError);
  assert.throws(() => aggregateExpertRatings([{ accuracy: 6, reasoningAndAction: 1, completeness: 1, conciseness: 1 }]), RangeError);
  assert.throws(() => aggregateExpertRatings([{ accuracy: 1 }]), TypeError);
});

test('QA_DIMENSIONS is frozen and has four entries', () => {
  assert.equal(QA_DIMENSIONS.length, 4);
  assert.ok(Object.isFrozen(QA_DIMENSIONS));
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('apply registers service and records scores', () => {
  const provided = {};
  const handlers = [];
  const fakeCtx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn, options) { handlers.push({ evt, fn, options }); },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided['crisprgptEvalFeedbackService']);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].evt, 'session/event');
  assert.equal(handlers[0].options.global, true, '观察者必须使用 global 订阅，避免被 scope 过滤掉真实会话事件');
  const p = svc.recordPlanning('s1', ['a', 'b'], ['a', 'b']);
  assert.equal(p.f1, 1);
  const r = svc.recordRanked('s1', ['x', 'y'], ['x', 'y']);
  assert.equal(r.score, 3);
  const q = svc.recordQa('s1', [{ accuracy: 5, reasoningAndAction: 5, completeness: 5, conciseness: 5 }]);
  assert.equal(q.overallMean, 5);
  const s = svc.summary('s1');
  assert.equal(s.counts.planning, 1);
  assert.equal(s.counts.ranked, 1);
  assert.equal(s.counts.qa, 1);
  assert.deepEqual(svc.sessions(), ['s1']);
});

test('apply rejects bad sessionId', () => {
  const fakeCtx = { provide() {}, on() {} };
  const svc = apply(fakeCtx, {});
  assert.throws(() => svc.recordPlanning('', ['a'], ['a']), TypeError);
  assert.throws(() => svc.recordRanked(undefined, ['a'], ['a']), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.sessions, 'ctx.sessions required');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session created');
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });

  const svc = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('crisprgptEvalFeedbackService')
    : ctx.crisprgptEvalFeedbackService;
  assert.ok(svc, 'evaluation service provided by plugin');

  const sid = session.id;
  const observed = svc.events().filter((entry) => entry && entry.sessionId === sid);
  assert.equal(observed.filter((entry) => entry.type === 'turn/start').length, 1,
    'plugin view records one real turn/start');
  assert.equal(observed.filter((entry) => entry.type === 'step/start').length, 1,
    'plugin view records one real step/start');
  assert.equal(observed.filter((entry) => entry.type === 'turn/end').length, 1,
    'plugin view records one real turn/end');

  const planning = svc.recordPlanning(sid, ['cas-selection', 'grna-design'], ['cas-selection', 'grna-design']);
  assert.equal(planning.f1, 1, 'exact planning match yields f1=1');
  assert.equal(planning.normalizedLevenshteinDistance, 0, 'exact match distance 0');

  const partial = svc.recordPlanning(sid, ['cas-selection', 'delivery'], ['cas-selection', 'grna-design']);
  assert.ok(partial.f1 < 1, 'partial planning match yields f1<1');

  const ranked = svc.recordRanked(sid, ['rnp-electroporation', 'lentivirus'], ['rnp-electroporation', 'lentivirus']);
  assert.equal(ranked.score, 3, 'primary+secondary weighted hit = 3');

  const qa = svc.recordQa(sid, [
    { accuracy: 5, reasoningAndAction: 4, completeness: 4, conciseness: 3 },
    { accuracy: 4, reasoningAndAction: 4, completeness: 5, conciseness: 4 },
  ]);
  assert.equal(qa.expertCount, 2, 'two experts aggregated');
  assert.equal(qa.dimensions.accuracy.mean, 4.5, 'accuracy mean 4.5');

  const summary = svc.summary(sid);
  assert.equal(summary.counts.planning, 2, 'two planning records');
  assert.equal(summary.counts.ranked, 1, 'one ranked record');
  assert.equal(summary.counts.qa, 1, 'one qa record');

  let rejected = false;
  try {
    svc.recordQa(sid, [{ accuracy: 99, reasoningAndAction: 1, completeness: 1, conciseness: 1 }]);
  } catch (e) {
    rejected = e instanceof RangeError;
  }
  assert.ok(rejected, 'out-of-range rating rejected');

  let rejectedEmpty = false;
  try {
    svc.recordPlanning(sid, [], []);
  } catch (e) {
    rejectedEmpty = false;
  }
  assert.equal(rejectedEmpty, false, 'empty vs empty planning is allowed');
}

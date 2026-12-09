// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  normalizeReward,
  cosineWarmupRate,
  updateCategoryBaseline,
  baselineFor,
  computeAdvantage,
  contributionFor,
  aggregateContribution,
  applyUtilityUpdate,
  utilityKey,
  valuateWindow,
  projectEvent,
  createValuationService,
} from './index.mjs';

test('plugin metadata is stable', () => {
  assert.equal(name, 'skemex-utility-valuation');
  assert.deepEqual(inject, []);
});

test('normalizeReward clamps and rejects non-finite input', () => {
  assert.equal(normalizeReward(0), 0);
  assert.equal(normalizeReward(1), 1);
  assert.equal(normalizeReward(0.42), 0.42);
  assert.equal(normalizeReward(-3), 0);
  assert.equal(normalizeReward(7), 1);
  assert.throws(() => normalizeReward(NaN), TypeError);
  assert.throws(() => normalizeReward('0.5'), TypeError);
});

test('cosineWarmupRate rises to max then decays to base', () => {
  const cfg = { baseLearningRate: 0.05, maxLearningRate: 0.2, warmupSteps: 5, decaySteps: 20 };
  assert.equal(cosineWarmupRate(0, cfg), 0.05);
  assert.equal(cosineWarmupRate(5, cfg), 0.2);
  assert.equal(cosineWarmupRate(25, cfg), 0.05);
  const mid = cosineWarmupRate(2, cfg);
  assert.ok(mid > 0.05 && mid < 0.2);
  const decayMid = cosineWarmupRate(15, cfg);
  assert.ok(decayMid > 0.05 && decayMid < 0.2);
  assert.throws(() => cosineWarmupRate(-1, cfg), TypeError);
  assert.throws(() => cosineWarmupRate(1.5, cfg), TypeError);
  assert.throws(() => cosineWarmupRate(0, { ...cfg, maxLearningRate: 0.01 }), RangeError);
});

test('category baseline seeds then blends with alpha', () => {
  const state = { baselines: Object.create(null) };
  const first = updateCategoryBaseline(state, 'DD', 0.8, { alpha: 0.5 });
  assert.equal(first.mean, 0.8);
  assert.equal(first.count, 1);
  const second = updateCategoryBaseline(state, 'DD', 0.4, { alpha: 0.5 });
  // IEEE-754: 0.8 + 0.5*(0.4 - 0.8) is 0.6000000000000001, so compare with tolerance.
  assert.ok(Math.abs(second.mean - 0.6) < 1e-12, `expected 0.6, received ${second.mean}`);
  assert.equal(second.count, 2);
  assert.throws(() => updateCategoryBaseline(state, '', 0.5), TypeError);
  assert.throws(() => updateCategoryBaseline(state, 'DD', 0.5, { alpha: 0 }), RangeError);
  assert.throws(() => updateCategoryBaseline(state, 'DD', 0.5, { alpha: 1.5 }), RangeError);
});

test('baselineFor falls back to default until enough samples', () => {
  const state = { baselines: Object.create(null) };
  updateCategoryBaseline(state, 'TP', 0.9, { alpha: 1 });
  updateCategoryBaseline(state, 'TP', 0.9, { alpha: 1 });
  assert.equal(baselineFor(state, 'TP', { minSamplesForBaseline: 3, defaultBaseline: 0.5 }), 0.5);
  updateCategoryBaseline(state, 'TP', 0.9, { alpha: 1 });
  assert.equal(baselineFor(state, 'TP', { minSamplesForBaseline: 3, defaultBaseline: 0.5 }), 0.9);
  assert.equal(baselineFor(state, 'UNSEEN', { defaultBaseline: 0.5 }), 0.5);
});

test('computeAdvantage subtracts the category baseline', () => {
  const state = { baselines: Object.create(null) };
  for (let i = 0; i < 3; i += 1) {
    updateCategoryBaseline(state, 'DD', 0.6, { alpha: 1 });
  }
  const adv = computeAdvantage(state, 'DD', 0.9, { minSamplesForBaseline: 3 });
  assert.ok(Math.abs(adv - 0.3) < 1e-9);
  const cold = computeAdvantage({ baselines: Object.create(null) }, 'DD', 0.9, { defaultBaseline: 0.5 });
  assert.ok(Math.abs(cold - 0.4) < 1e-9);
});

test('contributionFor implements positive, negative and ignored credit', () => {
  const cfg = { lambdaPlus: 1, lambdaMinus: 0.1, lambdaHarm: 0.5, epsilon: 0.05 };
  assert.equal(contributionFor('IGNORED', 0.4, 0.5, cfg), 0);
  assert.equal(contributionFor('ADOPTED_POSITIVE', 0.4, 0.5, cfg), 0.4);
  const neg = contributionFor('ADOPTED_NEGATIVE', -0.4, 0.5, cfg);
  // -(0.1 + 0.5*0.4) - 0.05*0.5 = -0.3 - 0.025
  assert.ok(Math.abs(neg - -0.325) < 1e-9);
  const negPosAdv = contributionFor('ADOPTED_NEGATIVE', 0.4, 0.5, cfg);
  // -(0.1 + 0) - 0.025
  assert.ok(Math.abs(negPosAdv - -0.125) < 1e-9);
  assert.throws(() => contributionFor('BOGUS', 0.1, 0.5, cfg), RangeError);
  assert.throws(() => contributionFor('IGNORED', NaN, 0.5, cfg), TypeError);
});

test('aggregateContribution averages and handles empty input', () => {
  assert.equal(aggregateContribution([]), 0);
  assert.equal(aggregateContribution([0.2, 0.4]), 0.30000000000000004);
  assert.throws(() => aggregateContribution('nope'), TypeError);
  assert.throws(() => aggregateContribution([0.1, NaN]), TypeError);
});

test('applyUtilityUpdate clips to [0,1]', () => {
  assert.equal(applyUtilityUpdate(0.5, 0.2, 0.1), 0.52);
  assert.equal(applyUtilityUpdate(0.95, 1, 0.5), 1);
  assert.equal(applyUtilityUpdate(0.05, -1, 0.5), 0);
  assert.throws(() => applyUtilityUpdate(NaN, 0, 0.1), TypeError);
});

test('utilityKey separates general per-category from global branches', () => {
  assert.equal(utilityKey('general', 'g1', 'DD'), 'general::DD::g1');
  assert.equal(utilityKey('task_level', 't1', 'DD'), 'task_level::global::t1');
  assert.equal(utilityKey('action_level', 'a1', 'TP'), 'action_level::global::a1');
  assert.throws(() => utilityKey('general', 'g1', ''), TypeError);
  assert.throws(() => utilityKey('bogus', 'g1', 'DD'), RangeError);
});

test('valuateWindow updates utilities from adoption events', () => {
  const trajectories = [
    {
      category: 'DD',
      reward: 1,
      adoptions: [
        { skillId: 'g1', branch: 'general', status: 'ADOPTED_POSITIVE' },
        { skillId: 't1', branch: 'task_level', status: 'IGNORED' },
      ],
    },
    {
      category: 'DD',
      reward: 0,
      adoptions: [
        { skillId: 'g1', branch: 'general', status: 'ADOPTED_NEGATIVE' },
      ],
    },
  ];
  const result = valuateWindow(Object.create(null), trajectories, {
    alpha: 0.2,
    minSamplesForBaseline: 3,
    defaultBaseline: 0.5,
    initialUtility: 0.5,
    warmupSteps: 5,
    decaySteps: 20,
  });
  assert.equal(result.advantages.length, 2);
  // First trajectory advantage: 1 - 0.5 = 0.5; second: 0 - 0.5 = -0.5.
  assert.ok(Math.abs(result.advantages[0].advantage - 0.5) < 1e-9);
  assert.ok(Math.abs(result.advantages[1].advantage - -0.5) < 1e-9);
  const gKey = 'general::DD::g1';
  assert.ok(gKey in result.utilities);
  // g1 saw one positive (adv 0.5) and one negative (adv -0.5) event.
  assert.ok(result.utilities[gKey] >= 0 && result.utilities[gKey] <= 1);
  // t1 was ignored, so its utility stays at the initial value.
  assert.equal(result.utilities['task_level::global::t1'], 0.5);
});

test('valuateWindow rejects malformed trajectories and events', () => {
  assert.throws(() => valuateWindow({}, 'nope'), TypeError);
  assert.throws(() => valuateWindow({}, [null]), TypeError);
  assert.throws(() => valuateWindow({}, [{ category: '', reward: 1 }]), TypeError);
  assert.throws(
    () => valuateWindow({}, [{ category: 'DD', reward: 1, adoptions: [{ skillId: 'x', branch: 'bogus', status: 'IGNORED' }] }]),
    RangeError,
  );
  assert.throws(
    () => valuateWindow({}, [{ category: 'DD', reward: 1, adoptions: [{ skillId: 'x', branch: 'general', status: 'BOGUS' }] }]),
    RangeError,
  );
});

test('projectEvent only accepts reward-bearing terminal events', () => {
  assert.equal(projectEvent(null), null);
  assert.equal(projectEvent({ type: 'step/start', payload: {} }), null);
  assert.equal(projectEvent({ type: 'turn/end', payload: {} }), null);
  const projected = projectEvent({
    type: 'turn/end',
    payload: { reward: 0.75, category: 'TP', adoptions: [{ skillId: 'a1', branch: 'action_level', status: 'ADOPTED_POSITIVE' }] },
  });
  assert.equal(projected.category, 'TP');
  assert.equal(projected.reward, 0.75);
  assert.equal(projected.adoptions.length, 1);
  const uncategorized = projectEvent({ type: 'step/end', payload: { reward: 1 } });
  assert.equal(uncategorized.category, 'uncategorized');
});

test('service flushes at window size and exposes utilities', () => {
  const service = createValuationService({ windowSize: 2, minSamplesForBaseline: 3, defaultBaseline: 0.5 });
  service.record({ category: 'DD', reward: 1, adoptions: [{ skillId: 'g1', branch: 'general', status: 'ADOPTED_POSITIVE' }] });
  assert.equal(service.snapshot().pendingWindow, 1);
  service.record({ category: 'DD', reward: 0, adoptions: [] });
  const snap = service.snapshot();
  assert.equal(snap.pendingWindow, 0);
  assert.equal(snap.windowsProcessed, 1);
  assert.ok(service.utilityOf('general', 'g1', 'DD') > 0.5);
  assert.equal(service.utilityOf('task_level', 'missing', 'DD'), 0.5);
});

test('projectEvent reads the real SessionEvent data payload', () => {
  const projected = projectEvent({
    type: 'step/end',
    seq: 7,
    time: 1700000000000,
    data: {
      turn: 3,
      step: 1,
      category: 'TP',
      reward: 1,
      adoptions: [{ skillId: 'a1', branch: 'action_level', status: 'ADOPTED_POSITIVE' }],
    },
  });
  assert.ok(projected, 'real step/end events carry the payload under data');
  assert.equal(projected.category, 'TP');
  assert.equal(projected.reward, 1);
  assert.equal(projected.adoptions.length, 1);
  // A terminal event without a reward is still not a valuation signal.
  assert.equal(projectEvent({ type: 'step/end', data: { turn: 1, step: 1 } }), null);
});

test('service keeps category baselines across windows', () => {
  const service = createValuationService({ windowSize: 30, minSamplesForBaseline: 3, defaultBaseline: 0.5 });
  for (let i = 0; i < 4; i += 1) {
    service.record({ category: 'DD', reward: 1, adoptions: [] });
  }
  service.flush();
  service.record({ category: 'DD', reward: 0, adoptions: [] });
  const result = service.flush();
  assert.ok(
    Math.abs(result.advantages[0].advantage - -1) < 1e-9,
    'baseline from the previous window (1.0) must be reused, not reset to the 0.5 default',
  );
  const entry = service.snapshot().baselines.DD;
  assert.equal(entry.count, 5);
  assert.ok(Math.abs(entry.mean - 0.8) < 1e-9, 'alpha=0.2 blends 1.0 with 0.0 into 0.8');
});

test('service uses cumulative adoption counts for the learning-rate schedule', () => {
  const service = createValuationService({ windowSize: 30, minSamplesForBaseline: 3, defaultBaseline: 0.5 });
  for (let i = 0; i < 3; i += 1) {
    service.record({ category: 'DD', reward: 0, adoptions: [] });
  }
  service.flush();
  service.record({
    category: 'DD',
    reward: 1,
    adoptions: [{ skillId: 's1', branch: 'general', status: 'ADOPTED_POSITIVE' }],
  });
  service.flush();
  const firstDelta = service.utilityOf('general', 's1', 'DD') - 0.5;
  service.record({
    category: 'DD',
    reward: 1,
    adoptions: [{ skillId: 's1', branch: 'general', status: 'ADOPTED_POSITIVE' }],
  });
  service.flush();
  const secondDelta = service.utilityOf('general', 's1', 'DD') - 0.5 - firstDelta;
  // Window 1: baseline 0.0 (count 3) => A=1.0, first adoption => eta(1).
  assert.ok(Math.abs(firstDelta - cosineWarmupRate(1)) < 1e-9, `first delta ${firstDelta}`);
  // Window 2: baseline moved to 0.2 => A=0.8, second adoption => eta(2) > eta(1).
  assert.ok(Math.abs(secondDelta - cosineWarmupRate(2) * 0.8) < 1e-9, `second delta ${secondDelta}`);
  assert.ok(secondDelta > firstDelta, 'cumulative adoption count must advance eta along the warmup schedule');
});

test('apply registers a prefixed service and records session events', () => {
  const provided = new Map();
  const handlers = new Map();
  const ctx = {
    provide(key, value) { provided.set(key, value); },
    on(event, handler) { handlers.set(event, handler); },
  };
  const service = apply(ctx, { windowSize: 1 });
  assert.ok(provided.has('skemexUtilityValuationService'));
  assert.equal(provided.get('skemexUtilityValuationService'), service);
  const handler = handlers.get('session/event');
  assert.equal(typeof handler, 'function');
  handler({}, { type: 'turn/end', payload: { reward: 1, category: 'DD', adoptions: [] } });
  assert.equal(service.snapshot().windowsProcessed, 1);
  // Malformed payloads are logged, not thrown.
  handler({}, { type: 'turn/end', payload: { reward: 1, category: '', adoptions: 'bad' } });
  assert.ok(service.snapshot().logLength >= 2);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtimeCheck requires a real DSH context');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');

  const service = ctx.skemexUtilityValuationService;
  assert.ok(service, 'valuation service must be provided on the real ctx');
  assert.equal(typeof service.record, 'function');
  assert.equal(typeof service.snapshot, 'function');

  const before = service.snapshot();

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');

  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', {
    turn: 0,
    step: 0,
    reward: 1,
    category: 'runtime-check',
    adoptions: [{ skillId: 'runtime-skill', branch: 'general', status: 'ADOPTED_POSITIVE' }],
  });

  const after = service.snapshot();
  assert.ok(
    after.logLength > before.logLength,
    'a reward-bearing step/end must be recorded by the valuation service',
  );
  assert.ok(
    after.pendingWindow >= 1 || after.windowsProcessed > before.windowsProcessed,
    'recorded trajectory must enter the pending window or trigger a flush',
  );

  const utility = service.utilityOf('general', 'runtime-skill', 'runtime-check');
  assert.ok(utility >= 0 && utility <= 1, 'utility must stay within [0,1]');

  // Rejection path: malformed trajectory must throw rather than silently corrupt state.
  let threw = false;
  try {
    service.record({ category: '', reward: 1 });
  } catch (err) {
    threw = err instanceof TypeError;
  }
  assert.ok(threw, 'record must reject a trajectory without a category');
}

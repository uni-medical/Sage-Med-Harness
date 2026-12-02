// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INTERFACE_LIBRARY,
  SERVICE_KEY,
  normalizeRollout,
  interfaceUtility,
  normalizePair,
  classifyPair,
  selectDecisivePairs,
  scoreCritic,
  evidenceTradeoff,
  apply,
} from './index.mjs';

// ---------------------------------------------------------------------------
// normalizeRollout
// ---------------------------------------------------------------------------

test('normalizeRollout accepts a well-formed rollout', () => {
  const r = normalizeRollout({ questionId: 'q1', interfaceName: 'outline', evidenceCorrect: true });
  assert.deepEqual({ ...r }, { questionId: 'q1', interfaceName: 'outline', evidenceCorrect: true });
});

test('normalizeRollout rejects missing questionId', () => {
  assert.throws(() => normalizeRollout({ interfaceName: 'outline', evidenceCorrect: true }), TypeError);
});

test('normalizeRollout rejects non-boolean evidenceCorrect', () => {
  assert.throws(
    () => normalizeRollout({ questionId: 'q1', interfaceName: 'outline', evidenceCorrect: 'yes' }),
    TypeError,
  );
});

test('normalizeRollout rejects null input', () => {
  assert.throws(() => normalizeRollout(null), TypeError);
});

// ---------------------------------------------------------------------------
// interfaceUtility
// ---------------------------------------------------------------------------

test('interfaceUtility computes per-interface accuracy from hand-counted data', () => {
  const rollouts = [
    { questionId: 'q1', interfaceName: 'overlay', evidenceCorrect: true },
    { questionId: 'q2', interfaceName: 'overlay', evidenceCorrect: false },
    { questionId: 'q1', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'q2', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'q3', interfaceName: 'caliper', evidenceCorrect: false },
  ];
  const result = interfaceUtility(rollouts);
  const overlay = result.table.find((row) => row.interfaceName === 'overlay');
  const caliper = result.table.find((row) => row.interfaceName === 'caliper');
  assert.equal(overlay.attempts, 2);
  assert.equal(overlay.correct, 1);
  assert.equal(overlay.accuracy, 0.5);
  assert.equal(caliper.attempts, 3);
  assert.equal(caliper.correct, 2);
  assert.equal(caliper.accuracy, 2 / 3);
  assert.equal(result.bestInterface, 'caliper');
  assert.equal(result.totalAttempts, 5);
});

test('interfaceUtility always enumerates the full interface library', () => {
  const result = interfaceUtility([
    { questionId: 'q1', interfaceName: 'overlay', evidenceCorrect: true },
  ]);
  assert.equal(result.table.length, INTERFACE_LIBRARY.length);
  assert.deepEqual(result.table.map((row) => row.interfaceName), [...INTERFACE_LIBRARY]);
});

test('interfaceUtility reports null accuracy for unused interfaces', () => {
  const result = interfaceUtility([
    { questionId: 'q1', interfaceName: 'outline', evidenceCorrect: true },
  ]);
  const unused = result.table.find((row) => row.interfaceName === 'crop');
  assert.equal(unused.attempts, 0);
  assert.equal(unused.accuracy, null);
});

test('interfaceUtility returns null best when no rollouts', () => {
  const result = interfaceUtility([]);
  assert.equal(result.bestInterface, null);
  assert.equal(result.bestAccuracy, null);
  assert.equal(result.totalAttempts, 0);
  assert.equal(result.table.length, 12);
});

test('interfaceUtility breaks ties by library order', () => {
  const rollouts = [
    { questionId: 'q1', interfaceName: 'crop', evidenceCorrect: true },
    { questionId: 'q1', interfaceName: 'overlay', evidenceCorrect: true },
  ];
  const result = interfaceUtility(rollouts);
  assert.equal(result.bestInterface, 'overlay');
});

test('interfaceUtility ignores interfaces outside the library', () => {
  const result = interfaceUtility([
    { questionId: 'q1', interfaceName: 'not-a-real-interface', evidenceCorrect: true },
  ]);
  assert.equal(result.totalAttempts, 0);
  assert.equal(result.bestInterface, null);
  assert.equal(result.table.find((row) => row.interfaceName === 'not-a-real-interface'), undefined);
});

test('interfaceUtility rejects non-array rollouts', () => {
  assert.throws(() => interfaceUtility('nope'), TypeError);
});

test('INTERFACE_LIBRARY has twelve distinct entries', () => {
  assert.equal(INTERFACE_LIBRARY.length, 12);
  assert.equal(new Set(INTERFACE_LIBRARY).size, 12);
});

// ---------------------------------------------------------------------------
// normalizePair / classifyPair / selectDecisivePairs
// ---------------------------------------------------------------------------

test('normalizePair keeps both branch answers', () => {
  const p = normalizePair({
    questionId: 'q1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: true,
    evidenceCorrect: false,
  });
  assert.deepEqual({ ...p }, {
    questionId: 'q1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: true,
    evidenceCorrect: false,
  });
});

test('classifyPair marks a differing pair with exactly one correct as decisive', () => {
  const c = classifyPair({
    questionId: 'q1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: true,
    evidenceCorrect: false,
  });
  assert.equal(c.kind, 'decisive');
  assert.equal(c.decisive, true);
});

test('classifyPair marks a differing pair with both correct as non-decisive', () => {
  const c = classifyPair({
    questionId: 'q1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: true,
    evidenceCorrect: true,
  });
  assert.equal(c.kind, 'non-decisive');
  assert.equal(c.decisive, false);
});

test('classifyPair marks identical answers as identical regardless of correctness', () => {
  const c = classifyPair({
    questionId: 'q1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'benign',
    noToolCorrect: false,
    evidenceCorrect: false,
  });
  assert.equal(c.kind, 'identical');
  assert.equal(c.decisive, false);
});

test('classifyPair rejects missing answers', () => {
  assert.throws(
    () => classifyPair({ questionId: 'q1', noToolAnswer: '', evidenceAnswer: 'x', noToolCorrect: true, evidenceCorrect: false }),
    TypeError,
  );
});

test('classifyPair output can be classified again without losing its answers', () => {
  const first = classifyPair({
    questionId: 'q1',
    noToolAnswer: 'a',
    evidenceAnswer: 'b',
    noToolCorrect: false,
    evidenceCorrect: true,
  });
  const second = classifyPair(first);
  assert.deepEqual({ ...second }, { ...first });
  assert.equal(second.kind, 'decisive');
});

test('selectDecisivePairs separates the three kinds', () => {
  const pairs = [
    { questionId: 'q1', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: false },
    { questionId: 'q2', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: true },
    { questionId: 'q3', noToolAnswer: 'a', evidenceAnswer: 'a', noToolCorrect: false, evidenceCorrect: false },
    { questionId: 'q4', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: true },
  ];
  const result = selectDecisivePairs(pairs);
  assert.equal(result.decisive.length, 2);
  assert.equal(result.nonDecisive, 1);
  assert.equal(result.identical, 1);
  assert.deepEqual(result.decisive.map((p) => p.questionId), ['q1', 'q4']);
});

// ---------------------------------------------------------------------------
// scoreCritic
// ---------------------------------------------------------------------------

test('scoreCritic counts correct selections on hand-built decisive pairs', () => {
  const decisive = [
    { questionId: 'q1', noToolCorrect: true, evidenceCorrect: false },
    { questionId: 'q2', noToolCorrect: false, evidenceCorrect: true },
    { questionId: 'q3', noToolCorrect: true, evidenceCorrect: false },
  ];
  const result = scoreCritic(decisive, ['no-tool', 'evidence', 'evidence']);
  assert.equal(result.total, 3);
  assert.equal(result.correct, 2);
  assert.equal(result.accuracy, 2 / 3);
  assert.equal(result.evidenceSelectionRate, 2 / 3);
});

test('scoreCritic returns null accuracy for empty input', () => {
  const result = scoreCritic([], []);
  assert.equal(result.accuracy, null);
  assert.equal(result.evidenceSelectionRate, null);
});

test('scoreCritic rejects mismatched lengths', () => {
  assert.throws(() => scoreCritic([{ questionId: 'q1', noToolCorrect: true, evidenceCorrect: false }], []), RangeError);
});

test('scoreCritic rejects invalid selection labels', () => {
  assert.throws(
    () => scoreCritic([{ questionId: 'q1', noToolCorrect: true, evidenceCorrect: false }], ['maybe']),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// evidenceTradeoff
// ---------------------------------------------------------------------------

test('evidenceTradeoff computes corrections and harmful flips from hand-counted data', () => {
  const pairs = [
    { questionId: 'q1', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: true },
    { questionId: 'q2', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: false },
    { questionId: 'q3', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: true },
    { questionId: 'q4', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: false },
  ];
  const result = evidenceTradeoff(pairs);
  assert.equal(result.total, 4);
  assert.equal(result.corrections, 1);
  assert.equal(result.harmfulFlips, 1);
  assert.equal(result.correctionRate, 0.25);
  assert.equal(result.harmfulFlipRate, 0.25);
  assert.equal(result.noToolAccuracy, 0.5);
  assert.equal(result.evidenceAccuracy, 0.5);
});

test('evidenceTradeoff returns null rates for empty input', () => {
  const result = evidenceTradeoff([]);
  assert.equal(result.correctionRate, null);
  assert.equal(result.harmfulFlipRate, null);
  assert.equal(result.noToolAccuracy, null);
});

test('evidenceTradeoff rejects non-array input', () => {
  assert.throws(() => evidenceTradeoff({}), TypeError);
});

// ---------------------------------------------------------------------------
// apply() service surface (unit-level, no host)
// ---------------------------------------------------------------------------

function fakeContext() {
  const provided = new Map();
  const handlers = [];
  return {
    provided,
    handlers,
    ctx: {
      provide(key, value) {
        provided.set(key, value);
      },
      on(event, handler) {
        handlers.push({ event, handler });
      },
    },
  };
}

test('apply registers the uniquely named service and the session/event observer', () => {
  const { ctx, provided, handlers } = fakeContext();
  const service = apply(ctx, {});
  assert.equal(SERVICE_KEY, 'tuneEvidenceFeedback');
  assert.equal(provided.get(SERVICE_KEY), service);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].event, 'session/event');
});

test('the session/event observer records metadata only', () => {
  const { ctx, handlers } = fakeContext();
  const service = apply(ctx, {});
  handlers[0].handler({ id: 'session-1' }, { type: 'turn/start' });
  const observed = service.observedEvents();
  assert.equal(observed.length, 1);
  assert.equal(observed[0].sessionId, 'session-1');
  assert.equal(observed[0].type, 'turn/start');
  service.reset();
  assert.equal(service.snapshot().eventCount, 0);
});

test('apply exposes a service with deterministic aggregation', () => {
  const { ctx } = fakeContext();
  const service = apply(ctx, {});

  service.recordRollout({ questionId: 'q1', interfaceName: 'overlay', evidenceCorrect: true });
  service.recordRollout({ questionId: 'q1', interfaceName: 'caliper', evidenceCorrect: false });
  const util = service.interfaceUtility();
  assert.equal(util.bestInterface, 'overlay');

  service.recordPair({
    questionId: 'q1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: true,
    evidenceCorrect: false,
  });
  service.recordCriticSelection('q1', 'no-tool');
  const critic = service.criticScore();
  assert.equal(critic.total, 1);
  assert.equal(critic.correct, 1);

  const tradeoff = service.tradeoff();
  assert.equal(tradeoff.harmfulFlips, 1);
  assert.equal(tradeoff.corrections, 0);
});

test('a recorded pair stays queryable by decisivePairs and criticScore', () => {
  const { ctx } = fakeContext();
  const service = apply(ctx, {});
  const stored = service.recordPair({
    questionId: 'regression-1',
    noToolAnswer: 'benign',
    evidenceAnswer: 'malignant',
    noToolCorrect: false,
    evidenceCorrect: true,
  });
  // The stored record keeps the branch answers, so re-classification works.
  assert.equal(stored.noToolAnswer, 'benign');
  assert.equal(stored.evidenceAnswer, 'malignant');
  const first = service.decisivePairs();
  assert.equal(first.decisive.length, 1);
  assert.equal(first.decisive[0].noToolAnswer, 'benign');
  const second = service.decisivePairs();
  assert.equal(second.decisive.length, 1);
  service.recordCriticSelection('regression-1', 'evidence');
  assert.equal(service.criticScore().accuracy, 1);
  assert.equal(service.tradeoff().corrections, 1);
  assert.equal(service.snapshot().decisive.decisive.length, 1);
});

test('apply rejects a missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

// ---------------------------------------------------------------------------
// runtimeCheck: runs inside a real DSH Profile with a real ctx
// ---------------------------------------------------------------------------

function rowOf(table, interfaceName) {
  return table.find((row) => row.interfaceName === interfaceName);
}

/**
 * Host-native self-check. The installer invokes this with a real profile ctx and
 * an empty helper object, so no entryId/role metadata may be required here; the
 * independent check supplies those. Every record below goes through the
 * installed service and every observed event comes from a real host session.
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId, role } = helpers ?? {};
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'this check targets the evaluationFeedback role');
  if (entryId !== undefined) {
    assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string when supplied');
  }
  assert.ok(ctx, 'runtimeCheck requires a real DSH ctx');

  // The host already applied the plugin; read the provided service through the
  // real service registry instead of a ctx property.
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `the installed plugin must provide ${SERVICE_KEY}`);
  for (const method of [
    'recordRollout',
    'recordPair',
    'recordCriticSelection',
    'interfaceUtility',
    'decisivePairs',
    'criticScore',
    'tradeoff',
    'snapshot',
    'observedEvents',
    'reset',
  ]) {
    assert.equal(typeof service[method], 'function', `${SERVICE_KEY}.${method} must be callable`);
  }

  service.reset();
  const empty = service.snapshot();
  assert.equal(empty.rolloutCount, 0);
  assert.equal(empty.pairCount, 0);
  assert.equal(empty.selectionCount, 0);
  assert.equal(empty.eventCount, 0);

  // 1. Real host session events must drive the observer. Nothing is emitted by
  //    hand: the events come from a session created through the host store.
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create is required');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(typeof session.id, 'string', 'the host must create a real session');
  session.append('turn/start', { turn: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  // Session events dispatch synchronously, but a macrotask tick keeps the check
  // correct even if a profile defers its listener.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const observed = service.observedEvents();
  assert.ok(service.snapshot().eventCount >= 2, 'the observer must record the real appended events');
  assert.ok(
    observed.some((entry) => entry.sessionId === session.id && entry.type === 'turn/start'),
    'the observer must attribute turn/start to the real session id',
  );
  assert.ok(
    observed.some((entry) => entry.sessionId === session.id && entry.type === 'turn/end'),
    'the observer must record turn/end for the real session id',
  );
  service.reset();
  assert.equal(service.snapshot().eventCount, 0, 'reset must clear observed events');

  // 2. Presentation utility: full library enumeration, per-interface accuracy,
  //    library-order tie-break, unused and out-of-library interfaces.
  const emptyUtility = service.interfaceUtility();
  assert.equal(emptyUtility.table.length, 12, 'the utility table must enumerate all 12 renderings');
  assert.equal(emptyUtility.bestInterface, null);
  assert.equal(emptyUtility.totalAttempts, 0);

  for (const rollout of [
    { questionId: 'u-q1', interfaceName: 'overlay', evidenceCorrect: true },
    { questionId: 'u-q2', interfaceName: 'overlay', evidenceCorrect: false },
    { questionId: 'u-q1', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'u-q2', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'u-q3', interfaceName: 'caliper', evidenceCorrect: true },
    { questionId: 'u-q1', interfaceName: 'crop', evidenceCorrect: false },
    { questionId: 'u-q2', interfaceName: 'crop', evidenceCorrect: false },
    { questionId: 'u-q3', interfaceName: 'crop', evidenceCorrect: true },
    { questionId: 'u-q1', interfaceName: 'not_in_library', evidenceCorrect: true },
  ]) {
    service.recordRollout(rollout);
  }
  const utility = service.interfaceUtility();
  // Hand count: overlay 1/2, caliper 3/3, crop 1/3, out-of-library ignored.
  assert.equal(rowOf(utility.table, 'overlay').accuracy, 0.5);
  assert.equal(rowOf(utility.table, 'caliper').accuracy, 1);
  assert.equal(rowOf(utility.table, 'crop').accuracy, 1 / 3);
  assert.equal(rowOf(utility.table, 'not_in_library'), undefined);
  assert.equal(rowOf(utility.table, 'bbox').attempts, 0);
  assert.equal(rowOf(utility.table, 'bbox').accuracy, null);
  assert.equal(utility.bestInterface, 'caliper');
  assert.equal(utility.totalAttempts, 8);

  service.recordRollout({ questionId: 'u-q4', interfaceName: 'outline', evidenceCorrect: true });
  service.recordRollout({ questionId: 'u-q5', interfaceName: 'mask_only', evidenceCorrect: true });
  assert.equal(service.interfaceUtility().bestInterface, 'outline', 'ties must be broken by library order');

  // 3. Decisive pair filtering and Critic scoring.
  service.reset();
  for (const pair of [
    { questionId: 'p-1', noToolAnswer: 'benign', evidenceAnswer: 'malignant', noToolCorrect: true, evidenceCorrect: false },
    { questionId: 'p-2', noToolAnswer: 'yes', evidenceAnswer: 'no', noToolCorrect: false, evidenceCorrect: true },
    { questionId: 'p-3', noToolAnswer: 'benign', evidenceAnswer: 'malignant', noToolCorrect: true, evidenceCorrect: true },
    { questionId: 'p-4', noToolAnswer: 'benign', evidenceAnswer: 'benign', noToolCorrect: false, evidenceCorrect: false },
    { questionId: 'p-5', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: false },
    { questionId: 'p-6', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: false },
  ]) {
    service.recordPair(pair);
  }
  const classified = service.decisivePairs();
  assert.equal(classified.decisive.length, 3);
  assert.equal(classified.nonDecisive, 2);
  assert.equal(classified.identical, 1);
  assert.deepEqual(classified.decisive.map((pair) => pair.questionId), ['p-1', 'p-2', 'p-6']);
  // A stored decisive pair keeps its branch answers and stays re-classifiable.
  assert.equal(classified.decisive[0].noToolAnswer, 'benign');
  assert.equal(service.decisivePairs().decisive.length, 3);

  service.recordCriticSelection('p-1', 'no-tool');
  service.recordCriticSelection('p-2', 'evidence');
  assert.throws(() => service.criticScore(), 'a missing decisive selection must be rejected');
  service.recordCriticSelection('p-6', 'evidence');
  const critic = service.criticScore();
  // Hand count: p-1 correct, p-2 correct, p-6 wrong -> 2/3.
  assert.equal(critic.total, 3);
  assert.equal(critic.correct, 2);
  assert.equal(critic.accuracy, 2 / 3);
  assert.equal(critic.evidenceSelectionRate, 2 / 3);

  // 4. Corrections / harmful flips against the same no-tool baseline.
  service.reset();
  for (const pair of [
    { questionId: 't-1', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: true },
    { questionId: 't-2', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: true },
    { questionId: 't-3', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: false },
    { questionId: 't-4', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: true, evidenceCorrect: true },
    { questionId: 't-5', noToolAnswer: 'a', evidenceAnswer: 'b', noToolCorrect: false, evidenceCorrect: false },
    { questionId: 't-6', noToolAnswer: 'a', evidenceAnswer: 'a', noToolCorrect: true, evidenceCorrect: true },
  ]) {
    service.recordPair(pair);
  }
  const tradeoff = service.tradeoff();
  // Hand count over 6 questions: 2 corrections, 1 harmful flip, 3 no-tool
  // correct, 4 evidence correct.
  assert.equal(tradeoff.total, 6);
  assert.equal(tradeoff.corrections, 2);
  assert.equal(tradeoff.harmfulFlips, 1);
  assert.equal(tradeoff.correctionRate, 2 / 6);
  assert.equal(tradeoff.harmfulFlipRate, 1 / 6);
  assert.equal(tradeoff.noToolAccuracy, 3 / 6);
  assert.equal(tradeoff.evidenceAccuracy, 4 / 6);

  // 5. Invalid records must be rejected without changing state.
  service.reset();
  assert.throws(() => service.recordRollout({ questionId: 'bad-1', interfaceName: 'overlay' }), TypeError);
  assert.equal(service.snapshot().rolloutCount, 0);
  assert.throws(() => service.recordCriticSelection('bad-1', 'maybe'), TypeError);
  assert.equal(service.snapshot().selectionCount, 0);
  assert.throws(
    () => service.recordPair({
      questionId: 'bad-1',
      noToolAnswer: 'a',
      evidenceAnswer: '',
      noToolCorrect: true,
      evidenceCorrect: false,
    }),
    TypeError,
  );
  assert.equal(service.snapshot().pairCount, 0);
  assert.equal(service.tradeoff().total, 0);
  assert.equal(service.tradeoff().correctionRate, null);
  assert.equal(service.criticScore().accuracy, null);
  assert.equal(service.interfaceUtility().bestInterface, null);

  service.reset();
  assert.equal(service.snapshot().eventCount, 0);
  return { ok: true, entryId: entryId ?? null };
}
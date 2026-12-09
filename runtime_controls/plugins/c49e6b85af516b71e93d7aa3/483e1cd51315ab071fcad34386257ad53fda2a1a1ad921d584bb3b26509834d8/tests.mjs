// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  alignDirection,
  robustStandardize,
  parentWeight,
  normalizeWeights,
  familyUcbIndex,
  matchVerifiedFix,
  apply,
} from './index.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveService(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  if (ctx.drugsageEvalFeedback) return ctx.drugsageEvalFeedback;
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      return ctx.reflect.get('drugsageEvalFeedback') ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

test('plugin metadata declares the evaluation-feedback mechanism', () => {
  assert.equal(name, 'drugsage-eval-feedback');
  assert.deepEqual(inject, []);
});

test('alignDirection flips lower-is-better metrics and rejects unknown directions', () => {
  assert.equal(alignDirection(0.8, 'higher'), 0.8);
  assert.equal(alignDirection(0.8, 'lower'), -0.8);
  assert.throws(() => alignDirection(1, 'maximize'), /direction/);
  assert.throws(() => alignDirection(Number.NaN, 'higher'), /finite/);
});

test('robustStandardize stays bounded, centred and monotone in the aligned score', () => {
  const z = robustStandardize([0.2, 0.5, 0.9]);
  assert.equal(z.length, 3);
  for (const v of z) {
    assert.ok(v >= -1 && v <= 1, 'robust z must stay in [-1,1]');
  }
  assert.ok(z[2] > z[1] && z[1] > z[0], 'robust z must be monotone in the score');
  assert.ok(z[0] < 0, 'scores below the median must be negative');
  assert.ok(Math.abs(z[1]) < 1e-9, 'the median score must map to zero');
});

test('robustStandardize rejects empty and non-finite input', () => {
  assert.throws(() => robustStandardize([]), /non-empty/);
  assert.throws(() => robustStandardize([0.1, Number.POSITIVE_INFINITY]), /finite/);
});

test('parentWeight rewards performance, penalises breadth and boosts transfer', () => {
  assert.ok(parentWeight({ robustZ: 1, children: 0, transfer: 0 }) > parentWeight({ robustZ: 0, children: 0, transfer: 0 }));
  assert.ok(
    parentWeight({ robustZ: 1, children: 0, transfer: 0 }) >
      parentWeight({ robustZ: 1, children: 5, transfer: 0 }),
  );
  assert.ok(
    parentWeight({ robustZ: 1, children: 0, transfer: 1 }) >
      parentWeight({ robustZ: 1, children: 0, transfer: 0 }),
  );
  assert.throws(() => parentWeight({ robustZ: 1, children: -1, transfer: 0 }), /children/);
});

test('normalizeWeights produces a probability distribution', () => {
  const probs = normalizeWeights([1, 2, 5]);
  assert.equal(probs.length, 3);
  const total = probs.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
  for (const p of probs) assert.ok(p >= 0 && p <= 1);
  assert.deepEqual(normalizeWeights([0, 0]), [0.5, 0.5]);
  assert.throws(() => normalizeWeights([]), /non-empty/);
});

test('familyUcbIndex explores a rarely visited family over a saturated one', () => {
  const saturated = familyUcbIndex({ exploit: 0.9, visits: 20, t: 21, eligibleCount: 2 });
  const rare = familyUcbIndex({ exploit: 0.85, visits: 1, t: 21, eligibleCount: 2 });
  assert.ok(rare > saturated, 'UCB must trade exploitation for exploration');
  assert.ok(familyUcbIndex({ exploit: 0.5, visits: 2, t: 3, transfer: 1 }) > familyUcbIndex({ exploit: 0.5, visits: 2, t: 3 }));
});

test('matchVerifiedFix only applies verified signatures and matches case-insensitively', () => {
  const signatures = [
    { pattern: 'Timeout while polling', fix: 'extend the timeout', verified: false },
    { pattern: 'CUDA out of memory', fix: 'reduce the batch size', verified: true },
  ];
  assert.equal(matchVerifiedFix(signatures, 'timeout while polling').matched, false);
  const hit = matchVerifiedFix(signatures, 'RuntimeError: cuda OUT OF memory during eval');
  assert.equal(hit.matched, true);
  assert.equal(hit.fix, 'reduce the batch size');
  assert.equal(hit.verified, true);
  assert.equal(matchVerifiedFix(signatures, '').matched, false);
  assert.equal(matchVerifiedFix(signatures, 'a different failure').matched, false);
});

test('apply requires a host context', () => {
  assert.throws(() => apply(null), /ctx/);
});

// Behavior check against the real host: only native session events are appended,
// and every assertion is derived from what the service actually observed.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime check requires the real host context');
  const service = resolveService(ctx);
  assert.ok(service, 'the evaluation-feedback service must be provided on the host context');
  for (const method of [
    'recordCandidate',
    'registerSignature',
    'suggestFix',
    'scoreCandidates',
    'selectParent',
    'selectFamily',
    'snapshot',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'host must expose a session store');
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'host must create a live session');
  await sleep(25);

  const before = service.snapshot();
  const known = new Set(before.candidates.map((candidate) => candidate.id));

  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  await sleep(50);

  const after = service.snapshot();
  assert.equal(
    after.eventCount - before.eventCount,
    2,
    'both native step events must be observed exactly once',
  );

  const added = after.candidates.filter((candidate) => !known.has(candidate.id));
  assert.equal(added.length, 1, 'one native step must produce exactly one candidate record');
  const stepCandidate = added[0];
  assert.ok(
    stepCandidate.score === null || stepCandidate.score === undefined,
    'a completed step must not invent a validation score',
  );
  assert.equal(stepCandidate.status, 'completed');

  // Score write-back must merge into the same record instead of duplicating it.
  const merged = service.recordCandidate({
    id: stepCandidate.id,
    score: 0.42,
    family: 'runtime-check',
    status: 'completed',
  });
  assert.equal(merged.score, 0.42);
  const mergedSnapshot = service.snapshot();
  assert.equal(
    mergedSnapshot.candidates.filter((candidate) => candidate.id === stepCandidate.id).length,
    1,
    'write-back must merge by candidate id',
  );

  const scored = service.scoreCandidates({ direction: 'higher' });
  const row = scored.find((entry) => entry.id === stepCandidate.id);
  assert.ok(row, 'the recorded candidate must participate in robust scoring');
  assert.ok(row.robustZ >= -1 && row.robustZ <= 1);

  const parent = service.selectParent({ direction: 'higher' });
  assert.ok(parent && typeof parent.id === 'string', 'a completed candidate must be selectable as a parent');
  assert.ok(parent.probability > 0 && parent.probability <= 1);
  assert.equal(parent.weights.length, scored.length);
  const weightSum = parent.weights.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(weightSum - 1) < 1e-9);

  const family = service.selectFamily();
  assert.ok(family && family.name === 'runtime-check', 'the family must be derived from recorded outcomes');

  service.registerSignature({ pattern: 'runtime-check-marker', fix: 'apply the verified repair', verified: true });
  const hint = service.suggestFix('failed: RUNTIME-CHECK-MARKER observed in the log');
  assert.equal(hint.matched, true);
  assert.equal(hint.fix, 'apply the verified repair');

  assert.throws(() => service.scoreCandidates({ direction: 'maximize' }), /direction/);
}
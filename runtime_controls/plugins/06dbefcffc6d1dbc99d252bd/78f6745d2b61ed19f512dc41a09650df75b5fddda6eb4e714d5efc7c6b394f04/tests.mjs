// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  normalizeQualityScore,
  qualityLevels,
  rationaleAwareReward,
  binaryReward,
  ratingToQualityScore,
  ratingLabels,
  aggregateRatings,
  computeGAE,
  ppoClippedObjective,
  buildRatingPrompt,
  parseRating,
  extractDelimitedCodes,
  labelCorrectness,
  projectRating,
  createEvaluationService,
} from './index.mjs';

/** IEEE-754 comparison: 1 - 0.8 is not exactly 0.2, so decimal expectations need a tolerance. */
function close(actual, expected, tolerance = 1e-12) {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) < tolerance, `expected ${expected}, got ${actual}`);
}

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('quality levels match paper', () => {
  assert.deepEqual(qualityLevels(), [0.2, 0.4, 0.6, 0.8]);
});

test('normalizeQualityScore accepts bounds and rejects invalid', () => {
  assert.equal(normalizeQualityScore(0), 0);
  assert.equal(normalizeQualityScore(1), 1);
  assert.throws(() => normalizeQualityScore(-0.1), RangeError);
  assert.throws(() => normalizeQualityScore(1.1), RangeError);
  assert.throws(() => normalizeQualityScore('0.5'), TypeError);
  assert.throws(() => normalizeQualityScore(NaN), TypeError);
});

test('rationaleAwareReward matches Eq.2 for all four quadrants', () => {
  close(rationaleAwareReward({ ypred: 1, ylabel: 1, qs: 0.8 }), 1.8);
  close(rationaleAwareReward({ ypred: 0, ylabel: 0, qs: 0.8 }), 1.2);
  close(rationaleAwareReward({ ypred: 1, ylabel: 0, qs: 0.8 }), -0.2);
  close(rationaleAwareReward({ ypred: 0, ylabel: 1, qs: 0.8 }), -0.8);
  close(rationaleAwareReward({ ypred: 1, ylabel: 1, qs: 0.2 }), 1.2);
  close(rationaleAwareReward({ ypred: 0, ylabel: 0, qs: 0.2 }), 1.8);
  close(rationaleAwareReward({ ypred: 1, ylabel: 0, qs: 0.2 }), -0.8);
  close(rationaleAwareReward({ ypred: 0, ylabel: 1, qs: 0.2 }), -0.2);
});

test('rationaleAwareReward keeps every paper quality level distinct', () => {
  const rewards = qualityLevels().map((qs) =>
    rationaleAwareReward({ ypred: 1, ylabel: 0, qs }),
  );
  for (let i = 1; i < rewards.length; i += 1) {
    assert.ok(rewards[i] > rewards[i - 1], 'penalty magnitude must grow with Qs');
  }
});

test('rationaleAwareReward rejects invalid inputs', () => {
  assert.throws(() => rationaleAwareReward({ ypred: 2, ylabel: 1, qs: 0.5 }), TypeError);
  assert.throws(() => rationaleAwareReward({ ypred: 1, ylabel: -1, qs: 0.5 }), TypeError);
  assert.throws(() => rationaleAwareReward({ ypred: 1, ylabel: 1, qs: 2 }), RangeError);
  assert.throws(() => rationaleAwareReward({ ypred: 1, ylabel: 1, qs: NaN }), TypeError);
});

test('binaryReward is 1 on agreement, 0 otherwise', () => {
  assert.equal(binaryReward({ ypred: 1, ylabel: 1 }), 1);
  assert.equal(binaryReward({ ypred: 0, ylabel: 0 }), 1);
  assert.equal(binaryReward({ ypred: 1, ylabel: 0 }), 0);
  assert.equal(binaryReward({ ypred: 0, ylabel: 1 }), 0);
});

test('ratingToQualityScore maps three labels', () => {
  assert.equal(ratingToQualityScore('Incorrect'), 0.2);
  assert.equal(ratingToQualityScore('Partially Correct'), 0.6);
  assert.equal(ratingToQualityScore('Fully Correct'), 0.8);
  assert.throws(() => ratingToQualityScore('Unknown'), TypeError);
  assert.deepEqual(ratingLabels(), ['Incorrect', 'Partially Correct', 'Fully Correct']);
});

test('aggregateRatings computes FCR/PCR/IR', () => {
  const r = aggregateRatings(['Fully Correct', 'Fully Correct', 'Partially Correct', 'Incorrect']);
  assert.equal(r.total, 4);
  assert.equal(r.fcr, 0.5);
  assert.equal(r.pcr, 0.75);
  assert.equal(r.ir, 0.25);
  const empty = aggregateRatings([]);
  assert.deepEqual(empty, { total: 0, fcr: 0, pcr: 0, ir: 0 });
  assert.throws(() => aggregateRatings(['Bogus']), TypeError);
  assert.throws(() => aggregateRatings('nope'), TypeError);
});

test('computeGAE matches hand-computed values', () => {
  const rewards = [1, 0, 1];
  const values = [0.5, 0.5, 0.5, 0.5];
  const adv = computeGAE({ rewards, values, gamma: 0.5, lambda: 0.5 });
  // delta_t = r_t + 0.5*0.5 - 0.5 = r_t - 0.25
  // deltas: 0.75, -0.25, 0.75
  // A2 = 0.75
  // A1 = -0.25 + 0.25*0.75 = -0.0625
  // A0 = 0.75 + 0.25*(-0.0625) = 0.734375
  assert.equal(adv.length, 3);
  close(adv[2], 0.75, 1e-9);
  close(adv[1], -0.0625, 1e-9);
  close(adv[0], 0.734375, 1e-9);
});

test('computeGAE rejects malformed input', () => {
  assert.throws(() => computeGAE({ rewards: [], values: [0] }), TypeError);
  assert.throws(() => computeGAE({ rewards: [1], values: [0] }), TypeError);
  assert.throws(() => computeGAE({ rewards: [1], values: [0, 0], gamma: 2 }), RangeError);
  assert.throws(() => computeGAE({ rewards: [1], values: [0, 0], lambda: -1 }), RangeError);
});

test('ppoClippedObjective clips ratio', () => {
  // ratio = exp(0) = 1, advantage 2 -> -min(2, 2) = -2
  assert.equal(ppoClippedObjective({ logpNew: 0, logpOld: 0, advantage: 2 }), -2);
  // ratio = exp(1) ~ 2.718, clipped to 1.2, advantage 2 -> -min(5.436, 2.4) = -2.4
  const v = ppoClippedObjective({ logpNew: 1, logpOld: 0, advantage: 2, clipEpsilon: 0.2 });
  close(v, -2.4, 1e-9);
  assert.throws(() => ppoClippedObjective({ logpNew: 0, logpOld: 0, advantage: 1, clipEpsilon: 1 }), RangeError);
});

test('buildRatingPrompt includes inputs and labels', () => {
  const p = buildRatingPrompt({
    clinicalNote: 'Patient has DMII.',
    code: 'E11.9',
    codeDescription: 'Type 2 diabetes mellitus without complications',
    rationale: 'Note mentions DMII.',
  });
  assert.ok(p.includes('E11.9'));
  assert.ok(p.includes('Type 2 diabetes mellitus without complications'));
  assert.ok(p.includes('Incorrect'));
  assert.ok(p.includes('Partially Correct'));
  assert.ok(p.includes('Fully Correct'));
  assert.ok(!p.includes('coding guideline excerpt'));
  const g = buildRatingPrompt({
    clinicalNote: 'n',
    code: 'c',
    codeDescription: 'd',
    rationale: 'r',
    guidelineText: 'Chapter 1 rules',
  });
  assert.ok(g.includes('coding guideline excerpt'));
  assert.throws(() => buildRatingPrompt({ clinicalNote: '', code: 'c', codeDescription: 'd', rationale: 'r' }), TypeError);
});

test('parseRating picks the strongest matching label', () => {
  assert.equal(parseRating('This is Fully Correct.'), 'Fully Correct');
  assert.equal(parseRating('Partially Correct due to minor flaw'), 'Partially Correct');
  assert.equal(parseRating('Incorrect rationale.'), 'Incorrect');
  assert.equal(parseRating('no label here'), null);
  assert.throws(() => parseRating(42), TypeError);
});

test('extractDelimitedCodes dedupes and preserves order', () => {
  const codes = extractDelimitedCodes('|E11.9| is right. Also |I25.10| and |E11.9| again.');
  assert.deepEqual(codes, ['E11.9', 'I25.10']);
  assert.deepEqual(extractDelimitedCodes('no codes'), []);
  assert.throws(() => extractDelimitedCodes(null), TypeError);
});

test('labelCorrectness returns 1/0', () => {
  assert.equal(labelCorrectness('E11.9', new Set(['E11.9'])), 1);
  assert.equal(labelCorrectness('E11.9', ['I25.10']), 0);
  assert.throws(() => labelCorrectness('', ['x']), TypeError);
  assert.throws(() => labelCorrectness('x', 'not-a-set'), TypeError);
});

test('projectRating derives a cue-based three-way label', () => {
  assert.equal(projectRating('|E11.9| is a correct ICD code because DMII is documented.'), 'Fully Correct');
  assert.equal(projectRating('|E11.9| is supported by DMII documented as diet controlled.'), 'Fully Correct');
  assert.equal(projectRating('|E11.9| is not a correct ICD code because the note lacks DMII.'), 'Incorrect');
  assert.equal(projectRating('|E11.9| relates to diabetes.'), 'Partially Correct');
  assert.throws(() => projectRating(undefined), TypeError);
});

test('service keeps records bounded per session without dropping other sessions', () => {
  const service = createEvaluationService(2);
  for (let i = 0; i < 3; i += 1) {
    service.recordRating({ sessionId: 'a', code: `C${i}`, rating: 'Incorrect', rationale: 'r' });
  }
  service.recordRating({ sessionId: 'b', code: 'KEEP', rating: 'Fully Correct', rationale: 'r' });
  const a = service.list('a');
  assert.equal(a.length, 2);
  assert.deepEqual(a.map((entry) => entry.code), ['C1', 'C2']);
  assert.equal(service.list('b').length, 1);
  assert.equal(service.list().length, 3);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('icdagentEvalService');
  assert.ok(service, 'icdagentEvalService must be provided');
  for (const method of ['recordRating', 'recordReward', 'list', 'summary', 'clear']) {
    assert.equal(typeof service[method], 'function', `icdagentEvalService.${method} must be callable`);
  }

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(typeof session.id, 'string');

  // Drive a real native assistant message through the host event bus.
  session.append(
    'assistant/message',
    {
      turn: 0,
      step: 0,
      message: {
        id: `selftest-${randomUUID()}`,
        role: 'assistant',
        content: [{ type: 'text', text: '|E11.9| is supported by DMII documented as diet controlled.' }],
        source: { kind: 'model', provider: 'selftest', model: 'deterministic' },
      },
      stream: [],
    },
    { surfaceOp: 'append' },
  );

  const observed = service.list(session.id);
  assert.ok(observed.length >= 1, 'assistant/message must be observed by the plugin');
  const projected = observed[observed.length - 1];
  assert.equal(projected.code, 'E11.9');
  assert.ok(projected.rationale.includes('DMII'));
  assert.equal(projected.source, 'session-projection');

  const beforeNegative = service.list(session.id).length;
  session.append(
    'assistant/message',
    {
      turn: 0,
      step: 1,
      message: {
        id: `selftest-${randomUUID()}`,
        role: 'assistant',
        content: [{ type: 'text', text: 'No ICD code appears in this message.' }],
        source: { kind: 'model', provider: 'selftest', model: 'deterministic' },
      },
      stream: [],
    },
    { surfaceOp: 'append' },
  );
  assert.equal(service.list(session.id).length, beforeNegative, 'messages without |CODE| must not be projected');

  // Deterministic reward path through the service (tolerance: 1 - 0.8 !== 0.2 in IEEE-754).
  const rewardEntry = service.recordReward({
    sessionId: session.id,
    code: 'E11.9',
    ypred: 1,
    ylabel: 1,
    qs: 0.8,
  });
  close(rewardEntry.reward, 1.8);

  const summary = service.summary(session.id);
  assert.ok(summary.total >= 1);
  assert.ok(summary.rewardCount >= 1);

  // Rejection path: invalid rating must throw.
  assert.throws(
    () => service.recordRating({ sessionId: session.id, code: 'X', rating: 'Bogus' }),
    TypeError,
    'invalid rating must be rejected',
  );
}
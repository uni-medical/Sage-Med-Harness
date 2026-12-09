// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  expectedScore,
  kFactor,
  updateRating,
  applyMatch,
  similarity,
  debateRoundsForRank,
  selectPair,
  initialReview,
  deepVerify,
  aggregateFeedback,
  rankHypotheses,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'coScientistEvalService';
const SECTION_NAME = 'coScientistEval.ranking';

function fakeContext() {
  const provided = new Map();
  const sections = [];
  const listeners = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    systemPrompt: { section: (section) => sections.push(section) },
    on: (name, handler) => listeners.push({ name, handler }),
  };
  return { ctx, provided, sections, listeners };
}

test('expectedScore is 0.5 for equal ratings', () => {
  assert.equal(expectedScore(1200, 1200), 0.5);
});

test('expectedScore favors higher rating', () => {
  assert.ok(expectedScore(1400, 1200) > 0.5);
  assert.ok(expectedScore(1200, 1400) < 0.5);
});

test('expectedScore rejects non-finite input', () => {
  assert.throws(() => expectedScore(NaN, 1200), TypeError);
  assert.throws(() => expectedScore(1200, Infinity), TypeError);
});

test('kFactor decays and floors at MIN_K', () => {
  assert.equal(kFactor(0, 32), 32);
  assert.ok(kFactor(10, 32) < 32);
  assert.ok(kFactor(10000, 32) >= 8);
});

test('kFactor rejects negative comparisons', () => {
  assert.throws(() => kFactor(-1, 32), RangeError);
});

test('updateRating moves toward win', () => {
  assert.equal(updateRating(1200, 0.5, 1, 32), 1216);
});

test('updateRating rejects out-of-range score', () => {
  assert.throws(() => updateRating(1200, 0.5, 1.5, 32), RangeError);
});

test('applyMatch is zero-sum for equal K', () => {
  const r = applyMatch(1200, 1200, 'a', 0, 0, 32);
  assert.equal(r.ratingA, 1216);
  assert.equal(r.ratingB, 1184);
  assert.equal(r.ratingA + r.ratingB, 2400);
});

test('applyMatch draw leaves equal ratings unchanged', () => {
  const r = applyMatch(1200, 1200, 'draw', 0, 0, 32);
  assert.equal(r.ratingA, 1200);
  assert.equal(r.ratingB, 1200);
});

test('applyMatch rejects invalid outcome', () => {
  assert.throws(() => applyMatch(1200, 1200, 'x', 0, 0, 32), RangeError);
});

test('similarity is 1 for identical text and 0 for disjoint', () => {
  assert.equal(similarity('alpha beta gamma', 'alpha beta gamma'), 1);
  assert.equal(similarity('alpha beta', 'delta epsilon'), 0);
});

test('similarity rejects empty text', () => {
  assert.throws(() => similarity('', 'x'), TypeError);
});

test('debateRoundsForRank splits at 0.5', () => {
  assert.equal(debateRoundsForRank(0.1), 3);
  assert.equal(debateRoundsForRank(0.5), 3);
  assert.equal(debateRoundsForRank(0.6), 1);
});

test('debateRoundsForRank rejects out-of-range', () => {
  assert.throws(() => debateRoundsForRank(1.2), RangeError);
});

test('selectPair returns null for fewer than two hypotheses', () => {
  assert.equal(selectPair([]), null);
  assert.equal(selectPair([{ id: 'a', text: 'x', rating: 1200, createdSeq: 1 }]), null);
});

test('selectPair prefers newer hypothesis first', () => {
  const pair = selectPair([
    { id: 'old', text: 'alpha beta', rating: 1300, createdSeq: 1 },
    { id: 'new', text: 'alpha gamma', rating: 1200, createdSeq: 2 },
  ]);
  assert.equal(pair.a.id, 'new');
});

test('selectPair skips already played pairs', () => {
  const list = [
    { id: 'a', text: 'alpha beta', rating: 1200, createdSeq: 2 },
    { id: 'b', text: 'alpha gamma', rating: 1200, createdSeq: 1 },
  ];
  assert.equal(selectPair(list, { playedPairs: new Set(['a|b']) }), null);
});

test('initialReview passes a plausible hypothesis', () => {
  const r = initialReview({ plausibility: 0.8, novelty: 0.6, testability: 0.7 });
  assert.equal(r.pass, true);
  assert.deepEqual(r.reasons, []);
});

test('initialReview flags low scores and safety', () => {
  const r = initialReview({ plausibility: 0.05, novelty: 0.05, testability: 0.05, unsafe: true });
  assert.equal(r.pass, false);
  for (const reason of ['low_plausibility', 'low_novelty', 'low_testability', 'safety_flag']) {
    assert.ok(r.reasons.includes(reason), reason);
  }
});

test('initialReview rejects non-object input', () => {
  assert.throws(() => initialReview(null), TypeError);
});

test('deepVerify separates fatal and non-fatal defects', () => {
  const r = deepVerify([
    { id: 's1', valid: false, fundamental: true },
    { id: 's2', valid: false, fundamental: false },
    { id: 's3', valid: true },
  ]);
  assert.deepEqual(r.invalidating, ['s1']);
  assert.deepEqual(r.nonFundamental, ['s2']);
  assert.equal(r.fatal, true);
});

test('deepVerify keeps a hypothesis with only non-fundamental defects alive', () => {
  const r = deepVerify([{ id: 'weak', valid: false, fundamental: false }]);
  assert.equal(r.fatal, false);
  assert.deepEqual(r.invalidating, []);
  assert.deepEqual(r.nonFundamental, ['weak']);
});

test('deepVerify rejects malformed sub-assumption', () => {
  assert.throws(() => deepVerify([{ valid: false }]), TypeError);
});

test('aggregateFeedback counts and sorts reasons', () => {
  const out = aggregateFeedback([
    { reasons: ['low_novelty', 'low_plausibility'] },
    { reasons: ['low_novelty'] },
  ]);
  assert.equal(out[0].reason, 'low_novelty');
  assert.equal(out[0].count, 2);
});

test('rankHypotheses orders by rating then recency', () => {
  const ranked = rankHypotheses([
    { id: 'a', rating: 1200, createdSeq: 1 },
    { id: 'b', rating: 1300, createdSeq: 2 },
    { id: 'c', rating: 1300, createdSeq: 3 },
  ]);
  assert.deepEqual(ranked.map((h) => h.id), ['c', 'b', 'a']);
});

test('apply exposes a prefixed service and a single dynamic section', async () => {
  assert.throws(() => apply(null), TypeError);
  const { ctx, provided, sections } = fakeContext();
  const svc = apply(ctx, {});
  assert.ok(provided.has(SERVICE_NAME));
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  const h = svc.addHypothesis({ text: 'alpha beta gamma', plausibility: 0.9, novelty: 0.9, testability: 0.9 });
  assert.equal(h.rating, 1200);
  assert.equal(h.comparisons, 0);
  assert.equal(svc.reviewHypothesis(h.id).pass, true);
  const before = sections[0].text();
  assert.ok(before.includes('alpha beta gamma'));
  assert.ok(before.includes('(1200.0)'));
  const other = svc.addHypothesis({ text: 'delta epsilon zeta', plausibility: 0.9, novelty: 0.9, testability: 0.9 });
  svc.recordMatch(h.id, other.id, 'a', 'stronger mechanistic grounding');
  const after = sections[0].text();
  assert.notEqual(after, before);
  assert.ok(after.includes('(1216.0)'));
  assert.ok(after.includes('(1184.0)'));
  assert.equal(svc.snapshot().matches[0].rounds >= 1, true);
});

test('service rejects duplicate ids, unknown ids and self matches', () => {
  const { ctx } = fakeContext();
  const svc = apply(ctx, {});
  svc.addHypothesis({ id: 'x', text: 'alpha beta' });
  assert.throws(() => svc.addHypothesis({ id: 'x', text: 'gamma delta' }), RangeError);
  assert.throws(() => svc.addHypothesis({ text: '   ' }), TypeError);
  assert.throws(() => svc.reviewHypothesis('missing'), RangeError);
  assert.throws(() => svc.deepVerify('missing', []), RangeError);
  assert.throws(() => svc.recordMatch('x', 'x', 'a'), RangeError);
  assert.throws(() => svc.recordMatch('x', 'missing', 'a'), RangeError);
  assert.throws(() => svc.recordMatch('x', 'x', 'a', 'rationale'), RangeError);
});

test('deep verification drives fatal hypotheses out of the tournament', () => {
  const { ctx, sections } = fakeContext();
  const svc = apply(ctx, {});
  const good = svc.addHypothesis({ id: 'g', text: 'good hypothesis', plausibility: 0.9, novelty: 0.8, testability: 0.9 });
  const weak = svc.addHypothesis({ id: 'w', text: 'weak side assumption', plausibility: 0.9, novelty: 0.8, testability: 0.9 });
  assert.equal(svc.reviewHypothesis(good.id).pass, true);
  assert.equal(svc.reviewHypothesis(weak.id).pass, true);
  const nonFatal = svc.deepVerify(weak.id, [
    { id: 'side', valid: false, fundamental: false },
    { id: 'ok', valid: true },
  ]);
  assert.equal(nonFatal.fatal, false);
  assert.deepEqual(nonFatal.nonFundamental, ['side']);
  assert.ok(svc.nextPair());
  const fatal = svc.deepVerify(good.id, [{ id: 'core', valid: false, fundamental: true }]);
  assert.equal(fatal.fatal, true);
  assert.deepEqual(fatal.invalidating, ['core']);
  const pair = svc.nextPair();
  assert.ok(!pair || (pair.a.id !== 'g' && pair.b.id !== 'g'));
  // Rejected hypotheses stay traceable but never re-enter scheduling.
  const rejected = svc.addHypothesis({ id: 'r', text: 'vague', plausibility: 0.05, novelty: 0.05, testability: 0.05 });
  assert.equal(svc.reviewHypothesis(rejected.id).pass, false);
  assert.ok(svc.snapshot().hypotheses.some((h) => h.id === 'r'));
  assert.ok(svc.snapshot().feedback.some((f) => f.reason === 'low_plausibility' && f.count === 1));
  // The single dynamic section reflects the rejected hypothesis list.
  assert.ok(sections[0].text().includes('vague'));
});

test('match rounds are rank based, recorded with rationale, and never repeat immediately', () => {
  const { ctx } = fakeContext();
  const svc = apply(ctx, {});
  for (const id of ['ire1', 'alpha', 'beta', 'deep', 'hi', 'lo']) {
    svc.addHypothesis({ id, text: `hypothesis ${id}`, plausibility: 0.9, novelty: 0.8, testability: 0.9 });
  }
  svc.recordMatch('alpha', 'beta', 'a', 'seed');
  svc.recordMatch('alpha', 'beta', 'b', 'rebuttal');
  const boosted = svc.recordMatch('hi', 'lo', 'a', 'seed separation');
  assert.ok(boosted.ratingA > boosted.ratingB);
  const top = svc.recordMatch('hi', 'ire1', 'a', 'top debate');
  const bottom = svc.recordMatch('lo', 'alpha', 'a', 'bottom comparison');
  assert.ok(Number.isInteger(top.rounds));
  assert.ok(Number.isInteger(bottom.rounds));
  assert.ok(top.rounds >= 2);
  assert.equal(bottom.rounds, 1);
  assert.equal(top.rounds > bottom.rounds, true);
  assert.equal(top.rationale, 'top debate');
  assert.equal(svc.snapshot().matches.at(-1).rationale, 'bottom comparison');
  const pair = svc.nextPair();
  assert.ok(pair);
  assert.notEqual([pair.a.id, pair.b.id].sort().join('|'), 'alpha|beta');
  assert.equal(pair.a.id, 'lo');
});

test('Elo updates keep zero-sum at equal comparisons and decay K', () => {
  const { ctx } = fakeContext();
  const svc = apply(ctx, {});
  svc.addHypothesis({ id: 'a', text: 'alpha hypothesis' });
  svc.addHypothesis({ id: 'b', text: 'beta hypothesis' });
  const first = svc.recordMatch('a', 'b', 'a', 'first');
  assert.ok(first.ratingA > 1200);
  assert.ok(first.ratingB < 1200);
  assert.equal(first.ratingA + first.ratingB, 2400);
  const second = svc.recordMatch('a', 'b', 'b', 'second');
  const expectedA = expectedScore(first.ratingA, first.ratingB);
  const k2 = (first.ratingA - second.ratingA) / expectedA;
  assert.ok(k2 > 0);
  assert.ok(k2 < 32);
  assert.ok(second.ratingA < first.ratingA);
  assert.ok(second.ratingB > first.ratingB);
  assert.ok(Math.abs(second.ratingA + second.ratingB - 2400) < 1e-9);
});

/** Native-profile self-check: real ctx only, no role/entryId contract. */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH ctx');
  const service =
    ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(SERVICE_NAME)
      : ctx[SERVICE_NAME];
  assert.ok(service && typeof service === 'object', `evaluation service ${SERVICE_NAME} must be provided on the real ctx`);
  for (const method of ['addHypothesis', 'reviewHypothesis', 'recordMatch', 'nextPair', 'snapshot', 'deepVerify']) {
    assert.equal(typeof service[method], 'function', `evaluation service must expose ${method}()`);
  }

  const suffix = randomUUID().slice(0, 8);
  const winner = `nc-${suffix}-win`;
  const loser = `nc-${suffix}-lose`;
  const added = service.addHypothesis({
    id: winner,
    text: `IRE1alpha blockade reduces AML stem-like cell viability ${suffix}`,
    plausibility: 0.9,
    novelty: 0.8,
    testability: 0.9,
  });
  assert.equal(added.rating, 1200, 'a new hypothesis must start at Elo 1200');
  assert.equal(added.comparisons, 0);
  const addedLoser = service.addHypothesis({
    id: loser,
    text: `MEK inhibition sensitises AML blasts ${suffix}`,
    plausibility: 0.8,
    novelty: 0.05,
    testability: 0.7,
  });
  assert.equal(addedLoser.rating, 1200);

  assert.equal(service.reviewHypothesis(winner).pass, true, 'a plausible hypothesis must pass the initial review');
  const rejected = service.reviewHypothesis(loser);
  assert.equal(rejected.pass, false, 'a low-novelty hypothesis must be rejected');
  assert.ok(rejected.reasons.includes('low_novelty'));

  const match = service.recordMatch(winner, loser, 'a', 'stronger mechanistic grounding');
  assert.ok(match.ratingA > 1200, 'the winner Elo must rise');
  assert.ok(match.ratingB < 1200, 'the loser Elo must fall');
  assert.ok(Number.isInteger(match.rounds) && match.rounds >= 1);
  assert.ok(service.snapshot().matches.some((m) => m.id === undefined && m.a === winner));
  assert.throws(() => service.recordMatch(winner, winner, 'a'), RangeError);
  assert.throws(() => service.addHypothesis({ text: '   ' }), TypeError);

  const scheduled = service.nextPair();
  assert.ok(scheduled === null || (scheduled.a.id !== loser && scheduled.b.id !== loser));

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = assembled.sections.filter((s) => s.name === SECTION_NAME);
  assert.equal(sections.length, 1, `exactly one ${SECTION_NAME} section must be assembled`);
  assert.equal(typeof sections[0].text, 'string');
  assert.ok(sections[0].text.includes(`IRE1alpha blockade reduces AML stem-like cell viability ${suffix}`));
  assert.ok(sections[0].text.includes('(1216.0)'));
  assert.ok(sections[0].text.includes('low_novelty x1'));
}
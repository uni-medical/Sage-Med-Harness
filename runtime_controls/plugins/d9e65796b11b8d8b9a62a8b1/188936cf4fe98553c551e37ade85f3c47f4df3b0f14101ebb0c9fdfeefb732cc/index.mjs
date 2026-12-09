// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'co-scientist-eval-feedback';
export const inject = ['systemPrompt'];

const PREFIX = 'coScientistEval';
const SERVICE_NAME = `${PREFIX}Service`;
const SECTION_NAME = `${PREFIX}.ranking`;
const DEFAULT_ELO = 1200;
const DEFAULT_K = 32;
const MIN_K = 8;
const DEBATE_ROUNDS_HIGH = 3;
const DEBATE_ROUNDS_LOW = 1;
const HIGH_RANK_CUTOFF = 0.5;
const MAX_FEEDBACK_ITEMS = 50;
const MAX_HYPOTHESES = 5000;
const MAX_RENDERED_HYPOTHESES = 20;
const MAX_HYPOTHESIS_TEXT = 200;

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

// Pure: expected score for player a against b.
export function expectedScore(ratingA, ratingB) {
  assertFiniteNumber(ratingA, 'ratingA');
  assertFiniteNumber(ratingB, 'ratingB');
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

// Pure: K factor decays with the number of comparisons already played.
export function kFactor(comparisons, baseK = DEFAULT_K) {
  assertFiniteNumber(comparisons, 'comparisons');
  assertFiniteNumber(baseK, 'baseK');
  if (comparisons < 0) throw new RangeError('comparisons must be >= 0');
  if (baseK <= 0) throw new RangeError('baseK must be > 0');
  const decayed = baseK / (1 + comparisons / 10);
  return Math.max(MIN_K, Math.min(baseK, decayed));
}

// Pure: update a single rating given score in [0,1].
export function updateRating(rating, expected, score, k) {
  assertFiniteNumber(rating, 'rating');
  assertFiniteNumber(expected, 'expected');
  assertFiniteNumber(score, 'score');
  assertFiniteNumber(k, 'k');
  if (score < 0 || score > 1) throw new RangeError('score must be within [0,1]');
  if (expected < 0 || expected > 1) throw new RangeError('expected must be within [0,1]');
  if (k <= 0) throw new RangeError('k must be > 0');
  return rating + k * (score - expected);
}

// Pure: apply a match outcome to two ratings.
export function applyMatch(ratingA, ratingB, outcome, comparisonsA = 0, comparisonsB = 0, baseK = DEFAULT_K) {
  assertNonEmptyString(outcome, 'outcome');
  if (outcome !== 'a' && outcome !== 'b' && outcome !== 'draw') {
    throw new RangeError("outcome must be 'a', 'b' or 'draw'");
  }
  const expA = expectedScore(ratingA, ratingB);
  const expB = 1 - expA;
  const scoreA = outcome === 'a' ? 1 : outcome === 'b' ? 0 : 0.5;
  const scoreB = 1 - scoreA;
  const kA = kFactor(comparisonsA, baseK);
  const kB = kFactor(comparisonsB, baseK);
  return {
    ratingA: updateRating(ratingA, expA, scoreA, kA),
    ratingB: updateRating(ratingB, expB, scoreB, kB),
    expectedA: expA,
    expectedB: expB,
    kA,
    kB,
  };
}

// Pure: cosine similarity over token sets (deterministic, no model).
export function tokenize(text) {
  assertNonEmptyString(text, 'text');
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter((t) => t.length > 1);
}

export function similarity(textA, textB) {
  const a = new Set(tokenize(textA));
  const b = new Set(tokenize(textB));
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / Math.sqrt(a.size * b.size);
}

// Pure: decide debate rounds from a normalized rank position in [0,1].
// The tournament debates the higher ranked side of a pairing more deeply.
export function debateRoundsForRank(normalizedRank) {
  assertFiniteNumber(normalizedRank, 'normalizedRank');
  if (normalizedRank < 0 || normalizedRank > 1) {
    throw new RangeError('normalizedRank must be within [0,1]');
  }
  return normalizedRank <= HIGH_RANK_CUTOFF ? DEBATE_ROUNDS_HIGH : DEBATE_ROUNDS_LOW;
}

// Pure: pick the next comparison pair from a hypothesis list.
// Priority: newer first, then higher rating, then higher similarity to the anchor.
export function selectPair(hypotheses, options = {}) {
  if (!Array.isArray(hypotheses)) throw new TypeError('hypotheses must be an array');
  if (hypotheses.length < 2) return null;
  const { anchorId = null, playedPairs = new Set() } = options;
  const sorted = [...hypotheses].sort((x, y) => {
    if (y.createdSeq !== x.createdSeq) return y.createdSeq - x.createdSeq;
    if (y.rating !== x.rating) return y.rating - x.rating;
    return String(x.id).localeCompare(String(y.id));
  });
  const anchor = anchorId ? hypotheses.find((h) => h.id === anchorId) : null;
  for (const first of sorted) {
    const candidates = hypotheses
      .filter((h) => h.id !== first.id)
      .map((h) => ({
        h,
        sim: anchor ? similarity(anchor.text, h.text) : similarity(first.text, h.text),
      }))
      .sort((p, q) => {
        if (q.sim !== p.sim) return q.sim - p.sim;
        if (q.h.rating !== p.h.rating) return q.h.rating - p.h.rating;
        return String(p.h.id).localeCompare(String(q.h.id));
      });
    for (const { h } of candidates) {
      const key = [first.id, h.id].sort().join('|');
      if (!playedPairs.has(key)) return { a: first, b: h };
    }
  }
  return null;
}

// Pure: initial review gate. Returns {pass, reasons}.
export function initialReview(hypothesis, criteria = {}) {
  if (!hypothesis || typeof hypothesis !== 'object') {
    throw new TypeError('hypothesis must be an object');
  }
  const minPlausibility = criteria.minPlausibility ?? 0.4;
  const minNovelty = criteria.minNovelty ?? 0.2;
  const minTestability = criteria.minTestability ?? 0.3;
  const reasons = [];
  const plausibility = hypothesis.plausibility ?? 0;
  const novelty = hypothesis.novelty ?? 0;
  const testability = hypothesis.testability ?? 0;
  if (plausibility < minPlausibility) reasons.push('low_plausibility');
  if (novelty < minNovelty) reasons.push('low_novelty');
  if (testability < minTestability) reasons.push('low_testability');
  if (hypothesis.unsafe === true) reasons.push('safety_flag');
  return { pass: reasons.length === 0, reasons };
}

// Pure: decompose a hypothesis into sub-assumptions and classify defects.
// A violated fundamental sub-assumption is fatal; side assumptions are not.
export function deepVerify(subAssumptions) {
  if (!Array.isArray(subAssumptions)) throw new TypeError('subAssumptions must be an array');
  const invalidating = [];
  const nonFundamental = [];
  for (const item of subAssumptions) {
    if (!item || typeof item !== 'object') throw new TypeError('sub-assumption must be an object');
    assertNonEmptyString(item.id, 'sub-assumption id');
    if (item.valid === false) {
      if (item.fundamental === true) invalidating.push(item.id);
      else nonFundamental.push(item.id);
    }
  }
  return { invalidating, nonFundamental, fatal: invalidating.length > 0 };
}

// Pure: aggregate recurring defect categories into meta-review feedback.
export function aggregateFeedback(reviews, maxItems = MAX_FEEDBACK_ITEMS) {
  if (!Array.isArray(reviews)) throw new TypeError('reviews must be an array');
  assertFiniteNumber(maxItems, 'maxItems');
  const counts = new Map();
  for (const review of reviews) {
    if (!review || !Array.isArray(review.reasons)) continue;
    for (const reason of review.reasons) {
      if (typeof reason !== 'string') continue;
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, maxItems)
    .map(([reason, count]) => ({ reason, count }));
}

// Pure: rank list by rating desc, then createdSeq desc.
export function rankHypotheses(hypotheses) {
  if (!Array.isArray(hypotheses)) throw new TypeError('hypotheses must be an array');
  return [...hypotheses].sort((a, b) => {
    if (b.rating !== a.rating) return b.rating - a.rating;
    if (b.createdSeq !== a.createdSeq) return b.createdSeq - a.createdSeq;
    return String(a.id).localeCompare(String(b.id));
  });
}

// Whether a hypothesis can still enter or continue the tournament.
function isSchedulable(h) {
  return h.status !== 'rejected' && h.status !== 'invalidated';
}

function createStore(config = {}) {
  const baseK = config.baseK ?? DEFAULT_K;
  const criteria = config.criteria ?? {};
  const hypotheses = new Map();
  const playedPairs = new Set();
  const reviews = [];
  const matches = [];
  let seq = 0;

  function requireHypothesis(id, label = 'hypothesis') {
    assertNonEmptyString(id, `${label} id`);
    const record = hypotheses.get(id);
    if (!record) throw new RangeError(`unknown hypothesis: ${id}`);
    return record;
  }

  function schedulable() {
    return [...hypotheses.values()].filter(isSchedulable);
  }

  // Normalized position (0 = best) of a hypothesis among schedulable candidates.
  // A hypothesis excluded from scheduling is placed by its rating among all records
  // so a played pairing still carries a stable, rank-based debate budget.
  function normalizedPosition(record) {
    const list = rankHypotheses(schedulable());
    const index = list.findIndex((item) => item.id === record.id);
    if (index >= 0) return list.length <= 1 ? 0 : index / (list.length - 1);
    const all = rankHypotheses([...hypotheses.values()]);
    const fallback = all.findIndex((item) => item.id === record.id);
    if (fallback < 0) return 0;
    return all.length <= 1 ? 0 : fallback / (all.length - 1);
  }

  function addHypothesis(input) {
    if (!input || typeof input !== 'object') throw new TypeError('hypothesis input must be an object');
    assertNonEmptyString(input.text, 'hypothesis text');
    if (hypotheses.size >= MAX_HYPOTHESES) throw new RangeError('hypothesis capacity exceeded');
    const id = typeof input.id === 'string' && input.id.trim() !== '' ? input.id : randomUUID();
    if (hypotheses.has(id)) throw new RangeError(`duplicate hypothesis id: ${id}`);
    seq += 1;
    const record = {
      id,
      text: input.text.trim(),
      rating: DEFAULT_ELO,
      comparisons: 0,
      createdSeq: seq,
      plausibility: input.plausibility ?? 0,
      novelty: input.novelty ?? 0,
      testability: input.testability ?? 0,
      unsafe: input.unsafe === true,
      status: 'pending',
    };
    hypotheses.set(id, record);
    return { ...record };
  }

  function reviewHypothesis(id) {
    const record = requireHypothesis(id);
    const gate = initialReview(record, criteria);
    const review = { id: record.id, stage: 'initial', pass: gate.pass, reasons: [...gate.reasons] };
    reviews.push(review);
    if (!gate.pass) record.status = 'rejected';
    else if (record.status !== 'invalidated') record.status = 'reviewed';
    return { ...review, reasons: [...review.reasons] };
  }

  function verifyHypothesis(id, subAssumptions) {
    const record = requireHypothesis(id);
    const verdict = deepVerify(subAssumptions);
    const result = {
      id: record.id,
      fatal: verdict.fatal,
      invalidating: [...verdict.invalidating],
      nonFundamental: [...verdict.nonFundamental],
    };
    record.verification = result;
    if (verdict.fatal) record.status = 'invalidated';
    return { ...result, invalidating: [...result.invalidating], nonFundamental: [...result.nonFundamental] };
  }

  function recordMatch(idA, idB, outcome, rationale) {
    const a = requireHypothesis(idA, 'hypothesis a');
    const b = requireHypothesis(idB, 'hypothesis b');
    if (a.id === b.id) throw new RangeError('cannot match a hypothesis with itself');
    assertNonEmptyString(outcome, 'outcome');
    if (outcome !== 'a' && outcome !== 'b' && outcome !== 'draw') {
      throw new RangeError("outcome must be 'a', 'b' or 'draw'");
    }
    const rounds = debateRoundsForRank(normalizedPosition(a));
    const result = applyMatch(a.rating, b.rating, outcome, a.comparisons, b.comparisons, baseK);
    a.rating = result.ratingA;
    b.rating = result.ratingB;
    a.comparisons += 1;
    b.comparisons += 1;
    playedPairs.add([a.id, b.id].sort().join('|'));
    const match = {
      a: a.id,
      b: b.id,
      outcome,
      rationale: typeof rationale === 'string' ? rationale : '',
      ratingA: a.rating,
      ratingB: b.rating,
      rounds,
      debateRounds: rounds,
      comparisonRounds: rounds,
      expectedA: result.expectedA,
      expectedB: result.expectedB,
      kA: result.kA,
      kB: result.kB,
    };
    matches.push({ ...match });
    return { ...match };
  }

  function nextPair(anchorId = null) {
    return selectPair(schedulable(), { anchorId, playedPairs });
  }

  function snapshot() {
    const ranked = rankHypotheses([...hypotheses.values()]);
    return {
      hypotheses: ranked.map((h) => ({ ...h })),
      matches: matches.map((m) => ({ ...m })),
      feedback: aggregateFeedback(reviews),
      reviewCount: reviews.length,
    };
  }

  return { addHypothesis, reviewHypothesis, verifyHypothesis, recordMatch, nextPair, snapshot };
}

// Render the current tournament state into one dynamic prompt section.
function renderRanking(store) {
  const snap = store.snapshot();
  const top = snap.hypotheses
    .slice(0, MAX_RENDERED_HYPOTHESES)
    .map((h, i) => `${i + 1}. (${h.rating.toFixed(1)}) ${h.text.slice(0, MAX_HYPOTHESIS_TEXT)}`);
  const feedback = snap.feedback
    .slice(0, 5)
    .map((f) => `- ${f.reason} x${f.count}`);
  return [
    'Co-Scientist evaluation state:',
    top.length ? `Top hypotheses:\n${top.join('\n')}` : 'No hypotheses recorded yet.',
    feedback.length ? `Recurring review issues:\n${feedback.join('\n')}` : 'No recurring review issues.',
  ].join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const store = createStore(config);

  const service = {
    addHypothesis: (input) => store.addHypothesis(input),
    reviewHypothesis: (id) => store.reviewHypothesis(id),
    deepVerify: (id, subAssumptions) => store.verifyHypothesis(id, subAssumptions),
    recordMatch: (idA, idB, outcome, rationale) => store.recordMatch(idA, idB, outcome, rationale),
    nextPair: (anchorId) => store.nextPair(anchorId),
    snapshot: () => store.snapshot(),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  } else if (ctx.reflect && typeof ctx.reflect.provide === 'function') {
    ctx.reflect.provide(SERVICE_NAME, service);
  } else {
    throw new TypeError('ctx must support provide() to expose the evaluation service');
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      interpolate: false,
      text: () => renderRanking(store),
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event.type !== 'string') return;
      if (event.type === 'coScientist/hypothesis') {
        try {
          store.addHypothesis(event.data ?? {});
        } catch {
          // malformed external events are ignored; the service API stays authoritative
        }
      }
    });
  }

  return service;
}
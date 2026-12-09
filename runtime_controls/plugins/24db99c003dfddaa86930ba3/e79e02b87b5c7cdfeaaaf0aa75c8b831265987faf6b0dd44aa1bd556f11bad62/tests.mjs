// LOCKED: false
// Self-tests for the GeneAgent evaluation-feedback plugin.
//
// Pure metric tests run with `node --test`. `runtimeCheck(ctx, assert)` is the
// installed-profile behaviour check: it uses the real host context (services via
// ctx.reflect, real Sessions via ctx.sessions) and never a stand-in context.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  ngrams,
  rougeN,
  lcsLength,
  rougeL,
  rougeLRecall,
  cosineSimilarity,
  backgroundPercentile,
  summarizeVerificationDecisions,
  summarizeBlindComparison,
  name,
  inject,
  apply,
} from './index.mjs';

const SERVICE_KEY = 'geneagentEvalFeedback';

// ---------- tokenize ----------
test('tokenize lowercases and splits on punctuation', () => {
  assert.deepEqual(tokenize('Regulation of Cellular Response to Stress'), [
    'regulation', 'of', 'cellular', 'response', 'to', 'stress',
  ]);
});

test('tokenize keeps internal hyphens', () => {
  assert.deepEqual(tokenize('Cullin-RING ubiquitin ligase'), ['cullin-ring', 'ubiquitin', 'ligase']);
});

test('tokenize rejects non-string', () => {
  assert.throws(() => tokenize(42), TypeError);
});

// ---------- ngrams ----------
test('ngrams produces unigrams', () => {
  assert.deepEqual(ngrams(['a', 'b', 'c'], 1), ['a', 'b', 'c']);
});

test('ngrams produces bigrams', () => {
  assert.deepEqual(ngrams(['a', 'b', 'c'], 2), ['a b', 'b c']);
});

test('ngrams returns empty when n exceeds length', () => {
  assert.deepEqual(ngrams(['a'], 2), []);
});

test('ngrams rejects invalid n', () => {
  assert.throws(() => ngrams(['a'], 0), RangeError);
  assert.throws(() => ngrams(['a'], 1.5), RangeError);
});

// ---------- rougeN ----------
test('rougeN unigram perfect match is 1', () => {
  assert.equal(rougeN('peroxisome', 'peroxisome', 1), 1);
});

test('rougeN unigram partial match', () => {
  // ref tokens: [peroxisome, protein]; hyp tokens: [peroxisome]
  // matched unigrams: 1 of 2
  assert.equal(rougeN('peroxisome protein', 'peroxisome', 1), 0.5);
});

test('rougeN bigram partial match', () => {
  assert.equal(rougeN('peroxisome protein', 'peroxisome protein', 2), 1);
  assert.equal(rougeN('peroxisome protein', 'peroxisome biogenesis', 2), 0);
});

test('rougeN empty reference returns 0', () => {
  assert.equal(rougeN('', 'anything', 1), 0);
});

test('rougeN uses multiset counts, not set membership', () => {
  // ref: [a, a]; hyp: [a] -> only one of the two reference unigrams can match.
  assert.equal(rougeN('a a', 'a', 1), 0.5);
});

// ---------- lcsLength ----------
test('lcsLength identical sequences', () => {
  assert.equal(lcsLength(['a', 'b', 'c'], ['a', 'b', 'c']), 3);
});

test('lcsLength disjoint sequences', () => {
  assert.equal(lcsLength(['a', 'b'], ['c', 'd']), 0);
});

test('lcsLength subsequence', () => {
  assert.equal(lcsLength(['a', 'b', 'c', 'd'], ['a', 'c', 'd']), 3);
});

test('lcsLength empty input', () => {
  assert.equal(lcsLength([], ['a']), 0);
});

// ---------- rougeL (beta-weighted F) ----------
test('rougeL perfect match is 1', () => {
  assert.equal(rougeL('limb morphogenesis', 'limb morphogenesis'), 1);
});

test('rougeL partial match folds precision in', () => {
  // ref: [limb, morphogenesis]; hyp: [limb]
  // LCS=1, R=0.5, P=1, beta=1 -> F = 2*0.5*1/(0.5+1) = 0.6667
  const v = rougeL('limb morphogenesis', 'limb');
  assert.ok(Math.abs(v - 2 / 3) < 1e-9);
});

test('rougeL rejects invalid beta', () => {
  assert.throws(() => rougeL('a', 'a', 0), RangeError);
  assert.throws(() => rougeL('a', 'a', -1), RangeError);
});

// ---------- rougeLRecall (LCS recall reported by the service) ----------
test('rougeLRecall exact answer is 1', () => {
  assert.equal(rougeLRecall('peroxisome protein', 'peroxisome protein'), 1);
});

test('rougeLRecall one of two reference tokens is 0.5', () => {
  assert.equal(rougeLRecall('peroxisome protein', 'peroxisome'), 0.5);
});

test('rougeLRecall is order sensitive', () => {
  assert.equal(rougeLRecall('peroxisome protein', 'protein peroxisome'), 0.5);
});

test('rougeLRecall disjoint and empty answers are 0', () => {
  assert.equal(rougeLRecall('peroxisome protein', 'calcium signaling pathway regulation'), 0);
  assert.equal(rougeLRecall('peroxisome protein', ''), 0);
});

// ---------- cosineSimilarity ----------
test('cosineSimilarity identical vectors is 1', () => {
  assert.equal(cosineSimilarity([1, 2, 3], [1, 2, 3]), 1);
});

test('cosineSimilarity orthogonal vectors is 0', () => {
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
});

test('cosineSimilarity opposite vectors is -1', () => {
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
});

test('cosineSimilarity rejects length mismatch', () => {
  assert.throws(() => cosineSimilarity([1, 2], [1]), RangeError);
});

test('cosineSimilarity rejects empty vectors', () => {
  assert.throws(() => cosineSimilarity([], []), RangeError);
});

test('cosineSimilarity rejects non-finite entries', () => {
  assert.throws(() => cosineSimilarity([1, NaN], [1, 2]), TypeError);
});

// ---------- backgroundPercentile ----------
test('backgroundPercentile all candidates below gt is 100', () => {
  assert.equal(backgroundPercentile(0.9, [0.1, 0.2, 0.3]), 100);
});

test('backgroundPercentile all candidates above gt is 0', () => {
  assert.equal(backgroundPercentile(0.1, [0.5, 0.6, 0.7]), 0);
});

test('backgroundPercentile half below is 50', () => {
  assert.equal(backgroundPercentile(0.5, [0.1, 0.9]), 50);
});

test('backgroundPercentile counts only strictly lower candidates', () => {
  assert.equal(backgroundPercentile(0.5, [0.4, 0.5, 0.6, 0.7]), 25);
});

test('backgroundPercentile rejects empty candidates', () => {
  assert.throws(() => backgroundPercentile(0.5, []), RangeError);
});

test('backgroundPercentile rejects non-finite gtScore', () => {
  assert.throws(() => backgroundPercentile(NaN, [0.1]), TypeError);
});

test('backgroundPercentile rejects non-numeric candidates', () => {
  assert.throws(() => backgroundPercentile(0.5, [0.2, '0.3']), TypeError);
});

// ---------- summarizeVerificationDecisions ----------
test('summarizeVerificationDecisions counts labels', () => {
  const s = summarizeVerificationDecisions([
    { label: 'correct' },
    { label: 'correct' },
    { label: 'partially correct' },
    { label: 'incorrect' },
  ]);
  assert.deepEqual(s, {
    total: 4,
    counts: { correct: 2, 'partially correct': 1, incorrect: 1 },
    accuracy: 0.5,
  });
});

test('summarizeVerificationDecisions empty is zero accuracy', () => {
  assert.deepEqual(summarizeVerificationDecisions([]), {
    total: 0,
    counts: { correct: 0, 'partially correct': 0, incorrect: 0 },
    accuracy: 0,
  });
});

test('summarizeVerificationDecisions rejects invalid label', () => {
  assert.throws(() => summarizeVerificationDecisions([{ label: 'maybe' }]), RangeError);
});

// ---------- summarizeBlindComparison ----------
test('summarizeBlindComparison counts wins and per-criterion', () => {
  const s = summarizeBlindComparison([
    { winner: 'A', criteria: { relevance: 'A', readability: 'tie' } },
    { winner: 'B', criteria: { relevance: 'B', comprehensiveness: 'B' } },
    { winner: 'tie' },
  ]);
  assert.equal(s.total, 3);
  assert.deepEqual(s.wins, { A: 1, B: 1, tie: 1 });
  assert.deepEqual(s.perCriterion, {
    relevance: { A: 1, B: 1, tie: 0 },
    readability: { A: 0, B: 0, tie: 1 },
    consistency: { A: 0, B: 0, tie: 0 },
    comprehensiveness: { A: 0, B: 1, tie: 0 },
  });
});

test('summarizeBlindComparison rejects invalid winner', () => {
  assert.throws(() => summarizeBlindComparison([{ winner: 'C' }]), RangeError);
});

test('summarizeBlindComparison rejects invalid criterion value', () => {
  assert.throws(
    () => summarizeBlindComparison([{ winner: 'A', criteria: { relevance: 'maybe' } }]),
    RangeError,
  );
});

// ---------- plugin metadata ----------
test('plugin exports name and inject', () => {
  assert.equal(name, 'geneagent-eval-feedback');
  assert.deepEqual(inject, []);
});

// ---------- local unit wiring (not host verification) ----------
// Minimal double for the two host touchpoints used by apply(): ctx.provide and
// ctx.on('session/event'). Host behaviour itself is asserted by runtimeCheck
// below and by the independent acceptance check.
function createWiringDouble() {
  const services = new Map();
  const listeners = [];
  const double = {
    provide(key, value) {
      services.set(key, value);
      return () => services.delete(key);
    },
    on(event, handler) {
      listeners.push([event, handler]);
      return () => {};
    },
    emitSessionEvent(session, event) {
      for (const [eventName, handler] of listeners) {
        if (eventName === 'session/event') handler(session, event);
      }
    },
    service(key) {
      return services.get(key);
    },
  };
  return double;
}

test('apply publishes the service and reads turn/step from event.data', () => {
  const host = createWiringDouble();
  const service = apply(host);
  assert.equal(host.service(SERVICE_KEY), service, 'apply must publish the service through ctx.provide');

  for (const method of [
    'registerRequest', 'scoreRouge', 'scoreSemantic', 'recordVerification',
    'recordBlindComparison', 'getResult', 'listResults', 'getObservedEvents',
  ]) {
    assert.equal(typeof service[method], 'function', method + ' must be callable');
  }

  host.emitSessionEvent({ id: 'session-a' }, { type: 'step/start', data: { turn: 3, step: 1 } });
  host.emitSessionEvent({ id: 'session-a' }, { type: 'step/end', data: { turn: 3, step: 1 } });
  host.emitSessionEvent({ id: 'session-a' }, { type: 'user/message', data: { content: 'ignored' } });

  const observed = service.getObservedEvents();
  assert.deepEqual(
    observed.map((event) => [event.sessionId, event.type, event.turn, event.step]),
    [
      ['session-a', 'step/start', 3, 1],
      ['session-a', 'step/end', 3, 1],
    ],
    'only step boundaries are recorded, with coordinates from event.data',
  );
  assert.ok(observed.every((event) => typeof event.at === 'number' && Number.isFinite(event.at)));
});

test('service keeps per-gene-set results isolated and does not fabricate scores', () => {
  const host = createWiringDouble();
  const service = apply(host);

  assert.equal(service.registerRequest('gs-a', 'peroxisome protein'), 'gs-a');
  assert.equal(service.registerRequest('gs-b', 'limb morphogenesis'), 'gs-b');
  assert.equal(service.getResult('gs-a'), null, 'registration alone must not create a result');

  const rouge = service.scoreRouge('gs-a', 'peroxisome');
  assert.deepEqual(
    [rouge.rouge1, rouge.rouge2, rouge.rougeL],
    [0.5, 0, 0.5],
    'ROUGE-L is reported as the LCS recall component',
  );

  service.scoreSemantic('gs-b', { gtScore: 0.9, candidateScores: [0.1, 0.2] });
  const a = service.getResult('gs-a');
  const b = service.getResult('gs-b');
  assert.equal(a.percentile, undefined, 'gs-a must not inherit gs-b semantic results');
  assert.equal(b.percentile, 100);
  assert.equal(b.rouge1, undefined, 'gs-b must not inherit gs-a ROUGE results');
  assert.deepEqual(service.listResults().map((row) => row.geneSetId).sort(), ['gs-a', 'gs-b']);

  assert.equal(service.getResult('gs-missing'), null);
  assert.throws(() => service.scoreRouge('gs-missing', 'x'), /unknown geneSetId/);

  const summary = service.summarize();
  assert.deepEqual(summary.geneSets.map((row) => [row.geneSetId, row.hasResult]), [
    ['gs-a', true],
    ['gs-b', true],
  ]);
});

test('service aggregates both human protocols', () => {
  const host = createWiringDouble();
  const service = apply(host);

  const verification = service.recordVerification('gs-human', [
    { label: 'correct' },
    { label: 'partially correct' },
    { label: 'incorrect' },
    { label: 'incorrect' },
  ]);
  assert.deepEqual(verification, {
    total: 4,
    counts: { correct: 1, 'partially correct': 1, incorrect: 2 },
    accuracy: 0.25,
  });

  const blind = service.recordBlindComparison('gs-human', [
    { winner: 'A', criteria: { relevance: 'A', readability: 'B' } },
    { winner: 'tie', criteria: { consistency: 'tie' } },
  ]);
  assert.deepEqual(blind.wins, { A: 1, B: 0, tie: 1 });
  assert.deepEqual(blind.perCriterion.readability, { A: 0, B: 1, tie: 0 });
});

test('results with only human records keep their geneSetId', () => {
  const host = createWiringDouble();
  const service = apply(host);

  // A gene set may collect human review without any metric score. Its row must
  // still be attributable, otherwise listResults() cannot be joined back.
  service.registerRequest('gs-human-only', 'peroxisome protein');
  service.recordVerification('gs-human-only', [{ label: 'correct' }]);
  service.recordBlindComparison('gs-human-only', [{ winner: 'A' }]);
  service.registerRequest('gs-blank', 'limb morphogenesis');
  service.recordVerification('gs-blank', []);

  const rows = service.listResults();
  assert.deepEqual(rows.map((row) => row.geneSetId).sort(), ['gs-blank', 'gs-human-only']);
  const humanOnly = rows.find((row) => row.geneSetId === 'gs-human-only');
  assert.equal(humanOnly.rouge1, undefined, 'no metric may be fabricated without a score');
  assert.equal(humanOnly.verification.accuracy, 1);
  assert.equal(humanOnly.blindComparison.wins.A, 1);
  assert.equal(service.getResult('gs-human-only').geneSetId, 'gs-human-only');
});

// ---------- installed-profile behaviour check ----------
// Called by the CLI with the real DSH context. Uses only real host objects:
// ctx.reflect for the published service and ctx.sessions for a real Session.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', 'geneagentEvalFeedback service must be published');

  const methods = [
    'registerRequest', 'scoreRouge', 'scoreSemantic', 'recordVerification',
    'recordBlindComparison', 'getResult', 'listResults', 'getObservedEvents',
  ];
  for (const method of methods) {
    assert.equal(typeof service[method], 'function', SERVICE_KEY + '.' + method + ' must be callable');
  }

  // ROUGE on a registered reference.
  service.registerRequest('self-perfect', 'peroxisome protein');
  service.registerRequest('self-partial', 'peroxisome protein');
  const perfect = service.scoreRouge('self-perfect', 'peroxisome protein');
  assert.deepEqual([perfect.rouge1, perfect.rouge2, perfect.rougeL], [1, 1, 1]);
  const partial = service.scoreRouge('self-partial', 'peroxisome');
  assert.deepEqual([partial.rouge1, partial.rouge2, partial.rougeL], [0.5, 0, 0.5]);
  const reversed = service.scoreRouge('self-partial', 'protein peroxisome');
  assert.deepEqual([reversed.rouge1, reversed.rouge2, reversed.rougeL], [1, 0, 0.5]);
  const blank = service.scoreRouge('self-partial', '');
  assert.deepEqual([blank.rouge1, blank.rouge2, blank.rougeL], [0, 0, 0]);

  assert.throws(() => service.scoreRouge('self-missing', 'x'), /unknown geneSetId/);
  assert.throws(() => service.registerRequest('', 'x'), TypeError);
  assert.throws(() => service.registerRequest('self-x', ''), TypeError);
  assert.throws(() => service.scoreRouge('self-partial', null), TypeError);

  // Background percentile.
  assert.equal(service.scoreSemantic('self-partial', { gtScore: 0.9, candidateScores: [0.1, 0.2] }).percentile, 100);
  assert.equal(service.scoreSemantic('self-partial', { gtScore: 0.5, candidateScores: [0.6, 0.7] }).percentile, 0);
  assert.equal(service.scoreSemantic('self-partial', { gtScore: 0.5, candidateScores: [0.4, 0.5, 0.6, 0.7] }).percentile, 25);
  assert.throws(() => service.scoreSemantic('self-partial', { gtScore: 0.5, candidateScores: [] }), RangeError);
  assert.throws(() => service.scoreSemantic('self-partial', { gtScore: 0.5, candidateScores: [0.2, '0.3'] }), TypeError);

  // Human protocols.
  const verification = service.recordVerification('self-partial', [
    { label: 'correct' },
    { label: 'partially correct' },
    { label: 'incorrect' },
  ]);
  assert.deepEqual(verification, {
    total: 3,
    counts: { correct: 1, 'partially correct': 1, incorrect: 1 },
    accuracy: 1 / 3,
  });
  assert.deepEqual(service.recordVerification('self-empty', []), {
    total: 0,
    counts: { correct: 0, 'partially correct': 0, incorrect: 0 },
    accuracy: 0,
  });
  assert.throws(() => service.recordVerification('self-partial', [{ label: 'mostly right' }]), RangeError);

  const blind = service.recordBlindComparison('self-partial', [
    { winner: 'A', criteria: { relevance: 'A', readability: 'B', consistency: 'tie', comprehensiveness: 'A' } },
    { winner: 'B', criteria: { relevance: 'B', readability: 'A' } },
    { winner: 'tie', criteria: { consistency: 'A' } },
  ]);
  assert.equal(blind.total, 3);
  assert.deepEqual(blind.wins, { A: 1, B: 1, tie: 1 });
  assert.deepEqual(blind.perCriterion.relevance, { A: 1, B: 1, tie: 0 });
  assert.deepEqual(blind.perCriterion.consistency, { A: 1, B: 0, tie: 1 });
  assert.throws(() => service.recordBlindComparison('self-partial', [{ winner: 'C' }]), RangeError);

  // Merged read-back.
  const merged = service.getResult('self-partial');
  assert.equal(merged.rouge1, 0);
  assert.equal(merged.percentile, 25);
  assert.equal(merged.verification.accuracy, 1 / 3);
  assert.equal(merged.blindComparison.wins.A, 1);
  assert.equal(service.getResult('self-missing'), null);
  assert.deepEqual(
    service.listResults().map((row) => row.geneSetId).sort(),
    ['self-empty', 'self-partial', 'self-perfect'],
  );

  // Real Session observation: the plugin must record the host coordinates.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0);
  const before = service.getObservedEvents().filter((event) => event.sessionId === session.id).length;
  assert.equal(before, 0, 'a fresh real Session starts with no observed events');
  session.append('step/start', { turn: 7, step: 2 });
  session.append('step/end', { turn: 7, step: 2 });
  const observed = service.getObservedEvents().filter((event) => event.sessionId === session.id);
  assert.deepEqual(
    observed.map((event) => [event.type, event.turn, event.step]),
    [
      ['step/start', 7, 2],
      ['step/end', 7, 2],
    ],
  );
  assert.ok(observed.every((event) => typeof event.at === 'number' && Number.isFinite(event.at)));
}
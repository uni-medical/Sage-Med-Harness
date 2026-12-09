// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGeneList,
  buildCriticPrompt,
  parseCriticResponse,
  validateRevision,
  computeHitRatio,
  computeCumulativeHitRatio,
  createLedger,
  renderEvaluationFeedback,
  apply,
  name,
  inject,
} from './index.mjs';

const FEEDBACK_CONTEXT = 'biodiscovery-critic-eval:feedback';

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('parseGeneList handles numbered and bare lists', () => {
  const a = parseGeneList('1. MAPK1, 2. NFKB1, 3. PTPN2');
  assert.deepEqual(a.genes, ['MAPK1', 'NFKB1', 'PTPN2']);
  assert.deepEqual(a.invalid, []);
  assert.deepEqual(a.duplicates, []);
  const b = parseGeneList('mapk1, NFKB1');
  assert.deepEqual(b.genes, ['MAPK1', 'NFKB1']);
});

test('parseGeneList flags duplicates and invalid tokens', () => {
  const r = parseGeneList('1. MAPK1, 2. MAPK1, 3. bad gene!, 4. C10orf71');
  assert.deepEqual(r.genes, ['MAPK1', 'C10ORF71']);
  assert.deepEqual(r.duplicates, ['MAPK1']);
  assert.equal(r.invalid.length, 1);
});

test('parseGeneList rejects non-string input', () => {
  assert.throws(() => parseGeneList(null), TypeError);
  assert.throws(() => parseGeneList(42), TypeError);
});

test('buildCriticPrompt includes required sections and constraints', () => {
  const p = buildCriticPrompt({
    researchProblem: 'identify genes regulating IFNG',
    batchSize: 3,
    testedGenes: ['A1BG'],
    hitGenes: ['MAPK1'],
    candidateBatch: ['NFKB1', 'PTPN2', 'FOXO1'],
  });
  assert.ok(p.includes('1. Critique:'));
  assert.ok(p.includes('2. Updated Solution:'));
  assert.ok(p.includes('3 genes'));
  assert.ok(p.includes('A1BG'));
  assert.ok(p.includes('MAPK1'));
  assert.ok(p.includes('Please do not critique/make a lot of changes'));
});

test('buildCriticPrompt rejects missing problem or bad batch size', () => {
  assert.throws(() => buildCriticPrompt({ batchSize: 3 }), TypeError);
  assert.throws(() => buildCriticPrompt({ researchProblem: 'x', batchSize: 0 }), TypeError);
  assert.throws(() => buildCriticPrompt({ researchProblem: 'x', batchSize: 1.5 }), TypeError);
});

test('parseCriticResponse extracts critique and genes', () => {
  const text = '1. Critique: too narrow.\n2. Updated Solution: 1. NFKB1, 2. MAPK1';
  const r = parseCriticResponse(text);
  assert.equal(r.critique, 'too narrow.');
  assert.deepEqual(r.genes, ['NFKB1', 'MAPK1']);
});

test('parseCriticResponse rejects malformed responses', () => {
  assert.throws(() => parseCriticResponse('just some text'), /missing/);
  assert.throws(() => parseCriticResponse(''), TypeError);
});

test('validateRevision accepts a clean full-size revision', () => {
  const r = validateRevision({ genes: ['NFKB1', 'MAPK1'], batchSize: 2, testedGenes: ['A1BG'], candidateBatch: ['NFKB1', 'PTPN2'] });
  assert.equal(r.accepted, true);
  assert.deepEqual(r.genes, ['NFKB1', 'MAPK1']);
  assert.equal(r.changedCount, 1);
});

test('validateRevision rejects tested genes, duplicates and size mismatch', () => {
  const r = validateRevision({ genes: ['A1BG', 'A1BG', 'MAPK1'], batchSize: 3, testedGenes: ['A1BG'] });
  assert.equal(r.accepted, false);
  assert.ok(r.reasons.some((x) => x.startsWith('already_tested')));
  assert.ok(r.reasons.some((x) => x.startsWith('duplicate')));
  assert.ok(r.reasons.some((x) => x.startsWith('size_mismatch')));
});

test('validateRevision reports a duplicate even when the gene was already tested', () => {
  // The first occurrence is the already-tested one; the repeat is a duplicate.
  const r = validateRevision({ genes: ['BDAG1', 'BDAG1', 'BDAG9'], batchSize: 3, testedGenes: ['BDAG1'] });
  assert.deepEqual(r.reasons, ['already_tested:BDAG1', 'duplicate:BDAG1', 'size_mismatch:1/3']);
  assert.deepEqual(r.genes, ['BDAG9']);
});

test('computeHitRatio counts scores strictly above threshold', () => {
  const r = computeHitRatio({
    scores: [
      { gene: 'MAPK1', score: 0.5 },
      { gene: 'NFKB1', score: 0.1 },
      { gene: 'PTPN2', score: 0.1 },
    ],
    threshold: 0.1,
    trueHitCount: 4,
  });
  assert.deepEqual(r.hits, ['MAPK1']);
  assert.equal(r.hitCount, 1);
  assert.equal(r.hitRatio, 0.25);
});

test('computeHitRatio rejects bad input', () => {
  assert.throws(() => computeHitRatio({ scores: 'x', threshold: 0 }), TypeError);
  assert.throws(() => computeHitRatio({ scores: [], threshold: 'x' }), TypeError);
});

test('computeCumulativeHitRatio unions hits across rounds', () => {
  const r = computeCumulativeHitRatio({
    rounds: [
      { round: 0, scores: [{ gene: 'MAPK1', score: 0.5 }, { gene: 'NFKB1', score: 0.0 }] },
      { round: 1, scores: [{ gene: 'MAPK1', score: 0.5 }, { gene: 'PTPN2', score: 0.9 }] },
    ],
    threshold: 0.1,
    trueHitCount: 4,
  });
  assert.deepEqual(r.cumulativeHits.sort(), ['MAPK1', 'PTPN2']);
  assert.equal(r.cumulativeCount, 2);
  assert.equal(r.cumulativeHitRatio, 0.5);
  assert.equal(r.perRound.length, 2);
});

test('createLedger records batches, scores and revisions', () => {
  const l = createLedger({ threshold: 0.1, trueHitCount: 2 });
  l.recordBatch({ round: 0, genes: ['MAPK1', 'NFKB1'] });
  l.recordRevision({ round: 0, accepted: true, changedCount: 1 });
  l.recordScores({ round: 0, scores: [{ gene: 'MAPK1', score: 0.5 }, { gene: 'NFKB1', score: 0.0 }] });
  const s = l.snapshot();
  assert.equal(s.testedCount, 2);
  assert.equal(s.hitCount, 1);
  assert.equal(s.revisions.length, 1);
  assert.equal(s.cumulative.cumulativeHitRatio, 0.5);
});

test('createLedger rejects unknown round and bad input', () => {
  const l = createLedger({ threshold: 0 });
  assert.throws(() => l.recordScores({ round: 5, scores: [] }), /unknown round/);
  assert.throws(() => l.recordBatch({ round: -1, genes: [] }), TypeError);
});

test('renderEvaluationFeedback invents nothing for an empty ledger', () => {
  const l = createLedger({ threshold: 0 });
  assert.equal(renderEvaluationFeedback(l.snapshot()), '');
  assert.equal(renderEvaluationFeedback({}), '');
});

test('renderEvaluationFeedback surfaces hits and reads scores above the threshold', () => {
  const l = createLedger({ threshold: 0.1, trueHitCount: 4 });
  l.recordBatch({ round: 0, genes: ['MAPK1', 'NFKB1'] });
  l.recordScores({ round: 0, scores: [{ gene: 'MAPK1', score: 0.5 }, { gene: 'NFKB1', score: 0.1 }] });
  const text = renderEvaluationFeedback(l.snapshot());
  assert.ok(text.includes('MAPK1'));
  assert.ok(text.includes('distinct hits: 1'));
  assert.ok(text.includes('Distinct hit genes so far: MAPK1'));
  assert.ok(text.includes('0.25'));
  assert.ok(!text.includes('already_tested'));
});

test('renderEvaluationFeedback carries the rejected revision reasons', () => {
  const l = createLedger({ threshold: 0 });
  l.recordBatch({ round: 0, genes: ['MAPK1'] });
  l.recordRevision({ round: 0, accepted: false, changedCount: 1, reasons: ['already_tested:MAPK1', 'size_mismatch:1/2'] });
  const text = renderEvaluationFeedback(l.snapshot());
  assert.ok(text.includes('already_tested:MAPK1'));
  assert.ok(text.includes('fallback'));
  assert.ok(text.includes('rejected'));
});

test('renderEvaluationFeedback does not describe an accepted revision as rejected', () => {
  const l = createLedger({ threshold: 0 });
  l.recordBatch({ round: 0, genes: ['MAPK1'] });
  l.recordRevision({ round: 0, accepted: true, changedCount: 0 });
  const text = renderEvaluationFeedback(l.snapshot());
  assert.ok(text.includes('accepted'));
  assert.ok(!text.includes('rejected'));
  assert.ok(!text.includes('already_tested'));
});

/**
 * Native contract check: real DSH services and real sessions only.
 * The host does not pass a role, so role is accepted but not required.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  const service = ctx.reflect.get('biodiscoveryCriticEval');
  assert.ok(service && typeof service === 'object', 'biodiscoveryCriticEval service must be provided');
  assert.equal(ctx.reflect.get('biodiscoveryCriticEval'), service, 'service lookup must be stable');

  const cwd = process.cwd();
  const s1 = ctx.sessions.create(undefined, { meta: { cwd } });
  const s2 = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(s1 && typeof s1.id === 'string' && s1.id.length > 0, 'real session created');
  assert.notEqual(s1.id, s2.id);

  const empty = service.snapshot(s1);
  assert.equal(empty.testedCount, 0);
  assert.equal(empty.hitCount, 0);
  assert.equal(empty.rounds.length, 0);
  assert.equal(empty.threshold, 0);

  service.recordBatch(s1, { round: 0, genes: ['MAPK1', 'NFKB1', 'PTPN2'], source: 'main' });
  const stored = service.recordScores(s1, {
    round: 0,
    scores: [
      { gene: 'MAPK1', score: 0.5 },
      { gene: 'NFKB1', score: 0.0 },
      { gene: 'PTPN2', score: 0.2 },
    ],
  });
  assert.equal(stored, 3);

  const after = service.snapshot(s1);
  assert.equal(after.testedCount, 3);
  assert.equal(after.hitCount, 2);
  assert.deepEqual([...after.cumulative.cumulativeHits].sort(), ['MAPK1', 'PTPN2']);
  assert.equal(after.cumulative.cumulativeCount, 2);
  assert.equal(after.rounds[0].scored, 3);

  const verdict = service.validateRevision({ genes: ['MAPK1'], batchSize: 2, testedGenes: ['MAPK1'] });
  assert.equal(verdict.accepted, false);
  assert.ok(verdict.reasons.includes('already_tested:MAPK1'));
  service.recordRevision(s1, { round: 0, accepted: false, changedCount: verdict.changedCount, reasons: verdict.reasons });
  assert.equal(service.snapshot(s1).revisions.length, 1);

  const feedback = service.renderFeedback(s1);
  assert.ok(feedback.includes('MAPK1'), 'hit feedback must name the observed hit');
  assert.ok(feedback.includes('already_tested:MAPK1'), 'rejection reasons must be present in the feedback');
  assert.equal(service.renderFeedback(s2), '', 'a session without observations gets no fabricated feedback');
  assert.equal(service.snapshot(s2).hitCount, 0, 'ledgers must not leak between sessions');

  const prompt = ctx.reflect.get('systemPrompt');
  assert.ok(prompt && typeof prompt.assemble === 'function', 'the real systemPrompt service is required');
  const assembly = await prompt.assemble({});
  const contribution = assembly.contexts.find((entry) => entry.name === FEEDBACK_CONTEXT);
  assert.ok(contribution, 'the model-visible feedback context must be registered');
  assert.equal(contribution.text, '', 'an agentless assembly must not fabricate session feedback');

  assert.throws(() => service.recordScores(s1, { round: 9, scores: [] }), /unknown round/);
  assert.throws(() => service.buildCriticPrompt({ batchSize: 2 }), /problem/i);
  return { ok: true, entryId: entryId ?? null, role: role ?? null };
}
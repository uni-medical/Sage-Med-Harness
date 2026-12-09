// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scorePredictions, evaluateStages, chapterRecallAtK, findRetrievalBottlenecks,
  buildCandidateSet, sweepNegativeCount, contextRichnessAblation, compareDecodingModes,
  createEventCollector, apply, name, inject,
} from './index.mjs';

test('scorePredictions basic micro/macro', () => {
  const r = scorePredictions([
    { gold: ['A', 'B'], pred: ['A'] },
    { gold: ['C'], pred: ['C', 'D'] },
  ]);
  // tp=2, fp=1, fn=1 -> microP=2/3, microR=2/3, microF1=2/3
  assert.ok(Math.abs(r.microF1 - 2 / 3) < 1e-9);
  assert.ok(Math.abs(r.microPrecision - 2 / 3) < 1e-9);
  assert.ok(Math.abs(r.microRecall - 2 / 3) < 1e-9);
  assert.equal(r.emr, 0);
});

test('scorePredictions exact match', () => {
  const r = scorePredictions([{ gold: ['X'], pred: ['X'] }]);
  assert.equal(r.emr, 1);
  assert.equal(r.microF1, 1);
});

test('scorePredictions empty', () => {
  const r = scorePredictions([]);
  assert.equal(r.microF1, 0);
  assert.equal(r.emr, 0);
});

test('scorePredictions rejects non-array', () => {
  assert.throws(() => scorePredictions('x'), TypeError);
  assert.throws(() => scorePredictions([{ gold: 'x', pred: [] }]), TypeError);
});

test('evaluateStages computes gains', () => {
  const out = evaluateStages([
    { name: 's1', records: [{ gold: ['A'], pred: [] }] },
    { name: 's2', records: [{ gold: ['A'], pred: ['A'] }] },
  ]);
  assert.equal(out[0].microF1Gain, null);
  assert.equal(out[1].microF1Gain, 1);
});

test('chapterRecallAtK', () => {
  const r = chapterRecallAtK([
    { chapter: 'J', retrieved: ['a', 'b', 'c'], relevant: ['a', 'z'] },
  ], 2);
  assert.equal(r.J, 0.5);
});

test('chapterRecallAtK rejects bad k', () => {
  assert.throws(() => chapterRecallAtK([], -1), TypeError);
});

test('findRetrievalBottlenecks', () => {
  const out = findRetrievalBottlenecks({ J: 0.9, C: 0.2 }, { J: 0.9, C: 0.8 }, 0.1);
  assert.equal(out.length, 1);
  assert.equal(out[0].chapter, 'C');
});

test('buildCandidateSet dedupes and caps', () => {
  const c = buildCandidateSet(['A'], ['B', 'A', 'C', 'D'], 2);
  assert.deepEqual(c.positives, ['A']);
  assert.deepEqual(c.negatives, ['B', 'C']);
  assert.equal(c.size, 3);
});

test('buildCandidateSet rejects bad input', () => {
  assert.throws(() => buildCandidateSet('x', [], 1), TypeError);
});

test('buildCandidateSet K=0 yields no negatives', () => {
  const c = buildCandidateSet(['P1', 'P2'], ['N1', 'N2'], 0);
  assert.deepEqual(c.negatives, []);
  assert.equal(c.size, 2);
  assert.deepEqual(buildCandidateSet([], ['N1'], 3).positives, []);
  assert.equal(buildCandidateSet([], ['N1'], 3).size, 0);
});

test('buildCandidateSet caps negatives at K*|P|', () => {
  const c = buildCandidateSet(['P1', 'P2'], ['N1', 'N2', 'N3', 'N4', 'N5'], 2);
  assert.deepEqual(c.negatives, ['N1', 'N2', 'N3', 'N4']);
  assert.equal(c.size, 6);
});

test('sweepNegativeCount', () => {
  const out = sweepNegativeCount(['A'], ['B', 'C', 'D'], (cand) => cand.positives, [0, 1, 2]);
  assert.equal(out.length, 3);
  assert.equal(out[0].microF1, 1);
  assert.ok(out[2].candidateSize >= out[1].candidateSize);
});

test('contextRichnessAblation', () => {
  const out = contextRichnessAblation([
    { level: 'code', records: [{ gold: ['A'], pred: [] }] },
    { level: 'desc', records: [{ gold: ['A'], pred: ['A'] }] },
  ]);
  assert.equal(out[0].microF1, 0);
  assert.equal(out[1].microF1, 1);
});

test('compareDecodingModes', () => {
  const r = compareDecodingModes(
    [{ gold: ['A'], pred: ['A'] }],
    [{ gold: ['A'], pred: [] }],
  );
  assert.equal(r.microF1Delta, 1);
});

test('createEventCollector', () => {
  const c = createEventCollector();
  c.record('s1', ['A'], ['A']);
  const snap = c.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].name, 's1');
  c.reset();
  assert.equal(c.snapshot().length, 0);
});

test('plugin exports', () => {
  assert.equal(name, 'clh-eval-feedback');
  assert.deepEqual(inject, ['systemPrompt']);
});

export async function runtimeCheck(ctx, assert) {
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0, stage: 'evidence', gold: ['A', 'B'], pred: ['A'] });
  await new Promise((r) => setTimeout(r, 50));
  const svc = ctx.get ? ctx.get('clh-eval:service') : null;
  assert.ok(svc, 'service must be provided');
  const snap = svc.snapshot();
  assert.ok(snap.length >= 1, 'collector must capture step/end event');
  const m = svc.scorePredictions([{ gold: ['A'], pred: [] }]);
  assert.equal(m.microF1, 0);
  assert.throws(() => svc.scorePredictions('bad'), TypeError);
  const prompt = await ctx.systemPrompt.assemble({});
  const texts = (prompt.sections || []).map((s) => s.text).join('\n');
  assert.ok(texts.includes('clh-eval'), 'prompt section must appear');
}

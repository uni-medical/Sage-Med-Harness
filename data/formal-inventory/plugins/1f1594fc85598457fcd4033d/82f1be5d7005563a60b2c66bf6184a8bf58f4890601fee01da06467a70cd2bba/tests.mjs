// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeWeights,
  computeTotalScore,
  selectBest,
  evaluateConsensus,
  summarizeRound,
  apply,
} from './index.mjs';

test('normalizeWeights: default weights sum to 1', () => {
  const r = normalizeWeights();
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.sum - 1) < 1e-9);
});

test('normalizeWeights: rejects negative and non-finite', () => {
  assert.equal(normalizeWeights({ phiL: -1, phiK: 1, phiC: 1 }).ok, false);
  assert.equal(normalizeWeights({ phiL: NaN, phiK: 1, phiC: 1 }).ok, false);
  assert.equal(normalizeWeights({ phiL: 0, phiK: 0, phiC: 0 }).ok, false);
});

test('computeTotalScore: weighted average with normalization', () => {
  const r = computeTotalScore({ phiL: 1, phiK: 0, phiC: 0 }, { phiL: 2, phiK: 1, phiC: 1 });
  assert.equal(r.ok, true);
  assert.ok(Math.abs(r.total - 0.5) < 1e-9);
});

test('computeTotalScore: clamps out-of-range scores', () => {
  const r = computeTotalScore({ phiL: 5, phiK: -3, phiC: 0.5 }, { phiL: 1, phiK: 1, phiC: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.parts.phiL, 1);
  assert.equal(r.parts.phiK, 0);
  assert.ok(Math.abs(r.total - 0.5) < 1e-9);
});

test('computeTotalScore: rejects non-numeric score', () => {
  assert.equal(computeTotalScore({ phiL: 'x', phiK: 0, phiC: 0 }).ok, false);
});

test('selectBest: picks highest total, stable on ties', () => {
  const r = selectBest(
    [
      { id: 'a', scores: { phiL: 0.2, phiK: 0.2, phiC: 0.2 } },
      { id: 'b', scores: { phiL: 0.9, phiK: 0.9, phiC: 0.9 } },
      { id: 'c', scores: { phiL: 0.9, phiK: 0.9, phiC: 0.9 } },
    ],
    { phiL: 1, phiK: 1, phiC: 1 },
  );
  assert.equal(r.ok, true);
  assert.equal(r.bestId, 'b');
});

test('selectBest: rejects empty and malformed candidates', () => {
  assert.equal(selectBest([], {}).ok, false);
  assert.equal(selectBest([{ scores: {} }], {}).ok, false);
});

test('evaluateConsensus: strict majority required', () => {
  const two = evaluateConsensus([
    { reviewer: 'r1', decision: 'endorse' },
    { reviewer: 'r2', decision: 'reject' },
  ]);
  assert.equal(two.ok, true);
  assert.equal(two.consensus, false);
  const three = evaluateConsensus([
    { reviewer: 'r1', decision: 'endorse' },
    { reviewer: 'r2', decision: 'endorse' },
    { reviewer: 'r3', decision: 'reject' },
  ]);
  assert.equal(three.consensus, true);
  assert.equal(three.threshold, 2);
});

test('evaluateConsensus: rejects duplicate reviewer and bad decision', () => {
  assert.equal(
    evaluateConsensus([
      { reviewer: 'r1', decision: 'endorse' },
      { reviewer: 'r1', decision: 'reject' },
    ]).ok,
    false,
  );
  assert.equal(evaluateConsensus([{ reviewer: 'r1', decision: 'maybe' }]).ok, false);
  assert.equal(evaluateConsensus([]).ok, false);
});

test('summarizeRound: collects suggestions and marks exhaustion', () => {
  const s = summarizeRound(
    [
      { reviewer: 'r1', decision: 'reject', suggestion: 'add grade' },
      { reviewer: 'r2', decision: 'reject', suggestion: 'cite evidence' },
    ],
    2,
    2,
  );
  assert.equal(s.ok, true);
  assert.equal(s.consensus, false);
  assert.equal(s.exhausted, true);
  assert.equal(s.nextRound, null);
  assert.equal(s.suggestions.length, 2);
});

test('apply: service records candidates, selects best, reaches consensus', () => {
  const provided = {};
  const ctx = { provide: (k, v) => (provided[k] = v), on: () => {} };
  const svc = apply(ctx, { weights: { phiL: 1, phiK: 1, phiC: 1 }, maxRounds: 3 });
  assert.equal(provided.wsiAgentsVerificationFeedback, svc);
  assert.equal(svc.addCandidate({ id: 'a', text: 'A', scores: { phiL: 0.1, phiK: 0.1, phiC: 0.1 } }).ok, true);
  assert.equal(svc.addCandidate({ id: 'b', text: 'B', scores: { phiL: 0.9, phiK: 0.8, phiC: 0.7 } }).ok, true);
  assert.equal(svc.addCandidate({ id: 'b', scores: { phiL: 0.5, phiK: 0.5, phiC: 0.5 } }).ok, false);
  const best = svc.selectBest();
  assert.equal(best.bestId, 'b');
  const r = svc.submitVotes([
    { reviewer: 'r1', decision: 'endorse' },
    { reviewer: 'r2', decision: 'endorse' },
    { reviewer: 'r3', decision: 'reject', suggestion: 'tighten' },
  ]);
  assert.equal(r.consensus, true);
  assert.equal(svc.consensusReached, true);
  assert.equal(svc.finalSummary.bestId, 'b');
  assert.equal(svc.finalSummary.text, 'B');
  assert.equal(svc.submitVotes([{ reviewer: 'r4', decision: 'endorse' }]).ok, false);
});

test('apply: rejects invalid weights at construction', () => {
  const ctx = { provide: () => {}, on: () => {} };
  assert.throws(() => apply(ctx, { weights: { phiL: -1, phiK: 1, phiC: 1 } }));
});

test('apply: ingests candidates from the real SessionEvent data field', () => {
  const listeners = {};
  const provided = {};
  const contexts = [];
  const ctx = {
    provide: (k, v) => (provided[k] = v),
    on: (event, listener) => (listeners[event] = listener),
    systemPrompt: { context: (descriptor) => contexts.push(descriptor) },
  };
  const svc = apply(ctx, { maxRounds: 3 });
  assert.equal(contexts.length, 1, 'plugin registers one model-visible feedback context');

  listeners['session/event']({}, { type: 'step/start', data: { turn: 0, step: 0 } });
  listeners['session/event']({}, {
    type: 'step/end',
    data: { turn: 0, step: 0, wsiCandidate: { id: 'evt', text: 'E', scores: { phiL: 0.4, phiK: 0.5, phiC: 0.6 } } },
  });
  assert.equal(svc.report().candidateCount, 1);
  assert.equal(svc.report().events.sessionEvents, 2);

  // A legacy `payload` field is not a real DSH SessionEvent field.
  listeners['session/event']({}, {
    type: 'step/end',
    payload: { wsiCandidate: { id: 'wrong-field', scores: { phiL: 0, phiK: 0, phiC: 0 } } },
  });
  assert.equal(svc.report().candidateCount, 1);

  listeners['session/event']({}, {
    type: 'step/end',
    data: { turn: 0, step: 1, wsiCandidate: { id: 'bad', scores: { phiL: 'x', phiK: 0, phiC: 0 } } },
  });
  assert.equal(svc.report().candidateCount, 1);
  assert.equal(svc.report().failures.at(-1).kind, 'invalid-scores');
  assert.match(svc.report().failures.at(-1).detail, /bad/);
});

test('apply: open-round suggestions become model-visible context and clear on terminal verdicts', () => {
  const provided = {};
  const contexts = [];
  const ctx = {
    provide: (k, v) => (provided[k] = v),
    on: () => {},
    systemPrompt: { context: (descriptor) => contexts.push(descriptor) },
  };
  const svc = apply(ctx, { maxRounds: 4 });
  const descriptor = contexts[0];
  assert.equal(descriptor.name, 'wsi-agents:verification-feedback');
  assert.equal(descriptor.interpolate, false);
  assert.equal(descriptor.text(), '', 'no feedback before a review round');

  svc.addCandidate({ id: 'a', text: 'A', scores: { phiL: 0.9, phiK: 0.8, phiC: 0.7 } });
  svc.selectBest();
  const round = svc.submitVotes([
    { reviewer: 'r1', decision: 'reject', suggestion: '补充免疫组化证据' },
    { reviewer: 'r2', decision: 'endorse' },
  ]);
  assert.equal(round.consensus, false);
  const visible = descriptor.text();
  assert.match(visible, /补充免疫组化证据/);
  assert.match(visible, /r1/);

  svc.submitVotes([
    { reviewer: 'r1', decision: 'endorse' },
    { reviewer: 'r2', decision: 'endorse' },
  ]);
  assert.equal(svc.consensusReached, true);
  assert.equal(descriptor.text(), '', 'frozen verdict stops injecting revision feedback');
});

export async function runtimeCheck(ctx, assert) {
  const svc =
    ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get('wsiAgentsVerificationFeedback')
      : ctx.wsiAgentsVerificationFeedback;
  assert.ok(svc, 'service must be provided on real ctx');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'real session created');
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', {
    turn: 0,
    step: 0,
    wsiCandidate: { id: 'cand-1', text: 'first', scores: { phiL: 0.2, phiK: 0.2, phiC: 0.2 } },
  });
  session.append('step/start', { turn: 0, step: 1 });
  session.append('step/end', {
    turn: 0,
    step: 1,
    wsiCandidate: { id: 'cand-2', text: 'second', scores: { phiL: 0.9, phiK: 0.9, phiC: 0.9 } },
  });

  const report = svc.report();
  assert.ok(report.events.sessionEvents >= 5, 'session events observed');
  assert.equal(report.candidateCount, 2, 'candidates ingested from real events (event.data)');

  const best = svc.selectBest();
  assert.equal(best.ok, true);
  assert.equal(best.bestId, 'cand-2');

  const bad = svc.addCandidate({ id: 'cand-3', scores: { phiL: 'nope', phiK: 0, phiC: 0 } });
  assert.equal(bad.ok, false, 'invalid scores rejected');

  const r = svc.submitVotes([
    { reviewer: 'a', decision: 'endorse' },
    { reviewer: 'b', decision: 'endorse' },
    { reviewer: 'c', decision: 'reject', suggestion: 'x' },
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.consensus, true);
  assert.equal(svc.consensusReached, true);
  assert.equal(svc.finalSummary.bestId, 'cand-2');
  assert.equal(svc.finalSummary.text, 'second');

  const dup = svc.submitVotes([{ reviewer: 'a', decision: 'endorse' }]);
  assert.equal(dup.ok, false, 'post-consensus votes rejected');
}
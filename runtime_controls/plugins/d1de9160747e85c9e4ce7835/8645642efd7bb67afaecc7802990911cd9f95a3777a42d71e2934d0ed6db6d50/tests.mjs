// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDiscordance,
  decideUpdate,
  runDiscussionRound,
  ablationSweep,
  summarizeEvents,
  apply,
  name,
  inject,
  __internal,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'triage-eval-feedback');
  assert.deepEqual(inject, []);
  assert.equal(__internal.SERVICE_KEY, 'triageEvalFeedback');
});

test('computeDiscordance: perfect predictions', () => {
  const r = computeDiscordance([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]);
  assert.equal(r.total, 5);
  assert.equal(r.misclassified, 0);
  assert.equal(r.totalDiscordance, 0);
  assert.equal(r.undertriageRate, 0);
  assert.equal(r.overtriageRate, 0);
  assert.equal(r.significantUndertriageRate, 0);
  assert.equal(r.significantOvertriageRate, 0);
});

test('computeDiscordance: undertriage vs overtriage direction', () => {
  // prediction 4 vs truth 2 -> undertriage (less urgent)
  // prediction 1 vs truth 3 -> overtriage (more urgent)
  const r = computeDiscordance([4, 1], [2, 3]);
  assert.equal(r.misclassified, 2);
  assert.equal(r.undertriageCount, 1);
  assert.equal(r.overtriageCount, 1);
  assert.equal(r.totalDiscordance, 1);
});

test('computeDiscordance: significant undertriage requires truth in {1,2} and pred in {3,4,5}', () => {
  const r = computeDiscordance([3, 5, 4], [1, 2, 3]);
  assert.equal(r.significantUndertriageCount, 2);
  assert.equal(r.significantUndertriageRate, 2 / 3);
});

test('computeDiscordance: significant overtriage requires truth in {2,3,4} and pred 1', () => {
  const r = computeDiscordance([1, 1, 1], [2, 3, 5]);
  assert.equal(r.significantOvertriageCount, 2);
  assert.equal(r.significantOvertriageRate, 2 / 3);
});

test('computeDiscordance: empty input yields null rates', () => {
  const r = computeDiscordance([], []);
  assert.equal(r.total, 0);
  assert.equal(r.totalDiscordance, null);
  assert.equal(r.undertriageRate, null);
});

test('computeDiscordance: rejects out-of-range labels', () => {
  assert.throws(() => computeDiscordance([0], [1]), TypeError);
  assert.throws(() => computeDiscordance([6], [1]), TypeError);
  assert.throws(() => computeDiscordance([1.5], [1]), TypeError);
});

test('computeDiscordance: rejects length mismatch', () => {
  assert.throws(() => computeDiscordance([1], [1, 2]), TypeError);
});

test('decideUpdate: adopts when peer confidence strictly higher and reason passes', () => {
  const d = decideUpdate({ ownLabel: 3, ownConfidence: 0.6, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.8 });
  assert.equal(d.adopt, true);
  assert.equal(d.label, 2);
  assert.equal(d.confidence, 0.9);
});

test('decideUpdate: keeps own when confidence tie', () => {
  const d = decideUpdate({ ownLabel: 3, ownConfidence: 0.8, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.8, peerReasonQuality: 0.9 });
  assert.equal(d.adopt, false);
  assert.equal(d.label, 3);
});

test('decideUpdate: keeps own when peer reason quality below gate', () => {
  const d = decideUpdate({ ownLabel: 3, ownConfidence: 0.5, ownReasonQuality: 0.7, peerLabel: 2, peerConfidence: 0.95, peerReasonQuality: 0.2, minReasonQuality: 0.5 });
  assert.equal(d.adopt, false);
  assert.equal(d.reasonAccepted, false);
});

test('decideUpdate: rejects invalid confidence', () => {
  assert.throws(() => decideUpdate({ ownLabel: 3, ownConfidence: 1.5, ownReasonQuality: 0.5, peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.9 }), TypeError);
});

test('runDiscussionRound: deterministic adoption of highest admissible peer', () => {
  const states = [
    { id: 'a', label: 3, confidence: 0.5, reasonQuality: 0.8 },
    { id: 'b', label: 2, confidence: 0.9, reasonQuality: 0.9 },
    { id: 'c', label: 4, confidence: 0.7, reasonQuality: 0.9 },
  ];
  const { states: next, decisions } = runDiscussionRound(states);
  const a = next.find((s) => s.id === 'a');
  assert.equal(a.label, 2);
  assert.equal(a.confidence, 0.9);
  const b = next.find((s) => s.id === 'b');
  assert.equal(b.label, 2);
  const c = next.find((s) => s.id === 'c');
  assert.equal(c.label, 2);
  assert.equal(decisions.length, 3);
});

test('runDiscussionRound: rejects duplicate ids', () => {
  assert.throws(() => runDiscussionRound([
    { id: 'a', label: 1, confidence: 0.5, reasonQuality: 0.5 },
    { id: 'a', label: 2, confidence: 0.5, reasonQuality: 0.5 },
  ]), TypeError);
});

test('ablationSweep: picks lowest discordance config', () => {
  const truths = [1, 2, 3, 4, 5];
  const configs = [
    { name: 'two-agent', agentCount: 2, predictions: [1, 2, 3, 4, 4] },
    { name: 'four-agent', agentCount: 4, predictions: [1, 2, 3, 4, 5] },
    { name: 'six-agent', agentCount: 6, predictions: [1, 2, 3, 4, 5] },
  ];
  const { best, results } = ablationSweep(configs, truths);
  assert.equal(results.length, 3);
  assert.equal(best.name, 'four-agent');
  assert.equal(best.metrics.totalDiscordance, 0);
});

test('ablationSweep: rejects empty configs', () => {
  assert.throws(() => ablationSweep([], [1]), TypeError);
});

test('summarizeEvents: counts and elapsed', () => {
  const s = summarizeEvents([
    { type: 'turn/start', ts: 100 },
    { type: 'turn/end', ts: 250 },
    { type: 'turn/start', ts: 300 },
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.counts['turn/start'], 2);
  assert.equal(s.counts['turn/end'], 1);
  assert.equal(s.elapsedMs, 200);
});

test('apply: registers service and records session events', () => {
  const handlers = [];
  const provided = {};
  const fakeCtx = {
    on(evt, fn) { if (evt === 'session/event') handlers.push(fn); },
    provide(key, svc) { provided[key] = svc; },
  };
  const svc = apply(fakeCtx, { minReasonQuality: 0.6 });
  assert.ok(provided.triageEvalFeedback);
  assert.equal(provided.triageEvalFeedback, svc);
  assert.equal(handlers.length, 1);
  handlers[0]({ id: 's1' }, { type: 'turn/start', ts: 10 });
  handlers[0]({ id: 's1' }, { type: 'turn/end', ts: 20 });
  const summary = svc.getSummary();
  assert.equal(summary.total, 2);
  assert.equal(summary.counts['turn/start'], 1);
  assert.equal(summary.elapsedMs, 10);
  assert.equal(svc.getConfig().minReasonQuality, 0.6);
});

test('apply: rejects invalid minReasonQuality', () => {
  assert.throws(() => apply({ on() {}, provide() {} }, { minReasonQuality: 2 }), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtimeCheck: ctx is required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'runtimeCheck: ctx.sessions.create must exist');

  const service = ctx.triageEvalFeedback;
  assert.ok(service, 'runtimeCheck: triageEvalFeedback service must be provided');
  assert.equal(typeof service.computeDiscordance, 'function');
  assert.equal(typeof service.decideUpdate, 'function');
  assert.equal(typeof service.runDiscussionRound, 'function');
  assert.equal(typeof service.ablationSweep, 'function');
  assert.equal(typeof service.getSummary, 'function');

  // Pure logic sanity inside real profile.
  const metrics = service.computeDiscordance([4, 1, 3], [2, 3, 3]);
  assert.equal(metrics.total, 3);
  assert.equal(metrics.misclassified, 2);
  assert.equal(metrics.undertriageCount, 1);
  assert.equal(metrics.overtriageCount, 1);
  assert.equal(metrics.significantUndertriageCount, 1);
  assert.equal(metrics.significantOvertriageCount, 1);

  const decision = service.decideUpdate({
    ownLabel: 3, ownConfidence: 0.4, ownReasonQuality: 0.6,
    peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.8,
  });
  assert.equal(decision.adopt, true);
  assert.equal(decision.label, 2);

  const rejected = service.decideUpdate({
    ownLabel: 3, ownConfidence: 0.9, ownReasonQuality: 0.6,
    peerLabel: 2, peerConfidence: 0.9, peerReasonQuality: 0.8,
  });
  assert.equal(rejected.adopt, false);
  assert.equal(rejected.label, 3);

  // Real session: append events and verify the service observed them via session/event.
  const before = service.getSummary().total;
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'runtimeCheck: session must be created');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  // Allow the event loop to deliver session/event callbacks.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const after = service.getSummary();
  assert.ok(after.total > before, `runtimeCheck: expected observed events to grow (before=${before}, after=${after.total})`);
  assert.ok((after.counts['step/start'] ?? 0) >= 1, 'runtimeCheck: step/start must be observed');
  assert.ok((after.counts['step/end'] ?? 0) >= 1, 'runtimeCheck: step/end must be observed');

  // Rejection path: invalid label must throw.
  let threw = false;
  try {
    service.computeDiscordance([9], [1]);
  } catch (err) {
    threw = err instanceof TypeError;
  }
  assert.equal(threw, true, 'runtimeCheck: invalid label must be rejected');
}

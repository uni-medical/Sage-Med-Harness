// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  recordDecision,
  estimateNoise,
  deriveGates,
  checkGates,
  decideAcceptance,
  judgeHeldOut,
  judgeThreadScaling,
  checkStability,
  createRepairLoop,
} from './index.mjs';

const quietGates = () => deriveGates({ mad: 0.001, relative: 0.0001, median: 10 });

const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

/**
 * Minimal Session stand-in: an append-only event array. Plugin records are
 * written through the host SDK helper below, never through `session.append`.
 */
function fakeSession(id = 'session-fake') {
  const events = [];
  const session = {
    id,
    events,
    failWrites: false,
  };
  return session;
}

/** Reject a payload the real SDK could not snapshot as JSON. */
function assertJsonSnapshot(value, seen = new Set()) {
  if (value === null) return;
  const kind = typeof value;
  if (kind === 'number') {
    if (!Number.isFinite(value)) throw new Error('plugin record carries non-JSON-serializable data');
    return;
  }
  if (kind === 'string' || kind === 'boolean') return;
  if (kind !== 'object') throw new Error('plugin record carries non-JSON-serializable data');
  if (seen.has(value)) throw new Error('plugin record carries non-JSON-serializable data');
  seen.add(value);
  for (const item of Array.isArray(value) ? value : Object.values(value)) assertJsonSnapshot(item, seen);
  seen.delete(value);
}

/**
 * The host SDK contract used by the plugin:
 *   appendPluginRecord(session, 'plugin:<namespace>/<name>', data)
 * validates the record type, snapshots the payload, marks the event ignorable
 * and commits it to the store-attached session. The plugin must depend on this
 * helper instead of appending an unknown raw event type.
 */
function sdkAppendPluginRecord(session, type, data) {
  if (typeof type !== 'string' || !PLUGIN_RECORD_TYPE.test(type)) {
    throw new Error(`plugin record type "${type}" must be "plugin:" followed by lowercase slash-separated segments`);
  }
  if (!session || !Array.isArray(session.events)) {
    throw new Error('session is not store-attached and cannot append a plugin record');
  }
  if (session.failWrites) {
    throw new Error('session append cannot reenter while another append is being published');
  }
  assertJsonSnapshot(data);
  const event = Object.freeze({
    type,
    seq: session.events.length,
    time: Date.now(),
    data: Object.freeze(JSON.parse(JSON.stringify(data))),
    ignorable: true,
  });
  session.events.push(event);
  return event.seq;
}

/** Loader stand-in for `ctx.loader.import('@deepseek-ai/dsh-session')`. */
function fakeLoader(module = { appendPluginRecord: sdkAppendPluginRecord }) {
  const imported = [];
  return {
    imported,
    async import(specifier) {
      imported.push(specifier);
      return module;
    },
  };
}

/** Minimal cordis-like context: one provide slot plus a fiber-effect list. */
function fakeContext(loader = fakeLoader()) {
  const listeners = [];
  const effects = [];
  const services = new Map();
  return {
    loader,
    listeners,
    effects,
    services,
    reflect: {
      get(name, strict) {
        if (services.has(name)) return services.get(name);
        if (strict === false) return undefined;
        return undefined;
      },
    },
    provide(name, value) {
      if (services.has(name)) throw new Error(`service "${name}" has been registered at <autozyme-eval-feedback>`);
      services.set(name, value);
      return () => services.delete(name);
    },
    on(event, callback) {
      listeners.push([event, callback]);
      return () => listeners.splice(listeners.indexOf([event, callback]), 1);
    },
    effect(effect) {
      effects.push(effect);
      return () => {};
    },
  };
}

test('exports name and inject', () => {
  assert.equal(name, 'autozyme-eval-feedback');
  assert.deepEqual(inject, ['loader']);
});

test('estimateNoise computes median and MAD', () => {
  const r = estimateNoise([10, 10, 10, 10]);
  assert.equal(r.median, 10);
  assert.equal(r.mad, 0);
  assert.equal(r.relative, 0);
  const r2 = estimateNoise([1, 2, 3, 4, 5]);
  assert.equal(r2.median, 3);
  assert.equal(r2.mad, 1);
});

test('estimateNoise rejects invalid input', () => {
  assert.throws(() => estimateNoise([]), TypeError);
  assert.throws(() => estimateNoise([1, NaN]), TypeError);
  assert.throws(() => estimateNoise('x'), TypeError);
});

test('deriveGates widens drift ceiling with noise', () => {
  const low = deriveGates({ mad: 0.001, relative: 0.0001, median: 10 });
  const high = deriveGates({ mad: 0.5, relative: 0.05, median: 10 });
  assert.ok(high.continuous.maxDriftP99 > low.continuous.maxDriftP99);
  assert.ok(high.continuous.minCorrelation <= low.continuous.minCorrelation);
  assert.ok(Object.isFrozen(high));
});

test('checkGates reports failures', () => {
  const gates = deriveGates({ mad: 0.001, relative: 0.0001, median: 10 });
  const ok = checkGates(gates, { correlation: 0.999, driftP99: 0.001, jaccard: 0.99, recall: 0.99 });
  assert.equal(ok.passed, true);
  const bad = checkGates(gates, { correlation: 0.5, driftP99: 0.9, jaccard: 0.1, recall: 0.1 });
  assert.equal(bad.passed, false);
  assert.equal(bad.failures.length, 4);
});

test('decideAcceptance rejects gate failure', () => {
  const gates = deriveGates({ mad: 0.001, relative: 0.0001, median: 10 });
  const r = decideAcceptance({
    candidate: { runtime: 5, metrics: { correlation: 0.1 } },
    currentBest: { runtime: 10 },
    gates,
    noise: { mad: 0.1 },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'gate-failure');
});

test('decideAcceptance rejects within-noise improvement', () => {
  const gates = deriveGates({ mad: 0.001, relative: 0.0001, median: 10 });
  const r = decideAcceptance({
    candidate: { runtime: 9.9, metrics: {} },
    currentBest: { runtime: 10 },
    gates,
    noise: { mad: 0.1 },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'within-noise');
});

test('decideAcceptance accepts clear improvement', () => {
  const gates = quietGates();
  const r = decideAcceptance({
    candidate: { runtime: 5, peakMemory: 100, metrics: {} },
    currentBest: { runtime: 10, peakMemory: 100 },
    gates,
    noise: { mad: 0.1 },
  });
  assert.equal(r.accepted, true);
  assert.equal(r.reason, 'accepted');
});

test('decideAcceptance rejects memory blowup', () => {
  const gates = quietGates();
  const r = decideAcceptance({
    candidate: { runtime: 5, peakMemory: 200, metrics: {} },
    currentBest: { runtime: 10, peakMemory: 100 },
    gates,
    noise: { mad: 0.1 },
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'memory-increase');
});

test('judgeHeldOut fails beyond fivefold loss', () => {
  const r = judgeHeldOut({ devSpeedup: 10, oodSpeedup: 1 });
  assert.equal(r.status, 'fail');
});

test('judgeHeldOut warns with documented cause', () => {
  const r = judgeHeldOut({ devSpeedup: 10, oodSpeedup: 4, documentedCause: 'memory ceiling' });
  assert.equal(r.status, 'warn-documented');
});

test('judgeHeldOut fails warning without cause', () => {
  const r = judgeHeldOut({ devSpeedup: 10, oodSpeedup: 4 });
  assert.equal(r.status, 'fail');
});

test('judgeHeldOut passes small loss', () => {
  const r = judgeHeldOut({ devSpeedup: 10, oodSpeedup: 9 });
  assert.equal(r.status, 'pass');
});

test('judgeThreadScaling rejects below single-thread', () => {
  const r = judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 4, threads: 4 });
  assert.equal(r.status, 'fail');
});

test('judgeThreadScaling rejects implausibly high', () => {
  const r = judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 100, threads: 4 });
  assert.equal(r.status, 'fail');
});

test('judgeThreadScaling passes plausible', () => {
  const r = judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 15, threads: 4 });
  assert.equal(r.status, 'pass');
});

test('checkStability requires repeats', () => {
  const r = checkStability([1, 1]);
  assert.equal(r.stable, false);
  assert.equal(r.reason, 'insufficient-repeats');
});

test('checkStability detects stable runs', () => {
  const r = checkStability([10, 10.01, 9.99]);
  assert.equal(r.stable, true);
});

test('createRepairLoop enforces budget', () => {
  const loop = createRepairLoop(2);
  assert.equal(loop.attempt().allowed, true);
  assert.equal(loop.attempt().allowed, true);
  assert.equal(loop.attempt().allowed, false);
  assert.equal(loop.exhausted, true);
});

test('apply loads the host session SDK before registering the service', async () => {
  const loader = fakeLoader();
  const ctx = fakeContext(loader);
  assert.equal(ctx.services.has('autozymeEval'), false, 'service is not registered before activation completes');
  const resolved = await apply(ctx, {});
  assert.deepEqual(loader.imported, ['@deepseek-ai/dsh-session'], 'activation must import the host session SDK');
  assert.equal(resolved, undefined, 'an async apply must not resolve to a value cordis would collect as a disposer');
  const service = ctx.services.get('autozymeEval');
  assert.equal(typeof service.decideAcceptance, 'function');
  assert.equal(ctx.reflect.get('autozymeEval'), service);
});

test('apply fails loudly when the host session SDK has no plugin-record helper', async () => {
  const ctx = fakeContext(fakeLoader({}));
  await assert.rejects(() => apply(ctx, {}), /appendPluginRecord/);
  assert.equal(ctx.services.has('autozymeEval'), false, 'a plugin that cannot audit must not activate');
});

test('recordDecision writes an ignorable plugin record through the host SDK', async () => {
  await apply(fakeContext(), {});
  const session = fakeSession();
  const decision = { accepted: false, reason: 'within-noise', needsRemeasure: true };
  assert.equal(recordDecision(session, 'acceptance', decision), true);
  assert.equal(session.events.length, 1);
  const [event] = session.events;
  assert.equal(event.type, 'plugin:autozyme/decision');
  assert.match(event.type, PLUGIN_RECORD_TYPE);
  assert.equal(event.ignorable, true, 'plugin records must be ignorable so the log stays replayable');
  assert.equal(event.data.kind, 'acceptance');
  assert.equal(event.data.reason, 'within-noise');
  assert.equal(event.data.accepted, false);
  assert.equal(event.data.needsRemeasure, true);
  assert.deepEqual(event.data.decision, decision);
  assert.equal(typeof event.data.at, 'string');
});

test('recordDecision skips recording without a session and surfaces write failures', async () => {
  await apply(fakeContext(), {});
  assert.equal(recordDecision(undefined, 'acceptance', { accepted: true }), false, 'no session means a pure judgement');

  // A session-like object the host SDK cannot write must raise, not silently
  // drop the audit record.
  assert.throws(() => recordDecision({}, 'acceptance', { accepted: true }), /store-attached/);

  const reentrant = fakeSession('session-reentrant');
  reentrant.failWrites = true;
  assert.throws(
    () => recordDecision(reentrant, 'acceptance', { accepted: true }),
    /cannot reenter/,
    'a failed audit write is a real error',
  );
});

test('recordDecision snapshots non-finite judgement values for the log', async () => {
  await apply(fakeContext(), {});
  const session = fakeSession();
  const decision = { status: 'fail', reason: 'speedup-loss-exceeds-5x', ratio: Infinity };
  assert.equal(recordDecision(session, 'held-out', decision), true);
  assert.equal(session.events.length, 1);
  assert.equal(session.events[0].data.decision.ratio, 'Infinity');
  assert.equal(decision.ratio, Infinity, 'the returned judgement is unchanged');
});

test('judgements record themselves when given a session', async () => {
  await apply(fakeContext(), {});
  const gates = quietGates();
  const acceptSession = fakeSession();
  const withinNoise = decideAcceptance({
    candidate: { runtime: 98, metrics: {} },
    currentBest: { runtime: 100 },
    gates,
    noise: { mad: 1 },
    session: acceptSession,
  });
  assert.equal(withinNoise.reason, 'within-noise');
  assert.equal(withinNoise.needsRemeasure, true);
  assert.equal(acceptSession.events.length, 1);
  assert.equal(acceptSession.events[0].data.needsRemeasure, true);

  const gateSession = fakeSession();
  const gateFailure = decideAcceptance({
    candidate: { runtime: 50, metrics: { correlation: 0.1 } },
    currentBest: { runtime: 100 },
    gates,
    noise: { mad: 1 },
    session: gateSession,
  });
  assert.equal(gateFailure.reason, 'gate-failure');
  assert.equal(gateSession.events.length, 1);
  assert.equal(gateSession.events[0].data.kind, 'acceptance');
  assert.deepEqual(gateSession.events[0].data.decision.failures, gateFailure.failures);

  const heldOutSession = fakeSession();
  const heldOut = judgeHeldOut({ devSpeedup: 10, oodSpeedup: 2, documentedCause: null, session: heldOutSession });
  assert.equal(heldOut.status, 'fail');
  assert.equal(heldOut.reason, 'speedup-loss-without-documented-cause');
  assert.equal(heldOutSession.events.length, 1);
  assert.equal(heldOutSession.events[0].data.kind, 'held-out');
  assert.equal(heldOutSession.events[0].data.reason, 'speedup-loss-without-documented-cause');

  const threadSession = fakeSession();
  const thread = judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 4, threads: 4, session: threadSession });
  assert.equal(thread.status, 'fail');
  assert.equal(threadSession.events.length, 1);
  assert.equal(threadSession.events[0].data.kind, 'thread-scaling');

  // No session: judgements stay pure and append nothing.
  const pure = fakeSession();
  judgeHeldOut({ devSpeedup: 10, oodSpeedup: 9 });
  decideAcceptance({ candidate: { runtime: 50, metrics: {} }, currentBest: { runtime: 100 }, gates, noise: { mad: 1 } });
  assert.equal(pure.events.length, 0);
});

test('apply survives duplicate activation and keeps one service identity', async () => {
  const ctx = fakeContext();
  await apply(ctx, {});
  const first = ctx.services.get('autozymeEval');
  assert.equal(typeof first.decideAcceptance, 'function');
  const listenerCount = ctx.listeners.filter(([event]) => event === 'session/event').length;

  // Second activation in the same isolate: cordis would reject ctx.provide.
  await apply(ctx, {});
  const second = ctx.services.get('autozymeEval');
  assert.equal(second, first, 'service identity must stay stable across activations');
  assert.equal(ctx.reflect.get('autozymeEval', false), first);
  const duplicate = ctx.listeners.filter(([event]) => event === 'session/event').length;
  assert.equal(duplicate, listenerCount, 'a duplicate activation must not add a second observation listener');

  // The duplicate activation still leaves a working service behind.
  const noise = second.estimateNoise([100, 101, 99, 100]);
  const gates = second.deriveGates(noise);
  assert.ok(Object.isFrozen(gates));
  const decision = second.decideAcceptance({ candidate: { runtime: 50, metrics: {} }, currentBest: { runtime: 100 }, gates, noise });
  assert.equal(decision.accepted, true);
  assert.ok(Array.isArray(second.observations()));
});

test('apply does not fail when the isolate keeps the service but hides it during load', async () => {
  const ctx = fakeContext();
  await apply(ctx, {});
  const first = ctx.services.get('autozymeEval');
  // Simulate a conflict whose existing implementation is not readable yet.
  ctx.services.delete('autozymeEval');
  ctx.provide('autozymeEval', first); // foreign fiber owns it
  ctx.reflect.get = () => undefined;
  await apply(ctx, {});
  assert.equal(ctx.services.get('autozymeEval'), first);
});

/**
 * Behaviour check against the *installed* host: the service must already be
 * registered by the host profile, and its decisions must be committed as
 * ignorable plugin records on a real, readable session.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real host context with reflect is required');
  const service = ctx.reflect.get('autozymeEval');
  assert.ok(service, 'the installed plugin must provide the autozymeEval service');
  assert.equal(typeof service.decideAcceptance, 'function');
  assert.equal(typeof service.judgeHeldOut, 'function');
  assert.equal(typeof service.judgeThreadScaling, 'function');
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', `unexpected role ${role} for ${entryId}`);

  const noise = service.estimateNoise([100, 101, 99, 100]);
  assert.ok(noise.mad >= 0);
  const gates = service.deriveGates(noise);
  assert.ok(Object.isFrozen(gates));

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(session.header.cwd, process.cwd());

  const rejected = service.decideAcceptance({
    candidate: { runtime: 99.9, metrics: {} },
    currentBest: { runtime: 100 },
    gates,
    noise,
    session,
  });
  assert.equal(rejected.accepted, false);

  const accepted = service.decideAcceptance({
    candidate: { runtime: 50, metrics: {} },
    currentBest: { runtime: 100 },
    gates,
    noise,
    session,
  });
  assert.equal(accepted.accepted, true);

  const heldOut = service.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 2, documentedCause: null, session });
  assert.equal(heldOut.status, 'fail');

  // The decisions must be committed as ignorable plugin records and the log
  // must stay readable through the host session query.
  const snapshot = await ctx.sessionQuery.readSession(session.id);
  const records = snapshot.events.filter((event) => String(event.type).startsWith('plugin:'));
  assert.ok(records.length >= 3, `decisions must be recorded as session events; found ${records.length}`);
  for (const event of records) {
    assert.match(event.type, PLUGIN_RECORD_TYPE);
    assert.equal(event.ignorable, true, `${event.type} must be an ignorable plugin record`);
  }
  const log = JSON.stringify(records.map((event) => event.data));
  assert.ok(log.includes('accepted'), 'acceptance decision must be host-readable');
  assert.ok(log.includes('within-noise'), 'borderline decision reason must be host-readable');
  assert.ok(log.includes('speedup-loss-without-documented-cause'), 'held-out failure reason must be host-readable');

  assert.equal(typeof service.observations, 'function');
}
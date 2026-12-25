// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, evaluateCandidate, createGateState, isFiniteNumber, name, inject } from './index.mjs';

const THRESHOLDS = { measurementNoise: 0.1, significantMemoryIncrease: 100 };

function makeEvidence(overrides = {}) {
  return {
    candidateVersion: 'cand-A',
    concordanceGatePassed: true,
    runtime: 80,
    peakMemory: 1000,
    baselineRuntime: 100,
    baselinePeakMemory: 1000,
    ...overrides,
  };
}

test('positive', () => {
  const r = evaluateCandidate(makeEvidence(), THRESHOLDS);
  assert.equal(r.decision, 'accept');
  assert.equal(r.accepted, true);
  assert.deepEqual(r.missing, []);
  assert.equal(r.criteria.improvementExceedsNoise, true);
  assert.equal(r.criteria.memoryNotSignificantlyIncreased, true);
});


test('negative', () => {
  const r1 = evaluateCandidate(makeEvidence({ concordanceGatePassed: false }), THRESHOLDS);
  assert.equal(r1.decision, 'reject');
  assert.equal(r1.accepted, false);
  assert.equal(r1.criteria.concordanceGatePassed, false);
  const r2 = evaluateCandidate(makeEvidence({ runtime: 95 }), THRESHOLDS);
  assert.equal(r2.decision, 'reject');
  assert.equal(r2.criteria.improvementExceedsNoise, false);
  const r3 = evaluateCandidate(makeEvidence({ peakMemory: 1200 }), THRESHOLDS);
  assert.equal(r3.decision, 'reject');
  assert.equal(r3.criteria.memoryNotSignificantlyIncreased, false);
});

test('runtime improvement exactly equal to noise is not accept', () => {
  const r = evaluateCandidate(makeEvidence({ runtime: 90 }), THRESHOLDS);
  assert.equal(r.decision, 'reject');
  assert.equal(r.criteria.improvementExceedsNoise, false);
});

test('memory increase exactly equal to threshold is accept (not significantly increased)', () => {
  const r = evaluateCandidate(makeEvidence({ peakMemory: 1100 }), THRESHOLDS);
  assert.equal(r.decision, 'accept');
  assert.equal(r.criteria.memoryNotSignificantlyIncreased, true);
});

test('missing thresholds yields incomplete and never accepts', () => {
  const r = evaluateCandidate(makeEvidence(), {});
  assert.equal(r.decision, 'incomplete');
  assert.equal(r.accepted, false);
  assert.deepEqual(r.missing.sort(), ['measurementNoise', 'significantMemoryIncrease']);
});

test('missing evidence fields yields incomplete', () => {
  const ev = makeEvidence();
  delete ev.peakMemory;
  const r = evaluateCandidate(ev, THRESHOLDS);
  assert.equal(r.decision, 'incomplete');
  assert.deepEqual(r.missing, ['peakMemory']);
});

test('isFiniteNumber rejects NaN, Infinity, strings', () => {
  assert.equal(isFiniteNumber(0), true);
  assert.equal(isFiniteNumber(NaN), false);
  assert.equal(isFiniteNumber(Infinity), false);
  assert.equal(isFiniteNumber('1'), false);
  assert.equal(isFiniteNumber(undefined), false);
});

test('createGateState keeps sessions isolated and records history', () => {
  const st = createGateState({ version: 'base', runtime: 100, peakMemory: 1000 });
  st.setBest('s1', { version: 'A', runtime: 80, peakMemory: 1000 });
  assert.equal(st.get('s1').currentBest.version, 'A');
  assert.equal(st.get('s2').currentBest.version, 'base');
  st.record('s1', 'accept', { accepted: true, criteria: {}, missing: [] });
  assert.equal(st.get('s1').history.length, 1);
  assert.equal(st.get('s1').lastDecision.decision, 'accept');
  st.clear('s1');
  assert.equal(st.get('s1').currentBest.version, 'base');
});

function makeFakeCtx() {
  const listeners = new Map();
  const services = new Map();
  const emitted = [];
  return {
    emitted,
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {};
    },
    emit(name, payload) {
      emitted.push({ name, payload });
    },
    provide(key, value) {
      services.set(key, value);
    },
    getService(key) {
      return services.get(key);
    },
    fire(name, ...args) {
      for (const fn of listeners.get(name) || []) fn(...args);
    },
    sessionQuery: { async readSession() { return null; } },
  };
}

test('apply registers service and event listener, returns void', () => {
  const ctx = makeFakeCtx();
  const ret = apply(ctx, { measurementNoise: 0.1, significantMemoryIncrease: 100, initialBest: { version: 'base', runtime: 100, peakMemory: 1000 } });
  assert.equal(ret, undefined);
  assert.ok(ctx.getService('candidateAcceptanceGate'));
  assert.equal(name, 'candidate-acceptance-gate');
  assert.ok(inject.includes('sessionQuery'));
});

test('turn/end with passing evidence promotes candidate to current best', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, { measurementNoise: 0.1, significantMemoryIncrease: 100, initialBest: { version: 'base', runtime: 100, peakMemory: 1000 } });
  const svc = ctx.getService('candidateAcceptanceGate');
  ctx.fire('session/event', { id: 'sess-1' }, { type: 'turn/end', data: makeEvidence({ candidateVersion: 'cand-1' }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(svc.getBest('sess-1').version, 'cand-1');
  assert.equal(svc.getBest('sess-1').runtime, 80);
  assert.ok(ctx.emitted.some((e) => e.name === 'candidateAcceptanceGate/accepted'));
});

test('turn/end with failing concordance keeps current best', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, { measurementNoise: 0.1, significantMemoryIncrease: 100, initialBest: { version: 'base', runtime: 100, peakMemory: 1000 } });
  const svc = ctx.getService('candidateAcceptanceGate');
  svc.submitEvidence('sess-2', makeEvidence({ candidateVersion: 'cand-bad', concordanceGatePassed: false }));
  await svc.evaluateTurnEnd('sess-2', null);
  assert.equal(svc.getBest('sess-2').version, 'base');
  assert.equal(svc.getState('sess-2').lastDecision.decision, 'reject');
  assert.ok(ctx.emitted.some((e) => e.name === 'candidateAcceptanceGate/rejected'));
});

test('disabled control bypasses criteria and updates best', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, { enabled: false, initialBest: { version: 'base', runtime: 100, peakMemory: 1000 } });
  const svc = ctx.getService('candidateAcceptanceGate');
  svc.submitEvidence('sess-3', makeEvidence({ candidateVersion: 'cand-any', concordanceGatePassed: false, runtime: 500 }));
  const out = await svc.evaluateTurnEnd('sess-3', null);
  assert.equal(out.decision, 'disabled-bypass');
  assert.equal(svc.getBest('sess-3').version, 'cand-any');
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('candidateAcceptanceGate');
  assert.ok(svc, 'candidateAcceptanceGate service should be provided by plugin');
  assert.equal(typeof svc.evaluateTurnEnd, 'function');

  const uniqueSession = 'runtime-check-' + globalThis.crypto.randomUUID();
  const initialBest = { version: 'check-base', runtime: 100, peakMemory: 1000 };
  const priorThresholds = typeof svc.getThresholds === 'function' ? svc.getThresholds() : null;
  if (typeof svc.setThresholds === 'function') {
    svc.setThresholds({ measurementNoise: 0.1, significantMemoryIncrease: 100 });
  }
  try {
  svc.setBest(uniqueSession, initialBest);
  svc.setEnabled(true);

  svc.submitEvidence(uniqueSession, {
    candidateVersion: 'check-pass',
    concordanceGatePassed: true,
    runtime: 80,
    peakMemory: 1000,
    baselineRuntime: 100,
    baselinePeakMemory: 1000,
  });
  const accepted = await svc.evaluateTurnEnd(uniqueSession, null);
  assert.equal(accepted.decision, 'accept');
  assert.equal(svc.getBest(uniqueSession).version, 'check-pass');

  svc.setBest(uniqueSession, { version: 'check-base-2', runtime: 100, peakMemory: 1000 });
  svc.submitEvidence(uniqueSession, {
    candidateVersion: 'check-fail',
    concordanceGatePassed: false,
    runtime: 80,
    peakMemory: 1000,
    baselineRuntime: 100,
    baselinePeakMemory: 1000,
  });
  const rejected = await svc.evaluateTurnEnd(uniqueSession, null);
  assert.equal(rejected.decision, 'reject');
  assert.equal(svc.getBest(uniqueSession).version, 'check-base-2');

  svc.setEnabled(false);
  svc.submitEvidence(uniqueSession, {
    candidateVersion: 'check-bypass',
    concordanceGatePassed: false,
    runtime: 999,
    peakMemory: 9999,
    baselineRuntime: 100,
    baselinePeakMemory: 1000,
  });
  const bypass = await svc.evaluateTurnEnd(uniqueSession, null);
  assert.equal(bypass.decision, 'disabled-bypass');
  assert.equal(svc.getBest(uniqueSession).version, 'check-bypass');
  svc.setEnabled(true);
  } finally {
    svc.setEnabled(true);
    if (priorThresholds && typeof svc.setThresholds === 'function') svc.setThresholds(priorThresholds);
  }
}

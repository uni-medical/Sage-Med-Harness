// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, createPolicy, createSessionState, evaluateDoctorQuery, evaluateProviderResponse, parseLoopSessionEvent } from './index.mjs';

let idCounter = 0;

function makeId(prefix) {
  idCounter += 1;
  let uuid = null;
  if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    uuid = globalThis.crypto.randomUUID();
  }
  if (typeof uuid === 'string' && uuid.length > 0) return prefix + '-' + uuid;
  return prefix + '-' + Date.now() + '-' + idCounter + '-' + Math.random().toString(36).slice(2);
}

test('positive', () => {
  const policy = createPolicy();
  assert.equal(policy.roundCap, 50);
  let state = createSessionState();
  for (let round = 1; round <= 49; round += 1) {
    const result = evaluateDoctorQuery(state, policy);
    assert.equal(result.decision, 'allow');
    assert.equal(result.roundCount, round);
    state = result.state;
  }
  const beforeCap = evaluateDoctorQuery(state, policy);
  assert.equal(beforeCap.decision, 'allow');
  assert.equal(beforeCap.allowed, true);
  assert.equal(beforeCap.roundCount, 50);
  assert.equal(beforeCap.terminated, false);
  const atCap = evaluateDoctorQuery(beforeCap.state, policy);
  assert.equal(atCap.decision, 'terminate');
  assert.equal(atCap.allowed, false);
  assert.equal(atCap.roundCount, 50);
  assert.equal(atCap.reason, 'round-cap');
  assert.equal(atCap.loopTerminated, true);
  assert.equal(atCap.terminated, true);
  assert.equal(atCap.state.status, 'terminated');
  const fresh = createSessionState();
  const needMore = evaluateProviderResponse(fresh, true, policy);
  assert.equal(needMore.nextStep, 'next-query');
  assert.equal(needMore.gated, true);
  assert.equal(needMore.state.nextStep, 'next-query');
  const stop = evaluateProviderResponse(fresh, false, policy);
  assert.equal(stop.nextStep, 'stage-report');
  assert.equal(stop.gated, true);
  assert.equal(stop.state.status, 'stage-report');
  assert.equal(stop.state.roundCount, 0);
});

test('negative', () => {
  const capOff = createPolicy({ roundCapEnabled: false });
  let state = createSessionState();
  for (let round = 1; round <= 50; round += 1) {
    const result = evaluateDoctorQuery(state, capOff);
    assert.equal(result.decision, 'allow');
    state = result.state;
  }
  const beyondCap = evaluateDoctorQuery(state, capOff);
  assert.equal(beyondCap.decision, 'allow');
  assert.equal(beyondCap.allowed, true);
  assert.equal(beyondCap.roundCount, 51);
  assert.equal(beyondCap.loopTerminated, false);
  assert.equal(beyondCap.state.status, 'active');
  const normalPolicy = createPolicy();
  const underCap = evaluateDoctorQuery({ roundCount: 49, status: 'active', nextStep: null }, normalPolicy);
  assert.equal(underCap.decision, 'allow');
  const gateOff = createPolicy({ loopGateEnabled: false });
  const fresh = createSessionState();
  const yes = evaluateProviderResponse(fresh, true, gateOff);
  const no = evaluateProviderResponse(fresh, false, gateOff);
  assert.equal(yes.nextStep, null);
  assert.equal(no.nextStep, null);
  assert.equal(yes.gated, false);
  assert.equal(no.gated, false);
  assert.equal(yes.state.status, 'active');
  assert.equal(no.state.status, 'active');
  assert.equal(yes.state.nextStep, null);
  assert.equal(no.state.nextStep, null);
});

test('state-isolation-and-boundary', () => {
  const policy = createPolicy({ roundCap: 2 });
  const initial = createSessionState();
  const first = evaluateDoctorQuery(initial, policy);
  assert.equal(initial.roundCount, 0);
  assert.equal(first.state.roundCount, 1);
  const second = evaluateDoctorQuery(first.state, policy);
  assert.equal(second.decision, 'allow');
  assert.equal(second.roundCount, 2);
  const third = evaluateDoctorQuery(second.state, policy);
  assert.equal(third.decision, 'terminate');
  assert.equal(second.state.status, 'active');
  const again = evaluateDoctorQuery(third.state, policy);
  assert.equal(again.decision, 'terminate');
  assert.equal(again.reason, 'already-terminated');
  assert.equal(again.loopTerminated, false);
  assert.equal(again.roundCount, 2);
});

test('plugin-metadata', () => {
  assert.equal(name, 'doctor-provider-loop-control');
  assert.deepEqual(inject, ['tools']);
});

test('invalid-inputs', () => {
  assert.throws(() => createPolicy([]), TypeError);
  assert.throws(() => createPolicy({ roundCap: 0 }), TypeError);
  assert.throws(() => createPolicy({ roundCap: 50.5 }), TypeError);
  assert.throws(() => createPolicy({ roundCap: '50' }), TypeError);
  assert.throws(() => createPolicy({ roundCapEnabled: 'yes' }), TypeError);
  assert.throws(() => createPolicy({ loopGateEnabled: 1 }), TypeError);
  const policy = createPolicy();
  const state = createSessionState();
  assert.throws(() => evaluateDoctorQuery({ roundCount: -1, status: 'active', nextStep: null }, policy), TypeError);
  assert.throws(() => evaluateDoctorQuery({ roundCount: 0, status: 'paused', nextStep: null }, policy), TypeError);
  assert.throws(() => evaluateDoctorQuery(state, { roundCap: 50, roundCapEnabled: true }), TypeError);
  assert.throws(() => evaluateProviderResponse(state, 'yes', policy), TypeError);
  assert.throws(() => evaluateProviderResponse(state, true, { roundCap: 0, roundCapEnabled: true, loopGateEnabled: true }), TypeError);
});

test('event-adapter', () => {
  assert.deepEqual(parseLoopSessionEvent({ type: 'medDoctorProviderLoop/doctor-query' }), { kind: 'doctor-query' });
  assert.deepEqual(parseLoopSessionEvent({ type: 'medDoctorProviderLoop/provider-response', data: { continueQuery: false } }), { kind: 'provider-response', continueQuery: false });
  assert.deepEqual(parseLoopSessionEvent({ type: 'tool/result', data: { medDoctorProviderLoop: { kind: 'doctor-query' } } }), { kind: 'doctor-query' });
  assert.deepEqual(parseLoopSessionEvent({ type: 'user/message', data: { medDoctorProviderLoop: { kind: 'provider-response', continueQuery: true } } }), { kind: 'provider-response', continueQuery: true });
  assert.equal(parseLoopSessionEvent({ type: 'turn/end' }), null);
  assert.equal(parseLoopSessionEvent({ type: 'medDoctorProviderLoop/provider-response', data: {} }), null);
  assert.equal(parseLoopSessionEvent(null), null);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medDoctorProviderLoop');
  assert.ok(service && typeof service.requestDoctorQuery === 'function', 'medDoctorProviderLoop service is not provided');
  assert.ok(typeof service.onProviderResponse === 'function' && typeof service.getState === 'function', 'medDoctorProviderLoop service methods are missing');
  assert.ok(typeof service.configureSession === 'function' && typeof service.deleteSession === 'function', 'medDoctorProviderLoop configuration methods are missing');

  const createdSessions = [];
  const makeSessionId = (tag) => {
    const sid = makeId('med-dpl-' + tag);
    createdSessions.push(sid);
    return sid;
  };

  const callTool = async (toolName, input) => {
    const callId = makeId('call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results are missing');
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool result for ' + toolName + ' was not found');
    const item = hit.result;
    assert.ok(item && typeof item === 'object', 'tool result item is missing');
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  try {
    const capSession = makeSessionId('cap');
    for (let round = 1; round <= 50; round += 1) {
      const allowed = service.requestDoctorQuery(capSession);
      assert.equal(allowed.decision, 'allow');
      assert.equal(allowed.roundCount, round);
    }
    const blocked = await callTool('med-dpl-request-query', { sessionId: capSession });
    assert.equal(blocked.decision, 'terminate');
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.roundCount, 50);
    assert.equal(blocked.reason, 'round-cap');
    assert.equal(blocked.terminated, true);
    const capState = service.getState(capSession);
    assert.equal(capState.roundCount, 50);
    assert.equal(capState.status, 'terminated');
    const stillBlocked = service.requestDoctorQuery(capSession);
    assert.equal(stillBlocked.decision, 'terminate');
    assert.equal(stillBlocked.roundCount, 50);

    const capOffSession = makeSessionId('capoff');
    service.configureSession(capOffSession, { roundCapEnabled: false });
    for (let round = 1; round <= 50; round += 1) {
      const allowed = service.requestDoctorQuery(capOffSession);
      assert.equal(allowed.decision, 'allow');
    }
    const capOffNext = await callTool('med-dpl-request-query', { sessionId: capOffSession });
    assert.equal(capOffNext.decision, 'allow');
    assert.equal(capOffNext.roundCount, 51);
    assert.equal(capOffNext.terminated, false);

    const continueSession = makeSessionId('continue');
    const continueResult = await callTool('med-dpl-provider-response', { sessionId: continueSession, continueQuery: true });
    assert.equal(continueResult.nextStep, 'next-query');
    assert.equal(continueResult.gated, true);
    assert.equal(service.getState(continueSession).nextStep, 'next-query');

    const reportSession = makeSessionId('report');
    const reportResult = await callTool('med-dpl-provider-response', { sessionId: reportSession, continueQuery: false });
    assert.equal(reportResult.nextStep, 'stage-report');
    assert.equal(reportResult.gated, true);
    assert.equal(service.getState(reportSession).status, 'stage-report');

    const gateOffSession = makeSessionId('gateoff');
    service.configureSession(gateOffSession, { loopGateEnabled: false });
    const gateOffYes = await callTool('med-dpl-provider-response', { sessionId: gateOffSession, continueQuery: true });
    assert.equal(gateOffYes.nextStep, null);
    assert.equal(gateOffYes.gated, false);
    const gateOffNo = await callTool('med-dpl-provider-response', { sessionId: gateOffSession, continueQuery: false });
    assert.equal(gateOffNo.nextStep, null);
    assert.equal(gateOffNo.gated, false);
    assert.equal(service.getState(gateOffSession).status, 'active');

    const freshSession = makeSessionId('fresh');
    const freshResult = service.requestDoctorQuery(freshSession);
    assert.equal(freshResult.decision, 'allow');
    assert.equal(freshResult.roundCount, 1);
  } finally {
    for (const sessionId of createdSessions) {
      try { service.deleteSession(sessionId); } catch {}
    }
  }
}

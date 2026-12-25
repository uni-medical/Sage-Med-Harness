// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeConfig,
  createSessionState,
  validateObservationInput,
  normalizeProbeRequest,
  extractObservationPayload,
  evaluateObservation
} from './index.mjs';

function insufficientInput(overrides = {}) {
  return {
    query: 'synthetic query about embedded object',
    observation: { id: 'obs-1', value: 'low-information' },
    reasoningState: { hypothesis: 'h2', note: 'updated' },
    sufficiency: false,
    trajactory: [],
    nextProbe: { name: 'synthetic-probe-tool', arguments: { slice: 3 }, note: 'verify region' },
    ...overrides
  };
}

test('positive', () => {
  const state = createSessionState({ controlEnabled: true });
  const input = insufficientInput();
  const result = evaluateObservation(state, input, 8);
  assert.equal(result.decision.action, 'probe');
  assert.equal(result.decision.triggered, true);
  assert.equal(result.decision.requiresTrigger, true);
  assert.equal(result.decision.via, 'tool');
  assert.equal(result.decision.allowFinalAnswer, false);
  assert.equal(result.decision.probeCallRequest.name, 'synthetic-probe-tool');
  assert.deepEqual(result.decision.probeCallRequest.arguments, { slice: 3 });
  assert.equal(result.state.probeCount, 1);
  assert.equal(result.state.pendingProbe.name, 'synthetic-probe-tool');
});

test('negative', () => {
  const state = createSessionState({ controlEnabled: false });
  const input = insufficientInput();
  const result = evaluateObservation(state, input, 8);
  assert.equal(result.decision.action, 'end');
  assert.equal(result.decision.triggered, false);
  assert.equal(result.decision.probeCallRequest, null);
  assert.equal(result.state.probeCount, 0);
});

test('sufficiency-only boundary switches probe to answer', () => {
  const insuff = evaluateObservation(createSessionState({ controlEnabled: true }), insufficientInput({ sufficiency: false }), 8);
  const suff = evaluateObservation(createSessionState({ controlEnabled: true }), insufficientInput({ sufficiency: true }), 8);
  assert.equal(insuff.decision.action, 'probe');
  assert.equal(suff.decision.action, 'answer');
  assert.equal(suff.decision.triggered, false);
  assert.equal(suff.decision.probeCallRequest, null);
  assert.equal(suff.decision.allowFinalAnswer, true);
});

test('maxProbes cap stops further probing', () => {
  const state = createSessionState({ controlEnabled: true });
  state.query = 'synthetic query about embedded object';
  state.probeCount = 2;
  const result = evaluateObservation(state, insufficientInput(), 2);
  assert.equal(result.decision.action, 'stop');
  assert.equal(result.decision.reason, 'max-probes-reached');
  assert.equal(result.decision.triggered, false);
  assert.equal(result.state.halted, true);
  assert.equal(result.state.probeCount, 2);
});

test('insufficient without nextProbe follows up tracked agent', () => {
  const agent = { followup() {} };
  const state = createSessionState({ controlEnabled: true, agent });
  const input = insufficientInput({ nextProbe: undefined });
  const result = evaluateObservation(state, input, 8);
  assert.equal(result.decision.action, 'probe');
  assert.equal(result.decision.via, 'followup');
  assert.equal(result.decision.triggered, true);
  assert.equal(result.decision.probeCallRequest.via, 'agent-followup');
  assert.equal(result.state.pendingProbe.via, 'followup');
  assert.equal(result.state.probeCount, 1);
});

test('insufficient without nextProbe or agent is blocked', () => {
  const state = createSessionState({ controlEnabled: true });
  const input = insufficientInput({ nextProbe: undefined });
  const result = evaluateObservation(state, input, 8);
  assert.equal(result.decision.action, 'blocked');
  assert.equal(result.decision.reason, 'missing-next-probe');
  assert.equal(result.decision.triggered, false);
  assert.deepEqual(result.decision.missing, ['nextProbe']);
  assert.equal(result.state.probeCount, 0);
});

test('trajectory accumulates consecutive observations and actions', () => {
  const first = evaluateObservation(createSessionState({ controlEnabled: true }), insufficientInput(), 8);
  const second = evaluateObservation(
    first.state,
    insufficientInput({ trajactory: undefined, observation: { id: 'obs-2' }, nextProbe: { name: 'synthetic-probe-tool-2', arguments: {} } }),
    8
  );
  assert.equal(second.decision.action, 'probe');
  assert.equal(second.state.probeCount, 2);
  assert.equal(second.state.trajactory.length, 2);
  assert.equal(second.state.trajactory[1].a.name, 'synthetic-probe-tool');
  assert.equal(second.decision.trajactoryLength, 2);
});

test('validateObservationInput reports missing fields', () => {
  const result = validateObservationInput({ observation: {}, reasoningState: {}, trajactory: [] });
  assert.equal(result.ok, false);
  assert.ok(result.missing.includes('query'));
  assert.ok(result.missing.includes('sufficiency'));
  assert.ok(!result.missing.includes('reasoningState'));
});

test('validateObservationInput rejects non-array trajactory', () => {
  const bad = insufficientInput({ trajactory: 'not-array' });
  const result = validateObservationInput(bad);
  assert.equal(result.ok, false);
  assert.ok(result.invalid.includes('trajactory'));
});

test('normalizeProbeRequest parses JSON string arguments', () => {
  const good = normalizeProbeRequest({ name: 'tool-x', arguments: '{"value":7}' });
  assert.equal(good.ok, true);
  assert.equal(good.value.name, 'tool-x');
  assert.deepEqual(good.value.arguments, { value: 7 });
  const bad = normalizeProbeRequest({ name: 'tool-x', arguments: 'not-json' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'invalid-next-probe-arguments');
});

test('extractObservationPayload filters event type and ignores unrelated events', () => {
  const event = { type: 'observation/insufficient', data: { query: 'q', observation: { id: 'o' }, reasoningState: {}, sufficiency: false } };
  const payload = extractObservationPayload(event, 'observation/insufficient');
  assert.ok(payload);
  assert.equal(payload.sufficiency, false);
  assert.equal(extractObservationPayload(event, 'turn/end'), null);
  assert.equal(extractObservationPayload({ type: 'turn/end', data: { foo: 1 } }, null), null);
});

test('normalizeConfig applies defaults and explicit overrides', () => {
  const defaults = normalizeConfig();
  assert.equal(defaults.controlEnabled, true);
  assert.equal(defaults.maxProbes, 8);
  assert.equal(defaults.observationEventType, null);
  const explicit = normalizeConfig({ controlEnabled: false, maxProbes: 3, observationEventType: 'obs/event' });
  assert.equal(explicit.controlEnabled, false);
  assert.equal(explicit.maxProbes, 3);
  assert.equal(explicit.observationEventType, 'obs/event');
});

test('plugin exports cordis entry contract', () => {
  assert.equal(name, 'ct-flow-insufficient-observation-reprobe');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('ctFlowReprobe');
  assert.ok(service, 'ctFlowReprobe service must be mounted');
  assert.equal(typeof service.processObservation, 'function', 'processObservation must be a function');
  assert.equal(typeof service.setControlEnabled, 'function', 'setControlEnabled must be a function');
  const runId = globalThis.crypto.randomUUID();
  const probeSession = 'ctFlowReprobe-runtime-probe-' + runId;
  const offSession = 'ctFlowReprobe-runtime-off-' + runId;
  const suffSession = 'ctFlowReprobe-runtime-suff-' + runId;
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId: probeSession });
    const agent = created && created.agent ? created.agent : created;
    assert.ok(agent, 'runtimeCheck requires a real agent');
    assert.equal(typeof agent.followup, 'function', 'runtimeCheck agent must support followup');
    await service.setControlEnabled(probeSession, true);
    const baseInput = {
      query: 'synthetic runtime query ' + runId,
      observation: { kind: 'synthetic-observation', runId },
      reasoningState: { hypothesis: 'runtime hypothesis', runId },
      sufficiency: false,
      trajactory: []
    };
    const positive = await service.processObservation(probeSession, baseInput, { agent });
    assert.equal(positive.action, 'probe', 'insufficient observation must produce probe decision: ' + JSON.stringify(positive));
    assert.equal(positive.triggered, true, 'insufficient observation must trigger host probing');
    assert.equal(positive.via, 'followup', 'runtime positive should use the real agent followup path');
    assert.equal(positive.allowFinalAnswer, false, 'insufficient observation must not release final answer');
    const posState = service.getSessionState(probeSession);
    assert.ok(posState, 'session state should exist after probe');
    assert.equal(posState.probeCount, 1, 'probeCount should increment after trigger');
    await service.setControlEnabled(offSession, false);
    const negative = await service.processObservation(offSession, {
      ...baseInput,
      query: 'synthetic runtime query off ' + runId,
      observation: { kind: 'synthetic-observation-off', runId }
    }, {});
    assert.equal(negative.action, 'end', 'disabled control must end without probing: ' + JSON.stringify(negative));
    assert.equal(negative.triggered, false, 'disabled control must not trigger probing');
    assert.equal(negative.probeCallRequest, null, 'disabled control must not create a probe request');
    await service.setControlEnabled(suffSession, true);
    const sufficient = await service.processObservation(suffSession, {
      ...baseInput,
      query: 'synthetic runtime query sufficient ' + runId,
      observation: { kind: 'synthetic-observation-sufficient', runId },
      sufficiency: true
    }, {});
    assert.equal(sufficient.action, 'answer', 'sufficient observation must allow final answer: ' + JSON.stringify(sufficient));
    assert.equal(sufficient.triggered, false, 'sufficient observation must not trigger probing');
    assert.equal(sufficient.allowFinalAnswer, true, 'sufficient observation must allow final answer');
  } finally {
    for (const sid of [probeSession, offSession, suffSession]) {
      try {
        service.resetSession(sid);
      } catch (err) {}
    }
    if (created) {
      try {
        if (typeof created.dispose === 'function') await created.dispose();
      } catch (err) {}
    }
  }
}

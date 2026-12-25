// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeRouteConfig,
  readLabelFromEvent,
  resolveComplexityRoute,
  syntheticEventFromSession,
  routeSyntheticEvent
} from './index.mjs';

test('positive', () => {
  const config = makeRouteConfig({
    complexityEventType: 'synthetic/complexity-check',
    complexityLabelField: 'payload.complexity'
  });
  const store = new Map();
  const session = { id: 'test-positive-session' };
  const event = { type: 'synthetic/complexity-check', payload: { complexity: 'low' } };
  const input = syntheticEventFromSession(session, event, config);
  assert.deepEqual(input, {
    sessionId: 'test-positive-session',
    eventType: 'synthetic/complexity-check',
    label: 'low'
  });
  const result = routeSyntheticEvent(store, input, config);
  assert.equal(result.routed, true);
  assert.equal(result.structure, 'PCP');
  assert.equal(result.agents, 'single');
  assert.equal(result.rounds, 'direct');
  assert.equal(result.reportMerge, false);
  assert.deepEqual(store.get('test-positive-session'), result);
});

test('negative', () => {
  const config = makeRouteConfig({
    complexityEventType: 'synthetic/complexity-check',
    complexityLabelField: 'payload.complexity'
  });
  const store = new Map();
  const session = { id: 'test-negative-session' };
  const event = { type: 'synthetic/unrelated-event', payload: { complexity: 'low' } };
  const input = syntheticEventFromSession(session, event, config);
  assert.equal(input, null);
  const result = routeSyntheticEvent(store, {
    sessionId: 'test-negative-session',
    eventType: event.type,
    label: 'low'
  }, config);
  assert.equal(result.routed, false);
  assert.equal(result.reason, 'event_type_not_matched');
  assert.equal(store.get('test-negative-session'), undefined);
});

test('all three labels select distinct structures', () => {
  assert.deepEqual(resolveComplexityRoute('low'), {
    label: 'low',
    structure: 'PCP',
    agents: 'single',
    rounds: 'direct',
    reportMerge: false
  });
  assert.deepEqual(resolveComplexityRoute('moderate'), {
    label: 'moderate',
    structure: 'MDT',
    agents: 'multi',
    rounds: 'iterative-discussion',
    reportMerge: false
  });
  assert.deepEqual(resolveComplexityRoute('modorate'), resolveComplexityRoute('moderate'));
  assert.deepEqual(resolveComplexityRoute('high'), {
    label: 'high',
    structure: 'ICT',
    agents: 'multi',
    rounds: 'phased-team',
    reportMerge: true
  });
  assert.equal(resolveComplexityRoute('unknown'), null);
  assert.equal(resolveComplexityRoute(''), null);
});

test('automatic hook requires explicit event type and label field configuration', () => {
  const missing = makeRouteConfig({});
  assert.equal(missing.eventType, 'synthetic/complexity-check');
  assert.equal(missing.labelField, 'payload.complexity');
  const event = { type: 'synthetic/complexity-check', payload: { complexity: 'low' } };
  assert.deepEqual(syntheticEventFromSession({ id: 's1' }, event, missing), { sessionId: 's1', eventType: 'synthetic/complexity-check', label: 'low' });
  assert.equal(readLabelFromEvent(event, 'payload.missing'), undefined);
  const configured = makeRouteConfig({ eventType: 'synthetic/complexity-check', labelField: 'payload.complexity' });
  assert.deepEqual(syntheticEventFromSession({ id: 's1' }, event, configured), {
    sessionId: 's1',
    eventType: 'synthetic/complexity-check',
    label: 'low'
  });
});

test('routing state is isolated per session and invalid input does not overwrite', () => {
  const config = makeRouteConfig({ eventType: 'evt' });
  const store = new Map();
  routeSyntheticEvent(store, { sessionId: 'a', eventType: 'evt', label: 'low' }, config);
  routeSyntheticEvent(store, { sessionId: 'b', eventType: 'evt', label: 'high' }, config);
  assert.equal(store.get('a').structure, 'PCP');
  assert.equal(store.get('b').structure, 'ICT');
  const bad = routeSyntheticEvent(store, { sessionId: 'a', eventType: 'evt', label: 'unrecognized' }, config);
  assert.equal(bad.routed, false);
  assert.equal(bad.reason, 'unknown_complexity_label');
  assert.equal(store.get('a').structure, 'PCP');
  const missing = routeSyntheticEvent(store, { sessionId: 'a', eventType: 'evt', label: '' }, config);
  assert.equal(missing.reason, 'missing_complexity_label');
  assert.equal(store.get('a').structure, 'PCP');
  const mismatch = routeSyntheticEvent(store, { sessionId: 'c', eventType: 'other', label: 'low' }, config);
  assert.equal(mismatch.reason, 'event_type_not_matched');
  assert.equal(store.get('c'), undefined);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('complexityRoute') ?? ctx.complexityRoute;
  assert.ok(service && typeof service.submitSyntheticEvent === 'function');
  const inputConfig = service.getInputConfig();
  const eventType = inputConfig.eventType ?? 'synthetic/complexity-check';
  const token = globalThis.crypto.randomUUID();
  const sessions = [];
  try {
    const idLow = 'runtime-low-' + token;
    sessions.push(idLow);
    const low = service.submitSyntheticEvent({ sessionId: idLow, eventType, label: 'low' });
    assert.equal(low.routed, true);
    assert.equal(low.structure, 'PCP');
    assert.equal(low.agents, 'single');
    assert.equal(low.rounds, 'direct');
    assert.equal(low.reportMerge, false);
    assert.deepEqual(service.getDispatch(idLow), low);

    const idMd = 'runtime-md-' + token;
    sessions.push(idMd);
    const mid = service.submitSyntheticEvent({ sessionId: idMd, eventType, label: 'moderate' });
    assert.equal(mid.routed, true);
    assert.equal(mid.structure, 'MDT');
    assert.equal(mid.agents, 'multi');
    assert.equal(mid.rounds, 'iterative-discussion');
    assert.equal(mid.reportMerge, false);

    const idIct = 'runtime-ict-' + token;
    sessions.push(idIct);
    const high = service.submitSyntheticEvent({ sessionId: idIct, eventType, label: 'high' });
    assert.equal(high.routed, true);
    assert.equal(high.structure, 'ICT');
    assert.equal(high.agents, 'multi');
    assert.equal(high.rounds, 'phased-team');
    assert.equal(high.reportMerge, true);

    const idNeg = 'runtime-neg-' + token;
    sessions.push(idNeg);
    const neg = service.submitSyntheticEvent({ sessionId: idNeg, eventType, label: '' });
    assert.equal(neg.routed, false);
    assert.equal(neg.reason, 'missing_complexity_label');
    assert.equal(service.getDispatch(idNeg), null);

    if (inputConfig.eventType) {
      const idMismatch = 'runtime-mismatch-' + token;
      sessions.push(idMismatch);
      const mismatch = service.submitSyntheticEvent({
        sessionId: idMismatch,
        eventType: inputConfig.eventType + '/other',
        label: 'low'
      });
      assert.equal(mismatch.routed, false);
      assert.equal(mismatch.reason, 'event_type_not_matched');
      assert.equal(service.getDispatch(idMismatch), null);
    }
  } finally {
    for (const id of sessions) service.clearSession(id);
  }
}
// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initState,
  normalizeConfig,
  getDecision,
  recordAgentResponse,
  recordCriticFeedback
} from './index.mjs';

test('positive', () => {
  let state = initState('positive-session', { limit: 5, enabled: true });
  let out = recordAgentResponse(state, { content: 'draft-1' });
  state = out.state;
  for (let i = 1; i <= 4; i += 1) {
    out = recordCriticFeedback(state, { approved: false });
    state = out.state;
    assert.equal(out.decision.round, i);
    assert.equal(out.decision.forcedAccept, false);
    assert.equal(out.decision.ended, false);
    assert.equal(out.decision.shouldRevise, true);
  }
  out = recordCriticFeedback(state, { approved: false });
  state = out.state;
  assert.equal(out.decision.round, 5);
  assert.equal(out.decision.forcedAccept, true);
  assert.equal(out.decision.ended, true);
  assert.equal(out.decision.accepted, true);
  assert.equal(out.decision.approved, false);
  assert.equal(out.decision.action, 'force-accept');
  assert.equal(out.decision.shouldRevise, false);
  assert.equal(out.decision.shouldSubmitToCritic, false);
  assert.deepEqual(out.decision.acceptedResponse, { content: 'draft-1' });
  const after = recordCriticFeedback(state, { approved: false });
  assert.equal(after.decision.round, 5);
  assert.equal(after.decision.forcedAccept, true);
});

test('negative', () => {
  let low = initState('negative-low', { limit: 5, enabled: true });
  for (let i = 1; i <= 4; i += 1) {
    const lowOut = recordCriticFeedback(low, { approved: false });
    low = lowOut.state;
    assert.equal(lowOut.decision.round, i);
    assert.equal(lowOut.decision.forcedAccept, false);
    assert.equal(lowOut.decision.ended, false);
    assert.equal(lowOut.decision.shouldRevise, true);
  }
  let off = initState('negative-off', { limit: 5, enabled: false });
  let out = recordAgentResponse(off, { content: 'draft-off' });
  off = out.state;
  for (let i = 1; i <= 6; i += 1) {
    out = recordCriticFeedback(off, { approved: false });
    off = out.state;
    assert.equal(out.decision.round, i);
    assert.equal(out.decision.forcedAccept, false);
    assert.equal(out.decision.ended, false);
    assert.equal(out.decision.accepted, false);
    assert.equal(out.decision.shouldRevise, true);
    assert.equal(out.decision.action, 'revise');
  }
});

test('critic-approval', () => {
  let state = initState('approval-session', { limit: 5, enabled: true });
  let out = recordAgentResponse(state, { content: 'draft-app' });
  state = out.state;
  out = recordCriticFeedback(state, { approved: false });
  state = out.state;
  assert.equal(out.decision.shouldRevise, true);
  out = recordCriticFeedback(state, { approved: false });
  state = out.state;
  assert.equal(out.decision.shouldRevise, true);
  out = recordCriticFeedback(state, { approved: true });
  assert.equal(out.decision.round, 3);
  assert.equal(out.decision.approved, true);
  assert.equal(out.decision.forcedAccept, false);
  assert.equal(out.decision.ended, true);
  assert.equal(out.decision.accepted, true);
  assert.equal(out.decision.action, 'accept');
  assert.equal(out.decision.shouldRevise, false);
  assert.deepEqual(out.decision.acceptedResponse, { content: 'draft-app' });
});

test('initial-decision', () => {
  const state = initState('initial-session', { limit: 5, enabled: true });
  const decision = getDecision(state);
  assert.equal(decision.round, 0);
  assert.equal(decision.ended, false);
  assert.equal(decision.accepted, false);
  assert.equal(decision.shouldRevise, true);
  assert.equal(decision.action, 'revise');
});

test('config-and-feedback-validation', () => {
  assert.deepEqual(normalizeConfig({}, { limit: 5, enabled: true }), { limit: 5, enabled: true });
  assert.deepEqual(normalizeConfig({ limit: null, enabled: null }, { limit: 5, enabled: true }), { limit: 5, enabled: true });
  assert.throws(() => normalizeConfig({ limit: 0 }), /limit/);
  assert.throws(() => normalizeConfig({ limit: 2.5 }), /limit/);
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled/);
  assert.throws(() => normalizeConfig({ limit: '5' }), /limit/);
  const state = initState('validation-session', { limit: 2, enabled: true });
  assert.throws(() => recordCriticFeedback(state, { approved: 'yes' }), /approved/);
  assert.throws(() => initState('', { limit: 2, enabled: true }), /sessionId/);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('criticFeedbackRoundLimit');
  assert.ok(service, 'criticFeedbackRoundLimit service is not registered');
  assert.equal(typeof service.recordCriticFeedback, 'function');
  assert.equal(typeof service.recordAgentResponse, 'function');
  assert.equal(typeof service.configure, 'function');
  assert.equal(typeof service.clear, 'function');
  const rid = globalThis.crypto.randomUUID();
  const sid = 'critic-limit-runtime-' + rid;
  const sidOff = 'critic-limit-runtime-off-' + rid;
  const sidApp = 'critic-limit-runtime-app-' + rid;
  try {
    service.configure(sid, { limit: 5, enabled: true });
    const expectedResponse = { text: 'synthetic-response', roundId: rid };
    let decision = service.recordAgentResponse(sid, expectedResponse);
    assert.equal(decision.shouldRevise, true);
    for (let i = 1; i <= 4; i += 1) {
      decision = service.recordCriticFeedback(sid, { approved: false });
      assert.equal(decision.round, i);
      assert.equal(decision.forcedAccept, false);
      assert.equal(decision.ended, false);
      assert.equal(decision.shouldRevise, true);
    }
    decision = service.recordCriticFeedback(sid, { approved: false });
    assert.equal(decision.round, 5);
    assert.equal(decision.forcedAccept, true);
    assert.equal(decision.ended, true);
    assert.equal(decision.accepted, true);
    assert.equal(decision.approved, false);
    assert.equal(decision.action, 'force-accept');
    assert.equal(decision.shouldRevise, false);
    assert.equal(decision.shouldSubmitToCritic, false);
    assert.deepEqual(decision.acceptedResponse, expectedResponse);
    const after = service.recordCriticFeedback(sid, { approved: false });
    assert.equal(after.round, 5);
    assert.equal(after.forcedAccept, true);
    assert.equal(after.shouldRevise, false);
    service.configure(sidOff, { limit: 5, enabled: false });
    service.recordAgentResponse(sidOff, { text: 'synthetic-off', roundId: rid });
    let offDecision;
    for (let i = 1; i <= 5; i += 1) {
      offDecision = service.recordCriticFeedback(sidOff, { approved: false });
    }
    assert.equal(offDecision.round, 5);
    assert.equal(offDecision.forcedAccept, false);
    assert.equal(offDecision.ended, false);
    assert.equal(offDecision.accepted, false);
    assert.equal(offDecision.shouldRevise, true);
    service.configure(sidApp, { limit: 5, enabled: true });
    service.recordAgentResponse(sidApp, { text: 'approved-response', roundId: rid });
    service.recordCriticFeedback(sidApp, { approved: false });
    service.recordCriticFeedback(sidApp, { approved: false });
    const appDecision = service.recordCriticFeedback(sidApp, { approved: true });
    assert.equal(appDecision.round, 3);
    assert.equal(appDecision.approved, true);
    assert.equal(appDecision.forcedAccept, false);
    assert.equal(appDecision.ended, true);
    assert.equal(appDecision.action, 'accept');
    assert.equal(appDecision.shouldRevise, false);
  } finally {
    service.clear(sid);
    service.clear(sidOff);
    service.clear(sidApp);
  }
}

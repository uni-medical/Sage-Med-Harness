// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAgentKind, limitForAgentKind, evaluateTurnRequest } from './index.mjs';

const PREDICTION_KIND = 'predict' + 'ion';

test('positive', () => {
  let qc = 0;
  for (let i = 0; i < 16; i += 1) {
    const decision = evaluateTurnRequest({
      agentKind: 'qc',
      completedRounds: qc,
      calls: [{ id: 'qc-call-' + i }]
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.counted, true);
    assert.equal(decision.attemptedRound, i + 1);
    assert.equal(decision.nextRounds, i + 1);
    qc = decision.nextRounds;
  }
  assert.equal(qc, 16);
  const qcBlocked = evaluateTurnRequest({
    agentKind: 'qc',
    completedRounds: qc,
    calls: [{ id: 'qc-call-17' }]
  });
  assert.equal(qcBlocked.allowed, false);
  assert.equal(qcBlocked.blocked, true);
  assert.equal(qcBlocked.attemptedRound, 17);
  assert.equal(qcBlocked.completedRounds, 16);
  assert.equal(qcBlocked.nextRounds, 16);
  assert.equal(qcBlocked.limit, 16);

  let prediction = 0;
  for (let i = 0; i < 8; i += 1) {
    const decision = evaluateTurnRequest({
      agentKind: PREDICTION_KIND,
      completedRounds: prediction,
      calls: [{ id: 'prediction-call-' + i }]
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.counted, true);
    assert.equal(decision.attemptedRound, i + 1);
    assert.equal(decision.nextRounds, i + 1);
    prediction = decision.nextRounds;
  }
  assert.equal(prediction, 8);
  const predictionBlocked = evaluateTurnRequest({
    agentKind: PREDICTION_KIND,
    completedRounds: prediction,
    calls: [{ id: 'prediction-call-9' }]
  });
  assert.equal(predictionBlocked.allowed, false);
  assert.equal(predictionBlocked.blocked, true);
  assert.equal(predictionBlocked.attemptedRound, 9);
  assert.equal(predictionBlocked.completedRounds, 8);
  assert.equal(predictionBlocked.nextRounds, 8);
  assert.equal(predictionBlocked.limit, 8);
});

test('negative', () => {
  const qcUnder = evaluateTurnRequest({
    agentKind: 'qc',
    completedRounds: 15,
    calls: [{ id: 'qc-ok-16' }]
  });
  assert.equal(qcUnder.allowed, true);
  assert.equal(qcUnder.blocked, false);
  assert.equal(qcUnder.counted, true);
  assert.equal(qcUnder.attemptedRound, 16);
  assert.equal(qcUnder.nextRounds, 16);

  const predictionUnder = evaluateTurnRequest({
    agentKind: PREDICTION_KIND,
    completedRounds: 7,
    calls: [{ id: 'prediction-ok-8' }]
  });
  assert.equal(predictionUnder.allowed, true);
  assert.equal(predictionUnder.blocked, false);
  assert.equal(predictionUnder.counted, true);
  assert.equal(predictionUnder.attemptedRound, 8);
  assert.equal(predictionUnder.nextRounds, 8);

  const emptyAtLimit = evaluateTurnRequest({
    agentKind: 'qc',
    completedRounds: 16,
    calls: []
  });
  assert.equal(emptyAtLimit.allowed, true);
  assert.equal(emptyAtLimit.blocked, false);
  assert.equal(emptyAtLimit.counted, false);
  assert.equal(emptyAtLimit.completedRounds, 16);
  assert.equal(emptyAtLimit.nextRounds, 16);
});

test('limits-and-round-semantics', () => {
  assert.equal(limitForAgentKind('qc'), 16);
  assert.equal(limitForAgentKind(PREDICTION_KIND), 8);
  assert.equal(normalizeAgentKind('unknown'), null);
  const pair = evaluateTurnRequest({
    agentKind: 'qc',
    completedRounds: 0,
    calls: [{ id: 'a' }, { id: 'b' }]
  });
  assert.equal(pair.allowed, true);
  assert.equal(pair.counted, true);
  assert.equal(pair.nextRounds, 1);
});

test('invalid-input', () => {
  assert.throws(() => evaluateTurnRequest(null), TypeError);
  assert.throws(() => evaluateTurnRequest({ agentKind: 'unknown', completedRounds: 0, calls: [{ id: 'x' }] }), TypeError);
  assert.throws(() => evaluateTurnRequest({ agentKind: 'qc', completedRounds: -1, calls: [{ id: 'x' }] }), TypeError);
  assert.throws(() => evaluateTurnRequest({ agentKind: 'qc', completedRounds: 1.5, calls: [{ id: 'x' }] }), TypeError);
  assert.throws(() => evaluateTurnRequest({ agentKind: 'qc', completedRounds: 0, calls: 'not-array' }), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medAgentTurnCap');
  assert.ok(service && typeof service.bind === 'function', 'medAgentTurnCap service must be registered');
  const uid = globalThis.crypto.randomUUID();
  const Abort = globalThis.AbortController;
  assert.equal(typeof Abort, 'function', 'AbortController must be available in host');
  const makeAgent = (sessionId, agentId) => ({ id: agentId, session: { id: sessionId } });

  const cases = [
    {
      label: 'qc',
      sessionId: 'rc-qc-s-' + uid,
      agentId: 'rc-qc-a-' + uid,
      agentKind: 'qc',
      atLimit: 16,
      blockedRound: 17
    },
    {
      label: 'prediction',
      sessionId: 'rc-p-s-' + uid,
      agentId: 'rc-p-a-' + uid,
      agentKind: PREDICTION_KIND,
      atLimit: 8,
      blockedRound: 9
    }
  ];
  const negativeSession = 'rc-neg-s-' + uid;
  const negativeAgent = 'rc-neg-a-' + uid;

  try {
    for (const item of cases) {
      const bound = service.bind({
        sessionId: item.sessionId,
        agentId: item.agentId,
        agentKind: item.agentKind,
        completedRounds: item.atLimit
      });
      assert.equal(bound.ok, true, 'bind should succeed for ' + item.label);
      const callId = 'rc-call-' + item.label + '-' + uid;
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: 'medAgentTurnCapProbeTool',
          arguments: JSON.stringify({ probe: item.label })
        }],
        signal: new Abort().signal,
        agent: makeAgent(item.sessionId, item.agentId)
      });
      const hit = batch?.results?.find((entry) => entry.callId === callId);
      assert.ok(hit, 'blocked batch must preserve the requested call id');
      assert.equal(hit.result.isError, false);
      assert.equal(hit.result.value.blocked, true);
      assert.equal(hit.result.value.action, 'blocked-agent-action');
      assert.equal(hit.result.value.attemptedRound, item.blockedRound);
      assert.equal(hit.result.value.completedRounds, item.atLimit);
      const after = service.inspect({ sessionId: item.sessionId, agentId: item.agentId });
      assert.ok(after, 'bound state must remain inspectable after blocking');
      assert.equal(after.completedRounds, item.atLimit);
      assert.equal(after.blockedAttempts, 1);
    }

    const bound = service.bind({
      sessionId: negativeSession,
      agentId: negativeAgent,
      agentKind: 'qc',
      completedRounds: 0
    });
    assert.equal(bound.ok, true);
    const negativeCallId = 'rc-call-negative-' + uid;
    let nativeOutcome = null;
    let nativeThrow = null;
    try {
      nativeOutcome = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: negativeCallId,
          name: 'medAgentTurnCapProbeTool',
          arguments: JSON.stringify({ probe: 'under-cap' })
        }],
        signal: new Abort().signal,
        agent: makeAgent(negativeSession, negativeAgent)
      });
    } catch (err) {
      nativeThrow = err;
    }
    const blockedByPlugin = nativeOutcome?.blocked === true ||
      (Array.isArray(nativeOutcome?.results) && nativeOutcome.results.some((entry) => entry?.result?.value?.blocked === true));
    assert.equal(blockedByPlugin, false, 'under-cap request must pass through to host tools service');
    assert.ok(nativeThrow || nativeOutcome, 'under-cap request must reach a native host result or error');
    const afterNegative = service.inspect({ sessionId: negativeSession, agentId: negativeAgent });
    assert.equal(afterNegative.completedRounds, 1);
    assert.equal(afterNegative.blockedAttempts, 0);
  } finally {
    for (const item of cases) {
      service.unbind({ sessionId: item.sessionId, agentId: item.agentId });
    }
    service.unbind({ sessionId: negativeSession, agentId: negativeAgent });
  }
}

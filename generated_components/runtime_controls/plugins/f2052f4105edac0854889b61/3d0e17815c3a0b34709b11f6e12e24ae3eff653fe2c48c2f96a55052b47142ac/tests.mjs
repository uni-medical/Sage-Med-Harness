// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRunState,
  stageUpdate,
  evaluatePending,
  evaluateStopGate
} from './index.mjs';

test('positive', () => {
  const runA = createRunState();
  const acceptedA = stageUpdate(runA, 'run-pos-a', {
    report: 'synthetic consensus A',
    round: 1,
    maxRounds: 3,
    stableConsensus: false
  }, undefined);
  assert.deepEqual(acceptedA, {
    accepted: true,
    runId: 'run-pos-a',
    round: 1,
    maxRounds: 3,
    awaitTurnEnd: true
  });
  const firstA = evaluatePending(runA, 'run-pos-a');
  assert.deepEqual(firstA, {
    action: 'continue',
    nextRoundRequest: {
      type: 'next-round-request',
      runId: 'run-pos-a',
      round: 2,
      previousRound: 1,
      maxRounds: 3,
      report: 'synthetic consensus A'
    }
  });
  assert.deepEqual(evaluatePending(runA, 'run-pos-a'), { action: 'noop' });

  const runB = createRunState();
  const acceptedB = stageUpdate(runB, 'run-pos-b', {
    report: 'synthetic consensus B',
    round: 0,
    maxRounds: 3,
    stableConsensus: true
  }, undefined);
  assert.equal(acceptedB.accepted, true);
  const stopB = evaluatePending(runB, 'run-pos-b');
  assert.deepEqual(stopB, {
    action: 'terminate',
    termination: {
      type: 'iteration-termination',
      runId: 'run-pos-b',
      round: 0,
      maxRounds: 3,
      stableConsensus: true,
      reason: 'stable-consensus',
      report: 'synthetic consensus B'
    }
  });
  assert.equal(runB.terminated, true);
  assert.equal(runB.nextRoundRequest, null);
  assert.deepEqual(evaluatePending(runB, 'run-pos-b'), { action: 'noop' });
  assert.deepEqual(stageUpdate(runB, 'run-pos-b', {
    report: 'synthetic consensus B2',
    round: 1,
    maxRounds: 3,
    stableConsensus: false
  }, undefined), { accepted: false, reason: 'iteration-terminated' });

  const runC = createRunState();
  const acceptedC = stageUpdate(runC, 'run-pos-c', {
    report: 'synthetic consensus C',
    round: 3,
    maxRounds: 3,
    stableConsensus: false
  }, undefined);
  assert.equal(acceptedC.accepted, true);
  const stopC = evaluatePending(runC, 'run-pos-c');
  assert.deepEqual(stopC, {
    action: 'terminate',
    termination: {
      type: 'iteration-termination',
      runId: 'run-pos-c',
      round: 3,
      maxRounds: 3,
      stableConsensus: false,
      reason: 'max-rounds',
      report: 'synthetic consensus C'
    }
  });
  assert.deepEqual(evaluatePending(runC, 'run-pos-c'), { action: 'noop' });

  assert.deepEqual(evaluateStopGate({ round: 2, maxRounds: 3, stableConsensus: false }), { action: 'continue', nextRound: 3 });
  assert.deepEqual(evaluateStopGate({ round: 3, maxRounds: 3, stableConsensus: false }), { action: 'terminate', reason: 'max-rounds' });
  assert.deepEqual(evaluateStopGate({ round: 3, maxRounds: 3, stableConsensus: true }), { action: 'terminate', reason: 'stable-consensus+max-rounds' });
});

test('negative', () => {
  const bypassedRun = createRunState();
  const accepted = stageUpdate(bypassedRun, 'run-neg-a', {
    report: 'synthetic consensus N',
    round: 3,
    maxRounds: 3,
    stableConsensus: true
  }, undefined);
  assert.equal(accepted.accepted, true);
  assert.equal(bypassedRun.terminated, false);
  assert.equal(bypassedRun.termination, null);
  assert.equal(bypassedRun.nextRoundRequest, null);
  assert.deepEqual(evaluatePending(createRunState(), 'run-neg-b'), { action: 'noop' });
  const noPendingRun = createRunState();
  noPendingRun.current = {
    report: 'synthetic consensus N',
    round: 3,
    maxRounds: 3,
    stableConsensus: true
  };
  assert.deepEqual(evaluatePending(noPendingRun, 'run-neg-c'), { action: 'noop' });
  assert.equal(noPendingRun.terminated, false);
  assert.equal(noPendingRun.termination, null);
  assert.equal(noPendingRun.nextRoundRequest, null);
});

test('edge-and-validation', () => {
  assert.deepEqual(evaluateStopGate({ round: 0, maxRounds: 0, stableConsensus: false }), { action: 'terminate', reason: 'max-rounds' });
  assert.deepEqual(evaluateStopGate({ round: 0, maxRounds: 1, stableConsensus: false }), { action: 'continue', nextRound: 1 });
  assert.deepEqual(evaluateStopGate({ round: 1, maxRounds: 2, stableConsensus: true }), { action: 'terminate', reason: 'stable-consensus' });
  assert.throws(() => evaluateStopGate(null), TypeError);
  assert.throws(() => evaluateStopGate({ round: -1, maxRounds: 2, stableConsensus: false }), TypeError);
  assert.throws(() => evaluateStopGate({ round: 0, maxRounds: 1.5, stableConsensus: false }), TypeError);
  assert.throws(() => evaluateStopGate({ round: 0, maxRounds: 2, stableConsensus: 'yes' }), TypeError);

  const missingRun = createRunState();
  assert.deepEqual(stageUpdate(missingRun, 'run-edge-a', {
    report: 'synthetic consensus E',
    round: 0,
    stableConsensus: false
  }, undefined), { accepted: false, reason: 'missing-maxRounds' });

  const configRun = createRunState();
  assert.deepEqual(stageUpdate(configRun, 'run-edge-b', {
    report: 'synthetic consensus E',
    round: 0,
    maxRounds: 2,
    stableConsensus: false
  }, 3), { accepted: false, reason: 'maxRounds-conflict' });
  const acceptedConfig = stageUpdate(configRun, 'run-edge-b', {
    report: 'synthetic consensus E',
    round: 0,
    maxRounds: 3,
    stableConsensus: false
  }, 3);
  assert.equal(acceptedConfig.accepted, true);
  const configDecision = evaluatePending(configRun, 'run-edge-b');
  assert.equal(configDecision.action, 'continue');
  assert.equal(configDecision.nextRoundRequest.maxRounds, 3);

  const fixedRun = createRunState();
  assert.equal(stageUpdate(fixedRun, 'run-edge-c', {
    report: 'synthetic consensus F',
    round: 0,
    maxRounds: 2,
    stableConsensus: false
  }, undefined).accepted, true);
  assert.equal(evaluatePending(fixedRun, 'run-edge-c').action, 'continue');
  assert.deepEqual(stageUpdate(fixedRun, 'run-edge-c', {
    report: 'synthetic consensus F2',
    round: 1,
    maxRounds: 3,
    stableConsensus: false
  }, undefined), { accepted: false, reason: 'maxRounds-conflict' });
  assert.equal(stageUpdate(fixedRun, 'run-edge-c', {
    report: 'synthetic consensus F2',
    round: 1,
    stableConsensus: false
  }, undefined).accepted, true);
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect.get('marchIterationGate');
  assert.ok(
    gate && typeof gate.submitUpdate === 'function' && typeof gate.flushPending === 'function',
    'marchIterationGate service is not registered'
  );
  const uniqueId = () => globalThis.crypto.randomUUID();
  const runIds = [];
  const submitViaTool = async (payload) => {
    const callId = uniqueId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'march_iteration_gate_submit', arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for callId ' + callId);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  try {
    const continueId = uniqueId();
    runIds.push(continueId);
    const accepted = await submitViaTool({
      runId: continueId,
      report: 'synthetic consensus one',
      round: 1,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(accepted.accepted, true, accepted.reason);
    assert.equal(accepted.awaitTurnEnd, true);
    const next = await gate.flushPending(continueId);
    assert.equal(next.action, 'continue');
    assert.equal(next.nextRoundRequest.type, 'next-round-request');
    assert.equal(next.nextRoundRequest.round, 2);
    assert.equal(next.nextRoundRequest.report, 'synthetic consensus one');
    const again = await gate.flushPending(continueId);
    assert.equal(again.action, 'noop');

    const stopId = uniqueId();
    runIds.push(stopId);
    const acceptedStop = await submitViaTool({
      runId: stopId,
      report: 'synthetic consensus two',
      round: 0,
      maxRounds: 3,
      stableConsensus: true
    });
    assert.equal(acceptedStop.accepted, true, acceptedStop.reason);
    const stopped = await gate.flushPending(stopId);
    assert.equal(stopped.action, 'terminate');
    assert.equal(stopped.termination.type, 'iteration-termination');
    assert.equal(stopped.termination.reason, 'stable-consensus');
    assert.equal(stopped.termination.report, 'synthetic consensus two');
    assert.equal(stopped.nextRoundRequest, undefined);
    const blocked = await submitViaTool({
      runId: stopId,
      report: 'synthetic consensus two B',
      round: 1,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.reason, 'iteration-terminated');

    const maxId = uniqueId();
    runIds.push(maxId);
    const acceptedMax = await submitViaTool({
      runId: maxId,
      report: 'synthetic consensus three',
      round: 2,
      maxRounds: 2,
      stableConsensus: false
    });
    assert.equal(acceptedMax.accepted, true, acceptedMax.reason);
    const atMax = await gate.flushPending(maxId);
    assert.equal(atMax.action, 'terminate');
    assert.equal(atMax.termination.reason, 'max-rounds');
  } finally {
    if (gate && typeof gate.clearRun === 'function') {
      for (const runId of runIds) {
        gate.clearRun(runId);
      }
    }
  }
}
// LOCKED: false
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSearchState, evaluateCandidate, gateStatus, relativeFinalTccError } from './index.mjs';

function candidate(searchId, candidateId, predictedFinalTcc, hardTargetSatisfied, observedFinalTcc = 100) {
  return { searchId, candidateId, predictedFinalTcc, observedFinalTcc, hardTargetSatisfied };
}

function dispose(handle) {
  if (typeof handle === 'function') handle();
  else if (handle && typeof handle.dispose === 'function') handle.dispose();
}

test('positive', () => {
  const state = createSearchState('positive-search');
  const result = evaluateCandidate(state, candidate('positive-search', 'p1', 101.9, true));
  assert.equal(result.decision.ok, true);
  assert.equal(result.decision.withinThreshold, true);
  assert.equal(result.decision.hardTargetSatisfied, true);
  assert.equal(result.decision.accepted, true);
  assert.equal(result.decision.shouldStop, true);
  assert.equal(result.decision.retainedBest, true);
  assert.equal(result.decision.alreadyStopped, false);
  assert.equal(result.state.stopped, true);
  assert.equal(result.state.accepted, true);
  assert.equal(result.state.acceptedCandidate.candidateId, 'p1');
  assert.equal(result.state.best.candidateId, 'p1');
  assert.equal(gateStatus(result.state, 'positive-search').continueSearch, false);
});

test('negative', () => {
  const state = createSearchState('negative-search');
  const result = evaluateCandidate(state, candidate('negative-search', 'n1', 101.9, true), { ruleEnabled: false });
  assert.equal(result.decision.ok, true);
  assert.equal(result.decision.ruleEnabled, false);
  assert.equal(result.decision.accepted, false);
  assert.equal(result.decision.shouldStop, false);
  assert.equal(result.decision.retainedBest, false);
  assert.equal(result.state, state);
  assert.equal(result.state.stopped, false);
  assert.equal(result.state.best, null);
  assert.equal(result.state.evaluatedCount, 0);
  assert.equal(gateStatus(result.state, 'negative-search').continueSearch, true);
});

test('threshold boundary and hard gate', () => {
  let state = createSearchState('boundary-search');
  const above = evaluateCandidate(state, candidate('boundary-search', 'b1', 102.0001, true));
  assert.equal(above.decision.withinThreshold, false);
  assert.equal(above.decision.accepted, false);
  assert.equal(above.decision.shouldStop, false);
  assert.equal(above.decision.retainedBest, true);
  assert.equal(gateStatus(above.state, 'boundary-search').continueSearch, true);
  const exact = evaluateCandidate(above.state, candidate('boundary-search', 'b2', 102, true));
  assert.equal(exact.decision.withinThreshold, true);
  assert.equal(exact.decision.accepted, true);
  assert.equal(exact.decision.shouldStop, true);
  assert.equal(exact.decision.retainedBest, true);
  assert.equal(exact.state.best.candidateId, 'b2');
  const hardFailed = evaluateCandidate(createSearchState('hard-false'), candidate('hard-false', 'hf1', 102, false));
  assert.equal(hardFailed.decision.withinThreshold, true);
  assert.equal(hardFailed.decision.accepted, false);
  assert.equal(hardFailed.decision.retainedBest, false);
  assert.equal(hardFailed.state.best, null);
  assert.equal(hardFailed.state.stopped, false);
});

test('lowest error retention and stop idempotence', () => {
  let state = createSearchState('retain-search');
  let result = evaluateCandidate(state, candidate('retain-search', 'r1', 102.5, true));
  assert.equal(result.decision.retainedBest, true);
  assert.equal(result.state.best.candidateId, 'r1');
  result = evaluateCandidate(result.state, candidate('retain-search', 'r2', 101.9, false));
  assert.equal(result.decision.withinThreshold, true);
  assert.equal(result.decision.retainedBest, false);
  assert.equal(result.state.best.candidateId, 'r1');
  result = evaluateCandidate(result.state, candidate('retain-search', 'r3', 102.2, true));
  assert.equal(result.decision.retainedBest, true);
  assert.equal(result.state.best.candidateId, 'r3');
  result = evaluateCandidate(result.state, candidate('retain-search', 'r4', 101.5, true));
  assert.equal(result.decision.accepted, true);
  assert.equal(result.state.best.candidateId, 'r4');
  assert.equal(result.state.acceptedCandidate.candidateId, 'r4');
  assert.equal(result.state.evaluatedCount, 4);
  const stopped = evaluateCandidate(result.state, candidate('retain-search', 'r5', 100.1, true));
  assert.equal(stopped.decision.alreadyStopped, true);
  assert.equal(stopped.decision.accepted, false);
  assert.equal(stopped.decision.shouldStop, true);
  assert.equal(stopped.state, result.state);
  assert.equal(stopped.state.best.candidateId, 'r4');
  assert.equal(stopped.state.evaluatedCount, 4);
  let tie = evaluateCandidate(createSearchState('tie-search'), candidate('tie-search', 't1', 102.5, true));
  tie = evaluateCandidate(tie.state, candidate('tie-search', 't2', 102.5, true));
  assert.equal(tie.decision.retainedBest, false);
  assert.equal(tie.state.best.candidateId, 't1');
});

test('invalid input and relative error formula', () => {
  const error = relativeFinalTccError(102, 100);
  assert.ok(error !== null && Math.abs(error - 2) < 1e-9, `unexpected error ${error}`);
  assert.equal(relativeFinalTccError(100, 0), null);
  assert.equal(relativeFinalTccError(-1, 100), null);
  const state = createSearchState('invalid-search');
  const badObserved = evaluateCandidate(state, candidate('invalid-search', 'i1', 100, true, 0));
  assert.equal(badObserved.decision.ok, false);
  assert.equal(badObserved.state, state);
  const badHard = evaluateCandidate(state, { searchId: 'invalid-search', candidateId: 'i2', predictedFinalTcc: 100, observedFinalTcc: 100 });
  assert.equal(badHard.decision.ok, false);
  const other = evaluateCandidate(state, candidate('other-search', 'i3', 100, true));
  assert.equal(other.decision.ok, false);
  let threw = false;
  try {
    createSearchState('bad-threshold', 0);
  } catch {
    threw = true;
  }
  assert.equal(threw, true);
});

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const acceptSearchId = 'rc-accept-' + runId;
  const continueSearchId = 'rc-continue-' + runId;
  const acceptedSignals = [];
  const stopSignals = [];
  let offAccepted = null;
  let offStop = null;

  async function callTool(name, args, suffix) {
    const callId = 'rc-' + runId + '-' + suffix;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute 必须返回 results');
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, '未返回工具 ' + name + ' 的结果');
    return hit.result;
  }

  async function callValue(name, args, suffix) {
    const result = await callTool(name, args, suffix);
    assert.equal(result.isError, false, result.error?.message);
    return result.value;
  }

  try {
    offAccepted = ctx.on('medTccThreshold/accepted', payload => {
      if (payload?.searchId === acceptSearchId) acceptedSignals.push(payload);
    });
    offStop = ctx.on('medTccThreshold/stopSearch', payload => {
      if (payload?.searchId === acceptSearchId) stopSignals.push(payload);
    });

    const gateBefore = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-0');
    assert.equal(gateBefore.continueSearch, true);

    const below = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-1', predictedFinalTcc: 102.5, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'eval-1');
    assert.equal(below.withinThreshold, false);
    assert.equal(below.accepted, false);
    assert.equal(below.shouldStop, false);
    assert.equal(below.retainedBest, true);
    const gateAfterBelow = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-1');
    assert.equal(gateAfterBelow.continueSearch, true);
    assert.equal(gateAfterBelow.best.candidateId, 'acc-1');
    assert.ok(Math.abs(gateAfterBelow.best.relativeError - 2.5) < 1e-9, '最低误差候选误差应为 2.5%');
    assert.equal(acceptedSignals.length, 0);
    assert.equal(stopSignals.length, 0);

    const hardFailed = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-2', predictedFinalTcc: 101.9, observedFinalTcc: 100, hardTargetSatisfied: false
    }, 'eval-2');
    assert.equal(hardFailed.withinThreshold, true);
    assert.equal(hardFailed.accepted, false);
    assert.equal(hardFailed.retainedBest, false);
    const gateAfterHardFailed = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-2');
    assert.equal(gateAfterHardFailed.continueSearch, true);
    assert.equal(gateAfterHardFailed.best.candidateId, 'acc-1');

    const exact = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-3', predictedFinalTcc: 102, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'eval-3');
    assert.equal(exact.withinThreshold, true);
    assert.equal(exact.accepted, true);
    assert.equal(exact.shouldStop, true);
    assert.equal(exact.retainedBest, true);
    const gateAfterAccept = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-3');
    assert.equal(gateAfterAccept.continueSearch, false);
    assert.equal(gateAfterAccept.stopped, true);
    assert.equal(gateAfterAccept.acceptedCandidate.candidateId, 'acc-3');
    assert.equal(gateAfterAccept.best.candidateId, 'acc-3');
    assert.equal(acceptedSignals.length, 1);
    assert.equal(stopSignals.length, 1);
    assert.equal(acceptedSignals[0].candidateId, 'acc-3');
    assert.equal(stopSignals[0].candidateId, 'acc-3');

    const afterStop = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-4', predictedFinalTcc: 100.1, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'eval-4');
    assert.equal(afterStop.alreadyStopped, true);
    assert.equal(afterStop.accepted, false);
    assert.equal(stopSignals.length, 1);
    const gateAfterStop = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-4');
    assert.equal(gateAfterStop.continueSearch, false);
    assert.equal(gateAfterStop.best.candidateId, 'acc-3');

    const isolated = await callValue('medTccThresholdGate', { searchId: continueSearchId }, 'gate-iso');
    assert.equal(isolated.continueSearch, true);
    assert.equal(isolated.best, null);

    const invalidItem = await callTool('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'bad-1', predictedFinalTcc: 100, observedFinalTcc: 100
    }, 'eval-bad');
    assert.equal(invalidItem.isError, true);
    assert.ok(invalidItem.error, '缺少硬性目标状态时必须作为参数错误拒绝');
  } finally {
    dispose(offAccepted);
    dispose(offStop);
    const service = ctx.reflect.get('medTccThreshold');
    if (service && typeof service.clear === 'function') {
      service.clear({ searchId: acceptSearchId });
      service.clear({ searchId: continueSearchId });
    }
  }
}

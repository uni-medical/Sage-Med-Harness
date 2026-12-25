// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, validateControlParams, evaluateTrigger, checkTermination, createSubgoalPlaceholder, applyStepEvent } from './index.mjs';

let localSequence = 0;
function localId(prefix) {
  localSequence += 1;
  return prefix + ':local:' + String(localSequence);
}

function baseParams() {
  return {
    lowConfidenceMax: 0.4,
    highUncertaintyMin: 0.7,
    sufficentConsistencyMin: 0.9,
    maxReasoningDepth: 3
  };
}

test('surface', () => {
  assert.equal(name, 'adaptive-evidence-loop-control');
  assert.equal(inject.length, 1);
  assert.equal(inject[0], 'tools');
});

test('positive', () => {
  const runId = localId('positive');
  const params = baseParams();
  const first = applyStepEvent({
    runId,
    enabled: true,
    stepResult: { confidence: 0.2, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.4, nodeRef: 'synthetic-node-1' },
    actionStepPool: [],
    hypotheses: [{ id: 'h1' }],
    depth: 0,
    controlParams: params
  }, null);
  assert.equal(first.output.accepted, true);
  assert.equal(first.output.loopStatus, 'continue');
  assert.equal(first.output.addedSubgoals.length, 1);
  assert.equal(first.output.actionStepPool.length, 1);
  assert.equal(first.output.trace.length, 1);
  assert.ok(first.nextState !== null);
  assert.equal(first.nextState.actionStepPool.length, 1);
  assert.equal(first.output.addedSubgoals[0].kind, 'adaptive-evidence-loop-control/subgoal-placeholder');
  assert.equal(first.output.addedSubgoals[0].status, 'pending');
  assert.equal(first.output.addedSubgoals[0].content, null);
  assert.equal(first.output.addedSubgoals[0].trigger.lowConfidence, true);
  assert.equal(first.output.addedSubgoals[0].trigger.highUncertainty, false);
  assert.equal(first.output.trace[0].evidenceGraph.consistency, 0.4);
  assert.equal(first.output.trace[0].insertedSubgoals.length, 1);
  assert.equal(first.output.trace[0].terminationReason, null);

  const second = applyStepEvent({
    runId,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.9 },
    actionStepPool: first.output.actionStepPool,
    hypotheses: [{ id: 'h1' }],
    depth: 1,
    controlParams: params
  }, first.nextState);
  assert.equal(second.output.loopStatus, 'terminated');
  assert.equal(second.output.addedSubgoals.length, 0);
  assert.equal(second.output.actionStepPool.length, 1);
  assert.equal(second.output.terminationReason, 'sufficient-consistency');
  assert.equal(second.output.trace.length, 2);
  assert.equal(second.output.trace[1].terminationCondition.kind, 'consistency');
  assert.ok(second.nextState !== null);

  const third = applyStepEvent({
    runId,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.1 },
    actionStepPool: second.output.actionStepPool,
    hypotheses: [{ id: 'h1' }],
    depth: 2,
    controlParams: params
  }, second.nextState);
  assert.equal(third.output.loopStatus, 'terminated');
  assert.equal(third.output.addedSubgoals.length, 0);
  assert.equal(third.output.actionStepPool.length, 1);
  assert.equal(third.nextState, null);
});

test('negative', () => {
  const params = baseParams();
  const disabled = applyStepEvent({
    runId: localId('negative-disabled'),
    enabled: false,
    stepResult: { confidence: 0.2, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.2 },
    actionStepPool: [],
    hypotheses: [{ id: 'h1' }],
    depth: 0,
    controlParams: params
  }, null);
  assert.equal(disabled.output.loopStatus, 'disabled');
  assert.equal(disabled.output.addedSubgoals.length, 0);
  assert.equal(disabled.output.actionStepPool.length, 0);
  assert.equal(disabled.output.trace.length, 0);
  assert.equal(disabled.nextState, null);

  const noTrigger = applyStepEvent({
    runId: localId('negative-no-low-confidence'),
    enabled: true,
    stepResult: { confidence: 0.8, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.2 },
    actionStepPool: [],
    hypotheses: [{ id: 'h1' }],
    depth: 0,
    controlParams: params
  }, null);
  assert.equal(noTrigger.output.loopStatus, 'continue');
  assert.equal(noTrigger.output.addedSubgoals.length, 0);
  assert.equal(noTrigger.output.actionStepPool.length, 0);
  assert.equal(noTrigger.output.trace.length, 1);
  assert.equal(noTrigger.output.trace[0].trigger.triggered, false);
  assert.ok(noTrigger.nextState !== null);
});

test('thresholds and validation', () => {
  const params = baseParams();
  const bounday = evaluateTrigger({ confidence: 0.4, uncertainty: 0.7 }, params);
  assert.equal(bounday.lowConfidence, true);
  assert.equal(bounday.highUncertainty, true);
  assert.equal(bounday.triggered, true);
  const below = evaluateTrigger({ confidence: 0.4001, uncertainty: 0.6999 }, params);
  assert.equal(below.triggered, false);
  const consistent = checkTermination({ consistency: 0.9 }, 0, params);
  assert.equal(consistent.terminated, true);
  assert.equal(consistent.reason, 'sufficient-consistency');
  const tooDeep = checkTermination({ consistency: 0.1 }, 3, params);
  assert.equal(tooDeep.terminated, true);
  assert.equal(tooDeep.reason, 'max-reasoning-depth');
  const pending = checkTermination({ consistency: 0.1 }, 2, params);
  assert.equal(pending.terminated, false);
  const missing = validateControlParams({ lowConfidenceMax: 0.4, highUncertaintyMin: 0.7, sufficentConsistencyMin: 0.9 });
  assert.equal(missing.ok, false);
  assert.equal(missing.missing.length, 1);
  assert.equal(missing.missing[0], 'controlParams.maxReasoningDepth');
  const stopped = applyStepEvent({
    runId: localId('missing-depth'),
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.1 },
    actionStepPool: [],
    hypotheses: [],
    depth: 0,
    controlParams: { lowConfidenceMax: 0.4, highUncertaintyMin: 0.7, sufficentConsistencyMin: 0.9 }
  }, null);
  assert.equal(stopped.output.accepted, false);
  assert.equal(stopped.output.loopStatus, 'stopped');
  assert.equal(stopped.output.addedSubgoals.length, 0);
  assert.equal(stopped.output.missingConfig.length, 1);
  assert.equal(stopped.output.missingConfig[0], 'controlParams.maxReasoningDepth');
  assert.equal(stopped.nextState, null);
  const placeholder = createSubgoalPlaceholder('run-x', 2, { lowConfidence: false, highUncertainty: true }, 5);
  assert.equal(placeholder.kind, 'adaptive-evidence-loop-control/subgoal-placeholder');
  assert.equal(placeholder.id, 'run-x:subgoal:5');
  assert.equal(placeholder.insertedAtDepth, 2);
  assert.equal(placeholder.trigger.highUncertainty, true);
  assert.equal(placeholder.content, null);
});

test('json string input', () => {
  const params = baseParams();
  const result = applyStepEvent({
    runId: localId('json-string'),
    enabled: true,
    stepResult: JSON.stringify({ confidence: 0.1, uncertainty: 0.1 }),
    evidenceGraph: JSON.stringify({ consistency: 0.2 }),
    actionStepPool: JSON.stringify([]),
    hypotheses: JSON.stringify([{ id: 'h1' }]),
    depth: 0,
    controlParams: JSON.stringify(params)
  }, null);
  assert.equal(result.output.accepted, true);
  assert.equal(result.output.addedSubgoals.length, 1);
  assert.equal(result.output.actionStepPool.length, 1);
  const bad = applyStepEvent({
    runId: localId('json-bad'),
    enabled: true,
    stepResult: '{bad-json',
    evidenceGraph: { consistency: 0.2 },
    actionStepPool: [],
    hypotheses: [],
    depth: 0,
    controlParams: params
  }, null);
  assert.equal(bad.output.accepted, false);
  assert.equal(bad.output.loopStatus, 'stopped');
  assert.ok(bad.output.invalidConfig.indexOf('stepResult') >= 0);
});

export async function runtimeCheck(ctx, assert) {
  const stepTool = 'adaptive-evidence-loop-control_step';
  const inspectTool = 'adaptive-evidence-loop-control_inspect';
  const newId = (prefix) => prefix + ':' + globalThis.crypto.randomUUID();
  const newSignal = () => {
    const Controller = typeof AbortController !== 'undefined' ? AbortController : globalThis.AbortController;
    return new Controller().signal;
  };
  async function callTool(toolName, input) {
    const callId = newId('call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: newSignal()
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message);
    return item.value;
  }
  const params = baseParams();
  const positiveRun = newId('adaptive-positive');
  const first = await callTool(stepTool, {
    runId: positiveRun,
    enabled: true,
    stepResult: { confidence: 0.2, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.25 },
    actionStepPool: [],
    hypotheses: [{ id: 'h-runtime-a' }],
    depth: 0,
    controlParams: params
  });
  assert.equal(first.accepted, true);
  assert.equal(first.loopStatus, 'continue');
  assert.equal(first.addedSubgoals.length, 1);
  assert.equal(first.actionStepPool.length, 1);
  assert.equal(first.trace.length, 1);
  assert.equal(first.terminationReason, null);
  const seenPositive = await callTool(inspectTool, { runId: positiveRun });
  assert.equal(seenPositive.found, true);
  assert.equal(seenPositive.loopStatus, 'active');
  assert.equal(seenPositive.terminated, false);
  assert.equal(seenPositive.actionStepPool.length, 1);
  assert.equal(seenPositive.trace.length, 1);
  assert.equal(seenPositive.actionStepPool[0].kind, 'adaptive-evidence-loop-control/subgoal-placeholder');

  const negativeRun = newId('adaptive-negative');
  const off = await callTool(stepTool, {
    runId: negativeRun,
    enabled: false,
    stepResult: { confidence: 0.2, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.25 },
    actionStepPool: [],
    hypotheses: [{ id: 'h-runtime-b' }],
    depth: 0,
    controlParams: params
  });
  assert.equal(off.loopStatus, 'disabled');
  assert.equal(off.addedSubgoals.length, 0);
  assert.equal(off.actionStepPool.length, 0);
  assert.equal(off.trace.length, 0);
  const seenNegative = await callTool(inspectTool, { runId: negativeRun });
  assert.equal(seenNegative.found, false);
  assert.equal(seenNegative.actionStepPool.length, 0);

  const term = await callTool(stepTool, {
    runId: positiveRun,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.9 },
    actionStepPool: first.actionStepPool,
    hypotheses: [{ id: 'h-runtime-a' }],
    depth: 1,
    controlParams: params
  });
  assert.equal(term.loopStatus, 'terminated');
  assert.equal(term.addedSubgoals.length, 0);
  assert.equal(term.actionStepPool.length, 1);
  assert.equal(term.terminationReason, 'sufficient-consistency');
  assert.equal(term.trace.length, 2);
  const seenTerm = await callTool(inspectTool, { runId: positiveRun });
  assert.equal(seenTerm.terminated, true);
  assert.equal(seenTerm.loopStatus, 'terminated');
  assert.equal(seenTerm.actionStepPool.length, 1);
  assert.equal(seenTerm.trace.length, 2);
  const afterTerm = await callTool(stepTool, {
    runId: positiveRun,
    enabled: true,
    stepResult: { confidence: 0.1, uncertainty: 0.1 },
    evidenceGraph: { consistency: 0.1 },
    actionStepPool: term.actionStepPool,
    hypotheses: [{ id: 'h-runtime-a' }],
    depth: 2,
    controlParams: params
  });
  assert.equal(afterTerm.loopStatus, 'terminated');
  assert.equal(afterTerm.addedSubgoals.length, 0);
  assert.equal(afterTerm.actionStepPool.length, 1);
}
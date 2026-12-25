// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAbsoluteFloorGate, toolName } from './index.mjs';

const testedOptions = [
  { optionId: 'pretrained', score: 0.479 },
  { optionId: 'tent', score: 0.508 }
];
const attempted = [{ adjustment: 'tent' }];
const evidence = [{ metric: 'synthetic AUROC', value: 0.508 }];

function runGate(floor, testResults = testedOptions, supportingEvidence = evidence) {
  const deploymentContract = { siteRef: 'synthetic-site' };
  if (floor !== undefined) deploymentContract.absolutePerformanceFloor = floor;
  return evaluateAbsoluteFloorGate({
    deploymentContract: deploymentContract,
    testResults: testResults,
    attemptedAdjustments: attempted,
    supportingEvidence: supportingEvidence
  });
}

test('positive', () => {
  const value = runGate(0.6);
  assert.equal(value.deploymentDecision.safeStop, true);
  assert.equal(value.deploymentDecision.action, 'safe-stop');
  assert.equal(value.deploymentDecision.absolutePerformanceFloorSet, true);
  assert.equal(value.deploymentDecision.absolutePerformanceFloorMet, false);
  assert.equal(value.deploymentDecision.bestTestedScore, 0.508);
  assert.equal(value.deploymentPackage, null);
  assert.ok(value.safeStopReport);
  assert.equal(value.safeStopReport.kind, 'med-absolute-floor-safe-stop-report');
  assert.equal(value.safeStopReport.absolutePerformanceFloor, 0.6);
  assert.equal(value.safeStopReport.bestTestedScore, 0.508);
  assert.equal(value.safeStopReport.testedOptionCount, 2);
  assert.deepEqual(value.safeStopReport.attemptedAdjustments, attempted);
  assert.deepEqual(value.safeStopReport.supportingEvidence, evidence);
});

test('negative', () => {
  const value = runGate(undefined);
  assert.equal(value.deploymentDecision.safeStop, false);
  assert.equal(value.deploymentDecision.action, 'continue-to-replacement-gate');
  assert.equal(value.deploymentDecision.absolutePerformanceFloorSet, false);
  assert.equal(value.deploymentDecision.absolutePerformanceFloorMet, null);
  assert.equal(value.deploymentDecision.bestTestedScore, 0.508);
  assert.equal(value.safeStopReport, null);
  assert.equal(value.deploymentPackage, null);
});

test('floor equality is met and does not stop', () => {
  const value = runGate(0.508);
  assert.equal(value.deploymentDecision.absolutePerformanceFloorMet, true);
  assert.equal(value.deploymentDecision.safeStop, false);
  assert.equal(value.deploymentDecision.action, 'continue-to-replacement-gate');
  assert.equal(value.safeStopReport, null);
});

test('floor one step above best score stops', () => {
  const value = runGate(0.509);
  assert.equal(value.deploymentDecision.absolutePerformanceFloorMet, false);
  assert.equal(value.deploymentDecision.safeStop, true);
  assert.equal(value.deploymentDecision.action, 'safe-stop');
});

test('one option meeting the floor prevents safe stop', () => {
  const value = runGate(0.5, [{ score: 0.499 }, { score: 0.5 }, { score: 0.45 }]);
  assert.equal(value.deploymentDecision.bestTestedScore, 0.5);
  assert.equal(value.deploymentDecision.absolutePerformanceFloorMet, true);
  assert.equal(value.deploymentDecision.safeStop, false);
  assert.equal(value.safeStopReport, null);
});

test('null floor is treated as unset', () => {
  const value = runGate(null);
  assert.equal(value.deploymentDecision.absolutePerformanceFloorSet, false);
  assert.equal(value.deploymentDecision.safeStop, false);
  assert.equal(value.safeStopReport, null);
});

test('supporting evidence may be an object', () => {
  const objectEvidence = { metric: 'synthetic AUROC', value: 0.508 };
  const value = runGate(0.6, testedOptions, objectEvidence);
  assert.equal(value.deploymentDecision.safeStop, true);
  assert.deepEqual(value.safeStopReport.supportingEvidence, objectEvidence);
});

test('non-numeric floor is rejected', () => {
  assert.throws(() => runGate('0.6'), Error);
});

test('empty tested options are rejected', () => {
  assert.throws(() => runGate(0.6, []), Error);
});

test('missing or non-finite score is rejected', () => {
  assert.throws(() => runGate(0.6, [{ optionId: 'missing-score' }]), Error);
  assert.throws(() => runGate(0.6, [{ score: 1 / 0 }]), Error);
  assert.throws(() => runGate(0.6, [{ score: 0 / 0 }]), Error);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx?.tools, 'tools service unavailable');
  const probe = globalThis.crypto.randomUUID();
  const stopCallId = globalThis.crypto.randomUUID();
  const proceedCallId = globalThis.crypto.randomUUID();
  const attempts = [{ adjustment: 'tent', probe: probe }];
  const supportingEvidence = [{ metric: 'synthetic AUROC', value: 0.508, probe: probe }];
  const testResults = [
    { optionId: 'pretrained', score: 0.479 },
    { optionId: 'tent', score: 0.508 }
  ];
  const stopPayload = {
    deploymentContract: { siteRef: probe, absolutePerformanceFloor: 0.6 },
    testResults: testResults,
    attemptedAdjustments: attempts,
    supportingEvidence: supportingEvidence
  };
  const proceedPayload = {
    deploymentContract: { siteRef: probe },
    testResults: testResults,
    attemptedAdjustments: attempts,
    supportingEvidence: supportingEvidence
  };
  const batch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: stopCallId, name: toolName, arguments: JSON.stringify(stopPayload) },
      { type: 'tool-call', id: proceedCallId, name: toolName, arguments: JSON.stringify(proceedPayload) }
    ],
    signal: new AbortController().signal
  });
  const stopHit = batch.results.find((item) => item.callId === stopCallId);
  assert.ok(stopHit, 'safe-stop call result missing');
  const stopItem = stopHit.result;
  assert.equal(stopItem.isError, false, stopItem.error?.message);
  const stopValue = stopItem.value;
  assert.equal(stopValue?.deploymentDecision?.safeStop, true, 'set unmet floor must safe-stop even when the candidate improves on pretrained');
  assert.equal(stopValue.deploymentDecision.action, 'safe-stop');
  assert.equal(stopValue.deploymentDecision.absolutePerformanceFloorSet, true);
  assert.equal(stopValue.deploymentDecision.absolutePerformanceFloorMet, false);
  assert.equal(stopValue.deploymentPackage, null);
  assert.ok(stopValue.safeStopReport, 'safe-stop report missing');
  assert.equal(stopValue.safeStopReport.kind, 'med-absolute-floor-safe-stop-report');
  assert.deepEqual(stopValue.safeStopReport.attemptedAdjustments, attempts);
  assert.deepEqual(stopValue.safeStopReport.supportingEvidence, supportingEvidence);
  const proceedHit = batch.results.find((item) => item.callId === proceedCallId);
  assert.ok(proceedHit, 'continue call result missing');
  const proceedItem = proceedHit.result;
  assert.equal(proceedItem.isError, false, proceedItem.error?.message);
  const proceedValue = proceedItem.value;
  assert.equal(proceedValue?.deploymentDecision?.safeStop, false);
  assert.equal(proceedValue.deploymentDecision.action, 'continue-to-replacement-gate');
  assert.equal(proceedValue.deploymentDecision.absolutePerformanceFloorSet, false);
  assert.equal(proceedValue.deploymentDecision.absolutePerformanceFloorMet, null);
  assert.equal(proceedValue.safeStopReport, null);
}

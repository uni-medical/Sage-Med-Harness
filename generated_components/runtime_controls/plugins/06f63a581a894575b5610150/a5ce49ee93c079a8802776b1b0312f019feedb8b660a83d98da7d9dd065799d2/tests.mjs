// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, toolName, evaluateTermination, apply } from './index.mjs';

const passedState = {
  qcPassed: true,
  missingFields: [{ category: 'image_related' }],
  currentRound: 1,
  maxRounds: 5
};

test('positive', () => {
  const result = evaluateTermination(passedState);
  assert.equal(result.terminate, true, 'QC passed state must terminate');
  assert.deepEqual(result.reasons, ['qc_passed']);
  assert.equal(result.disabled, false);
});

test('negative', () => {
  const result = evaluateTermination(passedState, { enable: false });
  assert.equal(result.terminate, false, 'disabled guard must not terminate');
  assert.deepEqual(result.reasons, []);
  assert.equal(result.disabled, true);
});

test('module_contract', () => {
  assert.equal(name, 'qc-iteration-termination-guards');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
  assert.equal(typeof toolName, 'string');
});

test('admin_only_missing_terminates', () => {
  const result = evaluateTermination({
    qcPassed: false,
    missingFields: [{ category: 'admin_required' }],
    currentRound: 1,
    maxRounds: 4
  });
  assert.equal(result.terminate, true);
  assert.deepEqual(result.reasons, ['all_missing_non_image_evidenceable']);
});

test('image_related_missing_continues', () => {
  const result = evaluateTermination({
    qcPassed: false,
    missingFields: [{ category: 'image_related' }],
    currentRound: 1,
    maxRounds: 4
  });
  assert.equal(result.terminate, false);
  assert.deepEqual(result.reasons, []);
});

test('mixed_missing_continues', () => {
  const result = evaluateTermination({
    qcPassed: false,
    missingFields: [
      { category: 'image_related' },
      { category: 'admin_required' }
    ],
    currentRound: 2,
    maxRounds: 4
  });
  assert.equal(result.terminate, false);
  assert.deepEqual(result.reasons, []);
});

test('budget_reached_terminates_at_T', () => {
  const result = evaluateTermination({
    qcPassed: false,
    missingFields: [{ category: 'image_related' }],
    currentRound: 4,
    maxRounds: 4
  });
  assert.equal(result.terminate, true);
  assert.deepEqual(result.reasons, ['round_budget_reached']);
});

test('one_round_before_T_continues', () => {
  const result = evaluateTermination({
    qcPassed: false,
    missingFields: [{ category: 'image_related' }],
    currentRound: 3,
    maxRounds: 4
  });
  assert.equal(result.terminate, false);
  assert.deepEqual(result.reasons, []);
});

test('empty_missing_is_non_image_evidenceable', () => {
  const result = evaluateTermination({
    qcPassed: false,
    missingFields: [],
    currentRound: 1,
    maxRounds: 4
  });
  assert.equal(result.terminate, true);
  assert.deepEqual(result.reasons, ['all_missing_non_image_evidenceable']);
});

test('all_matching_conditions_are_reported', () => {
  const result = evaluateTermination({
    qcPassed: true,
    missingFields: [],
    currentRound: 4,
    maxRounds: 4
  });
  assert.equal(result.terminate, true);
  assert.deepEqual(result.reasons, [
    'qc_passed',
    'all_missing_non_image_evidenceable',
    'round_budget_reached'
  ]);
});

test('invalid_inputs_fail_closed', () => {
  assert.throws(() => evaluateTermination({ qcPassed: false, missingFields: [], currentRound: 1 }), TypeError);
  assert.throws(() => evaluateTermination({ qcPassed: false, missingFields: [], currentRound: 1, maxRounds: 0 }), RangeError);
  assert.throws(() => evaluateTermination({ qcPassed: false, missingFields: [], currentRound: 0, maxRounds: 3 }), RangeError);
  assert.throws(() => evaluateTermination({ qcPassed: false, missingFields: 'none', currentRound: 1, maxRounds: 3 }), TypeError);
  assert.throws(() => evaluateTermination({ qcPassed: false, missingFields: [{ category: 'other' }], currentRound: 1, maxRounds: 3 }), TypeError);
  assert.throws(() => evaluateTermination({ qcPassed: 'yes', missingFields: [], currentRound: 1, maxRounds: 3 }), TypeError);
  assert.throws(() => evaluateTermination({ qcPassed: false, missingFields: [], currentRound: 1, maxRounds: 3 }, { enable: 'yes' }), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const registered = definitions.some((definition) => definition && definition.name === toolName);
  assert.equal(registered, true, 'guard tool must be registered');

  const triggerId = globalThis.crypto.randomUUID();
  const continueId = globalThis.crypto.randomUUID();
  const triggerReport = { text: 'synthetic current report', id: triggerId };
  const continueReport = { text: 'synthetic continuing draft', id: continueId };

  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: triggerId,
        name: toolName,
        arguments: JSON.stringify({
          qcPassed: false,
          missingFields: [{ category: 'admin_required' }],
          currentRound: 1,
          maxRounds: 5,
          currentReport: triggerReport
        })
      },
      {
        type: 'tool-call',
        id: continueId,
        name: toolName,
        arguments: JSON.stringify({
          qcPassed: false,
          missingFields: [{ category: 'image_related' }],
          currentRound: 1,
          maxRounds: 5,
          currentReport: continueReport
        })
      }
    ],
    signal: new AbortController().signal
  });

  const triggerHit = batch.results.find((item) => item.callId === triggerId);
  assert.ok(triggerHit, 'trigger call result missing');
  const triggerItem = triggerHit.result;
  assert.equal(triggerItem.isError, false, triggerItem.error?.message);
  const triggered = triggerItem.value;
  assert.equal(triggered.terminate, true);
  assert.deepEqual(triggered.reasons, ['all_missing_non_image_evidenceable']);
  assert.equal(triggered.disabled, false);
  assert.deepEqual(triggered.report, triggerReport);

  const continueHit = batch.results.find((item) => item.callId === continueId);
  assert.ok(continueHit, 'continue call result missing');
  const continueItem = continueHit.result;
  assert.equal(continueItem.isError, false, continueItem.error?.message);
  const continued = continueItem.value;
  assert.equal(continued.terminate, false);
  assert.deepEqual(continued.reasons, []);
  assert.deepEqual(continued.report, continueReport);
}

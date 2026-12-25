// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REQUIRED_SPEC_IDS,
  createGatingState,
  evaluateExtractionGate,
  listMissingSpecs,
  recordSpecification
} from './index.mjs';

const ALL_IDS = [
  'reporting_standard',
  'primary_estimand',
  'time_zero',
  'eligibility_lookback_windows',
  'follow_up',
  'censoring',
  'competing_risks',
  'immortal_time_bias_check'
];

test('required spec list matches paper fields', () => {
  assert.deepEqual([...REQUIRED_SPEC_IDS], ALL_IDS);
});

test('positive', () => {
  const partial = { specs: { reporting_standard: 'aggregate-only reporting standard' } };
  const decision = evaluateExtractionGate(partial, true);
  assert.equal(decision.allowed, false);
  assert.equal(decision.intercepted, true);
  assert.deepEqual(decision.missingSpecs, ALL_IDS.slice(1));
  assert.ok(typeof decision.reason === 'string' && decision.reason.includes('primary_estimand'));

  let state = partial;
  for (const specId of ALL_IDS.slice(1)) {
    state = recordSpecification(state, specId, 'synthetic explicit: ' + specId);
  }
  const allowed = evaluateExtractionGate(state, true);
  assert.equal(allowed.enabled, true);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.intercepted, false);
  assert.deepEqual(allowed.missingSpecs, []);
  assert.equal(allowed.reason, null);
});

test('negative', () => {
  const partial = { specs: { reporting_standard: 'aggregate-only reporting standard' } };
  assert.equal(listMissingSpecs(partial).length, 7);
  const decision = evaluateExtractionGate(partial, false);
  assert.equal(decision.enabled, false);
  assert.equal(decision.allowed, true);
  assert.equal(decision.intercepted, false);
  assert.deepEqual(decision.missingSpecs, []);
  assert.equal(decision.reason, null);
});

test('one missing boundary still blocks', () => {
  let state = createGatingState();
  for (const specId of ALL_IDS) {
    if (specId !== 'time_zero') state = recordSpecification(state, specId, 'value for ' + specId);
  }
  const blocked = evaluateExtractionGate(state, true);
  assert.equal(blocked.allowed, false);
  assert.deepEqual(blocked.missingSpecs, ['time_zero']);

  const complete = recordSpecification(state, 'time_zero', 'cohort entry date');
  const allowed = evaluateExtractionGate(complete, true);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.intercepted, false);
});

test('empty, whitespace and unknown entries do not satisfy missing specs', () => {
  const blankSpecs = {};
  for (const specId of ALL_IDS) blankSpecs[specId] = 'value';
  blankSpecs.time_zero = '   ';
  const blankDecision = evaluateExtractionGate({ specs: blankSpecs }, true);
  assert.equal(blankDecision.allowed, false);
  assert.deepEqual(blankDecision.missingSpecs, ['time_zero']);

  const extraSpecs = {};
  for (const specId of ALL_IDS) {
    if (specId !== 'follow_up') extraSpecs[specId] = 'value';
  }
  extraSpecs.follow_up_extra = 'unknown field must not help';
  const extraDecision = evaluateExtractionGate({ specs: extraSpecs }, true);
  assert.deepEqual(extraDecision.missingSpecs, ['follow_up']);

  const structuredSpecs = {};
  for (const specId of ALL_IDS) structuredSpecs[specId] = 'value';
  structuredSpecs.censoring = { note: 'structured value is not an explicit string' };
  const structuredDecision = evaluateExtractionGate({ specs: structuredSpecs }, true);
  assert.deepEqual(structuredDecision.missingSpecs, ['censoring']);
});

test('invalid session state reports every spec missing', () => {
  assert.deepEqual(evaluateExtractionGate(null, true).missingSpecs, ALL_IDS);
  assert.deepEqual(evaluateExtractionGate({ specs: null }, true).missingSpecs, ALL_IDS);
  assert.deepEqual(evaluateExtractionGate({ specs: ['x'] }, true).missingSpecs, ALL_IDS);
  assert.deepEqual(listMissingSpecs(undefined), ALL_IDS);
});

test('recordSpecification keeps one state representation and rejects invalid input', () => {
  const initial = createGatingState();
  const next = recordSpecification(initial, 'reporting_standard', '  aggregate-only  ');
  assert.deepEqual(initial, { specs: {} });
  assert.deepEqual(next, { specs: { reporting_standard: 'aggregate-only' } });
  assert.throws(() => recordSpecification(initial, 'unknown_spec', 'x'));
  assert.throws(() => recordSpecification(initial, 'time_zero', '   '));
  assert.throws(() => recordSpecification(initial, 'time_zero', 123));
});

export async function runtimeCheck(ctx, assert) {
  const token = 'rc-' + globalThis.crypto.randomUUID();
  const requestId = 'req-' + globalThis.crypto.randomUUID();
  const signal = new AbortController().signal;

  async function call(name, args) {
    const id = 'call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      signal
    });
    const hit = batch.results.find(r => r.callId === id);
    assert.ok(hit, 'missing tool result for ' + name);
    return hit.result;
  }

  const recordTool = 'pre-extraction-spec-gate-record';
  const requestTool = 'pre-extraction-spec-gate-request';

  const blocked = await call(requestTool, { requestId, sessionToken: token });
  const blockedReason = blocked.isError
    ? String(blocked.error?.message ?? blocked.error ?? '')
    : String(blocked.value?.reason ?? blocked.value?.message ?? '');
  assert.ok(blockedReason.includes('reporting_standard'), 'blocked result must name missing specs: ' + blockedReason);
  assert.ok(
    blocked.isError === true || blocked.value?.allowed === false || typeof blocked.value?.reason === 'string',
    'incomplete request must be intercepted'
  );
  assert.ok(blocked.value?.extractionStageEntered !== true, 'blocked request must not enter extraction stage');

  let lastRecord;
  for (const specId of ALL_IDS) {
    lastRecord = await call(recordTool, {
      specId,
      specification: 'explicit synthetic specification for ' + specId,
      sessionToken: token
    });
    assert.equal(lastRecord.isError, false, lastRecord.error?.message);
    assert.equal(lastRecord.value?.recorded, specId, 'record result should echo spec id');
  }
  assert.equal(lastRecord.value?.readyForExtraction, true, 'all explicit specs should make the session ready');
  assert.deepEqual(lastRecord.value?.missingSpecs, []);

  const allowed = await call(requestTool, { requestId, sessionToken: token });
  assert.equal(allowed.isError, false, allowed.error?.message);
  assert.equal(allowed.value?.allowed, true);
  assert.equal(allowed.value?.intercepted, false);
  assert.equal(allowed.value?.extractionStageEntered, true);
  assert.equal(allowed.value?.requestId, requestId);
  assert.deepEqual(allowed.value?.missingSpecs, []);
}

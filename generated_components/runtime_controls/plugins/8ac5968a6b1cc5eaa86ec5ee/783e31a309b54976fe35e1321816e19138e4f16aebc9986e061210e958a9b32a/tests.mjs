// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name as pluginName, planCachedRiskReuse, readCachedRiskProbability } from './index.mjs';

test('positive', () => {
  const cache = { 'syn-pos': 0.045 };
  const request = { id: 'req-pos', objectId: 'syn-pos', consumer: 'detail', fullReportRequired: true };
  const out = planCachedRiskReuse({ active: true, cache, request });
  assert.deepEqual(out, {
    requestId: 'req-pos',
    objectId: 'syn-pos',
    consumer: 'detail',
    blocked: false,
    scoreSource: 'batch-screening-cache',
    fromCache: true,
    riskScore: 0.045,
    riskPredictionAction: 'not-run-cache-hit',
    downstreamSteps: [{
      step: 'full-report-generation',
      via: 'existing-downstream-report-flow',
      requestId: 'req-pos',
      objectId: 'syn-pos',
      consumer: 'detail',
      riskScore: 0.045
    }]
  });
  assert.deepEqual(cache, { 'syn-pos': 0.045 });
});

test('negative', () => {
  const cache = { 'syn-neg': 0.045 };
  const request = { id: 'req-neg', objectId: 'syn-neg', consumer: 'detail', fullReportRequired: true };
  const out = planCachedRiskReuse({ active: false, cache, request });
  assert.deepEqual(out, {
    requestId: 'req-neg',
    objectId: 'syn-neg',
    consumer: 'detail',
    blocked: false,
    scoreSource: 'rule-inactive',
    fromCache: false,
    riskScore: null,
    riskPredictionAction: 'rerun-required',
    downstreamSteps: []
  });
});

test('all consumers share cached score and only requested full report is scheduled', () => {
  const cache = { 'syn-shared': 0.052 };
  ['dashboard', 'report-summary', 'audit'].forEach((consumer) => {
    const out = planCachedRiskReuse({
      active: true,
      cache,
      request: { id: `req-${consumer}`, objectId: 'syn-shared', consumer, fullReportRequired: false }
    });
    assert.equal(out.riskScore, 0.052);
    assert.equal(out.fromCache, true);
    assert.equal(out.scoreSource, 'batch-screening-cache');
    assert.equal(out.riskPredictionAction, 'not-run-cache-hit');
    assert.equal(out.downstreamSteps.length, 0);
  });
  const detail = planCachedRiskReuse({
    active: true,
    cache,
    request: { id: 'req-detail', objectId: 'syn-shared', consumer: 'detail', fullReportRequired: true }
  });
  assert.equal(detail.riskScore, 0.052);
  assert.equal(detail.downstreamSteps.length, 1);
  assert.equal(detail.downstreamSteps[0].step, 'full-report-generation');
});

test('missing and invalid cache blocks without fallback', () => {
  const request = { id: 'req-block', objectId: 'syn-missing', consumer: 'detail', fullReportRequired: true };
  const missing = planCachedRiskReuse({ active: true, cache: {}, request });
  assert.deepEqual(missing, {
    requestId: 'req-block',
    objectId: 'syn-missing',
    consumer: 'detail',
    blocked: true,
    scoreSource: null,
    fromCache: false,
    riskScore: null,
    riskPredictionAction: 'not-run-cache-unavailable',
    reason: 'cache-missing',
    downstreamSteps: []
  });
  const invalidValues = [1.2, -0.01, NaN, '0.05', null, 1e999];
  for (let index = 0; index < invalidValues.length; index += 1) {
    const invalid = planCachedRiskReuse({
      active: true,
      cache: { 'syn-missing': invalidValues[index] },
      request
    });
    assert.equal(invalid.blocked, true);
    assert.equal(invalid.reason, 'cache-invalid');
    assert.equal(invalid.scoreSource, null);
    assert.equal(invalid.fromCache, false);
    assert.equal(invalid.riskScore, null);
    assert.equal(invalid.riskPredictionAction, 'not-run-cache-unavailable');
    assert.equal(invalid.downstreamSteps.length, 0);
  }
});

test('cache reader accepts closed range and rejects malformed cache input', () => {
  assert.deepEqual(readCachedRiskProbability({ 'b-0': 0 }, 'b-0'), { found: true, valid: true, prob: 0, reason: null });
  assert.deepEqual(readCachedRiskProbability({ 'b-1': 1 }, 'b-1'), { found: true, valid: true, prob: 1, reason: null });
  assert.deepEqual(readCachedRiskProbability({}, 'b-missing'), { found: false, valid: false, prob: null, reason: 'cache-missing' });
  assert.deepEqual(readCachedRiskProbability({ 'b-bad': 1.01 }, 'b-bad'), { found: true, valid: false, prob: null, reason: 'cache-invalid' });
  assert.throws(() => readCachedRiskProbability([], 'o'), TypeError);
  assert.throws(() => readCachedRiskProbability({}, ''), TypeError);
});

test('malformed request and active flag are rejected', () => {
  const cache = { 'syn-x': 0.04 };
  assert.throws(() => planCachedRiskReuse({ active: true, cache, request: { id: 'x', objectId: 'syn-x', consumer: 'unknown', fullReportRequired: false } }), TypeError);
  assert.throws(() => planCachedRiskReuse({ active: true, cache, request: { id: '', objectId: 'syn-x', consumer: 'detail', fullReportRequired: false } }), TypeError);
  assert.throws(() => planCachedRiskReuse({ active: true, cache, request: { id: 'x', objectId: 'syn-x', consumer: 'detail', fullReportRequired: 'yes' } }), TypeError);
  assert.throws(() => planCachedRiskReuse({ active: 'yes', cache, request: { id: 'x', objectId: 'syn-x', consumer: 'detail', fullReportRequired: false } }), TypeError);
  assert.throws(() => planCachedRiskReuse({ active: true, cache: [], request: { id: 'x', objectId: 'syn-x', consumer: 'detail', fullReportRequired: false } }), TypeError);
});

export async function runtimeCheck(ctx, assert) {
  const run = globalThis.crypto.randomUUID();
  const objectId = `syn-${run}`;
  const probability = 0.052;
  const cache = { [objectId]: probability };
  const requests = [
    { id: `${run}-dashboard`, objectId, consumer: 'dashboard', fullReportRequired: false },
    { id: `${run}-summary`, objectId, consumer: 'report-summary', fullReportRequired: false },
    { id: `${run}-audit`, objectId, consumer: 'audit', fullReportRequired: false },
    { id: `${run}-detail`, objectId, consumer: 'detail', fullReportRequired: true }
  ];
  const calls = requests.map((request, index) => ({
    type: 'tool-call',
    id: `${run}-call-${index}`,
    name: pluginName,
    arguments: JSON.stringify({ cache, request })
  }));
  const missingCallId = `${run}-call-missing`;
  calls.push({
    type: 'tool-call',
    id: missingCallId,
    name: pluginName,
    arguments: JSON.stringify({
      cache: {},
      request: { id: `${run}-missing`, objectId, consumer: 'detail', fullReportRequired: true }
    })
  });
  const invalidCallId = `${run}-call-invalid`;
  calls.push({
    type: 'tool-call',
    id: invalidCallId,
    name: pluginName,
    arguments: JSON.stringify({
      cache: { [objectId]: 1.2 },
      request: { id: `${run}-invalid`, objectId, consumer: 'dashboard', fullReportRequired: false }
    })
  });
  const batch = await ctx.tools.execute({ calls, signal: new AbortController().signal });
  assert.ok(batch && batch.results, 'tool batch missing results');
  for (let index = 0; index < requests.length; index += 1) {
    const hit = batch.results.find((entry) => entry.callId === `${run}-call-${index}`);
    assert.ok(hit, `missing result for call ${index}`);
    const item = hit.result;
    assert.ok(item, `missing item for call ${index}`);
    assert.equal(item.isError, false, item.error?.message);
    const value = item.value;
    assert.ok(value, `missing value for call ${index}`);
    assert.equal(value.blocked, false);
    assert.equal(value.fromCache, true);
    assert.equal(value.scoreSource, 'batch-screening-cache');
    assert.equal(value.riskScore, probability);
    assert.equal(value.riskPredictionAction, 'not-run-cache-hit');
    if (index < 3) {
      assert.equal(value.downstreamSteps.length, 0);
    } else {
      assert.equal(value.downstreamSteps.length, 1);
      assert.equal(value.downstreamSteps[0].step, 'full-report-generation');
      assert.equal(value.downstreamSteps[0].via, 'existing-downstream-report-flow');
      assert.equal(value.downstreamSteps[0].riskScore, probability);
    }
  }
  const missingHit = batch.results.find((entry) => entry.callId === missingCallId);
  assert.ok(missingHit, 'missing blocked-cache result');
  const missingItem = missingHit.result;
  assert.ok(missingItem, 'missing blocked-cache item');
  assert.equal(missingItem.isError, false, missingItem.error?.message);
  const missingValue = missingItem.value;
  assert.ok(missingValue, 'missing blocked-cache value');
  assert.equal(missingValue.blocked, true);
  assert.equal(missingValue.reason, 'cache-missing');
  assert.equal(missingValue.riskScore, null);
  assert.equal(missingValue.riskPredictionAction, 'not-run-cache-unavailable');
  assert.equal(missingValue.downstreamSteps.length, 0);
  const invalidHit = batch.results.find((entry) => entry.callId === invalidCallId);
  assert.ok(invalidHit, 'missing invalid-cache result');
  const invalidItem = invalidHit.result;
  assert.ok(invalidItem, 'missing invalid-cache item');
  assert.equal(invalidItem.isError, false, invalidItem.error?.message);
  const invalidValue = invalidItem.value;
  assert.ok(invalidValue, 'missing invalid-cache value');
  assert.equal(invalidValue.blocked, true);
  assert.equal(invalidValue.reason, 'cache-invalid');
  assert.equal(invalidValue.riskScore, null);
  assert.equal(invalidValue.downstreamSteps.length, 0);
}

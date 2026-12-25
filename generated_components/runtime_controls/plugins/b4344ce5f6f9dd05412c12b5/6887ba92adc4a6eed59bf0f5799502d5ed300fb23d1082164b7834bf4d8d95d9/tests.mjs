// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recordRoiGrounding,
  evaluateRoiDependency,
  gateRegionalCall,
  completeRegionalAnalysis,
} from './index.mjs';

test('positive', () => {
  const failed = recordRoiGrounding({ entries: [] }, { planIndex: 1, status: 'failed', failure: 'roi-not-found' });
  assert.equal(failed.entry.status, 'grounding_failed');
  const gated = gateRegionalCall(failed.state, 2, true);
  assert.equal(gated.decision.allow, false);
  assert.equal(gated.decision.reasonCode, 'no-valid-preceding-roi-grounding');
  const chain = gated.state.entries;
  assert.equal(chain.length, 2);
  const skip = chain[1];
  assert.equal(skip.action, 'regional_analysis');
  assert.equal(skip.status, 'dependency_skipped');
  assert.equal(skip.dependencySkipped, true);
  assert.equal(skip.failure, 'roi-not-found');
  assert.equal(skip.spatialScope, 'unavailable');
});

test('negative', () => {
  const failed = recordRoiGrounding({ entries: [] }, { planIndex: 1, status: 'failed', failure: 'roi-not-found' });
  const gated = gateRegionalCall(failed.state, 2, false);
  assert.equal(gated.decision.allow, true);
  assert.equal(gated.state.entries.length, 1);
  const completed = completeRegionalAnalysis(failed.state, 2, false);
  assert.equal(completed.executed, true);
  assert.equal(completed.state.entries.length, 2);
  const executed = completed.entry;
  assert.equal(executed.status, 'executed');
  assert.equal(executed.dependencySkipped, false);
  assert.equal(executed.reason, 'dependency-enforcement-disabled');
  assert.equal(completed.state.entries.some(entry => entry.status === 'dependency_skipped'), false);
});

test('valid roi grounding allows regional execution', () => {
  const grounded = recordRoiGrounding({ entries: [] }, { planIndex: 1, status: 'valid', roi: { x: 1, y: 2, width: 3, height: 4 } });
  assert.equal(grounded.entry.spatialScope, 'localized');
  const gated = gateRegionalCall(grounded.state, 2, true);
  assert.equal(gated.decision.allow, true);
  assert.equal(gated.state.entries.length, 1);
  const done = completeRegionalAnalysis(grounded.state, 2, true);
  assert.equal(done.executed, true);
  assert.equal(done.state.entries.length, 2);
  assert.equal(done.entry.roi.x, 1);
  assert.equal(done.entry.spatialScope, 'localized');
  assert.equal(done.entry.failure, null);
});

test('grounding must strictly precede regional analysis', () => {
  const later = recordRoiGrounding({ entries: [] }, { planIndex: 3, status: 'valid', roi: { x: 0 } });
  const gated = gateRegionalCall(later.state, 2, true);
  assert.equal(gated.decision.allow, false);
  assert.equal(gated.decision.failure, 'roi-grounding-not-recorded');
  const same = gateRegionalCall(later.state, 3, true);
  assert.equal(same.decision.allow, false);
  const skip = same.state.entries.find(entry => entry.action === 'regional_analysis');
  assert.equal(skip.status, 'dependency_skipped');
});

test('nearest preceding grounding decides availability', () => {
  let state = { entries: [] };
  state = recordRoiGrounding(state, { planIndex: 1, status: 'valid', roi: { x: 1 } }).state;
  state = recordRoiGrounding(state, { planIndex: 3, status: 'failed', failure: 'low-confidence' }).state;
  const gated = gateRegionalCall(state, 4, true);
  assert.equal(gated.decision.allow, false);
  assert.equal(gated.decision.failure, 'low-confidence');
  const completed = completeRegionalAnalysis(gated.state, 4, true);
  assert.equal(completed.executed, false);
  assert.equal(completed.entry.status, 'dependency_skipped');
});

test('repeated interception keeps one skip entry', () => {
  const failed = recordRoiGrounding({ entries: [] }, { planIndex: 1, status: 'failed', failure: 'roi-not-found' }).state;
  const first = gateRegionalCall(failed, 2, true);
  const second = gateRegionalCall(first.state, 2, true);
  assert.equal(second.state.entries.length, 2);
  assert.equal(second.state.entries[1].planIndex, 2);
});

test('invalid inputs fail closed or throw', () => {
  assert.equal(evaluateRoiDependency([], 0, true).allow, false);
  assert.equal(evaluateRoiDependency([], 0, false).allow, false);
  assert.throws(() => recordRoiGrounding({ entries: [] }, { planIndex: 1, status: 'valid' }), /roi is required/);
  assert.throws(() => recordRoiGrounding({ entries: [] }, { planIndex: 0, status: 'failed' }), /planIndex/);
  assert.throws(() => recordRoiGrounding({ entries: [] }, { planIndex: 1, status: 'ok' }), /status/);
});

async function callHostTool(ctx, assert, name, input) {
  const callId = 'roi-probe-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal,
  });
  assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute returns results');
  const hit = batch.results.find(result => result.callId === callId);
  assert.ok(hit, 'tool call result found by callId');
  assert.ok(hit.result, 'tool call result present');
  return hit.result;
}

export async function runtimeCheck(ctx, assert) {
  const base = 'roi-check-' + globalThis.crypto.randomUUID();
  const validRun = base + '-valid';
  const failedRun = base + '-failed';

  const validRecord = await callHostTool(ctx, assert, 'medRoiGroundingRecord', {
    runId: validRun, planIndex: 1, status: 'valid', roi: { x: 2, y: 3, width: 4, height: 5 },
  });
  assert.equal(validRecord.isError, false, validRecord.error?.message);
  assert.equal(validRecord.value.recorded, true);
  assert.equal(validRecord.value.entry.status, 'grounded');

  const validRegional = await callHostTool(ctx, assert, 'medRoiRegionalAnalysis', {
    runId: validRun, planIndex: 2,
  });
  assert.equal(validRegional.isError, false, validRegional.error?.message);
  assert.equal(validRegional.value.executed, true);
  assert.equal(validRegional.value.dependencySkipped, false);

  const validRead = await callHostTool(ctx, assert, 'medRoiEvidenceRead', { runId: validRun });
  assert.equal(validRead.isError, false, validRead.error?.message);
  const validChain = validRead.value.evidenceChain;
  assert.equal(validChain.length, 2);
  assert.equal(validChain[0].action, 'roi_grounding');
  assert.equal(validChain[1].action, 'regional_analysis');
  assert.equal(validChain[1].status, 'executed');
  assert.equal(validChain[1].dependencySkipped, false);
  assert.equal(validChain[1].spatialScope, 'localized');
  assert.equal(validChain[1].roi.x, 2);

  const failedRecord = await callHostTool(ctx, assert, 'medRoiGroundingRecord', {
    runId: failedRun, planIndex: 1, status: 'failed', failure: 'roi-not-available',
  });
  assert.equal(failedRecord.isError, false, failedRecord.error?.message);
  assert.equal(failedRecord.value.entry.status, 'grounding_failed');

  const blocked = await callHostTool(ctx, assert, 'medRoiRegionalAnalysis', {
    runId: failedRun, planIndex: 2,
  });
  assert.ok(blocked.isError === true || blocked.value?.executed === false, 'regional analysis is intercepted when ROI grounding failed');
  if (blocked.isError) {
    const message = String(blocked.error?.message ?? blocked.error ?? '').toLowerCase();
    assert.ok(message.includes('roi'), 'blocked reason mentions ROI');
  } else {
    assert.equal(blocked.value.executed, false);
    assert.equal(blocked.value.dependencySkipped, true);
  }

  const failedRead = await callHostTool(ctx, assert, 'medRoiEvidenceRead', { runId: failedRun });
  assert.equal(failedRead.isError, false, failedRead.error?.message);
  const failedChain = failedRead.value.evidenceChain;
  assert.equal(failedChain.length, 2);
  assert.equal(failedChain[0].status, 'grounding_failed');
  assert.equal(failedChain[0].failure, 'roi-not-available');
  assert.equal(failedChain[1].action, 'regional_analysis');
  assert.equal(failedChain[1].status, 'dependency_skipped');
  assert.equal(failedChain[1].dependencySkipped, true);
  assert.equal(failedChain[1].spatialScope, 'unavailable');
  assert.equal(failedChain[1].failure, 'roi-not-available');
  assert.equal(failedChain.some(entry => entry.status === 'executed'), false);
}

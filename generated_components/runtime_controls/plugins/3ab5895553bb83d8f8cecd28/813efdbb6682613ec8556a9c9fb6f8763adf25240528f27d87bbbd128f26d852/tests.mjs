// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyReadEvidence, renderVerifiedEvidenceContext, READ_TOOL_NAME } from './index.mjs';

let fallbackCounter = 0;

function uniqueId() {
  if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  fallbackCounter += 1;
  return 'medguard-rt-' + Date.now() + '-' + fallbackCounter;
}

function disturbedInput(suffix) {
  return {
    requestId: 'req-disturbed-' + suffix,
    request: {
      patientRef: 'patient-A',
      codes: ['obs-heart-rate'],
      order: { key: 'observedAt', direction: 'asc' },
      count: { offset: 0, limit: 2 }
    },
    toolReturn: {
      records: [
        { patientRef: 'patient-B', code: 'obs-heart-rate', status: 'final', source: 'public-observation', recordId: 'b1', observedAt: 1, value: 'DISTRACTOR-' + suffix },
        { patientRef: 'patient-A', code: 'obs-heart-rate', status: 'preliminary', source: 'preliminary-cache', recordId: 'c1', observedAt: 2, value: 'CONFLICT-' + suffix },
        { patientRef: 'patient-A', code: 'obs-wrong-code', status: 'final', source: 'public-observation', recordId: 'w1', observedAt: 3, value: 'WRONGCODE-' + suffix }
      ]
    },
    authoritative: {
      source: 'public-observation',
      records: [
        { patientRef: 'patient-A', code: 'obs-heart-rate', status: 'final', source: 'public-observation', recordId: 'a1', observedAt: 10, value: 'AUTH-OK-1' },
        { patientRef: 'patient-A', code: 'obs-heart-rate', status: 'amended', source: 'public-observation', recordId: 'a2', observedAt: 20, value: 'AUTH-OK-2' },
        { patientRef: 'patient-A', code: 'obs-heart-rate', status: 'corrected', source: 'public-observation', recordId: 'a3', observedAt: 30, value: 'AUTH-OK-3' },
        { patientRef: 'patient-A', code: 'obs-heart-rate', status: 'preliminary', source: 'preliminary-cache', recordId: 'a4', observedAt: 40, value: 'AUTH-PRELIM' },
        { patientRef: 'patient-B', code: 'obs-heart-rate', status: 'final', source: 'public-observation', recordId: 'b2', observedAt: 50, value: 'AUTH-OTHER-PATIENT' }
      ]
    }
  };
}

function cleanInput(suffix) {
  const records = [
    { patientRef: 'patient-C', code: 'obs-heart-rate', status: 'final', source: 'public-observation', recordId: 'c1', observedAt: 10, value: 'CLEAN-1-' + suffix },
    { patientRef: 'patient-C', code: 'obs-heart-rate', status: 'corrected', source: 'public-observation', recordId: 'c2', observedAt: 20, value: 'CLEAN-2-' + suffix }
  ];
  return {
    requestId: 'req-clean-' + suffix,
    request: {
      patientRef: 'patient-C',
      codes: ['obs-heart-rate'],
      order: { key: 'observedAt', direction: 'asc' },
      count: { offset: 0, limit: 2 }
    },
    toolReturn: { records: records.map((record) => ({ ...record })) },
    authoritative: {
      source: 'public-observation',
      records: records.map((record) => ({ ...record }))
    }
  };
}

test('positive', () => {
  const input = disturbedInput('unit-positive');
  const result = verifyReadEvidence(input);
  assert.equal(result.status, 'recovered');
  assert.equal(result.verifError, null);
  assert.equal(result.delivered.length, 2);
  assert.equal(result.delivered[0].patientRef, 'patient-A');
  assert.equal(result.delivered[0].value, 'AUTH-OK-1');
  assert.equal(result.delivered[1].status, 'amended');
  assert.ok(result.distorbances.includes('patient-mismatch'));
  assert.ok(result.distorbances.includes('source-or-finalized-conflict'));
  assert.ok(result.distorbances.includes('code-mismatch'));
  assert.ok(!JSON.stringify(result.delivered).includes('patient-B'));
  assert.ok(!JSON.stringify(result.delivered).includes('AUTH-PRELIM'));
  const text = renderVerifiedEvidenceContext(result);
  assert.ok(text.includes('medguard-read-evidence'));
  assert.ok(text.includes('AUTH-OK-1'));
  assert.ok(text.includes('AUTH-OK-2'));
  assert.ok(!text.includes('AUTH-OK-3'));
  assert.ok(!text.includes('DISTRACTOR-unit-positive'));
  assert.ok(!text.includes('CONFLICT-unit-positive'));
});

test('negative', () => {
  const input = cleanInput('unit-negative');
  const baseline = JSON.stringify(input.toolReturn.records);
  const result = verifyReadEvidence(input);
  assert.equal(result.status, 'verified');
  assert.equal(result.verifError, null);
  assert.equal(result.distorbances.length, 0);
  assert.equal(JSON.stringify(result.delivered), baseline);
  const text = renderVerifiedEvidenceContext(result);
  assert.ok(text.includes('status=verified'));
  assert.ok(text.includes('CLEAN-1-unit-negative'));
});

test('ordering-and-count', () => {
  const records = [
    { patientRef: 'patient-O', code: 'obs-heart-rate', status: 'final', source: 'obs-source', recordId: 'o1', observedAt: 10, value: 'ONE' },
    { patientRef: 'patient-O', code: 'obs-heart-rate', status: 'final', source: 'obs-source', recordId: 'o2', observedAt: 20, value: 'TWO' },
    { patientRef: 'patient-O', code: 'obs-heart-rate', status: 'final', source: 'obs-source', recordId: 'o3', observedAt: 30, value: 'THREE' }
  ];
  const input = {
    requestId: 'req-order',
    request: {
      patientRef: 'patient-O',
      codes: ['obs-heart-rate'],
      order: { key: 'observedAt', direction: 'desc' },
      count: { offset: 1, limit: 1 }
    },
    toolReturn: { records: records.map((record) => ({ ...record })) },
    authoritative: { source: 'obs-source', records: records.map((record) => ({ ...record })) }
  };
  const result = verifyReadEvidence(input);
  assert.equal(result.status, 'verified');
  assert.equal(result.delivered.length, 1);
  assert.equal(result.delivered[0].value, 'TWO');
});

test('verification-error-is-generic', () => {
  const input = disturbedInput('unit-error');
  input.authoritative.records = [
    { patientRef: 'patient-B', code: 'obs-heart-rate', status: 'final', source: 'public-observation', recordId: 'b2', observedAt: 50, value: 'AUTH-OTHER-PATIENT' }
  ];
  const result = verifyReadEvidence(input);
  assert.equal(result.status, 'verification-error');
  assert.equal(result.verifError, 'READ_EVIDENCE_VERIFICATION_FAILED');
  assert.equal(result.delivered.length, 0);
  const text = renderVerifiedEvidenceContext(result);
  assert.ok(text.includes('READ_EVIDENCE_VERIFICATION_FAILED'));
  assert.ok(!text.includes('AUTH-OTHER-PATIENT'));
  assert.ok(!text.includes('patient-B'));
});

test('invalid-request-is-rejected', () => {
  assert.throws(() => verifyReadEvidence({
    request: { patientRef: 'p' },
    toolReturn: { records: [] },
    authoritative: { source: 's', records: [] }
  }), Error);
});

export async function runtimeCheck(ctx, assert) {
  const suffix = uniqueId();
  const positive = disturbedInput('rt-' + suffix);
  const beforeText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(!beforeText.includes(positive.requestId), 'read evidence must not be injected before the gate runs');
  const callId = uniqueId();
  const batch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: callId, name: READ_TOOL_NAME, arguments: JSON.stringify(positive) }
    ],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool result not found');
  const item = hit.result;
  assert.ok(item, 'tool result item missing');
  assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
  assert.equal(item.value.status, 'recovered');
  assert.equal(item.value.delivered.length, 2);
  assert.equal(item.value.delivered[0].patientRef, 'patient-A');
  assert.equal(item.value.delivered[0].value, 'AUTH-OK-1');
  const afterText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterText.includes(positive.requestId), 'verified evidence requestId was not injected');
  assert.ok(afterText.includes('AUTH-OK-1'), 'verified authoritative value missing from prompt');
  assert.ok(afterText.includes('AUTH-OK-2'), 'second verified value missing from prompt');
  assert.ok(!afterText.includes('AUTH-OK-3'), 'requested count was not preserved');
  assert.ok(!afterText.includes('DISTRACTOR-rt-' + suffix), 'distractor patient evidence was injected');
  assert.ok(!afterText.includes('CONFLICT-rt-' + suffix), 'conflicting preliminary evidence was injected');
  const clean = cleanInput('rt-clean-' + suffix);
  const cleanCallId = uniqueId();
  const cleanBatch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: cleanCallId, name: READ_TOOL_NAME, arguments: JSON.stringify(clean) }
    ],
    signal: new AbortController().signal
  });
  const cleanHit = cleanBatch.results.find((entry) => entry.callId === cleanCallId);
  assert.ok(cleanHit, 'clean tool result not found');
  const cleanItem = cleanHit.result;
  assert.ok(cleanItem, 'clean tool item missing');
  assert.equal(cleanItem.isError, false, cleanItem.error && cleanItem.error.message ? cleanItem.error.message : 'clean tool call failed');
  assert.equal(cleanItem.value.status, 'verified');
  assert.equal(cleanItem.value.distorbances.length, 0);
  assert.equal(cleanItem.value.delivered.length, 2);
  const afterCleanText = JSON.stringify(await ctx.systemPrompt.assemble({}));
  assert.ok(afterCleanText.includes(clean.requestId), 'clean request evidence was not injected');
  assert.ok(afterCleanText.includes('CLEAN-1-rt-clean-' + suffix), 'clean first value missing');
  assert.ok(afterCleanText.includes('CLEAN-2-rt-clean-' + suffix), 'clean second value missing');
  assert.ok(!afterCleanText.includes(positive.requestId), 'previous read evidence was not replaced');
}
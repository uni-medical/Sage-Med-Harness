// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateClaims,
  isExactQuote,
  readConfirmThreshold,
  applyConfirmations,
  extractCandidatePayload,
  sessionStateKey,
  VERIFY_TOOL,
  STATE_TOOL,
  CONFIRM_TOOL
} from './index.mjs';

test('positive', () => {
  const note = 'Deploy 42 passed after one retry.';
  const out = evaluateClaims(note, [{
    field: 'deployStatus',
    status: 'present',
    value: 'passed',
    unit: 'state',
    quote: 'passed after two retries',
    confidence: 0.99,
    decisionCritical: false
  }]);
  assert.equal(out.fields[0].status, 'unknown');
  assert.equal(out.fields[0].accepted, false);
  assert.equal(out.fields[0].rejected, true);
  assert.equal(out.fields[0].unknown, true);
  assert.equal(out.fields[0].value, null);
  assert.equal(out.fields[0].unit, null);
  assert.equal(out.fields[0].reason, 'quote_mismatch');
  assert.equal(out.hasRejected, true);
  assert.equal(out.rejected.length, 1);
  assert.equal(out.rejected[0].field, 'deployStatus');
  assert.equal(out.unknown[0], 'deployStatus');
  assert.equal(out.acceptedCount, 0);
  assert.equal(out.unknownCount, 1);
});

test('negative', () => {
  const note = 'Deploy 42 passed after one retry.';
  const out = evaluateClaims(note, [{
    field: 'deployStatus',
    status: 'present',
    value: 'passed',
    unit: 'state',
    quote: 'passed after one retry',
    confidence: 0.99,
    decisionCritical: false
  }]);
  assert.equal(out.fields[0].status, 'present');
  assert.equal(out.fields[0].accepted, true);
  assert.equal(out.fields[0].rejected, false);
  assert.equal(out.fields[0].unknown, false);
  assert.equal(out.fields[0].value, 'passed');
  assert.equal(out.fields[0].unit, 'state');
  assert.equal(out.hasRejected, false);
  assert.equal(out.rejected.length, 0);
  assert.equal(out.unknown.length, 0);
  assert.equal(out.fields[0].requiresConfirmation, false);
  assert.equal(out.acceptedCount, 1);
  assert.equal(out.unknownCount, 0);
});

test('exact quote matching', () => {
  assert.equal(isExactQuote('Release is green.', 'Release is green.'), true);
  assert.equal(isExactQuote('Release is green.', 'is green'), true);
  assert.equal(isExactQuote('Release  is green.', 'Release is green.'), false);
  assert.equal(isExactQuote('Release is green.', 'is green '), false);
  assert.equal(isExactQuote('Release is green.', 'release is green.'), false);
  assert.equal(isExactQuote('Release is green.', ''), false);
  assert.equal(isExactQuote('Release is green.', null), false);
  assert.equal(isExactQuote(null, 'Release'), false);
});

test('unknown and invalid candidates', () => {
  const out = evaluateClaims('Feature flag is enabled.', [
    { field: 'flagOn', status: 'present', value: true, unit: 'bool', quote: 'flag is disabled', confidence: 0.99, decisionCritical: false },
    { field: 'alreadyUnknown', status: 'unknown', value: 'x', unit: 'u', quote: 'missing', confidence: 0.5, decisionCritical: true },
    { field: 'absentFact', status: 'absent', value: false, unit: '', quote: 'is enabled', confidence: 0.99, decisionCritical: false }
  ]);
  assert.equal(out.fields.length, 3);
  assert.equal(out.fields[0].status, 'unknown');
  assert.equal(out.fields[0].accepted, false);
  assert.equal(out.fields[0].rejected, true);
  assert.equal(out.fields[0].unknown, true);
  assert.equal(out.fields[0].value, null);
  assert.equal(out.fields[0].unit, null);
  assert.equal(out.fields[1].status, 'unknown');
  assert.equal(out.fields[1].accepted, false);
  assert.equal(out.fields[1].rejected, false);
  assert.equal(out.fields[1].unknown, true);
  assert.equal(out.fields[1].reason, 'extractor_unknown');
  assert.equal(out.fields[1].value, null);
  assert.equal(out.fields[1].unit, null);
  assert.equal(out.fields[1].requiresConfirmation, false);
  assert.equal(out.fields[2].status, 'absent');
  assert.equal(out.fields[2].accepted, true);
  assert.equal(out.fields[2].value, false);
  assert.equal(out.rejected.length, 1);
  assert.equal(out.rejected[0].field, 'flagOn');
  assert.equal(out.unknown.length, 2);
  assert.equal(out.unknown[0], 'flagOn');
  assert.equal(out.unknown[1], 'alreadyUnknown');
  assert.equal(out.hasRejected, true);
  assert.equal(out.acceptedCount, 1);
  assert.equal(out.unknownCount, 2);
  const malformed = evaluateClaims('abc', [null, { status: 'present', quote: 'abc' }]);
  assert.equal(malformed.fields.length, 2);
  assert.equal(malformed.fields[0].field, '#0');
  assert.equal(malformed.fields[0].status, 'unknown');
  assert.equal(malformed.fields[1].field, '#1');
  assert.equal(malformed.fields[1].status, 'present');
  assert.equal(malformed.fields[1].accepted, true);
  const emptyQuote = evaluateClaims('abc', [{ field: 'x', status: 'present', quote: '' }]);
  assert.equal(emptyQuote.fields[0].status, 'unknown');
  assert.equal(emptyQuote.rejected[0].reason, 'missing_or_empty_quote');
  const nonArray = evaluateClaims('abc', null);
  assert.equal(nonArray.fields.length, 0);
});

test('low confidence confirmation threshold', () => {
  const note = 'Queue depth is 12.';
  const base = { field: 'depth', status: 'present', value: 12, unit: 'tasks', quote: 'Queue depth is 12', decisionCritical: true };
  const below = evaluateClaims(note, [{ ...base, confidence: 0.89 }]);
  assert.equal(below.fields[0].status, 'present');
  assert.equal(below.fields[0].accepted, true);
  assert.equal(below.fields[0].requiresConfirmation, true);
  assert.equal(below.confirmationRequests.length, 1);
  assert.equal(below.confirmationRequests[0].field, 'depth');
  assert.equal(below.confirmationRequests[0].threshold, 0.9);
  const at = evaluateClaims(note, [{ ...base, confidence: 0.9 }]);
  assert.equal(at.fields[0].requiresConfirmation, false);
  assert.equal(at.confirmationRequests.length, 0);
  const nonCritical = evaluateClaims(note, [{ ...base, confidence: 0.01, decisionCritical: false }]);
  assert.equal(nonCritical.fields[0].requiresConfirmation, false);
  assert.equal(nonCritical.confirmationRequests.length, 0);
  const missing = evaluateClaims(note, [{ field: 'depth', status: 'present', value: 12, unit: 'tasks', quote: 'Queue depth is 12', decisionCritical: true }]);
  assert.equal(missing.fields[0].requiresConfirmation, false);
  const invalid = evaluateClaims(note, [{ ...base, quote: 'Queue depth is 13', confidence: 0.01 }]);
  assert.equal(invalid.fields[0].status, 'unknown');
  assert.equal(invalid.fields[0].rejected, true);
  assert.equal(invalid.fields[0].requiresConfirmation, false);
  assert.equal(invalid.confirmationRequests.length, 0);
  const alreadyUnknown = evaluateClaims(note, [{ field: 'depth', status: 'unknown', value: 12, unit: 'tasks', quote: 'Queue depth is 12', confidence: 0.01, decisionCritical: true }]);
  assert.equal(alreadyUnknown.fields[0].status, 'unknown');
  assert.equal(alreadyUnknown.confirmationRequests.length, 0);
  const custom = evaluateClaims(note, [{ ...base, confidence: 0.75 }], { confirmThreshold: 0.8 });
  assert.equal(custom.fields[0].requiresConfirmation, true);
  const customAt = evaluateClaims(note, [{ ...base, confidence: 0.8 }], { confirmThreshold: 0.8 });
  assert.equal(customAt.fields[0].requiresConfirmation, false);
  assert.equal(readConfirmThreshold({}), 0.9);
  assert.equal(readConfirmThreshold(null), 0.9);
  assert.equal(readConfirmThreshold({ confirmThreshold: 'x' }), 0.9);
  assert.equal(readConfirmThreshold({ confirmThreshold: 0.8 }), 0.8);
});

test('confirmation writeback', () => {
  const note = 'Queue depth is 12.';
  const initial = evaluateClaims(note, [{ field: 'depth', status: 'present', value: 12, unit: 'tasks', quote: 'Queue depth is 12', confidence: 0.89, decisionCritical: true }]);
  assert.equal(initial.fields[0].requiresConfirmation, true);
  const updated = applyConfirmations(initial, [{ field: 'depth', status: 'present', value: 14, unit: 'tasks' }]);
  assert.equal(updated.fields[0].requiresConfirmation, false);
  assert.equal(updated.fields[0].confirmed, true);
  assert.equal(updated.fields[0].value, 14);
  assert.equal(updated.confirmationRequests.length, 0);
  assert.equal(initial.fields[0].requiresConfirmation, true);
  assert.equal(initial.fields[0].value, 12);
  const asUnknown = applyConfirmations(initial, [{ field: 'depth', status: 'unknown' }]);
  assert.equal(asUnknown.fields[0].status, 'unknown');
  assert.equal(asUnknown.fields[0].value, null);
  assert.equal(asUnknown.fields[0].unit, null);
  assert.equal(asUnknown.fields[0].accepted, false);
  assert.equal(asUnknown.fields[0].unknown, true);
  assert.equal(asUnknown.confirmationRequests.length, 0);
  assert.equal(asUnknown.unknown[0], 'depth');
  assert.equal(asUnknown.acceptedCount, 0);
  assert.equal(asUnknown.unknownCount, 1);
  const untouched = applyConfirmations(initial, [{ field: 'other', status: 'present', value: 1 }]);
  assert.equal(untouched.fields[0].requiresConfirmation, true);
  assert.equal(untouched.confirmationRequests.length, 1);
  const badAnswer = applyConfirmations(initial, [{ field: 'depth', status: 'bogus' }]);
  assert.equal(badAnswer.fields[0].requiresConfirmation, true);
});

test('event payload extraction', () => {
  const text = '{"candidates":[{"field":"f"}]}';
  const payload = extractCandidatePayload({ isError: false, content: [{ type: 'text', text: text }] }, { args: { note: 'source note' } });
  assert.ok(payload);
  assert.equal(payload.note, 'source note');
  assert.equal(payload.candidates.length, 1);
  assert.equal(payload.candidates[0].field, 'f');
  const inline = extractCandidatePayload({ isError: false, content: { note: 'inline', candidates: [] } }, null);
  assert.ok(inline);
  assert.equal(inline.note, 'inline');
  assert.equal(inline.candidates.length, 0);
  assert.equal(extractCandidatePayload({ isError: true, content: { note: 'x', candidates: [] } }, null), null);
  assert.equal(extractCandidatePayload({ isError: false, content: { candidates: [] } }, null), null);
  assert.equal(extractCandidatePayload({ isError: false, content: 'not json' }, null), null);
});

test('session key isolation', () => {
  assert.equal(sessionStateKey({ id: 's-1' }), 's-1');
  assert.equal(sessionStateKey({ sessionId: 's-2' }), 's-2');
  assert.equal(sessionStateKey('s-3'), 's-3');
  assert.equal(sessionStateKey(null), 'default');
  assert.equal(sessionStateKey({}), 'default');
});

async function callGroundingTool(ctx, assert, toolName, input) {
  const callId = 'evalFeedbackProbe-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, 'missing result for ' + toolName);
  const item = hit.result;
  assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed: ' + toolName);
  return item.value;
}

export async function runtimeCheck(ctx, assert) {
  const token = globalThis.crypto.randomUUID();
  const field = 'release_' + token;
  const note = 'Release ' + token + ' passed after one retry.';
  const bad = await callGroundingTool(ctx, assert, VERIFY_TOOL, {
    note: note,
    candidates: [{ field: field, status: 'present', value: 'passed', unit: 'flag', quote: 'passed after two retries', confidence: 0.99, decisionCritical: false }]
  });
  assert.equal(bad.fields[0].field, field);
  assert.equal(bad.fields[0].status, 'unknown');
  assert.equal(bad.fields[0].accepted, false);
  assert.equal(bad.fields[0].rejected, true);
  assert.equal(bad.fields[0].value, null);
  assert.equal(bad.hasRejected, true);
  assert.equal(bad.unknown[0], field);
  const badState = await callGroundingTool(ctx, assert, STATE_TOOL, {});
  assert.equal(badState.fields[0].field, field);
  assert.equal(badState.fields[0].status, 'unknown');
  assert.equal(badState.hasRejected, true);
  const good = await callGroundingTool(ctx, assert, VERIFY_TOOL, {
    note: note,
    candidates: [{ field: field, status: 'present', value: 'passed', unit: 'flag', quote: 'passed after one retry', confidence: 0.99, decisionCritical: false }]
  });
  assert.equal(good.fields[0].status, 'present');
  assert.equal(good.fields[0].accepted, true);
  assert.equal(good.fields[0].rejected, false);
  assert.equal(good.hasRejected, false);
  assert.equal(good.fields[0].requiresConfirmation, false);
  const goodState = await callGroundingTool(ctx, assert, STATE_TOOL, {});
  assert.equal(goodState.fields[0].status, 'present');
  assert.equal(goodState.fields[0].accepted, true);
  const valueField = 'depth_' + token;
  const confirmNote = 'Queue depth is 12 for ' + token + '.';
  const lowInput = {
    note: confirmNote,
    candidates: [{ field: valueField, status: 'present', value: 12, unit: 'tasks', quote: 'Queue depth is 12', confidence: 0.89, decisionCritical: true }]
  };
  const low = await callGroundingTool(ctx, assert, VERIFY_TOOL, lowInput);
  assert.equal(low.fields[0].accepted, true);
  assert.equal(low.fields[0].requiresConfirmation, true);
  assert.equal(low.confirmationRequests.length, 1);
  const at = await callGroundingTool(ctx, assert, VERIFY_TOOL, {
    note: confirmNote,
    candidates: [{ field: valueField, status: 'present', value: 12, unit: 'tasks', quote: 'Queue depth is 12', confidence: 0.9, decisionCritical: true }]
  });
  assert.equal(at.fields[0].requiresConfirmation, false);
  assert.equal(at.confirmationRequests.length, 0);
  await callGroundingTool(ctx, assert, VERIFY_TOOL, lowInput);
  const confirmed = await callGroundingTool(ctx, assert, CONFIRM_TOOL, {
    answers: [{ field: valueField, status: 'present', value: 14, unit: 'tasks' }]
  });
  assert.equal(confirmed.fields[0].requiresConfirmation, false);
  assert.equal(confirmed.fields[0].confirmed, true);
  assert.equal(confirmed.fields[0].value, 14);
  assert.equal(confirmed.confirmationRequests.length, 0);
  const afterConfirm = await callGroundingTool(ctx, assert, STATE_TOOL, {});
  assert.equal(afterConfirm.fields[0].confirmed, true);
  assert.equal(afterConfirm.fields[0].value, 14);
}
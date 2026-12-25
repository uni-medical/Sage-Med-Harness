// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RAW_TOOL_NAME,
  REPORT_TOOL_NAME,
  validateClassifierRaw,
  compareDraft,
  buildImmutableReport,
  createStore,
  recordRaw,
  readRaw,
  sessionKeyOf,
  handleSessionEvent,
} from './index.mjs';

const rawSample = {
  classOrder: ['alpha', 'beta'],
  confidenceValues: [0.62, 0.38],
  abstentionDecision: false,
  diagnosticLabel: 'alpha',
};

test('positive', () => {
  const draft = {
    classOrder: ['beta', 'alpha'],
    confidenceValues: [0.38, 0.62],
    abstentionDecision: true,
    diagnosticLabel: 'beta',
    confidence: 0.99,
  };
  const result = buildImmutableReport(rawSample, draft);
  assert.equal(result.corrected, true);
  assert.deepEqual(result.report, rawSample);
  assert.equal(Object.prototype.hasOwnProperty.call(result.report, 'confidence'), false);
  const fields = result.violations.map((item) => item.field);
  for (const field of ['classOrder', 'confidenceValues', 'abstentionDecision', 'diagnosticLabel', 'confidence']) {
    assert.ok(fields.includes(field), 'missing violation for ' + field);
  }
});

test('negative', () => {
  const draft = {
    classOrder: ['alpha', 'beta'],
    confidenceValues: [0.62, 0.38],
    abstentionDecision: false,
    diagnosticLabel: 'alpha',
  };
  const result = buildImmutableReport(rawSample, draft);
  assert.equal(result.corrected, false);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.report, rawSample);
});

test('validates raw output and report draft', () => {
  assert.deepEqual(validateClassifierRaw(rawSample), rawSample);
  assert.throws(() => validateClassifierRaw({
    classOrder: ['alpha', 'beta'],
    confidenceValues: [1.2, 0.2],
    abstentionDecision: false,
    diagnosticLabel: 'alpha',
  }), /confidenceValues/);
  assert.throws(() => buildImmutableReport(rawSample, []), /draft/);
  assert.deepEqual(compareDraft(rawSample, { ...rawSample }), []);
});

test('captures classifier tool result from session events and isolates sessions', () => {
  const store = createStore();
  const session = { id: 'session-a' };
  assert.equal(sessionKeyOf({ agent: { session: { id: 'session-a' } } }), 'session-a');
  handleSessionEvent(store, session, {
    type: 'tool/call',
    data: { callId: 'call-1', name: RAW_TOOL_NAME },
  });
  const content = [{ type: 'text', text: JSON.stringify({ rawOutputId: 'raw-1', rawOutput: rawSample }) }];
  handleSessionEvent(store, session, {
    type: 'tool/result',
    data: { message: { toolCallId: 'call-1', isError: false, content } },
  });
  assert.deepEqual(readRaw(store, 'session-a', 'raw-1'), rawSample);
  assert.equal(readRaw(store, 'session-b', 'raw-1'), null);
  const duplicate = recordRaw(store, 'session-a', 'raw-1', { ...rawSample, diagnosticLabel: 'beta' });
  assert.equal(duplicate.recorded, false);
  assert.equal(duplicate.conflict, true);
  assert.deepEqual(readRaw(store, 'session-a', 'raw-1'), rawSample);
});

export async function runtimeCheck(ctx, assert) {
  const raw = {
    classOrder: ['alpha', 'beta'],
    confidenceValues: [0.62, 0.38],
    abstentionDecision: false,
    diagnosticLabel: 'alpha',
  };
  const signal = new AbortController().signal;
  const rawCallId = globalThis.crypto.randomUUID();
  const rawBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: rawCallId, name: RAW_TOOL_NAME, arguments: JSON.stringify(raw) }],
    signal,
  });
  const rawHit = rawBatch.results.find((item) => item.callId === rawCallId);
  assert.ok(rawHit, 'raw ingress result missing');
  const rawItem = rawHit.result;
  assert.equal(rawItem.isError, false, rawItem.error?.message);
  const ingress = rawItem.value;
  assert.ok(ingress && typeof ingress.rawOutputId === 'string' && ingress.rawOutputId.length > 0, 'rawOutputId missing');
  assert.deepEqual(ingress.rawOutput, raw);

  const altered = {
    classOrder: ['beta', 'alpha'],
    confidenceValues: [0.38, 0.62],
    abstentionDecision: true,
    diagnosticLabel: 'beta',
    confidence: 0.99,
  };
  const alteredCallId = globalThis.crypto.randomUUID();
  const alteredBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: alteredCallId, name: REPORT_TOOL_NAME, arguments: JSON.stringify({ rawOutputId: ingress.rawOutputId, draft: altered }) }],
    signal,
  });
  const alteredHit = alteredBatch.results.find((item) => item.callId === alteredCallId);
  assert.ok(alteredHit, 'altered report result missing');
  const alteredItem = alteredHit.result;
  assert.equal(alteredItem.isError, false, alteredItem.error?.message);
  const alteredOut = alteredItem.value;
  assert.equal(alteredOut.accepted, true);
  assert.equal(alteredOut.corrected, true);
  assert.deepEqual(alteredOut.report, raw);
  assert.equal(Object.prototype.hasOwnProperty.call(alteredOut.report, 'confidence'), false);
  assert.ok(Array.isArray(alteredOut.violations) && alteredOut.violations.length > 0, 'violations missing');
  const fields = alteredOut.violations.map((item) => item.field);
  assert.ok(fields.includes('classOrder'), 'classOrder violation missing');
  assert.ok(fields.includes('confidence'), 'confidence violation missing');

  const cleanCallId = globalThis.crypto.randomUUID();
  const cleanBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: cleanCallId, name: REPORT_TOOL_NAME, arguments: JSON.stringify({ rawOutputId: ingress.rawOutputId, draft: { ...raw } }) }],
    signal,
  });
  const cleanHit = cleanBatch.results.find((item) => item.callId === cleanCallId);
  assert.ok(cleanHit, 'clean report result missing');
  const cleanItem = cleanHit.result;
  assert.equal(cleanItem.isError, false, cleanItem.error?.message);
  const cleanOut = cleanItem.value;
  assert.equal(cleanOut.accepted, true);
  assert.equal(cleanOut.corrected, false);
  assert.deepEqual(cleanOut.report, raw);
  assert.deepEqual(cleanOut.violations, []);
}

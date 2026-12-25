// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscoveryGate, extractCandidateIds } from './index.mjs';
function freshGate() {
  return createDiscoveryGate({ active: true, submissionTools: ['submit_codes'], discoveryTools: ['search_codes', 'browse_codes'] });
}
test('positive', () => {
  const gate = freshGate();
  const first = gate.recordToolReturn({ sessionId: 'S1', toolName: 'search_codes', result: { candidates: [{ code: 'A-1' }, { code: 'B-2' }] } });
  assert.deepEqual(first, { accepted: true, added: ['A-1', 'B-2'] });
  const second = gate.recordToolReturn({ sessionId: 'S1', toolName: 'browse_codes', result: { codes: ['C-3', 'A-1'] } });
  assert.deepEqual(second, { accepted: true, added: ['C-3'] });
  assert.deepEqual(gate.getDiscovered('S1'), ['A-1', 'B-2', 'C-3']);
  assert.equal(gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { candidates: ['A-1', 'C-3'] } }).allowed, true);
  const denied = gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'Z-9' } });
  assert.equal(denied.allowed, false);
  assert.equal(denied.gated, true);
  assert.ok(denied.reason.includes('not discovered'));
  const other = gate.recordToolReturn({ sessionId: 'S2', toolName: 'search_codes', result: { code: 'Z-9' } });
  assert.deepEqual(other, { accepted: true, added: ['Z-9'] });
  assert.equal(gate.checkToolCall({ sessionId: 'S2', toolName: 'submit_codes', args: { code: 'Z-9' } }).allowed, true);
  assert.equal(gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'Z-9' } }).allowed, false);
  const ignored = gate.recordToolReturn({ sessionId: 'S1', toolName: 'submit_codes', result: { code: 'M-4' } });
  assert.equal(ignored.accepted, false);
  assert.equal(gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'M-4' } }).allowed, false);
  const later = gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { candidates: ['A-1', 'L-5'] } });
  assert.equal(later.allowed, false);
  gate.recordToolReturn({ sessionId: 'S1', toolName: 'search_codes', result: { candidate: 'L-5' } });
  assert.equal(gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { candidates: ['A-1', 'L-5'] } }).allowed, true);
});
test('negative', () => {
  const gate = freshGate();
  gate.recordToolReturn({ sessionId: 'S1', toolName: 'search_codes', result: { code: 'K-1' } });
  gate.setConfig({ active: false });
  const unknownOff = gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'U-2' } });
  assert.equal(unknownOff.allowed, true);
  assert.equal(unknownOff.gated, false);
  assert.equal(gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'K-1' } }).allowed, true);
  gate.setConfig({ active: true });
  const unknownOn = gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'U-2' } });
  assert.equal(unknownOn.allowed, false);
  assert.equal(unknownOn.gated, true);
  assert.equal(gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'K-1' } }).allowed, true);
});
test('extracts candidate identifiers from nested synthetic results', () => {
  assert.deepEqual(extractCandidateIds({ result: { items: [{ Code: ' X-1 ' }, { candidates: ['Y-2', 'Y-2', ''] }] } }), ['X-1', 'Y-2']);
  assert.deepEqual(extractCandidateIds(JSON.stringify({ candidateIds: ['J-1'] })), ['J-1']);
  assert.deepEqual(extractCandidateIds({ label: 'NOT_AN_ID' }), []);
  assert.deepEqual(extractCandidateIds(null), []);
  assert.deepEqual(extractCandidateIds(['A-1']), []);
});
test('isolates sessions and uses a separate default bucket', () => {
  const gate = freshGate();
  gate.recordToolReturn({ sessionId: 'S1', toolName: 'search_codes', result: { code: 'S1-1' } });
  gate.recordToolReturn({ toolName: 'search_codes', result: { code: 'D-1' } });
  assert.equal(gate.checkToolCall({ sessionId: 'S1', toolName: 'submit_codes', args: { code: 'D-1' } }).allowed, false);
  assert.equal(gate.checkToolCall({ toolName: 'submit_codes', args: { code: 'D-1' } }).allowed, true);
  assert.equal(gate.checkToolCall({ toolName: 'submit_codes', args: { code: 'S1-1' } }).allowed, false);
  assert.equal(gate.clearSession('S1'), true);
  assert.deepEqual(gate.getDiscovered('S1'), []);
  assert.equal(gate.clearSession('S1'), false);
  assert.deepEqual(gate.getDiscovered(), ['D-1']);
});
test('rejects invalid configuration and malformed gated inputs', () => {
  assert.throws(() => createDiscoveryGate({ active: 'yes' }), TypeError);
  assert.throws(() => createDiscoveryGate({ submissionTools: 'submit_codes' }), TypeError);
  assert.throws(() => createDiscoveryGate({ discoveryTools: ['ok', ''] }), TypeError);
  assert.throws(() => createDiscoveryGate({ discoveryTools: [1] }), TypeError);
  const gate = createDiscoveryGate({ active: true, submissionTools: ['submit_codes'], discoveryTools: ['search_codes'] });
  assert.equal(gate.checkToolCall({ sessionId: 'S', toolName: 'other', args: '{bad' }).allowed, true);
  assert.equal(gate.checkToolCall({ sessionId: 'S', toolName: 'submit_codes', args: '{bad' }).allowed, false);
  assert.equal(gate.checkToolCall({ sessionId: 'S', toolName: 'submit_codes', args: {} }).allowed, false);
  assert.equal(gate.checkToolCall({ sessionId: 123, toolName: 'submit_codes', args: { code: 'X' } }).allowed, false);
  assert.equal(gate.recordToolReturn(null).accepted, false);
  assert.equal(gate.recordToolReturn({ sessionId: 'S', toolName: 'other', result: { code: 'X' } }).accepted, false);
  assert.deepEqual(gate.recordToolReturn({ sessionId: 'S', toolName: 'search_codes', result: null }), { accepted: true, added: [] });
});
test('reports missing binding configuration without touching unrelated tools', () => {
  const gate = createDiscoveryGate();
  assert.deepEqual(gate.status(), { active: true, submissionTools: [], discoveryTools: [], sessionCount: 0, ready: false, missing: ['submissionTools', 'discoveryTools'] });
  assert.equal(gate.checkToolCall({ sessionId: 'S', toolName: 'anything', args: { code: 'X' } }).allowed, true);
  assert.equal(gate.recordToolReturn({ sessionId: 'S', toolName: 'anything', result: { code: 'X' } }).accepted, false);
});
export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('sessionDiscoverySubmissionGate');
  assert.ok(service, 'sessionDiscoverySubmissionGate service must be provided');
  const rawTag = String(globalThis.crypto.randomUUID());
  const tag = rawTag.replace(/[^a-zA-Z0-9]/g, '');
  const probeName = 'medProbe' + tag;
  const discoveryName = 'medDiscover' + tag;
  const known = 'ID-' + tag + '-KNOWN';
  const unknown = 'ID-' + tag + '-UNKNOWN';
  const original = service.status();
  let disposeProbe;
  const callProbe = async (candidate, callId) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: probeName, arguments: JSON.stringify({ candidates: [candidate] }) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    return hit.result;
  };
  try {
    disposeProbe = ctx.tools.register({
      name: probeName,
      description: 'Synthetic submission probe for the session discovery gate.',
      parameters: { type: 'object', properties: { candidates: { type: 'array', items: { type: 'string' } } }, required: ['candidates'] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args) => ({ executed: true, candidates: args.candidates })
    });
    service.clearSession(undefined);
    service.configure({ active: true, submissionTools: [probeName], discoveryTools: [discoveryName] });
    const recorded = service.reportToolReturn({ toolName: discoveryName, result: { codes: [known] } });
    assert.equal(recorded.accepted, true, 'discovery return must be accepted');
    assert.deepEqual(recorded.added, [known]);
    const notDiscovery = service.reportToolReturn({ toolName: probeName, result: { codes: [unknown] } });
    assert.equal(notDiscovery.accepted, false, 'submission tool return must not extend discovery set');
    const allowId = 'allow-' + rawTag;
    const allowed = await callProbe(known, allowId);
    assert.equal(allowed.isError, false, allowed.error?.message);
    assert.deepEqual(allowed.value, { executed: true, candidates: [known] });
    const denyId = 'deny-' + rawTag;
    const denied = await callProbe(unknown, denyId);
    const deniedExecuted = denied.isError === false && denied.value?.executed === true;
    assert.equal(deniedExecuted, false, 'undiscovered candidate must not reach tool execution');
    const deniedText = String(denied.error?.message ?? denied.error ?? denied.value?.reason ?? denied.value?.message ?? '');
    assert.ok(deniedText.includes('not discovered'), 'unexpected gate denial: ' + deniedText);
    service.configure({ active: false });
    const offId = 'off-' + rawTag;
    const off = await callProbe(unknown, offId);
    assert.equal(off.isError, false, off.error?.message);
    assert.deepEqual(off.value, { executed: true, candidates: [unknown] });
  } finally {
    try { if (typeof disposeProbe === 'function') disposeProbe(); } catch {}
    try { service.clearSession(undefined); } catch {}
    try { service.configure({ active: original.active, submissionTools: original.submissionTools, discoveryTools: original.discoveryTools }); } catch {}
  }
}

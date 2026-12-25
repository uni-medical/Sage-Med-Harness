// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REPAIR_ORDER,
  createGateState,
  diagnosticToolName,
  repaireToolName,
  parseDiagnosticEvent,
  parseRepairRequest,
  processToolCall,
  resolveSessionKey
} from './index.mjs';

const SESSION = 'unit-session';

function recordDiagnostic(state, version, artifact, result, gateEnabled = true) {
  return processToolCall(state, SESSION, diagnosticToolName, { version, artifact, result }, gateEnabled);
}

function requestCall(state, version, artifact, gateEnabled = true) {
  return processToolCall(state, SESSION, repaireToolName, { version, artifact }, gateEnabled);
}

function runFixedOrder(state, version, diagnostics, gateEnabled) {
  const admitted = [];
  for (const artifact of REPAIR_ORDER) {
    const recorded = recordDiagnostic(state, version, artifact, diagnostics[artifact], gateEnabled);
    assert.equal(recorded.allowed, true);
    const result = requestCall(state, version, artifact, gateEnabled);
    if (result.allowed) admitted.push(artifact);
  }
  return admitted;
}

test('positive', () => {
  const state = createGateState();
  const version = 'v-positive';
  const diagnostics = { spike: 'yes', ghosting: 'no', noise: 'yes', bias: 'no' };
  const admitted = runFixedOrder(state, version, diagnostics, true);
  assert.deepEqual(admitted, ['spike', 'noise']);
  const again = requestCall(state, version, 'spike', true);
  assert.equal(again.allowed, false);
  assert.equal(again.reason, 'REPAIR_GATE: call already admitted for spike on v-positive');
  const absent = requestCall(state, version, 'ghosting', true);
  assert.equal(absent.allowed, false);
  assert.equal(absent.reason, 'REPAIR_GATE: diagnostic result is no for ghosting on v-positive');
});

test('negative', () => {
  const state = createGateState();
  const version = 'v-negative';
  const diagnostics = { spike: 'yes', ghosting: 'no', noise: 'yes', bias: 'no' };
  const admitted = runFixedOrder(state, version, diagnostics, false);
  assert.deepEqual(admitted, ['spike', 'ghosting', 'noise', 'bias']);
});

test('missing diagnostic is rejected', () => {
  const state = createGateState();
  const outcome = requestCall(state, 'v-empty', 'spike', true);
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.reason, 'REPAIR_GATE: no diagnostic result for spike on v-empty');
});

test('version and session isolation', () => {
  const state = createGateState();
  assert.equal(recordDiagnostic(state, 'v-one', 'bias', 'yes').allowed, true);
  const otherSession = processToolCall(state, 'other-session', repaireToolName, { version: 'v-one', artifact: 'bias' }, true);
  assert.equal(otherSession.allowed, false);
  assert.equal(requestCall(state, 'v-one', 'bias', true).allowed, true);
  assert.equal(requestCall(state, 'v-two', 'bias', true).allowed, false);
});

test('parsers and fixed order', () => {
  assert.deepEqual(REPAIR_ORDER, ['spike', 'ghosting', 'noise', 'bias']);
  assert.deepEqual(parseDiagnosticEvent({ version: 'v', artifact: 'spike', result: 'present' }), { version: 'v', artifact: 'spike', result: 'yes' });
  assert.deepEqual(parseDiagnosticEvent(JSON.stringify({ version: 'v', artifact: 'ghosting', result: 'absent' })), { version: 'v', artifact: 'ghosting', result: 'no' });
  assert.deepEqual(parseDiagnosticEvent({ version: 'v', artifact: 'noise', result: 'no' }), { version: 'v', artifact: 'noise', result: 'no' });
  assert.deepEqual(parseRepairRequest({ version: 'v', artifact: 'bias', extra: true }), { version: 'v', artifact: 'bias' });
  assert.equal(parseDiagnosticEvent(null), null);
  assert.equal(parseDiagnosticEvent({ version: '', artifact: 'spike', result: 'yes' }), null);
  assert.equal(parseDiagnosticEvent({ version: 'v', artifact: 'motion', result: 'yes' }), null);
  assert.equal(parseDiagnosticEvent({ version: 'v', artifact: 'spike', result: 'maybe' }), null);
  assert.equal(parseDiagnosticEvent({ version: 'v', artifact: 'spike', result: 'toString' }), null);
  assert.equal(parseRepairRequest({ version: 'v', artifact: 'motion' }), null);
  assert.equal(parseRepairRequest({ version: 'v' }), null);
});

test('unrelated tools pass and invalid events fail closed', () => {
  const state = createGateState();
  const other = processToolCall(state, SESSION, 'host_native_tool', { anything: true }, true);
  assert.deepEqual(other, { allowed: true });
  const invalidCall = processToolCall(state, SESSION, repaireToolName, { version: 'v', artifact: 'motion' }, true);
  assert.equal(invalidCall.allowed, false);
  assert.equal(invalidCall.reason, 'REPAIR_GATE: invalid call arguments');
  const invalidDiagnostic = processToolCall(state, SESSION, diagnosticToolName, { version: 'v', artifact: 'spike', result: 'maybe' }, true);
  assert.equal(invalidDiagnostic.allowed, false);
  assert.equal(invalidDiagnostic.reason, 'REPAIR_GATE: invalid diagnostic-result event');
});

test('latest diagnostic and at most one admitted call', () => {
  const state = createGateState();
  assert.equal(recordDiagnostic(state, 'v-mut', 'bias', 'no').allowed, true);
  const blocked = requestCall(state, 'v-mut', 'bias', true);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'REPAIR_GATE: diagnostic result is no for bias on v-mut');
  assert.equal(recordDiagnostic(state, 'v-mut', 'bias', 'yes').allowed, true);
  assert.equal(requestCall(state, 'v-mut', 'bias', true).allowed, true);
  const duplicate = requestCall(state, 'v-mut', 'bias', true);
  assert.equal(duplicate.allowed, false);
  assert.equal(duplicate.reason, 'REPAIR_GATE: call already admitted for bias on v-mut');
  assert.equal(requestCall(state, 'v-mut', 'spike', true).allowed, false);
});

test('session key resolution', () => {
  assert.equal(resolveSessionKey({ agent: { session: { id: 's-1' } } }), 's-1');
  assert.equal(resolveSessionKey({ agent: { session: { header: { id: 's-2' } } } }), 's-2');
  assert.equal(resolveSessionKey({ agent: { sessionId: 's-3' } }), 's-3');
  const fallback = resolveSessionKey({});
  assert.equal(typeof fallback, 'string');
  assert.equal(fallback.length > 0, true);
});

export async function runtimeCheck(ctx, assert) {
  const uid = () => globalThis.crypto.randomUUID();
  const call = async (toolName, input) => {
    const callId = uid();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  };

  const version = 'rt-' + uid();
  let item = await call(diagnosticToolName, { version, artifact: 'spike', result: 'yes' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value?.type, 'diagnostic-result');
  assert.equal(item.value?.version, version);
  assert.equal(item.value?.artifact, 'spike');
  assert.equal(item.value?.result, 'yes');

  item = await call(repaireToolName, { version, artifact: 'spike' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value?.type, 'repair-call');
  assert.equal(item.value?.version, version);
  assert.equal(item.value?.artifact, 'spike');

  item = await call(repaireToolName, { version, artifact: 'spike' });
  assert.equal(item.isError, true, 'second call must be intercepted: ' + JSON.stringify(item));
  assert.ok(String(item.error?.message ?? item.error ?? '').includes('REPAIR_GATE: call already admitted'));

  const versionSequence = 'rt-' + uid();
  const answers = { spike: 'yes', ghosting: 'no', noise: 'yes', bias: 'no' };
  for (const artifact of REPAIR_ORDER) {
    item = await call(diagnosticToolName, { version: versionSequence, artifact, result: answers[artifact] });
    assert.equal(item.isError, false, item.error?.message);
  }
  for (const artifact of REPAIR_ORDER) {
    item = await call(repaireToolName, { version: versionSequence, artifact });
    if (answers[artifact] === 'yes') {
      assert.equal(item.isError, false, item.error?.message);
      assert.equal(item.value?.type, 'repair-call');
      assert.equal(item.value?.version, versionSequence);
      assert.equal(item.value?.artifact, artifact);
    } else {
      assert.equal(item.isError, true, 'no-diagnostic item must be intercepted: ' + artifact + ' ' + JSON.stringify(item));
      assert.ok(String(item.error?.message ?? item.error ?? '').includes('REPAIR_GATE: diagnostic result is no'));
    }
  }

  const versionWithout = 'rt-' + uid();
  item = await call(repaireToolName, { version: versionWithout, artifact: 'bias' });
  assert.equal(item.isError, true, 'call without diagnostic must be intercepted: ' + JSON.stringify(item));
  assert.ok(String(item.error?.message ?? item.error ?? '').includes('REPAIR_GATE: no diagnostic result'));
}
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SESSION_KEY,
  buildMemoryText,
  createSessionState,
  evaluateMemoryGate,
  isGateRequest,
  normalizeFlag,
  resolveSessionKey,
  runMemoryGateAssembly,
} from './index.mjs';

const testMemory = [
  { kind: 'tool-conclusion', text: 'synthetic-tool-conclusion-A' },
  { kind: 'edv-validation', text: 'synthetic-edv-validation-B' },
];

test('positive', () => {
  const enabled = runMemoryGateAssembly({
    ...createSessionState(),
    flag: 'enable',
    memory: testMemory,
    pendingRequest: { id: 'pos-enabled-request', kind: 'plan' },
  }, true);
  assert.equal(enabled.applies, true);
  assert.equal(enabled.trace.read, true);
  assert.equal(enabled.trace.injected, true);
  assert.equal(enabled.trace.blocked, false);
  assert.equal(enabled.trace.completed, true);
  assert.ok(enabled.text.includes('synthetic-tool-conclusion-A'));
  assert.ok(enabled.text.includes('synthetic-edv-validation-B'));
  assert.equal(enabled.state.pendingRequest, null);
  assert.equal(enabled.trace.requestId, 'pos-enabled-request');

  const removed = runMemoryGateAssembly({
    ...createSessionState(),
    flag: 'remove',
    memory: testMemory,
    pendingRequest: { id: 'pos-removed-request', kind: 'plan' },
  }, true);
  assert.equal(removed.applies, true);
  assert.equal(removed.trace.read, false);
  assert.equal(removed.trace.injected, false);
  assert.equal(removed.trace.blocked, true);
  assert.equal(removed.trace.completed, true);
  assert.equal(removed.text, '');
  assert.equal(removed.state.pendingRequest, null);
  assert.equal(removed.trace.requestId, 'pos-removed-request');
});

test('negative', () => {
  const enabled = runMemoryGateAssembly({
    ...createSessionState(),
    flag: 'enable',
    memory: testMemory,
    pendingRequest: { id: 'neg-enabled-request', kind: 'plan' },
  }, false);
  const removed = runMemoryGateAssembly({
    ...createSessionState(),
    flag: 'remove',
    memory: testMemory,
    pendingRequest: { id: 'neg-removed-request', kind: 'plan' },
  }, false);
  assert.equal(enabled.trace.read, true);
  assert.equal(removed.trace.read, true);
  assert.equal(removed.trace.injected, true);
  assert.equal(removed.trace.blocked, false);
  assert.equal(removed.trace.completed, true);
  assert.equal(removed.text, enabled.text);
  assert.ok(removed.text.includes('synthetic-tool-conclusion-A'));
  assert.ok(removed.text.includes('synthetic-edv-validation-B'));
});

test('unit: team-assembly request uses same gate', () => {
  const outcome = runMemoryGateAssembly({
    ...createSessionState(),
    flag: 'remove',
    memory: testMemory,
    pendingRequest: { id: 'team-assembly-request', kind: 'team-assembly' },
  }, true);
  assert.equal(outcome.applies, true);
  assert.equal(outcome.trace.kind, 'team-assembly');
  assert.equal(outcome.trace.blocked, true);
  assert.equal(outcome.trace.completed, true);
  assert.equal(outcome.text, '');
});

test('unit: no plan or team request leaves request and prompt unchanged', () => {
  const state = {
    ...createSessionState(),
    flag: 'remove',
    memory: testMemory,
    pendingRequest: { id: 'other-request', kind: 'report-generation' },
  };
  const outcome = runMemoryGateAssembly(state, true);
  assert.equal(outcome.applies, false);
  assert.equal(outcome.text, '');
  assert.equal(outcome.state, state);
  assert.equal(outcome.state.pendingRequest.kind, 'report-generation');
  assert.equal(outcome.trace, null);
});

test('unit: missing flag blocks memory and marks missing flag', () => {
  const outcome = runMemoryGateAssembly({
    ...createSessionState(),
    memory: testMemory,
    pendingRequest: { id: 'missing-flag-request', kind: 'plan' },
  }, true);
  assert.equal(outcome.trace.missingFlag, true);
  assert.equal(outcome.trace.read, false);
  assert.equal(outcome.trace.blocked, true);
  assert.equal(outcome.trace.completed, true);
  assert.equal(outcome.text, '');
});

test('unit: helpers and invalid inputs', () => {
  assert.equal(normalizeFlag('enable'), 'enable');
  assert.equal(normalizeFlag('remove'), 'remove');
  assert.equal(normalizeFlag('unknown'), null);
  assert.equal(isGateRequest({ kind: 'plan' }), true);
  assert.equal(isGateRequest({ kind: 'team-assembly' }), true);
  assert.equal(isGateRequest({ kind: 'other' }), false);
  assert.equal(isGateRequest(null), false);
  assert.equal(resolveSessionKey({ sessionId: 'session-1' }), 'session-1');
  assert.equal(resolveSessionKey({ session: { id: 'session-2' } }), 'session-2');
  assert.equal(resolveSessionKey({ agent: { session: { id: 'session-3' } } }), 'session-3');
  assert.equal(resolveSessionKey(null), DEFAULT_SESSION_KEY);
  const empty = evaluateMemoryGate({
    gateEnabled: true,
    flag: 'enable',
    request: { id: 'empty', kind: 'plan' },
    memory: [],
  });
  assert.equal(empty.applies, true);
  assert.equal(empty.inject, false);
  assert.equal(empty.read, false);
  assert.equal(empty.completed, true);
  assert.equal(empty.text, '');
  const invalidMemory = evaluateMemoryGate({
    gateEnabled: true,
    flag: 'enable',
    request: { id: 'invalid', kind: 'plan' },
    memory: [null, { kind: 'other', text: 'must-not-appear' }],
  });
  assert.equal(invalidMemory.inject, false);
  assert.equal(invalidMemory.text, '');
  assert.equal(buildMemoryText([]), '');
});

function uniqueId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

async function callGateTool(ctx, assert, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'memory-access-gate-control',
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'memory-access-gate tool result missing');
  const result = hit.result;
  assert.equal(result.isError, false, result.error?.message);
  return result.value;
}

function collectPromptText(assembled) {
  return `${JSON.stringify(assembled?.sections ?? [])}\n${JSON.stringify(assembled?.contexts ?? [])}`;
}

export async function runtimeCheck(ctx, assert) {
  const runId = uniqueId('mg');
  const toolText = `synthetic-tool-${runId}`;
  const edvText = `synthetic-edv-${runId}`;
  const memory = [
    { kind: 'tool-conclusion', text: toolText },
    { kind: 'edv-validation', text: edvText },
  ];
  try {
    await callGateTool(ctx, assert, {
      action: 'configure',
      flag: 'enable',
      memory,
    }, uniqueId('mg-cfg-enable'));
    await callGateTool(ctx, assert, {
      action: 'request',
      requestId: uniqueId('mg-req-enable'),
      kind: 'plan',
    }, uniqueId('mg-req-enable-call'));
    const enabledPromptText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(enabledPromptText.includes(toolText), 'enabled plan prompt should include prior tool conclusion');
    assert.ok(enabledPromptText.includes(edvText), 'enabled plan prompt should include EDV validation result');
    const enabledInspect = await callGateTool(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-enable'));
    assert.ok(enabledInspect.trace, 'enabled trace missing');
    assert.equal(enabledInspect.trace.read, true);
    assert.equal(enabledInspect.trace.injected, true);
    assert.equal(enabledInspect.trace.blocked, false);
    assert.equal(enabledInspect.trace.completed, true);

    await callGateTool(ctx, assert, {
      action: 'configure',
      flag: 'remove',
      memory,
    }, uniqueId('mg-cfg-remove'));
    await callGateTool(ctx, assert, {
      action: 'request',
      requestId: uniqueId('mg-req-remove'),
      kind: 'plan',
    }, uniqueId('mg-req-remove-call'));
    const removedPromptText = collectPromptText(await ctx.systemPrompt.assemble({}));
    assert.equal(removedPromptText.includes(toolText), false, 'removed plan prompt must not include prior tool conclusion');
    assert.equal(removedPromptText.includes(edvText), false, 'removed plan prompt must not include EDV validation result');
    const removedInspect = await callGateTool(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-remove'));
    assert.ok(removedInspect.trace, 'removed trace missing');
    assert.equal(removedInspect.trace.read, false);
    assert.equal(removedInspect.trace.injected, false);
    assert.equal(removedInspect.trace.blocked, true);
    assert.equal(removedInspect.trace.completed, true);
  } finally {
    try {
      await callGateTool(ctx, assert, { action: 'clear' }, uniqueId('mg-clear'));
    } catch (_error) {
    }
  }
}
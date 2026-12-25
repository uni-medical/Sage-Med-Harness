// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SCOPE,
  createScopeState,
  applyMemoryAction,
  setEnabledState,
  resetState,
  recordAttemptInState,
  validateAttempt,
  validateConfig,
  effectiveEnabled,
  selectLatestAttempts,
  renderMemoryPrompt,
  publicMemoryState,
  resolveAssemblyScope,
  resolveToolScope
} from './index.mjs';

const effictiveEnabled = effectiveEnabled;

function attempt(id, value) {
  return {
    attemptId: id,
    priorityChanges: [{ objectiveId: 'objective-synthetic', from: 1, to: value }],
    dvhMetrics: { metric: 'synthetic-metric', value },
    failedOrNearFailedGoals: [{ goalId: 'goal-synthetic', status: 'still-open' }]
  };
}

test('positive', () => {
  let state = createScopeState();
  let result = applyMemoryAction(state, 'set', { enabled: true }, null, 'case-A');
  assert.equal(result.ok, true, result.reason);
  state = result.state;
  for (let index = 1; index <= 4; index += 1) {
    result = applyMemoryAction(state, 'record', { caseId: 'case-A', attempt: attempt('p-' + index, index) }, null, 'case-A');
    assert.equal(result.ok, true, result.reason);
    state = result.state;
  }
  const prompt = renderMemoryPrompt(state, null);
  assert.equal(prompt.includes('p-2'), true);
  assert.equal(prompt.includes('p-3'), true);
  assert.equal(prompt.includes('p-4'), true);
  assert.equal(prompt.includes('p-1'), false);
  const view = publicMemoryState(state, null);
  assert.equal(view.enabled, true);
  assert.deepEqual(view.latestAttempts.map((item) => item.attemptId), ['p-2', 'p-3', 'p-4']);
  const bounded = applyMemoryAction(state, 'reset', { caseId: 'case-B' }, null, 'case-B');
  assert.equal(bounded.ok, true, bounded.reason);
  assert.equal(renderMemoryPrompt(bounded.state, null), '');
  const nextCase = applyMemoryAction(bounded.state, 'record', { caseId: 'case-B', attempt: attempt('b-1', 9) }, null, 'case-B');
  assert.equal(nextCase.ok, true, nextCase.reason);
  const nextPrompt = renderMemoryPrompt(nextCase.state, null);
  assert.equal(nextPrompt.includes('b-1'), true);
  assert.equal(nextPrompt.includes('p-4'), false);
});

test('negative', () => {
  let state = createScopeState();
  let result = applyMemoryAction(state, 'set', { enabled: false }, null, 'case-A');
  assert.equal(result.ok, true, result.reason);
  state = result.state;
  for (let index = 1; index <= 4; index += 1) {
    result = applyMemoryAction(state, 'record', { caseId: 'case-A', attempt: attempt('n-' + index, index) }, null, 'case-A');
    assert.equal(result.ok, true, result.reason);
    state = result.state;
  }
  assert.equal(renderMemoryPrompt(state, null), '');
  const view = publicMemoryState(state, null);
  assert.equal(view.enabled, false);
  assert.equal(view.attemptCount, 4);
  assert.equal(view.latestAttempts.length, 0);

  let unset = createScopeState();
  for (let index = 1; index <= 4; index += 1) {
    const rec = applyMemoryAction(unset, 'record', { attempt: attempt('u-' + index, index) }, null, 'case-U');
    assert.equal(rec.ok, true, rec.reason);
    unset = rec.state;
  }
  assert.equal(publicMemoryState(unset, null).settingKnown, false);
  assert.equal(renderMemoryPrompt(unset, null), '');
});

test('attempt-validation-and-limit', () => {
  const valid = validateAttempt(attempt('v-1', 2));
  assert.equal(valid.ok, true, valid.reason);
  const fromString = validateAttempt(JSON.stringify(attempt('v-2', 3)));
  assert.equal(fromString.ok, true, fromString.reason);
  assert.equal(validateAttempt(null).ok, false);
  assert.equal(validateAttempt({ attemptId: 'x' }).ok, false);
  assert.equal(validateAttempt({ priorityChanges: [], dvhMetrics: 'bad', failedOrNearFailedGoals: [] }).ok, false);
  assert.equal(validateAttempt({ priorityChanges: [], dvhMetrics: {}, failedOrNearFailedGoals: 3 }).ok, false);
  const filtered = validateAttempt({ priorityChanges: [], dvhMetrics: [], failedOrNearFailedGoals: {} });
  assert.equal(filtered.ok, true, filtered.reason);
  let state = createScopeState();
  for (let index = 1; index <= 5; index += 1) {
    const rec = recordAttemptInState(state, 'case-L', attempt('l-' + index, index));
    assert.equal(rec.ok, true, rec.reason);
    state = rec.state;
  }
  assert.deepEqual(selectLatestAttempts(state.attempts).map((item) => item.attemptId), ['l-3', 'l-4', 'l-5']);
});

test('case-reset-and-boundary', () => {
  let state = recordAttemptInState(createScopeState(), 'case-A', attempt('a-1', 1)).state;
  assert.equal(state.attempts.length, 1);
  state = recordAttemptInState(state, 'case-B', attempt('b-1', 2)).state;
  assert.equal(state.caseId, 'case-B');
  assert.deepEqual(state.attempts.map((item) => item.attemptId), ['b-1']);
  state = recordAttemptInState(state, 'case-B', attempt('b-2', 3)).state;
  const reset = resetState(state, 'case-C');
  assert.equal(reset.ok, true, reset.reason);
  assert.equal(reset.state.caseId, 'case-C');
  assert.equal(reset.state.attempts.length, 0);
  assert.equal(reset.state.enabled, null);
});

test('config-and-scope-resolution', () => {
  assert.deepEqual(validateConfig(undefined), { ok: true, enabled: null });
  assert.deepEqual(validateConfig({ intraCaseMemory: false }), { ok: true, enabled: false });
  assert.deepEqual(validateConfig({ intraCaseMemory: true }), { ok: true, enabled: true });
  assert.equal(validateConfig({ intraCaseMemory: 'true' }).ok, false);
  assert.equal(effectiveEnabled({ enabled: false }, true), false);
  assert.equal(effectiveEnabled({ enabled: true }, false), true);
  assert.equal(effectiveEnabled({ enabled: null }, true), true);
  assert.equal(effectiveEnabled({ enabled: null }, null), null);
  assert.equal(resolveToolScope(undefined), DEFAULT_SCOPE);
  assert.equal(resolveToolScope({ agent: { session: { id: 's-1' } } }), 's-1');
  assert.equal(resolveAssemblyScope({ sessionId: 's-2' }), 's-2');
  assert.equal(resolveAssemblyScope({ session: { id: 's-3' } }), 's-3');
  assert.equal(resolveAssemblyScope({ agent: { session: { id: 's-4' } } }), 's-4');
  assert.equal(resolveAssemblyScope({}), DEFAULT_SCOPE);
});

function makeUnique(prefix) {
  const hostCrypto = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
  const token = hostCrypto && typeof hostCrypto.randomUUID === 'function'
    ? hostCrypto.randomUUID()
    : String(Date.now()) + '-' + Math.random().toString(36).slice(2);
  return prefix + '-' + token;
}

function assembledText(value) {
  const pieces = [];
  const seen = new Set();
  function visit(node, depth) {
    if (node === null || node === undefined || depth > 6) {
      return;
    }
    if (typeof node === 'string') {
      pieces.push(node);
      return;
    }
    if (typeof node !== 'object') {
      return;
    }
    if (seen.has(node)) {
      return;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      visit(node[key], depth + 1);
    }
  }
  visit(value, 0);
  return pieces.join('\n');
}

export async function runtimeCheck(ctx, assert) {
  const probe = makeUnique('icm');
  const caseA = probe + '-case-a';
  const caseB = probe + '-case-b';
  const callTool = async (args) => {
    const callId = makeUnique('icm-call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'intraCaseMemory', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool result exists');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  try {
    const enabled = await callTool({ action: 'set', enabled: true });
    assert.equal(enabled.ok, true, enabled.reason);
    const resetA = await callTool({ action: 'reset', caseId: caseA });
    assert.equal(resetA.ok, true, resetA.reason);
    for (let index = 1; index <= 4; index += 1) {
      const rec = await callTool({
        action: 'record',
        caseId: caseA,
        attempt: attempt(probe + '-a-' + index, index)
      });
      assert.equal(rec.ok, true, rec.reason);
    }
    const withA = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(withA.includes(probe + '-a-4'), true, 'newest same-case attempt appears in prompt');
    assert.equal(withA.includes(probe + '-a-3'), true, 'third-latest attempt appears in prompt');
    assert.equal(withA.includes(probe + '-a-2'), true, 'second-latest attempt appears in prompt');
    assert.equal(withA.includes(probe + '-a-1'), false, 'older attempt beyond limit is excluded');

    const resetB = await callTool({ action: 'reset', caseId: caseB });
    assert.equal(resetB.ok, true, resetB.reason);
    const afterReset = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterReset.includes(probe + '-a-4'), false, 'boundary reset removes old case attempts');

    const recB = await callTool({
      action: 'record',
      caseId: caseB,
      attempt: attempt(probe + '-b-1', 7)
    });
    assert.equal(recB.ok, true, recB.reason);
    const withB = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(withB.includes(probe + '-b-1'), true, 'new case attempt appears in prompt');
    assert.equal(withB.includes(probe + '-a-4'), false, 'old case attempt stays invisible');

    const disabled = await callTool({ action: 'set', enabled: false });
    assert.equal(disabled.ok, true, disabled.reason);
    const offPrompt = assembledText(await ctx.systemPrompt.assemble({}));
    assert.equal(offPrompt.includes(probe + '-b-1'), false, 'disabled memory is not injected');

    const view = await callTool({ action: 'state' });
    assert.equal(view.ok, true);
    assert.equal(view.memory.enabled, false);
    assert.equal(view.memory.attemptCount, 1);
  } finally {
    await callTool({ action: 'reset' });
    await callTool({ action: 'set', enabled: false });
  }
}
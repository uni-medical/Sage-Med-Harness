// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  tokenLimit,
  stopToolName,
  answerSynthesisToolName,
  createBudgetState,
  dedupContextNodes,
  applyBudget
} from './index.mjs';

test('positive', () => {
  const next = applyBudget(
    createBudgetState(),
    {
      estimatedTokens: 120001,
      nodes: [
        { sectionId: 'sec-a', text: 'first' },
        { sectionId: 'sec-a', text: 'duplicate' }
      ]
    },
    { active: true }
  );
  assert.equal(next.halted, true);
  assert.equal(next.phase, 'answer-synthesis');
  assert.equal(next.estimatedTokens, 120001);
  assert.equal(next.nodes.length, 1);
});

test('negative', () => {
  const next = applyBudget(
    createBudgetState(),
    {
      estimatedTokens: 120000,
      nodes: [{ sectionId: 'sec-a', text: 'first' }]
    },
    { active: true }
  );
  assert.equal(next.halted, false);
  assert.equal(next.phase, 'retrieval');
  assert.equal(next.estimatedTokens, 120000);
  assert.equal(next.nodes.length, 1);
});

test('threshold-boundary', () => {
  assert.equal(applyBudget(createBudgetState(), { estimatedTokens: 120000 }, {}).halted, false);
  assert.equal(applyBudget(createBudgetState(), { estimatedTokens: 120001 }, {}).halted, true);
});

test('disabled-budget-control', () => {
  const next = applyBudget(createBudgetState(), { estimatedTokens: 120001 }, { active: false });
  assert.equal(next.halted, false);
  assert.equal(next.phase, 'retrieval');
});

test('exceeded-state-remains-halted', () => {
  let state = applyBudget(createBudgetState(), { estimatedTokens: 120001 }, { active: true });
  state = applyBudget(state, { estimatedTokens: 0, nodes: [{ sectionId: 'later' }] }, { active: true });
  assert.equal(state.halted, true);
  assert.equal(state.phase, 'answer-synthesis');
  assert.equal(state.estimatedTokens, 120001);
  assert.equal(state.nodes.length, 1);
});

test('dedup-by-section-id', () => {
  const unique = dedupContextNodes([
    { sectionId: 'a', value: 1 },
    { sectionId: 'b', value: 2 },
    { sectionId: 'a', value: 3 }
  ]);
  assert.deepEqual(unique, [{ sectionId: 'a', value: 1 }, { sectionId: 'b', value: 2 }]);
});

test('invalid-input-is-rejected', () => {
  assert.throws(() => applyBudget(createBudgetState(), { estimatedTokens: NaN }, {}), TypeError);
  assert.throws(() => applyBudget(createBudgetState(), { estimatedTokens: -1 }, {}), TypeError);
  assert.throws(() => applyBudget(createBudgetState(), { estimatedTokens: 1 / 0 }, {}), TypeError);
  assert.throws(() => applyBudget(createBudgetState(), { estimatedTokens: 1 }, { active: 'yes' }), TypeError);
  assert.throws(() => dedupContextNodes([{ sectionId: '' }]), TypeError);
});

test('plugin-exports', () => {
  assert.equal(name, 'med-budget-early-stop');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
  assert.equal(tokenLimit, 120000);
  assert.equal(stopToolName, 'medBudgetEarlyStopGate');
  assert.equal(answerSynthesisToolName, 'medBudgetEarlyStopCheck');
});

export async function runtimeCheck(ctx, assert) {
  const definitions = ctx.tools.definitions();
  const registeredNames = definitions.map(entry => entry?.name);
  assert.ok(registeredNames.includes(stopToolName), 'stop tool must be registered in host');
  assert.ok(registeredNames.includes(answerSynthesisToolName), 'answer-synthesis status tool must be registered in host');

  const signal = new AbortController().signal;

  async function invoke(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'batch results must be present');
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit, 'matching tool result must be present');
    assert.ok(hit.result, 'tool result item must be present');
    return hit.result;
  }

  const unique = globalThis.crypto.randomUUID();
  const negativeKey = `runtime-check-${unique}-negative`;
  const positiveKey = `runtime-check-${unique}-positive`;
  const afterInnerKey = `runtime-check-${unique}-after-inner`;
  const gateInnerKey = `runtime-check-${unique}-gate-inner`;

  const negativeItem = await invoke(stopToolName, {
    estimatedTokens: 50000,
    contextNodes: [
      { sectionId: 'neg-1', text: 'a' },
      { sectionId: 'neg-1', text: 'b' }
    ],
    sessionKey: negativeKey,
    nextTool: {
      name: answerSynthesisToolName,
      arguments: { sessionKey: gateInnerKey }
    }
  });
  assert.equal(negativeItem.isError, false, negativeItem.error?.message);
  assert.equal(negativeItem.value.halted, false);
  assert.equal(negativeItem.value.phase, 'retrieval');
  assert.equal(negativeItem.value.dedupNodeCount, 1);

  assert.equal(negativeItem.value.nextToolExecuted, true);
  assert.equal(negativeItem.value.nextToolIsError, false);
  assert.equal(negativeItem.value.nextToolName, answerSynthesisToolName);
  assert.equal(typeof negativeItem.value.nextToolCallId, 'string');
  assert.equal(negativeItem.value.nextToolResult.halted, false);
  const refreshed = await invoke(answerSynthesisToolName, { sessionKey: gateInnerKey, estimatedTokens: tokenLimit });
  assert.equal(refreshed.isError, false);
  assert.equal(refreshed.value.halted, false);
  const preserved = await invoke(answerSynthesisToolName, { sessionKey: gateInnerKey, estimatedTokens: 0 });
  assert.equal(preserved.value.estimatedTokens, tokenLimit);
  const unmodified = await invoke(answerSynthesisToolName, { sessionKey: negativeKey });
  assert.equal(unmodified.value.estimatedTokens, negativeItem.value.estimatedTokens);
  const invalid = await invoke(answerSynthesisToolName, { sessionKey: gateInnerKey, estimatedTokens: -1 });
  assert.equal(invalid.isError, true);

  const positiveItem = await invoke(stopToolName, {
    estimatedTokens: 120001,
    contextNodes: [
      { sectionId: 'pos-1', text: 'a' },
      { sectionId: 'pos-1', text: 'b' }
    ],
    sessionKey: positiveKey,
    nextTool: {
      name: answerSynthesisToolName,
      arguments: { sessionKey: afterInnerKey }
    }
  });
  assert.equal(positiveItem.isError, false, positiveItem.error?.message);
  assert.equal(positiveItem.value.halted, true);
  assert.equal(positiveItem.value.phase, 'answer-synthesis');
  assert.equal(positiveItem.value.nextToolExecuted, false);
  assert.ok(positiveItem.value.answerSynthesisEntry, 'answer synthesis entry must be present when halted');
  assert.equal(positiveItem.value.answerSynthesisEntry.phase, 'answer-synthesis');
  assert.equal(positiveItem.value.dedupNodeCount, 1);

  const statusItem = await invoke(answerSynthesisToolName, { sessionKey: positiveKey });
  assert.equal(statusItem.isError, false, statusItem.error?.message);
  assert.equal(statusItem.value.halted, true);
  assert.equal(statusItem.value.phase, 'answer-synthesis');
  assert.equal(statusItem.value.dedupNodeCount, 1);

  const afterHaltItem = await invoke(stopToolName, {
    estimatedTokens: 0,
    sessionKey: positiveKey,
    nextTool: {
      name: answerSynthesisToolName,
      arguments: { sessionKey: gateInnerKey }
    }
  });
  assert.equal(afterHaltItem.isError, false, afterHaltItem.error?.message);
  assert.equal(afterHaltItem.value.halted, true);
  assert.equal(afterHaltItem.value.nextToolExecuted, false);
}
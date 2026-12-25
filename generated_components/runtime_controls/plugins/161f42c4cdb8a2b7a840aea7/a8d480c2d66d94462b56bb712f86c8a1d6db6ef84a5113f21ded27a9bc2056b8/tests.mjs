// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeCacheStep,
  inspectMemory,
  listCachedOutputs,
  normalizeToolCalls,
  planDispatch,
  renderCacheSection
} from './index.mjs';

function collectStrings(value, output) {
  if (typeof value === 'string') {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectStrings(value[key], output);
  }
}

function assemblyText(assembly) {
  const parts = [];
  collectStrings(assembly, parts);
  return parts.join(String.fromCharCode(10));
}

test('positive', async () => {
  const argsText = JSON.stringify({ x: 1 });
  const priorMemory = [{
    thoughts: 'prior step',
    tools: [{ cacheKey: 'positive-key', toolName: 'synthetic.echo', argumentsText: argsText }],
    results: [{ cacheKey: 'positive-key', toolName: 'synthetic.echo', argumentsText: argsText, hit: false, isError: false, output: 'cached-output-42' }]
  }];
  let executed = 0;
  const step = await executeCacheStep(priorMemory, 'repeat step', [
    { cacheKey: 'positive-key', toolName: 'synthetic.echo', arguments: { x: 1 } }
  ], async (misses) => {
    executed += misses.length;
    return misses.map(() => ({ isError: false, outputText: 'must-not-run' }));
  });
  assert.equal(step.rejected, null);
  assert.equal(step.decisions[0].hit, true);
  assert.equal(step.results[0].hit, true);
  assert.equal(step.results[0].isError, false);
  assert.equal(step.results[0].output, 'cached-output-42');
  assert.equal(executed, 0, 'a cache hit must not execute the cached tool again');
  assert.equal(step.memory.length, 2, 'the repeat step must still record thoughts, tools and results');
  const section = renderCacheSection(step.memory);
  assert.equal(section.includes('positive-key'), true);
  assert.equal(section.includes('cached-output-42'), true);
  assert.equal(inspectMemory(step.memory).recordCount, 2);
  assert.equal(listCachedOutputs(step.memory).length, 1);
});

test('negative', async () => {
  assert.equal(renderCacheSection([]), '');
  assert.equal(inspectMemory([]).cached.length, 0);
  let executed = 0;
  const step = await executeCacheStep([], 'fresh step', [
    { cacheKey: 'negative-key', toolName: 'synthetic.echo', arguments: { x: 1 } }
  ], async (misses) => {
    executed += misses.length;
    return misses.map(() => ({ isError: false, outputText: 'fresh-output-7' }));
  });
  assert.equal(step.rejected, null);
  assert.equal(step.decisions[0].hit, false);
  assert.equal(step.results[0].hit, false);
  assert.equal(step.results[0].isError, false);
  assert.equal(step.results[0].output, 'fresh-output-7');
  assert.equal(executed, 1, 'a cache miss must execute the requested tool');
  assert.equal(step.memory.length, 1);
});

test('partial hits execute only missed calls in one batch', async () => {
  const argsText = JSON.stringify({ x: 1 });
  const memory = [{
    thoughts: 'prior step',
    tools: [{ cacheKey: 'hit-key', toolName: 'synthetic.tool', argumentsText: argsText }],
    results: [{ cacheKey: 'hit-key', toolName: 'synthetic.tool', argumentsText: argsText, hit: false, isError: false, output: 'old-output' }]
  }];
  let missedNames = [];
  const step = await executeCacheStep(memory, 'batch step', [
    { cacheKey: 'hit-key', toolName: 'synthetic.tool', arguments: { x: 1 } },
    { cacheKey: 'miss-key', toolName: 'synthetic.tool', arguments: { x: 1 } }
  ], async (misses) => {
    missedNames = misses.map((call) => call.cacheKey);
    return [{ isError: false, outputText: 'new-output' }];
  });
  assert.equal(step.rejected, null);
  assert.deepEqual(missedNames, ['miss-key']);
  assert.equal(step.results.length, 2);
  assert.equal(step.results[0].hit, true);
  assert.equal(step.results[0].output, 'old-output');
  assert.equal(step.results[1].hit, false);
  assert.equal(step.results[1].output, 'new-output');
  assert.equal(step.memory.length, 2);
  assert.equal(step.memory[1].tools.length, 2);
  assert.equal(step.memory[1].results.length, 2);
});

test('cache key conflict is rejected without execution', async () => {
  const argsText = JSON.stringify({ x: 1 });
  const memory = [{
    thoughts: 'prior step',
    tools: [{ cacheKey: 'same-key', toolName: 'synthetic.a', argumentsText: argsText }],
    results: [{ cacheKey: 'same-key', toolName: 'synthetic.a', argumentsText: argsText, hit: false, isError: false, output: 'old-output' }]
  }];
  let executed = 0;
  const step = await executeCacheStep(memory, 'changed tool step', [
    { cacheKey: 'same-key', toolName: 'synthetic.b', arguments: { x: 1 } }
  ], async () => {
    executed += 1;
    return [{ isError: false, outputText: 'new-output' }];
  });
  assert.equal(step.rejected.reason, 'cache-key-conflict');
  assert.equal(executed, 0);
  assert.equal(step.memory, memory);
});

test('repeated cache key in one dispatch is rejected', async () => {
  let executed = 0;
  const step = await executeCacheStep([], 'repeated step', [
    { cacheKey: 'same-key', toolName: 'synthetic.tool', arguments: {} },
    { cacheKey: 'same-key', toolName: 'synthetic.tool', arguments: {} }
  ], async () => {
    executed += 1;
    return [
      { isError: false, outputText: 'one' },
      { isError: false, outputText: 'two' }
    ];
  });
  assert.equal(step.rejected.reason, 'repeated-cache-key');
  assert.equal(executed, 0);
  assert.equal(step.memory.length, 0);
});

test('tool errors are recorded but not reused as cached output', async () => {
  const step = await executeCacheStep([], 'error step', [
    { cacheKey: 'error-key', toolName: 'synthetic.tool', arguments: {} }
  ], async () => [{ isError: true, errorText: 'tool failed' }]);
  assert.equal(step.rejected, null);
  assert.equal(step.results[0].isError, true);
  assert.equal(step.results[0].error, 'tool failed');
  assert.equal(step.memory.length, 1);
  assert.equal(listCachedOutputs(step.memory).length, 0);
  assert.equal(renderCacheSection(step.memory), '');
});

test('planDispatch separates hits and misses', () => {
  const argsText = JSON.stringify({ a: 1 });
  const memory = [{
    thoughts: 'prior',
    tools: [],
    results: [{ cacheKey: 'known-key', toolName: 'synthetic.tool', argumentsText: argsText, hit: false, isError: false, output: 'known-output' }]
  }];
  const calls = normalizeToolCalls([
    { cacheKey: 'known-key', toolName: 'synthetic.tool', arguments: { a: 1 } },
    { cacheKey: 'unknown-key', toolName: 'synthetic.tool', arguments: { a: 1 } }
  ]);
  const plan = planDispatch(memory, calls);
  assert.equal(plan.rejected, null);
  assert.equal(plan.decisions.length, 2);
  assert.equal(plan.decisions[0].hit, true);
  assert.equal(plan.decisions[0].cachedOutput, 'known-output');
  assert.equal(plan.decisions[1].hit, false);
  assert.equal(plan.decisions[1].cachedOutput, null);
});

test('serialized calls and arguments are parsed and validated', () => {
  const argumentsJson = JSON.stringify({ a: 1, b: 'x' });
  const callsJson = JSON.stringify([
    { cacheKey: 'serial-key', toolName: 'synthetic.tool', arguments: argumentsJson }
  ]);
  const normalized = normalizeToolCalls(callsJson);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].cacheKey, 'serial-key');
  assert.deepEqual(normalized[0].argumentsValue, { a: 1, b: 'x' });
  assert.equal(normalized[0].argumentsText, JSON.stringify({ a: 1, b: 'x' }));
  assert.throws(() => normalizeToolCalls([]));
  assert.throws(() => normalizeToolCalls([{ cacheKey: '', toolName: 'synthetic.tool', arguments: {} }]));
  assert.throws(() => normalizeToolCalls([{ cacheKey: 'k', toolName: 'synthetic.tool', arguments: [] }]));
  assert.throws(() => normalizeToolCalls([{ cacheKey: 'k', toolName: 'synthetic.tool' }]));
  assert.throws(() => normalizeToolCalls([{ cacheKey: 'k', toolName: 'synthetic.tool', arguments: 'not-json' }]));
});

export async function runtimeCheck(ctx, assert) {
  const nonce = globalThis.crypto.randomUUID();
  const cacheKey = 'runtime-check-key-' + nonce;
  const targetTool = 'tool-output-cache-inspect';
  const signal = new AbortController().signal;

  async function callHostTool(toolName, args) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal
    });
    const hit = Array.isArray(batch?.results)
      ? batch.results.find((entry) => entry.callId === callId)
      : null;
    assert.ok(hit, 'runtime check: host result is missing');
    return hit.result;
  }

  const beforeItem = await callHostTool('tool-output-cache-inspect', {});
  assert.equal(beforeItem.isError, false, beforeItem.error?.message);
  const beforeValue = beforeItem.value;
  assert.equal(beforeValue.cached.some((entry) => entry.cacheKey === cacheKey), false, 'runtime check: unique key must be absent before first dispatch');
  const promptBefore = await ctx.systemPrompt.assemble({});
  assert.equal(assemblyText(promptBefore).includes(cacheKey), false, 'runtime check: prompt must not contain an absent cache key');

  const missItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'runtime check miss thoughts ' + nonce,
    calls: [{ cacheKey, toolName: targetTool, arguments: {} }]
  });
  assert.equal(missItem.isError, false, missItem.error?.message);
  const missValue = missItem.value;
  assert.equal(missValue.ok, true, 'runtime check: first dispatch must be accepted');
  assert.equal(Array.isArray(missValue.results) && missValue.results.length === 1, true, 'runtime check: first dispatch must return one call result');
  const missResult = missValue.results[0];
  assert.equal(missResult.hit, false, 'runtime check: first request must miss cache');
  assert.equal(missResult.isError, false, missResult.error);
  assert.equal(typeof missResult.output, 'string', 'runtime check: miss must produce a text output');
  const cachedSnapshot = missResult.output;

  const promptAfterMiss = await ctx.systemPrompt.assemble({});
  const promptAfterMissText = assemblyText(promptAfterMiss);
  assert.equal(promptAfterMissText.includes(cacheKey), true, 'runtime check: prompt must include the cached key after miss');
  assert.equal(promptAfterMissText.includes(cachedSnapshot), true, 'runtime check: prompt must include the cached output text');

  const hitItem = await callHostTool('tool-output-cache-dispatch', {
    thoughts: 'runtime check hit thoughts ' + nonce,
    calls: [{ cacheKey, toolName: targetTool, arguments: {} }]
  });
  assert.equal(hitItem.isError, false, hitItem.error?.message);
  const hitValue = hitItem.value;
  assert.equal(hitValue.ok, true, 'runtime check: repeat dispatch must be accepted');
  assert.equal(Array.isArray(hitValue.results) && hitValue.results.length === 1, true, 'runtime check: repeat dispatch must return one call result');
  const hitResult = hitValue.results[0];
  assert.equal(hitResult.hit, true, 'runtime check: repeat request must hit cache');
  assert.equal(hitResult.isError, false, hitResult.error);
  assert.equal(hitResult.output, cachedSnapshot, 'runtime check: hit must reuse the earlier cached snapshot instead of executing inspect again');
  assert.equal(hitValue.recordCount, missValue.recordCount + 1, 'runtime check: hit request must append one memory record');

  const afterItem = await callHostTool('tool-output-cache-inspect', {});
  assert.equal(afterItem.isError, false, afterItem.error?.message);
  const storedEntry = afterItem.value.cached.find((entry) => entry.cacheKey === cacheKey);
  assert.ok(storedEntry, 'runtime check: cached entry must be present after hit');
  assert.equal(storedEntry.output, cachedSnapshot);
  assert.equal(afterItem.value.recordCount, hitValue.recordCount);
  const promptAfterHit = await ctx.systemPrompt.assemble({});
  assert.equal(assemblyText(promptAfterHit).includes(cacheKey), true, 'runtime check: cached entry remains injected after hit');
}
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalStringify, toolCacheKey, createToolCallCache, executeCallsWithCache } from './index.mjs';

function makeCall(id, name, args) {
  return { type: 'tool-call', id, name, arguments: JSON.stringify(args) };
}

test('positive', async () => {
  const cache = createToolCallCache();
  let executions = 0;
  const executeMisses = async (misses) => {
    const out = [];
    for (const call of misses) {
      executions += 1;
      out.push({
        callId: call.id,
        result: { isError: false, value: { execution: executions, args: JSON.parse(call.arguments) } }
      });
    }
    return out;
  };
  const firstCall = makeCall('positive-1', 'demo.echo', { b: 2, a: 1 });
  const secondCall = makeCall('positive-2', 'demo.echo', { a: 1, b: 2 });
  const first = await executeCallsWithCache([firstCall], 'run-positive', cache, executeMisses, true);
  const second = await executeCallsWithCache([secondCall], 'run-positive', cache, executeMisses, true);
  assert.equal(executions, 1);
  assert.equal(second[0].callId, 'positive-2');
  assert.deepEqual(second[0].result.value, first[0].result.value);
});

test('negative', async () => {
  const cache = createToolCallCache();
  let executions = 0;
  const executeMisses = async (misses) => {
    const out = [];
    for (const call of misses) {
      executions += 1;
      out.push({
        callId: call.id,
        result: { isError: false, value: { execution: executions, args: JSON.parse(call.arguments) } }
      });
    }
    return out;
  };
  const callA = makeCall('negative-1', 'demo.echo', { a: 1 });
  const callB = makeCall('negative-2', 'demo.echo', { a: 1 });
  const first = await executeCallsWithCache([callA], 'run-negative', cache, executeMisses, false);
  const second = await executeCallsWithCache([callB], 'run-negative', cache, executeMisses, false);
  assert.equal(executions, 2);
  assert.equal(first[0].result.value.execution, 1);
  assert.equal(second[0].result.value.execution, 2);
  assert.ok(first[0].result.value.execution !== second[0].result.value.execution);
});

test('cache key and miss behavior', async () => {
  const cache = createToolCallCache();
  let executions = 0;
  const executeMisses = async (misses) => {
    const out = [];
    for (const call of misses) {
      executions += 1;
      out.push({ callId: call.id, result: { isError: false, value: { execution: executions } } });
    }
    return out;
  };
  const first = await executeCallsWithCache([makeCall('miss-1', 'demo.echo', { a: 1 })], 'run-miss', cache, executeMisses, true);
  const second = await executeCallsWithCache([makeCall('miss-2', 'demo.echo', { a: 2 })], 'run-miss', cache, executeMisses, true);
  assert.equal(executions, 2);
  assert.equal(first[0].result.value.execution, 1);
  assert.equal(second[0].result.value.execution, 2);
  assert.equal(toolCacheKey('demo.echo', '{"b":2,"a":1}'), toolCacheKey('demo.echo', '{"a":1,"b":2}'));
  assert.ok(toolCacheKey('demo.echo', '{"a":1}') !== toolCacheKey('demo.echo', '{"a":"1"}'));
  assert.equal(canonicalStringify([1, 2]), 'a[n1,n2]');
  assert.equal(canonicalStringify({ a: 1 }), 'o{"a":n1}');
});

export async function runtimeCheck(ctx, assert) {
  const probeName = 'shared-tool-cache-probe-' + globalThis.crypto.randomUUID();
  const probeId = globalThis.crypto.randomUUID();
  let callCount = 0;
  ctx.tools.register({
    name: probeName,
    description: 'Synthetic probe tool used by shared-tool-cache runtimeCheck.',
    parameters: {
      type: 'object',
      properties: { slot: { type: 'string' } },
      required: ['slot']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      callCount += 1;
      return { probeId, slot: args.slot, ordinal: callCount };
    }
  });
  const signal = new AbortController().signal;
  const hitArgs = JSON.stringify({ slot: 'hit' });
  const firstId = globalThis.crypto.randomUUID();
  const firstBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: firstId, name: probeName, arguments: hitArgs }],
    signal
  });
  const firstHit = firstBatch.results.find((r) => r.callId === firstId);
  assert.ok(firstHit);
  assert.equal(firstHit.result.isError, false, firstHit.result.error?.message);
  assert.deepEqual(firstHit.result.value, { probeId, slot: 'hit', ordinal: 1 });
  const secondId = globalThis.crypto.randomUUID();
  const secondBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: secondId, name: probeName, arguments: hitArgs }],
    signal
  });
  const secondHit = secondBatch.results.find((r) => r.callId === secondId);
  assert.ok(secondHit);
  assert.equal(secondHit.result.isError, false, secondHit.result.error?.message);
  assert.deepEqual(secondHit.result.value, firstHit.result.value);
  assert.equal(callCount, 1, 'identical call must not execute the underlying tool again');
  const missId = globalThis.crypto.randomUUID();
  const missBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: missId, name: probeName, arguments: JSON.stringify({ slot: 'miss' }) }],
    signal
  });
  const missHit = missBatch.results.find((r) => r.callId === missId);
  assert.ok(missHit);
  assert.equal(missHit.result.isError, false, missHit.result.error?.message);
  assert.deepEqual(missHit.result.value, { probeId, slot: 'miss', ordinal: 2 });
  assert.equal(callCount, 2, 'cache miss must execute the underlying tool');
  assert.ok(JSON.stringify(missHit.result.value) !== JSON.stringify(secondHit.result.value));

  // Hits must traverse current guards, and malformed calls must have no side effects.
  const reject = ctx.tools.guard((exec) => exec.name === probeName ? 'Temporarily disabled' : undefined);
  const deniedId = globalThis.crypto.randomUUID();
  try {
    const denied = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: deniedId, name: probeName, arguments: hitArgs }], signal
    });
    assert.equal(denied.results.find(row => row.callId === deniedId)?.result.isError, true);
    assert.equal(callCount, 2, 'an existing cache entry must not bypass a new guard');
  } finally { reject(); }
  const missingId = globalThis.crypto.randomUUID();
  const missing = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: missingId, name: probeName, arguments: '{}' }], signal
  });
  assert.equal(missing.results.find(row => row.callId === missingId)?.result.isError, true);
  assert.equal(callCount, 2, 'the missing required field must be checked before dispatch');
}

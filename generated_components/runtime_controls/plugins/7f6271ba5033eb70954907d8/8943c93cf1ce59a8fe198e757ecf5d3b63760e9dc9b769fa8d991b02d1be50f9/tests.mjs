// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject } from './index.mjs';


function makeToolCtx() {
  const tools = new Map();
  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def);
      },
      async execute({ calls, signal }) {
        const results = [];
        for (const call of calls) {
          const def = tools.get(call.name);
          if (!def) {
            results.push({ callId: call.id, result: { isError: true, error: { message: 'ToolNotFoundError: unknown tool ' + call.name } } });
            continue;
          }
          let args;
          try {
            args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
          } catch {
            results.push({ callId: call.id, result: { isError: true, error: { message: 'invalid arguments' } } });
            continue;
          }
          const value = await def.execute(args, { signal });
          results.push({ callId: call.id, result: { isError: false, value } });
        }
        return { results };
      },
    },
    provide() {
      return () => {};
    },
    on() {},
    effect(fn) {
      fn();
    },
  };
  return ctx;
}

test('positive', async () => {
  {
    const ctx = makeToolCtx();
    apply(ctx);
    const invocationId = 'inv-pos-1';
    const routerInput = {
      verdict: 'route-b',
      signals: [{ name: 's1', value: 0.8 }],
      rationale: 'partial route',
      evaluatedTiers: ['tier-0', 'tier-1'],
      skippedTiers: ['tier-2'],
      degradationConditions: [{ id: 'cond-input-missing', met: true }],
    };
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'call-pos-1',
        name: 'dshDegradedVerdict.recordVerdict',
        arguments: JSON.stringify({ invocationId, routerInput }),
      }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === 'call-pos-1');
    assert.ok(hit);
    assert.equal(hit.result.isError, false);
    const value = hit.result.value;
    assert.equal(value.degraded, true);
    assert.equal(value.degradedMetadata.degraded, true);
    assert.equal(value.degradedMetadata.confidenceLevel, 'reduced');
    assert.deepEqual(value.degradedMetadata.degradationReasons, ['cond-input-missing']);
    assert.deepEqual(value.degradedMetadata.evaluatedTiers, ['tier-0', 'tier-1']);
    assert.deepEqual(value.degradedMetadata.skippedTiers, ['tier-2']);
    assert.equal(value.degradedMetadata.cascadeContinue, true);

    const inspectBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'call-inspect-1',
        name: 'dshDegradedVerdict.inspect',
        arguments: JSON.stringify({ invocationId }),
      }],
      signal: new AbortController().signal,
    });
    const inspectHit = inspectBatch.results.find((r) => r.callId === 'call-inspect-1');
    assert.ok(inspectHit);
    assert.equal(inspectHit.result.isError, false);
    const inspect = inspectHit.result.value;
    assert.equal(inspect.degraded, true);
    assert.deepEqual(inspect.evaluatedTiers, ['tier-0', 'tier-1']);
    assert.deepEqual(inspect.skippedTiers, ['tier-2']);
    assert.equal(inspect.records.length, 1);
    assert.equal(inspect.records[0].degraded, true);
    assert.equal(inspect.records[0].confidenceLevel, 'reduced');
    assert.equal(inspect.records[0].invocationId, invocationId);
    assert.equal(inspect.records[0].rationale, 'partial route');
  }
});

test('negative', async () => {
  {
    const ctx = makeToolCtx();
    apply(ctx);
    const invocationId = 'inv-neg-1';
    const routerInput = {
      verdict: 'route-a',
      signals: [{ name: 's1', value: 0.9 }],
      rationale: 'full route',
      evaluatedTiers: ['tier-0', 'tier-1', 'tier-2'],
      skippedTiers: [],
      degradationConditions: [{ id: 'cond-input-missing', met: false }],
    };
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'call-neg-1',
        name: 'dshDegradedVerdict.recordVerdict',
        arguments: JSON.stringify({ invocationId, routerInput }),
      }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === 'call-neg-1');
    assert.ok(hit);
    assert.equal(hit.result.isError, false);
    const value = hit.result.value;
    assert.equal(value.degraded, false);
    assert.equal(Object.prototype.hasOwnProperty.call(value, 'degradedMetadata'), false);

    const inspectBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'call-inspect-neg',
        name: 'dshDegradedVerdict.inspect',
        arguments: JSON.stringify({ invocationId }),
      }],
      signal: new AbortController().signal,
    });
    const inspectHit = inspectBatch.results.find((r) => r.callId === 'call-inspect-neg');
    assert.ok(inspectHit);
    assert.equal(inspectHit.result.isError, false);
    assert.deepEqual(inspectHit.result.value.records, []);
    assert.equal(inspectHit.result.value.source, 'none');
  }
});

export async function runtimeCheck(ctx, assert) {
  assert.equal(inject.includes('tools'), true);
  const invocationId = 'rt-' + globalThis.crypto.randomUUID();
  const routerInput = {
    verdict: 'route-b',
    signals: [{ name: 's1', value: 0.7 }],
    rationale: 'runtime degraded route',
    evaluatedTiers: ['tier-0'],
    skippedTiers: ['tier-1', 'tier-2'],
    degradationConditions: [{ id: 'cond-runtime-missing', met: true }],
  };
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: invocationId,
      name: 'dshDegradedVerdict.recordVerdict',
      arguments: JSON.stringify({ invocationId, routerInput }),
    }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === invocationId);
  assert.ok(hit);
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  const value = hit.result.value;
  assert.equal(value.degraded, true);
  assert.equal(value.degradedMetadata.confidenceLevel, 'reduced');
  const inspectBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: invocationId + '-inspect',
      name: 'dshDegradedVerdict.inspect',
      arguments: JSON.stringify({ invocationId }),
    }],
    signal: new AbortController().signal,
  });
  const inspectHit = inspectBatch.results.find((r) => r.callId === invocationId + '-inspect');
  assert.ok(inspectHit);
  assert.equal(inspectHit.result.isError, false, inspectHit.result.error?.message);
  assert.equal(inspectHit.result.value.degraded, true);
  assert.equal(inspectHit.result.value.records.length, 1);
}

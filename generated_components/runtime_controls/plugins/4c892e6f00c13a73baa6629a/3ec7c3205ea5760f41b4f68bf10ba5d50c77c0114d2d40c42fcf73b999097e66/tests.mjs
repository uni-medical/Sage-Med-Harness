// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  MAX_RETRIES,
  classlyTransient,
  validatePolicy,
  backoffDelay,
  runWithRetry
} from './index.mjs';

test('positive', async () => {
  const delays = [];
  let calls = 0;
  const outcome = await runWithRetry(async () => {
    calls += 1;
    if (calls === 1) return { isError: true, error: { status: 429, message: 'rate limit' } };
    return { isError: false, value: { answer: 'ok' } };
  }, { baseDelayMs: 50, factor: 2 }, {
    sleep: async (ms) => { delays.push(ms); }
  });
  assert.deepEqual(outcome, { ok: true, value: { answer: 'ok' }, retries: 1 });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [50]);
});

test('negative', async () => {
  const delays = [];
  let calls = 0;
  const outcome = await runWithRetry(async () => {
    calls += 1;
    return { isError: true, error: { status: 400, message: 'bad request' } };
  }, { baseDelayMs: 50, factor: 2 }, {
    sleep: async (ms) => { delays.push(ms); }
  });
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'non_transient_error');
  assert.equal(outcome.retries, 0);
});

test('plugin metadata and retry constant match the contract', () => {
  assert.equal(name, 'retry-backoff');
  assert.deepEqual(inject, ['tools']);
  assert.equal(MAX_RETRIES, 5);
});

test('classlyTransient maps only the specified transient classes', () => {
  assert.equal(classlyTransient({ status: 429 }), 'http_429');
  assert.equal(classlyTransient({ statusCode: 503 }), 'http_5xx');
  assert.equal(classlyTransient({ code: 'HTTP_502' }), 'http_5xx');
  assert.equal(classlyTransient({ code: 'ETIMEDOUT' }), 'timeout');
  assert.equal(classlyTransient(new Error('HTTP 429 rate limited')), 'http_429');
  assert.equal(classlyTransient(new Error('HTTP 500 internal')), 'http_5xx');
  assert.equal(classlyTransient(new Error('request timed out')), 'timeout');
  assert.equal(classlyTransient({ status: 400, message: 'bad request' }), null);
  assert.equal(classlyTransient(new Error('validation failed')), null);
  assert.equal(classlyTransient(null), null);
});

test('policy boundaries and exponential delay are explicit', () => {
  assert.equal(validatePolicy({ baseDelayMs: 10, factor: 1 }).ok, false);
  assert.equal(validatePolicy({ baseDelayMs: 0, factor: 2 }).ok, false);
  assert.equal(validatePolicy({ baseDelayMs: 10, factor: 1.5 }).ok, true);
  assert.equal(validatePolicy({ baseDelayMs: '10', factor: 2 }).ok, false);
  assert.equal(backoffDelay(10, 2, 0), 10);
  assert.equal(backoffDelay(10, 2, 4), 160);
});

test('five retries use exponential backoff and then stop', async () => {
  const delays = [];
  let calls = 0;
  const outcome = await runWithRetry(async () => {
    calls += 1;
    return { isError: true, error: { status: 503, message: 'HTTP 503 unavailable' } };
  }, { baseDelayMs: 10, factor: 2 }, {
    sleep: async (ms) => { delays.push(ms); }
  });
  assert.equal(calls, 6);
  assert.deepEqual(delays, [10, 20, 40, 80, 160]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'retry_limit_reached');
  assert.equal(outcome.retries, 5);
});

test('missing backoff policy stops before calling the target', async () => {
  let calls = 0;
  const outcome = await runWithRetry(async () => {
    calls += 1;
    return { isError: true, error: { status: 429 } };
  }, {}, {
    sleep: async () => {}
  });
  assert.equal(calls, 0);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'missing_config');
  assert.deepEqual(outcome.missingConfig, ['baseDelayMs', 'factor']);
});

test('abort during backoff prevents the next retry', async () => {
  const delays = [];
  let calls = 0;
  const signal = { aborted: false };
  const outcome = await runWithRetry(async () => {
    calls += 1;
    signal.aborted = true;
    return { isError: true, error: { status: 503 } };
  }, { baseDelayMs: 50, factor: 2 }, {
    signal,
    sleep: async (ms) => { delays.push(ms); }
  });
  assert.equal(calls, 1);
  assert.deepEqual(delays, [50]);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'abort');
});

export async function runtimeCheck(ctx, assert) {
  const defs = ctx.tools.definitions(undefined);
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions must return an array');
  assert.ok(defs.find((entry) => entry && entry.name === 'retryBackoff'), 'retryBackoff tool is not registered');

  const probeName = 'retryBackoffProbe_' + globalThis.crypto.randomUUID().replace(/[^a-zA-Z0-9]/g, '');
  const counts = new Map();
  const times = new Map();
  let disposeProbe = null;
  try {
    const registration = ctx.tools.register({
      name: probeName,
      description: 'Local runtime probe for retryBackoff validation.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          mode: { type: 'string' },
          failUntil: { type: 'number' }
        },
        required: ['key']
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async (args) => {
        const key = typeof args.key === 'string' ? args.key : 'default';
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        const list = times.get(key) ?? [];
        list.push(Date.now());
        times.set(key, list);
        if (args.mode === 'fatal') throw new Error('HTTP 400 invalid request');
        const failUntil = typeof args.failUntil === 'number' ? args.failUntil : 0;
        if (count <= failUntil) throw new Error('HTTP 429 rate limited');
        return { key, count };
      }
    });
    if (typeof registration === 'function') disposeProbe = registration;

    const signal = new AbortController().signal;
    const pick = (batch, callId) => {
      const hit = batch.results.find((item) => item && item.callId === callId);
      assert.ok(hit, 'missing call result for ' + callId);
      return hit.result;
    };

    const negId = globalThis.crypto.randomUUID();
    const negBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: negId,
        name: probeName,
        arguments: JSON.stringify({ key: 'neg', mode: 'transient', failUntil: 1 })
      }],
      signal
    });
    const negItem = pick(negBatch, negId);
    assert.equal(negItem.isError, true);
    assert.ok(/429/.test(negItem.error?.message ?? ''), 'direct native call should expose the 429 failure');
    assert.equal(counts.get('neg'), 1, 'native direct call must not retry');

    const posStart = Date.now();
    const posId = globalThis.crypto.randomUUID();
    const posBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: posId,
        name: 'retryBackoff',
        arguments: JSON.stringify({
          tool: probeName,
          arguments: { key: 'pos', mode: 'transient', failUntil: 2 },
          policy: { baseDelayMs: 15, factor: 2 }
        })
      }],
      signal
    });
    const posItem = pick(posBatch, posId);
    assert.equal(posItem.isError, false, posItem.error?.message);
    assert.equal(posItem.value?.ok, true);
    assert.equal(posItem.value?.retries, 2);
    assert.equal(posItem.value?.value?.count, 3);
    assert.equal(counts.get('pos'), 3);
    const posTimes = times.get('pos') ?? [];
    assert.equal(posTimes.length, 3);
    assert.ok(posTimes[1] - posTimes[0] >= 10, 'first backoff wait was not observed');
    assert.ok(posTimes[2] - posTimes[1] >= 20, 'second exponential backoff wait was not observed');
    assert.ok(Date.now() - posStart >= 25, 'total backoff wait was not observed');

    const fatalId = globalThis.crypto.randomUUID();
    const fatalBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: fatalId,
        name: 'retryBackoff',
        arguments: JSON.stringify({
          tool: probeName,
          arguments: { key: 'fatal', mode: 'fatal' },
          policy: { baseDelayMs: 5, factor: 2 }
        })
      }],
      signal
    });
    const fatalItem = pick(fatalBatch, fatalId);
    assert.equal(fatalItem.isError, false, fatalItem.error?.message);
    assert.equal(fatalItem.value?.ok, false);
    assert.equal(fatalItem.value?.reason, 'non_transient_error');
    assert.equal(fatalItem.value?.retries, 0);
    assert.equal(counts.get('fatal'), 1);

    const maxId = globalThis.crypto.randomUUID();
    const maxBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: maxId,
        name: 'retryBackoff',
        arguments: JSON.stringify({
          tool: probeName,
          arguments: { key: 'max', mode: 'transient', failUntil: 6 },
          policy: { baseDelayMs: 1, factor: 2 }
        })
      }],
      signal
    });
    const maxItem = pick(maxBatch, maxId);
    assert.equal(maxItem.isError, false, maxItem.error?.message);
    assert.equal(maxItem.value?.ok, false);
    assert.equal(maxItem.value?.reason, 'retry_limit_reached');
    assert.equal(maxItem.value?.retries, 5);
    assert.equal(counts.get('max'), 6);
  } finally {
    if (typeof disposeProbe === 'function') {
      try { await disposeProbe(); } catch (_error) {}
    }
  }
}

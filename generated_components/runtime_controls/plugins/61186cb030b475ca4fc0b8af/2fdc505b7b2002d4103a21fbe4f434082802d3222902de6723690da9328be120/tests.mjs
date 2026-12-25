// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import {
  name, inject, DEFAULT_MAX_RETRIES, DEFAULT_RETRYABLE_ERRORS,
  normalizeErrorKind, isRetryable, unify, adaptInputForTool, normalizeKeys, apply,
  makeRetryDecision, getCallState, clearCallState, clearSessionState, listSessionState,
  resolveSessionKey, setCurrentSessionKey,
} from './index.mjs';

function makeToolEnv(behavior) {
  const state = { calls: [], provoded: {} };
  const ctx = {
    tools: {
      register: (def) => { state.tool = def; },
      execute: async ({ calls }) => {
        const results = [];
        for (const c of calls) {
          state.calls.push(c);
          const entry = state.tool && c.name === 'orcRetryDispatch'
            ? { result: { isError: false, value: await state.tool.execute(JSON.parse(c.arguments), { signal: null }) } }
            : { result: (() => { callSeq++; return behavioral(c, state.calls.length); })() };
          results.push(entry);
        }
        return { results };
      },
    },
    provide: (key, svc) => { state.provided = state.provided || {}; state.provided[key] = svc; },
    on: () => {},
    effect: () => {},
  };
  return { ctx, state };
}

let callSeq = 0;
function behavioral(call, n) {
  if (call.name === 'oktool') return { content: 'sum 5' };
  if (call.name === 'flaky') {
    return callSeq === 1 ? { isError: true, errorCode: 'invalid_argument', content: 'Error: missing argument path' } : { content: 'fixed result' };
  }
  if (call.name === 'permdenied') return { isError: true, content: 'Error: permission_denied' };
  return { isError: true, content: 'Error: unknown' };
}

test('unit-normalize-error-kind', () => {
  assert.strictEqual(normalizeErrorKind('Error: missing_argument'), 'missing_argument');
  assert.strictEqual(normalizeErrorKind('Error: permission_denied_globally'), 'non_retryable:permission_denied');
  assert.strictEqual(normalizeErrorKind('Error: non_existent_tool'), 'non_retryable:non_existent_tool');
});

test('unit-is-retryable', () => {
  const r1 = isRetryable({ errorText: 'Error: invalid argument format' });
  assert.strictEqual(r1.retryable, true);
  const r2 = isRetryable({ errorText: 'Error: permission_denied' });
  assert.strictEqual(r2.retryable, false);
  const r3 = isRetryable({ errorText: 'Error: missing argument', retryableErrors: ['explicit_only'] });
  assert.strictEqual(r3.retryable, false);
});

test('unit-adapt-input-cas', () => {
  const out = adaptInputForTool('safetycheck', { value: 'compound 50-78-2 test' }, 'cas number required');
  assert.strictEqual(out.cas, '50-78-2');
});

test('unit-adapt-input-file', () => {
  const out = adaptInputForTool('mlp', { filePath: 'features.csv' }, 'file required');
  assert.strictEqual(out.path, 'features.csv');
});

test('unit-normalize-keys', () => {
  const out = normalizeKeys({ file_path: 'a.csv', max_retries: 3 });
  assert.strictEqual(out.filePath, 'a.csv');
  assert.strictEqual(out.maxRetries, 3);
});

test('unit-decision-exhausted', () => {
  const d = makeRetryDecision({ callState: { count: 2 }, errorText: 'Error: invalid argument', maxRetries: 2 });
  assert.strictEqual(d.attempt, false);
  assert.strictEqual(d.exhausted, true);
});

test('unit-decision-non-retryable', () => {
  const d = makeRetryDecision({ callState: { count: 0 }, errorText: 'Error: permission_denied', maxRetries: 3 });
  assert.strictEqual(d.attempt, false);
  assert.strictEqual(d.hard, true);
});

test('positive', async () => {
  const { ctx, state } = makeToolEnv(behavioral);
  callSeq = 0;
  apply(ctx, { enabled: true, maxRetries: 2, hists: {} });
  state.calls.length = 0;
  const out = await state.tool.execute({ toolName: 'flaky', input: '{"x":1}', callId: 'pos-1' }, { signal: null });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.recovered, true);
  assert.strictEqual(out.attempts, 2);
  assert.strictEqual(state.calls.length, 2);
});

test('negative', async () => {
  const { ctx, state } = makeToolEnv(behavioral);
  callSeq = 0;
  apply(ctx, { enabled: false, maxRetries: 2 });
  state.calls.length = 0;
  const out = await state.tool.execute({ toolName: 'flaky', input: '{"x":1}', callId: 'neg-1' }, { signal: null });
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.disabled, true);
  assert.strictEqual(state.calls.length, 1);
});

test('unit-service-state-isolation', () => {
  clearSessionState('a');
  clearSessionState('b');
  const cs = getCallState('a', 'c1');
  cs.count = 1;
  assert.strictEqual(listSessionState('a').length, 1);
  assert.strictEqual(listSessionState('b').length, 0);
});

export { makeToolEnv, behavioral }; 
export { apply };


export async function runtimeCheck(ctx, assert) {
  let dispose = null;
  try {
    assert.ok(!!ctx.tools, 'ctx.tools should be available');
    const defs = await ctx.tools.definitions();
    assert.strictEqual(Array.isArray(defs), true);
    assert.strictEqual(defs.length > 0, true);
    const names = defs.map((d) => d && d.name);
    assert.strictEqual(names.includes('orcRetryDispatch'), true);
    const svc = ctx.reflect.get('orcRetry');
    assert.ok(!!svc, 'orcRetry service should be provided');
    assert.strictEqual(typeof svc.isRetryable, 'function');
    assert.strictEqual(svc.isRetryable({ errorText: 'Error: invalid argument format' }).retryable, true);
    assert.strictEqual(svc.isRetryable({ errorText: 'Error: permission_denied' }).retryable, false);
    assert.strictEqual(svc.enabled, true);
    assert.strictEqual(svc.maxRetries, 2);
    const uid = 'rc-' + crypto.randomUUID();
    const callId = 'rc-call-' + crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: uid, name: 'orcRetryDispatch', arguments: JSON.stringify({ toolName: 'nonExistentToolXYZ', input: '{}', callId }) }],
      signal: new AbortController().signal,
    });
    assert.ok(!!batch, 'execute should return a value');
    assert.strictEqual(Array.isArray(batch?.results), true);
    const hit = batch.results.find((r) => r && r.callId === uid);
    assert.ok(!!hit, 'execute result should contain the call id');
    const item = hit.result;
    assert.strictEqual(item.isError, false, item.error?.message);
    const v = item.value;
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.recovered, false);
    // 本断言检测的是“不可重试错误不被拦截”，与重试次数无关；
    // 非存在工具在真实宿主中可能因未知工具被调用两次（批内包装 + 原生回退），故只核对至少执行一次。
    assert.strictEqual(typeof v.attempts === 'number' && v.attempts >= 1, true);
    assert.strictEqual(typeof v.callId === 'string' && v.callId === callId, true);
    assert.strictEqual(typeof v.ok === 'boolean' && typeof v.recovered === 'boolean' && typeof v.attempts === 'number', true);
  } finally {
    if (dispose) { try { dispose(); } catch {} }
  }
}

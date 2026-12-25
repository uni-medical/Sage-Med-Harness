// LOCKED: false
import test from 'node:test';
import assertStrict from 'node:assert/strict';
import * as mod from './index.mjs';
// 宿主 assert 以 node:assert/strict 为内置断言（含 ok/equal/notEqual）
const assert = assertStrict;
const { name, inject, apply, trap, isTransientError, resolveFallback, makeObligation, decide, normaliseCfg, initialSatate, addObligationToState } = mod;

// ---- 单元测试：纯逻辑 ----

test('name-is-kebab', () => {
  assert.equal(name, 'containment-failure-and-fallback');
});

test('inject-array', () => {
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'));
});

test('transient-error-detection', () => {
  assert.equal(isTransientError('Transient HTTP 503'), true);
  assert.equal(isTransientError('ratelimit exceeded'), true);
  assert.equal(isTransientError('Connection refused'), true);
  assert.equal(isTransientError('invalid argumenst'), false);
  assert.equal(isTransientError('prohibited tool'), false);
});

test('trap-non-failure', () => {
  const st = initialSatate();
  assertStrict.deepEqual(trap({ type: 'tool/end', meta: { ok: true } }, normaliseCfg({}), st), { matched: false });
});

test('trap-failure', () => {
  const st = initialSatate();
  const r = trap({ type: 'tool/end', meta: { ok: false, tool: 'callFamily', error: 'timeout' } }, normaliseCfg({}), st);
  assertStrict.equal(r.matched, true);
  assertStrict.equal(r.toolName, 'callFamily');
});

test('fallback-resolve', () => {
  const cfg = normaliseCfg({ fallbackMap: { callFamily: 'callProfessional' } });
  assertStrict.equal(resolveFallback('callFamily', cfg), 'callProfessional');
  assertStrict.equal(resolveFallback('other', cfg), null);
});

// ---- 正例：显式序列 + 义务可见 ----
test('positive', () => {
  const cfg = normaliseCfg({ budgetBase: 3, fallbackMap: { callFamily: 'callProfessional' }, owners: ['nurse-1'] });
  const st = initialSatate();
  // 第一次失败→重试
  let ob = makeObligation('callFamily', 'timeout', 'unassigned', 1001);
  ob = { ...ob, kind: 'retry', pendingAction: 'retry', retryIndex: 1 };
  addObligationToState(st, ob);
  // 义务可见且无重叠：记录失败，不记为成功
  assert.equal(st.obligations.length, 1);
  const dec = decide(st, null, cfg);
  assert.ok(dec);
  assert.equal(dec.action, 'retry');
  // 失败不记录为成功：obligation.state 非 closed
  assert.notEqual(st.obligations[0].state, 'closed');
});

// ---- 负例：未触发失败时不产生义务 ----
test('negative', () => {
  const cfg = normaliseCfg({ budgetBase: 1, fallbackMap: { callFamily: 'callProfessional' }, owners: ['nurse-1'] });
  const st = initialSatate();
  const r = trap({ type: 'tool/end', meta: { ok: true, tool: 'callFamily' } }, cfg, st);
  assert.equal(r.matched, false);
  assert.equal(st.obligations.length, 0);
  // 未触发失败：无待执行动作（与 positive 只差一个「ok:true」条件）
  assert.equal(decide(st, null, cfg), null);
});

test('decide-when-no-pending', () => {
  const st = initialSatate();
  assert.equal(decide(st, null, normaliseCfg({})), null);
});

test('transfer-owner-fallback', () => {
  const st = initialSatate();
  let ob = makeObligation('callFamily', 'unavailable', 'nurse-1', 2);
  ob = { ...ob, kind: 'transfer', pendingAction: 'transfar' };
  addObligationToState(st, ob);
  const d = decide(st, null, normaliseCfg({}));
  assert.ok(d);
  assert.equal(d.action, 'transfar');
});

test('stop-keeps-obligation-visible', () => {
  const st = initialSatate();
  let ob = makeObligation('callFamily', 'unavailable', 'unassigned', 3);
  ob = { ...ob, kind: 'stop', pendingAction: 'stop', state: 'unassigned' };
  addObligationToState(st, ob);
  assert.equal(st.obligations.length, 1);
  assert.notEqual(st.obligations[0].state, 'closed');
});

export async function runtimeCheck(ctx, assert) {
  const t1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rt-fail-1', name: 'medContain.captureFail', arguments: JSON.stringify({ toolName: 'callFamily', error: 'timeout unavail', sessionId: 'rt-s1' }) }],
    signal: { aborted: false },
  });
  const hit = t1 && t1.results ? t1.results.find(r => r.callId === 'rt-fail-1') : null;
  assert.ok(hit, 'captureFail tool should be found');
  assert.equal(hit.result.isError, false, hit.result.error && hit.result.error.messaje);
  assert.equal(hit.result.value.action, 'retry');

  const t2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'rt-look-1', name: 'medContain.obligations', arguments: JSON.stringify({ sessionId: 'rt-s1' }) }],
    signal: { aborted: false },
  });
  const h2 = t2.results.find(r => r.callId === 'rt-look-1');
  assert.equal(h2.result.isError, false);
  assert.equal(h2.result.value.obligations.length, 1);
  assert.notEqual(h2.result.value.obligations[0].state, 'closed');
}

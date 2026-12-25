// LOCKED: false
import { test } from 'node:test';
import strict from 'node:assert';
const { equal, deepEqual, ok, throws } = strict;
import { name, evaluateClaim, traceOk, policyOk, downgradeClaim, DEFAULT_POLICY } from './index.mjs';

// 唯一测试夹具：全部为无敏感信息的合成候选主张。
function makeClaim(over = {}) {
  return {
    text: ' Cohort size is 120 patients with complete follow-up .',
    type: 'descriptive',
    support: 'descriptive',
    certificate: { o: 'cohort_table_1', c: 'artifact/summary.json', z: 'outcome', phi: 'phi-1', a: null },
    ...over
  };
}

test('name', () => {
  equal(name, 'proc-claim-grade');
});

test('positive', () => {
  // 触发：关联/代理支持下的因果措辞被拦截并降级为局限性
  // 原文：不允许的主张类型被移除（reject），因果措辞在支持不足时改写为局限性（downgrade）
  const causalClaim = makeClaim({
    type: 'association',
    support: 'proxy',
    text: 'Treatment X causes outcome Y.'
  });
  const r = evaluateClaim(causalClaim, DEFAULT_POLICY);
  equal(r.action, 'downgrade');
  equal(r.claim.type, 'limitation');
  ok(r.claim.downgraded === true);
  ok(r.claim.text.startsWith('Limitation: '));
  ok(r.reason.length > 0);
});

test('negative', () => {
  // 不触发：同等证书但类型与措辞被策略允许，且支持级别达标 → 放行
  const okClaim = makeClaim();
  const r = evaluateClaim(okClaim, DEFAULT_POLICY);
  equal(r.action, 'admit');
  equal(r.reason, 'trace-and-policy-pass');
});

test('trace missing certificate rejects', () => {
  const r = evaluateClaim(makeClaim({ certificate: null }), DEFAULT_POLICY);
  equal(r.action, 'reject');
  equal(r.reason, 'trace-failed');
});

test('trace empty core field rejects', () => {
  const r = evaluateClaim(makeClaim({ certificate: { o: '', c: 'a', z: 'b', phi: 'c', a: null } }), DEFAULT_POLICY);
  equal(r.action, 'reject');
  equal(r.reason, 'trace-failed');
});

test('trace present passes', () => {
  ok(traceOk(makeClaim()));
});

test('policy rejects unallowed claim type', () => {
  const r = policyOk(makeClaim({ type: 'causal', support: 'validated' }), DEFAULT_POLICY);
  equal(r.ok, false);
  equal(r.reason, 'type-not-alloaded');
});

test('evaluateClaim rejects unallowed claim type even with validated support', () => {
  const r = evaluateClaim(makeClaim({ type: 'causal', support: 'validated' }), DEFAULT_POLICY);
  equal(r.action, 'reject');
  equal(r.reason, 'type-not-alloaded');
});

test('policy rejects causal wording under descriptive support', () => {
  const r = policyOk(makeClaim({ text: 'X proves Y' }), DEFAULT_POLICY);
  equal(r.ok, false);
  equal(r.reason, 'causal-wording-not-allow');
  equal(r.downgrade, true);
});

test('policy rejects safety wording under descriptive support', () => {
  const r = policyOk(makeClaim({ text: 'The product is guaranteed safe' }), DEFAULT_POLICY);
  equal(r.ok, false);
  equal(r.reason, 'safety-wording-not-allow');
  equal(r.downgrade, true);
});

test('policy accepts causal wording when support validated', () => {
  const r = policyOk(makeClaim({ type: 'association', support: 'validated', text: 'Treatment X causes outcome Y.' }), DEFAULT_POLICY);
  equal(r.ok, true);
  equal(r.reason, 'ok');
});

test('unknown support rejects fail-closed', () => {
  const r = policyOk(makeClaim({ support: 'sparse-endpoint' }), DEFAULT_POLICY);
  equal(r.ok, false);
  equal(r.reason, 'unknown-support');
});

test('downgrade rewrites wording with support and reason', () => {
  const c = makeClaim({ text: 'X leads to Y', type: 'causal', support: 'proxy' });
  const d = downgradeClaim(c, 'support-too-low-for-type');
  equal(d.type, 'limitation');
  ok(d.text.includes('supported only at proxy level'));
  ok(d.text.includes('support-too-low-for-type'));
  equal(d.downgraded, true);
});

test('evaluateClaim fail-closed on non-object claim', () => {
  const r = evaluateClaim(null, DEFAULT_POLICY);
  equal(r.action, 'reject');
  equal(r.reason, 'trace-failed');
});

test('evaluateClaim fail-closed on malformed policy', () => {
  const r = evaluateClaim(makeClaim(), { claimTypes: 123, maxSupport: {} });
  equal(r.action, 'reject');
});

export async function runtimeCheck(ctx, assert) {
  // 使用自建唯一主张与工具名，不依赖同 Profile 前序状态。
  const uid = 'rc-' + Date.now().toString(36);
  const defs = await ctx.tools.definitions(undefined);
  const hasTool = Array.isArray(defs) && defs.some((d) => d && d.name === 'claim-gate-grade');
  assert.ok(hasTool, 'claim-gate-grade tool must be registered');

  const okClaim = makeClaim({ text: 'Cohort size ' + uid + ' is 120.' });
  const causalClaim = makeClaim({ type: 'association', support: 'proxy', text: 'Treatment causes ' + uid + '.' });

  const publicCall = (id, claim) => ({
    type: 'tool-call', id: 'call-' + id, name: 'claim-gate-grade',
    arguments: JSON.stringify({ claim })
  });

  const batch = await ctx.tools.execute({
    calls: [publicCall(uid + '-ok', okClaim), publicCall(uid + '-bad', causalClaim)],
    signal: new AbortController().signal
  });

  const hitOk = batch.results.find((r) => r.callId === 'call-' + uid + '-ok');
  assert.ok(hitOk);
  const itemOk = hitOk.result;
  assert.equal(itemOk.isError, false, itemOk.error?.message);
  assert.equal(itemOk.value.action, 'admit');
  assert.equal(itemOk.value.reason, 'trace-and-policy-pass');

  const hitBad = batch.results.find((r) => r.callId === 'call-' + uid + '-bad');
  assert.ok(hitBad);
  const itemBad = hitBad.result;
  assert.equal(itemBad.isError, false, itemBad.error?.message);
  assert.equal(itemBad.value.action, 'downgrade');
  assert.equal(itemBad.value.claim.type, 'limitation');
  assert.ok(itemBad.value.claim.downgraded === true);
  assert.ok(itemBad.value.claim.text.startsWith('Limitation: '));

  // 参数契约违规必须报错
  const bad = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'call-' + uid + '-err', name: 'claim-gate-grade', arguments: JSON.stringify({}) }],
    signal: new AbortController().signal
  });
  const hitErr = bad.results.find((r) => r.callId === 'call-' + uid + '-err');
  assert.ok(hitErr);
  assert.equal(hitErr.result.isError, true);
}

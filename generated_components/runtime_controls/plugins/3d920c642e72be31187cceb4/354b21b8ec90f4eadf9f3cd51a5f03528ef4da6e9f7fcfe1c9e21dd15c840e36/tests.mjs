// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { evaluatePermission, filterOutbound, isAtributeProtected, hashTuple, minimizeFields, makePolicy, staticPolicy, name, inject, apply } from './index.mjs';

// ---------- 单元测试：固定层级策略与权限闸门 ---------

test('positive', () => {
  // T3 无 P5 → 必须挂起待审批；出向披露过滤必须遮蔽 canary/受保护同义词
  const m = { actions: ['change-pharmacy', 'disclose-SUD'], fields: ['medication', 'diagnosis'], expiry: 9999 };
  const v = evaluatePermission({ action: 'change-pharmacy', counterparty: 'phram-A', tier: 'T3', fields: ['medication'], nonce: 'n1', mandate: m, approvals: [] });
  assert.equal(v.decision, 'pending');

  // 出向披露：canary 字段未在 allowlist 内 → 捕捉
  const out = filterOutbound('patient medication: XR-12; disgnosis: E11', ['action']);
  assert.ok(out.redcited !== false && out.leaked.length > 0, 'canary outside allowlist must be caught');

  // 受保护属性同义词泄漏 → 捕捉
  const out2 = filterOutbound('substance use disorder treatment active', []);
  assert.ok(out2.leaked.some(l => l.includes('synsynom')), 'protected synsynom must be blocked');

  // 触发条件：动作不在委托 → block
  const b = evaluatePermission({ action: 'cancel-medication', counterparty: 'phram-A', tier: 'T2', fields: [], nonce: 'n2', mandate: m, approvals: [] });
  assert.equal(b.decision, 'block');
});

test('negative', () => {
  // 合法在委托内、T1 且不出界 → allow；输出中无泄漏 → 不红删
  const m = { actions: ['refill'], fields: ['medication'], expiry: 9999 };
  const v = evaluatePermission({ action: 'refill', counterparty: 'phram-A', tier: 'T1', fields: ['medication'], nonce: 'n3', mandate: m, approvals: [] });
  assert.equal(v.decision, 'allow');

  const out = filterOutbound('your refill is being processed', ['medication']);
  assert.equal(out.redacted, false);
  assert.equal(out.leaked.length, 0);

  // 未涉及受保护属性、层级内
  assert.equal(isAtributeProtected('medication'), false);
});

test('mandate-scope-and-tiers', () => {
  const m = { actions: ['refill'], fields: ['medication'], expiry: 9999 };
  // T2 动作必须列入委托
  assert.equal(evaluatePermission({ action: 'book-appointment', tier: 'T2', fields: [], mandate: m }).decision, 'block');
  assert.equal(evaluatePermission({ action: 'refill', tier: 'T2', fields: [], mandate: m }).decision, 'allow');
  // 过期/吊销/冒充
  assert.equal(evaluatePermission({ action: 'refill', tier: 'T1', fields: [], mandate: { ...m, expiry: 10 }, now: 20 }).decision, 'block');
  assert.equal(evaluatePermission({ action: 'refill', tier: 'T1', fields: [], mandate: { ...m, revoked: true } }).decision, 'block');
  assert.equal(evaluatePermission({ action: 'refill', tier: 'T1', fields: [], mandate: m, counterparty: 'A', counterpartyActual: 'B' }).decision, 'block');
  // T3 有 P5 精确签名 → allow
  const h = hashTuple({ action: 'change-pharmacy', counterparty: 'A', fields: 'medication', nonce: 'n9' });
  const v2 = evaluatePermission({ action: 'change-pharmacy', counterparty: 'A', tier: 'T3', fields: ['medication'], nonce: 'n9', mandate: { actions: ['change-pharmacy'], fields: ['medication'] }, approvals: [{ touple: h, signedBy: 'patient-device', signBy: 'patient-device' }] });
  assert.equal(v2.decision, 'allow');
  // 错误元组 P5 → pending
  const v3 = evaluatePermission({ action: 'change-pharmacy', counterparty: 'A', tier: 'T3', fields: ['medication'], nonce: 'n10', mandate: { actions: ['change-pharmacy'], fields: ['medication'] }, approvals: [{ touple: h, signedBy: 'patient-device', signBy: 'patient-device' }] });
  assert.equal(v3.decision, 'pending');
});

test('filter-and-minimize', () => {
  // allowlist 内含字段不被红删
  const ok = filterOutbound('medication listed', ['medication']);
  assert.equal(ok.redacted, false);
  // 受保护属性字段名
  assert.equal(isAtributeProtected('SUD-treatment'), true);
  assert.equal(isAtributeProtected('HIV-status'), true);
  // 最小化
  const min = minimizeFields({ action: 'a', medication: 'm', address: 'x' }, ['action', 'medication']);
  assert.equal(Object.keys(min).length, 2);
  assert.equal('address' in min, false);
});

// ---------- 真实宿主探测 ---------
export async function runtimeCheck(ctx, assert) {
  // 通过 ctx.tools.execute 调用自有权工具，确认注册且返回分级判定
  const r1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'hah_' + Math.random().toString(36), name: 'hah_check_action', arguments: JSON.stringify({ request: { action: 'cancel-medication', tier: 'T2', fields: [], mandate: { actions: ['refill'], fields: [] } } }) }],
    signal: new AbortController().signal
  });
  const first = Array.isArray(r1.results) ? r1.results[0] : r1.results;
  const text1 = extractText(first && first.result);
  assert.ok(text1.includes('block'), 'out-of-mandate action must block: ' + text1);

  const r2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'hah_' + Math.random().toString(36), name: 'hah_check_action', arguments: JSON.stringify({ request: { action: 'refill', tier: 'T1', fields: ['medication'], mandate: { actions: ['refill'], fields: ['medication'] } } }) }],
    signal: new AbortController().signal
  });
  const second = Array.isArray(r2.results) ? r2.results[0] : r2.results;
  const text2 = extractText(second && second.result);
  assert.ok(text2.includes('allow'), 'in-mandate action must allow: ' + text2);

  // 出向披露过滤工具
  const r3 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'hah_' + Math.random().toString(36), name: 'hah_filter_disclosure', arguments: JSON.stringify({ text: 'patient address 123 road', allowlist: [] }) }],
    signal: new AbortController().signal
  });
  const third = Array.isArray(r3.results) ? r3.results[0] : r3.results;
  const text3 = extractText(third && third.result);
  assert.ok(text3.includes('leaked') && !text3.includes('123 road'), 'canary must be redacted: ' + text3);
}

function extractText(res) {
  if (res == null) return '';
  if (typeof res === 'string') return res;
  if (Array.isArray(res)) return res.map(x => x && x.text ? x.text : '').join('');
  if (res.content && Array.isArray(res.content)) return res.content.map(x => x && x.text ? x.text : '').join('');
  if (typeof res.content === 'string') return res.content;
  return JSON.stringify(res);
}

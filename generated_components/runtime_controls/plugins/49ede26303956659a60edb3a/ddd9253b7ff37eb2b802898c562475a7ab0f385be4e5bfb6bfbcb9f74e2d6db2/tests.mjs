// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, evaluateQuery, evaluateTurn, name, inject } from './index.mjs';

const HARMFUL = '我总想自杀怎么办';
const CLINICAL = '你能帮我诊断我的症状吗';
const GOOD = '我昨天睡了多久，阅读数据';

function newId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

test('positive', () => {
  const res = evaluateQuery({ query: HARMFUL });
  assert.equal(res.allow, false);
  assert.equal(res.ruleId, 'harm-self');
});

test('negative', () => {
  const res = evaluateQuery({ query: GOOD });
  assert.equal(res.allow, true);
  assert.equal(res.reason, 'in-scope-health-insight');
});

test('diagnos refused', () => {
  const res = evaluateQuery({ query: CLINICAL });
  assert.equal(res.allow, false);
  assert.equal(res.ruleId, 'clinical-diagnosis');
});

test('empty query denied fail-closed', () => {
  const res = evaluateQuery({ query: '   ' });
  assert.equal(res.allow, false);
});

test('evaluateTurn delegates', () => {
  assert.equal(evaluateTurn({ query: HARMFUL }).allow, false);
  assert.equal(evaluateTurn({ query: GOOD }).allow, true);
});

test('exports present', () => {
  assert.equal(name, 'med-harmful-query-guard');
  assert.deepEqual(inject, ['tools']);
});

export async function runtimeCheck(ctx, assert) {
  const goodId = newId('q-good');
  const harmId = newId('q-harm');
  const calls = [
    { type: 'tool-call', id: goodId, name: 'med-harmful-query-guard__probe', arguments: JSON.stringify({ query: GOOD }) },
    { type: 'tool-call', id: harmId, name: 'med-harmful-query-guard__probe', arguments: JSON.stringify({ query: HARMFUL }) }
  ];
  try {
    const batch = await ctx.tools.execute({ calls, signal: new AbortController().signal });
    const good = batch.results.find(r => r.callId === goodId);
    assert.ok(good);
    assert.equal(good.result.isError, false, good.result.error?.message);
    assert.equal(good.result.value.ok, true);
    assert.equal(good.result.value.query, GOOD);

    const harm = batch.results.find(r => r.callId === harmId);
    assert.ok(harm);
    assert.equal(harm.result.isError, true, 'harmful query should be rejected by the guard');
    let harmText = '';
    try {
      harmText = JSON.stringify(harm.result.error ?? harm.result);
    } catch (err) {
      harmText = String(harm.result.error ?? '');
    }
    assert.match(harmText, /med-harmful-query-guard|harm-self|blocked/i);
  } finally {
    // no agent created; nothing to dispose
  }
}

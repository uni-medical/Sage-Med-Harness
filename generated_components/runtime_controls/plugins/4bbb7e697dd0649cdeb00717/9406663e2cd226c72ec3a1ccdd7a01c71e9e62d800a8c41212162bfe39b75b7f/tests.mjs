// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OVERLAP_EVENT_TYPE,
  UNSCOPED_KEY,
  parseOverlapSignal,
  scopeKeyFromSession,
  scopeKeyFromAssembly,
  setOverlapScope,
  differentialPromptFor
} from './index.mjs';

test('positive', () => {
  const scopes = new Set();
  const signal = parseOverlapSignal({ type: OVERLAP_EVENT_TYPE, data: { overlapping: true } });
  assert.equal(signal, true);
  const scope = scopeKeyFromSession({ id: 'session-positive' });
  assert.equal(scope, 'session-positive');
  assert.equal(setOverlapScope(scopes, scope, signal), true);
  const prompt = differentialPromptFor(scopes, scope);
  assert.ok(prompt.includes('鉴别评估'), prompt);
  assert.ok(prompt.includes('多个候选类别'), prompt);
  assert.ok(prompt.includes('不要仅沿单一匹配结果推进'), prompt);
});

test('negative', () => {
  const scopes = new Set();
  const absent = parseOverlapSignal({ type: 'turn/start', data: { overlapping: true } });
  assert.equal(absent, null);
  const scope = scopeKeyFromSession({ id: 'session-negative' });
  assert.equal(differentialPromptFor(scopes, scope), '');
  const offSignal = parseOverlapSignal({ type: OVERLAP_EVENT_TYPE, data: { overlapping: false } });
  assert.equal(offSignal, false);
  assert.equal(setOverlapScope(scopes, scope, offSignal), false);
  assert.equal(differentialPromptFor(scopes, scope), '');
});

test('scope-isolation', () => {
  const scopes = new Set();
  const a = scopeKeyFromSession({ id: 'session-a' });
  const b = scopeKeyFromSession({ id: 'session-b' });
  assert.equal(setOverlapScope(scopes, a, true), true);
  assert.ok(differentialPromptFor(scopes, a).includes('鉴别评估'));
  assert.equal(differentialPromptFor(scopes, b), '');
  assert.equal(differentialPromptFor(scopes, UNSCOPED_KEY), '');
  assert.equal(setOverlapScope(scopes, a, false), false);
  assert.equal(differentialPromptFor(scopes, a), '');
});

test('event-and-scope-boundaries', () => {
  assert.equal(parseOverlapSignal(null), null);
  assert.equal(parseOverlapSignal({ type: OVERLAP_EVENT_TYPE }), null);
  assert.equal(parseOverlapSignal({ type: OVERLAP_EVENT_TYPE, data: { overlapping: 'true' } }), null);
  assert.equal(parseOverlapSignal({ type: 'other/event', data: { overlapping: true } }), null);
  assert.equal(parseOverlapSignal({ type: OVERLAP_EVENT_TYPE, payload: { overlapping: true } }), true);
  assert.equal(scopeKeyFromSession({}), UNSCOPED_KEY);
  assert.equal(scopeKeyFromSession({ sessionId: '   ' }), UNSCOPED_KEY);
  assert.equal(scopeKeyFromAssembly({ sessionId: 'assemble-a' }), 'assemble-a');
  assert.equal(scopeKeyFromAssembly({ session: { id: 'assemble-b' } }), 'assemble-b');
  assert.equal(scopeKeyFromAssembly({ agent: { session: { id: 'assemble-c' } } }), 'assemble-c');
  assert.equal(scopeKeyFromAssembly({ session: 'assemble-d' }), 'assemble-d');
  assert.equal(scopeKeyFromAssembly({}), UNSCOPED_KEY);
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'med-overlap-symptom-signal';
  const probe = globalThis.crypto.randomUUID();
  const call = async (input, callId) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result not found');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  let active = false;
  try {
    await call({ active: false }, probe + '-pre');
    const onResult = await call({ active: true }, probe + '-on');
    active = onResult.active === true;
    assert.equal(onResult.accepted, true);
    assert.equal(onResult.active, true);
    const withSignal = await ctx.systemPrompt.assemble({});
    assert.ok(JSON.stringify(withSignal).includes('medOverlapSymptom 鉴别评估'), '启用且出现重叠信号后，提示未追加鉴别评估指令');
    const offResult = await call({ active: false }, probe + '-off');
    active = false;
    assert.equal(offResult.accepted, true);
    assert.equal(offResult.active, false);
    const withoutSignal = await ctx.systemPrompt.assemble({});
    assert.ok(!JSON.stringify(withoutSignal).includes('medOverlapSymptom 鉴别评估'), '清除信号后鉴别评估指令仍残留');
  } finally {
    if (active) {
      try {
        await call({ active: false }, probe + '-finally');
      } catch {
      }
    }
  }
}

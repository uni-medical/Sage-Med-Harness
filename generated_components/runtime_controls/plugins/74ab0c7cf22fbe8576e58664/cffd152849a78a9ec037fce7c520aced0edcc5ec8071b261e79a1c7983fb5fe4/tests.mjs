// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SESSION_KEY,
  TOOL_NAME,
  appendExchange,
  buildRestorePrompt,
  createSessionState,
  followUpRequest,
  isRestoreEnabled,
  resolveReferents,
  resolveSessionKey,
  setRestoreEnabled,
} from './index.mjs';

test('positive', () => {
  const initial = createSessionState(true);
  const appended = appendExchange(initial, true, { id: 'e1', text: 'synthetic-exchange-alpha' });
  assert.equal(appended.result.saved, true);
  assert.equal(appended.result.exchangeCount, 1);
  const followed = followUpRequest(appended.record, true, 'Use {{ref:e1}} now');
  assert.equal(followed.result.restored, true);
  assert.equal(followed.result.resolved, true);
  assert.equal(followed.result.resolvedCount, 1);
  assert.equal(followed.result.unresolved.length, 0);
  assert.equal(followed.result.resolvedQuery, 'Use synthetic-exchange-alpha now');
  assert.ok(followed.result.context.includes('[e1] synthetic-exchange-alpha'));
  const promptText = buildRestorePrompt(followed.record, true);
  assert.ok(promptText.includes('[e1] synthetic-exchange-alpha'));
  assert.ok(promptText.includes('Resolved follow-up query: Use synthetic-exchange-alpha now'));
});

test('negative', () => {
  const seeded = appendExchange(createSessionState(true), true, { id: 'e1', text: 'synthetic-exchange-alpha' }).record;
  const switchedOff = setRestoreEnabled(seeded, false);
  const followed = followUpRequest(switchedOff, true, 'Use {{ref:e1}} now');
  assert.equal(followed.result.restored, false);
  assert.equal(followed.result.reason, 'restore-disabled');
  assert.equal(followed.result.resolved, false);
  assert.equal(followed.result.resolvedQuery, 'Use {{ref:e1}} now');
  assert.equal(followed.result.context, null);
  assert.equal(buildRestorePrompt(followed.record, true), '');
  const withoutState = followUpRequest(null, true, 'Use {{ref:e1}} now');
  assert.equal(withoutState.result.restored, false);
  assert.equal(withoutState.result.reason, 'no-saved-state');
  assert.equal(withoutState.result.resolvedQuery, 'Use {{ref:e1}} now');
  assert.equal(buildRestorePrompt(withoutState.record, true), '');
});

test('update-blocked-by-switch', () => {
  const disabled = setRestoreEnabled(null, false);
  const blocked = appendExchange(disabled, true, { id: 'e1', text: 'synthetic-exchange-alpha' });
  assert.equal(blocked.result.saved, false);
  assert.equal(blocked.result.reason, 'restore-disabled');
  assert.equal(blocked.record, disabled);
  const initialOff = appendExchange(null, false, { id: 'e1', text: 'synthetic-exchange-alpha' });
  assert.equal(initialOff.result.saved, false);
  assert.equal(initialOff.record, null);
});

test('missing-referents-stay-explicit', () => {
  const single = resolveReferents([{ id: 'e1', text: 'synthetic-exchange-alpha' }], '{{ref:e1}} + {{ref:missing}}');
  assert.equal(single.resolvedQuery, 'synthetic-exchange-alpha + {{ref:missing}}');
  assert.equal(single.resolvedCount, 1);
  assert.equal(single.unresolved.length, 1);
  assert.equal(single.unresolved[0], 'missing');
  const ambiguous = resolveReferents([{ id: 'e1', text: 'alpha' }, { id: 'e1', text: 'beta' }], '{{ref:e1}}');
  assert.equal(ambiguous.resolvedQuery, '{{ref:e1}}');
  assert.equal(ambiguous.resolvedCount, 0);
  assert.equal(ambiguous.unresolved[0], 'e1');
  const seed = appendExchange(null, true, { id: 'e1', text: 'synthetic-exchange-alpha' }).record;
  const mixed = followUpRequest(seed, true, '{{ref:e1}} {{ref:missing}}');
  assert.equal(mixed.result.restored, true);
  assert.equal(mixed.result.resolved, false);
});

test('session-key-isolation', () => {
  assert.equal(resolveSessionKey(' s1 '), 's1');
  assert.equal(resolveSessionKey({ sessionId: 's2' }), 's2');
  assert.equal(resolveSessionKey({ session: { id: 's3' } }), 's3');
  assert.equal(resolveSessionKey({ agent: { session: { id: 's4' } } }), 's4');
  assert.equal(resolveSessionKey({}), DEFAULT_SESSION_KEY);
  assert.equal(resolveSessionKey(null), DEFAULT_SESSION_KEY);
});

test('state-survives-switch', () => {
  const seed = appendExchange(null, true, { id: 'e1', text: 'synthetic-exchange-alpha' }).record;
  const withFollow = followUpRequest(seed, true, 'Use {{ref:e1}} now').record;
  const off = setRestoreEnabled(withFollow, false);
  assert.equal(buildRestorePrompt(off, true), '');
  const on = setRestoreEnabled(off, true);
  const restoredText = buildRestorePrompt(on, true);
  assert.ok(restoredText.includes('[e1] synthetic-exchange-alpha'));
  assert.ok(!restoredText.includes('Resolved follow-up query'));
});

test('invalid-inputs-are-rejected', () => {
  assert.throws(() => createSessionState(1), /enabled must be boolean/);
  assert.throws(() => appendExchange(null, true, { id: 'has space', text: 'alpha' }), /exchange.id/);
  assert.throws(() => appendExchange(null, true, { id: 'e1', text: '   ' }), /exchange.text/);
  assert.throws(() => followUpRequest(null, true, '   '), /query/);
  assert.throws(() => setRestoreEnabled(null, 'false'), /restoreEnabled must be boolean/);
  assert.throws(() => isRestoreEnabled(null, 'yes'), /initialEnabled must be boolean/);
  assert.throws(() => buildRestorePrompt(null, 'yes'), /initialEnabled must be boolean/);
});

export async function runtimeCheck(ctx, assert) {
  const callTool = async (args) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((item) => item.callId === id);
    assert.ok(hit, 'tool result missing');
    return hit.result;
  };
  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'definitions must be an array');
  assert.ok(definitions.some((definition) => definition && definition.name === TOOL_NAME), 'session state tool not registered');
  const suffix = globalThis.crypto.randomUUID();
  const exchangeId = `ex-${suffix}`;
  const priorText = `synthetic-prior-${suffix}`;
  const rawQuery = `Follow up {{ref:${exchangeId}}}`;
  const resolvedQuery = `Follow up ${priorText}`;
  try {
    let item = await callTool({ action: 'clear' });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.done, true);
    item = await callTool({ action: 'set-enabled', restoresEnabled: true });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.enabled, true);
    item = await callTool({ action: 'update', exchange: { id: exchangeId, text: priorText } });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.saved, true);
    item = await callTool({ action: 'followup', query: rawQuery });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.restored, true);
    assert.equal(item.value.resolved, true);
    assert.equal(item.value.resolvedQuery, resolvedQuery);
    assert.ok(item.value.context.includes(priorText));
    const positiveAssembly = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(positiveAssembly.includes(priorText), 'restored state missing from assembled prompt');
    assert.ok(positiveAssembly.includes(`Resolved follow-up query: ${resolvedQuery}`), 'resolved query missing from assembled prompt');
    item = await callTool({ action: 'set-enabled', restoresEnabled: false });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.enabled, false);
    item = await callTool({ action: 'followup', query: rawQuery });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.restored, false);
    assert.equal(item.value.reason, 'restore-disabled');
    assert.equal(item.value.context, null);
    assert.equal(item.value.resolvedQuery, rawQuery);
    const negativeAssembly = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(!negativeAssembly.includes(priorText), 'disabled restore still injected prior state');
    assert.ok(!negativeAssembly.includes(resolvedQuery), 'disabled restore still injected resolved query');
    item = await callTool({ action: 'clear' });
    assert.equal(item.isError, false, item.error?.message);
    item = await callTool({ action: 'set-enabled', restoresEnabled: true });
    assert.equal(item.isError, false, item.error?.message);
    item = await callTool({ action: 'followup', query: rawQuery });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.restored, false);
    assert.equal(item.value.reason, 'no-saved-state');
    assert.equal(item.value.resolvedQuery, rawQuery);
    const emptyAssembly = JSON.stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(!emptyAssembly.includes(priorText), 'absent state still injected prior state');
  } finally {
    try {
      await callTool({ action: 'clear' });
    } catch {}
  }
}

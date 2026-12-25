// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildScopeKey, createContextMemoryStore, scopeFromAssembleContext } from './index.mjs';

function fixtureResult() {
  return {
    mappings: [{ term: 'alpha', conceptId: 'CONCEPT-A' }],
    timeRanges: [{ term: 'last cycle', start: '2026-01-01', end: '2026-01-31' }],
    ambiguous: [{ term: 'gamma', candidates: [{ conceptId: 'CAND-1', confidence: 0.82 }] }]
  };
}

test('positive', () => {
  const store = createContextMemoryStore();
  const result = fixtureResult();
  const remembered = store.remember({ userId: 'user-positive', sessionId: 'session-positive', result });
  assert.equal(remembered.ok, true);
  assert.equal(remembered.entryCount, 1);
  const rendered = store.render({ userId: 'user-positive', sessionId: 'session-positive' });
  assert.equal(rendered.ok, true);
  assert.ok(rendered.text.indexOf('CONCEPT-A') >= 0);
  assert.ok(rendered.text.indexOf('2026-01-01') >= 0);
  assert.ok(rendered.text.indexOf('2026-01-31') >= 0);
  assert.ok(rendered.text.indexOf('CAND-1') >= 0);
  assert.ok(rendered.text.indexOf('0.82') >= 0);
  assert.ok(rendered.text.indexOf('do not reinterpret') >= 0);
});

test('negative', () => {
  const store = createContextMemoryStore();
  const scope = { userId: 'user-negative', sessionId: 'session-negative' };
  const rendered = store.render(scope);
  assert.equal(rendered.ok, true);
  assert.equal(rendered.text, '');
  assert.deepEqual(store.snapshot(scope).entries, []);
});

test('retains entries in one user-session scope and isolates other scopes', () => {
  const store = createContextMemoryStore();
  const first = fixtureResult();
  const second = { mappings: [{ term: 'beta', conceptId: 'CONCEPT-B' }] };
  const scope = { userId: 'user-retain', sessionId: 'session-retain' };
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, result: first }).ok, true);
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, result: second }).ok, true);
  const retained = store.snapshot(scope);
  assert.equal(retained.entries.length, 2);
  assert.deepEqual(retained.entries[0].result, first);
  assert.deepEqual(retained.entries[1].result, second);
  assert.equal(store.snapshot({ userId: scope.userId, sessionId: 'session-other' }).entries.length, 0);
  assert.equal(store.snapshot({ userId: 'user-other', sessionId: scope.sessionId }).entries.length, 0);
  const rendered = store.render(scope);
  assert.ok(rendered.text.indexOf('CONCEPT-A') >= 0);
  assert.ok(rendered.text.indexOf('CONCEPT-B') >= 0);
});

test('updates by stepId, deduplicates anonymous entries, and clears one scope', () => {
  const store = createContextMemoryStore();
  const scope = { userId: 'user-step', sessionId: 'session-step' };
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, result: { value: 1 } }).entryCount, 1);
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, result: { value: 1 } }).entryCount, 1);
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, stepId: 'step-1', result: { value: 2 } }).entryCount, 2);
  const replaced = store.remember({ userId: scope.userId, sessionId: scope.sessionId, stepId: 'step-1', result: { value: 3 } });
  assert.equal(replaced.entryCount, 2);
  assert.equal(replaced.replaced, true);
  const entries = store.snapshot(scope).entries;
  assert.deepEqual(entries[0].result, { value: 1 });
  assert.deepEqual(entries[1].result, { value: 3 });
  const cleared = store.clear(scope);
  assert.equal(cleared.removed, 2);
  assert.equal(store.render(scope).text, '');
  const otherScope = { userId: scope.userId, sessionId: 'session-step-other' };
  assert.equal(store.remember({ userId: otherScope.userId, sessionId: otherScope.sessionId, result: { value: 9 } }).ok, true);
  assert.equal(store.clear(scope).removed, 0);
  assert.equal(store.snapshot(otherScope).entries.length, 1);
});

test('rejects invalid inputs without changing memory', () => {
  const store = createContextMemoryStore();
  const scope = { userId: 'user-invalid', sessionId: 'session-invalid' };
  assert.equal(store.remember(null).reason, 'invalid-input');
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, result: null }).reason, 'invalid-result');
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, result: [] }).reason, 'invalid-result');
  assert.equal(store.remember({ userId: {}, sessionId: scope.sessionId, result: { value: 1 } }).reason, 'invalid-identity');
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(store.remember({ userId: scope.userId, sessionId: scope.sessionId, result: cyclic }).reason, 'not-json-serializable');
  assert.equal(store.snapshot(scope).entries.length, 0);
  assert.equal(store.snapshot('not-an-object').reason, 'invalid-input');
});

test('resolves assemble context identities and builds distinct scopes', () => {
  const keyA = buildScopeKey('user-a', 'session-a');
  const keyB = buildScopeKey('user-b', 'session-a');
  const keyC = buildScopeKey('user-a', 'session-b');
  assert.ok(keyA !== keyB && keyA !== keyC);
  assert.equal(buildScopeKey({}, 'session-a'), null);
  assert.deepEqual(scopeFromAssembleContext({ agent: { session: { id: 'session-9', userId: 'user-9' } } }), { userId: 'user-9', sessionId: 'session-9' });
  assert.deepEqual(scopeFromAssembleContext({ sessionId: 'session-7', userId: 'user-7' }), { userId: 'user-7', sessionId: 'session-7' });
  assert.deepEqual(scopeFromAssembleContext({}), { userId: null, sessionId: null });
});

function assembledText(assembled) {
  try {
    return JSON.stringify(assembled);
  } catch (err) {
    return String(assembled);
  }
}

export async function runtimeCheck(ctx, assert) {
  const api = ctx.reflect.get('fastomopContextMemory');
  assert.ok(api && typeof api.remember === 'function', 'plugin should provide the context memory service');
  if (!api || typeof api.remember !== 'function') return;
  const unique = globalThis.crypto.randomUUID();
  const marker = 'ctx-memory-runtime-' + unique;
  const payload = {
    mappings: [{ term: marker, conceptId: 'CONCEPT-' + unique }],
    timeRanges: [{ term: marker + '-window', start: '2026-02-01', end: '2026-02-28' }],
    ambiguous: [{ term: marker + '-ambiguous', candidates: [{ conceptId: 'CAND-' + unique, confidence: 0.77 }] }]
  };
  try {
    api.clear({});
    const baseline = await ctx.systemPrompt.assemble({});
    assert.equal(assembledText(baseline).indexOf(marker) >= 0, false, 'initial assembly must not contain the new memory marker');
    const first = api.remember({ result: payload });
    assert.equal(first.ok, true, first.reason);
    const after = await ctx.systemPrompt.assemble({});
    const afterText = assembledText(after);
    assert.ok(afterText.indexOf(marker) >= 0, 'assembled prompt should include the retained structured result');
    assert.ok(afterText.indexOf('CONCEPT-' + unique) >= 0);
    assert.ok(afterText.indexOf('CAND-' + unique) >= 0);
    assert.ok(afterText.indexOf('0.77') >= 0);
    const second = api.remember({ result: { mappings: [{ term: marker + '-second', conceptId: 'CONCEPT2-' + unique }] } });
    assert.equal(second.ok, true, second.reason);
    const retained = await ctx.systemPrompt.assemble({});
    const retainedText = assembledText(retained);
    assert.ok(retainedText.indexOf('CONCEPT-' + unique) >= 0, 'the earlier memory should remain after a later step');
    assert.ok(retainedText.indexOf('CONCEPT2-' + unique) >= 0, 'later memory should be present');
    api.clear({});
    const cleared = await ctx.systemPrompt.assemble({});
    assert.equal(assembledText(cleared).indexOf(marker) >= 0, false, 'the cleared memory should not appear');
  } finally {
    api.clear({});
  }
}
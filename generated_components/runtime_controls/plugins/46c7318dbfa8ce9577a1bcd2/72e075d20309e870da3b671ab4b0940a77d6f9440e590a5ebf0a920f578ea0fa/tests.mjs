// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createScratchStore,
  resolveSessionId,
  appendScratch,
  readScratch,
  renderScratch,
  renderScratchPrompt,
} from './index.mjs';

test('positive', () => {
  const store = createScratchStore();
  const info = 'synthetic-value-alpha';
  appendScratch(store, 'session-positive', info);
  const prompt = renderScratchPrompt(store, { session: { id: 'session-positive' } });
  assert.ok(prompt.includes(info), `expected reinjected prompt to contain ${info}`);
  assert.ok(prompt.includes('[Scratch memory:'), 'expected scratch memory section marker');
});

test('negative', () => {
  const store = createScratchStore();
  const info = 'synthetic-value-alpha';
  assert.equal(renderScratchPrompt(store, { session: { id: 'session-negative' } }), '');
  appendScratch(store, 'session-other', info);
  assert.equal(
    renderScratchPrompt(store, { session: { id: 'session-negative' } }),
    '',
    'memory from another session must not be injected',
  );
});

test('appends writes and reinjects them in order', () => {
  const store = createScratchStore();
  appendScratch(store, 'sess-a', 'first');
  appendScratch(store, 'sess-a', 'second');
  const entries = readScratch(store, 'sess-a');
  assert.deepEqual(entries, [
    { index: 1, information: 'first' },
    { index: 2, information: 'second' },
  ]);
  const text = renderScratchPrompt(store, { sessionId: 'sess-a' });
  assert.ok(text.includes('1. first'));
  assert.ok(text.includes('2. second'));
  assert.ok(text.indexOf('first') < text.indexOf('second'));
});

test('resolves session identity from agent and assemble shapes', () => {
  assert.equal(resolveSessionId({ agent: { session: { id: 'agent-session' } } }), 'agent-session');
  assert.equal(resolveSessionId({ session: { id: 'assembled-session' } }), 'assembled-session');
  assert.equal(resolveSessionId({}), null);
  assert.equal(resolveSessionId(undefined), null);
});

test('unscoped writes are isolated from named sessions', () => {
  const store = createScratchStore();
  appendScratch(store, null, 'default-only');
  assert.ok(renderScratchPrompt(store, {}).includes('default-only'));
  assert.equal(renderScratchPrompt(store, { session: { id: 'named' } }), '');
});

test('rejects invalid writes and invalid stores', () => {
  const store = createScratchStore();
  assert.throws(() => appendScratch(store, 'sess-a', '   '));
  assert.throws(() => appendScratch(store, 'sess-a', 42));
  assert.throws(() => appendScratch({}, 'sess-a', 'value'));
  assert.equal(renderScratch([]), '');
});

export async function runtimeCheck(ctx, assert) {
  const nonce = globalThis.crypto.randomUUID();
  const info = `scratch-runtime-${nonce}`;
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(!JSON.stringify(before).includes(info), 'unwritten memory must not be injected');
  const callId = `scratch-write-${nonce}`;
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: callId,
        name: 'scratchMemoryWrite',
        arguments: JSON.stringify({ information: info }),
      },
    ],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'scratch write tool result must exist');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value?.written, true);
  assert.ok(JSON.stringify(item.value).length > 0, 'tool value must be serializable');
  const after = await ctx.systemPrompt.assemble({});
  assert.ok(
    JSON.stringify(after).includes(info),
    'written scratch information must be reinjected into the assembled prompt',
  );
}

// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeItem,
  normalizeTurn,
  createMemoryStore,
  renderMemoryBlock,
  sessionIdFromAssembleContext,
} from './index.mjs';

const SERVICE_NAME = 'phaSessionMemory';
const CONTEXT_NAME = 'phaSessionMemory';

test('exports expected metadata', () => {
  assert.equal(name, 'pha-session-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeItem accepts valid items and trims text', () => {
  const item = normalizeItem({ category: 'Goal', text: '  sleep   better  ', source: 'hc' });
  assert.deepEqual(item, { category: 'goal', text: 'sleep better', source: 'hc' });
});

test('normalizeItem rejects invalid input', () => {
  assert.equal(normalizeItem(null), null);
  assert.equal(normalizeItem([]), null);
  assert.equal(normalizeItem({ category: 'unknown', text: 'x' }), null);
  assert.equal(normalizeItem({ category: 'goal', text: '   ' }), null);
  assert.equal(normalizeItem({ category: 'goal', text: 42 }), null);
});

test('normalizeItem truncates overlong text', () => {
  const long = 'a'.repeat(1000);
  const item = normalizeItem({ category: 'insight', text: long });
  assert.equal(item.text.length, 400);
});

test('normalizeTurn reports per-item errors', () => {
  const result = normalizeTurn({ items: [{ category: 'goal', text: 'ok' }, { category: 'bad', text: 'x' }] });
  assert.equal(result.ok, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.errors.length, 1);
});

test('normalizeTurn rejects non-object payloads', () => {
  assert.equal(normalizeTurn(null).ok, false);
  assert.equal(normalizeTurn({}).ok, false);
  assert.equal(normalizeTurn({ items: 'nope' }).ok, false);
});

test('store records turns and deduplicates', () => {
  const store = createMemoryStore();
  const first = store.recordTurn('s1', { items: [{ category: 'goal', text: 'run 5k' }] });
  assert.equal(first.ok, true);
  assert.equal(first.added, 1);
  const second = store.recordTurn('s1', { items: [{ category: 'goal', text: 'RUN 5K' }] });
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
  const snap = store.snapshot('s1');
  assert.equal(snap.items.length, 1);
  assert.equal(snap.turns, 2);
  assert.equal(snap.revision, 2);
});

test('store rejects invalid session ids', () => {
  const store = createMemoryStore();
  assert.equal(store.recordTurn('', { items: [] }).ok, false);
  assert.equal(store.recordTurn(undefined, { items: [] }).ok, false);
});

test('store enforces per-category capacity', () => {
  const store = createMemoryStore({ maxPerCategory: 2 });
  store.recordTurn('s1', { items: [
    { category: 'barrier', text: 'a' },
    { category: 'barrier', text: 'b' },
    { category: 'barrier', text: 'c' },
  ] });
  const snap = store.snapshot('s1');
  assert.equal(snap.items.length, 2);
  assert.deepEqual(snap.items.map((i) => i.text), ['b', 'c']);
});

test('store isolates sessions', () => {
  const store = createMemoryStore();
  store.recordTurn('a', { items: [{ category: 'goal', text: 'x' }] });
  store.recordTurn('b', { items: [{ category: 'goal', text: 'y' }] });
  assert.equal(store.snapshot('a').items[0].text, 'x');
  assert.equal(store.snapshot('b').items[0].text, 'y');
  assert.equal(store.snapshot('missing').items.length, 0);
});

test('renderMemoryBlock returns empty string for empty snapshot', () => {
  assert.equal(renderMemoryBlock({ items: [] }), '');
  assert.equal(renderMemoryBlock(null), '');
});

test('renderMemoryBlock groups by category', () => {
  const store = createMemoryStore();
  store.recordTurn('s1', { items: [
    { category: 'goal', text: 'sleep 8h', source: 'user' },
    { category: 'insight', text: 'deep sleep low', source: 'ds' },
  ] });
  const block = renderMemoryBlock(store.snapshot('s1'));
  assert.match(block, /- insight:/);
  assert.match(block, /- goal:/);
  assert.match(block, /\[ds\] deep sleep low/);
  assert.match(block, /\[user\] sleep 8h/);
});

test('sessionIdFromAssembleContext reads the real host assembly shape', () => {
  // Real DSH: assembleContextFor(agent, signal) => { agent, scope: agent, signal? }
  assert.equal(sessionIdFromAssembleContext({ agent: { session: { id: 's-1' } }, scope: {} }), 's-1');
  assert.equal(sessionIdFromAssembleContext({ scope: { session: { id: 's-2' } } }), 's-2');
  assert.equal(sessionIdFromAssembleContext({}), null);
  assert.equal(sessionIdFromAssembleContext(undefined), null);
  assert.equal(sessionIdFromAssembleContext({ agent: { session: { id: '' } } }), null);
});

/**
 * runtimeCheck(ctx, assert)
 * Asserts the behaviour of this Entry against the host that already installed it.
 * It never re-applies the plugin and never builds a fake ctx.
 */
export async function runtimeCheck(ctx, assert) {
  assert.equal(typeof ctx?.systemPrompt?.context, 'function', 'host must expose systemPrompt.context');
  assert.equal(typeof ctx?.systemPrompt?.assemble, 'function', 'host must expose systemPrompt.assemble');
  assert.equal(typeof ctx?.sessions?.create, 'function', 'host must expose sessions.create');
  assert.equal(typeof ctx?.agents?.create, 'function', 'host must expose agents.create');
  assert.equal(typeof ctx?.reflect?.get, 'function', 'host must expose reflect.get');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `${SERVICE_NAME} must be provided by the installed Entry`);
  for (const method of ['recordTurn', 'snapshot', 'render', 'clear']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be a function`);
  }

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'session must have an id');

  // Fresh session: empty memory, zero counters.
  assert.equal(service.render(session.id), '', 'fresh session must render empty memory');
  assert.equal(service.snapshot(session.id).revision, 0, 'fresh session revision must be 0');
  assert.equal(service.snapshot(session.id).turns, 0, 'fresh session turns must be 0');

  // One turn records all four entity categories.
  const first = service.recordTurn(session.id, {
    items: [
      { category: 'insight', text: 'deep sleep share 12.7 percent', source: 'ds' },
      { category: 'goal', text: '  Improve   deep sleep  ', source: 'user' },
      { category: 'barrier', text: 'late meetings', source: 'hc' },
      { category: 'preference', text: 'prefers morning walks', source: 'user' },
    ],
  });
  assert.equal(first.ok, true, 'valid turn must be accepted');
  assert.equal(first.added, 4, 'all four categories must be recorded');
  assert.equal(first.skipped, 0, 'first turn must not skip items');

  const snap = service.snapshot(session.id);
  assert.equal(snap.items.length, 4, 'snapshot must hold four items');
  assert.equal(snap.revision, 1, 'accepted turn must advance revision');
  assert.equal(snap.turns, 1, 'accepted turn must advance turns');
  const rendered = service.render(session.id);
  assert.ok(rendered.includes('- insight:'), 'render must group insights');
  assert.ok(rendered.includes('- goal:'), 'render must group goals');
  assert.ok(rendered.includes('- barrier:'), 'render must group barriers');
  assert.ok(rendered.includes('- preference:'), 'render must group preferences');
  assert.ok(rendered.includes('[user] Improve deep sleep'), 'render must normalize whitespace and keep source');

  // Case-insensitive dedupe does not grow the store but still advances revision.
  const duplicate = service.recordTurn(session.id, {
    items: [
      { category: 'goal', text: 'improve DEEP sleep' },
      { category: 'goal', text: 'IMPROVE deep sleep' },
    ],
  });
  assert.equal(duplicate.ok, true, 'duplicate-only turn is still accepted');
  assert.equal(duplicate.added, 0, 'duplicates must not be added');
  assert.equal(duplicate.skipped, 2, 'both duplicates must be skipped');
  assert.equal(service.snapshot(session.id).items.length, 4, 'dedupe must not grow the store');
  assert.equal(service.snapshot(session.id).revision, 2, 'accepted turn must advance revision');

  // Invalid items reject the whole turn with no partial write.
  const invalid = service.recordTurn(session.id, {
    items: [
      { category: 'goal', text: 'walk daily' },
      { category: 'symptom', text: 'headache' },
      { category: 'goal', text: '   ' },
      null,
    ],
  });
  assert.equal(invalid.ok, false, 'turn with invalid items must be rejected');
  assert.equal(invalid.added, 0, 'rejected turn must not add items');
  assert.ok(invalid.errors.length >= 3, 'each invalid item must be reported');
  assert.equal(service.snapshot(session.id).items.length, 4, 'rejected turn must not partially write');
  assert.equal(service.snapshot(session.id).revision, 2, 'rejected turn must not advance revision');

  // Sessions are isolated; capacity and truncation are deterministic.
  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.notEqual(other.id, session.id, 'sessions must be distinct');
  assert.equal(service.render(other.id), '', 'other session must start empty');
  service.recordTurn(other.id, { items: [{ category: 'goal', text: 'walk 10000 steps' }] });
  assert.ok(service.render(other.id).includes('walk 10000 steps'), 'other session sees its own goal');
  assert.ok(!service.render(other.id).includes('deep sleep share 12.7 percent'), 'other session must not see first session memory');

  service.recordTurn(other.id, { items: [{ category: 'insight', text: 'y'.repeat(500) }] });
  const longItem = service.snapshot(other.id).items.find((item) => item.text.startsWith('y'));
  assert.ok(longItem, 'truncated item must exist');
  assert.equal(longItem.text.length, 400, 'overlong text must truncate to 400 characters');

  service.recordTurn(other.id, {
    items: Array.from({ length: 25 }, (_, index) => ({ category: 'barrier', text: `capacity-${index}` })),
  });
  const barriers = service.snapshot(other.id).items.filter((item) => item.category === 'barrier');
  assert.equal(barriers.length, 24, 'per-category capacity must be 24');
  assert.ok(!barriers.some((item) => item.text === 'capacity-0'), 'oldest entry must be evicted');
  assert.ok(barriers.some((item) => item.text === 'capacity-24'), 'newest entry must be kept');

  assert.equal(service.clear(other.id), true, 'existing session must be clearable');
  assert.equal(service.render(other.id), '', 'cleared session must render empty');

  // Real host assembly: the current session's memory is injected for the agent.
  const handle = await ctx.agents.create({
    sessionId: globalThis.crypto.randomUUID(),
    meta: { cwd: process.cwd() },
  });
  try {
    const agent = handle && handle.agent;
    assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'real Agent must carry a session');
    const recorded = service.recordTurn(agent.session.id, {
      items: [
        { category: 'goal', text: 'improve deep sleep', source: 'user' },
        { category: 'insight', text: 'deep sleep 12.7 percent', source: 'ds' },
      ],
    });
    assert.equal(recorded.added, 2, 'agent session must accept the two items');

    const assembled = await ctx.systemPrompt.assemble({ agent });
    const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
    const entry = contexts.find((item) => item && item.name === CONTEXT_NAME);
    assert.ok(entry, 'assemble({agent}) must include the phaSessionMemory context');
    assert.ok(String(entry.text).includes('improve deep sleep'), 'context must carry the session goal');
    assert.ok(String(entry.text).includes('deep sleep 12.7 percent'), 'context must carry the session insight');
  } finally {
    await handle.dispose();
  }
}
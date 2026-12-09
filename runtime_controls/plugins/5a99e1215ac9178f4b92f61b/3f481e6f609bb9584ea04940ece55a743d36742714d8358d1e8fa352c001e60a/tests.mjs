// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, renderMemoryPrompt, apply, name, inject } from './index.mjs';

test('plugin exports name and inject', () => {
  assert.equal(name, 'co-scientist-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('store put/get roundtrip', () => {
  const store = createMemoryStore();
  store.put('goal-a', 'hyp-1', { text: 'hypothesis one' }, 'hypothesis');
  const got = store.get('goal-a', 'hyp-1');
  assert.equal(got.key, 'hyp-1');
  assert.equal(got.kind, 'hypothesis');
  assert.deepEqual(got.value, { text: 'hypothesis one' });
});

test('store isolates goals', () => {
  const store = createMemoryStore();
  store.put('goal-a', 'k', 1);
  assert.equal(store.get('goal-b', 'k'), undefined);
});

test('store rejects empty goalId and key', () => {
  const store = createMemoryStore();
  assert.throws(() => store.put('', 'k', 1), TypeError);
  assert.throws(() => store.put('g', '', 1), TypeError);
  assert.throws(() => store.get('g', ''), TypeError);
});

test('store rejects unknown kind', () => {
  const store = createMemoryStore();
  assert.throws(() => store.put('g', 'k', 1, 'bogus'), TypeError);
});

test('store evicts oldest beyond maxEntries', () => {
  const store = createMemoryStore({ maxEntries: 2 });
  store.put('g', 'a', 1);
  store.put('g', 'b', 2);
  store.put('g', 'c', 3);
  assert.equal(store.get('g', 'a'), undefined);
  assert.equal(store.get('g', 'b').value, 2);
  assert.equal(store.get('g', 'c').value, 3);
});

test('store list filters by kind and sorts newest first', () => {
  const store = createMemoryStore();
  store.put('g', 'a', 1, 'hypothesis');
  store.put('g', 'b', 2, 'review');
  store.put('g', 'c', 3, 'hypothesis');
  const hyps = store.list('g', { kind: 'hypothesis' });
  assert.deepEqual(hyps.map((r) => r.key), ['c', 'a']);
});

test('store feedback capped at maxFeedback', () => {
  const store = createMemoryStore({ maxFeedback: 2 });
  store.addFeedback('g', 'one');
  store.addFeedback('g', 'two');
  store.addFeedback('g', 'three');
  const fb = store.listFeedback('g');
  assert.deepEqual(fb.map((f) => f.text), ['two', 'three']);
});

test('store snapshot and restore', () => {
  const store = createMemoryStore();
  store.put('g', 'a', 1);
  const snap = store.snapshot('g', 'first');
  store.put('g', 'b', 2);
  assert.equal(store.get('g', 'b').value, 2);
  assert.equal(store.restore('g', snap.id), true);
  assert.equal(store.get('g', 'b'), undefined);
  assert.equal(store.get('g', 'a').value, 1);
});

test('store restore returns false for unknown snapshot', () => {
  const store = createMemoryStore();
  store.put('g', 'a', 1);
  assert.equal(store.restore('g', 'nope'), false);
});

test('renderMemoryPrompt handles empty state', () => {
  const text = renderMemoryPrompt({ goalId: 'g', entries: [], feedback: [] });
  assert.match(text, /Research goal: g/);
  assert.match(text, /No stored context yet/);
});

test('renderMemoryPrompt includes entries and feedback', () => {
  const text = renderMemoryPrompt({
    goalId: 'g',
    entries: [{ key: 'h1', kind: 'hypothesis', value: { x: 1 } }],
    feedback: [{ text: 'avoid BBB-impermeable drugs' }],
  });
  assert.match(text, /\[hypothesis\] h1/);
  assert.match(text, /avoid BBB-impermeable drugs/);
});

test('renderMemoryPrompt rejects bad input', () => {
  assert.throws(() => renderMemoryPrompt(null), TypeError);
  assert.throws(() => renderMemoryPrompt({ goalId: '' }), TypeError);
  assert.throws(() => renderMemoryPrompt({ goalId: 'g' }, { limit: 0 }), TypeError);
});

test('apply registers a prompt section and exposes service', () => {
  const sections = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
    },
    provide(key, value) { provided[key] = value; },
  };
  const service = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'coScientistMemory.state');
  assert.equal(typeof sections[0].text, 'function');
  assert.equal(provided.coScientistMemory, service);
  service.setGoal('goal-x');
  service.put('goal-x', 'h1', { text: 'abc' }, 'hypothesis');
  const rendered = sections[0].text();
  assert.match(rendered, /goal-x/);
  assert.match(rendered, /h1/);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service required');
  const service = ctx.coScientistMemory;
  assert.ok(service, 'coScientistMemory service must be provided');

  const goalId = `runtime-goal-${Date.now()}`;
  service.setGoal(goalId);
  service.put(goalId, 'hyp-1', { text: 'runtime hypothesis' }, 'hypothesis');
  service.addFeedback(goalId, 'runtime feedback marker', 'meta-review');

  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled, 'assemble must return a result');
  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const target = sections.find((s) => s && s.name === 'coScientistMemory.state');
  assert.ok(target, 'memory section must be present in assembled prompt');
  assert.equal(typeof target.text, 'string', 'section text must be a string after assemble');
  assert.match(target.text, /runtime hypothesis/);
  assert.match(target.text, /runtime feedback marker/);

  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const fbCtx = contexts.find((c) => c && c.name === 'coScientistMemory.feedback');
  if (fbCtx) {
    assert.equal(typeof fbCtx.text, 'string');
    assert.match(fbCtx.text, /runtime feedback marker/);
  }

  assert.throws(() => service.put(goalId, '', 1), TypeError);
  assert.throws(() => service.put('', 'k', 1), TypeError);
  assert.equal(service.get(goalId, 'missing-key'), undefined);

  const snap = service.snapshot(goalId, 'runtime');
  service.put(goalId, 'hyp-2', { text: 'second' }, 'hypothesis');
  assert.equal(service.restore(goalId, snap.id), true);
  assert.equal(service.get(goalId, 'hyp-2'), undefined);
  assert.equal(service.get(goalId, 'hyp-1').value.text, 'runtime hypothesis');

  service.clear(goalId);
  assert.equal(service.stats(goalId).entries, 0);
}

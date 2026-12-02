// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  termSet,
  similarity,
  createMemoryStore,
  renderMemoryBlock,
  apply,
  name,
  inject,
} from './index.mjs';

test('tokenize drops stopwords and short tokens', () => {
  assert.deepEqual(tokenize('The mechanism of resistance in tumor'), ['mechanism', 'resistance', 'tumor']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(null), []);
  assert.deepEqual(tokenize(42), []);
});

test('similarity is 0 for empty input and 1 for identical sets', () => {
  assert.equal(similarity('', 'anything'), 0);
  assert.equal(similarity('tumor resistance', 'tumor resistance'), 1);
  const s = similarity('tumor resistance mechanism', 'tumor resistance');
  assert.ok(s > 0 && s < 1);
});

test('addTemplate rejects invalid input', () => {
  const store = createMemoryStore();
  assert.throws(() => store.addTemplate(null), TypeError);
  assert.throws(() => store.addTemplate({ goal: '', steps: ['a'] }), TypeError);
  assert.throws(() => store.addTemplate({ goal: 'x', steps: [] }), TypeError);
  assert.throws(() => store.addTemplate({ goal: 'the of and', steps: ['a'] }), TypeError);
});

test('addTemplate dedupes by normalized goal', () => {
  const store = createMemoryStore();
  const a = store.addTemplate({ goal: 'tumor resistance analysis', steps: ['step one'] });
  const b = store.addTemplate({ goal: 'analysis resistance tumor', steps: ['step two'] });
  assert.equal(a.deduped, false);
  assert.equal(b.deduped, true);
  assert.equal(a.id, b.id);
  assert.equal(store.stats().templates, 1);
  assert.deepEqual(store.snapshot().templates[0].steps, ['step two']);
});

test('addTool validates and dedupes by name', () => {
  const store = createMemoryStore();
  assert.throws(() => store.addTool({ name: '', purpose: 'x' }), TypeError);
  assert.throws(() => store.addTool({ name: 'x', purpose: '' }), TypeError);
  const a = store.addTool({ name: 'virtual-screen', purpose: 'predict perturbation effect', verified: true });
  const b = store.addTool({ name: 'virtual-screen', purpose: 'predict perturbation effect', verified: false });
  assert.equal(a.deduped, false);
  assert.equal(b.deduped, true);
  assert.equal(store.stats().tools, 1);
  assert.equal(store.snapshot().tools[0].verified, false);
});

test('rankTemplates orders by similarity and respects minSimilarity', () => {
  const store = createMemoryStore({ minSimilarity: 0.2 });
  store.addTemplate({ goal: 'tumor drug resistance mechanism', steps: ['a'] });
  store.addTemplate({ goal: 'protein structure prediction pipeline', steps: ['b'] });
  const ranked = store.rankTemplates('drug resistance mechanism in tumor');
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].goal, 'tumor drug resistance mechanism');
  assert.ok(ranked[0].score > 0.2);
});

test('rankTools prefers verified tools on ties', () => {
  const store = createMemoryStore({ minSimilarity: 0 });
  store.addTool({ name: 'a', purpose: 'network analysis', verified: false });
  store.addTool({ name: 'b', purpose: 'network analysis', verified: true });
  const ranked = store.rankTools('network analysis');
  assert.equal(ranked[0].name, 'b');
});

test('eviction keeps store within limits', () => {
  const store = createMemoryStore({ maxTemplates: 2, maxTools: 2 });
  store.addTemplate({ goal: 'alpha task', steps: ['a'] });
  store.addTemplate({ goal: 'beta task', steps: ['b'] });
  store.addTemplate({ goal: 'gamma task', steps: ['c'] });
  assert.equal(store.stats().templates, 2);
  store.addTool({ name: 't1', purpose: 'p1' });
  store.addTool({ name: 't2', purpose: 'p2' });
  store.addTool({ name: 't3', purpose: 'p3' });
  assert.equal(store.stats().tools, 2);
});

test('markUsed rejects bad kind and reports missing ids', () => {
  const store = createMemoryStore();
  assert.throws(() => store.markUsed('bogus', 'x'), TypeError);
  assert.equal(store.markUsed('template', 'missing'), false);
});

test('markUsed addresses tools by the id returned from addTool', () => {
  const store = createMemoryStore();
  const tool = store.addTool({ name: 'virtual-screen', purpose: 'predict perturbation effect', verified: true });
  assert.equal(store.markUsed('tool', tool.id), true);
  assert.equal(store.snapshot().tools.find(record => record.id === tool.id).uses, 1);
  assert.equal(store.markUsed('tool', 'stella-memory-tool-missing'), false);
});

test('renderMemoryBlock is empty for empty input and lists entries otherwise', () => {
  assert.equal(renderMemoryBlock([], []), '');
  const text = renderMemoryBlock(
    [{ id: 't1', goal: 'g', steps: ['s1', 's2'] }],
    [{ id: 'x1', name: 'tool', purpose: 'do things', usage: 'call it', verified: true }],
  );
  assert.match(text, /t1/);
  assert.match(text, /s1 -> s2/);
  assert.match(text, /verified/);
});

test('plugin exports expected shape', () => {
  assert.equal(name, 'stella-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

// ---------- runtime check against a real DSH profile ----------

export async function runtimeCheck(ctx, assert) {
  const service = ctx[`stella-memoryMemory`];
  assert.ok(service, 'stella-memoryMemory service must be provided');

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = (before.sections || []).map(s => s.text).join('\n');
  assert.ok(!beforeText.includes('stella-memory-tpl-'), 'no template should be injected before registration');

  const added = service.addTemplate({
    goal: 'identify keystone transcription factor driving chemotherapy resistance',
    steps: ['differential expression', 'regulatory network', 'virtual perturbation screen'],
  });
  assert.equal(added.deduped, false);

  const tool = service.addTool({
    name: 'virtual-perturbation-screen',
    purpose: 'predict which perturbation reverts resistant cells to drug sensitive state',
    usage: 'screen(candidates, model)',
    verified: true,
  });
  assert.equal(tool.deduped, false);

  // The task query must overlap both layers above the default 0.15 threshold:
  //   query terms (9): virtual, perturbation, screen, drug, sensitive,
  //                    chemotherapy, resistance, transcription, factor
  //   template terms (7): identify, keystone, transcription, factor, driving,
  //                       chemotherapy, resistance
  //     -> intersection 4 / union 12 = 1/3
  //   tool terms (10): virtual, perturbation, screen, predict, reverts,
  //                    resistant, cells, drug, sensitive, state
  //     -> intersection 5 / union 14 = 5/14
  // A template-only query would leave the tool below the threshold and was the
  // contradiction that made this self-check fail against the real retriever.
  service.setQuery('virtual perturbation screen drug sensitive chemotherapy resistance transcription factor');

  const after = await ctx.systemPrompt.assemble({});
  const section = (after.sections || []).find(s => s.name === 'stella-memory-memory');
  assert.ok(section, 'stella-memory-memory section must be present');
  assert.equal(typeof section.text, 'string');
  assert.ok(section.text.includes(added.id), 'retrieved template id must appear in assembled prompt');
  assert.ok(section.text.includes(tool.id), 'retrieved tool id must appear in assembled prompt');
  assert.ok(section.text.includes('virtual-perturbation-screen'), 'registered tool must appear in assembled prompt');
  assert.ok(section.text.includes('(verified)'), 'registered tool must be marked verified in assembled prompt');

  // Rejection path: invalid template input must throw, not silently register.
  let threw = false;
  try {
    service.addTemplate({ goal: '', steps: [] });
  } catch (err) {
    threw = err instanceof TypeError;
  }
  assert.equal(threw, true, 'invalid template input must be rejected');

  // Query with no overlap yields no injected memory.
  service.setQuery('completely unrelated astronomy topic');
  const none = await ctx.systemPrompt.assemble({});
  const noneSection = (none.sections || []).find(s => s.name === 'stella-memory-memory');
  assert.ok(!noneSection || !noneSection.text.includes(added.id), 'unrelated query must not inject the template');
}

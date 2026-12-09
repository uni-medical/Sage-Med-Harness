// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskMemory, similarityScore, apply, name, inject } from './index.mjs';

const PREFIX = 'autodnaTaskMemory';

function fakeCtx() {
  const sections = [];
  const contexts = [];
  const provided = {};
  const calls = { provide: 0 };
  return {
    sections,
    contexts,
    provided,
    calls,
    ctx: {
      systemPrompt: {
        section: (s) => sections.push(s),
        context: (c) => contexts.push(c),
      },
      provide: (k, v) => {
        calls.provide += 1;
        provided[k] = v;
      },
      reflect: { get: (k) => provided[k] },
    },
  };
}

test('plugin metadata', () => {
  assert.equal(name, 'autodna-task-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('similarityScore is deterministic and bounded', () => {
  const a = similarityScore(['dna', 'synthesis'], ['dna', 'synthesis', 'buffer'], [], []);
  const b = similarityScore(['dna', 'synthesis'], ['dna', 'synthesis', 'buffer'], [], []);
  assert.equal(a, b);
  assert.ok(a > 0 && a <= 1);
  assert.equal(similarityScore([], [], [], []), 0);
});

test('similarityScore rewards tag hits', () => {
  const withTag = similarityScore(['x'], ['x'], ['synthesis'], ['synthesis']);
  const withoutTag = similarityScore(['x'], ['x'], ['synthesis'], ['other']);
  assert.ok(withTag > withoutTag);
});

test('archive and retrieve procedure', () => {
  const m = createTaskMemory();
  m.archiveProcedure({ id: 'p1', name: 'enzymatic dna synthesis', params: { tween20: true, coCl2: 1.2 }, tags: ['synthesis'], successRate: 0.98 });
  m.archiveProcedure({ id: 'p2', name: 'rpa nucleic acid test', params: { interval: 5 }, tags: ['diagnostics'], successRate: 0.9 });
  const hits = m.retrieve({ text: 'enzymatic dna synthesis', tags: ['synthesis'] }, { limit: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'p1');
  assert.equal(hits[0].params.coCl2, 1.2);
  assert.ok(hits[0].score > 0);
});

test('retrieve respects minScore and limit', () => {
  const m = createTaskMemory();
  m.archiveProcedure({ id: 'p1', name: 'alpha beta', tags: [] });
  m.archiveProcedure({ id: 'p2', name: 'gamma delta', tags: [] });
  // An exact name-token match scores 0.7 (0.7 * full Jaccard, no tag credit),
  // so 0.5 keeps it and 0.8 filters it out.
  assert.equal(m.retrieve({ text: 'alpha beta' }, { minScore: 0.5 }).length, 1);
  assert.equal(m.retrieve({ text: 'alpha beta' }, { minScore: 0.8 }).length, 0);
  assert.equal(m.retrieve({ text: 'alpha beta' }, { limit: 1 }).length, 1);
  assert.equal(m.retrieve({ text: 'zzz' }, { minScore: 0.5 }).length, 0);
});

test('archive rejects invalid input', () => {
  const m = createTaskMemory();
  assert.throws(() => m.archiveProcedure(null), TypeError);
  assert.throws(() => m.archiveProcedure({ name: '' }), TypeError);
  assert.throws(() => m.archiveProcedure({ name: 'x', params: [] }), TypeError);
  assert.throws(() => m.archiveProcedure({ name: 'x', successRate: 2 }), TypeError);
  assert.throws(() => m.archiveProcedure({ name: 'x', tags: [1] }), TypeError);
});

test('retrieve rejects invalid query', () => {
  const m = createTaskMemory();
  assert.throws(() => m.retrieve(null), TypeError);
  assert.throws(() => m.retrieve({ text: '' }), TypeError);
});

test('maxEntries evicts oldest', () => {
  const m = createTaskMemory({ maxEntries: 2 });
  m.archiveProcedure({ id: 'a', name: 'a' });
  m.archiveProcedure({ id: 'b', name: 'b' });
  m.archiveProcedure({ id: 'c', name: 'c' });
  assert.equal(m.listProcedures().length, 2);
  assert.equal(m.getProcedure('a'), null);
  assert.ok(m.getProcedure('c'));
});

test('resource lifecycle', () => {
  const m = createTaskMemory();
  m.setResource('heater', { status: 'busy', holder: 'polyA' });
  m.setResource('thermocycler', { status: 'available' });
  assert.equal(m.availableResources().length, 1);
  assert.equal(m.availableResources()[0].resourceId, 'thermocycler');
  const released = m.releaseResource('heater');
  assert.equal(released.status, 'available');
  assert.equal(released.holder, null);
  assert.equal(m.availableResources().length, 2);
  assert.equal(m.releaseResource('missing'), null);
  assert.throws(() => m.setResource('x', { status: 'weird' }), TypeError);
  assert.throws(() => m.setResource('', { status: 'available' }), TypeError);
});

test('literature add/list/clear', () => {
  const m = createTaskMemory();
  const a = m.addLiterature({ text: 'B&W buffer improves washing', source: 'paper' });
  assert.equal(a.id, 'autodnaTaskMemory-lit-1');
  assert.equal(m.listLiterature().length, 1);
  assert.equal(m.clearLiterature(), 1);
  assert.equal(m.listLiterature().length, 0);
  assert.throws(() => m.addLiterature({ text: '' }), TypeError);
});

test('render sections reflect state', () => {
  const m = createTaskMemory();
  assert.match(m.renderKnowledgeSection(), /none archived/);
  m.archiveProcedure({ id: 'p1', name: 'rpa test', params: { interval: 5 }, tags: ['diagnostics'] });
  assert.match(m.renderKnowledgeSection(), /rpa test/);
  assert.match(m.renderKnowledgeSection(), /interval=5/);
  m.setResource('heater', { status: 'busy', holder: 'u1' });
  assert.match(m.renderResourceSection(), /heater: busy \(held by u1\)/);
  m.addLiterature({ text: 'tween-20 helps', source: 'lit' });
  assert.match(m.renderLiteratureSection(), /tween-20 helps/);
});

test('apply registers the knowledge section and three runtime contexts', () => {
  const { ctx, sections, contexts, provided } = fakeCtx();
  const memory = apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 3);
  assert.ok(sections[0].name.startsWith(`${PREFIX}.`));
  assert.ok(contexts.every((c) => c.name.startsWith(`${PREFIX}.`)));
  assert.equal(typeof sections[0].text, 'function');
  assert.ok(contexts.every((c) => typeof c.text === 'function'));
  // The knowledge base is durable (cached prompt section) and must also stay
  // visible in the per-step runtime-context snapshot, so it is registered as
  // both; resources and literature are ephemeral contexts only.
  assert.equal(sections[0].name, `${PREFIX}.knowledge`);
  assert.deepEqual(
    contexts.map((c) => c.name),
    [`${PREFIX}.knowledge`, `${PREFIX}.resources`, `${PREFIX}.literature`],
  );
  assert.deepEqual(
    contexts.map((c) => c.order),
    [40, 41, 42],
  );
  assert.equal(provided[PREFIX], memory);

  memory.archiveProcedure({ id: 'p1', name: 'rpa test' });
  memory.setResource('heater', { status: 'busy', holder: 'u1' });
  memory.addLiterature({ text: 'tween-20 helps', source: 'lit' });
  assert.match(sections[0].text(), /rpa test/);
  const knowledgeContext = contexts.find((c) => c.name === `${PREFIX}.knowledge`);
  assert.equal(knowledgeContext.text(), sections[0].text());
  assert.match(contexts.find((c) => c.name === `${PREFIX}.resources`).text(), /heater: busy \(held by u1\)/);
  assert.match(contexts.find((c) => c.name === `${PREFIX}.literature`).text(), /tween-20 helps/);
  // Memory text is caller data: it must not be parsed as prompt-variable syntax.
  assert.equal(sections[0].interpolate, false);
  assert.ok(contexts.every((c) => c.interpolate === false));
});

test('apply reuses the published service instead of re-registering', () => {
  const { ctx, sections, contexts, calls } = fakeCtx();
  const first = apply(ctx, {});
  const second = apply(ctx, {});
  assert.equal(second, first, 'a second apply must return the live service');
  assert.equal(sections.length, 1, 'a second apply must not register another section');
  assert.equal(contexts.length, 3, 'a second apply must not register another context');
  assert.equal(calls.provide, 1, 'a second apply must not publish the service twice');

  // A registry entry that is not this service must not be mistaken for it.
  const other = fakeCtx();
  other.provided[PREFIX] = { unrelated: true };
  const fresh = apply(other.ctx, {});
  assert.equal(typeof fresh.archiveProcedure, 'function');
  assert.equal(other.sections.length, 1);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
  assert.throws(() => apply({ systemPrompt: { section: () => {} } }, {}), TypeError);
});

export async function runtimeCheck(ctx, assert, info = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real host ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'runtimeCheck requires the async systemPrompt.assemble');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck requires the real service registry');

  // The profile mounted this plugin already: read the live service instead of
  // applying it a second time, which the host rejects as a duplicate section.
  const memory = ctx.reflect.get(PREFIX);
  assert.ok(memory, `the mounted plugin must publish the ${PREFIX} service`);
  for (const method of ['archiveProcedure', 'retrieve', 'setResource', 'releaseResource', 'addLiterature', 'clearLiterature']) {
    assert.equal(typeof memory[method], 'function', `${PREFIX}.${method} must be a function`);
  }

  assert.equal(memory.listProcedures().length, 0, 'fresh profile must start with no archived procedures');
  assert.equal(memory.listResources().length, 0, 'fresh profile must start with no instrument resources');
  assert.equal(memory.listLiterature().length, 0, 'fresh profile must start with no literature snippets');

  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.sections), 'assemble().sections must be an array');
  assert.ok(Array.isArray(before.contexts), 'assemble().contexts must be an array');
  const beforeText = [...before.sections, ...before.contexts].map((s) => s.text).join('\n');
  assert.ok(!beforeText.includes('runtime enzymatic synthesis probe'), 'fresh state must not contain the runtime entry');

  memory.archiveProcedure({
    id: 'autodnaTaskMemory-proc-runtime',
    name: 'runtime enzymatic synthesis probe',
    params: { coCl2: 1.2, tween20: true },
    tags: ['synthesis'],
    successRate: 0.98,
  });
  memory.setResource('runtime-heater', { status: 'busy', holder: 'runtime-user' });
  memory.addLiterature({ text: 'runtime literature probe text', source: 'runtime' });

  const after = await ctx.systemPrompt.assemble({});
  const sectionText = after.sections.map((s) => s.text).join('\n');
  const contextText = after.contexts.map((c) => c.text).join('\n');
  const afterText = `${sectionText}\n${contextText}`;
  assert.ok(afterText.includes('runtime enzymatic synthesis probe'), 'archived procedure must appear in the assembled prompt');
  assert.ok(afterText.includes('coCl2=1.2'), 'archived params must be rendered');
  assert.ok(afterText.includes('0.980'), 'archived successRate must be rendered');
  assert.ok(afterText.includes('runtime-heater'), 'resource status must appear in the assembled prompt');
  assert.ok(afterText.includes('runtime literature probe text'), 'literature must appear in the assembled prompt');
  assert.ok(
    contextText.includes('runtime enzymatic synthesis probe'),
    'archived knowledge must also reach the runtime-context snapshot channel',
  );

  const hits = memory.retrieve({ text: 'runtime enzymatic synthesis probe', tags: ['synthesis'] }, { limit: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'autodnaTaskMemory-proc-runtime');
  assert.equal(hits[0].params.coCl2, 1.2);

  const released = memory.releaseResource('runtime-heater');
  assert.equal(released.status, 'available');
  assert.equal(released.holder, null);
  assert.equal(memory.clearLiterature(), 1);
  const releasedAssembly = await ctx.systemPrompt.assemble({});
  const releasedText = releasedAssembly.contexts.map((c) => c.text).join('\n');
  assert.ok(releasedText.includes('available'), 'released resource must render as available');
  assert.ok(!releasedText.includes('runtime-user'), 'released resource must not keep the lease holder');
  assert.ok(!releasedText.includes('runtime literature probe text'), 'cleared literature must disappear');

  let threw = false;
  try {
    memory.archiveProcedure({ name: '' });
  } catch (err) {
    threw = err instanceof TypeError;
  }
  assert.ok(threw, 'invalid archive input must be rejected');

  let retrieveThrew = false;
  try {
    memory.retrieve({ text: '' });
  } catch (err) {
    retrieveThrew = err instanceof TypeError;
  }
  assert.ok(retrieveThrew, 'invalid retrieve query must be rejected');

  return { entryId: info.entryId ?? null, role: info.role ?? 'contextMemory', ok: true };
}
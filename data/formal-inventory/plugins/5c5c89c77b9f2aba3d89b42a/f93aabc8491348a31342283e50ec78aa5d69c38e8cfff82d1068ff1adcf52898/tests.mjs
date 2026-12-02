// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateTokens,
  normaliseSchema,
  filterPresent,
  planStages,
  renderStage,
  scoreDocument,
  retrieve,
  renderRetrieval,
  name,
  inject,
} from './index.mjs';

// ---------------------------------------------------------------------------
// Unit tests (pure logic)
// ---------------------------------------------------------------------------

test('estimateTokens: empty string is 0, non-empty is >= 1', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('a'), 1);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.throws(() => estimateTokens(5), TypeError);
});

test('normaliseSchema: distinguishes entities and relationships', () => {
  const schema = {
    disease: { represented_as: 'node', properties: { name: 'str', ICD10: 'str' } },
    investigated_by: {
      represented_as: 'edge',
      source: 'crime',
      target: 'officer',
      properties: { since: 'int' },
    },
  };
  const entries = normaliseSchema(schema);
  assert.equal(entries.length, 2);
  const d = entries.find((e) => e.name === 'disease');
  assert.equal(d.kind, 'entity');
  assert.deepEqual(d.properties, ['name', 'ICD10']);
  const r = entries.find((e) => e.name === 'investigated_by');
  assert.equal(r.kind, 'relationship');
  assert.equal(r.source, 'crime');
  assert.equal(r.target, 'officer');
});

test('normaliseSchema: rejects non-object', () => {
  assert.throws(() => normaliseSchema(null), TypeError);
  assert.throws(() => normaliseSchema([]), TypeError);
});

test('filterPresent: drops entries absent from actual data source', () => {
  const schema = {
    entities: {
      a: { represented_as: 'node', present_in_knowledge_graph: true },
      b: { represented_as: 'node', present_in_knowledge_graph: false },
      c: { represented_as: 'node' },
    },
    relationships: {},
  };
  const entries = normaliseSchema(schema);
  const kept = filterPresent(entries, { entities: ['a', 'c'] });
  assert.deepEqual(kept.map((e) => e.name).sort(), ['a', 'c']);
  const kept2 = filterPresent(entries, { entities: ['a'] });
  assert.deepEqual(kept2.map((e) => e.name), ['a']);
});

test('planStages: relationships restricted to selected entities', () => {
  const schema = {
    entities: {
      crime: { represented_as: 'node', properties: { id: 'str' } },
      officer: { represented_as: 'node', properties: { name: 'str' } },
      location: { represented_as: 'node', properties: { address: 'str' } },
    },
    relationships: {
      investigated_by: { represented_as: 'edge', source: 'crime', target: 'officer' },
      occurred_at: { represented_as: 'edge', source: 'crime', target: 'location' },
    },
  };
  const plan = planStages(schema, null, { selectedEntities: ['crime'] });
  const relStage = plan.stages.find((s) => s.stage === 'relationship');
  assert.deepEqual(relStage.items.map((r) => r.name).sort(), ['investigated_by', 'occurred_at']);
  const plan2 = planStages(schema, null, { selectedEntities: ['officer'] });
  const relStage2 = plan2.stages.find((s) => s.stage === 'relationship');
  assert.deepEqual(relStage2.items.map((r) => r.name), ['investigated_by']);
});

test('planStages: property stage only covers selected entities', () => {
  const schema = {
    entities: {
      a: { represented_as: 'node', properties: { p1: 'str' } },
      b: { represented_as: 'node', properties: { p2: 'str' } },
    },
    relationships: {},
  };
  const plan = planStages(schema, null, { selectedEntities: ['a'] });
  const propStage = plan.stages.find((s) => s.stage === 'property');
  assert.deepEqual(propStage.items.map((i) => i.owner), ['a']);
});

test('planStages: token budget truncates deterministically', () => {
  const schema = {
    entities: {
      a: { represented_as: 'node' },
      b: { represented_as: 'node' },
      c: { represented_as: 'node' },
    },
    relationships: {},
  };
  const plan = planStages(schema, null, { tokenBudget: 5 });
  const entStage = plan.stages.find((s) => s.stage === 'entity');
  assert.ok(entStage.items.length < 3);
  assert.ok(entStage.tokens <= 5);
});

test('planStages: reports truncation only when entries were dropped', () => {
  const schema = {
    entities: {
      gene: { represented_as: 'node', properties: { symbol: 'str' } },
      protein: { represented_as: 'node', properties: { name: 'str' } },
    },
    relationships: {},
  };
  // Independently known costs: gene item = 8 tokens, protein item = 9 tokens.
  const cut = planStages(schema, null, { tokenBudget: 8 });
  const cutEntity = cut.stages.find((s) => s.stage === 'entity');
  assert.deepEqual(cutEntity.items.map((i) => i.name), ['gene']);
  assert.equal(cutEntity.tokens, 8);
  assert.equal(cutEntity.truncated, true);

  const full = planStages(schema, null, { tokenBudget: 100 });
  const fullEntity = full.stages.find((s) => s.stage === 'entity');
  assert.equal(fullEntity.items.length, 2);
  assert.equal(fullEntity.truncated, false);
  assert.equal(full.stages.find((s) => s.stage === 'property').truncated, false);
});

test('planStages: rejects invalid tokenBudget', () => {
  assert.throws(() => planStages({}, null, { tokenBudget: -1 }), TypeError);
  assert.throws(() => planStages({}, null, { tokenBudget: 1.5 }), TypeError);
});

test('renderStage: deterministic output', () => {
  const s = { stage: 'entity', items: [{ name: 'a', label: 'A' }] };
  assert.equal(renderStage(s), 'Available entity types (select only those needed):\n- a (label: A)');
  assert.throws(() => renderStage({ stage: 'bogus', items: [] }), TypeError);
});

test('scoreDocument: identical text scores 1, disjoint scores 0', () => {
  assert.equal(scoreDocument('alpha beta', 'alpha beta'), 1);
  assert.equal(scoreDocument('alpha', 'zzz'), 0);
  assert.throws(() => scoreDocument('', 'x'), TypeError);
});

test('retrieve: returns top-k sorted by score then id', () => {
  const docs = [
    { id: 'b', text: 'alpha beta gamma' },
    { id: 'a', text: 'alpha beta gamma' },
    { id: 'c', text: 'unrelated content' },
  ];
  const out = retrieve('alpha beta', docs, 2);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'a');
  assert.equal(out[1].id, 'b');
  assert.ok(out[0].score > out[1].score || out[0].score === out[1].score);
});

test('retrieve: rejects invalid inputs', () => {
  assert.throws(() => retrieve('', [], 1), TypeError);
  assert.throws(() => retrieve('q', 'not-array', 1), TypeError);
  assert.throws(() => retrieve('q', [], -1), TypeError);
});

test('renderRetrieval: includes citation instructions and empty marker', () => {
  const empty = renderRetrieval('q', []);
  assert.ok(empty.includes('(no fragments retrieved)'));
  assert.ok(empty.includes('Cite fragments'));
  const withFrag = renderRetrieval('q', [{ id: 'x', text: 'hello', score: 0.5 }]);
  assert.ok(withFrag.includes('[1]'));
  assert.ok(withFrag.includes('id=x'));
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.deepEqual(inject, ['systemPrompt']);
});

// ---------------------------------------------------------------------------
// runtimeCheck: runs against the real DSH Profile ctx.
//
// The host has already loaded this plugin when this function is called, so the
// service is read back through ctx.reflect.get. Calling apply() again would
// register duplicate systemPrompt contexts and is not allowed here.
// The host contract probe passes only (ctx, assert); the role is metadata for
// the independent acceptance check, not a runtime property to assert here.
// ---------------------------------------------------------------------------

const SERVICE = 'biochatter-ctxService';
const SERVICE_METHODS = [
  'setSchema',
  'selectEntities',
  'selectRelationships',
  'setTokenBudget',
  'setCorpus',
  'setQuery',
  'plan',
  'retrieveNow',
];

function resolveService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect must exist');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `loaded plugin must provide ${SERVICE}`);
  for (const method of SERVICE_METHODS) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable`);
  }
  return service;
}

function contextText(assembly) {
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [];
  return contexts.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n\n');
}

function stageSection(text, stage) {
  const header = `## Stage: ${stage}`;
  const at = text.indexOf(header);
  if (at < 0) return null;
  const rest = text.slice(at + header.length);
  const next = rest.search(/\n## Stage: /u);
  return next < 0 ? rest : rest.slice(0, next);
}

export async function runtimeCheck(ctx, assert, { entryId } = {}) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service must exist');
  assert.equal(typeof ctx.systemPrompt.context, 'function');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function');

  const service = resolveService(ctx, assert);

  // 1. Empty state: assemble must not include our sections' content.
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.contexts), 'assembly must expose contexts');
  for (const c of before.contexts) {
    assert.equal(typeof c.text, 'string', 'assembled context text must be a string');
  }
  const beforeText = contextText(before);
  assert.ok(!beforeText.includes('Structured schema context'), 'empty state must not inject schema text');
  assert.ok(!beforeText.includes('Retrieved text fragments'), 'empty state must not inject retrieval text');

  // 2. Configure schema with one present and one absent entity, plus a
  //    relationship. Then assemble and verify the absent entity is excluded
  //    from the usable stage while still being reported as excluded.
  service.setSchema(
    {
      entities: {
        gene: { represented_as: 'node', properties: { symbol: 'str' } },
        ghost: { represented_as: 'node', present_in_knowledge_graph: false },
      },
      relationships: {
        encodes: { represented_as: 'edge', source: 'gene', target: 'protein' },
      },
    },
    { entities: ['gene'], relationships: ['encodes'] },
  );
  service.selectEntities(['gene']);
  service.setTokenBudget(200);

  const plan = service.plan();
  assert.deepEqual(plan.stages.map((s) => s.stage), ['entity', 'relationship', 'property']);

  const afterSchema = await ctx.systemPrompt.assemble({});
  const schemaText = contextText(afterSchema);
  assert.ok(schemaText.includes('Structured schema context'), 'schema context must appear after setSchema');
  const entitySection = stageSection(schemaText, 'entity');
  assert.ok(entitySection !== null, 'entity stage must be rendered');
  assert.ok(entitySection.includes('gene'), 'present entity must appear in the entity stage');
  assert.ok(!entitySection.includes('ghost'), 'absent entity must not appear in the entity stage');
  assert.ok(schemaText.includes('Excluded from context'), 'absence must be reported in the exclusion line');
  assert.ok(schemaText.includes('ghost'), 'excluded entity is named in the exclusion report');
  assert.ok(stageSection(schemaText, 'relationship').includes('encodes'), 'relationship touching selected entity must appear');
  assert.ok(stageSection(schemaText, 'relationship').includes('gene -> protein'), 'relationship direction must appear');

  // 3. Configure retrieval corpus and query; assemble and verify fragments
  //    and citation instructions appear.
  service.setCorpus(
    [
      { id: 'd1', text: 'CFTR expression is associated with ovarian cancer aggression.' },
      { id: 'd2', text: 'Unrelated note about weather patterns.' },
    ],
    1,
  );
  service.setQuery('CFTR ovarian cancer');
  assert.deepEqual(service.retrieveNow().map((f) => f.id), ['d1'], 'retrieval must rank the relevant fragment first');

  const afterRetrieval = await ctx.systemPrompt.assemble({});
  const retrievalText = contextText(afterRetrieval);
  assert.ok(retrievalText.includes('Retrieved text fragments'), 'retrieval context must appear');
  assert.ok(retrievalText.includes('id=d1'), 'relevant fragment id must appear');
  assert.ok(!retrievalText.includes('id=d2'), 'k=1 must not inject the lower-ranked fragment');
  assert.ok(retrievalText.includes('Cite fragments'), 'citation instruction must appear');
  assert.ok(
    retrievalText.includes('state explicitly that the provided text does not contain the information'),
    'limitation instruction must appear',
  );

  // 4. Update state and verify the assembled text changes immediately.
  service.setQuery('weather patterns');
  assert.deepEqual(service.retrieveNow().map((f) => f.id), ['d2'], 'updated query must change the selected fragment');
  const afterUpdate = await ctx.systemPrompt.assemble({});
  const afterUpdateText = contextText(afterUpdate);
  assert.ok(afterUpdateText.includes('id=d2'), 'updated query must change the injected fragment');
  assert.ok(afterUpdateText.includes('Unrelated note about weather patterns.'), 'selected fragment text must appear');
  assert.ok(!afterUpdateText.includes('id=d1'), 'previous fragment must disappear after the update');

  // 5. Rejection path: invalid input must throw and keep the accepted state.
  assert.throws(() => service.setQuery(''), TypeError);
  assert.throws(() => service.setTokenBudget(-1), TypeError);
  assert.throws(() => service.setCorpus('not-array'), TypeError);
  assert.throws(() => service.selectEntities('gene'), TypeError);
  service.setCorpus(
    [
      { id: 'd1', text: 'CFTR expression is associated with ovarian cancer aggression.' },
      { id: 'd2', text: 'Unrelated note about weather patterns.' },
    ],
    1,
  );
  service.setQuery('weather patterns');
  const afterRejects = contextText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterRejects.includes('id=d2'), 'rejected updates must leave the previous valid state usable');

  // 6. Verify sections/contexts text fields are strings after assemble.
  const sections = afterUpdate.sections ?? [];
  const contexts = afterUpdate.contexts ?? [];
  for (const s of [...sections, ...contexts]) {
    if (s && typeof s.text !== 'undefined') {
      assert.equal(typeof s.text, 'string', 'assembled text must be a string');
    }
  }

  return { ok: true, entryId };
}
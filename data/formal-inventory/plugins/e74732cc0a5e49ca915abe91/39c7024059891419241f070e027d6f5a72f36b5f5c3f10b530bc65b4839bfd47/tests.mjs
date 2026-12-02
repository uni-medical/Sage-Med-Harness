// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  ENTITY_TYPES,
  RELATION_PREDICATES,
  normalizeLabel,
  isCanonicalCurie,
  isValidProvenance,
  countWords,
  validateEntityInput,
  validateRelationInput,
  createEvidenceGraph,
  apply,
} from './index.mjs';

test('plugin metadata is stable', () => {
  assert.equal(name, 'deepevidence-evidence-graph-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.ok(ENTITY_TYPES.includes('GENE'));
  assert.ok(RELATION_PREDICATES.includes('INHIBITS'));
});

test('normalizeLabel lowercases and collapses whitespace', () => {
  assert.equal(normalizeLabel('  Tumor   Necrosis Factor '), 'tumor necrosis factor');
  assert.equal(normalizeLabel(''), '');
  assert.equal(normalizeLabel(null), '');
});

test('isCanonicalCurie accepts known prefixes and rejects others', () => {
  assert.equal(isCanonicalCurie('HGNC:11998'), true);
  assert.equal(isCanonicalCurie('PMID:34702654'), true);
  assert.equal(isCanonicalCurie('KEGG:hsa04010'), true);
  assert.equal(isCanonicalCurie('FOO:123'), false);
  assert.equal(isCanonicalCurie('HGNC'), false);
  assert.equal(isCanonicalCurie(42), false);
});

test('isValidProvenance accepts PMID and KG forms only', () => {
  assert.equal(isValidProvenance('PMID:12345'), true);
  assert.equal(isValidProvenance('KG:KEGG@2024'), true);
  assert.equal(isValidProvenance('PMID:abc'), false);
  assert.equal(isValidProvenance('KEGG@2024'), false);
  assert.equal(isValidProvenance(''), false);
});

test('countWords handles empty and multi-word strings', () => {
  assert.equal(countWords(''), 0);
  assert.equal(countWords('   '), 0);
  assert.equal(countWords('one two three'), 3);
});

test('validateEntityInput rejects missing type, bad provenance, long labels', () => {
  const bad = validateEntityInput({ label: 'TNF', provenance: 'PMID:1' });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('type')));

  const badProv = validateEntityInput({ type: 'GENE', label: 'TNF', provenance: 'nope' });
  assert.equal(badProv.ok, false);

  const longLabel = validateEntityInput({
    type: 'GENE',
    label: 'a b c d e f',
    provenance: 'PMID:1',
  });
  assert.equal(longLabel.ok, false);

  const paperBad = validateEntityInput({ type: 'PAPER', label: 'Some paper', provenance: 'PMID:1' });
  assert.equal(paperBad.ok, false);

  const good = validateEntityInput({ type: 'GENE', label: 'TNF', id: 'HGNC:11892', provenance: 'PMID:1' });
  assert.equal(good.ok, true);
});

test('validateRelationInput enforces predicate set and provenance', () => {
  const badPredicate = validateRelationInput({
    predicate: 'LOVES',
    subject: 'TNF',
    object: 'IL6',
    provenance: 'PMID:1',
  });
  assert.equal(badPredicate.ok, false);

  const badProv = validateRelationInput({
    predicate: 'ACTIVATES',
    subject: 'TNF',
    object: 'IL6',
    provenance: 'x',
  });
  assert.equal(badProv.ok, false);

  const good = validateRelationInput({
    predicate: 'ACTIVATES',
    subject: 'TNF',
    object: 'IL6',
    provenance: 'PMID:1',
  });
  assert.equal(good.ok, true);
});

test('graph deduplicates by canonical CURIE and merges observations', () => {
  const g = createEvidenceGraph();
  const first = g.addEntity({ type: 'GENE', label: 'TNF', id: 'HGNC:11892', provenance: 'PMID:1', observation: 'upregulated in colitis' });
  assert.equal(first.ok, true);
  assert.equal(first.merged, false);

  const second = g.addEntity({ type: 'GENE', label: 'Tumor Necrosis Factor', id: 'HGNC:11892', provenance: 'PMID:2', observation: 'drives inflammation' });
  assert.equal(second.ok, true);
  assert.equal(second.merged, true);
  assert.equal(second.key, first.key);

  const stats = g.stats();
  assert.equal(stats.nodeCount, 1);
  assert.equal(stats.cycleNewEntities, 1);
  assert.equal(stats.cycleMergedEntities, 1);

  const node = g.retrieve({ label: 'tnf' }).nodes[0];
  assert.equal(node.observations.length, 2);
  assert.deepEqual(node.provenance.sort(), ['PMID:1', 'PMID:2']);
});

test('graph deduplicates by normalized label when no CURIE present', () => {
  const g = createEvidenceGraph();
  const a = g.addEntity({ type: 'DRUG', label: 'Mexiletine', provenance: 'PMID:10' });
  const b = g.addEntity({ type: 'DRUG', label: '  mexiletine ', provenance: 'PMID:11' });
  assert.equal(a.ok, true);
  assert.equal(b.merged, true);
  assert.equal(g.stats().nodeCount, 1);
});

test('stats exposes model-facing entity and relation aliases', () => {
  const g = createEvidenceGraph();
  g.addEntity({ type: 'GENE', label: 'A', provenance: 'PMID:1' });
  g.addEntity({ type: 'GENE', label: 'B', provenance: 'PMID:1' });
  g.addRelation({ predicate: 'ACTIVATES', subject: 'A', object: 'B', provenance: 'PMID:1' });
  const stats = g.stats();
  assert.equal(stats.entities, stats.nodeCount);
  assert.equal(stats.relations, stats.relationCount);
});

test('graph rejects relations with unknown endpoints', () => {
  const g = createEvidenceGraph();
  g.addEntity({ type: 'GENE', label: 'TNF', provenance: 'PMID:1' });
  const res = g.addRelation({ predicate: 'ACTIVATES', subject: 'TNF', object: 'IL6', provenance: 'PMID:1' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unknown-object');
});

test('graph records conflicting relations with conflict_group', () => {
  const g = createEvidenceGraph();
  g.addEntity({ type: 'GENE', label: 'TNF', provenance: 'PMID:1' });
  g.addEntity({ type: 'GENE', label: 'IL6', provenance: 'PMID:1' });
  const r1 = g.addRelation({ predicate: 'ACTIVATES', subject: 'TNF', object: 'IL6', provenance: 'PMID:1', conflictGroup: 'c1' });
  const r2 = g.addRelation({ predicate: 'INHIBITS', subject: 'TNF', object: 'IL6', provenance: 'PMID:2', conflictGroup: 'c1' });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(g.stats().relationCount, 2);
  const rels = g.retrieve({ predicate: 'INHIBITS' }).relations;
  assert.equal(rels.length, 1);
  assert.equal(rels[0].conflictGroup, 'c1');
});

test('graph enforces per-cycle new entity limit', () => {
  const g = createEvidenceGraph({ maxNewEntities: 2 });
  assert.equal(g.addEntity({ type: 'GENE', label: 'A', provenance: 'PMID:1' }).ok, true);
  assert.equal(g.addEntity({ type: 'GENE', label: 'B', provenance: 'PMID:1' }).ok, true);
  const third = g.addEntity({ type: 'GENE', label: 'C', provenance: 'PMID:1' });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'merge-cycle-entity-limit');
  g.resetCycle();
  assert.equal(g.addEntity({ type: 'GENE', label: 'C', provenance: 'PMID:1' }).ok, true);
});

test('graph enforces per-cycle new relation limit', () => {
  const g = createEvidenceGraph({ maxNewRelations: 1 });
  g.addEntity({ type: 'GENE', label: 'A', provenance: 'PMID:1' });
  g.addEntity({ type: 'GENE', label: 'B', provenance: 'PMID:1' });
  assert.equal(g.addRelation({ predicate: 'ACTIVATES', subject: 'A', object: 'B', provenance: 'PMID:1' }).ok, true);
  const second = g.addRelation({ predicate: 'INHIBITS', subject: 'A', object: 'B', provenance: 'PMID:2' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'merge-cycle-relation-limit');
});

test('graph deduplicates identical relations', () => {
  const g = createEvidenceGraph();
  g.addEntity({ type: 'GENE', label: 'A', provenance: 'PMID:1' });
  g.addEntity({ type: 'GENE', label: 'B', provenance: 'PMID:1' });
  const r1 = g.addRelation({ predicate: 'ACTIVATES', subject: 'A', object: 'B', provenance: 'PMID:1' });
  const r2 = g.addRelation({ predicate: 'ACTIVATES', subject: 'A', object: 'B', provenance: 'PMID:1' });
  assert.equal(r1.merged, false);
  assert.equal(r2.merged, true);
  assert.equal(g.stats().relationCount, 1);
});

test('renderSummary reports empty graph and populated graph', () => {
  const g = createEvidenceGraph();
  assert.match(g.renderSummary(), /empty/);
  g.addEntity({ type: 'GENE', label: 'TNF', id: 'HGNC:11892', provenance: 'PMID:1', observation: 'up in colitis' });
  g.addEntity({ type: 'GENE', label: 'IL6', provenance: 'PMID:1' });
  g.addRelation({ predicate: 'ACTIVATES', subject: 'TNF', object: 'IL6', provenance: 'PMID:1' });
  const summary = g.renderSummary();
  assert.match(summary, /2 entities, 1 relations/);
  assert.match(summary, /TNF -ACTIVATES-> IL6/);
});

test('apply registers prefixed service and prompt context', () => {
  const provided = {};
  const contexts = [];
  const fakeCtx = {
    provide: (key, value) => { provided[key] = value; },
    systemPrompt: {
      context: (spec) => { contexts.push(spec); },
    },
  };
  const service = apply(fakeCtx, {});
  assert.ok(provided.deepevidenceEvidenceGraph);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'deepevidence-evidence-graph');
  assert.equal(typeof contexts[0].text, 'function');
  assert.match(contexts[0].text(), /Evidence graph is empty/);
  service.addEntity({ type: 'GENE', label: 'TNF', provenance: 'PMID:1' });
  assert.match(contexts[0].text(), /TNF/);
});

function resolveService(ctx) {
  if (!ctx) return undefined;
  if (typeof ctx.reflect?.get === 'function') {
    try {
      const viaReflect = ctx.reflect.get('deepevidenceEvidenceGraph');
      if (viaReflect) return viaReflect;
    } catch {
      // ignore: a non-Cordis host may not implement reflect.get
    }
  }
  if (typeof ctx.get === 'function') {
    try {
      const viaGet = ctx.get('deepevidenceEvidenceGraph');
      if (viaGet) return viaGet;
    } catch {
      // ignore: ctx.get may throw for services that are not provided
    }
  }
  return ctx.deepevidenceEvidenceGraph;
}

// 真实 DSH Profile 运行时检查：直接使用传入 ctx，不构造 mock，也不重复 apply。
// 安装探针只传 (ctx, assert, {})，因此 role 缺失时跳过角色断言。
export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx, 'runtimeCheck requires a real DSH ctx');
  if (meta && meta.role !== undefined) {
    assert.equal(meta.role, 'contextMemory', 'entry role must be contextMemory');
  }

  const service = resolveService(ctx);
  assert.ok(service, 'deepevidenceEvidenceGraph service must be provided by the plugin');
  for (const method of ['addEntity', 'addEntities', 'addRelation', 'addRelations', 'retrieve', 'stats', 'resetCycle', 'renderSummary']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be callable');
  }

  const before = service.stats();
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
  const label = 'RuntimeCheckGene' + suffix;
  const id = 'HGNC:RC' + suffix;
  const addRes = service.addEntity({
    type: 'GENE',
    label,
    id,
    provenance: 'PMID:999999',
    observation: 'runtime check observation',
  });
  assert.equal(addRes.ok, true, 'runtime check entity must be accepted: ' + JSON.stringify(addRes));
  const after = service.stats();
  assert.equal(after.nodeCount, before.nodeCount + 1);

  const dup = service.addEntity({
    type: 'GENE',
    label: 'runtimecheckgene' + suffix.toLowerCase(),
    id,
    provenance: 'PMID:999998',
  });
  assert.equal(dup.merged, true);
  assert.equal(service.stats().nodeCount, after.nodeCount);

  const bad = service.addEntity({ type: 'GENE', label: 'NoProv' + suffix });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'invalid-entity');
  assert.ok(Array.isArray(bad.errors) && bad.errors.length > 0);

  const assembled = await ctx.systemPrompt.assemble({});
  const context = (assembled.contexts || []).find(
    (entry) => entry && entry.name === 'deepevidence-evidence-graph',
  );
  assert.ok(context, 'prompt context deepevidence-evidence-graph must be registered');
  assert.equal(typeof context.text, 'string');
  assert.match(context.text, /Evidence graph memory protocol/);
  assert.match(context.text, /Query the graph before adding/);
  assert.match(context.text, new RegExp(label));
  assert.match(context.text, /Evidence graph: \d+ entities, \d+ relations\./);
  const sectionText = [
    ...(assembled.contexts || []).map((entry) => (typeof entry.text === 'string' ? entry.text : '')),
    ...(assembled.sections || []).map((entry) => (typeof entry.text === 'string' ? entry.text : '')),
  ].join('\n');
  assert.match(sectionText, /Evidence graph/);
}

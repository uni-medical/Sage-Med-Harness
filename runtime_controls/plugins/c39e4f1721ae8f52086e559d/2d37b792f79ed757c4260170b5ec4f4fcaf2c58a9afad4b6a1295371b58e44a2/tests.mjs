// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  retrieve,
  writebackTypes,
  filterWriteback,
  applyLifecycle,
  summarize,
  makeMemory,
} from './index.mjs';

const PAPER_SHA = '6ab33ad87da5833b1cda5e20ecfd9519c731f32c52e124d73dd377a46ba0172e';

function mem(over) {
  return {
    id: over.id,
    type: over.type,
    routingCategory: over.routingCategory || 'planning',
    scope: over.scope || 'task',
    taskFamily: over.taskFamily,
    datasetSignature: over.datasetSignature,
    schemaTags: over.schemaTags,
    riskTags: over.riskTags,
    operationTags: over.operationTags,
    confidence: over.confidence,
    outcome: over.outcome,
    content: over.content,
  };
}

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('safeguard requires risk tag overlap', () => {
  const memories = [
    mem({ id: 's1', type: 'safeguard', riskTags: ['target_leakage'], confidence: 0.9 }),
    mem({ id: 's2', type: 'safeguard', riskTags: ['missingness'], confidence: 0.9 }),
  ];
  const out = retrieve(memories, { riskTags: ['target_leakage'] });
  assert.deepEqual(out.map((m) => m.id), ['s1']);
});

test('dataset_anchor requires exact dataset match', () => {
  const memories = [
    mem({ id: 'd1', type: 'dataset_anchor', datasetSignature: 'mimic-iv-demo', confidence: 0.5 }),
    mem({ id: 'd2', type: 'dataset_anchor', datasetSignature: 'tjh', confidence: 0.9 }),
  ];
  const out = retrieve(memories, { datasetSignature: 'mimic-iv-demo' });
  assert.deepEqual(out.map((m) => m.id), ['d1']);
});

test('workflow requires task family match', () => {
  const memories = [
    mem({ id: 'w1', type: 'workflow', taskFamily: 'predictive_modeling', confidence: 0.4 }),
    mem({ id: 'w2', type: 'workflow', taskFamily: 'phenotyping', confidence: 0.9 }),
  ];
  const out = retrieve(memories, { taskFamily: 'predictive_modeling' });
  assert.deepEqual(out.map((m) => m.id), ['w1']);
});

test('code_snippet requires schema or operation overlap', () => {
  const memories = [
    mem({ id: 'c1', type: 'code_snippet', schemaTags: ['patient_id'], confidence: 0.3 }),
    mem({ id: 'c2', type: 'code_snippet', schemaTags: ['lab_time'], confidence: 0.9 }),
  ];
  const out = retrieve(memories, { schemaTags: ['patient_id'] });
  assert.deepEqual(out.map((m) => m.id), ['c1']);
});

test('conflict set keeps only highest scoring memory', () => {
  const memories = [
    mem({ id: 'a', type: 'workflow', taskFamily: 'predictive_modeling', routingCategory: 'split', scope: 'task', confidence: 0.2 }),
    mem({ id: 'b', type: 'workflow', taskFamily: 'predictive_modeling', routingCategory: 'split', scope: 'task', confidence: 0.9 }),
    mem({ id: 'c', type: 'workflow', taskFamily: 'predictive_modeling', routingCategory: 'impute', scope: 'task', confidence: 0.5 }),
  ];
  const out = retrieve(memories, { taskFamily: 'predictive_modeling' });
  const ids = out.map((m) => m.id).sort();
  assert.deepEqual(ids, ['b', 'c']);
});

test('global and per-type budgets are enforced', () => {
  const memories = [];
  for (let i = 0; i < 5; i += 1) {
    memories.push(mem({ id: `w${i}`, type: 'workflow', taskFamily: 'tf', routingCategory: `r${i}`, scope: 'task', confidence: 0.5 }));
  }
  for (let i = 0; i < 5; i += 1) {
    memories.push(mem({ id: `s${i}`, type: 'safeguard', riskTags: ['leak'], routingCategory: `r${i}`, scope: 'task', confidence: 0.5 }));
  }
  const out = retrieve(memories, { taskFamily: 'tf', riskTags: ['leak'] }, { budget: { K: 4, Ktype: 2 } });
  assert.equal(out.length, 4);
  const byType = out.reduce((acc, m) => {
    acc[m.type] = (acc[m.type] || 0) + 1;
    return acc;
  }, {});
  assert.equal(byType.workflow, 2);
  assert.equal(byType.safeguard, 2);
});

test('retired memories are excluded', () => {
  const memories = [
    { ...mem({ id: 'x', type: 'safeguard', riskTags: ['leak'], confidence: 0.9 }), retired: true },
  ];
  const out = retrieve(memories, { riskTags: ['leak'] });
  assert.equal(out.length, 0);
});

test('writebackTypes maps outcome to permitted types', () => {
  assert.deepEqual(writebackTypes('success').sort(), ['code_snippet', 'dataset_anchor', 'workflow']);
  assert.deepEqual(writebackTypes('failed'), ['safeguard']);
  assert.deepEqual(writebackTypes('recovered').sort(), ['code_snippet', 'safeguard', 'workflow']);
  assert.throws(() => writebackTypes('unknown'), /unknown outcome/);
});

test('filterWriteback rejects types not permitted for outcome', () => {
  const candidates = [
    mem({ id: 'w', type: 'workflow', taskFamily: 'tf' }),
    mem({ id: 's', type: 'safeguard', riskTags: ['leak'] }),
  ];
  const failed = filterWriteback(candidates, 'failed');
  assert.deepEqual(failed.accepted.map((m) => m.id), ['s']);
  assert.equal(failed.rejected.length, 1);
  assert.equal(failed.rejected[0].reason, 'type-not-permitted-for-outcome');
});

test('applyLifecycle retires, updates confidence, then appends', () => {
  const memories = [
    mem({ id: 'keep', type: 'safeguard', riskTags: ['leak'], confidence: 0.5 }),
    mem({ id: 'drop', type: 'safeguard', riskTags: ['leak'], confidence: 0.5 }),
  ];
  const result = applyLifecycle(memories, {
    retire: ['drop'],
    confidence: { keep: 0.3 },
    add: [mem({ id: 'new', type: 'workflow', taskFamily: 'tf', confidence: 0.7 })],
  });
  assert.deepEqual(result.retired, ['drop']);
  assert.deepEqual(result.appended, ['new']);
  const ids = result.memories.map((m) => m.id).sort();
  assert.deepEqual(ids, ['keep', 'new']);
  const keep = result.memories.find((m) => m.id === 'keep');
  assert.ok(Math.abs(keep.confidence - 0.8) < 1e-9);
});

test('applyLifecycle clamps confidence to [0,1]', () => {
  const memories = [mem({ id: 'a', type: 'safeguard', riskTags: ['leak'], confidence: 0.9 })];
  const result = applyLifecycle(memories, { confidence: { a: 0.5 } });
  assert.equal(result.memories[0].confidence, 1);
});

test('summarize counts active memories by type', () => {
  const memories = [
    mem({ id: 'a', type: 'safeguard', riskTags: ['leak'] }),
    mem({ id: 'b', type: 'workflow', taskFamily: 'tf' }),
    { ...mem({ id: 'c', type: 'workflow', taskFamily: 'tf' }), retired: true },
  ];
  const s = summarize(memories);
  assert.equal(s.total, 3);
  assert.equal(s.active, 2);
  assert.equal(s.counts.safeguard, 1);
  assert.equal(s.counts.workflow, 1);
});

test('invalid memory records are dropped', () => {
  const out = retrieve([{ id: 'bad', type: 'nope' }, null, 42], { riskTags: ['leak'] });
  assert.equal(out.length, 0);
});

test('makeMemory normalizes and rejects invalid type', () => {
  const ok = makeMemory({ id: 'm1', type: 'safeguard', routingCategory: 'r', scope: 's', riskTags: ['leak'], confidence: 2 });
  assert.equal(ok.confidence, 1);
  const bad = makeMemory({ id: 'm2', type: 'unknown', routingCategory: 'r', scope: 's' });
  assert.equal(bad, null);
});

test('apply registers prefixed prompt section and context', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(s) { sections.push(s); },
      context(c) { contexts.push(c); },
    },
    provide(k, v) { provided[k] = v; },
  };
  const service = apply(fakeCtx, {
    memories: [mem({ id: 's1', type: 'safeguard', riskTags: ['target_leakage'], confidence: 0.9, content: 'train-only preprocessing' })],
    context: { riskTags: ['target_leakage'] },
  });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'healthflow-governed-memory');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'healthflow-governed-memory-context');
  assert.ok(provided.healthflowGovernedMemory);
  const text = sections[0].text();
  assert.ok(text.includes('train-only preprocessing'));
  assert.ok(text.includes('safeguard'));
  service.setContext({ riskTags: ['missingness'] });
  const text2 = sections[0].text();
  assert.ok(!text2.includes('train-only preprocessing'));
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), /requires ctx.systemPrompt/);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx && ctx.systemPrompt, 'runtimeCheck requires real ctx.systemPrompt');
  const entryId = meta && meta.entryId ? meta.entryId : 'healthflow-governed-memory';
  const service = ctx.healthflowGovernedMemory;
  assert.ok(service, `service healthflowGovernedMemory must be provided by ${entryId}`);

  service.setContext({ taskFamily: 'predictive_modeling', datasetSignature: 'mimic-iv-demo', riskTags: ['target_leakage'], schemaTags: ['patient_id'] });
  service.addMemories([
    mem({ id: 'rc-s1', type: 'safeguard', riskTags: ['target_leakage'], confidence: 0.9, content: 'RC_SAFEGUARD_MARKER train-only imputation' }),
    mem({ id: 'rc-s2', type: 'safeguard', riskTags: ['missingness'], confidence: 0.9, content: 'RC_UNRELATED_MARKER' }),
    mem({ id: 'rc-d1', type: 'dataset_anchor', datasetSignature: 'mimic-iv-demo', confidence: 0.6, content: 'RC_ANCHOR_MARKER subject_id is patient id' }),
    mem({ id: 'rc-w1', type: 'workflow', taskFamily: 'predictive_modeling', routingCategory: 'split', scope: 'task', confidence: 0.4, content: 'RC_WORKFLOW_LOW' }),
    mem({ id: 'rc-w2', type: 'workflow', taskFamily: 'predictive_modeling', routingCategory: 'split', scope: 'task', confidence: 0.8, content: 'RC_WORKFLOW_HIGH' }),
  ]);

  const retrieved = service.retrieve();
  const ids = retrieved.map((m) => m.id);
  assert.ok(ids.includes('rc-s1'), 'risk-matched safeguard must be retrieved');
  assert.ok(!ids.includes('rc-s2'), 'non-overlapping safeguard must be rejected');
  assert.ok(ids.includes('rc-d1'), 'exact dataset anchor must be retrieved');
  assert.ok(ids.includes('rc-w2'), 'higher-scoring conflict winner must be retrieved');
  assert.ok(!ids.includes('rc-w1'), 'lower-scoring conflict loser must be dropped');

  const assembled = await ctx.systemPrompt.assemble({});
  const sectionTexts = (assembled.sections || []).map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n');
  assert.ok(sectionTexts.includes('RC_SAFEGUARD_MARKER'), 'retrieved safeguard content must appear in assembled prompt');
  assert.ok(!sectionTexts.includes('RC_UNRELATED_MARKER'), 'ineligible memory must not appear in assembled prompt');

  service.setContext({ taskFamily: 'predictive_modeling', datasetSignature: 'mimic-iv-demo', riskTags: ['missingness'], schemaTags: ['patient_id'] });
  const assembled2 = await ctx.systemPrompt.assemble({});
  const sectionTexts2 = (assembled2.sections || []).map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n');
  assert.ok(sectionTexts2.includes('RC_UNRELATED_MARKER'), 'context update must be reflected in next assemble');
  assert.ok(!sectionTexts2.includes('RC_SAFEGUARD_MARKER'), 'previously eligible memory must drop out after context change');

  const wb = service.writeback([mem({ id: 'rc-wb-w', type: 'workflow', taskFamily: 'predictive_modeling' })], 'failed');
  assert.equal(wb.added.length, 0, 'failed outcome must not accept workflow writeback');
  assert.equal(wb.rejected.length, 1);

  const lifecycle = service.lifecycle({ retire: ['rc-d1'], confidence: { 'rc-s1': -0.5 } });
  assert.deepEqual(lifecycle.retired, ['rc-d1']);
  const after = service.snapshot().memories.find((m) => m.id === 'rc-s1');
  assert.ok(after.confidence < 0.9, 'confidence update must be applied');

  assert.throws(() => writebackTypes('bogus'), /unknown outcome/);
}

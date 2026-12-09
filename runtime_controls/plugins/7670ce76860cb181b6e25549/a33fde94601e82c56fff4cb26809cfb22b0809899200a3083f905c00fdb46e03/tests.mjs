// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  __internal
} from './index.mjs';

const {
  tokenize,
  scoreTokens,
  buildEntry,
  buildWorkflow,
  buildContextText,
  createKnowledgeBase
} = __internal;

const SERVICE_NAME = 'copilotj-kb-service';

test('exports expected plugin metadata', () => {
  assert.equal(name, 'copilotj-knowledge-bank');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('tokenize lowercases, strips punctuation and removes stopwords', () => {
  assert.deepEqual(tokenize('Segment the Nuclei, then Count!'), ['segment', 'nuclei', 'count']);
  assert.deepEqual(tokenize('   '), []);
  assert.deepEqual(tokenize('the and of'), []);
});

test('tokenize deduplicates repeated tokens', () => {
  assert.deepEqual(tokenize('cell cell cell count'), ['cell', 'count']);
});

test('tokenize rejects non-string input', () => {
  assert.throws(() => tokenize(42), TypeError);
  assert.throws(() => tokenize(null), TypeError);
});

test('scoreTokens returns 0 for empty overlap', () => {
  assert.equal(scoreTokens(['a'], ['b']), 0);
  assert.equal(scoreTokens([], ['b']), 0);
  assert.equal(scoreTokens(['a'], []), 0);
});

test('scoreTokens is bounded in (0,1] and monotone in coverage', () => {
  const partial = scoreTokens(['cell', 'count'], ['cell', 'count', 'extra']);
  const full = scoreTokens(['cell', 'count'], ['cell', 'count']);
  assert.ok(partial > 0 && partial <= 1);
  assert.ok(full > 0 && full <= 1);
  assert.ok(full > partial);
});

test('buildEntry normalizes fields and rejects invalid outcome', () => {
  const entry = buildEntry({
    task: 'Count nuclei',
    steps: [{ tool: 'threshold', params: { level: 0.5 } }],
    tags: ['Segmentation', 'segmentation'],
    outcome: 'SUCCESS',
    createdAt: 1000
  });
  assert.equal(entry.outcome, 'success');
  assert.deepEqual(entry.tags, ['segmentation']);
  assert.equal(entry.createdAt, 1000);
  assert.ok(Array.isArray(entry.tokens) && entry.tokens.includes('nuclei'));
  assert.throws(() => buildEntry({ task: 'x', outcome: 'maybe' }), TypeError);
  assert.throws(() => buildEntry({ task: '', outcome: 'success' }), TypeError);
});

test('buildEntry rejects non-primitive params', () => {
  assert.throws(() => buildEntry({
    task: 'x',
    steps: [{ tool: 't', params: { nested: { a: 1 } } }],
    outcome: 'success'
  }), TypeError);
});

test('step serialization keeps the supplied shape and parameters', () => {
  const entry = buildEntry({
    task: 'Threshold and count',
    steps: [{ tool: 'threshold', params: { level: 0.5 } }, { tool: 'analyze-particles' }],
    outcome: 'success'
  });
  assert.deepEqual(entry.steps, [
    { tool: 'threshold', params: { level: 0.5 } },
    { tool: 'analyze-particles' }
  ]);
});

test('buildWorkflow requires at least one step', () => {
  assert.throws(() => buildWorkflow({ name: 'wf', steps: [] }), TypeError);
  const wf = buildWorkflow({ name: 'wf', steps: [{ tool: 'a' }], createdAt: 5 });
  assert.equal(wf.name, 'wf');
  assert.equal(wf.steps.length, 1);
  assert.equal(wf.createdAt, 5);
});

test('buildContextText returns empty string when nothing matches', () => {
  assert.equal(buildContextText([], []), '');
});

test('buildContextText includes experience and workflow sections', () => {
  const entry = buildEntry({ task: 'Count nuclei', steps: [{ tool: 'threshold' }], outcome: 'success', createdAt: 1 });
  const wf = buildWorkflow({ name: 'Nuclei pipeline', steps: [{ tool: 'threshold' }], createdAt: 2 });
  const text = buildContextText([entry], [wf]);
  assert.ok(text.includes('Count nuclei'));
  assert.ok(text.includes('Nuclei pipeline'));
  assert.ok(text.includes('threshold'));
});

test('knowledge base records and retrieves by lexical relevance', () => {
  const kb = createKnowledgeBase();
  kb.recordExperience({ task: 'Count nuclei in fluorescence image', steps: [{ tool: 'threshold' }], outcome: 'success', createdAt: 1 });
  kb.recordExperience({ task: 'Measure gel electrophoresis lanes', steps: [{ tool: 'profile' }], outcome: 'success', createdAt: 2 });
  const hits = kb.searchExperiences('nuclei count', 5);
  assert.equal(hits.length, 1);
  assert.ok(hits[0].task.includes('nuclei'));
  assert.ok(hits[0].score > 0);
  assert.deepEqual(hits[0].steps, [{ tool: 'threshold' }]);
});

test('knowledge base returns empty for empty query', () => {
  const kb = createKnowledgeBase();
  kb.recordExperience({ task: 'Count nuclei', steps: [], outcome: 'success' });
  assert.deepEqual(kb.searchExperiences('', 5), []);
  assert.deepEqual(kb.searchExperiences('nuclei', 0), []);
});

test('knowledge base enforces capacity limits', () => {
  const kb = createKnowledgeBase({ maxEntries: 2, maxWorkflows: 1 });
  kb.recordExperience({ task: 'a', steps: [], outcome: 'success', createdAt: 1 });
  kb.recordExperience({ task: 'b', steps: [], outcome: 'success', createdAt: 2 });
  kb.recordExperience({ task: 'c', steps: [], outcome: 'success', createdAt: 3 });
  assert.equal(kb.size().experiences, 2);
  const list = kb.listExperiences();
  assert.deepEqual(list.map((e) => e.task), ['b', 'c']);
  kb.recordWorkflow({ name: 'w1', steps: [{ tool: 't' }], createdAt: 1 });
  kb.recordWorkflow({ name: 'w2', steps: [{ tool: 't' }], createdAt: 2 });
  assert.equal(kb.size().workflows, 1);
  assert.equal(kb.listWorkflows()[0].name, 'w2');
});

test('knowledge base context text follows current query', () => {
  const kb = createKnowledgeBase();
  kb.recordExperience({ task: 'Count nuclei', steps: [{ tool: 'threshold' }], outcome: 'success', createdAt: 1 });
  kb.recordExperience({ task: 'Track objects', steps: [{ tool: 'tracker' }], outcome: 'success', createdAt: 2 });
  kb.setQuery('nuclei');
  const first = kb.buildContextText(5);
  assert.ok(first.includes('Count nuclei'));
  assert.ok(!first.includes('Track objects'));
  kb.setQuery('tracker');
  const second = kb.buildContextText(5);
  assert.ok(second.includes('Track objects'));
  assert.ok(!second.includes('Count nuclei'));
});

test('knowledge base getters return null for unknown ids', () => {
  const kb = createKnowledgeBase();
  assert.equal(kb.getExperience('missing'), null);
  assert.equal(kb.getWorkflow('missing'), null);
});

function fakeContext() {
  const provided = new Map();
  const contexts = [];
  return {
    ctx: {
      provide: (key, value) => provided.set(key, value),
      reflect: { get: (key) => provided.get(key) },
      systemPrompt: {
        context: (spec) => contexts.push(spec)
      }
    },
    provided,
    contexts
  };
}

test('apply registers a prefixed service and dynamic prompt context', () => {
  const { ctx, provided, contexts } = fakeContext();
  const service = apply(ctx, {});
  assert.ok(provided.has(SERVICE_NAME));
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'copilotj-kb-retrieved-experience');
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(contexts[0].text(), '');
  service.recordExperience({ task: 'Count nuclei', steps: [{ tool: 'threshold' }], outcome: 'success', createdAt: 1 });
  service.setQuery('nuclei');
  const rendered = contexts[0].text();
  assert.ok(rendered.includes('Count nuclei'));
});

test('apply is idempotent on a ctx that already serves the knowledge bank', () => {
  const { ctx, provided, contexts } = fakeContext();
  const first = apply(ctx, { maxEntries: 10 });
  const second = apply(ctx, { maxEntries: 1 });
  assert.equal(second, first, 'a repeated apply must reuse the published service');
  assert.equal(contexts.length, 1, 'the dynamic prompt context must be registered once');
  assert.equal(provided.size, 1);
});

test('apply rejects invalid config', () => {
  assert.throws(() => apply({}, []), TypeError);
  assert.throws(() => apply({}, { maxEntries: -1 }), TypeError);
});

/**
 * Native contract check. The host has already loaded this plugin, so the check
 * must use the service published on ctx instead of calling apply again.
 */
export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx must be provided by the host');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'host must expose ctx.reflect.get');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function', 'host must expose systemPrompt.context');
  assert.ok(typeof ctx.systemPrompt.assemble === 'function', 'host must expose systemPrompt.assemble');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', 'the host must have applied the plugin and published its service');
  assert.equal(typeof service.recordExperience, 'function', 'published service must expose recordExperience');
  assert.equal(typeof service.buildContextText, 'function', 'published service must expose buildContextText');

  const task = 'Segment mitochondria from volume electron microscopy';
  const unrelated = 'Quantify colony forming units on agar plates';

  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(baseline && Array.isArray(baseline.contexts), 'assemble must return contexts array');
  const baselineText = baseline.contexts.map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n');
  assert.ok(!baselineText.includes(task), 'baseline must not contain injected experience');

  const recorded = service.recordExperience({
    task,
    steps: [{ tool: 'threshold', params: { level: 0.5 } }, { tool: 'analyze-particles' }],
    tags: ['segmentation'],
    outcome: 'success',
    notes: 'validated on representative instance'
  });
  assert.ok(recorded && typeof recorded.id === 'string' && recorded.id.length > 0, 'recordExperience must return an id');
  assert.deepEqual(recorded.steps, [
    { tool: 'threshold', params: { level: 0.5 } },
    { tool: 'analyze-particles' }
  ], 'structured tool sequence must be preserved');

  const workflow = service.recordWorkflow({
    name: 'Mitochondria segmentation pipeline',
    description: 'threshold then analyze particles',
    steps: [{ tool: 'threshold', params: { level: 0.5 } }, { tool: 'analyze-particles' }],
    tags: ['segmentation']
  });
  assert.ok(workflow && typeof workflow.id === 'string', 'recordWorkflow must return an id');
  assert.deepEqual(service.getWorkflow(workflow.id).steps, workflow.steps, 'workflow steps must round-trip');

  service.setQuery('mitochondria volume electron microscopy');
  const after = await ctx.systemPrompt.assemble({});
  const afterText = after.contexts.map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n');
  assert.ok(afterText.includes(task), 'assembled prompt must include the recorded experience');
  assert.ok(afterText.includes('Mitochondria segmentation pipeline'), 'assembled prompt must include the recorded workflow');
  assert.ok(afterText.includes('threshold'), 'assembled prompt must include step details');

  service.setQuery('agar colony forming units');
  const unrelatedAssembly = await ctx.systemPrompt.assemble({});
  const unrelatedText = unrelatedAssembly.contexts.map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n');
  assert.ok(!unrelatedText.includes(task), 'unrelated query must not surface the mitochondria experience');
  assert.ok(service.searchExperiences('agar colony forming units').every((hit) => hit.task !== task), 'retrieval must exclude non-overlapping records');

  assert.throws(() => service.recordExperience({ task: '', outcome: 'success' }), TypeError, 'empty task must be rejected');
  assert.throws(() => service.recordExperience({ task: 'x', outcome: 'maybe' }), TypeError, 'invalid outcome must be rejected');
  assert.throws(
    () => service.recordExperience({ task: 'x', outcome: 'success', steps: [{ tool: 't', params: { nested: { a: 1 } } }] }),
    TypeError,
    'non-primitive parameters must be rejected'
  );
  assert.throws(() => service.recordWorkflow({ name: 'empty', steps: [] }), TypeError, 'empty workflow must be rejected');
  assert.throws(() => service.searchExperiences('nuclei', -1), TypeError, 'negative limit must be rejected');
  assert.deepEqual(service.searchExperiences('nuclei', 0), [], 'zero limit must return no records');

  const missing = service.getExperience('does-not-exist');
  assert.equal(missing, null, 'unknown id must return null');
}
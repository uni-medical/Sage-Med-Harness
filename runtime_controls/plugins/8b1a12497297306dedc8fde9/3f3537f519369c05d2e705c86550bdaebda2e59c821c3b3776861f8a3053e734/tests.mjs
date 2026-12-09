// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  tokenize,
  similarity,
  ShortTermMemory,
  LongTermMemory,
  renderMemoryContext,
} from './index.mjs';

test('plugin exports name and inject', () => {
  assert.equal(name, 'biolab-hierarchical-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('tokenize lowercases, splits and drops stopwords', () => {
  assert.deepEqual(tokenize('The PD-1 receptor is a target'), ['pd', '1', 'receptor', 'target']);
});

test('tokenize rejects empty input', () => {
  assert.throws(() => tokenize(''), TypeError);
  assert.throws(() => tokenize('   '), TypeError);
  assert.throws(() => tokenize(42), TypeError);
});

test('similarity is 1 for identical token sets and 0 for disjoint', () => {
  assert.equal(similarity('alpha beta', 'beta alpha'), 1);
  assert.equal(similarity('alpha beta', 'gamma delta'), 0);
});

test('similarity is symmetric and bounded', () => {
  const a = 'macrophage target discovery';
  const b = 'target discovery macrophage';
  const s1 = similarity(a, b);
  const s2 = similarity(b, a);
  assert.equal(s1, s2);
  assert.ok(s1 >= 0 && s1 <= 1);
});

test('STM evicts oldest records beyond capacity', () => {
  const stm = new ShortTermMemory(2);
  stm.push({ sourceAgent: 'planner', artifactType: 'plan', content: 'first', timestamp: 1 });
  stm.push({ sourceAgent: 'reasoner', artifactType: 'note', content: 'second', timestamp: 2 });
  stm.push({ sourceAgent: 'critic', artifactType: 'review', content: 'third', timestamp: 3 });
  assert.equal(stm.size(), 2);
  assert.equal(stm.evicted, 1);
  const contents = stm.snapshot().map((r) => r.content);
  assert.deepEqual(contents, ['second', 'third']);
});

test('STM rejects invalid records', () => {
  const stm = new ShortTermMemory(2);
  assert.throws(() => stm.push({ sourceAgent: '', artifactType: 'x', content: 'y' }), TypeError);
  assert.throws(() => stm.push({ sourceAgent: 'a', artifactType: '', content: 'y' }), TypeError);
  assert.throws(() => stm.push({ sourceAgent: 'a', artifactType: 'x', content: '' }), TypeError);
  assert.throws(() => stm.push({ sourceAgent: 'a', artifactType: 'x', content: 'y', timestamp: 'now' }), TypeError);
});

test('STM summarize groups by artifact type and separates decisions', () => {
  const stm = new ShortTermMemory(8);
  stm.push({ sourceAgent: 'planner', artifactType: 'plan', content: 'plan v1', timestamp: 1 });
  stm.push({ sourceAgent: 'planner', artifactType: 'plan', content: 'plan v2', timestamp: 2 });
  stm.push({ sourceAgent: 'critic', artifactType: 'decision', content: 'accept plan v2', timestamp: 3 });
  const summary = stm.summarize();
  assert.equal(summary.recordCount, 3);
  assert.deepEqual(summary.agents, ['critic', 'planner']);
  assert.deepEqual(summary.decisions, ['accept plan v2']);
  assert.deepEqual(summary.facts, [{ artifactType: 'plan', content: 'plan v2' }]);
});

test('STM summarize inlines only the newest facts within the prompt budget', () => {
  const stm = new ShortTermMemory(20);
  for (let i = 1; i <= 20; i += 1) {
    stm.push({ sourceAgent: 'planner', artifactType: `slot-${i}`, content: `fact ${i}`, timestamp: i });
  }
  const summary = stm.summarize();
  assert.equal(summary.recordCount, 20);
  assert.equal(summary.facts.length, 12);
  assert.equal(summary.facts[0].content, 'fact 9');
  assert.equal(summary.facts[11].content, 'fact 20');
});

test('LTM consolidate ADDs novel content', () => {
  const ltm = new LongTermMemory({ topK: 3, updateThreshold: 0.6, deleteThreshold: 0.9 });
  const record = ltm.consolidate({ content: 'PD-1 blockade enhances T cell activity' });
  assert.equal(record.operation, 'ADD');
  assert.equal(record.pre, null);
  assert.ok(record.post);
  assert.equal(ltm.facts.length, 1);
});

test('LTM consolidate UPDATEs near-duplicate content', () => {
  const ltm = new LongTermMemory({ topK: 3, updateThreshold: 0.5, deleteThreshold: 0.99 });
  ltm.consolidate({ content: 'PD-1 blockade enhances T cell activity' });
  const record = ltm.consolidate({ content: 'PD-1 blockade enhances T cell activity strongly' });
  assert.equal(record.operation, 'UPDATE');
  assert.ok(record.pre);
  assert.ok(record.post);
  assert.equal(record.post.revisions, 1);
  assert.equal(ltm.facts.length, 1);
});

test('LTM consolidate DELETEs exact duplicates', () => {
  const ltm = new LongTermMemory({ topK: 3, updateThreshold: 0.5, deleteThreshold: 0.9 });
  ltm.consolidate({ content: 'PD-1 blockade enhances T cell activity' });
  const record = ltm.consolidate({ content: 'PD-1 blockade enhances T cell activity' });
  assert.equal(record.operation, 'DELETE');
  assert.ok(record.pre);
  assert.equal(record.post, null);
  assert.equal(ltm.facts.length, 0);
});

test('LTM consolidate NOOPs when the best neighbour shares only a stray token', () => {
  const ltm = new LongTermMemory();
  assert.equal(ltm.minNeighbourScore, 0.1);
  ltm.consolidate({ content: 'alpha beta gamma' });
  // 1 of 12 tokens shared -> at or below the relevance floor, so the overlap is noise.
  const record = ltm.consolidate({ content: 'alpha zeta eta theta iota kappa lambda mu nu xi' });
  assert.equal(record.operation, 'NOOP');
  assert.equal(record.pre, null);
  assert.equal(record.post, null);
  assert.equal(ltm.facts.length, 1);
  assert.ok(record.rationale.includes('relevance floor'));
});

test('LTM consolidate ADDs related candidates above the relevance floor', () => {
  const ltm = new LongTermMemory();
  ltm.consolidate({ content: 'macrophage target discovery' });
  // One shared token out of five is above the floor: related but distinct knowledge.
  const record = ltm.consolidate({ content: 'macrophage activation marker' });
  assert.equal(record.operation, 'ADD');
  assert.equal(ltm.facts.length, 2);
  assert.equal(ltm.retrieve('macrophage', 2).length, 2);
});

test('LTM consolidate respects configured thresholds', () => {
  const strict = new LongTermMemory({ topK: 3, updateThreshold: 0.9, deleteThreshold: 0.95 });
  strict.consolidate({ content: 'alpha beta gamma' });
  // 3 of 5 tokens shared -> above the floor but below this stricter 0.9 threshold.
  const added = strict.consolidate({ content: 'alpha beta gamma delta epsilon' });
  assert.equal(added.operation, 'ADD');
  assert.equal(strict.facts.length, 2);

  const loose = new LongTermMemory({ topK: 3, updateThreshold: 0.5, deleteThreshold: 0.95 });
  loose.consolidate({ content: 'alpha beta gamma' });
  assert.equal(loose.consolidate({ content: 'alpha beta gamma delta epsilon' }).operation, 'UPDATE');
});

test('LTM audit records contain pre/post states and rationale', () => {
  const ltm = new LongTermMemory({ topK: 3, updateThreshold: 0.5, deleteThreshold: 0.99 });
  ltm.consolidate({ content: 'alpha beta gamma' });
  ltm.consolidate({ content: 'alpha beta gamma delta' });
  const log = ltm.auditLog();
  assert.equal(log.length, 2);
  assert.equal(log[0].operation, 'ADD');
  assert.equal(log[1].operation, 'UPDATE');
  assert.ok(typeof log[1].rationale === 'string' && log[1].rationale.length > 0);
  assert.ok(log[1].pre && log[1].post);
});

test('LTM retrieve returns top-k sorted by score', () => {
  const ltm = new LongTermMemory({ topK: 2, updateThreshold: 0.99, deleteThreshold: 0.99 });
  ltm.consolidate({ content: 'macrophage target discovery' });
  ltm.consolidate({ content: 'T cell exhaustion pathway' });
  ltm.consolidate({ content: 'macrophage activation marker' });
  const hits = ltm.retrieve('macrophage', 2);
  assert.equal(hits.length, 2);
  assert.ok(hits[0].score >= hits[1].score);
  assert.ok(hits[0].content.includes('macrophage'));
});

test('LTM profile store is keyed by user id', () => {
  const ltm = new LongTermMemory();
  ltm.setProfile('u1', 'project', 'antibody-design');
  ltm.setProfile('u2', 'project', 'target-mining');
  assert.equal(ltm.getProfile('u1', 'project'), 'antibody-design');
  assert.equal(ltm.getProfile('u2', 'project'), 'target-mining');
  assert.equal(ltm.getProfile('u3', 'project'), undefined);
  assert.deepEqual(ltm.listProfile('u1'), { project: 'antibody-design' });
});

test('LTM feedback adjusts retrieval weight and tool confidence', () => {
  const ltm = new LongTermMemory();
  const before = ltm.getRetrievalWeight();
  ltm.ingestFeedback({ userId: 'u1', kind: 'retrieval', target: 'doc-search', score: 1 });
  assert.ok(ltm.getRetrievalWeight() > before);
  const toolBefore = ltm.getToolConfidence('xTrimoAntibody');
  ltm.ingestFeedback({ userId: 'u1', kind: 'tool', target: 'xTrimoAntibody', score: 1 });
  assert.ok(ltm.getToolConfidence('xTrimoAntibody') > toolBefore);
});

test('LTM feedback rejects invalid payloads', () => {
  const ltm = new LongTermMemory();
  assert.throws(() => ltm.ingestFeedback({ userId: 'u1', kind: 'other', target: 'x', score: 0.5 }), TypeError);
  assert.throws(() => ltm.ingestFeedback({ userId: 'u1', kind: 'tool', target: 'x', score: 2 }), TypeError);
  assert.throws(() => ltm.ingestFeedback({ userId: '', kind: 'tool', target: 'x', score: 0.5 }), TypeError);
});

test('LTM constructor rejects invalid thresholds', () => {
  assert.throws(() => new LongTermMemory({ topK: 0 }), TypeError);
  assert.throws(() => new LongTermMemory({ updateThreshold: 1.5 }), TypeError);
  assert.throws(() => new LongTermMemory({ updateThreshold: 0.8, deleteThreshold: 0.5 }), RangeError);
  assert.throws(() => new LongTermMemory({ minNeighbourScore: -0.1 }), TypeError);
  assert.throws(() => new LongTermMemory({ updateThreshold: 0.6, minNeighbourScore: 0.6 }), RangeError);
});

test('renderMemoryContext includes STM, profile and facts', () => {
  const text = renderMemoryContext({
    stmSummary: { recordCount: 2, evictedCount: 0, agents: ['planner'], facts: [{ artifactType: 'plan', content: 'p' }], decisions: ['d'] },
    profile: { project: 'x' },
    facts: [{ id: '1', content: 'fact one', score: 0.5 }],
    retrievalWeight: 1.1,
    toolConfidence: new Map([['toolA', 0.7]]),
  });
  assert.ok(text.includes('STM records: 2'));
  assert.ok(text.includes('project: x'));
  assert.ok(text.includes('fact one'));
  assert.ok(text.includes('toolA: 0.700'));
});

test('apply registers a prefixed prompt section and service', () => {
  const sections = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
  const service = apply(fakeCtx, { stmCapacity: 2, topK: 2 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'biolabMemory.state');
  assert.ok(provided.has('biolabMemoryService'));
  service.record({ sourceAgent: 'planner', artifactType: 'plan', content: 'hello world' });
  const text = sections[0].text();
  assert.ok(text.includes('hello world'));
});

test('apply rejects invalid config', () => {
  const fakeCtx = { systemPrompt: { section() {} }, provide() {} };
  assert.throws(() => apply(fakeCtx, { stmCapacity: 0 }), TypeError);
  assert.throws(() => apply(fakeCtx, { topK: -1 }), TypeError);
  assert.throws(() => apply(fakeCtx, { userId: '' }), TypeError);
  assert.throws(() => apply(fakeCtx, { minNeighbourScore: 0.7 }), RangeError);
  assert.throws(() => apply(null, {}), TypeError);
});

/**
 * Behaviour check executed inside a real DSH profile.
 *
 * The host owns plugin installation, so the already-installed service instance is
 * read back from the host registry. Applying the plugin here would register the
 * service and the prompt section a second time and is therefore forbidden.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real host ctx.reflect is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real host systemPrompt is required');

  const service = ctx.reflect.get('biolabMemoryService');
  assert.ok(service && typeof service === 'object', 'host must publish biolabMemoryService; runtimeCheck must not apply the plugin');
  assert.equal(typeof service.record, 'function');
  assert.equal(typeof service.consolidate, 'function');
  assert.equal(typeof service.feedback, 'function');
  assert.ok(service.stm && typeof service.stm.snapshot === 'function', 'service must expose the real STM instance');
  assert.ok(service.ltm && typeof service.ltm.retrieve === 'function', 'service must expose the real LTM instance');
  const stm = service.stm;
  const ltm = service.ltm;

  const sectionText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(assembled && Array.isArray(assembled.sections), 'assemble must return sections');
    const sections = assembled.sections.filter((s) => s && s.name === 'biolabMemory.state');
    assert.equal(sections.length, 1, 'the memory section must be registered exactly once');
    assert.equal(typeof sections[0].text, 'string', 'section text must be a string');
    return sections[0].text;
  };

  assert.ok((await sectionText()).includes('Hierarchical agent memory'), 'baseline prompt must carry the memory section');

  // STM: annotated records are summarised into facts and decisions.
  stm.clear();
  service.record({ sourceAgent: 'planner', artifactType: 'plan', content: 'runtime selfcheck plan zz1' });
  service.record({ sourceAgent: 'critic', artifactType: 'decision', content: 'runtime selfcheck decision zz2' });
  const snapshot = stm.snapshot();
  assert.equal(stm.size(), snapshot.length, 'STM size must match snapshot length');
  const newest = snapshot[snapshot.length - 1];
  assert.equal(newest.sourceAgent, 'critic');
  assert.equal(newest.artifactType, 'decision');
  assert.equal(typeof newest.timestamp, 'number');
  const summary = service.summarize();
  assert.equal(summary.recordCount, 2);
  assert.ok(summary.agents.includes('planner') && summary.agents.includes('critic'));
  assert.ok(summary.decisions.includes('runtime selfcheck decision zz2'));

  // LTM profile + factual consolidation are visible in the real assembled prompt.
  service.setProfile('project', 'runtime-selfcheck');
  assert.equal(service.getProfile('project'), 'runtime-selfcheck');
  const addRecord = service.consolidate({ content: 'runtime selfcheck memory fact zz3' });
  assert.equal(addRecord.operation, 'ADD');
  assert.equal(addRecord.pre, null);
  const injected = await sectionText();
  assert.ok(injected.includes('runtime selfcheck plan zz1'), 'STM fact must appear in the assembled prompt');
  assert.ok(injected.includes('runtime selfcheck decision zz2'), 'STM decision must appear in the assembled prompt');
  assert.ok(injected.includes('project: runtime-selfcheck'), 'profile must appear in the assembled prompt');
  assert.ok(injected.includes('runtime selfcheck memory fact zz3'), 'LTM fact must appear in the assembled prompt');

  // Feedback changes weights and the change shows up in the prompt.
  const weightBefore = ltm.getRetrievalWeight();
  service.feedback({ kind: 'retrieval', target: 'selfcheck-retrieval', score: 1 });
  const weightAfter = ltm.getRetrievalWeight();
  assert.ok(Math.abs(weightAfter - Math.min(2, weightBefore + 0.1)) < 1e-9, 'retrieval feedback must raise the retrieval weight');
  const tool = 'selfcheckToolAlpha';
  const toolBefore = ltm.getToolConfidence(tool);
  service.feedback({ kind: 'tool', target: tool, score: 1 });
  const toolAfter = ltm.getToolConfidence(tool);
  assert.ok(Math.abs(toolAfter - (toolBefore + (1 - toolBefore) * 0.3)) < 1e-9, 'tool feedback must raise tool confidence');
  const weighted = await sectionText();
  assert.ok(weighted.includes(`Retrieval weight: ${weightAfter.toFixed(3)}`), 'updated retrieval weight must appear in the prompt');
  assert.ok(weighted.includes(`${tool}: ${toolAfter.toFixed(3)}`), 'tool confidence must appear in the prompt');

  // STM is a fixed-capacity FIFO window: overflow evicts the oldest record from the prompt.
  const capacity = stm.capacity;
  assert.ok(Number.isInteger(capacity) && capacity > 0, 'STM must declare a fixed positive capacity');
  const evictedBefore = stm.evicted;
  const cleared = stm.clear();
  assert.ok(cleared >= 2, 'cleared records must be observable');
  for (let i = 1; i <= capacity + 1; i += 1) {
    service.record({ sourceAgent: 'planner', artifactType: `fifo-${i}`, content: `runtime fifo marker fifo${i}-end` });
  }
  assert.equal(stm.size(), capacity, 'STM length must be bounded by the fixed capacity');
  assert.equal(stm.evicted, evictedBefore + 1, 'one capacity overflow must evict exactly one record');
  const fifo = await sectionText();
  assert.ok(fifo.includes(`STM records: ${capacity}`), 'prompt must reflect the real buffer length');
  assert.ok(fifo.includes(`(evicted ${evictedBefore + 1})`), 'prompt must reflect the real eviction count');
  assert.ok(fifo.includes(`runtime fifo marker fifo${capacity + 1}-end`), 'prompt must carry the newest record');
  assert.ok(!fifo.includes('runtime fifo marker fifo1-end'), 'the oldest record must be gone after FIFO eviction');

  // Negative inputs are rejected rather than silently accepted.
  assert.throws(() => service.record({ sourceAgent: '', artifactType: 'x', content: 'y' }), TypeError);
  assert.throws(() => service.record({ sourceAgent: 'planner', artifactType: 'x', content: '   ' }), TypeError);
  assert.throws(() => service.consolidate({ content: '' }), TypeError);
  assert.throws(() => service.setProfile('', 'value'), TypeError);
  assert.throws(() => service.feedback({ kind: 'bogus', target: 'x', score: 0.5 }), TypeError);
  assert.throws(() => service.feedback({ kind: 'tool', target: 'x', score: 2 }), TypeError);
}

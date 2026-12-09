// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createStore,
  normalizeEntry,
  appendMemory,
  addLocalKnowledge,
  readMemory,
  readLocalKnowledge,
  setGlobalKnowledge,
  readGlobalKnowledge,
  compactRoleMemory,
  renderRoleContext,
  renderGlobalContext,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'biomaster-role-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeEntry rejects invalid input', () => {
  assert.throws(() => normalizeEntry(null), TypeError);
  assert.throws(() => normalizeEntry({}), TypeError);
  assert.throws(() => normalizeEntry({ role: 'plan' }), TypeError);
  assert.throws(() => normalizeEntry({ role: 'plan', summary: 'x', step: -1 }), TypeError);
  assert.throws(() => normalizeEntry({ role: 'plan', summary: 'x', ok: 'yes' }), TypeError);
});

test('normalizeEntry clips long fields', () => {
  const long = 'a'.repeat(500);
  const e = normalizeEntry({ role: 'plan', summary: long });
  assert.ok(e.summary.length <= 160);
  assert.ok(e.summary.endsWith('\u2026'));
});

test('role isolation: memories do not leak across roles', () => {
  const store = createStore();
  appendMemory(store, { role: 'plan', summary: 'planned step 1' });
  appendMemory(store, { role: 'debug', summary: 'fixed error' });
  assert.equal(readMemory(store, 'plan').length, 1);
  assert.equal(readMemory(store, 'debug').length, 1);
  assert.equal(readMemory(store, 'check').length, 0);
  assert.equal(readMemory(store, 'plan')[0].summary, 'planned step 1');
});

test('local knowledge is role-scoped', () => {
  const store = createStore();
  addLocalKnowledge(store, 'task', 'bwa-mem usage');
  assert.deepEqual(readLocalKnowledge(store, 'task'), ['bwa-mem usage']);
  assert.deepEqual(readLocalKnowledge(store, 'debug'), []);
});

test('global knowledge is shared and validated', () => {
  const store = createStore();
  setGlobalKnowledge(store, { context: ['Hi-C workflow'], inputs: ['a.fastq'], expectedOutputs: ['a.bam'] });
  const g = readGlobalKnowledge(store);
  assert.deepEqual(g.context, ['Hi-C workflow']);
  assert.deepEqual(g.inputs, ['a.fastq']);
  assert.deepEqual(g.expectedOutputs, ['a.bam']);
  assert.throws(() => setGlobalKnowledge(store, { context: 'not-array' }), TypeError);
  assert.throws(() => setGlobalKnowledge(store, { inputs: [''] }), TypeError);
});

test('compaction folds old entries and keeps recent ones', () => {
  const store = createStore();
  for (let i = 0; i < 10; i += 1) {
    appendMemory(store, { role: 'debug', summary: `attempt ${i}`, kind: 'action', step: i, ok: i % 2 === 0 });
  }
  const res = compactRoleMemory(store, 'debug', { maxEntries: 5, maxChars: 100000, keepRecent: 2 });
  assert.equal(res.compacted, true);
  assert.equal(res.foldedCount, 8);
  const entries = readMemory(store, 'debug');
  assert.equal(entries.length, 3);
  assert.equal(entries[0].kind, 'summary');
  assert.match(entries[0].summary, /folded=8/);
  assert.equal(entries[1].summary, 'attempt 8');
  assert.equal(entries[2].summary, 'attempt 9');
});

test('compaction is a no-op under thresholds', () => {
  const store = createStore();
  appendMemory(store, { role: 'debug', summary: 'one' });
  const res = compactRoleMemory(store, 'debug', { maxEntries: 5, maxChars: 1000, keepRecent: 2 });
  assert.equal(res.compacted, false);
  assert.equal(res.foldedCount, 0);
  assert.equal(readMemory(store, 'debug').length, 1);
});

test('compaction triggers on char budget', () => {
  const store = createStore();
  for (let i = 0; i < 6; i += 1) {
    appendMemory(store, { role: 'task', summary: 'x'.repeat(100) });
  }
  const res = compactRoleMemory(store, 'task', { maxEntries: 100, maxChars: 200, keepRecent: 1 });
  assert.equal(res.compacted, true);
  assert.equal(res.foldedCount, 5);
});

test('compaction rejects invalid options', () => {
  const store = createStore();
  assert.throws(() => compactRoleMemory(store, 'debug', { maxEntries: -1 }), TypeError);
  assert.throws(() => compactRoleMemory(store, 'debug', { keepRecent: 1.5 }), TypeError);
  assert.throws(() => compactRoleMemory(store, ''), TypeError);
});

test('renderRoleContext includes local and global sections', () => {
  const store = createStore();
  addLocalKnowledge(store, 'plan', 'workflow template');
  appendMemory(store, { role: 'plan', summary: 'decomposed goal', step: 0 });
  setGlobalKnowledge(store, { context: ['project X'], inputs: ['in.fq'], expectedOutputs: ['out.bam'] });
  const text = renderRoleContext(store, 'plan');
  assert.match(text, /role=plan/);
  assert.match(text, /workflow template/);
  assert.match(text, /decomposed goal/);
  assert.match(text, /project X/);
  assert.match(text, /in\.fq/);
  assert.match(text, /out\.bam/);
});

test('renderGlobalContext omits role-local data', () => {
  const store = createStore();
  addLocalKnowledge(store, 'plan', 'secret-local');
  setGlobalKnowledge(store, { context: ['shared'] });
  const text = renderGlobalContext(store);
  assert.match(text, /shared/);
  assert.doesNotMatch(text, /secret-local/);
});

test('apply registers prompt section and context with unique names', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context(spec) { contexts.push(spec); },
    },
    provide(key, value) { provided.set(key, value); },
  };
  const svc = apply(fakeCtx, { role: 'debug', maxEntries: 3, keepRecent: 1 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'biomaster-role-memory');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'biomaster-role-memory-global');
  assert.ok(provided.has('biomasterRoleMemory'));
  svc.append({ summary: 'first' });
  svc.append({ summary: 'second' });
  svc.append({ summary: 'third' });
  svc.append({ summary: 'fourth' });
  const text = sections[0].text();
  assert.match(text, /role=debug/);
  assert.match(text, /fourth/);
  assert.match(text, /folded=/);
});

test('apply rejects invalid config', () => {
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply({}, { role: '' }), TypeError);
  assert.throws(() => apply({}, { maxEntries: -2 }), TypeError);
});

test('apply is idempotent per context and reuses the registered service', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context(spec) { contexts.push(spec); },
    },
    provide(key, value) { provided.set(key, value); },
  };
  const first = apply(fakeCtx, { role: 'debug' });
  const second = apply(fakeCtx, { role: 'another-role' });
  assert.equal(second, first, 'second apply on the same ctx must reuse the service');
  assert.equal(second.role, 'debug');
  assert.equal(sections.length, 1, 'section must be registered only once per ctx');
  assert.equal(contexts.length, 1, 'context must be registered only once per ctx');
  assert.equal(provided.get('biomasterRoleMemory'), first);
});

export async function runtimeCheck(ctx, assert, meta) {
  // The Profile already loaded this plugin through cordis.patch.yml, so the
  // check binds to the registered service instead of applying a second time
  // (registering the same global prompt section/context names is rejected).
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt service is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'host ctx must expose reflect.get');
  const svc = ctx.reflect.get('biomasterRoleMemory');
  assert.ok(svc && typeof svc.append === 'function' && typeof svc.render === 'function',
    'plugin must provide biomasterRoleMemory on the loaded Profile');
  const configured = svc.role;
  assert.ok(typeof configured === 'string' && configured.trim(), 'service must declare its configured role');
  const otherRole = 'self-check-other-role';

  // 1) Role-local memory stays isolated on the installed service.
  svc.append({ role: otherRole, summary: 'self-check-other-memory' });
  svc.append({ summary: 'self-check-configured-memory-one', step: 0, ok: true });
  assert.equal(svc.readMemory(otherRole).length, 1, 'other role keeps its own memory');
  assert.ok(svc.readMemory(configured).some((e) => e.summary === 'self-check-configured-memory-one'),
    'configured role keeps its own memory');
  assert.equal(svc.readMemory('self-check-never-written').length, 0, 'unwritten roles see no memory');
  assert.match(svc.render(otherRole), /self-check-other-memory/);
  assert.doesNotMatch(svc.render(configured), /self-check-other-memory/, 'other role memory must not leak');

  // 2) Local knowledge is role-scoped; global knowledge is shared and read-only.
  svc.addKnowledge('self-check-local-knowledge-marker');
  assert.ok(svc.readKnowledge(configured).includes('self-check-local-knowledge-marker'));
  assert.deepEqual(svc.readKnowledge(otherRole), [], 'local knowledge must not leak to other roles');
  svc.setGlobal({
    context: ['self-check-global-context'],
    inputs: ['self-check-input.fastq'],
    expectedOutputs: ['self-check-output.bam'],
  });
  for (const role of [configured, otherRole, 'self-check-third-role']) {
    const text = svc.render(role);
    assert.match(text, /self-check-global-context/);
    assert.match(text, /self-check-input\.fastq/);
    assert.match(text, /self-check-output\.bam/);
  }
  assert.doesNotMatch(svc.renderGlobal(), /self-check-local-knowledge-marker/, 'global context must not leak local knowledge');
  assert.doesNotMatch(svc.renderGlobal(), /self-check-configured-memory-one/, 'global context must not leak local memory');

  // 3) Deterministic compaction actually happens on the installed thresholds.
  const compactRole = 'self-check-compact-role';
  let foldedAt = 0;
  for (let i = 0; i < 40 && foldedAt === 0; i += 1) {
    svc.append({ role: compactRole, summary: `self-check-compact-${i}`, step: i, ok: i % 2 === 0 });
    const memory = svc.readMemory(compactRole);
    if (memory.length > 0 && memory[0].kind === 'summary') foldedAt = i + 1;
  }
  assert.ok(foldedAt > 0, 'memory must compact within the declared threshold');
  const compacted = svc.readMemory(compactRole);
  const folded = /folded=(\d+)/.exec(compacted[0].summary);
  assert.ok(folded, 'compaction summary must carry a folded count');
  assert.match(compacted[0].summary, /kinds=action/);
  assert.match(compacted[0].summary, /ok=\d+/);
  assert.match(compacted[0].summary, /fail=\d+/);
  assert.equal(Number(folded[1]), foldedAt - (compacted.length - 1), 'folded count must match removed entries');
  assert.doesNotMatch(svc.render(compactRole), /self-check-compact-0\b/, 'folded entries must not render verbatim');
  assert.match(svc.render(compactRole), new RegExp('self-check-compact-' + (foldedAt - 1)));

  // 4) Real systemPrompt assembly: unique names and text generated from current state.
  svc.append({ summary: 'self-check-configured-memory-two' });
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled, 'assemble must return a result');
  const sections = assembled.sections.filter((s) => s && s.name === 'biomaster-role-memory');
  const contexts = assembled.contexts.filter((c) => c && c.name === 'biomaster-role-memory-global');
  assert.equal(sections.length, 1, 'role memory prompt section must be registered exactly once');
  assert.equal(contexts.length, 1, 'global knowledge prompt context must be registered exactly once');
  assert.ok(sections[0].text.includes('role=' + configured), 'section must declare the configured role');
  assert.match(sections[0].text, /self-check-local-knowledge-marker/);
  assert.match(sections[0].text, /self-check-configured-memory-two/);
  assert.match(sections[0].text, /self-check-global-context/);
  assert.doesNotMatch(sections[0].text, /self-check-other-memory/);
  assert.match(contexts[0].text, /self-check-global-context/);
  assert.doesNotMatch(contexts[0].text, /self-check-local-knowledge-marker/);
  assert.doesNotMatch(contexts[0].text, /self-check-configured-memory-two/);

  // 5) Updates are reflected on the next assembly instead of a cached string.
  svc.append({ summary: 'self-check-configured-memory-three' });
  const reassembled = await ctx.systemPrompt.assemble({});
  const next = reassembled.sections.find((s) => s && s.name === 'biomaster-role-memory');
  assert.ok(next, 'reassembly must keep the role memory section');
  assert.match(next.text, /self-check-configured-memory-three/);
  assert.ok(next.text.length > sections[0].text.length, 'new memory must grow the injected text');

  // 6) Input boundaries.
  assert.throws(() => svc.append({ summary: '' }), TypeError, 'empty summary must be rejected');
  assert.throws(() => svc.setGlobal({ context: 'not-array' }), TypeError, 'invalid global patch must be rejected');
  assert.throws(() => svc.readMemory('   '), TypeError, 'empty role must be rejected');
}

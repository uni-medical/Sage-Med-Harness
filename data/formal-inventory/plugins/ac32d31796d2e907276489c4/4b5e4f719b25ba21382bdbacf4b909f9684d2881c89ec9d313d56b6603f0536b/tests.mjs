// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  renderPlanningMemory,
  renderStepMemory,
  createHistoryStore,
  buildPromptFragment,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'autoba-structured-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('renderPlanningMemory includes data, goal and tasks', () => {
  const out = renderPlanningMemory({
    dataList: ['/data/a.fq.gz: single-end reads'],
    globalGoal: 'find DEGs',
    tasks: ['trim adapters', 'align reads'],
  });
  assert.match(out, /\/data\/a\.fq\.gz: single-end reads/);
  assert.match(out, /find DEGs/);
  assert.match(out, /1\. trim adapters/);
  assert.match(out, /2\. align reads/);
});

test('renderPlanningMemory rejects empty goal', () => {
  assert.throws(() => renderPlanningMemory({ dataList: ['x'], globalGoal: '  ', tasks: ['t'] }), TypeError);
});

test('renderPlanningMemory rejects non-array dataList', () => {
  assert.throws(() => renderPlanningMemory({ dataList: 'x', globalGoal: 'g', tasks: ['t'] }), TypeError);
});

test('renderStepMemory includes task, code and outcome', () => {
  const out = renderStepMemory({ task: 'trim', code: 'trimmomatic SE ...', outcome: 'exit 0' });
  assert.match(out, /You successfully completed the task: trim/);
  assert.match(out, /trimmomatic SE/);
  assert.match(out, /Execution outcome: exit 0/);
});

test('renderStepMemory rejects empty code', () => {
  assert.throws(() => renderStepMemory({ task: 't', code: '', outcome: 'o' }), TypeError);
});

test('store appends and renders in order', () => {
  const store = createHistoryStore();
  store.setPlanning(renderPlanningMemory({ dataList: ['d'], globalGoal: 'g', tasks: ['t1'] }));
  store.append({ task: 't1', code: 'c1', outcome: 'ok' });
  store.append({ task: 't2', code: 'c2', outcome: 'ok' });
  const text = store.render();
  assert.ok(text.indexOf('t1') < text.indexOf('t2'));
  assert.equal(store.size(), 2);
});

test('store hasTask detects duplicates', () => {
  const store = createHistoryStore();
  store.append({ task: 'align', code: 'c', outcome: 'ok' });
  assert.equal(store.hasTask('align'), true);
  assert.equal(store.hasTask('trim'), false);
});

test('store evicts oldest entries beyond maxEntries', () => {
  const store = createHistoryStore({ maxEntries: 2 });
  store.append({ task: 'a', code: 'c', outcome: 'o' });
  store.append({ task: 'b', code: 'c', outcome: 'o' });
  store.append({ task: 'c', code: 'c', outcome: 'o' });
  assert.equal(store.size(), 2);
  assert.equal(store.hasTask('a'), false);
  assert.equal(store.hasTask('c'), true);
});

test('store rejects invalid limits', () => {
  assert.throws(() => createHistoryStore({ maxEntries: 0 }), TypeError);
  assert.throws(() => createHistoryStore({ maxChars: -1 }), TypeError);
});

test('buildPromptFragment returns empty string for empty store', () => {
  const store = createHistoryStore();
  assert.equal(buildPromptFragment(store), '');
});

test('buildPromptFragment includes header and content', () => {
  const store = createHistoryStore();
  store.append({ task: 'x', code: 'y', outcome: 'z' });
  const frag = buildPromptFragment(store);
  assert.match(frag, /Accumulated analysis history/);
  assert.match(frag, /task: x/);
});

test('apply registers a dynamic section that reflects later updates', () => {
  const sections = [];
  const fakeCtx = {
    systemPrompt: {
      section(def) {
        sections.push(def);
      },
    },
  };
  const service = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'autoba-structured-memory:history');
  assert.equal(sections[0].text(), '');
  service.recordStep({ task: 'align', code: 'hisat2 ...', outcome: 'exit 0' });
  const rendered = sections[0].text();
  assert.match(rendered, /align/);
  assert.match(rendered, /hisat2/);
});

test('apply rejects ctx without systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

const SERVICE_NAME = 'autoba-structured-memory:memory';
const SECTION_NAME = 'autoba-structured-memory:history';
const CONTEXT_NAME = 'autoba-structured-memory:history-context';

export async function runtimeCheck(ctx, assert, options = {}) {
  const role = options && typeof options === 'object' ? options.role : undefined;
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble is required');
  // The independent --checks contract supplies a role; the native host self-test
  // calls this function as (ctx, assert), so only assert a supplied role.
  if (role !== undefined) {
    assert.equal(role, 'contextMemory', 'this Entry must be installed with the contextMemory role');
  }

  // The host activates the Entry before it runs this self-test, so reuse the
  // service that activation published. Calling apply() here would register the
  // same prompt section and context names twice in one scope, which the
  // system-prompt registry rejects and which fails activation itself.
  assert.equal(typeof ctx.reflect?.get, 'function', 'the host must expose ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `activation must publish ${SERVICE_NAME}`);
  for (const method of ['setPlanning', 'recordStep', 'hasTask', 'size', 'render', 'clear']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  service.clear();
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptySection = emptyAssembly.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(emptySection, `assembled prompt must contain ${SECTION_NAME}`);
  assert.equal(emptySection.text.trim(), '', 'empty history must not inject history text');

  assert.throws(() => service.recordStep({ task: '   ', code: 'echo ok', outcome: 'exit 0' }), TypeError);
  assert.throws(() => service.recordStep({ task: 'trim adapters', code: '', outcome: 'exit 0' }), TypeError);
  assert.throws(() => service.setPlanning('   '), TypeError);
  assert.equal(service.size(), 0, 'rejected writes must not change the stored history');

  service.setPlanning(
    renderPlanningMemory({
      dataList: ['/data/sample.fastq.gz: single-end reads'],
      globalGoal: 'identify differentially expressed genes',
      tasks: ['trim adapters', 'align reads'],
    })
  );
  const step = {
    task: 'trim adapters',
    code: 'trimmomatic SE -phred33 in.fq.gz out.fq.gz ILLUMINACLIP:adapters.fa:2:30:10',
    outcome: 'exit 0',
  };
  const first = service.recordStep(step);
  assert.equal(first.task, 'trim adapters', 'recordStep must return the appended entry');
  assert.equal(service.size(), 1);

  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section, `assembled prompt must still contain ${SECTION_NAME}`);
  for (const needle of [
    '/data/sample.fastq.gz: single-end reads',
    'identify differentially expressed genes',
    '2. align reads',
    step.code,
    'Execution outcome: exit 0',
  ]) {
    assert.ok(section.text.includes(needle), `assembled history must contain ${JSON.stringify(needle)}`);
  }
  const contextEntry = assembled.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(contextEntry, `assembled prompt must contain ${CONTEXT_NAME}`);
  assert.ok(contextEntry.text.includes(step.code), 'the context slot must carry the same history record as the section');

  assert.equal(service.hasTask('trim adapters'), true, 'a recorded task must be reported as done');
  assert.equal(service.hasTask('align reads'), false, 'a planned but unexecuted task must not be reported as done');

  const step2 = {
    task: 'align reads',
    code: 'hisat2 -x /ref/mm39 -U trimmed.fq.gz -S aligned.sam',
    outcome: 'exit 0',
  };
  service.recordStep(step2);
  assert.equal(service.size(), 2);
  const assembled2 = await ctx.systemPrompt.assemble({});
  const section2 = assembled2.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section2, 'the history section must remain registered after a second step');
  assert.ok(section2.text.includes(step.code), 'the first step must survive appending a second one (append-only)');
  assert.ok(section2.text.includes(step2.code), 'the appended second step must enter the assembled prompt');
  assert.ok(
    section2.text.indexOf(step.code) < section2.text.indexOf(step2.code),
    'history must render in append order'
  );
  assert.equal(service.hasTask('align reads'), true);

  const beforeClear = section2.text;
  service.clear();
  const assembled3 = await ctx.systemPrompt.assemble({});
  const section3 = assembled3.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section3, 'the history section must stay registered after clear()');
  assert.equal(section3.text.trim(), '', 'clear() must not leave stale history in the prompt');
  assert.notEqual(beforeClear.trim(), '', 'control: the previous assembly did contain history');
  assert.equal(service.hasTask('trim adapters'), false, 'clear() must forget prior tasks');
}

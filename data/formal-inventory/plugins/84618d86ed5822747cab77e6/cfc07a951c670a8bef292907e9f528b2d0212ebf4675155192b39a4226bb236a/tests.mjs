// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  chapterKeyOf,
  groupByChapter,
  mergeParallelResults,
  verifyVerbatimSnippets,
  mapWithConcurrency,
  orderFinalCodes,
  createPipelineRunner,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'clh-pipeline-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('chapterKeyOf extracts chapter prefix', () => {
  assert.equal(chapterKeyOf('A22.7'), 'A22');
  assert.equal(chapterKeyOf('t81.44'), 'T81');
  assert.equal(chapterKeyOf('I10'), 'I10');
  assert.equal(chapterKeyOf('Z00'), 'Z00');
  assert.equal(chapterKeyOf('X'), 'X');
});

test('chapterKeyOf rejects invalid input', () => {
  assert.throws(() => chapterKeyOf(''), TypeError);
  assert.throws(() => chapterKeyOf(null), TypeError);
  assert.throws(() => chapterKeyOf(42), TypeError);
});

test('groupByChapter groups, dedupes and preserves order', () => {
  const groups = groupByChapter(['A22.7', 'T81.44', 'a22.7', 'I10', 'A22.8']);
  assert.deepEqual(groups, [
    { chapter: 'A22', codes: ['A22.7', 'A22.8'] },
    { chapter: 'T81', codes: ['T81.44'] },
    { chapter: 'I10', codes: ['I10'] },
  ]);
});

test('groupByChapter handles empty and invalid entries', () => {
  assert.deepEqual(groupByChapter([]), []);
  assert.deepEqual(groupByChapter(['', null, '  ']), []);
  assert.throws(() => groupByChapter('A22'), TypeError);
});

test('mergeParallelResults merges and dedupes in first-seen order', () => {
  assert.deepEqual(mergeParallelResults([['A22.7', 'T81.44'], ['t81.44', 'I10'], []]), [
    'A22.7',
    'T81.44',
    'I10',
  ]);
  assert.deepEqual(mergeParallelResults([]), []);
  assert.throws(() => mergeParallelResults(null), TypeError);
});

test('verifyVerbatimSnippets accepts substrings and rejects fabrications', () => {
  const note = 'Patient with sepsis after anthrax exposure.';
  const { accepted, rejected } = verifyVerbatimSnippets(note, [
    'sepsis',
    'anthrax exposure',
    'diabetes',
    '',
    'sepsis',
  ]);
  assert.deepEqual(accepted, ['sepsis', 'anthrax exposure']);
  assert.equal(rejected.length, 2);
  assert.equal(rejected[0].reason, 'not-verbatim');
  assert.equal(rejected[0].classification, 'fabricated');
  assert.equal(rejected[1].reason, 'empty');
});

test('verifyVerbatimSnippets rejects non-string note', () => {
  assert.throws(() => verifyVerbatimSnippets(null, []), TypeError);
  assert.throws(() => verifyVerbatimSnippets('note', 'not-array'), TypeError);
});

test('mapWithConcurrency preserves order and respects limit', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10]);
  assert.ok(peak <= 2, `peak concurrency ${peak} exceeded limit`);
});

test('mapWithConcurrency surfaces first error', async () => {
  await assert.rejects(
    mapWithConcurrency([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error('boom');
      return n;
    }),
    /boom/,
  );
});

test('mapWithConcurrency rejects invalid limit', async () => {
  await assert.rejects(mapWithConcurrency([], 0, async () => 1), TypeError);
  await assert.rejects(mapWithConcurrency([], 1, 'nope'), TypeError);
});

test('orderFinalCodes keeps reconciler order then appends leftovers', () => {
  assert.deepEqual(orderFinalCodes(['T81.44', 'A22.7'], ['A22.7', 'I10', 'T81.44']), [
    'T81.44',
    'A22.7',
    'I10',
  ]);
  assert.deepEqual(orderFinalCodes([], []), []);
  assert.throws(() => orderFinalCodes(null, []), TypeError);
});

test('createPipelineRunner validates config', () => {
  assert.throws(() => createPipelineRunner({ maxConcurrency: 0 }), TypeError);
  assert.throws(() => createPipelineRunner({ topTerms: -1 }), TypeError);
  assert.throws(() => createPipelineRunner({ maxSnippets: 1.5 }), TypeError);
});

test('createPipelineRunner runs all four stages in order', async () => {
  const calls = [];
  const runner = createPipelineRunner({ maxConcurrency: 2, topTerms: 3 });
  const result = await runner.run({
    note: 'Sepsis after anthrax. Postprocedural sepsis noted.',
    stages: {
      async extractEvidence({ note }) {
        calls.push('extract');
        assert.ok(note.includes('Sepsis'));
        return ['Sepsis after anthrax', 'Postprocedural sepsis', 'fabricated text'];
      },
      async retrieveTerms({ snippet, topK }) {
        calls.push(`retrieve:${snippet}`);
        assert.equal(topK, 3);
        return [{ term: 'sepsis' }, { term: 'anthrax' }];
      },
      async navigateIndex({ snippet, terms }) {
        calls.push(`navigate:${snippet}`);
        assert.equal(terms.length, 2);
        if (snippet.startsWith('Sepsis')) return { term: 'anthrax', codes: ['A22.7'] };
        return { term: 'postprocedural sepsis', codes: ['T81.44', 'A22.7'] };
      },
      async loadChapterGuidelines({ chapter }) {
        calls.push(`guidelines:${chapter}`);
        return `guidelines for ${chapter}`;
      },
      async validateTabular({ chapter, guidelines, candidateCodes }) {
        calls.push(`validate:${chapter}`);
        assert.ok(guidelines.startsWith('guidelines for'));
        return candidateCodes.slice(0, 1);
      },
      async loadInstructionalNotes({ codes }) {
        calls.push('instructions');
        assert.deepEqual(codes, ['A22.7', 'T81.44']);
        return 'instructional notes';
      },
      async reconcile({ instructionalNotes, tentativeCodes }) {
        calls.push('reconcile');
        assert.equal(instructionalNotes, 'instructional notes');
        assert.deepEqual(tentativeCodes, ['A22.7', 'T81.44']);
        return ['T81.44', 'A22.7'];
      },
    },
  });
  assert.deepEqual(result.snippets, ['Sepsis after anthrax', 'Postprocedural sepsis']);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].reason, 'not-verbatim');
  assert.equal(result.failures[0].classification, 'fabricated');
  assert.deepEqual(result.candidateCodes, ['A22.7', 'T81.44']);
  assert.deepEqual(result.chapterGroups.map((g) => g.chapter), ['A22', 'T81']);
  assert.deepEqual(result.tentativeCodes, ['A22.7', 'T81.44']);
  assert.deepEqual(result.finalCodes, ['T81.44', 'A22.7']);
  assert.equal(calls[0], 'extract');
  assert.equal(calls[calls.length - 1], 'reconcile');
});

test('createPipelineRunner rejects empty note and missing stages', async () => {
  const runner = createPipelineRunner();
  await assert.rejects(runner.run({ note: '', stages: {} }), TypeError);
  await assert.rejects(runner.run({ note: 'x', stages: {} }), TypeError);
  await assert.rejects(runner.run({ note: 'x' }), TypeError);
});

test('createPipelineRunner honours abort signal', async () => {
  const runner = createPipelineRunner();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runner.run({
      note: 'note',
      signal: controller.signal,
      stages: {
        extractEvidence: async () => [],
        retrieveTerms: async () => [],
        navigateIndex: async () => ({ codes: [] }),
        validateTabular: async () => [],
        reconcile: async () => [],
        loadChapterGuidelines: async () => '',
        loadInstructionalNotes: async () => '',
      },
    }),
    /aborted/,
  );
});

test('apply registers prefixed service and prompt context', async () => {
  const provided = new Map();
  const contexts = [];
  const sections = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
      section(spec) {
        sections.push(spec);
      },
    },
  };
  const service = apply(ctx, { maxConcurrency: 2 });
  assert.ok(provided.has('clhPipelineOrchestrator'));
  assert.equal(provided.get('clhPipelineOrchestrator'), service);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'clhPipelineStatus');
  const text = contexts[0].text();
  assert.match(text, /stage: idle/);
  assert.match(text, /maxConcurrency: 2/);
  // The same live status must reach real system prompts, not only context assembly.
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'clhPipelineStatusSection');
  assert.equal(sections[0].text(), text);
  const completed = await service.run({
    note: 'A22.7 cutaneous anthrax suspected.',
    stages: {
      extractEvidence: async () => ['A22.7 cutaneous anthrax suspected.'],
      retrieveTerms: async () => [{ term: 'anthrax' }],
      navigateIndex: async () => ({ codes: ['A22.7'] }),
      validateTabular: async () => ['A22.7'],
      reconcile: async () => ['A22.7'],
      loadChapterGuidelines: async () => '',
      loadInstructionalNotes: async () => '',
    },
  });
  assert.equal(completed.finalCodes[0], 'A22.7');
  assert.match(sections[0].text(), /stage: completed/);
});

export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(ctx, 'ctx is required');

  // The generated-plugin native contract probe calls runtimeCheck(ctx, assert)
  // without helpers; role is authoritative only when the harness supplies it.
  if (helpers && helpers.role !== undefined) {
    assert.equal(helpers.role, 'orchestration');
  }

  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must expose installed services');
  const service = ctx.reflect.get('clhPipelineOrchestrator');
  assert.ok(service, 'clhPipelineOrchestrator service must be provided on the real ctx');
  assert.equal(service.name, 'clhPipelineOrchestrator');
  assert.equal(typeof service.run, 'function');
  assert.equal(typeof service.status, 'function');
  assert.equal(service.config.maxConcurrency, 4, 'default maxConcurrency must be 4');
  assert.equal(service.config.topTerms, 10, 'default topTerms must be 10');

  const before = service.status();
  assert.equal(typeof before.lastStage, 'string');

  const note = 'Patient admitted with sepsis following anthrax exposure. Postprocedural sepsis documented.';
  const result = await service.run({
    note,
    stages: {
      async extractEvidence() {
        return ['sepsis following anthrax exposure', 'Postprocedural sepsis', 'not in the note'];
      },
      async retrieveTerms({ snippet, topK }) {
        assert.ok(topK >= 1);
        return [{ term: snippet.split(' ')[0] }];
      },
      async navigateIndex({ snippet }) {
        if (snippet.startsWith('sepsis')) return { term: 'anthrax', codes: ['A22.7'] };
        return { term: 'postprocedural sepsis', codes: ['T81.44'] };
      },
      async loadChapterGuidelines({ chapter }) {
        return `chapter ${chapter} guidelines`;
      },
      async validateTabular({ candidateCodes }) {
        return candidateCodes;
      },
      async loadInstructionalNotes() {
        return 'instructional notes';
      },
      async reconcile({ tentativeCodes }) {
        return [...tentativeCodes].reverse();
      },
    },
  });

  assert.ok(result.runId, 'runId must be returned');
  assert.deepEqual(result.snippets, ['sepsis following anthrax exposure', 'Postprocedural sepsis']);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].reason, 'not-verbatim');
  assert.equal(result.failures[0].classification, 'fabricated');
  assert.deepEqual(result.finalCodes, ['T81.44', 'A22.7']);

  const after = service.status();
  assert.equal(after.lastStage, 'completed');
  assert.equal(after.lastFinalCount, 2);
  assert.equal(after.lastFailureCount, 1);

  await assert.rejects(
    service.run({ note: '', stages: {} }),
    TypeError,
    'empty note must be rejected',
  );
  assert.equal(service.status().lastStage, 'failed');

  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const allText = [
      ...(assembled.sections ?? []).map((s) => s.text),
      ...(assembled.contexts ?? []).map((c) => c.text),
    ].join('\n');
    assert.match(allText, /CLH pipeline orchestrator status/);
    assert.match(allText, /stage: failed/);
  }
}

// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  buildIndex,
  retrieveTerms,
  selectChapters,
  collectInstructionalNotes,
  chapterKeyOf,
  tokenize,
  renderContext,
} from './index.mjs';

const TERMS = [
  { term: 'Sepsis, anthrax', code: 'A22.7' },
  { term: 'Sepsis, postprocedural', code: 'T81.44' },
  { term: 'Sepsis, due to device', code: 'T82.7' },
  { term: 'Dementia, Alzheimer', code: 'G30.9' },
];

const GUIDELINES = {
  A22: 'Chapter A22 guideline text.',
  T81: 'Chapter T81 guideline text.',
  G30: 'Chapter G30 guideline text.',
};

const NOTES = {
  'A22.7': 'Code first underlying condition.',
  'T81.44': 'Use additional code for complication.',
};

function fakeCtx() {
  const registered = [];
  const provided = new Map();
  return {
    registered,
    provided,
    ctx: {
      systemPrompt: {
        context(spec) {
          registered.push(spec);
        },
        section(spec) {
          registered.push(spec);
        },
      },
      provide(key, value) {
        provided.set(key, value);
      },
    },
  };
}

test('tokenize lowercases and splits on non-alphanumerics', () => {
  assert.deepEqual(tokenize('Sepsis, Anthrax-2'), ['sepsis', 'anthrax', '2']);
  assert.deepEqual(tokenize('   '), []);
  assert.throws(() => tokenize(42), TypeError);
});

test('chapterKeyOf extracts three-character chapter key', () => {
  assert.equal(chapterKeyOf('A22.7'), 'A22');
  assert.equal(chapterKeyOf('t81.44'), 'T81');
  assert.equal(chapterKeyOf('I10'), 'I10');
  assert.throws(() => chapterKeyOf(''), TypeError);
  assert.throws(() => chapterKeyOf('123'), TypeError);
  assert.throws(() => chapterKeyOf(null), TypeError);
});

test('buildIndex rejects malformed terms', () => {
  assert.throws(() => buildIndex('nope'), TypeError);
  assert.throws(() => buildIndex([{ term: 'x' }]), TypeError);
  assert.throws(() => buildIndex([{ term: '   ', code: 'A00' }]), TypeError);
  const idx = buildIndex(TERMS);
  assert.equal(idx.size, 4);
});

test('retrieveTerms ranks matching terms and respects topK', () => {
  const idx = buildIndex(TERMS);
  const hits = retrieveTerms(idx, 'postprocedural sepsis', 10);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].code, 'T81.44');
  const limited = retrieveTerms(idx, 'sepsis', 1);
  assert.equal(limited.length, 1);
});

test('retrieveTerms returns empty for no overlap and rejects bad input', () => {
  const idx = buildIndex(TERMS);
  assert.deepEqual(retrieveTerms(idx, 'fracture of femur'), []);
  assert.deepEqual(retrieveTerms(idx, '   '), []);
  assert.throws(() => retrieveTerms(idx, 'sepsis', 0), TypeError);
  assert.throws(() => retrieveTerms(idx, 'sepsis', -1), TypeError);
  assert.throws(() => retrieveTerms(idx, 5), TypeError);
  assert.throws(() => retrieveTerms(null, 'sepsis'), TypeError);
});

test('retrieveTerms is deterministic for ties', () => {
  const idx = buildIndex([
    { term: 'alpha', code: 'Z01' },
    { term: 'alpha', code: 'Z02' },
  ]);
  const a = retrieveTerms(idx, 'alpha', 5);
  const b = retrieveTerms(idx, 'alpha', 5);
  assert.deepEqual(a, b);
  assert.equal(a[0].code, 'Z01');
});

test('selectChapters returns only referenced chapters, sorted', () => {
  const sel = selectChapters(['T81.44', 'A22.7', 'Z99.9'], GUIDELINES);
  assert.deepEqual(sel.map((s) => s.chapter), ['A22', 'T81']);
  assert.equal(sel[0].text, 'Chapter A22 guideline text.');
});

test('selectChapters rejects invalid input', () => {
  assert.throws(() => selectChapters('A22.7', GUIDELINES), TypeError);
  assert.throws(() => selectChapters(['A22.7'], null), TypeError);
  assert.throws(() => selectChapters(['A22.7'], { A22: 5 }), TypeError);
});

test('collectInstructionalNotes dedupes and preserves order', () => {
  const notes = collectInstructionalNotes(['T81.44', 'A22.7', 'T81.44', 'B00.0'], NOTES);
  assert.deepEqual(notes.map((n) => n.code), ['T81.44', 'A22.7']);
  assert.equal(notes[0].text, 'Use additional code for complication.');
});

test('collectInstructionalNotes rejects invalid input', () => {
  assert.throws(() => collectInstructionalNotes('A22.7', NOTES), TypeError);
  assert.throws(() => collectInstructionalNotes(['A22.7'], null), TypeError);
  assert.throws(() => collectInstructionalNotes([5], NOTES), TypeError);
});

test('renderContext includes selected sections and empty marker', () => {
  const empty = renderContext({ snippets: [], terms: [], chapters: [], instructionalNotes: [] });
  assert.match(empty, /no retrieval context selected/);
  const full = renderContext({
    snippets: ['sepsis noted'],
    terms: [{ term: 'Sepsis, anthrax', code: 'A22.7' }],
    chapters: [{ chapter: 'A22', text: 'g' }],
    instructionalNotes: [{ code: 'A22.7', text: 'n' }],
  });
  assert.match(full, /sepsis noted/);
  assert.match(full, /Sepsis, anthrax -> A22\.7/);
  assert.match(full, /\[A22\] g/);
  assert.match(full, /\[A22\.7\] n/);
  assert.throws(() => renderContext(null), TypeError);
});

test('apply registers a dynamic context and exposes a service', () => {
  const { ctx, registered, provided } = fakeCtx();
  const service = apply(ctx, {
    terms: TERMS,
    guidelines: GUIDELINES,
    instructionalNotes: NOTES,
    topK: 2,
  });
  assert.equal(registered.length, 2);
  assert.ok(registered.every((r) => r.name.startsWith('clh-retrieval-context:')));
  assert.ok(provided.has('clhRetrievalContext'));
  assert.equal(provided.get('clhRetrievalContext'), service);
  const before = registered[0].text();
  assert.match(before, /no retrieval context selected/);
  service.setSnippets(['postprocedural sepsis']);
  service.setCandidateCodes(['T81.44']);
  const after = registered[0].text();
  assert.notEqual(before, after);
  assert.match(after, /T81\.44/);
  assert.match(after, /Chapter T81 guideline text\./);
});

test('a config-less installation can be populated through setResources', () => {
  const { ctx, registered } = fakeCtx();
  // Generated installations mount the module with no config at all.
  const service = apply(ctx, {});
  assert.deepEqual(service.snapshot().terms, []);
  assert.match(registered[0].text(), /no retrieval context selected/);

  service.setResources({ terms: TERMS, guidelines: GUIDELINES, instructionalNotes: NOTES });
  const ranked = service.setSnippets(['postprocedural sepsis after surgery']);
  assert.deepEqual(ranked.map((hit) => hit.code), ['T81.44', 'A22.7', 'T82.7']);

  const selection = service.setCandidateCodes(['T81.44', 'A22.7', 'Z99.9']);
  assert.deepEqual(selection.chapters.map((chapter) => chapter.chapter), ['A22', 'T81']);
  assert.deepEqual(selection.instructionalNotes.map((note) => note.code), ['T81.44', 'A22.7']);

  const text = registered[0].text();
  assert.match(text, /Sepsis, postprocedural -> T81\.44/);
  assert.match(text, /postprocedural sepsis after surgery/);
  assert.match(text, /Chapter T81 guideline text\./);
  assert.match(text, /\[T81\.44\] Use additional code for complication\./);
  assert.doesNotMatch(text, /Chapter G30 guideline text\./);
});

test('setResources re-derives terms and selection for the current state', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, {});
  service.setSnippets(['postprocedural sepsis']);
  service.setCandidateCodes(['T81.44']);
  assert.deepEqual(service.snapshot().terms, []);
  assert.deepEqual(service.snapshot().chapters, []);

  service.setResources({ terms: TERMS, guidelines: GUIDELINES, instructionalNotes: NOTES });
  assert.deepEqual(service.snapshot().terms.map((hit) => hit.code), ['T81.44', 'A22.7', 'T82.7']);
  assert.deepEqual(service.snapshot().chapters.map((chapter) => chapter.chapter), ['T81']);
  assert.deepEqual(service.snapshot().instructionalNotes.map((note) => note.code), ['T81.44']);
});

test('setResources rejects malformed resources without mutating state', () => {
  const { ctx } = fakeCtx();
  const service = apply(ctx, { terms: TERMS, guidelines: GUIDELINES, instructionalNotes: NOTES });
  service.setSnippets(['postprocedural sepsis']);
  service.setCandidateCodes(['T81.44']);
  const before = service.snapshot();

  assert.throws(() => service.setResources(null), TypeError);
  assert.throws(() => service.setResources('nope'), TypeError);
  assert.throws(() => service.setResources({ terms: 'nope' }), TypeError);
  assert.throws(() => service.setResources({ terms: [{ term: 'x' }] }), TypeError);
  assert.throws(() => service.setResources({ guidelines: null }), TypeError);
  assert.throws(() => service.setResources({ guidelines: { T81: 5 } }), TypeError);
  assert.throws(() => service.setResources({ instructionalNotes: [] }), TypeError);

  assert.deepEqual(service.snapshot(), before);
});

test('apply rejects invalid config', () => {
  const { ctx } = fakeCtx();
  assert.throws(() => apply(ctx, { topK: 0 }), TypeError);
  assert.throws(() => apply(ctx, { maxSnippets: -2 }), TypeError);
  assert.throws(() => apply(ctx, { terms: 'nope' }), TypeError);
  assert.throws(() => apply(ctx, { guidelines: null }), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

// ---------- runtime check (real DSH profile) ----------

const SNIPPET = 'postprocedural sepsis after surgery';

function assembledText(assembly) {
  const parts = [];
  for (const key of ['sections', 'contexts']) {
    const list = assembly && Array.isArray(assembly[key]) ? assembly[key] : [];
    for (const item of list) if (item && typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n');
}

function expectThrow(fn) {
  try {
    fn();
    return false;
  } catch (error) {
    return true;
  }
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service is required');

  const service =
    ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get('clhRetrievalContext')
      : ctx.clhRetrievalContext;
  assert.ok(service, 'clhRetrievalContext service must be provided by the plugin');
  assert.equal(
    typeof service.setResources,
    'function',
    'installed (config-less) instance must expose setResources to populate index terms, guidelines and notes',
  );
  assert.equal(typeof service.setSnippets, 'function');
  assert.equal(typeof service.setCandidateCodes, 'function');
  assert.equal(typeof service.snapshot, 'function');

  const baselineText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!baselineText.includes('T81.44'), 'fresh instance must not render codes it never received');
  assert.ok(!baselineText.includes('Chapter T81 guideline text.'), 'fresh instance must not render guidelines it never received');

  // The real installation mounts this module without config, so the host
  // populates resources through the runtime loader instead.
  service.setResources({ terms: TERMS, guidelines: GUIDELINES, instructionalNotes: NOTES });
  const seededText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(!seededText.includes('T81.44'), 'loading resources must not select any retrieval state by itself');

  const ranked = service.setSnippets([SNIPPET]);
  assert.deepEqual(ranked.map((hit) => hit.code), ['T81.44', 'A22.7', 'T82.7'], 'IDF + token overlap ranking must be observable');
  const retrievedText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(retrievedText.includes(SNIPPET), 'assembled prompt must render the evidence snippet');
  assert.match(retrievedText, /Sepsis, postprocedural -> T81\.44/, 'assembled prompt must render the retrieved term with its code');

  const selection = service.setCandidateCodes(['T81.44']);
  assert.deepEqual(selection.chapters.map((chapter) => chapter.chapter), ['T81']);
  assert.deepEqual(selection.instructionalNotes.map((note) => note.code), ['T81.44']);
  const selectedText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(selectedText.includes('Chapter T81 guideline text.'), 'assembled prompt must contain chapter guidance for the candidate code');
  assert.match(selectedText, /\[T81\.44\] Use additional code for complication\./, 'assembled prompt must contain the instructional note');
  assert.ok(!selectedText.includes('Chapter A22 guideline text.'), 'unreferenced chapters must not reach the prompt');
  assert.ok(!selectedText.includes('Chapter G30 guideline text.'), 'unreferenced chapters must not reach the prompt');

  // rejection path: invalid input must throw, not silently pass
  assert.ok(expectThrow(() => service.setSnippets('not-an-array')), 'setSnippets must reject non-array input');
  assert.ok(expectThrow(() => service.setSnippets([42])), 'setSnippets must reject non-string snippets');
  assert.ok(expectThrow(() => service.setCandidateCodes([null])), 'setCandidateCodes must reject invalid codes');
  assert.ok(expectThrow(() => service.setCandidateCodes([''])), 'setCandidateCodes must reject empty codes');
  assert.ok(expectThrow(() => service.setResources({ terms: [{ term: 'x' }] })), 'setResources must reject malformed terms');

  // clearing state must remove previously rendered state
  service.setSnippets([]);
  service.setCandidateCodes([]);
  const clearedText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(clearedText.includes('no retrieval context selected'), 'cleared state must render the empty marker');
  assert.ok(!clearedText.includes('T81.44'), 'cleared state must not leave candidate codes in the prompt');
  assert.ok(!clearedText.includes(SNIPPET), 'cleared state must not leave evidence snippets in the prompt');

  // Leave the profile as a fresh instance so a later independent check in the
  // same profile still sees an empty index.
  service.setResources({ terms: [], guidelines: {}, instructionalNotes: {} });
  assert.deepEqual(service.snapshot(), { snippets: [], terms: [], chapters: [], instructionalNotes: [] });
}
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  SERVICE_NAME,
  SERVICE_NAME_FALLBACK,
  estimateTokens,
  splitSentences,
  chunkNote,
  attachCoreMetadata,
  tagEntities,
  normalizeEntityKey,
  aggregateEntities,
  renderChunkPlan,
  renderEntitySummary,
  createContextMemoryState,
  apply,
} from './index.mjs';

const SECTION_NAME = 'clines-context-memory:document-context';
const CONTEXT_NAME = 'clines-context-memory:chunk-plan';
const ANCHORS = { admission: '2018-01-09', discharge: '2018-01-13' };
const WORDS = ['pain', 'mild', 'note', 'exam', 'ache', 'warm', 'cold', 'rash', 'lump', 'skin'];

const sentence = () => `${WORDS.join(' ')}.`;
const makeNote = (count) => Array.from({ length: count }, sentence).join(' ');

function planLines(text) {
  return String(text)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => /^- chunk \d+: /.test(line));
}

function parsePlanLine(line) {
  const match = /^- chunk (\d+): tokens=(\d+) span=\[(\d+),(\d+)\)/.exec(line);
  if (!match) return null;
  return {
    index: Number(match[1]),
    tokens: Number(match[2]),
    start: Number(match[3]),
    end: Number(match[4]),
  };
}

test('plugin exports name and inject', () => {
  assert.equal(name, 'clines-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(SERVICE_NAME, 'clinesContextMemory');
  assert.equal(SERVICE_NAME_FALLBACK, 'clines-context-memory');
});

test('estimateTokens is deterministic and monotonic', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('a b'), 2);
  assert.equal(estimateTokens('a, b'), 3);
  assert.ok(estimateTokens('hello world') > estimateTokens('hello'));
  assert.throws(() => estimateTokens(42), TypeError);
});

test('splitSentences keeps delimiters and drops empties', () => {
  assert.deepEqual(splitSentences(''), []);
  assert.deepEqual(splitSentences('   '), []);
  assert.deepEqual(splitSentences('One. Two! Three?'), ['One.', 'Two!', 'Three?']);
  assert.deepEqual(splitSentences('Line1\nLine2'), ['Line1', 'Line2']);
  assert.deepEqual(splitSentences('Line1\r\n\r\nLine2.'), ['Line1', 'Line2.']);
  assert.throws(() => splitSentences(null), TypeError);
});

test('chunkNote respects token budget and records offsets', () => {
  const text = 'Alpha beta gamma. Delta epsilon zeta. Eta theta iota.';
  const chunks = chunkNote(text, { chunkTokens: 4 });
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.tokens <= 4, `chunk tokens ${chunk.tokens} exceeds budget`);
    assert.equal(text.slice(chunk.start, chunk.end), chunk.text);
  }
  assert.equal(chunks[0].index, 0);
  assert.equal(chunks[0].start, 0);
  assert.throws(() => chunkNote(text, { chunkTokens: 0 }), RangeError);
  assert.throws(() => chunkNote(text, { chunkTokens: 1.5 }), RangeError);
  assert.throws(() => chunkNote(text, { maxNoteChars: 3 }), RangeError);
  assert.throws(() => chunkNote(123), TypeError);
});

test('chunkNote keeps newline-separated notes sliceable and lossless', () => {
  const text = 'Line one.\nLine two.\nLine three.';
  // Each line is 3 tokens, so a budget of 4 packs one line per chunk and no
  // sentence needs the whitespace hard-split fallback.
  const chunks = chunkNote(text, { chunkTokens: 4 });
  assert.ok(chunks.length >= 2);
  let previousEnd = 0;
  for (const chunk of chunks) {
    assert.equal(text.slice(previousEnd, chunk.start).trim(), '');
    assert.equal(text.slice(chunk.start, chunk.end), chunk.text);
    previousEnd = chunk.end;
  }
  assert.equal(text.slice(previousEnd).trim(), '');
  assert.ok(chunks.every((chunk) => chunk.text.endsWith('.')));
});

test('chunkNote hard-splits oversized sentences', () => {
  const words = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ');
  const chunks = chunkNote(words, { chunkTokens: 5 });
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.tokens <= 5);
  }
  const rejoined = chunks.map((c) => c.text).join(' ');
  assert.equal(rejoined, words);
});

test('chunkNote enforces maxChunks', () => {
  const text = 'A. B. C. D. E.';
  assert.throws(() => chunkNote(text, { chunkTokens: 1, maxChunks: 2 }), RangeError);
});

test('attachCoreMetadata replicates anchors into every chunk', () => {
  const chunks = [{ index: 0, text: 'a', tokens: 1, start: 0, end: 1 }];
  const out = attachCoreMetadata(chunks, { admission: '2018-01-09', discharge: '2018-01-13' });
  assert.deepEqual(out[0].metadata, { admission: '2018-01-09', discharge: '2018-01-13' });
  assert.notEqual(out[0], chunks[0]);
  assert.throws(() => attachCoreMetadata('nope', {}), TypeError);
  assert.throws(() => attachCoreMetadata(chunks, { nested: { a: 1 } }), TypeError);
});

test('tagEntities inserts KEY markers and exact context windows', () => {
  const text = 'Patient denies chest pain today.';
  const result = tagEntities(text, [{ start: 15, end: 25, label: 'chest pain' }], { contextWindow: 5 });
  assert.equal(result.tagged, 'Patient denies <1>chest pain</1> today.');
  assert.equal(result.entities.length, 1);
  assert.equal(result.entities[0].key, 1);
  // Window is exactly +/- contextWindow around the span: [15-5, 25+5).
  assert.equal(result.entities[0].context, text.slice(10, 30));
  assert.equal(result.entities[0].context, 'nies chest pain toda');
  const clamped = tagEntities('abcdefghij', [{ start: 8, end: 10, label: 'x' }], { contextWindow: 50 });
  assert.equal(clamped.entities[0].context, 'abcdefghij');
});

test('tagEntities rejects overlapping and out-of-range spans', () => {
  const text = 'abcdefghij';
  assert.throws(
    () => tagEntities(text, [{ start: 0, end: 5, label: 'a' }, { start: 3, end: 7, label: 'b' }]),
    RangeError,
  );
  assert.throws(() => tagEntities(text, [{ start: 0, end: 99, label: 'a' }]), RangeError);
  assert.throws(() => tagEntities(text, [{ start: 0, end: 2, label: '' }]), TypeError);
  assert.throws(() => tagEntities(text, [{ start: 0.5, end: 2, label: 'a' }]), TypeError);
});

test('normalizeEntityKey collapses punctuation and case', () => {
  assert.equal(normalizeEntityKey('Chest Pain'), 'chest pain');
  assert.equal(normalizeEntityKey('  chest-pain!! '), 'chest pain');
  assert.equal(normalizeEntityKey('CHEST   PAIN'), 'chest pain');
  assert.throws(() => normalizeEntityKey(1), TypeError);
});

test('aggregateEntities dedupes and preserves longitudinal order', () => {
  const records = [
    { label: 'Chest Pain', chunkIndex: 2, date: '2018-01-12' },
    { label: 'chest pain', chunkIndex: 0, date: '2018-01-09' },
    { label: 'Fever', chunkIndex: 1, date: null },
    { label: 'CHEST-PAIN', chunkIndex: 2, date: '2018-01-13' },
  ];
  const out = aggregateEntities(records);
  assert.equal(out.length, 2);
  const chest = out.find((e) => e.key === 'chest pain');
  assert.equal(chest.label, 'Chest Pain');
  assert.equal(chest.mentions, 3);
  assert.deepEqual(chest.chunkIndices, [0, 2]);
  assert.equal(chest.firstChunk, 0);
  assert.equal(chest.lastChunk, 2);
  assert.equal(chest.firstDate, '2018-01-09');
  assert.equal(chest.lastDate, '2018-01-13');
  assert.equal(out[0].key, 'chest pain');
  assert.equal(out[1].key, 'fever');
  assert.equal(out[1].firstDate, null);
  assert.equal(out[1].lastDate, null);
});

test('aggregateEntities validates input', () => {
  assert.throws(() => aggregateEntities('x'), TypeError);
  assert.throws(() => aggregateEntities([{ label: 'a', chunkIndex: -1 }]), TypeError);
  assert.throws(() => aggregateEntities([{ label: 'a', chunkIndex: 0, date: '2018-13-40' }]), RangeError);
  assert.throws(() => aggregateEntities([{ label: 'a', chunkIndex: 0, date: '2018-02-30' }]), RangeError);
  assert.throws(() => aggregateEntities([{ label: '   ', chunkIndex: 0 }]), RangeError);
  assert.throws(() => aggregateEntities([{ label: '!!!', chunkIndex: 0 }]), RangeError);
  assert.throws(
    () => aggregateEntities([{ label: 'a', chunkIndex: 0 }, { label: 'b', chunkIndex: 0 }], { maxEntities: 1 }),
    RangeError,
  );
});

test('render helpers produce stable text', () => {
  assert.equal(renderChunkPlan([]), 'No document chunks are currently planned.');
  assert.equal(renderEntitySummary([]), 'No aggregated entities are currently tracked.');
  const plan = renderChunkPlan([{ index: 0, tokens: 3, start: 0, end: 5, metadata: { admission: '2018-01-09' } }]);
  assert.match(plan, /chunk 0: tokens=3 span=\[0,5\)/);
  assert.match(plan, /2018-01-09/);
  const summary = renderEntitySummary([{ label: 'Fever', mentions: 2, chunkIndices: [0, 1], firstDate: '2018-01-09', lastDate: '2018-01-10' }]);
  assert.match(summary, /Fever \(mentions=2, chunks=0,1 dates=2018-01-09\.\.2018-01-10\)/);
});

test('createContextMemoryState wires ingest, tag, aggregate', () => {
  const memory = createContextMemoryState({ chunkTokens: 6, contextWindow: 3 });
  const chunks = memory.ingestNote('Fever today. Cough tomorrow.', { admission: '2018-01-09' });
  assert.ok(chunks.length >= 1);
  assert.equal(chunks[0].metadata.admission, '2018-01-09');
  const tagged = memory.tagChunk(0, [{ start: 0, end: 5, label: 'Fever' }]);
  assert.match(tagged.tagged, /<1>Fever<\/1>/);
  const aggregated = memory.aggregate([
    { label: 'Fever', chunkIndex: 0, date: '2018-01-09' },
    { label: 'fever', chunkIndex: 0, date: '2018-01-10' },
  ]);
  assert.equal(aggregated.length, 1);
  assert.equal(aggregated[0].mentions, 2);
  const snap = memory.snapshot();
  assert.equal(snap.chunks.length, chunks.length);
  assert.equal(snap.aggregated.length, 1);
  memory.reset();
  assert.equal(memory.snapshot().chunks.length, 0);
});

test('createContextMemoryState rejects bad config', () => {
  assert.throws(() => createContextMemoryState({ chunkTokens: -1 }), RangeError);
  assert.throws(() => createContextMemoryState({ contextWindow: -1 }), RangeError);
  assert.throws(() => createContextMemoryState({ maxChunks: 0 }), RangeError);
  assert.throws(() => createContextMemoryState({ maxEntities: 0 }), RangeError);
  assert.throws(() => createContextMemoryState({ maxNoteChars: 0 }), RangeError);
  assert.throws(() => createContextMemoryState({ sectionOrder: Number.NaN }), RangeError);
});

test('apply registers a prompt section, a context, and the host service', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context(spec) { contexts.push(spec); },
    },
    provide(serviceName, value) { provided.set(serviceName, value); },
  };
  const memory = apply(fakeCtx, { chunkTokens: 8 });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'clines-context-memory:document-context');
  assert.equal(typeof sections[0].text, 'function');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'clines-context-memory:chunk-plan');
  assert.equal(provided.get(SERVICE_NAME), memory, 'apply must publish the manager as clinesContextMemory');
  assert.equal(provided.get(SERVICE_NAME_FALLBACK), memory, 'apply must publish the compatibility alias');
  for (const method of ['ingestNote', 'tagChunk', 'aggregate', 'snapshot', 'reset']) {
    assert.equal(typeof provided.get(SERVICE_NAME)[method], 'function');
  }
  const before = sections[0].text();
  assert.match(before, /No document chunks are currently planned/);
  memory.ingestNote('Fever today. Cough tomorrow.', { admission: '2018-01-09' });
  const after = sections[0].text();
  assert.notEqual(before, after);
  assert.match(after, /chunk 0/);
  assert.match(contexts[0].text(), /2018-01-09/);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

// ---------------------------------------------------------------------------
// runtimeCheck: executed inside a real DSH Profile with the real ctx.
//
// The host already loaded and applied this plugin for the Profile, so this
// function must never call apply() again. It resolves the published service and
// drives that single live instance, then asserts the prompt registrations
// reflect the state. `role` is only checked when the caller supplies it: the
// native contract stage invokes runtimeCheck(ctx, assert, {}).
// ---------------------------------------------------------------------------

const SERVICE_METHODS = ['ingestNote', 'tagChunk', 'aggregate', 'snapshot', 'reset'];

function resolveService(ctx, assert) {
  const candidates = [SERVICE_NAME, SERVICE_NAME_FALLBACK];
  for (const serviceName of candidates) {
    let value;
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      try {
        value = ctx.reflect.get(serviceName);
      } catch {
        value = undefined;
      }
    }
    if (!value || typeof value !== 'object') {
      try {
        value = ctx[serviceName];
      } catch {
        value = undefined;
      }
    }
    if (!value || typeof value !== 'object') continue;
    const missing = SERVICE_METHODS.filter((method) => typeof value[method] !== 'function');
    assert.equal(missing.length, 0, `service ${serviceName} must expose: ${missing.join(',')}`);
    return { serviceName, service: value };
  }
  assert.fail(
    `the Profile applied clines-context-memory but no host service (${candidates.join(' / ')}) resolves its context manager`,
  );
  return null;
}

async function assembleView(ctx, assert) {
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'requires systemPrompt.assemble');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled && assembled.sections), 'assemble must return sections');
  assert.ok(Array.isArray(assembled && assembled.contexts), 'assemble must return contexts');
  const sections = assembled.sections.filter((item) => item && item.name === SECTION_NAME);
  const contexts = assembled.contexts.filter((item) => item && item.name === CONTEXT_NAME);
  assert.equal(sections.length, 1, `exactly one ${SECTION_NAME} section must be registered`);
  assert.equal(contexts.length, 1, `exactly one ${CONTEXT_NAME} context must be registered`);
  assert.equal(typeof sections[0].text, 'string', 'section text must resolve to a string');
  assert.equal(typeof contexts[0].text, 'string', 'context text must resolve to a string');
  return { section: sections[0].text, context: contexts[0].text };
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH ctx');
  if (role !== undefined) assert.equal(role, 'contextMemory', 'host role must be contextMemory');

  const { serviceName, service } = resolveService(ctx, assert);

  const baseline = await assembleView(ctx, assert);
  assert.equal(planLines(baseline.section).length, 0, 'no chunk plan may be rendered before a note is ingested');

  // Short note: one chunk, anchors replicated, one plan line.
  const shortChunks = await service.ingestNote(makeNote(20), ANCHORS);
  assert.ok(Array.isArray(shortChunks), 'ingestNote must return chunks');
  assert.equal(shortChunks.length, 1, 'a note below the budget must stay a single chunk');
  assert.deepEqual(shortChunks[0].metadata, ANCHORS);
  const shortView = await assembleView(ctx, assert);
  assert.equal(planLines(shortView.section).length, 1, 'a one-chunk note must render one plan line');

  // Long note: multiple chunks, exact slices, per-chunk anchors, plan parity.
  const snapshotBefore = await service.snapshot();
  assert.ok(snapshotBefore && snapshotBefore.config, 'snapshot must expose config');
  const budget = snapshotBefore.config.chunkTokens;
  assert.ok(Number.isInteger(budget) && budget > 0 && budget <= 768, 'chunkTokens must be a positive integer <= 768');
  assert.ok(Number.isInteger(snapshotBefore.config.contextWindow) && snapshotBefore.config.contextWindow >= 0);

  const note = makeNote(240);
  const chunks = await service.ingestNote(note, ANCHORS);
  assert.ok(chunks.length >= 2, 'a note above the budget must be split into multiple chunks');
  let previousEnd = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    assert.equal(chunk.index, index);
    assert.ok(chunk.text.length > 0, 'chunk text must not be empty');
    assert.equal(note.slice(chunk.start, chunk.end), chunk.text, 'chunk must be an exact slice of the note');
    assert.ok(chunk.start >= previousEnd, 'chunk spans must not overlap');
    assert.equal(note.slice(previousEnd, chunk.start).trim(), '', 'no non-whitespace text may be dropped between chunks');
    assert.ok(Number.isInteger(chunk.tokens) && chunk.tokens > 0 && chunk.tokens <= budget, 'chunk tokens must respect the budget');
    assert.deepEqual(chunk.metadata, ANCHORS, 'every chunk must carry the document anchors');
    previousEnd = chunk.end;
  }
  assert.equal(note.slice(previousEnd).trim(), '', 'chunks must cover the whole note');

  const longView = await assembleView(ctx, assert);
  const parsed = planLines(longView.section).map(parsePlanLine);
  assert.equal(parsed.length, chunks.length, 'the plan must render one line per chunk');
  parsed.forEach((line, index) => {
    assert.ok(line, `plan line ${index} must be parseable`);
    assert.equal(line.index, chunks[index].index);
    assert.equal(line.tokens, chunks[index].tokens);
    assert.equal(line.start, chunks[index].start);
    assert.equal(line.end, chunks[index].end);
  });
  for (const line of planLines(longView.section)) {
    assert.ok(line.includes(ANCHORS.admission) && line.includes(ANCHORS.discharge), 'each plan line must carry the date anchors');
  }
  assert.ok(longView.context.includes(ANCHORS.admission), 'the runtime context must carry the date anchors');

  // Entity tagging: <KEY> markers, offsets, and an exact +/- window context.
  const tagged = await service.tagChunk(0, [
    { start: 0, end: 4, label: 'pain' },
    { start: 5, end: 9, label: 'mild' },
  ]);
  assert.equal(tagged.tagged, `<1>pain</1> <2>mild</2>${chunks[0].text.slice(9)}`);
  assert.equal(tagged.tagged.replace(/<\/?\d+>/g, ''), chunks[0].text, 'stripping the markers must restore the chunk');
  assert.deepEqual(tagged.entities.map((entity) => entity.key), [1, 2]);
  const window = snapshotBefore.config.contextWindow;
  assert.equal(tagged.entities[0].context, chunks[0].text.slice(0, Math.min(chunks[0].text.length, 4 + window)));
  assert.equal(tagged.entities[1].context, chunks[0].text.slice(0, Math.min(chunks[0].text.length, 9 + window)));
  assert.equal(tagged.entities[0].start, 0);
  assert.equal(tagged.entities[0].end, 4);

  assert.throws(() => service.tagChunk(chunks.length, []), RangeError);
  assert.throws(() => service.tagChunk(0, [{ start: 0, end: 50, label: 'x' }, { start: 20, end: 60, label: 'y' }]), RangeError);
  assert.throws(() => service.ingestNote(42, ANCHORS), TypeError);

  // Cross-chunk dedupe plus longitudinal continuity.
  const aggregated = await service.aggregate([
    { label: 'Chest Pain', chunkIndex: 2, date: '2018-01-12' },
    { label: 'chest pain', chunkIndex: 0, date: '2018-01-09' },
    { label: 'Fever', chunkIndex: 1, date: null },
    { label: 'CHEST-PAIN', chunkIndex: 2, date: '2018-01-13' },
  ]);
  assert.equal(aggregated.length, 2, 'normalized keys must dedupe the entity');
  const chest = aggregated.find((entity) => entity.key === 'chest pain');
  assert.ok(chest, 'aggregate must expose the normalized key');
  assert.equal(chest.label, 'Chest Pain');
  assert.equal(chest.mentions, 3);
  assert.deepEqual(chest.chunkIndices, [0, 2]);
  assert.equal(chest.firstChunk, 0);
  assert.equal(chest.lastChunk, 2);
  assert.equal(chest.firstDate, '2018-01-09');
  assert.equal(chest.lastDate, '2018-01-13');
  const fever = aggregated.find((entity) => entity.key === 'fever');
  assert.ok(fever);
  assert.equal(fever.firstDate, null);
  assert.equal(fever.lastDate, null);
  assert.equal(aggregated[0].label, 'Chest Pain');

  const aggregateView = await assembleView(ctx, assert);
  const chestLines = aggregateView.section
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.includes('Chest Pain'));
  assert.equal(chestLines.length, 1, 'a deduplicated entity must render exactly one summary line');
  assert.ok(chestLines[0].includes('mentions=3'));
  assert.ok(chestLines[0].includes('2018-01-09') && chestLines[0].includes('2018-01-13'));
  assert.notEqual(aggregateView.section, longView.section);

  assert.throws(() => service.aggregate([{ label: 'x', chunkIndex: 0, date: '2018-02-30' }]), RangeError);
  assert.throws(() => service.aggregate([{ label: '   ', chunkIndex: 0 }]), RangeError);
  assert.throws(() => service.aggregate([{ label: 'x', chunkIndex: -1 }]), TypeError);

  // Oversized single sentence must still be hard-split losslessly.
  const hardNote = `${Array.from({ length: 900 }, () => 'abcd').join(' ')}.`;
  const hardChunks = await service.ingestNote(hardNote, ANCHORS);
  assert.ok(hardChunks.length >= 2, 'an oversized single sentence must be hard-split');
  assert.equal(
    hardChunks.map((chunk) => chunk.text).join(' ').replace(/\s+/g, ''),
    hardNote.replace(/\s+/g, ''),
    'hard splitting must not lose text',
  );

  // Reset must return the prompt registrations to the empty state.
  const empty = await service.ingestNote('', {});
  assert.equal(empty.length, 0, 'an empty note must not produce chunks');
  const emptyView = await assembleView(ctx, assert);
  assert.equal(planLines(emptyView.section).length, 0);
  assert.ok(!emptyView.section.includes(ANCHORS.admission), 'empty state must not keep stale anchors');
  await service.reset();
  const resetView = await assembleView(ctx, assert);
  assert.equal(planLines(resetView.section).length, 0, 'reset must clear the chunk plan');
  assert.ok(!resetView.section.includes(ANCHORS.admission), 'reset must clear the section anchors');
  assert.ok(!resetView.context.includes(ANCHORS.admission), 'reset must clear the context anchors');
  const finalSnapshot = await service.snapshot();
  assert.equal(finalSnapshot.chunks.length, 0);
  assert.equal(finalSnapshot.aggregated.length, 0);

  return { service: serviceName, chunks: chunks.length, hardChunks: hardChunks.length, sectionPresent: true };
}
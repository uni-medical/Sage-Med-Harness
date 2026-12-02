// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  apply,
  name,
  inject,
  PIPELINE_TOOL,
  estimateTokens,
  splitSentences,
  chunkNote,
  extractEntities,
  resolveDate,
  associateEntityDates,
  extractAttributes,
  dedupeEntities,
  toI2b2,
  exportRecords,
  runPipeline,
} from './index.mjs';

const FILLER =
  'The patient reports intermittent discomfort with exertion, relieved by rest, and the team continues to monitor vital signs closely. ';
const LEXICON = [
  { term: 'chest pain', canonical: 'Chest pain', type: 'finding' },
  { term: 'pneumonia', canonical: 'Pneumonia', type: 'finding' },
  { term: 'docetaxel', canonical: 'Docetaxel', type: 'medication' },
  { term: 'glucose', canonical: 'Glucose', type: 'lab' },
  { term: 'core needle biopsy', canonical: 'Core needle biopsy', type: 'procedure' },
];
const LONG_NOTE = [
  'Admission 2018-01-09.',
  'Discharge 2018-01-13.',
  'Patient denies chest pain.',
  FILLER.repeat(2),
  'Glucose 617 mg/dl on 2018-01-10.',
  FILLER.repeat(20),
  'Possible pneumonia.',
  FILLER.repeat(20),
  'Started docetaxel 6 mg/kg IV q3w.',
  'Core needle biopsy performed 3 days post admission.',
  'Chest pain resolved on Jan 11.',
].join(' ');
const SHORT_NOTE =
  'Glucose 617 mg/dl on 2019-03-02. Patient denies chest pain. Core needle biopsy performed 3 days post admission.';

test('token estimate handles ASCII and CJK', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('你好'), 2);
  assert.equal(estimateTokens(''), 0);
});

test('sentence splitter covers the whole note without gaps', () => {
  const pieces = splitSentences(LONG_NOTE);
  assert.ok(pieces.length > 5);
  assert.equal(pieces[0].start, 0);
  assert.equal(pieces.at(-1).end, LONG_NOTE.length);
  for (let i = 1; i < pieces.length; i += 1) assert.equal(pieces[i].start, pieces[i - 1].end);
});

test('chunking is contiguous, bounded, and carries anchors', () => {
  const chunks = chunkNote(LONG_NOTE, {
    maxTokens: 768,
    anchors: { admission: '2018-01-09', discharge: '2018-01-13' },
  });
  assert.ok(chunks.length >= 2);
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks.at(-1).end, LONG_NOTE.length);
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    assert.ok(chunk.tokens > 0 && chunk.tokens <= 768);
    assert.equal(LONG_NOTE.slice(chunk.start, chunk.end), chunk.text);
    assert.equal(chunk.anchors.admission, '2018-01-09');
    assert.equal(chunk.anchors.discharge, '2018-01-13');
    if (i > 0) assert.equal(chunk.start, chunks[i - 1].end);
  }
});

test('entities retain absolute offsets into the whole note', () => {
  const chunk = { index: 1, start: 3000, end: 4000, text: 'Possibly pneumonia and chest pain.' };
  const entities = extractEntities(chunk, { lexicon: LEXICON, contextWindow: 20 });
  assert.deepEqual(entities.map((entity) => entity.term), ['pneumonia', 'chest pain']);
  for (const entity of entities) {
    assert.equal(entity.absoluteOffset, 3000 + entity.offset);
    assert.equal(chunk.text.slice(entity.offset, entity.offset + entity.term.length), entity.term);
  }
});

test('relative dates are inferred from the current anchors', () => {
  assert.deepEqual(resolveDate('3 days post admission', { admission: '2018-01-09' }), {
    date: '2018-01-12',
    inferred: true,
    reason: 'relative',
  });
  assert.deepEqual(resolveDate('2018-01-10'), {
    date: '2018-01-10',
    inferred: false,
    reason: 'explicit',
  });
  assert.equal(resolveDate('3 days post admission', {}).date, null);
});

test('date association uses the entity sentence, not a neighbouring one', () => {
  const base = {
    term: 'glucose',
    context: 'Admission 2018-01-09. Glucose 617 mg/dl on 2018-01-10. Discharge 2018-01-13.',
  };
  assert.equal(associateEntityDates(base, {}).dates.start, '2018-01-10');
  const chest = {
    term: 'chest pain',
    context: 'Admission 2018-01-09. Patient denies chest pain. Discharge 2018-01-13.',
  };
  assert.equal(associateEntityDates(chest, {}).dates.start, null);
});

test('attribute extraction distinguishes negation, possibility, and medication details', () => {
  assert.equal(extractAttributes({ term: 'chest pain', context: 'Patient denies chest pain.' }).assertion, 'absent');
  assert.equal(extractAttributes({ term: 'pneumonia', context: 'Possible pneumonia.' }).assertion, 'possible');
  const medication = extractAttributes({
    term: 'docetaxel',
    context: 'Started docetaxel 6 mg/kg IV q3w.',
  });
  assert.equal(medication.value, 6);
  assert.equal(medication.unit, 'mg/kg');
  assert.equal(medication.route, 'iv');
  assert.equal(medication.frequency, 'q3w');
});

test('long pipeline merges repeated chest pain and resolves both date kinds', () => {
  const result = runPipeline(LONG_NOTE, {
    lexicon: LEXICON,
    anchors: { admission: '2018-01-09', discharge: '2018-01-13' },
    maxTokens: 768,
  });
  const byConcept = new Map(result.entities.map((entity) => [entity.canonical.toLowerCase(), entity]));
  const pain = byConcept.get('chest pain');
  assert.equal(pain.mentionCount, 2);
  assert.deepEqual(pain.chunkIndices, [0, result.chunkCount - 1]);
  assert.equal(byConcept.get('pneumonia').attributes.assertion, 'possible');
  assert.equal(byConcept.get('glucose').dates.start, '2018-01-10');
  assert.equal(byConcept.get('glucose').dates.inferred, false);
  assert.equal(byConcept.get('core needle biopsy').dates.start, '2018-01-12');
  assert.equal(byConcept.get('core needle biopsy').dates.inferred, true);
  const offsets = result.entities.map((entity) => entity.offset);
  assert.deepEqual(offsets, offsets.slice().sort((left, right) => left - right));
  for (const entity of result.entities) {
    assert.equal(LONG_NOTE.slice(entity.offset, entity.offset + entity.term.length).toLowerCase(), entity.term.toLowerCase());
  }
});

test('short pipeline follows a changed admission anchor', () => {
  const result = runPipeline(SHORT_NOTE, {
    lexicon: LEXICON,
    anchors: { admission: '2019-03-01' },
    maxTokens: 768,
  });
  assert.equal(result.chunkCount, 1);
  const byConcept = new Map(result.entities.map((entity) => [entity.canonical.toLowerCase(), entity]));
  assert.equal(byConcept.get('glucose').dates.start, '2019-03-02');
  assert.equal(byConcept.get('core needle biopsy').dates.start, '2019-03-04');
  assert.ok(exportRecords(result.entities, 'csv').includes('Glucose'));
});

test('i2b2 rows preserve inferred dates and mention counts', () => {
  const result = runPipeline(LONG_NOTE, {
    lexicon: LEXICON,
    anchors: { admission: '2018-01-09', discharge: '2018-01-13' },
  });
  const rows = toI2b2(result.entities);
  const glucose = rows.find((row) => row.concept_cd === 'Glucose');
  const pain = rows.find((row) => row.concept_cd === 'Chest pain');
  assert.equal(glucose.start_date, '2018-01-10');
  assert.equal(glucose.inferred, false);
  assert.equal(pain.mention_count, 2);
});

test('unsupported export format is a real error', () => {
  assert.throws(() => exportRecords([], 'xml'), RangeError);
});

test('apply registers a model-visible tool with a validated note schema', async () => {
  const registered = [];
  const fake = {
    agents: { setFactory(factory) { this.factory = factory; return () => {}; } },
    tools: { register(definition) { registered.push(definition); return () => {}; } },
    loader: { async import() { return { appendPluginRecord() {} }; } },
    effect(callback) { return callback(); },
  };
  apply(fake);
  assert.ok(fake.agents.factory);
  const tool = registered.find((entry) => entry.name === PIPELINE_TOOL);
  assert.ok(tool);
  assert.match(tool.description, /CLINES/i);
  assert.equal(tool.parameters.type, 'object');
  assert.equal(tool.parameters.properties.note.type, 'string');
  assert.ok(tool.parameters.required.includes('note'));
  const value = await tool.execute({ note: SHORT_NOTE, lexicon: LEXICON, anchors: { admission: '2019-03-01' }, format: 'csv' }, {});
  assert.equal(value.chunkCount, 1);
  assert.ok(String(value.export).includes('Glucose'));
  await assert.rejects(tool.execute({ note: SHORT_NOTE, format: 'xml' }, {}), RangeError);
  await assert.rejects(tool.execute({ lexicon: LEXICON }, {}), TypeError);
});

test('name and injected services are declared', () => {
  assert.equal(name, 'clines-pipeline-orchestrator');
  for (const service of ['agents', 'sessions', 'tools', 'llm', 'loader']) assert.ok(inject.includes(service));
});

/**
 * Native-host smoke check. It is exported for a host that already loaded this
 * plugin; the deterministic tests above do not need a DSH profile.
 */
export async function runtimeCheck(ctx, check = assert) {
  const sessionId = randomUUID();
  const created = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } });
  try {
    check.equal(created.agent.id, sessionId);
    check.equal(created.agent.session.header.id, sessionId);
    check.equal(ctx.agents.get(sessionId), created.agent);
    const definition = ctx.tools.definitions(created.agent).find((entry) => entry.name === PIPELINE_TOOL);
    check.ok(definition);
    check.equal(typeof created.agent.runMaintenance, 'function');
    check.equal(await created.agent.runMaintenance(async () => 'maintenance-ok'), 'maintenance-ok');
    const result = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'runtime-check',
        name: PIPELINE_TOOL,
        arguments: JSON.stringify({ note: SHORT_NOTE, lexicon: LEXICON, anchors: { admission: '2019-03-01' } }),
      }],
      signal: new AbortController().signal,
    });
    check.equal(result.results.length, 1);
    const entry = result.results[0].result;
    check.equal(entry.isError, false);
    const text = entry.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const canonical = JSON.parse(text);
    check.equal(canonical.chunkCount, 1);
  } finally {
    await created.dispose();
  }
}

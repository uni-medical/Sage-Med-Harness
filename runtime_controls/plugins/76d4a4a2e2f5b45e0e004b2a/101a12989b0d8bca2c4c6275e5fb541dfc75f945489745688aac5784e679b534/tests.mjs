// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSchemaGuidelineMemory,
  normalizeSql,
  splitGuidelineSentences,
  clampGuideline,
  classifyObservationError,
  apply,
  name,
  inject,
} from './index.mjs';

const PREFIX = 'emrAgentSchemaMemory';

function assembleText(assembly) {
  const sections = (assembly?.sections ?? []).map((s) => String(s?.text ?? ''));
  const contexts = (assembly?.contexts ?? []).map((c) => String(c?.text ?? ''));
  return { sections, contexts, text: [...contexts, ...sections].join('\n\n') };
}

function namedText(list, wanted) {
  const match = (list ?? []).find((item) => item?.name === wanted);
  return match ? String(match.text ?? '') : '';
}

function longGuideline(count) {
  return Array.from({ length: count }, (_, index) => `Fact ${String(index + 1).padStart(2, '0')} is recorded.`).join(' ');
}

test('normalizeSql collapses whitespace, punctuation and case', () => {
  assert.equal(normalizeSql('  SELECT  A , B\nFROM T ; '), 'select a,b from t');
  assert.equal(normalizeSql('  select   DISTINCT sex  from patients ; '), normalizeSql('SELECT DISTINCT sex FROM patients'));
});

test('normalizeSql handles null and undefined', () => {
  assert.equal(normalizeSql(null), '');
  assert.equal(normalizeSql(undefined), '');
});

test('splitGuidelineSentences splits on terminal punctuation', () => {
  const parts = splitGuidelineSentences('One. Two! Three?');
  assert.deepEqual(parts, ['One.', 'Two!', 'Three?']);
});

test('clampGuideline truncates to max sentences', () => {
  assert.equal(clampGuideline('A. B. C. D.', 2), 'A. B.');
  assert.equal(clampGuideline('A. B. C. D.', 10), 'A. B. C. D.');
  assert.equal(splitGuidelineSentences(clampGuideline(longGuideline(20), 15)).length, 15);
});

test('classifyObservationError distinguishes syntax and schema', () => {
  assert.equal(classifyObservationError('syntax error at or near "FROM"'), 'syntax');
  assert.equal(classifyObservationError('column "x" does not exist'), 'schema');
  assert.equal(classifyObservationError('some other failure'), 'other');
  assert.equal(classifyObservationError(''), null);
});

test('memory rejects duplicate observation SQL', () => {
  const m = createSchemaGuidelineMemory();
  const first = m.recordObservation({ sql: 'SELECT DISTINCT gender FROM patients', rows: [{ gender: 'M' }] });
  assert.equal(first.accepted, true);
  const second = m.recordObservation({ sql: 'select  distinct gender  from patients', rows: [{ gender: 'F' }] });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, 'duplicate-observation');
  assert.equal(m.snapshot().stats.duplicateObservations, 1);
  assert.equal(m.hasObservation('SELECT  DISTINCT gender FROM patients;'), true);
});

// Regression for the column-key mismatch: schema columns and observed row columns live
// in the same bare-name key space, so a seeded column plus seeded sample value is not new.
test('memory rejects observation with no new information', () => {
  const m = createSchemaGuidelineMemory();
  m.setSchema([{ name: 'patients', columns: [{ name: 'gender', samples: ['M', 'F'] }] }]);
  const res = m.recordObservation({ sql: 'SELECT gender FROM patients', rows: [{ gender: 'M' }] });
  assert.equal(res.accepted, false);
  assert.equal(res.reason, 'no-new-information');
  assert.equal(res.delta, '');
  assert.equal(m.snapshot().guideline, '');
});

test('memory accepts observation with new values and merges delta into guideline', () => {
  const m = createSchemaGuidelineMemory();
  m.setGuideline('Initial guideline.');
  const res = m.recordObservation({ sql: 'SELECT DISTINCT gender FROM patients', rows: [{ gender: 'M' }, { gender: 'F' }] });
  assert.equal(res.accepted, true);
  assert.ok(res.delta.length > 0);
  assert.ok(splitGuidelineSentences(res.delta).length <= 6);
  const snap = m.snapshot();
  assert.ok(snap.guideline.includes('Initial guideline.'));
  assert.ok(snap.guideline.includes('M'));
  assert.ok(splitGuidelineSentences(snap.guideline).length <= 15);
});

test('memory rejects invalid observation input', () => {
  const m = createSchemaGuidelineMemory();
  assert.equal(m.recordObservation(null).reason, 'invalid-observation');
  assert.equal(m.recordObservation({}).reason, 'missing-sql');
  assert.equal(m.recordObservation({ sql: '   ' }).reason, 'missing-sql');
});

test('filterNewQueries removes already executed queries', () => {
  const m = createSchemaGuidelineMemory();
  m.recordObservation({ sql: 'SELECT 1', rows: [{ a: 1 }] });
  const out = m.filterNewQueries(['select 1', 'SELECT 2']);
  assert.deepEqual(out, ['SELECT 2']);
});

test('addCandidates deduplicates and filterCandidatesByScore is threshold-inclusive', () => {
  const m = createSchemaGuidelineMemory({ similarityThreshold: 90 });
  const added = m.addCandidates([{ id: 1, label: 'Pulse' }, { id: 1, label: 'Pulse' }, { id: 2, label: 'Glucose' }]);
  assert.equal(added, 2);
  assert.equal(m.snapshot().candidates.length, 2);
  assert.equal(m.snapshot().similarityThreshold, 90);
  const kept = m.filterCandidatesByScore([
    { key: 'a', score: 95 },
    { key: 'b', score: 90 },
    { key: 'c', score: 89 },
    { key: 'd', score: 'not-a-number' },
  ]);
  assert.deepEqual(kept, [{ key: 'a', score: 95 }, { key: 'b', score: 90 }]);
});

test('setSchema records known columns and sample values', () => {
  const m = createSchemaGuidelineMemory();
  const n = m.setSchema([{ name: 'lab', columns: [{ name: 'itemid', samples: [50912, 50971] }] }]);
  assert.equal(n, 1);
  const snap = m.snapshot();
  assert.equal(snap.stats.knownColumns, 1);
  assert.equal(snap.stats.knownValues, 2);
});

test('error classes are accepted once and repeated classes are not new information', () => {
  const m = createSchemaGuidelineMemory();
  const first = m.recordObservation({ sql: 'SELECT missing_col FROM patients', error: 'column "missing_col" does not exist' });
  assert.equal(first.accepted, true);
  const second = m.recordObservation({ sql: 'SELECT other_missing_col FROM patients', error: 'column "other_missing_col" does not exist' });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, 'no-new-information');
  assert.deepEqual(m.snapshot().stats.knownErrors, ['schema']);
});

// Regression: at the 15-sentence cap an accepted delta must stay model-visible instead of
// being clipped away by the bounded working memory.
test('cap-boundary observation stays visible in the bounded guideline', () => {
  const m = createSchemaGuidelineMemory();
  m.setGuideline(longGuideline(20));
  assert.equal(splitGuidelineSentences(m.snapshot().guideline).length, 15);
  const res = m.recordObservation({
    sql: 'SELECT DISTINCT outcome_code FROM patients',
    rows: [{ outcome_code: 'outcome-code-99' }],
  });
  assert.equal(res.accepted, true);
  const snap = m.snapshot();
  assert.ok(splitGuidelineSentences(snap.guideline).length <= 15);
  assert.ok(snap.guideline.includes('outcome-code-99'));
  assert.ok(snap.guideline.includes('outcome_code'));
});

// Schema Update: an observation that names its table folds accepted discoveries into the
// selected-schema registry; the merged column/value then counts as known.
test('observation table metadata updates the selected schema', () => {
  const m = createSchemaGuidelineMemory();
  m.setSchema([{ name: 'patients', columns: [{ name: 'sex', samples: [21, 22] }] }]);
  const first = m.recordObservation({
    sql: 'SELECT DISTINCT ward FROM stays',
    table: 'stays',
    rows: [{ ward: 'ICU-A' }],
  });
  assert.equal(first.accepted, true);
  assert.equal(first.addedTable, true);
  assert.deepEqual(first.addedColumns, ['ward']);
  const snap = m.snapshot();
  const stays = snap.schema.find((t) => t.name === 'stays');
  assert.ok(stays, 'the observed table must be registered in the selected schema');
  assert.deepEqual(stays.columns.map((c) => c.name), ['ward']);
  assert.deepEqual(stays.columns[0].samples, ['ICU-A']);
  assert.ok(snap.schema.some((t) => t.name === 'patients'));

  const repeat = m.recordObservation({
    sql: 'SELECT DISTINCT ward FROM stays LIMIT 1',
    table: 'stays',
    rows: [{ ward: 'ICU-A' }],
  });
  assert.equal(repeat.accepted, false, 'the now-registered table column and value are no longer new');
  assert.equal(repeat.reason, 'no-new-information');
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('apply throws without systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
});

export async function runtimeCheck(ctx, assert, info) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'host must expose reflect.get()');

  const memory = ctx.reflect.get(`${PREFIX}.memory`);
  assert.ok(memory, 'memory service must be provided by plugin');

  memory.setRequest('Include only male ICU stays aged 19 to 29.');
  memory.addDocument({ name: 'manual', text: 'gender is stored as a numeric code.' });
  memory.setSchema([{ name: 'patients', columns: [{ name: 'gender', samples: ['1', '2'] }, { name: 'age', samples: [25] }] }]);
  memory.setGuideline('Gender codes are unknown.');

  const before = await ctx.systemPrompt.assemble({});
  const workingBefore = namedText(before.contexts, `${PREFIX}.workingMemory`);
  const sectionBefore = namedText(before.sections, `${PREFIX}.guideline`);
  assert.ok(workingBefore.includes('Include only male ICU stays aged 19 to 29.'), 'request must be visible');
  assert.ok(workingBefore.includes('gender is stored as a numeric code.'), 'documents must be visible');
  assert.ok(workingBefore.includes('patients(gender [1, 2], age [25])'), 'selected schema samples must be visible');
  assert.ok(workingBefore.includes('Schema guideline: Gender codes are unknown.'), 'guideline must be visible');
  assert.ok(sectionBefore.includes('Schema guideline (working memory):'), 'prefixed section must render the guideline');

  const noNew = memory.recordObservation({ sql: 'SELECT age FROM patients WHERE age = 25', rows: [{ age: 25 }] });
  assert.equal(noNew.accepted, false, 'schema-seeded column/value observations are not new information');
  assert.equal(noNew.reason, 'no-new-information');

  const accepted = memory.recordObservation({ sql: 'SELECT DISTINCT gender FROM patients', rows: [{ gender: '23' }] });
  assert.equal(accepted.accepted, true, 'novel observation must be accepted');
  assert.ok(splitGuidelineSentences(accepted.delta).length <= 6, 'delta must stay within 6 sentences');

  const duplicate = memory.recordObservation({ sql: 'select distinct gender from patients', rows: [{ gender: '24' }] });
  assert.equal(duplicate.accepted, false, 'duplicate observation must be rejected');
  assert.equal(duplicate.reason, 'duplicate-observation');
  assert.equal(memory.snapshot().stats.duplicateObservations, 1, 'duplicates are counted separately');

  const filtered = memory.filterNewQueries(['SELECT DISTINCT gender FROM patients', 'SELECT 1']);
  assert.deepEqual(filtered, ['SELECT 1'], 'executed queries must be filtered out');

  const added = memory.addCandidates([{ feature: 'Pulse', unit: 'bpm' }, { feature: 'Pulse', unit: 'bpm' }, { feature: 'Glucose', unit: 'mg/dL' }]);
  assert.equal(added, 2, 'duplicate candidate rows are stored once');
  const threshold = memory.snapshot().similarityThreshold;
  const kept = memory.filterCandidatesByScore([
    { key: 'pulse', score: 95 },
    { key: 'glucose', score: threshold },
    { key: 'other', score: threshold - 1 },
  ]);
  assert.deepEqual(kept.map((item) => item.key), ['pulse', 'glucose'], 'threshold filtering keeps scores at or above the configured threshold');

  const after = await ctx.systemPrompt.assemble({});
  const workingAfter = namedText(after.contexts, `${PREFIX}.workingMemory`);
  assert.ok(workingAfter.includes('23'), 'accepted value must become model-visible');
  assert.ok(workingAfter.includes('Previous observations ('), 'observation history must be visible');
  assert.ok(workingAfter.includes('Candidate memory (2)'), 'candidate memory must be visible');
  assert.ok(!workingAfter.includes('24'), 'duplicate observation rows never become model-visible');
  assert.notEqual(assembleText(before).text, assembleText(after).text, 'assembled prompt must change after memory update');

  const capGuideline = longGuideline(20);
  memory.setGuideline(capGuideline);
  assert.equal(splitGuidelineSentences(memory.snapshot().guideline).length, 15);
  const capAccepted = memory.recordObservation({
    sql: 'SELECT DISTINCT outcome_code FROM patients',
    rows: [{ outcome_code: 'outcome-code-99' }],
  });
  assert.equal(capAccepted.accepted, true);
  const capSnap = memory.snapshot();
  assert.ok(splitGuidelineSentences(capSnap.guideline).length <= 15, 'guideline stays capped');
  const capAssembly = await ctx.systemPrompt.assemble({});
  assert.ok(namedText(capAssembly.contexts, `${PREFIX}.workingMemory`).includes('outcome-code-99'),
    'accepted information must remain model-visible at the sentence cap');

  const tableUpdate = memory.recordObservation({
    sql: 'SELECT DISTINCT ward FROM stays',
    table: 'stays',
    rows: [{ ward: 'ICU-A' }],
  });
  assert.equal(tableUpdate.accepted, true, 'a new table from observation metadata is new information');
  assert.equal(tableUpdate.addedTable, true);
  const tableSnap = memory.snapshot();
  assert.ok(tableSnap.schema.some((table) => table.name === 'stays'), 'selected schema must be updated');
  assert.ok(tableSnap.stats.acceptedObservations >= 2);
  assert.ok(tableSnap.stats.rejectedObservations >= 1);
  const tableRepeat = memory.recordObservation({
    sql: 'SELECT DISTINCT ward FROM stays LIMIT 1',
    table: 'stays',
    rows: [{ ward: 'ICU-A' }],
  });
  assert.equal(tableRepeat.accepted, false, 'merged schema discovery is not new information on repeat');
}
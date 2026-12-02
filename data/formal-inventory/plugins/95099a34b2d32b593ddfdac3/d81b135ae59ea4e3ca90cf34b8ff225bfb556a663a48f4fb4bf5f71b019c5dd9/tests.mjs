// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  embedText,
  cosineSimilarity,
  therapyOverlap,
  createCaseMemory,
  SEGMENTS,
} from './index.mjs';

test('plugin declares name and systemPrompt injection', () => {
  assert.equal(name, 'hemaguide-case-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('embedText is deterministic and dimension-bounded', () => {
  const a = embedText('relapsed multiple myeloma after talquetamab', 64);
  const b = embedText('relapsed multiple myeloma after talquetamab', 64);
  assert.deepEqual(a, b);
  assert.equal(a.length, 64);
  assert.ok(a.some((v) => v !== 0));
});

test('embedText rejects empty text and bad dimensions', () => {
  assert.throws(() => embedText('', 64), TypeError);
  assert.throws(() => embedText('x', 4), RangeError);
  assert.throws(() => embedText('x', 5000), RangeError);
});

test('cosineSimilarity handles identical, orthogonal and invalid input', () => {
  assert.equal(cosineSimilarity([1, 0, 0], [1, 0, 0]), 1);
  assert.equal(cosineSimilarity([1, 0, 0], [0, 1, 0]), 0);
  assert.equal(cosineSimilarity([0, 0], [0, 0]), 0);
  assert.throws(() => cosineSimilarity([1, 2], [1]), RangeError);
  assert.throws(() => cosineSimilarity([1, Number.NaN], [1, 2]), TypeError);
});

test('therapyOverlap is symmetric and bounded', () => {
  assert.equal(therapyOverlap(['A', 'B'], ['a', 'b']), 1);
  assert.equal(therapyOverlap(['A'], ['B']), 0);
  assert.equal(therapyOverlap([], ['B']), 0);
  assert.equal(therapyOverlap(['A', 'B'], ['B']), 0.5);
});

test('indexCase requires identifying metadata and at least one segment', () => {
  const memory = createCaseMemory();
  assert.throws(() => memory.indexCase({}), TypeError);
  assert.throws(
    () => memory.indexCase({ documentId: 'd1', anonymousCaseNumber: 'c1', patientId: 'p1', segments: {} }),
    /at least one non-empty segment/,
  );
});

test('retrieve filters by entity and threshold', () => {
  const memory = createCaseMemory({ similarityThreshold: 0.5, maxSimilarCases: 2 });
  memory.indexCase({
    documentId: 'd1',
    anonymousCaseNumber: 'c1',
    patientId: 'p1',
    entity: 'MM',
    segments: { clinicalHistory: 'relapsed multiple myeloma after daratumumab', therapySummary: 'Dara-VTD' },
    priorTherapies: ['Dara-VTD'],
  });
  memory.indexCase({
    documentId: 'd2',
    anonymousCaseNumber: 'c2',
    patientId: 'p2',
    entity: 'DLBCL',
    segments: { clinicalHistory: 'relapsed diffuse large b-cell lymphoma after CAR-T' },
  });
  const result = memory.retrieve({ clinicalHistory: 'relapsed multiple myeloma after daratumumab', entity: 'MM' });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].documentId, 'd1');
  assert.equal(result.grounded, true);
});

test('retrieve without entity searches across all disease groups', () => {
  const memory = createCaseMemory({ similarityThreshold: 0.3 });
  memory.indexCase({
    documentId: 'd1', anonymousCaseNumber: 'c1', patientId: 'p1', entity: 'MM',
    segments: { clinicalHistory: 'plasma cell leukemia progressive disease' },
  });
  memory.indexCase({
    documentId: 'd2', anonymousCaseNumber: 'c2', patientId: 'p2', entity: 'DLBCL',
    segments: { clinicalHistory: 'plasma cell leukemia progressive disease' },
  });
  const result = memory.retrieve({ clinicalHistory: 'plasma cell leukemia progressive disease' });
  assert.equal(result.entity, null);
  assert.equal(result.matches.length, 2);
});

test('patient-level deduplication excludes other documents of the same patient', () => {
  const memory = createCaseMemory({ similarityThreshold: 0.3 });
  memory.indexCase({
    documentId: 'd1', anonymousCaseNumber: 'c1', patientId: 'p1', entity: 'MM',
    segments: { clinicalHistory: 'myeloma relapse after transplant' },
  });
  memory.indexCase({
    documentId: 'd2', anonymousCaseNumber: 'c2', patientId: 'p1', entity: 'MM',
    segments: { clinicalHistory: 'myeloma relapse after transplant' },
  });
  const result = memory.retrieve({
    clinicalHistory: 'myeloma relapse after transplant',
    excludePatientIds: ['p1'],
  });
  assert.equal(result.matches.length, 0);
  assert.equal(result.grounded, false);
});

test('over-retrieval then therapy-overlap reranking selects the closest precedent', () => {
  const memory = createCaseMemory({ similarityThreshold: 0.1, maxSimilarCases: 1, overRetrieveFactor: 3 });
  memory.indexCase({
    documentId: 'd1', anonymousCaseNumber: 'c1', patientId: 'p1', entity: 'MM',
    segments: { clinicalHistory: 'myeloma relapse after therapy' },
    priorTherapies: ['KRd'],
  });
  memory.indexCase({
    documentId: 'd2', anonymousCaseNumber: 'c2', patientId: 'p2', entity: 'MM',
    segments: { clinicalHistory: 'myeloma relapse after therapy' },
    priorTherapies: ['Dara-VTD', 'KRd'],
  });
  const result = memory.retrieve({
    clinicalHistory: 'myeloma relapse after therapy',
    entity: 'MM',
    priorTherapies: ['Dara-VTD', 'KRd'],
  });
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].documentId, 'd2');
  assert.equal(result.matches[0].therapyOverlap, 1);
});

test('guideline rendering reports missing entity and truncates long text', () => {
  const memory = createCaseMemory({ maxGuidelineChars: 10 });
  assert.match(memory.renderGuidelineContext(null), /No entity-specific guideline/);
  assert.match(memory.renderGuidelineContext('MM'), /No guideline flowchart is registered/);
  memory.setGuideline('MM', 'ABCDEFGHIJKLMNOP');
  const rendered = memory.renderGuidelineContext('MM');
  assert.ok(rendered.startsWith('ABCDEFGHIJ'));
  assert.match(rendered, /truncated/);
});

test('config validation rejects out-of-range values', () => {
  assert.throws(() => createCaseMemory({ similarityThreshold: 2 }), RangeError);
  assert.throws(() => createCaseMemory({ overRetrieveFactor: 0 }), RangeError);
  assert.throws(() => createCaseMemory({ maxSimilarCases: 0 }), RangeError);
  assert.throws(() => createCaseMemory({ embeddingDimensions: 4 }), RangeError);
  assert.throws(() => createCaseMemory('nope'), TypeError);
});

test('apply registers prefixed sections and contexts and exposes a service', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (key, value) => provided.set(key, value),
  };
  const service = apply(fakeCtx, { similarityThreshold: 0.3 });
  assert.equal(sections.length, 4);
  assert.equal(contexts.length, 2);
  for (const s of sections) assert.ok(s.name.startsWith('hemaguide-case-memory:'));
  for (const c of contexts) assert.ok(c.name.startsWith('hemaguide-case-memory:'));
  assert.ok(provided.has('hemaguide-case-memory'));
  service.indexCase({
    documentId: 'd1', anonymousCaseNumber: 'c1', patientId: 'p1', entity: 'MM',
    segments: { clinicalHistory: 'myeloma relapse after transplant' },
  });
  service.retrieve({ clinicalHistory: 'myeloma relapse after transplant', entity: 'MM' });
  const retrievalContext = contexts.find((c) => c.name === 'hemaguide-case-memory:retrieval');
  assert.match(retrievalContext.text(), /Retrieved 1 clinically similar case/);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt is required');
  const service = ctx['hemaguide-case-memory'];
  assert.ok(service, 'hemaguide-case-memory service must be provided');

  service.setGuideline('MM', 'MM flowchart: newly diagnosed -> VRd; relapsed -> Dara-VTD.');
  service.indexCase({
    documentId: 'runtime-doc-1',
    anonymousCaseNumber: 'runtime-case-1',
    patientId: 'runtime-patient-1',
    entity: 'MM',
    segments: {
      clinicalHistory: 'relapsed multiple myeloma after daratumumab and lenalidomide',
      primaryDiagnosis: 'multiple myeloma IgG kappa',
      expandedQuestion: 'which salvage regimen after daratumumab',
      therapySummary: 'Dara-VTD followed by autologous transplant',
    },
    priorTherapies: ['Dara-VTD'],
  });

  const result = service.retrieve({
    clinicalHistory: 'relapsed multiple myeloma after daratumumab and lenalidomide',
    entity: 'MM',
    priorTherapies: ['Dara-VTD'],
  });
  assert.equal(result.grounded, true, 'retrieval must find the indexed precedent');
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].anonymousCaseNumber, 'runtime-case-1');

  const assembled = await ctx.systemPrompt.assemble({});
  const allTexts = [
    ...(assembled.sections ?? []).map((s) => s.text),
    ...(assembled.contexts ?? []).map((c) => c.text),
  ];
  for (const text of allTexts) {
    assert.equal(typeof text, 'string', 'assembled prompt text must be a string');
  }
  const joined = allTexts.join('\n');
  assert.match(joined, /runtime-case-1/, 'retrieved case must appear in the assembled prompt');
  assert.match(joined, /MM flowchart/, 'guideline flowchart must appear in the assembled prompt');

  const missing = service.retrieve({
    clinicalHistory: 'acute lymphoblastic leukemia with no indexed precedent',
    entity: 'ALL',
  });
  assert.equal(missing.grounded, false, 'unmatched entity must report absent grounding');
  const afterMissing = await ctx.systemPrompt.assemble({});
  const missingTexts = [
    ...(afterMissing.sections ?? []).map((s) => s.text),
    ...(afterMissing.contexts ?? []).map((c) => c.text),
  ].join('\n');
  assert.match(missingTexts, /no case above the similarity threshold/, 'absence of grounding must be surfaced');

  service.removeCase('runtime-doc-1');
  assert.equal(service.size(), 0, 'removed case must no longer be indexed');
}

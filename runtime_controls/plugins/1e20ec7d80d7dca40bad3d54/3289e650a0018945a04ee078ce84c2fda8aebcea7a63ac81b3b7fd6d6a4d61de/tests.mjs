// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPatientRecord,
  cosineSimilarity,
  retrieveTopK,
  buildDoctorContext,
  buildMetaContext,
  createRollingContext,
  apply,
  CONTEXT_NAME,
} from './index.mjs';

test('buildPatientRecord orders demographics, logits and features deterministically', () => {
  const text = buildPatientRecord({
    logits: [{ model: 'AdaCare', value: 0.55 }, { model: 'RETAIN', value: 0.69 }],
    features: [{ feature: 'potassium', weight: 0.749, value: 3.11, unit: 'mmol/L' }],
    demographics: { sex: 'female', age: 46.33 },
  });
  assert.match(text, /age: 46\.33/);
  assert.match(text, /sex: female/);
  assert.match(text, /AdaCare: 0\.55/);
  assert.match(text, /RETAIN: 0\.69/);
  assert.match(text, /potassium: weight 0\.749, value 3\.11 mmol\/L/);
  assert.ok(text.indexOf('age:') < text.indexOf('AdaCare:'));
  assert.ok(text.indexOf('AdaCare:') < text.indexOf('potassium:'));
});

test('buildPatientRecord rejects malformed input', () => {
  assert.throws(() => buildPatientRecord(null), TypeError);
  assert.throws(() => buildPatientRecord({ logits: 'x', features: [] }), TypeError);
  assert.throws(() => buildPatientRecord({ logits: [{ model: 'A', value: NaN }], features: [] }), TypeError);
  assert.throws(() => buildPatientRecord({ logits: [], features: [{ feature: '', weight: 1 }] }), TypeError);
});

test('cosineSimilarity computes known values and handles zero vectors', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 1], [1, 1]), 1);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  const v = cosineSimilarity([1, 2, 3], [4, 5, 6]);
  assert.ok(Math.abs(v - 0.974631846) < 1e-6);
});

test('cosineSimilarity rejects invalid vectors', () => {
  assert.throws(() => cosineSimilarity([1], [1, 2]), RangeError);
  assert.throws(() => cosineSimilarity([], []), RangeError);
  assert.throws(() => cosineSimilarity([1, 'a'], [1, 2]), TypeError);
  assert.throws(() => cosineSimilarity('x', [1]), TypeError);
});

test('retrieveTopK ranks by similarity with deterministic tie-break', () => {
  const query = [1, 0];
  const corpus = [[0, 1], [1, 0], [1, 1], [1, 0]];
  const top = retrieveTopK(query, corpus, 2);
  assert.deepEqual(top.map((r) => r.index), [1, 3]);
  assert.equal(top[0].score, 1);
  const all = retrieveTopK(query, corpus, 10);
  assert.equal(all.length, 4);
});

test('retrieveTopK rejects invalid k and corpus', () => {
  assert.throws(() => retrieveTopK([1], [[1]], 0), RangeError);
  assert.throws(() => retrieveTopK([1], [[1]], 1.5), RangeError);
  assert.throws(() => retrieveTopK([1], 'x', 1), TypeError);
  assert.throws(() => retrieveTopK([1], [[1, 2]], 1), RangeError);
});

test('buildDoctorContext includes previous review, report and documents', () => {
  const text = buildDoctorContext({
    round: 1,
    previousReview: 'initial review',
    metaReport: 'meta report',
    documents: [{ title: 'CKD', text: 'acidosis text' }],
  });
  assert.match(text, /round 1/);
  assert.match(text, /initial review/);
  assert.match(text, /meta report/);
  assert.match(text, /Document \[0\] \(CKD\): acidosis text/);
});

test('buildDoctorContext rejects missing fields', () => {
  assert.throws(() => buildDoctorContext({ round: 0, previousReview: 'a', metaReport: 'b' }), RangeError);
  assert.throws(() => buildDoctorContext({ round: 1, previousReview: '', metaReport: 'b' }), TypeError);
  assert.throws(() => buildDoctorContext({ round: 1, previousReview: 'a', metaReport: 'b', documents: [{}] }), TypeError);
});

test('buildMetaContext lists all doctor statements', () => {
  const text = buildMetaContext({
    round: 2,
    previousReport: 'prior report',
    statements: [{ doctor: 'Doctor 0', text: 'agree' }, { doctor: 'Doctor 1', text: 'disagree' }],
  });
  assert.match(text, /round 2/);
  assert.match(text, /prior report/);
  assert.match(text, /- Doctor 0: agree/);
  assert.match(text, /- Doctor 1: disagree/);
});

test('buildMetaContext rejects invalid statements', () => {
  assert.throws(() => buildMetaContext({ round: 1, previousReport: 'r', statements: 'x' }), TypeError);
  assert.throws(() => buildMetaContext({ round: 1, previousReport: 'r', statements: [{ doctor: 'D' }] }), TypeError);
});

test('createRollingContext keeps only the latest round', () => {
  const ctx = createRollingContext({ topK: 2 });
  ctx.setPatientRecord('patient record');
  assert.match(ctx.render(), /No consultation round/);
  ctx.advance({ doctorReview: 'review 1', metaReport: 'report 1', documents: [{ text: 'doc1' }] });
  ctx.advance({ doctorReview: 'review 2', metaReport: 'report 2', documents: [{ text: 'doc2' }] });
  const snap = ctx.snapshot();
  assert.equal(snap.round, 2);
  assert.equal(snap.lastDoctorReview, 'review 2');
  assert.equal(snap.lastMetaReport, 'report 2');
  assert.equal(snap.lastDocuments.length, 1);
  const rendered = ctx.render();
  assert.match(rendered, /review 2/);
  assert.doesNotMatch(rendered, /review 1/);
  assert.match(rendered, /doc2/);
  assert.doesNotMatch(rendered, /doc1/);
});

test('createRollingContext validates topK and advance payload', () => {
  assert.throws(() => createRollingContext({ topK: 0 }), RangeError);
  const ctx = createRollingContext();
  assert.throws(() => ctx.advance({ doctorReview: '', metaReport: 'r' }), TypeError);
  assert.throws(() => ctx.setPatientRecord(''), TypeError);
});

test('apply registers a prefixed context whose text reflects live state', () => {
  const registered = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context: (spec) => registered.push(spec),
    },
    provide: (key, value) => { provided[key] = value; },
  };
  const service = apply(fakeCtx, { topK: 2 });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, CONTEXT_NAME);
  assert.ok(CONTEXT_NAME.startsWith('colacare-context:'));
  assert.equal(typeof registered[0].text, 'function');
  assert.match(registered[0].text(), /No consultation round/);
  service.setPatientRecord('patient record');
  service.advance({ doctorReview: 'r1', metaReport: 'm1', documents: [] });
  assert.match(registered[0].text(), /r1/);
  assert.equal(provided.colacareContext, service);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'runtime ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble must exist');

  // The native self-check runs inside a profile where this Entry is already
  // installed as a plugin (cordis.patch.yml), so its apply() has registered the
  // context and provided the service. Calling apply(ctx) again would register a
  // duplicate prompt context name and throw; verify the installed wiring instead.
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('colacareContext')
    : typeof ctx.get === 'function'
      ? ctx.get('colacareContext')
      : undefined;
  assert.ok(service, 'installed host must expose the colacareContext service');
  for (const method of ['setPatientRecord', 'advance', 'retrieve', 'snapshot', 'render']) {
    assert.equal(typeof service[method], 'function', `installed service must provide ${method}()`);
  }

  const before = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before.contexts), 'assemble must return contexts array');
  const beforeEntry = before.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(beforeEntry, 'installed context must appear in assembled contexts');
  assert.equal(typeof beforeEntry.text, 'string', 'assembled context text must be a string');
  assert.ok(beforeEntry.text.startsWith('ColaCare rolling consultation context:'), 'assembled context must carry the rolling pack header');
  assert.ok(!beforeEntry.text.includes('runtime patient record'), 'patient record must not leak into the prompt before it is recorded');

  service.setPatientRecord('runtime patient record');
  const round = service.advance({
    doctorReview: 'runtime doctor review',
    metaReport: 'runtime meta report',
    documents: [{ title: 'RuntimeDoc', text: 'runtime document body' }],
  });
  assert.equal(round, service.snapshot().round, 'advance must return the new round number');

  const after = await ctx.systemPrompt.assemble({});
  const afterEntry = after.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(afterEntry, 'context must still be present after state update');
  assert.equal(typeof afterEntry.text, 'string');
  assert.match(afterEntry.text, /runtime patient record/);
  assert.match(afterEntry.text, /runtime doctor review/);
  assert.match(afterEntry.text, /runtime meta report/);
  assert.match(afterEntry.text, /RuntimeDoc/);
  assert.notEqual(afterEntry.text, beforeEntry.text, 'assembled text must change after state update');

  const topK = service.snapshot().topK;
  const ranked = service.retrieve([1, 0], [[0, 1], [1, 0], [1, 1]]);
  assert.equal(ranked.length, Math.min(topK, 3), 'retrieve must honour the configured top-K');
  assert.equal(ranked[0].index, 1, 'retrieve must rank the aligned vector first');
  assert.equal(ranked[0].score, 1, 'aligned vector scores exactly 1');

  assert.throws(() => service.retrieve([1], [[1, 2]]), RangeError);
  assert.throws(() => service.advance({ doctorReview: '', metaReport: 'x' }), TypeError);
}

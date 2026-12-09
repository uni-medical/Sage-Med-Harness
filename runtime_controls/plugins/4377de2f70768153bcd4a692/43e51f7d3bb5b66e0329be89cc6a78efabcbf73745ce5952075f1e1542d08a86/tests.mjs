// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  name,
  inject,
  __test__,
} from './index.mjs';

const {
  normalizeText,
  tokenize,
  cosineSimilarity,
  normalizeConfig,
  createWorkingMemory,
  createExperienceMemory,
  SECTION_NAME,
  CONTEXT_NAME,
  SERVICE_KEY,
} = __test__;

test('exports name, inject and apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('normalizeText lowercases and strips punctuation', () => {
  assert.equal(normalizeText('  Cough, FEVER!  '), 'cough fever');
  assert.equal(normalizeText(''), '');
});

test('tokenize splits on whitespace after normalization', () => {
  assert.deepEqual(tokenize('Chest X-ray, fever'), ['chest', 'x', 'ray', 'fever']);
  assert.deepEqual(tokenize('   '), []);
});

test('cosineSimilarity is 1 for identical token bags', () => {
  assert.ok(Math.abs(cosineSimilarity(['a', 'b'], ['a', 'b']) - 1) < 1e-9);
});

test('cosineSimilarity is 0 for disjoint token bags', () => {
  assert.equal(cosineSimilarity(['a'], ['b']), 0);
});

test('cosineSimilarity is 0 for empty input', () => {
  assert.equal(cosineSimilarity([], ['a']), 0);
  assert.equal(cosineSimilarity(['a'], []), 0);
});

test('normalizeConfig clamps out-of-range values', () => {
  const cfg = normalizeConfig({ topGuides: -5, topCases: 999, delta: 5, maxEvidence: 0 });
  assert.equal(cfg.topGuides, 0);
  assert.equal(cfg.topCases, 50);
  assert.equal(cfg.delta, 1);
  assert.equal(cfg.maxEvidence, 1);
});

test('normalizeConfig uses defaults for non-numeric input', () => {
  const cfg = normalizeConfig({ topGuides: 'x', delta: null });
  assert.equal(cfg.topGuides, 3);
  assert.equal(cfg.delta, 0.15);
});

test('working memory deduplicates evidence by normalized key', () => {
  const wm = createWorkingMemory(normalizeConfig({}));
  const added = wm.addEvidence(['Cough', 'cough', 'Fever']);
  assert.deepEqual(added, ['Cough', 'Fever']);
  assert.equal(wm.snapshot().evidence.length, 2);
});

test('working memory rejects empty evidence without partial mutation', () => {
  const wm = createWorkingMemory(normalizeConfig({}));
  assert.throws(() => wm.addEvidence(['   ']), TypeError);
  assert.throws(() => wm.addEvidence([42]), TypeError);
  assert.throws(() => wm.addEvidence(['valid', {}]), TypeError);
  assert.deepEqual(wm.snapshot().evidence, [], 'a rejected batch must not be partially applied');
});

test('working memory merges hypotheses keeping max confidence and support count', () => {
  const wm = createWorkingMemory(normalizeConfig({}));
  wm.updateHypotheses([{ text: 'Pneumonia', confidence: 0.4 }]);
  wm.updateHypotheses([{ text: 'pneumonia', confidence: 0.7 }]);
  const snap = wm.snapshot();
  assert.equal(snap.hypotheses.length, 1);
  assert.equal(snap.hypotheses[0].confidence, 0.7);
  assert.equal(snap.hypotheses[0].support, 2);
});

test('working memory rejects invalid hypothesis confidence', () => {
  const wm = createWorkingMemory(normalizeConfig({}));
  assert.throws(() => wm.updateHypotheses([{ text: 'X', confidence: Number.NaN }]), TypeError);
  assert.equal(wm.snapshot().hypotheses.length, 0);
});

test('working memory records trajectory with increasing step', () => {
  const wm = createWorkingMemory(normalizeConfig({}));
  assert.equal(wm.recordAction('perceive'), 1);
  assert.equal(wm.recordAction('hypothesize'), 2);
  const snap = wm.snapshot();
  assert.equal(snap.step, 2);
  assert.deepEqual(snap.trajectory.map((t) => t.action), ['perceive', 'hypothesize']);
});

test('working memory rejects empty action', () => {
  const wm = createWorkingMemory(normalizeConfig({}));
  assert.throws(() => wm.recordAction(''), TypeError);
  assert.equal(wm.snapshot().step, 0);
});

test('working memory evicts oldest evidence beyond maxEvidence', () => {
  const wm = createWorkingMemory(normalizeConfig({ maxEvidence: 2 }));
  wm.addEvidence(['a', 'b', 'c']);
  assert.deepEqual(wm.snapshot().evidence, ['b', 'c']);
});

test('experience memory retrieves guides by cosine similarity', () => {
  const em = createExperienceMemory(
    normalizeConfig({ topGuides: 2 }),
    ['fever cough pneumonia guideline', 'fracture bone guideline', 'cough fever infection'],
    [],
  );
  const guides = em.retrieveGuides('cough fever', 2);
  assert.equal(guides.length, 2);
  assert.ok(guides[0].score >= guides[1].score);
  assert.ok(guides.every((g) => g.score > 0));
});

test('experience memory returns empty for empty query', () => {
  const em = createExperienceMemory(normalizeConfig({}), ['a b'], []);
  assert.deepEqual(em.retrieveGuides('', 3), []);
  assert.deepEqual(em.retrieveCases('', 3), []);
});

test('experience memory rejects malformed cases', () => {
  assert.throws(() => createExperienceMemory(normalizeConfig({}), [], [{ diagnosis: 'x' }]), TypeError);
  assert.throws(() => createExperienceMemory(normalizeConfig({}), [], [{ evidence: [] }]), TypeError);
});

test('missing evidence excludes present items and respects delta', () => {
  const em = createExperienceMemory(
    normalizeConfig({ topCases: 2, delta: 0.1 }),
    [],
    [
      { diagnosis: 'pneumonia', evidence: ['cough', 'fever', 'chest xray'] },
      { diagnosis: 'pneumonia infection', evidence: ['cough', 'fever', 'sputum culture'] },
    ],
  );
  const missing = em.missingEvidence('cough fever pneumonia', ['cough'], 2, 0.1);
  const keys = missing.map((m) => m.key);
  assert.ok(!keys.includes('cough'));
  assert.ok(keys.includes('fever'));
  assert.ok(missing.every((m) => m.importance > 0.1));
});

test('missing evidence returns empty when delta is high', () => {
  const em = createExperienceMemory(
    normalizeConfig({}),
    [],
    [{ diagnosis: 'pneumonia', evidence: ['cough', 'fever'] }],
  );
  const missing = em.missingEvidence('cough pneumonia', [], 1, 0.99);
  assert.deepEqual(missing, []);
});

test('loadCorpus installs host-provided corpus and updates stats', () => {
  const em = createExperienceMemory(normalizeConfig({}), [], []);
  assert.deepEqual(em.stats(), { guideCount: 0, caseCount: 0 });
  em.loadCorpus({
    guides: ['cough fever guideline'],
    cases: [{ diagnosis: 'pneumonia', evidence: ['cough', 'fever'] }],
  });
  assert.deepEqual(em.stats(), { guideCount: 1, caseCount: 1 });
  assert.equal(em.retrieveGuides('cough', 1)[0].text, 'cough fever guideline');
  assert.equal(em.retrieveCases('cough', 1)[0].diagnosis, 'pneumonia');
});

test('loadCorpus rejects a malformed payload without destroying the corpus', () => {
  const em = createExperienceMemory(normalizeConfig({}), ['cough guideline'], []);
  assert.throws(() => em.loadCorpus({ guides: ['ok'], cases: [{ diagnosis: 'x' }] }), TypeError);
  assert.deepEqual(em.stats(), { guideCount: 1, caseCount: 0 });
  assert.equal(em.retrieveGuides('cough', 1)[0].text, 'cough guideline');
});

test('apply registers prefixed section, context and service', () => {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const ctx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context(spec) { contexts.push(spec); },
    },
    provide(key, value) { provided.set(key, value); },
  };
  const service = apply(ctx, {
    guides: ['fever cough pneumonia'],
    cases: [{ diagnosis: 'pneumonia', evidence: ['cough', 'fever'] }],
  });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.ok(provided.has(SERVICE_KEY));
  assert.equal(provided.get(SERVICE_KEY), service);
  assert.equal(typeof service.loadCorpus, 'function');
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null, {}), TypeError);
});

test('apply section text reflects live working memory updates', () => {
  const sections = [];
  const ctx = {
    systemPrompt: {
      section(spec) { sections.push(spec); },
      context() {},
    },
    provide() {},
  };
  const service = apply(ctx, {
    cases: [{ diagnosis: 'pneumonia', evidence: ['cough', 'fever', 'chest xray'] }],
  });
  const before = sections[0].text();
  assert.ok(!before.includes('Cough'));
  service.addEvidence(['Cough']);
  service.updateHypotheses([{ text: 'Pneumonia', confidence: 0.6 }]);
  service.recordAction('perceive');
  const after = sections[0].text();
  assert.ok(after.includes('Cough'));
  assert.ok(after.includes('Pneumonia'));
  assert.ok(after.includes('perceive'));
  assert.ok(after.includes('Potentially missing evidence'));
});

test('apply context text reflects retrieved guides and cases', () => {
  const contexts = [];
  const ctx = {
    systemPrompt: {
      section() {},
      context(spec) { contexts.push(spec); },
    },
    provide() {},
  };
  const service = apply(ctx, {
    guides: ['cough fever pneumonia guideline'],
    cases: [{ diagnosis: 'pneumonia', evidence: ['cough', 'fever'] }],
  });
  service.addEvidence(['cough', 'fever']);
  const text = contexts[0].text();
  assert.ok(text.includes('cough fever pneumonia guideline'));
  assert.ok(text.includes('pneumonia'));
});

export async function runtimeCheck(ctx, assert, meta = {}) {
  // These assertions run against the plugin instance the real Profile already installed.
  // Re-applying the plugin here would register the same service a second time and break
  // the native contract, so the public service handle is read back instead.
  const { entryId, role } = meta && typeof meta === 'object' ? meta : {};
  if (role !== undefined) assert.equal(role, 'contextMemory');
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0);

  assert.ok(ctx, 'runtime ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'assemble must exist');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx must expose ctx.reflect.get');
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `service ${SERVICE_KEY} must be provided by the installed plugin`);

  for (const method of ['addEvidence', 'updateHypotheses', 'recordAction', 'snapshot', 'retrieveGuides', 'retrieveCases', 'missingEvidence', 'loadCorpus', 'reset', 'stats']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  // The corpus is a host-supplied input; load it through the public entry point.
  // If the profile was installed without a corpus, restore that empty install-time state
  // afterwards so this self-check does not shadow a later host-provided corpus.
  const hadCorpus = service.stats().guideCount > 0 || service.stats().caseCount > 0;
  service.loadCorpus({
    guides: ['zzselftoken cough fever pneumonia guideline', 'fracture bone guideline'],
    cases: [
      { diagnosis: 'zzselftoken pneumonia', evidence: ['zzselftoken cough', 'zzselftoken fever', 'zzselftoken chest xray'] },
    ],
  });
  const stats = service.stats();
  assert.equal(stats.guideCount, 2, 'loadCorpus must install guides');
  assert.equal(stats.caseCount, 1, 'loadCorpus must install cases');

  service.reset();
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(baseline.sections), 'sections must be an array');
  assert.ok(Array.isArray(baseline.contexts), 'contexts must be an array');
  const baselineSection = baseline.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(baselineSection, 'working memory section must be registered');
  assert.equal(typeof baselineSection.text, 'string');
  assert.match(baselineSection.text, /## Working memory/);
  assert.match(baselineSection.text, /Step: 0/);
  assert.ok(!baselineSection.text.includes('zzselftoken cough'), 'baseline must not contain added evidence');

  service.addEvidence(['zzselftoken Cough', 'zzselftoken Fever']);
  service.updateHypotheses([{ text: 'zzselftoken Pneumonia', confidence: 0.7 }]);
  service.recordAction('perceive');

  const updated = await ctx.systemPrompt.assemble({});
  const updatedSection = updated.sections.find((s) => s.name === SECTION_NAME);
  assert.ok(updatedSection, 'working memory section must still be present');
  assert.ok(updatedSection.text.includes('zzselftoken Cough'), 'added evidence must appear in the assembled prompt');
  assert.match(updatedSection.text, /zzselftoken Pneumonia \(confidence=0\.70, support=1\)/);
  assert.match(updatedSection.text, /- \[1\] perceive/);
  assert.match(updatedSection.text, /Potentially missing evidence/);
  assert.match(updatedSection.text, /\(importance=0\.\d{3}\)/);

  const contextEntry = updated.contexts.find((c) => c.name === CONTEXT_NAME);
  assert.ok(contextEntry, 'experience memory context must be registered');
  assert.ok(contextEntry.text.includes('zzselftoken cough fever pneumonia guideline'), 'retrieved guide must appear');
  assert.match(contextEntry.text, /diagnosis: zzselftoken pneumonia/);

  // Assembled context must be re-evaluated per call, not snapshotted at registration time.
  const beforeLiveAppend = updatedSection.text;
  service.addEvidence(['zzselftoken sputum culture positive']);
  const afterLiveAppend = await ctx.systemPrompt.assemble({});
  const liveSection = afterLiveAppend.sections.find((s) => s.name === SECTION_NAME);
  assert.notEqual(liveSection.text, beforeLiveAppend, 'assembled text must change after new evidence');
  assert.ok(liveSection.text.includes('zzselftoken sputum culture positive'));

  const snapshotBefore = service.snapshot();
  assert.throws(() => service.addEvidence(['   ']), TypeError);
  assert.throws(() => service.addEvidence([{}]), TypeError);
  assert.throws(() => service.recordAction(''), TypeError);
  assert.throws(() => service.updateHypotheses([{ text: 'broken', confidence: Number.NaN }]), TypeError);
  const snapshotAfter = service.snapshot();
  assert.deepEqual(snapshotAfter, snapshotBefore, 'rejected input must not mutate shared state');

  service.reset();
  assert.equal(service.snapshot().step, 0);
  const resetSection = (await ctx.systemPrompt.assemble({})).sections.find((s) => s.name === SECTION_NAME);
  assert.equal(resetSection.text, baselineSection.text, 'reset must restore the baseline board');

  if (!hadCorpus) {
    service.loadCorpus({ guides: [], cases: [] });
    assert.equal(service.stats().guideCount, 0, 'self-check must not leave a corpus behind');
  }
}
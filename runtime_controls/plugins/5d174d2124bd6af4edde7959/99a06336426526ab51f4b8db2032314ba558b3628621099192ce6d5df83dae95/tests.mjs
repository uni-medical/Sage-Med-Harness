// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeExtraction,
  classifyTumorBoardType,
  decideRoute,
  resolveDegradation,
  validateAggregation,
  createPipeline,
  name,
  inject
} from './index.mjs';

const SERVICE = 'hemaguidePipelineService';
const SECTION = 'hemaguidePipeline.trace';

test('plugin metadata', () => {
  assert.equal(name, 'hemaguide-pipeline-orchestration');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeExtraction fills missing fields with n/a', () => {
  const out = normalizeExtraction({ primaryDiagnosis: 'MM', age: 68 });
  assert.equal(out.clinical.primaryDiagnosis, 'MM');
  assert.equal(out.clinical.age, '68');
  assert.equal(out.clinical.ecog, 'n/a');
  assert.equal(Object.keys(out.clinical).length, 9);
  assert.equal(Object.keys(out.molecular).length, 3);
  assert.deepEqual(out.molecular.variants, []);
  assert.deepEqual(out.molecular.fish, []);
  assert.deepEqual(out.molecular.molecularRecommendations, []);
  assert.equal(out.entity, null);
});

test('normalizeExtraction reads nested molecular appendix', () => {
  const out = normalizeExtraction({
    entity: 'MM',
    primaryDiagnosis: 'Multiple myeloma IgG kappa',
    molecular: { variants: [{ gene: 'BRAF', protein: 'p.N581I' }], fish: [{ probe: 't(4;14)', positive: true }] }
  });
  assert.equal(out.entity, 'MM');
  assert.equal(out.molecular.variants.length, 1);
  assert.equal(out.molecular.variants[0].gene, 'BRAF');
  assert.equal(out.molecular.fish.length, 1);
  assert.equal(out.molecular.fish[0].probe, 't(4;14)');
  assert.deepEqual(out.molecular.molecularRecommendations, []);
});

test('normalizeExtraction still accepts flat molecular keys', () => {
  const out = normalizeExtraction({ entity: 'MM', variants: [{ gene: 'NRAS' }] });
  assert.equal(out.molecular.variants.length, 1);
  assert.equal(out.molecular.variants[0].gene, 'NRAS');
});

test('normalizeExtraction rejects non-object', () => {
  assert.throws(() => normalizeExtraction(null), TypeError);
  assert.throws(() => normalizeExtraction('x'), TypeError);
  assert.throws(() => normalizeExtraction([]), TypeError);
});

test('classifyTumorBoardType deterministic cases', () => {
  assert.equal(classifyTumorBoardType({ expandedQuestion: 'second opinion please', priorTherapyLines: 3 }), 'second_opinion');
  assert.equal(classifyTumorBoardType({ expandedQuestion: 'refractory disease', priorTherapyLines: 2 }), 'refractory');
  assert.equal(classifyTumorBoardType({ expandedQuestion: 'relapsed after CAR-T', priorTherapyLines: 4 }), 'relapse');
  assert.equal(classifyTumorBoardType({ expandedQuestion: 'newly diagnosed AML', priorTherapyLines: 0 }), 'initial_diagnosis');
  assert.equal(classifyTumorBoardType({ expandedQuestion: 'maintenance follow-up', priorTherapyLines: 2 }), 'routine_follow_up');
  assert.equal(classifyTumorBoardType({ expandedQuestion: 'unclear', priorTherapyLines: 1 }), 'relapse');
});

test('classifyTumorBoardType rejects non-object', () => {
  assert.throws(() => classifyTumorBoardType(undefined), TypeError);
});

test('decideRoute forces molecular when molecular data present', () => {
  const r = decideRoute({ entity: 'MM', molecular: { variants: [{ gene: 'BRAF' }] }, knownEntities: ['MM'], suggestedMode: 'guideline' });
  assert.equal(r.mode, 'molecular');
  assert.equal(r.forced, true);
  assert.equal(r.reason, 'molecular_data_present');
});

test('decideRoute forces molecular for FISH-only findings', () => {
  const r = decideRoute({ entity: 'MM', molecular: { fish: [{ probe: 't(4;14)', positive: true }] }, knownEntities: ['MM'], suggestedMode: 'guideline' });
  assert.equal(r.mode, 'molecular');
  assert.equal(r.forced, true);
});

test('decideRoute forces advanced for unknown entity', () => {
  const r = decideRoute({ entity: 'UnknownThing', molecular: {}, knownEntities: ['MM'], suggestedMode: 'guideline' });
  assert.equal(r.mode, 'advanced');
  assert.equal(r.forced, true);
  assert.equal(r.reason, 'unknown_entity_fallback');
  assert.equal(r.entityKnown, false);
});

test('decideRoute honors valid suggested mode', () => {
  const r = decideRoute({ entity: 'MM', molecular: {}, knownEntities: ['MM'], suggestedMode: 'guideline' });
  assert.equal(r.mode, 'guideline');
  assert.equal(r.forced, false);
});

test('decideRoute rejects invalid suggested mode', () => {
  const r = decideRoute({ entity: 'MM', molecular: {}, knownEntities: ['MM'], suggestedMode: 'bogus' });
  assert.equal(r.mode, 'advanced');
  assert.equal(r.reason, 'invalid_or_missing_route');
});

test('decideRoute rejects non-object', () => {
  assert.throws(() => decideRoute(42), TypeError);
});

test('resolveDegradation cascade', () => {
  assert.deepEqual(resolveDegradation({ caseMemoryHits: 0, literatureHits: 0 }), { degraded: true, reason: 'no sources', grounded: false });
  assert.deepEqual(resolveDegradation({ caseMemoryHits: 2, literatureHits: 0 }), { degraded: false, reason: null, grounded: true });
  assert.deepEqual(resolveDegradation({ caseMemoryHits: 2, literatureHits: 1, allSourcesIrrelevant: true }), { degraded: true, reason: 'all sources irrelevant', grounded: false });
  assert.deepEqual(resolveDegradation({ synthesisError: true }), { degraded: true, reason: 'LLM synthesis error', grounded: false });
});

test('resolveDegradation rejects non-object', () => {
  assert.throws(() => resolveDegradation(null), TypeError);
});

test('validateAggregation accepts and rejects', () => {
  assert.equal(validateAggregation({ decision: 'd', reason: 'r' }).valid, true);
  assert.equal(validateAggregation({ decision: '', reason: 'r' }).valid, false);
  assert.equal(validateAggregation({ decision: 'd', reason: '   ' }).valid, false);
  assert.equal(validateAggregation({ decision: 'd', reason: 'r', molecularReport: 5 }).valid, false);
  assert.throws(() => validateAggregation('x'), TypeError);
});

test('createPipeline enforces stage order', () => {
  const p = createPipeline({ knownEntities: ['MM'] });
  assert.throws(() => p.enrich({}), /expected stage enrich/);
  assert.throws(() => p.route({}), /expected stage route/);
  p.extract({ entity: 'MM', primaryDiagnosis: 'MM' });
  p.enrich({ expandedQuestion: 'relapsed MM', priorTherapyLines: 3 });
  const route = p.route({ suggestedMode: 'advanced' });
  assert.equal(route.mode, 'advanced');
  p.execute({ caseMemoryHits: 1 });
  const agg = p.aggregate({ decision: 'd', reason: 'r' });
  assert.equal(agg.temperature, 0.3);
  assert.equal(p.stage, 'done');
  assert.equal(p.trace.length, 5);
  assert.throws(() => p.aggregate({ decision: 'd', reason: 'r' }), /expected stage aggregate/);
});

test('createPipeline forces molecular and records degradation', () => {
  const p = createPipeline({ knownEntities: ['MM'] });
  p.extract({ entity: 'MM', molecular: { variants: [{ gene: 'NRAS' }] } });
  p.enrich({ expandedQuestion: 'progressive disease', priorTherapyLines: 5 });
  const route = p.route({ suggestedMode: 'guideline' });
  assert.equal(route.mode, 'molecular');
  const exec = p.execute({ caseMemoryHits: 0, literatureHits: 0 });
  assert.equal(exec.degradation.reason, 'no sources');
  const agg = p.aggregate({ decision: 'd', reason: 'r', molecularReport: 'report' });
  assert.equal(agg.degraded, true);
  assert.equal(agg.degradationReason, 'no sources');
  assert.equal(agg.molecularReport, 'report');
});

test('createPipeline rejects invalid aggregation', () => {
  const p = createPipeline();
  p.extract({});
  p.enrich({});
  p.route({});
  p.execute({});
  assert.throws(() => p.aggregate({ decision: '', reason: '' }), /invalid aggregation output/);
  assert.throws(() => p.aggregate({ decision: 'd', reason: 'r', molecularReport: 5 }), /invalid aggregation output/);
  const recovered = p.aggregate({ decision: 'd', reason: 'r' });
  assert.equal(recovered.decision, 'd');
  assert.equal(p.stage, 'done');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH context');
  assert.equal(typeof ctx.reflect, 'object', 'real context must expose reflect');

  // Use the service installed by the host profile; never re-apply the plugin here
  // (a second apply would be rejected as a duplicate service registration).
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', 'installed profile must register ' + SERVICE);
  for (const method of ['create', 'get', 'dispose', 'list']) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' must exist');
  }

  const created = [];
  const track = (run) => {
    created.push(run);
    return run;
  };

  const main = track(service.create({ knownEntities: ['MM', 'AML', 'DLBCL'] }));
  const extraction = main.pipeline.extract({
    entity: 'MM',
    primaryDiagnosis: 'Multiple myeloma IgG kappa',
    age: 68,
    ecog: 2,
    priorTherapies: 'KRD; TALQ',
    molecular: { variants: [{ gene: 'BRAF', protein: 'p.N581I' }] }
  });
  assert.equal(Object.keys(extraction.clinical).length, 9, 'clinical schema has nine fields');
  assert.equal(extraction.molecular.variants.length, 1, 'nested molecular variant is kept');
  main.pipeline.enrich({ expandedQuestion: 'second opinion: relapsed MM after talquetamab', priorTherapyLines: 5 });
  const route = main.pipeline.route({ suggestedMode: 'guideline' });
  assert.equal(route.mode, 'molecular', 'molecular data forces molecular mode inside a real pipeline');
  main.pipeline.execute({ caseMemoryHits: 0, literatureHits: 0 });
  const agg = main.pipeline.aggregate({
    decision: 'BRAF/MEK inhibition within a clinical trial',
    reason: 'likely oncogenic variant, no precedent retrieved',
    molecularReport: 'BRAF p.N581I: likely oncogenic'
  });
  assert.equal(agg.degraded, true, 'no sources degrades the aggregation');
  assert.equal(agg.degradationReason, 'no sources');

  const unknown = track(service.create({ knownEntities: ['MM', 'AML'] }));
  unknown.pipeline.extract({ entity: 'NotAnEntity' });
  unknown.pipeline.enrich({});
  const forced = unknown.pipeline.route({ suggestedMode: 'guideline' });
  assert.equal(forced.mode, 'advanced', 'unknown entity forced to advanced');
  assert.equal(forced.reason, 'unknown_entity_fallback');

  const assembled = await ctx.systemPrompt.assemble({});
  const section = (assembled.sections || []).find((s) => s.name === SECTION);
  assert.ok(section, 'trace section registered');
  assert.equal(typeof section.text, 'string', 'section text resolved to string');
  assert.ok(section.text.includes(main.id), 'trace section reflects live pipeline id');
  assert.ok(section.text.includes('molecular'), 'trace section reflects routing mode');
  assert.ok(section.text.includes('no sources'), 'trace section reflects degradation reason');

  const invalid = track(service.create({ knownEntities: ['MM'] }));
  assert.throws(() => invalid.pipeline.extract(null), TypeError, 'rejects invalid extraction input');
  assert.throws(() => invalid.pipeline.route({}), /expected stage route/, 'rejects stage skipping');

  for (const run of created) service.dispose(run.id);
  assert.equal(service.get(main.id), null, 'disposed pipeline not retrievable');
  assert.ok(!service.list().includes(main.id), 'disposed pipeline leaves the listing');
}
// LOCKED: false
// LOCKED: false
//
// Install-time tests for the deterministic evaluation-feedback plugin.
// `node --test` exercises the pure functions and the tool contract directly.
// `runtimeCheck(ctx, assert)` runs against the real host that installed the
// plugin: it reads the registered service and dispatches through the actual
// tool registry. No fake host context is constructed.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name as pluginName,
  inject,
  apply,
  scoreDiagnosis,
  estimateCost,
  cohenKappa,
  createToolDefinition,
  createService,
} from './index.mjs';

const ALL_FIVE = { coreEntity: 5, etiology: 5, site: 5, specificity: 5, completeness: 5 };
const MINOR = { coreEntity: 5, etiology: 4, site: 5, specificity: 4, completeness: 5 };
const MAJOR = { coreEntity: 5, etiology: 3, site: 5, specificity: 5, completeness: 5 };
const CBC = 'complete blood count';

test('plugin declares a cordis surface and registers service + tool', () => {
  assert.equal(typeof pluginName, 'string');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

test('rubric: perfect, minor and major scores with the >=4 gate', () => {
  const perfect = scoreDiagnosis({ candidate: 'acute appendicitis', reference: 'acute appendicitis', dimensions: ALL_FIVE });
  assert.equal(perfect.score, 5);
  assert.equal(perfect.passed, true);
  assert.equal(perfect.threshold, 4);
  assert.deepEqual(perfect.dimensions, ALL_FIVE);
  assert.equal(perfect.candidate, 'acute appendicitis');
  assert.equal(perfect.reference, 'acute appendicitis');

  const minor = scoreDiagnosis({ candidate: 'acute appendicitis with perforation', reference: 'acute appendicitis', dimensions: MINOR });
  assert.equal(minor.score, 4);
  assert.equal(minor.passed, true);

  const major = scoreDiagnosis({ candidate: 'acute cholecystitis', reference: 'acute appendicitis', dimensions: MAJOR });
  assert.equal(major.score, 3);
  assert.equal(major.passed, false);
});

test('rubric: invalid dimensions are rejected, never clamped', () => {
  assert.throws(
    () => scoreDiagnosis({ candidate: 'x', reference: 'y', dimensions: { ...ALL_FIVE, etiology: 6 } }),
    /etiology/,
  );
  assert.throws(
    () => scoreDiagnosis({ candidate: 'x', reference: 'y', dimensions: { ...ALL_FIVE, site: 4.5 } }),
    /site/,
  );
  assert.throws(
    () => scoreDiagnosis({ candidate: 'x', reference: 'y', dimensions: { coreEntity: 5 } }),
    /etiology/,
  );
  assert.throws(
    () => scoreDiagnosis({ candidate: 'x', reference: 'y', dimensions: { ...ALL_FIVE, madeUp: 5 } }),
    /madeUp/,
  );
});

test('cost: one mapped test yields a five-digit code, positive price and $300 visit', () => {
  const one = estimateCost({ tests: [CBC] });
  assert.equal(one.visits, 1);
  assert.equal(one.lineItems.length, 1);
  assert.equal(one.lineItems[0].request, CBC);
  assert.match(one.lineItems[0].code, /^\d{5}$/);
  const price = one.lineItems[0].priceUsd;
  assert.ok(Number.isFinite(price) && price > 0);
  assert.deepEqual(one.unmatched, []);
  assert.equal(one.needsManualPricing, false);
  assert.equal(one.testsUsd, price);
  assert.equal(one.visitsUsd, 300);
  assert.equal(one.totalUsd, price + 300);
});

test('cost: unmatched requests are flagged, not charged as zero', () => {
  const price = estimateCost({ tests: [CBC] }).lineItems[0].priceUsd;
  const mixed = estimateCost({ tests: [CBC, 'Fictional assay ZX-999'], visits: 2 });
  assert.equal(mixed.lineItems.length, 1);
  assert.equal(mixed.testsUsd, price);
  assert.deepEqual(mixed.unmatched, ['Fictional assay ZX-999']);
  assert.equal(mixed.needsManualPricing, true);
  assert.equal(mixed.visits, 2);
  assert.equal(mixed.visitsUsd, 600);
  assert.equal(mixed.totalUsd, price + 600);
});

test('cost: duplicates are charged, empty orders still pay a visit, estimator is deterministic', () => {
  const price = estimateCost({ tests: [CBC] }).lineItems[0].priceUsd;
  const duplicate = estimateCost({ tests: [CBC, CBC] });
  assert.equal(duplicate.lineItems.length, 2);
  assert.equal(duplicate.testsUsd, 2 * price);

  const empty = estimateCost({ tests: [] });
  assert.equal(empty.testsUsd, 0);
  assert.equal(empty.needsManualPricing, false);
  assert.equal(empty.totalUsd, 300);

  assert.deepEqual(estimateCost({ tests: [CBC] }), estimateCost({ tests: [CBC] }));
  assert.throws(() => estimateCost({ tests: CBC }), /tests/);
  assert.throws(() => estimateCost({ tests: [CBC], visits: 0 }), /visits/);
});

test('kappa: hand-computed perfect, mixed and systematic-disagreement fixtures', () => {
  const perfect = cohenKappa({ pairs: [
    { scorer: 5, reference: 5 }, { scorer: 4, reference: 4 },
    { scorer: 1, reference: 1 }, { scorer: 5, reference: 5 },
  ] });
  assert.equal(perfect.n, 4);
  assert.equal(perfect.threshold, 4);
  assert.equal(perfect.observedAgreement, 1);
  assert.equal(perfect.expectedAgreement, 0.625);
  assert.equal(perfect.kappa, 1);
  assert.equal(perfect.scorerPassRate, 0.75);
  assert.equal(perfect.referencePassRate, 0.75);

  const mixed = cohenKappa({ pairs: [
    { scorer: 5, reference: 5 }, { scorer: 4, reference: 5 }, { scorer: 5, reference: 4 },
    { scorer: 4, reference: 4 }, { scorer: 5, reference: 5 }, { scorer: 4, reference: 5 },
    { scorer: 3, reference: 3 }, { scorer: 2, reference: 3 }, { scorer: 1, reference: 2 },
    { scorer: 2, reference: 5 },
  ] });
  assert.equal(mixed.n, 10);
  assert.ok(Math.abs(mixed.observedAgreement - 0.9) < 1e-12);
  assert.ok(Math.abs(mixed.expectedAgreement - 0.54) < 1e-12);
  assert.ok(Math.abs(mixed.kappa - 0.36 / 0.46) < 1e-12);
  assert.ok(Math.abs(mixed.scorerPassRate - 0.6) < 1e-12);
  assert.ok(Math.abs(mixed.referencePassRate - 0.7) < 1e-12);

  const disagree = cohenKappa({ pairs: [
    { scorer: 5, reference: 2 }, { scorer: 1, reference: 5 },
    { scorer: 5, reference: 2 }, { scorer: 1, reference: 5 },
  ] });
  assert.equal(disagree.observedAgreement, 0);
  assert.equal(disagree.kappa, -1);
});

test('kappa: out-of-range ratings and too-few pairs are rejected', () => {
  assert.throws(
    () => cohenKappa({ pairs: [{ scorer: 6, reference: 5 }, { scorer: 5, reference: 4 }] }),
    /scorer/,
  );
  assert.throws(() => cohenKappa({ pairs: [] }), /at least 2/);
  assert.throws(() => cohenKappa({ pairs: [{ scorer: 5, reference: 5 }] }), /at least 2/);
});

test('tool: schema is a model-visible object schema with the three actions', () => {
  const definition = createToolDefinition(createService());
  assert.equal(definition.name, 'diagnosis_evaluation');
  assert.equal(definition.parameters.type, 'object');
  assert.ok(definition.parameters.required.includes('action'));
  assert.deepEqual([...definition.parameters.properties.action.enum].sort(), ['cost', 'kappa', 'score']);
  for (const field of ['candidate', 'reference', 'dimensions', 'tests', 'visits', 'pairs']) {
    assert.ok(definition.parameters.properties[field], `schema must expose ${field}`);
  }
  assert.ok(definition.output && definition.output.schema);
});

test('tool: execute delegates to the same pure functions and surfaces errors', async () => {
  const definition = createToolDefinition(createService());
  const scored = await definition.execute({ action: 'score', candidate: 'x', reference: 'y', dimensions: MAJOR });
  assert.deepEqual(scored, scoreDiagnosis({ candidate: 'x', reference: 'y', dimensions: MAJOR }));

  const costed = await definition.execute({ action: 'cost', tests: [CBC], visits: 2 });
  assert.deepEqual(costed, estimateCost({ tests: [CBC], visits: 2 }));

  await assert.rejects(
    () => definition.execute({ action: 'score', candidate: 'x', reference: 'y', dimensions: { ...ALL_FIVE, etiology: 6 } }),
    /etiology/,
  );
  await assert.rejects(() => definition.execute({ action: 'nope' }), /action/);
});

// ---------------------------------------------------------------------------
// Real-host runtime check (install-time). Never builds a fake ctx.
// ---------------------------------------------------------------------------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function readToolValue(result) {
  if (result && result.value !== undefined) return result.value;
  return JSON.parse(textOf(result && result.content));
}

async function dispatch(ctx, assert, input, id) {
  const call = { type: 'tool-call', id: `install-${id}`, name: 'diagnosis_evaluation', arguments: JSON.stringify(input) };
  const batch = await ctx.tools.execute({ calls: [call], signal: new AbortController().signal });
  assert.ok(batch && Array.isArray(batch.results), 'tool registry must return batch results');
  assert.equal(batch.results.length, 1);
  const settled = batch.results[0];
  assert.equal(settled.callId, call.id);
  assert.ok(settled.result && typeof settled.result === 'object', 'dispatch must return a result payload');
  return settled.result;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  const service = ctx.reflect.get('diagnosisEvaluation');
  assert.ok(service && typeof service === 'object', 'the plugin must register diagnosisEvaluation');
  for (const method of ['score', 'estimateCost', 'cohenKappa']) {
    assert.equal(typeof service[method], 'function', `diagnosisEvaluation.${method} must be callable`);
  }

  const major = await service.score({ candidate: 'acute cholecystitis', reference: 'acute appendicitis', dimensions: MAJOR });
  assert.equal(major.score, 3, 'min aggregation must cap the major-error rubric at 3');
  assert.equal(major.passed, false);

  const one = await service.estimateCost({ tests: [CBC] });
  assert.equal(one.lineItems.length, 1);
  assert.match(String(one.lineItems[0].code), /^\d{5}$/);
  assert.equal(one.totalUsd, one.testsUsd + 300);

  const kappa = await service.cohenKappa({ pairs: [
    { scorer: 5, reference: 5 }, { scorer: 4, reference: 4 },
    { scorer: 1, reference: 1 }, { scorer: 5, reference: 5 },
  ] });
  assert.equal(kappa.kappa, 1);

  const schema = ctx.tools.schemas().find((candidate) => candidate.name === 'diagnosis_evaluation');
  assert.ok(schema, 'the host must expose the diagnosis_evaluation tool');
  assert.equal(schema.parameters.type, 'object');
  assert.ok(schema.parameters.required.includes('action'));
  assert.deepEqual([...schema.parameters.properties.action.enum].sort(), ['cost', 'kappa', 'score']);

  const scored = await dispatch(ctx, assert, { action: 'score', candidate: 'x', reference: 'y', dimensions: MAJOR }, 'score');
  assert.equal(scored.isError, false, textOf(scored.content).slice(0, 300));
  const scoredValue = readToolValue(scored);
  assert.equal(scoredValue.score, 3);
  assert.equal(scoredValue.passed, false);
  assert.deepEqual(scoredValue.dimensions, MAJOR);

  const costed = await dispatch(ctx, assert, { action: 'cost', tests: [CBC, 'Fictional assay ZX-999'], visits: 2 }, 'cost');
  assert.equal(costed.isError, false);
  const costedValue = readToolValue(costed);
  assert.equal(costedValue.needsManualPricing, true);
  assert.equal(costedValue.totalUsd, costedValue.testsUsd + 600);

  const invalid = await dispatch(ctx, assert, { action: 'score', candidate: 'x', reference: 'y', dimensions: { ...ALL_FIVE, etiology: 6 } }, 'invalid');
  assert.equal(invalid.isError, true, 'an out-of-range rubric must be a tool error');
  assert.ok(textOf(invalid.content).length > 0);
}
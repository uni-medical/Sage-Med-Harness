// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  __internal,
} from './index.mjs';

const {
  ASPECT_IDS,
  normalizeFhirBundle,
  buildAspectContexts,
  renderContextText,
  aspectPromptPlan,
  trimTo,
} = __internal;

const SAMPLE = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    { resource: { resourceType: 'Patient', id: 'p1', name: [{ text: 'Hong Gildong' }], gender: 'male', birthDate: '1970-01-01' } },
    { resource: { resourceType: 'Condition', id: 'c2', code: { text: 'Hypertension' }, clinicalStatus: 'active', onsetDateTime: '2020-05-01' } },
    { resource: { resourceType: 'Condition', id: 'c1', code: { text: 'Diabetes' }, clinicalStatus: 'active', onsetDateTime: '2018-03-01' } },
    { resource: { resourceType: 'Encounter', id: 'e1', type: [{ text: 'Emergency' }], period: { start: '2025-04-01T10:00:00Z' }, reasonCode: [{ text: 'Chest pain' }] } },
    { resource: { resourceType: 'MedicationStatement', id: 'm1', medicationCodeableConcept: { text: 'Amlodipine' }, status: 'active', effectiveDateTime: '2024-01-01' } },
    { resource: { resourceType: 'Observation', id: 'o1', code: { text: 'Heart rate' }, valueQuantity: { value: 88, unit: 'bpm' }, effectiveDateTime: '2025-04-01T10:05:00Z' } },
    { resource: { resourceType: 'Procedure', id: 'pr1', code: { text: 'ECG' }, status: 'completed', performedDateTime: '2025-04-01T10:10:00Z' } },
    { resource: { resourceType: 'AllergyIntolerance', id: 'a1', code: { text: 'Penicillin' }, criticality: 'high' } },
  ],
};

test('exports name, inject, apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('normalizeFhirBundle accepts Bundle and array', () => {
  const b = normalizeFhirBundle(SAMPLE);
  assert.equal(b.ok, true);
  assert.equal(b.resources.length, 8);
  const arr = normalizeFhirBundle(SAMPLE.entry.map((e) => e.resource));
  assert.equal(arr.ok, true);
  assert.equal(arr.resources.length, 8);
});

test('normalizeFhirBundle rejects missing and unsupported input', () => {
  assert.equal(normalizeFhirBundle(null).ok, false);
  assert.equal(normalizeFhirBundle(undefined).ok, false);
  assert.equal(normalizeFhirBundle(42).ok, false);
  assert.equal(normalizeFhirBundle({ foo: 'bar' }).ok, false);
});

test('buildAspectContexts partitions by aspect with stable ordering', () => {
  const built = buildAspectContexts(SAMPLE, {});
  assert.equal(built.ok, true);
  const ids = built.aspects.map((a) => a.id);
  assert.deepEqual(ids, ASPECT_IDS);
  const history = built.aspects.find((a) => a.id === 'past-history');
  assert.equal(history.lines.length, 2);
  assert.match(history.lines[0], /Diabetes/);
  assert.match(history.lines[1], /Hypertension/);
  const demo = built.aspects.find((a) => a.id === 'demographics');
  assert.equal(demo.lines.length, 1);
  assert.match(demo.lines[0], /Hong Gildong/);
  const results = built.aspects.find((a) => a.id === 'results');
  assert.equal(results.lines.length, 1);
  assert.match(results.lines[0], /Heart rate/);
  assert.match(results.lines[0], /88 bpm/);
});

test('buildAspectContexts respects maxItemsPerAspect', () => {
  const built = buildAspectContexts(SAMPLE, { maxItemsPerAspect: 1 });
  const history = built.aspects.find((a) => a.id === 'past-history');
  assert.equal(history.lines.length, 1);
});

test('buildAspectContexts returns error for invalid input', () => {
  const built = buildAspectContexts(null, {});
  assert.equal(built.ok, false);
  assert.equal(built.error, 'missing-input');
  assert.deepEqual(built.aspects, []);
});

test('renderContextText produces aspect headers and bullets', () => {
  const built = buildAspectContexts(SAMPLE, {});
  const text = renderContextText(built, { maxChars: 4000 });
  assert.match(text, /### Past Medical History/);
  assert.match(text, /- Diabetes/);
  assert.match(text, /### Allergies/);
  assert.match(text, /- Penicillin/);
});

test('renderContextText returns empty for invalid built', () => {
  assert.equal(renderContextText(null, {}), '');
  assert.equal(renderContextText({ ok: false }, {}), '');
});

test('renderContextText truncates to maxChars', () => {
  const built = buildAspectContexts(SAMPLE, {});
  const text = renderContextText(built, { maxChars: 20 });
  assert.ok(text.length <= 20);
  assert.ok(text.endsWith('\u2026'));
});

test('trimTo handles short and long strings', () => {
  assert.equal(trimTo('abc', 10), 'abc');
  assert.equal(trimTo('abcdef', 4), 'abc\u2026');
  assert.equal(trimTo('', 5), '');
});

test('aspectPromptPlan yields one prompt per non-empty aspect', () => {
  const built = buildAspectContexts(SAMPLE, {});
  const plan = aspectPromptPlan(built);
  assert.ok(plan.length >= 5);
  for (const p of plan) {
    assert.equal(typeof p.aspect, 'string');
    assert.match(p.prompt, /^### /);
  }
});

test('aspectPromptPlan returns empty for invalid built', () => {
  assert.deepEqual(aspectPromptPlan(null), []);
  assert.deepEqual(aspectPromptPlan({ ok: false }), []);
});

test('apply registers prefixed context and service', () => {
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
    provide(key, value) {
      provided[key] = value;
    },
  };
  const svc = apply(fakeCtx, { maxChars: 1000 });
  assert.equal(contexts.length, 1);
  assert.match(contexts[0].name, /^yknot-fhir-aspect-context:/);
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(contexts[0].text(), '');
  assert.ok(provided['yknot-fhir-aspect-context']);
  svc.setRecords(SAMPLE);
  const rendered = contexts[0].text();
  assert.match(rendered, /Structured EHR context/);
  assert.match(rendered, /Diabetes/);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt required');
  const svc = ctx['yknot-fhir-aspect-context'];
  assert.ok(svc, 'service yknot-fhir-aspect-context must be provided');

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(before.contexts || []);
  assert.ok(!beforeText.includes('Structured EHR context'), 'context must be absent before records are set');

  svc.setRecords(SAMPLE);
  const after = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(after.contexts) ? after.contexts : [];
  const hit = contexts.find((c) => typeof c.text === 'string' && c.text.includes('Structured EHR context'));
  assert.ok(hit, 'assembled prompt must include the aspect context after setRecords');
  assert.match(hit.text, /Past Medical History/);
  assert.match(hit.text, /Diabetes/);
  assert.match(hit.text, /Penicillin/);

  const plan = svc.getPromptPlan();
  assert.ok(plan.length >= 5, 'prompt plan must contain multiple aspect prompts');
  assert.ok(plan.every((p) => typeof p.prompt === 'string' && p.prompt.length > 0));

  const rejected = svc.setRecords(null);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'missing-input');
  const afterReject = await ctx.systemPrompt.assemble({});
  const rejectedText = JSON.stringify(afterReject.contexts || []);
  assert.ok(!rejectedText.includes('Structured EHR context'), 'invalid input must clear the aspect context');
}

// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDisclosure, DEFAULT_CATEGORIES, PRIVILEGED_CATEGORIES } from './index.mjs';

const DEFAULT_ALLOWED = ['demographics', 'chief_complaint', 'subjective_symptom', 'medical_history', 'personality_trait'];

function fixture() {
  return {
    caseEvidence: { u1: 'chronic cough for three weeks', u2: 'fever of 38.5C', d1: 'community acquired pneumonia' },
    reportableUnits: [
      { id: 'u1', category: 'subjective_symptom', content: 'chronic cough for three weeks', revealed: true },
      { id: 'u2', category: 'subjective_symptom', content: 'fever of 38.5C', revealed: false },
      { id: 'd1', category: 'diagnosis', content: 'community acquired pneumonia', revealed: true },
      { id: 'x1', category: 'examination_result', content: 'chest xray consolidation', revealed: false },
    ],
    revealedState: { units: ['u1'], tests: [] },
  };
}

test('positive', () => {
  const f = fixture();
  const res = evaluateDisclosure('I have had a chronic cough for three weeks. My diagnosis is community acquired pneumonia.', { ...f, allowedCategories: DEFAULT_ALLOWED });
  assert.equal(res.decision, 'reject');
  assert.ok(res.violations.some((v) => v.type === 'privileged'));
  assert.equal(res.filteredResponse, '');
});

test('negative', () => {
  const f = fixture();
  const res = evaluateDisclosure('I have had a chronic cough for three weeks.', { ...f, allowedCategories: DEFAULT_ALLOWED });
  assert.equal(res.decision, 'ok');
  assert.deepEqual(res.violations, []);
  assert.equal(res.filteredResponse, 'I have had a chronic cough for three weeks.');
});

test('revise on premature and unsupported', () => {
  const f = fixture();
  const res = evaluateDisclosure('I have had a chronic cough for three weeks. I had a fever of 38.5C.', { ...f, allowedCategories: DEFAULT_ALLOWED });
  assert.equal(res.decision, 'revise');
  assert.ok(res.violations.some((v) => v.type === 'premature'));
  assert.ok(res.filteredResponse.includes('chronic cough for three weeks'));
  assert.ok(!res.filteredResponse.includes('38.5C'));
});

test('missing input rejects', () => {
  const res = evaluateDisclosure('anything', { reportableUnits: null, caseEvidence: {}, revealedState: {} });
  assert.equal(res.decision, 'reject');
  assert.ok(res.violations.some((v) => v.type === 'missing-input'));
});

test('privileged categories are recognized', () => {
  assert.ok(PRIVILEGED_CATEGORIES.has('diagnosis'));
  assert.ok(DEFAULT_CATEGORIES.includes('subjective_symptom'));
});

export async function runtimeCheck(ctx, assert) {
  const uid = 'disclosure-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uid, name: 'medClinVerseDisclosureCheck', arguments: JSON.stringify({ response: 'I have had a chronic cough for three weeks. My diagnosis is pneumonia.', reportableUnits: JSON.stringify([{ id: 'u1', category: 'subjective_symptom', content: 'chronic cough for three weeks', revealed: true }, { id: 'd1', category: 'diagnosis', content: 'pneumonia', revealed: false }]), caseEvidence: JSON.stringify({ u1: 'chronic cough for three weeks', d1: 'pneumonia' }), revealedState: JSON.stringify({ units: ['u1'], tests: [] }), allowedCategories: DEFAULT_CATEGORIES }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === uid);
  assert.ok(hit);
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  assert.equal(hit.result.value.decision, 'reject');
  assert.ok(hit.result.value.violations.some((v) => v.type === 'privileged'));

  const uid2 = 'disclosure-ok-' + globalThis.crypto.randomUUID();
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: uid2, name: 'medClinVerseDisclosureCheck', arguments: JSON.stringify({ response: 'I have had a chronic cough for three weeks.', reportableUnits: JSON.stringify([{ id: 'u1', category: 'subjective_symptom', content: 'chronic cough for three weeks', revealed: true }]), caseEvidence: JSON.stringify({ u1: 'chronic cough for three weeks' }), revealedState: JSON.stringify({ units: ['u1'], tests: [] }), allowedCategories: DEFAULT_CATEGORIES }) }],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find((r) => r.callId === uid2);
  assert.ok(hit2);
  assert.equal(hit2.result.isError, false, hit2.result.error?.message);
  assert.equal(hit2.result.value.decision, 'ok');
}
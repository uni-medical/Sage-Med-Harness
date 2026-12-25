// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemory, applyMemoryUpdate, buildContextView, renderContextText } from './index.mjs';
function expectThrow(fn, message) {
  let didThrow = false;
  try { fn(); } catch { didThrow = true; }
  assert.ok(didThrow, message);
}
test('positive', () => {
  const requirement = 'canonical-note: initial criteria';
  const config = 'retrieval-config: one';
  let memory = createMemory();
  memory = applyMemoryUpdate(memory, {
    requirement: requirement,
    retrievalConfig: config,
    candidates: ['p-alpha', 'p-beta'],
    results: { 'p-alpha': { label: 'keep' }, 'p-beta': { label: 'keep' } }
  });
  memory = applyMemoryUpdate(memory, {
    requirement: requirement,
    retrievalConfig: config,
    candidates: ['p-alpha']
  });
  let view = buildContextView(memory);
  assert.equal(view.reusedPatients.length, 1, 'candidate shrink keeps result for remaining patient');
  assert.equal(view.reusedPatients[0].patientId, 'p-alpha', 'remaining patient keeps existing result');
  assert.equal(view.reusedPatients[0].result.label, 'keep', 'existing decision is carried into context');
  assert.equal(view.newPatients.length, 0, 'candidate shrink creates no new patient');
  assert.equal(renderContextText(view).includes('p-beta'), false, 'removed candidate is absent from current context');
  memory = applyMemoryUpdate(memory, {
    requirement: requirement,
    retrievalConfig: config,
    candidates: ['p-alpha', 'p-beta', 'p-gamma']
  });
  view = buildContextView(memory);
  assert.equal(view.reusedPatients.length, 2, 'candidate expansion reuses stored decisions');
  assert.equal(view.reusedPatients[0].patientId, 'p-alpha');
  assert.equal(view.reusedPatients[1].patientId, 'p-beta');
  assert.equal(view.newPatients.join(','), 'p-gamma', 'only unseen patient is new');
});
test('negative', () => {
  const requirement = 'canonical-note: initial criteria';
  const config = 'retrieval-config: one';
  const emptyText = renderContextText(buildContextView(createMemory()));
  assert.equal(emptyText, '', 'no context is emitted before a note snapshot exists');
  const memory = applyMemoryUpdate(createMemory(), {
    requirement: requirement,
    retrievalConfig: config,
    candidates: ['p-alpha', 'p-beta']
  });
  const view = buildContextView(memory);
  assert.equal(view.reusedPatients.length, 0, 'without prior patient memory no reuse is produced');
  assert.equal(view.newPatients.join(','), 'p-alpha,p-beta', 'all candidates receive new processing input');
  const text = renderContextText(view);
  assert.equal(text.includes('p-alpha'), true, 'new input contains p-alpha');
  assert.equal(text.includes('p-beta'), true, 'new input contains p-beta');
});
test('invalidation', () => {
  const requirement = 'canonical-note: A';
  const config = 'retrieval-config: one';
  let memory = applyMemoryUpdate(createMemory(), {
    requirement: requirement,
    retrievalConfig: config,
    candidates: ['p-one'],
    results: { 'p-one': 'keep' }
  });
  memory = applyMemoryUpdate(memory, {
    requirement: requirement,
    retrievalConfig: 'retrieval-config: two',
    candidates: ['p-one']
  });
  let view = buildContextView(memory);
  assert.equal(view.reusedPatients.length, 0, 'retrieval configuration change invalidates results');
  assert.equal(view.newPatients.join(','), 'p-one');
  memory = applyMemoryUpdate(memory, {
    requirement: requirement,
    retrievalConfig: config,
    candidates: ['p-one']
  });
  view = buildContextView(memory);
  assert.equal(view.reusedPatients.length, 0, 'invalidated result is not restored after config returns');
  memory = applyMemoryUpdate(createMemory(), {
    requirement: requirement,
    retrievalConfig: config,
    candidates: ['p-one'],
    results: { 'p-one': 'keep' }
  });
  memory = applyMemoryUpdate(memory, {
    requirement: 'canonical-note: B',
    retrievalConfig: config,
    candidates: ['p-one']
  });
  view = buildContextView(memory);
  assert.equal(view.reusedPatients.length, 0, 'note semantics change invalidates results');
  assert.equal(view.newPatients.join(','), 'p-one');
});
test('canonical-config', () => {
  let memory = applyMemoryUpdate(createMemory(), {
    requirement: 'canonical-note: A',
    retrievalConfig: { b: 2, a: 1 },
    candidates: ['p-one'],
    results: { 'p-one': 'keep' }
  });
  memory = applyMemoryUpdate(memory, {
    requirement: 'canonical-note: A',
    retrievalConfig: { a: 1, b: 2 },
    candidates: ['p-one', 'p-two']
  });
  const view = buildContextView(memory);
  assert.equal(view.reusedPatients.length, 1, 'object retrieval config key is order insensitive');
  assert.equal(view.newPatients.join(','), 'p-two');
});
test('validation', () => {
  expectThrow(() => applyMemoryUpdate(createMemory(), { requirement: '', retrievalConfig: 'cfg', candidates: ['p-one'] }), 'empty requirement rejected');
  expectThrow(() => applyMemoryUpdate(createMemory(), { requirement: 'req', retrievalConfig: '', candidates: ['p-one'] }), 'empty retrieval config rejected');
  expectThrow(() => applyMemoryUpdate(createMemory(), { requirement: 'req', retrievalConfig: 'cfg', candidates: 'p-one' }), 'non-array candidates rejected');
  expectThrow(() => applyMemoryUpdate(createMemory(), { requirement: 'req', retrievalConfig: 'cfg', candidates: [''] }), 'empty patient id rejected');
  expectThrow(() => applyMemoryUpdate(createMemory(), { requirement: 'req', retrievalConfig: 'cfg', candidates: ['p-one'], results: [] }), 'non-object results rejected');
});
export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medContextMemory');
  assert.ok(service && typeof service.update === 'function', 'medContextMemory service must be mounted');
  const probe = globalThis.crypto.randomUUID();
  const requirement = 'canonical-note:' + probe;
  const configOne = 'retrieval-config:' + probe + ':one';
  const configTwo = 'retrieval-config:' + probe + ':two';
  const pOne = 'patient-' + probe + '-one';
  const pTwo = 'patient-' + probe + '-two';
  const pThree = 'patient-' + probe + '-three';
  const decision = 'keep-' + probe;
  const marker = '[medContextMemory]';
  const readPromptText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    return JSON.stringify(assembled?.sections ?? null) + JSON.stringify(assembled?.contexts ?? null);
  };
  let view = service.update({ requirement: requirement, retrievalConfig: configOne, candidates: [pOne, pTwo] });
  assert.equal(view.reusedPatients.length, 0, 'baseline without stored decisions has no reuse');
  assert.equal(view.newPatients.join(','), pOne + ',' + pTwo, 'baseline treats all candidates as new');
  let promptText = await readPromptText();
  assert.ok(promptText.includes(marker), 'context memory section is assembled');
  assert.ok(promptText.includes(pOne) && promptText.includes(pTwo), 'assembled context lists new candidates');
  view = service.update({ requirement: requirement, retrievalConfig: configOne, candidates: [pOne, pTwo], results: { [pOne]: decision, [pTwo]: decision } });
  assert.equal(view.reusedPatients.length, 2, 'stored results are reported as reused');
  view = service.update({ requirement: requirement, retrievalConfig: configOne, candidates: [pOne] });
  assert.equal(view.reusedPatients.length, 1, 'candidate shrink keeps existing result');
  assert.equal(view.reusedPatients[0].patientId, pOne, 'remaining patient keeps result');
  assert.equal(view.newPatients.length, 0, 'candidate shrink sends no new patient');
  promptText = await readPromptText();
  assert.ok(promptText.includes(pOne) && promptText.includes(decision), 'assembled context contains reused patient result');
  assert.equal(promptText.includes(pTwo), false, 'candidate removed from current context is not emitted');
  view = service.update({ requirement: requirement, retrievalConfig: configOne, candidates: [pOne, pTwo, pThree] });
  assert.equal(view.reusedPatients.length, 2, 'candidate expansion reuses stored results');
  assert.equal(view.newPatients.join(','), pThree, 'candidate expansion sends only unseen patient');
  promptText = await readPromptText();
  assert.ok(promptText.includes(pThree), 'assembled context contains only-new patient input');
  assert.ok(promptText.includes(decision), 'assembled context keeps reused result on expansion');
  view = service.update({ requirement: requirement, retrievalConfig: configTwo, candidates: [pOne, pTwo, pThree] });
  assert.equal(view.reusedPatients.length, 0, 'retrieval configuration change invalidates stored results');
  assert.equal(view.newPatients.join(','), pOne + ',' + pTwo + ',' + pThree, 'all candidates reprocessed after configuration change');
  promptText = await readPromptText();
  assert.equal(promptText.includes(decision), false, 'invalidated results are removed from assembled context');
  view = service.update({ requirement: requirement, retrievalConfig: configTwo, candidates: [pOne, pTwo, pThree], results: { [pOne]: decision } });
  assert.equal(view.reusedPatients.length, 1, 'new config record stores new patient result');
  view = service.update({ requirement: requirement + ':changed', retrievalConfig: configTwo, candidates: [pOne, pTwo, pThree] });
  assert.equal(view.reusedPatients.length, 0, 'requirement change invalidates stored results');
  assert.equal(view.newPatients.join(','), pOne + ',' + pTwo + ',' + pThree, 'all candidates reprocessed after requirement change');
  promptText = await readPromptText();
  assert.equal(promptText.includes(decision), false, 'invalidated results after requirement change are absent');
}
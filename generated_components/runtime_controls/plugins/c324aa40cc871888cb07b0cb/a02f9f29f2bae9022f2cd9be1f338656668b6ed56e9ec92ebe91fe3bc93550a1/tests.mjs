// LOCKED: false
import assert from 'node:assert/strict';
import test from 'node:test';
import { controlToolName, formatPromptWindow, processWindowEvent } from './index.mjs';
const TASK = { procedureName: 'PROCEDURE_MARKER', findingText: 'FINDING_MARKER' };
const EXEMPLAR_MARKER = 'EXEMPLAR_MARKER_ONE';
const DRAFT_MARKER = 'DRAFT_MARKER_ONE';
const ROUND_ONE_MESSAGE = 'MESSAGE_MARKER_ROUND_ONE';
const ROUND_TWO_MESSAGE = 'MESSAGE_MARKER_ROUND_TWO';
function firstEvent(controlEnabled) {
  const event = {
    round: 1,
    task: TASK,
    exemplars: [{ id: 'EX-1', text: EXEMPLAR_MARKER }],
    initialDraft: DRAFT_MARKER,
    messages: [{ role: 'radiologist', text: ROUND_ONE_MESSAGE }]
  };
  if (controlEnabled !== undefined) event.controlEnabled = controlEnabled;
  return event;
}
function secondEvent(controlEnabled) {
  const event = {
    round: 2,
    task: TASK,
    messages: [{ role: 'reviewer', text: ROUND_TWO_MESSAGE }]
  };
  if (controlEnabled !== undefined) event.controlEnabled = controlEnabled;
  return event;
}
test('positive', () => {
  const s1 = processWindowEvent(null, firstEvent(true));
  const radiologistInitial = formatPromptWindow(s1, 'radiologist');
  const reviewerInitial = formatPromptWindow(s1, 'reviewer');
  assert.ok(radiologistInitial.includes(TASK.procedureName));
  assert.ok(radiologistInitial.includes(EXEMPLAR_MARKER));
  assert.ok(!radiologistInitial.includes(DRAFT_MARKER));
  assert.ok(!radiologistInitial.includes(ROUND_ONE_MESSAGE));
  assert.ok(reviewerInitial.includes(TASK.procedureName));
  assert.ok(reviewerInitial.includes(DRAFT_MARKER));
  assert.ok(!reviewerInitial.includes(EXEMPLAR_MARKER));
  assert.ok(!reviewerInitial.includes(ROUND_ONE_MESSAGE));
  const s2 = processWindowEvent(s1, secondEvent(true));
  const radiologistNext = formatPromptWindow(s2, 'radiologist');
  const reviewerNext = formatPromptWindow(s2, 'reviewer');
  for (const text of [radiologistNext, reviewerNext]) {
    assert.ok(text.includes(TASK.procedureName));
    assert.ok(text.includes(TASK.findingText));
    assert.ok(text.includes(ROUND_TWO_MESSAGE));
    assert.ok(!text.includes(EXEMPLAR_MARKER));
    assert.ok(!text.includes(DRAFT_MARKER));
    assert.ok(!text.includes(ROUND_ONE_MESSAGE));
  }
  const combinedNext = formatPromptWindow(s2, undefined);
  assert.ok(combinedNext.includes(ROUND_TWO_MESSAGE));
  assert.ok(!combinedNext.includes(EXEMPLAR_MARKER));
  assert.deepEqual(s2.exemplars, []);
  assert.equal(s2.initialDraft, null);
  assert.equal(s2.commRounds.length, 1);
  assert.equal(s2.commRounds[0].round, 2);
});
test('negative', () => {
  const n1 = processWindowEvent(null, firstEvent(false));
  const n2 = processWindowEvent(n1, secondEvent(false));
  for (const role of ['radiologist', 'reviewer']) {
    const text = formatPromptWindow(n2, role);
    assert.ok(text.includes(EXEMPLAR_MARKER), text);
    assert.ok(text.includes(DRAFT_MARKER), text);
    assert.ok(text.includes(ROUND_ONE_MESSAGE), text);
    assert.ok(text.includes(ROUND_TWO_MESSAGE), text);
    assert.ok(text.includes('control=off'), text);
  }
  assert.equal(n2.exemplars.length, 1);
  assert.equal(n2.exemplars[0].text, EXEMPLAR_MARKER);
  assert.equal(n2.initialDraft, DRAFT_MARKER);
  assert.equal(n2.commRounds.length, 2);
});
test('unit: default switch follows the always-constrained memory rule', () => {
  const defaultState = processWindowEvent(null, firstEvent(undefined));
  assert.equal(defaultState.controlEnabled, true);
  const configOffState = processWindowEvent(null, firstEvent(undefined), { controlEnabled: false });
  assert.equal(configOffState.controlEnabled, false);
});
test('unit: round 1 starts from a fresh window', () => {
  const s1 = processWindowEvent(null, firstEvent(true));
  const s2 = processWindowEvent(s1, secondEvent(true));
  const reset = processWindowEvent(s2, firstEvent(false));
  assert.equal(reset.round, 1);
  assert.equal(reset.exemplars.length, 1);
  assert.equal(reset.exemplars[0].text, EXEMPLAR_MARKER);
  assert.equal(reset.initialDraft, DRAFT_MARKER);
  assert.equal(reset.commRounds.length, 1);
  assert.equal(reset.commRounds[0].round, 1);
  assert.equal(reset.controlEnabled, false);
  const combined = formatPromptWindow(reset, undefined);
  assert.ok(combined.includes(EXEMPLAR_MARKER));
  assert.ok(combined.includes(DRAFT_MARKER));
});
test('unit: invalid synthetic inputs are rejected', () => {
  assert.throws(() => processWindowEvent(null, { round: 0, task: TASK }), /round/);
  assert.throws(() => processWindowEvent(null, { round: 1, task: TASK }), /initialDraft/);
  assert.throws(() => processWindowEvent(null, { round: 1, task: { procedureName: 'P' }, initialDraft: 'D' }), /findingText/);
  assert.throws(() => processWindowEvent(null, { round: 2, task: TASK, messages: [] }), /messages/);
  assert.throws(() => processWindowEvent(null, { round: 2, task: TASK, messages: [{ role: 'nurse', text: 'X' }] }), /role/);
  assert.throws(() => processWindowEvent(null, firstEvent('yes')), /controlEnabled/);
  assert.throws(() => processWindowEvent(null, firstEvent(true), { controlEnabled: 'yes' }), /options.controlEnabled/);
  assert.throws(() => formatPromptWindow(null, 'radiologist'), /state/);
  const s1 = processWindowEvent(null, firstEvent(true));
  const s2 = processWindowEvent(s1, secondEvent(true));
  const s3 = processWindowEvent(s2, { round: 3, task: TASK, messages: [{ role: 'radiologist', text: 'M3' }], controlEnabled: true });
  assert.throws(() => processWindowEvent(s3, secondEvent(true)), /must not decrease/);
});
export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const task = { procedureName: 'PROC-' + uid, findingText: 'FINDING-' + uid };
  const exemplarMarker = 'EXEMPLAR-' + uid;
  const draftMarker = 'DRAFT-' + uid;
  const messageOne = 'MESSAGE-ONE-' + uid;
  const messageTwo = 'MESSAGE-TWO-' + uid;
  const messageThree = 'MESSAGE-LATEST-' + uid;
  const sync = async (event) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: controlToolName, arguments: JSON.stringify({ event }) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.applied, true);
    return result.value;
  };
  const assembledPrompt = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    return JSON.stringify(assembled);
  };
  await sync({ round: 1, task, exemplars: [{ id: 'EX', text: exemplarMarker }], initialDraft: draftMarker, messages: [{ role: 'radiologist', text: messageOne }], controlEnabled: false });
  await sync({ round: 2, task, messages: [{ role: 'reviewer', text: messageTwo }], controlEnabled: false });
  const offPrompt = await assembledPrompt();
  assert.ok(offPrompt.includes(task.procedureName), 'control off prompt should expose task');
  assert.ok(offPrompt.includes(exemplarMarker), 'control off prompt should expose earlier exemplar');
  assert.ok(offPrompt.includes(draftMarker), 'control off prompt should expose initial draft');
  assert.ok(offPrompt.includes(messageOne), 'control off prompt should expose round-one message');
  assert.ok(offPrompt.includes(messageTwo), 'control off prompt should expose round-two message');
  assert.ok(offPrompt.includes('control=off'), 'control off prompt should carry off marker');
  await sync({ round: 3, task, messages: [{ role: 'radiologist', text: messageThree }], controlEnabled: true });
  const onPrompt = await assembledPrompt();
  assert.ok(onPrompt.includes(task.procedureName), 'control on prompt should expose task');
  assert.ok(onPrompt.includes(messageThree), 'control on prompt should expose latest-round message');
  assert.ok(onPrompt.includes('control=on'), 'control on prompt should carry on marker');
  assert.ok(!onPrompt.includes(exemplarMarker), 'control on prompt should not expose earlier exemplar');
  assert.ok(!onPrompt.includes(draftMarker), 'control on prompt should not expose initial draft');
  assert.ok(!onPrompt.includes(messageOne), 'control on prompt should not expose round-one message');
  assert.ok(!onPrompt.includes(messageTwo), 'control on prompt should not expose round-two message');
}
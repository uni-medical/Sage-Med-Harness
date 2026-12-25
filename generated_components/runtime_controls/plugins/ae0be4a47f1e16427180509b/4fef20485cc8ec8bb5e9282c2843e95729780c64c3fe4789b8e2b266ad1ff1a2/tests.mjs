// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_NAME, evaluateIntervention, normalizeTriggerReason } from './index.mjs';

const BASE_REQUEST = {
  meaningfulNeed: true,
  reason: 'missing_key_information',
  prompt: {
    text: 'What key history have you not yet asked that could change your conclusion?',
    kind: 'reflective_question',
    domains: ['focused_history_taking'],
    disclosesDiagnosticAnswer: false
  }
};
const BASE_SESSION = 'synthetic-session-1';

test('positive', () => {
  const result = evaluateIntervention(BASE_REQUEST, { eventId: 'evt-pos-1', sessionId: BASE_SESSION });
  assert.equal(result.triggered, true);
  assert.equal(result.tutorTriggered, true);
  assert.equal(result.displayed, true);
  assert.equal(result.triggerReason, 'missing_key_information');
  assert.equal(result.triggerRecord.triggerReason, 'missing_key_information');
  assert.equal(result.triggerRecord.promptText, 'What key history have you not yet asked that could change your conclusion?');
  assert.equal(result.tutorPromptEvent.type, 'tutor-prompt-event');
  assert.equal(result.tutorPromptEvent.id, 'evt-pos-1');
  assert.equal(result.tutorPromptEvent.sessionId, BASE_SESSION);
  assert.equal(result.tutorPromptEvent.prompt.kind, 'reflective_question');
  assert.equal(result.tutorPromptEvent.prompt.domains.length, 1);
  assert.equal(result.tutorPromptEvent.prompt.domains[0], 'focused_history_taking');
});

test('negative', () => {
  const result = evaluateIntervention({ ...BASE_REQUEST, meaningfulNeed: false }, { eventId: 'evt-neg-1', sessionId: BASE_SESSION });
  assert.equal(result.triggered, false);
  assert.equal(result.tutorTriggered, false);
  assert.equal(result.displayed, false);
  assert.equal(result.blockedReason, 'no_meaningful_need');
  assert.equal(result.tutorPromptEvent, null);
  assert.equal(result.triggerRecord, null);
});

test('empty_reason_boundary_no_trigger', () => {
  const result = evaluateIntervention({ ...BASE_REQUEST, reason: '' }, { eventId: 'evt-empty-reason-1', sessionId: BASE_SESSION });
  assert.equal(result.triggered, false);
  assert.equal(result.blockedReason, 'empty_reason');
  assert.equal(result.triggerRecord, null);
});

test('non_paper_reason_does_not_trigger', () => {
  const result = evaluateIntervention({ ...BASE_REQUEST, reason: 'student_fatigue' }, { eventId: 'evt-bad-reason-1', sessionId: BASE_SESSION });
  assert.equal(result.triggered, false);
  assert.equal(result.blockedReason, 'reason_not_in_paper_set');
  assert.equal(result.triggerRecord, null);
});

test('prompt_disclosing_answer_is_blocked', () => {
  const result = evaluateIntervention({ ...BASE_REQUEST, prompt: { ...BASE_REQUEST.prompt, disclosesDiagnosticAnswer: true } }, { eventId: 'evt-disclose-1', sessionId: BASE_SESSION });
  assert.equal(result.triggered, false);
  assert.equal(result.blockedReason, 'prompt_discloses_diagnostic_answer');
  assert.equal(result.triggerRecord, null);
});

test('prompt_without_paper_domain_is_blocked', () => {
  const result = evaluateIntervention({ ...BASE_REQUEST, prompt: { ...BASE_REQUEST.prompt, domains: [] } }, { eventId: 'evt-no-domain-1', sessionId: BASE_SESSION });
  assert.equal(result.triggered, false);
  assert.equal(result.blockedReason, 'prompt_domains_missing');
  assert.equal(result.triggerRecord, null);
});

test('five_paper_reason_classes_trigger', () => {
  const cases = [
    ['missing_key_information', 'missing_key_information'],
    ['conversational_impasse', 'conversational_impasse'],
    ['premature_closure', 'premature_closure'],
    ['communication_breakdown', 'communication_breakdown'],
    ['profesionalism_concerns', 'professionalism_concerns']
  ];
  for (const item of cases) {
    const result = evaluateIntervention({ ...BASE_REQUEST, reason: item[0] }, { eventId: 'evt-class-' + item[0], sessionId: BASE_SESSION });
    assert.equal(result.triggered, true);
    assert.equal(result.reasonClass, item[1]);
  }
});

test('normalize_reason_supports_paper_chinese_names', () => {
  assert.equal(normalizeTriggerReason('专业性顾虑'), 'professionalism_concerns');
  assert.equal(normalizeTriggerReason('对话僵局'), 'conversational_impasse');
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const sessionId = 'synthetic-session-' + unique;
  const created = await ctx.agents.create({ sessionId });
  try {
    const agent = created.agent;
    assert.ok(agent, 'agent creation should return an agent');
    const positiveEventId = 'evt-positive-' + unique;
    const positiveCallId = 'call-positive-' + unique;
    const positiveInput = {
      meaningfulNeed: true,
      reason: 'missing_key_information',
      eventId: positiveEventId,
      prompt: {
        text: 'What key history have you not yet asked that could change your conclusion?',
        kind: 'reflective_question',
        domains: ['focused_history_taking'],
        disclosesDiagnosticAnswer: false
      }
    };
    const positiveBatch = await ctx.tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: positiveCallId, name: TOOL_NAME, arguments: JSON.stringify(positiveInput) }],
      signal: new AbortController().signal
    });
    const positiveHit = positiveBatch.results.find((item) => item.callId === positiveCallId);
    assert.ok(positiveHit, 'positive tool call should return a result');
    const positiveItem = positiveHit.result;
    assert.equal(positiveItem.isError, false, positiveItem.error && positiveItem.error.message);
    assert.equal(positiveItem.value.triggered, true);
    assert.equal(positiveItem.value.tutorTriggered, true);
    assert.equal(positiveItem.value.displayed, true);
    assert.equal(positiveItem.value.triggerRecord.triggerReason, 'missing_key_information');
    assert.equal(positiveItem.value.triggerRecord.promptText, positiveInput.prompt.text);
    assert.equal(positiveItem.value.tutorPromptEvent.prompt.domains[0], 'focused_history_taking');
    const positiveHistory = await ctx.sessionQuery.readSession(sessionId);
    const positiveText = JSON.stringify(positiveHistory) || '';
    assert.ok(positiveText.includes(positiveEventId), 'trigger record should be persisted');
    const negativeEventId = 'evt-negative-' + unique;
    const negativeCallId = 'call-negative-' + unique;
    const negativeInput = {
      meaningfulNeed: false,
      reason: '',
      eventId: negativeEventId
    };
    const negativeBatch = await ctx.tools.execute({
      agent,
      calls: [{ type: 'tool-call', id: negativeCallId, name: TOOL_NAME, arguments: JSON.stringify(negativeInput) }],
      signal: new AbortController().signal
    });
    const negativeHit = negativeBatch.results.find((item) => item.callId === negativeCallId);
    assert.ok(negativeHit, 'negative tool call should return a result');
    const negativeItem = negativeHit.result;
    assert.equal(negativeItem.isError, false, negativeItem.error && negativeItem.error.message);
    assert.equal(negativeItem.value.triggered, false);
    assert.equal(negativeItem.value.tutorTriggered, false);
    assert.equal(negativeItem.value.displayed, false);
    assert.equal(negativeItem.value.tutorPromptEvent, null);
    assert.equal(negativeItem.value.triggerRecord, null);
    const negativeHistory = await ctx.sessionQuery.readSession(sessionId);
    const negativeText = JSON.stringify(negativeHistory) || '';
    assert.ok(negativeText.includes(negativeEventId) === false, 'negative event must not persist a trigger record');
  } finally {
    if (created && typeof created.dispose === 'function') await created.dispose();
  }
}
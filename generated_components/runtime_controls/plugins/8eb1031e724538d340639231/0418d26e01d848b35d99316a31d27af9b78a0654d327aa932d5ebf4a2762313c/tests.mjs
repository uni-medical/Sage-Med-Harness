// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateExternalTrigger,
  validateExternalEducationTrigger,
  buildExternalEducationPrompt
} from './index.mjs';

test('positive', () => {
  const topic = 'nutrition basics';
  const targetSessionId = 'synthetic-target-1';
  const result = evaluateExternalTrigger(true, { topic, targetSessionId });
  assert.equal(result.accepted, true);
  const event = result.proactiveEducationEvent;
  assert.equal(event.type, 'proactive-education-event');
  assert.equal(event.initType, 'maria-education-dialogue-init');
  assert.equal(event.source, 'external-campaign');
  assert.equal(event.topic, topic);
  assert.equal(event.targetSessionId, targetSessionId);
  assert.equal(event.reviewRequired, true);
  const prompt = buildExternalEducationPrompt(event);
  assert.ok(prompt.includes(topic));
  assert.ok(prompt.includes('review flow'));
});

test('negative', () => {
  const result = evaluateExternalTrigger(false, {
    topic: 'nutrition basics',
    targetSessionId: 'synthetic-target-1'
  });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'external-campaign-control-disabled');
  assert.equal(result.proactiveEducationEvent, undefined);
});

test('rejects missing or invalid trigger when switched on', () => {
  const missing = evaluateExternalTrigger(true, null);
  assert.equal(missing.accepted, false);
  assert.equal(missing.reason, 'invalid-external-education-event');
  const noTopic = evaluateExternalTrigger(true, { targetSessionId: 'synthetic-target-2' });
  assert.equal(noTopic.accepted, false);
  assert.equal(noTopic.reason, 'missing-education-topic');
  const empty = evaluateExternalTrigger(true, { topic: '   ', targetSessionId: 'synthetic-target-2' });
  assert.equal(empty.accepted, false);
  assert.equal(empty.reason, 'empty-education-topic');
  const noTarget = evaluateExternalTrigger(true, { topic: 'physical activity' });
  assert.equal(noTarget.accepted, false);
  assert.equal(noTarget.reason, 'missing-target-session-id');
});

test('uses fallback session id and enforces topic boundary', () => {
  const fallback = evaluateExternalTrigger(true, { topic: 'physical activity' }, 'synthetic-target-3');
  assert.equal(fallback.accepted, true);
  assert.equal(fallback.proactiveEducationEvent.targetSessionId, 'synthetic-target-3');
  const len200 = evaluateExternalTrigger(true, {
    topic: 'a'.repeat(200),
    targetSessionId: 'synthetic-target-4'
  });
  assert.equal(len200.accepted, true);
  const len201 = evaluateExternalTrigger(true, {
    topic: 'a'.repeat(201),
    targetSessionId: 'synthetic-target-4'
  });
  assert.equal(len201.accepted, false);
  assert.equal(len201.reason, 'education-topic-length');
});

test('normalizes abstract topic whitespace', () => {
  const result = validateExternalEducationTrigger({
    topic: ' nutrition\n basics ',
    targetSessionId: ' synthetic '
  });
  assert.equal(result.ok, true);
  assert.equal(result.topic, 'nutrition basics');
  assert.equal(result.targetSessionId, 'synthetic');
});

export async function runtimeCheck(ctx, assert) {
  const signal = new AbortController().signal;
  const newId = () => globalThis.crypto.randomUUID();
  const callTool = async (name, args) => {
    const id = newId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, 'missing tool result for ' + name);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? ('tool failed: ' + name));
    return item.value;
  };
  let restoreOn = false;
  let touched = false;
  try {
    const topic = 'synthetic-topic-' + newId().slice(0, 8);
    const targetSessionId = 'synthetic-campaign-target-' + newId();
    const enabled = await callTool('external-campaign-switch', { on: true });
    touched = true;
    restoreOn = enabled.previous === true;
    assert.equal(enabled.on, true);
    const positive = await callTool('external-campaign-dispatch', { topic, targetSessionId });
    assert.equal(positive.accepted, true, positive.reason ?? 'dispatch should be accepted');
    assert.ok(positive.proactiveEducationEvent, 'expected proactive education event');
    assert.equal(positive.proactiveEducationEvent.type, 'proactive-education-event');
    assert.equal(positive.proactiveEducationEvent.initType, 'maria-education-dialogue-init');
    assert.equal(positive.proactiveEducationEvent.topic, topic);
    assert.equal(positive.proactiveEducationEvent.targetSessionId, targetSessionId);
    assert.equal(positive.proactiveEducationEvent.reviewRequired, true);
    const disabled = await callTool('external-campaign-switch', { on: false });
    assert.equal(disabled.on, false);
    const negative = await callTool('external-campaign-dispatch', { topic, targetSessionId });
    assert.equal(negative.accepted, false);
    assert.equal(negative.reason, 'external-campaign-control-disabled');
    assert.equal(negative.proactiveEducationEvent, undefined);
  } finally {
    if (touched) {
      try { await callTool('external-campaign-switch', { on: restoreOn }); } catch {}
    }
  }
}

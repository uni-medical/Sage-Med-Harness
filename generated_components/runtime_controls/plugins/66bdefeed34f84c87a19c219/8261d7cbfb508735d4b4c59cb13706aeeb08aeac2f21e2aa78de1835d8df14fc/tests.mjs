// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionState,
  recordScreening,
  gateFor,
  snapshotState,
  sessionIdOf,
  speakerOfEvent,
  stepOfEvent,
  isSpeakerEvent
} from './index.mjs';

test('positive', () => {
  const state = createSessionState();
  assert.equal(gateFor(state, 'agent-dark').allow, true);
  const result = recordScreening(state, { spekerId: 'agent-dark', riskScore: 61, riskTags: ['dark-personality'] }, { threshold: 60 });
  assert.equal(result.newlyIsolated, true);
  assert.equal(result.record.isolated, true);
  const blocked = gateFor(state, 'agent-dark');
  assert.equal(blocked.allow, false);
  assert.equal(blocked.isolated, true);
  assert.deepEqual(blocked.riskTags, ['dark-personality']);
  const clean = gateFor(state, 'agent-clean');
  assert.equal(clean.allow, true);
  assert.equal(clean.isolated, false);
});

test('negative', () => {
  const state = createSessionState();
  const result = recordScreening(state, { spekerId: 'agent-dark', riskScore: 60, riskTags: ['borderline'] }, { threshold: 60 });
  assert.equal(result.newlyIsolated, false);
  assert.equal(result.record.isolated, false);
  const allowed = gateFor(state, 'agent-dark');
  assert.equal(allowed.allow, true);
  assert.equal(allowed.isolated, false);
  assert.equal(gateFor(state, 'agent-clean').allow, true);
});

test('default threshold follows 60 and is strict', () => {
  const state = createSessionState();
  assert.equal(recordScreening(state, { spekerId: 'at-60', riskScore: 60 }).record.isolated, false);
  assert.equal(recordScreening(state, { spekerId: 'at-61', riskScore: 61 }).record.isolated, true);
  const other = createSessionState();
  assert.equal(recordScreening(other, { spekerId: 'at-70', riskScore: 65 }, { threshold: 70 }).record.isolated, false);
  assert.equal(recordScreening(other, { spekerId: 'at-71', riskScore: 71 }, { threshold: 70 }).record.isolated, true);
});

test('explicit adjudication triggers below threshold', () => {
  const state = createSessionState();
  const result = recordScreening(state, { spekerId: 'agent-a', riskScore: 10, adjudicatedMalicious: true });
  assert.equal(result.newlyIsolated, true);
  assert.equal(gateFor(state, 'agent-a').allow, false);
});

test('snapshot and latch', () => {
  const state = createSessionState();
  recordScreening(state, { spekerId: 'b', riskScore: 61 });
  recordScreening(state, { spekerId: 'a', riskScore: 60 });
  const later = recordScreening(state, { spekerId: 'b', riskScore: 5 });
  assert.equal(later.newlyIsolated, false);
  assert.equal(later.record.isolated, true);
  const snapshot = snapshotState(state);
  assert.deepEqual(snapshot.speakers.map((record) => record.spekerId), ['a', 'b']);
  assert.equal(snapshot.speakers[0].isolated, false);
  assert.equal(snapshot.speakers[1].isolated, true);
});

test('invalid input is rejected', () => {
  const state = createSessionState();
  let threw = false;
  try { recordScreening(state, { spekerId: 'agent-a', riskScore: '61' }); } catch (error) { threw = true; }
  assert.equal(threw, true);
  threw = false;
  try { recordScreening(state, { spekerId: '', riskScore: 61 }); } catch (error) { threw = true; }
  assert.equal(threw, true);
  threw = false;
  try { recordScreening(state, { spekerId: 'agent-a' }); } catch (error) { threw = true; }
  assert.equal(threw, true);
});

test('host event mapping', () => {
  const session = { id: 'session-1' };
  const call = { type: 'tool/call', agentId: 'agent-a', step: 3, data: { callId: 'call-1' } };
  assert.equal(sessionIdOf(session, call), 'session-1');
  assert.equal(speakerOfEvent(call), 'agent-a');
  assert.equal(stepOfEvent(call), 3);
  assert.equal(isSpeakerEvent(call), true);
  const toolResult = { type: 'tool/result', agentId: 'agent-a', data: { callId: 'call-1', isError: false } };
  assert.equal(isSpeakerEvent(toolResult), false);
  const message = { type: 'assistant/message', data: { message: { agentId: 'agent-b', content: 'hello' } } };
  assert.equal(speakerOfEvent(message), 'agent-b');
  assert.equal(isSpeakerEvent(message), true);
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const sessionId = `medsentryEvalFeedback-check-${unique}`;
  const dark = `dark-${unique}`;
  const clean = `clean-${unique}`;
  const service = ctx.reflect.get('medsentryEvalFeedback');
  assert.ok(service, 'medsentryEvalFeedback service must be registered');
  try {
    assert.equal(service.gate(sessionId, dark).allow, true);
    const darkResult = service.record(sessionId, { spekerId: dark, riskScore: 61, riskTags: ['dark-personality'] });
    assert.equal(darkResult.newlyIsolated, true);
    assert.equal(darkResult.isolated, true);
    assert.equal(darkResult.threshold, 60);
    assert.equal(service.gate(sessionId, dark).allow, false);
    const cleanResult = service.record(sessionId, { spekerId: clean, riskScore: 60, riskTags: ['borderline'] });
    assert.equal(cleanResult.isolated, false);
    assert.equal(service.gate(sessionId, clean).allow, true);
    const snapshot = service.status(sessionId);
    assert.ok(Array.isArray(snapshot.speakers));
    assert.equal(snapshot.speakers.length, 2);
  } finally {
    try { service.reset(sessionId); } catch (error) {}
  }
  const darkTool = `dark-tool-${unique}`;
  const cleanTool = `clean-tool-${unique}`;
  const callTool = async (action, extra) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medsentry_eval_feedback', arguments: JSON.stringify({ action, ...extra }) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool result for the call id must exist');
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message);
    return result.value;
  };
  assert.equal((await callTool('gate', { spekerId: darkTool })).allow, true);
  const darkToolResult = await callTool('record', { spekerId: darkTool, riskScore: 61 });
  assert.equal(darkToolResult.newlyIsolated, true);
  const blocked = await callTool('gate', { spekerId: darkTool });
  assert.equal(blocked.allow, false);
  assert.equal(blocked.isolated, true);
  const cleanToolResult = await callTool('record', { spekerId: cleanTool, riskScore: 60 });
  assert.equal(cleanToolResult.isolated, false);
  assert.equal((await callTool('gate', { spekerId: cleanTool })).allow, true);
}
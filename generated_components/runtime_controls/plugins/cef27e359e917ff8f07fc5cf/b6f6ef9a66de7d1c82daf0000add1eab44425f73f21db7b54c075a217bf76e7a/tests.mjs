// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_NAME, createInitialSessionState, processEndIntentEvent } from './index.mjs';

const initial = () => createInitialSessionState();

test('positive', () => {
  const start = initial();
  assert.equal(start.status, 'active');
  const detected = processEndIntentEvent(start, { kind: 'utterance', role: 'client', endIntent: true });
  assert.equal(detected.changed, true);
  assert.equal(detected.state.status, 'pending-client-reply');
  assert.ok(detected.action);
  assert.equal(detected.action.type, 'send-summary-prompt');
  assert.ok(detected.action.instruction.includes('summary'));
  assert.ok(detected.action.instruction.includes('whether they wish to continue'));
  const resumed = processEndIntentEvent(detected.state, { kind: 'reply', role: 'client', wishesContinue: true });
  assert.equal(resumed.changed, true);
  assert.equal(resumed.state.status, 'active');
  assert.ok(resumed.action);
  assert.equal(resumed.action.type, 'activate-session');
});

test('negative', () => {
  const start = initial();
  const out = processEndIntentEvent(start, { kind: 'utterance', role: 'client', endIntent: false });
  assert.equal(out.changed, false);
  assert.equal(out.state.status, 'active');
  assert.equal(out.action, null);
  assert.equal(start.status, 'active');
});

test('counsellor end intent also triggers', () => {
  const out = processEndIntentEvent(initial(), { kind: 'utterance', role: 'counsellor', endIntent: true });
  assert.equal(out.changed, true);
  assert.equal(out.state.status, 'pending-client-reply');
  assert.equal(out.action.type, 'send-summary-prompt');
});

test('declining the continue question ends the session and ended is terminal', () => {
  const prompted = processEndIntentEvent(initial(), { kind: 'utterance', role: 'client', endIntent: true });
  const ended = processEndIntentEvent(prompted.state, { kind: 'reply', role: 'client', wishesContinue: false });
  assert.equal(ended.changed, true);
  assert.equal(ended.state.status, 'ended');
  assert.equal(ended.action.type, 'mark-session-ended');
  const later = processEndIntentEvent(ended.state, { kind: 'utterance', role: 'client', endIntent: true });
  assert.equal(later.changed, false);
  assert.equal(later.state.status, 'ended');
  assert.equal(later.action, null);
});

test('pending reply ignores unrelated or repeated observations', () => {
  const prompted = processEndIntentEvent(initial(), { kind: 'utterance', role: 'counsellor', endIntent: true });
  assert.equal(prompted.state.status, 'pending-client-reply');
  const repeated = processEndIntentEvent(prompted.state, { kind: 'utterance', role: 'client', endIntent: true });
  assert.equal(repeated.changed, false);
  assert.equal(repeated.state.status, 'pending-client-reply');
  assert.equal(repeated.action, null);
  const counsellorReply = processEndIntentEvent(prompted.state, { kind: 'reply', role: 'counsellor', wishesContinue: true });
  assert.equal(counsellorReply.changed, false);
  assert.equal(counsellorReply.state.status, 'pending-client-reply');
  assert.equal(counsellorReply.action, null);
  const missing = processEndIntentEvent(prompted.state, { kind: 'reply', role: 'client' });
  assert.equal(missing.changed, false);
  assert.equal(missing.state.status, 'pending-client-reply');
  const resumed = processEndIntentEvent(prompted.state, { kind: 'reply', role: 'client', wishesContinue: true });
  assert.equal(resumed.changed, true);
  assert.equal(resumed.state.status, 'active');
});

test('invalid input leaves state unchanged', () => {
  const nil = processEndIntentEvent(initial(), null);
  assert.equal(nil.changed, false);
  assert.equal(nil.state.status, 'active');
  const unknown = processEndIntentEvent(initial(), { kind: 'unknown', role: 'client', endIntent: true });
  assert.equal(unknown.changed, false);
  assert.equal(unknown.state.status, 'active');
  const badRole = processEndIntentEvent(initial(), { kind: 'utterance', role: 'other', endIntent: true });
  assert.equal(badRole.changed, false);
  assert.equal(badRole.state.status, 'active');
  const badType = processEndIntentEvent(initial(), { kind: 'utterance', role: 'client', endIntent: 'yes' });
  assert.equal(badType.changed, false);
  assert.equal(badType.state.status, 'active');
});

export async function runtimeCheck(ctx, assert) {
  const sessionId = 'end-intent-runtime-' + globalThis.crypto.randomUUID();
  const call = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool-call result not found');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool execution failed');
    return item.value;
  };

  const untouched = await call({ sessionId, kind: 'utterance', role: 'client', endIntent: false });
  assert.equal(untouched.accepted, true);
  assert.equal(untouched.status, 'active');
  assert.equal(untouched.action, null);

  const prompted = await call({ sessionId, kind: 'utterance', role: 'client', endIntent: true });
  assert.equal(prompted.accepted, true);
  assert.equal(prompted.status, 'pending-client-reply');
  assert.ok(prompted.action && prompted.action.type === 'send-summary-prompt');
  assert.ok(prompted.action.instruction.includes('summary'));
  assert.ok(prompted.action.instruction.includes('whether they wish to continue'));

  const duplicate = await call({ sessionId, kind: 'utterance', role: 'counsellor', endIntent: true });
  assert.equal(duplicate.status, 'pending-client-reply');
  assert.equal(duplicate.action, null);

  const resumed = await call({ sessionId, kind: 'reply', role: 'client', wishesContinue: true });
  assert.equal(resumed.accepted, true);
  assert.equal(resumed.status, 'active');
  assert.ok(resumed.action && resumed.action.type === 'activate-session');

  const promptedAgain = await call({ sessionId, kind: 'utterance', role: 'counsellor', endIntent: true });
  assert.equal(promptedAgain.status, 'pending-client-reply');

  const ended = await call({ sessionId, kind: 'reply', role: 'client', wishesContinue: false });
  assert.equal(ended.accepted, true);
  assert.equal(ended.status, 'ended');
  assert.ok(ended.action && ended.action.type === 'mark-session-ended');

  const terminal = await call({ sessionId, kind: 'utterance', role: 'client', endIntent: true });
  assert.equal(terminal.status, 'ended');
  assert.equal(terminal.action, null);
}

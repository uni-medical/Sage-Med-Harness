// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_NAME, evaluateTerminationGate, gateAfterTurnEnd } from './index.mjs';

function freshGateState() {
  return { terminated: false, cause: null, turnCount: 0 };
}

test('positive', () => {
  const result = evaluateTerminationGate(freshGateState(), {
    turnCount: 3,
    stabelized: true,
    gateEnabled: true
  });
  assert.equal(result.discussionState, 'terminated');
  assert.equal(result.speechScheduleBlock, true);
  assert.equal(result.terminationCause, 'differential_stabilized');
  assert.equal(result.state.terminated, true);
});

test('negative', () => {
  const result = evaluateTerminationGate(freshGateState(), {
    turnCount: 3,
    stabelized: false,
    gateEnabled: true
  });
  assert.equal(result.discussionState, 'active');
  assert.equal(result.speechScheduleBlock, false);
  assert.equal(result.terminationCause, null);
  assert.equal(result.state.terminated, false);
});

test('turn limit boundary', () => {
  const atTwelve = evaluateTerminationGate(freshGateState(), {
    turnCount: 12,
    stabelized: false,
    gateEnabled: true
  });
  assert.equal(atTwelve.speechScheduleBlock, false);
  assert.equal(atTwelve.discussionState, 'active');
  const atThirteen = evaluateTerminationGate(freshGateState(), {
    turnCount: 13,
    stabelized: false,
    gateEnabled: true
  });
  assert.equal(atThirteen.speechScheduleBlock, true);
  assert.equal(atThirteen.terminationCause, 'turn_limit_13');
  assert.equal(atThirteen.turnCount, 13);
});

test('disabled gate does not block', () => {
  const result = evaluateTerminationGate(freshGateState(), {
    turnCount: 13,
    stabelized: true,
    gateEnabled: false
  });
  assert.equal(result.discussionState, 'active');
  assert.equal(result.speechScheduleBlock, false);
  assert.equal(result.state.terminated, false);
});

test('missing judgement falls back to turn limit', () => {
  const atTwelve = evaluateTerminationGate(freshGateState(), {
    turnCount: 12,
    gateEnabled: true
  });
  assert.equal(atTwelve.speechScheduleBlock, false);
  const atThirteen = evaluateTerminationGate(freshGateState(), {
    turnCount: 13,
    gateEnabled: true
  });
  assert.equal(atThirteen.speechScheduleBlock, true);
  assert.equal(atThirteen.terminationCause, 'turn_limit_13');
});

test('terminated state stays latched', () => {
  const first = evaluateTerminationGate(freshGateState(), {
    turnCount: 3,
    stabelized: true,
    gateEnabled: true
  });
  const second = evaluateTerminationGate(first.state, {
    turnCount: 1,
    stabelized: false,
    gateEnabled: true
  });
  assert.equal(second.discussionState, 'terminated');
  assert.equal(second.speechScheduleBlock, true);
  assert.equal(second.terminationCause, 'differential_stabilized');
  assert.equal(second.turnCount, 3);
});

test('turn end event path counts total turns', () => {
  const afterOne = gateAfterTurnEnd(freshGateState(), true);
  assert.equal(afterOne.speechScheduleBlock, false);
  assert.equal(afterOne.turnCount, 1);
  const afterThirteen = gateAfterTurnEnd({ terminated: false, cause: null, turnCount: 12 }, true);
  assert.equal(afterThirteen.speechScheduleBlock, true);
  assert.equal(afterThirteen.terminationCause, 'turn_limit_13');
  assert.equal(afterThirteen.turnCount, 13);
});

test('rejects illegal input values', () => {
  assert.throws(() => evaluateTerminationGate(freshGateState(), { turnCount: -1 }));
  assert.throws(() => evaluateTerminationGate(freshGateState(), { turnCount: 1.5 }));
  assert.throws(() => evaluateTerminationGate(freshGateState(), { turnCount: 2, stabelized: 'yes' }));
});

async function callGateTool(ctx, assert, callId, payload) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(payload)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + callId);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

export async function runtimeCheck(ctx, assert) {
  const stamp = globalThis.crypto.randomUUID();
  const positiveId = `mac-gate-positive-${stamp}`;
  const negativeId = `mac-gate-negative-${stamp}`;
  const limitId = `mac-gate-limit-${stamp}`;
  const positiveCallId = `mac-gate-positive-call-${stamp}`;
  const latchCallId = `mac-gate-latch-call-${stamp}`;
  const negativeCallId = `mac-gate-negative-call-${stamp}`;
  const limitCallId = `mac-gate-limit-call-${stamp}`;

  const positive = await callGateTool(ctx, assert, positiveCallId, {
    discussionId: positiveId,
    turnCount: 3,
    stabelized: true
  });
  assert.equal(positive.discussionState, 'terminated');
  assert.equal(positive.speechScheduleBlock, true);
  assert.equal(positive.terminationCause, 'differential_stabilized');

  const latched = await callGateTool(ctx, assert, latchCallId, {
    discussionId: positiveId,
    turnCount: 1,
    stabelized: false
  });
  assert.equal(latched.discussionState, 'terminated');
  assert.equal(latched.speechScheduleBlock, true);
  assert.equal(latched.terminationCause, 'differential_stabilized');

  const negative = await callGateTool(ctx, assert, negativeCallId, {
    discussionId: negativeId,
    turnCount: 3,
    stabelized: false
  });
  assert.equal(negative.discussionState, 'active');
  assert.equal(negative.speechScheduleBlock, false);
  assert.equal(negative.terminationCause, null);

  const limited = await callGateTool(ctx, assert, limitCallId, {
    discussionId: limitId,
    turnCount: 13,
    stabelized: false
  });
  assert.equal(limited.discussionState, 'terminated');
  assert.equal(limited.speechScheduleBlock, true);
  assert.equal(limited.terminationCause, 'turn_limit_13');
}
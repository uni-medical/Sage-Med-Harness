// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionState,
  beforeToolCall,
  recordToolOutcome,
  resolveTmax
} from './index.mjs';

test('positive', () => {
  const call = { id: 'fail-1', name: 'grounding', arguments: '{"query":"synthetic-left-lung"}' };
  const initial = createSessionState();
  const gate0 = beforeToolCall(initial, 3);
  assert.equal(gate0.allow, true);
  assert.equal(gate0.action, 'continue');

  const failed = recordToolOutcome(initial, {
    call,
    failureKind: 'parse',
    result: 'MALFORMED-SENTINEL'
  }, 3);
  assert.equal(failed.action, 'retry');
  assert.equal(failed.retryCall.name, 'grounding');
  assert.equal(failed.retryCall.arguments, '{"query":"synthetic-left-lung"}');
  assert.equal(failed.state.usedRounds, 1);
  assert.equal(failed.state.validEvidence.length, 0);
  assert.equal(failed.state.active, true);

  const retried = recordToolOutcome(failed.state, {
    call: { id: 'retry-1', name: 'grounding', arguments: call.arguments },
    failureKind: 'none',
    result: { bbox: [1, 2, 3, 4] }
  }, 3);
  assert.equal(retried.action, 'continue');
  assert.equal(retried.state.usedRounds, 2);
  assert.equal(retried.state.validEvidence.length, 1);
  assert.equal(retried.state.validEvidence[0].callId, 'retry-1');
  assert.equal(retried.state.validEvidence[0].tool, 'grounding');
  assert.equal(retried.state.validEvidence.some((entry) => entry.result === 'MALFORMED-SENTINEL'), false);

  const normal = recordToolOutcome(retried.state, {
    call: { id: 'normal-1', name: 'classifier', arguments: '{"image":"synthetic"}' },
    failureKind: 'none',
    result: { label: 'synthetic-label' }
  }, 3);
  assert.equal(normal.action, 'stop_exploration');
  assert.equal(normal.state.usedRounds, 3);
  assert.equal(normal.state.active, false);
  assert.equal(normal.state.validEvidence.length, 2);
  assert.equal(beforeToolCall(normal.state, 3).allow, false);

  const second = createSessionState();
  const fail1 = recordToolOutcome(second, {
    call: { id: 'f-1', name: 'segment', arguments: '{}' },
    failureKind: 'format',
    result: 'NOT-JSON'
  }, 2);
  assert.equal(fail1.action, 'retry');
  const fail2 = recordToolOutcome(fail1.state, {
    call: { id: 'f-2', name: 'segment', arguments: '{}' },
    failureKind: 'parse',
    result: 'STILL-NOT-JSON'
  }, 2);
  assert.equal(fail2.action, 'stop_exploration');
  assert.equal(fail2.retryCall, null);
  assert.equal(fail2.state.usedRounds, 2);
  assert.equal(fail2.state.validEvidence.length, 0);
  assert.equal(fail2.state.active, false);
  assert.equal(beforeToolCall(fail2.state, 2).allow, false);
});

test('negative', () => {
  const call = { id: 'off-fail-1', name: 'grounding', arguments: '{"query":"synthetic"}' };
  const initial = createSessionState();
  const off = { enabled: false };
  const noRetry = recordToolOutcome(initial, {
    call,
    failureKind: 'parse',
    result: 'MALFORMED-SENTINEL'
  }, 2, off);
  assert.equal(noRetry.action, 'none');
  assert.equal(noRetry.retryCall, null);
  assert.equal(noRetry.state, initial);
  assert.equal(initial.usedRounds, 0);
  assert.equal(initial.validEvidence.length, 0);

  const atCap = { ...createSessionState(), usedRounds: 2, active: true };
  const gate = beforeToolCall(atCap, 2, off);
  assert.equal(gate.allow, true);
  assert.equal(gate.action, 'continue');
  assert.equal(gate.state, atCap);

  const other = recordToolOutcome(createSessionState(), {
    call,
    failureKind: 'other',
    result: 'TOOL-EXECUTION-ERROR'
  }, 4);
  assert.equal(other.action, 'continue');
  assert.equal(other.retryCall, null);
  assert.equal(other.state.validEvidence.length, 0);
});

test('invalid-input', () => {
  assert.equal(resolveTmax(undefined), 10);
  assert.equal(resolveTmax({}), 10);
  assert.equal(resolveTmax({ tmax: 0 }), null);
  assert.equal(resolveTmax({ tmax: '10' }), null);
  const state = createSessionState();
  assert.throws(() => recordToolOutcome(state, {
    call: { name: 'x', arguments: '{}' },
    failureKind: 'hallucinating',
    result: 'x'
  }, 10));
  assert.throws(() => recordToolOutcome(state, {
    call: { name: 'x' },
    failureKind: 'parse',
    result: 'x'
  }, 10));
  assert.throws(() => beforeToolCall(state, 0));
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'tool-loop-retry-budget-control';
  const newId = () => globalThis.crypto.randomUUID();
  const newSignal = () => new AbortController().signal;

  const callTool = async (args) => {
    const id = newId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(args) }],
      signal: newSignal()
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch missing results');
    const hit = batch.results.find((entry) => entry.callId === id);
    assert.ok(hit, 'tool result missing for call ' + id);
    const item = hit.result;
    assert.ok(item, 'tool result item missing');
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    assert.ok(item.value && typeof item.value === 'object', 'tool value must be an object');
    return item.value;
  };

  const sid1 = 'tlrbc-' + newId();
  const status = await callTool({ action: 'status', sessionId: sid1 });
  assert.equal(status.ok, true);
  assert.equal(status.active, true);
  assert.equal(status.usedRounds, 0);
  assert.ok(Number.isInteger(status.tmax) && status.tmax > 0, 'tmax must be a positive integer');
  const tmax = status.tmax;

  const failedId = newId();
  const failedArgs = { action: 'status', sessionId: sid1 };
  const recorded = await callTool({
    action: 'record-result',
    sessionId: sid1,
    failureKind: 'parse',
    result: 'PARSE-FAILURE-SENTINEL',
    call: { id: failedId, name: toolName, arguments: failedArgs }
  });
  assert.equal(recorded.ok, true);
  if (tmax >= 2) {
    assert.equal(recorded.retried, 1);
    assert.equal(recorded.state.usedRounds, 2);
    assert.equal(recorded.state.validEvidence.length, 1);
    assert.equal(recorded.state.validEvidence[0].tool, toolName);
    assert.ok(recorded.state.validEvidence[0].callId !== failedId, 'retry must use a new call id');
    assert.equal(recorded.state.validEvidence.some((entry) => entry.result === 'PARSE-FAILURE-SENTINEL'), false);
    assert.equal(recorded.action, tmax <= 2 ? 'stop_exploration' : 'continue');
    assert.equal(recorded.state.active, tmax > 2);
  } else {
    assert.equal(recorded.retried, 0);
    assert.equal(recorded.state.usedRounds, 1);
    assert.equal(recorded.state.validEvidence.length, 0);
    assert.equal(recorded.action, 'stop_exploration');
    assert.equal(recorded.state.active, false);
  }

  const gatePositive = await callTool({ action: 'before-call', sessionId: sid1 });
  assert.equal(gatePositive.ok, true);
  assert.equal(gatePositive.allow, recorded.state.active);
  assert.equal(gatePositive.action, recorded.state.active ? 'continue' : 'stop_exploration');

  const sid2 = 'tlrbc-' + newId();
  const otherFailure = await callTool({
    action: 'record-result',
    sessionId: sid2,
    failureKind: 'other',
    result: 'TOOL-ERROR-SENTINEL',
    call: { id: newId(), name: toolName, arguments: { action: 'status', sessionId: sid2 } }
  });
  assert.equal(otherFailure.ok, true);
  assert.equal(otherFailure.retried, 0);
  assert.equal(otherFailure.state.usedRounds, 1);
  assert.equal(otherFailure.state.validEvidence.length, 0);
  assert.equal(otherFailure.action, tmax === 1 ? 'stop_exploration' : 'continue');
  assert.equal(otherFailure.state.active, tmax === 1 ? false : true);

  if (tmax <= 20) {
    let used = otherFailure.state.usedRounds;
    let last = otherFailure;
    while (used < tmax) {
      const fillId = newId();
      last = await callTool({
        action: 'record-result',
        sessionId: sid2,
        failureKind: 'none',
        result: { ok: true, seq: used },
        call: { id: fillId, name: toolName, arguments: { action: 'status', sessionId: sid2 } }
      });
      assert.equal(last.ok, true);
      assert.equal(last.retried, 0);
      used += 1;
      assert.equal(last.state.usedRounds, used);
    }
    assert.equal(last.state.active, false);
    assert.equal(last.action, 'stop_exploration');
    const gateAtCap = await callTool({ action: 'before-call', sessionId: sid2 });
    assert.equal(gateAtCap.ok, true);
    assert.equal(gateAtCap.allow, false);
    assert.equal(gateAtCap.action, 'stop_exploration');

    const sid3 = 'tlrbc-' + newId();
    for (let index = 0; index < tmax - 1; index += 1) {
      const fillId = newId();
      const filled = await callTool({
        action: 'record-result',
        sessionId: sid3,
        failureKind: 'none',
        result: { ok: true, seq: index },
        call: { id: fillId, name: toolName, arguments: { action: 'status', sessionId: sid3 } }
      });
      assert.equal(filled.ok, true);
      assert.equal(filled.retried, 0);
    }
    const capFailId = newId();
    const capFail = await callTool({
      action: 'record-result',
      sessionId: sid3,
      failureKind: 'format',
      result: 'FORMAT-FAILURE-SENTINEL',
      call: { id: capFailId, name: toolName, arguments: { action: 'status', sessionId: sid3 } }
    });
    assert.equal(capFail.ok, true);
    assert.equal(capFail.retried, 0);
    assert.equal(capFail.state.usedRounds, tmax);
    assert.equal(capFail.state.active, false);
    assert.equal(capFail.action, 'stop_exploration');
    assert.equal(capFail.state.validEvidence.some((entry) => entry.result === 'FORMAT-FAILURE-SENTINEL'), false);
    const gateFail = await callTool({ action: 'before-call', sessionId: sid3 });
    assert.equal(gateFail.ok, true);
    assert.equal(gateFail.allow, false);
    assert.equal(gateFail.action, 'stop_exploration');
  }
}

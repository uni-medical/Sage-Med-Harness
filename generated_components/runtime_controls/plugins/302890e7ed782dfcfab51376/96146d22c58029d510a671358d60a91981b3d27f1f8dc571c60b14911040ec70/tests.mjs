// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  TOOL_NAME,
  apply,
  parseJsonValue,
  normaliseCancelThreshold,
  createRunState,
  applyRequestResult,
  isRunOpen,
  gateRun
} from './index.mjs';

test('plugin-meta', () => {
  assert.equal(name, 'wrong-request-run-cancellation');
  assert.deepEqual(inject, ['tools']);
  assert.equal(TOOL_NAME, 'wrongRequestRunCancellation');
  assert.equal(typeof apply, 'function');
});

test('positive', () => {
  const created = createRunState({
    runId: 'positive-run',
    cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] }
  });
  assert.equal(created.ok, true, created.error);
  const first = applyRequestResult(created.run, { kind: 'invalid' });
  assert.equal(first.ok, true);
  assert.equal(first.accepted, true);
  assert.equal(first.cancelledNow, false);
  assert.equal(first.run.status, 'active');
  assert.equal(first.run.wrongRequestCount, 1);
  assert.equal(isRunOpen(first.run), true);
  assert.equal(gateRun(first.run, 'request').allowed, true);
  const second = applyRequestResult(first.run, { kind: 'invalid' });
  assert.equal(second.ok, true);
  assert.equal(second.accepted, true);
  assert.equal(second.cancelledNow, true);
  assert.equal(second.run.status, 'cancelled');
  assert.equal(second.run.wrongRequestCount, 2);
  assert.equal(second.run.cancelReason, 'too-many-wrong-requests');
  assert.equal(isRunOpen(second.run), false);
  const requestGate = gateRun(second.run, 'request');
  assert.equal(requestGate.allowed, false);
  assert.equal(requestGate.reason, 'run-cancelled');
  const roundGate = gateRun(second.run, 'round');
  assert.equal(roundGate.allowed, false);
  assert.equal(roundGate.phase, 'round');
  const later = applyRequestResult(second.run, { kind: 'invalid' });
  assert.equal(later.ok, true);
  assert.equal(later.accepted, false);
  assert.equal(later.run.status, 'cancelled');
  assert.equal(later.run.wrongRequestCount, 2);
  assert.equal(later.run.receivedRequestCount, 2);
});

test('negative', () => {
  const below = createRunState({
    runId: 'negative-below',
    cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] }
  });
  let out = applyRequestResult(below.run, { kind: 'invalid' });
  assert.equal(out.run.status, 'active');
  assert.equal(out.run.wrongRequestCount, 1);
  out = applyRequestResult(out.run, { kind: 'released' });
  assert.equal(out.run.status, 'active');
  assert.equal(out.run.wrongRequestCount, 1);
  assert.equal(gateRun(out.run, 'request').allowed, true);
  assert.equal(gateRun(out.run, 'round').allowed, true);
  const disabled = createRunState({
    runId: 'negative-disabled',
    cancelThreshold: { enabled: false, maxWrongRequests: 1, countKinds: ['invalid'] }
  });
  out = applyRequestResult(disabled.run, { kind: 'invalid' });
  assert.equal(out.run.status, 'active');
  assert.equal(out.cancelledNow, false);
  assert.equal(out.run.wrongRequestCount, 1);
  assert.equal(gateRun(out.run, 'request').allowed, true);
  assert.equal(gateRun(out.run, 'round').allowed, true);
});

test('threshold-boundary', () => {
  const created = createRunState({
    runId: 'boundary-run',
    cancelThreshold: { maxWrongRequests: 3, countKinds: ['invalid'] }
  });
  assert.equal(created.ok, true);
  assert.equal(created.run.policy.enabled, true);
  let out = applyRequestResult(created.run, { kind: 'invalid' });
  assert.equal(out.run.wrongRequestCount, 1);
  assert.equal(out.run.status, 'active');
  out = applyRequestResult(out.run, { kind: 'redirected' });
  assert.equal(out.run.receivedRequestCount, 2);
  assert.equal(out.run.wrongRequestCount, 1);
  assert.equal(out.run.status, 'active');
  out = applyRequestResult(out.run, { kind: 'invalid' });
  assert.equal(out.run.wrongRequestCount, 2);
  assert.equal(out.run.status, 'active');
  out = applyRequestResult(out.run, { kind: 'invalid' });
  assert.equal(out.run.wrongRequestCount, 3);
  assert.equal(out.run.status, 'cancelled');
  assert.equal(out.cancelledNow, true);
});

test('missing-configuration-never-cancels', () => {
  let created = createRunState({ runId: 'no-threshold' });
  assert.equal(created.ok, true);
  assert.deepEqual(created.run.missingConfiguration, ['cancelThreshold']);
  let out = applyRequestResult(created.run, { kind: 'invalid' });
  assert.equal(out.run.status, 'active');
  assert.equal(out.run.wrongRequestCount, 0);
  created = createRunState({
    runId: 'partial-policy',
    cancelThreshold: { maxWrongRequests: 1 }
  });
  assert.equal(created.ok, true);
  assert.deepEqual(created.run.missingConfiguration, ['countKinds']);
  out = applyRequestResult(created.run, { kind: 'invalid' });
  assert.equal(out.run.status, 'active');
  assert.equal(out.run.wrongRequestCount, 0);
  assert.equal(gateRun(out.run, 'round').allowed, true);
});

test('invalid-configuration-and-inputs', () => {
  let norm = normaliseCancelThreshold({ maxWrongRequests: 0, countKinds: ['invalid'] });
  assert.equal(norm.valid, false);
  norm = normaliseCancelThreshold({ maxWrongRequests: 1, countKinds: [] });
  assert.equal(norm.valid, false);
  norm = normaliseCancelThreshold({ maxWrongRequests: 1, countKinds: ['invalid'], enabled: 'yes' });
  assert.equal(norm.valid, false);
  const created = createRunState({ runId: 'bad-result-target', cancelThreshold: { maxWrongRequests: 1, countKinds: ['invalid'] } });
  const badResult = applyRequestResult(created.run, { kind: '' });
  assert.equal(badResult.ok, false);
  assert.ok(badResult.error.length > 0);
  const badRunInput = createRunState({ runId: '', cancelThreshold: { maxWrongRequests: 1, countKinds: ['invalid'] } });
  assert.equal(badRunInput.ok, false);
});

test('json-string-and-object-arguments', () => {
  const objectValue = { maxWrongRequests: 2, countKinds: ['invalid'] };
  const objectParse = parseJsonValue(objectValue, 'cancelThreshold');
  assert.equal(objectParse.ok, true);
  assert.deepEqual(objectParse.value, { maxWrongRequests: 2, countKinds: ['invalid'] });
  const text = JSON.stringify({ maxWrongRequests: 3, countKinds: ['invalid', 'redirected'] });
  const textParse = parseJsonValue(text, 'cancelThreshold');
  assert.equal(textParse.ok, true);
  assert.deepEqual(textParse.value, { maxWrongRequests: 3, countKinds: ['invalid', 'redirected'] });
  const badParse = parseJsonValue('{bad json', 'cancelThreshold');
  assert.equal(badParse.ok, false);
  assert.ok(badParse.error.includes('cancelThreshold'));
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const requestedSessionId = 'wrong-request-run-session-' + unique;
  let created = null;
  let agent = null;
  try {
    assert.equal(typeof ctx.agents?.create, 'function', 'ctx.agents.create 必须可用');
    created = await ctx.agents.create({ sessionId: requestedSessionId });
    agent = created && (created.agent ?? created);
    assert.ok(agent, '应创建真实 Agent');
    const linkedSessionId = (agent.id ?? (agent.session && agent.session.id)) || requestedSessionId;
    const definitions = ctx.tools.definitions(agent);
    assert.ok(Array.isArray(definitions), '工具定义必须为数组');
    assert.ok(definitions.some((definition) => definition && definition.name === TOOL_NAME), '取消机制工具必须已注册');

    const call = async (payload, withAgent = true) => {
      const callId = globalThis.crypto.randomUUID();
      const request = {
        calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(payload) }],
        signal: new AbortController().signal
      };
      if (withAgent && agent) {
        request.agent = agent;
      }
      const batch = await ctx.tools.execute(request);
      const hit = batch.results.find((entry) => entry.callId === callId);
      assert.ok(hit, '应返回工具调用结果');
      const item = hit.result;
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };

    const runId = 'wrong-request-run-' + unique;
    let value = await call({
      action: 'startRun',
      runId,
      sessionId: linkedSessionId,
      cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] }
    });
    assert.equal(value.ok, true, value.error);
    assert.equal(value.status, 'active');
    value = await call({ action: 'checkRequest', runId });
    assert.equal(value.ok, true);
    assert.equal(value.allowed, true);
    value = await call({ action: 'recordRequestResult', runId, requestResult: { kind: 'invalid' } });
    assert.equal(value.status, 'active');
    assert.equal(value.wrongRequestCount, 1);
    value = await call({ action: 'recordRequestResult', runId, requestResult: { kind: 'invalid' } });
    assert.equal(value.status, 'cancelled');
    assert.equal(value.cancelledNow, true);
    value = await call({ action: 'checkRequest', runId }, false);
    assert.equal(value.allowed, false);
    assert.equal(value.reason, 'run-cancelled');
    value = await call({ action: 'checkRound', runId }, false);
    assert.equal(value.allowed, false);
    value = await call({ action: 'recordRequestResult', runId, requestResult: { kind: 'invalid' } }, false);
    assert.equal(value.accepted, false);
    assert.equal(value.status, 'cancelled');
    assert.equal(value.wrongRequestCount, 2);

    const siblingRunId = 'wrong-request-run-sibling-' + unique;
    value = await call({
      action: 'startRun',
      runId: siblingRunId,
      sessionId: 'wrong-request-run-sibling-session-' + unique,
      cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] }
    }, false);
    assert.equal(value.ok, true, value.error);
    value = await call({ action: 'recordRequestResult', runId: siblingRunId, requestResult: { kind: 'invalid' } }, false);
    assert.equal(value.status, 'active');
    value = await call({ action: 'checkRound', runId: siblingRunId }, false);
    assert.equal(value.allowed, true);

    const disabledRunId = 'wrong-request-run-disabled-' + unique;
    value = await call({
      action: 'startRun',
      runId: disabledRunId,
      sessionId: 'wrong-request-run-disabled-session-' + unique,
      cancelThreshold: { enabled: false, maxWrongRequests: 1, countKinds: ['invalid'] }
    }, false);
    assert.equal(value.ok, true, value.error);
    value = await call({ action: 'recordRequestResult', runId: disabledRunId, requestResult: { kind: 'invalid' } }, false);
    assert.equal(value.status, 'active');
    assert.equal(value.cancelledNow, false);
    value = await call({ action: 'checkRequest', runId: disabledRunId }, false);
    assert.equal(value.allowed, true);
  } finally {
    if (created && typeof created.dispose === 'function') {
      try {
        await created.dispose();
      } catch (error) {}
    }
  }
}

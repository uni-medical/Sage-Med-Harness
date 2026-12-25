// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import {
  createRecoveryMachine,
  parseRecoveryCommand,
  extractFailedExecution,
  isToolFailureEvent
} from './index.mjs';

function failureEvent() {
  return {
    type: 'tool/result',
    data: {
      callId: 'call-original-1',
      name: 'abstract.train',
      arguments: { keyFeatures: ['f1', 'f2'], seed: 7 },
      result: { isError: true, error: { message: 'abstract quota exhausted' } }
    }
  };
}

function userEvent(text) {
  return { type: 'user/message', data: { content: [{ type: 'text', text }] } };
}

function makeMachine(runResult) {
  const runs = [];
  let seq = 0;
  const machine = createRecoveryMachine({
    newId: () => 'run-id-' + String(seq += 1),
    executePlan: async (plan, meta) => {
      runs.push({ plan, meta });
      if (typeof runResult === 'function') return runResult(plan, meta);
      if (runResult !== undefined) return runResult;
      return { isError: false, value: { fresh: true, runId: meta.rerunId } };
    }
  });
  return { machine, runs };
}

function isZeroRequired(definition) {
  const required = definition.parameters && Array.isArray(definition.parameters.required) ? definition.parameters.required : [];
  return required.length === 0;
}

test('positive', async () => {
  const { machine, runs } = makeMachine();
  const recorded = await machine.submitEvent('sess-positive', failureEvent());
  assert.equal(recorded.kind, 'failure-recorded');
  assert.equal(machine.getState('sess-positive').reruns.length, 0);
  const result = await machine.submitEvent('sess-positive', userEvent('failure-rerun-recovery: {"action":"rerun"}'));
  assert.equal(result.allowed, true);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].plan, { toolName: 'abstract.train', arguments: { keyFeatures: ['f1', 'f2'], seed: 7 } });
  assert.equal(runs[0].meta.modified, false);
  const state = machine.getState('sess-positive');
  assert.equal(state.reruns.length, 1);
  assert.equal(state.reruns[0].result.value.fresh, true);
  assert.equal(state.failed, null);
});

test('negative', async () => {
  const { machine, runs } = makeMachine();
  await machine.submitEvent('sess-negative', failureEvent());
  const result = await machine.submitEvent('sess-negative', userEvent('The quota issue was handled, but no rerun is requested yet.'));
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'not-a-rerun-request');
  assert.equal(runs.length, 0);
  const state = machine.getState('sess-negative');
  assert.equal(state.reruns.length, 0);
  assert.equal(state.failed.toolName, 'abstract.train');
});

test('modified plan changes the approach and keeps a fresh result', async () => {
  const { machine, runs } = makeMachine();
  await machine.submitEvent('sess-modified', failureEvent());
  const result = await machine.submitEvent('sess-modified', userEvent('[failure-rerun-recovery] {"action":"rerun","modifiedPlan":{"toolName":"abstract.retrain","arguments":{"keyFeatures":["f3"]}}}'));
  assert.equal(result.allowed, true);
  assert.equal(result.modified, true);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].plan.toolName, 'abstract.retrain');
  assert.deepEqual(runs[0].plan.arguments, { keyFeatures: ['f3'], seed: 7 });
  const state = machine.getState('sess-modified');
  assert.equal(state.reruns.length, 1);
  assert.equal(state.reruns[0].modified, true);
});

test('history supplies missing failed call details', async () => {
  const history = [{ type: 'tool/call', data: { calls: [{ id: 'call-from-history', name: 'abstract.train', arguments: JSON.stringify({ keyFeatures: ['h1'], seed: 1 }) }] } }];
  const event = { type: 'tool/result', data: { callId: 'call-from-history', result: { isError: true, error: 'abstract quota exhausted' } } };
  assert.equal(isToolFailureEvent(event), true);
  const extracted = extractFailedExecution(event, history);
  assert.equal(extracted.toolName, 'abstract.train');
  assert.deepEqual(extracted.arguments, { keyFeatures: ['h1'], seed: 1 });
  const { machine, runs } = makeMachine();
  await machine.submitEvent('sess-history', event, history);
  const result = await machine.submitEvent('sess-history', userEvent('failure-rerun-recovery: {"action":"rerun"}'));
  assert.equal(result.allowed, true);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].plan.arguments, { keyFeatures: ['h1'], seed: 1 });
});

test('rerun needs a previous failure', async () => {
  const { machine, runs } = makeMachine();
  const result = await machine.submitUserInput('sess-no-failure', 'failure-rerun-recovery: {"action":"rerun"}');
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'no-failed-execution');
  assert.equal(runs.length, 0);
});

test('a failed rerun becomes the new failed execution without auto retry', async () => {
  const { machine, runs } = makeMachine(() => ({ isError: true, error: { message: 'still failing' } }));
  await machine.submitEvent('sess-retry', failureEvent());
  const result = await machine.submitEvent('sess-retry', userEvent('failure-rerun-recovery: {"action":"rerun"}'));
  assert.equal(result.allowed, true);
  assert.equal(runs.length, 1);
  const state = machine.getState('sess-retry');
  assert.equal(state.reruns.length, 1);
  assert.equal(state.failed.callId, 'run-id-1');
  assert.equal(state.failed.toolName, 'abstract.train');
});

test('state is isolated between sessions', async () => {
  const { machine, runs } = makeMachine();
  await machine.submitEvent('sess-a', failureEvent());
  const first = await machine.submitUserInput('sess-a', 'failure-rerun-recovery: {"action":"rerun"}');
  assert.equal(first.allowed, true);
  const second = await machine.submitUserInput('sess-b', 'failure-rerun-recovery: {"action":"rerun"}');
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'no-failed-execution');
  assert.equal(runs.length, 1);
});

test('command parser rejects non-commands and invalid modified plans', () => {
  assert.equal(parseRecoveryCommand('ordinary text'), null);
  assert.equal(parseRecoveryCommand('failure-rerun-recovery: {bad json}').error, 'invalid-command-json');
  assert.equal(parseRecoveryCommand('failure-rerun-recovery: {"action":"rerun","modifiedPlan":{}}').error, 'modified-plan-empty');
  assert.equal(parseRecoveryCommand('failure-rerun-recovery: {"action":"rerun","modifiedPlan":{"arguments":"not-object"}}').error, 'modified-plan-arguments-must-be-object');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('failureRerunRecovery');
  assert.ok(service && typeof service.handleEvent === 'function', 'failureRerunRecovery service must be mounted');
  assert.ok(typeof service.getState === 'function', 'getState must be exposed');
  const sidNegative = 'frc-negative-' + nodeCrypto.randomUUID();
  const sidPositive = 'frc-positive-' + nodeCrypto.randomUUID();
  const sidModified = 'frc-modified-' + nodeCrypto.randomUUID();
  let targetTool = '__failure_rerun_recovery_probe_tool__';
  try {
    const definitions = ctx.tools.definitions(undefined);
    const list = Array.isArray(definitions) ? definitions : [];
    const zeroArgs = list.filter((definition) => definition && typeof definition.name === 'string' && isZeroRequired(definition));
    const safeWords = ['echo', 'ping', 'status', 'info', 'list', 'read', 'get', 'time', 'noop', 'inspect'];
    const preferred = zeroArgs.find((definition) => {
      const lower = definition.name.toLowerCase();
      return safeWords.some((word) => lower.includes(word));
    });
    const chosen = preferred ?? zeroArgs[0] ?? null;
    if (chosen) targetTool = chosen.name;
  } catch (err) {
  }
  const makeFailure = () => ({
    type: 'tool/result',
    data: {
      callId: 'call-' + nodeCrypto.randomUUID(),
      name: targetTool,
      arguments: { abstract: true },
      result: { isError: true, error: { message: 'abstract quota exhausted' } }
    }
  });
  try {
    await service.handleEvent(sidNegative, makeFailure(), []);
    const negative = await service.handleEvent(sidNegative, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'The abstract problem was handled; no rerun requested.' }] }
    });
    assert.equal(negative.allowed, false, 'no explicit request must not rerun');
    assert.equal(service.getState(sidNegative).reruns.length, 0, 'no rerun call without request');
    await service.handleEvent(sidPositive, makeFailure(), []);
    const positive = await service.handleEvent(sidPositive, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'failure-rerun-recovery: {"action":"rerun"}' }] }
    });
    assert.equal(positive.allowed, true, 'explicit rerun request must be released');
    const positiveState = service.getState(sidPositive);
    assert.equal(positiveState.reruns.length, 1, 'one rerun call must be recorded');
    assert.ok(positiveState.reruns[0].rerunId, 'rerun must have a fresh call id');
    assert.ok(positiveState.reruns[0].result !== null || positiveState.reruns[0].error !== null, 'rerun must produce a new execution outcome');
    await service.handleEvent(sidModified, makeFailure(), []);
    const modified = await service.handleEvent(sidModified, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'failure-rerun-recovery: {"action":"rerun","modifiedPlan":{"arguments":{"abstract":false}}}' }] }
    });
    assert.equal(modified.allowed, true, 'modified plan request must be released');
    assert.equal(modified.modified, true, 'modified plan must be marked modified');
    const modifiedState = service.getState(sidModified);
    assert.equal(modifiedState.reruns.length, 1, 'modified rerun must be recorded');
    assert.deepEqual(modifiedState.reruns[0].plan.arguments, { abstract: false }, 'modified plan arguments must be used');
  } finally {
    try { service.clearSession(sidNegative); } catch (err) {}
    try { service.clearSession(sidPositive); } catch (err) {}
    try { service.clearSession(sidModified); } catch (err) {}
  }
}
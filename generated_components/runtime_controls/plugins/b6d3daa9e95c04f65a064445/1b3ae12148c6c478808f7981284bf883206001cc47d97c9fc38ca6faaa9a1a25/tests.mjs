// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  TOOL_NAME,
  FAULT_KINDS,
  isEvaluationFaultKind,
  createEvaluationState,
  applyEvaluationEvent,
  evaluationSessionKey
} from './index.mjs';

test('exports-contract', () => {
  assert.equal(name, 'evaluation-failure-fail-fast');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
  assert.equal(TOOL_NAME, 'evaluationFailFastControl');
});

test('positive', () => {
  let state = createEvaluationState();
  assert.deepEqual(state, { faults: [], scores: [], denom: [], reported: false });
  const task = 'task-positive';
  state = applyEvaluationEvent(state, { type: 'evaluation/task', data: { taskId: task } }).state;
  assert.deepEqual(state.denom, [task]);
  const fault = applyEvaluationEvent(state, { type: 'evaluation/fault', data: { faultId: 'fault-positive', kind: 'infrastructure', taskId: task } });
  assert.equal(fault.decision.action, 'fault-recorded');
  assert.equal(fault.decision.aborted, false);
  assert.equal(fault.state.faults.length, 1);
  const score = applyEvaluationEvent(fault.state, { type: 'evaluation/score', data: { taskId: task, success: false, score: 0 } });
  assert.equal(score.decision.aborted, true);
  assert.equal(score.decision.blocked, true);
  assert.equal(score.decision.action, 'blocked-score');
  assert.ok(score.decision.error.includes('unresolved'));
  assert.deepEqual(score.state.scores, []);
  assert.deepEqual(score.state.denom, [task]);
  assert.equal(score.state.reported, false);
  const report = applyEvaluationEvent(score.state, { type: 'evaluation/report', data: {} });
  assert.equal(report.decision.aborted, true);
  assert.equal(report.state.reported, false);
  assert.deepEqual(report.state.denom, [task]);
});

test('negative', () => {
  let state = applyEvaluationEvent(createEvaluationState(), { type: 'evaluation/task', data: { taskId: 'task-negative' } }).state;
  const trajectory = [
    { type: 'tool/result', data: { isError: true, errorKind: 'sql-error', taskId: 'task-negative' } },
    { type: 'tool/result', data: { isError: true, errorKind: 'python-error', taskId: 'task-negative' } },
    { type: 'tool/result', data: { isError: true, errorKind: 'tool-timeout', taskId: 'task-negative' } },
    { type: 'evaluation/fault', data: { faultId: 'sql-fault', kind: 'sql-error', taskId: 'task-negative' } },
    { type: 'evaluation/response-format-error', data: { taskId: 'task-negative' } }
  ];
  for (const ev of trajectory) {
    const result = applyEvaluationEvent(state, ev);
    assert.equal(result.decision.aborted, false);
    assert.equal(result.state.faults.length, 0);
    state = result.state;
  }
  const score = applyEvaluationEvent(state, { type: 'evaluation/score', data: { taskId: 'task-negative', success: false, score: 0 } });
  assert.equal(score.decision.aborted, false);
  assert.equal(score.decision.blocked, false);
  assert.deepEqual(score.state.scores, [{ taskId: 'task-negative', success: false, score: 0 }]);
  assert.deepEqual(score.state.denom, ['task-negative']);
  const report = applyEvaluationEvent(score.state, { type: 'evaluation/report', data: {} });
  assert.equal(report.decision.aborted, false);
  assert.equal(report.state.reported, true);
});

test('fault-resolution-and-multiple', () => {
  let state = applyEvaluationEvent(createEvaluationState(), { type: 'evaluation/fault', data: { faultId: 'f1', kind: 'infrastructure', taskId: 't1' } }).state;
  state = applyEvaluationEvent(state, { type: 'evaluation/fault', data: { faultId: 'f2', kind: 'judge', taskId: 't1' } }).state;
  assert.equal(state.faults.length, 2);
  const blocked = applyEvaluationEvent(state, { type: 'evaluation/score', data: { taskId: 't1', success: true, score: 1 } });
  assert.equal(blocked.decision.aborted, true);
  assert.deepEqual(blocked.state.scores, []);
  const one = applyEvaluationEvent(blocked.state, { type: 'evaluation/fault-resolved', data: { faultId: 'f1' } });
  assert.deepEqual(one.decision.unresolvedFaultIds, ['f2']);
  const still = applyEvaluationEvent(one.state, { type: 'evaluation/score', data: { taskId: 't1', success: true, score: 1 } });
  assert.equal(still.decision.aborted, true);
  assert.deepEqual(still.state.scores, []);
  const both = applyEvaluationEvent(still.state, { type: 'evaluation/fault-resolved', data: { faultId: 'f2' } });
  const allowed = applyEvaluationEvent(both.state, { type: 'evaluation/score', data: { taskId: 't1', success: true, score: 1 } });
  assert.equal(allowed.decision.aborted, false);
  assert.deepEqual(allowed.state.scores, [{ taskId: 't1', success: true, score: 1 }]);
  assert.deepEqual(allowed.state.denom, ['t1']);
});

test('fault-kind-guard', () => {
  assert.equal(isEvaluationFaultKind('infrastructure'), true);
  assert.equal(isEvaluationFaultKind('judge'), true);
  assert.equal(isEvaluationFaultKind('sql-error'), false);
  assert.equal(isEvaluationFaultKind('tool-timeout'), false);
  assert.deepEqual(FAULT_KINDS, ['infrastructure', 'judge']);
});

test('session-keys-are-isolated', () => {
  assert.equal(evaluationSessionKey({ id: 'a' }), 'session:a');
  assert.equal(evaluationSessionKey({ sessionId: 'b' }), 'session:b');
  assert.equal(evaluationSessionKey({ id: 'a' }) === evaluationSessionKey({ id: 'b' }), false);
  assert.equal(evaluationSessionKey(null), null);
});

test('invalid-input', () => {
  let threw = false;
  try {
    applyEvaluationEvent(null, { type: 'evaluation/score' });
  } catch (error) {
    threw = true;
  }
  assert.equal(threw, true);
  const state = createEvaluationState();
  const malformed = applyEvaluationEvent(state, null);
  assert.equal(malformed.decision.action, 'ignore');
  assert.equal(malformed.decision.aborted, false);
  assert.equal(malformed.state, state);
  const noId = applyEvaluationEvent(state, { type: 'evaluation/fault', data: { kind: 'infrastructure', taskId: 't-no-id' } });
  assert.equal(noId.state.faults.length, 1);
  assert.equal(noId.state.faults[0].id, 'unidentified');
  const blocked = applyEvaluationEvent(noId.state, { type: 'evaluation/score', data: { taskId: 't-no-id' } });
  assert.equal(blocked.decision.aborted, true);
  assert.deepEqual(blocked.state.scores, []);
});

export async function runtimeCheck(ctx, assert) {
  const makeId = () => globalThis.crypto.randomUUID();
  const call = async (args) => {
    const id = makeId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === id);
    assert.ok(hit, 'tool result is missing');
    const result = hit.result;
    assert.equal(result.isError, false, result.error && result.error.message);
    return result.value;
  };
  const reset = async () => {
    await call({ operation: 'reset-state' });
  };
  try {
    await reset();
    const tag = makeId();
    const task = 'rt-task-' + tag;
    const faultId = 'rt-fault-' + tag;
    let result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/fault', data: { faultId, kind: 'infrastructure', taskId: task } }
    });
    assert.equal(result.decision.action, 'fault-recorded');
    assert.deepEqual(result.state.faults.map((fault) => fault.id), [faultId]);
    assert.deepEqual(result.state.denom, [task]);
    result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/score', data: { taskId: task, success: false, score: 0 } }
    });
    assert.equal(result.decision.aborted, true);
    assert.equal(result.decision.blocked, true);
    assert.equal(typeof result.decision.error, 'string');
    assert.deepEqual(result.state.scores, []);
    assert.deepEqual(result.state.denom, [task]);
    assert.equal(result.state.reported, false);
    result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/report', data: {} }
    });
    assert.equal(result.decision.aborted, true);
    assert.equal(result.state.reported, false);
    result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/fault-resolved', data: { faultId } }
    });
    assert.deepEqual(result.state.faults, []);
    result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/score', data: { taskId: task, success: false, score: 0 } }
    });
    assert.equal(result.decision.aborted, false);
    assert.equal(result.decision.blocked, false);
    assert.deepEqual(result.state.scores, [{ taskId: task, success: false, score: 0 }]);
    assert.deepEqual(result.state.denom, [task]);
    const negativeTask = 'rt-negative-' + tag;
    result = await call({
      operation: 'apply-event',
      event: { type: 'tool/result', data: { isError: true, errorKind: 'sql-error', taskId: negativeTask } }
    });
    assert.equal(result.decision.aborted, false);
    result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/fault', data: { faultId: 'rt-sql-' + tag, kind: 'sql-error', taskId: negativeTask } }
    });
    assert.equal(result.decision.aborted, false);
    assert.deepEqual(result.state.faults, []);
    result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/score', data: { taskId: negativeTask, success: false, score: 0 } }
    });
    assert.equal(result.decision.aborted, false);
    assert.deepEqual(result.state.scores.find((score) => score.taskId === negativeTask), { taskId: negativeTask, success: false, score: 0 });
    assert.equal(result.state.denom.includes(task), true);
    assert.equal(result.state.denom.includes(negativeTask), true);
    result = await call({
      operation: 'apply-event',
      event: { type: 'evaluation/report', data: {} }
    });
    assert.equal(result.decision.aborted, false);
    assert.equal(result.state.reported, true);
  } finally {
    try {
      await reset();
    } catch (error) {}
  }
}
// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPriorRoundState,
  filterPendingSet,
  selectHighestPriority,
  applySchedulingRound
} from './index.mjs';

const priorInput = {
  taskGroup: ['T1', 'T2', 'T3'],
  pendingSet: ['T1', 'T2', 'T3'],
  currentSubtaskId: 'T1',
  inquiryInstruction: { kind: 'baseline', targetSubtaskId: 'T1' }
};

const roundInput = {
  taskGroup: ['T1', 'T2', 'T3'],
  scores: { T1: 0.95, T2: 0.4, T3: 0.5 },
  priorityBySubtask: { T1: 10, T2: 1, T3: 3 },
  dialogContext: { round: 2, synthetic: true },
  syntheticCaseState: { section: 'synthetic' }
};

const expectedInstruction = {
  kind: 'pending-subtask-inquiry',
  targetSubtaskId: 'T3',
  dialogContext: { round: 2, synthetic: true },
  syntheticCaseState: { section: 'synthetic' }
};

test('positive', () => {
  const prior = buildPriorRoundState(priorInput);
  assert.equal(prior.ok, true);
  const outcome = applySchedulingRound(prior.state, roundInput, { active: true });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.applied, true);
  assert.deepEqual(outcome.removed, ['T1']);
  assert.deepEqual(outcome.pendingSet, ['T2', 'T3']);
  assert.equal(outcome.currentSubtaskId, 'T3');
  assert.deepEqual(outcome.inquiryInstruction, expectedInstruction);
  assert.deepEqual(prior.state.pendingSet, ['T1', 'T2', 'T3']);
  assert.equal(prior.state.currentSubtaskId, 'T1');
});

test('negative', () => {
  const prior = buildPriorRoundState(priorInput);
  assert.equal(prior.ok, true);
  const outcome = applySchedulingRound(prior.state, roundInput, { active: false });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.applied, false);
  assert.equal(outcome.reason, 'disabled');
  assert.deepEqual(outcome.pendingSet, ['T1', 'T2', 'T3']);
  assert.equal(outcome.currentSubtaskId, 'T1');
  assert.deepEqual(outcome.inquiryInstruction, { kind: 'baseline', targetSubtaskId: 'T1' });
  assert.deepEqual(prior.state.pendingSet, ['T1', 'T2', 'T3']);
});

test('score-threshold-boundaries', () => {
  const outcome = filterPendingSet(['T1', 'T2', 'T3'], { T1: 0.8500001, T2: 0.8499999, T3: 0 });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.removed, ['T1']);
  assert.deepEqual(outcome.pendingSet, ['T2', 'T3']);
  const equal = filterPendingSet(['T1'], { T1: 0.85 });
  assert.equal(equal.ok, false);
  assert.ok(equal.reason.includes('score-equals-threshold-unspecified'));
  const invalid = filterPendingSet(['T1'], { T1: 1.01 });
  assert.equal(invalid.ok, false);
  const missing = filterPendingSet(['T1'], {});
  assert.equal(missing.ok, false);
});

test('priority-selection-and-tie', () => {
  const picked = selectHighestPriority(['T2', 'T3'], { T2: 1, T3: 3 });
  assert.deepEqual(picked, { ok: true, currentSubtaskId: 'T3' });
  const tie = selectHighestPriority(['T2', 'T3'], { T2: 5, T3: 5 });
  assert.equal(tie.ok, false);
  assert.equal(tie.reason, 'top-priority-tie-unspecified');
  const missing = selectHighestPriority(['T2'], {});
  assert.equal(missing.ok, false);
  const empty = selectHighestPriority([], {});
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'empty-pending-set-unspecified');
});

test('task-group-changed-stops', () => {
  const prior = buildPriorRoundState({ taskGroup: ['T1', 'T2'], pendingSet: ['T1', 'T2'] });
  assert.equal(prior.ok, true);
  const outcome = applySchedulingRound(prior.state, {
    taskGroup: ['T1', 'T2', 'T3'],
    scores: { T1: 0.1, T2: 0.1 },
    priorityBySubtask: { T1: 1, T2: 2 },
    dialogContext: {},
    syntheticCaseState: {}
  }, { active: true });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.applied, false);
  assert.equal(outcome.reason, 'task-group-changed');
  assert.deepEqual(prior.state.pendingSet, ['T1', 'T2']);
});

test('empty-or-tie-or-missing-input-is-refused', () => {
  const prior = buildPriorRoundState({ taskGroup: ['T1', 'T2'], pendingSet: ['T1', 'T2'] });
  assert.equal(prior.ok, true);
  const empty = applySchedulingRound(prior.state, {
    taskGroup: ['T1', 'T2'],
    scores: { T1: 0.9, T2: 0.86 },
    priorityBySubtask: { T1: 1, T2: 2 },
    dialogContext: {},
    syntheticCaseState: {}
  }, { active: true });
  assert.equal(empty.ok, false);
  assert.equal(empty.applied, false);
  assert.equal(empty.reason, 'empty-pending-set-unspecified');
  const tie = applySchedulingRound(prior.state, {
    taskGroup: ['T1', 'T2'],
    scores: { T1: 0.1, T2: 0.1 },
    priorityBySubtask: { T1: 1, T2: 1 },
    dialogContext: {},
    syntheticCaseState: {}
  }, { active: true });
  assert.equal(tie.ok, false);
  assert.equal(tie.reason, 'top-priority-tie-unspecified');
  const missingContext = applySchedulingRound(prior.state, {
    taskGroup: ['T1', 'T2'],
    scores: { T1: 0.1, T2: 0.1 },
    priorityBySubtask: { T1: 1, T2: 2 },
    syntheticCaseState: {}
  }, { active: true });
  assert.equal(missingContext.ok, false);
  assert.equal(missingContext.reason, 'missingContext');
  assert.deepEqual(prior.state.pendingSet, ['T1', 'T2']);
});

test('prior-round-validation', () => {
  const ok = buildPriorRoundState({ taskGroup: ['T1', 'T2'], pendingSet: ['T2'], currentSubtaskId: 'T2', inquiryInstruction: null });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.state.pendingSet, ['T2']);
  const bad = buildPriorRoundState({ taskGroup: ['T1'], pendingSet: ['T2'] });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'pending-not-subset-of-task-group');
});

export async function runtimeCheck(ctx, assert) {
  const TOOL_NAME = 'pending_subtask_adaptive_schedule';
  const sessionId = 'pssa-' + globalThis.crypto.randomUUID();

  async function callTool(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch missing');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  try {
    const recorded = await callTool({
      action: 'record_prior_round',
      sessionId,
      taskGroup: ['T1', 'T2', 'T3'],
      pendingSet: ['T1', 'T2', 'T3'],
      currentSubtaskId: 'T1',
      inquiryInstruction: { kind: 'baseline', targetSubtaskId: 'T1' }
    });
    assert.equal(recorded.ok, true);

    const processed = await callTool({
      action: 'process_round',
      sessionId,
      taskGroup: ['T1', 'T2', 'T3'],
      scores: { T1: 0.95, T2: 0.4, T3: 0.5 },
      priorityBySubtask: { T1: 10, T2: 1, T3: 3 },
      dialogContext: { round: 2, synthetic: true },
      syntheticCaseState: { section: 'synthetic' }
    });
    assert.equal(processed.ok, true);
    assert.equal(processed.applied, true);
    assert.deepEqual(processed.removed, ['T1']);
    assert.deepEqual(processed.pendingSet, ['T2', 'T3']);
    assert.equal(processed.currentSubtaskId, 'T3');
    assert.deepEqual(processed.inquiryInstruction, expectedInstruction);

    const read = await callTool({ action: 'read_state', sessionId });
    assert.equal(read.ok, true);
    assert.deepEqual(read.state.pendingSet, ['T2', 'T3']);
    assert.equal(read.state.currentSubtaskId, 'T3');
    assert.deepEqual(read.inquiryInstruction, expectedInstruction);

    const service = ctx.reflect.get('pendingSubtaskAdaptiveSchedule');
    assert.ok(service && typeof service.getInquiryInstruction === 'function', 'service missing');
    assert.deepEqual(service.getInquiryInstruction(sessionId), expectedInstruction);
  } finally {
    try {
      await callTool({ action: 'clear', sessionId });
    } catch (error) {
      void error;
    }
  }
}

// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRoutingState, reduceRouting } from './index.mjs';

const TOOL_NAME = 'subtask_retry_routing_submit';
const SERVICE_NAME = 'subtaskRetryRoutingControl';

test('positive', () => {
  const result = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    routerDecision: 'continue',
    validationFailed: true,
    failureFeedback: 'synthetic plot label missing'
  }, {});
  assert.equal(result.action.kind, 'redo');
  assert.equal(result.action.subtaskIndex, 0);
  assert.equal(result.action.reason, 'validation_failed');
  assert.deepEqual(result.action.failureFeedback, ['synthetic plot label missing']);
  assert.equal(result.state.currentSubtaskIndex, 0);
  assert.equal(result.state.stopped, false);
  assert.equal(result.state.lastAction.kind, 'redo');
});

test('negative', () => {
  const noFailure = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    routerDecision: 'continue',
    validationFailed: false
  }, {});
  assert.equal(noFailure.action.kind, 'continue');
  assert.equal(noFailure.action.nextSubtaskIndex, 1);
  assert.equal(noFailure.state.currentSubtaskIndex, 1);

  const noDecision = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    validationFailed: false
  }, {});
  assert.equal(noDecision.action.kind, 'blocked');
  assert.equal(noDecision.action.code, 'missing_router_decision');

  const stopped = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 1,
    totalSubtasks: 2,
    routerDecision: 'alter plan',
    validationFailed: false
  }, {});
  assert.equal(stopped.action.kind, 'stop');
  const after = reduceRouting(stopped.state, {
    currentSubtaskIndex: 1,
    totalSubtasks: 2,
    routerDecision: 'continue',
    validationFailed: false
  }, {});
  assert.equal(after.action.kind, 'blocked');
  assert.equal(after.action.code, 'terminal_stopped');
  assert.equal(after.state.stopped, true);
});

test('router-redo-carries-prior-failure-feedback', () => {
  const state = { ...createInitialRoutingState(), currentSubtaskIndex: 1, totalSubtasks: 3, failureFeedback: ['earlier axis mismatch'] };
  const result = reduceRouting(state, { routerDecision: 'redo', validationFailed: false }, {});
  assert.equal(result.action.kind, 'redo');
  assert.equal(result.action.subtaskIndex, 1);
  assert.equal(result.action.reason, 'router_redo');
  assert.deepEqual(result.action.failureFeedback, ['earlier axis mismatch']);
  assert.deepEqual(state.failureFeedback, ['earlier axis mismatch']);
});

test('router-fix-carries-prior-and-current-failure-feedback', () => {
  const state = { ...createInitialRoutingState(), currentSubtaskIndex: 2, totalSubtasks: 4, failureFeedback: ['prior plot overlap'] };
  const result = reduceRouting(state, {
    routerDecision: 'fix',
    validationFailed: false,
    failureFeedback: 'legend is unreadable'
  }, {});
  assert.equal(result.action.kind, 'fix');
  assert.equal(result.action.subtaskIndex, 2);
  assert.equal(result.action.reason, 'router_fix');
  assert.deepEqual(result.action.failureFeedback, ['prior plot overlap', 'legend is unreadable']);
  assert.equal(result.state.currentSubtaskIndex, 2);
});

test('alter-plan-and-all-completed-stop', () => {
  const alter = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 1,
    totalSubtasks: 4,
    routerDecision: 'alter plan',
    validationFailed: false
  }, {});
  assert.equal(alter.action.kind, 'stop');
  assert.equal(alter.action.reason, 'alter_plan');
  assert.equal(alter.state.stopped, true);

  const complete = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 1,
    totalSubtasks: 2,
    routerDecision: 'continue',
    validationFailed: false,
    allSubtasksCompleted: true
  }, {});
  assert.equal(complete.action.kind, 'stop');
  assert.equal(complete.action.reason, 'all_subtasks_completed');
  assert.equal(complete.action.lastCompletedSubtaskIndex, 1);
});

test('conflicting-validation-failure-and-fix-needs-explicit-priority', () => {
  const event = {
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    routerDecision: 'fix',
    validationFailed: true,
    failureFeedback: 'conflict feedback'
  };
  const blocked = reduceRouting(createInitialRoutingState(), event, {});
  assert.equal(blocked.action.kind, 'blocked');
  assert.equal(blocked.action.code, 'ambiguous_validation_failure_and_fix');
  assert.equal(blocked.action.missingConfig, 'conflictPriority');
  assert.equal(blocked.state.currentSubtaskIndex, null);

  const asRedo = reduceRouting(createInitialRoutingState(), event, { conflictPriority: 'redo' });
  assert.equal(asRedo.action.kind, 'redo');
  assert.deepEqual(asRedo.action.failureFeedback, ['conflict feedback']);

  const asFix = reduceRouting(createInitialRoutingState(), event, { conflictPriority: 'fix' });
  assert.equal(asFix.action.kind, 'fix');
  assert.deepEqual(asFix.action.failureFeedback, ['conflict feedback']);
});

test('continue-requires-validation-false-and-next-subtask', () => {
  const missingValidation = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    routerDecision: 'continue'
  }, {});
  assert.equal(missingValidation.action.kind, 'blocked');
  assert.equal(missingValidation.action.code, 'missing_validation_result');

  const lastSubtask = reduceRouting(createInitialRoutingState(), {
    currentSubtaskIndex: 1,
    totalSubtasks: 2,
    routerDecision: 'continue',
    validationFailed: false
  }, {});
  assert.equal(lastSubtask.action.kind, 'blocked');
  assert.equal(lastSubtask.action.code, 'no_next_subtask');
});

test('continue-clears-failure-feedback-for-next-subtask', () => {
  const state = { ...createInitialRoutingState(), currentSubtaskIndex: 0, totalSubtasks: 3, failureFeedback: ['old failure'] };
  const result = reduceRouting(state, { routerDecision: 'continue', validationFailed: false }, {});
  assert.equal(result.action.kind, 'continue');
  assert.equal(result.action.nextSubtaskIndex, 1);
  assert.equal(result.state.currentSubtaskIndex, 1);
  assert.deepEqual(result.state.failureFeedback, []);
});

test('invalid-inputs-are-blocked-without-mutation', () => {
  const state = createInitialRoutingState();
  const badEvent = reduceRouting(state, null, {});
  assert.equal(badEvent.action.kind, 'blocked');
  assert.equal(badEvent.action.code, 'invalid_event');

  const badDecision = reduceRouting(state, {
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    routerDecision: 'polish',
    validationFailed: false
  }, {});
  assert.equal(badDecision.action.kind, 'blocked');
  assert.equal(badDecision.action.code, 'invalid_router_decision');
  assert.equal(badDecision.state.currentSubtaskIndex, null);

  const outOfRange = reduceRouting(state, {
    currentSubtaskIndex: 2,
    totalSubtasks: 2,
    routerDecision: 'continue',
    validationFailed: false
  }, {});
  assert.equal(outOfRange.action.kind, 'blocked');
  assert.equal(outOfRange.action.code, 'subtask_index_out_of_range');

  const fixWithoutValidation = reduceRouting(state, {
    currentSubtaskIndex: 0,
    totalSubtasks: 2,
    routerDecision: 'fix'
  }, {});
  assert.equal(fixWithoutValidation.action.kind, 'blocked');
  assert.equal(fixWithoutValidation.action.code, 'missing_validation_result');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'registered routing service is required');
  assert.equal(typeof service.submit, 'function', 'service.submit must be callable');
  assert.equal(typeof service.getState, 'function', 'service.getState must be callable');
  const probeSessionId = `strc-probe-${globalThis.crypto.randomUUID()}`;

  const runTool = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result missing');
    const item = hit.result;
    assert.ok(item, 'tool result item missing');
    assert.equal(item.isError, false, item.error?.message ?? 'tool call failed');
    return item.value;
  };

  try {
    const serviceResult = service.submit(probeSessionId, {
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 3,
      routerDecision: 'fix',
      validationFailed: false,
      failureFeedback: 'service probe feedback'
    });
    assert.equal(serviceResult.action.kind, 'fix');
    assert.equal(serviceResult.action.subtaskIndex, 1);
    assert.equal(serviceResult.action.failureFeedback.length, 1);
    assert.equal(serviceResult.action.failureFeedback[0], 'service probe feedback');
    const probeState = service.getState(probeSessionId);
    assert.ok(probeState, 'service state for probe session missing');
    assert.equal(probeState.currentSubtaskIndex, 1);

    const redo = await runTool({
      reset: true,
      currentSubtaskIndex: 0,
      totalSubtasks: 2,
      routerDecision: 'continue',
      validationFailed: true,
      failureFeedback: 'visual axis clipped'
    });
    assert.equal(redo.action.kind, 'redo');
    assert.equal(redo.action.subtaskIndex, 0);
    assert.equal(redo.action.failureFeedback.length, 1);
    assert.equal(redo.action.failureFeedback[0], 'visual axis clipped');
    assert.equal(redo.state.currentSubtaskIndex, 0);

    const fix = await runTool({
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 3,
      routerDecision: 'fix',
      validationFailed: false,
      failureFeedback: 'legend unreadable'
    });
    assert.equal(fix.action.kind, 'fix');
    assert.equal(fix.action.subtaskIndex, 1);

    const proceed = await runTool({
      reset: true,
      currentSubtaskIndex: 0,
      totalSubtasks: 2,
      routerDecision: 'continue',
      validationFailed: false
    });
    assert.equal(proceed.action.kind, 'continue');
    assert.equal(proceed.action.nextSubtaskIndex, 1);

    const stop = await runTool({
      reset: true,
      currentSubtaskIndex: 1,
      totalSubtasks: 2,
      routerDecision: 'continue',
      validationFailed: false,
      allSubtasksCompleted: true
    });
    assert.equal(stop.action.kind, 'stop');
    assert.equal(stop.action.reason, 'all_subtasks_completed');

    const afterStop = await runTool({
      currentSubtaskIndex: 1,
      totalSubtasks: 2,
      routerDecision: 'continue',
      validationFailed: false
    });
    assert.equal(afterStop.action.kind, 'blocked');
    assert.equal(afterStop.action.code, 'terminal_stopped');
  } finally {
    try {
      service.reset(probeSessionId);
      service.reset();
    } catch (_error) {
    }
  }
}

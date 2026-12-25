// LOCKED: false
import test from 'node:test';
import { equal, deepEqual } from 'node:assert/strict';
import {
  toolNames,
  presentPlanState,
  requestPlanRevision,
  applyPlanRevision,
  submitPlanApproval,
  evaluateToolCall,
  markNodesGrounded
} from './index.mjs';

test('positive', () => {
  const created = presentPlanState(null, {
    planId: 'plan-positive',
    operations: ['load-image', 'segment-tissue']
  });
  equal(created.ok, true);
  equal(created.state.phase, 'pending-review');

  const blockedBefore = evaluateToolCall(created.state, toolNames.groundNodes, { planId: 'plan-positive' });
  equal(blockedBefore.allow, false);
  const blockedGrounding = markNodesGrounded(created.state, 'plan-positive');
  equal(blockedGrounding.ok, false);
  deepEqual(blockedGrounding.state.groundedOperations, []);

  const requested = requestPlanRevision(created.state, {
    planId: 'plan-positive',
    request: 'Add filter operation'
  });
  equal(requested.ok, true);
  equal(requested.state.phase, 'revision-requested');
  equal(requested.state.revisionRequest, 'Add filter operation');

  const revised = applyPlanRevision(requested.state, {
    planId: 'plan-positive',
    operations: ['load-image', 'segment-tissue', 'filter-lymphocytes']
  });
  equal(revised.ok, true);
  equal(revised.state.version, 2);
  equal(revised.state.phase, 'pending-review');
  deepEqual(revised.state.operations, ['load-image', 'segment-tissue', 'filter-lymphocytes']);
  equal(revised.state.revisionRequest, null);
  equal(evaluateToolCall(revised.state, toolNames.groundNodes, { planId: 'plan-positive' }).allow, false);

  const approved = submitPlanApproval(revised.state, { planId: 'plan-positive', version: 2 });
  equal(approved.ok, true);
  equal(approved.state.phase, 'approved');
  equal(evaluateToolCall(approved.state, toolNames.groundNodes, { planId: 'plan-positive' }).allow, true);

  const grounded = markNodesGrounded(approved.state, 'plan-positive');
  equal(grounded.ok, true);
  deepEqual(grounded.state.groundedOperations, ['load-image', 'segment-tissue', 'filter-lymphocytes']);
});

test('negative', () => {
  const created = presentPlanState(null, {
    planId: 'plan-negative',
    operations: ['load-image', 'segment-tissue']
  });
  equal(created.ok, true);

  const verdict = evaluateToolCall(created.state, toolNames.groundNodes, { planId: 'plan-negative' });
  equal(verdict.allow, false);
  const attemptedGrounding = markNodesGrounded(created.state, 'plan-negative');
  equal(attemptedGrounding.ok, false);
  deepEqual(attemptedGrounding.state.groundedOperations, []);

  const unrequestedRevision = applyPlanRevision(created.state, {
    planId: 'plan-negative',
    operations: ['other-operation']
  });
  equal(unrequestedRevision.ok, false);
  deepEqual(created.state.operations, ['load-image', 'segment-tissue']);
});

test('revision request invalidates prior approval', () => {
  const created = presentPlanState(null, { planId: 'plan-reapprove', operations: ['a'] });
  const approved = submitPlanApproval(created.state, { planId: 'plan-reapprove', version: 1 });
  equal(approved.ok, true);
  equal(approved.state.phase, 'approved');

  const requested = requestPlanRevision(approved.state, {
    planId: 'plan-reapprove',
    request: 'change operation'
  });
  equal(requested.ok, true);
  equal(requested.state.phase, 'revision-requested');
  equal(evaluateToolCall(requested.state, toolNames.groundNodes, { planId: 'plan-reapprove' }).allow, false);
  equal(submitPlanApproval(requested.state, { planId: 'plan-reapprove', version: 1 }).ok, false);

  const applied = applyPlanRevision(requested.state, {
    planId: 'plan-reapprove',
    operations: ['b']
  });
  equal(applied.ok, true);
  equal(applied.state.version, 2);
  equal(submitPlanApproval(applied.state, { planId: 'plan-reapprove', version: 1 }).ok, false);
  const approvedAgain = submitPlanApproval(applied.state, { planId: 'plan-reapprove', version: 2 });
  equal(approvedAgain.ok, true);
  equal(evaluateToolCall(approvedAgain.state, toolNames.groundNodes, { planId: 'plan-reapprove' }).allow, true);
});

test('invalid inputs fail closed and unrelated tools are unaffected', () => {
  equal(presentPlanState(null, { planId: '', operations: ['a'] }).ok, false);
  equal(presentPlanState(null, { planId: 'p', operations: [] }).ok, false);
  equal(presentPlanState(null, { planId: 'p', operations: ['a', ''] }).ok, false);
  equal(submitPlanApproval(null, { planId: 'p', version: 1 }).ok, false);

  const plan = presentPlanState(null, { planId: 'p', operations: ['a'] }).state;
  equal(submitPlanApproval(plan, { planId: 'p', version: 2 }).ok, false);
  equal(submitPlanApproval(plan, { planId: 'other', version: 1 }).ok, false);
  equal(applyPlanRevision(plan, { planId: 'p', operations: ['b'] }).ok, false);
  equal(requestPlanRevision(plan, { planId: 'other' }).ok, false);
  equal(evaluateToolCall(plan, toolNames.groundNodes, { planId: 'other' }).allow, false);
  equal(evaluateToolCall(plan, 'someOtherHostTool', { planId: 'not-this-plan' }).allow, true);
  deepEqual(plan.operations, ['a']);
});

let runtimeSequence = 0;

function nextRuntimeId(prefix) {
  runtimeSequence += 1;
  return prefix + '-' + Date.now() + '-' + runtimeSequence;
}

async function callHostTool(ctx, name, input, id) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === id);
  if (!hit) throw new Error('missing tool result for ' + name);
  return hit.result;
}

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('planApprovalGate')
    : null;
  assert.ok(gate && typeof gate.presentPlan === 'function', 'planApprovalGate service is unavailable');

  const planId = nextRuntimeId('plan-approval-gate-probe');
  const initialOperations = ['load-image', 'segment-tissue'];
  const updatedOperations = ['load-image', 'segment-tissue', 'filter-lymphocytes'];
  gate.reset({});
  try {
    const presented = gate.presentPlan({ planId, operations: initialOperations });
    assert.equal(presented.ok, true, presented.reason || 'presentPlan failed');
    let state = gate.getState({}).state;
    assert.equal(state.phase, 'pending-review');

    const blocked = await callHostTool(ctx, toolNames.groundNodes, { planId }, nextRuntimeId('call-blocked'));
    assert.ok(blocked && blocked.isError === true, 'node grounding must be blocked before user approval');
    state = gate.getState({}).state;
    assert.equal(state.groundedOperations.length, 0);

    const requested = gate.requestRevision({ planId, request: 'add lymphocyte filtering' });
    assert.equal(requested.ok, true, requested.reason || 'requestRevision failed');
    const appliedResult = await callHostTool(
      ctx,
      toolNames.applyRevision,
      { planId, operations: updatedOperations },
      nextRuntimeId('call-revision')
    );
    assert.equal(appliedResult.isError, false, appliedResult.error ? appliedResult.error.message : 'revision tool failed');
    assert.equal(appliedResult.value.ok, true);
    assert.equal(appliedResult.value.version, 2);
    assert.equal(appliedResult.value.phase, 'pending-review');
    state = gate.getState({}).state;
    assert.equal(state.phase, 'pending-review');
    assert.equal(JSON.stringify(state.operations), JSON.stringify(updatedOperations));

    const stillBlocked = await callHostTool(ctx, toolNames.groundNodes, { planId }, nextRuntimeId('call-still-blocked'));
    assert.ok(stillBlocked && stillBlocked.isError === true, 'node grounding must stay blocked after revision until approval');
    state = gate.getState({}).state;
    assert.equal(state.groundedOperations.length, 0);

    const stale = gate.submitApproval({ planId, version: 1 });
    assert.equal(stale.ok, false);
    const approved = gate.submitApproval({ planId, version: 2 });
    assert.equal(approved.ok, true, approved.reason || 'submitApproval failed');
    state = gate.getState({}).state;
    assert.equal(state.phase, 'approved');

    const allowed = await callHostTool(ctx, toolNames.groundNodes, { planId }, nextRuntimeId('call-allowed'));
    assert.equal(allowed.isError, false, allowed.error ? allowed.error.message : 'node grounding call failed');
    assert.equal(allowed.value.ok, true);
    assert.equal(JSON.stringify(allowed.value.groundedOperations), JSON.stringify(updatedOperations));
    state = gate.getState({}).state;
    assert.equal(JSON.stringify(state.groundedOperations), JSON.stringify(updatedOperations));
  } finally {
    gate.reset({});
  }
}
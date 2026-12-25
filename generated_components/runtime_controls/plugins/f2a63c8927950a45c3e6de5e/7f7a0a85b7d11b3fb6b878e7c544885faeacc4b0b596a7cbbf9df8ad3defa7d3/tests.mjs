// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  submitPlanState,
  confirmPlanState,
  evaluateDispatchDecision,
  parseToolArgument,
  resolveSessionId,
  planIdOf
} from './index.mjs';

test('positive', () => {
  const plan = { goal: 'extract ontology concepts' };
  const pending = submitPlanState(null, 'plan-positive-1', plan);
  assert.deepEqual(pending, { planId: 'plan-positive-1', status: 'pending', plan });
  const blocked = evaluateDispatchDecision(pending, { targetAgent: 'worker', task: { step: 'extract' } });
  assert.equal(blocked.allowed, false);
  assert.equal(typeof blocked.reason, 'string');
  assert.ok(blocked.reason.includes('plan-positive-1'));
  const confirmed = confirmPlanState(pending, 'plan-positive-1');
  assert.deepEqual(confirmed, { planId: 'plan-positive-1', status: 'confirmed', plan });
  const allowed = evaluateDispatchDecision(confirmed, { targetAgent: 'worker', task: { step: 'extract' } });
  assert.equal(allowed.allowed, true);
});

test('negative', () => {
  const direct = evaluateDispatchDecision(null, { targetAgent: 'worker', task: { step: 'extract' } });
  assert.equal(direct.allowed, true);
  const pending = submitPlanState(null, 'plan-negative-1', { goal: 'align semantics' });
  const mismatched = confirmPlanState(pending, 'plan-negative-other');
  assert.deepEqual(mismatched, { planId: 'plan-negative-1', status: 'pending', plan: { goal: 'align semantics' } });
  const stillBlocked = evaluateDispatchDecision(mismatched, { targetAgent: 'worker' });
  assert.equal(stillBlocked.allowed, false);
});

test('confirmation identity and invalid inputs', () => {
  const pending = submitPlanState(null, 'plan-edge-1', { goal: 'review' });
  assert.equal(evaluateDispatchDecision(confirmPlanState(pending, 'plan-edge-2'), {}).allowed, false);
  const implicitConfirm = confirmPlanState(pending, null);
  assert.equal(implicitConfirm.status, 'confirmed');
  assert.equal(evaluateDispatchDecision(implicitConfirm, { planId: 'plan-edge-2' }).allowed, false);
  assert.equal(evaluateDispatchDecision(implicitConfirm, { planId: 12 }).allowed, false);
  assert.equal(evaluateDispatchDecision(implicitConfirm, { planId: 'plan-edge-1' }).allowed, true);
  assert.throws(() => submitPlanState(null, '', { goal: 'x' }), /planId/);
  assert.throws(() => parseToolArgument('not-json', 'plan'), /plan/);
  assert.deepEqual(parseToolArgument('{"goal":"x"}', 'plan'), { goal: 'x' });
  assert.throws(() => parseToolArgument(42, 'plan'), /plan/);
  assert.equal(evaluateDispatchDecision({ planId: 'p', status: 'unknown' }, {}).allowed, false);
  assert.equal(planIdOf({ planId: 'p-1' }), 'p-1');
  assert.equal(planIdOf({}), null);
  assert.equal(resolveSessionId({ agent: { session: { id: 's-1' } } }), 's-1');
  assert.equal(resolveSessionId({}), '__default_plan_confirmation_gate_session__');
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const planId = `rc-plan-${unique}`;
  const worker = `rc-worker-${unique}`;
  const missingPlanId = `rc-plan-missing-${unique}`;

  const callTool = async (name, args) => {
    const id = `rc-call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id,
        name,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(item => item.callId === id);
    assert.ok(hit, `missing tool result for ${name}`);
    return hit.result;
  };

  const assertBlocked = (item, context) => {
    if (item.isError) {
      const text = String(item.error?.message ?? item.error?.code ?? item.error ?? '');
      assert.ok(
        text.includes('plan-confirmation-gate') || text.includes('pending') || text.includes('confirmation'),
        `${context}: ${text}`
      );
      return;
    }
    assert.equal(item.value?.allowed, false, `${context}: ${JSON.stringify(item.value)}`);
    assert.equal(item.value?.accepted, false, `${context}: ${JSON.stringify(item.value)}`);
    const reason = String(item.value?.reason ?? '');
    assert.ok(
      reason.includes('plan-confirmation-gate') || reason.includes('pending') || reason.includes('confirmation'),
      `${context}: ${JSON.stringify(item.value)}`
    );
  };

  const submitted = await callTool('plan-confirmation-gate.submit-plan', {
    planId,
    plan: { planId, goal: 'extract concepts from synthetic text', steps: ['extract'] }
  });
  assert.equal(submitted.isError, false, submitted.error?.message);
  assert.equal(submitted.value.planId, planId);
  assert.equal(submitted.value.status, 'pending');
  assert.equal(submitted.value.dispatchAllowed, false);

  const blocked = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { planId, step: 'extract' },
    planId
  });
  assertBlocked(blocked, 'pending assignment');

  const wrongConfirm = await callTool('plan-confirmation-gate.confirm-plan', { planId: missingPlanId });
  assert.equal(wrongConfirm.isError, false, wrongConfirm.error?.message);
  assert.equal(wrongConfirm.value.confirmed, false);
  assert.equal(wrongConfirm.value.status, 'pending');
  assert.equal(wrongConfirm.value.dispatchAllowed, false);

  const stillBlocked = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { planId, step: 'extract' },
    planId
  });
  assertBlocked(stillBlocked, 'assignment after mismatched confirmation');

  const confirmed = await callTool('plan-confirmation-gate.confirm-plan', { planId });
  assert.equal(confirmed.isError, false, confirmed.error?.message);
  assert.equal(confirmed.value.planId, planId);
  assert.equal(confirmed.value.status, 'confirmed');
  assert.equal(confirmed.value.confirmed, true);
  assert.equal(confirmed.value.dispatchAllowed, true);

  const allowed = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { planId, step: 'extract' },
    planId
  });
  assert.equal(allowed.isError, false, allowed.error?.message);
  assert.equal(allowed.value.allowed, true, JSON.stringify(allowed.value));
  assert.equal(allowed.value.accepted, true, JSON.stringify(allowed.value));
  assert.equal(allowed.value.targetAgent, worker);
  assert.equal(allowed.value.planId, planId);

  const invalid = await callTool('plan-confirmation-gate.submit-plan', { plan: 42 });
  assert.equal(invalid.isError, true);
  assert.ok(invalid.error, 'schema violation should expose an error');
}

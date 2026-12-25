// LOCKED: false
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TOOLS,
  createGateState,
  gateActionCall,
  gateFollowupCall,
  applyUserDecision,
  executeAction,
  executeFollowup,
  inspectScope,
} from './index.mjs';

test('positive', () => {
  const state = createGateState();
  const scope = 'positive-scope';
  const args = { actionId: 'p1', action: 'synthetic-action', payload: 'original' };
  const first = gateActionCall(state, scope, args);
  assert.equal(typeof first, 'string');
  assert.equal(inspectScope(state, scope).executions.length, 0);
  const amend = applyUserDecision(state, scope, {
    actionId: 'p1',
    decision: 'amend',
    modifiedAction: 'synthetic-action-modified',
    modifiedPayload: 'modified',
  });
  assert.equal(amend.applied, true);
  assert.equal(gateActionCall(state, scope, args), undefined);
  const result = executeAction(state, scope, args);
  assert.equal(result.executed, true);
  assert.equal(result.action, 'synthetic-action-modified');
  assert.equal(result.payload, 'modified');
  const after = inspectScope(state, scope);
  assert.equal(after.executions.length, 1);
  assert.equal(after.executions[0].payload, 'modified');
  assert.equal(gateFollowupCall(state, scope, { actionId: 'p1', label: 'next' }), undefined);
  const next = executeFollowup(state, scope, { actionId: 'p1', label: 'next' });
  assert.equal(next.logged, true);
  assert.equal(inspectScope(state, scope).executions.length, 2);
});

test('negative', () => {
  const active = createGateState();
  const activeScope = 'negative-active-scope';
  const args = { actionId: 'n1', action: 'synthetic-action', payload: 'original' };
  assert.equal(typeof gateActionCall(active, activeScope, args), 'string');
  assert.equal(typeof gateFollowupCall(active, activeScope, { actionId: 'n1', label: 'after' }), 'string');
  assert.equal(inspectScope(active, activeScope).executions.length, 0);
  const stopped = createGateState();
  const stoppedScope = 'negative-stopped-scope';
  const ungated = executeAction(stopped, stoppedScope, args);
  assert.equal(ungated.executed, true);
  assert.equal(ungated.gated, false);
  assert.equal(ungated.payload, 'original');
  assert.equal(inspectScope(stopped, stoppedScope).executions.length, 1);
});

test('decision-paths', () => {
  const state = createGateState();
  const scope = 'decision-scope';
  const reqArgs = { actionId: 'd-request', action: 'synthetic-action', payload: 'v1' };
  assert.equal(typeof gateActionCall(state, scope, reqArgs), 'string');
  assert.equal(applyUserDecision(state, scope, { actionId: 'd-request', decision: 'request' }).applied, true);
  assert.equal(gateActionCall(state, scope, reqArgs), undefined);
  assert.equal(executeAction(state, scope, reqArgs).executed, true);
  assert.equal(gateActionCall(state, scope, reqArgs) !== undefined, true);
  const grantArgs = { actionId: 'd-grant', action: 'synthetic-action', payload: 'v2' };
  assert.equal(typeof gateActionCall(state, scope, grantArgs), 'string');
  assert.equal(applyUserDecision(state, scope, { actionId: 'd-grant', decision: 'grant' }).applied, true);
  assert.equal(gateActionCall(state, scope, grantArgs), undefined);
  const done = executeAction(state, scope, grantArgs);
  assert.equal(done.executed, true);
  assert.equal(done.payload, 'v2');
  assert.equal(applyUserDecision(state, scope, { actionId: 'missing', decision: 'grant' }).applied, false);
});

test('interrupt-and-invalid', () => {
  const state = createGateState();
  const scope = 'interrupt-scope';
  const args = { actionId: 'i1', action: 'synthetic-action', payload: 'v1' };
  assert.equal(typeof gateActionCall(state, scope, args), 'string');
  assert.equal(applyUserDecision(state, scope, { actionId: 'i1', decision: 'amend' }).applied, false);
  assert.equal(typeof gateActionCall(state, scope, args), 'string');
  assert.equal(applyUserDecision(state, scope, { actionId: 'i1', decision: 'interrupt' }).applied, true);
  assert.equal(applyUserDecision(state, scope, { actionId: 'i1', decision: 'grant' }).applied, false);
  assert.equal(typeof gateActionCall(state, scope, args), 'string');
  assert.equal(typeof gateFollowupCall(state, scope, { actionId: 'i1', label: 'after' }), 'string');
  assert.equal(executeAction(state, scope, args).executed, false);
  assert.equal(inspectScope(state, scope).executions.length, 0);
  assert.equal(applyUserDecision(state, scope, { actionId: 'i1', decision: 'invalid' }).applied, false);
});

test('scope-isolation', () => {
  const state = createGateState();
  const args = { actionId: 'same', action: 'synthetic-action', payload: 'v1' };
  assert.equal(typeof gateActionCall(state, 'scope-A', args), 'string');
  assert.equal(applyUserDecision(state, 'scope-A', { actionId: 'same', decision: 'grant' }).applied, true);
  assert.equal(typeof gateActionCall(state, 'scope-B', args), 'string');
  assert.equal(executeAction(state, 'scope-B', args).executed, false);
  assert.equal(executeAction(state, 'scope-A', args).executed, true);
  assert.equal(inspectScope(state, 'scope-A').executions.length, 1);
  assert.equal(inspectScope(state, 'scope-B').executions.length, 0);
});

test('followup-and-ungated-fallback', () => {
  const state = createGateState();
  const scope = 'followup-scope';
  const args = { actionId: 'f1', action: 'synthetic-action', payload: 'v1' };
  assert.equal(typeof gateActionCall(state, scope, args), 'string');
  assert.equal(typeof gateFollowupCall(state, scope, { actionId: 'f1', label: 'next' }), 'string');
  assert.equal(applyUserDecision(state, scope, { actionId: 'f1', decision: 'grant' }).applied, true);
  assert.equal(gateFollowupCall(state, scope, { actionId: 'f1', label: 'next' }), undefined);
  assert.equal(executeFollowup(state, scope, { actionId: 'f1', label: 'next' }).logged, true);
  assert.equal(executeAction(state, scope, args).executed, true);
  const disabledState = createGateState();
  const direct = executeFollowup(disabledState, 'disabled-scope', { actionId: 'f2', label: 'next' });
  assert.equal(direct.logged, true);
  assert.equal(direct.gated, false);
});

export async function runtimeCheck(ctx, assert) {
  const idOf = prefix => `${prefix}-${globalThis.crypto.randomUUID()}`;
  const call = async (name, args) => {
    const uniqueId = idOf('uag-call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: uniqueId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const hit = batch?.results?.find(r => r.callId === uniqueId);
    assert.ok(hit, `missing tool result for ${name}`);
    return hit.result;
  };
  const inspect = async () => {
    const item = await call(TOOLS.inspect, {});
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const blocked = item => item?.isError === true || item?.value?.executed === false || item?.value?.logged === false;
  const execsOf = (view, id) => (view.executions || []).filter(entry => entry.actionId === id);

  const grantId = idOf('uag-grant');
  const grantArgs = { actionId: grantId, action: 'synthetic-a', payload: 'v1' };
  let item = await call(TOOLS.action, grantArgs);
  assert.ok(blocked(item), 'unapproved action must be blocked');
  item = await call(TOOLS.followup, { actionId: grantId, label: 'next' });
  assert.ok(blocked(item), 'unapproved followup must be blocked');
  let view = await inspect();
  assert.equal(execsOf(view, grantId).length, 0);
  item = await call(TOOLS.decision, { actionId: grantId, decision: 'grant' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, true);
  item = await call(TOOLS.action, grantArgs);
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.executed, true);
  assert.equal(item.value.action, 'synthetic-a');
  assert.equal(item.value.payload, 'v1');
  item = await call(TOOLS.followup, { actionId: grantId, label: 'next' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.logged, true);
  view = await inspect();
  assert.equal(execsOf(view, grantId).length, 2);

  const amendId = idOf('uag-amend');
  const amendArgs = { actionId: amendId, action: 'synthetic-b', payload: 'old' };
  item = await call(TOOLS.action, amendArgs);
  assert.ok(blocked(item), 'unapproved amended action must be blocked');
  item = await call(TOOLS.decision, {
    actionId: amendId,
    decision: 'amend',
    modifiedAction: 'synthetic-b2',
    modifiedPayload: 'new',
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, true);
  item = await call(TOOLS.action, amendArgs);
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.executed, true);
  assert.equal(item.value.action, 'synthetic-b2');
  assert.equal(item.value.payload, 'new');
  view = await inspect();
  assert.equal(execsOf(view, amendId).length, 1);
  assert.equal(execsOf(view, amendId)[0].payload, 'new');

  const requestId = idOf('uag-request');
  const requestArgs = { actionId: requestId, action: 'synthetic-c', payload: 'v3' };
  item = await call(TOOLS.action, requestArgs);
  assert.ok(blocked(item), 'unrequested action must be blocked');
  item = await call(TOOLS.decision, { actionId: requestId, decision: 'request' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, true);
  item = await call(TOOLS.action, requestArgs);
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.executed, true);
  assert.equal(item.value.payload, 'v3');

  const stopId = idOf('uag-stop');
  const stopArgs = { actionId: stopId, action: 'synthetic-d', payload: 'v4' };
  item = await call(TOOLS.action, stopArgs);
  assert.ok(blocked(item), 'unapproved stopping action must be blocked');
  item = await call(TOOLS.decision, { actionId: stopId, decision: 'interrupt' });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.applied, true);
  item = await call(TOOLS.action, stopArgs);
  assert.ok(blocked(item), 'interrupted action must not execute');
  item = await call(TOOLS.followup, { actionId: stopId, label: 'after' });
  assert.ok(blocked(item), 'followup after interrupt must be blocked');
  view = await inspect();
  assert.equal(execsOf(view, stopId).length, 0);
}

// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSearchState,
  evaluateSearchControl,
  applySearchToolCall,
  isToolCallEvent,
  validateSearchBudget,
} from './index.mjs';

test('positive', () => {
  const initial = createSearchState('s-positive', 3);
  assert.equal(initial.toolCalls, 0);
  assert.equal(initial.phase, 'literature-search');
  assert.equal(initial.stoppled, false);

  const beforeFirst = evaluateSearchControl(initial, true);
  assert.equal(beforeFirst.action, 'continue');
  assert.equal(beforeFirst.allowedNextCall, true);
  assert.equal(beforeFirst.phase, 'literature-search');

  const first = applySearchToolCall(initial, true);
  assert.equal(first.recorded, true);
  assert.equal(initial.toolCalls, 0);
  assert.equal(first.state.toolCalls, 1);
  assert.equal(first.command.action, 'continue');
  assert.equal(first.state.phase, 'literature-search');

  const second = applySearchToolCall(first.state, true);
  assert.equal(second.recorded, true);
  assert.equal(second.state.toolCalls, 2);
  assert.equal(second.command.action, 'continue');

  const third = applySearchToolCall(second.state, true);
  assert.equal(third.recorded, true);
  assert.equal(third.state.toolCalls, 3);
  assert.equal(third.state.phase, 'report-writing');
  assert.equal(third.state.stoppled, true);
  assert.equal(third.state.stopReason, 'tool-call-threshold');
  assert.equal(third.command.action, 'stop');
  assert.equal(third.command.allowedNextCall, false);
  assert.equal(third.command.phase, 'report-writing');
  assert.equal(third.command.stopReason, 'tool-call-threshold');

  const blocked = applySearchToolCall(third.state, true);
  assert.equal(blocked.recorded, false);
  assert.equal(blocked.state.toolCalls, 3);
  assert.equal(blocked.command.action, 'stop');
  assert.equal(blocked.command.allowedNextCall, false);
  assert.equal(blocked.command.phase, 'report-writing');
});

test('negative', () => {
  const initial = createSearchState('s-negative', 3);
  let state = initial;
  for (let i = 0; i < 3; i += 1) {
    const outcome = applySearchToolCall(state, false);
    assert.equal(outcome.recorded, true);
    state = outcome.state;
  }
  assert.equal(state.toolCalls, 3);
  assert.equal(state.phase, 'literature-search');
  assert.equal(state.stoppled, false);

  const sameStateEnabled = evaluateSearchControl(state, true);
  assert.equal(sameStateEnabled.action, 'stop');
  assert.equal(sameStateEnabled.phase, 'report-writing');
  assert.equal(sameStateEnabled.allowedNextCall, false);

  const sameStateDisabled = evaluateSearchControl(state, false);
  assert.equal(sameStateDisabled.action, 'continue');
  assert.equal(sameStateDisabled.phase, 'literature-search');
  assert.equal(sameStateDisabled.allowedNextCall, true);

  const over = applySearchToolCall(state, false);
  assert.equal(over.recorded, true);
  assert.equal(over.state.toolCalls, 4);
  assert.equal(over.state.phase, 'literature-search');
  assert.equal(over.state.stoppled, false);
  assert.equal(over.command.action, 'continue');
  assert.equal(over.command.phase, 'literature-search');
});

test('k_min validation has no default', () => {
  const badValues = [undefined, null, 0, -1, 1.5, '3', true, {}];
  for (const bad of badValues) {
    assert.throws(() => createSearchState('s-bad', bad), /kMin/);
  }
  assert.throws(() => createSearchState('', 2), /sessionId/);
  assert.throws(() => createSearchState('   ', 2), /sessionId/);
  assert.equal(validateSearchBudget('s-ok', 1), true);
});

test('threshold boundary and over-threshold', () => {
  const initial = createSearchState('s-one', 1);
  assert.equal(evaluateSearchControl(initial, true).action, 'continue');
  const first = applySearchToolCall(initial, true);
  assert.equal(first.recorded, true);
  assert.equal(first.state.toolCalls, 1);
  assert.equal(first.command.action, 'stop');
  assert.equal(first.state.phase, 'report-writing');

  const alreadyOver = { ...createSearchState('s-over', 2), toolCalls: 5 };
  const command = evaluateSearchControl(alreadyOver, true);
  assert.equal(command.action, 'stop');
  assert.equal(command.phase, 'report-writing');
  assert.equal(command.allowedNextCall, false);
  const blockedOver = applySearchToolCall(alreadyOver, true);
  assert.equal(blockedOver.recorded, false);
  assert.equal(blockedOver.state.phase, 'report-writing');
  assert.equal(blockedOver.state.toolCalls, 5);
});

test('abstract tool call event detection', () => {
  assert.equal(isToolCallEvent({ type: 'tool/call' }), true);
  assert.equal(isToolCallEvent({ type: 'tool/start' }), true);
  assert.equal(isToolCallEvent({ type: 'tool/result' }), false);
  assert.equal(isToolCallEvent({ type: 'turn/end' }), false);
  assert.equal(isToolCallEvent(null), false);
});

export async function runtimeCheck(ctx, assert) {
  const service = await ctx.reflect.get('literatureSearchStopControl');
  assert.ok(service, 'literatureSearchStopControl service must be available');
  assert.equal(typeof service.startSearch, 'function');
  const ids = [];
  try {
    service.setEnabled(true);

    const posId = 'lssc-pos-' + globalThis.crypto.randomUUID();
    ids.push(posId);
    const started = service.startSearch(posId, 2);
    assert.equal(started.toolCalls, 0);
    assert.equal(started.phase, 'literature-search');
    const before = service.nextAction(posId);
    assert.equal(before.allowedNextCall, true);
    assert.equal(before.action, 'continue');
    const first = service.recordToolCall(posId);
    assert.equal(first.recorded, true);
    assert.equal(first.toolCalls, 1);
    assert.equal(first.action, 'continue');
    const second = service.recordToolCall(posId);
    assert.equal(second.recorded, true);
    assert.equal(second.toolCalls, 2);
    assert.equal(second.action, 'stop');
    assert.equal(second.allowedNextCall, false);
    assert.equal(second.phase, 'report-writing');
    const blocked = service.recordToolCall(posId);
    assert.equal(blocked.recorded, false);
    assert.equal(blocked.toolCalls, 2);
    assert.equal(blocked.action, 'stop');
    assert.equal(service.getState(posId).phase, 'report-writing');

    service.setEnabled(false);
    const negId = 'lssc-neg-' + globalThis.crypto.randomUUID();
    ids.push(negId);
    service.startSearch(negId, 2);
    service.recordToolCall(negId);
    service.recordToolCall(negId);
    const disabledAction = service.nextAction(negId);
    assert.equal(disabledAction.action, 'continue');
    assert.equal(disabledAction.allowedNextCall, true);
    assert.equal(disabledAction.phase, 'literature-search');
    const over = service.recordToolCall(negId);
    assert.equal(over.recorded, true);
    assert.equal(over.toolCalls, 3);
    assert.equal(over.action, 'continue');
    assert.equal(over.phase, 'literature-search');
    const disabledState = service.getState(negId);
    assert.equal(disabledState.phase, 'literature-search');
    assert.equal(disabledState.stoppled, false);

    service.setEnabled(true);
    const reenabledState = service.getState(negId);
    assert.equal(reenabledState.phase, 'report-writing');
    assert.equal(reenabledState.stoppled, true);
  } finally {
    try {
      service.setEnabled(true);
    } catch (_error) {}
    for (const id of ids) {
      try {
        service.clear(id);
      } catch (_error) {}
    }
  }
}

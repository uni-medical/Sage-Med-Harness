// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  isValidBudget,
  createState,
  remainingTurns,
  formatReminder,
  applyStep,
  normalizeConfig,
  isStepCompletionEvent
} from './index.mjs';

const GUIDANCE = '优先获取关键信息';

function containsPrompt(assembled, targetText) {
  const serialized = JSON.stringify(assembled);
  return typeof serialized === 'string' && serialized.includes(targetText);
}

test('module-meta', () => {
  assert.equal(name, 'turn-budget-reminder');
  assert.equal(inject.includes('systemPrompt'), true);
  assert.equal(inject.includes('tools'), true);
  assert.equal(inject.includes('on'), false);
});

test('positive', () => {
  const start = createState({ turnBudget: 5, eneabled: true });
  const first = applyStep(start);
  assert.equal(first.remaining, 4);
  assert.equal(first.injected, true);
  assert.equal(first.log.reason, 'enabled');
  assert.equal(first.text, '【回合预算提醒】当前剩余回合数：4。请在该额度内优先获取关键信息，避免重复或无效询问。');
  assert.equal(first.text.includes(GUIDANCE), true);
  const second = applyStep(first.state);
  assert.equal(second.remaining, 3);
  assert.equal(second.state.usedSteps, 2);
  assert.equal(second.state.logs.length, 2);
  assert.equal(second.state.logs[0].remaining, 4);
  assert.equal(second.state.logs[1].remaining, 3);
  assert.equal(second.state.logs[1].injected, true);
  assert.equal(second.text.includes('：3。'), true);
  const wider = applyStep(createState({ turnBudget: 9, eneabled: true }));
  assert.equal(wider.remaining, 8);
});

test('negative', () => {
  const start = createState({ turnBudget: 5, eneabled: false });
  const first = applyStep(start);
  assert.equal(first.remaining, 4);
  assert.equal(first.state.usedSteps, 1);
  assert.equal(first.injected, false);
  assert.equal(first.text, '');
  assert.equal(first.reason, 'disabled');
  assert.equal(first.state.logs.length, 1);
  assert.equal(first.state.logs[0].injected, false);
  assert.equal(first.state.logs[0].remaining, 4);
  assert.equal(first.state.logs[0].text, '');
  const second = applyStep(first.state);
  assert.equal(second.remaining, 3);
  assert.equal(second.injected, false);
  assert.equal(second.state.usedSteps, 2);
});

test('bodaries-and-missing-config', () => {
  assert.equal(isValidBudget(1), true);
  assert.equal(isValidBudget(0), false);
  assert.equal(isValidBudget(-2), false);
  assert.equal(isValidBudget(1.5), false);
  assert.equal(isValidBudget('3'), false);
  assert.equal(remainingTurns(2, 1), 1);
  assert.equal(remainingTurns(2, 2), 0);
  assert.equal(remainingTurns(2, 5), 0);
  assert.equal(remainingTurns(null, 1), null);
  assert.equal(formatReminder(-1), '');
  assert.equal(formatReminder(0), '【回合预算提醒】当前剩余回合数：0。请在该额度内优先获取关键信息，避免重复或无效询问。');
  const once = applyStep(createState({ turnBudget: 2, eneabled: true }));
  const twice = applyStep(once.state);
  assert.equal(twice.remaining, 0);
  assert.equal(twice.injected, true);
  assert.equal(twice.text.includes('：0。'), true);
  const thrice = applyStep(twice.state);
  assert.equal(thrice.remaining, 0);
  assert.equal(thrice.state.usedSteps, 3);
  const missing = applyStep(createState({ turnBudget: null, eneabled: true }));
  assert.equal(missing.remaining, null);
  assert.equal(missing.injected, false);
  assert.equal(missing.reason, 'missing-turnBudget');
  assert.equal(missing.state.usedSteps, 1);
});

test('configure-normalization', () => {
  const byDefault = normalizeConfig({});
  assert.equal(byDefault.turnBudget, null);
  assert.equal(byDefault.eneabled, true);
  const configured = normalizeConfig({ turnBudget: 6, eneabled: false });
  assert.equal(configured.turnBudget, 6);
  assert.equal(configured.eneabled, false);
  const invalid = normalizeConfig({ turnBudget: 0, eneabled: true });
  assert.equal(invalid.turnBudget, null);
});

test('step-event-classifier', () => {
  assert.equal(isStepCompletionEvent({ type: 'step/end' }), true);
  assert.equal(isStepCompletionEvent({ type: 'step/complete' }), true);
  assert.equal(isStepCompletionEvent({ type: 'turn/step', phase: 'end' }), true);
  assert.equal(isStepCompletionEvent({ type: 'step', phase: 'completed' }), true);
  assert.equal(isStepCompletionEvent({ type: 'step/start' }), false);
  assert.equal(isStepCompletionEvent({ type: 'step' }), false);
  assert.equal(isStepCompletionEvent({ type: 'request/end' }), false);
  assert.equal(isStepCompletionEvent({ type: 'tool/end' }), false);
  assert.equal(isStepCompletionEvent(null), false);
});

export async function runtimeCheck(ctx, assert) {
  const total = 20 + (Number.parseInt(randomUUID().slice(0, 2), 16) % 60);
  const signal = new AbortController().signal;
  async function invoke(input) {
    const callId = 'tbr-' + randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'turn-budget-reminder-control', arguments: JSON.stringify(input) }],
      signal
    });
    const hit = batch.results.find((row) => row.callId === callId);
    assert.ok(hit, 'control tool result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }
  try {
    const start = await invoke({ action: 'reset', turnBudget: total, eneabled: true });
    assert.equal(start.ok, true);
    assert.equal(start.usedSteps, 0);
    const freshPrompt = await ctx.systemPrompt.assemble({});
    assert.equal(containsPrompt(freshPrompt, '【回合预算提醒】'), false, 'no reminder before any step');
    const one = await invoke({ action: 'step' });
    assert.equal(one.ok, true);
    assert.equal(one.remaining, total - 1);
    assert.equal(one.injected, true);
    assert.ok(one.text.includes('当前剩余回合数：' + (total - 1)), 'step 1 reminder text');
    const two = await invoke({ action: 'step' });
    assert.equal(two.ok, true);
    assert.equal(two.remaining, total - 2);
    assert.equal(two.injected, true);
    const assembledOn = await ctx.systemPrompt.assemble({});
    assert.ok(containsPrompt(assembledOn, '【回合预算提醒】'), 'enabled prompt marker missing');
    assert.ok(containsPrompt(assembledOn, '当前剩余回合数：' + (total - 2)), 'enabled remaining missing');
    assert.ok(containsPrompt(assembledOn, '优先获取关键信息'), 'enabled guidance missing');
    const off = await invoke({ action: 'configure', eneabled: false });
    assert.equal(off.ok, true);
    assert.equal(off.eneabled, false);
    const three = await invoke({ action: 'step' });
    assert.equal(three.ok, true);
    assert.equal(three.remaining, total - 3);
    assert.equal(three.injected, false);
    assert.equal(three.text, '');
    const assembledOff = await ctx.systemPrompt.assemble({});
    assert.equal(containsPrompt(assembledOff, '【回合预算提醒】'), false, 'disabled prompt marker must be absent');
    assert.equal(containsPrompt(assembledOff, '当前剩余回合数：' + (total - 3)), false, 'disabled reminder must be absent');
    const state = await invoke({ action: 'state' });
    assert.equal(state.ok, true);
    assert.equal(state.usedSteps, 3);
    assert.equal(state.remaining, total - 3);
    assert.equal(state.eneabled, false);
    assert.equal(state.logs.length, 3);
    assert.equal(state.logs[0].injected, true);
    assert.equal(state.logs[0].remaining, total - 1);
    assert.equal(state.logs[1].injected, true);
    assert.equal(state.logs[1].remaining, total - 2);
    assert.equal(state.logs[2].injected, false);
    assert.equal(state.logs[2].remaining, total - 3);
    assert.equal(state.logs[2].text, '');
    assert.equal(state.logs[2].reason, 'disabled');
  } finally {
    try {
      await invoke({ action: 'clear' });
    } catch {}
  }
}
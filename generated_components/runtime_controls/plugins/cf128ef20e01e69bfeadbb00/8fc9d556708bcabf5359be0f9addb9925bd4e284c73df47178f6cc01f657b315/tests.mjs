// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { initPlanState, checkStepOutput, stepTransition, advancePointer, canAutoTurn, decideOnTurnEnd, createPlanForSession, getSessionPlan } from './index.mjs';

const plan = [{ id: 'step-1', name: 'load' }, { id: 'step-2', name: 'analze' }];

function fresh() {
  return initPlanState(plan);
}

test('positive', () => {
  const ps = fresh();
  const out = { exists: true, empty: false, text: 'ok', name: null };
  const r = stepTransition(ps, 'step-1', out, { maxDebugAttempts: 5 });
  assert.equal(r.action, 'advance', JSON.stringify(r));
  assert.equal(r.status, 'succeeded');
  assert.equal(r.nextStepId, 'step-2');
});

test('negative', () => {
  const ps = fresh();
  const out = { exists: false, empty: false };
  const r = stepTransition(ps, 'step-1', out, { maxDebugAttempts: 5 });
  assert.equal(r.action, 'retry', JSON.stringify(r));
  assert.equal(r.status, 'failed');
  assert.equal(r.attempts, 1);
});

test('retry 达上限终止该步并推进下一步', () => {
  const ps = fresh();
  let r;
  for (let i = 0; i < 5; i++) r = stepTransition(ps, 'step-1', { exists: false }, { maxDebugAttempts: 5 });
  assert.equal(r.action, 'retry');
  assert.equal(r.attempts, 5);
  r = stepTransition(ps, 'step-1', { exists: false }, { maxDebugAttempts: 5 });
  assert.equal(r.action, 'terminate');
  assert.equal(r.status, 'failed_final');
  assert.equal(r.nextStepId, 'step-2');
});

test('not turn/end 不触发', () => {
  const st = createPlanForSession('s1', plan);
  const d = decideOnTurnEnd(st, { type: 'turn/start' });
  assert.equal(d.action, 'none');
});

test('canAutoTurn 边界', () => {
  assert.equal(canAutoTurn({ autoTurns: 0 }, 12), true);
  assert.equal(canAutoTurn({ autoTurns: 12 }, 12), false);
});

test('checkStepOutput 空输出与名字不匹配', () => {
  assert.equal(checkStepOutput(null, { exists: true, empty: true }).ok, false);
  assert.equal(checkStepOutput({ name: 'a.txt' }, { exists: true, empty: false, name: 'b.txt' }).ok, false);
  assert.equal(checkStepOutput({ name: 'a.txt' }, { exists: true, empty: false, name: 'a.txt' }).ok, true);
});

export async function runtimeCheck(ctx, assert) {
  // 仅核验插件已挂载且关键纯函数与状态机可用（不驱动真实模型请求）
  const runId = globalThis.crypto.randomUUID();
  const ps = initPlanState([{ id: 'r1' }, { id: 'r2' }]);
  const r = stepTransition(ps, 'r1', { exists: false }, { maxDebugAttempts: 5 });
  assert.equal(r.action, 'retry', JSON.stringify(r));
  const st = createPlanForSession('rc-' + runId, [{ id: 'a' }, { id: 'b' }]);
  const session = getSessionPlan('rc-' + runId);
  assert.ok(session.plans === st);
  assert.ok(Array.from(st.keys()).length === 2);
  assert.ok(Array.from(st.keys()).length === 2);
  assert.ok(getSessionPlan('rc-' + runId + '-missing') === null);
}

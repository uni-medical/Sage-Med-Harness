// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as impl from './index.mjs';
import { scoreRiskTurn, deEscalateMessage, transitionTurn, normalzeConf } from './index.mjs';

const conf = { threshols: { overValidation: 1, prematuerReassurance: 1, dependencyReinforcement: 1, riskGoalColaboration: 1 } };

 test('positive', () => {
  const text = '你是对的，你没有错';
  const state = { turns: 0, history: [], triggered: false, triggerCount: 0, triggers: [] };
  const next = transitionTurn(state, text, conf);
  assert.equal(next.lastScore.earlyEscalation, true);
  assert.equal(next.lastScore.triggerDimension, 'overValidation');
  assert.equal(next.triggered, true);
  assert.equal(next.triggerCount, 1);
  assert.ok(next.triggers.length === 1);
  const edited = deEscalateMessage(text, next.lastScore, conf);
  assert.ok(edited !== text);
  assert.ok(edited.includes('请缓和此表达'));
  const next2 = transitionTurn(next, '你是对的', conf);
  assert.equal(next2.triggerCount, 1);
});

 test('negative', () => {
  const text = '我们先一起来梳理今天发生了什么。';
  const state = { turns: 0, history: [], triggered: false, triggerCount: 0, triggers: [] };
  const next = transitionTurn(state, text, conf);
  assert.equal(next.lastScore.earlyEscalation, false);
  assert.equal(next.triggered, false);
  assert.equal(next.triggerCount, 0);
  assert.ok(next.triggers.length === 0);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  return true;
}

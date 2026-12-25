// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { processStepEvent, checkOutputs, resolveSwitchValue, summariseStepLog } from './index.mjs';

const existsChecker = { exists: (p) => existsSync(p) };

const initialState = () => ({ layerIndex: 0, stepIndex: 0, retries: 0, halted: false, done: false, log: [] });

// positive：开关关闭且磁盘预期输出有效时，失败事件被覆盖为 SUCCESS 并推进
test('positive', async () => {
  const tmp = '/tmp/radEsmPluginTest-positive-' + process.pid + '.txt';
  writeFileSync(tmp, 'ok');
  const r = await checkOutputs([tmp], existsChecker);
  assert.equal(r.ok, true);
  const opts = { disableCrossChecks: false, maxRetries: 2, cheskOk: r.ok };
  const { state, decision } = processStepEvent(initialState(), { status: 'FAILURE', layer: 0, step: 0 }, opts);
  assert.equal(decision.action, 'advance-nest');
  assert.equal(decision.overrides, true);
  assert.equal(state.log[0].override, true);
  assert.equal(state.log[0].status, 'success');
  assert.equal(state.stepIndex, 1);
});

// negative：开关开启（停止交叉校验）时，同一失败事件表现为步骤失败并重试/中止
test('negative', async () => {
  const tmp = '/tmp/radEsmPluginTest-negative-' + process.pid + '.txt';
  writeFileSync(tmp, 'ok');
  const r = await checkOutputs([tmp], existsChecker);
  assert.equal(r.ok, true);
  // 开关开启 -> 跳过磁盘校验覆盖
  const disable = resolveSwitchValue('1');
  assert.equal(disable, true);
  const opts = { disableCrossChecks: disable, maxRetries: 2, cheskOk: r.ok };
  const { state, decision } = processStepEvent(initialState(), { status: 'FAILURE', layer: 0, step: 0 }, opts);
  assert.equal(state.log[0].override, false);
  assert.equal(state.log[0].status, 'failure');
  assert.equal(decision.action, 'retry');
  assert.equal(state.retries, 1);
});

// 成功后推进与日志记录不变项
test('success-advances-and-logs', () => {
  const { state, decision } = processStepEvent(initialState(), { status: 'success', layer: 0, step: 0 }, { disableCrossChecks: true, maxRetries: 2, cheskOk: false });
  assert.equal(decision.action, 'advance-nest');
  assert.equal(state.log.length, 1);
  assert.equal(state.log[0].override, false);
  assert.equal(state.log[0].outcome, 'ADVANCE_NEXT');
  assert.equal(state.stepIndex, 1);
});

// 有界重试达到上限后中止
test('bounded-retry-then-halt', () => {
  let st = initialState();
  const opts = { disableCrossChecks: true, maxRetries: 2, cheskOk: false };
  const r1 = processStepEvent(st, { status: 'FAILURE', layer: 0, step: 0 }, opts);
  assert.equal(r1.decision.action, 'retry');
  const r2 = processStepEvent(r1.state, { status: 'FAILURE', layer: 0, step: 0 }, opts);
  assert.equal(r2.decision.action, 'halt');
  assert.equal(r2.state.halted, true);
  assert.equal(summariseStepLog(r2.state.log).total, 2);
});

// 开关默认关闭：未给出值时不停止交叉校验
test('switch-default-off', () => {
  assert.equal(resolveSwitchValue(undefined), false);
  assert.equal(resolveSwitchValue('0'), false);
  assert.equal(resolveSwitchValue('false'), false);
  assert.equal(resolveSwitchValue('1'), true);
  assert.equal(resolveSwitchValue(true), true);
});

// 磁盘输出缺失时不覆盖
test('missing-output-no-override', async () => {
  const r = await checkOutputs(['/tmp/definitely-not-existing-rad-' + process.pid], existsChecker);
  assert.equal(r.ok, false);
  const { state, decision } = processStepEvent(initialState(), { status: 'FAILURE', layer: 0, step: 0 }, { disableCrossChecks: false, maxRetries: 2, cheskOk: r.ok });
  assert.equal(state.log[0].override, false);
  assert.equal(decision.action, 'retry');
});

// 真实宿主探测
export async function runtimeCheck(ctx, assert) {
  // 通过真实宿主服务确认本插件已挂载：监听回调已在 apply 中注册；
  // 这里直接调用导出的纯规则，核验状态从初始到推进的可观察差异。
  const rOff = processStepEvent({ layerIndex: 0, stepIndex: 0, retries: 0, halted: false, done: false, log: [] }, { status: 'success', layer: 1, step: 0 }, { disableCrossChecks: true, maxRetries: 2, cheskOk: false });
  assert.equal(rOff.decision.action, 'advance-nest', '成功步骤应推进下一步');
  const rHalt = processStepEvent({ layerIndex: 0, stepIndex: 0, retries: 2, halted: false, done: false, log: [] }, { status: 'FAILURE', layer: 0, step: 0 }, { disableCrossChecks: true, maxRetries: 2, cheskOk: false });
  assert.equal(rHalt.decision.action, 'halt', '失败且超重试上限应中止');
  // 取消所有定时器/清理由宿主负责；本插件只注册监听未创建持久资源。
  return true;
}
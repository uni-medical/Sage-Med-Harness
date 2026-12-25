// LOCKED: false
import test from 'node:test';
import { strict } from 'node:assert';
import { createOrchestrationState, currentStep, appendProductToContext, buildStepPrompt, resolveProduct, applyReview, normalizeReview } from './index.mjs';

function steps() {
  return [
    { id: 'goal', title: '目标', mission: '提出研究假设', requires: [] },
    { id: 'code', title: '代码', mission: '编写分析代码', requires: ['goal'] },
    { id: 'paper', title: '成文', mission: '汇编论文', requires: ['goal', 'code'] }
  ];
}

test('positive', () => {
  const state = createOrchestrationState(steps());
  const step0 = currentStep(state);
  strict.equal(step0.id, 'goal');
  strict.equal(step0.status, 'running');
  strict.equal(state.steps[1].status, 'pending');
  const r0 = applyReview(state, '假设：运动与血糖相关', { passed: true }, 3);
  strict.equal(r0.action, 'advance');
  strict.equal(r0.nextStepId, 'code');
  strict.equal(state.steps[0].product, '假设：运动与血糖相关');
  strict.equal(state.steps[0].status, 'passed');
  strict.equal(state.steps[1].status, 'running');
  const prompt1 = buildStepPrompt(currentStep(state), { goal: '假设：运动与血糖相关' });
  strict.equal(prompt1.includes('假设：运动与血糖相关'), true);
  strict.equal(prompt1.includes('任务: 编写分析代码'), true);
  const r1 = applyReview(state, '代码正文', { passed: true }, 3);
  strict.equal(state.currentIndex, 2);
  const prompt2 = buildStepPrompt(currentStep(state), { goal: state.steps[0].product, code: state.steps[1].product });
  strict.equal(prompt2.includes('假设：运动与血糖相关'), true);
  strict.equal(prompt2.includes('代码正文'), true);
  const r2 = applyReview(state, '论文正文', { passed: true }, 3);
  strict.equal(r2.action, 'done');
  strict.equal(state.completed, true);
  strict.equal(currentStep(state), null);
  const r3 = applyReview(state, 'x', { passed: true }, 3);
  strict.equal(r3.action, 'done');
});

test('negative', () => {
  const state = createOrchestrationState(steps());
  const r = applyReview(state, '不完整输出', { passed: false, reason: '缺少格式' }, 3);
  strict.equal(r.action, 'retry');
  strict.equal(r.passed, false);
  strict.equal(state.currentIndex, 0);
  strict.equal(state.steps[0].status, 'failed');
  strict.equal(state.steps[0].retries, 1);
  strict.equal(state.steps[1].status, 'pending');
  strict.equal(state.steps[0].product, null);
  const r2 = applyReview(state, '仍不完整', { passed: false }, 3);
  strict.equal(state.steps[0].retries, 2);
  strict.equal(state.currentIndex, 0);
  const r3 = applyReview(state, '再次失败', { passed: false }, 3);
  strict.equal(state.steps[0].retries, 3);
  strict.equal(r3.action, 'retry');
  const r4 = applyReview(state, '第四次失败', { passed: false }, 3);
  strict.equal(r4.action, 'stop');
  strict.equal(state.currentIndex, 0);
  strict.equal(state.completed, false);
  const state2 = createOrchestrationState(steps());
  applyReview(state2, 'p0', { passed: true }, 3);
  const r5 = applyReview(state2, '坏代码', { passed: false }, 3);
  strict.equal(r5.stepId, 'code');
  strict.equal(state2.currentIndex, 1);
  strict.equal(state2.steps[1].status, 'failed');
  strict.equal(state2.completed, false);
});

test('review normalization and boundary', () => {
  strict.equal(normalizeReview(undefined).passed, false);
  strict.equal(normalizeReview(true).passed, true);
  strict.equal(normalizeReview('pass').passed, true);
  strict.equal(normalizeReview('reject').passed, false);
  strict.equal(normalizeReview({ verdict: 'fails' }).passed, false);
  strict.throws(() => createOrchestrationState([]));
  strict.throws(() => createOrchestrationState([{ id: 'a' }, { id: 'a' }]));
  const st = createOrchestrationState([{ id: 'a', requires: ['x'] }]);
  strict.throws(() => appendProductToContext(st.steps[0], {}));
  strict.equal(appendProductToContext(st.steps[0], { x: 'V' }), '【上游产品 x】\nV');
  const st2 = createOrchestrationState(steps());
  const r = applyReview(st2, { product: ' {\"k\":1} ' }, true, 3);
  strict.equal(r.action, 'advance');
  strict.equal(resolveProduct({ product: ' {"k":1} ' }), ' {"k":1} ');
  strict.equal(resolveProduct({ output: null }), null);
});

export async function runtimeCheck(ctx, assert) {
  const state = createOrchestrationState(steps());
  const agentResult = '研究假设：体力活动与糖尿病管理相关';
  assert.equal(currentStep(state).status, 'running');
  const step = currentStep(state);
  const product = resolveProduct(agentResult);
  assert.ok(product && product.length > 0);
  const review = { passed: true, reason: '预置校验通过' };
  const q = applyReview(state, agentResult, review, 3);
  assert.equal(q.action, 'advance');
  assert.equal(q.nextStepId, 'code');
  assert.equal(state.steps[1].status, 'running');
  const prompt = buildStepPrompt(currentStep(state), { goal: product });
  assert.ok(prompt.includes('研究假设：体力活动与糖尿病管理相关'));
  const s2 = createOrchestrationState([{ id: 'only', mission: '单步' }]);
  const fail = applyReview(s2, '无效', { passed: false }, 0);
  assert.equal(fail.action, 'stop');
  assert.equal(s2.completed, false);
}

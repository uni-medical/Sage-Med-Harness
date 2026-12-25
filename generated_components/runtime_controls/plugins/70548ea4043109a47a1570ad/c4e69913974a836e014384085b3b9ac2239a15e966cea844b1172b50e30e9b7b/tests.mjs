// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideReview, canDispatch, name, inject, apply, reviewState, routedTasks } from './index.mjs';

test('structured, empty and negated review findings keep their meaning', () => {
  for(const text of ['{"gaps":[],"claims":[]}', 'No evidence gaps or unsubstantiated claims.', 'All gaps resolved.']){
    assert.equal(decideReview(reviewState(text)).action,'finish');
  }
  const feedback=reviewState('{"gaps":["missing field"],"claims":[]}');
  assert.deepEqual(feedback.gaps,['missing field']);
  assert.equal(decideReview(feedback).action,'re-dispatch');
  assert.equal(decideReview(reviewState('Unsupported statements require evidence.')).action,'re-dispatch');
});

test('routing honors explicit assignments and never starts a role outside its capability table', () => {
  const routes=routedTasks('{"assignments":[{"role":"writer","task":"rewrite"},{"role":"other","task":"skip"}]}',['audit','writer']);
  assert.deepEqual(routes,[{role:'writer',subTask:'rewrite'}]);
  assert.deepEqual(routedTasks('distribution prepared',['audit','writer']).map(t=>t.role),['audit','writer']);
});

test('positive', () => {
  const r = decideReview({ gaps: ['missing data'], claims: ['unsupported'] }, { maxIterations: 3, iters: 0 });
  assert.deepEqual(r, { action: 're-dispatch', iters: 1 });
});

test('negative', () => {
  const r = decideReview({ gaps: [], claims: [] }, { maxIterations: 3, iters: 0 });
  assert.deepEqual(r, { action: 'finish', iters: 0 });
});

test('iteration bound', () => {
  const r = decideReview({ gaps: ['g'] }, { maxIterations: 3, iters: 3 });
  assert.deepEqual(r, { action: 'finish', iters: 3 });
});

test('metadata', () => {
  assert.equal(name, 'orchestration');
  assert.deepEqual(inject, ['agents', 'sessionQuery']);
});

test('canDispatch', () => {
  assert.equal(canDispatch({ status: 'decompose' }), true);
  assert.equal(canDispatch({ status: 'done' }), false);
});

export async function runtimeCheck(ctx, assert) {
  const pos = decideReview({ gaps: ['x'] }, { maxIterations: 2, iters: 0 });
  assert.equal(pos.action, 're-dispatch', 'gases 触发带反馈重新派发');
  assert.equal(pos.iters, 1);
  const neg = decideReview({ gaps: [], claims: [] }, { maxIterations: 2, iters: 0 });
  assert.equal(neg.action, 'finish', '无缺口且无未经验证断言时终止调度');
  const bound = decideReview({ gaps: ['x'] }, { maxIterations: 0, iters: 0 });
  assert.equal(bound.action, 'finish', '达到迭带上限后停止重新派发');
  const s = { status: 'dispach' };
  assert.equal(canDispatch(s), true);
  const done = { status: 'done' };
  assert.equal(canDispatch(done), false);
}

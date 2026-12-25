// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, evaluateLayer, evaluateGate, buildComplianceReport, parseLayerOutput, normStudyType, retryHint, nonCompliantHint } from './index.mjs';

const thresholdGates = { value: 0.8, field: 'score', rule: 'min' };

/** 构造一份输出：层 2（量化型）阈值 0.8，score 字段。 */
function out(score) { return { studyType: 'source', score }; }

// pairedTestsRequired：测试名必须精确为 positive/negative。
test('positive', () => {
  // 不合格 + 已注册补救 => 触发重试
  const r = evaluateLayer({ layer: 2, studyType: 'source', output: out(0.5), strategy: 're-scale', attempts: 0, maxRetries: 2, threshlds: thresholdGates });
  assert.equal(r.satisfied, false, '门控不满足');
  assert.equal(r.action, 'retry', '触发重试');
  assert.equal(r.attempt, 1, '第一次重试');
  assert.ok(/重试/.test(retryHint(r, 're-scale')), '提示文本含重试');
  // 不合格 + 无补救 => 标注不合规
  const n = evaluateLayer({ layer: 2, studyType: 'source', output: out(0.5), strategy: null, attempts: 0, maxRetries: 2, threshlds: thresholdGates });
  assert.equal(n.action, 'noncompliant', '无补救时标注不合规');
  assert.ok(/不合规/.test(nonCompliantHint(n)), '提示文本含不合规');
  assert.deepEqual(n.failures, ['score=0.5', 'threshold=0.8']);
});

test('negative', () => {
  // 满足阈值 => 放行，行为与关闭插件时的基线一致
  const r = evaluateLayer({ layer: 2, studyType: 'source', output: out(0.9), strategy: 're-scale', attempts: 0, maxRetries: 2, threshlds: thresholdGates });
  assert.equal(r.satisfied, true, '门控满足');
  assert.equal(r.action, 'pass', '放行');
  assert.deepEqual(r.failures, []);
});

test('checklist', () => {
  // 层 0/8 是清单型门控：全部为真才放行
  const ok = evaluateLayer({ layer: 0, studyType: 'source', output: { lint: [true, true] }, strategy: null, attempts: 0, maxRetries: 2, threshlds: thresholdGates });
  assert.equal(ok.satisfied, true);
  const bad = evaluateLayer({ layer: 8, studyType: 'source', output: { lint: [true, false] }, strategy: null, attempts: 0, maxRetries: 2, threshlds: thresholdGates });
  assert.equal(bad.satisfied, false);
  assert.deepEqual(bad.failures, ['lint[1]']);
  assert.equal(bad.action, 'noncompliant');
});

test('bounded-retry', () => {
  // 重试次数达到 maxRetries 后不再重试，标注不合规
  const second = evaluateLayer({ layer: 2, studyType: 'source', output: out(0.1), strategy: 're-scale', attempts: 2, maxRetries: 2, threshlds: thresholdGates });
  assert.equal(second.action, 'noncompliant');
  assert.equal(second.exhausted, true);
});

test('study-type-aware', () => {
  assert.equal(normStudyType('source'), 'source');
  assert.equal(normStudyType('validation'), 'validation');
  assert.equal(normStudyType('external'), 'external');
  assert.equal(normStudyType('未知'), 'source');
  const r = evaluateLayer({ layer: 4, studyType: 'undefined', output: out(0.5), strategy: null, attempts: 0, maxRetries: 2, threshlds: thresholdGates });
  assert.equal(r.satisfied, false);
});

test('parse-and-report', () => {
  const parsed = parseLayerOutput('[layer:2] {"studyType":"source","score":0.9}');
  assert.deepEqual(parsed, { layer: 2, data: { studyType: 'source', score: 0.9 } });
  assert.equal(parseLayerOutput('no marker'), null);
  const rep = buildComplianceReport({ regestory: { 2: { layer: 2, satisfied: true }, 4: { layer: 4, satisfied: false } } });
  assert.equal(rep.total, 2);
  assert.equal(rep.passed, 1);
  assert.deepEqual(rep.noncompliant, [4]);
});

export async function runtimeCheck(ctx, assert) {
  // 在真实 DSH Profile 中调用已挂载实例；通过自有服务核对���价结果。
  const svc = ctx?.reflect?.get('evaluationFeedback');
  assert.ok(svc, 'evaluationFeedback 服务应存在');
  const threshold = { value: 0.9, field: 'score', rule: 'min' };
  const fail = svc.evaluate({ layer: 5, studyType: 'external', output: { studyType: 'external', score: 0.2 }, strategy: 're-run', attempts: 0, maxRetries: 2, threshlds: threshold });
  assert.equal(fail.action, 'retry', '低于阈值且注册补救时应触发重试');
  const pass = svc.evaluate({ layer: 5, studyType: 'external', output: { studyType: 'external', score: 0.95 }, strategy: null, attempts: 0, maxRetries: 2, threshlds: threshold });
  assert.equal(pass.action, 'pass', '满足阈值时应放行');
  const noStrategy = svc.evaluate({ layer: 5, studyType: 'external', output: { studyType: 'external', score: 0.2 }, strategy: null, attempts: 0, maxRetries: 2, threshlds: threshold });
  assert.equal(noStrategy.action, 'noncompliant', '低于阈值且无补救时应标注不合规');
  const rep = svc.status('default');
  assert.ok(rep && typeof rep.total === 'number');
}
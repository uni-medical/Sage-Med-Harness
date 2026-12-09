// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLabel,
  buildAliasMap,
  canonicalize,
  rankOfGold,
  recallAtK,
  reciprocalRank,
  computeRetrievalMetrics,
  pearson,
  calibrateAgainstExperts,
  scoreReferences,
  aggregateReferenceAccuracy,
  classifyFailure,
  analyzeFailureModes,
  FAILURE_CATEGORIES,
  apply,
} from './index.mjs';

// ---------- 归一化 ----------

test('normalizeLabel lowercases, strips punctuation, collapses whitespace', () => {
  assert.equal(normalizeLabel('  Ehlers–Danlos   Syndrome! '), 'ehlers danlos syndrome');
  assert.equal(normalizeLabel('Marfan-Syndrome'), 'marfan syndrome');
  assert.equal(normalizeLabel(''), '');
  assert.equal(normalizeLabel(null), '');
  assert.equal(normalizeLabel(42), '');
});

test('buildAliasMap maps aliases to canonical key', () => {
  const m = buildAliasMap({ 'Marfan syndrome': ['MFS', 'Marfan'] });
  assert.equal(m.get('mfs'), 'marfan syndrome');
  assert.equal(m.get('marfan'), 'marfan syndrome');
  assert.equal(m.get('marfan syndrome'), 'marfan syndrome');
  assert.equal(m.get('unknown'), undefined);
});

test('canonicalize falls back to normalized label when alias missing', () => {
  const m = buildAliasMap({ 'Marfan syndrome': ['MFS'] });
  assert.equal(canonicalize('MFS', m), 'marfan syndrome');
  assert.equal(canonicalize('Cystic Fibrosis', m), 'cystic fibrosis');
  assert.equal(canonicalize('', m), '');
});

// ---------- 排名与 Recall ----------

test('rankOfGold returns 1-based rank and null on miss', () => {
  const preds = ['Cystic fibrosis', 'Marfan syndrome', 'Gaucher disease'];
  assert.equal(rankOfGold('Marfan syndrome', preds), 2);
  assert.equal(rankOfGold('marfan-syndrome', preds), 2);
  assert.equal(rankOfGold('Wilson disease', preds), null);
  assert.equal(rankOfGold('', preds), null);
  assert.equal(rankOfGold('Marfan syndrome', null), null);
});

test('rankOfGold respects alias map', () => {
  const m = buildAliasMap({ 'Marfan syndrome': ['MFS'] });
  assert.equal(rankOfGold('MFS', ['Cystic fibrosis', 'Marfan syndrome'], m), 2);
});

test('recallAtK and reciprocalRank boundaries', () => {
  assert.equal(recallAtK(1, 1), 1);
  assert.equal(recallAtK(3, 3), 1);
  assert.equal(recallAtK(4, 3), 0);
  assert.equal(recallAtK(null, 3), 0);
  assert.equal(recallAtK(1, 0), 0);
  assert.equal(reciprocalRank(2), 0.5);
  assert.equal(reciprocalRank(null), 0);
});

test('computeRetrievalMetrics computes recall@k and mrr', () => {
  const cases = [
    { gold: 'A', predictions: ['A', 'B', 'C'] },        // rank 1
    { gold: 'B', predictions: ['A', 'B', 'C'] },        // rank 2
    { gold: 'C', predictions: ['A', 'B', 'C'] },        // rank 3
    { gold: 'D', predictions: ['A', 'B', 'C'] },        // miss
  ];
  const m = computeRetrievalMetrics(cases);
  assert.equal(m.n, 4);
  assert.equal(m.hits, 3);
  assert.equal(m['recall@1'], 1 / 4);
  assert.equal(m['recall@3'], 3 / 4);
  assert.equal(m['recall@5'], 3 / 4);
  assert.ok(Math.abs(m.mrr - (1 + 0.5 + 1 / 3) / 4) < 1e-12);
});

test('computeRetrievalMetrics handles empty input', () => {
  const m = computeRetrievalMetrics([]);
  assert.equal(m.n, 0);
  assert.equal(m['recall@1'], 0);
  assert.equal(m.mrr, 0);
  assert.equal(computeRetrievalMetrics(null).n, 0);
});

// ---------- 专家校准 ----------

test('pearson returns null for degenerate input', () => {
  assert.equal(pearson([1, 1, 1], [1, 2, 3]), null);
  assert.equal(pearson([1], [1]), null);
  assert.equal(pearson(null, null), null);
});

test('pearson computes perfect positive correlation', () => {
  const r = pearson([1, 2, 3, 4], [2, 4, 6, 8]);
  assert.ok(Math.abs(r - 1) < 1e-12);
});

test('calibrateAgainstExperts maps misses and computes agreement', () => {
  const pairs = [
    { autoRank: 1, expertRank: 1 },
    { autoRank: 2, expertRank: 2 },
    { autoRank: 3, expertRank: 4 },
    { autoRank: null, expertRank: null },
  ];
  const r = calibrateAgainstExperts(pairs, { maxRank: 5, tolerance: 1 });
  assert.equal(r.n, 4);
  assert.equal(r.exactAgreement, 3 / 4);
  assert.equal(r.withinToleranceAgreement, 1);
  assert.ok(r.pearson !== null);
});

test('calibrateAgainstExperts handles empty input', () => {
  const r = calibrateAgainstExperts([]);
  assert.equal(r.n, 0);
  assert.equal(r.pearson, null);
  assert.equal(r.exactAgreement, 0);
});

// ---------- 引用评估 ----------

test('scoreReferences counts accurate and error types', () => {
  const r = scoreReferences([
    { reliable: true, relevant: true },
    { reliable: true, relevant: false, errorType: 'irrelevant' },
    { reliable: false, relevant: true, errorType: 'hallucinated' },
    { reliable: false, relevant: false },
  ]);
  assert.equal(r.total, 4);
  assert.equal(r.accurate, 1);
  assert.equal(r.accuracy, 0.25);
  assert.equal(r.errorCounts.hallucinated, 1);
  assert.equal(r.errorCounts.irrelevant, 1);
  assert.equal(r.errorCounts.other, 1);
});

test('scoreReferences handles empty and non-array input', () => {
  assert.equal(scoreReferences([]).accuracy, 0);
  assert.equal(scoreReferences(null).total, 0);
});

test('aggregateReferenceAccuracy averages per-case accuracy', () => {
  const r = aggregateReferenceAccuracy([
    { refs: [{ reliable: true, relevant: true }, { reliable: true, relevant: true }] },
    { refs: [{ reliable: true, relevant: true }, { reliable: false, relevant: false, errorType: 'hallucinated' }] },
    { refs: [] },
  ]);
  assert.equal(r.cases, 3);
  assert.equal(r.casesWithRefs, 2);
  assert.equal(r.meanCaseAccuracy, (1 + 0.5) / 2);
  assert.equal(r.errorCounts.hallucinated, 1);
});

// ---------- 失败模式 ----------

test('classifyFailure maps subcategories to categories', () => {
  assert.equal(classifyFailure('reasoning_weighing_error'), 'reasoning');
  assert.equal(classifyFailure('evidence_linking_error'), 'evidence');
  assert.equal(classifyFailure('phenotypic_mimic_diagnosis'), 'diagnosis');
  assert.equal(classifyFailure('unknown_thing'), null);
  assert.equal(classifyFailure(null), null);
});

test('analyzeFailureModes computes distribution', () => {
  const r = analyzeFailureModes([
    { subcategory: 'reasoning_weighing_error' },
    { subcategory: 'reasoning_weighing_error' },
    { subcategory: 'phenotypic_mimic_diagnosis' },
    { subcategory: 'evidence_linking_error' },
    { subcategory: 'bogus' },
  ]);
  assert.equal(r.total, 5);
  assert.equal(r.byCategory.reasoning, 2);
  assert.equal(r.byCategory.diagnosis, 1);
  assert.equal(r.byCategory.evidence, 1);
  assert.equal(r.byCategory.unknown, 1);
  assert.equal(r.bySubcategory.reasoning_weighing_error, 2);
  assert.ok(Math.abs(r.proportions.reasoning - 0.4) < 1e-12);
});

test('analyzeFailureModes handles empty input', () => {
  const r = analyzeFailureModes([]);
  assert.equal(r.total, 0);
  assert.equal(r.proportions.reasoning, 0);
});

// ---------- apply 拒绝缺失 ctx ----------

test('apply throws when ctx.on is missing', () => {
  assert.throws(() => apply({}, {}), /ctx\.on is required/);
  assert.throws(() => apply(null, {}), /ctx\.on is required/);
});

// ---------- 真实 DSH Profile 运行时检查 ----------

// 原生安装契约以 runtimeCheck(ctx, assert) 调用本函数；独立审阅会额外传 { entryId, role }。
// 因此角色/Entry 只在调用方显式提供时校验，服务读取走宿主公开的 ctx.reflect。
export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId, role } = helpers || {};
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'unexpected role: ' + String(role));
  if (entryId !== undefined) assert.ok(/^dsh-plugin:/.test(String(entryId)), 'unexpected entry id: ' + String(entryId));
  assert.ok(ctx, 'ctx required');
  assert.equal(typeof ctx.on, 'function', 'ctx.on required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create required');

  // 1) 服务已注册且可读取
  const readService = typeof ctx.reflect?.get === 'function'
    ? (key) => ctx.reflect.get(key)
    : (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined);
  const service = readService('deeprareEvalService');
  assert.ok(service, 'deeprareEvalService must be provided');
  assert.equal(typeof service.computeRetrievalMetrics, 'function');

  // 2) 创建真实 session 并发布原生事件，验证投影
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id, 'session id required');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  // 事件由原生会话发布，投影应被更新
  const proj = service.getSessionProjection(session.id);
  assert.ok(proj, 'projection must exist after native events');
  assert.ok(proj.eventCount >= 2, 'projection must count native events');
  assert.ok(proj.steps >= 1, 'projection must count step/start');

  // 3) 与默认行为不同的实际结果：确定性指标计算
  const metrics = service.computeRetrievalMetrics([
    { gold: 'Marfan syndrome', predictions: ['Cystic fibrosis', 'Marfan syndrome'] },
    { gold: 'Gaucher disease', predictions: ['Cystic fibrosis', 'Marfan syndrome'] },
  ]);
  assert.equal(metrics.n, 2);
  assert.equal(metrics['recall@1'], 0);
  assert.equal(metrics['recall@3'], 0.5);

  // 4) 拒绝/缺失输入路径
  assert.equal(service.rankOfGold('', ['A']), null);
  assert.equal(service.rankOfGold('A', null), null);
  assert.equal(service.computeRetrievalMetrics(null).n, 0);
  assert.equal(service.calibrateAgainstExperts([]).pearson, null);
  assert.equal(service.scoreReferences(null).total, 0);
  assert.equal(service.analyzeFailureModes([]).total, 0);

  // 5) 引用与失败模式在真实服务上可调用
  const refs = service.scoreReferences([
    { reliable: true, relevant: true },
    { reliable: false, relevant: false, errorType: 'hallucinated' },
  ]);
  assert.equal(refs.accuracy, 0.5);
  assert.equal(refs.errorCounts.hallucinated, 1);

  const failures = service.analyzeFailureModes([
    { subcategory: 'reasoning_weighing_error' },
    { subcategory: 'phenotypic_mimic_diagnosis' },
  ]);
  assert.equal(failures.byCategory.reasoning, 1);
  assert.equal(failures.byCategory.diagnosis, 1);

  return { entryId, sessionId: session.id, metrics, refs, failures };
}

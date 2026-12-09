// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAnalysis,
  matchAnalyses,
  microMacroAccuracy,
  agreementRate,
  validateRubric,
  aggregateRubric,
  feedbackDelta,
  apply,
  name,
  inject,
} from './index.mjs';

// ---------------------------------------------------------------------------
// 单元测试：CellBench 协议的确定性计算（保真原测试期望，不改成恒真断言）
// ---------------------------------------------------------------------------

test('normalizeAnalysis lowercases, strips punctuation, collapses whitespace', () => {
  assert.equal(normalizeAnalysis('  Pseudotime   Trajectory, Inference! '), 'pseudotime trajectory inference');
  assert.equal(normalizeAnalysis('DEGs: CD8+ T cells'), 'degs cd8 t cells');
  assert.equal(normalizeAnalysis(''), '');
});

test('normalizeAnalysis rejects non-string', () => {
  assert.throws(() => normalizeAnalysis(42), /string/);
  assert.throws(() => normalizeAnalysis(null), /string/);
});

test('matchAnalyses exact and phrase-overlap', () => {
  const gt = ['pseudotime trajectory inference for nephron development', 'differential expression of CD8 T cells'];
  assert.equal(matchAnalyses('Pseudotime trajectory inference for nephron development', gt).matched, true);
  assert.equal(matchAnalyses('differential expression of CD8 T cells', gt).matched, true);
  assert.equal(matchAnalyses('pseudotime trajectory inference', gt).matched, true);
  assert.equal(matchAnalyses('spatial deconvolution of tumor microenvironment', gt).matched, false);
});

test('matchAnalyses rejects empty proposal and empty ground truth', () => {
  assert.throws(() => matchAnalyses('', ['x']), /proposal/);
  assert.throws(() => matchAnalyses('x', []), /groundTruth/);
  assert.throws(() => matchAnalyses(42, ['x']), /proposal/);
});

test('microMacroAccuracy computes micro and macro', () => {
  const proposals = [
    { paperId: 'p1', text: 'pseudotime trajectory inference' },
    { paperId: 'p1', text: 'spatial deconvolution' },
    { paperId: 'p2', text: 'differential expression of CD8 T cells' },
  ];
  const groundTruth = {
    p1: ['pseudotime trajectory inference for nephron development'],
    p2: ['differential expression of CD8 T cells', 'cell type annotation'],
  };
  const r = microMacroAccuracy(proposals, groundTruth);
  assert.equal(r.micro, 2 / 3);
  assert.equal(r.macro, (1 / 2 + 1) / 2);
  assert.equal(r.perPaper.p1.matched, 1);
  assert.equal(r.perPaper.p1.total, 2);
  assert.equal(r.perPaper.p2.matched, 1);
  assert.equal(r.perPaper.p2.total, 1);
});

test('microMacroAccuracy empty input', () => {
  const r = microMacroAccuracy([], {});
  assert.equal(r.micro, 0);
  assert.equal(r.macro, 0);
});

test('microMacroAccuracy scores each proposal only against its own paper', () => {
  const r = microMacroAccuracy(
    [{ paperId: 'a', text: 'differential expression of CD8 T cells' }],
    { a: ['pseudotime trajectory inference'], b: ['differential expression of CD8 T cells'] }
  );
  assert.equal(r.micro, 0);
  assert.equal(r.macro, 0);
});

test('agreementRate', () => {
  assert.equal(agreementRate(['y', 'n', 'y', 'y'], ['y', 'n', 'n', 'y']), 0.75);
  assert.equal(agreementRate([], []), 0);
  assert.throws(() => agreementRate(['y'], ['y', 'n']), /length/);
});

test('validateRubric accepts valid and rejects invalid', () => {
  const ok = validateRubric({ creativity: 3, biologicalRelevance: 'Yes', soundness: 'Mostly', furtherExploration: 'Yes' });
  assert.equal(ok.valid, true);
  const bad = validateRubric({ creativity: 5, biologicalRelevance: 'Maybe', soundness: 'No', furtherExploration: 'Yes' });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 2);
});

test('aggregateRubric mean creativity and counts', () => {
  const entries = [
    { creativity: 4, biologicalRelevance: 'Yes', soundness: 'Yes', furtherExploration: 'Yes' },
    { creativity: 2, biologicalRelevance: 'No', soundness: 'Mostly', furtherExploration: 'Yes' },
  ];
  const a = aggregateRubric(entries);
  assert.equal(a.meanCreativity, 3);
  assert.equal(a.count, 2);
  assert.equal(a.biologicalRelevanceYes, 1);
  assert.equal(a.furtherExplorationYes, 2);
});

test('aggregateRubric rejects out-of-domain scores instead of averaging them', () => {
  assert.throws(
    () => aggregateRubric([{ creativity: 5, biologicalRelevance: 'Maybe', soundness: 'Sometimes', furtherExploration: 'Perhaps' }]),
    /rubric/i
  );
  assert.throws(() => aggregateRubric([]), /rubric/i);
});

test('feedbackDelta keeps sign and flags soundness change', () => {
  const improved = feedbackDelta({ creativity: 2, soundness: 'Mostly' }, { creativity: 4, soundness: 'Yes' });
  assert.equal(improved.creativityDelta, 2);
  assert.equal(improved.soundnessChanged, true);
  const worsened = feedbackDelta({ creativity: 3, soundness: 'No' }, { creativity: 2, soundness: 'No' });
  assert.equal(worsened.creativityDelta, -1);
  assert.equal(worsened.soundnessChanged, false);
});

test('plugin exports', () => {
  assert.equal(name, 'cellvoyager-eval-feedback');
  assert.deepEqual(inject, []);
});

// ---------------------------------------------------------------------------
// 真实宿主行为检查：在传入的真实 DSH ctx 上验证服务注册与 session/event 投影
// ---------------------------------------------------------------------------

function serviceFrom(ctx) {
  if (ctx && typeof ctx.get === 'function') {
    const provided = ctx.get('cellvoyagerEvalService');
    if (provided) return { service: provided, applied: false };
  }
  if (ctx && ctx.cellvoyagerEvalService) return { service: ctx.cellvoyagerEvalService, applied: false };
  return { service: apply(ctx, {}), applied: true };
}

async function append(session, type, data) {
  const result = session.append(type, data);
  if (result && typeof result.then === 'function') await result;
}

async function settle(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return predicate();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  const { service } = serviceFrom(ctx);
  assert.ok(service && typeof service === 'object', 'cellvoyagerEvalService must be provided on the real context');
  for (const method of [
    'eventCount',
    'droppedCount',
    'countsFor',
    'sessionIds',
    'scoreProposals',
    'judgeAgreement',
    'rubric',
    'feedbackDelta',
    'match',
    'normalize',
  ]) {
    assert.equal(typeof service[method], 'function', 'cellvoyagerEvalService missing method ' + method);
  }

  // 确定性计算在真实宿主中同样成立，并覆盖拒绝路径。
  assert.equal(service.normalize('  Pseudotime   Trajectory, Inference! '), 'pseudotime trajectory inference');
  assert.equal(service.normalize('DEGs: CD8+ T cells'), 'degs cd8 t cells');
  assert.throws(() => service.normalize(42), /string/);

  const scored = service.scoreProposals(
    [
      { paperId: 'p1', text: 'pseudotime trajectory inference for nephron development' },
      { paperId: 'p1', text: 'cell type annotation' },
      { paperId: 'p1', text: 'spatial deconvolution of tumor microenvironment' },
      { paperId: 'p2', text: 'differential expression of CD8 T cells' },
      { paperId: 'p3', text: 'ligand receptor signaling analysis between stromal fibroblasts and endothelial cells' },
    ],
    {
      p1: ['pseudotime trajectory inference for nephron development', 'cell type annotation'],
      p2: ['differential expression of CD8 T cells'],
      p3: ['transcriptional noise analysis across cell types'],
    }
  );
  assert.equal(scored.micro, 3 / 5);
  assert.equal(scored.macro, (2 / 3 + 1 + 0) / 3);
  assert.equal(scored.perPaper.p3.matched, 0);
  assert.equal(scored.perPaper.p3.total, 1);
  assert.throws(() => service.match('', ['x']), /proposal/);
  assert.throws(() => service.match('x', []), /groundTruth/);
  assert.throws(() => service.judgeAgreement(['y'], ['y', 'n']), /length/);
  assert.throws(
    () => service.rubric([{ creativity: 5, biologicalRelevance: 'Maybe', soundness: 'Sometimes', furtherExploration: 'Perhaps' }]),
    /rubric/i
  );
  assert.equal(service.feedbackDelta({ creativity: 3, soundness: 'No' }, { creativity: 2, soundness: 'No' }).creativityDelta, -1);

  // 真实会话事件投影：ctx.sessions.create + session.append 由原生会话发布。
  const baseline = service.eventCount();
  const first = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(first && typeof first.id === 'string' && first.id.length > 0, 'real session created');
  await append(first, 'step/start', { turn: 0, step: 0 });
  await append(first, 'step/end', { turn: 0, step: 0 });
  await append(first, 'step/start', { turn: 0, step: 1 });
  await append(first, 'step/end', { turn: 0, step: 1 });

  const second = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  await append(second, 'step/start', { turn: 0, step: 0 });

  await settle(() => {
    const a = service.countsFor(first.id);
    const b = service.countsFor(second.id);
    return a['step/start'] === 2 && a['step/end'] === 2 && b['step/start'] === 1;
  }, 3000);

  const firstCounts = service.countsFor(first.id);
  const secondCounts = service.countsFor(second.id);
  assert.equal(firstCounts['step/start'], 2, 'first real session step/start count');
  assert.equal(firstCounts['step/end'], 2, 'first real session step/end count');
  assert.equal(secondCounts['step/start'], 1, 'second real session step/start count');
  assert.equal(secondCounts['step/end'] || 0, 0, 'no cross-session leakage');
  assert.ok(service.eventCount() >= baseline + 5, 'eventCount includes the appended real events');
  assert.ok(service.sessionIds().includes(first.id), 'first session id projected');
  assert.ok(service.sessionIds().includes(second.id), 'second session id projected');
  assert.equal(typeof service.droppedCount(), 'number', 'droppedCount is callable');
}
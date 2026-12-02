// LOCKED: false
// Unit tests keep node:test; runtimeCheck exercises a real host context only
// (no fake ctx, no copied independent check).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLabel,
  consensusScore,
  finalConsensusScore,
  ontologyGrade,
  averageAccuracy,
  findQualityThreshold,
  computeQuality,
  isFailedEvent,
  apply,
  name,
  inject,
} from './index.mjs';

test('plugin is a plain ESM extension contract (no dsh import)', () => {
  assert.equal(name, 'cassia-eval-feedback');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

test('normalizeLabel lowercases, replaces hyphens, strips trailing s', () => {
  assert.equal(normalizeLabel('T-Cells'), 't cell');
  assert.equal(normalizeLabel('  CD8+ T cell '), 'cd8+ t cell');
  assert.equal(normalizeLabel(''), '');
  assert.equal(normalizeLabel(null), '');
});

test('consensusScore perfect agreement yields 100', () => {
  const runs = [
    { general: 'T cell', sub: 'CD8 T cell' },
    { general: 'T cell', sub: 'CD8 T cell' },
    { general: 'T cell', sub: 'CD8 T cell' },
  ];
  const r = consensusScore(runs);
  assert.equal(r.score, 100);
  assert.equal(r.consensusGeneral, 't cell');
  assert.equal(r.consensusSub, 'cd8 t cell');
});

test('consensusScore weighted split agreement matches paper formula', () => {
  const runs = [
    { general: 'T cell', sub: 'CD8 T cell' },
    { general: 'T cell', sub: 'CD4 T cell' },
  ];
  assert.equal(consensusScore(runs).score, 75);
  assert.equal(consensusScore(runs, { generalWeight: 2, subWeight: 3 }).score, 70);
});

test('consensusScore rejects empty input', () => {
  assert.throws(() => consensusScore([]), /non-empty/);
  assert.throws(() => consensusScore(null), /non-empty/);
});

test('finalConsensusScore takes minimum and rejects bad input', () => {
  assert.equal(finalConsensusScore([90, 60, 80]), 60);
  assert.throws(() => finalConsensusScore([]), /non-empty/);
  assert.throws(() => finalConsensusScore(['90']), /finite numbers/);
  assert.throws(() => finalConsensusScore([90, NaN]), /finite numbers/);
});

test('ontologyGrade maps tree distance to 1/0.5/0', () => {
  assert.equal(ontologyGrade(['root', 'cell', 't cell'], ['root', 'cell', 't cell']), 1);
  assert.equal(ontologyGrade(['root', 'cell', 't cell'], ['root', 'cell', 't cell', 'cd8 t cell']), 0.5);
  assert.equal(ontologyGrade(['root', 'cell', 't cell'], ['root', 'cell', 'b cell']), 0);
  assert.equal(ontologyGrade(['Root', 'Cell', 'T-Cell'], ['root', 'cell', 't cell']), 1);
  assert.throws(() => ontologyGrade([], ['cell']), /non-empty/);
  assert.throws(() => ontologyGrade(['cell'], null), /arrays/);
});

test('averageAccuracy averages the three-level grades', () => {
  assert.equal(averageAccuracy([1, 0.5, 0]), 0.5);
  assert.throws(() => averageAccuracy([]), /non-empty/);
  assert.throws(() => averageAccuracy([0.3]), /0, 0.5, or 1/);
});

test('findQualityThreshold searches Total cost = w*FP + FN', () => {
  const samples = [
    { score: 70, correct: true },
    { score: 75, correct: false },
    { score: 80, correct: false },
  ];
  const w2 = findQualityThreshold(samples);
  assert.equal(w2.threshold, 70);
  assert.equal(w2.cost, 2);
  assert.equal(w2.falsePositives, 0);
  assert.equal(w2.falseNegatives, 2);
  const w1 = findQualityThreshold(samples, { falsePositiveWeight: 1 });
  assert.equal(w1.threshold, 80);
  assert.equal(w1.cost, 1);
  assert.equal(w1.falsePositives, 1);
  assert.equal(w1.falseNegatives, 0);
  assert.throws(() => findQualityThreshold([]), /non-empty/);
  assert.throws(
    () => findQualityThreshold([{ score: '70', correct: true }]),
    /numeric score and boolean correct/,
  );
});

test('computeQuality penalizes repeats and failures, flags empty sessions', () => {
  const clean = computeQuality({ turns: 1, steps: 2, toolCalls: 2 });
  assert.equal(clean.score, 100);
  assert.equal(clean.lowQuality, false);
  assert.equal(clean.recommendation, 'accept');
  assert.deepEqual(clean.reasons, []);

  const repeated = computeQuality({ turns: 1, steps: 2, toolCalls: 7, repeatedToolCalls: 6 });
  assert.equal(repeated.score, 70);
  assert.equal(repeated.lowQuality, true);
  assert.equal(repeated.recommendation, 'annotation-boost');
  assert.ok(repeated.reasons.includes('repeated tool calls: 6 (-30)'));

  const failed = computeQuality({ turns: 1, steps: 2, toolCalls: 1, failedEvents: 1 });
  assert.equal(failed.score, 90);
  assert.equal(failed.lowQuality, false);
  assert.ok(failed.reasons.some((r) => r.includes('failed events')));

  const empty = computeQuality({});
  assert.equal(empty.score, 50);
  assert.equal(empty.lowQuality, true);
  assert.ok(empty.reasons.some((r) => r.includes('no turns or steps observed (-50)')));
});

test('isFailedEvent reads real host failure signals only', () => {
  assert.equal(
    isFailedEvent({ type: 'tool/result', data: { message: { isError: true, content: [] } } }),
    true,
  );
  assert.equal(
    isFailedEvent({ type: 'tool/result', data: { message: { isError: false }, error: { code: 'X' } } }),
    true,
  );
  assert.equal(isFailedEvent({ type: 'tool/result', data: { message: { isError: false } } }), false);
  assert.equal(isFailedEvent({ type: 'turn/end', data: { reason: { kind: 'error' } } }), true);
  assert.equal(isFailedEvent({ type: 'turn/end', data: { reason: { kind: 'completed' } } }), false);
  assert.equal(isFailedEvent({ type: 'error', data: {} }), false);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
export async function runtimeCheck(ctx, assert, helpers = {}) {
  // 生成期自检由宿主以 (ctx, assert) 调用；独立检查才附带 {entryId, role}。
  if (helpers.role !== undefined) {
    assert.equal(helpers.role, 'evaluationFeedback', `Entry ${helpers.entryId} 的 role 应为 evaluationFeedback`);
  }

  const service = ctx.reflect.get('cassiaEvalService');
  assert.ok(service, '真实 Profile 中应通过 ctx.reflect.get 取得 cassiaEvalService');
  for (const method of ['statsFor', 'evaluate', 'consensus', 'finalConsensus', 'grade', 'averageAccuracy', 'findThreshold', 'reset']) {
    assert.equal(typeof service[method], 'function', `服务应暴露方法 ${method}`);
  }
  assert.equal(service.qualityThreshold, 75);
  assert.equal(service.consensusThreshold, 75);
  assert.equal(service.falsePositiveWeight, 2);

  const cwd = process.cwd();
  const session = ctx.sessions.create(undefined, { meta: { cwd } });
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'cassia-runtime-1', name: 'bash', arguments: '{"command":"echo 1"}',
  });
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'cassia-runtime-2', name: 'bash', arguments: '{"command":"echo 2"}',
  });

  let stats = service.statsFor(session);
  assert.equal(stats.events, 4, `应观察到 4 条真实事件，实际 ${stats.events}`);
  assert.equal(stats.turns, 1);
  assert.equal(stats.steps, 1);
  assert.equal(stats.toolCalls, 2);
  assert.equal(stats.repeatedToolCalls, 1);
  assert.equal(stats.failedEvents, 0);

  let quality = service.evaluate(session);
  assert.equal(quality.score, 95);
  assert.equal(quality.lowQuality, false);
  assert.equal(quality.recommendation, 'accept');
  assert.ok(quality.reasons.some((r) => r.includes('repeated tool calls: 1 (-5)')));

  // 继续 5 次同名调用：重复 6 次 → 扣 30 分 → 70 < 75，反馈转为 Annotation Boost。
  // 全部使用 SessionEventMap 定义的真实会话事件类型；失败事件由纯逻辑单测
  // isFailedEvent 与独立检查的真实失败工具结果覆盖。
  for (let i = 3; i <= 7; i += 1) {
    session.append('tool/call', {
      turn: 1, step: 1, callId: `cassia-runtime-${i}`, name: 'bash',
      arguments: JSON.stringify({ command: `echo ${i}` }),
    });
  }
  stats = service.statsFor(session);
  assert.equal(stats.toolCalls, 7, `应观察到 7 次真实工具调用，实际 ${stats.toolCalls}`);
  assert.equal(stats.repeatedToolCalls, 6);
  const repeatedQuality = service.evaluate(session);
  assert.equal(repeatedQuality.score, 70);
  assert.equal(repeatedQuality.lowQuality, true);
  assert.equal(repeatedQuality.recommendation, 'annotation-boost');
  assert.ok(repeatedQuality.reasons.some((r) => r.includes('repeated tool calls: 6 (-30)')));

  // reset 后同一会话统计归零，证明状态属于真实会话而不是模块级累计。
  service.reset(session);
  const resetStats = service.statsFor(session);
  assert.equal(resetStats.events, 0);
  assert.equal(resetStats.toolCalls, 0);

  const empty = ctx.sessions.create(undefined, { meta: { cwd } });
  const emptyQuality = service.evaluate(empty);
  assert.equal(emptyQuality.score, 50);
  assert.equal(emptyQuality.lowQuality, true);
  assert.equal(emptyQuality.recommendation, 'annotation-boost');

  // 一致性分数与三路取最小值。
  const identical = service.consensus([
    { general: 'T-Cell', sub: 'CD8 T-Cell' },
    { general: 't cell', sub: 'cd8 t cell' },
  ]);
  assert.equal(identical.score, 100);
  assert.equal(identical.consensusGeneral, 't cell');
  assert.equal(service.finalConsensus([90, 60, 80]), 60);
  assert.throws(() => service.consensus([]), /non-empty/);
  assert.throws(() => service.finalConsensus([]), /non-empty/);
  assert.throws(() => service.finalConsensus(['90']), /finite numbers/);

  // 本体树三级评价与平均准确率。
  assert.equal(service.grade(['root', 'cell', 't cell'], ['root', 'cell', 't cell', 'cd8 t cell']), 0.5);
  assert.equal(service.grade(['root', 'cell', 't cell'], ['root', 'cell', 'b cell']), 0);
  assert.equal(service.averageAccuracy([1, 0.5, 0]), 0.5);
  assert.throws(() => service.averageAccuracy([0.3]), /0, 0.5, or 1/);

  // 加权代价阈值搜索。
  const samples = [
    { score: 70, correct: true },
    { score: 75, correct: false },
    { score: 80, correct: false },
  ];
  const best = service.findThreshold(samples);
  assert.equal(best.threshold, 70);
  assert.equal(best.cost, 2);
  assert.equal(best.falsePositives, 0);
  assert.equal(best.falseNegatives, 2);
  const stricter = service.findThreshold(samples, { falsePositiveWeight: 1 });
  assert.equal(stricter.threshold, 80);
  assert.equal(stricter.cost, 1);
  assert.throws(() => service.findThreshold([{ score: '70', correct: true }]), /numeric score and boolean correct/);

  service.reset(empty);
}
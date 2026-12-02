// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeDecision,
  decisionFromEvent,
  summarizeGate,
  accuracy,
  meanElapsedMs,
  totalTokens,
  normalizeInBatch,
  balancedEfficiencyScores,
  suggestAlpha,
  ablationAttribution,
} from './index.mjs';

function rec(over = {}) {
  return normalizeDecision({
    predictionSetSize: 1,
    containsTruth: true,
    escalated: false,
    correct: true,
    elapsedMs: 100,
    tokens: 10,
    ablation: 'baseline',
    ...over,
  });
}

test('normalizeDecision accepts valid record and fills defaults', () => {
  const r = normalizeDecision({ predictionSetSize: 2, containsTruth: false, escalated: true });
  assert.equal(r.predictionSetSize, 2);
  assert.equal(r.containsTruth, false);
  assert.equal(r.escalated, true);
  assert.equal(r.correct, null);
  assert.equal(r.elapsedMs, 0);
  assert.equal(r.tokens, 0);
  assert.equal(r.ablation, 'baseline');
});

test('normalizeDecision rejects invalid inputs', () => {
  assert.throws(() => normalizeDecision(null), TypeError);
  assert.throws(() => normalizeDecision([]), TypeError);
  assert.throws(() => normalizeDecision({ predictionSetSize: -1, containsTruth: true, escalated: false }), RangeError);
  assert.throws(() => normalizeDecision({ predictionSetSize: 1.5, containsTruth: true, escalated: false }), RangeError);
  assert.throws(() => normalizeDecision({ predictionSetSize: 1, containsTruth: 'yes', escalated: false }), TypeError);
  assert.throws(() => normalizeDecision({ predictionSetSize: 1, containsTruth: true, escalated: false, elapsedMs: -5 }), RangeError);
  assert.throws(() => normalizeDecision({ predictionSetSize: 1, containsTruth: true, escalated: false, ablation: '' }), TypeError);
});

test('decisionFromEvent ignores ordinary steps without gate fields', () => {
  assert.equal(decisionFromEvent({ turn: 0, step: 1 }, 12), null);
  assert.equal(decisionFromEvent({}, 12), null);
  assert.equal(decisionFromEvent(null, 12), null);
  assert.equal(decisionFromEvent([], 12), null);
});

test('decisionFromEvent rejects incomplete gate payloads instead of coercing booleans', () => {
  // 缺 containsTruth：绝不能按 false 记入覆盖率。
  assert.equal(decisionFromEvent({ predictionSetSize: 3, escalated: true }, 5), null);
  // 缺 escalated / 类型错误 / 非法集合大小 / 非法可选项一律忽略。
  assert.equal(decisionFromEvent({ predictionSetSize: 3, containsTruth: true }, 5), null);
  assert.equal(decisionFromEvent({ predictionSetSize: 3, containsTruth: 'yes', escalated: true }, 5), null);
  assert.equal(decisionFromEvent({ predictionSetSize: -1, containsTruth: true, escalated: false }, 5), null);
  assert.equal(decisionFromEvent({ predictionSetSize: 3, containsTruth: true, escalated: true, correct: 'yes' }, 5), null);
  assert.equal(decisionFromEvent({ predictionSetSize: 3, containsTruth: true, escalated: true, tokens: -1 }, 5), null);
  assert.equal(decisionFromEvent({ predictionSetSize: 3, containsTruth: true, escalated: true, elapsedMs: -1 }, 5), null);
  assert.equal(decisionFromEvent({ predictionSetSize: 3, containsTruth: true, escalated: true, ablation: '' }, 5), null);
});

test('decisionFromEvent normalizes a complete payload and prefers its elapsed time', () => {
  const r = decisionFromEvent({
    turn: 0,
    step: 0,
    predictionSetSize: 2,
    containsTruth: true,
    escalated: true,
    correct: true,
    elapsedMs: 250,
    tokens: 42,
    ablation: 'iterative-rag',
  }, 999);
  assert.equal(r.predictionSetSize, 2);
  assert.equal(r.containsTruth, true);
  assert.equal(r.escalated, true);
  assert.equal(r.correct, true);
  assert.equal(r.elapsedMs, 250, 'decision payload elapsed wins over wall-clock timing');
  assert.equal(r.tokens, 42);
  assert.equal(r.ablation, 'iterative-rag');

  const fallback = decisionFromEvent({ predictionSetSize: 1, containsTruth: false, escalated: false }, 37);
  assert.equal(fallback.elapsedMs, 37, 'wall-clock step timing is the fallback');
  assert.equal(fallback.tokens, 0);
  assert.equal(fallback.correct, null);
  assert.equal(fallback.ablation, 'baseline');
});

test('summarizeGate computes coverage, avg set size, escalation rate', () => {
  const records = [
    rec({ predictionSetSize: 1, containsTruth: true, escalated: false }),
    rec({ predictionSetSize: 3, containsTruth: false, escalated: true }),
    rec({ predictionSetSize: 2, containsTruth: true, escalated: true }),
    rec({ predictionSetSize: 2, containsTruth: true, escalated: true }),
  ];
  const s = summarizeGate(records);
  assert.equal(s.count, 4);
  assert.equal(s.coverage, 0.75);
  assert.equal(s.avgSetSize, 2);
  assert.equal(s.escalationRate, 0.75);
});

test('summarizeGate handles empty input', () => {
  const s = summarizeGate([]);
  assert.equal(s.count, 0);
  assert.equal(s.coverage, null);
  assert.equal(s.avgSetSize, null);
  assert.equal(s.escalationRate, null);
});

test('accuracy ignores null correct and returns null when none judged', () => {
  assert.equal(accuracy([]), null);
  assert.equal(accuracy([rec({ correct: null })]), null);
  assert.equal(accuracy([rec({ correct: true }), rec({ correct: false }), rec({ correct: null })]), 0.5);
});

test('meanElapsedMs averages and handles empty', () => {
  assert.equal(meanElapsedMs([]), null);
  assert.equal(meanElapsedMs([rec({ elapsedMs: 100 }), rec({ elapsedMs: 300 })]), 200);
});

test('totalTokens accumulates token usage', () => {
  assert.equal(totalTokens([]), 0);
  assert.equal(totalTokens([rec({ tokens: 10 }), rec({ tokens: 32.5 })]), 42.5);
  assert.throws(() => totalTokens('nope'), TypeError);
});

test('normalizeInBatch min-max and constant case', () => {
  assert.deepEqual(normalizeInBatch([0, 5, 10]), [0, 0.5, 1]);
  assert.deepEqual(normalizeInBatch([7, 7, 7]), [0.5, 0.5, 0.5]);
  assert.deepEqual(normalizeInBatch([]), []);
  assert.throws(() => normalizeInBatch([1, NaN]), TypeError);
});

test('balancedEfficiencyScores matches ACCnorm - Timenorm', () => {
  const out = balancedEfficiencyScores([
    { label: 'a', accuracy: 0.5, elapsedMs: 100 },
    { label: 'b', accuracy: 0.9, elapsedMs: 300 },
  ]);
  // accNorm: a=0, b=1 ; timeNorm: a=0, b=1
  assert.equal(out[0].label, 'a');
  assert.equal(out[0].bes, 0);
  assert.equal(out[1].label, 'b');
  assert.equal(out[1].bes, 0);
});

test('balancedEfficiencyScores matches the paper batch example', () => {
  const out = balancedEfficiencyScores([
    { label: 'a', accuracy: 0.4, elapsedMs: 100 },
    { label: 'b', accuracy: 0.6, elapsedMs: 200 },
    { label: 'c', accuracy: 0.9, elapsedMs: 500 },
  ]);
  assert.ok(Math.abs(out[0].bes - 0) < 1e-9);
  assert.ok(Math.abs(out[1].bes - 0.15) < 1e-9);
  assert.ok(Math.abs(out[2].bes - 0) < 1e-9);
  assert.deepEqual(balancedEfficiencyScores([]), []);
});

test('balancedEfficiencyScores reports a neutral midpoint for a degenerate batch', () => {
  // 一批内两个维度都无变异：min-max 归一化无定义，报告中性中点而不是伪 0。
  const flat = balancedEfficiencyScores([
    { label: 'p', accuracy: 0.7, elapsedMs: 100 },
    { label: 'q', accuracy: 0.7, elapsedMs: 100 },
  ]);
  assert.deepEqual(flat.map((o) => o.bes), [0.5, 0.5]);
  assert.ok(flat.every((o) => o.degenerate === true));

  // 只有准确率恒定：该维度落在 0.5，耗时仍能区分。
  const halfFlat = balancedEfficiencyScores([
    { label: 'p', accuracy: 0.7, elapsedMs: 100 },
    { label: 'q', accuracy: 0.7, elapsedMs: 300 },
  ]);
  assert.deepEqual(halfFlat.map((o) => o.bes), [0.5, -0.5]);
  assert.ok(halfFlat.every((o) => o.degenerate === false));
});

test('balancedEfficiencyScores rejects bad entries', () => {
  assert.throws(() => balancedEfficiencyScores([{ label: '', accuracy: 0.5, elapsedMs: 1 }]), TypeError);
  assert.throws(() => balancedEfficiencyScores([{ label: 'x', accuracy: NaN, elapsedMs: 1 }]), TypeError);
  assert.throws(() => balancedEfficiencyScores([{ label: 'x', accuracy: 0.5, elapsedMs: -1 }]), RangeError);
});

test('suggestAlpha decreases alpha when coverage below target', () => {
  const r = suggestAlpha({ alpha: 0.1, coverage: 0.7, avgSetSize: 1.2 });
  assert.equal(r.direction, 'decrease-alpha');
  assert.ok(r.suggestedAlpha < 0.1);
});

test('suggestAlpha increases alpha when set size too large but coverage ok', () => {
  const r = suggestAlpha({ alpha: 0.1, coverage: 0.92, avgSetSize: 3 });
  assert.equal(r.direction, 'increase-alpha');
  assert.ok(r.suggestedAlpha > 0.1);
});

test('suggestAlpha holds within tolerance and on insufficient data', () => {
  assert.equal(suggestAlpha({ alpha: 0.1, coverage: 0.91, avgSetSize: 1.2 }).direction, 'hold');
  assert.equal(suggestAlpha({ alpha: 0.1, coverage: null, avgSetSize: null }).direction, 'hold');
});

test('suggestAlpha tolerance boundary stays on hold', () => {
  // coverage 恰好等于目标 - 容差（0.9 vs 0.95 ± 0.05）：不属于“覆盖不足”。
  const r = suggestAlpha({ alpha: 0.05, coverage: 0.9, avgSetSize: 1 });
  assert.equal(r.direction, 'hold');
  assert.equal(r.suggestedAlpha, 0.05);
});

test('suggestAlpha rejects invalid alpha', () => {
  assert.throws(() => suggestAlpha({ alpha: 0, coverage: 0.9, avgSetSize: 1 }), RangeError);
  assert.throws(() => suggestAlpha({ alpha: 1, coverage: 0.9, avgSetSize: 1 }), RangeError);
});

test('ablationAttribution computes deltas vs baseline', () => {
  const records = [
    rec({ ablation: 'baseline', correct: true, elapsedMs: 100 }),
    rec({ ablation: 'baseline', correct: false, elapsedMs: 100 }),
    rec({ ablation: 'no-cp', correct: false, elapsedMs: 400 }),
    rec({ ablation: 'no-cp', correct: false, elapsedMs: 400 }),
  ];
  const out = ablationAttribution(records, 'baseline');
  const base = out.find((o) => o.label === 'baseline');
  const noCp = out.find((o) => o.label === 'no-cp');
  assert.equal(base.accuracy, 0.5);
  assert.equal(base.deltaAccuracy, 0);
  assert.equal(noCp.accuracy, 0);
  assert.equal(noCp.deltaAccuracy, -0.5);
  assert.equal(noCp.deltaElapsedMs, 300);
});

test('ablationAttribution keeps null accuracy deltas when a group is unjudged', () => {
  const records = [
    rec({ ablation: 'baseline', correct: true, elapsedMs: 100 }),
    rec({ ablation: 'adaptive', correct: null, elapsedMs: 150 }),
  ];
  const out = ablationAttribution(records, 'baseline');
  assert.deepEqual(out.map((o) => o.label), ['adaptive', 'baseline']);
  const adaptive = out[0];
  assert.equal(adaptive.accuracy, null);
  assert.equal(adaptive.deltaAccuracy, null, 'undefined accuracy cannot produce a delta');
  assert.equal(adaptive.deltaElapsedMs, 50);
});

/* ---------------- runtimeCheck：真实 DSH Profile ---------------- */

const SERVICE_NAMES = ['confagentsEvalFeedback', 'confagentsEvalService'];

function lookupService(ctx) {
  for (const serviceName of SERVICE_NAMES) {
    let value;
    try {
      if (ctx.reflect && typeof ctx.reflect.get === 'function') value = ctx.reflect.get(serviceName);
      else if (typeof ctx.get === 'function') value = ctx.get(serviceName);
    } catch {
      value = undefined;
    }
    if (value) return value;
  }
  return undefined;
}

function sessionIdOf(session) {
  if (!session) return null;
  if (typeof session.id === 'string' && session.id.length > 0) return session.id;
  if (session.header && typeof session.header.id === 'string' && session.header.id.length > 0) return session.header.id;
  return null;
}

// 宿主原生自检以 runtimeCheck(ctx, assert) 调用（不传 role）；独立检查会传
// {entryId, role}。两种调用都必须在真实宿主上可用：有 role 时校验，无 role 时不误判。
export async function runtimeCheck(ctx, assert, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.role !== undefined) {
    assert.equal(opts.role, 'evaluationFeedback', 'role mismatch');
  }
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');

  const service = lookupService(ctx);
  assert.ok(service, `feedback service must be provided (checked: ${SERVICE_NAMES.join(', ')})`);
  for (const method of ['record', 'records', 'gateSummary', 'accuracy', 'meanElapsedMs', 'tokens', 'alphaAdvice', 'bes', 'ablation', 'config']) {
    assert.ok(typeof service[method] === 'function', `service.${method} must be a real function`);
  }

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'session.append required');
  const sid = sessionIdOf(session);
  assert.ok(typeof sid === 'string' && sid.length > 0, 'session id required');

  // 真实的原生会话发布事件；门控字段随 step/end 的 data 到达。
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', {
    turn: 0,
    step: 0,
    predictionSetSize: 2,
    containsTruth: true,
    escalated: true,
    correct: true,
    tokens: 42,
    ablation: 'iterative-rag',
  });

  // 观察器在 append 内同步执行，无需等待投影。
  const summary = service.gateSummary(sid);
  assert.equal(summary.count, 1, 'one decision recorded from the real session event');
  assert.equal(summary.coverage, 1);
  assert.equal(summary.avgSetSize, 2);
  assert.equal(summary.escalationRate, 1);
  assert.equal(service.accuracy(sid), 1);
  assert.ok(service.meanElapsedMs(sid) >= 0, 'elapsed time from the observed step');
  assert.equal(service.tokens(sid), 42, 'token usage accumulated');

  const records = service.records(sid);
  assert.equal(records.length, 1);
  assert.equal(records[0].predictionSetSize, 2);
  assert.equal(records[0].containsTruth, true);
  assert.equal(records[0].escalated, true);
  assert.equal(records[0].ablation, 'iterative-rag');
  records.length = 0;
  assert.equal(service.gateSummary(sid).count, 1, 'records() must return a defensive copy');

  // 普通 step/end 没有门控字段：不得进入统计。
  session.append('step/end', { turn: 0, step: 1 });
  assert.equal(service.gateSummary(sid).count, 1, 'ordinary step/end must not be recorded');

  // 不完整载荷（缺 containsTruth）不得被强制成 false 记入覆盖率。
  session.append('step/end', { turn: 0, step: 2, predictionSetSize: 3, escalated: true });
  assert.equal(service.gateSummary(sid).count, 1, 'incomplete gating payload must be ignored');
  assert.equal(service.accuracy(sid), 1);

  // record() 在变更边界上拒绝坏数据。
  assert.throws(() => service.record(sid, { predictionSetSize: -1, containsTruth: true, escalated: false }), RangeError);
  assert.throws(() => service.record('', { predictionSetSize: 1, containsTruth: true, escalated: false }), TypeError);
  assert.throws(() => service.record(sid, { predictionSetSize: 1, containsTruth: 'yes', escalated: false }), TypeError);
  assert.equal(service.gateSummary(sid).count, 1, 'rejected records must not enter statistics');

  // 覆盖达标但集合偏大 -> increase-alpha；这是数据依赖的建议而非常量。
  const advice = service.alphaAdvice(sid);
  assert.equal(advice.direction, 'increase-alpha', 'full coverage with oversized sets must raise alpha');
  assert.ok(advice.suggestedAlpha > 0 && advice.suggestedAlpha < 1);
  const empty = service.alphaAdvice('confagents-self-check-empty');
  assert.equal(empty.direction, 'hold');
  assert.equal(empty.reason, 'insufficient-observations');

  // 批内 BES：ACCnorm - Timenorm。
  const bes = service.bes([
    { label: 'x', accuracy: 0.4, elapsedMs: 100 },
    { label: 'y', accuracy: 0.6, elapsedMs: 200 },
    { label: 'z', accuracy: 0.9, elapsedMs: 500 },
  ]);
  assert.equal(bes.length, 3);
  assert.ok(Math.abs(bes[1].bes - 0.15) < 1e-9, 'BES b = 0.15');
  assert.throws(() => service.bes([{ label: '', accuracy: 0.5, elapsedMs: 1 }]), TypeError);

  // 退化批次（两个维度都无变异）报告中性中点，而不是被误读为“已测得持平”。
  const flat = service.bes([
    { label: 'p', accuracy: 0.7, elapsedMs: 100 },
    { label: 'q', accuracy: 0.7, elapsedMs: 100 },
  ]);
  assert.equal(flat[0].bes, 0.5, 'degenerate batch reports the neutral midpoint');
  assert.equal(flat[1].degenerate, true);

  // 消融归因：按标签分组并相对 baseline 求差。
  const ablation = service.ablation(sid);
  assert.ok(Array.isArray(ablation));
  const own = ablation.find((entry) => entry.label === 'iterative-rag');
  assert.ok(own, 'observed ablation label is grouped');
  assert.equal(own.count, 1);
  assert.equal(own.accuracy, 1);
  // 无 baseline 组时差值必须为 null，而不是被编造为 0。
  assert.equal(own.deltaAccuracy, null);
  assert.equal(own.deltaElapsedMs, null);

  service.clear(sid);
  assert.equal(service.gateSummary(sid).count, 0);
}
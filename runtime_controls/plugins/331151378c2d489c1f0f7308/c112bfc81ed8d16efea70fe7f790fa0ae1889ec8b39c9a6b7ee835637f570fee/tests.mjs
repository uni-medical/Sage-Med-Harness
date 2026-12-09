// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  confidenceUncertainty,
  conflictUncertainty,
  coherenceUncertainty,
  compositeUncertainty,
  routeDecision,
  calibrateThreshold,
  autonomousInterventionRatio,
  createEvaluator,
  extractObservation,
  extractReview,
  handleSessionEvent,
  apply,
} from './index.mjs';

const near = (actual, expected, eps = 1e-12) => Math.abs(actual - expected) <= eps;

test('confidenceUncertainty: 1 - max', () => {
  assert.equal(confidenceUncertainty([0.82, 0.88]), 1 - 0.88);
  assert.equal(confidenceUncertainty([1]), 0);
  assert.equal(confidenceUncertainty([0]), 1);
});

test('confidenceUncertainty: 非法输入返回 null', () => {
  assert.equal(confidenceUncertainty([]), null);
  assert.equal(confidenceUncertainty(null), null);
  assert.equal(confidenceUncertainty([1.2]), null);
  assert.equal(confidenceUncertainty([NaN]), null);
});

test('conflictUncertainty: 均值，单专家不可用', () => {
  // 浮点均值 (0.2 + 0.4) / 2 不可用 === 比较，按数学期望值判定。
  assert.ok(near(conflictUncertainty([0.2, 0.4]), 0.3));
  assert.equal(conflictUncertainty([0.28]), null);
  assert.equal(conflictUncertainty([]), null);
  assert.equal(conflictUncertainty([0.2, -0.1]), null);
});

test('coherenceUncertainty: 1 - mean sim', () => {
  assert.equal(coherenceUncertainty([0.7, 0.9]), 1 - 0.8);
  assert.equal(coherenceUncertainty([1]), 0);
  assert.equal(coherenceUncertainty([]), null);
  assert.equal(coherenceUncertainty([2]), null);
});

test('compositeUncertainty: 三分量等权', () => {
  const r = compositeUncertainty({ conf: 0.12, conflict: 0.28, coherence: 0.28 });
  assert.ok(Math.abs(r.value - (0.12 + 0.28 + 0.28) / 3) < 1e-12);
  assert.deepEqual(r.usedComponents.sort(), ['coherence', 'conf', 'conflict']);
});

test('compositeUncertainty: 缺失分量重新归一化', () => {
  const r = compositeUncertainty({ conf: 0.2, conflict: null, coherence: 0.6 });
  assert.ok(Math.abs(r.value - 0.4) < 1e-12);
  assert.deepEqual(r.usedComponents.sort(), ['coherence', 'conf']);
  assert.ok(Math.abs(r.weights.conf - 0.5) < 1e-12);
});

test('compositeUncertainty: 无可用分量返回 null', () => {
  const r = compositeUncertainty({ conf: null, conflict: null, coherence: null });
  assert.equal(r.value, null);
});

test('compositeUncertainty: 非法分量抛错', () => {
  assert.throws(() => compositeUncertainty({ conf: 1.5 }));
  assert.throws(() => compositeUncertainty({ conf: 0.5 }, { conf: -1 }));
});

test('routeDecision: 阈值边界', () => {
  assert.equal(routeDecision(0.5, 0.5), 'autonomous');
  assert.equal(routeDecision(0.5001, 0.5), 'escalate');
  assert.equal(routeDecision(0, 0.5), 'autonomous');
  assert.throws(() => routeDecision(1.1, 0.5));
  assert.throws(() => routeDecision(0.5, -0.1));
});

test('calibrateThreshold: 修改下调、接受上调', () => {
  assert.ok(Math.abs(calibrateThreshold(0.5, 1) - 0.499) < 1e-12);
  assert.ok(Math.abs(calibrateThreshold(0.5, 0) - 0.501) < 1e-12);
});

test('calibrateThreshold: 钳制上下界', () => {
  assert.equal(calibrateThreshold(0, 1, { min: 0, max: 1 }), 0);
  assert.equal(calibrateThreshold(1, 0, { min: 0, max: 1 }), 1);
  assert.equal(calibrateThreshold(0.05, 1, { step: 0.1, min: 0.02, max: 0.9 }), 0.02);
});

test('calibrateThreshold: 非法输入抛错', () => {
  assert.throws(() => calibrateThreshold(1.2, 0));
  assert.throws(() => calibrateThreshold(0.5, 2));
  assert.throws(() => calibrateThreshold(0.5, 0, { min: 0.9, max: 0.1 }));
});

test('autonomousInterventionRatio', () => {
  assert.ok(Math.abs(autonomousInterventionRatio(0.890, 0.543) - 0.890 / 0.543) < 1e-12);
  assert.equal(autonomousInterventionRatio(0.5, 0), null);
  assert.equal(autonomousInterventionRatio(-1, 0.5), null);
});

test('extractObservation / extractReview', () => {
  const obs = extractObservation({ type: 'hetmed/eval/observation', data: { confidences: [0.8], conflictScores: [0.1, 0.2], stepSimilarities: [0.9] } });
  assert.deepEqual(obs.confidences, [0.8]);
  assert.equal(extractObservation({ type: 'other' }), null);
  assert.deepEqual(extractReview({ type: 'hetmed/eval/review', data: { modified: 1 } }), { modified: 1 });
  assert.equal(extractReview({ type: 'hetmed/eval/review', data: { modified: 3 } }), null);
});

test('createEvaluator: 端到端路由与校准', () => {
  const ev = createEvaluator({ threshold: 0.5, step: 0.01 });
  const r1 = ev.evaluate({ confidences: [0.9], conflictScores: [0.1, 0.1], stepSimilarities: [0.95, 0.95] });
  assert.equal(r1.route, 'autonomous');
  const r2 = ev.evaluate({ confidences: [0.3], conflictScores: [0.8, 0.9], stepSimilarities: [0.1, 0.2] });
  assert.equal(r2.route, 'escalate');
  const before = ev.threshold;
  ev.applyReview(r2.id, 1);
  assert.ok(Math.abs(ev.threshold - (before - 0.01)) < 1e-12);
  assert.throws(() => ev.applyReview(r2.id, 0));
  const snap = ev.snapshot();
  assert.equal(snap.counts.total, 2);
  assert.equal(snap.counts.modifications, 1);
});

test('createEvaluator: 复核自主病例被拒绝且不校准阈值（Eq.12 前提）', () => {
  const ev = createEvaluator({ threshold: 0.5 });
  const auto = ev.evaluate({ confidences: [0.9, 0.7], conflictScores: [0.2, 0.4, 0.6], stepSimilarities: [0.5, 0.7] });
  assert.equal(auto.route, 'autonomous');
  const before = ev.snapshot();
  assert.throws(() => ev.applyReview(auto.id, 1), /autonomously/);
  const after = ev.snapshot();
  assert.equal(after.threshold, before.threshold, 'non-escalated review must not move theta');
  assert.equal(after.counts.reviews, before.counts.reviews, 'non-escalated review is not a review');
  assert.equal(after.counts.modifications, before.counts.modifications, 'non-escalated review is not a modification');
  assert.equal(after.records.find((r) => r.id === auto.id).reviewed, false, 'rejected review leaves the record untouched');
});

test('createEvaluator: 被拒绝的复核不影响后续真实升级复核', () => {
  const ev = createEvaluator({ threshold: 0.5 });
  const auto = ev.evaluate({ confidences: [0.9, 0.7], conflictScores: [0.2, 0.4, 0.6], stepSimilarities: [0.5, 0.7] });
  assert.throws(() => ev.applyReview(auto.id, 1));
  const esc = ev.evaluate({ confidences: [0.3], conflictScores: [0.8, 0.9], stepSimilarities: [0.1, 0.2] });
  assert.equal(esc.route, 'escalate');
  ev.applyReview(esc.id, 1);
  assert.ok(Math.abs(ev.threshold - (0.5 - 0.001)) < 1e-12);
  const snap = ev.snapshot();
  assert.equal(snap.counts.reviews, 1);
  assert.equal(snap.counts.modifications, 1);
});

test('createEvaluator: 声明的阈值上界保留升级通道，复核在上下界钳制', () => {
  // 步长放大到 0.1 以便在少数回合内观察钳制行为；初值仍是论文的 0.5。
  const ev = createEvaluator({ threshold: 0.5, step: 0.1 });
  const snap = ev.snapshot();
  assert.equal(snap.min, 0);
  assert.equal(snap.max, 0.75);
  const escalateEvidence = { confidences: [0.2], conflictScores: [0.7, 0.9], stepSimilarities: [0.2, 0.4] };
  const u = ev.evaluate(escalateEvidence).uncertainty;
  assert.ok(u > snap.max, 'the strongest evidence still exceeds the declared upper bound');

  for (let i = 0; i < 5; i += 1) {
    const record = ev.evaluate(escalateEvidence);
    assert.equal(record.route, 'escalate', 'escalation channel stays open at every theta <= max');
    ev.applyReview(record.id, 0);
  }
  assert.equal(ev.threshold, snap.max, 'accepted reviews clamp at the upper bound');
  for (let i = 0; i < 12; i += 1) {
    const record = ev.evaluate(escalateEvidence);
    assert.equal(record.route, 'escalate');
    ev.applyReview(record.id, 1);
  }
  assert.equal(ev.threshold, snap.min, 'modified reviews clamp at the lower bound');
});

test('createEvaluator: 单专家时冲突分量缺失仍可评价', () => {
  const ev = createEvaluator({ threshold: 0.5 });
  const r = ev.evaluate({ confidences: [0.8], conflictScores: [], stepSimilarities: [0.9] });
  assert.equal(r.components.conflict, null);
  assert.ok(r.uncertainty !== null);
  assert.deepEqual(r.usedComponents.sort(), ['coherence', 'conf']);
});

test('handleSessionEvent: 无待复核升级记录时 review 不改变状态', () => {
  const ev = createEvaluator({ threshold: 0.5, step: 0.01 });
  handleSessionEvent(ev, {
    type: 'hetmed/eval/observation',
    data: { confidences: [0.95], conflictScores: [0.05, 0.05], stepSimilarities: [0.95] },
  });
  const before = ev.snapshot();
  assert.equal(before.records[0].route, 'autonomous');
  const ignored = handleSessionEvent(ev, { type: 'hetmed/eval/review', data: { modified: 1 } });
  assert.equal(ignored, null);
  const after = ev.snapshot();
  assert.equal(after.counts.reviews, 0);
  assert.equal(after.counts.modifications, 0);
  assert.equal(after.threshold, before.threshold);
});

test('handleSessionEvent: 升级记录待复核时 review 生效并前移计数', () => {
  const ev = createEvaluator({ threshold: 0.5, step: 0.01 });
  handleSessionEvent(ev, {
    type: 'hetmed/eval/observation',
    data: { confidences: [0.3], conflictScores: [0.8, 0.9], stepSimilarities: [0.1, 0.2] },
  });
  const theta0 = ev.threshold;
  const applied = handleSessionEvent(ev, { type: 'hetmed/eval/review', data: { modified: 1 } });
  assert.ok(applied && applied.kind === 'review');
  const snap = ev.snapshot();
  assert.equal(snap.counts.reviews, 1);
  assert.equal(snap.counts.modifications, 1);
  assert.ok(near(snap.threshold, theta0 - 0.01));
  // 已复核后不再是 pending，第二次 review 被忽略。
  assert.equal(handleSessionEvent(ev, { type: 'hetmed/eval/review', data: { modified: 1 } }), null);
  assert.equal(ev.snapshot().counts.reviews, 1);
});

test('handleSessionEvent: 非法 modified 与无关事件被忽略', () => {
  const ev = createEvaluator({ threshold: 0.5 });
  handleSessionEvent(ev, {
    type: 'hetmed/eval/observation',
    data: { confidences: [0.2], conflictScores: [0.7, 0.9], stepSimilarities: [0.2, 0.4] },
  });
  const before = ev.snapshot();
  assert.equal(handleSessionEvent(ev, { type: 'hetmed/eval/review', data: { modified: 3 } }), null);
  assert.equal(handleSessionEvent(ev, { type: 'step/start', data: {} }), null);
  assert.equal(handleSessionEvent(ev, { type: 'hetmed/unrelated', data: { modified: 1 } }), null);
  const after = ev.snapshot();
  assert.equal(after.counts.reviews, 0);
  assert.equal(after.threshold, before.threshold);
  assert.equal(after.counts.total, before.counts.total);
});

test('apply: 在真实 ctx 契约上提供 hetmedEvalFeedback 服务', () => {
  const provided = new Map();
  const listeners = [];
  const ctx = {
    provide: (key, value) => { provided.set(key, value); },
    on: (event, handler) => { listeners.push({ event, handler }); return () => {}; },
  };
  const handle = apply(ctx, { threshold: 0.5 });
  assert.ok(provided.has('hetmedEvalFeedback'));
  const service = provided.get('hetmedEvalFeedback');
  assert.equal(typeof service.evaluate, 'function');
  assert.equal(typeof service.applyReview, 'function');
  assert.equal(typeof service.snapshot, 'function');
  assert.equal(typeof service.air, 'function');
  assert.equal(service.threshold, 0.5);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].event, 'session/event');
  assert.ok(handle && handle.evaluator);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create required');

  const service = ctx.reflect?.get ? ctx.reflect.get('hetmedEvalFeedback') : ctx.get ? ctx.get('hetmedEvalFeedback') : undefined;
  assert.ok(service, 'hetmedEvalFeedback service must be provided');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session created');

  const theta0 = service.threshold;
  assert.ok(Math.abs(theta0 - 0.5) < 1e-9, 'initial threshold is 0.5');
  const before = service.snapshot().counts.total;

  // 1) 自主：三分量均低，U 远低于阈值。
  session.append('hetmed/eval/observation', {
    confidences: [0.9],
    conflictScores: [0.1, 0.1],
    stepSimilarities: [0.95, 0.95],
  });
  let snap = service.snapshot();
  assert.equal(snap.counts.total, before + 1, 'observation recorded via session/event');
  let rec = snap.records[snap.records.length - 1];
  assert.ok(rec.uncertainty !== null, 'uncertainty computed');
  assert.equal(rec.route, 'autonomous', 'low uncertainty routes autonomous');

  // 2) 升级：高冲突 + 低置信 + 低连贯性，超过阈值。
  session.append('hetmed/eval/observation', {
    confidences: [0.3],
    conflictScores: [0.8, 0.9],
    stepSimilarities: [0.1, 0.2],
  });
  snap = service.snapshot();
  assert.equal(snap.counts.total, before + 2, 'second observation recorded');
  rec = snap.records[snap.records.length - 1];
  assert.equal(rec.route, 'escalate', 'high uncertainty routes escalate');
  assert.ok(rec.uncertainty > theta0, 'escalating uncertainty exceeds threshold');

  // 3) 待复核升级记录上的反馈必须下调阈值并前移计数。
  session.append('hetmed/eval/review', { modified: 1 });
  snap = service.snapshot();
  assert.equal(snap.counts.reviews, 1, 'review recorded');
  assert.equal(snap.counts.modifications, 1, 'modification recorded');
  assert.ok(Math.abs(service.threshold - (theta0 - 0.001)) < 1e-9, 'threshold decreased by one step');

  // 4) 没有待复核升级记录时，review 不得改变阈值（论文 Eq.12 的升级前提）。
  const thetaAfterStep = service.threshold;
  session.append('hetmed/eval/review', { modified: 1 });
  snap = service.snapshot();
  assert.equal(snap.counts.reviews, 1, 'review without pending escalation is ignored');
  assert.equal(service.threshold, thetaAfterStep, 'threshold unchanged without pending escalation');

  // 5) 非法 modified 值不得改变状态。
  session.append('hetmed/eval/observation', {
    confidences: [0.25],
    conflictScores: [0.7, 0.85],
    stepSimilarities: [0.15, 0.25],
  });
  const pendingTotal = service.snapshot().counts.total;
  session.append('hetmed/eval/review', { modified: 3 });
  snap = service.snapshot();
  assert.equal(snap.counts.reviews, 1, 'invalid modified ignored');
  assert.equal(snap.counts.total, pendingTotal, 'invalid modified does not add records');
  assert.equal(service.threshold, thetaAfterStep, 'invalid modified does not move threshold');

  // 6) 接受（modified=0）回补一个 step。
  session.append('hetmed/eval/review', { modified: 0 });
  snap = service.snapshot();
  assert.equal(snap.counts.reviews, 2, 'acceptance review recorded');
  assert.ok(Math.abs(service.threshold - theta0) < 1e-9, 'acceptance raises threshold by one step');

  // 7) 未知记录与无关事件都不破坏状态。
  assert.throws(() => service.applyReview('missing-id', 0), 'unknown record rejected');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('hetmed/eval/unrelated', { modified: 1 });
  snap = service.snapshot();
  assert.equal(snap.counts.total, pendingTotal, 'unrelated events do not create records');
  assert.equal(snap.counts.reviews, 2, 'unrelated events do not add reviews');

  // 8) 无可用分量的观测仍被记录，但升级。
  session.append('hetmed/eval/observation', { confidences: [], conflictScores: [], stepSimilarities: [] });
  snap = service.snapshot();
  rec = snap.records[snap.records.length - 1];
  assert.equal(rec.uncertainty, null, 'empty components yield null uncertainty');
  assert.equal(rec.route, 'escalate', 'null uncertainty escalates');

  // 9) AIR 计算在服务上可用。
  assert.ok(Math.abs(service.air(0.9, 0.6) - 1.5) < 1e-12, 'AIR computed');
  assert.equal(service.air(0.9, 0), null, 'AIR undefined for zero denominator');
}
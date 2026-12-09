// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  normalizeTrainingSamples,
  fitLogisticRegression,
  predictProbability,
  cohenKappa,
  filterByThreshold,
  evaluateFilter,
  selectThreshold,
} from './index.mjs';

/* ------------------------------------------------------------------ */
/* 单元测试：纯逻辑                                                    */
/* ------------------------------------------------------------------ */

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('apply registers the aligned filter service and returns it', () => {
  const provided = new Map();
  const listeners = [];
  const ctx = {
    provide(serviceName, service) {
      provided.set(serviceName, service);
    },
    on(eventName, listener) {
      listeners.push({ eventName, listener });
    },
  };
  const service = apply(ctx);
  assert.equal(provided.get('dshMedEvalAlignedFilterService'), service);
  assert.ok(listeners.some((l) => l.eventName === 'session/event'));
  assert.equal(typeof service.train, 'function');
});

test('apply reads session event payload from event.data', () => {
  const provided = new Map();
  let listener = null;
  const ctx = {
    provide(serviceName, service) {
      provided.set(serviceName, service);
    },
    on(_eventName, fn) {
      listener = fn;
    },
  };
  const service = apply(ctx);
  assert.equal(typeof listener, 'function');
  listener({ id: 'session-1' }, { type: 'turn/start', seq: 0, time: 0, data: { turn: 42 } });
  listener({ id: 'session-1' }, { type: 'step/start', seq: 1, time: 0, data: { turn: 42, step: 3 } });
  listener({ id: 'session-1' }, { type: 'user/message', seq: 2, time: 0, data: {} });
  const observations = service.observations();
  assert.equal(observations.length, 2, 'only turn/step events are observed');
  assert.equal(observations[0].eventType, 'turn/start');
  assert.equal(observations[0].turn, 42);
  assert.equal(observations[0].step, null);
  assert.equal(observations[1].eventType, 'step/start');
  assert.equal(observations[1].turn, 42);
  assert.equal(observations[1].step, 3);
  assert.equal(observations[1].sessionId, 'session-1');
});

test('normalizeTrainingSamples rejects non-array', () => {
  assert.throws(() => normalizeTrainingSamples(null), TypeError);
  assert.throws(() => normalizeTrainingSamples({}), TypeError);
});

test('normalizeTrainingSamples rejects empty array', () => {
  assert.throws(() => normalizeTrainingSamples([]), RangeError);
});

test('normalizeTrainingSamples rejects non-finite score', () => {
  assert.throws(() => normalizeTrainingSamples([{ score: NaN, label: 1 }]), TypeError);
  assert.throws(() => normalizeTrainingSamples([{ score: Infinity, label: 1 }]), TypeError);
});

test('normalizeTrainingSamples rejects non-binary label', () => {
  assert.throws(() => normalizeTrainingSamples([{ score: 1, label: 2 }]), TypeError);
  assert.throws(() => normalizeTrainingSamples([{ score: 1, label: -1 }]), TypeError);
});

test('normalizeTrainingSamples returns copies', () => {
  const input = [{ score: 1, label: 1 }];
  const out = normalizeTrainingSamples(input);
  assert.notEqual(out, input);
  assert.deepEqual(out, input);
});

test('fitLogisticRegression recovers a separable monotone relationship', () => {
  // 构造明显单调数据：低分 -> 0，高分 -> 1
  const samples = [];
  for (let i = 0; i < 20; i += 1) {
    samples.push({ score: i, label: i >= 10 ? 1 : 0 });
  }
  const model = fitLogisticRegression(samples);
  assert.ok(model.slope > 0, `expected positive slope, got ${model.slope}`);
  const pLow = predictProbability(model, 0);
  const pHigh = predictProbability(model, 19);
  assert.ok(pLow < 0.5, `expected pLow < 0.5, got ${pLow}`);
  assert.ok(pHigh > 0.5, `expected pHigh > 0.5, got ${pHigh}`);
  assert.ok(pHigh > pLow);
});

test('fitLogisticRegression follows the label direction (symmetric scores)', () => {
  const positive = fitLogisticRegression([
    { score: -2, label: 0 },
    { score: -2, label: 0 },
    { score: 2, label: 1 },
    { score: 2, label: 1 },
  ]);
  assert.ok(positive.slope > 0, `expected positive slope, got ${positive.slope}`);
  const inverted = fitLogisticRegression([
    { score: -2, label: 1 },
    { score: -2, label: 1 },
    { score: 2, label: 0 },
    { score: 2, label: 0 },
  ]);
  assert.ok(inverted.slope < 0, `expected negative slope, got ${inverted.slope}`);
});

test('fitLogisticRegression handles all-positive labels as degenerate', () => {
  const samples = [
    { score: 1, label: 1 },
    { score: 2, label: 1 },
    { score: 3, label: 1 },
  ];
  const model = fitLogisticRegression(samples);
  assert.equal(model.degenerate, true);
  assert.equal(model.slope, 0);
  const p = predictProbability(model, 2);
  assert.ok(p > 0.99);
});

test('fitLogisticRegression handles all-negative labels as degenerate', () => {
  const samples = [
    { score: 1, label: 0 },
    { score: 2, label: 0 },
  ];
  const model = fitLogisticRegression(samples);
  assert.equal(model.degenerate, true);
  const p = predictProbability(model, 2);
  assert.ok(p < 0.01);
});

test('fitLogisticRegression rejects invalid options', () => {
  const samples = [{ score: 1, label: 1 }, { score: 2, label: 0 }];
  assert.throws(() => fitLogisticRegression(samples, { maxIterations: 0 }), RangeError);
  assert.throws(() => fitLogisticRegression(samples, { tolerance: 0 }), RangeError);
});

test('predictProbability rejects invalid model', () => {
  assert.throws(() => predictProbability(null, 1), TypeError);
  assert.throws(() => predictProbability({ intercept: NaN, slope: 1 }, 1), TypeError);
  assert.throws(() => predictProbability({ intercept: 0, slope: 1 }, NaN), TypeError);
});

test('cohenKappa perfect agreement is 1', () => {
  assert.equal(cohenKappa([1, 0, 1, 0], [1, 0, 1, 0]), 1);
});

test('cohenKappa complete disagreement is negative', () => {
  const k = cohenKappa([1, 1, 0, 0], [0, 0, 1, 1]);
  assert.ok(k < 0, `expected negative kappa, got ${k}`);
});

test('cohenKappa known value', () => {
  // 手工计算：a=[1,1,0,0,1], b=[1,0,0,1,1]
  // n11=2, n00=1, n10=1, n01=1, n=5
  // po=3/5=0.6, pa1=3/5=0.6, pb1=3/5=0.6, pe=0.36+0.16=0.52
  // kappa=(0.6-0.52)/(1-0.52)=0.08/0.48=1/6
  const k = cohenKappa([1, 1, 0, 0, 1], [1, 0, 0, 1, 1]);
  assert.ok(Math.abs(k - 1 / 6) < 1e-12, `expected 1/6, got ${k}`);
});

test('cohenKappa treats equally degenerate raters as perfect agreement', () => {
  assert.equal(cohenKappa([1, 1, 1], [1, 1, 1]), 1);
});

test('cohenKappa rejects mismatched lengths', () => {
  assert.throws(() => cohenKappa([1], [1, 0]), RangeError);
});

test('cohenKappa rejects empty arrays', () => {
  assert.throws(() => cohenKappa([], []), RangeError);
});

test('cohenKappa rejects non-binary values', () => {
  assert.throws(() => cohenKappa([2], [1]), TypeError);
});

test('filterByThreshold splits candidates by probability', () => {
  const model = { intercept: 0, slope: 1 };
  const candidates = [{ id: 'a', score: -10 }, { id: 'b', score: 10 }];
  const { kept, dropped } = filterByThreshold(candidates, model, 0.5);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, 'b');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].id, 'a');
});

test('filterByThreshold rejects out-of-range threshold', () => {
  const model = { intercept: 0, slope: 1 };
  assert.throws(() => filterByThreshold([], model, -0.1), RangeError);
  assert.throws(() => filterByThreshold([], model, 1.1), RangeError);
});

test('evaluateFilter computes reduction and retention', () => {
  const model = { intercept: 0, slope: 1 };
  const items = [
    { score: 10, label: 1 },
    { score: 10, label: 1 },
    { score: -10, label: 0 },
    { score: -10, label: 0 },
  ];
  const ev = evaluateFilter(items, model, 0.5);
  assert.equal(ev.total, 4);
  assert.equal(ev.keptTotal, 2);
  assert.equal(ev.droppedTotal, 2);
  assert.equal(ev.reductionRate, 0.5);
  assert.equal(ev.totalUseful, 2);
  assert.equal(ev.keptUseful, 2);
  assert.equal(ev.usefulRetentionRate, 1);
});

test('evaluateFilter returns null retention when no useful items', () => {
  const model = { intercept: 0, slope: 1 };
  const items = [{ score: 1, label: 0 }, { score: 2, label: 0 }];
  const ev = evaluateFilter(items, model, 0.5);
  assert.equal(ev.usefulRetentionRate, null);
});

test('selectThreshold respects minimum retention', () => {
  const model = { intercept: 0, slope: 1 };
  const items = [
    { score: 10, label: 1 },
    { score: 10, label: 1 },
    { score: -10, label: 0 },
    { score: -10, label: 0 },
  ];
  const best = selectThreshold(items, model, { minRetention: 1, step: 0.05 });
  assert.ok(best !== null);
  assert.ok(best.evaluation.usefulRetentionRate >= 1 - 1e-12);
  assert.ok(best.threshold >= 0 && best.threshold <= 1);
});

test('selectThreshold falls back to the conservative threshold 0 under a strict retention constraint', () => {
  const model = { intercept: 0, slope: 1 };
  // 有用项分数极低：除阈值 0（保留全部）外任何阈值都会丢弃它，因此最大削减率只能是 0。
  const items = [
    { score: -100, label: 1 },
    { score: 100, label: 0 },
  ];
  const best = selectThreshold(items, model, { minRetention: 1, step: 0.1 });
  assert.ok(best !== null);
  assert.equal(best.threshold, 0);
  assert.equal(best.evaluation.reductionRate, 0);
  assert.equal(best.evaluation.usefulRetentionRate, 1);
});

test('selectThreshold returns null when no retention can be computed', () => {
  const model = { intercept: 0, slope: 1 };
  // 没有任何专家标注为有用的候选时，保留率无法计算，网格扫描全部跳过。
  const items = [
    { score: -100, label: 0 },
    { score: 100, label: 0 },
  ];
  const best = selectThreshold(items, model, { minRetention: 1, step: 0.1 });
  assert.equal(best, null);
});

/* ------------------------------------------------------------------ */
/* 真实 DSH Profile 运行时检查                                         */
/* ------------------------------------------------------------------ */

function serviceOf(ctx) {
  // 已注册服务通过 ctx.reflect.get 读取；保留 ctx.get 仅作旧版宿主回退。
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    return ctx.reflect.get('dshMedEvalAlignedFilterService');
  }
  if (ctx && typeof ctx.get === 'function') {
    return ctx.get('dshMedEvalAlignedFilterService');
  }
  return undefined;
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  // 宿主自检只传 (ctx, assert)；独立检查会额外传入 {entryId, role}。
  if (meta.role !== undefined) assert.equal(meta.role, 'evaluationFeedback');

  // 1. 服务必须由 apply 提供，且可读取。
  const service = serviceOf(ctx);
  assert.ok(service, 'evaluation service must be provided');

  // 2. 未训练时调用 filter 必须拒绝。
  assert.throws(() => service.filter([{ score: 1 }]), /not trained/);

  // 3. 训练一个可分离模型并设置阈值。
  const samples = [];
  for (let i = 0; i < 10; i += 1) {
    samples.push({ score: i, label: i >= 5 ? 1 : 0 });
  }
  const model = service.train(samples);
  assert.ok(model.slope > 0, 'trained slope must be positive');
  assert.equal(service.snapshot().trainingSampleCount, 10);

  // 4. 只有模型没有阈值时仍必须拒绝推理。
  assert.throws(() => service.filter([{ score: 1 }]), /threshold is not set/);

  service.setThreshold(0.5);

  // 5. 过滤行为与默认（不过滤）不同：低分被丢弃。
  const { kept, dropped } = service.filter([
    { id: 'low', score: 0 },
    { id: 'high', score: 9 },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, 'high');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].id, 'low');

  // 6. 阈值是真实决策输入：阈值 0 保留全部候选。
  service.setThreshold(0);
  assert.equal(service.filter([{ id: 'low', score: 0 }, { id: 'high', score: 9 }]).kept.length, 2);
  service.setThreshold(0.5);

  // 7. 评估结果可读。
  const ev = service.evaluate([
    { score: 9, label: 1 },
    { score: 0, label: 0 },
  ]);
  assert.equal(ev.total, 2);
  assert.equal(ev.keptUseful, 1);
  assert.equal(ev.usefulRetentionRate, 1);
  assert.equal(service.snapshot().lastEvaluation.keptTotal, 1);

  // 8. kappa 可计算。
  const k = service.kappa([1, 0, 1], [1, 0, 0]);
  assert.ok(Number.isFinite(k));

  // 9. 真实 session 事件被观察：创建原生 session 并追加事件，turn/step 来自事件载荷。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  // 等待事件派发（原生 session 同步或微任务派发，给一个微任务轮次）。
  await Promise.resolve();

  const snapshot = service.snapshot();
  assert.ok(snapshot.observationCount >= 3, `expected at least 3 observations, got ${snapshot.observationCount}`);
  const obs = service.observations();
  assert.ok(obs.some((o) => o.eventType === 'step/start' && o.turn === 0 && o.step === 0));
  assert.ok(obs.some((o) => o.eventType === 'step/end' && o.turn === 0 && o.step === 0));

  // 10. 非法输入路径：阈值越界必须拒绝。
  assert.throws(() => service.setThreshold(1.5), RangeError);
  assert.throws(() => service.train([]), RangeError);
  assert.throws(() => service.kappa([1], [1, 0]), RangeError);
}
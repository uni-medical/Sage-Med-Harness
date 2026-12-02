// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  scoreToLabel,
  isValidScore,
  validityRate,
  precisionRecallF1,
  cohensKappa,
  qaAccuracy,
  pairedBootstrap,
  selfConfirmationRisk,
  buildEvaluationReport,
  collectFromEvents,
  evaluationEnvelopeOfEvent,
} from './index.mjs';

test('name and inject are declared', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('scoreToLabel maps four levels', () => {
  assert.equal(scoreToLabel(3.0), 'Correct');
  assert.equal(scoreToLabel(2.0), 'Likely Correct');
  assert.equal(scoreToLabel(1.0), 'Likely Incorrect');
  assert.equal(scoreToLabel(0.0), 'Incorrect');
});

test('scoreToLabel rejects illegal scores', () => {
  assert.throws(() => scoreToLabel(2.5), RangeError);
  assert.throws(() => scoreToLabel('3'), TypeError);
  assert.throws(() => scoreToLabel(NaN), TypeError);
});

test('isValidScore uses >= 2.0 threshold', () => {
  assert.equal(isValidScore(3.0), true);
  assert.equal(isValidScore(2.0), true);
  assert.equal(isValidScore(1.0), false);
  assert.equal(isValidScore(0.0), false);
  assert.throws(() => isValidScore(1.5), RangeError);
});

test('validityRate computes rate and handles empty', () => {
  const r = validityRate([3.0, 2.0, 1.0, 0.0]);
  assert.deepEqual(r, { total: 4, valid: 2, rate: 0.5 });
  assert.deepEqual(validityRate([]), { total: 0, valid: 0, rate: null });
  assert.deepEqual(validityRate([{ id: 'a', score: 3.0 }]), { total: 1, valid: 1, rate: 1 });
  assert.throws(() => validityRate('x'), TypeError);
  assert.throws(() => validityRate([2.5]), RangeError);
});

test('precisionRecallF1 computes TP/FP/FN/TN', () => {
  const pairs = [
    { id: '1', predicted: 3.0, reference: 3.0 },
    { id: '2', predicted: 2.0, reference: 1.0 },
    { id: '3', predicted: 1.0, reference: 3.0 },
    { id: '4', predicted: 0.0, reference: 0.0 },
  ];
  const r = precisionRecallF1(pairs);
  assert.equal(r.tp, 1);
  assert.equal(r.fp, 1);
  assert.equal(r.fn, 1);
  assert.equal(r.tn, 1);
  assert.equal(r.precision, 0.5);
  assert.equal(r.recall, 0.5);
  assert.equal(r.f1, 0.5);
  assert.equal(r.n, 4);
});

test('precisionRecallF1 handles degenerate denominators', () => {
  const r = precisionRecallF1([{ id: 'a', predicted: 0.0, reference: 0.0 }]);
  assert.equal(r.precision, null);
  assert.equal(r.recall, null);
  assert.equal(r.f1, null);
  assert.throws(() => precisionRecallF1([{ id: 'a', predicted: 3.0, reference: 3.0 }, { id: 'a', predicted: 3.0, reference: 3.0 }]), /duplicate/);
  assert.throws(() => precisionRecallF1([{ id: '', predicted: 3.0, reference: 3.0 }]), TypeError);
});

test('cohensKappa computes agreement', () => {
  const a = [3.0, 3.0, 2.0, 1.0, 0.0];
  const b = [3.0, 2.0, 2.0, 1.0, 0.0];
  const r = cohensKappa(a, b);
  assert.equal(r.n, 5);
  assert.equal(r.p0, 0.8);
  assert.ok(r.kappa > 0.6 && r.kappa < 0.8);
});

test('cohensKappa handles perfect agreement and empty', () => {
  const r = cohensKappa([3.0, 2.0], [3.0, 2.0]);
  assert.equal(r.kappa, 1);
  assert.deepEqual(cohensKappa([], []), { kappa: null, p0: null, pe: null, n: 0 });
  assert.throws(() => cohensKappa([3.0], [3.0, 2.0]), RangeError);
  assert.throws(() => cohensKappa([3.0], [2.5]), RangeError);
});

test('qaAccuracy computes accuracy', () => {
  assert.deepEqual(qaAccuracy([true, false, true, true]), { total: 4, correct: 3, accuracy: 0.75 });
  assert.deepEqual(qaAccuracy([]), { total: 0, correct: 0, accuracy: null });
  assert.throws(() => qaAccuracy([1]), TypeError);
});

test('pairedBootstrap is deterministic and detects clear difference', () => {
  const a = new Array(100).fill(true);
  const b = new Array(100).fill(false);
  const r1 = pairedBootstrap(a, b, { iterations: 500, seed: 7 });
  const r2 = pairedBootstrap(a, b, { iterations: 500, seed: 7 });
  assert.deepEqual(r1, r2);
  assert.equal(r1.observedDiff, 1);
  assert.equal(r1.significant, true);
  assert.ok(r1.pValue < 0.05);
});

test('pairedBootstrap significance agrees with the confidence interval', () => {
  const n = 40;
  const allRight = new Array(n).fill(true);
  const allWrong = new Array(n).fill(false);
  const strong = pairedBootstrap(allRight, allWrong, { iterations: 5000, seed: 11 });
  assert.equal(strong.observedDiff, 1);
  assert.equal(strong.ciLow, 1);
  assert.equal(strong.ciHigh, 1);
  assert.equal(strong.significant, true, 'a CI that excludes 0 must be significant');
  assert.ok(strong.pValue > 0 && strong.pValue < 0.05, `unexpected p=${strong.pValue}`);

  const nullEffect = pairedBootstrap(allRight, allRight.slice(), { iterations: 500, seed: 11 });
  assert.equal(nullEffect.observedDiff, 0);
  assert.equal(nullEffect.pValue, 1, 'no difference must produce p=1');
  assert.equal(nullEffect.significant, false);
});

test('pairedBootstrap reports non-significance for identical systems', () => {
  const a = [true, false, true, false, true, false];
  const r = pairedBootstrap(a, a.slice(), { iterations: 300, seed: 11 });
  assert.equal(r.observedDiff, 0);
  assert.equal(r.significant, false);
  assert.equal(r.pValue, 1);
});

test('pairedBootstrap rejects illegal input', () => {
  assert.throws(() => pairedBootstrap([], []), RangeError);
  assert.throws(() => pairedBootstrap([true], [true, false]), RangeError);
  assert.throws(() => pairedBootstrap([1], [true]), TypeError);
  assert.throws(() => pairedBootstrap([true], [true], { iterations: 0 }), RangeError);
  assert.throws(() => pairedBootstrap([true], [true], { alpha: 1 }), RangeError);
});

test('selfConfirmationRisk flags shared evaluator', () => {
  const r = selfConfirmationRisk('Qwen2.5-32B-Instruct', ['GPT-4.1', 'DeepSeek-v3']);
  assert.equal(r.atRisk, false);
  const r2 = selfConfirmationRisk('Qwen2.5-32B-Instruct', ['qwen2.5-32b-instruct']);
  assert.equal(r2.atRisk, true);
  assert.equal(r2.sharedEvaluators.length, 1);
  assert.throws(() => selfConfirmationRisk('', ['x']), TypeError);
  assert.throws(() => selfConfirmationRisk('x', []), TypeError);
});

test('buildEvaluationReport combines layers', () => {
  const report = buildEvaluationReport({
    ratings: [3.0, 2.0, 1.0],
    pairs: [{ id: 'a', predicted: 3.0, reference: 3.0 }],
    raterA: [3.0, 2.0],
    raterB: [3.0, 2.0],
    qaOutcomes: [true, false],
    builderModel: 'Qwen2.5-32B-Instruct',
    evaluatorModels: ['GPT-4.1'],
  });
  assert.equal(report.validity.rate, 2 / 3);
  assert.equal(report.agreementWithReference.f1, 1);
  assert.equal(report.interRater.kappa, 1);
  assert.equal(report.downstreamQA.accuracy, 0.5);
  assert.equal(report.selfConfirmation.atRisk, false);
});

test('collectFromEvents filters by type', () => {
  const events = [
    { type: 'medkgent/eval', payload: { ratings: [3.0] } },
    { type: 'other', payload: { ratings: [0.0] } },
    { type: 'medkgent/eval', payload: { qaOutcomes: [true] } },
  ];
  const c = collectFromEvents(events);
  assert.deepEqual(c.ratings, [3.0]);
  assert.deepEqual(c.qaOutcomes, [true]);
  assert.throws(() => collectFromEvents('x'), TypeError);
});

test('apply registers service and records events', () => {
  const provided = {};
  const handlers = {};
  const fakeCtx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers[evt] = fn; },
  };
  const svc = apply(fakeCtx, { maxEvents: 2 });
  assert.ok(provided.medkgentEval);
  assert.equal(typeof handlers['session/event'], 'function');
  svc.record({ ratings: [3.0] });
  svc.record({ ratings: [2.0] });
  svc.record({ ratings: [1.0] });
  assert.equal(svc.stats().events, 2);
  const report = svc.report();
  assert.equal(report.validity.total, 2);
  assert.equal(svc.stats().reportCount, 1);
  assert.throws(() => svc.record(null), TypeError);
});

test('record returns a monotonically increasing cursor even when the buffer is capped', () => {
  const provided = {};
  const fakeCtx = { provide(k, v) { provided[k] = v; }, on() {} };
  const svc = apply(fakeCtx, { maxEvents: 1 });
  const first = svc.record({ ratings: [3.0] });
  const second = svc.record({ ratings: [2.0] });
  const third = svc.record({ ratings: [1.0] });
  assert.ok(second > first);
  assert.ok(third > second);
  assert.equal(svc.stats().events, 1, 'the buffer stays capped');
  assert.equal(svc.stats().cursor, third, 'the cursor keeps counting past the cap');
});

test('apply reuses an already registered service instead of providing twice', () => {
  const provided = {};
  const handlers = [];
  const ctx = {
    reflect: { get: (key) => provided[key] },
    provide(key, value) {
      if (provided[key]) throw new Error(`service "${key}" has been registered`);
      provided[key] = value;
    },
    on(evt, fn) { handlers.push([evt, fn]); },
  };
  const first = apply(ctx);
  assert.equal(typeof first.record, 'function');
  const second = apply(ctx);
  assert.equal(second, first, 're-entrant apply must return the installed service');
  assert.equal(handlers.length, 1, 're-entrant apply must not double-subscribe');
});

test('session/event observation counts real host events and ingests evaluation envelopes', () => {
  const provided = {};
  const handlers = [];
  const ctx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers.push([evt, fn]); },
  };
  const svc = apply(ctx);
  const onSessionEvent = handlers[0][1];
  const session = { id: 'session-probe' };

  // 普通真实会话流量：被观察计数，但不是评估载荷。
  onSessionEvent(session, {
    type: 'user/message',
    data: { id: 'm1', role: 'user', content: [{ type: 'text', text: '提交本批次抽取结果。' }] },
  });
  onSessionEvent(session, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: '收到。' }] } },
  });
  onSessionEvent(session, { type: 'step/start', data: { turn: 0, step: 0 } });

  const observed = svc.stats();
  assert.equal(observed.observedEvents, 3);
  assert.equal(observed.eventTypes['user/message'], 1);
  assert.equal(observed.eventTypes['assistant/message'], 1);
  assert.equal(observed.eventTypes['step/start'], 1);
  assert.equal(observed.sessions, 1);
  assert.equal(observed.ingested, 0, 'plain chat traffic must not be read as evaluation data');
  assert.equal(svc.report().validity.total, 0);

  // 真实消息正文里的评估信封：被登记并进入报告聚合。
  onSessionEvent(session, {
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ratings: [3.0, 2.0, 1.0, 0.0],
              pairs: [
                { id: 't1', predicted: 3.0, reference: 3.0 },
                { id: 't2', predicted: 2.0, reference: 1.0 },
              ],
            }),
          },
        ],
      },
    },
  });
  assert.equal(svc.stats().ingested, 1);
  assert.equal(svc.stats().observedEvents, 4);
  const report = svc.report();
  assert.equal(report.validity.total, 4);
  assert.equal(report.validity.valid, 2);
  assert.equal(report.agreementWithReference.tp, 1);
  assert.equal(report.agreementWithReference.fp, 1);

  // 非法评估载荷被拒绝，不污染报告。
  onSessionEvent(session, {
    type: 'user/message',
    data: { content: [{ type: 'text', text: JSON.stringify({ ratings: [2.5] }) }] },
  });
  assert.equal(svc.stats().rejectedEvents, 1);
  assert.equal(svc.report().validity.total, 4);
});

test('evaluationEnvelopeOfEvent reads real event payloads only', () => {
  assert.equal(evaluationEnvelopeOfEvent({ type: 'turn/start', data: { turn: 0 } }), null);
  assert.deepEqual(
    evaluationEnvelopeOfEvent({
      type: 'user/message',
      data: { content: [{ type: 'text', text: '{"qaOutcomes":[true,false,true]}' }] },
    }),
    { qaOutcomes: [true, false, true] },
  );
  assert.deepEqual(
    evaluationEnvelopeOfEvent({
      type: 'plugin:medkgent/eval',
      data: { payload: { ratings: [3.0, 2.0], builderModel: 'Qwen2.5-32B-Instruct', evaluatorModels: ['GPT-4.1'] } },
    }),
    { ratings: [3.0, 2.0], builderModel: 'Qwen2.5-32B-Instruct', evaluatorModels: ['GPT-4.1'] },
  );
  assert.equal(evaluationEnvelopeOfEvent(null), null);
});

/* ------------------------------------------------------------------ *
 * runtimeCheck：在真实 DSH Profile 内运行。
 * 使用宿主已经安装的实例（不再次 apply 同一插件），只做行为断言。
 * ------------------------------------------------------------------ */

function installedService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.reflect?.get === 'function') {
    const found = ctx.reflect.get('medkgentEval');
    if (found && typeof found === 'object') return found;
  }
  try {
    const direct = ctx.medkgentEval;
    return direct && typeof direct === 'object' ? direct : undefined;
  } catch {
    // 未在 inject 中声明时宿主会拒绝属性访问，此时视为未安装。
    return undefined;
  }
}

function observedCount(stats) {
  return stats && Number.isInteger(stats.observedEvents) ? stats.observedEvents : undefined;
}

export async function runtimeCheck(ctx, assert, options = {}) {
  const { role } = options || {};
  if (role !== undefined) {
    assert.equal(role, 'evaluationFeedback', 'role must be the paper evaluation-feedback extension');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH ctx');

  const service = installedService(ctx);
  assert.ok(service, 'medkgentEval must be registered by the installed plugin');
  for (const method of ['record', 'report', 'evaluate', 'stats', 'lastReport']) {
    assert.equal(typeof service[method], 'function', `medkgentEval.${method} must be callable`);
  }

  // 已安装 Profile 上再次 apply 必须复用已注册实例，而不是重复 provide。
  const reapplied = apply(ctx, { maxEvents: 100 });
  assert.equal(reapplied, service, 'apply must reuse the installed service on a real Profile');

  // 四档量表与 validity rate。
  const validity = service.evaluate({ ratings: [3.0, 2.0, 1.0, 0.0] }).validity;
  assert.equal(validity.total, 4);
  assert.equal(validity.valid, 2);
  assert.equal(validity.rate, 0.5);
  assert.throws(() => service.evaluate({ ratings: [2.5] }), RangeError);

  // 金标准对比与退化分母。
  const agreement = service.evaluate({
    pairs: [
      { id: 't1', predicted: 3.0, reference: 3.0 },
      { id: 't2', predicted: 2.0, reference: 1.0 },
      { id: 't3', predicted: 1.0, reference: 3.0 },
    ],
  }).agreementWithReference;
  assert.equal(agreement.tp, 1);
  assert.equal(agreement.fp, 1);
  assert.equal(agreement.fn, 1);
  assert.equal(agreement.precision, 0.5);
  assert.equal(agreement.recall, 0.5);
  assert.equal(agreement.f1, 0.5);
  const degenerate = service.evaluate({
    pairs: [{ id: 'n1', predicted: 0.0, reference: 0.0 }],
  }).agreementWithReference;
  assert.equal(degenerate.precision, null);
  assert.equal(degenerate.recall, null);

  // Cohen's kappa 独立验算。
  const kappa = service.evaluate({
    raterA: [3.0, 3.0, 2.0, 1.0, 0.0],
    raterB: [3.0, 2.0, 2.0, 1.0, 0.0],
  }).interRater;
  assert.equal(kappa.n, 5);
  assert.equal(kappa.p0, 0.8);
  assert.ok(Math.abs(kappa.pe - 0.24) < 1e-12);
  assert.ok(Math.abs(kappa.kappa - 0.56 / 0.76) < 1e-12);

  // 下游 QA 与配对 bootstrap：真实提升必须显著，无差异不显著，同 seed 可复现。
  const qa = service.evaluate({ qaOutcomes: [true, false, true, true] }).downstreamQA;
  assert.equal(qa.total, 4);
  assert.equal(qa.correct, 3);
  const allRight = new Array(40).fill(true);
  const allWrong = new Array(40).fill(false);
  const strong = service.evaluate({
    qaComparison: { a: allRight, b: allWrong, options: { iterations: 1000, seed: 11 } },
  }).downstreamComparison;
  assert.equal(strong.significant, true);
  assert.ok(strong.pValue < 0.05);
  assert.equal(strong.ciLow, 1);
  const strongAgain = service.evaluate({
    qaComparison: { a: allRight, b: allWrong, options: { iterations: 1000, seed: 11 } },
  }).downstreamComparison;
  assert.deepEqual(strongAgain, strong);
  const nullEffect = service.evaluate({
    qaComparison: { a: allRight, b: allRight, options: { iterations: 500, seed: 11 } },
  }).downstreamComparison;
  assert.equal(nullEffect.significant, false);

  // 自确认风险。
  const risky = service.evaluate({
    builderModel: 'Qwen2.5-32B-Instruct',
    evaluatorModels: ['GPT-4.1', 'Qwen2.5-32B-Instruct'],
  }).selfConfirmation;
  assert.equal(risky.atRisk, true);
  assert.deepEqual(risky.sharedEvaluators, ['Qwen2.5-32B-Instruct']);

  // record -> report 聚合与 lastReport。
  const firstSeq = service.record({ ratings: [3.0] });
  const secondSeq = service.record({ ratings: [2.0] });
  assert.ok(secondSeq > firstSeq, 'record cursor must increase');
  const report = service.report();
  assert.ok(report.validity.total >= 2, 'report must aggregate recorded ratings');
  assert.deepEqual(service.lastReport(), report);
  assert.throws(() => service.record(null), TypeError);

  // 真实 session/event：宿主 Session 发布真实事件，服务必须观察并计数。
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');
  const beforeEvents = observedCount(service.stats());
  assert.equal(typeof beforeEvents, 'number', 'stats() must expose a numeric observed-event count');
  const beforeValidity = service.report().validity.total;

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.header, 'a real session must be created');
  session.append('step/start', { turn: 0, step: 0 });
  session.append(
    'user/message',
    {
      id: 'msg-medkgent-probe-1',
      role: 'user',
      content: [{ type: 'text', text: '提交本批次抽取三元组与参考标注。' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  );
  session.append(
    'user/message',
    {
      id: 'msg-medkgent-probe-2',
      role: 'user',
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ratings: [3.0, 2.0, 1.0, 0.0],
            pairs: [{ id: 'probe-1', predicted: 3.0, reference: 3.0 }],
          }),
        },
      ],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  );
  session.append('step/end', { turn: 0, step: 0 });

  await new Promise((resolve) => setTimeout(resolve, 30));

  const stats = service.stats();
  const afterEvents = observedCount(stats);
  assert.ok(
    afterEvents >= beforeEvents + 4,
    `real session events must be observed (before=${beforeEvents}, after=${afterEvents})`,
  );
  assert.ok((stats.eventTypes['user/message'] || 0) >= 2, 'user/message must be counted');
  assert.ok(stats.ingested >= 1, 'the evaluation envelope must be ingested from the real event');
  const afterValidity = service.report().validity.total;
  assert.equal(afterValidity - beforeValidity, 4, 'the real-event envelope must enter report aggregation');
}
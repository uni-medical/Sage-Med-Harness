// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeConstraints,
  normalizeMetricRecord,
  extractMetrics,
  extractMetricsFromText,
  extractEventMetrics,
  evaluateMetrics,
  reviewReport,
  buildFeedbackReport,
  createIterationTracker,
  createUserMessage,
  DEFAULT_CONSTRAINTS,
} from './index.mjs';

const CONSTRAINTS = [
  { id: 'lungs-v20', metric: 'V20Gy', structure: 'Lungs', operator: '<=', threshold: 37, unit: '%', suggestion: 'reduce lung V20Gy' },
  { id: 'cord-dmax', metric: 'D0.03cc', structure: 'Spinal Cord', operator: '<=', threshold: 4500, unit: 'cGy', suggestion: 'reduce cord max dose' },
  { id: 'ptv-d95', metric: 'D95%', structure: 'PTV', operator: '>=', threshold: 60, unit: 'Gy', suggestion: 'improve PTV coverage' },
];

const PASS_RECORDS = [
  { metric: 'V20Gy', structure: 'Lungs', value: 30 },
  { metric: 'D0.03cc', structure: 'Spinal Cord', value: 4000 },
  { metric: 'D95%', structure: 'PTV', value: 60 },
];

function metricsText(records) {
  return `本轮计划 DVH 指标：${JSON.stringify({ metrics: records })}`;
}

function settle(ms = 60) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('module exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('default constraint table is non-empty and contract valid', () => {
  const table = normalizeConstraints(DEFAULT_CONSTRAINTS);
  assert.ok(table.length > 0, 'default constraint table must not be empty');
  const ids = new Set();
  for (const c of table) {
    assert.equal(typeof c.id, 'string');
    assert.ok(!ids.has(c.id), `duplicate default constraint id ${c.id}`);
    ids.add(c.id);
    assert.equal(typeof c.metric, 'string');
    assert.ok(['<=', '>=', '<', '>', '=='].includes(c.operator));
    assert.ok(Number.isFinite(c.threshold));
    assert.equal(typeof c.suggestion, 'string');
    assert.ok(c.suggestion.trim() !== '', `constraint ${c.id} must carry a suggestion`);
  }
});

test('normalizeConstraints accepts valid table', () => {
  const out = normalizeConstraints(CONSTRAINTS);
  assert.equal(out.length, 3);
  assert.equal(out[0].id, 'lungs-v20');
  assert.equal(out[0].operator, '<=');
});

test('normalizeConstraints rejects non-array', () => {
  assert.throws(() => normalizeConstraints(null), TypeError);
  assert.throws(() => normalizeConstraints({}), TypeError);
});

test('normalizeConstraints rejects bad operator and duplicate id', () => {
  assert.throws(() => normalizeConstraints([{ id: 'a', metric: 'm', operator: '!=', threshold: 1 }]), TypeError);
  assert.throws(() => normalizeConstraints([
    { id: 'a', metric: 'm', operator: '<=', threshold: 1 },
    { id: 'a', metric: 'n', operator: '<=', threshold: 2 },
  ]), TypeError);
});

test('normalizeConstraints rejects non-finite threshold', () => {
  assert.throws(() => normalizeConstraints([{ id: 'a', metric: 'm', operator: '<=', threshold: NaN }]), TypeError);
  assert.throws(() => normalizeConstraints([{ id: 'a', metric: 'm', operator: '<=', threshold: Infinity }]), TypeError);
});

test('normalizeMetricRecord rejects invalid input', () => {
  assert.throws(() => normalizeMetricRecord(null), TypeError);
  assert.throws(() => normalizeMetricRecord({ metric: '', value: 1 }), TypeError);
  assert.throws(() => normalizeMetricRecord({ metric: 'm', value: 'x' }), TypeError);
});

test('extractMetrics handles array and single forms', () => {
  const a = extractMetrics({ metrics: [{ metric: 'V20Gy', value: 30, structure: 'Lungs' }] });
  assert.equal(a.length, 1);
  assert.equal(a[0].value, 30);
  const b = extractMetrics({ metric: 'D95%', value: 60, structure: 'PTV' });
  assert.equal(b.length, 1);
  assert.equal(b[0].metric, 'D95%');
  assert.deepEqual(extractMetrics(null), []);
  assert.deepEqual(extractMetrics({}), []);
});

test('extractMetricsFromText parses metrics JSON embedded in model text', () => {
  const text = metricsText([
    { metric: 'V20Gy', structure: 'Lungs', value: 40, unit: '%' },
    { metric: 'D95%', structure: 'PTV', value: 58, unit: '%Rx' },
  ]);
  const out = extractMetricsFromText(text);
  assert.equal(out.rejected, 0);
  assert.equal(out.metrics.length, 2);
  assert.equal(out.metrics[0].metric, 'V20Gy');
  assert.equal(out.metrics[0].structure, 'Lungs');
  assert.equal(out.metrics[1].value, 58);
  assert.deepEqual(extractMetricsFromText('no metrics here').metrics, []);
  assert.deepEqual(extractMetricsFromText('{"other":1}').metrics, []);
});

test('extractMetricsFromText counts malformed records instead of throwing', () => {
  const text = '{"metrics":[{"metric":"V20Gy","value":"bad"},{"metric":"D95%","structure":"PTV","value":60}]}';
  const out = extractMetricsFromText(text);
  assert.equal(out.metrics.length, 1);
  assert.equal(out.rejected, 1);
});

test('extractEventMetrics reads real user/message and assistant/message payloads', () => {
  const user = { type: 'user/message', data: createUserMessage(metricsText([{ metric: 'V20Gy', structure: 'Lungs', value: 30 }])) };
  const assistant = {
    type: 'assistant/message',
    data: { turn: 1, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: metricsText([{ metric: 'D95%', structure: 'PTV', value: 60 }]) }] } },
  };
  assert.equal(extractEventMetrics(user).metrics.length, 1);
  assert.equal(extractEventMetrics(assistant).metrics.length, 1);
  assert.deepEqual(extractEventMetrics({ type: 'turn/start', data: { turn: 1 } }).metrics, []);
  const runtimeContext = {
    type: 'user/message',
    data: { ...createUserMessage(metricsText([{ metric: 'V20Gy', structure: 'Lungs', value: 30 }])), source: { kind: 'runtime-context' } },
  };
  assert.deepEqual(extractEventMetrics(runtimeContext).metrics, []);
});

test('evaluateMetrics passes when all constraints satisfied', () => {
  const r = evaluateMetrics(CONSTRAINTS, PASS_RECORDS);
  assert.equal(r.passed, 3);
  assert.equal(r.failed, 0);
  assert.equal(r.missing, 0);
  assert.equal(r.allSatisfied, true);
});

test('evaluateMetrics flags failures and missing', () => {
  const records = [
    { metric: 'V20Gy', structure: 'Lungs', value: 40 },
    { metric: 'D95%', structure: 'PTV', value: 58 },
  ];
  const r = evaluateMetrics(CONSTRAINTS, records);
  assert.equal(r.failed, 2);
  assert.equal(r.missing, 1);
  assert.equal(r.passed, 0);
  assert.equal(r.allSatisfied, false);
  const cord = r.items.find((it) => it.constraintId === 'cord-dmax');
  assert.equal(cord.status, 'missing');
});

test('evaluateMetrics with empty constraints is not satisfied', () => {
  const r = evaluateMetrics([], PASS_RECORDS);
  assert.equal(r.items.length, 0);
  assert.equal(r.allSatisfied, false);
});

test('evaluateMetrics rejects malformed records', () => {
  assert.throws(() => evaluateMetrics(CONSTRAINTS, [{ metric: 'V20Gy', structure: 'Lungs', value: 'bad' }]), TypeError);
});

test('buildFeedbackReport terminates only when all constraints pass', () => {
  const ok = buildFeedbackReport(CONSTRAINTS, PASS_RECORDS, { iteration: 0 });
  assert.equal(ok.decision, 'terminate');
  assert.equal(ok.terminate, true);
  assert.equal(ok.evaluation.failed, 0);
  assert.deepEqual(ok.disputed, []);

  const bad = buildFeedbackReport(CONSTRAINTS, [
    { metric: 'V20Gy', structure: 'Lungs', value: 40 },
    { metric: 'D0.03cc', structure: 'Spinal Cord', value: 4000 },
    { metric: 'D95%', structure: 'PTV', value: 60 },
  ], { iteration: 1 });
  assert.equal(bad.decision, 'continue');
  assert.equal(bad.terminate, false);
  assert.equal(bad.evaluation.failed, 1);
  assert.equal(bad.suggestions.length, 1);
  assert.equal(bad.suggestions[0].constraintId, 'lungs-v20');
  assert.ok(bad.evaluation.effectiveFailed >= bad.evaluation.failed);
});

test('reviewReport accepts consistent candidate and detects status tamper', () => {
  const evaluation = evaluateMetrics(CONSTRAINTS, PASS_RECORDS);
  const clean = reviewReport(CONSTRAINTS, PASS_RECORDS, evaluation);
  assert.equal(clean.consistent, true);
  assert.deepEqual(clean.disputed, []);
  assert.equal(clean.terminate, true);

  const tampered = {
    ...evaluation,
    items: evaluation.items.map((it) => (it.constraintId === 'lungs-v20' ? { ...it, status: 'fail' } : it)),
  };
  const bad = reviewReport(CONSTRAINTS, PASS_RECORDS, tampered);
  assert.equal(bad.consistent, false);
  assert.equal(bad.mismatches.length, 1);
  assert.equal(bad.mismatches[0].constraintId, 'lungs-v20');
  assert.equal(bad.terminate, false);
  assert.equal(bad.decision, 'continue');
});

test('reviewReport detects value tamper and marks disputed', () => {
  const evaluation = evaluateMetrics(CONSTRAINTS, PASS_RECORDS);
  const tampered = {
    ...evaluation,
    items: evaluation.items.map((it) => (it.constraintId === 'cord-dmax' ? { ...it, value: it.value + 12345 } : it)),
  };
  const review = reviewReport(CONSTRAINTS, PASS_RECORDS, tampered);
  assert.equal(review.consistent, false);
  assert.ok(review.disputed.includes('cord-dmax'));
  assert.equal(review.terminate, false);
});

test('iteration tracker counts rounds and failed constraints', () => {
  const tracker = createIterationTracker();
  tracker.record(buildFeedbackReport(CONSTRAINTS, PASS_RECORDS));
  tracker.record(buildFeedbackReport(CONSTRAINTS, [{ metric: 'V20Gy', structure: 'Lungs', value: 40 }]));
  const s = tracker.summary();
  assert.equal(s.totalIterations, 2);
  assert.equal(s.failedRounds, 1);
  assert.ok(s.totalFailedConstraints >= 1);
});

test('apply requires ctx.on', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

test('apply rejects an explicitly empty constraint table', () => {
  const ctx = { on() { return () => {}; }, provide() {}, effect() {} };
  assert.throws(() => apply(ctx, { constraints: [] }), TypeError);
});

test('apply registers service and reacts to real-shaped session events', async () => {
  const provided = {};
  const handlers = [];
  const ctx = {
    on(event, handler) {
      assert.equal(event, 'session/event');
      handlers.push(handler);
      return () => {};
    },
    provide(key, value) {
      provided[key] = value;
    },
    effect(fn) {
      fn();
    },
  };
  const service = apply(ctx, { constraints: CONSTRAINTS });
  assert.equal(provided.planningcopilotEvalFeedback, service);
  assert.deepEqual(service.getConstraints().map((c) => c.id), CONSTRAINTS.map((c) => c.id));
  assert.equal(handlers.length, 1);

  const failText = metricsText([
    { metric: 'V20Gy', structure: 'Lungs', value: 50 },
    { metric: 'D0.03cc', structure: 'Spinal Cord', value: 4000 },
    { metric: 'D95%', structure: 'PTV', value: 60 },
  ]);
  handlers[0](null, { type: 'user/message', data: createUserMessage(failText) });
  assert.equal(service.lastReport().decision, 'continue');
  assert.equal(service.lastReport().evaluation.failed, 1);

  const assistantText = metricsText(PASS_RECORDS);
  handlers[0](null, {
    type: 'assistant/message',
    data: { turn: 1, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] } },
  });
  const summary = service.summary();
  assert.equal(service.lastReport().decision, 'terminate');
  assert.equal(summary.reportCount, 2);
  assert.equal(summary.eventCount, 2);
  assert.equal(summary.totalIterations, summary.reportCount);

  // 复核入口可由服务自身暴露，并发现数值篡改。
  const evaluation = service.lastReport().evaluation;
  const tampered = {
    ...evaluation,
    items: evaluation.items.map((it) => (it.constraintId === 'lungs-v20' ? { ...it, value: it.value + 1 } : it)),
  };
  const review = service.review(tampered, PASS_RECORDS);
  assert.equal(review.consistent, false);
  assert.ok(review.disputed.includes('lungs-v20'));

  service.reset();
  assert.equal(service.summary().reportCount, 0);
  assert.equal(service.lastReport(), null);
});

/**
 * 真实宿主自检：使用 Profile 中已经注册的实例（不重复 apply），
 * 通过真实 Session 的 user/message 事件驱动指标采集与反馈。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  const role = meta.role ?? 'evaluationFeedback';
  assert.equal(role, 'evaluationFeedback', 'runtimeCheck 必须绑定 evaluationFeedback 角色');
  if (meta.entryId !== undefined) {
    assert.ok(typeof meta.entryId === 'string' && meta.entryId.length > 0, 'entryId 必须非空');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 必须收到真实宿主 ctx');
  assert.equal(typeof ctx.reflect?.get, 'function', '真实宿主必须提供 ctx.reflect.get');
  assert.equal(typeof ctx.sessions?.create, 'function', '真实宿主必须提供 ctx.sessions.create');

  const service = ctx.reflect.get('planningcopilotEvalFeedback');
  assert.ok(service, '已安装插件必须向宿主注册 planningcopilotEvalFeedback 服务');
  for (const method of ['getConstraints', 'evaluate', 'lastReport', 'summary', 'reset', 'review']) {
    assert.equal(typeof service[method], 'function', `评价服务必须提供 ${method}()`);
  }

  await service.reset();
  const constraints = await service.getConstraints();
  assert.ok(Array.isArray(constraints) && constraints.length > 0,
    '已安装服务必须提供非空约束表（论文 Table 1 的 DVH 目标）');

  const target = constraints.find((c) => typeof c.suggestion === 'string' && c.suggestion.trim() !== '');
  assert.ok(target, '未满足项必须携带改进建议');

  const violated = target.operator === '<=' || target.operator === '<'
    ? target.threshold + Math.max(Math.abs(target.threshold) * 0.01, 1)
    : target.threshold - Math.max(Math.abs(target.threshold) * 0.01, 1);
  const recordFor = (c, value) => {
    const r = { metric: c.metric, value };
    if (c.structure != null) r.structure = c.structure;
    if (c.unit != null) r.unit = c.unit;
    return r;
  };
  const failRecords = constraints.map((c) => recordFor(c, c.id === target.id ? violated : c.threshold));
  const passRecords = constraints.map((c) => recordFor(c, c.threshold));

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'sessions.create 必须返回可追加事件的 Session');
  const before = service.summary();

  session.append('user/message', createUserMessage(metricsText(failRecords)), { surfaceOp: 'append' });
  await settle(80);
  const afterFail = service.summary();
  assert.ok(afterFail.reportCount - before.reportCount >= 1,
    '真实 user/message 事件中的 DVH 指标必须被采集并生成报告');
  const failReport = service.lastReport();
  assert.ok(failReport, '事件采集后 lastReport() 必须可读');
  assert.equal(failReport.decision, 'continue', '存在越界指标时必须建议 continue');
  assert.equal(failReport.terminate, false);
  const failItem = failReport.evaluation.items.find((it) => it.constraintId === target.id);
  assert.equal(failItem.status, 'fail', `约束 ${target.id} 在越界值下必须为 fail`);
  assert.ok(failReport.suggestions.some((s) => s.constraintId === target.id),
    '未满足约束必须生成非空改进建议');

  session.append('user/message', createUserMessage(metricsText(passRecords)), { surfaceOp: 'append' });
  await settle(80);
  const afterPass = service.summary();
  assert.ok(afterPass.reportCount - before.reportCount >= 2, '第二条真实事件必须再次生成报告');
  assert.ok(afterPass.eventCount - before.eventCount >= 2, '服务必须观察真实会话事件');
  const passReport = service.lastReport();
  assert.equal(passReport.decision, 'terminate', '全部约束满足时必须建议 terminate');
  assert.equal(passReport.terminate, true);
  assert.equal(passReport.evaluation.failed, 0);
  assert.equal(afterPass.totalIterations, afterPass.reportCount, '事件驱动报告必须计入迭代次数');

  const review = service.review(passReport.evaluation, passRecords);
  assert.equal(review.consistent, true, '与原始记录一致的候选报告应通过复核');
  const tampered = {
    ...passReport.evaluation,
    items: passReport.evaluation.items.map((it) => (it.constraintId === target.id ? { ...it, value: it.value + 12345 } : it)),
  };
  const badReview = service.review(tampered, passRecords);
  assert.equal(badReview.consistent, false, '复核必须发现报告数值被篡改');
  assert.ok(badReview.disputed.includes(target.id), '复核不一致时必须标记 disputed');
  assert.ok(badReview.terminate === false || badReview.decision === 'continue', '复核不一致必须降级为未通过');
}
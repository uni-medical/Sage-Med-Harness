// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scoreCriteria,
  decideVerdict,
  buildFixList,
  needsRedelegation,
  validateSchema,
  buildRepairInstructions,
  agreementRate,
  permutationTest,
  withinGroupSlope,
  reviewSubmission,
  apply,
} from './index.mjs';

test('scoreCriteria equal weights', () => {
  const r = scoreCriteria({ answersQuestion: 1, evidenceStrength: 0.5, thoroughness: 0 });
  assert.equal(r.scores.answersQuestion, 1);
  assert.ok(Math.abs(r.weighted - 0.5) < 1e-9);
});

test('scoreCriteria clamps out-of-range', () => {
  const r = scoreCriteria({ answersQuestion: 2, evidenceStrength: -1, thoroughness: 0.5 });
  assert.equal(r.scores.answersQuestion, 1);
  assert.equal(r.scores.evidenceStrength, 0);
});

test('scoreCriteria rejects bad weights', () => {
  assert.throws(() => scoreCriteria({ answersQuestion: 1, evidenceStrength: 1, thoroughness: 1 }, { answersQuestion: 0.5, evidenceStrength: 0.5, thoroughness: 0.5 }), RangeError);
  assert.throws(() => scoreCriteria({ answersQuestion: 1, evidenceStrength: 1, thoroughness: 1 }, { answersQuestion: 1, evidenceStrength: 0, thoroughness: 0 }), RangeError);
});

test('scoreCriteria rejects non-numeric', () => {
  assert.throws(() => scoreCriteria({ answersQuestion: 'x', evidenceStrength: 1, thoroughness: 1 }), TypeError);
  assert.throws(() => scoreCriteria(null), TypeError);
});

test('decideVerdict boundaries', () => {
  assert.equal(decideVerdict(0.8), 'pass');
  assert.equal(decideVerdict(0.79), 'conditional');
  assert.equal(decideVerdict(0.5), 'conditional');
  assert.equal(decideVerdict(0.49), 'fail');
});

test('decideVerdict rejects inverted thresholds', () => {
  assert.throws(() => decideVerdict(0.5, { pass: 0.4, conditional: 0.6 }), RangeError);
});

test('buildFixList sorts must-fix first and rejects duplicates', () => {
  const list = buildFixList([
    { id: 'b', criterion: 'thoroughness', severity: 'should-fix', message: 'm' },
    { id: 'a', criterion: 'evidenceStrength', severity: 'must-fix', message: 'm' },
  ]);
  assert.deepEqual(list.map((x) => x.id), ['a', 'b']);
  assert.throws(() => buildFixList([
    { id: 'a', criterion: 'thoroughness', severity: 'must-fix', message: 'm' },
    { id: 'a', criterion: 'thoroughness', severity: 'must-fix', message: 'm' },
  ]), RangeError);
});

test('buildFixList rejects invalid criterion/severity', () => {
  assert.throws(() => buildFixList([{ id: 'a', criterion: 'nope', severity: 'must-fix', message: 'm' }]), RangeError);
  assert.throws(() => buildFixList([{ id: 'a', criterion: 'thoroughness', severity: 'nope', message: 'm' }]), RangeError);
});

test('needsRedelegation only on must-fix', () => {
  assert.equal(needsRedelegation([{ id: 'a', criterion: 'thoroughness', severity: 'should-fix', message: 'm' }]), false);
  assert.equal(needsRedelegation([{ id: 'a', criterion: 'thoroughness', severity: 'must-fix', message: 'm' }]), true);
  assert.equal(needsRedelegation([]), false);
});

test('validateSchema detects missing and wrong type', () => {
  const schema = { fields: { nct: { type: 'string', required: true }, phase: { type: 'number' } } };
  const r = validateSchema({ phase: 'two' }, schema);
  assert.equal(r.valid, false);
  assert.deepEqual(r.errors.map((e) => e.field).sort(), ['nct', 'phase']);
});

test('validateSchema passes valid payload', () => {
  const schema = { fields: { nct: { type: 'string', required: true }, ok: { type: 'boolean' } } };
  const r = validateSchema({ nct: 'NCT1', ok: true }, schema);
  assert.equal(r.valid, true);
  assert.deepEqual(r.errors, []);
});

test('validateSchema rejects an unknown declared type even when the field is absent', () => {
  // 未支持的字段类型是 schema 错误本身，不能因为当前 payload 缺该字段就被静默跳过。
  assert.throws(() => validateSchema({}, { fields: { when: { type: 'date' } } }), /unknown schema type/);
  assert.throws(() => validateSchema({ when: '2020-01-01' }, { fields: { when: { type: 'date' } } }), /unknown schema type/);
  assert.throws(() => validateSchema({}, { fields: { when: {} } }), /unknown schema type/);
});

test('buildRepairInstructions maps errors', () => {
  const v = validateSchema({}, { fields: { a: { type: 'string', required: true } } });
  const repairs = buildRepairInstructions(v);
  assert.equal(repairs.length, 1);
  assert.equal(repairs[0].action, 'fetch-from-evidence-source');
  assert.deepEqual(buildRepairInstructions({ valid: true, errors: [] }), []);
});

test('agreementRate computes rate', () => {
  const r = agreementRate([{ agent: 'POSITIVE', human: 'POSITIVE' }, { agent: 'POSITIVE', human: 'NEGATIVE' }]);
  assert.equal(r.n, 2);
  assert.equal(r.agree, 1);
  assert.equal(r.rate, 0.5);
  assert.equal(agreementRate([]).rate, null);
});

test('permutationTest detects strong correlation', () => {
  const xs = [1, 2, 3, 4, 5, 6, 7, 8];
  const ys = [2, 4, 6, 8, 10, 12, 14, 16];
  const r = permutationTest(xs, ys, { iterations: 200, seed: 7 });
  assert.ok(r.observed > 0.99);
  assert.ok(r.pValue < 0.05);
});

test('permutationTest is deterministic for same seed', () => {
  const xs = [1, 2, 3, 4, 5];
  const ys = [5, 1, 4, 2, 3];
  const a = permutationTest(xs, ys, { iterations: 100, seed: 3 });
  const b = permutationTest(xs, ys, { iterations: 100, seed: 3 });
  assert.equal(a.pValue, b.pValue);
});

test('permutationTest rejects mismatched lengths', () => {
  assert.throws(() => permutationTest([1, 2], [1, 2, 3]), RangeError);
  assert.throws(() => permutationTest([1, 2], [1, 2]), RangeError);
});

test('withinGroupSlope recovers pooled slope', () => {
  const rows = [
    { group: 'g1', x: 1, y: 2 },
    { group: 'g1', x: 2, y: 4 },
    { group: 'g1', x: 3, y: 6 },
    { group: 'g2', x: 1, y: 3 },
    { group: 'g2', x: 2, y: 5 },
    { group: 'g2', x: 3, y: 7 },
  ];
  const r = withinGroupSlope(rows);
  assert.ok(Math.abs(r.slope - 2) < 1e-9);
  assert.equal(r.groupsUsed, 2);
});

test('withinGroupSlope rejects single-row groups only', () => {
  assert.throws(() => withinGroupSlope([{ group: 'g1', x: 1, y: 1 }, { group: 'g2', x: 2, y: 2 }]), RangeError);
});

test('reviewSubmission integrates verdict and fix list', () => {
  const r = reviewSubmission({
    criteria: { answersQuestion: 0.9, evidenceStrength: 0.6, thoroughness: 0.6 },
    issues: [{ id: 'x', criterion: 'evidenceStrength', severity: 'must-fix', message: 'benchmark L2G' }],
  });
  assert.equal(r.verdict, 'conditional');
  assert.equal(r.redelegate, true);
  assert.equal(r.fixList.length, 1);
});

test('reviewSubmission pass without issues', () => {
  const r = reviewSubmission({ criteria: { answersQuestion: 1, evidenceStrength: 1, thoroughness: 1 } });
  assert.equal(r.verdict, 'pass');
  assert.equal(r.redelegate, false);
});

// ---- 真实 DSH Profile 运行时检查 ----
// 宿主已经加载并注册了本插件，此处必须消费宿主已提供的服务实例；
// 再次调用 apply 会重复 provide，使原生契约在任何行为断言之前失败。
const SERVICE_NAME = 'vbReviewFeedbackService';

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.equal(typeof ctx.on, 'function', 'ctx.on required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `host must provide ${SERVICE_NAME}`);
  for (const method of ['review', 'validate', 'agreement', 'permutation', 'withinGroupSlope', 'stats']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be a function`);
  }

  const baseline = service.stats();
  assert.ok(Number.isInteger(baseline.total) && baseline.total >= 0, 'stats.total must be a non-negative integer');
  assert.deepEqual(Object.keys(baseline.counts).sort(), ['conditional', 'fail', 'pass'], 'stats.counts must expose exactly the three review verdicts');

  // 真实 session 事件驱动：step/end 属于观测，只进入 total，不污染三档裁决计数。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'session created');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const afterEvent = service.stats();
  assert.ok(afterEvent.total - baseline.total >= 1, 'session/event observer must record the real step/end observation');
  for (const verdict of ['pass', 'conditional', 'fail']) {
    assert.equal(afterEvent.counts[verdict], baseline.counts[verdict], `observed step/end must not change stats.counts.${verdict}`);
  }
  for (const [verdict, count] of Object.entries(afterEvent.counts)) {
    assert.ok(Number.isFinite(count), `stats.counts.${verdict} must stay finite after a real step/end, got ${count}`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(afterEvent.counts)), afterEvent.counts, 'stats.counts must survive JSON serialization');

  // 与默认行为不同的实际结果：条件批准 + 再委派 + must-fix 优先排序
  const review = service.review({
    criteria: { answersQuestion: 0.9, evidenceStrength: 0.55, thoroughness: 0.55 },
    issues: [
      { id: 'z-should', criterion: 'thoroughness', severity: 'should-fix', message: 'add a sensitivity analysis' },
      { id: 'must-1', criterion: 'evidenceStrength', severity: 'must-fix', message: 'add effect sizes' },
    ],
  });
  assert.equal(review.verdict, 'conditional');
  assert.equal(review.redelegate, true);
  assert.ok(Math.abs(review.weighted - 2 / 3) < 1e-12);
  assert.deepEqual(review.fixList.map((issue) => issue.id), ['must-1', 'z-should']);

  const afterReview = service.stats();
  assert.equal(afterReview.total - afterEvent.total, 1, 'one review call must add exactly one record');
  assert.equal(afterReview.counts.conditional - afterEvent.counts.conditional, 1, 'the conditional review must increment conditional exactly once');

  // 通过路径不触发再委派
  const passed = service.review({ criteria: { answersQuestion: 1, evidenceStrength: 1, thoroughness: 1 } });
  assert.equal(passed.verdict, 'pass');
  assert.equal(passed.redelegate, false);
  assert.deepEqual(passed.fixList, []);

  // schema 校验失败路径给出可重试修复指令
  const v = service.validate({ nct: 123 }, { fields: { nct: { type: 'string', required: true }, phase: { type: 'string', required: true } } });
  assert.equal(v.valid, false);
  assert.equal(v.errors.length, 2);
  assert.deepEqual(v.repairs.map((repair) => repair.action), ['coerce-or-refetch', 'fetch-from-evidence-source']);

  // 拒绝非法输入
  assert.throws(() => service.review({ criteria: { answersQuestion: 'bad', evidenceStrength: 1, thoroughness: 1 } }), TypeError);
  assert.throws(() => service.permutation([1, 2], [1, 2, 3]), RangeError);

  const finalStats = service.stats();
  for (const [verdict, count] of Object.entries(finalStats.counts)) {
    assert.ok(Number.isFinite(count), `stats.counts.${verdict} must stay finite, got ${count}`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(finalStats.counts)), finalStats.counts, 'stats.counts must stay JSON-serializable');

  return { ok: true, stats: finalStats, verdict: review.verdict };
}

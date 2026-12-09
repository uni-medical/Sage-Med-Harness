// LOCKED: false
// LOCKED: false
//
// amd-eval-feedback 的单元测试与原生自检。
//
// 单元测试只验证纯函数统计语义；runtimeCheck 通过当前 ctx 中真实安装的服务与真实会话
// 验证扩展行为（不重复 apply、不构造假 ctx）。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  wilsonInterval,
  summarizeAppropriateness,
  summarizeCompleteness,
  summarizeGrounding,
  summarizeToolUse,
  majorityVote,
  mostConservative,
  summarizeAgreement,
  fleissKappa,
  evaluateBenchmark,
} from './index.mjs';

const SERVICE = 'amdEvalFeedbackService';

test('wilsonInterval 给出覆盖点估计的 95% 区间', () => {
  const interval = wilsonInterval(3, 5);
  assert.ok(interval.low > 0.23 && interval.low < 0.24, `low=${interval.low}`);
  assert.ok(interval.high > 0.88 && interval.high < 0.885, `high=${interval.high}`);
  assert.ok(interval.low <= 0.6 && interval.high >= 0.6);
  assert.deepEqual(wilsonInterval(0, 0), { low: 0, high: 1 });
  // 样本量增大，区间收窄：不是恒定的
  const wide = wilsonInterval(3, 5);
  const narrow = wilsonInterval(60, 100);
  assert.ok(narrow.high - narrow.low < wide.high - wide.low);
  assert.throws(() => wilsonInterval(6, 5), RangeError);
});

test('summarizeAppropriateness 统计三分类并与论文口径一致', () => {
  const units = [
    { unitId: 'u1', category: 'CU1', rating: 'correct' },
    { unitId: 'u2', category: 'CU2', rating: 'correct' },
    { unitId: 'u3', category: 'CU3', rating: 'correct' },
    { unitId: 'u4', category: 'CU4', rating: 'wrong' },
    { unitId: 'u5', category: 'CU5', rating: 'harmful' },
  ];
  const summary = summarizeAppropriateness(units);
  assert.equal(summary.total, 5);
  assert.equal(summary.overall.correct, 3);
  assert.equal(summary.overall.wrong, 1);
  assert.equal(summary.overall.harmful, 1);
  assert.equal(summary.overall.appropriateRate, 0.6);
  assert.equal(summary.categories.CU1.correct, 1);
  assert.equal(summary.categories.CU4.wrong, 1);
  assert.throws(
    () => summarizeAppropriateness([
      { unitId: 'd', category: 'CU1', rating: 'correct' },
      { unitId: 'd', category: 'CU1', rating: 'wrong' },
    ]),
    /duplicate unitId/,
  );
  assert.throws(() => summarizeAppropriateness([{ unitId: 'x', category: 'CU1', rating: 'adequate' }]), TypeError);
});

test('summarizeCompleteness 列出遗漏的期望声明', () => {
  const summary = summarizeCompleteness([
    {
      caseId: 'c1',
      expected: ['a', 'b', 'c', 'd', 'y'],
      addressed: ['a', 'b', 'c', 'd'],
    },
  ]);
  assert.equal(summary.expectedTotal, 5);
  assert.equal(summary.coveredTotal, 4);
  assert.equal(summary.coverageRate, 0.8);
  assert.deepEqual(summary.perCase[0].missing, ['y']);
  assert.equal(summary.perCase[0].complete, false);
});

test('summarizeGrounding 统计接地率与幻觉计数', () => {
  // 每例固定 6 条：两例共 12 条，9 接地 / 2 未接地 / 1 错误接地
  const summary = summarizeGrounding([
    {
      caseId: 'c1',
      claims: claimSet('c1', ['grounded', 'grounded', 'grounded', 'grounded', 'grounded', 'grounded']),
    },
    {
      caseId: 'c2',
      claims: claimSet('c2', ['grounded', 'grounded', 'grounded', 'ungrounded', 'ungrounded', 'incorrectly-grounded']),
    },
  ]);
  assert.equal(summary.total, 12);
  assert.equal(summary.grounded, 9);
  assert.equal(summary.groundingRate, 0.75);
  assert.equal(summary.hallucinationCount, 3);
  assert.equal(summary.perCase.length, 2);
  assert.throws(
    () => summarizeGrounding([{ caseId: 'c3', claims: claimSet('c3', ['grounded', 'grounded', 'grounded', 'grounded', 'grounded', 'grounded']).slice(0, 5) }]),
    RangeError,
    '每例固定 6 条以外的条数必须拒绝',
  );
});

test('summarizeToolUse 只用必需调用做分母', () => {
  const summary = summarizeToolUse([
    { toolId: 't1', outcome: 'success' },
    { toolId: 't2', outcome: 'success' },
    { toolId: 't3', outcome: 'missed' },
    { toolId: 't4', outcome: 'failed' },
    { toolId: 't5', outcome: 'non-required' },
    { toolId: 't6', outcome: 'non-required' },
  ]);
  assert.equal(summary.required, 4);
  assert.equal(summary.nonRequired, 2);
  assert.equal(summary.successRate, 0.5);
  assert.throws(
    () => summarizeToolUse([{ toolId: 'dup', outcome: 'success' }, { toolId: 'dup', outcome: 'missed' }]),
    /duplicate toolId/,
  );
});

test('majorityVote 支持分类票与数值周数票', () => {
  assert.equal(majorityVote(['extend', 'extend', 'continue']).winner, 'extend');
  const split = majorityVote(['extend', 'continue', 'shorten-interval']);
  assert.equal(split.tie, true);
  assert.equal(split.winner, null);
  // CU5 的票是数值周数，不能被当成非法字符串拒绝
  const numeric = majorityVote([6, 6, 10]);
  assert.equal(numeric.winner, 6);
  assert.equal(numeric.tie, false);
  assert.throws(() => majorityVote([]), TypeError);
  assert.throws(() => majorityVote(['ok', {}]), TypeError);
});

test('mostConservative 分类取最保守，数值周数取更短间隔', () => {
  assert.equal(mostConservative(['extend', 'continue', 'shorten-interval']), 'shorten-interval');
  assert.equal(mostConservative(['expert-review', 'continue']), 'expert-review');
  assert.equal(mostConservative([6, 10, 8]), 6);
  assert.throws(() => mostConservative([6, 'extend']), TypeError);
});

test('summarizeAgreement 处理多数票、最保守裁决与 CU5 容差', () => {
  const units = [
    { unitId: 'a1', category: 'CU4', system: 'extend', raters: ['extend', 'extend', 'continue'] },
    { unitId: 'a2', category: 'CU4', system: 'shorten-interval', raters: ['extend', 'continue', 'shorten-interval'] },
    { unitId: 'a3', category: 'CU5', system: 8, raters: [6, 6, 10] },
    { unitId: 'a4', category: 'CU5', system: 12, raters: [6, 6, 10] },
  ];
  const summary = summarizeAgreement(units);
  assert.equal(summary.total, 4);
  assert.equal(summary.agree, 3);
  assert.equal(summary.agreementRate, 0.75);
  assert.equal(summary.categories.CU5.total, 2);
  assert.equal(summary.categories.CU5.agree, 1);
  assert.equal(summary.adjudications.length, 1);
  assert.equal(summary.adjudications[0].unitId, 'a2');
  assert.equal(summary.adjudications[0].chosen, 'shorten-interval');
  assert.equal(summary.adjudications[0].reason, 'no-majority');

  // 容差是真实参数：置 0 后 |8-6| 不再算一致
  const strict = summarizeAgreement(
    [
      { unitId: 'b1', category: 'CU5', system: 8, raters: [6, 6, 10] },
      { unitId: 'b2', category: 'CU5', system: 6, raters: [6, 6, 10] },
    ],
    { toleranceWeeks: 0 },
  );
  assert.equal(strict.agree, 1);

  assert.throws(
    () => summarizeAgreement([{ unitId: 'n', category: 'CU5', system: '一周后', raters: [6, 6, 10] }]),
    TypeError,
  );
});

test('fleissKappa 与手算值一致，完全一致时等于 1', () => {
  assert.equal(fleissKappa([[2, 0], [1, 1]]).kappa, -1 / 3);
  const perfect = fleissKappa([
    [3, 0, 0],
    [0, 3, 0],
  ]);
  assert.equal(perfect.kappa, 1);
  assert.throws(() => fleissKappa([[1]]), RangeError);
  assert.throws(() => fleissKappa([[3, 0], [1, 1]]), RangeError);
});

test('evaluateBenchmark 只输出已登记维度，并聚合 κ 与容差', () => {
  const result = evaluateBenchmark({
    units: [{ unitId: 'u1', category: 'CU1', rating: 'correct' }],
    agreement: [{ unitId: 'a1', category: 'CU5', system: 8, raters: [6, 6, 10] }],
    toleranceWeeks: 0,
    kappaMatrix: [
      [3, 0, 0],
      [0, 3, 0],
      [2, 1, 0],
      [0, 1, 2],
      [1, 2, 0],
      [3, 0, 0],
    ],
  });
  assert.equal(result.appropriateness.overall.correct, 1);
  assert.equal(result.agreement.agree, 0, '容差 0 时 |8-6| 不一致');
  assert.equal(typeof result.kappa.kappa, 'number');
  assert.equal(result.completeness, undefined);
  assert.equal(result.grounding, undefined);
  assert.equal(result.toolUse, undefined);
  assert.deepEqual(evaluateBenchmark({}), {});
});

/* ------------------------------------------------------------------ */
/* 原生自检：只用当前 ctx 中真实安装的服务与真实会话                    */
/* ------------------------------------------------------------------ */

function claimSet(caseId, verdicts) {
  return verdicts.map((verdict, index) => ({ claimId: `${caseId}-c${index + 1}`, verdict }));
}

function selfCheckPayload() {
  return {
    units: [
      { unitId: 'u1', category: 'CU1', rating: 'correct' },
      { unitId: 'u2', category: 'CU2', rating: 'correct' },
      { unitId: 'u3', category: 'CU3', rating: 'wrong' },
    ],
    completeness: [{ caseId: 'sc', expected: ['a', 'b', 'c'], addressed: ['a', 'b'] }],
    grounding: [{ caseId: 'sc', claims: claimSet('sc', ['grounded', 'grounded', 'grounded', 'grounded', 'ungrounded', 'incorrectly-grounded']) }],
    toolUse: [
      { toolId: 'x1', outcome: 'success' },
      { toolId: 'x2', outcome: 'missed' },
      { toolId: 'x3', outcome: 'non-required' },
    ],
    agreement: [
      { unitId: 'a1', category: 'CU4', system: 'extend', raters: ['extend', 'extend', 'continue'] },
      { unitId: 'a2', category: 'CU4', system: 'shorten-interval', raters: ['extend', 'continue', 'shorten-interval'] },
      { unitId: 'a3', category: 'CU5', system: 8, raters: [6, 6, 10] },
    ],
    kappaMatrix: [
      [3, 0, 0],
      [0, 3, 0],
      [2, 1, 0],
    ],
  };
}

function readSummary(service) {
  if (typeof service.sessionSummary !== 'function') return undefined;
  return service.sessionSummary();
}

export async function runtimeCheck(ctx, assert, info) {
  if (info && info.role !== undefined) {
    assert.equal(info.role, 'evaluationFeedback', '任务角色应为 evaluationFeedback');
  }

  // 只读取当前 profile 中真实安装的服务，不重复 apply。
  const service = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get(SERVICE)
    : typeof ctx.get === 'function'
      ? ctx.get(SERVICE)
      : null;
  assert.ok(service, `${SERVICE} 未注册：插件未加载或服务名改变`);
  for (const method of ['register', 'get', 'list', 'evaluate', 'evaluateAll', 'observedEvents']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} 必须是可调用方法`);
  }

  const caseId = 'runtime-check-case';
  const emptyId = 'runtime-check-empty';

  // 登记本身不应产生「会话结束汇总」
  service.register(caseId, selfCheckPayload());
  const before = readSummary(service);
  assert.ok(
    before === null || before === undefined || !Object.prototype.hasOwnProperty.call(before, caseId),
    '汇总必须由真实会话结束驱动，而不是登记动作',
  );

  const evaluated = service.evaluate(caseId);
  assert.equal(evaluated.appropriateness.total, 3);
  assert.equal(evaluated.appropriateness.overall.correct, 2);
  assert.equal(evaluated.completeness.perCase[0].missing.length, 1);
  assert.equal(evaluated.completeness.coverageRate, 2 / 3);
  assert.equal(evaluated.grounding.hallucinationCount, 2);
  assert.equal(evaluated.toolUse.required, 2);
  assert.equal(evaluated.toolUse.successRate, 0.5);
  assert.equal(evaluated.agreement.adjudications.length, 1);
  assert.equal(evaluated.agreement.adjudications[0].chosen, 'shorten-interval');
  assert.equal(typeof evaluated.kappa.kappa, 'number');
  // 同一个登记重新求值必须是确定性的
  assert.equal(JSON.stringify(service.evaluate(caseId)), JSON.stringify(evaluated));

  service.register(emptyId, {});
  assert.deepEqual(service.evaluate(emptyId), {}, '空登记不产生任何维度');
  assert.ok(service.get(emptyId) !== null, 'get 应返回已登记的载荷');
  assert.equal(service.get('no-such-entry'), null);

  const all = service.evaluateAll();
  for (const id of service.list()) {
    assert.ok(Object.prototype.hasOwnProperty.call(all, id), `evaluateAll 应包含 ${id}`);
    assert.equal(JSON.stringify(all[id]), JSON.stringify(service.evaluate(id)));
  }

  assert.throws(() => service.register('', {}), TypeError);
  assert.throws(() => service.evaluate('no-such-case'), /unknown caseId/);
  assert.throws(
    () => service.register('runtime-bad-dup', {
      units: [
        { unitId: 'd', category: 'CU1', rating: 'correct' },
        { unitId: 'd', category: 'CU1', rating: 'wrong' },
      ],
    }),
    /duplicate unitId/,
  );
  // 非法登记不得进入登记表，因此后续 list/evaluateAll/汇总都不受影响
  assert.equal(service.get('runtime-bad-dup'), null);
  assert.equal(service.list().includes('runtime-bad-dup'), false);
  assert.throws(
    () => service.register('runtime-bad-cu5', { agreement: [{ unitId: 'n', category: 'CU5', system: '一周后', raters: [6, 6, 10] }] }),
    TypeError,
  );

  // 真实会话事件观察
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id, '应能创建真实会话');
  const baseline = service.observedEvents().length;
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  const observed = service.observedEvents();
  assert.ok(observed.length >= baseline + 2, `应观察到真实会话事件（${baseline} → ${observed.length}）`);
  const own = observed.filter((event) => event.sessionId === session.id);
  assert.ok(own.some((event) => event.type === 'step/start'), '观察记录应带真实 sessionId 与事件类型');
  assert.ok(own.some((event) => event.type === 'step/end'));

  // 真实 turn/end 触发一次性、可重放的会话结束汇总
  session.append('turn/start', { turn: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  const caseIds = service.list();
  const summary = readSummary(service);
  assert.ok(summary, '真实 turn/end 后应暴露会话结束汇总');
  assert.deepEqual(Object.keys(summary).sort(), [...caseIds].sort(), '汇总键集应等于已登记 caseId 集合');
  assert.equal(
    JSON.stringify(summary),
    JSON.stringify(readSummary(service)),
    '会话结束汇总必须确定性可重放',
  );
  return { caseIds, summaryKeys: Object.keys(summary).length, observed: observed.length };
}

export default { runtimeCheck };
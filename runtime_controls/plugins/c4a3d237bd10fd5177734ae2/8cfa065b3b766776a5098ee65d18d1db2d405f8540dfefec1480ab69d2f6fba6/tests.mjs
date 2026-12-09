// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeScore,
  denormalizeScore,
  constrainedValue,
  calibrateToolOutput,
  selectEvaluationMode,
  shouldUseDefaultScore,
  scoreRoute,
  isEvaluationRecord,
  evaluationFromEvent,
  renderStatusText,
  SERVICE_KEY,
  CONTEXT_NAME,
  RECORD_TYPE,
  apply,
  inject,
} from './index.mjs';

const SESSION_SDK = '@deepseek-ai/dsh-session';

test('normalizeScore maps 1..5 to 0..1', () => {
  assert.equal(normalizeScore(1), 0);
  assert.equal(normalizeScore(3), 0.5);
  assert.equal(normalizeScore(5), 1);
});

test('normalizeScore rejects out-of-range and non-finite', () => {
  assert.throws(() => normalizeScore(0), RangeError);
  assert.throws(() => normalizeScore(6), RangeError);
  assert.throws(() => normalizeScore(NaN), TypeError);
  assert.throws(() => normalizeScore('3'), TypeError);
});

test('denormalizeScore round-trips integer scores', () => {
  for (let s = 1; s <= 5; s += 1) {
    assert.equal(denormalizeScore(normalizeScore(s)), s);
  }
});

test('denormalizeScore rejects out-of-range', () => {
  assert.throws(() => denormalizeScore(-0.1), RangeError);
  assert.throws(() => denormalizeScore(1.1), RangeError);
});

test('constrainedValue applies lambda * sum', () => {
  assert.equal(constrainedValue(0.2, [1, 0.5], 2), 0.2 + 2 * 1.5);
  assert.equal(constrainedValue(0, [], 2), 0);
});

test('constrainedValue rejects bad lambda and scores', () => {
  assert.throws(() => constrainedValue(0, [0.5], 0), RangeError);
  assert.throws(() => constrainedValue(0, [1.5], 2), RangeError);
  assert.throws(() => constrainedValue(0, 'x', 2), TypeError);
});

test('calibrateToolOutput is monotone decreasing', () => {
  const a = calibrateToolOutput(0.0);
  const b = calibrateToolOutput(0.4);
  const c = calibrateToolOutput(0.9);
  const d = calibrateToolOutput(1.0);
  assert.ok(a >= b);
  assert.ok(b >= c);
  assert.ok(c >= d);
  assert.equal(a, 5);
  assert.equal(d, 1);
});

test('calibrateToolOutput rejects invalid raw', () => {
  assert.throws(() => calibrateToolOutput(-0.1), RangeError);
  assert.throws(() => calibrateToolOutput(1.1), RangeError);
  assert.throws(() => calibrateToolOutput(NaN), TypeError);
});

test('selectEvaluationMode picks tool when evidence required', () => {
  assert.equal(selectEvaluationMode({ requiresToolEvidence: true }), 'tool');
  assert.equal(selectEvaluationMode({ requiresToolEvidence: false }), 'intrinsic');
  assert.equal(selectEvaluationMode({}), 'intrinsic');
  assert.throws(() => selectEvaluationMode(null), TypeError);
});

test('shouldUseDefaultScore respects limit', () => {
  assert.equal(shouldUseDefaultScore(0, 3), false);
  assert.equal(shouldUseDefaultScore(2, 3), false);
  assert.equal(shouldUseDefaultScore(3, 3), true);
  assert.equal(shouldUseDefaultScore(4, 3), true);
  assert.throws(() => shouldUseDefaultScore(-1, 3), RangeError);
});

test('scoreRoute uses default score for unscored units', () => {
  const v = scoreRoute(0, [{ id: 'a', score: 5 }, { id: 'b' }], { lambda: 2, defaultScore: 5 });
  assert.equal(v, 2 * (1 + 1));
});

test('scoreRoute rejects bad units', () => {
  assert.throws(() => scoreRoute(0, [null], { lambda: 2 }), TypeError);
  assert.throws(() => scoreRoute(0, [{ id: 'a', score: 9 }], { lambda: 2 }), RangeError);
});

test('evaluationFromEvent reads an ignorable SDK plugin record', () => {
  // appendPluginRecord 提交 {type, seq, time, data, ignorable: true}。
  const record = {
    type: RECORD_TYPE,
    seq: 3,
    time: 1,
    data: { unitId: 'u1', score: 4, mode: 'tool' },
    ignorable: true,
  };
  assert.equal(RECORD_TYPE, 'plugin:larc-eval-feedback/evaluation');
  assert.equal(isEvaluationRecord(record), true);
  assert.deepEqual(evaluationFromEvent(record), { unitId: 'u1', score: 4, mode: 'tool' });
  assert.deepEqual(
    evaluationFromEvent({ ...record, data: { unitId: 'u1', score: 4 } }),
    { unitId: 'u1', score: 4, mode: 'intrinsic' },
  );
});

test('evaluationFromEvent ignores non-replayable or foreign records', () => {
  const data = { unitId: 'u1', score: 4, mode: 'tool' };
  // 未标记 ignorable 的自定义事件类型会让 SessionQuery 拒绝重放，绝不能消费。
  assert.equal(evaluationFromEvent({ type: 'larc/evaluation', data }), null);
  assert.equal(evaluationFromEvent({ type: RECORD_TYPE, data }), null);
  assert.equal(evaluationFromEvent({ type: RECORD_TYPE, data, ignorable: false }), null);
  // 其他插件的记录命名空间不归本插件所有。
  assert.equal(evaluationFromEvent({ type: 'plugin:other-plugin/evaluation', data, ignorable: true }), null);
  assert.equal(evaluationFromEvent({ type: 'turn/start', data, ignorable: true }), null);
  // 载荷校验：非法分值、缺 unitId、非法 mode、缺 data 都不得进入统计。
  assert.equal(evaluationFromEvent({ type: RECORD_TYPE, data: { unitId: 'u1', score: 9 }, ignorable: true }), null);
  assert.equal(evaluationFromEvent({ type: RECORD_TYPE, data: { score: 4 }, ignorable: true }), null);
  assert.equal(evaluationFromEvent({ type: RECORD_TYPE, data: { unitId: '', score: 4 }, ignorable: true }), null);
  assert.equal(evaluationFromEvent({ type: RECORD_TYPE, data: { unitId: 'u1', score: 4, mode: 'x' }, ignorable: true }), null);
  assert.equal(evaluationFromEvent({ type: RECORD_TYPE, ignorable: true }), null);
  assert.equal(evaluationFromEvent(null), null);
});

test('renderStatusText stays on one line and reports the evaluation count', () => {
  const text = renderStatusText({
    evaluations: 7,
    toolCalls: 2,
    intrinsicCalls: 5,
    averageScore: 0.5,
    budgetExhausted: false,
    lambda: 2,
    defaultScore: 5,
  });
  assert.ok(!text.includes('\n'));
  assert.ok(text.includes('evaluations=7'));
  assert.ok(text.includes('averageScore=0.500'));
  assert.throws(() => renderStatusText(null), TypeError);
});

// ---------- runtimeCheck：在真实宿主上验证注册、记录驱动与上下文 ----------

export async function runtimeCheck(ctx, assert) {
  // 1. 申报的依赖必须与 apply 实际读取的服务一致。
  assert.ok(Array.isArray(inject) && inject.includes('systemPrompt'), 'inject declares systemPrompt');

  // 2. 服务必须由 apply 通过 ctx.provide 注册到真实宿主。
  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service, 'larcEvalFeedback service registered');
  const base = service.snapshot();
  assert.equal(typeof base.evaluations, 'number');
  assert.equal(base.evaluationLimit, 300);
  assert.equal(base.lambda, 2);
  assert.equal(base.defaultScore, 5);
  assert.equal(base.budgetExhausted, false);

  // 3. 宿主固定的 SDK 提供插件记录写入通道。
  assert.ok(ctx.loader && typeof ctx.loader.import === 'function', 'live profile exposes loader.import');
  const sdk = await ctx.loader.import(SESSION_SDK);
  assert.equal(typeof sdk.appendPluginRecord, 'function', SESSION_SDK + ' exports appendPluginRecord');

  // 4. 真实会话：原生 SessionStore 发布会话。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session created');
  assert.ok(session.header && typeof session.header.cwd === 'string', 'session carries a real cwd header');

  // 5. 直接记录一次评估，验证归一化与统计。
  const normalized = service.recordEvaluation('runtime/unit-a', 5, 'tool');
  assert.equal(normalized, 1);
  const snap = service.snapshot();
  assert.equal(snap.evaluations, base.evaluations + 1);
  assert.equal(snap.toolCalls, base.toolCalls + 1);

  // 6. 通过真实 SDK 插件记录驱动第二条记录：一条记录恰好一次评估。
  sdk.appendPluginRecord(session, RECORD_TYPE, { unitId: 'runtime/unit-b', score: 1, mode: 'intrinsic' });
  const snap2 = service.snapshot();
  assert.equal(snap2.evaluations, base.evaluations + 2);
  assert.equal(snap2.intrinsicCalls, base.intrinsicCalls + 1);
  assert.equal(service.lookup('runtime/unit-b'), 0);

  // 7. 非法记录载荷不得污染统计。
  sdk.appendPluginRecord(session, RECORD_TYPE, { unitId: 'runtime/unit-bad', score: 9, mode: 'tool' });
  assert.equal(service.snapshot().evaluations, base.evaluations + 2);
  assert.equal(service.lookup('runtime/unit-bad'), null);

  // 8. 缺省 mode 的记录按 intrinsic 计入，并归一化。
  sdk.appendPluginRecord(session, RECORD_TYPE, { unitId: 'runtime/unit-default', score: 4 });
  const snap3 = service.snapshot();
  assert.equal(snap3.evaluations, base.evaluations + 3);
  assert.equal(snap3.intrinsicCalls, base.intrinsicCalls + 2);
  assert.equal(service.lookup('runtime/unit-default'), 0.75);

  // 9. 约束感知价值：V'(m,R) = V + λ·ΣS(r)。
  const v = service.scoreRoute(0.1, [{ id: 'runtime/unit-a', score: 5 }, { id: 'runtime/unit-b', score: 1 }]);
  assert.equal(v, 0.1 + 2 * (1 + 0));

  // 10. 拒绝路径。
  assert.throws(() => service.recordEvaluation('runtime/unit-c', 9, 'tool'), RangeError);
  assert.throws(() => service.recordEvaluation('', 3, 'tool'), TypeError);
  assert.equal(service.snapshot().evaluations, base.evaluations + 3);

  // 11. 校准、模式与预算。
  assert.equal(service.calibrate(0), 5);
  assert.equal(service.calibrate(1), 1);
  assert.equal(service.selectMode({ requiresToolEvidence: true }), 'tool');
  assert.equal(service.selectMode({}), 'intrinsic');
  assert.equal(service.shouldUseDefault(), service.snapshot().evaluations >= 300);

  // 12. 真实 systemPrompt 上下文：状态行进入运行期上下文，并随评估更新。
  const assembly = await ctx.systemPrompt.assemble({});
  const context = assembly.contexts.find((entry) => entry.name === CONTEXT_NAME);
  assert.ok(context, 'status context registered on systemPrompt');
  const before = service.renderStatus();
  assert.ok(!String(context.text).includes('\n'), 'status context stays a single line');
  assert.ok(String(context.text).includes(`evaluations=${service.snapshot().evaluations}`));
  sdk.appendPluginRecord(session, RECORD_TYPE, { unitId: 'runtime/unit-d', score: 3, mode: 'intrinsic' });
  const after = service.renderStatus();
  assert.notEqual(after, before);
  assert.ok(after.includes(`evaluations=${service.snapshot().evaluations}`));

  return service;
}
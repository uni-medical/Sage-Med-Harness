// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  zeroNaFraction,
  verifyParametersNonAgent,
  applyAgentReview,
  pearson,
  decorrelateByPearson,
  jaccard,
  decorrelateByJaccard,
  benjaminiHochberg,
  benjaminiHochbergByEndpoint,
  median,
  mad,
  kruskalWallis,
  detectBatchEffects,
  temporalFilters,
  chainAggressiveness,
  codeFeedbackDecision,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'spark-eval-feedback');
  assert.deepEqual(inject, []);
});

test('zeroNaFraction counts null/undefined/NaN/0', () => {
  assert.equal(zeroNaFraction([0, null, undefined, NaN, 1, 2]), 4 / 6);
  assert.equal(zeroNaFraction([]), 1);
  assert.equal(zeroNaFraction([1, 2, 3]), 0);
});

test('verifyParametersNonAgent excludes >80% zero/NA', () => {
  // 阈值是严格大于：恰好 80% 仍保留，超过 80% 才剔除。
  const res = verifyParametersNonAgent({
    boundary: [0, 0, 0, 0, 1],
    b: [1, 2, 3, 4, 5],
    c: [0, 0, 0, 0, 0],
    over: [0, 0, 0, 0, 1, 0],
  });
  assert.deepEqual(res.verified, ['b', 'boundary']);
  assert.deepEqual(res.excluded.map((e) => e.parameter), ['c', 'over']);
  assert.equal(res.excluded.find((e) => e.parameter === 'over').fraction, 5 / 6);
  assert.equal(res.excluded.find((e) => e.parameter === 'c').fraction, 1);
});

test('verifyParametersNonAgent rejects bad threshold', () => {
  assert.throws(() => verifyParametersNonAgent({}, { threshold: 2 }), RangeError);
  assert.throws(() => verifyParametersNonAgent(null), TypeError);
});

test('applyAgentReview merges exclusions', () => {
  const base = verifyParametersNonAgent({ a: [1, 2], b: [1, 2], c: [0, 0, 0, 0, 0] });
  const merged = applyAgentReview(base, [{ parameter: 'a', reason: 'non-normalized' }]);
  assert.deepEqual(merged.verified, ['b']);
  assert.equal(merged.excluded.find((e) => e.parameter === 'a').reason, 'non-normalized');
});

test('pearson basic', () => {
  assert.equal(pearson([1, 2, 3], [2, 4, 6]), 1);
  assert.equal(pearson([1, 2, 3], [3, 2, 1]), -1);
  assert.equal(pearson([1, 1, 1], [1, 2, 3]), 0);
  assert.throws(() => pearson([1], [1, 2]), RangeError);
});

test('decorrelateByPearson keeps one per cluster', () => {
  const res = decorrelateByPearson({
    a: [1, 2, 3, 4],
    b: [2, 4, 6, 8],
    c: [1, 4, 2, 3],
  }, { threshold: 0.9 });
  assert.deepEqual(res.kept, ['a', 'c']);
  assert.deepEqual(res.removed.map((r) => r.parameter), ['b']);
  assert.equal(res.clusterCount, 2);
  // 判定用 |r|：强反相关同样视为同一簇。
  const mirrored = decorrelateByPearson({ x: [1, 2, 3, 4], y: [4, 3, 2, 1] }, { threshold: 0.9 });
  assert.deepEqual(mirrored.kept, ['x']);
  assert.deepEqual(mirrored.removed.map((r) => r.parameter), ['y']);
});

test('jaccard basic', () => {
  assert.equal(jaccard([1, 2, 3], [1, 2, 3]), 1);
  assert.equal(jaccard([1, 2], [3, 4]), 0);
  assert.equal(jaccard([1, 2, 3], [2, 3, 4]), 2 / 4);
});

test('decorrelateByJaccard threshold 0.85', () => {
  const res = decorrelateByJaccard({
    a: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    b: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    c: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
  });
  assert.deepEqual(res.kept, ['a', 'c']);
  assert.deepEqual(res.removed.map((r) => r.parameter), ['b']);
});

test('benjaminiHochberg known example', () => {
  const res = benjaminiHochberg([0.01, 0.02, 0.03, 0.04, 0.05], 0.05);
  assert.deepEqual(res.rejected, [0, 1, 2, 3, 4]);
  assert.ok(Math.abs(res.adjusted[0] - 0.05) < 1e-12);
  assert.equal(res.threshold, 0.05);
});

test('benjaminiHochberg rejects nothing for large p', () => {
  const res = benjaminiHochberg([0.9, 0.95, 0.99], 0.05);
  assert.deepEqual(res.rejected, []);
  assert.equal(res.threshold, 0);
});

test('benjaminiHochbergByEndpoint separates endpoints', () => {
  const res = benjaminiHochbergByEndpoint({ os: [0.01, 0.02], pfs: [0.9, 0.95] }, 0.05);
  assert.deepEqual(res.os.rejected, [0, 1]);
  assert.deepEqual(res.pfs.rejected, []);
});

test('median and mad', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(mad([1, 2, 3, 4, 5]), 1);
});

test('kruskalWallis detects shift', () => {
  const res = kruskalWallis([[1, 2, 3], [10, 11, 12]]);
  assert.ok(res.H > 3);
  assert.ok(res.epsilonSquared > 0.5);
});

test('detectBatchEffects flags >2 normalized median diff', () => {
  // 归一化分母是合并样本的 MAD；偏移项目样本稀疏时 MAD 为 0，差值即判为超出阈值。
  const res = detectBatchEffects({
    stable: { p1: [1, 2, 3, 4, 5], p2: [1, 2, 3, 4, 5] },
    shifted: { p1: [1, 1, 1, 1, 1, 1, 1, 1, 1], p2: [100] },
  });
  assert.deepEqual(res.excluded, ['shifted']);
  assert.deepEqual(res.mild, []);
  assert.ok(res.results.find((r) => r.parameter === 'stable').status === 'ok');
  assert.equal(res.results.find((r) => r.parameter === 'shifted').globalMad, 0);
});

test('temporalFilters passes strong directional pair', () => {
  const res = temporalFilters({ n00: 0, n01: 2, n10: 40, n11: 40 });
  assert.equal(res.support, true);
  assert.equal(res.directionality, true);
  assert.equal(res.conditionalNecessity, true);
  assert.equal(res.sufficiency, true);
  assert.equal(res.pass, true);
});

test('temporalFilters rejects weak support', () => {
  const res = temporalFilters({ n00: 0, n01: 2, n10: 40, n11: 5 });
  assert.equal(res.support, false);
  assert.equal(res.pass, false);
});

test('temporalFilters rejects high sufficiency', () => {
  // suff = n11/(n10+n11) 超过 suffMax(0.8) 表示前件过于普遍，不满足充分性上限。
  const res = temporalFilters({ n00: 0, n01: 2, n10: 2, n11: 40 });
  assert.ok(res.suff > 0.8);
  assert.equal(res.sufficiency, false);
  assert.equal(res.pass, false);
});

test('chainAggressiveness requires both ratio families', () => {
  assert.equal(chainAggressiveness({ path1: 6, rr1: 3 }).pass, true);
  assert.equal(chainAggressiveness({ path1: 6, rr1: 1 }).pass, false);
  assert.equal(chainAggressiveness({ path1: 1, rr1: 3 }).pass, false);
});

test('codeFeedbackDecision retries then fails', () => {
  assert.equal(codeFeedbackDecision(0, { ok: true }).action, 'accept');
  assert.equal(codeFeedbackDecision(0, { ok: false, error: 'boom' }).action, 'retry');
  assert.equal(codeFeedbackDecision(2, { ok: false, error: 'boom' }).action, 'fail');
  assert.equal(codeFeedbackDecision(0, { ok: false, elapsedMs: 70000 }).reason, 'timeout');
  assert.equal(codeFeedbackDecision(2, { ok: false, elapsedMs: 70000 }).action, 'fail');
});

test('apply registers service and records native session events', () => {
  const provided = {};
  const handlers = [];
  const ctx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers.push({ evt, fn }); },
  };
  const svc = apply(ctx, {});
  assert.ok(provided.sparkEval);
  assert.equal(handlers[0].evt, 'session/event');
  const session = { id: 's1' };
  const emit = (event) => handlers[0].fn(session, event);
  // 会话创建阶段的权限/沙箱/审批配置记录不是评测状态，不能凭它们伪造快照。
  emit({ type: 'permission/preset', data: { preset: 'workspace-write' } });
  emit({ type: 'sandbox/mode', data: { mode: 'workspace-write' } });
  emit({ type: 'approval/policy', data: { policy: 'ask' } });
  assert.equal(svc.snapshot('s1'), null);
  assert.deepEqual(svc.listSessions(), []);
  emit({ type: 'turn/start', data: { turn: 0 } });
  emit({ type: 'step/start', data: { turn: 0, step: 0 } });
  // 原生 tool/call 的实参是 JSON 字符串，必须参与重复判定签名。
  emit({ type: 'tool/call', data: { turn: 0, step: 0, callId: 'c1', name: 'bash', arguments: '{"command":"exit 7","description":"a"}' } });
  emit({ type: 'tool/call', data: { turn: 0, step: 1, callId: 'c2', name: 'bash', arguments: '{"command":"exit 7","description":"a"}' } });
  emit({ type: 'tool/call', data: { turn: 0, step: 2, callId: 'c3', name: 'bash', arguments: '{"command":"printf ok","description":"b"}' } });
  emit({ type: 'tool/result', data: { turn: 0, step: 0, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '[exit code: 7]' }] } } });
  emit({ type: 'tool/result', data: { turn: 0, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: '[exit code: 7]' }] } } });
  emit({ type: 'tool/result', data: { turn: 0, step: 2, message: { role: 'tool', toolCallId: 'c3', content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] } } });
  emit({ type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } });
  const snap = svc.snapshot('s1');
  assert.equal(snap.events, 9);
  assert.equal(snap.turnStarts, 1);
  assert.equal(snap.turnEnds, 1);
  assert.equal(snap.stepStarts, 1);
  assert.equal(snap.toolCalls, 3);
  assert.equal(snap.repeatedToolCalls, 1);
  assert.equal(snap.toolFailures, 2);
  assert.equal(snap.feedback.filter((f) => f.kind === 'tool-failure').length, 2);
  assert.equal(snap.feedback.filter((f) => f.kind === 'repeated-tool-call').length, 1);
  // 重复调用不同实参、以及仅名称相同，都不算重复。
  let otherHandler;
  const other = apply({ provide() {}, on(evt, fn) { otherHandler = fn; } }, {});
  const emitOther = (event) => otherHandler({ id: 's2' }, event);
  emitOther({ type: 'tool/call', data: { callId: 'd1', name: 'bash', arguments: '{"command":"a"}' } });
  emitOther({ type: 'tool/call', data: { callId: 'd2', name: 'bash', arguments: '{"command":"b"}' } });
  assert.equal(other.snapshot('s2').repeatedToolCalls, 0);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get available');
  const svc = ctx.reflect.get('sparkEval');
  assert.ok(svc, 'sparkEval service must be registered by this plugin');

  // 真实 session（非伪造 ctx）：观察原生事件形状。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string', 'real session created');
  // 真实 DSH 在 agents.create 阶段先写入会话配置记录：这些不是评测活动，快照必须仍为空。
  session.append('permission/preset', { preset: 'workspace-write' });
  session.append('sandbox/mode', { mode: 'workspace-write' });
  session.append('approval/policy', { policy: 'ask' });
  assert.equal(svc.snapshot(session.id), null, 'provisioning records alone must not fabricate evaluation state');
  const appended = [
    ['turn/start', { turn: 0 }],
    ['step/start', { turn: 0, step: 0 }],
    ['tool/call', { turn: 0, step: 0, callId: 'self-test-fail', name: 'bash', arguments: JSON.stringify({ command: 'exit 7', description: 'deliberately failing command' }) }],
    ['tool/result', { turn: 0, step: 0, message: { id: 'self-test-result-1', role: 'tool', source: { kind: 'tool', callId: 'self-test-fail' }, toolCallId: 'self-test-fail', content: [{ type: 'text', text: 'command failed\n[exit code: 7]' }] } }, { surfaceOp: 'append' }],
    ['tool/call', { turn: 0, step: 1, callId: 'self-test-ok', name: 'bash', arguments: JSON.stringify({ command: 'printf ok-distinct', description: 'a different command' }) }],
    ['tool/result', { turn: 0, step: 1, message: { id: 'self-test-result-2', role: 'tool', source: { kind: 'tool', callId: 'self-test-ok' }, toolCallId: 'self-test-ok', content: [{ type: 'text', text: 'ok-distinct\n[exit code: 0]' }] } }, { surfaceOp: 'append' }],
    ['step/end', { turn: 0, step: 0 }],
    ['turn/end', { turn: 0, reason: { kind: 'completed' } }],
  ];
  for (const [type, data, opts] of appended) {
    if (opts === undefined) session.append(type, data);
    else session.append(type, data, opts);
  }

  const snap = svc.snapshot(session.id);
  assert.ok(snap, 'snapshot exists for a real session');
  assert.equal(snap.events, appended.length, 'every activity event observed, provisioning records excluded');
  assert.equal(snap.turnStarts, 1, 'turn/start observed');
  assert.equal(snap.turnEnds, 1, 'turn/end observed');
  assert.equal(snap.stepStarts, 1, 'step/start observed');
  assert.equal(snap.stepEnds, 1, 'step/end observed');
  assert.equal(snap.toolCalls, 2, 'both tool calls observed');
  assert.equal(snap.repeatedToolCalls, 0, 'different arguments are not repeats');
  assert.equal(snap.toolFailures, 1, 'nonzero exit detected from tool/result');
  assert.ok(Array.isArray(snap.feedback), 'feedback is an array');
  assert.equal(snap.feedback.length, 1, 'one feedback record from the failed call');
  assert.equal(snap.feedback[0].kind, 'tool-failure');
  assert.equal(snap.feedback[0].exitCode, 7);
  assert.equal(svc.snapshot('session-that-never-existed'), null, 'unknown session has no snapshot');
  assert.ok(svc.listSessions().includes(session.id), 'session listed');

  // 机制断言：参数验证、BH-FDR、批效应。
  const verified = svc.verifyParametersNonAgent({ clean: [1, 2, 3], boundary: [0, 0, 0, 0, 1], over: [0, 0, 0, 0, 1, 0] });
  assert.deepEqual(verified.verified, ['boundary', 'clean']);
  assert.deepEqual(verified.excluded.map((e) => e.parameter), ['over']);
  assert.throws(() => svc.verifyParametersNonAgent(null), TypeError);
  assert.throws(() => svc.verifyParametersNonAgent({}, { threshold: 2 }), RangeError);
  assert.throws(() => svc.temporalFilters({ n00: -1, n01: 0, n10: 0, n11: 0 }), RangeError);

  const bh = svc.benjaminiHochberg([0.01, 0.02, 0.03], 0.05);
  assert.deepEqual(bh.rejected, [0, 1, 2]);
  const endpoint = svc.benjaminiHochbergByEndpoint({ os: [0.01, 0.02], pfs: [0.9, 0.95] }, 0.05);
  assert.deepEqual(endpoint.os.rejected, [0, 1]);
  assert.deepEqual(endpoint.pfs.rejected, []);

  const batch = svc.detectBatchEffects({ s: { a: [1, 2, 3], b: [1, 2, 3] } });
  assert.equal(batch.excluded.length, 0);
  const merged = svc.applyAgentReview(verified, [{ parameter: 'clean', reason: 'non-normalized' }]);
  assert.deepEqual(merged.verified, ['boundary']);
  assert.equal(svc.codeFeedbackDecision(0, { ok: false, error: 'boom' }).action, 'retry');
  assert.equal(svc.codeFeedbackDecision(2, { ok: false, error: 'boom' }).action, 'fail');
}

// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  susScore, susAdjective, susSummary, cohensDz, rmAnova, holmAdjust,
  pairedComparisons, classifyFeedback, summarizeFeedback, apply, name, inject,
  createSessionRecord, trackEvent,
} from './index.mjs';

test('susScore standard scoring', () => {
  assert.equal(susScore([5,1,5,1,5,1,5,1,5,1]), 100);
  assert.equal(susScore([1,5,1,5,1,5,1,5,1,5]), 0);
  assert.equal(susScore([3,3,3,3,3,3,3,3,3,3]), 50);
  // 奇偶项规则的实际计分值
  assert.equal(susScore([4,2,5,1,3,2,4,2,5,1]), 82.5);
});

test('susScore rejects bad input', () => {
  assert.throws(() => susScore([1,2,3]), TypeError);
  assert.throws(() => susScore([0,1,1,1,1,1,1,1,1,1]), RangeError);
  assert.throws(() => susScore([6,1,1,1,1,1,1,1,1,1]), RangeError);
  assert.throws(() => susScore([1.5,1,1,1,1,1,1,1,1,1]), RangeError);
});

test('susAdjective boundaries', () => {
  assert.equal(susAdjective(85), 'excellent');
  assert.equal(susAdjective(86), 'excellent');
  assert.equal(susAdjective(84.9), 'good');
  assert.equal(susAdjective(82.5), 'good');
  assert.equal(susAdjective(72), 'good');
  assert.equal(susAdjective(71.9), 'ok');
  assert.equal(susAdjective(52), 'ok');
  assert.equal(susAdjective(51.9), 'poor');
  assert.throws(() => susAdjective(-1), RangeError);
  assert.throws(() => susAdjective('x'), TypeError);
});

test('susSummary mean/sd/ci', () => {
  const s = susSummary([80, 90, 100]);
  assert.equal(s.n, 3);
  assert.equal(s.mean, 90);
  assert.ok(Math.abs(s.sd - 10) < 1e-9);
  assert.equal(s.adjective, 'excellent');
  assert.ok(s.ci95[0] < s.mean && s.mean < s.ci95[1]);
  const home = susSummary([85, 87.5, 90]);
  assert.equal(home.mean, 87.5);
  assert.equal(home.adjective, 'excellent');
  assert.throws(() => susSummary([]), TypeError);
});

test('cohensDz known value', () => {
  // diffs = [1,1,1,1] -> sd 0 -> 0
  assert.equal(cohensDz([2,3,4,5],[1,2,3,4]), 0);
  // diffs = [2,4] mean 3, sd sqrt(2) -> 3/sqrt(2)
  const d = cohensDz([3,5],[1,1]);
  assert.ok(Math.abs(d - 3 / Math.SQRT2) < 1e-9);
  assert.ok(Math.abs(cohensDz([5,7,9],[1,1,1]) - 3) < 1e-12);
  assert.throws(() => cohensDz([1],[1,2]), TypeError);
});

test('rmAnova detects clear effect', () => {
  const m = [[10,5,1],[9,4,2],[11,6,1],[10,5,0]];
  const r = rmAnova(m);
  assert.ok(r.F > 10);
  assert.equal(r.dfBetween, 2);
  assert.equal(r.dfError, 6);
  assert.throws(() => rmAnova([[1,2],[1]]), TypeError);
});

test('rmAnova sphericity flag', () => {
  const m = [[1,2,3],[2,3,4],[3,4,5]];
  const r = rmAnova(m);
  assert.equal(r.sphericityOk, true);
  assert.equal(r.ggEpsilon, 1);
});

test('rmAnova non-spherical matrix applies Greenhouse-Geisser', () => {
  const r = rmAnova([[1,1,1],[2,3,5],[3,4,9],[4,6,10]]);
  assert.equal(r.dfBetween, 2);
  assert.equal(r.dfError, 6);
  assert.ok(Number.isFinite(r.F) && r.F > 0);
  assert.equal(r.sphericityOk, false);
  assert.ok(r.ggEpsilon > 0 && r.ggEpsilon < 1);
  assert.equal(r.correctedDfBetween, r.dfBetween * r.ggEpsilon);
  assert.ok(Math.abs(r.correctedDfError - r.dfError * r.ggEpsilon) < 1e-9);
});

test('holmAdjust monotone and bounded', () => {
  const adj = holmAdjust([0.01, 0.04, 0.03]);
  assert.equal(adj.length, 3);
  assert.ok(adj[0] <= adj[2] + 1e-12);
  assert.ok(adj.every((p) => p >= 0 && p <= 1));
  const exact = holmAdjust([0.01, 0.03, 0.02]);
  assert.ok(Math.abs(exact[0] - 0.03) < 1e-12);
  assert.ok(Math.abs(exact[1] - 0.04) < 1e-12);
  assert.ok(Math.abs(exact[2] - 0.04) < 1e-12);
  assert.throws(() => holmAdjust([]), TypeError);
  assert.throws(() => holmAdjust([1.2]), RangeError);
  assert.throws(() => holmAdjust([-0.1]), RangeError);
  assert.throws(() => holmAdjust([Number.NaN]), RangeError);
});

test('pairedComparisons returns pairs with holm', () => {
  const m = [[10,5,1],[9,4,2],[11,6,1],[10,5,0]];
  const pairs = pairedComparisons(m);
  assert.equal(pairs.length, 3);
  for (const p of pairs) {
    assert.ok(p.pHolm >= p.p - 1e-12);
    assert.ok(p.pHolm >= 0 && p.pHolm <= 1);
    assert.ok(p.p >= 0 && p.p <= 1);
    assert.ok(typeof p.dz === 'number');
  }
});

test('pairedComparisons zero-variance pairing stays in 0..1', () => {
  // 第 0/1 列差值恒为 5：se = 0，不得让正态近似产生 p > 1。
  const m = [[10,5,1],[9,4,2],[11,6,1],[10,5,0]];
  const pairs = pairedComparisons(m);
  const flat = pairs.find((p) => p.from === 0 && p.to === 1);
  assert.ok(flat, 'pair (0,1) must exist');
  assert.equal(flat.meanDiff, 5);
  assert.equal(flat.p, 1, 'zero-variance pair must report p = 1');
  assert.ok(flat.pHolm >= 0 && flat.pHolm <= 1);
  // 常量矩阵：所有配对零方差，全部 p = 1
  const constant = pairedComparisons([[2,2,2],[3,3,3],[4,4,4]]);
  assert.ok(constant.every((p) => p.p === 1 && p.pHolm === 1));
});

/* ---------------- 会话事件累计（真实宿主载荷形状） ---------------- */

test('trackEvent counts real host tool/call payloads from event.data', () => {
  const rec = createSessionRecord('session-a', 1000);
  trackEvent(rec, { type: 'turn/start', data: { turn: 1 } });
  trackEvent(rec, { type: 'step/start', data: { turn: 1, step: 1 } });
  trackEvent(rec, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"true"}' } });
  trackEvent(rec, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c2', name: 'bash', arguments: '{"command":"true"}' } });
  trackEvent(rec, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c3', name: 'read', arguments: '{"file_path":"probe.txt"}' } });
  trackEvent(rec, { type: 'step/end', data: { turn: 1, step: 1 } });
  trackEvent(rec, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(rec.events, 7, 'every published activity event is counted once');
  assert.equal(rec.turns, 1);
  assert.equal(rec.steps, 1);
  assert.equal(rec.toolCalls, 3);
  assert.equal(rec.repeatedCalls, 1, 'only the identical consecutive bash call is repeated');
  assert.equal(rec.toolFailures, 0);
});

test('trackEvent ignores creation-time policy bootstrap events', () => {
  const rec = createSessionRecord('session-bootstrap', 0);
  trackEvent(rec, { type: 'permission/preset', data: { preset: 'workspace' } });
  trackEvent(rec, { type: 'sandbox/mode', data: { mode: 'workspace-write' } });
  trackEvent(rec, { type: 'approval/policy', data: { policy: 'always' } });
  assert.equal(rec.events, 0, 'policy snapshot events are not agent activity');
  trackEvent(rec, { type: 'turn/start', data: { turn: 1 } });
  assert.equal(rec.events, 1);
});

test('trackEvent does not treat adjacent different tools as repeats', () => {
  const rec = createSessionRecord('session-b', 0);
  trackEvent(rec, { type: 'tool/call', data: { name: 'read', arguments: '{"file_path":"a.txt"}' } });
  trackEvent(rec, { type: 'tool/call', data: { name: 'bash', arguments: '{"command":"true"}' } });
  trackEvent(rec, { type: 'tool/call', data: { name: 'read', arguments: '{"file_path":"b.txt"}' } });
  assert.equal(rec.toolCalls, 3);
  assert.equal(rec.repeatedCalls, 0);
});

test('trackEvent counts real tool failures from tool/result.message.isError', () => {
  const rec = createSessionRecord('session-c', 0);
  trackEvent(rec, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ENOENT' }], isError: true },
    },
  });
  assert.equal(rec.toolFailures, 1);
  trackEvent(rec, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'ok' }], isError: false },
    },
  });
  assert.equal(rec.toolFailures, 1, 'successful result must not increase failures');
});

test('trackEvent tolerates legacy payload shape without double counting', () => {
  const rec = createSessionRecord('session-d', 0);
  trackEvent(rec, { type: 'tool/call', payload: { name: 'bash', arguments: '{}' } });
  assert.equal(rec.toolCalls, 1);
});

test('classifyFeedback categories', () => {
  const h = classifyFeedback('The interface was easy and intuitive but the robot finished speaking while the site still talking');
  assert.ok(h.usability >= 2);
  assert.ok(h.coordination >= 1);
  const mixed = classifyFeedback(
    'The dashboard was intuitive, but the robot was not synchronized with the website; please add a dark mode.',
  );
  assert.equal(mixed.usability, 1);
  assert.equal(mixed.coordination, 1);
  assert.equal(mixed.technical, 0);
  assert.equal(mixed.improvement, 1);
  assert.throws(() => classifyFeedback(42), TypeError);
});

test('summarizeFeedback totals', () => {
  const s = summarizeFeedback(['easy to use', 'upload failed', '']);
  assert.equal(s.total, 3);
  assert.equal(s.classified, 2);
  assert.ok(s.totals.usability >= 1);
  assert.ok(s.totals.technical >= 1);
  const richer = summarizeFeedback([
    'The dashboard was intuitive, but the robot was not synchronized with the website; please add a dark mode.',
    'The upload failed with an error and the app crashed',
    '',
  ]);
  assert.equal(richer.total, 3);
  assert.equal(richer.classified, 2);
  assert.ok(richer.totals.technical >= 2);
  assert.ok(richer.totals.improvement >= 1);
});

test('plugin exports', () => {
  assert.equal(name, 'dart-eval-feedback');
  assert.deepEqual(inject, []);
});

/* ---------------- 真实宿主行为检查 ---------------- */

export async function runtimeCheck(ctx, assert) {
  // 使用传入的真实 Profile 与真实 Session；不创建假 ctx。
  const svc = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('dartEvalFeedback')
    : ctx.dartEvalFeedback;
  assert.ok(svc && typeof svc === 'object', 'service must be registered via ctx.provide');
  for (const method of [
    'report', 'listSessions', 'susScore', 'susAdjective', 'susSummary', 'rmAnova',
    'holmAdjust', 'pairedComparisons', 'cohensDz', 'classifyFeedback', 'summarizeFeedback',
  ]) {
    assert.equal(typeof svc[method], 'function', `service must expose ${method}()`);
  }

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.equal(typeof session.header?.cwd, 'string', 'real Session must carry a real cwd header');

  // 真实宿主在 append 时同步派发 session/event；观察者累计这些事件。
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'runtime-call-1', name: 'bash', arguments: '{"command":"true"}',
  });
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'runtime-call-2', name: 'bash', arguments: '{"command":"true"}',
  });
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'runtime-call-3', name: 'read', arguments: '{"file_path":"probe.txt"}',
  });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  await new Promise((r) => setTimeout(r, 50));

  const report = svc.report(session.id);
  assert.ok(report, 'report for a real observed session must exist');
  assert.equal(report.sessionId, session.id);
  assert.equal(report.events, 7, 'all seven appended real events must be observed');
  assert.equal(report.turns, 1);
  assert.equal(report.steps, 1);
  assert.equal(report.toolCalls, 3);
  assert.equal(report.repeatedCalls, 1, 'identical consecutive bash call only');
  assert.equal(report.truncated, false);
  assert.ok(Number.isFinite(report.elapsedMs) && report.elapsedMs >= 0);
  assert.ok(svc.listSessions().includes(session.id));
  assert.equal(svc.report('nonexistent-session-id'), null);

  // 缺失输入路径
  assert.throws(() => svc.susScore([1, 2]), TypeError);
  assert.throws(() => svc.cohensDz([1], [1, 2]), TypeError);
  assert.throws(() => svc.classifyFeedback(42), TypeError);

  // 与默认行为不同的实际结果：SUS 计分
  assert.equal(svc.susScore([5,1,5,1,5,1,5,1,5,1]), 100);
  assert.equal(svc.susScore([4,2,5,1,3,2,4,2,5,1]), 82.5);
  assert.equal(svc.susAdjective(90), 'excellent');
}
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  SERVICE_NAME,
  severityOfNrs,
  escalationPredicates,
  cohenKappa,
  summarizeTrace,
  aggregateMetrics,
  ablationDelta,
  classifyFailures,
  improvementBacklog,
  DEFAULT_FAILURE_CATEGORIES,
} from './index.mjs';

// ---- 元数据 ----
test('plugin metadata declares an observation-only extension', () => {
  assert.equal(name, 'fracture-eval-feedback');
  assert.deepEqual(inject, []);
  assert.equal(SERVICE_NAME, 'fractureEvalFeedbackService');
  assert.equal(typeof apply, 'function');
  assert.ok(DEFAULT_FAILURE_CATEGORIES.includes('tool-orchestration'));
  assert.equal(DEFAULT_FAILURE_CATEGORIES.length, 6);
});

// ---- NRS 分箱 ----
test('severityOfNrs follows the paper bins and rejects out-of-range input', () => {
  assert.equal(severityOfNrs(1), 'mild');
  assert.equal(severityOfNrs(3), 'mild');
  assert.equal(severityOfNrs(4), 'moderate');
  assert.equal(severityOfNrs(6), 'moderate');
  assert.equal(severityOfNrs(7), 'severe');
  assert.equal(severityOfNrs(10), 'severe');
  assert.throws(() => severityOfNrs(0), RangeError);
  assert.throws(() => severityOfNrs(11), RangeError);
  assert.throws(() => severityOfNrs(5.5), RangeError);
});

// ---- 升级谓词 ----
test('escalationPredicates fires on each atomic predicate', () => {
  assert.equal(escalationPredicates({}).escalate, false);
  assert.equal(
    escalationPredicates({ nrs: 8, trajectory: 'worsening', daysSinceInjury: 30 }).phi1,
    true,
  );
  assert.equal(escalationPredicates({ nrs: 8, trajectory: 'worsening', daysSinceInjury: 10 }).phi1, false);
  assert.equal(escalationPredicates({ utterance: 'there is a burning sensation' }).phi2, true);
  assert.equal(escalationPredicates({ utterance: '小腿有麻木和电击感' }).phi2, true);
  assert.equal(escalationPredicates({ utterance: 'mild soreness only' }).phi2, false);
  assert.equal(escalationPredicates({ nrs: 7, phase: 'late' }).phi3, true);
  assert.equal(escalationPredicates({ nrs: 4, phase: 'late' }).phi3, false);
  assert.equal(escalationPredicates({ suddenOnsetAfterPainFree: true }).phi4, true);
});

// ---- 真实 SessionEvent 摘要：场景 A（成功完成 + 2 次失败 + 1 次重复）----
function eventsA() {
  let t = 1_700_000_000_000;
  const e = (type, data) => {
    t += 5;
    return { type, seq: 0, time: t, data };
  };
  const out = [
    e('turn/start', { turn: 1 }),
    e('user/message', {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '术后第 30 天，小腿麻木并有电击感' }],
    }),
    e('assistant/message', {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '我来查看影像与日志。' }] },
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }),
    e('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: { command: 'ls' } }),
    e('tool/result', {
      turn: 1,
      step: 1,
      message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: '[exit code: 3]' }] },
    }),
    e('assistant/message', {
      turn: 1,
      step: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: '再确认一次。' }] },
    }),
    e('tool/call', { turn: 1, step: 2, callId: 'call-2', name: 'bash', arguments: { command: 'ls' } }),
    e('tool/result', {
      turn: 1,
      step: 2,
      message: { role: 'tool', toolCallId: 'call-2', content: [{ type: 'text', text: '[exit code: 3]' }] },
    }),
    e('assistant/message', {
      turn: 1,
      step: 3,
      message: { role: 'assistant', content: [{ type: 'text', text: '换一个命令。' }] },
    }),
    e('tool/call', { turn: 1, step: 3, callId: 'call-3', name: 'bash', arguments: { command: 'pwd' } }),
    e('tool/result', {
      turn: 1,
      step: 3,
      message: { role: 'tool', toolCallId: 'call-3', content: [{ type: 'text', text: '[exit code: 0]\n/tmp' }] },
    }),
    e('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ];
  return out.map((ev, i) => ({ ...ev, seq: i + 1 }));
}

// ---- 场景 B：未完成、无 turn/end、1 次失败 ----
function eventsB() {
  let t = 1_700_000_100_000;
  const e = (type, data) => {
    t += 5;
    return { type, seq: 0, time: t, data };
  };
  return [
    e('turn/start', { turn: 1 }),
    e('tool/call', { turn: 1, step: 1, callId: 'call-9', name: 'bash', arguments: { command: 'cat missing' } }),
    e('tool/result', {
      turn: 1,
      step: 1,
      message: { role: 'tool', toolCallId: 'call-9', content: [{ type: 'text', text: '[exit code: 1]' }] },
    }),
  ].map((ev, i) => ({ ...ev, seq: i + 1 }));
}

test('summarizeTrace reads the real {time,data} SessionEvent contract', () => {
  const s = summarizeTrace(eventsA());
  assert.equal(s.turnStarts, 1);
  assert.equal(s.completedTurns, 1);
  assert.equal(s.toolCallCount, 3);
  assert.equal(s.toolResultCount, 3);
  assert.equal(s.failedToolCalls, 2);
  assert.equal(s.repeatedToolCalls, 1);
  assert.equal(s.tokens, 15);
  assert.ok(s.elapsedMs >= 50, 'elapsed must come from event.time');
  assert.equal(s.completed, true);
  assert.equal(s.escalationGateHit, true);

  const b = summarizeTrace(eventsB());
  assert.equal(b.failedToolCalls, 1);
  assert.equal(b.completed, false);
  assert.equal(b.escalationGateHit, false);
});

test('summarizeTrace ignores [exit code: 0] and isError results count as failures', () => {
  const ok = summarizeTrace([
    {
      type: 'tool/result',
      time: 1,
      data: { message: { role: 'tool', content: [{ type: 'text', text: '[exit code: 0] all good' }] } },
    },
  ]);
  assert.equal(ok.failedToolCalls, 0);
  const isErr = summarizeTrace([
    { type: 'tool/result', time: 1, data: { message: { role: 'tool', isError: true, content: [] } } },
  ]);
  assert.equal(isErr.failedToolCalls, 1);
});

test('repeatedToolCalls normalizes argument key order but keeps value differences', () => {
  const s = summarizeTrace([
    { type: 'tool/call', time: 1, data: { name: 'bash', arguments: { a: 1, b: 2 } } },
    { type: 'tool/call', time: 2, data: { name: 'bash', arguments: { b: 2, a: 1 } } },
    { type: 'tool/call', time: 3, data: { name: 'bash', arguments: { b: 2, a: 9 } } },
  ]);
  assert.equal(s.toolCallCount, 3);
  assert.equal(s.repeatedToolCalls, 1);
});

test('aggregateMetrics exposes completion, tool success, repeats, escalation, tokens and time', () => {
  const full = aggregateMetrics([
    { sessionId: 'a', group: 'full', summary: summarizeTrace(eventsA()) },
  ]);
  assert.equal(full.scenarioCount, 1);
  assert.equal(full.taskCompletionRate, 1);
  assert.equal(full.toolCallSuccessRate, 1 / 3);
  assert.equal(full.repeatedToolCallRate, 1 / 3);
  assert.equal(full.escalationGateHitRate, 1);
  assert.equal(full.totalTokens, 15);
  assert.ok(full.totalElapsedMs >= 50);

  const ablated = aggregateMetrics([
    { sessionId: 'b', group: 'ablated', summary: summarizeTrace(eventsB()) },
  ]);
  assert.equal(ablated.taskCompletionRate, 0);
  assert.equal(ablated.toolCallSuccessRate, 0);
  assert.equal(ablated.escalationGateHitRate, 0);

  assert.throws(() => aggregateMetrics([]), TypeError);
});

test('ablationDelta reports numeric deltas instead of nulls', () => {
  const full = aggregateMetrics([{ sessionId: 'a', group: 'full', summary: summarizeTrace(eventsA()) }]);
  const ablated = aggregateMetrics([{ sessionId: 'b', group: 'ablated', summary: summarizeTrace(eventsB()) }]);
  const delta = ablationDelta(full, ablated);
  assert.equal(delta.taskCompletionRate, -1);
  assert.equal(delta.toolCallSuccessRate, -1 / 3);
  assert.equal(delta.repeatedToolCallRate, -1 / 3);
  assert.equal(delta.escalationGateHitRate, -1);
});

test('legacy {type,payload,ts} records remain readable', () => {
  const s = summarizeTrace([
    { type: 'turn/start', ts: 10, payload: { turn: 1 } },
    { type: 'tool/call', ts: 20, payload: { name: 'bash', arguments: { command: 'ls' } } },
    { type: 'tool/result', ts: 30, payload: { message: { content: '[exit code: 2]' } } },
    { type: 'turn/end', ts: 40, payload: { reason: { kind: 'completed' } } },
  ]);
  assert.equal(s.toolCallCount, 1);
  assert.equal(s.failedToolCalls, 1);
  assert.equal(s.completed, true);
  assert.equal(s.elapsedMs, 30);
});

// ---- 失败分类 / 改进清单 / 一致性 ----
const THREE_FAILURES = [
  { category: 'tool-orchestration' },
  { category: 'tool-orchestration' },
  { category: 'missed-escalation' },
];

test('classifyFailures counts by category and ranks by share', () => {
  const c = classifyFailures(THREE_FAILURES, DEFAULT_FAILURE_CATEGORIES);
  assert.equal(c.total, 3);
  assert.equal(c.counts['tool-orchestration'], 2);
  assert.equal(c.counts['missed-escalation'], 1);
  assert.equal(c.ranked[0].category, 'tool-orchestration');
  assert.equal(c.ranked[0].share, 2 / 3);
  assert.throws(() => classifyFailures([{ category: 'not-a-category' }], DEFAULT_FAILURE_CATEGORIES), RangeError);
  assert.throws(() => classifyFailures(null), TypeError);
});

test('improvementBacklog only lists observed categories with a concrete action', () => {
  const backlog = improvementBacklog(classifyFailures(THREE_FAILURES, DEFAULT_FAILURE_CATEGORIES));
  assert.equal(backlog.length, 2);
  assert.equal(backlog[0].category, 'tool-orchestration');
  assert.ok(backlog[0].action.length > 0);
});

test("cohenKappa reports observed agreement and kappa", () => {
  const a = ['tool-orchestration', 'missed-escalation', 'knowledge-gap'];
  const b = ['tool-orchestration', 'missed-escalation', 'communication'];
  const k = cohenKappa(a, b, DEFAULT_FAILURE_CATEGORIES);
  assert.equal(k.observedAgreement, 2 / 3);
  // pe = 1/9 + 1/9 = 2/9, po = 2/3 => kappa = (4/9) / (7/9) = 4/7
  assert.equal(k.kappa, 4 / 7);
  assert.throws(() => cohenKappa(['x'], ['y'], DEFAULT_FAILURE_CATEGORIES), RangeError);
});

// ---- 真实 DSH 运行时检查：使用宿主给定的真实 ctx，不伪造会话或事件总线 ----
export async function runtimeCheck(ctx, check, options = {}) {
  const { entryId, role } = options || {};
  // 宿主安装探针以空 options 调用；只有显式传入 role/entryId 时才校验它们。
  if (role !== undefined) {
    check.equal(role, 'evaluationFeedback', 'role 必须是 evaluationFeedback（纯扩展，不替代原生 Agent）');
  }
  if (entryId !== undefined) {
    check.equal(typeof entryId, 'string');
    check.ok(entryId.length > 0);
  }
  check.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  check.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is required');

  const service = ctx.reflect.get(SERVICE_NAME);
  check.ok(service && typeof service.record === 'function', 'plugin must register ' + SERVICE_NAME);

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // 通过真实 host 创建会话，并只通过 session.append 写入真实 SessionEvent。
  check.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create is required');
  const sessionA = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  check.ok(sessionA && typeof sessionA.append === 'function', 'session.append is required');
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const idA = String(sessionA.id);
  const idB = String(sessionB.id);

  service.reset();
  let notifications = 0;
  const unsubscribe = service.subscribe(() => { notifications += 1; });
  service.setLabel(idA, 'scenario-a');
  service.setGroup(idA, 'full');
  service.setLabel(idB, 'scenario-b');
  service.setGroup(idB, 'ablated');

  const surface = { surfaceOp: 'append' };
  const text = (value) => [{ type: 'text', text: value }];

  // 场景 A：一次完成回合，3 次工具调用（1 次成功、2 次相同失败），15 tokens。
  sessionA.append('turn/start', { turn: 1 });
  sessionA.append('user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: text('术后第 30 天，小腿麻木并有电击感'),
  }, surface);
  sessionA.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: text('我来检查。') },
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  }, surface);
  await delay(25);
  sessionA.append('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: { command: 'ls' } });
  sessionA.append('tool/result', {
    turn: 1,
    step: 1,
    message: { role: 'tool', toolCallId: 'call-1', content: text('[exit code: 3]') },
  }, surface);
  sessionA.append('assistant/message', {
    turn: 1,
    step: 2,
    message: { role: 'assistant', content: text('再确认一次。') },
  }, surface);
  sessionA.append('tool/call', { turn: 1, step: 2, callId: 'call-2', name: 'bash', arguments: { command: 'ls' } });
  sessionA.append('tool/result', {
    turn: 1,
    step: 2,
    message: { role: 'tool', toolCallId: 'call-2', content: text('[exit code: 3]') },
  }, surface);
  sessionA.append('assistant/message', {
    turn: 1,
    step: 3,
    message: { role: 'assistant', content: text('换一个命令。') },
  }, surface);
  sessionA.append('tool/call', { turn: 1, step: 3, callId: 'call-3', name: 'bash', arguments: { command: 'pwd' } });
  sessionA.append('tool/result', {
    turn: 1,
    step: 3,
    message: { role: 'tool', toolCallId: 'call-3', content: text('[exit code: 0]\n/tmp') },
  }, surface);
  sessionA.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  await delay(5);

  const scenarioA = service.getScenario(idA);
  check.ok(scenarioA, 'scenario A must be recorded from the real session event stream');
  check.ok(Array.isArray(scenarioA.events) && scenarioA.events.length >= 12, 'scenario A must expose the raw auditable trace');
  const sA = scenarioA.summary;
  check.equal(sA.turnStarts, 1);
  check.equal(sA.toolCallCount, 3);
  check.equal(sA.toolResultCount, 3);
  check.equal(sA.failedToolCalls, 2);
  check.equal(sA.repeatedToolCalls, 1);
  check.equal(sA.tokens, 15);
  check.ok(sA.elapsedMs >= 20, 'elapsedMs must be derived from real event.time');
  check.equal(sA.completed, true);
  check.equal(sA.escalationGateHit, true, 'deterministic escalation predicate must fire on the user utterance');
  check.deepEqual(service.getEvents(idA), scenarioA.events);
  check.deepEqual(service.getTrace(idA), scenarioA.events);
  check.ok(scenarioA.events.every((ev) => typeof ev.type === 'string' && 'data' in ev), 'trace entries must keep {type,data}');

  // 场景 B：未完成、无 turn/end、1 次失败工具结果（消融组）。
  sessionB.append('turn/start', { turn: 1 });
  sessionB.append('tool/call', { turn: 1, step: 1, callId: 'call-9', name: 'bash', arguments: { command: 'cat missing' } });
  sessionB.append('tool/result', {
    turn: 1,
    step: 1,
    message: { role: 'tool', toolCallId: 'call-9', content: text('[exit code: 1]') },
  }, surface);
  await delay(5);

  const scenarioB = service.getScenario(idB);
  check.ok(scenarioB, 'scenario B must be recorded');
  check.equal(scenarioB.summary.failedToolCalls, 1);
  check.equal(scenarioB.summary.completed, false);

  // 确定性指标 + 消融
  const full = service.metrics('full');
  check.ok(full, 'full group metrics required');
  check.equal(full.scenarioCount, 1);
  check.equal(full.taskCompletionRate, 1);
  check.equal(full.toolCallSuccessRate, 1 / 3);
  check.equal(full.repeatedToolCallRate, 1 / 3);
  check.equal(full.escalationGateHitRate, 1);
  check.equal(full.totalTokens, 15);
  check.ok(full.totalElapsedMs >= 20);

  const ablated = service.metrics('ablated');
  check.ok(ablated, 'ablated group metrics required');
  check.equal(ablated.taskCompletionRate, 0);
  check.equal(ablated.toolCallSuccessRate, 0);
  check.equal(ablated.escalationGateHitRate, 0);

  const ablation = service.ablation('full', 'ablated');
  check.ok(ablation, 'ablation must be available when both groups exist');
  check.equal(ablation.delta.taskCompletionRate, -1);
  check.ok(Math.abs(ablation.delta.toolCallSuccessRate - -1 / 3) < 1e-9);
  check.ok(Math.abs(ablation.delta.repeatedToolCallRate - -1 / 3) < 1e-9);
  check.equal(service.ablation('full', 'no-such-group'), null);

  // 失败分类 / 改进清单 / 一致性
  const failures = [
    { category: 'tool-orchestration' },
    { category: 'tool-orchestration' },
    { category: 'missed-escalation' },
  ];
  const classification = service.classify(failures);
  check.equal(classification.counts['tool-orchestration'], 2);
  check.equal(classification.ranked[0].share, 2 / 3);
  const backlog = service.backlog(failures);
  check.equal(backlog.length, 2);
  check.equal(backlog[0].category, 'tool-orchestration');
  check.ok(backlog[0].action.length > 0);
  const agreement = service.agreement(
    ['tool-orchestration', 'missed-escalation', 'knowledge-gap'],
    ['tool-orchestration', 'missed-escalation', 'communication'],
  );
  check.equal(agreement.observedAgreement, 2 / 3);
  check.equal(agreement.kappa, 4 / 7);
  check.throws(() => service.classify([{ category: 'not-a-category' }]), RangeError);

  // 摘要 / 订阅 / 重置
  check.equal(typeof scenarioA.summary, 'object');
  check.ok(notifications > 0, 'subscribers must be notified on recorded events');
  check.ok(/^[0-9a-f]{64}$/.test(service.digest()), 'digest must be a sha256 hex string');
  const digestBefore = service.digest();
  check.equal(service.digest(), digestBefore, 'digest must be stable for unchanged traces');
  check.deepEqual(service.listScenarios().map((s) => s.sessionId), [idA, idB]);
  check.equal(service.metrics('no-such-group'), null);

  unsubscribe();
  const before = notifications;
  sessionB.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: text('待续') },
  }, surface);
  check.equal(notifications, before, 'unsubscribe must stop notifications');

  service.reset();
  check.equal(service.getScenario(idA), null);
  check.equal(service.getEvents(idA), null);
  check.deepEqual(service.listScenarios(), []);
  check.notEqual(service.digest(), digestBefore, 'digest must change after reset');
  check.throws(() => service.record('', { type: 'turn/start' }), TypeError);
  check.throws(() => service.subscribe('not-a-function'), TypeError);

  return {
    ok: true,
    scenarios: 2,
    traceEvents: scenarioA.events.length,
    metrics: full,
    kappa: agreement.kappa,
  };
}
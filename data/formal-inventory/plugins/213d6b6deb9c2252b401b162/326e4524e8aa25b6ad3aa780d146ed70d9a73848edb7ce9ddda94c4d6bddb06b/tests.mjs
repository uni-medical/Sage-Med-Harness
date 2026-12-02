// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  evaluateAttempt,
  permissibleMemoryTypes,
  classifyOutcome,
  buildRepairConstraintBlock,
} from './index.mjs';

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('clean attempt succeeds at threshold', () => {
  const v = evaluateAttempt({
    attempt: 1,
    requiredArtifacts: ['report.md', 'fig1.png'],
    producedArtifacts: ['report.md', 'fig1.png'],
    runtimeErrors: [],
    signals: { splitUnit: 'patient', cohortRuleConsistent: true, missingnessHandled: true, aggregationPlausible: true },
  });
  assert.equal(v.status, 'success');
  assert.equal(v.failureType, 'none');
  assert.equal(v.score, 1);
  assert.equal(v.retryable, false);
  assert.equal(v.terminal, true);
});

test('perfect metrics trigger target_leakage and retry', () => {
  const v = evaluateAttempt({
    attempt: 1,
    requiredArtifacts: ['report.md'],
    producedArtifacts: ['report.md'],
    runtimeErrors: [],
    signals: { perfectTestMetrics: true, testAuroc: 1.0, testAuprc: 1.0, validationLoss: 0.001, splitUnit: 'patient' },
  });
  assert.equal(v.status, 'needs_retry');
  assert.equal(v.failureType, 'methodological_violation');
  assert.ok(v.violatedConstraints.includes('target_leakage'));
  assert.ok(v.repairInstructions.some((r) => r.includes('train only')));
  assert.equal(v.retryable, true);
  assert.ok(v.score < 0.8);
});

test('row-level split flagged as patient_level_split', () => {
  const v = evaluateAttempt({
    attempt: 1,
    requiredArtifacts: [],
    producedArtifacts: [],
    runtimeErrors: [],
    signals: { splitUnit: 'row' },
  });
  assert.ok(v.violatedConstraints.includes('patient_level_split'));
  assert.equal(v.failureType, 'methodological_violation');
});

test('missing artifact classified as missing_artifact', () => {
  const v = evaluateAttempt({
    attempt: 1,
    requiredArtifacts: ['report.md', 'fig1.png'],
    producedArtifacts: ['report.md'],
    runtimeErrors: [],
    signals: {},
  });
  assert.equal(v.failureType, 'missing_artifact');
  assert.deepEqual(v.missingArtifacts, ['fig1.png']);
  assert.ok(v.repairInstructions.some((r) => r.includes('fig1.png')));
});

test('runtime error dominates failure type', () => {
  const v = evaluateAttempt({
    attempt: 1,
    requiredArtifacts: ['report.md'],
    producedArtifacts: [],
    runtimeErrors: ['KeyError: patient_id'],
    signals: { splitUnit: 'row' },
  });
  assert.equal(v.failureType, 'runtime_error');
  assert.ok(v.violatedConstraints.includes('patient_level_split'));
});

test('attempt at maxAttempts becomes terminal failed', () => {
  const v = evaluateAttempt(
    { attempt: 3, requiredArtifacts: ['report.md'], producedArtifacts: [], runtimeErrors: [], signals: {} },
    { maxAttempts: 3 },
  );
  assert.equal(v.status, 'failed');
  assert.equal(v.retryable, false);
  assert.equal(v.terminal, true);
});

test('explicit score below threshold is not success', () => {
  const v = evaluateAttempt(
    { attempt: 1, requiredArtifacts: [], producedArtifacts: [], runtimeErrors: [], signals: {}, score: 0.5 },
    { threshold: 0.8 },
  );
  assert.equal(v.status, 'needs_retry');
  assert.equal(v.score, 0.5);
});

test('target mismatch detected', () => {
  const v = evaluateAttempt({
    attempt: 1,
    requiredArtifacts: [],
    producedArtifacts: [],
    runtimeErrors: [],
    signals: { targetColumn: 'Outcome', analyzedTarget: 'Readmission' },
  });
  assert.ok(v.violatedConstraints.includes('target_mismatch'));
});

test('invalid observation rejected', () => {
  assert.throws(() => evaluateAttempt(null), TypeError);
  assert.throws(() => evaluateAttempt('x'), TypeError);
});

test('permissible memory types follow outcome class', () => {
  assert.deepEqual(permissibleMemoryTypes('success'), ['workflow', 'dataset_anchor', 'code_snippet']);
  assert.deepEqual(permissibleMemoryTypes('failed'), ['safeguard']);
  assert.deepEqual(permissibleMemoryTypes('recovered', ['workflow', 'dataset_anchor']), ['safeguard', 'workflow']);
  assert.throws(() => permissibleMemoryTypes('bogus'), TypeError);
});

test('classifyOutcome distinguishes success/recovered/failed', () => {
  assert.equal(classifyOutcome([{ status: 'success', violatedConstraints: [] }]), 'success');
  assert.equal(
    classifyOutcome([
      { status: 'needs_retry', violatedConstraints: ['target_leakage'] },
      { status: 'success', violatedConstraints: [] },
    ]),
    'recovered',
  );
  assert.equal(classifyOutcome([{ status: 'failed', violatedConstraints: [] }]), 'failed');
  assert.throws(() => classifyOutcome([]), TypeError);
});

test('repair constraint block is empty on success and explicit otherwise', () => {
  const ok = evaluateAttempt({ attempt: 1, requiredArtifacts: [], producedArtifacts: [], runtimeErrors: [], signals: {} });
  assert.equal(buildRepairConstraintBlock(ok), '');
  const bad = evaluateAttempt({
    attempt: 1,
    requiredArtifacts: [],
    producedArtifacts: [],
    runtimeErrors: [],
    signals: { perfectTestMetrics: true },
  });
  const block = buildRepairConstraintBlock(bad);
  assert.ok(block.includes('[repair-constraints]'));
  assert.ok(block.includes('target_leakage'));
  assert.throws(() => buildRepairConstraintBlock(null), TypeError);
});

test('apply registers prefixed service and observes events', () => {
  const provided = {};
  const handlers = [];
  const fakeCtx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers.push([evt, fn]); },
  };
  const svc = apply(fakeCtx, { threshold: 0.8, maxAttempts: 3 });
  assert.ok(provided.healthflowEvalFeedback);
  assert.equal(provided.healthflowEvalFeedback, svc);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0][0], 'session/event');
  handlers[0][1]({ id: 's1' }, { type: 'step/start' });
  handlers[0][1]({ id: 's1' }, { type: 'tool/call' });
  const stats = svc.stats('s1');
  assert.equal(stats.events, 2);
  assert.equal(stats.toolCalls, 1);
  assert.equal(stats.steps, 1);
});

test('one tool call observed as tool/call + tool/result counts once', () => {
  const handlers = [];
  const svc = apply({ provide() {}, on(evt, fn) { handlers.push([evt, fn]); } }, {});
  const emit = (event) => handlers[0][1]({ id: 'sess-a' }, event);
  emit({ type: 'turn/start' });
  emit({ type: 'step/start' });
  emit({ type: 'tool/call', callId: 'c1', name: 'todo_write' });
  emit({ type: 'tool/result', message: { id: 'r1', role: 'tool', toolCallId: 'c1' } });
  emit({ type: 'step/end' });
  emit({ type: 'turn/end' });
  const stats = svc.stats('sess-a');
  assert.equal(stats.events, 6);
  assert.equal(stats.toolCalls, 1);
  assert.equal(stats.steps, 2);
  assert.equal(stats.turns, 2);
  // 另一会话互不串扰
  handlers[0][1]({ id: 'sess-b' }, { type: 'tool/call', callId: 'c2' });
  assert.equal(svc.stats('sess-b').events, 1);
  assert.equal(svc.stats('sess-b').toolCalls, 1);
  assert.equal(svc.stats('sess-a').events, 6);
  assert.equal(svc.stats('sess-a').toolCalls, 1);
  svc.reset('sess-a');
  assert.equal(svc.stats('sess-a').events, 0);
});

test('service rejects invalid observation without consuming an attempt', () => {
  const svc = apply({ provide() {}, on() {} }, {});
  assert.throws(() => svc.evaluate('sess-b', null), TypeError);
  assert.throws(() => svc.evaluate('sess-b', 'x'), TypeError);
  assert.equal(svc.stats('sess-b').attempts, 0);
  const v = svc.evaluate('sess-b', { requiredArtifacts: [], producedArtifacts: [], runtimeErrors: [], signals: {} });
  assert.equal(v.attempt, 1);
});

export async function runtimeCheck(ctx, assert, meta = {}) {
  // 原生 Profile 通过 ctx.reflect.get 读取已注册服务；未声明的 ctx 属性不可靠。
  const svc = ctx.reflect.get('healthflowEvalFeedback');
  assert.ok(svc, 'service healthflowEvalFeedback must be provided');
  assert.equal(svc.name, 'healthflowEvalFeedback');
  if (meta && meta.role !== undefined) assert.equal(meta.role, 'evaluationFeedback');
  assert.equal(typeof svc.evaluate, 'function');
  assert.equal(typeof svc.stats, 'function');
  assert.equal(typeof svc.trajectoryReflection, 'function');

  // 真实原生会话：事件必须由宿主发布并被服务观察。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'todo_write', arguments: '{"todos":[]}' });
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'tool-result-1',
      role: 'tool',
      toolCallId: 'call-1',
      source: { kind: 'tool', callId: 'call-1' },
      content: [{ type: 'text', text: 'ok' }],
    },
  }, { surfaceOp: 'append' });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  const stats = svc.stats(session.id);
  assert.equal(stats.events, 6, 'native session events must be observed, got ' + stats.events);
  assert.equal(stats.steps, 2, 'step events must be counted, got ' + stats.steps);
  assert.equal(stats.turns, 2, 'turn events must be counted, got ' + stats.turns);
  assert.equal(stats.toolCalls, 1, 'one tool call must not be double counted by its tool/result');

  // 缺失产物：attempt 1 需要重试，缺失文件出现在显式修复指令中。
  const missing = svc.evaluate(session.id, {
    requiredArtifacts: ['report.md', 'fig1.png'],
    producedArtifacts: ['report.md'],
    runtimeErrors: [],
    signals: {},
  });
  assert.equal(missing.attempt, 1);
  assert.equal(missing.status, 'needs_retry');
  assert.equal(missing.failureType, 'missing_artifact');
  assert.deepEqual(missing.missingArtifacts, ['fig1.png']);
  assert.ok(missing.repairInstructions.some((r) => r.includes('fig1.png')));

  // 修复后的 attempt 2 成功，整条轨迹判定 recovered。
  const clean = svc.evaluate(session.id, {
    requiredArtifacts: ['report.md', 'fig1.png'],
    producedArtifacts: ['report.md', 'fig1.png'],
    runtimeErrors: [],
    signals: { splitUnit: 'patient', cohortRuleConsistent: true, targetColumn: 'Outcome', analyzedTarget: 'Outcome' },
  });
  assert.equal(clean.attempt, 2);
  assert.equal(clean.status, 'success');
  assert.equal(clean.failureType, 'none');
  assert.equal(clean.retryable, false);

  const refl = svc.trajectoryReflection(session.id, ['workflow', 'dataset_anchor']);
  assert.equal(refl.outcomeClass, 'recovered');
  assert.equal(refl.attempts, 2);
  assert.deepEqual([...refl.permissibleMemoryTypes].sort(), ['safeguard', 'workflow']);

  // 方法学违规仍然阻断成功，并给出显式约束。
  const leaky = svc.evaluate(session.id, {
    requiredArtifacts: ['report.md'],
    producedArtifacts: ['report.md'],
    runtimeErrors: [],
    signals: { perfectTestMetrics: true, testAuroc: 1.0, testAuprc: 1.0, splitUnit: 'patient' },
  });
  assert.equal(leaky.attempt, 3);
  assert.equal(leaky.status, 'failed');
  assert.equal(leaky.failureType, 'methodological_violation');
  assert.ok(leaky.violatedConstraints.includes('target_leakage'));
  assert.equal(leaky.terminal, true);

  // 拒绝路径：非法 observation 不被接受，也不消耗尝试次数。
  const before = svc.stats(session.id).attempts;
  assert.throws(() => svc.evaluate(session.id, null), TypeError);
  assert.equal(svc.stats(session.id).attempts, before, 'rejected observation must not consume an attempt');

  assert.equal(svc.trajectoryReflection('no-such-session').outcomeClass, null);
}
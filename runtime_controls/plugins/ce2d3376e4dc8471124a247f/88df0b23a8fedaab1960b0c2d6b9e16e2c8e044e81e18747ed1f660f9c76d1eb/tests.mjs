// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  summarizeAttempts,
  digestPlan,
  freezePlan,
  checkPlanDeviation,
  summarizeReplication,
  createFrozenScorer,
  evaluateHiddenSet,
  adjudicateExternalValidation,
  permutationFdr,
  assessNegativeControl,
  compareBlindedReports,
  cohenKappa,
  makeCoInvestigateEntry,
  apply,
  name,
  inject,
} from './index.mjs';

test('summarizeAttempts counts full denominator including failures', () => {
  const r = summarizeAttempts([
    { id: 'a', status: 'completed' },
    { id: 'b', status: 'completed' },
    { id: 'c', status: 'user-error' },
    { id: 'd', status: 'technical-failure' },
    { id: 'e', status: 'no-dataset' },
  ]);
  assert.equal(r.total, 5);
  assert.equal(r.completed, 2);
  assert.equal(r.failed, 2);
  assert.equal(r.excluded, 1);
  assert.equal(r.completionRate, 2 / 5);
});

test('summarizeAttempts empty returns null rate, not zero', () => {
  const r = summarizeAttempts([]);
  assert.equal(r.total, 0);
  assert.equal(r.completionRate, null);
});

test('summarizeAttempts rejects duplicate ids and unknown status', () => {
  assert.throws(() => summarizeAttempts([{ id: 'x', status: 'completed' }, { id: 'x', status: 'completed' }]), /duplicate/);
  assert.throws(() => summarizeAttempts([{ id: 'y', status: 'bogus' }]), /unknown attempt status/);
  assert.throws(() => summarizeAttempts('nope'), /array/);
});

test('summarizeAttempts counts beyond the first 93 entries without loss', () => {
  const attempts = [
    ...Array.from({ length: 66 }, (_, i) => ({ id: `c-${i}`, status: 'completed' })),
    ...Array.from({ length: 2 }, (_, i) => ({ id: `u-${i}`, status: 'user-error' })),
    ...Array.from({ length: 3 }, (_, i) => ({ id: `t-${i}`, status: 'technical-failure' })),
    ...Array.from({ length: 22 }, (_, i) => ({ id: `n-${i}`, status: 'no-dataset' })),
  ];
  const r = summarizeAttempts(attempts);
  assert.equal(r.total, 93);
  assert.equal(r.completed, 66);
  assert.equal(r.failed, 5);
  assert.equal(r.excluded, 22);
  assert.equal(r.completionRate, 66 / 93);
});

test('digestPlan is order-insensitive for object keys', () => {
  const a = digestPlan({ x: 1, y: [1, 2] });
  const b = digestPlan({ y: [1, 2], x: 1 });
  assert.equal(a, b);
  assert.notEqual(a, digestPlan({ x: 2, y: [1, 2] }));
});

test('freezePlan then checkPlanDeviation detects change', () => {
  const frozen = freezePlan({ primary: 'auc', alpha: 0.05 });
  const same = checkPlanDeviation(frozen, { alpha: 0.05, primary: 'auc' });
  assert.equal(same.matches, true);
  assert.deepEqual(same.changedKeys, []);
  const changed = checkPlanDeviation(frozen, { primary: 'auc', alpha: 0.01 });
  assert.equal(changed.matches, false);
  assert.deepEqual(changed.changedKeys, ['alpha']);
});

test('checkPlanDeviation requires frozen digest', () => {
  assert.throws(() => checkPlanDeviation({}, {}), /frozen plan/);
});

test('summarizeReplication computes agreement fractions', () => {
  const r = summarizeReplication([
    { runId: 'r1', findings: ['A', 'B'] },
    { runId: 'r2', findings: ['A'] },
    { runId: 'r3', findings: ['A', 'B', 'B'] },
  ]);
  assert.equal(r.runCount, 3);
  const a = r.findings.find((f) => f.finding === 'A');
  const b = r.findings.find((f) => f.finding === 'B');
  assert.equal(a.count, 3);
  assert.equal(a.agreement, 1);
  assert.equal(b.count, 2);
  assert.ok(Math.abs(b.agreement - 2 / 3) < 1e-12);
});

test('summarizeReplication empty returns null mean', () => {
  const r = summarizeReplication([]);
  assert.equal(r.runCount, 0);
  assert.equal(r.meanAgreement, null);
});

test('createFrozenScorer rejects non-finite output and counts calls', () => {
  const s = createFrozenScorer((x) => x * 2);
  assert.equal(s.score(3), 6);
  assert.equal(s.callCount, 1);
  const bad = createFrozenScorer(() => NaN);
  assert.throws(() => bad.score(1), /finite number/);
  assert.throws(() => createFrozenScorer(42), /function/);
});

test('evaluateHiddenSet requires frozen scorer and averages', () => {
  const s = createFrozenScorer((x) => x);
  const r = evaluateHiddenSet(s, [1, 2, 3]);
  assert.equal(r.n, 3);
  assert.equal(r.mean, 2);
  assert.throws(() => evaluateHiddenSet({ score: (x) => x }, [1]), /frozen scorer/);
  assert.equal(evaluateHiddenSet(s, []).mean, null);
});

test('adjudicateExternalValidation splits supported/rejected/undetermined', () => {
  const r = adjudicateExternalValidation([
    { hypothesis: 'H1', effect: 0.9, pValue: 0.001, minAbsEffect: 0.5 },
    { hypothesis: 'H2', effect: 0.1, pValue: 0.5 },
    { hypothesis: 'H3', effect: 0.01, pValue: 0.001, minAbsEffect: 0.5 },
  ]);
  assert.deepEqual(r.supported.map((x) => x.hypothesis), ['H1']);
  assert.deepEqual(r.rejected.map((x) => x.hypothesis), ['H2']);
  assert.deepEqual(r.undetermined.map((x) => x.hypothesis), ['H3']);
});

test('adjudicateExternalValidation rejects invalid p-value', () => {
  assert.throws(() => adjudicateExternalValidation([{ hypothesis: 'H', effect: 1, pValue: 2 }]), /pValue/);
});

test('permutationFdr computes ratio and guards zero denominator', () => {
  assert.equal(permutationFdr(582, 6653), 582 / 6653);
  assert.equal(permutationFdr(0, 0), null);
  assert.throws(() => permutationFdr(-1, 10), /non-negative integer/);
});

test('assessNegativeControl discriminates signal from null', () => {
  const good = assessNegativeControl(6653, 582, 0.2);
  assert.equal(good.verdict, 'discriminated');
  const bad = assessNegativeControl(100, 90, 0.2);
  assert.equal(bad.verdict, 'not-discriminated');
  const none = assessNegativeControl(0, 10, 0.2);
  assert.equal(none.verdict, 'indeterminate');
  assert.equal(none.signalRatio, null);
});

test('compareBlindedReports computes shared/only/jaccard', () => {
  const r = compareBlindedReports(['a', 'b', 'c'], ['b', 'c', 'd']);
  assert.deepEqual(r.shared, ['b', 'c']);
  assert.deepEqual(r.onlyA, ['a']);
  assert.deepEqual(r.onlyB, ['d']);
  assert.equal(r.jaccard, 2 / 4);
  assert.equal(compareBlindedReports([], []).jaccard, null);
});

test('cohenKappa matches hand-computed example', () => {
  const labels = [
    { item: 1, raterA: true, raterB: true },
    { item: 2, raterA: true, raterB: false },
    { item: 3, raterA: false, raterB: false },
    { item: 4, raterA: false, raterB: false },
  ];
  const r = cohenKappa(labels);
  assert.equal(r.n, 4);
  assert.equal(r.observedAgreement, 0.75);
  assert.equal(r.expectedAgreement, 0.5);
  assert.equal(r.kappa, 0.5);
});

test('cohenKappa handles empty and perfect-agreement edge cases', () => {
  assert.equal(cohenKappa([]).kappa, null);
  const perfect = cohenKappa([
    { item: 1, raterA: true, raterB: true },
    { item: 2, raterA: true, raterB: true },
  ]);
  assert.equal(perfect.expectedAgreement, 1);
  assert.equal(perfect.kappa, null);
});

test('makeCoInvestigateEntry validates and digests', () => {
  const e = makeCoInvestigateEntry(3, 'focus on lysosomal channels');
  assert.equal(e.kind, 'user-feedback');
  assert.equal(e.iteration, 3);
  assert.equal(e.digest.length, 64);
  assert.throws(() => makeCoInvestigateEntry(-1, 'x'), /non-negative integer/);
  assert.throws(() => makeCoInvestigateEntry(1, '   '), /non-empty string/);
});

test('plugin exports name and inject', () => {
  assert.equal(name, 'os-eval-protocol');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('apply registers prefixed service and prompt section', () => {
  const provided = new Map();
  const sections = [];
  const handlers = [];
  const fakeCtx = {
    provide: (n, s) => provided.set(n, s),
    on: (evt, fn) => handlers.push({ evt, fn }),
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided.has('osEvalProtocol:service'));
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'osEvalProtocol:summary');
  assert.equal(typeof sections[0].text, 'function');
  assert.match(sections[0].text(), /attempts recorded: 0/);
  svc.recordAttempt({ id: 'a', status: 'completed' });
  assert.match(sections[0].text(), /attempts recorded: 1/);
  assert.equal(handlers[0].evt, 'session/event');
});

// ---------- 宿主内行为检查 ----------
//
// 该函数由 DSH 宿主在已安装实例上调用，必须只使用真实宿主能力
// （ctx.reflect.get / ctx.sessions.create / ctx.systemPrompt.assemble），
// 不构造假 ctx、不手写事件、不伪造服务。
//
// 注意：本函数不得写入 replication / hiddenEvaluation / coInvestigate 状态，
// 因为这些状态在独立验收检查中按"全新实例"断言；分母类状态则使用基线增量断言。

const PROTOCOL_PREFIX = 'osEvalProtocol';

function promptProviders(assembled) {
  const out = [];
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  for (const item of sections) out.push({ kind: 'section', name: item && item.name, text: item && item.text });
  for (const item of contexts) out.push({ kind: 'context', name: item && item.name, text: item && item.text });
  return out;
}

function readCounts(text) {
  const source = String(text === undefined || text === null ? '' : text);
  const grab = (re) => {
    const m = source.match(re);
    return m ? Number(m[1]) : null;
  };
  return {
    total: grab(/attempts recorded:\s*(\d+)/),
    completed: grab(/\bcompleted\s+(\d+)/),
    failed: grab(/\bfailed\s+(\d+)/),
    excluded: grab(/\bexcluded\s+(\d+)/),
  };
}

test('session/event turn/end is filed by its real reason kind', () => {
  const provided = new Map();
  const handlers = [];
  const fakeCtx = {
    provide: (n, s) => provided.set(n, s),
    on: (evt, fn) => handlers.push({ evt, fn }),
    systemPrompt: { section: () => {} },
  };
  const svc = apply(fakeCtx, {});
  const session = { id: 'session-a' };
  const emit = (seq, turn, kind) => handlers[0].fn(session, {
    type: 'turn/end', seq, data: { turn, reason: { kind } },
  });

  emit(5, 0, 'completed');
  emit(9, 1, 'error');
  emit(13, 2, 'max-tokens');
  emit(17, 3, 'aborted');
  // 崩溃恢复补写与 fork seed 补写不是分析运行，不得进入分母。
  emit(21, 4, 'interrupted');
  emit(25, 5, 'forked');
  // 同一 seq/turn 重复投递必须幂等。
  emit(5, 0, 'completed');

  const summary = svc.attemptsSummary();
  assert.equal(summary.total, 4);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 2, 'error and max-tokens are technical failures');
  assert.equal(summary.excluded, 1, 'an aborted turn stays in the denominator as excluded');
  assert.equal(svc.snapshot().sessionEvents, 7);
  assert.match(String(svc.snapshot().attempts.byStatus['technical-failure']), /2/);
});

export async function runtimeCheck(ctx, assert_) {
  const a = assert_ || assert;

  const service = ctx.reflect.get('osEvalProtocol:service');
  a.ok(service && typeof service.recordAttempt === 'function',
    'osEvalProtocol:service must be registered by the installed entry');
  a.equal(typeof service.snapshot, 'function', 'service must expose snapshot() for audit');

  // 1) 完整分母：失败与被排除的尝试必须一起计入，完成率是 completed/total。
  const base = service.snapshot().attempts;
  let summary = null;
  for (const attempt of [
    { id: 'runtime-check-completed', status: 'completed' },
    { id: 'runtime-check-user-error', status: 'user-error' },
    { id: 'runtime-check-no-dataset', status: 'no-dataset' },
  ]) {
    summary = service.recordAttempt(attempt);
  }
  a.equal(summary.total, base.total + 3, 'every recorded attempt must enter the denominator');
  a.equal(summary.completed, base.completed + 1);
  a.equal(summary.failed, base.failed + 1, 'user-error counts as a failure, not a completion');
  a.equal(summary.excluded, base.excluded + 1, 'no-dataset stays in the denominator as excluded');
  a.ok(summary.completionRate !== null, 'a non-empty denominator must report a numeric completion rate');
  a.equal(summary.completionRate, summary.completed / summary.total, 'completionRate must be completed/total');

  // 2) 坏输入只能被拒绝，不能污染已记录分母。
  const stable = service.attemptsSummary();
  for (const bad of [
    { id: 'runtime-check-invalid-status', status: 'not-a-real-status' },
    { id: 'runtime-check-completed', status: 'completed' },
    { status: 'completed' },
    null,
  ]) {
    let rejected = false;
    try {
      service.recordAttempt(bad);
    } catch {
      rejected = true;
    }
    a.ok(rejected, `an invalid attempt (${JSON.stringify(bad)}) must be rejected`);
  }
  const afterReject = service.attemptsSummary();
  a.equal(afterReject.total, stable.total, 'rejected attempts must not corrupt the recorded denominator');
  a.equal(afterReject.completed, stable.completed);
  a.equal(afterReject.failed, stable.failed);
  a.equal(afterReject.excluded, stable.excluded);

  // 3) 预注册计划冻结 + 偏离审计在真实服务上可用。
  const frozen = service.freezePlan({ primary: 'c-index', alpha: 0.05, analyses: ['external-validation'] });
  a.match(String(frozen.digest), /^[0-9a-f]{64}$/, 'freezing must yield a stable sha256 digest');
  a.equal(service.checkDeviation({ analyses: ['external-validation'], alpha: 0.05, primary: 'c-index' }).matches, true,
    'key order must not change the frozen plan');
  const deviated = service.checkDeviation({ primary: 'c-index', alpha: 0.01, analyses: ['external-validation'] });
  a.equal(deviated.matches, false, 'a changed analysis parameter must be detected');
  a.deepEqual(deviated.changedKeys, ['alpha'], 'deviation must name the changed plan key');

  // 4) 真实会话事件驱动分母：不得手写事件或伪造 emit。
  a.equal(typeof ctx.sessions.create, 'function', 'a real session factory must be available');
  const beforeEvents = service.snapshot();
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  a.ok(session && typeof session.id === 'string' && session.id.length > 0, 'a real session must be created');
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  const afterEvents = service.snapshot();
  a.ok(afterEvents.sessionEvents >= beforeEvents.sessionEvents + 4,
    `the plugin must observe real session events (got ${afterEvents.sessionEvents}, baseline ${beforeEvents.sessionEvents})`);
  a.equal(afterEvents.attempts.total, beforeEvents.attempts.total + 1,
    'one real completed turn must add exactly one attempt to the denominator');
  a.equal(afterEvents.attempts.completed, beforeEvents.attempts.completed + 1,
    'an observed completed turn is filed as a completed attempt');

  // 5) 协议状态必须真正进入模型可见上下文，且渲染确定。
  const assembled = await ctx.systemPrompt.assemble({});
  const providers = promptProviders(assembled).filter((p) => typeof p.name === 'string' && p.name.startsWith(PROTOCOL_PREFIX));
  a.equal(providers.length, 1, `exactly one ${PROTOCOL_PREFIX} prompt provider must be materialized, got ${providers.length}`);
  const statusText = String(providers[0].text);
  const snapshot = service.snapshot();
  const counts = readCounts(statusText);
  a.equal(counts.total, snapshot.attempts.total, 'prompt status must report the real denominator');
  a.equal(counts.completed, snapshot.attempts.completed);
  a.equal(counts.failed, snapshot.attempts.failed);
  a.equal(counts.excluded, snapshot.attempts.excluded);
  a.ok(statusText.includes('not a scientific quality score'),
    'bookkeeping values must not be presented as a scientific quality score');

  const assembledAgain = await ctx.systemPrompt.assemble({});
  const providersAgain = promptProviders(assembledAgain).filter((p) => typeof p.name === 'string' && p.name.startsWith(PROTOCOL_PREFIX));
  a.equal(providersAgain.length, 1);
  a.equal(String(providersAgain[0].text), statusText, 'status rendering must be deterministic with no state change');
}
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  buildPreferencePairs,
  summarizeCapabilityEval,
  validateIterationLedger,
  createEvaluationService,
} from './index.mjs';

test('plugin exports expected shape', () => {
  assert.equal(name, 'polaris-eval-feedback');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

const baseCandidates = [
  { id: 'a', text: 'resp A' },
  { id: 'b', text: 'resp B' },
  { id: 'c', text: 'resp C' },
];

const baseTasks = ['confirm dosage', 'review diet'];

test('buildPreferencePairs: ranking produces all ordered pairs', () => {
  const out = buildPreferencePairs({
    supportAgentTasks: baseTasks,
    candidates: baseCandidates,
    ranking: ['b', 'a', 'c'],
  });
  assert.equal(out.pairs.length, 3);
  assert.deepEqual(
    out.pairs.map((p) => [p.preferred.id, p.rejected.id]),
    [
      ['b', 'a'],
      ['b', 'c'],
      ['a', 'c'],
    ],
  );
  assert.equal(out.stats.usedRewrite, false);
  assert.equal(out.excluded.length, 0);
});

test('buildPreferencePairs: excludes pairs whose preferred is unacceptable', () => {
  const out = buildPreferencePairs({
    supportAgentTasks: baseTasks,
    candidates: baseCandidates,
    ranking: ['a', 'b', 'c'],
    unacceptable: ['a'],
  });
  assert.deepEqual(
    out.pairs.map((p) => [p.preferred.id, p.rejected.id]),
    [['b', 'c']],
  );
  assert.equal(out.excluded.length, 2);
  assert.ok(out.excluded.every((e) => e.reason === 'preferred-marked-unacceptable'));
});

test('buildPreferencePairs: conforming rewrite beats every model response', () => {
  const out = buildPreferencePairs({
    supportAgentTasks: baseTasks,
    candidates: baseCandidates,
    ranking: ['a', 'b', 'c'],
    unacceptable: ['a', 'b', 'c'],
    rewrite: { text: 'ideal', conformsToTasks: ['confirm dosage'] },
  });
  assert.equal(out.pairs.length, 3);
  assert.ok(out.pairs.every((p) => p.preferred.id === '__rewrite__'));
  assert.deepEqual(
    out.pairs.map((p) => p.rejected.id),
    ['a', 'b', 'c'],
  );
  assert.equal(out.stats.usedRewrite, true);
});

test('buildPreferencePairs: rewrite violating support tasks is rejected', () => {
  const out = buildPreferencePairs({
    supportAgentTasks: baseTasks,
    candidates: baseCandidates,
    ranking: ['a', 'b', 'c'],
    rewrite: { text: 'ideal', conformsToTasks: ['unrelated task'] },
  });
  assert.equal(out.pairs.length, 0);
  assert.equal(out.excluded.length, 1);
  assert.equal(out.excluded[0].reason, 'rewrite-violates-support-agent-tasks');
  assert.deepEqual(out.excluded[0].missingTasks, ['unrelated task']);
});

test('buildPreferencePairs: rejects malformed input', () => {
  assert.throws(() => buildPreferencePairs(null), TypeError);
  assert.throws(
    () => buildPreferencePairs({ candidates: [{ id: 'a', text: 'x' }], ranking: ['a'] }),
    TypeError,
  );
  assert.throws(
    () =>
      buildPreferencePairs({
        candidates: baseCandidates,
        ranking: ['a', 'zzz'],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      buildPreferencePairs({
        candidates: baseCandidates,
        ranking: ['a', 'a'],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      buildPreferencePairs({
        candidates: [
          { id: 'a', text: 'x' },
          { id: 'a', text: 'y' },
        ],
        ranking: ['a'],
      }),
    TypeError,
  );
});

test('summarizeCapabilityEval: aggregates per dimension and kind', () => {
  const out = summarizeCapabilityEval([
    { dimension: 'medicalSafety', kind: 'iso-eval', passed: true, caseId: 'c1' },
    { dimension: 'medicalSafety', kind: 'iso-eval', passed: false, caseId: 'c2' },
    { dimension: 'bedsideManner', kind: 'conversational', passed: true, caseId: 'c3' },
  ]);
  const safety = out.dimensions.find((d) => d.dimension === 'medicalSafety');
  assert.equal(safety.total, 2);
  assert.equal(safety.passed, 1);
  assert.equal(safety.passRate, 0.5);
  assert.equal(safety.byKind['iso-eval'].total, 2);
  const bedside = out.dimensions.find((d) => d.dimension === 'bedsideManner');
  assert.equal(bedside.passRate, 1);
  const empty = out.dimensions.find((d) => d.dimension === 'patientEducation');
  assert.equal(empty.passRate, null);
  assert.equal(out.failures.length, 1);
  assert.equal(out.failures[0].caseId, 'c2');
  assert.equal(out.overall.total, 3);
  assert.equal(out.overall.passed, 2);
});

test('summarizeCapabilityEval: rejects unknown dimension and kind', () => {
  assert.throws(() => summarizeCapabilityEval('nope'), TypeError);
  assert.throws(
    () => summarizeCapabilityEval([{ dimension: 'vibes', kind: 'iso-eval', passed: true }]),
    TypeError,
  );
  assert.throws(
    () => summarizeCapabilityEval([{ dimension: 'medicalSafety', kind: 'guess', passed: true }]),
    TypeError,
  );
  assert.throws(
    () => summarizeCapabilityEval([{ dimension: 'medicalSafety', kind: 'iso-eval', passed: 'yes' }]),
    TypeError,
  );
});

test('validateIterationLedger: complete rounds pass', () => {
  const out = validateIterationLedger([
    { round: 1, stages: ['deploy', 'collect', 'label', 'train', 'repeat'] },
    { round: 2, stages: ['deploy', 'collect', 'label', 'train', 'repeat'] },
  ]);
  assert.equal(out.ok, true);
  assert.equal(out.roundCount, 2);
});

test('validateIterationLedger: detects missing stage and non-increasing round', () => {
  const out = validateIterationLedger([
    { round: 2, stages: ['deploy', 'collect', 'label', 'train', 'repeat'] },
    { round: 2, stages: ['deploy', 'collect'] },
  ]);
  assert.equal(out.ok, false);
  const kinds = out.issues.map((i) => i.issue);
  assert.ok(kinds.includes('round-not-increasing'));
  assert.ok(kinds.includes('missing-stage'));
});

test('validateIterationLedger: rejects invalid round numbers', () => {
  assert.throws(() => validateIterationLedger([{ round: 0, stages: [] }]), TypeError);
  assert.throws(() => validateIterationLedger([{ round: 1.5, stages: [] }]), TypeError);
  assert.throws(() => validateIterationLedger('x'), TypeError);
});

test('createEvaluationService: records events and snapshots', () => {
  const svc = createEvaluationService();
  svc.recordEvent('s1', { type: 'turn/start' });
  svc.recordEvent('s1', { type: 'step/start' });
  svc.recordEvent('s1', { type: 'step/end' });
  svc.recordEvent('s1', { type: 'turn/end' });
  const snap = svc.snapshot('s1');
  assert.equal(snap.turnStarts, 1);
  assert.equal(snap.turnEnds, 1);
  assert.equal(snap.stepStarts, 1);
  assert.equal(snap.stepEnds, 1);
  assert.equal(snap.eventCount, 4);
  assert.equal(svc.snapshot('missing'), null);
  assert.deepEqual(svc.listSessions(), ['s1']);
  assert.throws(() => svc.recordEvent('', {}), TypeError);
});

test('createEvaluationService: real tool/result failures are counted', () => {
  const svc = createEvaluationService();
  svc.recordEvent('s1', { type: 'tool/call' });
  svc.recordEvent('s1', { type: 'tool/result', data: { message: { isError: false } } });
  assert.equal(svc.snapshot('s1').toolCalls, 1);
  assert.equal(svc.snapshot('s1').toolFailures, 0, 'successful tool result must not count as failure');
  svc.recordEvent('s1', { type: 'tool/result', data: { message: { isError: true, content: [] } } });
  assert.equal(svc.snapshot('s1').toolFailures, 1, 'isError tool result must count as failure');
  svc.recordEvent('s1', { type: 'tool/result', message: { isError: true } });
  assert.equal(svc.snapshot('s1').toolFailures, 2, 'bare payload must also count as failure');
  svc.recordEvent('s1', { type: 'tool/error' });
  assert.equal(svc.snapshot('s1').toolFailures, 3, 'direct tool/error events must still count');
  assert.equal(svc.snapshot('s1').eventCount, 5);
});

test('apply: dispose releases observed state and the session listener', () => {
  const services = new Map();
  const listeners = new Map();
  const ctx = {
    provide(serviceName, value) {
      services.set(serviceName, value);
    },
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
  };
  const plugin = apply(ctx, {});
  const service = services.get('polarisEvalFeedbackService');
  assert.ok(service, 'apply must provide the evaluation service');
  const handler = listeners.get('session/event');
  assert.equal(typeof handler, 'function', 'apply must observe session events');

  handler({ id: 'sess-observe' }, { type: 'turn/start' });
  handler({ id: 'sess-observe' }, { type: 'tool/result', data: { message: { isError: true } } });
  assert.equal(service.snapshot('sess-observe').turnStarts, 1);
  assert.equal(service.snapshot('sess-observe').toolFailures, 1, 'observed tool failure must be counted');
  assert.equal(service.recentEvents().length, 2);

  assert.equal(plugin.dispose(), true, 'dispose must report released state');
  assert.deepEqual(service.listSessions(), [], 'dispose must clear observed sessions');
  assert.equal(service.snapshot('sess-observe'), null);
  assert.equal(service.recentEvents().length, 0, 'dispose must clear the recent-event buffer');
  assert.equal(listeners.has('session/event'), false, 'dispose must release the session listener');
  assert.equal(plugin.dispose(), false, 'second dispose must be a no-op');
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');

  const serviceName = 'polarisEvalFeedbackService';
  const service = ctx[serviceName] || (ctx.get && ctx.get(serviceName));
  assert.ok(service, `service ${serviceName} must be registered on ctx`);
  assert.equal(typeof service.recordEvent, 'function');
  assert.equal(typeof service.snapshot, 'function');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');
  const sessionId = session.id || (session.header && session.header.id);
  assert.ok(sessionId, 'session must expose an id');

  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  await new Promise((r) => setTimeout(r, 20));

  const snap = service.snapshot(String(sessionId));
  assert.ok(snap, 'service must observe the real session');
  assert.ok(snap.eventCount >= 2, 'service must record at least the two appended events');
  assert.ok(snap.stepStarts >= 1, 'step/start must be observed');
  assert.ok(snap.stepEnds >= 1, 'step/end must be observed');

  const pairs = service.buildPreferencePairs({
    supportAgentTasks: ['confirm dosage'],
    candidates: [
      { id: 'x', text: 'one' },
      { id: 'y', text: 'two' },
    ],
    ranking: ['x', 'y'],
    unacceptable: ['x'],
  });
  assert.equal(pairs.pairs.length, 0, 'unacceptable preferred must be excluded');
  assert.equal(pairs.excluded.length, 1);

  let threw = false;
  try {
    service.buildPreferencePairs({ candidates: [], ranking: [] });
  } catch (e) {
    threw = e instanceof TypeError;
  }
  assert.equal(threw, true, 'invalid input must be rejected');

  if (typeof session.dispose === 'function') {
    await session.dispose();
  }
}

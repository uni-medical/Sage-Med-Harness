// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  coverageCheck,
  brierScore,
  expectedCalibrationError,
  highConfidenceErrorRate,
  l1Drift,
  auditPlan,
  extractPlanFromText,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE_NAME = 'plannerAuditorTwin.audit';

test('exports name and inject', () => {
  assert.equal(name, 'planner-auditor-twin');
  assert.deepEqual(inject, []);
});

test('coverageCheck passes when all four tags present', () => {
  const result = coverageCheck([
    { type: 'follow-up' },
    { type: 'medication' },
    { type: 'education' },
    { type: 'monitoring' },
  ]);
  assert.equal(result.coverageAll, true);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.violations, []);
});

test('coverageCheck reports missing categories with messages', () => {
  const result = coverageCheck([{ type: 'follow-up' }, { type: 'medication' }]);
  assert.equal(result.coverageAll, false);
  assert.deepEqual(result.missing, ['education', 'monitoring']);
  assert.equal(result.violations.length, 2);
  assert.match(result.violations[0], /Patient Education/);
  assert.match(result.violations[1], /Symptom Monitoring/);
});

test('coverageCheck normalizes aliases and ignores unknown types', () => {
  const result = coverageCheck([
    { type: 'Follow Up' },
    { type: 'MEDS' },
    { type: 'patient_education' },
    { type: 'symptom monitoring' },
    { type: 'unknown-thing' },
  ]);
  assert.equal(result.coverageAll, true);
});

test('coverageCheck rejects non-array input', () => {
  assert.throws(() => coverageCheck(null), TypeError);
  assert.throws(() => coverageCheck({}), TypeError);
});

test('brierScore computes mean squared error', () => {
  const value = brierScore([
    { confidence: 1, correct: true },
    { confidence: 0, correct: false },
    { confidence: 0.5, correct: true },
  ]);
  assert.ok(Math.abs(value - (0 + 0 + 0.25) / 3) < 1e-12);
});

test('brierScore returns null for empty input and rejects bad entries', () => {
  assert.equal(brierScore([]), null);
  assert.throws(() => brierScore([{ confidence: 'x', correct: true }]), TypeError);
  assert.throws(() => brierScore('nope'), TypeError);
});

test('expectedCalibrationError uses bin-centre midpoints', () => {
  const pairs = [];
  for (let i = 0; i < 10; i += 1) {
    pairs.push({ confidence: 0.05, correct: false });
  }
  const ece = expectedCalibrationError(pairs, 10);
  assert.ok(Math.abs(ece - 0.05) < 1e-12);
});

test('expectedCalibrationError handles empty and invalid bins', () => {
  assert.equal(expectedCalibrationError([], 10), null);
  assert.throws(() => expectedCalibrationError([], 0), TypeError);
  assert.throws(() => expectedCalibrationError([], 2.5), TypeError);
});

test('highConfidenceErrorRate counts confident misses', () => {
  const rate = highConfidenceErrorRate(
    [
      { confidence: 0.9, correct: false },
      { confidence: 0.85, correct: true },
      { confidence: 0.2, correct: false },
      { confidence: 0.95, correct: false },
    ],
    0.8,
  );
  assert.equal(rate, 0.5);
});

test('highConfidenceErrorRate returns null for empty input', () => {
  assert.equal(highConfidenceErrorRate([]), null);
});

test('l1Drift is zero for identical distributions', () => {
  const a = { 'follow-up': 2, medication: 3 };
  const b = { 'follow-up': 4, medication: 6 };
  assert.equal(l1Drift(a, b), 0);
});

test('l1Drift computes the paper L1 distance (not total variation)', () => {
  const a = { 'follow-up': 1, medication: 1 };
  const b = { 'follow-up': 1, medication: 0 };
  // sum |p - q| over normalized distributions: 0.5 + 0.5 = 1.0.
  assert.ok(Math.abs(l1Drift(a, b) - 1) < 1e-12);
  // Fully disjoint single-action distributions reach the L1 maximum of 2.
  const disjoint = l1Drift({ 'follow-up': 1 }, { medication: 1 });
  assert.ok(Math.abs(disjoint - 2) < 1e-12);
  assert.ok(disjoint > 0.4, 'drift threshold comparison happens on the L1 scale');
});

test('l1Drift returns null for empty distributions and rejects negatives', () => {
  assert.equal(l1Drift({}, { a: 1 }), null);
  assert.throws(() => l1Drift({ a: -1 }, { a: 1 }), TypeError);
});

test('auditPlan flags high-confidence coverage miss', () => {
  const result = auditPlan({ actions: [{ type: 'follow-up' }], confidence: 0.9 });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.highConfidenceMiss, true);
  assert.ok(result.messages.some((m) => /High-confidence coverage miss/.test(m)));
});

test('auditPlan passes complete plan', () => {
  const result = auditPlan({
    actions: [
      { type: 'follow-up' },
      { type: 'medication' },
      { type: 'education' },
      { type: 'monitoring' },
    ],
    confidence: 0.7,
  });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.highConfidenceMiss, false);
});

test('auditPlan rejects non-object plan and non-array actions', () => {
  assert.throws(() => auditPlan(null), TypeError);
  assert.throws(() => auditPlan({ actions: 'nope', confidence: 0.5 }), TypeError);
});

test('extractPlanFromText reads raw, fenced, and prose-wrapped plan JSON', () => {
  const plan = { actions: [{ type: 'follow-up' }], confidence: 0.9 };
  const raw = JSON.stringify(plan);
  assert.deepEqual(extractPlanFromText(raw), plan);
  assert.deepEqual(extractPlanFromText('```json\n' + raw + '\n```'), plan);
  assert.deepEqual(extractPlanFromText('计划如下：\n' + raw + '\n请审阅。'), plan);
  assert.equal(extractPlanFromText('没有结构化计划'), null);
  assert.equal(extractPlanFromText(JSON.stringify({ confidence: 0.9 })), null);
  assert.equal(extractPlanFromText(''), null);
});

function makeFakeCtx() {
  const provided = new Map();
  const handlers = [];
  return {
    provided,
    handlers,
    provide(key, value) {
      provided.set(key, value);
    },
    on(event, handler) {
      handlers.push({ event, handler });
    },
    emit(event, session, payload) {
      for (const h of handlers) {
        if (h.event === event) h.handler(session, payload);
      }
    },
  };
}

function assistantEvent(text, { turn = 1, step = 1 } = {}) {
  return {
    type: 'assistant/message',
    data: {
      turn,
      step,
      message: {
        id: `assistant-${turn}-${step}`,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'unit-test', model: 'deterministic' },
      },
      stream: [],
    },
  };
}

test('apply registers service and audits real assistant/message plan events', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  assert.equal(ctx.provided.get(SERVICE_NAME), service);
  assert.equal(service.records.length, 0);

  const plan = { actions: [{ type: 'follow-up' }], confidence: 0.9 };
  ctx.emit('session/event', { id: 's1' }, assistantEvent(JSON.stringify(plan)));

  assert.equal(service.records.length, 1);
  const record = service.records[0];
  assert.equal(record.verdict, 'FAIL');
  assert.equal(record.sessionId, 's1');
  assert.equal(record.turn, 1);
  assert.equal(record.coverageAll, false);
  assert.equal(record.highConfidenceMiss, true);
  const cal = service.calibration();
  assert.equal(cal.n, 1);
  assert.ok(cal.brier > 0);
});

test('apply ignores non-assistant events and assistant text without a plan', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  ctx.emit('session/event', {}, { type: 'step/start', data: { turn: 1, step: 1 } });
  ctx.emit('session/event', {}, { type: 'user/message', data: { content: '{"actions":[]}' } });
  ctx.emit('session/event', {}, assistantEvent('这是一段普通总结，没有 JSON 计划。'));
  ctx.emit('session/event', {}, assistantEvent(JSON.stringify({ confidence: 0.9 })));
  assert.equal(service.records.length, 0);
});

test('apply raises L1 drift warning for disjoint one-action plans', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  ctx.emit(
    'session/event',
    {},
    assistantEvent(JSON.stringify({ actions: [{ type: 'follow-up' }], confidence: 0.4 }), { turn: 1 }),
  );
  assert.equal(service.drift(), 0);
  assert.equal(service.driftWarning, false);
  ctx.emit(
    'session/event',
    {},
    assistantEvent(JSON.stringify({ actions: [{ type: 'medication' }], confidence: 0.4 }), { turn: 2 }),
  );
  assert.ok(service.drift() > 1, `L1 drift must exceed total variation, got ${service.drift()}`);
  assert.equal(service.driftWarning, true);
  assert.equal(service.summary().driftWarning, true);
});

test('service calibration over four known episodes is deterministic', () => {
  const ctx = makeFakeCtx();
  const service = apply(ctx, {});
  service.audit({ actions: [{ type: 'follow-up' }], confidence: 0.4 });
  service.audit({ actions: [{ type: 'medication' }], confidence: 0.4 });
  service.audit({ actions: [{ type: 'follow-up' }, { type: 'medication' }], confidence: 0.92 });
  service.audit({
    actions: [
      { type: 'follow-up' },
      { type: 'medication' },
      { type: 'education' },
      { type: 'monitoring' },
    ],
    confidence: 0.3,
  });
  const cal = service.calibration();
  assert.equal(cal.n, 4);
  assert.ok(Math.abs(cal.brier - 0.4141) < 1e-9, `Brier ${cal.brier}`);
  assert.ok(Math.abs(cal.ece - 0.625) < 1e-9, `ECE ${cal.ece}`);
  assert.ok(Math.abs(cal.highConfidenceErrorRate - 0.25) < 1e-9);
  assert.equal(service.records.length, 4);
});

/** Real-host check: real session, host-valid assistant/message events, no fake ctx. */
export async function runtimeCheck(ctx, assert, options = {}) {
  const { role } = options ?? {};
  if (role !== undefined && role !== null) assert.equal(role, 'evaluationFeedback');
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');

  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE_NAME)
    : ctx.get?.(SERVICE_NAME);
  assert.ok(service, `${SERVICE_NAME} service must be provided by apply`);
  assert.equal(typeof service.audit, 'function');
  assert.equal(typeof service.calibration, 'function');

  const beforeRecords = service.records.length;
  const beforeCalibration = service.calibration();
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'real session must be created');

  const appendPlannerTurn = (text, turn) => {
    session.append('turn/start', { turn });
    session.append('step/start', { turn, step: 1 });
    session.append('assistant/message', {
      turn,
      step: 1,
      message: {
        id: `runtime-check-assistant-${turn}-${randomUUID()}`,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'runtime-check', model: 'deterministic' },
      },
      stream: [],
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn, step: 1 });
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
  };

  appendPlannerTurn(
    JSON.stringify({ actions: [{ type: 'follow-up', details: '7-day clinic follow-up' }], confidence: 0.4 }),
    1,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(service.records.length, beforeRecords + 1, 'assistant/message plan must be audited exactly once');
  const first = service.records.at(-1);
  assert.equal(first.verdict, 'FAIL');
  assert.equal(first.coverageAll, false);
  assert.deepEqual([...first.missing].sort(), ['education', 'medication', 'monitoring']);
  assert.ok(first.violations.some((message) => /Patient Education/.test(String(message))));

  appendPlannerTurn(
    JSON.stringify({ actions: [{ type: 'medication', details: 'Reconcile discharge medications' }], confidence: 0.4 }),
    2,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(service.records.length, beforeRecords + 2);
  assert.equal(service.driftWarning, true, 'disjoint plans must raise the L1 drift warning');
  assert.ok(service.drift() > 1, `paper L1 drift must exceed 1.0, got ${service.drift()}`);
  assert.equal(service.summary().driftWarning, true);

  const incomplete = service.audit({
    actions: [{ type: 'follow-up' }, { type: 'medication' }],
    confidence: 0.92,
  });
  assert.equal(incomplete.verdict, 'FAIL');
  assert.deepEqual([...incomplete.missing].sort(), ['education', 'monitoring']);
  assert.equal(incomplete.highConfidenceMiss, true);

  const complete = service.audit({
    actions: [
      { type: 'follow-up' },
      { type: 'medication' },
      { type: 'education' },
      { type: 'monitoring' },
    ],
    confidence: 0.3,
  });
  assert.equal(complete.verdict, 'PASS');
  assert.equal(complete.coverageAll, true);
  assert.equal(complete.highConfidenceMiss, false);

  const calibration = service.calibration();
  assert.equal(calibration.n, beforeCalibration.n + 4, 'every audited episode enters calibration');
  const pairs = service.records
    .filter((record) => typeof record.confidence === 'number')
    .map((record) => ({ confidence: record.confidence, correct: record.coverageAll }));
  const expectedBrier = pairs.reduce((sum, p) => sum + (p.confidence - (p.correct ? 1 : 0)) ** 2, 0) / pairs.length;
  assert.ok(Math.abs(calibration.brier - expectedBrier) < 1e-12, 'Brier must cover every audited episode');
  assert.ok(calibration.highConfidenceErrorRate >= 0 && calibration.highConfidenceErrorRate <= 1);

  assert.throws(() => service.audit(null), TypeError, 'invalid plan must be rejected');
  const empty = service.audit({ actions: [], confidence: 0.5 });
  assert.equal(empty.verdict, 'FAIL', 'empty action list is a coverage failure, not a crash');
  assert.deepEqual([...empty.missing].sort(), ['education', 'follow-up', 'medication', 'monitoring']);

  const planTexts = session.snapshotEvents()
    .filter((event) => event.type === 'assistant/message')
    .flatMap((event) => event.data.message.content)
    .filter((block) => block.type === 'text')
    .map((block) => block.text);
  assert.ok(
    planTexts.some((text) => text.includes('"type":"follow-up"')),
    'the audited plan text must remain in the real session log unchanged',
  );

  return { ok: true, records: service.records.length };
}
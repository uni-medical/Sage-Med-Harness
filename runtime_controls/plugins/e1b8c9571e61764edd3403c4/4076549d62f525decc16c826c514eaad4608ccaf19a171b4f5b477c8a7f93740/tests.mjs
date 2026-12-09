// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSanitizationMetrics,
  evaluatePolicyDecision,
  summarizeLatency,
  computeRiskScore,
  evaluateRiskThreshold,
  apply,
  name,
  inject,
  PAPER_RISK_THRESHOLDS,
} from './index.mjs';

const SERVICE_NAME = 'hipaaEvalFeedbackService';

test('exports plugin metadata', () => {
  assert.equal(name, 'hipaa-eval-feedback');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

test('sanitization metrics: perfect detection', () => {
  const text = 'John Smith 01/15/1965';
  const gt = [{ start: 0, end: 10, type: 'NAME' }, { start: 11, end: 21, type: 'DOB' }];
  const rd = [{ start: 0, end: 10 }, { start: 11, end: 21 }];
  const m = computeSanitizationMetrics(text, gt, rd);
  assert.equal(m.truePositives, 2);
  assert.equal(m.falsePositives, 0);
  assert.equal(m.falseNegatives, 0);
  assert.equal(m.precision, 1);
  assert.equal(m.recall, 1);
  assert.equal(m.f1, 1);
  assert.equal(m.residualPhiCount, 0);
});

test('sanitization metrics: missed and spurious redactions', () => {
  const text = 'ABCDEFGHIJ';
  const gt = [{ start: 0, end: 4, type: 'A' }, { start: 6, end: 10, type: 'B' }];
  const rd = [{ start: 0, end: 4 }, { start: 5, end: 6 }];
  const m = computeSanitizationMetrics(text, gt, rd);
  assert.equal(m.truePositives, 1);
  assert.equal(m.falsePositives, 1);
  assert.equal(m.falseNegatives, 1);
  assert.equal(m.precision, 0.5);
  assert.equal(m.recall, 0.5);
  assert.equal(m.f1, 0.5);
  assert.equal(m.residualPhiCount, 1);
  assert.deepEqual(m.residualSpans, [{ start: 6, end: 10, type: 'B' }]);
});

test('sanitization metrics: empty ground truth yields recall 1', () => {
  const m = computeSanitizationMetrics('abc', [], []);
  assert.equal(m.recall, 1);
  assert.equal(m.precision, 0);
  assert.equal(m.f1, 0);
});

test('sanitization metrics: rejects out-of-bounds span', () => {
  assert.throws(() => computeSanitizationMetrics('abc', [{ start: 0, end: 9 }], []), RangeError);
});

test('sanitization metrics: rejects non-integer span', () => {
  assert.throws(() => computeSanitizationMetrics('abc', [{ start: 0.5, end: 1 }], []), TypeError);
});

test('policy decision: allow with obligations', () => {
  const policies = [
    { id: 'cardio', match: (r) => r.subject.role === 'cardiologist' && r.object.sensitivity <= 2, obligations: ['log_access', 'sanitize_phi'] },
  ];
  const res = evaluatePolicyDecision(policies, { subject: { role: 'cardiologist' }, object: { sensitivity: 2 }, action: 'read', env: {} }, 'allow');
  assert.equal(res.decision, 'allow');
  assert.equal(res.correct, true);
  assert.equal(res.matchedPolicyId, 'cardio');
  assert.deepEqual(res.obligations, ['log_access', 'sanitize_phi']);
  assert.ok(res.latencyMs >= 0);
});

test('policy decision: deny when no policy matches', () => {
  const policies = [{ id: 'p', match: () => false }];
  const res = evaluatePolicyDecision(policies, { subject: {}, object: {}, action: 'read', env: {} }, 'deny');
  assert.equal(res.decision, 'deny');
  assert.equal(res.correct, true);
  assert.equal(res.matchedPolicyId, null);
});

test('policy decision: incorrect expectation flagged', () => {
  const policies = [{ id: 'p', match: () => true }];
  const res = evaluatePolicyDecision(policies, { subject: {}, object: {}, action: 'read', env: {} }, 'deny');
  assert.equal(res.decision, 'allow');
  assert.equal(res.correct, false);
});

test('policy decision: rejects bad expected value', () => {
  assert.throws(() => evaluatePolicyDecision([], {}, 'maybe'), TypeError);
});

test('latency summary: known values', () => {
  const s = summarizeLatency([10, 12, 14]);
  assert.equal(s.count, 3);
  assert.equal(s.meanMs, 12);
  assert.ok(Math.abs(s.sdMs - Math.sqrt(8 / 3)) < 1e-9);
  assert.equal(s.minMs, 10);
  assert.equal(s.maxMs, 14);
});

test('latency summary: empty and invalid', () => {
  assert.deepEqual(summarizeLatency([]), { count: 0, meanMs: 0, sdMs: 0, minMs: 0, maxMs: 0 });
  assert.throws(() => summarizeLatency([1, -1]), TypeError);
});

test('risk score: sum times access count', () => {
  assert.equal(computeRiskScore([5, 3], 2), 16);
  assert.equal(computeRiskScore([], 5), 0);
  assert.throws(() => computeRiskScore([6], 1), RangeError);
  assert.throws(() => computeRiskScore([1], -1), TypeError);
});

test('risk threshold: exceeded vs not', () => {
  const thresholds = { cardiologist: 20, billing_clerk: 10 };
  assert.equal(evaluateRiskThreshold('cardiologist', 20, thresholds).exceeded, false);
  assert.equal(evaluateRiskThreshold('cardiologist', 21, thresholds).exceeded, true);
  assert.equal(evaluateRiskThreshold('billing_clerk', 11, thresholds).terminate, true);
  assert.throws(() => evaluateRiskThreshold('unknown', 1, thresholds), RangeError);
});

test('risk threshold: paper §4.2 defaults apply without host configuration', () => {
  assert.equal(PAPER_RISK_THRESHOLDS.cardiologist, 20);
  assert.equal(PAPER_RISK_THRESHOLDS.billing_clerk, 10);
  assert.equal(evaluateRiskThreshold('cardiologist', 20).terminate, false);
  assert.equal(evaluateRiskThreshold('cardiologist', 21).terminate, true);
  assert.equal(evaluateRiskThreshold('billing clerk', 10).terminate, false);
  assert.equal(evaluateRiskThreshold('billing clerk', 11).terminate, true);
});

/** Read the service the installed plugin actually registered for this host. */
function readService(ctx) {
  try {
    const viaReflect = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(SERVICE_NAME)
      : undefined;
    if (viaReflect) return viaReflect;
  } catch {
    // fall through to the legacy accessor
  }
  if (ctx && typeof ctx.get === 'function') return ctx.get(SERVICE_NAME);
  return undefined;
}

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function populationSd(values) {
  const m = mean(values);
  return Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length);
}

// ---------- runtime check against a real DSH profile ----------
// Current generated-plugin contract: runtimeCheck(ctx, assert). The host may pass
// a third helpers object; nothing here depends on it (no role/entryId required).
export async function runtimeCheck(ctx, assert, helpers = {}) {
  const svc = readService(ctx);
  assert.ok(svc, 'service must be provided by plugin as ' + SERVICE_NAME);

  // 1. PHI sanitization metrics: perfect and mixed fixtures, residual spans.
  const perfect = svc.computeSanitizationMetrics(
    'John Smith 01/15/1965',
    [{ start: 0, end: 10, type: 'NAME' }, { start: 11, end: 21, type: 'DOB' }],
    [{ start: 0, end: 10 }, { start: 11, end: 21 }],
  );
  assert.equal(perfect.truePositives, 2);
  assert.equal(perfect.falsePositives, 0);
  assert.equal(perfect.falseNegatives, 0);
  assert.equal(perfect.precision, 1);
  assert.equal(perfect.recall, 1);
  assert.equal(perfect.f1, 1);
  assert.equal(perfect.residualPhiCount, 0);
  assert.deepEqual(perfect.residualSpans, []);

  const mixed = svc.computeSanitizationMetrics(
    'ABCDEFGHIJ',
    [{ start: 0, end: 4, type: 'A' }, { start: 6, end: 10, type: 'B' }],
    [{ start: 0, end: 4 }, { start: 5, end: 6 }],
  );
  assert.equal(mixed.truePositives, 1);
  assert.equal(mixed.falsePositives, 1);
  assert.equal(mixed.falseNegatives, 1);
  assert.equal(mixed.precision, 0.5);
  assert.equal(mixed.recall, 0.5);
  assert.equal(mixed.f1, 0.5);
  assert.equal(mixed.residualPhiCount, 1);
  assert.deepEqual(mixed.residualSpans.map((s) => [s.start, s.end]), [[6, 10]]);
  assert.ok(perfect.residualPhiCount !== mixed.residualPhiCount, 'input change must change residual count');

  // 2. Rejection paths for caller-supplied ground truth.
  assert.throws(() => svc.computeSanitizationMetrics('abc', [{ start: 0, end: 99 }], []), RangeError);
  assert.throws(() => svc.computeSanitizationMetrics('abc', [{ start: 0.5, end: 1 }], []), TypeError);

  // 3. ABAC policy simulation: 5 independent fixtures, accuracy 1.0 then 0.8.
  const policies = [
    {
      id: 'abac-cardio-cardiac',
      match: (r) => r.subject.role === 'cardiologist' && r.object.sensitivity <= 2 && r.action === 'read' && r.env.hour >= 8 && r.env.hour <= 18,
      obligations: ['log_access', 'sanitize_phi'],
    },
    {
      id: 'abac-billing-basic',
      match: (r) => r.subject.role === 'billing_clerk' && r.object.sensitivity <= 1 && r.action === 'read' && r.env.baaValid === true,
      obligations: ['log_access'],
    },
  ];
  const fixtures = [
    [{ subject: { role: 'cardiologist', department: 'cardiology' }, object: { type: 'cardiac', sensitivity: 2 }, action: 'read', env: { hour: 10 } }, 'allow', 'abac-cardio-cardiac', ['log_access', 'sanitize_phi']],
    [{ subject: { role: 'cardiologist' }, object: { type: 'cardiac', sensitivity: 3 }, action: 'read', env: { hour: 10 } }, 'deny', null, []],
    [{ subject: { role: 'billing_clerk' }, object: { type: 'billing', sensitivity: 1 }, action: 'read', env: { hour: 10, baaValid: true } }, 'allow', 'abac-billing-basic', ['log_access']],
    [{ subject: { role: 'billing_clerk' }, object: { type: 'billing', sensitivity: 2 }, action: 'read', env: { hour: 10, baaValid: true } }, 'deny', null, []],
    [{ subject: { role: 'cardiologist' }, object: { type: 'cardiac', sensitivity: 2 }, action: 'read', env: { hour: 7 } }, 'deny', null, []],
  ];

  const run = (relabelFirst) => fixtures.map(([request, decision, policyId, obligations], index) => {
    const expected = index === 0 && relabelFirst ? 'deny' : decision;
    const res = svc.evaluatePolicyDecision(policies, request, expected);
    assert.equal(res.decision, decision, 'request ' + index + ' decision');
    assert.equal(res.correct, decision === expected, 'request ' + index + ' correctness');
    assert.equal(res.matchedPolicyId, policyId, 'request ' + index + ' matched policy');
    assert.deepEqual(res.obligations, obligations, 'request ' + index + ' obligations');
    assert.ok(Number.isFinite(res.latencyMs) && res.latencyMs >= 0, 'request ' + index + ' latency');
    return res;
  });

  const accurate = run(false);
  assert.equal(accurate.filter((r) => r.correct).length, 5);
  const relabeled = run(true);
  assert.equal(relabeled.filter((r) => r.correct).length, 4);

  // 4. Latency summary must match an independent computation.
  const latencies = accurate.map((r) => r.latencyMs);
  const summary = svc.summarizeLatency(latencies);
  assert.equal(summary.count, latencies.length);
  assert.ok(Math.abs(summary.meanMs - mean(latencies)) < 1e-9);
  assert.ok(Math.abs(summary.sdMs - populationSd(latencies)) < 1e-9);
  assert.equal(summary.minMs, Math.min(...latencies));
  assert.equal(summary.maxMs, Math.max(...latencies));

  const fixed = svc.summarizeLatency([10, 12, 14]);
  assert.equal(fixed.count, 3);
  assert.equal(fixed.meanMs, 12);
  assert.ok(Math.abs(fixed.sdMs - Math.sqrt(8 / 3)) < 1e-9);
  assert.equal(fixed.minMs, 10);
  assert.equal(fixed.maxMs, 14);

  // 5. Risk score and paper §4.2 thresholds (strictly-greater termination).
  assert.equal(svc.computeRiskScore([5, 3], 2), 16);
  assert.throws(() => svc.computeRiskScore([6], 1), RangeError);

  const thresholds = svc.getThresholds();
  assert.equal(typeof thresholds, 'object');
  assert.equal(thresholds.cardiologist, 20);
  const billingRole = ['billing_clerk', 'billing clerk', 'billingClerk'].find(
    (k) => typeof thresholds[k] === 'number',
  );
  assert.ok(billingRole, 'billing clerk threshold must be effective');
  assert.equal(thresholds[billingRole], 10);

  const thresholdCases = [
    ['cardiologist', 20, false],
    ['cardiologist', 21, true],
    [billingRole, 10, false],
    [billingRole, 11, true],
  ];
  let terminated = 0;
  for (const [role, score, expected] of thresholdCases) {
    const result = svc.evaluateRiskThreshold(role, score);
    assert.equal(result.exceeded, expected, role + ' score ' + score + ' exceeded');
    assert.equal(result.terminate, expected, role + ' score ' + score + ' terminate');
    if (result.terminate) terminated += 1;
  }
  assert.equal(terminated / thresholdCases.length, 0.5);

  // 6. Real DSH session events are observed through the native session/event channel.
  assert.equal(typeof svc.getObservedEvents, 'function');
  const created = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const session = created && typeof created.then === 'function' ? await created : created;
  assert.ok(session && typeof session.id === 'string', 'a real session must be created');
  assert.equal(typeof session.append, 'function');

  const appended = session.append([
    ['turn/start', { turn: 0 }],
    ['step/start', { turn: 0, step: 0 }],
  ]);
  assert.equal(appended.length, 2);
  assert.ok(appended.every((e) => typeof e.seq === 'number'));

  const observed = svc.getObservedEvents().filter((e) => e.sessionId === session.id);
  assert.deepEqual(observed.map((e) => e.type), ['turn/start', 'step/start']);
  assert.deepEqual(observed.map((e) => e.seq), appended.map((e) => e.seq));
  assert.ok(observed.every((e) => e.sessionId === session.id));

  if (helpers && typeof helpers === 'object' && helpers.dispose === 'function') helpers.dispose();
}
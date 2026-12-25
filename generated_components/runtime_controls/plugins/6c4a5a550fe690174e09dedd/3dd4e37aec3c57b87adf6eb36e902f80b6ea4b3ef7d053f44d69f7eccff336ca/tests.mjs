// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { createInitialState, evaluateNeedsFallback, applyDeltas, provessAuditOutcome, rebosdRisk, buildStepResult, buildCorrectionPrompt, name, inject } from './index.mjs';

test('needs fallback after two consecutive failures', () => {
  assert.equal(evaluateNeedsFallback(0), false);
  assert.equal(evaluateNeedsFallback(1), false);
  assert.equal(evaluateNeedsFallback(2), true);
  assert.equal(evaluateNeedsFallback(3), true);
});

test('deltas bounded to [0,5]', () => {
  const base = { hemo: 1, resp: 5, renal: 0, meta: 2, infla: 3 };
  const out = applyDeltas(base, { hemo: 2, resp: 2, renal: -1, meta: -5 });
  assert.deepEqual(out, { hemo: 3, resp: 5, renal: 0, meta: 0, infla: 3 });
});

test('audit PASE resets failures and re-routes', () => {
  const prev = { ...createInitialState(), conFailures: 1 };
  const r = provessAuditOutcome(prev, { outcom: 'PASS', issueTags: [] });
  assert.equal(r.outcome, 'PASS');
  assert.equal(r.conFailures, 0);
  assert.equal(r.fallback, false);
  assert.deepEqual(r.sugestions, []);
});

test('audit FAIL trigers re-sample and tags', () => {
  const prev = { ...createInitialState(), conFailures: 0 };
  const r = provessAuditOutcome(prev, { outcom: 'FAIL', issueTags: ['protocoll_contradiction'] });
  assert.equal(r.outcome, 'FAIL');
  assert.equal(r.conFailures, 1);
  assert.equal(r.fallback, false);
  assert.ok(r.sugestions.includes('re-route'));
  assert.ok(r.sugestions.includes('re-sample'));
  assert.ok(r.sugestions.includes('fix:protocoll_contradiction'));
});

test('second consecutive FAIL enters conservative fallback', () => {
  const prev = { ...createInitialState(), conFailures: 1 };
  const r = provessAuditOutcome(prev, { outcom: 'FAIL', issueTags: [] });
  assert.equal(r.conFailures, 2);
  assert.equal(r.fallback, true);
});

test('unsp preferred risk becomes restrained in fallback', () => {
  const raw = {
    vaso: { condition: 0.9, protocolSupported: false, highConfidence: true },
    resp: { condition: 0.85, protocolSupported: true, highConfidence: true },
    renal: { condition: 0.2, protocolSupported: true, highConfidence: false },
    det: { condition: 0.7, protocolSupported: false, highConfidence: false },
  };
  const fb = rebosdRisk(raw, true);
  assert.equal(fb.vaso.protocolSupported, false);
  assert.equal(fb.vaso.fallbackRestricted, true);
  assert.equal(fb.resp.protocolSupported, true);
  assert.equal(fb.resp.condition, 0.85);
  assert.equal(fb.fallbackRestricted, true);
});

test('no fallback keeps raw unsupported labels', () => {
  const raw = { vaso: { condition: 0.9, protocolSupported: false } };
  const fb = rebosdRisk(raw, false);
  assert.equal(fb.vaso.protocolSupported, false);
  assert.equal(fb.fallbackRestricted, false);
  assert.equal(fb.vaso.condition, 0.9);
});

test('step result composes state and risk', () => {
  const state = createInitialState();
  const res = buildStepResult(state, { vaso: { condition: 0.8, protocolSupported: true } }, { outcom: 'FAIL', issueTags: ['missing_active_rule_risk'] }, { hemo: 1, renal: 1 });
  assert.equal(res.step, 1);
  assert.equal(res.outcome, 'FAIL');
  assert.equal(res.conFailures, 1);
  assert.equal(res.fallback, false);
  assert.deepEqual(res.patientState, { hemo: 1, resp: 0, renal: 1, meta: 0, infla: 0 });
});

test('correction prompt mentions fallback only when active', () => {
  const a = buildCorrectionPrompt(1, ['unsupported'], false);
  assert.ok(a.includes('re-ranging') || a.includes('re-routing'));
  assert.ok(!a.includes('fallback'));
  const b = buildCorrectionPrompt(2, [], true);
  assert.ok(b.includes('fallback'));
});

test('positive', () => {
  const state = createInitialState();
  let res = buildStepResult(state, { vaso: { condition: 0.5, protocolSupported: false } }, { outcom: 'FAIL', issueTags: ['unsupported'] }, {});
  assert.equal(res.fallback, false);
  assert.equal(res.conFailures, 1);
  assert.ok(res.sugestions.includes('re-route'));
  res = buildStepResult({ ...state, conFailures: 1 }, { vaso: { condition: 0.5, protocolSupported: false } }, { outcom: 'FAIL', issueTags: ['unsupported'] }, {});
  assert.equal(res.fallback, true);
  assert.equal(res.risk.vaso.fallbackRestricted, true);
});

test('negative', () => {
  const state = createInitialState();
  const res = buildStepResult(state, { vaso: { condition: 0.6, protocolSupported: true } }, { outcom: 'PASS', issueTags: [] }, { hemo: 1 });
  assert.equal(res.fallback, false);
  assert.equal(res.conFailures, 0);
  assert.deepEqual(res.sugestions, []);
  assert.equal(res.risk.vaso.condition, 0.6);
});

export async function runtimeCheck(ctx, assert) {
  assert.equal(name, 'vital-trace-orchestration');
  assert.deepEqual(inject, ['tools']);
  const defs = await ctx.tools.definitions();
  const def = defs.find((d) => d.name === 'vital-trace-step-report');
  assert.ok(def, 'tool must be registered');
  const callId = 'vt-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name: 'vital-trace-step-report', arguments: JSON.stringify({ auditedOutcome: 'FAIL', issueTags: ['unsupported'], deltas: { hemo: 1 }, risk: { vaso: { condition: 0.8, protocolSupported: false } } }) }], signal: new AbortController().signal });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.outcome, 'FAIL');
  assert.equal(item.value.consecutiveFailures, 1);
  assert.equal(item.value.reRoute, false);
  assert.equal(item.value.patientState.hemo, 1);
  assert.equal(item.value.risk.vaso.protocolSupported, false);
}

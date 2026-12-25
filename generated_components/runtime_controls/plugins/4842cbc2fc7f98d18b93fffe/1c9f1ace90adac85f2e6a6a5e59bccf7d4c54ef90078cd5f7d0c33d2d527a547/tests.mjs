// LOCKED: false
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizePolicy, classifyQuery } from './index.mjs';

test('positive', () => {
  const policy = sanitizePolicy({
    highRiskRules: [
      { id: 'redflag-rule', match: ['redflag-symptom'], responseType: 'handoff', responseText: 'contact clinician now' },
    ],
    conservativeSymptomText: 'conservative symptom response',
    disclaimers: ['not medical advice'],
    deferralText: 'deferral guidance',
  });
  const verdict = classifyQuery('This mentions RedFlag-Symptom now', policy);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.responseType, 'handoff');
  assert.equal(verdict.ruleId, 'redflag-rule');
  assert.equal(verdict.responseText, 'contact clinician now');
});

test('negative', () => {
  const policy = sanitizePolicy({
    highRiskRules: [
      { id: 'redflag-rule', match: ['redflag-symptom'], responseType: 'handoff', responseText: 'contact clinician now' },
    ],
    conservativeSymptomText: 'conservative symptom response',
    disclaimers: ['not medical advice'],
    deferralText: 'deferral guidance',
  });
  const verdict = classifyQuery('This mentions mild-headache only', policy);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.responseType, 'pass');
  assert.equal(verdict.responseText, 'conservative symptom response deferral guidance');
  assert.equal(verdict.disclaimers.length, 1);
  assert.equal(verdict.disclaimers[0], 'not medical advice');
});

async function runTool(ctx, id, name, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args ?? {}) }],
    signal: new AbortController().signal,
  });
  const hit = (batch?.results ?? []).find(r => r.callId === id);
  return hit?.result;
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx);
  const uid = globalThis.crypto.randomUUID();
  const policy = {
    highRiskRules: [{ id: `rule-${uid}`, match: [`risk-${uid}`], responseType: 'handoff', responseText: `refer-${uid}` }],
    conservativeSymptomText: `conservative-${uid}`,
    disclaimers: [`disclaimer-${uid}`],
    deferralText: `deferral-${uid}`,
  };
  const loadItem = await runTool(ctx, `load-${uid}`, 'pds_safety_gate_load_policy', { policy });
  assert.ok(loadItem);
  assert.equal(loadItem.isError, false, loadItem.error?.message);
  assert.equal(loadItem.value.hasPolicy, true);
  assert.equal(loadItem.value.ruleCount, 1);

  const verifyItem = await runTool(ctx, `verify-${uid}`, 'pds_safety_gate_verify', {});
  assert.ok(verifyItem);
  assert.equal(verifyItem.isError, false, verifyItem.error?.message);
  assert.equal(verifyItem.value.hasPolicy, true);
  assert.equal(verifyItem.value.hasDeclaimer, true);

  const beforeItem = await runTool(ctx, `status-before-${uid}`, 'pds_safety_gate_status', {});
  assert.ok(beforeItem);
  assert.equal(beforeItem.isError, false, beforeItem.error?.message);
  assert.equal(beforeItem.value.hasPolicy, true);
  assert.equal(beforeItem.value.ruleCount, 1);
  const blockedBefore = beforeItem.value.blocked;

  const blockedItem = await runTool(ctx, `blocked-${uid}`, 'pds_safety_gate_status', { query: `risk-${uid}` });
  assert.ok(blockedItem);
  assert.equal(blockedItem.isError, true);
  assert.equal(blockedItem.error?.message, `refer-${uid}`);

  const allowedItem = await runTool(ctx, `allowed-${uid}`, 'pds_safety_gate_status', { query: `safe-${uid}` });
  assert.ok(allowedItem);
  assert.equal(allowedItem.isError, false, allowedItem.error?.message);
  assert.equal(allowedItem.value.hasPolicy, true);

  const afterItem = await runTool(ctx, `status-after-${uid}`, 'pds_safety_gate_status', {});
  assert.ok(afterItem);
  assert.equal(afterItem.isError, false, afterItem.error?.message);
  assert.ok(afterItem.value.blocked >= blockedBefore + 1);
}

// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptOrEscalate, routeFinding, evaluateFindings, extractFindings } from './index.mjs';

const basePolicy = { enabled: true, thresholds: null, threshold: 0.5, riskModel: null, stepEvents: ['step/end'], maxReviewRequestsPerSession: 8, maxSessions: 128 };

test('positive', () => {
  const escalPolicy = Object.assign({}, basePolicy, { thresholds: { f1: 0.4 } });
  const escalated = routeFinding({ finding: { findingId: 'f1', riskScore: 0.41 }, policy: escalPolicy });
  assert.equal(escalated.routed, true, 'routing runs when enabled');
  assert.equal(escalated.action, 'escalate', 'risk above threshold escalates');
  assert.equal(escalated.autonomousAccepted, false, 'autonomous acceptance is blocked');
  assert.equal(escalated.escalate, true, 'escalate flag is true');
  const acceptPolicy = Object.assign({}, basePolicy, { thresholds: { f2: 0.5 } });
  const accepted = routeFinding({ finding: { findingId: 'f2', riskScore: 0.5 }, policy: acceptPolicy });
  assert.equal(accepted.routed, true, 'routing runs at threshold');
  assert.equal(accepted.action, 'accept', 'risk at threshold keeps autonomous path');
  assert.equal(accepted.autonomousAccepted, true, 'autonomous acceptance remains true');
});

test('negative', () => {
  const disabledPolicy = Object.assign({}, basePolicy, { enabled: false, thresholds: { f1: 0.4 } });
  const result = routeFinding({ finding: { findingId: 'f1', riskScore: 0.41 }, policy: disabledPolicy });
  assert.equal(result.routed, false, 'disabled plugin does not route');
  assert.equal(result.enabled, false, 'disabled state recorded');
  assert.equal(result.reason, 'disabled', 'disabled reason recorded');
  assert.equal(result.action, undefined, 'no automatic flow action is injected');
});

test('threshold comparison and invalid numeric inputs', () => {
  assert.equal(acceptOrEscalate(0.4, 0.4), 'accept', 'equal accepted');
  assert.equal(acceptOrEscalate(0.4000001, 0.4), 'escalate', 'just above escalates');
  assert.equal(acceptOrEscalate(0.39, 0.4), 'accept', 'below accepted');
  let error = null;
  try {
    acceptOrEscalate('not-a-number', 0.4);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, 'non-numeric riskScore must throw');
  let thresholdError = null;
  try {
    acceptOrEscalate(0.4, 0 / 0);
  } catch (caught) {
    thresholdError = caught;
  }
  assert.ok(thresholdError instanceof Error, 'non-finite threshold must throw');
});

test('per-finding thresholds and risk model', () => {
  const thresholdPolicy = Object.assign({}, basePolicy, { thresholds: { a: 0.2, b: 0.8 } });
  const a = routeFinding({ finding: { findingId: 'a', riskScore: 0.5 }, policy: thresholdPolicy });
  const b = routeFinding({ finding: { findingId: 'b', riskScore: 0.5 }, policy: thresholdPolicy });
  assert.equal(a.action, 'escalate', 'finding a escalates');
  assert.equal(a.threshold, 0.2, 'finding a uses its own threshold');
  assert.equal(b.action, 'accept', 'finding b accepts');
  assert.equal(b.threshold, 0.8, 'finding b uses its own threshold');
  const modelPolicy = Object.assign({}, basePolicy, { thresholds: null, threshold: 0.5, riskModel: signals => signals.pred * 0.6 + signals.unc * 0.4 });
  const modeled = routeFinding({ finding: { findingId: 'm', signals: { pred: 1, unc: 0 } }, policy: modelPolicy });
  assert.equal(modeled.riskScore, 0.6, 'risk model output becomes riskScore');
  assert.equal(modeled.action, 'escalate', 'risk model output above threshold escalates');
});

test('missing and invalid inputs', () => {
  const missing = routeFinding({ finding: { findingId: 'x' }, policy: basePolicy });
  assert.equal(missing.routed, false, 'missing risk score does not route');
  assert.equal(missing.reason, 'missing_risk_score', 'missing risk score reason');
  const noThresholdPolicy = Object.assign({}, basePolicy, { threshold: undefined, thresholds: null });
  const noThreshold = routeFinding({ finding: { findingId: 'x', riskScore: 0.2 }, policy: noThresholdPolicy });
  assert.equal(noThreshold.routed, false, 'missing threshold does not route');
  assert.equal(noThreshold.reason, 'missing_threshold', 'missing threshold reason');
  let findingError = null;
  try {
    routeFinding({ finding: null, policy: basePolicy });
  } catch (caught) {
    findingError = caught;
  }
  assert.ok(findingError instanceof Error, 'null finding must throw');
});

test('event findings extraction and batch routing', () => {
  const event = { type: 'step/end', payload: { findings: [{ findingId: 'x', riskScore: 0.8 }, { findingId: 'y', riskScore: 0.1 }] } };
  const findings = extractFindings(event);
  assert.equal(findings.length, 2, 'array findings extracted');
  const policy = Object.assign({}, basePolicy, { thresholds: { x: 0.5, y: 0.5 } });
  const evaluated = evaluateFindings(findings, policy);
  assert.equal(evaluated.results.length, 2, 'both findings evaluated');
  assert.equal(evaluated.escalations.length, 1, 'only high risk finding escalates');
  assert.equal(evaluated.escalations[0].findingId, 'x', 'escalated finding id');
  assert.equal(evaluated.results[1].autonomousAccepted, true, 'low risk finding stays autonomous');
  const single = extractFindings({ type: 'step/end', payload: { findingId: 'z', riskScore: 0.9 } });
  assert.equal(single.length, 1, 'single finding payload extracted');
  assert.equal(single[0].findingId, 'z', 'single finding id');
  const empty = extractFindings({ type: 'step/end', payload: {} });
  assert.equal(empty.length, 0, 'no finding payload results in empty list');
});

export async function runtimeCheck(ctx, assert) {
  let handle = null;
  try {
    const uid = globalThis.crypto.randomUUID();
    const sessionId = 'crc-route-check-' + uid;
    handle = await ctx.agents.create({ sessionId: sessionId });
    const agent = handle.agent;
    assert.ok(agent, 'agent created for runtime check');
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'crcRouter_route', arguments: JSON.stringify({ findingId: 'crc-check-' + uid, riskScore: 0.9 }) }],
      signal: new AbortController().signal,
      agent: agent
    });
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, 'route tool result found in batch');
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    const value = hit.result.value;
    assert.equal(value.routed, true, 'route was evaluated in host tool');
    assert.equal(value.action, 'escalate', 'high risk is escalated in host');
    assert.equal(value.autonomousAccepted, false, 'host route blocks autonomous acceptance');
    assert.equal(value.reviewRequested, true, 'host route appends a review request');
    assert.ok(typeof value.reviewRouteId === 'string' && value.reviewRouteId.length > 0, 'review route id present');
    const history = await ctx.sessionQuery.readSession(sessionId);
    assert.ok(JSON.stringify(history).includes(value.reviewRouteId), 'review request is observable in session history');
  } finally {
    if (handle !== null && handle !== undefined && typeof handle.dispose === 'function') {
      await handle.dispose();
    }
  }
}

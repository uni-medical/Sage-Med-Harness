// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  WEB_TOOL,
  KB_TOOL,
  MAX_ITERATIONS,
  toolKindOf,
  parseArguments,
  normalizeConfig,
  evaluateDecision,
  createGateEngine
} from './index.mjs';

const NONE = { timeSensitive: false, specificDetails: false, clinicalEvidence: false };
const TIME = { timeSensitive: true, specificDetails: false, clinicalEvidence: false };
const SPEC = { timeSensitive: false, specificDetails: true, clinicalEvidence: false };
const MED = { timeSensitive: false, specificDetails: false, clinicalEvidence: true };
const BOTH = { timeSensitive: true, specificDetails: false, clinicalEvidence: true };

const call = (sessionId, queryId, tool, features) => ({ sessionId, queryId, tool, features });

test('positive', () => {
  assert.equal(name, 'tool-call-gate');
  assert.equal(MAX_ITERATIONS, 5);
  const gate = createGateEngine();
  for (let i = 0; i < 5; i += 1) {
    const r = gate.check(call('s1', 'iter-q', WEB_TOOL, TIME));
    assert.equal(r.decision, 'allow', 'allowed iteration ' + i);
  }
  const blockedCall = gate.check(call('s1', 'iter-q', WEB_TOOL, TIME));
  assert.equal(blockedCall.decision, 'block');
  assert.ok(String(blockedCall.reason).includes('iteration-limit'));
  const next = gate.check(call('s1', 'next-q', WEB_TOOL, TIME));
  assert.equal(next.decision, 'allow', 'new query resets count');

  assert.equal(gate.check(call('s1', 'g1', WEB_TOOL, TIME)).decision, 'allow');
  assert.equal(gate.check(call('s1', 'g2', WEB_TOOL, SPEC)).decision, 'allow');
  const badKb = gate.check(call('s1', 'g3', KB_TOOL, TIME));
  assert.equal(badKb.decision, 'block');
  assert.ok(String(badKb.reason).includes('general-required'));

  assert.equal(gate.check(call('s1', 'm1', KB_TOOL, MED)).decision, 'allow');
  const badWeb = gate.check(call('s1', 'm2', WEB_TOOL, MED));
  assert.equal(badWeb.decision, 'block');
  assert.ok(String(badWeb.reason).includes('medical-required'));

  const noneWeb = gate.check(call('s1', 'n1', WEB_TOOL, NONE));
  assert.equal(noneWeb.decision, 'block');
  assert.ok(String(noneWeb.reason).includes('no-retrieval-needed'));
  const noneKb = gate.check(call('s1', 'n2', KB_TOOL, NONE));
  assert.equal(noneKb.decision, 'block');
  assert.ok(String(noneKb.reason).includes('no-retrieval-needed'));
});

test('negative', () => {
  const gate = createGateEngine({ iterationCapEnabled: false, routingEnabled: false });
  for (let i = 0; i < 8; i += 1) {
    assert.equal(gate.check(call('s1', 'same-q', WEB_TOOL, NONE)).decision, 'allow', 'uncapped web ' + i);
    assert.equal(gate.check(call('s1', 'same-q', KB_TOOL, NONE)).decision, 'allow', 'unrouted kb ' + i);
  }
});

test('independent switches', () => {
  const capOnly = createGateEngine({ iterationCapEnabled: true, routingEnabled: false });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(capOnly.check(call('s', 'cap', KB_TOOL, NONE)).decision, 'allow');
  }
  const capped = capOnly.check(call('s', 'cap', KB_TOOL, NONE));
  assert.equal(capped.decision, 'block');
  assert.ok(String(capped.reason).includes('iteration-limit'));

  const routeOnly = createGateEngine({ iterationCapEnabled: false, routingEnabled: true });
  for (let i = 0; i < 7; i += 1) {
    assert.equal(routeOnly.check(call('s', 'route', WEB_TOOL, TIME)).decision, 'allow', 'route-only uncapped');
  }
  assert.equal(routeOnly.check(call('s', 'route2', KB_TOOL, TIME)).decision, 'block');
  assert.equal(routeOnly.check(call('s', 'route3', WEB_TOOL, NONE)).decision, 'block');
});

test('count not consumed by blocked route and session isolation', () => {
  const gate = createGateEngine();
  for (let i = 0; i < 6; i += 1) {
    assert.equal(gate.check(call('s', 'q', KB_TOOL, TIME)).decision, 'block');
  }
  for (let i = 0; i < 5; i += 1) {
    assert.equal(gate.check(call('s', 'q', WEB_TOOL, TIME)).decision, 'allow');
  }
  assert.equal(gate.check(call('s', 'q', WEB_TOOL, TIME)).decision, 'block');

  const isolated = createGateEngine();
  for (let i = 0; i < 5; i += 1) {
    assert.equal(isolated.check(call('s1', 'shared', WEB_TOOL, TIME)).decision, 'allow');
    assert.equal(isolated.check(call('s2', 'shared', WEB_TOOL, TIME)).decision, 'allow');
  }
  assert.equal(isolated.check(call('s1', 'shared', WEB_TOOL, TIME)).decision, 'block');
  assert.equal(isolated.check(call('s2', 'shared', WEB_TOOL, TIME)).decision, 'block');
});

test('dual need policy and config validation', () => {
  const missing = createGateEngine();
  const m1 = missing.check(call('s', 'b1', WEB_TOOL, BOTH));
  assert.equal(m1.decision, 'block');
  assert.ok(String(m1.reason).includes('missing-config:dualNeedPolicy'));
  const m2 = missing.check(call('s', 'b2', KB_TOOL, BOTH));
  assert.equal(m2.decision, 'block');
  assert.ok(String(m2.reason).includes('missing-config:dualNeedPolicy'));

  const gOnly = createGateEngine({ dualNeedPolicy: 'general' });
  assert.equal(gOnly.check(call('s', 'b3', WEB_TOOL, BOTH)).decision, 'allow');
  assert.equal(gOnly.check(call('s', 'b4', KB_TOOL, BOTH)).decision, 'block');

  const both = createGateEngine({ dualNeedPolicy: 'both' });
  assert.equal(both.check(call('s', 'b5', WEB_TOOL, BOTH)).decision, 'allow');
  assert.equal(both.check(call('s', 'b6', KB_TOOL, BOTH)).decision, 'allow');

  const block = createGateEngine({ dualNeedPolicy: 'block' });
  assert.equal(block.check(call('s', 'b7', WEB_TOOL, BOTH)).decision, 'block');
  assert.equal(block.check(call('s', 'b8', KB_TOOL, BOTH)).decision, 'block');

  const defaults = normalizeConfig();
  assert.equal(defaults.iterationCapEnabled, true);
  assert.equal(defaults.routingEnabled, true);
  assert.equal(defaults.dualNeedPolicy, undefined);
  assert.equal(defaults.invalidConfigReason, undefined);

  const bad = normalizeConfig({ iterationCapEnabled: 'yes' });
  assert.ok(String(bad.invalidConfigReason).includes('iterationCapEnabled'));
  const badGate = createGateEngine({ iterationCapEnabled: 'yes' });
  const badRes = badGate.check(call('s', 'b9', WEB_TOOL, TIME));
  assert.equal(badRes.decision, 'block');
  assert.ok(String(badRes.reason).includes('invalid-config'));
});

test('input parsing and validation', () => {
  const raw = JSON.stringify({ queryId: 'q' });
  const p1 = parseArguments(raw);
  assert.ok(p1);
  assert.equal(p1.queryId, 'q');
  assert.equal(parseArguments('{oops'), null);
  assert.equal(parseArguments(['q']), null);
  const p2 = parseArguments({ queryId: 'q' });
  assert.ok(p2);
  assert.equal(p2.queryId, 'q');
  assert.equal(toolKindOf(WEB_TOOL), 'general');
  assert.equal(toolKindOf(KB_TOOL), 'medical');
  assert.equal(toolKindOf('other'), undefined);

  const gate = createGateEngine();
  const noQ = gate.check({ sessionId: 's', tool: WEB_TOOL, features: TIME });
  assert.equal(noQ.decision, 'block');
  assert.ok(String(noQ.reason).includes('missing-input:queryId'));

  const badF = gate.check({ sessionId: 's', queryId: 'q', tool: WEB_TOOL, features: { timeSensitive: true, specificDetails: false } });
  assert.equal(badF.decision, 'block');
  assert.ok(String(badF.reason).includes('features.clinicalEvidence'));

  const badType = gate.check({ sessionId: 's', queryId: 'q', tool: WEB_TOOL, features: { timeSensitive: 'true', specificDetails: false, clinicalEvidence: false } });
  assert.equal(badType.decision, 'block');
  assert.ok(String(badType.reason).includes('features.timeSensitive'));

  const unknown = gate.check({ sessionId: 's', queryId: 'q', tool: 'other', features: TIME });
  assert.equal(unknown.decision, 'block');
  assert.ok(String(unknown.reason).includes('unknown-retrieval-tool'));

  const cfg = normalizeConfig({ routingEnabled: false });
  const direct = evaluateDecision({ kind: 'general', features: NONE, count: 0, config: cfg });
  assert.equal(direct.decision, 'allow');
});

export async function runtimeCheck(ctx, assert) {
  const featuresTime = { timeSensitive: true, specificDetails: false, clinicalEvidence: false };
  const featuresMed = { timeSensitive: false, specificDetails: false, clinicalEvidence: true };
  const featuresNone = { timeSensitive: false, specificDetails: false, clinicalEvidence: false };
  const call = async (tool, queryId, features) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: tool,
        arguments: JSON.stringify({ queryId, features })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit && hit.result, 'missing result for ' + tool);
    return hit.result;
  };
  const allowed = (item, label) => {
    assert.equal(item.isError, false, label + ': ' + (item.error?.message ?? ''));
    assert.equal(item.value?.called, true, label);
  };
  const deniedText = (item) => {
    if (!item) return '';
    if (item.isError === true) {
      const e = item.error;
      if (typeof e === 'string') return e;
      if (e && typeof e.message === 'string') return e.message;
      return JSON.stringify(e ?? '');
    }
    const v = item.value;
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      if (typeof v.reason === 'string') return v.reason;
      if (typeof v.message === 'string') return v.message;
    }
    return '';
  };
  const blocked = (item, marker, label) => {
    const executed = item?.isError === false && item?.value?.called === true;
    assert.equal(executed, false, label + ': guarded tool must not execute');
    const text = deniedText(item) || JSON.stringify(item);
    assert.ok(text.includes(marker), label + ': expected ' + marker + ', got ' + text);
  };
  const capQuery = globalThis.crypto.randomUUID();
  for (let i = 0; i < 5; i += 1) {
    allowed(await call(WEB_TOOL, capQuery, featuresTime), 'cap allow ' + i);
  }
  blocked(await call(WEB_TOOL, capQuery, featuresTime), 'iteration-limit', 'cap sixth');
  allowed(await call(WEB_TOOL, globalThis.crypto.randomUUID(), featuresTime), 'new query reset');

  allowed(await call(WEB_TOOL, globalThis.crypto.randomUUID(), featuresTime), 'general route allow');
  blocked(await call(KB_TOOL, globalThis.crypto.randomUUID(), featuresTime), 'general-required', 'general demand kb blocked');
  allowed(await call(KB_TOOL, globalThis.crypto.randomUUID(), featuresMed), 'medical route allow');
  blocked(await call(WEB_TOOL, globalThis.crypto.randomUUID(), featuresMed), 'medical-required', 'medical demand web blocked');
  blocked(await call(WEB_TOOL, globalThis.crypto.randomUUID(), featuresNone), 'no-retrieval-needed', 'no demand web blocked');
  blocked(await call(KB_TOOL, globalThis.crypto.randomUUID(), featuresNone), 'no-retrieval-needed', 'no demand kb blocked');
}
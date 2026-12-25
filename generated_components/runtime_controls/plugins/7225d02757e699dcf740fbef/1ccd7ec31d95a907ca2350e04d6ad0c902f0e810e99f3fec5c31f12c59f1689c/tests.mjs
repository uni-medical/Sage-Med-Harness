// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ALLOWED_AGENTS,
  normalizeAllowedAgents,
  normalizeJsonCharacters,
  extractBalancedJsonObjects,
  stripTrailingCommas,
  validateRouteObject,
  recoveOrchestratorRoute,
  applyRecoveredRoute,
  normalizeRoutingState,
  isOrchestratorRouteEvent,
  extractRouteOutputFromEvent
} from './index.mjs';
const ALLOWED_AGENTS = ['agent_alpha', 'agent_beta'];
const VALID_ROUTE = {
  next: ['agent_alpha'],
  why: 'synthetic route reason',
  evidence: ['synthetic quote']
};
const EMBEDDED_OUTPUT = 'route dump: ' + JSON.stringify(VALID_ROUTE) + ' end';
test('positive', () => {
  const result = recoveOrchestratorRoute(EMBEDDED_OUTPUT, { allowedAgents: ALLOWED_AGENTS, recoveryEnabled: true });
  assert.equal(result.recovered, true);
  assert.equal(result.via, 'embedded-balanced');
  assert.equal(result.reason, null);
  assert.equal(result.directParseFailed, true);
  assert.deepEqual(result.route, VALID_ROUTE);
  const existing = { pendingAgents: ['agent_beta'], completedAgents: [] };
  const updated = applyRecoveredRoute(existing, result.route);
  assert.deepEqual(updated.routingDecision, VALID_ROUTE);
  assert.deepEqual(updated.pendingAgents, ['agent_beta']);
  assert.equal(existing.routingDecision, undefined);
});
test('negative', () => {
  const result = recoveOrchestratorRoute(EMBEDDED_OUTPUT, { allowedAgents: ALLOWED_AGENTS, recoveryEnabled: false });
  assert.equal(result.recovered, false);
  assert.equal(result.via, null);
  assert.equal(result.route, null);
  assert.equal(result.reason, 'recovery-disabled');
  assert.throws(() => applyRecoveredRoute({}, result.route), Error);
});
test('repaired route from typographic quotes and trailing comma', () => {
  const raw = 'prefix: {“next”: [“agent_alpha”], “why”: “synthetic route reason”, “evidence”: [“synthetic quote”],} suffix';
  const result = recoveOrchestratorRoute(raw, { allowedAgents: ALLOWED_AGENTS });
  assert.equal(result.recovered, true);
  assert.equal(result.via, 'repaired-embedded');
  assert.deepEqual(result.route, VALID_ROUTE);
});
test('route validation enforces exact keys, allowed agents, and why length', () => {
  assert.equal(validateRouteObject(VALID_ROUTE, ALLOWED_AGENTS), true);
  assert.equal(validateRouteObject({ ...VALID_ROUTE, next: ['agent_unknown'] }, ALLOWED_AGENTS), false);
  assert.equal(validateRouteObject({ ...VALID_ROUTE, extra: true }, ALLOWED_AGENTS), false);
  assert.equal(validateRouteObject({ ...VALID_ROUTE, evidence: 'not an array' }, ALLOWED_AGENTS), false);
  const exact30 = new Array(30).fill('word').join(' ');
  const over30 = new Array(31).fill('word').join(' ');
  assert.equal(validateRouteObject({ ...VALID_ROUTE, why: exact30 }, ALLOWED_AGENTS), true);
  assert.equal(validateRouteObject({ ...VALID_ROUTE, why: over30 }, ALLOWED_AGENTS), false);
  assert.equal(validateRouteObject({ next: [], why: 'no criteria met', evidence: [] }, ALLOWED_AGENTS), true);
  assert.equal(validateRouteObject({ next: [DEFAULT_ALLOWED_AGENTS[0]], why: 'synthetic route reason', evidence: [] }, undefined), true);
});
test('allowed agent list normalization and JSON object state input', () => {
  assert.deepEqual(normalizeAllowedAgents(['agent_alpha', 'agent_beta']), ['agent_alpha', 'agent_beta']);
  assert.equal(normalizeAllowedAgents(['']), null);
  assert.equal(normalizeAllowedAgents('agent_alpha'), null);
  assert.equal(normalizeJsonCharacters('“next”'), '"next"');
  assert.equal(stripTrailingCommas('{"a":1,}'), '{"a":1}');
  assert.deepEqual(extractBalancedJsonObjects('prefix {"a":1} suffix'), ['{"a":1}']);
  const stateResult = normalizeRoutingState('{"pendingAgents":[]}');
  assert.equal(stateResult.ok, true);
  assert.deepEqual(stateResult.state, { pendingAgents: [] });
  assert.equal(normalizeRoutingState(42).ok, false);
});
test('orchesstrator session event recognition and output extraction', () => {
  const event = {
    type: 'orchesstrator/route-output',
    data: {
      rawOutput: EMBEDDED_OUTPUT,
      routingState: { pendingAgents: ['agent_beta'] },
      allowedAgents: ALLOWED_AGENTS
    }
  };
  assert.equal(isOrchestratorRouteEvent(event), true);
  assert.equal(extractRouteOutputFromEvent(event), EMBEDDED_OUTPUT);
  assert.equal(isOrchestratorRouteEvent({ type: 'turn/end', data: { text: EMBEDDED_OUTPUT } }), false);
});
export async function runtimeCheck(ctx, assert) {
  const toolName = 'orchesstrator_json_recover';
  const suffix = globalThis.crypto.randomUUID().split('-').join('_');
  const agentName = 'agent_' + suffix;
  const route = { next: [agentName], why: 'clear synthetic signal', evidence: ['synthetic quote'] };
  const rawOutput = 'route output: ' + JSON.stringify(route) + ' end';
  const existingState = { pendingAgents: [], completedAgents: [] };
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs) && defs.some(def => def && def.name === toolName), 'orchesstrator_json_recover is registered');
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify({ rawOutput, existingState, allowedAgents: [agentName] })
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch contains results');
  const hit = batch.results.find(result => result.callId === callId);
  assert.ok(hit, 'tool result for callId exists');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.recovered, true);
  assert.equal(item.value.via, 'embedded-balanced');
  assert.deepEqual(item.value.route, route);
  assert.deepEqual(item.value.routingState.routingDecision, route);
  assert.deepEqual(item.value.routingState.pendingAgents, []);
  const badCallId = globalThis.crypto.randomUUID();
  const badRoute = { next: ['unknown_' + suffix], why: 'clear synthetic signal', evidence: ['synthetic quote'] };
  const badRawOutput = 'route output: ' + JSON.stringify(badRoute) + ' end';
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: toolName,
      arguments: JSON.stringify({ rawOutput: badRawOutput, existingState: {}, allowedAgents: [agentName] })
    }],
    signal: new AbortController().signal
  });
  assert.ok(badBatch && Array.isArray(badBatch.results), 'negative tool batch contains results');
  const badHit = badBatch.results.find(result => result.callId === badCallId);
  assert.ok(badHit, 'negative tool result for callId exists');
  const badItem = badHit.result;
  assert.equal(badItem.isError, false, badItem.error?.message);
  assert.equal(badItem.value.recovered, false);
  assert.equal(badItem.value.route, null);
}

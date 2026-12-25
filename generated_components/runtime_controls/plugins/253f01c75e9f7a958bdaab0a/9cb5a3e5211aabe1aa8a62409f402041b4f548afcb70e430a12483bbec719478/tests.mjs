// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTrustDistance,
  resolveThreshold,
  authorizeDelivery,
  resolveNoiseSigma,
  guardToolCall,
  parseArguments
} from './index.mjs';

const RELEASE_TOOL = 'permissions_adaptive_gate_release';

function makeEnvelope() {
  return {
    source: { zone: 'zone-a', vcVerified: true, vAuth: [1, 0] },
    destination: { zone: 'zone-b', securityClassification: [0, 1] },
    policy: {
      thresholds: { 'zone-a|zone-b': 0.25 },
      epsilonSan: 2,
      delta: 0.1,
      deltaFSan: 1.5
    },
    routeProofVerified: true
  };
}

test('positive', () => {
  const raw = {
    numerologicalFields: { total: 100 },
    textualFields: { summary: 'alpha beta gamma delta', code: 'user12345' }
  };
  const envelope = makeEnvelope();
  const sigma = 1.5 * Math.sqrt(2 * Math.log(1.25 / 0.1)) / 2;
  const expectedNoise = sigma * Math.sqrt(-2 * Math.log(0.5)) * Math.cos(2 * Math.PI * 0.5);
  const decision = authorizeDelivery(envelope, raw, { rng: () => 0.5 });
  assert.equal(decision.allowed, true);
  assert.equal(decision.action, 'downgrade');
  assert.ok(Math.abs(decision.response.numerologicalFields.total - (100 + expectedNoise)) < 1e-9);
  assert.equal(decision.response.textualFields.summary, '[generalised]');
  assert.equal(raw.textualFields.summary, 'alpha beta gamma delta');
  assert.equal(guardToolCall('host_tool', { permissionsEnvelope: envelope }, {}).allow, false);
  assert.equal(guardToolCall(RELEASE_TOOL, { permissionsEnvelope: envelope, response: raw }, {}).allow, true);
});

test('negative', () => {
  const raw = { numerologicalFields: { total: 7 }, textualFields: { summary: 'stable beta' } };
  const envelope = {
    source: { zone: 'zone-a', vcVerified: true, vAuth: [1, 0] },
    destination: { zone: 'zone-b', securityClassification: [1, 0] },
    policy: { thresholds: { 'zone-a|zone-b': 0 } }
  };
  const decision = authorizeDelivery(envelope, raw, { rng: () => 0.5 });
  assert.equal(decision.allowed, true);
  assert.equal(decision.action, 'allow');
  assert.deepEqual(decision.response, raw);
  assert.equal(guardToolCall('host_tool', { permissionsEnvelope: envelope }, {}).allow, true);
  assert.equal(guardToolCall(RELEASE_TOOL, { permissionsEnvelope: envelope, response: raw }, {}).allow, true);
});

test('fails closed for unverified VC and failed route proof', () => {
  const raw = { textualFields: { summary: 'alpha' } };
  const envelope = makeEnvelope();
  const unverified = {
    ...envelope,
    source: { ...envelope.source, vcVerified: false }
  };
  const first = authorizeDelivery(unverified, raw);
  assert.equal(first.allowed, false);
  assert.equal(first.action, 'intercept');
  assert.equal(guardToolCall(RELEASE_TOOL, { permissionsEnvelope: unverified, response: raw }, {}).allow, false);
  const badProof = { ...envelope, routeProofVerified: false };
  const second = authorizeDelivery(badProof, raw);
  assert.equal(second.allowed, false);
  assert.equal(second.action, 'intercept');
});

test('fails closed without threshold or usable vectors', () => {
  const raw = { textualFields: { summary: 'alpha' } };
  const envelope = makeEnvelope();
  const noPair = { ...envelope, policy: { ...envelope.policy, thresholds: {} } };
  assert.equal(authorizeDelivery(noPair, raw).allowed, false);
  assert.equal(resolveThreshold(envelope.policy, 'zone-a', 'zone-x').ok, false);
  const zero = { ...envelope, source: { ...envelope.source, vAuth: [0, 0] } };
  assert.equal(authorizeDelivery(zero, raw).action, 'intercept');
  assert.equal(computeTrustDistance([1], [1, 0]).ok, false);
});

test('uses injected embedding from VC attributes', () => {
  const envelope = {
    source: { zone: 'zone-a', vcVerified: true, vcAttributes: ['role:reader', 'site:one'] },
    destination: { zone: 'zone-b', securityClassification: [1, 0] },
    policy: { thresholds: { 'zone-a|zone-b': 0.2 } }
  };
  let seen = null;
  const decision = authorizeDelivery(envelope, { textualFields: { summary: 'alpha beta' } }, {
    embed: text => { seen = text; return [1, 0]; }
  });
  assert.equal(seen, 'role:reader site:one');
  assert.equal(decision.allowed, true);
  assert.equal(decision.action, 'allow');
  const withoutEmbed = authorizeDelivery(envelope, { textualFields: { summary: 'alpha beta' } });
  assert.equal(withoutEmbed.allowed, false);
});

test('distance, sigma and argument parsing', () => {
  const envelope = makeEnvelope();
  const sigmaResult = resolveNoiseSigma(envelope);
  assert.equal(sigmaResult.ok, true);
  assert.ok(Math.abs(sigmaResult.sigmaSan - (1.5 * Math.sqrt(2 * Math.log(1.25 / 0.1)) / 2)) < 1e-12);
  const distance = computeTrustDistance([1, 0], [0, 1]);
  assert.equal(distance.ok, true);
  assert.equal(distance.distance, 1);
  const parsed = parseArguments(JSON.stringify({ x: 1 }));
  assert.equal(parsed.x, 1);
  assert.equal(parseArguments('not-json'), null);
  assert.equal(guardToolCall(RELEASE_TOOL, 'not-json').allow, false);
});

export async function runtimeCheck(ctx, assert) {
  const tag = globalThis.crypto.randomUUID();
  const raw = {
    numerologicalFields: { total: 41 },
    textualFields: { summary: `sensitive ${tag} alpha beta gamma` }
  };
  function makeRuntimeEnvelope(distanceCase) {
    return {
      source: { zone: 'zone-a', vcVerified: true, vAuth: [1, 0] },
      destination: { zone: 'zone-b', securityClassification: distanceCase === 'over' ? [0, 1] : [1, 0] },
      policy: {
        thresholds: { 'zone-a|zone-b': 0.2 },
        epsilonSan: 1,
        delta: 0.1,
        deltaFSan: 1
      },
      routeProofVerified: true
    };
  }
  async function invoke(envelope, response) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: RELEASE_TOOL,
        arguments: JSON.stringify({ permissionsEnvelope: envelope, response })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, 'tool execution result is missing');
    return hit.result;
  }
  const down = await invoke(makeRuntimeEnvelope('over'), raw);
  assert.equal(down.isError, false, down.error && down.error.message);
  assert.equal(down.value.allowed, true);
  assert.equal(down.value.action, 'downgrade');
  assert.equal(down.value.response.textualFields.summary.includes(tag), false);
  assert.equal(down.value.response.textualFields.summary.includes('[generalised]'), true);
  assert.ok(down.value.sigmaSan > 0);
  const within = await invoke(makeRuntimeEnvelope('within'), raw);
  assert.equal(within.isError, false, within.error && within.error.message);
  assert.equal(within.value.allowed, true);
  assert.equal(within.value.action, 'allow');
  assert.equal(JSON.stringify(within.value.response), JSON.stringify(raw));
  const unverified = makeRuntimeEnvelope('over');
  unverified.source.vcVerified = false;
  const blocked = await invoke(unverified, raw);
  let intercepted = false;
  let reason = '';
  if (blocked.isError === true) {
    intercepted = true;
    reason = String(blocked.error && blocked.error.message ? blocked.error.message : blocked.error);
  } else if (blocked.value && blocked.value.allowed === false && blocked.value.action === 'intercept') {
    intercepted = true;
    reason = String(blocked.value.reason ? blocked.value.reason : '');
  }
  assert.equal(intercepted, true, 'unverified VC call should be intercepted');
  assert.ok(reason.includes('verified'), 'interception reason should mention VC verification');
}
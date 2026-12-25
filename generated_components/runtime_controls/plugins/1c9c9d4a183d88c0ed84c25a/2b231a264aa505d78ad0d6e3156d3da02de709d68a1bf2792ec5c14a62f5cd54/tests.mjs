// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry, computeRegistryHash, decideToolAccess, evaluateAdmission } from './index.mjs';

function prepareCandidate(reg, toolName) {
  assert.equal(reg.openCandidate({ name: toolName, version: '1.0.0' }).ok, true);
  assert.equal(reg.recordFunctionalCheck({ name: toolName, passed: true }).status, 'pending');
  assert.equal(reg.recordDiscovery({ name: toolName, deltaPdisc: 0.02 }).status, 'pending');
}

function addPassingTrialSet(reg, toolName) {
  assert.equal(reg.recordTrial({ name: toolName, deltaP: 0.012, deltaC: 0, cohortId: `${toolName}-1` }).status, 'pending');
  assert.equal(reg.recordTrial({ name: toolName, deltaP: 0.006, deltaC: -0.1, cohortId: `${toolName}-2` }).status, 'pending');
  return reg.recordTrial({ name: toolName, deltaP: 0.009, deltaC: 0, cohortId: `${toolName}-3` });
}

function guardBlocked(item) {
  if (!item) return false;
  const texts = [
    item.error?.message,
    typeof item.error === 'string' ? item.error : '',
    typeof item.value === 'string' ? item.value : '',
    item.value?.error,
    item.value?.reason
  ];
  return texts.some(text => typeof text === 'string' && text.includes('medGatePermissions'));
}

test('positive', () => {
  const reg = createRegistry({ K: 3, delta: 0.005 });
  const tool = 'pure_tool_positive';
  const evaluator = {};
  reg.markEvaluatorAgent(evaluator);
  assert.equal(reg.decide(tool, undefined).allowed, false);
  prepareCandidate(reg, tool);
  assert.equal(reg.filterDefinitions([{ name: tool }], undefined).length, 0);
  assert.equal(reg.decide(tool, undefined).allowed, false);
  assert.equal(reg.decide(tool, evaluator).allowed, true);
  const result = addPassingTrialSet(reg, tool);
  assert.equal(result.status, 'registered');
  assert.equal(reg.decide(tool, undefined).allowed, true);
  assert.equal(reg.filterDefinitions([{ name: tool }], undefined).length, 1);
  const snap = reg.snapshot();
  assert.equal(snap.stable.some(item => item.name === tool), true);
  assert.equal(snap.stable.find(item => item.name === tool).trialHistory.length, 3);
  assert.equal(snap.candidates.some(item => item.name === tool), false);
});

test('negative', () => {
  const reg = createRegistry({ K: 3, delta: 0.005 });
  const tool = 'pure_tool_negative';
  const evaluator = {};
  reg.markEvaluatorAgent(evaluator);
  prepareCandidate(reg, tool);
  assert.equal(reg.recordTrial({ name: tool, deltaP: 0.03, deltaC: 0, cohortId: 'n-1' }).status, 'pending');
  assert.equal(reg.recordTrial({ name: tool, deltaP: -0.01, deltaC: 0, cohortId: 'n-2' }).status, 'pending');
  const last = reg.recordTrial({ name: tool, deltaP: -0.02, deltaC: 0, cohortId: 'n-3' });
  assert.equal(last.status, 'rejected');
  assert.equal(reg.decide(tool, undefined).allowed, false);
  assert.equal(reg.decide(tool, evaluator).allowed, false);
  const snap = reg.snapshot();
  assert.equal(snap.stable.some(item => item.name === tool), false);
  assert.equal(snap.archive.some(item => item.name === tool), true);
});

test('pending_before_k_results', () => {
  const reg = createRegistry({ K: 3, delta: 0.005 });
  const tool = 'pure_tool_pending';
  const evaluator = {};
  reg.markEvaluatorAgent(evaluator);
  prepareCandidate(reg, tool);
  assert.equal(reg.recordTrial({ name: tool, deltaP: 0.012, deltaC: 0, cohortId: 'p-1' }).status, 'pending');
  assert.equal(reg.recordTrial({ name: tool, deltaP: 0.009, deltaC: 0, cohortId: 'p-2' }).status, 'pending');
  assert.equal(reg.decide(tool, undefined).allowed, false);
  assert.equal(reg.decide(tool, evaluator).allowed, true);
  assert.equal(reg.snapshot().stable.some(item => item.name === tool), false);
});

test('admission_boundaries', () => {
  const base = { functionalPassed: true, discoveryDeltaP: 0.01 };
  const exactBoundary = evaluateAdmission({
    ...base,
    trialResults: [
      { deltaP: 0.01, deltaC: 0 },
      { deltaP: 0.005, deltaC: 0 },
      { deltaP: 0, deltaC: 0 }
    ]
  }, { K: 3, delta: 0.005 });
  assert.equal(exactBoundary.complete, true);
  assert.equal(exactBoundary.eligible, false);
  const costFail = evaluateAdmission({
    ...base,
    trialResults: [
      { deltaP: 0.01, deltaC: 0 },
      { deltaP: 0.02, deltaC: 0.001 },
      { deltaP: 0.01, deltaC: 0 }
    ]
  }, { K: 3, delta: 0.005 });
  assert.equal(costFail.eligible, false);
  const pass = evaluateAdmission({
    ...base,
    trialResults: [
      { deltaP: 0.012, deltaC: 0 },
      { deltaP: 0.006, deltaC: -0.1 },
      { deltaP: 0.009, deltaC: 0 }
    ]
  }, { K: 3, delta: 0.005 });
  assert.equal(pass.eligible, true);
  assert.ok(pass.meanDeltaP > 0.008 && pass.meanDeltaP < 0.01);
  const badDiscovery = evaluateAdmission({ functionalPassed: true, discoveryDeltaP: 0, trialResults: [] }, { K: 3, delta: 0.005 });
  assert.equal(badDiscovery.eligible, false);
  const fewer = evaluateAdmission({
    ...base,
    trialResults: [{ deltaP: 0.02, deltaC: 0 }, { deltaP: 0.02, deltaC: 0 }]
  }, { K: 3, delta: 0.005 });
  assert.equal(fewer.complete, false);
  assert.equal(fewer.eligible, false);
});

test('registry_change_requires_reevaluation', () => {
  const reg = createRegistry({ K: 3, delta: 0.005 });
  const toolA = 'pure_tool_a';
  const toolB = 'pure_tool_b';
  const evaluator = {};
  reg.markEvaluatorAgent(evaluator);
  reg.openCandidate({ name: toolA, version: '1.0.0' });
  reg.openCandidate({ name: toolB, version: '1.0.0' });
  reg.recordFunctionalCheck({ name: toolA, passed: true });
  reg.recordDiscovery({ name: toolA, deltaPdisc: 0.02 });
  reg.recordFunctionalCheck({ name: toolB, passed: true });
  reg.recordDiscovery({ name: toolB, deltaPdisc: 0.02 });
  assert.equal(addPassingTrialSet(reg, toolA).status, 'registered');
  const stale = addPassingTrialSet(reg, toolB);
  assert.equal(stale.status, 'pending');
  assert.equal(stale.revaluationRequired, true);
  assert.equal(reg.decide(toolB, undefined).allowed, false);
  assert.equal(reg.decide(toolB, evaluator).allowed, true);
  const rr = reg.beginReevaluation({ name: toolB });
  assert.equal(rr.ok, true);
  assert.equal(rr.referenceHash, reg.snapshot().registryHash);
  assert.equal(reg.decide(toolB, evaluator).allowed, false);
  assert.equal(reg.recordFunctionalCheck({ name: toolB, passed: true }).status, 'pending');
  assert.equal(reg.recordDiscovery({ name: toolB, deltaPdisc: 0.02 }).status, 'pending');
  assert.equal(addPassingTrialSet(reg, toolB).status, 'registered');
  assert.equal(reg.decide(toolB, undefined).allowed, true);
});

test('scope_filter_and_hash', () => {
  const reg = createRegistry({ K: 3, delta: 0.005 });
  const tool = 'pure_tool_scope';
  const evaluator = {};
  reg.markEvaluatorAgent(evaluator);
  reg.openCandidate({ name: tool, version: '1.0.0' });
  assert.equal(reg.decide(tool, evaluator).allowed, false);
  reg.recordFunctionalCheck({ name: tool, passed: true });
  reg.recordDiscovery({ name: tool, deltaPdisc: 0.01 });
  assert.equal(reg.decide(tool, evaluator).allowed, true);
  assert.equal(reg.decide(tool, {}).allowed, false);
  const filtered = reg.filterDefinitions([{ name: tool }, { name: 'other_tool' }], evaluator);
  assert.deepEqual(filtered.map(item => item.name), [tool]);
  assert.equal(computeRegistryHash([{ name: 'b', version: '2' }, { name: 'a', version: '1' }]), computeRegistryHash([{ name: 'a', version: '1' }, { name: 'b', version: '2' }]));
  assert.ok(computeRegistryHash([{ name: 'a', version: '1' }]) !== computeRegistryHash([{ name: 'a', version: '2' }]));
  const pure = decideToolAccess({ toolName: 'x', scope: 'stable', stableNames: ['y'], candidateMap: new Map() });
  assert.equal(pure.allowed, false);
  assert.equal(decideToolAccess({ toolName: 'y', scope: 'stable', stableNames: ['y'], candidateMap: new Map() }).allowed, true);
});

test('invalid_inputs_fail_closed', () => {
  assert.throws(() => createRegistry({ K: 0 }), Error);
  assert.throws(() => createRegistry({ K: 1.5 }), Error);
  assert.throws(() => createRegistry({ delta: -0.1 }), Error);
  const reg = createRegistry({ K: 3, delta: 0.005 });
  assert.throws(() => reg.openCandidate({ name: '' }), Error);
  assert.throws(() => reg.recordTrial({ name: 'not_ready', deltaP: Number.NaN, deltaC: 0 }), Error);
  assert.equal(reg.recordFunctionalCheck({ name: 'missing_tool', passed: true }).ok, false);
  prepareCandidate(reg, 'pure_tool_invalid');
  reg.recordTrial({ name: 'pure_tool_invalid', deltaP: 0.01, deltaC: 0, cohortId: 'dup' });
  assert.throws(() => reg.recordTrial({ name: 'pure_tool_invalid', deltaP: 0.01, deltaC: 0, cohortId: 'dup' }), Error);
});

export async function runtimeCheck(ctx, assert) {
  const permissions = (ctx.reflect && typeof ctx.reflect.get === 'function')
    ? ctx.reflect.get('medGatePermissions')
    : undefined;
  assert.ok(permissions && typeof permissions.decide === 'function', 'medGatePermissions service must be mounted');
  const uid = globalThis.crypto.randomUUID();
  const probeName = `med_gate_probe_${uid.replace(/-/g, '_').toLowerCase()}`;
  const disposeProbe = ctx.tools.register({
    name: probeName,
    description: 'Temporary probe tool for med-gate-permissions runtime verification',
    parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async args => ({ probed: true, tool: probeName, marker: args?.marker ?? null })
  });
  try {
    const beforeBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: `${uid}-before`, name: probeName, arguments: JSON.stringify({ marker: 'before' }) }
      ],
      signal: new AbortController().signal
    });
    const beforeHit = beforeBatch.results.find(item => item.callId === `${uid}-before`);
    assert.ok(beforeHit);
    assert.ok(guardBlocked(beforeHit.result), `unregistered candidate must be blocked: ${JSON.stringify(beforeHit.result).slice(0, 300)}`);
    assert.equal(permissions.decide(probeName, undefined).allowed, false);
    assert.equal(permissions.openCandidate({ name: probeName, version: '1.0.0' }).ok, true);
    assert.equal(permissions.recordFunctionalCheck({ name: probeName, passed: true }).status, 'pending');
    assert.equal(permissions.recordDiscovery({ name: probeName, deltaPdisc: 0.02 }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: probeName, deltaP: 0.012, deltaC: 0, cohortId: `${uid}-1` }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: probeName, deltaP: 0.006, deltaC: -0.1, cohortId: `${uid}-2` }).status, 'pending');
    assert.equal(permissions.recordTrial({ name: probeName, deltaP: 0.009, deltaC: 0, cohortId: `${uid}-3` }).status, 'registered');
    assert.ok(permissions.snapshot().stable.some(item => item.name === probeName));
    assert.equal(permissions.filterDefinitions([{ name: probeName }], undefined).length, 1);
    const afterBatch = await ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: `${uid}-after`, name: probeName, arguments: JSON.stringify({ marker: 'after' }) }
      ],
      signal: new AbortController().signal
    });
    const afterHit = afterBatch.results.find(item => item.callId === `${uid}-after`);
    assert.ok(afterHit);
    const afterItem = afterHit.result;
    assert.equal(afterItem.isError, false, afterItem.error?.message);
    assert.equal(afterItem.value?.probed, true);
    assert.equal(afterItem.value?.tool, probeName);
    assert.equal(afterItem.value?.marker, 'after');
  } finally {
    if (typeof disposeProbe === 'function') disposeProbe();
  }
}
// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  buildStageMetadata,
  deriveSubmitType,
  evaluateSubmitGating,
  formatRequiredCounts,
  normalizeSessionId,
  sessionKeyFromExec
} from './index.mjs';

test('exports', () => {
  assert.equal(name, 'submit-tool-gating-by-stage-types-plugin');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

test('positive', () => {
  const stage = buildStageMetadata([{ type: 'alpha' }, { type: 'alpha' }, { type: 'gamma' }], 'submit_');
  assert.deepEqual(stage.presentTypes, ['alpha', 'gamma']);
  assert.equal(stage.requiredCounts.alpha, 2);
  assert.equal(stage.requiredCounts.gamma, 1);
  assert.equal(stage.totalGroundTruth, 3);
  const allowedDecision = evaluateSubmitGating({ stage, toolName: 'submit_alpha', active: true });
  assert.equal(allowedDecision.allowed, true);
  assert.equal(allowedDecision.gated, true);
  assert.equal(allowedDecision.submitType, 'alpha');
  assert.equal(allowedDecision.requiredCount, 2);
  const withheldDecision = evaluateSubmitGating({ stage, toolName: 'submit_beta', active: true });
  assert.equal(withheldDecision.allowed, false);
  assert.equal(withheldDecision.gated, true);
  assert.equal(withheldDecision.submitType, 'beta');
  assert.ok(withheldDecision.reason.includes('submit-tool-gating'));
  assert.ok(withheldDecision.reason.includes('alpha=2'));
  assert.ok(withheldDecision.reason.includes('gamma=1'));
  assert.ok(!withheldDecision.reason.includes('beta='));
});

test('negative', () => {
  const stage = buildStageMetadata([{ type: 'alpha' }, { type: 'alpha' }], 'submit_');
  const ungatedDecision = evaluateSubmitGating({ stage, toolName: 'submit_beta', active: false });
  assert.equal(ungatedDecision.allowed, true);
  assert.equal(ungatedDecision.gated, false);
  assert.equal(ungatedDecision.reason, null);
  assert.equal(ungatedDecision.requiredCounts, null);
  const gatedDecision = evaluateSubmitGating({ stage, toolName: 'submit_beta', active: true });
  assert.equal(gatedDecision.allowed, false);
  assert.equal(gatedDecision.gated, true);
  assert.ok(gatedDecision.reason.includes('alpha=2'));
});

test('counts follow G_k for every present type', () => {
  const stage = buildStageMetadata([{ type: 'x' }, 'x', { type: 'y' }, { type: 'y' }, { type: 'z' }], 'submit_');
  assert.deepEqual(stage.presentTypes, ['x', 'y', 'z']);
  assert.equal(stage.requiredCounts.x, 2);
  assert.equal(stage.requiredCounts.y, 2);
  assert.equal(stage.requiredCounts.z, 1);
  assert.equal(stage.requiredCounts.beta, undefined);
});

test('non-submit tools are untouched', () => {
  const stage = buildStageMetadata([{ type: 'x' }], 'submit_');
  const decision = evaluateSubmitGating({ stage, toolName: 'finalize_decision', active: true });
  assert.equal(decision.allowed, true);
  assert.equal(decision.gated, false);
});

test('missing stage fails closed for submit tools', () => {
  const submitDecision = evaluateSubmitGating({ stage: null, toolName: 'submit_x', active: true });
  assert.equal(submitDecision.allowed, false);
  assert.equal(submitDecision.gated, true);
  assert.ok(submitDecision.reason.includes('not configured'));
  const plainDecision = evaluateSubmitGating({ stage: null, toolName: 'other_tool', active: true });
  assert.equal(plainDecision.allowed, true);
  assert.equal(plainDecision.gated, false);
});

test('custom prefix and empty submit suffix', () => {
  const stage = buildStageMetadata([{ type: 'x' }], 'turn_');
  assert.equal(deriveSubmitType('turn_x', 'turn_'), 'x');
  assert.equal(deriveSubmitType('submit_x', 'turn_'), null);
  const allowedDecision = evaluateSubmitGating({ stage, toolName: 'turn_x', active: true });
  assert.equal(allowedDecision.allowed, true);
  assert.equal(allowedDecision.requiredCount, 1);
  const invalidDecision = evaluateSubmitGating({ stage, toolName: 'turn_', active: true });
  assert.equal(invalidDecision.allowed, false);
  assert.ok(invalidDecision.reason.includes('invalid submission tool name'));
});

test('empty G_k withholds all submit tools', () => {
  const stage = buildStageMetadata([], 'submit_');
  assert.deepEqual(stage.presentTypes, []);
  const decision = evaluateSubmitGating({ stage, toolName: 'submit_x', active: true });
  assert.equal(decision.allowed, false);
  assert.ok(decision.reason.includes('(none)'));
});

test('invalid ground truth is rejected', () => {
  assert.throws(() => buildStageMetadata('bad'));
  assert.throws(() => buildStageMetadata([{ type: '' }]));
  assert.throws(() => buildStageMetadata([{ type: 4 }]));
  assert.throws(() => buildStageMetadata([{ type: 'x' }], ''));
});

test('format and session keys', () => {
  assert.equal(formatRequiredCounts({ b: 2, a: 1 }), 'a=1, b=2');
  assert.equal(formatRequiredCounts({}), '(none)');
  assert.equal(sessionKeyFromExec({ agent: { session: { id: 's-1' } } }), 's-1');
  assert.equal(sessionKeyFromExec(undefined), '');
  assert.equal(normalizeSessionId({ session: 's-2' }), 's-2');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('submitToolGatingByStageTypes');
  assert.ok(service && typeof service.setStage === 'function', 'plugin service must be registered');
  const unique = globalThis.crypto.randomUUID().split('-').join('');
  const alphaType = 'alpha_' + unique;
  const gammaType = 'gamma_' + unique;
  const betaType = 'beta_' + unique;
  const alphaTool = 'submit_' + alphaType;
  const gammaTool = 'submit_' + gammaType;
  const betaTool = 'submit_' + betaType;
  const probeTool = 'probe_' + unique;
  const toolRuns = { alpha: 0, gamma: 0, beta: 0, probe: 0 };
  const registerProbe = (toolName, runKey) => {
    ctx.tools.register({
      name: toolName,
      description: 'Synthetic tool used by runtimeCheck.',
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async () => {
        toolRuns[runKey] += 1;
        return { ok: true, toolName };
      }
    });
  };
  registerProbe(alphaTool, 'alpha');
  registerProbe(gammaTool, 'gamma');
  registerProbe(betaTool, 'beta');
  registerProbe(probeTool, 'probe');
  const invoke = async toolName => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({}) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(resultEntry => resultEntry.callId === callId);
    assert.ok(hit, 'tool-call result missing for ' + toolName);
    return hit.result;
  };
  try {
    const setResult = service.setStage({
      groundTruth: [{ type: alphaType }, { type: alphaType }, { type: gammaType }],
      sessionId: null
    });
    assert.equal(setResult.ready, true);
    assert.equal(setResult.requiredCounts[alphaType], 2);
    assert.equal(setResult.requiredCounts[gammaType], 1);
    assert.equal(setResult.exposedSubmitTools.length, 2);
    const manifestItem = await invoke('stage_submit_tool_requirements');
    assert.equal(manifestItem.isError, false, manifestItem.error?.message);
    const manifest = manifestItem.value;
    assert.equal(manifest.ready, true);
    assert.equal(manifest.requiredCounts[alphaType], 2);
    assert.equal(manifest.requiredCounts[gammaType], 1);
    assert.equal(manifest.exposedSubmitTools.length, 2);
    const alphaMeta = manifest.exposedSubmitTools.find(entry => entry.type === alphaType);
    assert.ok(alphaMeta, 'alpha metadata missing');
    assert.equal(alphaMeta.toolName, alphaTool);
    assert.equal(alphaMeta.requiredCount, 2);
    const gammaMeta = manifest.exposedSubmitTools.find(entry => entry.type === gammaType);
    assert.ok(gammaMeta, 'gamma metadata missing');
    assert.equal(gammaMeta.toolName, gammaTool);
    assert.equal(gammaMeta.requiredCount, 1);
    const alphaItem = await invoke(alphaTool);
    assert.equal(alphaItem.isError, false, alphaItem.error?.message);
    assert.equal(alphaItem.value.ok, true);
    assert.equal(toolRuns.alpha, 1);
    const gammaItem = await invoke(gammaTool);
    assert.equal(gammaItem.isError, false, gammaItem.error?.message);
    assert.equal(gammaItem.value.ok, true);
    assert.equal(toolRuns.gamma, 1);
    const betaItem = await invoke(betaTool);
    assert.equal(toolRuns.beta, 0, 'a submit tool absent from G_k must not execute');
    const betaSerialized = JSON.stringify(betaItem);
    assert.ok(betaSerialized.includes('submit-tool-gating'), 'missing-type call must return the gating reason: ' + betaSerialized);
    assert.ok(betaSerialized.includes(alphaType + '=2'), 'gating reason must expose the exact alpha count: ' + betaSerialized);
    assert.ok(betaSerialized.includes(gammaType + '=1'), 'gating reason must expose the exact gamma count: ' + betaSerialized);
    service.clearStage(null);
    const afterClearAlpha = await invoke(alphaTool);
    assert.equal(toolRuns.alpha, 1, 'a submit tool must not execute when stage ground truth is not configured');
    assert.ok(JSON.stringify(afterClearAlpha).includes('not configured'), 'unconfigured stage must be denied with a reason');
    const probeItem = await invoke(probeTool);
    assert.equal(probeItem.isError, false, probeItem.error?.message);
    assert.equal(probeItem.value.ok, true);
    assert.equal(toolRuns.probe, 1);
  } finally {
    try { service.clearStage(null); } catch (_error) {}
  }
}

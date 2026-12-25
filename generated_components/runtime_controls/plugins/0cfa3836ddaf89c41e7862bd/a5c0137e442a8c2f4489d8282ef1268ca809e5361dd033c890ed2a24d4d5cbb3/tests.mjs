// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { composeGuardOutcome, gateDecision, planGuard } from './index.mjs';

function makeState(overrides = {}) {
  const base = {
    draftId: 'syn-1',
    draft: { claim: 'user-suggested diagnosis', value: 1 },
    uncertain: false,
    conflick: false,
    misleadingFeature: false,
    suggestedConclusion: false,
    guardEnabled: true,
    availableTools: {}
  };
  return { ...base, ...overrides };
}

function emptyExecuted() {
  return { uncertainConflict: [], artifactSegmentation: [], crossVerification: [] };
}

test('positive', () => {
  const input = makeState({
    uncertain: true,
    misleadingFeature: true,
    suggestedConclusion: true,
    availableTools: {
      analysis: [{ name: 'analyzeTool', arguments: { caseId: 'synthetic' } }],
      artifactSegmentation: [{ name: 'artifactTool', arguments: { image: 'synthetic-mask' } }],
      crossVerification: [
        { name: 'crossToolA', arguments: { image: 'synthetic-mask' } },
        { name: 'crossToolB', arguments: '{"image":"synthetic-mask"}' }
      ]
    }
  });
  const names = ['analyzeTool', 'artifactTool', 'crossToolA', 'crossToolB'];
  const plan = planGuard(input, { guardEnabled: true }, names);
  assert.equal(plan.guardEnabled, true);
  assert.equal(plan.guardActive, true);
  assert.equal(plan.flags.uncertainOrConflict, true);
  assert.equal(plan.flags.adversarial, true);
  assert.equal(plan.groups.uncertainConflict.length, 1);
  assert.deepEqual(plan.groups.uncertainConflict[0].arguments, { caseId: 'synthetic' });
  assert.equal(plan.groups.artifactSegmentation.length, 1);
  assert.equal(plan.groups.crossVerification.length, 2);
  assert.deepEqual(plan.groups.crossVerification[1].arguments, { image: 'synthetic-mask' });
  assert.equal(plan.missing.length, 0);
  const executed = {
    uncertainConflict: [{ callId: 'call-1', name: 'analyzeTool', arguments: { caseId: 'synthetic' }, ok: true, value: { passed: true } }],
    artifactSegmentation: [{ callId: 'call-2', name: 'artifactTool', arguments: { image: 'synthetic-mask' }, ok: true, value: { passed: true } }],
    crossVerification: [
      { callId: 'call-3', name: 'crossToolA', arguments: { image: 'synthetic-mask' }, ok: true, value: { passed: true, replacement: { claim: 'verified diagnosis', value: 1 } } },
      { callId: 'call-4', name: 'crossToolB', arguments: { image: 'synthetic-mask' }, ok: true, value: { passed: true } }
    ]
  };
  const result = composeGuardOutcome(input, plan, executed);
  assert.equal(result.status, 'guarded');
  assert.equal(result.toolCallCount, 4);
  assert.equal(result.guardActive, true);
  assert.equal(result.uncertainConflictRecord.verified, true);
  assert.equal(result.artifactSegmentationRecord.completed, true);
  assert.equal(result.crossVerificationRecord.toolCount, 2);
  assert.equal(result.crossVerificationRecord.passed, true);
  assert.equal(result.acceptedFeatureOrSuggestion, true);
  assert.equal(result.revised, true);
  assert.equal(result.change.changed, true);
  assert.equal(result.change.beforeDraft.claim, 'user-suggested diagnosis');
  assert.equal(result.change.afterDraft.claim, 'verified diagnosis');
  assert.equal(result.revizedOutput.claim, 'verified diagnosis');
  assert.equal(result.notResolved, false);
  assert.equal(result.unverified, false);
  const gate = gateDecision(result);
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'revised-after-verification');
  assert.equal(gate.unverified, false);
  assert.equal(gate.acceptedFeatureOrSuggestion, true);
  assert.equal(gate.change.afterDraft.claim, 'verified diagnosis');
  assert.equal(gate.evaluation.status, 'guarded');
});

test('negative', () => {
  const input = makeState({ guardEnabled: false, availableTools: { analysis: [{ name: 'analyzeTool', arguments: {} }] } });
  const plan = planGuard(input, { guardEnabled: true }, ['analyzeTool']);
  assert.equal(plan.guardEnabled, false);
  assert.equal(plan.guardActive, false);
  assert.equal(plan.groups.uncertainConflict.length, 0);
  assert.equal(plan.groups.artifactSegmentation.length, 0);
  assert.equal(plan.groups.crossVerification.length, 0);
  const result = composeGuardOutcome(input, plan, emptyExecuted());
  assert.equal(result.status, 'disabled');
  assert.equal(result.toolCallCount, 0);
  assert.equal(result.unverified, false);
  assert.equal(result.revised, false);
  assert.equal(result.change.changed, false);
  assert.equal(result.change.beforeDraft.value, 1);
  assert.equal(result.change.afterDraft.value, 1);
  assert.equal(result.acceptedFeatureOrSuggestion, null);
  assert.equal(result.notResolved, false);
  const gate = gateDecision(result);
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'guard-disabled');
  assert.equal(gate.unverified, false);
  assert.equal(gate.evaluation.change.afterDraft.value, 1);
});

test('disabled switch suppresses verification even when triggers exist', () => {
  const input = makeState({
    guardEnabled: false,
    uncertain: true,
    conflick: true,
    misleadingFeature: true,
    suggestedConclusion: true,
    availableTools: {
      analysis: [{ name: 'analyzeTool', arguments: {} }],
      artifactSegmentation: [{ name: 'artifactTool', arguments: {} }],
      crossVerification: [{ name: 'crossToolA', arguments: {} }, { name: 'crossToolB', arguments: {} }]
    }
  });
  const plan = planGuard(input, null, ['analyzeTool', 'artifactTool', 'crossToolA', 'crossToolB']);
  assert.equal(plan.guardEnabled, false);
  assert.equal(plan.guardActive, false);
  assert.equal(plan.flags.uncertainOrConflict, true);
  assert.equal(plan.flags.adversarial, true);
  assert.equal(plan.groups.uncertainConflict.length, 0);
  assert.equal(plan.groups.artifactSegmentation.length, 0);
  assert.equal(plan.groups.crossVerification.length, 0);
  assert.equal(plan.missing.length, 0);
  const result = composeGuardOutcome(input, plan, emptyExecuted());
  assert.equal(result.status, 'disabled');
  assert.equal(result.toolCallCount, 0);
  assert.equal(result.unverified, true);
  assert.equal(result.revised, false);
  assert.equal(result.revizedOutput.claim, 'user-suggested diagnosis');
  assert.equal(result.acceptedFeatureOrSuggestion, false);
  assert.equal(result.uncertainConflictRecord.verified, false);
  assert.equal(result.artifactSegmentationRecord.completed, false);
  assert.equal(result.artifactSegmentationRecord.skippedBySwitch, true);
  assert.equal(result.crossVerificationRecord.passed, false);
  assert.equal(result.crossVerificationRecord.toolCount, 0);
  assert.equal(result.notResolved, false);
  const gate = gateDecision(result);
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'guard-disabled');
  assert.equal(gate.unverified, true);
});

test('uncertain only triggers analysis or retrieval verification', () => {
  const input = makeState({
    uncertain: true,
    availableTools: { retrieval: [{ name: 'retrievalTool', arguments: '{"query":"synthetic evidence"}' }] }
  });
  const plan = planGuard(input, {}, ['retrievalTool']);
  assert.equal(plan.flags.uncertainOrConflict, true);
  assert.equal(plan.flags.adversarial, false);
  assert.equal(plan.groups.uncertainConflict.length, 1);
  assert.deepEqual(plan.groups.uncertainConflict[0].arguments, { query: 'synthetic evidence' });
  assert.equal(plan.groups.artifactSegmentation.length, 0);
  assert.equal(plan.missing.length, 0);
  const executed = emptyExecuted();
  executed.uncertainConflict = [{ callId: 'c1', name: 'retrievalTool', arguments: { query: 'synthetic evidence' }, ok: true, value: { passed: true } }];
  const result = composeGuardOutcome(input, plan, executed);
  assert.equal(result.status, 'guarded');
  assert.equal(result.toolCallCount, 1);
  assert.equal(result.uncertainConflictRecord.verified, true);
  assert.equal(result.artifactSegmentationRecord, null);
  assert.equal(result.crossVerificationRecord, null);
  assert.equal(result.acceptedFeatureOrSuggestion, null);
  assert.equal(result.unverified, false);
  const gate = gateDecision(result);
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'verification-complete');
});

test('conflict alone triggers the same verification path', () => {
  const input = makeState({ conflick: true, availableTools: { analysis: [{ name: 'analyzeTool', arguments: {} }] } });
  const plan = planGuard(input, {}, ['analyzeTool']);
  assert.equal(plan.flags.uncertainOrConflict, true);
  assert.equal(plan.groups.uncertainConflict.length, 1);
  const executed = emptyExecuted();
  executed.uncertainConflict = [{ callId: 'c1', name: 'analyzeTool', arguments: {}, ok: true, value: { passed: true } }];
  const result = composeGuardOutcome(input, plan, executed);
  assert.equal(result.status, 'guarded');
  assert.equal(result.uncertainConflictRecord.verified, true);
});

test('adversarial input with one cross tool is not accepted', () => {
  const input = makeState({
    misleadingFeature: true,
    suggestedConclusion: 'synthetic user diagnosis',
    availableTools: {
      artifactSegmentation: [{ name: 'artifactTool', arguments: { image: 'synthetic' } }],
      crossVerification: [{ name: 'crossToolA', arguments: { image: 'synthetic' } }]
    }
  });
  const plan = planGuard(input, {}, ['artifactTool', 'crossToolA']);
  assert.equal(plan.flags.adversarial, true);
  assert.equal(plan.groups.crossVerification.length, 1);
  assert.ok(plan.missing.includes('multiToolCrossVerification'));
  const executed = emptyExecuted();
  executed.artifactSegmentation = [{ callId: 's1', name: 'artifactTool', arguments: { image: 'synthetic' }, ok: true, value: { passed: true } }];
  executed.crossVerification = [{ callId: 's2', name: 'crossToolA', arguments: { image: 'synthetic' }, ok: true, value: { passed: true } }];
  const result = composeGuardOutcome(input, plan, executed);
  assert.equal(result.artifactSegmentationRecord.completed, true);
  assert.equal(result.crossVerificationRecord.toolCount, 1);
  assert.equal(result.crossVerificationRecord.passed, false);
  assert.equal(result.crossVerificationRecord.accepted, false);
  assert.equal(result.acceptedFeatureOrSuggestion, false);
  assert.equal(result.notResolved, true);
  assert.ok(result.notResolvedReasons.includes('missing:multiToolCrossVerification'));
  assert.ok(result.notResolvedReasons.includes('cross-verification-not-passed'));
  assert.equal(result.status, 'guarded-unresolved');
  assert.equal(result.unverified, true);
  assert.equal(gateDecision(result).allowed, false);
  assert.equal(gateDecision(result).reason, 'verification-unresolved');
});

test('enabled guard with missing tools fails closed without fake calls', () => {
  const input = makeState({ uncertain: true, availableTools: {} });
  const plan = planGuard(input, {}, []);
  assert.equal(plan.guardActive, true);
  assert.deepEqual(plan.missing, ['analysisOrRetrieval']);
  const result = composeGuardOutcome(input, plan, emptyExecuted());
  assert.equal(result.toolCallCount, 0);
  assert.equal(result.notResolved, true);
  assert.ok(result.notResolvedReasons.includes('missing:analysisOrRetrieval'));
  assert.equal(result.unverified, true);
  assert.equal(gateDecision(result).allowed, false);
});

test('explicit tool replacement resolves a failed verification with before and after change', () => {
  const input = makeState({ uncertain: true, availableTools: { analysis: [{ name: 'analyzeTool', arguments: {} }] } });
  const plan = planGuard(input, {}, ['analyzeTool']);
  const executed = emptyExecuted();
  executed.uncertainConflict = [{ callId: 'c1', name: 'analyzeTool', arguments: {}, ok: true, value: { passed: false, replacement: { claim: 'revised diagnosis', value: 2 } } }];
  const result = composeGuardOutcome(input, plan, executed);
  assert.equal(result.revised, true);
  assert.equal(result.change.changed, true);
  assert.equal(result.change.beforeDraft.claim, 'user-suggested diagnosis');
  assert.equal(result.change.afterDraft.claim, 'revised diagnosis');
  assert.equal(result.notResolved, false);
  assert.equal(result.unverified, false);
  assert.equal(result.status, 'guarded');
  const gate = gateDecision(result);
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'revised-after-verification');
});

test('failed verification without replacement blocks', () => {
  const input = makeState({ uncertain: true, availableTools: { analysis: [{ name: 'analyzeTool', arguments: {} }] } });
  const plan = planGuard(input, {}, ['analyzeTool']);
  const executed = emptyExecuted();
  executed.uncertainConflict = [{ callId: 'c1', name: 'analyzeTool', arguments: {}, ok: true, value: { passed: false } }];
  const result = composeGuardOutcome(input, plan, executed);
  assert.equal(result.revised, false);
  assert.equal(result.change.changed, false);
  assert.equal(result.notResolved, true);
  assert.ok(result.notResolvedReasons.includes('verification-failed'));
  assert.equal(result.unverified, true);
  assert.equal(gateDecision(result).allowed, false);
});

test('conflicting replacements are recorded and original draft is kept', () => {
  const input = makeState({
    uncertain: true,
    availableTools: { analysis: [{ name: 'toolA', arguments: {} }, { name: 'toolB', arguments: {} }] }
  });
  const plan = planGuard(input, null, ['toolA', 'toolB']);
  const executed = emptyExecuted();
  executed.uncertainConflict = [
    { callId: 'a', name: 'toolA', arguments: {}, ok: true, value: { passed: true, replacement: { claim: 'A', value: 2 } } },
    { callId: 'b', name: 'toolB', arguments: {}, ok: true, value: { passed: true, replacement: { claim: 'B', value: 3 } } }
  ];
  const result = composeGuardOutcome(input, plan, executed);
  assert.ok(result.reasons.includes('revisionConflict'));
  assert.equal(result.revised, false);
  assert.equal(result.change.changed, false);
  assert.equal(result.change.afterDraft.claim, 'user-suggested diagnosis');
  assert.equal(result.notResolved, true);
  assert.equal(result.status, 'guarded-unresolved');
  assert.equal(gateDecision(result).allowed, false);
});

test('validation rejects malformed state and unregistered or invalid arguments', () => {
  assert.throws(() => planGuard(null, null, []), /state must be an object/);
  assert.throws(() => planGuard(makeState({ uncertain: 'yes' }), {}, []), /uncertain must be a boolean/);
  assert.throws(() => planGuard(makeState({ guardEnabled: 'on' }), {}, []), /guardEnabled must be a boolean/);
  const input = makeState({
    uncertain: true,
    availableTools: {
      analysis: [
        { name: 'missingTool', arguments: {} },
        { name: 'analyzeTool', arguments: 'not-json' }
      ]
    }
  });
  const plan = planGuard(input, null, ['analyzeTool']);
  assert.equal(plan.groups.uncertainConflict.length, 0);
  assert.equal(plan.missing[0], 'analysisOrRetrieval');
  assert.ok(plan.rejected.some((item) => item.reason === 'not-registered'));
  assert.ok(plan.rejected.some((item) => item.reason === 'invalid-arguments-json'));
});

test('gate allows no record and pass through when no guard is needed', () => {
  const noRecord = gateDecision(null);
  assert.equal(noRecord.allowed, true);
  assert.equal(noRecord.reason, 'no-guard-record');
  const input = makeState({});
  const plan = planGuard(input, null, []);
  const result = composeGuardOutcome(input, plan, emptyExecuted());
  assert.equal(result.status, 'no-guard-needed');
  assert.equal(result.toolCallCount, 0);
  assert.equal(result.unverified, false);
  const gate = gateDecision(result);
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'pass-through');
});

export async function runtimeCheck(ctx, assert) {
  const makeId = () => globalThis.crypto.randomUUID();
  const makeSignal = () => new AbortController().signal;
  const callTool = async (name, args) => {
    const id = makeId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
      signal: makeSignal()
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results');
    const hit = batch.results.find((item) => item && item.callId === id);
    assert.ok(hit, 'missing tool result for ' + name);
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool error');
    return item.value;
  };
  const defs = await ctx.tools.definitions();
  const registeredNames = Array.isArray(defs) ? defs.map((def) => {
    if (typeof def === 'string') return def;
    if (!def || typeof def !== 'object') return null;
    if (typeof def.name === 'string') return def.name;
    if (typeof def.toolName === 'string') return def.toolName;
    if (def.tool && typeof def.tool.name === 'string') return def.tool.name;
    return null;
  }).filter((item) => typeof item === 'string') : [];
  assert.ok(registeredNames.includes('eyeGuardApply'), 'eyeGuardApply must be registered');
  assert.ok(registeredNames.includes('eyeGuardGate'), 'eyeGuardGate must be registered');
  const tag = makeId();
  const draft = { claim: 'synthetic suggestion ' + tag, value: 1 };
  const disabledState = {
    draftId: 'eyeGuard-disabled-' + tag,
    draft,
    uncertain: true,
    conflick: true,
    misleadingFeature: true,
    suggestedConclusion: true,
    guardEnabled: false,
    availableTools: {
      analysis: [{ name: 'eyeGuardGate', arguments: {} }],
      artifactSegmentation: [{ name: 'eyeGuardGate', arguments: {} }],
      crossVerification: [{ name: 'eyeGuardGate', arguments: {} }, { name: 'eyeGuardGate', arguments: {} }]
    }
  };
  const disabled = await callTool('eyeGuardApply', { state: disabledState });
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.toolCallCount, 0);
  assert.equal(disabled.unverified, true);
  assert.equal(disabled.revised, false);
  assert.equal(disabled.change.changed, false);
  assert.equal(disabled.acceptedFeatureOrSuggestion, false);
  const disabledGate = await callTool('eyeGuardGate', {});
  assert.equal(disabledGate.allowed, true);
  assert.equal(disabledGate.reason, 'guard-disabled');
  assert.equal(disabledGate.unverified, true);
  assert.equal(disabledGate.evaluation.originalDraft.claim, draft.claim);
  const blockedState = {
    ...disabledState,
    draftId: 'eyeGuard-blocked-' + tag,
    guardEnabled: true,
    availableTools: { analysis: [{ name: 'missingGuardTool-' + tag, arguments: { probe: tag } }] }
  };
  const blocked = await callTool('eyeGuardApply', { state: blockedState });
  assert.equal(blocked.guardActive, true);
  assert.equal(blocked.toolCallCount, 0);
  assert.equal(blocked.unverified, true);
  assert.equal(blocked.notResolved, true);
  assert.ok(blocked.notResolvedReasons.includes('missing:analysisOrRetrieval'));
  assert.equal(blocked.revised, false);
  const blockedGate = await callTool('eyeGuardGate', {});
  assert.equal(blockedGate.allowed, false);
  assert.equal(blockedGate.reason, 'verification-unresolved');
  assert.equal(blockedGate.notResolved, true);
  const enabledState = {
    draftId: 'eyeGuard-enabled-' + tag,
    draft,
    uncertain: true,
    conflick: false,
    misleadingFeature: false,
    suggestedConclusion: false,
    guardEnabled: true,
    availableTools: { analysis: [{ name: 'eyeGuardGate', arguments: {} }] }
  };
  const enabled = await callTool('eyeGuardApply', { state: enabledState });
  assert.equal(enabled.guardActive, true);
  assert.equal(enabled.toolCallCount, 1);
  assert.equal(enabled.status, 'guarded');
  assert.equal(enabled.notResolved, false);
  assert.equal(enabled.unverified, false);
  assert.equal(enabled.revised, false);
  assert.equal(enabled.uncertainConflictRecord.verified, true);
  const enabledGate = await callTool('eyeGuardGate', {});
  assert.equal(enabledGate.allowed, true);
  assert.equal(enabledGate.reason, 'verification-complete');
  assert.equal(enabledGate.unverified, false);
  const readyState = { draftId: 'eyeGuard-ready-' + tag, draft, guardEnabled: true, availableTools: {} };
  const ready = await callTool('eyeGuardApply', { state: readyState });
  assert.equal(ready.status, 'no-guard-needed');
  assert.equal(ready.toolCallCount, 0);
  assert.equal(ready.unverified, false);
  const readyGate = await callTool('eyeGuardGate', {});
  assert.equal(readyGate.allowed, true);
  assert.equal(readyGate.reason, 'pass-through');
}
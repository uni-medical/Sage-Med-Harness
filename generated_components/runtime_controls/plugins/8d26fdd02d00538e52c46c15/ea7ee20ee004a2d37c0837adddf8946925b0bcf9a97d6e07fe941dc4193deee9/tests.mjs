// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateDraftPayload,
  validateCheckPayload,
  shouldRegeneratePlan,
  createPlanState,
  applyRegeneratedPlan
} from './index.mjs';

const PLUGIN_TOOLS = [
  'within-episode-self-improvement-draft',
  'within-episode-self-improvement-check',
  'within-episode-self-improvement-plan'
];

test('positive', () => {
  const draftValid = validateDraftPayload({
    requestId: 'rq-positive',
    context: { syntheticPatientBand: 'A' },
    draft_plan: { id: 'draft-1', actions: ['base'] },
    enable_self_improve: true
  }, undefined);
  assert.equal(draftValid.ok, true, draftValid.error);
  const state = createPlanState(draftValid.payload);
  const checkValid = validateCheckPayload({ requestId: 'rq-positive', requiresRefinement: true });
  assert.equal(checkValid.ok, true, checkValid.error);
  assert.equal(shouldRegeneratePlan(state.enableSelfImprove, checkValid.payload.requiresRefinement), true);
  const applied = applyRegeneratedPlan(state, { id: 'plan-2', actions: ['base', 'added'] });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.state.activeVersion, 2);
  assert.equal(applied.state.activePlan.id, 'plan-2');
  assert.equal(applied.state.activePlan.actions.length, 2);
  assert.equal(applied.state.draftPlan.id, 'draft-1');
  assert.equal(applied.state.rerunCount, 1);
  assert.equal(applied.state.refinementEvents.length, 1);
  assert.equal(applied.state.refinementEvents[0].priorDraftVersion, 1);
  assert.equal(applied.state.refinementEvents[0].replacedByVersion, 2);
  assert.equal(applied.state.refinementEvents[0].replacesDraft, true);
  assert.equal(state.activeVersion, 1);
  assert.equal(state.activePlan.id, 'draft-1');
  assert.equal(state.refinementEvents.length, 0);
});

test('negative', () => {
  const offValid = validateDraftPayload({
    requestId: 'rq-negative-off',
    context: { syntheticPatientBand: 'B' },
    draft_plan: { id: 'draft-off', actions: ['base'] },
    enable_self_improve: false
  }, undefined);
  assert.equal(offValid.ok, true, offValid.error);
  const offState = createPlanState(offValid.payload);
  assert.equal(shouldRegeneratePlan(offState.enableSelfImprove, true), false);
  assert.equal(offState.activeVersion, 1);
  assert.equal(offState.activePlan.id, 'draft-off');
  assert.equal(offState.rerunCount, 0);
  assert.equal(offState.refinementEvents.length, 0);
  const onValid = validateDraftPayload({
    requestId: 'rq-negative-check',
    context: { syntheticPatientBand: 'C' },
    draft_plan: { id: 'draft-on', actions: ['base'] },
    enable_self_improve: true
  }, undefined);
  assert.equal(onValid.ok, true, onValid.error);
  const onState = createPlanState(onValid.payload);
  assert.equal(shouldRegeneratePlan(onState.enableSelfImprove, false), false);
  assert.equal(onState.activeVersion, 1);
  assert.equal(onState.activePlan.id, 'draft-on');
  assert.equal(onState.rerunCount, 0);
  assert.equal(onState.refinementEvents.length, 0);
});

test('missing-switch-is-reported-not-defaulted', () => {
  const valid = validateDraftPayload({
    requestId: 'rq-missing-switch',
    context: { synthetic: true },
    draft_plan: { id: 'draft-1' }
  }, undefined);
  assert.equal(valid.ok, false);
  assert.ok(String(valid.error).includes('enable_self_improve'), String(valid.error));
});

test('explicit-config-switch-provides-the-input', () => {
  const valid = validateDraftPayload({
    requestId: 'rq-config-switch',
    context: { synthetic: true },
    draft_plan: { id: 'draft-config' }
  }, true);
  assert.equal(valid.ok, true, valid.error);
  assert.equal(valid.payload.enableSelfImprove, true);
});

test('serialized-json-fields-are-parsed', () => {
  const valid = validateDraftPayload({
    requestId: 'rq-json',
    context: JSON.stringify({ synthetic: true, band: 'D' }),
    draft_plan: JSON.stringify({ id: 'draft-json', actions: [] }),
    enable_self_improve: true
  }, undefined);
  assert.equal(valid.ok, true, valid.error);
  assert.equal(valid.payload.context.band, 'D');
  assert.equal(valid.payload.draftPlan.id, 'draft-json');
});

test('check-decision-must-be-explicit-boolean', () => {
  const missing = validateCheckPayload({ requestId: 'rq' });
  assert.equal(missing.ok, false);
  const wrong = validateCheckPayload({ requestId: 'rq', requiresRefinement: 'yes' });
  assert.equal(wrong.ok, false);
  assert.ok(String(wrong.error).includes('requiresRefinement'), String(wrong.error));
  let thrown = false;
  try {
    shouldRegeneratePlan('true', true);
  } catch {
    thrown = true;
  }
  assert.equal(thrown, true);
});

test('invalid-regenerated-plan-leaves-draft-active', () => {
  const valid = validateDraftPayload({
    requestId: 'rq-invalid-plan',
    context: { synthetic: true },
    draft_plan: { id: 'draft-invalid', actions: ['base'] },
    enable_self_improve: true
  }, undefined);
  assert.equal(valid.ok, true, valid.error);
  const state = createPlanState(valid.payload);
  const applied = applyRegeneratedPlan(state, null);
  assert.equal(applied.ok, false);
  assert.equal(state.activeVersion, 1);
  assert.equal(state.activePlan.id, 'draft-invalid');
  assert.equal(state.refinementEvents.length, 0);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('withinEpisodeSelfImprovement');
  assert.ok(service && typeof service.setGenerator === 'function', 'withinEpisodeSelfImprovement service must be provided');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  for (const toolName of PLUGIN_TOOLS) {
    assert.ok(definitions.some((entry) => entry.name === toolName), 'registered tool missing: ' + toolName);
  }
  const generatorInvocations = [];
  let previousGenerator = null;
  let unique = '';
  const createdRequestIds = [];

  async function toolItem(toolName, parameters) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(parameters) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  }

  async function callTool(toolName, parameters) {
    const item = await toolItem(toolName, parameters);
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'expected tool success: ' + toolName);
    return item.value;
  }

  try {
    unique = globalThis.crypto.randomUUID();
    previousGenerator = service.setGenerator(({ context, priorDraft, requestId, iteration }) => {
      generatorInvocations.push({
        requestId,
        iteration,
        priorDraftId: priorDraft && typeof priorDraft.id === 'string' ? priorDraft.id : null,
        contextBand: context && typeof context.syntheticPatientBand === 'string' ? context.syntheticPatientBand : null
      });
      return { id: 'improved-' + requestId, basedOn: priorDraft && priorDraft.id, iteration };
    });
    const reqPositive = 'rc-positive-' + unique;
    const reqNegOff = 'rc-neg-off-' + unique;
    const reqNegCheck = 'rc-neg-check-' + unique;
    const reqMissingSwitch = 'rc-missing-' + unique;
    createdRequestIds.push(reqPositive, reqNegOff, reqNegCheck, reqMissingSwitch);

    const draftPositive = await callTool(PLUGIN_TOOLS[0], {
      requestId: reqPositive,
      context: { syntheticPatientBand: 'X' },
      draft_plan: { id: 'draft-rc', tasks: ['base'] },
      enable_self_improve: true
    });
    assert.equal(draftPositive.accepted, true, JSON.stringify(draftPositive));
    const checkPositive = await callTool(PLUGIN_TOOLS[1], { requestId: reqPositive, requiresRefinement: true });
    assert.equal(checkPositive.accepted, true, JSON.stringify(checkPositive));
    assert.equal(checkPositive.regenerated, true, JSON.stringify(checkPositive));
    assert.equal(checkPositive.activeVersion, 2);
    const planPositive = await callTool(PLUGIN_TOOLS[2], { requestId: reqPositive });
    assert.equal(planPositive.found, true);
    assert.equal(planPositive.activeVersion, 2);
    assert.equal(planPositive.activePlan.id, 'improved-' + reqPositive);
    assert.equal(planPositive.draftPlan.id, 'draft-rc');
    assert.equal(planPositive.rerunCount, 1);
    assert.equal(planPositive.refinementEvents.length, 1);
    assert.equal(planPositive.refinementEvents[0].priorDraftVersion, 1);
    assert.equal(planPositive.refinementEvents[0].replacedByVersion, 2);
    assert.equal(planPositive.refinementEvents[0].replacesDraft, true);
    const positiveCalls = generatorInvocations.filter((entry) => entry.requestId === reqPositive);
    assert.equal(positiveCalls.length, 1);
    assert.equal(positiveCalls[0].priorDraftId, 'draft-rc');
    assert.equal(positiveCalls[0].contextBand, 'X');

    await callTool(PLUGIN_TOOLS[0], {
      requestId: reqNegOff,
      context: { syntheticPatientBand: 'Y' },
      draft_plan: { id: 'draft-neg-off' },
      enable_self_improve: false
    });
    const checkNegOff = await callTool(PLUGIN_TOOLS[1], { requestId: reqNegOff, requiresRefinement: true });
    assert.equal(checkNegOff.regenerated, false);
    assert.equal(checkNegOff.activeVersion, 1);
    const planNegOff = await callTool(PLUGIN_TOOLS[2], { requestId: reqNegOff });
    assert.equal(planNegOff.activeVersion, 1);
    assert.equal(planNegOff.activePlan.id, 'draft-neg-off');
    assert.equal(planNegOff.rerunCount, 0);
    assert.equal(planNegOff.refinementEvents.length, 0);
    assert.equal(generatorInvocations.filter((entry) => entry.requestId === reqNegOff).length, 0);

    await callTool(PLUGIN_TOOLS[0], {
      requestId: reqNegCheck,
      context: { syntheticPatientBand: 'Z' },
      draft_plan: { id: 'draft-neg-check' },
      enable_self_improve: true
    });
    const checkNeg = await callTool(PLUGIN_TOOLS[1], { requestId: reqNegCheck, requiresRefinement: false });
    assert.equal(checkNeg.regenerated, false);
    assert.equal(checkNeg.activeVersion, 1);
    const planNeg = await callTool(PLUGIN_TOOLS[2], { requestId: reqNegCheck });
    assert.equal(planNeg.activeVersion, 1);
    assert.equal(planNeg.activePlan.id, 'draft-neg-check');
    assert.equal(planNeg.rerunCount, 0);
    assert.equal(generatorInvocations.filter((entry) => entry.requestId === reqNegCheck).length, 0);

    const missing = await callTool(PLUGIN_TOOLS[0], {
      requestId: reqMissingSwitch,
      context: { syntheticPatientBand: 'M' },
      draft_plan: { id: 'draft-missing' }
    });
    assert.equal(missing.accepted, false);
    assert.ok(String(missing.error).includes('enable_self_improve'), JSON.stringify(missing));

    const invalidItem = await toolItem(PLUGIN_TOOLS[1], { requestId: reqPositive });
    assert.equal(invalidItem.isError, true);
    assert.ok(invalidItem.error && String(invalidItem.error.message || invalidItem.error).length > 0, 'parameter violation must include an error');
  } finally {
    if (typeof previousGenerator === 'function') service.setGenerator(previousGenerator);
    else service.clearGenerator();
    for (const requestId of createdRequestIds) {
      if (typeof service.clearRequest === 'function') service.clearRequest('local', requestId);
    }
  }
}

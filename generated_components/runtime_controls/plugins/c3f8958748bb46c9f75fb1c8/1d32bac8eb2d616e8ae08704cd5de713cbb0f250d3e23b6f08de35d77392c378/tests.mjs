// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, routeToolName, validateAvailability, selectSingleModalityRoute } from './index.mjs';

test('positive', () => {
  const checked = validateAvailability({ mriAvailable: true, petAvailable: false, mriInput: 'synthetic-mri-input' });
  assert.equal(checked.ok, true, checked.error);
  const decision = selectSingleModalityRoute(true, checked.state);
  assert.equal(decision.routed, true);
  assert.equal(decision.targetTool, 'TMRI');
  assert.deepEqual(decision.targetArguments, { X_MRI: 'synthetic-mri-input' });
});

test('negative', () => {
  const checked = validateAvailability({ mriAvailable: true, petAvailable: false, mriInput: 'synthetic-mri-input' });
  assert.equal(checked.ok, true, checked.error);
  const decision = selectSingleModalityRoute(false, checked.state);
  assert.equal(decision.routed, false);
  assert.equal(decision.reason, 'disabled');
  assert.equal(decision.targetTool, null);
  assert.equal(decision.targetArguments, null);
});

test('module contract', () => {
  assert.equal(name, 'single-modality-tool-route');
  assert.deepEqual(inject, ['tools']);
  assert.equal(routeToolName, 'singleModalityToolRoute');
});

test('pet only routes to TPET with only PET input', () => {
  const checked = validateAvailability({ mriAvailable: false, petAvailable: true, mriInput: 'unused-mri', petInput: 'synthetic-pet-input' });
  assert.equal(checked.ok, true, checked.error);
  assert.equal(checked.state.mriInput, undefined);
  const decision = selectSingleModalityRoute(true, checked.state);
  assert.equal(decision.routed, true);
  assert.equal(decision.targetTool, 'TPET');
  assert.deepEqual(decision.targetArguments, { X_PET: 'synthetic-pet-input' });
});

test('both available does not intervene', () => {
  const checked = validateAvailability({ mriAvailable: true, petAvailable: true, mriInput: 'mri-payload', petInput: 'pet-payload' });
  assert.equal(checked.ok, true, checked.error);
  const decision = selectSingleModalityRoute(true, checked.state);
  assert.equal(decision.routed, false);
  assert.equal(decision.reason, 'both-modalities-available');
  assert.equal(decision.targetTool, null);
  assert.equal(decision.targetArguments, null);
});

test('no available modality does not intervene', () => {
  const checked = validateAvailability({ mriAvailable: false, petAvailable: false });
  assert.equal(checked.ok, true, checked.error);
  const decision = selectSingleModalityRoute(true, checked.state);
  assert.equal(decision.routed, false);
  assert.equal(decision.reason, 'no-modality-available');
});

test('invalid availability is rejected without fabricating input', () => {
  assert.equal(validateAvailability(null).ok, false);
  assert.equal(validateAvailability({ mriAvailable: 'true', petAvailable: false }).ok, false);
  assert.equal(validateAvailability({ mriAvailable: true, petAvailable: false }).ok, false);
  assert.equal(validateAvailability({ mriAvailable: true, petAvailable: true, mriInput: 'only-mri' }).ok, false);
  const missingInput = selectSingleModalityRoute(true, { mriAvailable: true, petAvailable: false });
  assert.equal(missingInput.routed, false);
  assert.equal(missingInput.reason, 'missing-available-modality-input');
  const invalidState = selectSingleModalityRoute(true, null);
  assert.equal(invalidState.routed, false);
  assert.equal(invalidState.reason, 'invalid-state');
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const mriPayload = 'synthetic-mri-' + unique;
  const petPayload = 'synthetic-pet-' + unique;
  const hits = { TMRI: 0, TPET: 0 };
  const definitions = ctx.tools.definitions(undefined);
  assert.ok(Array.isArray(definitions), 'tools.definitions must return an array');
  assert.ok(definitions.some((entry) => entry?.name === routeToolName), 'route tool must be registered by the plugin');
  const existingNames = new Set(definitions.map((entry) => entry?.name));
  const installed = { TMRI: false, TPET: false };
  const installProbe = (toolName, hitKey, argKey) => {
    if (existingNames.has(toolName)) return false;
    ctx.tools.register({
      name: toolName,
      description: 'Synthetic runtime routing probe; echoes one opaque input and performs no clinical inference.',
      parameters: { type: 'object', properties: { [argKey]: {} }, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: (args) => {
        hits[hitKey] += 1;
        return { probe: toolName, received: args[argKey], receivedKeys: Object.keys(args).sort() };
      }
    });
    return true;
  };
  installed.TMRI = installProbe('TMRI', 'TMRI', 'X_MRI');
  installed.TPET = installProbe('TPET', 'TPET', 'X_PET');
  const listedAfter = ctx.tools.definitions(undefined);
  assert.ok(Array.isArray(listedAfter), 'tools.definitions must remain an array after probe setup');
  if (installed.TMRI) {
    assert.ok(listedAfter.some((entry) => entry?.name === 'TMRI'), 'TMRI probe must be visible in host tool definitions');
  }
  if (installed.TPET) {
    assert.ok(listedAfter.some((entry) => entry?.name === 'TPET'), 'TPET probe must be visible in host tool definitions');
  }
  const runRoute = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: routeToolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch?.results?.find((entry) => entry.callId === callId);
    assert.ok(hit, 'route tool result entry must exist');
    assert.ok(hit.result, 'route tool result must exist');
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    return hit.result.value;
  };
  try {
    await runRoute({ action: 'clear' });
    const setMri = await runRoute({ action: 'set-availability', mriAvailable: true, petAvailable: false, mriInput: mriPayload, petInput: 'unused-pet-' + unique });
    assert.equal(setMri.action, 'set-availability');
    assert.equal(setMri.set, true);
    const positive = await runRoute({ action: 'route' });
    assert.equal(positive.action, 'route');
    assert.equal(positive.routed, true);
    assert.equal(positive.targetTool, 'TMRI');
    assert.equal(positive.attempted, true);
    const positiveKeys = Object.keys(positive.targetArguments).sort();
    assert.equal(positiveKeys.length, 1);
    assert.equal(positiveKeys[0], 'X_MRI');
    assert.equal(positive.targetArguments.X_MRI, mriPayload);
    assert.equal('X_PET' in positive.targetArguments, false);
    if (installed.TMRI) {
      assert.equal(positive.executed, true, positive.error);
      assert.equal(positive.toolResult.received, mriPayload);
      assert.equal(positive.toolResult.receivedKeys.length, 1);
      assert.equal(positive.toolResult.receivedKeys[0], 'X_MRI');
      assert.equal(hits.TMRI, 1);
      assert.equal(hits.TPET, 0);
    } else {
      assert.ok(positive.executed === true || typeof positive.error === 'string', 'existing TMRI must either execute or return a host error');
    }
    const beforeT = hits.TMRI;
    const beforeP = hits.TPET;
    const setBoth = await runRoute({ action: 'set-availability', mriAvailable: true, petAvailable: true, mriInput: mriPayload, petInput: petPayload });
    assert.equal(setBoth.set, true);
    const negative = await runRoute({ action: 'route' });
    assert.equal(negative.routed, false);
    assert.equal(negative.reason, 'both-modalities-available');
    assert.equal(negative.targetTool, null);
    assert.equal(negative.attempted, false);
    assert.equal(hits.TMRI, beforeT);
    assert.equal(hits.TPET, beforeP);
    const setPet = await runRoute({ action: 'set-availability', mriAvailable: false, petAvailable: true, mriInput: 'unused-mri-' + unique, petInput: petPayload });
    assert.equal(setPet.set, true);
    const positivePet = await runRoute({ action: 'route' });
    assert.equal(positivePet.routed, true);
    assert.equal(positivePet.targetTool, 'TPET');
    assert.equal(positivePet.attempted, true);
    const petKeys = Object.keys(positivePet.targetArguments).sort();
    assert.equal(petKeys.length, 1);
    assert.equal(petKeys[0], 'X_PET');
    assert.equal(positivePet.targetArguments.X_PET, petPayload);
    assert.equal('X_MRI' in positivePet.targetArguments, false);
    if (installed.TPET) {
      assert.equal(positivePet.executed, true, positivePet.error);
      assert.equal(positivePet.toolResult.received, petPayload);
      assert.equal(positivePet.toolResult.receivedKeys.length, 1);
      assert.equal(positivePet.toolResult.receivedKeys[0], 'X_PET');
      assert.equal(hits.TPET, beforeP + 1);
      assert.equal(hits.TMRI, beforeT);
    } else {
      assert.ok(positivePet.executed === true || typeof positivePet.error === 'string', 'existing TPET must either execute or return a host error');
    }
    const unchangedT = hits.TMRI;
    const unchangedP = hits.TPET;
    const setNone = await runRoute({ action: 'set-availability', mriAvailable: false, petAvailable: false });
    assert.equal(setNone.set, true);
    const none = await runRoute({ action: 'route' });
    assert.equal(none.routed, false);
    assert.equal(none.reason, 'no-modality-available');
    assert.equal(none.attempted, false);
    assert.equal(hits.TMRI, unchangedT);
    assert.equal(hits.TPET, unchangedP);
  } finally {
    try {
      const clearId = globalThis.crypto.randomUUID();
      await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: clearId, name: routeToolName, arguments: JSON.stringify({ action: 'clear' }) }],
        signal: new AbortController().signal
      });
    } catch (error) {
      return undefined;
    }
  }
}

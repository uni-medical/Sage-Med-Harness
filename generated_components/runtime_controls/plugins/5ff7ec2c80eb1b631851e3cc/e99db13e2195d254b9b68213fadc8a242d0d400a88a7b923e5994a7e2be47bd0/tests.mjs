// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  routeQuery,
  validateQueryEvent,
  normalizeConfig,
  toolName,
  serviceName
} from './index.mjs';

function capturedError(operation) {
  try {
    operation();
  } catch (error) {
    return error;
  }
  return null;
}

function queryState(changes = {}) {
  return {
    query: 'synthetic query for route test',
    needExternalEvidence: false,
    needMultimodalRetrieval: false,
    needMultiStepReasoning: false,
    ...changes
  };
}

test('positive', () => {
  const decision = routeQuery(queryState({ needExternalEvidence: true }));
  assert.equal(decision.active, true);
  assert.equal(decision.route, 'SLOW');
  assert.equal(decision.branch, 'graph-probing-loop');
  assert.equal(decision.action, 'enter-graph-probing-loop');
  assert.equal(decision.startsProbeLoop, true);
});

test('negative', () => {
  const fast = routeQuery(queryState());
  assert.equal(fast.active, true);
  assert.equal(fast.route, 'FAST');
  assert.equal(fast.branch, 'direct-generation');
  assert.equal(fast.action, 'direct-generate');
  assert.equal(fast.startsProbeLoop, false);

  const disabled = routeQuery(queryState({ needExternalEvidence: true }), { enabled: false });
  assert.equal(disabled.active, false);
  assert.equal(disabled.route, null);
  assert.equal(disabled.branch, 'default-generation');
  assert.equal(disabled.action, 'default-generate');
  assert.equal(disabled.startsProbeLoop, false);
});

test('any-evidence-need-selects-slow-path', () => {
  for (const key of ['needExternalEvidence', 'needMultimodalRetrieval', 'needMultiStepReasoning']) {
    const decision = routeQuery(queryState({ [key]: true }));
    assert.equal(decision.route, 'SLOW', key + ' should select SLOW');
    assert.equal(decision.startsProbeLoop, true, key + ' should start the probe loop');
  }
  const fast = routeQuery(queryState());
  assert.equal(fast.route, 'FAST', 'no evidence need should select FASTER');
});

test('image-alone-does-not-change-route', () => {
  const decision = routeQuery(queryState({ image: 'synthetic-image-ref' }));
  assert.equal(decision.route, 'FAST');
  assert.equal(decision.startsProbeLoop, false);
});

test('missing-and-invalid-signals-fail-closed', () => {
  for (const key of ['needExternalEvidence', 'needMultimodalRetrieval', 'needMultiStepReasoning']) {
    const input = queryState();
    delete input[key];
    const error = capturedError(() => routeQuery(input));
    assert.ok(error instanceof Error, 'missing ' + key + ' must throw');
    assert.ok(error.message.includes(key), 'error must name ' + key + ': ' + error.message);
  }
  const invalid = queryState({ needExternalEvidence: 'true' });
  const invalidError = capturedError(() => routeQuery(invalid));
  assert.ok(invalidError instanceof Error);
  assert.ok(invalidError.message.includes('needExternalEvidence'));
  const missingQuery = queryState();
  delete missingQuery.query;
  const queryError = capturedError(() => routeQuery(missingQuery));
  assert.ok(queryError instanceof Error);
  assert.ok(queryError.message.includes('query'));
  const badImage = queryState({ image: 42 });
  const imageError = capturedError(() => routeQuery(badImage));
  assert.ok(imageError instanceof Error);
  assert.ok(imageError.message.includes('image'));
});

test('config-and-state-validation', () => {
  assert.equal(normalizeConfig().enabled, true);
  assert.equal(normalizeConfig({ enabled: false }).enabled, false);
  const configError = capturedError(() => normalizeConfig({ enabled: 'no' }));
  assert.ok(configError instanceof Error);
  assert.ok(configError.message.includes('enabled'));
  const state = validateQueryEvent(queryState({ image: null }));
  assert.equal(state.image, null);
  assert.equal(state.needExternalEvidence, false);
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();
  const signal = new AbortController().signal;

  const callRoute = async (changes = {}) => {
    const callId = 'skinmind-route-' + globalThis.crypto.randomUUID();
    const args = {
      query: 'synthetic query ' + suffix,
      needExternalEvidence: false,
      needMultimodalRetrieval: false,
      needMultiStepReasoning: false,
      ...changes
    };
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'route tool result missing for ' + callId);
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message);
    return result.value;
  };

  const slow = await callRoute({ needExternalEvidence: true });
  assert.equal(slow.active, true);
  assert.equal(slow.route, 'SLOW');
  assert.equal(slow.action, 'enter-graph-probing-loop');
  assert.equal(slow.startsProbeLoop, true);

  const fast = await callRoute();
  assert.equal(fast.active, true);
  assert.equal(fast.route, 'FAST');
  assert.equal(fast.action, 'direct-generate');
  assert.equal(fast.startsProbeLoop, false);

  const control = ctx.reflect.get(serviceName);
  assert.ok(control && typeof control.route === 'function', 'route orchestration service is not provided');
  assert.equal(control.enabled(), true);

  const serviceSlow = control.route({
    query: 'synthetic service query ' + suffix,
    needExternalEvidence: false,
    needMultimodalRetrieval: true,
    needMultiStepReasoning: false
  });
  assert.equal(serviceSlow.route, 'SLOW');
  assert.equal(serviceSlow.startsProbeLoop, true);

  const serviceFast = control.route({
    query: 'synthetic service query ' + suffix,
    needExternalEvidence: false,
    needMultimodalRetrieval: false,
    needMultiStepReasoning: false
  });
  assert.equal(serviceFast.route, 'FAST');
  assert.equal(serviceFast.startsProbeLoop, false);
}

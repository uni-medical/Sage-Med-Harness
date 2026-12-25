// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createController, stepControl, SERVICE_NAME } from './index.mjs';

let uniqueCounter = 0;

function uniqueId(tag) {
  if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return String(tag) + ':' + globalThis.crypto.randomUUID();
  }
  uniqueCounter += 1;
  return String(tag) + ':' + String(Date.now()) + ':' + String(uniqueCounter);
}

function syntheticEvent(overrides) {
  const base = {
    eventId: 'evt-1',
    isFollowed: false,
    isCorrect: true,
    isComplete: true,
    D: ['tool-a', 'tool-b'],
    S: ['tool-a', 'tool-b'],
    T: ['tool-a', 'tool-b', 'tool-c'],
    missing: [],
    relatedTools: ['tool-b'],
    feedback: {code: 'order-mismatch'}
  };
  return Object.assign({}, base, overrides || {});
}

test('positive', async () => {
  const controller = createController();
  const sessionId = 'positive-reroute';
  assert.equal(controller.configure(sessionId, {retryLimit: 2}).ok, true);
  const reroutes = [];
  const responses = [];
  const stops = [];
  assert.equal(controller.register(sessionId, {
    rerouteSelection: (payload) => { reroutes.push(payload); },
    generateResponse: (payload) => { responses.push(payload); },
    stopLoop: (payload) => { stops.push(payload); }
  }).ok, true);
  const first = await controller.submit(sessionId, syntheticEvent({eventId: 'evt-1'}));
  assert.equal(first.ok, true, first.message);
  assert.equal(first.action, 'reroute-selection');
  assert.equal(first.acted, true);
  assert.equal(first.terminal, false);
  assert.equal(first.retryCount, 1);
  assert.equal(first.retryLimit, 2);
  assert.deepEqual(first.retryScope, ['tool-b']);
  assert.deepEqual(first.D, ['tool-a', 'tool-b']);
  assert.equal(reroutes.length, 1);
  assert.equal(responses.length, 0);
  assert.deepEqual(reroutes[0].retryScope, ['tool-b']);
  assert.equal(reroutes[0].retryCount, 1);
  assert.deepEqual(reroutes[0].context.D, ['tool-a', 'tool-b']);
  const second = await controller.submit(sessionId, syntheticEvent({eventId: 'evt-2'}));
  assert.equal(second.action, 'reroute-selection');
  assert.equal(second.retryCount, 2);
  assert.equal(reroutes.length, 2);
  assert.equal(responses.length, 0);
  const third = await controller.submit(sessionId, syntheticEvent({eventId: 'evt-3'}));
  assert.equal(third.action, 'stop-retry-limit');
  assert.equal(third.acted, true);
  assert.equal(third.terminal, true);
  assert.equal(third.retryCount, 2);
  assert.equal(reroutes.length, 2);
  assert.equal(responses.length, 0);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].reason, 'retry-limit-reached');
  assert.equal(stops[0].retryLimit, 2);

  const currentSession = 'positive-current';
  const currentResponses = [];
  assert.equal(controller.register(currentSession, {
    generateResponse: (payload) => { currentResponses.push(payload); }
  }).ok, true);
  const currentResult = await controller.submit(currentSession, syntheticEvent({
    eventId: 'evt-4',
    isFollowed: true,
    isCorrect: false,
    isComplete: true,
    missing: []
  }));
  assert.equal(currentResult.ok, true, currentResult.message);
  assert.equal(currentResult.action, 'output-current-response');
  assert.equal(currentResult.acted, true);
  assert.equal(currentResult.terminal, true);
  assert.deepEqual(currentResult.D, ['tool-a', 'tool-b']);
  assert.equal(currentResponses.length, 1);
  assert.equal(currentResponses[0].mode, 'current');
  assert.equal(currentResponses[0].noToolsNotice, 'No tools available to use, directly output the current response:\n');
  assert.deepEqual(currentResponses[0].D, ['tool-a', 'tool-b']);
  assert.deepEqual(currentResponses[0].context.D, ['tool-a', 'tool-b']);
  controller.dispose();
});

test('negative', async () => {
  const controller = createController();
  const sessionId = 'negative-followed';
  assert.equal(controller.configure(sessionId, {retryLimit: 2}).ok, true);
  const reroutes = [];
  const responses = [];
  const stops = [];
  assert.equal(controller.register(sessionId, {
    rerouteSelection: (payload) => { reroutes.push(payload); },
    generateResponse: (payload) => { responses.push(payload); },
    stopLoop: (payload) => { stops.push(payload); }
  }).ok, true);
  const result = await controller.submit(sessionId, syntheticEvent({eventId: 'neg-evt-1', isFollowed: true, isCorrect: true, isComplete: true}));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.action, 'generate-final-response');
  assert.equal(result.acted, true);
  assert.equal(result.terminal, true);
  assert.equal(result.retryCount, 0);
  assert.equal(reroutes.length, 0);
  assert.equal(stops.length, 0);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].mode, 'final');
  assert.deepEqual(responses[0].D, ['tool-a', 'tool-b']);

  const disabled = createController({active: false});
  const disabledSession = 'negative-disabled';
  assert.equal(disabled.configure(disabledSession, {retryLimit: 2}).ok, true);
  const disabledReroutes = [];
  const disabledResponses = [];
  assert.equal(disabled.register(disabledSession, {
    rerouteSelection: (payload) => { disabledReroutes.push(payload); },
    generateResponse: (payload) => { disabledResponses.push(payload); }
  }).ok, true);
  const disabledResult = await disabled.submit(disabledSession, syntheticEvent({eventId: 'neg-evt-2', isFollowed: false}));
  assert.equal(disabledResult.ok, true);
  assert.equal(disabledResult.action, 'disabled');
  assert.equal(disabledResult.acted, false);
  assert.equal(disabledResult.retryCount, 0);
  assert.equal(disabledReroutes.length, 0);
  assert.equal(disabledResponses.length, 0);
  controller.dispose();
  disabled.dispose();
});

test('pure Algorithm 1 branch ordering and boundary conditions', () => {
  const rerouteStep = stepControl({retryCount: 0}, syntheticEvent(), {retryLimit: 2});
  assert.equal(rerouteStep.ok, true, rerouteStep.message);
  assert.equal(rerouteStep.action, 'reroute-selection');
  assert.equal(rerouteStep.terminal, false);
  assert.equal(rerouteStep.retryCount, 1);
  assert.deepEqual(rerouteStep.D, ['tool-a', 'tool-b']);
  assert.deepEqual(rerouteStep.retryScope, ['tool-b']);

  const finalStep = stepControl({retryCount: 1}, syntheticEvent({isFollowed: true, isCorrect: true, isComplete: true}), {});
  assert.equal(finalStep.ok, true);
  assert.equal(finalStep.action, 'generate-final-response');
  assert.equal(finalStep.terminal, true);
  assert.equal(finalStep.retryCount, 1);
  assert.deepEqual(finalStep.D, ['tool-a', 'tool-b']);

  const currentStep = stepControl({retryCount: 0}, syntheticEvent({isFollowed: true, isCorrect: false, isComplete: true, missing: []}), {});
  assert.equal(currentStep.ok, true);
  assert.equal(currentStep.action, 'output-current-response');
  assert.equal(currentStep.terminal, true);
  assert.equal(currentStep.noToolsNotice, 'No tools available to use, directly output the current response:\n');
  assert.deepEqual(currentStep.D, ['tool-a', 'tool-b']);

  const delegateOne = stepControl({retryCount: 0}, syntheticEvent({isFollowed: true, isCorrect: false, isComplete: true, missing: ['tool-c']}), {retryLimit: 2});
  assert.equal(delegateOne.ok, true);
  assert.equal(delegateOne.action, 'delegate-missing-append');
  assert.equal(delegateOne.delegate, true);
  assert.equal(delegateOne.terminal, false);
  assert.equal(delegateOne.retryCount, 1);
  assert.deepEqual(delegateOne.D, ['tool-a', 'tool-b']);
  assert.deepEqual(delegateOne.missing, ['tool-c']);
  const delegateTwo = stepControl({retryCount: 1}, syntheticEvent({isFollowed: true, isCorrect: false, isComplete: true, missing: ['tool-c']}), {retryLimit: 2});
  assert.equal(delegateTwo.action, 'delegate-missing-append');
  assert.equal(delegateTwo.retryCount, 2);
  const delegateLimit = stepControl({retryCount: 2}, syntheticEvent({isFollowed: true, isCorrect: false, isComplete: false, missing: ['tool-c']}), {retryLimit: 2});
  assert.equal(delegateLimit.action, 'stop-retry-limit');
  assert.equal(delegateLimit.terminal, true);
  assert.equal(delegateLimit.retryCount, 2);
  assert.deepEqual(delegateLimit.D, ['tool-a', 'tool-b']);

  const missingLimit = stepControl({retryCount: 0}, syntheticEvent({isFollowed: false}), {});
  assert.equal(missingLimit.ok, false);
  assert.equal(missingLimit.code, 'config-missing');
  assert.equal(missingLimit.missing, 'retryLimit');
  assert.equal(missingLimit.retryCount, 0);
  const missingDelegateLimit = stepControl({retryCount: 0}, syntheticEvent({isFollowed: true, isCorrect: false, isComplete: true, missing: ['tool-c']}), {});
  assert.equal(missingDelegateLimit.ok, false);
  assert.equal(missingDelegateLimit.code, 'config-missing');
  assert.equal(missingDelegateLimit.missing, 'retryLimit');

  const invalidLimit = stepControl({retryCount: 0}, syntheticEvent(), {retryLimit: 0});
  assert.equal(invalidLimit.ok, false);
  assert.equal(invalidLimit.code, 'invalid-config');
  assert.equal(invalidLimit.field, 'retryLimit');
  const invalidEvent = stepControl({retryCount: 0}, syntheticEvent({isFollowed: 'false'}), {retryLimit: 2});
  assert.equal(invalidEvent.ok, false);
  assert.equal(invalidEvent.code, 'invalid-event');
  const missingField = stepControl({retryCount: 0}, {isFollowed: true, isCorrect: false, isComplete: true, D: ['tool-a']}, {});
  assert.equal(missingField.ok, false);
  assert.equal(missingField.code, 'invalid-event');
  assert.equal(missingField.field, 'missing');
});

test('missing non-empty delegates without D append and requires explicit callbacks only for owned branches', async () => {
  const controller = createController();
  const sessionId = 'delegate-session';
  assert.equal(controller.configure(sessionId, {retryLimit: 2}).ok, true);
  const delegate = await controller.submit(sessionId, syntheticEvent({
    eventId: 'del-evt-1',
    isFollowed: true,
    isCorrect: false,
    isComplete: true,
    missing: ['tool-c']
  }));
  assert.equal(delegate.ok, true, delegate.message);
  assert.equal(delegate.action, 'delegate-missing-append');
  assert.equal(delegate.acted, false);
  assert.equal(delegate.delegate, true);
  assert.equal(delegate.handoff, 'existing-cli');
  assert.equal(delegate.retryCount, 1);
  assert.deepEqual(delegate.D, ['tool-a', 'tool-b']);
  assert.deepEqual(delegate.missing, ['tool-c']);

  const noCallbackSession = 'callback-session';
  assert.equal(controller.configure(noCallbackSession, {retryLimit: 1}).ok, true);
  const noCallback = await controller.submit(noCallbackSession, syntheticEvent({eventId: 'cb-evt-1'}));
  assert.equal(noCallback.ok, false);
  assert.equal(noCallback.code, 'callbacks-missing');
  assert.equal(noCallback.missing, 'callbacks.rerouteSelection');
  assert.equal(noCallback.retryCount, 0);
  const reroutes = [];
  assert.equal(controller.register(noCallbackSession, {rerouteSelection: (payload) => { reroutes.push(payload); }}).ok, true);
  const afterRegister = await controller.submit(noCallbackSession, syntheticEvent({eventId: 'cb-evt-2'}));
  assert.equal(afterRegister.action, 'reroute-selection');
  assert.equal(afterRegister.retryCount, 1);
  assert.equal(reroutes.length, 1);
  controller.dispose();
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.submit === 'function', 'selectiveRetryRuntimeController service is not registered');
  const previousActive = service.isActive();
  const sessionIds = [];
  try {
    assert.equal(service.setActive(true).ok, true);
    const sidReroute = uniqueId('src-reroute');
    sessionIds.push(sidReroute);
    assert.equal(service.configure(sidReroute, {retryLimit: 2}).ok, true);
    const reroutes = [];
    const responses = [];
    const stops = [];
    assert.equal(service.register(sidReroute, {
      rerouteSelection: (payload) => { reroutes.push(payload); },
      generateResponse: (payload) => { responses.push(payload); },
      stopLoop: (payload) => { stops.push(payload); }
    }).ok, true);
    const base = {
      isFollowed: false,
      isCorrect: true,
      isComplete: true,
      D: ['synthetic-a', 'synthetic-b'],
      S: ['synthetic-a', 'synthetic-b'],
      T: ['synthetic-a', 'synthetic-b', 'synthetic-c'],
      missing: [],
      relatedTools: ['synthetic-b'],
      feedback: {signal: 'synthetic-order-mismatch'}
    };
    const first = await service.submit(sidReroute, Object.assign({}, base, {eventId: uniqueId('evt')}));
    assert.equal(first.ok, true, first.message);
    assert.equal(first.action, 'reroute-selection');
    assert.equal(first.acted, true);
    assert.equal(first.retryCount, 1);
    assert.deepEqual(first.D, ['synthetic-a', 'synthetic-b']);
    assert.equal(reroutes.length, 1);
    assert.equal(responses.length, 0);
    assert.deepEqual(reroutes[0].retryScope, ['synthetic-b']);
    const second = await service.submit(sidReroute, Object.assign({}, base, {eventId: uniqueId('evt')}));
    assert.equal(second.action, 'reroute-selection');
    assert.equal(second.retryCount, 2);
    assert.equal(reroutes.length, 2);
    assert.equal(responses.length, 0);
    const third = await service.submit(sidReroute, Object.assign({}, base, {eventId: uniqueId('evt')}));
    assert.equal(third.action, 'stop-retry-limit');
    assert.equal(third.acted, true);
    assert.equal(third.retryCount, 2);
    assert.equal(reroutes.length, 2);
    assert.equal(responses.length, 0);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].reason, 'retry-limit-reached');
    assert.equal(stops[0].retryLimit, 2);

    const sidCurrent = uniqueId('src-current');
    sessionIds.push(sidCurrent);
    const currentResponses = [];
    assert.equal(service.register(sidCurrent, {
      generateResponse: (payload) => { currentResponses.push(payload); }
    }).ok, true);
    const currentD = ['synthetic-a', 'synthetic-b'];
    const current = await service.submit(sidCurrent, {
      eventId: uniqueId('evt'),
      isFollowed: true,
      isCorrect: false,
      isComplete: true,
      D: currentD,
      S: ['synthetic-a', 'synthetic-b'],
      T: ['synthetic-a', 'synthetic-b', 'synthetic-c'],
      missing: []
    });
    assert.equal(current.ok, true, current.message);
    assert.equal(current.action, 'output-current-response');
    assert.equal(current.acted, true);
    assert.equal(current.terminal, true);
    assert.deepEqual(current.D, currentD);
    assert.equal(currentResponses.length, 1);
    assert.equal(currentResponses[0].mode, 'current');
    assert.equal(currentResponses[0].noToolsNotice, 'No tools available to use, directly output the current response:\n');
    assert.deepEqual(currentResponses[0].D, currentD);

    const sidFinal = uniqueId('src-final');
    sessionIds.push(sidFinal);
    const finalResponses = [];
    assert.equal(service.register(sidFinal, {
      generateResponse: (payload) => { finalResponses.push(payload); }
    }).ok, true);
    const finalResult = await service.submit(sidFinal, {
      eventId: uniqueId('evt'),
      isFollowed: true,
      isCorrect: true,
      isComplete: true,
      D: ['synthetic-a'],
      missing: []
    });
    assert.equal(finalResult.ok, true, finalResult.message);
    assert.equal(finalResult.action, 'generate-final-response');
    assert.equal(finalResult.acted, true);
    assert.equal(finalResponses.length, 1);
    assert.equal(finalResponses[0].mode, 'final');

    const sidDisabled = uniqueId('src-disabled');
    sessionIds.push(sidDisabled);
    assert.equal(service.configure(sidDisabled, {retryLimit: 2}).ok, true);
    const disabledReroutes = [];
    const disabledResponses = [];
    assert.equal(service.register(sidDisabled, {
      rerouteSelection: (payload) => { disabledReroutes.push(payload); },
      generateResponse: (payload) => { disabledResponses.push(payload); }
    }).ok, true);
    assert.equal(service.setActive(false).ok, true);
    const disabled = await service.submit(sidDisabled, Object.assign({}, base, {eventId: uniqueId('evt')}));
    assert.equal(disabled.ok, true);
    assert.equal(disabled.action, 'disabled');
    assert.equal(disabled.acted, false);
    assert.equal(disabledReroutes.length, 0);
    assert.equal(disabledResponses.length, 0);
  } finally {
    service.setActive(previousActive);
    for (const sessionId of sessionIds) service.unregister(sessionId);
  }
}

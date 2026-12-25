function uniqueId(tag) {
  return String(tag) + ':' + String(globalThis.crypto.randomUUID());
}

function makeSyntheticEvent(overrides) {
  const base = {
    eventId: uniqueId('evt'),
    isFollowed: false,
    isCorrect: true,
    isComplete: true,
    D: ['synthetic-tool-a', 'synthetic-tool-b'],
    S: ['synthetic-tool-a', 'synthetic-tool-b'],
    T: ['synthetic-tool-a', 'synthetic-tool-b', 'synthetic-tool-c'],
    missing: [],
    relatedTools: ['synthetic-tool-b'],
    feedback: { signal: 'synthetic-order-mismatch' },
    results: [],
    ragCtx: { synthetic: true }
  };
  return Object.assign({}, base, overrides || {});
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);

  const service = ctx.reflect.get('selectiveRetryRuntimeController');
  assert.ok(service && typeof service.submit === 'function', 'selectiveRetryRuntimeController service is not available');
  assert.equal(service.serviceName, 'selectiveRetryRuntimeController', 'serviceName does not match the registered service');

  const previousActive = service.isActive();
  const trackedSessions = [];

  try {
    assert.equal(service.setActive(true).ok, true);

    const rerouteSession = uniqueId('runtime-reroute');
    trackedSessions.push(rerouteSession);
    assert.equal(service.configure(rerouteSession, { retryLimit: 2 }).ok, true);

    const reroutes = [];
    const responses = [];
    const stops = [];
    assert.equal(service.register(rerouteSession, {
      rerouteSelection: (payload) => { reroutes.push(payload); },
      generateResponse: (payload) => { responses.push(payload); },
      stopLoop: (payload) => { stops.push(payload); }
    }).ok, true);

    const firstEvent = makeSyntheticEvent({
      eventId: uniqueId('runtime-reroute-1'),
      isFollowed: false,
      isCorrect: true,
      isComplete: true,
      relatedTools: ['synthetic-tool-b']
    });
    const first = await service.submit(rerouteSession, firstEvent);
    assert.equal(first.ok, true, first.message);
    assert.equal(first.action, 'reroute-selection');
    assert.equal(first.acted, true);
    assert.equal(first.terminal, false);
    assert.equal(first.retryCount, 1);
    assert.equal(first.retryLimit, 2);
    assert.deepEqual(first.retryScope, ['synthetic-tool-b']);
    assert.deepEqual(first.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.equal(reroutes.length, 1);
    assert.equal(responses.length, 0);
    assert.equal(stops.length, 0);
    assert.equal(reroutes[0].retryCount, 1);
    assert.equal(reroutes[0].retryLimit, 2);
    assert.deepEqual(reroutes[0].retryScope, ['synthetic-tool-b']);
    assert.deepEqual(reroutes[0].context.D, firstEvent.D);

    assert.equal(service.setActive(false).ok, true);
    const disabled = await service.submit(rerouteSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-reroute-disabled')
    }));
    assert.equal(disabled.ok, true);
    assert.equal(disabled.action, 'disabled');
    assert.equal(disabled.acted, false);
    assert.equal(disabled.retryCount, 1);
    assert.equal(reroutes.length, 1);
    assert.equal(responses.length, 0);
    assert.equal(stops.length, 0);
    assert.equal(service.setActive(true).ok, true);

    const second = await service.submit(rerouteSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-reroute-2')
    }));
    assert.equal(second.ok, true, second.message);
    assert.equal(second.action, 'reroute-selection');
    assert.equal(second.acted, true);
    assert.equal(second.retryCount, 2);
    assert.equal(second.retryLimit, 2);
    assert.equal(reroutes.length, 2);
    assert.equal(responses.length, 0);
    assert.equal(stops.length, 0);

    const third = await service.submit(rerouteSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-reroute-3')
    }));
    assert.equal(third.ok, true, third.message);
    assert.equal(third.action, 'stop-retry-limit');
    assert.equal(third.acted, true);
    assert.equal(third.terminal, true);
    assert.equal(third.retryCount, 2);
    assert.equal(third.retryLimit, 2);
    assert.deepEqual(third.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.equal(reroutes.length, 2);
    assert.equal(responses.length, 0);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].reason, 'retry-limit-reached');
    assert.equal(stops[0].retryCount, 2);
    assert.equal(stops[0].retryLimit, 2);

    const afterCleanup = await service.submit(rerouteSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-reroute-cleanup')
    }));
    assert.equal(afterCleanup.ok, false);
    assert.equal(afterCleanup.code, 'config-missing');
    assert.equal(afterCleanup.missing, 'retryLimit');
    assert.equal(afterCleanup.retryCount, 0);

    const finalSession = uniqueId('runtime-final');
    trackedSessions.push(finalSession);
    const finalResponses = [];
    const finalReroutes = [];
    assert.equal(service.register(finalSession, {
      rerouteSelection: (payload) => { finalReroutes.push(payload); },
      generateResponse: (payload) => { finalResponses.push(payload); }
    }).ok, true);
    const finalEvent = makeSyntheticEvent({
      eventId: uniqueId('runtime-final-1'),
      isFollowed: true,
      isCorrect: true,
      isComplete: true
    });
    const finalResult = await service.submit(finalSession, finalEvent);
    assert.equal(finalResult.ok, true, finalResult.message);
    assert.equal(finalResult.action, 'generate-final-response');
    assert.equal(finalResult.acted, true);
    assert.equal(finalResult.terminal, true);
    assert.equal(finalResult.retryCount, 0);
    assert.deepEqual(finalResult.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.equal(finalResponses.length, 1);
    assert.equal(finalReroutes.length, 0);
    assert.equal(finalResponses[0].mode, 'final');
    assert.deepEqual(finalResponses[0].D, finalEvent.D);
    assert.deepEqual(finalResponses[0].context.D, finalEvent.D);

    const currentSession = uniqueId('runtime-current');
    trackedSessions.push(currentSession);
    const currentResponses = [];
    assert.equal(service.register(currentSession, {
      generateResponse: (payload) => { currentResponses.push(payload); }
    }).ok, true);
    const currentEvent = makeSyntheticEvent({
      eventId: uniqueId('runtime-current-1'),
      isFollowed: true,
      isCorrect: false,
      isComplete: true,
      missing: [],
      feedback: { signal: 'synthetic-correctness-defect' },
      results: ['synthetic-result'],
      ragCtx: { synthetic: 'ctx' }
    });
    const currentResult = await service.submit(currentSession, currentEvent);
    assert.equal(currentResult.ok, true, currentResult.message);
    assert.equal(currentResult.action, 'output-current-response');
    assert.equal(currentResult.acted, true);
    assert.equal(currentResult.terminal, true);
    assert.equal(currentResult.retryCount, 0);
    assert.deepEqual(currentResult.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.equal(currentResponses.length, 1);
    assert.equal(currentResponses[0].mode, 'current');
    assert.equal(currentResponses[0].noToolsNotice, 'No tools available to use, directly output the current response:\n');
    assert.deepEqual(currentResponses[0].D, currentEvent.D);
    assert.deepEqual(currentResponses[0].context.D, currentEvent.D);
    assert.deepEqual(currentResponses[0].context.results, ['synthetic-result']);
    assert.deepEqual(currentResponses[0].context.ragCtx, { synthetic: 'ctx' });
    assert.equal(currentResponses[0].context.feedback.signal, 'synthetic-correctness-defect');

    const afterCurrentCleanup = await service.submit(currentSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-current-cleanup'),
      isFollowed: true,
      isCorrect: false,
      isComplete: true,
      missing: []
    }));
    assert.equal(afterCurrentCleanup.ok, false);
    assert.equal(afterCurrentCleanup.code, 'callbacks-missing');
    assert.equal(afterCurrentCleanup.missing, 'callbacks.generateResponse');
    assert.equal(afterCurrentCleanup.retryCount, 0);

    const delegateSession = uniqueId('runtime-delegate');
    trackedSessions.push(delegateSession);
    assert.equal(service.configure(delegateSession, { retryLimit: 2 }).ok, true);
    const delegateCalls = { reroutes: 0, responses: 0, stops: 0 };
    assert.equal(service.register(delegateSession, {
      rerouteSelection: () => { delegateCalls.reroutes += 1; },
      generateResponse: () => { delegateCalls.responses += 1; },
      stopLoop: () => { delegateCalls.stops += 1; }
    }).ok, true);
    const delegateEvent = makeSyntheticEvent({
      eventId: uniqueId('runtime-delegate-1'),
      isFollowed: true,
      isCorrect: false,
      isComplete: false,
      missing: ['synthetic-tool-c']
    });
    const delegateOne = await service.submit(delegateSession, delegateEvent);
    assert.equal(delegateOne.ok, true, delegateOne.message);
    assert.equal(delegateOne.action, 'delegate-missing-append');
    assert.equal(delegateOne.acted, false);
    assert.equal(delegateOne.delegate, true);
    assert.equal(delegateOne.handoff, 'existing-cli');
    assert.equal(delegateOne.terminal, false);
    assert.equal(delegateOne.retryCount, 1);
    assert.equal(delegateOne.retryLimit, 2);
    assert.deepEqual(delegateOne.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.deepEqual(delegateOne.missing, ['synthetic-tool-c']);
    assert.equal(delegateCalls.reroutes, 0);
    assert.equal(delegateCalls.responses, 0);
    assert.equal(delegateCalls.stops, 0);

    const delegateTwo = await service.submit(delegateSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-delegate-2'),
      isFollowed: true,
      isCorrect: false,
      isComplete: false,
      missing: ['synthetic-tool-c']
    }));
    assert.equal(delegateTwo.ok, true, delegateTwo.message);
    assert.equal(delegateTwo.action, 'delegate-missing-append');
    assert.equal(delegateTwo.retryCount, 2);
    assert.deepEqual(delegateTwo.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.equal(delegateCalls.stops, 0);

    const delegateLimit = await service.submit(delegateSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-delegate-3'),
      isFollowed: true,
      isCorrect: false,
      isComplete: false,
      missing: ['synthetic-tool-c']
    }));
    assert.equal(delegateLimit.ok, true, delegateLimit.message);
    assert.equal(delegateLimit.action, 'stop-retry-limit');
    assert.equal(delegateLimit.acted, true);
    assert.equal(delegateLimit.terminal, true);
    assert.equal(delegateLimit.retryCount, 2);
    assert.equal(delegateLimit.retryLimit, 2);
    assert.equal(delegateLimit.retryLimit, delegateLimit.retryLimit);
    assert.deepEqual(delegateLimit.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.equal(delegateCalls.stops, 1);
    assert.equal(delegateCalls.reroutes, 0);
    assert.equal(delegateCalls.responses, 0);

    const missingConfigSession = uniqueId('runtime-missing-config');
    trackedSessions.push(missingConfigSession);
    const noConfig = await service.submit(missingConfigSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-missing-config-1')
    }));
    assert.equal(noConfig.ok, false);
    assert.equal(noConfig.code, 'config-missing');
    assert.equal(noConfig.missing, 'retryLimit');
    assert.equal(noConfig.retryCount, 0);

    assert.equal(service.configure(missingConfigSession, { retryLimit: 1 }).ok, true);
    const noCallback = await service.submit(missingConfigSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-missing-config-2')
    }));
    assert.equal(noCallback.ok, false);
    assert.equal(noCallback.code, 'callbacks-missing');
    assert.equal(noCallback.missing, 'callbacks.rerouteSelection');
    assert.equal(noCallback.retryCount, 0);
    assert.equal(noCallback.retryLimit, 1);

    const noGenerateSession = uniqueId('runtime-no-generate');
    trackedSessions.push(noGenerateSession);
    const noGenerate = await service.submit(noGenerateSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-no-generate-1'),
      isFollowed: true,
      isCorrect: false,
      isComplete: true,
      missing: []
    }));
    assert.equal(noGenerate.ok, false);
    assert.equal(noGenerate.code, 'callbacks-missing');
    assert.equal(noGenerate.missing, 'callbacks.generateResponse');
    assert.equal(noGenerate.retryCount, 0);

    const invalidSession = uniqueId('runtime-invalid');
    trackedSessions.push(invalidSession);
    const badConfig = service.configure(invalidSession, { retryLimit: 0 });
    assert.equal(badConfig.ok, false);
    assert.equal(badConfig.code, 'invalid-config');
    assert.equal(badConfig.field, 'retryLimit');

    assert.equal(service.configure(invalidSession, { retryLimit: 1 }).ok, true);
    const badEvent = await service.submit(invalidSession, makeSyntheticEvent({
      eventId: uniqueId('runtime-invalid-1'),
      isFollowed: 'false'
    }));
    assert.equal(badEvent.ok, false);
    assert.equal(badEvent.code, 'invalid-event');
    assert.equal(badEvent.retryCount, 0);
  } finally {
    service.setActive(previousActive);
    for (const sessionId of trackedSessions) service.unregister(sessionId);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);
  assert.ok(typeof runTask === 'function', 'runTask is required');

  const service = ctx.reflect.get('selectiveRetryRuntimeController');
  assert.ok(service && typeof service.submit === 'function', 'selectiveRetryRuntimeController service is not available');

  const previousActive = service.isActive();
  const trackedSessions = [];

  try {
    assert.equal(service.setActive(true).ok, true);

    const turn = await runTask({
      prompt: 'Perform a brief synthetic runtime acceptance turn and confirm completion.',
      responses: ['Synthetic acceptance turn completed.']
    });
    assert.ok(turn && Array.isArray(turn.requests) && turn.requests.length >= 1, 'runTask did not produce any request');
    assert.ok(Array.isArray(turn.events), 'runTask did not produce events');

    const rerouteSession = uniqueId('integration-reroute');
    trackedSessions.push(rerouteSession);
    assert.equal(service.configure(rerouteSession, { retryLimit: 1 }).ok, true);
    const reroutes = [];
    const responses = [];
    assert.equal(service.register(rerouteSession, {
      rerouteSelection: (payload) => { reroutes.push(payload); },
      generateResponse: (payload) => { responses.push(payload); }
    }).ok, true);

    const firstEvent = makeSyntheticEvent({
      eventId: uniqueId('integration-evt-1'),
      isFollowed: false,
      isCorrect: true,
      isComplete: true,
      relatedTools: ['synthetic-tool-b']
    });
    const first = await service.submit(rerouteSession, firstEvent);
    assert.equal(first.ok, true, first.message);
    assert.equal(first.action, 'reroute-selection');
    assert.equal(first.acted, true);
    assert.equal(first.terminal, false);
    assert.equal(first.retryCount, 1);
    assert.deepEqual(first.retryScope, ['synthetic-tool-b']);
    assert.equal(reroutes.length, 1);
    assert.equal(responses.length, 0);
    assert.deepEqual(reroutes[0].retryScope, ['synthetic-tool-b']);

    const second = await service.submit(rerouteSession, makeSyntheticEvent({
      eventId: uniqueId('integration-evt-2'),
      isFollowed: false,
      isCorrect: true,
      isComplete: true
    }));
    assert.equal(second.ok, true, second.message);
    assert.equal(second.action, 'stop-retry-limit');
    assert.equal(second.acted, true);
    assert.equal(second.terminal, true);
    assert.equal(second.retryCount, 1);
    assert.equal(second.retryLimit, 1);
    assert.equal(reroutes.length, 1);
    assert.equal(responses.length, 0);

    const currentSession = uniqueId('integration-current');
    trackedSessions.push(currentSession);
    const currentResponses = [];
    assert.equal(service.register(currentSession, {
      generateResponse: (payload) => { currentResponses.push(payload); }
    }).ok, true);
    const currentEvent = makeSyntheticEvent({
      eventId: uniqueId('integration-evt-3'),
      isFollowed: true,
      isCorrect: false,
      isComplete: true,
      missing: []
    });
    const current = await service.submit(currentSession, currentEvent);
    assert.equal(current.ok, true, current.message);
    assert.equal(current.action, 'output-current-response');
    assert.equal(current.acted, true);
    assert.equal(current.terminal, true);
    assert.deepEqual(current.D, ['synthetic-tool-a', 'synthetic-tool-b']);
    assert.equal(currentResponses.length, 1);
    assert.equal(currentResponses[0].mode, 'current');
    assert.equal(currentResponses[0].noToolsNotice, 'No tools available to use, directly output the current response:\n');
    assert.deepEqual(currentResponses[0].D, currentEvent.D);
  } finally {
    service.setActive(previousActive);
    for (const sessionId of trackedSessions) service.unregister(sessionId);
  }
}

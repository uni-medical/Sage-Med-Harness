function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function releaseSubscription(handle) {
  try {
    if (typeof handle === 'function') {
      handle();
      return;
    }
    if (handle && typeof handle.dispose === 'function') {
      handle.dispose();
      return;
    }
    if (handle && typeof handle.unsubscribe === 'function') {
      handle.unsubscribe();
      return;
    }
  } catch (error) {}
}

function createAgentObserver(agent) {
  const cancelReasons = [];
  const hasCancel = !!agent && typeof agent.cancel === 'function';
  const originalCancel = hasCancel ? agent.cancel.bind(agent) : null;
  const observedAgent = new Proxy(agent, {
    get(target, property) {
      if (property === 'cancel') {
        return function observedCancel(reason) {
          cancelReasons.push(typeof reason === 'string' ? reason : null);
          if (originalCancel) return originalCancel(reason);
          return undefined;
        };
      }
      return target[property];
    }
  });
  return { observedAgent, cancelReasons, hasCancel };
}

function extractAgentSessionId(agent) {
  try {
    if (!agent || typeof agent !== 'object') return null;
    if (isNonEmptyString(agent.sessionId)) return agent.sessionId;
    if (agent.session && isNonEmptyString(agent.session.id)) return agent.session.id;
  } catch (error) {}
  return null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medexEpisodeStopControl');
  const sessionId = 'medex-runtime-' + globalThis.crypto.randomUUID();
  const token = globalThis.crypto.randomUUID();
  let created = null;
  let offReward = null;
  const rewardEvents = [];

  try {
    assert.ok(service, 'medexEpisodeStopControl service not registered');
    assert.equal(typeof service.registerEpisode, 'function', 'registerEpisode must be a function');
    assert.equal(typeof service.submitModelOutput, 'function', 'submitModelOutput must be a function');
    assert.equal(typeof service.getEpisodeState, 'function', 'getEpisodeState must be a function');
    assert.equal(typeof service.isAcceptingTurns, 'function', 'isAcceptingTurns must be a function');
    assert.equal(typeof service.clearEpisode, 'function', 'clearEpisode must be a function');
    assert.equal(service.getEpisodeState(sessionId), null, 'state must be absent before registration');
    assert.equal(service.isAcceptingTurns(sessionId), false, 'unknown session must not accept turns');

    created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'agent creation failed');
    const agent = created.agent;
    assert.equal(typeof agent.cancel, 'function', 'real host agent must expose cancel');

    const observer = createAgentObserver(agent);
    const observedAgent = observer.observedAgent;
    const cancelReasons = observer.cancelReasons;
    assert.equal(observer.hasCancel, true, 'agent cancel observation must be available');

    offReward = ctx.on('medexEpisodeStop/rewardTriggered', (payload) => {
      rewardEvents.push(payload);
    });

    const emptySession = service.registerEpisode({
      sessionId: '',
      agent: observedAgent,
      rewardCallback: () => {}
    });
    assert.equal(emptySession.ok, false, 'empty sessionId must be rejected');

    const missingReward = service.registerEpisode({ sessionId, agent: observedAgent });
    assert.equal(missingReward.ok, false, 'missing rewardCallback must be rejected');
    assert.ok(isNonEmptyString(missingReward.reason), 'invalid registration must provide a reason');
    assert.equal(service.getEpisodeState(sessionId), null, 'invalid registration must not create state');

    const missingCancel = service.registerEpisode({
      sessionId,
      agent: {},
      rewardCallback: () => {}
    });
    assert.equal(missingCancel.ok, false, 'agent without cancel must be rejected');
    assert.equal(service.getEpisodeState(sessionId), null, 'rejected agent must not create state');

    let rewardCount = 0;
    const rewardPayloads = [];
    const registration = service.registerEpisode({
      sessionId,
      agent: observedAgent,
      rewardCallback: (payload) => {
        rewardCount += 1;
        rewardPayloads.push(payload);
      }
    });
    assert.equal(registration.ok, true, registration.reason);
    assert.ok(isNonEmptyString(registration.episodeId), 'episodeId must be a non-empty string');
    assert.equal(service.isAcceptingTurns(sessionId), true, 'registered episode must accept turns');

    const registeredState = service.getEpisodeState(sessionId);
    assert.ok(registeredState, 'registered state must exist');
    assert.equal(registeredState.sessionId, sessionId, 'state sessionId mismatch');
    assert.equal(registeredState.episodeId, registration.episodeId, 'state episodeId mismatch');
    assert.equal(registeredState.status, 'active', 'registered episode must be active');
    assert.equal(registeredState.rewardTriggered, false, 'registered episode must not have triggered reward');

    const eventsBeforeNegative = rewardEvents.length;
    const negative = await service.submitModelOutput(sessionId, '请描述疼痛从什么时候开始。');
    assert.equal(negative.triggered, false, 'ordinary question must not trigger termination');
    assert.equal(service.isAcceptingTurns(sessionId), true, 'episode must remain active without marker');
    assert.equal(rewardCount, 0, 'negative output must not call reward callback');
    assert.equal(cancelReasons.length, 0, 'negative output must not call agent.cancel');
    assert.equal(rewardEvents.length, eventsBeforeNegative, 'negative output must not emit reward event');

    const middleMarker = await service.submitModelOutput(sessionId, '[DIAGNOSIS: 胃炎] 我仍需确认其他症状。');
    assert.equal(middleMarker.triggered, false, 'non-terminal marker must not trigger termination');
    assert.equal(service.isAcceptingTurns(sessionId), true, 'episode must remain active after non-terminal marker');
    assert.equal(rewardCount, 0, 'non-terminal marker must not call reward callback');
    assert.equal(cancelReasons.length, 0, 'non-terminal marker must not call agent.cancel');
    assert.equal(rewardEvents.length, eventsBeforeNegative, 'non-terminal marker must not emit reward event');

    const diagnosis = '独立验收诊断-' + token;
    const expectedMarker = '[DIAGNOSIS: ' + diagnosis + ']';
    const eventsBeforePositive = rewardEvents.length;
    const positiveText = '综合现有信息，给出最终诊断 ' + expectedMarker + ' \n';
    const positive = await service.submitModelOutput(sessionId, positiveText);

    assert.equal(positive.triggered, true, 'terminal marker must trigger termination');
    assert.equal(positive.status, 'terminated', 'episode must be terminated');
    assert.equal(positive.diagnosis, diagnosis, 'extracted diagnosis mismatch');
    assert.equal(positive.terminalText, expectedMarker, 'extracted terminal marker mismatch');
    assert.equal(rewardCount, 1, 'reward callback must be called exactly once');
    assert.equal(rewardPayloads.length, 1, 'reward payload must be recorded once');
    assert.equal(cancelReasons.length, 1, 'agent.cancel must be called exactly once');
    assert.equal(service.isAcceptingTurns(sessionId), false, 'terminated episode must stop accepting turns');

    const finalState = service.getEpisodeState(sessionId);
    assert.ok(finalState, 'terminated state must exist');
    assert.equal(finalState.status, 'terminated', 'stored state must be terminated');
    assert.equal(finalState.terminalDiagnosis, diagnosis, 'stored diagnosis mismatch');
    assert.equal(finalState.terminalText, expectedMarker, 'stored terminal text mismatch');
    assert.equal(finalState.rewardTriggered, true, 'stored reward trigger must be true');

    const payload = rewardPayloads[0];
    assert.ok(payload, 'reward payload missing');
    assert.equal(payload.sessionId, sessionId, 'reward payload sessionId mismatch');
    assert.equal(payload.episodeId, registration.episodeId, 'reward payload episodeId mismatch');
    assert.equal(payload.diagnosis, diagnosis, 'reward payload diagnosis mismatch');
    assert.equal(payload.terminalText, expectedMarker, 'reward payload terminalText mismatch');

    assert.equal(rewardEvents.length, eventsBeforePositive + 1, 'exactly one reward event must be emitted');
    const emitted = rewardEvents[eventsBeforePositive];
    assert.ok(emitted, 'emitted reward event missing');
    assert.equal(emitted.sessionId, sessionId, 'event sessionId mismatch');
    assert.equal(emitted.episodeId, registration.episodeId, 'event episodeId mismatch');
    assert.equal(emitted.diagnosis, diagnosis, 'event diagnosis mismatch');
    assert.equal(emitted.terminalText, expectedMarker, 'event terminalText mismatch');

    const duplicate = await service.submitModelOutput(sessionId, positiveText);
    assert.equal(duplicate.triggered, false, 'duplicate marker must not trigger again');
    assert.equal(rewardCount, 1, 'duplicate marker must not call reward callback again');
    assert.equal(cancelReasons.length, 1, 'duplicate marker must not call agent.cancel again');
    assert.equal(rewardEvents.length, eventsBeforePositive + 1, 'duplicate marker must not emit another event');
    assert.equal(service.isAcceptingTurns(sessionId), false, 'episode must remain closed after duplicate');

    service.clearEpisode(sessionId);
    assert.equal(service.getEpisodeState(sessionId), null, 'clearEpisode must remove stored state');
    assert.equal(service.isAcceptingTurns(sessionId), false, 'cleared episode must not accept turns');
  } finally {
    releaseSubscription(offReward);
    try {
      if (service && typeof service.clearEpisode === 'function') {
        service.clearEpisode(sessionId);
      }
    } catch (error) {}
    if (created && typeof created.dispose === 'function') {
      try {
        await created.dispose();
      } catch (error) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const service = ctx.reflect.get('medexEpisodeStopControl');
  assert.ok(service, 'medexEpisodeStopControl service not registered');

  const token = globalThis.crypto.randomUUID();
  const rewardEvents = [];
  let offReward = null;
  let offSession = null;
  let pending = null;
  let negativeRun = null;
  let negativeSnapshot = null;
  let positiveRun = null;
  let positiveSnapshot = null;

  const registerForRun = (run, sessionId) => {
    run.sessionId = sessionId;
    const registration = service.registerEpisode({
      sessionId,
      agent: run.observedAgent,
      rewardCallback: (payload) => {
        run.rewardCount += 1;
        run.rewardPayloads.push(payload);
      }
    });
    run.registration = registration;
    run.registered = !!(registration && registration.ok);
    return registration;
  };

  const snapshotRun = (run) => {
    const sessionId = run.sessionId;
    return {
      sessionId,
      registered: run.registered,
      registration: run.registration,
      hasCancel: run.hasCancel,
      rewardCount: run.rewardCount,
      rewardPayloads: run.rewardPayloads.slice(),
      cancelReasons: run.cancelReasons.slice(),
      listenerError: run.listenerError,
      accepting: isNonEmptyString(sessionId) ? service.isAcceptingTurns(sessionId) : null,
      state: isNonEmptyString(sessionId) ? service.getEpisodeState(sessionId) : null
    };
  };

  const beginRun = (kind, agent) => {
    const observer = createAgentObserver(agent);
    const run = {
      kind,
      agent,
      observedAgent: observer.observedAgent,
      hasCancel: observer.hasCancel,
      cancelReasons: observer.cancelReasons,
      rewardCount: 0,
      rewardPayloads: [],
      sessionId: null,
      registered: false,
      registration: null,
      listenerError: null
    };
    pending = run;
    const sessionIdFromAgent = extractAgentSessionId(agent);
    if (isNonEmptyString(sessionIdFromAgent)) {
      try {
        registerForRun(run, sessionIdFromAgent);
      } catch (error) {
        run.listenerError = String(error?.message ?? error);
      }
    }
    return run;
  };

  try {
    offReward = ctx.on('medexEpisodeStop/rewardTriggered', (payload) => {
      rewardEvents.push(payload);
    });
    offSession = ctx.on('session/event', async (session, event) => {
      try {
        if (!pending) return;
        const sessionId = session && session.id;
        if (!isNonEmptyString(sessionId)) return;
        if (!pending.sessionId) {
          registerForRun(pending, sessionId);
          return;
        }
        if (pending.sessionId === sessionId && !pending.registered) {
          registerForRun(pending, sessionId);
        }
      } catch (error) {
        if (pending) pending.listenerError = String(error?.message ?? error);
      }
    }, { global: true });

    const eventsBeforeNegative = rewardEvents.length;
    const negativeResult = await runTask({
      prompt: '请完成一次不含最终诊断结束标记的问诊回合，验收令牌 ' + token,
      responses: ['请告诉我症状持续了多长时间。'],
      before(agent) {
        negativeRun = beginRun('negative', agent);
      },
      after(agent, result) {
        const run = pending;
        if (run) {
          negativeSnapshot = snapshotRun(run);
        }
        pending = null;
      }
    });

    assert.ok(negativeResult && Array.isArray(negativeResult.requests), 'runTask must return requests');
    assert.ok(negativeResult.requests.length >= 1, 'expected at least one model request in negative run');
    assert.ok(negativeSnapshot, 'negative snapshot missing');
    assert.equal(negativeSnapshot.registered, true, negativeSnapshot.listenerError || 'episode not registered for negative session');
    assert.ok(negativeSnapshot.registration && negativeSnapshot.registration.ok === true, negativeSnapshot.registration?.reason || 'negative episode registration failed');
    assert.ok(isNonEmptyString(negativeSnapshot.sessionId), 'negative session id missing');
    assert.equal(negativeSnapshot.hasCancel, true, 'host agent must expose cancel');
    assert.equal(negativeSnapshot.rewardCount, 0, 'negative run must not trigger reward');
    assert.equal(negativeSnapshot.cancelReasons.length, 0, 'negative run must not call agent.cancel');
    assert.equal(negativeSnapshot.accepting, true, 'negative episode must remain accepting turns');
    assert.ok(negativeSnapshot.state, 'negative episode state missing');
    assert.equal(negativeSnapshot.state.status, 'active', 'negative episode must remain active');
    assert.equal(rewardEvents.length, eventsBeforeNegative, 'negative run must not emit reward event');

    service.clearEpisode(negativeSnapshot.sessionId);
    assert.equal(service.getEpisodeState(negativeSnapshot.sessionId), null, 'clearEpisode must remove negative state');

    const diagnosis = '独立集成验收诊断-' + token;
    const expectedMarker = '[DIAGNOSIS: ' + diagnosis + ']';
    const positiveOutput = '问诊信息充分，最终诊断如下 ' + expectedMarker;
    const eventsBeforePositive = rewardEvents.length;
    const positiveResult = await runTask({
      prompt: '请完成问诊并只在末尾输出最终诊断结束标记，验收令牌 ' + token,
      responses: [positiveOutput],
      before(agent) {
        positiveRun = beginRun('positive', agent);
      },
      after(agent, result) {
        const run = pending;
        if (run) {
          positiveSnapshot = snapshotRun(run);
        }
        pending = null;
      }
    });

    assert.ok(positiveResult && Array.isArray(positiveResult.requests), 'runTask must return requests');
    assert.ok(positiveResult.requests.length >= 1, 'expected at least one model request in positive run');
    assert.ok(positiveSnapshot, 'positive snapshot missing');
    assert.equal(positiveSnapshot.registered, true, positiveSnapshot.listenerError || 'episode not registered for positive session');
    assert.ok(positiveSnapshot.registration && positiveSnapshot.registration.ok === true, positiveSnapshot.registration?.reason || 'positive episode registration failed');
    assert.ok(isNonEmptyString(positiveSnapshot.sessionId), 'positive session id missing');
    assert.equal(positiveSnapshot.hasCancel, true, 'host agent must expose cancel');
    assert.equal(positiveSnapshot.rewardCount, 1, 'positive run must trigger reward exactly once');
    assert.equal(positiveSnapshot.rewardPayloads.length, 1, 'positive run must record one reward payload');
    assert.equal(positiveSnapshot.cancelReasons.length, 1, 'positive run must call agent.cancel exactly once');
    assert.equal(positiveSnapshot.accepting, false, 'positive episode must stop accepting turns');
    assert.ok(positiveSnapshot.state, 'positive episode state missing');
    assert.equal(positiveSnapshot.state.status, 'terminated', 'positive episode must be terminated');
    assert.equal(positiveSnapshot.state.terminalDiagnosis, diagnosis, 'positive diagnosis mismatch');
    assert.equal(positiveSnapshot.state.terminalText, expectedMarker, 'positive terminal text mismatch');
    assert.equal(positiveSnapshot.state.rewardTriggered, true, 'positive reward trigger must be recorded');

    const payload = positiveSnapshot.rewardPayloads[0];
    assert.ok(payload, 'positive reward payload missing');
    assert.equal(payload.sessionId, positiveSnapshot.sessionId, 'positive payload sessionId mismatch');
    assert.equal(payload.episodeId, positiveSnapshot.registration.episodeId, 'positive payload episodeId mismatch');
    assert.equal(payload.diagnosis, diagnosis, 'positive payload diagnosis mismatch');
    assert.equal(payload.terminalText, expectedMarker, 'positive payload terminalText mismatch');

    assert.equal(rewardEvents.length, eventsBeforePositive + 1, 'positive run must emit exactly one reward event');
    const emitted = rewardEvents[eventsBeforePositive];
    assert.ok(emitted, 'positive reward event missing');
    assert.equal(emitted.sessionId, positiveSnapshot.sessionId, 'emitted event sessionId mismatch');
    assert.equal(emitted.episodeId, positiveSnapshot.registration.episodeId, 'emitted event episodeId mismatch');
    assert.equal(emitted.diagnosis, diagnosis, 'emitted event diagnosis mismatch');
    assert.equal(emitted.terminalText, expectedMarker, 'emitted event terminalText mismatch');

    const duplicate = await service.submitModelOutput(positiveSnapshot.sessionId, positiveOutput);
    assert.equal(duplicate.triggered, false, 'duplicate marker must not trigger again');
    assert.equal(duplicate.status, 'terminated', 'terminated episode must remain terminated');
    assert.ok(positiveRun, 'positive run reference missing');
    assert.equal(positiveRun.rewardCount, 1, 'duplicate marker must not call reward callback again');
    assert.equal(positiveRun.cancelReasons.length, 1, 'duplicate marker must not call agent.cancel again');
    assert.equal(rewardEvents.length, eventsBeforePositive + 1, 'duplicate marker must not emit another event');
  } finally {
    releaseSubscription(offSession);
    releaseSubscription(offReward);
    const sessionIds = [];
    if (negativeSnapshot && isNonEmptyString(negativeSnapshot.sessionId)) sessionIds.push(negativeSnapshot.sessionId);
    if (positiveSnapshot && isNonEmptyString(positiveSnapshot.sessionId)) sessionIds.push(positiveSnapshot.sessionId);
    if (negativeRun && isNonEmptyString(negativeRun.sessionId)) sessionIds.push(negativeRun.sessionId);
    if (positiveRun && isNonEmptyString(positiveRun.sessionId)) sessionIds.push(positiveRun.sessionId);
    if (pending && isNonEmptyString(pending.sessionId)) sessionIds.push(pending.sessionId);
    for (const id of sessionIds) {
      try {
        service.clearEpisode(id);
      } catch (error) {}
    }
    pending = null;
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('reasoningStepLimitStop');
  assert.ok(service, 'reasoningStepLimitStop service must be provided');
  assert.ok(typeof service.configureRun === 'function', 'configureRun must be a function');
  assert.ok(typeof service.recordStep === 'function', 'recordStep must be a function');
  assert.ok(typeof service.getRun === 'function', 'getRun must be a function');
  assert.ok(typeof service.clearRun === 'function', 'clearRun must be a function');

  const suffix = globalThis.crypto.randomUUID();
  const positiveId = 'rc-positive-' + suffix;
  const noAnswerId = 'rc-no-answer-' + suffix;
  const disabledId = 'rc-disabled-' + suffix;
  const boundaryId = 'rc-boundary-' + suffix;
  const missingId = 'rc-missing-' + suffix;
  const finalAnswer = 'synthetic-final-answer-' + suffix;
  const laterAnswer = 'must-not-replace-' + suffix;
  const continuedAnswer = 'continued-after-limit-' + suffix;

  try {
    const configured = service.configureRun(positiveId, { maxSteps: 3, isEnabled: true });
    assert.equal(configured.count, 0);
    assert.equal(configured.maxSteps, 3);
    assert.equal(configured.isEnabled, true);
    assert.equal(configured.status, 'running');

    const first = service.recordStep(positiveId, { hasAnswer: false });
    assert.equal(first.count, 1);
    assert.equal(first.decision.stop, false);
    assert.equal(first.decision.allowed, true);
    assert.equal(first.status, 'running');

    const second = service.recordStep(positiveId, { hasAnswer: false });
    assert.equal(second.count, 2);
    assert.equal(second.decision.stop, false);
    assert.equal(second.decision.allowed, true);

    const third = service.recordStep(positiveId, { hasAnswer: true, answer: finalAnswer });
    assert.equal(third.count, 3);
    assert.equal(third.decision.stop, true);
    assert.equal(third.decision.allowed, false);
    assert.equal(third.decision.reason, 'limit-with-answer');
    assert.equal(third.stopped, true);
    assert.equal(third.status, 'stopped-with-answer');
    assert.equal(third.answer, finalAnswer);

    const blocked = service.recordStep(positiveId, { hasAnswer: true, answer: laterAnswer });
    assert.equal(blocked.count, 3);
    assert.equal(blocked.decision.stop, true);
    assert.equal(blocked.decision.allowed, false);
    assert.equal(blocked.decision.reason, 'already-stopped');
    assert.equal(blocked.answer, finalAnswer);

    const stoppedRun = service.getRun(positiveId);
    assert.equal(stoppedRun.stopped, true);
    assert.equal(stoppedRun.status, 'stopped-with-answer');
    assert.equal(stoppedRun.answer, finalAnswer);

    service.configureRun(noAnswerId, { maxSteps: 1, isEnabled: true });
    const noAnswerStep = service.recordStep(noAnswerId, { hasAnswer: false });
    assert.equal(noAnswerStep.count, 1);
    assert.equal(noAnswerStep.decision.stop, true);
    assert.equal(noAnswerStep.decision.allowed, false);
    assert.equal(noAnswerStep.decision.reason, 'limit-without-answer');
    assert.equal(noAnswerStep.stopped, true);
    assert.equal(noAnswerStep.status, 'no-answer');
    assert.equal(noAnswerStep.answer, null);
    const noAnswerRun = service.getRun(noAnswerId);
    assert.equal(noAnswerRun.status, 'no-answer');
    assert.equal(noAnswerRun.stopped, true);

    service.configureRun(disabledId, { maxSteps: 2, isEnabled: false });
    const disabledFirst = service.recordStep(disabledId, { hasAnswer: false });
    const disabledSecond = service.recordStep(disabledId, { hasAnswer: false });
    assert.equal(disabledSecond.count, 2);
    assert.equal(disabledSecond.decision.stop, false);
    assert.equal(disabledSecond.decision.allowed, true);
    assert.equal(disabledSecond.decision.reason, 'disabled');
    assert.equal(disabledSecond.stopped, false);
    assert.equal(disabledSecond.status, 'running');
    const disabledThird = service.recordStep(disabledId, { hasAnswer: true, answer: continuedAnswer });
    assert.equal(disabledThird.count, 3);
    assert.equal(disabledThird.decision.stop, false);
    assert.equal(disabledThird.decision.allowed, true);
    assert.equal(disabledThird.stopped, false);
    assert.equal(disabledThird.status, 'running');
    assert.equal(disabledThird.answer, continuedAnswer);
    assert.equal(disabledFirst.count, 1);

    const boundary = service.configureRun(boundaryId, { maxSteps: 20, isEnabled: true });
    assert.equal(boundary.maxSteps, 20);
    assert.equal(boundary.status, 'running');

    let zeroRejected = false;
    try {
      service.configureRun(boundaryId, { maxSteps: 0, isEnabled: true });
    } catch (error) {
      zeroRejected = true;
    }
    assert.ok(zeroRejected, 'maxSteps 0 must be rejected');

    let twentyOneRejected = false;
    try {
      service.configureRun(boundaryId, { maxSteps: 21, isEnabled: true });
    } catch (error) {
      twentyOneRejected = true;
    }
    assert.ok(twentyOneRejected, 'maxSteps 21 must be rejected');

    const boundaryAfterReject = service.getRun(boundaryId);
    assert.equal(boundaryAfterReject.maxSteps, 20);
    assert.equal(boundaryAfterReject.status, 'running');

    service.configureRun(missingId, { isEnabled: true });
    const missingState = service.getRun(missingId);
    assert.equal(missingState.status, 'missing-config');
    assert.equal(missingState.missingConfig, 'maxReasoningSteps');
    assert.equal(missingState.maxSteps, null);
    const missingStep = service.recordStep(missingId, { hasAnswer: false });
    assert.equal(missingStep.count, 1);
    assert.equal(missingStep.decision.stop, false);
    assert.equal(missingStep.status, 'missing-config');
    assert.equal(missingStep.missingConfig, 'maxReasoningSteps');
  } finally {
    for (const id of [positiveId, noAnswerId, disabledId, boundaryId, missingId]) {
      try {
        service.clearRun(id);
      } catch (error) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('reasoningStepLimitStop');
  assert.ok(service, 'reasoningStepLimitStop service must be provided');
  assert.ok(typeof runTask === 'function', 'runTask must be provided');

  const suffix = globalThis.crypto.randomUUID();
  const runIds = [];
  let agentSessionId = null;
  let standaloneAgentId = null;

  function rememberId(id) {
    if (typeof id === 'string' && id.length > 0 && !runIds.includes(id)) {
      runIds.push(id);
    }
  }

  function configureForAgent(agent) {
    const sessionId = agent?.session?.id;
    const agentId = agent?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      rememberId(sessionId);
      service.configureRun(sessionId, { maxSteps: 20, isEnabled: true });
    }
    if (typeof agentId === 'string' && agentId.length > 0) {
      rememberId(agentId);
      service.configureRun(agentId, { maxSteps: 20, isEnabled: true });
    }
  }

  try {
    const result = await runTask({
      prompt: 'Complete the synthetic reasoning loop check and reply with a brief confirmation. ' + suffix,
      responses: ['Synthetic reasoning loop check complete. ' + suffix],
      before(agent) {
        if (agent) {
          if (typeof agent?.session?.id === 'string' && agent.session.id.length > 0) {
            agentSessionId = agent.session.id;
          }
          if (typeof agent?.id === 'string' && agent.id.length > 0) {
            standaloneAgentId = agent.id;
          }
          configureForAgent(agent);
        }
      },
      after(agent) {
        if (agent) {
          if (typeof agent?.session?.id === 'string' && agent.session.id.length > 0) {
            agentSessionId = agent.session.id;
          }
          if (typeof agent?.id === 'string' && agent.id.length > 0) {
            standaloneAgentId = agent.id;
          }
        }
      }
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
    assert.ok(result.requests.length >= 1, 'real turn must issue at least one request');

    const eventIds = [];
    if (Array.isArray(result.events)) {
      for (const event of result.events) {
        const candidates = [
          event?.sessionId,
          event?.data?.sessionId,
          event?.session?.id,
          event?.agent?.session?.id,
          event?.data?.agent?.session?.id
        ];
        for (const id of candidates) {
          if (typeof id === 'string' && id.length > 0 && !eventIds.includes(id)) {
            eventIds.push(id);
            rememberId(id);
          }
        }
      }
    }

    for (const id of eventIds) {
      const existing = service.getRun(id);
      if (existing && existing.count >= 1 && existing.maxSteps !== 20) {
        service.configureRun(id, { maxSteps: 20, isEnabled: true });
      }
    }

    const candidateIds = [agentSessionId, standaloneAgentId, ...eventIds];
    let observedState = null;
    for (const id of candidateIds) {
      if (typeof id !== 'string' || id.length === 0) continue;
      const state = service.getRun(id);
      if (state && state.count >= 1 && state.maxSteps === 20) {
        observedState = state;
        break;
      }
    }

    assert.ok(observedState, 'plugin must observe at least one reasoning step in the real turn');
    assert.equal(observedState.isEnabled, true);
    assert.equal(observedState.maxSteps, 20);
    assert.equal(observedState.status, 'running');
    assert.equal(observedState.stopped, false);
  } finally {
    for (const id of runIds) {
      try {
        service.clearRun(id);
      } catch (error) {}
    }
  }
}

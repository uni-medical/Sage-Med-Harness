export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const serviceName = 'terminateRunOnStepCompletion';
  const service = ctx.reflect.get(serviceName);
  assert.ok(service, 'terminateRunOnStepCompletion service is not registered');
  assert.equal(typeof service.startRun, 'function', 'startRun is not exposed');
  assert.equal(typeof service.completeStep, 'function', 'completeStep is not exposed');
  assert.equal(typeof service.readRunState, 'function', 'readRunState is not exposed');
  assert.equal(typeof service.isNavigationBlocked, 'function', 'isNavigationBlocked is not exposed');
  assert.equal(typeof service.clearRun, 'function', 'clearRun is not exposed');

  const suffix = globalThis.crypto.randomUUID();
  const sessionEnabled = 'runtime-enabled-' + suffix;
  const sessionDisabled = 'runtime-disabled-' + suffix;
  const stepA = 'step-a-' + suffix;
  const stepB = 'step-b-' + suffix;
  const requiredSteps = [stepA, stepB];
  const createdAgents = [];
  let enabledCancelCalls = 0;
  let enabledCancelSpyActive = false;
  let disabledCancelCalls = 0;
  let disabledCancelSpyActive = false;

  try {
    const enabled = await ctx.agents.create({ sessionId: sessionEnabled });
    createdAgents.push(enabled);
    const enabledAgent = enabled && enabled.agent;
    assert.ok(enabledAgent, 'host did not create an agent');
    assert.equal(typeof enabledAgent.cancel, 'function', 'session-bound agent must expose cancel()');
    try {
      const originalCancel = enabledAgent.cancel;
      enabledAgent.cancel = function (...args) {
        enabledCancelCalls += 1;
        return originalCancel.apply(this, args);
      };
      enabledCancelSpyActive = enabledAgent.cancel !== originalCancel;
    } catch (error) {
      enabledCancelSpyActive = false;
    }

    assert.throws(() => service.startRun(sessionEnabled, []), TypeError);
    assert.throws(() => service.startRun(sessionEnabled, [stepA, stepA]), TypeError);
    assert.throws(() => service.startRun(sessionEnabled, [stepA, '']), TypeError);
    assert.equal(service.readRunState(sessionEnabled), null, 'invalid step lists must not create a run');
    assert.equal(service.isNavigationBlocked(sessionEnabled), false, 'invalid step lists must not block navigation');

    service.startRun(sessionEnabled, requiredSteps);
    let started = null;
    for (let i = 0; i < 32; i += 1) {
      started = service.readRunState(sessionEnabled);
      if (started && started.agentAttached) break;
      await Promise.resolve();
    }
    assert.ok(started, 'run state was not created');
    assert.equal(started.agentAttached, true, 'real host agent was not bound to the run');
    assert.deepEqual(started.requiredSteps, requiredSteps);
    assert.deepEqual(started.completedSteps, []);
    assert.equal(started.terminated, false);
    assert.equal(started.navigationBlocked, false);
    assert.equal(started.cancellationRequested, false);
    assert.equal(service.isNavigationBlocked(sessionEnabled), false);
    if (enabledCancelSpyActive) {
      assert.equal(enabledCancelCalls, 0);
    }

    const partial = service.completeStep(sessionEnabled, stepB);
    assert.deepEqual(partial.completedSteps, [stepB]);
    assert.equal(partial.terminated, false, 'partial completion must not terminate the run');
    assert.equal(partial.navigationBlocked, false, 'partial completion must not block navigation');
    assert.equal(partial.cancellationRequested, false);
    assert.equal(service.isNavigationBlocked(sessionEnabled), false);
    if (enabledCancelSpyActive) {
      assert.equal(enabledCancelCalls, 0);
    }

    const duplicate = service.completeStep(sessionEnabled, stepB);
    assert.deepEqual(duplicate.completedSteps, [stepB]);
    assert.equal(duplicate.terminated, false, 'duplicate completion must not terminate the run');
    assert.equal(duplicate.navigationBlocked, false);
    assert.equal(duplicate.navigationBlocked, false);
    if (enabledCancelSpyActive) {
      assert.equal(enabledCancelCalls, 0);
    }

    assert.throws(() => service.completeStep(sessionEnabled, 'unprescribed-' + suffix), TypeError);
    const afterRejected = service.readRunState(sessionEnabled);
    assert.ok(afterRejected);
    assert.equal(afterRejected.terminated, false);
    assert.deepEqual(afterRejected.completedSteps, [stepB]);
    assert.equal(service.isNavigationBlocked(sessionEnabled), false);

    const completed = service.completeStep(sessionEnabled, stepA);
    assert.equal(completed.terminated, true, 'all prescribed steps completed must terminate the run');
    assert.equal(completed.navigationBlocked, true, 'terminated run must block navigation');
    assert.equal(completed.cancellationRequested, true, 'terminated run must request agent cancellation');
    assert.equal(service.isNavigationBlocked(sessionEnabled), true);
    assert.ok(completed.completedSteps.includes(stepA));
    assert.ok(completed.completedSteps.includes(stepB));
    assert.equal(completed.completedSteps.length, 2);
    if (enabledCancelSpyActive) {
      assert.equal(enabledCancelCalls, 1, 'agent.cancel() must be called exactly once when the final step completes');
    }

    const repeatedAfterTermination = service.completeStep(sessionEnabled, stepA);
    assert.equal(repeatedAfterTermination.terminated, true);
    assert.equal(repeatedAfterTermination.navigationBlocked, true);
    assert.equal(repeatedAfterTermination.cancellationRequested, true);
    if (enabledCancelSpyActive) {
      assert.equal(enabledCancelCalls, 1, 'already terminated run must not cancel again on duplicate completion');
    }

    const disabled = await ctx.agents.create({ sessionId: sessionDisabled });
    createdAgents.push(disabled);
    const disabledAgent = disabled && disabled.agent;
    assert.ok(disabledAgent, 'host did not create the control agent');
    assert.equal(typeof disabledAgent.cancel, 'function');
    try {
      const originalCancel = disabledAgent.cancel;
      disabledAgent.cancel = function (...args) {
        disabledCancelCalls += 1;
        return originalCancel.apply(this, args);
      };
      disabledCancelSpyActive = disabledAgent.cancel !== originalCancel;
    } catch (error) {
      disabledCancelSpyActive = false;
    }

    service.startRun(sessionDisabled, requiredSteps);
    let disabledState = null;
    for (let i = 0; i < 32; i += 1) {
      disabledState = service.readRunState(sessionDisabled);
      if (disabledState && disabledState.agentAttached) break;
      await Promise.resolve();
    }
    assert.ok(disabledState);
    assert.equal(disabledState.agentAttached, true, 'real control agent was not bound');
    const disabledPartial = service.completeStep(sessionDisabled, stepA);
    assert.equal(disabledPartial.terminated, false);
    assert.equal(disabledPartial.navigationBlocked, false);
    assert.deepEqual(disabledPartial.completedSteps, [stepA]);

    service.clearRun(sessionDisabled);
    assert.equal(service.readRunState(sessionDisabled), null, 'clearRun must remove the run state');
    assert.equal(service.isNavigationBlocked(sessionDisabled), false, 'cleared run must not block navigation');
    assert.throws(() => service.completeStep(sessionDisabled, stepB), Error);
    assert.equal(service.readRunState(sessionDisabled), null);
    assert.equal(service.isNavigationBlocked(sessionDisabled), false);
    if (disabledCancelSpyActive) {
      assert.equal(disabledCancelCalls, 0, 'cleared or unconfigured run must not cancel its agent');
    }
    assert.equal(service.isNavigationBlocked(sessionEnabled), true, 'clearing one run must not affect another terminated run');
  } finally {
    if (service) {
      service.clearRun(sessionEnabled);
      service.clearRun(sessionDisabled);
    }
    for (const created of createdAgents) {
      if (created && typeof created.dispose === 'function') {
        await created.dispose();
      }
    }
  }
}

function sessionIdOfAgent(agent) {
  if (!agent || typeof agent !== 'object') return null;
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
  if (agent.session && typeof agent.session === 'object' && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
    return agent.session.id;
  }
  return null;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.equal(typeof runTask, 'function');
  const service = ctx.reflect.get('terminateRunOnStepCompletion');
  assert.ok(service, 'terminateRunOnStepCompletion service is not registered');

  const suffix = globalThis.crypto.randomUUID();
  const stepA = 'integration-step-a-' + suffix;
  const stepB = 'integration-step-b-' + suffix;
  const requiredSteps = [stepA, stepB];
  let sessionId = null;
  let beforeRan = false;
  let afterRan = false;
  let preFinalSnapshot = null;
  let finalSnapshot = null;
  let cancelCallCount = 0;
  let cancelSpyActive = false;

  function installCancelSpy(agent) {
    if (!agent || typeof agent.cancel !== 'function') return;
    const originalCancel = agent.cancel;
    try {
      agent.cancel = function (...args) {
        cancelCallCount += 1;
        return originalCancel.apply(this, args);
      };
    } catch (error) {
      cancelSpyActive = false;
      return;
    }
    cancelSpyActive = agent.cancel !== originalCancel;
  }

  try {
    const result = await runTask({
      prompt: 'Run one inspection turn and reply with a short acknowledgement.',
      responses: ['Inspection turn acknowledged.'],
      before(agent) {
        beforeRan = true;
        sessionId = sessionIdOfAgent(agent);
        if (!sessionId) return;
        installCancelSpy(agent);
        service.startRun(sessionId, requiredSteps);
        service.completeStep(sessionId, stepA);
      },
      after(agent) {
        afterRan = true;
        if (!sessionId) sessionId = sessionIdOfAgent(agent);
        if (!sessionId) return;
        preFinalSnapshot = service.readRunState(sessionId);
        finalSnapshot = service.completeStep(sessionId, stepB);
      },
    });

    assert.equal(beforeRan, true, 'runTask did not invoke before(agent)');
    assert.equal(afterRan, true, 'runTask did not invoke after(agent)');
    assert.ok(sessionId, 'runTask agent did not expose a session id');
    assert.ok(result && Array.isArray(result.requests), 'runTask did not return requests');
    assert.ok(result.requests.length >= 1, 'the real agent turn did not produce a request');

    assert.ok(preFinalSnapshot, 'run state was not readable before the final step');
    assert.equal(preFinalSnapshot.terminated, false, 'partial step completion must not terminate the run during a real turn');
    assert.equal(preFinalSnapshot.navigationBlocked, false, 'partial step completion must not block navigation during a real turn');
    assert.equal(preFinalSnapshot.cancellationRequested, false, 'partial step completion must not cancel the real agent');
    assert.deepEqual(preFinalSnapshot.completedSteps, [stepA]);

    assert.ok(finalSnapshot, 'final completion did not return run state');
    assert.equal(finalSnapshot.terminated, true, 'all prescribed steps completed must terminate the run');
    assert.equal(finalSnapshot.navigationBlocked, true, 'terminated run must block navigation');

    let attached = null;
    for (let i = 0; i < 32; i += 1) {
      attached = service.readRunState(sessionId);
      if (attached && attached.agentAttached) break;
      await Promise.resolve();
    }
    assert.ok(attached, 'run state disappeared after termination');
    assert.equal(attached.agentAttached, true, 'real host agent was not bound to the run');
    assert.equal(attached.terminated, true);
    assert.equal(attached.cancellationRequested, true, 'terminating the run did not request cancellation of the real agent');
    assert.equal(service.isNavigationBlocked(sessionId), true);
    if (cancelSpyActive) {
      assert.equal(cancelCallCount, 1, 'agent.cancel() must be invoked exactly once for the completed run');
    }
  } finally {
    if (service && sessionId) {
      service.clearRun(sessionId);
    }
  }
}

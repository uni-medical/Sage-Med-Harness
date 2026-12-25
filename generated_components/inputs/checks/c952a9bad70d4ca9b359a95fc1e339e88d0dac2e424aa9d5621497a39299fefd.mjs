const gatingServiceName = 'medStopOnFinalAnswerOrTmaxGate';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function pickSessionId(agent, fallback) {
  const candidates = [
    agent?.session?.id,
    agent?.sessionId,
    agent?.id,
    fallback,
  ];
  for (const candidate of candidates) {
    if (isNonEmptyString(candidate)) return candidate;
  }
  return null;
}

async function releaseAgentHandle(created) {
  if (!created) return;
  try {
    if (typeof created.dispose === 'function') await created.dispose();
  } catch (_error) {}
  try {
    if (created.agent && typeof created.agent.dispose === 'function') await created.agent.dispose();
  } catch (_error) {}
  try {
    if (created.agent && typeof created.agent.cancel === 'function') await created.agent.cancel();
  } catch (_error) {}
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(ctx && typeof ctx === 'object', 'real host ctx is available');
  const gate = ctx.reflect.get(gatingServiceName);
  assert.ok(
    gate && typeof gate.getState === 'function' && typeof gate.setTmax === 'function',
    'termination gate service is registered with getState and setTmax',
  );

  const suffix = globalThis.crypto.randomUUID();
  const sessionId = 'med-gate-runtime-' + suffix;
  const unknownSessionId = 'med-gate-runtime-unknown-' + suffix;
  let created = null;
  let unknownCreated = null;
  try {
    created = await ctx.agents.create({
      sessionId,
      meta: { tmax: 3, environment: 'continuous-tool-calling' },
    });
    assert.ok(created && created.agent, 'probe agent was created');
    await Promise.resolve();

    const primaryId = pickSessionId(created.agent, sessionId);
    const lookup = (id) => gate.getState(id) ?? (primaryId && primaryId !== id ? gate.getState(primaryId) : null);

    const initial = lookup(sessionId);
    assert.ok(initial, 'gate state is initialized for the real agent session via agent/created');
    assert.equal(initial.tmax, 3, 'explicit agent metadata Tmax=3 is applied');
    assert.equal(initial.steps, 0, 'new session starts with zero executed external actions');
    assert.equal(initial.stopped, false, 'new session is not stopped');
    assert.equal(initial.stopOnFinalAnswer, true, 'default stopOnFinalAnswer is enabled');
    assert.equal(initial.stopOnTmax, true, 'default stopOnTmax is enabled');
    assert.equal(initial.missingConfig, null, 'explicit Tmax leaves no missing configuration');

    const updated = gate.setTmax(sessionId, 5);
    assert.equal(updated.ok, true, 'valid session Tmax update is accepted');
    assert.equal(updated.tmax, 5, 'service echoes the accepted Tmax');
    const afterUpdate = lookup(sessionId);
    assert.ok(afterUpdate, 'gate state remains readable after Tmax update');
    assert.equal(afterUpdate.tmax, 5, 'gate state stores the new Tmax=5');
    assert.equal(afterUpdate.tmaxSource, 'service', 'Tmax source records the service update');

    const rejected = gate.setTmax(sessionId, 0);
    assert.equal(rejected.ok, false, 'Tmax=0 is rejected');
    assert.ok(isNonEmptyString(rejected.error), 'rejected Tmax carries an error description');
    const unchanged = lookup(sessionId);
    assert.ok(unchanged, 'gate state remains readable after rejected update');
    assert.equal(unchanged.tmax, 5, 'rejected Tmax update leaves the prior limit unchanged');

    const rejectedId = gate.setTmax('', 4);
    assert.equal(rejectedId.ok, false, 'empty session id is rejected');

    unknownCreated = await ctx.agents.create({
      sessionId: unknownSessionId,
      meta: { environment: 'unlisted-verification-environment' },
    });
    assert.ok(unknownCreated && unknownCreated.agent, 'boundary agent was created');
    await Promise.resolve();
    const unknownPrimary = pickSessionId(unknownCreated.agent, unknownSessionId);
    const unknownState = gate.getState(unknownSessionId) ?? (unknownPrimary && unknownPrimary !== unknownSessionId ? gate.getState(unknownPrimary) : null);
    assert.ok(unknownState, 'gate state exists for the boundary environment agent');
    assert.equal(unknownState.tmax, null, 'environment outside the paper list does not invent a Tmax');
    assert.equal(unknownState.missingConfig, 'environment/tmax', 'missing environment Tmax is exposed rather than defaulted');
  } finally {
    await releaseAgentHandle(unknownCreated);
    await releaseAgentHandle(created);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const gate = ctx.reflect.get(gatingServiceName);
  assert.ok(
    gate && typeof gate.getState === 'function' && typeof gate.setTmax === 'function',
    'termination gate service is available before the integration turn',
  );

  const suffix = globalThis.crypto.randomUUID();
  const marker = 'ORCH-INTEG-' + suffix;
  const prompt = 'Integration verification ' + marker + '. Reply with the short completion confirmation only.';

  let beforeSeen = false;
  let cancelCalls = 0;
  let stateAtCancel = null;
  let liveSessionId = null;
  let initialState = null;
  let afterSetState = null;
  let setResult = null;

  const result = await runTask({
    prompt,
    responses: ['简短完成确认'],
    before: (agent) => {
      beforeSeen = true;
      liveSessionId = pickSessionId(agent, null);
      if (agent && typeof agent.cancel === 'function') {
        const originalCancel = agent.cancel.bind(agent);
        agent.cancel = (...cancelArguments) => {
          cancelCalls += 1;
          if (cancelCalls === 1) {
            stateAtCancel = liveSessionId ? gate.getState(liveSessionId) : null;
          }
          return originalCancel(...cancelArguments);
        };
      }
      if (liveSessionId) {
        initialState = gate.getState(liveSessionId);
        setResult = gate.setTmax(liveSessionId, 5);
        afterSetState = gate.getState(liveSessionId);
      }
    },
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask returned a requests list');
  assert.ok(result.requests.length >= 1, 'real agent turn issued at least one model request');
  const requestBlob = JSON.stringify(result.requests[0]?.messages ?? result.requests[0]);
  assert.ok(
    typeof requestBlob === 'string' && requestBlob.includes(marker),
    'the task marker reached the real model request during runTask',
  );
  assert.equal(result.requests.length, 1, 'one model request was allowed before the final-answer turn and no further model action was launched after cancellation');
  assert.ok(cancelCalls >= 1, 'the live gate invoked agent.cancel() on the real final-answer turn');
  assert.ok(stateAtCancel, 'the gate state was captured at the moment of live host cancellation');
  assert.equal(stateAtCancel.stopped, true, 'the gate was stopped before invoking host cancellation');
  assert.equal(stateAtCancel.reason, 'final-answer', 'live cancellation came from the final-answer termination rule');
  assert.equal(stateAtCancel.steps, 0, 'no external interaction step was counted before final-answer termination');

  assert.ok(beforeSeen, 'before(agent) hook observed the live agent');
  assert.ok(liveSessionId, 'live agent session id was captured during the turn');
  assert.ok(initialState, 'gate state was initialized by agent/created for the live agent');
  assert.equal(initialState.environment, 'continuous-tool-calling', 'unspecified environment defaults to continuous tool calling');
  assert.equal(initialState.tmax, 4, 'paper Tmax=4 applies to the default continuous tool calling environment');
  assert.equal(initialState.stopped, false, 'live agent session is not stopped at initialization');
  assert.equal(initialState.stopOnFinalAnswer, true, 'live gate stops on final answer by default');
  assert.equal(initialState.stopOnTmax, true, 'live gate stops on Tmax by default');
  assert.ok(setResult && setResult.ok === true, 'live session Tmax update succeeds through the plugin service');
  assert.ok(afterSetState, 'live session gate state is readable after the service update');
  assert.equal(afterSetState.tmax, 5, 'live session gate state stores the explicit Tmax=5');
  assert.equal(afterSetState.tmaxSource, 'service', 'live session Tmax source is the plugin service');
}

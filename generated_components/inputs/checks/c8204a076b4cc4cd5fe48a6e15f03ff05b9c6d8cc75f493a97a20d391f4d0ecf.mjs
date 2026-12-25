function collectAgentIds(value) {
  const ids = [];
  if (!value || typeof value !== 'object') return ids;
  if (typeof value.id === 'string' && value.id.length > 0) ids.push(value.id);
  if (typeof value.sessionId === 'string' && value.sessionId.length > 0) ids.push(value.sessionId);
  if (value.session && typeof value.session === 'object' && typeof value.session.id === 'string' && value.session.id.length > 0) {
    ids.push(value.session.id);
  }
  if (value.agent && typeof value.agent === 'object') {
    const nested = collectAgentIds(value.agent);
    for (const id of nested) ids.push(id);
  }
  return ids;
}

function sessionIdFromEvent(event) {
  if (!event || typeof event !== 'object') return undefined;
  const data = event.data && typeof event.data === 'object' ? event.data : undefined;
  const candidates = [
    event.sessionId,
    event.agentId,
    data ? data.sessionId : undefined,
    data ? data.agentId : undefined,
    data ? data.id : undefined,
    event.session && typeof event.session === 'object' ? event.session.id : undefined,
    event.agent && typeof event.agent === 'object' ? event.agent.id : undefined,
    data && data.session && typeof data.session === 'object' ? data.session.id : undefined,
    data && data.agent && typeof data.agent === 'object' ? data.agent.id : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return undefined;
}

function collectSessionIdsFromResult(result) {
  const ids = [];
  if (!result || typeof result !== 'object') return ids;
  const topCandidates = [
    result.sessionId,
    result.agentId,
    result.session && typeof result.session === 'object' ? result.session.id : undefined,
    result.agent && typeof result.agent === 'object' ? result.agent.id : undefined,
  ];
  for (const id of topCandidates) {
    if (typeof id === 'string' && id.length > 0) ids.push(id);
  }
  if (Array.isArray(result.events)) {
    for (const event of result.events) {
      const id = sessionIdFromEvent(event);
      if (id) ids.push(id);
    }
  }
  if (Array.isArray(result.requests)) {
    for (const request of result.requests) {
      if (!request || typeof request !== 'object') continue;
      const requestCandidates = [
        request.sessionId,
        request.agentId,
        request.agent && typeof request.agent === 'object' ? request.agent.id : undefined,
        request.session && typeof request.session === 'object' ? request.session.id : undefined,
      ];
      for (const candidate of requestCandidates) {
        if (typeof candidate === 'string' && candidate.length > 0) ids.push(candidate);
      }
    }
  }
  return ids;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medOrchStepGate');
  assert.ok(service && typeof service === 'object', 'medOrchStepGate service must be registered');
  assert.ok(typeof service.applyStep === 'function', 'applyStep must be exposed');
  assert.ok(typeof service.applyEvent === 'function', 'applyEvent must be exposed');
  assert.ok(typeof service.getState === 'function', 'getState must be exposed');
  assert.ok(typeof service.isTerminated === 'function', 'isTerminated must be exposed');
  assert.ok(typeof service.tracksAgent === 'function', 'tracksAgent must be exposed');
  assert.ok(typeof service.reset === 'function', 'reset must be exposed');

  const suffix = globalThis.crypto.randomUUID();
  const sessionId = 'medOrchRuntime-' + suffix;
  const eventSessionId = 'medOrchEvent-' + suffix;
  let created;
  let createdEvent;

  try {
    created = await ctx.agents.create({ sessionId });
    assert.ok(created && created.agent, 'a real host agent must be created for orchestration probe');
    await Promise.resolve();
    assert.equal(service.tracksAgent(sessionId), true, 'agent/created listener must track the real host agent');
    assert.equal(service.isTerminated(sessionId), false, 'a newly started session must still be running');

    const history = [{ action: { type: 'tool' }, observation: 'ok' }];
    const normal = service.applyStep(sessionId, {
      action: { type: 'tool' },
      isTermination: false,
      history,
    });
    assert.equal(normal.continue, true, 'non-termination action must allow scheduling the next step');
    assert.equal(normal.state.running, true, 'non-termination action must keep the session running');
    assert.equal(service.isTerminated(sessionId), false, 'session must remain running after a non-termination step');
    assert.equal(service.getState(sessionId).running, true, 'getState must reflect the running session state');
    assert.equal(service.getState(sessionId).finalAnswer, undefined, 'non-termination step must not produce a final answer set');

    assert.throws(() => service.applyStep('', {
      action: { type: 'tool' },
      isTermination: false,
      history,
    }), /sessionId must be a non-empty string/);
    assert.throws(() => service.applyStep(sessionId, {
      action: { type: 'tool' },
      isTermination: 'yes',
      history,
    }), /boolean termination marker/);

    const ignored = service.applyEvent(sessionId, {
      type: 'step/start',
      action: { type: 'tool' },
      isTermination: false,
      history,
    });
    assert.equal(ignored, undefined, 'a non-step-end event must not affect step scheduling');
    assert.equal(service.isTerminated(sessionId), false, 'a non-step-end event must not terminate the session');

    const finalAnswer = [{ id: 'answer-' + suffix }];
    const terminal = service.applyStep(sessionId, {
      action: { type: 'termination' },
      isTermination: true,
      history: [...history, { action: { type: 'termination' }, observation: null }],
      finalAnswer,
    });
    assert.equal(terminal.continue, false, 'termination action must stop scheduling further steps');
    assert.equal(terminal.alreadyTerminated, false, 'the first termination must be freshly applied');
    assert.equal(terminal.state.running, false, 'termination must mark the session as not running');
    assert.deepEqual(terminal.finalAnswer, finalAnswer, 'the final answer set Y must pass through unchanged');
    assert.deepEqual(terminal.state.finalAnswer, finalAnswer, 'the terminated session state must preserve Y');
    assert.ok(terminal.finalAnswer === finalAnswer, 'Y must be passed by reference without rewriting');
    assert.equal(service.isTerminated(sessionId), true, 'the session must be marked terminated');

    const after = service.applyStep(sessionId, {
      action: { type: 'tool' },
      isTermination: false,
      history: [],
    });
    assert.equal(after.continue, false, 'no next step may be scheduled after termination');
    assert.equal(after.alreadyTerminated, true, 'a later step must observe the already-terminated state');
    assert.deepEqual(after.finalAnswer, finalAnswer, 'the terminated session must keep the original final answer set Y');

    createdEvent = await ctx.agents.create({ sessionId: eventSessionId });
    assert.ok(createdEvent && createdEvent.agent, 'a second real host agent is required for the event-path probe');
    await Promise.resolve();
    assert.equal(service.tracksAgent(eventSessionId), true, 'agent/created listener must track the event-path agent');

    const eventAnswer = [{ id: 'event-answer-' + suffix }];
    const eventResult = service.applyEvent(eventSessionId, {
      type: 'step/end',
      action: { type: 'termination' },
      history: [{ action: { type: 'tool' }, observation: 'ok' }],
      finalAnswer: eventAnswer,
    });
    assert.ok(eventResult && typeof eventResult === 'object', 'a step/end termination event must yield a scheduling decision');
    assert.equal(eventResult.continue, false, 'a step/end termination event must stop further scheduling');
    assert.equal(eventResult.alreadyTerminated, false, 'the first termination event must be freshly applied');
    assert.deepEqual(eventResult.finalAnswer, eventAnswer, 'the event path must pass Y through unchanged');
    assert.equal(service.isTerminated(eventSessionId), true, 'the event-path termination must mark the session terminated');
  } finally {
    try {
      if (service && typeof service.reset === 'function') {
        service.reset(sessionId);
        service.reset(eventSessionId);
      }
    } catch (error) {
    }
    if (created) {
      try {
        if (typeof created.dispose === 'function') {
          await created.dispose();
        } else if (created.agent && typeof created.agent.dispose === 'function') {
          await created.agent.dispose();
        }
      } catch (error) {
      }
    }
    if (createdEvent) {
      try {
        if (typeof createdEvent.dispose === 'function') {
          await createdEvent.dispose();
        } else if (createdEvent.agent && typeof createdEvent.agent.dispose === 'function') {
          await createdEvent.agent.dispose();
        }
      } catch (error) {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medOrchStepGate');
  assert.ok(
    service && typeof service.tracksAgent === 'function' && typeof service.isTerminated === 'function' && typeof service.getState === 'function',
    'medOrchStepGate service must be available during the real turn',
  );

  const observedIds = [];
  const addId = (id) => {
    if (typeof id !== 'string' || id.length === 0) return;
    for (const existing of observedIds) {
      if (existing === id) return;
    }
    observedIds.push(id);
  };

  const recordHooks = (agent) => {
    const ids = collectAgentIds(agent);
    for (const id of ids) addId(id);
  };

  let result;
  try {
    result = await runTask({
      prompt: '请完成当前任务并给出简短最终确认。',
      responses: ['简短完成确认'],
      before(agent) {
        recordHooks(agent);
      },
      after(agent) {
        recordHooks(agent);
      },
    });

    assert.ok(result && typeof result === 'object', 'runTask must return a result object');
    assert.ok(Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 1, 'a real task turn must issue at least one model request');

    await Promise.resolve();

    const resultIds = collectSessionIdsFromResult(result);
    for (const id of resultIds) addId(id);

    assert.ok(observedIds.length > 0, 'integrationCheck must observe the real session or agent id from the task turn');

    const trackedIds = observedIds.filter((id) => service.tracksAgent(id));
    assert.ok(trackedIds.length > 0, 'the plugin must track the real agent created during runTask through agent/created');

    const terminatedId = trackedIds.find((id) => service.isTerminated(id));
    assert.ok(
      typeof terminatedId === 'string',
      'a real turn ending with a final answer must be recognized as terminated by the plugin',
    );

    const terminalState = service.getState(terminatedId);
    assert.ok(terminalState && typeof terminalState === 'object', 'the plugin must expose state for the tracked real session');
    assert.equal(terminalState.running, false, 'the terminated real session state must not be running');

    const postDecision = service.applyStep(terminatedId, {
      action: { type: 'tool' },
      isTermination: false,
      history: [],
    });
    assert.equal(postDecision.continue, false, 'no further step may be scheduled after the real terminating turn');
    assert.equal(postDecision.alreadyTerminated, true, 'the post-termination scheduling decision must observe the terminated state');
  } finally {
    try {
      if (service && typeof service.reset === 'function') {
        for (const id of observedIds) service.reset(id);
      }
    } catch (error) {
    }
  }
}

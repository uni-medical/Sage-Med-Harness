export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('failureRerunRecovery');
  assert.ok(service && typeof service === 'object', 'failureRerunRecovery service must be provided by the plugin');
  assert.equal(typeof service.handleEvent, 'function', 'handleEvent must be exposed');
  assert.equal(typeof service.getState, 'function', 'getState must be exposed');
  assert.equal(typeof service.clearSession, 'function', 'clearSession must be exposed');

  const definitions = ctx.tools.definitions();
  const list = Array.isArray(definitions) ? definitions : [];
  function zeroRequired(definition) {
    const required = definition && definition.parameters && Array.isArray(definition.parameters.required) ? definition.parameters.required : [];
    return required.length === 0;
  }
  const zeroArgs = list.filter((definition) => definition && typeof definition.name === 'string' && zeroRequired(definition));
  const safeWords = ['echo', 'ping', 'status', 'info', 'list', 'read', 'get', 'time', 'noop', 'inspect'];
  const preferred = zeroArgs.find((definition) => {
    const lower = definition.name.toLowerCase();
    return safeWords.some((word) => lower.includes(word));
  });
  const chosen = preferred ?? zeroArgs[0] ?? null;
  const toolName = chosen ? chosen.name : 'synthetic.echo';

  // Verify that a real tool call through the host execute entry works on its own.
  const probeId = 'frc-probe-' + globalThis.crypto.randomUUID();
  const probeBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: probeId, name: toolName, arguments: JSON.stringify({}) }],
    signal: new AbortController().signal
  });
  const probeHit = Array.isArray(probeBatch?.results) ? probeBatch.results.find((r) => r.callId === probeId) : null;
  assert.ok(probeHit, 'a direct host tool call must produce a result row');
  assert.ok(probeHit.result !== undefined && probeHit.result !== null, 'the direct host tool call must return an outcome');

  const sidNegative = 'frc-rt-negative-' + globalThis.crypto.randomUUID();
  const sidPositive = 'frc-rt-positive-' + globalThis.crypto.randomUUID();
  const sidModified = 'frc-rt-modified-' + globalThis.crypto.randomUUID();
  const sidNoFailure = 'frc-rt-nofailure-' + globalThis.crypto.randomUUID();
  let completedState = null;

  function makeFailure() {
    return {
      type: 'tool/result',
      data: {
        callId: 'call-' + globalThis.crypto.randomUUID(),
        name: toolName,
        arguments: { abstract: true, seed: 11 },
        result: { isError: true, error: { message: 'abstract quota exhausted' } }
      }
    };
  }

  try {
    // Boundary: an explicit rerun request without a previous failure must be refused and must not run anything.
    const none = await service.handleEvent(sidNoFailure, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'failure-rerun-recovery: {"action":"rerun"}' }] }
    });
    assert.equal(none.allowed, false, 'a rerun request without prior failure must not be released');
    assert.equal(none.reason, 'no-failed-execution', 'refusal must name the missing failed execution');
    assert.equal(service.getState(sidNoFailure).reruns.length, 0, 'no rerun may be recorded without a failure');

    // Negative control: failure recorded, but the user only reports the problem was handled, with no explicit request.
    await service.handleEvent(sidNegative, makeFailure(), []);
    const negative = await service.handleEvent(sidNegative, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'The quota issue was handled; no rerun is requested yet.' }] }
    });
    assert.equal(negative.allowed, false, 'no explicit request must not release a rerun');
    assert.equal(negative.reason, 'not-a-rerun-request', 'plain user text must be treated as no request');
    assert.equal(service.getState(sidNegative).reruns.length, 0, 'no rerun call may appear without a request');

    // Positive: explicit request reruns the original tool name and arguments.
    const recordedPos = await service.handleEvent(sidPositive, makeFailure(), []);
    assert.equal(recordedPos.kind, 'failure-recorded', 'a failed tool result must be recorded as the session failure');
    const positive = await service.handleEvent(sidPositive, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'failure-rerun-recovery: {"action":"rerun"}' }] }
    });
    assert.equal(positive.allowed, true, 'explicit rerun request must be released');
    assert.equal(positive.modified, false, 'an unmodified rerun must not be marked modified');
    const positiveState = service.getState(sidPositive);
    assert.equal(positiveState.reruns.length, 1, 'exactly one rerun execution must be recorded');
    assert.ok(positiveState.reruns[0].rerunId, 'rerun must carry a fresh call id');
    assert.equal(positiveState.reruns[0].plan.toolName, toolName, 'rerun must reuse the failed tool name');
    assert.equal(positiveState.reruns[0].plan.arguments.abstract, true, 'rerun must keep the original abstract flag');
    assert.equal(positiveState.reruns[0].plan.arguments.seed, 11, 'rerun must keep the original seed argument');
    assert.ok(positiveState.reruns[0].result !== null || positiveState.reruns[0].error !== null, 'rerun must produce a new execution outcome');
    assert.equal(positiveState.failed, null, 'a succeeded rerun clears the pending failure');

    // Modified plan: tool name replaced and arguments shallow-merged over the original.
    await service.handleEvent(sidModified, makeFailure(), []);
    const modified = await service.handleEvent(sidModified, {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'failure-rerun-recovery: {"action":"rerun","modifiedPlan":{"toolName":"synthetic.retrain","arguments":{"abstract":false}}}' }] }
    });
    assert.equal(modified.allowed, true, 'modified plan request must be released');
    assert.equal(modified.modified, true, 'modified plan must be marked modified');
    const modifiedState = service.getState(sidModified);
    assert.equal(modifiedState.reruns.length, 1, 'modified rerun must be recorded');
    assert.equal(modifiedState.reruns[0].plan.toolName, 'synthetic.retrain', 'modified tool name must replace the original');
    assert.equal(modifiedState.reruns[0].plan.arguments.abstract, false, 'modified argument must take effect');
    assert.equal(modifiedState.reruns[0].plan.arguments.seed, 11, 'unchanged original argument must be preserved by shallow merge');

    // Session isolation: request from another session must not see this session's failure.
    completedState = {
      sidNoFailure: service.getState(sidNoFailure),
      sidNegative: service.getState(sidNegative),
      sidPositive: service.getState(sidPositive),
      sidModified: service.getState(sidModified)
    };
    assert.equal(completedState.sidNoFailure.reruns.length, 0, 'no-failure session must stay empty');
    assert.ok(completedState.sidNegative.failed !== null, 'negative session must still hold its unresolved failure');
    assert.equal(completedState.sidPositive.reruns.length, 1, 'positive session must keep its one rerun');
    assert.equal(completedState.sidModified.reruns.length, 1, 'modified session must keep its one rerun');
  } finally {
    try { service.clearSession(sidNegative); } catch (err) {}
    try { service.clearSession(sidPositive); } catch (err) {}
    try { service.clearSession(sidModified); } catch (err) {}
    try { service.clearSession(sidNoFailure); } catch (err) {}
  }

  // After cleanup no fabricated state may remain.
  try {
    assert.equal(service.getState(sidPositive).reruns.length, 0, 'clearSession must drop the session state');
  } catch (err) {
    assert.fail('getState after clearSession must work: ' + String(err && err.message ? err.message : err));
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('failureRerunRecovery');
  assert.ok(service && typeof service.handleEvent === 'function', 'failureRerunRecovery service must be available during integration');
  assert.equal(typeof service.getState, 'function', 'getState must be available during integration');

  function sessionIdOf(session) {
    if (typeof session === 'string') return session;
    if (session && typeof session.id === 'string') return session.id;
    return null;
  }

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  const observed = { sessionId: null, snapshot: null };

  function capture(agent, phase) {
    const sid = agent && typeof agent.id === 'string' ? agent.id : null;
    if (!sid) return;
    observed.sessionId = sid;
    const state = service.getState(sid);
    observed.snapshot = {
      phase,
      sessionId: sid,
      failed: state.failed ? { toolName: state.failed.toolName, callId: state.failed.callId } : null,
      rerunCount: Array.isArray(state.reruns) ? state.reruns.length : -1,
      rerunIds: Array.isArray(state.reruns) ? state.reruns.map((r) => r.rerunId).filter((v) => typeof v === 'string' && v.length > 0) : []
    };
  }

  const result = await runTask({
    prompt: 'Run the session normally; no explicit failure rerun command is issued in this turn.',
    responses: ['Done; I did not request any failure rerun.'],
    before(agent) { capture(agent, 'before'); },
    after(agent, taskResult) { capture(agent, 'after'); }
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'a real agent turn must issue at least one model request');
  assert.ok(observed.sessionId, 'before hook must expose the integration session id');
  const sid = observed.sessionId;
  assert.equal(sessionIdOf(sid), sid, 'session id must be a non-empty string');
  assert.equal(observed.snapshot.phase, 'after', 'after hook must have captured the snapshot');

  const afterState = service.getState(sid);
  assert.equal(afterState.reruns.length, 0, 'no explicit user rerun request must not trigger any rerun in the real turn');
  assert.equal(observed.snapshot.rerunCount, 0, 'no rerun call may appear in the captured snapshot');
  assert.equal(observed.snapshot.rerunIds.length, 0, 'no fresh rerun call id may be recorded without a request');

  // The service used by real session events is the same state machine; a direct, non-command event must not rerun either.
  const none = await service.handleEvent(sid, {
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'No rerun request text at all.' }] }
  });
  assert.equal(none.allowed, false, 'a non-command user message through the service must be refused');
  assert.equal(service.getState(sid).reruns.length, 0, 'refused non-command input must leave no rerun record');

  const eventLog = Array.isArray(result.events) ? result.events : [];
  for (const event of eventLog) {
    assert.ok(event !== null && typeof event === 'object', 'runTask events must be objects');
    if (event.type === 'tool/result' && event.data && event.data.message) {
      assert.ok(typeof event.data.message.toolCallId === 'string', 'tool/result events must carry a toolCallId');
    }
  }

  try {
    service.clearSession(sid);
  } catch (err) {}
  assert.equal(service.getState(sid).reruns.length, 0, 'clearing the session must empty its state');
}

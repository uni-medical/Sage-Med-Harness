const TOOL_NAME = 'evaluationFailFastControl';
const ROLE_NAME = 'evaluationFeedback';

function ensureRole(assert, role) {
  if (role !== ROLE_NAME) assert.fail('unexpected role: ' + role);
}

function decodeToolPayload(raw) {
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

export async function runtimeCheck(ctx, assert, { role }) {
  ensureRole(assert, role);

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const definition = definitions.find((item) => item && item.name === TOOL_NAME);
  assert.ok(definition, 'tool ' + TOOL_NAME + ' must be registered');

  const execute = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit, 'tool result is missing for callId ' + callId);
    return hit.result;
  };

  const callOk = async (args) => {
    const item = await execute(args);
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  };

  try {
    let value = await callOk({ operation: 'reset-state' });
    assert.equal(value.reset, true);
    assert.deepEqual(value.state, { faults: [], scores: [], denom: [], reported: false });

    const tag = globalThis.crypto.randomUUID();
    const taskId = 'check-task-' + tag;
    const infrastructureFaultId = 'check-fault-infrastructure-' + tag;
    const judgeFaultId = 'check-fault-judge-' + tag;

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/task', data: { taskId } }
    });
    assert.equal(value.decision.action, 'task-registered');
    assert.equal(value.decision.aborted, false);
    assert.deepEqual(value.state.denom, [taskId]);
    assert.deepEqual(value.state.scores, []);
    assert.equal(value.state.reported, false);

    value = await callOk({
      operation: 'apply-event',
      event: {
        type: 'evaluation/fault',
        data: { faultId: infrastructureFaultId, kind: 'infrastructure', taskId }
      }
    });
    assert.equal(value.decision.action, 'fault-recorded');
    assert.equal(value.decision.aborted, false);
    assert.deepEqual(value.state.faults.map((fault) => fault.id), [infrastructureFaultId]);
    assert.equal(value.state.faults[0].kind, 'infrastructure');
    assert.equal(value.state.faults[0].taskId, taskId);
    assert.deepEqual(value.state.denom, [taskId]);

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/score', data: { taskId, success: false, score: 0 } }
    });
    assert.equal(value.decision.action, 'blocked-score');
    assert.equal(value.decision.blocked, true);
    assert.equal(value.decision.aborted, true);
    assert.ok(typeof value.decision.error === 'string' && value.decision.error.length > 0, 'blocking error must be reported');
    assert.ok(value.decision.error.includes(infrastructureFaultId), 'blocking error must name the unresolved fault');
    assert.deepEqual(value.state.scores, []);
    assert.deepEqual(value.state.denom, [taskId]);
    assert.equal(value.state.reported, false);

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/report', data: {} }
    });
    assert.equal(value.decision.action, 'blocked-report');
    assert.equal(value.decision.blocked, true);
    assert.equal(value.decision.aborted, true);
    assert.ok(value.decision.error.includes(infrastructureFaultId), 'report error must name the unresolved fault');
    assert.equal(value.state.reported, false);
    assert.deepEqual(value.state.denom, [taskId]);
    assert.deepEqual(value.state.scores, []);

    value = await callOk({
      operation: 'apply-event',
      event: {
        type: 'evaluation/fault',
        data: { faultId: judgeFaultId, kind: 'judge', taskId }
      }
    });
    assert.equal(value.decision.action, 'fault-recorded');
    assert.deepEqual(value.state.faults.map((fault) => fault.id), [infrastructureFaultId, judgeFaultId]);

    value = await callOk({
      operation: 'apply-event',
      eventJson: JSON.stringify({
        type: 'evaluation/fault-resolved',
        data: { faultId: infrastructureFaultId }
      })
    });
    assert.equal(value.decision.action, 'fault-resolved');
    assert.deepEqual(value.decision.unresolvedFaultIds, [judgeFaultId]);
    assert.deepEqual(value.state.faults.map((fault) => fault.id), [judgeFaultId]);

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/score', data: { taskId, success: true, score: 1 } }
    });
    assert.equal(value.decision.action, 'blocked-score');
    assert.equal(value.decision.aborted, true);
    assert.ok(value.decision.error.includes(judgeFaultId), 'remaining fault must block scoring');
    assert.deepEqual(value.state.scores, []);
    assert.deepEqual(value.state.denom, [taskId]);

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/fault-resolved', data: { faultId: judgeFaultId } }
    });
    assert.equal(value.decision.action, 'fault-resolved');
    assert.deepEqual(value.state.faults, []);

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/score', data: { taskId, success: true, score: 1 } }
    });
    assert.equal(value.decision.action, 'score-recorded');
    assert.equal(value.decision.blocked, false);
    assert.equal(value.decision.aborted, false);
    assert.deepEqual(value.state.scores, [{ taskId, success: true, score: 1 }]);
    assert.deepEqual(value.state.denom, [taskId]);
    assert.equal(value.state.reported, false);

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/report', data: {} }
    });
    assert.equal(value.decision.action, 'report-allowed');
    assert.equal(value.decision.aborted, false);
    assert.equal(value.state.reported, true);
    assert.deepEqual(value.state.denom, [taskId]);
    assert.deepEqual(value.state.scores, [{ taskId, success: true, score: 1 }]);

    value = await callOk({ operation: 'reset-state' });
    assert.deepEqual(value.state, { faults: [], scores: [], denom: [], reported: false });

    const negativeTag = globalThis.crypto.randomUUID();
    const negativeTaskId = 'check-negative-task-' + negativeTag;
    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/task', data: { taskId: negativeTaskId } }
    });
    assert.deepEqual(value.state.denom, [negativeTaskId]);

    const trajectoryEvents = [
      { type: 'tool/result', data: { isError: true, errorKind: 'sql-error', taskId: negativeTaskId } },
      { type: 'tool/result', data: { isError: true, errorKind: 'python-error', taskId: negativeTaskId } },
      { type: 'tool/result', data: { isError: true, errorKind: 'tool-timeout', taskId: negativeTaskId } },
      { type: 'evaluation/response-format-error', data: { taskId: negativeTaskId } },
      {
        type: 'evaluation/fault',
        data: { faultId: 'check-sql-fault-' + negativeTag, kind: 'sql-error', taskId: negativeTaskId }
      }
    ];

    for (const trajectoryEvent of trajectoryEvents) {
      value = await callOk({ operation: 'apply-event', event: trajectoryEvent });
      assert.equal(value.decision.action, 'ignore');
      assert.equal(value.decision.aborted, false);
      assert.equal(value.decision.blocked, false);
      assert.deepEqual(value.state.faults, []);
      assert.deepEqual(value.state.denom, [negativeTaskId]);
    }

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/score', data: { taskId: negativeTaskId, success: false, score: 0 } }
    });
    assert.equal(value.decision.action, 'score-recorded');
    assert.equal(value.decision.aborted, false);
    assert.equal(value.decision.blocked, false);
    assert.deepEqual(value.state.scores, [{ taskId: negativeTaskId, success: false, score: 0 }]);
    assert.deepEqual(value.state.denom, [negativeTaskId]);
    assert.equal(value.state.reported, false);

    value = await callOk({
      operation: 'apply-event',
      event: { type: 'evaluation/report', data: {} }
    });
    assert.equal(value.decision.action, 'report-allowed');
    assert.equal(value.decision.aborted, false);
    assert.equal(value.state.reported, true);
    assert.deepEqual(value.state.denom, [negativeTaskId]);

    const badOperation = await execute({ operation: 'not-a-real-operation' });
    assert.equal(badOperation.isError, true, 'invalid operation must be rejected');
    const missingEvent = await execute({ operation: 'apply-event' });
    assert.equal(missingEvent.isError, true, 'apply-event without event or eventJson must be rejected');
  } finally {
    try {
      await callOk({ operation: 'reset-state' });
    } catch (error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  ensureRole(assert, role);
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const definition = definitions.find((item) => item && item.name === TOOL_NAME);
  assert.ok(definition, 'tool ' + TOOL_NAME + ' must be registered');

  const tag = globalThis.crypto.randomUUID();
  const taskId = 'integration-task-' + tag;
  const faultId = 'integration-fault-' + tag;

  const result = await runTask({
    prompt: 'Use the evaluation fail-fast control tool to register an infrastructure fault and then attempt to score the affected task.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          operation: 'apply-event',
          event: {
            type: 'evaluation/fault',
            data: { faultId, kind: 'infrastructure', taskId }
          }
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          operation: 'apply-event',
          event: { type: 'evaluation/score', data: { taskId, success: false, score: 0 } }
        }
      },
      'The evaluation check is complete.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events');
  assert.ok(result.requests.length >= 2, 'evaluation turn must issue multiple model requests');

  const toolCalls = result.events.filter((event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
  assert.ok(toolCalls.length >= 2, 'evaluation turn must issue two control-tool calls');
  const firstCall = toolCalls[0];
  const secondCall = toolCalls[1];
  assert.ok(firstCall.data && typeof firstCall.data.callId === 'string' && firstCall.data.callId.length > 0, 'first tool call must have callId');
  assert.ok(secondCall.data && typeof secondCall.data.callId === 'string' && secondCall.data.callId.length > 0, 'second tool call must have callId');
  assert.notEqual(firstCall.data.callId, secondCall.data.callId);

  const payloadFor = (toolCall) => {
    const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === toolCall.data.callId);
    assert.ok(resultEvent, 'tool result must be associated with callId ' + toolCall.data.callId);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, 'control-tool call must not be a protocol error');
    const payload = decodeToolPayload(message.content);
    assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'tool payload must be an object');
    return payload;
  };

  const firstPayload = payloadFor(firstCall);
  assert.equal(firstPayload.decision.action, 'fault-recorded');
  assert.equal(firstPayload.decision.aborted, false);
  assert.deepEqual(firstPayload.state.faults.map((fault) => fault.id), [faultId]);
  assert.deepEqual(firstPayload.state.denom, [taskId]);
  assert.deepEqual(firstPayload.state.scores, []);
  assert.equal(firstPayload.state.reported, false);

  const secondPayload = payloadFor(secondCall);
  assert.equal(secondPayload.decision.action, 'blocked-score');
  assert.equal(secondPayload.decision.blocked, true);
  assert.equal(secondPayload.decision.aborted, true);
  assert.ok(typeof secondPayload.decision.error === 'string' && secondPayload.decision.error.includes(faultId), 'blocking error must name the unresolved fault');
  assert.deepEqual(secondPayload.state.scores, []);
  assert.deepEqual(secondPayload.state.denom, [taskId]);
  assert.equal(secondPayload.state.reported, false);
}

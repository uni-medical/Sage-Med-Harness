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
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const unique = globalThis.crypto.randomUUID();
  const toolName = 'deduplicate-event-execution-probe';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.find(definition => definition && definition.name === toolName),
    'deduplicate-event-execution-probe must be registered'
  );

  async function invokeProbe(eventId, action, suffix) {
    const callId = 'dedup-rt-' + suffix + '-' + unique;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({ eventId, action })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results are required');
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit, 'missing tool call result for ' + callId);
    assert.ok(hit.result, 'tool call result envelope is required');
    return hit.result;
  }

  const baselineItem = await invokeProbe('inspect-base-' + unique, 'inspect', 'base');
  assert.equal(baselineItem.isError, false, baselineItem.error?.message);
  const baseline = baselineItem.value?.executions;
  assert.equal(typeof baseline, 'number', 'probe inspect must expose a numeric execution count');

  const eventKey = 'evt-rt-' + unique;
  const firstItem = await invokeProbe(eventKey, 'execute', 'first');
  assert.equal(firstItem.isError, false, firstItem.error?.message);
  assert.equal(firstItem.value?.eventId, eventKey, 'probe must report the received event key');
  // First delivery for this tool-scoped key is admitted, so execute count increases by exactly one.
  assert.equal(firstItem.value?.executions, baseline + 1, 'first delivery must execute the controlled operation once');

  const replayItem = await invokeProbe(eventKey, 'execute', 'replay');
  assert.ok(replayItem, 'replayed delivery must still yield a tool result envelope');
  // The same tool and event key is already recorded; the guard must block before execute.
  const afterReplayItem = await invokeProbe('inspect-after-replay-' + unique, 'inspect', 'after-replay');
  assert.equal(afterReplayItem.isError, false, afterReplayItem.error?.message);
  assert.equal(
    afterReplayItem.value?.executions,
    baseline + 1,
    'replayed delivery must not execute the controlled operation again'
  );

  const freshKey = 'evt-rt-fresh-' + unique;
  const freshItem = await invokeProbe(freshKey, 'execute', 'fresh');
  assert.equal(freshItem.isError, false, freshItem.error?.message);
  // A fresh key reaches the same tool and must still execute once.
  assert.equal(freshItem.value?.executions, baseline + 2, 'fresh key first delivery must execute exactly once');

  const invalidKeyItem = await invokeProbe('   ', 'execute', 'invalid');
  assert.ok(invalidKeyItem, 'invalid-key delivery must still yield a tool result envelope');
  // A present but whitespace-only key is invalid and must fail closed before execution.
  const afterInvalidItem = await invokeProbe('inspect-after-invalid-' + unique, 'inspect', 'after-invalid');
  assert.equal(afterInvalidItem.isError, false, afterInvalidItem.error?.message);
  assert.equal(
    afterInvalidItem.value?.executions,
    baseline + 2,
    'invalid whiltespace event key must be denied before tool execution'
  );
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  const unique = globalThis.crypto.randomUUID();
  const toolName = 'deduplicate-event-execution-probe';
  const eventKey = 'evt-int-' + unique;

  async function inspectCount(label) {
    const callId = 'dedup-int-inspect-' + label + '-' + unique;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({
          eventId: 'inspect-' + label + '-' + unique,
          action: 'inspect'
        })
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results are required');
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit && hit.result, 'missing inspect tool result for ' + callId);
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    const count = hit.result.value?.executions;
    assert.equal(typeof count, 'number', 'probe inspect must expose a numeric execution count');
    return count;
  }

  const baseline = await inspectCount('base');

  const firstResult = await runTask({
    prompt: '请调用受控探针执行一次受控操作，然后确认完成。',
    responses: [
      { tool: toolName, arguments: { eventId: eventKey, action: 'execute' } },
      '已完成受控操作确认。'
    ]
  });
  assert.ok(
    firstResult && Array.isArray(firstResult.requests) && Array.isArray(firstResult.events),
    'runTask result shape is invalid'
  );
  assert.ok(firstResult.requests.length >= 2, 'first controlled turn must issue a tool call and then complete');

  const firstCall = firstResult.events.find(
    event => event.type === 'tool/call' && event.data?.name === toolName
  );
  assert.ok(firstCall?.data?.callId, 'missing tool/call event for the controlled probe');

  const firstMessage = firstResult.events.find(
    event => event.type === 'tool/result' && event.data?.message?.toolCallId === firstCall.data.callId
  )?.data?.message;
  assert.ok(firstMessage, 'missing tool/result event for the controlled probe');
  assert.notEqual(firstMessage.isError, true, firstMessage.error?.message ?? 'first tool call must not fail');

  const firstPayload = decodeToolPayload(firstMessage.content);
  assert.ok(firstPayload && typeof firstPayload === 'object', 'controlled tool payload must be an object');
  assert.equal(firstPayload.eventId, eventKey, 'controlled tool must receive the supplied event key');
  assert.equal(firstPayload.action, 'execute', 'controlled tool must perform execute');
  assert.equal(typeof firstPayload.executions, 'number', 'controlled tool must expose its execution count');

  const afterFirst = await inspectCount('after-first');
  // The real turn performed one admitted execute for this key.
  assert.equal(afterFirst, baseline + 1, 'first delivery in a real turn must execute the controlled operation once');

  const replayResult = await runTask({
    prompt: '请再次投递同一事件，然后确认处理结果。',
    responses: [
      { tool: toolName, arguments: { eventId: eventKey, action: 'execute' } },
      '已确认重复投递处理。'
    ]
  });
  assert.ok(
    replayResult && Array.isArray(replayResult.requests) && Array.isArray(replayResult.events),
    'runTask replay result shape is invalid'
  );
  assert.ok(replayResult.requests.length >= 2, 'replay controlled turn must issue a tool call and then complete');

  const replayCall = replayResult.events.find(
    event => event.type === 'tool/call' && event.data?.name === toolName
  );
  assert.ok(replayCall?.data?.callId, 'missing tool/call event for the replayed probe');

  const replayMessage = replayResult.events.find(
    event => event.type === 'tool/result' && event.data?.message?.toolCallId === replayCall.data.callId
  )?.data?.message;
  assert.ok(replayMessage, 'missing tool/result event for the replayed probe');

  const replayedPayload = decodeToolPayload(replayMessage.content);
  const hasVisibleRejection = replayMessage.isError === true
    || (typeof replayedPayload === 'string' && replayedPayload.length > 0)
    || (replayedPayload !== null && typeof replayedPayload === 'object');
  assert.ok(hasVisibleRejection, 'replayed delivery must produce a visible rejection result');

  const afterReplay = await inspectCount('after-replay');
  // The guard blocks the duplicate tool-scoped event key before execute in the real turn.
  assert.equal(
    afterReplay,
    baseline + 1,
    'replayed event in a real turn must not execute the controlled operation again'
  );
}

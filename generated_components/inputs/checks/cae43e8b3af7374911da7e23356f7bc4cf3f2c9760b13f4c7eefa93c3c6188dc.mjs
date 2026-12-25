function makeId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function decodeToolContent(raw) {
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

async function runToolBatchOnce(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'missing batch results for ' + toolName);
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'missing matched tool result for ' + toolName);
  assert.ok(hit.result, 'missing tool result envelope for ' + toolName);
  return hit.result;
}

async function callToolValue(ctx, assert, toolName, args) {
  const item = await runToolBatchOnce(ctx, assert, toolName, args);
  assert.equal(item.isError, false, item.error?.message || ('tool error for ' + toolName));
  return item.value;
}

async function callToolError(ctx, assert, toolName, args) {
  const item = await runToolBatchOnce(ctx, assert, toolName, args);
  assert.equal(item.isError, true, 'expected tool error for ' + toolName);
  assert.ok(item.error, 'expected tool error details for ' + toolName);
  return item.error;
}

function getToolResultPayload(events, assert, call) {
  assert.ok(call && call.data, 'tool call event missing data');
  const callId = call.data.callId;
  assert.ok(typeof callId === 'string' && callId.length > 0, 'tool call event missing callId');
  const matched = events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callId);
  assert.ok(matched, 'missing tool/result event for ' + callId);
  const message = matched.data?.message;
  assert.ok(message, 'missing tool result message for ' + callId);
  assert.notEqual(message.isError, true, message.error?.message || ('tool returned error for call ' + callId));
  return decodeToolContent(message.content);
}

async function runRuntimeChecks(ctx, assert) {
  const setToolName = 'bounded-retry-loop-control-set-enabled';
  const gateToolName = 'bounded-retry-loop-control-gate-event';
  const signalEventName = 'bounded-retry-loop-control/retry-control-signal';
  // Paper: "a maximum of three revisions per loop"; plugin default maxRetries = 3.
  const defaultLimit = 3;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const toolNames = definitions.map((definition) => definition.name);
  assert.ok(toolNames.includes(setToolName), 'missing registered tool ' + setToolName);
  assert.ok(toolNames.includes(gateToolName), 'missing registered tool ' + gateToolName);

  const received = [];
  let off = null;
  let capturedInitial = false;
  let initialEnabled = null;

  try {
    off = ctx.on(signalEventName, (signal) => { received.push(signal); }, { global: true });

    const initialToggle = await callToolValue(ctx, assert, setToolName, { isEnabled: true });
    assert.equal(initialToggle.isEnabled, true);
    initialEnabled = initialToggle.previous;
    capturedInitial = true;

    const positiveLoop = makeId('loop-runtime-positive');
    for (let attempt = 1; attempt <= defaultLimit; attempt += 1) {
      const payload = await callToolValue(ctx, assert, gateToolName, { loopId: positiveLoop, gateResult: 'fail' });
      assert.equal(payload.accepted, true);
      assert.equal(payload.action, 'retry-control-signal');
      assert.equal(payload.reason, 'retry');
      // Fresh loop: fail #attempt increments retryCount from attempt-1 to attempt while below limit 3.
      assert.equal(payload.retryCount, attempt);
      assert.equal(payload.limit, defaultLimit);
      assert.ok(payload.signal && typeof payload.signal === 'object', 'retry response must include signal');
      assert.equal(payload.signal.loopId, positiveLoop);
      assert.equal(payload.signal.retryCount, attempt);
      assert.equal(payload.signal.limit, defaultLimit);
      assert.ok(typeof payload.signal.scopeId === 'string' && payload.signal.scopeId.length > 0, 'signal must include non-empty scopeId');
      assert.ok(typeof payload.signal.signalId === 'string' && payload.signal.signalId.length > 0, 'signal must include non-empty signalId');
      assert.equal(received.length, attempt);
      const lastSignal = received[received.length - 1];
      assert.equal(lastSignal.loopId, positiveLoop);
      assert.equal(lastSignal.retryCount, attempt);
      assert.equal(lastSignal.limit, defaultLimit);
      assert.equal(lastSignal.scopeId, payload.signal.scopeId);
      assert.equal(lastSignal.signalId, payload.signal.signalId);
    }

    const fourth = await callToolValue(ctx, assert, gateToolName, { loopId: positiveLoop, gateResult: 'fail' });
    assert.equal(fourth === undefined ? fourth.accepted : fourth.accepted, true);
    assert.equal(fourth.action, 'no-control-signal');
    assert.equal(fourth.reason, 'limit-reached');
    assert.equal(fourth.retryCount, defaultLimit);
    assert.equal(fourth.limit, defaultLimit);
    assert.equal(fourth.signal, undefined);
    assert.equal(received.length, defaultLimit);

    const passLoop = makeId('loop-runtime-pass');
    const beforePass = await callToolValue(ctx, assert, gateToolName, { loopId: passLoop, gateResult: 'fail' });
    assert.equal(beforePass.action, 'retry-control-signal');
    assert.equal(beforePass.retryCount, 1);
    assert.equal(received.length, 4);

    const passed = await callToolValue(ctx, assert, gateToolName, { loopId: passLoop, gateResult: 'pass' });
    assert.equal(passed.accepted, true);
    assert.equal(passed.action, 'no-control-signal');
    assert.equal(passed.reason, 'passed');
    assert.equal(passed.retryCount, 1);
    assert.equal(passed.signal, undefined);
    assert.equal(received.length, 4);

    const afterPass = await callToolValue(ctx, assert, gateToolName, { loopId: passLoop, gateResult: 'fail' });
    assert.equal(afterPass.accepted, true);
    assert.equal(afterPass.action, 'no-control-signal');
    assert.equal(afterPass.reason, 'loop-passed');
    assert.equal(afterPass.retryCount, 1);
    assert.equal(afterPass.signal, undefined);
    assert.equal(received.length, 4);

    const disableToggle = await callToolValue(ctx, assert, setToolName, { isEnabled: false });
    assert.equal(disableToggle.isEnabled, false);
    assert.equal(disableToggle.previous, true);

    const disabledLoop = makeId('loop-runtime-disabled');
    const disabledResult = await callToolValue(ctx, assert, gateToolName, { loopId: disabledLoop, gateResult: 'fail' });
    assert.equal(disabledResult.accepted, false);
    assert.equal(disabledResult.action, 'no-control-signal');
    assert.equal(disabledResult.reason, 'disabled');
    assert.equal(disabledResult.retryCount, 0);
    assert.equal(disabledResult.limit, defaultLimit);
    assert.equal(disabledResult.signal, undefined);
    assert.equal(received.length, 4);

    const enableToggle = await callToolValue(ctx, assert, setToolName, { isEnabled: true });
    assert.equal(enableToggle.isEnabled, true);
    assert.equal(enableToggle.previous, false);

    const afterEnable = await callToolValue(ctx, assert, gateToolName, { loopId: disabledLoop, gateResult: 'fail' });
    assert.equal(afterEnable.accepted, true);
    assert.equal(afterEnable.action, 'retry-control-signal');
    assert.equal(afterEnable.reason, 'retry');
    // Disabled fail did not increment state, so the first enabled fail yields retryCount 1.
    assert.equal(afterEnable.retryCount, 1);
    assert.equal(received.length, 5);

    await callToolError(ctx, assert, gateToolName, { loopId: '   ', gateResult: 'fail' });
    const invalidGateLoop = makeId('loop-runtime-invalid-gate');
    await callToolError(ctx, assert, gateToolName, { loopId: invalidGateLoop, gateResult: 'maybe' });
    await callToolError(ctx, assert, gateToolName, { gateResult: 'fail' });
    await callToolError(ctx, assert, setToolName, { isEnabled: 'yes' });

    const afterInvalid = await callToolValue(ctx, assert, gateToolName, { loopId: invalidGateLoop, gateResult: 'fail' });
    assert.equal(afterInvalid.action, 'retry-control-signal');
    assert.equal(afterInvalid.retryCount, 1);
    assert.equal(afterInvalid.limit, defaultLimit);
    assert.equal(received.length, 6);
  } finally {
    if (capturedInitial && typeof initialEnabled === 'boolean') {
      try {
        await callToolValue(ctx, assert, setToolName, { isEnabled: initialEnabled });
      } catch {}
    }
    if (typeof off === 'function') {
      off();
    } else if (off && typeof off.dispose === 'function') {
      off.dispose();
    }
  }
}

async function runIntegrationChecks(ctx, assert, runTask) {
  const setToolName = 'bounded-retry-loop-control-set-enabled';
  const gateToolName = 'bounded-retry-loop-control-gate-event';
  const signalEventName = 'bounded-retry-loop-control/retry-control-signal';
  // Paper: max three revisions per loop; plugin default maxRetries = 3.
  const defaultLimit = 3;

  const positiveLoop = makeId('loop-integration-positive');
  const passLoop = makeId('loop-integration-pass');
  const disabledLoop = makeId('loop-integration-disabled');
  const received = [];
  let off = null;

  try {
    off = ctx.on(signalEventName, (signal) => { received.push(signal); }, { global: true });

    const result = await runTask({
      prompt: 'Exercise the bounded retry loop controller with abstract gate results.',
      responses: [
        { tool: gateToolName, arguments: { loopId: positiveLoop, gateResult: 'fail' } },
        { tool: gateToolName, arguments: { loopId: positiveLoop, gateResult: 'fail' } },
        { tool: gateToolName, arguments: { loopId: positiveLoop, gateResult: 'fail' } },
        { tool: gateToolName, arguments: { loopId: positiveLoop, gateResult: 'fail' } },
        { tool: gateToolName, arguments: { loopId: passLoop, gateResult: 'fail' } },
        { tool: gateToolName, arguments: { loopId: passLoop, gateResult: 'pass' } },
        { tool: gateToolName, arguments: { loopId: passLoop, gateResult: 'fail' } },
        { tool: setToolName, arguments: { isEnabled: false } },
        { tool: gateToolName, arguments: { loopId: disabledLoop, gateResult: 'fail' } },
        { tool: setToolName, arguments: { isEnabled: true } },
        { tool: gateToolName, arguments: { loopId: disabledLoop, gateResult: 'fail' } },
        'Bounded retry loop control integration verification complete.'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask result must include requests');
    assert.ok(result.requests.length >= 2, 'expected at least two requests in tool turn');
    assert.ok(Array.isArray(result.events), 'runTask result must include events');

    const gateCalls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === gateToolName);
    const setCalls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === setToolName);
    assert.equal(gateCalls.length, 9, 'expected nine gate tool calls in integration turn');
    assert.equal(setCalls.length, 2, 'expected two set-enabled tool calls in integration turn');

    const gateExpectations = [
      { accepted: true, action: 'retry-control-signal', reason: 'retry', retryCount: 1, loopId: positiveLoop, hasSignal: true },
      { accepted: true, action: 'retry-control-signal', reason: 'retry', retryCount: 2, loopId: positiveLoop, hasSignal: true },
      { accepted: true, action: 'retry-control-signal', reason: 'retry', retryCount: 3, loopId: positiveLoop, hasSignal: true },
      { accepted: true, action: 'no-control-signal', reason: 'limit-reached', retryCount: 3, loopId: positiveLoop, hasSignal: false },
      { accepted: true, action: 'retry-control-signal', reason: 'retry', retryCount: 1, loopId: passLoop, hasSignal: true },
      { accepted: true, action: 'no-control-signal', reason: 'passed', retryCount: 1, loopId: passLoop, hasSignal: false },
      { accepted: true, action: 'no-control-signal', reason: 'loop-passed', retryCount: 1, loopId: passLoop, hasSignal: false },
      { accepted: false, action: 'no-control-signal', reason: 'disabled', retryCount: 0, loopId: disabledLoop, hasSignal: false },
      { accepted: true, action: 'retry-control-signal', reason: 'retry', retryCount: 1, loopId: disabledLoop, hasSignal: true }
    ];

    const toolSignalIds = [];
    for (let index = 0; index < gateExpectations.length; index += 1) {
      const expected = gateExpectations[index];
      const payload = getToolResultPayload(result.events, assert, gateCalls[index]);
      assert.ok(payload && typeof payload === 'object', 'gate tool payload must be an object');
      assert.equal(payload.accepted, expected.accepted);
      assert.equal(payload.action, expected.action);
      assert.equal(payload.reason, expected.reason);
      assert.equal(payload.retryCount, expected.retryCount);
      assert.equal(payload.limit, defaultLimit);
      if (expected.hasSignal) {
        assert.ok(payload.signal && typeof payload.signal === 'object', 'retry payload must contain signal');
        assert.equal(payload.signal.loopId, expected.loopId);
        assert.equal(payload.signal.retryCount, expected.retryCount);
        assert.equal(payload.signal.limit, defaultLimit);
        assert.ok(typeof payload.signal.signalId === 'string' && payload.signal.signalId.length > 0, 'payload signalId must be non-empty string');
        assert.ok(typeof payload.signal.scopeId === 'string' && payload.signal.scopeId.length > 0, 'payload scopeId must be non-empty string');
        toolSignalIds.push(payload.signal.signalId);
      } else {
        assert.equal(payload.signal, undefined);
      }
    }

    const firstSetPayload = getToolResultPayload(result.events, assert, setCalls[0]);
    const secondSetPayload = getToolResultPayload(result.events, assert, setCalls[1]);
    assert.equal(firstSetPayload.isEnabled, false);
    assert.equal(firstSetPayload.previous, true);
    assert.equal(secondSetPayload.isEnabled, true);
    assert.equal(secondSetPayload.previous, false);

    assert.equal(received.length, 5, 'expected five retry control signals emitted during integration turn');
    assert.equal(toolSignalIds.length, 5, 'expected five tool results carrying signals');

    const expectedSignalLoops = [positiveLoop, positiveLoop, positiveLoop, passLoop, disabledLoop];
    const expectedSignalCounts = [1, 2, 3, 1, 1];
    const seenSignalIds = new Set();
    let scopeId = null;
    for (let index = 0; index < received.length; index += 1) {
      const signal = received[index];
      assert.equal(signal.loopId, expectedSignalLoops[index]);
      assert.equal(signal.retryCount, expectedSignalCounts[index]);
      assert.equal(signal.limit, defaultLimit);
      assert.ok(typeof signal.scopeId === 'string' && signal.scopeId.length > 0, 'signal must have non-empty scopeId');
      if (scopeId === null) {
        scopeId = signal.scopeId;
      } else {
        assert.equal(signal.scopeId, scopeId, 'all tool calls in the same session turn must share scopeId');
      }
      assert.ok(typeof signal.signalId === 'string' && signal.signalId.length > 0, 'signal must have non-empty signalId');
      assert.ok(!seenSignalIds.has(signal.signalId), 'signalId must be unique');
      seenSignalIds.add(signal.signalId);
      assert.equal(signal.signalId, toolSignalIds[index], 'signal event must match returned tool signal');
    }
    assert.ok(scopeId !== null, 'at least one signal must expose session scopeId');
  } finally {
    if (typeof off === 'function') {
      off();
    } else if (off && typeof off.dispose === 'function') {
      off.dispose();
    }
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    await runRuntimeChecks(ctx, assert);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    await runIntegrationChecks(ctx, assert, runTask);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

const WRITE_TOOL = 'medVersionGuardWriteState';
const READ_TOOL = 'medVersionGuardReadState';

function parseJson(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  return null;
}

function findHit(batch, callId) {
  if (!batch || !Array.isArray(batch.results)) return undefined;
  return batch.results.find((item) => item && item.callId === callId);
}

async function invokeTool(ctx, toolName, args, agent) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  const hit = findHit(batch, callId);
  if (!hit) {
    throw new Error(`missing tool result for ${toolName}`);
  }
  return hit.result;
}

function readEnvelopeValue(item, toolName) {
  if (item.isError === true) {
    throw new Error(`${toolName} failed: ${item.error?.message ?? 'unknown error'}`);
  }
  return item.value;
}

async function readState(ctx, assert, agent) {
  const item = await invokeTool(ctx, READ_TOOL, {}, agent);
  const value = readEnvelopeValue(item, READ_TOOL);
  assert.equal(typeof value.version, 'number');
  assert.ok(Number.isInteger(value.version) && value.version >= 0);
  return value;
}

function assertRejectedWrite(assert, result) {
  if (result.isError === true) {
    return;
  }
  assert.equal(result.isError, false, result.error?.message);
  assert.ok(
    result.value && (result.value.decision === 'reject' || result.value.decision === 'reconcile'),
    'stale write must be rejected or reconciled'
  );
}

function isAcceptedWrite(result) {
  return result.isError === false &&
    result.value &&
    result.value.accepted === true &&
    result.value.decision === 'accept';
}

async function runtimeSessionScenario(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({ sessionId: `med-version-check-${runId}` });
  try {
    const agent = created.agent;
    const initial = await readState(ctx, assert, agent);
    const baseVersion = initial.version;

    const firstState = { marker: `first-${runId}`, phase: 'one' };
    const firstWrite = await invokeTool(ctx, WRITE_TOOL, {
      baseVersion,
      state: firstState
    }, agent);
    assert.equal(firstWrite.isError, false, firstWrite.error?.message);
    assert.equal(firstWrite.value.accepted, true);
    assert.equal(firstWrite.value.decision, 'accept');
    assert.equal(firstWrite.value.version, baseVersion + 1);
    assert.deepEqual(firstWrite.value.state, firstState);

    const afterFirst = await readState(ctx, assert, agent);
    assert.equal(afterFirst.version, baseVersion + 1);
    assert.deepEqual(afterFirst.state, firstState);

    const staleWrite = await invokeTool(ctx, WRITE_TOOL, {
      baseVersion,
      state: { marker: `stale-${runId}`, phase: 'older' }
    }, agent);
    assertRejectedWrite(assert, staleWrite);

    const afterStale = await readState(ctx, assert, agent);
    assert.equal(afterStale.version, baseVersion + 1);
    assert.deepEqual(afterStale.state, firstState);

    const def = ctx.tools.definitions().find((d) => d.name === WRITE_TOOL);
    assert.ok(def, 'write definition missing');
    assert.equal(typeof def.execute, 'function', 'write execute missing');
    // Negative control: call the write handler with the host guard removed.
    const olderState = { marker: `unguarded-${runId}`, phase: 'older' };
    const raw = await def.execute(
      { baseVersion, state: olderState },
      { agent, name: WRITE_TOOL }
    );
    assert.equal(raw.accepted, true);
    assert.equal(raw.decision, 'accept');
    assert.equal(raw.version, baseVersion + 1);
    assert.deepEqual(raw.state, olderState);
    const afterRaw = await readState(ctx, assert, agent);
    assert.equal(afterRaw.version, baseVersion + 1);
    assert.deepEqual(afterRaw.state, olderState);

    const nextState = { marker: `next-${runId}`, phase: 'two' };
    const nextWrite = await invokeTool(ctx, WRITE_TOOL, {
      baseVersion: baseVersion + 1,
      state: nextState
    }, agent);
    assert.equal(nextWrite.isError, false, nextWrite.error?.message);
    assert.equal(nextWrite.value.accepted, true);
    assert.equal(nextWrite.value.decision, 'accept');
    assert.equal(nextWrite.value.version, baseVersion + 2);
    assert.deepEqual(nextWrite.value.state, nextState);

    const afterNext = await readState(ctx, assert, agent);
    assert.equal(afterNext.version, baseVersion + 2);
    assert.deepEqual(afterNext.state, nextState);

    const futureWrite = await invokeTool(ctx, WRITE_TOOL, {
      baseVersion: baseVersion + 3,
      state: { marker: `future-${runId}`, phase: 'future' }
    }, agent);
    assertRejectedWrite(assert, futureWrite);
    const afterFuture = await readState(ctx, assert, agent);
    assert.equal(afterFuture.version, baseVersion + 2);
    assert.deepEqual(afterFuture.state, nextState);

    const invalidJson = await invokeTool(ctx, WRITE_TOOL, {
      baseVersion: baseVersion + 2,
      state: 'not-an-object'
    }, agent);
    assertRejectedWrite(assert, invalidJson);
    const afterInvalid = await readState(ctx, assert, agent);
    assert.equal(afterInvalid.version, baseVersion + 2);
    assert.deepEqual(afterInvalid.state, nextState);
  } finally {
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}

async function runtimeDefaultScopeScenario(ctx, assert) {
  const initial = await readState(ctx, assert);
  const baseVersion = initial.version;
  const runId = globalThis.crypto.randomUUID();
  const state = { marker: `default-${runId}`, phase: 'default' };

  const accepted = await invokeTool(ctx, WRITE_TOOL, { baseVersion, state });
  assert.equal(accepted.isError, false, accepted.error?.message);
  assert.equal(accepted.value.accepted, true);
  assert.equal(accepted.value.version, baseVersion + 1);
  assert.deepEqual(accepted.value.state, state);

  const stale = await invokeTool(ctx, WRITE_TOOL, {
    baseVersion,
    state: { marker: `default-stale-${runId}`, phase: 'older' }
  });
  assertRejectedWrite(assert, stale);

  const current = await readState(ctx, assert);
  assert.equal(current.version, baseVersion + 1);
  assert.deepEqual(current.state, state);
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'permissions');
  assert.ok(ctx && ctx.tools, 'tools service must be available');
  assert.equal(typeof ctx.agents?.create, 'function', 'agents.create must be available');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tools.definitions() must return an array');
  const names = new Set(definitions.map((definition) => definition.name));
  assert.ok(names.has(WRITE_TOOL), `${WRITE_TOOL} must be registered`);
  assert.ok(names.has(READ_TOOL), `${READ_TOOL} must be registered`);

  await runtimeSessionScenario(ctx, assert);
  await runtimeDefaultScopeScenario(ctx, assert);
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

function findToolResult(result, expectedTool) {
  const call = result.events.find((event) =>
    event.type === 'tool/call' && event.data && event.data.name === expectedTool
  );
  if (!call || !call.data || !call.data.callId) {
    return null;
  }
  const message = result.events.find((event) =>
    event.type === 'tool/result' &&
    event.data &&
    event.data.message &&
    event.data.message.toolCallId === call.data.callId
  )?.data?.message;
  if (!message) {
    return null;
  }
  return { call, message, payload: unwrap(message.content) };
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions');
  assert.equal(typeof runTask, 'function');

  const runId = globalThis.crypto.randomUUID();
  const initialRead = await runTask({
    prompt: 'Read the current versioned state and report the version.',
    responses: [
      { tool: READ_TOOL, arguments: {} },
      'Read completed.'
    ]
  });
  assert.ok(initialRead.requests.length >= 2, 'initial read must cause a model request after tool result');
  const readCall = findToolResult(initialRead, READ_TOOL);
  assert.ok(readCall, 'initial read tool call and result must be present');
  assert.notEqual(readCall.message.isError, true);
  const initialVersion = readCall.payload.version;
  assert.ok(Number.isInteger(initialVersion) && initialVersion >= 0);

  const newerMarker = `newer-${runId}`;
  const newerState = { marker: newerMarker, phase: 'newer' };
  const acceptedTask = await runTask({
    prompt: 'Write the newer state based on the current version.',
    responses: [
      {
        tool: WRITE_TOOL,
        arguments: { baseVersion: initialVersion, state: newerState }
      },
      'Newer state accepted.'
    ]
  });
  assert.ok(acceptedTask.requests.length >= 2);
  const acceptedCall = findToolResult(acceptedTask, WRITE_TOOL);
  assert.ok(acceptedCall, 'accepted write tool call and result must be present');
  assert.notEqual(acceptedCall.message.isError, true);
  assert.equal(acceptedCall.payload.accepted, true);
  assert.equal(acceptedCall.payload.decision, 'accept');
  assert.equal(acceptedCall.payload.version, initialVersion + 1);
  assert.deepEqual(acceptedCall.payload.state, newerState);

  const staleTask = await runTask({
    prompt: 'Attempt a write based on the older version.',
    responses: [
      {
        tool: WRITE_TOOL,
        arguments: {
          baseVersion: initialVersion,
          state: { marker: `stale-${runId}`, phase: 'older' }
        }
      },
      'Stale write refused.'
    ]
  });
  assert.ok(staleTask.requests.length >= 2);
  const staleCall = findToolResult(staleTask, WRITE_TOOL);
  assert.ok(staleCall, 'stale write tool call and result must be present');
  const staleRejected = staleCall.message.isError === true || /medVersionGuard|older-base-version|older than current|guard|reject/i.test(typeof staleCall.payload === 'string' ? staleCall.payload : JSON.stringify(staleCall.payload ?? staleCall.message.content ?? '')) ||
    (staleCall.payload && (
      staleCall.payload.decision === 'reject' ||
      staleCall.payload.decision === 'reconcile' ||
      staleCall.payload.accepted === false
    ));
  assert.ok(staleRejected, 'older base version must be rejected or reconciled');

  const finalRead = await runTask({
    prompt: 'Read the state after the stale write attempt.',
    responses: [
      { tool: READ_TOOL, arguments: {} },
      'Final state read.'
    ]
  });
  assert.ok(finalRead.requests.length >= 2);
  const finalCall = findToolResult(finalRead, READ_TOOL);
  assert.ok(finalCall, 'final read tool call and result must be present');
  assert.notEqual(finalCall.message.isError, true);
  assert.equal(finalCall.payload.version, initialVersion + 1);
  assert.deepEqual(finalCall.payload.state, newerState);
  assert.equal(finalCall.payload.state.marker, newerMarker);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function');
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  const toolNames = defs.map((d) => d.name);
  for (const name of ['verifierRecoverySignal', 'verifierRecoveryCommand', 'verifierRecoveryStatus', 'verifierRecoveryEnabled']) {
    assert.ok(toolNames.includes(name), 'missing tool ' + name);
  }
  const call = async (name, args) => {
    const callId = 'rt-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results));
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing result for ' + name);
    const item = hit.result;
    assert.ok(item, 'missing result item for ' + name);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const nonce = globalThis.crypto.randomUUID();
  const actionId = 'rt-action-' + nonce;
  const instruction = 'rt-nav-' + nonce;

  const scopeA = 'rt-main-' + nonce;
  let out = await call('verifierRecoveryEnabled', { enabled: true, enabeld: true, scope: scopeA });
  assert.equal(out.enabled, true);

  out = await call('verifierRecoveryCommand', { command: 'rt-step-1-' + nonce, scope: scopeA });
  assert.equal(out.issued, true);
  assert.equal(out.suppressed, false);
  assert.deepEqual(out.state.history, ['rt-step-1-' + nonce]);

  out = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: actionId,
    navigationInstruction: instruction,
    scope: scopeA
  });
  assert.equal(out.applied, true);
  assert.equal(out.reason, 'verification-entered');
  assert.equal(out.state.phase, 'verification');
  assert.equal(out.state.stationarity, true);
  assert.equal(out.state.recoveryActionId, actionId);
  assert.equal(out.state.navigationInstruction, instruction);

  out = await call('verifierRecoveryCommand', { command: 'rt-held-' + nonce, scope: scopeA });
  assert.equal(out.issued, false);
  assert.equal(out.suppressed, true);
  assert.equal(out.reason, 'stationary-verification');
  assert.deepEqual(out.state.history, ['rt-step-1-' + nonce]);
  assert.equal(out.state.phase, 'verification');

  out = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'UNCERTAIN', scope: scopeA });
  assert.equal(out.applied, true);
  assert.equal(out.reason, 'recovery-cycle');
  assert.deepEqual(out.events.map((event) => event.type), ['recovery-action', 'history-clear', 'navigation-restart']);
  assert.equal(out.events[0].actionId, actionId);
  assert.equal(out.events[2].instruction, instruction);
  assert.deepEqual(out.state.history, []);
  assert.equal(out.state.loopActive, true);
  assert.equal(out.state.recoveryCount, 1);
  assert.equal(out.state.phase, 'search');

  out = await call('verifierRecoveryCommand', { command: 'rt-step-2-' + nonce, scope: scopeA });
  assert.equal(out.issued, true);
  assert.deepEqual(out.state.history, ['rt-step-2-' + nonce]);

  out = await call('verifierRecoverySignal', { signal: 'begin-verification', stationarity: true, scope: scopeA });
  assert.equal(out.applied, true);
  assert.equal(out.state.phase, 'verification');

  out = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'REJECT', scope: scopeA });
  assert.equal(out.applied, true);
  assert.deepEqual(out.events.map((event) => event.type), ['recovery-action', 'history-clear', 'navigation-restart']);
  assert.equal(out.events[0].actionId, actionId);
  assert.equal(out.events[2].instruction, instruction);
  assert.deepEqual(out.state.history, []);
  assert.equal(out.state.loopActive, true);
  assert.equal(out.state.recoveryCount, 2);

  out = await call('verifierRecoveryCommand', { command: 'rt-step-3-' + nonce, scope: scopeA });
  assert.equal(out.issued, true);
  assert.deepEqual(out.state.history, ['rt-step-3-' + nonce]);

  out = await call('verifierRecoverySignal', { signal: 'begin-verification', stationarity: true, scope: scopeA });
  assert.equal(out.applied, true);
  out = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'ACCEPTED', scope: scopeA });
  assert.equal(out.applied, true);
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].type, 'recovery-loop-exit');
  assert.equal(out.events[0].reason, 'candidate-accepted');
  assert.equal(out.state.phase, 'accepted');
  assert.equal(out.state.loopActive, false);

  const status = await call('verifierRecoveryStatus', { scope: scopeA });
  assert.equal(status.state.phase, 'accepted');
  assert.equal(status.state.recoveryCount, 2);
  assert.equal(status.state.loopActive, false);

  const scopeMissing = 'rt-missing-' + nonce;
  let miss = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    navigationHistory: ['old-1', 'old-2'],
    recoveryActionId: 'rt-missing-action-' + nonce,
    scope: scopeMissing
  });
  assert.equal(miss.applied, true);
  assert.deepEqual(miss.state.history, ['old-1', 'old-2']);
  miss = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'REJECT', scope: scopeMissing });
  assert.equal(miss.applied, false);
  assert.equal(miss.reason, 'missing-recovery-config');
  assert.deepEqual(miss.missingConfig, ['navigationInstruction']);
  assert.equal(miss.state.phase, 'verification');
  assert.deepEqual(miss.state.history, ['old-1', 'old-2']);
  assert.equal(miss.state.loopActive, false);
  assert.equal(miss.state.recoveryCount, 0);
  assert.deepEqual(miss.events, []);
  miss = await call('verifierRecoverySignal', {
    signal: 'outcome',
    outcode: 'REJECT',
    navigationInstruction: 'rt-late-instruction-' + nonce,
    scope: scopeMissing
  });
  assert.equal(miss.applied, true);
  assert.equal(miss.events.length, 3);
  assert.equal(miss.events[0].actionId, 'rt-missing-action-' + nonce);
  assert.equal(miss.events[2].instruction, 'rt-late-instruction-' + nonce);
  assert.deepEqual(miss.state.history, []);

  const scopeInvalid = 'rt-invalid-' + nonce;
  let inv = await call('verifierRecoveryCommand', { command: 'rt-invalid-seed-' + nonce, scope: scopeInvalid });
  assert.equal(inv.issued, true);
  inv = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'ACCEPTED', scope: scopeInvalid });
  assert.equal(inv.applied, false);
  assert.equal(inv.reason, 'not-verifying');
  assert.deepEqual(inv.events, []);
  assert.deepEqual(inv.state.history, ['rt-invalid-seed-' + nonce]);
  inv = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: false,
    recoveryActionId: 'rt-invalid-action-' + nonce,
    navigationInstruction: 'rt-invalid-nav-' + nonce,
    scope: scopeInvalid
  });
  assert.equal(inv.applied, false);
  assert.equal(inv.reason, 'not-stationary');
  assert.equal(inv.state.phase, 'search');
  assert.deepEqual(inv.state.history, ['rt-invalid-seed-' + nonce]);
  inv = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: 'rt-invalid-action-' + nonce,
    navigationInstruction: 'rt-invalid-nav-' + nonce,
    scope: scopeInvalid
  });
  assert.equal(inv.applied, true);
  assert.equal(inv.state.phase, 'verification');
  assert.deepEqual(inv.state.history, ['rt-invalid-seed-' + nonce]);
  inv = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'MAYBE', scope: scopeInvalid });
  assert.equal(inv.applied, false);
  assert.equal(inv.reason, 'invalid-outcome');
  assert.equal(inv.state.phase, 'verification');
  assert.deepEqual(inv.state.history, ['rt-invalid-seed-' + nonce]);
  inv = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'ACCEPTED', scope: scopeInvalid });
  assert.equal(inv.applied, true);
  assert.deepEqual(inv.events, []);
  assert.equal(inv.state.phase, 'accepted');
  assert.deepEqual(inv.state.history, ['rt-invalid-seed-' + nonce]);

  const scopeErr = 'rt-error-' + nonce;
  let err = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    navigationHistory: ['rt-err-history'],
    recoveryActionId: 'rt-err-action-' + nonce,
    navigationInstruction: 'rt-err-nav-' + nonce,
    scope: scopeErr
  });
  assert.equal(err.applied, true);
  err = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'UNCERTAIN', scope: scopeErr });
  assert.equal(err.applied, true);
  assert.equal(err.state.loopActive, true);
  err = await call('verifierRecoverySignal', { signal: 'non-recoverable-error', scope: scopeErr });
  assert.equal(err.applied, true);
  assert.equal(err.events.length, 1);
  assert.equal(err.events[0].type, 'recovery-loop-exit');
  assert.equal(err.events[0].reason, 'non-recoverable-error');
  assert.equal(err.state.phase, 'error');
  assert.equal(err.state.loopActive, false);

  const scopeTerm = 'rt-term-' + nonce;
  let term = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: 'rt-term-action-' + nonce,
    navigationInstruction: 'rt-term-nav-' + nonce,
    scope: scopeTerm
  });
  assert.equal(term.applied, true);
  term = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'UNCERTAIN', scope: scopeTerm });
  assert.equal(term.applied, true);
  assert.equal(term.state.loopActive, true);
  term = await call('verifierRecoverySignal', { signal: 'mission-terminated', scope: scopeTerm });
  assert.equal(term.applied, true);
  assert.equal(term.events.length, 1);
  assert.equal(term.events[0].type, 'recovery-loop-exit');
  assert.equal(term.events[0].reason, 'mission-terminated');
  assert.equal(term.state.phase, 'terminated');
  assert.equal(term.state.loopActive, false);

  const scopeNoLoop = 'rt-noloop-' + nonce;
  let noLoop = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: 'rt-noloop-action-' + nonce,
    navigationInstruction: 'rt-noloop-nav-' + nonce,
    scope: scopeNoLoop
  });
  assert.equal(noLoop.applied, true);
  noLoop = await call('verifierRecoverySignal', { signal: 'non-recoverable-error', scope: scopeNoLoop });
  assert.equal(noLoop.applied, true);
  assert.deepEqual(noLoop.events, []);
  assert.equal(noLoop.state.phase, 'error');

  const scopeIsoA = 'rt-iso-a-' + nonce;
  const scopeIsoB = 'rt-iso-b-' + nonce;
  let isoA = await call('verifierRecoveryCommand', { command: 'rt-iso-a-move-' + nonce, scope: scopeIsoA });
  assert.equal(isoA.issued, true);
  isoA = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: 'rt-iso-action-' + nonce,
    navigationInstruction: 'rt-iso-nav-' + nonce,
    scope: scopeIsoA
  });
  assert.equal(isoA.applied, true);
  assert.equal(isoA.state.phase, 'verification');
  let isoB = await call('verifierRecoveryCommand', { command: 'rt-iso-b-move-' + nonce, scope: scopeIsoB });
  assert.equal(isoB.issued, true);
  assert.equal(isoB.suppressed, false);
  assert.deepEqual(isoB.state.history, ['rt-iso-b-move-' + nonce]);
  isoA = await call('verifierRecoveryCommand', { command: 'rt-iso-a-held-' + nonce, scope: scopeIsoA });
  assert.equal(isoA.issued, false);
  assert.equal(isoA.suppressed, true);
  assert.deepEqual(isoA.state.history, ['rt-iso-a-move-' + nonce]);

  const scopeOff = 'rt-off-' + nonce;
  let off = await call('verifierRecoveryEnabled', { enabled: true, enabeld: true, scope: scopeOff });
  assert.equal(off.enabled, true);
  off = await call('verifierRecoveryCommand', { command: 'rt-off-seed-' + nonce, scope: scopeOff });
  assert.equal(off.issued, true);
  off = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: 'rt-off-action-' + nonce,
    navigationInstruction: 'rt-off-nav-' + nonce,
    scope: scopeOff
  });
  assert.equal(off.applied, true);
  assert.equal(off.state.phase, 'verification');
  off = await call('verifierRecoveryEnabled', { enabled: false, enabeld: false, scope: scopeOff });
  assert.equal(off.enabled, false);
  off = await call('verifierRecoveryCommand', { command: 'rt-off-move-' + nonce, scope: scopeOff });
  assert.equal(off.issued, true);
  assert.equal(off.suppressed, false);
  assert.equal(off.reason, 'controller-disabled');
  assert.deepEqual(off.state.history, ['rt-off-seed-' + nonce]);
  assert.equal(off.state.phase, 'verification');
  off = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'UNCERTAIN', scope: scopeOff });
  assert.equal(off.applied, false);
  assert.equal(off.reason, 'controller-disabled');
  assert.deepEqual(off.events, []);
  assert.deepEqual(off.state.history, ['rt-off-seed-' + nonce]);
  assert.equal(off.state.recoveryCount, 0);
  assert.equal(off.state.loopActive, false);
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const nonce = globalThis.crypto.randomUUID();
  const actionId = 'integ-action-' + nonce;
  const instruction = 'integ-nav-' + nonce;

  const enabledTask = await runTask({
    prompt: 'Execute the verification recovery loop scenario.',
    responses: [
      { tool: 'verifierRecoveryCommand', arguments: { command: 'integ-step-1-' + nonce } },
      { tool: 'verifierRecoverySignal', arguments: { signal: 'begin-verification', stationarity: true, recoveryActionId: actionId, navigationInstruction: instruction } },
      { tool: 'verifierRecoveryCommand', arguments: { command: 'integ-held-' + nonce } },
      { tool: 'verifierRecoverySignal', arguments: { signal: 'outcome', outcode: 'REJECT' } },
      { tool: 'verifierRecoveryCommand', arguments: { command: 'integ-step-2-' + nonce } },
      { tool: 'verifierRecoverySignal', arguments: { signal: 'begin-verification', stationarity: true } },
      { tool: 'verifierRecoverySignal', arguments: { signal: 'outcome', outcode: 'ACCEPTED' } },
      'Completed.'
    ]
  });
  assert.ok(Array.isArray(enabledTask.requests));
  assert.ok(enabledTask.requests.length >= 8, 'expected at least 8 model requests');
  assert.ok(Array.isArray(enabledTask.events));
  const enabledCalls = enabledTask.events.filter((event) => event.type === 'tool/call');
  assert.equal(enabledCalls.length, 7);
  const enabledResults = new Map();
  for (const event of enabledTask.events) {
    if (event.type === 'tool/result' && event.data && event.data.message && typeof event.data.message.toolCallId === 'string') {
      enabledResults.set(event.data.message.toolCallId, event.data.message);
    }
  }
  const enabledPayloads = enabledCalls.map((toolCall) => {
    assert.ok(toolCall.data && typeof toolCall.data.callId === 'string');
    const message = enabledResults.get(toolCall.data.callId);
    assert.ok(message, 'missing tool result for ' + toolCall.data.callId);
    assert.notEqual(message.isError, true);
    return { call: toolCall, message, payload: unwrap(message.content) };
  });
  assert.deepEqual(enabledPayloads.map((entry) => entry.call.data.name), [
    'verifierRecoveryCommand',
    'verifierRecoverySignal',
    'verifierRecoveryCommand',
    'verifierRecoverySignal',
    'verifierRecoveryCommand',
    'verifierRecoverySignal',
    'verifierRecoverySignal'
  ]);
  let payload = enabledPayloads[0].payload;
  assert.equal(payload.issued, true);
  assert.equal(payload.suppressed, false);
  assert.deepEqual(payload.state.history, ['integ-step-1-' + nonce]);
  payload = enabledPayloads[1].payload;
  assert.equal(payload.applied, true);
  assert.equal(payload.reason, 'verification-entered');
  assert.equal(payload.state.phase, 'verification');
  assert.equal(payload.state.recoveryActionId, actionId);
  assert.equal(payload.state.navigationInstruction, instruction);
  payload = enabledPayloads[2].payload;
  assert.equal(payload.issued, false);
  assert.equal(payload.suppressed, true);
  assert.equal(payload.reason, 'stationary-verification');
  assert.deepEqual(payload.state.history, ['integ-step-1-' + nonce]);
  payload = enabledPayloads[3].payload;
  assert.equal(payload.applied, true);
  assert.deepEqual(payload.events.map((event) => event.type), ['recovery-action', 'history-clear', 'navigation-restart']);
  assert.equal(payload.events[0].actionId, actionId);
  assert.equal(payload.events[2].instruction, instruction);
  assert.deepEqual(payload.state.history, []);
  assert.equal(payload.state.loopActive, true);
  assert.equal(payload.state.recoveryCount, 1);
  payload = enabledPayloads[4].payload;
  assert.equal(payload.issued, true);
  assert.deepEqual(payload.state.history, ['integ-step-2-' + nonce]);
  payload = enabledPayloads[5].payload;
  assert.equal(payload.applied, true);
  assert.equal(payload.state.phase, 'verification');
  payload = enabledPayloads[6].payload;
  assert.equal(payload.applied, true);
  assert.equal(payload.events.length, 1);
  assert.equal(payload.events[0].type, 'recovery-loop-exit');
  assert.equal(payload.events[0].reason, 'candidate-accepted');
  assert.equal(payload.state.phase, 'accepted');
  assert.equal(payload.state.loopActive, false);

  const disabledTask = await runTask({
    prompt: 'Execute the disabled verification recovery scenario.',
    responses: [
      { tool: 'verifierRecoveryEnabled', arguments: { enabled: true, enabeld: true } },
      { tool: 'verifierRecoveryCommand', arguments: { command: 'integ-off-seed-' + nonce } },
      { tool: 'verifierRecoverySignal', arguments: { signal: 'begin-verification', stationarity: true, recoveryActionId: 'integ-off-action-' + nonce, navigationInstruction: 'integ-off-nav-' + nonce } },
      { tool: 'verifierRecoveryEnabled', arguments: { enabled: false, enabeld: false } },
      { tool: 'verifierRecoveryCommand', arguments: { command: 'integ-off-move-' + nonce } },
      { tool: 'verifierRecoverySignal', arguments: { signal: 'outcome', outcode: 'UNCERTAIN' } },
      'Completed.'
    ]
  });
  assert.ok(Array.isArray(disabledTask.requests));
  assert.ok(disabledTask.requests.length >= 7, 'expected at least 7 model requests');
  assert.ok(Array.isArray(disabledTask.events));
  const disabledCalls = disabledTask.events.filter((event) => event.type === 'tool/call');
  assert.equal(disabledCalls.length, 6);
  const disabledResults = new Map();
  for (const event of disabledTask.events) {
    if (event.type === 'tool/result' && event.data && event.data.message && typeof event.data.message.toolCallId === 'string') {
      disabledResults.set(event.data.message.toolCallId, event.data.message);
    }
  }
  const disabledPayloads = disabledCalls.map((toolCall) => {
    assert.ok(toolCall.data && typeof toolCall.data.callId === 'string');
    const message = disabledResults.get(toolCall.data.callId);
    assert.ok(message, 'missing tool result for ' + toolCall.data.callId);
    assert.notEqual(message.isError, true);
    return { call: toolCall, message, payload: unwrap(message.content) };
  });
  payload = disabledPayloads[0].payload;
  assert.equal(payload.enabled, true);
  payload = disabledPayloads[1].payload;
  assert.equal(payload.issued, true);
  assert.deepEqual(payload.state.history, ['integ-off-seed-' + nonce]);
  payload = disabledPayloads[2].payload;
  assert.equal(payload.applied, true);
  assert.equal(payload.state.phase, 'verification');
  payload = disabledPayloads[3].payload;
  assert.equal(payload.enabled, false);
  payload = disabledPayloads[4].payload;
  assert.equal(payload.issued, true);
  assert.equal(payload.suppressed, false);
  assert.equal(payload.reason, 'controller-disabled');
  assert.deepEqual(payload.state.history, ['integ-off-seed-' + nonce]);
  assert.equal(payload.state.phase, 'verification');
  payload = disabledPayloads[5].payload;
  assert.equal(payload.applied, false);
  assert.equal(payload.reason, 'controller-disabled');
  assert.deepEqual(payload.events, []);
  assert.deepEqual(payload.state.history, ['integ-off-seed-' + nonce]);
  assert.equal(payload.state.recoveryCount, 0);
  assert.equal(payload.state.loopActive, false);
}

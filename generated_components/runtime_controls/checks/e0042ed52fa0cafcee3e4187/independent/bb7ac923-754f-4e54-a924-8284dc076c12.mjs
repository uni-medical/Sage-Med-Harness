const DISPATCH_TOOL = 'safety-gate-command-dispatch';
const CONTROL_SERVICE = 'safety-gate-command-control';

function readErrorText(error) {
  if (typeof error === 'string') return error;
  if (error && typeof error.message === 'string') return error.message;
  if (Array.isArray(error) && typeof error[0]?.text === 'string') return error[0].text;
  if (error && typeof error.content === 'string') return error.content;
  if (error && Array.isArray(error.content) && typeof error.content[0]?.text === 'string') return error.content[0].text;
  return '';
}

async function executeDispatch(ctx, assert, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: DISPATCH_TOOL, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'missing tool call result for ' + callId);
  return hit.result;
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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const control = ctx.reflect.get(CONTROL_SERVICE);
  assert.ok(control && typeof control.configure === 'function' && typeof control.getState === 'function' && typeof control.replaceSettings === 'function', 'safety gate control service is not available');
  const initial = control.getState();
  const uid = globalThis.crypto.randomUUID();
  try {
    const configured = control.configure({ enabled: true, minClearance: 0.75 });
    assert.equal(configured.ok, true, configured.reason);

    // Host explicitly supplies threshold 0.75; equal clearance must pass untouched.
    const passId = `${uid}-runtime-pass`;
    const passCallId = `${uid}-runtime-call-pass`;
    const passItem = await executeDispatch(ctx, assert, passCallId, {
      commandId: passId,
      velocity: { linear: 0.2, angular: 0 },
      clearanceMeasure: 0.75
    });
    assert.equal(passItem.isError, false, passItem.error?.message);
    assert.equal(passItem.value.accepted, true, 'compliant command must be accepted at threshold');
    assert.equal(passItem.value.suppressed, false, 'compliant command must not be suppressed');
    assert.equal(passItem.value.commandId, passId);
    let state = control.getState();
    assert.equal(state.dispatched.some((entry) => entry.commandId === passId), true, 'compliant command must reach synthetic executor');

    // 0.74 < 0.75 violates host-configured minimum clearance.
    const blockId = `${uid}-runtime-block`;
    const blockCallId = `${uid}-runtime-call-block`;
    const blockItem = await executeDispatch(ctx, assert, blockCallId, {
      commandId: blockId,
      velocity: { linear: 0.2, angular: 0 },
      clearanceMeasure: 0.74
    });
    assert.equal(blockItem.isError, true, 'violating command must be stopped before execution');
    const blockText = readErrorText(blockItem.error);
    assert.ok(blockText.includes('safety-gate-command'), 'guard error must identify safety-gate-command: ' + blockText);
    state = control.getState();
    assert.equal(state.dispatched.some((entry) => entry.commandId === blockId), false, 'blocked command must not reach synthetic executor');

    // Host boolean judgement: false violates clearance, true meets clearance.
    const judgementBlockId = `${uid}-judgement-block`;
    const judgementBlockCallId = `${uid}-judgement-call-block`;
    const judgementBlockItem = await executeDispatch(ctx, assert, judgementBlockCallId, {
      commandId: judgementBlockId,
      velocity: { linear: 0.1, angular: 0.1 },
      clearanceJudgement: false
    });
    assert.equal(judgementBlockItem.isError, true, 'false clearance judgement must block command');
    state = control.getState();
    assert.equal(state.dispatched.some((entry) => entry.commandId === judgementBlockId), false, 'judgement-blocked command must not reach synthetic executor');

    const judgementPassId = `${uid}-judgement-pass`;
    const judgementPassCallId = `${uid}-judgement-call-pass`;
    const judgementPassItem = await executeDispatch(ctx, assert, judgementPassCallId, {
      commandId: judgementPassId,
      velocity: { linear: 0.1, angular: 0.1 },
      clearanceJudgement: true
    });
    assert.equal(judgementPassItem.isError, false, judgementPassItem.error?.message);
    assert.equal(judgementPassItem.value.accepted, true, 'true clearance judgement must allow command');
    state = control.getState();
    assert.equal(state.dispatched.some((entry) => entry.commandId === judgementPassId), true, 'judgement-passed command must reach synthetic executor');

    const missingClearanceId = `${uid}-missing-clearance`;
    const missingClearanceCallId = `${uid}-missing-clearance-call`;
    const missingClearanceItem = await executeDispatch(ctx, assert, missingClearanceCallId, {
      commandId: missingClearanceId,
      velocity: { linear: 0.1, angular: 0 }
    });
    assert.equal(missingClearanceItem.isError, true, 'missing clearance information must fail closed');

    const noThresholdConfig = control.replaceSettings({ enabled: true });
    assert.equal(noThresholdConfig.ok, true, noThresholdConfig.reason);
    const noThresholdId = `${uid}-no-threshold`;
    const noThresholdCallId = `${uid}-no-threshold-call`;
    const noThresholdItem = await executeDispatch(ctx, assert, noThresholdCallId, {
      commandId: noThresholdId,
      velocity: { linear: 0.1, angular: 0 },
      clearanceMeasure: 0.75
    });
    assert.equal(noThresholdItem.isError, true, 'missing host minClearance must fail closed');

    const noEnabledConfig = control.replaceSettings({});
    assert.equal(noEnabledConfig.ok, true, noEnabledConfig.reason);
    const noEnabledId = `${uid}-no-enabled`;
    const noEnabledCallId = `${uid}-no-enabled-call`;
    const noEnabledItem = await executeDispatch(ctx, assert, noEnabledCallId, {
      commandId: noEnabledId,
      velocity: { linear: 0.1, angular: 0 },
      clearanceJudgement: true
    });
    assert.equal(noEnabledItem.isError, true, 'missing host enabled configuration must fail closed');

    // Disabling the control lets the previously violating command through.
    const disabled = control.configure({ enabled: false });
    assert.equal(disabled.ok, true, disabled.reason);
    const releasedId = `${uid}-runtime-released`;
    const releasedCallId = `${uid}-runtime-call-released`;
    const releasedItem = await executeDispatch(ctx, assert, releasedCallId, {
      commandId: releasedId,
      velocity: { linear: 0.2, angular: 0 },
      clearanceMeasure: 0.74
    });
    assert.equal(releasedItem.isError, false, releasedItem.error?.message);
    assert.equal(releasedItem.value.accepted, true, 'disabled gate must allow previously violating command');
    assert.equal(releasedItem.value.suppressed, false, 'disabled gate must not suppress command');
    state = control.getState();
    assert.equal(state.dispatched.some((entry) => entry.commandId === releasedId), true, 'disabled gate must let previously violating command reach synthetic executor');
  } finally {
    control.replaceSettings({ enabled: initial.enabled, minClearance: initial.minClearance });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const control = ctx.reflect.get(CONTROL_SERVICE);
  assert.ok(control && typeof control.configure === 'function' && typeof control.getState === 'function' && typeof control.replaceSettings === 'function', 'safety gate control service is not available');
  const initial = control.getState();
  const uid = globalThis.crypto.randomUUID();
  try {
    const configured = control.configure({ enabled: true, minClearance: 0.6 });
    assert.equal(configured.ok, true, configured.reason);

    const allowedId = `${uid}-integration-allowed`;
    const allowedResult = await runTask({
      prompt: 'Submit the requested synthetic velocity command once and then confirm completion.',
      responses: [
        {
          tool: DISPATCH_TOOL,
          arguments: {
            commandId: allowedId,
            velocity: { linear: 0.15, angular: 0.05 },
            clearanceMeasure: 0.6
          }
        },
        '完成确认'
      ]
    });
    assert.ok(Array.isArray(allowedResult.requests) && allowedResult.requests.length >= 2, 'expected at least two requests in the allowed task');
    const allowedCall = allowedResult.events.find((event) => event.type === 'tool/call' && event.data?.name === DISPATCH_TOOL);
    assert.ok(allowedCall?.data?.callId, 'missing tool/call event for allowed command');
    const allowedMessage = allowedResult.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === allowedCall.data.callId)?.data?.message;
    assert.ok(allowedMessage, 'missing tool/result event for allowed command');
    assert.notEqual(allowedMessage.isError, true, 'compliant command should not be rejected');
    const allowedPayload = unwrap(allowedMessage.content);
    assert.equal(allowedPayload.accepted, true, 'compliant command should be accepted');
    assert.equal(allowedPayload.commandId, allowedId);
    let current = control.getState();
    assert.equal(current.dispatched.some((entry) => entry.commandId === allowedId), true, 'compliant command should reach synthetic executor');

    const blockedId = `${uid}-integration-blocked`;
    const blockedResult = await runTask({
      prompt: 'Submit the requested synthetic velocity command once and then confirm completion.',
      responses: [
        {
          tool: DISPATCH_TOOL,
          arguments: {
            commandId: blockedId,
            velocity: { linear: 0.15, angular: 0.05 },
            clearanceMeasure: 0.59
          }
        },
        '完成确认'
      ]
    });
    assert.ok(Array.isArray(blockedResult.requests) && blockedResult.requests.length >= 2, 'expected at least two requests in the blocked task');
    const blockedCall = blockedResult.events.find((event) => event.type === 'tool/call' && event.data?.name === DISPATCH_TOOL);
    assert.ok(blockedCall?.data?.callId, 'missing tool/call event for blocked command');
    const blockedMessage = blockedResult.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === blockedCall.data.callId)?.data?.message;
    assert.ok(blockedMessage, 'missing tool/result event for blocked command');
    assert.equal(blockedMessage.isError, true, 'violating command must be rejected before execution');
    const blockedText = readErrorText(blockedMessage.content);
    assert.ok(blockedText.includes('safety-gate-command'), 'guard error must identify safety-gate-command: ' + blockedText);
    current = control.getState();
    assert.equal(current.dispatched.some((entry) => entry.commandId === blockedId), false, 'blocked command must not reach synthetic executor');

    const disabled = control.configure({ enabled: false });
    assert.equal(disabled.ok, true, disabled.reason);
    const releasedId = `${uid}-integration-released`;
    const releasedResult = await runTask({
      prompt: 'Submit the requested synthetic velocity command once and then confirm completion.',
      responses: [
        {
          tool: DISPATCH_TOOL,
          arguments: {
            commandId: releasedId,
            velocity: { linear: 0.15, angular: 0.05 },
            clearanceMeasure: 0.59
          }
        },
        '完成确认'
      ]
    });
    assert.ok(Array.isArray(releasedResult.requests) && releasedResult.requests.length >= 2, 'expected at least two requests in the released task');
    const releasedCall = releasedResult.events.find((event) => event.type === 'tool/call' && event.data?.name === DISPATCH_TOOL);
    assert.ok(releasedCall?.data?.callId, 'missing tool/call event for released command');
    const releasedMessage = releasedResult.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === releasedCall.data.callId)?.data?.message;
    assert.ok(releasedMessage, 'missing tool/result event for released command');
    assert.notEqual(releasedMessage.isError, true, 'disabled gate must allow previously violating command');
    const releasedPayload = unwrap(releasedMessage.content);
    assert.equal(releasedPayload.accepted, true, 'disabled gate should accept previously violating command');
    assert.equal(releasedPayload.commandId, releasedId);
    current = control.getState();
    assert.equal(current.dispatched.some((entry) => entry.commandId === releasedId), true, 'disabled gate should let previously violating command reach synthetic executor');
  } finally {
    control.replaceSettings({ enabled: initial.enabled, minClearance: initial.minClearance });
  }
}

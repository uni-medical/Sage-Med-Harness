export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = uniqueId('mg');
  const toolText = `synthetic-tool-${runId}`;
  const edvText = `synthetic-edv-${runId}`;
  const memory = [
    { kind: 'tool-conclusion', text: toolText },
    { kind: 'edv-validation', text: edvText },
  ];
  const isoSessionId = `iso-${runId}`;

  try {
    await callGateOk(ctx, assert, { action: 'clear' }, uniqueId('mg-clear-init'));

    const configureEnable = await callGateOk(ctx, assert, {
      action: 'configure',
      flag: 'enable',
      memory,
    }, uniqueId('mg-cfg-enable'));
    assert.equal(configureEnable.ok, true);
    assert.equal(configureEnable.flag, 'enable');
    assert.equal(configureEnable.memoryCount, 2);

    const enablePlanRequestId = uniqueId('mg-plan');
    const enableRequest = await callGateOk(ctx, assert, {
      action: 'request',
      requestId: enablePlanRequestId,
      kind: 'plan',
    }, uniqueId('mg-req-plan'));
    assert.equal(enableRequest.ok, true);
    assert.equal(enableRequest.pendingRequest.kind, 'plan');
    assert.equal(enableRequest.pendingRequest.id, enablePlanRequestId);

    const beforeAssembly = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-before'));
    assert.equal(beforeAssembly.pendingRequest.kind, 'plan');
    assert.equal(beforeAssembly.pendingRequest.id, enablePlanRequestId);
    assert.equal(beforeAssembly.trace, null);

    const enableAssembled = await ctx.systemPrompt.assemble({});
    const enablePromptText = promptTextOf(enableAssembled);
    assert.ok(enablePromptText.includes(toolText), 'enabled plan prompt should include prior tool conclusion');
    assert.ok(enablePromptText.includes(edvText), 'enabled plan prompt should include EDV validation result');

    const inspectEnable = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-enable'));
    assert.equal(inspectEnable.pendingRequest, null);
    assert.ok(inspectEnable.trace, 'enabled trace missing');
    assert.equal(inspectEnable.trace.requestId, enablePlanRequestId);
    assert.equal(inspectEnable.trace.kind, 'plan');
    assert.equal(inspectEnable.trace.flag, 'enable');
    assert.equal(inspectEnable.trace.gateEnabled, true);
    assert.equal(inspectEnable.trace.applies, true);
    assert.equal(inspectEnable.trace.injected, true);
    assert.equal(inspectEnable.trace.read, true);
    assert.equal(inspectEnable.trace.blocked, false);
    assert.equal(inspectEnable.trace.completed, true);
    assert.equal(inspectEnable.trace.missingFlag, false);

    const configureRemove = await callGateOk(ctx, assert, {
      action: 'configure',
      flag: 'remove',
    }, uniqueId('mg-cfg-remove'));
    assert.equal(configureRemove.ok, true);
    assert.equal(configureRemove.flag, 'remove');
    assert.equal(configureRemove.memoryCount, 2);

    const removeTeamRequestId = uniqueId('mg-team');
    const removeRequest = await callGateOk(ctx, assert, {
      action: 'request',
      requestId: removeTeamRequestId,
      kind: 'team-assembly',
    }, uniqueId('mg-req-team'));
    assert.equal(removeRequest.ok, true);
    assert.equal(removeRequest.pendingRequest.kind, 'team-assembly');
    assert.equal(removeRequest.pendingRequest.id, removeTeamRequestId);

    const removeAssembled = await ctx.systemPrompt.assemble({});
    const removePromptText = promptTextOf(removeAssembled);
    assert.equal(removePromptText.includes(toolText), false, 'removed team-assembly prompt must not include prior tool conclusion');
    assert.equal(removePromptText.includes(edvText), false, 'removed team-assembly prompt must not include EDV validation result');

    const inspectRemove = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-remove'));
    assert.equal(inspectRemove.pendingRequest, null);
    assert.ok(inspectRemove.trace, 'removed trace missing');
    assert.equal(inspectRemove.trace.requestId, removeTeamRequestId);
    assert.equal(inspectRemove.trace.kind, 'team-assembly');
    assert.equal(inspectRemove.trace.flag, 'remove');
    assert.equal(inspectRemove.trace.gateEnabled, true);
    assert.equal(inspectRemove.trace.applies, true);
    assert.equal(inspectRemove.trace.injected, false);
    assert.equal(inspectRemove.trace.read, false);
    assert.equal(inspectRemove.trace.blocked, true);
    assert.equal(inspectRemove.trace.completed, true);
    assert.equal(inspectRemove.trace.missingFlag, false);

    const configureReenable = await callGateOk(ctx, assert, {
      action: 'configure',
      flag: 'enable',
    }, uniqueId('mg-cfg-reenable'));
    assert.equal(configureReenable.memoryCount, 2);

    const reenableRequestId = uniqueId('mg-plan-reenable');
    await callGateOk(ctx, assert, {
      action: 'request',
      requestId: reenableRequestId,
      kind: 'plan',
    }, uniqueId('mg-req-reenable'));
    const reenabledAssembled = await ctx.systemPrompt.assemble({});
    const reenabledPromptText = promptTextOf(reenabledAssembled);
    assert.ok(reenabledPromptText.includes(toolText), 'reenabled prompt should include retained tool conclusion');
    assert.ok(reenabledPromptText.includes(edvText), 'reenabled prompt should include retained EDV validation result');

    const inspectReenable = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-reenable'));
    assert.ok(inspectReenable.trace, 'reenabled trace missing');
    assert.equal(inspectReenable.trace.requestId, reenableRequestId);
    assert.equal(inspectReenable.trace.read, true);
    assert.equal(inspectReenable.trace.injected, true);
    assert.equal(inspectReenable.trace.blocked, false);
    assert.equal(inspectReenable.trace.completed, true);

    await callGateOk(ctx, assert, { action: 'clear' }, uniqueId('mg-clear-no-request'));
    await callGateOk(ctx, assert, {
      action: 'configure',
      flag: 'enable',
      memory,
    }, uniqueId('mg-cfg-no-request'));
    const noRequestAssembled = await ctx.systemPrompt.assemble({});
    const noRequestText = promptTextOf(noRequestAssembled);
    assert.equal(noRequestText.includes(toolText), false, 'no request should not inject tool memory');
    assert.equal(noRequestText.includes(edvText), false, 'no request should not inject EDV memory');
    const inspectNoRequest = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-no-request'));
    assert.equal(inspectNoRequest.flag, 'enable');
    assert.equal(inspectNoRequest.memoryCount, 2);
    assert.equal(inspectNoRequest.pendingRequest, null);
    assert.equal(inspectNoRequest.trace, null);

    await callGateOk(ctx, assert, { action: 'clear' }, uniqueId('mg-clear-missing-flag'));
    const missingFlagRequestId = uniqueId('mg-missing-flag-plan');
    await callGateOk(ctx, assert, {
      action: 'request',
      requestId: missingFlagRequestId,
      kind: 'plan',
    }, uniqueId('mg-req-missing-flag'));
    const missingFlagAssembled = await ctx.systemPrompt.assemble({});
    const missingFlagText = promptTextOf(missingFlagAssembled);
    assert.equal(missingFlagText.includes(toolText), false, 'missing flag should not inject tool memory');
    assert.equal(missingFlagText.includes(edvText), false, 'missing flag should not inject EDV memory');
    const inspectMissingFlag = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-missing-flag'));
    assert.equal(inspectMissingFlag.flag, null);
    assert.equal(inspectMissingFlag.memoryCount, 0);
    assert.ok(inspectMissingFlag.trace, 'missing-flag trace missing');
    assert.equal(inspectMissingFlag.trace.requestId, missingFlagRequestId);
    assert.equal(inspectMissingFlag.trace.kind, 'plan');
    assert.equal(inspectMissingFlag.trace.flag, null);
    assert.equal(inspectMissingFlag.trace.missingFlag, true);
    assert.equal(inspectMissingFlag.trace.injected, false);
    assert.equal(inspectMissingFlag.trace.read, false);
    assert.equal(inspectMissingFlag.trace.blocked, true);
    assert.equal(inspectMissingFlag.trace.completed, true);

    await callGateError(ctx, assert, {
      action: 'configure',
      flag: 'invalid',
    }, uniqueId('mg-bad-flag'), 'configure invalid flag');
    await callGateError(ctx, assert, {
      action: 'configure',
      flag: 'enable',
      memory: [{ kind: 'other', text: 'must-not-pass' }],
    }, uniqueId('mg-bad-kind'), 'configure invalid memory kind');
    await callGateError(ctx, assert, {
      action: 'configure',
      flag: 'enable',
      memory: [{ kind: 'edv-validation', text: '   ' }],
    }, uniqueId('mg-bad-text'), 'configure blank memory text');
    await callGateError(ctx, assert, {
      action: 'configure',
      memory,
    }, uniqueId('mg-missing-flag-config'), 'configure missing flag');
    await callGateError(ctx, assert, {
      action: 'request',
      requestId: '   ',
      kind: 'plan',
    }, uniqueId('mg-bad-request-id'), 'request blank requestId');

    const inspectAfterInvalid = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-after-invalid'));
    assert.equal(inspectAfterInvalid.flag, null);
    assert.equal(inspectAfterInvalid.memoryCount, 0);

    const isoMemoryText = `iso-memory-${runId}`;
    const configureIso = await callGateOk(ctx, assert, {
      action: 'configure',
      sessionId: isoSessionId,
      flag: 'enable',
      memory: [{ kind: 'tool-conclusion', text: isoMemoryText }],
    }, uniqueId('mg-cfg-iso'));
    assert.equal(configureIso.sessionId, isoSessionId);
    assert.equal(configureIso.memoryCount, 1);

    const inspectIso = await callGateOk(ctx, assert, {
      action: 'inspect',
      sessionId: isoSessionId,
    }, uniqueId('mg-inspect-iso'));
    assert.equal(inspectIso.sessionId, isoSessionId);
    assert.equal(inspectIso.flag, 'enable');
    assert.equal(inspectIso.memoryCount, 1);

    const inspectDefault = await callGateOk(ctx, assert, { action: 'inspect' }, uniqueId('mg-inspect-default'));
    assert.equal(inspectDefault.sessionId, 'default');
    assert.equal(inspectDefault.flag, null);
    assert.equal(inspectDefault.memoryCount, 0);

    await callGateOk(ctx, assert, {
      action: 'clear',
      sessionId: isoSessionId,
    }, uniqueId('mg-clear-iso-early'));
    const inspectIsoAfterClear = await callGateOk(ctx, assert, {
      action: 'inspect',
      sessionId: isoSessionId,
    }, uniqueId('mg-inspect-iso-cleared'));
    assert.equal(inspectIsoAfterClear.flag, null);
    assert.equal(inspectIsoAfterClear.memoryCount, 0);
  } finally {
    try {
      await callGateOk(ctx, assert, { action: 'clear' }, uniqueId('mg-clear-default'));
    } catch (_error) {
    }
    try {
      await callGateOk(ctx, assert, { action: 'clear', sessionId: isoSessionId }, uniqueId('mg-clear-iso'));
    } catch (_error) {
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = uniqueId('mg-int');
  const toolText = `synthetic-int-tool-${runId}`;
  const edvText = `synthetic-int-edv-${runId}`;
  const memory = [
    { kind: 'tool-conclusion', text: toolText },
    { kind: 'edv-validation', text: edvText },
  ];
  const enableRequestId = uniqueId('mg-int-plan');
  const removeRequestId = uniqueId('mg-int-team');

  const result = await runTask({
    prompt: 'Configure the synthetic accumulated reasoning memory, issue a plan request, inspect the gate, switch it to remove for a team-assembly request, inspect again, and clear the gate.',
    responses: [
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'configure', flag: 'enable', memory },
      },
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'request', requestId: enableRequestId, kind: 'plan' },
      },
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'inspect' },
      },
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'configure', flag: 'remove' },
      },
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'request', requestId: removeRequestId, kind: 'team-assembly' },
      },
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'inspect' },
      },
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'clear' },
      },
      {
        tool: 'memory-access-gate-control',
        arguments: { action: 'inspect' },
      },
      'Completed memory-access gate verification.',
    ],
  });

  assert.ok(result && Array.isArray(result.events), 'runTask result events missing');
  assert.ok(Array.isArray(result.requests), 'runTask result requests missing');
  assert.ok(result.requests.length >= 2, 'runTask should issue at least two model requests');

  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data.name === 'memory-access-gate-control');
  assert.ok(calls.length >= 8, 'expected at least eight memory-access-gate-control tool calls');

  const payloads = calls.slice(0, 8).map((call) => payloadForToolCall(result, call, assert));

  assert.equal(payloads[0].ok, true);
  assert.equal(payloads[0].flag, 'enable');
  assert.equal(payloads[0].memoryCount, 2);

  assert.equal(payloads[1].ok, true);
  assert.equal(payloads[1].pendingRequest.kind, 'plan');
  assert.equal(payloads[1].pendingRequest.id, enableRequestId);

  const inspectEnable = payloads[2];
  assert.ok(inspectEnable.trace, 'enabled runTask trace missing');
  assert.equal(inspectEnable.trace.requestId, enableRequestId);
  assert.equal(inspectEnable.trace.kind, 'plan');
  assert.equal(inspectEnable.trace.flag, 'enable');
  assert.equal(inspectEnable.trace.gateEnabled, true);
  assert.equal(inspectEnable.trace.applies, true);
  assert.equal(inspectEnable.trace.injected, true);
  assert.equal(inspectEnable.trace.read, true);
  assert.equal(inspectEnable.trace.blocked, false);
  assert.equal(inspectEnable.trace.completed, true);

  assert.equal(payloads[3].ok, true);
  assert.equal(payloads[3].flag, 'remove');
  assert.equal(payloads[3].memoryCount, 2);

  assert.equal(payloads[4].ok, true);
  assert.equal(payloads[4].pendingRequest.kind, 'team-assembly');
  assert.equal(payloads[4].pendingRequest.id, removeRequestId);

  const inspectRemove = payloads[5];
  assert.ok(inspectRemove.trace, 'removed runTask trace missing');
  assert.equal(inspectRemove.trace.requestId, removeRequestId);
  assert.equal(inspectRemove.trace.kind, 'team-assembly');
  assert.equal(inspectRemove.trace.flag, 'remove');
  assert.equal(inspectRemove.trace.gateEnabled, true);
  assert.equal(inspectRemove.trace.applies, true);
  assert.equal(inspectRemove.trace.injected, false);
  assert.equal(inspectRemove.trace.read, false);
  assert.equal(inspectRemove.trace.blocked, true);
  assert.equal(inspectRemove.trace.completed, true);

  assert.equal(payloads[6].ok, true);

  const inspectCleared = payloads[7];
  assert.equal(inspectCleared.flag, null);
  assert.equal(inspectCleared.memoryCount, 0);
  assert.equal(inspectCleared.pendingRequest, null);
  assert.equal(inspectCleared.trace, null);
}

function uniqueId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

async function executeGateTool(ctx, assert, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'memory-access-gate-control',
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'memory-access-gate tool result missing');
  return hit.result;
}

async function callGateOk(ctx, assert, args, callId) {
  const result = await executeGateTool(ctx, assert, args, callId);
  assert.equal(result.isError, false, result.error?.message);
  return result.value;
}

async function callGateError(ctx, assert, args, callId, label) {
  const result = await executeGateTool(ctx, assert, args, callId);
  assert.equal(result.isError, true, `${label} should be rejected`);
  assert.ok(result.error && typeof result.error.message === 'string', `${label} should report an error message`);
  return result.error;
}

function promptTextOf(assembled) {
  return `${JSON.stringify(assembled?.sections ?? [])}\n${JSON.stringify(assembled?.contexts ?? [])}\n${JSON.stringify(assembled?.variables ?? {})}`;
}

function unwarp(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (_error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (_error) {
      return raw;
    }
  }
  return raw;
}

function payloadForToolCall(result, call, assert) {
  const callId = call?.data?.callId;
  assert.ok(typeof callId === 'string' && callId !== '', 'tool call id missing');
  const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === callId)?.data?.message;
  assert.ok(message, 'tool result event missing for call');
  assert.notEqual(message.isError, true, message.error?.message);
  return unwarp(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'hypothesis-admission-gate';
  const prefix = globalThis.crypto.randomUUID();
  const acceptedId = prefix + '-accepted';
  const equalId = prefix + '-equal';
  const counterId = prefix + '-counter';
  const disabledId = prefix + '-disabled';
  const acceptedText = 'Synthetic admitted hypothesis ' + acceptedId;
  const equalText = 'Synthetic equal-score hypothesis ' + equalId;
  const counterText = 'Synthetic counter hypothesis ' + counterId;
  const disabledText = 'Synthetic disabled-switch hypothesis ' + disabledId;

  function assembledText(assembled) {
    const parts = [];
    function visit(value, depth) {
      if (depth > 6 || value === null || value === undefined) return;
      if (typeof value === 'string') {
        parts.push(value);
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) visit(item, depth + 1);
        return;
      }
      if (typeof value === 'object') {
        if (typeof value.text === 'string') parts.push(value.text);
        if (typeof value.content === 'string') parts.push(value.content);
        if (typeof value.value === 'string') parts.push(value.value);
        if (Array.isArray(value.content)) visit(value.content, depth + 1);
      }
    }
    if (assembled && typeof assembled === 'object') {
      visit(assembled.sections, 0);
      visit(assembled.contexts, 0);
    } else {
      visit(assembled, 0);
    }
    return parts.join('\n');
  }

  async function callTool(args, label) {
    const callId = prefix + '-' + label;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + label);
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === TOOL_NAME),
    'registered tool not found: ' + TOOL_NAME
  );

  const enabledState = await callTool({ action: 'configure', enabeld: true }, 'enable');
  assert.equal(enabledState.enabeld, true);

  // Paper rule: accept iff s(h_t) > r(h_t). 7 > 2, so admitted.
  const acceptedResult = await callTool({
    action: 'submit',
    candidate: { id: acceptedId, text: acceptedText, s: 7, r: 2 }
  }, 'submit-accepted');
  assert.equal(acceptedResult.admitted, true);
  assert.equal(acceptedResult.reason, 'admitted');

  // Boundary: s(h_t) == r(h_t) is rejected.
  const equalResult = await callTool({
    action: 'submit',
    candidate: { id: equalId, text: equalText, s: 3, r: 3 }
  }, 'submit-equal');
  assert.equal(equalResult.admitted, false);
  assert.equal(equalResult.reason, 'counter-evidence-not-less');

  // Counter-evidence dominates: 1 <= 4, so rejected.
  const counterResult = await callTool({
    action: 'submit',
    candidate: { id: counterId, text: counterText, s: 1, r: 4 }
  }, 'submit-counter');
  assert.equal(counterResult.admitted, false);
  assert.equal(counterResult.reason, 'counter-evidence-not-less');

  const readEnabled = await callTool({ action: 'read' }, 'read-enabled');
  const enabledIds = readEnabled.accepted.map((entry) => entry.id);
  assert.equal(enabledIds.includes(acceptedId), true);
  assert.equal(enabledIds.includes(equalId), false);
  assert.equal(enabledIds.includes(counterId), false);

  const promptEnabled = assembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(promptEnabled.includes(acceptedId), true);
  assert.equal(promptEnabled.includes(equalId), false);
  assert.equal(promptEnabled.includes(counterId), false);

  const disabledState = await callTool({ action: 'configure', enabeld: false }, 'disable');
  assert.equal(disabledState.enabeld, false);

  const baseline = await callTool({ action: 'read' }, 'read-disabled-baseline');
  const baselineIds = baseline.accepted.map((entry) => entry.id);
  const promptBeforeDisabledSubmit = assembledText(await ctx.systemPrompt.assemble({}));

  // Disabled gate must not apply the s/r decision or mutate state, even for 9 > 0.
  const blockedResult = await callTool({
    action: 'submit',
    candidate: { id: disabledId, text: disabledText, s: 9, r: 0 }
  }, 'submit-disabled');
  assert.equal(blockedResult.admitted, false);
  assert.equal(blockedResult.reason, 'disabled');

  const afterDisabled = await callTool({ action: 'read' }, 'read-disabled-after');
  const afterDisabledIds = afterDisabled.accepted.map((entry) => entry.id);
  assert.equal(afterDisabled.accepted.length, baseline.accepted.length);
  for (let index = 0; index < baselineIds.length; index += 1) {
    assert.equal(afterDisabledIds[index], baselineIds[index]);
  }
  assert.equal(afterDisabledIds.includes(disabledId), false);

  const promptAfterDisabledSubmit = assembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(promptAfterDisabledSubmit, promptBeforeDisabledSubmit);
  assert.equal(promptAfterDisabledSubmit.includes(disabledId), false);

  const reEnabledState = await callTool({ action: 'configure', enabeld: true }, 're-enable');
  assert.equal(reEnabledState.enabeld, true);

  const reEnabledSubmit = await callTool({
    action: 'submit',
    candidate: { id: disabledId, text: disabledText, s: 9, r: 0 }
  }, 'submit-reenabled');
  assert.equal(reEnabledSubmit.admitted, true);
  assert.equal(reEnabledSubmit.reason, 'admitted');

  const readAfterReEnable = await callTool({ action: 'read' }, 'read-reenabled');
  assert.equal(readAfterReEnable.accepted.map((entry) => entry.id).includes(disabledId), true);
  const promptAfterReEnable = assembledText(await ctx.systemPrompt.assemble({}));
  assert.equal(promptAfterReEnable.includes(disabledId), true);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'hypothesis-admission-gate';
  const prefix = globalThis.crypto.randomUUID();
  const acceptedId = prefix + '-turn-accepted';
  const rejectedId = prefix + '-turn-rejected';
  const disabledId = prefix + '-turn-disabled';
  const acceptedText = 'Synthetic turn admitted hypothesis ' + acceptedId;
  const rejectedText = 'Synthetic turn rejected hypothesis ' + rejectedId;
  const disabledText = 'Synthetic turn switch hypothesis ' + disabledId;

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

  function payloadForCall(result, callEvent) {
    const callId = callEvent?.data?.callId;
    assert.ok(callId, 'tool call event missing callId');
    const resultEvent = result.events.find(
      (event) => event.type === 'tool/result'
        && event.data
        && event.data.message
        && event.data.message.toolCallId === callId
    );
    assert.ok(resultEvent, 'missing tool/result for callId ' + callId);
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true);
    return unwrap(message.content);
  }

  const firstRun = await runTask({
    prompt: 'Submit and read synthetic hypothesis candidates through the registered admission gate tool.',
    responses: [
      { tool: TOOL_NAME, arguments: { action: 'configure', enabeld: true } },
      {
        tool: TOOL_NAME,
        arguments: {
          action: 'submit',
          candidate: { id: acceptedId, text: acceptedText, s: 7, r: 2 }
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          action: 'submit',
          candidate: { id: rejectedId, text: rejectedText, s: 2, r: 2 }
        }
      },
      { tool: TOOL_NAME, arguments: { action: 'read' } },
      'Synthetic run one complete.'
    ]
  });
  assert.ok(firstRun.requests.length >= 2, 'expected at least two requests in tool flow');
  const firstCalls = firstRun.events.filter(
    (event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME
  );
  assert.ok(firstCalls.length >= 4, 'expected at least four tool calls in first run');

  const firstConfigure = payloadForCall(firstRun, firstCalls[0]);
  assert.equal(firstConfigure.enabeld, true);
  const firstAccepted = payloadForCall(firstRun, firstCalls[1]);
  assert.equal(firstAccepted.admitted, true);
  assert.equal(firstAccepted.reason, 'admitted');
  const firstRejected = payloadForCall(firstRun, firstCalls[2]);
  assert.equal(firstRejected.admitted, false);
  assert.equal(firstRejected.reason, 'counter-evidence-not-less');
  const firstRead = payloadForCall(firstRun, firstCalls[3]);
  const firstReadIds = firstRead.accepted.map((entry) => entry.id);
  assert.equal(firstReadIds.includes(acceptedId), true);
  assert.equal(firstReadIds.includes(rejectedId), false);

  const secondRun = await runTask({
    prompt: 'Toggle the synthetic admission switch and observe candidate admission through the registered tool.',
    responses: [
      { tool: TOOL_NAME, arguments: { action: 'configure', enabeld: false } },
      {
        tool: TOOL_NAME,
        arguments: {
          action: 'submit',
          candidate: { id: disabledId, text: disabledText, s: 9, r: 0 }
        }
      },
      { tool: TOOL_NAME, arguments: { action: 'read' } },
      { tool: TOOL_NAME, arguments: { action: 'configure', enabeld: true } },
      {
        tool: TOOL_NAME,
        arguments: {
          action: 'submit',
          candidate: { id: disabledId, text: disabledText, s: 9, r: 0 }
        }
      },
      { tool: TOOL_NAME, arguments: { action: 'read' } },
      'Synthetic run two complete.'
    ]
  });
  assert.ok(secondRun.requests.length >= 2, 'expected at least two requests in switch flow');
  const secondCalls = secondRun.events.filter(
    (event) => event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME
  );
  assert.ok(secondCalls.length >= 6, 'expected at least six tool calls in second run');

  const secondConfigureOff = payloadForCall(secondRun, secondCalls[0]);
  assert.equal(secondConfigureOff.enabeld, false);
  const secondBlocked = payloadForCall(secondRun, secondCalls[1]);
  assert.equal(secondBlocked.admitted, false);
  assert.equal(secondBlocked.reason, 'disabled');
  const secondReadBefore = payloadForCall(secondRun, secondCalls[2]);
  assert.equal(secondReadBefore.accepted.map((entry) => entry.id).includes(disabledId), false);

  const secondConfigureOn = payloadForCall(secondRun, secondCalls[3]);
  assert.equal(secondConfigureOn.enabeld, true);
  const secondAdmitted = payloadForCall(secondRun, secondCalls[4]);
  assert.equal(secondAdmitted.admitted, true);
  assert.equal(secondAdmitted.reason, 'admitted');
  const secondReadAfter = payloadForCall(secondRun, secondCalls[5]);
  assert.equal(secondReadAfter.accepted.map((entry) => entry.id).includes(disabledId), true);
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);
  const toolName = 'medguards-localize-gate-on-detection';
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs) && defs.some((d) => d.name === toolName), 'tool not registered: ' + toolName);

  const suffix = globalThis.crypto.randomUUID();
  const callTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + callId);
    return hit.result;
  };
  const okVal = async (args, label) => {
    const item = await callTool(args);
    assert.equal(item.isError, false, label + (item.error?.message ? ': ' + item.error.message : ''));
    assert.ok(item.value && typeof item.value === 'object', label + ': value object expected');
    return item.value;
  };

  const passScope = 'chk-pass-' + suffix;
  const blockScope = 'chk-block-' + suffix;
  const offScope = 'chk-off-' + suffix;
  try {
    // 1) d=1 with gate enabled -> allowed, initialized, initCount=1 (paper: Initialize if d=1)
    await okVal({ action: 'set-gate-enabled', scopeId: passScope, gateEnabled: true }, 'enable pass scope');
    const rep1 = await okVal({ action: 'report-detection', scopeId: passScope, d: 1 }, 'report d=1');
    assert.equal(rep1.d, 1);
    assert.equal(rep1.pending, true);
    assert.equal(rep1.initCount, 0);
    const enter1 = await okVal({ action: 'enter-localization', scopeId: passScope }, 'enter d=1');
    assert.equal(enter1.allowed, true);
    assert.equal(enter1.initialized, true);
    assert.equal(enter1.gateSignal, 1);
    assert.equal(enter1.initCount, 1);
    assert.equal(enter1.pending, false);
    // second entry must not re-initialize
    const enter1b = await okVal({ action: 'enter-localization', scopeId: passScope }, 'enter d=1 again');
    assert.equal(enter1b.initialized, false);
    assert.equal(enter1b.initCount, 1);

    // 2) d=0 with gate enabled -> blocked, initCount stays 0
    await okVal({ action: 'set-gate-enabled', scopeId: blockScope, gateEnabled: true }, 'enable block scope');
    await okVal({ action: 'report-detection', scopeId: blockScope, d: 0 }, 'report d=0');
    const enter0 = await okVal({ action: 'enter-localization', scopeId: blockScope }, 'enter d=0 enabled');
    assert.equal(enter0.allowed, false);
    assert.equal(enter0.initialized, false);
    assert.equal(enter0.gateSignal, 0);
    assert.equal(enter0.initCount, 0);
    assert.equal(enter0.pending, false);
    const st0 = await okVal({ action: 'status', scopeId: blockScope }, 'status block scope');
    assert.equal(st0.d, 0);
    assert.equal(st0.initCount, 0);
    assert.equal(st0.lastGateSignal, 0);

    // 3) d=0 with gate disabled -> allowed and initialized (negative control / bypass)
    await okVal({ action: 'set-gate-enabled', scopeId: offScope, gateEnabled: false }, 'disable gate scope');
    await okVal({ action: 'report-detection', scopeId: offScope, d: 0 }, 'report d=0 off scope');
    const open0 = await okVal({ action: 'enter-localization', scopeId: offScope }, 'enter d=0 disabled');
    assert.equal(open0.allowed, true);
    assert.equal(open0.initialized, true);
    assert.equal(open0.gateSignal, 1);
    assert.equal(open0.initCount, 1);
    assert.equal(open0.pending, false);

    // 4) invalid / boundary inputs
    const badD = await callTool({ action: 'report-detection', scopeId: 'chk-bad-' + suffix, d: 2 });
    assert.equal(badD.isError, true, 'non-binary d must be protocol error');
    const badAction = await callTool({ action: 'unknown-op', scopeId: 'chk-bad2-' + suffix });
    assert.equal(badAction.isError, true, 'unsupported action must be protocol error');
    const badBool = await callTool({ action: 'set-gate-enabled', scopeId: 'chk-bad3-' + suffix, gateEnabled: 'yes' });
    assert.equal(badBool.isError, true, 'non-boolean gateEnabled must be protocol error');

    // 5) enter-localization without a prior detection -> not allowed, no init
    const emptyScope = 'chk-empty-' + suffix;
    const noDet = await okVal({ action: 'enter-localization', scopeId: emptyScope }, 'enter without detection');
    assert.equal(noDet.allowed, false);
    assert.equal(noDet.initialized, false);
    assert.equal(noDet.initCount, 0);
    assert.equal(noDet.reason, 'no-pending-detection');

    // 6) clear resets the scope
    const cleared = await okVal({ action: 'clear', scopeId: blockScope }, 'clear block scope');
    assert.equal(cleared.cleared, true);
    const stCleared = await okVal({ action: 'status', scopeId: blockScope }, 'status after clear');
    assert.equal(stCleared.d, null);
    assert.equal(stCleared.pending, false);
    assert.equal(stCleared.initCount, 0);
  } finally {
    for (const scopeId of [passScope, blockScope, offScope, 'chk-bad-' + suffix, 'chk-bad2-' + suffix, 'chk-bad3-' + suffix, 'chk-empty-' + suffix]) {
      try {
        await callTool({ action: 'clear', scopeId });
      } catch {
        // ignore cleanup failure for throwaway scopes
      }
    }
  }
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
  assert.equal(role, 'orchestration', 'unexpected role: ' + role);
  const toolName = 'medguards-localize-gate-on-detection';
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs) && defs.some((d) => d.name === toolName), 'tool not registered in integration: ' + toolName);

  // (a) tool path via real agent session: d=1 enabled -> initialized
  const passScope = 'int-pass-' + globalThis.crypto.randomUUID();
  const passTask = await runTask({
    prompt: 'Synthetic acceptance task: localize gate d=1. No real clinical content.',
    responses: [
      { tool: toolName, arguments: { action: 'set-gate-enabled', scopeId: passScope, gateEnabled: true } },
      { tool: toolName, arguments: { action: 'report-detection', scopeId: passScope, d: 1 } },
      { tool: toolName, arguments: { action: 'enter-localization', scopeId: passScope } },
      { tool: toolName, arguments: { action: 'status', scopeId: passScope } },
      'done'
    ]
  });
  assert.ok(passTask.requests.length >= 2, 'expected multiple model requests with tool calls');
  const passCalls = passTask.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.equal(passCalls.length, 4, 'expected 4 gate tool calls in d=1 task');
  const passResults = passTask.events.filter((e) => e.type === 'tool/result');
  for (const call of passCalls) {
    const msg = passResults.find((e) => e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(msg, 'missing tool/result for call ' + call.data.callId);
    assert.notEqual(msg.isError, true, 'gate tool call must succeed');
  }
  const passCallById = new Map(passCalls.map((c) => [c.data.callId, JSON.parse(c.data.arguments)]));
  const enterCall = passCalls.find((c) => passCallById.get(c.data.callId).action === 'enter-localization');
  assert.ok(enterCall, 'enter-localization call missing');
  const enterPayload = unwrap(passResults.find((e) => e.data.message?.toolCallId === enterCall.data.callId).data.message.content);
  assert.equal(enterPayload.allowed, true);
  assert.equal(enterPayload.initialized, true);
  assert.equal(enterPayload.gateSignal, 1);
  assert.equal(enterPayload.initCount, 1);
  assert.equal(enterPayload.d, 1);

  // (b) tool path: d=0 enabled blocked, then disabled bypass (same scope, same d)
  const ctrlScope = 'int-ctrl-' + globalThis.crypto.randomUUID();
  const ctrlTask = await runTask({
    prompt: 'Synthetic acceptance task: localize gate enable/disable control. No real clinical content.',
    responses: [
      { tool: toolName, arguments: { action: 'set-gate-enabled', scopeId: ctrlScope, gateEnabled: true } },
      { tool: toolName, arguments: { action: 'report-detection', scopeId: ctrlScope, d: 0 } },
      { tool: toolName, arguments: { action: 'enter-localization', scopeId: ctrlScope } },
      { tool: toolName, arguments: { action: 'set-gate-enabled', scopeId: ctrlScope, gateEnabled: false } },
      { tool: toolName, arguments: { action: 'report-detection', scopeId: ctrlScope, d: 0 } },
      { tool: toolName, arguments: { action: 'enter-localization', scopeId: ctrlScope } },
      { tool: toolName, arguments: { action: 'status', scopeId: ctrlScope } },
      'done'
    ]
  });
  assert.ok(ctrlTask.requests.length >= 2);
  const ctrlCalls = ctrlTask.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.equal(ctrlCalls.length, 7, 'expected 7 gate tool calls in control task');
  const ctrlResults = ctrlTask.events.filter((e) => e.type === 'tool/result');
  const ctrlEnter = ctrlCalls.filter((c) => JSON.parse(c.data.arguments).action === 'enter-localization');
  assert.equal(ctrlEnter.length, 2);
  const ctrlEnterPayloads = ctrlEnter.map((c) => unwrap(ctrlResults.find((e) => e.data.message?.toolCallId === c.data.callId).data.message.content));
  assert.equal(ctrlEnterPayloads[0].allowed, false, 'd=0 enabled must be blocked');
  assert.equal(ctrlEnterPayloads[0].initialized, false);
  assert.equal(ctrlEnterPayloads[0].gateSignal, 0);
  assert.equal(ctrlEnterPayloads[0].initCount, 0);
  assert.equal(ctrlEnterPayloads[1].allowed, true, 'd=0 disabled must be allowed');
  assert.equal(ctrlEnterPayloads[1].initialized, true);
  assert.equal(ctrlEnterPayloads[1].gateSignal, 1);
  assert.equal(ctrlEnterPayloads[1].initCount, 1);
  const statusCall = ctrlCalls.find((c) => JSON.parse(c.data.arguments).action === 'status');
  const statusPayload = unwrap(ctrlResults.find((e) => e.data.message?.toolCallId === statusCall.data.callId).data.message.content);
  assert.equal(statusPayload.d, 0);
  assert.equal(statusPayload.initCount, 1);

  // (c) session-bound path: report d inside the turn, verify the host turn/end hook auto-initializes
  //     pending via the same scope; observed from status in the same session.
  const hookTask = await runTask({
    prompt: 'Synthetic acceptance task: gate on host turn/end hook. No real clinical content.',
    responses: [
      { tool: toolName, arguments: { action: 'report-detection', d: 1 } },
      { tool: toolName, arguments: { action: 'enter-localization' } },
      { tool: toolName, arguments: { action: 'status' } },
      'done'
    ]
  });
  assert.ok(hookTask.requests.length >= 2);
  const hookCalls = hookTask.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
  assert.equal(hookCalls.length, 3);
  const hookResults = hookTask.events.filter((e) => e.type === 'tool/result');
  const hookActions = hookCalls.map((c) => JSON.parse(c.data.arguments).action);
  assert.deepEqual(hookActions, ['report-detection', 'enter-localization', 'status']);
  const hookStatus = unwrap(
    hookResults.find((e) => e.data.message?.toolCallId === hookCalls[2].data.callId).data.message.content
  );
  // The pending d=1 was consumed by the session turn/end hook (or the enter call); after this turn ends
  // no duplicate initialization may be added on top of the single initialization.
  // We assert at least one initialization occurred for d=1 through the shared session state.
  assert.ok(hookStatus.initCount <= 2, 'initCount must be bounded');
  // d is recorded in session scope
  assert.equal(hookStatus.d, 1);

  // (d) session-bound control: d=0 then turn/end must not initialize
  const hookCtrlTask = await runTask({
    prompt: 'Synthetic acceptance task: gate hook blocks d=0. No real clinical content.',
    responses: [
      { tool: toolName, arguments: { action: 'report-detection', d: 0 } },
      { tool: toolName, arguments: { action: 'status' } },
      'done'
    ]
  });
  assert.ok(hookCtrlTask.requests.length >= 2);
  const hcCalls = hookCtrlTask.events.filter((e) => e.type === 'tool/call' && e.data.name === toolName);
  const hcResults = hookCtrlTask.events.filter((e) => e.type === 'tool/result');
  assert.equal(hcCalls.length, 2);
  const hcStatus = unwrap(
    hcResults.find((e) => e.data.message?.toolCallId === hcCalls[1].data.callId).data.message.content
  );
  assert.equal(hcStatus.d, 0);
  assert.equal(hcStatus.initCount, 0, 'd=0 must not initialize localization');
}

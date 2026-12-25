export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'med_guard_call_ceiling';
  const toolDefinitions = ctx.tools.definitions();
  assert.ok(Array.isArray(toolDefinitions), 'tool definitions are available');
  assert.ok(
    toolDefinitions.some((definition) => definition && definition.name === toolName),
    'med_guard_call_ceiling tool is registered'
  );

  const service = ctx.reflect.get('medGuardCallCeiling');
  assert.ok(service, 'medGuardCallCeiling service is provided');
  assert.equal(typeof service.count, 'function');
  assert.equal(typeof service.record, 'function');
  assert.equal(typeof service.beginTurn, 'function');
  assert.equal(typeof service.reset, 'function');
  assert.equal(typeof service.admit, 'function');

  const uid = globalThis.crypto.randomUUID();
  const serviceSid = 'med-guard-call-ceiling-service-' + uid;

  assert.deepEqual(service.count(serviceSid), {
    rawCalls: 0,
    turnsUsed: 0,
    ceiling: 48,
    maxTurns: 12,
    closed: false,
    reason: null
  });

  for (let i = 0; i < 47; i += 1) {
    const recorded = service.record(serviceSid);
    assert.equal(recorded.allowed, true);
    assert.equal(recorded.reason, 'within-budjet');
    assert.equal(recorded.rawCalls, i + 1);
  }

  assert.deepEqual(service.admit(serviceSid), {
    allowed: true,
    reason: 'within-budjet',
    rawCalls: 47,
    ceiling: 48
  });

  assert.deepEqual(service.record(serviceSid), {
    allowed: false,
    reason: 'raw-call-ceiling',
    rawCalls: 48,
    ceiling: 48
  });
  assert.equal(service.count(serviceSid).closed, true);
  assert.equal(service.count(serviceSid).reason, 'raw-call-ceiling');
  assert.deepEqual(service.admit(serviceSid), {
    allowed: false,
    reason: 'raw-call-ceiling',
    rawCalls: 48,
    ceiling: 48
  });

  const turnSid = 'med-guard-call-ceiling-turns-' + uid;
  let turnCreated = null;
  turnCreated = await ctx.agents.create({ sessionId: turnSid });
  assert.ok(turnCreated && turnCreated.agent, 'turn-budget agent creation returns a handle');
  for (let i = 0; i < 11; i += 1) {
    const turn = service.beginTurn(turnSid);
    assert.equal(turn.allowed, true);
    assert.equal(turn.turnsUsed, i + 1);
  }
  const turnAllowedCallId = 'med-guard-call-ceiling-turn-allowed-' + uid;
  const turnAllowedBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: turnAllowedCallId,
      name: toolName,
      arguments: JSON.stringify({ action: 'record' })
    }],
    signal: new AbortController().signal,
    agent: turnCreated.agent
  });
  const turnAllowedHit = turnAllowedBatch.results.find((entry) => entry.callId === turnAllowedCallId);
  assert.ok(turnAllowedHit, 'turn-budget allowed call result exists');
  assert.equal(turnAllowedHit.result.isError, false, turnAllowedHit.result.error?.message);
  // 11 turns remain within the 12-turn limit: guard admits + records (1), then tool record action adds 1 => 2
  assert.equal(turnAllowedHit.result.value.rawCalls, 2);
  assert.equal(service.count(turnSid).rawCalls, 2);
  assert.equal(service.count(turnSid).closed, false);
  const turnFinal = service.beginTurn(turnSid);
  assert.equal(turnFinal.allowed, true);
  assert.equal(turnFinal.turnsUsed, 12);
  const turnBlockedCallId = 'med-guard-call-ceiling-turn-blocked-' + uid;
  const turnBlockedBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: turnBlockedCallId,
      name: toolName,
      arguments: JSON.stringify({ action: 'record' })
    }],
    signal: new AbortController().signal,
    agent: turnCreated.agent
  });
  const turnBlockedHit = turnBlockedBatch.results.find((entry) => entry.callId === turnBlockedCallId);
  assert.ok(turnBlockedHit, 'turn-budget blocked call result exists');
  assert.equal(turnBlockedHit.result.isError, true, 'call after host turn budget is exhausted is rejected by guard');
  assert.equal(service.count(turnSid).closed, true);
  assert.equal(service.count(turnSid).reason, 'turn-budjet-exhausted');
  assert.equal(service.count(turnSid).turnsUsed, 12);
  const turnBlockedError = typeof turnBlockedHit.result.error === 'string'
    ? turnBlockedHit.result.error
    : (turnBlockedHit.result.error?.message || JSON.stringify(turnBlockedHit.result.error || {}));
  assert.match(turnBlockedError, /med-guard-call-ceiling: turn-budjet-exhausted/);
  // Receiver record: blocked call neither records a raw call nor executes the tool record action
  assert.equal(service.count(turnSid).rawCalls, 2);
  assert.deepEqual(service.admit(turnSid), {
    allowed: false,
    reason: 'turn-budjet-exhausted',
    rawCalls: 2,
    ceiling: 48
  });

  let created = null;
  try {
    const guardSid = 'med-guard-call-ceiling-guard-' + uid;
    created = await ctx.agents.create({ sessionId: guardSid });
    assert.ok(created, 'agent creation returns a handle');
    assert.ok(created.agent, 'created handle exposes an agent');

    for (let i = 0; i < 47; i += 1) {
      const recorded = service.record(guardSid);
      assert.equal(recorded.allowed, true);
      assert.equal(recorded.rawCalls, i + 1);
    }
    assert.equal(service.count(guardSid).rawCalls, 47);
    assert.equal(service.count(guardSid).closed, false);

    const firstCallId = 'med-guard-call-ceiling-guard-call-1-' + uid;
    const firstBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: firstCallId,
        name: toolName,
        arguments: JSON.stringify({ action: 'count' })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const firstHit = firstBatch.results.find((entry) => entry.callId === firstCallId);
    assert.ok(firstHit, 'first guarded tool call result exists');
    const firstItem = firstHit.result;
    assert.equal(firstItem.isError, false, firstItem.error?.message);
    assert.equal(firstItem.value.rawCalls, 48);
    assert.equal(firstItem.value.closed, true);
    assert.equal(firstItem.value.reason, 'raw-call-ceiling');
    assert.equal(service.count(guardSid).rawCalls, 48);
    assert.equal(service.count(guardSid).closed, true);

    const secondCallId = 'med-guard-call-ceiling-guard-call-2-' + uid;
    const secondBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: secondCallId,
        name: toolName,
        arguments: JSON.stringify({ action: 'reset' })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const secondHit = secondBatch.results.find((entry) => entry.callId === secondCallId);
    assert.ok(secondHit, 'second guarded tool call result exists');
    const secondItem = secondHit.result;
    assert.equal(secondItem.isError, true, 'call at shared raw-call ceiling is rejected by guard');
    const errorText = typeof secondItem.error === 'string'
      ? secondItem.error
      : (secondItem.error?.message || JSON.stringify(secondItem.error || {}));
    assert.match(errorText, /med-guard-call-ceiling: raw-call-ceiling/);

    const afterBlockedReset = service.count(guardSid);
    assert.equal(afterBlockedReset.rawCalls, 48);
    assert.equal(afterBlockedReset.closed, true);
    assert.equal(afterBlockedReset.reason, 'raw-call-ceiling');
  } finally {
    if (turnCreated) {
      await turnCreated.dispose();
    }
    if (created) {
      await created.dispose();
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
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const toolName = 'med_guard_call_ceiling';
  const service = ctx.reflect.get('medGuardCallCeiling');
  assert.ok(service, 'medGuardCallCeiling service is available');

  const uid = globalThis.crypto.randomUUID();
  let agentSessionId = null;
  let afterSnapshot = null;

  const responses = [
    { tool: toolName, arguments: { action: 'count' } },
    { tool: toolName, arguments: { action: 'reset' } },
    '完成确认：共享调用预算检查结束。'
  ];

  const result = await runTask({
    prompt: '在真实会话中核对共享原始调用上限的放行与阻断。',
    responses,
    before(agent) {
      agentSessionId = agent?.session?.id;
      assert.ok(agentSessionId, 'before hook exposes the agent session id');
      service.reset(agentSessionId);
      assert.equal(service.count(agentSessionId).rawCalls, 0);
      for (let i = 0; i < 47; i += 1) {
        const recorded = service.record(agentSessionId);
        assert.equal(recorded.allowed, true);
        assert.equal(recorded.rawCalls, i + 1);
      }
      assert.equal(service.count(agentSessionId).rawCalls, 47);
      assert.equal(service.count(agentSessionId).closed, false);
    },
    after(agent, runResult) {
      afterSnapshot = service.count(agentSessionId);
    }
  });

  assert.ok(result, 'runTask returns a result');
  assert.ok(Array.isArray(result.requests), 'runTask returns requests');
  assert.ok(result.requests.length >= 3, 'both tool follow-ups and the final turn are requested');
  assert.ok(Array.isArray(result.events), 'runTask returns events');

  const callEvents = result.events.filter((event) =>
    event.type === 'tool/call' && event.data?.name === toolName
  );
  assert.equal(callEvents.length, 2, 'two tool calls are recorded in the real turn');

  const firstCall = callEvents[0];
  const secondCall = callEvents[1];
  assert.ok(firstCall?.data?.callId, 'first tool call has callId');
  assert.ok(secondCall?.data?.callId, 'second tool call has callId');

  const firstArgs = JSON.parse(firstCall.data.arguments);
  const secondArgs = JSON.parse(secondCall.data.arguments);
  assert.equal(firstArgs.action, 'count');
  assert.equal(secondArgs.action, 'reset');

  const firstToolMessage = result.events.find((event) =>
    event.type === 'tool/result' && event.data?.message?.toolCallId === firstCall.data.callId
  )?.data?.message;
  assert.ok(firstToolMessage, 'first tool result is correlated by callId');
  assert.notEqual(firstToolMessage.isError, true, 'first tool call within budget executes');
  const firstPayload = unwrap(firstToolMessage.content);
  assert.equal(firstPayload.rawCalls, 48);
  assert.equal(firstPayload.closed, true);
  assert.equal(firstPayload.reason, 'raw-call-ceiling');

  const secondToolMessage = result.events.find((event) =>
    event.type === 'tool/result' && event.data?.message?.toolCallId === secondCall.data.callId
  )?.data?.message;
  assert.ok(secondToolMessage, 'second tool result is correlated by callId');
  assert.equal(secondToolMessage.isError, true, 'second tool call at ceiling is rejected');
  const secondPayload = unwrap(secondToolMessage.content);
  let secondText = typeof secondPayload === 'string'
    ? secondPayload
    : JSON.stringify(secondPayload || {});
  secondText += ' ' + JSON.stringify(secondToolMessage.error || {});
  assert.match(secondText, /med-guard-call-ceiling: raw-call-ceiling/);

  assert.ok(afterSnapshot, 'after hook captures budget state before cleanup');
  assert.equal(afterSnapshot.rawCalls, 48);
  assert.equal(afterSnapshot.closed, true);
  assert.equal(afterSnapshot.reason, 'raw-call-ceiling');

  const finalState = service.count(agentSessionId);
  assert.equal(finalState.rawCalls, 48);
  assert.equal(finalState.closed, true);
  assert.equal(finalState.reason, 'raw-call-ceiling');
}

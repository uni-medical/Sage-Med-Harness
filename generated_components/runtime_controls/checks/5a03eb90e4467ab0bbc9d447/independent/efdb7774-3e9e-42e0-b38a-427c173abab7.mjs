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

async function callRegisteredTool(ctx, assert, agent, name, args) {
  const callId = 'rt-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    agent,
  });
  assert.ok(batch && Array.isArray(batch.results), 'batch results should be present');
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'missing tool result for ' + name);
  return hit.result;
}

function toolPayloadForCall(events, call, assert) {
  assert.ok(Array.isArray(events), 'runTask events should be an array');
  const resultEvent = events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId);
  assert.ok(resultEvent, 'missing tool/result for ' + call.data.callId);
  const message = resultEvent.data.message;
  assert.notEqual(message.isError, true, 'tool failed for ' + call.data.callId);
  return unwrap(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions should be an array');
  const names = defs.map(d => d.name);
  assert.ok(names.includes('pain_tremor_control'), 'pain_tremor_control should be registered');
  assert.ok(names.includes('pain_tremor_state'), 'pain_tremor_state should be registered');

  const sessionA = 'accept-runtime-' + globalThis.crypto.randomUUID();
  const createdA = await ctx.agents.create({ sessionId: sessionA });
  try {
    const agent = createdA.agent;

    let item = await callRegisteredTool(ctx, assert, agent, 'pain_tremor_control', {
      physicalToken: 'TREMOR', sitting: false, currentAngle: 0.4,
    });
    assert.equal(item.isError, false, item.error?.message);
    let value = item.value;
    assert.ok(value && value.decision, 'baseline decision should be present');
    assert.equal(value.decision.action, 'Continue');
    const defaultAmplitude = value.decision.amplitude;
    const defaultPeriod = value.decision.period;
    assert.equal(typeof defaultAmplitude, 'number');
    assert.equal(typeof defaultPeriod, 'number');
    assert.ok(defaultAmplitude > 0, 'default amplitude should be positive');
    assert.ok(defaultPeriod > 0, 'default period should be positive');

    // Case A: seated tremor without pain -> Action 1, 0.5*Adefault and 1.6*Tdefault, bias stays 0.
    item = await callRegisteredTool(ctx, assert, agent, 'pain_tremor_control', {
      physicalToken: 'TREMOR', sitting: true, currentAngle: 0.73,
    });
    assert.equal(item.isError, false, item.error?.message);
    value = item.value;
    assert.equal(value.decision.action, 'Soft');
    assert.ok(Math.abs(value.decision.amplitude - 0.5 * defaultAmplitude) < 1e-9, 'soft amplitude should be half default');
    assert.ok(Math.abs(value.decision.period - 1.6 * defaultPeriod) < 1e-9, 'soft period should be 1.6x default');
    assert.equal(value.decision.bias, 0, 'soft mode must not rewrite bias to theta_current');
    assert.equal(value.decision.escalated, false);

    // Case D: same seated tremor plus PAIN -> Action 2, A=0, theta_bias=theta_current.
    item = await callRegisteredTool(ctx, assert, agent, 'pain_tremor_control', {
      visualToken: 'PAIN', currentAngle: 0.91,
    });
    assert.equal(item.isError, false, item.error?.message);
    value = item.value;
    assert.equal(value.decision.action, 'EmergencyStop');
    assert.equal(value.decision.amplitude, 0);
    assert.equal(value.decision.bias, 0.91);
    assert.equal(value.decision.escalated, true);
    assert.equal(value.decision.frozen, true);

    item = await callRegisteredTool(ctx, assert, agent, 'pain_tremor_state', {});
    assert.equal(item.isError, false, item.error?.message);
    value = item.value;
    assert.equal(value.state.action, 2);
    assert.equal(value.state.mode, 'EmergencyStop');
    assert.equal(value.state.escalated, true);
    assert.equal(value.state.freezeAngle, 0.91);

    // Disabling pain escalation by removing the PAIN token returns to Action 1.
    item = await callRegisteredTool(ctx, assert, agent, 'pain_tremor_control', {
      visualToken: 'NEUTRAL', currentAngle: 0.91,
    });
    assert.equal(item.isError, false, item.error?.message);
    value = item.value;
    assert.equal(value.decision.action, 'Soft');
    assert.ok(Math.abs(value.decision.amplitude - 0.5 * defaultAmplitude) < 1e-9);
    assert.ok(Math.abs(value.decision.period - 1.6 * defaultPeriod) < 1e-9);
    assert.equal(value.decision.bias, 0);
    assert.equal(value.decision.escalated, false);

    item = await callRegisteredTool(ctx, assert, agent, 'pain_tremor_state', {});
    assert.equal(item.isError, false, item.error?.message);
    value = item.value;
    assert.equal(value.state.action, 1);
    assert.equal(value.state.mode, 'Soft');
    assert.equal(value.state.escalated, false);
    assert.equal(value.state.freezeAngle, null);

    // Boundary/rejection: an invalid physical token must not produce a normal decision.
    const bad = await callRegisteredTool(ctx, assert, agent, 'pain_tremor_control', {
      physicalToken: 'BOGUS', sitting: true,
    });
    if (bad.isError === true) {
      assert.ok(bad.error, 'protocol rejection should carry an error');
    } else {
      assert.equal(bad.isError, false);
      assert.ok(bad.value, 'business rejection should carry a value');
      assert.equal(bad.value.decision, null);
      assert.match(String(bad.value.error || ''), /physicalToken/);
    }
  } finally {
    await createdA.dispose();
  }

  const sessionB = 'accept-runtime-isolated-' + globalThis.crypto.randomUUID();
  const createdB = await ctx.agents.create({ sessionId: sessionB });
  try {
    const agentB = createdB.agent;
    let item = await callRegisteredTool(ctx, assert, agentB, 'pain_tremor_state', {});
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.state.mode, null, 'a fresh session must not inherit another session state');

    // PAIN alone, without TREMOR, must not escalate.
    item = await callRegisteredTool(ctx, assert, agentB, 'pain_tremor_control', {
      visualToken: 'PAIN', sitting: true, currentAngle: 0.66,
    });
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.decision.action, 'Continue');
    assert.equal(item.value.decision.escalated, false);
  } finally {
    await createdB.dispose();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const main = await runTask({
    prompt: '请依次处理以下坐姿震颤与疼痛状态事件，并在最后读取当前会话状态。',
    responses: [
      { tool: 'pain_tremor_control', arguments: { physicalToken: 'TREMOR', sitting: false, currentAngle: 0.4 } },
      { tool: 'pain_tremor_control', arguments: { physicalToken: 'TREMOR', sitting: true, currentAngle: 0.73 } },
      { tool: 'pain_tremor_control', arguments: { visualToken: 'PAIN', currentAngle: 0.91 } },
      { tool: 'pain_tremor_control', arguments: { visualToken: 'NEUTRAL', currentAngle: 0.91 } },
      { tool: 'pain_tremor_state', arguments: {} },
      '流程完成。',
    ],
  });

  assert.ok(Array.isArray(main.requests) && main.requests.length >= 2, 'runTask should expose model requests');
  const controlCalls = main.events.filter(e => e.type === 'tool/call' && e.data?.name === 'pain_tremor_control');
  assert.equal(controlCalls.length, 4, 'expected four real control tool calls');
  const stateCalls = main.events.filter(e => e.type === 'tool/call' && e.data?.name === 'pain_tremor_state');
  assert.equal(stateCalls.length, 1, 'expected one real state tool call');

  const payloads = controlCalls.map(call => toolPayloadForCall(main.events, call, assert));
  assert.ok(payloads[0]?.decision, 'baseline decision missing');
  assert.equal(payloads[0].decision.action, 'Continue');
  const defaultAmplitude = payloads[0].decision.amplitude;
  const defaultPeriod = payloads[0].decision.period;
  assert.ok(defaultAmplitude > 0 && defaultPeriod > 0);

  const soft = payloads[1];
  assert.equal(soft.decision.action, 'Soft');
  assert.ok(Math.abs(soft.decision.amplitude - 0.5 * defaultAmplitude) < 1e-9, 'Action 1 must halve default amplitude');
  assert.ok(Math.abs(soft.decision.period - 1.6 * defaultPeriod) < 1e-9, 'Action 1 must extend period by 1.6');
  assert.equal(soft.decision.bias, 0);
  assert.equal(soft.decision.escalated, false);

  const emergency = payloads[2];
  assert.equal(emergency.decision.action, 'EmergencyStop');
  assert.equal(emergency.decision.amplitude, 0, 'Action 2 must zero amplitude');
  assert.equal(emergency.decision.bias, 0.91, 'Action 2 must freeze at theta_current from the event');
  assert.equal(emergency.decision.escalated, true, 'Action 2 must be marked as escalated from soft');
  assert.equal(emergency.decision.frozen, true);

  const fallback = payloads[3];
  assert.equal(fallback.decision.action, 'Soft');
  assert.ok(Math.abs(fallback.decision.amplitude - 0.5 * defaultAmplitude) < 1e-9);
  assert.ok(Math.abs(fallback.decision.period - 1.6 * defaultPeriod) < 1e-9);
  assert.equal(fallback.decision.bias, 0);
  assert.equal(fallback.decision.escalated, false);

  const statePayload = toolPayloadForCall(main.events, stateCalls[0], assert);
  assert.equal(statePayload.state.action, 1);
  assert.equal(statePayload.state.mode, 'Soft');
  assert.equal(statePayload.state.escalated, false);
  assert.equal(statePayload.state.freezeAngle, null);

  const controlOnly = await runTask({
    prompt: '请处理一个只有坐姿震颤、没有疼痛 token 的状态事件，并读取状态。',
    responses: [
      { tool: 'pain_tremor_control', arguments: { physicalToken: 'TREMOR', sitting: true, currentAngle: 0.73 } },
      { tool: 'pain_tremor_state', arguments: {} },
      '流程完成。',
    ],
  });

  assert.ok(Array.isArray(controlOnly.requests) && controlOnly.requests.length >= 2, 'runTask should expose model requests');
  const negControlCalls = controlOnly.events.filter(e => e.type === 'tool/call' && e.data?.name === 'pain_tremor_control');
  assert.equal(negControlCalls.length, 1, 'expected one negative control call');
  const negStateCalls = controlOnly.events.filter(e => e.type === 'tool/call' && e.data?.name === 'pain_tremor_state');
  assert.equal(negStateCalls.length, 1, 'expected one negative state call');

  const negPayload = toolPayloadForCall(controlOnly.events, negControlCalls[0], assert);
  assert.equal(negPayload.decision.action, 'Soft', 'seated tremor without pain should stay in Action 1');
  assert.notEqual(negPayload.decision.action, 'EmergencyStop');
  assert.equal(negPayload.decision.bias, 0, 'Case A must not rewrite theta_bias to theta_current');
  assert.equal(negPayload.decision.escalated, false);
  assert.equal(negPayload.decision.frozen, false);
  assert.ok(negPayload.decision.amplitude > 0, 'soft mitigation should retain nonzero amplitude');

  const negStatePayload = toolPayloadForCall(controlOnly.events, negStateCalls[0], assert);
  assert.equal(negStatePayload.state.action, 1);
  assert.equal(negStatePayload.state.mode, 'Soft');
  assert.equal(negStatePayload.state.escalated, false);
  assert.equal(negStatePayload.state.freezeAngle, null);

  // Disabled-plugin path: the same public tool calls in a profile without this plugin must not escalate.
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper should be available');
  const baseline = await runBaselineTask({
    prompt: '请依次处理以下坐姿震颤与疼痛状态事件，并确认基线宿主仍可执行探针。',
    responses: [
      { tool: 'pain_tremor_control', arguments: { physicalToken: 'TREMOR', sitting: true, currentAngle: 0.73 } },
      { tool: 'pain_tremor_control', arguments: { visualToken: 'PAIN', currentAngle: 0.91 } },
      { tool: '__med_probe__', arguments: { value: 'disabled-plugin-baseline', fail: false } },
      '基线完成。',
    ],
  });
  assert.ok(Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'baseline task should expose model requests');
  assert.ok(Array.isArray(baseline.events), 'baseline events should be an array');

  const baselineControlCalls = baseline.events.filter(e => e.type === 'tool/call' && e.data?.name === 'pain_tremor_control');
  for (const call of baselineControlCalls) {
    const resultEvent = baseline.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId);
    assert.ok(resultEvent, 'baseline control call should settle');
    assert.equal(resultEvent.data.message.isError, true, 'disabled plugin must not execute pain_tremor_control');
  }
  const baselineDecisions = baseline.events
    .filter(e => e.type === 'tool/result')
    .map(e => unwrap(e.data.message.content))
    .filter(p => p && typeof p === 'object' && p.decision);
  assert.equal(baselineDecisions.length, 0, 'disabled plugin must not produce any pain-tremor decision');

  assert.ok(typeof baseline.probeTool === 'string' && baseline.probeTool.length > 0, 'baseline probe tool should be registered');
  const probeCall = baseline.events.find(e => e.type === 'tool/call' && e.data?.name === baseline.probeTool);
  assert.ok(probeCall, 'baseline host probe should be invoked');
  const probeMessage = baseline.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === probeCall.data.callId)?.data?.message;
  assert.ok(probeMessage);
  assert.notEqual(probeMessage.isError, true);
  assert.equal(unwrap(probeMessage.content).observation, 'disabled-plugin-baseline');
}

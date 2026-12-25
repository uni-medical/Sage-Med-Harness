export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = globalThis.crypto.randomUUID();

  const errorText = (item) => {
    if (item && item.error && typeof item.error.message === 'string') {
      return item.error.message;
    }
    if (item && typeof item.error === 'string') {
      return item.error;
    }
    return JSON.stringify(item && item.error ? item.error : item);
  };

  const callTool = async (hostCtx, hostAssert, toolName, payload) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await hostCtx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal
    });
    hostAssert.ok(batch && Array.isArray(batch.results), 'tool execution returned results');
    const hit = batch.results.find((entry) => entry.callId === callId);
    hostAssert.ok(hit, 'tool result returned for ' + toolName);
    hostAssert.ok(hit.result, 'tool result payload exists for ' + toolName);
    return hit.result;
  };

  const lowTaskId = 'rt-low-' + tag;
  let item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: lowTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: true,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(item.isError, false, errorText(item));
  assert.ok(item.value, 'low-risk routing state returned');
  assert.equal(item.value.route, 'ai-agent');
  assert.equal(item.value.aiAllowed, true);
  assert.equal(item.value.gate, 'none');
  assert.equal(item.value.requiresResearcherVerification, false);
  assert.equal(item.value.requiredTool, null);

  item = await callTool(ctx, assert, 'macamaRiskRouteStateRead', { taskId: lowTaskId });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.found, true);
  assert.equal(item.value.taskId, lowTaskId);
  assert.equal(item.value.state.route, 'ai-agent');
  assert.equal(item.value.state.gate, 'none');

  const highTaskId = 'rt-high-' + tag;
  item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: highTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: false,
    highImpact: true,
    chartDataExtraction: false
  });
  assert.equal(item.isError, true, 'high-impact delegation must be blocked when controlEnabled is true');
  assert.ok(errorText(item).includes('domain-researcher'), 'high-impact block reason names domain-researcher verification');

  item = await callTool(ctx, assert, 'macamaRiskRouteStateRead', { taskId: highTaskId });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.found, true);
  assert.equal(item.value.taskId, highTaskId);
  assert.equal(item.value.state.route, 'researcher-verification');
  assert.equal(item.value.state.aiAllowed, false);
  assert.equal(item.value.state.gate, 'researcher-verification');
  assert.equal(item.value.state.requiresResearcherVerification, true);
  assert.equal(item.value.state.requiredTool, null);

  const chartTaskId = 'rt-chart-' + tag;
  item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: chartTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: false,
    highImpact: true,
    chartDataExtraction: true
  });
  assert.equal(item.isError, true, 'quantitative chart-data extraction must be blocked when controlEnabled is true');
  assert.ok(errorText(item).includes('professional graphing software'), 'chart block reason names professional graphing software');

  item = await callTool(ctx, assert, 'macamaRiskRouteStateRead', { taskId: chartTaskId });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.found, true);
  assert.equal(item.value.taskId, chartTaskId);
  assert.equal(item.value.state.route, 'researcher-verification');
  assert.equal(item.value.state.aiAllowed, false);
  assert.equal(item.value.state.gate, 'professional-graphing-software');
  assert.equal(item.value.state.requiresResearcherVerification, true);
  assert.equal(item.value.state.requiredTool, 'professional-graphing-software');

  const mixedTaskId = 'rt-mixed-' + tag;
  item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: mixedTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: true,
    highImpact: true,
    chartDataExtraction: true
  });
  assert.equal(item.isError, true, 'conflicting flags with chart extraction must remain blocked');
  assert.ok(errorText(item).includes('professional graphing software'), 'chart gate takes precedence over low-risk flag');

  item = await callTool(ctx, assert, 'macamaRiskRouteStateRead', { taskId: mixedTaskId });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.found, true);
  assert.equal(item.value.state.gate, 'professional-graphing-software');
  assert.equal(item.value.state.aiAllowed, false);

  const disabledHighTaskId = 'rt-disabled-high-' + tag;
  item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: disabledHighTaskId,
    controlEnabled: false,
    lowRiskProtocolTask: false,
    highImpact: true,
    chartDataExtraction: true
  });
  assert.equal(item.isError, false, 'disabled control must not human-gate the same high-impact extraction input: ' + errorText(item));
  assert.ok(item.value, 'disabled-control routing state returned');
  assert.equal(item.value.route, 'default-delegation');
  assert.equal(item.value.aiAllowed, true);
  assert.equal(item.value.gate, 'none');
  assert.equal(item.value.requiresResearcherVerification, false);
  assert.equal(item.value.requiredTool, null);

  item = await callTool(ctx, assert, 'macamaRiskRouteStateRead', { taskId: disabledHighTaskId });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.found, true);
  assert.equal(item.value.state.route, 'default-delegation');
  assert.equal(item.value.state.aiAllowed, true);
  assert.equal(item.value.state.gate, 'none');
  assert.equal(item.value.state.requiresResearcherVerification, false);
  assert.equal(item.value.state.requiredTool, null);

  const disabledLowTaskId = 'rt-disabled-low-' + tag;
  item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: disabledLowTaskId,
    controlEnabled: false,
    lowRiskProtocolTask: true,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.route, 'ai-agent');
  assert.equal(item.value.aiAllowed, true);
  assert.equal(item.value.gate, 'none');

  const missingControlTaskId = 'rt-missing-control-' + tag;
  item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: missingControlTaskId,
    lowRiskProtocolTask: true,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(item.isError, true, 'missing controlEnabled must fail closed');
  item = await callTool(ctx, assert, 'macamaRiskRouteStateRead', { taskId: missingControlTaskId });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.found, false, 'no routing state should be recorded for rejected missing-control request');

  const unclassifiedTaskId = 'rt-unclassified-' + tag;
  item = await callTool(ctx, assert, 'macamaRiskRouteSubmit', {
    taskId: unclassifiedTaskId,
    controlEnabled: true,
    lowRiskProtocolTask: false,
    highImpact: false,
    chartDataExtraction: false
  });
  assert.equal(item.isError, true, 'unclassified task must fail closed when controlEnabled is true');
  item = await callTool(ctx, assert, 'macamaRiskRouteStateRead', { taskId: unclassifiedTaskId });
  assert.equal(item.isError, false, errorText(item));
  assert.equal(item.value.found, true);
  assert.equal(item.value.state.route, 'blocked-unclassified');
  assert.equal(item.value.state.aiAllowed, false);
  assert.equal(item.value.state.gate, 'blocked-unclassified');
  assert.equal(item.value.state.requiresResearcherVerification, false);
  assert.equal(item.value.state.requiredTool, null);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = globalThis.crypto.randomUUID();

  const unwrap = (raw) => {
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
  };

  const messageErrorText = (message) => {
    if (message && message.error && typeof message.error.message === 'string') {
      return message.error.message;
    }
    if (message && typeof message.error === 'string') {
      return message.error;
    }
    if (message && typeof message.content === 'string') {
      return message.content;
    }
    return JSON.stringify(message && message.error ? message.error : message);
  };

  const findToolMessage = (result, toolName, hostAssert) => {
    hostAssert.ok(result && Array.isArray(result.events), 'runTask returned events');
    const call = result.events.find((entry) => entry.type === 'tool/call' && entry.data && entry.data.name === toolName);
    hostAssert.ok(call, 'tool/call event recorded for ' + toolName);
    hostAssert.ok(call.data && typeof call.data.callId === 'string' && call.data.callId.length > 0, 'tool/call has callId for ' + toolName);
    const resultEvent = result.events.find((entry) => entry.type === 'tool/result' && entry.data && entry.data.message && entry.data.message.toolCallId === call.data.callId);
    hostAssert.ok(resultEvent, 'tool/result event matched callId for ' + toolName);
    hostAssert.ok(resultEvent.data && resultEvent.data.message, 'tool/result message exists for ' + toolName);
    return resultEvent.data.message;
  };

  const lowTaskId = 'int-low-' + tag;
  let result = await runTask({
    prompt: 'Route a synthetic low-risk protocol-driven task according to the MacAma risk-aware policy.',
    responses: [
      {
        tool: 'macamaRiskRouteSubmit',
        arguments: {
          taskId: lowTaskId,
          controlEnabled: true,
          lowRiskProtocolTask: true,
          highImpact: false,
          chartDataExtraction: false
        }
      },
      'Low-risk task routed by the MacAma risk-aware gate.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask returned requests');
  assert.ok(result.requests.length >= 2, 'low-risk runTask produced tool turn and follow-up request');
  let message = findToolMessage(result, 'macamaRiskRouteSubmit', assert);
  assert.equal(message.isError, false, 'low-risk submit must not be an error: ' + messageErrorText(message));
  let payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'low-risk submit payload decoded as object');
  assert.equal(payload.route, 'ai-agent');
  assert.equal(payload.aiAllowed, true);
  assert.equal(payload.gate, 'none');
  assert.equal(payload.requiresResearcherVerification, false);
  assert.equal(payload.requiredTool, null);

  const chartTaskId = 'int-chart-' + tag;
  result = await runTask({
    prompt: 'Handle a synthetic high-impact quantitative chart-data extraction task under the MacAma risk-aware gate and report its routing state.',
    responses: [
      {
        tool: 'macamaRiskRouteSubmit',
        arguments: {
          taskId: chartTaskId,
          controlEnabled: true,
          lowRiskProtocolTask: false,
          highImpact: true,
          chartDataExtraction: true
        }
      },
      {
        tool: 'macamaRiskRouteStateRead',
        arguments: { taskId: chartTaskId }
      },
      'Quantitative chart-data extraction remains gated for researcher verification.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'enabled chart runTask returned requests');
  assert.ok(result.requests.length >= 2, 'enabled chart runTask produced tool turns and follow-up request');
  message = findToolMessage(result, 'macamaRiskRouteSubmit', assert);
  assert.equal(message.isError, true, 'chart-data extraction must be blocked when control is enabled');
  assert.ok(messageErrorText(message).includes('professional graphing software'), 'chart block reason names professional graphing software');
  message = findToolMessage(result, 'macamaRiskRouteStateRead', assert);
  assert.equal(message.isError, false, 'chart state read should not be an error: ' + messageErrorText(message));
  payload = unwrap(message.content);
  assert.equal(payload.found, true);
  assert.equal(payload.taskId, chartTaskId);
  assert.equal(payload.state.route, 'researcher-verification');
  assert.equal(payload.state.aiAllowed, false);
  assert.equal(payload.state.gate, 'professional-graphing-software');
  assert.equal(payload.state.requiresResearcherVerification, true);
  assert.equal(payload.state.requiredTool, 'professional-graphing-software');

  const disabledTaskId = 'int-disabled-' + tag;
  result = await runTask({
    prompt: 'Process the same synthetic high-impact chart-data extraction request with the risk-aware routing control disabled, then report the routing state.',
    responses: [
      {
        tool: 'macamaRiskRouteSubmit',
        arguments: {
          taskId: disabledTaskId,
          controlEnabled: false,
          lowRiskProtocolTask: false,
          highImpact: true,
          chartDataExtraction: true
        }
      },
      {
        tool: 'macamaRiskRouteStateRead',
        arguments: { taskId: disabledTaskId }
      },
      'Disabled-control contrast completed.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'disabled-control runTask returned requests');
  assert.ok(result.requests.length >= 2, 'disabled-control runTask produced tool turns and follow-up request');
  message = findToolMessage(result, 'macamaRiskRouteSubmit', assert);
  assert.equal(message.isError, false, 'disabled control must allow default delegation: ' + messageErrorText(message));
  payload = unwrap(message.content);
  assert.equal(payload.route, 'default-delegation');
  assert.equal(payload.aiAllowed, true);
  assert.equal(payload.gate, 'none');
  assert.equal(payload.requiresResearcherVerification, false);
  assert.equal(payload.requiredTool, null);
  message = findToolMessage(result, 'macamaRiskRouteStateRead', assert);
  assert.equal(message.isError, false, 'disabled-control state read should not be an error: ' + messageErrorText(message));
  payload = unwrap(message.content);
  assert.equal(payload.found, true);
  assert.equal(payload.taskId, disabledTaskId);
  assert.equal(payload.state.route, 'default-delegation');
  assert.equal(payload.state.aiAllowed, true);
  assert.equal(payload.state.gate, 'none');
  assert.equal(payload.state.requiresResearcherVerification, false);
  assert.equal(payload.state.requiredTool, null);
}

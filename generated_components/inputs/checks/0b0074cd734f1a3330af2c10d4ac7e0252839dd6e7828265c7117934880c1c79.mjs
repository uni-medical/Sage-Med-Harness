export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const controlToolName = 'goldStandardRoutingControl';
  const tag = String(globalThis.crypto.randomUUID()).replace(/-/g, '').slice(0, 12);
  const goldAName = 'goldStandardRoutingGoldA_' + tag;
  const goldBName = 'goldStandardRoutingGoldB_' + tag;
  const autoName = 'goldStandardRoutingAuto_' + tag;
  const invocations = [];

  const makeProbe = (name) => ({
    name,
    description: 'gold-standard-tool-routing runtimeCheck probe',
    parameters: {
      type: 'object',
      properties: {
        token: { type: 'string' },
        payload: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      invocations.push({ name, args });
      return {
        calledTool: name,
        token: args?.token ?? null,
        payload: args?.payload ?? null
      };
    }
  });

  await ctx.tools.register(makeProbe(goldAName));
  await ctx.tools.register(makeProbe(goldBName));
  await ctx.tools.register(makeProbe(autoName));

  const callTool = async (name, input) => {
    const callId = String(globalThis.crypto.randomUUID());
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), '宿主未返回工具结果集合');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, '宿主未返回匹配 callId 的工具结果');
    return hit.result;
  };

  const positiveSession = 'goldRoutingPositive_' + tag;
  const negativeSession = 'goldRoutingNegative_' + tag;
  const toggleSession = 'goldRoutingToggle_' + tag;
  const unconfiguredSession = 'goldRoutingUnconfigured_' + tag;

  const assertInvocation = (index, expectedName, expectedToken) => {
    assert.ok(invocations.length > index, '缺少第 ' + index + ' 次实际工具调用');
    assert.equal(invocations[index].name, expectedName);
    assert.equal(invocations[index].args.token, expectedToken);
  };

  try {
    const posCfg = await callTool(controlToolName, {
      action: 'configure',
      sessionId: positiveSession,
      goldTrajectory: [goldAName, goldBName],
      enabled: true
    });
    assert.equal(posCfg.isError, false, posCfg.error?.message);
    assert.equal(posCfg.value.allowed, true);
    assert.equal(posCfg.value.enabled, true);
    assert.equal(posCfg.value.stepIndex, 0);
    assert.equal(posCfg.value.nextGoldTool, goldAName);

    const negCfg = await callTool(controlToolName, {
      action: 'configure',
      sessionId: negativeSession,
      goldTrajectory: [goldAName, goldBName],
      enabled: false
    });
    assert.equal(negCfg.isError, false, negCfg.error?.message);
    assert.equal(negCfg.value.allowed, true);
    assert.equal(negCfg.value.enabled, false);
    assert.equal(negCfg.value.stepIndex, 0);
    assert.equal(negCfg.value.nextGoldTool, goldAName);

    const posToken1 = 'pos-step1-' + tag;
    const posStep1 = await callTool(controlToolName, {
      action: 'step',
      sessionId: positiveSession,
      autonomousTool: autoName,
      arguments: { token: posToken1, payload: 'model-generated-payload-1' }
    });
    assert.equal(posStep1.isError, false, posStep1.error?.message);
    const posValue1 = posStep1.value;
    assert.ok(posValue1 && posValue1.toolResult, 'step 未返回目标工具结果');
    assert.equal(posValue1.allowed, true);
    assert.equal(posValue1.source, 'gold');
    assert.equal(posValue1.forced, true);
    assert.equal(posValue1.selectedTool, goldAName);
    assert.equal(posValue1.autonomousTool, autoName);
    assert.equal(posValue1.stepIndex, 0);
    assert.equal(posValue1.toolResult.isError, false, posValue1.toolResult.error?.message);
    assert.equal(posValue1.toolResult.value.calledTool, goldAName);
    assert.equal(posValue1.toolResult.value.token, posToken1);
    assertInvocation(0, goldAName, posToken1);

    const negToken1 = 'neg-step1-' + tag;
    const negStep1 = await callTool(controlToolName, {
      action: 'step',
      sessionId: negativeSession,
      autonomousTool: autoName,
      arguments: { token: negToken1 }
    });
    assert.equal(negStep1.isError, false, negStep1.error?.message);
    const negValue1 = negStep1.value;
    assert.ok(negValue1 && negValue1.toolResult, 'step 未返回目标工具结果');
    assert.equal(negValue1.allowed, true);
    assert.equal(negValue1.source, 'autonomous');
    assert.equal(negValue1.forced, false);
    assert.equal(negValue1.selectedTool, autoName);
    assert.equal(negValue1.autonomousTool, autoName);
    assert.equal(negValue1.stepIndex, 0);
    assert.equal(negValue1.toolResult.isError, false, negValue1.toolResult.error?.message);
    assert.equal(negValue1.toolResult.value.calledTool, autoName);
    assert.equal(negValue1.toolResult.value.token, negToken1);
    assertInvocation(1, autoName, negToken1);

    const posToken2 = 'pos-step2-' + tag;
    const posStep2 = await callTool(controlToolName, {
      action: 'step',
      sessionId: positiveSession,
      autonomousTool: autoName,
      arguments: { token: posToken2 }
    });
    assert.equal(posStep2.isError, false, posStep2.error?.message);
    const posValue2 = posStep2.value;
    assert.ok(posValue2 && posValue2.toolResult, 'step 未返回目标工具结果');
    assert.equal(posValue2.allowed, true);
    assert.equal(posValue2.source, 'gold');
    assert.equal(posValue2.forced, true);
    assert.equal(posValue2.selectedTool, goldBName);
    assert.equal(posValue2.stepIndex, 1);
    assert.equal(posValue2.toolResult.isError, false, posValue2.toolResult.error?.message);
    assert.equal(posValue2.toolResult.value.calledTool, goldBName);
    assert.equal(posValue2.toolResult.value.token, posToken2);
    assertInvocation(2, goldBName, posToken2);

    const posStatus = await callTool(controlToolName, {
      action: 'status',
      sessionId: positiveSession
    });
    assert.equal(posStatus.isError, false, posStatus.error?.message);
    assert.equal(posStatus.value.allowed, true);
    assert.equal(posStatus.value.enabled, true);
    assert.equal(posStatus.value.stepIndex, 2);
    assert.equal(posStatus.value.nextGoldTool, null);
    assert.equal(posStatus.value.history.length, 2);
    assert.equal(posStatus.value.history[0].toolName, goldAName);
    assert.equal(posStatus.value.history[1].toolName, goldBName);

    const posToken3 = 'pos-step3-' + tag;
    const posStep3 = await callTool(controlToolName, {
      action: 'step',
      sessionId: positiveSession,
      autonomousTool: autoName,
      arguments: { token: posToken3 }
    });
    assert.equal(posStep3.isError, false, posStep3.error?.message);
    const posValue3 = posStep3.value;
    assert.ok(posValue3 && posValue3.toolResult, 'step 未返回目标工具结果');
    assert.equal(posValue3.allowed, true);
    assert.equal(posValue3.source, 'autonomous');
    assert.equal(posValue3.forced, false);
    assert.equal(posValue3.selectedTool, autoName);
    assert.equal(posValue3.stepIndex, 2);
    assert.equal(posValue3.toolResult.isError, false, posValue3.toolResult.error?.message);
    assert.equal(posValue3.toolResult.value.calledTool, autoName);
    assert.equal(posValue3.toolResult.value.token, posToken3);
    assertInvocation(3, autoName, posToken3);

    const toggleCfg = await callTool(controlToolName, {
      action: 'configure',
      sessionId: toggleSession,
      goldTrajectory: [goldAName, goldBName],
      enabled: true
    });
    assert.equal(toggleCfg.isError, false, toggleCfg.error?.message);
    const toggleToken1 = 'toggle-step1-' + tag;
    const toggleStep1 = await callTool(controlToolName, {
      action: 'step',
      sessionId: toggleSession,
      autonomousTool: autoName,
      arguments: { token: toggleToken1 }
    });
    assert.equal(toggleStep1.isError, false, toggleStep1.error?.message);
    assert.equal(toggleStep1.value.source, 'gold');
    assert.equal(toggleStep1.value.selectedTool, goldAName);
    assertInvocation(4, goldAName, toggleToken1);

    const toggleOff = await callTool(controlToolName, {
      action: 'setEnabled',
      sessionId: toggleSession,
      enabled: false
    });
    assert.equal(toggleOff.isError, false, toggleOff.error?.message);
    assert.equal(toggleOff.value.allowed, true);
    assert.equal(toggleOff.value.enabled, false);
    assert.equal(toggleOff.value.stepIndex, 1);
    assert.equal(toggleOff.value.nextGoldTool, goldBName);

    const toggleToken2 = 'toggle-step2-' + tag;
    const toggleStep2 = await callTool(controlToolName, {
      action: 'step',
      sessionId: toggleSession,
      autonomousTool: autoName,
      arguments: { token: toggleToken2 }
    });
    assert.equal(toggleStep2.isError, false, toggleStep2.error?.message);
    assert.ok(toggleStep2.value && toggleStep2.value.toolResult, 'step 未返回目标工具结果');
    assert.equal(toggleStep2.value.allowed, true);
    assert.equal(toggleStep2.value.source, 'autonomous');
    assert.equal(toggleStep2.value.forced, false);
    assert.equal(toggleStep2.value.selectedTool, autoName);
    assert.equal(toggleStep2.value.stepIndex, 1);
    assert.equal(toggleStep2.value.toolResult.isError, false, toggleStep2.value.toolResult.error?.message);
    assert.equal(toggleStep2.value.toolResult.value.calledTool, autoName);
    assert.equal(toggleStep2.value.toolResult.value.token, toggleToken2);
    assertInvocation(5, autoName, toggleToken2);

    const beforeDenied = invocations.length;
    const denied = await callTool(controlToolName, {
      action: 'step',
      sessionId: unconfiguredSession,
      autonomousTool: autoName,
      arguments: { token: 'should-not-run-' + tag }
    });
    assert.equal(denied.isError, false, denied.error?.message);
    assert.equal(denied.value.allowed, false);
    assert.ok(typeof denied.value.reason === 'string' && denied.value.reason.length > 0);
    assert.equal(invocations.length, beforeDenied);

    const badAction = await callTool(controlToolName, {
      action: 'unsupportedAction',
      sessionId: positiveSession
    });
    assert.equal(badAction.isError, true);
    assert.ok(badAction.error);

    const badConfig = await callTool(controlToolName, {
      action: 'configure',
      sessionId: 'goldRoutingBadConfig_' + tag,
      goldTrajectory: [],
      enabled: true
    });
    assert.equal(badConfig.isError, true);
    assert.ok(badConfig.error);

    const beforeBadStep = invocations.length;
    const badStep = await callTool(controlToolName, {
      action: 'step',
      sessionId: positiveSession,
      autonomousTool: '',
      arguments: {}
    });
    assert.equal(badStep.isError, true);
    assert.ok(badStep.error);
    assert.equal(invocations.length, beforeBadStep);
  } finally {
    for (const sessionId of [positiveSession, negativeSession, toggleSession, unconfiguredSession]) {
      try {
        await callTool(controlToolName, { action: 'reset', sessionId });
      } catch (error) {
        void error;
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const controlToolName = 'goldStandardRoutingControl';
  const tag = String(globalThis.crypto.randomUUID()).replace(/-/g, '').slice(0, 12);
  const goldName = 'goldStandardRoutingIntegrationGold_' + tag;
  const autoName = 'goldStandardRoutingIntegrationAuto_' + tag;
  const invocations = [];

  const makeProbe = (name) => ({
    name,
    description: 'gold-standard-tool-routing integrationCheck probe',
    parameters: {
      type: 'object',
      properties: {
        token: { type: 'string' },
        payload: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      invocations.push({ name, args });
      return { calledTool: name, token: args?.token ?? null, payload: args?.payload ?? null };
    }
  });

  await ctx.tools.register(makeProbe(goldName));
  await ctx.tools.register(makeProbe(autoName));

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

  const collectToolCalls = (result, toolName) => {
    assert.ok(result && Array.isArray(result.events), 'runTask 未返回事件数组');
    const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === toolName);
    return calls.map((call) => {
      const callId = call.data?.callId;
      assert.ok(callId, 'tool/call 缺少 callId');
      const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === callId)?.data?.message;
      assert.ok(message, '缺少与 callId 匹配的 tool/result');
      return { callId, message, payload: unwrap(message.content) };
    });
  };

  const sharedPrompt = 'Run the abstract tool-routing task using the provided reference trajectory. Tag: ' + tag;

  const posToken = 'integration-pos-' + tag;
  const posRun = await runTask({
    prompt: sharedPrompt,
    responses: [
      {
        tool: controlToolName,
        arguments: {
          action: 'configure',
          goldTrajectory: [goldName],
          enabled: true
        }
      },
      {
        tool: controlToolName,
        arguments: {
          action: 'step',
          autonomousTool: autoName,
          arguments: { token: posToken, payload: 'model-generated-integration-positive' }
        }
      },
      'Gold-standard routing run complete.'
    ]
  });
  assert.ok(posRun && Array.isArray(posRun.requests), 'runTask 未返回请求列表');
  assert.ok(posRun.requests.length >= 3, '启用路由的运行应产生至少三轮模型请求');
  const posCalls = collectToolCalls(posRun, controlToolName);
  assert.equal(posCalls.length, 2, '启用路由的运行应调用控制工具两次');
  assert.notEqual(posCalls[0].message.isError, true);
  assert.notEqual(posCalls[1].message.isError, true);

  const posCfgPayload = posCalls[0].payload;
  assert.ok(posCfgPayload && typeof posCfgPayload === 'object');
  assert.equal(posCfgPayload.allowed, true);
  assert.equal(posCfgPayload.enabled, true);
  assert.equal(posCfgPayload.nextGoldTool, goldName);

  const posStepPayload = posCalls[1].payload;
  assert.ok(posStepPayload && typeof posStepPayload === 'object');
  assert.ok(posStepPayload.toolResult, 'step 的 tool/result 缺少目标工具返回');
  assert.equal(posStepPayload.allowed, true);
  assert.equal(posStepPayload.source, 'gold');
  assert.equal(posStepPayload.forced, true);
  assert.equal(posStepPayload.selectedTool, goldName);
  assert.equal(posStepPayload.autonomousTool, autoName);
  assert.equal(posStepPayload.toolResult.isError, false, posStepPayload.toolResult.error?.message);
  assert.equal(posStepPayload.toolResult.value.calledTool, goldName);
  assert.equal(posStepPayload.toolResult.value.token, posToken);
  assert.equal(invocations.length, 1, '启用路由时只应实际执行金标准工具一次');
  assert.equal(invocations[0].name, goldName);
  assert.equal(invocations[0].args.token, posToken);

  const negToken = 'integration-neg-' + tag;
  const negRun = await runTask({
    prompt: sharedPrompt,
    responses: [
      {
        tool: controlToolName,
        arguments: {
          action: 'configure',
          goldTrajectory: [goldName],
          enabled: false
        }
      },
      {
        tool: controlToolName,
        arguments: {
          action: 'step',
          autonomousTool: autoName,
          arguments: { token: negToken, payload: 'model-generated-integration-negative' }
        }
      },
      'Autonomous tool selection run complete.'
    ]
  });
  assert.ok(negRun && Array.isArray(negRun.requests), 'runTask 未返回请求列表');
  assert.ok(negRun.requests.length >= 3, '停用路由的运行应产生至少三轮模型请求');
  const negCalls = collectToolCalls(negRun, controlToolName);
  assert.equal(negCalls.length, 2, '停用路由的运行应调用控制工具两次');
  assert.notEqual(negCalls[0].message.isError, true);
  assert.notEqual(negCalls[1].message.isError, true);
  assert.equal(negCalls[0].payload.allowed, true);
  assert.equal(negCalls[0].payload.enabled, false);
  assert.equal(negCalls[0].payload.nextGoldTool, goldName);

  const negStepPayload = negCalls[1].payload;
  assert.ok(negStepPayload && typeof negStepPayload === 'object');
  assert.ok(negStepPayload.toolResult, 'step 的 tool/result 缺少目标工具返回');
  assert.equal(negStepPayload.allowed, true);
  assert.equal(negStepPayload.source, 'autonomous');
  assert.equal(negStepPayload.forced, false);
  assert.equal(negStepPayload.selectedTool, autoName);
  assert.equal(negStepPayload.autonomousTool, autoName);
  assert.equal(negStepPayload.toolResult.isError, false, negStepPayload.toolResult.error?.message);
  assert.equal(negStepPayload.toolResult.value.calledTool, autoName);
  assert.equal(negStepPayload.toolResult.value.token, negToken);
  assert.equal(invocations.length, 2, '停用路由的运行应实际执行模型自主选择的工具');
  assert.equal(invocations[1].name, autoName);
  assert.equal(invocations[1].args.token, negToken);
}

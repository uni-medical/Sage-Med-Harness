export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'wrongRequestRunCancellation';
  const unique = globalThis.crypto.randomUUID();

  assert.equal(typeof (ctx.tools && ctx.tools.definitions), 'function', 'ctx.tools.definitions 必须可用');
  assert.equal(typeof (ctx.tools && ctx.tools.execute), 'function', 'ctx.tools.execute 必须可用');
  assert.equal(typeof (ctx.agents && ctx.agents.create), 'function', 'ctx.agents.create 必须可用');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), '工具定义必须为数组');
  const registered = definitions.filter((definition) => definition && definition.name === TOOL_NAME);
  assert.equal(registered.length, 1, '应唯一注册 wrongRequestRunCancellation');

  const invokeTool = async (agent, args) => {
    const callId = globalThis.crypto.randomUUID();
    const request = {
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: TOOL_NAME,
          arguments: JSON.stringify(args)
        }
      ],
      signal: new AbortController().signal
    };
    if (agent) request.agent = agent;
    const batch = await ctx.tools.execute(request);
    assert.ok(batch && Array.isArray(batch.results), '工具批量执行必须返回 results 数组');
    const hit = batch.results.find((entry) => entry && entry.callId === callId);
    assert.ok(hit, '应按 callId 找到工具执行结果');
    const item = hit.result;
    assert.ok(item, '工具结果信封必须存在');
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : '工具协议错误');
    return item.value;
  };

  let createdA = null;
  let createdB = null;
  try {
    const requestedSessionA = 'wrc-agent-a-' + unique;
    const requestedSessionB = 'wrc-agent-b-' + unique;
    createdA = await ctx.agents.create({ sessionId: requestedSessionA });
    const agentA = createdA && (createdA.agent ?? createdA);
    assert.ok(agentA, '应创建真实 Agent A');
    createdB = await ctx.agents.create({ sessionId: requestedSessionB });
    const agentB = createdB && (createdB.agent ?? createdB);
    assert.ok(agentB, '应创建真实 Agent B');

    const sessionA = (agentA.id ?? (agentA.session && agentA.session.id)) || requestedSessionA;
    const sessionB = (agentB.id ?? (agentB.session && agentB.session.id)) || requestedSessionB;

    assert.equal(typeof agentA.cancel, 'function', 'Agent A 必须提供 cancel()');
    assert.equal(typeof agentB.cancel, 'function', 'Agent B 必须提供 cancel()');

    let cancelCountA = 0;
    let cancelCountB = 0;
    const originalCancelA = agentA.cancel.bind(agentA);
    const originalCancelB = agentB.cancel.bind(agentB);
    agentA.cancel = (...args) => {
      cancelCountA += 1;
      return originalCancelA(...args);
    };
    agentB.cancel = (...args) => {
      cancelCountB += 1;
      return originalCancelB(...args);
    };

    const runPositive = 'wrc-run-positive-' + unique;
    let payload = await invokeTool(agentA, {
      action: 'startRun',
      runId: runPositive,
      sessionId: sessionA,
      cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 0);
    assert.equal(payload.receivedRequestCount, 0);
    assert.equal(payload.sessionId, sessionA);
    assert.ok(payload.policy, '显式阈值应被保存');
    assert.equal(payload.policy.enabled, true);
    assert.equal(payload.policy.maxWrongRequests, 2);
    assert.equal(cancelCountA, 0);

    payload = await invokeTool(agentA, { action: 'checkRequest', runId: runPositive });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, true);
    assert.equal(payload.phase, 'request');
    assert.equal(payload.reason, null);

    payload = await invokeTool(agentA, {
      action: 'recordRequestResult',
      runId: runPositive,
      requestResult: { kind: 'invalid' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.accepted, true);
    assert.equal(payload.cancelledNow, false);
    assert.equal(payload.reason, null);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 1);
    assert.equal(payload.receivedRequestCount, 1);
    assert.equal(cancelCountA, 0);

    payload = await invokeTool(agentA, {
      action: 'recordRequestResult',
      runId: runPositive,
      requestResult: { kind: 'released' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.accepted, true);
    assert.equal(payload.cancelledNow, false);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 1);
    assert.equal(payload.receivedRequestCount, 2);
    assert.equal(cancelCountA, 0);

    payload = await invokeTool(agentA, { action: 'checkRound', runId: runPositive });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, true);
    assert.equal(payload.phase, 'round');
    assert.equal(payload.reason, null);

    payload = await invokeTool(agentA, {
      action: 'recordRequestResult',
      runId: runPositive,
      requestResult: JSON.stringify({ kind: 'invalid' })
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.accepted, true);
    assert.equal(payload.cancelledNow, true);
    assert.equal(payload.reason, 'too-many-wrong-requests');
    assert.equal(payload.status, 'cancelled');
    assert.equal(payload.wrongRequestCount, 2);
    assert.equal(payload.receivedRequestCount, 3);
    assert.equal(payload.cancelReason, 'too-many-wrong-requests');
    assert.equal(cancelCountA, 1, '达到阈值必须立即调用关联 Agent 的 cancel()');
    assert.equal(cancelCountB, 0, '其他会话 Agent 不应被取消');

    payload = await invokeTool(agentB, { action: 'checkRequest', runId: runPositive });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, false);
    assert.equal(payload.phase, 'request');
    assert.equal(payload.reason, 'run-cancelled');
    assert.equal(payload.status, 'cancelled');

    payload = await invokeTool(agentB, { action: 'checkRound', runId: runPositive });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, false);
    assert.equal(payload.phase, 'round');
    assert.equal(payload.reason, 'run-cancelled');

    payload = await invokeTool(agentB, {
      action: 'recordRequestResult',
      runId: runPositive,
      requestResult: { kind: 'invalid' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.accepted, false);
    assert.equal(payload.cancelledNow, false);
    assert.equal(payload.reason, 'run-cancelled');
    assert.equal(payload.status, 'cancelled');
    assert.equal(payload.wrongRequestCount, 2);
    assert.equal(payload.receivedRequestCount, 3);
    assert.equal(cancelCountA, 1);

    const runSibling = 'wrc-run-sibling-' + unique;
    payload = await invokeTool(agentB, {
      action: 'startRun',
      runId: runSibling,
      sessionId: sessionB,
      cancelThreshold: { maxWrongRequests: 2, countKinds: ['invalid'] }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.ok(payload.policy, '省略 enabled 时仍应保存阈值');
    assert.equal(payload.policy.enabled, true);
    assert.equal(payload.policy.maxWrongRequests, 2);

    payload = await invokeTool(agentB, {
      action: 'recordRequestResult',
      runId: runSibling,
      requestResult: { kind: 'invalid' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 1);
    assert.equal(payload.cancelledNow, false);

    payload = await invokeTool(agentB, {
      action: 'recordRequestResult',
      runId: runSibling,
      requestResult: { kind: 'redirected' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 1);
    assert.equal(payload.receivedRequestCount, 2);
    assert.equal(payload.cancelledNow, false);
    assert.equal(cancelCountB, 0);

    payload = await invokeTool(agentB, { action: 'checkRound', runId: runSibling });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, true);
    assert.equal(payload.phase, 'round');

    payload = await invokeTool(agentB, {
      action: 'recordRequestResult',
      runId: runSibling,
      requestResult: { kind: '' }
    });
    assert.equal(payload.ok, false, '空 kind 应被拒绝');
    assert.ok(typeof payload.error === 'string' && payload.error.length > 0, '空 kind 应返回错误说明');

    payload = await invokeTool(agentB, { action: 'getRunStatus', runId: runSibling });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 1);
    assert.equal(payload.receivedRequestCount, 2);

    const runDisabled = 'wrc-run-disabled-' + unique;
    payload = await invokeTool(agentB, {
      action: 'startRun',
      runId: runDisabled,
      sessionId: sessionB,
      cancelThreshold: { enabled: false, maxWrongRequests: 1, countKinds: ['invalid'] }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.ok(payload.policy, '停用配置仍应被保存');
    assert.equal(payload.policy.enabled, false);

    payload = await invokeTool(agentB, {
      action: 'recordRequestResult',
      runId: runDisabled,
      requestResult: { kind: 'invalid' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 1);
    assert.equal(payload.receivedRequestCount, 1);
    assert.equal(payload.cancelledNow, false);
    assert.equal(cancelCountB, 0);

    payload = await invokeTool(agentB, { action: 'checkRequest', runId: runDisabled });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, true);
    assert.equal(payload.phase, 'request');

    payload = await invokeTool(agentB, { action: 'checkRound', runId: runDisabled });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, true);
    assert.equal(payload.phase, 'round');

    const runMissing = 'wrc-run-missing-' + unique;
    payload = await invokeTool(agentB, {
      action: 'startRun',
      runId: runMissing,
      sessionId: sessionB
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.policy, null);
    assert.ok(payload.missingConfiguration.includes('cancelThreshold'), '未配置阈值应标注缺失');

    payload = await invokeTool(agentB, {
      action: 'recordRequestResult',
      runId: runMissing,
      requestResult: { kind: 'invalid' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.accepted, true);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 0);
    assert.equal(payload.receivedRequestCount, 1);
    assert.equal(payload.cancelledNow, false);

    payload = await invokeTool(agentB, { action: 'checkRound', runId: runMissing });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.allowed, true);
    assert.equal(payload.phase, 'round');

    const runPartial = 'wrc-run-partial-' + unique;
    payload = await invokeTool(agentB, {
      action: 'startRun',
      runId: runPartial,
      sessionId: sessionB,
      cancelThreshold: { maxWrongRequests: 1 }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.policy, null);
    assert.ok(payload.missingConfiguration.includes('countKinds'), '缺少 countKinds 时不应触发取消');

    payload = await invokeTool(agentB, {
      action: 'recordRequestResult',
      runId: runPartial,
      requestResult: { kind: 'invalid' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 0);
    assert.equal(payload.cancelledNow, false);

    const runCustom = 'wrc-run-custom-' + unique;
    payload = await invokeTool(null, {
      action: 'startRun',
      runId: runCustom,
      cancelThreshold: JSON.stringify({ maxWrongRequests: 1, countKinds: ['redirected'] })
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.ok(payload.policy, 'JSON 字符串阈值应被解析保存');
    assert.equal(payload.policy.maxWrongRequests, 1);
    assert.equal(payload.policy.countKinds.length, 1);
    assert.equal(payload.policy.countKinds[0], 'redirected');

    payload = await invokeTool(null, {
      action: 'recordRequestResult',
      runId: runCustom,
      requestResult: { kind: 'invalid' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'active');
    assert.equal(payload.wrongRequestCount, 0);
    assert.equal(payload.cancelledNow, false);

    payload = await invokeTool(null, {
      action: 'recordRequestResult',
      runId: runCustom,
      requestResult: { kind: 'redirected' }
    });
    assert.equal(payload.ok, true, payload.error);
    assert.equal(payload.status, 'cancelled');
    assert.equal(payload.wrongRequestCount, 1);
    assert.equal(payload.cancelledNow, true);
    assert.equal(payload.reason, 'too-many-wrong-requests');

    const runBad = 'wrc-run-bad-' + unique;
    payload = await invokeTool(agentB, {
      action: 'startRun',
      runId: runBad,
      cancelThreshold: { maxWrongRequests: 0, countKinds: ['invalid'] }
    });
    assert.equal(payload.ok, false, 'maxWrongRequests=0 应被业务拒绝');
    assert.ok(typeof payload.error === 'string' && payload.error.length > 0, '非法阈值应返回错误说明');
    assert.ok(payload.error.includes('maxWrongRequests'), '错误说明应指明 maxWrongRequests');

    payload = await invokeTool(agentB, { action: 'getRunStatus', runId: runBad });
    assert.equal(payload.ok, false, '非法阈值配置不应创建运行');

    payload = await invokeTool(agentB, {
      action: 'startRun',
      runId: runBad + '-json',
      cancelThreshold: '{bad json'
    });
    assert.equal(payload.ok, false, '非法 JSON 阈值应被业务拒绝');
    assert.ok(typeof payload.error === 'string' && payload.error.includes('cancelThreshold'), '错误说明应指明 cancelThreshold');

    assert.equal(cancelCountB, 0, '未被取消的运行或 Agent B 不应收到 cancel()');
  } finally {
    if (createdA && typeof createdA.dispose === 'function') {
      try {
        await createdA.dispose();
      } catch (error) {}
    }
    if (createdB && typeof createdB.dispose === 'function') {
      try {
        await createdB.dispose();
      } catch (error) {}
    }
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (error) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (error) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (error) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

function extractToolPayloads(result, assert) {
  assert.ok(result && Array.isArray(result.events), 'runTask 必须返回 events 数组');
  const calls = result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === 'wrongRequestRunCancellation');
  assert.ok(calls.length > 0, '应出现已注册工具调用事件');
  return calls.map((call) => {
    assert.ok(call.data.callId, 'tool/call 必须提供 callId');
    const message = result.events
      .filter((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId)
      .map((event) => event.data.message)[0];
    assert.ok(message, '应按 callId 关联到 tool/result 消息');
    assert.notEqual(message.isError, true, '工具事件不应是协议错误');
    return unwrap(message.content);
  });
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const TOOL_NAME = 'wrongRequestRunCancellation';
  const unique = globalThis.crypto.randomUUID();

  assert.equal(typeof runTask, 'function', 'runTask 必须可用');
  assert.equal(typeof (ctx.tools && ctx.tools.definitions), 'function', 'ctx.tools.definitions 必须可用');
  assert.equal(typeof (ctx.agents && ctx.agents.create), 'function', 'ctx.agents.create 必须可用');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), '工具定义必须为数组');
  const registered = definitions.filter((definition) => definition && definition.name === TOOL_NAME);
  assert.equal(registered.length, 1, '应唯一注册 wrongRequestRunCancellation');

  let secondaryCreated = null;
  try {
    const requestedSecondarySession = 'wrc-integration-secondary-' + unique;
    secondaryCreated = await ctx.agents.create({ sessionId: requestedSecondarySession });
    const secondaryAgent = secondaryCreated && (secondaryCreated.agent ?? secondaryCreated);
    assert.ok(secondaryAgent, '应创建真实次级 Agent');
    const secondarySessionId = (secondaryAgent.id ?? (secondaryAgent.session && secondaryAgent.session.id)) || requestedSecondarySession;

    assert.equal(typeof secondaryAgent.cancel, 'function', '次级 Agent 必须提供 cancel()');
    let secondaryCancelCount = 0;
    const originalSecondaryCancel = secondaryAgent.cancel.bind(secondaryAgent);
    secondaryAgent.cancel = (...args) => {
      secondaryCancelCount += 1;
      return originalSecondaryCancel(...args);
    };

    const runPositive = 'wrc-integration-positive-' + unique;
    let result = await runTask({
      prompt: '合成评估任务：按显式阈值累计错误请求并确认未达阈值时运行继续。',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'startRun',
            runId: runPositive,
            cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'recordRequestResult',
            runId: runPositive,
            requestResult: { kind: 'invalid' }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'checkRound',
            runId: runPositive
          }
        },
        '合成确认：未达到阈值，运行与回合继续。'
      ]
    });
    assert.ok(result.requests.length >= 4, '应至少产生 4 次请求');
    let payloads = extractToolPayloads(result, assert);
    assert.equal(payloads.length, 3, '应获得 3 个工具结果');
    assert.equal(payloads[0].ok, true, payloads[0].error);
    assert.equal(payloads[0].status, 'active');
    assert.equal(payloads[0].wrongRequestCount, 0);
    assert.equal(payloads[1].ok, true, payloads[1].error);
    assert.equal(payloads[1].accepted, true);
    assert.equal(payloads[1].cancelledNow, false);
    assert.equal(payloads[1].status, 'active');
    assert.equal(payloads[1].wrongRequestCount, 1);
    assert.equal(payloads[2].ok, true, payloads[2].error);
    assert.equal(payloads[2].allowed, true);
    assert.equal(payloads[2].phase, 'round');
    assert.equal(payloads[2].reason, null);
    assert.equal(secondaryCancelCount, 0, '未取消的运行不应调用次级 Agent cancel()');

    const runBelow = 'wrc-integration-below-' + unique;
    result = await runTask({
      prompt: '合成评估：未达阈值时不得取消关联 Agent。',
      responses: [
        { tool: TOOL_NAME, arguments: { action: 'startRun', runId: runBelow, sessionId: secondarySessionId, cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] } } },
        { tool: TOOL_NAME, arguments: { action: 'recordRequestResult', runId: runBelow, requestResult: { kind: 'invalid' } } },
        '合成确认：未达到阈值，运行继续。'
      ]
    });
    payloads = extractToolPayloads(result, assert);
    assert.equal(payloads.length, 2);
    assert.equal(payloads[1].status, 'active');
    assert.equal(payloads[1].cancelledNow, false);
    assert.equal(secondaryCancelCount, 0, '未达到阈值前不应取消 Agent');
    const runCancel = 'wrc-integration-cancel-' + unique;
    result = await runTask({
      prompt: '合成评估任务：对关联次级 Agent 的模型-病例运行累计错误请求并在阈值处取消。',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'startRun',
            runId: runCancel,
            sessionId: secondarySessionId,
            cancelThreshold: { enabled: true, maxWrongRequests: 2, countKinds: ['invalid'] }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'recordRequestResult',
            runId: runCancel,
            requestResult: { kind: 'invalid' }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'recordRequestResult',
            runId: runCancel,
            requestResult: { kind: 'invalid' }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'recordRequestResult',
            runId: runCancel,
            requestResult: { kind: 'invalid' }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'checkRound',
            runId: runCancel
          }
        },
        '合成确认：取消后当前承载回合仍正常完成。'
      ]
    });
    assert.ok(result.requests.length >= 6, '应至少产生 6 次请求');
    payloads = extractToolPayloads(result, assert);
    assert.equal(payloads.length, 5, '应获得 5 个工具结果');
    assert.equal(payloads[0].ok, true, payloads[0].error);
    assert.equal(payloads[0].status, 'active');
    assert.equal(payloads[0].sessionId, secondarySessionId);
    assert.equal(payloads[1].ok, true, payloads[1].error);
    assert.equal(payloads[1].accepted, true);
    assert.equal(payloads[1].cancelledNow, false);
    assert.equal(payloads[1].status, 'active');
    assert.equal(payloads[1].wrongRequestCount, 1);
    assert.equal(secondaryCancelCount, 1, '达到阈值后应调用关联次级 Agent 的 cancel()'); //1, '达到阈值后执行断言的观测点应已有一次取消调用');
    assert.equal(payloads[2].ok, true, payloads[2].error);
    assert.equal(payloads[2].accepted, true);
    assert.equal(payloads[2].cancelledNow, true);
    assert.equal(payloads[2].status, 'cancelled');
    assert.equal(payloads[2].wrongRequestCount, 2);
    assert.equal(payloads[2].receivedRequestCount, 2);
    assert.equal(payloads[2].reason, 'too-many-wrong-requests');
    assert.equal(payloads[2].cancelReason, 'too-many-wrong-requests');
    assert.equal(secondaryCancelCount, 1, '达到阈值必须立即调用关联次级 Agent 的 cancel()');
    assert.equal(payloads[3].ok, true, payloads[3].error);
    assert.equal(payloads[3].accepted, false);
    assert.equal(payloads[3].cancelledNow, false);
    assert.equal(payloads[3].reason, 'run-cancelled');
    assert.equal(payloads[3].status, 'cancelled');
    assert.equal(payloads[3].wrongRequestCount, 2);
    assert.equal(payloads[3].receivedRequestCount, 2);
    assert.equal(payloads[4].ok, true, payloads[4].error);
    assert.equal(payloads[4].allowed, false);
    assert.equal(payloads[4].phase, 'round');
    assert.equal(payloads[4].reason, 'run-cancelled');
    assert.equal(secondaryCancelCount, 1);

    const runDisabled = 'wrc-integration-disabled-' + unique;
    result = await runTask({
      prompt: '合成评估任务：显式停用时达到计数值也不取消。',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'startRun',
            runId: runDisabled,
            cancelThreshold: { enabled: false, maxWrongRequests: 1, countKinds: ['invalid'] }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'recordRequestResult',
            runId: runDisabled,
            requestResult: { kind: 'invalid' }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'checkRequest',
            runId: runDisabled
          }
        },
        '合成确认：停用时请求门控继续放行。'
      ]
    });
    assert.ok(result.requests.length >= 4, '应至少产生 4 次请求');
    payloads = extractToolPayloads(result, assert);
    assert.equal(payloads.length, 3, '应获得 3 个工具结果');
    assert.equal(payloads[0].ok, true, payloads[0].error);
    assert.equal(payloads[0].status, 'active');
    assert.equal(payloads[1].ok, true, payloads[1].error);
    assert.equal(payloads[1].status, 'active');
    assert.equal(payloads[1].wrongRequestCount, 1);
    assert.equal(payloads[1].cancelledNow, false);
    assert.equal(payloads[2].ok, true, payloads[2].error);
    assert.equal(payloads[2].allowed, true);
    assert.equal(payloads[2].phase, 'request');

    const runMissing = 'wrc-integration-missing-' + unique;
    result = await runTask({
      prompt: '合成评估任务：未配置阈值时不触发取消。',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'startRun',
            runId: runMissing
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'recordRequestResult',
            runId: runMissing,
            requestResult: { kind: 'invalid' }
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'checkRound',
            runId: runMissing
          }
        },
        '合成确认：未配置阈值时回合继续。'
      ]
    });
    assert.ok(result.requests.length >= 4, '应至少产生 4 次请求');
    payloads = extractToolPayloads(result, assert);
    assert.equal(payloads.length, 3, '应获得 3 个工具结果');
    assert.equal(payloads[0].ok, true, payloads[0].error);
    assert.equal(payloads[0].status, 'active');
    assert.equal(payloads[0].policy, null);
    assert.ok(payloads[0].missingConfiguration.includes('cancelThreshold'), '应标注阈值缺失');
    assert.equal(payloads[1].ok, true, payloads[1].error);
    assert.equal(payloads[1].accepted, true);
    assert.equal(payloads[1].status, 'active');
    assert.equal(payloads[1].wrongRequestCount, 0);
    assert.equal(payloads[1].cancelledNow, false);
    assert.equal(payloads[2].ok, true, payloads[2].error);
    assert.equal(payloads[2].allowed, true);
    assert.equal(payloads[2].phase, 'round');

    const runBad = 'wrc-integration-bad-' + unique;
    result = await runTask({
      prompt: '合成评估任务：非法阈值配置必须被业务拒绝。',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'startRun',
            runId: runBad,
            cancelThreshold: { maxWrongRequests: 0, countKinds: ['invalid'] }
          }
        },
        '合成确认：非法配置被拒绝。'
      ]
    });
    assert.ok(result.requests.length >= 2, '应至少产生 2 次请求');
    payloads = extractToolPayloads(result, assert);
    assert.equal(payloads.length, 1, '应获得 1 个工具结果');
    assert.equal(payloads[0].ok, false, 'maxWrongRequests=0 应被拒绝');
    assert.ok(typeof payloads[0].error === 'string' && payloads[0].error.includes('maxWrongRequests'), '错误说明应指明 maxWrongRequests');
  } finally {
    if (secondaryCreated && typeof secondaryCreated.dispose === 'function') {
      try {
        await secondaryCreated.dispose();
      } catch (error) {}
    }
  }
}

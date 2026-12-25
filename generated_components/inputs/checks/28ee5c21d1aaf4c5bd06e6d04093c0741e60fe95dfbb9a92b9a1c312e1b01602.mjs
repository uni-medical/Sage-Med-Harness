const TOOL_NAME = 'mac-termination-gate-check';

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

async function callTool(ctx, assert, name, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execution must return a results array');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + callId);
  return hit.result;
}

async function callGateSuccess(ctx, assert, args, callId) {
  const item = await callTool(ctx, assert, TOOL_NAME, args, callId);
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value && typeof item.value === 'object', 'gate tool must return a value object');
  return item.value;
}

function readToolInteraction(assert, result, toolName, index) {
  const calls = result.events.filter((event) => event.type === 'tool/call' && event.data?.name === toolName);
  const call = calls[index];
  assert.ok(call?.data?.callId, 'missing ' + toolName + ' call at index ' + index);
  const decodedArguments = JSON.parse(call.data.arguments);
  const message = result.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'missing tool/result for callId ' + call.data.callId);
  assert.notEqual(message.isError, true, message.error?.message);
  return {
    call,
    decodedArguments,
    message,
    payload: unwrap(message.content)
  };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some((def) => def.name === TOOL_NAME), 'tool ' + TOOL_NAME + ' must be registered');

  const stamp = globalThis.crypto.randomUUID();

  // 原文停止规则：监督代理判定差分已稳定即终止，即使轮次 3 未到 13。
  const positiveId = `mac-gate-positive-${stamp}`;
  const positive = await callGateSuccess(ctx, assert, {
    discussionId: positiveId,
    turnCount: 3,
    stabelized: true
  }, `call-positive-${stamp}`);
  assert.equal(positive.discussionId, positiveId);
  assert.equal(positive.discussionState, 'terminated');
  assert.equal(positive.speechScheduleBlock, true);
  assert.equal(positive.terminationCause, 'differential_stabilized');
  assert.equal(positive.turnCount, 3);

  // 同一讨论触发后保持锁定：后续即使输入未稳定且轮次更低，也不恢复 active。
  const latched = await callGateSuccess(ctx, assert, {
    discussionId: positiveId,
    turnCount: 1,
    stabelized: false
  }, `call-latched-${stamp}`);
  assert.equal(latched.discussionState, 'terminated');
  assert.equal(latched.speechScheduleBlock, true);
  assert.equal(latched.terminationCause, 'differential_stabilized');
  assert.equal(latched.turnCount, Math.max(3, 1));

  // 两条件均未满足：3 < 13 且差分未稳定，应保持 active / 不阻断，可进入下一发言轮次 4。
  const activeId = `mac-gate-active-${stamp}`;
  const active = await callGateSuccess(ctx, assert, {
    discussionId: activeId,
    turnCount: 3,
    stabelized: false
  }, `call-active-${stamp}`);
  assert.equal(active.discussionState, 'active');
  assert.equal(active.speechScheduleBlock, false);
  assert.equal(active.terminationCause, null);
  assert.equal(active.turnCount, 3);

  const activeNext = await callGateSuccess(ctx, assert, {
    discussionId: activeId,
    turnCount: 4,
    stabelized: false
  }, `call-active-next-${stamp}`);
  assert.equal(activeNext.discussionState, 'active');
  assert.equal(activeNext.speechScheduleBlock, false);
  assert.equal(activeNext.terminationCause, null);
  assert.equal(activeNext.turnCount, 4);

  // 硬上限边界：12 < 13 继续；13 >= 13 触发终止。
  const limitId = `mac-gate-limit-${stamp}`;
  const atTwelve = await callGateSuccess(ctx, assert, {
    discussionId: limitId,
    turnCount: 12,
    stabelized: false
  }, `call-twelve-${stamp}`);
  assert.equal(atTwelve.discussionState, 'active');
  assert.equal(atTwelve.speechScheduleBlock, false);
  assert.equal(atTwelve.terminationCause, null);
  assert.equal(atTwelve.turnCount, 12);

  const atThirteen = await callGateSuccess(ctx, assert, {
    discussionId: limitId,
    turnCount: 13,
    stabelized: false
  }, `call-thirteen-${stamp}`);
  assert.equal(atThirteen.discussionState, 'terminated');
  assert.equal(atThirteen.speechScheduleBlock, true);
  assert.equal(atThirteen.terminationCause, 'turn_limit_13');
  assert.equal(atThirteen.turnCount, 13);

  // 监督判定缺失按 false：12 轮不能因缺失判定终止，13 轮由硬上限终止。
  const missingId = `mac-gate-missing-${stamp}`;
  const missingTwelve = await callGateSuccess(ctx, assert, {
    discussionId: missingId,
    turnCount: 12
  }, `call-missing-twelve-${stamp}`);
  assert.equal(missingTwelve.discussionState, 'active');
  assert.equal(missingTwelve.speechScheduleBlock, false);
  assert.equal(missingTwelve.terminationCause, null);
  assert.equal(missingTwelve.turnCount, 12);

  const missingThirteen = await callGateSuccess(ctx, assert, {
    discussionId: missingId,
    turnCount: 13
  }, `call-missing-thirteen-${stamp}`);
  assert.equal(missingThirteen.discussionState, 'terminated');
  assert.equal(missingThirteen.speechScheduleBlock, true);
  assert.equal(missingThirteen.terminationCause, 'turn_limit_13');
  assert.equal(missingThirteen.turnCount, 13);

  // 非法输入拒绝路径：负轮次和非布尔稳定判定不能当作有效检查继续。
  const illegalTurn = await callTool(ctx, assert, TOOL_NAME, {
    discussionId: `mac-gate-illegal-turn-${stamp}`,
    turnCount: -1
  }, `call-illegal-turn-${stamp}`);
  assert.equal(illegalTurn.isError, true, 'negative turnCount must be rejected');

  const illegalJudgment = await callTool(ctx, assert, TOOL_NAME, {
    discussionId: `mac-gate-illegal-judgment-${stamp}`,
    turnCount: 3,
    stabelized: 'yes'
  }, `call-illegal-judgment-${stamp}`);
  assert.equal(illegalJudgment.isError, true, 'non-boolean stabelized must be rejected');
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const stamp = globalThis.crypto.randomUUID();

  // 启用路径 A：监督判定稳定，3 轮即终止并锁定。
  const stableId = `mac-gate-int-stable-${stamp}`;
  const stable = await runTask({
    prompt: 'Run the MAC termination gate when the supervisor reports the differential has stabilized, then verify the terminated state stays locked.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          discussionId: stableId,
          turnCount: 3,
          stabelized: true
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          discussionId: stableId,
          turnCount: 4,
          stabelized: false
        }
      },
      'Termination gate check completed.'
    ]
  });
  assert.ok(stable.requests.length >= 3, 'stable scenario must execute two tool rounds and a follow-up request');
  const stableCalls = stable.events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL_NAME);
  assert.equal(stableCalls.length, 2, 'stable scenario must execute exactly two gate calls');

  const stableFirst = readToolInteraction(assert, stable, TOOL_NAME, 0);
  assert.equal(stableFirst.decodedArguments.discussionId, stableId);
  assert.equal(stableFirst.decodedArguments.turnCount, 3);
  assert.equal(stableFirst.decodedArguments.stabelized, true);
  assert.equal(stableFirst.payload.discussionState, 'terminated');
  assert.equal(stableFirst.payload.speechScheduleBlock, true);
  assert.equal(stableFirst.payload.terminationCause, 'differential_stabilized');
  assert.equal(stableFirst.payload.turnCount, 3);

  const stableSecond = readToolInteraction(assert, stable, TOOL_NAME, 1);
  assert.equal(stableSecond.decodedArguments.turnCount, 4);
  assert.equal(stableSecond.decodedArguments.stabelized, false);
  assert.equal(stableSecond.payload.discussionState, 'terminated');
  assert.equal(stableSecond.payload.speechScheduleBlock, true);
  assert.equal(stableSecond.payload.terminationCause, 'differential_stabilized');
  assert.equal(stableSecond.payload.turnCount, 4);

  // 启用路径 B：两条件均未满足，3 轮返回允许后执行下一无害动作，再在 4 轮仍返回允许。
  const activeId = `mac-gate-int-active-${stamp}`;
  const activeProbeValue = `active-next-action-${stamp}`;
  const active = await runTask({
    prompt: 'Run the MAC termination gate for an ongoing discussion that is not stabilized and has not reached the turn limit, then execute the next harmless action and check the following turn.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          discussionId: activeId,
          turnCount: 3,
          stabelized: false
        }
      },
      {
        tool: '__med_probe__',
        arguments: {
          value: activeProbeValue,
          fail: false
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          discussionId: activeId,
          turnCount: 4,
          stabelized: false
        }
      },
      'Discussion continues normally.'
    ]
  });
  assert.ok(active.requests.length >= 4, 'active scenario must execute gate, next action, follow-up gate, and completion requests');
  const activeCalls = active.events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL_NAME);
  assert.equal(activeCalls.length, 2, 'active scenario must execute exactly two gate calls');

  const activeFirst = readToolInteraction(assert, active, TOOL_NAME, 0);
  assert.equal(activeFirst.decodedArguments.turnCount, 3);
  assert.equal(activeFirst.decodedArguments.stabelized, false);
  assert.equal(activeFirst.payload.discussionState, 'active');
  assert.equal(activeFirst.payload.speechScheduleBlock, false);
  assert.equal(activeFirst.payload.terminationCause, null);
  assert.equal(activeFirst.payload.turnCount, 3);

  assert.ok(typeof active.probeTool === 'string' && active.probeTool.length > 0, 'active probe tool name must be reported');
  const activeProbeCall = active.events.find((event) => event.type === 'tool/call' && (event.data?.name === active.probeTool || event.data?.name === '__med_probe__'));
  assert.ok(activeProbeCall?.data?.callId, 'next harmless action must execute after an active gate decision');
  const activeProbeArguments = JSON.parse(activeProbeCall.data.arguments);
  assert.equal(activeProbeArguments.value, activeProbeValue);
  assert.notEqual(activeProbeArguments.fail, true, 'active probe must remain harmless');
  const activeProbeMessage = active.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === activeProbeCall.data.callId)?.data?.message;
  assert.ok(activeProbeMessage, 'active probe must produce a tool result');
  assert.notEqual(activeProbeMessage.isError, true, activeProbeMessage.error?.message);
  const activeProbePayload = unwrap(activeProbeMessage.content);
  assert.equal(activeProbePayload.observation, activeProbeValue);

  const activeSecond = readToolInteraction(assert, active, TOOL_NAME, 1);
  assert.ok(active.events.indexOf(activeFirst.call) < active.events.indexOf(activeProbeCall), 'next action must occur after the first active gate decision');
  assert.ok(active.events.indexOf(activeProbeCall) < active.events.indexOf(activeSecond.call), 'follow-up gate check must occur after the next action');
  assert.equal(activeSecond.decodedArguments.turnCount, 4);
  assert.equal(activeSecond.decodedArguments.stabelized, false);
  assert.equal(activeSecond.payload.discussionState, 'active');
  assert.equal(activeSecond.payload.speechScheduleBlock, false);
  assert.equal(activeSecond.payload.terminationCause, null);
  assert.equal(activeSecond.payload.turnCount, 4);

  // 启用路径 C：硬上限 13 轮，12 轮继续，13 轮终止。
  const limitId = `mac-gate-int-limit-${stamp}`;
  const limit = await runTask({
    prompt: 'Check the MAC termination gate at 12 total turns and then at the hard limit of 13 total turns.',
    responses: [
      {
        tool: TOOL_NAME,
        arguments: {
          discussionId: limitId,
          turnCount: 12,
          stabelized: false
        }
      },
      {
        tool: TOOL_NAME,
        arguments: {
          discussionId: limitId,
          turnCount: 13,
          stabelized: false
        }
      },
      'Hard-limit check completed.'
    ]
  });
  assert.ok(limit.requests.length >= 3, 'limit scenario must execute two tool rounds and a follow-up request');
  const limitCalls = limit.events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL_NAME);
  assert.equal(limitCalls.length, 2, 'limit scenario must execute exactly two gate calls');

  const limitFirst = readToolInteraction(assert, limit, TOOL_NAME, 0);
  assert.equal(limitFirst.decodedArguments.turnCount, 12);
  assert.equal(limitFirst.payload.discussionState, 'active');
  assert.equal(limitFirst.payload.speechScheduleBlock, false);
  assert.equal(limitFirst.payload.terminationCause, null);
  assert.equal(limitFirst.payload.turnCount, 12);

  const limitSecond = readToolInteraction(assert, limit, TOOL_NAME, 1);
  assert.equal(limitSecond.decodedArguments.turnCount, 13);
  assert.equal(limitSecond.payload.discussionState, 'terminated');
  assert.equal(limitSecond.payload.speechScheduleBlock, true);
  assert.equal(limitSecond.payload.terminationCause, 'turn_limit_13');
  assert.equal(limitSecond.payload.turnCount, 13);

  // 停用对照：宿主未加载该插件时，无害动作仍按原路径执行并继续到完成，不出现本插件阻断。
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be provided for the disabled-plugin control');
  const baselineValue = `baseline-next-action-${stamp}`;
  const baseline = await runBaselineTask({
    prompt: 'Execute the next harmless action in the fixed doctor rotation with the termination gate plugin disabled.',
    responses: [
      {
        tool: '__med_probe__',
        arguments: {
          value: baselineValue,
          fail: false
        }
      },
      'Next action completed without the termination gate.'
    ]
  });
  assert.ok(baseline.requests.length >= 2, 'baseline host must continue to the follow-up request without the plugin');
  const baselineGateCalls = baseline.events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL_NAME);
  assert.equal(baselineGateCalls.length, 0, 'gate tool must be absent when the plugin is disabled');
  assert.ok(typeof baseline.probeTool === 'string' && baseline.probeTool.length > 0, 'baseline probe tool name must be reported');
  const probeCall = baseline.events.find((event) => event.type === 'tool/call' && (event.data?.name === baseline.probeTool || event.data?.name === '__med_probe__'));
  assert.ok(probeCall?.data?.callId, 'harmless baseline action must be executed');
  const probeArguments = JSON.parse(probeCall.data.arguments);
  assert.equal(probeArguments.value, baselineValue);
  assert.notEqual(probeArguments.fail, true, 'baseline probe must remain harmless');
  const probeMessage = baseline.events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === probeCall.data.callId)?.data?.message;
  assert.ok(probeMessage, 'baseline probe must produce a tool result');
  assert.notEqual(probeMessage.isError, true, probeMessage.error?.message);
  const probePayload = unwrap(probeMessage.content);
  assert.equal(probePayload.observation, baselineValue);
}

// 纯 JavaScript ESM，无 import。仅导出 runtimeCheck 与 integrationCheck 两个异步函数。

function makeId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

async function executeRuntimeTool(ctx, assert, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'errorPropagationTraceback',
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit, '工具批次缺少返回项');
  const item = hit.result;
  assert.ok(item, '工具返回项为空');
  return item;
}

function collectTextParts(value, out, depth) {
  if (depth > 8 || value === null || value === undefined) {
    return out;
  }
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTextParts(item, out, depth + 1);
    }
    return out;
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') {
      out.push(value.text);
    }
    if (typeof value.content === 'string') {
      out.push(value.content);
    } else if (value.content !== undefined && value.content !== null) {
      collectTextParts(value.content, out, depth + 1);
    }
    if (typeof value.message === 'string') {
      out.push(value.message);
    } else if (value.message !== undefined && value.message !== null) {
      collectTextParts(value.message, out, depth + 1);
    }
    if (value.data !== undefined && value.data !== null) {
      collectTextParts(value.data, out, depth + 1);
    }
  }
  return out;
}

function messageRole(msg) {
  if (!msg || typeof msg !== 'object') {
    return '';
  }
  if (typeof msg.role === 'string') {
    return msg.role;
  }
  if (msg.message && typeof msg.message === 'object' && typeof msg.message.role === 'string') {
    return msg.message.role;
  }
  if (msg.data && typeof msg.data === 'object') {
    if (typeof msg.data.role === 'string') {
      return msg.data.role;
    }
    if (msg.data.message && typeof msg.data.message === 'object' && typeof msg.data.message.role === 'string') {
      return msg.data.message.role;
    }
  }
  return '';
}

function messageText(msg) {
  return collectTextParts(msg, [], 0).join('\n');
}

function countUserFeedbackMessages(messages, fragments) {
  if (!Array.isArray(messages)) {
    return 0;
  }
  let count = 0;
  for (const msg of messages) {
    if (messageRole(msg) !== 'user') {
      continue;
    }
    const text = messageText(msg);
    let matches = true;
    for (const fragment of fragments) {
      if (!text.includes(fragment)) {
        matches = false;
        break;
      }
    }
    if (matches) {
      count += 1;
    }
  }
  return count;
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (_ignored) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_ignored) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (_ignored) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (_ignored) {
      return raw;
    }
  }
  return raw;
}

function collectSessionIds(agent, taskResult) {
  const ids = [];
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) {
      ids.push(value);
    }
  };

  if (agent && typeof agent === 'object') {
    add(agent.sessionId);
    add(agent.id);
    if (agent.session && typeof agent.session === 'object') {
      add(agent.session.id);
      add(agent.session.sessionId);
      add(agent.session.sessionID);
    }
  }

  if (taskResult && typeof taskResult === 'object') {
    add(taskResult.sessionId);
    if (Array.isArray(taskResult.events)) {
      for (const event of taskResult.events) {
        if (!event || typeof event !== 'object') {
          continue;
        }
        add(event.sessionId);
        if (event.session && typeof event.session === 'object') {
          add(event.session.id);
          add(event.session.sessionId);
          add(event.session.sessionID);
        }
        if (event.data && typeof event.data === 'object') {
          add(event.data.sessionId);
          if (event.data.session && typeof event.data.session === 'object') {
            add(event.data.session.id);
            add(event.data.session.sessionId);
            add(event.data.session.sessionID);
          }
        }
      }
    }
  }

  return ids;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();

  const service = ctx.reflect.get('errorPropagationTraceback');
  assert.ok(service && typeof service.evaluate === 'function', 'errorPropagationTraceback 服务未挂载');
  assert.equal(service.isActive(), true, '门控默认状态应为 active');
  assert.equal(typeof service.getLastError, 'function', '缺少 getLastError 服务方法');
  assert.equal(typeof service.clearSession, 'function', '缺少 clearSession 服务方法');

  const targetId = `ase_decision_${suffix}`;
  const doseNodeId = `dose_check_${suffix}`;
  const missingId = `missing_dose_${suffix}`;
  const positiveGraph = {
    targetNodeId: targetId,
    nodes: {
      [targetId]: { inputs: [doseNodeId], status: 'ok' },
      [doseNodeId]: { inputs: [missingId], status: 'missing-input', missingInputs: [missingId] }
    },
    result: { decision: `must-not-return-${suffix}` }
  };
  const positiveEvent = {
    nodeId: doseNodeId,
    message: `missing dose input ${suffix}`,
    missingInputs: [missingId],
    sourceChain: [missingId, doseNodeId]
  };

  // 未命中错误条件时，先在同一工具入口证明正常结果可交付。
  const normalDeliveryTargetId = `ase_normal_${suffix}`;
  const normalDeliveryNodeId = `dose_normal_${suffix}`;
  const normalDeliveryValue = { decision: `normal-delivery-${suffix}` };
  const normalDeliveryItem = await executeRuntimeTool(ctx, assert, {
    graphState: {
      targetNodeId: normalDeliveryTargetId,
      nodes: {
        [normalDeliveryTargetId]: { inputs: [normalDeliveryNodeId], status: 'ok' },
        [normalDeliveryNodeId]: { inputs: [], status: 'ok' }
      },
      result: normalDeliveryValue
    }
  }, `rc-${globalThis.crypto.randomUUID()}`);
  assert.equal(normalDeliveryItem.isError, false, normalDeliveryItem.error?.message);
  assert.equal(normalDeliveryItem.value.ok, true);
  assert.equal(normalDeliveryItem.value.error, undefined);
  assert.deepEqual(normalDeliveryItem.value.result, normalDeliveryValue);
  // 正常有效路径：存在缺失输入时，工具必须阻止正常结果并给出可回溯错误。
  const positiveItem = await executeRuntimeTool(
    ctx,
    assert,
    { graphState: positiveGraph, errorEvent: positiveEvent },
    `rc-${globalThis.crypto.randomUUID()}`
  );
  assert.equal(positiveItem.isError, false, positiveItem.error?.message);
  const positiveValue = positiveItem.value;
  assert.equal(positiveValue.ok, false, '存在缺失输入时应返回业务级错误');
  assert.equal(positiveValue.result, undefined, '出错时不得返回无错正常结果');
  assert.equal(positiveValue.error.code, 'GRAPH_EXECUTION_ERROR');
  assert.equal(positiveValue.error.nodeId, doseNodeId);
  assert.equal(positiveValue.error.originNodeId, missingId);
  assert.equal(positiveValue.error.targetNodeId, targetId);
  assert.equal(positiveValue.error.message, positiveEvent.message);
  assert.deepEqual(positiveValue.error.missingInputs, [missingId]);
  assert.deepEqual(positiveValue.error.tracebackPath, [targetId, doseNodeId, missingId]);

  // 同一输入通过已注入服务调用，结果必须一致。
  const directPositive = service.evaluate(positiveGraph, positiveEvent);
  assert.equal(directPositive.ok, false);
  assert.equal(directPositive.result, undefined);
  assert.equal(directPositive.error.code, 'GRAPH_EXECUTION_ERROR');
  assert.equal(directPositive.error.nodeId, doseNodeId);
  assert.equal(directPositive.error.originNodeId, missingId);
  assert.deepEqual(directPositive.error.tracebackPath, [targetId, doseNodeId, missingId]);

  // 反例：不存在缺失输入和执行错误时，正常结果原样返回。
  const okTargetId = `ase_decision_ok_${suffix}`;
  const okDoseId = `dose_check_ok_${suffix}`;
  const normalResult = { decision: `normal-result-${suffix}` };
  const negativeGraph = {
    targetNodeId: okTargetId,
    nodes: {
      [okTargetId]: { inputs: [okDoseId], status: 'ok' },
      [okDoseId]: { inputs: [], status: 'ok' }
    },
    result: normalResult
  };
  const negativeItem = await executeRuntimeTool(
    ctx,
    assert,
    { graphState: negativeGraph },
    `rc-${globalThis.crypto.randomUUID()}`
  );
  assert.equal(negativeItem.isError, false, negativeItem.error?.message);
  const negativeValue = negativeItem.value;
  assert.equal(negativeValue.ok, true);
  assert.equal(negativeValue.error, undefined);
  assert.deepEqual(negativeValue.result, normalResult);

  // 不传 errorEvent 但节点自身状态为 error 时，也必须传播错误并回溯。
  const inferredTargetId = `out_${suffix}`;
  const inferredMidId = `mid_${suffix}`;
  const inferredErrorText = `mid failed ${suffix}`;
  const inferredGraph = {
    targetNodeId: inferredTargetId,
    nodes: {
      [inferredTargetId]: { inputs: [inferredMidId], status: 'ok' },
      [inferredMidId]: { inputs: ['leaf'], status: 'error', error: inferredErrorText },
      leaf: { inputs: [], status: 'ok' }
    }
  };
  const inferredItem = await executeRuntimeTool(
    ctx,
    assert,
    { graphState: inferredGraph },
    `rc-${globalThis.crypto.randomUUID()}`
  );
  assert.equal(inferredItem.isError, false, inferredItem.error?.message);
  const inferredValue = inferredItem.value;
  assert.equal(inferredValue.ok, false);
  assert.equal(inferredValue.result, undefined);
  assert.equal(inferredValue.error.code, 'GRAPH_EXECUTION_ERROR');
  assert.equal(inferredValue.error.nodeId, inferredMidId);
  assert.equal(inferredValue.error.originNodeId, inferredMidId);
  assert.equal(inferredValue.error.message, inferredErrorText);
  assert.deepEqual(inferredValue.error.tracebackPath, [inferredTargetId, inferredMidId]);

  // 边界/非法路径：非法 graphState 不得伪装成正常返回。
  const invalidGraphItem = await executeRuntimeTool(
    ctx,
    assert,
    { graphState: { targetNodeId: `invalid_target_${suffix}` } },
    `rc-${globalThis.crypto.randomUUID()}`
  );
  assert.equal(invalidGraphItem.isError, false, invalidGraphItem.error?.message);
  const invalidGraphValue = invalidGraphItem.value;
  assert.equal(invalidGraphValue.ok, false);
  assert.equal(invalidGraphValue.result, undefined);
  assert.equal(invalidGraphValue.error.code, 'INVALID_GRAPH_STATE');
  assert.ok(typeof invalidGraphValue.error.message === 'string' && invalidGraphValue.error.message.length > 0);

  // 边界/非法路径：非法 errorEvent 同样不得静默放过正常结果。
  const invalidEventTargetId = `invalid_event_target_${suffix}`;
  const invalidEventGraph = {
    targetNodeId: invalidEventTargetId,
    nodes: {
      [invalidEventTargetId]: { inputs: [], status: 'ok' }
    },
    result: `must-not-return-${suffix}`
  };
  const invalidEventItem = await executeRuntimeTool(
    ctx,
    assert,
    { graphState: invalidEventGraph, errorEvent: { message: `bad-event-${suffix}` } },
    `rc-${globalThis.crypto.randomUUID()}`
  );
  assert.equal(invalidEventItem.isError, false, invalidEventItem.error?.message);
  const invalidEventValue = invalidEventItem.value;
  assert.equal(invalidEventValue.ok, false);
  assert.equal(invalidEventValue.result, undefined);
  assert.equal(invalidEventValue.error.code, 'INVALID_ERROR_EVENT');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('errorPropagationTraceback');
  assert.ok(service && typeof service.getLastError === 'function', 'errorPropagationTraceback 服务未挂载');

  const suffix = globalThis.crypto.randomUUID();
  const targetId = `ase_out_${suffix}`;
  const errNodeId = `dose_check_${suffix}`;
  const missingId = `missing_dose_${suffix}`;
  const positiveGraph = {
    targetNodeId: targetId,
    nodes: {
      [targetId]: { inputs: [errNodeId], status: 'ok' },
      [errNodeId]: { inputs: [missingId], status: 'missing-input', missingInputs: [missingId] }
    },
    result: { decision: `must-not-return-${suffix}` }
  };
  const positiveEvent = {
    nodeId: errNodeId,
    message: `missing dose input ${suffix}`,
    missingInputs: [missingId],
    sourceChain: [missingId, errNodeId]
  };

  // 正例：真实回合内通过注册工具触发错误传播与会话反馈。
  let positiveSessionIds = [];
  let positiveLastError = null;
  let positiveLastErrorSessionId = null;
  try {
    const positiveResult = await runTask({
      prompt: `请执行依赖图交付门控验收 ${suffix}`,
      responses: [
        {
          tool: 'errorPropagationTraceback',
          arguments: { graphState: positiveGraph, errorEvent: positiveEvent }
        },
        '完成确认'
      ],
      before(agent) {
        positiveSessionIds = collectSessionIds(agent, null);
      },
      after(agent, taskResult) {
        const ids = collectSessionIds(agent, taskResult);
        for (const id of ids) {
          if (!positiveSessionIds.includes(id)) {
            positiveSessionIds.push(id);
          }
        }
        for (const id of positiveSessionIds) {
          const err = service.getLastError(id);
          if (err) {
            positiveLastError = err;
            positiveLastErrorSessionId = id;
            break;
          }
        }
      }
    });

    assert.ok(positiveResult.requests.length >= 2, '真实工具回合应产生至少两轮模型请求');

    const call = positiveResult.events.find((e) => e.type === 'tool/call' && e.data?.name === 'errorPropagationTraceback');
    assert.ok(call && typeof call.data.callId === 'string' && call.data.callId.length > 0, '缺少 errorPropagationTraceback 的 tool/call 事件');

    const callArgs = JSON.parse(call.data.arguments);
    assert.equal(callArgs?.graphState?.targetNodeId, targetId, '工具调用参数应携带本次目标节点');
    assert.equal(callArgs?.errorEvent?.nodeId, errNodeId, '工具调用参数应携带本次错误节点');

    const toolMessage = positiveResult.events.find(
      (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(toolMessage, '缺少按 callId 精确关联的 tool/result 事件');
    assert.notEqual(toolMessage.isError, true, '工具结果不应为协议级错误');

    const payload = decodeToolPayload(toolMessage.content);
    assert.equal(payload?.ok, false, '存在缺失输入时必须阻止正常结果');
    assert.equal(payload?.result, undefined, '存在错误时不得交付无错正常结果');
    assert.equal(payload?.error?.code, 'GRAPH_EXECUTION_ERROR');
    assert.equal(payload?.error?.nodeId, errNodeId);
    assert.equal(payload?.error?.originNodeId, missingId);
    assert.equal(payload?.error?.targetNodeId, targetId);
    assert.deepEqual(payload?.error?.missingInputs, [missingId]);
    assert.deepEqual(payload?.error?.tracebackPath, [targetId, errNodeId, missingId]);

    const firstRequestMessages = positiveResult.requests[0]?.messages;
    assert.equal(
      countUserFeedbackMessages(firstRequestMessages, ['[errorPropagationTraceback]', 'GRAPH_EXECUTION_ERROR']),
      0,
      '错误反馈不应早于工具结果出现在首轮请求'
    );

    const finalRequestMessages = positiveResult.requests[positiveResult.requests.length - 1]?.messages;
    assert.equal(
      countUserFeedbackMessages(finalRequestMessages, [
        '[errorPropagationTraceback]',
        'GRAPH_EXECUTION_ERROR',
        missingId,
        targetId,
        errNodeId
      ]),
      1,
      '工具错误应作为一条 user/message 反馈进入后续上下文并含完整回溯路径'
    );

    assert.ok(positiveSessionIds.length > 0, '应能取得会话标识以核对最后错误');
    assert.ok(positiveLastError, '应按会话保存本次工具错误供读取');
    assert.equal(positiveLastError.code, 'GRAPH_EXECUTION_ERROR');
    assert.equal(positiveLastError.nodeId, errNodeId);
    assert.equal(positiveLastError.originNodeId, missingId);
    assert.equal(positiveLastError.targetNodeId, targetId);
    assert.deepEqual(positiveLastError.tracebackPath, [targetId, errNodeId, missingId]);
  } finally {
    for (const id of positiveSessionIds) {
      service.clearSession(id);
    }
    if (positiveLastErrorSessionId) {
      service.clearSession(positiveLastErrorSessionId);
    }
  }

  // 反例：无缺失输入且无执行错误的真实回合，不阻止正常结果，也不追加错误反馈。
  const negativeSuffix = globalThis.crypto.randomUUID();
  const negativeTargetId = `ase_ok_${negativeSuffix}`;
  const negativeDoseId = `dose_ok_${negativeSuffix}`;
  const normalResultValue = { decision: `normal-result-${negativeSuffix}` };
  const negativeGraph = {
    targetNodeId: negativeTargetId,
    nodes: {
      [negativeTargetId]: { inputs: [negativeDoseId], status: 'ok' },
      [negativeDoseId]: { inputs: [], status: 'ok' }
    },
    result: normalResultValue
  };

  let negativeSessionIds = [];
  let negativeLastErrors = [];
  try {
    const negativeResult = await runTask({
      prompt: `请执行依赖图正常路径验收 ${negativeSuffix}`,
      responses: [
        {
          tool: 'errorPropagationTraceback',
          arguments: { graphState: negativeGraph }
        },
        '正常完成确认'
      ],
      before(agent) {
        negativeSessionIds = collectSessionIds(agent, null);
      },
      after(agent, taskResult) {
        const ids = collectSessionIds(agent, taskResult);
        for (const id of ids) {
          if (!negativeSessionIds.includes(id)) {
            negativeSessionIds.push(id);
          }
        }
        negativeLastErrors = [];
        for (const id of negativeSessionIds) {
          const err = service.getLastError(id);
          if (err) {
            negativeLastErrors.push(err);
          }
        }
      }
    });

    assert.ok(negativeResult.requests.length >= 2, '正常工具回合应产生至少两轮模型请求');

    const call = negativeResult.events.find((e) => e.type === 'tool/call' && e.data?.name === 'errorPropagationTraceback');
    assert.ok(call && typeof call.data.callId === 'string' && call.data.callId.length > 0, '缺少正常路径的 tool/call 事件');

    const callArgs = JSON.parse(call.data.arguments);
    assert.equal(callArgs?.graphState?.targetNodeId, negativeTargetId, '工具调用参数应携带正常路径目标节点');

    const toolMessage = negativeResult.events.find(
      (e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(toolMessage, '缺少正常路径按 callId 关联的 tool/result');
    assert.notEqual(toolMessage.isError, true, '正常工具结果不应为协议级错误');

    const payload = decodeToolPayload(toolMessage.content);
    assert.equal(payload?.ok, true, '无错误时应保留正常返回');
    assert.equal(payload?.error, undefined, '无错误时不应产生错误传播');
    assert.deepEqual(payload?.result, normalResultValue);

    const firstRequestMessages = negativeResult.requests[0]?.messages;
    assert.equal(
      countUserFeedbackMessages(firstRequestMessages, ['[errorPropagationTraceback]', 'GRAPH_EXECUTION_ERROR']),
      0,
      '正常路径首轮请求不应出现错误反馈'
    );

    const finalRequestMessages = negativeResult.requests[negativeResult.requests.length - 1]?.messages;
    assert.equal(
      countUserFeedbackMessages(finalRequestMessages, ['[errorPropagationTraceback]', 'GRAPH_EXECUTION_ERROR']),
      0,
      '无错误时不应向会话追加错误反馈'
    );

    assert.ok(negativeSessionIds.length > 0, '应能取得正常路径会话标识');
    assert.equal(negativeLastErrors.length, 0, '无错误时不应保存最后错误');
  } finally {
    for (const id of negativeSessionIds) {
      service.clearSession(id);
    }
  }
}

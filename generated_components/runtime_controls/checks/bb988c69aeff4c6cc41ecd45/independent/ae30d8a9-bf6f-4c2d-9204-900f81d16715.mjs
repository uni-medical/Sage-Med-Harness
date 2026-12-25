export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'threeStopCandidateGate.submitInference';
  const serviceName = 'threeStopCandidateGate';
  const service = ctx.reflect.get(serviceName);
  assert.ok(service && typeof service === 'object', '必须提供 ' + serviceName + ' 服务');
  assert.equal(typeof service.submitInference, 'function', '服务 submitInference 必须可调用');
  assert.equal(typeof service.getState, 'function', '服务 getState 必须可调用');
  assert.equal(typeof service.getControlOutputs, 'function', '服务 getControlOutputs 必须可调用');
  assert.equal(typeof service.reset, 'function', '服务 reset 必须可调用');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() 必须返回数组');
  assert.ok(
    definitions.some((definition) => definition && definition.name === toolName),
    '必须注册 ' + toolName,
  );

  const Controller = globalThis.AbortController ?? (typeof AbortController === 'function' ? AbortController : null);
  assert.equal(typeof Controller, 'function', 'AbortController 必须可用于创建工具批次信号');

  const suffix = globalThis.crypto.randomUUID();
  const mainSessionId = 'three-stop-check-main-' + suffix;
  const toolSessionId = 'three-stop-check-tool-' + suffix;
  const otherSessionId = 'three-stop-check-other-' + suffix;
  const badSessionId = 'three-stop-check-bad-' + suffix;
  const watched = [mainSessionId, toolSessionId, otherSessionId, badSessionId];
  const observed = [];
  let off;

  try {
    off = ctx.on('threeStopCandidateGate/control', (input) => {
      const payload = input && input.sessionId
        ? input
        : (input && input.data && input.data.sessionId ? input.data : null);
      if (payload && watched.includes(payload.sessionId)) observed.push(payload);
    }, { global: true });

    const toolFirstObservation = {
      synthetic: true,
      kind: 'rgb-placeholder',
      frame: 'tool-first-' + suffix,
    };
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({
          sessionId: toolSessionId,
          inference: { allStop: true, observation: toolFirstObservation },
        }),
      }],
      signal: new Controller().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), '工具批次必须返回 results 数组');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, '工具批次必须包含本次调用');
    const item = hit.result;
    assert.ok(item, '工具调用必须返回结果信封');
    assert.equal(
      item.isError,
      false,
      item.error && item.error.message ? item.error.message : '工具调用不应报错',
    );
    assert.ok(item.value && typeof item.value === 'object', '工具结果必须包含业务对象');
    assert.equal(item.value.sessionId, toolSessionId, '一次 all-stop 应归属指定会话');
    assert.equal(item.value.triggered, false, '单次 all-stop 不产生候选（阈值 3）');
    assert.equal(item.value.consecutiveCount, 1, '单次 all-stop 后连续计数应为 1');
    assert.deepEqual(item.value.actions, [], '单次 all-stop 不应产生控制动作');
    assert.equal(item.value.candidate, null, '单次 all-stop 不应提交候选');
    assert.deepEqual(
      item.value.firstStopObservation,
      toolFirstObservation,
      '首停点观测应保存在当前连续段',
    );
    assert.equal(
      service.getState(toolSessionId).consecutiveCount,
      1,
      '工具调用应更新对应会话状态',
    );
    assert.deepEqual(
      service.getState(toolSessionId).firstStopObservation,
      toolFirstObservation,
      '工具调用应保存首停点观测',
    );
    assert.equal(
      observed.filter((entry) => entry.sessionId === toolSessionId).length,
      0,
      '单次 all-stop 不应发出控制事件',
    );

    const mainFirstObservation = {
      synthetic: true,
      kind: 'rgb-placeholder',
      frame: 'main-first-' + suffix,
    };
    const mainSecondObservation = {
      synthetic: true,
      kind: 'rgb-placeholder',
      frame: 'main-second-' + suffix,
    };
    const mainThirdObservation = {
      synthetic: true,
      kind: 'rgb-placeholder',
      frame: 'main-third-' + suffix,
    };
    const otherFirstObservation = {
      synthetic: true,
      kind: 'rgb-placeholder',
      frame: 'other-first-' + suffix,
    };
    const otherSecondObservation = {
      synthetic: true,
      kind: 'rgb-placeholder',
      frame: 'other-second-' + suffix,
    };

    const mainOne = service.submitInference(mainSessionId, {
      allStop: true,
      observation: mainFirstObservation,
    });
    assert.equal(mainOne.triggered, false, '首次 all-stop 不触发（阈值 3）');
    assert.equal(mainOne.consecutiveCount, 1, '首次 all-stop 后连续计数为 1');
    assert.deepEqual(mainOne.actions, [], '首次 all-stop 无控制动作');
    assert.equal(mainOne.candidate, null, '首次 all-stop 无候选');

    const otherOne = service.submitInference(otherSessionId, {
      allStop: true,
      observation: otherFirstObservation,
    });
    assert.equal(otherOne.triggered, false, '另一会话首次 all-stop 不触发');
    assert.equal(otherOne.consecutiveCount, 1, '另一会话计数独立为 1');

    const mainTwo = service.submitInference(mainSessionId, {
      allStop: true,
      observation: mainSecondObservation,
    });
    assert.equal(mainTwo.triggered, false, '两次连续 all-stop 仍不触发（阈值 3）');
    assert.equal(mainTwo.consecutiveCount, 2, '两次连续 all-stop 后计数为 2');
    assert.deepEqual(mainTwo.actions, [], '两次连续 all-stop 无控制动作');
    assert.equal(mainTwo.candidate, null, '两次连续 all-stop 无候选');
    assert.deepEqual(
      service.getState(mainSessionId).firstStopObservation,
      mainFirstObservation,
      '连续段首停点观测应保持为第一次 all-stop 观测',
    );

    const otherTwo = service.submitInference(otherSessionId, {
      allStop: true,
      observation: otherSecondObservation,
    });
    assert.equal(otherTwo.triggered, false, '另一会话两次 all-stop 不触发');
    assert.equal(otherTwo.consecutiveCount, 2, '另一会话计数独立为 2');
    assert.deepEqual(otherTwo.actions, [], '另一会话两次 all-stop 无控制动作');
    assert.equal(otherTwo.candidate, null, '另一会话两次 all-stop 无候选');

    const otherReset = service.submitInference(otherSessionId, { allStop: false });
    assert.equal(otherReset.triggered, false, '非 all-stop 不触发');
    assert.equal(otherReset.consecutiveCount, 0, '非 all-stop 应清零连续计数');
    assert.equal(otherReset.firstStopObservation, null, '非 all-stop 应清空首停点观测');
    assert.deepEqual(otherReset.actions, [], '非 all-stop 无控制动作');

    const mainThree = service.submitInference(mainSessionId, {
      allStop: true,
      observation: mainThirdObservation,
    });
    assert.equal(mainThree.triggered, true, '连续第三次 all-stop 必须触发');
    assert.deepEqual(
      mainThree.actions,
      ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate'],
      '连续三次 all-stop 应按顺序产生停止、终止会话和提交候选',
    );
    assert.ok(mainThree.candidate && typeof mainThree.candidate === 'object', '触发时必须提交候选');
    assert.deepEqual(
      mainThree.candidate.firstStopObservation,
      mainFirstObservation,
      '候选载荷必须是连续段首个停点观测，而非第三次观测',
    );

    const mainControls = observed.filter((entry) => entry.sessionId === mainSessionId);
    assert.equal(mainControls.length, 3, '触发时应恰好发出三条控制事件');
    assert.deepEqual(
      mainControls.map((entry) => entry.action),
      ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate'],
      '控制事件顺序必须是停止执行端、终止导航会话、提交候选',
    );
    assert.deepEqual(
      mainControls[2].candidate.firstStopObservation,
      mainFirstObservation,
      '候选控制事件必须携带首个停点观测',
    );

    const logged = service.getControlOutputs(mainSessionId);
    assert.equal(logged.length, 3, '控制输出日志应恰好记录三条动作');
    assert.deepEqual(
      logged.map((entry) => entry.action),
      ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate'],
      '控制输出日志顺序应正确',
    );
    assert.deepEqual(
      logged[2].candidate.firstStopObservation,
      mainFirstObservation,
      '日志候选载荷应为首次停点观测',
    );
    assert.equal(service.getControlOutputs(otherSessionId).length, 0, '另一会话不得产生控制输出');
    assert.equal(service.getState(otherSessionId).consecutiveCount, 0, '另一会话非 all-stop 后计数为 0');
    assert.equal(service.getState(otherSessionId).firstStopObservation, null, '另一会话非 all-stop 后首停点应为空');
    assert.equal(
      observed.filter((entry) => entry.sessionId === otherSessionId).length,
      0,
      '另一会话不得发出控制事件',
    );

    const badFirstObservation = {
      synthetic: true,
      kind: 'rgb-placeholder',
      frame: 'bad-first-' + suffix,
    };
    const badSeed = service.submitInference(badSessionId, {
      allStop: true,
      observation: badFirstObservation,
    });
    assert.equal(badSeed.consecutiveCount, 1, '非法调用前应建立可观察的会话计数');

    const badCallId = globalThis.crypto.randomUUID();
    const badBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: badCallId,
        name: toolName,
        arguments: JSON.stringify({
          sessionId: badSessionId,
          inference: { allStop: 'yes' },
        }),
      }],
      signal: new Controller().signal,
    });
    assert.ok(badBatch && Array.isArray(badBatch.results), '非法工具批次必须返回 results');
    const badHit = badBatch.results.find((entry) => entry.callId === badCallId);
    assert.ok(badHit, '非法工具调用必须出现在批次结果中');
    const badItem = badHit.result;
    assert.ok(badItem, '非法工具调用必须返回结果信封');
    assert.equal(badItem.isError, true, 'allStop 非布尔值应被拒绝并作为协议错误返回');
    assert.ok(badItem.error, '非法工具调用应携带错误');
    assert.equal(
      service.getState(badSessionId).consecutiveCount,
      1,
      '被拒绝的非法推理不得推进连续计数',
    );
    assert.deepEqual(
      service.getState(badSessionId).firstStopObservation,
      badFirstObservation,
      '被拒绝的非法推理不得改写首停点观测',
    );

    let serviceRejected = false;
    try {
      service.submitInference(badSessionId, { allStop: 'yes' });
    } catch (error) {
      serviceRejected = true;
    }
    assert.equal(serviceRejected, true, '服务必须拒绝非布尔 allStop');
    assert.equal(
      service.getState(badSessionId).consecutiveCount,
      1,
      '服务拒绝非法推理后状态保持为 1',
    );
    assert.equal(
      observed.filter((entry) => entry.sessionId === badSessionId).length,
      0,
      '非法调用不得发出控制事件',
    );

    service.reset(badSessionId);
    assert.equal(service.getState(badSessionId).consecutiveCount, 0, 'reset 应清空会话连续计数');
    assert.equal(service.getState(badSessionId).firstStopObservation, null, 'reset 应清空会话首停点观测');
    assert.equal(
      service.getControlOutputs(mainSessionId).length,
      3,
      '重置其他会话不得影响主会话控制输出',
    );
  } finally {
    if (typeof service.reset === 'function') {
      service.reset(mainSessionId);
      service.reset(toolSessionId);
      service.reset(otherSessionId);
      service.reset(badSessionId);
    }
    if (typeof off === 'function') off();
    else if (off && typeof off.dispose === 'function') off.dispose();
  }
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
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
  if (
    raw
    && Array.isArray(raw.content)
    && raw.content.length > 0
    && raw.content[0]
    && typeof raw.content[0].text === 'string'
  ) {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'threeStopCandidateGate.submitInference';
  const serviceName = 'threeStopCandidateGate';
  const service = ctx.reflect.get(serviceName);
  assert.ok(service && typeof service === 'object', '必须提供 ' + serviceName + ' 服务');
  assert.equal(typeof service.getState, 'function', '服务 getState 必须可调用');
  assert.equal(typeof service.reset, 'function', '服务 reset 必须可调用');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() 必须返回数组');
  assert.ok(
    definitions.some((definition) => definition && definition.name === toolName),
    '必须注册 ' + toolName,
  );

  const suffix = globalThis.crypto.randomUUID();
  const requestedSessionId = 'three-stop-check-int-' + suffix;
  const observation = {
    synthetic: true,
    kind: 'rgb-placeholder',
    frame: 'integration-first-' + suffix,
  };
  const observedControls = [];
  let off;
  let usedSessionId = null;

  try {
    off = ctx.on('threeStopCandidateGate/control', (input) => {
      const payload = input && input.sessionId
        ? input
        : (input && input.data && input.data.sessionId ? input.data : null);
      if (payload) observedControls.push(payload);
    }, { global: true });

    const result = await runTask({
      prompt: '通过 three-stop 门控工具提交一次导航全停推理，并在完成后简短确认。',
      responses: [
        {
          tool: toolName,
          arguments: {
            sessionId: requestedSessionId,
            inference: { allStop: true, observation },
          },
        },
        '已完成本次停点推理提交。',
      ],
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回 requests 数组');
    assert.ok(Array.isArray(result.events), 'runTask 必须返回 events 数组');
    assert.ok(result.requests.length >= 2, '一次工具调用加最终回复应产生至少两个请求');

    const call = result.events.find(
      (event) => event.type === 'tool/call' && event.data && event.data.name === toolName,
    );
    assert.ok(call && call.data && call.data.callId, '应能按工具名找到本次 tool/call 事件');
    const toolMessage = result.events.find(
      (event) => event.type === 'tool/result'
        && event.data
        && event.data.message
        && event.data.message.toolCallId === call.data.callId,
    )?.data?.message;
    assert.ok(toolMessage, '应能按 callId 精确关联 tool/result 事件');
    assert.notEqual(toolMessage.isError, true, '集成回合中的门控工具调用不应报错');
    const payload = decodeToolPayload(toolMessage.content);
    assert.ok(
      payload && typeof payload === 'object' && !Array.isArray(payload),
      'tool/result 内容必须解码为业务结果对象',
    );
    assert.equal(typeof payload.sessionId, 'string', '业务结果必须包含会话标识');
    assert.ok(payload.sessionId.length > 0, '业务结果会话标识必须非空');
    usedSessionId = payload.sessionId;
    assert.equal(payload.triggered, false, '单次 all-stop 不应触发候选（阈值 3）');
    assert.equal(payload.consecutiveCount, 1, '单次 all-stop 后连续计数应为 1');
    assert.deepEqual(payload.actions, [], '单次 all-stop 不应产生控制动作');
    assert.equal(payload.candidate, null, '单次 all-stop 不应提交候选');
    assert.deepEqual(payload.firstStopObservation, observation, '单次 all-stop 应保存首个停点观测');
    assert.equal(
      observedControls.filter((entry) => entry.sessionId === usedSessionId).length,
      0,
      '单次 all-stop 的集成回合不得发出控制事件',
    );

    const state = service.getState(usedSessionId);
    assert.equal(state.consecutiveCount, 1, '真实回合后该会话连续全停计数应为 1');
    assert.deepEqual(state.firstStopObservation, observation, '真实回合后该会话应保存首停点观测');
  } finally {
    if (usedSessionId && service && typeof service.reset === 'function') {
      service.reset(usedSessionId);
    }
    if (typeof off === 'function') off();
    else if (off && typeof off.dispose === 'function') off.dispose();
  }
}

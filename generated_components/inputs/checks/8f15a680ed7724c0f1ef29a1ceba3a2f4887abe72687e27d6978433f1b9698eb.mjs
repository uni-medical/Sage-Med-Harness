// 纯 ESM 独立验收模块，不依赖外部库，也不含 import。
function unwarp(raw) {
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

async function waitForOutcome(service, sessionId, accept) {
  let last = null;
  for (let index = 0; index < 100; index += 1) {
    last = service.getOutcome(sessionId);
    if (accept(last)) return last;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  return last;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = ctx.reflect.get('locConflictRoute');
  assert.ok(service, '未注册 locConflictRoute 服务');
  assert.equal(typeof service.stage, 'function', '服务缺少 stage');
  assert.equal(typeof service.resolve, 'function', '服务缺少 resolve');
  assert.equal(typeof service.getOutcome, 'function', '服务缺少 getOutcome');
  assert.equal(typeof service.clear, 'function', '服务缺少 clear');
  assert.equal(typeof service.setArbiter, 'function', '服务缺少 setArbiter');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() 应返回数组');
  const routeTool = definitions.find((definition) => definition && definition.name === 'locConflictRoute');
  const outcomTool = definitions.find((definition) => definition && definition.name === 'locConflictRouteOutcome');
  assert.ok(routeTool, '未注册 locConflictRoute 工具');
  assert.ok(outcomTool, '未注册 locConflictRouteOutcome 工具');

  const suffix = globalThis.crypto.randomUUID();
  const x = `abstract note ${suffix}: candidate alpha. candidate beta.`;
  const s1 = `alpha sentence ${suffix}`;
  const s2 = `beta sentence ${suffix}`;
  const resolved = `resolved sentence ${suffix}`;
  const r1 = `reasoning one ${suffix}`;
  const r2 = `reasoning two ${suffix}`;
  // 合成置信分均严格位于论文要求的 [0,1] 内。
  const c1 = 0.31;
  const c2 = 0.73;

  const state = { x, s1, s2, r1, r2, c1, c2 };
  const expectedPayload = {
    input: x,
    candidateSets: { s1, s2 },
    traces: { r1, r2 },
    confidenceScores: { c1, c2 }
  };

  const sessionIds = [];
  const captured = [];
  const originalArbiter = service.setArbiter(async (payload) => {
    captured.push(payload);
    return resolved;
  });

  try {
    const conflictSession = `conflict-${suffix}`;
    sessionIds.push(conflictSession);
    const accepted = service.stage(conflictSession, state);
    assert.equal(accepted.accepted, true, '冲突候选应暂存成功');

    const outcom = await service.resolve(conflictSession);
    assert.equal(captured.length, 1, 's1≠s2 且门控启用时，定位仲裁只能调用一次');
    assert.deepEqual(captured[0], expectedPayload, '定位仲裁入参必须包含原始输入、双方候选、推理链与置信分');
    assert.equal(outcom.status, 'arbitrated', '冲突路由后状态应为 arbitrated');
    assert.equal(outcom.arbitrationCalled, true, '冲突路径必须标记已调用仲裁');
    assert.equal(outcom.result, resolved, '最终结果必须采用仲裁回调返回的候选');

    assert.equal(service.getOutcome(conflictSession).result, resolved, '服务应可读取最近一次路由结果');
    const repeated = await service.resolve(conflictSession);
    assert.equal(captured.length, 1, '重复读取或触发不得再次调用定位仲裁');
    assert.equal(repeated.result, resolved, '重复读取应保持同一最终候选');

    const consensusSession = `consensus-${suffix}`;
    sessionIds.push(consensusSession);
    const consensusState = { ...state, s2: s1 };
    const acceptedConsensus = service.stage(consensusSession, consensusState);
    assert.equal(acceptedConsensus.accepted, true, '一致候选应暂存成功');
    const consensusOutcome = await service.resolve(consensusSession);
    // s1=s2，因此不进入仲裁，调用次数保持为 1。
    assert.equal(captured.length, 1, 's1=s2 时不得增加定位仲裁调用');
    assert.equal(consensusOutcome.status, 'consensus', '一致候选状态应为 consensuss');
    assert.deepEqual(consensusOutcome.result, s1, '一致候选时必须直接采用一致候选');
    assert.equal(consensusOutcome.arbitrationCalled, false, '一致候选不得触发仲裁');

    const positiveCallId = `positive-${suffix}`;
    const positiveBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: positiveCallId,
        name: 'locConflictRoute',
        arguments: JSON.stringify(state)
      }],
      signal: new AbortController().signal
    });
    const positiveHit = positiveBatch.results.find((result) => result.callId === positiveCallId);
    assert.ok(positiveHit, 'locConflictRoute 工具调用应有返回');
    const positiveItem = positiveHit.result;
    assert.equal(positiveItem.isError, false, '无会话的裸调冲突路由不应是协议级错误');
    assert.equal(positiveItem.value.status, 'arbitrated', '裸调冲突路径应直接返回仲裁结果');
    assert.equal(positiveItem.value.arbitrationCalled, true, '裸调冲突路径应调用一次仲裁');
    assert.equal(positiveItem.value.result, resolved, '裸调冲突路径应采用仲裁返回候选');
    assert.equal(captured.length, 2, '工具裸调冲突路径应只增加一次仲裁调用');
    assert.deepEqual(captured[1], expectedPayload, '工具裸调仲裁入参应与候选状态一致');

    const outcomCallId = `outcome-${suffix}`;
    const outcomBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: outcomCallId,
        name: 'locConflictRouteOutcome',
        arguments: JSON.stringify({})
      }],
      signal: new AbortController().signal
    });
    const outcomHit = outcomBatch.results.find((result) => result.callId === outcomCallId);
    assert.ok(outcomHit, 'locConflictRouteOutcome 工具调用应有返回');
    assert.equal(outcomHit.result.isError, false, 'Outcome 工具无会话业务对象不是协议级错误');
    assert.equal(outcomHit.result.value.status, 'blocked', '无会话读取 Outcome 应被拒绝');
    assert.equal(outcomHit.result.value.reason, 'session-required', '无会话读取 Outcome 应返回 session-required');
    assert.equal(outcomHit.result.value.result, null, '无会话读取不得返回伪造结果');

    const invalidCallId = `invalid-state-${suffix}`;
    const invalidBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: invalidCallId,
        name: 'locConflictRoute',
        arguments: JSON.stringify({ ...state, c1: 1.2 })
      }],
      signal: new AbortController().signal
    });
    const invalidHit = invalidBatch.results.find((result) => result.callId === invalidCallId);
    assert.ok(invalidHit, '非法置信分调用应有返回');
    assert.equal(invalidHit.result.isError, true, '置信分超出 [0,1] 应被协议或参数校验拒绝');

    service.setArbiter(null);
    const missingCallId = `missing-${suffix}`;
    const missingBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: missingCallId,
        name: 'locConflictRoute',
        arguments: JSON.stringify(state)
      }],
      signal: new AbortController().signal
    });
    const missingHit = missingBatch.results.find((result) => result.callId === missingCallId);
    assert.ok(missingHit, '缺少仲裁回调的冲突调用应有返回');
    assert.equal(missingHit.result.isError, false, '缺少仲裁回调应返回业务级 blocked 对象');
    assert.equal(missingHit.result.value.status, 'blocked', '缺少仲裁回调时冲突路径应返回 blocked');
    assert.equal(missingHit.result.value.reason, 'missing-arbitrate', '缺少仲裁回调原因应为 missing-arbitrate');
    assert.equal(missingHit.result.value.result, null, '缺少仲裁回调不得以默认候选替代');
    assert.equal(captured.length, 2, '缺少仲裁回调时不得调用任何仲裁');

    const invalidArbSession = `invalid-arbiter-${suffix}`;
    sessionIds.push(invalidArbSession);
    service.setArbiter(async () => '');
    const acceptedInvalidArb = service.stage(invalidArbSession, state);
    assert.equal(acceptedInvalidArb.accepted, true, '非法仲裁返回测试的候选应暂存成功');
    const invalidArbOutcome = await service.resolve(invalidArbSession);
    assert.equal(invalidArbOutcome.status, 'blocked', '仲裁返回非法候选时应返回 blocked');
    assert.equal(invalidArbOutcome.reason, 'arbitration-invalid-candidate', '仲裁返回非法候选原因应正确');
    assert.equal(invalidArbOutcome.result, null, '非法仲裁候选不得被采用');

    const failingArbSession = `failing-arbiter-${suffix}`;
    sessionIds.push(failingArbSession);
    const failureMessage = `synthetic arbiter failure ${suffix}`;
    service.setArbiter(async () => {
      throw new Error(failureMessage);
    });
    const acceptedFailing = service.stage(failingArbSession, state);
    assert.equal(acceptedFailing.accepted, true, '抛错仲裁测试的候选应暂存成功');
    const failingOutcome = await service.resolve(failingArbSession);
    assert.equal(failingOutcome.status, 'blocked', '仲裁回调抛错时应返回 blocked');
    assert.equal(failingOutcome.reason, 'arbitration-failed', '仲裁回调抛错原因应正确');
    assert.equal(failingOutcome.detail, failureMessage, '仲裁抛错应保留错误消息');
    assert.equal(failingOutcome.result, null, '仲裁抛错不得采用默认候选');
  } finally {
    service.setArbiter(originalArbiter);
    for (const sessionId of sessionIds) {
      service.clear(sessionId);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = ctx.reflect.get('locConflictRoute');
  assert.ok(service, '未注册 locConflictRoute 服务');
  assert.equal(typeof service.getOutcome, 'function', '服务缺少 getOutcome');
  assert.equal(typeof service.setArbiter, 'function', '服务缺少 setArbiter');
  assert.equal(typeof service.clear, 'function', '服务缺少 clear');

  const suffix = globalThis.crypto.randomUUID();
  const calls = [];
  const resolved = `integration resolved sentence ${suffix}`;
  const originalArbiter = service.setArbiter(async (payload) => {
    calls.push(payload);
    return resolved;
  });
  const createdSessions = [];

  try {
    const x = `integration note ${suffix}: first candidate. second candidate.`;
    const s1 = `first integration sentence ${suffix}`;
    const s2 = `second integration sentence ${suffix}`;
    const r1 = `integration trace one ${suffix}`;
    const r2 = `integration trace two ${suffix}`;
    const c1 = 0.28;
    const c2 = 0.77;

    const result = await runTask({
      prompt: `Execute locConflictRoute once with the two synthetic location candidates for ${suffix}, then confirm completion.`,
      responses: [
        {
          tool: 'locConflictRoute',
          arguments: { x, s1, s2, r1, r2, c1, c2 }
        },
        'route submitted'
      ]
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask 应返回 requests 数组');
    assert.ok(result.requests.length >= 2, '调用工具后应完成第二个助手响应');
    assert.ok(Array.isArray(result.events), 'runTask 应返回 events 数组');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'locConflictRoute');
    assert.ok(call && call.data && call.data.callId, '应存在 locConflictRoute 的 tool/call 事件');
    const resultEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
    assert.ok(resultEvent && resultEvent.data && resultEvent.data.message, '应存在与 callId 关联的 tool/result 事件');

    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, '会话内暂存候选不应是协议级错误');
    const stagePayload = unwarp(message.content);
    assert.equal(stagePayload.accepted, true, '带会话工具调用应暂存候选');
    assert.ok(typeof stagePayload.sessionId === 'string' && stagePayload.sessionId.length > 0, '暂存结果应返回 sessionId');
    const sessionId = stagePayload.sessionId;
    createdSessions.push(sessionId);

    const outcom = await waitForOutcome(
      service,
      sessionId,
      (value) => value && value.status === 'arbitrated' && value.result === resolved
    );

    assert.equal(calls.length, 1, '真实回合的冲突路径应仅调用一次定位仲裁');
    assert.deepEqual(calls[0], {
      input: x,
      candidateSets: { s1, s2 },
      traces: { r1, r2 },
      confidenceScores: { c1, c2 }
    }, '真实回合仲裁入参必须包含原始输入、双方候选、推理链与置信分');
    assert.equal(outcom.status, 'arbitrated', 'turn/end 后应得到仲裁路由结果');
    assert.equal(outcom.arbitrationCalled, true, '冲突路径在真实回合中应标记已仲裁');
    assert.equal(outcom.result, resolved, '真实回合最终结果应采用仲裁返回候选');
    assert.equal(service.getOutcome(sessionId).result, resolved, '服务应保留真实回合的仲裁结果');

    service.setArbiter(null);
    const x2 = `integration blocked note ${suffix}`;
    const s1b = `blocked first sentence ${suffix}`;
    const s2b = `blocked second sentence ${suffix}`;
    const r1b = `blocked trace one ${suffix}`;
    const r2b = `blocked trace two ${suffix}`;
    const c1b = 0.22;
    const c2b = 0.68;

    const blockedResult = await runTask({
      prompt: `Execute locConflictRoute once for the missing-arbitrate case ${suffix}, then confirm completion.`,
      responses: [
        {
          tool: 'locConflictRoute',
          arguments: { x: x2, s1: s1b, s2: s2b, r1: r1b, r2: r2b, c1: c1b, c2: c2b }
        },
        'blocked route submitted'
      ]
    });

    assert.ok(blockedResult && Array.isArray(blockedResult.requests), 'blocked runTask 应返回 requests 数组');
    assert.ok(blockedResult.requests.length >= 2, 'blocked 调用工具后应完成第二个助手响应');
    assert.ok(Array.isArray(blockedResult.events), 'blocked runTask 应返回 events 数组');

    const blockedCall = blockedResult.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'locConflictRoute');
    assert.ok(blockedCall && blockedCall.data && blockedCall.data.callId, 'blocked 应存在 locConflictRoute 的 tool/call 事件');
    const blockedResultEvent = blockedResult.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === blockedCall.data.callId);
    assert.ok(blockedResultEvent && blockedResultEvent.data && blockedResultEvent.data.message, 'blocked 应存在关联的 tool/result 事件');

    const blockedMessage = blockedResultEvent.data.message;
    assert.notEqual(blockedMessage.isError, true, 'blocked 场景的暂存不应是协议级错误');
    const blockedStage = unwarp(blockedMessage.content);
    assert.equal(blockedStage.accepted, true, 'blocked 场景候选应暂存成功');
    assert.ok(typeof blockedStage.sessionId === 'string' && blockedStage.sessionId.length > 0, 'blocked 暂存结果应返回 sessionId');
    const blockedSessionId = blockedStage.sessionId;
    createdSessions.push(blockedSessionId);

    const blockedOutcome = await waitForOutcome(
      service,
      blockedSessionId,
      (value) => value && value.status === 'blocked' && value.reason === 'missing-arbitrate'
    );

    assert.equal(calls.length, 1, '缺少仲裁回调时不得新增仲裁调用');
    assert.equal(blockedOutcome.status, 'blocked', '缺少仲裁回调时冲突路径应返回 blocked');
    assert.equal(blockedOutcome.reason, 'missing-arbitrate', '缺少仲裁回调原因应为 missing-arbitrate');
    assert.equal(blockedOutcome.result, null, '缺少仲裁回调不得以默认候选替代');
    assert.equal(blockedOutcome.arbitrationCalled, false, '缺少仲裁回调时不得标记已仲裁');
  } finally {
    service.setArbiter(originalArbiter);
    for (const sessionId of createdSessions) {
      service.clear(sessionId);
    }
  }
}

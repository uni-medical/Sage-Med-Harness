export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runtime = ctx.reflect.get('stageEpisodeTerminationRuntime');
  assert.ok(runtime, 'stageEpisodeTerminationRuntime service must be registered');
  assert.equal(typeof runtime.handleStageEvent, 'function');
  assert.equal(typeof runtime.queryGate, 'function');
  assert.equal(typeof runtime.getEpisode, 'function');

  const tag = globalThis.crypto.randomUUID();
  const sidFinalize = 'acc-final-' + tag;
  const sidLimit = 'acc-limit-' + tag;
  const sidNested = 'acc-nested-' + tag;
  const stageFinalize = 'stage-final-' + tag;
  const stageOther = 'stage-other-' + tag;
  const stageLimit = 'stage-limit-' + tag;
  const stageNested = 'stage-nested-' + tag;

  try {
    // 原文：尚未调用 finalize_decision 且未到 60 轮时，查询入口应开放。
    const initialGate = runtime.queryGate(sidFinalize, stageFinalize);
    assert.equal(initialGate.allowed, true);
    assert.equal(initialGate.terminated, false);
    assert.equal(initialGate.turnCount, 0);
    assert.equal(initialGate.reason, null);

    // 正常有效路径：本轮仅发起查询工具调用，回合尚未结束，不应终止。
    const queryCall = runtime.handleStageEvent({
      sessionId: sidFinalize,
      stageId: stageFinalize,
      type: 'tool/call',
      toolName: 'query_patient'
    });
    assert.equal(queryCall.signal, null);
    assert.equal(queryCall.state.terminated, false);
    assert.equal(queryCall.state.turnCount, 0);
    assert.equal(runtime.queryGate(sidFinalize, stageFinalize).allowed, true);

    // 第一次 turn/end 计为第 1 轮；1 < 60，不应终止。
    const turnOne = runtime.handleStageEvent({
      sessionId: sidFinalize,
      stageId: stageFinalize,
      type: 'turn/end'
    });
    assert.equal(turnOne.signal, null);
    assert.equal(turnOne.state.turnCount, 1);
    assert.equal(turnOne.state.terminated, false);
    assert.equal(runtime.queryGate(sidFinalize, stageFinalize).allowed, true);

    // 原文：模型调用 finalize_decision 时立即终止；本次先于第 60 轮到达。
    const finalize = runtime.handleStageEvent({
      sessionId: sidFinalize,
      stageId: stageFinalize,
      type: 'tool/call',
      toolName: 'finalize_decision'
    });
    assert.equal(finalize.signal?.reason, 'finalize_decision');
    assert.equal(finalize.signal?.queryAllowed, false);
    assert.equal(finalize.state.terminated, true);
    assert.equal(finalize.state.reason, 'finalize_decision');
    assert.equal(finalize.state.turnCount, 2);
    const gatedFinalize = runtime.queryGate(sidFinalize, stageFinalize);
    assert.equal(gatedFinalize.allowed, false);
    assert.equal(gatedFinalize.terminated, true);
    assert.equal(gatedFinalize.reason, 'finalize_decision');
    assert.equal(gatedFinalize.turnCount, 2);
    const storedFinalize = runtime.getEpisode(sidFinalize, stageFinalize);
    assert.equal(storedFinalize.terminated, true);
    assert.equal(storedFinalize.reason, 'finalize_decision');
    assert.equal(storedFinalize.turnCount, 2);

    // 已终止阶段的后续查询与轮次更新不再被接受，也不重复发出终止信号。
    const lateQuery = runtime.handleStageEvent({
      sessionId: sidFinalize,
      stageId: stageFinalize,
      type: 'tool/call',
      toolName: 'query_labs'
    });
    assert.equal(lateQuery.signal, null);
    assert.equal(lateQuery.state.terminated, true);
    assert.equal(lateQuery.state.reason, 'finalize_decision');
    assert.equal(lateQuery.state.turnCount, 2);
    const lateTurn = runtime.handleStageEvent({
      sessionId: sidFinalize,
      stageId: stageFinalize,
      type: 'turn/end'
    });
    assert.equal(lateTurn.signal, null);
    assert.equal(lateTurn.state.terminated, true);
    assert.equal(lateTurn.state.turnCount, 2);
    assert.equal(runtime.queryGate(sidFinalize, stageFinalize).allowed, false);

    // 阶段隔离：同一会话的另一个阶段未被终止，查询仍开放。
    const otherGate = runtime.queryGate(sidFinalize, stageOther);
    assert.equal(otherGate.allowed, true);
    assert.equal(otherGate.terminated, false);

    // 新合成阶段重新开始，轮次从 0 计且未终止。
    const restarted = runtime.handleStageEvent({
      sessionId: sidFinalize,
      stageId: stageOther,
      type: 'stage/start'
    });
    assert.equal(restarted.signal, null);
    assert.equal(restarted.state.terminated, false);
    assert.equal(restarted.state.turnCount, 0);
    assert.equal(runtime.queryGate(sidFinalize, stageOther).allowed, true);

    // 边界路径：第 59 轮仍可查询，第 60 轮到达时立即终止（原文 60 turns 上限）。
    for (let i = 1; i <= 59; i += 1) {
      const step = runtime.handleStageEvent({
        sessionId: sidLimit,
        stageId: stageLimit,
        type: 'turn/end'
      });
      assert.equal(step.signal, null);
      assert.equal(step.state.turnCount, i);
      assert.equal(step.state.terminated, false);
    }
    const gateAt59 = runtime.queryGate(sidLimit, stageLimit);
    assert.equal(gateAt59.allowed, true);
    assert.equal(gateAt59.turnCount, 59);
    assert.equal(gateAt59.terminated, false);

    const sixtieth = runtime.handleStageEvent({
      sessionId: sidLimit,
      stageId: stageLimit,
      type: 'turn/end'
    });
    assert.equal(sixtieth.signal?.reason, 'max_turns');
    assert.equal(sixtieth.signal?.queryAllowed, false);
    assert.equal(sixtieth.state.terminated, true);
    assert.equal(sixtieth.state.reason, 'max_turns');
    assert.equal(sixtieth.state.turnCount, 60);
    const gateAt60 = runtime.queryGate(sidLimit, stageLimit);
    assert.equal(gateAt60.allowed, false);
    assert.equal(gateAt60.terminated, true);
    assert.equal(gateAt60.reason, 'max_turns');
    assert.equal(gateAt60.turnCount, 60);

    // 先到先触发：第 60 轮终止后，再调用 finalize_decision 不覆盖原因。
    const finalizeAfterLimit = runtime.handleStageEvent({
      sessionId: sidLimit,
      stageId: stageLimit,
      type: 'tool/call',
      toolName: 'finalize_decision'
    });
    assert.equal(finalizeAfterLimit.signal, null);
    assert.equal(finalizeAfterLimit.state.terminated, true);
    assert.equal(finalizeAfterLimit.state.reason, 'max_turns');
    assert.equal(finalizeAfterLimit.state.turnCount, 60);
    assert.equal(runtime.queryGate(sidLimit, stageLimit).allowed, false);

    // 嵌套事件字段中的 finalize_decision 同样触发立即终止。
    const nestedFinalize = runtime.handleStageEvent({
      sessionId: sidNested,
      stageId: stageNested,
      type: 'tool/call',
      data: { toolName: 'finalize_decision' }
    });
    assert.equal(nestedFinalize.signal?.reason, 'finalize_decision');
    assert.equal(nestedFinalize.state.terminated, true);
    assert.equal(nestedFinalize.state.turnCount, 1);
    assert.equal(runtime.queryGate(sidNested, stageNested).allowed, false);

    // 非法输入拒绝：缺少事件对象或会话标识必须报错。
    let threwOnNull = false;
    try {
      runtime.handleStageEvent(null);
    } catch (error) {
      threwOnNull = true;
      assert.match(error.message, /event object is required/);
    }
    assert.ok(threwOnNull, 'null stage event must be rejected');

    let threwOnMissingSession = false;
    try {
      runtime.handleStageEvent({ stageId: 'orphan-stage-' + tag, type: 'turn/end' });
    } catch (error) {
      threwOnMissingSession = true;
      assert.match(error.message, /sessionId is required/);
    }
    assert.ok(threwOnMissingSession, 'stage event without sessionId must be rejected');

    let threwOnEmptyGate = false;
    try {
      runtime.queryGate('', stageFinalize);
    } catch (error) {
      threwOnEmptyGate = true;
      assert.match(error.message, /queryGate sessionId is required/);
    }
    assert.ok(threwOnEmptyGate, 'queryGate without sessionId must be rejected');

    // 会话结束清理：该会话所有阶段状态被移除。
    const ended = runtime.handleStageEvent({
      sessionId: sidFinalize,
      type: 'session/end'
    });
    assert.equal(ended.state, null);
    assert.equal(runtime.getEpisode(sidFinalize, stageFinalize), null);
    assert.equal(runtime.getEpisode(sidFinalize, stageOther), null);
  } finally {
    runtime.handleStageEvent({ sessionId: sidFinalize, type: 'session/end' });
    runtime.handleStageEvent({ sessionId: sidLimit, type: 'session/end' });
    runtime.handleStageEvent({ sessionId: sidNested, type: 'session/end' });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runtime = ctx.reflect.get('stageEpisodeTerminationRuntime');
  assert.ok(runtime, 'stageEpisodeTerminationRuntime service must be registered');

  const tag = globalThis.crypto.randomUUID();
  const sessionId = 'acc-int-' + tag;
  const stageId = 'stage-int-' + tag;

  try {
    // 先在共享处理入口建立阶段并完成一轮，随后调用 finalize_decision 终止。
    const firstTurn = runtime.handleStageEvent({
      sessionId,
      stageId,
      type: 'turn/end'
    });
    assert.equal(firstTurn.signal, null);
    assert.equal(firstTurn.state.turnCount, 1);
    assert.equal(firstTurn.state.terminated, false);

    const finalize = runtime.handleStageEvent({
      sessionId,
      stageId,
      type: 'tool/call',
      toolName: 'finalize_decision'
    });
    assert.equal(finalize.signal?.reason, 'finalize_decision');
    assert.equal(finalize.signal?.queryAllowed, false);
    assert.equal(finalize.state.terminated, true);
    assert.equal(finalize.state.turnCount, 2);
    assert.equal(runtime.queryGate(sessionId, stageId).allowed, false);

    // 真实 Agent 回合：未注册模型工具的角色仅返回简短文本响应。
    const result = await runTask({
      prompt: '请在当前阶段已完成提交的前提下，给出简短完成确认，不再发起新的查询。',
      responses: ['已完成当前阶段的提交，不再查询。']
    });
    assert.ok(result, 'runTask must return a result');
    assert.ok(result.requests, 'runTask must return requests');
    assert.ok(result.requests.length >= 1, 'runTask must produce at least one request');

    // 真实回合后，已终止阶段仍保持关闭，后续查询调用不能改变该状态。
    const gateAfterTask = runtime.queryGate(sessionId, stageId);
    assert.equal(gateAfterTask.allowed, false);
    assert.equal(gateAfterTask.terminated, true);
    assert.equal(gateAfterTask.reason, 'finalize_decision');
    assert.equal(gateAfterTask.turnCount, 2);
    const lateQuery = runtime.handleStageEvent({
      sessionId,
      stageId,
      type: 'tool/call',
      toolName: 'query_labs'
    });
    assert.equal(lateQuery.signal, null);
    assert.equal(lateQuery.state.terminated, true);
    assert.equal(lateQuery.state.reason, 'finalize_decision');
    assert.equal(runtime.queryGate(sessionId, stageId).allowed, false);
  } finally {
    runtime.handleStageEvent({ sessionId, type: 'session/end' });
  }
}

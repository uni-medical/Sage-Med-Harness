export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback');
  const runId = globalThis.crypto.randomUUID();
  const acceptSearchId = 'rc-accept-' + runId;
  const continueSearchId = 'rc-continue-' + runId;
  const defaultSearchId = 'rc-default-' + runId;
  const acceptedSignals = [];
  const stopSignals = [];
  let offAccepted = null;
  let offStop = null;
  let created = null;

  async function callTool(name, args, suffix, agent) {
    const callId = 'rc-' + runId + '-' + suffix;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute 必须返回 results');
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, '未返回工具 ' + name + ' 的结果');
    return hit.result;
  }

  async function callValue(name, args, suffix, agent) {
    const result = await callTool(name, args, suffix, agent);
    assert.equal(result.isError, false, result.error?.message);
    return result.value;
  }

  try {
    const defs = ctx.tools.definitions();
    assert.ok(defs.some(d => d.name === 'medTccThresholdEvaluate'), '缺少 medTccThresholdEvaluate 工具');
    assert.ok(defs.some(d => d.name === 'medTccThresholdGate'), '缺少 medTccThresholdGate 工具');

    offAccepted = ctx.on('medTccThreshold/accepted', payload => {
      if (payload?.searchId === acceptSearchId || payload?.searchId === defaultSearchId) acceptedSignals.push(payload);
    });
    offStop = ctx.on('medTccThreshold/stopSearch', payload => {
      if (payload?.searchId === acceptSearchId || payload?.searchId === defaultSearchId) stopSignals.push(payload);
    });

    const gateBefore = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-0');
    assert.equal(gateBefore.continueSearch, true);
    assert.equal(gateBefore.best, null);

    const below = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-1', predictedFinalTcc: 102.5, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'eval-1');
    // |102.5 - 100| / 100 * 100% = 2.5% > 2%
    assert.ok(Math.abs(below.relativeError - 2.5) < 1e-9);
    assert.equal(below.withinThreshold, false);
    assert.equal(below.accepted, false);
    assert.equal(below.shouldStop, false);
    assert.equal(below.retainedBest, true);
    assert.equal(below.best.candidateId, 'acc-1');
    const gateAfterBelow = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-1');
    assert.equal(gateAfterBelow.continueSearch, true);
    assert.equal(gateAfterBelow.stopped, false);
    assert.equal(gateAfterBelow.best.candidateId, 'acc-1');
    assert.ok(Math.abs(gateAfterBelow.best.relativeError - 2.5) < 1e-9);
    assert.equal(acceptedSignals.length, 0);
    assert.equal(stopSignals.length, 0);

    const hardFailed = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-2', predictedFinalTcc: 101.9, observedFinalTcc: 100, hardTargetSatisfied: false
    }, 'eval-2');
    assert.ok(Math.abs(hardFailed.relativeError - 1.9) < 1e-9);
    assert.equal(hardFailed.withinThreshold, true);
    assert.equal(hardFailed.hardTargetSatisfied, false);
    assert.equal(hardFailed.accepted, false);
    assert.equal(hardFailed.shouldStop, false);
    assert.equal(hardFailed.retainedBest, false);
    const gateAfterHardFailed = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-2');
    assert.equal(gateAfterHardFailed.continueSearch, true);
    assert.equal(gateAfterHardFailed.best.candidateId, 'acc-1');
    assert.equal(acceptedSignals.length, 0);
    assert.equal(stopSignals.length, 0);

    const exact = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-3', predictedFinalTcc: 102, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'eval-3');
    // |102 - 100| / 100 * 100% = 2% <= 2%
    assert.ok(Math.abs(exact.relativeError - 2) < 1e-9);
    assert.equal(exact.withinThreshold, true);
    assert.equal(exact.accepted, true);
    assert.equal(exact.shouldStop, true);
    assert.equal(exact.retainedBest, true);
    assert.equal(exact.acceptedCandidate.candidateId, 'acc-3');
    assert.equal(exact.best.candidateId, 'acc-3');
    const gateAfterAccept = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-3');
    assert.equal(gateAfterAccept.continueSearch, false);
    assert.equal(gateAfterAccept.shouldStop, true);
    assert.equal(gateAfterAccept.stopped, true);
    assert.equal(gateAfterAccept.accepted, true);
    assert.equal(gateAfterAccept.acceptedCandidate.candidateId, 'acc-3');
    assert.equal(gateAfterAccept.best.candidateId, 'acc-3');
    assert.equal(gateAfterAccept.evaluatedCount, 3);
    assert.equal(acceptedSignals.length, 1);
    assert.equal(stopSignals.length, 1);
    assert.equal(acceptedSignals[0].candidateId, 'acc-3');
    assert.equal(stopSignals[0].candidateId, 'acc-3');
    assert.equal(stopSignals[0].searchId, acceptSearchId);
    assert.ok(Math.abs(stopSignals[0].relativeError - 2) < 1e-9);

    const afterStop = await callValue('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'acc-4', predictedFinalTcc: 100.1, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'eval-4');
    assert.equal(afterStop.alreadyStopped, true);
    assert.equal(afterStop.accepted, false);
    assert.equal(afterStop.shouldStop, true);
    assert.equal(afterStop.acceptedCandidate.candidateId, 'acc-3');
    assert.equal(afterStop.best.candidateId, 'acc-3');
    assert.equal(acceptedSignals.length, 1);
    assert.equal(stopSignals.length, 1);
    const gateAfterStop = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-4');
    assert.equal(gateAfterStop.continueSearch, false);
    assert.equal(gateAfterStop.acceptedCandidate.candidateId, 'acc-3');
    assert.equal(gateAfterStop.best.candidateId, 'acc-3');

    const isolated = await callValue('medTccThresholdGate', { searchId: continueSearchId }, 'gate-iso');
    assert.equal(isolated.continueSearch, true);
    assert.equal(isolated.best, null);
    const isolatedBelow = await callValue('medTccThresholdEvaluate', {
      searchId: continueSearchId, candidateId: 'c-1', predictedFinalTcc: 98.5, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'eval-iso-1');
    // |98.5 - 100| / 100 * 100% = 1.5% <= 2%
    assert.ok(Math.abs(isolatedBelow.relativeError - 1.5) < 1e-9);
    assert.equal(isolatedBelow.accepted, true);
    assert.equal(isolatedBelow.shouldStop, true);
    const gateIsoAccepted = await callValue('medTccThresholdGate', { searchId: continueSearchId }, 'gate-iso-2');
    assert.equal(gateIsoAccepted.continueSearch, false);
    assert.equal(gateIsoAccepted.acceptedCandidate.candidateId, 'c-1');
    assert.equal(acceptedSignals.length, 1, '另一 searchId 的接受不应广播到本搜索的订阅过滤集');
    assert.equal(stopSignals.length, 1);

    const bestSearchId = 'rc-best-' + runId;
    await callValue('medTccThresholdEvaluate', {
      searchId: bestSearchId, candidateId: 'be-1', predictedFinalTcc: 103.5, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'best-1');
    const be2 = await callValue('medTccThresholdEvaluate', {
      searchId: bestSearchId, candidateId: 'be-2', predictedFinalTcc: 104.5, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'best-2');
    assert.equal(be2.retainedBest, false);
    assert.equal(be2.best.candidateId, 'be-1');
    const be3 = await callValue('medTccThresholdEvaluate', {
      searchId: bestSearchId, candidateId: 'be-3', predictedFinalTcc: 103.5, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'best-3');
    assert.equal(be3.retainedBest, false, '平局应保留首个最低误差候选');
    assert.equal(be3.best.candidateId, 'be-1');
    const be4 = await callValue('medTccThresholdEvaluate', {
      searchId: bestSearchId, candidateId: 'be-4', predictedFinalTcc: 103.0, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'best-4');
    // |103.0 - 100| / 100 * 100% = 3.0% < 3.5% 且 > 2%，应保留但不接受
    assert.equal(be4.retainedBest, true);
    assert.equal(be4.accepted, false);
    assert.equal(be4.best.candidateId, 'be-4');

    const defBelow = await callValue('medTccThresholdEvaluate', {
      searchId: defaultSearchId, candidateId: 'd-1', predictedFinalTcc: 102.6, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'def-1');
    assert.equal(defBelow.retainedBest, true);
    const defGate = await callValue('medTccThresholdGate', { searchId: defaultSearchId }, 'def-gate');
    assert.equal(defGate.continueSearch, true);
    assert.equal(defGate.best.candidateId, 'd-1');

    const sessionStateSearchId = 'rc-session-' + runId;
    created = await ctx.agents.create({ sessionId: 'rc-agent-' + runId });
    const agent = created.agent;
    assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0);
    const sessBelow = await callValue('medTccThresholdEvaluate', {
      searchId: sessionStateSearchId, candidateId: 's-1', predictedFinalTcc: 102.4, observedFinalTcc: 100, hardTargetSatisfied: true
    }, 'sess-1', agent);
    assert.equal(sessBelow.retainedBest, true);
    const sessGate = await callValue('medTccThresholdGate', { searchId: sessionStateSearchId }, 'sess-gate', agent);
    assert.equal(sessGate.continueSearch, true);
    assert.equal(sessGate.best.candidateId, 's-1');
    const defaultGateSameId = await callValue('medTccThresholdGate', { searchId: sessionStateSearchId }, 'sess-gate-default');
    assert.equal(defaultGateSameId.continueSearch, true);
    assert.equal(defaultGateSameId.best, null, '无会话调用不得读取会话内状态');

    const invalidHard = await callTool('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'bad-1', predictedFinalTcc: 100, observedFinalTcc: 100
    }, 'eval-bad');
    assert.equal(invalidHard.isError, true, '缺少硬性目标状态时必须作为参数错误拒绝');
    assert.ok(invalidHard.error);

    const invalidObserved = await callTool('medTccThresholdEvaluate', {
      searchId: acceptSearchId, candidateId: 'bad-2', predictedFinalTcc: 100, observedFinalTcc: 0, hardTargetSatisfied: true
    }, 'eval-bad-obs');
    assert.equal(invalidObserved.isError, true, 'observedFinalTcc 必须大于 0');
    assert.ok(invalidObserved.error);

    const invalidSearch = await callTool('medTccThresholdGate', { searchId: '' }, 'gate-bad');
    assert.equal(invalidSearch.isError, true, '空 searchId 必须被拒绝');
    assert.ok(invalidSearch.error);

    const service = ctx.reflect.get('medTccThreshold');
    assert.ok(service, 'medTccThreshold 服务未注册');
    assert.equal(typeof service.evaluate, 'function');
    assert.equal(typeof service.status, 'function');
    assert.equal(typeof service.clear, 'function');
    const serviceStatusBefore = service.status({ searchId: acceptSearchId });
    assert.equal(serviceStatusBefore.stopped, true);
    assert.equal(serviceStatusBefore.acceptedCandidate.candidateId, 'acc-3');
    service.clear({ searchId: acceptSearchId });
    const serviceStatusAfter = service.status({ searchId: acceptSearchId });
    assert.equal(serviceStatusAfter.stopped, false);
    assert.equal(serviceStatusAfter.best, null);
    assert.equal(serviceStatusAfter.evaluatedCount, 0);
    const gateAfterClear = await callValue('medTccThresholdGate', { searchId: acceptSearchId }, 'gate-cleared');
    assert.equal(gateAfterClear.continueSearch, true);
    assert.equal(gateAfterClear.best, null);
  } finally {
    if (offAccepted !== null) {
      if (typeof offAccepted === 'function') offAccepted();
      else if (offAccepted && typeof offAccepted.dispose === 'function') offAccepted.dispose();
    }
    if (offStop !== null) {
      if (typeof offStop === 'function') offStop();
      else if (offStop && typeof offStop.dispose === 'function') offStop.dispose();
    }
    const service = ctx.reflect.get('medTccThreshold');
    if (service && typeof service.clear === 'function') {
      for (const sid of [acceptSearchId, continueSearchId, defaultSearchId, 'rc-best-' + runId]) {
        try { service.clear({ searchId: sid }); } catch {}
      }
      if (created && created.agent) {
        try { service.clear({ session: created.agent, searchId: 'rc-session-' + runId }); } catch {}
      }
    }
    if (created && typeof created.dispose === 'function') {
      try { await created.dispose(); } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  assert.equal(role, 'evaluationFeedback');
  const runId = globalThis.crypto.randomUUID();
  const searchId = 'ic-' + runId;
  const accepted = [];
  const stops = [];
  let offAccepted = null;
  let offStop = null;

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

  try {
    offAccepted = ctx.on('medTccThreshold/accepted', payload => {
      if (payload?.searchId === searchId) accepted.push(payload);
    });
    offStop = ctx.on('medTccThreshold/stopSearch', payload => {
      if (payload?.searchId === searchId) stops.push(payload);
    });

    const belowArgs = {
      searchId, candidateId: 'c-below', predictedFinalTcc: 102.5, observedFinalTcc: 100, hardTargetSatisfied: true
    };
    const belowResult = await runTask({
      prompt: '评估已完成整段观察期前向仿真的候选方案并返回结论。',
      responses: [
        { tool: 'medTccThresholdEvaluate', arguments: belowArgs },
        '已完成候选评估。'
      ]
    });
    assert.ok(belowResult && Array.isArray(belowResult.events) && Array.isArray(belowResult.requests));
    assert.ok(belowResult.requests.length >= 2, '应发生评估工具调用与后续确认请求');
    const belowCall = belowResult.events.find(e => e.type === 'tool/call' && e.data.name === 'medTccThresholdEvaluate');
    assert.ok(belowCall?.data?.callId, '未找到真实 tool/call 事件');
    const belowArgsDecoded = JSON.parse(belowCall.data.arguments);
    assert.equal(belowArgsDecoded.searchId, searchId);
    assert.equal(belowArgsDecoded.candidateId, 'c-below');
    const belowMessage = belowResult.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === belowCall.data.callId)?.data?.message;
    assert.ok(belowMessage, '未找到对应 tool/result 消息');
    assert.notEqual(belowMessage.isError, true);
    const belowPayload = unwrap(belowMessage.content);
    // |102.5 - 100| / 100 * 100% = 2.5% > 2%，不满足阈值
    assert.ok(Math.abs(belowPayload.relativeError - 2.5) < 1e-9);
    assert.equal(belowPayload.withinThreshold, false);
    assert.equal(belowPayload.accepted, false);
    assert.equal(belowPayload.shouldStop, false);
    assert.equal(belowPayload.retainedBest, true);
    assert.equal(belowPayload.best.candidateId, 'c-below');
    assert.equal(accepted.length, 0);
    assert.equal(stops.length, 0);

    const gateAfterBelow = await runTask({
      prompt: '查询当前搜索是否应继续。',
      responses: [
        { tool: 'medTccThresholdGate', arguments: { searchId } },
        '已确认继续搜索。'
      ]
    });
    assert.ok(gateAfterBelow && Array.isArray(gateAfterBelow.events));
    const gateCall1 = gateAfterBelow.events.find(e => e.type === 'tool/call' && e.data.name === 'medTccThresholdGate');
    assert.ok(gateCall1?.data?.callId);
    const gateMessage1 = gateAfterBelow.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === gateCall1.data.callId)?.data?.message;
    assert.ok(gateMessage1);
    assert.notEqual(gateMessage1.isError, true);
    const gatePayload1 = unwrap(gateMessage1.content);
    assert.equal(gatePayload1.continueSearch, true);
    assert.equal(gatePayload1.stopped, false);
    assert.equal(gatePayload1.best.candidateId, 'c-below');

    const exactArgs = {
      searchId, candidateId: 'c-exact', predictedFinalTcc: 102, observedFinalTcc: 100, hardTargetSatisfied: true
    };
    const exactResult = await runTask({
      prompt: '评估新的候选方案并返回结论。',
      responses: [
        { tool: 'medTccThresholdEvaluate', arguments: exactArgs },
        '已接受达标候选。'
      ]
    });
    assert.ok(exactResult && Array.isArray(exactResult.events) && Array.isArray(exactResult.requests));
    assert.ok(exactResult.requests.length >= 2);
    const exactCall = exactResult.events.find(e => e.type === 'tool/call' && e.data.name === 'medTccThresholdEvaluate');
    assert.ok(exactCall?.data?.callId);
    const exactMessage = exactResult.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === exactCall.data.callId)?.data?.message;
    assert.ok(exactMessage);
    assert.notEqual(exactMessage.isError, true);
    const exactPayload = unwrap(exactMessage.content);
    // |102 - 100| / 100 * 100% = 2% <= 2%，且硬性目标已满足
    assert.ok(Math.abs(exactPayload.relativeError - 2) < 1e-9);
    assert.equal(exactPayload.withinThreshold, true);
    assert.equal(exactPayload.accepted, true);
    assert.equal(exactPayload.shouldStop, true);
    assert.equal(exactPayload.acceptedCandidate.candidateId, 'c-exact');
    assert.equal(exactPayload.best.candidateId, 'c-exact');
    assert.equal(accepted.length, 1);
    assert.equal(stops.length, 1);
    assert.equal(accepted[0].searchId, searchId);
    assert.equal(accepted[0].candidateId, 'c-exact');
    assert.equal(stops[0].candidateId, 'c-exact');
    assert.ok(Math.abs(stops[0].relativeError - 2) < 1e-9);

    const afterArgs = {
      searchId, candidateId: 'c-after', predictedFinalTcc: 100.1, observedFinalTcc: 100, hardTargetSatisfied: true
    };
    const afterResult = await runTask({
      prompt: '再次评估候选并确认搜索状态。',
      responses: [
        { tool: 'medTccThresholdEvaluate', arguments: afterArgs },
        '搜索已停止。'
      ]
    });
    assert.ok(afterResult && Array.isArray(afterResult.events));
    const afterCall = afterResult.events.find(e => e.type === 'tool/call' && e.data.name === 'medTccThresholdEvaluate');
    assert.ok(afterCall?.data?.callId);
    const afterMessage = afterResult.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === afterCall.data.callId)?.data?.message;
    assert.ok(afterMessage);
    assert.notEqual(afterMessage.isError, true);
    const afterPayload = unwrap(afterMessage.content);
    assert.equal(afterPayload.alreadyStopped, true);
    assert.equal(afterPayload.accepted, false);
    assert.equal(afterPayload.shouldStop, true);
    assert.equal(afterPayload.acceptedCandidate.candidateId, 'c-exact');
    assert.equal(accepted.length, 1);
    assert.equal(stops.length, 1);

    assert.equal(typeof runBaselineTask, 'function', '需要 runBaselineTask 核验规则停用时的宿主原路径');
    const baselineResult = await runBaselineTask({
      prompt: '规则停用时，合成达标候选（predictedFinalTcc=102，observedFinalTcc=100，hardTargetSatisfied=true）出现后继续生成后续提案并执行前向仿真。',
      responses: [
        { tool: '__med_probe__', arguments: { value: 'proposal-after-qualified-candidate' } },
        { tool: '__med_probe__', arguments: { value: 'forward-simulation-after-qualified-candidate' } },
        '已完成后续提案与前向仿真。'
      ]
    });
    assert.ok(baselineResult && Array.isArray(baselineResult.events) && Array.isArray(baselineResult.requests));
    assert.ok(typeof baselineResult.probeTool === 'string' && baselineResult.probeTool.length > 0, '基线探针工具名不可见');
    const baselineCalls = baselineResult.events.filter(e => e.type === 'tool/call' && e.data.name === baselineResult.probeTool);
    assert.equal(baselineCalls.length, 2, '规则停用时后续提案与前向仿真应继续执行');
    for (const call of baselineCalls) {
      const msg = baselineResult.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
      assert.ok(msg);
      assert.notEqual(msg.isError, true);
      const callArgs = JSON.parse(call.data.arguments);
      const observation = unwrap(msg.content);
      assert.equal(observation.observation, callArgs.value);
    }
    assert.equal(accepted.length, 1, '规则停用基线任务不应触发启用路径的接受信号');
    assert.equal(stops.length, 1, '规则停用基线任务不应触发启用路径的终止信号');

    const badResult = await runTask({
      prompt: '评估候选但缺少必需参数。',
      responses: [
        { tool: 'medTccThresholdEvaluate', arguments: { searchId, candidateId: 'c-bad', predictedFinalTcc: 100, observedFinalTcc: 100 } },
        '参数缺失，已停止。'
      ]
    });
    assert.ok(badResult && Array.isArray(badResult.events));
    const badCall = badResult.events.find(e => e.type === 'tool/call' && e.data.name === 'medTccThresholdEvaluate');
    assert.ok(badCall?.data?.callId);
    const badMessage = badResult.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === badCall.data.callId)?.data?.message;
    assert.ok(badMessage);
    assert.equal(badMessage.isError, true, '缺少 hardTargetSatisfied 必须产生 isError');
    assert.equal(accepted.length, 1);
    assert.equal(stops.length, 1);
  } finally {
    if (offAccepted !== null) {
      if (typeof offAccepted === 'function') offAccepted();
      else if (offAccepted && typeof offAccepted.dispose === 'function') offAccepted.dispose();
    }
    if (offStop !== null) {
      if (typeof offStop === 'function') offStop();
      else if (offStop && typeof offStop.dispose === 'function') offStop.dispose();
    }
    const service = ctx.reflect.get('medTccThreshold');
    if (service && typeof service.clear === 'function') {
      try { service.clear({ searchId }); } catch {}
    }
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions 应返回数组');
  assert.ok(defs.some(def => def && def.name === 'medReviewAnswerControl'), 'medReviewAnswerControl 未注册');
  assert.ok(defs.some(def => def && def.name === 'medReviewGate'), 'medReviewGate 未注册');

  async function invoke(name, input, agent) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute 应返回 results 数组');
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, '未找到 callId 对应的执行结果: ' + name);
    const item = hit.result;
    assert.ok(item);
    return item;
  }

  async function invokeOk(name, input, agent) {
    const item = await invoke(name, input, agent);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  // 边界/拒绝路径：非布尔 reviewEnabled 与空答案必须返回协议级错误
  const badSwitch = await invoke('medReviewAnswerControl', {
    pair: { evidence: '合成推理链-边界', answer: '答-边界' },
    reviewEnabled: 'yes'
  });
  assert.equal(badSwitch.isError, true, '非法 reviewEnabled 应返回 isError');
  assert.ok(badSwitch.error, '非法输入应带 error 信息');

  const badPair = await invoke('medReviewAnswerControl', {
    pair: { evidence: '合成推理链-边界', answer: '   ' },
    reviewEnabled: true
  });
  assert.equal(badPair.isError, true, '空答案应返回 isError');
  assert.ok(badPair.error, '非法 pair 应带 error 信息');

  // 正常/边界主路径：按会话隔离分别验证停用与启用
  const createdStates = [];
  try {
    const disabledSid = 'accept-disabled-' + globalThis.crypto.randomUUID();
    const disabledCreated = await ctx.agents.create({ sessionId: disabledSid });
    createdStates.push(disabledCreated);
    const disabledPair = { evidence: '合成证据链-停用-' + disabledSid, answer: '原答案-停用-' + disabledSid };
    const disabled = await invokeOk('medReviewAnswerControl', {
      pair: disabledPair,
      reviewEnabled: false,
      draft: '停用时不应采用的修正-' + disabledSid,
      verdict: { consistent: false, reason: '合成复核：推理链与答案不一致' }
    }, disabledCreated.agent);
    assert.equal(disabled.status, 'pass-through-disabled');
    assert.equal(disabled.pending, false);
    assert.equal(disabled.allowed, true);
    assert.deepEqual(disabled.reviewedPair, disabledPair);
    assert.equal(disabled.version, 1);
    assert.equal(disabled.reviewTrace.length, 1);
    assert.equal(disabled.reviewTrace[0].phase, 'pass-through-disabled');
    assert.equal(disabled.reviewTrace[0].consistent, null);

    const disabledGate = await invokeOk('medReviewGate', {}, disabledCreated.agent);
    assert.equal(disabledGate.allowed, true);
    assert.equal(disabledGate.pending, false);
    assert.deepEqual(disabledGate.reviewedPair, disabledPair);

    // 另一会话启用：相同载荷应触发一致性复核与协调器修正
    const enabledSid = 'accept-enabled-' + globalThis.crypto.randomUUID();
    const enabledCreated = await ctx.agents.create({ sessionId: enabledSid });
    createdStates.push(enabledCreated);
    const enabledPair = { evidence: '合成证据链-启用-' + enabledSid, answer: '原答案-启用-' + enabledSid };
    const correctedAnswer = '协调器修正答案-' + enabledSid;
    const enabled = await invokeOk('medReviewAnswerControl', {
      pair: enabledPair,
      reviewEnabled: true,
      draft: correctedAnswer,
      verdict: { consistent: false, reason: '合成复核：推理链与答案不一致' }
    }, enabledCreated.agent);
    assert.equal(enabled.status, 'corrected');
    assert.equal(enabled.pending, false);
    assert.equal(enabled.allowed, true);
    assert.equal(enabled.reviewedPair.evidence, enabledPair.evidence);
    assert.equal(enabled.reviewedPair.answer, correctedAnswer);
    assert.notEqual(enabled.reviewedPair.answer, enabledPair.answer);
    assert.equal(enabled.version, 1);
    assert.equal(enabled.reviewTrace.length, 1);
    assert.equal(enabled.reviewTrace[0].phase, 'corrected');
    assert.equal(enabled.reviewTrace[0].consistent, false);
    assert.equal(enabled.reviewTrace[0].method, 'coordinator-correct');
    assert.deepEqual(enabled.reviewTrace[0].original, enabledPair);
    assert.deepEqual(enabled.reviewTrace[0].forwarded, { evidence: enabledPair.evidence, answer: correctedAnswer });

    const enabledGate = await invokeOk('medReviewGate', {}, enabledCreated.agent);
    assert.equal(enabledGate.allowed, true);
    assert.equal(enabledGate.pending, false);
    assert.deepEqual(enabledGate.reviewedPair, enabled.reviewedPair);
    assert.equal(enabledGate.status, 'corrected');

    // 同一启用会话：一致判定保留原对，版本递增
    const consistentPair = { evidence: '合成证据链-一致-' + enabledSid, answer: '原答案-一致-' + enabledSid };
    const consistent = await invokeOk('medReviewAnswerControl', {
      pair: consistentPair,
      reviewEnabled: true,
      verdict: { consistent: true }
    }, enabledCreated.agent);
    assert.equal(consistent.status, 'consistent');
    assert.equal(consistent.allowed, true);
    assert.deepEqual(consistent.reviewedPair, consistentPair);
    assert.equal(consistent.version, 2);
    assert.equal(consistent.reviewTrace.length, 2);
    assert.equal(consistent.reviewTrace[1].phase, 'consistent');
    assert.equal(consistent.reviewTrace[1].consistent, true);

    // 同一启用会话：不一致且无修正时挂起并门控拒绝，版本不增加、原当前版本不被覆盖
    const unresolvedPair = { evidence: '合成证据链-缺修正-' + enabledSid, answer: '原答案-缺修正-' + enabledSid };
    const pending = await invokeOk('medReviewAnswerControl', {
      pair: unresolvedPair,
      reviewEnabled: true,
      verdict: { consistent: false, reason: '合成复核：不一致且缺少修正' }
    }, enabledCreated.agent);
    assert.equal(pending.status, 'pending-correction');
    assert.equal(pending.pending, true);
    assert.equal(pending.allowed, false);
    assert.equal(pending.reviewedPair, null);

    const pendingGate = await invokeOk('medReviewGate', {}, enabledCreated.agent);
    assert.equal(pendingGate.allowed, false);
    assert.equal(pendingGate.pending, true);
    assert.equal(pendingGate.reviewedPair, null);

    // 独立无 agent 的默认隔离状态：启用但既无 verdict 也无 reviewTool 时报告 missing-verdict 并关闭门控
    const missingPair = { evidence: '合成证据链-缺判定-' + globalThis.crypto.randomUUID(), answer: '原答案-缺判定' };
    const missing = await invokeOk('medReviewAnswerControl', {
      pair: missingPair,
      reviewEnabled: true
    });
    assert.equal(missing.status, 'missing-verdict');
    assert.equal(missing.allowed, false);
    assert.equal(missing.pending, true);
    assert.equal(missing.reviewedPair, null);
    assert.ok(Array.isArray(missing.missing));
    assert.ok(missing.missing.indexOf('verdict') !== -1);
    assert.ok(missing.missing.indexOf('reviewTool') !== -1);
    assert.ok(typeof missing.reason === 'string' && missing.reason.length > 0);

    const defaultGate = await invokeOk('medReviewGate', {});
    assert.equal(defaultGate.allowed, false);
    assert.equal(defaultGate.pending, true);
    assert.equal(defaultGate.reviewedPair, null);

    // 带 agent 的显式 reviewTool 路径：已注册工具返回不一致且无修正 -> 门控关闭
    const syntheticReviewerName = 'syntheticReviewer-' + globalThis.crypto.randomUUID();
    const registered = ctx.tools.register({
      name: syntheticReviewerName,
      description: '独立验收入口的合成复核工具',
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async () => ({ consistent: false, reason: '合成复核工具判定不一致且无修正' })
    });
    try {
      const reviewedSid = 'accept-reviewtool-' + globalThis.crypto.randomUUID();
      const reviewedCreated = await ctx.agents.create({ sessionId: reviewedSid });
      createdStates.push(reviewedCreated);
      const reviewedPair = { evidence: '合成证据链-reviewTool-' + reviewedSid, answer: '原答案-reviewTool-' + reviewedSid };
      const reviewed = await invokeOk('medReviewAnswerControl', {
        pair: reviewedPair,
        reviewEnabled: true,
        reviewTool: syntheticReviewerName
      }, reviewedCreated.agent);
      assert.equal(reviewed.status, 'pending-correction');
      assert.equal(reviewed.allowed, false);
      assert.equal(reviewed.pending, true);
      assert.equal(reviewed.reviewedPair, null);
      assert.equal(reviewed.reviewTrace.length, 1);
      assert.equal(reviewed.reviewTrace[0].phase, 'pending-correction');
      assert.equal(reviewed.reviewTrace[0].consistent, false);

      const reviewedGate = await invokeOk('medReviewGate', {}, reviewedCreated.agent);
      assert.equal(reviewedGate.allowed, false);
      assert.equal(reviewedGate.pending, true);

      // 未注册的 reviewTool 明确报告不可用
      const missingToolName = 'missingReviewer-' + globalThis.crypto.randomUUID();
      const missingTool = await invokeOk('medReviewAnswerControl', {
        pair: reviewedPair,
        reviewEnabled: true,
        reviewTool: missingToolName
      }, reviewedCreated.agent);
      assert.equal(missingTool.status, 'review-tool-unavailable');
      assert.equal(missingTool.allowed, false);
      assert.equal(missingTool.pending, true);
      assert.ok(Array.isArray(missingTool.missing));
      assert.ok(missingTool.missing.indexOf('reviewTool:' + missingToolName) !== -1);
    } finally {
      if (typeof registered === 'function') {
        registered();
      }
    }
  } finally {
    for (const created of createdStates) {
      await created.dispose();
    }
  }
}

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

function findToolRound(result, toolName, assert) {
  const call = result.events.find(e => e.type === 'tool/call' && e.data?.name === toolName);
  assert.ok(call?.data?.callId, '缺少 tool/call 事件: ' + toolName);
  const toolResult = result.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId);
  const message = toolResult?.data?.message;
  assert.ok(message, '缺少 tool/result 事件: ' + toolName);
  return { call, message };
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID();
  const basePair = { evidence: '专家推理链：影像所见为结节-' + suffix, answer: '原始专家答案-' + suffix };

  // 停用：同一专家输出在复核停用时原样通过，不改答，不进入复核挂起
  const disabledResult = await runTask({
    prompt: '请提交证据答案对并关闭复核：' + suffix,
    responses: [
      {
        tool: 'medReviewAnswerControl',
        arguments: {
          pair: basePair,
          reviewEnabled: false,
          draft: '停用草稿-' + suffix,
          verdict: { consistent: false, reason: '外部协调器给出不一致判定' }
        }
      },
      '已提交停用复核路径对照。'
    ]
  });
  assert.ok(disabledResult.requests.length >= 2, '停用路径应包含工具调用与最终确认两次请求');
  const disabledCall = findToolRound(disabledResult, 'medReviewAnswerControl', assert);
  const decodedDisabledArgs = JSON.parse(disabledCall.call.data.arguments);
  assert.equal(decodedDisabledArgs.reviewEnabled, false);
  assert.deepEqual(decodedDisabledArgs.pair, basePair);
  assert.notEqual(disabledCall.message.isError, true);
  const disabledPayload = unwrap(disabledCall.message.content);
  assert.equal(disabledPayload.status, 'pass-through-disabled');
  assert.equal(disabledPayload.allowed, true);
  assert.equal(disabledPayload.pending, false);
  assert.deepEqual(disabledPayload.reviewedPair, basePair);
  assert.equal(disabledPayload.reviewTrace[0].phase, 'pass-through-disabled');

  // 启用：相同专家输出切换为启用，协调器草案触发改写并产出修订对
  const correctedAnswer = '协调器修订答案-' + suffix;
  const enabledResult = await runTask({
    prompt: '请提交证据答案对并启用复核：' + suffix,
    responses: [
      {
        tool: 'medReviewAnswerControl',
        arguments: {
          pair: basePair,
          reviewEnabled: true,
          draft: correctedAnswer,
          verdict: { consistent: false, reason: '合成复核：推理链与答案不一致' }
        }
      },
      '已提交启用复核路径对照。'
    ]
  });
  assert.ok(enabledResult.requests.length >= 2, '启用路径应包含工具调用与最终确认两次请求');
  const enabledCall = findToolRound(enabledResult, 'medReviewAnswerControl', assert);
  const decodedEnabledArgs = JSON.parse(enabledCall.call.data.arguments);
  assert.equal(decodedEnabledArgs.reviewEnabled, true);
  assert.deepEqual(decodedEnabledArgs.pair, basePair);
  assert.notEqual(enabledCall.message.isError, true);
  const enabledPayload = unwrap(enabledCall.message.content);
  assert.equal(enabledPayload.status, 'corrected');
  assert.equal(enabledPayload.allowed, true);
  assert.equal(enabledPayload.pending, false);
  assert.equal(enabledPayload.reviewedPair.evidence, basePair.evidence);
  assert.equal(enabledPayload.reviewedPair.answer, correctedAnswer);
  assert.notEqual(enabledPayload.reviewedPair.answer, basePair.answer);
  assert.equal(enabledPayload.reviewTrace[0].phase, 'corrected');
  assert.equal(enabledPayload.reviewTrace[0].consistent, false);
  assert.deepEqual(enabledPayload.reviewTrace[0].original, basePair);
  assert.deepEqual(enabledPayload.reviewTrace[0].forwarded, { evidence: basePair.evidence, answer: correctedAnswer });

  // 工具返回后通过门控读取：启用修订路径后门控返回修订对，停用路径保持原对
  const gateAfterEnabled = await runTask({
    prompt: '请读取复核门控状态：' + suffix,
    responses: [
      { tool: 'medReviewGate', arguments: {} },
      '已读取复核门控。'
    ]
  });
  const gateCall = findToolRound(gateAfterEnabled, 'medReviewGate', assert);
  assert.notEqual(gateCall.message.isError, true);
  const gatePayload = unwrap(gateCall.message.content);
  assert.equal(typeof gatePayload.allowed, 'boolean');
  assert.equal(typeof gatePayload.pending, 'boolean');

  // 同回合启用不一致且无修正：挂起并拒绝下发
  const unresolvedPair = { evidence: '专家推理链：不一致样本-' + suffix, answer: '原答案-' + suffix };
  const pendingResult = await runTask({
    prompt: '请提交需要修订但未给修正的不一致样本：' + suffix,
    responses: [
      {
        tool: 'medReviewAnswerControl',
        arguments: {
          pair: unresolvedPair,
          reviewEnabled: true,
          verdict: { consistent: false, reason: '合成复核：不一致且无修正' }
        }
      },
      '已提交未解决的不一致样本。'
    ]
  });
  assert.ok(pendingResult.requests.length >= 2);
  const pendingCall = findToolRound(pendingResult, 'medReviewAnswerControl', assert);
  assert.notEqual(pendingCall.message.isError, true);
  const pendingPayload = unwrap(pendingCall.message.content);
  assert.equal(pendingPayload.status, 'pending-correction');
  assert.equal(pendingPayload.allowed, false);
  assert.equal(pendingPayload.pending, true);
  assert.equal(pendingPayload.reviewedPair, null);
}

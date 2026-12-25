// 有界修订循环独立验收模块。
// 该模块只通过宿主注入的 ctx 和 assert 执行验收，不依赖任何外部模块。

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = globalThis.crypto.randomUUID();
  const disabledSid = `brl-runtime-disabled-${runId}`;
  const badConfigSid = `brl-runtime-badconfig-${runId}`;
  const feedbackSid = `brl-runtime-feedback-${runId}`;
  const stopSid = `brl-runtime-stop-${runId}`;
  const clearSid = `brl-runtime-clear-${runId}`;

  async function callTool(toolName, toolArgs) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(toolArgs)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, `missing tool result for ${toolName}`);
    return hit.result;
  }

  try {
    // 1. 未配置 maxSteps 时，规则应保持停用；不得使用虚构默认上限。
    const missingConfig = await callTool('bounded-refinement-loop.configure', { sessionId: disabledSid });
    assert.equal(missingConfig.isError, false, missingConfig.error?.message);
    assert.equal(missingConfig.value.ok, false);
    assert.ok(typeof missingConfig.value.reason === 'string' && missingConfig.value.reason.length > 0);

    const disabledMetrics = await callTool('bounded-refinement-loop.metrics', {
      sessionId: disabledSid,
      metrics: { auroc: 0.621, coverage: 0.354 }
    });
    assert.equal(disabledMetrics.isError, false, disabledMetrics.error?.message);
    assert.equal(disabledMetrics.value.accepted, false);

    const disabledEnd = await callTool('bounded-refinement-loop.revision-end', { sessionId: disabledSid });
    assert.equal(disabledEnd.isError, false, disabledEnd.error?.message);
    assert.equal(disabledEnd.value.ok, false);
    assert.equal(disabledEnd.value.action, 'disabled');

    // 2. maxSteps 必须保持为正整数；0 属于非法边界。
    const badConfig = await callTool('bounded-refinement-loop.configure', {
      sessionId: badConfigSid,
      maxSteps: 0
    });
    assert.equal(badConfig.isError, true);
    assert.ok(badConfig.error);

    // 3. maxSteps=2：第一轮修订结束产生反馈；非法指标不得写入或推进。
    const feedbackConfig = await callTool('bounded-refinement-loop.configure', {
      sessionId: feedbackSid,
      maxSteps: 2
    });
    assert.equal(feedbackConfig.isError, false, feedbackConfig.error?.message);
    assert.equal(feedbackConfig.value.ok, true);
    assert.equal(feedbackConfig.value.maxSteps, 2); // 运行配置显式给出的固定上限
    assert.equal(feedbackConfig.value.steps, 0);
    assert.equal(feedbackConfig.value.status, 'active');

    const invalidMetricInputs = [
      { patient_1: 0.73 },
      { nested: { auroc: 0.73 } },
      { AUROC: 'high' },
      { AUROC: NaN }
    ];
    for (const badMetrics of invalidMetricInputs) {
      const rejected = await callTool('bounded-refinement-loop.metrics', {
        sessionId: feedbackSid,
        metrics: badMetrics
      });
      assert.equal(rejected.isError, false, rejected.error?.message);
      assert.equal(rejected.value.accepted, false);
    }

    // 连续拒绝后仍未写入指标：不会在无新指标时推进步数。
    const awaitMetrics = await callTool('bounded-refinement-loop.revision-end', { sessionId: feedbackSid });
    assert.equal(awaitMetrics.isError, false, awaitMetrics.error?.message);
    assert.equal(awaitMetrics.value.ok, false);
    assert.equal(awaitMetrics.value.action, 'await-metrics');
    assert.equal(awaitMetrics.value.steps, 0);

    const validMetrics = { AUROC: 0.737, coverage: 0.446, "Youden's J": 0.218 };
    const stored = await callTool('bounded-refinement-loop.metrics', {
      sessionId: feedbackSid,
      metrics: validMetrics
    });
    assert.equal(stored.isError, false, stored.error?.message);
    assert.equal(stored.value.accepted, true);
    assert.deepEqual(stored.value.metrics, validMetrics);

    const firstEnd = await callTool('bounded-refinement-loop.revision-end', { sessionId: feedbackSid });
    assert.equal(firstEnd.isError, false, firstEnd.error?.message);
    assert.equal(firstEnd.value.ok, true);
    assert.equal(firstEnd.value.action, 'feedback');
    // 步数由 0 推进到 1；1 < maxSteps=2，因此反馈而非终止。
    assert.equal(firstEnd.value.steps, 1);
    assert.equal(firstEnd.value.maxSteps, 2);
    assert.equal(firstEnd.value.done, false);
    assert.equal(firstEnd.value.delivered, false); // 当前无绑定 agent，反馈必须挂起
    assert.equal(firstEnd.value.feedback.type, 'bounded-refinement-loop.feedback');
    assert.equal(firstEnd.value.feedback.step, 1);
    assert.equal(firstEnd.value.feedback.maxSteps, 2);
    assert.deepEqual(firstEnd.value.feedback.metrics, validMetrics);

    // 反馈尚未交付时，不可提前接收下一指标或重复推进。
    const blockedMetrics = await callTool('bounded-refinement-loop.metrics', {
      sessionId: feedbackSid,
      metrics: { auroc: 0.801 }
    });
    assert.equal(blockedMetrics.isError, false, blockedMetrics.error?.message);
    assert.equal(blockedMetrics.value.accepted, false);

    const pendingEnd = await callTool('bounded-refinement-loop.revision-end', { sessionId: feedbackSid });
    assert.equal(pendingEnd.isError, false, pendingEnd.error?.message);
    assert.equal(pendingEnd.value.ok, false);
    assert.equal(pendingEnd.value.action, 'await-agent');
    assert.equal(pendingEnd.value.steps, 1);
    assert.equal(pendingEnd.value.delivered, false);

    // 4. maxSteps=1：首轮修订结束即达到上限并停止，删除会话状态且返回最终指标。
    const stopConfig = await callTool('bounded-refinement-loop.configure', {
      sessionId: stopSid,
      maxSteps: 1
    });
    assert.equal(stopConfig.isError, false, stopConfig.error?.message);
    assert.equal(stopConfig.value.ok, true);
    assert.equal(stopConfig.value.maxSteps, 1);

    const stopMetricsInput = { AUROC: 0.824, utility: 0.513 };
    const stopMetrics = await callTool('bounded-refinement-loop.metrics', {
      sessionId: stopSid,
      metrics: stopMetricsInput
    });
    assert.equal(stopMetrics.isError, false, stopMetrics.error?.message);
    assert.equal(stopMetrics.value.accepted, true);
    assert.deepEqual(stopMetrics.value.metrics, stopMetricsInput);

    const stopEnd = await callTool('bounded-refinement-loop.revision-end', { sessionId: stopSid });
    assert.equal(stopEnd.isError, false, stopEnd.error?.message);
    assert.equal(stopEnd.value.ok, true);
    assert.equal(stopEnd.value.action, 'stop');
    // 步数由 0 推进到 1；1 >= maxSteps=1，因此停止并删除状态。
    assert.equal(stopEnd.value.steps, 1);
    assert.equal(stopEnd.value.maxSteps, 1);
    assert.equal(stopEnd.value.done, true);
    assert.equal(stopEnd.value.feedback, undefined);
    assert.deepEqual(stopEnd.value.finalMetrics, stopMetricsInput);

    const afterStopMetrics = await callTool('bounded-refinement-loop.metrics', {
      sessionId: stopSid,
      metrics: { auroc: 0.9 }
    });
    assert.equal(afterStopMetrics.isError, false, afterStopMetrics.error?.message);
    assert.equal(afterStopMetrics.value.accepted, false);

    const afterStopEnd = await callTool('bounded-refinement-loop.revision-end', { sessionId: stopSid });
    assert.equal(afterStopEnd.isError, false, afterStopEnd.error?.message);
    assert.equal(afterStopEnd.value.ok, false);
    assert.equal(afterStopEnd.value.action, 'disabled');

    // 5. clear 必须真正移除会话状态。
    const clearConfig = await callTool('bounded-refinement-loop.configure', {
      sessionId: clearSid,
      maxSteps: 3
    });
    assert.equal(clearConfig.isError, false, clearConfig.error?.message);
    assert.equal(clearConfig.value.ok, true);

    const cleared = await callTool('bounded-refinement-loop.clear', { sessionId: clearSid });
    assert.equal(cleared.isError ?? cleared.isError, false, cleared.error?.message);
    assert.equal(cleared.value.ok, true);
    assert.equal(cleared.value.existed, true);

    const clearedEnd = await callTool('bounded-refinement-loop.revision-end', { sessionId: clearSid });
    assert.equal(clearedEnd.isError, false, clearedEnd.error?.message);
    assert.equal(clearedEnd.value.ok, false);
    assert.equal(clearedEnd.value.action, 'disabled');
  } finally {
    for (const sid of [disabledSid, badConfigSid, feedbackSid, stopSid, clearSid]) {
      try {
        const callId = globalThis.crypto.randomUUID();
        await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: 'bounded-refinement-loop.clear',
            arguments: JSON.stringify({ sessionId: sid })
          }],
          signal: new AbortController().signal
        });
      } catch (error) {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = globalThis.crypto.randomUUID();
  const feedbackSid = `brl-int-feedback-${runId}`;
  const stopSid = `brl-int-stop-${runId}`;

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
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
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch (error) {
        return raw;
      }
    }
    return raw;
  }

  function collectToolResults(result, toolName) {
    const calls = result.events.filter(e => e.type === 'tool/call' && e.data?.name === toolName);
    const found = [];
    for (const call of calls) {
      const callId = call.data?.callId;
      assert.ok(callId, `tool/call missing callId for ${toolName}`);
      const message = result.events
        .find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === callId)
        ?.data?.message;
      assert.ok(message, `missing tool/result for ${toolName}`);
      assert.notEqual(message.isError, true);
      found.push({ callId, message, payload: unwrap(message.content) });
    }
    return found;
  }

  async function clearSession(sessionId) {
    try {
      const callId = globalThis.crypto.randomUUID();
      await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: 'bounded-refinement-loop.clear',
          arguments: JSON.stringify({ sessionId })
        }],
        signal: new AbortController().signal
      });
    } catch (error) {
    }
  }

  try {
    // 第一段真实回合：配置 maxSteps=2，先提交记录级非法指标，再提交聚合指标并结束修订。
    function recordFollowup(message) {
      return {
        id: message?.id,
        role: message?.role,
        sourceKind: message?.source?.kind,
        content: Array.isArray(message?.content)
          ? message.content.map(part => ({ type: part?.type, text: part?.text }))
          : message?.content
      };
    }

    function summarizeDelivery(result, followups) {
      const initialIndex = followups.findIndex(entry => entry.id === result.initialMessageId);
      const added = initialIndex >= 0 ? followups.slice(initialIndex + 1) : [];
      return { total: followups.length, initialPresent: initialIndex >= 0, added };
    }

    const feedbackMetrics = { AUROC: 0.743, coverage: 0.451 };
    const secondMetrics = { AUROC: 0.781, coverage: 0.462, utility: 0.394 };
    const feedbackFollowups = [];
    let feedbackDelivery = null;
    const feedbackRun = await runTask({
      prompt: '执行有界修订循环反馈路径验收：配置固定步数上限，提交聚合指标并结束本轮修订。',
      before(agent) {
        const originalFollowup = agent.followup;
        agent.followup = function (message, ...rest) {
          feedbackFollowups.push(recordFollowup(message));
          return originalFollowup.call(this, message, ...rest);
        };
      },
      after(agent, result) {
        feedbackDelivery = summarizeDelivery(result, feedbackFollowups);
      },
      responses: [
        {
          tool: 'bounded-refinement-loop.configure',
          arguments: { sessionId: feedbackSid, maxSteps: 2 }
        },
        {
          tool: 'bounded-refinement-loop.metrics',
          arguments: { sessionId: feedbackSid, metrics: { record_42: 0.91 } }
        },
        {
          tool: 'bounded-refinement-loop.metrics',
          arguments: { sessionId: feedbackSid, metrics: feedbackMetrics }
        },
        {
          tool: 'bounded-refinement-loop.revision-end',
          arguments: { sessionId: feedbackSid }
        },
        '已完成有界修订反馈轮次。',
        {
          tool: 'bounded-refinement-loop.metrics',
          arguments: { sessionId: feedbackSid, metrics: secondMetrics }
        },
        {
          tool: 'bounded-refinement-loop.revision-end',
          arguments: { sessionId: feedbackSid }
        },
        '已到达步数上限，结束修订循环。'
      ]
    });
    // 两轮修订反馈路径共消耗 8 条脚本化响应，其中反馈交付到真实 Agent。
    assert.equal(feedbackRun.requests.length, 8);
    assert.ok(feedbackDelivery);
    assert.equal(feedbackDelivery.total, 2);
    assert.equal(feedbackDelivery.initialPresent, true);
    assert.equal(feedbackDelivery.added.length, 1);
    const deliveredFeedback = feedbackDelivery.added[0];
    assert.equal(deliveredFeedback.role, 'user');
    assert.equal(deliveredFeedback.sourceKind, 'user');
    assert.ok(Array.isArray(deliveredFeedback.content));
    const feedbackTextPart = deliveredFeedback.content.find(part => part.type === 'text');
    assert.ok(feedbackTextPart);
    const deliveredPayload = JSON.parse(feedbackTextPart.text);
    assert.equal(deliveredPayload.type, 'bounded-refinement-loop.feedback');
    assert.equal(deliveredPayload.step, 1);
    assert.equal(deliveredPayload.maxSteps, 2);
    assert.deepEqual(deliveredPayload.metrics, feedbackMetrics);

    const feedbackConfigs = collectToolResults(feedbackRun, 'bounded-refinement-loop.configure');
    assert.equal(feedbackConfigs.length, 1);
    assert.equal(feedbackConfigs[0].payload.ok, true);
    assert.equal(feedbackConfigs[0].payload.maxSteps, 2);
    assert.equal(feedbackConfigs[0].payload.steps, 0);
    assert.equal(feedbackConfigs[0].payload.status, 'active');

    const feedbackMetricsCalls = collectToolResults(feedbackRun, 'bounded-refinement-loop.metrics');
    assert.equal(feedbackMetricsCalls.length, 3);
    assert.equal(feedbackMetricsCalls[0].payload.accepted, false);
    assert.equal(feedbackMetricsCalls[1].payload.accepted, true);
    assert.deepEqual(feedbackMetricsCalls[1].payload.metrics, feedbackMetrics);
    assert.equal(feedbackMetricsCalls[2].payload.accepted, true);
    assert.deepEqual(feedbackMetricsCalls[2].payload.metrics, secondMetrics);

    const feedbackEnds = collectToolResults(feedbackRun, 'bounded-refinement-loop.revision-end');
    assert.equal(feedbackEnds.length, 2);
    const feedbackEnd = feedbackEnds[0].payload;
    assert.equal(feedbackEnd.ok, true);
    assert.equal(feedbackEnd.action, 'feedback');
    // 步数 0 + 1 = 1 < maxSteps=2，应生成反馈并交给已绑定 agent。
    assert.equal(feedbackEnd.steps, 1);
    assert.equal(feedbackEnd.maxSteps, 2);
    assert.equal(feedbackEnd.done, false);
    assert.equal(feedbackEnd.delivered, true);
    assert.equal(feedbackEnd.feedback.type, 'bounded-refinement-loop.feedback');
    assert.equal(feedbackEnd.feedback.step, 1);
    assert.equal(feedbackEnd.feedback.maxSteps, 2);
    assert.deepEqual(feedbackEnd.feedback.metrics, feedbackMetrics);
    const finalEnd = feedbackEnds[1].payload;
    assert.equal(finalEnd.ok, true);
    assert.equal(finalEnd.action, 'stop');
    // 步数 1 + 1 = 2 >= maxSteps=2，第二轮达到上限停止且不再反馈。
    assert.equal(finalEnd.steps, 2);
    assert.equal(finalEnd.maxSteps, 2);
    assert.equal(finalEnd.done, true);
    assert.equal(finalEnd.feedback, undefined);
    assert.deepEqual(finalEnd.finalMetrics, secondMetrics);

    // 第二段真实回合：maxSteps=1 时首轮即停止并返回最终聚合指标。
    const stopMetrics = { AUROC: 0.817, "Youden's J": 0.314 };
    const stopFollowups = [];
    let stopDelivery = null;
    const stopRun = await runTask({
      prompt: '执行有界修订循环终止路径验收：配置上限为 1，提交指标并结束修订。',
      before(agent) {
        const originalFollowup = agent.followup;
        agent.followup = function (message, ...rest) {
          stopFollowups.push(recordFollowup(message));
          return originalFollowup.call(this, message, ...rest);
        };
      },
      after(agent, result) {
        stopDelivery = summarizeDelivery(result, stopFollowups);
      },
      responses: [
        {
          tool: 'bounded-refinement-loop.configure',
          arguments: { sessionId: stopSid, maxSteps: 1 }
        },
        {
          tool: 'bounded-refinement-loop.metrics',
          arguments: { sessionId: stopSid, metrics: stopMetrics }
        },
        {
          tool: 'bounded-refinement-loop.revision-end',
          arguments: { sessionId: stopSid }
        },
        '已完成有界修订终止轮次。'
      ]
    });
    assert.equal(stopRun.requests.length, 4);
    assert.ok(stopDelivery);
    assert.equal(stopDelivery.total, 1);
    assert.equal(stopDelivery.initialPresent, true);
    assert.equal(stopDelivery.added.length, 0);

    const stopConfigs = collectToolResults(stopRun, 'bounded-refinement-loop.configure');
    assert.equal(stopConfigs.length, 1);
    assert.equal(stopConfigs[0].payload.ok, true);
    assert.equal(stopConfigs[0].payload.maxSteps, 1);

    const stopMetricsCalls = collectToolResults(stopRun, 'bounded-refinement-loop.metrics');
    assert.equal(stopMetricsCalls.length, 1);
    assert.equal(stopMetricsCalls[0].payload.accepted, true);
    assert.deepEqual(stopMetricsCalls[0].payload.metrics, stopMetrics);

    const stopEnds = collectToolResults(stopRun, 'bounded-refinement-loop.revision-end');
    assert.equal(stopEnds.length, 1);
    const stopEnd = stopEnds[0].payload;
    assert.equal(stopEnd.ok, true);
    assert.equal(stopEnd.action, 'stop');
    // 步数 0 + 1 = 1 >= maxSteps=1，应停止且不再发起后续修订。
    assert.equal(stopEnd.steps, 1);
    assert.equal(stopEnd.maxSteps, 1);
    assert.equal(stopEnd.done, true);
    assert.equal(stopEnd.feedback, undefined);
    assert.deepEqual(stopEnd.finalMetrics, stopMetrics);
  } finally {
    await clearSession(feedbackSid);
    await clearSession(stopSid);
  }
}

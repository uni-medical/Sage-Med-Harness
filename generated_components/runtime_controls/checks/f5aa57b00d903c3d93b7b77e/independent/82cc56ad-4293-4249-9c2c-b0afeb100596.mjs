function installCancelSpy(agent) {
  const spy = { calls: 0, instaled: false, original: null };
  if (agent === null || typeof agent !== 'object') {
    return spy;
  }
  const original = agent.cancel;
  if (typeof original !== 'function') {
    return spy;
  }
  spy.original = original;
  const replacement = function (...args) {
    spy.calls += 1;
    return undefined;
  };
  try {
    agent.cancel = replacement;
    spy.instaled = agent.cancel === replacement;
  } catch (error) {
    spy.instaled = false;
  }
  return spy;
}

function checkFollowupBlocked(agent, assert, label) {
  if (agent === null || typeof agent !== 'object' || typeof agent.followup !== 'function') {
    return;
  }
  let value;
  try {
    value = agent.followup('episode-termination-control-followup-check');
  } catch (error) {
    assert.fail(label + ': terminated agent followup must not be invoked: ' + String(error?.message ?? error));
    return;
  }
  if (value && typeof value.then === 'function') {
    value.then(() => {}, () => {});
  }
  assert.equal(value, undefined, label + ': terminated agent followup must return undefined');
}

async function callReportTool(ctx, assert, toolName, args, agent, expectError) {
  const callId = globalThis.crypto.randomUUID();
  const request = {
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  };
  if (agent) {
    request.agent = agent;
  }
  const batch = await ctx.tools.execute(request);
  assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain a results array');
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, 'tool batch must contain the matching callId');
  const resultItem = hit.result;
  assert.ok(resultItem, 'tool hit must contain a result');
  if (expectError) {
    assert.equal(resultItem.isError, true, 'invalid tool call must return an error envelope');
    return resultItem;
  }
  assert.equal(resultItem.isError, false, resultItem.error?.message ?? 'tool call must not return an error envelope');
  return resultItem.value;
}

function unwrapContent(raw) {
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
  if (raw && typeof raw.text === 'string') {
    try {
      return JSON.parse(raw.text);
    } catch (error) {
      return raw;
    }
  }
  return raw;
}

function decodeToolCallResult(events, assert, call) {
  assert.ok(call?.data?.callId, 'tool call event must carry callId');
  const resultEvent = events.find((event) =>
    event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId
  );
  assert.ok(resultEvent, 'tool result event must match the tool callId');
  const message = resultEvent.data.message;
  assert.ok(message !== null && message !== undefined, 'tool result event must carry a message');
  assert.ok(message.isError !== true, 'tool call must not fail');
  return unwrapContent(message.content);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('episodeTerminationControl');
    assert.ok(
      service &&
        typeof service.report === 'function' &&
        typeof service.status === 'function' &&
        typeof service.reset === 'function' &&
        typeof service.remove === 'function' &&
        typeof service.config === 'function',
      'episodeTerminationControl service must expose report/status/reset/remove/config'
    );
    const definitions = await ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
    const toolName = 'episodeTerminationControl_report';
    assert.ok(
      definitions.some((definition) => definition?.name === toolName),
      'episodeTerminationControl_report tool must be registered'
    );
    const cfg = service.config();
    assert.ok(cfg && typeof cfg === 'object', 'service config must be an object');
    if (cfg.hasMaxInteractions === true) {
      assert.ok(Number.isInteger(cfg.maxInteractions) && cfg.maxInteractions > 0, 'configured maxInteractions must be a positive integer');
      assert.equal(cfg.missingConfig, null, 'missingConfig must be null when maxInteractions is provided');
    } else {
      assert.equal(cfg.hasMaxInteractions, false, 'hasMaxInteractions must be false when omitted');
      assert.equal(cfg.maxInteractions, null, 'maxInteractions must be null when omitted');
      assert.equal(cfg.missingConfig, 'maxInteractions', 'missing config must report maxInteractions');
    }
    const sessions = [];
    const createdAgents = [];
    const sessionIdOf = (prefix) => {
      const id = prefix + '-' + globalThis.crypto.randomUUID();
      sessions.push(id);
      return id;
    };
    try {
      const freeId = sessionIdOf('etc-free');
      const freeInitial = service.status(freeId);
      assert.equal(freeInitial.terminated, false, 'fresh episode must not be terminated');
      assert.equal(freeInitial.taskCompleted, false, 'fresh episode must not be completed');
      assert.equal(freeInitial.stepsExecuted, 0, 'fresh episode must have zero executed steps');
      assert.equal(freeInitial.trigger, null, 'fresh episode must have no trigger');
      assert.equal(freeInitial.agentBound, false, 'free session must have no bound agent');
      assert.equal(freeInitial.cancelRequested, false, 'fresh session must not request cancellation');
      assert.equal(freeInitial.maxInteractions, cfg.maxInteractions, 'status must expose configured maxInteractions');
      assert.equal(freeInitial.hasMaxInteractions, cfg.hasMaxInteractions, 'status must expose hasMaxInteractions');
      assert.equal(freeInitial.missingConfig, cfg.missingConfig, 'status must expose missingConfig');

      const invalidId = sessionIdOf('etc-invalid');
      await callReportTool(ctx, assert, toolName, { sessionId: '', event: 'step' }, null, true);
      await callReportTool(ctx, assert, toolName, { sessionId: invalidId, event: 'not-an-event' }, null, true);
      await callReportTool(ctx, assert, toolName, { sessionId: invalidId, event: 'step', stepDelta: 0 }, null, true);
      const invalidStatus = service.status(invalidId);
      assert.equal(invalidStatus.terminated, false, 'rejected tool inputs must not terminate an episode');
      assert.equal(invalidStatus.stepsExecuted, 0, 'rejected tool inputs must not add steps');
      assert.throws(() => service.status(''), 'service.status must reject an empty sessionId');
      assert.throws(() => service.report(freeId, 'not-an-event'), 'service.report must reject an unknown event');
      assert.equal(service.status(freeId).stepsExecuted, 0, 'rejected service input must not add steps');

      const taskId = sessionIdOf('etc-task');
      const taskCreated = await ctx.agents.create({ sessionId: taskId });
      createdAgents.push(taskCreated);
      assert.ok(taskCreated?.agent, 'task host agent must be created');
      const taskSpy = installCancelSpy(taskCreated.agent);
      const taskBefore = service.status(taskId);
      assert.equal(taskBefore.agentBound, true, 'plugin must observe the task host agent');
      assert.equal(taskBefore.terminated, false, 'bound episode must not be terminated before a trigger');
      assert.equal(taskBefore.cancelRequested, false, 'bound episode must not request cancellation before a trigger');

      const taskResult = await callReportTool(
        ctx,
        assert,
        toolName,
        { sessionId: taskId, event: 'task-completed' },
        taskCreated.agent,
        false
      );
      assert.equal(taskResult.terminated, true, 'task completion must terminate the episode');
      assert.equal(taskResult.taskCompleted, true, 'task completion flag must be set');
      assert.equal(taskResult.trigger, 'task-completion', 'task completion trigger must be recorded');
      assert.equal(taskResult.stepsExecuted, 0, 'task completion itself must not add a step');
      assert.equal(taskResult.agentBound, true, 'task termination status must show the bound agent');
      assert.equal(taskResult.cancelRequested, true, 'task completion must request host agent cancellation');
      if (taskSpy.instaled) {
        assert.ok(taskSpy.calls >= 1, 'task completion must call the host agent cancel method');
      }
      const afterTaskStep = await callReportTool(
        ctx,
        assert,
        toolName,
        { sessionId: taskId, event: 'step', stepDelta: 1 },
        taskCreated.agent,
        false
      );
      assert.equal(afterTaskStep.terminated, true, 'terminated episode must stay terminated');
      assert.equal(afterTaskStep.stepsExecuted, 0, 'later steps must not execute after termination');
      assert.equal(afterTaskStep.trigger, 'task-completion', 'original termination trigger must remain recorded');
      checkFollowupBlocked(taskCreated.agent, assert, 'task-completed episode');

      const budgetId = sessionIdOf('etc-budget');
      const budCreated = await ctx.agents.create({ sessionId: budgetId });
      createdAgents.push(budCreated);
      assert.ok(budCreated?.agent, 'budget host agent must be created');
      const budSpy = installCancelSpy(budCreated.agent);
      if (cfg.hasMaxInteractions === true) {
        const limit = cfg.maxInteractions;
        const first = await callReportTool(
          ctx,
          assert,
          toolName,
          { sessionId: budgetId, event: 'step' },
          budCreated.agent,
          false
        );
        if (limit === 1) {
          assert.equal(first.terminated, true, 'one omitted-default step must terminate at maxInteractions 1');
          assert.equal(first.stepsExecuted, 1, 'omitted stepDelta must count one step');
          assert.equal(first.trigger, 'interaction-budget', 'budget trigger must be interaction-budget');
          assert.equal(first.cancelRequested, true, 'budget termination must request host agent cancellation');
          if (budSpy.instaled) {
            assert.ok(budSpy.calls >= 1, 'budget termination must call the host agent cancel method');
          }
        } else {
          assert.equal(first.terminated, false, 'first step below maxInteractions must not terminate');
          assert.equal(first.stepsExecuted, 1, 'omitted stepDelta must count one step');
          assert.equal(first.trigger, null, 'below-budget episode must not record a trigger');
          assert.equal(first.cancelRequested, false, 'below-budget episode must not request cancellation');
          if (budSpy.instaled) {
            assert.equal(budSpy.calls, 0, 'below-budget episode must not call cancel');
          }
          const reached = await callReportTool(
            ctx,
            assert,
            toolName,
            { sessionId: budgetId, event: 'step', stepDelta: limit - 1 },
            budCreated.agent,
            false
          );
          assert.equal(reached.terminated, true, 'reaching configured maxInteractions must terminate');
          assert.equal(reached.stepsExecuted, limit, 'steps must accumulate to the configured limit');
          assert.equal(reached.trigger, 'interaction-budget', 'budget trigger must be interaction-budget');
          assert.equal(reached.cancelRequested, true, 'budget termination must request host agent cancellation');
          if (budSpy.instaled) {
            assert.ok(budSpy.calls >= 1, 'budget termination must call the host agent cancel method');
          }
        }
        const afterBudget = await callReportTool(
          ctx,
          assert,
          toolName,
          { sessionId: budgetId, event: 'step', stepDelta: 5 },
          budCreated.agent,
          false
        );
        assert.equal(afterBudget.terminated, true, 'budget-terminated episode must stay terminated');
        assert.equal(afterBudget.stepsExecuted, limit, 'steps after budget termination must not execute');
        assert.equal(afterBudget.trigger, 'interaction-budget', 'budget trigger must remain recorded');
        checkFollowupBlocked(budCreated.agent, assert, 'budget-terminated episode');
        const resetStatus = service.reset(budgetId);
        assert.equal(resetStatus.terminated, false, 'reset must open a new unterminated episode');
        assert.equal(resetStatus.taskCompleted, false, 'reset must clear task completion');
        assert.equal(resetStatus.stepsExecuted, 0, 'reset must clear executed steps');
        assert.equal(resetStatus.trigger, null, 'reset must clear the trigger');
        assert.equal(resetStatus.cancelRequested, false, 'reset must clear cancellation state');
        const afterReset = await callReportTool(
          ctx,
          assert,
          toolName,
          { sessionId: budgetId, event: 'step' },
          budCreated.agent,
          false
        );
        assert.equal(afterReset.stepsExecuted, 1, 'new episode must count steps from zero after reset');
        if (limit === 1) {
          assert.equal(afterReset.terminated, true, 'new episode must terminate again when one step reaches limit 1');
        } else {
          assert.equal(afterReset.terminated, false, 'new episode below budget must not terminate after reset');
        }
      } else {
        const one = await callReportTool(
          ctx,
          assert,
          toolName,
          { sessionId: budgetId, event: 'step' },
          budCreated.agent,
          false
        );
        assert.equal(one.terminated, false, 'without maxInteractions a step must not terminate');
        assert.equal(one.stepsExecuted, 1, 'omitted stepDelta must count one step without a budget');
        assert.equal(one.trigger, null, 'no-budget episode must not record a trigger');
        assert.equal(one.cancelRequested, false, 'no-budget episode must not request cancellation');
        if (budSpy.instaled) {
          assert.equal(budSpy.calls, 0, 'no-budget episode must not call cancel');
        }
        const many = await callReportTool(
          ctx,
          assert,
          toolName,
          { sessionId: budgetId, event: 'step', stepDelta: 999999 },
          budCreated.agent,
          false
        );
        assert.equal(many.terminated, false, 'without configured maxInteractions no implicit default may terminate');
        assert.equal(many.stepsExecuted, 1000000, 'steps must accumulate without a budget');
        assert.equal(many.hasMaxInteractions, false, 'missing budget must be reported in status');
        assert.equal(many.missingConfig, 'maxInteractions', 'missing config name must remain maxInteractions');
        assert.equal(many.cancelRequested, false, 'untrigered large step count must not request cancellation');
        if (budSpy.instaled) {
          assert.equal(budSpy.calls, 0, 'untrigered large step count must not call cancel');
        }
        const resetStatus = service.reset(budgetId);
        assert.equal(resetStatus.terminated, false, 'reset must leave the no-budget episode unterminated');
        assert.equal(resetStatus.stepsExecuted, 0, 'reset must clear the no-budget step count');
      }

      const isoId = sessionIdOf('etc-iso');
      const isoCreated = await ctx.agents.create({ sessionId: isoId });
      createdAgents.push(isoCreated);
      assert.ok(isoCreated?.agent, 'isolation host agent must be created');
      const isoSpy = installCancelSpy(isoCreated.agent);
      const isoBefore = service.status(isoId);
      assert.equal(isoBefore.terminated, false, 'separate session must remain un-terminated while another is terminated');
      assert.equal(isoBefore.cancelRequested, false, 'separate session must not inherit cancellation');
      if (cfg.hasMaxInteractions !== true || cfg.maxInteractions > 1) {
        const isoOne = await callReportTool(
          ctx,
          assert,
          toolName,
          { sessionId: isoId, event: 'step' },
          isoCreated.agent,
          false
        );
        assert.equal(isoOne.terminated, false, 'unfinished task under budget must not terminate');
        assert.equal(isoOne.stepsExecuted, 1, 'isolation episode must count its own step');
        assert.equal(isoOne.trigger, null, 'unfinished isolation episode must have no trigger');
        assert.equal(isoOne.cancelRequested, false, 'untrigered isolation episode must not request cancellation');
        if (isoSpy.instaled) {
          assert.equal(isoSpy.calls, 0, 'untrigered isolation episode must not call cancel');
        }
        const isoReset = service.reset(isoId);
        assert.equal(isoReset.terminated, false, 'isolation reset must remain unterminated');
        assert.equal(isoReset.stepsExecuted, 0, 'isolation reset must clear steps');
      }

      const removed = service.remove(taskId);
      assert.equal(removed.sessionId, taskId, 'remove must return the removed sessionId');
      assert.equal(removed.removed, true, 'remove must report removal');
      const removedStatus = service.status(taskId);
      assert.equal(removedStatus.terminated, false, 'remove must clear terminated state');
      assert.equal(removedStatus.stepsExecuted, 0, 'remove must clear step count');
      assert.equal(removedStatus.agentBound, false, 'remove must clear the agent binding');
    } finally {
      for (const created of createdAgents) {
        try {
          if (created && typeof created.dispose === 'function') {
            await created.dispose();
          } else if (created?.agent && typeof created.agent.dispose === 'function') {
            await created.agent.dispose();
          }
        } catch (error) {}
      }
      for (const id of sessions) {
        try {
          if (service && typeof service.remove === 'function') {
            service.remove(id);
          }
        } catch (error) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const service = ctx.reflect.get('episodeTerminationControl');
    assert.ok(
      service &&
        typeof service.status === 'function' &&
        typeof service.config === 'function' &&
        typeof service.remove === 'function',
      'episodeTerminationControl service must be available'
    );
    const toolName = 'episodeTerminationControl_report';
    const cfg = service.config();
    assert.ok(cfg && typeof cfg === 'object', 'service config must be an object');
    if (cfg.hasMaxInteractions === true) {
      assert.ok(Number.isInteger(cfg.maxInteractions) && cfg.maxInteractions > 0, 'configured maxInteractions must be a positive integer');
    } else {
      assert.equal(cfg.missingConfig, 'maxInteractions', 'missing config must report maxInteractions');
    }
    const positiveId = 'etc-int-pos-' + globalThis.crypto.randomUUID();
    const sessions = [positiveId];
    const createdAgents = [];
    let realAgentId = null;
    let realAfterStatus = null;
    try {
      const positiveCreated = await ctx.agents.create({ sessionId: positiveId });
      createdAgents.push(positiveCreated);
      assert.ok(positiveCreated?.agent, 'integration positive host agent must be created');
      const positiveSpy = installCancelSpy(positiveCreated.agent);
      const beforeStatus = service.status(positiveId);
      assert.equal(beforeStatus.agentBound, true, 'plugin must bind the prepared integration agent');
      assert.equal(beforeStatus.terminated, false, 'fresh integration episode must not be terminated');
      assert.equal(beforeStatus.cancelRequested, false, 'fresh integration episode must not request cancellation');
      const responses = [
        { tool: toolName, arguments: { sessionId: positiveId, event: 'task-completed' } },
        'integration check completed normally',
      ];
      const result = await runTask({
        prompt: 'Use the episode termination control report tool with task-completed for the prepared episode, then confirm completion in plain text.',
        responses,
        before(agent) {
          if (agent && typeof agent.id === 'string' && agent.id.length > 0) {
            realAgentId = agent.id;
          }
        },
        after(agent, taskResult) {
          if (realAgentId === null && agent && typeof agent.id === 'string' && agent.id.length > 0) {
            realAgentId = agent.id;
          }
          if (realAgentId !== null) {
            realAfterStatus = service.status(realAgentId);
          }
        },
      });
      assert.ok(result && Array.isArray(result.events), 'runTask must return an events array');
      assert.ok(result.requests && Array.isArray(result.requests), 'runTask must return a requests array');
      assert.ok(result.requests.length >= 2, 'runTask must execute the tool response and the completion response');
      const toolCalls = result.events.filter((event) =>
        event.type === 'tool/call' && event.data?.name === toolName
      );
      assert.ok(toolCalls.length >= 1, 'real turn must contain the report tool call');
      const positivePayload = decodeToolCallResult(result.events, assert, toolCalls[0]);
      assert.equal(positivePayload.terminated, true, 'task completion tool call must terminate the bound episode');
      assert.equal(positivePayload.taskCompleted, true, 'task completion tool call must set taskCompleted');
      assert.equal(positivePayload.trigger, 'task-completion', 'task completion tool call must record the trigger');
      assert.equal(positivePayload.stepsExecuted, 0, 'task completion tool call must not add a step');
      assert.equal(positivePayload.agentBound, true, 'terminated integration episode must have its agent bound');
      assert.equal(positivePayload.cancelRequested, true, 'terminated integration episode must request cancellation');
      if (positiveSpy.instaled) {
        assert.ok(positiveSpy.calls >= 1, 'integration termination must call the prepared host agent cancel method');
      }
      checkFollowupBlocked(positiveCreated.agent, assert, 'integration episode');
      const positiveStatus = service.status(positiveId);
      assert.equal(positiveStatus.terminated, true, 'service must retain the terminated integration episode after runTask');
      assert.equal(positiveStatus.trigger, 'task-completion', 'service must retain the integration termination trigger');
      assert.ok(
        realAgentId !== null && typeof realAgentId === 'string' && realAgentId.length > 0,
        'runTask before/after hooks must expose the real agent id'
      );
      assert.ok(realAfterStatus, 'runTask after hook must capture the real agent status');
      assert.equal(realAfterStatus.agentBound, true, 'plugin must bind the real runTask agent on agent/created');
      assert.ok(realAfterStatus.stepsExecuted >= 1, 'plugin must count real step/end events during the runTask turn');
      const realLimit =
        cfg.hasMaxInteractions === true && Number.isInteger(cfg.maxInteractions)
          ? cfg.maxInteractions
          : null;
      const realBudgetReached = realLimit !== null && realAfterStatus.stepsExecuted >= realLimit;
      if (realBudgetReached) {
        assert.equal(realAfterStatus.terminated, true, 'real episode must terminate when real steps reach the configured budget');
        assert.equal(realAfterStatus.trigger, 'interaction-budget', 'real budget termination trigger must be interaction-budget');
      } else {
        assert.equal(realAfterStatus.terminated, false, 'real episode must not terminate without task completion or reaching budget');
        assert.equal(realAfterStatus.cancelRequested, false, 'untrigered real episode must not cancel its agent');
        assert.equal(realAfterStatus.trigger, null, 'untrigered real episode must not record a trigger');
      }
    } finally {
      for (const created of createdAgents) {
        try {
          if (created && typeof created.dispose === 'function') {
            await created.dispose();
          } else if (created?.agent && typeof created.agent.dispose === 'function') {
            await created.agent.dispose();
          }
        } catch (error) {}
      }
      for (const id of sessions) {
        try {
          if (service && typeof service.remove === 'function') {
            service.remove(id);
          }
        } catch (error) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function contentToText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item && typeof item.content === 'string') {
        parts.push(item.content);
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content.text === 'string') {
    return content.text;
  }
  if (content && typeof content.content === 'string') {
    return content.content;
  }
  return '';
}

function messageText(message) {
  if (typeof message === 'string') {
    return message;
  }
  if (message === null || typeof message !== 'object') {
    return '';
  }
  const contentText = contentToText(message.content);
  if (contentText.length > 0) {
    return contentText;
  }
  if (typeof message.text === 'string') {
    return message.text;
  }
  return '';
}

function containsTextInMessages(messages, targetText) {
  if (!Array.isArray(messages)) {
    return false;
  }
  for (const message of messages) {
    if (messageText(message).includes(targetText)) {
      return true;
    }
  }
  return false;
}

function resolveAgentSessionId(agent) {
  return typeof agent?.id === 'string' && agent.id.length>0 ? agent.id : null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('tenIterationStopExport');
  assert.ok(service !== null && service !== undefined && typeof service === 'object', 'tenIterationStopExport service must be provided');
  assert.equal(typeof service.completeIteration, 'function', 'completeIteration');
  assert.equal(typeof service.stagePlan, 'function', 'stagePlan');
  assert.equal(typeof service.requestNextRound, 'function', 'requestNextRound');
  assert.equal(typeof service.getState, 'function', 'getState');
  assert.equal(typeof service.getExportedPlan, 'function', 'getExportedPlan');
  assert.equal(typeof service.clearSession, 'function', 'clearSession');

  const suffix = globalThis.crypto.randomUUID();
  const mainSession = 'tise-accept-main-' + suffix;
  const fallbackSession = 'tise-accept-fallback-' + suffix;
  const missingSession = 'tise-accept-missing-' + suffix;
  const otherSession = 'tise-accept-other-' + suffix;

  try {
    const unknownState = service.getState({ sessionId: mainSession });
    assert.equal(unknownState.ok, false);
    assert.equal(unknownState.error, 'unknown-session');

    const noSession = service.completeIteration({});
    assert.equal(noSession.ok, false);
    assert.equal(noSession.error, 'missing-session-id');

    // The paper states that SAGE runs exactly ten autonomous optimization iterations.
    for (let i = 1; i <= 9; i += 1) {
      const plan = { planId: mainSession + '-plan-' + i, iteration: i };
      const result = service.completeIteration({ sessionId: mainSession, plan });
      assert.equal(result.ok, true);
      assert.equal(result.completedIterations, i);
      assert.equal(result.status, 'active');
      assert.equal(result.terminated, false);
      assert.equal(result.allowNextRound, true);
      assert.equal(result.exportedPlan, null);
      assert.equal(result.exportStatus, 'not-ready');
    }

    // Below the tenth iteration the host-provided prompt must be the only enqueued text.
    const agentCalls = [];
    const syntheticAgent = {
      followup(message) {
        agentCalls.push(message);
      },
    };

    const missingAgent = service.requestNextRound({ sessionId: mainSession, prompt: 'missing-agent prompt ' + suffix });
    assert.equal(missingAgent.ok, false);
    assert.equal(missingAgent.error, 'missing-agent');
    assert.equal(missingAgent.startedRound, false);
    assert.equal(agentCalls.length, 0);

    const missingPrompt = service.requestNextRound({ sessionId: mainSession, agent: syntheticAgent });
    assert.equal(missingPrompt.ok, false);
    assert.equal(missingPrompt.error, 'missing-prompt');
    assert.equal(missingPrompt.startedRound, false);
    assert.equal(agentCalls.length, 0);

    const allowedPrompt = 'synthetic next-round prompt ' + suffix;
    const allowed = service.requestNextRound({ sessionId: mainSession, agent: syntheticAgent, prompt: allowedPrompt });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.startedRound, true);
    assert.equal(allowed.terminated, false);
    assert.equal(allowed.completedIterations, 9);
    assert.equal(allowed.status, 'active');
    assert.equal(agentCalls.length, 1);
    const queuedMessage = agentCalls[0];
    assert.equal(typeof queuedMessage.id, 'string');
    assert.ok(queuedMessage.id.length > 0);
    assert.equal(queuedMessage.role, 'user');
    assert.equal(Array.isArray(queuedMessage.content), true);
    assert.equal(queuedMessage.content[0].text, allowedPrompt);

    const invalidStage = service.stagePlan({ sessionId: mainSession, plan: [] });
    assert.equal(invalidStage.ok, false);
    assert.equal(invalidStage.error, 'invalid-plan');

    const tenthPlan = { planId: mainSession + '-plan-10', iteration: 10 };
    const staged = service.stagePlan({ sessionId: mainSession, plan: tenthPlan });
    assert.equal(staged.ok, true);
    assert.equal(staged.pending, true);
    assert.equal(staged.completedIterations, 9);
    assert.equal(staged.status, 'active');

    const beforeTenth = service.getState({ sessionId: mainSession });
    assert.equal(beforeTenth.ok, true);
    assert.equal(beforeTenth.completedIterations, 9);
    assert.equal(beforeTenth.status, 'active');
    assert.equal(beforeTenth.exportedPlan, null);
    assert.equal(beforeTenth.exportStatus, 'not-ready');

    const tenth = service.completeIteration({ sessionId: mainSession });
    assert.equal(tenth.ok, true);
    assert.equal(tenth.completedIterations, 10);
    assert.equal(tenth.status, 'stopped');
    assert.equal(tenth.stopReason, 'iteration-limit');
    assert.equal(tenth.terminated, true);
    assert.equal(tenth.allowNextRound, false);
    assert.equal(tenth.exportStatus, 'ready');
    assert.deepEqual(tenth.exportedPlan, tenthPlan);

    const exported = service.getExportedPlan({ sessionId: mainSession });
    assert.equal(exported.ok, true);
    assert.equal(exported.terminated, true);
    assert.equal(exported.completedIterations, 10);
    assert.equal(exported.exportStatus, 'ready');
    assert.deepEqual(exported.exportedPlan, tenthPlan);

    // After the tenth completion, an eleventh round must not be dispatched and the export must stay frozen.
    const eleventhPlan = { planId: mainSession + '-plan-11', iteration: 11 };
    const afterStopComplete = service.completeIteration({ sessionId: mainSession, plan: eleventhPlan });
    assert.equal(afterStopComplete.ok, true);
    assert.equal(afterStopComplete.completedIterations, 10);
    assert.equal(afterStopComplete.status, 'stopped');
    assert.deepEqual(afterStopComplete.exportedPlan, tenthPlan);

    const afterStopStage = service.stagePlan({ sessionId: mainSession, plan: eleventhPlan });
    assert.equal(afterStopStage.ok, false);
    assert.equal(afterStopStage.error, 'session-stopped');
    assert.deepEqual(afterStopStage.exportedPlan, tenthPlan);

    const blockedCalls = [];
    const blockedAgent = {
      followup(message) {
        blockedCalls.push(message);
      },
    };
    const blocked = service.requestNextRound({ sessionId: mainSession, agent: blockedAgent, prompt: 'blocked eleventh prompt ' + suffix });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.startedRound, false);
    assert.equal(blocked.terminated, true);
    assert.equal(blocked.reason, 'iteration-limit');
    assert.equal(blockedCalls.length, 0);
    assert.deepEqual(blocked.exportedPlan, tenthPlan);

    // If no tenth-iteration plan is provided, the latest earlier host-provided plan is exported.
    let earlierPlan = null;
    for (let i = 1; i <= 9; i += 1) {
      earlierPlan = { planId: fallbackSession + '-plan-' + i, iteration: i };
      const result = service.completeIteration({ sessionId: fallbackSession, plan: earlierPlan });
      assert.equal(result.ok, true);
    }
    const fallbackTenth = service.completeIteration({ sessionId: fallbackSession });
    assert.equal(fallbackTenth.ok, true);
    assert.equal(fallbackTenth.completedIterations, 10);
    assert.equal(fallbackTenth.status, 'stopped');
    assert.equal(fallbackTenth.exportStatus, 'ready');
    assert.deepEqual(fallbackTenth.exportedPlan, earlierPlan);

    // With no plan ever supplied, stopping must not invent a plan.
    for (let i = 1; i <= 10; i += 1) {
      const result = service.completeIteration({ sessionId: missingSession });
      assert.equal(result.ok, true);
    }
    const missingState = service.getState({ sessionId: missingSession });
    assert.equal(missingState.ok, true);
    assert.equal(missingState.completedIterations, 10);
    assert.equal(missingState.status, 'stopped');
    assert.equal(missingState.stopReason, 'iteration-limit');
    assert.equal(missingState.exportStatus, 'missing-plan');
    assert.equal(missingState.exportedPlan, null);
    const missingExport = service.getExportedPlan({ sessionId: missingSession });
    assert.equal(missingExport.ok, false);
    assert.equal(missingExport.error, 'missing-plan');
    assert.equal(missingExport.exportedPlan, null);

    const missingBlockedCalls = [];
    const missingBlocked = service.requestNextRound({ sessionId: missingSession, agent: { followup(message) { missingBlockedCalls.push(message); } }, prompt: 'blocked missing-plan prompt ' + suffix });
    assert.equal(missingBlocked.startedRound, false);
    assert.equal(missingBlockedCalls.length, 0);

    // Session isolation: another session stays active below the limit and exports its own final plan.
    for (let i = 1; i <= 9; i += 1) {
      const result = service.completeIteration({ sessionId: otherSession, plan: { planId: otherSession + '-plan-' + i, iteration: i } });
      assert.equal(result.ok, true);
    }
    const otherState = service.getState({ sessionId: otherSession });
    assert.equal(otherState.ok, true);
    assert.equal(otherState.completedIterations, 9);
    assert.equal(otherState.status, 'active');
    assert.equal(otherState.exportedPlan, null);
    assert.equal(otherState.exportStatus, 'not-ready');
    assert.equal(otherState.allowNextRound, true);

    const otherTenthPlan = { planId: otherSession + '-plan-10', iteration: 10 };
    const otherDone = service.completeIteration({ sessionId: otherSession, plan: otherTenthPlan });
    assert.equal(otherDone.ok, true);
    assert.equal(otherDone.status, 'stopped');
    assert.equal(otherDone.exportStatus, 'ready');
    assert.deepEqual(otherDone.exportedPlan, otherTenthPlan);
    const mainStill = service.getExportedPlan({ sessionId: mainSession });
    assert.deepEqual(mainStill.exportedPlan, tenthPlan);

    const cleared = service.clearSession({ sessionId: fallbackSession });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);
    const afterClear = service.getState({ sessionId: fallbackSession });
    assert.equal(afterClear.ok, false);
    assert.equal(afterClear.error, 'unknown-session');
  } finally {
    if (service && typeof service.clearSession === 'function') {
      service.clearSession({ sessionId: mainSession });
      service.clearSession({ sessionId: fallbackSession });
      service.clearSession({ sessionId: missingSession });
      service.clearSession({ sessionId: otherSession });
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('tenIterationStopExport');
  assert.ok(service !== null && service !== undefined && typeof service === 'object', 'tenIterationStopExport service must be provided');
  assert.equal(typeof service.completeIteration, 'function', 'completeIteration');
  assert.equal(typeof service.requestNextRound, 'function', 'requestNextRound');
  assert.equal(typeof service.getState, 'function', 'getState');
  assert.equal(typeof service.getExportedPlan, 'function', 'getExportedPlan');

  const suffix = globalThis.crypto.randomUUID();
  const belowSessionId = 'tise-integration-below-' + suffix;
  const tenthPlan = { planId: 'tise-integration-plan-10-' + suffix, iteration: 10 };
  const initialPrompt = 'integration initial task ' + suffix;
  const injectedPrompt = 'integration injected next-round prompt ' + suffix;
  const blockedPrompt = 'integration blocked eleventh prompt ' + suffix;
  const followupCalls = [];
  let eventSessionId = null;
  let originalFollowup = null;

  try {
    const result = await runTask({
      prompt: initialPrompt,
      responses: ['integration acknowledgement ' + suffix,'integration acknowledgement ' + suffix],
      before(agent) {
        eventSessionId = resolveAgentSessionId(agent);
        assert.ok(typeof eventSessionId === 'string' && eventSessionId.length > 0, 'agent session id must be resolvable');

        for (let i = 1; i <= 9; i += 1) {
          const completed = service.completeIteration({ sessionId: eventSessionId, plan: { planId: eventSessionId + '-plan-' + i, iteration: i } });
          assert.equal(completed.ok, true);
          assert.equal(completed.completedIterations, i);
          assert.equal(completed.status, 'active');
          assert.equal(completed.exportedPlan, null);
        }
        const staged = service.stagePlan({ sessionId: eventSessionId, plan: tenthPlan });
        assert.equal(staged.ok, true);
        assert.equal(staged.pending, true);

        for (let i = 1; i <= 9; i += 1) {
          const belowCompleted = service.completeIteration({ sessionId: belowSessionId, plan: { planId: belowSessionId + '-plan-' + i, iteration: i } });
          assert.equal(belowCompleted.ok, true);
        }
        const belowBefore = service.getState({ sessionId: belowSessionId });
        assert.equal(belowBefore.ok, true);
        assert.equal(belowBefore.completedIterations, 9);
        assert.equal(belowBefore.status, 'active');
        assert.equal(belowBefore.exportedPlan, null);

        originalFollowup = agent.followup;
        assert.equal(typeof originalFollowup, 'function', 'agent.followup must be callable');
        agent.followup = function (...args) {
          followupCalls.push(args[0]);
          return originalFollowup.apply(agent, args);
        };

        const dispatch = service.requestNextRound({ sessionId: eventSessionId, agent, prompt: injectedPrompt });
        assert.equal(dispatch.ok, true);
        assert.equal(dispatch.startedRound, true);
        assert.equal(dispatch.terminated, false);
        assert.equal(dispatch.completedIterations, 9);
        assert.equal(followupCalls.length, 1);
        assert.equal(messageText(followupCalls[0]), injectedPrompt);
      },
      after(agent, taskResult) {
        assert.ok(taskResult !== null && taskResult !== undefined && typeof taskResult === 'object', 'runTask result must be present');
        assert.ok(Array.isArray(taskResult.requests), 'runTask requests must be an array');
        assert.ok(taskResult.requests.length >= 1, 'real agent turn must issue at least one request');
        assert.ok(followupCalls.length >= 2, 'host initial and plugin followups must be recorded');

        const initialCall = followupCalls.find((message) => message && message.id === taskResult.initialMessageId);
        assert.ok(initialCall !== null && initialCall !== undefined, 'host initial followup must be identified by initialMessageId');
        const pluginCalls = followupCalls.filter((message) => message && message.id !== taskResult.initialMessageId);
        assert.equal(pluginCalls.length, 1, 'exactly one plugin next-round followup must be dispatched');
        assert.equal(pluginCalls[0].role, 'user');
        assert.equal(messageText(pluginCalls[0]), injectedPrompt);
        assert.equal(containsTextInMessages(taskResult.requests[0].messages, injectedPrompt), true, 'injected prompt must appear in the real request');
        assert.equal(taskResult.requests.some(req=>req.messages.some(m=>m.id===taskResult.initialMessageId) && containsTextInMessages(req.messages, initialPrompt)), true, 'host initial prompt must appear in the real request');

        // A real turn/end for the dispatched session must complete iteration ten, stop, and export.
        const afterTurn = service.getState({ sessionId: eventSessionId });
        assert.equal(afterTurn.ok, true);
        assert.equal(afterTurn.completedIterations, 10, 'turn/end must complete the tenth iteration');
        assert.equal(afterTurn.status, 'stopped');
        assert.equal(afterTurn.stopReason, 'iteration-limit');
        assert.equal(afterTurn.exportStatus, 'ready');
        assert.deepEqual(afterTurn.exportedPlan, tenthPlan);

        const exported = service.getExportedPlan({ sessionId: eventSessionId });
        assert.equal(exported.ok, true);
        assert.equal(exported.terminated, true);
        assert.deepEqual(exported.exportedPlan, tenthPlan);

        const callsBeforeBlocked = followupCalls.length;
        const blocked = service.requestNextRound({ sessionId: eventSessionId, agent, prompt: blockedPrompt });
        assert.equal(blocked.ok, true);
        assert.equal(blocked.startedRound, false);
        assert.equal(blocked.terminated, true);
        assert.equal(blocked.reason, 'iteration-limit');
        assert.equal(followupCalls.length, callsBeforeBlocked, 'stopped session must not enqueue the eleventh prompt');
        assert.equal(followupCalls.some((message) => messageText(message) === blockedPrompt), false);

        const belowAfter = service.getState({ sessionId: belowSessionId });
        assert.equal(belowAfter.ok, true);
        assert.equal(belowAfter.completedIterations, 9);
        assert.equal(belowAfter.status, 'active');
        assert.equal(belowAfter.exportedPlan, null);
        assert.equal(belowAfter.exportStatus, 'not-ready');
        const belowExport = service.getExportedPlan({ sessionId: belowSessionId });
        assert.equal(belowExport.ok, false);
        assert.equal(belowExport.error, 'not-ready');

        if (typeof originalFollowup === 'function' && agent && typeof agent === 'object') {
          agent.followup = originalFollowup;
        }
      },
    });
    assert.ok(result !== null && result !== undefined && typeof result === 'object', 'runTask must return a result');
  } finally {
    if (service && typeof service.clearSession === 'function') {
      if (typeof eventSessionId === 'string' && eventSessionId.length > 0) {
        service.clearSession({ sessionId: eventSessionId });
      }
      service.clearSession({ sessionId: belowSessionId });
    }
  }
  const rounds = Array.from({length:11}, (_,i) => 'Review neutral item ' + (i+1) + ' ' + suffix);
  const receipt = 'Return an independent receipt ' + suffix;
  const replies = Array.from({length:11}, (_,i) => 'Acknowledged item ' + (i+1));
  const receiptReply = 'Receipt acknowledged';
  let activeSession;
  try {
    const active = await runTask({
      prompt: receipt, responses: [...replies.slice(0,10),receiptReply],
      async before(agent) {
        activeSession = agent.id;
        for (let i=0; i<10; i++) {
          const plan = {planId: 'round-' + (i + 1) + '-' + suffix,iteration:i+1};
          const record = service.stagePlan({sessionId:activeSession, plan});
          assert.equal(record.ok,true);
          assert.equal(record.completedIterations,i);
                const start=service.requestNextRound({sessionId:activeSession,agent,prompt:rounds[i]});
          assert.equal(start.startedRound,true);
          await agent.whenIdle();
          const state=service.getState({sessionId:activeSession});
          assert.equal(state.completedIterations,i+1);
          if(i<9){
            assert.equal(state.status,'active');
            assert.equal(state.exportedPlan,null);
          } else {
            assert.equal(state.status,'stopped');
            assert.equal(state.stopReason,'iteration-limit');
            assert.deepEqual(state.exportedPlan,plan);
            assert.deepEqual(service.getExportedPlan({sessionId:activeSession}).exportedPlan,plan);
          }
        }
        const rejected=service.requestNextRound({sessionId:activeSession,agent,prompt:rounds[10]});
            assert.equal(rejected.startedRound,false);
        assert.equal(rejected.terminated,true);
        assert.equal(rejected.reason,'iteration-limit');
      }
    });
    assert.equal(active.requests.length,11);
    assert.equal(active.events.filter(e=>e.type==='turn/end' && e.data.reason.kind==='completed').length,11);
    assert.equal(active.requests.some(req=>containsTextInMessages(req.messages,rounds[10])),false);
    assert.equal(containsTextInMessages(active.requests[10].messages,receipt),true);
    const unloaded = await runBaselineTask({
      prompt: rounds[0], additionalPrompts: [...rounds.slice(1),receipt], responses: [...replies,receiptReply]
    });
    assert.equal(unloaded.requests.length,12);
    assert.equal(unloaded.submittedMessageIds.length,12);
      assert.equal(unloaded.events.filter(e=>e.type==='turn/end' && e.data.reason.kind==='completed').length,12);
    for(let i=0; i<10; i++){
      assert.equal(containsTextInMessages(active.requests[i].messages,rounds[i]),true);
      assert.equal(containsTextInMessages(unloaded.requests[i].messages,rounds[i]),true);
    }
    assert.equal(containsTextInMessages(unloaded.requests[10].messages,rounds[10]),true);
    assert.equal(containsTextInMessages(unloaded.requests[11].messages,receipt),true);
  } finally {
    if(activeSession) service.clearSession({sessionId:activeSession});
  }
}

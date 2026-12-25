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

function valueContainsString(value, text, seen) {
  if (typeof value === 'string') return value.includes(text);
  if (value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (valueContainsString(item, text, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    if (valueContainsString(value[key], text, seen)) return true;
  }
  return false;
}

function countRoleMessagesContaining(value, role, text) {
  let count = 0;
  const seen = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node) || count > 5) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node.role === role) {
      if (valueContainsString(node, text, new Set())) {
        count += 1;
      }
      return;
    }
    for (const key of Object.keys(node)) walk(node[key]);
  };
  walk(value);
  return count;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const defs = ctx.tools.definitions();
    const def = defs.find((d) => d && d.name === 'wrongToolReselectReport');
    assert.ok(def, 'wrongToolReselectReport tool is not registered');
    assert.ok(def.parameters && Array.isArray(def.parameters.required), 'tool parameters.required missing');
    assert.deepEqual([...def.parameters.required].sort(), ['feedback', 'sessionId', 'wrongToolSelection']);

    const sessionId = 'wrong-tool-reselect-runtime-' + globalThis.crypto.randomUUID();
    let created = null;
    let originalFollowup = null;
    try {
      created = await ctx.agents.create({ sessionId });
      assert.ok(created && created.agent, 'agent creation failed');
      const agent = created.agent;
      const agentId = agent.id;
      assert.equal(typeof agentId, 'string', 'agent id must be a string');
      assert.ok(agentId.length > 0, 'agent id missing');
      assert.equal(typeof agent.followup, 'function', 'agent.followup missing');

      originalFollowup = agent.followup;
      const sent = [];
      agent.followup = function (...args) {
        sent.push(args.slice());
        return undefined;
      };

      const runTool = async (args) => {
        const callId = globalThis.crypto.randomUUID();
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: callId,
            name: 'wrongToolReselectReport',
            arguments: JSON.stringify(args)
          }],
          signal: new AbortController().signal,
          agent
        });
        const hit = (batch?.results ?? []).find((r) => r.callId === callId);
        assert.ok(hit, 'tool call result missing for ' + callId);
        return hit.result;
      };

      const notWrong = await runTool({ sessionId: agentId, wrongToolSelection: false, feedback: 'unused feedback' });
      assert.equal(notWrong.isError, false, notWrong.error?.message);
      assert.equal(notWrong.value.triggered, false);
      assert.equal(notWrong.value.reason, 'not_wrong_tool_selection');
      assert.equal(sent.length, 0, 'no followup must be sent when the signal is not a wrong tool selection');

      const blankFeedback = await runTool({ sessionId: agentId, wrongToolSelection: true, feedback: '   ' });
      assert.equal(blankFeedback.isError, false, blankFeedback.error?.message);
      assert.equal(blankFeedback.value.triggered, false);
      assert.equal(blankFeedback.value.reason, 'missing_feedback');
      assert.equal(sent.length, 0, 'no followup must be sent when reflection feedback is empty');

      const missingAgent = await runTool({
        sessionId: 'no-such-session-' + globalThis.crypto.randomUUID(),
        wrongToolSelection: true,
        feedback: 'Synthetic reflection for unmatched session.'
      });
      assert.equal(missingAgent.isError, false, missingAgent.error?.message);
      assert.equal(missingAgent.value.triggered, false);
      assert.equal(missingAgent.value.reason, 'agent_unavailable');
      assert.equal(sent.length, 0, 'no followup must be sent for an unmatched session');

      const feedback = 'Synthetic abstract reflection #' + globalThis.crypto.randomUUID();
      const decisionId = 'decision-' + globalThis.crypto.randomUUID();
      const positive = await runTool({ sessionId: agentId, wrongToolSelection: true, feedback, decisionId });
      assert.equal(positive.isError, false, positive.error?.message);
      assert.equal(positive.value.triggered, true, JSON.stringify(positive.value));
      assert.equal(positive.value.sessionId, agentId);
      assert.equal(positive.value.decisionId, decisionId);
      assert.equal(typeof positive.value.requestId, 'string');

      assert.equal(sent.length, 1, 'plugin must append exactly one followup');
      assert.equal(sent[0].length, 1, 'followup invoked with a single payload argument');
      const followup = sent[0][0];
      assert.ok(followup && typeof followup === 'object', 'followup payload missing');
      assert.equal(followup.role, 'user');
      assert.equal(followup.source?.kind, 'user');
      assert.equal(followup.id, positive.value.requestId);
      assert.ok(Array.isArray(followup.content) && followup.content.length >= 1);
      assert.equal(followup.content[0]?.type, 'text');
      assert.ok(followup.content[0].text.includes(feedback), 'followup must carry the Reviewer reflection');
    } finally {
      if (created && created.agent && originalFollowup && created.agent.followup !== originalFollowup) {
        created.agent.followup = originalFollowup;
      }
      if (created && typeof created.dispose === 'function') {
        await created.dispose();
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role === 'orchestration') {
    assert.equal(typeof runTask, 'function', 'runTask helper missing');
    assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper missing');
    assert.equal(typeof ctx.on, 'function', 'host session event subscription missing');

    const feedback = 'Reviewer reflection for tool reselection: ' + globalThis.crypto.randomUUID();
    const reselectionToken = 'reselection-tool-observation-' + globalThis.crypto.randomUUID();
    const decisionId = 'decision-' + globalThis.crypto.randomUUID();
    const reportArgs = {
      sessionId: 'pending-' + globalThis.crypto.randomUUID(),
      wrongToolSelection: true,
      feedback,
      decisionId
    };
    let enabledAgentId = null;
    let enabledOriginalFollowup = null;
    const enabledSent = [];
    let enabledSnapshot = [];
    const enabledWatch = { sessionId: null, preTriggerCount: null };
    let offEnabledWatch = null;
    let enabled;
    try {
      offEnabledWatch = ctx.on('session/event', (session, event) => {
        if (!enabledWatch.sessionId || session?.id !== enabledWatch.sessionId) return;
        if (enabledWatch.preTriggerCount !== null) return;
        if (event?.type === 'tool/call' && event.data?.name === 'wrongToolReselectReport') {
          enabledWatch.preTriggerCount = enabledSent.length;
        }
      }, { global: true });
      enabled = await runTask({
        prompt: 'Act as the Reviewer and report the Decider wrong tool selection through wrongToolReselectReport.',
        responses: [
          { tool: 'wrongToolReselectReport', arguments: reportArgs },
          'FIRST-TURN-COMPLETE',
          { tool: '__med_probe__', arguments: { value: reselectionToken, fail: false } },
          'RESELECTION-TURN-COMPLETE'
        ],
        before: (agent) => {
          enabledAgentId = agent.id;
          reportArgs.sessionId = agent.id;
          enabledWatch.sessionId = agent.id;
          assert.equal(typeof agent.followup, 'function', 'agent.followup missing in before');
          const original = agent.followup;
          enabledOriginalFollowup = original;
          agent.followup = function (...args) {
            enabledSent.push(args.slice());
            return original.apply(this, args);
          };
        },
        after: (agent, _result) => {
          enabledSnapshot = enabledSent.slice();
          if (enabledOriginalFollowup && agent.followup !== enabledOriginalFollowup) {
            agent.followup = enabledOriginalFollowup;
          }
        }
      });
    } finally {
      if (typeof offEnabledWatch === 'function') offEnabledWatch();
    }

    assert.ok(typeof enabledAgentId === 'string' && enabledAgentId.length > 0, 'runTask must expose the real agent id in before');
    assert.ok(Array.isArray(enabled.requests), 'runTask requests missing');
    assert.ok(Array.isArray(enabled.events), 'runTask events missing');
    assert.equal(enabled.requests.length, 4, 'enabled run must issue initial, continuation, reselection and post-reselection requests');
    assert.equal(typeof enabledWatch.preTriggerCount, 'number', 'pre-trigger followup count was not observed');
    assert.ok(enabledWatch.preTriggerCount >= 1, 'host initial followup must precede the trigger');

    const enabledToolCalls = enabled.events.filter((e) => e.type === 'tool/call');
    const reportCalls = enabledToolCalls.filter((e) => e.data?.name === 'wrongToolReselectReport');
    assert.equal(reportCalls.length, 1, 'the incorrect selection report must be issued exactly once');
    const call = reportCalls[0];
    assert.ok(call && typeof call.data.callId === 'string', 'tool/call for wrongToolReselectReport missing');
    assert.equal(typeof call.data.arguments, 'string', 'tool/call arguments must be JSON text');
    const decodedArgs = JSON.parse(call.data.arguments);
    assert.equal(decodedArgs.sessionId, enabledAgentId, 'report sessionId must bind the actual runTask session');
    assert.equal(decodedArgs.wrongToolSelection, true);
    assert.equal(decodedArgs.feedback, feedback);
    assert.equal(decodedArgs.decisionId, decisionId);

    const resultEvent = enabled.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId);
    assert.ok(resultEvent?.data?.message, 'tool/result for the followup report missing');
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, 'wrongToolReselectReport tool reported an error');
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'tool result payload must be an object');
    assert.equal(payload.triggered, true, JSON.stringify(payload));
    assert.equal(payload.sessionId, enabledAgentId);
    assert.equal(payload.decisionId, decisionId);
    assert.equal(typeof payload.requestId, 'string');

    const initialId = enabled.initialMessageId;
    assert.equal(typeof initialId, 'string', 'initialMessageId missing');
    const initialEntries = enabledSnapshot.filter((entry) => entry[0] && entry[0].id === initialId);
    assert.equal(initialEntries.length, 1, 'host initial submission must be identified by initialMessageId');
    const initialIndex = enabledSnapshot.findIndex((entry) => entry[0] && entry[0].id === initialId);
    const preCount = enabledWatch.preTriggerCount;
    assert.ok(initialIndex >= 0 && initialIndex < preCount, 'host initial submission must precede the trigger');
    const newEntries = enabledSnapshot.slice(preCount);
    assert.equal(newEntries.length, 1, 'plugin must add exactly one followup after the trigger');
    const pluginEntry = newEntries[0];
    assert.equal(pluginEntry.length, 1, 'plugin followup must use a single payload argument');
    const followup = pluginEntry[0];
    assert.ok(followup && typeof followup === 'object', 'followup payload missing');
    assert.notEqual(followup.id, initialId);
    assert.equal(followup.id, payload.requestId);
    assert.equal(followup.role, 'user');
    assert.equal(followup.source?.kind, 'user');
    assert.ok(Array.isArray(followup.content) && followup.content.length >= 1);
    assert.equal(followup.content[0]?.type, 'text');
    assert.ok(followup.content[0].text.includes(feedback), 'followup must carry the Reviewer reflection');

    const enabledDelivered = countRoleMessagesContaining(enabled.requests, 'user', feedback);
    assert.ok(enabledDelivered >= 1, 'reviewer reflection must be delivered to the model as a user message');
    assert.ok(countRoleMessagesContaining(enabled.requests[2], 'user', feedback) >= 1, 'reselection request must carry the reviewer reflection');

    assert.equal(typeof enabled.probeTool, 'string', 'enabled probe tool name missing');
    const probeCalls = enabledToolCalls.filter((e) => e.data?.name === enabled.probeTool);
    assert.equal(probeCalls.length, 1, 'Decider must select the alternative tool exactly once after reflection');
    const probeCall = probeCalls[0];
    assert.equal(typeof probeCall.data.callId, 'string');
    assert.equal(typeof probeCall.data.arguments, 'string');
    const probeArgs = JSON.parse(probeCall.data.arguments);
    assert.equal(probeArgs.value, reselectionToken);
    assert.equal(probeArgs.fail, false);
    const reportResultIndex = enabled.events.indexOf(resultEvent);
    const newTurnIndex = enabled.events.findIndex((e, index) => index > reportResultIndex && e.type === 'turn/start');
    assert.ok(newTurnIndex > reportResultIndex, 'reflection followup must start a new agent turn after the report');
    const probeCallIndex = enabled.events.indexOf(probeCall);
    assert.ok(probeCallIndex > newTurnIndex, 'the reselected tool must be called inside the new agent turn');
    const probeResultEvent = enabled.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === probeCall.data.callId);
    assert.ok(probeResultEvent?.data?.message, 'reselected tool result missing');
    assert.notEqual(probeResultEvent.data.message.isError, true, 'reselected probe tool failed');
    const probeObservation = unwrap(probeResultEvent.data.message.content);
    assert.equal(probeObservation?.observation, reselectionToken, 'reselected tool did not execute with the new selection');

    const enabledEnd = enabled.events.filter((e) => e.type === 'turn/end').pop();
    assert.ok(enabledEnd, 'turn/end event missing');
    assert.equal(enabledEnd.data?.reason?.kind, 'completed', JSON.stringify(enabledEnd.data?.reason ?? null));

    const controlFeedback = 'Control reflection must not be delivered: ' + globalThis.crypto.randomUUID();
    const controlArgs = {
      sessionId: 'pending-control-' + globalThis.crypto.randomUUID(),
      wrongToolSelection: false,
      feedback: controlFeedback
    };
    let controlAgentId = null;
    let controlOriginalFollowup = null;
    const controlSent = [];
    let controlSnapshot = [];
    const controlWatch = { sessionId: null, preTriggerCount: null };
    let offControlWatch = null;
    let control;
    try {
      offControlWatch = ctx.on('session/event', (session, event) => {
        if (!controlWatch.sessionId || session?.id !== controlWatch.sessionId) return;
        if (controlWatch.preTriggerCount !== null) return;
        if (event?.type === 'tool/call' && event.data?.name === 'wrongToolReselectReport') {
          controlWatch.preTriggerCount = controlSent.length;
        }
      }, { global: true });
      control = await runTask({
        prompt: 'Report a Reviewer decision that is not a wrong tool selection.',
        responses: [
          { tool: 'wrongToolReselectReport', arguments: controlArgs },
          'CONTROL-COMPLETE'
        ],
        before: (agent) => {
          controlAgentId = agent.id;
          controlArgs.sessionId = agent.id;
          controlWatch.sessionId = agent.id;
          const original = agent.followup;
          controlOriginalFollowup = original;
          agent.followup = function (...args) {
            controlSent.push(args.slice());
            return original.apply(this, args);
          };
        },
        after: (agent, _result) => {
          controlSnapshot = controlSent.slice();
          if (controlOriginalFollowup && agent.followup !== controlOriginalFollowup) {
            agent.followup = controlOriginalFollowup;
          }
        }
      });
    } finally {
      if (typeof offControlWatch === 'function') offControlWatch();
    }

    assert.ok(typeof controlAgentId === 'string' && controlAgentId.length > 0, 'control agent id missing');
    assert.equal(control.requests.length, 2, 'control run must issue the initial and continuation requests');
    assert.ok(Array.isArray(control.events), 'control events missing');
    const controlCall = control.events.find((e) => e.type === 'tool/call' && e.data?.name === 'wrongToolReselectReport');
    assert.ok(controlCall && typeof controlCall.data.callId === 'string');
    assert.equal(typeof controlCall.data.arguments, 'string');
    const controlDecoded = JSON.parse(controlCall.data.arguments);
    assert.equal(controlDecoded.sessionId, controlAgentId);
    assert.equal(controlDecoded.wrongToolSelection, false);
    assert.equal(controlDecoded.feedback, controlFeedback);
    const controlResultEvent = control.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === controlCall.data.callId);
    assert.ok(controlResultEvent?.data?.message, 'control tool/result missing');
    assert.notEqual(controlResultEvent.data.message.isError, true);
    const controlPayload = unwrap(controlResultEvent.data.message.content);
    assert.ok(controlPayload && typeof controlPayload === 'object');
    assert.equal(controlPayload.triggered, false);
    assert.equal(controlPayload.reason, 'not_wrong_tool_selection');
    assert.equal(typeof controlWatch.preTriggerCount, 'number');
    assert.ok(controlWatch.preTriggerCount >= 1);
    assert.equal(controlSnapshot.length, controlWatch.preTriggerCount, 'no followup may be added when the signal is not a wrong tool selection');
    assert.equal(countRoleMessagesContaining(control.requests, 'user', controlFeedback), 0, 'control feedback must not be delivered as a followup');
    const controlReportResultIndex = control.events.indexOf(controlResultEvent);
    const controlNewTurnIndex = control.events.findIndex((e, index) => index > controlReportResultIndex && e.type === 'turn/start');
    assert.equal(controlNewTurnIndex, -1, 'a non-wrong selection must not start a reselection turn');
    const controlEnd = control.events.filter((e) => e.type === 'turn/end').pop();
    assert.ok(controlEnd, 'control turn/end missing');
    assert.equal(controlEnd.data?.reason?.kind, 'completed');

    const baselineArgs = {
      sessionId: 'disabled-profile-' + globalThis.crypto.randomUUID(),
      wrongToolSelection: true,
      feedback,
      decisionId
    };
    const baseline = await runBaselineTask({
      prompt: 'Act as the Reviewer and report the Decider wrong tool selection through wrongToolReselectReport.',
      responses: [
        { tool: 'wrongToolReselectReport', arguments: baselineArgs },
        'FIRST-TURN-COMPLETE',
        { tool: '__med_probe__', arguments: { value: reselectionToken, fail: false } },
        'RESELECTION-TURN-COMPLETE'
      ]
    });

    assert.ok(baseline && Array.isArray(baseline.requests), 'baseline requests missing');
    assert.ok(Array.isArray(baseline.events), 'baseline events missing');
    assert.equal(baseline.requests.length, 2, 'disabled profile must not perform the plugin-triggered reselection request');
    const baselineToolCalls = baseline.events.filter((e) => e.type === 'tool/call');
    const baselineReportCalls = baselineToolCalls.filter((e) => e.data?.name === 'wrongToolReselectReport');
    assert.equal(baselineReportCalls.length, 1, 'baseline must still issue the same Reviewer report tool call');
    const baselineReportCall = baselineReportCalls[0];
    assert.equal(typeof baselineReportCall.data.arguments, 'string');
    const baselineDecoded = JSON.parse(baselineReportCall.data.arguments);
    assert.equal(baselineDecoded.wrongToolSelection, true);
    assert.equal(baselineDecoded.feedback, feedback);
    assert.equal(baselineDecoded.decisionId, decisionId);
    const baselineOtherCalls = baselineToolCalls.filter((e) => e.data?.name !== 'wrongToolReselectReport');
    assert.equal(baselineOtherCalls.length, 0, 'disabled profile must not execute a reselection tool call');
    const baselineResultEvent = baseline.events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === baselineReportCall.data.callId);
    assert.ok(baselineResultEvent?.data?.message, 'baseline must produce a tool result for the attempted report');
    assert.equal(baselineResultEvent.data.message.isError, true, 'baseline profile must not have the plugin report tool available');
    const baselineDelivered = countRoleMessagesContaining(baseline.requests, 'user', feedback);
    assert.equal(baselineDelivered, 0, 'disabled profile must not deliver reselection feedback as a user message');
    const baselineReportResultIndex = baseline.events.indexOf(baselineResultEvent);
    const baselineNewTurnIndex = baseline.events.findIndex((e, index) => index > baselineReportResultIndex && e.type === 'turn/start');
    assert.equal(baselineNewTurnIndex, -1, 'disabled profile must not start a reselection turn');
    const baselineEnd = baseline.events.filter((e) => e.type === 'turn/end').pop();
    assert.ok(baselineEnd, 'baseline turn/end missing');
    assert.equal(baselineEnd.data?.reason?.kind, 'completed');
    assert.ok(enabled.requests.length > baseline.requests.length, 'enabled profile must produce the additional reselection turn');
    assert.notEqual(enabledDelivered, baselineDelivered, 'enabled and disabled profiles must differ in reselection delivery');
    assert.ok(enabledDelivered >= 1 && baselineDelivered === 0, 'enabled profile must deliver feedback while disabled profile must not');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

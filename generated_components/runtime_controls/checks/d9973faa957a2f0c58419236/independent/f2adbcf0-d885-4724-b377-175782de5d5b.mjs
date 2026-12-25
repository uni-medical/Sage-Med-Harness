export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const TOOL_NAME = 'dialog_topic_rotation_gate';
  const toolDefs = ctx.tools.definitions();
  assert.ok(Array.isArray(toolDefs), 'tools.definitions() must return an array');
  const registered = toolDefs.find((t) => t && t.name === TOOL_NAME);
  assert.ok(registered, 'dialog_topic_rotation_gate tool must be registered');

  const callTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tools.execute result must contain results');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result for callId is missing');
    const item = hit.result;
    assert.ok(item, 'tool result item is missing');
    return item;
  };

  const safeClear = async (sid) => {
    try {
      await callTool({ action: 'clear', sessionId: sid });
    } catch (_) {
      // cleanup only
    }
  };

  const assembledText = (assembled) =>
    JSON.stringify(assembled?.sections ?? []) + '\n' + JSON.stringify(assembled?.contexts ?? []);

  const sidMain = 'rt-main-' + globalThis.crypto.randomUUID();
  const sidBoundary = 'rt-bound-' + globalThis.crypto.randomUUID();

  try {
    // -------- Positive path: configure, then signal resolved + valid new topic -> rotation happens --------
    const cfgPos = await callTool({
      action: 'configure',
      sessionId: sidMain,
      currentTopic: 'topic-a',
      topicList: ['topic-a', 'topic-b', 'topic-c'],
      sessionTurn: 4,
      topicTurns: 4
    });
    assert.equal(cfgPos.isError, false, cfgPos.error?.message);
    const cfgPosValue = cfgPos.value;
    assert.equal(cfgPosValue.accepted, true);
    assert.equal(cfgPosValue.state.currentTopic, 'topic-a');

    const beforeAssembled = await ctx.systemPrompt.assemble({});
    const beforeText = assembledText(beforeAssembled);
    assert.ok(beforeText.includes('Current topic: topic-a'), 'initial topic must appear in assembled prompt');
    assert.ok(
      !beforeText.includes('Guide the conversation naturally'),
      'no redirect guidance before rotation'
    );

    // topic-a has 4 turns (>3), sessionTurn=4 in 10-turn window, resolution=true, selectedTopic in list and != current
    const sigPos = await callTool({
      action: 'signal',
      sessionId: sidMain,
      resolution: true,
      selectedTopic: 'topic-b'
    });
    assert.equal(sigPos.isError, false, sigPos.error?.message);
    const sigPosValue = sigPos.value;
    assert.equal(sigPosValue.accepted, true);
    assert.equal(sigPosValue.topicChanged, true, 'positive path must change topic');
    assert.equal(sigPosValue.reason, 'topic-redirected');
    assert.equal(sigPosValue.state.currentTopic, 'topic-b');
    assert.equal(sigPosValue.state.topicTurns, 0);
    assert.equal(sigPosValue.state.lastTopicUpdateTurn, 4);
    assert.equal(typeof sigPosValue.redirectMessage, 'string');
    assert.ok(sigPosValue.redirectMessage.includes('topic-b'));
    assert.equal(sigPosValue.state.pendingRedirect, sigPosValue.redirectMessage);

    const afterAssembled = await ctx.systemPrompt.assemble({});
    const afterText = assembledText(afterAssembled);
    assert.ok(afterText.includes('Current topic: topic-b'), 'updated topic must appear in assembled prompt');
    assert.ok(afterText.includes('Guide the conversation naturally'), 'redirect guidance must be injected');

    // -------- Negative path: fresh state, resolved=false keeps topic, no redirect message --------
    await safeClear(sidMain);
    const cfgNeg = await callTool({
      action: 'configure',
      sessionId: sidMain,
      currentTopic: 'topic-a',
      topicList: ['topic-a', 'topic-b', 'topic-c'],
      sessionTurn: 4,
      topicTurns: 4
    });
    assert.equal(cfgNeg.isError, false, cfgNeg.error?.message);
    assert.equal(cfgNeg.value.accepted, true);
    const sigNeg = await callTool({
      action: 'signal',
      sessionId: sidMain,
      resolution: false,
      selectedTopic: 'topic-c'
    });
    assert.equal(sigNeg.isError, false, sigNeg.error?.message);
    const sigNegValue = sigNeg.value;
    assert.equal(sigNegValue.accepted, true);
    assert.equal(sigNegValue.topicChanged, false);
    assert.equal(sigNegValue.reason, 'topic-unresolved');
    assert.equal(sigNegValue.state.currentTopic, 'topic-a');
    assert.equal(sigNegValue.redirectMessage, null);
    const negAssembled = await ctx.systemPrompt.assemble({});
    const negText = assembledText(negAssembled);
    assert.ok(negText.includes('Current topic: topic-a'));
    assert.ok(!negText.includes('topic-c'), 'unresolved signal must not inject selected topic');
    assert.ok(!negText.includes('Guide the conversation naturally'), 'unresolved signal must not inject redirect guidance');
    await safeClear(sidMain);

    // -------- Boundary: threshold / cooldown / list validation / missing fields --------
    const cfgBound = await callTool({
      action: 'configure',
      sessionId: sidBoundary,
      currentTopic: 'topic-a',
      topicList: ['topic-a', 'topic-b'],
      sessionTurn: 3,
      topicTurns: 3
    });
    assert.equal(cfgBound.isError, false, cfgBound.error?.message);
    assert.equal(cfgBound.value.accepted, true);

    // topicTurns == 3 is not > 3 -> no switch
    const atThreshold = await callTool({
      action: 'signal',
      sessionId: sidBoundary,
      resolution: true,
      selectedTopic: 'topic-b'
    });
    assert.equal(atThreshold.isError, false, atThreshold.error?.message);
    assert.equal(atThreshold.value.topicChanged, false);
    assert.equal(atThreshold.value.reason, 'topic-not-past-three-turns');
    assert.equal(atThreshold.value.state.currentTopic, 'topic-a');
    const thresholdAssembled = await ctx.systemPrompt.assemble({});
    const thresholdText = assembledText(thresholdAssembled);
    assert.ok(thresholdText.includes('Current topic: topic-a'), 'threshold block must keep topic-a in assembled prompt');
    assert.ok(!thresholdText.includes('Guide the conversation naturally'), 'threshold block must not inject redirect guidance');

    const sidMissing = 'rt-missing-' + globalThis.crypto.randomUUID();
    const cfgMissing = await callTool({ action: 'configure', sessionId: sidMissing, currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b'], sessionTurn: 4, topicTurns: 4 });
    assert.equal(cfgMissing.isError, false, cfgMissing.error?.message);
    assert.equal(cfgMissing.value.accepted, true);
    const missingSel = await callTool({ action: 'signal', sessionId: sidMissing, resolution: true });
    assert.equal(missingSel.isError, false, missingSel.error?.message);
    assert.equal(missingSel.value.topicChanged, false);
    assert.equal(missingSel.value.reason, 'missing-selected-topic');
    assert.equal(missingSel.value.state.currentTopic, 'topic-a');
    assert.equal(missingSel.value.redirectMessage, null);
    await safeClear(sidMissing);

    // Schema/validation rejection: malformed config (topicList empty) must be a protocol/validation error
    const badArgs = await callTool({
      action: 'configure',
      sessionId: sidBoundary,
      currentTopic: 'topic-a',
      topicList: []
    });
    assert.equal(badArgs.isError, true, 'invalid topicList must be rejected');
    assert.ok(badArgs.error);

    // Signal on unconfigured session -> business-level rejection, not protocol error
    const unconfiguredSid = 'rt-unconf-' + globalThis.crypto.randomUUID();
    const unconfSignal = await callTool({
      action: 'signal',
      sessionId: unconfiguredSid,
      resolution: true,
      selectedTopic: 'topic-b'
    });
    assert.equal(unconfSignal.isError, false, unconfSignal.error?.message);
    assert.equal(unconfSignal.value.accepted, false);
    assert.equal(unconfSignal.value.reason, 'topic-state-not-configured');

    await safeClear(sidBoundary);
    // Cooldown: lastTopicUpdateTurn=4, sessionTurn=7 within 10-turn window -> difference 3 <= 3 blocked
    const sidCool = 'rt-cool-' + globalThis.crypto.randomUUID();
    const cfgCool = await callTool({
      action: 'configure',
      sessionId: sidCool,
      currentTopic: 'topic-b',
      topicList: ['topic-a', 'topic-b', 'topic-c'],
      sessionTurn: 7,
      topicTurns: 3,
      lastTopicUpdateTurn: 4
    });
    assert.equal(cfgCool.isError, false, cfgCool.error?.message);
    assert.equal(cfgCool.value.accepted, true);
    // topicTurns=3 <= 3 would fail threshold first; use a state that is past threshold to isolate cooldown
    await safeClear(sidCool);
    const sidCool2 = 'rt-cool2-' + globalThis.crypto.randomUUID();
    const cfgCool2 = await callTool({
      action: 'configure',
      sessionId: sidCool2,
      currentTopic: 'topic-b',
      topicList: ['topic-a', 'topic-b', 'topic-c'],
      sessionTurn: 7,
      topicTurns: 4,
      lastTopicUpdateTurn: 4
    });
    assert.equal(cfgCool2.isError, false, cfgCool2.error?.message);
    assert.equal(cfgCool2.value.accepted, true);
    const coolSignal = await callTool({
      action: 'signal',
      sessionId: sidCool2,
      resolution: true,
      selectedTopic: 'topic-c'
    });
    assert.equal(coolSignal.isError, false, coolSignal.error?.message);
    assert.equal(coolSignal.value.topicChanged, false);
    assert.equal(coolSignal.value.reason, 'topic-change-cooldown');
    assert.equal(coolSignal.value.state.currentTopic, 'topic-b');
    const coolAssembled = await ctx.systemPrompt.assemble({});
    const coolText = assembledText(coolAssembled);
    assert.ok(coolText.includes('Current topic: topic-b'), 'cooldown block must keep topic-b in assembled prompt');
    assert.ok(!coolText.includes('Guide the conversation naturally'), 'cooldown block must not inject redirect guidance');
    await safeClear(sidCool2);

    // Selection not in predefined list
    const sidList = 'rt-list-' + globalThis.crypto.randomUUID();
    const cfgList = await callTool({
      action: 'configure',
      sessionId: sidList,
      currentTopic: 'topic-a',
      topicList: ['topic-a', 'topic-b'],
      sessionTurn: 5,
      topicTurns: 5
    });
    assert.equal(cfgList.isError, false, cfgList.error?.message);
    const listSignal = await callTool({
      action: 'signal',
      sessionId: sidList,
      resolution: true,
      selectedTopic: 'topic-x'
    });
    assert.equal(listSignal.isError, false, listSignal.error?.message);
    assert.equal(listSignal.value.topicChanged, false);
    assert.equal(listSignal.value.reason, 'selected-topic-not-in-list');
    assert.equal(listSignal.value.state.currentTopic, 'topic-a');
    await safeClear(sidList);

    // clear removes state so state is gone from prompt
    const clearSid = 'rt-clear-' + globalThis.crypto.randomUUID();
    const cfgClear = await callTool({
      action: 'configure',
      sessionId: clearSid,
      currentTopic: 'topic-a',
      topicList: ['topic-a', 'topic-b'],
      sessionTurn: 4,
      topicTurns: 4
    });
    assert.equal(cfgClear.isError, false, cfgClear.error?.message);
    const clearRes = await callTool({ action: 'clear', sessionId: clearSid });
    assert.equal(clearRes.isError, false, clearRes.error?.message);
    assert.equal(clearRes.value.reason, 'state-cleared');
  } finally {
    await safeClear(sidMain);
    await safeClear(sidBoundary);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const TOOL_NAME = 'dialog_topic_rotation_gate';
  const toolDefs = ctx.tools.definitions();
  assert.ok(
    Array.isArray(toolDefs) && toolDefs.some((t) => t && t.name === TOOL_NAME),
    'dialog_topic_rotation_gate tool must be registered'
  );

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try {
        return JSON.parse(raw[0].text);
      } catch {
        return raw;
      }
    }
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    if (raw && typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch {
        return raw;
      }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try {
        return JSON.parse(raw.content[0].text);
      } catch {
        return raw;
      }
    }
    return raw;
  }

  const assembledText = (assembled) =>
    JSON.stringify(assembled?.sections ?? []) + '\n' + JSON.stringify(assembled?.contexts ?? []);

  const safeClear = async (sid) => {
    if (!sid) return;
    try {
      const clearId = globalThis.crypto.randomUUID();
      await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: clearId, name: TOOL_NAME, arguments: JSON.stringify({ action: 'clear', sessionId: sid }) }],
        signal: new AbortController().signal
      });
    } catch (_) {
      // cleanup only
    }
  };

  const positiveSessionId = 'integ-pos-' + globalThis.crypto.randomUUID();
  const negativeSessionId = 'integ-neg-' + globalThis.crypto.randomUUID();
  const created = [];
  let positiveRunSid = null;
  let negativeRunSid = null;
  try {
    const { agent: positiveAgent, dispose: disposePositive } = await ctx.agents.create({
      sessionId: positiveSessionId
    });
    created.push(disposePositive);

    const posConfigureArgs = {
      action: 'configure',
      currentTopic: 'topic-a',
      topicList: ['topic-a', 'topic-b', 'topic-c'],
      sessionTurn: 4,
      topicTurns: 4
    };
    const posSignalArgs = { action: 'signal', resolution: true, selectedTopic: 'topic-b' };
    const posResult = await runTask({
      prompt: [
        'First configure the topic rotation gate for this session:',
        JSON.stringify(posConfigureArgs),
        'Then signal that the current topic is resolved and the next topic is topic-b:',
        JSON.stringify(posSignalArgs),
        'Then give a short completion confirmation.'
      ].join('\n'),
      responses: [
        { tool: TOOL_NAME, arguments: posConfigureArgs },
        { tool: TOOL_NAME, arguments: posSignalArgs },
        'done'
      ],
      before: (agent) => {
        positiveRunSid = agent.id;
        posConfigureArgs.sessionId = agent.id;
        posSignalArgs.sessionId = agent.id;
      }
    });

    assert.ok(typeof positiveRunSid === 'string' && positiveRunSid.length > 0, 'positive run must expose its agent session id');
    assert.ok(
      Array.isArray(posResult.requests) && posResult.requests.length >= 2,
      'positive run must issue at least 2 model requests'
    );

    const parseCallArgs = (e) => {
      try {
        return JSON.parse(e.data.arguments);
      } catch (_) {
        return null;
      }
    };
    const posCalls = posResult.events.filter((e) => e.type === 'tool/call' && e.data.name === TOOL_NAME);
    assert.ok(posCalls.length >= 2, 'positive run must issue configure and signal tool calls');
    const posConfigureCall = posCalls.find((e) => parseCallArgs(e)?.action === 'configure');
    const posCall = posCalls.find((e) => {
      const a = parseCallArgs(e);
      return a?.action === 'signal' && a.resolution === true && a.selectedTopic === 'topic-b';
    });
    assert.ok(posConfigureCall?.data?.callId, 'configure tool/call must exist');
    assert.ok(posCall?.data?.callId, 'signal tool/call with resolution=true and selectedTopic=topic-b must exist');
    assert.notEqual(posCall.data.callId, posConfigureCall.data.callId, 'signal call must be a distinct call');

    const posConfigureMsg = posResult.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === posConfigureCall.data.callId
    )?.data?.message;
    assert.ok(posConfigureMsg, 'configure tool/result must exist');
    assert.notEqual(posConfigureMsg.isError, true, 'configure must not be a protocol error');
    const posConfigurePayload = unwrap(posConfigureMsg.content);
    assert.equal(posConfigurePayload.accepted, true);
    assert.equal(posConfigurePayload.state.currentTopic, 'topic-a');

    const posMessage = posResult.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === posCall.data.callId
    )?.data?.message;
    assert.ok(posMessage, 'tool/result for signal call must exist');
    assert.notEqual(posMessage.isError, true, 'signal must not be a protocol error');
    const posPayload = unwrap(posMessage.content);
    assert.equal(posPayload.topicChanged, true, 'real turn must rotate topic');
    assert.equal(posPayload.reason, 'topic-redirected');
    assert.equal(posPayload.state.currentTopic, 'topic-b');
    assert.equal(posPayload.state.topicTurns, 0);
    assert.equal(posPayload.state.lastTopicUpdateTurn, 4);
    assert.equal(typeof posPayload.redirectMessage, 'string');
    assert.ok(posPayload.redirectMessage.includes('topic-b'));
    assert.equal(posPayload.state.pendingRedirect, posPayload.redirectMessage);

    const positiveAssembled = await ctx.systemPrompt.assemble({ sessionId: positiveRunSid });
    const positiveText = assembledText(positiveAssembled);
    assert.ok(positiveText.includes('Current topic: topic-b'), 'assembled system prompt after rotation must show updated topic');
    assert.ok(positiveText.includes('Guide the conversation naturally'), 'assembled system prompt must contain injected guidance');

    await safeClear(positiveRunSid);
    const clearedText = assembledText(await ctx.systemPrompt.assemble({ sessionId: positiveRunSid }));
    assert.ok(!clearedText.includes('Current topic: topic-b'), 'cleared state must not appear in assembled prompt');

    // ---------------- Negative path: unresolved signal -> no rotation ----------------
    const { agent: negativeAgent, dispose: disposeNegative } = await ctx.agents.create({
      sessionId: negativeSessionId
    });
    created.push(disposeNegative);

    const negConfigureArgs = {
      action: 'configure',
      currentTopic: 'topic-a',
      topicList: ['topic-a', 'topic-b', 'topic-c'],
      sessionTurn: 4,
      topicTurns: 4
    };
    const negSignalArgs = { action: 'signal', resolution: false, selectedTopic: 'topic-b' };
    const negResult = await runTask({
      prompt: [
        'First configure the topic rotation gate for this session:',
        JSON.stringify(negConfigureArgs),
        'Then signal that the current topic is NOT resolved:',
        JSON.stringify(negSignalArgs),
        'Then give a short completion confirmation.'
      ].join('\n'),
      responses: [
        { tool: TOOL_NAME, arguments: negConfigureArgs },
        { tool: TOOL_NAME, arguments: negSignalArgs },
        'done'
      ],
      before: (agent) => {
        negativeRunSid = agent.id;
        negConfigureArgs.sessionId = agent.id;
        negSignalArgs.sessionId = agent.id;
      }
    });

    assert.ok(typeof negativeRunSid === 'string' && negativeRunSid.length > 0, 'negative run must expose its agent session id');
    assert.ok(
      Array.isArray(negResult.requests) && negResult.requests.length >= 2,
      'negative run must issue at least 2 model requests'
    );

    const negConfigureCall = negResult.events.find((e) => e.type === 'tool/call' && e.data.name === TOOL_NAME && parseCallArgs(e)?.action === 'configure');
    assert.ok(negConfigureCall?.data?.callId, 'negative configure tool/call must exist');
    const negCall = negResult.events.find((e) => {
      if (e.type !== 'tool/call' || e.data.name !== TOOL_NAME) return false;
      const a = parseCallArgs(e);
      return a?.action === 'signal' && a.resolution === false && a.selectedTopic === 'topic-b';
    });
    assert.ok(negCall?.data?.callId, 'signal tool/call with resolution=false and selectedTopic=topic-b must exist');
    assert.notEqual(negCall.data.callId, negConfigureCall.data.callId, 'negative signal call must be distinct from configure call');
    const negMessage = negResult.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === negCall.data.callId
    )?.data?.message;
    assert.ok(negMessage, 'tool/result for negative signal call must exist');
    assert.notEqual(negMessage.isError, true, 'negative signal must not be a protocol error');
    const negPayload = unwrap(negMessage.content);
    assert.equal(negPayload.topicChanged, false, 'unresolved signal must not rotate');
    assert.equal(negPayload.reason, 'topic-unresolved');
    assert.equal(negPayload.state.currentTopic, 'topic-a');
    assert.equal(negPayload.redirectMessage, null);
    assert.equal(negPayload.state.pendingRedirect, null);

    const negAssembled = await ctx.systemPrompt.assemble({ sessionId: negativeRunSid });
    const negText = assembledText(negAssembled);
    assert.ok(negText.includes('Current topic: topic-a'), 'unresolved signal must keep topic-a');
    assert.ok(!negText.includes('Guide the conversation naturally'), 'unresolved signal must not inject redirect guidance');
    assert.ok(!negText.includes('topic-b'), 'unresolved signal must not mention the candidate topic');

    await safeClear(negativeRunSid);

    // ---------------- Disabled control: same public inputs, plugin not loaded ----------------
    assert.equal(typeof runBaselineTask, 'function', 'disabled control requires runBaselineTask');
    const checkDisabled = async (resolution) => {
      const baseResult = await runBaselineTask({
        prompt: [
          'Baseline synthetic topic session with the topic rotation gate disabled.',
          'Initial topic state: ' + JSON.stringify({ currentTopic: 'topic-a', topicList: ['topic-a', 'topic-b', 'topic-c'], sessionTurn: 4, topicTurns: 4 }),
          'External signal: ' + JSON.stringify({ resolution, selectedTopic: 'topic-b' }),
          'Call the probe once with value topic-a to record the untouched current topic, then confirm the topic remains topic-a.'
        ].join('\n'),
        responses: [{ tool: '__med_probe__', arguments: { value: 'topic-a' } }, 'topic-a remains']
      });
      assert.ok(Array.isArray(baseResult.requests) && baseResult.requests.length >= 2, 'baseline run must issue at least 2 model requests');
      assert.equal(typeof baseResult.probeTool, 'string', 'baseline probe tool name must be available');
      const baseCall = baseResult.events.find((e) => e.type === 'tool/call' && e.data.name === baseResult.probeTool);
      assert.ok(baseCall?.data?.callId, 'probe tool/call must exist');
      let probeArgs = null;
      try {
        probeArgs = JSON.parse(baseCall.data.arguments);
      } catch (_) {
        probeArgs = null;
      }
      assert.equal(probeArgs?.value, 'topic-a');
      const baseMsg = baseResult.events.find(
        (e) => e.type === 'tool/result' && e.data.message?.toolCallId === baseCall.data.callId
      )?.data?.message;
      assert.ok(baseMsg, 'probe tool/result must exist');
      assert.notEqual(baseMsg.isError, true, 'probe must execute normally when gate is disabled');
      assert.deepEqual(unwrap(baseMsg.content), { observation: 'topic-a' }, 'host probe result must be delivered unchanged when gate is disabled');
      const baseText = JSON.stringify(baseResult.requests ?? []);
      assert.ok(!baseText.includes('[dialog-topic-rotation-gate]'), 'disabled baseline must not receive plugin prompt section');
      assert.ok(!baseText.includes('Guide the conversation naturally'), 'disabled baseline must not receive redirect guidance');
      assert.ok(!baseText.includes('Current topic: topic-b'), 'disabled baseline must not adopt the external candidate topic');
      assert.ok(!baseResult.events.some((e) => e.type === 'tool/call' && e.data.name === TOOL_NAME), 'disabled baseline must not invoke the gate tool');
    };
    await checkDisabled(true);
    await checkDisabled(false);
  } finally {
    await safeClear(positiveRunSid);
    await safeClear(negativeRunSid);
    for (const dispose of created) {
      try {
        await dispose();
      } catch (_) {}
    }
  }
}

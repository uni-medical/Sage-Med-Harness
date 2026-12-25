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

function resultMessageForCall(events, callId) {
  return events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === callId)?.data?.message;
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');
  const toolName = 'equippedSessionStop/report-completion';
  const defs = ctx.tools.definitions();
  const def = defs.find((d) => d.name === toolName);
  assert.ok(def, 'completion tool should be registered: ' + toolName);

  const posSessionId = `equipped-stop-runtime-pos-${globalThis.crypto.randomUUID()}`;
  const preCallId = globalThis.crypto.randomUUID();
  const triggerCallId = globalThis.crypto.randomUUID();
  const blockedCallId = globalThis.crypto.randomUUID();
  const createdPos = await ctx.agents.create({ sessionId: posSessionId });
  try {
    const agent = createdPos.agent;
    assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0);

    const preBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: preCallId, name: toolName, arguments: JSON.stringify({ sufficientlyEquipped: false, summary: 'pre-trigger baseline' }) }],
      signal: new AbortController().signal,
      agent,
    });
    const preHit = preBatch.results.find((r) => r.callId === preCallId);
    assert.ok(preHit, 'pre-trigger completion-tool result expected');
    assert.equal(preHit.result.isError, false, preHit.result.error?.message);
    assert.equal(preHit.result.value.stopped, false);
    assert.equal(preHit.result.value.recorded, false);
    assert.equal(preHit.result.value.sessionId, agent.id);

    const triggerBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: triggerCallId, name: toolName, arguments: JSON.stringify({ sufficientlyEquipped: true, summary: 'sufficiently equipped' }) }],
      signal: new AbortController().signal,
      agent,
    });
    const triggerHit = triggerBatch.results.find((r) => r.callId === triggerCallId);
    assert.ok(triggerHit, 'trigger completion-tool result expected');
    assert.equal(triggerHit.result.isError, false, triggerHit.result.error?.message);
    assert.equal(triggerHit.result.value.stopped, true);
    assert.equal(triggerHit.result.value.recorded, true);
    assert.equal(triggerHit.result.value.sessionId, agent.id);

    const blockedBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: blockedCallId, name: toolName, arguments: JSON.stringify({ sufficientlyEquipped: false, summary: 'post-trigger attempt' }) }],
      signal: new AbortController().signal,
      agent,
    });
    const blockedHit = blockedBatch.results.find((r) => r.callId === blockedCallId);
    assert.ok(blockedHit, 'post-trigger completion-tool result expected');
    assert.equal(blockedHit.result.isError, true, 'post-trigger tool execution must be vetoed by the guard');
    assert.match(String(blockedHit.result.error?.message ?? blockedHit.result.error ?? ''), /equipped-session-stop/);
  } finally {
    await createdPos.dispose();
  }

  const negSessionId = `equipped-stop-runtime-neg-${globalThis.crypto.randomUUID()}`;
  const negCallId1 = globalThis.crypto.randomUUID();
  const negCallId2 = globalThis.crypto.randomUUID();
  const createdNeg = await ctx.agents.create({ sessionId: negSessionId });
  try {
    const agent = createdNeg.agent;
    assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0);
    for (const callId of [negCallId1, negCallId2]) {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ sufficientlyEquipped: false, summary: 'untriggered continuation' }) }],
        signal: new AbortController().signal,
        agent,
      });
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, 'untriggered completion-tool result expected');
      assert.equal(hit.result.isError, false, hit.result.error?.message);
      assert.equal(hit.result.value.stopped, false);
      assert.equal(hit.result.value.recorded, false);
      assert.equal(hit.result.value.sessionId, agent.id);
    }
  } finally {
    await createdNeg.dispose();
  }

  const missingCallId = globalThis.crypto.randomUUID();
  const missingBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: missingCallId, name: toolName, arguments: JSON.stringify({ sufficientlyEquipped: true }) }],
    signal: new AbortController().signal,
  });
  const missingHit = missingBatch.results.find((r) => r.callId === missingCallId);
  assert.ok(missingHit, 'missing-agent completion-tool result expected');
  assert.equal(missingHit.result.isError, false, missingHit.result.error?.message);
  assert.equal(missingHit.result.value.stopped, false);
  assert.equal(missingHit.result.value.recorded, false);
  assert.equal(missingHit.result.value.reason, 'missing-real-agent');
  assert.equal(missingHit.result.value.sessionId, null);
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  assert.equal(role, 'orchestration');
  const toolName = 'equippedSessionStop/report-completion';

  const posBeforeValue = `probe-before-${globalThis.crypto.randomUUID()}`;
  const posAfterValue = `probe-after-${globalThis.crypto.randomUUID()}`;
  const positive = await runTask({
    prompt: 'You are the Strategy Execution Agent. Deliver a harmless step, then report completion only when the user is sufficiently equipped.',
    responses: [
      { tool: '__med_probe__', arguments: { value: posBeforeValue, fail: false } },
      { tool: toolName, arguments: { sufficientlyEquipped: true, summary: 'sufficiently equipped' } },
      { tool: '__med_probe__', arguments: { value: posAfterValue, fail: false } },
      'The conversation is concluded after the sufficient-equipping determination.',
    ],
  });
  assert.ok(typeof positive.probeTool === 'string' && positive.probeTool.length > 0, 'probe tool name expected');
  assert.ok(Array.isArray(positive.requests) && positive.requests.length >= 2, 'pre-trigger action and completion tool request expected');
  assert.ok(positive.requests.length <= 4, 'no unexpected repeated dispatch expected');

  const completionCall = positive.events.find((e) => e.type === 'tool/call' && e.data?.name === toolName);
  assert.ok(completionCall?.data?.callId, 'completion tool call expected');
  assert.equal(JSON.parse(completionCall.data.arguments).sufficientlyEquipped, true);
  const completionCallIndex = positive.events.indexOf(completionCall);
  const completionMsg = resultMessageForCall(positive.events, completionCall.data.callId);
  assert.ok(completionMsg, 'completion tool result expected');
  assert.notEqual(completionMsg.isError, true);
  const completionPayload = unwrap(completionMsg.content);
  assert.equal(completionPayload.stopped, true);
  assert.equal(completionPayload.recorded, true);
  assert.equal(typeof completionPayload.sessionId, 'string');
  const completionResultIndex = positive.events.findIndex((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === completionCall.data.callId);
  assert.ok(completionResultIndex > completionCallIndex);

  const probeCalls = positive.events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === 'tool/call' && event.data?.name === positive.probeTool);
  const preProbe = probeCalls.find(({ index }) => index < completionCallIndex);
  assert.ok(preProbe, 'pre-trigger probe call expected');
  const preProbeMsg = resultMessageForCall(positive.events, preProbe.event.data.callId);
  assert.ok(preProbeMsg, 'pre-trigger probe result expected');
  assert.notEqual(preProbeMsg.isError, true);
  assert.equal(unwrap(preProbeMsg.content).observation, posBeforeValue);

  const postProbeExecutions = probeCalls
    .filter(({ index }) => index > completionResultIndex)
    .map(({ event }) => ({ event, message: resultMessageForCall(positive.events, event.data.callId) }))
    .filter(({ message }) => {
      if (!message || message.isError === true) return false;
      const payload = unwrap(message.content);
      return payload && payload.observation === posAfterValue;
    });
  assert.equal(postProbeExecutions.length, 0, 'post-trigger tactic probe must not execute after completion determination');

  const laterTurnStarts = positive.events
    .slice(completionResultIndex + 1)
    .filter((e) => e.type === 'turn/start');
  assert.equal(laterTurnStarts.length, 0, 'no follow-up turn should start after completion determination');

  const positiveEnd = [...positive.events].reverse().find((e) => e.type === 'turn/end');
  assert.ok(positiveEnd, 'positive turn/end expected');
  assert.equal(positiveEnd.data?.reason?.kind, 'completed');
  const baseAfter = `base-after-${globalThis.crypto.randomUUID()}`;
  const baseline = await runBaselineTask({
    prompt: 'Deliver a harmless step, report completion when sufficiently equipped, and then conclude.',
    responses: [
      { tool: toolName, arguments: { sufficientlyEquipped: true, summary: 'sufficiently equipped' } },
      { tool: '__med_probe__', arguments: { value: baseAfter, fail: false } },
      'The conversation concludes normally without the stop rule.',
    ],
  });
  assert.ok(typeof baseline.probeTool === 'string' && baseline.probeTool.length > 0);
  assert.ok(baseline.requests.length >= 3, 'baseline must keep dispatching without the stop rule');

  const negBeforeValue = `probe-before-${globalThis.crypto.randomUUID()}`;
  const negAfterValue = `probe-after-${globalThis.crypto.randomUUID()}`;
  const negative = await runTask({
    prompt: 'You are the Strategy Execution Agent. Continue supplying tactics and only conclude when the user is sufficiently equipped.',
    responses: [
      { tool: '__med_probe__', arguments: { value: negBeforeValue, fail: false } },
      { tool: toolName, arguments: { sufficientlyEquipped: false, summary: 'not yet sufficiently equipped' } },
      { tool: '__med_probe__', arguments: { value: negAfterValue, fail: false } },
      'The session continues; another tactic is still available.',
    ],
  });
  assert.ok(typeof negative.probeTool === 'string' && negative.probeTool.length > 0, 'negative probe tool name expected');
  assert.ok(Array.isArray(negative.requests) && negative.requests.length >= 4, 'untriggered path should dispatch pre probe, completion check, post probe, and continuation');
  assert.ok(negative.requests.length <= 4, 'no unexpected repeated dispatch in negative path');

  const negCompletionCall = negative.events.find((e) => e.type === 'tool/call' && e.data?.name === toolName);
  assert.ok(negCompletionCall?.data?.callId, 'negative completion check call expected');
  assert.equal(JSON.parse(negCompletionCall.data.arguments).sufficientlyEquipped, false);
  const negCompletionCallIndex = negative.events.indexOf(negCompletionCall);
  const negCompletionMsg = resultMessageForCall(negative.events, negCompletionCall.data.callId);
  assert.ok(negCompletionMsg, 'negative completion check result expected');
  assert.notEqual(negCompletionMsg.isError, true);
  const negCompletionPayload = unwrap(negCompletionMsg.content);
  assert.equal(negCompletionPayload.stopped, false);
  assert.equal(negCompletionPayload.recorded, false);
  assert.equal(typeof negCompletionPayload.sessionId, 'string');
  const negCompletionResultIndex = negative.events.findIndex((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === negCompletionCall.data.callId);
  assert.ok(negCompletionResultIndex > negCompletionCallIndex);

  const negProbeCalls = negative.events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === 'tool/call' && event.data?.name === negative.probeTool)
    .map(({ event, index }) => {
      const message = resultMessageForCall(negative.events, event.data.callId);
      const payload = message && message.isError !== true ? unwrap(message.content) : null;
      return { index, isError: message?.isError === true, observation: payload?.observation };
    });
  const negPreProbe = negProbeCalls.find((p) => p.index < negCompletionCallIndex && !p.isError && p.observation === negBeforeValue);
  assert.ok(negPreProbe, 'pre-check probe should execute at the real receiver');
  const negPostProbe = negProbeCalls.find((p) => p.index > negCompletionResultIndex && !p.isError && p.observation === negAfterValue);
  assert.ok(negPostProbe, 'post-check continuation probe should execute when completion is not triggered');

  const negativeEnd = [...negative.events].reverse().find((e) => e.type === 'turn/end');
  assert.ok(negativeEnd, 'negative turn/end expected');
  assert.equal(negativeEnd.data?.reason?.kind, 'completed');
  const baseCompletion = baseline.events.find((e) => e.type === 'tool/call' && e.data?.name === toolName);
  assert.ok(baseCompletion?.data?.callId);
  const basePost = baseline.events.slice(baseline.events.indexOf(baseCompletion) + 1).find((e) => e.type === 'tool/call' && e.data?.name === baseline.probeTool);
  assert.ok(basePost, 'post-determination probe must execute in baseline');
  const baseMsg = resultMessageForCall(baseline.events, basePost.data.callId);
  assert.ok(baseMsg && baseMsg.isError !== true);
  assert.equal(unwrap(baseMsg.content).observation, baseAfter);
  const baseEnd = [...baseline.events].reverse().find((e) => e.type === 'turn/end');
  assert.ok(baseEnd && baseEnd.data?.reason?.kind === 'completed');
}

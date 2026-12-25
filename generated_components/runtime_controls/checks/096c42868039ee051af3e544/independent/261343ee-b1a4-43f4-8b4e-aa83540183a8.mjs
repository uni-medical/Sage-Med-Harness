function hasText(value, target, seen = []) {
  if (typeof value === 'string') return value.includes(target);
  if (value === null || typeof value !== 'object') return false;
  if (seen.includes(value)) return false;
  seen.push(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasText(item, target, seen)) return true;
    }
    return false;
  }
  if (value instanceof Map) {
    for (const entry of value) {
      if (hasText(entry[0], target, seen)) return true;
      if (hasText(entry[1], target, seen)) return true;
    }
    return false;
  }
  for (const key of Object.keys(value)) {
    let child;
    try {
      child = value[key];
    } catch (error) {
      continue;
    }
    if (hasText(child, target, seen)) return true;
  }
  return false;
}

function sessionIdFromAgent(agent) {
  if (!agent) return null;
  if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
    return agent.session.id;
  }
  if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) {
    return agent.sessionId;
  }
  return null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('interactiveInfoWithholding');
  assert.ok(service, 'interactiveInfoWithholding service is not registered');
  assert.equal(typeof service.openStage, 'function');
  assert.equal(typeof service.recordToolCall, 'function');
  assert.equal(typeof service.recordToolResponse, 'function');
  assert.equal(typeof service.getObservation, 'function');
  assert.equal(typeof service.activateStage, 'function');
  assert.equal(typeof service.closeStage, 'function');

  const token = globalThis.crypto.randomUUID();
  const sessionA = 'interactive-session-a-' + token;
  const sessionB = 'interactive-session-b-' + token;
  const stageA = 'interactive-stage-a-' + token;
  const stageB = 'interactive-stage-b-' + token;
  const call1 = 'interactive-call-a-' + token;
  const call2 = 'interactive-call-b-' + token;
  const withheldA = 'WITHHELD_STAGE_EVENT_A_' + token;
  const withheldB = 'WITHHELD_STAGE_EVENT_B_' + token;
  const query1 = 'QUERY_A_' + token;
  const answer1 = 'ANSWER_A_' + token;
  const query2 = 'QUERY_B_' + token;
  const answer2 = 'ANSWER_B_' + token;
  const opened = [];

  try {
    const badMissingStage = service.openStage({ sessionId: sessionA });
    assert.equal(badMissingStage.ok, false);
    assert.ok(typeof badMissingStage.reason === 'string' && badMissingStage.reason.includes('missing stageId'), badMissingStage.reason);

    const badMissingSession = service.openStage({ stageId: 'bad-session-' + token });
    assert.equal(badMissingSession.ok, false);
    assert.ok(typeof badMissingSession.reason === 'string' && badMissingSession.reason.includes('missing sessionId'), badMissingSession.reason);

    const badEvents = service.openStage({ stageId: 'bad-events-' + token, sessionId: sessionA, clinicalEvents: 'not-an-array' });
    assert.equal(badEvents.ok, false);
    assert.ok(typeof badEvents.reason === 'string' && badEvents.reason.includes('clinicalEvents'), badEvents.reason);

    const unknownCallStage = service.recordToolCall({ stageId: 'unknown-' + token, callId: 'x-' + token, query: { q: 'Q_' + token } });
    assert.equal(unknownCallStage.ok, false);
    assert.equal(unknownCallStage.reason, 'unknown stageId');

    const unknownObservation = service.getObservation({ stageId: 'unknown-' + token });
    assert.equal(unknownObservation.ok, false);
    assert.equal(unknownObservation.reason, 'unknown stageId');

    const openA = service.openStage({
      stageId: stageA,
      sessionId: sessionA,
      clinicalEvents: [{ event: withheldA }]
    });
    assert.equal(openA.ok, true, openA.reason);
    opened.push(stageA);
    assert.deepEqual(openA.observation, []);

    const initial = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(initial, withheldA), false, 'withheld stage event leaked into initial observation');
    assert.equal(hasText(initial, 'interactive_observation=[]'), true, 'dynamic observation section was not assembled as empty');

    const firstCall = service.recordToolCall({ stageId: stageA, callId: call1, query: { q: query1 } });
    assert.equal(firstCall.ok, true, firstCall.reason);
    assert.equal(firstCall.seq, 0);
    assert.deepEqual(firstCall.observation, []);

    const beforeReply = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(beforeReply, query1), false, 'query exposed before its response');
    assert.equal(hasText(beforeReply, answer1), false, 'answer exposed before it exists');
    assert.equal(hasText(beforeReply, withheldA), false, 'withheld stage event leaked after call');
    assert.equal(hasText(beforeReply, 'interactive_observation=[]'), true);

    const missingResponse = service.recordToolResponse({ stageId: stageA, callId: 'missing-' + token, response: { r: 'NO_' + token } });
    assert.equal(missingResponse.ok, false);
    assert.equal(missingResponse.reason, 'unknown callId');

    const dupCall = service.recordToolCall({ stageId: stageA, callId: call1, query: { q: 'OTHER_' + token } });
    assert.equal(dupCall.ok, false);
    assert.ok(typeof dupCall.reason === 'string' && dupCall.reason.includes('tool call'), dupCall.reason);

    const secondCall = service.recordToolCall({ stageId: stageA, callId: call2, query: { q: query2 } });
    assert.equal(secondCall.ok, true, secondCall.reason);
    assert.equal(secondCall.seq, 1);

    const outOfOrder = service.recordToolResponse({ stageId: stageA, callId: call2, response: { r: answer2 } });
    assert.equal(outOfOrder.ok, true, outOfOrder.reason);
    assert.equal(outOfOrder.committed, 0);

    const beforeFirstReply = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(beforeFirstReply, query1), false, 'completed pair exposed before first call response arrived');
    assert.equal(hasText(beforeFirstReply, query2), false, 'later call exposed before earlier call was committed');
    assert.equal(hasText(beforeFirstReply, answer2), false, 'later response exposed before earlier call was committed');
    assert.equal(hasText(beforeFirstReply, withheldA), false);

    const firstReply = service.recordToolResponse({ stageId: stageA, callId: call1, response: { r: answer1 } });
    assert.equal(firstReply.ok, true, firstReply.reason);
    assert.equal(firstReply.committed, 2);

    const afterReply = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(afterReply, query1), true, 'first query missing from accumulated observation');
    assert.equal(hasText(afterReply, answer1), true, 'first response missing from accumulated observation');
    assert.equal(hasText(afterReply, query2), true, 'second query missing from accumulated observation');
    assert.equal(hasText(afterReply, answer2), true, 'second response missing from accumulated observation');
    assert.equal(hasText(afterReply, withheldA), false, 'withheld stage event leaked into accumulated observation');

    const observedA = service.getObservation({ stageId: stageA });
    assert.equal(observedA.ok, true, observedA.reason);
    assert.deepEqual(observedA.observation, [
      { query: { q: query1 }, response: { r: answer1 } },
      { query: { q: query2 }, response: { r: answer2 } }
    ]);

    const dupResponse = service.recordToolResponse({ stageId: stageA, callId: call1, response: { r: 'SECOND_' + token } });
    assert.equal(dupResponse.ok, false);
    assert.ok(typeof dupResponse.reason === 'string' && dupResponse.reason.includes('tool response'), dupResponse.reason);

    const openB = service.openStage({
      stageId: stageB,
      sessionId: sessionB,
      clinicalEvents: [{ event: withheldB }]
    });
    assert.equal(openB.ok, true, openB.reason);
    opened.push(stageB);
    assert.deepEqual(openB.observation, []);

    const promptAtB = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(promptAtB, query1), false, 'stage A observation leaked while stage B was active');
    assert.equal(hasText(promptAtB, answer1), false, 'stage A answer leaked while stage B was active');
    assert.equal(hasText(promptAtB, withheldA), false);
    assert.equal(hasText(promptAtB, withheldB), false);
    assert.equal(hasText(promptAtB, 'interactive_observation=[]'), true);

    const badActivate = service.activateStage({ stageId: 'unknown-' + token });
    assert.equal(badActivate.ok, false);
    assert.equal(badActivate.reason, 'unknown stageId');

    const activateA = service.activateStage({ stageId: stageA });
    assert.equal(activateA.ok, true, activateA.reason);

    const promptBackAtA = await ctx.systemPrompt.assemble({});
    assert.equal(hasText(promptBackAtA, query1), true, 'activated stage observation missing');
    assert.equal(hasText(promptBackAtA, withheldA), false);
  } finally {
    for (const stageId of opened) {
      try {
        service.closeStage({ stageId });
      } catch (error) {
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('interactiveInfoWithholding');
  assert.ok(service, 'interactiveInfoWithholding service is not registered');

  const token = globalThis.crypto.randomUUID();
  const stageId = 'interactive-stage-' + token;
  const fallbackSessionId = 'interactive-session-' + token;
  const call1 = 'interactive-call-a-' + token;
  const call2 = 'interactive-call-b-' + token;
  const withheld = 'WITHHELD_STAGE_EVENT_' + token;
  const query1 = 'QUERY_A_' + token;
  const answer1 = 'ANSWER_A_' + token;
  const query2 = 'QUERY_B_' + token;
  const answer2 = 'ANSWER_B_' + token;

  let opened = false;
  let beforeCalled = false;
  let openResult = null;
  let call1Result = null;
  let response1Result = null;
  let call2Result = null;

  try {
    const result = await runTask({
      prompt: '请简短确认已收到任务。',
      responses: ['已完成确认。'],
      before: (agent) => {
        if (beforeCalled) return;
        beforeCalled = true;
        const agentSessionId = sessionIdFromAgent(agent);
        const sessionId = agentSessionId || fallbackSessionId;
        openResult = service.openStage({
          stageId,
          sessionId,
          clinicalEvents: [{ event: withheld }]
        });
        if (!openResult || !openResult.ok) return;
        opened = true;

        call1Result = service.recordToolCall({
          stageId,
          callId: call1,
          query: { q: query1 }
        });
        if (!call1Result || !call1Result.ok) return;

        response1Result = service.recordToolResponse({
          stageId,
          callId: call1,
          response: { r: answer1 }
        });
        if (!response1Result || !response1Result.ok) return;

        call2Result = service.recordToolCall({
          stageId,
          callId: call2,
          query: { q: query2 }
        });
      }
    });

    assert.equal(beforeCalled, true, 'runTask before hook was not invoked');
    assert.ok(openResult && openResult.ok, openResult && openResult.reason ? openResult.reason : 'stage did not open');
    assert.equal(opened, true);
    assert.deepEqual(openResult.observation, []);
    assert.ok(call1Result && call1Result.ok, call1Result && call1Result.reason ? call1Result.reason : 'first call was not recorded');
    assert.equal(call1Result.seq, 0);
    assert.ok(response1Result && response1Result.ok, response1Result && response1Result.reason ? response1Result.reason : 'first response was not recorded');
    assert.equal(response1Result.committed, 1);
    assert.ok(call2Result && call2Result.ok, call2Result && call2Result.reason ? call2Result.reason : 'second call was not recorded');
    assert.equal(call2Result.seq, 1);

    assert.ok(result && Array.isArray(result.requests), 'runTask did not return a requests array');
    assert.ok(result.requests.length >= 1, 'expected at least one model request');
    const firstRequest = result.requests[0];
    assert.ok(firstRequest && firstRequest.messages, 'first request has no messages');
    assert.equal(hasText(firstRequest.messages, query1), true, 'completed query-response pair missing from real request');
    assert.equal(hasText(firstRequest.messages, answer1), true, 'completed answer missing from real request');
    assert.equal(hasText(firstRequest.messages, query2), false, 'pending query leaked into real request before response');
    assert.equal(hasText(firstRequest.messages, withheld), false, 'withheld clinical event leaked into real request');
    assert.equal(hasText(firstRequest.messages, 'interactive_observation='), true, 'dynamic observation section missing from real request');

    const response2Result = service.recordToolResponse({
      stageId,
      callId: call2,
      response: { r: answer2 }
    });
    assert.equal(response2Result.ok, true, response2Result.reason);
    assert.equal(response2Result.committed, 1);

    const observed = service.getObservation({ stageId });
    assert.equal(observed.ok, true, observed.reason);
    assert.deepEqual(observed.observation, [
      { query: { q: query1 }, response: { r: answer1 } },
      { query: { q: query2 }, response: { r: answer2 } }
    ]);
  } finally {
    if (opened) {
      try {
        service.closeStage({ stageId });
      } catch (error) {
      }
    }
  }
}

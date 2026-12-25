function isObject(value) {
  return value !== null && typeof value === 'object';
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

function watchEvents(ctx) {
  const seen = [];
  const record = (channel) => (...args) => {
    seen.push({ channel, payload: args[0] });
  };
  ctx.on('march/iteration-stop-gate/next-round-request', record('next'), { global: true });
  ctx.on('march/iteration-stop-gate/iteration-termination', record('termination'), { global: true });
  return seen;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'march_iteration_gate_submit';
  const definitions = await ctx.tools.definitions();
  assert.ok(
    Array.isArray(definitions) && definitions.some((entry) => entry && entry.name === toolName),
    'march_iteration_gate_submit tool is not registered'
  );

  const gate = ctx.reflect.get('marchIterationGate');
  assert.ok(
    isObject(gate) &&
      typeof gate.submitUpdate === 'function' &&
      typeof gate.flushPending === 'function' &&
      typeof gate.clearRun === 'function',
    'marchIterationGate service is not registered with expected methods'
  );

  const createdRunIds = [];
  const seen = watchEvents(ctx);
  const callTool = async (payload) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(payload)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'missing tool result for callId ' + callId);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  try {
    const missingRunIdResult = await callTool({
      report: 'synthetic consensus without run id ' + globalThis.crypto.randomUUID(),
      round: 0,
      maxRounds: 2,
      stableConsensus: false
    });
    assert.equal(missingRunIdResult.accepted, false);
    assert.equal(missingRunIdResult.reason, 'missing-run-id');

    const continueRunId = globalThis.crypto.randomUUID();
    createdRunIds.push(continueRunId);
    const continueReport = 'synthetic consensus continue ' + globalThis.crypto.randomUUID();
    const firstAccept = await callTool({
      runId: continueRunId,
      report: continueReport,
      round: 1,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(firstAccept.accepted, true, firstAccept.reason);
    assert.equal(firstAccept.runId, continueRunId);
    assert.equal(firstAccept.round, 1);
    assert.equal(firstAccept.maxRounds, 3);
    assert.equal(firstAccept.awaitTurnEnd, true);

    const duplicatePending = await callTool({
      runId: continueRunId,
      report: 'synthetic consensus pending duplicate ' + globalThis.crypto.randomUUID(),
      round: 2,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(duplicatePending.accepted, false);
    assert.equal(duplicatePending.reason, 'pending-not-consumed');

    const nextRequest = await gate.flushPending(continueRunId);
    assert.equal(nextRequest.action, 'continue');
    assert.ok(isObject(nextRequest.nextRoundRequest));
    assert.equal(nextRequest.nextRoundRequest.type, 'next-round-request');
    assert.equal(nextRequest.nextRoundRequest.runId, continueRunId);
    assert.equal(nextRequest.nextRoundRequest.previousRound, 1);
    // synthetic state: round 1 < maxRounds 3 and stableConsensus false => next round 1 + 1
    assert.equal(nextRequest.nextRoundRequest.round, 2);
    assert.equal(nextRequest.nextRoundRequest.maxRounds, 3);
    assert.equal(nextRequest.nextRoundRequest.report, continueReport);

    const consumedAgain = await gate.flushPending(continueRunId);
    assert.equal(consumedAgain.action, 'noop');
    assert.equal(consumedAgain.nextRoundRequest, undefined);
    assert.equal(consumedAgain.termination, undefined);

    const conflictingT = await callTool({
      runId: continueRunId,
      report: 'synthetic consensus conflicting T ' + globalThis.crypto.randomUUID(),
      round: 2,
      maxRounds: 4,
      stableConsensus: false
    });
    assert.equal(conflictingT.accepted, false);
    assert.equal(conflictingT.reason, 'maxRounds-conflict');

    const secondReport = 'synthetic consensus second round ' + globalThis.crypto.randomUUID();
    const secondAccept = await callTool({
      runId: continueRunId,
      report: secondReport,
      round: 2,
      stableConsensus: false
    });
    assert.equal(secondAccept.accepted, true, secondAccept.reason);
    assert.equal(secondAccept.maxRounds, 3);

    const thirdRoundRequest = await gate.flushPending(continueRunId);
    assert.equal(thirdRoundRequest.action, 'continue');
    // synthetic state: round 2 < maxRounds 3 and stableConsensus false => next round 2 + 1
    assert.equal(thirdRoundRequest.nextRoundRequest.round, 3);
    assert.equal(thirdRoundRequest.nextRoundRequest.previousRound, 2);
    assert.equal(thirdRoundRequest.nextRoundRequest.report, secondReport);

    const finalReport = 'synthetic consensus at max ' + globalThis.crypto.randomUUID();
    const maxAccept = await callTool({
      runId: continueRunId,
      report: finalReport,
      round: 3,
      stableConsensus: false
    });
    assert.equal(maxAccept.accepted, true, maxAccept.reason);

    const maxTermination = await gate.flushPending(continueRunId);
    assert.equal(maxTermination.action, 'terminate');
    assert.ok(isObject(maxTermination.termination));
    assert.equal(maxTermination.termination.type, 'iteration-termination');
    assert.equal(maxTermination.termination.runId, continueRunId);
    // synthetic state: round 3 >= maxRounds 3 => terminate
    assert.equal(maxTermination.termination.round, 3);
    assert.equal(maxTermination.termination.maxRounds, 3);
    assert.equal(maxTermination.termination.stableConsensus, false);
    assert.equal(maxTermination.termination.report, finalReport);
    assert.equal(maxTermination.nextRoundRequest, undefined);
    const maxEvents = seen.filter((entry) =>
      entry.channel === 'termination' &&
      entry.payload?.runId === continueRunId &&
      entry.payload?.round === 3
    );
    assert.equal(maxEvents.length, 1);
    const maxEvent = maxEvents[0].payload;
    assert.equal(maxEvent.type, 'iteration-termination');
    assert.equal(maxEvent.maxRounds, 3);
    assert.equal(maxEvent.stableConsensus, false);
    // synthetic state: round 3 >= maxRounds 3 => reason max-rounds
    assert.equal(maxEvent.reason, 'max-rounds');
    assert.equal(maxEvent.report, finalReport);
    assert.equal((await gate.flushPending(continueRunId)).action, 'noop');

    const lockedAfterMax = await callTool({
      runId: continueRunId,
      report: 'synthetic consensus after max ' + globalThis.crypto.randomUUID(),
      round: 4,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(lockedAfterMax.accepted, false);
    assert.equal(lockedAfterMax.reason, 'iteration-terminated');

    const missingMaxRunId = globalThis.crypto.randomUUID();
    createdRunIds.push(missingMaxRunId);
    const missingMax = await callTool({
      runId: missingMaxRunId,
      report: 'synthetic consensus missing T ' + globalThis.crypto.randomUUID(),
      round: 0,
      stableConsensus: false
    });
    assert.equal(missingMax.accepted, false);
    assert.equal(missingMax.reason, 'missing-maxRounds');

    const stableRunId = globalThis.crypto.randomUUID();
    createdRunIds.push(stableRunId);
    const stableReport = 'synthetic consensus stable ' + globalThis.crypto.randomUUID();
    const stableAccept = await callTool({
      runId: stableRunId,
      report: stableReport,
      round: 0,
      maxRounds: 3,
      stableConsensus: true
    });
    assert.equal(stableAccept.accepted, true, stableAccept.reason);

    const stableTermination = await gate.flushPending(stableRunId);
    assert.equal(stableTermination.action, 'terminate');
    assert.ok(isObject(stableTermination.termination));
    assert.equal(stableTermination.termination.type, 'iteration-termination');
    assert.equal(stableTermination.termination.runId, stableRunId);
    // synthetic state: stableConsensus true before maxRounds => terminate
    assert.equal(stableTermination.termination.round, 0);
    assert.equal(stableTermination.termination.maxRounds, 3);
    assert.equal(stableTermination.termination.stableConsensus, true);
    assert.equal(stableTermination.termination.report, stableReport);
    assert.equal(stableTermination.nextRoundRequest, undefined);
    assert.equal((await gate.flushPending(stableRunId)).action, 'noop');

    const lockedAfterStable = await callTool({
      runId: stableRunId,
      report: 'synthetic consensus after stable ' + globalThis.crypto.randomUUID(),
      round: 1,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(lockedAfterStable.accepted, false);
    assert.equal(lockedAfterStable.reason, 'iteration-terminated');

    const overRunId = globalThis.crypto.randomUUID();
    createdRunIds.push(overRunId);
    const overReport = 'synthetic consensus over T ' + globalThis.crypto.randomUUID();
    const overAccept = await callTool({
      runId: overRunId,
      report: overReport,
      round: 4,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(overAccept.accepted, true, overAccept.reason);

    const overTermination = await gate.flushPending(overRunId);
    assert.equal(overTermination.action, 'terminate');
    assert.ok(isObject(overTermination.termination));
    assert.equal(overTermination.termination.type, 'iteration-termination');
    // synthetic state: round 4 > maxRounds 3 => terminate because round >= T
    assert.equal(overTermination.termination.round, 4);
    assert.equal(overTermination.termination.maxRounds, 3);
    assert.equal(overTermination.termination.report, overReport);
  } finally {
    for (const runId of createdRunIds) {
      gate.clearRun(runId);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const toolName = 'march_iteration_gate_submit';
  const gate = ctx.reflect.get('marchIterationGate');
  assert.ok(
    isObject(gate) &&
      typeof gate.submitUpdate === 'function' &&
      typeof gate.flushPending === 'function' &&
      typeof gate.clearRun === 'function',
    'marchIterationGate service is not registered'
  );

  const createdRunIds = [];
  const seen = watchEvents(ctx);
  const extractMessagePayload = (events, call) => {
    const message = events.find((event) =>
      event.type === 'tool/result' &&
      event.data?.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'missing tool result for callId ' + call.data.callId);
    assert.notEqual(message.isError, true);
    return unwrap(message.content);
  };

  try {
    const wrongRunId = globalThis.crypto.randomUUID();
    const continueReport = 'synthetic consensus integration continue ' + globalThis.crypto.randomUUID();
    const continueTask = await runTask({
      prompt: '请先提交一个不匹配会话的 runId，再提交当前 Attending 聚合后的抽象共识状态，并确认。',
      responses: [
        {
          tool: toolName,
          arguments: {
            runId: wrongRunId,
            report: 'synthetic consensus integration wrong run ' + globalThis.crypto.randomUUID(),
            round: 0,
            maxRounds: 3,
            stableConsensus: false
          }
        },
        {
          tool: toolName,
          arguments: {
            report: continueReport,
            round: 1,
            maxRounds: 3,
            stableConsensus: false
          }
        },
        '已提交并确认。'
      ]
    });
    assert.ok(
      continueTask.requests.length >= 3,
      'expected at least three requests for two tool calls and one final confirmation'
    );

    const continueCalls = continueTask.events.filter((event) =>
      event.type === 'tool/call' && event.data?.name === toolName
    );
    assert.equal(continueCalls.length, 2);
    const mismatchPayload = extractMessagePayload(continueTask.events, continueCalls[0]);
    const continuePayload = extractMessagePayload(continueTask.events, continueCalls[1]);
    assert.equal(mismatchPayload.accepted, false);
    assert.equal(mismatchPayload.reason, 'runId-must-match-session');
    assert.equal(continuePayload.accepted, true, continuePayload.reason);
    assert.equal(continuePayload.awaitTurnEnd, true);
    assert.ok(typeof continuePayload.runId === 'string' && continuePayload.runId.length > 0);
    assert.notEqual(continuePayload.runId, wrongRunId);
    createdRunIds.push(continuePayload.runId);
    assert.equal(continuePayload.round, 1);
    assert.equal(continuePayload.maxRounds, 3);

    const continueAutoConsumed = await gate.flushPending(continuePayload.runId);
    assert.equal(continueAutoConsumed.action, 'noop');
    const nextEvents = seen.filter((entry) =>
      entry.channel === 'next' && entry.payload?.runId === continuePayload.runId
    );
    assert.equal(nextEvents.length, 1);
    const nextEvent = nextEvents[0].payload;
    assert.equal(nextEvent.type, 'next-round-request');
    assert.equal(nextEvent.round, 2);
    assert.equal(nextEvent.previousRound, 1);
    assert.equal(nextEvent.maxRounds, 3);
    assert.equal(nextEvent.report, continueReport);
    assert.equal(seen.some((entry) =>
      entry.channel === 'termination' && entry.payload?.runId === continuePayload.runId
    ), false);

    const conflictAfterTurn = await gate.submitUpdate(continuePayload.runId, {
      report: 'synthetic consensus integration after turn ' + globalThis.crypto.randomUUID(),
      round: 2,
      maxRounds: 4,
      stableConsensus: false
    });
    assert.equal(conflictAfterTurn.accepted, false);
    assert.equal(conflictAfterTurn.reason, 'maxRounds-conflict');

    const stableReport = 'synthetic consensus integration stable ' + globalThis.crypto.randomUUID();
    const stableTask = await runTask({
      prompt: '请提交当前已达到稳定共识的抽象共识状态，并确认提交结果。',
      responses: [
        {
          tool: toolName,
          arguments: {
            report: stableReport,
            round: 0,
            maxRounds: 3,
            stableConsensus: true
          }
        },
        '已提交并确认。'
      ]
    });
    assert.ok(
      stableTask.requests.length >= 2,
      'expected at least two requests for one tool call and one final confirmation'
    );

    const stableCalls = stableTask.events.filter((event) =>
      event.type === 'tool/call' && event.data?.name === toolName
    );
    assert.equal(stableCalls.length, 1);
    const stablePayload = extractMessagePayload(stableTask.events, stableCalls[0]);
    assert.equal(stablePayload.accepted, true, stablePayload.reason);
    assert.equal(stablePayload.awaitTurnEnd, true);
    assert.ok(typeof stablePayload.runId === 'string' && stablePayload.runId.length > 0);
    createdRunIds.push(stablePayload.runId);
    assert.equal(stablePayload.round, 0);
    assert.equal(stablePayload.maxRounds, 3);

    const stableAutoConsumed = await gate.flushPending(stablePayload.runId);
    assert.equal(stableAutoConsumed.action, 'noop');
    const endEvents = seen.filter((entry) =>
      entry.channel === 'termination' && entry.payload?.runId === stablePayload.runId
    );
    assert.equal(endEvents.length, 1);
    const endEvent = endEvents[0].payload;
    assert.equal(endEvent.type, 'iteration-termination');
    assert.equal(endEvent.round, 0);
    assert.equal(endEvent.maxRounds, 3);
    assert.equal(endEvent.stableConsensus, true);
    assert.equal(endEvent.reason, 'stable-consensus');
    assert.equal(endEvent.report, stableReport);
    assert.equal(seen.some((entry) =>
      entry.channel === 'next' && entry.payload?.runId === stablePayload.runId
    ), false);

    const lockedAfterTurn = await gate.submitUpdate(stablePayload.runId, {
      report: 'synthetic consensus integration after stable ' + globalThis.crypto.randomUUID(),
      round: 1,
      maxRounds: 3,
      stableConsensus: false
    });
    assert.equal(lockedAfterTurn.accepted, false);
    assert.equal(lockedAfterTurn.reason, 'iteration-terminated');
  } finally {
    for (const runId of createdRunIds) {
      gate.clearRun(runId);
    }
  }
}
